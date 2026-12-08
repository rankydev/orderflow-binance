// BookTables über PostgreSQL (R4a-Server, Rolle of_refill_live – Rolle/Migration folgen nach dem 23.12.): je Lesung
// eine Transaktion REPEATABLE READ READ ONLY über book_diff, book_snap, book_gap; Schreibmarke aus book_status.
// Abfragen mit Zeitgrenze (Primärschlüssel/Chunk-Ausschluss) wie in Konzept §3.2; Entdopplung macht DbBookSource.
import type { Sql } from '@orderflow/db';
import type { BookRows } from './book-automaton.ts';
import type { BookTables, BookTablesQuery } from './db-source.ts';

const d = (ms: number) => new Date(ms);
const bytes = (b: unknown) => new Uint8Array(b as Buffer);

export class PgBookTables implements BookTables {
  private readonly sql: Sql;
  private readonly symId: number;
  constructor(sql: Sql, symId: number) {
    this.sql = sql;
    this.symId = symId;
  }

  async writeMark(): Promise<string | null> {
    const [r] = await this.sql`
      SELECT last_written, updated_at FROM book_status WHERE sym_id = ${this.symId}`;
    return r
      ? `${(r.last_written as Date | null)?.getTime() ?? ''}|${(r.updated_at as Date).getTime()}`
      : null;
  }

  async snapBefore(t: number) {
    const [r] = await this.sql`
      SELECT ts, u, kind, data FROM book_snap WHERE sym_id = ${this.symId} AND ts <= ${d(t)}
         AND ts > ${d(t - 6 * 3_600_000)} AND kind <> 'rest'
       ORDER BY ts DESC, u DESC LIMIT 1`;
    return r
      ? {
          ts: (r.ts as Date).getTime(),
          u: Number(r.u),
          kind: r.kind as string,
          data: bytes(r.data),
        }
      : null;
  }

  async read(q: BookTablesQuery): Promise<BookRows> {
    const sym = this.symId;
    const lim = Number.isFinite(q.diffLimit) ? Math.min(q.diffLimit, 1_000_000) : 1_000_000;
    const gapFrom = Number.isFinite(q.gapFrom) ? d(q.gapFrom) : d(0);
    return (await this.sql.begin('ISOLATION LEVEL REPEATABLE READ READ ONLY', async (tx) => {
      const diffs = await tx`
        SELECT ts, u_first, u_last, t_last, data FROM book_diff
         WHERE sym_id = ${sym} AND ts >= ${d(q.diffFrom)} ORDER BY ts, u_first LIMIT ${lim}`;
      const snaps = await tx`
        SELECT ts, u, kind, data FROM book_snap WHERE sym_id = ${sym} AND ts >= ${d(q.snapFrom)}
         ORDER BY ts, u, kind`;
      const gaps = await tx`
        SELECT stream, from_ts, to_ts, reason, detail FROM book_gap
         WHERE sym_id = ${sym} AND (to_ts IS NULL OR to_ts >= ${gapFrom} OR from_ts >= ${gapFrom})
         ORDER BY from_ts`;
      return {
        diffs: diffs.map((r) => ({
          ts: (r.ts as Date).getTime(),
          uFirst: Number(r.u_first),
          uLast: Number(r.u_last),
          tLast: (r.t_last as Date).getTime(),
          data: bytes(r.data),
        })),
        snaps: snaps.map((r) => ({
          ts: (r.ts as Date).getTime(),
          u: Number(r.u),
          kind: r.kind as string,
          data: bytes(r.data),
        })),
        gaps: gaps.map((r) => {
          const lu = (r.detail as { lastU?: unknown } | null)?.lastU;
          return {
            stream: r.stream as string,
            from: (r.from_ts as Date).getTime(),
            to: r.to_ts ? (r.to_ts as Date).getTime() : null,
            reason: r.reason as string,
            lastU: typeof lu === 'number' && lu > 0 ? lu : null,
          };
        }),
      };
    })) as BookRows;
  }
}
