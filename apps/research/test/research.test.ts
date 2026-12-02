// Forschungsbasis (Setup-Labor LAB-1): research prepare über die Importer-Pipeline auf dem
// synthetischen Archiv der Importer-Tests, Ausschlussregeln, Tagesprofil-Level, Tail-Fill-Vergleich.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { getSymbol, parseDay } from '@orderflow/core';
import { Importer } from '@orderflow/importer';
import { describe, expect, it } from 'vitest';
import { putVisionFile, tmpDir } from '../../importer/test/helpers.ts';
import { archive } from '../../importer/test/synth.ts';
import { assess, vpLevels, type ResearchDay } from '../src/day.ts';
import { compareProfiles, TRADES_HEADER, tradesProfile } from '../src/tailfill.ts';
import { dayFile, ResearchWriter, symbolDir, type ManifestLine } from '../src/writer.ts';

const BTC = getSymbol('BTCUSDT');

async function prepare(dataDir: string, from: string, to: string) {
  const out = tmpDir('research-');
  const logs: string[] = [];
  const writer = new ResearchWriter(out, BTC, (s) => logs.push(s));
  await writer.open();
  try {
    await new Importer({
      dataDir,
      spec: BTC,
      firstDay: parseDay(from),
      lastDay: parseDay(to),
      prefer: 'monthly',
      neighbours: true,
      writer,
      importerVersion: 'test',
      sidecar: false,
      force: true,
      log: () => {},
    }).run();
  } finally {
    await writer.close();
  }
  const manifest = readFileSync(join(symbolDir(out, 'BTCUSDT'), 'manifest.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as ManifestLine);
  const read = (day: string) => {
    const raw = gunzipSync(readFileSync(dayFile(out, 'BTCUSDT', day))).toString('utf8');
    return { raw, d: JSON.parse(raw) as ResearchDay };
  };
  return { out, logs, manifest, read, writer };
}

describe('research prepare (synthetisch, Regime B)', () => {
  it('schreibt je Tag eine Datei mit Prüfsumme; Ränder entschieden; Inhalt passt zu den Quellen', async () => {
    const dir = archive({ monthly: true });
    const { manifest, read } = await prepare(dir, '2026-09-10', '2026-09-12');
    expect(manifest.map((m) => [m.day, m.usable, m.edge0Pending || m.edge1439Pending])).toEqual([
      ['2026-09-10', true, false],
      ['2026-09-11', true, false],
      ['2026-09-12', true, false],
    ]);
    for (const m of manifest) {
      const { raw, d } = read(m.day);
      expect(createHash('sha256').update(raw).digest('hex')).toBe(m.sha256);
      expect(d.regime).toBe('B');
      expect(d.quality.counts.mismatch + d.quality.counts.missing).toBe(0);
      expect(d.cls).toHaveLength(1440);
      expect(d.kline.o.every((x) => x !== null)).toBe(true);
      // Volumen: Klines = aggTrades = Tagesprofil (synthetisch ohne Tail-Verlust)
      const kv = (d.kline.v as number[]).reduce((a, b) => a + b, 0);
      const av =
        d.agg.buy.reduce<number>((a, b) => a + (b ?? 0), 0) +
        d.agg.sell.reduce<number>((a, b) => a + (b ?? 0), 0);
      const pv = d.vp.buy.reduce((a, b) => a + b, 0) + d.vp.sell.reduce((a, b) => a + b, 0);
      expect(av).toBe(kv);
      expect(pv).toBe(kv);
      expect(d.units.vpRowPx).toBe(1000);
      expect(d.vp.px.every((p) => p % 1000 === 0)).toBe(true);
      expect(m.aggSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(d.quality.tailLossPct).toBe(0);
      expect(m.tailLossPct).toBe(0);
    }
  });

  it('ist deterministisch: zwei Läufe → gleiche Inhalts- und Datei-Prüfsummen', async () => {
    const dir = archive({ monthly: true });
    const a = await prepare(dir, '2026-09-10', '2026-09-12');
    const b = await prepare(dir, '2026-09-10', '2026-09-12');
    const h = (m: ManifestLine[]) => m.map((x) => [x.day, x.sha256, x.fileSha256]);
    expect(h(b.manifest)).toEqual(h(a.manifest));
  });

  it('tailLossPct: fehlende aggTrades-Menge relativ zur Kline', async () => {
    const dir = archive({ monthly: true, dropAggMinute: { day: '2026-09-11', minute: 500 } });
    const { read } = await prepare(dir, '2026-09-10', '2026-09-12');
    const { d } = read('2026-09-11');
    const kv = (d.kline.v as number[]).reduce((x, y) => x + y, 0);
    expect(d.quality.tailLossPct).toBeCloseTo(((d.kline.v[500] as number) / kv) * 100, 10);
  });

  it('missing-Minute im Abgleich → Tag ausgeschlossen mit Grund', async () => {
    const dir = archive({ monthly: true, dropAggMinute: { day: '2026-09-11', minute: 500 } });
    const { manifest } = await prepare(dir, '2026-09-10', '2026-09-12');
    const bad = manifest.find((m) => m.day === '2026-09-11')!;
    expect(bad.usable).toBe(false);
    expect(bad.excluded.join(' ')).toMatch(/missing-Minute/);
    expect(manifest.filter((m) => m.usable).map((m) => m.day)).toEqual([
      '2026-09-10',
      '2026-09-12',
    ]);
  });

  it('erster Tag ohne Vortag (Bereich ein Tag): Minute 0 offen, genau einmal geschrieben', async () => {
    const dir = archive({ monthly: true });
    const { manifest } = await prepare(dir, '2026-09-01', '2026-09-01');
    expect(manifest.map((m) => [m.day, m.usable])).toEqual([['2026-09-01', true]]);
  });

  it('Abbruch: offene Tage werden verworfen, nicht geschrieben', async () => {
    const out = tmpDir('research-');
    const w = new ResearchWriter(out, BTC);
    await w.open();
    // ein offener Tag ohne entschiedenen Rand, dann Abbruch
    (w as unknown as { pending: Map<number, unknown> }).pending.set(parseDay('2026-09-01'), {});
    expect(w.discard()).toEqual(['2026-09-01']);
    await w.close();
    expect(w.written).toEqual([]);
  });

  it('letzter Tag ohne Folgetag: Rand offen, trotzdem geschrieben', async () => {
    const dir = archive({ monthly: true });
    const { manifest } = await prepare(dir, '2026-09-29', '2026-09-30');
    expect(manifest.map((m) => [m.day, m.edge0Pending, m.edge1439Pending])).toEqual([
      ['2026-09-29', false, false],
      ['2026-09-30', false, true],
    ]);
  });
});

function day(o: Partial<ResearchDay> & { cls?: number[] }): ResearchDay {
  const d = {
    symbol: 'BTCUSDT',
    day: '2025-02-01',
    regime: 'A',
    quality: {
      counts: { exact: 0, shift: 0, mismatch: 0, missing: 0, edge_pending: 0 },
      klineMissing: 0,
      aggMinutes: 1440,
      tailLossPct: 0,
      extraBad: [],
      edge0Pending: false,
      edge1439Pending: false,
    },
    cls: new Array<number>(1440).fill(1),
    usable: false,
    excluded: [],
    ...o,
  } as unknown as ResearchDay;
  assess(d);
  return d;
}

describe('Ausschlussregeln', () => {
  const mism = () => {
    const c = new Array<number>(1440).fill(1);
    c[10] = 3;
    return c;
  };
  it('Regime A: mismatch erlaubt; Regime B: ausgeschlossen', () => {
    expect(day({ cls: mism() }).usable).toBe(true);
    const b = day({ cls: mism(), regime: 'B', day: '2026-07-01' });
    expect(b.usable).toBe(false);
    expect(b.excluded).toEqual(['1 mismatch-Minute(n) in Regime B']);
  });
  it('Kline-Lücke > 1 Minute, aggId-Loch, bekannter Kline-Defekt', () => {
    const q = (k: number, extraBad: string[] = []) => ({
      counts: { exact: 0, shift: 0, mismatch: 0, missing: 0, edge_pending: 0 },
      klineMissing: k,
      aggMinutes: 1440,
      tailLossPct: 0,
      extraBad,
      edge0Pending: false,
      edge1439Pending: false,
    });
    expect(day({ quality: q(1) }).usable).toBe(true);
    expect(day({ quality: q(2) }).excluded).toEqual(['2 Kline-Minuten fehlen']);
    expect(day({ quality: q(0, ['3 aggId-Löcher']) }).usable).toBe(false);
    expect(day({ day: '2025-03-10' }).excluded[0]).toMatch(/Lücke in der Kline-Quelle/);
    expect(day({ day: '2025-03-10', symbol: 'ETHUSDT' }).usable).toBe(true);
    expect(day({ day: '2025-01-14', symbol: 'ETHUSDT' }).usable).toBe(false);
  });
  it('Randminute offen zählt, schließt aber nicht aus', () => {
    const c = new Array<number>(1440).fill(1);
    c[1439] = 4;
    const d = day({ cls: c });
    expect(d.quality.edge1439Pending).toBe(true);
    expect(d.quality.edge0Pending).toBe(false);
    expect(d.usable).toBe(true);
  });
});

describe('Tagesprofil-Level und Tail-Fill-Vergleich', () => {
  it('vpLevels: dichte Zeilen, POC, Value Area 70 %', () => {
    const vp = { px: [1000, 3000, 4000], buy: [10, 50, 5], sell: [0, 30, 5] };
    // Zeilen 1000, 2000 (leer), 3000, 4000: Volumen 10, 0, 80, 10 → POC 3000, VA 3000…3000? 80 % ≥ 70 %
    expect(vpLevels(vp, 1000)).toEqual({ poc: 3000, val: 3000, vah: 3000, total: 100 });
    expect(vpLevels({ px: [], buy: [], sell: [] }, 1000).poc).toBeNull();
  });

  it('tradesProfile liest einen trades-Dump; compareProfiles beziffert die Abweichung', async () => {
    const dir = tmpDir('trades-');
    const t0 = parseDay('2025-01-03') * 86_400_000;
    const lines = [
      TRADES_HEADER,
      `1,96967.6,0.010,969.676,${t0 + 14},false`,
      `2,96967.6,0.002,193.9352,${t0 + 15},true`,
      `3,96962.0,0.100,9696.2,${t0 + 16},false`,
      `4,96990.0,0.001,96.99,${t0 + 17},true`,
    ];
    const path = putVisionFile(
      dir,
      'futures/um/daily/trades/BTCUSDT/BTCUSDT-trades-2025-01-03.zip',
      lines.join('\n') + '\n',
    );
    const { profile, trades, ids } = await tradesProfile(path, BTC, parseDay('2025-01-03'), 1000);
    expect(trades).toBe(4);
    expect(ids).toEqual({ gaps: 0, missing: 0, maxGap: 0, nonAscending: 0 });
    // 96967.6 / 96962.0 → Zeile 9696000 (96960 $), 96990.0 → 9699000
    expect(profile).toEqual({ px: [9696000, 9699000], buy: [110, 0], sell: [2, 1] });
    const d = {
      symbol: 'BTCUSDT',
      day: '2025-01-03',
      regime: 'A',
      units: { vpRowPx: 1000 },
      vp: { px: [9696000, 9699000], buy: [100, 0], sell: [2, 1] }, // ein Tail-Fill (10 Lots) fehlt
      kline: { v: [113, null] },
      quality: { tailLossPct: (10 / 113) * 100 },
    } as unknown as ResearchDay;
    const r = compareProfiles(d, profile, trades, ids);
    expect(r.reference).toBe('dump=kline');
    expect(r.klineVol).toBe(113);
    expect(r.aggVol).toBe(103);
    expect(r.tradesVol).toBe(113);
    expect(r.missingPct).toBeCloseTo((10 / 113) * 100, 10);
    expect(r.rowsDiffer).toBe(1);
    expect(r.shiftRows).toEqual({ poc: 0, val: 0, vah: 0 });
  });

  it('Dump mit ID-Lücke und weniger Volumen als die Kline: Referenz unvollständig', async () => {
    const dir = tmpDir('trades-');
    const t0 = parseDay('2026-11-23') * 86_400_000;
    const path = putVisionFile(
      dir,
      'futures/um/daily/trades/BTCUSDT/BTCUSDT-trades-2026-11-23.zip',
      [
        TRADES_HEADER,
        `10,96967.6,0.010,1,${t0 + 1},false`,
        `11,96967.6,0.010,1,${t0 + 2},false`,
        `15,96967.6,0.010,1,${t0 + 3},true`, // IDs 12–14 fehlen im Dump
      ].join('\n') + '\n',
    );
    const { profile, trades, ids } = await tradesProfile(path, BTC, parseDay('2026-11-23'), 1000);
    expect(ids).toEqual({ gaps: 1, missing: 3, maxGap: 3, nonAscending: 0 });
    const d = {
      symbol: 'BTCUSDT',
      day: '2026-11-23',
      regime: 'B',
      units: { vpRowPx: 1000 },
      vp: { px: [9696000], buy: [50], sell: [10] }, // aggTrades vollständig
      kline: { v: [60] },
      quality: { tailLossPct: 0 },
    } as unknown as ResearchDay;
    const r = compareProfiles(d, profile, trades, ids);
    expect(r.reference).toBe('dump-incomplete');
    expect(r.missingPct).toBeLessThan(0);
    expect(r.dumpVsKlinePct).toBeCloseTo(50, 10);
  });

  it('tradesProfile verwirft Zeiten außerhalb des Tages', async () => {
    const dir = tmpDir('trades-');
    const path = putVisionFile(
      dir,
      'futures/um/daily/trades/BTCUSDT/BTCUSDT-trades-2025-01-03.zip',
      `${TRADES_HEADER}\n1,1.0,0.001,1,${parseDay('2025-01-04') * 86_400_000},false\n`,
    );
    await expect(tradesProfile(path, BTC, parseDay('2025-01-03'), 1000)).rejects.toThrow(
      /außerhalb/,
    );
  });
});
