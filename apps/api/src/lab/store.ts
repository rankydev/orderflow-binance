// Setup-Labor, lesender Zugriff auf die Ergebnisdateien (KONZEPT-DAILY-BIAS §4.1, §4.2, §7.4; LAB-3;
// Vertrag docs/LAB-API.md). Liest `results/<hash>/<kern>_<daten>[_geoeffnet]/{summary.json, events.jsonl,
// days.jsonl, report.txt}`, den Versuchszähler `trials.jsonl` und den Kettenkopf `setups/TRIALS-HEAD`.
//
// Rein lesend: schreibt nie, zählt nicht, öffnet nicht. Gerechnet wird hier nichts Neues – die Zahlen kommen
// unverändert aus summary.json/events.jsonl/days.jsonl. Aus dem Rechenkern (`@orderflow/core/lab`, dieselben
// Funktionen wie die Kommandozeile) werden nur benutzt: Prüfung der Hash-Kette, Zählerstand/„Versuch k von N",
// Setup-Hash und Nachbar-Setups (Zuordnung der Ordner), das Etikett beim aktuellen N (wie `lab compare`,
// §4.1) und die Prüfung des gespeicherten Etiketts. Die Integritätsprüfung vergleicht außerdem Anzahlen und
// Mittelwerte von events.jsonl/days.jsonl mit summary.json (Abweichung = manipulierter oder beschädigter Ordner).
//
// Gesperrter Zeitraum (§3.5): Ergebnisse ab 2026-09-01 werden nur ausgeliefert, wenn die Kette fehlerfrei ist, das
// Setup laut Kette geöffnet ist und der Ordner den Zusatz `_geoeffnet` trägt; sonst werden `locked`, Ereignisse und
// Tage dieses Zeitraums entfernt (und ihr Vorhandensein als Fehler gemeldet).
//
// Der Rechenkern wird erst beim ersten Aufruf geladen (Review H3: die API lädt ihn sonst nicht).
import type {
  LabChainInfo,
  LabDayJson,
  LabDetailResponse,
  LabEventJson,
  LabIntegrity,
  LabKeyFigures,
  LabNeighbour,
  LabOverviewResponse,
  LabPeriods,
  LabProblem,
  LabSetupRow,
  LabSummaryJson,
  LabTrialRef,
  LabTrialRow,
  LabVerdictAt,
} from '@orderflow/core/lab-api';
import { LAB_API_SCHEMA, LAB_HASH_RE, LAB_TRIAL_DIR_RE } from '@orderflow/core/lab-api';
import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getSymbol } from '@orderflow/core';
import type { ApiConfig } from '../config.ts';

import type * as LabModule from '@orderflow/core/lab';
import type { Setup, TrialLine } from '@orderflow/core/lab';

type LabCore = typeof LabModule;
type ChainState = ReturnType<LabCore['chainState']>;

let coreP: Promise<LabCore> | null = null;
/** Rechenkern bei Bedarf laden (nicht beim Start der API). */
export const labCore = (): Promise<LabCore> => (coreP ??= import('@orderflow/core/lab'));

const SRC_DIR = dirname(fileURLToPath(import.meta.url));
/** Wurzel dieses Checkouts (apps/api/src/lab → 4 Ebenen) */
const CHECKOUT_ROOT = resolve(SRC_DIR, '..', '..', '..', '..');

export interface LabPaths {
  dir: string;
  results: string;
  trials: string;
  head: string;
}

let mainRepoCache: string | null | undefined;
/** Hauptrepo über das gemeinsame git-Verzeichnis (wie apps/research/src/paths.ts); null ohne git. */
function mainRepoRoot(): string | null {
  if (mainRepoCache !== undefined) return mainRepoCache;
  try {
    const common = execFileSync(
      'git',
      ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      { cwd: SRC_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000 },
    ).trim();
    mainRepoCache = basename(common) === '.git' ? dirname(common) : null;
  } catch {
    mainRepoCache = null;
  }
  return mainRepoCache;
}

/**
 * Pfade des Labors: OF_LAB_DIR, sonst wie die Kommandozeile (OF_RESEARCH_DIR, sonst <Hauptrepo>/data/research,
 * ohne git dieser Checkout); Kopf OF_LAB_HEAD, sonst setups/TRIALS-HEAD dieses Checkouts. null = aus.
 */
export function labPaths(cfg: ApiConfig['lab'], env = process.env): LabPaths | null {
  if (cfg.off) return null;
  const dir = resolve(
    cfg.dir ??
      env.OF_RESEARCH_DIR?.trim() ??
      join(mainRepoRoot() ?? CHECKOUT_ROOT, 'data', 'research'),
  );
  return {
    dir,
    results: join(dir, 'results'),
    trials: join(dir, 'trials.jsonl'),
    head: resolve(cfg.head ?? join(CHECKOUT_ROOT, 'setups', 'TRIALS-HEAD')),
  };
}

// ---------------------------------------------------------------------------------------------------------
// Dateien lesen (mit kleinem Cache: unverändert, solange Größe und mtime gleich sind)

interface CacheEntry {
  mtimeMs: number;
  size: number;
  value: unknown;
}
const CACHE_MAX = 256;
const fileCache = new Map<string, CacheEntry>();

/** Datei lesen und parsen; null, wenn sie fehlt. Wirft bei Lesefehlern (außer ENOENT) und Parse-Fehlern. */
function readParsed<T>(path: string, parse: (text: string) => T): T | null {
  let st;
  try {
    st = statSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  if (!st.isFile()) throw new Error('keine Datei');
  const hit = fileCache.get(path);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.value as T;
  const value = parse(readFileSync(path, 'utf8'));
  fileCache.delete(path);
  fileCache.set(path, { mtimeMs: st.mtimeMs, size: st.size, value });
  if (fileCache.size > CACHE_MAX) fileCache.delete(fileCache.keys().next().value!);
  return value;
}

const parseJsonl = <T>(text: string): T[] =>
  text
    .split('\n')
    .filter((l) => l.trim())
    .map((l, i) => {
      try {
        return JSON.parse(l) as T;
      } catch {
        throw new Error(`Zeile ${i + 1} ist kein JSON`);
      }
    });

/** Nur für Tests: Cache leeren. */
export function clearLabCache(): void {
  fileCache.clear();
}

const isDir = (p: string): boolean => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

// ---------------------------------------------------------------------------------------------------------
// Kette und Kopf

interface ChainRead {
  lines: TrialLine[];
  st: ChainState;
  ok: boolean;
  present: boolean;
  info: LabChainInfo;
  problems: LabProblem[];
}

const err = (code: string, message: string): LabProblem => ({ level: 'error', code, message });
const warn = (code: string, message: string): LabProblem => ({ level: 'warn', code, message });
const info = (code: string, message: string): LabProblem => ({ level: 'info', code, message });

const integrityOf = (problems: LabProblem[]): LabIntegrity => ({
  ok: !problems.some((p) => p.level === 'error'),
  problems,
});

async function readChain(p: LabPaths): Promise<ChainRead> {
  const L = await labCore();
  const problems: LabProblem[] = [];
  let lines: TrialLine[] = [];
  let ok = true;
  let present = true;
  try {
    const x = readParsed(p.trials, (t) => parseJsonl<TrialLine>(t));
    if (x === null) {
      present = false;
      ok = false;
      problems.push(
        err(
          'chain_missing',
          'Versuchszähler (trials.jsonl) fehlt – kein Ergebnis ist einem gezählten Versuch zuzuordnen.',
        ),
      );
    } else {
      lines = x;
      L.verifyChain(lines);
    }
  } catch (e) {
    ok = false;
    problems.push(
      err(
        'chain_broken',
        `Versuchszähler beschädigt oder verändert: ${(e as Error).message}. Zählerstand und Öffnungen sind nicht verlässlich.`,
      ),
    );
  }
  let head: LabChainInfo['head'] = null;
  try {
    const h = readParsed(p.head, (t) => JSON.parse(t) as Record<string, unknown>);
    if (h === null)
      problems.push(
        warn(
          'head_missing',
          'Kettenkopf (setups/TRIALS-HEAD) nicht gefunden – die Kette ist nicht gegen den committeten Stand geprüft.',
        ),
      );
    else if (
      h.format !== 'ofb-lab-trials-head' ||
      !Number.isSafeInteger(h.lines) ||
      !Number.isSafeInteger(h.n) ||
      !Number.isSafeInteger(h.unlocks) ||
      !(h.head === null || (typeof h.head === 'string' && LAB_HASH_RE.test(h.head)))
    ) {
      ok = false;
      problems.push(err('head_invalid', 'Kettenkopf (setups/TRIALS-HEAD) ist kein gültiger Kopf.'));
    } else {
      head = {
        lines: h.lines as number,
        n: h.n as number,
        unlocks: h.unlocks as number,
        head: h.head as string | null,
      };
      if (present && ok) {
        try {
          L.checkAgainstHead(lines, { format: 'ofb-lab-trials-head', ...head });
          if (lines.length > head.lines)
            problems.push(
              warn(
                'head_behind',
                `Die Kette hat ${lines.length - head.lines} Zeile(n) mehr als der committete Kopf (${head.lines}) – Kopf noch nicht committet?`,
              ),
            );
        } catch (e) {
          ok = false;
          problems.push(
            err('head_mismatch', `Kette passt nicht zum Kopf im Repo: ${(e as Error).message}`),
          );
        }
      }
    }
  } catch (e) {
    ok = false;
    problems.push(err('head_invalid', `Kettenkopf nicht lesbar: ${(e as Error).message}`));
  }
  const st = L.chainState(ok ? lines : []);
  // bei beschädigter Kette trotzdem zählen, was lesbar ist (nur Anzeige), aber nie öffnen
  const shown = ok ? st : safeState(L, lines);
  return {
    lines,
    st: ok ? st : shown,
    ok,
    present,
    problems,
    info: {
      lines: lines.length,
      n: shown.trials.length,
      unlocksUsed: shown.unlocks.length,
      unlockBudget: L.UNLOCK_BUDGET,
      last: lines.at(-1)?.hash ?? null,
      head,
      z: L.chanceZ(shown.trials.length),
    },
  };
}

/** Zählerstand einer beschädigten Kette (nur zur Anzeige; Öffnungen werden nie übernommen). */
function safeState(L: LabCore, lines: TrialLine[]): ChainState {
  try {
    const st = L.chainState(lines.filter((l) => l && typeof l.setupHash === 'string'));
    return { ...st, unlocks: [] };
  } catch {
    return L.chainState([]);
  }
}

// ---------------------------------------------------------------------------------------------------------
// Ergebnisordner

interface Folder {
  hash: string;
  dir: string;
  rev: string;
  fp: string;
  opened: boolean;
  path: string;
}

interface FolderData {
  summary: LabSummaryJson | null;
  events: LabEventJson[] | null;
  days: LabDayJson[] | null;
  report: string | null;
  problems: LabProblem[];
}

/** Alle Ergebnisordner; unbekannte Einträge (falsche Namen, Symlinks) werden gemeldet und übergangen. */
function listFolders(p: LabPaths): { folders: Folder[]; problems: LabProblem[] } {
  const folders: Folder[] = [];
  const problems: LabProblem[] = [];
  let hashes: string[];
  try {
    hashes = readdirSync(p.results);
  } catch {
    return { folders, problems };
  }
  for (const h of hashes.sort()) {
    if (h.startsWith('.')) continue;
    const hp = join(p.results, h);
    if (!LAB_HASH_RE.test(h) || !lstatSync(hp).isDirectory()) {
      problems.push(info('unknown_entry', `results/${h}: kein Setup-Hash-Ordner – übergangen.`));
      continue;
    }
    for (const d of readdirSync(hp).sort()) {
      if (d.startsWith('.')) continue;
      const m = LAB_TRIAL_DIR_RE.exec(d);
      const dp = join(hp, d);
      if (!m || !lstatSync(dp).isDirectory()) {
        problems.push(
          info(
            'unknown_entry',
            `results/${h.slice(0, 12)}…/${d}: kein Versuchsordner – übergangen.`,
          ),
        );
        continue;
      }
      folders.push({ hash: h, dir: d, rev: m[1]!, fp: m[2]!, opened: !!m[3], path: dp });
    }
  }
  return { folders, problems };
}

function readFolder(f: Folder): FolderData {
  const problems: LabProblem[] = [];
  const get = <T>(name: string, parse: (t: string) => T): T | null => {
    try {
      const v = readParsed(join(f.path, name), parse);
      if (v === null) problems.push(err('files_missing', `${name} fehlt im Ergebnisordner.`));
      return v;
    } catch (e) {
      problems.push(err('file_invalid', `${name} nicht lesbar: ${(e as Error).message}`));
      return null;
    }
  };
  const summary = get('summary.json', (t) => JSON.parse(t) as LabSummaryJson);
  const events = get('events.jsonl', (t) => parseJsonl<LabEventJson>(t));
  const days = get('days.jsonl', (t) => parseJsonl<LabDayJson>(t));
  const report = get('report.txt', (t) => t);
  if (summary && (summary.format !== 'ofb-lab-summary' || !summary.development)) {
    problems.push(err('summary_invalid', 'summary.json hat nicht die Form eines Kurzergebnisses.'));
    return { summary: null, events, days, report, problems };
  }
  return { summary, events, days, report, problems };
}

/** Schlüssel des Versuchs in der Kette (genau oder ältere Zeile derselben Revision ohne Fingerabdruck). */
function chainKeyOf(L: LabCore, st: ChainState, f: Folder): string | null {
  const exact = L.trialKey(f.hash, f.rev, f.fp);
  if (st.trials.includes(exact)) return exact;
  const legacy = L.trialKey(f.hash, f.rev, L.LEGACY_FP);
  return st.trials.includes(legacy) ? legacy : null;
}

const close = (a: number | null, b: number | null): boolean =>
  a === null || b === null
    ? a === b
    : Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));

const meanOf = (xs: number[]): number | null =>
  xs.length ? xs.reduce((a, x) => a + x, 0) / xs.length : null;

interface Checked {
  f: Folder;
  data: FolderData;
  key: string | null;
  k: number | null;
  /** gesperrter Zeitraum darf gezeigt werden */
  lockedAllowed: boolean;
  integrity: LabIntegrity;
  /** validiertes Setup (für Beschreibung und Nachbarn); null, wenn nicht prüfbar */
  setup: Setup | null;
}

/**
 * Prüft einen Ordner gegen sich selbst und gegen die Kette: Namen ↔ summary.json ↔ Setup-Hash ↔ Ketteneintrag,
 * Öffnung ↔ Kette, Anzahlen/Mittelwerte der Dateien ↔ summary.json, gespeichertes Etikett ↔ Etikettenregeln.
 */
async function checkFolder(chain: ChainRead, f: Folder, data = readFolder(f)): Promise<Checked> {
  const L = await labCore();
  const problems = [...data.problems];
  const s = data.summary;
  const key = chain.present ? chainKeyOf(L, chain.st, f) : null;
  const k = key ? L.trialNo(chain.st, key) : null;
  const unlockedInChain = chain.ok && L.isUnlocked(chain.st, f.hash);
  const lockedAllowed = unlockedInChain && f.opened;
  let setup: Checked['setup'] = null;
  if (chain.present && !key)
    problems.push(
      err(
        'not_in_chain',
        `Kein Versuch ${f.rev} / ${f.fp} dieses Setups im Versuchszähler – nicht gezählt, Herkunft unklar.`,
      ),
    );
  if (f.opened && !unlockedInChain)
    problems.push(
      err(
        'unlock_mismatch',
        'Ordner mit Zusatz _geoeffnet, aber laut Kette ist der gesperrte Zeitraum für dieses Setup nicht geöffnet – gesperrte Ergebnisse werden nicht gezeigt.',
      ),
    );
  if (s) {
    if (s.setupHash !== f.hash)
      problems.push(
        err('hash_mismatch', 'summary.json gehört zu einem anderen Setup-Hash als der Ordner.'),
      );
    try {
      setup = L.validateSetup(s.setup);
      if (L.setupHash(setup) !== f.hash)
        problems.push(
          err(
            'setup_hash',
            'Die Setup-Beschreibung in summary.json ergibt nicht den Hash des Ordners.',
          ),
        );
    } catch (e) {
      problems.push(
        warn(
          'setup_unverifiable',
          `Setup in summary.json mit dem heutigen Kern nicht prüfbar (${(e as Error).message.slice(0, 160)}).`,
        ),
      );
    }
    if (s.coreRevision !== f.rev || s.data?.fingerprint !== f.fp)
      problems.push(
        err(
          'trial_mismatch',
          'Kern-Revision/Daten-Fingerabdruck in summary.json passen nicht zum Ordnernamen.',
        ),
      );
    if (k !== null && s.trial?.k !== k)
      problems.push(
        err(
          'k_mismatch',
          `summary.json nennt Versuch ${s.trial?.k ?? '–'}, die Kette Versuch ${k}.`,
        ),
      );
    if (s.trial?.offRepo)
      problems.push(
        err(
          'off_repo',
          'Ergebnis eines Testpfads („nicht gezählt") im gemeinsamen Ergebnisordner.',
        ),
      );
    if (s.locked && !lockedAllowed)
      problems.push(
        err(
          'locked_without_unlock',
          'summary.json enthält den gesperrten Zeitraum ohne Öffnung laut Kette – entfernt.',
        ),
      );
    // gespeichertes Etikett folgt aus den gespeicherten Zahlen bei atN (wie der Wächter der Kommandozeile)
    const sv = s.verdict;
    if (sv && typeof sv.atN === 'number') {
      const { atN, ...was } = sv;
      const now = L.verdictOf(
        { development: s.development, locked: s.locked } as unknown as Parameters<
          LabCore['verdictOf']
        >[0],
        { k: null, n: atN, unlocksUsed: 0, unlockNo: null },
      );
      if (L.canonicalJson(JSON.parse(JSON.stringify(now))) !== L.canonicalJson(was))
        problems.push(
          err(
            'verdict_mismatch',
            `Das gespeicherte Etikett folgt nicht aus den gespeicherten Zahlen (Stand N = ${atN}).`,
          ),
        );
    }
  }
  const ev = data.events;
  const dy = data.days;
  if (ev) {
    const forbidden = ev.filter(
      (e) => e.period !== 'development' && !(lockedAllowed && e.period === 'locked'),
    ).length;
    const beyond = ev.filter((e) => e.day >= L.FORWARD_FROM).length;
    if (forbidden)
      problems.push(
        err(
          'locked_events',
          `${forbidden} Ereignis(se) außerhalb der Entwicklung ohne Öffnung laut Kette – entfernt.`,
        ),
      );
    if (beyond)
      problems.push(
        err('forward_events', `${beyond} Ereignis(se) im Vorwärts-Zeitraum – entfernt.`),
      );
  }
  if (dy && dy.some((d) => d.period !== 'development' && !(lockedAllowed && d.period === 'locked')))
    problems.push(
      err('locked_days', 'Tagesreihe enthält gesperrte Tage ohne Öffnung laut Kette – entfernt.'),
    );
  if (s && ev && dy) {
    const dev = s.development;
    const de = ev.filter((e) => e.period === 'development');
    const dd = dy.filter((d) => d.period === 'development');
    const nb: string[] = [];
    if (de.length !== dev.events) nb.push(`Ereignisse ${de.length} ≠ ${dev.events}`);
    const daysWith = new Set(de.map((e) => e.day)).size;
    if (daysWith !== dev.eventDays) nb.push(`Ereignistage ${daysWith} ≠ ${dev.eventDays}`);
    if (dd.length !== dev.days) nb.push(`Tage der Tagesreihe ${dd.length} ≠ ${dev.days}`);
    const nDays = dd.reduce((a, d) => a + d.n, 0);
    if (nDays !== dev.events) nb.push(`Summe n der Tagesreihe ${nDays} ≠ ${dev.events}`);
    for (const x of ['target', 'invalidated', 'acceptance', 'time'] as const) {
      const c = de.filter((e) => e.exit === x).length;
      if (c !== (dev.exits?.[x] ?? 0)) nb.push(`Ausgang ${x} ${c} ≠ ${dev.exits?.[x]}`);
    }
    if (!close(meanOf(de.map((e) => e.rGross ?? NaN)), dev.meanGross))
      nb.push('mittleres R vor Kosten');
    if (!close(meanOf(de.map((e) => e.rNet ?? NaN)), dev.meanNet))
      nb.push('mittleres R nach Kosten');
    if (
      !close(
        de.reduce((a, e) => a + (e.rNet ?? NaN), 0),
        dev.sumNet,
      )
    )
      nb.push('Summe R nach Kosten');
    const sumDays = dd.reduce((a, d) => a + d.sumNet, 0);
    if (Math.abs(sumDays - dev.sumNet) > 1e-6 * Math.max(1, Math.abs(dev.sumNet)))
      nb.push('Summe R der Tagesreihe');
    if (nb.length)
      problems.push(
        err(
          'files_disagree',
          `events.jsonl/days.jsonl passen nicht zu summary.json (${nb.join('; ')}) – Ordner verändert oder beschädigt.`,
        ),
      );
  }
  return { f, data, key, k, lockedAllowed, integrity: integrityOf(problems), setup };
}

const figuresOf = (s: LabSummaryJson | null): LabKeyFigures | null =>
  s
    ? {
        events: s.development.events,
        eventDays: s.development.eventDays,
        meanGross: s.development.meanGross,
        meanNet: s.development.meanNet,
        gross: s.development.boot.gross,
        net: s.development.boot.net,
        meanD: s.development.placebo.meanD,
        d: s.development.boot.d,
        seD: s.development.boot.seD,
      }
    : null;

const refOf = (f: Folder): LabTrialRef => ({
  setupHash: f.hash,
  dir: f.dir,
  coreRevision: f.rev,
  fingerprint: f.fp,
  opened: f.opened,
});

async function verdictNow(chain: ChainRead, c: Checked): Promise<LabVerdictAt | null> {
  const s = c.data.summary;
  if (!s) return null;
  const L = await labCore();
  const n = chain.info.n;
  const v = L.verdictOf(
    { development: s.development, locked: null } as unknown as Parameters<LabCore['verdictOf']>[0],
    { k: null, n, unlocksUsed: 0, unlockNo: null },
  );
  return { n, z: v.z, threshold: v.threshold, label: v.label };
}

const periodsOf = (L: LabCore): LabPeriods => ({
  devFrom: L.DEV_FROM,
  devTo: L.DEV_TO,
  lockFrom: L.LOCK_FROM,
  lockTo: L.LOCK_TO,
  forwardFrom: L.FORWARD_FROM,
});

// ---------------------------------------------------------------------------------------------------------
// Gesamtstand

interface LabScan {
  L: LabCore;
  p: LabPaths;
  chain: ChainRead;
  folders: Folder[];
  listProblems: LabProblem[];
  /** Ordner je Setup-Hash */
  byHash: Map<string, Folder[]>;
}

async function scan(p: LabPaths): Promise<LabScan | null> {
  const L = await labCore();
  const hasResults = isDir(p.results);
  let hasTrials: boolean;
  try {
    hasTrials = statSync(p.trials).isFile();
  } catch {
    hasTrials = false;
  }
  if (!hasResults && !hasTrials) return null;
  const chain = await readChain(p);
  const { folders, problems } = listFolders(p);
  // nichts gerechnet (leeres Verzeichnis, leerer oder fehlender Zähler): wie „keine Ergebnisse"; ein unlesbarer
  // Zähler bleibt dagegen sichtbar
  if (
    !folders.length &&
    !chain.lines.length &&
    !chain.problems.some((x) => x.code === 'chain_broken')
  )
    return null;
  const byHash = new Map<string, Folder[]>();
  for (const f of folders) {
    const xs = byHash.get(f.hash) ?? [];
    xs.push(f);
    byHash.set(f.hash, xs);
  }
  return { L, p, chain, folders, listProblems: problems, byHash };
}

/** Ordner eines Versuchsschlüssels (Hash|Revision|Fingerabdruck); geöffnet bevorzugt, wenn laut Kette geöffnet. */
function folderOfKey(sc: LabScan, key: string): Folder | null {
  const [hash, rev, fp] = key.split('|') as [string, string, string];
  const xs = (sc.byHash.get(hash) ?? []).filter(
    (f) => f.rev === rev && (fp === sc.L.LEGACY_FP || f.fp === fp),
  );
  if (!xs.length) return null;
  const unlocked = sc.chain.ok && sc.L.isUnlocked(sc.chain.st, hash);
  return xs.find((f) => f.opened === unlocked) ?? xs.find((f) => !f.opened) ?? xs[0]!;
}

/** Jüngster Versuch eines Setups laut Kette (wie `lab compare`). */
function currentKey(sc: LabScan, hash: string): string | null {
  return [...sc.chain.st.trials].reverse().find((k) => k.startsWith(`${hash}|`)) ?? null;
}

function historyOf(sc: LabScan, hash: string): LabSetupRow['history'] {
  return sc.chain.st.trials
    .map((key, i) => ({ key, k: i + 1 }))
    .filter((x) => x.key.startsWith(`${hash}|`))
    .map((x) => ({
      k: x.k,
      dir: folderOfKey(sc, x.key)?.dir ?? null,
      coreRevision: x.key.split('|')[1]!,
    }));
}

async function neighbourOf(
  sc: LabScan,
  role: 'no_filter' | 'no_trigger',
  nb: Setup,
  main: Folder,
): Promise<LabNeighbour> {
  const hash = sc.L.setupHash(nb);
  // derselbe Stand wie das Haupt-Setup: gleiche Kern-Revision, bevorzugt gleiche Daten
  const keys = sc.chain.st.trials.filter((k) => k.startsWith(`${hash}|${main.rev}|`));
  const key = keys.find((k) => k.endsWith(`|${main.fp}`)) ?? keys.at(-1) ?? null;
  let f = key ? folderOfKey(sc, key) : null;
  if (!f) {
    const xs = (sc.byHash.get(hash) ?? []).filter((x) => x.rev === main.rev);
    f = xs.find((x) => x.fp === main.fp) ?? null;
  }
  if (!f)
    return {
      role,
      setupHash: hash,
      id: null,
      ref: null,
      figures: null,
      k: null,
      integrity: integrityOf([
        warn('neighbour_missing', `Kein Ergebnis des Nachbar-Setups unter Kern ${main.rev}.`),
      ]),
    };
  const c = await checkFolder(sc.chain, f);
  return {
    role,
    setupHash: hash,
    id: c.data.summary?.setup.id ?? null,
    ref: refOf(f),
    figures: figuresOf(c.data.summary),
    k: c.k,
    integrity: c.integrity,
  };
}

const NONE_MESSAGE =
  'Keine Laborergebnisse vorhanden (kein Ergebnisverzeichnis und kein Versuchszähler gefunden). Die Ergebnisse entstehen auf dem Mac mit „npm run lab -- run …".';
const OFF_MESSAGE = 'Das Setup-Labor ist auf diesem Server ausgeschaltet (OF_LAB_DIR=off).';

/** GET /api/v1/lab/results */
export async function labOverview(p: LabPaths | null): Promise<LabOverviewResponse> {
  const L = await labCore();
  const base = {
    schema: LAB_API_SCHEMA,
    coreRevision: L.LAB_CORE_REVISION,
    periods: periodsOf(L),
  };
  const empty = (status: 'none' | 'off'): LabOverviewResponse => ({
    ...base,
    status,
    message: status === 'off' ? OFF_MESSAGE : NONE_MESSAGE,
    chain: null,
    integrity: { ok: true, problems: [] },
    setups: [],
    trials: [],
    orphans: [],
  });
  if (!p) return empty('off');
  const sc = await scan(p);
  if (!sc) return empty('none');
  const { chain } = sc;
  const checked = new Map<Folder, Checked>();
  const check = async (f: Folder) => {
    let c = checked.get(f);
    if (!c) checked.set(f, (c = await checkFolder(chain, f)));
    return c;
  };
  // Versuche laut Kette
  const trials: LabTrialRow[] = [];
  for (const [i, key] of chain.st.trials.entries()) {
    const line = chain.st.firstLine.get(key)!;
    const f = folderOfKey(sc, key);
    const c = f ? await check(f) : null;
    trials.push({
      k: i + 1,
      seq: line.seq,
      at: line.at,
      setupHash: line.setupHash,
      role: line.role,
      of: line.of,
      id: line.id,
      version: line.version,
      coreRevision: line.coreRevision,
      fingerprint: line.dataFingerprint ?? null,
      dir: f?.dir ?? null,
      figures: figuresOf(c?.data.summary ?? null),
      integrity: c
        ? c.integrity
        : integrityOf([warn('result_missing', 'Zu diesem Versuch liegt kein Ergebnisordner vor.')]),
    });
  }
  // Setups: Hashes, deren erster Lauf die Rolle „setup" hat, in Reihenfolge ihres ersten Versuchs
  const mainHashes: string[] = [];
  for (const key of chain.st.trials) {
    const line = chain.st.firstLine.get(key)!;
    const h = line.setupHash;
    if (mainHashes.includes(h)) continue;
    const first = chain.st.trials.find((k) => k.startsWith(`${h}|`))!;
    if (chain.st.firstLine.get(first)!.role === 'setup') mainHashes.push(h);
  }
  const setups: LabSetupRow[] = [];
  for (const h of mainHashes) {
    const key = currentKey(sc, h)!;
    const line = chain.st.firstLine.get(key)!;
    const f = folderOfKey(sc, key);
    const c = f ? await check(f) : null;
    const s = c?.data.summary ?? null;
    const problems = c ? [...c.integrity.problems] : [];
    if (!f)
      problems.push(warn('result_missing', 'Zum jüngsten Versuch liegt kein Ergebnisordner vor.'));
    const unlockIdx = chain.ok ? chain.st.unlocks.findIndex((u) => u.setupHash === h) : -1;
    if (unlockIdx >= 0 && f && !f.opened)
      problems.push(
        info(
          'opened_not_rerun',
          'Laut Kette geöffnet, aber seit der Öffnung nicht neu gerechnet – gezeigt wird das Ergebnis ohne gesperrten Zeitraum.',
        ),
      );
    const nb = c?.setup ? L.neighbours(c.setup) : null;
    setups.push({
      id: s?.setup.id ?? line.id,
      version: s?.setup.version ?? line.version,
      setupHash: h,
      familyHash: line.familyHash,
      describe: c?.setup ? L.describeSetup(c.setup) : '–',
      ref: f ? refOf(f) : null,
      k: L.trialNo(chain.st, key),
      figures: figuresOf(s),
      verdictNow: c ? await verdictNow(chain, c) : null,
      verdictStored: s?.verdict
        ? {
            atN: typeof s.verdict.atN === 'number' ? s.verdict.atN : null,
            label: s.verdict.label,
            threshold: s.verdict.threshold,
          }
        : null,
      noFilter: nb?.noFilter && f ? await neighbourOf(sc, 'no_filter', nb.noFilter, f) : null,
      noTrigger: nb?.noTrigger && f ? await neighbourOf(sc, 'no_trigger', nb.noTrigger, f) : null,
      unlockNo: unlockIdx >= 0 ? unlockIdx + 1 : null,
      locked:
        c?.lockedAllowed && s?.verdict?.locked
          ? { label: s.verdict.locked.label, events: s.verdict.locked.events }
          : null,
      history: historyOf(sc, h).filter((x) => x.k !== L.trialNo(chain.st, key)),
      integrity: integrityOf(problems),
    });
  }
  // Ordner ohne Ketteneintrag
  const orphans: LabOverviewResponse['orphans'] = [];
  if (chain.present)
    for (const f of sc.folders)
      if (!chainKeyOf(L, chain.st, f)) {
        const c = await check(f);
        orphans.push({ setupHash: f.hash, dir: f.dir, problems: c.integrity.problems });
      }
  return {
    ...base,
    status: 'ok',
    message: null,
    chain: chain.info,
    integrity: integrityOf([...chain.problems, ...sc.listProblems]),
    setups,
    trials,
    orphans,
  };
}

export class LabNotFound extends Error {}

/** GET /api/v1/lab/results/:hash[/:trial] – Parameter sind vorher gegen die Muster geprüft. */
export async function labDetail(
  p: LabPaths | null,
  hash: string,
  trial: string | null,
): Promise<LabDetailResponse> {
  if (!LAB_HASH_RE.test(hash)) throw new LabNotFound('kein Setup-Hash');
  if (trial !== null && !LAB_TRIAL_DIR_RE.test(trial)) throw new LabNotFound('kein Versuchsordner');
  if (!p) throw new LabNotFound(OFF_MESSAGE);
  const sc = await scan(p);
  if (!sc) throw new LabNotFound(NONE_MESSAGE);
  const { L, chain } = sc;
  const cur = currentKey(sc, hash);
  const curFolder = cur ? folderOfKey(sc, cur) : null;
  const f = trial === null ? curFolder : (sc.byHash.get(hash) ?? []).find((x) => x.dir === trial);
  if (!f)
    throw new LabNotFound(`kein Ergebnis für ${hash.slice(0, 12)}${trial ? `/${trial}` : ''}`);
  const c = await checkFolder(chain, f);
  const s = c.data.summary;
  if (!s) {
    throw new LabNotFound(
      `Ergebnis nicht lesbar: ${c.integrity.problems.map((x) => x.message).join(' ')}`,
    );
  }
  const keep = (period: string) =>
    period === 'development' || (c.lockedAllowed && period === 'locked');
  const events = (c.data.events ?? []).filter((e) => keep(e.period) && e.day < L.FORWARD_FROM);
  const days = (c.data.days ?? []).filter((d) => keep(d.period));
  const line = c.key ? chain.st.firstLine.get(c.key) : undefined;
  const unlockIdx = chain.ok ? chain.st.unlocks.findIndex((u) => u.setupHash === hash) : -1;
  const problems = [...c.integrity.problems];
  if (unlockIdx >= 0 && !f.opened)
    problems.push(
      info(
        'opened_not_rerun',
        'Laut Kette geöffnet, aber dieser Ordner enthält den gesperrten Zeitraum nicht.',
      ),
    );
  const nb = c.setup ? L.neighbours(c.setup) : null;
  const priceDecimals: Record<string, number> = {};
  for (const sym of s.setup.symbols)
    try {
      priceDecimals[sym] = getSymbol(sym).priceDecimals;
    } catch {
      /* unbekanntes Symbol: ohne Preisformat */
    }
  return {
    schema: LAB_API_SCHEMA,
    status: 'ok',
    message: null,
    coreRevision: L.LAB_CORE_REVISION,
    periods: periodsOf(L),
    chain: chain.info,
    ref: refOf(f),
    current: curFolder && curFolder !== f ? curFolder.dir : null,
    role: line?.role ?? null,
    of: line?.of ?? null,
    k: c.k,
    describe: c.setup ? L.describeSetup(c.setup) : '–',
    verdictNow: await verdictNow(chain, c),
    lockedShown: c.lockedAllowed && s.locked !== null,
    unlockNo: unlockIdx >= 0 ? unlockIdx + 1 : null,
    summary: {
      ...s,
      locked: c.lockedAllowed ? s.locked : null,
      ...(s.verdict
        ? { verdict: { ...s.verdict, locked: c.lockedAllowed ? s.verdict.locked : null } }
        : {}),
    },
    events,
    days,
    report: c.lockedAllowed || !s.locked ? c.data.report : null,
    noFilter: nb?.noFilter ? await neighbourOf(sc, 'no_filter', nb.noFilter, f) : null,
    noTrigger: nb?.noTrigger ? await neighbourOf(sc, 'no_trigger', nb.noTrigger, f) : null,
    history: historyOf(sc, hash),
    priceDecimals,
    integrity: integrityOf(problems),
    chainIntegrity: integrityOf(chain.problems),
  };
}
