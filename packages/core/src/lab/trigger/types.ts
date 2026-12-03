// Gemeinsame Typen der Auslöser (KONZEPT-DAILY-BIAS §2.4). Alle Preise im „Short-Rahmen" (engine.ts): für
// Long werden Preise gespiegelt (x → −x, Hoch ↔ Tief) und Deltas negiert, so dass jede Regel nur einmal (für Short)
// geschrieben ist und Long ihre exakte Spiegelung ist.

/** Kerzen im Short-Rahmen (NaN = Minute fehlt bzw. ohne Trades); Index = Minute der Sitzung. */
export interface FramedCandles {
  readonly o: Float64Array;
  readonly h: Float64Array;
  readonly l: Float64Array;
  readonly c: Float64Array;
  /** Delta der Minute aus der Kline (Taker-Kauf − Verkauf), im Rahmen (Long: negiert) */
  readonly delta: Float64Array;
  /** Hoch der Minute aus den aggTrades im Rahmen (Short: aggH, Long: −aggL); NaN ohne Trades */
  readonly aggH: Float64Array;
  /** Delta seit dem Hoch der Minute im Rahmen (Short: dFromHigh, Long: −dFromLow); NaN ohne Trades */
  readonly dFromHigh: Float64Array;
  /** Delta der Minute aus den aggTrades im Rahmen (Kauf − Verkauf, Long: negiert); NaN ohne Trades */
  readonly aggDelta: Float64Array;
}

export interface TriggerContext {
  readonly k: FramedCandles;
  /** L* im Short-Rahmen */
  readonly lStar: number;
  /** nahe Bandkante im Short-Rahmen */
  readonly near: number;
  readonly tick: number;
  /** Minute der Berührung */
  readonly touchMin: number;
  /** Fenster (min) und Quantil des Kerzen-Auslösers */
  readonly windowMin: number;
  /** |Delta|-Schwelle der 5-min-Kerzen (Quantil der letzten 30 Sitzungen); null = nicht bestimmbar */
  readonly absDeltaMin: number | null;
}

/**
 * Einstieg eines Auslösers.
 *   limit   Füllung in der Minute `m` selbst zum Preis `px` (touch)
 *   market  entschieden mit dem Schluss der Minute `m − 1`; Füllung zur Eröffnung der Minute `m` (Preis = deren
 *           Eröffnung, die Engine liest ihn erst, wenn Minute m da ist). `candleHigh` = Hoch der Bestätigungskerze
 *           im Rahmen (für trigger_extreme)
 */
export type TriggerEntry =
  | { readonly m: number; readonly px: number; readonly exec: 'limit' }
  | { readonly m: number; readonly exec: 'market'; readonly candleHigh: number };

/**
 * Auslöser als Schrittfunktion: wird ab der Berührungsminute für jede verfügbare Minute m aufgerufen (nur Kerzen
 * ≤ m) und liefert den Einstieg, sobald er feststeht; `'expired'`, wenn er in dieser Sitzung nicht mehr greifen kann
 * (Fenster abgelaufen). `fillsInMinute`: der Einstieg fällt in die geprüfte Minute selbst (touch) – dann prüft die
 * Engine den Zonenbruch nach dem Auslöser; sonst (Kerzen-Auslöser, Entscheidung mit dem Kerzenschluss) davor.
 */
export interface TriggerStep {
  (ctx: TriggerContext, m: number): TriggerEntry | 'expired' | null;
  readonly fillsInMinute: boolean;
}
