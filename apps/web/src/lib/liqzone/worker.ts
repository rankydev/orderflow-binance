// Web Worker der geschätzten Liquidationszonen (Etappe B2c): dünne Hülle um LzWorkerCore.
import { LzWorkerCore } from './worker-core.ts';
import type { LzToWorker } from './protocol.ts';

const scope = self as unknown as {
  postMessage(m: unknown, t: Transferable[]): void;
  onmessage: ((ev: MessageEvent<LzToWorker>) => void) | null;
};
try {
  performance.setResourceTimingBufferSize(2000);
} catch {
  /* nicht unterstützt */
}
const core = new LzWorkerCore({
  fetch: (u, i) => fetch(u, i),
  now: () => Date.now(),
  perf: () => performance.now(),
  setTimer: (f, ms) => setTimeout(f, ms),
  clearTimer: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
  post: (m, tr) => scope.postMessage(m, tr),
  transferSize: (u) => {
    const e = performance.getEntriesByName(u).pop() as PerformanceResourceTiming | undefined;
    if (performance.getEntriesByType('resource').length > 1500) performance.clearResourceTimings();
    return e?.transferSize ?? 0;
  },
});
scope.onmessage = (ev) => core.handle(ev.data);
