// Ebene „CVD-Divergenz" (Beobachtung, Regel cvd-div-1; docs/CVD-DIVERGENZ-API.md): Marker am Zweittest im
// Kursbereich, dezente Verbindungslinie zwischen den zwei verglichenen Punkten im Kurs und – falls die CVD-Fläche
// an ist – in der CVD-Fläche, Bänder „keine Aussage". Laden in Blöcken zu 7 UTC-Tagen (unabhängig vom Zeitrahmen),
// erst am Gestenende; nicht finale Blöcke (laufender Tag) jede Minute neu. Kein eigener Live-Kanal.
//
// Formensprache: ▼ über dem Hoch (Seite „up", Level von unten angelaufen), ▲ unter dem Tief (Seite „down");
// vorläufig = hohl, Linie gestrichelt; bestätigt = gefüllt, Linie durchgezogen; ausgeblendete (verworfen,
// abgelaufen, keine Aussage) nur mit „ausgeblendete zeigen", grau und blass. Keine Quote.
import type {
  IChartApi,
  ISeriesPrimitive,
  SeriesAttachedParameter,
  IPanePrimitive,
  IPanePrimitivePaneView,
  IPrimitivePaneRenderer,
  PaneAttachedParameter,
  Time,
} from 'lightweight-charts';
import { logicalOfSec } from '../bigtrades/layer.ts';
import { HitGrid } from '../bigtrades/model.ts';
import { baseAsset } from '../format.ts';
import { plainFetch, RequestQueue, type FetchFn, type Want } from '../request-queue.ts';
import { displayZone, fmtShown, zoneLabel } from '../time-format.ts';
import type { BarItem, SymbolInfo } from '../types.ts';
import {
  DV_DEFAULT_PARAMS,
  DV_LABEL,
  DV_MAX_TF_SEC,
  dvBands,
  dvBlockRange,
  dvCounts,
  dvClipToPane,
  dvCvdSegment,
  dvGroups,
  dvNeedsReload,
  dvNextTick,
  dvProvisionalDays,
  dvQty,
  dvTooltip,
  dvWantedBlocks,
  parseDvBody,
  type DvBody,
  type DvCounts,
  type DvGroup,
  type DvParams,
} from './model.ts';

type Target = Parameters<IPrimitivePaneRenderer['draw']>[0];
type Scope = Parameters<Parameters<Target['useBitmapCoordinateSpace']>[0]>[0];

export interface DvHost {
  chart: IChartApi;
  apiBase: string;
  sym(): SymbolInfo | null;
  tfSec(): number;
  items(): readonly BarItem[];
  /** sichtbarer Bereich in s */
  visibleTimeRange(): [number, number] | null;
  /** Preis (Anzeigeeinheit, z. B. USDT) → y der Hauptpane */
  priceToY(price: number): number | null;
  /** angezeigter CVD-Wert (Basiswährung) am Schluss des Bars mit Beginn tSec (null: Fläche aus/unbekannt) */
  cvdValue(tSec: number): number | null;
  /** CVD-Wert (Basiswährung) → y der CVD-Fläche */
  cvdToY(v: number): number | null;
  /** Server kündigt die Ebene an (/symbols limits.cvdDiv) */
  serverHasLayer(): boolean;
  busy(): boolean;
  gestureActive(): boolean;
}

/** Seite verborgen? (Tab im Hintergrund: kein minütliches Nachladen) */
const pageHidden = (): boolean => typeof document !== 'undefined' && document.hidden;
const DV_CACHE_ENTRIES = 48;
const HOLD_MS = 150;
const MAX_HOLD_MS = 2_000;
const R_PX = 6;

export const DV_UP_COLOR = '#ff8a3d';
export const DV_DOWN_COLOR = '#36c2b4';
const DV_HIDDEN_COLOR = 'rgba(150, 156, 168, 0.55)';

export type DvLayerState = 'ok' | 'off' | 'old' | 'tf' | 'tpo';

export interface DvReadout {
  enabled: boolean;
  state: DvLayerState;
  params: DvParams;
  counts: DvCounts;
  loading: number;
  error: string;
  /** Gründe der Bänder „keine Aussage" im sichtbaren Bereich */
  bandNote: string;
  rule: string;
  /** Antworten mit genau den eingefrorenen Startwerten */
  frozen: boolean;
  /** Tage im Bild, die noch nicht endgültig sind (Tagesimport kann Minuten ersetzen) */
  provisionalDays: number;
}

interface Entry {
  key: string;
  body: DvBody;
  /** Uhrzeit (Date.now) des Eintreffens – Takt des Nachladens */
  loadedWall: number;
}

interface Layout {
  key: string;
  groups: DvGroup[];
  x1: Float64Array;
  y1: Float64Array;
  x2: Float64Array;
  y2: Float64Array;
  bands: { a: number; z: number; reason: string }[];
  grid: HitGrid;
}

export class DvLayer implements IPanePrimitive<Time> {
  enabled = false;
  params: DvParams = { ...DV_DEFAULT_PARAMS };
  suspended = false;
  onChange: (() => void) | null = null;

  private readonly host: DvHost;
  private readonly queue: RequestQueue;
  private readonly cache = new Map<string, Entry>();
  private readonly rejected = new Map<string, string>();
  private requestUpdate: (() => void) | null = null;
  private readonly views: IPanePrimitivePaneView[];
  private holdTimer: ReturnType<typeof setTimeout> | null = null;
  private holdDue = 0;
  private holdSince: number | null = null;
  private version = 0;
  private layout: Layout | null = null;
  private hovered = -1;
  /** Primitive der CVD-Fläche (Verbindungslinien dort), vom Controller angehängt */
  readonly cvdPrimitive: DvCvdPrimitive;

  constructor(host: DvHost, fetchFn?: FetchFn) {
    this.host = host;
    this.queue = new RequestQueue(
      (key, buf) => this.onLoaded(key, buf),
      (key, status, err) => this.onRejected(key, status, err),
      fetchFn ?? plainFetch,
      2,
    );
    this.queue.label = () => DV_LABEL;
    const bottom: IPrimitivePaneRenderer = {
      draw: (t: Target) => t.useBitmapCoordinateSpace((s) => this.drawBands(s)),
    };
    const top: IPrimitivePaneRenderer = {
      draw: (t: Target) => t.useBitmapCoordinateSpace((s) => this.drawMarkers(s)),
    };
    this.views = [
      { zOrder: () => 'bottom', renderer: () => bottom },
      { zOrder: () => 'top', renderer: () => top },
    ];
    this.cvdPrimitive = new DvCvdPrimitive(this);
    // Tab wieder sichtbar: sofort prüfen (verpasste Minuten nachladen), dann wieder im Minutentakt
    if (typeof document !== 'undefined')
      document.addEventListener('visibilitychange', this.onVisible);
  }

  private readonly onVisible = (): void => {
    if (!pageHidden()) this.frame();
  };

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
    this.version++;
    this.requestUpdate?.();
    this.cvdPrimitive.update();
  }

  destroy(): void {
    if (this.holdTimer) clearTimeout(this.holdTimer);
    this.holdTimer = null;
    this.queue.cancelAll();
    if (typeof document !== 'undefined')
      document.removeEventListener('visibilitychange', this.onVisible);
  }

  resetForSymbol(): void {
    this.hovered = -1;
    this.queue.cancelAll();
    this.redraw();
  }

  changed(): void {
    this.hovered = -1;
    this.frame();
    this.redraw();
  }

  /** Zustand der Ebene unabhängig von geladenen Daten. */
  layerState(): DvLayerState {
    if (!this.enabled) return 'off';
    if (this.suspended) return 'tpo';
    if (!this.host.serverHasLayer()) return 'old';
    if (this.host.tfSec() > DV_MAX_TF_SEC) return 'tf';
    return 'ok';
  }

  private keyOf(sym: string, c: number): string {
    return `dv|${sym}|${c}|${this.params.q}|${this.params.ext ? 1 : 0}`;
  }

  private blocks(): { c: number; priority: number }[] {
    const s = this.host.sym();
    const vis = this.host.visibleTimeRange();
    if (!s || !vis) return [];
    const to = Math.max(s.dataTo, Date.now()) + 1;
    return dvWantedBlocks(vis[0] * 1000, (vis[1] + this.host.tfSec()) * 1000, s.dataFrom, to);
  }

  /** Bedarf bestimmen (Controller: am Gestenende bzw. je Frame außerhalb einer Geste). */
  frame(): void {
    const s = this.host.sym();
    if (this.layerState() !== 'ok' || !s) {
      this.queue.setWanted([], new Set());
      return;
    }
    if (this.host.gestureActive()) {
      this.armRetry();
      return;
    }
    const now = performance.now();
    const wall = Date.now();
    const hidden = pageHidden();
    let open = false;
    const wants: Want[] = [];
    const retain = new Set<string>();
    const blocks = this.blocks();
    if (blocks.length === 0) {
      this.queue.setWanted([], retain);
      this.armRetry();
      return;
    }
    for (const { c, priority } of blocks) {
      const key = this.keyOf(s.name, c);
      if (this.rejected.has(key)) continue;
      retain.add(key);
      const e = this.cache.get(key);
      if (e) {
        this.cache.delete(key);
        this.cache.set(key, e);
        if (e.body.final) continue;
        open = true;
        // laufender Tag: kurz nach jedem Minutenschluss neu (nicht im verborgenen Tab); die alte Antwort bleibt
        // bis zum Eintreffen der neuen stehen (kein Flackern)
        if (hidden || !dvNeedsReload(e.loadedWall, wall)) continue;
        if (this.queue.isFinal(key)) this.queue.forgetFailure(key);
      }
      const r = dvBlockRange(c);
      wants.push({
        key,
        url:
          `${this.host.apiBase}/api/v1/cvd-div?sym=${encodeURIComponent(s.name)}` +
          `&from=${r.from}&to=${r.to}&q=${this.params.q}${this.params.ext ? '&ext=1' : ''}`,
        priority,
        reload: e !== undefined,
      });
    }
    if (wants.length > 0 && this.host.busy()) {
      this.holdSince ??= now;
      if (now - this.holdSince < MAX_HOLD_MS) {
        this.queue.setWanted([], retain);
        this.armRetry();
        return;
      }
    }
    this.holdSince = null;
    this.queue.setWanted(wants, retain);
    // nächster Takt: Minutengrenze + 5 s (aus der Uhrzeit, kein Driften); ohne offene Blöcke oder verborgen keiner
    if ((open || wants.length > 0) && !hidden) this.armRetry(Math.max(50, dvNextTick(wall) - wall));
  }

  private armRetry(ms = HOLD_MS): void {
    const due = performance.now() + ms;
    if (this.holdTimer) {
      if (this.holdDue <= due) return;
      clearTimeout(this.holdTimer);
    }
    this.holdDue = due;
    this.holdTimer = setTimeout(() => {
      this.holdTimer = null;
      this.frame();
    }, ms);
  }

  private onLoaded(key: string, buf: ArrayBuffer): void {
    const f = key.split('|');
    const r = dvBlockRange(Number(f[2]));
    const body = parseDvBody(new TextDecoder().decode(buf), { sym: f[1]!, from: r.from, to: r.to });
    this.cache.delete(key);
    this.cache.set(key, { key, body, loadedWall: Date.now() });
    this.rejected.delete(key);
    while (this.cache.size > DV_CACHE_ENTRIES) this.cache.delete(this.cache.keys().next().value!);
    this.redraw();
    queueMicrotask(() => this.onChange?.());
  }

  private onRejected(key: string, status: number, err: unknown): void {
    this.rejected.set(
      key,
      `${DV_LABEL}: HTTP ${status}${err instanceof Error ? ` (${err.message})` : ''}`,
    );
    this.redraw();
    queueMicrotask(() => this.onChange?.());
  }

  // ---------------------------------------------------------------- Zustand

  private entries(): Entry[] {
    const s = this.host.sym();
    if (!s || this.layerState() !== 'ok') return [];
    const out: Entry[] = [];
    for (const { c } of this.blocks()) {
      const e = this.cache.get(this.keyOf(s.name, c));
      if (e) out.push(e);
    }
    return out.sort((a, b) => a.body.from - b.body.from);
  }

  /** Bündel im Zeitraum [a, z) (ms), nach Auswahl „ausgeblendete zeigen". */
  private groupsIn(a: number, z: number, withHidden: boolean): DvGroup[] {
    const ms = this.entries().flatMap((e) => e.body.markers);
    return dvGroups(ms.filter((m) => m.t2 >= a && m.t2 < z)).filter((g) => g.shown || withHidden);
  }

  readout(): DvReadout {
    const st = this.layerState();
    const vis = this.host.visibleTimeRange();
    let counts: DvCounts = { shown: 0, hidden: 0, noStatement: 0, open: 0 };
    let bandNote = '';
    let loading = 0;
    let frozen = true;
    let rule = '';
    let provisionalDays = 0;
    const errors: string[] = [];
    if (st === 'ok' && vis) {
      const a = vis[0] * 1000;
      const z = (vis[1] + this.host.tfSec()) * 1000;
      counts = dvCounts(this.groupsIn(a, z, true));
      const es = this.entries();
      for (const e of es) {
        frozen &&= e.body.params.frozen;
        rule = e.body.rule;
      }
      const reasons = new Set(
        dvBands(
          es.map((e) => e.body),
          Date.now(),
        )
          .filter((b) => b.to > a && b.from < z)
          .map((b) => b.reason),
      );
      bandNote = [...reasons].join('; ');
      provisionalDays = dvProvisionalDays(
        es.map((e) => e.body),
        a,
        z,
      ).length;
      const s = this.host.sym();
      for (const { c, priority } of this.blocks()) {
        if (priority !== 0 || !s) continue;
        const key = this.keyOf(s.name, c);
        const rej = this.rejected.get(key);
        if (rej) {
          if (!errors.includes(rej)) errors.push(rej);
        } else if (!this.cache.has(key)) loading++;
      }
    }
    return {
      enabled: this.enabled,
      state: st,
      params: this.params,
      counts,
      loading,
      error: errors.join('; '),
      bandNote,
      rule,
      frozen,
      provisionalDays,
    };
  }

  // ---------------------------------------------------------------- Anordnung, Zeichnen

  /** x des Bars, der die Minute t (ms) enthält. */
  xOfMs(t: number): number | null {
    const items = this.host.items();
    if (items.length === 0) return null;
    const ts = this.host.chart.timeScale();
    const x0 = ts.logicalToCoordinate(0 as never);
    const x1 = ts.logicalToCoordinate(1 as never);
    if (x0 === null || x1 === null) return null;
    const tf = this.host.tfSec();
    return x0 + logicalOfSec(items, Math.floor(t / 1000 / tf) * tf, tf) * (x1 - x0);
  }

  /** Bar-Beginn (s) der Minute t (ms) im Zeitrahmen des Charts. */
  barSec(t: number): number {
    const tf = this.host.tfSec();
    return Math.floor(t / 1000 / tf) * tf;
  }

  /** gezeichnete Bündel (sichtbarer Bereich ± Rand), für beide Flächen gleich */
  drawnGroups(): DvGroup[] {
    const vis = this.host.visibleTimeRange();
    if (!vis || this.layerState() !== 'ok') return [];
    const tf = this.host.tfSec() * 1000;
    const w = (vis[1] - vis[0]) * 1000;
    // Verbindungslinien reichen bis zu 4 h zurück: auch Marker knapp rechts/links des Bildes zeichnen
    return this.groupsIn(
      vis[0] * 1000 - 4 * 3_600_000,
      vis[1] * 1000 + tf + w * 0.1,
      this.params.hidden,
    );
  }

  private arrange(W: number, H: number): Layout | null {
    if (this.layerState() !== 'ok') return null;
    const s = this.host.sym();
    const items = this.host.items();
    if (!s || items.length === 0) return null;
    const ts = this.host.chart.timeScale();
    const x0 = ts.logicalToCoordinate(0 as never);
    const x1 = ts.logicalToCoordinate(1 as never);
    const pd = s.priceDecimals;
    const key = `${this.version}|${this.params.q}|${this.params.ext}|${this.params.hidden}|${x0}|${x1}|${W}|${H}|${this.host.priceToY(items[items.length - 1]!.close)}|${items.length}|${items[0]!.time}`;
    if (this.layout?.key === key) return this.layout;
    const groups = this.drawnGroups();
    const n = groups.length;
    const L: Layout = {
      key,
      groups: [],
      x1: new Float64Array(n),
      y1: new Float64Array(n),
      x2: new Float64Array(n),
      y2: new Float64Array(n),
      bands: [],
      grid: new HitGrid(32),
    };
    for (const g of groups) {
      const m = g.m;
      const xa = this.xOfMs(m.t1);
      const xb = this.xOfMs(m.t2);
      const ya = this.host.priceToY(m.p1 / 10 ** pd);
      const yb = this.host.priceToY(m.p2 / 10 ** pd);
      if (xa === null || xb === null || ya === null || yb === null) continue;
      if (xb < -50 || xa > W + 50) continue;
      const q = L.groups.length;
      L.groups.push(g);
      L.x1[q] = xa;
      L.y1[q] = ya;
      L.x2[q] = xb;
      L.y2[q] = yb;
      L.grid.add(q, xb, yb + (m.side === 'up' ? -R_PX - 3 : R_PX + 3), R_PX + 3);
    }
    const vis = this.host.visibleTimeRange();
    if (vis) {
      const bodies = this.entries().map((e) => e.body);
      for (const b of dvBands(bodies, Date.now())) {
        const a = this.xOfMs(b.from);
        const z = this.xOfMs(b.to);
        if (a === null || z === null) continue;
        if (z >= 0 && a <= W) L.bands.push({ a, z: Math.max(a + 2, z), reason: b.reason });
      }
    }
    this.layout = L;
    return L;
  }

  private drawBands(scope: Scope): void {
    const L = this.arrange(scope.mediaSize.width, scope.mediaSize.height);
    if (!L || L.bands.length === 0) return;
    const ctx = scope.context;
    const hpr = scope.horizontalPixelRatio;
    const vpr = scope.verticalPixelRatio;
    const H = scope.bitmapSize.height;
    ctx.save();
    ctx.font = `${Math.round(10 * vpr)}px system-ui, sans-serif`;
    ctx.textBaseline = 'top';
    for (const b of L.bands) {
      const a = Math.max(0, Math.round(b.a * hpr));
      const z = Math.min(scope.bitmapSize.width, Math.round(b.z * hpr));
      if (z <= a) continue;
      ctx.fillStyle = 'rgba(150, 156, 168, 0.07)';
      ctx.fillRect(a, 0, z - a, H);
      ctx.fillStyle = 'rgba(150, 156, 168, 0.5)';
      ctx.fillRect(a, H - Math.round(3 * vpr), z - a, Math.round(3 * vpr));
      const label = `${DV_LABEL}: keine Aussage (${b.reason})`;
      if (z - a > ctx.measureText(label).width + 12 * hpr) {
        ctx.fillStyle = 'rgba(170, 176, 188, 0.9)';
        ctx.fillText(label, a + 6 * hpr, H - Math.round(74 * vpr));
      }
    }
    ctx.restore();
  }

  private drawMarkers(scope: Scope): void {
    const L = this.arrange(scope.mediaSize.width, scope.mediaSize.height);
    if (!L || L.groups.length === 0) return;
    const ctx = scope.context;
    const hpr = scope.horizontalPixelRatio;
    const vpr = scope.verticalPixelRatio;
    ctx.save();
    for (let q = 0; q < L.groups.length; q++) {
      const g = L.groups[q]!;
      const m = g.m;
      const col = !g.shown ? DV_HIDDEN_COLOR : m.side === 'up' ? DV_UP_COLOR : DV_DOWN_COLOR;
      const prov = m.state === 'vorlaeufig';
      // Verbindungslinie zwischen den zwei verglichenen Punkten
      ctx.strokeStyle = col;
      ctx.globalAlpha = g.shown ? 0.75 : 0.6;
      ctx.lineWidth = Math.max(1, Math.round(1.2 * hpr));
      ctx.setLineDash(g.shown && !prov ? [] : [4 * hpr, 3 * hpr]);
      ctx.beginPath();
      ctx.moveTo(L.x1[q]! * hpr, L.y1[q]! * vpr);
      ctx.lineTo(L.x2[q]! * hpr, L.y2[q]! * vpr);
      ctx.stroke();
      ctx.setLineDash([]);
      // Punkt am ersten Test
      ctx.fillStyle = col;
      ctx.beginPath();
      ctx.arc(L.x1[q]! * hpr, L.y1[q]! * vpr, 2.5 * hpr, 0, Math.PI * 2);
      ctx.fill();
      // Dreieck am Zweittest: ▼ über dem Hoch bzw. ▲ unter dem Tief
      ctx.globalAlpha = 1;
      const up = m.side === 'up';
      const cx = L.x2[q]! * hpr;
      const cy = (L.y2[q]! + (up ? -R_PX - 3 : R_PX + 3)) * vpr;
      const rx = R_PX * hpr;
      const ry = R_PX * vpr;
      ctx.beginPath();
      if (up) {
        ctx.moveTo(cx - rx, cy - ry);
        ctx.lineTo(cx + rx, cy - ry);
        ctx.lineTo(cx, cy + ry);
      } else {
        ctx.moveTo(cx - rx, cy + ry);
        ctx.lineTo(cx + rx, cy + ry);
        ctx.lineTo(cx, cy - ry);
      }
      ctx.closePath();
      if (g.shown && !prov) {
        ctx.fillStyle = col;
        ctx.fill();
        ctx.strokeStyle = 'rgba(15, 18, 23, 0.9)';
      } else {
        ctx.fillStyle = 'rgba(15, 18, 23, 0.65)';
        ctx.fill();
        ctx.strokeStyle = col;
      }
      ctx.lineWidth = Math.max(1, Math.round((q === this.hovered ? 2.5 : 1.5) * hpr));
      ctx.stroke();
      if (g.kinds.length > 1) {
        ctx.font = `600 ${Math.round(9 * vpr)}px system-ui, sans-serif`;
        ctx.textBaseline = 'middle';
        ctx.fillStyle = col;
        ctx.fillText(`×${g.kinds.length}`, cx + rx + 3 * hpr, cy);
      }
    }
    ctx.restore();
  }

  /** Hover-Text über einem Marker ('' = keiner); NaN hebt die Hervorhebung auf. */
  hoverText(x: number, y: number): string {
    const L = this.layout;
    const s = this.host.sym();
    const hit =
      L && s && this.layerState() === 'ok' && Number.isFinite(x) ? (L.grid.query(x, y) ?? -1) : -1;
    if (hit !== this.hovered) {
      this.hovered = hit;
      this.requestUpdate?.();
    }
    if (hit < 0 || !L || !s) return '';
    return dvTooltip(L.groups[hit]!, {
      pd: s.priceDecimals,
      qd: s.qtyDecimals,
      base: baseAsset(s),
      time: (t) => `${fmtShown(t).slice(11, 16)} ${zoneLabel(t, displayZone())}`,
    });
  }

  /** Verbindungslinien in der CVD-Fläche (vom Primitive der CVD-Serie gerufen). */
  drawCvd(scope: Scope): void {
    if (this.layerState() !== 'ok') return;
    const s = this.host.sym();
    const groups = this.drawnGroups();
    if (!s || groups.length === 0) return;
    const ctx = scope.context;
    const hpr = scope.horizontalPixelRatio;
    const vpr = scope.verticalPixelRatio;
    ctx.save();
    for (const g of groups) {
      const m = g.m;
      const xa = this.xOfMs(m.t1);
      const xb = this.xOfMs(m.t2);
      // zweiter Punkt auf der angezeigten Linie, erster bei „zweiter − ΔC": die Höhe der Linie ist genau ΔC
      const seg = dvCvdSegment(this.host.cvdValue(this.barSec(m.t2)), m.dC, s.qtyDecimals);
      if (xa === null || xb === null || !seg) continue;
      const ya = this.host.cvdToY(seg.v1);
      const yb = this.host.cvdToY(seg.v2);
      if (ya === null || yb === null) continue;
      const col = !g.shown ? DV_HIDDEN_COLOR : m.side === 'up' ? DV_UP_COLOR : DV_DOWN_COLOR;
      // erster Punkt außerhalb der Skala: Linie am Rand begrenzen, dort Pfeil und ΔC als Zahl
      const H = scope.mediaSize.height;
      const end = dvClipToPane(xa, ya, xb, yb, H, 3);
      ctx.strokeStyle = col;
      ctx.fillStyle = col;
      ctx.globalAlpha = g.shown ? 0.8 : 0.6;
      ctx.lineWidth = Math.max(1, Math.round(1.2 * hpr));
      ctx.setLineDash(g.shown && m.state !== 'vorlaeufig' ? [] : [4 * hpr, 3 * hpr]);
      ctx.beginPath();
      ctx.moveTo(end.x * hpr, end.y * vpr);
      ctx.lineTo(xb * hpr, yb * vpr);
      ctx.stroke();
      ctx.setLineDash([]);
      if (end.clipped === null) {
        // erster Punkt hohl (er liegt nicht zwingend auf der angezeigten Linie)
        ctx.beginPath();
        ctx.arc(xa * hpr, ya * vpr, 2.5 * hpr, 0, Math.PI * 2);
        ctx.stroke();
      } else {
        const dir = end.clipped === 'top' ? -1 : 1;
        const cx = end.x * hpr;
        const cy = end.y * vpr;
        ctx.beginPath();
        ctx.moveTo(cx - 4 * hpr, cy - dir * 2 * vpr);
        ctx.lineTo(cx + 4 * hpr, cy - dir * 2 * vpr);
        ctx.lineTo(cx, cy + dir * 3 * vpr);
        ctx.closePath();
        ctx.fill();
        ctx.font = `${Math.round(10 * vpr)}px system-ui, sans-serif`;
        ctx.textBaseline = end.clipped === 'top' ? 'top' : 'bottom';
        ctx.fillText(
          `ΔC ${m.dC >= 0 ? '+' : '−'}${dvQty(Math.abs(m.dC), s.qtyDecimals)}`,
          cx + 6 * hpr,
          cy - dir * 2 * vpr,
        );
      }
      // zweiter Punkt gefüllt (auf der angezeigten Linie)
      ctx.beginPath();
      ctx.arc(xb * hpr, yb * vpr, 2.5 * hpr, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }
}

/** Primitive der CVD-Serie: zeichnet die Verbindungslinien der Ebene in der CVD-Fläche. */
export class DvCvdPrimitive implements ISeriesPrimitive<Time> {
  private requestUpdate: (() => void) | null = null;
  private readonly views: IPanePrimitivePaneView[];
  constructor(layer: DvLayer) {
    const r: IPrimitivePaneRenderer = {
      draw: (t: Target) => t.useBitmapCoordinateSpace((s) => layer.drawCvd(s)),
    };
    this.views = [{ zOrder: () => 'top', renderer: () => r }];
  }
  attached(p: SeriesAttachedParameter<Time>): void {
    this.requestUpdate = p.requestUpdate;
  }
  detached(): void {
    this.requestUpdate = null;
  }
  paneViews(): readonly IPanePrimitivePaneView[] {
    return this.views;
  }
  update(): void {
    this.requestUpdate?.();
  }
}
