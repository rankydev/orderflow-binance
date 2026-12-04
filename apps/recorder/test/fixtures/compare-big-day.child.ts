// Kindprozess für den Speichertest: compareLiveDay auf einem synthetischen großen Tag (ohne DB;
// der Live-Stand ist leer). Läuft mit --max-old-space-size; Ergebnis als JSON-Zeile auf stdout.
import { compareLiveDay } from '../../src/finalize.ts';
import { synthDay } from './synth-day.ts';

const perMinute = Number(process.argv[2]);
const data = synthDay(perMinute);
const fakeSql = Object.assign(async () => [{ d: '' }], {
  begin: async (cb: (tx: unknown) => unknown) =>
    cb(Object.assign(async () => [], { unsafe: async () => [] })),
});
const r = await compareLiveDay(fakeSql as never, data);
const m = process.memoryUsage();
console.log(
  JSON.stringify({
    rows: data.fp.fp_1m.n,
    officialMinutes: r.officialMinutes,
    missing: r.missing,
    heapUsedMb: Math.round(m.heapUsed / 2 ** 20),
  }),
);
