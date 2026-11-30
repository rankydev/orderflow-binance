// Tiefenleiste (Etappe B): horizontales Histogramm der ruhenden Liquidität (L2) am rechten Rand der
// Hauptpane, als Pane-Primitive INNERHALB der Chart-Fläche (keine Layout-Änderung, die Chart-Höhe bleibt).
// Zeilen = Zeilenraster des Charts (Footprint-/Profilzeile), aus dem Raster des Servers verdichtet
// (depthView), an der Preisachse ausgerichtet (priceToY je Frame – läuft mit Zoom/Scroll der Preisskala
// mit). Gebote grün, Angebote rot, best bid/ask als Linien; außerhalb des vollständig bekannten Bereichs
// schraffiert „unbekannt" (nie als null). Zeigt immer den AKTUELLEN Stand („jetzt"), auch wenn der Chart
// in der Vergangenheit steht. Leistung: Zeilen werden nur bei neuem Stand bzw. neuem Raster verdichtet;
// je Frame nur y-Abbildung und Rechtecke (gemessen in lastDrawMs).
import { depthView, type DepthView } from '@orderflow/core/browser';
import type {
  IPanePrimitive,
  IPanePrimitivePaneView,
  IPrimitivePaneRenderer,
  PaneAttachedParameter,
  Time,
} from 'lightweight-charts';
import { exactDecimal, groupDecimal } from '../format.ts';
import { BOOK_UI_LABELS, type BookLive, type BookUiState } from '../live.ts';
import type { SymbolInfo } from '../types.ts';
import { barFrac, cumulative, DEPTH_NOTE, visibleRows, type DepthScale } from './model.ts';

type Target = Parameters<IPrimitivePaneRenderer['draw']>[0];
type Scope = Parameters<Parameters<Target['useBitmapCoordinateSpace']>[0]>[0];

export interface DepthHost {
  sym(): SymbolInfo | null;
  priceToY(price: number): number | null;
  coordinateToPrice(y: number): number | null;
  /** Zeilenhöhe des Charts in price_unit (Footprint-Zeile bzw. Profilzeile) */
  rowUnits(): number;
  bookLive(): BookLive | null;
  uiState(): BookUiState;
  /** Chart steht am Live-Rand? (sonst „jetzt, nicht Chartzeit") */
  atLiveEdge(): boolean;
}

const BID = 'rgba(38, 166, 154, 0.78)';
const ASK = 'rgba(239, 83, 80, 0.78)';
const BG = 'rgba(15, 18, 23, 0.62)';
const EDGE = 'rgba(139, 148, 158, 0.35)';
const UNKNOWN = 'rgba(139, 148, 158, 0.22)';
const TEXT = 'rgba(201, 209, 217, 0.9)';

export interface DepthReadout {
  enabled: boolean;
  state: BookUiState;
  label: string;
  /** Zeilenhöhe der Leiste (price_unit) und ob sie gröber als die Chart-Zeile ist */
  rowUnits: number;
  coarser: boolean;
  rows: number;
  /** bekannter Bereich in price_unit oder null */
  lo: number | null;
  hi: number | null;
  bb: number | null;
  ba: number | null;
  /** ms seit dem letzten Tiefenstand (Browser) oder null */
  ageMs: number | null;
  lastDrawMs: number;
  maxDrawMs: number;
}

export class DepthLayer implements IPanePrimitive<Time> {
  enabled = false;
  width = 90;
  scale: DepthScale = 'sqrt';
  private readonly host: DepthHost;
  private requestUpdate: (() => void) | null = null;
  private readonly views: IPanePrimitivePaneView[];
  private view: DepthView | null = null;
  private viewKey = '';
  /** zuletzt gezeichnete Spalte (CSS-px) für den Hover */
  private colX = -1;
  private paneW = 0;
  lastDrawMs = 0;
  maxDrawMs = 0;
  draws = 0;

  constructor(host: DepthHost) {
    this.host = host;
    const r: IPrimitivePaneRenderer = {
      draw: (t: Target) => t.useBitmapCoordinateSpace((s) => this.draw(s)),
    };
    this.views = [{ zOrder: () => 'top', renderer: () => r }];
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

  /** Verdichteter Stand (neu nur bei neuem Stand oder neuer Zeilenhöhe). */
  private current(): DepthView | null {
    const b = this.host.bookLive();
    if (!b || !b.depth.ready) return null;
    const R = Math.max(1, this.host.rowUnits());
    const key = `${b.id}|${b.depthVersion}|${R}|${this.host.sym()?.name}`;
    if (key !== this.viewKey) {
      this.viewKey = key;
      this.view = depthView(b.depth.state, R);
    }
    return this.view;
  }

  readout(): DepthReadout {
    const st = this.host.uiState();
    const v = this.enabled ? this.current() : null;
    const b = this.host.bookLive();
    return {
      enabled: this.enabled,
      state: st,
      label: BOOK_UI_LABELS[st],
      rowUnits: v?.h ?? 0,
      coarser: v?.coarser ?? false,
      rows: v?.rows.length ?? 0,
      lo: v?.lo ?? null,
      hi: v?.hi ?? null,
      bb: v?.bb ?? null,
      ba: v?.ba ?? null,
      ageMs: b && b.depthAt > 0 ? performance.now() - b.depthAt : null,
      lastDrawMs: this.lastDrawMs,
      maxDrawMs: this.maxDrawMs,
    };
  }

  private draw(scope: Scope): void {
    if (!this.enabled) {
      this.colX = -1;
      return;
    }
    const t0 = performance.now();
    const s = this.host.sym();
    const ctx = scope.context;
    const hpr = scope.horizontalPixelRatio;
    const vpr = scope.verticalPixelRatio;
    const Wm = scope.mediaSize.width;
    const Hm = scope.mediaSize.height;
    const w = Math.min(this.width, Math.max(30, Wm / 3));
    const x0 = Wm - w;
    this.colX = x0;
    this.paneW = Wm;
    ctx.save();
    ctx.fillStyle = BG;
    ctx.fillRect(Math.round(x0 * hpr), 0, Math.round(w * hpr), scope.bitmapSize.height);
    ctx.fillStyle = EDGE;
    ctx.fillRect(Math.round(x0 * hpr), 0, Math.max(1, Math.round(hpr)), scope.bitmapSize.height);
    ctx.font = `${Math.round(10 * vpr)}px system-ui, sans-serif`;
    ctx.textBaseline = 'top';
    const st = this.host.uiState();
    const v = s ? this.current() : null;
    const label = this.host.atLiveEdge() ? 'Tiefe jetzt' : 'Tiefe jetzt (nicht Chartzeit)';
    if (!s || st !== 'ok' || !v || v.lo === null || v.hi === null) {
      this.text(ctx, label, x0, 4, hpr, vpr, w);
      // Zustand mittig, auf die Spaltenbreite umbrochen (nie abgeschnitten)
      const words = BOOK_UI_LABELS[st === 'ok' ? 'nosync' : st].split(' ');
      const lines: string[] = [];
      for (const wd of words) {
        const last = lines[lines.length - 1];
        if (last && ctx.measureText(`${last} ${wd}`).width <= (w - 10) * hpr)
          lines[lines.length - 1] = `${last} ${wd}`;
        else lines.push(wd);
      }
      lines.forEach((l, i) => this.text(ctx, l, x0, Hm / 2 - 6 + i * 14, hpr, vpr, w));
      ctx.restore();
      this.finish(t0);
      return;
    }
    const pd = 10 ** s.priceDecimals;
    const y = (u: number) => this.host.priceToY(u / pd);
    // sichtbarer Preisbereich (price_unit) aus den Pane-Rändern
    const pTop = this.host.coordinateToPrice(0);
    const pBot = this.host.coordinateToPrice(Hm);
    if (pTop === null || pBot === null) {
      ctx.restore();
      this.finish(t0);
      return;
    }
    const lo = Math.floor(Math.min(pTop, pBot) * pd);
    const hi = Math.ceil(Math.max(pTop, pBot) * pd);
    // unbekannt: über hi bzw. unter lo des bekannten Bereichs schraffiert
    const yKnownTop = y(v.hi);
    const yKnownBot = y(v.lo);
    // auf die Pane begrenzt: liegt der bekannte Bereich weit außerhalb (Chart in der Vergangenheit
    // bzw. Preisachse verschoben), wären die Koordinaten sonst riesig (gemessen 18 ms je Frame)
    const cl = (y: number) => Math.min(Hm, Math.max(0, y));
    if (yKnownTop !== null && yKnownTop > 0) this.hatch(ctx, x0, 0, w, cl(yKnownTop), hpr, vpr);
    if (yKnownBot !== null && yKnownBot < Hm) {
      const y0 = cl(yKnownBot);
      this.hatch(ctx, x0, y0, w, Hm - y0, hpr, vpr);
    }
    const { rows, max } = visibleRows(v, lo, hi);
    const inner = w - 4;
    const right = Math.round((Wm - 2) * hpr);
    for (const side of ['bid', 'ask'] as const) {
      ctx.fillStyle = side === 'bid' ? BID : ASK;
      ctx.beginPath();
      for (const r of rows) {
        const q = r[side];
        if (q <= 0) continue;
        const ya = y(r.px + v.h);
        const yb = y(r.px);
        if (ya === null || yb === null) continue;
        const top = Math.round(Math.min(ya, yb) * vpr);
        let h = Math.round(Math.abs(yb - ya) * vpr);
        if (h >= 3) h -= 1; // Abstand zwischen den Zeilen
        h = Math.max(1, h);
        const len = Math.max(1, Math.round(barFrac(q, max, this.scale) * inner * hpr));
        ctx.rect(right - len, top, len, h);
      }
      ctx.fill();
    }
    // best bid / best ask
    for (const [p, c] of [
      [v.bb, BID],
      [v.ba, ASK],
    ] as const) {
      if (p === null) continue;
      const yy = y(side(p, c === ASK));
      if (yy === null) continue;
      ctx.fillStyle = c;
      ctx.fillRect(
        Math.round(x0 * hpr),
        Math.round(yy * vpr),
        Math.round(w * hpr),
        Math.max(1, Math.round(vpr)),
      );
    }
    this.text(ctx, label, x0, 4, hpr, vpr, w);
    if (v.coarser)
      this.text(ctx, `Raster ${exactDecimal(v.h, s.priceDecimals)}`, x0, 17, hpr, vpr, w);
    ctx.restore();
    this.finish(t0);

    // best ask liegt an der Untergrenze seiner Stufe; best bid an der Obergrenze seiner Stufe
    function side(p: number, ask: boolean): number {
      return ask ? p : p + Math.max(1, s!.tickUnits);
    }
  }

  private finish(t0: number): void {
    this.lastDrawMs = performance.now() - t0;
    this.maxDrawMs = Math.max(this.maxDrawMs, this.lastDrawMs);
    this.draws++;
  }

  private text(
    ctx: CanvasRenderingContext2D,
    t: string,
    x0: number,
    y: number,
    hpr: number,
    vpr: number,
    w: number,
  ): void {
    const tw = ctx.measureText(t).width;
    const room = w * hpr - 8 * hpr;
    let s = t;
    if (tw > room) {
      // kürzen statt überlaufen
      while (s.length > 3 && ctx.measureText(`${s}…`).width > room) s = s.slice(0, -1);
      s = `${s}…`;
    }
    ctx.fillStyle = 'rgba(15, 18, 23, 0.8)';
    ctx.fillRect(
      Math.round((x0 + 3) * hpr),
      Math.round(y * vpr) - 1,
      ctx.measureText(s).width + 4 * hpr,
      Math.round(12 * vpr),
    );
    ctx.fillStyle = TEXT;
    ctx.fillText(s, Math.round((x0 + 5) * hpr), Math.round(y * vpr));
  }

  private hatch(
    ctx: CanvasRenderingContext2D,
    x0: number,
    y0: number,
    w: number,
    h: number,
    hpr: number,
    vpr: number,
  ): void {
    if (h <= 0) return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(Math.round(x0 * hpr), Math.round(y0 * vpr), Math.round(w * hpr), Math.round(h * vpr));
    ctx.clip();
    ctx.strokeStyle = UNKNOWN;
    ctx.lineWidth = Math.max(1, hpr);
    ctx.beginPath();
    const step = 8;
    for (let d = -h; d < w + h; d += step) {
      ctx.moveTo((x0 + d) * hpr, (y0 + h) * vpr);
      ctx.lineTo((x0 + d + h) * hpr, y0 * vpr);
    }
    ctx.stroke();
    ctx.restore();
    if (h > 30) {
      ctx.fillStyle = 'rgba(139, 148, 158, 0.85)';
      ctx.fillText('unbekannt', Math.round((x0 + 5) * hpr), Math.round((y0 + h / 2 - 5) * vpr));
    }
  }

  /** Liegt x (CSS-px der Pane) in der Leiste? */
  hits(x: number): boolean {
    return this.enabled && this.colX >= 0 && x >= this.colX && x <= this.paneW;
  }

  /** Hover über der Leiste: Zeile, Mengen, Notional, kumuliert ('' = außerhalb). */
  hoverText(x: number, y: number): string {
    if (!this.hits(x)) return '';
    const s = this.host.sym();
    const st = this.host.uiState();
    const base = s?.name.replace(/USDT$/, '') ?? '';
    if (!s || st !== 'ok') return `Tiefe: ${BOOK_UI_LABELS[st]} · ${DEPTH_NOTE}`;
    const v = this.current();
    const price = this.host.coordinateToPrice(y);
    if (!v || price === null || v.lo === null || v.hi === null) return '';
    const pd = s.priceDecimals;
    const u = Math.round(price * 10 ** pd);
    if (u < v.lo || u >= v.hi)
      return `Tiefe jetzt: unbekannt bei ${exactDecimal(u, pd)} (außerhalb der vollständig bekannten Tiefe ${exactDecimal(v.lo, pd)}–${exactDecimal(v.hi, pd)}) · ${DEPTH_NOTE}`;
    const px = Math.floor(u / v.h) * v.h;
    const row = v.rows.find((r) => r.px === px) ?? { px, bid: 0, ask: 0 };
    const cum = cumulative(v, px);
    const qd = s.qtyDecimals;
    const mid = (px + v.h / 2) / 10 ** pd;
    const q = (lots: number) =>
      `${exactDecimal(lots, qd)} ${base} (≈ ${groupDecimal(((lots / 10 ** qd) * mid).toFixed(0))} USDT)`;
    const parts = [`Tiefe jetzt ${exactDecimal(px, pd)}–${exactDecimal(px + v.h, pd)}`];
    if (row.bid > 0 || (v.bb !== null && px <= v.bb))
      parts.push(`Bid ${q(row.bid)} · kumuliert ab best bid ${q(cum.bid)}`);
    if (row.ask > 0 || (v.ba !== null && px + v.h > v.ba))
      parts.push(`Ask ${q(row.ask)} · kumuliert ab best ask ${q(cum.ask)}`);
    parts.push(DEPTH_NOTE);
    return parts.join(' · ');
  }
}
