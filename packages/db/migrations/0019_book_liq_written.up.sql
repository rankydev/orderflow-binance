-- Etappe B (KONZEPT §13.11): Wasserstand der Liquidationen je Symbol. Der Book-Recorder setzt ihn in
-- jeder erfolgreichen Schreibtransaktion (auch ohne neue Liquidationen) auf „Zeitpunkt der Entnahme aus
-- der Warteschlange − Empfangsreserve": jede bis dahin empfangene Liquidation ist festgeschrieben, jede
-- später verworfene steht als Lücke (book_gap, Strom liq) in derselben oder einer späteren Transaktion.
-- Bei Fehler/Backoff bleibt er stehen. Die API liest Liquidationen nur bis min(jetzt − 3 s, liq_written)
-- (Naht zum Live-Strom) und bestimmt damit `final`. Rechte: Tabellenrechte aus 0018 gelten für die neue
-- Spalte (of_book SELECT/INSERT/UPDATE, of_api SELECT).
-- kurze Sperre (ALTER TABLE braucht ACCESS EXCLUSIVE auf book_status; der Book-Recorder schreibt dort
-- alle 1–10 s): lieber abbrechen und wiederholen als Leser/Schreiber warten lassen, wie 0017/0018
SET LOCAL lock_timeout = '5s';
ALTER TABLE book_status ADD COLUMN liq_written timestamptz;
COMMENT ON COLUMN book_status.liq_written IS
  'Liquidationen bis hierhin vollständig festgeschrieben (Wasserstand des Book-Recorders, Etappe B)';
