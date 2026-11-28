// Tastaturbedienung des Charts (UX-Review P3-3): reine Zuordnung Taste → Aktion, getestet in
// test/chart-keys.test.ts. Nie beim Tippen in Feldern/Auswahllisten, nie mit Strg/Cmd/Alt (Browser-
// und System-Kürzel bleiben), nur in der Chart-Ansicht.

export type ChartKeyAction =
  | { kind: 'pan'; dir: -1 | 1; big: boolean }
  | { kind: 'zoom'; dir: -1 | 1 }
  | { kind: 'start' }
  | { kind: 'end' };

export interface KeyInput {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  /** tagName des Ziels (INPUT, SELECT, …) */
  targetTag: string;
  /** Ziel ist bearbeitbar (contenteditable) */
  editable: boolean;
  /** Ziel liegt in einem offenen Aufklappfeld (Popover mit data-popover) */
  inMenu: boolean;
  /**
   * Fokus im Chart oder auf body (nichts fokussiert). Sonst (z. B. ein Knopf der Werkzeugleiste ist
   * fokussiert) gehören die Tasten dem fokussierten Element.
   */
  chartFocus: boolean;
}

/** Aktion zur Taste oder null (Taste gehört dem Browser bzw. dem Feld). */
export function chartKeyAction(e: KeyInput): ChartKeyAction | null {
  if (e.ctrlKey || e.metaKey || e.altKey) return null;
  if (e.editable || /^(INPUT|SELECT|TEXTAREA)$/.test(e.targetTag) || e.inMenu) return null;
  if (!e.chartFocus) return null;
  switch (e.key) {
    case 'ArrowLeft':
      return { kind: 'pan', dir: -1, big: e.shiftKey };
    case 'ArrowRight':
      return { kind: 'pan', dir: 1, big: e.shiftKey };
    case '+':
    case '=':
    case 'ArrowUp':
      return { kind: 'zoom', dir: 1 };
    case '-':
    case '_':
    case 'ArrowDown':
      return { kind: 'zoom', dir: -1 };
    case 'Home':
      return { kind: 'start' };
    case 'End':
      return { kind: 'end' };
  }
  return null;
}

/** Schritt beim Verschieben in Bars: 10 % des sichtbaren Bereichs (Umschalt: 50 %), mindestens 1. */
export function panStepBars(visibleBars: number, big: boolean): number {
  return Math.max(1, Math.round(visibleBars * (big ? 0.5 : 0.1)));
}

/**
 * Neue Scroll-Position (lightweight-charts scrollPosition: Abstand des letzten Bars zum rechten Rand in
 * Bars) nach einem Schritt. Nach rechts mit Anschlag: liegt das Datenende im Fenster (windowHasEnd),
 * höchstens bis der letzte Bar am rechten Rand (rightOffset) steht – nie in leere Zukunft; ein schon
 * weiter rechts stehender Ausschnitt bleibt stehen. Sonst (Fenster in der Historie) frei, das Fenster
 * wird danach nachgeladen.
 */
export function panTarget(
  pos: number,
  dir: -1 | 1,
  step: number,
  rightOffset: number,
  windowHasEnd: boolean,
): number {
  if (dir < 0) return pos - step;
  if (!windowHasEnd) return pos + step;
  return pos >= rightOffset ? pos : Math.min(pos + step, rightOffset);
}

/** Zoomfaktor je Tastendruck und Grenzen des Bar-Abstands (CSS-px). */
export const KEY_ZOOM_FACTOR = 1.25;
export const KEY_MIN_BAR_SPACING = 0.5;
export const KEY_MAX_BAR_SPACING = 300;

/** Neuer Bar-Abstand nach einem Zoomschritt (dir 1 = hinein), begrenzt. */
export function zoomedBarSpacing(bs: number, dir: -1 | 1): number {
  const v = dir > 0 ? bs * KEY_ZOOM_FACTOR : bs / KEY_ZOOM_FACTOR;
  return Math.min(KEY_MAX_BAR_SPACING, Math.max(KEY_MIN_BAR_SPACING, v));
}
