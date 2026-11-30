// Binärformat der Eingaben für die geschätzten Liquidationszonen (GET /api/v1/liqzones/input; Vertrag in
// docs/LIQZONES-API.md). Rein, ohne I/O. Gleicher Containeraufbau wie Kacheln, Big Trades und
// Liquidationen, eigenes Magic:
//
//   Byte 0..3   Magic "OFZ1"
//   Byte 4..7   Länge H des JSON-Headers (uint32 LE); 8 + H ist ein Vielfaches von 8
//   Byte 8..    Header (UTF-8-JSON, mit Leerzeichen auf die Ausrichtung aufgefüllt)
//   danach      Spalten in der Reihenfolge von header.columns, Little Endian, jede 8-Byte-ausgerichtet
//               und mit Nullbytes aufgefüllt.
//
// Spalten:
//   Minuten (n = (to − from)/60 000 Zeilen, dicht, Zeile i = Minute from + i·60 000):
//     lo, hi (i32, price_unit), buyQ, sellQ (f64, Lots; Taker-Kauf/-Verkauf). Eine Minute ohne Kerze
//     (kein Handel, fehlend, nicht verfügbar) hat buyQ = sellQ = 0 und lo = hi = 0.
//   OI (m Zeilen, oiTs aufsteigend, im 5-Minuten-Raster, from ≤ oiTs ≤ to): oiTs (f64, ms), oi (f64,
//     Lots) – Stand zum Zeitpunkt oiTs.
// Die Zonen rechnet der Client (packages/core/src/liqzone/engine.ts); der Server liefert nur Eingaben.

export const LZ_INPUT_MAGIC = 0x315a464f; // "OFZ1" als uint32 LE
export const LZ_INPUT_FORMAT_VERSION = 1;

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const OI_STEP_MS = 300_000;

/**
 * ok: Daten vollständig. partial: rechenbar, aber eingeschränkt (oi_interp, oi_gap, bars_provisional).
 * none: keine Eingabe (not_available, bars_missing, pending).
 */
export type LzCoverageStatus = 'ok' | 'partial' | 'none';
export type LzCoverageReason =
  'not_available' | 'oi_interp' | 'oi_gap' | 'bars_missing' | 'bars_provisional' | 'pending';

export const LZ_REASON_STATUS: Readonly<Record<LzCoverageReason, LzCoverageStatus>> = {
  not_available: 'none',
  pending: 'none',
  bars_missing: 'none',
  oi_gap: 'partial',
  oi_interp: 'partial',
  bars_provisional: 'partial',
};

export interface LzCoverageSpan {
  from: number;
  to: number;
  status: LzCoverageStatus;
  reason: LzCoverageReason | null;
}

export interface LzInputMeta {
  kind: 'liqzone-input';
  sym: string;
  /** [from, to) in ms, an UTC-Tagen ausgerichtet. */
  from: number;
  to: number;
  priceDecimals: number;
  qtyDecimals: number;
  tickRefUnits: number;
  /** Zeilenhöhe des Modellrasters in price_unit (100 Referenz-Ticks). */
  gridUnits: number;
  /** Erster OI-Punkt des Symbols (ms) oder null. */
  oiSince: number | null;
  /** Lückenlose Zerlegung von [from, to). */
  coverage: LzCoverageSpan[];
  dataVersion: string;
  /** Antwort ändert sich nicht mehr (nie mit pending). */
  final: boolean;
  /** Modell, für das die Eingaben gedacht sind. */
  modelHint: 'LZ1';
}

export type LzColumnType = 'i32' | 'f64';

export interface LzColumnSpec {
  name: string;
  type: LzColumnType;
  length: number;
}

export interface LzInputHeader extends LzInputMeta {
  format: number;
  n: number;
  m: number;
  columns: LzColumnSpec[];
}

export interface LzMinuteColumns {
  lo: Int32Array;
  hi: Int32Array;
  buyQ: Float64Array;
  sellQ: Float64Array;
}

export interface LzOiColumns {
  oiTs: Float64Array;
  oi: Float64Array;
}

export interface LzInputData {
  meta: LzInputMeta;
  minutes: LzMinuteColumns;
  oi: LzOiColumns;
}

export interface DecodedLzInput extends LzInputData {
  header: LzInputHeader;
}

export class LzFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LzFormatError';
  }
}

const MINUTE_COLS: readonly [keyof LzMinuteColumns, LzColumnType][] = [
  ['lo', 'i32'],
  ['hi', 'i32'],
  ['buyQ', 'f64'],
  ['sellQ', 'f64'],
];
const OI_COLS: readonly [keyof LzOiColumns, LzColumnType][] = [
  ['oiTs', 'f64'],
  ['oi', 'f64'],
];
const REASONS = Object.keys(LZ_REASON_STATUS) as LzCoverageReason[];

const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const align8 = (n: number) => Math.ceil(n / 8) * 8;
const bytesOf = (t: LzColumnType) => (t === 'i32' ? 4 : 8);
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);

export function encodeLzInput(data: LzInputData): Uint8Array {
  if (!LITTLE_ENDIAN) throw new LzFormatError('Plattform ist nicht Little Endian');
  const n = data.minutes.lo.length;
  const m = data.oi.oiTs.length;
  const cols = [
    ...MINUTE_COLS.map(([k, type]) => ({
      spec: { name: k, type, length: n },
      arr: data.minutes[k] as Int32Array | Float64Array,
    })),
    ...OI_COLS.map(([k, type]) => ({
      spec: { name: k, type, length: m },
      arr: data.oi[k] as Float64Array,
    })),
  ];
  for (const c of cols)
    if (c.arr.length !== c.spec.length)
      throw new LzFormatError(`Spalte ${c.spec.name}: Länge ${c.arr.length} ≠ ${c.spec.length}`);
  const header: LzInputHeader = {
    format: LZ_INPUT_FORMAT_VERSION,
    ...data.meta,
    n,
    m,
    columns: cols.map((c) => c.spec),
  };
  validateHeader(header, true);
  validateRows(header, data.minutes, data.oi);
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
  dv.setUint32(0, LZ_INPUT_MAGIC, true);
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

function validateHeader(h: LzInputHeader, strict: boolean): void {
  const fail = (msg: string): never => {
    throw new LzFormatError(`Header: ${msg}`);
  };
  if (h.format !== LZ_INPUT_FORMAT_VERSION)
    fail(`Formatversion ${String(h.format)} nicht unterstützt`);
  if (h.kind !== 'liqzone-input') fail(`unbekannte Art ${String(h.kind)}`);
  if (h.modelHint !== 'LZ1') fail('modelHint ungültig');
  if (typeof h.sym !== 'string' || h.sym.length === 0) fail('sym fehlt');
  for (const k of ['priceDecimals', 'qtyDecimals'] as const)
    if (!isInt(h[k]) || h[k] < 0 || h[k] > 8) fail(`${k} ungültig`);
  if (!isInt(h.tickRefUnits) || h.tickRefUnits <= 0) fail('tickRefUnits ungültig');
  if (!isInt(h.gridUnits) || h.gridUnits <= 0) fail('gridUnits ungültig');
  if (!isInt(h.from) || !isInt(h.to) || h.from >= h.to || h.from < 0) fail('Zeitraum ungültig');
  if (h.from % DAY_MS !== 0 || h.to % DAY_MS !== 0)
    fail('Zeitraum nicht an UTC-Tagen ausgerichtet');
  if (h.oiSince !== null && (!isInt(h.oiSince) || h.oiSince % OI_STEP_MS !== 0))
    fail('oiSince ungültig');
  if (typeof h.dataVersion !== 'string') fail('dataVersion fehlt');
  if (typeof h.final !== 'boolean') fail('final fehlt');
  if (!isInt(h.n) || h.n !== (h.to - h.from) / MINUTE_MS) fail('n passt nicht zum Zeitraum');
  if (!isInt(h.m) || h.m < 0 || h.m > (h.to - h.from) / OI_STEP_MS + 1) fail('m ungültig');
  if (!Array.isArray(h.coverage) || h.coverage.length === 0) fail('coverage fehlt');
  let at = h.from;
  let pending = false;
  for (const c of h.coverage) {
    if (typeof c !== 'object' || c === null) fail('coverage-Eintrag ungültig');
    if (c.from !== at || !isInt(c.to) || c.to <= c.from || c.to > h.to || c.to % MINUTE_MS !== 0)
      fail('coverage nicht lückenlos aufsteigend');
    if (c.status === 'ok') {
      if (c.reason !== null) fail('coverage ok mit Grund');
    } else if (c.status === 'partial' || c.status === 'none') {
      if (c.reason === 'pending') pending = true;
      const known = REASONS.includes(c.reason as LzCoverageReason);
      if (
        strict ? !known : typeof c.reason !== 'string' || !/^[a-z][a-z0-9_]{0,31}$/.test(c.reason)
      )
        fail('coverage: Grund ungültig');
      if (known && LZ_REASON_STATUS[c.reason as LzCoverageReason] !== c.status)
        fail(`coverage: Status ${c.status} passt nicht zu ${String(c.reason)}`);
    } else fail(`coverage-Status ${String(c.status)}`);
    at = c.to;
  }
  if (at !== h.to) fail('coverage deckt [from, to) nicht ab');
  if (h.final && pending) fail('final trotz pending');
  const expect = [
    ...MINUTE_COLS.map(([k, t]) => [k, t, h.n] as const),
    ...OI_COLS.map(([k, t]) => [k, t, h.m] as const),
  ];
  if (!Array.isArray(h.columns) || h.columns.length !== expect.length) fail('columns ungültig');
  expect.forEach(([k, type, len], i) => {
    const c = h.columns[i];
    if (!c || c.name !== k || c.type !== type || c.length !== len)
      fail(`Spalte ${i}: erwartet ${k} ${type}[${len}]`);
  });
}

function validateRows(h: LzInputHeader, mi: LzMinuteColumns, oi: LzOiColumns): void {
  const fail = (msg: string): never => {
    throw new LzFormatError(`Inhalt: ${msg}`);
  };
  for (let i = 0; i < h.n; i++) {
    const b = mi.buyQ[i]!;
    const s = mi.sellQ[i]!;
    if (!isInt(b) || !isInt(s) || b < 0 || s < 0) fail(`Minute ${i}: Menge ungültig`);
    const lo = mi.lo[i]!;
    const hi = mi.hi[i]!;
    if (b + s === 0) {
      if (lo !== 0 || hi !== 0) fail(`Minute ${i}: ohne Umsatz, aber mit Preis`);
    } else if (lo <= 0 || hi < lo) fail(`Minute ${i}: Low/High ungültig`);
  }
  // fehlende Kerzen: in bars_missing-Abschnitten kein Umsatz
  for (const c of h.coverage) {
    if (c.reason !== 'bars_missing') continue;
    for (let t = c.from; t < c.to; t += MINUTE_MS) {
      const i = (t - h.from) / MINUTE_MS;
      if (mi.buyQ[i]! + mi.sellQ[i]! !== 0) fail(`Minute ${i}: Umsatz in bars_missing`);
    }
  }
  let prev = -Infinity;
  for (let j = 0; j < h.m; j++) {
    const t = oi.oiTs[j]!;
    if (!isInt(t) || t < h.from || t > h.to || t % OI_STEP_MS !== 0)
      fail(`OI ${j}: Zeit außerhalb oder nicht im 5-Minuten-Raster`);
    if (t <= prev) fail(`OI ${j}: nicht streng aufsteigend`);
    prev = t;
    if (!isInt(oi.oi[j]) || oi.oi[j]! <= 0) fail(`OI ${j}: Wert ungültig`);
  }
}

export function decodeLzInput(input: Uint8Array | ArrayBuffer): DecodedLzInput {
  if (!LITTLE_ENDIAN) throw new LzFormatError('Plattform ist nicht Little Endian');
  let u8 = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (u8.byteOffset % 8 !== 0) u8 = u8.slice();
  if (u8.length < 8) throw new LzFormatError('zu kurz');
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (dv.getUint32(0, true) !== LZ_INPUT_MAGIC) throw new LzFormatError('Magic fehlt');
  const hlen = dv.getUint32(4, true);
  if (8 + hlen > u8.length) throw new LzFormatError('Header länger als Daten');
  if ((8 + hlen) % 8 !== 0) throw new LzFormatError('Header nicht ausgerichtet');
  let header: LzInputHeader;
  try {
    header = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(u8.subarray(8, 8 + hlen)),
    ) as LzInputHeader;
  } catch (e) {
    throw new LzFormatError(`Header kein JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (typeof header !== 'object' || header === null || Array.isArray(header))
    throw new LzFormatError('Header ist kein Objekt');
  validateHeader(header, false);
  let off = 8 + hlen;
  const arrays: Record<string, Int32Array | Float64Array> = {};
  for (const c of header.columns) {
    const len = c.length * bytesOf(c.type);
    const padded = align8(len);
    if (off + padded > u8.length) throw new LzFormatError(`Spalte ${c.name} über das Ende`);
    for (let p = off + len; p < off + padded; p++)
      if (u8[p] !== 0) throw new LzFormatError(`Spalte ${c.name}: Padding nicht null`);
    const abs = u8.byteOffset + off;
    arrays[c.name] =
      c.type === 'i32'
        ? new Int32Array(u8.buffer, abs, c.length)
        : new Float64Array(u8.buffer, abs, c.length);
    off += padded;
  }
  if (off !== u8.length)
    throw new LzFormatError(`${u8.length - off} Bytes nach der letzten Spalte`);
  const minutes = Object.fromEntries(
    MINUTE_COLS.map(([k]) => [k, arrays[k]!]),
  ) as unknown as LzMinuteColumns;
  const oi = Object.fromEntries(OI_COLS.map(([k]) => [k, arrays[k]!])) as unknown as LzOiColumns;
  validateRows(header, minutes, oi);
  const h = header;
  const meta: LzInputMeta = {
    kind: h.kind,
    sym: h.sym,
    from: h.from,
    to: h.to,
    priceDecimals: h.priceDecimals,
    qtyDecimals: h.qtyDecimals,
    tickRefUnits: h.tickRefUnits,
    gridUnits: h.gridUnits,
    oiSince: h.oiSince,
    coverage: h.coverage,
    dataVersion: h.dataVersion,
    final: h.final,
    modelHint: h.modelHint,
  };
  return { header, meta, minutes, oi };
}
