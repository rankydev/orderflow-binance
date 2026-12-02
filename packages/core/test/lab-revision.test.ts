// Wächter der Kern-Revision (Nachreview LAB-2a S-A, Review Guards G2): ein synthetisches Setup mit allen
// Level-Arten auf synthetischen Daten hat je LAB_CORE_REVISION eingefrorene Ergebnis-Hashes – einmal nur
// Entwicklung, einmal mit geöffnetem gesperrten Zeitraum. Die Daten enthalten absichtlich die Sonderfälle der Regeln:
// Vortage mit Tail-Verlust 0,2 % und 0,07 % (Schwelle 0,1 %), nicht nutzbare Sitzungen (kein Plan am Folgetag,
// ATR-Ausfall), fehlende Minuten (Szenario „Lücke") und Tage im gesperrten Zeitraum. Ändert sich das Ergebnis, ohne
// dass die Revision erhöht wurde, wird dieser Test rot. Rein synthetisch, keine echten Daten, kein Zähler.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  canonicalJson,
  LAB_CORE_REVISION,
  parseDay,
  runSetup,
  setupHash,
  validateSetup,
  type LabData,
  type LabDay,
  type LabRunResult,
} from './lab-all.ts';
import { synthData } from './lab-helpers.ts';

/** Ergebnis-Hashes je Kern-Revision. Neue Revision ⇒ neuer Eintrag (alte Einträge bleiben stehen). */
const FROZEN: Record<string, { dev: string; unlocked: string }> = {
  'lab-2a.2': {
    dev: '458194cedff55e26e29fa58568f0aabb5c3cb5725e8e0d7cc7048ec080b0f979',
    unlocked: '271bb2739c1ec6687e2e71676c148062d2c290b7a48498ac275dd3288631b992',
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

const hashOf = (r: LabRunResult) =>
  createHash('sha256')
    .update(canonicalJson(JSON.parse(JSON.stringify(r))))
    .digest('hex');

describe('Kern-Revision', () => {
  it('Ergebnisse (Entwicklung und geöffnet) passen zu den eingefrorenen Hashes der aktuellen LAB_CORE_REVISION', () => {
    const d = data();
    const dev = runSetup(d, SETUP, setupHash(SETUP), { unlocked: false });
    const unl = runSetup(d, SETUP, setupHash(SETUP), { unlocked: true });
    // die Sonderfälle kommen tatsächlich vor
    const p = dev.development;
    expect(p.funnel.gap).toBeGreaterThan(0);
    expect(p.measure.tailMarkedEvents).toBeGreaterThan(0);
    expect(p.sessions.BTCUSDT!.noPlan.prev_gap).toBeGreaterThan(0);
    expect(p.sessions.BTCUSDT!.noPlan.no_atr).toBeGreaterThan(15);
    expect(p.placebo.noPool).toBeGreaterThan(0);
    expect(unl.locked!.events).toBeGreaterThan(10);
    expect(unl.locked!.funnel.gap).toBeGreaterThan(0);
    const got = { dev: hashOf(dev), unlocked: hashOf(unl) };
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
  }, 120_000);
});
