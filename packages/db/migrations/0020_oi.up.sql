-- Etappe B2a (KONZEPT §13.12): Open-Interest-Historie je Symbol im 5-Minuten-Raster – Basis der
-- geschätzten Liquidationszonen (B2b/B2c). Quellen: Binance-Archiv (futures/um/daily/metrics, Importer
-- `oi`, als of_admin) und die laufende Fortschreibung per REST openInterestHist (Dienst oi-recorder,
-- Rolle of_oi).
--
-- Bewusst KEINE Hypertables: ≈ 105 000 Zeilen je Symbol und Jahr (2 Symbole ab 2025-01-01 ≈ 0,4 Mio.
-- bis Ende 2026), ein B-Baum auf (sym_id, ts) genügt. Damit entstehen keine Chunks: DATA_HYPERTABLES,
-- hot-chunks.sql, die Chunk-Überwachung des Trade-Recorders und importer repair-open-chunks/maintenance
-- (alle nur über timescaledb_information.chunks bzw. DATA_HYPERTABLES) sehen diese Tabellen nicht.
-- Nur neue Objekte, keine Sperren auf bestehenden Tabellen außer dem GRANT auf symbol (wie 0018):
-- höchstens 5 s warten, dann Abbruch (zurückgerollt, einfach erneut ausführen).
SET LOCAL lock_timeout = '5s';

CREATE TABLE oi_5m (
  sym_id        smallint    NOT NULL,
  -- Stand-Zeitpunkt des Werts (REST timestamp; Archiv create_time, bei Dateien mit Zeitbezug 'shifted'
  -- + 5 min – siehe oi_day.time_ref), UTC, auf dem 5-Minuten-Raster
  ts            timestamptz NOT NULL CHECK (extract(epoch FROM ts) % 300 = 0),
  -- Summe Open Interest in Lots (qty_unit des Symbols, exakt; ein Wert mit mehr Nachkommastellen
  -- als qty_decimals wird beim Lesen abgelehnt, nie gerundet)
  oi            bigint      NOT NULL CHECK (oi >= 0),
  -- Wert des Open Interest in USDT, exakt wie geliefert (ohne abschließende Nullen)
  oi_val        numeric     NOT NULL CHECK (oi_val >= 0),
  -- Verhältnisse nur aus dem Archiv (REST-Zeilen: NULL). Zuordnung der Archivspalten (KONZEPT §13.12):
  --   top_acc_ratio ← count_toptrader_long_short_ratio  (Top-Trader, Konten:   topLongShortAccountRatio)
  --   top_pos_ratio ← sum_toptrader_long_short_ratio    (Top-Trader, Position: topLongShortPositionRatio)
  --   acc_ratio     ← count_long_short_ratio            (alle Konten:          globalLongShortAccountRatio)
  --   taker_ratio   ← sum_taker_long_short_vol_ratio    (Taker Kauf/Verkauf:   takerlongshortRatio.buySellRatio)
  -- numeric statt real: exakt wie geliefert (8 Nachkommastellen), Vergleich Archiv ↔ Bestand ohne Rundung
  top_acc_ratio numeric,
  top_pos_ratio numeric,
  acc_ratio     numeric,
  taker_ratio   numeric,
  src           smallint    NOT NULL CHECK (src IN (1, 2)),   -- 1 = Archiv (metrics), 2 = REST openInterestHist
  inserted_at   timestamptz NOT NULL DEFAULT now(),           -- zuletzt geschrieben (Einfügen oder Ersetzen)
  PRIMARY KEY (sym_id, ts)
);

-- Manifest bzw. Lückenprotokoll des Archivimports: je Symbol und UTC-Tag eine Zeile (letzter Import).
CREATE TABLE oi_day (
  sym_id           smallint    NOT NULL,
  day              date        NOT NULL,
  src              smallint    NOT NULL DEFAULT 1 CHECK (src IN (1, 2)),
  -- ok = Datei gelesen und geschrieben; missing = Archiv liefert 404 (Lücke, oi_5m unberührt);
  -- rejected = Datei verworfen (Kopf, Symbol, Raster, Skala …; oi_5m unberührt, Grund in note)
  status           text        NOT NULL CHECK (status IN ('ok', 'missing', 'rejected')),
  path             text        NOT NULL,   -- relativ zu raw/binance-vision/
  sha256           text,
  checksum_ok      boolean,
  rows             integer     NOT NULL DEFAULT 0 CHECK (rows >= 0),   -- eindeutige Slots im Tag
  dup_identical    integer     NOT NULL DEFAULT 0 CHECK (dup_identical >= 0),
  dup_conflict     integer     NOT NULL DEFAULT 0 CHECK (dup_conflict >= 0),
  -- Zeilen mit OI = 0 bzw. Wert = 0 („0E-16" im Archiv = fehlender Messwert, nicht übernommen)
  invalid_rows     integer     NOT NULL DEFAULT 0 CHECK (invalid_rows >= 0),
  missing_slots    integer     NOT NULL CHECK (missing_slots BETWEEN 0 AND 288),
  -- Zeitbezug der Datei (KONZEPT §13.12): 'at' = Stand bei create_time, 'shifted' = Stand bei
  -- create_time + 5 min (beim Import auf den Stand-Zeitpunkt verschoben)
  time_ref         text        CHECK (time_ref IN ('at', 'shifted')),
  first_ts         timestamptz,
  last_ts          timestamptz,
  -- REST-Zeilen (src 2) dieses Tags, deren oi/oi_val vom Archiv abwichen (ersetzt), bzw. die nur um die
  -- Verhältnisse ergänzt wurden
  rest_diff        integer     NOT NULL DEFAULT 0 CHECK (rest_diff >= 0),
  rest_filled      integer     NOT NULL DEFAULT 0 CHECK (rest_filled >= 0),
  note             text,
  importer_version text        NOT NULL,
  imported_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'ok' OR (sha256 IS NOT NULL AND checksum_ok AND time_ref IS NOT NULL)),
  PRIMARY KEY (sym_id, day)
);

-- Rolle of_oi (Dienst oi-recorder): liest symbol (Einheiten) und oi_day (Archivstand, Health), fügt
-- REST-Punkte in oi_5m ein (INSERT … ON CONFLICT DO NOTHING – nie überschreiben). Kein UPDATE/DELETE:
-- Ersetzen ist Sache des Archivimports (of_admin im ops-Profil). Kein Zugriff auf andere Tabellen,
-- kein DDL, kein Passwort im Repo (gesetzt von release.sh aus oi.env, wie of_book).
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'of_oi') THEN
    CREATE ROLE of_oi LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION
      CONNECTION LIMIT 2;
  END IF;
END
$$;
ALTER ROLE of_oi SET statement_timeout = '30s';
ALTER ROLE of_oi SET lock_timeout = '5s';
ALTER ROLE of_oi SET idle_in_transaction_session_timeout = '60s';
DO $$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO of_oi', current_database());
END
$$;
GRANT USAGE ON SCHEMA public TO of_oi;
REVOKE CREATE ON SCHEMA public FROM of_oi;
GRANT SELECT ON symbol TO of_oi;
GRANT SELECT, INSERT ON oi_5m TO of_oi;
GRANT SELECT ON oi_day TO of_oi;

-- API (Etappe B2b) liest beide Tabellen (Standardrechte aus 0009 decken das ab; ausdrücklich).
GRANT SELECT ON oi_5m, oi_day TO of_api;
