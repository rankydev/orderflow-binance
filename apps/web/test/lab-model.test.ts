// Berichtsseite des Setup-Labors (LAB-3): reine Darstellungslogik – Formate, Navigation (nur geprüfte Muster),
// Chart-Sprung nur mit Chartdaten, Filtern/Sortieren der Ereignisliste, laufende Summe (Endwert = Summe der
// Tagesreihe), Auszählen der Verteilung, Fehlertexte der Abrufe.
import type { LabDayJson, LabEventJson } from '@orderflow/core/lab-api';
import { describe, expect, it } from 'vitest';
import { errorText, fetchChartRanges, fetchJson, LabFetchError } from '../src/lib/lab/api.ts';
import {
  apiPath,
  chartHref,
  contextValueText,
  cumulative,
  eventTimeSec,
  extent,
  filterEvents,
  histogram,
  int,
  iv,
  labelClass,
  minuteOfDay,
  NO_FILTER,
  num,
  parseRoute,
  pct,
  price,
  routeHref,
  signed,
  sortEvents,
} from '../src/lib/lab/model.ts';

const H = 'a'.repeat(64);

function ev(p: Partial<LabEventJson> & { id: string }): LabEventJson {
  return {
    day: '2026-06-20',
    sym: 'BTCUSDT',
    period: 'development',
    state: 'entered',
    side: 'short',
    level: 1,
    levelKind: 'vp_val',
    inval: 2,
    touchMin: 10,
    entryMin: 11,
    rGross: 0,
    rNet: 0,
    exit: 'time',
    zoneLo: 0,
    zoneHi: 1,
    levels: [],
    confluence: 1,
    pRef: 0,
    atr: 1,
    context: [],
    ...p,
  };
}

describe('Formate', () => {
  it('Dezimalkomma, echtes Minus, keine „−0,000"', () => {
    expect(num(-0.0172)).toBe('−0,017');
    expect(num(0.0256)).toBe('0,026');
    expect(num(-0.0001)).toBe('0,000');
    expect(num(null)).toBe('–');
    expect(num(Number.NaN)).toBe('–');
    expect(signed(0.0896)).toBe('+0,090');
    expect(signed(-0.025)).toBe('−0,025');
    expect(signed(0.0001)).toBe('0,000');
    expect(iv({ lo: -0.095, hi: 0.063 })).toBe('[−0,095; 0,063]');
    expect(iv(null)).toBe('[–]');
    expect(pct(0.3461)).toBe('34,6 %');
    expect(int(12534)).toBe('12.534');
    expect(int(-7582)).toBe('−7.582');
  });

  it('Preise aus price_unit, Bandkanten gerundet', () => {
    expect(price(8503500, 2)).toBe('85.035,00');
    expect(price(8458993.714285715, 2)).toBe('84.589,94');
    expect(price(3215500, 3)).toBe('3.215,500');
    expect(price(null, 2)).toBe('–');
    expect(price(5, undefined)).toBe('5');
  });

  it('Minute der Sitzung → Uhrzeit', () => {
    expect(minuteOfDay(0)).toBe('00:00');
    expect(minuteOfDay(1318)).toBe('21:58');
    expect(minuteOfDay(1440)).toBe('–');
    expect(minuteOfDay(null)).toBe('–');
  });

  it('Etiketten: zu wenige grau, auffällig hervorgehoben', () => {
    expect(labelClass('zu wenige Fälle')).toBe('lbl-few');
    expect(labelClass('unauffällig')).toBe('lbl-plain');
    expect(labelClass('auffällig – Kandidat')).toBe('lbl-notable');
    expect(labelClass('gesperrter Zeitraum: Zusammenbruch')).toBe('lbl-broken');
    expect(labelClass(null)).toBe('lbl-none');
  });
});

describe('Kontextwerte mit Einheit (N5)', () => {
  it('Funding-Satz in %, sonst Kennzahl mit Namen', () => {
    expect(contextValueText('funding_sign', -9.3e-6)).toBe('F3 −0,0009 %');
    expect(contextValueText('funding_sign', 0.0001)).toBe('F3 +0,0100 %');
    expect(contextValueText('funding_extreme', -2.808670749014603)).toBe('zF −2,81');
    expect(contextValueText('trend7', 0.8)).toBe('K4 +0,80');
    expect(contextValueText('oi_price', 1.234)).toBe('z +1,23');
    expect(contextValueText('open_location', -0.5)).toBe('Lage −0,50 VA-Breiten');
    expect(contextValueText('trend7', null)).toBe('–');
  });
});

describe('Navigation', () => {
  it('nur geprüfte Muster werden zu API-Pfaden', () => {
    expect(parseRoute('')).toEqual({ view: 'overview' });
    expect(parseRoute('#/')).toEqual({ view: 'overview' });
    expect(parseRoute(`#/s/${H}`)).toEqual({ view: 'detail', hash: H, trial: null });
    const r = parseRoute(`#/s/${H}/lab-2b.1_46af4d7fd256c7a6`);
    expect(r).toEqual({ view: 'detail', hash: H, trial: 'lab-2b.1_46af4d7fd256c7a6' });
    expect(apiPath(r)).toBe(`/api/v1/lab/results/${H}/lab-2b.1_46af4d7fd256c7a6`);
    expect(routeHref(r)).toBe(`#/s/${H}/lab-2b.1_46af4d7fd256c7a6`);
    for (const bad of [
      `#/s/${H}/..`,
      `#/s/${H}/lab-2b.1_46af4d7fd256c7a6/x`,
      '#/s/../../etc',
      `#/s/${H.toUpperCase()}`,
      `#/s/${H}/lab-2b.1_46af4d7fd256c7a6_offen`,
      '#/x',
    ]) {
      const x = parseRoute(bad);
      expect(x.view, bad).toBe('invalid');
      expect(apiPath(x)).toBeNull();
    }
    expect(apiPath({ view: 'overview' })).toBe('/api/v1/lab/results');
  });
});

describe('Chart-Sprung', () => {
  const ranges = {
    BTCUSDT: {
      dataFrom: Date.parse('2026-06-10T00:00:00Z'),
      dataTo: Date.parse('2026-12-03T00:00:00Z'),
    },
  };
  it('Einstiegszeit in Sekunden, nur mit Chartdaten', () => {
    const e = ev({ id: 'a', day: '2026-06-20', entryMin: 61 });
    expect(eventTimeSec(e)).toBe(Date.parse('2026-06-20T01:01:00Z') / 1000);
    expect(chartHref(e, ranges)).toBe(`./?sym=BTCUSDT&tf=1m&at=${eventTimeSec(e)}`);
    expect(chartHref(ev({ id: 'b', day: '2025-06-20' }), ranges)).toBeNull();
    expect(chartHref(ev({ id: 'c', sym: 'ETHUSDT' }), ranges)).toBeNull();
    expect(chartHref(e, null)).toBeNull();
  });
});

describe('Ereignisliste', () => {
  const es = [
    ev({ id: '1', day: '2026-06-21', rNet: -1.05, exit: 'invalidated', sym: 'ETHUSDT' }),
    ev({ id: '2', day: '2026-06-20', rNet: 0.95, exit: 'target', confluence: 3, side: 'long' }),
    ev({ id: '3', day: '2026-06-20', entryMin: 5, rNet: 0.2, period: 'locked' }),
  ];
  it('filtern', () => {
    expect(filterEvents(es, NO_FILTER).map((e) => e.id)).toEqual(['1', '2', '3']);
    expect(filterEvents(es, { ...NO_FILTER, result: 'loss' }).map((e) => e.id)).toEqual(['1']);
    expect(filterEvents(es, { ...NO_FILTER, result: 'win' }).map((e) => e.id)).toEqual(['2', '3']);
    expect(filterEvents(es, { ...NO_FILTER, minConfluence: 2 }).map((e) => e.id)).toEqual(['2']);
    expect(filterEvents(es, { ...NO_FILTER, sym: 'ETHUSDT' }).map((e) => e.id)).toEqual(['1']);
    expect(filterEvents(es, { ...NO_FILTER, side: 'long' }).map((e) => e.id)).toEqual(['2']);
    expect(filterEvents(es, { ...NO_FILTER, exit: 'target' }).map((e) => e.id)).toEqual(['2']);
    expect(filterEvents(es, { ...NO_FILTER, period: 'locked' }).map((e) => e.id)).toEqual(['3']);
  });
  it('sortieren (stabil, Datum mit Uhrzeit)', () => {
    expect(sortEvents(es, 'date', false).map((e) => e.id)).toEqual(['3', '2', '1']);
    expect(sortEvents(es, 'rNet', true).map((e) => e.id)).toEqual(['2', '3', '1']);
    expect(sortEvents(es, 'confluence', true).map((e) => e.id)).toEqual(['2', '1', '3']);
    expect(es.map((e) => e.id)).toEqual(['1', '2', '3']);
  });
});

describe('Kurve und Verteilung (Darstellung)', () => {
  const row = (date: string, n: number, sumNet: number, period = 'development'): LabDayJson => ({
    day: 0,
    date,
    period,
    n,
    sumGross: sumNet + 0.05 * n,
    sumNet,
    sumNetStress: [0, 0],
    d: null,
    placeboN: 0,
    placeboMeanNet: null,
  });
  it('laufende Summe nur über den Zeitraum; Endwert = Summe der Tagesreihe', () => {
    const days = [row('a', 2, 1), row('b', 0, 0), row('c', 1, -0.5), row('x', 3, 9, 'locked')];
    const c = cumulative(days);
    expect(c.map((p) => p.net)).toEqual([1, 1, 0.5]);
    expect(c.at(-1)!.n).toBe(3);
    expect(c.at(-1)!.gross).toBeCloseTo(0.65, 12);
    expect(cumulative(days, 'locked').map((p) => p.net)).toEqual([9]);
  });
  it('Auszählen in Klassen, Ränder sammeln den Rest', () => {
    const b = histogram([-3, -1.5, -1.05, 0, 0.24, 0.25, 1, 1.49, 7, Number.NaN]);
    expect(b).toHaveLength(12);
    expect(b[0]).toEqual({ lo: -1.5, hi: -1.25, count: 2 });
    expect(b[1]!.count).toBe(1);
    expect(b[6]).toEqual({ lo: 0, hi: 0.25, count: 2 });
    expect(b[7]!.count).toBe(1);
    expect(b[10]!.count).toBe(1);
    expect(b[11]!.count).toBe(2);
    expect(b.reduce((a, x) => a + x.count, 0)).toBe(9);
  });
  it('y-Bereich mit 0', () => {
    expect(extent([1, 3])).toEqual([0, 3]);
    expect(extent([-2, -1])).toEqual([-2, 0]);
    expect(extent([])).toEqual([-1, 1]);
  });
});

describe('Abrufe', () => {
  const resp = (status: number, body: unknown) =>
    (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
  it('Fehlertexte: alte API, Serverfehler, kein JSON', async () => {
    expect(errorText(404, { error: 'unbekannter Endpunkt /api/v1/lab/results' })).toMatch(
      /älterer API-Stand/,
    );
    expect(errorText(404, { error: 'kein Ergebnis für abc' })).toBe('kein Ergebnis für abc');
    expect(errorText(502, null)).toBe('HTTP 502');
    await expect(fetchJson('/x', undefined, resp(400, { error: 'hash: …' }))).rejects.toEqual(
      new LabFetchError(400, 'hash: …'),
    );
    expect(await fetchJson('/x', undefined, resp(200, { a: 1 }))).toEqual({ a: 1 });
  });
  it('Chartdaten aus /symbols; ohne Erreichbarkeit null', async () => {
    const ok = resp(200, {
      symbols: [
        { name: 'BTCUSDT', dataFrom: 1, dataTo: 5 },
        { name: 'X', dataFrom: 5, dataTo: 5 },
      ],
    });
    expect(await fetchChartRanges(undefined, ok)).toEqual({ BTCUSDT: { dataFrom: 1, dataTo: 5 } });
    expect(await fetchChartRanges(undefined, resp(503, {}))).toBeNull();
  });
});
