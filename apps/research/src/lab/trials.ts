// Versuchszähler auf der Platte (KONZEPT-DAILY-BIAS §3.3): `trials.jsonl` (nur anfügen, Hash-Kette; außerhalb
// des Repos unter data/research/) und der Kettenkopf `setups/TRIALS-HEAD` (im Repo, wird mitcommittet).
// Die Rechenregeln der Kette stehen in packages/core/src/lab/chain.ts.
import { ChainError, verifyChain, type TrialLine, type TrialsHead } from '@orderflow/core/lab';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, resolve } from 'node:path';

/** Kettenkopf im Repo (Standard für `lab run`). */
export const REPO_HEAD = resolve(
  new URL('../../../../setups/TRIALS-HEAD', import.meta.url).pathname,
);

export const EMPTY_HEAD: TrialsHead = {
  format: 'ofb-lab-trials-head',
  lines: 0,
  n: 0,
  unlocks: 0,
  head: null,
};

/** Tests dürfen den Zähler im Repo nie benutzen (eigener Pfad je Test). */
export function guardTestPaths(headPath: string): void {
  if (process.env.VITEST && resolve(headPath) === REPO_HEAD)
    throw new Error(
      'Tests dürfen setups/TRIALS-HEAD nicht benutzen (--head auf ein Testverzeichnis setzen)',
    );
}

export function readTrials(path: string): TrialLine[] {
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l, i) => {
      try {
        return JSON.parse(l) as TrialLine;
      } catch {
        throw new ChainError(`${path}: Zeile ${i + 1} ist kein JSON`);
      }
    });
  verifyChain(lines);
  return lines;
}

export function appendTrials(path: string, lines: readonly TrialLine[]): void {
  if (!lines.length) return;
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, lines.map((l) => JSON.stringify(l) + '\n').join(''));
}

export function readHead(path: string): TrialsHead {
  if (!existsSync(path)) return EMPTY_HEAD;
  const h = JSON.parse(readFileSync(path, 'utf8')) as TrialsHead;
  if (h.format !== 'ofb-lab-trials-head') throw new ChainError(`${path}: kein Kettenkopf`);
  return h;
}

export function writeHead(path: string, h: TrialsHead): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.part`, JSON.stringify(h, null, 2) + '\n');
  renameSync(`${path}.part`, path);
}

/** Stand des Kettenkopfs in git: 'clean', 'dirty' (uncommittete Änderung), 'untracked' oder 'unknown'. */
export function headGitState(path: string): 'clean' | 'dirty' | 'untracked' | 'unknown' {
  try {
    const out = execFileSync('git', ['status', '--porcelain', '--', basename(path)], {
      cwd: dirname(resolve(path)),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (!out.trim()) {
      execFileSync('git', ['ls-files', '--error-unmatch', basename(path)], {
        cwd: dirname(resolve(path)),
        stdio: 'ignore',
      });
      return 'clean';
    }
    return out.startsWith('??') ? 'untracked' : 'dirty';
  } catch {
    return 'unknown';
  }
}
