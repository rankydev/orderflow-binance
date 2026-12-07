// Zusammenführen von Buchstrom und Trades nach Matching-Engine-Zeit T mit Wasserstand (Festlegung §5). Rein.
// Ordnung (T, Art: Buch vor Trade, Folge innerhalb der Art) – die Folge je Strom bleibt erhalten (u bzw. aggId).
// Freigegeben wird bis zum Wasserstand min(letztes T Buch, letztes T Trades): Ereignisse mit T < Wasserstand.
// Ein Strom kann sein Ende melden (close…) oder „nichts mehr vor T" (advance…, z. B. 2 s ohne Trade live).
// Die Ausgabe hängt nur von den Ereignissen ab, nie von der Stückelung der Eingabe.
import type { RefillEngine } from './engine.ts';
import type { RefillBookEvent, TradeIn } from './types.ts';

export function bookEventT(ev: RefillBookEvent): number {
  return ev.k === 'msg' ? ev.m.T : ev.k === 'reset' ? ev.snap.T : ev.k === 'gap' ? ev.from : ev.T;
}

export class RefillMerger {
  private readonly eng: RefillEngine;
  private book: RefillBookEvent[] = [];
  private bookTs: number[] = [];
  private bh = 0;
  private trades: TradeIn[] = [];
  private tradeTs: number[] = [];
  private th = 0;
  /** Zeitstand je Strom: alle künftigen Ereignisse haben T ≥ diesem Wert (geklammert). */
  private bookT = -Infinity;
  private tradeT = -Infinity;
  /** Klammerung je Strom (T läuft nie zurück) */
  private bookClamp = -Infinity;
  private tradeClamp = -Infinity;
  private bookClosed = false;
  private tradesClosed = false;

  constructor(eng: RefillEngine) {
    this.eng = eng;
  }

  pushBook(ev: RefillBookEvent): void {
    if (this.bookClosed) throw new Error('Buchstrom geschlossen');
    this.bookClamp = Math.max(this.bookClamp, bookEventT(ev));
    this.book.push(ev);
    this.bookTs.push(this.bookClamp);
    this.bookT = this.bookClamp;
    this.drain();
  }

  pushTrade(t: TradeIn): void {
    if (this.tradesClosed) throw new Error('Tradestrom geschlossen');
    this.tradeClamp = Math.max(this.tradeClamp, t.T);
    this.trades.push(t);
    this.tradeTs.push(this.tradeClamp);
    this.tradeT = this.tradeClamp;
    this.drain();
  }

  /** Keine Buchereignisse mit T < t mehr. */
  advanceBook(t: number): void {
    this.bookT = Math.max(this.bookT, t);
    this.drain();
  }

  /** Keine Trades mit T < t mehr (live: 2 s ohne Trade → T(Buch) − 2 s). */
  advanceTrades(t: number): void {
    this.tradeT = Math.max(this.tradeT, t);
    this.drain();
  }

  closeBook(): void {
    this.bookClosed = true;
    this.bookT = Infinity;
    this.drain();
  }

  closeTrades(): void {
    this.tradesClosed = true;
    this.tradeT = Infinity;
    this.drain();
  }

  get buffered(): number {
    return this.book.length - this.bh + this.trades.length - this.th;
  }

  private drain(): void {
    for (;;) {
      const b = this.bh < this.book.length ? this.book[this.bh]! : null;
      const t = this.th < this.trades.length ? this.trades[this.th]! : null;
      const bt = b ? this.bookTs[this.bh]! : Infinity;
      const tt = t ? this.tradeTs[this.th]! : Infinity;
      if (b && bt <= tt) {
        // Buch vor Trade bei gleichem T: frei, sobald kein künftiger Trade ein kleineres T haben kann
        if (!(bt <= this.tradeT)) break;
        this.eng.book(b);
        this.bh++;
      } else if (t) {
        // Trade: frei, sobald kein künftiges Buchereignis ein T ≤ diesem haben kann
        if (!(tt < this.bookT)) break;
        this.eng.trade(t);
        this.th++;
      } else break;
    }
    if (this.bh > 4096 && this.bh * 2 > this.book.length) {
      this.book = this.book.slice(this.bh);
      this.bookTs = this.bookTs.slice(this.bh);
      this.bh = 0;
    }
    if (this.th > 4096 && this.th * 2 > this.trades.length) {
      this.trades = this.trades.slice(this.th);
      this.tradeTs = this.tradeTs.slice(this.th);
      this.th = 0;
    }
  }
}
