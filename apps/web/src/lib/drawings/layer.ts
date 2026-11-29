// Zeichnungs-Schicht (Etappe 3): drittes Pane-Primitive neben Profil (unten) und Big Trades – zOrder
// 'top', gezeichnet im Zeichenzyklus der Bibliothek im Bitmap-Koordinatenraum (DPR wie die anderen
// Schichten). Je Frame werden nur sichtbare Zeichnungen gerechnet und gezeichnet (Auslassen im
// Pixelraum nach Abbildung; Abbildung O(log Bars) je Punkt). Etiketten an den Achsen liefert
// DrawingAxisLabels als Serien-Primitive (an Kerzen- und Footprint-Serie; aktiv ist die sichtbare).
import type {
  IPanePrimitive,
  IPanePrimitivePaneView,
  IPrimitivePaneRenderer,
  ISeriesPrimitive,
  ISeriesPrimitiveAxisView,
  PaneAttachedParameter,
  Time,
} from 'lightweight-charts';
import { handlesOf, rayEnd, shapeVisible, type Pt, type ScreenShape } from './geometry.ts';
import type { DrawHost, DrawHostSource } from './host.ts';
import type { Drawing } from './model.ts';

type Target = Parameters<IPrimitivePaneRenderer['draw']>[0];
type Scope = Parameters<Parameters<Target['useBitmapCoordinateSpace']>[0]>[0];

/** Was die Schicht zeichnet: gespeicherte Zeichnungen plus der Zustand der Bedienung. */
export interface LayerView {
  items: readonly Drawing[];
  /** laufende Änderung (Ziehen) ersetzt den gespeicherten Stand dieser id */
  override: Drawing | null;
  /** Zeichnung im Entstehen */
  draft: Drawing | null;
  selected: string | null;
  hover: string | null;
  visible: boolean;
  /** flüchtige Messung (nicht gespeichert; Esc, Klick ins Leere oder neues Messen entfernt sie) */
  measure?: Drawing | null;
  /** Etikett einer angehefteten Messung (Werte je Ansicht neu berechnet) */
  label?: (d: Drawing) => string;
}

/** Pixel einer Zeichnung im aktuellen Frame (null = Achse noch leer). */
export function shapeOf(d: Drawing, h: DrawHost): ScreenShape | null {
  const pts: Pt[] = [];
  const { w, h: hh } = h.size();
  // TPO: Rechteck als Preisband über die ganzen Spalten der überstrichenen Tage
  if (d.kind === 'rect' && h.bandOf) {
    const [a, b] = d.pts as [DrawPointT, DrawPointT];
    const band = h.bandOf(Math.min(a.t, b.t), Math.max(a.t, b.t));
    const ya = h.yOfPrice(a.p);
    const yb = h.yOfPrice(b.p);
    if (!band || ya === null || yb === null) return null;
    return {
      id: d.id,
      kind: d.kind,
      pts: [
        { x: band[0], y: ya },
        { x: band[1], y: yb },
      ],
      locked: !!d.locked,
    };
  }
  for (const p of d.pts) {
    let x: number | null;
    let y: number | null;
    if (d.kind === 'hline') {
      x = p.t !== undefined ? h.xOfTime(p.t) : w / 2;
      y = h.yOfPrice(p.p!);
      // Griff immer im Bild (der Ankerzeitpunkt kann weit außerhalb liegen)
      if (x !== null) x = Math.max(12, Math.min(w - 12, x));
    } else if (d.kind === 'vline') {
      x = h.xOfTime(p.t!);
      y = p.p !== undefined ? h.yOfPrice(p.p) : hh / 2;
      if (y !== null) y = Math.max(12, Math.min(hh - 12, y));
    } else {
      x = h.xOfTime(p.t!);
      y = h.yOfPrice(p.p!);
    }
    if (x === null || y === null || !Number.isFinite(x) || !Number.isFinite(y)) return null;
    pts.push({ x, y });
  }
  // Messung mit fester Spanne: zeitlich als ganze Bars [Beginn Bar A, Ende Bar B) – Band, Kasten,
  // Griffe und Zeitetiketten zeigen dieselben Zeiten wie die Karte
  if (d.kind === 'measure' && d.span && d.mode !== 'price') {
    const [pa, pb] = d.pts as [DrawPointT, DrawPointT];
    const ex = (t: number) => (h.edgeX ? h.edgeX(t) : h.xOfTime(t));
    const xf = ex(d.span.from);
    const xt = ex(d.span.to);
    if (xf === null || xt === null || !Number.isFinite(xf) || !Number.isFinite(xt)) return null;
    const aFirst = pa.t <= pb.t;
    pts[0]!.x = aFirst ? xf : xt;
    pts[1]!.x = aFirst ? xt : xf;
  }
  const s: ScreenShape = { id: d.id, kind: d.kind, pts, locked: !!d.locked };
  if (d.kind === 'measure' && (d.mode === 'time' || d.mode === 'price')) {
    const [a, b] = pts as [Pt, Pt];
    const top = h.top ?? 0;
    s.band =
      d.mode === 'time'
        ? { x0: Math.min(a.x, b.x), x1: Math.max(a.x, b.x), y0: top, y1: hh }
        : { x0: 0, x1: w, y0: Math.min(a.y, b.y), y1: Math.max(a.y, b.y) };
  }
  return s;
}

type DrawPointT = { t: number; p: number };

/** Farbe #rrggbb mit Deckkraft a als rgba(). */
export function withAlpha(hex: string, a: number): string {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

export const RECT_FILL_ALPHA = 0.14;
export const MEASURE_FILL_ALPHA = 0.12;
export const MEASURE_UP = '#26a69a';
export const MEASURE_DOWN = '#ef5350';
const HANDLE_PX = 7;

/** Zeichnungen, die im TPO nur angenähert liegen (Zeitlage): gestrichelt, nie in der Zeit verschieben */
export function approxKind(d: Drawing): boolean {
  return d.kind === 'vline' || d.kind === 'trend' || d.kind === 'ray' || d.kind === 'measure';
}

/** Farbe einer Messung: steigend grün, fallend rot, reine Zeitmessung in ihrer Stilfarbe. */
export function measureColor(d: Drawing): string {
  const [a, b] = d.pts;
  if (d.mode === 'time' || !a || !b || a.p === undefined || b.p === undefined) return d.style.color;
  return b.p > a.p ? MEASURE_UP : b.p < a.p ? MEASURE_DOWN : d.style.color;
}

/** Ergebnis eines gezeichneten Frames: Lage der ausgewählten Zeichnung und der Messung. */
export interface PaintResult {
  sel: ScreenShape | null;
  /** Messung, deren Karte zu zeigen ist (Entwurf, flüchtig oder ausgewählt angeheftet) */
  measure: { s: ScreenShape; d: Drawing } | null;
  drawn: number;
  skipped: number;
}

/**
 * Alle Zeichnungen eines Frames in den Kontext (Bitmap-Pixel, Verhältnis hpr/vpr) zeichnen – gemeinsam
 * für die Chart-Schicht und die TPO-Ansicht. W × H = Zeichenfläche in CSS-px.
 */
export function paintLayer(
  ctx: CanvasRenderingContext2D,
  v: LayerView,
  host: DrawHost,
  hpr: number,
  vpr: number,
  W: number,
  H: number,
): PaintResult {
  let drawn = 0;
  let skipped = 0;
  let sel: { s: ScreenShape; d: Drawing } | null = null;
  let meas: { s: ScreenShape; d: Drawing } | null = null;
  const one = (d: Drawing, label: string) => {
    const s = shapeOf(d, host);
    if (!s || !shapeVisible(s, W, H)) {
      skipped++;
      return null;
    }
    paintDrawing(ctx, d, s, hpr, vpr, W, H, d.id === v.hover, !!host.approx, label, host.top ?? 0);
    drawn++;
    if (d.id === v.selected) sel = { s, d };
    return s;
  };
  ctx.save();
  if (v.visible) {
    for (const d of v.items) {
      if (v.override && d.id === v.override.id) continue;
      one(d, d.kind === 'measure' && v.label ? v.label(d) : '');
    }
    if (v.override) one(v.override, '');
  }
  if (v.measure) {
    const s = one(v.measure, '');
    if (s) meas = { s, d: v.measure };
  }
  if (v.draft) {
    const s = one(v.draft, '');
    if (s && v.draft.kind === 'measure') meas = { s, d: v.draft };
  }
  const chosen = sel as { s: ScreenShape; d: Drawing } | null;
  if (chosen) {
    paintHandles(ctx, chosen.s, chosen.d, hpr, vpr);
    if (!meas && chosen.d.kind === 'measure') meas = chosen;
  }
  ctx.restore();
  return { sel: chosen && !v.draft ? chosen.s : null, measure: meas, drawn, skipped };
}

/** Pfeil von a nach b (Bitmap-Pixel) mit Spitze am Ende. */
function arrow(
  ctx: CanvasRenderingContext2D,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  k: number,
): void {
  const len = Math.hypot(bx - ax, by - ay);
  ctx.moveTo(ax, ay);
  ctx.lineTo(bx, by);
  if (len < 2 * k) return;
  const ux = (bx - ax) / len;
  const uy = (by - ay) / len;
  ctx.moveTo(bx - ux * k - uy * k * 0.6, by - uy * k + ux * k * 0.6);
  ctx.lineTo(bx, by);
  ctx.lineTo(bx - ux * k + uy * k * 0.6, by - uy * k - ux * k * 0.6);
}

/** Eine Zeichnung (Pixel s) zeichnen; approx = Zeitlage angenähert (TPO): gestrichelt. */
export function paintDrawing(
  ctx: CanvasRenderingContext2D,
  d: Drawing,
  s: ScreenShape,
  hpr: number,
  vpr: number,
  W: number,
  H: number,
  hover: boolean,
  approx = false,
  label = '',
  top = 0,
): void {
  const st = d.style;
  const lw = Math.max(1, Math.round((st.width + (hover ? 1 : 0)) * hpr));
  ctx.lineWidth = lw;
  const color = d.kind === 'measure' ? measureColor(d) : st.color;
  ctx.strokeStyle = color;
  const dashed = st.dash || (approx && approxKind(d));
  ctx.setLineDash(dashed ? [6 * hpr, 4 * hpr] : []);
  // 1-px-Linien auf Pixelmitte (scharf)
  const off = lw % 2 === 1 ? 0.5 : 0;
  const X = (x: number) => Math.round(x * hpr) + off;
  const Y = (y: number) => Math.round(y * vpr) + off;
  const [a, b] = s.pts as [Pt, Pt | undefined];
  ctx.beginPath();
  switch (d.kind) {
    case 'hline':
      ctx.moveTo(0, Y(a.y));
      ctx.lineTo(W * hpr, Y(a.y));
      break;
    case 'vline':
      ctx.moveTo(X(a.x), top * vpr);
      ctx.lineTo(X(a.x), H * vpr);
      break;
    case 'trend':
      ctx.moveTo(a.x * hpr, a.y * vpr);
      ctx.lineTo(b!.x * hpr, b!.y * vpr);
      break;
    case 'ray': {
      const e = rayEnd(a, b!, W, H);
      ctx.moveTo(a.x * hpr, a.y * vpr);
      ctx.lineTo(e.x * hpr, e.y * vpr);
      break;
    }
    case 'rect': {
      const x0 = X(Math.min(a.x, b!.x));
      const y0 = Y(Math.min(a.y, b!.y));
      const x1 = X(Math.max(a.x, b!.x));
      const y1 = Y(Math.max(a.y, b!.y));
      if (st.fill) {
        ctx.fillStyle = withAlpha(st.color, RECT_FILL_ALPHA);
        ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
      }
      ctx.rect(x0, y0, x1 - x0, y1 - y0);
      break;
    }
    case 'measure':
      paintMeasure(ctx, d, a, b!, color, hpr, vpr, W, H, top, approx);
      break;
  }
  ctx.stroke();
  const text = label || st.label;
  if (text) {
    ctx.setLineDash([]);
    ctx.font = `${Math.round(11 * vpr)}px system-ui, sans-serif`;
    ctx.fillStyle = color;
    ctx.textBaseline = 'bottom';
    let lx: number;
    let ly: number;
    if (d.kind === 'hline') {
      lx = 8;
      ly = a.y - 3;
    } else if (d.kind === 'vline') {
      lx = a.x + 4;
      ly = top + 16;
    } else if (d.kind === 'rect' || d.kind === 'measure') {
      lx = Math.min(a.x, b!.x) + 4;
      ly = Math.min(a.y, b!.y) - 3;
      if (d.kind === 'measure' && ly < top + 14) ly = Math.max(a.y, b!.y) + 15;
    } else {
      lx = a.x + 4;
      ly = a.y - 4;
    }
    if (d.kind === 'measure') {
      // Wertetikett lesbar auf jedem Grund: halbtransparenter Hintergrund
      const tw = ctx.measureText(text).width;
      ctx.fillStyle = 'rgba(15, 18, 23, 0.82)';
      ctx.fillRect(lx * hpr - 3 * hpr, (ly - 13) * vpr, tw + 6 * hpr, 15 * vpr);
      ctx.fillStyle = color;
    }
    ctx.fillText(text, lx * hpr, ly * vpr);
  }
}

/**
 * Messung: Zeit = senkrechtes Band über die ganze Höhe zwischen A und B mit waagrechtem Pfeil; Preis =
 * waagrechtes Band über die ganze Breite mit senkrechtem Pfeil; beides = Kasten A–B mit beiden Pfeilen.
 * Füllung halbtransparent in der Richtungsfarbe. Im TPO (approx) ist die Zeitlage angenähert: die
 * Preis-Messung zeichnet dort nur das Preisband (exakt) und den Pfeil.
 */
function paintMeasure(
  ctx: CanvasRenderingContext2D,
  d: Drawing,
  a: Pt,
  b: Pt,
  color: string,
  hpr: number,
  vpr: number,
  W: number,
  H: number,
  top: number,
  approx: boolean,
): void {
  const mode = d.mode ?? 'both';
  const x0 = Math.round(Math.min(a.x, b.x) * hpr);
  const x1 = Math.round(Math.max(a.x, b.x) * hpr);
  const y0 = Math.round(Math.min(a.y, b.y) * vpr);
  const y1 = Math.round(Math.max(a.y, b.y) * vpr);
  const k = 7 * hpr;
  ctx.fillStyle = withAlpha(color, MEASURE_FILL_ALPHA);
  if (mode === 'time') {
    ctx.fillRect(x0, top * vpr, Math.max(1, x1 - x0), (H - top) * vpr);
    const y = Math.round(a.y * vpr);
    arrow(ctx, a.x * hpr, y, b.x * hpr, y, k);
    ctx.moveTo(x0 + 0.5, y - 6 * vpr);
    ctx.lineTo(x0 + 0.5, y + 6 * vpr);
    ctx.moveTo(x1 + 0.5, y - 6 * vpr);
    ctx.lineTo(x1 + 0.5, y + 6 * vpr);
    return;
  }
  if (mode === 'price') {
    ctx.fillRect(0, y0, W * hpr, Math.max(1, y1 - y0));
    const x = Math.round(a.x * hpr);
    // Preisgrenzen exakt (durchgezogen, auch im TPO), Pfeil an der (angenäherten) Zeitlage
    ctx.save();
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.moveTo(0, y0 + 0.5);
    ctx.lineTo(W * hpr, y0 + 0.5);
    ctx.moveTo(0, y1 + 0.5);
    ctx.lineTo(W * hpr, y1 + 0.5);
    ctx.globalAlpha = 0.55;
    ctx.stroke();
    ctx.restore();
    ctx.beginPath();
    arrow(ctx, x, a.y * vpr, x, b.y * vpr, k);
    return;
  }
  ctx.fillRect(x0, y0, Math.max(1, x1 - x0), Math.max(1, y1 - y0));
  const my = Math.round(((a.y + b.y) / 2) * vpr);
  const mx = Math.round(((a.x + b.x) / 2) * hpr);
  arrow(ctx, a.x * hpr, my, b.x * hpr, my, k);
  arrow(ctx, mx, a.y * vpr, mx, b.y * vpr, k);
  if (!approx) {
    ctx.moveTo(x0, y0 + 0.5);
    ctx.lineTo(x1, y0 + 0.5);
    ctx.moveTo(x0, y1 + 0.5);
    ctx.lineTo(x1, y1 + 0.5);
  }
}

/** Griffe der ausgewählten Zeichnung. */
export function paintHandles(
  ctx: CanvasRenderingContext2D,
  s: ScreenShape,
  d: Drawing,
  hpr: number,
  vpr: number,
): void {
  ctx.setLineDash([]);
  const r = HANDLE_PX / 2;
  ctx.lineWidth = Math.max(1, Math.round(hpr));
  for (const p of handlesOf(s)) {
    const x = Math.round((p.x - r) * hpr);
    const y = Math.round((p.y - r) * vpr);
    const w = Math.round(HANDLE_PX * hpr);
    ctx.fillStyle = d.locked ? '#30363d' : '#0f1217';
    ctx.fillRect(x, y, w, w);
    ctx.strokeStyle = d.locked ? '#8b949e' : d.style.color;
    ctx.strokeRect(x + 0.5, y + 0.5, w - 1, w - 1);
  }
}

export class DrawingLayer implements IPanePrimitive<Time> {
  private requestUpdate: (() => void) | null = null;
  private readonly views: IPanePrimitivePaneView[];
  /** Zähler und Zeichenzeiten (ms) der letzten 512 Frames als Ring (Messung) */
  readonly counters = { draws: 0, drawn: 0, skipped: 0 };
  readonly drawMs = new Float64Array(512);
  /**
   * Nach jedem Frame: Pixel der ausgewählten Zeichnung (oder null), Größe der Fläche und die Messung,
   * deren Karte zu zeigen ist – für Eigenschaften-Leiste und Messkarte, die so ohne eigene Schleife mit
   * Pannen/Zoomen/Live-Updates mitwandern.
   */
  onDrawn:
    | ((
        sel: ScreenShape | null,
        W: number,
        H: number,
        measure: { s: ScreenShape; d: Drawing } | null,
      ) => void)
    | null = null;

  private readonly source: DrawHostSource;
  private readonly view: () => LayerView;

  constructor(source: DrawHostSource, view: () => LayerView) {
    this.source = source;
    this.view = view;
    const renderer: IPrimitivePaneRenderer = {
      draw: (target: Target) => target.useBitmapCoordinateSpace((s) => this.draw(s)),
    };
    this.views = [{ zOrder: () => 'top', renderer: () => renderer }];
  }

  attached(p: PaneAttachedParameter<Time>): void {
    this.requestUpdate = p.requestUpdate;
  }
  detached(): void {
    this.requestUpdate = null;
  }
  paneViews(): readonly IPanePrimitivePaneView[] {
    return this.views;
  }
  redraw(): void {
    this.requestUpdate?.();
  }

  private draw(scope: Scope): void {
    const t0 = performance.now();
    const v = this.view();
    const host = !v.visible && !v.draft && !v.measure ? null : this.source.frame();
    if (!host) {
      this.counters.drawn = 0;
      this.counters.skipped = 0;
      this.onDrawn?.(null, scope.mediaSize.width, scope.mediaSize.height, null);
      return;
    }
    const W = scope.mediaSize.width;
    const H = scope.mediaSize.height;
    const r = paintLayer(
      scope.context,
      v,
      host,
      scope.horizontalPixelRatio,
      scope.verticalPixelRatio,
      W,
      H,
    );
    this.onDrawn?.(r.sel, W, H, r.measure);
    this.counters.drawn = r.drawn;
    this.counters.skipped = r.skipped;
    this.drawMs[this.counters.draws % this.drawMs.length] = performance.now() - t0;
    this.counters.draws++;
  }
}

/** Etikett an einer Achse (Preis bzw. Zeit) im Format der Bibliothek. */
class AxisLabel implements ISeriesPrimitiveAxisView {
  private readonly c: number;
  private readonly t: string;
  private readonly bg: string;
  constructor(c: number, t: string, bg: string) {
    this.c = c;
    this.t = t;
    this.bg = bg;
  }
  coordinate(): number {
    return this.c;
  }
  text(): string {
    return this.t;
  }
  textColor(): string {
    return '#0f1217';
  }
  backColor(): string {
    return this.bg;
  }
}

/**
 * Achsenetiketten: Preis jeder horizontalen Linie, Zeit jeder vertikalen Linie, dazu Preise/Zeiten der
 * Punkte der ausgewählten Zeichnung. Als Serien-Primitive an beiden Serien; nur die gerade sichtbare
 * Serie (active) liefert Etiketten.
 */
export class DrawingAxisLabels implements ISeriesPrimitive<Time> {
  private prices: AxisLabel[] = [];
  private times: AxisLabel[] = [];

  private readonly source: DrawHostSource;
  private readonly view: () => LayerView;
  private readonly active: () => boolean;

  constructor(source: DrawHostSource, view: () => LayerView, active: () => boolean) {
    this.source = source;
    this.view = view;
    this.active = active;
  }

  updateAllViews(): void {
    this.prices = [];
    this.times = [];
    const v = this.view();
    if (!this.active()) return;
    const h = this.source.frame();
    if (!h || !h.fmtPrice || !h.fmtTime) return;
    const { w, h: H } = h.size();
    const addP = (u: number | undefined, color: string) => {
      if (u === undefined) return;
      const y = h.yOfPrice(u);
      if (y !== null && y >= 0 && y <= H) this.prices.push(new AxisLabel(y, h.fmtPrice!(u), color));
    };
    const addT = (t: number | undefined, color: string) => {
      if (t === undefined) return;
      const x = h.xOfTime(t);
      if (x !== null && x >= 0 && x <= w) this.times.push(new AxisLabel(x, h.fmtTime!(t), color));
    };
    const each = (d: Drawing) => {
      const sel = d.id === v.selected || d === v.draft || d === v.measure;
      if (d.kind === 'hline') addP(d.pts[0]!.p, d.style.color);
      else if (d.kind === 'vline') addT(d.pts[0]!.t, d.style.color);
      else if (sel && d.kind === 'measure') {
        // Messung: Preise der Punkte, Zeiten der festen Spanne (an den Bar-Kanten)
        if (d.mode !== 'time') for (const p of d.pts) addP(p.p, d.style.color);
        else addP(d.pts[0]!.p, d.style.color);
        if (d.span && d.mode !== 'price') {
          const ex = (t: number) => (h.edgeX ? h.edgeX(t) : h.xOfTime(t));
          for (const t of [d.span.from, d.span.to]) {
            const x = ex(t);
            if (x !== null && x >= 0 && x <= w)
              this.times.push(new AxisLabel(x, h.fmtTime!(t), d.style.color));
          }
        }
      } else if (sel)
        for (const p of d.pts) {
          addP(p.p, d.style.color);
          addT(p.t, d.style.color);
        }
    };
    if (v.visible) {
      for (const d of v.items) if (!v.override || d.id !== v.override.id) each(d);
      if (v.override) each(v.override);
    }
    if (v.measure) each(v.measure);
    if (v.draft) each(v.draft);
  }
  priceAxisViews(): readonly ISeriesPrimitiveAxisView[] {
    return this.prices;
  }
  timeAxisViews(): readonly ISeriesPrimitiveAxisView[] {
    return this.times;
  }
}
