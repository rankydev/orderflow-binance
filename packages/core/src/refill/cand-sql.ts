// Ableitung der Tagestabelle der Kandidaten (R3b, docs/KONZEPT-REFILL.md §11) als SQL-Anweisungen für einen
// Symbol-Tag: refill_episode → refill_cand, refill_cand_hour, refill_cand_day. Rein (nur Text aus geprüften
// Ganzzahlen); ausgeführt vom Batch (apps/refill, in der Schreibtransaktion des Tages bzw. `main.ts cand`) und von
// Tests.
//
// Abgeleitet wird die weiteste Menge, die bei irgendeiner Reglerstellung Kandidat sein kann (RFL_CAND_DV): gültig und
// keine Stichprobe (RFL_EXCLUDE_MASK), V0/V1(1 s)/x10 bekannt, V1 > 0, N > 0 und x10 · Tick < RFL_X_BP_MAX/10 000 · P.
// Die Größenklasse ub = ⌊log2(G · P / 10 000 USDT)⌋ (0…15) rechnet in numeric über price_unit · qty_unit des Symbols.
// Beide Einheiten (tick_ref_units für die X-Grenze, price_unit · qty_unit für ub) stehen in refill_cand_day; ändern
// sie sich im symbol, gilt der Tag als nicht abgeleitet (API: not_computed; `refill-batch cand` leitet neu ab).
import { RFL_CAND_DV, RFL_EXCLUDE_MASK, RFL_X_BP_MAX, rflClassSql } from './chart.ts';

const DAY = 86_400_000;
const int = (n: number, what: string) => {
  if (!Number.isSafeInteger(n)) throw new Error(`${what} ${n}`);
  return String(n);
};

/**
 * Anweisungen in dieser Reihenfolge in EINER Transaktion ausführen: Löschen, Ableiten, Stundenzähler, Tageszeile
 * (refill_cand_day.src_finished = refill_status.finished_at – die Statuszeile muss vorher geschrieben sein). Die
 * letzte Anweisung liefert `n` (abgeleitete Kandidaten).
 */
export function candDeriveSql(symId: number, day: string, rv: number): string[] {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error(`Tag ${day}`);
  const a = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(a)) throw new Error(`Tag ${day}`);
  const lit = (t: number) => `'${new Date(t).toISOString()}'::timestamptz`;
  const sym = int(symId, 'sym');
  const r = int(rv, 'rv');
  const dv = int(RFL_CAND_DV, 'dv');
  const where = `sym_id = ${sym} AND rv = ${r} AND dv = ${dv}`;
  const range = `t0 >= ${lit(a)} AND t0 < ${lit(a + DAY)}`;
  // gelöscht werden die Zeilen ALLER Ableitungsversionen des Tages (ältere dv blieben sonst als totes Gewicht)
  const anyDv = `sym_id = ${sym} AND rv = ${r}`;
  return [
    `DELETE FROM refill_cand WHERE ${anyDv} AND ${range}`,
    `DELETE FROM refill_cand_hour WHERE ${anyDv} AND day = '${day}'::date`,
    `DELETE FROM refill_cand_day WHERE ${anyDv} AND day = '${day}'::date AND dv <> ${dv}`,
    `INSERT INTO refill_cand (sym_id, t0, side, px, rv, dv, ub, dur, g, v0, v1, x10, n_trades, flags)
     SELECT e.sym_id, e.t0, e.side, e.px, e.rv, ${dv},
            ${rflClassSql('e.g::numeric * e.px * s.price_unit * s.qty_unit')},
            ((extract(epoch FROM e.t_last) - extract(epoch FROM e.t0)) * 1000)::int4,
            e.g, e.v0, e.v1_1, e.x10, e.n_trades, e.flags
       FROM refill_episode e JOIN symbol s ON s.sym_id = e.sym_id
      WHERE e.sym_id = ${sym} AND e.rv = ${r} AND e.t0 >= ${lit(a)} AND e.t0 < ${lit(a + DAY)}
        AND (e.flags & ${int(RFL_EXCLUDE_MASK, 'mask')}) = 0
        AND e.v0 IS NOT NULL AND e.x10 IS NOT NULL AND e.v1_1 IS NOT NULL AND e.v1_1 > 0
        AND e.g - (e.v0 - e.v1_1) > 0
        AND e.x10::int8 * s.tick_ref_units * 10000 < ${int(RFL_X_BP_MAX, 'xmax')} * e.px::int8`,
    `INSERT INTO refill_cand_hour (sym_id, day, hour, rv, dv, ub, n)
     SELECT sym_id, '${day}'::date, extract(hour FROM t0 AT TIME ZONE 'UTC')::smallint, rv, dv, ub, count(*)::int
       FROM refill_cand WHERE ${where} AND ${range}
      GROUP BY 1, 2, 3, 4, 5, 6`,
    `INSERT INTO refill_cand_day (sym_id, day, rv, dv, n, src_finished, tick_ref, units, derived_at)
     SELECT ${sym}, '${day}'::date, ${r}, ${dv},
            (SELECT coalesce(sum(n), 0)::int FROM refill_cand_hour WHERE ${where} AND day = '${day}'::date),
            (SELECT finished_at FROM refill_status WHERE sym_id = ${sym} AND day = '${day}'::date AND rv = ${r}),
            s.tick_ref_units, s.price_unit * s.qty_unit, now()
       FROM symbol s WHERE s.sym_id = ${sym}
     ON CONFLICT (sym_id, day, rv, dv) DO UPDATE SET n = EXCLUDED.n, src_finished = EXCLUDED.src_finished,
       tick_ref = EXCLUDED.tick_ref, units = EXCLUDED.units, derived_at = EXCLUDED.derived_at
     RETURNING n`,
  ];
}
