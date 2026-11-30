// Live-Format für Orderbuch und Liquidationen (KONZEPT §13.11, Etappe B): Book-Recorder (BookTap) →
// API (BookHub) → Browser, im SELBEN SSE-Strom wie die Bars (GET /api/v1/live?sym=…&ch=bars,liq,depth).
// Rein, ohne I/O; Tap, Hub und Browser setzen den Tiefenstand mit derselben Klasse DepthBook zusammen.
//
// Abwärtskompatibilität: Nachrichten dieses Moduls haben eigene Typen (bstat, liq, dsnap, ddelta) und
// gehen nur an Clients, die `ch` mit liq oder depth angefragt haben. Ohne `ch` ist der Strom exakt der
// bisherige (wire.ts). Ein neuer Client schickt `ch` nur, wenn /symbols `live.channels` meldet (ein
// älterer Server lehnt unbekannte Parameter mit 400 ab).
//
// Nachrichten (alle mit v = BOOK_WIRE_VERSION, t, sym, serverMs = Uhr des Book-Recorders bzw. der API):
//   bstat   Zustand: Book-Recorder erreichbar, Tiefen-/Liquidations-Strom verbunden, Buch synchron
//   liq     eine Liquidation, sofort (keine Folgenummer: Lücken sind über die API nachladbar)
//   dsnap   vollständiger Tiefenstand (dseq): Zeilenraster grid, best bid/ask, bekannter Bereich
//           [loRow, hiRow] (Coverage ∩ Fenster), Zeilen je Seite
//   ddelta  geänderte Zeilen seit dem vorigen dseq (Menge 0 = Zeile leer) und neuer Kopf
// dseq zählt je Symbol und Strom lückenlos: ein Sprung → Tiefe verwerfen und neu verbinden.
//
// Zeilen: Zeile r umfasst die Preise [r·grid, (r+1)·grid) in price_unit; Menge = Σ Lots aller Stufen
// darin. Gesendet werden nur Zeilen, die VOLLSTÄNDIG im bekannten Bereich liegen (Gebote ab
// Coverage.bidLo, Angebote bis Coverage.askHi, beides auf ±bp um die Mitte begrenzt). Außerhalb ist die
// Tiefe unbekannt – nie null. Kodierung der Zeilenlisten: flach [r0, q0, r1 − r0, q1, …] aufsteigend.
import type { BookSide } from '../book/side.ts';
import type { Coverage } from '../book/records.ts';

export const BOOK_WIRE_VERSION = 1;

export type LiveChannel = 'bars' | 'liq' | 'depth';
export const LIVE_CHANNELS: readonly LiveChannel[] = ['bars', 'liq', 'depth'];

/** `ch`-Parameter → Kanäle (sortiert, ohne Doppelte) oder null bei ungültigem Wert. bars ist Pflicht. */
export function parseChannels(s: string): LiveChannel[] | null {
  const parts = s.split(',');
  const out = new Set<LiveChannel>();
  for (const p of parts) {
    if (!(LIVE_CHANNELS as readonly string[]).includes(p)) return null;
    out.add(p as LiveChannel);
  }
  if (!out.has('bars')) return null;
  return LIVE_CHANNELS.filter((c) => out.has(c));
}

export interface BookLiveStatus {
  /** Book-Recorder erreichbar (setzt die API bei Ausfall ihres Upstreams auf false). */
  recorder: boolean;
  /** Tiefen-WebSocket des Book-Recorders verbunden. */
  depthWs: boolean;
  /** lokales Buch synchron (sonst keine Tiefe). */
  synced: boolean;
  /** Liquidations-WebSocket verbunden. */
  liqWs: boolean;
}

export const BOOK_STATUS_DOWN: Readonly<BookLiveStatus> = Object.freeze({
  recorder: false,
  depthWs: false,
  synced: false,
  liqWs: false,
});

/** Position, die liquidiert wurde: 1 = Long (Zwangsverkauf, Order SELL), 2 = Short (Order BUY). */
export type LiqPos = 1 | 2;
export const LIQ_LONG: LiqPos = 1;
export const LIQ_SHORT: LiqPos = 2;

/** liq_event.side (1 = BUY, 2 = SELL) → liquidierte Position. */
export function liqPosOfOrderSide(side: number): LiqPos {
  if (side === 1) return LIQ_SHORT; // BUY = Short wird geschlossen
  if (side === 2) return LIQ_LONG; // SELL = Long wird geschlossen
  throw new Error(`Orderseite ${side}`);
}

export interface LiveLiq {
  /** Zeit T der Liquidation (ms). */
  T: number;
  pos: LiqPos;
  /** Orderpreis p (price_unit). */
  px: number;
  /** Durchschnittspreis ap als exakter Dezimaltext (USDT). */
  ap: string;
  /** Ordermenge q und gefüllte Menge z (Lots). */
  q: number;
  z: number;
  /** Status X (z. B. FILLED). */
  X: string;
}

interface BookMsgBase {
  v: number;
  sym: string;
  serverMs: number;
}

export interface BstatMsg extends BookMsgBase {
  t: 'bstat';
  status: BookLiveStatus;
}

export interface LiqMsg extends BookMsgBase {
  t: 'liq';
  ev: LiveLiq;
}

export interface DepthHead {
  dseq: number;
  /** T des zuletzt angewandten Diffs (Matching-Engine, ms) oder null. */
  T: number | null;
  synced: boolean;
  /** Zeilenhöhe in price_unit. */
  grid: number;
  /** best bid / best ask (price_unit) oder null. */
  bb: number | null;
  ba: number | null;
  /** bekannter Bereich (Zeilen, einschließlich); null = nichts bekannt. */
  loRow: number | null;
  hiRow: number | null;
}

export interface DsnapMsg extends BookMsgBase, DepthHead {
  t: 'dsnap';
  b: number[];
  a: number[];
}

export interface DdeltaMsg extends BookMsgBase, DepthHead {
  t: 'ddelta';
  b: number[];
  a: number[];
}

export type BookLiveMsg = BstatMsg | LiqMsg | DsnapMsg | DdeltaMsg;
export const BOOK_LIVE_MSG_TYPES: readonly BookLiveMsg['t'][] = ['bstat', 'liq', 'dsnap', 'ddelta'];

export function isBookLiveMsgType(t: unknown): t is BookLiveMsg['t'] {
  return (BOOK_LIVE_MSG_TYPES as readonly unknown[]).includes(t);
}

const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const isInt = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x);
const isIntOrNull = (x: unknown) => x === null || isInt(x);

function validRows(x: unknown): x is number[] {
  if (!Array.isArray(x) || x.length % 2 !== 0) return false;
  for (let i = 0; i < x.length; i++) {
    const v = x[i] as unknown;
    if (!isInt(v)) return false;
    if (i % 2 === 1 && v < 0) return false;
    if (i % 2 === 0 && i > 0 && v <= 0) return false;
  }
  return true;
}

function validHead(o: Record<string, unknown>): boolean {
  return (
    isInt(o.dseq) &&
    o.dseq >= 0 &&
    isIntOrNull(o.T) &&
    typeof o.synced === 'boolean' &&
    isInt(o.grid) &&
    o.grid > 0 &&
    isIntOrNull(o.bb) &&
    isIntOrNull(o.ba) &&
    isIntOrNull(o.loRow) &&
    isIntOrNull(o.hiRow) &&
    (o.loRow === null) === (o.hiRow === null) &&
    (o.loRow === null || (o.loRow as number) <= (o.hiRow as number))
  );
}

/** Formprüfung (aus JSON). Unbekannte Felder bleiben erlaubt; andere Version/Typ → null. */
export function parseBookLiveMsg(x: unknown): BookLiveMsg | null {
  const o = x as Record<string, unknown>;
  if (typeof o !== 'object' || o === null) return null;
  if (o.v !== BOOK_WIRE_VERSION || typeof o.sym !== 'string' || !isNum(o.serverMs)) return null;
  switch (o.t) {
    case 'bstat': {
      const s = o.status as Record<string, unknown>;
      if (typeof s !== 'object' || s === null) return null;
      for (const k of ['recorder', 'depthWs', 'synced', 'liqWs'])
        if (typeof s[k] !== 'boolean') return null;
      return o as unknown as BstatMsg;
    }
    case 'liq': {
      const e = o.ev as Record<string, unknown>;
      if (typeof e !== 'object' || e === null) return null;
      if (!isInt(e.T) || (e.pos !== 1 && e.pos !== 2) || !isInt(e.px) || e.px <= 0) return null;
      if (typeof e.ap !== 'string' || !/^\d+(\.\d+)?$/.test(e.ap)) return null;
      if (!isInt(e.q) || !isInt(e.z) || e.q < 0 || e.z < 0 || typeof e.X !== 'string') return null;
      return o as unknown as LiqMsg;
    }
    case 'dsnap':
    case 'ddelta':
      if (!validHead(o) || !validRows(o.b) || !validRows(o.a)) return null;
      return o as unknown as DsnapMsg | DdeltaMsg;
    default:
      return null;
  }
}

// ---------------------------------------------------------------- Zeilenlisten

/** Map Zeile → Menge (aufsteigend) als flache, deltakodierte Liste. */
export function encodeRows(rows: Iterable<[number, number]>): number[] {
  const sorted = [...rows].sort((a, b) => a[0] - b[0]);
  const out: number[] = [];
  let prev = 0;
  sorted.forEach(([r, q], i) => {
    out.push(i === 0 ? r : r - prev, q);
    prev = r;
  });
  return out;
}

export function decodeRows(flat: readonly number[]): [number, number][] {
  const out: [number, number][] = [];
  let r = 0;
  for (let i = 0; i < flat.length; i += 2) {
    r = i === 0 ? flat[0]! : r + flat[i]!;
    out.push([r, flat[i + 1]!]);
  }
  return out;
}

// ---------------------------------------------------------------- Tiefenstand

export interface DepthState {
  T: number | null;
  synced: boolean;
  grid: number;
  bb: number | null;
  ba: number | null;
  loRow: number | null;
  hiRow: number | null;
  bids: Map<number, number>;
  asks: Map<number, number>;
}

export const emptyDepth = (grid: number): DepthState => ({
  T: null,
  synced: false,
  grid,
  bb: null,
  ba: null,
  loRow: null,
  hiRow: null,
  bids: new Map(),
  asks: new Map(),
});

export interface BuildDepthInput {
  bids: Pick<BookSide, 'px' | 'q' | 'lowerBound'>;
  asks: Pick<BookSide, 'px' | 'q' | 'lowerBound'>;
  coverage: Coverage;
  synced: boolean;
  T: number | null;
  grid: number;
  /** halbe Breite um die Mitte in Basispunkten (Begrenzung zusätzlich zur Coverage). */
  bp: number;
}

/**
 * Tiefenstand aus dem lokalen Buch: Zeilen (grid) nur vollständig im bekannten Bereich. Gebote: Preise
 * ≥ max(bidLo, mid·(1 − bp)), Angebote: ≤ min(askHi, mid·(1 + bp)). Eine Zeile zählt nur, wenn sie
 * ganz in diesem Bereich liegt (Randzeilen wären sonst zu klein). O(Stufen im Bereich).
 */
export function buildDepth(x: BuildDepthInput): DepthState {
  const d = emptyDepth(x.grid);
  d.T = x.T;
  d.synced = x.synced;
  if (!x.synced) return d;
  const g = x.grid;
  const nb = x.bids.px.length;
  const bb = nb ? x.bids.px[nb - 1]! : null;
  const ba = x.asks.px.length ? x.asks.px[0]! : null;
  d.bb = bb;
  d.ba = ba;
  if (bb === null || ba === null) return d;
  const mid = (bb + ba) / 2;
  const span = (mid * x.bp) / 10_000;
  // Ist der Kurs unter bidLo gefallen (bzw. über askHi gestiegen), ist die Gebotsseite (Angebotsseite)
  // nirgends vollständig bekannt; die andere Seite bleibt es. Gebote ≥ best ask kann es nicht geben
  // (gekreuztes Buch), also beginnt der bekannte Bereich dann bei best ask (endet bei best bid).
  const bidLoEff = x.coverage.bidLo <= bb ? x.coverage.bidLo : ba;
  const askHiEff = x.coverage.askHi >= ba ? x.coverage.askHi : bb;
  const bidLo = Math.max(bidLoEff, Math.ceil(mid - span));
  const askHi = Math.min(askHiEff, Math.floor(mid + span));
  // erste vollständig bekannte Gebotszeile: r·g ≥ bidLo; letzte Angebotszeile: (r+1)·g − 1 ≤ askHi
  const loRow = Math.ceil(bidLo / g);
  const hiRow = Math.floor((askHi + 1) / g) - 1;
  if (loRow > hiRow || x.coverage.bidLo > x.coverage.askHi) return d;
  d.loRow = loRow;
  d.hiRow = hiRow;
  const lim = (hiRow + 1) * g;
  for (let i = x.bids.lowerBound(loRow * g); i < nb && x.bids.px[i]! < lim; i++) {
    const r = Math.floor(x.bids.px[i]! / g);
    d.bids.set(r, (d.bids.get(r) ?? 0) + x.bids.q[i]!);
  }
  for (let i = x.asks.lowerBound(loRow * g); i < x.asks.px.length && x.asks.px[i]! < lim; i++) {
    const r = Math.floor(x.asks.px[i]! / g);
    d.asks.set(r, (d.asks.get(r) ?? 0) + x.asks.q[i]!);
  }
  return d;
}

function headOf(d: DepthState, dseq: number): DepthHead {
  return {
    dseq,
    T: d.T,
    synced: d.synced,
    grid: d.grid,
    bb: d.bb,
    ba: d.ba,
    loRow: d.loRow,
    hiRow: d.hiRow,
  };
}

export function depthSnapMsg(sym: string, d: DepthState, dseq: number, serverMs: number): DsnapMsg {
  return {
    v: BOOK_WIRE_VERSION,
    t: 'dsnap',
    sym,
    serverMs,
    ...headOf(d, dseq),
    b: encodeRows(d.bids),
    a: encodeRows(d.asks),
  };
}

function diffSide(prev: Map<number, number>, next: Map<number, number>): [number, number][] {
  const out: [number, number][] = [];
  for (const [r, q] of next) if (prev.get(r) !== q) out.push([r, q]);
  for (const r of prev.keys()) if (!next.has(r)) out.push([r, 0]);
  return out;
}

/** Delta prev → next (null: nichts geändert, auch der Kopf nicht). Ein anderes Raster ist kein Delta. */
export function depthDeltaMsg(
  sym: string,
  prev: DepthState,
  next: DepthState,
  dseq: number,
  serverMs: number,
): DdeltaMsg | null {
  if (prev.grid !== next.grid) throw new Error('Raster geändert: dsnap senden');
  const b = diffSide(prev.bids, next.bids);
  const a = diffSide(prev.asks, next.asks);
  const same =
    b.length === 0 &&
    a.length === 0 &&
    prev.synced === next.synced &&
    prev.bb === next.bb &&
    prev.ba === next.ba &&
    prev.loRow === next.loRow &&
    prev.hiRow === next.hiRow;
  if (same) return null;
  return {
    v: BOOK_WIRE_VERSION,
    t: 'ddelta',
    sym,
    serverMs,
    ...headOf(next, dseq),
    b: encodeRows(b),
    a: encodeRows(a),
  };
}

export type DepthApply = 'ok' | 'duplicate' | 'gap' | 'nosnap' | 'invalid';

/** Tiefenstand eines Symbols aus dsnap + ddelta (Tap, Hub, Browser). */
export class DepthBook {
  readonly sym: string;
  /** −1: noch kein dsnap. */
  dseq = -1;
  state: DepthState = emptyDepth(1);
  serverMs = 0;

  constructor(sym: string) {
    this.sym = sym;
  }

  get ready(): boolean {
    return this.dseq >= 0;
  }

  reset(): void {
    this.dseq = -1;
    this.state = emptyDepth(1);
  }

  apply(m: DsnapMsg | DdeltaMsg): DepthApply {
    if (m.sym !== this.sym || m.v !== BOOK_WIRE_VERSION) return 'invalid';
    if (m.t === 'dsnap') {
      const s = emptyDepth(m.grid);
      this.setHead(s, m);
      for (const [r, q] of decodeRows(m.b)) if (q > 0) s.bids.set(r, q);
      for (const [r, q] of decodeRows(m.a)) if (q > 0) s.asks.set(r, q);
      this.state = s;
      this.dseq = m.dseq;
      this.serverMs = m.serverMs;
      return 'ok';
    }
    if (this.dseq < 0) return 'nosnap';
    if (m.dseq <= this.dseq) return 'duplicate';
    if (m.dseq !== this.dseq + 1) return 'gap';
    if (m.grid !== this.state.grid) return 'invalid';
    const s = this.state;
    this.setHead(s, m);
    for (const [r, q] of decodeRows(m.b))
      if (q > 0) s.bids.set(r, q);
      else s.bids.delete(r);
    for (const [r, q] of decodeRows(m.a))
      if (q > 0) s.asks.set(r, q);
      else s.asks.delete(r);
    this.dseq = m.dseq;
    this.serverMs = m.serverMs;
    return 'ok';
  }

  private setHead(s: DepthState, m: DepthHead): void {
    s.T = m.T;
    s.synced = m.synced;
    s.bb = m.bb;
    s.ba = m.ba;
    s.loRow = m.loRow;
    s.hiRow = m.hiRow;
  }

  /** Stand als dsnap mit eigener Folgenummer (Verteiler, neuer Client). */
  snapshot(dseq: number, serverMs = this.serverMs): DsnapMsg {
    return depthSnapMsg(this.sym, this.state, dseq, serverMs);
  }
}

// ---------------------------------------------------------------- Verdichtung (Browser)

export interface DepthRow {
  /** untere Preisgrenze der Zeile (price_unit) */
  px: number;
  bid: number;
  ask: number;
}

export interface DepthView {
  /** tatsächliche Zeilenhöhe (price_unit): R, wenn R ein Vielfaches des Rasters ist, sonst das Raster bzw. das nächste Vielfache */
  h: number;
  /** true: gezeichnete Zeile ≠ Chart-Zeile (feiner als das Raster oder kein Vielfaches davon) */
  coarser: boolean;
  /** bekannter Bereich in price_unit [lo, hi) oder null */
  lo: number | null;
  hi: number | null;
  rows: DepthRow[];
  bb: number | null;
  ba: number | null;
}

/**
 * Tiefe auf das Zeilenraster R (price_unit) verdichten. R wird auf ein Vielfaches des Server-Rasters
 * gerundet (aufwärts; kleiner als das Raster geht nicht → coarser). Nur Zeilen, deren Rasterzeilen alle
 * im bekannten Bereich liegen, erscheinen; der Rest ist unbekannt (lo/hi).
 */
export function depthView(d: DepthState, R: number): DepthView {
  const g = d.grid;
  const k = Math.max(1, Math.ceil(R / g));
  const h = k * g;
  const v: DepthView = { h, coarser: h !== R, lo: null, hi: null, rows: [], bb: d.bb, ba: d.ba };
  if (!d.synced || d.loRow === null || d.hiRow === null) return v;
  const lo = Math.ceil(d.loRow / k); // erste vollständige Anzeigezeile
  const hi = Math.floor((d.hiRow + 1) / k) - 1;
  if (lo > hi) return v;
  v.lo = lo * h;
  v.hi = (hi + 1) * h;
  const m = new Map<number, DepthRow>();
  const add = (r: number, q: number, side: 'bid' | 'ask') => {
    const j = Math.floor(r / k);
    if (j < lo || j > hi) return;
    let row = m.get(j);
    if (!row) m.set(j, (row = { px: j * h, bid: 0, ask: 0 }));
    row[side] += q;
  };
  for (const [r, q] of d.bids) add(r, q, 'bid');
  for (const [r, q] of d.asks) add(r, q, 'ask');
  v.rows = [...m.values()].sort((a, b) => a.px - b.px);
  return v;
}
