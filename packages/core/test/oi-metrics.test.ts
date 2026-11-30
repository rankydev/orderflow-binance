// Parser der metrics-Archivdateien (Etappe B2a): Kopf, Symbol, Raster, Skala, Duplikate, Lücken.
import { describe, expect, it } from 'vitest';
import {
  canonDecimal,
  classifyTimeRef,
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
});
