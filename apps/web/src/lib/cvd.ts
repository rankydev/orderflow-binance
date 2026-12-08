// CVD-Linie (Cumulative Volume Delta) als Unterfläche unter dem Kurs (sub-panes.ts): kumuliertes Delta
// (Ask − Bid = buyQ − sellQ je Kerze, BarItem.b − BarItem.s). Dieselbe Rechnung wie die Stats-Zeile
// „CVD Tag" (stats-grid.ts computeStats nutzt computeCvd): Reset an jeder Tagesgrenze (Sitzungsbeginn,
// Profil ▾, Standard 00:00 UTC), unbekannt („–"), solange der Tagesbeginn vor dem geladenen Fenster liegt
// oder eine Datenlücke dazwischen liegt. Modus „fortlaufend": Summe ab dem ersten Bar des geladenen
// Fensters (Nullpunkt hängt vom geladenen Bereich ab) bzw. neu ab einer Datenlücke.
//
// Keine eigene Abfrage: buyQ/sellQ sind Grundspalten jeder Bar-Kachel (auch ohne stats=1).
import {
  customSeriesDefaultOptions,
  type CustomData,
  type CustomSeriesOptions,
  type CustomSeriesPricePlotValues,
  type CustomSeriesWhitespaceData,
  type ICustomSeriesPaneRenderer,
  type ICustomSeriesPaneView,
  type PaneRendererCustomData,
  type PriceToCoordinateConverter,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts';
import { fmtQty } from './format.ts';
import { fmtShownZ } from './time-format.ts';
import type { BarItem } from './types.ts';

export type CvdMode = 'day' | 'run';

export interface CvdInput {
  /** Tagesgrenze = UTC + offsetH (Sitzungsbeginn wie Profil/Stats) */
  offsetH: number;
  tfSec: number;
  /** Beginn des geladenen Fensters (s) */
  windowStartSec: number;
  /** Abschnitte ohne Daten im Fenster als [von, bis) in s */
  gaps?: readonly [number, number][];
}

/** Tages-CVD nur, wenn die Tagesgrenze (UTC + offsetH) auf einer Bar-Grenze liegt (Stats F-1). */
export function cvdAligned(offsetH: number, tfSec: number): boolean {
  return (((offsetH * 3600) % tfSec) + tfSec) % tfSec === 0;
}

/** CVD je Bar (Lots; NaN = unbekannt) und Beginn (s) des Abschnitts, über den summiert wird. */
export interface CvdColumns {
  cvd: Float64Array;
  from: Float64Array;
}

/**
 * CVD je Item des Fensters.
 *  - 'day': Reset an jeder Tagesgrenze; NaN, solange der Tagesbeginn vor dem Fenster liegt, ab einer Lücke
 *    bis zur nächsten Tagesgrenze und immer bei nicht ausgerichteter Tagesgrenze (cvdAligned) –
 *    identisch mit der Stats-Zeile „CVD Tag".
 *  - 'run': ab dem ersten Bar des Fensters; nach einer Lücke neu ab dem ersten Bar dahinter.
 * Minuten ohne Trades fehlen in den Daten grundsätzlich; summiert wird über die vorhandenen Bars.
 */
export function computeCvd(items: readonly BarItem[], x: CvdInput, mode: CvdMode): CvdColumns {
  const n = items.length;
  const cvdOut = new Float64Array(n);
  const fromOut = new Float64Array(n);
  const gaps = x.gaps ?? [];
  if (mode === 'day' && !cvdAligned(x.offsetH, x.tfSec)) {
    cvdOut.fill(Number.NaN);
    fromOut.fill(Number.NaN);
    return { cvd: cvdOut, from: fromOut };
  }
  const off = x.offsetH * 3600;
  let day = Number.NaN;
  let start = Number.NaN;
  let cvd = Number.NaN;
  for (let i = 0; i < n; i++) {
    const it = items[i]!;
    if (mode === 'day') {
      const d = Math.floor((it.t - off) / 86_400);
      if (d !== day) {
        day = d;
        start = d * 86_400 + off;
        // Tagesbeginn im Fenster? Sonst fehlt der Anfang → unbekannt bis zur nächsten Grenze
        cvd = start >= x.windowStartSec ? 0 : Number.NaN;
      }
      // Lücke zwischen Tagesbeginn und diesem Bar → unbekannt bis zur nächsten Grenze
      for (const [gs, ge] of gaps) if (gs < it.t && ge > start) cvd = Number.NaN;
    } else {
      if (i === 0) {
        start = it.t;
        cvd = 0;
      }
      // Lücke seit Beginn des Abschnitts → neuer Abschnitt ab diesem Bar
      for (const [gs, ge] of gaps)
        if (gs < it.t && ge > start) {
          start = it.t;
          cvd = 0;
        }
    }
    cvd += it.b - it.s;
    cvdOut[i] = cvd;
    fromOut[i] = start;
  }
  return { cvd: cvdOut, from: fromOut };
}

/** Datenpunkt der CVD-Serie (Werte in Basiswährung); Lücken sind Whitespace ({ time }). */
export interface CvdPoint extends CustomData<Time> {
  time: UTCTimestamp;
  /** CVD in Basiswährung */
  v: number;
  /** Beginn des Abschnitts (s): Tagesbeginn bzw. Beginn der fortlaufenden Summe */
  from: number;
  /** neuer Abschnitt: keine Verbindung zum vorigen Punkt (Tagesreset, nach Lücke/unbekannt) */
  brk: boolean;
}

export type CvdDatum = CvdPoint | CustomSeriesWhitespaceData<Time>;

/** Punkte der Serie aus den Spalten (ein Punkt je Item, gleiche Zeit – exakt an den Kerzen). */
export function cvdPoints(
  items: readonly BarItem[],
  c: CvdColumns,
  qtyDecimals: number,
): CvdDatum[] {
  const scale = 10 ** qtyDecimals;
  const out = new Array<CvdDatum>(items.length);
  let prevFrom = Number.NaN;
  for (let i = 0; i < items.length; i++) {
    out[i] = cvdPointAt(items, c, i, scale, prevFrom);
    prevFrom = Number.isFinite(c.cvd[i]!) ? c.from[i]! : Number.NaN;
  }
  return out;
}

/** Punkt i (für Live-Änderungen einzeln); prevFrom = Abschnitt des vorigen Punkts (NaN = keiner). */
export function cvdPointAt(
  items: readonly BarItem[],
  c: CvdColumns,
  i: number,
  scale: number,
  prevFrom = i > 0 && Number.isFinite(c.cvd[i - 1]!) ? c.from[i - 1]! : Number.NaN,
): CvdDatum {
  const it = items[i]!;
  const v = c.cvd[i]!;
  if (!Number.isFinite(v)) return { time: it.time };
  return { time: it.time, v: v / scale, from: c.from[i]!, brk: c.from[i] !== prevFrom };
}

export const CVD_UNKNOWN_NOTE =
  'CVD unbekannt: Tagesbeginn außerhalb des geladenen Bereichs oder Datenlücke seit Tagesbeginn';
export const CVD_UNALIGNED = 'CVD je Tag: Tagesgrenze liegt nicht auf der Bar-Grenze';

/** Tooltip über der CVD-Fläche: CVD (mit Abschnittsbeginn) und Delta der Kerze, Einheit benannt. */
export function cvdHoverText(o: {
  item: BarItem;
  cvdLots: number;
  from: number;
  mode: CvdMode;
  aligned: boolean;
  qtyDecimals: number;
  base: string;
}): string {
  const d = `Δ Kerze ${fmtQty(o.item.b - o.item.s, o.qtyDecimals, true)} ${o.base}`;
  const live = o.item.live ? ' · vorläufig (live)' : '';
  if (o.mode === 'day' && !o.aligned) return `${CVD_UNALIGNED} · ${d}${live}`;
  if (!Number.isFinite(o.cvdLots)) return `${CVD_UNKNOWN_NOTE} · ${d}${live}`;
  const v = `${fmtQty(Math.round(o.cvdLots), o.qtyDecimals, true)} ${o.base}`;
  const since = fmtShownZ(o.from * 1000);
  const what =
    o.mode === 'day'
      ? `CVD Tag ${v} (seit ${since})`
      : `CVD fortlaufend ${v} (seit ${since}; Nullpunkt = Beginn des geladenen Bereichs bzw. nach einer Lücke)`;
  return `${what} · ${d}${live}`;
}

/** Linienfarbe und Nulllinie. */
export const CVD_LINE_COLOR = '#58a6ff';
export const CVD_ZERO_COLOR = 'rgba(139, 148, 158, 0.55)';

/** Standardhöhe der CVD-Fläche (CSS-px): Anteil der Chart-Höhe, begrenzt. */
export const CVD_DEFAULT_SHARE = 0.18;
export const CVD_MIN_PX = 60;
export const CVD_DEFAULT_MAX_PX = 180;
export const CVD_MAX_SHARE = 0.45;

export function cvdDefaultHeight(totalPx: number): number {
  const t = totalPx > 0 ? totalPx : 600;
  return Math.min(CVD_DEFAULT_MAX_PX, Math.max(CVD_MIN_PX, Math.round(t * CVD_DEFAULT_SHARE)));
}

export function clampCvdWant(want: number, totalPx: number): number {
  const hi = totalPx > 0 ? Math.max(CVD_MIN_PX, Math.floor(totalPx * CVD_MAX_SHARE)) : Infinity;
  return Math.min(hi, Math.max(CVD_MIN_PX, Math.round(want)));
}

type Target = Parameters<ICustomSeriesPaneRenderer['draw']>[0];

class CvdRenderer implements ICustomSeriesPaneRenderer {
  data: PaneRendererCustomData<Time, CvdPoint> | null = null;

  draw(target: Target, priceToY: PriceToCoordinateConverter): void {
    target.useBitmapCoordinateSpace((scope) => {
      const d = this.data;
      if (!d || !d.visibleRange || d.bars.length === 0) return;
      const ctx = scope.context;
      const hpr = scope.horizontalPixelRatio;
      const vpr = scope.verticalPixelRatio;
      // Nulllinie über die ganze Breite (gestrichelt)
      const z = priceToY(0);
      if (z !== null) {
        const y = Math.round(z * vpr) + 0.5;
        ctx.save();
        ctx.strokeStyle = CVD_ZERO_COLOR;
        ctx.lineWidth = Math.max(1, Math.floor(vpr));
        ctx.setLineDash([4 * hpr, 4 * hpr]);
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(scope.bitmapSize.width, y);
        ctx.stroke();
        ctx.restore();
      }
      // nur der sichtbare Bereich: die Bibliothek rechnet x nur für ihn neu (Bars davor/danach tragen
      // veraltete x-Werte aus früheren Frames – eine Verbindung dorthin ergäbe Striche quer durchs Bild)
      const from = Math.max(0, d.visibleRange.from);
      const to = Math.min(d.bars.length, d.visibleRange.to);
      ctx.strokeStyle = CVD_LINE_COLOR;
      ctx.lineWidth = Math.max(1, Math.round(1.5 * hpr));
      ctx.lineJoin = 'round';
      ctx.beginPath();
      let open = false;
      for (let i = from; i < to; i++) {
        const b = d.bars[i]!;
        const p = b.originalData;
        if (p.v === undefined || !Number.isFinite(p.v)) {
          open = false;
          continue;
        }
        const ym = priceToY(p.v);
        if (ym === null) {
          open = false;
          continue;
        }
        const x = b.x * hpr;
        const y = ym * vpr;
        // neuer Abschnitt (Tagesreset, nach Lücke): kein Verbindungsstrich
        if (!open || p.brk) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
        open = true;
      }
      ctx.stroke();
    });
  }
}

/** Custom Series der CVD-Linie (eigene Abschnitte statt Verbindung über Tagesgrenzen und Lücken). */
export class CvdSeriesView implements ICustomSeriesPaneView<Time, CvdPoint, CustomSeriesOptions> {
  private readonly r = new CvdRenderer();
  renderer(): ICustomSeriesPaneRenderer {
    return this.r;
  }
  update(data: PaneRendererCustomData<Time, CvdPoint>): void {
    this.r.data = data;
  }
  /**
   * Skala nur über die sichtbaren Werte (nicht zwingend mit 0: sonst würde die Linie fern von 0 flach
   * gedrückt); die Nulllinie erscheint, sobald 0 im sichtbaren Bereich liegt – bei „je Tag" nach jedem
   * Tagesbeginn ohnehin.
   */
  priceValueBuilder(p: CvdPoint): CustomSeriesPricePlotValues {
    return [p.v];
  }
  isWhitespace(
    p: CvdPoint | CustomSeriesWhitespaceData<Time>,
  ): p is CustomSeriesWhitespaceData<Time> {
    return (p as Partial<CvdPoint>).v === undefined;
  }
  defaultOptions(): CustomSeriesOptions {
    return { ...customSeriesDefaultOptions, lastValueVisible: false, priceLineVisible: false };
  }
}
