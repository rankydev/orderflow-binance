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
  type LabData,
  type LabDay,
  type LabRunResult,
} from './lab-all.ts';
import { blockSetups, synthData } from './lab-helpers.ts';

/** Ergebnis-Hashes je Kern-Revision. Neue Revision ⇒ neuer Eintrag (alte Einträge bleiben stehen). */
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

/** 2025-01-01 … 2025-08-31 und 2026-07-01 … 2026-11-30 (dazwischen keine Daten), mit Sonderfällen je Symbol. */
function data(): LabData {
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
      return [sym, { ...s, days }] as const;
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
