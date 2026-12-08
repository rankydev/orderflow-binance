// CVD-Linie (Cumulative Volume Delta) als Unterfläche unter dem Kurs (sub-panes.ts): kumuliertes Delta
// (Ask − Bid = buyQ − sellQ je Kerze, BarItem.b − BarItem.s). Dieselbe Rechnung wie die Stats-Zeile
// „CVD Tag" (stats-grid.ts computeStats nutzt computeCvd): Reset an jeder Tagesgrenze (Sitzungsbeginn,
// Profil ▾, Standard 00:00 UTC), unbekannt („–"), solange der Tagesbeginn vor dem geladenen Fenster liegt
// oder eine Datenlücke dazwischen liegt. Modus „fortlaufend": Summe ab dem ersten Bar des geladenen
// Fensters, angezeigt „ab linkem Bildrand" (Nullpunkt = erste sichtbare Kerze, unabhängig vom
// Nachladen), nach einer Datenlücke neu. Bei Kerzen ≥ 1 Tag gilt automatisch „fortlaufend".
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

/**
 * CVD je Bar (Lots; NaN = unbekannt) und Beginn (s) des Abschnitts, über den summiert wird. Die Arrays
 * können länger sein als die Items (Reserve für Live-Kerzen); gültig sind die ersten `items.length`.
 */
export interface CvdColumns {
  cvd: Float64Array;
  from: Float64Array;
}

/** Länge einer Sitzung (s): Kerzen ab dieser Länge haben kein sinnvolles „je Tag". */
export const SESSION_SEC = 86_400;

/**
 * Ein Schritt der CVD-Rechnung (dieselbe Regel für das ganze Fenster und für Live-Kerzen): Wert und
 * Abschnittsbeginn von `it` aus dem vorigen Bar (prevCvd, prevStart; NaN = kein voriger Bar).
 *  - 'day': neuer Tag → 0 (Tagesbeginn im Fenster) bzw. NaN (Anfang fehlt); Lücke seit Tagesbeginn → NaN.
 *  - 'run': erster Bar → 0; Lücke seit Abschnittsbeginn → neuer Abschnitt ab diesem Bar.
 */
export function cvdStep(
  prevCvd: number,
  prevStart: number,
  it: BarItem,
  x: CvdInput,
  mode: CvdMode,
): [cvd: number, start: number] {
  const gaps = x.gaps ?? [];
  let cvd = prevCvd;
  let start = prevStart;
  if (mode === 'day') {
    const off = x.offsetH * 3600;
    const dayStart = Math.floor((it.t - off) / 86_400) * 86_400 + off;
    if (dayStart !== prevStart) {
      start = dayStart;
      // Tagesbeginn im Fenster? Sonst fehlt der Anfang → unbekannt bis zur nächsten Grenze
      cvd = dayStart >= x.windowStartSec ? 0 : Number.NaN;
    }
    // Lücke zwischen Tagesbeginn und diesem Bar → unbekannt bis zur nächsten Grenze
    for (const [gs, ge] of gaps) if (gs < it.t && ge > start) cvd = Number.NaN;
  } else {
    if (!Number.isFinite(prevStart)) {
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
  return [cvd + (it.b - it.s), start];
}

/**
 * CVD je Item des Fensters.
 *  - 'day': Reset an jeder Tagesgrenze; NaN, solange der Tagesbeginn vor dem Fenster liegt, ab einer Lücke
 *    bis zur nächsten Tagesgrenze und immer bei nicht ausgerichteter Tagesgrenze (cvdAligned) –
 *    identisch mit der Stats-Zeile „CVD Tag".
 *  - 'run': ab dem ersten Bar des Fensters; nach einer Lücke neu ab dem ersten Bar dahinter. Angezeigt
 *    wird „ab linkem Bildrand" (cvdAnchorAt): die Differenzen hängen nicht vom Fensteranfang ab.
 * Minuten ohne Trades fehlen in den Daten grundsätzlich; summiert wird über die vorhandenen Bars.
 */
export function computeCvd(items: readonly BarItem[], x: CvdInput, mode: CvdMode): CvdColumns {
  const n = items.length;
  const out: CvdColumns = { cvd: new Float64Array(n), from: new Float64Array(n) };
  for (let i = 0; i < n; i++) writeCvdAt(out, items, i, x, mode);
  return out;
}

/** Wert i aus Wert i − 1 neu schreiben (Fenster und Live). */
function writeCvdAt(
  c: CvdColumns,
  items: readonly BarItem[],
  i: number,
  x: CvdInput,
  mode: CvdMode,
): void {
  if (mode === 'day' && !cvdAligned(x.offsetH, x.tfSec)) {
    c.cvd[i] = Number.NaN;
    c.from[i] = Number.NaN;
    return;
  }
  const [v, st] =
    i === 0
      ? cvdStep(Number.NaN, Number.NaN, items[0]!, x, mode)
      : cvdStep(c.cvd[i - 1]!, c.from[i - 1]!, items[i]!, x, mode);
  c.cvd[i] = v;
  c.from[i] = st;
}

/**
 * Live: Werte ab Index `first` bis zum Ende aus dem jeweils vorigen fortschreiben (laufende bzw. neue
 * Kerze, O(geänderte Bars)). Die Arrays wachsen nur, wenn neue Kerzen dazukommen (mit Reserve).
 */
export function extendCvd(
  c: CvdColumns,
  items: readonly BarItem[],
  first: number,
  x: CvdInput,
  mode: CvdMode,
): CvdColumns {
  let out = c;
  if (items.length > c.cvd.length) {
    const cap = Math.max(items.length, Math.ceil(c.cvd.length * 1.25) + 16);
    const cvd = new Float64Array(cap);
    const from = new Float64Array(cap);
    cvd.set(c.cvd);
    from.set(c.from);
    out = { cvd, from };
  }
  for (let i = Math.max(0, first); i < items.length; i++) writeCvdAt(out, items, i, x, mode);
  return out;
}

/**
 * Effektiver Modus: Ist eine Kerze mindestens eine Sitzung lang (1d, 1w), ist „je Tag" nicht sinnvoll
 * (jede Kerze wäre ihr eigener Tag) – dann „fortlaufend" mit Hinweis; die Einstellung bleibt.
 */
export function effectiveCvdMode(
  mode: CvdMode,
  tfSec: number,
  tf: string,
): { mode: CvdMode; note: string } {
  if (mode === 'day' && tfSec >= SESSION_SEC)
    return { mode: 'run', note: `„je Tag" nicht sinnvoll bei ${tf} – fortlaufend` };
  return { mode, note: '' };
}

/** Anker „ab linkem Bildrand" (Modus fortlaufend): Abschnitt, Versatz (Basiswährung), Ankerkerze. */
export interface CvdAnchor {
  from: number;
  base: number;
  t: number;
}

/**
 * Anker für die erste sichtbare Kerze `idx`: Versatz = Summe vor ihr im selben Abschnitt. Angezeigt
 * wird v − Versatz – die Linie beginnt am linken Bildrand bei 0 (die Ankerkerze zeigt ihr eigenes
 * Delta). Hängt nur von den Kerzen ab dem Anker ab, nicht davon, wie weit zurück geladen ist.
 */
export function cvdAnchorAt(
  c: CvdColumns,
  items: readonly BarItem[],
  idx: number,
  scale: number,
): CvdAnchor | null {
  const it = items[idx];
  const v = c.cvd[idx];
  if (!it || v === undefined || !Number.isFinite(v)) return null;
  return { from: c.from[idx]!, base: (v - (it.b - it.s)) / scale, t: it.t };
}

/** Angezeigter Wert eines Punkts (Basiswährung): im Abschnitt des Ankers um dessen Versatz verschoben. */
export function cvdShown(v: number, from: number, a: CvdAnchor | null): number {
  return a && from === a.from ? v - a.base : v;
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

/** Tooltip über der CVD-Fläche: CVD (mit Bezug) und Delta der Kerze, Einheit benannt. */
export function cvdHoverText(o: {
  item: BarItem;
  /** angezeigter Wert in Lots (fortlaufend: bereits um den Anker verschoben) */
  cvdLots: number;
  from: number;
  mode: CvdMode;
  aligned: boolean;
  qtyDecimals: number;
  base: string;
  /** fortlaufend: Ankerkerze (s), wenn der Punkt im Abschnitt des Ankers liegt; sonst null */
  anchorT?: number | null;
  /** Hinweis zum effektiven Modus (z. B. 1d) */
  note?: string;
}): string {
  const d = `Δ Kerze ${fmtQty(o.item.b - o.item.s, o.qtyDecimals, true)} ${o.base}`;
  const live = o.item.live ? ' · vorläufig (live)' : '';
  const note = o.note ? ` · ${o.note}` : '';
  if (o.mode === 'day' && !o.aligned) return `${CVD_UNALIGNED} · ${d}${live}`;
  if (!Number.isFinite(o.cvdLots)) return `${CVD_UNKNOWN_NOTE} · ${d}${live}`;
  const v = `${fmtQty(Math.round(o.cvdLots), o.qtyDecimals, true)} ${o.base}`;
  let what: string;
  if (o.mode === 'day') what = `CVD Tag ${v} (seit ${fmtShownZ(o.from * 1000)})`;
  else if (o.anchorT !== undefined && o.anchorT !== null)
    what = `CVD ab linkem Bildrand ${v} (ab Kerze ${fmtShownZ(o.anchorT * 1000)})`;
  else what = `CVD neu ab Datenlücke ${v} (seit ${fmtShownZ(o.from * 1000)})`;
  return `${what} · ${d}${live}${note}`;
}

/** Legende oben links in der Fläche: Modus und Bezug. */
export function cvdLegend(o: { mode: CvdMode; aligned: boolean; note: string }): string {
  if (o.mode === 'day') return o.aligned ? 'CVD je Tag (ab Sitzungsbeginn)' : CVD_UNALIGNED;
  return `CVD ab linkem Bildrand${o.note ? ` · ${o.note}` : ''}`;
}

/** Linienfarbe und Nulllinie. */
export const CVD_LINE_COLOR = '#58a6ff';
export const CVD_ZERO_COLOR = 'rgba(139, 148, 158, 0.55)';
export const CVD_LEGEND_COLOR = 'rgba(201, 209, 217, 0.75)';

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
  /** Anker (fortlaufend) bzw. null (je Tag) – je Frame vom Controller, gleich wie für die Skala */
  anchor: () => CvdAnchor | null = () => null;
  legend = '';

  draw(target: Target, priceToY: PriceToCoordinateConverter): void {
    target.useBitmapCoordinateSpace((scope) => {
      const d = this.data;
      const ctx = scope.context;
      const hpr = scope.horizontalPixelRatio;
      const vpr = scope.verticalPixelRatio;
      if (this.legend) {
        // rechts neben dem Platz des Bibliothekslogos (oben links, falls die Fläche unten liegt)
        ctx.fillStyle = CVD_LEGEND_COLOR;
        ctx.font = `${Math.round(11 * vpr)}px system-ui, sans-serif`;
        ctx.textBaseline = 'top';
        ctx.fillText(this.legend, Math.round(52 * hpr), Math.round(4 * vpr));
      }
      if (!d || !d.visibleRange || d.bars.length === 0) return;
      const a = this.anchor();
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
      // Sichtbarer Bereich plus je ein Nachbar davor/danach, damit die Linie bis an die Bildränder
      // reicht. x der Nachbarn selbst gerechnet (± Bar-Abstand): die Bibliothek rechnet x nur für den
      // sichtbaren Bereich neu, Bars außerhalb tragen veraltete Werte.
      const v0 = Math.max(0, d.visibleRange.from);
      const v1 = Math.min(d.bars.length, d.visibleRange.to);
      if (v1 <= v0) return;
      const from = Math.max(0, v0 - 1);
      const to = Math.min(d.bars.length, v1 + 1);
      const xOf = (i: number) =>
        i < v0
          ? d.bars[v0]!.x - (v0 - i) * d.barSpacing
          : i >= v1
            ? d.bars[v1 - 1]!.x + (i - v1 + 1) * d.barSpacing
            : d.bars[i]!.x;
      ctx.strokeStyle = CVD_LINE_COLOR;
      ctx.fillStyle = CVD_LINE_COLOR;
      const lw = Math.max(1, Math.round(1.5 * hpr));
      ctx.lineWidth = lw;
      ctx.lineJoin = 'round';
      ctx.beginPath();
      let open = false;
      // Abschnitt mit nur einem Punkt (z. B. einzelner bekannter Wert zwischen Lücken): als Punkt zeichnen
      let single: [number, number] | null = null;
      const dot = () => {
        if (single) ctx.rect(single[0] - lw, single[1] - lw, 2 * lw, 2 * lw);
        single = null;
      };
      for (let i = from; i < to; i++) {
        const p = d.bars[i]!.originalData;
        if (p.v === undefined || !Number.isFinite(p.v)) {
          dot();
          open = false;
          continue;
        }
        const ym = priceToY(cvdShown(p.v, p.from, a));
        if (ym === null) {
          dot();
          open = false;
          continue;
        }
        const x = xOf(i) * hpr;
        const y = ym * vpr;
        // neuer Abschnitt (Tagesreset, nach Lücke): kein Verbindungsstrich
        if (!open || p.brk) {
          dot();
          ctx.moveTo(x, y);
          single = [x, y];
        } else {
          ctx.lineTo(x, y);
          single = null;
        }
        open = true;
      }
      dot();
      ctx.stroke();
    });
  }
}

/** Custom Series der CVD-Linie (eigene Abschnitte statt Verbindung über Tagesgrenzen und Lücken). */
export class CvdSeriesView implements ICustomSeriesPaneView<Time, CvdPoint, CustomSeriesOptions> {
  private readonly r = new CvdRenderer();
  /** Anker „ab linkem Bildrand" (fortlaufend) – vom Controller, je Frame gelesen */
  set anchor(f: () => CvdAnchor | null) {
    this.r.anchor = f;
  }
  /** Legende oben links (Modus, Bezug, Hinweise) */
  set legend(s: string) {
    this.r.legend = s;
  }
  renderer(): ICustomSeriesPaneRenderer {
    return this.r;
  }
  update(data: PaneRendererCustomData<Time, CvdPoint>): void {
    this.r.data = data;
  }
  /**
   * Skala „je Tag" über die sichtbaren Werte (nicht zwingend mit 0: sonst würde die Linie fern von 0
   * flach gedrückt). „Fortlaufend" setzt der Controller per autoscaleInfoProvider auf die angezeigten
   * (verankerten) Werte.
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
