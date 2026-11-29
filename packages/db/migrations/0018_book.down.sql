-- Rücknahme von 0018: Tabellen, Funktionen und Rolle des Orderbuch-Recorders (Daten gehen verloren).
DROP TABLE IF EXISTS book_diff, book_snap, book_1m, liq_event, book_gap, book_status;
DROP FUNCTION IF EXISTS of_book_set_retention(integer);
DROP FUNCTION IF EXISTS of_book_retention_days();
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'of_book') THEN
    EXECUTE 'REVOKE ALL ON ALL TABLES IN SCHEMA public FROM of_book';
    EXECUTE 'REVOKE ALL ON SCHEMA public FROM of_book';
    EXECUTE format('REVOKE CONNECT ON DATABASE %I FROM of_book', current_database());
  END IF;
END
$$;
