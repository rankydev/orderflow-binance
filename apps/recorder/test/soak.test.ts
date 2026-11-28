import { describe, expect, it } from 'vitest';
import { longestUnhealthyRun } from '../scripts/soak.ts';

describe('Dauerlauf: höchstens 5 min am Stück ungesund', () => {
  it('zählt die Start-Nachholphase vor dem ersten gesunden Zustand nicht', () => {
    const start = Array<boolean>(70).fill(false); // 70 min REST-Nachholen nach dem Start
    expect(longestUnhealthyRun([...start, true, true, false, false, true])).toEqual({
      firstHealthy: 70,
      worst: 2,
    });
  });
  it('zählt Ausfälle nach dem ersten gesunden Zustand', () => {
    const h = [false, true, ...Array<boolean>(6).fill(false), true];
    expect(longestUnhealthyRun(h)).toEqual({ firstHealthy: 1, worst: 6 });
    expect(longestUnhealthyRun([true, false, false, false])).toEqual({ firstHealthy: 0, worst: 3 });
  });
  it('nie gesund: firstHealthy −1', () => {
    expect(longestUnhealthyRun([false, false])).toEqual({ firstHealthy: -1, worst: 0 });
    expect(longestUnhealthyRun([])).toEqual({ firstHealthy: -1, worst: 0 });
  });
});
