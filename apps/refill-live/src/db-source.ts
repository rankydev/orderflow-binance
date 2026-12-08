// Leseprotokoll Buch (Konzept §3.2 Nr. 1, nach Review B2 gebaut): `DbBookSource` setzt die Schnittstelle
// `BookSource` des Detektors auf Tabellenlesungen um. Je Lesung EINE konsistente Abfrage (Server: Transaktion
// REPEATABLE READ READ ONLY über book_diff/book_snap/book_gap) mit Rückschau statt reinem Cursor:
//   - book_diff: ts ≥ Cursor − 60 s, nach (ts, u_first), höchstens `maxDiffs` neue Blöcke (Nachholen in Stücken,
//     Review S3); bereits gelieferte Blöcke über die Menge „gesehen" (ts, u_first) ausgefiltert;
//   - book_snap: ts ≥ Cursor − 10 min, gesehen nach (ts, u, kind) – so kommt eine REST-Probe auch dann an, wenn sie
//     erst nach späteren Schnappschüssen/Blöcken festgeschrieben wurde (ein Cursor „u > letztes u" verlöre sie);
//   - book_gap: alle offenen bzw. mit to_ts/from_ts ≥ Lesebeginn, neu oder mit geändertem to_ts.
// SQL-Lesung in zwei Schritten (Review N1): erst nur Schlüssel im Fenster, `data` nur für ungesehene Zeilen.
// Gelesen wird, wenn sich die Schreibmarke (book_status) geändert hat, sonst spätestens alle `recheckPolls` Aufrufe;
// solange die Blockgrenze erreicht war, sofort weiter. Der Buch-Automat entdoppelt zusätzlich (zweite Sicherung).
import type { BookRows, DiffIn, GapRowIn, SnapRowIn } from './book-automaton.ts';
import type { BookSource } from './detector.ts';

export interface BookTablesQuery {
  diffFrom: number;
  diffLimit: number;
  snapFrom: number;
  gapFrom: number;
  /** schon gelieferte Zeilen: die Tabellen-Lesung darf deren `data` weglassen (Review N1: erst Schlüssel, Daten nur
   * für Ungesehenes); solche Zeilen dürfen ganz fehlen */
  seenDiff?: (ts: number, uFirst: number) => boolean;
  seenSnap?: (ts: number, u: number, kind: string) => boolean;
}

/** Rohe Tabellenlesungen (Server: SQL; Wiedergabe: SimBookTables). */
export interface BookTables {
  /** Marke, die sich bei jedem Schreiben ändert (book_status.last_written o. Ä.) */
  writeMark(): Promise<number | string | null>;
  /** neuester nicht-rest Schnappschuss mit ts ≤ t, ts > t − 6 h */
  snapBefore(t: number): Promise<SnapRowIn | null>;
  /** eine konsistente Lesung */
  read(q: BookTablesQuery): Promise<BookRows>;
  readonly exhausted?: boolean;
}

export interface DbBookSourceOptions {
  maxDiffs?: number;
  diffLookbackMs?: number;
  snapLookbackMs?: number;
  recheckPolls?: number;
}

export interface DbReadStats {
  reads: number;
  skipped: number;
  dupDiffs: number;
  dupSnaps: number;
  lateSnaps: number;
  limitHits: number;
}

export class DbBookSource implements BookSource {
  protected readonly tables: BookTables;
  private readonly maxDiffs: number;
  private readonly diffLookbackMs: number;
  private readonly snapLookbackMs: number;
  private readonly recheckPolls: number;
  private openTs = -Infinity;
  private cursor = -Infinity;
  private seenDiffs = new Map<string, number>();
  private seenSnaps = new Map<string, number>();
  private seenGaps = new Map<string, number | null>();
  private lastMark: number | string | null | undefined = undefined;
  private sinceRead = 0;
  private pending = true;
  readonly reads: DbReadStats = {
    reads: 0,
    skipped: 0,
    dupDiffs: 0,
    dupSnaps: 0,
    lateSnaps: 0,
    limitHits: 0,
  };

  constructor(tables: BookTables, o: DbBookSourceOptions = {}) {
    this.tables = tables;
    this.maxDiffs = o.maxDiffs ?? 60;
    this.diffLookbackMs = o.diffLookbackMs ?? 60_000;
    this.snapLookbackMs = o.snapLookbackMs ?? 10 * 60_000;
    this.recheckPolls = o.recheckPolls ?? 10;
  }

  get exhausted(): boolean {
    return !!this.tables.exhausted && !this.pending;
  }

  snapBefore(t: number): Promise<SnapRowIn | null> {
    return this.tables.snapBefore(t);
  }

  async open(fromTs: number): Promise<void> {
    this.openTs = fromTs;
    this.cursor = fromTs;
    this.pending = true;
  }

  async poll(): Promise<BookRows | null> {
    const mark = await this.tables.writeMark();
    this.sinceRead++;
    if (!this.pending && mark === this.lastMark && this.sinceRead < this.recheckPolls) {
      this.reads.skipped++;
      return null;
    }
    this.lastMark = mark;
    this.sinceRead = 0;
    this.reads.reads++;
    const diffFrom = Math.max(this.openTs, this.cursor - this.diffLookbackMs);
    let inWindow = 0;
    for (const ts of this.seenDiffs.values()) if (ts >= diffFrom) inWindow++;
    const r = await this.tables.read({
      diffFrom,
      diffLimit: this.maxDiffs + inWindow,
      snapFrom: Math.max(this.openTs, this.cursor - this.snapLookbackMs),
      gapFrom: this.openTs,
      seenDiff: (ts, u) => this.seenDiffs.has(`${ts}|${u}`),
      seenSnap: (ts, u, k) => this.seenSnaps.has(`${ts}|${u}|${k}`),
    });
    const out: BookRows = { diffs: [], snaps: [], gaps: [] };
    let fresh = 0;
    for (const d of r.diffs) {
      const k = `${d.ts}|${d.uFirst}`;
      if (this.seenDiffs.has(k)) {
        this.reads.dupDiffs++;
        continue;
      }
      this.seenDiffs.set(k, d.ts);
      out.diffs.push(d);
      fresh++;
      if (d.ts > this.cursor) this.cursor = d.ts;
    }
    this.pending = fresh >= this.maxDiffs;
    if (this.pending) this.reads.limitHits++;
    for (const s of r.snaps) {
      const k = `${s.ts}|${s.u}|${s.kind}`;
      if (this.seenSnaps.has(k)) {
        this.reads.dupSnaps++;
        continue;
      }
      this.seenSnaps.set(k, s.ts);
      if (s.ts < this.cursor - this.diffLookbackMs) this.reads.lateSnaps++;
      out.snaps.push(s);
    }
    for (const g of r.gaps) {
      const k = `${g.stream}|${g.from}`;
      const prev = this.seenGaps.get(k);
      if (prev !== undefined && prev === g.to) continue;
      this.seenGaps.set(k, g.to);
      out.gaps.push(g);
    }
    // „gesehen" nur im Lesefenster halten
    const dCut = this.cursor - this.diffLookbackMs - 60_000;
    for (const [k, ts] of this.seenDiffs) if (ts < dCut) this.seenDiffs.delete(k);
    const sCut = this.cursor - this.snapLookbackMs - 60_000;
    for (const [k, ts] of this.seenSnaps) if (ts < sCut) this.seenSnaps.delete(k);
    return out.diffs.length || out.snaps.length || out.gaps.length ? out : null;
  }

  /** Nachlesen für einen neuen Tages-Strang (ohne Entdopplung; nur bis zum Lesestand) */
  async history(fromTs: number): Promise<BookRows> {
    const r = await this.tables.read({
      diffFrom: fromTs,
      diffLimit: Number.MAX_SAFE_INTEGER,
      snapFrom: fromTs,
      gapFrom: -Infinity,
    });
    const diffs: DiffIn[] = r.diffs.filter(
      (d) => this.seenDiffs.has(`${d.ts}|${d.uFirst}`) || d.ts <= this.cursor,
    );
    const snaps: SnapRowIn[] = r.snaps.filter((s) => s.ts <= this.cursor);
    const gaps: GapRowIn[] = r.gaps;
    return { diffs, snaps, gaps };
  }
}
