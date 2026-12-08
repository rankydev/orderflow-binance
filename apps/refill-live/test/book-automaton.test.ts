// Buch-Automat: gleiche Ereignisfolge wie bookEvents der Nachrechnung bei beliebiger Stückelung der Lesungen (auch
// Schnappschuss/Lücke in derselben Lesung wie der Block, der sie schließt), späte REST-Probe in der Rückschau, später
// Schnappschuss anderer Art (nicht verwendet, Lücke snap_late), Ende des Leseraums.
import type { RefillBookEvent } from '@orderflow/core/refill';
import { describe, expect, it } from 'vitest';
import { bookEvents, newBookStats } from '../../refill/src/book-source.ts';
import { decodeDiff, LiveBook, type SnapRowIn } from '../src/book-automaton.ts';
import { exportBookStore } from '../src/replay/export-data.ts';
import { mulberry } from '../src/replay/sim-book.ts';
import { synth } from './synth.ts';

const D0 = Date.parse('2026-12-03T00:00:00Z');
const MIN = 60_000;

const norm = (e: RefillBookEvent) =>
  e.k === 'msg'
    ? `m${e.m.u}`
    : e.k === 'reset'
      ? `r${e.snap.u}${e.gap ? '!' : ''}`
      : e.k === 'gap'
        ? `g${e.from}-${e.to}:${e.reason}`
        : e.k === 'invalid'
          ? `i${e.T}:${e.reason}`
          : `c${e.T}`;

async function batchEvents(s: ReturnType<typeof synth>, from: number, to: number) {
  const st = newBookStats();
  const out: string[] = [];
  for await (const e of bookEvents(exportBookStore(s.x), from, to, st)) out.push(norm(e));
  return { out, st };
}

/** Zeilen in Schreibreihenfolge (Block vor dem Schnappschuss, der ihn schließt), zufällig auf Lesungen verteilt. */
function liveEvents(
  s: ReturnType<typeof synth>,
  from: number,
  to: number,
  seed: number,
  restLagRows = 0,
) {
  const rnd = mulberry(seed);
  const x = s.x;
  type R = { k: 'd' | 's' | 'g'; t: number; u: number; o: number; i: number };
  const rows: R[] = [];
  x.diffs.forEach((d, i) => rows.push({ k: 'd', t: d.tLast, u: d.uLast, o: 0, i }));
  x.snaps.forEach((sn, i) => rows.push({ k: 's', t: sn.ts, u: sn.u, o: 1, i }));
  x.gaps.forEach((g, i) =>
    rows.push({
      k: 'g',
      t: g.reason === 'window_mismatch' ? (g.to ?? g.from) : g.from,
      u: g.lastU ?? Infinity,
      o: 2,
      i,
    }),
  );
  // Schreibreihenfolge des Recorders: nach Zeit, bei gleicher Zeit nach u (Block vor dem Schnappschuss, der ihn
  // schließt; Neusynchronisation vor den Blöcken danach)
  rows.sort((a, b) => a.t - b.t || a.u - b.u || a.o - b.o);
  // späte REST-Proben: um restLagRows Zeilen nach hinten schieben
  if (restLagRows)
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i]!;
      if (r.k === 's' && x.snaps[r.i]!.kind === 'rest') {
        rows.splice(i, 1);
        rows.splice(Math.min(rows.length, i + restLagRows), 0, r);
      }
    }
  let start: SnapRowIn | null = null;
  for (const sn of x.snaps)
    if (sn.kind !== 'rest' && sn.ts <= from && (!start || sn.ts >= start.ts)) start = sn;
  const st = newBookStats();
  const out: string[] = [];
  const lb = new LiveBook({ from, to, start, stats: st, emit: (e) => out.push(norm(e)) });
  let p = 0;
  while (p < rows.length) {
    const n = 1 + Math.floor(rnd() * 6);
    const chunk = rows.slice(p, p + n);
    p += n;
    lb.ingest(
      chunk.filter((r) => r.k === 's').map((r) => x.snaps[r.i]!),
      chunk.filter((r) => r.k === 'g').map((r) => x.gaps[r.i]!),
      chunk
        .filter((r) => r.k === 'd')
        .map((r) => decodeDiff({ ...x.diffs[r.i]!, data: x.block(x.diffs[r.i]!) })),
    );
  }
  lb.end();
  return { out, st, lb };
}

describe('LiveBook', () => {
  const s = synth({
    seed: 21,
    from: D0 - 40 * MIN,
    to: D0 + 40 * MIN,
    restEveryMs: 120_000,
    restMismatchAt: [D0 + 8 * MIN],
    bookGapAt: [D0 + 15 * MIN],
  });
  const from = D0 - 35 * MIN;
  const to = D0 + 35 * MIN;

  it('Ereignisfolge = bookEvents bei zufälliger Stückelung', async () => {
    const b = await batchEvents(s, from, to);
    expect(b.st.restMismatches).toBeGreaterThan(0);
    expect(b.st.resets).toBeGreaterThan(1);
    for (const seed of [1, 2, 3, 4, 5]) {
      const l = liveEvents(s, from, to, seed);
      expect(l.out).toEqual(b.out);
      expect({ ...l.st, examples: [] }).toEqual({ ...b.st, examples: [] });
    }
  });

  it('späte REST-Proben (bestanden) in der Rückschau: gleiche Ereignisfolge und Zähler', async () => {
    const s2 = synth({ seed: 22, from: D0 - 40 * MIN, to: D0 + 20 * MIN, restEveryMs: 60_000 });
    const b = await batchEvents(s2, from, D0 + 15 * MIN);
    const l = liveEvents(s2, from, D0 + 15 * MIN, 9, 4);
    expect(l.lb.live.lateRestChecked).toBeGreaterThan(5);
    expect(l.out).toEqual(b.out);
    expect(l.st.restChecked).toBe(b.st.restChecked);
    expect(l.st.lastGoodT).toBe(b.st.lastGoodT);
  });

  it('doppelt gelieferte Blöcke und Schnappschüsse werden im Automaten verworfen', async () => {
    const b = await batchEvents(s, from, to);
    let start: SnapRowIn | null = null;
    for (const sn of s.x.snaps)
      if (sn.kind !== 'rest' && sn.ts <= from && (!start || sn.ts >= start.ts)) start = sn;
    const out: string[] = [];
    const lb = new LiveBook({
      from,
      to,
      start,
      stats: newBookStats(),
      emit: (e) => out.push(norm(e)),
    });
    const blocks = s.x.diffs.map((d) => decodeDiff({ ...d, data: s.x.block(d) }));
    // Schnappschüsse mit ts ≤ Block-Ende zusammen mit dem Block liefern, jeden Block und Schnappschuss zweimal
    let si = 0;
    for (const bl of blocks) {
      const lastT = bl.msgs[bl.msgs.length - 1]!.T;
      const sn = [];
      while (si < s.x.snaps.length && s.x.snaps[si]!.ts <= lastT) sn.push(s.x.snaps[si++]!);
      lb.ingest(sn, s.x.gaps, [bl]);
      lb.ingest(sn, s.x.gaps, [bl]);
    }
    lb.end();
    expect(lb.live.dupBlocks).toBeGreaterThan(100);
    expect(lb.live.dupSnaps).toBeGreaterThan(10);
    expect(out).toEqual(b.out);
  });

  it('später Schnappschuss anderer Art: nicht verwendet, Lücke snap_late', () => {
    const s3 = synth({ seed: 23, from: D0 - 40 * MIN, to: D0 - 20 * MIN });
    const x = s3.x;
    const start = x.snaps.find((sn) => sn.kind === 'start')!;
    const out: string[] = [];
    const lb = new LiveBook({
      from: D0 - 39 * MIN,
      to: D0,
      start,
      stats: newBookStats(),
      emit: (e) => out.push(norm(e)),
    });
    const per = x.snaps.filter((sn) => sn.kind === 'periodic');
    // alle Blöcke zuerst, der periodic danach
    lb.ingest(
      [],
      [],
      x.diffs.map((d) => decodeDiff({ ...d, data: x.block(d) })),
    );
    lb.ingest([per[0]!], [], []);
    expect(lb.live.lateSnaps).toBe(1);
    expect(out.at(-1)).toMatch(/snap_late/);
  });
});
