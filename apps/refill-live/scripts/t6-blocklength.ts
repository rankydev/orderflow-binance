// Test T6 (Konzept §10), soweit ohne Recorder-Änderung möglich: Buch-Export in 2-s-Blöcke umpacken und die
// unveränderte Nachrechnung auf beiden Fassungen rechnen – Episoden, Stichproben, Stunden, Lücken müssen bytegleich
// sein. (Die Tests des Book-Recorders mit blockMs 2 000 berühren apps/book-recorder und bleiben bis nach dem 23.12.)
//   node apps/refill-live/scripts/t6-blocklength.ts <out> SYMBOL:DAY [...]
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getSymbol } from '@orderflow/core';
import { DEFAULT_MIN_USDT } from '../../refill/src/config.ts';
import { runBatchRef } from '../src/replay/batch-ref.ts';
import { DEFAULT_EXPORT_DIR, loadBookExport, reblockExport } from '../src/replay/export-data.ts';

const out = process.argv[2]!;
for (const arg of process.argv.slice(3)) {
  const [symbol, day] = arg.split(':') as [string, string];
  const spec = getSymbol(symbol);
  const dataDir = join(DEFAULT_EXPORT_DIR, 'data');
  const workDir = join(out, 'vision-work');
  const ref = join(out, `batch-${symbol}-${day}`);
  if (!existsSync(`${ref}.result.json`)) throw new Error(`Batch 10 s fehlt: ${ref}`);
  const t0 = Date.now();
  const x = reblockExport(
    loadBookExport(DEFAULT_EXPORT_DIR, symbol, spec.symId, day),
    2_000,
    join(out, `reblock-${symbol}-${day}-2000.bin`),
    spec.tickRefUnits,
  );
  const tRe = Date.now() - t0;
  const base = join(out, `t6-batch2s-${symbol}-${day}`);
  const r2 = await runBatchRef({
    spec,
    day,
    minUsdt: DEFAULT_MIN_USDT[symbol] ?? 10_000,
    x,
    dataDir,
    workDir,
    outBase: base,
  });
  x.close();
  const r1 = JSON.parse(readFileSync(`${ref}.result.json`, 'utf8'));
  const same = (a: string, b: string) => {
    const sa = execFileSync('sh', ['-c', `LC_ALL=C sort '${a}' | shasum -a 256`])
      .toString()
      .slice(0, 64);
    const sb = execFileSync('sh', ['-c', `LC_ALL=C sort '${b}' | shasum -a 256`])
      .toString()
      .slice(0, 64);
    return sa === sb;
  };
  console.log(
    JSON.stringify({
      symbol,
      day,
      blocks10s: loadBookExport(DEFAULT_EXPORT_DIR, symbol, spec.symId, day).diffs.length,
      blocks2s: x.diffs.length,
      reblockS: Math.round(tRe / 1000),
      episodes: [r1.episodes, r2.episodes],
      episodesSame: same(`${ref}.episodes.tsv`, `${base}.episodes.tsv`),
      probesSame: same(`${ref}.probes.tsv`, `${base}.probes.tsv`),
      hoursSame: JSON.stringify(r1.hours) === JSON.stringify(r2.hours),
      gapsSame: JSON.stringify(r1.gaps) === JSON.stringify(r2.gaps),
      badRangesSame: JSON.stringify(r1.badRanges) === JSON.stringify(r2.badRanges),
      bookMsgs: [r1.book.msgs, r2.book.msgs],
    }),
  );
}
