// Detailbericht mit den Formen aller vorhandenen Kern-Revisionen (LAB-3b-Zusatzbefund): lab-2a.1 und lab-2a.2 schrieben
// manche Felder noch nicht (Kontextfilter, Kerzen-Auslöser, Rückfallregeln, Zusatz-Ausstieg; 2a.1 auch L*-Art und
// Konfluenz). Die fehlenden Felder je Revision sind die aus den echten Ergebnisordnern (Abgleich aller 17
// summary.json/events.jsonl am 2026-12-03). Server-Rendering (svelte/server) – die Seite darf an keiner Form scheitern.
import type { LabDetailResponse, LabEventJson, LabPeriodJson } from '@orderflow/core/lab-api';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import Detail from '../src/lab/Detail.svelte';
import Overview from '../src/lab/Overview.svelte';

const funnel = {
  matching: 10,
  undefinedInBand: 2,
  filtered: 1,
  early: 0,
  untouched: 3,
  touched: 5,
  noEntry: 2,
  noEntryBroken: 0,
  noEntryNoTrigger: 2,
  noEntryNoThreshold: 0,
  entered: 3,
  gap: 0,
};

function period(): LabPeriodJson {
  return {
    period: 'development',
    from: '2025-03-02',
    to: '2026-08-31',
    days: 2,
    sessions: {
      BTCUSDT: {
        evaluated: 2,
        noData: 0,
        gapDays: [],
        noPlan: { prev_gap: 0, no_pref: 0, no_atr: 0, no_levels: 0 },
      },
    },
    funnel: { ...funnel },
    placeboFunnel: { ...funnel },
    events: 1,
    eventDays: 1,
    meanGross: 1,
    meanNet: 0.95,
    meanNetStress: [0.94, 0.92],
    medianNet: 0.95,
    sumNet: 0.95,
    exits: { target: 1, invalidated: 0, acceptance: 0, time: 0 },
    hitRate: 1,
    meanCostR: 0.05,
    breakEvenHitRate: 0.525,
    ambiguous: { entry_inval: 0, inval_target: 0, target_in_entry_minute: 0 },
    placebo: {
      events: 5,
      meanNet: 0,
      daysWithD: 1,
      daysSkipped: 0,
      symDaysSkipped: 0,
      noPool: 0,
      meanD: 0.1,
      overlapZones: 0,
    },
    boot: {
      blockLen: 10,
      draws: 10000,
      gross: { lo: 0, hi: 1 },
      net: { lo: 0, hi: 1 },
      netStress: [null, null],
      d: { lo: 0, hi: 0.2 },
      seD: 0.1,
      emptyDraws: 0,
      emptyDrawsD: 0,
    },
    split: { BTCUSDT: { n: 1, meanGross: 1, meanNet: 0.95 } },
    measure: {
      eventsByKind: { vp_val: 1 },
      lStarKind: { vp_val: 1 },
      confluence: { '1': 1 },
      atrPct: { BTCUSDT: { n: 2, p10: 2, median: 3, p90: 4 } },
      costR: { BTCUSDT: { mean: 0.05, median: 0.05 } },
      rPct: { BTCUSDT: { median: 1 } },
      tailMarkedEvents: 0,
      zonesPerSession: 2,
      triggerRate: 0.6,
      fallbacks: { inval: { no_level: 0, too_far: 0, min_distance: 0 }, target: 0 },
      context: { BTCUSDT: [{ kind: 'trend7', sides: { long: 1, none: 1 }, meanRun: 1 }] },
    },
  };
}

const event = (): LabEventJson => ({
  id: '2026-06-20:BTCUSDT:0',
  day: '2026-06-20',
  sym: 'BTCUSDT',
  period: 'development',
  state: 'entered',
  side: 'short',
  level: 8_500_000,
  levelKind: 'vp_val',
  inval: 8_600_000,
  touchMin: 100,
  invalFallback: 'none',
  entryMin: 101,
  entry: 8_500_000,
  entryExec: 'limit',
  r: 100_000,
  target: 8_400_000,
  targetFallback: false,
  exit: 'target',
  exitMin: 200,
  exitPx: 8_400_000,
  ambiguous: null,
  rGross: 1,
  cost: { feeR: 0.05, slipR: 0, fundR: 0 },
  rNet: 0.95,
  mfeR: 1,
  maeR: 0.1,
  fundingN: 0,
  zoneLo: 8_480_000,
  zoneHi: 8_520_000,
  levels: [{ kind: 'vp_val', price: 8_500_000, tail: false }],
  confluence: 1,
  pRef: 8_300_000,
  atr: 400_000,
  context: [{ side: 'short', value: -0.8 }],
});

function detail(rev: string): LabDetailResponse {
  const dev = period();
  return {
    schema: 1,
    status: 'ok',
    message: null,
    coreRevision: 'lab-2b.2',
    periods: {
      devFrom: '2025-03-02',
      devTo: '2026-08-31',
      lockFrom: '2026-09-01',
      lockTo: '2026-11-30',
      forwardFrom: '2026-12-01',
    },
    chain: {
      lines: 3,
      n: 3,
      unlocksUsed: 0,
      unlockBudget: 10,
      last: 'a'.repeat(64),
      head: { lines: 3, n: 3, unlocks: 0, head: 'a'.repeat(64) },
      z: 2.13,
    },
    ref: {
      setupHash: 'b'.repeat(64),
      dir: `${rev}_46af4d7fd256c7a6`,
      coreRevision: rev,
      fingerprint: '46af4d7fd256c7a6',
      opened: false,
    },
    current: null,
    role: 'setup',
    of: null,
    k: 1,
    describe: 'Zone vp_val …',
    verdictNow: { n: 3, z: 2.13, threshold: 0.2, label: 'zu wenige Fälle' },
    lockedShown: false,
    unlockNo: null,
    summary: {
      format: 'ofb-lab-summary',
      version: 1,
      coreRevision: rev,
      setup: {
        id: 'va-edge-touch',
        version: 1,
        symbols: ['BTCUSDT'],
        context: [],
        zone: { kinds: ['vp_val'], minConfluence: 1 },
        approach: 'both',
        trigger: { kind: 'touch' },
        invalidation: { kind: 'zone_edge', bufferAtr: 0.25 },
        extraExit: null,
        target: { kind: 'r', r: 1 },
        watch: false,
        chart: false,
      },
      setupHash: 'b'.repeat(64),
      familyHash: 'c'.repeat(64),
      seed: 1,
      costs: { makerBp: 2, takerBp: 5, slipMarketBp: 1, slipInvalBp: 2 },
      data: { fingerprint: '46af4d7fd256c7a6', note: 'x' },
      trial: { k: 1, n: 1, unlocksUsed: 0, unlockNo: null },
      verdict: { z: 1.64, threshold: 0.16, label: 'zu wenige Fälle', locked: null, atN: 1 },
      development: dev,
      locked: null,
    },
    events: [event()],
    days: [],
    report: 'Bericht',
    noFilter: null,
    noTrigger: null,
    history: [{ k: 1, dir: `${rev}_46af4d7fd256c7a6`, coreRevision: rev }],
    priceDecimals: { BTCUSDT: 2 },
    integrity: { ok: true, problems: [] },
    chainIntegrity: { ok: true, problems: [] },
  };
}

/** Felder, die in den echten Ergebnisordnern der Revision fehlen (s. Kopf). */
const MISSING: Record<string, string[]> = {
  'lab-2a.1': [
    'exits.acceptance',
    'funnel.filtered',
    'funnel.noEntryNoThreshold',
    'funnel.noEntryNoTrigger',
    'placeboFunnel.filtered',
    'placeboFunnel.noEntryNoThreshold',
    'placeboFunnel.noEntryNoTrigger',
    'measure.confluence',
    'measure.context',
    'measure.fallbacks',
    'measure.lStarKind',
    'measure.triggerRate',
    'placebo.symDaysSkipped',
  ],
  'lab-2a.2': [
    'exits.acceptance',
    'funnel.filtered',
    'funnel.noEntryNoThreshold',
    'funnel.noEntryNoTrigger',
    'placeboFunnel.filtered',
    'placeboFunnel.noEntryNoThreshold',
    'placeboFunnel.noEntryNoTrigger',
    'measure.context',
    'measure.fallbacks',
    'measure.triggerRate',
  ],
  'lab-2b.1': [],
  'lab-2b.2': [],
};
const MISSING_EVENT: Record<string, string[]> = {
  'lab-2a.1': ['context', 'invalFallback', 'levelKind', 'targetFallback'],
  'lab-2a.2': ['context', 'invalFallback', 'targetFallback'],
  'lab-2b.1': [],
  'lab-2b.2': [],
};

function strip(o: Record<string, unknown>, path: string): void {
  const [h, ...rest] = path.split('.');
  if (!rest.length) delete o[h!];
  else strip(o[h!] as Record<string, unknown>, rest.join('.'));
}

describe('Detailbericht mit den Formen aller Kern-Revisionen', () => {
  for (const rev of Object.keys(MISSING)) {
    it(`${rev}: rendert ohne Fehler, fehlende Kennzahlen als „noch nicht erfasst"`, () => {
      const d = detail(rev);
      for (const p of MISSING[rev]!) strip(d.summary.development as never, p);
      for (const p of MISSING_EVENT[rev]!) strip(d.events[0] as never, p);
      const { body } = render(Detail, { props: { d, ranges: null } });
      expect(body).toContain('va-edge-touch');
      expect(body).toContain('Ereignisse');
      expect(body).toContain('2026-06-20');
      if (rev.startsWith('lab-2a')) expect(body).toContain('noch nicht erfasst');
      else expect(body).not.toContain('noch nicht erfasst');
    });
  }

  it('Übersicht ohne Versuche/Setups und mit leerem Stand rendert', () => {
    const { body } = render(Overview, {
      props: {
        o: {
          schema: 1,
          status: 'none',
          message: 'Keine Laborergebnisse vorhanden',
          coreRevision: 'lab-2b.2',
          periods: detail('lab-2b.2').periods,
          chain: null,
          integrity: { ok: true, problems: [] },
          setups: [],
          trials: [],
          orphans: [],
        },
      },
    });
    expect(body).toContain('Keine Laborergebnisse vorhanden');
  });
});
