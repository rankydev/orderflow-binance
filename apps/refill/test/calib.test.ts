// Werkzeug der Kalibrierung R2 (apps/refill/src/calib.ts) auf kleinen konstruierten Dateien: Lesen und Prüfen der
// Exportdateien, Phasen und ihre Sperren, Blindlauf ohne Zielgröße, deterministische Ergebnisse.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { getSymbol } from '@orderflow/core';
import { CALIB_TEST_DAYS, calibCells } from '@orderflow/core/refill';
import { putVisionFile, tmpDir } from '../../importer/test/helpers.ts';
import {
  EPISODE_HEADER,
  listSymDays,
  parseMeta,
  phaseDays,
  readEpisodes,
  runCalib,
  type CalibPhase,
} from '../src/calib.ts';

const BTC = getSymbol('BTCUSDT');
const DAY = 86_400_000;
const DS = '2026-12-03'; // Einstelltag
const D = Date.parse(`${DS}T00:00:00Z`);
const P = 9_000_000;
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const META = (day: string, count: number, extra = '') =>
  `format|1\nsymbol|BTCUSDT|1|0.01|0.001|10\nstatus|${day}|ok|10000|${Date.parse(day) + DAY}|x\n${extra}count|${count}\n`;

function setup(opts: { prev?: boolean } = {}) {
  const root = tmpDir('ofb-calib-');
  const dataDir = join(root, 'data');
  const epDir = join(root, 'ep');
  mkdirSync(epDir, { recursive: true });
  // Trades: alle 10 s, Preis pendelt P / P + 100; ab D + 6 h + 2 min eine Stufe höher (Halt für Bid-Stufen bei P)
  const head =
    'agg_trade_id,price,quantity,first_trade_id,last_trade_id,transact_time,is_buyer_maker';
  let a = 1;
  for (const d of [D - DAY, D, D + DAY]) {
    const rows: string[] = [];
    for (let t = d; t < d + DAY; t += 10_000) {
      const up = t >= D + 6 * 3_600_000 + 120_000 && t < D + 9 * 3_600_000 ? 2000 : 0;
      const px = P + up + ((t / 10_000) % 2 ? 100 : 0);
      rows.push(`${a},${(px / 100).toFixed(2)},0.100,${a},${a},${t},${a % 2 === 0}`);
      a++;
    }
    putVisionFile(
      dataDir,
      `futures/um/daily/aggTrades/BTCUSDT/BTCUSDT-aggTrades-${iso(d)}.zip`,
      [head, ...rows].join('\n') + '\n',
    );
  }
  const t1 = D + 6 * 3_600_000;
  const t2 = D + 12 * 3_600_000;
  const eps = [
    // Ereignis: N = 1000 − (500 − 400) = 900 ≥ V0
    `${t1},${t1 + 2000},1,${P},1000,500,400,0,5,0`,
    // Kontrolle A: N = 1000 − (1000 − 0) = 0
    `${t2},${t2 + 2000},1,${P},1000,1000,0,0,5,0`,
    // ungültig (Lücke)
    `${t2 + 3_600_000},${t2 + 3_600_000 + 500},2,${P},1000,500,400,0,5,1`,
  ];
  writeFileSync(
    join(epDir, `BTCUSDT-${DS}.episodes.csv.gz`),
    gzipSync([EPISODE_HEADER, ...eps].join('\n') + '\n'),
  );
  writeFileSync(join(epDir, `BTCUSDT-${DS}.meta.txt`), META(DS, eps.length));
  if (opts.prev) {
    const pd = iso(D - DAY);
    writeFileSync(join(epDir, `BTCUSDT-${pd}.episodes.csv.gz`), gzipSync(EPISODE_HEADER + '\n'));
    writeFileSync(join(epDir, `BTCUSDT-${pd}.meta.txt`), META(pd, 0));
  }
  return { root, dataDir, epDir };
}

const run = (s: ReturnType<typeof setup>, phase: CalibPhase, out: string, cellId?: string) =>
  runCalib({
    episodesDir: s.epDir,
    outDir: join(s.root, out),
    phase,
    cellId,
    reps: 200,
    trades: { dataDir: s.dataDir, workDir: join(s.root, 'work'), download: false },
  });

describe('Exportdateien', () => {
  it('Metadatei: Format, Einheiten, Zähler, Lücken', () => {
    const m = parseMeta(META(DS, 3, 'gap|1|2|book_invalid\n'), BTC, DS);
    expect(m).toMatchObject({
      state: 'ok',
      count: 3,
      gaps: [{ from: 1, to: 2, reason: 'book_invalid' }],
    });
    expect(() => parseMeta(META(DS, 3).replace('0.01|', '0.1|'), BTC, DS)).toThrow(/Einheiten/);
    expect(() => parseMeta(META(DS, 3).replace('format|1', 'format|2'), BTC, DS)).toThrow(/Format/);
    expect(() => parseMeta(META(DS, 3).replace(/count\|3\n/, ''), BTC, DS)).toThrow(
      /unvollständig/,
    );
    expect(() => parseMeta(META('2026-12-04', 3), BTC, DS)).toThrow(/gehört/);
  });
  it('Episoden: Kopfzeile, Sortierung, NULL-Felder, Lesen bis zu einer Zeit', async () => {
    const dir = tmpDir('ofb-calib-ep-');
    const f = join(dir, 'x.csv.gz');
    writeFileSync(f, gzipSync(`${EPISODE_HEADER}\n1,2,1,10,5,,,,1,256\n3,4,2,10,5,1,1,0,1,0\n`));
    const r = await readEpisodes(f);
    expect(r.rows).toBe(2);
    expect(r.eps[0]).toMatchObject({ v0: null, v1: null, x10: null, flags: 256 });
    expect((await readEpisodes(f, 3)).rows).toBe(1);
    writeFileSync(f, gzipSync(`t0,x\n1,2\n`));
    await expect(readEpisodes(f)).rejects.toThrow(/Kopfzeile/);
    writeFileSync(f, gzipSync(`${EPISODE_HEADER}\n3,4,2,10,5,1,1,0,1,0\n1,2,1,10,5,,,,1,256\n`));
    await expect(readEpisodes(f)).rejects.toThrow(/sortiert/);
  });
  it('Phasen lesen nur ihre Tage', () => {
    const all = [
      '2026-11-30',
      '2026-12-01',
      '2026-12-02',
      '2026-12-03',
      '2026-12-08',
      '2026-12-09',
    ];
    expect(phaseDays('tune', all)).toEqual(['2026-11-30', '2026-12-01', '2026-12-03']);
    expect(phaseDays('test', all)).toEqual(['2026-12-02']);
    expect(phaseDays('followup', all)).toEqual(['2026-12-08', '2026-12-09']);
    expect(phaseDays('tech', all)).toEqual(all);
    for (const d of CALIB_TEST_DAYS) expect(phaseDays('tune', [d])).toEqual([]);
  });
});

describe('Lauf', () => {
  it('Blindlauf: nur technische Kennzahlen, keine Zielgröße', async () => {
    const s = setup();
    expect(listSymDays(s.epDir)).toEqual([{ symbol: 'BTCUSDT', day: DS }]);
    const r = await run(s, 'tech', 'tech');
    expect(r.code).toBe(0);
    const rep = readFileSync(join(s.root, 'tech/report.md'), 'utf8');
    expect(rep).toContain('Blindlauf');
    expect(rep).not.toContain('Haltquote');
    const tech = JSON.parse(readFileSync(join(s.root, 'tech/tech.json'), 'utf8'));
    const t = tech.symDays[0];
    expect(t.episodes).toBe(3);
    // ohne Vortag: nichts an der Grenze; Ereignis um 6 h, Kontrolle um 12 h, ungültiges um 13 h
    expect(t.invalid).toBe(1);
    const cells = calibCells();
    const k1 = cells.filter((c) => c.nK === 1);
    const k2 = cells.filter((c) => c.nK === 2);
    for (const c of k1) expect(t.cells[c.id].ev).toBe(1);
    for (const c of k2) expect(t.cells[c.id].ev).toBe(0); // 900 < 2 · 500
    for (const c of cells) expect(t.cells[c.id].a).toBe(1);
  });

  it('Einstelltage: alle Zellen mit Ergebnissen, deterministisch; Prüftage verlangen genau eine Zelle', async () => {
    const s = setup({ prev: true });
    const a = await run(s, 'tune', 'a');
    const b = await run(s, 'tune', 'b');
    const ca = readFileSync(join(s.root, 'a/cells.csv'), 'utf8');
    expect(ca).toBe(readFileSync(join(s.root, 'b/cells.csv'), 'utf8'));
    expect(ca.trim().split('\n')).toHaveLength(1 + 24 * 3);
    expect(readFileSync(join(s.root, 'a/report.md'), 'utf8')).toContain('Auswahl');
    // zu wenige Ereignisse → keine Zelle wählbar → Exit 4
    expect(a.code).toBe(4);
    expect(b.code).toBe(4);
    await expect(run(s, 'test', 'c')).rejects.toThrow(/--cell/);
    await expect(run(s, 'tune', 'c', calibCells()[0]!.id)).rejects.toThrow(/--cell nur/);
    // nur ein Einstelltag im Verzeichnis → Prüfphase findet nichts
    await expect(run(setup(), 'test', 'c', calibCells()[0]!.id)).rejects.toThrow(
      /keine Symbol-Tage/,
    );
  });

  it('Zähler der Metadatei muss zur Episodendatei passen', async () => {
    const s = setup();
    writeFileSync(join(s.epDir, `BTCUSDT-${DS}.meta.txt`), META(DS, 99));
    await expect(run(s, 'tech', 'x')).rejects.toThrow(/Metadatei sagt 99/);
  });
});
