// Werkzeugzustand eines Panels (Etappe 3/4). Immer genau ein Werkzeug: nie zwei Modi, die gleichzeitig
// Klicks verbrauchen. 'none' und 'select' sind beide der Zeiger (Auswahl/Verschieben von Zeichnungen,
// Pannen des Charts); 'select' setzt die Werkzeugspalte, 'none' ist der Ausgangszustand (und das Ende
// des Bereichsprofils). 'range' = Bereichsprofil (Volumenprofil über einen per zwei Klicks gewählten
// Zeitraum; URL pf/pt), 'measure' = Messen (Preis/Zeit/Volumen von A nach B, flüchtig oder
// angeheftet), die übrigen zeichnen.

export type DrawTool = 'hline' | 'vline' | 'trend' | 'ray' | 'rect' | 'measure';
export type Tool = 'none' | 'select' | DrawTool | 'range';

export const DRAW_TOOLS: readonly DrawTool[] = [
  'hline',
  'vline',
  'trend',
  'ray',
  'rect',
  'measure',
];

/**
 * Werkzeuge, die in der TPO-Ansicht zeichnen (Etappe 5): nur, was dort exakt über den Preis darstellbar
 * ist – horizontale Linie, Rechteck als Preisband (Zeit = Tagesgrenzen) und die Preis-Messung.
 */
export const TPO_TOOLS: readonly Tool[] = ['none', 'select', 'hline', 'rect', 'measure'];

export function toolInTpo(t: Tool): boolean {
  return TPO_TOOLS.includes(t);
}

/** Grund, warum ein Werkzeug in der TPO-Ansicht aus ist (Tooltip) */
export const TPO_TOOL_OFF =
  'In der TPO-Ansicht nicht verfügbar: die Spalten haben keine lineare Zeitachse (Breite = TPO-Anzahl), Zeitpunkte wären nur angenähert. Im Chart zeichnen – die Zeichnung erscheint hier angenähert (gestrichelt).';

export function isDrawTool(t: Tool): t is DrawTool {
  return (DRAW_TOOLS as readonly string[]).includes(t);
}

/** Zeiger (kein Werkzeug, das Klicks verbraucht) */
export function isPointerTool(t: Tool): boolean {
  return t === 'none' || t === 'select';
}

/** Kurzname für Tooltip, Hinweis und Menü */
export const TOOL_NAMES: Record<Tool, string> = {
  none: 'Auswahl',
  select: 'Auswahl',
  hline: 'Horizontale Linie',
  vline: 'Vertikale Linie',
  trend: 'Trendlinie',
  ray: 'Strahl',
  rect: 'Rechteck',
  measure: 'Messen',
  range: 'Bereichsprofil',
};

/**
 * Klick auf ein Zeichenwerkzeug der Werkzeugspalte (detail = MouseEvent.detail): einfacher Klick wählt
 * bzw. wählt ab (zurück auf Auswahl); der zweite Klick eines Doppelklicks „behält" das Werkzeug immer –
 * auch wenn es schon aktiv war und der erste Klick es abgewählt hat.
 */
export function toolAfterPress(
  current: Tool,
  t: DrawTool,
  detail: number,
): { tool: Tool; keep: boolean } {
  if (detail >= 2) return { tool: t, keep: true };
  return { tool: current === t ? 'select' : t, keep: false };
}
