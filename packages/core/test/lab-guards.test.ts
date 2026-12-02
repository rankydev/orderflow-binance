// Labor-Leitplanken (KONZEPT-DAILY-BIAS §3.1–3.5): Zufallsschwelle, Bootstrap, Etiketten, Versuchszähler mit
// Hash-Kette und Kettenkopf, Öffnungsbudget, Zeiträume und Sperre.
import { describe, expect, it } from 'vitest';
import {
  appendLine,
  assertEvaluable,
  blockLength,
  bootstrap,
  chainState,
  ChainError,
  chanceZ,
  checkAgainstHead,
  evaluationDays,
  formatDay,
  headOf,
  invNorm,
  labelOf,
  LockedPeriodError,
  lockedLabelOf,
  periodOf,
  predecessorOf,
  rng,
  resolveTrialKey,
  trialKey,
  trialNo,
  unlockProblems,
  verifyChain,
  type DayRow,
  type TrialBody,
  type TrialLine,
} from '../src/index.ts';

describe('Zufallsschwelle', () => {
  it('Φ⁻¹(1 − 0,05/N) wie in der Tabelle §3.3', () => {
    expect(chanceZ(1)).toBeCloseTo(1.6449, 3);
    expect(chanceZ(10)).toBeCloseTo(2.5758, 3);
    expect(chanceZ(50)).toBeCloseTo(3.0902, 3);
    expect(chanceZ(100)).toBeCloseTo(3.2905, 3);
    expect(invNorm(0.5)).toBeCloseTo(0, 12);
    expect(invNorm(0.975)).toBeCloseTo(1.959964, 6);
    expect(invNorm(0.001)).toBeCloseTo(-3.090232, 6);
  });
});

describe('Bootstrap', () => {
  const rows = (n: number, seed: number): DayRow[] => {
    const r = rng(seed);
    return Array.from({ length: n }, (_, i) => {
      const k = r() < 0.5 ? 1 : 2;
      let s = 0;
      for (let j = 0; j < k; j++) s += r() < 0.5 ? 1 : -1;
      return {
        day: i,
        n: k,
        sumGross: s,
        sumNet: s - 0.1 * k,
        sumNetStress: [s - 0.2 * k, s - 0.4 * k],
        d: r() < 0.8 ? s / k : null,
      };
    });
  };

  it('deterministisch; Bereich enthält das Stichprobenmittel; Blocklänge 10 ohne Filter', () => {
    const x = rows(400, 3);
    const a = bootstrap(x, blockLength(null), 2000);
    const b = bootstrap(x, blockLength(null), 2000);
    expect(a).toEqual(b);
    expect(a.blockLen).toBe(10);
    const m = x.reduce((s, r) => s + r.sumGross, 0) / x.reduce((s, r) => s + r.n, 0);
    expect(a.gross!.lo).toBeLessThan(m);
    expect(a.gross!.hi).toBeGreaterThan(m);
    expect(a.net!.hi).toBeLessThan(a.gross!.hi);
    expect(a.seD).toBeGreaterThan(0);
  });

  it('Blocklänge = max(10, aufgerundete mittlere Lauflänge der Filterseite)', () => {
    expect(blockLength(['long', 'long', 'short'])).toBe(10);
    expect(blockLength(Array.from({ length: 60 }, (_, i) => (i < 30 ? 'long' : 'short')))).toBe(30);
    expect(blockLength(Array.from({ length: 25 }, (_, i) => (i < 12 ? 'long' : null)))).toBe(13);
  });

  it('Etiketten', () => {
    const base = { events: 40, eventDays: 25, meanNet: 0.1, meanD: 0.3, threshold: 0.2 };
    expect(labelOf(base)).toBe('auffällig – Kandidat');
    expect(labelOf({ ...base, events: 29 })).toBe('zu wenige Fälle');
    expect(labelOf({ ...base, eventDays: 19 })).toBe('zu wenige Fälle');
    expect(labelOf({ ...base, meanD: 0.2 })).toBe('unauffällig');
    expect(labelOf({ ...base, meanNet: 0 })).toBe('unauffällig');
    expect(lockedLabelOf({ events: 9, meanNet: 1, meanD: 1 })).toBe(
      'zu wenige Fälle im gesperrten Zeitraum',
    );
    expect(lockedLabelOf({ events: 10, meanNet: 0.1, meanD: 0.1 })).toBe(
      'gesperrter Zeitraum: verträglich',
    );
    expect(lockedLabelOf({ events: 10, meanNet: 0.1, meanD: -0.1 })).toBe(
      'gesperrter Zeitraum: Zusammenbruch',
    );
  });
});

describe('Versuchszähler', () => {
  const body = (h: string, kind: 'run' | 'unlock' = 'run', fam = 'f' + h): TrialBody => ({
    kind,
    setupHash: h.padEnd(64, '0'),
    familyHash: fam.padEnd(64, '0'),
    role: kind === 'run' ? 'setup' : null,
    of: null,
    id: 'x',
    version: 1,
    coreRevision: 'r',
    at: '2026-12-02T00:00:00.000Z',
  });
  const chain = (...bs: TrialBody[]) => {
    const ls: TrialLine[] = [];
    for (const b of bs) ls.push(appendLine(ls, b));
    return ls;
  };

  it('Kette, N verschiedener Hashes, „Versuch k von N"', () => {
    const ls = chain(body('a'), body('b'), body('a'));
    verifyChain(ls);
    const s = chainState(ls);
    expect(s.trials).toHaveLength(2);
    // Zeilen ohne Fingerabdruck (alt): passen zu jedem Fingerabdruck derselben Kern-Revision
    const kb = resolveTrialKey(s, 'b'.padEnd(64, '0'), 'r', '0123456789abcdef');
    expect(kb).toBe(trialKey('b'.padEnd(64, '0'), 'r', '*'));
    expect(trialNo(s, kb)).toBe(2);
    expect(headOf(s)).toEqual({
      format: 'ofb-lab-trials-head',
      lines: 3,
      n: 2,
      unlocks: 0,
      head: ls[2]!.hash,
    });
  });

  it('erkennt veränderte, gelöschte und vertauschte Zeilen', () => {
    const ls = chain(body('a'), body('b'), body('c'));
    expect(() => verifyChain([ls[0]!, { ...ls[1]!, id: 'y' }, ls[2]!])).toThrow(ChainError);
    expect(() => verifyChain([ls[0]!, ls[2]!])).toThrow(ChainError);
    expect(() => verifyChain([ls[1]!, ls[0]!])).toThrow(ChainError);
  });

  it('verweigert einen Zähler, der kürzer ist als der Kopf oder davon abweicht', () => {
    const ls = chain(body('a'), body('b'));
    const head = headOf(chainState(ls));
    checkAgainstHead([...ls, appendLine(ls, body('c'))], head);
    expect(() => checkAgainstHead(ls.slice(0, 1), head)).toThrow(/kürzer|Zeilen/);
    const other = chain(body('a'), body('z'));
    expect(() => checkAgainstHead(other, head)).toThrow(/weicht/);
    checkAgainstHead([], headOf(chainState([])));
  });

  it('Öffnungen: nur gerechnete Setups, je Familie eine, Budget 10', () => {
    let ls = chain(body('a', 'run', 'F'), body('b', 'run', 'F'));
    const s = chainState(ls);
    expect(unlockProblems(s, 'a'.padEnd(64, '0'), 'F'.padEnd(64, '0'))).toEqual([]);
    expect(unlockProblems(s, 'q'.padEnd(64, '0'), 'Q'.padEnd(64, '0'))[0]).toMatch(/noch nicht/);
    ls = [...ls, appendLine(ls, body('a', 'unlock', 'F'))];
    const t = chainState(ls);
    expect(unlockProblems(t, 'b'.padEnd(64, '0'), 'F'.padEnd(64, '0')).join()).toMatch(/Familie/);
    const many: TrialBody[] = [];
    for (let i = 0; i < 10; i++)
      many.push(body(`h${i}`, 'run', `F${i}`), body(`h${i}`, 'unlock', `F${i}`));
    const u = chainState(chain(...many, body('z', 'run', 'Z')));
    expect(unlockProblems(u, 'z'.padEnd(64, '0'), 'Z'.padEnd(64, '0')).join()).toMatch(/Budget/);
  });
});

describe('Versuch = (Setup-Hash, Kern-Revision, Daten) (Review E4)', () => {
  const b = (rev: string, fp: string): TrialBody => ({
    kind: 'run',
    setupHash: 'a'.padEnd(64, '0'),
    familyHash: 'f'.padEnd(64, '0'),
    role: 'setup',
    of: null,
    id: 'x',
    version: 1,
    coreRevision: rev,
    dataFingerprint: fp,
    at: '2026-12-03T00:00:00.000Z',
  });
  it('neue Kern-Revision oder neue Daten = neuer Versuch mit Vorgänger; Wiederholung = derselbe', () => {
    const ls: TrialLine[] = [];
    for (const x of [
      b('r1', '1'.repeat(16)),
      b('r1', '1'.repeat(16)),
      b('r2', '1'.repeat(16)),
      b('r2', '2'.repeat(16)),
    ])
      ls.push(appendLine(ls, x));
    const s = chainState(ls);
    expect(s.trials).toHaveLength(3);
    const k3 = trialKey('a'.padEnd(64, '0'), 'r2', '2'.repeat(16));
    expect(trialNo(s, k3)).toBe(3);
    expect(predecessorOf(s, k3)).toEqual({
      k: 2,
      coreRevision: 'r2',
      dataFingerprint: '1'.repeat(16),
    });
    expect(predecessorOf(s, trialKey('a'.padEnd(64, '0'), 'r1', '1'.repeat(16)))).toBeNull();
  });
});

describe('Zeiträume und Sperre', () => {
  it('feste Grenzen', () => {
    expect(periodOf('2025-03-01')).toBe('warmup');
    expect(periodOf('2025-03-02')).toBe('development');
    expect(periodOf('2026-08-31')).toBe('development');
    expect(periodOf('2026-09-01')).toBe('locked');
    expect(periodOf('2026-11-30')).toBe('locked');
    expect(periodOf('2026-12-01')).toBe('forward');
    const dev = evaluationDays(false);
    expect(dev).toHaveLength(548);
    expect(formatDay(dev[0]!)).toBe('2025-03-02');
    expect(formatDay(dev.at(-1)!)).toBe('2026-08-31');
    expect(evaluationDays(true)).toHaveLength(548 + 91);
  });

  it('gesperrter Zeitraum nur mit Öffnung, Vorwärts-Zeitraum und Aufwärmzeit nie', () => {
    assertEvaluable('2026-08-31', false);
    expect(() => assertEvaluable('2026-09-01', false)).toThrow(LockedPeriodError);
    assertEvaluable('2026-09-01', true);
    expect(() => assertEvaluable('2026-12-01', true)).toThrow(LockedPeriodError);
    expect(() => assertEvaluable('2025-03-01', true)).toThrow(LockedPeriodError);
  });
});
