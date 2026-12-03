// OI-Datei der Forschungsbasis (LAB-2b, research oi): Format und Prüfungen beim Lesen.
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { tmpDir } from '../../importer/test/helpers.ts';
import { readOi, StoreError } from '../src/lab/store.ts';
import { OI_FILE, OI_MANIFEST, oiText } from '../src/oi.ts';
import { symbolDir } from '../src/writer.ts';

const DAY = 86_400_000;

function write(rows: { ts: number; oi: number }[], o: { badSha?: boolean; text?: string } = {}) {
  const dir = tmpDir('oi-');
  const sd = symbolDir(dir, 'BTCUSDT');
  mkdirSync(sd, { recursive: true });
  const text = o.text ?? oiText(rows);
  writeFileSync(join(sd, OI_FILE), text);
  writeFileSync(
    join(sd, OI_MANIFEST),
    JSON.stringify({
      format: 'ofb-research-oi',
      sha256: o.badSha ? '0'.repeat(64) : createHash('sha256').update(text).digest('hex'),
    }),
  );
  return dir;
}

describe('OI-Datei', () => {
  const rows = Array.from({ length: 3 * 288 }, (_, i) => ({ ts: i * 300_000, oi: 1000 + i }));
  it('kanonische Zeilen mit availableAt = ts + 5 min', () => {
    expect(oiText(rows.slice(0, 1))).toBe('{"ts":0,"oi":1000,"availableAt":300000}\n');
  });
  it('liest bis endMs, Fingerabdruck nur bis devEnd', () => {
    const r = readOi(write(rows), 'BTCUSDT', 2 * DAY, DAY);
    expect(r.rows).toHaveLength(2 * 288);
    expect(r.devRows).toBe(288);
    const r2 = readOi(
      write(rows.map((x) => (x.ts >= DAY ? { ...x, oi: 1 } : x))),
      'BTCUSDT',
      2 * DAY,
      DAY,
    );
    expect(r2.devSha).toBe(r.devSha); // Änderungen nach devEnd ändern den Fingerabdruck nicht
  });
  it('Abbruch bei falscher Prüfsumme, fehlendem Manifest, nicht aufsteigenden Punkten, zu kurzer Reihe', () => {
    expect(() => readOi(write(rows, { badSha: true }), 'BTCUSDT', 2 * DAY, DAY)).toThrow(
      StoreError,
    );
    expect(() => readOi(tmpDir('oi-'), 'BTCUSDT', 2 * DAY, DAY)).toThrow(/research oi/);
    const rev = oiText([rows[1]!, rows[0]!]);
    expect(() => readOi(write([], { text: rev }), 'BTCUSDT', DAY, DAY)).toThrow(/aufsteigend/);
    expect(() => readOi(write(rows), 'BTCUSDT', 5 * DAY, DAY)).toThrow(/reicht nicht/);
  });
});
