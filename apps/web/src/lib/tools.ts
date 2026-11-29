// Werkzeugzustand eines Panels (Etappe 3). Immer genau ein Werkzeug: nie zwei Modi, die gleichzeitig
// Klicks verbrauchen. 'none' und 'select' sind beide der Zeiger (Auswahl/Verschieben von Zeichnungen,
// Pannen des Charts); 'select' setzt die Werkzeugspalte, 'none' ist der Ausgangszustand (und das Ende
// von „Bereich messen"). 'range' = Bereich messen (zwei Klicks), die übrigen zeichnen.
// Später (Etappe 4) kommt das Messwerkzeug als weiteres Werkzeug hinzu.

export type DrawTool = 'hline' | 'vline' | 'trend' | 'ray' | 'rect';
export type Tool = 'none' | 'select' | DrawTool | 'range';

export const DRAW_TOOLS: readonly DrawTool[] = ['hline', 'vline', 'trend', 'ray', 'rect'];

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
  range: 'Bereich messen',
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
