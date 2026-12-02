// Gemeinsame Typen der Auslöser (KONZEPT-DAILY-BIAS §2.4). Alle Preise im „Short-Rahmen" (engine.ts): für
// Long werden Preise gespiegelt (x → −x, Hoch ↔ Tief), so dass jede Regel nur einmal (für Short)
// geschrieben ist und Long ihre exakte Spiegelung ist.

/** Kerzen im Short-Rahmen (NaN = Minute fehlt); Index = Minute der Sitzung. */
export interface FramedCandles {
  readonly o: Float64Array;
  readonly h: Float64Array;
  readonly l: Float64Array;
  readonly c: Float64Array;
}

export interface TriggerContext {
  readonly k: FramedCandles;
  /** L* im Short-Rahmen */
  readonly lStar: number;
  readonly tick: number;
}

/** Einstieg eines Auslösers: Minute, Preis (Short-Rahmen), Ausführungsart (für die Kosten). */
export interface TriggerEntry {
  readonly m: number;
  readonly px: number;
  readonly exec: 'limit' | 'market';
}

/**
 * Auslöser als Schrittfunktion: wird ab der Berührungsminute für jede verfügbare Minute m aufgerufen
 * (nur Kerzen ≤ m) und liefert den Einstieg, sobald er feststeht. Die Engine prüft danach den Zonenbruch.
 */
export type TriggerStep = (ctx: TriggerContext, m: number) => TriggerEntry | null;
