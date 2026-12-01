// Versionierte Antworten (Review W1): Revalidierung, Cache und Bündelung gleicher Anfragen, bevor
// eine Datenbankabfrage entsteht.
//
//   1. If-None-Match = vorab berechnete dataVersion (Katalog: Tagesversionen, ≤ pollMs alt) → 304,
//      ohne Datenabfrage und ohne Platz im Gleichzeitigkeitslimit. Mit `verify` gilt das für nicht
//      finale Antworten nur, solange die Version höchstens nonFinalVerifyMs zuvor gegen die Datenbank
//      geprüft wurde (eigene kleine Tabelle `Schlüssel|Version → geprüft um`, unabhängig vom Body-Cache;
//      eine Berechnung zählt als Prüfung). Danach prüft `verify` die Version einmal aus den Metadaten
//      (gemeinsam für gleichzeitige Anfragen desselben Schlüssels): stimmt sie → 304, sonst weiter wie
//      unten. So heilt sich eine Vorab-Version, deren Katalogstand veraltet ist (liqzones, N1).
//   2. Cache-Treffer unter (Schlüssel, dataVersion) – finale Antworten bis zur LRU-Verdrängung,
//      nicht finale höchstens nonFinalTtlMs lang.
//   3. Läuft dieselbe Berechnung schon, warten alle auf sie (ein Ansturm auf den laufenden Tag kostet
//      eine Abfrage). Die gemeinsame Abfrage bricht erst ab, wenn alle Wartenden abgebrochen haben.
//   4. Sonst rechnen: dataVersion und Daten stammen aus demselben Snapshot (compute); gespeichert wird
//      unter dieser dataVersion. Weicht sie vom Katalog ab, aktualisiert compute den Katalog.
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { CachedResponse } from './cache.ts';
import { newCtx, type Deps, type ReqCtx } from './context.ts';
import { HttpError } from './errors.ts';
import { cacheControl, matchesEtag, send } from './http.ts';

interface Flight {
  promise: Promise<CachedResponse>;
  ctx: ReqCtx;
  waiters: number;
}

const flights = new WeakMap<Deps, Map<string, Flight>>();

/** Geprüfte nicht finale Versionen: `Schlüssel|Version` → Zeitpunkt der Prüfung (ms). */
interface Verified {
  at: Map<string, number>;
  checks: Map<string, Promise<string | null>>;
}
/** Höchstzahl gemerkter Prüfungen (älteste zuerst verdrängt). */
export const VERIFIED_MAX = 4_096;
const verified = new WeakMap<Deps, Verified>();

function verifiedOf(deps: Deps): Verified {
  let v = verified.get(deps);
  if (!v) verified.set(deps, (v = { at: new Map(), checks: new Map() }));
  return v;
}

function markVerified(deps: Deps, vk: string, at: number): void {
  const m = verifiedOf(deps).at;
  m.delete(vk); // Einfügereihenfolge = Alter
  m.set(vk, at);
  if (m.size > VERIFIED_MAX) m.delete(m.keys().next().value!);
}

/** Stimmt die Version laut Datenbank? Gleichzeitige Prüfungen desselben Schlüssels teilen sich eine. */
async function verifyOnce(
  deps: Deps,
  vk: string,
  version: string,
  verify: (ctx: ReqCtx) => Promise<string | null>,
): Promise<boolean> {
  const { checks } = verifiedOf(deps);
  let p = checks.get(vk);
  if (!p) {
    const t = Date.now();
    p = verify(newCtx()).finally(() => checks.delete(vk));
    checks.set(vk, p);
    void p.then(
      (v) => {
        if (v === version) markVerified(deps, vk, t);
      },
      () => {},
    );
  }
  try {
    return (await p) === version;
  } catch {
    return false; // Prüfung gescheitert: normal weiter (Cache oder Berechnung)
  }
}

function flightsOf(deps: Deps): Map<string, Flight> {
  let m = flights.get(deps);
  if (!m) flights.set(deps, (m = new Map()));
  return m;
}

/** Anzahl laufender gemeinsamer Berechnungen (Diagnose/Tests). */
export function inflightCount(deps: Deps): number {
  return flightsOf(deps).size;
}

export async function serveVersioned(
  deps: Deps,
  req: FastifyRequest,
  reply: FastifyReply,
  key: string,
  pre: { dataVersion: string; final: boolean },
  compute: (ctx: ReqCtx) => Promise<CachedResponse>,
  /**
   * verify: Version aus den Metadaten der Datenbank neu bilden (ohne die Daten zu rechnen); null, wenn sie
   * sich so nicht bestimmen lässt (dann rechnet die Anfrage). Nur für nicht finale Vorab-Versionen.
   */
  opts: { verify?: (ctx: ReqCtx) => Promise<string | null> } = {},
): Promise<FastifyReply> {
  // `If-None-Match: *` heißt „irgendeine Fassung existiert": nur mit einer gespeicherten erfolgreichen
  // Antwort dieser Version beantworten, sonst rechnen (eine Ablehnung wird nie zu 304, Review Pass 3).
  const inm = req.headers['if-none-match'];
  const star = (Array.isArray(inm) ? inm.join(',') : (inm ?? '')).trim() === '*';
  const vk = `${key}|${pre.dataVersion}`;
  let ok: boolean;
  if (star) {
    const cached = deps.cache.peek(vk);
    ok = cached !== undefined && (cached.status ?? 200) === 200;
  } else if (!matchesEtag(req, pre.dataVersion)) ok = false;
  else if (opts.verify === undefined || pre.final) ok = true;
  else {
    // nicht final mit verify: 304 nur mit einer höchstens nonFinalVerifyMs alten Prüfung (s. oben)
    const at = verifiedOf(deps).at.get(vk);
    ok = at !== undefined && Date.now() - at < deps.cfg.nonFinalVerifyMs;
    if (!ok && (await verifyOnce(deps, vk, pre.dataVersion, opts.verify))) {
      req.ctx.cache = 'verified';
      req.ctx.bytes = 0;
      return notModified(reply, pre);
    }
  }
  if (ok) {
    req.ctx.cache = 'revalidated';
    req.ctx.bytes = 0;
    return notModified(reply, pre);
  }
  const ck = vk;
  const hit = deps.cache.get(ck);
  if (hit) {
    req.ctx.cache = 'hit';
    return send(req, reply, hit);
  }
  const all = flightsOf(deps);
  let f = all.get(ck);
  // eine schon abgebrochene Berechnung (alle Wartenden weg) nicht mehr teilen
  if (f?.ctx.ac.signal.aborted) f = undefined;
  if (f) req.ctx.cache = 'shared';
  else {
    req.ctx.cache = 'miss';
    const ctx = newCtx();
    ctx.src = req.ctx.src;
    ctx.rowsEstimate = req.ctx.rowsEstimate;
    const flight: Flight = { ctx, waiters: 0, promise: Promise.resolve(null as never) };
    const t0 = Date.now();
    flight.promise = (async () => {
      try {
        const r = await compute(ctx);
        r.expiresAt = r.final ? null : Date.now() + deps.cfg.nonFinalTtlMs;
        deps.cache.set(`${key}|${r.etag}`, r);
        // eine Berechnung prüft ihre Version gegen die Datenbank (Snapshot)
        if (opts.verify !== undefined && !r.final) markVerified(deps, `${key}|${r.etag}`, t0);
        return r;
      } finally {
        if (all.get(ck) === flight) all.delete(ck);
      }
    })();
    all.set(ck, (f = flight));
  }
  const flight = f;
  flight.waiters++;
  const signal = req.ctx.ac.signal;
  let left = false;
  const leave = () => {
    if (left) return;
    left = true;
    if (--flight.waiters === 0) flight.ctx.ac.abort();
  };
  const aborted = new Promise<never>((_, reject) => {
    const onAbort = () => {
      leave();
      reject(new HttpError(499, 'Client hat abgebrochen'));
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  aborted.catch(() => {});
  try {
    const r = await Promise.race([flight.promise, aborted]);
    req.ctx.db = flight.ctx.db;
    return send(req, reply, r);
  } finally {
    if (!signal.aborted) {
      left = true;
      flight.waiters--;
    }
  }
}

function notModified(reply: FastifyReply, pre: { dataVersion: string; final: boolean }) {
  reply.header('ETag', `"${pre.dataVersion}"`);
  reply.header('Cache-Control', cacheControl(pre.final));
  reply.header('Vary', 'Accept-Encoding, Origin');
  return reply.code(304).send();
}
