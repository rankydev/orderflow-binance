// REST-Zugriff des oi-recorders (Etappe B2a): GET /futures/data/openInterestHist (USDⓈ-M).
// Geprüft am 2026-11-30 (Doku und echte Antworten, KONZEPT §13.12):
//  - Gewicht 0, eigenes IP-Limit 1 000 Anfragen / 5 min für /futures/data; die Antwort trägt KEIN
//    X-MBX-USED-WEIGHT-1M (wird trotzdem ausgewertet, falls es künftig kommt).
//  - limit Standard 30, höchstens 500 (laut Doku; 1 000 wurde zwar angenommen – wir bleiben bei 500).
//  - Nur startTime ohne endTime liefert die NEUESTEN `limit` Punkte, nicht ab startTime. Seiten
//    deshalb immer mit startTime UND endTime (beide einschließlich).
//  - Nur ≈ 30 Tage zurück (startTime älter → HTTP 400 „parameter 'startTime' is invalid").
//  - Zeiträume ohne Handel fehlen und werden nicht nachgeliefert.
import { canonDecimal, parseDecimal, type SymbolSpec } from '@orderflow/core';
import type { BookWeightBudget } from '../binance.ts';

export const OI_PAGE_LIMIT = 500;
export const OI_PERIOD_MS = 300_000;
/** REST reicht laut Doku „1 Monat" zurück; gemessen: 30 Tage → 400. Wir fragen höchstens so weit zurück. */
export const OI_REST_HORIZON_MS = 29.5 * 86_400_000;

export interface RawOiHist {
  symbol: string;
  sumOpenInterest: string;
  sumOpenInterestValue: string;
  timestamp: number;
}

export interface OiPoint {
  ts: number;
  oi: number;
  oiVal: string;
}

export function parseOiHist(d: RawOiHist, spec: SymbolSpec): OiPoint {
  if (d.symbol !== spec.name)
    throw new Error(`openInterestHist: Symbol ${String(d.symbol)} ≠ ${spec.name}`);
  if (!Number.isSafeInteger(d.timestamp) || d.timestamp % OI_PERIOD_MS !== 0)
    throw new Error(`openInterestHist: timestamp ${String(d.timestamp)} nicht im 5-Minuten-Raster`);
  return {
    ts: d.timestamp,
    oi: parseDecimal(String(d.sumOpenInterest), spec.qtyDecimals, 'sumOpenInterest'),
    oiVal: canonDecimal(String(d.sumOpenInterestValue), 'sumOpenInterestValue'),
  };
}

export class RateLimitError extends Error {}

/**
 * Client mit eigenem Anfrage-Budget: BookWeightBudget mit Gewicht 1 je Anfrage (perMinute = Anfragen
 * je Minute, Standard 20 ≪ 200/min erlaubt) und Rücksicht auf X-MBX-USED-WEIGHT-1M der IP, falls
 * geliefert. 429/418: Sperre bis Retry-After (Standard 60 s, bei 418 mindestens 5 min).
 */
export class OiRest {
  readonly base: string;
  readonly budget: BookWeightBudget;
  requests = 0;
  errors = 0;
  rateLimited = 0;
  /** verworfene Punkte mit OI = 0 bzw. Wert = 0 */
  zeroDropped = 0;
  lastUsedWeight: number | null = null;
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

  /** Punkte mit startTime ≤ ts ≤ endTime (aufsteigend), höchstens OI_PAGE_LIMIT. */
  async hist(
    spec: SymbolSpec,
    startTime: number,
    endTime: number,
    signal?: AbortSignal,
  ): Promise<OiPoint[]> {
    for (let d = this.budget.waitFor(1); d > 0; d = this.budget.waitFor(1)) {
      if (signal?.aborted) throw new Error('abgebrochen');
      await this.sleep(Math.min(d, 5_000), signal);
    }
    this.budget.take(1);
    this.requests++;
    const url = `${this.base}/futures/data/openInterestHist?symbol=${spec.name}&period=5m&startTime=${startTime}&endTime=${endTime}&limit=${OI_PAGE_LIMIT}`;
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
    const used = Number(r.headers.get('x-mbx-used-weight-1m'));
    if (Number.isFinite(used) && used > 0) {
      this.budget.serverUsed = used;
      this.lastUsedWeight = used;
    }
    if (r.status === 429 || r.status === 418) {
      const ra = Number(r.headers.get('retry-after'));
      const s = Number.isFinite(ra) && ra > 0 ? ra : r.status === 418 ? 300 : 60;
      this.budget.block(s * 1000);
      this.errors++;
      this.rateLimited++;
      throw new RateLimitError(
        `Binance ${r.status} (Rate-Limit) openInterestHist ${spec.name}, Sperre ${s} s`,
      );
    }
    if (!r.ok) {
      this.errors++;
      throw new Error(
        `Binance ${r.status} openInterestHist ${spec.name}: ${(await r.text()).slice(0, 200)}`,
      );
    }
    const body = (await r.json()) as unknown;
    if (!Array.isArray(body)) throw new Error('openInterestHist: Antwort ist keine Liste');
    const pts = (body as RawOiHist[]).map((x) => parseOiHist(x, spec));
    pts.sort((a, b) => a.ts - b.ts);
    // OI = 0 bzw. Wert = 0 ist wie „0E-16" im Archiv ein fehlender Messwert (KONZEPT §13.12): verwerfen,
    // der Slot zählt als Loch
    const zero = (p: OiPoint) => p.oi === 0 || p.oiVal === '0';
    this.zeroDropped += pts.filter(zero).length;
    return pts.filter((p) => p.ts >= startTime && p.ts <= endTime && !zero(p));
  }
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}
