// Wiedergabe: simulierte Datenbank über einem Buch-Export. Jede Zeile bekommt einen Sichtbarkeitszeitpunkt nach dem
// Schreibverhalten des Book-Recorders (apps/book-recorder: Block schließt mit der ersten Nachricht ≥ Blockgrenze bzw.
// vor einem Schnappschuss; Schreibtakt 1 s in einer Transaktion, Reihenfolge der Senke; REST-Prüfstände nach der
// Antwortzeit der Selbstprüfung; Lücken beim Öffnen bzw. – bei window_mismatch/crash – beim Schließen).
// Optional: DB-Ausfälle (danach Schub), zufällige Phase des Schreibtakts, späte REST-Proben. Eine Lesung liefert alle
// bis `now` sichtbaren, noch nicht gelieferten Zeilen – wie eine REPEATABLE-READ-Transaktion.
import type { BookRows, DiffIn, GapRowIn, SnapRowIn } from '../book-automaton.ts';
import {
  DbBookSource,
  type BookTables,
  type BookTablesQuery,
  type DbBookSourceOptions,
} from '../db-source.ts';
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

/**
 * Simulierte Tabellen: jede Zeile wird zu ihrem Sichtbarkeitszeitpunkt „festgeschrieben"; eine Lesung sieht alle bis
 * `now` festgeschriebenen Zeilen, die die Abfrage trifft – in Tabellenordnung, NICHT in Schreibreihenfolge (eine späte
 * REST-Probe steht zwischen älteren Schnappschüssen, eine rückwirkende Lücke mit Beginn in der Vergangenheit).
 */
export class SimBookTables implements BookTables {
  private readonly x: BookExport;
  private readonly clock: SimClock;
  private readonly rows: Row[];
  private readonly diffVis: number[];
  private readonly snapVis: number[];
  private readonly gapRows: Row[];
  readonly sim: SimBookStats = { rows: 0, restLate: 0, maxVisLagMs: 0 };

  constructor(x: BookExport, clock: SimClock, model: Partial<BookVisModel> = {}) {
    const m = { ...DEFAULT_BOOK_VIS, ...model };
    this.x = x;
    this.clock = clock;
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
    // Sichtbarkeit je Tabellenzeile (Export-Reihenfolge: diffs nach ts, u_first; snaps nach ts, u, kind)
    const dv = new Map<DiffRow, number>();
    const sv = new Map<SnapRow, number>();
    for (const r of rows) {
      if (r.k === 'diff') dv.set(r.d, r.vis);
      else if (r.k === 'snap') sv.set(r.s, r.vis);
    }
    this.diffVis = x.diffs.map((d) => dv.get(d)!);
    this.snapVis = x.snaps.map((sn) => sv.get(sn)!);
    this.gapRows = rows.filter((r) => r.k === 'gap');
  }

  get exhausted(): boolean {
    return this.clock.now >= this.lastVis;
  }

  /** Sichtbarkeit des letzten Blocks (Ende der Buchdaten des Exports) */
  get lastDiffVis(): number {
    return this.diffVis.length ? this.diffVis[this.diffVis.length - 1]! : -Infinity;
  }

  /** frühester Sichtbarkeitszeitpunkt einer Zeile mit ts > t (für den Beginn der Wiedergabe) */
  visAfter(t: number): number {
    let v = Infinity;
    for (const r of this.rows) if (r.ts > t) v = Math.min(v, r.vis);
    return v;
  }

  get lastVis(): number {
    return this.rows.length ? this.rows[this.rows.length - 1]!.vis : -Infinity;
  }

  async writeMark(): Promise<number> {
    // Anzahl festgeschriebener Zeilen (Zeilen sind nach Sichtbarkeit geordnet)
    let lo = 0;
    let hi = this.rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.rows[mid]!.vis <= this.clock.now) lo = mid + 1;
      else hi = mid;
    }
    return lo;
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

  private static lowerBound<T>(a: readonly T[], t: number, key: (x: T) => number): number {
    let lo = 0;
    let hi = a.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (key(a[mid]!) < t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  async snapBefore(t: number): Promise<SnapRowIn | null> {
    let best: SnapRow | null = null;
    const now = this.clock.now;
    this.x.snaps.forEach((s, i) => {
      if (this.snapVis[i]! > now) return;
      if (s.kind === 'rest' || s.ts > t || s.ts <= t - 6 * 3_600_000) return;
      if (!best || s.ts > best.ts || (s.ts === best.ts && s.u > best.u)) best = s;
    });
    return best ? SimBookTables.snapIn(best) : null;
  }

  /** Last wie das zweistufige SQL-Lesen (Review N1): Schlüsselzeilen, Zeilen mit `data`, Bytes von `data` */
  readonly load = { reads: 0, keyRows: 0, dataRows: 0, dataBytes: 0 };

  async read(q: BookTablesQuery): Promise<BookRows> {
    const now = this.clock.now;
    const out: BookRows = { diffs: [], snaps: [], gaps: [] };
    this.load.reads++;
    let keys = 0;
    for (
      let i = SimBookTables.lowerBound(this.x.diffs, q.diffFrom, (d) => d.ts);
      i < this.x.diffs.length && keys < q.diffLimit;
      i++
    ) {
      if (this.diffVis[i]! > now) continue;
      keys++;
      const d = this.x.diffs[i]!;
      if (q.seenDiff?.(d.ts, d.uFirst)) continue;
      const di = this.diffIn(d);
      this.load.dataRows++;
      this.load.dataBytes += di.data.length;
      out.diffs.push(di);
    }
    this.load.keyRows += keys;
    for (
      let i = SimBookTables.lowerBound(this.x.snaps, q.snapFrom, (s) => s.ts);
      i < this.x.snaps.length;
      i++
    ) {
      if (this.snapVis[i]! > now) continue;
      this.load.keyRows++;
      const sn = SimBookTables.snapIn(this.x.snaps[i]!);
      if (q.seenSnap?.(sn.ts, sn.u, sn.kind)) continue;
      this.load.dataRows++;
      this.load.dataBytes += sn.data.length;
      out.snaps.push(sn);
    }
    for (const r of this.gapRows) {
      if (r.vis > now || r.k !== 'gap') continue;
      const g = r.g;
      // offene Lücke: bis zum Schließen ohne to_ts sichtbar (Schreiben öffnet, später UPDATE)
      if (g.to === null || g.to >= q.gapFrom || g.from >= q.gapFrom)
        out.gaps.push(SimBookTables.gapIn(g));
    }
    return out;
  }
}

/** Simulierte DB + Leseprotokoll des Servers (DbBookSource) – das, was Detector und Tests benutzen. */
export class SimBookSource extends DbBookSource {
  readonly simTables: SimBookTables;
  constructor(
    x: BookExport,
    clock: SimClock,
    model: Partial<BookVisModel> = {},
    o: DbBookSourceOptions = {},
  ) {
    const t = new SimBookTables(x, clock, model);
    super(t, { ...o, ...(model.maxDiffsPerPoll ? { maxDiffs: model.maxDiffsPerPoll } : {}) });
    this.simTables = t;
  }
  get sim(): SimBookStats {
    return this.simTables.sim;
  }
  visAfter(t: number): number {
    return this.simTables.visAfter(t);
  }
  get lastVis(): number {
    return this.simTables.lastVis;
  }
  get lastDiffVis(): number {
    return this.simTables.lastDiffVis;
  }
}
