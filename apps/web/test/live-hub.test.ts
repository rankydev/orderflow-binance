// LiveHub (Etappe 6): eine SSE-Verbindung je Symbol, Referenzzählung, Symbolwechsel, zwei Panels mit
// gleichem/verschiedenem Symbol, unsichtbarer Tab, Fehler/Neuverbinden, Zähler offener Verbindungen.
import {
  LIVE_RETAIN_MS,
  LIVE_WIRE_VERSION,
  STATUS_UNKNOWN,
  type LiveMsg,
} from '@orderflow/core/browser';
import { describe, expect, it } from 'vitest';
import { LIVE_HIDDEN_DISCONNECT_MS, type EventSourceLike } from '../src/lib/live.ts';
import { LiveHub } from '../src/lib/live-hub.ts';

const T0 = Date.UTC(2026, 10, 25);
const status = { ...STATUS_UNKNOWN, recorder: true, stream: true };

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
  msg(m: LiveMsg) {
    this.onmessage?.({ data: JSON.stringify(m) });
  }
}

function snap(sym: string, seq = 0): LiveMsg {
  return {
    v: LIVE_WIRE_VERSION,
    t: 'snap',
    sym,
    seq,
    serverMs: T0 + 5,
    committedTo: T0,
    from: T0 - LIVE_RETAIN_MS,
    price: 100,
    eventMs: T0 + 5,
    bars: [],
    status,
  };
}
function tick(sym: string, seq: number): LiveMsg {
  return {
    v: LIVE_WIRE_VERSION,
    t: 'tick',
    sym,
    seq,
    serverMs: T0 + 6,
    price: 101,
    eventMs: T0 + 6,
    bars: [],
  };
}

function harness() {
  let now = 0;
  const timers: { at: number; f: () => void; id: number }[] = [];
  let ids = 0;
  const es: FakeES[] = [];
  let vis: 'visible' | 'hidden' = 'visible';
  const listeners = new Set<() => void>();
  let counts = 0;
  let maxOpen = 0;
  const hub = new LiveHub({
    base: 'http://x',
    factory: (u) => {
      const e = new FakeES(u);
      es.push(e);
      maxOpen = Math.max(maxOpen, es.filter((x) => !x.closed).length);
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
    doc: {
      get visibilityState() {
        return vis;
      },
      addEventListener: (_: string, f: () => void) => listeners.add(f),
      removeEventListener: (_: string, f: () => void) => listeners.delete(f),
    } as unknown as Document,
    onCount: () => counts++,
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
  const setVis = (v: 'visible' | 'hidden') => {
    vis = v;
    for (const f of [...listeners]) f();
  };
  const openES = () => es.filter((e) => !e.closed);
  return {
    hub,
    es,
    openES,
    advance,
    setVis,
    listeners,
    counts: () => counts,
    maxOpen: () => maxOpen,
  };
}

describe('LiveHub', () => {
  it('zwei Panels, gleiches Symbol: eine Verbindung, ein LiveBook, beide werden benachrichtigt', () => {
    const h = harness();
    const ka: string[] = [];
    const kb: string[] = [];
    const a = h.hub.subscribe((k) => ka.push(k));
    const b = h.hub.subscribe((k) => kb.push(k));
    a.setSymbol('BTCUSDT');
    b.setSymbol('BTCUSDT');
    expect(h.openES()).toHaveLength(1);
    expect(h.hub.refCount('BTCUSDT')).toBe(2);
    h.es[0]!.onopen?.({});
    h.es[0]!.msg(snap('BTCUSDT'));
    h.es[0]!.msg(tick('BTCUSDT', 1));
    expect(a.book).toBe(b.book);
    expect(a.book?.ready).toBe(true);
    expect(ka).toContain('snap');
    expect(kb).toContain('snap');
    expect(kb.filter((k) => k === 'tick')).toHaveLength(1);
    expect(a.uiState()).toBe('live');
    expect(b.uiState()).toBe('live');
  });

  it('verschiedene Symbole: zwei Verbindungen; Status je Panel korrekt', () => {
    const h = harness();
    const a = h.hub.subscribe(() => {});
    const b = h.hub.subscribe(() => {});
    a.setSymbol('BTCUSDT');
    b.setSymbol('ETHUSDT');
    expect(h.openES().map((e) => e.url)).toEqual([
      'http://x/api/v1/live?sym=BTCUSDT',
      'http://x/api/v1/live?sym=ETHUSDT',
    ]);
    expect(h.hub.openCount).toBe(2);
    h.es[0]!.onopen?.({});
    h.es[0]!.msg(snap('BTCUSDT'));
    expect(a.uiState()).toBe('live');
    expect(b.uiState()).toBe('disconnected'); // ETH noch ohne snap
    expect(a.book).not.toBe(b.book);
  });

  it('Symbolwechsel: Verbindung nur neu, wenn nötig; alte schließt erst ohne Abnehmer; nie > 2 offen', () => {
    const h = harness();
    const a = h.hub.subscribe(() => {});
    const b = h.hub.subscribe(() => {});
    a.setSymbol('BTCUSDT');
    b.setSymbol('ETHUSDT');
    // B wechselt auf das Symbol von A: keine neue Verbindung, ETH schließt
    b.setSymbol('BTCUSDT');
    expect(h.es).toHaveLength(2);
    expect(h.es[1]!.closed).toBe(true);
    expect(h.hub.refCount('BTCUSDT')).toBe(2);
    // A wechselt weg: BTC bleibt für B offen, SOL neu
    a.setSymbol('SOLUSDT');
    expect(h.es[0]!.closed).toBe(false);
    expect(h.openES().map((e) => e.url.split('=')[1])).toEqual(['BTCUSDT', 'SOLUSDT']);
    // B wechselt auf ein drittes Symbol: BTC schließt, bevor ETH öffnet
    b.setSymbol('ETHUSDT');
    expect(h.es[0]!.closed).toBe(true);
    expect(h.maxOpen()).toBe(2);
    expect(h.hub.symbols.sort()).toEqual(['ETHUSDT', 'SOLUSDT']);
  });

  it('gemeinsame Verbindung: ein später dazukommendes Panel bekommt sofort den Stand', () => {
    const h = harness();
    const a = h.hub.subscribe(() => {});
    a.setSymbol('BTCUSDT');
    h.es[0]!.onopen?.({});
    h.es[0]!.msg(snap('BTCUSDT'));
    const kb: string[] = [];
    const b = h.hub.subscribe((k) => kb.push(k));
    b.setSymbol('BTCUSDT');
    expect(kb).toEqual(['conn']);
    expect(b.book?.ready).toBe(true);
    expect(b.uiState()).toBe('live');
  });

  it('close: Referenz frei, letzte schließt die Verbindung und den Sichtbarkeits-Listener; keine Meldungen danach', () => {
    const h = harness();
    const kb: string[] = [];
    const a = h.hub.subscribe(() => {});
    const b = h.hub.subscribe((k) => kb.push(k));
    a.setSymbol('BTCUSDT');
    b.setSymbol('BTCUSDT');
    expect(h.listeners.size).toBe(1);
    b.close();
    h.es[0]!.onopen?.({});
    expect(kb).toEqual(['conn']); // nur die erste Meldung beim Anmelden
    expect(h.openES()).toHaveLength(1);
    a.close();
    expect(h.openES()).toHaveLength(0);
    expect(h.listeners.size).toBe(0);
    expect(h.hub.symbols).toEqual([]);
    a.close(); // doppelt: ohne Wirkung
    expect(h.hub.stats).toEqual({ created: 1, closed: 1 });
  });

  it('10× an/aus: Zähler kehren auf null zurück (kein Leck)', () => {
    const h = harness();
    const a = h.hub.subscribe(() => {});
    a.setSymbol('BTCUSDT');
    for (let i = 0; i < 10; i++) {
      const b = h.hub.subscribe(() => {});
      b.setSymbol(i % 2 ? 'BTCUSDT' : 'ETHUSDT');
      expect(h.hub.openCount).toBeLessThanOrEqual(2);
      b.close();
    }
    expect(h.hub.openCount).toBe(1);
    expect(h.hub.refCount('BTCUSDT')).toBe(1);
    expect(h.listeners.size).toBe(1);
  });

  it('unsichtbarer Tab: nach 30 s alle Verbindungen getrennt (paused), beim Sichtbarwerden neu', () => {
    const h = harness();
    const a = h.hub.subscribe(() => {});
    const b = h.hub.subscribe(() => {});
    a.setSymbol('BTCUSDT');
    b.setSymbol('ETHUSDT');
    const c0 = h.counts();
    h.setVis('hidden');
    h.advance(LIVE_HIDDEN_DISCONNECT_MS + 1);
    expect(h.hub.openCount).toBe(0);
    expect(a.paused && b.paused).toBe(true);
    expect(h.counts()).toBeGreaterThan(c0); // Begrenzer erfährt die freien Verbindungen
    h.setVis('visible');
    expect(h.hub.openCount).toBe(2);
    expect(h.openES()).toHaveLength(2);
  });

  it('Fehler: Neuverbinden mit Backoff, weiterhin eine Verbindung für beide Panels', () => {
    const h = harness();
    const a = h.hub.subscribe(() => {});
    const b = h.hub.subscribe(() => {});
    a.setSymbol('BTCUSDT');
    b.setSymbol('BTCUSDT');
    h.es[0]!.onerror?.({});
    expect(h.hub.openCount).toBe(0);
    expect(a.uiState()).toBe('disconnected');
    h.advance(1_400); // 1 s (+ ≤ 30 % Streuung)
    expect(h.openES()).toHaveLength(1);
    h.es[1]!.onopen?.({});
    h.es[1]!.msg(snap('BTCUSDT'));
    expect(a.book).toBe(b.book);
    expect(b.uiState()).toBe('live');
    // Sequenzsprung: sofort neu, wieder genau eine
    h.es[1]!.msg(tick('BTCUSDT', 5));
    h.advance(0);
    expect(h.openES()).toHaveLength(1);
  });

  it('detach (TPO-Ansicht): Verbindung frei, Symbolwechsel nur vorgemerkt; attach verbindet das neue', () => {
    const h = harness();
    const kinds: string[] = [];
    const a = h.hub.subscribe((k) => kinds.push(k));
    const b = h.hub.subscribe(() => {});
    a.setSymbol('BTCUSDT');
    b.setSymbol('ETHUSDT');
    a.detach();
    expect(h.hub.openCount).toBe(1);
    expect(a.isDetached).toBe(true);
    expect(a.uiState()).toBe('disconnected');
    a.setSymbol('ETHUSDT'); // im TPO gewechselt: keine Verbindung, nur vorgemerkt
    expect(h.es.filter((e) => e.url.endsWith('BTCUSDT') && !e.closed)).toHaveLength(0);
    expect(h.hub.refCount('ETHUSDT')).toBe(1);
    const before = h.es.length;
    a.attach(); // teilt die Verbindung von B
    expect(h.es.length).toBe(before);
    expect(h.hub.refCount('ETHUSDT')).toBe(2);
    expect(kinds.at(-1)).toBe('conn');
    a.detach();
    a.close();
    expect(h.hub.refCount('ETHUSDT')).toBe(1);
    expect(h.maxOpen()).toBe(2);
  });
});
