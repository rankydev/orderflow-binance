// Gemeinsame Berechnung gleicher Anfragen (respond.ts) und Cache-Aufteilung final/nicht final:
// die Fälle, die das Review von Hand prüfen musste, als Unit-Tests.
import type { FastifyReply, FastifyRequest } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { ResponseCache, type CachedResponse } from '../src/cache.ts';
import { newCtx, type Deps } from '../src/context.ts';
import { inflightCount, serveVersioned, VERIFIED_MAX } from '../src/respond.ts';

function deps(): Deps {
  return {
    cfg: { nonFinalTtlMs: 10_000, nonFinalVerifyMs: 60_000 },
    cache: new ResponseCache(1_000_000),
  } as unknown as Deps;
}
function req(inm?: string): FastifyRequest {
  return {
    headers: inm ? { 'if-none-match': inm } : {},
    ctx: newCtx(),
  } as unknown as FastifyRequest;
}
interface FakeReply {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}
function rep(): FastifyReply & FakeReply {
  const r = {
    status: 200,
    headers: {} as Record<string, string>,
    body: undefined as unknown,
    header(k: string, v: string) {
      r.headers[k.toLowerCase()] = v;
      return r;
    },
    type(t: string) {
      r.headers['content-type'] = t;
      return r;
    },
    code(c: number) {
      r.status = c;
      return r;
    },
    send(b?: unknown) {
      r.body = b;
      return r;
    },
  };
  return r as unknown as FastifyReply & FakeReply;
}
const resp = (etag: string, final = false): CachedResponse => ({
  body: Buffer.from(`body-${etag}`),
  gzip: null,
  type: 'application/json',
  etag,
  final,
});
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
const PRE = { dataVersion: 'V', final: false };

describe('serveVersioned: gemeinsame Berechnung', () => {
  it('ein Wartender geht: die Abfrage läuft weiter, das Ergebnis wird gecacht', async () => {
    const d = deps();
    let aborted = false;
    let calls = 0;
    let release!: () => void;
    const compute = (ctx: ReturnType<typeof newCtx>) => {
      calls++;
      return new Promise<CachedResponse>((res, rej) => {
        release = () => res(resp('V'));
        ctx.ac.signal.addEventListener('abort', () => {
          aborted = true;
          rej(new Error('abgebrochen'));
        });
      });
    };
    const a = req();
    const b = req();
    const rb = rep();
    const pa = serveVersioned(d, a, rep(), 'k', PRE, compute).catch(
      (e: { status: number }) => e.status,
    );
    const pb = serveVersioned(d, b, rb, 'k', PRE, compute);
    await tick();
    expect(b.ctx.cache).toBe('shared');
    a.ctx.ac.abort();
    expect(await pa).toBe(499);
    expect(aborted).toBe(false);
    expect(inflightCount(d)).toBe(1);
    release();
    await pb;
    expect(calls).toBe(1);
    expect(String(rb.body)).toBe('body-V');
    expect(d.cache.has('k|V')).toBe(true);
    expect(inflightCount(d)).toBe(0);
  });

  it('alle Wartenden gehen: Abbruch der Abfrage, nichts gecacht, keine Flight-Leiche', async () => {
    const d = deps();
    let aborted = false;
    const compute = (ctx: ReturnType<typeof newCtx>) =>
      new Promise<CachedResponse>((_, rej) =>
        ctx.ac.signal.addEventListener('abort', () => {
          aborted = true;
          rej(new Error('DB-Abfrage abgebrochen'));
        }),
      );
    const a = req();
    const b = req();
    const pa = serveVersioned(d, a, rep(), 'k', PRE, compute).catch(
      (e: { status: number }) => e.status,
    );
    const pb = serveVersioned(d, b, rep(), 'k', PRE, compute).catch(
      (e: { status: number }) => e.status,
    );
    await tick();
    a.ctx.ac.abort();
    await tick();
    expect(aborted).toBe(false);
    b.ctx.ac.abort();
    await tick();
    expect(aborted).toBe(true);
    expect([await pa, await pb]).toEqual([499, 499]);
    expect(inflightCount(d)).toBe(0);
    expect(d.cache.has('k|V')).toBe(false);
    // eine neue Anfrage startet eine neue Berechnung
    let calls = 0;
    await serveVersioned(d, req(), rep(), 'k', PRE, async () => {
      calls++;
      return resp('V');
    });
    expect(calls).toBe(1);
  });

  it('Berechnung wirft: alle Wartenden bekommen den Fehler, nichts gecacht', async () => {
    const d = deps();
    let n = 0;
    const compute = async () => {
      n++;
      await tick(20);
      throw Object.assign(new Error('Datenbank nicht erreichbar'), { status: 503 });
    };
    const rs = await Promise.allSettled(
      [1, 2, 3].map(() => serveVersioned(d, req(), rep(), 'k', PRE, compute)),
    );
    expect(rs.map((r) => r.status)).toEqual(['rejected', 'rejected', 'rejected']);
    expect(rs.map((r) => (r as PromiseRejectedResult).reason.status)).toEqual([503, 503, 503]);
    expect(n).toBe(1);
    expect(inflightCount(d)).toBe(0);
    expect(d.cache.has('k|V')).toBe(false);
  });

  it('Snapshot-Version ≠ Katalog-Version: gespeichert unter der Snapshot-Version', async () => {
    const d = deps();
    const r = rep();
    await serveVersioned(d, req(), r, 'k', { dataVersion: 'OLD', final: false }, async () =>
      resp('NEW'),
    );
    expect(d.cache.has('k|NEW')).toBe(true);
    expect(d.cache.has('k|OLD')).toBe(false);
    expect(r.headers.etag).toBe('"NEW"');
  });

  it('If-None-Match = vorab berechnete Version → 304 ohne Berechnung; sonst Treffer aus dem Cache', async () => {
    const d = deps();
    let calls = 0;
    const compute = async () => {
      calls++;
      return resp('V', true);
    };
    const r1 = rep();
    await serveVersioned(d, req('"V"'), r1, 'k', { dataVersion: 'V', final: true }, compute);
    expect(r1.status).toBe(304);
    expect(r1.headers['cache-control']).toBe('public, max-age=604800');
    expect(calls).toBe(0);
    await serveVersioned(d, req(), rep(), 'k', { dataVersion: 'V', final: true }, compute);
    const q = req();
    await serveVersioned(d, q, rep(), 'k', { dataVersion: 'V', final: true }, compute);
    expect(calls).toBe(1);
    expect(q.ctx.cache).toBe('hit');
  });
});

describe('serveVersioned: Prüfung nicht finaler Vorab-Versionen (verify, liqzones N1)', () => {
  /** zählt Prüfungen (Metadaten) und Berechnungen (Block) */
  function counting(version: string | null = 'V', delay = 5) {
    const n = { verify: 0, compute: 0 };
    const verify = async () => {
      n.verify++;
      await tick(delay);
      return version;
    };
    const compute = async () => {
      n.compute++;
      return resp(version ?? 'V');
    };
    return { n, verify, compute };
  }

  it('viele Revalidierungen im Intervall: höchstens eine Prüfung, kein Rechnen – auch ohne Body-Cache', async () => {
    const d = deps();
    d.cfg.nonFinalTtlMs = 0; // Body-Cache läuft sofort ab: die Prüfung hängt nicht an ihm
    const { n, verify, compute } = counting();
    const go = async () => {
      const q = req('"V"');
      const r = rep();
      await serveVersioned(d, q, r, 'k', PRE, compute, { verify });
      return { status: r.status, cache: q.ctx.cache };
    };
    // gleichzeitig: eine gemeinsame Prüfung, alle 304
    const first = await Promise.all(Array.from({ length: 20 }, go));
    expect(first.every((x) => x.status === 304 && x.cache === 'verified')).toBe(true);
    expect(n).toEqual({ verify: 1, compute: 0 });
    // danach im Intervall: 304 ohne Prüfung
    for (let k = 0; k < 50; k++) expect(await go()).toEqual({ status: 304, cache: 'revalidated' });
    expect(n).toEqual({ verify: 1, compute: 0 });
    // nach Ablauf des Intervalls: wieder genau eine Prüfung
    const realNow = Date.now.bind(Date);
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 61_000);
    try {
      const again = await Promise.all(Array.from({ length: 10 }, go));
      expect(again.every((x) => x.status === 304)).toBe(true);
      expect(n).toEqual({ verify: 2, compute: 0 });
    } finally {
      spy.mockRestore();
    }
  });

  it('eine Berechnung zählt als Prüfung; abweichende oder unbestimmte Version → rechnen', async () => {
    const d = deps();
    const c = counting();
    // ohne If-None-Match: rechnen (Version V) → danach 304 ohne Prüfung
    await serveVersioned(d, req(), rep(), 'k', PRE, c.compute, { verify: c.verify });
    const r = rep();
    await serveVersioned(d, req('"V"'), r, 'k', PRE, c.compute, { verify: c.verify });
    expect(r.status).toBe(304);
    expect(c.n).toEqual({ verify: 0, compute: 1 });
    // Prüfung findet eine andere Version: kein 304, die Anfrage rechnet (Body-Cache abgelaufen)
    const d2 = deps();
    d2.cfg.nonFinalTtlMs = 0;
    const c2 = counting('NEU');
    const r2 = rep();
    await serveVersioned(d2, req('"V"'), r2, 'k', PRE, c2.compute, { verify: c2.verify });
    expect(r2.status).toBe(200);
    expect(r2.headers.etag).toBe('"NEU"');
    expect(c2.n).toEqual({ verify: 1, compute: 1 });
    // unbestimmt (null) oder gescheitert: ebenfalls rechnen (die Berechnung bestätigt V → 304)
    for (const verify of [async () => null, async () => Promise.reject(new Error('db'))]) {
      const c3 = counting();
      const q = req('"V"');
      const r3 = rep();
      await serveVersioned(deps(), q, r3, 'k', PRE, c3.compute, { verify });
      expect([r3.status, q.ctx.cache, c3.n.compute]).toEqual([304, 'miss', 1]);
    }
  });

  it('die Tabelle der Prüfungen bleibt begrenzt', async () => {
    const d = deps();
    const verify = async () => 'V';
    const compute = async () => resp('V');
    for (let k = 0; k < VERIFIED_MAX + 10; k++)
      await serveVersioned(d, req('"V"'), rep(), `k${k}`, PRE, compute, { verify });
    // die ältesten sind verdrängt: k0 prüft erneut, der jüngste nicht
    let n = 0;
    const counted = async () => {
      n++;
      return 'V';
    };
    await serveVersioned(d, req('"V"'), rep(), `k${VERIFIED_MAX + 9}`, PRE, compute, {
      verify: counted,
    });
    expect(n).toBe(0);
    await serveVersioned(d, req('"V"'), rep(), 'k0', PRE, compute, { verify: counted });
    expect(n).toBe(1);
  });
});

describe('ResponseCache: final und nicht final getrennt', () => {
  const e = (n: number, ttl: number | null): CachedResponse => ({
    body: Buffer.alloc(n),
    gzip: null,
    type: 'x',
    etag: 'e',
    final: ttl === null,
    expiresAt: ttl === null ? null : Date.now() + ttl,
  });

  it('nicht finale Einträge verdrängen keine finalen (Anteil ≤ 25 %)', () => {
    const c = new ResponseCache(100_000);
    for (let i = 0; i < 7; i++) c.set(`f${i}`, e(10_000, null));
    for (let i = 0; i < 50; i++) c.set(`t${i}`, e(5_000, 60_000));
    for (let i = 0; i < 7; i++) expect(c.has(`f${i}`), `f${i}`).toBe(true);
    expect(c.stats().nonFinalBytes).toBeLessThanOrEqual(25_000);
    expect(c.stats().bytes).toBeLessThanOrEqual(100_000);
    expect(c.has('t49')).toBe(true); // die jüngsten bleiben
    expect(c.has('t0')).toBe(false);
  });

  it('Cache voller finaler Einträge: ein nicht finaler Eintrag bleibt und ist ein Treffer (Review W-1)', () => {
    // Nachstellung des Befunds: 1 MB, 98 finale à 10 kB, dann 20 nicht finale → vorher 0 gespeichert
    const c = new ResponseCache(1_000_000);
    for (let i = 0; i < 98; i++) c.set(`f${i}`, e(10_000, null));
    for (let i = 0; i < 20; i++) c.set(`t${i}`, e(5_000, 60_000));
    expect(c.stats().nonFinalEntries).toBe(20);
    expect(c.get('t19')).toBeDefined();
    expect(c.get('t0')).toBeDefined();
    expect(c.stats().bytes).toBeLessThanOrEqual(1_000_000);
    // finale verdrängen nur finale
    for (let i = 98; i < 200; i++) c.set(`f${i}`, e(10_000, null));
    expect(c.stats().nonFinalEntries).toBe(20);
    expect(c.get('t5')).toBeDefined();
  });

  it('serveVersioned: bei vollem finalem Bereich kommt der laufende Tag beim zweiten Mal aus dem Cache', async () => {
    const d = deps();
    for (let i = 0; i < 200; i++) d.cache.set(`f${i}`, { ...e(10_000, null) });
    let calls = 0;
    const compute = async () => {
      calls++;
      return resp('N');
    };
    await serveVersioned(d, req(), rep(), 'newest', { dataVersion: 'N', final: false }, compute);
    const q = req();
    await serveVersioned(d, q, rep(), 'newest', { dataVersion: 'N', final: false }, compute);
    expect(calls).toBe(1);
    expect(q.ctx.cache).toBe('hit');
  });

  it('abgelaufene nicht finale Einträge werden beim Einfügen weggeräumt', () => {
    const c = new ResponseCache(1_000_000);
    c.set('old', e(1_000, -1));
    c.sweep(Date.now(), true);
    expect(c.has('old')).toBe(false);
    expect(c.stats().nonFinalBytes).toBe(0);
  });
});
