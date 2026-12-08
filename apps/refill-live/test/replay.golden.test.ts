// Wiedergabe eines echten Tages (lokale Exporte, nur lesend; opt-in: npm run test:golden): Live-Weg = Nachrechnung
// mit Vision-Trades (Toleranz 0). Übersprungen, wenn die Exporte fehlen.
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_EXPORT_DIR } from '../src/replay/export-data.ts';
import { replay } from '../src/replay/main.ts';

const have = existsSync(join(DEFAULT_EXPORT_DIR, 'book_diff-ETHUSDT-2026-12-06.bin'));

describe.skipIf(!have)('Wiedergabe ETHUSDT 2026-12-06 (Vision)', () => {
  it('Episoden, Stichproben, Stunden, Lücken = Nachrechnung', async () => {
    const out = mkdtempSync(join(tmpdir(), 'ofb-replay-'));
    try {
      const s = await replay({
        symbol: 'ETHUSDT',
        day: '2026-12-06',
        trades: 'vision',
        out,
        log: () => {},
      });
      const c = s.compare!;
      expect(c.episodes.diffs).toBe(0);
      expect(c.episodes.equal).toBe(s.batch.episodes);
      expect(c.hours.hashEqual).toBe(c.hours.compared);
      expect(c.hours.countersEqual).toBe(c.hours.compared);
      expect(c.probes.diffs).toBe(0);
      expect(c.gapsEqual).toBe(true);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});
