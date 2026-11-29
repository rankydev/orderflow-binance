// Globaler Abfrage-Begrenzer (Etappe 6): alle Abfragen an den API-Host – Kacheln, Bars, Profile, Big
// Trades, TPO, /symbols, Neuladen nach commit – beider Panels laufen hierdurch. Der Browser hält je Host
// höchstens 6 Verbindungen (HTTP/1.1, kein HTTP/2); jede offene SSE-Verbindung (/live) belegt dauerhaft
// eine davon. Gleichzeitig laufen darum höchstens 6 − (offene SSE) − 1 Reserve Abfragen; alles Weitere
// wartet hier (abbrechbar), statt unsichtbar in der Warteschlange des Browsers zu hängen.
//
// Reihenfolge der Wartenden: Rang = (aktives Panel ? 0 : 2) + (sichtbar ? 0 : 1) − Wartezeit/ageMs;
// kleinster Rang zuerst, bei Gleichstand der ältere. Die Alterung sorgt dafür, dass keine Abfrage
// verhungert: eine wartende Abfrage überholt nach spätestens 3 · ageMs jede neue.
//
// Gleiche GET-Abfrage (URL + Cache-Modus) gleichzeitig mehrfach (z. B. zwei Panels mit derselben Serie):
// eine Netzabfrage, jeder Abnehmer bekommt eine eigene Response über den gelesenen Inhalt. Bricht ein
// Abnehmer ab, läuft sie für die anderen weiter; erst wenn keiner mehr wartet, wird sie abgebrochen.
// Rein (ohne DOM), getestet in test/fetch-limiter.test.ts.
import type { FetchFn } from './request-queue.ts';

/** Verbindungen je Host im Browser (HTTP/1.1). */
export const BROWSER_HOST_CONNECTIONS = 6;
/** Freigehaltene Verbindung (z. B. Seitenressourcen, ein sich neu aufbauendes SSE). */
export const LIMITER_RESERVE = 1;
/** Platz einer abgebrochenen Abfrage erst nach so langer Zeit (ms) freigeben (siehe finish). */
export const ABORT_RELEASE_MS = 10;
/** Nach so langer Wartezeit (ms) steigt eine Abfrage um einen Rang (gegen Verhungern). */
export const LIMITER_AGE_MS = 1_500;

/** Höchstzahl gleichzeitiger Abfragen bei `sse` offenen SSE-Verbindungen (mindestens 1). */
export function limiterCapacity(sse: number): number {
  return Math.max(1, BROWSER_HOST_CONNECTIONS - sse - LIMITER_RESERVE);
}

export interface LimitMeta {
  /** Panel der Abfrage (null = app-weit, z. B. /symbols) */
  panel: string | null;
  /** sichtbarer Bereich bzw. dringend (sonst Vorabladen) */
  urgent: boolean;
}

export interface LimitInit {
  signal?: AbortSignal | undefined;
  cache?: RequestCache | undefined;
}

export interface LimiterOptions {
  /** gleichzeitig erlaubt (wird bei jeder Vergabe neu gelesen) */
  capacity: () => number;
  /** ist dieses Panel das aktive? (null-Panel gilt als aktiv) */
  isActive: (panel: string | null) => boolean;
  fetchFn?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
  ageMs?: number;
  /** verzögert ausführen (Freigabe nach Abbruch); Standard setTimeout */
  later?: (f: () => void, ms: number) => void;
}

interface Consumer {
  meta: LimitMeta;
  resolve: (r: Response) => void;
  reject: (e: unknown) => void;
  signal: AbortSignal | undefined;
  onAbort: (() => void) | null;
}

interface Job {
  key: string;
  url: string;
  cache: RequestCache | undefined;
  consumers: Set<Consumer>;
  since: number;
  seq: number;
  ac: AbortController | null;
}

export interface LimiterStats {
  inFlight: number;
  queued: number;
  maxInFlight: number;
  started: number;
  /** an eine gleiche laufende/wartende Abfrage angehängt (keine eigene Netzabfrage) */
  coalesced: number;
  aborted: number;
}

function abortError(): Error {
  return typeof DOMException === 'function'
    ? new DOMException('Aborted', 'AbortError')
    : Object.assign(new Error('Aborted'), { name: 'AbortError' });
}

const NULL_BODY = new Set([101, 103, 204, 205, 304]);

/** Antwort vollständig lesen; Status und Kopfzeilen für neue Response-Objekte. */
async function readAll(res: Response): Promise<{ body: ArrayBuffer | null; init: ResponseInit }> {
  const init: ResponseInit = {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  };
  if (NULL_BODY.has(res.status)) return { body: null, init };
  return { body: await res.arrayBuffer(), init };
}

export class FetchLimiter {
  private readonly o: Required<Omit<LimiterOptions, 'fetchFn'>> & {
    fetchFn: (url: string, init: RequestInit) => Promise<Response>;
  };
  private readonly queued: Job[] = [];
  /** laufende Aufträge je Schlüssel (zum Anhängen gleicher Abfragen) */
  private readonly flight = new Map<string, Job>();
  /** belegte Plätze (ganz abgebrochene Aufträge zählen bis zu ihrem Abschluss mit) */
  private running = 0;
  private seq = 0;
  readonly stats: LimiterStats = {
    inFlight: 0,
    queued: 0,
    maxInFlight: 0,
    started: 0,
    coalesced: 0,
    aborted: 0,
  };

  constructor(o: LimiterOptions) {
    this.o = {
      fetchFn: o.fetchFn ?? ((u, i) => fetch(u, i)),
      now: o.now ?? (() => performance.now()),
      ageMs: o.ageMs ?? LIMITER_AGE_MS,
      later: o.later ?? ((f, ms) => void setTimeout(f, ms)),
      capacity: o.capacity,
      isActive: o.isActive,
    };
  }

  /** Abfrage über den Begrenzer (Antwort wie fetch; Abbruch über init.signal). */
  fetch(url: string, init: LimitInit, meta: LimitMeta): Promise<Response> {
    return new Promise<Response>((resolve, reject) => {
      const signal = init.signal;
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      const c: Consumer = { meta, resolve, reject, signal, onAbort: null };
      const key = `${init.cache ?? ''}|${url}`;
      let job = this.flight.get(key) ?? this.queued.find((j) => j.key === key);
      if (job) this.stats.coalesced++;
      else {
        job = {
          key,
          url,
          cache: init.cache,
          consumers: new Set(),
          since: this.o.now(),
          seq: this.seq++,
          ac: null,
        };
        this.queued.push(job);
      }
      job.consumers.add(c);
      const j = job;
      if (signal) {
        c.onAbort = () => this.detach(j, c);
        signal.addEventListener('abort', c.onAbort, { once: true });
      }
      this.pump();
    });
  }

  /**
   * FetchFn für eine RequestQueue: `urgentIf(priority)` sagt, ob ein Bedarf mit dieser Priorität zum
   * sichtbaren Bereich gehört (Priorität kommt von der Queue, siehe RequestQueue.start).
   */
  bind(panel: string | null, urgentIf: (priority: number) => boolean): FetchFn {
    return (url, init) =>
      this.fetch(
        url,
        { signal: init.signal, cache: init.cache },
        { panel, urgent: init.priority === undefined ? true : urgentIf(init.priority) },
      );
  }

  /** Vergabe neu prüfen (Kapazität oder aktives Panel geändert). */
  pump(): void {
    const cap = this.o.capacity();
    while (this.running < cap && this.queued.length > 0) {
      const i = this.pick();
      const job = this.queued.splice(i, 1)[0]!;
      this.start(job);
    }
    this.stats.inFlight = this.running;
    this.stats.queued = this.queued.length;
  }

  /** Rang eines wartenden Auftrags (kleiner = früher). */
  private rank(j: Job, now: number): number {
    let best = Infinity;
    for (const c of j.consumers) {
      const r = (this.o.isActive(c.meta.panel) ? 0 : 2) + (c.meta.urgent ? 0 : 1);
      best = Math.min(best, r);
    }
    return best - (now - j.since) / this.o.ageMs;
  }

  private pick(): number {
    const now = this.o.now();
    let bi = 0;
    let br = Infinity;
    for (let i = 0; i < this.queued.length; i++) {
      const j = this.queued[i]!;
      const r = this.rank(j, now);
      if (r < br - 1e-9 || (Math.abs(r - br) <= 1e-9 && j.seq < this.queued[bi]!.seq)) {
        br = r;
        bi = i;
      }
    }
    return bi;
  }

  private start(job: Job): void {
    const ac = new AbortController();
    job.ac = ac;
    this.flight.set(job.key, job);
    this.running++;
    this.stats.started++;
    this.stats.maxInFlight = Math.max(this.stats.maxInFlight, this.running);
    const init: RequestInit = { signal: ac.signal };
    if (job.cache) init.cache = job.cache;
    let p: Promise<Response>;
    try {
      p = this.o.fetchFn(job.url, init);
    } catch (e) {
      p = Promise.reject(e);
    }
    // Der Platz gilt bis die Antwort ganz gelesen ist (solange belegt sie die Verbindung des Browsers);
    // jeder Abnehmer bekommt eine eigene Response über denselben Inhalt
    p.then((res) => readAll(res)).then(
      ({ body, init }) => {
        this.finish(job);
        const list = [...job.consumers];
        job.consumers.clear();
        for (const c of list) {
          this.unlisten(c);
          c.resolve(new Response(body, init));
        }
      },
      (e: unknown) => {
        this.finish(job);
        const list = [...job.consumers];
        job.consumers.clear();
        for (const c of list) {
          this.unlisten(c);
          c.reject(e);
        }
      },
    );
  }

  private finish(job: Job): void {
    if (this.flight.get(job.key) === job) this.flight.delete(job.key);
    const release = () => {
      this.running--;
      this.stats.inFlight = this.running;
      this.pump();
    };
    // Abgebrochen: fetch lehnt sofort ab, der Browser gibt die Verbindung aber erst Millisekunden
    // später frei (gemessen ≈ 2 ms) – Platz kurz danach freigeben, sonst liefen kurz mehr als erlaubt
    if (job.ac?.signal.aborted) this.o.later(release, ABORT_RELEASE_MS);
    // sonst nach den Rückrufen der Abnehmer (die setzen evtl. neuen Bedarf): zwei Mikroschritte, weil
    // resolve() erst nach finish() aufgerufen wird
    else queueMicrotask(() => queueMicrotask(release));
  }

  private unlisten(c: Consumer): void {
    if (c.onAbort) c.signal?.removeEventListener('abort', c.onAbort);
    c.onAbort = null;
  }

  private detach(job: Job, c: Consumer): void {
    if (!job.consumers.delete(c)) return;
    this.unlisten(c);
    this.stats.aborted++;
    c.reject(abortError());
    if (job.consumers.size > 0) return;
    const qi = this.queued.indexOf(job);
    if (qi >= 0) {
      this.queued.splice(qi, 1);
      this.stats.queued = this.queued.length;
    } else {
      // keine neuen Abnehmer mehr an diesen Auftrag hängen; der Platz wird bei seinem Abschluss frei
      if (this.flight.get(job.key) === job) this.flight.delete(job.key);
      job.ac?.abort();
    }
  }
}
