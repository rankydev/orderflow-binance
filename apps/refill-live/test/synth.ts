// Künstliche Rohdaten für die Tests des Live-Pfads: Buch (Blöcke, Schnappschüsse periodic/rest/sync, Lücken) im
// Format der Exporte (BookExport, gepackt wie der Recorder) und aggTrades – deterministisch aus einem Startwert.
import {
  encodeBookBlock,
  encodeBookSnapshot,
  packBook,
  WindowedBook,
  type BookMsg,
  type BookSnapshot,
  type Level,
} from '@orderflow/core';
import type { TradeIn } from '@orderflow/core/refill';
import type { BookExport, DiffRow, GapRow, SnapRow } from '../src/replay/export-data.ts';
import { mulberry } from '../src/replay/sim-book.ts';

export const TICK = 10;
export const BB = 9_000_000;
export const BA = 9_000_010;
export const WIN = { lo: 8_900_000, hi: 9_100_000 };
export const COV = { bidLo: 8_950_000, askHi: 9_050_000 };

export interface SynthOptions {
  seed: number;
  from: number;
  to: number;
  msgEveryMs?: number;
  blockMs?: number;
  snapEveryMs?: number;
  restEveryMs?: number;
  tradeEveryMs?: number;
  /** REST-Proben ab diesem Zeitpunkt mit falscher Menge (Abweichung) */
  restMismatchAt?: number[];
  /** Verbindungsverlust (book-Lücke mit lastU) und Neusynchronisation 3 s später */
  bookGapAt?: number[];
  /** window_mismatch (diff-Lücke ab dem letzten Schnappschuss bis jetzt) */
  windowMismatchAt?: number[];
  /** aggIds überspringen */
  tradeJumpAt?: number[];
}

export interface Synth {
  x: BookExport;
  trades: TradeIn[];
  /** Buchzustand je u (nur für Proben) */
  msgs: BookMsg[];
}

export function synth(o: SynthOptions): Synth {
  const rnd = mulberry(o.seed);
  const msgEvery = o.msgEveryMs ?? 400;
  const blockMs = o.blockMs ?? 10_000;
  const snapEvery = o.snapEveryMs ?? 60_000;
  const restEvery = o.restEveryMs ?? 300_000;
  const tradeEvery = o.tradeEveryMs ?? 250;
  const levels: Level[] = [];
  for (let i = 0; i < 30; i++) {
    levels.push({ side: 1, px: BB - i * TICK, q: 20 + Math.floor(rnd() * 80) });
    levels.push({ side: 2, px: BA + i * TICK, q: 20 + Math.floor(rnd() * 80) });
  }
  const book = new WindowedBook();
  let u = 1_000_000;
  const snapOf = (T: number): BookSnapshot => ({
    T,
    u,
    window: { ...WIN },
    coverage: { ...COV },
    levels: book.levels(),
  });
  book.load({ T: o.from, u, window: { ...WIN }, coverage: { ...COV }, levels });
  const snaps: SnapRow[] = [];
  const gaps: GapRow[] = [];
  const diffs: DiffRow[] = [];
  const datas: Uint8Array[] = [];
  const all: BookMsg[] = [];
  const pushSnap = (kind: string, s: BookSnapshot) =>
    snaps.push({ ts: s.T, u: s.u, kind, data: packBook(encodeBookSnapshot(s, TICK)) });
  pushSnap('start', snapOf(o.from));
  let block: BookMsg[] = [];
  let blockStart = o.from - (o.from % blockMs);
  const flush = () => {
    if (!block.length) return;
    const data = packBook(encodeBookBlock(block, TICK));
    diffs.push({
      ts: block[0]!.T,
      uFirst: block[0]!.u,
      uLast: block[block.length - 1]!.u,
      tLast: block[block.length - 1]!.T,
      nMsg: block.length,
      off: datas.length,
      len: data.length,
    });
    datas.push(data);
    block = [];
  };
  let nextSnap = o.from + snapEvery;
  let nextRest = o.from + restEvery / 2;
  let lastSnapT = o.from;
  const bookGaps = [...(o.bookGapAt ?? [])].sort((a, b) => a - b);
  const wm = [...(o.windowMismatchAt ?? [])].sort((a, b) => a - b);
  let down = -1;
  for (let T = o.from + msgEvery; T < o.to; T += msgEvery) {
    if (down >= 0 && T < down) continue;
    if (down >= 0 && T >= down) {
      // Neusynchronisation: sync-Schnappschuss (u springt)
      down = -1;
      u += 1000;
      blockStart = T - (T % blockMs);
      const s = snapOf(T);
      pushSnap('sync', s);
      lastSnapT = T;
    }
    if (bookGaps.length && T >= bookGaps[0]!) {
      const g = bookGaps.shift()!;
      flush();
      gaps.push({
        stream: 'book',
        from: g,
        to: g + 3_000,
        reason: 'ws_down',
        detail: { lastU: u },
        lastU: u,
      });
      down = g + 3_000;
      continue;
    }
    if (T >= blockStart + blockMs) {
      flush();
      blockStart = T - (T % blockMs);
    }
    const side = rnd() < 0.5 ? 1 : 2;
    const i = Math.floor(rnd() * 30);
    const px = side === 1 ? BB - i * TICK : BA + i * TICK;
    const q = rnd() < 0.1 ? 0 : 1 + Math.floor(rnd() * 150);
    const pu = u;
    u += 1 + Math.floor(rnd() * 3);
    const m: BookMsg = {
      T,
      u,
      pu,
      diffs: [{ side, px, q }],
      window: null,
      entries: [],
      aux: false,
    };
    book.apply(m);
    block.push(m);
    all.push(m);
    if (wm.length && T >= wm[0]!) {
      wm.shift();
      gaps.push({
        stream: 'diff',
        from: lastSnapT,
        to: T,
        reason: 'window_mismatch',
        detail: { reason: 'check_extra', levels: 1 },
        lastU: null,
      });
    }
    if (T >= nextSnap) {
      flush();
      blockStart = T - (T % blockMs);
      pushSnap('periodic', snapOf(T));
      lastSnapT = T;
      nextSnap += snapEvery;
    }
    if (T >= nextRest) {
      nextRest += restEvery;
      const s = snapOf(T);
      const bad = (o.restMismatchAt ?? []).some((t) => T >= t && T < t + restEvery);
      if (bad && s.levels.length) s.levels[0] = { ...s.levels[0]!, q: s.levels[0]!.q + 7 };
      // REST-Stand mit T leicht danach (Antwortzeit); u = L
      pushSnap('rest', { ...s, T: T + 30 });
    }
  }
  flush();
  // Trades: Rauschen an den besten Preisen, alle ~20 s ein Angriff an einer Stufe (Episode ≥ F)
  const trades: TradeIn[] = [];
  let a = 5_000_000;
  const jumps = [...(o.tradeJumpAt ?? [])].sort((x, y) => x - y);
  let nextBurst = o.from + 5_000;
  for (let T = o.from + 7; T < o.to; T += tradeEvery) {
    if (jumps.length && T >= jumps[0]!) {
      jumps.shift();
      a += 5;
    }
    const buy = rnd() < 0.5;
    const k = Math.floor(rnd() * 3);
    trades.push({
      a: a++,
      px: buy ? BA + k * TICK : BB - k * TICK,
      q: 1 + Math.floor(rnd() * 20),
      T,
      m: !buy,
    });
    if (T >= nextBurst) {
      nextBurst += 10_000 + Math.floor(rnd() * 20_000);
      const buy2 = rnd() < 0.5;
      const px = buy2 ? BA + Math.floor(rnd() * 2) * TICK : BB - Math.floor(rnd() * 2) * TICK;
      const n = 3 + Math.floor(rnd() * 6);
      for (let j = 0; j < n; j++)
        trades.push({ a: a++, px, q: 30 + Math.floor(rnd() * 60), T: T + 1 + j * 120, m: !buy2 });
      T += n * 120;
    }
  }
  trades.sort((x, y) => x.a - y.a);
  // T monoton nach aggId (wie die Börse)
  for (let i = 1; i < trades.length; i++)
    if (trades[i]!.T < trades[i - 1]!.T) trades[i] = { ...trades[i]!, T: trades[i - 1]!.T };
  snaps.sort((x, y) => x.ts - y.ts || x.u - y.u || x.kind.localeCompare(y.kind));
  return {
    x: {
      symId: 1,
      diffs,
      snaps,
      gaps,
      block: (d) => datas[d.off]!,
      close: () => {},
    },
    trades,
    msgs: all,
  };
}
