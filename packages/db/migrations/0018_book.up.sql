-- Orderbuch und Liquidationen, Etappe A (KONZEPT §13): Aufzeichnung durch den eigenen Prozess
-- apps/book-recorder mit eigener Rolle of_book. Keine Änderung an Trade-Tabellen, keine Sperren auf
-- ihnen (nur neue Objekte); der Trade-Recorder und der Importer sind unberührt.
-- Sperren mit begrenzter Wartezeit (wie 0017): GRANT auf symbol wartet höchstens 5 s hinter einem
-- langen Leser/Schreiber, dann bricht die Migration ab (zurückgerollt, einfach erneut ausführen).
SET LOCAL lock_timeout = '5s';
--
-- Tabellen:
--   book_diff   Rohdaten: je Symbol und Block (Standard 10 s) ein Datensatz mit binär gepacktem,
--               zstd-komprimiertem Datensatzstrom (Format packages/core/src/book/codec.ts). Hypertable
--               1 Tag, kein Columnstore (Inhalt ist schon komprimiert), Aufbewahrung per Policy
--               (Standard 14 Tage, änderbar über of_book_set_retention).
--   book_snap   gefenstertes Buch (±1 %) bei der ersten Synchronisation eines Prozesses ('start'),
--               jeder weiteren ('sync'), alle 60 s ('periodic'), nach einer Selbstprüfung mit
--               Ergänzung ('check') und nach einer diff-Lücke ('resume'); Aufbewahrung wie book_diff.
--   book_1m     Minutenwerte je Preiszeile und Seite, dauerhaft; Columnstore wie die fp-Tabellen.
--   liq_event   jede empfangene Liquidation, dauerhaft; Duplikate per Primärschlüssel.
--   book_gap    Zeiträume ohne Daten je Symbol und Strom (book / diff / 1m / liq).
--   book_status Status je Symbol (Beginn der Aufzeichnung, zuletzt geschrieben).

CREATE TABLE book_diff (
  sym_id  smallint    NOT NULL,
  ts      timestamptz NOT NULL,   -- T der ersten Nachricht des Blocks (ms)
  u_first bigint      NOT NULL,
  u_last  bigint      NOT NULL,
  t_last  timestamptz NOT NULL,   -- T der letzten Nachricht
  n_msg   integer     NOT NULL CHECK (n_msg > 0),
  n_lev   integer     NOT NULL CHECK (n_lev >= 0),
  data    bytea       NOT NULL,
  CHECK (u_last >= u_first AND t_last >= ts),
  PRIMARY KEY (sym_id, ts, u_first)
);
-- bereits komprimiert: keine zweite Kompression durch TOAST
ALTER TABLE book_diff ALTER COLUMN data SET STORAGE EXTERNAL;
SELECT create_hypertable('book_diff', by_range('ts', INTERVAL '1 day'), create_default_indexes => false);

CREATE TABLE book_snap (
  sym_id smallint    NOT NULL,
  ts     timestamptz NOT NULL,     -- T der Nachricht u
  u      bigint      NOT NULL,     -- Zustand nach Anwendung aller Datensätze mit u' ≤ u
  -- 'rest': unabhängiger Stand der Börse (REST-Schnappschuss der Selbstprüfung bei u = lastUpdateId),
  -- nur Stufen im Fenster und im verglichenen Bereich [bid_lo, ask_hi]; kein Startpunkt für die
  -- Rekonstruktion, sondern Prüfstand für book-check verify
  kind   text        NOT NULL CHECK (kind IN ('start', 'sync', 'periodic', 'check', 'resume', 'rest')),
  win_lo integer     NOT NULL,     -- Fenster in price_unit (einschließlich)
  win_hi integer     NOT NULL,
  bid_lo bigint      NOT NULL,     -- vollständig bekannt: Gebote ≥ bid_lo, Angebote ≤ ask_hi (rest: verglichener Bereich)
  ask_hi bigint      NOT NULL,
  n_lev  integer     NOT NULL,
  data   bytea       NOT NULL,
  PRIMARY KEY (sym_id, ts, u, kind)
);
ALTER TABLE book_snap ALTER COLUMN data SET STORAGE EXTERNAL;
SELECT create_hypertable('book_snap', by_range('ts', INTERVAL '1 day'), create_default_indexes => false);

SELECT add_retention_policy('book_diff', drop_after => INTERVAL '14 days', if_not_exists => true);
SELECT add_retention_policy('book_snap', drop_after => INTERVAL '14 days', if_not_exists => true);

CREATE TABLE book_1m (
  sym_id   smallint    NOT NULL,
  ts       timestamptz NOT NULL,   -- Minutenbeginn (UTC)
  side     smallint    NOT NULL CHECK (side IN (1, 2)),   -- 1 = Gebote (bid), 2 = Angebote (ask)
  px       integer     NOT NULL,   -- untere Grenze der Zeile in price_unit
  h        integer     NOT NULL CHECK (h > 0),            -- Zeilenhöhe in price_unit (Teil des Schlüssels:
                                   -- ein späterer Rollup, z. B. alte Minuten auf 50 Ticks, schreibt
                                   -- Zeilen anderer Höhe ohne Schemaänderung, dann löscht er die feinen)
  qms      bigint      NOT NULL CHECK (qms >= 0),         -- ∫ Ruhemenge dt in Lot·ms
  q_max    bigint      NOT NULL CHECK (q_max >= 0),
  q_end    bigint,                 -- NULL: Buch am Minutenende nicht gültig
  q_inc    bigint      NOT NULL CHECK (q_inc >= 0),       -- Σ Zunahmen echter Diffs (Lots)
  q_dec    bigint      NOT NULL CHECK (q_dec >= 0),       -- Σ Abnahmen echter Diffs (Lots)
  cover_ms integer     NOT NULL CHECK (cover_ms > 0 AND cover_ms <= 60000),
  complete boolean     NOT NULL,   -- Zeile ganz im Fenster und im vollständig bekannten Bereich
  PRIMARY KEY (sym_id, ts, side, h, px)
);
-- Chunk 1 Tag (≈ 0,45 GB roh je Tag beide Symbole): geschrieben wird nur die gerade abgeschlossene
-- Minute (nie nachträglich), gelesen später über Zeitbereiche. Columnstore nach 4 Tagen wie alle
-- Projekttabellen (0016): eine kürzere Frist ist nicht möglich, ohne die Marge offener Chunks
-- (of_hot_margin() = 3 Tage) zu unterschreiten – der Trade-Recorder meldet jeden komprimierten
-- Chunk eines public-Hypertables innerhalb der Marge als Alarm (hotCompressedChunks). Roh liegen
-- damit höchstens ≈ 5 Tage (statt 11 bei 7-Tage-Chunks).
-- Nie in komprimierte Book-Chunks schreiben: schon ein wirkungsloser INSERT … ON CONFLICT DO NOTHING
-- macht den Chunk „teilweise komprimiert" (Status-Bit 8), und die Policy verdichtet nicht nach
-- (recompress false). Der Book-Recorder sendet daher keine Minuten/Liquidationen, die älter als
-- 3 Tage sind (Lücke statt INSERT), meldet teilweise komprimierte Chunks in seiner Health, und
-- deploy/book.sh recompress verdichtet sie unter kurzer Sperre neu. Ein späterer Rollup muss die
-- betroffenen Chunks ebenso unter Sperre vollständig neu komprimieren.
SELECT create_hypertable('book_1m', by_range('ts', INTERVAL '1 day'), create_default_indexes => false);
ALTER TABLE book_1m SET (
  timescaledb.enable_columnstore = true,
  timescaledb.segmentby = 'sym_id, side',
  timescaledb.orderby = 'ts, h, px'
);
CALL add_columnstore_policy('book_1m', after => INTERVAL '4 days', if_not_exists => true);

CREATE TABLE liq_event (
  sym_id   smallint    NOT NULL,
  ts       timestamptz NOT NULL,   -- T (Zeit der Liquidation, ms); Zeitbezug wie aggTrades
  side     smallint    NOT NULL CHECK (side IN (1, 2)),   -- 1 = BUY (Short liquidiert), 2 = SELL (Long liquidiert)
  px       integer     NOT NULL,   -- Orderpreis p in price_unit
  qty      bigint      NOT NULL,   -- Ordermenge q in Lots
  filled   bigint      NOT NULL,   -- kumuliert gefüllt z in Lots
  avg_px   numeric     NOT NULL,   -- Durchschnittspreis ap (exakt, kann feiner als price_unit sein)
  last_q   bigint      NOT NULL,   -- zuletzt gefüllt l in Lots
  status   text        NOT NULL,   -- X (z. B. FILLED)
  otype    text        NOT NULL,   -- o (LIMIT)
  tif      text        NOT NULL,   -- f (IOC)
  event_ts timestamptz NOT NULL,   -- E
  recv_ts  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sym_id, ts, side, px, qty, filled)
);
SELECT create_hypertable('liq_event', by_range('ts', INTERVAL '30 days'), create_default_indexes => false);
ALTER TABLE liq_event SET (
  timescaledb.enable_columnstore = true,
  timescaledb.segmentby = 'sym_id',
  timescaledb.orderby = 'ts, side, px, qty, filled'
);
CALL add_columnstore_policy('liq_event', after => INTERVAL '4 days', if_not_exists => true);

-- Policies wie 0016/0017: keine Nachverdichtung durch die Policy
DO $$
DECLARE
  j record;
BEGIN
  FOR j IN
    SELECT job_id, config FROM timescaledb_information.jobs
     WHERE proc_name IN ('policy_compression', 'policy_columnstore')
       AND hypertable_schema = 'public' AND hypertable_name IN ('book_1m', 'liq_event')
  LOOP
    PERFORM alter_job(j.job_id, config => j.config || '{"recompress": false}'::jsonb);
  END LOOP;
END
$$;

CREATE TABLE book_gap (
  sym_id  smallint    NOT NULL,
  stream  text        NOT NULL CHECK (stream IN ('book', 'diff', '1m', 'liq')),
  from_ts timestamptz NOT NULL,
  to_ts   timestamptz,             -- NULL = noch offen
  reason  text        NOT NULL,
  detail  jsonb,
  CHECK (to_ts IS NULL OR to_ts >= from_ts),
  PRIMARY KEY (sym_id, stream, from_ts)
);

CREATE TABLE book_status (
  sym_id          smallint    PRIMARY KEY,
  recording_since timestamptz,     -- erste Synchronisation überhaupt
  last_written    timestamptz,     -- T der zuletzt geschriebenen Daten
  synced          boolean     NOT NULL DEFAULT false,
  last_u          bigint,
  diff_enabled    boolean,
  last_start      timestamptz,     -- Prozessstart (Start-Backoff gegen Absturzschleifen)
  recent_starts   integer     NOT NULL DEFAULT 0,   -- Starts in Folge mit < 10 min Abstand
  details         jsonb,
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- Aufbewahrung der Rohdaten (book_diff, book_snap) einstellen: nur diese beiden Policies, 1…365
-- Tage. SECURITY DEFINER (Eigentümer = Migrationsrolle), damit der Recorder seine Einstellung
-- OF_BOOK_DIFF_RETENTION_DAYS beim Start anwenden kann, ohne Eigentümer zu sein.
CREATE FUNCTION of_book_set_retention(p_days integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  t text;
BEGIN
  IF p_days IS NULL OR p_days < 1 OR p_days > 365 THEN
    RAISE EXCEPTION 'of_book_set_retention: % Tage außerhalb 1…365', p_days USING ERRCODE = '22023';
  END IF;
  FOREACH t IN ARRAY ARRAY['book_diff', 'book_snap'] LOOP
    PERFORM public.remove_retention_policy(format('public.%I', t)::regclass, if_exists => true);
    PERFORM public.add_retention_policy(format('public.%I', t)::regclass, drop_after => make_interval(days => p_days));
  END LOOP;
  RETURN p_days;
END
$$;
CREATE FUNCTION of_book_retention_days() RETURNS integer
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT extract(day FROM (config->>'drop_after')::interval)::integer
    FROM timescaledb_information.jobs
   WHERE proc_name = 'policy_retention' AND hypertable_schema = 'public' AND hypertable_name = 'book_diff'
$$;
REVOKE ALL ON FUNCTION of_book_set_retention(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION of_book_retention_days() FROM PUBLIC;

-- Rolle of_book: nur das Nötige auf den neuen Tabellen, lesend nur symbol (Einheiten prüfen).
-- Keine Rechte an Trade-, Footprint-, Qualitäts- oder Recorder-Tabellen. Kein Passwort im Repo.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'of_book') THEN
    CREATE ROLE of_book LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION
      CONNECTION LIMIT 3;
  END IF;
END
$$;
ALTER ROLE of_book SET statement_timeout = '60s';
ALTER ROLE of_book SET lock_timeout = '10s';
ALTER ROLE of_book SET idle_in_transaction_session_timeout = '120s';
DO $$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO of_book', current_database());
END
$$;
GRANT USAGE ON SCHEMA public TO of_book;
REVOKE CREATE ON SCHEMA public FROM of_book;
GRANT SELECT ON symbol TO of_book;
GRANT SELECT, INSERT ON book_diff, book_snap, book_1m, liq_event TO of_book;
GRANT SELECT, INSERT, UPDATE ON book_gap, book_status TO of_book;
GRANT EXECUTE ON FUNCTION of_book_set_retention(integer), of_book_retention_days() TO of_book;

-- API (Etappe B) liest die neuen Tabellen (Standardrechte aus 0009 decken das ab; ausdrücklich).
GRANT SELECT ON book_diff, book_snap, book_1m, liq_event, book_gap, book_status TO of_api;
