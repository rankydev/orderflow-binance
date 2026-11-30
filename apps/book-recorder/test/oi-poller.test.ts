// oi-recorder (Etappe B2a) mit gemocktem REST und Speicher: Nachholen in Seiten, Löcher, verspätete
// Punkte, 429/418, Neustart, REST-Horizont, Anfrageparameter.
import { getSymbol, type SymbolSpec } from '@orderflow/core';
import { describe, expect, it } from 'vitest';
import { BookWeightBudget } from '../src/binance.ts';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { heartbeat, oiConfig } from '../src/oi/main.ts';
import { OiPoller } from '../src/oi/poller.ts';
import { OI_PERIOD_MS, OiRest, parseOiHist, RateLimitError, type OiPoint } from '../src/oi/rest.ts';
import type { OiSink } from '../src/oi/store.ts';

const BTC = getSymbol('BTCUSDT');
const ETH = getSymbol('ETHUSDT');
const P = OI_PERIOD_MS;
const T0 = Date.UTC(2026, 10, 30, 12, 0, 0);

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

/** Binance-Nachbildung: Punkt ts erscheint erst ab ts + delay(ts); `holes` werden nie geliefert. */
class FakeRest {
  calls: { sym: string; start: number; end: number }[] = [];
  holes = new Set<number>();
  delay: (ts: number) => number = () => 30_000;
  fail: Error | null = null;
  private readonly clock: Clock;
  constructor(clock: Clock) {
    this.clock = clock;
  }
  async hist(spec: SymbolSpec, start: number, end: number): Promise<OiPoint[]> {
    this.calls.push({ sym: spec.name, start, end });
    if (this.fail) {
      const e = this.fail;
      this.fail = null;
      throw e;
    }
    const out: OiPoint[] = [];
    for (let t = start; t <= end && out.length < 500; t += P)
      if (!this.holes.has(t) && t + this.delay(t) <= this.clock.t)
        out.push({ ts: t, oi: Math.round(t / P) % 100_000, oiVal: `${t / P}.5` });
    return out;
  }
}

class MemSink implements OiSink {
  rows = new Map<string, Map<number, OiPoint>>();
  inserts = 0;
  async open() {}
  async close() {}
  private m(symId: number) {
    const k = String(symId);
    if (!this.rows.has(k)) this.rows.set(k, new Map());
    return this.rows.get(k)!;
  }
  async lastTs(symId: number) {
    const ks = [...this.m(symId).keys()];
    return ks.length ? Math.max(...ks) : null;
  }
  async insert(symId: number, pts: readonly OiPoint[]) {
    const m = this.m(symId);
    let n = 0;
    for (const p of pts)
      if (!m.has(p.ts)) {
        m.set(p.ts, p);
        n++;
      }
    this.inserts += n;
    return n;
  }
  seed(symId: number, from: number, to: number) {
    for (let t = from; t <= to; t += P) this.m(symId).set(t, { ts: t, oi: 1, oiVal: '1' });
  }
  slots(symId: number) {
    return [...this.m(symId).keys()].sort((a, b) => a - b);
  }
}

function setup(o: { now?: number; symbols?: SymbolSpec[] } = {}) {
  const clock = new Clock(o.now ?? T0 + 60_000);
  const rest = new FakeRest(clock);
  const sink = new MemSink();
  const logs: { msg: string; f: Record<string, unknown> | undefined }[] = [];
  const mk = () =>
    new OiPoller({
      symbols: o.symbols ?? [BTC],
      rest,
      sink,
      offsetMs: 60_000,
      retries: 3,
      retryMs: 45_000,
      maxAgeMs: 900_000,
      now: clock.now,
      sleep: clock.sleep,
      log: (msg, f) => logs.push({ msg, f }),
    });
  return { clock, rest, sink, logs, mk };
}

const contiguous = (ts: number[]) => ts.every((t, i) => i === 0 || t - ts[i - 1]! === P);

describe('OiPoller', () => {
  it('Nachholen in Seiten zu ≤ 500 Punkten mit startTime UND endTime, lückenlos', async () => {
    const { rest, sink, mk } = setup();
    sink.seed(BTC.symId, T0 - 3 * 86_400_000, T0 - 3 * 86_400_000);
    const p = mk();
    await p.init();
    await p.cycle(T0, 0);
    expect(rest.calls).toHaveLength(2); // 864 Slots → 500 + 364
    for (const c of rest.calls) expect((c.end - c.start) / P + 1).toBeLessThanOrEqual(500);
    expect(rest.calls[0]!.start).toBe(T0 - 3 * 86_400_000 + P);
    expect(rest.calls[1]!.start).toBe(rest.calls[0]!.end + P);
    expect(rest.calls[1]!.end).toBe(T0);
    const s = sink.slots(BTC.symId);
    expect(s[s.length - 1]).toBe(T0);
    expect(contiguous(s)).toBe(true);
    expect(p.state.get('BTCUSDT')!.holeSlots).toBe(0);
    expect(p.health().healthy).toBe(true);
  });

  it('innere Lücke (REST liefert Slots nie) wird gezählt und gemeldet, danach geht es weiter', async () => {
    const { rest, sink, mk, logs } = setup();
    sink.seed(BTC.symId, T0 - 3600_000, T0 - 3600_000);
    for (const k of [3, 4, 5]) rest.holes.add(T0 - 3600_000 + k * P);
    const p = mk();
    await p.init();
    await p.cycle(T0, 0);
    const st = p.state.get('BTCUSDT')!;
    expect(st.holeSlots).toBe(3);
    expect(st.holes).toEqual([
      {
        from: new Date(T0 - 3600_000 + 3 * P).toISOString(),
        to: new Date(T0 - 3600_000 + 5 * P).toISOString(),
      },
    ]);
    expect(logs.some((l) => l.msg.startsWith('rest hole'))).toBe(true);
    expect(sink.slots(BTC.symId)).toHaveLength(13 - 3);
    // nächster Durchgang fragt die Lücke nicht erneut ab (Archiv ersetzt sie)
    rest.calls = [];
    await p.cycle(T0 + P, 0);
    expect(rest.calls[0]!.start).toBe(T0 + P);
  });

  it('lange Lücke über mehr als eine Seite: ein Loch, erst durch spätere Punkte bestätigt; leere Antwort ohne spätere Daten wird erneut geholt', async () => {
    const { rest, sink, mk } = setup();
    const from = T0 - 3 * 86_400_000;
    sink.seed(BTC.symId, from, from);
    for (let k = 1; k <= 600; k++) rest.holes.add(from + k * P);
    const p = mk();
    await p.init();
    await p.cycle(T0, 0);
    const st = p.state.get('BTCUSDT')!;
    expect(st.holeSlots).toBe(600);
    expect(st.holes).toEqual([
      { from: new Date(from + P).toISOString(), to: new Date(from + 600 * P).toISOString() },
    ]);
    expect(st.last).toBe(T0);
    // vorübergehend leere Antworten: nichts übersprungen, nächster Versuch holt alles
    const b = setup();
    b.sink.seed(BTC.symId, from, from);
    const realHist = b.rest.hist.bind(b.rest);
    let empty = true;
    b.rest.hist = async (spec, s, e) => {
      const r = await realHist(spec, s, e);
      return empty ? [] : r;
    };
    const q = b.mk();
    await q.init();
    await q.cycle(T0, 0);
    expect(q.state.get('BTCUSDT')!.last).toBe(from);
    expect(q.state.get('BTCUSDT')!.holeSlots).toBe(0);
    empty = false;
    await q.cycle(T0, 0);
    expect(contiguous(b.sink.slots(BTC.symId))).toBe(true);
    expect(b.sink.slots(BTC.symId).at(-1)).toBe(T0);
  });

  it('bestätigte Löcher: begrenzt erneut nachgefragt – nachgelieferte Punkte werden eingefügt, sonst Aufgabe nach 3 Versuchen', async () => {
    const { clock, rest, sink, mk, logs } = setup();
    const base = T0 - 3600_000;
    sink.seed(BTC.symId, base, base);
    const a = [base + 3 * P, base + 4 * P];
    const b = [base + 8 * P];
    for (const t of [...a, ...b]) rest.holes.add(t);
    const p = mk();
    await p.init();
    await p.cycle(T0, 0); // Start: Löcher entdeckt, kein Nachfragen
    const st = p.state.get('BTCUSDT')!;
    expect(st.open.map((h) => [h.from, h.to])).toEqual([
      [a[0], a[1]],
      [b[0], b[0]],
    ]);
    // Binance liefert das erste Loch nach
    for (const t of a) rest.holes.delete(t);
    rest.calls = [];
    clock.t = T0 + P + 60_000;
    await p.cycle(T0 + P);
    expect(sink.slots(BTC.symId)).toEqual(expect.arrayContaining(a));
    expect(st.holeRefilled).toBe(2);
    expect(st.open.map((h) => [h.from, h.tries])).toEqual([[b[0], 1]]);
    // genau eine Anfrage je offenem Loch und Durchgang (hier 2) zusätzlich zum regulären Abruf
    expect(rest.calls.filter((c) => c.end < T0).length).toBe(2);
    for (let k = 2; k <= 4; k++) {
      clock.t = T0 + k * P + 60_000;
      await p.cycle(T0 + k * P);
    }
    expect(st.open).toEqual([]);
    expect(st.holeGivenUp).toBe(1);
    expect(logs.some((l) => l.msg.startsWith('rest hole given up'))).toBe(true);
    expect(rest.calls.filter((c) => c.start === b[0]).length).toBe(3);
  });

  it('Fehler mitten im Nachfragen (REST bzw. DB): aufgegebene bleiben weg, offene bleiben offen, nichts doppelt', async () => {
    const { rest, sink, mk } = setup();
    const p = mk();
    await p.init();
    const st = p.state.get('BTCUSDT')!;
    const h = (k: number, tries = 0) => ({ from: T0 - k * P, to: T0 - k * P, tries, since: T0 });
    for (const k of [3, 5, 7]) rest.holes.add(T0 - k * P);
    st.open = [h(3, 3), h(5), h(7)];
    rest.fail = new Error('Binance 503');
    await expect(p.refillHoles(BTC)).rejects.toThrow('503');
    expect(st.holeGivenUp).toBe(1);
    expect(st.open.map((x) => [x.from, x.tries])).toEqual([
      [T0 - 5 * P, 1],
      [T0 - 7 * P, 0],
    ]);
    // Binance liefert nach, aber die DB fällt beim Einfügen aus
    rest.holes.clear();
    const ins = sink.insert.bind(sink);
    let dbDown = true;
    sink.insert = async (id, pts) => {
      if (dbDown) throw new Error('DB weg');
      return ins(id, pts);
    };
    await expect(p.refillHoles(BTC)).rejects.toThrow('DB weg');
    expect(st.holeGivenUp).toBe(1);
    expect(st.holeRefilled).toBe(0);
    expect(st.open.map((x) => [x.from, x.tries])).toEqual([
      [T0 - 5 * P, 2],
      [T0 - 7 * P, 0],
    ]);
    dbDown = false;
    await p.refillHoles(BTC);
    expect(st.open).toEqual([]);
    expect(st.holeRefilled).toBe(2);
    expect(st.holeGivenUp).toBe(1);
    expect(sink.slots(BTC.symId)).toEqual([T0 - 7 * P, T0 - 5 * P]);
  });

  it('höchstens 2 Lochanfragen je Symbol und Durchgang, höchstens 20 offene Löcher', async () => {
    const { clock, rest, sink, mk } = setup();
    const base = T0 - 86_400_000;
    sink.seed(BTC.symId, base, base);
    for (let k = 1; k <= 50; k++) rest.holes.add(base + 2 * k * P);
    const p = mk();
    await p.init();
    await p.cycle(T0, 0);
    const st = p.state.get('BTCUSDT')!;
    expect(st.open.length).toBe(20);
    expect(st.holeGivenUp).toBe(30);
    rest.calls = [];
    clock.t = T0 + P + 60_000;
    await p.cycle(T0 + P);
    expect(rest.calls.filter((c) => c.end < T0).length).toBe(2);
  });

  it('verspäteter Punkt: Wiederholung findet ihn (late); zu spät → missed, nächster Durchgang holt ihn', async () => {
    const { clock, rest, sink, mk } = setup({ now: T0 + 60_000 });
    sink.seed(BTC.symId, T0 - P, T0 - P);
    rest.delay = () => 100_000;
    const p = mk();
    await p.init();
    await p.cycle(T0);
    const st = p.state.get('BTCUSDT')!;
    expect(st.late).toBe(1);
    expect(st.missed).toBe(0);
    expect(clock.t).toBe(T0 + 60_000 + 45_000); // eine Wiederholung
    expect(sink.slots(BTC.symId)).toContain(T0);
    // jetzt erscheint der nächste Punkt erst nach 400 s: 3 Wiederholungen reichen nicht
    rest.delay = () => 400_000;
    clock.t = T0 + P + 60_000;
    await p.cycle(T0 + P);
    expect(st.missed).toBe(1);
    expect(sink.slots(BTC.symId)).not.toContain(T0 + P);
    expect(st.holeSlots).toBe(0); // fehlendes Ende ist keine Lücke
    clock.t = T0 + 2 * P + 60_000;
    rest.delay = () => 30_000;
    await p.cycle(T0 + 2 * P);
    expect(sink.slots(BTC.symId).slice(-3)).toEqual([T0, T0 + P, T0 + 2 * P]);
  });

  it('Fehler je Symbol (z. B. 429) stoppt die anderen nicht; Wiederholung im selben Durchgang', async () => {
    const { rest, sink, mk } = setup({ symbols: [BTC, ETH] });
    sink.seed(BTC.symId, T0 - P, T0 - P);
    sink.seed(ETH.symId, T0 - P, T0 - P);
    rest.fail = new RateLimitError('Binance 429');
    const p = mk();
    await p.init();
    await p.cycle(T0);
    expect(p.state.get('BTCUSDT')!.errors).toBe(1);
    expect(sink.slots(BTC.symId)).toContain(T0);
    expect(sink.slots(ETH.symId)).toContain(T0);
  });

  it('Neustart mittendrin: neuer Prozess setzt beim jüngsten gespeicherten Punkt fort (kein Doppel, kein Loch)', async () => {
    const { clock, sink, mk } = setup();
    sink.seed(BTC.symId, T0 - 86_400_000, T0 - 86_400_000);
    const a = mk();
    await a.init();
    await a.cycle(T0, 0);
    const before = sink.inserts;
    // „Absturz", 2 h Pause, neuer Prozess
    clock.t = T0 + 2 * 3600_000 + 60_000;
    const b = mk();
    await b.init();
    expect(b.state.get('BTCUSDT')!.last).toBe(T0);
    await b.cycle(T0 + 2 * 3600_000, 0);
    const s = sink.slots(BTC.symId);
    expect(contiguous(s)).toBe(true);
    expect(sink.inserts - before).toBe(24);
    expect(b.state.get('BTCUSDT')!.inserted).toBe(24);
  });

  it('Rückstand jenseits des REST-Horizonts → „Archivimport nötig", Nachholen ab Horizont', async () => {
    const { rest, sink, mk, logs } = setup();
    sink.seed(BTC.symId, T0 - 40 * 86_400_000, T0 - 40 * 86_400_000);
    const p = mk();
    await p.init();
    await p.cycle(T0, 0);
    const st = p.state.get('BTCUSDT')!;
    expect(st.archiveNeeded?.from).toBe(new Date(T0 - 40 * 86_400_000 + P).toISOString());
    expect(rest.calls[0]!.start).toBeGreaterThanOrEqual(T0 + 60_000 - 29.5 * 86_400_000);
    expect(logs.some((l) => l.msg.includes('archive import needed'))).toBe(true);
    expect(sink.slots(BTC.symId).at(-1)).toBe(T0);
  });

  it('leere DB: Start am REST-Horizont, älterer Teil gemeldet; Health ungesund bis Punkte da', async () => {
    const { sink, mk } = setup();
    const p = mk();
    await p.init();
    expect(p.health().healthy).toBe(false);
    await p.cycle(T0, 0);
    expect(p.state.get('BTCUSDT')!.archiveNeeded?.from).toBe('2025-01-01');
    expect(sink.slots(BTC.symId).length).toBeGreaterThan(8000);
    expect(p.health().healthy).toBe(true);
  });

  it('start/stop: Takt Grenze + offset, sauberes Ende', async () => {
    const { clock, rest, sink, mk } = setup({ now: T0 + 10_000 });
    sink.seed(BTC.symId, T0 - P, T0 - P);
    const p = mk();
    await p.init();
    // sleep beendet nach drei Takten den Lauf
    let n = 0;
    const orig = clock.sleep;
    clock.sleep = async (ms: number) => {
      await orig(ms);
      if (++n >= 3) void p.stop();
    };
    (p as unknown as { sleep: (ms: number) => Promise<void> }).sleep = clock.sleep;
    await p.start();
    const ends = rest.calls.map((c) => c.end);
    expect(ends[0]).toBe(T0); // sofortiges Nachholen
    expect(new Set(rest.calls.map((c) => c.end)).has(T0 + P)).toBe(true);
  });
});

describe('OiRest', () => {
  const ok = (body: unknown, h: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status: 200, headers: h });

  it('Punkte mit OI = 0 bzw. Wert = 0 werden verworfen (wie „0E-16" im Archiv)', async () => {
    const rest = new OiRest('https://x', new BookWeightBudget(20, 1200), async () =>
      ok([
        {
          symbol: 'BTCUSDT',
          sumOpenInterest: '0.00000000',
          sumOpenInterestValue: '0',
          timestamp: T0,
        },
        {
          symbol: 'BTCUSDT',
          sumOpenInterest: '5.000',
          sumOpenInterestValue: '0.000',
          timestamp: T0 + P,
        },
        {
          symbol: 'BTCUSDT',
          sumOpenInterest: '5.000',
          sumOpenInterestValue: '7',
          timestamp: T0 + 2 * P,
        },
      ]),
    );
    expect((await rest.hist(BTC, T0, T0 + 2 * P)).map((p) => p.ts)).toEqual([T0 + 2 * P]);
    expect(rest.zeroDropped).toBe(2);
  });

  it('SIGTERM bricht auch eine laufende Anfrage ab (Signal an fetch)', async () => {
    let got: AbortSignal | undefined;
    const rest = new OiRest('https://x', new BookWeightBudget(20, 1200), async (_u, i) => {
      got = i?.signal ?? undefined;
      return ok([]);
    });
    const ac = new AbortController();
    await rest.hist(BTC, T0, T0, ac.signal);
    expect(got!.aborted).toBe(false);
    ac.abort();
    expect(got!.aborted).toBe(true);
  });

  it('Anfrage mit startTime, endTime und limit 500; Antwort geprüft, gefiltert, sortiert', async () => {
    const urls: string[] = [];
    const rest = new OiRest('https://x', new BookWeightBudget(20, 1200), async (u) => {
      urls.push(String(u));
      return ok([
        {
          symbol: 'BTCUSDT',
          sumOpenInterest: '102332.00600000',
          sumOpenInterestValue: '6033484840.55940000',
          timestamp: T0 + P,
        },
        {
          symbol: 'BTCUSDT',
          sumOpenInterest: '102332.00700000',
          sumOpenInterestValue: '1',
          timestamp: T0,
        },
        {
          symbol: 'BTCUSDT',
          sumOpenInterest: '1',
          sumOpenInterestValue: '1',
          timestamp: T0 + 9 * P,
        },
      ]);
    });
    const pts = await rest.hist(BTC, T0, T0 + P);
    expect(urls[0]).toBe(
      `https://x/futures/data/openInterestHist?symbol=BTCUSDT&period=5m&startTime=${T0}&endTime=${T0 + P}&limit=500`,
    );
    expect(pts).toEqual([
      { ts: T0, oi: 102_332_007, oiVal: '1' },
      { ts: T0 + P, oi: 102_332_006, oiVal: '6033484840.5594' },
    ]);
  });

  it('429 mit Retry-After sperrt das Budget so lange; 418 ohne Header 5 min; X-MBX-USED-WEIGHT-1M wird beachtet', async () => {
    let t = T0;
    const budget = new BookWeightBudget(20, 1200, () => t);
    const resp: Response[] = [
      new Response('{}', { status: 429, headers: { 'retry-after': '7' } }),
      new Response('{}', { status: 418 }),
      ok([], { 'x-mbx-used-weight-1m': '1500' }),
    ];
    const slept: number[] = [];
    const rest = new OiRest(
      'https://x',
      budget,
      async () => resp.shift()!,
      async (ms) => {
        slept.push(ms);
        t += ms;
      },
    );
    await expect(rest.hist(BTC, T0, T0)).rejects.toBeInstanceOf(RateLimitError);
    expect(budget.waitFor(1)).toBe(7000);
    await expect(rest.hist(BTC, T0, T0)).rejects.toThrow(/418/); // wartet erst die 7 s ab
    expect(slept.reduce((a, b) => a + b, 0)).toBe(7000);
    expect(budget.waitFor(1)).toBe(300_000);
    t += 300_000;
    await rest.hist(BTC, T0, T0);
    expect(rest.rateLimited).toBe(2);
    expect(rest.lastUsedWeight).toBe(1500);
    expect(budget.waitFor(1)).toBeGreaterThan(0); // IP über 1 200 → bis zur nächsten Minute warten
  });

  it('eigenes Anfrage-Budget je Minute', async () => {
    let t = T0;
    const budget = new BookWeightBudget(2, 1200, () => t);
    const rest = new OiRest(
      'https://x',
      budget,
      async () => ok([]),
      async (ms) => {
        t += ms;
      },
    );
    await rest.hist(BTC, T0, T0);
    await rest.hist(BTC, T0, T0);
    const t1 = t;
    await rest.hist(BTC, T0, T0);
    expect(t - t1).toBe(60_000);
  });

  it('parseOiHist lehnt fremdes Symbol, Zeit außerhalb des Rasters und zu feine Mengen ab', () => {
    const b = {
      symbol: 'BTCUSDT',
      sumOpenInterest: '1.000',
      sumOpenInterestValue: '2.50',
      timestamp: T0,
    };
    expect(parseOiHist(b, BTC)).toEqual({ ts: T0, oi: 1000, oiVal: '2.5' });
    expect(() => parseOiHist({ ...b, symbol: 'ETHUSDT' }, BTC)).toThrow(/Symbol/);
    expect(() => parseOiHist({ ...b, timestamp: T0 + 1000 }, BTC)).toThrow(/Raster/);
    expect(() => parseOiHist({ ...b, sumOpenInterest: '1.0005' }, BTC)).toThrow(/Nachkommastellen/);
  });
});

describe('Herzschlag und Konfiguration', () => {
  it('Datei nur solange gesund; ungesund löscht sie; leerer Pfad = aus; Fehler werfen nicht', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ofb-oi-hb-'));
    const f = join(dir, 'oi-healthy');
    heartbeat(
      f,
      () => true,
      () => new Date(T0),
    );
    expect(JSON.parse(readFileSync(f, 'utf8'))).toEqual({ t: new Date(T0).toISOString() });
    heartbeat(f, () => false);
    expect(existsSync(f)).toBe(false);
    heartbeat('', () => true);
    expect(() => heartbeat(join(dir, 'fehlt', 'x'), () => true)).not.toThrow();
    rmSync(dir, { recursive: true, force: true });
  });
  it('oiConfig: Standardwerte, Schalter, Grenzen', () => {
    const c = oiConfig({});
    expect(c).toMatchObject({
      enabled: true,
      offsetMs: 60_000,
      retries: 3,
      retryMs: 45_000,
      reqPerMin: 20,
      healthFile: '',
    });
    expect(oiConfig({ OF_OI: '0' }).enabled).toBe(false);
    expect(() => oiConfig({ OF_OI: 'ja' })).toThrow();
    expect(() => oiConfig({ OF_OI_OFFSET_S: '300' })).toThrow();
  });
});
