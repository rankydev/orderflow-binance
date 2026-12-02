// funding-recorder (Setup-Labor LAB-1) mit gemocktem REST und Speicher: Nachholen ab dataFrom,
// fällige Sätze, verspätete Lieferung, Lücken, Seiten des REST-Clients, Konfiguration.
import { getSymbol, HOUR_MS, type FundingRow, type SymbolSpec } from '@orderflow/core';
import { describe, expect, it } from 'vitest';
import { BookWeightBudget } from '../src/binance.ts';
import { fundingConfig } from '../src/funding/main.ts';
import { completeRows, FundingPoller } from '../src/funding/poller.ts';
import { FUNDING_PAGE_LIMIT, FundingRest } from '../src/funding/rest.ts';
import type { FundingInsert, FundingLast, FundingSink } from '../src/funding/store.ts';
import { RateLimitError } from '../src/oi/rest.ts';

const BTC = getSymbol('BTCUSDT');
const ETH = getSymbol('ETHUSDT');
const H8 = 8 * HOUR_MS;
const D0 = Date.UTC(2025, 0, 1);

class Clock {
  t: number;
  constructor(t: number) {
    this.t = t;
  }
  now = () => this.t;
  sleep = async (ms: number) => {
    this.t += ms;
  };
}

const mk = (n: number, from: number) =>
  Array.from({ length: n }, (_, i) => ({
    symbol: 'BTCUSDT',
    fundingTime: from + i * H8 + 3,
    fundingRate: '0.00010000',
    markPrice: '1.5',
    rateType: 'Regular',
  }));

const rate = (ts: number) => ((ts / H8) % 7 === 0 ? '-0.00001' : '0.0001');

/** Binance-Nachbildung: Satz ts erscheint ab ts + delay; `holes` werden nie geliefert. */
class FakeRest {
  calls: { sym: string; start: number; end: number }[] = [];
  holes = new Set<number>();
  delay = 30_000;
  private readonly clock: Clock;
  constructor(clock: Clock) {
    this.clock = clock;
  }
  async range(spec: SymbolSpec, start: number, end: number): Promise<FundingRow[]> {
    this.calls.push({ sym: spec.name, start, end });
    const out: FundingRow[] = [];
    for (let ts = D0; ts <= end; ts += H8) {
      const calc = ts + 7;
      if (calc < start || this.holes.has(ts) || ts + this.delay > this.clock.t) continue;
      out.push({ ts, calcTime: calc, rate: rate(ts), intervalH: null, markPrice: '100.5' });
    }
    return out;
  }
}

class MemSink implements FundingSink {
  rows = new Map<number, Map<number, FundingRow>>();
  private m(symId: number) {
    if (!this.rows.has(symId)) this.rows.set(symId, new Map());
    return this.rows.get(symId)!;
  }
  async last(symId: number): Promise<FundingLast | null> {
    const v = [...this.m(symId).values()].sort((a, b) => b.ts - a.ts)[0];
    return v ? { ts: v.ts, intervalH: v.intervalH! } : null;
  }
  async insert(symId: number, rows: readonly FundingRow[]): Promise<FundingInsert> {
    const m = this.m(symId);
    let inserted = 0;
    let differing = 0;
    for (const r of rows) {
      const e = m.get(r.ts);
      if (!e) {
        m.set(r.ts, r);
        inserted++;
      } else if (e.rate !== r.rate) differing++;
    }
    return { inserted, differing };
  }
}

function setup(t: number, symbols = [BTC]) {
  const clock = new Clock(t);
  const rest = new FakeRest(clock);
  const sink = new MemSink();
  const logs: { msg: string; f: Record<string, unknown> | undefined }[] = [];
  const p = new FundingPoller({
    symbols,
    rest,
    sink,
    offsetMs: 120_000,
    retries: 3,
    retryMs: 60_000,
    maxAgeMs: 9 * HOUR_MS,
    log: (msg, f) => logs.push({ msg, f }),
    now: clock.now,
    sleep: clock.sleep,
  });
  return { clock, rest, sink, logs, p };
}

describe('FundingPoller', () => {
  it('holt ohne Bestand alles ab dataFrom, Intervall 8 h, gesund', async () => {
    const t = D0 + 10 * 86_400_000 + 5 * 60_000; // 2025-01-11 00:05
    const { rest, sink, p } = setup(t, [BTC, ETH]);
    await p.cycle(0);
    expect(rest.calls[0]!.start).toBe(D0 - HOUR_MS / 2);
    const rows = [...sink.rows.get(BTC.symId)!.values()];
    expect(rows).toHaveLength(31);
    expect(rows.every((r) => r.intervalH === 8)).toBe(true);
    expect(sink.rows.get(ETH.symId)!.size).toBe(31);
    expect(p.health().healthy).toBe(true);
  });

  it('setzt nach dem Stand fort (+30 min) und fügt nichts doppelt ein', async () => {
    const t = D0 + 2 * 86_400_000 + 5 * 60_000;
    const { clock, rest, sink, p } = setup(t);
    await p.cycle(0);
    const n = sink.rows.get(BTC.symId)!.size;
    clock.t += H8;
    await p.cycle(0);
    expect(rest.calls[1]!.start).toBe(D0 + 2 * 86_400_000 + HOUR_MS / 2);
    expect(sink.rows.get(BTC.symId)!.size).toBe(n + 1);
    expect(p.state.get('BTCUSDT')!.differing).toBe(0);
  });

  it('wartet auf einen verspäteten Satz (Wiederholung) und zählt ihn als spät', async () => {
    const t = D0 + 86_400_000 + 125_000; // 1 d + 2:05 min: 00:00-Satz fällig
    const { rest, p, sink } = setup(t);
    rest.delay = 150_000; // erscheint erst 2:30 min nach der Abrechnung
    await p.cycle();
    expect(p.state.get('BTCUSDT')!.late).toBe(1);
    expect(sink.rows.get(BTC.symId)!.has(D0 + 86_400_000)).toBe(true);
  });

  it('meldet fehlende fällige Sätze nach allen Wiederholungen', async () => {
    const t = D0 + 86_400_000 + 125_000;
    const { rest, p, logs } = setup(t);
    rest.holes.add(D0 + 86_400_000);
    await p.cycle();
    expect(p.state.get('BTCUSDT')!.missed).toBe(1);
    expect(logs.some((l) => l.msg === 'funding rate not yet available')).toBe(true);
  });

  it('zählt Lücken, schreibt aber den Rest', async () => {
    const t = D0 + 3 * 86_400_000 + 125_000;
    const { rest, p, sink } = setup(t);
    rest.holes.add(D0 + H8);
    await p.cycle(0);
    expect(p.state.get('BTCUSDT')!.gapSettlements).toBe(1);
    expect(sink.rows.get(BTC.symId)!.has(D0 + 2 * H8)).toBe(true);
    // das Intervall nach der Lücke bleibt 8 h (nicht 16)
    expect(sink.rows.get(BTC.symId)!.get(D0 + 2 * H8)!.intervalH).toBe(8);
  });

  it('Health: ungesund ohne Satz bzw. bei zu altem Satz', async () => {
    const { clock, p } = setup(D0 + 86_400_000);
    expect(p.health().healthy).toBe(false);
    await p.cycle(0);
    expect(p.health().healthy).toBe(true);
    clock.t += 10 * HOUR_MS;
    expect(p.health().reasons[0]).toMatch(/BTCUSDT: jüngster Satz/);
  });
});

describe('completeRows', () => {
  const r = (ts: number): FundingRow => ({
    ts,
    calcTime: ts,
    rate: '0',
    intervalH: null,
    markPrice: null,
  });
  it('Intervall aus dem gespeicherten Stand; ältere Zeilen fallen weg', () => {
    const out = completeRows([r(D0), r(D0 + 4 * HOUR_MS), r(D0 + 8 * HOUR_MS)], {
      ts: D0,
      intervalH: 8,
    });
    expect(out.map((x) => x.intervalH)).toEqual([4, 4]);
  });
  it('Lücke tarnt sich nicht als Intervall: 4 h mit fehlendem Satz bleibt 4 h', () => {
    const H = HOUR_MS;
    const out = completeRows([r(D0 + 8 * H), r(D0 + 12 * H)], { ts: D0, intervalH: 4 });
    expect(out.map((x) => x.intervalH)).toEqual([4, 4]);
  });
  it('längeres Intervall nur mit Bestätigung durch den nächsten Abstand', () => {
    const H = HOUR_MS;
    const out = completeRows([r(D0 + 8 * H), r(D0 + 16 * H)], { ts: D0, intervalH: 4 });
    expect(out.map((x) => x.intervalH)).toEqual([8, 8]);
  });
  it('unpassender Abstand übernimmt das vorige Intervall', () => {
    const out = completeRows([r(D0 + 24 * HOUR_MS)], { ts: D0, intervalH: 8 });
    expect(out[0]!.intervalH).toBe(8);
  });
});

describe('FundingRest', () => {
  it('blättert mit startTime UND endTime, bis eine Seite nicht voll ist', async () => {
    const urls: string[] = [];
    const pages = [mk(FUNDING_PAGE_LIMIT, D0), mk(3, D0 + FUNDING_PAGE_LIMIT * H8)];
    const rest = new FundingRest(
      'https://x',
      new BookWeightBudget(100, 2400),
      async (u) => {
        urls.push(String(u));
        return new Response(JSON.stringify(pages.shift() ?? []));
      },
      async () => {},
    );
    const rows = await rest.range(BTC, D0, D0 + 2000 * H8);
    expect(rows).toHaveLength(FUNDING_PAGE_LIMIT + 3);
    expect(urls[0]).toContain(`startTime=${D0}&endTime=${D0 + 2000 * H8}&limit=1000`);
    expect(urls[1]).toContain(`startTime=${D0 + 999 * H8 + 4}`);
    expect(rows[0]!.ts).toBe(D0);
  });
  it('volle Seite mit Zeilen außerhalb des Bereichs: blättert trotzdem weiter (ungefilterte Länge zählt)', async () => {
    const first = mk(FUNDING_PAGE_LIMIT, D0 - 10 * H8); // die ersten 10 liegen vor startTime
    const pages = [first, mk(2, D0 + (FUNDING_PAGE_LIMIT - 10) * H8)];
    const rest = new FundingRest(
      'https://x',
      new BookWeightBudget(100, 2400),
      async () => new Response(JSON.stringify(pages.shift() ?? [])),
      async () => {},
    );
    const rows = await rest.range(BTC, D0, D0 + 2000 * H8);
    expect(rows).toHaveLength(FUNDING_PAGE_LIMIT - 10 + 2);
  });
  it('429 sperrt das Budget und wirft RateLimitError', async () => {
    const b = new BookWeightBudget(100, 2400);
    const rest = new FundingRest(
      'https://x',
      b,
      async () => new Response('', { status: 429, headers: { 'retry-after': '7' } }),
      async () => {},
    );
    await expect(rest.page(BTC, D0, D0 + H8)).rejects.toBeInstanceOf(RateLimitError);
    expect(b.waitFor(1)).toBeGreaterThan(6_000);
  });
});

describe('fundingConfig', () => {
  it('Mark-Preis 0 wird null', async () => {
    const rest = new FundingRest(
      'https://x',
      new BookWeightBudget(100, 2400),
      async () =>
        new Response(JSON.stringify(mk(1, D0).map((x) => ({ ...x, markPrice: '0.00000000' })))),
      async () => {},
    );
    expect((await rest.page(BTC, D0, D0 + H8))[0]!.markPrice).toBeNull();
  });
  it('Standard aus, Werte geprüft', () => {
    expect(fundingConfig({ OF_FUNDING_SYMBOLS: 'BTCUSDT,BTCUSDT' }).symbols).toHaveLength(1);
    expect(fundingConfig({}).enabled).toBe(false);
    expect(fundingConfig({ OF_FUNDING: '1' }).enabled).toBe(true);
    expect(() => fundingConfig({ OF_FUNDING: 'ja' })).toThrow(/OF_FUNDING/);
    expect(() => fundingConfig({ OF_FUNDING_OFFSET_S: '1' })).toThrow(/OFFSET/);
    expect(fundingConfig({}).symbols.map((s) => s.name)).toEqual(['BTCUSDT', 'ETHUSDT']);
  });
});
