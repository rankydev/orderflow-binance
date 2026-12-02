// REST-Zugriff des funding-recorders (Setup-Labor LAB-1): GET /fapi/v1/fundingRate (USDⓈ-M).
// Geprüft am 2026-12-02 (KONZEPT-DAILY-BIAS §10):
//  - ganze Historie abrufbar (BTCUSDT ab 2019-09-10), kein Horizont wie bei openInterestHist;
//  - limit höchstens 1 000; startTime/endTime einschließlich, bezogen auf fundingTime (ms mit
//    einigen ms Versatz zur vollen Stunde);
//  - laut Binance-Doku eigenes Limit 500 Anfragen / 5 min je IP (geteilt mit fundingInfo). Wir
//    bleiben mit einem eigenen Budget weit darunter.
import {
  parseFundingRest,
  type FundingRow,
  type RawFundingRest,
  type SymbolSpec,
} from '@orderflow/core';
import type { BookWeightBudget } from '../binance.ts';
import { abortableSleep, RateLimitError } from '../oi/rest.ts';

export const FUNDING_PAGE_LIMIT = 1000;

export class FundingRest {
  readonly base: string;
  readonly budget: BookWeightBudget;
  requests = 0;
  errors = 0;
  rateLimited = 0;
  private readonly fetchFn: typeof fetch;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(
    base: string,
    budget: BookWeightBudget,
    fetchFn: typeof fetch = (u, i) => fetch(u, i),
    sleep: (ms: number, signal?: AbortSignal) => Promise<void> = abortableSleep,
  ) {
    this.base = base;
    this.budget = budget;
    this.fetchFn = fetchFn;
    this.sleep = sleep;
  }

  /** Eine Seite: Sätze mit startTime ≤ fundingTime ≤ endTime, aufsteigend, höchstens FUNDING_PAGE_LIMIT. */
  async page(
    spec: SymbolSpec,
    startTime: number,
    endTime: number,
    signal?: AbortSignal,
  ): Promise<FundingRow[]> {
    return (await this.pageRaw(spec, startTime, endTime, signal)).rows;
  }

  /**
   * Seite samt Länge der ungefilterten Antwort: ob eine weitere Seite folgt, entscheidet die Zahl der
   * gelieferten Zeilen, nicht die der Zeilen im Bereich (Review 11 H1).
   */
  private async pageRaw(
    spec: SymbolSpec,
    startTime: number,
    endTime: number,
    signal?: AbortSignal,
  ): Promise<{ rows: FundingRow[]; raw: number; lastTime: number | null }> {
    for (let d = this.budget.waitFor(1); d > 0; d = this.budget.waitFor(1)) {
      if (signal?.aborted) throw new Error('abgebrochen');
      await this.sleep(Math.min(d, 5_000), signal);
    }
    this.budget.take(1);
    this.requests++;
    const url = `${this.base}/fapi/v1/fundingRate?symbol=${spec.name}&startTime=${startTime}&endTime=${endTime}&limit=${FUNDING_PAGE_LIMIT}`;
    let r: Response;
    try {
      const timeout = AbortSignal.timeout(15_000);
      r = await this.fetchFn(url, {
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (e) {
      this.errors++;
      throw e;
    }
    if (r.status === 429 || r.status === 418) {
      const ra = Number(r.headers.get('retry-after'));
      const s = Number.isFinite(ra) && ra > 0 ? ra : r.status === 418 ? 300 : 60;
      this.budget.block(s * 1000);
      this.errors++;
      this.rateLimited++;
      throw new RateLimitError(
        `Binance ${r.status} (Rate-Limit) fundingRate ${spec.name}, Sperre ${s} s`,
      );
    }
    if (!r.ok) {
      this.errors++;
      throw new Error(
        `Binance ${r.status} fundingRate ${spec.name}: ${(await r.text()).slice(0, 200)}`,
      );
    }
    const body = (await r.json()) as unknown;
    if (!Array.isArray(body)) throw new Error('fundingRate: Antwort ist keine Liste');
    const all = body as RawFundingRest[];
    const rows = all
      .filter((x) => x.fundingTime >= startTime && x.fundingTime <= endTime)
      .map((x) => parseFundingRest(x, spec));
    rows.sort((a, b) => a.calcTime - b.calcTime);
    const times = all.map((x) => x.fundingTime).filter((t) => Number.isSafeInteger(t));
    return { rows, raw: all.length, lastTime: times.length ? Math.max(...times) : null };
  }

  /** Alle Sätze mit startTime ≤ fundingTime ≤ endTime (seitenweise). */
  async range(
    spec: SymbolSpec,
    startTime: number,
    endTime: number,
    signal?: AbortSignal,
  ): Promise<FundingRow[]> {
    const out: FundingRow[] = [];
    let s = startTime;
    while (s <= endTime) {
      const p = await this.pageRaw(spec, s, endTime, signal);
      out.push(...p.rows);
      if (p.raw < FUNDING_PAGE_LIMIT || p.lastTime === null) break;
      const next = p.lastTime + 1;
      if (next <= s) throw new Error('fundingRate: Seite ohne Fortschritt');
      s = next;
    }
    return out;
  }
}
