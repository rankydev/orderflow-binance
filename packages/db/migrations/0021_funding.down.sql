-- Rücknahme von 0021: Funding-Tabellen (Daten gehen verloren; Archiv und REST sind vollständig neu
-- importierbar). Die Rechte von of_oi/of_api auf diese Tabellen verschwinden mit ihnen.
SET LOCAL lock_timeout = '5s';
DROP TABLE IF EXISTS funding_rate, funding_month;
