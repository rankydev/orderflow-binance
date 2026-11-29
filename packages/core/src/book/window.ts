// Fenster um den Mittelpreis und das gefensterte Buch (KONZEPT §13). Rein, ohne I/O.
//
// Fenster: Mitte c (price_unit), halbe Breite floor(c · windowBp / 10 000); es wandert erst, wenn der
// Mittelpreis um mehr als stepBp von c abweicht (Hysterese: wenige Fensterbewegungen und
// Eintritts-Datensätze). Mittelpreis = floor((bestes Gebot + bestes Angebot) / 2). Ganzzahlig, exakt.
import { BookSide } from './side.ts';
import {
  ASK,
  BID,
  BookRecordError,
  inWindow,
  type BookMsg,
  type BookSnapshot,
  type BookWindow,
  type Coverage,
  type Level,
  type Side,
} from './records.ts';

export interface WindowConfig {
  /** halbe Fensterbreite in Basispunkten (100 = ±1 %). */
  windowBp: number;
  /** Abweichung des Mittelpreises von der Fenstermitte, ab der das Fenster wandert (Basispunkte). */
  stepBp: number;
}

export function windowAround(center: number, windowBp: number): BookWindow {
  const half = Math.floor((center * windowBp) / 10_000);
  return { lo: center - half, hi: center + half };
}

export function midPrice(bids: BookSide, asks: BookSide): number | null {
  const b = bids.max();
  const a = asks.min();
  if (b === null || a === null) return null;
  return Math.floor((b + a) / 2);
}

/** Nur die Stufen innerhalb des Fensters; Anwendung von Datensätzen mit Rückmeldung je Änderung. */
export class WindowedBook {
  readonly bids = new BookSide();
  readonly asks = new BookSide();
  window: BookWindow = { lo: 0, hi: -1 };

  side(s: Side): BookSide {
    return s === BID ? this.bids : this.asks;
  }

  /** Zustand = Schnappschuss. */
  load(s: BookSnapshot): void {
    this.bids.clear();
    this.asks.clear();
    this.window = { ...s.window };
    for (const l of s.levels) {
      if (!inWindow(s.window, l.px) || l.q <= 0)
        throw new BookRecordError(`Schnappschuss u=${s.u}: Stufe ${l.px} außerhalb/leer`);
      this.side(l.side).set(l.px, l.q);
    }
  }

  /**
   * Datensatz anwenden. onChange(side, px, alt, neu, echt): echt = Diff (Zu-/Abnahme), sonst
   * Fensterbewegung bzw. Eintritt.
   */
  apply(
    m: BookMsg,
    onChange?: (side: Side, px: number, oldQ: number, newQ: number, real: boolean) => void,
  ): void {
    for (const d of m.diffs) {
      if (!inWindow(this.window, d.px))
        throw new BookRecordError(`u=${m.u}: Diff ${d.px} außerhalb des Fensters`);
      const old = this.side(d.side).set(d.px, d.q);
      onChange?.(d.side, d.px, old, d.q, true);
    }
    if (m.window) {
      const w = m.window;
      for (const s of [BID, ASK] as const) {
        const side = this.side(s);
        if (onChange) {
          for (const [px, q] of [
            ...side.range(-Infinity, w.lo - 1),
            ...side.range(w.hi + 1, Infinity),
          ])
            onChange(s, px, q, 0, false);
        }
        side.retain(w.lo, w.hi);
      }
      this.window = { ...w };
    }
    for (const e of m.entries) {
      if (!inWindow(this.window, e.px))
        throw new BookRecordError(`u=${m.u}: Eintritt ${e.px} außerhalb des Fensters`);
      const old = this.side(e.side).set(e.px, e.q);
      onChange?.(e.side, e.px, old, e.q, false);
    }
  }

  levels(): Level[] {
    const out: Level[] = [];
    for (const s of [BID, ASK] as const)
      for (const [px, q] of this.side(s).range(-Infinity, Infinity)) out.push({ side: s, px, q });
    return out;
  }

  snapshot(T: number, u: number, coverage: Coverage): BookSnapshot {
    return { T, u, window: { ...this.window }, coverage: { ...coverage }, levels: this.levels() };
  }
}

/**
 * Erzeugt aus dem vollständigen lokalen Buch den Datensatzstrom des Fensters (Live-Seite).
 * Hält eine eigene Kopie des gefensterten Buchs (Eintritte brauchen „war vorher nicht im Fenster").
 */
export class WindowEmitter {
  readonly cfg: WindowConfig;
  center = 0;
  readonly view = new WindowedBook();

  constructor(cfg: WindowConfig) {
    if (!(cfg.windowBp > 0 && cfg.windowBp <= 5_000)) throw new Error('windowBp in (0, 5000]');
    if (!(cfg.stepBp >= 0 && cfg.stepBp < cfg.windowBp)) throw new Error('stepBp in [0, windowBp)');
    this.cfg = cfg;
  }

  /** Nach (Neu-)Synchronisation: Fenster um den Mittelpreis, Schnappschuss des Fensters. */
  start(bids: BookSide, asks: BookSide, T: number, u: number, coverage: Coverage): BookSnapshot {
    const mid = midPrice(bids, asks);
    if (mid === null) throw new BookRecordError('Buch ohne Gebote oder Angebote');
    this.center = mid;
    const w = windowAround(mid, this.cfg.windowBp);
    const levels: Level[] = [];
    for (const [px, q] of bids.range(w.lo, w.hi)) levels.push({ side: BID, px, q });
    for (const [px, q] of asks.range(w.lo, w.hi)) levels.push({ side: ASK, px, q });
    const snap: BookSnapshot = { T, u, window: w, coverage: { ...coverage }, levels };
    this.view.load(snap);
    return snap;
  }

  /**
   * Eine Binance-Nachricht wurde auf das volle Buch angewandt (`changes` = ihre Stufen in
   * Lieferform). Liefert den Datensatz für den Strom.
   */
  message(
    bids: BookSide,
    asks: BookSide,
    T: number,
    u: number,
    pu: number,
    changes: readonly Level[],
  ): BookMsg {
    const w0 = this.view.window;
    const diffs = changes.filter((l) => inWindow(w0, l.px));
    let window: BookWindow | null = null;
    const entries: Level[] = [];
    const mid = midPrice(bids, asks);
    if (mid !== null && Math.abs(mid - this.center) * 10_000 > this.center * this.cfg.stepBp) {
      this.center = mid;
      const w = windowAround(mid, this.cfg.windowBp);
      if (w.lo !== w0.lo || w.hi !== w0.hi) {
        window = w;
        for (const [s, side] of [
          [BID, bids],
          [ASK, asks],
        ] as const) {
          for (const [px, q] of side.range(w.lo, w.hi))
            if (!inWindow(w0, px)) entries.push({ side: s, px, q });
        }
      }
    }
    const m: BookMsg = { T, u, pu, diffs, window, entries, aux: false };
    this.view.apply(m);
    return m;
  }

  /**
   * Hilfsdatensatz: Stufen des Fensters auf den Stand des vollen Buchs bringen (nach Ergänzung aus
   * einem REST-Schnappschuss). Liefert null, wenn sich im Fenster nichts ändert.
   */
  resyncView(bids: BookSide, asks: BookSide, T: number, u: number): BookMsg | null {
    const w = this.view.window;
    const entries: Level[] = [];
    for (const [s, full] of [
      [BID, bids],
      [ASK, asks],
    ] as const) {
      const v = this.view.side(s);
      for (const [px, q] of full.range(w.lo, w.hi))
        if (v.get(px) !== q) entries.push({ side: s, px, q });
      for (const [px] of v.range(w.lo, w.hi))
        if (full.get(px) === 0) entries.push({ side: s, px, q: 0 });
    }
    if (!entries.length) return null;
    entries.sort((a, b) => a.side - b.side || a.px - b.px);
    const m: BookMsg = { T, u, pu: u, diffs: [], window: null, entries, aux: true };
    this.view.apply(m);
    return m;
  }
}
