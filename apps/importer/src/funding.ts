// Archivimport Funding (Setup-Labor LAB-1, KONZEPT-DAILY-BIAS §5.1, §7.3, §10):
// futures/um/monthly/fundingRate → funding_rate/funding_month. Muster wie importer oi (oi.ts).
//
// Je Monat: Datei + .CHECKSUM laden (bestehender Download-Weg, SHA256 geprüft), ZIP lesen (genau ein
// Eintrag mit erwartetem Namen, CRC32, höchstens 1 MB), parseFundingCsv. 404 = Monat (noch) nicht im
// Archiv (status missing), Formatfehler oder widersprüchliche Duplikate = Datei verworfen (status
// rejected); beides bricht nicht ab. Fehlende Abrechnungen (innerhalb und an den Monatsrändern) werden
// gezählt und protokolliert, die Datei bleibt gültig.
//
// Schreiben (nur mit --db, als of_admin): je Monat EINE Transaktion mit Transaktions-Advisory-Lock und
// lock_timeout 5 s:
//   - Archivzeilen (src 1) des Monats werden ersetzt (neu eingefügt, abweichende aktualisiert, nicht
//     mehr gelieferte gelöscht; gleiche bleiben unangetastet – idempotent).
//   - REST-Zeilen (src 2, funding-recorder) werden zur Archivzeile: Satz verschieden → rest_diff
//     (gezählt, Beispiele ausgegeben), gleich → rest_same. Ihr Mark-Preis bleibt erhalten.
//   - funding_month: Manifest/Lückenprotokoll des Monats.
import {
  canonNumericText,
  expectedSettlements,
  FundingError,
  fundingGaps,
  HOUR_MS,
  monthRange,
  parseFundingCsv,
  type DbConfig,
  type FundingParse,
  type FundingRow,
  type SymbolSpec,
} from '@orderflow/core';
import { connect, type Sql } from '@orderflow/db';
import { downloadFile, HttpStatusError } from './download.ts';
import { absPath, relPath, type FileRef } from './files.ts';
import { readSingleEntry, streamSingleEntry, ZipError } from './zip.ts';

/** Transaktions-Advisory-Lock des Funding-Imports (eigener Schlüssel). */
export const FUNDING_IMPORT_LOCK_KEY = 7_042_030;
/** Obergrenze des entpackten CSV (echte Dateien ≈ 2,5 kB) – Schutz vor unerwarteten Daten. */
export const FUNDING_MAX_BYTES = 1024 * 1024;

export type FundingMonthStatus = 'ok' | 'missing' | 'rejected';

export interface FundingMonthRead {
  month: string;
  path: string;
  status: FundingMonthStatus;
  sha256: string | null;
  downloaded: boolean;
  parse: FundingParse | null;
  /** fehlende Abrechnungen im Monat (innere Lücken + Ränder, nach dem jeweiligen Intervall) */
  missing: number;
  /** Beschreibung der Lücken (für note und Protokoll) */
  gaps: string[];
  note: string | null;
}

export interface FundingDbResult {
  inserted: number;
  updated: number;
  deleted: number;
  unchanged: number;
  restDiff: number;
  restSame: number;
  restDiffSamples: { ts: string; rest: string; archive: string }[];
  /**
   * Grund, warum ein gelesener Monat NICHT geschrieben wurde (die Datei hat weniger Sätze als der
   * gespeicherte erfolgreiche Import – ein gekürzter Neuabzug löscht nie geprüfte Sätze); sonst null
   */
  refused: string | null;
}

export function fundingRef(spec: SymbolSpec, month: string): FileRef {
  return { kind: 'fundingRate', origin: 'monthly', symbol: spec.name, period: month };
}

const iso = (t: number) => new Date(t).toISOString();

/**
 * Fehlende Abrechnungen eines Monats: innere Lücken (fundingGaps) und die Ränder – die erste
 * Abrechnung muss am Monatsbeginn liegen, die letzte ein Intervall vor dem Monatsende (Raster ab
 * 00:00 UTC). Abstände, die kein Vielfaches des Intervalls sind, und Ränder neben dem Raster zählen je
 * als eine fehlende Abrechnung (Zahl unbekannt, aber nie 0).
 */
export function monthGaps(
  month: string,
  rows: readonly FundingRow[],
): {
  missing: number;
  gaps: string[];
} {
  const [from, to] = monthRange(month);
  const gaps: string[] = [];
  let missing = 0;
  if (!rows.length) {
    const n = expectedSettlements(month, 8);
    return { missing: n, gaps: [`leer (erwartet ${n} bei 8 h)`] };
  }
  const first = rows[0]!;
  const last = rows[rows.length - 1]!;
  const step0 = (first.intervalH ?? 8) * HOUR_MS;
  if (first.ts > from) {
    const off = (first.ts - from) % step0 === 0;
    const n = off ? (first.ts - from) / step0 : 1;
    missing += n;
    gaps.push(
      off ? `Beginn: ${n} vor ${iso(first.ts)}` : `Beginn neben dem Raster: ${iso(first.ts)}`,
    );
  }
  const step1 = (last.intervalH ?? 8) * HOUR_MS;
  if (last.ts !== to - step1) {
    const off = last.ts < to - step1 && (to - step1 - last.ts) % step1 === 0;
    const n = off ? (to - step1 - last.ts) / step1 : 1;
    missing += n;
    gaps.push(off ? `Ende: ${n} nach ${iso(last.ts)}` : `Ende neben dem Raster: ${iso(last.ts)}`);
  }
  for (const g of fundingGaps(rows)) {
    missing += g.missing > 0 ? g.missing : g.missing < 0 ? 1 : 0;
    gaps.push(
      g.missing >= 0
        ? `${g.missing} zwischen ${iso(g.after)} und ${iso(g.before)}`
        : `Abstand ${(g.before - g.after) / HOUR_MS} h zwischen ${iso(g.after)} und ${iso(g.before)} passt nicht zum Intervall`,
    );
  }
  return { missing, gaps };
}

/** ZIP mit genau einem Eintrag des erwarteten Namens → Text (UTF-8, höchstens FUNDING_MAX_BYTES). */
async function zipText(path: string, want: string): Promise<string> {
  const entry = await readSingleEntry(path);
  if (entry.name !== want) throw new ZipError(`Eintrag ${JSON.stringify(entry.name)} ≠ ${want}`);
  if (entry.uncompressedSize > FUNDING_MAX_BYTES)
    throw new ZipError(`Eintrag zu groß (${entry.uncompressedSize} Bytes)`);
  const parts: Buffer[] = [];
  for await (const c of streamSingleEntry(path, entry)) parts.push(c);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts));
  } catch {
    throw new FundingError(`${want}: kein gültiges UTF-8`);
  }
}

/** Lädt (falls nötig), prüft und liest die fundingRate-Datei eines Monats. Netzfehler (≠ 404) werfen. */
export async function readFundingMonth(
  dataDir: string,
  spec: SymbolSpec,
  month: string,
  log: (s: string) => void = () => {},
): Promise<FundingMonthRead> {
  monthRange(month); // prüft das Format
  const ref = fundingRef(spec, month);
  const base: FundingMonthRead = {
    month,
    path: relPath(ref),
    status: 'missing',
    sha256: null,
    downloaded: false,
    parse: null,
    missing: 0,
    gaps: [],
    note: null,
  };
  let dl: Awaited<ReturnType<typeof downloadFile>>;
  try {
    dl = await downloadFile(dataDir, ref, log);
  } catch (e) {
    if (e instanceof HttpStatusError && e.status === 404)
      return { ...base, note: 'HTTP 404 (nicht im Archiv)' };
    throw e;
  }
  const out: FundingMonthRead = { ...base, sha256: dl.sha256, downloaded: !dl.skipped };
  try {
    const text = await zipText(absPath(dataDir, ref), `${spec.name}-fundingRate-${month}.csv`);
    const p = parseFundingCsv(text, month);
    // eine Datei ohne Sätze ist kein gültiger Monat (sie würde gespeicherte Sätze löschen)
    if (!p.rows.length) throw new FundingError('Datei ohne Sätze');
    if (p.dupConflict)
      throw new FundingError(
        `widersprüchliche Duplikate: ${p.conflicts.map((c) => `${iso(c.ts)} ${c.kept.rate}/${c.dropped.rate}`).join(', ')}`,
      );
    const g = monthGaps(month, p.rows);
    return { ...out, status: 'ok', parse: p, missing: g.missing, gaps: g.gaps };
  } catch (e) {
    if (e instanceof FundingError || e instanceof ZipError)
      return { ...out, status: 'rejected', note: e.message.slice(0, 500) };
    throw e;
  }
}

type Ex = { ts: number; rate: string; intervalH: number; calcTime: number; src: number };

/** Schreiber des Funding-Imports (Admin-Verbindung). */
export class FundingDbWriter {
  private sql: Sql | null = null;
  private readonly cfg: DbConfig;
  private readonly version: string;

  constructor(cfg: DbConfig, importerVersion: string) {
    this.cfg = cfg;
    this.version = importerVersion;
  }

  get db(): Sql {
    if (!this.sql) throw new Error('FundingDbWriter nicht geöffnet');
    return this.sql;
  }

  async open(spec: SymbolSpec): Promise<void> {
    this.sql = connect(this.cfg, this.cfg.database, {
      applicationName: 'orderflow-funding-import',
    });
    const [t] = await this.db`SELECT to_regclass('funding_rate') IS NOT NULL AS ok`;
    if (!t?.ok) throw new Error('Tabelle funding_rate fehlt – Migration 0021 anwenden');
    const [s] = await this.db`SELECT name FROM symbol WHERE sym_id = ${spec.symId}`;
    if (!s || s.name !== spec.name)
      throw new Error(
        `Tabelle symbol (sym_id ${spec.symId}) fehlt oder passt nicht zu ${spec.name}: ${JSON.stringify(s ?? null)}`,
      );
  }

  async close(): Promise<void> {
    await this.sql?.end({ timeout: 5 });
    this.sql = null;
  }

  /** Schreibt einen Monat (eine Transaktion). missing/rejected: nur funding_month. */
  async writeMonth(spec: SymbolSpec, r: FundingMonthRead): Promise<FundingDbResult> {
    const res: FundingDbResult = {
      inserted: 0,
      updated: 0,
      deleted: 0,
      unchanged: 0,
      restDiff: 0,
      restSame: 0,
      restDiffSamples: [],
      refused: null,
    };
    const [a, b] = monthRange(r.month);
    const monthDate = `${r.month}-01`;
    await this.db.begin(async (tx) => {
      await tx`SET LOCAL lock_timeout = '5s'`;
      await tx`SET LOCAL statement_timeout = '60s'`;
      const [l] = await tx`SELECT pg_try_advisory_xact_lock(${FUNDING_IMPORT_LOCK_KEY}) AS ok`;
      if (!l?.ok) throw new Error('ein anderer funding-Import läuft (Advisory-Lock belegt)');
      if (r.status !== 'ok' || !r.parse) {
        const [prev] =
          await tx`SELECT status FROM funding_month WHERE sym_id = ${spec.symId} AND month = ${monthDate}::date`;
        // ein erfolgreicher Import bleibt das Manifest: späteres „fehlt"/„verworfen" nur als Notiz
        if (prev?.status === 'ok') {
          const msg = `letzter Versuch ${new Date().toISOString()}: ${r.status} – ${r.note ?? ''}`;
          await tx`
            UPDATE funding_month SET note = left(${msg} || coalesce('; ' || note, ''), 1000)
             WHERE sym_id = ${spec.symId} AND month = ${monthDate}::date`;
          return;
        }
        await tx`
          INSERT INTO funding_month (sym_id, month, status, path, sha256, checksum_ok, note, importer_version)
          VALUES (${spec.symId}, ${monthDate}::date, ${r.status}, ${r.path}, ${r.sha256},
                  ${r.sha256 ? true : null}, ${r.note}, ${this.version})
          ON CONFLICT (sym_id, month) DO UPDATE SET
            status = EXCLUDED.status, path = EXCLUDED.path, sha256 = EXCLUDED.sha256,
            checksum_ok = EXCLUDED.checksum_ok, rows = 0, dup_identical = 0, exp_notation = 0, missing = 0,
            first_ts = NULL, last_ts = NULL, rest_diff = 0, rest_same = 0, note = EXCLUDED.note,
            importer_version = EXCLUDED.importer_version, imported_at = now()`;
        return;
      }
      const p = r.parse;
      const [old] =
        await tx`SELECT status, rows FROM funding_month WHERE sym_id = ${spec.symId} AND month = ${monthDate}::date`;
      if (old?.status === 'ok' && p.rows.length < Number(old.rows)) {
        res.refused = `Datei hat ${p.rows.length} Sätze, gespeichert sind ${old.rows as number} – nicht geschrieben`;
        const msg = `letzter Versuch ${new Date().toISOString()}: verweigert – ${res.refused}`;
        await tx`
          UPDATE funding_month SET note = left(${msg} || coalesce('; ' || note, ''), 1000)
           WHERE sym_id = ${spec.symId} AND month = ${monthDate}::date`;
        return;
      }
      // gegen den funding-recorder (INSERT … ON CONFLICT DO NOTHING) wie beim oi-Import
      await tx`LOCK TABLE funding_rate IN SHARE ROW EXCLUSIVE MODE`;
      const rows = await tx`
        SELECT (extract(epoch FROM ts) * 1000)::bigint AS ts, rate::text AS rate, interval_h,
               (extract(epoch FROM calc_time) * 1000)::bigint AS calc, src
          FROM funding_rate
         WHERE sym_id = ${spec.symId} AND ts >= ${new Date(a)} AND ts < ${new Date(b)}
           FOR UPDATE`;
      const ex = new Map<number, Ex>();
      for (const x of rows)
        ex.set(Number(x.ts), {
          ts: Number(x.ts),
          rate: canonNumericText(x.rate as string),
          intervalH: Number(x.interval_h),
          calcTime: Number(x.calc),
          src: Number(x.src),
        });
      const ins: FundingRow[] = [];
      const upd: FundingRow[] = [];
      for (const n of p.rows) {
        const e = ex.get(n.ts);
        ex.delete(n.ts);
        if (!e) {
          ins.push(n);
          continue;
        }
        const same = e.rate === n.rate && e.intervalH === n.intervalH && e.calcTime === n.calcTime;
        if (e.src === 2) {
          if (e.rate !== n.rate) {
            res.restDiff++;
            if (res.restDiffSamples.length < 5)
              res.restDiffSamples.push({ ts: iso(n.ts), rest: e.rate, archive: n.rate });
          } else res.restSame++;
          upd.push(n);
        } else if (same) res.unchanged++;
        else upd.push(n);
      }
      // Archivzeilen des Monats, die die Datei nicht mehr enthält; REST-Zeilen bleiben
      const del = [...ex.values()].filter((e) => e.src === 1).map((e) => new Date(e.ts));
      const cols = (xs: FundingRow[]) =>
        [
          xs.map((x) => new Date(x.ts)),
          xs.map((x) => new Date(x.calcTime)),
          xs.map((x) => x.rate),
          xs.map((x) => x.intervalH),
        ] as const;
      if (ins.length) {
        const [t, c, v, h] = cols(ins);
        const n = await tx`
          INSERT INTO funding_rate (sym_id, ts, calc_time, rate, interval_h, src)
          SELECT ${spec.symId}, *, 1 FROM unnest(${t}::timestamptz[], ${c}::timestamptz[], ${v}::numeric[], ${h}::smallint[])`;
        res.inserted = n.count;
      }
      if (upd.length) {
        const [t, c, v, h] = cols(upd);
        // Mark-Preis (nur REST) bleibt
        const n = await tx`
          UPDATE funding_rate AS d SET calc_time = u.c, rate = u.v, interval_h = u.h, src = 1, inserted_at = now()
            FROM unnest(${t}::timestamptz[], ${c}::timestamptz[], ${v}::numeric[], ${h}::smallint[]) AS u(t, c, v, h)
           WHERE d.sym_id = ${spec.symId} AND d.ts = u.t`;
        res.updated = n.count;
      }
      if (del.length) {
        const n =
          await tx`DELETE FROM funding_rate WHERE sym_id = ${spec.symId} AND src = 1 AND ts = ANY(${del}::timestamptz[])`;
        res.deleted = n.count;
      }
      const first = p.rows[0];
      const last = p.rows[p.rows.length - 1];
      const notes: string[] = [];
      if (r.gaps.length) notes.push(`Lücken: ${r.gaps.join('; ')}`);
      if (p.expNotation) notes.push(`${p.expNotation} Sätze in Exponentenschreibweise`);
      await tx`
        INSERT INTO funding_month (sym_id, month, status, path, sha256, checksum_ok, rows, dup_identical, exp_notation,
                                   missing, first_ts, last_ts, rest_diff, rest_same, note, importer_version)
        VALUES (${spec.symId}, ${monthDate}::date, 'ok', ${r.path}, ${r.sha256}, true, ${p.rows.length},
                ${p.dupIdentical}, ${p.expNotation}, ${r.missing},
                ${first ? new Date(first.ts) : null}, ${last ? new Date(last.ts) : null},
                ${res.restDiff}, ${res.restSame}, ${notes.join('; ').slice(0, 1000) || null}, ${this.version})
        ON CONFLICT (sym_id, month) DO UPDATE SET
          status = 'ok', path = EXCLUDED.path, sha256 = EXCLUDED.sha256, checksum_ok = true, rows = EXCLUDED.rows,
          dup_identical = EXCLUDED.dup_identical, exp_notation = EXCLUDED.exp_notation, missing = EXCLUDED.missing,
          first_ts = EXCLUDED.first_ts, last_ts = EXCLUDED.last_ts,
          -- Zähler der REST-Übernahmen bleiben vom ersten Ersetzen erhalten (ein Wiederholungslauf findet keine mehr)
          rest_diff = funding_month.rest_diff + EXCLUDED.rest_diff, rest_same = funding_month.rest_same + EXCLUDED.rest_same,
          note = EXCLUDED.note, importer_version = EXCLUDED.importer_version, imported_at = now()`;
    });
    return res;
  }
}

/** Zeile je Monat für das Protokoll. */
export function fundingMonthLine(
  spec: SymbolSpec,
  r: FundingMonthRead,
  db: FundingDbResult | null,
): string {
  if (r.status !== 'ok' || !r.parse)
    return `FUNDING ${spec.name} ${r.month} ${r.status}: ${r.note ?? ''}`;
  const p = r.parse;
  const iv = [...new Set(p.rows.map((x) => x.intervalH))].join('/');
  if (db?.refused) return `FUNDING ${spec.name} ${r.month} refused: ${db.refused}`;
  let s = `FUNDING ${spec.name} ${r.month} ok rows=${p.rows.length} lines=${p.dataLines} dup=${p.dupIdentical} exp=${p.expNotation} interval=${iv}h missing=${r.missing}`;
  if (r.gaps.length) s += ` [${r.gaps.join('; ')}]`;
  if (db)
    s += ` db: +${db.inserted} ~${db.updated} -${db.deleted} =${db.unchanged} restDiff=${db.restDiff} restSame=${db.restSame}`;
  return s;
}
