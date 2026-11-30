// Live-Kanäle für Buch/Liquidationen (Etappe B): ch nur bei Angebot des Servers (neuer Client + alter
// Server), URL ohne ch exakt wie bisher, Vereinigung der Panels je Symbol (weiterhin eine Verbindung),
// entprelltes Neuverbinden bei Kanalwechsel, Tiefe aus dsnap/ddelta, Folgesprung → neu verbinden,
// Liquidationen, Zustände (bookUiState).
import {
  BOOK_WIRE_VERSION,
  depthDeltaMsg,
  depthSnapMsg,
  LIVE_RETAIN_MS,
  LIVE_WIRE_VERSION,
  STATUS_UNKNOWN,
  type BookLiveMsg,
  type DepthState,
  type LiveMsg,
} from '@orderflow/core/browser';
import { describe, expect, it } from 'vitest';
import {
  BookLive,
  bookUiState,
  LIVE_CHANNEL_DEBOUNCE_MS,
  type EventSourceLike,
} from '../src/lib/live.ts';
import { LiveHub } from '../src/lib/live-hub.ts';

const T0 = Date.UTC(2026, 10, 30);

class FakeES implements EventSourceLike {
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  closed = false;
  readonly url: string;
  constructor(url: string) {
    this.url = url;
  }
  close() {
    this.closed = true;
  }
  msg(m: LiveMsg | BookLiveMsg) {
    this.onmessage?.({ data: JSON.stringify(m) });
  }
}

const snap = (sym: string): LiveMsg => ({
  v: LIVE_WIRE_VERSION,
  t: 'snap',
  sym,
  seq: 0,
  serverMs: T0,
  committedTo: T0,
  from: T0 - LIVE_RETAIN_MS,
  price: 100,
  eventMs: T0,
  bars: [],
  status: { ...STATUS_UNKNOWN, recorder: true, stream: true },
});
const st = (q: number): DepthState => ({
  T: T0,
  synced: true,
  grid: 10,
  bb: 1000,
  ba: 1010,
  loRow: 90,
  hiRow: 110,
  bids: new Map([[99, q]]),
  asks: new Map([[101, 2]]),
});
const bstat = (sym: string, recorder = true, synced = true): BookLiveMsg => ({
  v: BOOK_WIRE_VERSION,
  t: 'bstat',
  sym,
  serverMs: T0,
  status: { recorder, depthWs: true, synced, liqWs: true },
});

function harness() {
  let now = 0;
  const timers: { at: number; f: () => void; id: number }[] = [];
  let ids = 0;
  const es: FakeES[] = [];
  const hub = new LiveHub({
    base: 'http://x',
    factory: (u) => {
      const e = new FakeES(u);
      es.push(e);
      return e;
    },
    now: () => now,
    setTimer: (f, ms) => {
      const id = ++ids;
      timers.push({ at: now + ms, f, id });
      return id;
    },
    clearTimer: (id) => {
      const i = timers.findIndex((t) => t.id === id);
      if (i >= 0) timers.splice(i, 1);
    },
    doc: null,
  });
  const advance = (ms: number) => {
    const end = now + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const t = timers[0];
      if (!t || t.at > end) break;
      timers.shift();
      now = t.at;
      t.f();
    }
    now = end;
  };
  const open = () => es.filter((e) => !e.closed);
  return { hub, es, open, advance };
}

describe('Live-Kanäle', () => {
  it('alter Server (kein Angebot): nie ch, auch wenn eine Ebene Tiefe will', () => {
    const h = harness();
    const a = h.hub.subscribe(() => {});
    a.setChannels(['depth', 'liq']);
    a.setSymbol('BTCUSDT');
    expect(h.open()).toHaveLength(1);
    expect(h.es[0]!.url).toBe('http://x/api/v1/live?sym=BTCUSDT');
    h.advance(LIVE_CHANNEL_DEBOUNCE_MS * 2);
    expect(h.es).toHaveLength(1);
    expect(a.offers('depth')).toBe(false);
  });

  it('Angebot + Ebene an: ch erst mit Bedarf; Vereinigung zweier Panels; eine Verbindung', () => {
    const h = harness();
    h.hub.setOffered(['bars', 'liq', 'depth']);
    const a = h.hub.subscribe(() => {});
    const b = h.hub.subscribe(() => {});
    a.setSymbol('BTCUSDT');
    b.setSymbol('BTCUSDT');
    expect(h.es[0]!.url).toBe('http://x/api/v1/live?sym=BTCUSDT'); // noch kein Bedarf
    a.setChannels(['liq']);
    b.setChannels(['depth']);
    expect(h.es).toHaveLength(1); // entprellt
    h.advance(LIVE_CHANNEL_DEBOUNCE_MS);
    expect(h.open()).toHaveLength(1);
    expect(h.open()[0]!.url).toBe('http://x/api/v1/live?sym=BTCUSDT&ch=bars,liq,depth');
    // Panel B schaltet Tiefe ab → nur noch liq; Panel A schließt → zurück zu bars ohne ch
    b.setChannels([]);
    h.advance(LIVE_CHANNEL_DEBOUNCE_MS);
    expect(h.open()[0]!.url).toBe('http://x/api/v1/live?sym=BTCUSDT&ch=bars,liq');
    a.close();
    h.advance(LIVE_CHANNEL_DEBOUNCE_MS);
    expect(h.open()).toHaveLength(1);
    expect(h.open()[0]!.url).toBe('http://x/api/v1/live?sym=BTCUSDT');
  });

  it('Angebot fällt weg (Server zurückgerollt): ch verschwindet', () => {
    const h = harness();
    h.hub.setOffered(['bars', 'liq', 'depth']);
    const a = h.hub.subscribe(() => {});
    a.setChannels(['depth']);
    a.setSymbol('ETHUSDT');
    expect(h.es[0]!.url).toContain('&ch=bars,depth');
    h.hub.setOffered(undefined);
    h.advance(LIVE_CHANNEL_DEBOUNCE_MS);
    expect(h.open()[0]!.url).toBe('http://x/api/v1/live?sym=ETHUSDT');
  });

  it('Tiefe aus dsnap/ddelta, Liquidationen, Folgesprung → neu verbinden', () => {
    const h = harness();
    h.hub.setOffered(['bars', 'liq', 'depth']);
    const kinds: string[] = [];
    const a = h.hub.subscribe((k) => kinds.push(k));
    a.setChannels(['depth', 'liq']);
    a.setSymbol('BTCUSDT');
    const e = h.es[0]!;
    e.onopen?.({});
    e.msg(snap('BTCUSDT'));
    e.msg(bstat('BTCUSDT'));
    e.msg(depthSnapMsg('BTCUSDT', st(1), 5, T0));
    e.msg(depthDeltaMsg('BTCUSDT', st(1), st(4), 6, T0)!);
    e.msg({
      v: BOOK_WIRE_VERSION,
      t: 'liq',
      sym: 'BTCUSDT',
      serverMs: T0,
      ev: { T: T0, pos: 2, px: 1000, ap: '100', q: 3, z: 3, X: 'FILLED' },
    });
    expect(a.book?.ready).toBe(true); // Bars unberührt
    expect(a.bookLive!.depth.state.bids.get(99)).toBe(4);
    expect(a.bookLive!.liqs).toHaveLength(1);
    expect(kinds).toEqual(expect.arrayContaining(['snap', 'bstat', 'dsnap', 'ddelta', 'liq']));
    expect(bookUiState(true, true, a.bookLive, true)).toBe('ok');
    e.msg(depthDeltaMsg('BTCUSDT', st(4), st(5), 8, T0)!); // 7 fehlt
    expect(e.closed).toBe(true);
    h.advance(1);
    expect(h.open()).toHaveLength(1);
    expect(h.open()[0]!.url).toContain('&ch=bars,liq,depth');
  });
});

describe('BookLive / bookUiState', () => {
  it('Zustände: off, unrecorded, connecting, down, nosync, ok', () => {
    const b = new BookLive('BTCUSDT');
    expect(bookUiState(false, true, b, true)).toBe('off');
    // Symbol ohne Aufzeichnung: „nicht aufgezeichnet", auch wenn der Upstream fehlt
    b.apply(bstat('BTCUSDT', false, false), 0);
    expect(bookUiState(true, true, b, true, false)).toBe('unrecorded');
    expect(bookUiState(true, true, b, false, false)).toBe('unrecorded');
    b.status = null;
    expect(bookUiState(true, true, b, true)).toBe('connecting');
    b.apply(bstat('BTCUSDT', false, false), 0);
    expect(bookUiState(true, true, b, true)).toBe('down');
    b.apply(bstat('BTCUSDT', true, false), 0);
    expect(bookUiState(true, true, b, true)).toBe('nosync');
    expect(bookUiState(true, true, b, false)).toBe('ok'); // Liquidationen laufen ohne Buch
    b.apply(bstat('BTCUSDT', true, true), 0);
    b.apply(depthSnapMsg('BTCUSDT', st(1), 0, T0), 0);
    expect(bookUiState(true, true, b, true)).toBe('ok');
  });
  it('Book-Recorder weg verwirft die Tiefe', () => {
    const b = new BookLive('BTCUSDT');
    b.apply(depthSnapMsg('BTCUSDT', st(1), 0, T0), 0);
    expect(b.depth.ready).toBe(true);
    b.apply(bstat('BTCUSDT', false), 0);
    expect(b.depth.ready).toBe(false);
  });
});

describe('Kanäle beim ersten Verbinden', () => {
  it('Ebene schon vor dem Symbol an: genau eine Verbindung mit ch, kein Neuverbinden', () => {
    const h = harness();
    h.hub.setOffered(['bars', 'liq', 'depth']);
    const a = h.hub.subscribe(() => {});
    a.setChannels(['depth']);
    a.setSymbol('BTCUSDT');
    h.advance(LIVE_CHANNEL_DEBOUNCE_MS * 3);
    expect(h.es).toHaveLength(1);
    expect(h.es[0]!.url).toBe('http://x/api/v1/live?sym=BTCUSDT&ch=bars,depth');
  });
});

describe('Rollback auf einen Server ohne Kanäle', () => {
  async function run(status: number) {
    const h = harness();
    const probes: string[] = [];
    (h.hub as unknown as { o: { probe: (u: string) => Promise<number> } }).o.probe = async (u) => {
      probes.push(u);
      return status;
    };
    h.hub.setOffered(['bars', 'liq', 'depth']);
    const a = h.hub.subscribe(() => {});
    a.setChannels(['depth']);
    a.setSymbol('BTCUSDT');
    h.es[0]!.onerror?.({});
    h.advance(60_000);
    h.open()[0]!.onerror?.({});
    await Promise.resolve();
    await Promise.resolve();
    h.advance(60_000);
    h.advance(LIVE_CHANNEL_DEBOUNCE_MS);
    return { h, a, probes };
  }
  it('Server lehnt ch ab (400): ohne ch weiter (Trades-Live läuft)', async () => {
    const { h, a, probes } = await run(400);
    expect(probes[0]).toContain('&ch=bars,depth');
    expect(h.es[h.es.length - 1]!.url).toBe('http://x/api/v1/live?sym=BTCUSDT');
    expect(a.offers('depth')).toBe(false);
  });
  it('bloßer Netzfehler (Prüfung 200/503): Kanäle bleiben', async () => {
    const { h, a } = await run(503);
    expect(h.es[h.es.length - 1]!.url).toContain('&ch=bars,depth');
    expect(a.offers('depth')).toBe(true);
  });
});

describe('Naht nach Neuverbinden / Wiederkehr des Book-Recorders', () => {
  it('since = serverMs der bstat, mit der der Recorder erreichbar wurde; Epoche bei jeder Wiederkehr', () => {
    const b = new BookLive('BTCUSDT');
    expect(b.since).toBeNull();
    b.apply({ ...bstat('BTCUSDT'), serverMs: 1_000 }, 0);
    expect([b.epoch, b.since]).toEqual([1, 1_000]);
    b.apply({ ...bstat('BTCUSDT'), serverMs: 2_000 }, 0); // weiter erreichbar: keine neue Epoche
    expect([b.epoch, b.since]).toEqual([1, 1_000]);
    b.apply({ ...bstat('BTCUSDT', false, false), serverMs: 3_000 }, 0);
    b.apply({ ...bstat('BTCUSDT'), serverMs: 9_000 }, 0); // Upstream der API wieder da
    expect([b.epoch, b.since]).toEqual([2, 9_000]);
  });
});
