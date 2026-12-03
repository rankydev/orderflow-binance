// Ergebnis-Paket des Setup-Labors für den Server bauen (LAB-3b, lab/pack.ts). Nur auf dem Mac; liest die
// Forschungsdaten nur und schreibt ausschließlich ins Ausgabeverzeichnis.
//   npm run lab:pack                     Standard: <Hauptrepo>/data/research, setups/TRIALS-HEAD, Ausgabe
//                                        $OF_RELEASE_DIR/lab-packs (Standard ~/.cache/orderflow-binance/lab-packs)
//   npm run lab:pack -- --dir DIR --head FILE --out DIR
// Exit 0: Paket gebaut (letzte Zeile = Verzeichnis); 3: verweigert (Gründe auf stderr); 2: Aufruf falsch.
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { buildLabPack, PackRefused } from '../lab/pack.ts';
import { labPaths } from '../lab/store.ts';

async function main(argv: string[]): Promise<number> {
  let v;
  try {
    ({ values: v } = parseArgs({
      args: argv,
      options: { dir: { type: 'string' }, head: { type: 'string' }, out: { type: 'string' } },
      strict: true,
    }));
  } catch (e) {
    console.error(
      `${(e as Error).message}\nVerwendung: lab:pack [--dir DIR] [--head FILE] [--out DIR]`,
    );
    return 2;
  }
  const paths = labPaths({
    dir: v.dir ? resolve(v.dir) : null,
    head: v.head ? resolve(v.head) : null,
    off: false,
  })!;
  const out = resolve(
    v.out ??
      join(
        process.env.OF_RELEASE_DIR ?? join(homedir(), '.cache', 'orderflow-binance'),
        'lab-packs',
      ),
  );
  try {
    const r = await buildLabPack({ paths, out });
    const m = r.manifest;
    console.error(
      `Paket ${r.id}: ${m.folders.length} Ergebnisordner, ${m.files} Dateien, ${(m.bytes / 1e6).toFixed(1)} MB; ` +
        `Kette ${m.chain.lines} Zeilen, N = ${m.chain.n}, Öffnungen ${m.chain.unlocks}; gesperrter Zeitraum im Paket: ${m.lockedContent}`,
    );
    console.log(r.dir);
    return 0;
  } catch (e) {
    if (e instanceof PackRefused) {
      console.error(e.message);
      return 3;
    }
    throw e;
  }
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
