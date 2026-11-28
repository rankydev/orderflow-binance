// Ansichtssprung beim Ende-zu-Ende-Test: Nutzer in der Historie, /symbols-Auffrischung mit geänderter
// Kachelkonfiguration (applyNewSymbols → setSeries → Neuaufbau) → Ansicht am rechten Rand.
// Ursache: `initialView` (Startansicht, folgt dem rechten Rand per scrollToRealTime) setzten nur
// Zeiger-/Radgesten zurück; wurde der Ausschnitt ohne Geste verschoben, stand er noch auf true, und
// jeder Neuaufbau sprang an den Rand. Nachgestellt in headless Chromium (Ausschnitt per
// scrollToPosition verschoben, dann applyNewSymbols: Mitte 13:45 → 23:47; mit stillInitialView bleibt
// 13:46). Hier die Regel als Regressionstest.
import { describe, expect, it } from 'vitest';
import { stillInitialView } from '../src/lib/controller.ts';

describe('stillInitialView: Auffrischungen verschieben eine Ansicht in der Historie nie', () => {
  const n = 2400;
  it('am rechten Rand (letzter Bar sichtbar, rightOffset 2) bleibt die Startansicht', () => {
    expect(stillInitialView(true, { from: 2373.5, to: 2401.5 }, n)).toBe(true);
    expect(stillInitialView(true, { from: 2371, to: n - 1 }, n)).toBe(true);
  });
  it('in der Historie (letzter Bar nicht sichtbar) endet sie – kein scrollToRealTime beim Neuaufbau', () => {
    expect(stillInitialView(true, { from: 771, to: 799 }, n)).toBe(false);
    expect(stillInitialView(true, { from: 2370, to: n - 1.5 }, n)).toBe(false);
  });
  it('nie zurück auf true; ohne Bereich oder Bars (Serie lädt) unverändert', () => {
    expect(stillInitialView(false, { from: 2373.5, to: 2401.5 }, n)).toBe(false);
    expect(stillInitialView(true, null, n)).toBe(true);
    expect(stillInitialView(true, { from: 0, to: 10 }, 0)).toBe(true);
    expect(stillInitialView(false, null, 0)).toBe(false);
  });
});
