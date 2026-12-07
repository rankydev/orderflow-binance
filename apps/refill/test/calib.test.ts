// Werkzeug der Kalibrierung R2 (apps/refill/src/calib.ts) Ende zu Ende auf konstruierten Dateien: Lesen und Prüfen
// der Exportdateien, Blindlauf ohne Zielgröße, tune mit bekanntem Ausgang (Halt) und Auswahldatei, test nur mit der
// Auswahldatei und nur einmal (Protokoll, --rerun sichtbar), „nicht auswertbar" bei fehlenden Tagen, Nachmessung.
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { getSymbol } from '@orderflow/core';
import {
  CALIB_TEST_DAYS,
  CALIB_TUNE_DAYS,
  CALIB_VERSION,
  calibCells,
} from '@orderflow/core/refill';
import { putVisionFile, tmpDir } from '../../importer/test/helpers.ts';
import { runPlacebo } from '../src/calib-placebo.ts';
import {
  EPISODE_HEADER,
  constantsSha256,
  EXIT,
  makeSelection,
  parseMeta,
  phaseDays,
  readEpisodes,
  readSelection,
  runCalib,
  type CalibPhase,
} from '../src/calib.ts';

const BTC = getSymbol('BTCUSDT');
const DAY = 86_400_000;
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const META = (
  sym: string,
  day: string,
  count: number,
  units = sym === 'BTCUSDT' ? '0.01' : '0.001',
) =>
  `format|1\nsymbol|${sym}|${sym === 'BTCUSDT' ? 1 : 2}|${units}|0.001|10\nstatus|${day}|ok|10000|${Date.parse(day) + DAY}|x\ncount|${count}\n`;
const BASE: Record<string, { px: number; dec: number }> = {
  BTCUSDT: { px: 9_000_000, dec: 2 },
  ETHUSDT: { px: 3_000_000, dec: 3 },
};

/** Trades 29.11.–7.12. (alle 10 s, Preis pendelt um 100 Einheiten; je Tag ab 6 h + 2 min eine Stufe höher bis 9 h). */
function trades(dataDir: string): void {
  const head =
    'agg_trade_id,price,quantity,first_trade_id,last_trade_id,transact_time,is_buyer_maker';
  for (const sym of ['BTCUSDT', 'ETHUSDT']) {
    const { px: P, dec } = BASE[sym]!;
    let a = 1;
    for (let d = Date.UTC(2026, 10, 29); d <= Date.UTC(2026, 11, 7); d += DAY) {
      const rows: string[] = [];
      for (let t = d; t < d + DAY; t += 10_000) {
        const up = t >= d + 6 * 3_600_000 + 120_000 && t < d + 9 * 3_600_000 ? 2000 : 0;
        const px = P + up + ((t / 10_000) % 2 ? 100 : 0);
        rows.push(`${a},${(px / 10 ** dec).toFixed(dec)},0.100,${a},${a},${t},${a % 2 === 0}`);
        a++;
      }
      putVisionFile(
        dataDir,
        `futures/um/daily/aggTrades/${sym}/${sym}-aggTrades-${iso(d)}.zip`,
        [head, ...rows].join('\n') + '\n',
      );
    }
  }
}

/** Episoden eines Symbol-Tags: Ereignis 6 h (N = 900 ≥ V0 = 500, G ≥ V0), Kontrolle A 12 h, ungültiges 13 h. */
function episodes(epDir: string, sym: string, day: string): void {
  const P = BASE[sym]!.px;
  const D = Date.parse(`${day}T00:00:00Z`);
  const t1 = D + 6 * 3_600_000;
  const t2 = D + 12 * 3_600_000;
  const eps = [
    `${t1},${t1 + 2000},1,${P},1000,500,400,0,5,0`,
    `${t2},${t2 + 2000},1,${P},1000,1000,0,0,5,0`,
    `${t2 + 3_600_000},${t2 + 3_600_500},2,${P},1000,500,400,0,5,1`,
  ];
  writeFileSync(
    join(epDir, `${sym}-${day}.episodes.csv.gz`),
    gzipSync([EPISODE_HEADER, ...eps].join('\n') + '\n'),
  );
  writeFileSync(join(epDir, `${sym}-${day}.meta.txt`), META(sym, day, eps.length));
}

function setup(days: readonly string[]) {
  const root = tmpDir('ofb-calib-');
  const dataDir = join(root, 'data');
  const epDir = join(root, 'ep');
  mkdirSync(epDir, { recursive: true });
  trades(dataDir);
  for (const d of days) for (const s of ['BTCUSDT', 'ETHUSDT']) episodes(epDir, s, d);
  return { root, dataDir, epDir };
}

const run = (
  s: ReturnType<typeof setup>,
  phase: CalibPhase,
  out: string,
  more: { selectionFile?: string; rerun?: boolean; now?: number } = {},
) =>
  runCalib({
    episodesDir: s.epDir,
    outDir: join(s.root, out),
    phase,
    reps: 200,
    // Protokoll im Testverzeichnis (nie im echten ~/.cache)
    protocolFile: join(s.root, 'state/refill-calib-protocol.jsonl'),
    trades: { dataDir: s.dataDir, workDir: join(s.root, 'work'), download: false },
    ...more,
  });

describe('Exportdateien', () => {
  it('Metadatei: Format, Einheiten, Zähler, Lücken', () => {
    const DS = '2026-12-03';
    const m = parseMeta(
      META('BTCUSDT', DS, 3).replace('count|', 'gap|1|2|book_invalid\ncount|'),
      BTC,
      DS,
    );
    expect(m).toMatchObject({
      state: 'ok',
      count: 3,
      gaps: [{ from: 1, to: 2, reason: 'book_invalid' }],
    });
    expect(() => parseMeta(META('BTCUSDT', DS, 3, '0.1'), BTC, DS)).toThrow(/Einheiten/);
    expect(() =>
      parseMeta(META('BTCUSDT', DS, 3).replace('format|1', 'format|2'), BTC, DS),
    ).toThrow(/Format/);
    expect(() => parseMeta(META('BTCUSDT', DS, 3).replace(/count\|3\n/, ''), BTC, DS)).toThrow(
      /unvollständig/,
    );
    expect(() => parseMeta(META('BTCUSDT', '2026-12-04', 3), BTC, DS)).toThrow(/gehört/);
  });
  it('Episoden: Kopfzeile, Sortierung, NULL-Felder', async () => {
    const dir = tmpDir('ofb-calib-ep-');
    const f = join(dir, 'x.csv.gz');
    writeFileSync(f, gzipSync(`${EPISODE_HEADER}\n1,2,1,10,5,,,,1,256\n3,4,2,10,5,1,1,0,1,0\n`));
    const r = await readEpisodes(f);
    expect(r.rows).toBe(2);
    expect(r.eps[0]).toMatchObject({ v0: null, v1: null, x10: null, flags: 256 });
    writeFileSync(f, gzipSync(`t0,x\n1,2\n`));
    await expect(readEpisodes(f)).rejects.toThrow(/Kopfzeile/);
    writeFileSync(f, gzipSync(`${EPISODE_HEADER}\n3,4,2,10,5,1,1,0,1,0\n1,2,1,10,5,,,,1,256\n`));
    await expect(readEpisodes(f)).rejects.toThrow(/sortiert/);
  });
  it('Phasen und ihre Tage', () => {
    expect(phaseDays('tune')).toEqual(CALIB_TUNE_DAYS);
    expect(phaseDays('tech')).toEqual(CALIB_TUNE_DAYS);
    expect(phaseDays('test')).toEqual(CALIB_TEST_DAYS);
    expect(phaseDays('followup')).toHaveLength(14);
  });
});

describe('Lauf', () => {
  it('Blindlauf: nur Einstelltage, nur Anzahlen; von Prüftagen nur das Vorhandensein', async () => {
    const s = setup(['2026-12-03', '2026-12-04']);
    const r = await run(s, 'tech', 'tech');
    expect(r.code).toBe(EXIT.OK);
    const rep = readFileSync(join(s.root, 'tech/report.md'), 'utf8');
    expect(rep).toContain('Blindlauf');
    expect(rep).not.toContain('Haltquote');
    expect(rep).not.toContain('2026-12-04 |'); // keine Zeile für den Prüftag
    expect(rep).toContain('Prüf-/Nachmessungs-Symbol-Tage vorhanden: 2 von 36');
    const t = JSON.parse(readFileSync(join(s.root, 'tech/tech.json'), 'utf8')).symDays[0];
    expect(t.episodes).toBe(3);
    expect(t.invalid).toBe(1);
    for (const c of calibCells()) {
      expect(t.cells[c.id].ev).toBe(c.nK === 1 ? 1 : 0); // 900 < 2 · 500
      expect(t.cells[c.id].a).toBe(1);
    }
    expect(existsSync(join(s.root, 'state/refill-calib-protocol.jsonl'))).toBe(false);
  });

  it('tune: bekanntes Ereignis hält, Auswahldatei mit Prüfsumme, deterministisch; unvollständig → nicht auswertbar', async () => {
    const s = setup(CALIB_TUNE_DAYS);
    const a = await run(s, 'tune', 'a');
    const b = await run(s, 'tune', 'b');
    const ca = readFileSync(join(s.root, 'a/cells.csv'), 'utf8');
    expect(ca).toBe(readFileSync(join(s.root, 'b/cells.csv'), 'utf8'));
    const lines = ca.trim().split('\n');
    expect(lines).toHaveLength(1 + 24 * 3);
    // Zelle mit k = 1, 15 min: 8 Ereignisse (je Symbol-Tag eins), alle Halt; A offen (kein Vergleich)
    const row = lines.find((l) => l.startsWith('s0.001-v0.1-k1-x0.5,15,'))!.split(',');
    expect(row[2]).toBe('8');
    expect(row[5]).toBe('1');
    // zu wenige Ereignisse → keine Zelle wählbar
    expect(a.code).toBe(EXIT.NO_STANDARD);
    expect(b.code).toBe(EXIT.NO_STANDARD);
    const sel = JSON.parse(readFileSync(join(s.root, 'a/selection.json'), 'utf8'));
    expect(sel).toMatchObject({ version: CALIB_VERSION, cell: null });
    expect(() => readSelection(join(s.root, 'a/selection.json'))).toThrow(/keine Zelle/);
    // ein Einstelltag fehlt → nicht auswertbar
    rmSync(join(s.epDir, 'ETHUSDT-2026-12-01.episodes.csv.gz'));
    expect((await run(s, 'tune', 'c')).code).toBe(EXIT.NOT_EVALUABLE);
  });

  it('test: nur mit Auswahldatei, genau einmal (Protokoll), --rerun sichtbar; fehlende Tage → nicht auswertbar', async () => {
    const s = setup(CALIB_TEST_DAYS);
    const cell = calibCells()[1]!.id;
    const selFile = join(s.root, 'selection.json');
    writeFileSync(
      selFile,
      JSON.stringify(
        makeSelection({
          version: CALIB_VERSION,
          cell,
          reason: 'Test',
          days: [...CALIB_TUNE_DAYS],
          inputs: {},
          constantsSha256: constantsSha256(),
        }),
      ),
    );
    await expect(run(s, 'test', 'x')).rejects.toThrow(/--selection/);
    // Konstanten geändert ohne neue Fassung → Abbruch
    const wrong = makeSelection({
      version: CALIB_VERSION,
      cell,
      reason: 'Test',
      days: [],
      inputs: {},
      constantsSha256: 'x',
    });
    writeFileSync(join(s.root, 'wrong.json'), JSON.stringify(wrong));
    await expect(
      run(s, 'test', 'x', { selectionFile: join(s.root, 'wrong.json') }),
    ).rejects.toThrow(/Konstanten/);
    // zuerst „nicht auswertbar" (3 von 8 fehlen): verbraucht den Lauf nicht
    const moved: string[] = [];
    for (const [sym, day] of [
      ['BTCUSDT', '2026-12-04'],
      ['ETHUSDT', '2026-12-04'],
      ['ETHUSDT', '2026-12-05'],
    ]) {
      const f = join(s.epDir, `${sym}-${day}.episodes.csv.gz`);
      renameSync(f, `${f}.weg`);
      moved.push(f);
    }
    const ne = await run(s, 'test', 't0', { selectionFile: selFile });
    expect(ne.code).toBe(EXIT.NOT_EVALUABLE);
    expect(readFileSync(join(s.root, 't0/report.md'), 'utf8')).toContain('Nicht auswertbar');
    for (const f of moved) renameSync(`${f}.weg`, f);
    const first = await run(s, 'test', 't1', { selectionFile: selFile });
    expect(first.code).toBe(EXIT.NO_STANDARD); // zu wenige Ereignisse/Kontrollen
    const rep = readFileSync(join(s.root, 't1/report.md'), 'utf8');
    expect(rep).toContain(`Zelle aus der Auswahldatei: \`${cell}\``);
    expect(rep).toContain('Erster Lauf');
    expect(rep).toMatch(/\| Anzahl \| nein \|/);
    expect(rep).toMatch(/\| Kontrollen \| nein \|/);
    await expect(run(s, 'test', 't2', { selectionFile: selFile })).rejects.toThrow(
      /schon gerechnet/,
    );
    const again = await run(s, 'test', 't3', { selectionFile: selFile, rerun: true });
    expect(again.code).toBe(EXIT.NO_STANDARD);
    expect(readFileSync(join(s.root, 't3/report.md'), 'utf8')).toContain('WIEDERHOLUNG: 2. Lauf');
    const proto = readFileSync(join(s.root, 'state/refill-calib-protocol.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(proto.map((l) => [l.result, l.rerun])).toEqual([
      ['not_evaluable', false],
      ['no_standard', false],
      ['no_standard', true],
    ]);
    // ein anderes Export-/Ausgabeverzeichnis umgeht das Protokoll nicht (fester Ort, Schlüssel Fassung + Phase)
    const copy = join(s.root, 'ep2');
    cpSync(s.epDir, copy, { recursive: true });
    await expect(
      run({ ...s, epDir: copy }, 'test', 't5', { selectionFile: selFile }),
    ).rejects.toThrow(/schon gerechnet/);
    // veränderte Auswahldatei
    const tampered = JSON.parse(readFileSync(selFile, 'utf8'));
    tampered.cell = calibCells()[2]!.id;
    writeFileSync(join(s.root, 'bad.json'), JSON.stringify(tampered));
    await expect(
      run(s, 'test', 'x', { selectionFile: join(s.root, 'bad.json'), rerun: true }),
    ).rejects.toThrow(/Prüfsumme/);
  });

  it('Nachmessung: fester Zeitraum 8.–21.12., fehlende Tage zählen gegen §7.3', async () => {
    const s = setup(['2026-12-08', '2026-12-09']);
    const selFile = join(s.root, 'selection.json');
    writeFileSync(
      selFile,
      JSON.stringify(
        makeSelection({
          version: CALIB_VERSION,
          cell: calibCells()[0]!.id,
          reason: 'Test',
          days: [],
          inputs: {},
          constantsSha256: constantsSha256(),
        }),
      ),
    );
    await expect(
      run(s, 'followup', 'f', { selectionFile: selFile, now: Date.UTC(2026, 11, 21, 23) }),
    ).rejects.toThrow(/erst ab 2026-12-22/);
    const r = await run(s, 'followup', 'f', {
      selectionFile: selFile,
      now: Date.UTC(2026, 11, 22),
    });
    expect(r.code).toBe(EXIT.NOT_EVALUABLE);
    expect(readFileSync(join(s.root, 'f/report.md'), 'utf8')).toContain(
      'Symbol-Tage vorhanden: 4 von 28',
    );
  });

  it('Zähler der Metadatei muss zur Episodendatei passen', async () => {
    const s = setup(['2026-12-03']);
    writeFileSync(join(s.epDir, 'BTCUSDT-2026-12-03.meta.txt'), META('BTCUSDT', '2026-12-03', 99));
    // Metadatei mit falschem Zähler gilt als vorhanden, der Lauf bricht beim Lesen ab
    await expect(run(s, 'tech', 'x')).rejects.toThrow(/Metadatei sagt 99/);
  });
});

describe('Placebo über den echten Ablauf (verkleinert; voll: apps/refill/scripts/calib-placebo.ts)', () => {
  it('zufällig zugeteilter Nachschub auf Irrfahrt-Tagen: Δ_A und Δ_B nahe 0 in allen Horizonten', () => {
    const r = runPlacebo({ days: 120 });
    for (const c of r.cells)
      for (const h of c.horizons) {
        expect(h.cmp.nEvents).toBeGreaterThan(1000);
        expect(Math.abs(h.cmp.rateEv! - 0.5)).toBeLessThan(0.02);
        // verkleinert: höchstens 3 Standardfehler (voller Lauf: |Δ| ≤ 1,5 pp, Bericht)
        expect(Math.abs(h.cmp.deltaA!)).toBeLessThan(3 * h.seA + 0.002);
        expect(Math.abs(h.cmp.deltaB!)).toBeLessThan(3 * h.seB + 0.002);
      }
  });
});
