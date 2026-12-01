// LiqZoneHub (Etappe B2c): EIN Rechen-Worker app-weit für die geschätzten Liquidationszonen; mehrere
// Panels/Symbole teilen ihn. Jede Ebene meldet sich an (id) und schickt ihre Sicht; Ergebnisse kommen je
// Ebene zurück (nur die jüngste Anfrage zählt). Ohne Worker (Tests, Node) läuft derselbe Kern im Thread.
import { LzWorkerCore, type LzWorkerEnv } from './worker-core.ts';
import type {
  LzFromWorker,
  LzOriginRequest,
  LzOriginResult,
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

type Listener = (r: LzViewResult) => void;

export class LiqZoneHub {
  private worker: WorkerLike | null = null;
  private core: LzWorkerCore | null = null;
  private readonly make: (() => WorkerLike) | null;
  private readonly env: Partial<LzWorkerEnv> | undefined;
  private nextId = 1;
  private readonly listeners = new Map<number, Listener>();
  private readonly origins = new Map<number, (r: LzOriginResult) => void>();
  private originSeq = 0;
  error = '';

  /**
   * `make`: erzeugt den Worker (Browser); ohne `make` (oder wenn Worker fehlt) rechnet der Kern im
   * Thread mit `env` (Tests: eigenes fetch, eigene Uhr).
   */
  constructor(make?: (() => WorkerLike) | null, env?: Partial<LzWorkerEnv>) {
    this.make = make ?? null;
    this.env = env;
  }

  /** Standard im Browser: Modul-Worker aus worker.ts. */
  static browser(): LiqZoneHub {
    const ok = typeof Worker !== 'undefined';
    return new LiqZoneHub(
      ok
        ? () =>
            new Worker(new URL('./worker.ts', import.meta.url), {
              type: 'module',
              name: 'liqzones',
            }) as unknown as WorkerLike
        : null,
    );
  }

  /** Kern im Thread (Tests): Zugriff für Diagnose. */
  get inThread(): LzWorkerCore | null {
    return this.core;
  }

  private send(m: LzToWorker): void {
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
          fetch: (u, i) => fetch(u, i),
          now: () => Date.now(),
          perf: () => performance.now(),
          setTimer: (f, ms) => setTimeout(f, ms),
          clearTimer: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
          ...this.env,
          post: (r) => queueMicrotask(() => this.receive(r)),
        });
      }
    }
    if (this.worker) this.worker.postMessage(m);
    else this.core!.handle(m);
  }

  private receive(r: LzFromWorker): void {
    if (r.type === 'view') this.listeners.get(r.id)?.(r);
    else {
      const f = this.origins.get(r.seq);
      this.origins.delete(r.seq);
      f?.(r);
    }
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

  /** Herkunft einer Zeile (Hover): Antwort als Promise. */
  origin(req: Omit<LzOriginRequest, 'type' | 'seq'>): Promise<LzOriginResult> {
    const seq = ++this.originSeq;
    return new Promise((res) => {
      this.origins.set(seq, res);
      this.send({ type: 'origin', seq, ...req });
    });
  }

  /** Sicht einer Ebene beenden (Ebene aus, Panel zu): der Worker prüft das Symbol nicht mehr live. */
  release(id: number): void {
    if (this.worker || this.core) this.send({ type: 'release', id });
  }

  unregister(id: number): void {
    this.release(id);
    this.listeners.delete(id);
  }

  destroy(): void {
    this.worker?.terminate();
    this.worker = null;
    this.core = null;
    this.listeners.clear();
  }
}
