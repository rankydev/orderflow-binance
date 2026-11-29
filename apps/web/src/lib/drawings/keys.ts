// Tastatur der Zeichenwerkzeuge (Etappe 3): reine Zuordnung, getestet in test/drawings-interaction.test.ts.
// Gleiche Fokusregel wie die Chart-Kürzel (chart-keys.ts): nie beim Tippen in Feldern/Auswahllisten,
// nie in offenen Menüs, nur mit Fokus im Chart (oder ohne Fokus). Werkzeuge über einzelne Buchstaben
// ohne Modifikator (H, V, T, Umschalt+T, R, M – wie in Charting-Werkzeugen üblich; nach e.key, also nach
// Tastaturbelegung). Die Chart-Kürzel belegen keine Buchstaben; Alt-Kombinationen bleiben frei (unter
// Windows öffnen z. B. Alt+H/Alt+D Menü bzw. Adressleiste des Browsers).
import type { KeyInput } from '../chart-keys.ts';
import type { DrawTool } from '../tools.ts';

export type DrawKeyAction =
  | { kind: 'undo' }
  | { kind: 'redo' }
  | { kind: 'delete' }
  | { kind: 'tool'; tool: DrawTool }
  | { kind: 'magnet' };

export interface DrawKeyInput extends KeyInput {
  /** KeyboardEvent.code (Tastenlage, unabhängig von Belegung/Wahltaste) */
  code: string;
}

/** Buchstabe (ohne Modifikator) → Werkzeug; Umschalt+T = Strahl, die Variante der Trendlinie */
const TOOL_KEYS: Record<string, DrawTool> = {
  h: 'hline',
  v: 'vline',
  t: 'trend',
  T: 'ray',
  r: 'rect',
};

export function drawKeyAction(e: DrawKeyInput): DrawKeyAction | null {
  if (e.editable || /^(INPUT|SELECT|TEXTAREA)$/.test(e.targetTag) || e.inMenu) return null;
  if (!e.chartFocus) return null;
  const mod = e.ctrlKey || e.metaKey;
  if (mod && !e.altKey) {
    if (e.code === 'KeyZ') return e.shiftKey ? { kind: 'redo' } : { kind: 'undo' };
    // Strg+Y (Windows-Gewohnheit) als Redo; Cmd+Y bleibt dem Browser (Verlauf)
    if (e.code === 'KeyY' && e.ctrlKey && !e.metaKey && !e.shiftKey) return { kind: 'redo' };
    return null;
  }
  if (mod || e.altKey) return null;
  if (e.key === 'Delete' || e.key === 'Backspace') return e.shiftKey ? null : { kind: 'delete' };
  const t = TOOL_KEYS[e.key];
  // Umschalt nur für T (Strahl); sonst kleine Buchstaben ohne Umschalt
  if (t && (e.key === 'T' ? e.shiftKey : !e.shiftKey)) return { kind: 'tool', tool: t };
  if (e.key === 'm' && !e.shiftKey) return { kind: 'magnet' };
  return null;
}

/** Einträge für die Tastenkürzel-Übersicht („⋯") */
export const DRAW_KEYS: [string, string][] = [
  ['H · V', 'horizontale · vertikale Linie'],
  ['T · Umschalt+T', 'Trendlinie · Strahl'],
  ['R', 'Rechteck'],
  ['M', 'Magnet an/aus (Strg/Cmd/Alt halten: kurz aus)'],
  ['Umschalt beim Zeichnen', 'Linie 0/45/90°, Rechteck als Quadrat'],
  ['Entf / Rücktaste', 'ausgewählte Zeichnung löschen'],
  ['Strg/Cmd+Z · +Umschalt', 'rückgängig · wiederholen'],
];
