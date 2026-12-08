// Spool-Leser (Konzept §3.3): Frames schrittweise, teilgeschriebener Frame, Duplikate/rückläufige aggIds, Sprung,
// nächste Stunde erst mit Daten, Ausfall > 1 h, gekürzte Datei, .rest-Bereiche, Lesebeginn.
import { appendFileSync, mkdirSync, mkdtempSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { getSymbol } from '@orderflow/core';
import { describe, expect, it } from 'vitest';
import { SpoolReader } from '../src/spool-reader.ts';

const spec = getSymbol('BTCUSDT');
const H0 = Date.parse('2026-12-03T10:00:00Z');
const HOUR = 3_600_000;

const line = (a: number, T: number) => `${a},90000.10,0.005,${a * 2},${a * 2},${T},false`;
const frame = (rows: [number, number][]) =>
  zstdCompressSync(Buffer.from(rows.map(([a, T]) => line(a, T)).join('\n') + '\n', 'latin1'));

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'ofb-spool-'));
  const file = (h: number) => {
    const d = new Date(h).toISOString();
    const p = join(dir, 'BTCUSDT', d.slice(0, 10));
    mkdirSync(p, { recursive: true });
    return join(p, `${d.slice(11, 13)}.csv.zst`);
  };
  return { dir, file };
}

describe('SpoolReader', () => {
  it('liest Frame für Frame, teilgeschriebener Frame erst wenn vollständig', () => {
    const { dir, file } = setup();
    const f = file(H0);
    writeFileSync(
      f,
      frame([
        [1, H0 + 1],
        [2, H0 + 2],
      ]),
    );
    const r = new SpoolReader({ dir, spec, startT: H0 });
    expect(r.poll(H0).map((t) => t.a)).toEqual([1, 2]);
    const fr = frame([
      [3, H0 + 3],
      [4, H0 + 4],
    ]);
    appendFileSync(f, fr.subarray(0, 7)); // halber Frame
    expect(r.poll(H0)).toEqual([]);
    expect(r.stats.partialReads).toBe(1);
    appendFileSync(f, fr.subarray(7));
    expect(r.poll(H0).map((t) => t.a)).toEqual([3, 4]);
    expect(r.poll(H0)).toEqual([]);
    expect(r.stats.frames).toBe(2);
  });

  it('Duplikate und rückläufige aggIds verworfen, Sprung gezählt (GAP_TRADES setzt die Engine)', () => {
    const { dir, file } = setup();
    const f = file(H0);
    writeFileSync(
      f,
      frame([
        [10, H0 + 1],
        [11, H0 + 2],
      ]),
    );
    appendFileSync(
      f,
      frame([
        [11, H0 + 2],
        [9, H0 + 1],
        [12, H0 + 3],
        [20, H0 + 4],
      ]),
    );
    const r = new SpoolReader({ dir, spec, startT: H0 });
    expect(r.poll(H0).map((t) => t.a)).toEqual([10, 11, 12, 20]);
    expect(r.stats.dups).toBe(2);
    expect(r.stats.jumps).toEqual([{ aFrom: 12, aTo: 20, tFrom: H0 + 3, tTo: H0 + 4 }]);
  });

  it('nächste Stunde erst mit Daten; Ausfall > 1 h überspringt fehlende Stunden; Lesebeginn nach T', () => {
    const { dir, file } = setup();
    writeFileSync(
      file(H0),
      frame([
        [1, H0 + 10],
        [2, H0 + 20 * 60_000],
      ]),
    );
    const r = new SpoolReader({ dir, spec, startT: H0 + 60_000 });
    expect(r.poll(H0).map((t) => t.a)).toEqual([2]);
    expect(r.stats.beforeStart).toBe(1);
    writeFileSync(file(H0 + HOUR), ''); // leer angelegt: noch nicht öffnen
    expect(r.poll(H0)).toEqual([]);
    // Recorder war 2 h weg: nächste Datei erst H0 + 3 h
    writeFileSync(file(H0 + 3 * HOUR), frame([[3, H0 + 3 * HOUR + 5]]));
    expect(r.poll(H0 + 3 * HOUR + 20_000).map((t) => t.a)).toEqual([3]);
    // ältere offene Datei wächst noch (nach Ausfall nachgeholt): höhere aggId wird gelesen
    appendFileSync(file(H0 + 3 * HOUR), frame([[4, H0 + 3 * HOUR + 6]]));
    expect(r.poll(H0 + 3 * HOUR + 30_000).map((t) => t.a)).toEqual([4]);
  });

  it('gekürzte Datei (kürzer als der Lesestand): neu ab 0, ohne Duplikate', () => {
    const { dir, file } = setup();
    const f = file(H0);
    writeFileSync(f, frame([[1, H0 + 1]]));
    appendFileSync(f, frame([[2, H0 + 2]]));
    const r = new SpoolReader({ dir, spec, startT: H0 });
    expect(r.poll(H0).map((t) => t.a)).toEqual([1, 2]);
    const size1 = frame([[1, H0 + 1]]).length;
    truncateSync(f, size1);
    expect(r.poll(H0)).toEqual([]);
    expect(r.stats.rewinds).toBe(1);
    appendFileSync(
      f,
      frame([
        [2, H0 + 2],
        [3, H0 + 3],
      ]),
    );
    expect(r.poll(H0).map((t) => t.a)).toEqual([3]);
  });

  it('ersetzte Datei (kein Frame am Lesestand): defekte Stelle übersprungen und gemeldet, Sprung sichtbar', () => {
    const { dir, file } = setup();
    const f = file(H0);
    writeFileSync(f, frame([[1, H0 + 1]]));
    const r = new SpoolReader({ dir, spec, startT: H0 });
    expect(r.poll(H0).map((t) => t.a)).toEqual([1]);
    writeFileSync(
      f,
      Buffer.concat([
        frame([
          [1, H0 + 1],
          [2, H0 + 2],
        ]),
        frame([[3, H0 + 3]]),
      ]),
    );
    expect(r.poll(H0).map((t) => t.a)).toEqual([3]);
    expect(r.stats.corruptions).toBe(1);
    expect(r.stats.jumps.at(-1)).toMatchObject({ aFrom: 1, aTo: 3 });
  });

  it('beschädigte Datei: Müll am Anfang, kaputte Zeile, Müll am Ende – kein Wurf, keine Rekursion, nicht neu gelesen', () => {
    const { dir, file } = setup();
    const f = file(H0);
    writeFileSync(
      f,
      Buffer.concat([
        Buffer.from('garbage-not-zstd'),
        frame([[1, H0 + 1]]),
        zstdCompressSync(Buffer.from('xx,yy\n' + line(3, H0 + 3) + '\n', 'latin1')),
      ]),
    );
    const r = new SpoolReader({ dir, spec, startT: H0 });
    expect(r.poll(H0).map((t) => t.a)).toEqual([1, 3]);
    expect(r.stats.corruptions).toBe(1);
    expect(r.stats.badLines).toBe(1);
    const frames = r.stats.frames;
    const corr = r.stats.corruptions;
    // weitere Lesungen lesen nichts neu (Stand hinter allen Frames)
    expect(r.poll(H0)).toEqual([]);
    expect(r.poll(H0)).toEqual([]);
    expect(r.stats.frames).toBe(frames);
    // Müll am Ende, der nicht mit einem Frame beginnt: übersprungen, danach angehängte Frames gelesen
    appendFileSync(f, Buffer.from('trailing-junk'));
    appendFileSync(f, frame([[4, H0 + 4]]));
    expect(r.poll(H0).map((t) => t.a)).toEqual([4]);
    expect(r.stats.corruptions).toBe(corr + 1);
    expect(r.stats.errors).toBe(0);
  });

  it('.rest-Bereiche werden mitgelesen (nur vollständige Zeilen)', () => {
    const { dir, file } = setup();
    const f = file(H0);
    writeFileSync(f, frame([[1, H0 + 1]]));
    writeFileSync(f.replace('.csv.zst', '.rest'), '5,9\n12,1');
    const r = new SpoolReader({ dir, spec, startT: H0 });
    r.poll(H0);
    expect(r.stats.restRanges).toEqual([[5, 9]]);
    appendFileSync(f.replace('.csv.zst', '.rest'), '4\n');
    r.poll(H0);
    expect(r.stats.restRanges).toEqual([
      [5, 9],
      [12, 14],
    ]);
  });
});
