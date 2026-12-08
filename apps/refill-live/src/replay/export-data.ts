// Lokale Buch-Exporte (COPY binär aus book_diff/book_snap/book_gap, ~/.cache/orderflow-binance/refill-dev) als
// Datenquelle für die Wiedergabe – nur lesend. book_diff wird einmal indiziert (Zeitstempel, u, Dateiversatz) und
// blockweise per Versatz gelesen; Schnappschüsse (gepackt) und Lücken liegen im Speicher.
//
// `exportBookStore` bildet die Abfragen von apps/refill/src/book-source.ts (dbBookStore) auf diese Dateien ab,
// damit die unveränderte Nachrechnung (bookEvents) ohne Datenbank auf denselben Rohdaten läuft.
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import {
  decodeBookBlock,
  encodeBookBlock,
  packBook,
  unpackBook,
  type BookMsg,
} from '@orderflow/core';
import { join } from 'node:path';
import { lazySnap, type BookStore, type GapIn } from '../../../refill/src/book-source.ts';
import { pg, readAt, readPgCopy } from './pgcopy.ts';

export interface DiffRow {
  ts: number;
  uFirst: number;
  uLast: number;
  tLast: number;
  nMsg: number;
  off: number;
  len: number;
}

export interface SnapRow {
  ts: number;
  u: number;
  kind: string;
  data: Uint8Array;
}

export interface GapRow {
  stream: string;
  from: number;
  to: number | null;
  reason: string;
  detail: unknown;
  lastU: number | null;
}

export interface BookExport {
  symId: number;
  diffs: DiffRow[];
  snaps: SnapRow[];
  gaps: GapRow[];
  /** gepackte Blockdaten lesen */
  block(d: DiffRow): Uint8Array;
  close(): void;
}

export const DEFAULT_EXPORT_DIR = join(
  process.env.HOME ?? '',
  '.cache/orderflow-binance/refill-dev',
);

export function loadBookExport(
  dir: string,
  symbol: string,
  symId: number,
  day: string,
): BookExport {
  const diffPath = join(dir, `book_diff-${symbol}-${day}.bin`);
  const snapPath = join(dir, `book_snap-${day}.bin`);
  const gapPath = join(dir, 'book_gap.bin');
  for (const p of [diffPath, snapPath, gapPath])
    if (!existsSync(p)) throw new Error(`Export fehlt: ${p}`);
  const diffs: DiffRow[] = [];
  readPgCopy(diffPath, (f) => {
    if (pg.i16(f[0]!) !== symId) return;
    diffs.push({
      ts: pg.ts(f[1]!),
      uFirst: pg.i64(f[2]!),
      uLast: pg.i64(f[3]!),
      tLast: pg.ts(f[4]!),
      nMsg: pg.i32(f[5]!),
      off: f[7]!.off,
      len: f[7]!.buf!.length,
    });
  });
  // Ordnung wie die Abfrage der Nachrechnung (ORDER BY ts, u_first)
  diffs.sort((a, b) => a.ts - b.ts || a.uFirst - b.uFirst);
  const snaps: SnapRow[] = [];
  readPgCopy(snapPath, (f) => {
    if (pg.i16(f[0]!) !== symId) return;
    snaps.push({
      ts: pg.ts(f[1]!),
      u: pg.i64(f[2]!),
      kind: pg.text(f[3]!),
      data: new Uint8Array(f[9]!.buf!), // Kopie (Puffer wird wiederverwendet)
    });
  });
  snaps.sort((a, b) => a.ts - b.ts || a.u - b.u || a.kind.localeCompare(b.kind));
  const gaps: GapRow[] = [];
  readPgCopy(gapPath, (f) => {
    if (pg.i16(f[0]!) !== symId) return;
    const detail = pg.jsonb(f[5]!);
    const lu = (detail as { lastU?: unknown } | null)?.lastU;
    gaps.push({
      stream: pg.text(f[1]!),
      from: pg.ts(f[2]!),
      to: pg.tsOrNull(f[3]!),
      reason: pg.text(f[4]!),
      detail,
      lastU: typeof lu === 'number' && lu > 0 ? lu : null,
    });
  });
  gaps.sort((a, b) => a.from - b.from || a.stream.localeCompare(b.stream));
  const fd = openSync(diffPath, 'r');
  return {
    symId,
    diffs,
    snaps,
    gaps,
    block: (d) => readAt(fd, d.off, d.len),
    close: () => closeSync(fd),
  };
}

const HOUR = 3_600_000;

/**
 * BookStore der Nachrechnung über den Export – dieselben Bedingungen und Ordnungen wie dbBookStore:
 * snapBefore (ts ≤ t, ts > t − 6 h, nicht rest, neuester), snaps (ts in [from, to), nach u, ts), blocks (ts in
 * [from, to), nach ts, u_first), gaps (from_ts < to und (offen oder to_ts ≥ from), nach from_ts).
 */
export function exportBookStore(x: BookExport): BookStore {
  return {
    async snapBefore(t) {
      let best: SnapRow | null = null;
      for (const s of x.snaps) {
        if (s.kind === 'rest' || s.ts > t || s.ts <= t - 6 * HOUR) continue;
        if (!best || s.ts > best.ts || (s.ts === best.ts && s.u > best.u)) best = s;
      }
      return best ? lazySnap(best.kind, best.u, best.data) : null;
    },
    async snaps(from, to) {
      return x.snaps
        .filter((s) => s.ts >= from && s.ts < to)
        .sort((a, b) => a.u - b.u || a.ts - b.ts)
        .map((s) => lazySnap(s.kind, s.u, s.data));
    },
    async *blocks(from, to) {
      for (const d of x.diffs) if (d.ts >= from && d.ts < to) yield x.block(d);
    },
    async gaps(from, to) {
      return x.gaps
        .filter((g) => g.from < to && (g.to === null || g.to >= from))
        .map((g): GapIn => ({
          stream: g.stream,
          from: g.from,
          to: g.to,
          reason: g.reason,
          lastU: g.lastU,
        }));
    },
  };
}

/**
 * Buch-Export in kürzere Blöcke umpacken (Test T6 / Etappe R4a-2s ohne Recorder-Änderung): Nachrichten in derselben
 * Reihenfolge, neuer Block an jeder Rastergrenze `blockMs` (wie der Recorder: erste Nachricht mit T ≥ Blockbeginn +
 * blockMs) und an jeder Grenze des Originals (dort schloss ein Schnappschuss bzw. Stopp den Block). Gepackt wie der
 * Recorder (zstd Stufe 3), in eine Cache-Datei; Schnappschüsse und Lücken unverändert.
 */
export function reblockExport(
  x: BookExport,
  blockMs: number,
  cachePath: string,
  tickPx: number,
): BookExport {
  const idxPath = `${cachePath}.idx.json`;
  let diffs: DiffRow[];
  if (existsSync(idxPath) && existsSync(cachePath)) {
    diffs = JSON.parse(readFileSync(idxPath, 'utf8')) as DiffRow[];
  } else {
    const tmp = `${cachePath}.tmp-${process.pid}`;
    const out = openSync(tmp, 'w');
    diffs = [];
    let off = 0;
    const flush = (msgs: BookMsg[]) => {
      if (!msgs.length) return;
      const data = packBook(encodeBookBlock(msgs, tickPx), true, 3);
      writeSync(out, data);
      diffs.push({
        ts: msgs[0]!.T,
        uFirst: msgs[0]!.u,
        uLast: msgs[msgs.length - 1]!.u,
        tLast: msgs[msgs.length - 1]!.T,
        nMsg: msgs.length,
        off,
        len: data.length,
      });
      off += data.length;
    };
    try {
      for (const d of x.diffs) {
        const msgs = decodeBookBlock(unpackBook(x.block(d)));
        let cur: BookMsg[] = [];
        let start = -Infinity;
        for (const m of msgs) {
          if (cur.length && m.T >= start + blockMs) {
            flush(cur);
            cur = [];
          }
          if (!cur.length) start = m.T - (m.T % blockMs);
          cur.push(m);
        }
        flush(cur);
      }
    } finally {
      closeSync(out);
    }
    renameSync(tmp, cachePath);
    writeFileSync(idxPath, JSON.stringify(diffs));
  }
  const fd = openSync(cachePath, 'r');
  return {
    symId: x.symId,
    diffs,
    snaps: x.snaps,
    gaps: x.gaps,
    block: (d) => readAt(fd, d.off, d.len),
    close: () => {
      closeSync(fd);
      x.close();
    },
  };
}
