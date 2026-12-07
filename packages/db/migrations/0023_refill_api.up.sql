-- Refill R3 (docs/REFILL-API.md): Leserechte der API-Rolle für die Chart-Ebene „Refill" ausdrücklich festlegen.
--
-- 0022 hatte of_api schon SELECT auf alle fünf refill_*-Tabellen gegeben. Die Ebene liest davon nur
-- refill_episode (Kandidaten), refill_hour (Zeilen je Stunde für die Grenze), refill_gap und refill_status
-- (Abdeckung, Version). Diese vier hier noch einmal (idempotent – macht die Abhängigkeit der API sichtbar und
-- stellt sie auch auf einem Stand her, auf dem sie verloren ging). refill_probe (Stichprobe der
-- Nicht-Ereignisse, nur für die Auswertung R2) braucht die API nicht: wie 0012 entzogen, bis eine Etappe sie
-- bewusst freigibt. Keine Daten-, Schema- oder Indexänderung; GRANT/REVOKE warten höchstens 5 s auf Sperren.
SET LOCAL lock_timeout = '5s';

GRANT SELECT ON refill_episode, refill_hour, refill_gap, refill_status TO of_api;
REVOKE SELECT ON refill_probe FROM of_api;
