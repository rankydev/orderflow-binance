// Recorder ohne Netz und DB: gefälschte Sockets, Schreiber nur mit Warteschlange. Verbindungswechsel
// ohne Datenlücke, Liquidations-Duplikate, Notbremse Platte, Rückstau-Grenze, Konfiguration,
// Binance-Parser und Gewichtsbudget.
import { getSymbol } from '@orderflow/core';
import { describe, expect, it } from 'vitest';
import {
  BookRest,
  BookWeightBudget,
  parseDepthEvent,
  parseForceOrder,
  type RawDepthSnapshot,
} from '../src/binance.ts';
import { bookConfig, bookDbConfig } from '../src/config.ts';
import { BookRecorder, snapshotDelayMs, startDelayMs } from '../src/recorder.ts';
import { BookWriter } from '../src/writer.ts';
import { DualFeed, type SocketLike } from '../src/ws.ts';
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
    if (this.closed) return;
    this.closed = true;
    this.onclose?.({ code: 1000 });
  }
}

const BTC = getSymbol('BTCUSDT');

function rawDepth(ev: ReturnType<Market['next']>, sym = 'BTCUSDT') {
  const f = (v: number, d: number) => (v / 10 ** d).toFixed(d);
  const pd = getSymbol(sym).priceDecimals;
  return {
    e: 'depthUpdate',
    E: ev.E,
    T: ev.T,
    s: sym,
    U: ev.U,
    u: ev.u,
    pu: ev.pu,
    b: ev.levels.filter((l) => l.side === 1).map((l) => [f(l.px, pd), f(l.q, 3)]),
    a: ev.levels.filter((l) => l.side === 2).map((l) => [f(l.px, pd), f(l.q, 3)]),
  };
}
function rawSnap(s: ReturnType<Market['snapshot']>, pd = 2): RawDepthSnapshot {
  const f = (v: number, d: number) => (v / 10 ** d).toFixed(d);
  return {
    lastUpdateId: s.lastUpdateId,
    T: s.T,
    bids: s.bids.map((l) => [f(l.px, pd), f(l.q, 3)] as [string, string]),
    asks: s.asks.map((l) => [f(l.px, pd), f(l.q, 3)] as [string, string]),
  };
}
const liqMsg = (T: number, q = '0.010') => ({
  e: 'forceOrder',
  E: T + 5,
  o: {
    s: 'BTCUSDT',
    S: 'SELL',
    o: 'LIMIT',
    f: 'IOC',
    q,
    p: '59000.10',
    ap: '59012.3456',
    X: 'FILLED',
    l: q,
    z: q,
    T,
  },
});

function env(extra: Record<string, string> = {}) {
  return { OF_BOOK_SYMBOLS: 'BTCUSDT', OF_BOOK_CHECK_MS: '0', ...extra };
}

function setup(
  extra: Record<string, string> = {},
  free = () => 100 * 1024 ** 3,
  now: () => number = Date.now,
) {
  const cfg = bookConfig(env(extra));
  const socks: FakeSocket[] = [];
  const mkt = new Market(21);
  const mkts: Record<string, Market> = { BTCUSDT: mkt, ETHUSDT: new Market(22) };
  let restCalls = 0;
  const calls: string[] = [];
  /** Schnappschuss vor dem Senden verändern (z. B. Abweichung erzwingen) */
  const hook: { snap: ((s: ReturnType<Market['snapshot']>) => void) | null } = { snap: null };
  const writer = new BookWriter(
    { host: 'x', port: 1, user: 'u', password: 'p', database: 'd' },
    {
      maxQueueBytes: cfg.queueBytes,
      maxRowAgeMs: Number.MAX_SAFE_INTEGER, // synthetische Zeiten (1970)
      rowPx: () => 100,
    },
  );
  const fetchFn = (async (url: string) => {
    restCalls++;
    const sym = /symbol=([A-Z]+)/.exec(String(url))![1]!;
    calls.push(sym);
    const snap = mkts[sym]!.snapshot(300);
    hook.snap?.(snap);
    return new Response(JSON.stringify(rawSnap(snap, getSymbol(sym).priceDecimals)), {
      status: 200,
      headers: { 'x-mbx-used-weight-1m': '42' },
    });
  }) as unknown as typeof fetch;
  const rest = new BookRest(
    'http://rest',
    new BookWeightBudget(120, 1200, now),
    fetchFn,
    async () => {},
  );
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
    freeBytes: free,
    now,
  });
  return { cfg, rec, socks, mkt, mkts, writer, rest, hook, calls, restCalls: () => restCalls };
}
const tickAsync = () => new Promise((r) => setTimeout(r, 5));

describe('Verbindungswechsel der Tiefe ohne Datenlücke', () => {
  it('zweite Verbindung wird erst übernommen, wenn sie an den Stand anschließt; keine Neusynchronisation', async () => {
    const { rec, socks, mkt } = setup();
    // ohne DB-Start: nur die Verbindungen
    rec.depth.start();
    const depth = socks[0]!;
    expect(depth.url).toContain('/public/stream?streams=btcusdt@depth@100ms');
    const sb = rec.sym.get('BTCUSDT')!.book;
    for (let i = 0; i < 5; i++) depth.send('btcusdt@depth@100ms', rawDepth(mkt.next()));
    await tickAsync(); // REST-Schnappschuss
    for (let i = 0; i < 5; i++) depth.send('btcusdt@depth@100ms', rawDepth(mkt.next()));
    expect(sb.sync.state).toBe('synced');
    rec.depth.rotate();
    const second = socks[1]!;
    // die zweite Verbindung ist eine Nachricht voraus: noch nicht anschließbar (erste hat sie nicht)
    const e1 = mkt.next();
    second.send('btcusdt@depth@100ms', rawDepth(e1));
    expect(rec.depth.rotating).toBe(true);
    depth.send('btcusdt@depth@100ms', rawDepth(e1)); // erste holt auf → Umschalten
    expect(rec.depth.rotating).toBe(false);
    expect(depth.closed).toBe(true);
    for (let i = 0; i < 5; i++) second.send('btcusdt@depth@100ms', rawDepth(mkt.next()));
    expect(sb.sync.state).toBe('synced');
    expect(sb.sync.stats.resyncs).toBe(0);
    expect(sb.sync.stats.gaps).toBe(0);
    expect(rec.depth.rotations).toBe(1);
    rec.depth.stop();
  });

  it('Abbruch der ersten Verbindung während des Wechsels: zweite übernimmt, gepufferte Ereignisse lückenlos', async () => {
    const { rec, socks, mkt } = setup();
    rec.depth.start();
    const first = socks[0]!;
    const sb = rec.sym.get('BTCUSDT')!.book;
    for (let i = 0; i < 4; i++) first.send('btcusdt@depth@100ms', rawDepth(mkt.next()));
    await tickAsync();
    first.send('btcusdt@depth@100ms', rawDepth(mkt.next()));
    rec.depth.rotate();
    const second = socks[1]!;
    // die zweite liefert a und b, bevor die erste a hat – dann reißt die erste ab
    const a = mkt.next();
    second.send('btcusdt@depth@100ms', rawDepth(a));
    const b = mkt.next();
    second.send('btcusdt@depth@100ms', rawDepth(b));
    expect(rec.depth.rotating).toBe(true);
    first.close();
    expect(rec.depth.rotating).toBe(false);
    second.send('btcusdt@depth@100ms', rawDepth(mkt.next()));
    expect(sb.sync.state).toBe('synced');
    expect(sb.sync.lastU).toBe(mkt.u);
    expect(sb.sync.stats.gaps).toBe(0);
    rec.depth.stop();
  });
});

describe('Liquidationen', () => {
  it('Duplikate über beide Verbindungen und Neuverbindung werden verworfen; Parser exakt', () => {
    const { rec, socks, writer } = setup();
    rec.liqFeed.start();
    const s = socks[0]!;
    expect(s.url).toContain('/market/stream?streams=btcusdt@forceOrder/btcusdt@markPrice@1s');
    s.send('btcusdt@markPrice@1s', { e: 'markPriceUpdate' });
    s.send('btcusdt@forceOrder', liqMsg(1000));
    s.send('btcusdt@forceOrder', liqMsg(1000)); // Duplikat
    rec.liqFeed.rotate();
    const s2 = socks[1]!;
    s2.send('btcusdt@forceOrder', liqMsg(1000));
    s2.send('btcusdt@forceOrder', liqMsg(2000));
    s2.send('btcusdt@forceOrder', liqMsg(2000, '0.020')); // andere Menge = andere Liquidation
    const st = rec.sym.get('BTCUSDT')!;
    expect(st.liqCount).toBe(3);
    expect(st.liqDup).toBe(2);
    expect(writer.queued).toBe(3);
    const ev = parseForceOrder(liqMsg(5) as never, BTC);
    expect(ev).toMatchObject({
      side: 2,
      px: 5_900_010,
      avgPx: '59012.3456',
      qty: 10,
      filled: 10,
      T: 5,
    });
    rec.liqFeed.stop();
  });

  it('Abriss öffnet eine liq-Lücke, die nächste Verbindung schließt sie', () => {
    const { rec, socks, writer } = setup();
    rec.liqFeed.start();
    socks[0]!.send('btcusdt@markPrice@1s', { e: 'markPriceUpdate' });
    socks[0]!.close();
    expect(rec.sym.get('BTCUSDT')!.liqGapFrom).not.toBeNull();
    expect(writer.queued).toBe(1);
    rec.liqFeed.stop();
  });
});

describe('Notbremse Platte', () => {
  it('zuerst Rohdaten, dann Minuten, zuletzt Liquidationen; mit Hysterese zurück', () => {
    let free = 100 * 1024 ** 3;
    const { rec } = setup({}, () => free);
    const sb = rec.sym.get('BTCUSDT')!.book;
    const GB = 1024 ** 3;
    free = 19 * GB;
    rec.checkDisk();
    expect(rec.brake).toEqual({ diff: true, minute: false, liq: false });
    expect(sb.isDiffPaused).toBe(true);
    free = 11 * GB;
    rec.checkDisk();
    expect(rec.brake).toEqual({ diff: true, minute: true, liq: false });
    free = 7 * GB;
    rec.checkDisk();
    expect(rec.brake).toEqual({ diff: true, minute: true, liq: true });
    free = 20.5 * GB; // über der Schwelle, aber innerhalb der Hysterese für diff
    rec.checkDisk();
    expect(rec.brake).toEqual({ diff: true, minute: false, liq: false });
    free = 21.5 * GB;
    rec.checkDisk();
    expect(rec.brake).toEqual({ diff: false, minute: false, liq: false });
    expect(sb.isDiffPaused).toBe(false);
    expect(rec.health().reasons).not.toContain('Notbremse Platte aktiv');
  });
});

describe('Schreib-Warteschlange (ohne DB)', () => {
  it('Rückstau: verwirft zuerst die ältesten Rohdaten, dann Minuten, nie Lücken; meldet die Lücken', () => {
    const drops: string[] = [];
    const w = new BookWriter(
      { host: 'x', port: 1, user: 'u', password: 'p', database: 'd' },
      {
        maxQueueBytes: 100_000,
        rowPx: () => 100,
        onDiffDropped: (s, from) => drops.push(`diff:${s}:${from}`),
        onMinuteDropped: (s, from, to) => drops.push(`min:${s}:${from}:${to}`),
      },
    );
    const block = (t: number) => ({
      symId: 1,
      t0: t,
      tLast: t + 9000,
      uFirst: t,
      uLast: t + 1,
      nMsg: 2,
      nLev: 3,
      data: new Uint8Array(20_000),
    });
    w.gapOpen(1, 'book', 5, 'x');
    for (let i = 0; i < 4; i++) w.diffBlock(block(i * 10_000));
    expect(drops).toEqual([]);
    w.diffBlock(block(40_000)); // > 100 000 Bytes → älteste Blöcke weg
    expect(drops).toEqual(['diff:1:0']);
    expect(w.queueBytes).toBeLessThanOrEqual(80_000);
    expect(w.dropped.diff).toBe(2);
    const rows = Array.from({ length: 700 }, (_, i) => ({
      ts: 60_000,
      side: 1 as const,
      px: i,
      qms: 1,
      qMax: 1,
      qEnd: 1,
      inc: 0,
      dec: 0,
      coverMs: 60_000,
      complete: true,
    }));
    w.minuteRows(1, 60_000, rows);
    expect(drops.at(-1)).toMatch(/^(diff|min):1:/);
  });
});

describe('Schreibpfad: nie in komprimierte Chunks', () => {
  it('Minuten und Liquidationen älter als 3 Tage werden nicht gesendet, sondern als Lücke gemeldet', () => {
    const now = Date.parse('2026-11-30T12:00:00Z');
    const drops: string[] = [];
    const w = new BookWriter(
      { host: 'x', port: 1, user: 'u', password: 'p', database: 'd' },
      {
        maxQueueBytes: 1e9,
        rowPx: () => 100,
        now: () => now,
        onMinuteDropped: (s, f, t) => drops.push(`min:${s}:${f}:${t}`),
        onLiqDropped: (s, f) => drops.push(`liq:${s}:${f}`),
      },
    );
    const old = now - 3 * 86_400_000 - 60_000;
    const row = {
      side: 1 as const,
      px: 1,
      qms: 1,
      qMax: 1,
      qEnd: 1,
      inc: 0,
      dec: 0,
      coverMs: 60_000,
      complete: true,
    };
    w.minuteRows(1, old, [{ ...row, ts: old }]);
    w.minuteRows(1, now - 60_000, [{ ...row, ts: now - 60_000 }]);
    const liq = {
      symbol: 'BTCUSDT',
      E: 0,
      side: 1 as const,
      px: 1,
      avgPx: '1',
      qty: 1,
      filled: 1,
      lastQ: 1,
      status: 'FILLED',
      orderType: 'LIMIT',
      tif: 'IOC',
    };
    w.liq(1, { ...liq, T: old });
    w.liq(1, { ...liq, T: now - 1000 });
    expect(w.queued).toBe(2);
    expect(w.dropped.stale).toBe(2);
    expect(drops).toEqual([`min:1:${old}:${old + 60_000}`, `liq:1:${old}`]);
  });
});

describe('Konfiguration', () => {
  it('Standardwerte und Grenzen', () => {
    const c = bookConfig({});
    expect(c.symbols.map((s) => s.name)).toEqual(['BTCUSDT', 'ETHUSDT']);
    expect(c).toMatchObject({
      diffEnabled: true,
      retentionDays: 14,
      windowBp: 100,
      stepBp: 10,
      keepBp: 500,
      blockMs: 10_000,
      checkMs: 300_000,
      edgeBp: 15,
      edgeGainBp: 10,
      edgeMinMs: 30_000,
      weightPerMin: 120,
      ipWeightMax: 1200,
      httpPort: 7702,
    });
    expect(c.rowTicks).toEqual({ BTCUSDT: 10, ETHUSDT: 10 });
    expect(bookConfig({ OF_BOOK_DIFF: '0', OF_BOOK_DIFF_RETENTION_DAYS: '3' })).toMatchObject({
      diffEnabled: false,
      retentionDays: 3,
    });
    expect(bookConfig({ OF_BOOK_ROW_TICKS: 'BTCUSDT:5,ETHUSDT:20' }).rowTicks).toEqual({
      BTCUSDT: 5,
      ETHUSDT: 20,
    });
    expect(() => bookConfig({ OF_BOOK_DIFF: 'ja' })).toThrow(/0 oder 1/);
    expect(() => bookConfig({ OF_BOOK_DIFF_RETENTION_DAYS: '0' })).toThrow();
    expect(() => bookConfig({ OF_BOOK_WEIGHT_PER_MIN: '2400' })).toThrow();
    expect(bookConfig({ OF_BOOK_EDGE_BP: '0' }).edgeBp).toBe(0);
    expect(() => bookConfig({ OF_BOOK_EDGE_BP: '500' })).toThrow();
    expect(() => bookConfig({ OF_BOOK_EDGE_MIN_MS: '1000' })).toThrow();
    expect(() => bookConfig({ OF_BOOK_SYMBOLS: 'XYZ' })).toThrow(/Unbekanntes Symbol/);
    expect(() => bookDbConfig({})).toThrow(/OF_BOOK_DB_PASSWORD/);
    expect(() =>
      bookDbConfig({
        OF_BOOK_DB_PASSWORD: 'x',
        OF_BOOK_DB_USER: 'of_admin',
        OF_DB_USER: 'of_admin',
      }),
    ).toThrow(/Admin/);
    expect(bookDbConfig({ OF_BOOK_DB_PASSWORD: 'x' }).user).toBe('of_book');
  });
});

describe('Rand-Prüfung (OF_BOOK_EDGE_BP)', () => {
  // Markt: Mitte 60 000,00, Tick 0,10, REST-Schnappschuss 300 Stufen je Seite (Reichweite ≈ 7 Bp).
  // Standard im Test: Schwelle 5 Bp, Mindestgewinn 2 Bp → wirksame Schwelle min(5, 7 − 2) ≈ 5 Bp.
  function edgeSetup(extra: Record<string, string> = {}) {
    let t = 1_795_000_000_000;
    const h = setup(
      {
        OF_BOOK_CHECK_MS: '300000',
        OF_BOOK_EDGE_BP: '5',
        OF_BOOK_EDGE_GAIN_BP: '2',
        ...extra,
      },
      () => 100 * 1024 ** 3,
      () => t,
    );
    h.rec.depth.start();
    const depth = h.socks[0]!;
    const sendSym = (sym: string, drift = 0) =>
      depth.send(`${sym.toLowerCase()}@depth@100ms`, rawDepth(h.mkts[sym]!.next(100, drift), sym));
    const send = (drift = 0) => sendSym('BTCUSDT', drift);
    const st = h.rec.sym.get('BTCUSDT')!;
    const tick = () => (h.rec as unknown as { tick(): void }).tick();
    return {
      ...h,
      st,
      send,
      sendSym,
      tick,
      advance: (ms: number) => (t += ms),
      now: () => t,
    };
  }
  async function synced(h: ReturnType<typeof edgeSetup>, syms = ['BTCUSDT']) {
    for (let i = 0; i < 3; i++) for (const s of syms) h.sendSym(s);
    await tickAsync(); // Synchronisations-Schnappschüsse
    for (const s of syms) h.sendSym(s);
    for (const s of syms) expect(h.rec.sym.get(s)!.book.sync.state).toBe('synced');
    h.tick(); // misst und plant die 5-min-Prüfung (frühestens in 150 s)
  }
  /** Rand-Prüfung auswerten lassen: Antwort abwarten, ein Ereignis (Prüfung bei u ≥ L), ein Takt. */
  async function settle(h: ReturnType<typeof edgeSetup>, syms = ['BTCUSDT']) {
    await tickAsync();
    for (const s of syms) h.sendSym(s);
    h.advance(1000);
    h.tick();
  }

  it('Kurs nähert sich dem Rand: zusätzliche Prüfung, Bereich folgt dem Preis, keine Neusynchronisation', async () => {
    const h = edgeSetup();
    await synced(h);
    const calls0 = h.restCalls();
    const before = { ...h.st.book.sync.coverage };
    expect(h.st.edge.reachBp!).toBeGreaterThan(6);
    expect(h.st.edge.thresholdBp!).toBeCloseTo(Math.min(5, h.st.edge.reachBp! - 2), 0);
    expect(h.st.edge.marginBp!).toBeGreaterThan(h.st.edge.thresholdBp!);
    h.tick();
    expect(h.restCalls()).toBe(calls0); // weit vom Rand: nichts
    // 600 Ticks (≈ 10 Bp) nach unten: Gebote nahe der Mitte jenseits des bekannten Bereichs
    h.advance(31_000);
    h.send(-600);
    h.tick();
    expect(h.restCalls()).toBe(calls0 + 1);
    expect(h.st.edge).toMatchObject({ checks: 1, passed: 0, errors: 0 });
    h.tick(); // Prüfung läuft: keine zweite
    expect(h.restCalls()).toBe(calls0 + 1);
    await settle(h);
    const sy = h.st.book.sync;
    expect(sy.stats.checksPassed).toBe(1);
    expect(sy.stats.resyncs).toBe(0);
    expect(sy.coverage.bidLo).toBeLessThan(before.bidLo);
    expect(h.st.edge).toMatchObject({ checks: 1, passed: 1, ineffective: 0, streak: 0 });
    expect(h.st.edge.marginBp!).toBeGreaterThan(h.st.edge.thresholdBp!);
    // der 5-min-Takt beginnt mit der Rand-Prüfung neu
    expect(h.st.nextCheck).toBeGreaterThan(h.now() + 250_000);
    const he = h.rec.health().symbols.BTCUSDT!.edge;
    expect(he).toMatchObject({ checks: 1, passed: 1, failed: 0, sideMissing: false });
    expect(he.reachBp).toBeGreaterThan(6);
    h.rec.depth.stop();
  });

  it('ruhiger Markt, Schwelle über der Reichweite des Schnappschusses: kein Dauertakt (wirksame Schwelle)', async () => {
    // edgeBp 15 > Reichweite ≈ 7 Bp: nach der alten Regel (Schwelle = edgeBp) wäre der Abstand immer < 15 und
    // jede Prüfung „knapp darüber" – Rand-Prüfung alle 30 s. Jetzt: Schwelle = Reichweite − 10 < 0.
    const h = edgeSetup({ OF_BOOK_EDGE_BP: '15', OF_BOOK_EDGE_GAIN_BP: '10' });
    await synced(h);
    expect(h.st.edge.thresholdBp!).toBeLessThan(0);
    for (let i = 0; i < 1800; i++) {
      h.advance(1000);
      h.send();
      h.tick();
      if (i % 50 === 0) await settle(h); // Takt-Prüfungen auswerten
    }
    expect(h.st.edge.checks).toBe(0);
    // nur der 5-min-Takt: 30 min → höchstens 7 Prüfungen
    expect(h.st.book.sync.stats.checksPassed).toBeLessThanOrEqual(7);
    expect(h.st.book.sync.stats.resyncs).toBe(0);
    h.rec.depth.stop();
  });

  it('Backoff nur bei wirkungslosen Prüfungen (bestanden, Abstand nicht gewachsen): danach 60, 120, 240 s', async () => {
    const h = edgeSetup();
    await synced(h);
    h.st.book.sync.coverageMarginBp = () => 0; // Abstand scheinbar immer zu klein, Markt ruhig
    const at: number[] = [];
    let calls = h.restCalls();
    for (let i = 0; i < 1000; i++) {
      h.advance(1000);
      h.tick();
      if (h.restCalls() > calls) {
        calls = h.restCalls();
        at.push(h.now());
        await tickAsync();
        h.send();
      }
    }
    const gaps = at.slice(1).map((x, i) => x - at[i]!);
    // Mindestabstand 30 s · 2^(wirkungslose in Folge); danach übernimmt der 5-min-Takt
    expect(gaps.slice(0, 3)).toEqual([60_000, 120_000, 240_000]);
    expect(h.st.edge.ineffective).toBeGreaterThanOrEqual(3);
    expect(h.st.edge.streak).toBeGreaterThanOrEqual(3);
    expect(h.st.book.sync.stats.resyncs).toBe(0);
    h.rec.depth.stop();
  });

  it('Budget: Rand nur bis 60, Takt bis 80 von 120 verbraucht; Sperre nach 429; je Phase einmal gezählt', async () => {
    // genau an der Grenze: 40 verbraucht → Rand-Prüfung (danach 60)
    const a = edgeSetup();
    await synced(a);
    a.advance(61_000); // Synchronisation aus dem Minutenfenster
    a.rest.budget.take(40);
    a.send(-600);
    const c0 = a.restCalls();
    a.tick();
    expect(a.restCalls()).toBe(c0 + 1);
    expect(a.rest.budget.used()).toBe(60);
    a.rec.depth.stop();

    // 60 verbraucht → keine Rand-Prüfung, kein Warten; über mehrere Takte nur EINE gezählte Phase
    const b = edgeSetup();
    await synced(b);
    b.advance(61_000);
    b.rest.budget.take(60);
    b.send(-600);
    const c1 = b.restCalls();
    for (let i = 0; i < 5; i++) {
      b.advance(1000);
      b.tick();
    }
    expect(b.restCalls()).toBe(c1);
    expect(b.st.edge.budgetBlocked).toBe(1);
    // Takt-Prüfung fällig bei 70 verbraucht: verschoben (nur noch 40 frei nach ihr wären 30), danach nachgeholt
    b.rest.budget.take(10);
    b.st.nextCheck = b.now();
    b.tick();
    expect(b.restCalls()).toBe(c1);
    expect(b.st.edge.timerDeferred).toBe(1);
    b.advance(61_000); // Minutenfenster leer
    b.tick();
    expect(b.restCalls()).toBe(c1 + 1);
    b.rec.depth.stop();

    // Sperre nach 429/418: weder Rand- noch Takt-Prüfung
    const c = edgeSetup();
    await synced(c);
    c.advance(61_000);
    c.rest.budget.block(120_000);
    c.send(-600);
    const c2 = c.restCalls();
    c.tick();
    c.st.nextCheck = c.now();
    c.advance(1000);
    c.tick();
    expect(c.restCalls()).toBe(c2);
    expect(c.st.edge.budgetBlocked).toBe(1);
    expect(c.st.edge.timerDeferred).toBe(1);
    c.rec.depth.stop();
  });

  it('zwei Symbole gleichzeitig am Rand gegen das gemeinsame Budget', async () => {
    const h = edgeSetup({ OF_BOOK_SYMBOLS: 'BTCUSDT,ETHUSDT' });
    await synced(h, ['BTCUSDT', 'ETHUSDT']);
    h.advance(61_000);
    h.rest.budget.take(20); // danach passt genau eine Rand-Prüfung (20 + 20 + 60 = 100, 40 + 20 + 60 = 120 …)
    h.rest.budget.take(20);
    h.sendSym('BTCUSDT', -600);
    h.sendSym('ETHUSDT', -600);
    h.calls.length = 0;
    h.tick();
    expect(h.calls).toEqual(['BTCUSDT']); // 40 → 60 verbraucht, ETH wartet
    const eth = h.rec.sym.get('ETHUSDT')!;
    expect(eth.edge.budgetBlocked).toBe(1);
    await settle(h, ['BTCUSDT', 'ETHUSDT']);
    h.advance(61_000);
    h.tick();
    expect(h.calls).toEqual(['BTCUSDT', 'ETHUSDT']);
    await settle(h, ['BTCUSDT', 'ETHUSDT']);
    expect(h.st.edge.passed).toBe(1);
    expect(eth.edge.passed).toBe(1);
    expect(h.rest.budget.used()).toBeLessThanOrEqual(120);
    h.rec.depth.stop();
  });

  it('Rand-Prüfung mit Abweichung: Neusynchronisation wie bei der Takt-Prüfung, gezählt als failed, kein Backoff', async () => {
    const h = edgeSetup();
    await synced(h);
    h.advance(31_000);
    h.send(-600);
    // Börsenstand weicht im bekannten Bereich ab (eine Stufe nahe der neuen Mitte)
    h.hook.snap = (s) => {
      s.asks[5]!.q += 1;
    };
    h.tick();
    expect(h.st.edge.checks).toBe(1);
    h.hook.snap = null;
    await settle(h);
    const sy = h.st.book.sync;
    expect(sy.stats.checksFailed).toBe(1);
    expect(sy.stats.resyncs).toBe(1);
    expect(h.st.edge).toMatchObject({ failed: 1, passed: 0, streak: 0 });
    // die Neusynchronisation läuft normal weiter (Schnappschuss-Backoff 1 s, echte Zeit)
    h.send();
    await new Promise((r) => setTimeout(r, 1100));
    for (let i = 0; i < 3; i++) h.send();
    await tickAsync();
    h.send();
    expect(sy.state).toBe('synced');
    h.rec.depth.stop();
  });

  it('Antwort nach Verbindungsabbruch/Neusynchronisation: übersprungen, kein Backoff, kein Fehler', async () => {
    const h = edgeSetup();
    await synced(h);
    h.advance(31_000);
    h.send(-600);
    h.tick();
    expect(h.st.edge.checks).toBe(1);
    h.st.book.sync.disconnected('test'); // Antwort kommt erst danach
    await tickAsync();
    h.advance(1000);
    h.tick();
    expect(h.st.edge).toMatchObject({
      skipped: 1,
      failed: 0,
      passed: 0,
      streak: 0,
      marginBp: null,
    });
    expect(h.st.parseErrors).toBe(0);
    h.rec.depth.stop();
  });

  it('Abschalter: OF_BOOK_EDGE_BP=0 – nur der 5-min-Takt', async () => {
    const off = edgeSetup({ OF_BOOK_EDGE_BP: '0' });
    await synced(off);
    const c1 = off.restCalls();
    off.advance(31_000);
    off.send(-2000);
    off.tick();
    expect(off.restCalls()).toBe(c1);
    expect(off.st.edge.checks).toBe(0);
    off.st.nextCheck = off.now();
    off.tick();
    expect(off.restCalls()).toBe(c1 + 1);
    off.rec.depth.stop();
  });

  it('ein Fehler in der Rand-Prüfung stört die Aufzeichnung nicht', async () => {
    const h = edgeSetup();
    await synced(h);
    h.st.book.sync.coverageMarginBp = () => {
      throw new Error('kaputt');
    };
    h.advance(31_000);
    expect(() => h.tick()).not.toThrow();
    h.tick();
    expect(h.st.edge.errors).toBe(2);
    h.send();
    expect(h.st.book.sync.state).toBe('synced');
    expect(h.st.book.sync.stats.resyncs).toBe(0);
    expect(h.st.parseErrors).toBe(0);
    h.rec.depth.stop();
  });
});

describe('Binance-Zugriff', () => {
  it('Diff-Nachricht exakt in Ganzzahlen', () => {
    const e = parseDepthEvent(
      {
        e: 'depthUpdate',
        E: 12,
        T: 10,
        s: 'BTCUSDT',
        U: 5,
        u: 9,
        pu: 4,
        b: [['59000.10', '1.234']],
        a: [['59000.20', '0.000']],
      },
      BTC,
    );
    expect(e).toEqual({
      E: 12,
      T: 10,
      U: 5,
      u: 9,
      pu: 4,
      levels: [
        { side: 1, px: 5_900_010, q: 1234 },
        { side: 2, px: 5_900_020, q: 0 },
      ],
    });
    expect(() =>
      parseDepthEvent({ E: 1, T: 1, s: 'B', U: 1, u: 1.5, pu: 0, b: [], a: [] }, BTC),
    ).toThrow();
  });

  it('Budget: eigenes Minutenbudget und Rücksicht auf den IP-Stand beider Prozesse', () => {
    let t = 60_000 * 1000;
    const b = new BookWeightBudget(40, 1200, () => t);
    expect(b.waitFor(20)).toBe(0);
    b.take(20);
    b.take(20);
    expect(b.waitFor(20)).toBe(60_000);
    t += 60_001;
    expect(b.waitFor(20)).toBe(0);
    b.serverUsed = 1190; // der Trade-Recorder hat viel verbraucht
    expect(b.waitFor(20)).toBeGreaterThan(0);
    t += 60_000;
    expect(b.waitFor(20)).toBe(0); // neue Minute
  });

  it('REST: 429 sperrt bis Retry-After', async () => {
    let t = 0;
    const b = new BookWeightBudget(120, 1200, () => t);
    const rest = new BookRest(
      'http://x',
      b,
      (async () =>
        new Response('{}', {
          status: 429,
          headers: { 'retry-after': '7' },
        })) as unknown as typeof fetch,
    );
    await expect(rest.depth('BTCUSDT')).rejects.toThrow(/429/);
    expect(b.waitFor(20)).toBe(7000);
    t = 7000;
    expect(b.waitFor(20)).toBe(0);
  });
});

describe('Resync-Sturm und Absturzschleife gegen das Budget', () => {
  it('40 Schnappschuss-Anforderungen hintereinander: nie mehr als das Minutenbudget, Rücksicht auf die IP', async () => {
    let t = 1_800_000_000_000;
    const budget = new BookWeightBudget(120, 1200, () => t);
    const calls: number[] = [];
    let ip = 0;
    const fetchFn = (async () => {
      calls.push(t);
      ip += 20;
      return new Response('{"lastUpdateId":1,"T":1,"bids":[],"asks":[]}', {
        status: 200,
        headers: { 'x-mbx-used-weight-1m': String(ip) },
      });
    }) as unknown as typeof fetch;
    const rest = new BookRest('http://x', budget, fetchFn, async (ms) => {
      t += ms;
      if (Math.floor(t / 60_000) !== Math.floor((t - ms) / 60_000)) ip = 0; // IP-Zähler je Kalenderminute
    });
    for (let i = 0; i < 40; i++) await rest.depth('BTCUSDT');
    expect(calls).toHaveLength(40);
    for (const c of calls)
      expect(calls.filter((x) => x > c - 60_000 && x <= c).length * 20).toBeLessThanOrEqual(120);
    // ≈ 6 je Minute → 40 Anforderungen brauchen ≥ 6 min
    expect(calls.at(-1)! - calls[0]!).toBeGreaterThanOrEqual(6 * 60_000);
    // Die IP ist schon fast voll (Trade-Recorder): warten bis zur nächsten Minute
    const b2 = new BookWeightBudget(120, 1200, () => t);
    b2.serverUsed = 1185;
    expect(b2.waitFor(20)).toBeGreaterThan(0);
  });

  it('Backoff der Neusynchronisation und des Starts nach Neustarts', () => {
    expect([0, 1, 2, 3, 7, 30].map(snapshotDelayMs)).toEqual([0, 1000, 2000, 4000, 60_000, 60_000]);
    expect([1, 2, 3, 4, 6, 10].map(startDelayMs)).toEqual([
      0, 10_000, 20_000, 40_000, 160_000, 300_000,
    ]);
  });
});

describe('DualFeed', () => {
  it('Stille → Neuaufbau mit Backoff; Daten der neuen Verbindung melden „up"', () => {
    let now = 0;
    const timers: { at: number; fn: () => void }[] = [];
    const socks: FakeSocket[] = [];
    const ups: string[] = [];
    const f = new DualFeed({
      url: 'ws://x',
      factory: (u) => {
        const s = new FakeSocket(u);
        socks.push(s);
        return s;
      },
      onMessage: () => {},
      onUp: () => ups.push('up'),
      onDown: (r) => ups.push(`down:${r.split(' ')[0]}`),
      silenceMs: 10_000,
      now: () => now,
      setTimer: (fn, ms) => timers.push({ at: now + ms, fn }),
      clearTimer: () => {},
    });
    const run = (to: number) => {
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const x = timers[0];
        if (!x || x.at > to) break;
        timers.shift();
        now = x.at;
        x.fn();
      }
      now = to;
    };
    f.start();
    socks[0]!.send('s', {});
    expect(ups).toEqual(['up']);
    run(12_000);
    expect(ups).toEqual(['up', 'down:keine']);
    run(14_000);
    expect(socks).toHaveLength(2);
    socks[1]!.send('s', {});
    expect(ups.at(-1)).toBe('up');
    expect(f.reconnects).toBe(1);
    f.stop();
  });
});
