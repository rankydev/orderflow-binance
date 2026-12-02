// Funding als Datei der Forschungsbasis (Review 11 S4): aus dem Monatsarchiv, ohne Datenbank.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FUNDING_HEADER } from '@orderflow/core';
import { describe, expect, it } from 'vitest';
import { putVisionFile, tmpDir } from '../../importer/test/helpers.ts';
import { FUNDING_FILE, FUNDING_MANIFEST, prepareFunding } from '../src/funding.ts';
import { symbolDir } from '../src/writer.ts';

const H8 = 8 * 3_600_000;
function putMonth(dir: string, month: string, n: number, drop: number[] = []) {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const from = Date.UTC(y, m - 1, 1);
  const lines = [FUNDING_HEADER.join(',')];
  for (let i = 0; i < n; i++)
    if (!drop.includes(i))
      lines.push(`${from + i * H8 + 9},8,${i % 4 === 0 ? '9.8E-7' : '0.00010000'}`);
  putVisionFile(
    dir,
    `futures/um/monthly/fundingRate/BTCUSDT/BTCUSDT-fundingRate-${month}.zip`,
    lines.join('\n') + '\n',
  );
}

describe('research funding', () => {
  it('schreibt funding.jsonl + Manifest mit Prüfsumme und Verfügbarkeit ts + 5 min', async () => {
    const data = tmpDir('fdata-');
    const out = tmpDir('fout-');
    putMonth(data, '2026-01', 93);
    putMonth(data, '2026-02', 84);
    const r = await prepareFunding({
      symbol: 'BTCUSDT',
      from: '2026-01',
      to: '2026-02',
      dataDir: data,
      out,
    });
    expect(r.written).toBe(true);
    const dir = symbolDir(out, 'BTCUSDT');
    const text = readFileSync(join(dir, FUNDING_FILE), 'utf8');
    const lines = text
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines).toHaveLength(177);
    expect(lines[0]).toEqual({
      ts: Date.UTC(2026, 0, 1),
      calcTime: Date.UTC(2026, 0, 1) + 9,
      rate: '0.00000098',
      intervalH: 8,
      availableAt: Date.UTC(2026, 0, 1) + 300_000,
    });
    const m = JSON.parse(readFileSync(join(dir, FUNDING_MANIFEST), 'utf8')) as Record<
      string,
      unknown
    >;
    expect(m.sha256).toBe(createHash('sha256').update(text).digest('hex'));
    expect(m).toMatchObject({ rows: 177, intervals: [8], gaps: [], seriesGaps: [] });
  });

  it('meldet Lücken; schreibt nichts, wenn ein Monat fehlt oder verworfen ist', async () => {
    const data = tmpDir('fdata-');
    const out = tmpDir('fout-');
    putMonth(data, '2026-01', 93, [5]);
    const r1 = await prepareFunding({
      symbol: 'BTCUSDT',
      from: '2026-01',
      to: '2026-01',
      dataDir: data,
      out,
    });
    expect(r1.manifest!.gaps).toHaveLength(1);
    expect(r1.manifest!.seriesGaps).toHaveLength(1);
    putMonth(data, '2026-02', 0); // nur Kopfzeile → verworfen
    const out2 = tmpDir('fout-');
    const r2 = await prepareFunding({
      symbol: 'BTCUSDT',
      from: '2026-01',
      to: '2026-02',
      dataDir: data,
      out: out2,
    });
    expect(r2.written).toBe(false);
    expect(r2.bad.map((b) => [b.month, b.status])).toEqual([['2026-02', 'rejected']]);
    expect(existsSync(join(symbolDir(out2, 'BTCUSDT'), FUNDING_FILE))).toBe(false);
  });
});
