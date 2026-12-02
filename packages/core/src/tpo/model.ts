// TPO (Market Profile, KONZEPT §6.5, §7.4; Umzug aus apps/web/src/lib/tpo/model.ts in LAB-2a,
// KONZEPT-DAILY-BIAS §7.2 – ohne Verhaltensänderung): Tagesprofil aus den Bars eines Tages. Jeder Block
// (Standard 30 min) markiert jede Preiszeile zwischen seinem Low und High; Zählung je Zeile = TPOs.
// POC/Value Area mit den Kern-Helfern (gleiche Regeln wie Profile und Bars), Single Prints, Initial
// Balance, Open/Close. Rein, ganzzahlig in price_unit; keine I/O. Web und Setup-Labor benutzen dieselbe
// Funktion (Web importiert aus @orderflow/core/browser).
//
// Point-in-time (KONZEPT-DAILY-BIAS §6.1): `dataTo` begrenzt nur die Fehlblockzählung, NICHT die Bars –
// wer nur Daten bis t sehen darf, muss die Bars vorher abschneiden.
import { DAY_MS } from '../constants.ts';
import { maxNearMiddle, valueArea } from '../profile/value-area.ts';

/** Parameter der Profilrechnung (Teilmenge der Web-Optionen `TpoOptions`). */
export interface TpoParams {
  blockMin: number;
  /** Initial Balance: die ersten ibMin Minuten (unabhängig von der Blockgröße, §6.5) */
  ibMin: number;
  vaPct: number;
}

/** Beginn (ms) des Profiltags d bei offsetH. */
export function tpoDayStart(d: number, offsetH: number): number {
  return d * DAY_MS + offsetH * 3_600_000;
}

export function tpoDayOf(tMs: number, offsetH: number): number {
  return Math.floor((tMs - offsetH * 3_600_000) / DAY_MS);
}

/** Block eines Zeitpunkts (s) im Tag ab dayStart (ms). */
export function blockOf(tSec: number, dayStartMs: number, blockMin: number): number {
  return Math.floor((tSec * 1000 - dayStartMs) / (blockMin * 60_000));
}

/** Bars eines Tages (Typed Arrays aus der Bar-Kachel, aufsteigend). */
export interface TpoBars {
  time: ArrayLike<number>; // s
  open: ArrayLike<number>;
  high: ArrayLike<number>;
  low: ArrayLike<number>;
  close: ArrayLike<number>;
}

export interface TpoDay {
  dayStart: number;
  /** Zeilenbreite (price_unit) */
  width: number;
  blockMin: number;
  nBlocks: number;
  /** je Block unterste/oberste Zeile (absolut) oder −1 ohne Bars */
  blockLo: Int32Array;
  blockHi: Int32Array;
  /** Zeilenbereich des Tages; counts[i] = TPOs in Zeile rowLo + i */
  rowLo: number;
  counts: Int32Array;
  /**
   * Zellen in Blockreihenfolge: cellBlock/cellRow/cellCol; cellCol = Spalte im gestapelten Modus (k-ter
   * TPO dieser Zeile, links beginnend). Im Split-Modus ist die Spalte = Block.
   */
  cellBlock: Uint16Array;
  cellRow: Int32Array;
  cellCol: Uint16Array;
  /** Index der ersten Zelle je Block (Zellen eines Blocks liegen zusammen, Zeilen aufsteigend) */
  blockStart: Int32Array;
  maxCount: number;
  total: number;
  poc: number | null;
  vah: number | null;
  val: number | null;
  /** Single Prints: Zeilen mit genau 1 TPO, außer oberster/unterster (absolut) */
  singles: number[];
  /** Initial Balance (Zeilen und Preise) oder null */
  ibRows: [number, number] | null;
  ibPrice: [number, number] | null;
  open: number | null;
  close: number | null;
  above: number;
  below: number;
  /** Blöcke, die im Datenbereich liegen, aber keine Bars haben (Löcher in den Daten) */
  missingBlocks: number;
  /** letzter Block mit Daten (laufender Tag) oder −1 */
  lastBlock: number;
  /** Poor High/Low (§6.5): oberste bzw. unterste Zeile mit ≥ 2 TPOs */
  poorHigh: boolean;
  poorLow: boolean;
}

/**
 * TPO-Profil eines Tages. `dataTo` (ms) begrenzt die erwarteten Blöcke (laufender Tag): ein Block vor
 * dataTo ohne Bars zählt als fehlend (Loch, z. B. 2026-10-27) – er markiert nichts; ein teilweise
 * gefüllter Block zählt mit den Bars, die es gibt.
 */
export function computeTpo(
  bars: TpoBars,
  dayStart: number,
  o: TpoParams,
  width: number,
  dataTo = Infinity,
  dataFrom = -Infinity,
): TpoDay {
  const nBlocks = Math.round(1440 / o.blockMin);
  const blockLo = new Int32Array(nBlocks).fill(-1);
  const blockHi = new Int32Array(nBlocks).fill(-1);
  const lowP = new Float64Array(nBlocks).fill(Infinity);
  const highP = new Float64Array(nBlocks).fill(-Infinity);
  let open: number | null = null;
  let close: number | null = null;
  let ibLo = Infinity;
  let ibHi = -Infinity;
  const ibEnd = dayStart + o.ibMin * 60_000;
  const n = bars.time.length;
  for (let i = 0; i < n; i++) {
    const t = bars.time[i]!;
    const tMs = t * 1000;
    if (tMs < dayStart || tMs >= dayStart + DAY_MS) continue;
    const b = blockOf(t, dayStart, o.blockMin);
    const h = bars.high[i]!;
    const l = bars.low[i]!;
    if (l < lowP[b]!) lowP[b] = l;
    if (h > highP[b]!) highP[b] = h;
    if (open === null) open = bars.open[i]!;
    close = bars.close[i]!;
    if (tMs < ibEnd) {
      ibLo = Math.min(ibLo, l);
      ibHi = Math.max(ibHi, h);
    }
  }
  let rowLo = Infinity;
  let rowHi = -Infinity;
  let lastBlock = -1;
  for (let b = 0; b < nBlocks; b++) {
    if (lowP[b] === Infinity) continue;
    blockLo[b] = Math.floor(lowP[b]! / width);
    blockHi[b] = Math.floor(highP[b]! / width);
    rowLo = Math.min(rowLo, blockLo[b]!);
    rowHi = Math.max(rowHi, blockHi[b]!);
    lastBlock = b;
  }
  // fehlende Blöcke (H-7): ohne Bars, aber ganz im Datenbereich [dataFrom, dataTo) – vor dem Datenbeginn
  // bzw. nach dem Datenende erwartet niemand Bars
  const bms = o.blockMin * 60_000;
  let missingBlocks = 0;
  for (let b = 0; b < nBlocks; b++) {
    const bs = dayStart + b * bms;
    if (bs < dataFrom || bs >= dataTo) continue;
    if (blockLo[b] === -1) missingBlocks++;
  }
  if (lastBlock < 0) {
    return {
      dayStart,
      width,
      blockMin: o.blockMin,
      nBlocks,
      blockLo,
      blockHi,
      rowLo: 0,
      counts: new Int32Array(0),
      cellBlock: new Uint16Array(0),
      cellRow: new Int32Array(0),
      cellCol: new Uint16Array(0),
      blockStart: new Int32Array(nBlocks),
      maxCount: 0,
      total: 0,
      poc: null,
      vah: null,
      val: null,
      singles: [],
      ibRows: null,
      ibPrice: null,
      open: null,
      close: null,
      above: 0,
      below: 0,
      missingBlocks,
      lastBlock,
      poorHigh: false,
      poorLow: false,
    };
  }
  const rows = rowHi - rowLo + 1;
  const counts = new Int32Array(rows);
  let total = 0;
  for (let b = 0; b < nBlocks; b++) {
    if (blockLo[b] === -1) continue;
    for (let r = blockLo[b]!; r <= blockHi[b]!; r++) counts[r - rowLo]!++;
    total += blockHi[b]! - blockLo[b]! + 1;
  }
  const cellBlock = new Uint16Array(total);
  const cellRow = new Int32Array(total);
  const cellCol = new Uint16Array(total);
  const blockStart = new Int32Array(nBlocks);
  const fill = new Int32Array(rows);
  let k = 0;
  for (let b = 0; b < nBlocks; b++) {
    blockStart[b] = k;
    if (blockLo[b] === -1) continue;
    for (let r = blockLo[b]!; r <= blockHi[b]!; r++) {
      cellBlock[k] = b;
      cellRow[k] = r;
      cellCol[k] = fill[r - rowLo]!++;
      k++;
    }
  }
  let maxCount = 0;
  for (let i = 0; i < rows; i++) maxCount = Math.max(maxCount, counts[i]!);
  const pi = maxNearMiddle(counts);
  const va = pi >= 0 ? valueArea(counts, pi, o.vaPct) : null;
  const poc = pi >= 0 ? rowLo + pi : null;
  const singles: number[] = [];
  for (let i = 1; i < rows - 1; i++) if (counts[i] === 1) singles.push(rowLo + i);
  let above = 0;
  let below = 0;
  if (poc !== null)
    for (let i = 0; i < rows; i++) {
      if (rowLo + i > poc) above += counts[i]!;
      else if (rowLo + i < poc) below += counts[i]!;
    }
  return {
    dayStart,
    width,
    blockMin: o.blockMin,
    nBlocks,
    blockLo,
    blockHi,
    rowLo,
    counts,
    cellBlock,
    cellRow,
    cellCol,
    blockStart,
    maxCount,
    total,
    poc,
    vah: va ? rowLo + va[1] : null,
    val: va ? rowLo + va[0] : null,
    singles,
    ibRows: ibLo === Infinity ? null : [Math.floor(ibLo / width), Math.floor(ibHi / width)],
    ibPrice: ibLo === Infinity ? null : [ibLo, ibHi],
    open,
    close,
    above,
    below,
    missingBlocks,
    lastBlock,
    poorHigh: rows >= 1 && counts[rows - 1]! >= 2,
    poorLow: rows >= 1 && counts[0]! >= 2,
  };
}
