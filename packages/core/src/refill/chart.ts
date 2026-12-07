// Refill im Chart (Etappe R3, vorläufig; docs/REFILL-API.md, docs/KONZEPT-REFILL.md §10): vorläufige,
// UNKALIBRIERTE Kandidatenregel aus den gespeicherten Rohgrößen von refill_episode und das Binärformat der
// Antwort von GET /api/v1/refills. Rein, ohne I/O, browsertauglich.
//
// Vorläufige Regel (Version RFL_RULE, Parameter je Anfrage; Kalibrierung folgt in R2):
//   gültig      keines der Kennzeichen GAP_BOOK, GAP_TRADES, GAP_DETECTOR, COVERAGE_OUT, NO_BOOK, TAIL_OPEN und
//               keine Stichprobe unter F (SAMPLED_BELOW_F – nie ein Ereignis); V0, V1(1 s) und x10 bekannt
//   Größe       G · P ≥ minUsdt (gehandeltes Volumen der angreifenden Seite an der Stufe)
//   Preis hält  V1(1 s) > 0 (die Stufe ist 1 s nach dem Ende noch sichtbar) und x10 · Tick < xBp/10 000 · P
//               (von t0 bis 10 s nach dem Ende, Fenster [t0, t_last + 10 s], höchstens xBp Basispunkte jenseits von
//               P gehandelt; die X = 10 Ticks
//               der Klassenregel rv 1 sind bei BTC 1 USDT ≈ 0,2 Bp und damit fast immer „Durchbruch")
//   Nachschub   N = G − (V0 − V1(1 s)) > 0 und N ≥ nPct/100 · G
//   vorher      (Standard, abschaltbar) V0 > 0: die Stufe war vor t0 sichtbar. Ohne diese Bedingung zählt auch
//   sichtbar    eine Stufe, die erst im selben 100-ms-Takt wie der erste Trade erschien (V0 = 0, Kennzeichen
//               V0_NULL; gemessen 34–46 % der übrigen Kandidaten) – dort ist „nachgeladen" nicht von „neu gestellt"
//               zu unterscheiden.
// Alle Vergleiche ganzzahlig (wie classify): Mengen in Lots, Preise in price_unit.
//
// Binärformat (Containeraufbau wie Kacheln, Big Trades, Liquidationen – docs/TILE-FORMAT.md), eigenes Magic:
//   Byte 0..3   Magic "RFL1"
//   Byte 4..7   Länge H des JSON-Headers (uint32 LE); 8 + H ist ein Vielfaches von 8
//   Byte 8..    Header (UTF-8-JSON, mit Leerzeichen auf die Ausrichtung aufgefüllt)
//   danach      Spalten in der Reihenfolge von header.columns, Little Endian, je 8-Byte-ausgerichtet
// Zwei Spaltengruppen:
//   Ereignisse (n Zeilen, ts aufsteigend): Kandidaten der Regel, bei mehr als maxRows je (Bar, Seite) die k
//     größten nach G · P.
//   Bars (m Zeilen, bar aufsteigend): je Bar mit mindestens einem Kandidaten Anzahl und Σ G · P, Σ N · P je
//     Seite über ALLE Kandidaten (unabhängig von der Ausdünnung).
// Seite: 1 = Bid-Stufe (Verkäufer greifen an, Käufer laden nach), 2 = Ask-Stufe (Käufer greifen an,
// Verkäufer laden nach).

import { isTimeframe, TIMEFRAMES } from '../tile/timeframes.ts';
import { FLAG } from './types.ts';

export const RFL_MAGIC = 0x314c4652; // "RFL1" als uint32 LE
export const RFL_FORMAT_VERSION = 1;
/** Kennung der vorläufigen Regel (Teil jeder Antwort; ändert sich mit jeder Regeländerung). */
export const RFL_RULE = 'r3-provisional-1';

/** Kennzeichen, die eine Episode für die Anzeige ausschließen (ungültig oder Stichprobe unter F). */
export const RFL_EXCLUDE_MASK =
  FLAG.GAP_BOOK |
  FLAG.GAP_TRADES |
  FLAG.GAP_DETECTOR |
  FLAG.COVERAGE_OUT |
  FLAG.NO_BOOK |
  FLAG.TAIL_OPEN |
  FLAG.SAMPLED_BELOW_F;

/** Grenzen und Standardwerte der Regelparameter. */
export const RFL_MIN_USDT_FLOOR = 10_000;
export const RFL_MAX_MIN_USDT = 100_000_000;
export const RFL_DEFAULT_MIN_USDT: Record<string, number> = { BTCUSDT: 100_000, ETHUSDT: 100_000 };
export const RFL_DEFAULT_MIN_USDT_OTHER = 100_000;
export const RFL_N_PCT_MAX = 500;
export const RFL_DEFAULT_N_PCT = 50;
/** Preis hält: höchstens so viele Basispunkte jenseits von P in [t0, t_last + 10 s] (Standard). */
export const RFL_DEFAULT_X_BP = 2;
export const RFL_X_BP_MAX = 50;

/**
 * Tagestabelle der Kandidaten (refill_cand, R3b): Version der Ableitung aus refill_episode. Abgeleitet wird die
 * weiteste Menge, die bei JEDER Reglerstellung Kandidat sein kann: gültig (RFL_EXCLUDE_MASK frei, also auch keine
 * Stichprobe unter F), V0/V1(1 s)/x10 bekannt, V1 > 0, N > 0, x10 · Tick < RFL_X_BP_MAX/10 000 · P. Größe (min ≥ F),
 * Anteil N, xBp ≤ RFL_X_BP_MAX, pre, v0min und Ort filtert die Abfrage. Erhöhen, wenn sich diese Menge oder die
 * Spalten ändern (der Batch bzw. `main.ts cand` leitet dann neu ab; die API zeigt nur Tage der aktuellen Version).
 */
export const RFL_CAND_DV = 1;

/** Größenklasse ub = ⌊log2(G · P / 10 000 USDT)⌋ in 0…15 (refill_cand.ub). */
export function rflSizeClass(usdt: number): number {
  if (!(usdt > 0)) return 0;
  return Math.max(0, Math.min(15, Math.floor(Math.log2(usdt / 10_000))));
}

/**
 * SQL-Ausdruck der Größenklasse (refill_cand.ub) für ein Notional in USDT (numeric-Ausdruck): dieselbe Formel wie die
 * Ableitung (core refill/cand-sql.ts). Weil ⌊log2(·)⌋ monoton ist, gilt für jede Zeile mit G · P ≥ minUsdt
 * ub ≥ rflClassSql(minUsdt) – die Abfrage liest mit `ub >= rflClassSql(min)` genau die nötigen Klassen.
 */
export function rflClassSql(usdtNumeric: string): string {
  return `least(15, greatest(0, floor(log(2::numeric, greatest((${usdtNumeric}) / 10000, 1)))))::smallint`;
}

/** Ortsfilter (zuschaltbar): nur Kandidaten nahe pdh/pdl, VAH/VAL des Vortags oder am neuen 4-h-Extrem. */
export type RflLoc = 'all' | 'levels';

export interface RflRule {
  minUsdt: number;
  nPct: number;
  xBp: number;
  /** V0 > 0 verlangen (Stufe vorher sichtbar) */
  pre: boolean;
  /** sichtbar vorher mindestens so viel: V0 · P ≥ v0MinUsdt (0 = keine Bedingung) */
  v0MinUsdt: number;
}

/** Die für die Regel nötigen gespeicherten Felder einer Episode (Lots, price_unit, Ticks). */
export interface RflEpisodeFields {
  px: number;
  g: number;
  v0: number | null;
  v1: number | null;
  x10: number | null;
  flags: number;
}

/**
 * Referenzumsetzung der vorläufigen Regel (die API rechnet dieselbe Bedingung in SQL; ein DB-Test vergleicht
 * beide). `unitsPerUsdt` = 10^(priceDecimals + qtyDecimals): G · P in price_unit·qty_unit je USDT.
 */
export function isRefillCandidate(
  e: RflEpisodeFields,
  r: RflRule,
  tickUnits: number,
  unitsPerUsdt: number,
): boolean {
  if ((e.flags & RFL_EXCLUDE_MASK) !== 0) return false;
  if (e.v0 === null || e.v1 === null || e.x10 === null) return false;
  if (r.pre && !(e.v0 > 0)) return false;
  if (e.v0 * e.px < r.v0MinUsdt * unitsPerUsdt) return false;
  if (e.g * e.px < r.minUsdt * unitsPerUsdt) return false;
  if (!(e.v1 > 0)) return false;
  if (!(e.x10 * tickUnits * 10_000 < r.xBp * e.px)) return false;
  const n = e.g - (e.v0 - e.v1);
  if (!(n > 0)) return false;
  return n * 100 >= r.nPct * e.g;
}

/** Nachschub N = G − (V0 − V1) (Untergrenze; ≤ 0 → 0). */
export function refillN(g: number, v0: number, v1: number): number {
  return Math.max(0, g - (v0 - v1));
}

// ---------------------------------------------------------------- Format

/** ok: berechnet; none: not_computed (kein gespeicherter Tag), gap (Lücke der Erkennung), pending (Tag offen). */
export type RflCoverageStatus = 'ok' | 'none';
export type RflCoverageReason = 'not_computed' | 'gap' | 'pending';

export interface RflCoverageSpan {
  from: number;
  to: number;
  status: RflCoverageStatus;
  reason: RflCoverageReason | null;
}

export interface RflMeta {
  kind: 'refills';
  sym: string;
  tf: string;
  tfSec: number;
  priceDecimals: number;
  qtyDecimals: number;
  tickRefUnits: number;
  from: number;
  to: number;
  /**
   * Regelkennung (RFL_RULE) und Parameter; provisional = true: Schwellen nicht kalibriert. Diese Fassung schreibt
   * nur true; der Decoder nimmt auch false an (künftige kalibrierte Regel R2), damit ein alter Browser nicht
   * am Format scheitert.
   */
  rule: string;
  provisional: boolean;
  minUsdt: number;
  nPct: number;
  xBp: number;
  /** V0 > 0 verlangt (Stufe vorher sichtbar) */
  pre: boolean;
  /** Mindestgröße des vorher Sichtbaren V0 · P (USDT), 0 = keine */
  v0MinUsdt: number;
  loc: RflLoc;
  /**
   * Ortsfilter: gespeicherte Tage im Bereich ohne Vortageslevel (keine 1-min-Bars bzw. kein Tagesprofil des
   * Vortags) – dort wirkt nur das 4-h-Extrem; 0 ohne Ortsfilter
   */
  locMissingDays: number;
  /** größte Mindestgröße F (USDT) der gespeicherten Tage im Bereich (darunter nichts gespeichert) oder null */
  storedMinUsdt: number | null;
  maxRows: number;
  /** Kandidaten im Zeitraum (vor der Ausdünnung) */
  total: number;
  omitted: number;
  /** Ausdünnung: je (bar, side) die k größten; null = nicht ausgedünnt */
  k: number | null;
  /** gelesene Episoden (gespeicherte Zeilen im Bereich, aus refill_hour) */
  scanned: number;
  coverage: RflCoverageSpan[];
  dataVersion: string;
  final: boolean;
}

export type RflColumnType = 'i32' | 'f64';

export interface RflColumnSpec {
  name: string;
  type: RflColumnType;
  length: number;
}

export interface RflHeader extends RflMeta {
  format: number;
  side: { '1': 'bid'; '2': 'ask' };
  n: number;
  m: number;
  columns: RflColumnSpec[];
}

export interface RflEventColumns {
  /** t0 (ms) */
  ts: Float64Array;
  /** Dauer t_last − t0 (ms) */
  dur: Int32Array;
  /** Beginn der Bar (s) */
  bar: Int32Array;
  /** 1 = Bid-Stufe, 2 = Ask-Stufe */
  side: Int32Array;
  /** Preis der Stufe (price_unit) */
  px: Int32Array;
  /** gehandelt G, sichtbar vorher V0, sichtbar nachher V1(1 s), Nachschub N (Lots) */
  g: Float64Array;
  v0: Float64Array;
  v1: Float64Array;
  nq: Float64Array;
  /** G · P in USDT */
  usdt: Float64Array;
  /** x10 (Ticks jenseits von P in 10 s) */
  x10: Int32Array;
  nTrades: Int32Array;
  /** Kennzeichen der Episode (nur nicht ausschließende, z. B. V0_NULL, Teil-Kennzeichen) */
  flags: Int32Array;
}

export interface RflBarColumns {
  bar: Int32Array;
  bidC: Int32Array;
  askC: Int32Array;
  /** Σ G · P bzw. Σ N · P (USDT) */
  bidG: Float64Array;
  askG: Float64Array;
  bidN: Float64Array;
  askN: Float64Array;
}

export interface RflData {
  meta: RflMeta;
  events: RflEventColumns;
  bars: RflBarColumns;
}

export interface DecodedRfl extends RflData {
  header: RflHeader;
}

export class RflFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RflFormatError';
  }
}

const EVENT_COLS: readonly [keyof RflEventColumns, RflColumnType][] = [
  ['ts', 'f64'],
  ['dur', 'i32'],
  ['bar', 'i32'],
  ['side', 'i32'],
  ['px', 'i32'],
  ['g', 'f64'],
  ['v0', 'f64'],
  ['v1', 'f64'],
  ['nq', 'f64'],
  ['usdt', 'f64'],
  ['x10', 'i32'],
  ['nTrades', 'i32'],
  ['flags', 'i32'],
];
const BAR_COLS: readonly [keyof RflBarColumns, RflColumnType][] = [
  ['bar', 'i32'],
  ['bidC', 'i32'],
  ['askC', 'i32'],
  ['bidG', 'f64'],
  ['askG', 'f64'],
  ['bidN', 'f64'],
  ['askN', 'f64'],
];
const REASONS: readonly RflCoverageReason[] = ['not_computed', 'gap', 'pending'];

const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const align8 = (n: number) => Math.ceil(n / 8) * 8;
const bytesOf = (t: RflColumnType) => (t === 'i32' ? 4 : 8);
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
const isFin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

export function encodeRfl(data: RflData): Uint8Array {
  if (!LITTLE_ENDIAN) throw new RflFormatError('Plattform ist nicht Little Endian');
  const n = data.events.ts.length;
  const m = data.bars.bar.length;
  const cols = [
    ...EVENT_COLS.map(([k, type]) => ({
      spec: { name: k, type, length: n },
      arr: data.events[k] as Int32Array | Float64Array,
    })),
    ...BAR_COLS.map(([k, type]) => ({
      spec: { name: `b.${k}`, type, length: m },
      arr: data.bars[k] as Int32Array | Float64Array,
    })),
  ];
  for (const c of cols)
    if (c.arr.length !== c.spec.length)
      throw new RflFormatError(`Spalte ${c.spec.name}: Länge ${c.arr.length} ≠ ${c.spec.length}`);
  const header: RflHeader = {
    format: RFL_FORMAT_VERSION,
    ...data.meta,
    side: { '1': 'bid', '2': 'ask' },
    n,
    m,
    columns: cols.map((c) => c.spec),
  };
  validateHeader(header, true);
  validateRows(header, data.events, data.bars);
  let json = JSON.stringify(header);
  let hdr = new TextEncoder().encode(json);
  const pad = align8(8 + hdr.length) - (8 + hdr.length);
  if (pad > 0) {
    json += ' '.repeat(pad);
    hdr = new TextEncoder().encode(json);
  }
  let total = 8 + hdr.length;
  for (const c of cols) total += align8(c.spec.length * bytesOf(c.spec.type));
  const buf = new ArrayBuffer(total);
  const u8 = new Uint8Array(buf);
  const dv = new DataView(buf);
  dv.setUint32(0, RFL_MAGIC, true);
  dv.setUint32(4, hdr.length, true);
  u8.set(hdr, 8);
  let off = 8 + hdr.length;
  for (const c of cols) {
    const len = c.spec.length * bytesOf(c.spec.type);
    u8.set(new Uint8Array(c.arr.buffer, c.arr.byteOffset, len), off);
    off += align8(len);
  }
  return u8;
}

function validateHeader(h: RflHeader, strict: boolean): void {
  const fail = (msg: string): never => {
    throw new RflFormatError(`Header: ${msg}`);
  };
  if (h.format !== RFL_FORMAT_VERSION) fail(`Formatversion ${String(h.format)} nicht unterstützt`);
  if (h.kind !== 'refills') fail(`unbekannte Art ${String(h.kind)}`);
  if (typeof h.sym !== 'string' || h.sym.length === 0) fail('sym fehlt');
  if (typeof h.tf !== 'string' || !isTimeframe(h.tf)) fail('tf ungültig');
  if (TIMEFRAMES[h.tf as keyof typeof TIMEFRAMES] !== h.tfSec) fail('tfSec passt nicht');
  for (const k of ['priceDecimals', 'qtyDecimals'] as const)
    if (!isInt(h[k]) || h[k] < 0 || h[k] > 8) fail(`${k} ungültig`);
  if (!isInt(h.tickRefUnits) || h.tickRefUnits <= 0) fail('tickRefUnits ungültig');
  if (!isInt(h.from) || !isInt(h.to) || h.from >= h.to || h.from < 0) fail('Zeitraum ungültig');
  if (h.from % (h.tfSec * 1000) !== 0 || h.to % (h.tfSec * 1000) !== 0)
    fail('Zeitraum nicht ausgerichtet');
  if (typeof h.rule !== 'string' || h.rule.length === 0) fail('rule fehlt');
  // ehrliche Kennzeichnung: diese Fassung des Formats kennt nur vorläufige Regeln
  if (strict ? h.provisional !== true : typeof h.provisional !== 'boolean')
    fail('provisional fehlt');
  if (!isInt(h.minUsdt) || h.minUsdt < 0) fail('minUsdt ungültig');
  if (!isInt(h.nPct) || h.nPct < 0) fail('nPct ungültig');
  if (!isInt(h.xBp) || h.xBp < 1) fail('xBp ungültig');
  if (typeof h.pre !== 'boolean') fail('pre ungültig');
  // ältere Antworten (vor der Korrektur nach dem Review, z. B. noch im Browser-Cache) kennen diese Felder nicht:
  // der Decoder setzt 0 (= damals ohne diese Bedingung bzw. ohne Meldung)
  if (!strict) {
    h.v0MinUsdt ??= 0;
    h.locMissingDays ??= 0;
  }
  if (!isInt(h.v0MinUsdt) || h.v0MinUsdt < 0) fail('v0MinUsdt ungültig');
  if (!isInt(h.locMissingDays) || h.locMissingDays < 0) fail('locMissingDays ungültig');
  if (strict ? h.loc !== 'all' && h.loc !== 'levels' : typeof h.loc !== 'string')
    fail('loc ungültig');
  if (h.storedMinUsdt !== null && !isFin(h.storedMinUsdt)) fail('storedMinUsdt ungültig');
  if (!isInt(h.maxRows) || h.maxRows <= 0) fail('maxRows ungültig');
  if (!isInt(h.n) || h.n < 0 || h.n > h.maxRows) fail('n ungültig');
  if (!isInt(h.m) || h.m < 0) fail('m ungültig');
  if (!isInt(h.total) || !isInt(h.omitted) || h.omitted < 0 || h.total !== h.n + h.omitted)
    fail('total/omitted ungültig');
  if (h.omitted === 0 ? h.k !== null : !isInt(h.k) || h.k < 1) fail('k ungültig');
  if (!isInt(h.scanned) || h.scanned < 0) fail('scanned ungültig');
  if (typeof h.dataVersion !== 'string') fail('dataVersion fehlt');
  if (typeof h.final !== 'boolean') fail('final fehlt');
  if (h.side?.['1'] !== 'bid' || h.side?.['2'] !== 'ask') fail('side-Bedeutung fehlt');
  if (!Array.isArray(h.coverage) || h.coverage.length === 0) fail('coverage fehlt');
  let at = h.from;
  let pending = false;
  for (const c of h.coverage) {
    if (typeof c !== 'object' || c === null) fail('coverage-Eintrag ungültig');
    if (c.from !== at || !isInt(c.to) || c.to <= c.from || c.to > h.to)
      fail('coverage nicht lückenlos aufsteigend');
    if (c.status === 'ok') {
      if (c.reason !== null) fail('coverage ok mit Grund');
    } else if (c.status === 'none') {
      if (c.reason === 'pending') pending = true;
      if (
        !(strict
          ? REASONS.includes(c.reason as RflCoverageReason)
          : typeof c.reason === 'string' && /^[a-z][a-z0-9_]{0,31}$/.test(c.reason))
      )
        fail('coverage none: Grund ungültig');
    } else fail(`coverage-Status ${String(c.status)}`);
    at = c.to;
  }
  if (at !== h.to) fail('coverage deckt [from, to) nicht ab');
  if (h.final && pending) fail('final trotz offener Tage (pending)');
  const expect = [
    ...EVENT_COLS.map(([k, t]) => [k, t, h.n] as const),
    ...BAR_COLS.map(([k, t]) => [`b.${k}`, t, h.m] as const),
  ];
  if (!Array.isArray(h.columns) || h.columns.length !== expect.length) fail('columns ungültig');
  expect.forEach(([k, type, len], i) => {
    const c = h.columns[i];
    if (!c || c.name !== k || c.type !== type || c.length !== len)
      fail(`Spalte ${i}: erwartet ${k} ${type}[${len}]`);
  });
}

function validateRows(h: RflHeader, e: RflEventColumns, b: RflBarColumns): void {
  const fail = (msg: string): never => {
    throw new RflFormatError(`Inhalt: ${msg}`);
  };
  const tfMs = h.tfSec * 1000;
  let pts = -Infinity;
  for (let i = 0; i < h.n; i++) {
    const ts = e.ts[i]!;
    if (!isInt(ts) || ts < h.from || ts >= h.to) fail(`Ereignis ${i}: ts außerhalb`);
    if (ts < pts) fail(`Ereignis ${i}: nicht aufsteigend`);
    pts = ts;
    if (e.bar[i]! * 1000 !== ts - (ts % tfMs)) fail(`Ereignis ${i}: bar passt nicht`);
    if (e.side[i] !== 1 && e.side[i] !== 2) fail(`Ereignis ${i}: side ${e.side[i]}`);
    if (e.px[i]! <= 0) fail(`Ereignis ${i}: Preis ≤ 0`);
    if (e.dur[i]! < 0) fail(`Ereignis ${i}: Dauer < 0`);
    for (const k of ['g', 'v0', 'v1', 'nq'] as const)
      if (!isInt(e[k][i]) || e[k][i]! < 0) fail(`Ereignis ${i}: ${k} ungültig`);
    if (!(e.g[i]! > 0) || !(e.v1[i]! > 0) || !(e.nq[i]! > 0)) fail(`Ereignis ${i}: kein Kandidat`);
    if (h.pre && !(e.v0[i]! > 0)) fail(`Ereignis ${i}: V0 = 0 trotz pre`);
    if ((e.v0[i]! * e.px[i]!) / 10 ** (h.priceDecimals + h.qtyDecimals) < h.v0MinUsdt * (1 - 1e-9))
      fail(`Ereignis ${i}: V0 unter v0MinUsdt`);
    if (!isFin(e.usdt[i]) || e.usdt[i]! < h.minUsdt * (1 - 1e-9))
      fail(`Ereignis ${i}: unter minUsdt`);
    if ((e.flags[i]! & RFL_EXCLUDE_MASK) !== 0) fail(`Ereignis ${i}: ausgeschlossenes Kennzeichen`);
  }
  let pb = -Infinity;
  for (let i = 0; i < h.m; i++) {
    const t = b.bar[i]!;
    if (t <= pb) fail(`Bar ${i}: nicht streng aufsteigend`);
    pb = t;
    if (t * 1000 < h.from || t * 1000 >= h.to || (t * 1000) % tfMs !== 0)
      fail(`Bar ${i}: außerhalb oder nicht ausgerichtet`);
    if (b.bidC[i]! < 0 || b.askC[i]! < 0 || b.bidC[i]! + b.askC[i]! < 1)
      fail(`Bar ${i}: Anzahl ungültig`);
    for (const k of ['bidG', 'askG', 'bidN', 'askN'] as const)
      if (!(b[k][i]! >= 0)) fail(`Bar ${i}: ${k} ungültig`);
  }
}

export function decodeRfl(input: Uint8Array | ArrayBuffer): DecodedRfl {
  if (!LITTLE_ENDIAN) throw new RflFormatError('Plattform ist nicht Little Endian');
  let u8 = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (u8.byteOffset % 8 !== 0) u8 = u8.slice();
  if (u8.length < 8) throw new RflFormatError('zu kurz');
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (dv.getUint32(0, true) !== RFL_MAGIC) throw new RflFormatError('Magic fehlt');
  const hlen = dv.getUint32(4, true);
  if (8 + hlen > u8.length) throw new RflFormatError('Header länger als Daten');
  if ((8 + hlen) % 8 !== 0) throw new RflFormatError('Header nicht ausgerichtet');
  let header: RflHeader;
  try {
    header = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(u8.subarray(8, 8 + hlen)),
    ) as RflHeader;
  } catch (e) {
    throw new RflFormatError(`Header kein JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (typeof header !== 'object' || header === null || Array.isArray(header))
    throw new RflFormatError('Header ist kein Objekt');
  validateHeader(header, false);
  let off = 8 + hlen;
  const arrays: Record<string, Int32Array | Float64Array> = {};
  for (const c of header.columns) {
    const len = c.length * bytesOf(c.type);
    const padded = align8(len);
    if (off + padded > u8.length) throw new RflFormatError(`Spalte ${c.name} über das Ende`);
    for (let p = off + len; p < off + padded; p++)
      if (u8[p] !== 0) throw new RflFormatError(`Spalte ${c.name}: Padding nicht null`);
    const abs = u8.byteOffset + off;
    arrays[c.name] =
      c.type === 'i32'
        ? new Int32Array(u8.buffer, abs, c.length)
        : new Float64Array(u8.buffer, abs, c.length);
    off += padded;
  }
  if (off !== u8.length)
    throw new RflFormatError(`${u8.length - off} Bytes nach der letzten Spalte`);
  const events = Object.fromEntries(
    EVENT_COLS.map(([k]) => [k, arrays[k]!]),
  ) as unknown as RflEventColumns;
  const bars = Object.fromEntries(
    BAR_COLS.map(([k]) => [k, arrays[`b.${k}`]!]),
  ) as unknown as RflBarColumns;
  validateRows(header, events, bars);
  const h = header;
  const meta: RflMeta = {
    kind: h.kind,
    sym: h.sym,
    tf: h.tf,
    tfSec: h.tfSec,
    priceDecimals: h.priceDecimals,
    qtyDecimals: h.qtyDecimals,
    tickRefUnits: h.tickRefUnits,
    from: h.from,
    to: h.to,
    rule: h.rule,
    provisional: h.provisional,
    minUsdt: h.minUsdt,
    nPct: h.nPct,
    xBp: h.xBp,
    pre: h.pre,
    v0MinUsdt: h.v0MinUsdt,
    locMissingDays: h.locMissingDays,
    loc: h.loc,
    storedMinUsdt: h.storedMinUsdt,
    maxRows: h.maxRows,
    total: h.total,
    omitted: h.omitted,
    k: h.k,
    scanned: h.scanned,
    coverage: h.coverage,
    dataVersion: h.dataVersion,
    final: h.final,
  };
  return { header, meta, events, bars };
}
