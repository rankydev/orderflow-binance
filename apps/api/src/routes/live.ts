// GET /api/v1/live?sym=…[&ch=bars,liq,depth] – Live-Strom (SSE, KONZEPT §5.7 und §13.11, Formate
// @orderflow/core wire.ts und book-wire.ts). `ch` ist optional: ohne Angabe genau der bisherige Strom
// (nur Bars); liq/depth nur, wenn der Verteiler sie anbietet (/symbols live.channels), sonst 400. Ohne
// Datenbank: der LiveHub hält eine Verbindung zum Recorder und verteilt. Die Antwort wird gekapert
// (reply.hijack), damit Fastify sie nicht abschließt; nginx puffert dank X-Accel-Buffering nicht.
import { parseChannels } from '@orderflow/core';
import type { FastifyInstance } from 'fastify';
import type { Deps } from '../context.ts';
import { badRequest, HttpError, notFound } from '../errors.ts';
import { Params, SYMBOL_RE } from '../params.ts';

export function registerLiveRoutes(app: FastifyInstance, deps: Deps): void {
  app.get('/api/v1/live', async (req, reply) => {
    const p = new Params(req.query);
    const sym = p.str('sym', SYMBOL_RE);
    const chRaw = p.strOpt('ch', /^[a-z,]{1,40}$/);
    p.done();
    const ch = chRaw === null ? ['bars' as const] : parseChannels(chRaw);
    if (!ch) throw badRequest('Parameter ch ungültig (bars,liq,depth; bars ist Pflicht)');
    const hub = deps.live;
    if (!hub) throw new HttpError(503, 'Live-Daten nicht eingerichtet', {}, 60);
    for (const c of ch)
      if (!hub.channels.includes(c)) throw badRequest(`Kanal ${c} nicht eingerichtet`);
    if (!deps.catalog.symbol(sym) && !hub.knows(sym)) throw notFound(`unbekanntes Symbol ${sym}`);
    if (hub.full) throw new HttpError(503, 'zu viele Live-Verbindungen', {}, 10);
    if (req.method === 'HEAD')
      return reply.code(200).header('Cache-Control', 'no-store').type('text/event-stream').send();
    reply.hijack();
    hub.attach(sym, reply.raw, reply.getHeaders(), ch);
    return reply;
  });
}
