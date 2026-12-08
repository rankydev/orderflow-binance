// COPY-Binärformat der Exporte: Kopf, Felder (NULL, int, timestamptz, text, jsonb, bytea), Dateiversatz für bytea,
// Zeilen über die Lesepuffergrenze hinweg.
import { closeSync, mkdtempSync, openSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { pg, readAt, readPgCopy } from '../src/replay/pgcopy.ts';

const PG_EPOCH_MS = 946_684_800_000;

function field(b: Buffer | null): Buffer {
  const l = Buffer.alloc(4);
  l.writeInt32BE(b ? b.length : -1);
  return b ? Buffer.concat([l, b]) : l;
}

function copyFile(rows: (Buffer | null)[][]): Buffer {
  const parts: Buffer[] = [Buffer.from('PGCOPY\n\xff\r\n\0', 'latin1'), Buffer.alloc(8)];
  for (const r of rows) {
    const n = Buffer.alloc(2);
    n.writeInt16BE(r.length);
    parts.push(n, ...r.map(field));
  }
  const end = Buffer.alloc(2);
  end.writeInt16BE(-1);
  parts.push(end);
  return Buffer.concat(parts);
}

const i16 = (v: number) => {
  const b = Buffer.alloc(2);
  b.writeInt16BE(v);
  return b;
};
const ts = (ms: number) => {
  const b = Buffer.alloc(8);
  b.writeBigInt64BE(BigInt((ms - PG_EPOCH_MS) * 1000));
  return b;
};

describe('readPgCopy', () => {
  it('liest Felder und Versätze, auch über die Puffergrenze', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ofb-pgcopy-'));
    const p = join(dir, 'x.bin');
    const big = Buffer.alloc(5000, 7);
    const T = Date.parse('2026-12-03T13:59:31.282Z');
    writeFileSync(
      p,
      copyFile([
        [
          i16(2),
          Buffer.from('book'),
          ts(T),
          null,
          Buffer.from('stop'),
          Buffer.from('\x01{"lastU": 12}', 'latin1'),
        ],
        [i16(1), Buffer.from('diff'), ts(T + 1), ts(T + 2), Buffer.from('window_mismatch'), big],
      ]),
    );
    const got: unknown[] = [];
    let off = 0;
    const n = readPgCopy(
      p,
      (f) => {
        got.push([pg.i16(f[0]!), pg.text(f[1]!), pg.ts(f[2]!), pg.tsOrNull(f[3]!), pg.text(f[4]!)]);
        if (pg.i16(f[0]!) === 2) got.push(pg.jsonb(f[5]!));
        else off = f[5]!.off;
      },
      64, // kleiner Puffer: Zeilen überschreiten ihn
    );
    expect(n).toBe(2);
    expect(got).toEqual([
      [2, 'book', T, null, 'stop'],
      { lastU: 12 },
      [1, 'diff', T + 1, T + 2, 'window_mismatch'],
    ]);
    const fd = openSync(p, 'r');
    expect(Buffer.from(readAt(fd, off, big.length)).equals(big)).toBe(true);
    closeSync(fd);
  });
});
