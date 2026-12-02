// Funding-Sätze (Setup-Labor LAB-1): Archiv-Parser, REST-Parser, Kanonisierung, Lückenprüfung.
import { describe, expect, it } from 'vitest';
import {
  canonSignedDecimal,
  expectedSettlements,
  FUNDING_HEADER,
  FundingError,
  fundingGaps,
  getSymbol,
  monthRange,
  normalizeRest,
  parseFundingCsv,
  parseFundingRest,
  settlementTs,
  type FundingRow,
} from '../src/index.ts';

const BTC = getSymbol('BTCUSDT');
const HEAD = FUNDING_HEADER.join(',');
const JAN = Date.UTC(2025, 0, 1);
const H8 = 8 * 3_600_000;
const file = (rows: string[]) => [HEAD, ...rows].join('\n') + '\n';
/** volle Januar-Datei 2025 (93 Abrechnungen), calc_time mit kleinem ms-Versatz wie im Archiv */
const jan = (rate = (i: number) => (i % 7 === 0 ? '9.8E-7' : '0.00010000')) =>
  Array.from({ length: 93 }, (_, i) => `${JAN + i * H8 + (i % 3) * 7},8,${rate(i)}`);

describe('canonSignedDecimal', () => {
  it.each([
    ['0.00010000', '0.0001'],
    ['-0.00003076', '-0.00003076'],
    ['9.8E-7', '0.00000098'],
    ['5.9E-7', '0.00000059'],
    ['-1.5E-5', '-0.000015'],
    ['1E3', '1000'],
    ['1.25e+2', '125'],
    ['0E-8', '0'],
    ['-0.000', '0'],
    ['007.50', '7.5'],
    ['93549.66175177', '93549.66175177'],
  ])('%s → %s', (a, b) => expect(canonSignedDecimal(a, 'x')).toBe(b));
  it.each(['', '+1', '1.', '.5', '1e', 'NaN', '1,0', ' 1', '1E1234'])('lehnt %j ab', (a) =>
    expect(() => canonSignedDecimal(a, 'x')).toThrow(FundingError),
  );
});

describe('settlementTs', () => {
  it('rundet auf die volle Stunde (ms-Versatz wie im Archiv)', () => {
    expect(settlementTs(1735689600015)).toBe(1735689600000);
    expect(settlementTs(1735689599990)).toBe(1735689600000);
  });
  it('verwirft mehr als 1 min neben der vollen Stunde', () => {
    expect(() => settlementTs(1735689600000 + 60_001)).toThrow(FundingError);
    expect(settlementTs(1735689600000 + 60_000)).toBe(1735689600000);
  });
});

describe('parseFundingCsv', () => {
  it('liest eine volle Monatsdatei, löst Exponenten auf, zählt sie', () => {
    const p = parseFundingCsv(file(jan()), '2025-01');
    expect(p.rows).toHaveLength(93);
    expect(p.rows.length).toBe(expectedSettlements('2025-01', 8));
    expect(p.rows[0]).toEqual({
      ts: JAN,
      calcTime: JAN,
      rate: '0.00000098',
      intervalH: 8,
      markPrice: null,
    });
    expect(p.rows[1]!.calcTime).toBe(JAN + H8 + 7);
    expect(p.rows[1]!.ts).toBe(JAN + H8);
    expect(p.expNotation).toBe(14);
    expect(fundingGaps(p.rows)).toEqual([]);
  });
  it('sortiert, zählt identische Duplikate und meldet widersprüchliche', () => {
    const r = jan();
    const p = parseFundingCsv(
      file([r[2]!, r[0]!, r[1]!, r[1]!, `${JAN + 2 * H8},8,0.0002`]),
      '2025-01',
    );
    expect(p.rows.map((x) => x.ts)).toEqual([JAN, JAN + H8, JAN + 2 * H8]);
    expect(p.dupIdentical).toBe(1);
    expect(p.dupConflict).toBe(1);
    expect(p.conflicts[0]!.dropped.rate).toBe('0.0002');
  });
  it('erkennt Lücken', () => {
    const r = jan();
    r.splice(10, 2);
    const p = parseFundingCsv(file(r), '2025-01');
    expect(fundingGaps(p.rows)).toEqual([
      { after: JAN + 9 * H8, before: JAN + 12 * H8, missing: 2 },
    ]);
  });
  it.each([
    ['falscher Kopf', 'calc_time,funding_interval_hours,rate\n1735689600000,8,0.0001\n'],
    ['Spaltenzahl', `${HEAD}\n1735689600000,8\n`],
    ['Zeit außerhalb', `${HEAD}\n${Date.UTC(2025, 1, 1)},8,0.0001\n`],
    ['Zeit neben der Stunde', `${HEAD}\n${JAN + 120_000},8,0.0001\n`],
    ['Intervall', `${HEAD}\n${JAN},3,0.0001\n`],
    ['Satz', `${HEAD}\n${JAN},8,abc\n`],
    ['unplausibler Satz', `${HEAD}\n${JAN},8,0.5\n`],
    ['Leerzeile', `${HEAD}\n\n${JAN},8,0.0001\n`],
    ['leer', ''],
  ])('verwirft: %s', (_n, t) => expect(() => parseFundingCsv(t, '2025-01')).toThrow(FundingError));
  it('akzeptiert CRLF und BOM', () => {
    const t = '\uFEFF' + file(jan()).replace(/\n/g, '\r\n');
    expect(parseFundingCsv(t, '2025-01').rows).toHaveLength(93);
  });
});

describe('REST', () => {
  const raw = (t: number, rate = '0.00010000', markPrice = '93549.66175177') => ({
    symbol: 'BTCUSDT',
    fundingTime: t,
    fundingRate: rate,
    markPrice,
    rateType: 'Regular',
  });
  it('parst und ergänzt das Intervall', () => {
    const rows = [JAN + H8 + 1, JAN + 15, JAN + 2 * H8].map((t) => parseFundingRest(raw(t), BTC));
    const n = normalizeRest(rows);
    expect(n.map((r) => [r.ts, r.intervalH])).toEqual([
      [JAN, 8],
      [JAN + H8, 8],
      [JAN + 2 * H8, 8],
    ]);
    expect(n[0]!.markPrice).toBe('93549.66175177');
    expect(n[0]!.calcTime).toBe(JAN + 15);
  });
  it('leerer Mark-Preis (frühe Jahre) → null; fremdes Symbol → Fehler', () => {
    expect(parseFundingRest(raw(JAN, '0.0001', ''), BTC).markPrice).toBeNull();
    expect(() => parseFundingRest({ ...raw(JAN), symbol: 'ETHUSDT' }, BTC)).toThrow(FundingError);
  });
  it('gleicher Satz in Archiv- und REST-Schreibweise ist gleich', () => {
    expect(parseFundingRest(raw(JAN, '0.00000098'), BTC).rate).toBe(
      parseFundingCsv(file([`${JAN},8,9.8E-7`]), '2025-01').rows[0]!.rate,
    );
  });
  it('widersprüchliche Duplikate → Fehler, identische → eine Zeile', () => {
    const a = parseFundingRest(raw(JAN), BTC);
    expect(normalizeRest([a, a])).toHaveLength(1);
    expect(() => normalizeRest([a, { ...a, rate: '0.0002' }])).toThrow(FundingError);
  });
  it('Intervallwechsel und unpassende Abstände', () => {
    const r = (ts: number, intervalH: number | null): FundingRow => ({
      ts,
      calcTime: ts,
      rate: '0',
      intervalH,
      markPrice: null,
    });
    const n = normalizeRest([r(JAN, null), r(JAN + H8, null), r(JAN + H8 + 4 * 3_600_000, null)]);
    expect(n.map((x) => x.intervalH)).toEqual([8, 8, 4]);
    expect(fundingGaps(n)).toEqual([]);
    expect(fundingGaps([r(JAN, 8), r(JAN + 3 * 3_600_000, 8)])).toEqual([
      { after: JAN, before: JAN + 3 * 3_600_000, missing: -1 },
    ]);
  });
});

it('monthRange', () => {
  expect(monthRange('2026-12')).toEqual([Date.UTC(2026, 11, 1), Date.UTC(2027, 0, 1)]);
  expect(() => monthRange('2026-13')).toThrow(FundingError);
});
