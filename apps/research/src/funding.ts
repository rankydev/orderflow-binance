// Funding für die Forschungsbasis (Setup-Labor, Review 11 S4; KONZEPT-DAILY-BIAS §6.2): die Sätze
// eines Symbols als Datei neben den Tagesdateien, damit das Labor auf dem Mac ohne Datenbank arbeitet.
// Quelle ist allein das Monatsarchiv (dieselben Lese- und Prüfregeln wie `importer funding`): das
// Labor rechnet nie Tage ab dem Vorwärts-Zeitraum (2026-12-01, §3.5), REST ist dafür nicht nötig.
//
// Ablage unter <out>/v<RESEARCH_VERSION>/<SYM>/:
//   funding.jsonl           je Abrechnung eine Zeile, aufsteigend:
//                           {"ts":…,"calcTime":…,"rate":"0.0001","intervalH":8,"availableAt":…}
//                           (availableAt = ts + 5 min, Point-in-time-Regel §6.1)
//   funding-manifest.json   Bereich, Zeilen, SHA-256 der Datei, Quellen je Monat, Lücken
// Geschrieben wird nur, wenn jeder Monat des Bereichs gelesen und geprüft ist (keine Teildatei).
import { FUNDING_AVAIL_DELAY_MS, fundingGaps, getSymbol, type FundingRow } from '@orderflow/core';
import { readFundingMonth, type FundingMonthRead } from '@orderflow/importer';
import { createHash } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RESEARCH_VERSION } from './day.ts';
import { symbolDir } from './writer.ts';

export const FUNDING_FILE = 'funding.jsonl';
export const FUNDING_MANIFEST = 'funding-manifest.json';

/** Kanonischer Text der Funding-Datei (rein). */
export function fundingText(rows: readonly FundingRow[]): string {
  return rows
    .map(
      (r) =>
        JSON.stringify({
          ts: r.ts,
          calcTime: r.calcTime,
          rate: r.rate,
          intervalH: r.intervalH,
          availableAt: r.ts + FUNDING_AVAIL_DELAY_MS,
        }) + '\n',
    )
    .join('');
}

export interface FundingManifest {
  format: 'ofb-research-funding';
  version: number;
  symbol: string;
  from: string;
  to: string;
  rows: number;
  sha256: string;
  intervals: number[];
  /** Lücken je Monat (inkl. Monatsränder) */
  gaps: string[];
  /** Abstände ≠ Intervall über die ganze Reihe (auch über Monatsgrenzen) */
  seriesGaps: string[];
  months: { month: string; path: string; sha256: string; rows: number; missing: number }[];
}

const monthList = (from: string, to: string): string[] => {
  const idx = (m: string) => {
    const x = /^(\d{4})-(\d{2})$/.exec(m);
    if (!x || +x[2]! < 1 || +x[2]! > 12) throw new Error(`Monat ungültig: ${m}`);
    return +x[1]! * 12 + +x[2]! - 1;
  };
  const out: string[] = [];
  for (let i = idx(from); i <= idx(to); i++)
    out.push(`${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`);
  if (!out.length) throw new Error('--to liegt vor --from');
  return out;
};

export interface FundingPrepareResult {
  written: boolean;
  manifest: FundingManifest | null;
  bad: FundingMonthRead[];
}

/** Liest die Monate, prüft sie und schreibt Datei + Manifest (nur wenn alle Monate ok sind). */
export async function prepareFunding(o: {
  symbol: string;
  from: string;
  to: string;
  dataDir: string;
  out: string;
  log?: (s: string) => void;
}): Promise<FundingPrepareResult> {
  const spec = getSymbol(o.symbol);
  const reads: FundingMonthRead[] = [];
  for (const m of monthList(o.from, o.to))
    reads.push(await readFundingMonth(o.dataDir, spec, m, o.log));
  const bad = reads.filter((r) => r.status !== 'ok' || !r.parse);
  if (bad.length) return { written: false, manifest: null, bad };
  const rows = reads.flatMap((r) => r.parse!.rows);
  // Lücken je Monat (inkl. Monatsränder, monthGaps) und über die ganze Reihe (Kontrolle)
  const gaps = reads.flatMap((r) => r.gaps.map((g) => `${r.month}: ${g}`));
  const seriesGaps = fundingGaps(rows).map(
    (g) => `${new Date(g.after).toISOString()} → ${new Date(g.before).toISOString()}`,
  );
  const text = fundingText(rows);
  const sha256 = createHash('sha256').update(text).digest('hex');
  const manifest: FundingManifest = {
    format: 'ofb-research-funding',
    version: RESEARCH_VERSION,
    symbol: spec.name,
    from: o.from,
    to: o.to,
    rows: rows.length,
    sha256,
    intervals: [...new Set(rows.map((r) => r.intervalH!))].sort((a, b) => a - b),
    gaps,
    seriesGaps,
    months: reads.map((r) => ({
      month: r.month,
      path: r.path,
      sha256: r.sha256!,
      rows: r.parse!.rows.length,
      missing: r.missing,
    })),
  };
  const dir = symbolDir(o.out, spec.name);
  mkdirSync(dir, { recursive: true });
  const write = (name: string, content: string) => {
    writeFileSync(join(dir, `${name}.part`), content);
    renameSync(join(dir, `${name}.part`), join(dir, name));
  };
  write(FUNDING_FILE, text);
  write(FUNDING_MANIFEST, JSON.stringify(manifest, null, 2) + '\n');
  return { written: true, manifest, bad: [] };
}
