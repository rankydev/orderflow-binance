// Book-Verteiler (Etappe B) über den bestehenden Live-Strom: Kanäle je Client, Abwärtskompatibilität
// (Client ohne ch bekommt exakt den bisherigen Strom; ch nur, wenn angeboten), dsnap/ddelta mit eigener
// Folgenummer, Upstream-Sprung → Neuverbindung, Book-Recorder weg → bstat recorder:false, Bars laufen
// weiter; Route /api/v1/live mit ch und /symbols live.channels.
import {
  BOOK_WIRE_VERSION,
  DepthBook,
  depthDeltaMsg,
  depthSnapMsg,
  LIVE_WIRE_VERSION,
  MINUTE_MS,
  parseBookLiveMsg,
  parseLiveMsg,
  STATUS_UNKNOWN,
  type BookLiveMsg,
  type DepthState,
  type LiveMsg,
} from '@orderflow/core';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { BookHub } from '../src/book-hub.ts';
import { parseApiConfig } from '../src/config.ts';
import type { Deps } from '../src/context.ts';
import { LiveHub } from '../src/live-hub.ts';
import { symbolsBody } from '../src/routes/tiles.ts';

const T0 = Date.UTC(2026, 10, 30, 12);
const sse = (m: unknown) => `data: ${JSON.stringify(m)}\n\n`;
const snap = (seq: number): LiveMsg => ({
  v: LIVE_WIRE_VERSION,
  t: 'snap',
  sym: 'BTCUSDT',
  seq,
  serverMs: T0,
  committedTo: T0,
  from: T0 - 10 * MINUTE_MS,
  price: 5,
  eventMs: T0,
  bars: [],
  status: { ...STATUS_UNKNOWN, recorder: true, stream: true },
});
const tick = (seq: number): LiveMsg => ({
  v: LIVE_WIRE_VERSION,
  t: 'tick',
  sym: 'BTCUSDT',
  seq,
  serverMs: T0,
  price: 6,
  eventMs: T0,
  bars: [],
});
const st = (bids: [number, number][], loRow = 0): DepthState => ({
  T: T0,
  synced: true,
  grid: 10,
  bb: 100,
  ba: 110,
  loRow,
  hiRow: 50,
  bids: new Map(bids),
  asks: new Map([[11, 4]]),
});
const bstat = (synced: boolean): BookLiveMsg => ({
  v: BOOK_WIRE_VERSION,
  t: 'bstat',
  sym: 'BTCUSDT',
  serverMs: T0,
  status: { recorder: true, depthWs: true, synced, liqWs: true },
});
const liq: BookLiveMsg = {
  v: BOOK_WIRE_VERSION,
  t: 'liq',
  sym: 'BTCUSDT',
  serverMs: T0,
  ev: { T: T0, pos: 1, px: 100, ap: '10', q: 5, z: 5, X: 'FILLED' },
};

async function until(cond: () => boolean, ms = 6_000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('Zeitlimit');
    await sleep(10);
  }
}

async function fakeUpstream() {
  const clients = new Set<ServerResponse>();
  let connects = 0;
  const srv = createServer((req, res) => {
    connects++;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(': ok\n\n');
    clients.add(res);
    req.on('close', () => clients.delete(res));
  }).listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  return {
    url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/live`,
    clients,
    connects: () => connects,
    send: (s: string) => {
      for (const c of clients) c.write(s);
    },
    drop: () => {
      for (const c of clients) c.destroy();
    },
    close: () =>
      new Promise<void>((r) => {
        srv.closeAllConnections();
        srv.close(() => r());
      }),
  };
}

/** Leser eines /api/v1/live-Stroms: rohe Blöcke, Bars-Nachrichten, Book-Nachrichten. */
async function reader(url: string, ac: AbortController) {
  const res = await fetch(url, { signal: ac.signal });
  const raw: string[] = [];
  const bars: LiveMsg[] = [];
  const book: BookLiveMsg[] = [];
  const depth = new DepthBook('BTCUSDT');
  const results: string[] = [];
  void (async () => {
    const dec = new TextDecoder();
    let buf = '';
    try {
      for await (const chunk of res.body!) {
        buf += dec.decode(chunk, { stream: true });
        for (let i = buf.indexOf('\n\n'); i >= 0; i = buf.indexOf('\n\n')) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (!block.startsWith('data: ')) continue;
          raw.push(block);
          const v = JSON.parse(block.slice(6)) as unknown;
          const lm = parseLiveMsg(v);
          if (lm) bars.push(lm);
          else {
            const bm = parseBookLiveMsg(v);
            if (!bm) throw new Error(`unbekannt: ${block}`);
            book.push(bm);
            if (bm.t === 'dsnap' || bm.t === 'ddelta') results.push(depth.apply(bm));
          }
        }
      }
    } catch {
      /* abgebrochen */
    }
  })();
  return { res, raw, bars, book, depth, results };
}

async function serve(hub: LiveHub, ch?: readonly ('bars' | 'liq' | 'depth')[]) {
  const srv: Server = createServer((req, res) =>
    hub.attach('BTCUSDT', res, {}, ch ?? ['bars']),
  ).listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  return {
    url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`,
    close: () =>
      new Promise<void>((r) => {
        srv.closeAllConnections();
        srv.close(() => r());
      }),
  };
}

describe('BookHub über den LiveHub', () => {
  const cleanup: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    for (const f of cleanup.splice(0).reverse()) await f();
  });

  it('Kanäle je Client; alter Client ohne ch bekommt keine Book-Nachricht; Rundlauf, Sprung, Ausfall', async () => {
    const bars = await fakeUpstream();
    const bk = await fakeUpstream();
    cleanup.push(bars.close, bk.close);
    const book = new BookHub({ url: bk.url, statusEveryMs: 100 });
    const hub = new LiveHub({ url: bars.url, maxClients: 10, book });
    cleanup.push(
      () => hub.stop(),
      () => book.stop(),
    );
    hub.start();
    book.start();
    await until(() => bars.clients.size === 1 && bk.clients.size === 1);
    bars.send(sse(snap(1)));
    bk.send(sse(bstat(true)) + sse(depthSnapMsg('BTCUSDT', st([[9, 1]]), 7, T0)));
    await until(() => book.stats.upstreamMessages === 2);
    const sOld = await serve(hub);
    const sLiq = await serve(hub, ['bars', 'liq']);
    const sAll = await serve(hub, ['bars', 'liq', 'depth']);
    cleanup.push(sOld.close, sLiq.close, sAll.close);
    const ac = new AbortController();
    cleanup.push(() => ac.abort());
    const old = await reader(sOld.url, ac);
    const cl = await reader(sLiq.url, ac);
    const ca = await reader(sAll.url, ac);
    await until(() => ca.book.length >= 2 && cl.book.length >= 1 && old.bars.length >= 1);
    // bstat der Begrüßung trägt die Uhr der API beim Anmelden (nicht T0 der letzten Upstream-Nachricht)
    const greet = ca.book[0]!;
    expect(greet.t).toBe('bstat');
    expect(Math.abs(greet.serverMs - Date.now())).toBeLessThan(10_000);
    expect(greet.serverMs).toBeGreaterThan(T0 + 60_000);
    // Begrüßung: snap (+ bstat, + dsnap mit eigener Folgenummer 0)
    expect(ca.bars[0]!.t).toBe('snap');
    expect(ca.book.map((m) => m.t)).toEqual(['bstat', 'dsnap']);
    expect(cl.book.map((m) => m.t)).toEqual(['bstat']);
    expect(ca.depth.state.bids.get(9)).toBe(1);
    // Delta, Liquidation, Bars
    bk.send(sse(depthDeltaMsg('BTCUSDT', st([[9, 1]]), st([[9, 3]]), 8, T0)!) + sse(liq));
    bars.send(sse(tick(2)));
    await until(() => ca.depth.state.bids.get(9) === 3 && cl.book.length === 2);
    await until(() => old.bars.length === 2 && ca.bars.length === 2);
    expect(cl.book[1]!.t).toBe('liq');
    expect(ca.book.filter((m) => m.t === 'liq')).toHaveLength(1);
    // alter Client: nur Bars-Nachrichten (bytegenau geprüft im Test „Client ohne ch" unten)
    expect(old.book).toHaveLength(0);
    expect(cl.book.some((m) => m.t === 'dsnap' || m.t === 'ddelta')).toBe(false);
    // Sprung im Book-Upstream (9 fehlt) → neu verbinden; neuer dsnap geht als dsnap weiter
    bk.send(sse(depthDeltaMsg('BTCUSDT', st([[9, 3]]), st([[9, 4]]), 10, T0)!));
    await until(() => bk.connects() === 2 && bk.clients.size === 1);
    expect(book.stats.upstreamGaps).toBe(1);
    bk.send(sse(depthSnapMsg('BTCUSDT', st([[9, 5]]), 0, T0)));
    await until(() => ca.depth.state.bids.get(9) === 5);
    expect(ca.results.every((r) => r === 'ok')).toBe(true);
    // Symbol, das der Book-Recorder nicht aufzeichnet (kein Zustand): erreichbar, ohne Ströme
    const other: string[] = [];
    book.add('XRPUSDT', {} as ServerResponse, ['bars', 'depth'], (x) => other.push(x));
    const ob = parseBookLiveMsg(JSON.parse(other[0]!.split('\n')[0]!.slice(6)));
    expect(ob?.t === 'bstat' && ob.status).toEqual({
      recorder: true,
      depthWs: false,
      synced: false,
      liqWs: false,
    });
    book.remove('XRPUSDT', {} as ServerResponse);
    // Book-Recorder weg → bstat recorder:false (wiederholt); Bars laufen weiter
    bk.drop();
    await until(() =>
      ca.book.some((m) => m.t === 'bstat' && !m.status.recorder && !m.status.synced),
    );
    bars.send(sse(tick(3)));
    await until(() => old.bars.length === 3 && ca.bars.length === 3);
    expect(old.book).toHaveLength(0);
    // neuer Client während des Ausfalls: bstat recorder:false sofort
    const late = await reader(sAll.url, ac);
    await until(() => late.book.length >= 2);
    expect(late.book[0]!.t === 'bstat' && late.book[0]!.status.recorder).toBe(false);
  });

  it('Client ohne ch: Bytes mit und ohne BookHub exakt gleich (auch während Book-Verkehr)', async () => {
    const barsA = await fakeUpstream();
    const barsB = await fakeUpstream();
    const bk = await fakeUpstream();
    cleanup.push(barsA.close, barsB.close, bk.close);
    const book = new BookHub({ url: bk.url });
    const hubA = new LiveHub({ url: barsA.url, maxClients: 10 });
    const hubB = new LiveHub({ url: barsB.url, maxClients: 10, book });
    cleanup.push(
      () => hubA.stop(),
      () => hubB.stop(),
      () => book.stop(),
    );
    hubA.start();
    hubB.start();
    book.start();
    await until(
      () => barsA.clients.size === 1 && barsB.clients.size === 1 && bk.clients.size === 1,
    );
    const both = (x: string) => {
      barsA.send(x);
      barsB.send(x);
    };
    both(sse(snap(1)));
    await until(() => hubA.stats.upstreamMessages === 1 && hubB.stats.upstreamMessages === 1);
    const sA = await serve(hubA);
    const sB = await serve(hubB); // ohne ch
    const sC = await serve(hubB, ['bars', 'liq', 'depth']); // daneben ein Client mit Kanälen
    cleanup.push(sA.close, sB.close, sC.close);
    const raw = async (u: string, ac: AbortController) => {
      const res = await fetch(u, { signal: ac.signal });
      const box = { text: '' };
      void (async () => {
        const dec = new TextDecoder();
        try {
          for await (const ch of res.body!) box.text += dec.decode(ch, { stream: true });
        } catch {
          /* abgebrochen */
        }
      })();
      return box;
    };
    const ac = new AbortController();
    cleanup.push(() => ac.abort());
    const a = await raw(sA.url, ac);
    const b = await raw(sB.url, ac);
    const c = await reader(sC.url, ac);
    for (let i = 2; i <= 6; i++) {
      both(sse(tick(i)));
      bk.send(
        sse(bstat(true)) +
          sse(depthSnapMsg('BTCUSDT', st([[9, i]]), i, T0)) +
          sse({ ...liq, ev: { ...liq.ev, T: T0 + i } }),
      );
      await sleep(30);
    }
    await until(() => (a.text.match(/"t":"tick"/g) ?? []).length === 5);
    await until(() => (b.text.match(/"t":"tick"/g) ?? []).length === 5);
    await until(() => c.book.filter((m) => m.t === 'liq').length === 5);
    expect(b.text).toBe(a.text);
    expect(b.text).not.toMatch(/bstat|dsnap|ddelta|"t":"liq"/);
  });

  it('ein langsamer Client (Gegendruck) wird getrennt, auch über Book-Nachrichten', async () => {
    const bars = await fakeUpstream();
    const bk = await fakeUpstream();
    cleanup.push(bars.close, bk.close);
    const book = new BookHub({ url: bk.url });
    const hub = new LiveHub({ url: bars.url, maxClients: 10, book, maxBuffer: 1024 });
    cleanup.push(
      () => hub.stop(),
      () => book.stop(),
    );
    hub.start();
    book.start();
    await until(() => bars.clients.size === 1 && bk.clients.size === 1);
    bars.send(sse(snap(1)));
    bk.send(sse(depthSnapMsg('BTCUSDT', st([]), 0, T0)));
    await until(() => book.stats.upstreamMessages === 1);
    // Client liest nicht: eigener Socket, der nie liest
    const s = await serve(hub, ['bars', 'depth']);
    cleanup.push(s.close);
    const { request } = await import('node:http');
    const req = request(s.url);
    req.on('response', (r) => r.pause());
    req.on('error', () => {});
    req.end();
    cleanup.push(() => void req.destroy());
    await until(() => book.stats.clients === 1);
    const big = new Map<number, number>();
    for (let i = 0; i < 4000; i++) big.set(i, i + 1);
    let prev = st([]);
    for (let k = 0; k < 40 && hub.stats.dropped === 0; k++) {
      const next = { ...st([]), bids: new Map([...big].map(([r, q]) => [r, q + k])) };
      bk.send(sse(depthDeltaMsg('BTCUSDT', prev, next, k + 1, T0)!));
      prev = next;
      await sleep(30);
    }
    await until(() => hub.stats.dropped === 1);
    await until(() => book.stats.clients === 0);
  });
});

describe('Route /api/v1/live mit ch, /symbols live.channels', () => {
  it('ch optional; ungültig 400; nicht angebotener Kanal 400; Fähigkeit in /symbols', async () => {
    const base = {
      OF_DB_HOST: 'localhost',
      OF_DB_PORT: '5432',
      OF_DB_USER: 'admin',
      OF_DB_PASSWORD: 'x',
      OF_DB_NAME: 'orderflow',
      OF_API_DB_PASSWORD: 'y',
      OF_API_RECORDER_LIVE_URL: 'http://127.0.0.1:9/live',
    };
    const cfg = parseApiConfig({ ...base, OF_API_BOOK_LIVE_URL: 'http://127.0.0.1:9/live' });
    expect(cfg.bookLiveUrl).toBe('http://127.0.0.1:9/live');
    expect(parseApiConfig(base).bookLiveUrl).toBeNull();
    const book = new BookHub({ url: cfg.bookLiveUrl! });
    const hub = new LiveHub({ url: cfg.recorderLiveUrl!, maxClients: 10, book });
    const hubBars = new LiveHub({ url: cfg.recorderLiveUrl!, maxClients: 10 });
    expect(hub.channels).toEqual(['bars', 'liq', 'depth']);
    expect(hubBars.channels).toEqual(['bars']);
    expect(JSON.parse(symbolsBody([], undefined, { channels: hub.channels })).live).toEqual({
      channels: ['bars', 'liq', 'depth'],
    });
    expect(JSON.parse(symbolsBody([], undefined, null)).live).toBeUndefined();
    const catalog = { symbol: (n: string) => (n === 'BTCUSDT' ? {} : undefined) };
    const app = buildApp({ cfg, catalog, live: hub } as unknown as Deps, { logger: false });
    const appBars = buildApp({ cfg, catalog, live: hubBars } as unknown as Deps, {
      logger: false,
    });
    const url = await app.listen({ host: '127.0.0.1', port: 0 });
    const urlBars = await appBars.listen({ host: '127.0.0.1', port: 0 });
    const ac = new AbortController();
    try {
      expect((await fetch(`${url}/api/v1/live?sym=BTCUSDT&ch=liq`)).status).toBe(400);
      expect((await fetch(`${url}/api/v1/live?sym=BTCUSDT&ch=bars,x`)).status).toBe(400);
      expect((await fetch(`${url}/api/v1/live?sym=BTCUSDT&ch=`)).status).toBe(400);
      expect((await fetch(`${urlBars}/api/v1/live?sym=BTCUSDT&ch=bars,depth`)).status).toBe(400);
      const r = await fetch(`${url}/api/v1/live?sym=BTCUSDT&ch=bars,liq,depth`, {
        signal: ac.signal,
      });
      expect(r.status).toBe(200);
      const rd = r.body!.getReader();
      let txt = '';
      while (!/"t":"dsnap"/.test(txt)) txt += new TextDecoder().decode((await rd.read()).value);
      // snap zuerst, dann bstat (Book-Recorder nicht erreichbar) und ein leerer dsnap
      expect(txt).toMatch(/^data: \{"v":1,"t":"snap"/);
      expect(txt).toMatch(/"t":"bstat".*"recorder":false/);
      const r2 = await fetch(`${urlBars}/api/v1/live?sym=BTCUSDT&ch=bars`, { signal: ac.signal });
      expect(r2.status).toBe(200);
    } finally {
      ac.abort();
      await app.close();
      await appBars.close();
      await hub.stop();
      await hubBars.stop();
      await book.stop();
    }
  });
});
