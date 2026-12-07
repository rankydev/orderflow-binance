-- Rücknahme von 0022: Tabellen, Funktion und Rechte der Refill-Erkennung (die Episoden gehen verloren; aus
-- Buch-Rohdaten älter als 14 Tage sind sie NICHT wiederherstellbar). Die Rolle of_refill bleibt bestehen (ohne
-- Rechte), wie of_book in 0018.down – ein Rollenname kann von anderen Datenbanken des Clusters benutzt werden.
DROP TABLE IF EXISTS refill_episode, refill_probe, refill_hour, refill_gap, refill_status;
DROP FUNCTION IF EXISTS of_refill_open_day(date);
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'of_refill') THEN
    EXECUTE 'REVOKE ALL ON ALL TABLES IN SCHEMA public FROM of_refill';
    EXECUTE 'REVOKE ALL ON SCHEMA public FROM of_refill';
    EXECUTE format('REVOKE CONNECT ON DATABASE %I FROM of_refill', current_database());
  END IF;
END
$$;
