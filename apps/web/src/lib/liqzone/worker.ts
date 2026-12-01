// Web Worker der geschätzten Liquidationszonen (Etappe B2c): dünne Hülle um LzWorkerCore. Abfragen
// gehen als Nachricht an den Hauptthread (LiqZoneHub → globaler Begrenzer, Review B2c M2); die Antwort
// kommt als ArrayBuffer (übertragen, nicht kopiert).
import { LzWorkerCore } from './worker-core.ts';
import type {
  LzFetchAbort,
  LzFetchRequest,
  LzFetchUrgent,
  LzFetched,
  LzToWorker,
} from './protocol.ts';
import type { LzFetchInit } from './worker-core.ts';

const scope = self as unknown as {
  postMessage(m: unknown, t?: Transferable[]): void;
  onmessage: ((ev: MessageEvent<LzToWorker>) => void) | null;
};

let rid = 0;
const pending = new Map<
  number,
  { url: string; res: (r: Response) => void; rej: (e: unknown) => void }
>();
const transfer = new Map<string, number>();

function abortError(): Error {
  return new DOMException('Aborted', 'AbortError');
}

function workerFetch(url: string, init: LzFetchInit): Promise<Response> {
  return new Promise<Response>((res, rej) => {
    if (init.signal.aborted) {
      rej(abortError());
      return;
    }
    const id = ++rid;
    pending.set(id, { url, res, rej });
    init.signal.addEventListener(
      'abort',
      () => {
        if (!pending.delete(id)) return;
        scope.postMessage({ type: 'fetch-abort', rid: id } satisfies LzFetchAbort);
        rej(abortError());
      },
      { once: true },
    );
    scope.postMessage({
      type: 'fetch',
      rid: id,
      url,
      cache: init.cache,
      urgent: init.urgent,
    } satisfies LzFetchRequest);
    // eine Sicht hängt sich an: Rang im Begrenzer anheben (Nachreview N5)
    void init.urgentLater?.then(() => {
      if (pending.has(id))
        scope.postMessage({ type: 'fetch-urgent', rid: id } satisfies LzFetchUrgent);
    });
  });
}

function onFetched(m: LzFetched): void {
  const p = pending.get(m.rid);
  if (!p) return;
  pending.delete(m.rid);
  if (m.status === 0) p.rej(new TypeError(m.error || 'Netzfehler'));
  else {
    transfer.set(p.url, m.transfer);
    p.res(new Response(m.body, { status: m.status }));
  }
}

// Unterbrechen ohne setTimeout-Drosselung (≥ 4 ms nach Verschachtelung): MessageChannel
const ch = new MessageChannel();
const resume: (() => void)[] = [];
ch.port1.onmessage = () => resume.shift()?.();
const yieldNow = () =>
  new Promise<void>((r) => {
    resume.push(r);
    ch.port2.postMessage(0);
  });

const core = new LzWorkerCore({
  fetch: workerFetch,
  now: () => Date.now(),
  perf: () => performance.now(),
  setTimer: (f, ms) => setTimeout(f, ms),
  clearTimer: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
  post: (m, tr) => scope.postMessage(m, tr),
  transferSize: (u) => {
    const x = transfer.get(u) ?? 0;
    transfer.delete(u);
    return x;
  },
  yieldNow,
});
scope.onmessage = (ev) => {
  const m = ev.data;
  if (m.type === 'fetched') onFetched(m);
  else core.handle(m);
};
