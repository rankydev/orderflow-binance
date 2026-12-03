// Ablage der Forschungsdaten (Review LAB-2a M1): Forschungsbasis, Ergebnisse und Versuchszähler hängen nicht am
// Arbeitsbaum, sondern liegen für das Hauptrepo und jeden git-Worktree an derselben Stelle –
// `<Hauptrepo>/data/research` (git-ignoriert). Das Hauptrepo ergibt sich aus dem gemeinsamen git-Verzeichnis
// (`git rev-parse --git-common-dir`) dieser Quelldatei; überschreibbar mit OF_RESEARCH_DIR bzw. --research/--out.
// Rohdateien: OF_DATA_DIR, sonst `<Hauptrepo>/data`.
import { execFileSync } from 'node:child_process';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

let cached: string | null | undefined;

/** Wurzel des Hauptrepos (Elternverzeichnis des gemeinsamen .git); null außerhalb von git. */
export function mainRepoRoot(): string | null {
  if (cached !== undefined) return cached;
  try {
    const common = execFileSync(
      'git',
      ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      {
        cwd: dirname(fileURLToPath(import.meta.url)),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    ).trim();
    cached = basename(common) === '.git' ? dirname(common) : null;
  } catch {
    cached = null;
  }
  return cached;
}

/** Standard der Rohdaten (raw/binance-vision …). */
export function defaultDataDir(): string {
  return process.env.OF_DATA_DIR ?? join(mainRepoRoot() ?? '.', 'data');
}

/** Standard der Forschungsbasis samt results/ und trials.jsonl – für alle Worktrees gleich. */
export function defaultResearchDir(): string {
  return resolve(process.env.OF_RESEARCH_DIR ?? join(mainRepoRoot() ?? '.', 'data', 'research'));
}

/**
 * Die echte Forschungsbasis für die Exit-6-Prüfung (Nachreview LAB-2b.2 N-D): immer `<Hauptrepo>/data/research`, nicht
 * über OF_RESEARCH_DIR (umlenkbar). Nur in Tests (VITEST) darf OF_LAB_REAL_RESEARCH_DIR eine Testbasis als „echt" setzen.
 */
export function realResearchDir(): string {
  if (process.env.VITEST && process.env.OF_LAB_REAL_RESEARCH_DIR)
    return resolve(process.env.OF_LAB_REAL_RESEARCH_DIR);
  return resolve(join(mainRepoRoot() ?? '.', 'data', 'research'));
}
