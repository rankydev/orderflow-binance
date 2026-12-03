// Abrufe der Berichtsseite (LAB-3): nur lesende GET-Anfragen an /api/v1/lab/* und /api/v1/symbols (für den
// Chart-Sprung). Basis wie die Chart-Seite: VITE_API_BASE, sonst gleicher Ursprung.
import type { ChartRange } from './model.ts';

export class LabFetchError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'LabFetchError';
    this.status = status;
  }
}

const base = (): string => import.meta.env.VITE_API_BASE ?? '';

/** Fehlertext für die Anzeige (der Server liefert `{ error }`; hinter nginx ggf. HTML – dann nur der Status). */
export function errorText(status: number, body: unknown): string {
  const e = (body as { error?: unknown } | null)?.error;
  if (status === 404 && typeof e === 'string' && e.startsWith('unbekannter Endpunkt'))
    return 'Der Server kennt die Laborseite noch nicht (älterer API-Stand).';
  if (typeof e === 'string' && e) return e;
  return `HTTP ${status}`;
}

export async function fetchJson<T>(
  path: string,
  signal?: AbortSignal,
  fetchFn: typeof fetch = fetch,
): Promise<T> {
  const res = await fetchFn(`${base()}${path}`, signal ? { signal } : {});
  if (!res.ok) {
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      /* kein JSON */
    }
    throw new LabFetchError(res.status, errorText(res.status, body));
  }
  return (await res.json()) as T;
}

/** Datenbereiche des Charts je Symbol; null, wenn /symbols nicht erreichbar ist (dann keine Chart-Links). */
export async function fetchChartRanges(
  signal?: AbortSignal,
  fetchFn: typeof fetch = fetch,
): Promise<Record<string, ChartRange> | null> {
  try {
    const x = await fetchJson<{ symbols?: { name: string; dataFrom: number; dataTo: number }[] }>(
      '/api/v1/symbols',
      signal,
      fetchFn,
    );
    const out: Record<string, ChartRange> = {};
    for (const s of x.symbols ?? [])
      if (Number.isFinite(s.dataFrom) && Number.isFinite(s.dataTo) && s.dataTo > s.dataFrom)
        out[s.name] = { dataFrom: s.dataFrom, dataTo: s.dataTo };
    return out;
  } catch {
    return null;
  }
}
