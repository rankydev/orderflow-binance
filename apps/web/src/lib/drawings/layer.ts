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
}

/** Pixel einer Zeichnung im aktuellen Frame (null = Achse noch leer). */
export function shapeOf(d: Drawing, h: DrawHost): ScreenShape | null {
  const pts: Pt[] = [];
  const { w, h: hh } = h.size();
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
  return { id: d.id, kind: d.kind, pts, locked: !!d.locked };
}

/** Farbe #rrggbb mit Deckkraft a als rgba(). */
export function withAlpha(hex: string, a: number): string {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

export const RECT_FILL_ALPHA = 0.14;
const HANDLE_PX = 7;

export class DrawingLayer implements IPanePrimitive<Time> {
  private requestUpdate: (() => void) | null = null;
  private readonly views: IPanePrimitivePaneView[];
  /** Zähler und Zeichenzeiten (ms) der letzten 512 Frames als Ring (Messung) */
  readonly counters = { draws: 0, drawn: 0, skipped: 0 };
  readonly drawMs = new Float64Array(512);
  /**
   * Nach jedem Frame: Pixel der ausgewählten Zeichnung (oder null) und Größe der Fläche – für die
   * Eigenschaften-Leiste, die so ohne eigene Schleife mit Pannen/Zoomen/Live-Updates mitwandert.
   */
  onDrawn: ((sel: ScreenShape | null, W: number, H: number) => void) | null = null;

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
    const host = !v.visible && !v.draft ? null : this.source.frame();
    if (!host) {
      this.counters.drawn = 0;
      this.counters.skipped = 0;
      this.onDrawn?.(null, scope.mediaSize.width, scope.mediaSize.height);
      return;
    }
    const ctx = scope.context;
    const hpr = scope.horizontalPixelRatio;
    const vpr = scope.verticalPixelRatio;
    const W = scope.mediaSize.width;
    const H = scope.mediaSize.height;
    let drawn = 0;
    let skipped = 0;
    let sel: { s: ScreenShape; d: Drawing } | null = null;
    const one = (d: Drawing) => {
      const s = shapeOf(d, host);
      if (!s || !shapeVisible(s, W, H)) {
        skipped++;
        return;
      }
      this.paint(ctx, d, s, hpr, vpr, W, H, d.id === v.hover);
      drawn++;
      if (d.id === v.selected) sel = { s, d };
    };
    ctx.save();
    if (v.visible) {
      for (const d of v.items) {
        if (v.override && d.id === v.override.id) continue;
        one(d);
      }
      if (v.override) one(v.override);
    }
    if (v.draft) one(v.draft);
    const chosen = sel as { s: ScreenShape; d: Drawing } | null;
    if (chosen) this.paintHandles(ctx, chosen.s, chosen.d, hpr, vpr);
    ctx.restore();
    this.onDrawn?.(chosen && !v.draft ? chosen.s : null, W, H);
    this.counters.drawn = drawn;
    this.counters.skipped = skipped;
    this.drawMs[this.counters.draws % this.drawMs.length] = performance.now() - t0;
    this.counters.draws++;
  }

  private paint(
    ctx: CanvasRenderingContext2D,
    d: Drawing,
    s: ScreenShape,
    hpr: number,
    vpr: number,
    W: number,
    H: number,
    hover: boolean,
  ): void {
    const st = d.style;
    const lw = Math.max(1, Math.round((st.width + (hover ? 1 : 0)) * hpr));
    ctx.lineWidth = lw;
    ctx.strokeStyle = st.color;
    ctx.setLineDash(st.dash ? [6 * hpr, 4 * hpr] : []);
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
        ctx.moveTo(X(a.x), 0);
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
    }
    ctx.stroke();
    if (st.label) {
      ctx.setLineDash([]);
      ctx.font = `${Math.round(11 * vpr)}px system-ui, sans-serif`;
      ctx.fillStyle = st.color;
      ctx.textBaseline = 'bottom';
      let lx: number;
      let ly: number;
      if (d.kind === 'hline') {
        lx = 8;
        ly = a.y - 3;
      } else if (d.kind === 'vline') {
        lx = a.x + 4;
        ly = 16;
      } else if (d.kind === 'rect') {
        lx = Math.min(a.x, b!.x) + 4;
        ly = Math.min(a.y, b!.y) - 3;
      } else {
        lx = a.x + 4;
        ly = a.y - 4;
      }
      ctx.fillText(st.label, lx * hpr, ly * vpr);
    }
  }

  private paintHandles(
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
      const sel = d.id === v.selected || d === v.draft;
      if (d.kind === 'hline') addP(d.pts[0]!.p, d.style.color);
      else if (d.kind === 'vline') addT(d.pts[0]!.t, d.style.color);
      else if (sel)
        for (const p of d.pts) {
          addP(p.p, d.style.color);
          addT(p.t, d.style.color);
        }
    };
    if (v.visible) {
      for (const d of v.items) if (!v.override || d.id !== v.override.id) each(d);
      if (v.override) each(v.override);
    }
    if (v.draft) each(v.draft);
  }
  priceAxisViews(): readonly ISeriesPrimitiveAxisView[] {
    return this.prices;
  }
  timeAxisViews(): readonly ISeriesPrimitiveAxisView[] {
    return this.times;
  }
}
