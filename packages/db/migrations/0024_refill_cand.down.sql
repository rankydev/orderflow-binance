-- Rücknahme von 0024: Tagestabelle der Kandidaten (aus refill_episode jederzeit neu ableitbar) und
-- of_refill_open_day in der Fassung aus 0022.
SET LOCAL lock_timeout = '5s';

DROP TABLE IF EXISTS refill_cand, refill_cand_hour, refill_cand_day;

CREATE OR REPLACE FUNCTION of_refill_open_day(p_day date) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c regclass;
  n integer := 0;
  a timestamptz := p_day::timestamp AT TIME ZONE 'UTC';
  old_lt text := current_setting('lock_timeout');
BEGIN
  IF p_day IS NULL THEN
    RAISE EXCEPTION 'of_refill_open_day: Tag fehlt' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('lock_timeout', '5s', true);
  FOR c IN
    SELECT format('%I.%I', i.chunk_schema, i.chunk_name)::regclass
      FROM timescaledb_information.chunks i
     WHERE i.hypertable_schema = 'public' AND i.hypertable_name IN ('refill_episode', 'refill_probe')
       AND i.is_compressed AND i.range_start < a + interval '1 day' AND i.range_end > a
     ORDER BY 1
  LOOP
    PERFORM public.decompress_chunk(c, if_compressed => true);
    n := n + 1;
  END LOOP;
  -- Sperrfrist nur für das Entpacken; danach gilt wieder die der Sitzung bzw. Rolle
  PERFORM set_config('lock_timeout', old_lt, true);
  RETURN n;
END
$$;
REVOKE ALL ON FUNCTION of_refill_open_day(date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION of_refill_open_day(date) TO of_refill;
