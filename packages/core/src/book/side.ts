// Eine Seite eines Orderbuchs (KONZEPT §13): Preise in price_unit (Ganzzahl), Mengen in Lots.
// Sortiert aufsteigend in zwei parallelen Arrays; Suche binär, Einfügen/Löschen per splice. Bei
// einigen tausend Stufen und ≈ 1 000 Änderungen/s ist das billiger als ein Baum (memmove weniger
// Kilobyte) und hält den Speicher klein (zwei Zahlen je Stufe). Rein, ohne I/O.

export class BookSide {
  readonly px: number[] = [];
  readonly q: number[] = [];

  get size(): number {
    return this.px.length;
  }

  /** Index der ersten Stufe mit Preis ≥ p. */
  lowerBound(p: number): number {
    let lo = 0;
    let hi = this.px.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.px[mid]! < p) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  get(p: number): number {
    const i = this.lowerBound(p);
    return i < this.px.length && this.px[i] === p ? this.q[i]! : 0;
  }

  /** Menge setzen (0 = Stufe löschen); liefert die vorige Menge. */
  set(p: number, qty: number): number {
    const i = this.lowerBound(p);
    const hit = i < this.px.length && this.px[i] === p;
    const old = hit ? this.q[i]! : 0;
    if (qty === 0) {
      if (hit) {
        this.px.splice(i, 1);
        this.q.splice(i, 1);
      }
    } else if (hit) {
      this.q[i] = qty;
    } else {
      this.px.splice(i, 0, p);
      this.q.splice(i, 0, qty);
    }
    return old;
  }

  clear(): void {
    this.px.length = 0;
    this.q.length = 0;
  }

  min(): number | null {
    return this.px.length ? this.px[0]! : null;
  }

  max(): number | null {
    return this.px.length ? this.px[this.px.length - 1]! : null;
  }

  /** Stufen mit lo ≤ Preis ≤ hi (aufsteigend). */
  *range(lo: number, hi: number): Generator<[number, number]> {
    for (let i = this.lowerBound(lo); i < this.px.length && this.px[i]! <= hi; i++) {
      yield [this.px[i]!, this.q[i]!];
    }
  }

  /** Alle Stufen außerhalb [lo, hi] entfernen; liefert ihre Anzahl. */
  retain(lo: number, hi: number): number {
    const a = this.lowerBound(lo);
    const b = this.lowerBound(hi + 1);
    const n = this.px.length - (b - a);
    if (n === 0) return 0;
    this.px.splice(b);
    this.q.splice(b);
    this.px.splice(0, a);
    this.q.splice(0, a);
    return n;
  }
}
