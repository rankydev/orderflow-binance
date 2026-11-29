// Datensatzstrom des Orderbuch-Recorders (KONZEPT §13). Ein Strom je Symbol, geordnet nach der
// Update-ID u der Binance-Diff-Nachrichten; aus ihm entstehen book_diff (gespeichert), book_1m
// (im Prozess berechnet) und die Rekonstruktion (CLI). Rein, ohne I/O.
//
// Gespeichert wird nur das Fenster ±W um den Mittelpreis („gefenstertes Buch"). Je Nachricht:
//   1. diffs   – geänderte Stufen innerhalb des Fensters VOR einer Fensterbewegung (absolute Menge,
//                0 = Stufe gelöscht); das sind echte Änderungen (Zu-/Abnahmen).
//   2. window  – neues Fenster [lo, hi] (optional): Stufen außerhalb fallen aus dem gefensterten Buch
//                (keine Abnahme).
//   3. entries – Stufen, die ins Fenster eintreten, mit ihrer aktuellen Menge (keine Zunahme); ebenso
//                Stufen, die eine Selbstprüfung aus dem REST-Schnappschuss ergänzt (aux = true:
//                Hilfsdatensatz ohne eigene Binance-Nachricht, u = pu = letzte angewandte u).
// Wer den Zustand bei Update-ID u kennt (Schnappschuss) und alle Datensätze danach anwendet, erhält
// exakt das gefensterte Buch zu jedem späteren Zeitpunkt.

export const BID = 1;
export const ASK = 2;
export type Side = 1 | 2;

export interface Level {
  side: Side;
  /** Preis in price_unit. */
  px: number;
  /** Menge in Lots (qty_unit); 0 = Stufe gelöscht. */
  q: number;
}

/** Fenster in price_unit, beide Grenzen einschließlich. */
export interface BookWindow {
  lo: number;
  hi: number;
}

/**
 * Vollständig bekannter Bereich des lokalen Buchs: Gebote mit Preis ≥ bidLo und Angebote mit
 * Preis ≤ askHi sind lückenlos bekannt (aus REST-Schnappschüssen plus allen Diffs seither). Außerhalb
 * kennt das Buch nur Stufen, die sich seit der Synchronisation geändert haben (Binance liefert per
 * REST höchstens 1 000 Stufen je Seite, gemessen ≈ ±0,24 % bei BTC, ±0,7 % bei ETH).
 */
export interface Coverage {
  bidLo: number;
  askHi: number;
}

export interface BookMsg {
  /** Zeit der Matching-Engine (ms), Feld T der Diff-Nachricht. */
  T: number;
  u: number;
  pu: number;
  diffs: Level[];
  window: BookWindow | null;
  entries: Level[];
  /** Hilfsdatensatz (Ergänzung aus der Selbstprüfung), keine Binance-Nachricht. */
  aux: boolean;
}

/** Gefenstertes Buch nach Anwendung der Nachricht u (book_snap). */
export interface BookSnapshot {
  T: number;
  u: number;
  window: BookWindow;
  coverage: Coverage;
  levels: Level[];
}

/** Nicht synchron bzw. unbekannte Grenze: Gebote „ab +∞", Angebote „bis 0" vollständig. */
export const NO_COVERAGE: Coverage = { bidLo: Number.MAX_SAFE_INTEGER, askHi: 0 };

export function inWindow(w: BookWindow, px: number): boolean {
  return px >= w.lo && px <= w.hi;
}

export class BookRecordError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BookRecordError';
  }
}
