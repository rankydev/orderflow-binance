import { describe, expect, it } from 'vitest';
import {
  FIT_HYST_PX,
  FIT_START,
  fitStep,
  row1MinLevel,
  row2ChartMinLevel,
  type FitState,
} from '../src/lib/toolbar-fit.ts';

/** Simulation: Zeile braucht je Stufe need[l] px; so lange messen/schritten, bis stabil. */
function settle(s: FitState, width: number, need: number[], min = 0): FitState {
  for (let i = 0; i < 20; i++) {
    const n = fitStep(s, width, need[s.level]! > width, min, need.length - 1);
    if (n === s) return s;
    s = n;
  }
  throw new Error('kein stabiler Zustand');
}

describe('Einklappen der Werkzeugleiste', () => {
  const need = [1250, 900, 640, 520, 330];

  it('klappt je Breite genau so weit ein wie nötig', () => {
    for (const [w, lvl] of [
      [1920, 0],
      [1260, 0],
      [1245, 1],
      [935, 1],
      [899, 2],
      [700, 2],
      [600, 3],
      [420, 4],
      [360, 4],
    ] as const)
      expect(settle(FIT_START, w, need).level, `Breite ${w}`).toBe(lvl);
  });

  it('Hysterese: kein Springen um die Überlaufbreite', () => {
    let s = settle(FIT_START, 1240, need); // Stufe 1, Überlauf bei 1240 gemerkt
    expect(s.level).toBe(1);
    s = settle(s, 1250, need); // passt knapp, aber unter 1240 + Hysterese
    expect(s.level).toBe(1);
    s = settle(s, 1240 + FIT_HYST_PX, need);
    expect(s.level).toBe(0);
    // wiederholte Messungen bei gleicher Breite ändern nichts
    for (let i = 0; i < 5; i++) expect(fitStep(s, 1264, false, 0, 4)).toBe(s);
  });

  it('wächst der Inhalt bei gleicher Breite, klappt es weiter ein und bleibt dort', () => {
    let s = settle(FIT_START, 1300, need);
    expect(s.level).toBe(0);
    const bigger = [1400, 900, 640, 520, 330];
    s = settle(s, 1300, bigger);
    expect(s.level).toBe(1);
    s = settle(s, 1300, need); // wieder kleiner: erst mit mehr Breite zurück (kein Flackern)
    expect(s.level).toBe(1);
  });

  it('Mindeststufen nach der Skizze', () => {
    expect([1920, 1100, 1099, 700, 699, 360].map(row2ChartMinLevel)).toEqual([0, 0, 1, 1, 2, 2]);
    expect([1000, 700, 699].map(row1MinLevel)).toEqual([0, 0, 1]);
    expect(fitStep(FIT_START, 1000, false, 1, 4).level).toBe(1);
    // Mindeststufe fällt weg (breiter): Stufe geht zurück, sobald es passt
    expect(settle({ level: 1, upAt: [] }, 1400, need).level).toBe(0);
  });

  it('höchste Stufe läuft weiter über: bleibt (kein Fehler)', () => {
    const s = { level: 4, upAt: [] };
    expect(fitStep(s, 200, true, 0, 4)).toBe(s);
  });
});
