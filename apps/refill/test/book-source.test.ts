// Buchstrom der Nachrechnung (book-source.ts) ohne DB: Ordnung von Nachrichten, Schnappschüssen und Lücken nach u,
// Lücken ohne lastU nach Zeit, Schnappschuss- und REST-Probe (mit ausgenommenen Stufen), unentdeckte Lücke,
// gekennzeichnete Zeiträume seit der letzten guten Probe.
import { mkdtempSync, utimesSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  encodeBookBlock,
  encodeBookSnapshot,
  packBook,
  WindowedBook,
  type BookMsg,
  type BookSnapshot,
  type Level,
} from '@orderflow/core';
import type { RefillBookEvent } from '@orderflow/core/refill';
import { describe, expect, it } from 'vitest';
import {
  bookEvents,
  lazySnap,
  newBookStats,
  type BookStore,
  type GapIn,
  type SnapIn,
} from '../src/book-source.ts';
import { cleanWork } from '../src/work.ts';

const T0 = Date.UTC(2026, 10, 10);
const WIN = { lo: 8_900_000, hi: 9_100_000 };
const COV = { bidLo: 0, askHi: Number.MAX_SAFE_INTEGER };
const L = (side: 1 | 2, px: number, q: number): Level => ({ side, px, q });
const BASE = [L(1, 9_000_000, 10), L(2, 9_000_010, 10)];

function snapOf(T: number, u: number, levels: Level[]): BookSnapshot {
  return { T, u, window: { ...WIN }, coverage: { ...COV }, levels };
}

class Mem implements BookStore {
  snapsAll: { kind: string; s: BookSnapshot }[] = [];
  blocksAll: { T: number; msgs: BookMsg[] }[] = [];
  gapsAll: GapIn[] = [];
  async snapBefore(t: number): Promise<SnapIn | null> {
    const c = this.snapsAll.filter((x) => x.kind !== 'rest' && x.s.T <= t).at(-1);
    return c ? lazySnap(c.kind, c.s.u, packBook(encodeBookSnapshot(c.s))) : null;
  }
  async snaps(from: number, to: number): Promise<SnapIn[]> {
    return this.snapsAll
      .filter((x) => x.s.T >= from && x.s.T < to)
      .sort((a, b) => a.s.u - b.s.u)
      .map((x) => lazySnap(x.kind, x.s.u, packBook(encodeBookSnapshot(x.s))));
  }
  async *blocks(from: number, to: number): AsyncIterable<Uint8Array> {
    for (const b of this.blocksAll)
      if (b.T >= from && b.T < to) yield packBook(encodeBookBlock(b.msgs));
  }
  async gaps(): Promise<GapIn[]> {
    return this.gapsAll;
  }
}

/** Nachrichten im 100-ms-Takt mit fortlaufendem u; je Nachricht ändert sich die Bid-Stufe. */
function msgs(from: number, n: number, u0: number, q0 = 11): BookMsg[] {
  const out: BookMsg[] = [];
  let u = u0;
  for (let i = 0; i < n; i++) {
    const pu = u;
    u += 2;
    out.push({
      T: from + i * 100,
      u,
      pu,
      diffs: [L(1, 9_000_000, q0 + i)],
      window: null,
      entries: [],
      aux: false,
    });
  }
  return out;
}

async function collect(store: BookStore, from: number, to: number) {
  const stats = newBookStats();
  const ev: RefillBookEvent[] = [];
  for await (const e of bookEvents(store, from, to, stats)) ev.push(e);
  return { ev, stats };
}

const kinds = (ev: RefillBookEvent[]) =>
  ev.map((e) =>
    e.k === 'msg' ? `m${e.m.u}` : e.k === 'reset' ? `r${e.snap.u}${e.gap ? '!' : ''}` : e.k,
  );

describe('book-source', () => {
  it('Start beim Schnappschuss ≤ from, Nachrichten u ≤ Start ausgelassen, periodic = Probe + Coverage', async () => {
    const m = new Mem();
    m.snapsAll.push({ kind: 'start', s: snapOf(T0, 100, BASE) });
    const ms = msgs(T0 - 50, 6, 98); // erste Nachricht u = 100 (liegt vor/gleich dem Schnappschuss)
    m.blocksAll.push({ T: ms[0]!.T, msgs: ms });
    // periodic nach u = 104: Buch = BASE mit Bid-Menge der Nachricht u = 104 (i = 2 → 13)
    m.snapsAll.push({
      kind: 'periodic',
      s: snapOf(T0 + 160, 104, [L(1, 9_000_000, 13), BASE[1]!]),
    });
    const { ev, stats } = await collect(m, T0 + 1, T0 + 10_000);
    expect(kinds(ev)).toEqual(['r100', 'm102', 'm104', 'coverage', 'm106', 'm108', 'm110']);
    expect(stats.snapshotsChecked).toBe(1);
    expect(stats.snapshotMismatches).toBe(0);
    expect(stats.chainOk).toBe(5);
  });

  it('abweichende Schnappschuss-Probe: Zeitraum seit der letzten guten Probe gekennzeichnet, Neuaufsetzen', async () => {
    const m = new Mem();
    m.snapsAll.push({ kind: 'start', s: snapOf(T0, 100, BASE) });
    const ms = msgs(T0 + 100, 10, 100);
    m.blocksAll.push({ T: ms[0]!.T, msgs: ms });
    m.snapsAll.push({
      kind: 'periodic',
      s: snapOf(T0 + 300, 106, [L(1, 9_000_000, 13), BASE[1]!]),
    });
    // zweite Probe falsch (Bid 99 statt 16)
    m.snapsAll.push({
      kind: 'periodic',
      s: snapOf(T0 + 600, 112, [L(1, 9_000_000, 99), BASE[1]!]),
    });
    const { ev, stats } = await collect(m, T0, T0 + 10_000);
    expect(stats.snapshotMismatches).toBe(1);
    expect(stats.badRanges).toEqual([
      { from: T0 + 300, to: T0 + 600, reason: 'snapshot_mismatch' },
    ]);
    const g = ev.find((e) => e.k === 'gap');
    expect(g).toEqual({
      k: 'gap',
      from: T0 + 300,
      to: T0 + 600,
      reason: 'snapshot_mismatch',
      book: true,
    });
    expect(kinds(ev).slice(-7)).toEqual([
      'gap',
      'invalid',
      'r112!',
      'm114',
      'm116',
      'm118',
      'm120',
    ]);
  });

  it('Lücke ohne lastU vor der ersten Nachricht mit T > from; sync danach setzt neu auf (mit Lücke)', async () => {
    const m = new Mem();
    m.snapsAll.push({ kind: 'start', s: snapOf(T0, 100, BASE) });
    const a = msgs(T0 + 100, 3, 100); // u 102, 104, 106 bei T0+100…300
    const b = msgs(T0 + 5_000, 2, 200); // u 202, 204 nach dem Neuaufsetzen
    m.blocksAll.push({ T: a[0]!.T, msgs: a }, { T: b[0]!.T, msgs: b });
    m.gapsAll.push({
      stream: 'book',
      from: T0 + 250,
      to: T0 + 4_000,
      reason: 'ws_down',
      lastU: null,
    });
    m.snapsAll.push({ kind: 'sync', s: snapOf(T0 + 4_000, 200, BASE) });
    const { ev, stats } = await collect(m, T0, T0 + 10_000);
    expect(kinds(ev)).toEqual(['r100', 'm102', 'm104', 'invalid', 'r200!', 'm202', 'm204']);
    expect(stats.orphanMsgs).toBe(1); // u 106 nach der Lücke, vor dem Neuaufsetzen
  });

  it('unentdeckte Lücke (pu springt): ungültig bis zum nächsten Schnappschuss', async () => {
    const m = new Mem();
    m.snapsAll.push({ kind: 'start', s: snapOf(T0, 100, BASE) });
    const a = msgs(T0 + 100, 2, 100);
    const b = msgs(T0 + 400, 2, 150); // pu 150 ≠ 104
    m.blocksAll.push({ T: a[0]!.T, msgs: a }, { T: b[0]!.T, msgs: b });
    m.snapsAll.push({ kind: 'periodic', s: snapOf(T0 + 450, 152, BASE) });
    const { ev, stats } = await collect(m, T0, T0 + 10_000);
    expect(stats.undetectedGaps).toBe(1);
    expect(kinds(ev)).toEqual(['r100', 'm102', 'm104', 'invalid', 'r152!', 'm154']);
  });

  it('REST-Probe: Stufen der Nachricht, deren Spanne L enthält, ausgenommen; echte Abweichung gekennzeichnet', async () => {
    const mk = (restBid: number) => {
      const m = new Mem();
      m.snapsAll.push({ kind: 'start', s: snapOf(T0, 100, BASE) });
      const ms = msgs(T0 + 100, 4, 100); // u 102 … 108
      m.blocksAll.push({ T: ms[0]!.T, msgs: ms });
      // L = 105 liegt zwischen u 104 und 106: die Bid-Stufe (ändert sich in u 106) wird nicht verglichen
      const rest = snapOf(T0 + 250, 105, [L(1, 9_000_000, restBid), L(2, 9_000_010, 10)]);
      m.snapsAll.push({ kind: 'rest', s: rest });
      return m;
    };
    const ok = await collect(mk(12345), T0, T0 + 10_000);
    expect([ok.stats.restChecked, ok.stats.restMismatches]).toEqual([1, 0]);
    // Angebot im REST-Stand anders → Abweichung
    const m2 = mk(1);
    m2.snapsAll[1]!.s.levels[1] = L(2, 9_000_010, 7);
    const bad = await collect(m2, T0, T0 + 10_000);
    expect(bad.stats.restMismatches).toBe(1);
    expect(bad.stats.badRanges).toEqual([{ from: T0, to: T0 + 250, reason: 'rest_mismatch' }]);
    expect(kinds(bad.ev)).toContain('invalid');
  });

  it('WindowedBook der Probe bleibt gleich der Engine-Sicht (Schnappschuss nach Nachrichten)', () => {
    const wb = new WindowedBook();
    wb.load(snapOf(T0, 100, BASE));
    for (const x of msgs(T0 + 100, 3, 100)) wb.apply(x);
    expect(wb.levels()).toEqual([L(1, 9_000_000, 13), BASE[1]]);
  });
});

describe('Arbeitsverzeichnis', () => {
  it('räumt alte Zwischendateien und alte nachgeladene ZIPs, lässt frische liegen', () => {
    const d = mkdtempSync(join(tmpdir(), 'refill-work-'));
    const sub = join(d, 'raw/binance-vision/futures/um/daily/aggTrades/BTCUSDT');
    mkdirSync(sub, { recursive: true });
    const now = Date.now();
    const files: [string, number][] = [
      [join(d, 'refill-BTCUSDT-2026-12-01-7.episodes.tsv'), now - 2 * 3_600_000],
      [join(d, 'refill-BTCUSDT-2026-12-01-8.episodes.tsv'), now - 60_000],
      [join(sub, 'BTCUSDT-aggTrades-2026-11-28.zip'), now - 5 * 86_400_000],
      [join(sub, 'BTCUSDT-aggTrades-2026-11-28.zip.CHECKSUM'), now - 5 * 86_400_000],
      [join(sub, 'BTCUSDT-aggTrades-2026-12-06.zip'), now - 3_600_000],
    ];
    for (const [f, t] of files) {
      writeFileSync(f, 'x');
      utimesSync(f, t / 1000, t / 1000);
    }
    expect(cleanWork(d, now)).toBe(3);
    expect(files.map(([f]) => existsSync(f))).toEqual([false, true, false, false, true]);
  });
});
