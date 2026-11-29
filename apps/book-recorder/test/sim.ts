// Synthetischer Markt für Tests: wahres Buch, Diff-Ereignisse mit U/u/pu, REST-Schnappschüsse mit
// begrenzter Tiefe (wie Binance: höchstens `depth` Stufen je Seite). Deterministisch über einen Seed.
import { ASK, BID, type Level } from '@orderflow/core';
import type { DepthEvent, DepthSnapshot } from '../src/sync.ts';

export function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4_294_967_296;
  };
}

export class Market {
  readonly bids = new Map<number, number>();
  readonly asks = new Map<number, number>();
  mid: number;
  u = 1000;
  T: number;
  readonly tick: number;
  private readonly r: () => number;

  constructor(seed: number, mid = 6_000_000, T = 1_795_000_000_000, tick = 10) {
    this.r = rng(seed);
    this.mid = mid;
    this.T = T;
    this.tick = tick;
    for (let i = 1; i <= 2000; i++) {
      if (this.r() < 0.7) this.bids.set(mid - i * tick, 1 + Math.floor(this.r() * 50));
      if (this.r() < 0.7) this.asks.set(mid + i * tick, 1 + Math.floor(this.r() * 50));
    }
  }

  /** Nächstes Ereignis (dtMs später); bewegt den Mittelpreis gelegentlich. */
  next(dtMs = 100, drift = 0): DepthEvent {
    const r = this.r;
    this.T += dtMs;
    const U = this.u + 1;
    this.u += 1 + Math.floor(r() * 30);
    const pu = U - 1;
    const ch = new Map<string, Level>();
    const set = (side: 1 | 2, px: number, q: number) => {
      (side === BID ? this.bids : this.asks)[q ? 'set' : 'delete'](px, q);
      ch.set(`${side}|${px}`, { side, px, q });
    };
    if (drift) {
      this.mid += drift * this.tick;
      for (const [p] of [...this.bids]) if (p >= this.mid) set(BID, p, 0);
      for (const [p] of [...this.asks]) if (p <= this.mid) set(ASK, p, 0);
    }
    const n = 1 + Math.floor(r() * 25);
    for (let i = 0; i < n; i++) {
      const side = r() < 0.5 ? BID : ASK;
      const far = r() < 0.1;
      const k = 1 + Math.floor(r() * (far ? 6000 : 400));
      const px = side === BID ? this.mid - k * this.tick : this.mid + k * this.tick;
      if (px <= 0) continue;
      set(side, px, r() < 0.25 ? 0 : 1 + Math.floor(r() * 80));
    }
    return { E: this.T + 2, T: this.T, U, u: this.u, pu, levels: [...ch.values()] };
  }

  snapshot(depth = 300): DepthSnapshot {
    const b = [...this.bids].sort((x, y) => y[0] - x[0]).slice(0, depth);
    const a = [...this.asks].sort((x, y) => x[0] - y[0]).slice(0, depth);
    return {
      lastUpdateId: this.u,
      T: this.T,
      bids: b.map(([px, q]) => ({ side: BID, px, q })),
      asks: a.map(([px, q]) => ({ side: ASK, px, q })),
    };
  }
}
