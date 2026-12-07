-- Refill R3b (docs/KONZEPT-REFILL.md §11, docs/REFILL-API.md): Tagestabelle der Kandidaten.
--
-- Die Chart-Abfrage las bisher je Anfrage alle gespeicherten Episoden (≈ 0,5–1 Mio. Zeilen je BTC-Tag) und filterte
-- sie. refill_cand enthält je Symbol-Tag nur die Episoden, die bei irgendeiner Reglerstellung Kandidat sein
-- können (Ableitung, Version dv), mit genau den Spalten der Anzeige, gruppiert nach Größenklasse ub
-- (⌊log2(G·P / 10 000 USDT)⌋, 0…15) – eine Abfrage mit Mindestgröße liest nur die passenden Klassen.
-- refill_cand_hour zählt die Zeilen je Stunde und Größenklasse (Grenze und Teilungsvorschlag ohne Lesen der
-- Kandidaten), refill_cand_day hält fest, aus welchem Stand von refill_status (Ende des Laufs) die Ableitung stammt:
-- die API zeigt nur abgeleitete Tage, deren Quelle unverändert ist.
--
-- Rein additiv: neue Tabellen, GRANTs, und of_refill_open_day entpackt zusätzlich refill_cand (CREATE OR REPLACE,
-- gleiche Signatur; down stellt die Fassung aus 0022 wieder her). lock_timeout 5 s.
SET LOCAL lock_timeout = '5s';

CREATE TABLE refill_cand (
  sym_id   smallint    NOT NULL,
  t0       timestamptz NOT NULL,
  side     smallint    NOT NULL CHECK (side IN (1, 2)),
  px       integer     NOT NULL,
  rv       smallint    NOT NULL,           -- Regelversion der Episode (refill_episode.rv)
  dv       smallint    NOT NULL,           -- Version der Ableitung (RFL_CAND_DV)
  ub       smallint    NOT NULL CHECK (ub BETWEEN 0 AND 15),
  dur      integer     NOT NULL,           -- t_last − t0 (ms)
  g        bigint      NOT NULL,
  v0       bigint      NOT NULL,
  v1       bigint      NOT NULL,           -- V1(1 s) = refill_episode.v1_1
  x10      integer     NOT NULL,
  n_trades integer     NOT NULL,
  flags    integer     NOT NULL,
  PRIMARY KEY (sym_id, t0, side, px, rv, dv)
);
SELECT create_hypertable('refill_cand', by_range('t0', INTERVAL '1 day'), create_default_indexes => false);
-- Zeilenspeicher (jüngste Tage): Größenklasse zuerst, dann Zeit
CREATE INDEX refill_cand_ub ON refill_cand (sym_id, dv, ub, t0);
ALTER TABLE refill_cand SET (
  timescaledb.enable_columnstore = true,
  timescaledb.segmentby = 'sym_id, dv, ub',
  timescaledb.orderby = 't0, side, px, rv'
);
CALL add_columnstore_policy('refill_cand', after => INTERVAL '4 days', if_not_exists => true);
DO $$
DECLARE
  j record;
BEGIN
  FOR j IN
    SELECT job_id, config FROM timescaledb_information.jobs
     WHERE proc_name IN ('policy_compression', 'policy_columnstore')
       AND hypertable_schema = 'public' AND hypertable_name = 'refill_cand'
  LOOP
    PERFORM alter_job(j.job_id, config => j.config || '{"recompress": false}'::jsonb);
  END LOOP;
END
$$;

CREATE TABLE refill_cand_hour (
  sym_id smallint NOT NULL,
  day    date     NOT NULL,
  hour   smallint NOT NULL CHECK (hour BETWEEN 0 AND 23),
  rv     smallint NOT NULL,
  dv     smallint NOT NULL,
  ub     smallint NOT NULL CHECK (ub BETWEEN 0 AND 15),
  n      integer  NOT NULL,
  PRIMARY KEY (sym_id, day, hour, rv, dv, ub)
);

CREATE TABLE refill_cand_day (
  sym_id     smallint    NOT NULL,
  day        date        NOT NULL,
  rv         smallint    NOT NULL,
  dv         smallint    NOT NULL,
  n          integer     NOT NULL,
  -- Quelle: refill_status.finished_at der abgeleiteten Fassung (eine Wiederholung ohne neue Ableitung fällt auf)
  src_finished timestamptz,
  -- Einheiten der Ableitung (symbol.tick_ref_units für die X-Grenze, price_unit · qty_unit für die Größenklasse):
  -- weichen sie vom aktuellen symbol ab, gilt der Tag als nicht abgeleitet
  tick_ref   integer     NOT NULL,
  units      numeric     NOT NULL,
  derived_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sym_id, day, rv, dv)
);

-- of_refill_open_day: zusätzlich refill_cand (wie 0022, sonst unverändert)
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
     WHERE i.hypertable_schema = 'public'
       AND i.hypertable_name IN ('refill_episode', 'refill_probe', 'refill_cand')
       AND i.is_compressed AND i.range_start < a + interval '1 day' AND i.range_end > a
     ORDER BY 1
  LOOP
    PERFORM public.decompress_chunk(c, if_compressed => true);
    n := n + 1;
  END LOOP;
  PERFORM set_config('lock_timeout', old_lt, true);
  RETURN n;
END
$$;
REVOKE ALL ON FUNCTION of_refill_open_day(date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION of_refill_open_day(date) TO of_refill;

-- Rechte: die Nachrechnung schreibt (Ableitung im selben Lauf bzw. Nachfüllen), die API liest
GRANT SELECT, INSERT, DELETE ON refill_cand, refill_cand_hour, refill_cand_day TO of_refill;
GRANT UPDATE ON refill_cand_day TO of_refill;
GRANT SELECT ON refill_cand, refill_cand_hour, refill_cand_day TO of_api;
