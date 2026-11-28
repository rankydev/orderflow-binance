// Ansichtssprung beim Ende-zu-Ende-Test: Nutzer in der Historie, /symbols-Auffrischung mit geänderter
// Kachelkonfiguration (applyNewSymbols → setSeries → Neuaufbau) → Ansicht am rechten Rand.
// Ursache: `initialView` (Startansicht, folgt dem rechten Rand per scrollToRealTime) setzten nur
// Zeiger-/Radgesten zurück; wurde der Ausschnitt ohne Geste verschoben, stand er noch auf true, und
// jeder Neuaufbau sprang an den Rand. Nachgestellt in headless Chromium (Ausschnitt per
// scrollToPosition verschoben, dann applyNewSymbols: Mitte 13:45 → 23:47; mit stillInitialView bleibt
// 13:46). Hier die Regel als Regressionstest.
import { describe, expect, it } from 'vitest';
import { EDGE_SCROLL_MS, stillInitialView } from '../src/lib/controller.ts';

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
  it('Bereich ganz rechts hinter dem letzten Bar zählt nicht als „letzter Bar sichtbar"', () => {
    expect(stillInitialView(true, { from: n, to: n + 28 }, n)).toBe(false);
  });
  it('Symbolwechsel aus der Historie: solange der Rand-Scroll aussteht, bleibt die Startansicht', () => {
    // Ablauf wie rebuildWindow: erster Aufbau mit Startanker → initialView = true, scrollToEdge
    // (nicht animiert, die Bibliothek übernimmt die Position aber erst im nächsten Frame), Marke bis
    // t0 + EDGE_SCROLL_MS. Weitere Abschnitte bzw. der Live-Strom des neuen Symbols bauen
    // währenddessen neu auf; getVisibleLogicalRange liefert noch die alte Position in der Historie.
    const t0 = 10_000;
    const until = t0 + EDGE_SCROLL_MS;
    const history = { from: 1319, to: 1347 };
    expect(stillInitialView(true, history, 1400, t0 + 50, until)).toBe(true);
    expect(stillInitialView(true, { from: 1360, to: 1388 }, 1400, t0 + 200, until)).toBe(true);
    // Animation fertig: am Rand → bleibt; danach ohne Geste in die Historie verschoben → endet
    expect(stillInitialView(true, { from: 1373, to: 1401 }, 1400, until + 10, until)).toBe(true);
    expect(stillInitialView(true, history, 1400, until + 10, until)).toBe(false);
    // die Marke setzt nie eine beendete Startansicht wieder in Kraft
    expect(stillInitialView(false, history, 1400, t0 + 50, until)).toBe(false);
  });
});
