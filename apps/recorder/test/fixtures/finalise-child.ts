// Ersatz-Kind für finaliseIsolated (gleiches IPC-Protokoll wie finaliseproc.ts): symbol bestimmt
// das Verhalten – OOM: Heap bis zur Grenze füllen; FAIL: Fehler melden; EXIT: ohne Antwort enden;
// sonst Erfolg.
const keep: string[][] = [];
process.once('message', (job: { symbol: string; day: number }) => {
  if (job.symbol === 'OOM') {
    for (;;) keep.push(Array.from({ length: 1e5 }, (_, i) => `zeile ${i} ${keep.length}`));
  }
  if (job.symbol === 'EXIT') process.exit(3);
  const reply =
    job.symbol === 'FAIL'
      ? { ok: false, error: 'Digest-Abweichung' }
      : { ok: true, result: { quality: null } };
  process.send!(reply, () => process.exit(0));
});
