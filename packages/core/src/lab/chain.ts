// Versuchszähler mit Hash-Kette (KONZEPT-DAILY-BIAS §3.3, §3.5) – rein; Lesen/Schreiben der Dateien
// (`data/research/trials.jsonl`, `setups/TRIALS-HEAD`) macht die CLI.
//
// Ein Versuch ist (Setup-Hash, Kern-Revision, Daten-Fingerabdruck der Entwicklung) – Entscheidung nach Review
// LAB-2a (E4): ändern sich Rechenregeln oder Daten, ist ein erneuter Lauf desselben Setups ein neuer, gezählter
// Versuch; eine reine Wiederholung (alles gleich) zählt nicht. Jeder neue Versuch schreibt eine Zeile (die
// Nachbar-Setups „ohne Filter" und „ohne Auslöser" mit eigenen Hashes); jede Öffnung des gesperrten Zeitraums
// ebenso. N = Zahl der verschiedenen Versuche. Ältere Zeilen ohne Fingerabdruck (vor dieser Regel) zählen mit
// leerem Fingerabdruck. Der Kettenkopf (letzter Hash, Zeilenzahl, N, Öffnungen) steht im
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
  /** Fingerabdruck der Daten des Entwicklungszeitraums (fehlt in Zeilen vor Review LAB-2a E4) */
  dataFingerprint?: string;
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
  /** verschiedene Versuche (trialKey) in Reihenfolge ihres ersten Laufs */
  trials: string[];
  /** je Versuch die erste Zeile */
  firstLine: Map<string, TrialLine>;
  unlocks: { setupHash: string; familyHash: string }[];
}

export function chainState(lines: readonly TrialLine[]): ChainState {
  const trials: string[] = [];
  const firstLine = new Map<string, TrialLine>();
  const unlocks: ChainState['unlocks'] = [];
  for (const l of lines) {
    const k = trialKey(l.setupHash, l.coreRevision, l.dataFingerprint ?? LEGACY_FP);
    if (l.kind === 'run' && !firstLine.has(k)) {
      firstLine.set(k, l);
      trials.push(k);
    }
    if (l.kind === 'unlock') unlocks.push({ setupHash: l.setupHash, familyHash: l.familyHash });
  }
  return { lines: lines.length, head: lines.at(-1)?.hash ?? null, trials, firstLine, unlocks };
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

/** Schlüssel eines Versuchs. */
export const trialKey = (
  setupHash: string,
  coreRevision: string,
  dataFingerprint: string,
): string => `${setupHash}|${coreRevision}|${dataFingerprint}`;

/** Fingerabdruck älterer Zeilen ohne dieses Feld: passt zu jedem Fingerabdruck derselben Kern-Revision. */
export const LEGACY_FP = '*';

/**
 * Schlüssel des Versuchs (Hash, Kern-Revision, Daten): der genaue, wenn gezählt; sonst eine ältere Zeile
 * derselben Kern-Revision ohne Fingerabdruck (zählt als derselbe Versuch); sonst der neue Schlüssel.
 */
export function resolveTrialKey(
  s: ChainState,
  setupHash: string,
  coreRevision: string,
  dataFingerprint: string,
): string {
  const exact = trialKey(setupHash, coreRevision, dataFingerprint);
  if (s.trials.includes(exact)) return exact;
  const legacy = trialKey(setupHash, coreRevision, LEGACY_FP);
  return s.trials.includes(legacy) ? legacy : exact;
}

/** Gab es zu diesem Setup-Hash schon einen Versuch (gleich mit welchen Regeln/Daten)? */
export const hasRun = (s: ChainState, setupHash: string): boolean =>
  s.trials.some((k) => k.startsWith(`${setupHash}|`));

/** Letzter früherer Versuch desselben Setups mit anderem Schlüssel (Vorgänger), sonst null. */
export function predecessorOf(
  s: ChainState,
  key: string,
): { k: number; coreRevision: string; dataFingerprint: string } | null {
  const hash = key.split('|')[0]!;
  const own = s.trials.indexOf(key);
  const upto = own < 0 ? s.trials.length : own;
  for (let i = upto - 1; i >= 0; i--) {
    const k = s.trials[i]!;
    if (k !== key && k.startsWith(`${hash}|`)) {
      const [, rev, fp] = k.split('|');
      return { k: i + 1, coreRevision: rev!, dataFingerprint: fp === LEGACY_FP ? '' : fp! };
    }
  }
  return null;
}

/** „Versuch k von N": k = Stelle des Versuchs (trialKey) unter allen Versuchen (1-basiert), sonst null. */
export function trialNo(s: ChainState, key: string): number | null {
  const i = s.trials.indexOf(key);
  return i < 0 ? null : i + 1;
}

export const isUnlocked = (s: ChainState, setupHash: string): boolean =>
  s.unlocks.some((u) => u.setupHash === setupHash);

/** Gründe, warum eine Öffnung nicht erlaubt ist (leer = erlaubt): Budget 10, je Familie eine. */
export function unlockProblems(s: ChainState, setupHash: string, familyHash: string): string[] {
  const p: string[] = [];
  if (!hasRun(s, setupHash))
    p.push('Setup wurde noch nicht auf der Entwicklung gerechnet (zuerst lab run)');
  if (isUnlocked(s, setupHash)) p.push('Setup ist bereits geöffnet');
  else if (s.unlocks.some((u) => u.familyHash === familyHash))
    p.push(
      'für diese Setup-Familie wurde der gesperrte Zeitraum schon geöffnet (je Familie eine Öffnung)',
    );
  if (s.unlocks.length >= UNLOCK_BUDGET) p.push(`Budget von ${UNLOCK_BUDGET} Öffnungen verbraucht`);
  return p;
}
