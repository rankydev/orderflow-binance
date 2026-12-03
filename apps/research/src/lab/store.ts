// Forschungsbasis → In-Memory-Daten des Labors (KONZEPT-DAILY-BIAS §5.2, §6.2) – die einzige Stelle, an der
// das Labor Dateien liest. Die Sperre (§3.5) wirkt hier zuerst: ohne Öffnung werden Tage ab 2026-09-01 nicht
// gelesen, Tage ab dem Vorwärts-Zeitraum 2026-12-01 nie (auch Funding nicht).
//
// Geprüft beim Lesen: Format und Version jeder Tagesdatei, SHA-256 des Inhalts gegen das Manifest (die letzte
// Zeile je Tag gilt), Symbol und Tag; Funding: Manifest ohne Lücken (`gaps`, `seriesGaps` leer – sonst klarer
// Abbruch, Review 13 N3), SHA-256 der Datei, nur 8-h-Intervalle, Abdeckung bis zum letzten geladenen Tag.
import { DAY_MS, formatDay, getSymbol, parseDay } from '@orderflow/core';
import {
  DEV_TO,
  FORWARD_FROM,
  LAB_DATA_FROM,
  loadUntil,
  LOCK_TO,
  type FundingPoint,
  type LabData,
  type LabDay,
  type LabSeries,
  type OiPoint,
} from '@orderflow/core/lab';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { RESEARCH_FORMAT, RESEARCH_VERSION, type ResearchDay } from '../day.ts';
import { FUNDING_FILE, FUNDING_MANIFEST, type FundingManifest } from '../funding.ts';
import { OI_FILE, OI_MANIFEST, type OiManifest } from '../oi.ts';
import { dayFile, symbolDir, type ManifestLine } from '../writer.ts';

export class StoreError extends Error {}

export interface LoadResult {
  data: LabData;
  /**
   * Fingerabdruck der Daten des Entwicklungszeitraums: SHA-256 über (Symbol, Tag, Inhalts-SHA-256) aller Tage bis
   * DEV_TO und Funding (Datei-SHA, Zahl der Sätze bis DEV_TO), 16 Zeichen. Teil des Versuchs-Schlüssels; hängt
   * nicht davon ab, ob der gesperrte Zeitraum geöffnet ist.
   */
  fingerprint: string;
  /**
   * Fingerabdruck für ein Setup, das Open Interest benutzt (oi_price): wie `fingerprint`, dazu die OI-Punkte bis DEV_TO
   * (SHA-256 der Zeilen, Zahl); null, wenn OI nicht geladen ist. Setups ohne OI behalten `fingerprint` – Daten, die ein
   * Setup nicht benutzt, ändern sein Ergebnis nicht (LAB-2b).
   */
  fingerprintOi: string | null;
  /** dasselbe über alle geladenen Tage (mit Öffnung inkl. gesperrtem Zeitraum) */
  fingerprintLoaded: string;
  note: string;
  loaded: Record<
    string,
    { days: number; usable: number; from: string; to: string; funding: number; oi: number | null }
  >;
}

export function readManifest(researchDir: string, symbol: string): Map<string, ManifestLine> {
  const path = join(symbolDir(researchDir, symbol), 'manifest.jsonl');
  if (!existsSync(path)) throw new StoreError(`Manifest fehlt: ${path} (zuerst research prepare)`);
  const m = new Map<string, ManifestLine>();
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const x = JSON.parse(line) as ManifestLine;
    m.set(x.day, x); // die letzte Zeile je Tag gilt
  }
  return m;
}

/**
 * Inhalts-SHA-256 der Tagesdateien eines Symbols laut Manifest, die das Labor überhaupt laden kann (bis zum Ende des
 * gesperrten Zeitraums); leer ohne Manifest.
 */
export function manifestShas(researchDir: string, symbol: string): Set<string> {
  try {
    return new Set(
      [...readManifest(researchDir, symbol).values()]
        .filter((m) => m.day <= LOCK_TO)
        .map((m) => m.sha256),
    );
  } catch (e) {
    if (e instanceof StoreError) return new Set();
    throw e;
  }
}

/** Eine Tagesdatei lesen und prüfen (Inhalt gegen den SHA-256 des Manifests). */
export function readDayChecked(researchDir: string, symbol: string, m: ManifestLine): ResearchDay {
  const raw = gunzipSync(readFileSync(dayFile(researchDir, symbol, m.day)));
  const sha = createHash('sha256').update(raw).digest('hex');
  if (sha !== m.sha256)
    throw new StoreError(`${symbol} ${m.day}: Inhalt passt nicht zum Manifest (SHA-256)`);
  const d = JSON.parse(raw.toString('utf8')) as ResearchDay;
  if (d.format !== RESEARCH_FORMAT || d.version !== RESEARCH_VERSION)
    throw new StoreError(
      `${symbol} ${m.day}: Format ${d.format} v${d.version} (erwartet v${RESEARCH_VERSION})`,
    );
  if (d.symbol !== symbol || d.day !== m.day)
    throw new StoreError(`${symbol} ${m.day}: falscher Inhalt`);
  return d;
}

const col = (xs: readonly (number | null)[]): Float64Array =>
  Float64Array.from(xs, (x) => (x === null ? NaN : x));

/**
 * ResearchDay → LabDay: Kerzen aus der Kline (Kauf = Taker-Kauf, Verkauf = Volumen − Taker-Kauf); Hoch/Tief, Kauf/Verkauf
 * und Delta seit Hoch/Tief je Minute aus den aggTrades (bar_1m; seit LAB-2b für delta_reversal, aus denselben
 * Tagesdateien – v2 unverändert).
 */
export function toLabDay(d: ResearchDay): LabDay {
  const v = d.kline.v;
  const tb = d.kline.tb;
  return {
    usable: d.usable,
    tailLossPct: d.quality.tailLossPct,
    o: col(d.kline.o),
    h: col(d.kline.h),
    l: col(d.kline.l),
    c: col(d.kline.c),
    buy: col(tb),
    sell: Float64Array.from(v, (x, i) => (x === null || tb[i] === null ? NaN : x - tb[i]!)),
    dFromHigh: col(d.agg.dFromHigh),
    dFromLow: col(d.agg.dFromLow),
    aggH: col(d.agg.h),
    aggL: col(d.agg.l),
    aggBuy: col(d.agg.buy),
    aggSell: col(d.agg.sell),
    vp: { rowPx: d.units.vpRowPx, px: d.vp.px, buy: d.vp.buy, sell: d.vp.sell },
  };
}

/** Funding der Forschungsbasis lesen und prüfen; nur Sätze mit ts < endMs. */
export function readFunding(
  researchDir: string,
  symbol: string,
  endMs: number,
): { rows: FundingPoint[]; sha256: string } {
  const dir = symbolDir(researchDir, symbol);
  const mp = join(dir, FUNDING_MANIFEST);
  if (!existsSync(mp))
    throw new StoreError(`Funding-Manifest fehlt: ${mp} (zuerst research funding)`);
  const man = JSON.parse(readFileSync(mp, 'utf8')) as FundingManifest;
  if (man.gaps.length || man.seriesGaps.length)
    throw new StoreError(
      `${symbol}: Funding hat Lücken (gaps ${man.gaps.length}, seriesGaps ${man.seriesGaps.length}) – Abbruch; Funding-Kosten wären falsch`,
    );
  if (man.intervals.length !== 1 || man.intervals[0] !== 8)
    throw new StoreError(
      `${symbol}: Funding-Intervalle ${man.intervals.join(',')} (erwartet nur 8 h)`,
    );
  const text = readFileSync(join(dir, FUNDING_FILE), 'utf8');
  const sha = createHash('sha256').update(text).digest('hex');
  if (sha !== man.sha256)
    throw new StoreError(`${symbol}: ${FUNDING_FILE} passt nicht zum Manifest (SHA-256)`);
  const rows: FundingPoint[] = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    const x = JSON.parse(line) as { ts: number; rate: string; availableAt: number };
    if (x.ts >= endMs) break;
    rows.push({ ts: x.ts, rate: Number(x.rate), availableAt: x.availableAt });
  }
  const need = endMs - 8 * 3_600_000;
  if (!rows.length || rows[rows.length - 1]!.ts < need)
    throw new StoreError(
      `${symbol}: Funding reicht nicht bis ${new Date(need).toISOString()} (Datei bis ${man.to})`,
    );
  return { rows, sha256: sha };
}

/**
 * OI der Forschungsbasis lesen und prüfen (Manifest, SHA-256 der Datei, aufsteigend); nur Punkte mit ts < endMs.
 * `devText` = Zeilen mit ts < devEndMs (für den Fingerabdruck).
 */
export function readOi(
  researchDir: string,
  symbol: string,
  endMs: number,
  devEndMs: number,
): { rows: OiPoint[]; devSha: string; devRows: number; manifest: OiManifest } {
  const dir = symbolDir(researchDir, symbol);
  const mp = join(dir, OI_MANIFEST);
  if (!existsSync(mp))
    throw new StoreError(
      `OI-Manifest fehlt: ${mp} (zuerst research oi, für den Kontextfilter oi_price)`,
    );
  const man = JSON.parse(readFileSync(mp, 'utf8')) as OiManifest;
  const text = readFileSync(join(dir, OI_FILE), 'utf8');
  if (createHash('sha256').update(text).digest('hex') !== man.sha256)
    throw new StoreError(`${symbol}: ${OI_FILE} passt nicht zum Manifest (SHA-256)`);
  const rows: OiPoint[] = [];
  const dev = createHash('sha256');
  let devRows = 0;
  let last = -Infinity;
  for (const line of text.split('\n')) {
    if (!line) continue;
    const x = JSON.parse(line) as { ts: number; oi: number; availableAt: number };
    if (!(x.ts > last)) throw new StoreError(`${symbol}: OI nicht aufsteigend`);
    last = x.ts;
    if (x.ts >= endMs) break;
    rows.push({ ts: x.ts, oi: x.oi });
    if (x.ts < devEndMs) {
      dev.update(line + '\n');
      devRows++;
    }
  }
  if (!rows.length || rows[rows.length - 1]!.ts < endMs - DAY_MS)
    throw new StoreError(
      `${symbol}: OI reicht nicht bis ${new Date(endMs - DAY_MS).toISOString()}`,
    );
  return { rows, devSha: dev.digest('hex'), devRows, manifest: man };
}

/**
 * Lädt die Forschungsbasis für die Symbole bis zum Ende der Entwicklung (mit Öffnung: bis zum Ende des
 * gesperrten Zeitraums). Tage ab dem Vorwärts-Zeitraum werden nie gelesen.
 */
export function loadLabData(o: {
  researchDir: string;
  symbols: readonly string[];
  unlocked: boolean;
  /** Open Interest mitladen (nur wenn ein Setup des Laufs oi_price benutzt) */
  oi?: boolean;
}): LoadResult {
  const until = loadUntil(o.unlocked);
  if (until >= FORWARD_FROM)
    throw new StoreError('interner Fehler: Vorwärts-Zeitraum darf nie geladen werden');
  const first = parseDay(LAB_DATA_FROM);
  const last = parseDay(until);
  const fp = createHash('sha256');
  const fpOi = createHash('sha256');
  const fpAll = createHash('sha256');
  const oiParts: string[] = [];
  const devLast = parseDay(DEV_TO);
  const series = new Map<string, LabSeries>();
  const loaded: LoadResult['loaded'] = {};
  for (const sym of [...o.symbols].sort()) {
    const spec = getSymbol(sym);
    const man = readManifest(o.researchDir, sym);
    const days: (LabDay | null)[] = [];
    let n = 0;
    let usable = 0;
    for (let d = first; d <= last; d++) {
      const m = man.get(formatDay(d));
      if (!m) {
        days.push(null);
        continue;
      }
      const rd = readDayChecked(o.researchDir, sym, m);
      if (rd.units.tickRefUnits !== spec.tickRefUnits)
        throw new StoreError(`${sym}: Einheiten passen nicht`);
      days.push(toLabDay(rd));
      if (d <= devLast) {
        fp.update(`${sym} ${m.day} ${m.sha256}\n`);
        fpOi.update(`${sym} ${m.day} ${m.sha256}\n`);
      }
      fpAll.update(`${sym} ${m.day} ${m.sha256}\n`);
      n++;
      if (rd.usable) usable++;
    }
    const f = readFunding(o.researchDir, sym, (last + 1) * DAY_MS);
    const devEnd = (devLast + 1) * DAY_MS;
    const fl = `${sym} funding ${f.sha256} ${f.rows.filter((r) => r.ts < devEnd).length}\n`;
    fp.update(fl);
    fpOi.update(fl);
    fpAll.update(`${sym} funding ${f.sha256} ${f.rows.length}\n`);
    const oi = o.oi ? readOi(o.researchDir, sym, (last + 1) * DAY_MS, devEnd) : null;
    if (oi) {
      oiParts.push(`${sym} oi ${oi.devSha} ${oi.devRows}\n`);
      fpAll.update(`${sym} oi ${oi.rows.length}\n`);
    }
    const rowPx = days.find((x) => x)?.vp.rowPx ?? 100 * spec.tickRefUnits;
    series.set(sym, {
      sym,
      units: { tick: spec.tickRefUnits, rowPx },
      firstDay: first,
      days: days.map((x) => x ?? null),
      funding: f.rows,
      ...(oi ? { oi: oi.rows } : {}),
    });
    loaded[sym] = {
      days: n,
      usable,
      from: LAB_DATA_FROM,
      to: until,
      funding: f.rows.length,
      oi: oi ? oi.rows.length : null,
    };
  }
  return {
    data: { series },
    fingerprint: fp.digest('hex').slice(0, 16),
    fingerprintOi: o.oi ? fpOi.update(oiParts.join('')).digest('hex').slice(0, 16) : null,
    fingerprintLoaded: fpAll.digest('hex').slice(0, 16),
    note: `Forschungsbasis v${RESEARCH_VERSION} ${LAB_DATA_FROM} … ${until} (${Object.entries(
      loaded,
    )
      .map(([s, x]) => `${s} ${x.usable}/${x.days} nutzbar`)
      .join(', ')})`,
    loaded,
  };
}
