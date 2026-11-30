// Binärformat der Liquidations-Antwort (GET /api/v1/liquidations; Vertrag in docs/LIQUIDATIONS-API.md).
// Rein, ohne I/O. Gleicher Containeraufbau wie Kacheln und Big Trades (docs/TILE-FORMAT.md), eigenes
// Magic, damit kein anderer Decoder eine solche Antwort liest:
//
//   Byte 0..3   Magic "OFL1"
//   Byte 4..7   Länge H des JSON-Headers (uint32 LE); 8 + H ist ein Vielfaches von 8
//   Byte 8..    Header (UTF-8-JSON, mit Leerzeichen auf die Ausrichtung aufgefüllt)
//   danach      Spalten in der Reihenfolge von header.columns (Länge je Spalte im Header), Little
//               Endian, jede 8-Byte-ausgerichtet und mit Nullbytes aufgefüllt.
//
// Zwei Spaltengruppen:
//   Ereignisse (n Zeilen, ts aufsteigend): je gemeldete Liquidation mit Notional ≥ minUsdt, bei mehr als
//     maxRows je (Bar, Position) die k größten.
//   Bars (m Zeilen, bar aufsteigend): je Bar des Zeitrahmens mit mindestens einer Liquidation die Summen
//     über ALLE Ereignisse (unabhängig von minUsdt): Notional und Anzahl je Position, größtes Ereignis.
// Position (Spalten pos, maxPos): 1 = LONG liquidiert (Zwangsverkauf, Binance-Order SELL),
// 2 = SHORT liquidiert (Zwangskauf, Binance-Order BUY).
// Binance meldet höchstens die größte Liquidation je Sekunde und Symbol: Summen sind Untergrenzen.

import { isTimeframe, TIMEFRAMES } from '../tile/timeframes.ts';

export const LIQ_MAGIC = 0x314c464f; // "OFL1" als uint32 LE
export const LIQ_FORMAT_VERSION = 1;

/** ok: aufgezeichnet. none: not_recorded (vor Beginn), gap (Lücke des Book-Recorders), pending (Zukunft). */
export type LiqCoverageStatus = 'ok' | 'none';
export type LiqCoverageReason = 'not_recorded' | 'gap' | 'pending';

export interface LiqCoverageSpan {
  from: number;
  to: number;
  status: LiqCoverageStatus;
  reason: LiqCoverageReason | null;
}

export interface LiqMeta {
  kind: 'liquidations';
  sym: string;
  tf: string;
  tfSec: number;
  priceDecimals: number;
  qtyDecimals: number;
  tickRefUnits: number;
  from: number;
  to: number;
  /** Schwelle der Einzelereignisse in ganzen USDT (0 = alle). */
  minUsdt: number;
  maxRows: number;
  /** Ereignisse ≥ minUsdt im Zeitraum (vor der Ausdünnung). */
  total: number;
  omitted: number;
  /** Ausdünnung: je (bar, pos) die k größten; null = nicht ausgedünnt. */
  k: number | null;
  /** Beginn der Aufzeichnung (ms) oder null (nie aufgezeichnet). */
  recordingSince: number | null;
  /** Lückenlose Zerlegung von [from, to). */
  coverage: LiqCoverageSpan[];
  dataVersion: string;
  /** Antwort ändert sich nicht mehr (auch mit not_recorded/gap; nie mit pending). */
  final: boolean;
}

export type LiqColumnType = 'i32' | 'f64';

export interface LiqColumnSpec {
  name: string;
  type: LiqColumnType;
  length: number;
}

export interface LiqHeader extends LiqMeta {
  format: number;
  /** Bedeutung der Positionswerte (fest). */
  pos: { '1': 'long'; '2': 'short' };
  n: number;
  m: number;
  columns: LiqColumnSpec[];
}

export interface LiqEventColumns {
  ts: Float64Array;
  /** Beginn der Bar (s). */
  bar: Int32Array;
  /** 1 = Long liquidiert, 2 = Short liquidiert. */
  pos: Int32Array;
  /** Orderpreis (price_unit). */
  px: Int32Array;
  /** Durchschnittspreis (USDT). */
  avgPx: Float64Array;
  /** Ordermenge / gefüllte Menge (Lots). */
  qty: Float64Array;
  filled: Float64Array;
  /** avgPx · gefüllte Menge (USDT). */
  notional: Float64Array;
}

export interface LiqBarColumns {
  bar: Int32Array;
  longN: Float64Array;
  shortN: Float64Array;
  longC: Int32Array;
  shortC: Int32Array;
  /** größtes Einzel-Notional der Bar (USDT) und seine Position. */
  maxN: Float64Array;
  maxPos: Int32Array;
}

export interface LiqData {
  meta: LiqMeta;
  events: LiqEventColumns;
  bars: LiqBarColumns;
}

export interface DecodedLiq extends LiqData {
  header: LiqHeader;
}

export class LiqFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LiqFormatError';
  }
}

const EVENT_COLS: readonly [keyof LiqEventColumns, LiqColumnType][] = [
  ['ts', 'f64'],
  ['bar', 'i32'],
  ['pos', 'i32'],
  ['px', 'i32'],
  ['avgPx', 'f64'],
  ['qty', 'f64'],
  ['filled', 'f64'],
  ['notional', 'f64'],
];
const BAR_COLS: readonly [keyof LiqBarColumns, LiqColumnType][] = [
  ['bar', 'i32'],
  ['longN', 'f64'],
  ['shortN', 'f64'],
  ['longC', 'i32'],
  ['shortC', 'i32'],
  ['maxN', 'f64'],
  ['maxPos', 'i32'],
];
const REASONS: readonly LiqCoverageReason[] = ['not_recorded', 'gap', 'pending'];

const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const align8 = (n: number) => Math.ceil(n / 8) * 8;
const bytesOf = (t: LiqColumnType) => (t === 'i32' ? 4 : 8);
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
const isFin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

export function encodeLiq(data: LiqData): Uint8Array {
  if (!LITTLE_ENDIAN) throw new LiqFormatError('Plattform ist nicht Little Endian');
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
      throw new LiqFormatError(`Spalte ${c.spec.name}: Länge ${c.arr.length} ≠ ${c.spec.length}`);
  const header: LiqHeader = {
    format: LIQ_FORMAT_VERSION,
    ...data.meta,
    pos: { '1': 'long', '2': 'short' },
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
  dv.setUint32(0, LIQ_MAGIC, true);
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

function validateHeader(h: LiqHeader, strict: boolean): void {
  const fail = (msg: string): never => {
    throw new LiqFormatError(`Header: ${msg}`);
  };
  if (h.format !== LIQ_FORMAT_VERSION) fail(`Formatversion ${String(h.format)} nicht unterstützt`);
  if (h.kind !== 'liquidations') fail(`unbekannte Art ${String(h.kind)}`);
  if (typeof h.sym !== 'string' || h.sym.length === 0) fail('sym fehlt');
  if (typeof h.tf !== 'string' || !isTimeframe(h.tf)) fail('tf ungültig');
  if (TIMEFRAMES[h.tf as keyof typeof TIMEFRAMES] !== h.tfSec) fail('tfSec passt nicht');
  for (const k of ['priceDecimals', 'qtyDecimals'] as const)
    if (!isInt(h[k]) || h[k] < 0 || h[k] > 8) fail(`${k} ungültig`);
  if (!isInt(h.tickRefUnits) || h.tickRefUnits <= 0) fail('tickRefUnits ungültig');
  if (!isInt(h.from) || !isInt(h.to) || h.from >= h.to || h.from < 0) fail('Zeitraum ungültig');
  if (h.from % (h.tfSec * 1000) !== 0 || h.to % (h.tfSec * 1000) !== 0)
    fail('Zeitraum nicht ausgerichtet');
  if (!isInt(h.minUsdt) || h.minUsdt < 0) fail('minUsdt ungültig');
  if (!isInt(h.maxRows) || h.maxRows <= 0) fail('maxRows ungültig');
  if (!isInt(h.n) || h.n < 0 || h.n > h.maxRows) fail('n ungültig');
  if (!isInt(h.m) || h.m < 0) fail('m ungültig');
  if (!isInt(h.total) || !isInt(h.omitted) || h.omitted < 0 || h.total !== h.n + h.omitted)
    fail('total/omitted ungültig');
  if (h.omitted === 0 ? h.k !== null : !isInt(h.k) || h.k < 1) fail('k ungültig');
  if (h.recordingSince !== null && !isInt(h.recordingSince)) fail('recordingSince ungültig');
  if (typeof h.dataVersion !== 'string') fail('dataVersion fehlt');
  if (typeof h.final !== 'boolean') fail('final fehlt');
  if (h.pos?.['1'] !== 'long' || h.pos?.['2'] !== 'short') fail('pos-Bedeutung fehlt');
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
          ? REASONS.includes(c.reason as LiqCoverageReason)
          : typeof c.reason === 'string' && /^[a-z][a-z0-9_]{0,31}$/.test(c.reason))
      )
        fail('coverage none: Grund ungültig');
    } else fail(`coverage-Status ${String(c.status)}`);
    at = c.to;
  }
  if (at !== h.to) fail('coverage deckt [from, to) nicht ab');
  // final heißt „ändert sich nicht mehr" – auch mit not_recorded/gap; nur „pending" schließt es aus
  if (h.final && pending) fail('final trotz noch nicht geschriebener Bereiche (pending)');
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

function validateRows(h: LiqHeader, e: LiqEventColumns, b: LiqBarColumns): void {
  const fail = (msg: string): never => {
    throw new LiqFormatError(`Inhalt: ${msg}`);
  };
  const tfMs = h.tfSec * 1000;
  let pts = -Infinity;
  for (let i = 0; i < h.n; i++) {
    const ts = e.ts[i]!;
    if (!isInt(ts) || ts < h.from || ts >= h.to) fail(`Ereignis ${i}: ts außerhalb`);
    if (ts < pts) fail(`Ereignis ${i}: nicht aufsteigend`);
    pts = ts;
    if (e.bar[i]! * 1000 !== ts - (ts % tfMs)) fail(`Ereignis ${i}: bar passt nicht`);
    if (e.pos[i] !== 1 && e.pos[i] !== 2) fail(`Ereignis ${i}: pos ${e.pos[i]}`);
    if (e.px[i]! <= 0) fail(`Ereignis ${i}: Preis ≤ 0`);
    if (!isInt(e.qty[i]) || e.qty[i]! <= 0 || !isInt(e.filled[i]) || e.filled[i]! < 0)
      fail(`Ereignis ${i}: Menge ungültig`);
    if (!isFin(e.avgPx[i]) || e.avgPx[i]! < 0 || !isFin(e.notional[i]) || e.notional[i]! < 0)
      fail(`Ereignis ${i}: avgPx/notional ungültig`);
    if (e.notional[i]! < h.minUsdt) fail(`Ereignis ${i}: unter minUsdt`);
  }
  let pb = -Infinity;
  for (let i = 0; i < h.m; i++) {
    const t = b.bar[i]!;
    if (t <= pb) fail(`Bar ${i}: nicht streng aufsteigend`);
    pb = t;
    if (t * 1000 < h.from || t * 1000 >= h.to || (t * 1000) % tfMs !== 0)
      fail(`Bar ${i}: außerhalb oder nicht ausgerichtet`);
    if (b.longC[i]! < 0 || b.shortC[i]! < 0 || b.longC[i]! + b.shortC[i]! < 1)
      fail(`Bar ${i}: Anzahl ungültig`);
    if (!(b.longN[i]! >= 0) || !(b.shortN[i]! >= 0) || !(b.maxN[i]! >= 0))
      fail(`Bar ${i}: Notional ungültig`);
    if (b.maxPos[i] !== 1 && b.maxPos[i] !== 2) fail(`Bar ${i}: maxPos ungültig`);
  }
}

export function decodeLiq(input: Uint8Array | ArrayBuffer): DecodedLiq {
  if (!LITTLE_ENDIAN) throw new LiqFormatError('Plattform ist nicht Little Endian');
  let u8 = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (u8.byteOffset % 8 !== 0) u8 = u8.slice();
  if (u8.length < 8) throw new LiqFormatError('zu kurz');
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (dv.getUint32(0, true) !== LIQ_MAGIC) throw new LiqFormatError('Magic fehlt');
  const hlen = dv.getUint32(4, true);
  if (8 + hlen > u8.length) throw new LiqFormatError('Header länger als Daten');
  if ((8 + hlen) % 8 !== 0) throw new LiqFormatError('Header nicht ausgerichtet');
  let header: LiqHeader;
  try {
    header = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(u8.subarray(8, 8 + hlen)),
    ) as LiqHeader;
  } catch (e) {
    throw new LiqFormatError(`Header kein JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (typeof header !== 'object' || header === null || Array.isArray(header))
    throw new LiqFormatError('Header ist kein Objekt');
  validateHeader(header, false);
  let off = 8 + hlen;
  const arrays: Record<string, Int32Array | Float64Array> = {};
  for (const c of header.columns) {
    const len = c.length * bytesOf(c.type);
    const padded = align8(len);
    if (off + padded > u8.length) throw new LiqFormatError(`Spalte ${c.name} über das Ende`);
    for (let p = off + len; p < off + padded; p++)
      if (u8[p] !== 0) throw new LiqFormatError(`Spalte ${c.name}: Padding nicht null`);
    const abs = u8.byteOffset + off;
    arrays[c.name] =
      c.type === 'i32'
        ? new Int32Array(u8.buffer, abs, c.length)
        : new Float64Array(u8.buffer, abs, c.length);
    off += padded;
  }
  if (off !== u8.length)
    throw new LiqFormatError(`${u8.length - off} Bytes nach der letzten Spalte`);
  const events = Object.fromEntries(
    EVENT_COLS.map(([k]) => [k, arrays[k]!]),
  ) as unknown as LiqEventColumns;
  const bars = Object.fromEntries(
    BAR_COLS.map(([k]) => [k, arrays[`b.${k}`]!]),
  ) as unknown as LiqBarColumns;
  validateRows(header, events, bars);
  const h = header;
  const meta: LiqMeta = {
    kind: h.kind,
    sym: h.sym,
    tf: h.tf,
    tfSec: h.tfSec,
    priceDecimals: h.priceDecimals,
    qtyDecimals: h.qtyDecimals,
    tickRefUnits: h.tickRefUnits,
    from: h.from,
    to: h.to,
    minUsdt: h.minUsdt,
    maxRows: h.maxRows,
    total: h.total,
    omitted: h.omitted,
    k: h.k,
    recordingSince: h.recordingSince,
    coverage: h.coverage,
    dataVersion: h.dataVersion,
    final: h.final,
  };
  return { header, meta, events, bars };
}
