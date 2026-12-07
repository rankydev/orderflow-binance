-- Härtung der Server-Datenbank (Auflage aus dem API-Review): niemand außer den ausdrücklich
-- berechtigten Rollen darf sich mit `orderflow` verbinden oder dort temporäre Tabellen anlegen.
-- Nach dem Restore und NACH dem Prüfbericht-Vergleich ausführen (verändert datacl gegenüber der
-- Quelle). Idempotent. Entspricht apps/api/README.md, „Datenbank: Rechte auf Datenbankebene".
\set ON_ERROR_STOP on
DO $$
BEGIN
  EXECUTE format('REVOKE CONNECT, TEMPORARY ON DATABASE %I FROM PUBLIC', current_database());
  EXECUTE format('GRANT CONNECT, TEMPORARY ON DATABASE %I TO of_admin', current_database());
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO of_api', current_database());
  -- of_recorder (ab Migration 0013) behält sein ausdrückliches CONNECT aus der Migration bzw. aus
  -- roles-source.sql; hier wird nichts hinzugefügt (vor 0013 soll die Rolle nicht verbinden) und
  -- TEMPORARY bekommt sie nie
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'of_recorder') THEN
    EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM of_recorder', current_database());
  END IF;
  -- of_book (ab Migration 0018, Orderbuch-Recorder): wie of_recorder – CONNECT nur aus der
  -- Migration, nie TEMPORARY
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'of_book') THEN
    EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM of_book', current_database());
  END IF;
  -- of_oi (ab Migration 0020, oi-recorder): wie of_book
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'of_oi') THEN
    EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM of_oi', current_database());
  END IF;
  -- of_refill (ab Migration 0022, refill-batch): wie of_book
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'of_refill') THEN
    EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM of_refill', current_database());
  END IF;
END
$$;
-- Wartungsdatenbanken: keine Verbindung für Anwendungsrollen (CREATE DATABASE als Superuser geht weiter)
REVOKE CONNECT, TEMPORARY ON DATABASE postgres FROM PUBLIC;
REVOKE CONNECT, TEMPORARY ON DATABASE template1 FROM PUBLIC;
-- Produktionsmarker vorhanden (harte Zielprüfung; transfer-db.sh und release.sh verlangen true)
SELECT 'prodmarker|' || coalesce(shobj_description(oid, 'pg_database') LIKE '%orderflow:production%', false)
  FROM pg_database WHERE datname = current_database();
-- Kontrolle: of_api/of_recorder/of_book/of_oi/of_refill nur mit orderflow verbindbar, nirgends TEMP oder CREATE
SELECT 'dbpriv|' || d.datname || '|' || r.rolname || '_connect='
       || has_database_privilege(r.oid, d.datname, 'CONNECT')
       || '|' || r.rolname || '_temp=' || has_database_privilege(r.oid, d.datname, 'TEMPORARY')
       || '|' || r.rolname || '_create=' || has_database_privilege(r.oid, d.datname, 'CREATE')
  FROM pg_database d CROSS JOIN pg_roles r
 WHERE d.datallowconn AND r.rolname IN ('of_api', 'of_recorder', 'of_book', 'of_oi', 'of_refill')
 ORDER BY d.datname, r.rolname;
-- Kontrolle: PUBLIC ohne c/T, of_api nur c
SELECT 'datacl|' || array_to_string(ARRAY(SELECT unnest(datacl)::text ORDER BY 1), ',')
  FROM pg_database WHERE datname = current_database();
SELECT 'public_connect|' || has_database_privilege('public', current_database(), 'CONNECT')
       || '|public_temp|' || has_database_privilege('public', current_database(), 'TEMPORARY')
       || '|api_connect|' || has_database_privilege('of_api', current_database(), 'CONNECT')
       || '|api_temp|' || has_database_privilege('of_api', current_database(), 'TEMPORARY');
-- Kontrolle (ab Migration 0023, Refill R3): Leserechte von of_api auf die Refill-Tabellen – Episoden, Stunden,
-- Lücken und Status lesbar, die Stichprobe refill_probe nicht; 'none' vor 0022 (Tabellen fehlen).
SELECT 'apirefill|' || coalesce(
         'episode=' || has_table_privilege('of_api', to_regclass('public.refill_episode'), 'SELECT')
         || '|hour=' || has_table_privilege('of_api', to_regclass('public.refill_hour'), 'SELECT')
         || '|gap=' || has_table_privilege('of_api', to_regclass('public.refill_gap'), 'SELECT')
         || '|status=' || has_table_privilege('of_api', to_regclass('public.refill_status'), 'SELECT')
         || '|probe=' || has_table_privilege('of_api', to_regclass('public.refill_probe'), 'SELECT'),
         'none');
-- Kontrolle (ab Migration 0024, Refill R3b): Tagestabelle der Kandidaten – of_api liest, schreibt nicht; of_refill
-- schreibt; 'none' vor 0024.
SELECT 'refillcand|' || coalesce(
         'api_read=' || (has_table_privilege('of_api', to_regclass('public.refill_cand'), 'SELECT')
                         AND has_table_privilege('of_api', to_regclass('public.refill_cand_hour'), 'SELECT')
                         AND has_table_privilege('of_api', to_regclass('public.refill_cand_day'), 'SELECT'))
         || '|api_write=' || (has_table_privilege('of_api', to_regclass('public.refill_cand'), 'INSERT,UPDATE,DELETE,TRUNCATE')
                              OR has_table_privilege('of_api', to_regclass('public.refill_cand_hour'), 'INSERT,UPDATE,DELETE,TRUNCATE')
                              OR has_table_privilege('of_api', to_regclass('public.refill_cand_day'), 'INSERT,UPDATE,DELETE,TRUNCATE'))
         -- of_refill: Ableitung = DELETE + INSERT je Tag, die Tageszeile per ON CONFLICT DO UPDATE
         || '|refill_write=' || (has_table_privilege('of_refill', to_regclass('public.refill_cand'), 'SELECT,INSERT')
                                 AND has_table_privilege('of_refill', to_regclass('public.refill_cand'), 'DELETE')
                                 AND has_table_privilege('of_refill', to_regclass('public.refill_cand_hour'), 'INSERT')
                                 AND has_table_privilege('of_refill', to_regclass('public.refill_cand_hour'), 'DELETE')
                                 AND has_table_privilege('of_refill', to_regclass('public.refill_cand_day'), 'INSERT')
                                 AND has_table_privilege('of_refill', to_regclass('public.refill_cand_day'), 'UPDATE')),
         'none');
