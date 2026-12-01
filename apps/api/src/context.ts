// Gemeinsame Typen der Routen: Abhängigkeiten und Kontext je Anfrage (Abbruch, Diagnose fürs Log).
import type { ResponseCache } from './cache.ts';
import type { Catalog, SymbolState } from './catalog.ts';
import type { ApiConfig } from './config.ts';
import { DataInconsistency, readTx, type ReadStats, type ReadTx, type Sql } from './db.ts';
import { HttpError, notFound } from './errors.ts';
import type { Limiter } from './limiter.ts';
import type { LiveHub } from './live-hub.ts';
import type { RecorderEvents } from './recorder-events.ts';
import { chunkLockList, type ReadRange } from './queries.ts';

export interface Deps {
  cfg: ApiConfig;
  sql: Sql;
  catalog: Catalog;
  cache: ResponseCache;
  limiter: Limiter;
  /** Ereignis-Feed des Recorders (nur mit OF_API_RECORDER_EVENTS_URL). */
  events?: RecorderEvents | null;
  /** Live-Verteiler (nur mit OF_API_RECORDER_LIVE_URL). */
  live?: LiveHub | null;
}

export interface ReqCtx {
  /** Wird ausgelöst, wenn der Client die Verbindung schließt, bevor die Antwort fertig ist. */
  ac: AbortController;
  /**
   * hit: Cache; miss: berechnet; shared: an laufende gleiche Berechnung angehängt; revalidated: 304;
   * verified: 304 nach Prüfung der Version gegen die Datenbank (Metadaten, ohne Berechnung)
   */
  cache: 'hit' | 'miss' | 'shared' | 'revalidated' | 'verified' | null;
  src: string | null;
  rowsEstimate: number | null;
  db: ReadStats | null;
  bytes: number | null;
  rawBytes: number | null;
}

declare module 'fastify' {
  interface FastifyRequest {
    ctx: ReqCtx;
  }
}

export function newCtx(): ReqCtx {
  return {
    ac: new AbortController(),
    cache: null,
    src: null,
    rowsEstimate: null,
    db: null,
    bytes: null,
    rawBytes: null,
  };
}

/**
 * Versionsstand frisch genug? 304 und Cache-Treffer beruhen auf der Tagesversionstabelle des Katalogs.
 * Unbrauchbar ist sie, wenn die Aktualisierung länger als staleAfterMs an Verbindungsverlust scheitert
 * oder seit 3 · staleAfterMs gar nicht mehr abschließt (hängende Verbindung) → 503 + Retry-After 5
 * und sofort ein (gebündelter) neuer Versuch. Scheitert sie an Sperren eines laufenden Imports, bleibt
 * der letzte Stand gültig (Daten ändern sich erst mit dem Commit) – nur Health meldet „degraded".
 */
export function assertFresh(deps: Deps): void {
  const c = deps.catalog;
  if (!c.ready) throw new HttpError(503, 'API startet noch (Katalog lädt)', {}, 1);
  const age = Date.now() - c.lastRefresh;
  const lost =
    c.lastError !== null && c.lastErrorKind === 'connection' && age > deps.cfg.staleAfterMs;
  const hung = age > 3 * deps.cfg.staleAfterMs;
  if (lost || hung) {
    void c.refresh();
    throw new HttpError(
      503,
      hung && !lost
        ? 'Datenstand nicht aktuell (Katalog-Aktualisierung hängt)'
        : 'Datenstand nicht aktuell (Datenbank nicht erreichbar)',
      {},
      5,
      'connection',
    );
  }
}

export function requireSymbol(deps: Deps, name: string): SymbolState {
  assertFresh(deps);
  const s = deps.catalog.symbol(name);
  if (!s) throw notFound(`unbekanntes Symbol ${name}`);
  return s;
}

/** Lesetransaktion unter dem Gleichzeitigkeitslimit, mit Abbruch und Sperr-Wiederholung. */
export async function guardedRead<T>(
  deps: Deps,
  ctx: ReqCtx,
  fn: (tx: ReadTx) => Promise<T>,
  lock: ReadRange[] = [],
): Promise<T> {
  const release = await deps.limiter.acquire(ctx.ac.signal);
  try {
    const { value, stats } = await readTx(
      deps.sql,
      {
        signal: ctx.ac.signal,
        lockRetries: deps.cfg.lockRetries,
        ...(lock.length > 0 ? { prelock: () => chunkLockList(deps.sql, lock) } : {}),
      },
      fn,
    );
    ctx.db = stats;
    return value;
  } catch (e) {
    // Datenfehler auf unveränderlichen Tagen (Inkonsistenz auch nach neuen Snapshots): laut melden
    const cause = (e as { cause?: unknown }).cause;
    if (e instanceof HttpError && e.kind === 'inconsistent' && cause instanceof DataInconsistency) {
      if (cause.immutable) deps.catalog.reportDataError(cause.message, cause.detail);
    }
    throw e;
  } finally {
    release();
  }
}
