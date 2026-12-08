// Wiedergabe: simulierte Datenbank über einem Buch-Export. Jede Zeile bekommt einen Sichtbarkeitszeitpunkt nach dem
// Schreibverhalten des Book-Recorders (apps/book-recorder: Block schließt mit der ersten Nachricht ≥ Blockgrenze bzw.
// vor einem Schnappschuss; Schreibtakt 1 s in einer Transaktion, Reihenfolge der Senke; REST-Prüfstände nach der
// Antwortzeit der Selbstprüfung; Lücken beim Öffnen bzw. – bei window_mismatch/crash – beim Schließen).
// Optional: DB-Ausfälle (danach Schub), zufällige Phase des Schreibtakts, späte REST-Proben. Eine Lesung liefert alle
// bis `now` sichtbaren, noch nicht gelieferten Zeilen – wie eine REPEATABLE-READ-Transaktion.
import type { BookRows, DiffIn, GapRowIn, SnapRowIn } from '../book-automaton.ts';
import type { BookSource } from '../detector.ts';
import type { BookExport, DiffRow, GapRow, SnapRow } from './export-data.ts';

export function mulberry(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface SimClock {
  now: number;
}

export interface BookVisModel {
  seed: number;
  /** Schreibtakt des Recorders */
  writeTickMs: number;
  /** Antwortzeit der REST-Selbstprüfung: gleichverteilt in [min, max] ms nach T der Probe */
  restDelayMs: [number, number];
  /** Anteil der REST-Proben mit großer Verspätung (Prüfung der Rückschau) und deren Bereich */
  restLateFrac: number;
  restLateMs: [number, number];
  /** DB-Ausfälle (Serverzeit): Zeilen werden erst danach sichtbar (Schub) */
  outages: { from: number; to: number }[];
  /** höchstens so viele Blöcke je Lesung (Nachholen in Stücken); 0 = unbegrenzt */
  maxDiffsPerPoll: number;
}

export const DEFAULT_BOOK_VIS: BookVisModel = {
  seed: 1,
  writeTickMs: 1_000,
  restDelayMs: [100, 1_500],
  restLateFrac: 0,
  restLateMs: [5_000, 90_000],
  outages: [],
  maxDiffsPerPoll: 0,
};

type Row =
  | { k: 'diff'; ts: number; vis: number; sinkT: number; ord: number; d: DiffRow }
  | { k: 'snap'; ts: number; vis: number; sinkT: number; ord: number; s: SnapRow }
  | { k: 'gap'; ts: number; vis: number; sinkT: number; ord: number; g: GapRow };

export interface SimBookStats {
  rows: number;
  restLate: number;
  maxVisLagMs: number;
}

export class SimBookSource implements BookSource {
  private readonly x: BookExport;
  private readonly clock: SimClock;
  private readonly rows: Row[];
  private p = 0;
  private openTs = -Infinity;
  private delivered: Row[] = [];
  readonly sim: SimBookStats = { rows: 0, restLate: 0, maxVisLagMs: 0 };
  private readonly maxDiffs: number;

  constructor(x: BookExport, clock: SimClock, model: Partial<BookVisModel> = {}) {
    const m = { ...DEFAULT_BOOK_VIS, ...model };
    this.x = x;
    this.clock = clock;
    this.maxDiffs = m.maxDiffsPerPoll;
    const rnd = mulberry(m.seed);
    const phase = Math.floor(rnd() * m.writeTickMs);
    const nonRest = x.snaps.filter((s) => s.kind !== 'rest').sort((a, b) => a.u - b.u);
    const rows: Row[] = [];
    let si = 0;
    let gi = 0;
    const gapsByFrom = [...x.gaps].sort((a, b) => a.from - b.from);
    for (let i = 0; i < x.diffs.length; i++) {
      const d = x.diffs[i]!;
      // Abschluss: nächste Blockgrenze (erste Nachricht des nächsten Blocks), vorher ein Schnappschuss oder ein
      // Stopp (Lücke ab tLast)
      let close = x.diffs[i + 1]?.ts ?? d.tLast + 1;
      while (si < nonRest.length && nonRest[si]!.u < d.uLast) si++;
      if (si < nonRest.length) close = Math.min(close, nonRest[si]!.ts);
      while (gi < gapsByFrom.length && gapsByFrom[gi]!.from < d.tLast) gi++;
      if (gi < gapsByFrom.length) close = Math.min(close, gapsByFrom[gi]!.from);
      close = Math.max(close, d.tLast);
      rows.push({ k: 'diff', ts: d.ts, vis: 0, sinkT: close, ord: 0, d });
    }
    for (const s of x.snaps) {
      let sinkT = s.ts;
      if (s.kind === 'rest') {
        const late = rnd() < m.restLateFrac;
        const [a, b] = late ? m.restLateMs : m.restDelayMs;
        sinkT = s.ts + a + Math.floor(rnd() * (b - a));
        if (late) this.sim.restLate++;
      }
      rows.push({ k: 'snap', ts: s.ts, vis: 0, sinkT, ord: 1, s });
    }
    for (const g of x.gaps) {
      const atClose =
        g.reason === 'crash' || (g.stream === 'diff' && g.reason === 'window_mismatch');
      const sinkT = atClose ? (g.to ?? g.from) : g.from;
      rows.push({ k: 'gap', ts: g.from, vis: 0, sinkT, ord: 2, g });
    }
    // Reihenfolge der Senke: nach Abgabezeit, bei gleicher Zeit nach u (Block vor dem Schnappschuss, der ihn
    // schließt; Neusynchronisation vor den Blöcken danach), dann Art
    const uOf = (r: Row) =>
      r.k === 'diff' ? r.d.uLast : r.k === 'snap' ? r.s.u : (r.g.lastU ?? Infinity);
    rows.sort((a, b) => a.sinkT - b.sinkT || uOf(a) - uOf(b) || a.ord - b.ord || a.ts - b.ts);
    // Schreibtakt (FIFO): sichtbar zum nächsten Takt ≥ Abgabe, nie vor der vorigen Zeile; Ausfälle schieben
    let prev = -Infinity;
    for (const r of rows) {
      let v = Math.ceil((r.sinkT - phase) / m.writeTickMs) * m.writeTickMs + phase;
      for (const o of m.outages) if (v >= o.from && v < o.to) v = o.to;
      v = Math.max(v, prev);
      r.vis = v;
      prev = v;
      if (r.k === 'diff') this.sim.maxVisLagMs = Math.max(this.sim.maxVisLagMs, v - r.d.tLast);
    }
    this.rows = rows;
    this.sim.rows = rows.length;
  }

  get exhausted(): boolean {
    return this.p >= this.rows.length;
  }

  /** frühester Sichtbarkeitszeitpunkt einer Zeile mit ts ≥ t (für den Beginn der Wiedergabe) */
  visAfter(t: number): number {
    let v = Infinity;
    for (const r of this.rows) if (r.ts > t) v = Math.min(v, r.vis);
    return v;
  }

  get lastVis(): number {
    return this.rows.length ? this.rows[this.rows.length - 1]!.vis : -Infinity;
  }

  private diffIn(d: DiffRow): DiffIn {
    return { ts: d.ts, uFirst: d.uFirst, uLast: d.uLast, tLast: d.tLast, data: this.x.block(d) };
  }

  private static snapIn(s: SnapRow): SnapRowIn {
    return { ts: s.ts, u: s.u, kind: s.kind, data: s.data };
  }

  private static gapIn(g: GapRow): GapRowIn {
    return { stream: g.stream, from: g.from, to: g.to, reason: g.reason, lastU: g.lastU };
  }

  async snapBefore(t: number): Promise<SnapRowIn | null> {
    let best: SnapRow | null = null;
    for (const r of this.rows) {
      if (r.vis > this.clock.now) break;
      if (r.k !== 'snap') continue;
      const s = r.s;
      if (s.kind === 'rest' || s.ts > t || s.ts <= t - 6 * 3_600_000) continue;
      if (!best || s.ts > best.ts || (s.ts === best.ts && s.u > best.u)) best = s;
    }
    return best ? SimBookSource.snapIn(best) : null;
  }

  async open(fromTs: number): Promise<void> {
    this.openTs = fromTs;
    this.p = 0;
  }

  async poll(): Promise<BookRows | null> {
    const out: BookRows = { diffs: [], snaps: [], gaps: [] };
    let n = 0;
    while (this.p < this.rows.length && this.rows[this.p]!.vis <= this.clock.now) {
      const r = this.rows[this.p]!;
      if (r.k === 'diff' && this.maxDiffs > 0 && out.diffs.length >= this.maxDiffs) break;
      this.p++;
      if (r.k === 'gap') {
        if (r.g.to === null || r.g.to >= this.openTs) out.gaps.push(SimBookSource.gapIn(r.g));
        this.delivered.push(r);
        continue;
      }
      if (r.ts < this.openTs) continue;
      this.delivered.push(r);
      if (r.k === 'diff') out.diffs.push(this.diffIn(r.d));
      else out.snaps.push(SimBookSource.snapIn(r.s));
      n++;
    }
    // gelieferte Zeilen nur für history() merken (Ring: 1 Stunde)
    if (this.delivered.length > 20_000) this.delivered = this.delivered.slice(-10_000);
    return n || out.gaps.length ? out : null;
  }

  async history(fromTs: number): Promise<BookRows> {
    const out: BookRows = { diffs: [], snaps: [], gaps: [] };
    for (const r of this.delivered) {
      if (r.k === 'gap') out.gaps.push(SimBookSource.gapIn(r.g));
      else if (r.ts >= fromTs) {
        if (r.k === 'diff') out.diffs.push(this.diffIn(r.d));
        else out.snaps.push(SimBookSource.snapIn(r.s));
      }
    }
    return out;
  }
}
