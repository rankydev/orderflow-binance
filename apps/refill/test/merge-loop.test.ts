// Der Batch speist die Engine über merge-loop.ts (Pull aus zwei Quellen), live soll der RefillMerger (Push mit
// Wasserstand) dienen. Beide müssen bitgleich dieselbe Ausgabe liefern – auch bei zufälliger Stückelung der
// Eingabe in den Merger. Dazu: fehlende Tradedatei am Tagesende → tail_open, D − 1 fehlt → Kennzeichen.
import {
  FLAG,
  RefillEngine,
  type EpisodeRow,
  type ProbeRow,
  type RefillBookEvent,
  type TradeIn,
} from '@orderflow/core/refill';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  BA,
  BB,
  baseLevels,
  cfg,
  D0,
  mulberry,
  run,
  Script,
  TICK,
  type In,
} from '../../../packages/core/test/refill-helpers.ts';
import { feed, type MissingRange } from '../src/merge-loop.ts';

function randomIn(seed: number, ms: number): In[] {
  const rnd = mulberry(seed);
  const s = new Script().reset(D0, baseLevels(40));
  for (let t = D0 + 100; t < D0 + ms; t += 100) {
    const side = rnd() < 0.5 ? 1 : 2;
    const px = side === 1 ? BB - Math.floor(rnd() * 4) * TICK : BA + Math.floor(rnd() * 4) * TICK;
    s.msg(t, [{ side: side as 1 | 2, px, q: rnd() < 0.15 ? 0 : 1 + Math.floor(rnd() * 80) }]);
    // Trades teils mit gleichem T wie die Buchnachricht, teils dazwischen
    const n = Math.floor(rnd() * 3);
    for (let i = 0; i < n; i++) {
      const T = t + (rnd() < 0.4 ? 0 : Math.floor(rnd() * 99));
      if (rnd() < 0.5) s.buy(T, BA + Math.floor(rnd() * 3) * TICK, 1 + Math.floor(rnd() * 30));
      else s.sell(T, BB - Math.floor(rnd() * 3) * TICK, 1 + Math.floor(rnd() * 30));
    }
  }
  return s.build();
}

async function* it_<T>(a: T[]): AsyncGenerator<T> {
  for (const x of a) yield x;
}

async function viaFeed(
  ev: In[],
  c: ReturnType<typeof cfg>,
  endT: number,
  missing: MissingRange[] = [],
) {
  const episodes: EpisodeRow[] = [];
  const probes: ProbeRow[] = [];
  let ended = 0;
  const eng = new RefillEngine(
    { ...c, onEnded: () => ended++ },
    { episode: (r) => episodes.push(r), probe: (r) => probes.push(r) },
  );
  const books = ev.filter((x): x is { b: RefillBookEvent } => 'b' in x).map((x) => x.b);
  const trades = ev.filter((x): x is { t: TradeIn } => 't' in x).map((x) => x.t);
  const e = await feed(
    eng,
    it_(books)[Symbol.asyncIterator](),
    it_(trades)[Symbol.asyncIterator](),
    {
      to: endT,
      dayStart: c.dayStart,
      missing,
    },
  );
  const res = eng.finish(e);
  return { episodes, probes, res, ended };
}

describe('merge-loop (Batch) = RefillMerger (live)', () => {
  it('bitgleiche Ausgabe auf zufälligen Strömen, Merger mit zufälliger Stückelung', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 1e9 }),
        fc.integer({ min: 1, max: 1e9 }),
        async (seed, cs) => {
          const ev = randomIn(seed, 30_000);
          const c = cfg({ minNotional: 5e7, probes: true, dayEnd: D0 + 40_000 });
          const a = await viaFeed(ev, c, D0 + 200_000);
          const b = run(ev, c, D0 + 200_000, mulberry(cs));
          expect(JSON.stringify(a)).toBe(JSON.stringify(b));
          expect(a.episodes.length).toBeGreaterThan(0);
        },
      ),
      { numRuns: 20 },
    );
  });

  it('fehlende Trades: Tagesende → Rechnung endet dort (tail_open); Vortag fehlt → Kennzeichen am Tagesbeginn', async () => {
    const day0 = D0 + 3_600_000;
    const s = new Script().reset(D0, baseLevels(500)).pulse(D0 + 50, day0 + 3_600_000 + 200_000);
    s.buy(day0 + 10_000, BA, 5).buy(day0 + 3_600_000 - 500, BA, 5);
    const c = cfg({ minNotional: 0, dayStart: day0, dayEnd: day0 + 3_600_000 });
    const out = await viaFeed(s.build(), c, day0 + 3_600_000 + 120_000, [
      { from: D0, to: day0 }, // „Vortag" fehlt
      { from: day0 + 3_600_000, to: day0 + 3_600_000 + 120_000 }, // Folgetag fehlt
    ]);
    const [first, last] = out.episodes;
    expect(first!.flags & FLAG.GAP_DETECTOR).toBe(FLAG.GAP_DETECTOR);
    expect(first!.flags & FLAG.LOOKBACK_SHORT).toBe(FLAG.LOOKBACK_SHORT);
    expect(last!.flags & FLAG.TAIL_OPEN).toBe(FLAG.TAIL_OPEN);
    expect(out.res.gaps.map((g) => g.reason)).toEqual(['tail_open']);
  });
});
