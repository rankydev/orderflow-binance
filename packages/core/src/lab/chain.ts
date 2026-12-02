// Versuchszähler mit Hash-Kette (KONZEPT-DAILY-BIAS §3.3, §3.5) – rein; Lesen/Schreiben der Dateien
// (`data/research/trials.jsonl`, `setups/TRIALS-HEAD`) macht die CLI.
//
// Jede Auswertung eines neuen Setup-Hashes schreibt eine Zeile (die Nachbar-Setups „ohne Filter" und „ohne
// Auslöser" mit eigenen Hashes); jede Öffnung des gesperrten Zeitraums ebenso. N = Zahl der verschiedenen
// Setup-Hashes, die je gerechnet wurden. Der Kettenkopf (letzter Hash, Zeilenzahl, N, Öffnungen) steht im
// Repo; ein lokaler Zähler, der kürzer ist als der Kopf oder an dessen Stelle einen anderen Hash hat, wird
// verweigert. Selbstschutz für einen Einzelnutzer, kein Manipulationsschutz.
import { createHash } from 'node:crypto';
import { canonicalJson } from './setup.ts';

export const UNLOCK_BUDGET = 10;

export interface TrialBody {
  kind: 'run' | 'unlock';
  setupHash: string;
  familyHash: string;
  /** run: Rolle des Hashes (das Setup selbst oder ein Nachbar-Setup) */
  role: 'setup' | 'no_filter' | 'no_trigger' | null;
  /** Nachbar-Setup: Hash des Setups, zu dem es gehört */
  of: string | null;
  id: string;
  version: number;
  coreRevision: string;
  /** Zeitpunkt (ISO, nur Protokoll – geht nie in ein Ergebnis ein) */
  at: string;
}

export interface TrialLine extends TrialBody {
  seq: number;
  prev: string | null;
  hash: string;
}

export interface TrialsHead {
  format: 'ofb-lab-trials-head';
  lines: number;
  n: number;
  unlocks: number;
  head: string | null;
}

export class ChainError extends Error {}

export function lineHash(seq: number, prev: string | null, body: TrialBody): string {
  return createHash('sha256')
    .update(canonicalJson({ ...body, seq, prev }))
    .digest('hex');
}

/** Prüft Folge, Verkettung und Hash jeder Zeile; wirft ChainError mit der ersten Abweichung. */
export function verifyChain(lines: readonly TrialLine[]): void {
  let prev: string | null = null;
  lines.forEach((l, i) => {
    if (l.seq !== i + 1) throw new ChainError(`Zeile ${i + 1}: seq ${l.seq}`);
    if (l.prev !== prev) throw new ChainError(`Zeile ${i + 1}: Verkettung gebrochen`);
    const { seq, prev: p, hash, ...body } = l;
    if (lineHash(seq, p, body) !== hash) throw new ChainError(`Zeile ${i + 1}: Hash stimmt nicht`);
    prev = hash;
  });
}

export interface ChainState {
  lines: number;
  head: string | null;
  /** verschiedene Setup-Hashes in Reihenfolge ihres ersten Laufs */
  trials: string[];
  unlocks: { setupHash: string; familyHash: string }[];
}

export function chainState(lines: readonly TrialLine[]): ChainState {
  const trials: string[] = [];
  const seen = new Set<string>();
  const unlocks: ChainState['unlocks'] = [];
  for (const l of lines) {
    if (l.kind === 'run' && !seen.has(l.setupHash)) {
      seen.add(l.setupHash);
      trials.push(l.setupHash);
    }
    if (l.kind === 'unlock') unlocks.push({ setupHash: l.setupHash, familyHash: l.familyHash });
  }
  return { lines: lines.length, head: lines.at(-1)?.hash ?? null, trials, unlocks };
}

export function headOf(s: ChainState): TrialsHead {
  return {
    format: 'ofb-lab-trials-head',
    lines: s.lines,
    n: s.trials.length,
    unlocks: s.unlocks.length,
    head: s.head,
  };
}

/** Verweigert einen Zähler, der kürzer ist als der Kopf im Repo oder an dessen Stelle abweicht. */
export function checkAgainstHead(lines: readonly TrialLine[], head: TrialsHead): void {
  if (lines.length < head.lines)
    throw new ChainError(
      `lokaler Versuchszähler hat ${lines.length} Zeilen, der Kopf im Repo ${head.lines} – gelöschter oder zweiter Zähler?`,
    );
  if (head.lines > 0 && lines[head.lines - 1]!.hash !== head.head)
    throw new ChainError(
      `lokaler Versuchszähler weicht an Zeile ${head.lines} vom Kopf im Repo ab`,
    );
}

export function appendLine(lines: readonly TrialLine[], body: TrialBody): TrialLine {
  const seq = lines.length + 1;
  const prev = lines.at(-1)?.hash ?? null;
  return { ...body, seq, prev, hash: lineHash(seq, prev, body) };
}

/** „Versuch k von N": k = Stelle des Hashes unter den verschiedenen Setup-Hashes (1-basiert), sonst null. */
export function trialNo(s: ChainState, setupHash: string): number | null {
  const i = s.trials.indexOf(setupHash);
  return i < 0 ? null : i + 1;
}

export const isUnlocked = (s: ChainState, setupHash: string): boolean =>
  s.unlocks.some((u) => u.setupHash === setupHash);

/** Gründe, warum eine Öffnung nicht erlaubt ist (leer = erlaubt): Budget 10, je Familie eine. */
export function unlockProblems(s: ChainState, setupHash: string, familyHash: string): string[] {
  const p: string[] = [];
  if (!s.trials.includes(setupHash))
    p.push('Setup wurde noch nicht auf der Entwicklung gerechnet (zuerst lab run)');
  if (isUnlocked(s, setupHash)) p.push('Setup ist bereits geöffnet');
  else if (s.unlocks.some((u) => u.familyHash === familyHash))
    p.push(
      'für diese Setup-Familie wurde der gesperrte Zeitraum schon geöffnet (je Familie eine Öffnung)',
    );
  if (s.unlocks.length >= UNLOCK_BUDGET) p.push(`Budget von ${UNLOCK_BUDGET} Öffnungen verbraucht`);
  return p;
}
