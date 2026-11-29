// Lesen der Orderbuch-Tabellen für Prüfung und Rekonstruktion (nur lesend).
import {
  decodeBookBlock,
  decodeBookSnapshot,
  unpackBook,
  type BookMsg,
  type MinuteRow,
} from '@orderflow/core';
import type { Sql } from '@orderflow/db';
import { replay, type ReplayGap, type ReplayReport, type ReplaySnap } from './replay.ts';
import type { SnapKind } from './symbolbook.ts';

const d = (ms: number) => new Date(ms);
const bytes = (b: unknown) => new Uint8Array(b as Buffer);

export async function loadSnaps(
  sql: Sql,
  symId: number,
  from: number,
  to: number,
): Promise<ReplaySnap[]> {
  const rows = await sql`
    SELECT kind, data FROM book_snap WHERE sym_id = ${symId} AND ts >= ${d(from)} AND ts < ${d(to)}
     ORDER BY u, ts`;
  return rows.map((r) => ({
    kind: r.kind as SnapKind,
    snap: decodeBookSnapshot(unpackBook(bytes(r.data))),
  }));
}

/** Letzter Schnappschuss mit ts ≤ t (beliebige Art) – Startpunkt der Rekonstruktion. */
export async function snapBefore(sql: Sql, symId: number, t: number): Promise<ReplaySnap | null> {
  const [r] = await sql`
    SELECT kind, data FROM book_snap WHERE sym_id = ${symId} AND ts <= ${d(t)} AND kind <> 'rest'
     ORDER BY ts DESC, u DESC LIMIT 1`;
  return r
    ? { kind: r.kind as SnapKind, snap: decodeBookSnapshot(unpackBook(bytes(r.data))) }
    : null;
}

/** Blöcke, deren Nachrichten [from, to) berühren können (Blockbeginn bis blockMs vor from). */
export async function loadBlocks(
  sql: Sql,
  symId: number,
  from: number,
  to: number,
): Promise<BookMsg[][]> {
  const rows = await sql`
    SELECT data FROM book_diff WHERE sym_id = ${symId} AND t_last >= ${d(from)} AND ts < ${d(to)}
       AND ts >= ${d(from - 3_600_000)}
     ORDER BY ts, u_first`;
  return rows.map((r) => decodeBookBlock(unpackBook(bytes(r.data))));
}

export async function loadGaps(
  sql: Sql,
  symId: number,
  from: number,
  to: number,
): Promise<ReplayGap[]> {
  const rows = await sql`
    SELECT stream, from_ts, to_ts, reason, detail FROM book_gap
     WHERE sym_id = ${symId} AND from_ts < ${d(to)} AND (to_ts IS NULL OR to_ts >= ${d(from)})
     ORDER BY from_ts`;
  return rows.map((r) => {
    const lu = (r.detail as { lastU?: unknown } | null)?.lastU;
    return {
      stream: r.stream as string,
      from: (r.from_ts as Date).getTime(),
      to: r.to_ts ? (r.to_ts as Date).getTime() : null,
      reason: r.reason as string,
      lastU: typeof lu === 'number' && lu > 0 ? lu : null,
    };
  });
}

export interface VerifyResult extends ReplayReport {
  from: number;
  to: number;
  startSnapshot: { kind: string; T: number; u: number } | null;
  minutesCompared: number;
  minutesEqual: number;
  minutesDiffer: { ts: string; ours: number; stored: number; first: unknown[] }[];
  minutesSkipped: number;
  skippedReasons: Record<string, number>;
  rowsCompared: number;
  /** REST-Abweichungen, die der Live-Prozess NICHT selbst als check_mismatch vermerkt hat */
  restUndetected: number;
}

const MIN = 60_000;

function rowKey(r: { side: number; px: number }): string {
  return `${r.side}|${r.px}`;
}

/**
 * Rohdaten → book_1m nachrechnen und mit der Tabelle vergleichen; dazu Schnappschuss- und
 * Ketten-Probe. Verglichen werden Minuten ab der ersten vollen Minute nach dem Startpunkt, ohne
 * Minuten, die eine diff-/1m-Lücke oder eine Absturz-Lücke berühren (dort fehlen Rohdaten bzw.
 * Minutenwerte – das ist vermerkt, keine Abweichung).
 */
export async function verifyRange(
  sql: Sql,
  symId: number,
  rowPx: number,
  from: number,
  to: number,
): Promise<VerifyResult> {
  const start = await snapBefore(sql, symId, from);
  const t0 = start ? start.snap.T : from;
  const snaps = await loadSnaps(sql, symId, t0, to);
  const blocks = await loadBlocks(sql, symId, t0, to);
  const gaps = await loadGaps(sql, symId, t0, to);
  const ours = new Map<number, MinuteRow[]>();
  const rep = replay(snaps, blocks, gaps, rowPx, (ts, rows) => {
    if (rows.length) ours.set(ts, rows);
  });
  const firstMin = Math.ceil((t0 + 1) / MIN) * MIN;
  const lo = Math.max(firstMin, Math.ceil(from / MIN) * MIN);
  const hi = Math.floor(to / MIN) * MIN;
  const skip: { from: number; to: number; why: string }[] = [];
  for (const g of gaps) {
    if (g.stream === 'diff' || g.stream === '1m' || g.reason === 'crash')
      skip.push({ from: g.from, to: g.to ?? to, why: `${g.stream}:${g.reason}` });
  }
  // letzte Nachricht: Minuten danach sind (noch) nicht vollständig in den Rohdaten
  const dataEnd = rep.lastT ?? 0;
  const stored = new Map<number, Record<string, unknown>[]>();
  const rows = await sql`
    SELECT (extract(epoch FROM ts) * 1000)::bigint AS t, side, px, qms, q_max, q_end, q_inc, q_dec, cover_ms, complete
      FROM book_1m WHERE sym_id = ${symId} AND h = ${rowPx} AND ts >= ${d(lo)} AND ts < ${d(hi)} ORDER BY ts, side, px`;
  for (const r of rows) {
    const t = Number(r.t);
    let a = stored.get(t);
    if (!a) stored.set(t, (a = []));
    a.push(r);
  }
  const res: VerifyResult = {
    ...rep,
    from,
    to,
    startSnapshot: start ? { kind: start.kind, T: start.snap.T, u: start.snap.u } : null,
    minutesCompared: 0,
    minutesEqual: 0,
    minutesDiffer: [],
    minutesSkipped: 0,
    skippedReasons: {},
    rowsCompared: 0,
    restUndetected: rep.restMismatches.filter(
      (x) =>
        !gaps.some(
          (g) =>
            (g.stream === 'book' &&
              g.reason === 'check_mismatch' &&
              g.from >= x.T - 1000 &&
              g.from <= x.T + 120_000) ||
            (g.stream === 'diff' &&
              g.reason === 'window_mismatch' &&
              g.from <= x.T &&
              (g.to ?? Infinity) >= x.T),
        ),
    ).length,
  };
  for (let m = lo; m < hi; m += MIN) {
    const a = ours.get(m) ?? [];
    const b = stored.get(m) ?? [];
    if (!a.length && !b.length) continue;
    const s = skip.find((x) => x.from < m + MIN && x.to >= m);
    // Minute über das Ende der Rohdaten hinaus: nur vergleichbar, wenn das Ende ein vermerkter
    // Stopp bzw. eine Lücke ist (sonst läuft die Aufzeichnung noch bzw. der Rest fehlt)
    const endKnown = gaps.some((g) => g.stream === 'book' && g.from >= dataEnd && g.from < m + MIN);
    if (s || (m + MIN > dataEnd && !endKnown)) {
      res.minutesSkipped++;
      const why = s ? s.why : 'after_data_end';
      res.skippedReasons[why] = (res.skippedReasons[why] ?? 0) + 1;
      continue;
    }
    res.minutesCompared++;
    res.rowsCompared += Math.max(a.length, b.length);
    const mb = new Map(b.map((r) => [rowKey({ side: Number(r.side), px: Number(r.px) }), r]));
    const first: unknown[] = [];
    let bad = a.length !== b.length ? 1 : 0;
    for (const x of a) {
      const y = mb.get(rowKey(x));
      const eq =
        y &&
        Number(y.qms) === x.qms &&
        Number(y.q_max) === x.qMax &&
        (y.q_end === null ? null : Number(y.q_end)) === x.qEnd &&
        Number(y.q_inc) === x.inc &&
        Number(y.q_dec) === x.dec &&
        Number(y.cover_ms) === x.coverMs &&
        y.complete === x.complete;
      if (!eq) {
        bad++;
        if (first.length < 3) first.push({ ours: x, stored: y ?? null });
      }
    }
    if (bad)
      res.minutesDiffer.push({
        ts: new Date(m).toISOString(),
        ours: a.length,
        stored: b.length,
        first,
      });
    else res.minutesEqual++;
  }
  return res;
}
