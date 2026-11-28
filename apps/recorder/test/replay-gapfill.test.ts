// Spool-Lücke beim Start (fillReplayGap): gezieltes REST-Füllen mit Grenzen. Fälle des Reviews:
// Lücke > REPLAY_GAP_PAGES Seiten (teilweise gefüllt, dann verworfen), von Binance bewiesen fehlende
// IDs (skipProvenMissing), 429 beim Füllen, und – der Fehler – gesperrtes Budget beim zweiten
// Symbol: nach 429/418 des ersten wartete fillReplayGap des zweiten in budget.take die ganze
// Sperrzeit (418: Minuten bis Tage) ab; rec.start() hing, kein WS, kein Health-Server.
import { DAY_MS, getSymbol } from '@orderflow/core';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BinanceRest, toItem, WeightBudget, type RawAgg, type RestSource } from '../src/binance.ts';
import { Recorder, REPLAY_GAP_PAGES, type LiveSink } from '../src/recorder.ts';
import { SpoolWriter } from '../src/spool.ts';
import type { SocketLike } from '../src/ws.ts';

const DAY = Date.UTC(2026, 10, 25) / DAY_MS;
const D0 = DAY * DAY_MS;
const BASE: Record<string, number> = { BTCUSDT: 7_000, ETHUSDT: 900_000 };
const N = 20_000;

function rows(sym: string): RawAgg[] {
  const a0 = BASE[sym]!;
  const px = sym === 'BTCUSDT' ? 60_000 : 3_000;
  return Array.from({ length: N }, (_, i) => ({
    a: a0 + i,
    p: (px + (i % 50) / 10).toFixed(1),
    q: '0.010',
    f: 2 * (a0 + i),
    l: 2 * (a0 + i),
    T: D0 + 1000 + i * 50,
    m: i % 3 === 0,
  }));
}

/** Spool je Symbol ohne die aggIds [from, from + n) (verlorener Frame, danach weitergeschrieben). */
function spoolWithGap(dir: string, sym: string, raw: RawAgg[], from: number, n: number): void {
  const w = new SpoolWriter(dir, sym);
  const items = [...raw.slice(0, from), ...raw.slice(from + n)].map((r) =>
    toItem(r, getSymbol(sym), false),
  );
  for (let i = 0; i < items.length; i += 4000) {
    w.append(items.slice(i, i + 4000));
    w.flush();
  }
  w.close();
}

const dead = (): SocketLike => ({
  onopen: null,
  onmessage: null,
  onclose: null,
  onerror: null,
  close() {},
});

function make(
  symbols: string[],
  dir: string,
  rest: RestSource,
  extra: { replayGapMaxTotalMs?: number; now?: () => number } = {},
) {
  const logs: { msg: string; f: Record<string, unknown> }[] = [];
  const sink: LiveSink = {
    startState: async (spec) => ({
      final: { day: DAY - 1, lastAggId: BASE[spec.name]! - 1, carry: null, cand: null },
      provisional: [],
      bigFloorN: null,
    }),
    writeMinute: async () => 'written',
    markGap: async () => {},
    markFrozen: async () => {},
    writeKlineChecks: async () => {},
  };
  const rec = new Recorder({
    symbols,
    wsUrl: 'wss://test.invalid',
    socketFactory: dead,
    rest,
    sink,
    spoolDir: dir,
    log: (msg, f = {}) => logs.push({ msg, f }),
    autoLoops: false,
    klineCheck: false,
    now: () => D0 + 4 * 3_600_000,
    ...extra,
  });
  return { rec, logs };
}

/** Eingespritzte Uhr (Recorder und Budget): Zeit läuft nur, wenn ein Test sie vorstellt. */
function fakeClock() {
  const c = {
    t: D0 + 4 * 3_600_000,
    now: () => c.t,
    sleep: async (ms: number) => void (c.t += ms),
  };
  return c;
}

/** RestSource über einer Liste je Symbol (fromId inklusive), zählt Aufrufe; jede Anfrage stellt die Uhr um `costMs` vor. */
function listRest(data: Record<string, RawAgg[]>, clock?: { t: number }, costMs = 0) {
  const calls: { sym: string; from: number; limit: number }[] = [];
  const rest: RestSource = {
    aggTrades: async (sym, from, limit) => {
      calls.push({ sym, from, limit });
      if (clock) clock.t += costMs;
      const src = data[sym]!;
      const i = src.findIndex((r) => r.a >= from);
      return i < 0 ? [] : src.slice(i, i + limit);
    },
    klines: async () => [],
  };
  return { rest, calls };
}

/** BinanceRest mit gefälschtem fetch: erste Antwort 429 (Retry-After), danach die Liste. */
function binance429(
  data: Record<string, RawAgg[]>,
  retryAfterS: number,
  clock?: ReturnType<typeof fakeClock>,
) {
  const urls: string[] = [];
  const fetchFn = (async (u: string | URL | Request) => {
    const url = new URL(String(u));
    urls.push(url.search);
    if (urls.length === 1)
      return new Response('{}', { status: 429, headers: { 'retry-after': String(retryAfterS) } });
    const src = data[url.searchParams.get('symbol')!]!;
    const from = Number(url.searchParams.get('fromId'));
    const i = src.findIndex((r) => r.a >= from);
    const body = i < 0 ? [] : src.slice(i, i + Number(url.searchParams.get('limit')));
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  const rest = new BinanceRest(
    'https://rest.test.invalid',
    clock ? new WeightBudget(600, clock.now, clock.sleep) : new WeightBudget(600),
    getSymbol,
    fetchFn,
  );
  return { rest, urls };
}

const stoppedAt = (logs: { msg: string; f: Record<string, unknown> }[], sym: string) =>
  logs.find((l) => l.msg.startsWith('spool replay stopped at gap') && l.f.symbol === sym);

describe('fillReplayGap (Spool-Lücke beim Start)', () => {
  it('Lücke > REPLAY_GAP_PAGES Seiten: teilweise gefüllt, dann Puffer verworfen und Einspielen beendet', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'of-gapfill-'));
    const raw = rows('BTCUSDT');
    spoolWithGap(dir, 'BTCUSDT', raw, 5_000, 6_000);
    const { rest, calls } = listRest({ BTCUSDT: raw });
    const { rec, logs } = make(['BTCUSDT'], dir, rest);
    await rec.start();
    const s = rec.sym.get('BTCUSDT')!;
    expect(calls.length).toBe(REPLAY_GAP_PAGES);
    expect(s.catchUpRows).toBe(REPLAY_GAP_PAGES * 1000);
    // bis zur erwarteten ID gefüllt, der Rest der Spool verworfen; REST holt später ab hier nach
    expect(s.feed.expected).toBe(BASE.BTCUSDT! + 5_000 + REPLAY_GAP_PAGES * 1000);
    expect(s.feed.gapOpen()).toBe(false);
    expect(s.feed.stats.buffered).toBe(0);
    expect(stoppedAt(logs, 'BTCUSDT')?.f.droppedRows).toBeGreaterThan(0);
    await rec.stop();
  });

  it('von Binance bewiesen fehlende IDs (skipProvenMissing): Lücke gilt als geschlossen', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'of-gapfill-'));
    const raw = rows('BTCUSDT');
    // Spool fehlen 20 IDs ab 8 000; Binance kennt die ersten 10 davon nicht
    spoolWithGap(dir, 'BTCUSDT', raw, 8_000, 20);
    const known = raw.filter((r) => r.a < BASE.BTCUSDT! + 8_000 || r.a >= BASE.BTCUSDT! + 8_010);
    const { rest, calls } = listRest({ BTCUSDT: known });
    const { rec, logs } = make(['BTCUSDT'], dir, rest);
    await rec.start();
    const s = rec.sym.get('BTCUSDT')!;
    expect(calls.length).toBe(1);
    expect(s.feed.stats.provenMissing).toBe(10);
    expect(s.catchUpRows).toBe(20); // eine Seite à 20 ab der ersten bekannten ID (10 davon Duplikate)
    expect(s.feed.expected).toBe(BASE.BTCUSDT! + N); // ganze Spool eingespielt
    expect(stoppedAt(logs, 'BTCUSDT')).toBeUndefined();
    await rec.stop();
  });

  it('429 beim Füllen: kein Warten, Einspielen endet an der Lücke; Budget bis Retry-After gesperrt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'of-gapfill-'));
    const raw = rows('BTCUSDT');
    spoolWithGap(dir, 'BTCUSDT', raw, 5_000, 3);
    const { rest, urls } = binance429({ BTCUSDT: raw }, 120);
    const { rec, logs } = make(['BTCUSDT'], dir, rest);
    await rec.start();
    const s = rec.sym.get('BTCUSDT')!;
    expect(urls.length).toBe(1);
    expect(s.feed.expected).toBe(BASE.BTCUSDT! + 5_000);
    expect(stoppedAt(logs, 'BTCUSDT')).toBeDefined();
    expect(rest.budgetWaitMs(20)).toBeGreaterThan(100_000);
    await rec.stop();
  });

  it('gesperrtes Budget beim zweiten Symbol: Füllen übersprungen statt die Sperrzeit abzuwarten', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'of-gapfill-'));
    const btc = rows('BTCUSDT');
    const eth = rows('ETHUSDT');
    spoolWithGap(dir, 'BTCUSDT', btc, 5_000, 3);
    spoolWithGap(dir, 'ETHUSDT', eth, 7_000, 3);
    // 418 mit Retry-After 1 h: ohne die Grenze hinge start() eine Stunde in budget.take
    const { rest, urls } = binance429({ BTCUSDT: btc, ETHUSDT: eth }, 3_600);
    const { rec, logs } = make(['BTCUSDT', 'ETHUSDT'], dir, rest);
    const t0 = Date.now();
    await rec.start();
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(urls.length).toBe(1); // nur die gescheiterte BTC-Anfrage, für ETH keine
    expect(rec.sym.get('BTCUSDT')!.feed.expected).toBe(BASE.BTCUSDT! + 5_000);
    expect(rec.sym.get('ETHUSDT')!.feed.expected).toBe(BASE.ETHUSDT! + 7_000);
    expect(stoppedAt(logs, 'ETHUSDT')).toBeDefined();
    const skip = logs.find(
      (l) => l.msg === 'spool replay gap: REST budget not available, skipping',
    );
    expect(skip?.f.symbol).toBe('ETHUSDT');
    expect(skip?.f.waitMs).toBeGreaterThan(3_000_000);
    expect(rec.stream).not.toBeNull(); // Start lief bis zum Stream durch
    await rec.stop();
  }, 10_000);

  it('Gesamtzeit des Füllens begrenzt (replayGapMaxTotalMs, eingespritzte Uhr)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'of-gapfill-'));
    const raw = rows('BTCUSDT');
    spoolWithGap(dir, 'BTCUSDT', raw, 5_000, 3_000); // 3 Seiten nötig
    const clock = fakeClock();
    const { rest, calls } = listRest({ BTCUSDT: raw }, clock, 12_000); // je Anfrage 12 s
    const { rec, logs } = make(['BTCUSDT'], dir, rest, { now: clock.now });
    await rec.start();
    expect(calls.length).toBe(3); // 0 s, 12 s, 24 s begonnen; nach 36 s > 30 s nicht weiter …
    const s2 = rec.sym.get('BTCUSDT')!;
    expect(s2.feed.expected).toBe(BASE.BTCUSDT! + N); // … die dritte Seite schloss die Lücke
    expect(stoppedAt(logs, 'BTCUSDT')).toBeUndefined();
    await rec.stop();

    // 4 Seiten nötig: die vierte begänne nach 36 s → übersprungen, Einspielen endet an der Lücke
    const dir2 = mkdtempSync(join(tmpdir(), 'of-gapfill-'));
    spoolWithGap(dir2, 'BTCUSDT', raw, 5_000, 4_000);
    const clock2 = fakeClock();
    const b = listRest({ BTCUSDT: raw }, clock2, 12_000);
    const r2 = make(['BTCUSDT'], dir2, b.rest, { now: clock2.now });
    await r2.rec.start();
    expect(b.calls.length).toBe(3);
    expect(stoppedAt(r2.logs, 'BTCUSDT')).toBeDefined();
    const skip = r2.logs.find((l) =>
      l.msg.startsWith('spool replay gap: REST budget not available'),
    );
    expect(skip?.f.elapsedMs).toBe(36_000);
    await r2.rec.stop();
  });

  it('kurze Sperre (≤ 5 s) beim zweiten Symbol: warten und füllen', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'of-gapfill-'));
    const btc = rows('BTCUSDT');
    const eth = rows('ETHUSDT');
    spoolWithGap(dir, 'BTCUSDT', btc, 5_000, 3);
    spoolWithGap(dir, 'ETHUSDT', eth, 7_000, 3);
    const clock = fakeClock();
    const { rest, urls } = binance429({ BTCUSDT: btc, ETHUSDT: eth }, 3, clock); // Retry-After 3 s
    const { rec, logs } = make(['BTCUSDT', 'ETHUSDT'], dir, rest, { now: clock.now });
    const t0 = clock.t;
    await rec.start();
    expect(urls.length).toBe(2); // BTC 429, ETH nach 3 s Wartezeit gefüllt
    expect(clock.t - t0).toBe(3_000);
    expect(rec.sym.get('BTCUSDT')!.feed.expected).toBe(BASE.BTCUSDT! + 5_000);
    expect(rec.sym.get('ETHUSDT')!.feed.expected).toBe(BASE.ETHUSDT! + N);
    expect(stoppedAt(logs, 'ETHUSDT')).toBeUndefined();
    await rec.stop();
  });
});
