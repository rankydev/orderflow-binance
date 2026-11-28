// Tastatur der Zeichenwerkzeuge (Etappe 3): reine Zuordnung, getestet in test/drawings-keys.test.ts.
// Gleiche Fokusregel wie die Chart-Kürzel (chart-keys.ts): nie beim Tippen in Feldern/Auswahllisten,
// nie in offenen Menüs, nur mit Fokus im Chart (oder ohne Fokus). Werkzeuge über Alt + Buchstabe nach
// e.code (auf macOS liefert Wahl+Buchstabe in e.key Sonderzeichen); Alt+D/F/E (Adressleiste/Menüs der
// Browser unter Windows) sind bewusst nicht belegt.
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

/** Alt + Taste → Werkzeug (Umschalt+Alt+T = Strahl, die Variante der Trendlinie) */
const TOOL_KEYS: Record<string, DrawTool> = {
  KeyH: 'hline',
  KeyV: 'vline',
  KeyT: 'trend',
  KeyR: 'rect',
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
  if (e.altKey && !mod) {
    if (e.code === 'KeyT' && e.shiftKey) return { kind: 'tool', tool: 'ray' };
    if (e.shiftKey) return null;
    const t = TOOL_KEYS[e.code];
    if (t) return { kind: 'tool', tool: t };
    if (e.code === 'KeyM') return { kind: 'magnet' };
    return null;
  }
  if (!mod && !e.altKey && !e.shiftKey && (e.key === 'Delete' || e.key === 'Backspace'))
    return { kind: 'delete' };
  return null;
}

/** Einträge für die Tastenkürzel-Übersicht („⋯") */
export const DRAW_KEYS: [string, string][] = [
  ['Alt+H · Alt+V', 'horizontale · vertikale Linie'],
  ['Alt+T · Umschalt+Alt+T', 'Trendlinie · Strahl'],
  ['Alt+R', 'Rechteck'],
  ['Alt+M', 'Magnet an/aus (Strg/Cmd halten: kurz aus)'],
  ['Umschalt beim Zeichnen', 'Linie 0/45/90°, Rechteck als Quadrat'],
  ['Entf / Rücktaste', 'ausgewählte Zeichnung löschen'],
  ['Strg/Cmd+Z · +Umschalt', 'rückgängig · wiederholen'],
];
