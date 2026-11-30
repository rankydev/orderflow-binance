-- Rücknahme von 0020: Open-Interest-Tabellen (Daten gehen verloren; Archiv neu importierbar, REST-Punkte
-- nur ≈ 30 Tage zurück) und Rechte der Rolle of_oi. Die Rolle selbst bleibt (clusterweit, wie of_book).
SET LOCAL lock_timeout = '5s';
DROP TABLE IF EXISTS oi_5m, oi_day;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'of_oi') THEN
    EXECUTE 'REVOKE ALL ON ALL TABLES IN SCHEMA public FROM of_oi';
    EXECUTE 'REVOKE ALL ON SCHEMA public FROM of_oi';
    EXECUTE format('REVOKE CONNECT ON DATABASE %I FROM of_oi', current_database());
  END IF;
END
$$;
