// Kurzzeit-Historie für die Refill-Erkennung (rein): Stufenänderungen und Zusammenfassungen des Buchs je
// Zeitgruppe (alle Nachrichten mit gleichem T) über die letzten HISTORY_MS, dazu Extremwerte der Trade-Preise.
// Speicher ist durch das Zeitfenster begrenzt, nie durch die Tagesgröße.
import type { Coverage, Side } from '../book/records.ts';

export const levelKey = (side: Side, px: number): number => px * 2 + (side - 1);

/** Zustand des Buchs vor bzw. nach einer Zeitgruppe. */
export interface BookSummary {
  bestBid: number | null;
  bestAsk: number | null;
  mid: number | null;
  depthBid: number;
  depthAsk: number;
  winLo: number;
  winHi: number;
  coverage: Coverage;
}

/**
 * Änderungen je Stufe (verkettete Liste je Schlüssel über einen Ringpuffer mit absoluten Indizes) und
 * Zeitgruppen der Buchnachrichten. Abfragen „Stand nach allen Nachrichten mit T ≤ t" bzw. „T < t".
 */
export class BookHistory {
  // Änderungen
  private cT: number[] = [];
  private cKey: number[] = [];
  private cOld: number[] = [];
  private cNew: number[] = [];
  private cReal: number[] = [];
  private cOldSince: number[] = [];
  private cPrev: number[] = [];
  private cBase = 0;
  private readonly last = new Map<number, number>();
  // Zeitgruppen: T, u der letzten Nachricht, Zusammenfassung VOR der Gruppe
  private gT: number[] = [];
  private gU: number[] = [];
  private gPre: (BookSummary | null)[] = [];
  /** Historie gültig ab (Zeit des letzten Neuaufsetzens); davor unbekannt. */
  start = Infinity;

  get size(): number {
    return this.cT.length + this.gT.length;
  }

  clear(start: number): void {
    this.cT = [];
    this.cKey = [];
    this.cOld = [];
    this.cNew = [];
    this.cReal = [];
    this.cOldSince = [];
    this.cPrev = [];
    this.cBase = 0;
    this.last.clear();
    this.gT = [];
    this.gU = [];
    this.gPre = [];
    this.start = start;
  }

  /** Neue Zeitgruppe (erste Nachricht mit größerem T) bzw. Startpunkt (pre = null). */
  group(T: number, u: number, pre: BookSummary | null): void {
    this.gT.push(T);
    this.gU.push(u);
    this.gPre.push(pre);
  }

  /** u der laufenden Gruppe fortschreiben. */
  setU(u: number): void {
    if (this.gU.length) this.gU[this.gU.length - 1] = u;
  }

  lastGroupT(): number | null {
    return this.gT.length ? this.gT[this.gT.length - 1]! : null;
  }

  change(
    T: number,
    key: number,
    oldQ: number,
    newQ: number,
    real: boolean,
    oldSince: number,
  ): void {
    const abs = this.cBase + this.cT.length;
    const prev = this.last.get(key);
    this.cT.push(T);
    this.cKey.push(key);
    this.cOld.push(oldQ);
    this.cNew.push(newQ);
    this.cReal.push(real ? 1 : 0);
    this.cOldSince.push(oldSince);
    this.cPrev.push(prev ?? -1);
    this.last.set(key, abs);
  }

  /** Einträge älter als cutoff entfernen (nur in größeren Schritten, amortisiert). */
  prune(cutoff: number): void {
    let n = 0;
    while (n < this.cT.length && this.cT[n]! < cutoff) n++;
    if (n > 4096 && n * 2 > this.cT.length) {
      for (let i = 0; i < n; i++) {
        const k = this.cKey[i]!;
        if (this.last.get(k) === this.cBase + i) this.last.delete(k);
      }
      this.cT.splice(0, n);
      this.cKey.splice(0, n);
      this.cOld.splice(0, n);
      this.cNew.splice(0, n);
      this.cReal.splice(0, n);
      this.cOldSince.splice(0, n);
      this.cPrev.splice(0, n);
      this.cBase += n;
    }
    // Gruppen: die letzte vor cutoff bleibt (Bezug für „T < t")
    let g = 0;
    while (g + 1 < this.gT.length && this.gT[g + 1]! < cutoff) g++;
    if (g > 512 && g * 2 > this.gT.length) {
      this.gT.splice(0, g);
      this.gU.splice(0, g);
      this.gPre.splice(0, g);
    }
  }

  /** Index der ersten Gruppe mit T ≥ t (bzw. > t bei strict = false … siehe Aufrufer). */
  private firstGroup(t: number, gt: boolean): number {
    let lo = 0;
    let hi = this.gT.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (gt ? this.gT[mid]! > t : this.gT[mid]! >= t) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }

  /** T der ersten Gruppe mit T ≥ t (null: noch keine). */
  firstT(t: number): number | null {
    const i = this.firstGroup(t, false);
    return i < this.gT.length ? this.gT[i]! : null;
  }

  /** Zusammenfassung nach allen Nachrichten mit T ≤ t (inclusive) bzw. T < t (strict). cur = jetzt. */
  summaryAt(t: number, strict: boolean, cur: () => BookSummary): BookSummary | null {
    if (t < this.start) return null;
    const i = this.firstGroup(t, !strict);
    if (i >= this.gT.length) return cur();
    return this.gPre[i] ?? null;
  }

  /** u der letzten Nachricht mit T ≤ t bzw. T < t. */
  uAt(t: number, strict: boolean): number | null {
    if (t < this.start) return null;
    const i = this.firstGroup(t, !strict) - 1;
    return i >= 0 ? this.gU[i]! : null;
  }

  /** Menge der Stufe nach allen Änderungen mit T ≤ t (strict: T < t); cur = aktuelle Menge. */
  valueAt(key: number, t: number, strict: boolean, cur: number): number | null {
    if (t < this.start) return null;
    let v = cur;
    let idx = this.last.get(key) ?? -1;
    while (idx >= this.cBase) {
      const i = idx - this.cBase;
      const T = this.cT[i]!;
      if (strict ? T < t : T <= t) break;
      v = this.cOld[i]!;
      idx = this.cPrev[i]!;
    }
    return v;
  }

  /** „Positiv seit" der Stufe nach allen Änderungen mit T < t (NaN = nicht vorhanden). */
  sinceAt(key: number, t: number, cur: number): number {
    let v = cur;
    let idx = this.last.get(key) ?? -1;
    while (idx >= this.cBase) {
      const i = idx - this.cBase;
      if (this.cT[i]! < t) break;
      v = this.cOldSince[i]!;
      idx = this.cPrev[i]!;
    }
    return v;
  }

  /** Änderungen der Stufe mit from ≤ T ≤ to: höchste neue Menge, Σ echte Zu-/Abnahmen, Anzahl. */
  during(
    key: number,
    from: number,
    to: number,
  ): { vmax: number; inc: number; dec: number; n: number } {
    let vmax = 0;
    let inc = 0;
    let dec = 0;
    let n = 0;
    let idx = this.last.get(key) ?? -1;
    while (idx >= this.cBase) {
      const i = idx - this.cBase;
      const T = this.cT[i]!;
      if (T < from) break;
      if (T <= to) {
        const nq = this.cNew[i]!;
        const d = nq - this.cOld[i]!;
        n++;
        if (nq > vmax) vmax = nq;
        if (this.cReal[i]) {
          if (d > 0) inc += d;
          else dec -= d;
        }
      }
      idx = this.cPrev[i]!;
    }
    return { vmax, inc, dec, n };
  }
}

/** Monotoner Stapel der Trade-Preise: Maximum (bzw. Minimum) aller Trades mit T ≥ t0 bis jetzt. */
export class MonoStack {
  private t: number[] = [];
  private p: number[] = [];
  private head = 0;
  private readonly max: boolean;

  constructor(max: boolean) {
    this.max = max;
  }

  get size(): number {
    return this.t.length - this.head;
  }

  push(T: number, px: number): void {
    while (this.t.length > this.head) {
      const last = this.p[this.p.length - 1]!;
      if (this.max ? last <= px : last >= px) {
        this.t.pop();
        this.p.pop();
      } else break;
    }
    this.t.push(T);
    this.p.push(px);
  }

  /** Extremwert der Trades mit T ≥ t0 (null: keiner). */
  query(t0: number): number | null {
    let lo = this.head;
    let hi = this.t.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.t[mid]! >= t0) hi = mid;
      else lo = mid + 1;
    }
    return lo < this.t.length ? this.p[lo]! : null;
  }

  prune(cutoff: number): void {
    while (this.head < this.t.length && this.t[this.head]! < cutoff) this.head++;
    if (this.head > 4096 && this.head * 2 > this.t.length) {
      this.t.splice(0, this.head);
      this.p.splice(0, this.head);
      this.head = 0;
    }
  }

  clear(): void {
    this.t = [];
    this.p = [];
    this.head = 0;
  }
}

/** Binärer Min-Heap nach (at, ord, seq). */
export class TimerHeap<T> {
  private a: { at: number; ord: number; seq: number; v: T }[] = [];
  private seq = 0;

  get size(): number {
    return this.a.length;
  }

  private less(i: number, j: number): boolean {
    const x = this.a[i]!;
    const y = this.a[j]!;
    return x.at < y.at || (x.at === y.at && (x.ord < y.ord || (x.ord === y.ord && x.seq < y.seq)));
  }

  push(at: number, ord: number, v: T): void {
    this.a.push({ at, ord, seq: this.seq++, v });
    let i = this.a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!this.less(i, p)) break;
      [this.a[i], this.a[p]] = [this.a[p]!, this.a[i]!];
      i = p;
    }
  }

  peekAt(): number {
    return this.a.length ? this.a[0]!.at : Infinity;
  }

  pop(): T {
    const top = this.a[0]!;
    const last = this.a.pop()!;
    if (this.a.length) {
      this.a[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < this.a.length && this.less(l, m)) m = l;
        if (r < this.a.length && this.less(r, m)) m = r;
        if (m === i) break;
        [this.a[i], this.a[m]] = [this.a[m]!, this.a[i]!];
        i = m;
      }
    }
    return top.v;
  }
}
