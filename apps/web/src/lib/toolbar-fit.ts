// Einklappen der Werkzeugleiste (Etappe 2): reine, getestete Logik. Jede Zeile hat Stufen 0…max
// (0 = alles ausgeklappt); die Leiste misst nach jedem Layout, ob die Zeile überläuft, und geht dann eine
// Stufe höher. Zurück geht es erst, wenn die Breite die Breite des damaligen Überlaufs um FIT_HYST_PX
// übersteigt (Hysterese: kein Hin- und Herspringen). Feste Mindeststufen je Breite setzen die Vorgaben
// der Skizze um (unter ~1100 px EBENEN, unter ~700 px DARSTELLUNG eingeklappt).

/** Abstand (CSS-px) über der Überlaufbreite, ab dem eine Stufe wieder ausgeklappt wird. */
export const FIT_HYST_PX = 24;

export interface FitState {
  level: number;
  /** upAt[l] = Panelbreite, bei der Stufe l übergelaufen ist (dann Stufe l + 1) */
  upAt: readonly (number | undefined)[];
}

export const FIT_START: FitState = { level: 0, upAt: [] };

/**
 * Nächster Zustand nach einer Messung bei Breite `width`. `overflow` = die Zeile läuft in der aktuellen
 * Stufe über. Höchstens eine Stufe je Schritt (danach wird neu gemessen).
 */
export function fitStep(
  s: FitState,
  width: number,
  overflow: boolean,
  minLevel: number,
  maxLevel: number,
): FitState {
  const upAt = [...s.upAt];
  const lo = Math.min(minLevel, maxLevel);
  if (s.level < lo) return { level: lo, upAt };
  if (overflow) {
    if (s.level >= maxLevel) return s;
    upAt[s.level] = width;
    return { level: s.level + 1, upAt };
  }
  if (s.level > lo) {
    const w = upAt[s.level - 1];
    if (w === undefined || width >= w + FIT_HYST_PX) return { level: s.level - 1, upAt };
  }
  return s;
}

/**
 * Stufen der Zeile 2 in der Chart-Ansicht: 0 alles; 1 EBENEN als Menü; 2 auch DARSTELLUNG als Menü (mit
 * Zeile und Marken); 3 Werkzeug nur als Symbol; 4 ohne Gruppentitel.
 */
export const ROW2_CHART_MAX = 4;
/** Stufen der Zeile 2 in der TPO-Ansicht: 0 alles; 1 ohne Gruppentitel; 2 Split/Volumen ins TPO-Menü. */
export const ROW2_TPO_MAX = 2;
/**
 * Stufen der Zeile 1: 0 alles; 1 Zeitrahmen als Auswahlliste; 2 Zeitzone ins „⋯"-Menü; 3 Legende („?")
 * ins „⋯"-Menü; 4 ohne Live-Preis im Kopf (er steht weiter in der Fußzeile).
 */
export const ROW1_MAX = 4;

/** Mindeststufe der Zeile 2 (Chart) nach der Skizze: unter 1100 px EBENEN, unter 700 px DARSTELLUNG. */
export function row2ChartMinLevel(width: number): number {
  return width < 700 ? 2 : width < 1100 ? 1 : 0;
}

/** Zeile 1: unter 700 px Zeitrahmen sicher als Auswahlliste. */
export function row1MinLevel(width: number): number {
  return width < 700 ? 1 : 0;
}
