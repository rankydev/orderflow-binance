// Ergebnis-Paket des Setup-Labors für den Server (LAB-3b; KONZEPT-DAILY-BIAS §15, RUNBOOK „Laborergebnisse auf den
// Server"). Liest die Forschungsdaten nur – schreibt ausschließlich in das Ausgabeverzeichnis.
//
// Inhalt: trials.jsonl, TRIALS-HEAD und je Versuch laut Kette sein Ergebnisordner (summary.json, events.jsonl,
// days.jsonl, report.txt) – alle Versuche, nicht nur die jüngsten: die Seite zeigt alle Versuche und die Vorgänger
// eines Setups (sonst Warnung „Ordner fehlt"); zusammen ≈ 5 MB. Nichts sonst: keine Forschungsbasis (v2), kein OI,
// kein Funding, keine Rohdaten, keine Ordner ohne Ketteneintrag.
//
// Verweigert wird das Paket, wenn die API-Prüfung (dieselbe wie die Seite, lab/store.ts) einen Fehler oder eine
// Warnung meldet (Kette, Kopf nicht auf Stand, Ordner, Waisen), wenn ein Ordner Daten des gesperrten Zeitraums
// enthält, die laut Kette nicht geöffnet sind, oder wenn eine Datei einen absoluten Pfad dieses Rechners enthält.
// Zum Schluss prüft es das fertige Paket noch einmal mit derselben API-Prüfung.
import type { LabDayJson, LabEventJson, LabSummaryJson } from '@orderflow/core/lab-api';
import { LAB_HASH_RE, LAB_TRIAL_DIR_RE } from '@orderflow/core/lab-api';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, hostname, userInfo } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { labCore, labDetail, labOverview, type LabPaths } from './store.ts';

export const PACK_FORMAT = 'ofb-lab-pack';
export const PACK_FILES = ['summary.json', 'events.jsonl', 'days.jsonl', 'report.txt'] as const;
export const PACK_ID_RE = /^\d{8}T\d{6}Z-[0-9a-f]{12}$/;

export class PackRefused extends Error {
  readonly reasons: string[];
  constructor(reasons: string[]) {
    super(`Paket verweigert:\n  - ${reasons.join('\n  - ')}`);
    this.reasons = reasons;
  }
}

export interface PackFolder {
  setupHash: string;
  dir: string;
  k: number;
  role: string | null;
  id: string;
  coreRevision: string;
  /** enthält den gesperrten Zeitraum (nur laut Kette geöffnet und von der API freigegeben) */
  lockedPart: boolean;
  events: number;
  days: number;
}

export interface PackManifest {
  format: typeof PACK_FORMAT;
  version: 1;
  id: string;
  createdUtc: string;
  /** Kern-Revision des Codes, der gepackt hat */
  coreRevision: string;
  chain: { lines: number; n: number; unlocks: number; last: string | null };
  periods: { devFrom: string; devTo: string; lockFrom: string; lockTo: string };
  /** „none": keine Zeile, kein Kurzergebnis des gesperrten Zeitraums im Paket */
  lockedContent: 'none' | 'opened-only';
  folders: PackFolder[];
  files: number;
  bytes: number;
  contains: string;
}

const day = (d: Date) => d.toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z';

const sha256 = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');

function inside(child: string, parent: string): boolean {
  const r = relative(parent, child);
  return r === '' || (!r.startsWith('..') && !r.startsWith(sep) && r !== '..');
}

/** Zeichenketten dieses Rechners, die nie in einer gepackten Datei stehen dürfen (Pfade, Benutzer, Rechnername). */
function forbiddenStrings(p: LabPaths): string[] {
  const xs = new Set<string>([p.dir, resolve(p.dir), homedir(), hostname()]);
  try {
    xs.add(realpathSync(p.dir));
  } catch {
    /* fehlt */
  }
  try {
    xs.add(userInfo().username);
  } catch {
    /* unbekannt */
  }
  return [...xs].filter((x) => x.length >= 4);
}

/** Typische absolute Pfade (macOS, Linux, Windows) und user@host-Angaben (auch E-Mail-Adressen). */
const PRIVATE_PATTERNS: [RegExp, string][] = [
  [
    /(?:^|[\s"'(=:,[])\/(?:Users|home|Volumes|private|var\/folders|root|mnt|media|srv|opt|tmp)\//,
    'absoluter Pfad',
  ],
  [/(?:^|[\s"'(=:,[])[A-Za-z]:\\/, 'Laufwerkspfad'],
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\b/, 'user@host bzw. E-Mail-Adresse'],
];

/**
 * Befunde zu Rechner-Angaben in einem Text: die Zeichenketten dieses Rechners (als ganzes Wort) und die allgemeinen
 * Muster. Leer = unbedenklich. Exportiert für Tests.
 */
export function privacyProblems(text: string, forbid: readonly string[]): string[] {
  const out: string[] = [];
  for (const x of forbid) {
    const re = new RegExp(
      `(?:^|[^A-Za-z0-9])${x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^A-Za-z0-9])`,
    );
    if (re.test(text)) out.push('Pfad, Benutzer- oder Rechnername dieses Rechners');
  }
  for (const [re, what] of PRIVATE_PATTERNS) if (re.test(text)) out.push(what);
  return [...new Set(out)];
}

export interface PackResult {
  dir: string;
  id: string;
  manifest: PackManifest;
}

/** Baut das Paket unter `out/lab-pack-<id>/`; wirft PackRefused mit allen Gründen. */
export async function buildLabPack(o: {
  paths: LabPaths;
  out: string;
  now?: () => Date;
}): Promise<PackResult> {
  const L = await labCore();
  const p = o.paths;
  const out = resolve(o.out);
  if (inside(out, resolve(p.dir)))
    throw new PackRefused([
      'Ausgabeverzeichnis liegt im Forschungsverzeichnis – dort wird nie geschrieben',
    ]);
  const ov = await labOverview(p);
  if (ov.status !== 'ok' || !ov.chain)
    throw new PackRefused([`keine Laborergebnisse (${ov.status}): ${ov.message ?? ''}`]);
  const reasons: string[] = [];
  const bad = (where: string, ps: { level: string; code: string; message: string }[]) => {
    for (const x of ps)
      if (x.level === 'error' || x.level === 'warn')
        reasons.push(`${where}: ${x.code} – ${x.message}`);
  };
  bad('Kette/Kopf', ov.integrity.problems);
  const c = ov.chain;
  if (!c.head || c.head.lines !== c.lines || c.head.head !== c.last)
    reasons.push('Kettenkopf fehlt oder ist nicht auf Stand der Kette (erst committen)');
  for (const t of ov.trials) {
    bad(`Versuch ${t.k} ${t.id} (${t.dir ?? 'ohne Ordner'})`, t.integrity.problems);
    if (!t.dir) reasons.push(`Versuch ${t.k} ${t.id}: kein Ergebnisordner`);
  }
  for (const s of ov.setups) bad(`Setup ${s.id}`, s.integrity.problems);
  for (const x of ov.orphans)
    reasons.push(`Ordner ohne Ketteneintrag: ${x.setupHash.slice(0, 12)}…/${x.dir}`);
  if (reasons.length) throw new PackRefused(reasons);

  // Inhalt prüfen: gesperrter Zeitraum nur, wo laut Kette geöffnet und von der API freigegeben; keine Pfade
  const forbid = forbiddenStrings(p);
  const folders: PackFolder[] = [];
  for (const t of ov.trials) {
    const dir = t.dir!;
    if (!LAB_HASH_RE.test(t.setupHash) || !LAB_TRIAL_DIR_RE.test(dir))
      throw new PackRefused([`unerwarteter Ordnername ${dir}`]);
    const src = join(p.results, t.setupHash, dir);
    const text = (f: string) => readFileSync(join(src, f), 'utf8');
    const sum = JSON.parse(text('summary.json')) as LabSummaryJson;
    const ev = text('events.jsonl')
      .split('\n')
      .filter((x) => x.trim())
      .map((x) => JSON.parse(x) as LabEventJson);
    const dy = text('days.jsonl')
      .split('\n')
      .filter((x) => x.trim())
      .map((x) => JSON.parse(x) as LabDayJson);
    const lockedRows =
      ev.filter((e) => e.period !== 'development' || e.day > L.DEV_TO).length +
      dy.filter((d) => d.period !== 'development' || d.date > L.DEV_TO).length;
    const lockedPart = lockedRows > 0 || sum.locked !== null || !!sum.verdict?.locked;
    if (lockedPart) {
      if (c.unlocksUsed === 0)
        reasons.push(
          `${t.id} ${dir}: Daten des gesperrten Zeitraums, laut Kette ist nichts geöffnet`,
        );
      else {
        const d = await labDetail(p, t.setupHash, dir);
        if (!d.lockedShown)
          reasons.push(
            `${t.id} ${dir}: Daten des gesperrten Zeitraums ohne Freigabe durch die API (Öffnung laut Kette?)`,
          );
      }
    }
    for (const f of PACK_FILES) {
      const st = lstatSync(join(src, f));
      if (!st.isFile()) reasons.push(`${dir}/${f}: keine gewöhnliche Datei`);
      for (const what of privacyProblems(text(f), forbid))
        reasons.push(`${t.id} ${dir}/${f}: enthält ${what}`);
    }
    folders.push({
      setupHash: t.setupHash,
      dir,
      k: t.k,
      role: t.role,
      id: t.id,
      coreRevision: t.coreRevision,
      lockedPart,
      events: ev.length,
      days: dy.length,
    });
  }
  for (const f of [p.trials, p.head]) {
    for (const what of privacyProblems(readFileSync(f, 'utf8'), forbid))
      reasons.push(`${f.split(sep).pop()}: enthält ${what}`);
  }
  if (reasons.length) throw new PackRefused(reasons);

  // schreiben: erst <name>.part, dann umbenennen
  const id = `${day((o.now ?? (() => new Date()))())}-${(c.last ?? '0'.repeat(12)).slice(0, 12)}`;
  const name = `lab-pack-${id}`;
  const final = join(out, name);
  if (existsSync(final)) throw new PackRefused([`Paket ${name} gibt es schon`]);
  const part = `${final}.part`;
  rmSync(part, { recursive: true, force: true });
  mkdirSync(join(part, 'results'), { recursive: true });
  copyFileSync(p.trials, join(part, 'trials.jsonl'));
  copyFileSync(p.head, join(part, 'TRIALS-HEAD'));
  for (const f of folders) {
    const d = join(part, 'results', f.setupHash, f.dir);
    mkdirSync(d, { recursive: true });
    for (const x of PACK_FILES) copyFileSync(join(p.results, f.setupHash, f.dir, x), join(d, x));
  }
  const rel = [
    'trials.jsonl',
    'TRIALS-HEAD',
    ...folders.flatMap((f) => PACK_FILES.map((x) => `results/${f.setupHash}/${f.dir}/${x}`)),
  ];
  const bytes = rel.reduce((a, r) => a + lstatSync(join(part, r)).size, 0);
  const manifest: PackManifest = {
    format: PACK_FORMAT,
    version: 1,
    id,
    createdUtc: (o.now ?? (() => new Date()))().toISOString(),
    coreRevision: L.LAB_CORE_REVISION,
    chain: { lines: c.lines, n: c.n, unlocks: c.unlocksUsed, last: c.last },
    periods: { devFrom: L.DEV_FROM, devTo: L.DEV_TO, lockFrom: L.LOCK_FROM, lockTo: L.LOCK_TO },
    lockedContent: folders.some((f) => f.lockedPart) ? 'opened-only' : 'none',
    folders,
    files: rel.length,
    bytes,
    contains:
      'trials.jsonl, TRIALS-HEAD und je Versuch laut Kette summary.json, events.jsonl, days.jsonl, report.txt – keine Forschungsbasis, kein OI, kein Funding, keine Rohdaten',
  };
  writeFileSync(join(part, 'MANIFEST.json'), JSON.stringify(manifest, null, 2) + '\n');
  // SHA256SUMS im Format von `sha256sum -c` (wie deploy/lib.sh sha256_manifest)
  const all = ['MANIFEST.json', ...rel].sort();
  writeFileSync(
    join(part, 'SHA256SUMS'),
    all.map((r) => `${sha256(join(part, r))}  ./${r}\n`).join(''),
  );
  // Gegenprobe mit derselben API-Prüfung auf dem Paket selbst
  const check = await labOverview({
    dir: part,
    results: join(part, 'results'),
    trials: join(part, 'trials.jsonl'),
    head: join(part, 'TRIALS-HEAD'),
  });
  const after: string[] = [];
  if (check.status !== 'ok') after.push(`Paket: status ${check.status}`);
  bad('Paket', check.integrity.problems);
  for (const t of check.trials)
    if (!t.integrity.ok || !t.dir) after.push(`Paket: Versuch ${t.k} nicht stimmig`);
  if (check.chain?.n !== c.n) after.push(`Paket: N ${check.chain?.n} ≠ ${c.n}`);
  if (
    JSON.stringify(check.setups.map((s) => s.figures)) !==
    JSON.stringify(ov.setups.map((s) => s.figures))
  )
    after.push('Paket: Kennzahlen weichen vom Original ab');
  if (after.length || reasons.length) {
    rmSync(part, { recursive: true, force: true });
    throw new PackRefused([...reasons, ...after]);
  }
  renameSync(part, final);
  return { dir: final, id, manifest };
}
