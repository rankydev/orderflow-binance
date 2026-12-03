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
import type { CachedResponse } from '../cache.ts';
import { etagOfBody, makeResponse, send } from '../http.ts';
import {
  labDetail,
  LabNotFound,
  labOverview,
  labPaths,
  labStamp,
  type LabPaths,
} from '../lab/store.ts';

const JSON_TYPE = 'application/json; charset=utf-8';

/**
 * Antwort-Cache (Review M5): Schlüssel = Anfrage + Stand aller beteiligten Dateien (labStamp: je Datei und Ordner Gerät,
 * Inode, Größe, mtime, ctime, Rechte – derselbe Stempel wie der Datei-Cache). Solange er gleich bleibt, wird nichts
 * gelesen, geprüft, serialisiert oder komprimiert; ändert sich einer dieser Werte (jedes gewöhnliche Schreiben,
 * Ersetzen, Umbenennen, Kopieren, Verzeichniswechsel), wird neu gelesen und geprüft – ohne Zeitgrenze. Nicht erkannt
 * würde nur eine Inhaltsänderung, die keinen dieser Werte ändert (ctime zurückgesetzt, also Eingriff in Systemzeit oder
 * Dateisystem). Antworten tragen ein ETag aus dem Inhalt (304 bei Revalidierung). Höchstens LAB_CACHE_MAX Einträge,
 * älteste zuerst verdrängt.
 */
export const LAB_CACHE_MAX = 32;

export function registerLabRoutes(app: FastifyInstance, deps: Deps): void {
  let paths: LabPaths | null | undefined;
  const p = () => (paths === undefined ? (paths = labPaths(deps.cfg.lab)) : paths);
  const cache = new Map<string, CachedResponse>();

  async function cached(
    req: FastifyRequest,
    rep: FastifyReply,
    key: string,
    make: () => Promise<unknown>,
  ) {
    const k = `${key}|${labStamp(p())}`;
    let r = cache.get(k);
    if (r) {
      cache.delete(k);
      cache.set(k, r);
      req.ctx.cache = 'hit';
    } else {
      const body = Buffer.from(JSON.stringify(await make()));
      // gzip immer mit erzeugen (wie finale Antworten), damit ein Treffer jede Anfrage bedienen kann
      r = await makeResponse(body, JSON_TYPE, etagOfBody(body), true, true);
      r = { ...r, final: false };
      cache.set(k, r);
      if (cache.size > LAB_CACHE_MAX) cache.delete(cache.keys().next().value!);
      req.ctx.cache = 'miss';
    }
    return send(req, rep, r);
  }

  app.get('/api/v1/lab/results', async (req, rep) => {
    if (Object.keys((req.query ?? {}) as object).length)
      throw badRequest('/lab/results hat keine Parameter');
    return cached(req, rep, 'overview', () => labOverview(p()));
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
      return await cached(req, rep, `detail|${hash}|${trial ?? ''}`, () =>
        labDetail(p(), hash, trial ?? null),
      );
    } catch (e) {
      if (e instanceof LabNotFound) throw notFound(e.message);
      throw e;
    }
  };
  app.get('/api/v1/lab/results/:hash', detail);
  app.get('/api/v1/lab/results/:hash/:trial', detail);
}
