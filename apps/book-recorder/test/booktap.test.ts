// Live-Tap des Book-Recorders (booktap.ts) ohne Netz und DB: Snapshot + Delta-Rundlauf gegen das lokale
// Buch, nur bekannter Bereich (Coverage), nicht synchron, Liquidationen sofort mit Positionsbedeutung,
// adaptive Drossel, Client-Grenze, Gegendruck, Fehler bleiben in der Tap.
import type { ServerResponse } from 'node:http';
import {
  buildDepth,
  DepthBook,
  parseBookLiveMsg,
  type BookLiveMsg,
  type DsnapMsg,
} from '@orderflow/core';
import { describe, expect, it } from 'vitest';
import { BookRest, BookWeightBudget, type RawDepthSnapshot } from '../src/binance.ts';
import { BookTap } from '../src/booktap.ts';
import { bookConfig } from '../src/config.ts';
import { BookRecorder } from '../src/recorder.ts';
import { BookWriter } from '../src/writer.ts';
import type { SocketLike } from '../src/ws.ts';
import { Market } from './sim.ts';

class FakeSocket implements SocketLike {
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  closed = false;
  readonly url: string;
  constructor(url: string) {
    this.url = url;
  }
  send(stream: string, data: unknown) {
    if (!this.closed) this.onmessage?.({ data: JSON.stringify({ stream, data }) });
  }
  close() {
    this.closed = true;
    this.onclose?.({ code: 1000 });
  }
}

const f = (v: number, d: number) => (v / 10 ** d).toFixed(d);
function rawDepth(ev: ReturnType<Market['next']>) {
  return {
    e: 'depthUpdate',
    E: ev.E,
    T: ev.T,
    s: 'BTCUSDT',
    U: ev.U,
    u: ev.u,
    pu: ev.pu,
    b: ev.levels.filter((l) => l.side === 1).map((l) => [f(l.px, 2), f(l.q, 3)]),
    a: ev.levels.filter((l) => l.side === 2).map((l) => [f(l.px, 2), f(l.q, 3)]),
  };
}
function rawSnap(s: ReturnType<Market['snapshot']>): RawDepthSnapshot {
  return {
    lastUpdateId: s.lastUpdateId,
    T: s.T,
    bids: s.bids.map((l) => [f(l.px, 2), f(l.q, 3)] as [string, string]),
    asks: s.asks.map((l) => [f(l.px, 2), f(l.q, 3)] as [string, string]),
  };
}
const liqMsg = (T: number, S: 'BUY' | 'SELL') => ({
  e: 'forceOrder',
  E: T + 5,
  o: {
    s: 'BTCUSDT',
    S,
    o: 'LIMIT',
    f: 'IOC',
    q: '0.010',
    p: '59000.10',
    ap: '59012.3456',
    X: 'FILLED',
    l: '0.010',
    z: '0.010',
    T,
  },
});

/** ServerResponse-Ersatz: sammelt SSE-Blöcke. */
class FakeRes {
  chunks: string[] = [];
  status = 0;
  headersSent = false;
  writableLength = 0;
  destroyed = false;
  ended = false;
  private handlers = new Map<string, (() => void)[]>();
  writeHead(s: number) {
    this.status = s;
    this.headersSent = true;
    return this;
  }
  write(s: string) {
    this.chunks.push(s);
    return true;
  }
  end() {
    this.ended = true;
    return this;
  }
  destroy() {
    this.destroyed = true;
  }
  on(ev: string, fn: () => void) {
    this.handlers.set(ev, [...(this.handlers.get(ev) ?? []), fn]);
    return this;
  }
  msgs(): BookLiveMsg[] {
    const out: BookLiveMsg[] = [];
    for (const block of this.chunks.join('').split('\n\n'))
      for (const line of block.split('\n'))
        if (line.startsWith('data: ')) {
          const m = parseBookLiveMsg(JSON.parse(line.slice(6)));
          if (!m) throw new Error(`ungültig: ${line}`);
          out.push(m);
        }
    return out;
  }
}
const res = (r: FakeRes) => r as unknown as ServerResponse;

function setup(snapDepth = 300) {
  const cfg = bookConfig({ OF_BOOK_SYMBOLS: 'BTCUSDT', OF_BOOK_CHECK_MS: '0' });
  const socks: FakeSocket[] = [];
  const mkt = new Market(7);
  const writer = new BookWriter(
    { host: 'x', port: 1, user: 'u', password: 'p', database: 'd' },
    { maxQueueBytes: cfg.queueBytes, maxRowAgeMs: Number.MAX_SAFE_INTEGER, rowPx: () => 100 },
  );
  const fetchFn = (async () =>
    new Response(JSON.stringify(rawSnap(mkt.snapshot(snapDepth))), {
      status: 200,
    })) as unknown as typeof fetch;
  const rest = new BookRest(
    'http://rest',
    new BookWeightBudget(120, 1200),
    fetchFn,
    async () => {},
  );
  let now = 1_795_000_000_000;
  const rec = new BookRecorder({
    cfg,
    writer,
    rest,
    factory: (url) => {
      const s = new FakeSocket(url);
      socks.push(s);
      return s;
    },
    log: () => {},
    freeBytes: () => 100 * 1024 ** 3,
    now: () => now,
  });
  const clock = { set: (t: number) => (now = t), get: () => now };
  return { cfg, rec, socks, mkt, writer, clock };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

async function synced(x: ReturnType<typeof setup>) {
  x.rec.depth.start();
  x.rec.liqFeed.start();
  const d = x.socks[0]!;
  for (let i = 0; i < 3; i++) d.send('btcusdt@depth@100ms', rawDepth(x.mkt.next()));
  await tick();
  for (let i = 0; i < 3; i++) d.send('btcusdt@depth@100ms', rawDepth(x.mkt.next()));
  expect(x.rec.sym.get('BTCUSDT')!.book.sync.state).toBe('synced');
  return d;
}

describe('BookTap', () => {
  it('dsnap beim Verbinden, Deltas ergeben beim Empfänger genau den Stand des Buchs', async () => {
    const x = setup();
    const d = await synced(x);
    const grid = 1000; // 10 Ticks à 100 price_unit im Simulator-Raster
    const tap = new BookTap(x.rec, { grid: { BTCUSDT: grid }, hz: 4, now: x.clock.get });
    const r = new FakeRes();
    tap.attach({} as never, res(r));
    expect(r.status).toBe(200);
    const rx = new DepthBook('BTCUSDT');
    for (let i = 0; i < 40; i++) {
      d.send('btcusdt@depth@100ms', rawDepth(x.mkt.next(100, i % 7 === 0 ? 3 : 0)));
      x.clock.set(x.clock.get() + 250);
      tap.poll();
    }
    for (const m of r.msgs())
      if (m.t === 'dsnap' || m.t === 'ddelta') expect(rx.apply(m)).toBe('ok');
    const sync = x.rec.sym.get('BTCUSDT')!.book.sync;
    const ref = buildDepth({
      bids: sync.bids,
      asks: sync.asks,
      coverage: sync.coverage,
      synced: true,
      T: sync.lastT,
      grid,
      bp: 100,
    });
    expect(rx.state.bids).toEqual(ref.bids);
    expect(rx.state.asks).toEqual(ref.asks);
    expect(rx.state.loRow).toBe(ref.loRow);
    expect(rx.state.synced).toBe(true);
    // nur der vollständig bekannte Bereich: keine Zeile unter der Coverage der Gebote
    expect(Math.min(...rx.state.bids.keys()) * grid).toBeGreaterThanOrEqual(sync.coverage.bidLo);
    expect((Math.max(...rx.state.asks.keys()) + 1) * grid - 1).toBeLessThanOrEqual(
      sync.coverage.askHi,
    );
    tap.stop();
  });

  it('nicht synchron: bstat synced false und leere Tiefe', async () => {
    const x = setup();
    const d = await synced(x);
    const tap = new BookTap(x.rec, { grid: { BTCUSDT: 1000 }, now: x.clock.get });
    const r = new FakeRes();
    tap.attach({} as never, res(r));
    tap.poll();
    x.rec.sym.get('BTCUSDT')!.book.sync.resync('test');
    x.clock.set(x.clock.get() + 1000);
    tap.poll();
    const ms = r.msgs();
    const st = ms.filter((m) => m.t === 'bstat');
    expect(st.at(-1)!.t === 'bstat' && st.at(-1)!.status.synced).toBe(false);
    const rx = new DepthBook('BTCUSDT');
    for (const m of ms) if (m.t === 'dsnap' || m.t === 'ddelta') rx.apply(m);
    expect(rx.state.synced).toBe(false);
    expect(rx.state.bids.size).toBe(0);
    void d;
  });

  it('Liquidation sofort; SELL = Long liquidiert, BUY = Short', async () => {
    const x = setup();
    await synced(x);
    const tap = new BookTap(x.rec, { grid: { BTCUSDT: 1000 }, now: x.clock.get });
    x.rec.onLiqEvent = (s, ev) => tap.liq(s, ev);
    const r = new FakeRes();
    tap.attach({} as never, res(r));
    const liq = x.socks[1]!;
    liq.send('btcusdt@forceOrder', liqMsg(1_795_000_000_100, 'SELL'));
    liq.send('btcusdt@forceOrder', liqMsg(1_795_000_000_200, 'BUY'));
    liq.send('btcusdt@forceOrder', liqMsg(1_795_000_000_200, 'BUY')); // Duplikat
    const ls = r.msgs().filter((m) => m.t === 'liq');
    expect(ls.map((m) => (m.t === 'liq' ? m.ev.pos : 0))).toEqual([1, 2]);
    expect(ls[0]!.t === 'liq' && ls[0]!.ev.ap).toBe('59012.3456');
  });

  it('adaptive Drossel: über dem Budget bis 1 Hz, darunter zurück', async () => {
    const x = setup();
    const d = await synced(x);
    const tap = new BookTap(x.rec, { grid: { BTCUSDT: 100 }, hz: 4, kbps: 0.05, now: x.clock.get });
    tap.attach({} as never, res(new FakeRes())); // Drossel nur mit Client
    for (let i = 0; i < 200; i++) {
      d.send('btcusdt@depth@100ms', rawDepth(x.mkt.next()));
      x.clock.set(x.clock.get() + 125);
      tap.poll();
    }
    expect(tap.rates().BTCUSDT!.periodMs).toBe(1000);
    // Ruhe: keine Änderungen → Rate fällt, Takt kehrt zurück
    for (let i = 0; i < 200; i++) {
      x.clock.set(x.clock.get() + 125);
      tap.poll();
    }
    expect(tap.rates().BTCUSDT!.periodMs).toBe(250);
  });

  it('Client-Grenze und Gegendruck', async () => {
    const x = setup();
    const d = await synced(x);
    const tap = new BookTap(x.rec, { grid: { BTCUSDT: 1000 }, maxClients: 2, now: x.clock.get });
    const a = new FakeRes();
    const b = new FakeRes();
    const c = new FakeRes();
    tap.attach({} as never, res(a));
    tap.attach({} as never, res(b));
    tap.attach({} as never, res(c));
    expect(c.status).toBe(503);
    expect(tap.clientCount).toBe(2);
    b.writableLength = 10 * 1024 * 1024;
    d.send('btcusdt@depth@100ms', rawDepth(x.mkt.next()));
    x.clock.set(x.clock.get() + 1000);
    tap.poll();
    expect(b.destroyed).toBe(true);
    expect(tap.clientCount).toBe(1);
    expect(tap.stats.dropped).toBe(1);
  });

  it('Fehler bleiben in der Tap; ein werfender Beobachter stört das Schreiben nicht', async () => {
    const x = setup();
    await synced(x);
    const tap = new BookTap(x.rec, { grid: { BTCUSDT: 1000 }, now: x.clock.get });
    const sym = x.rec.sym.get('BTCUSDT')!;
    const orig = sym.book.sync;
    Object.defineProperty(sym.book, 'sync', {
      get: () => {
        throw new Error('kaputt');
      },
      configurable: true,
    });
    expect(() => tap.poll()).not.toThrow();
    expect(tap.stats.errors).toBe(1);
    Object.defineProperty(sym.book, 'sync', { value: orig, configurable: true, writable: true });
    const before = x.writer.queued;
    x.rec.onLiqEvent = () => {
      throw new Error('Beobachter');
    };
    x.socks[1]!.send('btcusdt@forceOrder', liqMsg(1_795_000_009_000, 'SELL'));
    expect(x.writer.queued).toBe(before + 1);
    expect(x.rec.liqObserverErrors).toBe(1);
  });

  it('Begrüßung: bstat und dsnap je Symbol mit aktueller dseq', async () => {
    const x = setup();
    const d = await synced(x);
    const tap = new BookTap(x.rec, { grid: { BTCUSDT: 1000 }, now: x.clock.get });
    d.send('btcusdt@depth@100ms', rawDepth(x.mkt.next()));
    tap.poll();
    const r = new FakeRes();
    tap.attach({} as never, res(r));
    const ms = r.msgs();
    expect(ms.map((m) => m.t)).toEqual(['bstat', 'dsnap']);
    expect((ms[1] as DsnapMsg).dseq).toBe(tap.rates().BTCUSDT!.dseq);
  });
});

describe('Konfiguration der Live-Tap', () => {
  it('Standard: an, 2 Hz, ±1 %, 8 kB/s, Raster = Zeilenhöhe von book_1m', () => {
    const c = bookConfig({ OF_BOOK_ROW_TICKS: 'BTCUSDT:10,ETHUSDT:20' });
    expect(c.live).toBe(true);
    expect(c.liveHz).toBe(2);
    expect(c.liveBp).toBe(100);
    expect(c.liveKbps).toBe(8);
    expect(c.liveRowTicks).toEqual({ BTCUSDT: 10, ETHUSDT: 20 });
  });
  it('abschaltbar und einstellbar, Grenzen geprüft', () => {
    const c = bookConfig({ OF_BOOK_LIVE: '0', OF_BOOK_LIVE_ROW_TICKS: '1', OF_BOOK_LIVE_HZ: '4' });
    expect(c.live).toBe(false);
    expect(c.liveRowTicks).toEqual({ BTCUSDT: 1, ETHUSDT: 1 });
    expect(c.liveHz).toBe(4);
    expect(() => bookConfig({ OF_BOOK_LIVE_HZ: '50' })).toThrow();
    expect(() => bookConfig({ OF_BOOK_LIVE_BP: '9999' })).toThrow();
    expect(() => bookConfig({ OF_BOOK_LIVE_ROW_TICKS: 'x' })).toThrow();
  });
});

describe('Tap ohne Clients', () => {
  it('baut keine Tiefe und führt keine Drossel; beim Verbinden frisch gebaut, dann dsnap', async () => {
    const x = setup();
    const d = await synced(x);
    const tap = new BookTap(x.rec, {
      grid: { BTCUSDT: 1000 },
      hz: 4,
      kbps: 0.05,
      now: x.clock.get,
    });
    for (let i = 0; i < 40; i++) {
      d.send('btcusdt@depth@100ms', rawDepth(x.mkt.next()));
      x.clock.set(x.clock.get() + 250);
      tap.poll();
    }
    expect(tap.stats.builds).toBe(0);
    expect(tap.rates().BTCUSDT!.periodMs).toBe(250);
    expect(tap.rates().BTCUSDT!.bytesPerS).toBe(0);
    const r = new FakeRes();
    tap.attach({} as never, res(r));
    expect(tap.stats.builds).toBe(1);
    const snap = r.msgs().find((m) => m.t === 'dsnap') as DsnapMsg;
    const sync = x.rec.sym.get('BTCUSDT')!.book.sync;
    const ref = buildDepth({
      bids: sync.bids,
      asks: sync.asks,
      coverage: sync.coverage,
      synced: true,
      T: sync.lastT,
      grid: 1000,
      bp: 100,
    });
    const rx = new DepthBook('BTCUSDT');
    expect(rx.apply(snap)).toBe('ok');
    expect(rx.state.bids).toEqual(ref.bids);
    expect(rx.state.asks).toEqual(ref.asks);
    // danach Deltas wie gewohnt
    d.send('btcusdt@depth@100ms', rawDepth(x.mkt.next()));
    x.clock.set(x.clock.get() + 1000);
    tap.poll();
    for (const m of r.msgs()) if (m.t === 'ddelta') expect(rx.apply(m)).toBe('ok');
  });
});
