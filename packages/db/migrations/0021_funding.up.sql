-- Setup-Labor LAB-1 (KONZEPT-DAILY-BIAS §5.1, §7.3, §10): Funding-Sätze je Symbol und Abrechnung.
-- Quellen: Binance-Archiv futures/um/monthly/fundingRate (Importer `funding`, als of_admin) und
-- REST /fapi/v1/fundingRate (Dienst funding-recorder bzw. `book-recorder funding-sync --db`, Rolle of_oi).
--
-- Rein additiv: zwei neue, kleine Tabellen (≈ 1 100 Zeilen je Symbol und Jahr bei 8 h), keine
-- Hypertables, keine Änderung an bestehenden Tabellen. Einzige Berührung bestehender Objekte sind
-- GRANTs an die vorhandenen Rollen of_oi und of_api (wie 0020 höchstens 5 s auf Sperren warten).
SET LOCAL lock_timeout = '5s';

CREATE TABLE funding_rate (
  sym_id      smallint    NOT NULL,
  -- Abrechnungszeitpunkt: volle Stunde (UTC); die Quelle liefert ihn mit einigen ms Versatz (calc_time)
  ts          timestamptz NOT NULL CHECK (extract(epoch FROM ts) % 3600 = 0),
  -- gelieferter Zeitpunkt (Archiv calc_time, REST fundingTime), höchstens 1 min neben ts
  calc_time   timestamptz NOT NULL CHECK (abs(extract(epoch FROM calc_time - ts)) <= 60),
  -- Satz je Intervall (0.0001 = 0,01 %), exakt wie geliefert (Exponentenschreibweise aufgelöst)
  rate        numeric     NOT NULL CHECK (abs(rate) <= 0.05),
  -- Intervall in Stunden (Archivspalte; REST: Abstand zum Vorgänger)
  interval_h  smallint    NOT NULL CHECK (interval_h IN (1, 2, 4, 8)),
  -- Mark-Preis bei der Abrechnung, nur REST (Archiv: NULL)
  mark_price  numeric     CHECK (mark_price > 0),
  -- 1 = Archiv (monthly), 2 = REST fundingRate; of_oi darf die Spalte nicht setzen (immer 2)
  src         smallint    NOT NULL DEFAULT 2 CHECK (src IN (1, 2)),
  inserted_at timestamptz NOT NULL DEFAULT now(),           -- zuletzt geschrieben (Einfügen oder Ersetzen)
  PRIMARY KEY (sym_id, ts)
);

-- Manifest bzw. Lückenprotokoll des Archivimports: je Symbol und Monat eine Zeile (letzter Import).
CREATE TABLE funding_month (
  sym_id           smallint    NOT NULL,
  month            date        NOT NULL CHECK (extract(day FROM month) = 1),
  -- ok = Datei gelesen und geschrieben; missing = Archiv liefert 404 (funding_rate unberührt);
  -- rejected = Datei verworfen (Kopf, Zeit, Intervall, Satz, Duplikat …; Grund in note)
  status           text        NOT NULL CHECK (status IN ('ok', 'missing', 'rejected')),
  path             text        NOT NULL,   -- relativ zu raw/binance-vision/
  sha256           text,
  checksum_ok      boolean,
  rows             integer     NOT NULL DEFAULT 0 CHECK (rows >= 0),
  dup_identical    integer     NOT NULL DEFAULT 0 CHECK (dup_identical >= 0),
  exp_notation     integer     NOT NULL DEFAULT 0 CHECK (exp_notation >= 0),
  -- fehlende Abrechnungen innerhalb des Monats und an den Monatsrändern (nach dem Intervall)
  missing          integer     NOT NULL DEFAULT 0 CHECK (missing >= 0),
  first_ts         timestamptz,
  last_ts          timestamptz,
  -- REST-Zeilen (src 2) des Monats, deren Satz vom Archiv abwich (ersetzt) bzw. gleich war (übernommen)
  rest_diff        integer     NOT NULL DEFAULT 0 CHECK (rest_diff >= 0),
  rest_same        integer     NOT NULL DEFAULT 0 CHECK (rest_same >= 0),
  note             text,
  importer_version text        NOT NULL,
  imported_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'ok' OR (sha256 IS NOT NULL AND checksum_ok)),
  PRIMARY KEY (sym_id, month)
);

-- Rolle of_oi (Dienst funding-recorder, wie oi-recorder): liest symbol und funding_month, fügt
-- REST-Sätze ein (INSERT … ON CONFLICT DO NOTHING – nie überschreiben). Kein UPDATE/DELETE. INSERT nur
-- auf die Spalten außer src/inserted_at: ihre Zeilen sind damit immer src 2 (REST) und werden vom
-- Archivimport nie für Archivzeilen gehalten. Die Rolle, ihr Passwort und ihre Grenzen stammen aus 0020.
GRANT SELECT ON funding_rate TO of_oi;
GRANT INSERT (sym_id, ts, calc_time, rate, interval_h, mark_price) ON funding_rate TO of_oi;
GRANT SELECT ON funding_month TO of_oi;

-- API (spätere Etappen) liest beide Tabellen.
GRANT SELECT ON funding_rate, funding_month TO of_api;
