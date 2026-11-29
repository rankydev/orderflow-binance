// Globaler Abfrage-Begrenzer (Etappe 6): Obergrenze, Vorrang (aktives Panel, sichtbar), kein Verhungern
// (Alterung), Abbruch (wartend/laufend), Zusammenlegen gleicher Abfragen, Kapazität nach SSE-Zahl.
import { describe, expect, it } from 'vitest';
import {
  ABORT_RELEASE_MS,
  FetchLimiter,
  LIMITER_AGE_MS,
  limiterCapacity,
} from '../src/lib/fetch-limiter.ts';
import { RequestQueue } from '../src/lib/request-queue.ts';

interface Pending {
  url: string;
  init: RequestInit;
  resolve: (r: Response) => void;
  reject: (e: unknown) => void;
}

function harness(cap = 2) {
  let now = 0;
  let active: string | null = 'A';
  let capacity = cap;
  const pending: Pending[] = [];
  const started: string[] = [];
  let maxConcurrent = 0;
  const lim = new FetchLimiter({
    capacity: () => capacity,
    isActive: (p) => p === null || p === active,
    now: () => now,
    fetchFn: (url, init) =>
      new Promise<Response>((resolve, reject) => {
        const p: Pending = { url, init, resolve, reject };
        pending.push(p);
        started.push(url);
        maxConcurrent = Math.max(maxConcurrent, pending.length);
        init.signal?.addEventListener('abort', () => {
          const i = pending.indexOf(p);
          if (i >= 0) pending.splice(i, 1);
          reject(new DOMException('Aborted', 'AbortError'));
        });
      }),
  });
  const finish = async (url: string, body = url) => {
    const i = pending.findIndex((p) => p.url === url);
    if (i < 0) throw new Error(`nicht laufend: ${url}`);
    const [p] = pending.splice(i, 1);
    p!.resolve(new Response(body));
    await new Promise((r) => setTimeout(r, 0));
  };
  return {
    lim,
    pending,
    started,
    finish,
    max: () => maxConcurrent,
    setNow: (t: number) => (now = t),
    setActive: (p: string | null) => (active = p),
    setCap: (c: number) => (capacity = c),
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('FetchLimiter', () => {
  it('Kapazität: 6 − offene SSE − 1 Reserve, mindestens 1', () => {
    expect(limiterCapacity(0)).toBe(5);
    expect(limiterCapacity(1)).toBe(4);
    expect(limiterCapacity(2)).toBe(3);
    expect(limiterCapacity(9)).toBe(1);
  });

  it('Obergrenze wird nie überschritten, Wartende laufen nach', async () => {
    const h = harness(2);
    const ps = ['u1', 'u2', 'u3', 'u4', 'u5'].map((u) =>
      h.lim.fetch(u, {}, { panel: 'A', urgent: true }),
    );
    expect(h.pending).toHaveLength(2);
    expect(h.lim.stats.queued).toBe(3);
    for (const u of ['u1', 'u2', 'u3', 'u4', 'u5']) {
      await h.finish(u);
      expect(h.pending.length).toBeLessThanOrEqual(2);
    }
    expect(await Promise.all(ps.map((p) => p.then((r) => r.text())))).toEqual([
      'u1',
      'u2',
      'u3',
      'u4',
      'u5',
    ]);
    expect(h.max()).toBe(2);
    expect(h.lim.stats.maxInFlight).toBe(2);
  });

  it('Vorrang: aktives Panel vor dem anderen, sichtbar vor Vorabladen', async () => {
    const h = harness(1);
    void h.lim.fetch('blocker', {}, { panel: 'A', urgent: true });
    void h.lim.fetch('B-pre', {}, { panel: 'B', urgent: false });
    void h.lim.fetch('B-vis', {}, { panel: 'B', urgent: true });
    void h.lim.fetch('A-pre', {}, { panel: 'A', urgent: false });
    void h.lim.fetch('A-vis', {}, { panel: 'A', urgent: true });
    for (const u of ['blocker', 'A-vis', 'A-pre', 'B-vis', 'B-pre']) await h.finish(u);
    expect(h.started).toEqual(['blocker', 'A-vis', 'A-pre', 'B-vis', 'B-pre']);
  });

  it('Vorrang folgt dem aktiven Panel auch für schon Wartende', async () => {
    const h = harness(1);
    void h.lim.fetch('blocker', {}, { panel: 'A', urgent: true });
    void h.lim.fetch('A1', {}, { panel: 'A', urgent: true });
    void h.lim.fetch('B1', {}, { panel: 'B', urgent: true });
    h.setActive('B');
    await h.finish('blocker');
    expect(h.started.at(-1)).toBe('B1');
  });

  it('kein Verhungern: eine alte Vorabladen-Abfrage des anderen Panels überholt neue dringende', async () => {
    const h = harness(1);
    void h.lim.fetch('blocker', {}, { panel: 'A', urgent: true });
    void h.lim.fetch('old', {}, { panel: 'B', urgent: false }); // Rang 3
    let t = 0;
    let n = 0;
    // ständig neue dringende Abfragen des aktiven Panels (Rang 0)
    for (let i = 0; i < 20 && !h.started.includes('old'); i++) {
      t += 500;
      h.setNow(t);
      void h.lim.fetch(`new${n++}`, {}, { panel: 'A', urgent: true });
      await h.finish(h.pending[0]!.url);
    }
    expect(h.started).toContain('old');
    // spätestens nach 3 Rängen Alterung
    expect(t).toBeLessThanOrEqual(3 * LIMITER_AGE_MS + 1000);
  });

  it('Abbruch wartend: aus der Warteschlange, nie gestartet; laufend: Platz frei für den Nächsten', async () => {
    const h = harness(1);
    const acRun = new AbortController();
    const acWait = new AbortController();
    const run = h.lim.fetch('run', { signal: acRun.signal }, { panel: 'A', urgent: true });
    const wait = h.lim.fetch('wait', { signal: acWait.signal }, { panel: 'A', urgent: true });
    void h.lim.fetch('next', {}, { panel: 'A', urgent: true });
    acWait.abort();
    await expect(wait).rejects.toMatchObject({ name: 'AbortError' });
    acRun.abort();
    await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    await flush();
    // der Browser gibt die Verbindung erst kurz nach dem Abbruch frei: Platz erst nach ABORT_RELEASE_MS
    expect(h.started).toEqual(['run']);
    await new Promise((r) => setTimeout(r, ABORT_RELEASE_MS + 5));
    expect(h.started).toEqual(['run', 'next']);
    expect(h.lim.stats.aborted).toBe(2);
    // schon abgebrochenes Signal: gar nicht erst eingereiht
    const ac = new AbortController();
    ac.abort();
    await expect(
      h.lim.fetch('x', { signal: ac.signal }, { panel: 'A', urgent: true }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('gleiche Abfrage zweier Panels: eine Netzabfrage, jeder liest seine Kopie', async () => {
    const h = harness(4);
    const a = h.lim.fetch('/bars?x', {}, { panel: 'A', urgent: true });
    const b = h.lim.fetch('/bars?x', {}, { panel: 'B', urgent: true });
    expect(h.pending).toHaveLength(1);
    await h.finish('/bars?x', 'DATA');
    expect(await (await a).text()).toBe('DATA');
    expect(await (await b).text()).toBe('DATA');
    expect(h.lim.stats.coalesced).toBe(1);
    // anderer Cache-Modus (Neuladen am Cache vorbei) wird nicht mit dem normalen zusammengelegt
    void h.lim.fetch('/bars?y', {}, { panel: 'A', urgent: true });
    void h.lim.fetch('/bars?y', { cache: 'no-cache' }, { panel: 'A', urgent: true });
    expect(h.pending.filter((p) => p.url === '/bars?y')).toHaveLength(2);
  });

  it('zusammengelegt: Abbruch des einen lässt die Abfrage für den anderen weiterlaufen', async () => {
    const h = harness(4);
    const acA = new AbortController();
    const a = h.lim.fetch('/t', { signal: acA.signal }, { panel: 'A', urgent: true });
    const b = h.lim.fetch('/t', {}, { panel: 'B', urgent: true });
    acA.abort();
    await expect(a).rejects.toMatchObject({ name: 'AbortError' });
    expect(h.pending).toHaveLength(1);
    expect(h.pending[0]!.init.signal?.aborted).toBe(false);
    await h.finish('/t', 'ok');
    expect(await (await b).text()).toBe('ok');
    // beide abgebrochen → Netzabfrage abgebrochen; eine neue gleiche hängt sich nicht an die tote
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const c1 = h.lim.fetch('/u', { signal: ac1.signal }, { panel: 'A', urgent: true });
    const c2 = h.lim.fetch('/u', { signal: ac2.signal }, { panel: 'B', urgent: true });
    ac1.abort();
    ac2.abort();
    await expect(c1).rejects.toBeTruthy();
    await expect(c2).rejects.toBeTruthy();
    const c3 = h.lim.fetch('/u', {}, { panel: 'A', urgent: true });
    await flush();
    await h.finish('/u', 'fresh');
    expect(await (await c3).text()).toBe('fresh');
  });

  it('Fehler der Netzabfrage erreicht alle Abnehmer; Kapazität sinkt mit mehr SSE', async () => {
    const h = harness(2);
    const a = h.lim.fetch('/e', {}, { panel: 'A', urgent: true });
    const b = h.lim.fetch('/e', {}, { panel: 'B', urgent: true });
    h.pending.splice(0, 1)[0]!.reject(new TypeError('net'));
    await expect(a).rejects.toThrow('net');
    await expect(b).rejects.toThrow('net');
    await flush();
    h.setCap(1);
    void h.lim.fetch('1', {}, { panel: 'A', urgent: true });
    void h.lim.fetch('2', {}, { panel: 'A', urgent: true });
    expect(h.pending).toHaveLength(1);
    h.setCap(2);
    h.lim.pump();
    expect(h.pending).toHaveLength(2);
  });

  it('mit RequestQueue: Priorität des Bedarfs steuert „sichtbar"; zwei Queues teilen die Grenze', async () => {
    const h = harness(3);
    const loaded: string[] = [];
    const mk = (panel: string) =>
      new RequestQueue(
        (k) => loaded.push(k),
        () => {},
        h.lim.bind(panel, (p) => p === 0),
        4,
      );
    const qa = mk('A');
    const qb = mk('B');
    const wants = (pre: string) =>
      [0, 1, 2, 3].map((i) => ({ key: `${pre}${i}`, url: `${pre}${i}`, priority: i }));
    qb.setWanted(wants('b'), new Set(wants('b').map((w) => w.key)));
    qa.setWanted(wants('a'), new Set(wants('a').map((w) => w.key)));
    // b0..b2 liefen schon (frei), danach: a0 (aktiv, sichtbar) vor b3/a1…
    expect(h.pending.map((p) => p.url)).toEqual(['b0', 'b1', 'b2']);
    await h.finish('b0');
    expect(h.pending.map((p) => p.url)).toContain('a0');
    while (h.pending.length > 0) await h.finish(h.pending[0]!.url);
    expect(loaded.sort()).toEqual(['a0', 'a1', 'a2', 'a3', 'b0', 'b1', 'b2', 'b3']);
    expect(h.max()).toBe(3);
    expect(h.pending).toHaveLength(0);
    // an fetch geht keine Priorität (RequestInit.priority ist im Browser ein anderes Feld)
    void qa.setWanted([{ key: 'z', url: 'z', priority: 0 }], new Set(['z']));
    expect(h.pending[0]!.init).not.toHaveProperty('priority');
    await h.finish('z');
  });

  it('Platz bleibt belegt, bis der Inhalt gelesen ist; Abbruch beim Lesen gibt ihn nach ABORT_RELEASE_MS frei', async () => {
    const started: string[] = [];
    let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
    const lim = new FetchLimiter({
      capacity: () => 1,
      isActive: () => true,
      fetchFn: (url, init) => {
        started.push(url);
        if (url !== 'slow') return Promise.resolve(new Response('x'));
        const body = new ReadableStream<Uint8Array>({ start: (c) => void (ctrl = c) });
        init.signal?.addEventListener('abort', () =>
          ctrl?.error(new DOMException('Aborted', 'AbortError')),
        );
        return Promise.resolve(new Response(body));
      },
    });
    const ac = new AbortController();
    const slow = lim.fetch('slow', { signal: ac.signal }, { panel: 'A', urgent: true });
    const next = lim.fetch('next', {}, { panel: 'A', urgent: true });
    await flush();
    // Kopfzeilen sind da, der Inhalt noch nicht: der Platz ist weiter belegt
    ctrl!.enqueue(new Uint8Array([1, 2]));
    await flush();
    expect(started).toEqual(['slow']);
    expect(lim.stats.inFlight).toBe(1);
    ac.abort();
    await expect(slow).rejects.toMatchObject({ name: 'AbortError' });
    await flush();
    expect(started).toEqual(['slow']);
    await new Promise((r) => setTimeout(r, ABORT_RELEASE_MS + 5));
    expect(started).toEqual(['slow', 'next']);
    expect(await (await next).text()).toBe('x');
  });
});
