// Binance-USDⓈ-M-Zugriff des Orderbuch-Recorders (geprüft gegen die offizielle Doku am 2026-11-29):
//  - Diff-Tiefe `<symbol>@depth@100ms` unter wss://fstream.binance.com/public (Felder e, E, T, s, U,
//    u, pu, b, a; Mengen absolut). Liquidationen `<symbol>@forceOrder` unter …/market: höchstens
//    EINE Liquidation je Symbol und 1 000 ms, laut Changelog 2026-04-10 die GRÖSSTE (vorher die
//    letzte) – der Strom ist also eine Stichprobe, nicht vollständig. Verbindung höchstens 24 h,
//    Server-Ping alle 3 min (der WebSocket-Client antwortet selbst), ≤ 10 eingehende Nachrichten/s.
//  - REST GET /fapi/v1/depth?limit=1000: IP-Gewicht 20 (limit 1000), höchstens 1 000 Stufen je
//    Seite. Das IP-Limit (2 400/min) teilt sich dieser Prozess mit dem Trade-Recorder: eigenes,
//    kleines Budget und zusätzlich Warten, solange X-MBX-USED-WEIGHT-1M (Stand der ganzen IP) über
//    einer Schwelle liegt.
import { ASK, BID, parseDecimal, type Level, type SymbolSpec } from '@orderflow/core';
import type { DepthEvent, DepthSnapshot } from './sync.ts';

export const DEFAULT_WS_PUBLIC = 'wss://fstream.binance.com/public';
export const DEFAULT_WS_MARKET = 'wss://fstream.binance.com/market';
export const DEFAULT_REST_BASE = 'https://fapi.binance.com';
export const DEPTH_LIMIT = 1000;
export const DEPTH_WEIGHT = 20;

type Pair = [string, string];

function levels(side: 1 | 2, rows: readonly Pair[], spec: SymbolSpec): Level[] {
  return rows.map(([p, q]) => ({
    side,
    px: parseDecimal(p, spec.priceDecimals, 'Preis'),
    q: parseDecimal(q, spec.qtyDecimals, 'Menge'),
  }));
}

export interface RawDepth {
  e?: string;
  E: number;
  T: number;
  s: string;
  U: number;
  u: number;
  pu: number;
  b: Pair[];
  a: Pair[];
}

export function parseDepthEvent(d: RawDepth, spec: SymbolSpec): DepthEvent {
  for (const k of ['E', 'T', 'U', 'u', 'pu'] as const)
    if (!Number.isSafeInteger(d[k])) throw new Error(`depth: Feld ${k} ungültig`);
  return {
    E: d.E,
    T: d.T,
    U: d.U,
    u: d.u,
    pu: d.pu,
    levels: [...levels(BID, d.b, spec), ...levels(ASK, d.a, spec)],
  };
}

export interface RawDepthSnapshot {
  lastUpdateId: number;
  E?: number;
  T: number;
  bids: Pair[];
  asks: Pair[];
}

export function parseDepthSnapshot(d: RawDepthSnapshot, spec: SymbolSpec): DepthSnapshot {
  if (!Number.isSafeInteger(d.lastUpdateId)) throw new Error('depth snapshot: lastUpdateId');
  return {
    lastUpdateId: d.lastUpdateId,
    T: d.T,
    bids: levels(BID, d.bids, spec),
    asks: levels(ASK, d.asks, spec),
  };
}

export interface RawForceOrder {
  e: string;
  E: number;
  o: {
    s: string;
    S: 'BUY' | 'SELL';
    o: string;
    f: string;
    q: string;
    p: string;
    ap: string;
    X: string;
    l: string;
    z: string;
    T: number;
  };
}

export interface LiqEvent {
  symbol: string;
  T: number;
  E: number;
  /** 1 = BUY (Short liquidiert), 2 = SELL (Long liquidiert). */
  side: 1 | 2;
  px: number;
  /** Durchschnittspreis als exakter Dezimaltext (kann feiner als price_unit sein). */
  avgPx: string;
  qty: number;
  filled: number;
  lastQ: number;
  status: string;
  orderType: string;
  tif: string;
}

const DEC = /^\d+(\.\d+)?$/;

export function parseForceOrder(d: RawForceOrder, spec: SymbolSpec): LiqEvent {
  const o = d.o;
  if (o.S !== 'BUY' && o.S !== 'SELL') throw new Error(`forceOrder: Seite ${String(o.S)}`);
  if (!DEC.test(o.ap)) throw new Error(`forceOrder: ap ${o.ap}`);
  if (!Number.isSafeInteger(o.T)) throw new Error('forceOrder: T');
  return {
    symbol: o.s,
    T: o.T,
    E: d.E,
    side: o.S === 'BUY' ? 1 : 2,
    px: parseDecimal(o.p, spec.priceDecimals, 'Preis'),
    avgPx: o.ap,
    qty: parseDecimal(o.q, spec.qtyDecimals, 'Menge'),
    filled: parseDecimal(o.z, spec.qtyDecimals, 'Menge'),
    lastQ: parseDecimal(o.l, spec.qtyDecimals, 'Menge'),
    status: String(o.X).slice(0, 32),
    orderType: String(o.o).slice(0, 32),
    tif: String(o.f).slice(0, 16),
  };
}

/** Schlüssel für die Duplikaterkennung (Verbindungswechsel, Neuverbindung) – wie der PK von liq_event. */
export function liqKey(e: LiqEvent): string {
  return `${e.symbol}|${e.T}|${e.side}|${e.px}|${e.qty}|${e.filled}`;
}

/**
 * Gewichtsbudget: eigenes gleitendes 60-s-Budget plus Rücksicht auf die ganze IP (Header
 * X-MBX-USED-WEIGHT-1M, zählt je Kalenderminute). Liegt der IP-Stand + w über `ipMax`, wird bis zur
 * nächsten Minute gewartet; nach 429/418 bis zum Ende der Sperre.
 */
export class BookWeightBudget {
  readonly perMinute: number;
  readonly ipMax: number;
  private readonly spent: { t: number; w: number }[] = [];
  private blockedUntil = 0;
  private ipUsed = 0;
  private ipMinute = -1;
  private readonly now: () => number;

  constructor(perMinute: number, ipMax: number, now: () => number = Date.now) {
    this.perMinute = perMinute;
    this.ipMax = ipMax;
    this.now = now;
  }

  get serverUsed(): number {
    return Math.floor(this.now() / 60_000) === this.ipMinute ? this.ipUsed : 0;
  }

  set serverUsed(v: number) {
    this.ipUsed = v;
    this.ipMinute = Math.floor(this.now() / 60_000);
  }

  used(): number {
    const t = this.now();
    while (this.spent.length && this.spent[0]!.t <= t - 60_000) this.spent.shift();
    return this.spent.reduce((a, x) => a + x.w, 0);
  }

  /** Wartezeit (ms), bis `w` passt (0 = sofort). */
  waitFor(w: number): number {
    const t = this.now();
    if (t < this.blockedUntil) return this.blockedUntil - t;
    if (this.serverUsed + w > this.ipMax) return 60_000 - (t % 60_000) + 250;
    let sum = this.used();
    if (sum + w <= this.perMinute) return 0;
    for (const x of this.spent) {
      sum -= x.w;
      if (sum + w <= this.perMinute) return x.t + 60_000 - t;
    }
    return 60_000;
  }

  take(w: number): void {
    this.spent.push({ t: this.now(), w });
  }

  block(ms: number): void {
    this.blockedUntil = Math.max(this.blockedUntil, this.now() + ms);
  }
}

export class BookRest {
  readonly base: string;
  readonly budget: BookWeightBudget;
  requests = 0;
  weight = 0;
  errors = 0;
  private readonly fetchFn: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    base: string,
    budget: BookWeightBudget,
    fetchFn: typeof fetch = (u, i) => fetch(u, i),
    sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {
    this.base = base;
    this.budget = budget;
    this.fetchFn = fetchFn;
    this.sleep = sleep;
  }

  /** REST-Schnappschuss (wartet auf das Budget; `signal` bricht das Warten ab). */
  async depth(symbol: string, signal?: AbortSignal): Promise<RawDepthSnapshot> {
    for (let d = this.budget.waitFor(DEPTH_WEIGHT); d > 0; d = this.budget.waitFor(DEPTH_WEIGHT)) {
      if (signal?.aborted) throw new Error('abgebrochen');
      await this.sleep(Math.min(d, 5_000));
    }
    this.budget.take(DEPTH_WEIGHT);
    this.requests++;
    this.weight += DEPTH_WEIGHT;
    const r = await this.fetchFn(
      `${this.base}/fapi/v1/depth?symbol=${symbol}&limit=${DEPTH_LIMIT}`,
      {
        signal: AbortSignal.timeout(15_000),
      },
    );
    const used = Number(r.headers.get('x-mbx-used-weight-1m'));
    if (Number.isFinite(used) && used > 0) this.budget.serverUsed = used;
    if (r.status === 429 || r.status === 418) {
      const ra = Number(r.headers.get('retry-after'));
      this.budget.block((Number.isFinite(ra) && ra > 0 ? ra : 60) * 1000);
      this.errors++;
      throw new Error(`Binance ${r.status} (Rate-Limit) depth ${symbol}`);
    }
    if (!r.ok) {
      this.errors++;
      throw new Error(`Binance ${r.status} depth ${symbol}: ${(await r.text()).slice(0, 200)}`);
    }
    return (await r.json()) as RawDepthSnapshot;
  }
}
