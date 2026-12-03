// GET /api/v1/lab/results, /api/v1/lab/results/:hash, /api/v1/lab/results/:hash/:trial – Setup-Labor,
// Berichtsseite (KONZEPT-DAILY-BIAS §4.2, §7.4, LAB-3); Vertrag in docs/LAB-API.md.
//
// Liest nur Dateien (OF_LAB_DIR / OF_LAB_HEAD, lab/store.ts), nie die Datenbank – unabhängig vom Katalog und vom
// Gleichzeitigkeitslimit der DB-Endpunkte. Fehlt das Verzeichnis, antwortet /results mit status "none" (200).
// Pfad-Parameter werden gegen feste Muster geprüft, bevor ein Pfad entsteht (Setup-Hash 64 Hex-Zeichen,
// Versuchsordner `lab-…_<16 Hex>[_geoeffnet]`). Antworten ohne Browser-Cache über die Revalidierung hinaus
// (`no-cache` + ETag), gzip nach Accept-Encoding.
import { LAB_HASH_RE, LAB_TRIAL_DIR_RE } from '@orderflow/core/lab-api';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Deps } from '../context.ts';
import { badRequest, notFound } from '../errors.ts';
import { acceptsGzip, etagOfBody, makeResponse, send } from '../http.ts';
import { labDetail, LabNotFound, labOverview, labPaths, type LabPaths } from '../lab/store.ts';

const JSON_TYPE = 'application/json; charset=utf-8';

async function reply(req: FastifyRequest, rep: FastifyReply, value: unknown) {
  const body = Buffer.from(JSON.stringify(value));
  const r = await makeResponse(body, JSON_TYPE, etagOfBody(body), false, acceptsGzip(req));
  return send(req, rep, r);
}

export function registerLabRoutes(app: FastifyInstance, deps: Deps): void {
  let paths: LabPaths | null | undefined;
  const p = () => (paths === undefined ? (paths = labPaths(deps.cfg.lab)) : paths);

  app.get('/api/v1/lab/results', async (req, rep) => {
    if (Object.keys((req.query ?? {}) as object).length)
      throw badRequest('/lab/results hat keine Parameter');
    return reply(req, rep, await labOverview(p()));
  });

  const detail = async (
    req: FastifyRequest<{ Params: { hash: string; trial?: string } }>,
    rep: FastifyReply,
  ) => {
    const { hash, trial } = req.params;
    if (!LAB_HASH_RE.test(hash)) throw badRequest('hash: 64 Hex-Zeichen (Setup-Hash) erwartet');
    if (trial !== undefined && !LAB_TRIAL_DIR_RE.test(trial))
      throw badRequest('trial: Versuchsordner lab-<revision>_<16 Hex>[_geoeffnet] erwartet');
    if (Object.keys((req.query ?? {}) as object).length)
      throw badRequest('/lab/results/:hash hat keine Parameter');
    try {
      return await reply(req, rep, await labDetail(p(), hash, trial ?? null));
    } catch (e) {
      if (e instanceof LabNotFound) throw notFound(e.message);
      throw e;
    }
  };
  app.get('/api/v1/lab/results/:hash', detail);
  app.get('/api/v1/lab/results/:hash/:trial', detail);
}
