// Zusammenführen der beiden Quellen der Nachrechnung (Buchereignisse, Trades) in die Engine – Pull-Variante des
// RefillMerger (packages/core/src/refill/merge.ts) für Quellen, die erst bei Bedarf lesen. Ordnung wie dort:
// (T geklammert je Strom, Buch vor Trade bei gleichem T, Folge je Strom). Zusätzlich:
//   - Lücken aus fehlenden Tradedateien werden bei ihrem Beginn eingeordnet (Kennzeichen GAP_DETECTOR);
//   - ab dem ersten fehlenden Tradetag nach Tagesbeginn endet die Rechnung (auch das Buch), damit offene
//     Messpunkte als tail_open enden statt mit fehlenden Trades gerechnet zu werden.
// Gleichheit mit dem RefillMerger prüft apps/refill/test/merge-loop.test.ts.
import {
  bookEventT,
  type RefillBookEvent,
  type RefillEngine,
  type TradeIn,
} from '@orderflow/core/refill';

export interface MissingRange {
  from: number;
  to: number;
}

export interface FeedOptions {
  /** obere Grenze der Daten (exklusiv) */
  to: number;
  dayStart: number;
  /** bekannte fehlende Tradebereiche; wird während des Lesens ergänzt (Tradequelle) */
  missing: readonly MissingRange[];
  /** Buchquelle am Ende schließen (Standard true) */
  closeBook?: boolean;
  /** alle n Ereignisse aufgerufen (Speichermessung) */
  onTick?: () => void;
}

/** Datenende: erster fehlender Tradebereich nach Tagesbeginn, sonst `to`. */
export function dataEnd(o: FeedOptions): number {
  let e = o.to;
  for (const m of o.missing) if (m.to > o.dayStart) e = Math.min(e, Math.max(m.from, o.dayStart));
  return e;
}

/** Speist beide Quellen in die Engine; liefert das Datenende (für engine.finish). Schließt beide Quellen. */
export async function feed(
  eng: RefillEngine,
  book: AsyncIterator<RefillBookEvent>,
  trades: AsyncIterator<TradeIn>,
  o: FeedOptions,
): Promise<number> {
  let b = await book.next();
  let t = await trades.next();
  let bc = -Infinity;
  let tc = -Infinity;
  let k = 0;
  let missingSeen = 0;
  const pendingGaps: RefillBookEvent[] = [];
  try {
    for (;;) {
      while (missingSeen < o.missing.length) {
        const m = o.missing[missingSeen++]!;
        pendingGaps.push({
          k: 'gap',
          from: m.from,
          to: m.to,
          reason: 'trades_missing',
          book: false,
        });
      }
      const bt = b.done ? Infinity : Math.max(bookEventT(b.value), bc);
      const tt = t.done ? Infinity : Math.max(t.value.T, tc);
      const nt = Math.min(bt, tt);
      while (
        pendingGaps.length &&
        bookEventT(pendingGaps[0]!) <= nt &&
        bookEventT(pendingGaps[0]!) < o.to
      ) {
        const g = pendingGaps.shift()!;
        eng.book(g);
        bc = Math.max(bc, bookEventT(g));
      }
      if (nt >= dataEnd(o)) break;
      if (bt <= tt) {
        eng.book(b.value as RefillBookEvent);
        bc = bt;
        b = await book.next();
      } else {
        eng.trade(t.value as TradeIn);
        tc = tt;
        t = await trades.next();
      }
      if (o.onTick && ++k % 200_000 === 0) o.onTick();
    }
  } finally {
    // vorzeitig beendete Tradequelle schließen; die Buchquelle schließt der Aufrufer (er liest sie ggf. weiter, um
    // die nächste Probe nach dem Datenende zu sehen) – offener book_diff-Cursor blockiert sonst die Verbindung
    await trades.return?.(undefined);
    if (o.closeBook !== false) await book.return?.(undefined);
  }
  return dataEnd(o);
}
