// Hilfen für die Refill-Tests: konstruierte Bücher und Trades, Lauf über den Merger mit wählbarer Stückelung.
import type { BookSnapshot, Level } from '../src/book/index.ts';
import {
  RefillEngine,
  RefillMerger,
  type EpisodeRow,
  type ProbeRow,
  type RefillBookEvent,
  type RefillConfig,
  type RefillDayResult,
  type TradeIn,
} from '../src/refill/index.ts';

export const D0 = Date.UTC(2026, 11, 3);
export const TICK = 10;
/** bestes Gebot / Angebot der Grundaufstellung */
export const BB = 9_000_000;
export const BA = 9_000_010;
export const WIN = { lo: 8_910_000, hi: 9_090_000 };
export const COV = { bidLo: 0, askHi: Number.MAX_SAFE_INTEGER };

export type In = { b: RefillBookEvent } | { t: TradeIn };

export function snap(T: number, u: number, levels: Level[], cov = COV): BookSnapshot {
  return { T, u, window: { ...WIN }, coverage: { ...cov }, levels };
}

/** Grundbuch: 20 Stufen je Seite mit Menge q (Lots). */
export function baseLevels(q = 50): Level[] {
  const l: Level[] = [];
  for (let i = 0; i < 20; i++) {
    l.push({ side: 1, px: BB - i * TICK, q });
    l.push({ side: 2, px: BA + i * TICK, q });
  }
  return l;
}

type Raw =
  | { T: number; k: 'reset'; levels: Level[]; gap: boolean; cov: typeof COV }
  | { T: number; k: 'msg'; diffs: Level[] }
  | { T: number; k: 'invalid' }
  | { T: number; k: 'trade'; t: TradeIn };

/** Szenario: Buchnachrichten und Trades in beliebiger Folge notieren; build() ordnet nach T und vergibt u. */
export class Script {
  private readonly raw: Raw[] = [];
  private a = 1;

  reset(T: number, levels: Level[] = baseLevels(), gap = false, cov = COV): this {
    this.raw.push({ T, k: 'reset', levels, gap, cov });
    return this;
  }

  msg(T: number, diffs: Level[]): this {
    this.raw.push({ T, k: 'msg', diffs });
    return this;
  }

  /** Herzschlag: alle 100 ms eine Nachricht, die eine ferne Stufe ändert (wie der echte 100-ms-Takt). */
  pulse(from: number, to: number): this {
    let q = 1;
    for (let T = from; T < to; T += 100)
      this.msg(T, [{ side: 1, px: BB - 19 * TICK, q: (q = q === 1 ? 2 : 1) }]);
    return this;
  }

  /** Kauf (Angriff auf Ask) bzw. Verkauf (Angriff auf Bid) */
  buy(T: number, px: number, q: number): this {
    this.raw.push({ T, k: 'trade', t: { a: this.a++, px, q, T, m: false } });
    return this;
  }

  sell(T: number, px: number, q: number): this {
    this.raw.push({ T, k: 'trade', t: { a: this.a++, px, q, T, m: true } });
    return this;
  }

  /** aggId überspringen (Trade-Lücke) */
  skipIds(n: number): this {
    this.a += n;
    return this;
  }

  invalid(T: number): this {
    this.raw.push({ T, k: 'invalid' });
    return this;
  }

  build(): In[] {
    const r = this.raw.map((x, i) => ({ x, i }));
    // Buch vor Trade bei gleichem T; innerhalb der Art Reihenfolge des Notierens
    r.sort(
      (p, q) =>
        p.x.T - q.x.T || (p.x.k === 'trade' ? 1 : 0) - (q.x.k === 'trade' ? 1 : 0) || p.i - q.i,
    );
    let u = 1000;
    const out: In[] = [];
    for (const { x } of r) {
      if (x.k === 'trade') out.push({ t: x.t });
      else if (x.k === 'reset')
        out.push({ b: { k: 'reset', snap: snap(x.T, u, x.levels, x.cov), gap: x.gap } });
      else if (x.k === 'invalid') out.push({ b: { k: 'invalid', T: x.T, reason: 'test' } });
      else {
        const pu = u;
        u += 3;
        out.push({
          b: {
            k: 'msg',
            m: { T: x.T, u, pu, diffs: x.diffs, window: null, entries: [], aux: false },
          },
        });
      }
    }
    return out;
  }
}

export interface RunOut {
  episodes: EpisodeRow[];
  probes: ProbeRow[];
  res: RefillDayResult;
  ended: number;
}

export function cfg(over: Partial<RefillConfig> = {}): RefillConfig {
  return {
    symId: 1,
    tickPx: TICK,
    minNotional: 1e6, // 10 USDT bei 10^5 je USDT
    dayStart: D0,
    dayEnd: D0 + 3_600_000,
    dayIndex: Math.floor(D0 / 86_400_000),
    probes: false,
    ...over,
  };
}

/**
 * Lauf: Buch- und Tradeereignisse getrennt in den Merger, in Stücken der Größe chunk (bzw. zufällig verschränkt
 * über rnd), Ende bei endT.
 */
export function run(events: In[], c: RefillConfig, endT: number, rnd?: () => number): RunOut {
  const episodes: EpisodeRow[] = [];
  const probes: ProbeRow[] = [];
  let ended = 0;
  const eng = new RefillEngine(
    { ...c, onEnded: () => ended++ },
    { episode: (r) => episodes.push(r), probe: (r) => probes.push(r) },
  );
  const mg = new RefillMerger(eng);
  const books = events.filter((x): x is { b: RefillBookEvent } => 'b' in x).map((x) => x.b);
  const trades = events.filter((x): x is { t: TradeIn } => 't' in x).map((x) => x.t);
  let i = 0;
  let j = 0;
  while (i < books.length || j < trades.length) {
    const pickBook = j >= trades.length || (i < books.length && (rnd ? rnd() < 0.5 : true));
    const n = rnd ? 1 + Math.floor(rnd() * 7) : Infinity;
    if (pickBook) for (let k = 0; k < n && i < books.length; k++) mg.pushBook(books[i++]!);
    else for (let k = 0; k < n && j < trades.length; k++) mg.pushTrade(trades[j++]!);
  }
  mg.advanceBook(endT);
  mg.advanceTrades(endT);
  const res = eng.finish(endT);
  return { episodes, probes, res, ended };
}

export function mulberry(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
