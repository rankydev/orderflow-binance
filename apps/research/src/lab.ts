// Setup-Labor auf der Kommandozeile (KONZEPT-DAILY-BIAS §4.1, LAB-2a/2b) – nur auf dem Mac, liest die
// Forschungsbasis, schreibt nie in eine Datenbank. Aufruf aus dem Repo-Wurzelverzeichnis:
//   npm run lab -- <befehl> …      bzw.   node apps/research/src/lab.ts <befehl> …
// Befehle:
//   validate <setup.json>…            Schema, erlaubte Stufen, Setup-Hash, Familien-Hash
//   run <setup.json|verzeichnis> [--dry-run]
//                                     Auswertung auf dem ganzen Entwicklungszeitraum; schreibt Ergebnis
//                                     (results/<hash>/summary.json, events.jsonl, days.jsonl, report.txt) und
//                                     – für neue Versuche – eine Zeile in den Versuchszähler samt Kettenkopf. Nachbar-
//                                     Setups (ohne Filter, mit touch) werden mitgerechnet, mitgezählt und eigen abgelegt.
//                                     Exit 6: Testpfade (--trials/--head) auf der echten Forschungsbasis nur für
//                                     Versuche, die in der echten Kette stehen (Wiederholungen)
//                                     Exit 5: ein vorhandenes Ergebnis desselben Versuchs würde mit anderen
//                                     Ereignissen/Tagesreihen überschrieben (Kern-Revision vergessen?)
//                                     --dry-run: rechnet alles, zählt nicht, zeigt und schreibt kein Ergebnis
//                                     (nur Laufzeit und geladene Tage) – für Technik- und Zeitmessungen.
//   trials                            was wurde wann gerechnet (Versuchszähler, Öffnungen)
//   unlock <setup_hash> [--yes]       gesperrten Zeitraum für dieses Setup öffnen (Rückfrage; Budget 10,
//                                     je Familie eine Öffnung)
//   compare <hash> <hash>             zwei gerechnete Setups nebeneinander, gemeinsame Ereignistage
// Gemeinsame Optionen (Standard in Klammern; Ablage für alle Worktrees gleich, paths.ts):
//   --research DIR  Forschungsbasis (OF_RESEARCH_DIR, sonst <Hauptrepo>/data/research)   --results DIR (<research>/results)
//   --trials FILE   Versuchszähler (<research>/trials.jsonl)  --head FILE   Kettenkopf (setups/TRIALS-HEAD)
import {
  appendLine,
  canonicalJson,
  ChainError,
  chanceZ,
  chainState,
  checkAgainstHead,
  DEFAULT_COSTS,
  familyHash,
  headOf,
  isUnlocked,
  LAB_CORE_REVISION,
  labelOf,
  LockedPeriodError,
  neighbourLine,
  neighbours,
  predecessorOf,
  renderReport,
  runSetup,
  SetupError,
  setupHash,
  resolveTrialKey,
  trialNo,
  UNLOCK_BUDGET,
  unlockProblems,
  usesOi,
  validateSetup,
  verdictOf,
  type LabRunResult,
  type Setup,
  type TrialInfo,
  type TrialLine,
} from '@orderflow/core/lab';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { loadLabData, manifestShas, StoreError } from './lab/store.ts';
import { defaultResearchDir, mainRepoRoot, realResearchDir } from './paths.ts';
import {
  appendTrials,
  guardTestPaths,
  headGitState,
  readHead,
  readTrials,
  REPO_HEAD,
  writeHead,
} from './lab/trials.ts';

export const LAB_USAGE = `Verwendung:
  lab validate <setup.json>…
  lab run <setup.json|verzeichnis> [--dry-run]
  lab trials
  lab unlock <setup_hash> [--yes]
  lab compare <setup_hash> <setup_hash>
Optionen: --research DIR  --results DIR  --trials FILE  --head FILE
(mit --trials/--head außerhalb des Standards ist --results Pflicht)`;

export class LabUsageError extends Error {}

/** Ein vorhandenes Ergebnis desselben Versuchs würde mit anderen Ereignissen/Tagesreihen überschrieben (Exit 5). */
export class ResultChangedError extends Error {}

/**
 * Testpfad-Lauf auf der echten Forschungsbasis für einen Versuch, der nicht in der echten Kette steht (Exit 6,
 * Review LAB-2b M2): ungezählt wäre er ein vollständiges Ergebnis am Zähler vorbei.
 */
export class UncountedRunError extends Error {}

export interface LabIo {
  out: (s: string) => void;
  err: (s: string) => void;
  /** Rückfrage (unlock); Standard: Terminal */
  ask?: (q: string) => Promise<string>;
  /** Zeitstempel für den Versuchszähler (nur Protokoll) */
  now?: () => Date;
}

const OPTS = {
  research: { type: 'string' },
  results: { type: 'string' },
  trials: { type: 'string' },
  head: { type: 'string' },
  'dry-run': { type: 'boolean' },
  yes: { type: 'boolean' },
} as const;

function paths(v: { research?: string; results?: string; trials?: string; head?: string }) {
  const research = v.research ?? defaultResearchDir();
  /** Forschungsbasis am Standardort, aber kein Hauptrepo gefunden (ohne git) – für eine verständliche Meldung */
  const noRepo =
    v.research === undefined && !process.env.OF_RESEARCH_DIR && mainRepoRoot() === null;
  const p = {
    research,
    results: v.results ?? join(research, 'results'),
    trials: v.trials ?? join(research, 'trials.jsonl'),
    head: v.head ?? REPO_HEAD,
    /** Zähler oder Kopf nicht am Standardort (Review S2): Ergebnis wird als „nicht gezählt – Testpfad" gekennzeichnet */
    offRepo: false,
    /** --results ausdrücklich angegeben */
    ownResults: v.results !== undefined,
    noRepo,
  };
  p.offRepo =
    resolve(p.head) !== REPO_HEAD ||
    resolve(p.trials) !== join(defaultResearchDir(), 'trials.jsonl');
  guardTestPaths(p.head);
  return p;
}

export function readSetupFile(path: string): Setup {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new SetupError([`${path}: ${(e as Error).message}`]);
  }
  return validateSetup(raw);
}

function setupFiles(target: string): string[] {
  if (!existsSync(target)) throw new LabUsageError(`nicht gefunden: ${target}`);
  if (statSync(target).isDirectory())
    return readdirSync(target)
      .filter((f) => f.endsWith('.json'))
      .sort()
      .map((f) => join(target, f));
  return [target];
}

/** Zähler lesen, gegen den Kopf prüfen, bei uncommittetem Kopf warnen. */
function openChain(p: ReturnType<typeof paths>, io: LabIo): TrialLine[] {
  const lines = readTrials(p.trials);
  try {
    checkAgainstHead(lines, readHead(p.head));
  } catch (e) {
    if (e instanceof ChainError && p.noRepo)
      throw new ChainError(
        `Hauptrepo nicht gefunden (git nicht verfügbar oder kein .git) – Versuchszähler am Ersatzort ${p.trials}. ` +
          `OF_RESEARCH_DIR oder --research auf <Hauptrepo>/data/research setzen. (${e.message})`,
      );
    throw e;
  }
  const g = headGitState(p.head);
  if (g === 'dirty' || g === 'untracked')
    io.err(
      `Warnung: ${p.head} hat uncommittete Änderungen – der Schutz gegen einen gelöschten Zähler greift erst, wenn der Kopf committet ist.`,
    );
  if (g === 'unknown')
    io.err(
      `Warnung: ${p.head} liegt nicht in einem git-Arbeitsbaum – der Kopf kann nicht committet werden.`,
    );
  if (p.offRepo)
    io.err(
      `Warnung: Versuchszähler/Kettenkopf außerhalb des Standards (${p.trials}, ${p.head}) – das ist nicht der Zähler im Repo; der Bericht wird als „nicht gezählt – Testpfad" gekennzeichnet.`,
    );
  return lines;
}

const fmtMs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/**
 * Ergebnis eines Versuchs: results/<setup_hash>/<kern-revision>_<daten-fingerabdruck>/ (ältere bleiben erhalten);
 * nach einer Öffnung mit Zusatz `_geoeffnet` (das Ergebnis enthält dann den gesperrten Zeitraum).
 */
function resultDir(
  results: string,
  hash: string,
  rev: string,
  fp: string,
  unlocked: boolean,
): string {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new LabUsageError(`kein Setup-Hash: ${hash}`);
  if (!/^[a-z0-9.-]+$/.test(rev) || !/^[0-9a-f]{16}$/.test(fp))
    throw new LabUsageError(`Versuch ungültig: ${rev} ${fp}`);
  return join(results, hash, `${rev}_${fp}${unlocked ? '_geoeffnet' : ''}`);
}

function writeAtomic(path: string, text: string): void {
  writeFileSync(`${path}.part`, text);
  renameSync(`${path}.part`, path);
}

/** Vom Zählerstand unabhängiger Inhalt von summary.json (für den Wächter). */
function summaryCore(x: {
  setupHash: string;
  coreRevision: string;
  seed: number;
  costs: unknown;
  data: { fingerprint: string };
  development: unknown;
  locked: unknown;
}): string {
  return canonicalJson(
    JSON.parse(
      JSON.stringify({
        setupHash: x.setupHash,
        coreRevision: x.coreRevision,
        seed: x.seed,
        costs: x.costs,
        fingerprint: x.data.fingerprint,
        development: x.development,
        locked: x.locked,
      }),
    ),
  );
}

const RESULT_FILES = ['summary.json', 'events.jsonl', 'days.jsonl', 'report.txt'] as const;

/**
 * Prüft einen vorhandenen Ergebnisordner desselben Versuchs (Nachreview S-A/G1); wirft ResultChangedError, wenn er
 * unvollständig/beschädigt ist oder sich Ereignisse, Tagesreihe oder Kurzergebnis unterscheiden. Kein Ordner: ok.
 */
function checkExistingResult(
  dir: string,
  eventsText: string,
  daysText: string,
  core: string,
  fp: string,
): void {
  if (!existsSync(dir)) return;
  const repair =
    `Zum bewussten Neuschreiben den Ordner ${dir} umbenennen oder entfernen (er gehört zum selben Versuch; ` +
    'der Zähler bleibt unverändert) und lab run wiederholen.';
  const missing = RESULT_FILES.filter((f) => !existsSync(join(dir, f)));
  if (missing.length)
    throw new ResultChangedError(
      `${dir} ist unvollständig (fehlt: ${missing.join(', ')}) – nichts geschrieben. ${repair}`,
    );
  let old: string;
  try {
    old = summaryCore(JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8')));
  } catch (e) {
    throw new ResultChangedError(
      `${join(dir, 'summary.json')} ist beschädigt (${(e as Error).message}) – nichts geschrieben. ${repair}`,
    );
  }
  // Etikettenregeln (Review Guards2 H1): das gespeicherte Etikett muss sich mit den heutigen Regeln aus den
  // gespeicherten Zahlen beim gespeicherten N (atN) ergeben – sonst haben sich Etikettenregeln ohne neue Kern-Revision
  // geändert. Ältere Kurzergebnisse ohne atN werden hier nicht geprüft (Inhalt oben schon gleich).
  const stored = JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8')) as {
    development: LabRunResult['development'];
    locked: LabRunResult['locked'];
    verdict?: { atN?: number; z: number; threshold: number | null; label: string; locked: unknown };
  };
  const sv = stored.verdict;
  if (sv && typeof sv.atN === 'number') {
    const { atN, ...was } = sv;
    const now = verdictOf(
      { development: stored.development, locked: stored.locked } as LabRunResult,
      { k: null, n: atN, unlocksUsed: 0, unlockNo: null },
    );
    if (canonicalJson(JSON.parse(JSON.stringify(now))) !== canonicalJson(was))
      throw new ResultChangedError(
        `${join(dir, 'summary.json')}: das gespeicherte Etikett (Stand N = ${atN}) folgt nicht mehr aus den heutigen ` +
          `Etikettenregeln – nichts geschrieben. Soll sich das Etikett ändern: LAB_CORE_REVISION erhöhen; sonst die ` +
          'Änderung der Regeln (stats.ts/report.ts) zurücknehmen.',
      );
  }
  for (const [name, a, b] of [
    ['events.jsonl', readFileSync(join(dir, 'events.jsonl'), 'utf8'), eventsText],
    ['days.jsonl', readFileSync(join(dir, 'days.jsonl'), 'utf8'), daysText],
    ['summary.json (Inhalt ohne Zählerstand)', old, core],
  ] as const)
    if (a !== b)
      throw new ResultChangedError(
        `${join(dir, name)} hat sich bei gleichem Versuch (Kern ${LAB_CORE_REVISION}, Daten ${fp}) geändert – nichts ` +
          'geschrieben. Soll sich das Ergebnis ändern: LAB_CORE_REVISION in packages/core/src/lab/setup.ts erhöhen ' +
          '(dann neuer, gezählter Versuch). Sonst ist die Änderung ein Fehler (Kern oder Lader) – zurücknehmen.',
      );
}

/** Kurzergebnis (summary.json) – ohne Uhrzeit, deterministisch. */
function summaryOf(s: Setup, r: LabRunResult, trial: TrialInfo, fingerprint: string, note: string) {
  return {
    format: 'ofb-lab-summary',
    version: 1,
    coreRevision: LAB_CORE_REVISION,
    setup: s,
    setupHash: r.setupHash,
    familyHash: familyHash(s),
    seed: r.seed,
    costs: r.costs,
    data: { fingerprint, note },
    trial,
    /** Etikett und Schwelle zum Stand N = trial.n; lab compare rechnet sie mit dem aktuellen N neu (Review H4) */
    verdict: { ...verdictOf(r, trial), atN: trial.n },
    development: r.development,
    locked: r.locked,
  };
}

interface Part {
  role: 'setup' | 'no_filter' | 'no_trigger';
  s: Setup;
  hash: string;
  /** gesperrter Zeitraum für genau diesen Hash geöffnet (Review LAB-2a H5: Nachbarn nach eigenem Stand) */
  unlocked: boolean;
}

/** Realpath-Vergleich zweier Verzeichnisse (Symlinks aufgelöst); ohne Zugriff: resolve. */
function sameDir(a: string, b: string): boolean {
  const rp = (x: string) => {
    try {
      return realpathSync(x);
    } catch {
      return resolve(x);
    }
  };
  return rp(a) === rp(b);
}

/** Exit 6, wenn ein Versuch des Laufs nicht in der echten Kette steht (Review LAB-2b M2, Nachreview N-A). */
function checkCountedOnly(
  real: ReturnType<typeof chainState>,
  parts: readonly Part[],
  fpOf: (s: Setup) => string,
  research: string,
): void {
  const missing = parts.filter(
    (x) => !real.trials.includes(resolveTrialKey(real, x.hash, LAB_CORE_REVISION, fpOf(x.s))),
  );
  if (missing.length)
    throw new UncountedRunError(
      `Testpfad (--trials/--head) auf der echten Forschungsbasis ${research}: ${missing
        .map((x) => `${x.role} ${x.hash.slice(0, 12)}`)
        .join(
          ', ',
        )} ist kein gezählter Versuch (Kern ${LAB_CORE_REVISION}, Daten ${fpOf(missing[0]!.s)}). ` +
        'Auf echten Daten nur zählend rechnen (ohne --trials/--head) oder --dry-run; Testpfade nur für ' +
        'Wiederholungen gezählter Versuche oder mit eigener (synthetischer) Forschungsbasis.',
    );
}

async function runOne(file: string, p: ReturnType<typeof paths>, dry: boolean, io: LabIo) {
  const t0 = performance.now();
  const setup = readSetupFile(file);
  const hash = setupHash(setup);
  let lines = openChain(p, io);
  const state0 = chainState(lines);
  const nb = neighbours(setup);
  // Haupt-Setup und Nachbar-Setups (§3.1): jedes mit eigenem Hash, eigenem Öffnungsstand, eigenem Versuch und Ergebnis
  const parts: Part[] = [{ role: 'setup', s: setup, hash, unlocked: isUnlocked(state0, hash) }];
  for (const [role, s] of [
    ['no_filter', nb.noFilter],
    ['no_trigger', nb.noTrigger],
  ] as const)
    if (s) {
      const h = setupHash(s);
      parts.push({ role, s, hash: h, unlocked: isUnlocked(state0, h) });
    }
  const tl = performance.now();
  const data = loadLabData({
    researchDir: p.research,
    symbols: setup.symbols,
    unlocked: parts.some((x) => x.unlocked),
    oi: parts.some((x) => usesOi(x.s)),
  });
  const tLoad = performance.now() - tl;
  const fpOf = (x: Setup) => (usesOi(x) ? data.fingerprintOi! : data.fingerprint);
  // Review LAB-2b M2: mit Zähler/Kopf außerhalb des Standards (Testpfade) auf der echten Forschungsbasis nur Versuche,
  // die in der echten Kette schon stehen (gleicher Setup-Hash, Kern-Revision, Fingerabdruck) – also Wiederholungen,
  // etwa für Determinismus-Proben. Erkannt wird die echte Basis am Inhalt (realpath oder ein Daten-Fingerabdruck aus der
  // echten Kette), nicht am Pfad – Symlink und Kopie zählen als echt. Andere (synthetische) Basen bleiben frei; --dry-run zeigt kein
  // Ergebnis und ist immer erlaubt. Ein direkter Programmaufruf von runSetup lässt sich so nicht verhindern
  // (Disziplinregel, KONZEPT-DAILY-BIAS §3.3).
  if (!dry && p.offRepo) {
    // echte Daten am Inhalt erkennen, nicht am Pfad (Nachreview LAB-2b N-A, LAB-2b.2 N-D): die echte Basis ist immer
    // <Hauptrepo>/data/research (nicht OF_RESEARCH_DIR); echt ist eine Basis, wenn sie nach realpath dieselbe ist, wenn
    // eine ihrer Tagesdateien (Inhalts-SHA-256 laut Manifest, je Symbol) auch in der echten Basis liegt – fängt
    // Symlink, Kopie und Symbol-Teilmengen – oder wenn ein Daten-Fingerabdruck des Laufs in der echten Kette steht
    const realDir = realResearchDir();
    const realLines = readTrials(join(realDir, 'trials.jsonl'));
    if (
      realDir === resolve(join(mainRepoRoot() ?? '.', 'data', 'research')) &&
      existsSync(REPO_HEAD)
    )
      try {
        checkAgainstHead(realLines, readHead(REPO_HEAD));
      } catch (e) {
        throw new UncountedRunError(
          `echte Versuchskette ${join(realDir, 'trials.jsonl')} passt nicht zum Kopf im Repo – Testpfade abgelehnt (${(e as Error).message})`,
        );
      }
    const realFps = new Set(realLines.map((l) => l.dataFingerprint).filter((x) => !!x));
    const sharesDays = setup.symbols.some((sym) => {
      const real = manifestShas(realDir, sym);
      if (!real.size) return false;
      for (const x of manifestShas(p.research, sym)) if (real.has(x)) return true;
      return false;
    });
    const isReal =
      sameDir(p.research, realDir) ||
      sharesDays ||
      realFps.has(data.fingerprint) ||
      parts.some((x) => realFps.has(fpOf(x.s)));
    if (isReal) checkCountedOnly(chainState(realLines), parts, fpOf, p.research);
  }
  const tr = performance.now();
  const results = parts.map((x) => ({
    ...x,
    r: runSetup(data.data, x.s, x.hash, { unlocked: x.unlocked }),
    fp: fpOf(x.s),
  }));
  const tRun = performance.now() - tr;
  if (dry) {
    io.out(
      `TROCKENLAUF ${setup.id} ${hash.slice(0, 12)} – nicht gezählt, kein Ergebnis angezeigt oder geschrieben ` +
        `(${parts.length} Setup(s): ${parts.map((x) => `${x.role} ${x.hash.slice(0, 12)}`).join(', ')}). ` +
        `Geladen: ${Object.entries(data.loaded)
          .map(
            ([s, x]) =>
              `${s} ${x.days} Tage (${x.usable} nutzbar), Funding ${x.funding}${x.oi === null ? '' : `, OI ${x.oi}`}`,
          )
          .join(
            '; ',
          )}. Laufzeit: Laden ${fmtMs(tLoad)}, Rechnen ${fmtMs(tRun)}, gesamt ${fmtMs(performance.now() - t0)}.`,
    );
    return null;
  }
  // zählen: neue Versuche (Setup und Nachbarn; Schlüssel Hash + Kern-Revision + Daten) als Zeilen der Kette,
  // dann den Kopf schreiben
  const at = (io.now ?? (() => new Date()))().toISOString();
  const fresh: TrialLine[] = [];
  for (const x of results) {
    const all = [...lines, ...fresh];
    const st1 = chainState(all);
    if (st1.trials.includes(resolveTrialKey(st1, x.hash, LAB_CORE_REVISION, x.fp))) continue;
    fresh.push(
      appendLine(all, {
        kind: 'run',
        setupHash: x.hash,
        familyHash: familyHash(x.s),
        role: x.role,
        of: x.role === 'setup' ? null : hash,
        id: x.s.id,
        version: x.s.version,
        coreRevision: LAB_CORE_REVISION,
        dataFingerprint: x.fp,
        at,
      }),
    );
  }
  // Wächter (Nachreview S-A, G1): derselbe Versuch darf ein vorhandenes Ergebnis nur gleich überschreiben –
  // Ereignisse, Tagesreihe und der vom Zähler unabhängige Inhalt von summary.json. Ein vorhandener, aber
  // unvollständiger oder beschädigter Ordner wird nicht still neu geschrieben. Geprüft für das Setup und seine
  // Nachbarn, bevor etwas geschrieben wird.
  const out = results.map((x) => {
    const dir = resultDir(p.results, x.hash, LAB_CORE_REVISION, x.fp, x.unlocked);
    const eventsText = x.r.events.map((e) => JSON.stringify(e) + '\n').join('');
    const daysText = x.r.dayRows.map((d) => JSON.stringify(d) + '\n').join('');
    const existed = existsSync(dir);
    const summary = summaryOf(
      x.s,
      x.r,
      { k: null, n: 0, unlocksUsed: 0, unlockNo: null },
      x.fp,
      data.note,
    );
    checkExistingResult(dir, eventsText, daysText, summaryCore(summary), x.fp);
    return { ...x, dir, eventsText, daysText, existed };
  });
  appendTrials(p.trials, fresh);
  lines = [...lines, ...fresh];
  const st = chainState(lines);
  writeHead(p.head, headOf(st));
  const trialOf = (x: (typeof out)[number]): TrialInfo => {
    const key = resolveTrialKey(st, x.hash, LAB_CORE_REVISION, x.fp);
    const unlockIdx = st.unlocks.findIndex((u) => u.setupHash === x.hash);
    return {
      k: trialNo(st, key),
      n: st.trials.length,
      unlocksUsed: st.unlocks.length,
      unlockNo: unlockIdx < 0 ? null : unlockIdx + 1,
      predecessor: predecessorOf(st, key),
      offRepo: p.offRepo,
    };
  };
  const nbLine = (role: Part['role']) => {
    const x = out.find((y) => y.role === role);
    return x ? neighbourLine(x.r) : null;
  };
  let mainReport = '';
  let mainTrial: TrialInfo | null = null;
  for (const x of out) {
    // ein Nachbar-Ergebnis, das schon (gleich, siehe Wächter) vorliegt – etwa als eigenes Setup gerechnet –, bleibt
    // unverändert stehen; das Haupt-Setup wird wie bisher neu geschrieben (Bericht mit aktuellem N)
    if (x.role !== 'setup' && x.existed) continue;
    const trial = trialOf(x);
    const meta = {
      coreRevision: LAB_CORE_REVISION,
      dataFingerprint: x.fp,
      dataNote: data.note,
      setupHash: x.hash,
      familyHash: familyHash(x.s),
    };
    const report = renderReport(
      x.s,
      x.r,
      trial,
      meta,
      DEFAULT_COSTS,
      x.role === 'setup'
        ? { noFilter: nbLine('no_filter'), noTrigger: nbLine('no_trigger') }
        : { noFilter: null, noTrigger: null, of: hash },
    );
    mkdirSync(x.dir, { recursive: true });
    writeAtomic(
      join(x.dir, 'summary.json'),
      JSON.stringify(summaryOf(x.s, x.r, trial, x.fp, data.note), null, 2) + '\n',
    );
    writeAtomic(join(x.dir, 'events.jsonl'), x.eventsText);
    writeAtomic(join(x.dir, 'days.jsonl'), x.daysText);
    writeAtomic(join(x.dir, 'report.txt'), report);
    if (x.role === 'setup') {
      mainReport = report;
      mainTrial = trial;
    }
  }
  io.out(mainReport);
  io.err(
    `Ergebnis: ${out.map((x) => `${x.role} ${x.dir}${x.role !== 'setup' && x.existed ? ' (vorhanden, unverändert)' : ''}`).join(' · ')} · Versuchszähler ${p.trials} (${fresh.length ? `neu: ${fresh.length} Zeile(n)` : 'Versuch schon gezählt'}) · Kettenkopf ${p.head} · Laufzeit: Laden ${fmtMs(tLoad)}, Rechnen ${fmtMs(tRun)}, gesamt ${fmtMs(performance.now() - t0)}`,
  );
  return { setup, result: results[0]!.r, trial: mainTrial! };
}

async function cmdRun(argv: string[], io: LabIo): Promise<number> {
  const { values: v, positionals } = parseArgs({
    args: argv,
    options: OPTS,
    allowPositionals: true,
    strict: true,
  });
  if (positionals.length !== 1)
    throw new LabUsageError('run braucht genau eine Setup-Datei oder ein Verzeichnis');
  const p = paths(v);
  // Nachreview S-B: Testpfade dürfen nicht in den gemeinsamen Ergebnisordner schreiben (sie würden gezählte
  // Ergebnisse durch „nicht gezählt"-Fassungen ersetzen) – Abbruch, bevor irgendetwas geschrieben wird
  if (p.offRepo && !p.ownResults && !v['dry-run'])
    throw new LabUsageError(
      'Versuchszähler/Kettenkopf außerhalb des Standards (--trials/--head): dann ist ein eigenes --results Pflicht',
    );
  const files = setupFiles(positionals[0]!);
  const rows: string[] = [];
  for (const f of files) {
    const r = await runOne(f, p, !!v['dry-run'], io);
    if (!r) continue;
    const d = r.result.development;
    const vd = verdictOf(r.result, r.trial);
    rows.push(
      `${r.setup.id.padEnd(32)} ${String(d.events).padStart(5)}/${String(d.eventDays).padEnd(4)} ${fmtR(d.meanGross)} | ${fmtR(d.meanNet)} [${fmtR(d.boot.net?.lo ?? null)}; ${fmtR(d.boot.net?.hi ?? null)}]  D ${fmtR(d.placebo.meanD)}  ${vd.label}`,
    );
  }
  if (files.length > 1 && rows.length) {
    io.out(
      'Setup                            Ereig./Tage  R vor | nach [Bereich]  Vorsprung Placebo  Etikett',
    );
    for (const r of rows) io.out(r);
  }
  return 0;
}

const fmtR = (x: number | null) => (x === null ? '   –  ' : (x >= 0 ? '+' : '') + x.toFixed(3));

async function cmdValidate(argv: string[], io: LabIo): Promise<number> {
  if (!argv.length) throw new LabUsageError('validate braucht mindestens eine Setup-Datei');
  let rc = 0;
  for (const f of argv) {
    try {
      const s = readSetupFile(f);
      io.out(
        `OK ${f}: ${s.id} v${s.version} · Setup-Hash ${setupHash(s)} · Familie ${familyHash(s)}`,
      );
    } catch (e) {
      if (!(e instanceof SetupError)) throw e;
      io.err(`UNGÜLTIG ${f}:\n  - ${e.problems.join('\n  - ')}`);
      rc = 3;
    }
  }
  return rc;
}

async function cmdTrials(argv: string[], io: LabIo): Promise<number> {
  const { values: v } = parseArgs({ args: argv, options: OPTS, strict: true });
  const p = paths(v);
  const lines = openChain(p, io);
  const st = chainState(lines);
  io.out(
    `Versuchszähler ${p.trials}: ${st.lines} Zeilen, N = ${st.trials.length} Versuche, Öffnungen ${st.unlocks.length} von ${UNLOCK_BUDGET}`,
  );
  for (const l of lines)
    io.out(
      `${String(l.seq).padStart(4)} ${l.at} ${l.kind.padEnd(6)} ${l.setupHash.slice(0, 12)} ${l.id} v${l.version}${l.role && l.role !== 'setup' ? ` (${l.role} zu ${l.of?.slice(0, 12)})` : ''} · Kern ${l.coreRevision} · Daten ${l.dataFingerprint ?? '–'}`,
    );
  return 0;
}

async function cmdUnlock(argv: string[], io: LabIo): Promise<number> {
  const { values: v, positionals } = parseArgs({
    args: argv,
    options: OPTS,
    allowPositionals: true,
    strict: true,
  });
  const hash = positionals[0];
  if (positionals.length !== 1 || !hash || !/^[0-9a-f]{64}$/.test(hash))
    throw new LabUsageError('unlock braucht genau einen Setup-Hash (64 Hex-Zeichen)');
  const p = paths(v);
  const lines = openChain(p, io);
  const st = chainState(lines);
  const run = lines.find((l) => l.kind === 'run' && l.setupHash === hash);
  const problems = unlockProblems(st, hash, run?.familyHash ?? '');
  if (problems.length) {
    io.err(`Öffnung nicht möglich:\n  - ${problems.join('\n  - ')}`);
    return 3;
  }
  const u = st.unlocks.length + 1;
  io.out(
    `Öffnung ${u} von ${UNLOCK_BUDGET} für ${run!.id} v${run!.version} (${hash.slice(0, 12)}): der gesperrte Zeitraum wird für dieses Setup – und für seine Familie endgültig – verbraucht.`,
  );
  if (!v.yes) {
    const ask =
      io.ask ??
      (async (q: string) => {
        const rl = createInterface({ input: process.stdin, output: process.stderr });
        try {
          return await rl.question(q);
        } finally {
          rl.close();
        }
      });
    const a = (await ask('Wirklich öffnen? Zur Bestätigung „öffnen" eingeben: ')).trim();
    if (a !== 'öffnen') {
      io.err('abgebrochen – nichts geändert');
      return 1;
    }
  }
  const line = appendLine(lines, {
    kind: 'unlock',
    setupHash: hash,
    familyHash: run!.familyHash,
    role: null,
    of: null,
    id: run!.id,
    version: run!.version,
    coreRevision: LAB_CORE_REVISION,
    at: (io.now ?? (() => new Date()))().toISOString(),
  });
  appendTrials(p.trials, [line]);
  writeHead(p.head, headOf(chainState([...lines, line])));
  io.out(
    `geöffnet (Öffnung ${u} von ${UNLOCK_BUDGET}); der nächste lab run dieses Setups wertet den gesperrten Zeitraum getrennt aus.`,
  );
  return 0;
}

async function cmdCompare(argv: string[], io: LabIo): Promise<number> {
  const { values: v, positionals } = parseArgs({
    args: argv,
    options: OPTS,
    allowPositionals: true,
    strict: true,
  });
  if (positionals.length !== 2) throw new LabUsageError('compare braucht zwei Setup-Hashes');
  const p = paths(v);
  const st = chainState(openChain(p, io));
  const n = st.trials.length;
  const load = (h: string) => {
    // jüngster Versuch dieses Setups laut Zähler
    const key = [...st.trials].reverse().find((k) => k.startsWith(`${h}|`));
    if (!key) throw new LabUsageError(`kein gezählter Versuch für ${h} (zuerst lab run)`);
    const [, rev, fp] = key.split('|') as [string, string, string];
    const dir = resultDir(p.results, h, rev, fp, isUnlocked(st, h));
    if (!existsSync(join(dir, 'summary.json')))
      throw new LabUsageError(
        isUnlocked(st, h)
          ? `${h.slice(0, 12)}: der gesperrte Zeitraum ist geöffnet, aber seit der Öffnung wurde noch nicht gerechnet – zuerst lab run (das Ergebnis vor der Öffnung liegt in ${resultDir(p.results, h, rev, fp, false)})`
          : `kein Ergebnis für ${h} (zuerst lab run)`,
      );
    const s = JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8')) as ReturnType<
      typeof summaryOf
    >;
    const days = new Set(
      readFileSync(join(dir, 'events.jsonl'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { day: string; period: string })
        .filter((e) => e.period === 'development')
        .map((e) => e.day),
    );
    // Etikett mit dem aktuellen N neu (Review H4)
    const z = chanceZ(n);
    const thr = s.development.boot.seD === null ? null : z * s.development.boot.seD;
    const label = labelOf({
      events: s.development.events,
      eventDays: s.development.eventDays,
      meanNet: s.development.meanNet,
      meanD: s.development.placebo.meanD,
      threshold: thr,
    });
    return { s, days, label, k: trialNo(st, key) };
  };
  const [a, b] = positionals.map(load) as [ReturnType<typeof load>, ReturnType<typeof load>];
  const common = [...a.days].filter((d) => b.days.has(d)).length;
  const row = (k: string, f: (x: ReturnType<typeof load>) => string) =>
    io.out(`${k.padEnd(28)} ${f(a).padEnd(30)} ${f(b)}`);
  row('Setup', (x) => `${x.s.setup.id} v${x.s.setup.version}`);
  row('Setup-Hash', (x) => x.s.setupHash.slice(0, 16));
  row('Kern / Daten', (x) => `${x.s.coreRevision} / ${x.s.data.fingerprint}`);
  row('Ereignisse / Tage', (x) => `${x.s.development.events} / ${x.s.development.eventDays}`);
  row('R vor Kosten', (x) => fmtR(x.s.development.meanGross));
  row('R nach Kosten', (x) => fmtR(x.s.development.meanNet));
  row('Vorsprung vor Placebo', (x) => fmtR(x.s.development.placebo.meanD));
  row(`Etikett (Stand N = ${n})`, (x) => x.label);
  row('Versuch', (x) => `${x.k ?? '–'} von ${n}`);
  io.out(
    `Gemeinsame Ereignistage (Entwicklung): ${common} (nur A ${a.days.size - common}, nur B ${b.days.size - common})`,
  );
  if (a.s.data.fingerprint !== b.s.data.fingerprint || a.s.coreRevision !== b.s.coreRevision)
    io.err('Hinweis: die beiden Ergebnisse stammen aus verschiedenen Daten- oder Kernständen.');
  return 0;
}

export async function labMain(
  argv: string[],
  io: LabIo = { out: console.log, err: console.error },
): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    if (cmd === 'validate') return await cmdValidate(rest, io);
    if (cmd === 'run') return await cmdRun(rest, io);
    if (cmd === 'trials') return await cmdTrials(rest, io);
    if (cmd === 'unlock') return await cmdUnlock(rest, io);
    if (cmd === 'compare') return await cmdCompare(rest, io);
    io.err(LAB_USAGE);
    return 2;
  } catch (e) {
    if (e instanceof LabUsageError || (e instanceof TypeError && 'code' in e)) {
      io.err(`${e.message}\n\n${LAB_USAGE}`);
      return 2;
    }
    if (e instanceof SetupError) {
      io.err(e.message);
      return 3;
    }
    if (e instanceof ChainError || e instanceof StoreError || e instanceof LockedPeriodError) {
      io.err(`Abbruch: ${e.message}`);
      return 4;
    }
    if (e instanceof ResultChangedError) {
      io.err(`Abbruch: ${e.message}`);
      return 5;
    }
    if (e instanceof UncountedRunError) {
      io.err(`Abbruch: ${e.message}`);
      return 6;
    }
    throw e;
  }
}

if (import.meta.main) {
  labMain(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      console.error(err instanceof Error ? (err.stack ?? err.message) : err);
      process.exitCode = 1;
    },
  );
}
