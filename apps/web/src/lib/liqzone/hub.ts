// LiqZoneHub (Etappe B2c): EIN Rechen-Worker app-weit für die geschätzten Liquidationszonen; mehrere
// Panels/Symbole teilen ihn. Jede Ebene meldet sich an (id) und schickt ihre Sicht; Ergebnisse kommen je
// Ebene zurück (nur die jüngste Anfrage zählt). Ohne Worker (Tests, Node) läuft derselbe Kern im Thread.
//
// Abfragen des Workers führt der Hub im Hauptthread aus (`fetchFn`, in der App der globale Begrenzer:
// 6 Verbindungen − SSE − 1 Reserve, Review B2c M2) und reicht die Antwort als ArrayBuffer weiter.
import { LzWorkerCore, type LzFetchInit, type LzWorkerEnv } from './worker-core.ts';
import type {
  LzFetched,
  LzFromWorker,
  LzOriginRequest,
  LzOriginResult,
  LzTailUpdate,
  LzToWorker,
  LzViewRequest,
  LzViewResult,
} from './protocol.ts';

export interface WorkerLike {
  postMessage(m: unknown, transfer?: Transferable[]): void;
  onmessage: ((ev: MessageEvent) => void) | null;
  onerror?: ((ev: unknown) => void) | null;
  terminate(): void;
}

/** Abfrage im Hauptthread (Begrenzer); `urgent` = für eine sichtbare Sicht. */
export type LzHubFetch = (url: string, init: LzFetchInit) => Promise<Response>;

type Listener = (r: LzViewResult | LzTailUpdate) => void;

const NULL_BODY = new Set([101, 103, 204, 205, 304]);

/** Übertragene Bytes laut Resource Timing (Hauptthread; 0 = Cache/unbekannt). */
function transferOf(url: string): number {
  try {
    const e = performance.getEntriesByName(url).pop() as PerformanceResourceTiming | undefined;
    return e?.transferSize ?? 0;
  } catch {
    return 0;
  }
}

export class LiqZoneHub {
  private worker: WorkerLike | null = null;
  private core: LzWorkerCore | null = null;
  private readonly make: (() => WorkerLike) | null;
  private readonly env: Partial<LzWorkerEnv> | undefined;
  private readonly fetchFn: LzHubFetch;
  private nextId = 1;
  private readonly listeners = new Map<number, Listener>();
  private readonly origins = new Map<number, (r: LzOriginResult) => void>();
  private readonly fetches = new Map<number, AbortController>();
  private originSeq = 0;
  error = '';

  /**
   * `make`: erzeugt den Worker (Browser); ohne `make` (oder wenn Worker fehlt) rechnet der Kern im
   * Thread mit `env` (Tests: eigenes fetch, eigene Uhr). `fetchFn`: Abfragen (Standard: fetch).
   */
  constructor(make?: (() => WorkerLike) | null, env?: Partial<LzWorkerEnv>, fetchFn?: LzHubFetch) {
    this.make = make ?? null;
    this.env = env;
    this.fetchFn = fetchFn ?? ((u, i) => fetch(u, { cache: i.cache, signal: i.signal }));
  }

  /** Standard im Browser: Modul-Worker aus worker.ts; Abfragen über `fetchFn` (Begrenzer). */
  static browser(fetchFn?: LzHubFetch): LiqZoneHub {
    const ok = typeof Worker !== 'undefined';
    return new LiqZoneHub(
      ok
        ? () =>
            new Worker(new URL('./worker.ts', import.meta.url), {
              type: 'module',
              name: 'liqzones',
            }) as unknown as WorkerLike
        : null,
      undefined,
      fetchFn,
    );
  }

  /** Kern im Thread (Tests): Zugriff für Diagnose. */
  get inThread(): LzWorkerCore | null {
    return this.core;
  }

  private send(m: LzToWorker, transfer?: Transferable[]): void {
    if (!this.worker && !this.core) {
      if (this.make) {
        try {
          const w = this.make();
          w.onmessage = (ev: MessageEvent) => this.receive(ev.data as LzFromWorker);
          w.onerror = (ev) => {
            this.error = `Worker: ${(ev as { message?: string })?.message ?? 'Fehler'}`;
          };
          this.worker = w;
        } catch (e) {
          this.error = `Worker nicht startbar: ${e instanceof Error ? e.message : String(e)}`;
        }
      }
      if (!this.worker) {
        this.core = new LzWorkerCore({
          fetch: (u, i) => this.fetchFn(u, i),
          now: () => Date.now(),
          perf: () => performance.now(),
          setTimer: (f, ms) => setTimeout(f, ms),
          clearTimer: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
          ...this.env,
          post: (r) => queueMicrotask(() => this.receive(r)),
        });
      }
    }
    if (this.worker) this.worker.postMessage(m, transfer);
    else this.core!.handle(m);
  }

  private receive(r: LzFromWorker): void {
    if (r.type === 'view' || r.type === 'tail') this.listeners.get(r.id)?.(r);
    else if (r.type === 'origin') {
      const f = this.origins.get(r.seq);
      this.origins.delete(r.seq);
      f?.(r);
    } else if (r.type === 'fetch') void this.runFetch(r.rid, r.url, r.cache, r.urgent);
    else if (r.type === 'fetch-abort') {
      this.fetches.get(r.rid)?.abort();
      this.fetches.delete(r.rid);
    }
  }

  /** Abfrage des Workers ausführen und die Antwort übertragen. */
  private async runFetch(rid: number, url: string, cache: RequestCache, urgent: boolean) {
    const ac = new AbortController();
    this.fetches.set(rid, ac);
    let msg: LzFetched;
    try {
      const r = await this.fetchFn(url, { cache, signal: ac.signal, urgent });
      const body = NULL_BODY.has(r.status) ? null : await r.arrayBuffer();
      msg = { type: 'fetched', rid, status: r.status, body, transfer: transferOf(url), error: '' };
    } catch (e) {
      msg = {
        type: 'fetched',
        rid,
        status: 0,
        body: null,
        transfer: 0,
        error: e instanceof Error ? e.message : String(e),
      };
    }
    if (this.fetches.get(rid) !== ac) return; // abgebrochen
    this.fetches.delete(rid);
    this.worker?.postMessage(msg, msg.body ? [msg.body] : []);
  }

  /** Ebene anmelden; liefert ihre Kennung. */
  register(onResult: Listener): number {
    const id = this.nextId++;
    this.listeners.set(id, onResult);
    return id;
  }

  view(req: Omit<LzViewRequest, 'type'>): void {
    this.send({ type: 'view', ...req });
  }

  /**
   * Herkunft einer Zeile (Hover): Antwort als Promise. Je Ebene zählt nur die jüngste Anfrage; eine
   * überholte bekommt die Antwort „überholt".
   */
  origin(req: Omit<LzOriginRequest, 'type' | 'seq'>): Promise<LzOriginResult> {
    const seq = ++this.originSeq;
    return new Promise((res) => {
      this.origins.set(seq, res);
      this.send({ type: 'origin', seq, ...req });
    });
  }

  /**
   * Sicht einer Ebene beenden (Ebene aus oder ausgesetzt, Symbolwechsel ohne Zonen, Panel zu): der Worker
   * bricht ihre Läufe ab und prüft das Symbol nicht mehr live.
   */
  release(id: number): void {
    if (this.worker || this.core) this.send({ type: 'release', id });
  }

  unregister(id: number): void {
    this.release(id);
    this.listeners.delete(id);
  }

  destroy(): void {
    for (const ac of this.fetches.values()) ac.abort();
    this.fetches.clear();
    this.worker?.terminate();
    this.worker = null;
    this.core = null;
    this.listeners.clear();
  }
}
