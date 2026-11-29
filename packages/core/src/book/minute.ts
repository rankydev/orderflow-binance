// Minutenwerte je Preiszeile (book_1m, KONZEPT §13) aus dem Datensatzstrom. Rein, ohne I/O. Live
// und Prüf-CLI benutzen genau diese Klasse mit denselben Ereignissen – so lässt sich book_1m aus
// book_diff exakt nachrechnen.
//
// Zeile = floor(px / rowPx) je Seite; Q(t) = Σ Lots der Stufen der Zeile im gefensterten Buch zum
// Zeitpunkt t. Ereigniszeit t = max(T, voriges t) (monoton). Je Minute M (UTC, [M, M + 60 s)):
//   qms      = ∫ Q(t) dt über die gezählte Zeit der Minute, in Lot·ms (mittlere Ruhemenge über die
//              gezählte Zeit = qms / coverMs)
//   qMax     = Maximum von Q über die gezählte Zeit (inkl. Stand zu ihrem Beginn)
//   qEnd     = Q am Minutenende, null wenn dort nicht gezählt wurde
//   inc/dec  = Σ positive bzw. negative Mengenänderungen echter Diffs (Fensterbewegung, Eintritt,
//              Ergänzung und Neusynchronisation zählen nicht)
//   coverMs  = gezählte Zeit der Minute (ms); 60 000 = vollständig
//   complete = die Zeile lag während der ganzen gezählten Zeit vollständig im Fenster und im
//              vollständig bekannten Bereich (Coverage)
// Gezählt wird, solange das Buch gültig ist – zwischen reset (Synchronisation) und invalidate
// (Lücke, Stopp) – und nicht unterdrückt: nach processStart(t) zählt der Rest der laufenden Minute
// nicht (der vorige Prozess hat sie ggf. als Teilminute geschrieben; Schlüssel bleiben eindeutig, das
// Nachrechnen deterministisch). Ausgegeben werden nur Minuten mit coverMs > 0 und je Zeile nur, wenn
// sie in der gezählten Zeit Menge hatte oder sich änderte.
import { BID, type BookMsg, type BookSnapshot, type Coverage, type Side } from './records.ts';
import { WindowedBook } from './window.ts';

export const MINUTE = 60_000;

export interface MinuteRow {
  /** Minutenbeginn (ms UTC). */
  ts: number;
  side: Side;
  /** untere Grenze der Zeile in price_unit (= Zeilenindex · rowPx). */
  px: number;
  qms: number;
  qMax: number;
  qEnd: number | null;
  inc: number;
  dec: number;
  coverMs: number;
  complete: boolean;
}

interface Acc {
  side: Side;
  row: number;
  q: number;
  last: number;
  qms: number;
  max: number;
  inc: number;
  dec: number;
}

export class MinuteAggregator {
  readonly rowPx: number;
  private readonly book = new WindowedBook();
  private readonly rows = new Map<number, Acc>();
  private valid = false;
  private minute: number | null = null;
  private t = 0;
  private suppressUntil = 0;
  /** Beginn der laufenden gezählten Strecke (null = es wird gerade nicht gezählt). */
  private segStart: number | null = null;
  private coverMs = 0;
  private coverage: Coverage = { bidLo: 0, askHi: 0 };
  private maxBidLo = 0;
  private minAskHi = Number.MAX_SAFE_INTEGER;
  private maxWinLo = 0;
  private minWinHi = Number.MAX_SAFE_INTEGER;
  private readonly emit: (rows: MinuteRow[], ts: number) => void;

  constructor(rowPx: number, emit: (rows: MinuteRow[], ts: number) => void) {
    if (!Number.isSafeInteger(rowPx) || rowPx <= 0) throw new Error('rowPx > 0');
    this.rowPx = rowPx;
    this.emit = emit;
  }

  get isValid(): boolean {
    return this.valid;
  }

  /** Gefenstertes Buch (für Prüfungen). */
  get view(): WindowedBook {
    return this.book;
  }

  /** Anzahl gehaltener Zeilen (Speicher, Health). */
  get rowCount(): number {
    return this.rows.size;
  }

  private countingAt(t: number): boolean {
    return this.valid && t >= this.suppressUntil;
  }

  private integrateTo(to: number): void {
    for (const a of this.rows.values()) {
      if (this.segStart !== null) a.qms += a.q * (to - a.last);
      a.last = to;
    }
  }

  private neutralBounds(): void {
    this.maxBidLo = 0;
    this.minAskHi = Number.MAX_SAFE_INTEGER;
    this.maxWinLo = 0;
    this.minWinHi = Number.MAX_SAFE_INTEGER;
  }

  private noteBounds(): void {
    if (this.segStart === null) return;
    this.maxBidLo = Math.max(this.maxBidLo, this.coverage.bidLo);
    this.minAskHi = Math.min(this.minAskHi, this.coverage.askHi);
    this.maxWinLo = Math.max(this.maxWinLo, this.book.window.lo);
    this.minWinHi = Math.min(this.minWinHi, this.book.window.hi);
  }

  private startCounting(): void {
    if (this.segStart !== null || !this.countingAt(this.t)) return;
    this.segStart = this.t;
    for (const a of this.rows.values()) if (a.q > a.max) a.max = a.q;
    this.noteBounds();
  }

  private stopCounting(): void {
    if (this.segStart === null) return;
    this.coverMs += this.t - this.segStart;
    this.segStart = null;
  }

  /** Zeit vorrücken; schließt dabei alle Minuten vor `T`. */
  advance(T: number): void {
    const t = Math.max(T, this.t);
    if (this.minute === null) this.minute = t - (t % MINUTE);
    let m: number = this.minute;
    while (t >= m + MINUTE) {
      const end: number = m + MINUTE;
      this.integrateTo(end);
      this.t = end;
      const counting = this.segStart !== null;
      this.stopCounting();
      this.out(m, counting);
      // nächste Minute vorbereiten
      for (const [k, a] of this.rows) {
        if (a.q === 0) this.rows.delete(k);
        else Object.assign(a, { qms: 0, inc: 0, dec: 0, max: 0, last: end });
      }
      this.coverMs = 0;
      this.neutralBounds();
      m = !this.valid && this.rows.size === 0 ? t - (t % MINUTE) : end;
      this.minute = m;
      if (m !== end) this.t = m;
      this.startCounting();
    }
    this.integrateTo(t);
    this.t = t;
  }

  private out(ts: number, countingAtEnd: boolean): void {
    if (this.coverMs <= 0) return;
    const rows: MinuteRow[] = [];
    for (const a of this.rows.values()) {
      if (a.qms === 0 && a.max === 0 && a.inc === 0 && a.dec === 0) continue;
      const lo = a.row * this.rowPx;
      const hi = lo + this.rowPx - 1;
      rows.push({
        ts,
        side: a.side,
        px: lo,
        qms: a.qms,
        qMax: a.max,
        qEnd: countingAtEnd ? a.q : null,
        inc: a.inc,
        dec: a.dec,
        coverMs: this.coverMs,
        complete:
          lo >= this.maxWinLo &&
          hi <= this.minWinHi &&
          (a.side === BID ? lo >= this.maxBidLo : hi <= this.minAskHi),
      });
    }
    rows.sort((x, y) => x.side - y.side || x.px - y.px);
    this.emit(rows, ts);
  }

  /** Maximum erst nach dem ganzen Datensatz: Stufen einer Nachricht ändern sich gleichzeitig. */
  private readonly touched = new Set<Acc>();
  private settle(): void {
    if (this.segStart !== null) for (const a of this.touched) if (a.q > a.max) a.max = a.q;
    this.touched.clear();
  }

  private change(side: Side, px: number, oldQ: number, newQ: number, real: boolean): void {
    if (oldQ === newQ) return;
    const row = Math.floor(px / this.rowPx);
    const k = row * 2 + (side - 1);
    let a = this.rows.get(k);
    if (!a) {
      a = { side, row, q: 0, last: this.t, qms: 0, max: 0, inc: 0, dec: 0 };
      this.rows.set(k, a);
    }
    a.q += newQ - oldQ;
    this.touched.add(a);
    if (this.segStart === null) return;
    if (real) {
      if (newQ > oldQ) a.inc += newQ - oldQ;
      else a.dec += oldQ - newQ;
    }
  }

  /** Synchronisation (bzw. Wiederaufsetzen): gefenstertes Buch = Schnappschuss, ab jetzt gültig. */
  reset(s: BookSnapshot): void {
    this.advance(s.T);
    for (const l of this.book.levels()) this.change(l.side, l.px, l.q, 0, false);
    this.book.load(s);
    this.coverage = { ...s.coverage };
    this.valid = true;
    this.startCounting();
    for (const l of s.levels) this.change(l.side, l.px, 0, l.q, false);
    this.settle();
    this.noteBounds();
  }

  /** Binance-Datensatz (bzw. Hilfsdatensatz) anwenden; ohne gültiges Buch ignoriert. */
  message(m: BookMsg): void {
    this.advance(m.T);
    if (!this.valid) return;
    this.book.apply(m, (s, px, o, n, real) => this.change(s, px, o, n, real));
    this.settle();
    this.noteBounds();
  }

  /** Neuer vollständig bekannter Bereich (aus einem Schnappschuss). */
  setCoverage(c: Coverage, T: number): void {
    this.advance(T);
    this.coverage = { ...c };
    this.noteBounds();
  }

  /** Buch ab T nicht mehr gültig (Lücke, Stopp). */
  invalidate(T: number): void {
    this.advance(T);
    if (!this.valid) return;
    this.stopCounting();
    for (const l of this.book.levels()) this.change(l.side, l.px, l.q, 0, false);
    this.touched.clear();
    this.book.bids.clear();
    this.book.asks.clear();
    this.valid = false;
  }

  /** Prozessstart bei T: der Rest der laufenden Minute zählt nicht. */
  processStart(T: number): void {
    this.advance(T);
    this.suppressUntil = this.t - (this.t % MINUTE) + MINUTE;
    this.stopCounting();
  }

  /** Laufende Minute sofort ausgeben (nur nach invalidate, z. B. beim Beenden). */
  flush(): void {
    if (this.valid) throw new Error('flush nur nach invalidate');
    if (this.minute !== null) this.out(this.minute, false);
    this.rows.clear();
    this.coverMs = 0;
    this.minute = null;
  }
}
