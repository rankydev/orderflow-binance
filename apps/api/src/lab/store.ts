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
  LabPeriodJson,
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
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, statSync, type Stats } from 'node:fs';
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
      (env.OF_RESEARCH_DIR?.trim() || null) ??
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
// Dateien lesen (mit kleinem Cache: unverändert, solange der Stempel fileStamp gleich ist)

interface CacheEntry {
  stamp: string;
  value: unknown;
}

/**
 * Stempel einer Datei (Nachreview LAB-3, M-neu): Gerät, Inode, Größe, mtime, ctime, Rechte – derselbe Stempel für den
 * Datei-Cache (readParsed) und den Antwort-Cache (labStamp), damit beide nie auseinanderlaufen. Erkannt wird damit
 * jedes gewöhnliche Schreiben, Ersetzen (neue Inode), Umbenennen, Kopieren und ein Verzeichniswechsel (z. B. Symlink
 * `current` auf eine andere Kopie: andere Inode/Gerät). ctime setzt der Kern bei jeder Änderung und lässt sich ohne
 * Eingriff in Systemzeit oder Dateisystem nicht zurücksetzen.
 */
export const fileStamp = (st: Stats): string =>
  `${st.dev}|${st.ino}|${st.size}|${st.mtimeMs}|${st.ctimeMs}|${st.mode}`;
const CACHE_MAX = 256;
const fileCache = new Map<string, CacheEntry>();

/** Lesefehler mit Text ohne Pfad (Antworten nennen nie absolute Pfade, Review M4). */
export class LabReadError extends Error {}

/** Fehlertext ohne Pfad: Fehlercode des Systems, eigene Lesefehler oder „kein gültiges JSON". */
export function safeMessage(e: unknown): string {
  if (e instanceof LabReadError) return e.message;
  const code = (e as NodeJS.ErrnoException | null)?.code;
  if (typeof code === 'string' && /^E[A-Z]+$/.test(code)) return `Systemfehler ${code}`;
  if (e instanceof SyntaxError) return 'kein gültiges JSON';
  return 'nicht lesbar';
}

/**
 * Datei lesen und parsen; null, wenn sie fehlt. Symbolische Verweise werden nie verfolgt (Review M3, lstat) und
 * wie andere Nicht-Dateien als Fehler gemeldet. Wirft bei Lesefehlern (außer ENOENT) und Parse-Fehlern.
 */
function readParsed<T>(path: string, parse: (text: string) => T): T | null {
  let st;
  try {
    st = lstatSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  if (st.isSymbolicLink()) throw new LabReadError('symbolischer Verweis – nicht gelesen');
  if (!st.isFile()) throw new LabReadError('keine Datei');
  const hit = fileCache.get(path);
  const stamp = fileStamp(st);
  if (hit && hit.stamp === stamp) return hit.value as T;
  const value = parse(readFileSync(path, 'utf8'));
  fileCache.delete(path);
  fileCache.set(path, { stamp, value });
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
        throw new LabReadError(`Zeile ${i + 1} ist kein JSON`);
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

/**
 * Stand aller beteiligten Dateien (Review M5): lstat von Zähler, Kopf, Ergebnisverzeichnis, jedem Setup- und
 * Versuchsordner und den vier Dateien je Versuchsordner (Größe, mtime, ctime, Inode, Rechte). Ändert sich irgendetwas
 * – neue Auswertung, umbenannter Ordner, geänderte Rechte –, ändert sich der Stand. Kostet ≈ 100 lstat-Aufrufe, liest
 * keinen Inhalt; dient als Schlüssel des Antwort-Caches der Route.
 */
export function labStamp(p: LabPaths | null): string {
  if (!p) return 'off';
  const h = createHash('sha256');
  const add = (path: string) => {
    try {
      const st = lstatSync(path);
      h.update(`${path}|${fileStamp(st)}\n`);
    } catch (e) {
      h.update(`${path}|${(e as NodeJS.ErrnoException).code ?? 'x'}\n`);
    }
  };
  const list = (dir: string): string[] => {
    try {
      return readdirSync(dir).sort();
    } catch {
      return [];
    }
  };
  add(p.trials);
  add(p.head);
  add(p.results);
  for (const x of list(p.results)) {
    const hp = join(p.results, x);
    add(hp);
    for (const d of list(hp)) {
      const dp = join(hp, d);
      add(dp);
      for (const f of ['summary.json', 'events.jsonl', 'days.jsonl', 'report.txt'])
        add(join(dp, f));
    }
  }
  return h.digest('base64url');
}

// ---------------------------------------------------------------------------------------------------------
// Kette und Kopf

interface ChainRead {
  lines: TrialLine[];
  st: ChainState;
  ok: boolean;
  present: boolean;
  /** Kopf vorhanden, gültig und auf Stand der Kette (gleiche Zeilenzahl, gleicher letzter Hash) */
  headCurrent: boolean;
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
        `Versuchszähler beschädigt oder verändert: ${e instanceof L.ChainError ? e.message : safeMessage(e)}. Zählerstand und Öffnungen sind nicht verlässlich.`,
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
    problems.push(err('head_invalid', `Kettenkopf nicht lesbar: ${safeMessage(e)}`));
  }
  const st = L.chainState(ok ? lines : []);
  // bei beschädigter Kette trotzdem zählen, was lesbar ist (nur Anzeige), aber nie öffnen
  const shown = ok ? st : safeState(L, lines);
  return {
    lines,
    st: ok ? st : shown,
    ok,
    present,
    headCurrent:
      ok &&
      head !== null &&
      head.lines === lines.length &&
      head.head === (lines.at(-1)?.hash ?? null),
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
  const lst = (x: string) => {
    try {
      return lstatSync(x);
    } catch {
      return null;
    }
  };
  for (const h of hashes.sort()) {
    if (h.startsWith('.')) continue;
    const hp = join(p.results, h);
    if (!LAB_HASH_RE.test(h) || !lst(hp)?.isDirectory()) {
      problems.push(info('unknown_entry', `results/${h}: kein Setup-Hash-Ordner – übergangen.`));
      continue;
    }
    let dirs: string[];
    try {
      dirs = readdirSync(hp);
    } catch (e) {
      problems.push(
        warn(
          'unknown_entry',
          `results/${h.slice(0, 12)}…: nicht lesbar (${safeMessage(e)}) – übergangen.`,
        ),
      );
      continue;
    }
    for (const d of dirs.sort()) {
      if (d.startsWith('.')) continue;
      const m = LAB_TRIAL_DIR_RE.exec(d);
      const dp = join(hp, d);
      if (!m || !lst(dp)?.isDirectory()) {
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
      problems.push(err('file_invalid', `${name} nicht lesbar: ${safeMessage(e)}`));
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
  /**
   * gesperrter Zeitraum darf gezeigt werden: Kette fehlerfrei und Kopf auf Stand der Kette, Ordner hat einen
   * Ketteneintrag und ist der jüngste Versuch dieses Setups, Öffnung laut Kette für diesen Hash, Ordner `_geoeffnet`,
   * summary.locked vorhanden und mit der Öffnungsnummer der Kette – und der Ordner ohne jeden Integritätsfehler
   */
  lockedAllowed: boolean;
  /** Ereignis bzw. Tag wird ausgeliefert (Zeitraum laut Feld UND laut Datum, Sperre s. o.) */
  keepEvent: (e: LabEventJson) => boolean;
  keepDay: (d: LabDayJson) => boolean;
  integrity: LabIntegrity;
  /** validiertes Setup (für Beschreibung und Nachbarn); null, wenn nicht prüfbar */
  setup: Setup | null;
}

/** Abgleich einer Zeitraum-Auswertung mit ihren Ereignissen und Tagen; Befunde als Text. */
function agree(
  per: LabPeriodJson,
  ev: LabEventJson[],
  dy: LabDayJson[],
  from: string,
  to: string,
): string[] {
  const nb: string[] = [];
  if (per.from !== from || per.to !== to)
    nb.push(`Zeitraum ${per.from} … ${per.to} ≠ ${from} … ${to}`);
  if (ev.length !== per.events) nb.push(`Ereignisse ${ev.length} ≠ ${per.events}`);
  const daysWith = new Set(ev.map((e) => e.day)).size;
  if (daysWith !== per.eventDays) nb.push(`Ereignistage ${daysWith} ≠ ${per.eventDays}`);
  if (dy.length !== per.days) nb.push(`Tage der Tagesreihe ${dy.length} ≠ ${per.days}`);
  const nDays = dy.reduce((a, d) => a + d.n, 0);
  if (nDays !== per.events) nb.push(`Summe n der Tagesreihe ${nDays} ≠ ${per.events}`);
  for (const x of ['target', 'invalidated', 'acceptance', 'time'] as const) {
    const c = ev.filter((e) => e.exit === x).length;
    if (c !== (per.exits?.[x] ?? 0)) nb.push(`Ausgang ${x} ${c} ≠ ${per.exits?.[x]}`);
  }
  if (!close(meanOf(ev.map((e) => e.rGross ?? NaN)), per.meanGross))
    nb.push('mittleres R vor Kosten');
  if (!close(meanOf(ev.map((e) => e.rNet ?? NaN)), per.meanNet)) nb.push('mittleres R nach Kosten');
  if (
    !close(
      ev.reduce((a, e) => a + (e.rNet ?? NaN), 0),
      per.sumNet,
    )
  )
    nb.push('Summe R nach Kosten');
  const sumDays = dy.reduce((a, d) => a + d.sumNet, 0);
  if (Math.abs(sumDays - per.sumNet) > 1e-6 * Math.max(1, Math.abs(per.sumNet)))
    nb.push('Summe R der Tagesreihe');
  return nb;
}

/** Tag streng als JJJJ-MM-TT und gültiges Kalenderdatum (Nachreview N-neu-2). */
export function isDay(d: unknown): d is string {
  if (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
  const t = Date.parse(`${d}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === d;
}

const minuteOk = (m: unknown, optional: boolean): boolean =>
  m === undefined || m === null
    ? optional
    : Number.isInteger(m) && (m as number) >= 0 && (m as number) <= 1439;

/** Minuten der Sitzung (Berührung, Einstieg, Ausgang) in 0 … 1439 (Nachreview N-neu-1); Ereignisse haben Einstieg und Ausgang. */
const minutesOk = (e: LabEventJson): boolean =>
  minuteOk(e.touchMin, true) && minuteOk(e.entryMin, false) && minuteOk(e.exitMin, false);

/** Jüngster Versuch eines Setups laut Kette (wie `lab compare`). */
const latestKey = (st: ChainState, hash: string): string | null =>
  [...st.trials].reverse().find((k) => k.startsWith(`${hash}|`)) ?? null;

/**
 * Prüft einen Ordner gegen sich selbst und gegen die Kette: Namen ↔ summary.json ↔ Setup-Hash ↔ Ketteneintrag,
 * Öffnung ↔ Kette, Zeitraum jedes Ereignisses/Tages laut Feld und Datum, Anzahlen/Mittelwerte der Dateien ↔
 * summary.json (Entwicklung und – wenn gezeigt – gesperrter Zeitraum), gespeichertes Etikett ↔ Etikettenregeln.
 */
async function checkFolder(chain: ChainRead, f: Folder, data = readFolder(f)): Promise<Checked> {
  const L = await labCore();
  const problems = [...data.problems];
  const s = data.summary;
  const key = chain.present ? chainKeyOf(L, chain.st, f) : null;
  const k = key ? L.trialNo(chain.st, key) : null;
  const unlockIdx = chain.ok ? chain.st.unlocks.findIndex((u) => u.setupHash === f.hash) : -1;
  const unlockedInChain = unlockIdx >= 0;
  // Öffnung je Versuch (KONZEPT §3.5, CLI `unlock`/`run`): die Öffnung gilt dem Setup-Hash; der nächste `lab run`
  // schreibt den Ordner _geoeffnet des dann jüngsten Versuchs. Gezeigt wird der gesperrte Teil daher nur für den
  // jüngsten Versuch laut Kette, nur mit Ketteneintrag und nur, wenn summary.json ihn samt Öffnungsnummer enthält.
  // Strenger als die CLI (Festlegung LAB-3-Review M2): Kopf vorhanden und auf Stand der Kette.
  const base =
    chain.ok &&
    chain.headCurrent &&
    key !== null &&
    key === latestKey(chain.st, f.hash) &&
    unlockedInChain &&
    f.opened &&
    !!s?.locked &&
    s.trial?.unlockNo === unlockIdx + 1;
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
  else if (f.opened && key !== null && key !== latestKey(chain.st, f.hash))
    problems.push(
      err(
        'unlock_mismatch',
        'Ordner mit Zusatz _geoeffnet zu einem älteren Versuch – die Öffnung gilt dem jüngsten Versuch dieses Setups; gesperrte Ergebnisse werden nicht gezeigt.',
      ),
    );
  else if (f.opened && unlockedInChain && s && s.trial?.unlockNo !== unlockIdx + 1)
    problems.push(
      err(
        'unlock_mismatch',
        `summary.json nennt Öffnung ${s.trial?.unlockNo ?? '–'}, die Kette Öffnung ${unlockIdx + 1} – gesperrte Ergebnisse werden nicht gezeigt.`,
      ),
    );
  if (f.opened && unlockedInChain && s && !s.locked)
    problems.push(
      err('unlock_mismatch', 'Ordner _geoeffnet ohne gesperrten Zeitraum in summary.json.'),
    );
  if (f.opened && unlockedInChain && chain.ok && !chain.headCurrent)
    problems.push(
      warn(
        'head_not_current',
        'Öffnung laut Kette, aber der committete Kettenkopf ist nicht auf Stand der Kette (fehlt oder liegt zurück) – der gesperrte Zeitraum wird erst nach dem Commit des Kopfs gezeigt.',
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
    if (s.locked && !base)
      problems.push(
        err(
          'locked_without_unlock',
          'summary.json enthält den gesperrten Zeitraum ohne passende Öffnung laut Kette – entfernt.',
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
  // Zeitraum laut Feld UND laut Datum (Kernkonstanten): Entwicklung DEV_FROM … DEV_TO; gesperrt LOCK_FROM … LOCK_TO
  // nur mit Öffnung; alles andere (auch der Vorwärts-Zeitraum) wird entfernt und als Fehler gemeldet
  const inDev = (d: string) => isDay(d) && d >= L.DEV_FROM && d <= L.DEV_TO;
  const inLock = (d: string) => isDay(d) && d >= L.LOCK_FROM && d <= L.LOCK_TO;
  const devOk = (period: string, d: string) => period === 'development' && inDev(d);
  const lockOk = (period: string, d: string) => period === 'locked' && inLock(d);
  const ev = data.events;
  const dy = data.days;
  const bad = (n: number, what: string) => {
    if (n)
      problems.push(
        err(
          'period_mismatch',
          `${n} ${what}: Zeitraum laut Feld und Datum passen nicht zur Entwicklung bzw. zum gesperrten Zeitraum (oder Vorwärts-Zeitraum) – entfernt.`,
        ),
      );
  };
  if (ev) {
    bad(
      ev.filter((e) => !devOk(e.period, e.day) && !lockOk(e.period, e.day)).length,
      'Ereignis(se)',
    );
    const locked = ev.filter((e) => lockOk(e.period, e.day)).length;
    if (locked && !base)
      problems.push(
        err(
          'locked_events',
          `${locked} Ereignis(se) des gesperrten Zeitraums ohne passende Öffnung laut Kette – entfernt.`,
        ),
      );
  }
  if (ev) {
    const n = ev.filter((e) => !minutesOk(e)).length;
    if (n)
      problems.push(
        err(
          'minute_invalid',
          `${n} Ereignis(se) mit Minute außerhalb 0 … 1439 (Berührung, Einstieg oder Ausgang) – entfernt.`,
        ),
      );
  }
  if (dy) {
    bad(dy.filter((d) => !devOk(d.period, d.date) && !lockOk(d.period, d.date)).length, 'Tag(e)');
    if (dy.some((d) => lockOk(d.period, d.date)) && !base)
      problems.push(
        err(
          'locked_days',
          'Tagesreihe enthält gesperrte Tage ohne passende Öffnung laut Kette – entfernt.',
        ),
      );
  }
  if (s && ev && dy) {
    const nb = agree(
      s.development,
      ev.filter((e) => devOk(e.period, e.day)),
      dy.filter((d) => devOk(d.period, d.date)),
      L.DEV_FROM,
      L.DEV_TO,
    );
    if (nb.length)
      problems.push(
        err(
          'files_disagree',
          `events.jsonl/days.jsonl passen nicht zu summary.json (${nb.join('; ')}) – Ordner verändert oder beschädigt.`,
        ),
      );
    if (base && s.locked) {
      const nl = agree(
        s.locked,
        ev.filter((e) => lockOk(e.period, e.day)),
        dy.filter((d) => lockOk(d.period, d.date)),
        L.LOCK_FROM,
        L.LOCK_TO,
      );
      if (nl.length)
        problems.push(
          err(
            'files_disagree_locked',
            `Gesperrter Zeitraum: events.jsonl/days.jsonl passen nicht zu summary.json (${nl.join('; ')}) – nicht gezeigt.`,
          ),
        );
    }
  }
  const integrity = integrityOf(problems);
  // ein Ordner mit Integritätsfehler liefert nie Sperr-Daten
  const lockedAllowed = base && integrity.ok;
  return {
    f,
    data,
    key,
    k,
    lockedAllowed,
    keepEvent: (e) =>
      minutesOk(e) && (devOk(e.period, e.day) || (lockedAllowed && lockOk(e.period, e.day))),
    keepDay: (d) => devOk(d.period, d.date) || (lockedAllowed && lockOk(d.period, d.date)),
    integrity,
    setup,
  };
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

/** Nur bekannte Felder einer Zeitraum-Auswertung (Nachreview N1-Rest); Unterobjekte mit festen Feldern ebenso. */
function periodFields(x: LabPeriodJson): LabPeriodJson {
  const b = x.boot;
  const pl = x.placebo;
  return {
    period: x.period,
    from: x.from,
    to: x.to,
    days: x.days,
    sessions: x.sessions,
    funnel: x.funnel,
    placeboFunnel: x.placeboFunnel,
    events: x.events,
    eventDays: x.eventDays,
    meanGross: x.meanGross,
    meanNet: x.meanNet,
    meanNetStress: x.meanNetStress,
    medianNet: x.medianNet,
    sumNet: x.sumNet,
    exits: x.exits,
    hitRate: x.hitRate,
    meanCostR: x.meanCostR,
    breakEvenHitRate: x.breakEvenHitRate,
    ambiguous: x.ambiguous,
    placebo: {
      events: pl.events,
      meanNet: pl.meanNet,
      daysWithD: pl.daysWithD,
      daysSkipped: pl.daysSkipped,
      ...(pl.symDaysSkipped !== undefined ? { symDaysSkipped: pl.symDaysSkipped } : {}),
      noPool: pl.noPool,
      meanD: pl.meanD,
      overlapZones: pl.overlapZones,
    },
    boot: {
      blockLen: b.blockLen,
      draws: b.draws,
      gross: b.gross,
      net: b.net,
      netStress: b.netStress,
      d: b.d,
      seD: b.seD,
      emptyDraws: b.emptyDraws,
      emptyDrawsD: b.emptyDrawsD,
    },
    split: x.split,
    measure: x.measure,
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
  const events = (c.data.events ?? []).filter(c.keepEvent);
  const days = (c.data.days ?? []).filter(c.keepDay);
  // report.txt ist Freitext und nicht prüfbar (Review N2): nur mit gezeigtem gesperrtem Zeitraum, oder wenn der Ordner
  // keinen gesperrten Teil haben kann – kein _geoeffnet, kein summary.locked, keine gesperrten/falsch datierten Zeilen
  // (die CLI schreibt den gesperrten Teil nur nach einer Öffnung und dann in den Ordner _geoeffnet)
  const lockedTrace = c.integrity.problems.some((x) =>
    ['locked_events', 'locked_days', 'locked_without_unlock', 'period_mismatch'].includes(x.code),
  );
  const report = c.lockedAllowed || (!f.opened && !s.locked && !lockedTrace) ? c.data.report : null;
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
    // nur bekannte Felder (Review N1): ein künftiges Zusatzfeld mit gesperrten Werten gelangt so nicht ungeprüft hinaus
    summary: {
      format: s.format,
      version: s.version,
      coreRevision: s.coreRevision,
      setup: s.setup,
      setupHash: s.setupHash,
      familyHash: s.familyHash,
      seed: s.seed,
      costs: s.costs,
      data: s.data,
      trial: s.trial,
      ...(s.verdict
        ? {
            verdict: {
              z: s.verdict.z,
              threshold: s.verdict.threshold,
              label: s.verdict.label,
              locked: c.lockedAllowed ? s.verdict.locked : null,
              ...(s.verdict.atN !== undefined ? { atN: s.verdict.atN } : {}),
            },
          }
        : {}),
      development: periodFields(s.development),
      locked: c.lockedAllowed && s.locked ? periodFields(s.locked) : null,
    },
    events,
    days,
    report,
    noFilter: nb?.noFilter ? await neighbourOf(sc, 'no_filter', nb.noFilter, f) : null,
    noTrigger: nb?.noTrigger ? await neighbourOf(sc, 'no_trigger', nb.noTrigger, f) : null,
    history: historyOf(sc, hash),
    priceDecimals,
    integrity: integrityOf(problems),
    chainIntegrity: integrityOf(chain.problems),
  };
}
