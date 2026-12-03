// Synthetisches Ergebnisverzeichnis des Setup-Labors für die API-Tests (LAB-3): Versuchszähler mit echter
// Hash-Kette, Kettenkopf und Ergebnisordner mit in sich stimmigen Dateien (Anzahlen und Mittelwerte von
// events.jsonl/days.jsonl = summary.json; gespeichertes Etikett aus den Regeln des Kerns). Keine echten Daten.
import {
  appendLine,
  chainState,
  familyHash,
  headOf,
  neighbours,
  setupHash,
  validateSetup,
  verdictOf,
  type Setup,
  type TrialLine,
} from '@orderflow/core/lab';
import type { LabDayJson, LabEventJson, LabPeriodJson } from '@orderflow/core/lab-api';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const REV = 'lab-2b.2';
export const FP = '0123456789abcdef';

export const SETUP_A = validateSetup({
  id: 'probe-a',
  version: 1,
  symbols: ['BTCUSDT', 'ETHUSDT'],
  context: [{ kind: 'trend7', is: 'with' }],
  zone: { kinds: ['vp_val', 'tpo_val'], minConfluence: 1 },
  approach: 'from_below',
  trigger: { kind: 'absorption', windowMin: 30, quantile: 0.8 },
  invalidation: { kind: 'zone_edge', bufferAtr: 0.25 },
  extraExit: null,
  target: { kind: 'r', r: 1 },
  watch: false,
  chart: false,
});
export const SETUP_B = validateSetup({
  id: 'probe-b',
  version: 1,
  symbols: ['BTCUSDT'],
  context: [],
  zone: { kinds: ['vp_vah', 'vp_val'], minConfluence: 1 },
  approach: 'both',
  trigger: { kind: 'touch' },
  invalidation: { kind: 'zone_edge', bufferAtr: 0.25 },
  extraExit: null,
  target: { kind: 'r', r: 1 },
  watch: false,
  chart: false,
});
const NB = neighbours(SETUP_A);
export const A = setupHash(SETUP_A);
export const A_NF = setupHash(NB.noFilter!);
export const A_NT = setupHash(NB.noTrigger!);
export const B = setupHash(SETUP_B);

function event(
  sym: string,
  day: string,
  i: number,
  rGross: number,
  exit: NonNullable<LabEventJson['exit']>,
  period: 'development' | 'locked' = 'development',
): LabEventJson {
  return {
    id: `${day}:${sym}:${i}`,
    day,
    sym,
    period,
    state: 'entered',
    side: 'short',
    level: 8_500_000,
    levelKind: 'vp_val',
    inval: 8_600_000,
    touchMin: 100,
    invalFallback: 'none',
    entryMin: 101,
    entry: 8_500_000,
    entryExec: 'market',
    r: 100_000,
    target: 8_400_000,
    targetFallback: false,
    exit,
    exitMin: 200,
    exitPx: 8_400_000,
    ambiguous: null,
    rGross,
    cost: { feeR: 0.05, slipR: 0, fundR: 0 },
    rNet: rGross - 0.05,
    mfeR: 1,
    maeR: 0.2,
    fundingN: 0,
    finalAt: 0,
    zoneLo: 8_480_000,
    zoneHi: 8_520_000,
    levels: [{ kind: 'vp_val', price: 8_500_000, tail: false }],
    confluence: 1,
    pRef: 8_300_000,
    atr: 400_000,
    context: [{ side: 'short', value: -0.8 }],
  };
}

const funnel = (entered: number) => ({
  matching: 10,
  undefinedInBand: 2,
  filtered: 1,
  early: 0,
  untouched: 3,
  touched: 4 + entered,
  noEntry: 4,
  noEntryBroken: 1,
  noEntryNoTrigger: 3,
  noEntryNoThreshold: 0,
  entered,
  gap: 0,
});

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, x) => a + x, 0) / xs.length : null);

function period(
  kind: 'development' | 'locked',
  evs: LabEventJson[],
  days: LabDayJson[],
  meanD: number,
  seD: number,
): LabPeriodJson {
  const g = evs.map((e) => e.rGross!);
  const n = evs.map((e) => e.rNet!);
  return {
    period: kind,
    from: kind === 'development' ? '2025-03-02' : '2026-09-01',
    to: kind === 'development' ? '2026-08-31' : '2026-11-30',
    days: days.length,
    sessions: {
      BTCUSDT: {
        evaluated: days.length,
        noData: 0,
        gapDays: [],
        noPlan: { prev_gap: 0, no_pref: 0, no_atr: 0, no_levels: 0 },
      },
    },
    funnel: funnel(evs.length),
    placeboFunnel: funnel(evs.length * 10),
    events: evs.length,
    eventDays: new Set(evs.map((e) => e.day)).size,
    meanGross: mean(g),
    meanNet: mean(n),
    meanNetStress: [mean(n.map((x) => x - 0.01)), mean(n.map((x) => x - 0.03))],
    medianNet: n.length ? [...n].sort((a, b) => a - b)[n.length >> 1]! : null,
    sumNet: n.reduce((a, x) => a + x, 0),
    exits: {
      target: evs.filter((e) => e.exit === 'target').length,
      invalidated: evs.filter((e) => e.exit === 'invalidated').length,
      acceptance: 0,
      time: evs.filter((e) => e.exit === 'time').length,
    },
    hitRate: evs.length ? evs.filter((e) => e.exit === 'target').length / evs.length : null,
    meanCostR: 0.05,
    breakEvenHitRate: 0.525,
    ambiguous: { entry_inval: 0, inval_target: 0, target_in_entry_minute: 0 },
    placebo: {
      events: evs.length * 10,
      meanNet: -0.05,
      daysWithD: 2,
      daysSkipped: 0,
      symDaysSkipped: 0,
      noPool: 0,
      meanD,
      overlapZones: 1,
    },
    boot: {
      blockLen: 10,
      draws: 10000,
      gross: { lo: -0.5, hi: 0.5 },
      net: { lo: -0.6, hi: 0.4 },
      netStress: [
        { lo: -0.6, hi: 0.4 },
        { lo: -0.7, hi: 0.3 },
      ],
      d: { lo: -0.2, hi: 0.4 },
      seD,
      emptyDraws: 0,
      emptyDrawsD: 0,
    },
    split: { BTCUSDT: { n: evs.length, meanGross: mean(g), meanNet: mean(n) } },
    measure: {
      eventsByKind: { vp_val: evs.length },
      lStarKind: { vp_val: evs.length },
      confluence: { '1': evs.length },
      atrPct: { BTCUSDT: { n: days.length, p10: 2, median: 3, p90: 5 } },
      costR: { BTCUSDT: { mean: 0.05, median: 0.05 } },
      rPct: { BTCUSDT: { median: 1.2 } },
      tailMarkedEvents: 0,
      zonesPerSession: 2.5,
      triggerRate: 0.5,
      fallbacks: { inval: { no_level: 0, too_far: 0, min_distance: 0 }, target: 0 },
      context: {},
    },
  };
}

function dayRows(
  evs: LabEventJson[],
  dates: string[],
  kind: 'development' | 'locked',
): LabDayJson[] {
  return dates.map((date) => {
    const de = evs.filter((e) => e.day === date);
    return {
      day: Math.round(Date.parse(`${date}T00:00:00Z`) / 86_400_000),
      date,
      period: kind,
      n: de.length,
      sumGross: de.reduce((a, e) => a + e.rGross!, 0),
      sumNet: de.reduce((a, e) => a + e.rNet!, 0),
      sumNetStress: [0, 0],
      d: de.length ? 0.1 : null,
      placeboN: de.length * 10,
      placeboMeanNet: de.length ? -0.05 : null,
    };
  });
}

const DEV_DATES = ['2026-06-20', '2026-06-21', '2026-06-22', '2026-06-23', '2026-06-24'];
const LOCK_DATES = ['2026-09-05', '2026-09-06'];

export interface Fixture {
  dir: string;
  head: string;
  results: string;
  /** Ordner je Hash (Name) */
  dirOf: (hash: string, opened?: boolean) => string;
}

/**
 * Schreibt ein stimmiges Labor nach `root`: Kette A, A ohne Filter, A touch, B (N = 4); optional eine Öffnung für B
 * (mit Ordner _geoeffnet samt gesperrtem Zeitraum) und ein Ordner B mit gesperrten Ereignissen ohne Öffnung.
 */
export function writeLab(
  root: string,
  o: { unlockB?: boolean; lockedWithoutUnlock?: boolean } = {},
): Fixture {
  const results = join(root, 'results');
  mkdirSync(results, { recursive: true });
  const lines: TrialLine[] = [];
  const add = (
    s: Setup,
    role: TrialLine['role'],
    of: string | null,
    kind: 'run' | 'unlock' = 'run',
  ) =>
    lines.push(
      appendLine(lines, {
        kind,
        setupHash: setupHash(s),
        familyHash: familyHash(s),
        role: kind === 'run' ? role : null,
        of: kind === 'run' ? of : null,
        id: s.id,
        version: s.version,
        coreRevision: REV,
        ...(kind === 'run' ? { dataFingerprint: FP } : {}),
        at: '2026-12-03T10:00:00.000Z',
      }),
    );
  add(SETUP_A, 'setup', null);
  add(NB.noFilter!, 'no_filter', A);
  add(NB.noTrigger!, 'no_trigger', A);
  add(SETUP_B, 'setup', null);
  if (o.unlockB) add(SETUP_B, null, null, 'unlock');
  const st = chainState(lines);
  writeFileSync(join(root, 'trials.jsonl'), lines.map((l) => JSON.stringify(l) + '\n').join(''));
  const head = join(root, 'TRIALS-HEAD');
  writeFileSync(head, JSON.stringify(headOf(st), null, 2) + '\n');

  const write = (
    s: Setup,
    k: number,
    atN: number,
    evs: LabEventJson[],
    opts: { locked?: LabEventJson[]; opened?: boolean; meanD?: number; seD?: number } = {},
  ) => {
    const hash = setupHash(s);
    const dev = evs.filter((e) => e.period === 'development');
    const devDays = dayRows(dev, DEV_DATES, 'development');
    const development = period('development', dev, devDays, opts.meanD ?? 0.05, opts.seD ?? 0.1);
    const lockedEvs = opts.locked ?? [];
    const lockDays = opts.locked ? dayRows(lockedEvs, LOCK_DATES, 'locked') : [];
    const locked = opts.locked ? period('locked', lockedEvs, lockDays, 0.02, 0.1) : null;
    const trial = {
      k,
      n: atN,
      unlocksUsed: o.unlockB ? 1 : 0,
      unlockNo: opts.opened ? 1 : null,
      offRepo: false,
    };
    const verdict = verdictOf(
      { development, locked } as unknown as Parameters<typeof verdictOf>[0],
      trial,
    );
    const summary = {
      format: 'ofb-lab-summary',
      version: 1,
      coreRevision: REV,
      setup: s,
      setupHash: hash,
      familyHash: familyHash(s),
      seed: 20261202,
      costs: { makerBp: 2, takerBp: 5, slipMarketBp: 1, slipInvalBp: 2 },
      data: { fingerprint: FP, note: 'synthetisch' },
      trial,
      verdict: { ...verdict, atN },
      development,
      locked,
    };
    const d = join(results, hash, `${REV}_${FP}${opts.opened ? '_geoeffnet' : ''}`);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
    writeFileSync(
      join(d, 'events.jsonl'),
      [...evs, ...lockedEvs].map((e) => JSON.stringify(e) + '\n').join(''),
    );
    writeFileSync(
      join(d, 'days.jsonl'),
      [...devDays, ...lockDays].map((x) => JSON.stringify(x) + '\n').join(''),
    );
    writeFileSync(join(d, 'report.txt'), `Bericht ${s.id}\n`);
  };
  const evA = [
    event('BTCUSDT', '2026-06-20', 0, 1, 'target'),
    event('ETHUSDT', '2026-06-20', 0, -1, 'invalidated'),
    event('BTCUSDT', '2026-06-22', 0, 0.3, 'time'),
  ];
  write(SETUP_A, 1, 3, evA);
  write(NB.noFilter!, 2, 3, [...evA, event('BTCUSDT', '2026-06-23', 1, -1, 'invalidated')]);
  write(NB.noTrigger!, 3, 3, [event('BTCUSDT', '2026-06-21', 0, 1, 'target')]);
  const evB = [event('BTCUSDT', '2026-06-24', 0, -0.5, 'time')];
  const lockedB = [event('BTCUSDT', '2026-09-05', 0, 1, 'target', 'locked')];
  if (o.lockedWithoutUnlock) write(SETUP_B, 4, 4, evB, { locked: lockedB });
  else write(SETUP_B, 4, 4, evB);
  if (o.unlockB) write(SETUP_B, 4, 4, evB, { locked: lockedB, opened: true });
  return {
    dir: root,
    head,
    results,
    dirOf: (hash, opened = false) =>
      join(results, hash, `${REV}_${FP}${opened ? '_geoeffnet' : ''}`),
  };
}
