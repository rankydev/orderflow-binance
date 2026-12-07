// Tagestabelle der Kandidaten (R3b, docs/KONZEPT-REFILL.md §11): Ableitung refill_episode → refill_cand,
// refill_cand_hour, refill_cand_day für einen Symbol-Tag. Läuft im selben Schreiblauf wie der Tag (writeDay, gleiche
// Transaktion) oder nachträglich (`main.ts cand`, nur aus den gespeicherten Episoden, ohne Rohdaten).
//
// Welche Episoden abgeleitet werden und wie: core refill/cand-sql.ts (candDeriveSql).
import { candDeriveSql, RFL_CAND_DV } from '@orderflow/core';
import type { Sql } from '@orderflow/db';

type Tx = Pick<Sql, 'unsafe'>;

/**
 * Leitet die Kandidaten eines Symbol-Tags ab und ersetzt die bisherigen dieser Ableitungsversion (in der Transaktion
 * des Aufrufers; SQL: core refill/cand-sql.ts).
 */
export async function deriveCandDay(
  tx: Tx,
  symId: number,
  day: string,
  rv: number,
): Promise<{ rows: number }> {
  let n = 0;
  for (const q of candDeriveSql(symId, day, rv)) {
    const res = await tx.unsafe(q);
    if (/RETURNING n\s*$/.test(q)) n = Number(res[0]?.n ?? 0);
  }
  return { rows: n };
}

/**
 * Nachfüllen ohne Rohdaten (`main.ts cand`): je gespeichertem Tag (ok/tail_pending) im Bereich, dessen Ableitung
 * fehlt, veraltet (dv) ist oder aus einem anderen Lauf stammt (src_finished ≠ finished_at), eine eigene Transaktion.
 * Liegt ein Chunk von refill_cand für den Tag schon im Columnstore, wird der Tag vorher entpackt (of_refill_open_day,
 * wie bei einer Wiederholung des Tages).
 */
export async function backfillCand(
  sql: Sql,
  symIds: number[],
  from: string,
  to: string,
  rv: number,
  all: boolean,
  log: (s: string) => void,
  /** vor jedem Symbol-Tag: Grund zum Anhalten (Ruhefenster, Importer-Sperre) oder null */
  blocked: () => Promise<string | null> = async () => null,
): Promise<{ days: number; rows: number; stopped: string | null }> {
  const todo = await sql<{ sym_id: number; day: string }[]>`
    SELECT s.sym_id, s.day::text AS day
      FROM refill_status s
      JOIN symbol y ON y.sym_id = s.sym_id
      LEFT JOIN refill_cand_day c ON c.sym_id = s.sym_id AND c.day = s.day AND c.rv = s.rv AND c.dv = ${RFL_CAND_DV}
     WHERE s.rv = ${rv} AND s.state IN ('ok', 'tail_pending') AND s.sym_id = ANY(${symIds})
       AND s.day >= ${from}::date AND s.day <= ${to}::date
       AND (${all} OR c.sym_id IS NULL OR c.src_finished IS DISTINCT FROM s.finished_at
            OR c.tick_ref <> y.tick_ref_units OR c.units <> y.price_unit * y.qty_unit)
     ORDER BY s.day, s.sym_id`;
  let rows = 0;
  let done = 0;
  for (const t of todo) {
    const why = await blocked();
    if (why) {
      log(`cand angehalten vor ${t.sym_id} ${t.day}: ${why}`);
      return { days: done, rows, stopped: why };
    }
    const t0 = performance.now();
    const r = await sql.begin(async (tx) => {
      await tx`SET LOCAL statement_timeout = '600s'`;
      const [z] = await tx`
        SELECT EXISTS (SELECT 1 FROM timescaledb_information.chunks
                        WHERE hypertable_schema = 'public' AND hypertable_name = 'refill_cand' AND is_compressed
                          AND range_start < ${t.day}::date + 1 AND range_end > ${t.day}::date) AS c`;
      if (z?.c) await tx`SELECT of_refill_open_day(${t.day}::date)`;
      return deriveCandDay(tx as unknown as Tx, t.sym_id, t.day, rv);
    });
    rows += r.rows;
    done++;
    log(
      `cand ${t.sym_id} ${t.day}: ${r.rows} Kandidaten (${Math.round(performance.now() - t0)} ms)`,
    );
  }
  return { days: done, rows, stopped: null };
}
