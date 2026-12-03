// Verfälschungstest auf echten Tagen (KONZEPT-DAILY-BIAS §6.3) – opt-in (`npm run test:golden`), liest nur die
// Forschungsbasis (<Hauptrepo>/data/research/v2, paths.ts; OF_RESEARCH_DIR überschreibt) und nur den Entwicklungszeitraum (der
// Lader liest ohne Öffnung nichts ab 2026-09-01). Für 50 zufällige (Symbol, Sitzung): Plan, Zonen, Placebo,
// Kontextfilter und Szenarien zum Sitzungsbeginn und zu einer zufälligen Minute – original = gelöscht = verfälscht –
// für touch mit allen Level-Arten und die drei Setups mit allen LAB-2b-Bausteinen (OI aus oi.jsonl, falls vorhanden).
// Ergebnisse werden nur verglichen, nicht ausgegeben.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseDay } from '@orderflow/core';
import {
  computePlan,
  contextValues,
  deltaThreshold,
  DEV_FROM,
  DEV_TO,
  memoryView,
  rng,
  validateSetup,
  type ContextFilter,
} from '@orderflow/core/lab';
import { describe, expect, it } from 'vitest';
import { defaultResearchDir } from '../src/paths.ts';
import {
  blockSetups,
  DAYMS,
  J,
  MIN,
  snapshot,
  tamper,
} from '../../../packages/core/test/lab-helpers.ts';
import { loadLabData } from '../src/lab/store.ts';

const RESEARCH = defaultResearchDir();
const have = existsSync(join(RESEARCH, 'v2', 'BTCUSDT', 'manifest.jsonl'));
const haveOi = ['BTCUSDT', 'ETHUSDT'].every((s) =>
  existsSync(join(RESEARCH, 'v2', s, 'oi-manifest.json')),
);

const ALL = validateSetup({
  id: 'alle-arten',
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

describe.skipIf(!have)('Verfälschungstest auf der Forschungsbasis (Entwicklung)', () => {
  it('50 zufällige (Symbol, Sitzung, Minute): bitgleich', () => {
    const { data } = loadLabData({
      researchDir: RESEARCH,
      symbols: ALL.symbols,
      unlocked: false,
      oi: haveOi,
    });
    const setups = [
      ALL,
      ...blockSetups(ALL).filter((s) => haveOi || !s.context.some((c) => c.kind === 'oi_price')),
    ];
    const r = rng(20261203);
    const a0 = parseDay(DEV_FROM);
    const n = parseDay(DEV_TO) - a0 + 1;
    let plans = 0;
    let decided = 0;
    for (let i = 0; i < 50; i++) {
      const sym = r() < 0.5 ? 'BTCUSDT' : 'ETHUSDT';
      const day = a0 + Math.floor(r() * (n - 1));
      const S = day * DAYMS;
      const t = S + Math.floor(r() * 1446) * MIN;
      for (const st of setups) {
        const base = J(snapshot(memoryView(data, S), sym, day, st));
        expect(J(snapshot(memoryView(tamper(data, S, 'delete', i), S), sym, day, st))).toBe(base);
        expect(J(snapshot(memoryView(tamper(data, S, 'poison', i), S), sym, day, st))).toBe(base);
        if (st === ALL && !base.includes('"plan":"')) plans++;
        const at = snapshot(memoryView(data, t), sym, day, st);
        expect(J(snapshot(memoryView(tamper(data, t, 'poison', 1000 + i), t), sym, day, st))).toBe(
          J(at),
        );
        const full = snapshot(memoryView(data, S + 2 * DAYMS), sym, day, st);
        const fs = 'scen' in full ? full.scen! : [];
        ('scen' in at ? at.scen! : []).forEach((x, k) => {
          if (x.state === 'pending') return;
          decided++;
          expect(J(x)).toBe(J(fs[k]));
        });
      }
    }
    expect(plans).toBeGreaterThan(40);
    expect(decided).toBeGreaterThan(200);
  }, 600_000);

  it('weite Sicht = auf S_d verengte Sicht = weite Sicht auf ab S_d verfälschten Daten (Plan, Kontextfilter, Schwelle)', () => {
    const { data } = loadLabData({
      researchDir: RESEARCH,
      symbols: ALL.symbols,
      unlocked: false,
      oi: haveOi,
    });
    const filters: ContextFilter[] = [
      { kind: 'trend7', is: 'with' },
      { kind: 'funding_sign', is: 'with', reading: 'sentiment' },
      { kind: 'funding_extreme', is: 'with', reading: 'contra' },
      { kind: 'open_location', is: 'with' },
      ...(haveOi ? [{ kind: 'oi_price', is: 'with' } as ContextFilter] : []),
    ];
    const r = rng(20261204);
    const a0 = parseDay(DEV_FROM);
    const n = parseDay(DEV_TO) - a0 + 1;
    const END = (parseDay(DEV_TO) + 1) * DAYMS;
    let checked = 0;
    for (let i = 0; i < 50; i++) {
      const sym = r() < 0.5 ? 'BTCUSDT' : 'ETHUSDT';
      const day = a0 + Math.floor(r() * (n - 1));
      const S = day * DAYMS;
      const all = [
        memoryView(data, S),
        memoryView(data, END),
        memoryView(tamper(data, S, 'poison', 500 + i), END),
      ].map((v) => {
        const plan = computePlan(v, sym, day);
        return J({
          plan,
          ctx: typeof plan === 'string' ? null : contextValues(v, plan, filters),
          q: deltaThreshold(v, sym, day, 0.8),
        });
      });
      expect(all[1]).toBe(all[0]);
      expect(all[2]).toBe(all[0]);
      if (all[0]!.includes('"ctx":[')) checked++;
    }
    expect(checked).toBeGreaterThan(40);
  }, 600_000);
});
