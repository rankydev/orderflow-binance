// Verfälschungstest auf echten Tagen (KONZEPT-DAILY-BIAS §6.3) – opt-in (`npm run test:golden`), liest nur die
// Forschungsbasis (<Hauptrepo>/data/research/v2, paths.ts; OF_RESEARCH_DIR überschreibt) und nur den Entwicklungszeitraum (der
// Lader liest ohne Öffnung nichts ab 2026-09-01). Für 50 zufällige (Symbol, Sitzung): Plan, Zonen, Placebo
// und Szenarien zum Sitzungsbeginn und zu einer zufälligen Minute – original = gelöscht = verfälscht.
// Ergebnisse werden nur verglichen, nicht ausgegeben.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseDay } from '@orderflow/core';
import { DEV_FROM, DEV_TO, memoryView, rng, validateSetup } from '@orderflow/core/lab';
import { describe, expect, it } from 'vitest';
import { defaultResearchDir } from '../src/paths.ts';
import { DAYMS, J, MIN, snapshot, tamper } from '../../../packages/core/test/lab-helpers.ts';
import { loadLabData } from '../src/lab/store.ts';

const RESEARCH = defaultResearchDir();
const have = existsSync(join(RESEARCH, 'v2', 'BTCUSDT', 'manifest.jsonl'));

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
    const { data } = loadLabData({ researchDir: RESEARCH, symbols: ALL.symbols, unlocked: false });
    const r = rng(20261203);
    const a0 = parseDay(DEV_FROM);
    const n = parseDay(DEV_TO) - a0 + 1;
    let plans = 0;
    let decided = 0;
    for (let i = 0; i < 50; i++) {
      const sym = r() < 0.5 ? 'BTCUSDT' : 'ETHUSDT';
      const day = a0 + Math.floor(r() * (n - 1));
      const S = day * DAYMS;
      const base = J(snapshot(memoryView(data, S), sym, day, ALL));
      expect(J(snapshot(memoryView(tamper(data, S, 'delete', i), S), sym, day, ALL))).toBe(base);
      expect(J(snapshot(memoryView(tamper(data, S, 'poison', i), S), sym, day, ALL))).toBe(base);
      if (!base.includes('"plan":"')) plans++;
      const t = S + Math.floor(r() * 1446) * MIN;
      const at = snapshot(memoryView(data, t), sym, day, ALL);
      expect(J(snapshot(memoryView(tamper(data, t, 'poison', 1000 + i), t), sym, day, ALL))).toBe(
        J(at),
      );
      const full = snapshot(memoryView(data, S + 2 * DAYMS), sym, day, ALL);
      const fs = 'scen' in full ? full.scen! : [];
      ('scen' in at ? at.scen! : []).forEach((x, k) => {
        if (x.state === 'pending') return;
        decided++;
        expect(J(x)).toBe(J(fs[k]));
      });
    }
    expect(plans).toBeGreaterThan(40);
    expect(decided).toBeGreaterThan(50);
  }, 600_000);
});
