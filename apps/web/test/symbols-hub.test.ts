// /symbols app-weit (Etappe 6): ein Laden für zwei Panels, eine Auffrischung, Abmelden stoppt den Timer,
// Fehler (503 + Retry-After früher erneut), refetch am Zwischenspeicher vorbei.
import { describe, expect, it } from 'vitest';
import { SymbolsHttpError } from '../src/lib/api.ts';
import { SymbolsHub } from '../src/lib/symbols-hub.ts';
import type { SymbolsResponse } from '../src/lib/types.ts';

function harness() {
  let now = 0;
  const timers: { at: number; f: () => void; id: number }[] = [];
  let ids = 0;
  let calls = 0;
  let fail: unknown = null;
  const resolvers: ((r: SymbolsResponse) => void)[] = [];
  const hub = new SymbolsHub(
    {
      symbols: () => {
        calls++;
        if (fail) return Promise.reject(fail);
        return new Promise<SymbolsResponse>((res) => resolvers.push(res));
      },
    },
    {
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
      signal: () => new AbortController().signal,
    },
  );
  const resp = (n: number) =>
    ({ schema: 2, symbols: [{ name: `S${n}` }] }) as unknown as SymbolsResponse;
  const advance = async (ms: number) => {
    const end = now + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const t = timers[0];
      if (!t || t.at > end) break;
      timers.shift();
      now = t.at;
      t.f();
      await Promise.resolve();
    }
    now = end;
  };
  return {
    hub,
    calls: () => calls,
    resolveAll: async (n: number) => {
      for (const r of resolvers.splice(0)) r(resp(n));
      await new Promise((r) => setTimeout(r, 0));
    },
    advance,
    timers,
    setFail: (e: unknown) => (fail = e),
    setNow: (t: number) => (now = t),
  };
}

describe('SymbolsHub', () => {
  it('zwei Panels starten gleichzeitig: eine Abfrage; danach kurz aus dem Zwischenspeicher', async () => {
    const h = harness();
    const a = h.hub.load(1000);
    const b = h.hub.load(1000);
    expect(h.calls()).toBe(1);
    await h.resolveAll(1);
    expect((await a).symbols).toBe((await b).symbols);
    h.setNow(10_000);
    await h.hub.load(1000);
    expect(h.calls()).toBe(1);
    h.setNow(40_000); // nicht mehr frisch
    void h.hub.load(1000);
    expect(h.calls()).toBe(2);
  });

  it('eine Auffrischung für alle Abonnenten; ohne Abonnenten kein Timer', async () => {
    const h = harness();
    const got: string[] = [];
    const offA = h.hub.subscribe((r) => got.push(`a:${r.symbols[0]!.name}`));
    const offB = h.hub.subscribe((r) => got.push(`b:${r.symbols[0]!.name}`));
    expect(h.timers).toHaveLength(1);
    await h.advance(5 * 60_000);
    expect(h.calls()).toBe(1);
    await h.resolveAll(7);
    expect(got).toEqual(['a:S7', 'b:S7']);
    expect(h.timers).toHaveLength(1); // nächste Runde geplant
    offA();
    offB();
    expect(h.timers).toHaveLength(0);
    expect(h.hub.subscribers).toBe(0);
  });

  it('503 mit Retry-After: früher erneut; Fehler an die Abonnenten', async () => {
    const h = harness();
    const errs: unknown[] = [];
    h.hub.subscribe(
      () => {},
      (e) => errs.push(e),
    );
    h.setFail(new SymbolsHttpError(503, 3_000));
    await h.advance(5 * 60_000);
    await new Promise((r) => setTimeout(r, 0));
    expect(errs).toHaveLength(1);
    expect(h.timers).toHaveLength(1);
    const next = h.timers[0]!.at - 5 * 60_000;
    expect(next).toBe(3_000);
  });

  it('refetch geht am Zwischenspeicher vorbei; gleichzeitige teilen sich eine Abfrage', async () => {
    const h = harness();
    void h.hub.load(1000);
    await h.resolveAll(1);
    const r1 = h.hub.refetch(1000);
    const r2 = h.hub.refetch(1000);
    expect(h.calls()).toBe(2);
    await h.resolveAll(2);
    expect((await r1).symbols[0]!.name).toBe('S2');
    expect(await r2).toBe(await r1);
  });
});
