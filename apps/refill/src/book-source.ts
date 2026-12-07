// Buchstrom für die Refill-Nachrechnung aus book_snap + book_diff + book_gap (nur lesend), gestreamt: book_diff
// stundenweise per Cursor, Blöcke erst bei Bedarf dekodiert, Schnappschüsse vorausschauend in Stundenstücken.
// Ordnung wie book-check (replay.ts): nach u; bei gleichem u Nachricht → Hilfsdatensatz → Schnappschuss →
// Invalidierung. Nebenbei die Proben von book-check: Schnappschuss-Probe (periodic/check exakt gleich der eigenen
// Rekonstruktion), REST-Probe (unabhängiger Börsenstand), Ketten-Probe (pu schließt an).
import {
  decodeBookBlock,
  decodeBookSnapshot,
  unpackBook,
  WindowedBook,
  type BookMsg,
  type BookSnapshot,
  type Level,
} from '@orderflow/core';
import type { RefillBookEvent } from '@orderflow/core/refill';
import type { Sql } from '@orderflow/db';

export interface BookSourceStats {
  msgs: number;
  aux: number;
  blocks: number;
  bytes: number;
  queries: number;
  resets: number;
  invalidations: number;
  orphanMsgs: number;
  chainOk: number;
  chainOverlap: number;
  undetectedGaps: number;
  snapshotsChecked: number;
  snapshotMismatches: number;
  restChecked: number;
  restLevels: number;
  restMismatches: number;
  restSkipped: number;
  firstT: number | null;
  lastT: number | null;
  examples: unknown[];
  /**
   * Zeiträume, in denen die eigene Rekonstruktion falsch gewesen sein kann: von der letzten bestandenen Probe bzw.
   * dem letzten Neuaufsetzen bis zu einer abweichenden Schnappschuss- oder REST-Probe. Episoden darin werden
   * gekennzeichnet (auch nachträglich, run-day writeDay).
   */
  badRanges: { from: number; to: number; reason: string }[];
  /** T der letzten bestandenen Probe bzw. des letzten Neuaufsetzens (−∞: keine) */
  lastGoodT: number;
}

export function newBookStats(): BookSourceStats {
  return {
    msgs: 0,
    aux: 0,
    blocks: 0,
    bytes: 0,
    queries: 0,
    resets: 0,
    invalidations: 0,
    orphanMsgs: 0,
    chainOk: 0,
    chainOverlap: 0,
    undetectedGaps: 0,
    snapshotsChecked: 0,
    snapshotMismatches: 0,
    restChecked: 0,
    restLevels: 0,
    restMismatches: 0,
    restSkipped: 0,
    firstT: null,
    lastT: null,
    examples: [],
    badRanges: [],
    lastGoodT: -Infinity,
  };
}

export interface SnapIn {
  kind: string;
  u: number;
  /** dekodiert erst bei Bedarf (eine Stunde Schnappschüsse dekodiert ≈ 100 MB) */
  readonly snap: BookSnapshot;
}

/** Schnappschuss, gepackt gehalten bis zum ersten Zugriff. */
export function lazySnap(kind: string, u: number, data: Uint8Array): SnapIn {
  let raw: Uint8Array | null = data;
  let dec: BookSnapshot | null = null;
  return {
    kind,
    u,
    get snap() {
      if (!dec) {
        dec = decodeBookSnapshot(unpackBook(raw!));
        raw = null;
      }
      return dec;
    },
  };
}

export interface GapIn {
  stream: string;
  from: number;
  to: number | null;
  reason: string;
  lastU: number | null;
}

/** Datenquelle (DB oder Test): Schnappschüsse und Blöcke je Zeitbereich, Lücken einmalig. */
export interface BookStore {
  snapBefore(t: number): Promise<SnapIn | null>;
  snaps(from: number, to: number): Promise<SnapIn[]>;
  /** Blöcke mit Beginn in [from, to), aufsteigend; liefert gepackte Daten (erst bei Bedarf dekodiert). */
  blocks(from: number, to: number): AsyncIterable<Uint8Array>;
  gaps(from: number, to: number): Promise<GapIn[]>;
}

const HOUR = 3_600_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function dbBookStore(
  sql: Sql,
  cursorSql: Sql,
  symId: number,
  stats: BookSourceStats,
): BookStore {
  const d = (ms: number) => new Date(ms);
  const bytes = (b: unknown) => new Uint8Array(b as Buffer);
  return {
    async snapBefore(t) {
      stats.queries++;
      const [r] = await sql`
        SELECT kind, u, data FROM book_snap WHERE sym_id = ${symId} AND ts <= ${d(t)} AND ts > ${d(t - 6 * HOUR)}
           AND kind <> 'rest'
         ORDER BY ts DESC, u DESC LIMIT 1`;
      return r ? lazySnap(r.kind as string, Number(r.u), bytes(r.data)) : null;
    },
    async snaps(from, to) {
      stats.queries++;
      const rows = await sql`
        SELECT kind, u, data FROM book_snap WHERE sym_id = ${symId} AND ts >= ${d(from)} AND ts < ${d(to)}
         ORDER BY u, ts`;
      return rows.map((r) => lazySnap(r.kind as string, Number(r.u), bytes(r.data)));
    },
    async *blocks(from, to) {
      stats.queries++;
      const q = cursorSql`
        SELECT data FROM book_diff WHERE sym_id = ${symId} AND ts >= ${d(from)} AND ts < ${d(to)}
         ORDER BY ts, u_first`.cursor(32);
      for await (const rows of q) {
        for (const r of rows) {
          const b = bytes(r.data);
          stats.blocks++;
          stats.bytes += b.length;
          yield b;
        }
      }
    },
    async gaps(from, to) {
      stats.queries++;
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
    },
  };
}

const lkey = (l: Level) => l.px * 2 + l.side;

function diffLevels(a: Level[], b: Level[], keep: (l: Level) => boolean, excluded?: Set<number>) {
  const ma = new Map<number, number>();
  for (const l of a) if (keep(l) && !excluded?.has(lkey(l))) ma.set(lkey(l), l.q);
  const mb = new Map<number, number>();
  for (const l of b) if (keep(l) && !excluded?.has(lkey(l))) mb.set(lkey(l), l.q);
  let n = 0;
  for (const [k, q] of ma) if (mb.get(k) !== q) n++;
  for (const k of mb.keys()) if (!ma.has(k)) n++;
  return { n, compared: Math.max(ma.size, mb.size) };
}

interface Due {
  u: number;
  o: number; // 0 = Schnappschuss, 1 = Lücke
  seq: number;
  s?: SnapIn;
  g?: GapIn;
}

/**
 * Ereignisse für die Engine in [from, to): Start beim letzten Schnappschuss ≤ from (beliebige Art außer rest),
 * Ende mit der letzten Nachricht vor `to`. pauseMs zwischen den Stundenabfragen (Leselast).
 */
export async function* bookEvents(
  store: BookStore,
  from: number,
  to: number,
  stats: BookSourceStats,
  pauseMs = 0,
): AsyncGenerator<RefillBookEvent, void, void> {
  const start = await store.snapBefore(from);
  const t0 = start ? start.snap.T : from;
  const baseU = start ? start.snap.u : -1;
  // Lücken vor dem Startpunkt sind erledigt (der Schnappschuss ist ein gültiger Stand)
  const gapsAll = (await store.gaps(t0, to)).filter(
    (g) =>
      (g.stream === 'book' || g.stream === 'diff') &&
      (g.lastU !== null ? g.lastU >= baseU : g.from >= t0),
  );
  let seq = 0;
  const pendingGaps: Due[] = gapsAll.map((g) => ({ u: g.lastU ?? -1, o: 1, seq: seq++, g }));
  const snapQ: Due[] = [];
  let snapTo = t0;
  const ensureSnaps = async (t: number) => {
    while (snapTo <= t && snapTo < to) {
      const b = Math.min(to, snapTo + HOUR);
      for (const s of await store.snaps(snapTo, b))
        if (s.u > baseU) snapQ.push({ u: s.u, o: 0, seq: seq++, s });
      snapQ.sort((x, y) => x.u - y.u || x.seq - y.seq);
      snapTo = b;
    }
  };
  const ver = new WindowedBook();
  let valid = false;
  let prevU = -1;
  let skipToU = -1;
  let first = true;
  const out: RefillBookEvent[] = [];
  /** Zeitpunkt der letzten bestandenen Probe bzw. des letzten Neuaufsetzens (Buch bis dahin bestätigt) */
  let lastGood = -Infinity;
  const bad = (T: number, reason: string) => {
    const from = Number.isFinite(lastGood) ? lastGood : T;
    stats.badRanges.push({ from, to: T, reason });
    out.push({ k: 'gap', from, to: T, reason, book: true });
  };

  const doReset = (s: SnapIn, gap: boolean) => {
    ver.load(s.snap);
    valid = true;
    prevU = s.snap.u;
    skipToU = s.snap.u;
    stats.resets++;
    stats.firstT ??= s.snap.T;
    lastGood = s.snap.T;
    stats.lastGoodT = lastGood;
    out.push({ k: 'reset', snap: s.snap, gap });
  };
  if (start) {
    // Startpunkt der Nachrechnung (auch periodic/check: vollständiger Stand des Fensters); keine Lücke
    doReset(start, false);
    first = false;
  }
  for (const e of out.splice(0)) yield e;

  const handleSnap = (s: SnapIn, next: BookMsg | null) => {
    const k = s.kind;
    if (k === 'rest') {
      if (!valid) {
        stats.restSkipped++;
        return;
      }
      // Stand bei L: exakt, wenn die letzte Nachricht u = L hatte; sonst ohne die Stufen der nächsten
      let excluded: Set<number> | undefined;
      if (prevU < s.snap.u) {
        if (!next) {
          stats.restSkipped++;
          return;
        }
        excluded = new Set(next.diffs.map(lkey));
      }
      const lo = Math.max(ver.window.lo, s.snap.window.lo);
      const hi = Math.min(ver.window.hi, s.snap.window.hi);
      const c = s.snap.coverage;
      const keep = (l: Level) =>
        l.px >= lo && l.px <= hi && (l.side === 1 ? l.px >= c.bidLo : l.px <= c.askHi);
      const r = diffLevels(ver.levels(), s.snap.levels, keep, excluded);
      stats.restChecked++;
      stats.restLevels += r.compared;
      if (r.n) {
        stats.restMismatches++;
        if (stats.examples.length < 10)
          stats.examples.push({ rest: s.snap.u, T: s.snap.T, diff: r.n });
        // unabhängiger Börsenstand weicht ab: Buch seit der letzten guten Probe zweifelhaft, ab hier ungültig bis
        // zum nächsten Schnappschuss (der dann neu aufsetzt)
        bad(s.snap.T, 'rest_mismatch');
        valid = false;
        stats.invalidations++;
        out.push({ k: 'invalid', T: s.snap.T, reason: 'rest_mismatch' });
      } else stats.lastGoodT = lastGood = s.snap.T;
      return;
    }
    if (k === 'start' || k === 'sync' || k === 'resume' || !valid) {
      doReset(s, !first);
      first = false;
      return;
    }
    // periodic/check: Probe gegen die eigene Rekonstruktion, dann Coverage übernehmen
    stats.snapshotsChecked++;
    const r = diffLevels(ver.levels(), s.snap.levels, () => true);
    const winOk = ver.window.lo === s.snap.window.lo && ver.window.hi === s.snap.window.hi;
    if (r.n || !winOk) {
      stats.snapshotMismatches++;
      if (stats.examples.length < 10)
        stats.examples.push({ snap: s.snap.u, kind: k, T: s.snap.T, diff: r.n, winOk });
      // eigene Rekonstruktion weicht ab: Zeitraum seit der letzten guten Probe kennzeichnen, Buch ab hier aus dem
      // Schnappschuss
      bad(s.snap.T, 'snapshot_mismatch');
      out.push({ k: 'invalid', T: s.snap.T, reason: 'snapshot_mismatch' });
      doReset(s, true);
      return;
    }
    stats.lastGoodT = lastGood = s.snap.T;
    out.push({ k: 'coverage', T: s.snap.T, coverage: s.snap.coverage });
  };

  const handleGap = (g: GapIn) => {
    if (g.stream === 'diff' && g.reason === 'window_mismatch') {
      out.push({
        k: 'gap',
        from: g.from,
        to: g.to ?? Infinity,
        reason: 'window_mismatch',
        book: true,
      });
      return;
    }
    if (valid) {
      valid = false;
      stats.invalidations++;
      out.push({ k: 'invalid', T: g.from, reason: `${g.stream}:${g.reason}` });
    }
  };

  /** Alles, was vor der Nachricht m fällig ist (Schnappschüsse u < m.u, Lücken), in u-Ordnung. */
  const flushBefore = async (m: BookMsg | null) => {
    if (m) await ensureSnaps(m.T + 2_000);
    else await ensureSnaps(to);
    const due: Due[] = [];
    while (snapQ.length && (!m || snapQ[0]!.u < m.u)) due.push(snapQ.shift()!);
    const keepG: Due[] = [];
    for (const g of pendingGaps) {
      const isDue = !m || (g.g!.lastU !== null ? g.g!.lastU < m.u : g.g!.from < m.T);
      if (isDue) due.push(g.g!.lastU !== null ? g : { ...g, u: prevU });
      else keepG.push(g);
    }
    pendingGaps.length = 0;
    pendingGaps.push(...keepG);
    due.sort((a, b) => a.u - b.u || a.o - b.o || a.seq - b.seq);
    for (const x of due) {
      if (x.o === 0) handleSnap(x.s!, m);
      else handleGap(x.g!);
    }
  };

  const firstBlockFrom = t0 - 60_000;
  for (let a = t0; a < to; a += HOUR) {
    const b = Math.min(to, a + HOUR);
    for await (const raw of store.blocks(a === t0 ? firstBlockFrom : a, b)) {
      const msgs = decodeBookBlock(unpackBook(raw));
      for (const m of msgs) {
        if (m.T >= to) continue;
        await flushBefore(m);
        for (const e of out.splice(0)) yield e;
        // vor dem Startpunkt bzw. einem Neuaufsetzen (Nachricht und Hilfsdatensatz mit gleichem u liegen davor)
        if (m.u <= skipToU) continue;
        if (!valid) {
          stats.orphanMsgs++;
          continue;
        }
        if (m.aux) stats.aux++;
        else {
          stats.msgs++;
          if (m.pu === prevU) stats.chainOk++;
          else if (m.pu < prevU && m.u > prevU) stats.chainOverlap++;
          else if (m.pu > prevU) {
            stats.undetectedGaps++;
            if (stats.examples.length < 10)
              stats.examples.push({ undetected: m.u, pu: m.pu, prevU, T: m.T });
            valid = false;
            yield { k: 'invalid', T: m.T, reason: 'undetected_gap' };
            continue;
          }
          prevU = m.u;
        }
        ver.apply(m);
        stats.lastT = m.T;
        yield { k: 'msg', m };
      }
    }
    if (pauseMs > 0 && b < to) await sleep(pauseMs);
  }
  await flushBefore(null);
  for (const e of out.splice(0)) yield e;
}
