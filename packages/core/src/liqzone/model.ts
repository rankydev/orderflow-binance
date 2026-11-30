// Modell LZ1 der geschätzten Liquidationszonen (Etappe B2b, KONZEPT §13.13): Konstanten, Parameter und
// Formeln. Rein, ohne Node-APIs (läuft auch im Browser in einem Web Worker).
//
// Es ist eine SCHÄTZUNG aus öffentlich verfügbaren Daten (Open Interest im 5-Minuten-Raster und
// Minutenkerzen), keine Börsendaten über Positionen oder Hebel.

/** Kennung des Modells (Header der Eingabe-Antwort `modelHint`). */
export const LZ_MODEL = 'LZ1';

/**
 * Revision der Rechenlogik des Kerns. ERHÖHEN bei jeder Änderung, die bei gleicher Eingabe andere Zahlen
 * (auch nur in der letzten Stelle) oder einen anderen Zustandsaufbau ergibt: Prüfpunkte älterer
 * Revisionen lehnt LzEngine.restore() ab (der Client rechnet dann neu).
 */
export const LZ_CORE_REVISION = 1;

/** Hebelstufen, die immer gerechnet werden (Zustand je Stufe getrennt). */
export const LZ_LEVELS: readonly number[] = [5, 10, 20, 25, 50, 75, 100, 125];
/** Anzahl der Hebelstufen. */
export const LZ_NL = 8;
if (LZ_LEVELS.length !== LZ_NL) throw new Error('LZ_LEVELS');

/**
 * Standardgewichte je Stufe (Index wie LZ_LEVELS): 10×, 25×, 50×, 100× je 25 %. Das Ergebnis ist linear
 * in den Gewichten; angewandt werden sie erst beim Auslesen.
 */
export const LZ_DEFAULT_WEIGHTS: readonly number[] = [0, 0.25, 0, 0.25, 0.25, 0, 0.25, 0];

/** Modellraster: Zeilenhöhe in Referenz-Ticks (BTCUSDT 100 × 0,1 = 10 USDT, ETHUSDT 100 × 0,01 = 1 USDT). */
export const LZ_GRID_TICKS = 100;

/**
 * Maintenance-Margin-Rate der untersten Stufe je Symbol. Quelle: Binance USDⓈ-M Leverage-Brackets
 * (öffentlicher Endpunkt der Seite „Leverage & Margin", `bapi/futures/v1/friendly/future/common/brackets`,
 * abgerufen 2026-11-30, Stand der Tabelle `updateTime` 2025-08-19): BTCUSDT und ETHUSDT Stufe 1
 * (Notional 0 … 300 000 USDT, Hebel 101–150×) je 0,40 %. Für größere Positionen gelten höhere Raten
 * (0,5 %, 0,65 %, 1 % …); das Modell nimmt bewusst nur die unterste Stufe (Annahme: kleine Positionen).
 */
export const LZ_MMR: Readonly<Record<string, number>> = { BTCUSDT: 0.004, ETHUSDT: 0.004 };

/** Halbbreite des Dreieckskerns als Anteil des Abstands |LP − E|. */
export const LZ_KERNEL_FRACTION = 0.1;

/** OI-Lücke bis einschließlich dieser Spanne zwischen zwei bekannten Punkten: ΔOI wird verteilt. */
export const LZ_OI_INTERP_MAX_MS = 30 * 60_000;
/** Raster der OI-Punkte. */
export const LZ_OI_STEP_MS = 5 * 60_000;

/** Wählbarer Rückblick W (Tage, Alterskappe nach UTC-Entstehungstag). */
export const LZ_LOOKBACK_DAYS: readonly number[] = [7, 30, 90, 180];
export const LZ_DEFAULT_LOOKBACK_DAYS = 30;
/** Wählbare Halbwertszeit (Tage); 0 = aus. */
export const LZ_HALF_LIFE_DAYS: readonly number[] = [0, 1, 3, 7, 30];

export const LZ_MINUTE_MS = 60_000;
export const LZ_DAY_MS = 86_400_000;

/** Seite der Position: 0 = Long (Liquidation unter dem Einstieg), 1 = Short (darüber). */
export type LzSide = 0 | 1;

export interface LzParams {
  /** Zeilenhöhe des Modellrasters in price_unit (LZ_GRID_TICKS · tickRefUnits). */
  gridUnits: number;
  /** Maintenance-Margin-Rate (z. B. 0.004). */
  mmr: number;
  /** Rückblick W in Tagen (Alterskappe). */
  lookbackDays: number;
  /** Halbwertszeit in Tagen; 0 = aus. */
  halfLifeDays: number;
  /** true: kein Kern, die ganze Menge liegt in der Zeile des Liquidationspreises. */
  sharp: boolean;
  /**
   * Taker-Gewichtung der Seiten (0 … 1, nur zur Validierung, Standard 0): Anteil Long =
   * (1 − α)/2 + α · buyQ/(buyQ + sellQ) der Minute, Short der Rest; Summe bleibt 2 · ΔOI.
   */
  alpha: number;
}

export function defaultParams(sym: string, tickRefUnits: number): LzParams {
  const mmr = LZ_MMR[sym];
  if (mmr === undefined) throw new Error(`keine Maintenance-Margin-Rate für ${sym}`);
  return {
    gridUnits: LZ_GRID_TICKS * tickRefUnits,
    mmr,
    lookbackDays: LZ_DEFAULT_LOOKBACK_DAYS,
    halfLifeDays: 0,
    sharp: false,
    alpha: 0,
  };
}

export function checkParams(p: LzParams): void {
  if (!Number.isSafeInteger(p.gridUnits) || p.gridUnits <= 0) throw new Error('gridUnits ungültig');
  if (!(p.mmr >= 0 && p.mmr < 0.05)) throw new Error('mmr ungültig');
  if (!Number.isSafeInteger(p.lookbackDays) || p.lookbackDays < 1 || p.lookbackDays > 3660)
    throw new Error('lookbackDays ungültig');
  if (!(p.halfLifeDays >= 0) || !Number.isFinite(p.halfLifeDays))
    throw new Error('halfLifeDays ungültig');
  if (!(p.alpha >= 0 && p.alpha <= 1)) throw new Error('alpha ungültig');
}

/**
 * Faktor LP/E: Long `(1 − 1/L)/(1 − mmr)`, Short `(1 + 1/L)/(1 + mmr)` (isolierte Marge, ohne Gebühren
 * und Finanzierung, unterste Maintenance-Stufe ohne Maintenance-Betrag).
 */
export function liqFactor(side: LzSide, L: number, mmr: number): number {
  return side === 0 ? (1 - 1 / L) / (1 - mmr) : (1 + 1 / L) / (1 + mmr);
}

/** Liquidationspreis bei Einstieg E (gleiche Einheit wie E). */
export function liqPrice(side: LzSide, entry: number, L: number, mmr: number): number {
  return entry * liqFactor(side, L, mmr);
}

/** Zeile des Modellrasters für einen Preis (price_unit). */
export function rowOf(px: number, gridUnits: number): number {
  return Math.floor(px / gridUnits);
}

/** Halbbreite des Kerns in Zeilen für Einstieg E und Liquidationspreis LP (0 bei „scharf"). */
export function kernelHalfRows(
  entry: number,
  lp: number,
  gridUnits: number,
  sharp: boolean,
): number {
  return sharp ? 0 : Math.round((LZ_KERNEL_FRACTION * Math.abs(lp - entry)) / gridUnits);
}

/** Art eines OI-Fensters zwischen zwei bekannten Punkten (Abstand in ms). */
export type LzWindowKind = 'normal' | 'interp' | 'gap';

export function oiWindowKind(dtMs: number): LzWindowKind {
  if (dtMs <= LZ_OI_STEP_MS) return 'normal';
  return dtMs <= LZ_OI_INTERP_MAX_MS ? 'interp' : 'gap';
}
