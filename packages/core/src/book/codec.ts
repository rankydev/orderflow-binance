// Binärformat der Orderbuch-Rohdaten (book_diff.data, book_snap.data; KONZEPT §13). Rein; die
// äußere Kompression (zstd aus node:zlib) liegt in packBook/unpackBook.
//
// Ganzzahlen als LEB128-Varint (vorzeichenlos, bis 2^53 − 1, ohne 32-Bit-Bitoperationen), Vorzeichen
// per Zigzag. Spaltenweise: erst alle Nachrichtenköpfe, dann alle Stufen – so liegen gleichartige
// Bytes beieinander (bessere zstd-Kompression).
//
// Block (Version 1):
//   u8 1 | varint n | varint pxStep | varint T0 | varint u0
//   je Nachricht: zz(T − T_prev) | varint(u − u_prev) | (i = 0: varint(u − pu); sonst zz(u_prev − pu))
//                 | u8 flags (1 = Fenster, 2 = aux) | varint nDiff | varint nEntry
//                 | [Fenster: varint lo | varint (hi − lo)]
//   je Stufe (alle Diffs, dann alle Eintritte jeder Nachricht, Nachrichten in Folge):
//                 varint(zz(Δpx / pxStep) · 4 + (side − 1) · 2) | varint q
//   Δpx relativ zur vorigen Stufe des Blocks (erste: zu 0).
// Schnappschuss (Version 1):
//   u8 1 | varint pxStep | varint T | varint u | varint lo | varint (hi − lo) | varint bidLo
//   | varint askHi | varint n | je Stufe varint(zz(Δpx / pxStep) · 2 + side − 1) | varint q
// Innerhalb einer Nachricht werden Stufen nach (Seite, Preis) sortiert gespeichert; die Reihenfolge
// ist für die Bedeutung unerheblich (eine Stufe kommt je Seite und Nachricht höchstens einmal vor).
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import {
  BookRecordError,
  type BookMsg,
  type BookSnapshot,
  type Level,
  type Side,
} from './records.ts';

const VERSION = 1;
const TWO32 = 4_294_967_296;

class Writer {
  buf = new Uint8Array(4096);
  n = 0;
  private grow(k: number): void {
    if (this.n + k <= this.buf.length) return;
    let len = this.buf.length * 2;
    while (len < this.n + k) len *= 2;
    const b = new Uint8Array(len);
    b.set(this.buf.subarray(0, this.n));
    this.buf = b;
  }
  u8(v: number): void {
    this.grow(1);
    this.buf[this.n++] = v;
  }
  uv(v: number): void {
    if (!Number.isSafeInteger(v) || v < 0) throw new BookRecordError(`varint: ${v}`);
    this.grow(8);
    while (v >= 128) {
      this.buf[this.n++] = (v % 128) | 128;
      v = Math.floor(v / 128);
    }
    this.buf[this.n++] = v;
  }
  zz(v: number): void {
    this.uv(v >= 0 ? v * 2 : -v * 2 - 1);
  }
  bytes(): Uint8Array {
    return this.buf.slice(0, this.n);
  }
}

class Reader {
  i = 0;
  readonly b: Uint8Array;
  constructor(b: Uint8Array) {
    this.b = b;
  }
  u8(): number {
    if (this.i >= this.b.length) throw new BookRecordError('Block zu kurz');
    return this.b[this.i++]!;
  }
  uv(): number {
    let v = 0;
    let mul = 1;
    for (;;) {
      const c = this.u8();
      v += (c & 127) * mul;
      if (c < 128) break;
      mul *= 128;
      if (mul > TWO32 * 2 ** 21) throw new BookRecordError('varint zu lang');
    }
    if (!Number.isSafeInteger(v)) throw new BookRecordError('varint zu groß');
    return v;
  }
  zz(): number {
    const v = this.uv();
    return v % 2 === 0 ? v / 2 : -(v + 1) / 2;
  }
  done(): void {
    if (this.i !== this.b.length)
      throw new BookRecordError(`${this.b.length - this.i} Bytes nach dem Ende`);
  }
}

function stepFor(pxs: Iterable<number>, step: number): number {
  for (const p of pxs) if (p % step !== 0) return 1;
  return step;
}

function sortLevels(a: readonly Level[]): Level[] {
  return [...a].sort((x, y) => x.side - y.side || x.px - y.px);
}

/** Nachrichten eines Blocks (aufsteigend nach u) → Bytes. pxStep: Raster der Preise (Tick in price_unit). */
export function encodeBookBlock(msgs: readonly BookMsg[], pxStep = 1): Uint8Array {
  if (!msgs.length) throw new BookRecordError('leerer Block');
  const all: Level[] = [];
  const sorted = msgs.map((m) => {
    const diffs = sortLevels(m.diffs);
    const entries = sortLevels(m.entries);
    all.push(...diffs, ...entries);
    return { m, diffs, entries };
  });
  const step = stepFor(
    all.map((l) => l.px),
    pxStep,
  ); // Fenstergrenzen stehen unskaliert im Kopf
  const w = new Writer();
  const m0 = msgs[0]!;
  w.u8(VERSION);
  w.uv(msgs.length);
  w.uv(step);
  w.uv(m0.T);
  w.uv(m0.u);
  let pT = m0.T;
  let pU = m0.u;
  sorted.forEach(({ m, diffs, entries }, i) => {
    w.zz(m.T - pT);
    if (m.u < pU) throw new BookRecordError(`u fällt: ${m.u} < ${pU}`);
    w.uv(m.u - pU);
    if (i === 0) w.uv(m.u - m.pu);
    else w.zz(pU - m.pu);
    w.u8((m.window ? 1 : 0) | (m.aux ? 2 : 0));
    w.uv(diffs.length);
    w.uv(entries.length);
    if (m.window) {
      w.uv(m.window.lo);
      w.uv(m.window.hi - m.window.lo);
    }
    pT = m.T;
    pU = m.u;
  });
  let pPx = 0;
  for (const l of all) {
    w.uv(w2(l, pPx, step));
    w.uv(l.q);
    pPx = l.px;
  }
  return w.bytes();
}

function w2(l: Level, pPx: number, step: number): number {
  const d = (l.px - pPx) / step;
  const z = d >= 0 ? d * 2 : -d * 2 - 1;
  return z * 4 + (l.side - 1) * 2;
}

export function decodeBookBlock(b: Uint8Array): BookMsg[] {
  const r = new Reader(b);
  if (r.u8() !== VERSION) throw new BookRecordError('unbekannte Block-Version');
  const n = r.uv();
  const step = r.uv();
  let T = r.uv();
  let U = r.uv();
  const heads: { m: BookMsg; nd: number; ne: number }[] = [];
  for (let i = 0; i < n; i++) {
    T += r.zz();
    const u = U + r.uv();
    const pu = i === 0 ? u - r.uv() : U - r.zz();
    const flags = r.u8();
    const nd = r.uv();
    const ne = r.uv();
    let window = null;
    if (flags & 1) {
      const lo = r.uv();
      window = { lo, hi: lo + r.uv() };
    }
    heads.push({ m: { T, u, pu, diffs: [], window, entries: [], aux: (flags & 2) !== 0 }, nd, ne });
    U = u;
  }
  let pPx = 0;
  const lvl = (): Level => {
    const k = r.uv();
    const side = ((Math.floor(k / 2) % 2) + 1) as Side;
    const z = Math.floor(k / 4);
    const d = z % 2 === 0 ? z / 2 : -(z + 1) / 2;
    const px = pPx + d * step;
    pPx = px;
    return { side, px, q: r.uv() };
  };
  for (const h of heads) {
    for (let i = 0; i < h.nd; i++) h.m.diffs.push(lvl());
    for (let i = 0; i < h.ne; i++) h.m.entries.push(lvl());
  }
  r.done();
  return heads.map((h) => h.m);
}

export function encodeBookSnapshot(s: BookSnapshot, pxStep = 1): Uint8Array {
  const levels = sortLevels(s.levels);
  const step = stepFor(
    levels.map((l) => l.px),
    pxStep,
  );
  const w = new Writer();
  w.u8(VERSION);
  w.uv(step);
  w.uv(s.T);
  w.uv(s.u);
  w.uv(s.window.lo);
  w.uv(s.window.hi - s.window.lo);
  w.uv(s.coverage.bidLo);
  w.uv(s.coverage.askHi);
  w.uv(levels.length);
  let p = 0;
  for (const l of levels) {
    const d = (l.px - p) / step;
    w.uv((d >= 0 ? d * 2 : -d * 2 - 1) * 2 + (l.side - 1));
    w.uv(l.q);
    p = l.px;
  }
  return w.bytes();
}

export function decodeBookSnapshot(b: Uint8Array): BookSnapshot {
  const r = new Reader(b);
  if (r.u8() !== VERSION) throw new BookRecordError('unbekannte Schnappschuss-Version');
  const step = r.uv();
  const T = r.uv();
  const u = r.uv();
  const lo = r.uv();
  const hi = lo + r.uv();
  const bidLo = r.uv();
  const askHi = r.uv();
  const n = r.uv();
  const levels: Level[] = [];
  let p = 0;
  for (let i = 0; i < n; i++) {
    const k = r.uv();
    const side = ((k % 2) + 1) as Side;
    const z = Math.floor(k / 2);
    p += (z % 2 === 0 ? z / 2 : -(z + 1) / 2) * step;
    levels.push({ side, px: p, q: r.uv() });
  }
  r.done();
  return { T, u, window: { lo, hi }, coverage: { bidLo, askHi }, levels };
}

/** Äußere Hülle: Byte 0 = 0 (roh) oder 1 (zstd), danach die Nutzdaten. */
export function packBook(raw: Uint8Array, zstd = true, level = 3): Uint8Array {
  if (!zstd) {
    const o = new Uint8Array(raw.length + 1);
    o.set(raw, 1);
    return o;
  }
  const c = zstdCompressSync(raw, { params: { [constants.ZSTD_c_compressionLevel]: level } });
  const o = new Uint8Array(c.length + 1);
  o[0] = 1;
  o.set(c, 1);
  return o;
}

export function unpackBook(b: Uint8Array): Uint8Array {
  if (b.length < 1) throw new BookRecordError('leere Hülle');
  if (b[0] === 0) return b.subarray(1);
  if (b[0] === 1) return new Uint8Array(zstdDecompressSync(b.subarray(1)));
  throw new BookRecordError(`unbekannte Hülle ${b[0]}`);
}
