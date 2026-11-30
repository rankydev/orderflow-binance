// Archivimport Open Interest (Etappe B2a, KONZEPT §13.12): futures/um/daily/metrics → oi_5m/oi_day.
//
// Je Tag: Datei + .CHECKSUM laden (bestehender Download-Weg, SHA256 geprüft), ZIP lesen (genau ein
// Eintrag mit erwartetem Namen, CRC32, höchstens 4 MB), parseMetricsCsv. 404 = Lücke im Archiv
// (status missing), Formatfehler = Datei verworfen (status rejected); beides bricht nicht ab.
//
// Zeitbezug: das Archiv mischt zwei Konventionen (classifyTimeRef in packages/core/src/oi/metrics.ts).
// Je Datei wird sie aus den Mark-Preis-Klines desselben Tages (markPriceKlines/1m, gleicher
// Download-Weg) bestimmt: 'at' bleibt, 'shifted' wird um +5 min verschoben (ts = Stand-Zeitpunkt wie
// bei REST), 'unclear' bzw. fehlende Mark-Klines → Datei verworfen. Eine verschobene Datei D liefert
// den Slot D+1 00:00; er wird beim Tag D+1 übernommen (assembleDay mit der Vortagsdatei).
//
// Schreiben (nur mit --db, als of_admin): je Tag EINE Transaktion mit Transaktions-Advisory-Lock
// (gegen einen parallelen oi-Import) und lock_timeout 5 s:
//   - Archivzeilen (src 1) des Tags werden ersetzt: neue Slots eingefügt, abweichende aktualisiert,
//     Slots, die nicht mehr geliefert werden, gelöscht; gleiche bleiben unangetastet (idempotent).
//   - REST-Zeilen (src 2) werden nur ersetzt, wenn die Werte abweichen: oi/oi_val verschieden →
//     rest_diff (gezählt, ausgegeben), nur die Verhältnisse fehlen → rest_filled. Danach src 1.
//   - oi_day: Manifest/Lückenprotokoll des Tags.
// Der Trade-/Book-Recorder ist unberührt: normale Tabellen, kleine Transaktionen, keine Sperre auf
// fremden Tabellen.
import {
  canonDecimal,
  classifyTimeRef,
  resolveConflicts,
  DAY_MS,
  formatDay,
  MetricsError,
  OI_SLOT_MS,
  parseMetricsCsv,
  slotRanges,
  type DbConfig,
  type MetricsParse,
  type OiRow,
  type SymbolSpec,
  type TimeRefResult,
} from '@orderflow/core';
import { connect, type Sql } from '@orderflow/db';
import { downloadFile, HttpStatusError } from './download.ts';
import { absPath, isPresent, relPath, type FileRef } from './files.ts';
import { readSingleEntry, streamSingleEntry, ZipError } from './zip.ts';

/** Transaktions-Advisory-Lock des oi-Imports (eigener Schlüssel, unabhängig vom Trade-Importer). */
export const OI_IMPORT_LOCK_KEY = 7_042_029;
/** Obergrenze des entpackten CSV (echte Dateien ≈ 36 kB bzw. ≈ 120 kB) – Schutz vor unerwarteten Daten. */
export const METRICS_MAX_BYTES = 4 * 1024 * 1024;

export type OiDayStatus = 'ok' | 'missing' | 'rejected';

export interface OiDayRead {
  day: number;
  path: string;
  status: OiDayStatus;
  sha256: string | null;
  bytes: number;
  downloaded: boolean;
  parse: MetricsParse | null;
  timeRef: TimeRefResult | null;
  /** Zeilen der Datei mit Stand-Zeitpunkt (bei 'shifted' +5 min; kann den Folgetag 00:00 enthalten) */
  rows: OiRow[];
  note: string | null;
}

export interface OiDbResult {
  inserted: number;
  updated: number;
  deleted: number;
  unchanged: number;
  restDiff: number;
  restFilled: number;
  restKept: number;
  /** 00:00-Archivzeilen, die mangels brauchbarer Vortagsdatei unverändert blieben */
  keptSlots: number;
  /** Beispiele abweichender REST-Zeilen (höchstens 5 je Tag) */
  restDiffSamples: { ts: string; rest: string; archive: string }[];
}

export interface OiDayRows {
  rows: OiRow[];
  missing: number[];
  /** aus der Vortagsdatei übernommen (Slot 00:00 einer verschobenen Datei) */
  carried: number;
  /** Slot in beiden Dateien mit verschiedenen Werten (die Datei des Tages gilt) */
  carryConflict: number;
  /**
   * Slots, über die dieser Lauf nichts aussagen kann (00:00, wenn die Datei des Tages ihn nicht liefert
   * und die Vortagsdatei fehlt bzw. nicht ok ist): eine schon gespeicherte Archivzeile bleibt.
   */
  keep: number[];
}

export function metricsRef(spec: SymbolSpec, day: number): FileRef {
  return { kind: 'metrics', origin: 'daily', symbol: spec.name, period: formatDay(day) };
}

export function markRef(spec: SymbolSpec, day: number): FileRef {
  return { kind: 'markPriceKlines', origin: 'daily', symbol: spec.name, period: formatDay(day) };
}

/** ZIP mit genau einem Eintrag des erwarteten Namens → Text (UTF-8, höchstens METRICS_MAX_BYTES). */
async function zipText(path: string, want: string): Promise<{ text: string; bytes: number }> {
  const entry = await readSingleEntry(path);
  if (entry.name !== want) throw new ZipError(`Eintrag ${JSON.stringify(entry.name)} ≠ ${want}`);
  if (entry.uncompressedSize > METRICS_MAX_BYTES)
    throw new ZipError(`Eintrag zu groß (${entry.uncompressedSize} Bytes)`);
  const parts: Buffer[] = [];
  for await (const c of streamSingleEntry(path, entry)) parts.push(c);
  try {
    return {
      text: new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)),
      bytes: entry.compressedSize,
    };
  } catch {
    throw new MetricsError(`${want}: kein gültiges UTF-8`);
  }
}

/** Mark-Preis-Klines (1m) → Schlusskurs je Öffnungszeit (ms). Nur für den Zeitbezug, nicht gespeichert. */
export function parseMarkCloses(text: string, day: number): Map<number, number> {
  const out = new Map<number, number>();
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!.replace(/\r$/, '');
    if (l === '' || (i === 0 && l.startsWith('open_time,'))) continue;
    const f = l.split(',');
    const t = Number(f[0]);
    const c = Number(f[4]);
    if (
      !/^\d+$/.test(f[0] ?? '') ||
      t % 60_000 !== 0 ||
      t < day * DAY_MS ||
      t >= (day + 1) * DAY_MS
    )
      throw new MetricsError(`markPriceKlines Zeile ${i + 1}: open_time ${JSON.stringify(f[0])}`);
    if (!/^\d+(\.\d+)?$/.test(f[4] ?? '') || !(c > 0))
      throw new MetricsError(`markPriceKlines Zeile ${i + 1}: close ${JSON.stringify(f[4])}`);
    out.set(t, c);
  }
  return out;
}

/** Lädt (falls nötig), prüft und liest die metrics-Datei eines Tages. Netzfehler (≠ 404) werfen. */
export async function readMetricsDay(
  dataDir: string,
  spec: SymbolSpec,
  day: number,
  log: (s: string) => void = () => {},
): Promise<OiDayRead> {
  const ref = metricsRef(spec, day);
  const base: OiDayRead = {
    day,
    path: relPath(ref),
    status: 'missing',
    sha256: null,
    bytes: 0,
    downloaded: false,
    parse: null,
    timeRef: null,
    rows: [],
    note: null,
  };
  const get = async (r: FileRef) => {
    try {
      return await downloadFile(dataDir, r, log);
    } catch (e) {
      if (e instanceof HttpStatusError && e.status === 404) return null;
      throw e;
    }
  };
  const dl = await get(ref);
  if (!dl) return { ...base, note: 'HTTP 404 (nicht im Archiv)' };
  const out: OiDayRead = { ...base, sha256: dl.sha256, downloaded: !dl.skipped };
  const d = formatDay(day);
  try {
    const m = await zipText(absPath(dataDir, ref), `${spec.name}-metrics-${d}.csv`);
    out.bytes = m.bytes;
    out.parse = parseMetricsCsv(m.text, spec, day);
    const mref = markRef(spec, day);
    const mdl = await get(mref);
    if (!mdl) throw new MetricsError(`Zeitbezug nicht prüfbar: ${relPath(mref)} fehlt (404)`);
    const closes = parseMarkCloses(
      (await zipText(absPath(dataDir, mref), `${spec.name}-1m-${d}.csv`)).text,
      day,
    );
    // Vortags-Klines, falls lokal vorhanden (runOi lädt sie vorab; hier nie parallel nachladen):
    // Minute 23:59 prüft die Zeile 00:00 einer 'at'-Datei mit
    const pref = markRef(spec, day - 1);
    if (isPresent(absPath(dataDir, pref)) && (await get(pref))) {
      const pc = parseMarkCloses(
        (await zipText(absPath(dataDir, pref), `${spec.name}-1m-${formatDay(day - 1)}.csv`)).text,
        day - 1,
      );
      for (const [t, v] of pc) if (t >= day * DAY_MS - 60_000) closes.set(t, v);
    }
    const mark = (t: number) => closes.get(t);
    out.timeRef = classifyTimeRef(out.parse.rows, spec, mark);
    const tr = out.timeRef;
    if (tr.ref === 'unclear')
      throw new MetricsError(
        `Zeitbezug unklar oder Datei gemischt (nur bei ts: ${tr.atOnly}, nur bei ts+5 min: ${tr.shiftedOnly}, beide: ${tr.both}, keine: ${tr.neither} von ${tr.n})`,
      );
    const resolved = resolveConflicts(out.parse, tr.ref, spec, mark);
    const shift = tr.ref === 'shifted' ? OI_SLOT_MS : 0;
    out.rows = resolved.map((r) => ({ ...r, ts: r.ts + shift }));
    return { ...out, status: 'ok' };
  } catch (e) {
    if (e instanceof MetricsError || e instanceof ZipError)
      return { ...out, status: 'rejected', rows: [], note: e.message.slice(0, 500) };
    throw e;
  }
}

/**
 * Zeilen eines UTC-Tages aus der Datei des Tages und – für den Slot 00:00 einer verschobenen
 * Vortagsdatei – der Vortagsdatei. Die Datei des Tages hat Vorrang.
 */
export function assembleDay(day: number, cur: OiDayRead, prev: OiDayRead | null): OiDayRows {
  const from = day * DAY_MS;
  const to = from + DAY_MS;
  const by = new Map<number, OiRow>();
  for (const r of cur.rows) if (r.ts >= from && r.ts < to) by.set(r.ts, r);
  let carried = 0;
  let carryConflict = 0;
  if (prev?.status === 'ok')
    for (const r of prev.rows) {
      if (r.ts < from || r.ts >= to) continue;
      const x = by.get(r.ts);
      if (!x) {
        by.set(r.ts, r);
        carried++;
      } else if (x.oi !== r.oi || x.oiVal !== r.oiVal) carryConflict++;
    }
  const rows = [...by.values()].sort((a, b) => a.ts - b.ts);
  const missing: number[] = [];
  for (let t = from; t < to; t += OI_SLOT_MS) if (!by.has(t)) missing.push(t);
  const keep = prev?.status === 'ok' || by.has(from) ? [] : [from];
  return { rows, missing, carried, carryConflict, keep };
}

const iso = (t: number) => new Date(t).toISOString();
type Ex = {
  ts: number;
  oi: number;
  oiVal: string;
  topAcc: string | null;
  topPos: string | null;
  acc: string | null;
  taker: string | null;
  src: number;
};
const c = (v: string | null) => (v === null ? null : canonDecimal(v, 'db'));
const sameOi = (a: OiRow, b: Ex) => a.oi === b.oi && a.oiVal === b.oiVal;
const sameRatios = (a: OiRow, b: Ex) =>
  a.topAcc === b.topAcc && a.topPos === b.topPos && a.acc === b.acc && a.taker === b.taker;

/** Schreiber des oi-Imports (Admin-Verbindung). */
export class OiDbWriter {
  private sql: Sql | null = null;
  private readonly cfg: DbConfig;
  private readonly version: string;

  constructor(cfg: DbConfig, importerVersion: string) {
    this.cfg = cfg;
    this.version = importerVersion;
  }

  get db(): Sql {
    if (!this.sql) throw new Error('OiDbWriter nicht geöffnet');
    return this.sql;
  }

  async open(spec: SymbolSpec): Promise<void> {
    this.sql = connect(this.cfg, this.cfg.database, { applicationName: 'orderflow-oi-import' });
    const [t] = await this.db`SELECT to_regclass('oi_5m') IS NOT NULL AS ok`;
    if (!t?.ok) throw new Error('Tabelle oi_5m fehlt – Migration 0020 anwenden');
    const [s] = await this.db`SELECT name, qty_decimals FROM symbol WHERE sym_id = ${spec.symId}`;
    if (!s || s.name !== spec.name || s.qty_decimals !== spec.qtyDecimals)
      throw new Error(
        `Tabelle symbol (sym_id ${spec.symId}) fehlt oder passt nicht zu ${spec.name}: ${JSON.stringify(s ?? null)}`,
      );
  }

  async close(): Promise<void> {
    await this.sql?.end({ timeout: 5 });
    this.sql = null;
  }

  /** Schreibt einen Tag (eine Transaktion). missing/rejected: nur oi_day, oi_5m unberührt. */
  async writeDay(spec: SymbolSpec, r: OiDayRead, day: OiDayRows): Promise<OiDbResult> {
    const res: OiDbResult = {
      inserted: 0,
      updated: 0,
      deleted: 0,
      unchanged: 0,
      restDiff: 0,
      restFilled: 0,
      restKept: 0,
      keptSlots: 0,
      restDiffSamples: [],
    };
    const from = new Date(r.day * DAY_MS);
    const to = new Date((r.day + 1) * DAY_MS);
    const dayStr = formatDay(r.day);
    await this.db.begin(async (tx) => {
      await tx`SET LOCAL lock_timeout = '5s'`;
      await tx`SET LOCAL statement_timeout = '60s'`;
      const [l] = await tx`SELECT pg_try_advisory_xact_lock(${OI_IMPORT_LOCK_KEY}) AS ok`;
      if (!l?.ok) throw new Error('ein anderer oi-Import läuft (Advisory-Lock belegt)');
      if (r.status !== 'ok' || !r.parse) {
        const [prev] =
          await tx`SELECT status FROM oi_day WHERE sym_id = ${spec.symId} AND day = ${dayStr}::date`;
        // ein erfolgreicher Import bleibt das Manifest (oi_5m behält seine Zeilen): ein späteres „fehlt"
        // oder „verworfen" (z. B. Neuerzeugung bei Binance, Mark-Klines vorübergehend 404) wird nur
        // als Notiz vermerkt, Status und Zähler bleiben
        if (prev?.status === 'ok') {
          const msg = `letzter Versuch ${new Date().toISOString()}: ${r.status} – ${r.note ?? ''}`;
          await tx`
            UPDATE oi_day SET note = left(${msg} || coalesce('; ' || note, ''), 1000)
             WHERE sym_id = ${spec.symId} AND day = ${dayStr}::date`;
          return;
        }
        await tx`
          INSERT INTO oi_day (sym_id, day, src, status, path, sha256, checksum_ok, rows, missing_slots, note, importer_version)
          VALUES (${spec.symId}, ${dayStr}::date, 1, ${r.status}, ${r.path}, ${r.sha256}, ${r.sha256 ? true : null},
                  0, 288, ${r.note}, ${this.version})
          ON CONFLICT (sym_id, day) DO UPDATE SET
            src = EXCLUDED.src, status = EXCLUDED.status, path = EXCLUDED.path, sha256 = EXCLUDED.sha256,
            checksum_ok = EXCLUDED.checksum_ok, rows = 0, dup_identical = 0, dup_conflict = 0, invalid_rows = 0,
            missing_slots = 288, time_ref = NULL, first_ts = NULL, last_ts = NULL, rest_diff = 0, rest_filled = 0,
            note = EXCLUDED.note, importer_version = EXCLUDED.importer_version, imported_at = now()`;
        return;
      }
      const p = r.parse;
      const tr = r.timeRef!;
      // gegen den oi-recorder (INSERT … ON CONFLICT DO NOTHING): ohne diese Sperre könnte er zwischen
      // SELECT und INSERT einen Slot des Tages einfügen (unique_violation, Tag zurückgerollt). Er wartet
      // höchstens seinen lock_timeout (5 s) und wiederholt; Leser stört sie nicht.
      await tx`LOCK TABLE oi_5m IN SHARE ROW EXCLUSIVE MODE`;
      const rows = await tx`
        SELECT (extract(epoch FROM ts) * 1000)::bigint AS ts, oi, oi_val::text AS oi_val,
               top_acc_ratio::text AS top_acc, top_pos_ratio::text AS top_pos, acc_ratio::text AS acc,
               taker_ratio::text AS taker, src
          FROM oi_5m WHERE sym_id = ${spec.symId} AND ts >= ${from} AND ts < ${to}
           FOR UPDATE`;
      const ex = new Map<number, Ex>();
      for (const x of rows)
        ex.set(Number(x.ts), {
          ts: Number(x.ts),
          oi: Number(x.oi),
          oiVal: c(x.oi_val as string)!,
          topAcc: c(x.top_acc as string | null),
          topPos: c(x.top_pos as string | null),
          acc: c(x.acc as string | null),
          taker: c(x.taker as string | null),
          src: Number(x.src),
        });
      const ins: OiRow[] = [];
      const upd: OiRow[] = [];
      for (const a of day.rows) {
        const e = ex.get(a.ts);
        ex.delete(a.ts);
        if (!e) {
          ins.push(a);
          continue;
        }
        const eqOi = sameOi(a, e);
        const eqAll = eqOi && sameRatios(a, e);
        if (e.src === 2) {
          if (!eqOi) {
            res.restDiff++;
            if (res.restDiffSamples.length < 5)
              res.restDiffSamples.push({
                ts: iso(a.ts),
                rest: `${e.oi}|${e.oiVal}`,
                archive: `${a.oi}|${a.oiVal}`,
              });
          } else if (!eqAll) res.restFilled++;
          else {
            res.restKept++;
            continue;
          }
          upd.push(a);
        } else if (eqAll) res.unchanged++;
        else upd.push(a);
      }
      // übrige Archivzeilen des Tags, die die Datei nicht mehr enthält; REST-Zeilen bleiben
      // Slots, über die dieser Lauf nichts sagen kann (00:00 ohne brauchbare Vortagsdatei), bleiben:
      // ein schlechterer Lauf darf gespeicherte Daten nie verschlechtern
      const kept = [...ex.values()].filter((e) => e.src === 1 && day.keep.includes(e.ts));
      const del = [...ex.values()]
        .filter((e) => e.src === 1 && !day.keep.includes(e.ts))
        .map((e) => new Date(e.ts));
      const cols = (xs: OiRow[]) =>
        [
          xs.map((x) => new Date(x.ts)),
          xs.map((x) => String(x.oi)),
          xs.map((x) => x.oiVal),
          xs.map((x) => x.topAcc),
          xs.map((x) => x.topPos),
          xs.map((x) => x.acc),
          xs.map((x) => x.taker),
        ] as const;
      if (ins.length) {
        const [t, o, v, a1, a2, a3, a4] = cols(ins);
        const n = await tx`
          INSERT INTO oi_5m (sym_id, ts, oi, oi_val, top_acc_ratio, top_pos_ratio, acc_ratio, taker_ratio, src)
          SELECT ${spec.symId}, * , 1 FROM unnest(${t}::timestamptz[], ${o}::bigint[], ${v}::numeric[],
                 ${a1}::numeric[], ${a2}::numeric[], ${a3}::numeric[], ${a4}::numeric[])`;
        res.inserted = n.count;
      }
      if (upd.length) {
        const [t, o, v, a1, a2, a3, a4] = cols(upd);
        const n = await tx`
          UPDATE oi_5m AS d SET oi = u.oi, oi_val = u.oi_val, top_acc_ratio = u.a1, top_pos_ratio = u.a2,
                 acc_ratio = u.a3, taker_ratio = u.a4, src = 1, inserted_at = now()
            FROM unnest(${t}::timestamptz[], ${o}::bigint[], ${v}::numeric[], ${a1}::numeric[],
                        ${a2}::numeric[], ${a3}::numeric[], ${a4}::numeric[]) AS u(ts, oi, oi_val, a1, a2, a3, a4)
           WHERE d.sym_id = ${spec.symId} AND d.ts = u.ts`;
        res.updated = n.count;
      }
      if (del.length) {
        const n =
          await tx`DELETE FROM oi_5m WHERE sym_id = ${spec.symId} AND src = 1 AND ts = ANY(${del}::timestamptz[])`;
        res.deleted = n.count;
      }
      const present = [...day.rows.map((x) => x.ts), ...kept.map((e) => e.ts)].sort(
        (a, b) => a - b,
      );
      const first = present[0];
      const last = present[present.length - 1];
      const missingSlots = day.missing.length - kept.length;
      res.keptSlots = kept.length;
      const notes = [
        `Zeitbezug ${tr.ref} (nur bei ts ${tr.atOnly}, nur bei ts+5 min ${tr.shiftedOnly}, beide ${tr.both}, keine ${tr.neither} von ${tr.n})`,
      ];
      if (kept.length)
        notes.push(`00:00 aus früherem Import behalten (Vortagsdatei fehlt oder nicht ok)`);
      if (day.carried) notes.push(`${day.carried} Slot(s) aus der Vortagsdatei`);
      if (day.carryConflict)
        notes.push(`${day.carryConflict} Slot(s) weichen von der Vortagsdatei ab`);
      if (p.dupConflict)
        notes.push(`widersprüchliche Duplikate: ${p.conflicts.map((x) => iso(x.ts)).join(', ')}`);
      await tx`
        INSERT INTO oi_day (sym_id, day, src, status, path, sha256, checksum_ok, rows, dup_identical, dup_conflict,
                            invalid_rows, missing_slots, time_ref, first_ts, last_ts, rest_diff, rest_filled, note, importer_version)
        VALUES (${spec.symId}, ${dayStr}::date, 1, 'ok', ${r.path}, ${r.sha256}, true, ${present.length},
                ${p.dupIdentical}, ${p.dupConflict}, ${p.invalid.length}, ${missingSlots}, ${tr.ref},
                ${first === undefined ? null : new Date(first)}, ${last === undefined ? null : new Date(last)},
                ${res.restDiff}, ${res.restFilled}, ${notes.join('; ').slice(0, 1000)},
                ${this.version})
        ON CONFLICT (sym_id, day) DO UPDATE SET
          src = 1, status = 'ok', path = EXCLUDED.path, sha256 = EXCLUDED.sha256, checksum_ok = true,
          rows = EXCLUDED.rows, dup_identical = EXCLUDED.dup_identical, dup_conflict = EXCLUDED.dup_conflict,
          invalid_rows = EXCLUDED.invalid_rows,
          missing_slots = EXCLUDED.missing_slots, time_ref = EXCLUDED.time_ref, first_ts = EXCLUDED.first_ts, last_ts = EXCLUDED.last_ts,
          -- Zähler der REST-Abweichungen bleiben vom ersten Ersetzen erhalten (ein Wiederholungslauf findet keine mehr)
          rest_diff = oi_day.rest_diff + EXCLUDED.rest_diff, rest_filled = oi_day.rest_filled + EXCLUDED.rest_filled,
          note = EXCLUDED.note, importer_version = EXCLUDED.importer_version, imported_at = now()`;
    });
    return res;
  }
}

/** Zeile je Tag für das Protokoll. */
export function oiDayLine(
  spec: SymbolSpec,
  r: OiDayRead,
  day: OiDayRows | null,
  db: OiDbResult | null,
): string {
  const d = formatDay(r.day);
  if (r.status !== 'ok' || !r.parse || !day)
    return `OI ${spec.name} ${d} ${r.status}: ${r.note ?? ''}`;
  const p = r.parse;
  const gaps = slotRanges(day.missing)
    .map(([a, b]) => `${iso(a).slice(11, 16)}–${iso(b + OI_SLOT_MS).slice(11, 16)}`)
    .join(',');
  let s = `OI ${spec.name} ${d} ok ref=${r.timeRef?.ref} rows=${day.rows.length} lines=${p.dataLines} dup=${p.dupIdentical} conflict=${p.dupConflict} invalid=${p.invalid.length} carried=${day.carried} carryConflict=${day.carryConflict} other=${r.timeRef?.other ?? 0} missing=${day.missing.length}`;
  if (gaps) s += ` [${gaps}]`;
  if (db)
    s += ` db: +${db.inserted} ~${db.updated} -${db.deleted} =${db.unchanged} restDiff=${db.restDiff} restFilled=${db.restFilled}`;
  return s;
}
