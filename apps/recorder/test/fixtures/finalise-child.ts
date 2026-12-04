// Ersatz-Kind für finaliseIsolated (gleiches IPC-Protokoll wie finaliseproc.ts): symbol bestimmt
// das Verhalten – OOM: Heap bis zur Grenze füllen; FAIL: Fehler melden; EXIT: ohne Antwort enden;
// HANG: nie antworten; ENV: Erfolg mit den geerbten Passwort-Variablen; sonst Erfolg.
const keep: string[][] = [];
process.once('message', (job: { symbol: string; day: number }) => {
  process.once('disconnect', () => process.exit(1));
  if (job.symbol === 'OOM') {
    for (;;) keep.push(Array.from({ length: 1e5 }, (_, i) => `zeile ${i} ${keep.length}`));
  }
  if (job.symbol === 'EXIT') process.exit(3);
  if (job.symbol === 'HANG') {
    setInterval(() => {}, 1000);
    return;
  }
  if (job.symbol === 'ENV') {
    const pw = Object.keys(process.env).filter((k) => /PASSWORD/.test(k));
    process.send!({ ok: true, result: { quality: null, pw } }, () => process.exit(0));
    return;
  }
  const reply =
    job.symbol === 'FAIL'
      ? { ok: false, error: 'Digest-Abweichung' }
      : { ok: true, result: { quality: null } };
  process.send!(reply, () => process.exit(0));
});
