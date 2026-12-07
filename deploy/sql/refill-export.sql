-- Refill-Episoden eines Symbol-Tags für die Kalibrierung R2 exportieren (docs/REFILL-KALIBRIERUNG.md §8). NUR LESEND:
-- eine Transaktion REPEATABLE READ READ ONLY (eine Momentaufnahme für Zähler und Daten), keine temporären Objekte,
-- keine Sortierung auf dem Server (also auch keine Sortier-Temp-Dateien; sortiert wird auf dem Mac), nur
-- AccessShare-Sperren beim Lesen. Aufgerufen von deploy/refill-export.sh (Mac → Server über ssh, Rolle of_api,
-- Ausgabe auf stdout, nichts auf der Server-Platte) und von den Tests gegen eine Wegwerf-DB.
--
--   psql -X -At -v ON_ERROR_STOP=1 -v sym=BTCUSDT -v day=2026-12-03 -f refill-export.sql
--
-- Ausgabe in dieser Reihenfolge:
--   Metadaten (Format 1): format|1, symbol|… (Einheiten), status|… (refill_status des Tages), gap|… (refill_gap, die
--   den Tag ± 1 h schneiden), count|n (Zeilen der Episoden in derselben Momentaufnahme)
--   Episoden als CSV mit Kopfzeile t0,t_last,side,px,g,v0,v1,x10,n_trades,flags – je gespeicherter Episode (rv 1,
--   src 1, t0 im UTC-Tag), ohne die Stichprobe unter F (Bit 32768); Zeiten in ms UTC, leere Felder = NULL, UNSORTIERT.
\set ON_ERROR_STOP on
\set QUIET on
\pset footer off
SET timezone = 'UTC';
SET datestyle = 'ISO, YMD';
SET default_transaction_read_only = on;
SET statement_timeout = '120s';
SET lock_timeout = '2s';
SET idle_in_transaction_session_timeout = '60s';
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT sym_id AS sid FROM symbol WHERE name = :'sym' \gset
SELECT (:'day'::date)::timestamptz AS d0, (:'day'::date + 1)::timestamptz AS d1 \gset
\echo 'format|1'
SELECT 'symbol|' || name || '|' || sym_id || '|' || price_unit || '|' || qty_unit || '|' || tick_ref_units
  FROM symbol WHERE sym_id = :sid;
SELECT 'status|' || :'day' || '|' || coalesce(max(state), 'missing') || '|' || coalesce(max(f_usdt)::text, '')
       || '|' || coalesce(max((extract(epoch FROM written_to) * 1000)::bigint)::text, '')
       || '|' || coalesce(max(finished_at)::text, '')
  FROM refill_status WHERE sym_id = :sid AND day = :'day'::date AND rv = 1;
SELECT 'gap|' || (extract(epoch FROM from_ts) * 1000)::bigint || '|' || (extract(epoch FROM to_ts) * 1000)::bigint
       || '|' || reason
  FROM refill_gap
 WHERE sym_id = :sid AND rv = 1 AND to_ts >= :'d0'::timestamptz - interval '1 hour'
   AND from_ts < :'d1'::timestamptz + interval '1 hour';
SELECT 'count|' || count(*)
  FROM refill_episode
 WHERE sym_id = :sid AND rv = 1 AND src = 1 AND t0 >= :'d0' AND t0 < :'d1' AND flags & 32768 = 0;
COPY (
  SELECT (extract(epoch FROM t0) * 1000)::bigint AS t0, (extract(epoch FROM t_last) * 1000)::bigint AS t_last,
         side, px, g, v0, v1_1 AS v1, x10, n_trades, flags
    FROM refill_episode
   WHERE sym_id = :sid AND rv = 1 AND src = 1 AND t0 >= :'d0' AND t0 < :'d1' AND flags & 32768 = 0
) TO STDOUT WITH (FORMAT csv, HEADER true);
COMMIT;
