// Parser der metrics-Archivdateien (Etappe B2a): Kopf, Symbol, Raster, Skala, Duplikate, Lücken.
import { describe, expect, it } from 'vitest';
import {
  canonDecimal,
  classifyTimeRef,
  resolveConflicts,
  getSymbol,
  METRICS_HEADER,
  MetricsError,
  OI_SLOTS_PER_DAY,
  parseCreateTime,
  parseDay,
  parseMetricsCsv,
  slotRanges,
} from '../src/index.ts';

const BTC = getSymbol('BTCUSDT');
const DAY = parseDay('2025-01-01');
const T0 = DAY * 86_400_000;
const HEAD = METRICS_HEADER.join(',');

const time = (i: number) => new Date(T0 + i * 300_000).toISOString().slice(0, 19).replace('T', ' ');
const line = (
  i: number,
  oi = '91327.1500000000000000',
  ratios = '1.84441239,2.09919800,1.87250194,1.12646100',
) => `${time(i)},BTCUSDT,${oi},8572678650.7700000000000000,${ratios}`;
const file = (rows: string[], head = HEAD) => [head, ...rows].join('\n') + '\n';
const full = () => Array.from({ length: 288 }, (_, i) => line(i, `${91000 + i}.0010000000000000`));

describe('parseMetricsCsv', () => {
  it('vollständiger Tag, unsortiert (00:00 am Ende, wie im Archiv) → sortiert, exakt', () => {
    const rows = full();
    rows.push(rows.shift()!);
    const r = parseMetricsCsv(file(rows), BTC, DAY);
    expect(r.rows).toHaveLength(OI_SLOTS_PER_DAY);
    expect(r.missingSlots).toBe(0);
    expect(r.dupIdentical + r.dupConflict).toBe(0);
    expect(r.rows[0]).toEqual({
      ts: T0,
      oi: 91_000_001, // 91000.001 BTC in Lots (0,001)
      oiVal: '8572678650.77',
      topAcc: '1.84441239',
      topPos: '2.099198',
      acc: '1.87250194',
      taker: '1.126461',
    });
    expect(r.rows.every((x, i) => x.ts === T0 + i * 300_000)).toBe(true);
  });

  it('CRLF und BOM werden toleriert', () => {
    const t = '﻿' + [HEAD, line(0), line(1)].join('\r\n') + '\r\n';
    expect(parseMetricsCsv(t, BTC, DAY).rows).toHaveLength(2);
  });

  it('identische Duplikate werden verworfen und gezählt', () => {
    const r = parseMetricsCsv(file([line(3), line(1), line(3), line(3)]), BTC, DAY);
    expect(r.rows.map((x) => x.ts)).toEqual([T0 + 300_000, T0 + 900_000]);
    expect(r.dupIdentical).toBe(2);
    expect(r.dupConflict).toBe(0);
    // Gleichheit über den kanonischen Wert: abschließende Nullen unerheblich
    const r2 = parseMetricsCsv(file([line(3, '1.5'), line(3, '1.500000')]), BTC, DAY);
    expect(r2.dupIdentical).toBe(1);
  });

  it('widersprüchliche Duplikate: die erste Zeile in Dateireihenfolge gilt, gezählt mit Werten', () => {
    const r = parseMetricsCsv(file([line(2, '2.000'), line(5), line(2, '3.000')]), BTC, DAY);
    expect(r.dupConflict).toBe(1);
    expect(r.rows.find((x) => x.ts === T0 + 600_000)!.oi).toBe(2000);
    expect(r.conflicts[0]!.dropped.oi).toBe(3000);
    // umgekehrte Reihenfolge → anderer Gewinner (deterministisch nach Reihenfolge)
    const r2 = parseMetricsCsv(file([line(2, '3.000'), line(2, '2.000')]), BTC, DAY);
    expect(r2.rows[0]!.oi).toBe(3000);
  });

  it('fehlende Slots werden gezählt und als Bereiche geliefert', () => {
    const rows = full().filter((_, i) => i < 10 || i > 12);
    const r = parseMetricsCsv(file(rows.slice(0, -1)), BTC, DAY);
    expect(r.missingSlots).toBe(4);
    expect(slotRanges(r.missing)).toEqual([
      [T0 + 10 * 300_000, T0 + 12 * 300_000],
      [T0 + 287 * 300_000, T0 + 287 * 300_000],
    ]);
  });

  it('„0E-16" (Null im Archiv) = fehlender Messwert: Zeile ungültig, Slot fehlt, gezählt', () => {
    const r = parseMetricsCsv(
      file([
        line(0),
        `${time(1)},BTCUSDT,0E-16,0E-16,1.7,2.3,1.6,0.46`,
        `${time(2)},BTCUSDT,92714.6150000000000000,0E-16,1.9,1.4,1.8,0.6`,
        `${time(3)},BTCUSDT,0E-16,0E-16,,,,1.33937400`,
        `${time(4)},BTCUSDT,0E-16,0E-16,1,1,1,1`,
        line(4), // gültige Zeile für denselben Slot gewinnt
      ]),
      BTC,
      DAY,
    );
    expect(r.rows.map((x) => x.ts)).toEqual([T0, T0 + 4 * 300_000]);
    expect(r.invalid).toEqual([1, 2, 3, 4].map((i) => T0 + i * 300_000));
    expect(r.missingSlots).toBe(288 - 2);
    expect(r.dupConflict).toBe(0);
    // Exponent nur für Null
    expect(() => parseMetricsCsv(file([line(0, '1E-16')]), BTC, DAY)).toThrow(MetricsError);
    expect(canonDecimal('0E-8', 'x')).toBe('0');
  });

  it('leere Verhältnisfelder → null', () => {
    const r = parseMetricsCsv(file([line(0, '1', ',,,')]), BTC, DAY);
    expect(r.rows[0]).toMatchObject({ topAcc: null, topPos: null, acc: null, taker: null });
  });

  it('falsche Skala (Nicht-Null-Stelle jenseits qty_decimals) verwirft die Datei', () => {
    expect(() =>
      parseMetricsCsv(file([line(0), line(1, '91327.1505000000000000')]), BTC, DAY),
    ).toThrow(/Zeile 3: sum_open_interest.*Nachkommastellen/);
  });

  it('kaputter Kopf, fehlender Kopf, leere Datei', () => {
    expect(() => parseMetricsCsv(file([line(0)], HEAD.replace('symbol', 'sym')), BTC, DAY)).toThrow(
      MetricsError,
    );
    expect(() => parseMetricsCsv([line(0)].join('\n'), BTC, DAY)).toThrow(/Kopfzeile/);
    expect(() => parseMetricsCsv(file([line(0)], HEAD + ',extra'), BTC, DAY)).toThrow(/Kopfzeile/);
    expect(() => parseMetricsCsv('', BTC, DAY)).toThrow(/Kopfzeile|leer/);
  });

  it('fremdes Symbol, Zeit außerhalb des Tages oder Rasters, Spaltenzahl, Zahlformat', () => {
    expect(() => parseMetricsCsv(file([line(0).replace('BTCUSDT', 'ETHUSDT')]), BTC, DAY)).toThrow(
      /Symbol/,
    );
    expect(() => parseMetricsCsv(file([line(288)]), BTC, DAY)).toThrow(/außerhalb/);
    expect(() => parseMetricsCsv(file([line(-1)]), BTC, DAY)).toThrow(/außerhalb/);
    expect(() =>
      parseMetricsCsv(file([line(0).replace('00:00:00', '00:01:00')]), BTC, DAY),
    ).toThrow(/Raster/);
    expect(() =>
      parseMetricsCsv(file([line(0).replace('00:00:00', '00:00:30')]), BTC, DAY),
    ).toThrow(/Raster/);
    expect(() => parseMetricsCsv(file([line(0) + ',1']), BTC, DAY)).toThrow(/Spalten/);
    expect(() => parseMetricsCsv(file([line(0, '-1')]), BTC, DAY)).toThrow(MetricsError);
    expect(() => parseMetricsCsv(file([line(0, '1e3')]), BTC, DAY)).toThrow(MetricsError);
    expect(() => parseMetricsCsv(file([line(0, '1', 'x,,,')]), BTC, DAY)).toThrow(
      /count_toptrader/,
    );
    expect(() => parseMetricsCsv(file([line(0), '']), BTC, DAY)).toThrow(/leer/);
  });
});

describe('Hilfen', () => {
  it('canonDecimal', () => {
    expect(canonDecimal('8572678650.7700000000000000', 'x')).toBe('8572678650.77');
    expect(canonDecimal('5.000', 'x')).toBe('5');
    expect(canonDecimal('0.50', 'x')).toBe('0.5');
    expect(canonDecimal('007', 'x')).toBe('7');
    expect(() => canonDecimal('.5', 'x')).toThrow();
    expect(() => canonDecimal('5.', 'x')).toThrow();
  });
  it('parseCreateTime streng', () => {
    expect(parseCreateTime('2025-01-01 00:05:00')).toBe(T0 + 300_000);
    expect(() => parseCreateTime('2025-02-30 00:00:00')).toThrow();
    expect(() => parseCreateTime('2025-01-01T00:00:00')).toThrow();
  });
});

describe('classifyTimeRef (Zeitbezug aus dem Mark-Preis)', () => {
  // Mark-Schluss je Minute: Sägezahn, damit sich benachbarte 5-Minuten-Stände unterscheiden
  const mark = (openTime: number) => 90_000 + ((openTime / 60_000) % 37) * 3.25;
  const rowsAt = (shift: number) =>
    Array.from({ length: 288 }, (_, i) => {
      const ts = T0 + i * 300_000;
      const oi = 91_327_150; // Lots
      const price = mark(ts + shift - 60_000); // Stand bei ts + shift
      return {
        ts,
        oi,
        oiVal: ((oi / 1000) * price).toFixed(2),
        topAcc: null,
        topPos: null,
        acc: null,
        taker: null,
      };
    });
  const within = (t: number) => (t >= T0 && t < T0 + 86_400_000 ? mark(t) : undefined);

  it("'at': Wert = OI × Mark-Schluss der Minute vor ts", () => {
    const r = classifyTimeRef(rowsAt(0), BTC, within);
    expect(r.ref).toBe('at');
    expect(r.n).toBe(287); // 00:00 braucht die Minute des Vortags
    expect(r.atExact).toBe(287);
  });
  it("'shifted': Wert = Stand 5 min nach ts", () => {
    const r = classifyTimeRef(rowsAt(300_000), BTC, within);
    expect(r.ref).toBe('shifted');
    expect(r.shiftedExact).toBeGreaterThan(280);
  });
  it("'unclear': passt zu keinem bzw. zu wenige Kurse", () => {
    expect(classifyTimeRef(rowsAt(120_000), BTC, within).ref).toBe('unclear');
    expect(classifyTimeRef(rowsAt(0).slice(0, 40), BTC, within).ref).toBe('unclear');
    expect(classifyTimeRef(rowsAt(0), BTC, () => undefined)).toMatchObject({
      ref: 'unclear',
      n: 0,
    });
  });
  // gemischte Datei: die ersten k Zeilen Stand 5 min später, der Rest 'at'
  const mixed = (k: number) => {
    const a = rowsAt(0);
    const b = rowsAt(300_000);
    return a.map((r, i) => (i < k ? b[i]! : r));
  };
  it('gemischt: höchstens 2 % der vergleichbaren Zeilen nur zur anderen Konvention, sonst unklar', () => {
    // n = 287 (00:00 ohne Vortag); 2 % = 5,74 → 5 erlaubt, 6 nicht (Zeile 0 ist nicht vergleichbar)
    expect(classifyTimeRef(mixed(6), BTC, within)).toMatchObject({
      ref: 'at',
      shiftedOnly: 5,
      other: 5,
    });
    expect(classifyTimeRef(mixed(7), BTC, within)).toMatchObject({
      ref: 'unclear',
      shiftedOnly: 6,
    });
    expect(classifyTimeRef(mixed(58), BTC, within).ref).toBe('unclear'); // ≈ 20 %
    expect(classifyTimeRef(mixed(144), BTC, within).ref).toBe('unclear'); // halb/halb
  });
  it('Zeilen ohne exakten Treffer: näher an der anderen Konvention zählen als fremd, näher an der eigenen nicht', () => {
    const at = rowsAt(0);
    const sh = rowsAt(300_000);
    // Wert um 1e-5 relativ neben dem Stand – passt zu keiner exakt, liegt aber nahe an der jeweiligen Konvention
    const nudge = (r: (typeof at)[number]) => ({
      ...r,
      oiVal: (Number(r.oiVal) * (1 + 1e-5)).toFixed(2),
    });
    const nearOwn = at.map((r, i) => (i % 2 === 1 ? nudge(r) : r)); // ≈ 50 % ungenau, aber 'at'-nah
    expect(classifyTimeRef(nearOwn, BTC, within)).toMatchObject({ ref: 'at', other: 0 });
    expect(classifyTimeRef(nearOwn, BTC, within).nearAt).toBeGreaterThan(140);
    // 5 bzw. 6 von 287 ungenaue Zeilen nahe 'shifted' (Zeile 0 ist nicht vergleichbar)
    const nearOther = (k: number) => at.map((r, i) => (i >= 1 && i <= k ? nudge(sh[i]!) : r));
    expect(classifyTimeRef(nearOther(5), BTC, within)).toMatchObject({
      ref: 'at',
      nearShifted: 5,
      other: 5,
    });
    expect(classifyTimeRef(nearOther(6), BTC, within)).toMatchObject({
      ref: 'unclear',
      nearShifted: 6,
    });
    // weiter als 0,2 bp von beiden entfernt: keine Zeitinformation, zählt nirgends
    const far = (r: (typeof at)[number]) => ({
      ...r,
      oiVal: (Number(r.oiVal) * (1 + 1e-4)).toFixed(2),
    });
    const farOther = at.map((r, i) => (i >= 1 && i <= 20 ? far(sh[i]!) : r));
    expect(classifyTimeRef(farOther, BTC, within)).toMatchObject({
      ref: 'at',
      nearShifted: 0,
      other: 0,
    });
  });

  it('ruhiger Tag: Zeilen, die zu beiden passen, zählen nicht gegen die Konvention', () => {
    // in jeder 3. Zeile ist der Kurs nach 5 min unverändert → diese Zeilen passen zu beiden (≈ 33 %)
    const c = new Map<number, number>();
    for (let t = T0 - 60_000; t < T0 + 86_400_000; t += 60_000) c.set(t, mark(t));
    for (let i = 0; i < 288; i += 3) {
      const ts = T0 + i * 300_000;
      c.set(ts + 240_000, c.get(ts - 60_000)!);
    }
    const rows = Array.from({ length: 288 }, (_, i) => {
      const ts = T0 + i * 300_000;
      return {
        ts,
        oi: 91_327_150,
        oiVal: ((91_327_150 / 1000) * c.get(ts - 60_000)!).toFixed(2),
        topAcc: null,
        topPos: null,
        acc: null,
        taker: null,
      };
    });
    const f = (t: number) => c.get(t);
    const r = classifyTimeRef(rows, BTC, f);
    expect(r.both).toBeGreaterThan(0);
    expect(r).toMatchObject({ ref: 'at', shiftedOnly: 0 });
    expect(r.atOnly + r.both).toBe(r.n);
  });
  it('ganz flacher Tag (alle Zeilen passen zu beiden): nicht entscheidbar → unklar', () => {
    const c = () => 90_000;
    const rows = rowsAt(0).map((r) => ({ ...r, oiVal: ((r.oi / 1000) * 90_000).toFixed(2) }));
    expect(classifyTimeRef(rows, BTC, c)).toMatchObject({ ref: 'unclear', both: 288, atOnly: 0 });
  });
});

describe('resolveConflicts', () => {
  const mark = (t: number) => 90_000 + ((t / 60_000) % 37) * 3.25;
  const row = (ts: number, oi: number, price: number) => ({
    ts,
    oi,
    oiVal: ((oi / 1000) * price).toFixed(2),
    topAcc: null,
    topPos: null,
    acc: null,
    taker: null,
  });
  const ts = T0 + 10 * 300_000;
  const good = row(ts, 91_000_000, mark(ts - 60_000));
  const bad = row(ts, 91_000_500, mark(ts + 120_000));
  const p = (kept: typeof good, dropped: typeof good) => ({
    rows: [kept],
    dataLines: 2,
    dupIdentical: 0,
    dupConflict: 1,
    conflicts: [{ ts, kept, dropped }],
    invalid: [],
    missingSlots: 287,
    missing: [],
  });
  it('der zum Mark-Preis passende Wert gilt – unabhängig von der Reihenfolge', () => {
    expect(resolveConflicts(p(bad, good), 'at', BTC, mark)[0]).toEqual(good);
    expect(resolveConflicts(p(good, bad), 'at', BTC, mark)[0]).toEqual(good);
  });
  it('keiner passt oder Konvention falsch → Datei verworfen', () => {
    expect(() => resolveConflicts(p(bad, { ...bad, oi: 91_000_700 }), 'at', BTC, mark)).toThrow(
      MetricsError,
    );
    expect(() => resolveConflicts(p(good, bad), 'shifted', BTC, mark)).toThrow(/widersprüchliche/);
  });
});
