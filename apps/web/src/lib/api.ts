// URL-Form der API (KONZEPT §5.5). Die Entwicklungs-Fixtures (dev/fixture-api.ts) bedienen dieselben
// Pfade; die echte API ist nur eine andere Basis-URL (VITE_API_BASE, Standard: gleicher Ursprung).
import { retryAfterMs } from './request-queue.ts';
import type { SymbolsResponse } from './types.ts';

/** Version der /symbols-Form, die diese Seite versteht (Feld `schema` der Antwort). */
export const SUPPORTED_SYMBOLS_SCHEMA = 2;
export const SERVER_MISMATCH = 'Server-Stand passt nicht zur Seite – Seite und Server neu laden';

/**
 * Prüft die /symbols-Antwort auf die Form, die der Client voraussetzt (A). Liefert die Probleme;
 * leer = verträglich. Unverträglich heißt: kein Footprint, sichtbare Meldung statt stiller Kerzen.
 */
export function checkSymbolsResponse(x: unknown): string[] {
  const p: string[] = [];
  const o = x as Partial<SymbolsResponse> & { schema?: unknown };
  if (typeof x !== 'object' || x === null) return ['Antwort ist kein Objekt'];
  if (o.schema !== SUPPORTED_SYMBOLS_SCHEMA)
    p.push(`schema ${String(o.schema)} ≠ ${SUPPORTED_SYMBOLS_SCHEMA}`);
  if (!Array.isArray(o.symbols) || o.symbols.length === 0) return [...p, NO_SYMBOLS];
  for (const s of o.symbols) {
    const name = typeof s?.name === 'string' ? s.name : '?';
    for (const k of [
      'priceDecimals',
      'qtyDecimals',
      'tickRefUnits',
      'tickUnits',
      'dataFrom',
      'dataTo',
      'tileConfigVersion',
    ] as const) {
      if (!Number.isSafeInteger(s?.[k])) p.push(`${name}: ${k} fehlt/ungültig`);
    }
    if (typeof s?.tiles !== 'object' || s.tiles === null) {
      p.push(`${name}: tiles fehlt`);
      continue;
    }
    for (const [tf, m] of Object.entries(s.tiles)) {
      for (const [R, n] of Object.entries(m ?? {})) {
        const ok = Number.isSafeInteger(n) && n >= 32 && n <= 1024 && (n & (n - 1)) === 0;
        if (!ok || !/^[1-9]\d*$/.test(R))
          p.push(`${name}: tiles[${tf}][${R}] = ${String(n)} ungültig`);
      }
    }
  }
  return p;
}

const NO_SYMBOLS = 'keine Symbole';

/** API erreichbar, aber noch keine Daten (leere Symbolliste) – kein Versionsproblem. */
export class NoDataError extends Error {
  constructor() {
    super('Noch keine Daten vorhanden');
    this.name = 'NoDataError';
  }
}

/**
 * AbortSignal mit Zeitgrenze; AbortSignal.timeout fehlt in älteren Browsern (Safari < 16, Chrome < 103).
 */
export function timeoutSignal(ms: number): AbortSignal {
  if (typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms);
  const ac = new AbortController();
  setTimeout(() => ac.abort(), ms);
  return ac.signal;
}

export class IncompatibleServerError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`${SERVER_MISMATCH} (${problems.slice(0, 3).join('; ')})`);
    this.name = 'IncompatibleServerError';
    this.problems = problems;
  }
}

export class ApiClient {
  readonly base: string;
  /** Abfrage für /symbols (Etappe 6: über den globalen Begrenzer) */
  private readonly fetchFn: (url: string, init: RequestInit) => Promise<Response>;
  constructor(
    base: string = import.meta.env.VITE_API_BASE ?? '',
    fetchFn?: (url: string, init: RequestInit) => Promise<Response>,
  ) {
    this.base = base;
    this.fetchFn = fetchFn ?? ((u, i) => fetch(u, i));
  }

  symbolsUrl(): string {
    return `${this.base}/api/v1/symbols`;
  }

  /** stats = Stats-Spalten (`x.maxDelta` … `x.trades`, TILE-FORMAT.md) mitliefern lassen. */
  barsUrl(sym: string, tf: string, fromMs: number, toMs: number, stats = false): string {
    return `${this.base}/api/v1/bars?sym=${encodeURIComponent(sym)}&tf=${tf}&from=${fromMs}&to=${toMs}${stats ? '&stats=1' : ''}`;
  }

  /** cfg = tileConfigVersion (K2): ändert sich n, ändert sich die URL (kein veralteter Cache-Treffer). */
  footprintUrl(sym: string, tf: string, R: number, tile: number, cfg: number): string {
    return `${this.base}/api/v1/footprint?sym=${encodeURIComponent(sym)}&tf=${tf}&R=${R}&tile=${tile}&cfg=${cfg}`;
  }

  async symbols(signal?: AbortSignal): Promise<SymbolsResponse> {
    const res = await this.fetchFn(this.symbolsUrl(), signal ? { signal } : {});
    if (!res.ok) {
      // Nur der Status ist für die Anzeige; den (gekürzten) Text nur in die Konsole – hinter nginx wäre
      // es eine HTML-Fehlerseite mit Serverdetails
      const body = await res.text().catch(() => '');
      console.warn(`symbols: HTTP ${res.status}`, body.slice(0, 200));
      throw new SymbolsHttpError(res.status, retryAfterMs(res.headers.get('Retry-After')));
    }
    const body: unknown = await res.json();
    const problems = checkSymbolsResponse(body);
    if (problems.length === 1 && problems[0] === NO_SYMBOLS) throw new NoDataError();
    if (problems.length > 0) throw new IncompatibleServerError(problems);
    return body as SymbolsResponse;
  }
}

/** /symbols antwortete mit einem HTTP-Fehler (z. B. 503 + Retry-After bei veraltetem Katalog). */
export class SymbolsHttpError extends Error {
  readonly status: number;
  readonly retryAfterMs: number | null;
  constructor(status: number, retryAfter: number | null) {
    super(`symbols: HTTP ${status}`);
    this.status = status;
    this.retryAfterMs = retryAfter;
  }
}
