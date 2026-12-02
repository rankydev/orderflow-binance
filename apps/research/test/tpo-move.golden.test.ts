// Umzug computeTpo nach core (KONZEPT-DAILY-BIAS §7.2, LAB-2a): alt (Web-Fassung vor dem Umzug, Kopie in
// packages/core/test/fixtures) gegen neu (packages/core/src/tpo) auf echten Tagen der Forschungsbasis.
// Opt-in (`npm run test:golden`), liest nur <Hauptrepo>/data/research/v2 (paths.ts; OF_RESEARCH_DIR überschreibt). Nur Tage
// des Entwicklungszeitraums; es wird nichts ausgewertet, nur die Profilrechnung verglichen.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { computeTpo, type TpoBars } from '@orderflow/core';
import { describe, expect, it } from 'vitest';
import { defaultResearchDir } from '../src/paths.ts';
import * as legacy from '../../../packages/core/test/fixtures/tpo-legacy.ts';
import { readResearchDay } from '../src/main.ts';

const OUT = defaultResearchDir();
const SYMS = ['BTCUSDT', 'ETHUSDT'];

function days(): string[] {
  const out: string[] = [];
  // jeder 9. Tag 2025-01-02 … 2026-08-31, dazu die Gleichheitstage bis zum Ende der Entwicklung
  for (let t = Date.UTC(2025, 0, 2); t <= Date.UTC(2026, 7, 31); t += 9 * 86_400_000)
    out.push(new Date(t).toISOString().slice(0, 10));
  out.push('2026-06-10', '2026-06-30', '2026-07-01', '2026-08-15', '2026-08-31');
  return out;
}

const have = existsSync(join(OUT, 'v2', 'BTCUSDT', 'manifest.jsonl'));

describe.skipIf(!have)('computeTpo alt = neu auf echten Tagen', () => {
  it('1m-Kerzen der Forschungsbasis, Blöcke 30 und 5 min, Versatz 0 und 2 h', () => {
    let n = 0;
    for (const s of SYMS)
      for (const day of days()) {
        const d = readResearchDay(OUT, s, day);
        const t0 = Date.parse(`${day}T00:00:00Z`);
        const idx = d.kline.o.flatMap((v, i) => (v === null ? [] : [i]));
        const bars: TpoBars = {
          time: idx.map((i) => (t0 + i * 60_000) / 1000),
          open: idx.map((i) => d.kline.o[i]!),
          high: idx.map((i) => d.kline.h[i]!),
          low: idx.map((i) => d.kline.l[i]!),
          close: idx.map((i) => d.kline.c[i]!),
        };
        for (const [blockMin, offsetH] of [
          [30, 0],
          [5, 0],
          [30, 2],
        ] as const) {
          const start = t0 + offsetH * 3_600_000;
          const o = { blockMin, ibMin: 60, vaPct: 70 };
          const a = computeTpo(bars, start, o, d.units.vpRowPx, start + 86_400_000, t0);
          const b = legacy.computeTpo(bars, start, o, d.units.vpRowPx, start + 86_400_000, t0);
          expect(a).toEqual(b);
          n++;
        }
      }
    expect(n).toBeGreaterThan(400);
  });
});
