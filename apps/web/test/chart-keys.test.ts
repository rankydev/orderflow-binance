// UX Etappe 1 (UX-Review P3-3): Tastaturbedienung des Charts ohne Konflikt mit Eingabefeldern.
import { describe, expect, it } from 'vitest';
import {
  chartKeyAction,
  KEY_MAX_BAR_SPACING,
  KEY_MIN_BAR_SPACING,
  panStepBars,
  panTarget,
  zoomedBarSpacing,
  type KeyInput,
} from '../src/lib/chart-keys.ts';

const k = (key: string, o: Partial<KeyInput> = {}): KeyInput => ({
  key,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  targetTag: 'BODY',
  editable: false,
  inMenu: false,
  chartFocus: true,
  ...o,
});

describe('Chart-Tastatur: Zuordnung', () => {
  it('Pfeile verschieben, Umschalt weiter; +/−/↑/↓ zoomen; Pos1/Ende', () => {
    expect(chartKeyAction(k('ArrowLeft'))).toEqual({ kind: 'pan', dir: -1, big: false });
    expect(chartKeyAction(k('ArrowRight', { shiftKey: true }))).toEqual({
      kind: 'pan',
      dir: 1,
      big: true,
    });
    for (const key of ['+', '=', 'ArrowUp'])
      expect(chartKeyAction(k(key))).toEqual({ kind: 'zoom', dir: 1 });
    for (const key of ['-', '_', 'ArrowDown'])
      expect(chartKeyAction(k(key))).toEqual({ kind: 'zoom', dir: -1 });
    expect(chartKeyAction(k('Home'))).toEqual({ kind: 'start' });
    expect(chartKeyAction(k('End'))).toEqual({ kind: 'end' });
    expect(chartKeyAction(k('a'))).toBeNull();
    expect(chartKeyAction(k('Escape'))).toBeNull(); // Esc behandelt die App (Menüs, Auswahl)
  });
  it('nie in Feldern, Auswahllisten, bearbeitbaren Elementen oder offenen Menüs', () => {
    for (const targetTag of ['INPUT', 'SELECT', 'TEXTAREA'])
      expect(chartKeyAction(k('ArrowLeft', { targetTag }))).toBeNull();
    expect(chartKeyAction(k('+', { editable: true }))).toBeNull();
    expect(chartKeyAction(k('End', { inMenu: true }))).toBeNull();
    // fokussierter Knopf der Werkzeugleiste: Tasten gehören ihm, nicht dem Chart
    expect(chartKeyAction(k('ArrowLeft', { targetTag: 'BUTTON', chartFocus: false }))).toBeNull();
    expect(chartKeyAction(k('End', { targetTag: 'BUTTON', chartFocus: false }))).toBeNull();
    // Fokus im Chart bzw. auf body
    expect(chartKeyAction(k('ArrowLeft', { targetTag: 'DIV' }))).not.toBeNull();
  });
  it('Browser-/System-Kürzel bleiben (Strg/Cmd/Alt, z. B. Cmd+Plus = Seitenzoom)', () => {
    expect(chartKeyAction(k('+', { metaKey: true }))).toBeNull();
    expect(chartKeyAction(k('-', { ctrlKey: true }))).toBeNull();
    expect(chartKeyAction(k('ArrowLeft', { altKey: true }))).toBeNull();
  });
});

describe('Chart-Tastatur: Schritte', () => {
  it('Verschieben: 10 % bzw. 50 % des Sichtbaren, mindestens 1 Bar', () => {
    expect(panStepBars(200, false)).toBe(20);
    expect(panStepBars(200, true)).toBe(100);
    expect(panStepBars(3, false)).toBe(1);
  });
  it('Zoom: Faktor 1,25, begrenzt', () => {
    expect(zoomedBarSpacing(40, 1)).toBe(50);
    expect(zoomedBarSpacing(50, -1)).toBe(40);
    expect(zoomedBarSpacing(KEY_MAX_BAR_SPACING, 1)).toBe(KEY_MAX_BAR_SPACING);
    expect(zoomedBarSpacing(KEY_MIN_BAR_SPACING, -1)).toBe(KEY_MIN_BAR_SPACING);
  });
});

describe('Chart-Tastatur: Anschlag am Live-Rand', () => {
  it('nach rechts höchstens bis der letzte Bar am rechten Rand steht', () => {
    // rightOffset 5: Live-Rand sichtbar bei scrollPosition 5
    expect(panTarget(-30, 1, 20, 5, true)).toBe(-10);
    expect(panTarget(-10, 1, 20, 5, true)).toBe(5); // Anschlag
    expect(panTarget(5, 1, 20, 5, true)).toBe(5); // am Rand: keine leere Zukunft
    expect(panTarget(12, 1, 20, 5, true)).toBe(12); // schon weiter (Maus): nicht zurückspringen
  });
  it('nach links immer; Fenster in der Historie: nach rechts frei (Fenster lädt nach)', () => {
    expect(panTarget(5, -1, 20, 5, true)).toBe(-15);
    expect(panTarget(5, 1, 20, 5, false)).toBe(25);
  });
});
