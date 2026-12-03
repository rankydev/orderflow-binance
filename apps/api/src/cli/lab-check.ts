// Prüft ein Labor-Ergebnisverzeichnis mit derselben Prüfung wie die Seite (lab/store.ts) – für deploy/bin/lab-ctl.sh
// VOR dem Umschalten (im API-Container gegen das noch inaktive Paket) und lokal. Nur lesend.
//   node apps/api/src/cli/lab-check.ts <verzeichnis> [<N> <letzter-kettenhash>]
// Ausgabe eine Zeile lab|status|…|ok|true|false; Exit 0 nur, wenn status ok, keine Fehler/Warnungen, alle Versuche
// stimmig, keine Waisen und – falls angegeben – N und letzter Hash gleich.
import { join, resolve } from 'node:path';
import { labOverview } from '../lab/store.ts';

async function main(argv: string[]): Promise<number> {
  const [dirArg, n, last] = argv;
  if (!dirArg) {
    console.error('Verwendung: lab-check.ts <verzeichnis> [<N> <letzter-kettenhash>]');
    return 2;
  }
  const dir = resolve(dirArg);
  const o = await labOverview({
    dir,
    results: join(dir, 'results'),
    trials: join(dir, 'trials.jsonl'),
    head: join(dir, 'TRIALS-HEAD'),
  });
  const bad = o.integrity.problems.filter((p) => p.level !== 'info');
  const trialsBad = o.trials.filter((t) => !t.integrity.ok || !t.dir).length;
  const ok =
    o.status === 'ok' &&
    o.integrity.ok &&
    bad.length === 0 &&
    trialsBad === 0 &&
    o.orphans.length === 0 &&
    (!n || (String(o.chain?.n) === n && o.chain?.last === last));
  console.log(
    `lab|status|${o.status}|n|${o.chain?.n ?? '-'}|unlocks|${o.chain?.unlocksUsed ?? '-'}|problems|${
      bad.map((p) => p.code).join(',') || '-'
    }|trials_bad|${trialsBad}|orphans|${o.orphans.length}|ok|${ok}`,
  );
  return ok ? 0 : 1;
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (c) => {
      process.exitCode = c;
    },
    (e: unknown) => {
      console.error(e instanceof Error ? e.message : e);
      process.exitCode = 1;
    },
  );
}
