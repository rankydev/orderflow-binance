// Liquidations-Ebene (Etappe B, docs/LIQUIDATIONS-API.md): Marker gemeldeter Liquidationen als
// Pane-Primitive auf der Hauptpane (Kerzen und Footprint), Abdeckungsbänder („nicht aufgezeichnet",
// „Lücke") und die Summen je Bar für die Stats-Zeilen „Liq Long/Short". Laden wie Big Trades: Abschnitte
// zu 1 000 Bars (dieselben wie /bars) für den sichtbaren Bereich ± 1, Bedarf erst am Gestenende, hinter
// Kacheln/Bars zurückstehend, nicht finale Abschnitte nach 60 s neu. Live: Liquidationen aus dem
// Live-Strom ab dem Rand der jeweiligen Antwort (Naht ohne Doppelzählung).
//
// Formensprache (passt zu den geschätzten Zonen aus Etappe B2, die als waagrechte, halbtransparente
// Bänder darunter liegen werden): gemeldete Liquidationen als kräftige Dreiecke mit dunklem Rand –
// Long-Liquidation (Zwangsverkauf) magenta ▼ über dem Preis, Short-Liquidation (Zwangskauf) cyan ▲
// darunter; Big Trades bleiben Kreise in Grün/Rot. Zeichnen: Zustand und Anordnung nur bei Änderung
// von Daten, Achsen, Größe oder Schwelle neu (ein Hover zeichnet nur neu).
import { decodeLiq, type LiqCoverageSpan } from '@orderflow/core/browser';
import type {
  IChartApi,
  IPanePrimitive,
  IPanePrimitivePaneView,
  IPrimitivePaneRenderer,
  PaneAttachedParameter,
  Time,
} from 'lightweight-charts';
import { logicalOfSec, lowerBound } from '../bigtrades/layer.ts';
import { HitGrid, wantedChunks } from '../bigtrades/model.ts';
import { exactDecimal, groupDecimal } from '../format.ts';
import { plainFetch, RequestQueue, type FetchFn, type Want } from '../request-queue.ts';
import { chunkSpanSec } from '../tiles.ts';
import { displayZone, fmtShown, zoneLabel } from '../time-format.ts';
import type { BarItem, SymbolInfo } from '../types.ts';
import type { LiveLiq } from '@orderflow/core/browser';
import { BOOK_UI_LABELS, type BookUiState } from '../live.ts';
import {
  barSums,
  clusterCell,
  clusterCellHyst,
  clusterMarks,
  drawnGroups,
  edgeOf,
  groupOf,
  fmtUsdtShort,
  LIQ_INCOMPLETE_NOTE,
  LIQ_LONG_COLOR,
  LIQ_OUTLINE,
  LIQ_REASON_TEXT,
  LIQ_SHORT_COLOR,
  liqRadius,
  liveTailMarks,
  marksOf,
  type LiqGroup,
  type LiqMark,
} from './model.ts';

type Target = Parameters<IPrimitivePaneRenderer['draw']>[0];
type Scope = Parameters<Parameters<Target['useBitmapCoordinateSpace']>[0]>[0];

export interface LiqHost {
  chart: IChartApi;
  apiBase: string;
  sym(): SymbolInfo | null;
  tf(): string;
  tfSec(): number;
  items(): readonly BarItem[];
  visibleTimeRange(): [number, number] | null;
  priceToY(price: number): number | null;
  busy(): boolean;
  gestureActive(): boolean;
  /** Live-Liquidationen der geteilten Verbindung (null: Kanal nicht abonniert/kein Angebot). */
  liveLiqs(): readonly LiveLiq[] | null;
  /** Zustand des Live-Kanals liq (off, connecting, down, nosync, ok) */
  liveState(): BookUiState;
}

export const LIQ_NONFINAL_TTL_MS = 60_000;
export const LIQ_REJECT_TTL_MS = 5 * 60_000;
export const LIQ_MAX_CHUNKS = 24;
export const LIQ_MAX_PIECES = 16;
/** Zusätzliche Zeitzellen je Seite des sichtbaren Bereichs für die Bündelung (Stabilität am Rand). */
export const LIQ_CLUSTER_MARGIN = 16;
/** Nach einer neuen Live-Verbindung den Live-Rand so viel später neu laden (Rand der API ≤ jetzt − 13 s). */
export const LIQ_SEAM_RELOAD_MS = 15_000;
const LIQ_CACHE_ENTRIES = 48;
const HOLD_MS = 150;
const MAX_HOLD_MS = 2_000;
/** Höchstzahl gezeichneter Marker (darüber nur die größten). */
export const LIQ_MAX_DRAWN = 3000;

interface Entry {
  key: string;
  sym: string;
  tf: string;
  c: number;
  min: number;
  from: number;
  to: number;
  marks: LiqMark[];
  bars: { bar: Int32Array; longN: Float64Array; shortN: Float64Array };
  coverage: LiqCoverageSpan[];
  edge: number;
  final: boolean;
  omitted: number;
  k: number | null;
  recordingSince: number | null;
  loadedAt: number;
}

export interface LiqReadout {
  available: boolean;
  enabled: boolean;
  sums: boolean;
  minUsdt: number;
  /** Marker ≥ Schwelle im sichtbaren Bereich bzw. gezeichnet (Kaskaden zählen einmal) */
  markers: number;
  drawn: number;
  /** davon Kaskaden (gebündelt, ≥ 2 Ereignisse) */
  clusters: number;
  /** davon live (noch nicht aus der Datenbank) */
  live: number;
  omitted: number;
  loading: number;
  /** Beginn der Aufzeichnung (ms) oder null */
  recordingSince: number | null;
  /** sichtbare Bereiche ohne Aufzeichnung: Text oder '' */
  coverageNote: string;
  /** Live-Kanal: Zustand und Text */
  liveState: BookUiState;
  liveLabel: string;
  error: string;
}

interface State {
  key: string;
  entries: Entry[];
  marks: LiqMark[];
  /** Zeiten der Marker (aufsteigend) für die Bereichssuche */
  markT: Float64Array;
  live: number;
  bands: { from: number; to: number; reason: string }[];
  sums: Map<number, [number, number]>;
  loading: number;
  omitted: number;
  recordingSince: number | null;
}

interface Layout {
  key: string;
  /** gezeichnete Marker: Einzelereignis (n = 1) oder Kaskade (n ≥ 2) */
  groups: LiqGroup[];
  /** senkrechte Preisspanne einer Kaskade (y oben/unten, NaN = keine) */
  ya: Float64Array;
  yb: Float64Array;
  /** Rasterzelle der Bündelung (Diagnose) */
  cell: { kT: number; kP: number } | null;
  x: Float64Array;
  y: Float64Array;
  r: Float64Array;
  bands: { a: number; z: number; reason: string }[];
  grid: HitGrid;
}

export class LiqLayer implements IPanePrimitive<Time> {
  /** Marker an (Ebene „Liquidationen") */
  enabled = false;
  /** Summen je Bar gebraucht (Stats-Zeilen Liq Long/Short sichtbar) */
  sumsWanted = false;
  /** Kaskaden bündeln (nur Darstellung; Standard an) */
  cluster = true;
  private cellPrev: { kT: number; kP: number } | null = null;
  private cellFor = '';
  /** Rasterzelle ohne Hysterese (Diagnose/Messung) */
  cellRaw: { kT: number; kP: number } | null = null;
  minUsdt = 10_000;
  suspended = false;
  onChange: (() => void) | null = null;

  private readonly host: LiqHost;
  private readonly queue: RequestQueue;
  private readonly cache = new Map<string, Entry>();
  private readonly rejected = new Map<string, number>();
  private readonly plans = new Map<string, number[]>();
  private requestUpdate: (() => void) | null = null;
  private readonly views: IPanePrimitivePaneView[];
  private holdTimer: ReturnType<typeof setTimeout> | null = null;
  private holdSince: number | null = null;
  private version = 0;
  private liveVersion = -1;
  private state: State | null = null;
  private layout: Layout | null = null;
  private hovered = -1;
  private error = '';
  readonly counters = { collects: 0, layouts: 0, draws: 0 };

  constructor(host: LiqHost, fetchFn?: FetchFn) {
    this.host = host;
    this.queue = new RequestQueue(
      (key, buf) => this.onLoaded(key, buf),
      (key, status, err, body) => this.onRejected(key, status, err, body),
      fetchFn ?? plainFetch,
      2,
    );
    this.queue.label = () => 'Liquidationen';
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
  }

  get active(): boolean {
    return this.enabled || this.sumsWanted;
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
    this.version++;
    this.requestUpdate?.();
  }

  /**
   * Neue Live-Liquidationen (Verbindung `conn`, Version der Liste): nur dann neu sammeln. Eine neue
   * Verbindung kennt Liquidationen erst ab ihrem Beginn: liegt der hinter dem Rand der jüngsten
   * Antwort, wird der nicht finale Abschnitt kurz danach neu geladen (sonst fehlte [Rand, Beginn)).
   */
  liveChanged(conn: number, v: number, since: number): void {
    const key = conn * 1e9 + v;
    if (key === this.liveVersion) return;
    if (conn !== this.liveConn) {
      this.liveConn = conn;
      this.liveSince = since;
      this.expireNonFinal(LIQ_SEAM_RELOAD_MS);
    }
    this.liveVersion = key;
    this.redraw();
    queueMicrotask(() => this.onChange?.());
  }
  private liveConn = -1;
  private liveSince = 0;
  private seamFor = '';

  /** Nicht finale Abschnitte in `ms` als veraltet behandeln und dann neu laden. */
  private expireNonFinal(ms: number): void {
    const now = performance.now();
    for (const e of this.cache.values())
      if (!e.final) e.loadedAt = Math.min(e.loadedAt, now - LIQ_NONFINAL_TTL_MS + ms);
    if (this.holdTimer) clearTimeout(this.holdTimer);
    this.holdTimer = null;
    this.armRetry(ms + 50);
  }

  destroy(): void {
    if (this.holdTimer) clearTimeout(this.holdTimer);
    this.holdTimer = null;
    this.queue.cancelAll();
  }

  resetForSymbol(): void {
    this.hovered = -1;
    this.error = '';
    this.queue.cancelAll();
    this.redraw();
  }

  changed(): void {
    this.error = '';
    this.hovered = -1;
    this.frame();
    this.redraw();
  }

  private pieceKey(sym: string, tf: string, c: number, min: number, a: number, b: number) {
    return `lq|${sym}|${tf}|${c}|${min}|${a}|${b}`;
  }

  private bounds(sym: string, tf: string, c: number, spanMs: number): number[] {
    return this.plans.get(`${sym}|${tf}|${c}`) ?? [c * spanMs, (c + 1) * spanMs];
  }

  /** Schwelle der Anfrage: bei nur Summen (Marker aus) genügen sehr große Ereignisse (kleine Antwort). */
  private reqMin(): number {
    return this.enabled ? this.minUsdt : 1_000_000_000;
  }

  private chunks(): { c: number; priority: number }[] {
    const s = this.host.sym();
    const vis = this.host.visibleTimeRange();
    if (!s || !vis) return [];
    const span = chunkSpanSec(this.host.tfSec());
    // bis „jetzt" (Live-Rand) statt nur bis dataTo: Liquidationen gibt es auch ohne Trade-Bars
    const to = (Math.max(s.dataTo, Date.now()) + 1) / 1000;
    return wantedChunks(vis[0], vis[1], span, s.dataFrom / 1000, to, 1, LIQ_MAX_CHUNKS);
  }

  /** Bedarf bestimmen (Controller: einmal je Frame außerhalb einer Geste). */
  frame(): void {
    const s = this.host.sym();
    if (this.suspended || !this.active || !s?.liquidations?.available) {
      this.queue.setWanted([], new Set());
      return;
    }
    if (this.host.gestureActive()) {
      this.armRetry();
      return;
    }
    const tf = this.host.tf();
    const spanMs = chunkSpanSec(this.host.tfSec()) * 1000;
    const min = this.reqMin();
    const now = performance.now();
    for (const [k, at] of this.rejected)
      if (now - at > LIQ_REJECT_TTL_MS) {
        this.rejected.delete(k);
        this.queue.forgetFailure(k);
      }
    const wants: Want[] = [];
    const retain = new Set<string>();
    for (const { c, priority } of this.chunks()) {
      const b = this.bounds(s.name, tf, c, spanMs);
      for (let i = 0; i + 1 < b.length; i++) {
        const key = this.pieceKey(s.name, tf, c, min, b[i]!, b[i + 1]!);
        if (this.rejected.has(key)) continue;
        retain.add(key);
        const e = this.cache.get(key);
        if (e) {
          this.cache.delete(key);
          this.cache.set(key, e);
          if (e.final || now - e.loadedAt < LIQ_NONFINAL_TTL_MS) continue;
          if (this.queue.isFinal(key)) this.queue.forgetFailure(key);
        }
        wants.push({
          key,
          url: `${this.host.apiBase}/api/v1/liquidations?sym=${encodeURIComponent(s.name)}&tf=${tf}&from=${b[i]}&to=${b[i + 1]}&min=${min}`,
          priority,
          reload: e !== undefined,
        });
      }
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
    // nicht finale Abschnitte veralten: nach der TTL erneut prüfen
    this.armRetry(LIQ_NONFINAL_TTL_MS);
  }

  private armRetry(ms = HOLD_MS): void {
    if (this.holdTimer) return;
    this.holdTimer = setTimeout(() => {
      this.holdTimer = null;
      this.frame();
    }, ms);
  }

  private parseKey(key: string) {
    const [, sym, tf, c, min, a, b] = key.split('|');
    return { sym: sym!, tf: tf!, c: Number(c), min: Number(min), a: Number(a), b: Number(b) };
  }

  private onLoaded(key: string, buf: ArrayBuffer): void {
    const k = this.parseKey(key);
    const d = decodeLiq(buf);
    if (d.meta.sym !== k.sym || d.meta.tf !== k.tf || d.meta.from !== k.a || d.meta.to !== k.b)
      throw new Error('Antwort passt nicht zur Anfrage');
    const e: Entry = {
      key,
      sym: k.sym,
      tf: k.tf,
      c: k.c,
      min: k.min,
      from: k.a,
      to: k.b,
      marks: marksOf(d),
      bars: { bar: d.bars.bar, longN: d.bars.longN, shortN: d.bars.shortN },
      coverage: d.meta.coverage,
      edge: edgeOf(d.meta.coverage, d.meta.to),
      final: d.meta.final,
      omitted: d.meta.omitted,
      k: d.meta.k,
      recordingSince: d.meta.recordingSince,
      loadedAt: performance.now(),
    };
    this.cache.delete(key);
    this.cache.set(key, e);
    while (this.cache.size > LIQ_CACHE_ENTRIES) this.cache.delete(this.cache.keys().next().value!);
    this.error = '';
    this.redraw();
    queueMicrotask(() => this.onChange?.());
  }

  private onRejected(key: string, status: number, err: unknown, body?: string): void {
    const k = this.parseKey(key);
    if (status === 422 && body) {
      try {
        const j = JSON.parse(body) as { reason?: string; suggestTo?: number | null };
        const plan = this.plans.get(`${k.sym}|${k.tf}|${k.c}`) ?? [k.a, k.b];
        if (
          j.reason === 'source_rows_exceeded' &&
          j.suggestTo &&
          j.suggestTo > k.a &&
          j.suggestTo < k.b &&
          plan.length - 1 < LIQ_MAX_PIECES
        ) {
          // Abschnitt an suggestTo teilen (Rest in Folgeanfragen)
          const next = [...new Set([...plan, j.suggestTo])].sort((x, y) => x - y);
          this.plans.set(`${k.sym}|${k.tf}|${k.c}`, next);
          this.queue.forgetFailure(key);
          this.frame();
          return;
        }
      } catch {
        /* kein JSON */
      }
    }
    this.rejected.set(key, performance.now());
    this.error = `Liquidationen: HTTP ${status}${err instanceof Error ? ` (${err.message})` : ''}`;
    this.redraw();
    queueMicrotask(() => this.onChange?.());
  }

  // ---------------------------------------------------------------- Zustand

  private collect(): State {
    const s = this.host.sym();
    const vis = this.host.visibleTimeRange();
    const tf = this.host.tf();
    const key = `${this.version}|${this.liveVersion}|${s?.name}|${tf}|${this.enabled}|${this.minUsdt}|${this.cluster}|${vis?.[0]}|${vis?.[1]}`;
    if (this.state?.key === key) return this.state;
    this.counters.collects++;
    const st: State = {
      key,
      entries: [],
      marks: [],
      markT: new Float64Array(0),
      live: 0,
      bands: [],
      sums: new Map(),
      loading: 0,
      omitted: 0,
      recordingSince: null,
    };
    this.state = st;
    if (!s || !this.active) return st;
    const spanMs = chunkSpanSec(this.host.tfSec()) * 1000;
    const min = this.reqMin();
    let lastEdge = -Infinity;
    for (const { c, priority } of this.chunks()) {
      const b = this.bounds(s.name, tf, c, spanMs);
      for (let i = 0; i + 1 < b.length; i++) {
        const e = this.cache.get(this.pieceKey(s.name, tf, c, min, b[i]!, b[i + 1]!));
        if (!e) {
          if (priority === 0) st.loading++;
          continue;
        }
        st.entries.push(e);
      }
    }
    st.entries.sort((a, b) => a.from - b.from);
    for (const e of st.entries) {
      st.omitted += e.omitted;
      st.recordingSince = e.recordingSince;
      if (e.edge < e.to) lastEdge = Math.max(lastEdge, e.edge);
      for (const c of e.coverage)
        if (c.status === 'none' && c.reason !== 'pending') {
          const last = st.bands[st.bands.length - 1];
          if (last && last.to === c.from && last.reason === c.reason) last.to = c.to;
          else st.bands.push({ from: c.from, to: c.to, reason: c.reason ?? 'unknown' });
        }
    }
    // Live ab dem Rand der jüngsten Antwort (ohne Antwort am Rand: nichts – sonst fehlte die Naht).
    // Beginnt die Verbindung erst nach dem Rand, fehlt [Rand, Beginn): Abschnitt bald neu laden.
    // je (Verbindung, Rand) höchstens einmal – sonst verschöbe jedes Zeichnen den Zeitpunkt
    const seam = `${this.liveConn}|${lastEdge}`;
    if (Number.isFinite(lastEdge) && this.liveSince > lastEdge + 1000 && seam !== this.seamFor) {
      this.seamFor = seam;
      queueMicrotask(() => this.expireNonFinal(LIQ_SEAM_RELOAD_MS));
    }
    const live = this.host.liveLiqs();
    const tail =
      live && Number.isFinite(lastEdge) ? liveTailMarks(live, lastEdge, s.qtyDecimals) : [];
    st.live = tail.length;
    if (this.enabled) {
      for (const e of st.entries)
        for (const m of e.marks) if (m.notional >= this.minUsdt) st.marks.push(m);
      for (const m of tail) if (m.notional >= this.minUsdt) st.marks.push(m);
      st.marks.sort((a, b) => a.T - b.T);
      st.markT = Float64Array.from(st.marks, (m) => m.T);
    }
    st.sums = barSums(
      st.entries.map((e) => e.bars),
      tail,
      this.host.tfSec(),
    );
    return st;
  }

  /** Summen je Bar (Stats-Zeilen): [Long, Short] USDT; null = nicht aufgezeichnet/nicht geladen. */
  barSum(tSec: number): [number, number] | null {
    if (!this.sumsWanted) return null;
    const st = this.collect();
    const v = st.sums.get(tSec);
    if (v) return v;
    const ms = tSec * 1000;
    for (const e of st.entries)
      if (ms >= e.from && ms < e.to) {
        for (const c of e.coverage)
          if (ms >= c.from && ms < c.to) return c.status === 'ok' ? [0, 0] : null;
        return null;
      }
    return null;
  }

  readout(): LiqReadout {
    const s = this.host.sym();
    const st = this.collect();
    const vis = this.host.visibleTimeRange();
    let note = '';
    if (vis) {
      const a = vis[0] * 1000;
      const z = (vis[1] + this.host.tfSec()) * 1000;
      const hit = st.bands.filter((b) => b.to > a && b.from < z);
      if (hit.some((b) => b.reason === 'not_recorded'))
        note =
          st.recordingSince !== null
            ? `nicht aufgezeichnet vor ${fmtShown(st.recordingSince)} ${zoneLabel(st.recordingSince, displayZone())}`
            : 'nicht aufgezeichnet';
      if (hit.some((b) => b.reason === 'gap'))
        note = note ? `${note}; Lücken der Aufzeichnung` : 'Lücken der Aufzeichnung';
    }
    return {
      available: !!s?.liquidations?.available,
      enabled: this.enabled,
      sums: this.sumsWanted,
      minUsdt: this.minUsdt,
      markers: st.marks.length,
      drawn: this.layout?.groups.length ?? 0,
      clusters: this.layout?.groups.filter((g) => g.members.length > 1).length ?? 0,
      live: st.live,
      omitted: st.omitted,
      loading: st.loading,
      recordingSince: st.recordingSince ?? s?.liquidations?.recordingSince ?? null,
      coverageNote: note,
      liveState: this.host.liveState(),
      liveLabel: BOOK_UI_LABELS[this.host.liveState()],
      error: this.error,
    };
  }

  // ---------------------------------------------------------------- Anordnung, Zeichnen

  private arrange(W: number, H: number): Layout | null {
    const st = this.collect();
    const items = this.host.items();
    if (!this.active || items.length === 0) return null;
    const ts = this.host.chart.timeScale();
    const x0 = ts.logicalToCoordinate(0 as never);
    const x1 = ts.logicalToCoordinate(1 as never);
    if (x0 === null || x1 === null) return null;
    const bs = x1 - x0;
    const s = this.host.sym();
    if (!s) return null;
    const pd = s.priceDecimals;
    const probeA = this.host.priceToY(items[0]!.c / 10 ** pd);
    const key = `${st.key}#${x0}|${bs}|${W}|${H}|${probeA}|${this.host.priceToY(0)}|${items.length}|${items[0]!.time}`;
    if (this.layout?.key === key) return this.layout;
    this.counters.layouts++;
    const tfSec = this.host.tfSec();
    const xOfMs = (ms: number) =>
      x0 + logicalOfSec(items, Math.floor(ms / 1000 / tfSec) * tfSec, tfSec) * bs;
    const bands: Layout['bands'] = [];
    for (const b of st.bands) {
      const a = x0 + logicalOfSec(items, b.from / 1000, tfSec) * bs - bs / 2;
      const z = Math.max(a + 2, x0 + logicalOfSec(items, b.to / 1000, tfSec) * bs - bs / 2);
      if (z >= 0 && a <= W) bands.push({ a, z, reason: b.reason });
    }
    const vis = this.host.visibleTimeRange();
    // Bündelraster (an Daten verankert): Zellgröße aus Bar-Abstand und px je USDT
    const pRef = items[items.length - 1]!.close;
    const yA = this.host.priceToY(pRef);
    const yB = this.host.priceToY(pRef + 1);
    // Stufe mit Hysterese (je Symbol/Zeitrahmen): kleine Autoskalierungen der Preisachse beim Scrollen
    // lassen das Raster stehen; ohne Vorgänger wie clusterCell
    const ck = `${s.name}|${this.host.tf()}`;
    if (this.cellFor !== ck) {
      this.cellFor = ck;
      this.cellPrev = null;
    }
    const cell =
      this.cluster && yA !== null && yB !== null
        ? clusterCellHyst(this.cellPrev, bs, yB - yA)
        : null;
    if (cell) this.cellPrev = cell;
    this.cellRaw = yA !== null && yB !== null ? clusterCell(bs, yB - yA) : null;
    // ganze Zeitzellen um den sichtbaren Bereich: ein Bündel am Rand bleibt beim Scrollen gleich
    // plus LIQ_CLUSTER_MARGIN Zellen je Seite: Nachbarzellen werden verbunden (Union-Find), ein Bündel
    // über den Rand hinaus muss beim Scrollen dieselben Mitglieder behalten
    const span = (cell?.kT ?? 1) * tfSec;
    const margin = cell ? LIQ_CLUSTER_MARGIN : 0;
    const fromMs = vis ? (Math.floor(vis[0] / span) - margin) * span * 1000 : -Infinity;
    const toMs = vis ? (Math.floor((vis[1] + tfSec) / span) + 1 + margin) * span * 1000 : Infinity;
    const cand: LiqMark[] = [];
    if (this.enabled)
      for (let i = lowerBound(st.markT, fromMs); i < st.marks.length; i++) {
        const m = st.marks[i]!;
        if (m.T >= toMs) break;
        cand.push(m);
      }
    const all = cell ? clusterMarks(cand, tfSec, cell) : cand.map((m) => groupOf([m]));
    // bündeln mit Zusatzzellen, gezeichnet (und gekappt) nur, was im sichtbaren Bereich liegt
    const groups = drawnGroups(
      all,
      vis ? vis[0] * 1000 : -Infinity,
      vis ? (vis[1] + tfSec) * 1000 : Infinity,
      LIQ_MAX_DRAWN,
    );
    // größte zuerst zeichnen, kleinere darüber
    groups.sort((x, y) => y.sum - x.sum || x.T - y.T);
    const n = groups.length;
    const L: Layout = {
      key,
      groups: [],
      x: new Float64Array(n),
      y: new Float64Array(n),
      r: new Float64Array(n),
      ya: new Float64Array(n),
      yb: new Float64Array(n),
      cell,
      bands,
      grid: new HitGrid(32),
    };
    for (const g of groups) {
      const y = this.host.priceToY(g.px);
      if (y === null || !Number.isFinite(y)) continue;
      const x = xOfMs(g.T);
      const r = liqRadius(g.sum, this.minUsdt);
      if (x < -r || x > W + r || y < -r * 3 || y > H + r * 3) continue;
      const q = L.groups.length;
      // Long ▼ sitzt über dem Preis (Spitze am Preis), Short ▲ darunter
      const cy = g.pos === 1 ? y - r : y + r;
      L.groups.push(g);
      L.x[q] = x;
      L.y[q] = cy;
      L.r[q] = r;
      // Preisspanne einer Kaskade als dünner Strich, nur wenn sie über den Marker hinausreicht
      const ya = g.members.length > 1 ? this.host.priceToY(g.pxMax) : null;
      const yb = g.members.length > 1 ? this.host.priceToY(g.pxMin) : null;
      const long = ya !== null && yb !== null && Math.abs(yb - ya) > 2 * r;
      L.ya[q] = long ? ya : Number.NaN;
      L.yb[q] = long ? yb : Number.NaN;
      L.grid.add(q, x, cy, r);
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
      // magenta getönt (Liquidationen), deutlich schwächer als die Big-Trades-Bänder
      ctx.fillStyle = 'rgba(214, 79, 214, 0.045)';
      ctx.fillRect(a, 0, z - a, H);
      ctx.fillStyle = 'rgba(214, 79, 214, 0.35)';
      ctx.fillRect(a, H - Math.round(3 * vpr), z - a, Math.round(3 * vpr));
      const label = `Liquidationen: ${LIQ_REASON_TEXT[b.reason] ?? b.reason}`;
      const w = ctx.measureText(label).width;
      if (z - a > w + 12 * hpr) {
        ctx.fillStyle = 'rgba(214, 79, 214, 0.8)';
        ctx.fillText(label, a + 6 * hpr, Math.round(22 * vpr));
      }
    }
    ctx.restore();
  }

  private drawMarkers(scope: Scope): void {
    const t0 = performance.now();
    const L = this.arrange(scope.mediaSize.width, scope.mediaSize.height);
    if (!L || L.groups.length === 0) return;
    this.counters.draws++;
    const ctx = scope.context;
    const hpr = scope.horizontalPixelRatio;
    const vpr = scope.verticalPixelRatio;
    ctx.save();
    // Preisspannen der Kaskaden (unter den Dreiecken)
    ctx.lineWidth = Math.max(1, Math.round(hpr));
    for (const pos of [1, 2] as const) {
      ctx.strokeStyle = pos === 1 ? 'rgba(214, 79, 214, 0.55)' : 'rgba(38, 198, 218, 0.55)';
      ctx.beginPath();
      for (let q = 0; q < L.groups.length; q++) {
        if (L.groups[q]!.pos !== pos || Number.isNaN(L.ya[q]!)) continue;
        const x = Math.round(L.x[q]! * hpr) + 0.5;
        ctx.moveTo(x, L.ya[q]! * vpr);
        ctx.lineTo(x, L.yb[q]! * vpr);
      }
      ctx.stroke();
    }
    ctx.lineWidth = Math.max(1, Math.round(1.2 * hpr));
    ctx.strokeStyle = LIQ_OUTLINE;
    for (const pos of [1, 2] as const) {
      ctx.fillStyle = pos === 1 ? LIQ_LONG_COLOR : LIQ_SHORT_COLOR;
      ctx.beginPath();
      for (let q = 0; q < L.groups.length; q++) {
        if (L.groups[q]!.pos !== pos) continue;
        tri(ctx, L.x[q]! * hpr, L.y[q]! * vpr, L.r[q]! * hpr, L.r[q]! * vpr, pos === 1);
      }
      ctx.fill();
      ctx.stroke();
    }
    // Kaskaden: zweite, helle Kontur innen und Anzahl „×n" daneben
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
    ctx.lineWidth = Math.max(1, Math.round(hpr));
    ctx.beginPath();
    for (let q = 0; q < L.groups.length; q++) {
      if (L.groups[q]!.members.length < 2) continue;
      const r = Math.max(2, L.r[q]! - 3);
      tri(ctx, L.x[q]! * hpr, L.y[q]! * vpr, r * hpr, r * vpr, L.groups[q]!.pos === 1);
    }
    ctx.stroke();
    ctx.font = `600 ${Math.round(10 * vpr)}px system-ui, sans-serif`;
    ctx.textBaseline = 'middle';
    for (let q = 0; q < L.groups.length; q++) {
      const g = L.groups[q]!;
      if (g.members.length < 2) continue;
      const t = `×${g.members.length}`;
      const tx = (L.x[q]! + L.r[q]! + 3) * hpr;
      const ty = L.y[q]! * vpr;
      ctx.fillStyle = 'rgba(15, 18, 23, 0.8)';
      ctx.fillRect(tx - 2 * hpr, ty - 6 * vpr, ctx.measureText(t).width + 4 * hpr, 12 * vpr);
      ctx.fillStyle = g.pos === 1 ? LIQ_LONG_COLOR : LIQ_SHORT_COLOR;
      ctx.fillText(t, tx, ty);
    }
    if (this.hovered >= 0 && this.hovered < L.groups.length) {
      const q = this.hovered;
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = Math.max(1, Math.round(2 * hpr));
      ctx.beginPath();
      tri(
        ctx,
        L.x[q]! * hpr,
        L.y[q]! * vpr,
        (L.r[q]! + 2) * hpr,
        (L.r[q]! + 2) * vpr,
        L.groups[q]!.pos === 1,
      );
      ctx.stroke();
    }
    ctx.restore();
    this.lastDrawMs = performance.now() - t0;
  }
  lastDrawMs = 0;

  /** Hover-Text über einem Marker oder einer Kaskade ('' = keiner); NaN hebt die Hervorhebung auf. */
  hoverText(x: number, y: number): string {
    const L = this.layout;
    const s = this.host.sym();
    const hit = L && s && Number.isFinite(x) ? (L.grid.query(x, y) ?? -1) : -1;
    if (hit !== this.hovered) {
      this.hovered = hit;
      this.requestUpdate?.();
    }
    if (hit < 0 || !L || !s) return '';
    const g = L.groups[hit]!;
    const what = g.pos === 1 ? 'Long liquidiert (Zwangsverkauf)' : 'Short liquidiert (Zwangskauf)';
    const z = (t: number) => `${fmtShown(t)} ${zoneLabel(t, displayZone())}`;
    // Sekunden (Zonen sind ganze Minuten): hh:mm:ss
    const hms = (t: number) =>
      `${fmtShown(t).slice(11)}:${String(Math.floor(t / 1000) % 60).padStart(2, '0')}`;
    // gleicher Anzeigetag: Datum einmal; sonst Datum an Anfang und Ende
    const span = (a: number, b: number) =>
      fmtShown(a).slice(0, 10) === fmtShown(b).slice(0, 10)
        ? `${fmtShown(a).slice(0, 10)} ${hms(a)}–${hms(b)}`
        : `${fmtShown(a).slice(0, 10)} ${hms(a)} – ${fmtShown(b).slice(0, 10)} ${hms(b)}`;
    if (g.members.length > 1) {
      const m = g.max;
      const n = (v: number) => groupDecimal(v.toFixed(0));
      const p = (v: number) => groupDecimal(String(v));
      return (
        // Σ nur über die gezeichneten Ereignisse ≥ Schwelle (die Stats-Zeilen summieren alle)
        `Liquidations-Kaskade ${what} ×${g.members.length}: Σ ≥ ${fmtUsdtShort(this.minUsdt)} ${n(g.sum)} USDT` +
        ` · Preis ${p(g.pxMin)}–${p(g.pxMax)} (Ø ${groupDecimal(g.px.toFixed(s.priceDecimals))})` +
        ` · Zeit ${span(g.t0, g.t1)} ${zoneLabel(g.t0, displayZone())}` +
        ` · größte ${n(m.notional)} USDT @ ${p(m.avgPx)} ${hms(m.T)}` +
        `${g.members.some((x) => x.live) ? ' · enthält live' : ''} · ${LIQ_INCOMPLETE_NOTE}`
      );
    }
    const m = g.max;
    const qd = s.qtyDecimals;
    const filled =
      m.filled !== m.qty
        ? `${exactDecimal(m.filled, qd)} von ${exactDecimal(m.qty, qd)}`
        : exactDecimal(m.qty, qd);
    return (
      `Liquidation ${what}: ${groupDecimal(m.notional.toFixed(0))} USDT · Ø ${groupDecimal(String(m.avgPx))}` +
      ` · Order ${exactDecimal(m.px, s.priceDecimals)} · Menge ${filled} ${s.name.replace(/USDT$/, '')}` +
      ` · ${z(m.T)}${m.live ? ' · live' : ''} · ${LIQ_INCOMPLETE_NOTE}`
    );
  }

  /** Hover-Zusatz für einen Bar: Summen bzw. fehlende Aufzeichnung ('' = nichts). */
  barNote(tSec: number): string {
    if (!this.active) return '';
    const st = this.collect();
    const ms = tSec * 1000;
    const end = ms + this.host.tfSec() * 1000;
    const b = st.bands.find((x) => x.to > ms && x.from < end);
    if (b) return `Liquidationen: ${LIQ_REASON_TEXT[b.reason] ?? b.reason}`;
    const v = st.sums.get(tSec);
    if (!v || v[0] + v[1] <= 0) return '';
    return `Liq L ${fmtUsdtShort(v[0])} / S ${fmtUsdtShort(v[1])} USDT (Untergrenze)`;
  }
}

/** Dreieck um (cx, cy): ▼ (down) bzw. ▲, halbe Höhe ry, halbe Breite rx. */
function tri(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  down: boolean,
): void {
  const d = down ? 1 : -1;
  ctx.moveTo(cx - rx, cy - d * ry);
  ctx.lineTo(cx + rx, cy - d * ry);
  ctx.lineTo(cx, cy + d * ry);
  ctx.closePath();
}
