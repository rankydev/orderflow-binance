// Detektor je Symbol (Dienst refill-detector, Konzept §3.1/§3.4): liest Buchzeilen über eine `BookSource` (Server:
// DB, eine Transaktion je Lesung – folgt in R4a-Server; hier: Wiedergabe aus den Exporten) und Trades über einen
// `TradeFeed` (Spool-Leser bzw. Vision-Dateien in der Wiedergabe), dekodiert jeden Block einmal und verteilt beides
// auf die Tages-Stränge (je UTC-Tag ein DayPipeline; um Mitternacht ≈ 37 min zwei).
//
// Tageswechsel: Der Strang für D + 1 entsteht, sobald Buchdaten mit ts > D + 1 − 35 min sichtbar sind (dann ist der
// letzte Schnappschuss ≤ diesem Zeitpunkt bekannt). Er bekommt aus den Ringpuffern (Buch 15 min gepackt, Trades 2 min) die
// Zeilen ab seinem Startschnappschuss − 60 s bzw. die Trades ab seinem Beginn; reicht der Ring nicht, liest er über
// `history` nach.
// Neustart: erster Strang ab dem Schnappschuss ≤ liveTo − 35 min, Ausgabe erst ab t0 ≥ liveTo (Konzept §3.4).
import type { SymbolSpec } from '@orderflow/core';
import { WARMUP_MS, type TradeIn } from '@orderflow/core/refill';
import {
  decodeDiff,
  type BookRows,
  type DiffIn,
  type GapRowIn,
  type SnapRowIn,
} from './book-automaton.ts';
import { DayPipeline, type DayResult, type DaySink } from './pipeline.ts';
import type { MissingRange } from '../../refill/src/merge-loop.ts';

const DAY = 86_400_000;
const HOUR = 3_600_000;

/** Buchzeilen (Server: Tabellen book_diff/book_snap/book_gap; Wiedergabe: Exporte). */
export interface BookSource {
  /** neuester Schnappschuss (nicht rest) mit ts ≤ t und ts > t − 6 h unter den sichtbaren Zeilen */
  snapBefore(t: number): Promise<SnapRowIn | null>;
  /** Lesezeiger: Zeilen mit ts ≥ fromTs (Start/Neustart); Lücken: alle mit to_ts offen oder ≥ fromTs */
  open(fromTs: number): Promise<void>;
  /** neu sichtbare Zeilen seit der letzten Lesung (eine Transaktion); null = nichts Neues */
  poll(): Promise<BookRows | null>;
  /** bereits gelesene Zeilen mit ts ≥ fromTs (Nachlesen für einen neuen Tages-Strang) */
  history(fromTs: number): Promise<BookRows>;
  /** Ende der Daten erreicht (nur Wiedergabe) */
  readonly exhausted?: boolean;
}

/** Trades eines Symbols, aufsteigend nach aggId (Spool-Leser bzw. Vision in der Wiedergabe). */
export interface TradeFeed {
  poll(now: number): TradeIn[];
  /** Wiedergabe: bis `until` sichtbare Trades asynchron vorlesen */
  prefetch?(until: number): Promise<void>;
  /**
   * Lebenszeichen: keine Trades mit T < Wert mehr zu erwarten (Spool: T(Buch) − 2 s, wenn die Recorder-Health
   * bzw. das andere Symbol Fortschritt zeigt; Wiedergabe: aus dem Wiedergabemodell); −∞ = keine Aussage.
   */
  horizon(now: number, bookT: number): number;
}

export interface DetectorOptions {
  spec: SymbolSpec;
  minUsdt: number;
  book: BookSource;
  /** gemeinsamer Tradestrom (Spool) – oder je Strang eigener (`tradeFeedFor`, Wiedergabe mit Vision) */
  trades?: TradeFeed;
  tradeFeedFor?: (p: { from: number; to: number; day: string }) => {
    feed: TradeFeed;
    missing: MissingRange[];
  };
  /** Ausgabe ab (Neustart) – erster Strang beginnt bei liveTo − 35 min */
  liveTo: number;
  /** letzter Tag, für den ein Strang angelegt wird (Wiedergabe); Standard unbegrenzt */
  lastDay?: string;
  sinkFor: (day: string) => DaySink;
  clock: () => number;
  onDone?: (r: DayResult) => void;
  lookbackMs?: number;
  /** Ringpuffer Buch (ms) */
  bookRingMs?: number;
  tradeRingMs?: number;
}

interface Strand {
  p: DayPipeline;
  feed: TradeFeed | null;
}

export interface DetectorStats {
  polls: number;
  emptyPolls: number;
  rows: number;
  blocks: number;
  decodeMs: number;
  historyReads: number;
  tradePolls: number;
  trades: number;
  maxRingBlocks: number;
  maxRingTrades: number;
}

export class Detector {
  readonly o: DetectorOptions;
  private strands: Strand[] = [];
  /** Ring der Blöcke gepackt (dekodiert wären es bei BTC ≈ 10× so viel) */
  private ringBlocks: DiffIn[] = [];
  private ringSnaps: SnapRowIn[] = [];
  /** alle gesehenen Lücken (klein; Zeilen mit späterem to_ts ersetzen frühere) */
  private gaps = new Map<string, GapRowIn>();
  private ringTrades: TradeIn[] = [];
  private maxBookTs = -Infinity;
  private bookT = -Infinity;
  private nextDay: number;
  readonly stats: DetectorStats = {
    polls: 0,
    emptyPolls: 0,
    rows: 0,
    blocks: 0,
    decodeMs: 0,
    historyReads: 0,
    tradePolls: 0,
    trades: 0,
    maxRingBlocks: 0,
    maxRingTrades: 0,
  };
  readonly results: DayResult[] = [];
  private started = false;

  constructor(o: DetectorOptions) {
    this.o = o;
    this.nextDay = Math.floor(o.liveTo / DAY) * DAY;
  }

  get pipelines(): readonly DayPipeline[] {
    return this.strands.map((s) => s.p);
  }

  /** Start: Schnappschuss ≤ liveTo − 35 min, Lesezeiger auf dessen T − 60 s. */
  async start(): Promise<void> {
    const day = this.nextDay;
    const from = this.o.liveTo - WARMUP_MS;
    const snap = await this.o.book.snapBefore(from);
    await this.o.book.open((snap ? snap.ts : from) - 60_000);
    this.addStrand(day, from, this.o.liveTo, snap, null);
    this.nextDay = day + DAY;
    this.started = true;
  }

  private addStrand(
    dayStart: number,
    from: number,
    emitFrom: number,
    snap: SnapRowIn | null,
    seed: BookRows | null,
  ): DayPipeline {
    const day = new Date(dayStart).toISOString().slice(0, 10);
    let feed: TradeFeed | null = null;
    let missing: MissingRange[] = [];
    if (this.o.tradeFeedFor) {
      const f = this.o.tradeFeedFor({ from, to: dayStart + DAY + 120_000, day });
      feed = f.feed;
      missing = f.missing;
    }
    const p = new DayPipeline({
      spec: this.o.spec,
      day,
      minUsdt: this.o.minUsdt,
      from,
      emitFrom,
      missing,
      sink: this.o.sinkFor(day),
      clock: this.o.clock,
      ...(this.o.lookbackMs !== undefined ? { lookbackMs: this.o.lookbackMs } : {}),
    });
    p.start(snap);
    this.strands.push({ p, feed });
    if (seed) {
      const blocks = seed.diffs.filter((d) => d.ts >= p.firstBlockFrom).map(decodeDiff);
      p.ingest(seed.snaps, seed.gaps, blocks);
    }
    if (!feed) p.trades(this.ringTrades.filter((t) => t.T >= from));
    return p;
  }

  /** Eine Buch-Lesung verarbeiten. */
  async pollBook(): Promise<boolean> {
    if (!this.started) await this.start();
    const rows = await this.o.book.poll();
    this.stats.polls++;
    if (!rows || (rows.diffs.length === 0 && rows.snaps.length === 0 && rows.gaps.length === 0)) {
      this.stats.emptyPolls++;
      this.checkExhausted();
      return false;
    }
    this.stats.rows += rows.diffs.length + rows.snaps.length + rows.gaps.length;
    const t = performance.now();
    const blocks = rows.diffs.map(decodeDiff);
    this.stats.decodeMs += performance.now() - t;
    this.stats.blocks += blocks.length;
    for (const g of rows.gaps) this.gaps.set(`${g.stream}|${g.from}`, g);
    for (const s of rows.snaps) this.maxBookTs = Math.max(this.maxBookTs, s.ts);
    for (const b of blocks) {
      this.maxBookTs = Math.max(this.maxBookTs, b.ts);
      const last = b.msgs[b.msgs.length - 1];
      if (last) this.bookT = Math.max(this.bookT, last.T);
    }
    // Ringe
    for (const d of rows.diffs) this.ringBlocks.push(d);
    for (const x of rows.snaps) this.ringSnaps.push(x);
    const ringMs = this.o.bookRingMs ?? 15 * 60_000;
    const cut = this.maxBookTs - ringMs;
    if (this.ringBlocks.length && this.ringBlocks[0]!.ts < cut)
      this.ringBlocks = this.ringBlocks.filter((b) => b.ts >= cut);
    if (this.ringSnaps.length > 1 && this.ringSnaps[0]!.ts < cut) {
      // Ring: Schnappschüsse ab cut, dazu der letzte nicht-rest davor (Startpunkt eines neuen Strangs)
      let lastNonRest: SnapRowIn | null = null;
      for (const s of this.ringSnaps) if (s.ts < cut && s.kind !== 'rest') lastNonRest = s;
      this.ringSnaps = [
        ...(lastNonRest ? [lastNonRest] : []),
        ...this.ringSnaps.filter((s) => s.ts >= cut),
      ];
    }
    this.stats.maxRingBlocks = Math.max(this.stats.maxRingBlocks, this.ringBlocks.length);
    for (const s of this.strands) {
      const fb = s.p.firstBlockFrom;
      s.p.ingest(
        rows.snaps,
        rows.gaps,
        blocks.filter((b) => b.ts >= fb),
      );
      if (this.maxBookTs >= s.p.bookTo) s.p.bookExhausted();
    }
    await this.rollover();
    this.reap();
    return true;
  }

  private checkExhausted(): void {
    if (!this.o.book.exhausted) return;
    for (const s of this.strands) s.p.bookExhausted();
    this.reap();
  }

  /** Neuen Tages-Strang anlegen, sobald Buchdaten nach seinem Beginn sichtbar sind. */
  private async rollover(): Promise<void> {
    for (;;) {
      const dayStart = this.nextDay;
      if (this.o.lastDay && dayStart > Date.parse(`${this.o.lastDay}T00:00:00Z`)) return;
      const from = dayStart - WARMUP_MS;
      if (!(this.maxBookTs > from)) return;
      // Startschnappschuss wie snapBefore(from): neuester nicht-rest mit ts ≤ from, ts > from − 6 h
      let snap: SnapRowIn | null = null;
      for (const s of this.ringSnaps)
        if (s.kind !== 'rest' && s.ts <= from && s.ts > from - 6 * HOUR)
          if (!snap || s.ts > snap.ts || (s.ts === snap.ts && s.u > snap.u)) snap = s;
      const need = (snap ? snap.ts : from) - 60_000;
      let seed: BookRows;
      if (this.ringBlocks.length && this.ringBlocks[0]!.ts <= need) {
        seed = {
          diffs: [],
          snaps: this.ringSnaps.filter((s) => s.ts >= (snap ? snap.ts : from)),
          gaps: [...this.gaps.values()],
        };
      } else {
        // Ring zu kurz (z. B. lange keine Schnappschüsse): aus der Quelle nachlesen
        this.stats.historyReads++;
        snap = await this.o.book.snapBefore(from);
        seed = await this.o.book.history((snap ? snap.ts : from) - 60_000);
        seed.gaps = [...this.gaps.values(), ...seed.gaps];
      }
      const p = this.addStrand(dayStart, from, dayStart, snap, seed.diffs.length ? seed : null);
      if (!seed.diffs.length) {
        // aus dem Ring: Metadaten, dann Blöcke ab t0 − 60 s
        p.ingest(
          seed.snaps,
          seed.gaps,
          this.ringBlocks.filter((b) => b.ts >= p.firstBlockFrom).map(decodeDiff),
        );
      }
      this.nextDay = dayStart + DAY;
    }
  }

  /** Trades lesen und verteilen; Lebenszeichen. */
  async pollTrades(now: number): Promise<void> {
    this.stats.tradePolls++;
    if (this.o.trades) {
      await this.o.trades.prefetch?.(now);
      const ts = this.o.trades.poll(now);
      this.stats.trades += ts.length;
      if (ts.length) {
        for (const t of ts) this.ringTrades.push(t);
        const cut = ts[ts.length - 1]!.T - (this.o.tradeRingMs ?? 2 * 60_000);
        if (this.ringTrades[0]!.T < cut) {
          let i = 0;
          while (i < this.ringTrades.length && this.ringTrades[i]!.T < cut) i++;
          this.ringTrades = this.ringTrades.slice(i);
        }
        this.stats.maxRingTrades = Math.max(this.stats.maxRingTrades, this.ringTrades.length);
      }
      const h = this.o.trades.horizon(now, this.bookT);
      for (const s of this.strands) {
        if (ts.length) s.p.trades(ts);
        if (h > -Infinity) s.p.advanceTrades(h);
      }
    } else {
      for (const s of this.strands) {
        if (!s.feed) continue;
        await s.feed.prefetch?.(now);
        const ts = s.feed.poll(now);
        this.stats.trades += ts.length;
        if (ts.length) s.p.trades(ts);
        const h = s.feed.horizon(now, this.bookT);
        if (h > -Infinity) s.p.advanceTrades(h);
      }
    }
    this.reap();
  }

  private reap(): void {
    const keep: Strand[] = [];
    for (const s of this.strands) {
      if (s.p.done) {
        const r = s.p.result();
        this.results.push(r);
        this.o.onDone?.(r);
      } else keep.push(s);
    }
    this.strands = keep;
  }

  get buffered(): number {
    return this.strands.reduce((a, s) => a + s.p.buffered, 0);
  }
}
