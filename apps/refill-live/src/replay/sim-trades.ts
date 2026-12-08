// Wiedergabe der Trades:
//   - SimSpoolWriter: spielt eine exportierte Spool (deploy/spool-export.sh) Frame für Frame in ein Arbeits-
//     verzeichnis, jeweils zum Sichtbarkeitszeitpunkt (letztes T im Frame + Flush-Verzug) – der echte SpoolReader liest
//     dort wie am Server (Dateien wachsen, Stundenwechsel, .rest-Dateien);
//   - VisionFeed: die Vision-Tagesdateien über den unveränderten Leser der Nachrechnung (trade-source.ts) mit
//     demselben Sichtbarkeitsmodell – für den Pfadvergleich mit identischen Trades (T1).
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  writeFileSync,
  writeSync,
  existsSync,
} from 'node:fs';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { formatDay, type SymbolSpec } from '@orderflow/core';
import type { TradeIn } from '@orderflow/core/refill';
import { zstdFrames } from '../../../recorder/src/spool.ts';
import {
  newTradeStats,
  resolveTradeFile,
  tradeEvents,
  type TradeSourceOptions,
  type TradeSourceStats,
} from '../../../refill/src/trade-source.ts';
import type { MissingRange } from '../../../refill/src/merge-loop.ts';
import type { TradeFeed } from '../detector.ts';
import type { HealthAnswer, HealthSource } from '../lifesign.ts';
import type { SpoolReader } from '../spool-reader.ts';
import { mulberry } from './sim-book.ts';

const HOUR = 3_600_000;
const DAY = 86_400_000;

interface FrameRef {
  firstT: number;
  lastT: number;
  /** enthält per REST nachgeholte aggIds (.rest) */
  viaRest: boolean;
  /** Index in `paths` (je Stundendatei einmal; Speicher der Wiedergabe) */
  file: number;
  off: number;
  len: number;
  vis: number;
  firstOfFile: boolean;
}

export interface SpoolVisModel {
  seed: number;
  /** Flush-Verzug nach dem letzten Trade des Frames: gleichverteilt [min, max] ms */
  flushDelayMs: [number, number];
}

export class SimSpoolWriter {
  private readonly frames: FrameRef[] = [];
  private readonly paths: { src: string; dst: string; restSrc: string; restDst: string }[] = [];
  private p = 0;
  readonly files: string[] = [];
  maxLagMs = 0;
  /** Zeiträume (Serverzeit), in denen der Recorder neu startet bzw. eine Lücke nachholt: vom ersten per REST
   * nachgeholten Trade bis zum Schreiben des nachgeholten Frames (das weiß der Recorder selbst) */
  readonly gapOpen: { from: number; to: number }[] = [];
  /** Frames, deren erster Trade mehr als 2 s vor dem Schreiben liegt (Spool-Verzug, Messgröße) */
  readonly lagHist = new Map<number, number>();

  /** Frames der Stunden [from − 1 h, to + 1 h] aus `srcDir` indizieren (dekomprimiert nur zum Bestimmen von T). */
  constructor(
    srcDir: string,
    dstDir: string,
    symbol: string,
    from: number,
    to: number,
    model: SpoolVisModel = { seed: 7, flushDelayMs: [20, 400] },
  ) {
    const rnd = mulberry(model.seed);
    for (let h = Math.floor(from / HOUR) * HOUR - HOUR; h < to + HOUR; h += HOUR) {
      const day = formatDay(Math.floor(h / DAY));
      const hh = String(new Date(h).getUTCHours()).padStart(2, '0');
      const src = join(srcDir, symbol, day, `${hh}.csv.zst`);
      if (!existsSync(src)) continue;
      this.files.push(src);
      this.paths.push({
        src,
        dst: join(dstDir, symbol, day, `${hh}.csv.zst`),
        restSrc: src.replace(/\.csv\.zst$/, '.rest'),
        restDst: join(dstDir, symbol, day, `${hh}.rest`),
      });
      const buf = readFileSync(src);
      const { frames } = zstdFrames(buf);
      const restPath = src.replace(/\.csv\.zst$/, '.rest');
      const rest: [number, number][] = existsSync(restPath)
        ? readFileSync(restPath, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((l) => l.split(',').map(Number) as [number, number])
        : [];
      let off = 0;
      let first = true;
      for (const f of frames) {
        const text = zstdDecompressSync(f).toString('latin1');
        const end = text.endsWith('\n') ? text.length - 1 : text.length;
        const ls = text.lastIndexOf('\n', end - 1);
        const line = text.slice(ls + 1, end);
        const T = Number(line.split(',')[5]);
        const f0 = text.slice(0, text.indexOf('\n')).split(',');
        const a0 = Number(f0[0]);
        const [a, b] = model.flushDelayMs;
        const vis = T + a + Math.floor(rnd() * (b - a));
        this.frames.push({
          firstT: Number(f0[5]),
          lastT: T,
          viaRest: rest.some(([x, y]) => a0 >= x && a0 <= y),
          file: this.paths.length - 1,
          off,
          len: f.length,
          vis,
          firstOfFile: first,
        });
        first = false;
        off += f.length;
      }
    }
    // Nachgeholte Frames schreibt der Recorder erst nach dem Wiederverbinden zusammen mit dem nächsten Live-Frame
    for (let i = this.frames.length - 2; i >= 0; i--)
      if (this.frames[i]!.viaRest)
        this.frames[i]!.vis = Math.max(this.frames[i]!.vis, this.frames[i + 1]!.vis);
    // Recorder schreibt in Reihenfolge: Sichtbarkeit monoton
    let prev = -Infinity;
    for (const f of this.frames) {
      f.vis = Math.max(f.vis, prev);
      prev = f.vis;
      if (f.viaRest) this.gapOpen.push({ from: f.firstT, to: f.vis });
      const lagS = Math.floor((f.vis - f.firstT) / 1000);
      this.lagHist.set(lagS, (this.lagHist.get(lagS) ?? 0) + 1);
      this.maxLagMs = Math.max(this.maxLagMs, f.vis - f.firstT);
    }
  }

  get done(): boolean {
    return this.p >= this.frames.length;
  }

  /** Alle bis `now` fälligen Frames anhängen. */
  step(now: number): number {
    let n = 0;
    while (this.p < this.frames.length && this.frames[this.p]!.vis <= now) {
      const f = this.frames[this.p++]!;
      const pth = this.paths[f.file]!;
      mkdirSync(join(pth.dst, '..'), { recursive: true });
      if (f.firstOfFile && existsSync(pth.restSrc))
        writeFileSync(pth.restDst, readFileSync(pth.restSrc));
      const b = Buffer.alloc(f.len);
      const fd = openSync(pth.src, 'r');
      try {
        readSync(fd, b, 0, f.len, f.off);
      } finally {
        closeSync(fd);
      }
      const out = openSync(pth.dst, 'a');
      try {
        writeSync(out, b);
      } finally {
        closeSync(out);
      }
      n++;
    }
    return n;
  }
}

/** TradeFeed über den SpoolReader (das Lebenszeichen entscheidet der Detektor, `lifesign.ts`). */
export class SpoolFeed implements TradeFeed {
  readonly reader: SpoolReader;
  constructor(reader: SpoolReader) {
    this.reader = reader;
  }
  poll(now: number): TradeIn[] {
    return this.reader.poll(now);
  }
}

/**
 * Recorder-Health im Modell – nur, was der Recorder selbst weiß: Während er neu startet bzw. eine Lücke nachholt
 * (`down`: aus den per REST nachgeholten Bereichen der Spool, vom ersten verpassten Trade bis zum Schreiben der
 * Nachholung) antwortet er nicht; in `notOk` antwortet er „nicht gesund" (z. B. Spool angehalten). Sonst „gesund" –
 * auch während er stockt oder die Börse verspätet liefert (davon weiß er nichts; das deckt nur der Abstand ab).
 * Antwortzeit `rttMs`.
 */
export class SimHealth implements HealthSource {
  private readonly down: { from: number; to: number }[];
  private readonly notOk: { from: number; to: number }[];
  private readonly rttMs: number;
  private answers: HealthAnswer[] = [];
  constructor(
    down: { from: number; to: number }[] = [],
    notOk: { from: number; to: number }[] = [],
    rttMs = 50,
  ) {
    this.down = down;
    this.notOk = notOk;
    this.rttMs = rttMs;
  }
  request(now: number): void {
    if (this.down.some((g) => now >= g.from && now < g.to)) return;
    const ok = !this.notOk.some((g) => now >= g.from && now < g.to);
    this.answers.push({ receivedAt: now + this.rttMs, ok });
    if (this.answers.length > 8) this.answers.shift();
  }
  latest(now: number): HealthAnswer | null {
    let a: HealthAnswer | null = null;
    for (const x of this.answers) if (x.receivedAt <= now) a = x;
    return a;
  }
}

/** Fehlende Tradebereiche wie tradeEvents (Datei je Tag vorhanden?) – vorab bestimmt. */
export async function visionMissing(
  spec: SymbolSpec,
  from: number,
  to: number,
  opt: TradeSourceOptions,
): Promise<MissingRange[]> {
  const out: MissingRange[] = [];
  for (let d = Math.floor(from / DAY) * DAY; d < to; d += DAY) {
    const f = await resolveTradeFile(spec, formatDay(d / DAY), opt);
    if (!f.path) out.push({ from: Math.max(from, d), to: Math.min(to, d + DAY) });
  }
  return out;
}

/**
 * Vision-Trades als Live-Quelle: Trade sichtbar zum nächsten Flush-Takt (1 s) nach T + 20…400 ms. Vorgelesen wird
 * asynchron (`prefetch`), damit poll() synchron bleibt.
 */
export class VisionFeed implements TradeFeed {
  private it: AsyncIterator<TradeIn>;
  private buf: TradeIn[] = [];
  private bi = 0;
  private srcDone = false;
  private readonly rnd: () => number;
  readonly stats: TradeSourceStats = newTradeStats();
  private pending: Promise<void> | null = null;

  constructor(spec: SymbolSpec, from: number, to: number, opt: TradeSourceOptions, seed = 3) {
    this.it = tradeEvents(spec, from, to, opt, this.stats)[Symbol.asyncIterator]();
    this.rnd = mulberry(seed);
  }

  private vis(t: TradeIn): number {
    return Math.ceil((t.T + 20 + Math.floor(this.rnd() * 380)) / 1_000) * 1_000;
  }

  /** Bis `until` (Serverzeit) sichtbare Trades vorlesen. */
  async prefetch(until: number): Promise<void> {
    if (this.pending) await this.pending;
    for (;;) {
      if (this.srcDone) return;
      const last = this.buf[this.buf.length - 1];
      if (last && (last as TradeIn & { v: number }).v > until) return;
      const r = await this.it.next();
      if (r.done) {
        this.srcDone = true;
        return;
      }
      const t = r.value as TradeIn & { v: number };
      t.v = Math.max(this.vis(t), last ? (last as TradeIn & { v: number }).v : -Infinity);
      this.buf.push(t);
    }
  }

  poll(now: number): TradeIn[] {
    const out: TradeIn[] = [];
    while (this.bi < this.buf.length && (this.buf[this.bi] as TradeIn & { v: number }).v <= now)
      out.push(this.buf[this.bi++]!);
    if (this.bi > 100_000) {
      this.buf = this.buf.slice(this.bi);
      this.bi = 0;
    }
    return out;
  }

  get ended(): boolean {
    return this.srcDone && this.bi >= this.buf.length;
  }
}

/** Trades aus einem Feld (Tests): sichtbar ab T + lag(T), in aggId-Reihenfolge. */
export class ArrayFeed implements TradeFeed {
  private i = 0;
  private readonly ts: readonly TradeIn[];
  private readonly lag: (t: TradeIn) => number;
  constructor(ts: readonly TradeIn[], lag: (t: TradeIn) => number = () => 300) {
    this.ts = ts;
    this.lag = lag;
  }
  poll(now: number): TradeIn[] {
    const out: TradeIn[] = [];
    while (this.i < this.ts.length && this.ts[this.i]!.T + this.lag(this.ts[this.i]!) <= now)
      out.push(this.ts[this.i++]!);
    return out;
  }
  get ended(): boolean {
    return this.i >= this.ts.length;
  }
}
