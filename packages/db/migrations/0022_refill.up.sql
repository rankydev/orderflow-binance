-- Refill R1 (docs/KONZEPT-REFILL.md): dauerhafte Episodentabelle „nachgeladene Liquidität an einer Preisstufe",
-- Stichprobe der Nicht-Ereignisse, Stundenzähler, Lücken und Status der Nachrechnung; Rolle of_refill.
--
-- Rein additiv: nur neue Objekte, keine Änderung an bestehenden Tabellen. Einzige Berührung bestehender
-- Objekte sind GRANTs (SELECT auf symbol und book_* an of_refill, SELECT auf die neuen Tabellen an of_api);
-- GRANT wartet höchstens 5 s auf Sperren (wie 0017–0021), dann bricht die Migration ab (zurückgerollt,
-- einfach erneut ausführen). Kein Umschreiben großer Tabellen, keine Indizes auf bestehenden Tabellen.
SET LOCAL lock_timeout = '5s';

-- Episoden (Regelversion rv): je Symbol, Seite (1 = Bid-Stufe, Angriff durch Verkäufer; 2 = Ask-Stufe, Angriff
-- durch Käufer), Preis P (price_unit) und Beginn t0 (T des ersten aggTrades). Mengen in Lots (qty_unit). Alle
-- Buchwerte sind Schätzungen aus dem 100-ms-Depth-Strom (gehandelt / sichtbar); NULL = kein gültiges Buch.
-- Spaltenbedeutung: docs/KONZEPT-REFILL.md §4 (eine Zeile je Spalte).
CREATE TABLE refill_episode (
  sym_id      smallint    NOT NULL,
  t0          timestamptz NOT NULL,
  side        smallint    NOT NULL CHECK (side IN (1, 2)),
  px          integer     NOT NULL,
  rv          smallint    NOT NULL,
  src         smallint    NOT NULL DEFAULT 1 CHECK (src IN (1, 2)),   -- 1 = Nachrechnung (final), 2 = live (R4)
  t_last      timestamptz NOT NULL,
  n_trades    integer     NOT NULL CHECK (n_trades > 0),
  a_first     bigint      NOT NULL,
  a_last      bigint      NOT NULL,
  g           bigint      NOT NULL CHECK (g > 0),
  g_band      bigint      NOT NULL,
  g_row       bigint      NOT NULL,
  v0          bigint,
  v0_1s       bigint,
  v0_5s       bigint,
  v0_30s      bigint,
  vmax        bigint,
  q_inc       bigint,
  q_dec       bigint,
  n_msg       integer,
  v1_0        bigint,
  v1_03       bigint,
  v1_1        bigint,
  v1_3        bigint,
  v1_10       bigint,
  band_v0     bigint,
  band_v1     bigint,
  row_v0      bigint,
  row_v1      bigint,
  u0          bigint,
  u1          bigint,
  age_ms      integer,
  best_bid    integer,
  best_ask    integer,
  depth_bid0  bigint,
  depth_ask0  bigint,
  depth_bid1  bigint,
  depth_ask1  bigint,
  -- Stand nach der ersten Buchnachricht ab t0 (N′ = G − (max(V0, v_first) − V1))
  v_first     bigint,
  -- vollständig bekannter Bereich (Fenster ∩ Coverage) der Seite relativ zu P in Ticks, bei t0 und T_m(1 s):
  -- Gebote ab P + cov_lo, Angebote bis P + cov_hi vollständig; damit ist jede Summe (Tiefe, Band, Zeile) später
  -- auf Vollständigkeit prüfbar (Kennzeichen DEPTH0/DEPTH1/BAND/ROW_PARTIAL)
  cov_lo0     integer,
  cov_hi0     integer,
  cov_lo1     integer,
  cov_hi1     integer,
  x2          integer,
  x5          integer,
  x10         integer,
  x30         integer,
  xc2         integer,
  xc5         integer,
  xc10        integer,
  xc30        integer,
  pred_dt_ms  integer,
  pred_dpx    smallint,
  g_small_between bigint  NOT NULL DEFAULT 0,
  prev_stored_dt_ms integer,
  flags       integer     NOT NULL,
  cls         smallint    NOT NULL CHECK (cls BETWEEN 0 AND 4),
  CHECK (t_last >= t0 AND a_last >= a_first),
  PRIMARY KEY (sym_id, t0, side, px, rv)
);
-- Chunk 1 Tag, Columnstore nach 4 Tagen wie book_1m (Marge offener Chunks), dauerhaft. Geschrieben wird je
-- Symbol-Tag in einer Transaktion (Löschen + COPY); ein schon komprimierter Tag wird vorher per
-- of_refill_open_day entpackt, die Policy verdichtet ihn später wieder vollständig.
SELECT create_hypertable('refill_episode', by_range('t0', INTERVAL '1 day'), create_default_indexes => false);
ALTER TABLE refill_episode SET (
  timescaledb.enable_columnstore = true,
  timescaledb.segmentby = 'sym_id, side',
  timescaledb.orderby = 't0, px, rv'
);
CALL add_columnstore_policy('refill_episode', after => INTERVAL '4 days', if_not_exists => true);

-- Stichprobe der Nicht-Ereignisse: je Symbol ein Zeitpunkt je 10-s-Schlitz (fester Versatz aus Symbol, Tag,
-- Schlitz), Seite zufällig, Stufe = bestes Angebot dieser Seite; gleiche Buchspalten wie refill_episode,
-- G und Anzahl der angreifenden Trades bei P in [ts, ts + 1 s].
CREATE TABLE refill_probe (
  sym_id      smallint    NOT NULL,
  ts          timestamptz NOT NULL,
  rv          smallint    NOT NULL,
  side        smallint    NOT NULL CHECK (side IN (1, 2)),
  px          integer,
  slot        integer     NOT NULL CHECK (slot >= 0 AND slot < 8640),
  src         smallint    NOT NULL DEFAULT 1 CHECK (src IN (1, 2)),
  g           bigint      NOT NULL,
  n_trades    integer     NOT NULL,
  v0          bigint,
  v0_1s       bigint,
  v0_5s       bigint,
  v0_30s      bigint,
  vmax        bigint,
  q_inc       bigint,
  q_dec       bigint,
  n_msg       integer,
  v1_0        bigint,
  v1_03       bigint,
  v1_1        bigint,
  v1_3        bigint,
  v1_10       bigint,
  band_v0     bigint,
  band_v1     bigint,
  row_v0      bigint,
  row_v1      bigint,
  u0          bigint,
  u1          bigint,
  age_ms      integer,
  best_bid    integer,
  best_ask    integer,
  depth_bid0  bigint,
  depth_ask0  bigint,
  depth_bid1  bigint,
  depth_ask1  bigint,
  -- Stand nach der ersten Buchnachricht ab t0 (N′ = G − (max(V0, v_first) − V1))
  v_first     bigint,
  -- vollständig bekannter Bereich (Fenster ∩ Coverage) der Seite relativ zu P in Ticks, bei t0 und T_m(1 s):
  -- Gebote ab P + cov_lo, Angebote bis P + cov_hi vollständig; damit ist jede Summe (Tiefe, Band, Zeile) später
  -- auf Vollständigkeit prüfbar (Kennzeichen DEPTH0/DEPTH1/BAND/ROW_PARTIAL)
  cov_lo0     integer,
  cov_hi0     integer,
  cov_lo1     integer,
  cov_hi1     integer,
  x2          integer,
  x5          integer,
  x10         integer,
  x30         integer,
  xc2         integer,
  xc5         integer,
  xc10        integer,
  xc30        integer,
  flags       integer     NOT NULL,
  PRIMARY KEY (sym_id, ts, rv)
);
SELECT create_hypertable('refill_probe', by_range('ts', INTERVAL '1 day'), create_default_indexes => false);
ALTER TABLE refill_probe SET (
  timescaledb.enable_columnstore = true,
  timescaledb.segmentby = 'sym_id',
  timescaledb.orderby = 'ts, rv'
);
CALL add_columnstore_policy('refill_probe', after => INTERVAL '4 days', if_not_exists => true);

-- Policies wie 0016/0018: keine Nachverdichtung durch die Policy
DO $$
DECLARE
  j record;
BEGIN
  FOR j IN
    SELECT job_id, config FROM timescaledb_information.jobs
     WHERE proc_name IN ('policy_compression', 'policy_columnstore')
       AND hypertable_schema = 'public' AND hypertable_name IN ('refill_episode', 'refill_probe')
  LOOP
    PERFORM alter_job(j.job_id, config => j.config || '{"recompress": false}'::jsonb);
  END LOOP;
END
$$;

-- Zähler je Symbol, UTC-Tag, Stunde und Seite: alle Episoden (auch unter der Mindestgröße), gespeicherte,
-- gespeicherte mit Ungültigkeits-Kennzeichen, und die aggTrades der angreifenden Seite (Plausibilität).
CREATE TABLE refill_hour (
  sym_id      smallint    NOT NULL,
  day         date        NOT NULL,
  hour        smallint    NOT NULL CHECK (hour BETWEEN 0 AND 23),
  side        smallint    NOT NULL CHECK (side IN (1, 2)),
  rv          smallint    NOT NULL,
  n_all       integer     NOT NULL,
  g_all       bigint      NOT NULL,
  n_stored    integer     NOT NULL,
  g_stored    bigint      NOT NULL,
  n_stored_invalid integer NOT NULL,
  n_sampled   integer     NOT NULL,   -- Stichprobe unter F (1 von 32), in n_all/g_all enthalten
  n_trades    integer     NOT NULL,
  q_trades    bigint      NOT NULL,
  PRIMARY KEY (sym_id, day, hour, side, rv)
);

-- Lücken der Erkennung je Symbol (wie book_gap): Buch ungültig, Trade-Lücke, keine Daten, Datenende vor dem
-- letzten Messpunkt (tail_open), später live: late, detector.
CREATE TABLE refill_gap (
  sym_id      smallint    NOT NULL,
  from_ts     timestamptz NOT NULL,
  to_ts       timestamptz NOT NULL,
  reason      text        NOT NULL,
  rv          smallint    NOT NULL,
  src         smallint    NOT NULL DEFAULT 1 CHECK (src IN (1, 2)),
  CHECK (to_ts >= from_ts),
  PRIMARY KEY (sym_id, from_ts, reason, rv)
);

-- Status je Symbol-Tag: Zustand der Nachrechnung, Parameter (eingebrannt, inkl. Mindestgröße), Prüfwerte.
CREATE TABLE refill_status (
  sym_id       smallint    NOT NULL,
  day          date        NOT NULL,
  rv           smallint    NOT NULL,
  -- Stand der GESPEICHERTEN Daten (nur beim Schreiben eines Tages gesetzt): none = noch nichts geschrieben;
  -- ok = vollständig; tail_pending = Folgetag fehlte (Episoden am Tagesende tail_open, Wiederholung ersetzt ihn)
  state        text        NOT NULL CHECK (state IN ('none', 'ok', 'tail_pending')),
  src          smallint    NOT NULL DEFAULT 1 CHECK (src IN (1, 2)),
  min_notional bigint,                        -- F in price_unit·qty_unit der gespeicherten Daten
  f_usdt       numeric,                       -- F in USDT
  written_to   timestamptz,                   -- Wasserstand: Daten bis hier geschrieben (Tagesende bei ok)
  n_episodes   integer,
  n_sampled    integer,
  n_probes     integer,
  started_at   timestamptz,                   -- Beginn des Laufs, der die gespeicherten Daten schrieb
  finished_at  timestamptz,
  params       jsonb,
  stats        jsonb,
  -- letzter Lauf, unabhängig von den Daten: running, done (geschrieben), failed (Fehler, Daten unverändert),
  -- refused (Schutz gegen Verschlechterung, Daten unverändert)
  run_state    text        NOT NULL DEFAULT 'running' CHECK (run_state IN ('running', 'done', 'failed', 'refused')),
  run_started  timestamptz NOT NULL DEFAULT now(),
  run_note     text,
  PRIMARY KEY (sym_id, day, rv)
);

-- Schon komprimierte Chunks eines Tages entpacken, damit die Nachrechnung ihn ersetzen kann (nie in
-- komprimierte Chunks schreiben, §13.3). Nur refill_episode/refill_probe, nur Chunks, die den Tag
-- schneiden; kurze Sperrfrist. SECURITY DEFINER (Eigentümer = Migrationsrolle), da of_refill nicht Eigentümer ist.
CREATE FUNCTION of_refill_open_day(p_day date) RETURNS integer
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

-- Rolle of_refill (Nachrechnung refill-batch, später Detektor): liest symbol und die Orderbuch-Tabellen, schreibt
-- nur refill_*. Keine Rechte an Trade-, Footprint-, Recorder- oder Laborobjekten (aggTrades liest der Dienst aus
-- den Binance-Vision-Dateien). Kein Passwort im Repo: gesetzt aus refill.env auf dem Server (release.sh).
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'of_refill') THEN
    CREATE ROLE of_refill LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION
      CONNECTION LIMIT 3;
  END IF;
END
$$;
-- eine Stunde book_diff je Abfrage (≈ 30–60 MB) liegt weit unter 5 min; Schreiben eines Tages (COPY) ebenso
ALTER ROLE of_refill SET statement_timeout = '300s';
ALTER ROLE of_refill SET lock_timeout = '10s';
ALTER ROLE of_refill SET idle_in_transaction_session_timeout = '120s';
DO $$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO of_refill', current_database());
END
$$;
GRANT USAGE ON SCHEMA public TO of_refill;
REVOKE CREATE ON SCHEMA public FROM of_refill;
GRANT SELECT ON symbol, book_diff, book_snap, book_gap TO of_refill;
GRANT SELECT, INSERT, DELETE ON refill_episode, refill_probe, refill_hour, refill_gap TO of_refill;
-- Kennzeichen nachträglich in derselben Schreibtransaktion setzen (Probe-Abweichung erst später erkannt)
GRANT UPDATE (flags) ON refill_episode, refill_probe TO of_refill;
GRANT SELECT, INSERT, UPDATE ON refill_status TO of_refill;
GRANT EXECUTE ON FUNCTION of_refill_open_day(date) TO of_refill;

-- API (R3) liest die neuen Tabellen
GRANT SELECT ON refill_episode, refill_probe, refill_hour, refill_gap, refill_status TO of_api;
