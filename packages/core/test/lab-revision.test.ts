// Wächter der Kern-Revision (Nachreview LAB-2a S-A, Review Guards G2): ein synthetisches Setup mit allen
// Level-Arten (touch) und – seit LAB-2b – drei Setups mit allen weiteren Bausteinen (Kontextfilter, absorption,
// delta_reversal, next_level, trigger_extreme, Ziele next_level/none, acceptance) auf synthetischen Daten haben je
// LAB_CORE_REVISION eingefrorene Ergebnis-Hashes – einmal nur
// Entwicklung, einmal mit geöffnetem gesperrten Zeitraum. Die Daten enthalten absichtlich die Sonderfälle der Regeln:
// Vortage mit Tail-Verlust 0,2 % und 0,07 % (Schwelle 0,1 %), nicht nutzbare Sitzungen (kein Plan am Folgetag,
// ATR-Ausfall), fehlende Minuten (Szenario „Lücke") und Tage im gesperrten Zeitraum. Ändert sich das Ergebnis, ohne
// dass die Revision erhöht wurde, wird dieser Test rot. Rein synthetisch, keine echten Daten, kein Zähler.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  canonicalJson,
  chanceZ,
  LAB_CORE_REVISION,
  labelOf,
  lockedLabelOf,
  parseDay,
  runSetup,
  setupHash,
  validateSetup,
  verdictOf,
  buildZones,
  contextValues,
  evaluateScenario,
  framedSession,
  memoryView,
  type Plan,
  type ZoneLevel,
  type LabData,
  type LabDay,
  type LabRunResult,
} from './lab-all.ts';
import { blockSetups, data as mkData, labDay, series, synthData } from './lab-helpers.ts';

/**
 * Ergebnis-Hashes je Kern-Revision. Neue Revision ⇒ neuer Eintrag (alte Einträge bleiben stehen). Jeder Eintrag gilt für
 * die Testdaten-Version seiner Revision (DATA_VERSION) und für den Kern seiner Revision; im heutigen Code wird nur der
 * Eintrag der aktuellen Revision geprüft – historische Einträge sind Protokoll, mit dem heutigen Kern nicht nachrechenbar.
 */
const FROZEN: Record<string, { dev: string; unlocked: string }> = {
  // lab-2a.2: seit LAB-2b mit Etikett bei N = 1/10 und Etikettenregeln an ihren Grenzen im Hash (H1); Kern unverändert, nur der Hash umfasst mehr
  'lab-2a.2': {
    dev: 'bb009985738d42081af60d62c02f65582da39b1d5ffbebe0ff9afa0f1a900083',
    unlocked: '297612456a5491cb936e61ca031fb47e825e0efcdef5e4e240dc864c0f9f1e13',
  },
  // lab-2b.1: touch mit allen Level-Arten + drei Setups mit allen LAB-2b-Bausteinen (blockSetups)
  'lab-2b.1': {
    dev: '0ab909de53e1b884d11b3cbe78cc4bd77c976354576be6ae9087e4c4344bd854',
    unlocked: 'cd1f52a06a8b7c58e81557f5f857c4bc4203185ce2f1c61d6d2ae2fe86096ce9',
  },
  // lab-2b.2: funding_extreme absolute Lesart, Testdaten v2 (mit Abschnitten „positiv, aber ungewöhnlich niedrig");
  // die alte Lesart ergibt auf denselben Daten dev c41a584d…, unlocked 9ba52ded… (geprüft, Nachreview N-F)
  'lab-2b.2': {
    dev: '1a0ba2eaa20f180afa5db862e1aaae550922e205acb194e15b99f34fcfb907f1',
    unlocked: 'a09a36635187819c5011dc479cbf8ef678377932a09693c2b0cd7f01ceba63db',
  },
};

const SETUP = validateSetup({
  id: 'wachter',
  version: 1,
  symbols: ['BTCUSDT', 'ETHUSDT'],
  context: [],
  zone: {
    kinds: ['vp_vah', 'vp_val', 'vp_poc', 'tpo_vah', 'tpo_val', 'tpo_poc', 'pdh', 'pdl'],
    minConfluence: 1,
  },
  approach: 'both',
  trigger: { kind: 'touch' },
  invalidation: { kind: 'zone_edge', bufferAtr: 0.25 },
  extraExit: null,
  target: { kind: 'r', r: 1 },
  watch: false,
  chart: false,
});

const FIRST = parseDay('2025-01-01');
const at = (day: string) => parseDay(day) - FIRST;

/**
 * Version der Testdaten je Kern-Revision (Nachreview LAB-2b.2 N-F): eingefrorene Werte bleiben an die Testdaten gebunden,
 * mit denen sie entstanden sind – ein historischer Eintrag wird nie mit neuen Testdaten umgedeutet. Neue Revisionen
 * nehmen die neueste Version.
 *   1  bis lab-2b.1
 *   2  ab lab-2b.2: zusätzlich Funding-Abschnitte „positiv, aber ungewöhnlich niedrig" (alte und neue Lesart von
 *      funding_extreme unterscheiden sich darin)
 */
const DATA_VERSION: Record<string, number> = { 'lab-2a.2': 1, 'lab-2b.1': 1, 'lab-2b.2': 2 };
const dataVersion = () => DATA_VERSION[LAB_CORE_REVISION] ?? 2;

/**
 * Testdaten v2: in zwei Fenstern je Symbol Funding erst gleichmäßig positiv (≈ 0,0001, 70 Tage), dann für 6 Tage
 * positiv, aber ungewöhnlich niedrig (0,00001) – zF ≤ −1,5 bei F3 > 0. Alte Lesart: „Shorts überfüllt"; absolute: keine.
 */
function lowPositiveFunding(s: LabData['series'] extends ReadonlyMap<string, infer T> ? T : never) {
  const windows = [
    [parseDay('2025-04-01'), parseDay('2025-06-15')],
    [parseDay('2026-08-20'), parseDay('2026-11-01')],
  ] as const;
  return s.funding.map((f) => {
    const d = Math.floor(f.ts / 86_400_000);
    for (const [a, b] of windows)
      if (d >= a && d <= b)
        return { ...f, rate: d > b - 6 ? 0.00001 : 0.0001 + ((d % 5) - 2) * 0.000005 };
    return f;
  });
}

/** 2025-01-01 … 2025-08-31 und 2026-07-01 … 2026-11-30 (dazwischen keine Daten), mit Sonderfällen je Symbol. */
function data(version = dataVersion()): LabData {
  const n = parseDay('2026-11-30') - FIRST + 1;
  const base = synthData({ days: n, seed: 31337, syms: ['BTCUSDT', 'ETHUSDT'] });
  const gapFrom = at('2025-09-01');
  const gapTo = at('2026-06-30');
  const unusable = [at('2025-04-10'), at('2025-06-20'), at('2026-09-15')];
  const series = new Map(
    [...base.series].map(([sym, s]) => {
      const days = s.days.map((d, i): LabDay | null => {
        if (!d || (i >= gapFrom && i <= gapTo)) return null;
        let x: LabDay = d;
        const day = i + FIRST;
        // Tail-Verlust am Vortag: über und unter der Schwelle 0,1 %
        if (day % 17 === 3) x = { ...x, tailLossPct: 0.2 };
        if (day % 17 === 9) x = { ...x, tailLossPct: 0.07 };
        // nicht nutzbare Sitzungen: kein Plan am Folgetag, ATR-Ausfall für 15 Tage
        if (unusable.includes(i)) x = { ...x, usable: false };
        // fehlende Minuten (offene Szenarien werden „Lücke")
        if (day % 9 === 0) {
          const y = { ...x } as { -readonly [K in keyof LabDay]: LabDay[K] };
          for (const k of ['o', 'h', 'l', 'c', 'buy', 'sell', 'dFromHigh', 'dFromLow'] as const) {
            y[k] = Float64Array.from(x[k]);
            for (const m of [7, 300 + (day % 200), 900 + (day % 300)]) y[k][m] = NaN;
          }
          x = y;
        }
        return x;
      });
      return [
        sym,
        { ...s, days, ...(version >= 2 ? { funding: lowPositiveFunding(s) } : {}) },
      ] as const;
    }),
  );
  return { series };
}

/** Etikettenregeln an ihren Grenzen (Mindestfallzahlen, Schwelle, Vorzeichen) – unabhängig von den Testdaten. */
const LABEL_PROBES = (() => {
  const out: unknown[] = [];
  for (const events of [9, 10, 29, 30, 49, 50, 99, 100])
    for (const eventDays of [19, 20, 50])
      for (const meanNet of [-0.01, 0, 0.01, null])
        for (const meanD of [-0.01, 0, 0.05, 0.2, null])
          out.push([
            labelOf({ events, eventDays, meanNet, meanD, threshold: 0.1 }),
            lockedLabelOf({ events, meanNet, meanD }),
          ]);
  return { labels: out, z: [1, 2, 5, 10, 50, 100, 1000].map(chanceZ) };
})();

/**
 * Hash des ganzen Laufs samt Etikett bei N = 1 und N = 10 (Review Guards2 H1: die Etikettenregeln – Zufallsschwelle,
 * Mindestfallzahlen, Etikett des gesperrten Zeitraums – liegen außerhalb von runSetup und sind so mit abgedeckt).
 */
const hashOf = (r: LabRunResult, blocks: LabRunResult[] = []) =>
  createHash('sha256')
    .update(
      canonicalJson(
        JSON.parse(
          JSON.stringify({
            run: r,
            ...(blocks.length ? { blocks } : {}),
            verdict1: verdictOf(r, { k: null, n: 1, unlocksUsed: 0, unlockNo: null }),
            verdict10: verdictOf(r, { k: null, n: 10, unlocksUsed: 0, unlockNo: null }),
            rules: LABEL_PROBES,
          }),
        ),
      ),
    )
    .digest('hex');

describe('Kern-Revision', () => {
  it('Ergebnisse (Entwicklung und geöffnet) passen zu den eingefrorenen Hashes der aktuellen LAB_CORE_REVISION', () => {
    const d = data();
    const dev = runSetup(d, SETUP, setupHash(SETUP), { unlocked: false });
    const unl = runSetup(d, SETUP, setupHash(SETUP), { unlocked: true });
    // LAB-2b: alle weiteren Bausteine; sie kommen tatsächlich vor
    const blocks = blockSetups(SETUP).map((s) => ({
      dev: runSetup(d, s, setupHash(s), { unlocked: false }),
      unl: runSetup(d, s, setupHash(s), { unlocked: true }),
    }));
    for (const b of blocks) {
      expect(b.dev.development.events).toBeGreaterThan(5);
      expect(b.dev.development.funnel.filtered).toBeGreaterThan(0);
      expect(b.unl.locked!.events).toBeGreaterThan(0);
    }
    const all = blocks.flatMap((b) => b.dev.events);
    expect(all.some((e) => e.exit === 'acceptance')).toBe(true);
    expect(all.some((e) => e.invalFallback !== 'none')).toBe(true);
    expect(all.some((e) => e.targetFallback)).toBe(true);
    expect(all.some((e) => e.entryExec === 'market')).toBe(true);
    // die Sonderfälle kommen tatsächlich vor
    const p = dev.development;
    expect(p.funnel.gap).toBeGreaterThan(0);
    expect(p.measure.tailMarkedEvents).toBeGreaterThan(0);
    expect(p.sessions.BTCUSDT!.noPlan.prev_gap).toBeGreaterThan(0);
    expect(p.sessions.BTCUSDT!.noPlan.no_atr).toBeGreaterThan(15);
    expect(p.placebo.noPool).toBeGreaterThan(0);
    expect(unl.locked!.events).toBeGreaterThan(10);
    expect(unl.locked!.funnel.gap).toBeGreaterThan(0);
    const got = {
      dev: hashOf(
        dev,
        blocks.map((b) => b.dev),
      ),
      unlocked: hashOf(
        unl,
        blocks.map((b) => b.unl),
      ),
    };
    const want = FROZEN[LAB_CORE_REVISION];
    expect(
      want,
      `Für LAB_CORE_REVISION ${LAB_CORE_REVISION} sind keine Ergebnis-Hashes eingefroren. Nach einer ` +
        `Revisionserhöhung '${LAB_CORE_REVISION}': ${JSON.stringify(got)} in FROZEN ergänzen (alte stehen lassen).`,
    ).toBeDefined();
    expect(
      got,
      `Das Ergebnis des Labor-Kerns hat sich geändert, LAB_CORE_REVISION (${LAB_CORE_REVISION}) aber nicht. ` +
        'Wenn die Änderung Ergebnisse verschieben soll: LAB_CORE_REVISION in packages/core/src/lab/setup.ts erhöhen ' +
        `(Liste dort nachtragen) und hier '<neue Revision>': ${JSON.stringify(got)} eintragen. Wenn nicht: die ` +
        'Änderung ist ein Fehler – zurücknehmen.',
    ).toEqual(want);
  }, 300_000);
});

// Review LAB-2b N2: Gleichstände und Randfälle, die die synthetischen Daten oben nicht treffen – als eigener, je
// Kern-Revision eingefrorener Wert (der Hash oben bleibt unverändert): acceptance mit Schluss genau auf der fernen
// Kante, open_location mit P_ref genau auf VAH/VAL, trigger_extreme mit einem Hoch der Einstiegsminute über dem
// Kerzenhoch, Ziel next_level mit Level genau 0,5 R entfernt.
const FROZEN_EDGES: Record<string, string> = {
  'lab-2b.1': '6995bb564f2f1094016986e5ba1e7ebee78808347a16bf9a1be8d4157b404180',
  // lab-2b.2: zusätzlich funding_extreme-Randfälle (absolute Lesart); der lab-2b.1-Wert stammt aus dem Rezept ohne sie
  'lab-2b.2': '3cc3d1fa8ff98a3d5620c2720279cf1a2223fac5d8d8d671e68d8e23bc89a4cd',
};

describe('Kern-Revision: Randfälle', () => {
  it('Ergebnisse der Randfälle passen zum eingefrorenen Wert der aktuellen LAB_CORE_REVISION', () => {
    const D = parseDay('2025-06-02');
    const S = D * 86_400_000;
    const flat = (px: number) =>
      Array.from({ length: 1440 }, () => ({ o: px, h: px, l: px, c: px }));
    const day = (over: Record<number, Partial<{ o: number; h: number; l: number; c: number }>>) => {
      const b = flat(1_030_000);
      for (const [m, x] of Object.entries(over)) b[+m] = { ...b[+m]!, ...x };
      return b;
    };
    const flow = (over: Record<number, { buy: number; sell: number }>) => (i: number) =>
      over[i] ?? { buy: 10, sell: 10 };
    const base = {
      id: 'rand',
      version: 1,
      symbols: ['BTCUSDT'],
      context: [],
      zone: { kinds: ['vp_val', 'vp_vah'], minConfluence: 1 },
      approach: 'both',
      trigger: { kind: 'touch' },
      invalidation: { kind: 'zone_edge', bufferAtr: 0.25 },
      extraExit: null,
      target: { kind: 'r', r: 1 },
      watch: false,
      chart: false,
    };
    const levels: ZoneLevel[] = [
      { kind: 'vp_val', price: 1_050_000, tail: false },
      { kind: 'vp_poc', price: 1_002_500, tail: false },
    ];
    const plan: Plan = { sym: 'BTCUSDT', day: D, pRef: 1_000_000, atr: 100_000, levels };
    const ev = (bars: ReturnType<typeof day>, setup: object, fl = {}) => {
      const d = mkData(series('BTCUSDT', D, [labDay(bars, { flow: flow(fl) })], []));
      const v = memoryView(d, S + 2 * 86_400_000);
      const z = buildZones(levels, plan.atr).find((x) =>
        x.levels.some((y) => y.kind === 'vp_val'),
      )!;
      const s = validateSetup({ ...base, ...setup });
      return evaluateScenario(
        v,
        plan,
        z,
        'short',
        s,
        framedSession(v, 'BTCUSDT', D, 'short'),
        undefined,
        {
          absDeltaMin: 100,
        },
      );
    };
    const abs = { kind: 'absorption', windowMin: 30, quantile: 0.8 };
    const out = {
      // Schluss genau auf der fernen Kante (1 060 000), danach eine Kerze jenseits
      acceptanceTie: ev(
        day({
          100: { h: 1_050_010 },
          119: { c: 1_060_000, h: 1_060_000 },
          134: { c: 1_061_000, h: 1_061_000 },
        }),
        {
          extraExit: { kind: 'acceptance', candleMin: 15, n: 1 },
        },
      ),
      // Hoch der Einstiegsminute (105) über dem Kerzenhoch
      triggerExtremeNextMinute: ev(
        day({ 100: { h: 1_040_000 }, 105: { h: 1_052_000 } }),
        {
          trigger: abs,
          invalidation: { kind: 'trigger_extreme' },
        },
        { 102: { buy: 200, sell: 50 } },
      ),
      // Ziel next_level: vp_poc 1 002 500 genau 0,5 R (27 500) unter dem Markteinstieg 1 030 000 (R = 55 000)
      targetHalfR: ev(
        day({ 100: { h: 1_040_000 } }),
        { trigger: abs, target: { kind: 'next_level' } },
        { 102: { buy: 200, sell: 50 } },
      ),
      // open_location: P_ref genau auf VAH, genau auf VAL, knapp darüber/darunter
      openLocation: [1_000_500, 1_000_499, 1_000_501].map((pRef) => {
        const vp = {
          rowPx: 1000,
          px: [999_000, 1_000_000, 1_001_000],
          buy: [5, 50, 5],
          sell: [5, 50, 5],
        };
        const days = [
          labDay(flat(1_000_000)),
          { ...labDay(flat(1_000_000)), vp },
          labDay(flat(1_000_000)),
        ];
        const v = memoryView(mkData(series('BTCUSDT', D - 2, days, [])), S + 86_400_000);
        return contextValues(v, { ...plan, pRef }, [{ kind: 'open_location', is: 'with' }]);
      }),
      // seit lab-2b.2: funding_extreme in der absoluten Lesart – F3 hoch positiv, positiv aber ungewöhnlich niedrig,
      // negativ und ungewöhnlich niedrig, negativ aber weniger als üblich, genau 0 (je sentiment und contra)
      fundingExtreme: [
        [0.0001, 0.0005],
        [0.0001, 0.00002],
        [-0.0001, -0.0005],
        [-0.0001, -0.00002],
        [0.0001, 0],
      ].map(([hist, now]) => {
        const rates = [
          ...Array.from({ length: 62 * 3 }, (_, i) => hist! + ((i % 7) - 3) * 0.000004),
          now!,
          now!,
          now!,
        ];
        const f = rates.map((rate, i) => {
          const ts = S - (rates.length - i) * 8 * 3_600_000;
          return { ts, rate, availableAt: ts + 5 * 60_000 };
        });
        const days = [labDay(flat(1_000_000)), labDay(flat(1_000_000))];
        const v = memoryView(mkData(series('BTCUSDT', D - 1, days, f)), S + 86_400_000);
        return contextValues(v, plan, [
          { kind: 'funding_extreme', is: 'with', reading: 'sentiment' },
          { kind: 'funding_sign', is: 'with', reading: 'contra' },
        ]);
      }),
    };
    const got = createHash('sha256')
      .update(canonicalJson(JSON.parse(JSON.stringify(out))))
      .digest('hex');
    expect(
      got,
      `Randfälle für LAB_CORE_REVISION ${LAB_CORE_REVISION}: '${got}' in FROZEN_EDGES eintragen (nur zusammen mit einer Revisionserhöhung)`,
    ).toBe(FROZEN_EDGES[LAB_CORE_REVISION]);
  });
});
