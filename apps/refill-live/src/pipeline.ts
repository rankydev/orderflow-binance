// Tages-Strang der Live-Erkennung: ein UTC-Tag eines Symbols wie die Nachrechnung (apps/refill/src/run-day.ts,
// merge-loop.ts), aber schrittweise gespeist: Buch-Automat (LiveBook) → RefillMerger (Wasserstand) → RefillEngine
// (alle drei Kernbausteine unverändert). Gleiche Grenzen wie runDay: Daten ab dem Schnappschuss ≤ dayStart − 35 min
// (bzw. bei Neustart ≤ liveTo − 35 min), Engine bis dayEnd + 2 min, Buch für die Probe nach dem Datenende bis
// + 15 min (PROBE_LOOKAHEAD_MS); Abbruchbedingung der Nachschau wie in runDay.
//
// Ausgabe über `DaySink` (Episoden/Stichproben in Börsenzeit-Reihenfolge der Engine) und `result()` (Stunden,
// Lücken, Probe-Zeiträume, Widerrufe), damit der Vergleich mit dem Batch dieselbe Nachbearbeitung anwenden kann.
import type { SymbolSpec } from '@orderflow/core';
import {
  bookEventT,
  FLAG,
  RefillEngine,
  RULE,
  RefillMerger,
  TAIL_MS,
  WARMUP_MS,
  type EpisodeRow,
  type GapRow,
  type HourRow,
  type ProbeRow,
  type RefillBookEvent,
  type RefillStats,
  type TradeIn,
} from '@orderflow/core/refill';
import { newBookStats, type BookSourceStats } from '../../refill/src/book-source.ts';
import type { MissingRange } from '../../refill/src/merge-loop.ts';
import { PROBE_LOOKAHEAD_MS } from '../../refill/src/run-day.ts';
import {
  LiveBook,
  newLiveBookStats,
  type DecodedBlock,
  type GapRowIn,
  type LiveBookStats,
  type SnapRowIn,
} from './book-automaton.ts';

const DAY = 86_400_000;

export interface DaySink {
  episode(r: EpisodeRow, emittedAt: number): void;
  probe(r: ProbeRow, emittedAt: number): void;
}

/** Nachträgliche Kennzeichnung bereits ausgegebener Zeilen (Konzept §3.2 Nr. 4: Widerruf). */
export interface Revocation {
  from: number;
  to: number;
  flag: number;
  reason: string;
  /** wie eine Lücke, die die Engine rechtzeitig gesehen hätte: auch die Stundenzähler (n_stored_invalid) */
  engineLike: boolean;
  /** nur Zeilen dieser Seite und Stufe (± ticks Preiseinheiten) mit t0 in [from, to] */
  side?: 1 | 2;
  px?: number;
  ticks?: number;
}

/** Widerruf an eine Liste hängen; überlappende gleicher Art (Grund, Flag, Seite, Stufe) zusammenfassen – auch für
 * nachträgliche Widerrufe abgeschlossener Tage (Review N3). */
export function addRevocation(list: Revocation[], r: Revocation): void {
  for (let i = list.length - 1; i >= Math.max(0, list.length - 50); i--) {
    const x = list[i]!;
    if (
      x.reason === r.reason &&
      x.flag === r.flag &&
      x.engineLike === r.engineLike &&
      x.side === r.side &&
      x.px === r.px &&
      r.from <= x.to &&
      r.to >= x.from
    ) {
      x.from = Math.min(x.from, r.from);
      x.to = Math.max(x.to, r.to);
      return;
    }
  }
  list.push(r);
}

export interface DayResult {
  symbol: string;
  day: string;
  from: number;
  emitFrom: number;
  dataEnd: number;
  hours: HourRow[];
  gaps: GapRow[];
  /** alle Zeiträume abweichender Proben (wie bstats.badRanges im Batch; nachträgliches UPDATE der Zeilen) */
  badRanges: { from: number; to: number; reason: string }[];
  revocations: Revocation[];
  engine: RefillStats;
  book: BookSourceStats;
  live: LiveBookStats & {
    lateTrades: number;
    /** nach Abschluss des Strangs eingetroffen (vom Detektor nachgetragen) */
    lateAfterClose: number;
    lastTradeA: number;
    stalls: number;
    tradesBeforeFrom: number;
    tradesAfterEnd: number;
    lookaheadEvents: number;
  };
}

export interface PipelineOptions {
  spec: SymbolSpec;
  day: string;
  /** Mindestgröße F in USDT (wie OF_REFILL_MIN_USDT) */
  minUsdt: number;
  /** Ausgabe nur für t0 ≥ emitFrom (Neustart: liveTo); Standard dayStart */
  emitFrom?: number;
  /** Start der Daten (Standard dayStart − 35 min; Neustart: liveTo − 35 min) */
  from?: number;
  /** bekannte fehlende Tradebereiche (nur Wiedergabe mit Vision-Dateien; Spool: keine) */
  missing?: MissingRange[];
  sink: DaySink;
  /** Serverzeit (Wiedergabe: simulierte Uhr) für Verzugsmessung */
  clock: () => number;
  lookbackMs?: number;
}

export class DayPipeline {
  readonly spec: SymbolSpec;
  readonly day: string;
  readonly dayStart: number;
  readonly dayEnd: number;
  readonly from: number;
  readonly to: number;
  readonly bookTo: number;
  readonly emitFrom: number;
  readonly dataEnd: number;
  private readonly missing: MissingRange[];
  private missingPushed = 0;
  private readonly sink: DaySink;
  private readonly clock: () => number;
  private readonly lookbackMs: number | undefined;
  readonly eng: RefillEngine;
  private readonly merger: RefillMerger;
  private book: LiveBook | null = null;
  readonly bstats = newBookStats();
  readonly lstats = newLiveBookStats();
  private bookClamp = -Infinity;
  private tradeClamp = -Infinity;
  private tradeHorizon = -Infinity;
  private phase: 'feed' | 'lookahead' | 'done' = 'feed';
  private badBefore = 0;
  /** erstes T ≥ dataEnd je Strom (Einordnung der Lücke fehlender Trades am Ende wie feed) */
  private bookEndT: number | null = null;
  private tradeEndT: number | null = null;
  private tradesDone = false;
  private engineDone = false;
  private endRes: ReturnType<RefillEngine['finish']> | null = null;
  private lateBad: { from: number; to: number; reason: string }[] = [];
  private readonly revocations: Revocation[] = [];
  private lateTrades = 0;
  private stalls = 0;
  private tradesBeforeFrom = 0;
  private tradesAfterEnd = 0;
  private lookaheadEvents = 0;
  private lastTradeA = -1;

  constructor(o: PipelineOptions) {
    this.spec = o.spec;
    this.day = o.day;
    this.dayStart = Date.parse(`${o.day}T00:00:00Z`);
    this.dayEnd = this.dayStart + DAY;
    this.from = o.from ?? this.dayStart - WARMUP_MS;
    this.to = this.dayEnd + TAIL_MS;
    this.bookTo = this.to + PROBE_LOOKAHEAD_MS;
    this.emitFrom = o.emitFrom ?? this.dayStart;
    this.missing = [...(o.missing ?? [])].sort((a, b) => a.from - b.from);
    // Datenende wie merge-loop dataEnd: erster fehlender Tradebereich nach Tagesbeginn, sonst `to`
    let e = this.to;
    for (const m of this.missing)
      if (m.to > this.dayStart) e = Math.min(e, Math.max(m.from, this.dayStart));
    this.dataEnd = e;
    this.sink = o.sink;
    this.clock = o.clock;
    this.lookbackMs = o.lookbackMs;
    const notionalPerUsdt = 10 ** (o.spec.priceDecimals + o.spec.qtyDecimals);
    this.eng = new RefillEngine(
      {
        symId: o.spec.symId,
        tickPx: o.spec.tickRefUnits,
        minNotional: Math.round(o.minUsdt * notionalPerUsdt),
        dayStart: this.dayStart,
        dayEnd: this.dayEnd,
        dayIndex: this.dayStart / DAY,
        probes: true,
      },
      {
        episode: (r) => {
          if (r.t0 >= this.emitFrom) this.sink.episode(r, this.clock());
        },
        probe: (r) => {
          if (r.ts >= this.emitFrom) this.sink.probe(r, this.clock());
        },
      },
    );
    this.merger = new RefillMerger(this.eng);
  }

  get started(): boolean {
    return this.book !== null;
  }

  get done(): boolean {
    return this.phase === 'done' && this.engineDone;
  }

  /** Beginn mit dem Schnappschuss ≤ from (wie store.snapBefore(from)). */
  start(snap: SnapRowIn | null): void {
    if (this.book) throw new Error('schon gestartet');
    this.book = new LiveBook({
      from: this.from,
      to: this.bookTo,
      start: snap,
      stats: this.bstats,
      live: this.lstats,
      emit: (ev) => this.onBookEvent(ev),
      ...(this.lookbackMs !== undefined ? { lookbackMs: this.lookbackMs } : {}),
      onLateGap: (from, to, reason) =>
        this.revoke({ from, to, flag: FLAG.GAP_BOOK, reason, engineLike: true }),
    });
  }

  /** T0 des Startschnappschusses − 60 s: ab hier braucht der Strang Blöcke */
  get firstBlockFrom(): number {
    return this.book ? this.book.firstBlockFrom : this.from - 60_000;
  }

  get bookLastT(): number {
    return this.book?.lastT ?? -Infinity;
  }

  /** Eine Lesung des Buchs. */
  ingest(snaps: readonly SnapRowIn[], gaps: readonly GapRowIn[], blocks: readonly DecodedBlock[]) {
    if (!this.book || this.phase === 'done') return;
    this.book.ingest(snaps, gaps, blocks);
    this.maybeFinish();
  }

  /** Buchstrom ist über das Leseende hinaus (wie das Ende von bookEvents: restliche Schnappschüsse/Lücken). */
  bookExhausted(): void {
    if (!this.book || this.phase === 'done') return;
    const wasFeed = this.phase === 'feed';
    this.book.end();
    if (wasFeed) this.badBefore = this.bstats.badRanges.length;
    this.lateBad = this.bstats.badRanges.slice(this.badBefore);
    this.phase = 'done';
    this.maybeFinish();
  }

  private onBookEvent(ev: RefillBookEvent): void {
    if (this.phase === 'feed') {
      const T = Math.max(this.bookClamp, bookEventT(ev));
      if (T < this.dataEnd) {
        // fehlende Tradebereiche (nur Vision) vor dem ersten Ereignis mit T ≥ Beginn einordnen (wie feed)
        while (this.missingPushed < this.missing.length) {
          const m = this.missing[this.missingPushed]!;
          if (!(m.from <= T && m.from < this.to)) break;
          this.pushMissing(m);
        }
        this.bookClamp = T;
        this.merger.pushBook(ev);
        return;
      }
      this.bookEndT = T;
      this.bookClamp = T;
      // erstes Buchereignis ≥ Datenende (im Batch das von feed gehaltene `b`): ab hier Nachschau für die Probe
      this.phase = 'lookahead';
      this.badBefore = this.bstats.badRanges.length;
      this.checkLookahead();
      this.maybeFinish();
      return;
    }
    if (this.phase === 'lookahead') {
      this.lookaheadEvents++;
      this.checkLookahead();
    }
  }

  private pushMissing(m: MissingRange): void {
    this.missingPushed++;
    const g: RefillBookEvent = {
      k: 'gap',
      from: m.from,
      to: m.to,
      reason: 'trades_missing',
      book: false,
    };
    this.bookClamp = Math.max(this.bookClamp, m.from);
    this.merger.pushBook(g);
  }

  private checkLookahead(): void {
    // wie runDay: weiterlesen, bis eine Probe nach dem Datenende bestanden hat oder eine abweicht
    if (this.bstats.lastGoodT >= this.dataEnd || this.bstats.badRanges.length !== this.badBefore) {
      this.lateBad = this.bstats.badRanges.slice(this.badBefore);
      this.phase = 'done';
    }
  }

  /** Neue Trades (aufsteigend nach aggId). */
  trades(ts: readonly TradeIn[]): void {
    for (const t of ts) {
      if (t.T < this.from) {
        this.tradesBeforeFrom++;
        continue;
      }
      if (t.a <= this.lastTradeA) continue;
      if (this.tradesDone) {
        // nach dem Datenende des Strangs: nur ein Trade mit T < Datenende ist ein Fall (verpasst) – nie still
        if (t.T < this.dataEnd && t.T < this.tradeHorizon) this.late(t);
        else this.tradesAfterEnd++;
        continue;
      }
      if (t.T >= this.to) {
        this.tradesAfterEnd++;
        this.tradeReachedEnd(t.T);
        continue;
      }
      // verspätet: hinter dem schon zugesagten Wasserstand (Lebenszeichen) → nicht verarbeiten, Lücke ±30 s
      if (t.T < this.tradeHorizon) {
        this.late(t);
        continue;
      }
      const T = Math.max(this.tradeClamp, t.T);
      if (T >= this.dataEnd) {
        this.tradeReachedEnd(T);
        continue;
      }
      this.tradeClamp = T;
      this.lastTradeA = t.a;
      this.merger.pushTrade(t);
    }
    this.maybeFinish();
  }

  /** Verspäteter Trade: verworfen, Lücke `late` ±30 s (Engine, solange offen) und Widerruf; dazu die Stufe ±2 Ticks
   * für 31 min (g_small_between/prev_stored_dt_ms und Kette hängen von diesem Trade ab). */
  private late(t: TradeIn): void {
    this.lateTrades++;
    this.lastTradeA = Math.max(this.lastTradeA, t.a);
    if (!this.engineDone)
      this.merger.pushBook({
        k: 'gap',
        from: t.T - 30_000,
        to: t.T + 30_000,
        reason: 'late',
        book: false,
      });
    this.revoke({
      from: t.T - 30_000,
      to: t.T + 30_000,
      flag: FLAG.GAP_DETECTOR,
      reason: 'late',
      engineLike: !this.engineDone,
    });
    this.revoke({
      from: t.T,
      to: t.T + RULE.SMALL_LOOKBACK_MS + RULE.MAX_DUR_MS,
      flag: FLAG.GAP_DETECTOR,
      reason: 'late_level',
      engineLike: false,
      side: t.m ? 1 : 2,
      px: t.px,
      ticks: RULE.CHAIN_TICKS * this.spec.tickRefUnits,
    });
  }

  /** Widerruf eintragen; überlappende gleicher Art zusammenfassen. */
  private revoke(r: Revocation): void {
    addRevocation(this.revocations, r);
  }

  /** Trades in [from, to] fehlen (z. B. neuer Strang, Ring schon weiter): Lücke, nie still. */
  tradesMissing(from: number, to: number): void {
    if (this.engineDone) return;
    this.merger.pushBook({ k: 'gap', from, to, reason: 'trades_missing', book: false });
    this.revoke({ from, to, flag: FLAG.GAP_DETECTOR, reason: 'trades_missing', engineLike: true });
  }

  /** Trades-Stillstand ohne Lebenszeichen (Lifesign `stall`): Zeitraum kennzeichnen, Wasserstand vorrücken. */
  stall(from: number, to: number): void {
    if (this.tradesDone || to <= this.tradeHorizon) return;
    this.stalls++;
    if (!this.engineDone)
      this.merger.pushBook({ k: 'gap', from, to, reason: 'trades_stall', book: false });
    this.revoke({
      from,
      to,
      flag: FLAG.GAP_DETECTOR,
      reason: 'trades_stall',
      engineLike: !this.engineDone,
    });
    this.advanceTrades(to);
  }

  private tradeReachedEnd(T: number): void {
    this.tradeEndT ??= T;
    this.tradesDone = true;
    this.maybeFinish();
  }

  /** Keine Trades mit T < h mehr (Lebenszeichen bzw. Ende der Quelle). */
  advanceTrades(h: number): void {
    if (h <= this.tradeHorizon) return;
    this.tradeHorizon = h;
    if (h >= this.dataEnd) {
      this.tradesDone = true;
      this.merger.advanceTrades(this.dataEnd);
    } else this.merger.advanceTrades(h);
    this.maybeFinish();
  }

  private maybeFinish(): void {
    if (this.engineDone || (this.bookEndT === null && this.phase === 'feed')) return;
    if (!this.tradesDone) return;
    // beide Ströme am Datenende: Rest freigeben, Lücke fehlender Trades am Ende (wie feed), Engine abschließen
    this.merger.closeBook();
    this.merger.closeTrades();
    const nt = Math.min(this.bookEndT ?? Infinity, this.tradeEndT ?? Infinity);
    while (this.missingPushed < this.missing.length) {
      const m = this.missing[this.missingPushed]!;
      if (!(m.from <= nt && m.from < this.to)) break;
      this.missingPushed++;
      this.eng.book({ k: 'gap', from: m.from, to: m.to, reason: 'trades_missing', book: false });
    }
    this.endRes = this.eng.finish(this.dataEnd);
    this.engineDone = true;
  }

  /** Ergebnis (erst nach `done`). */
  result(): DayResult {
    if (!this.done || !this.endRes) throw new Error(`${this.spec.name} ${this.day}: nicht fertig`);
    const res = this.endRes;
    const gaps = [...res.gaps];
    // nach dem Ende erkannte Abweichungen auch als Lücke des Tages vermerken (wie runDay)
    for (const r of this.lateBad) {
      const a = Math.max(r.from, this.dayStart);
      const b = Math.min(r.to, this.dayEnd);
      if (a <= b) gaps.push({ from: a, to: b, reason: r.reason });
    }
    return {
      symbol: this.spec.name,
      day: this.day,
      from: this.from,
      emitFrom: this.emitFrom,
      dataEnd: this.dataEnd,
      hours: res.hours,
      gaps,
      badRanges: [...this.bstats.badRanges],
      revocations: [...this.revocations],
      engine: res.stats,
      book: this.bstats,
      live: {
        ...this.lstats,
        lateTrades: this.lateTrades,
        lateAfterClose: 0,
        lastTradeA: this.lastTradeA,
        stalls: this.stalls,
        tradesBeforeFrom: this.tradesBeforeFrom,
        tradesAfterEnd: this.tradesAfterEnd,
        lookaheadEvents: this.lookaheadEvents,
      },
    };
  }

  debug(): Record<string, unknown> {
    const iso = (t: number) => (Number.isFinite(t) ? new Date(t).toISOString() : String(t));
    return {
      day: this.day,
      phase: this.phase,
      engineDone: this.engineDone,
      tradesDone: this.tradesDone,
      bookT: iso(this.bookClamp),
      tradeT: iso(this.tradeClamp),
      horizon: iso(this.tradeHorizon),
      buffered: this.merger.buffered,
      lastGood: iso(this.bstats.lastGoodT),
    };
  }

  /** Widerrufe und Probe-Zeiträume bis jetzt (Strang noch offen, z. B. Folgetag in der Wiedergabe) */
  revocationsNow(): Revocation[] {
    return [...this.revocations];
  }

  badRangesNow(): { from: number; to: number; reason: string }[] {
    return [...this.bstats.badRanges];
  }

  get buffered(): number {
    return this.merger.buffered;
  }
}
