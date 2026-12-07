// aggTrades für die Refill-Nachrechnung aus den Binance-Vision-Tagesdateien (Quelle der Wahrheit, ohne die Lücken
// des Live-Stroms). Je Tag: zuerst das Rohdatenarchiv (OF_DATA_DIR, im Container nur lesend), sonst eine Kopie im
// Arbeitsverzeichnis, sonst – wenn erlaubt – Download dorthin mit .CHECKSUM (wie der Importer). Jede benutzte Datei
// wird vor dem Lesen gegen ihre .CHECKSUM geprüft (SHA256), beim Lesen CRC32/Größe des ZIP-Eintrags.
// Gestreamt mit konstantem Speicher; Lesen endet, sobald T ≥ to.
import {
  detectHeader,
  formatDay,
  parseAggTradeRange,
  type AggTrade,
  type SymbolSpec,
} from '@orderflow/core';
import type { TradeIn } from '@orderflow/core/refill';
import {
  absPath,
  downloadFile,
  HttpStatusError,
  isPresent,
  streamSingleEntry,
  textBlocks,
  verifyFile,
  type FileRef,
} from '@orderflow/importer';

const DAY = 86_400_000;

export interface TradeFileInfo {
  day: string;
  path: string | null;
  source: 'archive' | 'work' | 'download' | 'missing';
  sha256?: string;
  note?: string;
}

export interface TradeSourceStats {
  files: TradeFileInfo[];
  rows: number;
  used: number;
  firstT: number | null;
  lastT: number | null;
  /** Zeitbereiche ohne Datei (Tag fehlt im Archiv bzw. noch nicht veröffentlicht) */
  missing: { from: number; to: number; day: string }[];
}

export function newTradeStats(): TradeSourceStats {
  return { files: [], rows: 0, used: 0, firstT: null, lastT: null, missing: [] };
}

export interface TradeSourceOptions {
  dataDir: string;
  workDir: string;
  download: boolean;
  log?: (s: string) => void;
}

/** Datei für einen Tag finden bzw. laden (oder null). */
export async function resolveTradeFile(
  spec: SymbolSpec,
  day: string,
  opt: TradeSourceOptions,
): Promise<TradeFileInfo> {
  const ref: FileRef = { kind: 'aggTrades', origin: 'daily', symbol: spec.name, period: day };
  const a = absPath(opt.dataDir, ref);
  if (isPresent(a))
    return { day, path: a, source: 'archive', sha256: (await verifyFile(a)).sha256 };
  const w = absPath(opt.workDir, ref);
  if (isPresent(w)) return { day, path: w, source: 'work', sha256: (await verifyFile(w)).sha256 };
  if (!opt.download)
    return { day, path: null, source: 'missing', note: 'nicht vorhanden, Download aus' };
  try {
    const r = await downloadFile(opt.workDir, ref, opt.log);
    return { day, path: r.path, source: 'download', sha256: r.sha256 };
  } catch (e) {
    if (e instanceof HttpStatusError && e.status === 404)
      return {
        day,
        path: null,
        source: 'missing',
        note: 'Archiv 404 (noch nicht veröffentlicht?)',
      };
    throw e;
  }
}

/** Trades mit from ≤ T < to, aufsteigend nach aggId (Dateireihenfolge). */
export async function* tradeEvents(
  spec: SymbolSpec,
  from: number,
  to: number,
  opt: TradeSourceOptions,
  stats: TradeSourceStats,
): AsyncGenerator<TradeIn, void, void> {
  const t: AggTrade = { a: 0, px: 0, q: 0, f: 0, l: 0, T: 0, m: false };
  for (let d = Math.floor(from / DAY) * DAY; d < to; d += DAY) {
    const day = formatDay(d / DAY);
    const f = await resolveTradeFile(spec, day, opt);
    stats.files.push(f);
    if (!f.path) {
      stats.missing.push({ from: Math.max(from, d), to: Math.min(to, d + DAY), day });
      continue;
    }
    let first = true;
    let done = false;
    for await (const { text, lineEnd } of textBlocks(streamSingleEntry(f.path))) {
      let p = 0;
      while (p < lineEnd) {
        const nl = text.indexOf('\n', p);
        let e = nl;
        if (e > p && text.charCodeAt(e - 1) === 13) e--;
        if (first) {
          first = false;
          let s = p;
          if (text.charCodeAt(s) === 0xef) s += 3;
          if (detectHeader(text.slice(s, e), 'aggTrades')) {
            p = nl + 1;
            continue;
          }
          p = s;
        }
        if (e > p) {
          parseAggTradeRange(text, p, e, spec, t);
          stats.rows++;
          if (t.T >= to) {
            done = true;
            break;
          }
          if (t.T >= from) {
            stats.used++;
            stats.firstT ??= t.T;
            stats.lastT = t.T;
            yield { a: t.a, px: t.px, q: t.q, T: t.T, m: t.m };
          }
        }
        p = nl + 1;
      }
      if (done) break;
    }
  }
}
