// Refill-Erkennung (Regelversion 1, docs/KONZEPT-REFILL.md): ein Symbol, Eingabe streng nach T geordnet
// (Buchnachricht vor Trade bei gleichem T, innerhalb der Art nach u bzw. aggId – siehe RefillMerger). Rein, ohne
// I/O, deterministisch: gleiche Eingabefolge → gleiche Ausgabefolge. Speicher hängt nur vom Geschehen der letzten
// HISTORY_MS ab (offene Episoden, Buch-Historie), nie von der Tagesgröße.
//
// Ablauf je Ereignis mit Zeit T (geklammert: T = max(T, voriges T)):
//   1. fällige Zeitgeber mit Zeitpunkt < T auslösen (in Zeitreihenfolge): Ende einer Episode (t_last + 1 s),
//      Messpunkte Xmax (t_last + W), Abschluss (t_last + 30 s), Beginn einer Stichprobe (τ ≤ T);
//   2. das Ereignis anwenden.
// Alle Buchwerte werden beim Abschluss aus der Historie gelesen („Stand nach allen Nachrichten mit T < t0" usw.),
// Xmax beim jeweiligen Messpunkt aus monotonen Stapeln.
import { WindowedBook } from '../book/window.ts';
import { ASK, BID, type BookMsg, type Coverage, type Side } from '../book/records.ts';
import { BookHistory, levelKey, MonoStack, TimerHeap, type BookSummary } from './history.ts';
import { classify } from './classify.ts';
import { probeSlot, sampledBelowF } from './probe.ts';
import {
  FLAG,
  HISTORY_MS,
  INVALID_MASK,
  REFILL_RULE_VERSION,
  RULE,
  type BookFields,
  type EpisodeRow,
  type GapRow,
  type HourRow,
  type ProbeRow,
  type RefillBookEvent,
  type RefillConfig,
  type RefillDayResult,
  type RefillSink,
  type RefillStats,
  type TradeIn,
} from './types.ts';

interface Ep {
  probe: boolean;
  side: Side;
  /** Preis; bei einer Stichprobe ohne Buch null */
  px: number | null;
  t0: number;
  tLast: number;
  aFirst: number;
  aLast: number;
  n: number;
  g: number;
  bandAcc: number;
  rowAcc: number;
  bandLast: number;
  rowLast: number;
  flags: number;
  predDtMs: number | null;
  predDpx: number | null;
  ended: boolean;
  xmax: (number | null)[];
  xcounter: (number | null)[];
  slot: number;
  /** bei gespeicherten Episoden: g_small_between und Abstand zur vorigen gespeicherten */
  gs: number;
  prevDt: number | null;
  /** Stichprobe unter F */
  sampled: boolean;
}

// Art der Zeitgeber, zugleich Reihenfolge bei gleichem Zeitpunkt (keine enums: Node-Type-Stripping)
const TM_END = 0;
const TM_CP = 1;
const TM_PROBE = 2;
type Timer =
  | { k: typeof TM_END; e: Ep; at: number }
  | { k: typeof TM_CP; e: Ep; w: number }
  | { k: typeof TM_PROBE; slot: number };

interface SmallTrack {
  /** nicht gespeicherte Episoden seit der letzten gespeicherten: [t0, G] */
  small: number[];
  storedT0: number | null;
  storedTLast: number | null;
}

interface Interval {
  from: number;
  to: number;
  flag: number;
  reason: string;
}

const NONE_SINCE = NaN;
/** „positiv seit" mit Zensur-Kennzeichen: zensiert als −(since + 1) */
const cens = (t: number) => -(t + 1);
const sinceT = (s: number) => (s < 0 ? -s - 1 : s);

export class RefillEngine {
  readonly cfg: RefillConfig;
  private readonly sink: RefillSink;
  private readonly wb = new WindowedBook();
  private readonly hist = new BookHistory();
  private readonly hi = new MonoStack(true);
  private readonly lo = new MonoStack(false);
  private readonly timers = new TimerHeap<Timer>();
  private readonly active = new Map<number, Ep>();
  private readonly lastAt = new Map<number, Ep>();
  private readonly smallAt = new Map<number, SmallTrack>();
  private readonly probesOpen: Ep[] = [];
  private readonly since = new Map<number, number>();
  private coverage: Coverage = { bidLo: Number.MAX_SAFE_INTEGER, askHi: 0 };
  private bookValid = false;
  private invalidFrom: number | null = null;
  private readonly intervals: Interval[] = [];
  private readonly gapsOut: GapRow[] = [];
  private now = -Infinity;
  private lastA = -1;
  private lastTradeT: number | null = null;
  private firstTradeT: number | null = null;
  /** Trades mit dem laufenden T (für Band/Zeile einer Episode, die erst bei einer späteren aggId desselben T beginnt) */
  private sameT: TradeIn[] = [];
  private sameTT = -Infinity;
  private curSummary: BookSummary | null = null;
  private lastPrune = -Infinity;
  private lastMapPrune = -Infinity;
  private minTailT0 = Infinity;
  private pending = 0;
  private readonly hours = new Map<number, HourRow>();
  private nextSlot = 0;
  private readonly rowPx: number;
  private finished = false;
  readonly stats: RefillStats = {
    bookMsgs: 0,
    trades: 0,
    resets: 0,
    invalidations: 0,
    episodesAll: 0,
    episodesStored: 0,
    episodesSampled: 0,
    probes: 0,
    tailOpen: 0,
    maxActive: 0,
    maxPending: 0,
    maxHistory: 0,
    lateEvents: 0,
    pastGaps: 0,
  };

  constructor(cfg: RefillConfig, sink: RefillSink) {
    if (!(cfg.tickPx > 0) || !Number.isSafeInteger(cfg.tickPx)) throw new Error('tickPx > 0');
    if (!(cfg.minNotional >= 0)) throw new Error('minNotional ≥ 0');
    if (!(cfg.dayEnd > cfg.dayStart)) throw new Error('dayEnd > dayStart');
    this.cfg = cfg;
    this.sink = sink;
    this.rowPx = cfg.tickPx * RULE.ROW_TICKS;
    // Datenbeginn: bis zum ersten Neuaufsetzen gilt das Buch als Lücke
    this.invalidFrom = -Infinity;
    if (cfg.probes !== false) this.scheduleProbe();
  }

  // ---------------------------------------------------------------------------------------------- Zeit

  private clock(T: number): number {
    if (this.finished) throw new Error('RefillEngine: Ereignis nach finish');
    if (T < this.now) {
      this.stats.lateEvents++;
      return this.now;
    }
    return T;
  }

  /** Alle Zeitgeber mit Zeitpunkt < T auslösen (T = Zeit des nächsten Ereignisses). */
  private step(T: number): void {
    while (this.timers.peekAt() < T) {
      const at = this.timers.peekAt();
      const tm = this.timers.pop();
      if (at > this.now) this.now = at;
      this.fire(tm);
    }
    this.now = T;
    if (T - this.lastPrune >= 1_000) this.prune(T);
  }

  private prune(T: number): void {
    this.lastPrune = T;
    const cut = T - HISTORY_MS;
    this.hist.prune(cut);
    this.hi.prune(cut);
    this.lo.prune(cut);
    this.stats.maxHistory = Math.max(this.stats.maxHistory, this.hist.size);
    if (T - this.lastMapPrune < 10_000) return;
    this.lastMapPrune = T;
    // Kettenkandidaten älter als die Kettenpause, Rückblick g_small_between
    for (const [k, e] of this.lastAt)
      if (e.ended && e.tLast < T - RULE.CHAIN_PAUSE_MS - 1) this.lastAt.delete(k);
    const sl = T - RULE.SMALL_LOOKBACK_MS - RULE.MAX_DUR_MS;
    for (const [k, s] of this.smallAt) {
      const lastSmall = s.small.length ? s.small[s.small.length - 2]! : -Infinity;
      if ((s.storedT0 ?? -Infinity) < sl && lastSmall < sl && !this.active.has(k))
        this.smallAt.delete(k);
    }
    let w = 0;
    for (const iv of this.intervals)
      if (iv.to >= T - HISTORY_MS - RULE.GAP_GUARD_MS) this.intervals[w++] = iv;
    this.intervals.length = w;
  }

  private fire(tm: Timer): void {
    if (tm.k === TM_END) {
      if (!tm.e.ended && tm.e.tLast + RULE.PAUSE_MS === tm.at) this.endEpisode(tm.e, false);
    } else if (tm.k === TM_CP) {
      this.checkpoint(tm.e, tm.w);
    } else {
      this.startProbe(tm.slot);
    }
  }

  // ---------------------------------------------------------------------------------------------- Buch

  book(ev: RefillBookEvent): void {
    const T0 =
      ev.k === 'msg' ? ev.m.T : ev.k === 'reset' ? ev.snap.T : ev.k === 'gap' ? ev.from : ev.T;
    // eine nachträglich gemeldete Lücke (Beginn in der Vergangenheit, z. B. seit der letzten guten Probe) ist kein
    // verspätetes Ereignis: eigener Zähler, eingeordnet beim aktuellen Stand, Intervall mit den echten Grenzen
    const past = ev.k === 'gap' && T0 < this.now;
    if (past) this.stats.pastGaps++;
    const T = past ? this.now : this.clock(T0);
    this.step(T);
    switch (ev.k) {
      case 'msg':
        this.onMsg(T, ev.m.u, ev.m);
        break;
      case 'reset':
        this.onReset(T, ev);
        break;
      case 'coverage':
        this.coverage = { ...ev.coverage };
        this.curSummary = null;
        break;
      case 'invalid':
        this.invalidate(T, ev.reason);
        break;
      case 'gap':
        this.addInterval(ev.from, ev.to, ev.book ? FLAG.GAP_BOOK : FLAG.GAP_DETECTOR, ev.reason);
        break;
    }
  }

  private onMsg(T: number, u: number, m: BookMsg): void {
    if (!this.bookValid) return;
    this.stats.bookMsgs++;
    const lg = this.hist.lastGroupT();
    if (lg === null || T > lg) this.hist.group(T, u, this.summary());
    else this.hist.setU(u);
    this.wb.apply(m, (side, px, oldQ, newQ, real) => {
      const key = levelKey(side, px);
      const os = this.since.get(key) ?? NONE_SINCE;
      if (newQ > 0 && !(oldQ > 0)) this.since.set(key, real ? T : cens(T));
      else if (!(newQ > 0)) this.since.delete(key);
      this.hist.change(T, key, oldQ, newQ, real, os);
    });
    this.curSummary = null;
  }

  private onReset(T: number, ev: Extract<RefillBookEvent, { k: 'reset' }>): void {
    this.stats.resets++;
    if (this.bookValid && ev.gap) this.addInterval(T, T, FLAG.GAP_BOOK, 'resync');
    if (this.invalidFrom !== null) {
      this.addInterval(this.invalidFrom, T, FLAG.GAP_BOOK, 'book_invalid');
      this.invalidFrom = null;
    }
    this.wb.load(ev.snap);
    this.coverage = { ...ev.snap.coverage };
    this.since.clear();
    for (const l of ev.snap.levels) this.since.set(levelKey(l.side, l.px), cens(T));
    this.hist.clear(T);
    this.hist.group(T, ev.snap.u, null);
    this.bookValid = true;
    this.curSummary = null;
  }

  private invalidate(T: number, reason: string): void {
    if (!this.bookValid) return;
    this.stats.invalidations++;
    this.bookValid = false;
    this.invalidFrom = T;
    this.hist.clear(Infinity);
    this.curSummary = null;
    void reason;
  }

  private addInterval(from: number, to: number, flag: number, reason: string): void {
    this.intervals.push({ from, to, flag, reason });
    this.gapOut(from, to, reason);
  }

  private gapOut(from: number, to: number, reason: string): void {
    const a = Math.max(from, this.cfg.dayStart);
    const b = Math.min(to, this.cfg.dayEnd);
    if (b < a || (a === b && to !== from)) return;
    this.gapsOut.push({ from: a, to: b, reason });
  }

  private summary(): BookSummary {
    if (this.curSummary) return this.curSummary;
    const bb = this.wb.bids.max();
    const ba = this.wb.asks.min();
    let mid: number | null = null;
    let db = 0;
    let da = 0;
    if (bb !== null && ba !== null) {
      mid = Math.floor((bb + ba) / 2);
      const half = Math.floor((mid * RULE.DEPTH_BP) / 10_000);
      for (const [, q] of this.wb.bids.range(mid - half, mid)) db += q;
      for (const [, q] of this.wb.asks.range(mid, mid + half)) da += q;
    }
    this.curSummary = {
      bestBid: bb,
      bestAsk: ba,
      mid,
      depthBid: db,
      depthAsk: da,
      winLo: this.wb.window.lo,
      winHi: this.wb.window.hi,
      coverage: { ...this.coverage },
    };
    return this.curSummary;
  }

  // ---------------------------------------------------------------------------------------------- Trades

  trade(t: TradeIn): void {
    const T = this.clock(t.T);
    this.step(T);
    this.stats.trades++;
    if (this.lastA >= 0 && t.a !== this.lastA + 1 && this.lastTradeT !== null)
      this.addInterval(this.lastTradeT, T, FLAG.GAP_TRADES, 'trades_gap');
    this.lastA = t.a;
    this.lastTradeT = T;
    this.firstTradeT ??= T;
    if (T !== this.sameTT) {
      this.sameT = [];
      this.sameTT = T;
    }
    this.hi.push(T, t.px);
    this.lo.push(T, t.px);
    const side: Side = t.m ? BID : ASK;
    if (T >= this.cfg.dayStart && T < this.cfg.dayEnd) {
      const h = this.hour(T, side);
      h.nTrades++;
      h.qTrades += t.q;
    }
    const key = levelKey(side, t.px);
    let e = this.active.get(key);
    let splitPrev: Ep | null = null;
    if (e && T - e.t0 >= RULE.MAX_DUR_MS) {
      splitPrev = e;
      this.endEpisode(e, true);
      e = undefined;
    }
    if (!e) {
      e = this.newEpisode(side, t.px, T, t.a, splitPrev);
      this.active.set(key, e);
      this.stats.maxActive = Math.max(this.stats.maxActive, this.active.size);
      // Band/Zeile: Trades derselben Seite mit gleichem T, die vor dieser Episode kamen (Fegen über mehrere Preise)
      const row0e = Math.floor(t.px / this.rowPx) * this.rowPx;
      for (const o of this.sameT) {
        if (o.m !== t.m) continue;
        const d = (o.px - t.px) * (side === ASK ? 1 : -1);
        if (d >= 0 && d <= RULE.BAND_TICKS * this.cfg.tickPx) e.bandAcc += o.q;
        if (Math.floor(o.px / this.rowPx) * this.rowPx === row0e) e.rowAcc += o.q;
      }
    }
    e.tLast = T;
    e.aLast = t.a;
    e.n++;
    e.g += t.q;
    this.timers.push(T + RULE.PAUSE_MS, TM_END, { k: TM_END, e, at: T + RULE.PAUSE_MS });
    // Band (P … P + 2 Ticks hinter P) und Zeile: Episoden derselben Seite, deren Band/Zeile diesen Preis enthält
    const tick = this.cfg.tickPx;
    const dir = side === ASK ? -1 : 1; // Band einer Ask-Episode bei P' enthält P' … P' + 2 → P' = px − k·tick
    for (let k = 0; k <= RULE.BAND_TICKS; k++) {
      const r = this.active.get(levelKey(side, t.px + dir * k * tick));
      if (r) {
        r.bandAcc += t.q;
        // G_band = Σ Trades im Band mit T ≤ t_last (auch spätere aggIds desselben T, z. B. Fegen)
        if (r.tLast === T) r.bandLast = r.bandAcc;
      }
    }
    const row0 = Math.floor(t.px / this.rowPx) * this.rowPx;
    for (let p = row0; p < row0 + this.rowPx; p += tick) {
      const r = this.active.get(levelKey(side, p));
      if (r) {
        r.rowAcc += t.q;
        if (r.tLast === T) r.rowLast = r.rowAcc;
      }
    }
    for (const p of this.probesOpen)
      if (p.side === side && p.px === t.px && T <= p.t0 + RULE.PROBE_G_MS) {
        p.g += t.q;
        p.n++;
      }
    this.sameT.push(t);
  }

  private newEpisode(side: Side, px: number, T: number, a: number, splitPrev: Ep | null): Ep {
    const e: Ep = {
      probe: false,
      side,
      px,
      t0: T,
      tLast: T,
      aFirst: a,
      aLast: a,
      n: 0,
      g: 0,
      bandAcc: 0,
      rowAcc: 0,
      bandLast: 0,
      rowLast: 0,
      flags: splitPrev ? FLAG.SPLIT_CONT : 0,
      predDtMs: null,
      predDpx: null,
      ended: false,
      xmax: [],
      xcounter: [],
      slot: -1,
      gs: 0,
      prevDt: null,
      sampled: false,
    };
    // Vorgänger: gleiche Seite, |ΔP| ≤ 2 Ticks, Pause ≤ 30 s; der mit dem spätesten t_last, dann kleinster
    // Abstand, dann niedrigerer Preis
    let best: Ep | null = splitPrev;
    if (!best) {
      for (let k = -RULE.CHAIN_TICKS; k <= RULE.CHAIN_TICKS; k++) {
        const c = this.lastAt.get(levelKey(side, px + k * this.cfg.tickPx));
        if (!c || c.t0 >= T || T - c.tLast > RULE.CHAIN_PAUSE_MS) continue;
        if (
          !best ||
          c.tLast > best.tLast ||
          (c.tLast === best.tLast &&
            (Math.abs(c.px! - px) < Math.abs(best.px! - px) ||
              (Math.abs(c.px! - px) === Math.abs(best.px! - px) && c.px! < best.px!)))
        )
          best = c;
      }
    }
    if (best) {
      e.predDtMs = T - best.t0;
      e.predDpx = (best.px! - px) / this.cfg.tickPx;
    }
    this.lastAt.set(levelKey(side, px), e);
    return e;
  }

  private endEpisode(e: Ep, split: boolean): void {
    e.ended = true;
    if (split) e.flags |= FLAG.SPLIT;
    const key = levelKey(e.side, e.px!);
    if (this.active.get(key) === e) this.active.delete(key);
    this.stats.episodesAll++;
    const stored = e.g * e.px! >= this.cfg.minNotional;
    const sampled = !stored && sampledBelowF(this.cfg.symId, e.t0, e.side, e.px!);
    const inDay = e.t0 >= this.cfg.dayStart && e.t0 < this.cfg.dayEnd;
    this.cfg.onEnded?.({
      side: e.side,
      px: e.px!,
      t0: e.t0,
      tLast: e.tLast,
      g: e.g,
      n: e.n,
      stored,
      sampled,
      inDay,
    });
    let st = this.smallAt.get(key);
    if (!stored) {
      if (!st) this.smallAt.set(key, (st = { small: [], storedT0: null, storedTLast: null }));
      st.small.push(e.t0, e.g);
      // nur der Rückblick zählt: ältere Einträge entfernen (Speicher unabhängig von der Tagesgröße)
      const lim = e.t0 - RULE.SMALL_LOOKBACK_MS;
      if (st.small[0]! < lim) {
        let i = 0;
        while (i < st.small.length && st.small[i]! < lim) i += 2;
        st.small.splice(0, i);
      }
      if (inDay) {
        const h = this.hour(e.t0, e.side);
        h.nAll++;
        h.gAll += e.g;
      }
      if (!sampled) return;
      // Stichprobe unter F: volle Messung, aber für g_small_between eine nicht gespeicherte Episode
      e.sampled = true;
      e.flags |= FLAG.SAMPLED_BELOW_F;
      this.pending++;
      this.stats.maxPending = Math.max(this.stats.maxPending, this.pending);
      RULE.X_W_MS.forEach((w, i) => this.timers.push(e.tLast + w, TM_CP, { k: TM_CP, e, w: i }));
      return;
    }
    // g_small_between: nicht gespeicherte Episoden bei P seit der vorigen gespeicherten, ≤ 30 min zurück
    let gs = 0;
    let prevDt: number | null = null;
    if (st) {
      const lim = e.t0 - RULE.SMALL_LOOKBACK_MS;
      for (let i = 0; i < st.small.length; i += 2) if (st.small[i]! >= lim) gs += st.small[i + 1]!;
      if (st.storedT0 !== null && st.storedT0 >= lim) prevDt = e.t0 - st.storedTLast!;
    } else this.smallAt.set(key, (st = { small: [], storedT0: null, storedTLast: null }));
    st.small = [];
    st.storedT0 = e.t0;
    st.storedTLast = e.tLast;
    e.gs = gs;
    e.prevDt = prevDt;
    this.pending++;
    this.stats.maxPending = Math.max(this.stats.maxPending, this.pending);
    RULE.X_W_MS.forEach((w, i) => this.timers.push(e.tLast + w, TM_CP, { k: TM_CP, e, w: i }));
  }

  private checkpoint(e: Ep, wi: number): void {
    const t0 = e.t0;
    const mx = this.hi.query(t0);
    const mn = this.lo.query(t0);
    const P = e.px;
    if (P === null) {
      e.xmax[wi] = null;
      e.xcounter[wi] = null;
    } else {
      const up = mx === null ? 0 : Math.max(0, (mx - P) / this.cfg.tickPx);
      const dn = mn === null ? 0 : Math.max(0, (P - mn) / this.cfg.tickPx);
      // Angriffsrichtung: Ask-Stufe → nach oben, Bid-Stufe → nach unten
      e.xmax[wi] = Math.floor(e.side === ASK ? up : dn);
      e.xcounter[wi] = Math.floor(e.side === ASK ? dn : up);
    }
    if (wi === RULE.X_W_MS.length - 1) this.finalize(e);
  }

  // ---------------------------------------------------------------------------------------------- Abschluss

  private bookFields(side: Side, P: number | null, t0: number, tLast: number): BookFields {
    const f: BookFields = {
      v0: null,
      v0b: RULE.V0_BACK_MS.map(() => null),
      vmax: null,
      inc: null,
      dec: null,
      nMsg: null,
      v1: RULE.V1_S_MS.map(() => null),
      bandV0: null,
      bandV1: null,
      rowV0: null,
      rowV1: null,
      u0: null,
      u1: null,
      ageMs: null,
      bestBid: null,
      bestAsk: null,
      depthBid0: null,
      depthAsk0: null,
      depthBid1: null,
      depthAsk1: null,
      vFirst: null,
      covLo0: null,
      covHi0: null,
      covLo1: null,
      covHi1: null,
    };
    if (!this.bookValid || P === null) return f;
    const H = this.hist;
    const cur = (s: Side, px: number) => this.wb.side(s).get(px);
    const val = (px: number, t: number, strict: boolean) =>
      H.valueAt(levelKey(side, px), t, strict, cur(side, px));
    f.v0 = val(P, t0, true);
    f.v0b = RULE.V0_BACK_MS.map((b) => val(P, t0 - b, true));
    const sum0 = H.summaryAt(t0, true, () => this.summary());
    if (sum0) {
      f.bestBid = sum0.bestBid;
      f.bestAsk = sum0.bestAsk;
      f.depthBid0 = sum0.depthBid;
      f.depthAsk0 = sum0.depthAsk;
    }
    f.u0 = H.uAt(t0, true);
    const tf = H.firstT(t0);
    if (tf !== null) f.vFirst = val(P, tf, false);
    if (f.v0 !== null) {
      const d = H.during(levelKey(side, P), t0, tLast + RULE.V1_OFFSET_MS);
      f.vmax = Math.max(f.v0, d.vmax);
      f.inc = d.inc;
      f.dec = d.dec;
      f.nMsg = d.n;
      if (f.v0 > 0) {
        const s = H.sinceAt(levelKey(side, P), t0, this.since.get(levelKey(side, P)) ?? NONE_SINCE);
        if (!Number.isNaN(s)) {
          const age = t0 - sinceT(s);
          f.ageMs = Math.min(age, RULE.AGE_CAP_MS);
          if (s < 0 && age < RULE.AGE_CAP_MS) (f as BookFields & { cens?: boolean }).cens = true;
        }
      } else f.ageMs = 0;
    }
    const tick = this.cfg.tickPx;
    const bandPx = Array.from(
      { length: RULE.BAND_TICKS + 1 },
      (_, k) => P + (side === ASK ? k : -k) * tick,
    );
    const row0 = Math.floor(P / this.rowPx) * this.rowPx;
    const rowPxs = Array.from({ length: RULE.ROW_TICKS }, (_, k) => row0 + k * tick);
    const sumAt = (pxs: number[], t: number, strict: boolean) => {
      let s = 0;
      for (const p of pxs) {
        const v = val(p, t, strict);
        if (v === null) return null;
        s += v;
      }
      return s;
    };
    f.bandV0 = sumAt(bandPx, t0, true);
    f.rowV0 = sumAt(rowPxs, t0, true);
    // Vollständigkeit: bekannter Bereich je Zeitpunkt, Tiefe/Band/Zeile darin? (Kennzeichen in flagsFor)
    let part = 0;
    const cover = (sm: BookSummary | null, depthBit: number): [number | null, number | null] => {
      if (!sm) return [null, null];
      const kb = Math.max(sm.coverage.bidLo, sm.winLo);
      const ka = Math.min(sm.coverage.askHi, sm.winHi);
      const known = (px: number) =>
        side === BID ? px >= kb && px <= sm.winHi : px <= ka && px >= sm.winLo;
      if (!bandPx.every(known)) part |= FLAG.BAND_PARTIAL;
      if (!rowPxs.every(known)) part |= FLAG.ROW_PARTIAL;
      if (sm.mid === null) part |= depthBit;
      else {
        const half = Math.floor((sm.mid * RULE.DEPTH_BP) / 10_000);
        if (sm.mid - half < kb || sm.mid + half > ka) part |= depthBit;
      }
      return [clampTicks((kb - P) / tick), clampTicks((ka - P) / tick)];
    };
    [f.covLo0, f.covHi0] = cover(sum0, FLAG.DEPTH0_PARTIAL);
    RULE.V1_S_MS.forEach((s, i) => {
      const Tm1 = H.firstT(tLast + RULE.V1_OFFSET_MS + s);
      if (Tm1 === null) return;
      f.v1[i] = val(P, Tm1, false);
      if (i === RULE.V1_STD) {
        f.bandV1 = sumAt(bandPx, Tm1, false);
        f.rowV1 = sumAt(rowPxs, Tm1, false);
        f.u1 = H.uAt(Tm1, false);
        const s1 = H.summaryAt(Tm1, false, () => this.summary());
        if (s1) {
          f.depthBid1 = s1.depthBid;
          f.depthAsk1 = s1.depthAsk;
        }
        [f.covLo1, f.covHi1] = cover(s1, FLAG.DEPTH1_PARTIAL);
      }
    });
    (f as BookFields & { part?: number }).part = part;
    return f;
  }

  /** Kennzeichen aus Lückenliste und Coverage. */
  private flagsFor(side: Side, P: number | null, t0: number, tLast: number, f: BookFields): number {
    let fl = 0;
    const a = t0 - RULE.GAP_GUARD_MS;
    const b = tLast + RULE.GAP_GUARD_MS;
    for (const iv of this.intervals) if (iv.from <= b && iv.to >= a) fl |= iv.flag;
    if (this.invalidFrom !== null && this.invalidFrom <= b) fl |= FLAG.GAP_BOOK;
    if (f.v0 === null) fl |= FLAG.NO_BOOK;
    else if (f.v0 === 0) fl |= FLAG.V0_NULL;
    if ((f as BookFields & { cens?: boolean }).cens) fl |= FLAG.AGE_CENSORED;
    delete (f as BookFields & { cens?: boolean }).cens;
    fl |= (f as BookFields & { part?: number }).part ?? 0;
    delete (f as BookFields & { part?: number }).part;
    if (
      P !== null &&
      (this.firstTradeT === null ||
        t0 - this.firstTradeT < RULE.SMALL_LOOKBACK_MS + RULE.MAX_DUR_MS)
    )
      fl |= FLAG.LOOKBACK_SHORT;
    if (P !== null && f.v0 !== null) {
      const s = this.hist.summaryAt(t0, true, () => this.summary());
      if (!s || s.mid === null) fl |= FLAG.COVERAGE_OUT;
      else {
        const half = Math.floor((s.mid * RULE.DEPTH_BP) / 10_000);
        if (
          Math.abs(P - s.mid) > half ||
          P < s.winLo ||
          P > s.winHi ||
          (side === BID ? P < s.coverage.bidLo : P > s.coverage.askHi)
        )
          fl |= FLAG.COVERAGE_OUT;
      }
    }
    return fl;
  }

  private finalize(e: Ep, tail = false): void {
    const f = this.bookFields(e.side, e.px, e.t0, e.tLast);
    let flags = e.flags | this.flagsFor(e.side, e.px, e.t0, e.tLast, f);
    if (tail) flags |= FLAG.TAIL_OPEN;
    if (e.probe) {
      flags &= ~FLAG.LOOKBACK_SHORT; // ohne Bedeutung für die Stichprobe (kein g_small_between)
      this.probesOpen.splice(this.probesOpen.indexOf(e), 1);
      if (e.t0 >= this.cfg.dayStart && e.t0 < this.cfg.dayEnd) {
        this.stats.probes++;
        const r: ProbeRow = {
          symId: this.cfg.symId,
          ts: e.t0,
          side: e.side,
          px: e.px,
          rv: REFILL_RULE_VERSION,
          slot: e.slot,
          g: e.g,
          nTrades: e.n,
          xmax: RULE.X_W_MS.map((_, i) => e.xmax[i] ?? null),
          xcounter: RULE.X_W_MS.map((_, i) => e.xcounter[i] ?? null),
          ...f,
          flags,
        };
        this.sink.probe(r);
      }
      return;
    }
    this.pending--;
    const inDay = e.t0 >= this.cfg.dayStart && e.t0 < this.cfg.dayEnd;
    if (!inDay) return;
    if (tail) {
      this.stats.tailOpen++;
      this.minTailT0 = Math.min(this.minTailT0, e.t0);
    }
    if (e.sampled) this.stats.episodesSampled++;
    else this.stats.episodesStored++;
    const row: EpisodeRow = {
      symId: this.cfg.symId,
      t0: e.t0,
      side: e.side,
      px: e.px!,
      rv: REFILL_RULE_VERSION,
      tLast: e.tLast,
      nTrades: e.n,
      aFirst: e.aFirst,
      aLast: e.aLast,
      g: e.g,
      gBand: e.bandLast,
      gRow: e.rowLast,
      ...f,
      xmax: RULE.X_W_MS.map((_, i) => e.xmax[i] ?? null),
      xcounter: RULE.X_W_MS.map((_, i) => e.xcounter[i] ?? null),
      predDtMs: e.predDtMs,
      predDpx: e.predDpx,
      gSmallBetween: e.gs,
      prevStoredDtMs: e.prevDt,
      flags,
      cls: 0,
    };
    row.cls = classify(row, this.cfg.minNotional);
    const h = this.hour(e.t0, e.side);
    if (e.sampled) h.nSampled++;
    else {
      h.nAll++;
      h.gAll += e.g;
      h.nStored++;
      h.gStored += e.g;
      if (flags & INVALID_MASK) h.nStoredInvalid++;
    }
    this.sink.episode(row);
  }

  // ---------------------------------------------------------------------------------------------- Stichprobe

  private scheduleProbe(): void {
    const k = this.nextSlot;
    if (k * RULE.PROBE_EVERY_MS >= this.cfg.dayEnd - this.cfg.dayStart) return;
    const s = probeSlot(this.cfg.symId, this.cfg.dayIndex, k);
    // Auslösen, sobald ein Ereignis mit T ≥ τ kommt (Zustand = nach allen Ereignissen mit T < τ)
    this.timers.push(this.cfg.dayStart + k * RULE.PROBE_EVERY_MS + s.offsetMs - 0.5, TM_PROBE, {
      k: TM_PROBE,
      slot: k,
    });
  }

  private startProbe(slot: number): void {
    const s = probeSlot(this.cfg.symId, this.cfg.dayIndex, slot);
    const tau = this.cfg.dayStart + slot * RULE.PROBE_EVERY_MS + s.offsetMs;
    let px: number | null = null;
    if (this.bookValid) {
      const sm = this.summary();
      px = s.side === BID ? sm.bestBid : sm.bestAsk;
    }
    const e: Ep = {
      probe: true,
      side: s.side,
      px,
      t0: tau,
      tLast: tau,
      aFirst: -1,
      aLast: -1,
      n: 0,
      g: 0,
      bandAcc: 0,
      rowAcc: 0,
      bandLast: 0,
      rowLast: 0,
      flags: 0,
      predDtMs: null,
      predDpx: null,
      ended: true,
      xmax: [],
      xcounter: [],
      slot,
      gs: 0,
      prevDt: null,
      sampled: false,
    };
    this.probesOpen.push(e);
    RULE.X_W_MS.forEach((w, i) => this.timers.push(tau + w, TM_CP, { k: TM_CP, e, w: i }));
    this.nextSlot = slot + 1;
    this.scheduleProbe();
  }

  // ---------------------------------------------------------------------------------------------- Ende

  private hour(t: number, side: Side): HourRow {
    const hr = Math.floor((t - this.cfg.dayStart) / 3_600_000);
    const k = hr * 2 + side;
    let h = this.hours.get(k);
    if (!h) {
      h = {
        hour: hr,
        side,
        nAll: 0,
        gAll: 0,
        nStored: 0,
        gStored: 0,
        nStoredInvalid: 0,
        nSampled: 0,
        nTrades: 0,
        qTrades: 0,
      };
      this.hours.set(k, h);
    }
    return h;
  }

  /**
   * Datenende: alle Ereignisse mit T < endT sind geliefert. Zeitgeber vor endT laufen regulär; was danach
   * noch offen ist, wird mit TAIL_OPEN abgeschlossen (fehlende Messpunkte NULL).
   */
  finish(endT: number): RefillDayResult {
    if (endT > this.now) this.step(endT);
    // offene Episoden beenden, offene Messpunkte abschließen
    const act = [...this.active.values()].sort(
      (a, b) => a.tLast - b.tLast || a.side - b.side || a.px! - b.px!,
    );
    for (const e of act) this.endEpisode(e, false);
    const rest: Ep[] = [];
    const seen = new Set<Ep>();
    while (this.timers.size) {
      const tm = this.timers.pop();
      if (tm.k === TM_CP && !seen.has(tm.e)) {
        seen.add(tm.e);
        rest.push(tm.e);
      } else if (tm.k === TM_PROBE && this.cfg.probes !== false) {
        this.startProbeNoBook(tm.slot);
      }
    }
    for (const e of rest) {
      if (e.probe && !this.probesOpen.includes(e)) continue;
      this.finalize(e, true);
    }
    for (const p of [...this.probesOpen]) this.finalize(p, true);
    if (this.invalidFrom !== null) this.gapOut(this.invalidFrom, endT, 'book_invalid');
    if (endT < this.cfg.dayEnd)
      this.gapOut(Math.max(endT, this.cfg.dayStart), this.cfg.dayEnd, 'no_data');
    if (this.minTailT0 < this.cfg.dayEnd)
      this.gapOut(this.minTailT0, Math.min(endT, this.cfg.dayEnd), 'tail_open');
    this.finished = true;
    const hours = [...this.hours.values()].sort((a, b) => a.hour - b.hour || a.side - b.side);
    const gaps = mergeGaps(this.gapsOut);
    return { hours, gaps, stats: { ...this.stats } };
  }

  /** Stichproben nach dem Datenende: Zeile ohne Buch- und Tradewerte (Kennzeichen TAIL_OPEN). */
  private startProbeNoBook(slot: number): void {
    for (let k = slot; k * RULE.PROBE_EVERY_MS < this.cfg.dayEnd - this.cfg.dayStart; k++) {
      const s = probeSlot(this.cfg.symId, this.cfg.dayIndex, k);
      const tau = this.cfg.dayStart + k * RULE.PROBE_EVERY_MS + s.offsetMs;
      const e: Ep = {
        probe: true,
        side: s.side,
        px: null,
        t0: tau,
        tLast: tau,
        aFirst: -1,
        aLast: -1,
        n: 0,
        g: 0,
        bandAcc: 0,
        rowAcc: 0,
        bandLast: 0,
        rowLast: 0,
        flags: FLAG.TAIL_OPEN,
        predDtMs: null,
        predDpx: null,
        ended: true,
        xmax: [],
        xcounter: [],
        slot: k,
        gs: 0,
        prevDt: null,
        sampled: false,
      };
      this.probesOpen.push(e);
    }
  }
}

const clampTicks = (x: number): number =>
  Math.max(-2_147_483_647, Math.min(2_147_483_647, Math.round(x)));

function mergeGaps(g: GapRow[]): GapRow[] {
  const s = [...g].sort(
    (a, b) => a.reason.localeCompare(b.reason) || a.from - b.from || a.to - b.to,
  );
  const out: GapRow[] = [];
  for (const x of s) {
    const l = out[out.length - 1];
    if (l && l.reason === x.reason && x.from <= l.to) l.to = Math.max(l.to, x.to);
    else out.push({ ...x });
  }
  return out.sort((a, b) => a.from - b.from || a.reason.localeCompare(b.reason));
}
