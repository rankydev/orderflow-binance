// Open Interest für die Forschungsbasis (Setup-Labor LAB-2b, Kontextfilter `oi_price`; KONZEPT-DAILY-BIAS §2.2, §6.2):
// die 5-min-OI-Punkte eines Symbols als Datei neben den Tagesdateien, damit das Labor auf dem Mac ohne Datenbank und
// ohne Server arbeitet. Quelle ist allein das öffentliche Binance-Archiv `futures/um/daily/metrics` (dieselben Lese-,
// Prüf- und Zeitbezugsregeln wie `importer oi`: readMetricsDay/assembleDay, SHA-256 gegen .CHECKSUM, Zeitbezug je
// Datei über die Mark-Preis-Klines, 'shifted' um +5 min verschoben, 'unclear' verworfen). Die Tagesdateien und das
// Manifest der Forschungsbasis v2 bleiben unberührt (eigene Datei, eigenes Manifest).
//
// Ablage unter <out>/v<RESEARCH_VERSION>/<SYM>/:
//   oi.jsonl           je 5-min-Punkt eine Zeile, aufsteigend: {"ts":…,"oi":<Lots>,"availableAt":ts+5 min}
//   oi-manifest.json   Bereich, Zeilen, SHA-256 der Datei, je Tag Quelle (Pfad, SHA-256, Zeitbezug), Status, fehlende
//                      Slots; fehlende (404) und verworfene Tage werden aufgeführt, nicht erfunden (Lücken bleiben Lücken)
import { formatDay, getSymbol, OI_SLOT_MS, parseDay } from '@orderflow/core';
import {
  assembleDay,
  downloadFile,
  HttpStatusError,
  markRef,
  readMetricsDay,
  type OiDayRead,
} from '@orderflow/importer';
import { createHash } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { symbolDir } from './writer.ts';

export const OI_FILE = 'oi.jsonl';
export const OI_MANIFEST = 'oi-manifest.json';
/** Verfügbarkeit in der Rückschau (§6.1): ts + 5 min */
export const OI_AVAIL_MS = 5 * 60_000;

export interface OiManifest {
  format: 'ofb-research-oi';
  version: number;
  symbol: string;
  from: string;
  to: string;
  rows: number;
  sha256: string;
  /** fehlende 5-min-Slots insgesamt (Archivlücken, verworfene oder fehlende Tage) */
  missingSlots: number;
  missingDays: string[];
  rejectedDays: string[];
  days: {
    day: string;
    status: string;
    path: string;
    sha256: string | null;
    timeRef: string | null;
    rows: number;
    missing: number;
  }[];
}

/** Kanonischer Text der OI-Datei (rein). */
export function oiText(rows: readonly { ts: number; oi: number }[]): string {
  return rows
    .map((r) => JSON.stringify({ ts: r.ts, oi: r.oi, availableAt: r.ts + OI_AVAIL_MS }) + '\n')
    .join('');
}

/** Lädt (falls nötig) und prüft die Archivtage from … to und schreibt Datei + Manifest. */
export async function prepareOi(o: {
  symbol: string;
  from: string;
  to: string;
  dataDir: string;
  out: string;
  log?: (s: string) => void;
}): Promise<{ manifest: OiManifest; downloaded: number; bytes: number }> {
  const spec = getSymbol(o.symbol);
  const a = parseDay(o.from);
  const b = parseDay(o.to);
  if (b < a) throw new Error('--to liegt vor --from');
  const log = o.log ?? (() => {});
  const get = (d: number) =>
    downloadFile(o.dataDir, markRef(spec, d), log).catch((e: unknown) => {
      if (!(e instanceof HttpStatusError && e.status === 404)) throw e;
      return null;
    });
  // Mark-Klines des Vortags vorab (readMetricsDay nutzt sie nur, wenn sie lokal vorliegen)
  await get(a - 1);
  let prev: OiDayRead | null = await readMetricsDay(o.dataDir, spec, a - 1, log);
  const rows: { ts: number; oi: number }[] = [];
  const days: OiManifest['days'] = [];
  let downloaded = prev.downloaded ? 1 : 0;
  let bytes = prev.bytes;
  for (let d = a; d <= b; d++) {
    await get(d);
    const r = await readMetricsDay(o.dataDir, spec, d, log);
    if (r.downloaded) downloaded++;
    bytes += r.bytes;
    const day = r.status === 'ok' ? assembleDay(d, r, prev) : null;
    prev = r;
    if (day) for (const x of day.rows) rows.push({ ts: x.ts, oi: x.oi });
    days.push({
      day: formatDay(d),
      status: r.status,
      path: r.path,
      sha256: r.sha256,
      timeRef: r.timeRef?.ref ?? null,
      rows: day?.rows.length ?? 0,
      missing: day ? day.missing.length : 86_400_000 / OI_SLOT_MS,
    });
    log(
      `OI ${spec.name} ${formatDay(d)} ${r.status}${day ? ` rows=${day.rows.length} missing=${day.missing.length} ref=${r.timeRef?.ref}` : ` ${r.note ?? ''}`}`,
    );
  }
  for (let i = 1; i < rows.length; i++)
    if (!(rows[i]!.ts > rows[i - 1]!.ts)) throw new Error('OI-Punkte nicht aufsteigend');
  const text = oiText(rows);
  const manifest: OiManifest = {
    format: 'ofb-research-oi',
    version: 1,
    symbol: spec.name,
    from: o.from,
    to: o.to,
    rows: rows.length,
    sha256: createHash('sha256').update(text).digest('hex'),
    missingSlots: days.reduce((s, x) => s + x.missing, 0),
    missingDays: days.filter((x) => x.status === 'missing').map((x) => x.day),
    rejectedDays: days.filter((x) => x.status === 'rejected').map((x) => x.day),
    days,
  };
  const dir = symbolDir(o.out, spec.name);
  mkdirSync(dir, { recursive: true });
  const write = (name: string, content: string) => {
    writeFileSync(join(dir, `${name}.part`), content);
    renameSync(join(dir, `${name}.part`), join(dir, name));
  };
  write(OI_FILE, text);
  write(OI_MANIFEST, JSON.stringify(manifest, null, 2) + '\n');
  return { manifest, downloaded, bytes };
}
