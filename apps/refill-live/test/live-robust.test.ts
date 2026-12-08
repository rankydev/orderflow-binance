// Korrektur nach Review (B2, B3, S1, S3, T4): Leseprotokoll mit Rückschau gegen späte Zeilen außerhalb der
// Schreibreihenfolge, doppelte Lieferungen, Tageswechsel mit DB-Ausfall über 23:25, Trades-Stillstand ohne
// Lebenszeichen, Rückstau, Abbruch mitten im Block. Maßstab: gleich der Nachrechnung oder gekennzeichnet – nie still.
import { describe, expect, it } from 'vitest';
import { INVALID_MASK } from '@orderflow/core/refill';
import type { BookTables } from '../src/db-source.ts';
import { batchDay, liveDays } from './harness.ts';
import { synth } from './synth.ts';

const D = '2026-12-03';
const D0 = Date.parse(`${D}T00:00:00Z`);
const MIN = 60_000;
const key = (x: string) => x.split('\t').slice(1, 4).join('|');
const flags = (x: string) => Number(x.split('\t').at(-2));

/** abweichende live-Zeilen ohne Kennzeichen und Batch-Zeilen, die live fehlen (still) */
function silent(b: string[], l: string[]) {
  const bm = new Map(b.map((x) => [key(x), x]));
  const lm = new Map(l.map((x) => [key(x), x]));
  let diff = 0;
  let quiet = 0;
  for (const [k, x] of lm) {
    const y = bm.get(k);
    if (y === x) continue;
    diff++;
    if (!(flags(x) & INVALID_MASK)) quiet++;
  }
  for (const k of bm.keys()) if (!lm.has(k)) diff++;
  return { diff, quiet };
}

describe('Leseprotokoll (B2)', () => {
  const s = synth({
    seed: 31,
    from: D0 - 40 * MIN,
    to: D0 + 40 * MIN,
    restEveryMs: 120_000,
    restMismatchAt: [D0 + 12 * MIN],
  });

  it('REST-Probe erst nach späteren Schnappschüssen festgeschrieben: mit Rückschau gleich bzw. gekennzeichnet; reiner Cursor verliert sie (Gegenprobe)', async () => {
    const b = await batchDay(s, D);
    expect(b.r.book.restMismatches).toBe(1);
    const vis = { restLateFrac: 1, restLateMs: [65_000, 70_000] as [number, number] };
    const good = await liveDays(s, D, { seed: 3, vis });
    const g = good.days.get(D)!;
    expect(g.r.book.restMismatches).toBe(1);
    const sg = silent(b.episodes, g.episodes);
    expect(sg.quiet).toBe(0);
    // Gegenprobe: Cursor ohne Rückschau für Schnappschüsse (wie „u > letztes u") – die Probe geht verloren
    const naive = await liveDays(s, D, { seed: 3, vis, db: { snapLookbackMs: 0 } });
    const n = naive.days.get(D)!;
    expect(n.r.book.restMismatches).toBe(0);
    expect(silent(b.episodes, n.episodes).quiet).toBeGreaterThan(0);
  }, 60_000);

  it('doppelt gelieferte Zeilen (Blöcke, Schnappschüsse) ändern nichts', async () => {
    const b = await batchDay(s, D);
    let n = 0;
    const dup = (t: BookTables): BookTables => ({
      writeMark: () => t.writeMark(),
      snapBefore: (x) => t.snapBefore(x),
      get exhausted() {
        return !!t.exhausted;
      },
      async read(q) {
        const r = await t.read(q);
        // jede dritte Lesung liefert alles doppelt (zweite Sicherung im Automaten)
        if (++n % 3 === 0)
          return { diffs: [...r.diffs, ...r.diffs], snaps: [...r.snaps, ...r.snaps], gaps: r.gaps };
        return r;
      },
    });
    const { days } = await liveDays(s, D, {
      seed: 4,
      wrapTables: dup,
      db: { diffLookbackMs: 0, snapLookbackMs: 0 },
    });
    const l = days.get(D)!;
    expect(n).toBeGreaterThan(10);
    expect(l.episodes).toEqual(b.episodes);
    expect(l.probes).toEqual(b.probes);
  }, 60_000);
});

describe('Tageswechsel (B3)', () => {
  it('DB-Ausfall über 23:25: Strang D + 1 bekommt alle Trades (Ring hält ab Strangbeginn), beide Tage gleich', async () => {
    const D1 = D0 + 86_400_000;
    const day1 = '2026-12-04';
    const liveTo = D1 - 50 * MIN;
    const s = synth({ seed: 33, from: D1 - 90 * MIN, to: D1 + 25 * MIN });
    const b0 = await batchDay(s, D, liveTo);
    const b1 = await batchDay(s, day1);
    for (const outage of [5, 15]) {
      const { days, det } = await liveDays(s, D, {
        seed: 12,
        liveTo,
        lastDay: day1,
        vis: { outages: [{ from: D1 - 40 * MIN, to: D1 - (40 - outage) * MIN }] },
      });
      expect(det.stats.rolloverTradeGaps).toBe(0);
      expect(days.get(D)!.episodes).toEqual(b0.episodes);
      expect(days.get(day1)!.episodes).toEqual(b1.episodes);
      expect(days.get(day1)!.hours).toEqual(b1.hours);
    }
  }, 120_000);
});

describe('Stillstand, Rückstau, Abbruch (S1, S3, T4)', () => {
  const s = synth({ seed: 34, from: D0 - 40 * MIN, to: D0 + 60 * MIN });

  it('Spool angehalten (Health „nicht gesund"), Trades kommen 20 min später: trades_stall nach 5 min, gekennzeichnet, nie still', async () => {
    const b = await batchDay(s, D);
    const stopFrom = D0 + 10 * MIN;
    const stopTo = D0 + 30 * MIN;
    const { days, det } = await liveDays(s, D, {
      seed: 13,
      stallMs: 5 * MIN,
      health: { notOk: [{ from: stopFrom, to: stopTo }] },
      tradeLag: (t) => (t.T >= stopFrom && t.T < stopTo ? stopTo - t.T + 500 : 300),
    });
    const l = days.get(D)!;
    expect(l.r.live.stalls).toBeGreaterThan(0);
    expect(l.r.revocations.some((r) => r.reason === 'trades_stall')).toBe(true);
    expect(silent(b.episodes, l.episodes).quiet).toBe(0);
    // ohne Stillstandsregel wüchse der Puffer über die ganze Pause; so bleibt er begrenzt
    expect(det.stats.maxBuffered).toBeLessThan(5 * 60 * 3 * 20);
  }, 60_000);

  it('Rückstau: Buch hängt (DB-Ausfall), Spool-Lesen pausiert ab Puffergrenze, Ergebnis gleich', async () => {
    const b = await batchDay(s, D);
    const { days, det } = await liveDays(s, D, {
      seed: 14,
      maxBuffered: 500,
      vis: { outages: [{ from: D0 + 5 * MIN, to: D0 + 15 * MIN }] },
    });
    expect(det.stats.backpressurePolls).toBeGreaterThan(0);
    expect(days.get(D)!.episodes).toEqual(b.episodes);
  }, 60_000);

  it('Abbruch mitten im Block (offener Block verloren, Lücke crash beim Neustart): Live = Batch', async () => {
    const s2 = synth({ seed: 35, from: D0 - 40 * MIN, to: D0 + 40 * MIN });
    const i = s2.x.diffs.findIndex((d) => d.ts >= D0 + 12 * MIN);
    const lost = s2.x.diffs[i]!;
    s2.x.diffs.splice(i, 1);
    s2.x.gaps.push({
      stream: 'book',
      from: lost.ts,
      to: lost.tLast + 2_000,
      reason: 'crash',
      detail: null,
      lastU: null,
    });
    const b = await batchDay(s2, D);
    expect(b.r.book.undetectedGaps + b.r.book.invalidations).toBeGreaterThan(0);
    const { days } = await liveDays(s2, D, { seed: 15 });
    const l = days.get(D)!;
    expect(l.episodes).toEqual(b.episodes);
    expect(l.probes).toEqual(b.probes);
  }, 60_000);
});

describe('Vergleich: Abdeckung durch live gemeldete Zeiträume (Review N2)', () => {
  it('stufenbezogener Zeitraum deckt nur Seite und Stufe (± ticks), Zeitraum ohne Stufe alles', async () => {
    const { rangeCovers } = await import('../src/replay/compare.ts');
    const lvl = { from: 1_000, to: 2_000_000, side: 1, px: 500, ticks: 2 };
    expect(rangeCovers(lvl, 10_000, 20_000, 1, 502, 0)).toBe(true);
    expect(rangeCovers(lvl, 10_000, 20_000, 1, 503, 0)).toBe(false);
    expect(rangeCovers(lvl, 10_000, 20_000, 2, 500, 0)).toBe(false);
    expect(rangeCovers(lvl, 2_000_001, 2_000_010, 1, 500, 0)).toBe(false);
    const all = { from: 1_000, to: 2_000 };
    expect(rangeCovers(all, 2_500, 3_000, 2, 9_999, 600)).toBe(true);
    expect(rangeCovers(all, 3_000, 3_100, 2, 9_999, 600)).toBe(false);
  });
});
