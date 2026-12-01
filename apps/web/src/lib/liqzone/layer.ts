// Ebene „Liq-Zonen (geschätzt)" (Etappe B2c, KONZEPT §13.14): Heatmap der geschätzten
// Liquidationszonen (Modell LZ1) als Pane-Primitive ganz unten (unter Kerzen/Footprint und unter den
// gemeldeten Liquidationen), Labels der stärksten offenen Zonen am rechten Rand (oben).
//
// Daten: Spalten je Hebelstufe vom Rechen-Worker (LiqZoneHub, worker-core.ts) im Zeilenraster D
// (Chart-Zeile, mindestens Modellraster G). Gewichte, Skala, Schwelle und Deckkraft wirken nur beim
// Zeichnen. Bild: je Bar zwei Pixelspalten – links der Zustand zu Beginn des Bars, rechts am Ende. Ein
// Band beginnt so in der Mitte der Kerze, in der die Positionen entstanden, und endet hart in der Mitte
// der Kerze, deren Low/High die Zeile berührt (Abräumen, LZ1 Regel 7). Gezeichnet wird über ImageData
// (einmal je Daten-/Einstellungsänderung) und drawImage je Frame (keine Rechtecke je Zelle), ohne
// Glättung: der weiche senkrechte Verlauf kommt allein aus dem Dreieckskern des Modells.
//
// „Jetzt" des Kerns ist processedTo (jüngster OI-Punkt mit allen Minuten davor). Danach zeigt die Ebene
// den Stand von processedTo, nur abgeräumt durch die Minuten danach (Blöcke + Live-Strom) – ehrlich
// gekennzeichnet (Linie „gerechnet bis", Legende).
import type {
  IChartApi,
  IPanePrimitive,
  ISeriesPrimitive,
  IPanePrimitivePaneView,
  IPrimitivePaneRenderer,
  PaneAttachedParameter,
  Time,
} from 'lightweight-charts';
import { LZ_DAY_MS, LZ_LEVELS, LZ_MINUTE_MS, LZ_NL, type LiveBar } from '@orderflow/core/browser';
import { logicalOfSec } from '../bigtrades/layer.ts';
import {
  BACKGROUND_RGB,
  BUY_RGB,
  GRADIENT_ALPHA_MAX,
  GRADIENT_ALPHA_MIN,
  SELL_RGB,
  VOLUME_RGB,
} from '../color.ts';
import { exactDecimal } from '../format.ts';
import { LIQ_LONG_COLOR, LIQ_SHORT_COLOR } from '../liq/model.ts';
import { displayZone, fmtShown, zoneLabel } from '../time-format.ts';
import type { BarItem, SymbolInfo } from '../types.ts';
import type { LiqZoneHub } from './hub.ts';
import {
  displayRowUnits,
  fpDampAlpha,
  glowLut,
  LQZ_DEFAULT,
  LQZ_NOTE,
  LQZ_REASON_TEXT,
  LUT_SIZE,
  lutIndex,
  normWeights,
  placeLabels,
  quantileLog,
  refHyst,
  topZones,
  zoneLabel as zoneLabelText,
  zonesOf,
  type LqzParams,
} from './model.ts';
import {
  LZ_BUDGET_ERROR,
  type LzOriginResult,
  type LzTailUpdate,
  type LzViewRequest,
  type LzViewResult,
  type LzViewStats,
} from './protocol.ts';

type Target = Parameters<IPrimitivePaneRenderer['draw']>[0];
type Scope = Parameters<Parameters<Target['useBitmapCoordinateSpace']>[0]>[0];
type Canvas2D = OffscreenCanvas | HTMLCanvasElement;
type Ctx2D = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

export interface LzHost {
  chart: IChartApi;
  apiBase: string;
  hub: LiqZoneHub;
  sym(): SymbolInfo | null;
  tfSec(): number;
  items(): readonly BarItem[];
  /** sichtbarer Bereich (Bar-Zeiten in s) */
  visibleTimeRange(): [number, number] | null;
  priceToY(price: number): number | null;
  coordinateToPrice(y: number): number | null;
  /** Zeilenhöhe des Charts (price_unit) */
  rowUnits(): number;
  gestureActive(): boolean;
  /** Live-Minuten des Live-Stroms (aufsteigend) oder null */
  liveMinutes(): readonly LiveBar[] | null;
  /**
   * Stand des Live-Stroms (ändert sich mit jeder Live-Nachricht); ohne: Fingerabdruck aus den Minuten.
   * Die Ebene holt liveMinutes() nur bei neuem Stand (Review M4: kein Sortieren je Frame).
   */
  liveRev?(): string | number;
  /** Breite der Tiefenleiste (CSS-px; 0 = aus) */
  depthWidth(): number;
  /** Footprint zeigt gerade Zahlen (Dämpfung in den Preisspannen der Bars) */
  footprintNumbers(): boolean;
  /** Blockgröße laut /symbols (limits.liqzones.blockDays) */
  blockDays(): number;
  /** Hover-Text neu bestimmen (Herkunft kam asynchron) */
  refreshHover(): void;
}

/** Höchstens so viele Bars bzw. Zeilen je Anfrage (Bildgröße ≤ 2·Bars × Zeilen). */
export const LQZ_MAX_BARS = 3000;
export const LQZ_MAX_ROWS = 1600;
/** Neue Anfrage höchstens so oft (ms) */
const REQ_MIN_MS = 200;
/** höchstens so viele Zellen für den Bezug (p99) je Bestimmung */
const LQZ_REF_SAMPLES = 120_000;
const LABEL_H = 15;
/** Herkunft (Hover) erst nach so langer Ruhe anfragen (ms), nur die jüngste (Review M3) */
const ORIGIN_DEBOUNCE_MS = 150;
/** Herkunft: höchstens so viele gemerkt; eine Anfrage ohne Antwort nach so langer Zeit vergessen */
const ORIGIN_CACHE = 256;
const ORIGIN_TIMEOUT_MS = 60_000;
/** Vorrat des Endstück-Bilds für neue Kerzen (Halbspalten, mindestens; sonst ein Viertel der Breite) */
const TAIL_RESERVE = 128;
/** gröbere Zeilen höchstens um diesen Faktor (Zellbudget, Review L1) */
const COARSEN_MAX = 64;
const BG = BACKGROUND_RGB;

let LUT32: Uint32Array | null = null;
function lut32(): Uint32Array {
  if (LUT32) return LUT32;
  const l = glowLut();
  const out = new Uint32Array(LUT_SIZE);
  const v = new DataView(new ArrayBuffer(4));
  for (let k = 0; k < LUT_SIZE; k++) {
    v.setUint8(0, l[4 * k]!);
    v.setUint8(1, l[4 * k + 1]!);
    v.setUint8(2, l[4 * k + 2]!);
    v.setUint8(3, l[4 * k + 3]!);
    out[k] = v.getUint32(0, true);
  }
  // ImageData ist RGBA in Speicherreihenfolge; Uint32 in Plattform-Endianness (überall little endian)
  return (LUT32 = out);
}

const dampCache = new Map<number, number>();
/** Dämpfung unter Footprint-Zahlen für eine Deckkraft (Prozent), siehe fpDampAlpha. */
export function dampFor(opacity: number): number {
  let d = dampCache.get(opacity);
  if (d === undefined) {
    d = fpDampAlpha(
      opacity / 100,
      [BUY_RGB, SELL_RGB, VOLUME_RGB],
      [GRADIENT_ALPHA_MIN, GRADIENT_ALPHA_MAX],
      [0xee, 0xf1, 0xf5],
      BG,
    );
    dampCache.set(opacity, d);
  }
  return d;
}

function makeCanvas(w: number, h: number): Canvas2D | null {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  if (typeof document !== 'undefined') {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  }
  return null;
}

export interface LqzReadout {
  available: boolean;
  enabled: boolean;
  /** off | loading | ok | error | unavailable | old (Server ohne Ankündigung) */
  state: 'off' | 'loading' | 'ok' | 'error' | 'unavailable' | 'old';
  /** gerechnet bis (ms) oder null */
  processedTo: number | null;
  /** „erklärt": modellierte offene Menge (gewichtet) / OI, je Seite */
  explainedL: number | null;
  explainedS: number | null;
  lb: number;
  hl: number;
  /** Zeilenhöhe der Darstellung (price_unit) und ob gröber/feiner als die Chart-Zeile */
  D: number;
  gridNote: string;
  /** Einschwingen sichtbar (erste W Tage ab Datenbeginn) */
  warmup: string;
  coverageNote: string;
  /** Bezug (Lots, gewichtet) und Zellen über der Schwelle */
  ref: number;
  error: string;
  stats: LzViewStats | null;
  /** Zeit bis zum ersten Bild (ms seit dem Einschalten) */
  firstMs: number | null;
  lastDrawMs: number;
  maxDrawMs: number;
  imageMs: number;
  /** gezeichnete Labels */
  labels: { side: 0 | 1; text: string; price: number; lo: number; hi: number; notional: number }[];
}

interface Img {
  key: string;
  canvas: Canvas2D;
  /** Halbspalten [j0, j1) dieses Bilds */
  j0: number;
  j1: number;
  /** Bildzeilen [y0, y0 + h) der Darstellung (0 = rowHi) */
  y0: number;
  h: number;
}

/**
 * Minuten nach processedTo (Blöcke, Nachträge, Live), aufsteigend, mit laufendem Minimum der Low-Zeile
 * und Maximum der High-Zeile (Raster G): Grundlage des Abräumens im Endstück.
 */
interface TailMin {
  key: string;
  t: number[];
  minLow: number[];
  maxHigh: number[];
}

/** Endstück-Bild mit Abräum-Halbspalte je Zeile (Review M4: nur ab der geänderten Minute neu). */
interface TailImg extends Img {
  ctx: Ctx2D;
  img: ImageData;
  px: Uint32Array;
  /** Minuten, aus denen das Bild entstand */
  tm: TailMin;
  /** je Endstück-Zeile: Bildzeile (−1 = außerhalb), gewichteter Wert, erste abgeräumte Halbspalte */
  ys: Int32Array;
  tv: Float64Array;
  jc: Int32Array;
  jFuture: number;
}

/** Erste Halbspalte j ≥ jTail mit τ_j ≥ x (τ_2c = τ_2c−1 = t0 + c·step). */
function jAtOrAfter(x: number, t0: number, step: number, jTail: number): number {
  return Math.max(jTail, 2 * Math.ceil((x - t0) / step) - 1);
}

/** Erster Index i mit a[i] ≤ r (a nicht steigend), sonst a.length. */
function firstAtMost(a: readonly number[], r: number): number {
  let lo = 0;
  let hi = a.length;
  while (lo < hi) {
    const m = (lo + hi) >>> 1;
    if (a[m]! <= r) hi = m;
    else lo = m + 1;
  }
  return lo;
}

/** Erster Index i mit a[i] ≥ r (a nicht fallend), sonst a.length. */
function firstAtLeast(a: readonly number[], r: number): number {
  let lo = 0;
  let hi = a.length;
  while (lo < hi) {
    const m = (lo + hi) >>> 1;
    if (a[m]! >= r) hi = m;
    else lo = m + 1;
  }
  return lo;
}

export class LiqZoneLayer implements IPanePrimitive<Time> {
  enabled = false;
  /**
   * Abräum-Ereignisse mitrechnen (Diagnose, Prüfung gegen den Kern über debugData()); sonst rechnet und
   * überträgt der Worker sie nicht (Review L7).
   */
  debugEvents = false;
  private susp = false;
  p: LqzParams = { ...LQZ_DEFAULT, lev: [...LQZ_DEFAULT.lev] };
  private w = normWeights(LQZ_DEFAULT.lev);
  private readonly host: LzHost;
  private id = 0;
  private seq = 0;
  private sentAt = 0;
  private sent: Omit<LzViewRequest, 'type' | 'id' | 'seq'> | null = null;
  private data: LzViewResult | null = null;
  /** gewichteter Wert je Zelle (Lots) */
  private wv = new Float32Array(0);
  private wvKey = '';
  private ref: number | null = null;
  private refBuf = new Float32Array(0);
  private refKey = '';
  private core: Img | null = null;
  private tail: TailImg | null = null;
  /** Ergebnis-Stand (zählt jedes neue Ergebnis) und Endstück-Nachträge dazu */
  private dataRev = 0;
  private tailExtra: LzTailUpdate[] = [];
  private tm: TailMin | null = null;
  private liveKey = '';
  private liveBars: readonly LiveBar[] | null = null;
  /** gröbere Zeilen (Vielfaches der Darstellungszeile) nach einem Zellbudget-Fehler */
  private coarsen = 1;
  private coarsenKey = '';
  /** je Stufe die kleinste Fläche (Bars × Zeilen), bei der das Zellbudget riss (Nachreview N6) */
  private readonly coarsenFail = new Map<number, number>();
  private viewActive = false;
  private requestUpdate: (() => void) | null = null;
  private readonly views: IPanePrimitivePaneView[];
  private enabledAt = 0;
  private firstMs: number | null = null;
  private error = '';
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private labelsOut: LqzReadout['labels'] = [];
  private labelKey = '';
  private labelBoxes: { x: number; y: number; w: number; side: 0 | 1; text: string; id: number }[] =
    [];
  private readonly origins = new Map<string, string>();
  private originPending = '';
  private originSentAt = 0;
  private originTimer: ReturnType<typeof setTimeout> | null = null;
  private originWant: { okey: string; side: 0 | 1; send: () => void } | null = null;
  onChange: (() => void) | null = null;
  lastDrawMs = 0;
  maxDrawMs = 0;
  imageMs = 0;
  /** tails: Endstück-Aufbauten, tailFull: davon Vollaufbauten (Nachreview M2) */
  readonly counters = { requests: 0, results: 0, images: 0, tails: 0, tailFull: 0, draws: 0 };
  /** Dauer des letzten Endstück-Aufbaus (ms) */
  tailMs = 0;
  /** letzter drawHeat-Durchgang hat Zellen gezeichnet (drawingCells) */
  private drewCells = false;

  constructor(host: LzHost) {
    this.host = host;
    const bottom: IPrimitivePaneRenderer = {
      draw: (t: Target) => t.useBitmapCoordinateSpace((s) => this.drawHeat(s)),
    };
    // Pane-Primitive zeichnen in lightweight-charts 5.3 vor allen Serien (zOrder wirkt dort nicht): genau
    // richtig für die Heatmap unter Kerzen/Footprint. Die Labels gehören ÜBER die Kerzen: eigene
    // Serien-Primitive (labelPrimitive) mit zOrder 'top' auf der oberen Zeichenfläche.
    this.views = [{ zOrder: () => 'bottom', renderer: () => bottom }];
  }

  /**
   * Labels am rechten Rand als Serien-Primitive (über Kerzen/Footprint); an beide Serien gehängt, es
   * zeichnet nur die gerade sichtbare (`active`).
   */
  labelPrimitive(active: () => boolean): ISeriesPrimitive<Time> {
    const r: IPrimitivePaneRenderer = {
      draw: (t: Target) =>
        t.useBitmapCoordinateSpace((s) => {
          if (active()) this.drawLabels(s);
        }),
    };
    const views: IPanePrimitivePaneView[] = [{ zOrder: () => 'top', renderer: () => r }];
    return {
      paneViews: () => views,
      attached: (p) => {
        this.labelUpdates.push(p.requestUpdate);
      },
    };
  }
  private readonly labelUpdates: (() => void)[] = [];
  /** rechtes Ende der Zonen im Ausschnitt (CSS-px; Spalte der Labels), aus drawHeat */
  private zoneEndX = Infinity;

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
    for (const u of this.labelUpdates) u();
  }

  /**
   * Labels erst unterhalb von `top` und oberhalb von Höhe − `bottom` (CSS-px der Pane): Legenden-Box
   * und Knopf „aktuell »" liegen über dem Chart.
   */
  private topInset = 0;
  private bottomInset = 0;
  setInsets(top: number, bottom: number): void {
    if (top === this.topInset && bottom === this.bottomInset) return;
    this.topInset = top;
    this.bottomInset = bottom;
    this.labelKey = '';
    this.redraw();
  }

  /** Server kündigt die Zonen an (`/symbols` liqZones.available) */
  available(): boolean {
    return !!this.host.sym()?.liqZones?.available;
  }

  /** In TPO ausgesetzt: die Sicht im Worker freigeben (Review M5), beim Fortsetzen neu anfragen. */
  get suspended(): boolean {
    return this.susp;
  }
  set suspended(v: boolean) {
    this.susp = v;
    if (v) this.releaseView();
  }

  private get on(): boolean {
    return this.enabled && !this.susp && this.available();
  }

  /**
   * Zeichnet die Ebene gerade Zellen (letzter Durchgang von drawHeat; nicht beim Laden, ohne Daten oder
   * Werte) – für Ebenen darüber (Profil lässt dann die Value-Area-Fläche weg, D1).
   */
  get drawingCells(): boolean {
    return this.on && this.drewCells;
  }

  /** Sicht im Worker beenden (Läufe abbrechen, keine Live-Prüfung mehr); nächste Anfrage neu. */
  private releaseView(): void {
    if (this.id && this.viewActive) this.host.hub.release(this.id);
    this.viewActive = false;
    this.sent = null;
    if (this.originTimer) clearTimeout(this.originTimer);
    this.originTimer = null;
    this.originWant = null;
  }

  /** Einstellungen übernehmen; nur W/H lösen ein Neurechnen aus (Gewichte, Skala … nur Zeichnen). */
  set(p: LqzParams): void {
    const was = this.enabled;
    this.enabled = p.on;
    this.p = { ...p, lev: [...p.lev] };
    this.w = normWeights(p.lev);
    if (p.on && !was) {
      this.enabledAt = performance.now();
      this.firstMs = null;
    }
    if (!p.on) this.releaseView();
    this.redraw();
    queueMicrotask(() => this.onChange?.());
  }

  resetForSymbol(): void {
    // alte Sicht freigeben (auch wenn das neue Symbol keine Zonen hat, Review M5)
    this.releaseView();
    this.data = null;
    this.core = null;
    this.tail = null;
    this.tm = null;
    this.tailExtra = [];
    this.ref = null;
    this.error = '';
    this.coarsen = 1;
    this.coarsenFail.clear();
    this.origins.clear();
    this.originPending = '';
    this.clearLabels();
    this.redraw();
  }

  destroy(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.originTimer) clearTimeout(this.originTimer);
    if (this.id) this.host.hub.unregister(this.id);
    this.id = 0;
    this.viewActive = false;
  }

  /** Labels verwerfen (Zeitrahmenwechsel, keine passenden Daten: nie alte Labels stehen lassen, L6). */
  private clearLabels(): void {
    this.labelPlan = [];
    this.labelsOut = [];
    this.labelBoxes = [];
    this.labelKey = '';
  }

  /** Neue Live-Minuten (Abräumen nach processedTo): nur das Endstück neu. */
  liveChanged(): void {
    if (this.on && this.data) this.redraw();
  }

  // ---------------------------------------------------------------- Bedarf und Anfrage

  private absBase(): string {
    const b = this.host.apiBase;
    if (/^https?:\/\//.test(b)) return b.replace(/\/$/, '');
    const origin = typeof location !== 'undefined' ? location.origin : 'http://localhost';
    return `${origin}${b}`.replace(/\/$/, '');
  }

  /** Datenbeginn: max(oiSince, dataFrom) */
  dataStart(): number | null {
    const s = this.host.sym();
    const z = s?.liqZones;
    if (!s || !z?.available || z.oiSince === null) return null;
    return Math.max(z.oiSince, s.dataFrom);
  }

  /** Gewünschte Sicht für den aktuellen Ausschnitt (mit Rand) oder null. */
  private want(H: number): Omit<LzViewRequest, 'type' | 'id' | 'seq'> | null {
    const s = this.host.sym();
    const vis = this.host.visibleTimeRange();
    const ds = this.dataStart();
    if (!s || !vis || ds === null || !s.liqZones) return null;
    const tf = this.host.tfSec();
    const step = tf * 1000;
    const G = s.liqZones.gridUnits;
    // gröbere Zeilen gelten nur für den Zeitrahmen und die Chart-Zeile, bei denen das Budget riss
    const ck = `${this.host.tfSec()}|${this.host.rowUnits()}`;
    if (ck !== this.coarsenKey) {
      this.coarsenKey = ck;
      this.coarsen = 1;
      this.coarsenFail.clear();
    }
    const D1 = displayRowUnits(this.host.rowUnits(), G).D;
    const pd = 10 ** s.priceDecimals;
    const pTop = this.host.coordinateToPrice(0);
    const pBot = this.host.coordinateToPrice(H);
    if (pTop === null || pBot === null) return null;
    const hi = Math.max(pTop, pBot) * pd;
    const lo = Math.min(pTop, pBot) * pd;
    const h = hi - lo;
    // Zeilen: sichtbar ± eine Höhe (begrenzt)
    const rowsFor = (D: number): [number, number] => {
      let m = h;
      while (m > 0 && (hi - lo + 2 * m) / D > LQZ_MAX_ROWS) m /= 2;
      const rowLo = Math.max(0, Math.floor((lo - m) / D));
      return [rowLo, Math.max(rowLo, Math.floor((hi + m) / D))];
    };
    // Zeit: sichtbar ± halbe Breite (begrenzt)
    const a = Math.floor(vis[0] / tf) * tf;
    const b = Math.ceil(vis[1] / tf) * tf;
    let mt = Math.ceil((b - a) / tf / 2) * tf;
    while (mt > 0 && (b - a + 2 * mt) / tf > LQZ_MAX_BARS) mt = Math.floor(mt / tf / 2) * tf;
    const from = Math.max(Math.floor(ds / step) * step, (a - mt) * 1000);
    const to = Math.max(from + step, (b + mt + tf) * 1000);
    // wieder feiner (Nachreview N6), wenn die Fläche (Bars × Zeilen) höchstens die Hälfte der Fläche ist,
    // bei der diese Stufe das Budget riss: ein Faktor 2 Abstand, kein Pendeln an der Grenze
    while (this.coarsen > 1) {
      const finer = this.coarsen / 2;
      const fail = this.coarsenFail.get(finer);
      const [r0, r1] = rowsFor(D1 * finer);
      if (fail === undefined || 2 * (r1 - r0 + 1) * ((to - from) / step) > fail) break;
      this.coarsen = finer;
    }
    const D = D1 * this.coarsen;
    const [rowLo, rowHi] = rowsFor(D);
    return {
      base: this.absBase(),
      meta: {
        sym: s.name,
        tickRefUnits: s.tickRefUnits,
        gridUnits: G,
        dataStart: ds,
        blockDays: this.host.blockDays(),
      },
      lb: this.p.lb,
      hl: this.p.hl,
      from,
      to,
      step,
      D,
      rowLo,
      rowHi,
      ...(this.debugEvents ? { events: true } : {}),
    };
  }

  /** Deckt die geladene (bzw. angefragte) Sicht den sichtbaren Teil von `w`? */
  private covers(
    have: Omit<LzViewRequest, 'type' | 'id' | 'seq'> | null,
    w: Omit<LzViewRequest, 'type' | 'id' | 'seq'>,
    visFrom: number,
    visTo: number,
    rowsVis: [number, number],
  ): boolean {
    if (!have) return false;
    if (
      have.meta.sym !== w.meta.sym ||
      have.lb !== w.lb ||
      have.hl !== w.hl ||
      have.step !== w.step ||
      have.D !== w.D ||
      have.meta.dataStart !== w.meta.dataStart ||
      !!have.events !== !!w.events
    )
      return false;
    if (rowsVis[0] < have.rowLo || rowsVis[1] > have.rowHi) return false;
    if (visFrom < have.from && have.from > w.from) return false;
    const now = Date.now();
    if (Math.min(visTo, now) > have.to) return false;
    return true;
  }

  private request(H: number): void {
    if (!this.on) return;
    const w = this.want(H);
    if (!w) return;
    const vis = this.host.visibleTimeRange()!;
    const pd = 10 ** this.host.sym()!.priceDecimals;
    const pTop = this.host.coordinateToPrice(0) ?? 0;
    const pBot = this.host.coordinateToPrice(H) ?? 0;
    const rv: [number, number] = [
      Math.floor((Math.min(pTop, pBot) * pd) / w.D),
      Math.floor((Math.max(pTop, pBot) * pd) / w.D),
    ];
    const visFrom = vis[0] * 1000;
    const visTo = (vis[1] + this.host.tfSec()) * 1000;
    if (this.covers(this.sent, w, visFrom, visTo, rv)) return;
    const now = performance.now();
    if (now - this.sentAt < REQ_MIN_MS) {
      if (!this.retryTimer)
        this.retryTimer = setTimeout(
          () => {
            this.retryTimer = null;
            this.redraw();
          },
          REQ_MIN_MS - (now - this.sentAt) + 5,
        );
      return;
    }
    if (!this.id) this.id = this.host.hub.register((r) => this.onResult(r));
    this.sentAt = now;
    this.sent = w;
    this.viewActive = true;
    this.counters.requests++;
    this.host.hub.view({ id: this.id, seq: ++this.seq, ...w });
    queueMicrotask(() => this.onChange?.());
  }

  private onResult(r: LzViewResult | LzTailUpdate): void {
    if (r.seq !== this.seq) return;
    if (r.type === 'tail') {
      // Endstück-Nachtrag (neue Minuten ohne Neurechnung) zu genau diesem Ergebnis
      if (this.data && this.data.seq === r.seq) {
        this.tailExtra.push(r);
        this.redraw();
      }
      return;
    }
    this.counters.results++;
    if (r.error === LZ_BUDGET_ERROR && this.coarsen < COARSEN_MAX) {
      // zu viele Zellen: mit gröberen Zeilen neu anfragen (Review L1); die Fläche merken, damit die
      // Ebene beim Zurückzoomen wieder feiner wird (Nachreview N6)
      const q = this.sent ?? r.req;
      const area = (q.rowHi - q.rowLo + 1) * Math.round((q.to - q.from) / q.step);
      const f = this.coarsenFail.get(this.coarsen);
      if (f === undefined || area < f) this.coarsenFail.set(this.coarsen, area);
      this.coarsen *= 2;
      this.sent = null;
      this.sentAt = 0;
      this.redraw();
      return;
    }
    this.error = r.error;
    if (r.error && r.nCols === 0 && this.data && this.data.key === r.key) {
      // Fehler beim Nachladen: alten Stand behalten
    } else {
      const prev = this.data;
      this.data = r;
      this.dataRev++;
      this.tailExtra = [];
      this.extendWeighted(prev, r);
      this.core = null;
      this.tail = null;
      this.labelKey = '';
    }
    this.redraw();
    queueMicrotask(() => this.onChange?.());
  }

  // ---------------------------------------------------------------- Werte

  private wvFor(from: number, d: LzViewResult, wv: Float32Array): void {
    const w = this.w;
    for (let i = from; i < d.rows.length; i++) {
      let s = 0;
      for (let l = 0; l < LZ_NL; l++) s += w[l]! * d.q[i * LZ_NL + l]!;
      wv[i] = s;
    }
  }

  /**
   * Am Live-Rand weitergerechnet (gleiche Anfrage, nur Spalten hinten dazu): die Gewichtung der alten
   * Zellen übernehmen, nur die neuen rechnen (Review L1).
   */
  private extendWeighted(prev: LzViewResult | null, r: LzViewResult): void {
    const lev = this.p.lev.join(',');
    const same =
      prev !== null &&
      this.wvKey ===
        `${prev.seq}|${prev.key}|${lev}|${prev.nCols}|${prev.rows.length}|${prev.processedTo}` &&
      prev.seq === r.seq &&
      prev.key === r.key &&
      r.stats.continued &&
      r.stats.chain === prev.stats.chain &&
      r.nCols >= prev.nCols &&
      r.rows.length >= prev.rows.length &&
      prev.nCols > 0 &&
      r.off[2 * prev.nCols] === prev.off[2 * prev.nCols];
    if (!same) {
      this.wvKey = '';
      return;
    }
    const wv = new Float32Array(r.rows.length);
    // die letzte alte Spalte kann sich nicht ändern (Spalten entstehen nur hinten), Zellen davor gleich
    const n0 = prev.off[2 * prev.nCols]!;
    wv.set(this.wv.subarray(0, n0));
    this.wvFor(n0, r, wv);
    this.wv = wv;
    this.wvKey = `${r.seq}|${r.key}|${lev}|${r.nCols}|${r.rows.length}|${r.processedTo}`;
  }

  private weighted(): Float32Array {
    const d = this.data!;
    const key = `${d.seq}|${d.key}|${this.p.lev.join(',')}|${d.nCols}|${d.rows.length}|${d.processedTo}`;
    if (key === this.wvKey) return this.wv;
    const wv = new Float32Array(d.rows.length);
    this.wvFor(0, d, wv);
    this.wv = wv;
    this.wvKey = key;
    this.core = null;
    this.tail = null;
    this.labelKey = '';
    return wv;
  }

  /** Live-Minuten nur bei neuem Stand holen (kein Sortieren je Frame). */
  private live(): readonly LiveBar[] | null {
    const rev = this.host.liveRev?.();
    if (rev !== undefined) {
      const k = `${rev}`;
      if (k !== this.liveKey) {
        this.liveKey = k;
        this.liveBars = this.host.liveMinutes();
      }
      return this.liveBars;
    }
    const b = this.host.liveMinutes();
    const x = b?.[b.length - 1];
    this.liveKey = b ? `${b.length}|${x?.ts}|${x?.low}|${x?.high}|${x?.buyQ}|${x?.sellQ}` : '-';
    return b;
  }

  /**
   * Abräumen nach processedTo: Minuten (Blöcke, Nachträge, Live) ab processedTo, aufsteigend, mit
   * laufendem Min/Max; zwischengespeichert je Datenstand (Review M4).
   */
  private tailMinutes(): TailMin {
    const d = this.data!;
    const live = this.live();
    const key = `${this.dataRev}|${this.tailExtra.length}|${this.liveKey}`;
    if (this.tm?.key === key) return this.tm;
    const pt = d.processedTo;
    const G = d.req.meta.gridUnits;
    const m = new Map<number, [number, number]>();
    for (let i = 0; i < d.tailT.length; i++) m.set(d.tailT[i]!, [d.tailLo[i]!, d.tailHi[i]!]);
    // Nachträge ersetzen ihren Bereich [from, to)
    for (const x of this.tailExtra) {
      for (const t of [...m.keys()]) if (t >= x.from && t < x.to) m.delete(t);
      for (let i = 0; i < x.t.length; i++) if (x.t[i]! >= pt) m.set(x.t[i]!, [x.lo[i]!, x.hi[i]!]);
    }
    if (live)
      for (const b of live)
        if (b.ts >= pt && b.buyQ + b.sellQ > 0 && !m.has(b.ts)) m.set(b.ts, [b.low, b.high]);
    const t = [...m.keys()].sort((a, b) => a - b);
    const minLow: number[] = new Array<number>(t.length);
    const maxHigh: number[] = new Array<number>(t.length);
    let a = Infinity;
    let b = -Infinity;
    for (let i = 0; i < t.length; i++) {
      const v = m.get(t[i]!)!;
      a = Math.min(a, Math.floor(v[0] / G));
      b = Math.max(b, Math.floor(v[1] / G));
      minLow[i] = a;
      maxHigh[i] = b;
    }
    this.tm = { key, t, minLow, maxHigh };
    return this.tm;
  }

  /** Abräumgrenzen zum Zeitpunkt τ: Long-Zeilen ≥ lowRow und Short-Zeilen ≤ highRow sind abgeräumt. */
  private clearAt(tau: number): { lowRow: number; highRow: number } {
    const tm = this.tailMinutes();
    // Minuten vollständig vor τ (in der Zukunft: alle bekannten)
    let n = tm.t.length;
    if (!(tau > Date.now())) n = firstAtLeast(tm.t, tau - LZ_MINUTE_MS + 1);
    return n > 0
      ? { lowRow: tm.minLow[n - 1]!, highRow: tm.maxHigh[n - 1]! }
      : { lowRow: Infinity, highRow: -Infinity };
  }

  /**
   * Werte der Darstellungszeilen [rowLo, rowHi] einer Halbspalte j (Zustand zum Zeitpunkt τ) je Seite:
   * Kernspalte bei τ ≤ processedTo, sonst Stand bei processedTo abgeräumt durch die Minuten < τ (bzw.
   * alle bekannten Minuten, wenn τ in der Zukunft liegt). q: optional Mengen je Stufe (Hover).
   */
  private tau(j: number): number {
    const d = this.data!;
    return d.t0 + (Math.floor(j / 2) + (j % 2)) * d.req.step;
  }

  // ---------------------------------------------------------------- Bilder

  private buildCore(jTail: number, wv: Float32Array, ref: number): void {
    const d = this.data!;
    const h = d.req.rowHi - d.req.rowLo + 1;
    const key = `${this.wvKey}|${ref}|${this.p.scale}|${this.p.min}|${jTail}`;
    if (this.core?.key === key) return;
    const t0 = performance.now();
    const W = Math.max(1, jTail);
    const cv =
      this.core && this.core.canvas.width === W && this.core.canvas.height === h
        ? this.core.canvas
        : makeCanvas(W, h);
    if (!cv) return;
    const ctx = cv.getContext('2d') as Ctx2D | null;
    if (!ctx) return;
    const img = ctx.createImageData(W, h);
    const px = new Uint32Array(img.data.buffer);
    const L = lut32();
    const thr = this.p.min / 100;
    // je Zeile Long + Short (beide in einer Zeile nur nahe am Kurs bei groben Zeilen)
    const acc = new Float64Array(h);
    const touched: number[] = [];
    for (let c = 0; c < d.nCols; c++) {
      const j0 = 2 * c - 1;
      const j1 = 2 * c;
      if (j0 >= jTail) break;
      touched.length = 0;
      for (let i = d.off[2 * c]!; i < d.off[2 * c + 2]!; i++) {
        const y = d.req.rowHi - d.rows[i]!;
        if (y < 0 || y >= h) continue;
        if (acc[y] === 0) touched.push(y);
        acc[y] = acc[y]! + wv[i]!;
      }
      for (const y of touched) {
        const k = lutIndex(acc[y]!, ref, this.p.scale, thr);
        acc[y] = 0;
        if (k < 0) continue;
        const v = L[k]!;
        if (j0 >= 0) px[y * W + j0] = v;
        if (j1 < jTail) px[y * W + j1] = v;
      }
    }
    ctx.putImageData(img, 0, 0);
    this.core = { key, canvas: cv, j0: 0, j1: jTail, y0: 0, h };
    this.counters.images++;
    this.imageMs = performance.now() - t0;
  }

  /**
   * Endstück ab jTail: Stand bei processedTo, abgeräumt durch die Minuten danach. Je Zeile die erste
   * abgeräumte Halbspalte (laufendes Min/Max, Binärsuche); das Bild wird zeilenweise in Läufen gefüllt.
   * Ändern sich nur die jüngsten Minuten (neues Hoch/Tief, neue Minute), nur ab der Halbspalte der ersten
   * geänderten Minute neu (Review M4). Eine neue Kerze (jEnd wächst, jFuture rückt) erweitert das Bild
   * nach rechts: die Leinwand hat Vorrat (TAIL_RESERVE), gemalt wird nur ab der ersten betroffenen
   * Halbspalte (Nachreview M2: vorher jede Minute ein Vollaufbau).
   */
  private buildTail(jTail: number, jEnd: number, ref: number): void {
    const d = this.data!;
    if (jEnd <= jTail) {
      this.tail = null;
      return;
    }
    const tm = this.tailMinutes();
    const step = d.req.step;
    const wallNow = Date.now();
    // erste Halbspalte in der Zukunft (τ > jetzt): dort zählen alle bekannten Minuten
    const jFuture = Math.max(jTail, 2 * (Math.floor((wallNow - d.t0) / step) + 1) - 1);
    // Bild-Schlüssel ohne jEnd/jFuture: die ändern sich mit jeder Kerze (Erweiterung statt Neuaufbau)
    const geo = `${this.dataRev}|${this.p.lev.join(',')}|${ref}|${this.p.scale}|${this.p.min}|${jTail}`;
    const t = this.tail;
    if (t && t.key === geo && t.tm === tm && t.j1 === jEnd && t.jFuture === jFuture) return;
    const t0 = performance.now();
    const G = d.req.meta.gridUnits;
    const k = d.req.D / G;
    const h = d.req.rowHi - d.req.rowLo + 1;
    const n = d.tailRows.length;
    const jOfAt = (i: number, a: TailMin, jF: number, jE: number) =>
      i >= a.t.length ? jE : Math.min(jF, jAtOrAfter(a.t[i]! + LZ_MINUTE_MS, d.t0, step, jTail));
    const jOf = (i: number) => jOfAt(i, tm, jFuture, jEnd);
    const clearJ = (row: number, side: number) =>
      side === 0 ? jOf(firstAtMost(tm.minLow, row)) : jOf(firstAtLeast(tm.maxHigh, row));
    let img: TailImg;
    let ja: number;
    if (t && t.key === geo && jEnd - t.j0 <= t.canvas.width) {
      // gleiche Zeilen und Werte: nur ab der ersten betroffenen Halbspalte neu
      let i0 = 0;
      const a = t.tm;
      if (a !== tm) {
        const m = Math.min(a.t.length, tm.t.length);
        while (
          i0 < m &&
          a.t[i0] === tm.t[i0] &&
          a.minLow[i0] === tm.minLow[i0] &&
          a.maxHigh[i0] === tm.maxHigh[i0]
        )
          i0++;
      } else i0 = tm.t.length;
      // frühere bzw. neue Halbspalte der ersten geänderten Minute (eine kann auch wegfallen)
      ja = Math.min(jOf(i0), jOfAt(i0, a, t.jFuture, t.j1));
      // Rand der Zukunft verschoben: Zeilen, die dort abgeräumt wurden, ab dem früheren Rand neu
      if (jFuture !== t.jFuture) ja = Math.min(ja, t.jFuture, jFuture);
      // neue Kerze: Halbspalten ab dem alten Ende (bzw. geschrumpft: nur das Ende verschieben)
      ja = Math.min(ja, t.j1, jEnd);
      img = t;
      for (let i = 0; i < n; i++)
        if (img.ys[i]! >= 0 && img.jc[i]! >= ja) img.jc[i] = clearJ(d.tailRows[i]!, d.tailSide[i]!);
      img.tm = tm;
      img.j1 = jEnd;
      img.jFuture = jFuture;
    } else {
      // ganz neu: Zeilen, Werte, Bildband nur über Zeilen mit Endstück-Werten
      const ys = new Int32Array(n);
      const tv = new Float64Array(n);
      const jc = new Int32Array(n);
      let yMin = h;
      let yMax = -1;
      for (let i = 0; i < n; i++) {
        const y = d.req.rowHi - Math.floor(d.tailRows[i]! / k);
        let x = 0;
        for (let l = 0; l < LZ_NL; l++) x += this.w[l]! * d.tailQ[i * LZ_NL + l]!;
        if (y < 0 || y >= h || !(x > 0)) {
          ys[i] = -1;
          continue;
        }
        ys[i] = y;
        tv[i] = x;
        jc[i] = clearJ(d.tailRows[i]!, d.tailSide[i]!);
        yMin = Math.min(yMin, y);
        yMax = Math.max(yMax, y);
      }
      if (yMax < 0) {
        this.tail = null;
        return;
      }
      const W = jEnd - jTail;
      // Vorrat für neue Kerzen (je Kerze 2 Halbspalten)
      const cap = W + Math.max(TAIL_RESERVE, Math.ceil(W / 4));
      const hb = yMax - yMin + 1;
      const cv = makeCanvas(cap, hb);
      if (!cv) return;
      const ctx = cv.getContext('2d') as Ctx2D | null;
      if (!ctx) return;
      const im = ctx.createImageData(cap, hb);
      img = {
        key: geo,
        canvas: cv,
        ctx,
        img: im,
        px: new Uint32Array(im.data.buffer),
        j0: jTail,
        j1: jEnd,
        y0: yMin,
        h: hb,
        tm,
        ys,
        tv,
        jc,
        jFuture,
      };
      ja = jTail;
      this.counters.tailFull++;
    }
    if (ja < jEnd) this.paintTail(img, ja, ref);
    this.tail = img;
    this.counters.tails++;
    this.tailMs = performance.now() - t0;
  }

  /** Halbspalten [ja, j1) des Endstücks malen: je Bildzeile Läufe gleichen Werts (Abräumen = Stufe). */
  private paintTail(img: TailImg, ja: number, ref: number): void {
    const L = lut32();
    const thr = this.p.min / 100;
    const W = img.canvas.width;
    const hb = img.h;
    const alive = new Float64Array(hb);
    const aliveN = new Int32Array(hb);
    // Ereignisse (Abräumen) in (ja, j1) nach Halbspalte sortiert (Zählsortierung)
    const cnt = new Int32Array(img.j1 - ja + 1);
    const n = img.ys.length;
    for (let i = 0; i < n; i++) {
      const y = img.ys[i]!;
      if (y < 0) continue;
      const jc = img.jc[i]!;
      if (jc <= ja) continue;
      alive[y - img.y0] = alive[y - img.y0]! + img.tv[i]!;
      aliveN[y - img.y0]!++;
      if (jc < img.j1) cnt[jc - ja + 1]!++;
    }
    for (let j = 1; j < cnt.length; j++) cnt[j] = cnt[j]! + cnt[j - 1]!;
    const ev = new Int32Array(cnt[cnt.length - 1]!);
    const pos = cnt.slice();
    for (let i = 0; i < n; i++) {
      const y = img.ys[i]!;
      const jc = img.jc[i]!;
      if (y < 0 || jc <= ja || jc >= img.j1) continue;
      ev[pos[jc - ja]!++] = i;
    }
    const color = (y: number) => {
      if (aliveN[y] === 0) return 0;
      const q = lutIndex(alive[y]!, ref, this.p.scale, thr);
      return q >= 0 ? L[q]! : 0;
    };
    const seg = new Int32Array(hb).fill(ja);
    const col = new Uint32Array(hb);
    for (let y = 0; y < hb; y++) col[y] = color(y);
    const px = img.px;
    for (let e = 0; e < ev.length; e++) {
      const i = ev[e]!;
      const y = img.ys[i]! - img.y0;
      const j = img.jc[i]!;
      if (j > seg[y]!) px.fill(col[y]!, y * W + seg[y]! - img.j0, y * W + j - img.j0);
      seg[y] = j;
      alive[y] = alive[y]! - img.tv[i]!;
      aliveN[y]!--;
      col[y] = color(y);
    }
    for (let y = 0; y < hb; y++)
      if (img.j1 > seg[y]!) px.fill(col[y]!, y * W + seg[y]! - img.j0, y * W + img.j1 - img.j0);
    img.ctx.putImageData(img.img, 0, 0, ja - img.j0, 0, img.j1 - ja, hb);
  }

  /** Bezug: p99 der Zellen im sichtbaren Ausschnitt (Hysterese 15 %). */
  private updateRef(wv: Float32Array, cFrom: number, cTo: number, rv: [number, number]): number {
    const d = this.data!;
    const key = `${this.wvKey}|${cFrom}|${cTo}|${rv[0]}|${rv[1]}`;
    if (key === this.refKey && this.ref !== null) return this.ref;
    this.refKey = key;
    // Zellen im Ausschnitt; bei sehr vielen jede k-te Spalte (p99 bleibt, Kosten je Frame klein)
    const c0 = Math.max(0, cFrom);
    const c1 = Math.min(d.nCols, cTo + 1);
    const cells = c1 > c0 ? d.off[2 * c1]! - d.off[2 * c0]! : 0;
    const stride = Math.max(1, Math.ceil(cells / LQZ_REF_SAMPLES));
    if (this.refBuf.length < Math.min(cells, LQZ_REF_SAMPLES * 2))
      this.refBuf = new Float32Array(Math.min(cells, LQZ_REF_SAMPLES * 2));
    const buf = this.refBuf;
    let n = 0;
    for (let c = c0; c < c1; c += stride)
      for (let i = d.off[2 * c]!; i < d.off[2 * c + 2]! && n < buf.length; i++) {
        const r = d.rows[i]!;
        if (r >= rv[0] && r <= rv[1]) buf[n++] = wv[i]!;
      }
    const vals: number[] = [];
    // ohne Kernspalten im Ausschnitt (nur Endstück): Stand bei processedTo (Review L4: nur dann)
    if (n === 0 && d.tailRows.length > 0) {
      const G = this.host.sym()!.liqZones!.gridUnits;
      const k = d.req.D / G;
      const m = new Map<number, number>();
      for (let i = 0; i < d.tailRows.length; i++) {
        const dr = Math.floor(d.tailRows[i]! / k);
        if (dr < rv[0] || dr > rv[1]) continue;
        let x = 0;
        for (let l = 0; l < LZ_NL; l++) x += this.w[l]! * d.tailQ[i * LZ_NL + l]!;
        m.set(dr, (m.get(dr) ?? 0) + x);
      }
      vals.push(...m.values());
    }
    const p = n > 0 ? quantileLog(buf, n) : quantileLog(vals, vals.length);
    this.ref = refHyst(this.ref, p);
    return this.ref;
  }

  // ---------------------------------------------------------------- Zeichnen

  private xMap(): { x0: number; bs: number } | null {
    const ts = this.host.chart.timeScale();
    const x0 = ts.logicalToCoordinate(0 as never);
    const x1 = ts.logicalToCoordinate(1 as never);
    if (x0 === null || x1 === null) return null;
    return { x0, bs: x1 - x0 };
  }

  private drawHeat(scope: Scope): void {
    this.drewCells = false;
    if (!this.on) {
      // aus, ausgesetzt oder Symbol ohne Zonen: Sicht im Worker freigeben (Review M5)
      if (this.viewActive) this.releaseView();
      this.clearLabels();
      return;
    }
    const t0 = performance.now();
    const Hm = scope.mediaSize.height;
    const Wm = scope.mediaSize.width;
    if (!this.host.gestureActive() || performance.now() - this.sentAt > 300) this.request(Hm);
    const d = this.data;
    const s = this.host.sym();
    const items = this.host.items();
    const xm = this.xMap();
    // keine passenden Daten (Symbol-/Zeitrahmenwechsel): auch keine alten Labels (Review L6)
    if (
      !d ||
      !s ||
      !xm ||
      items.length === 0 ||
      d.req.meta.sym !== s.name ||
      d.req.step !== this.host.tfSec() * 1000
    ) {
      this.clearLabels();
      return;
    }
    const ctx = scope.context;
    const hpr = scope.horizontalPixelRatio;
    const vpr = scope.verticalPixelRatio;
    const tfSec = this.host.tfSec();
    const step = d.req.step;
    const pd = 10 ** s.priceDecimals;
    const D = d.req.D;
    // sichtbare Bars (mit einem Bar Rand)
    const vis = this.host.visibleTimeRange();
    if (!vis) {
      this.clearLabels();
      return;
    }
    const nb = Math.max(0, Math.round((d.req.to - d.t0) / step));
    const wallNow = Date.now();
    const lastBar = Math.min(nb - 1, Math.floor((wallNow - d.t0) / step));
    const iA = Math.max(0, Math.floor((vis[0] * 1000 - d.t0) / step) - 1);
    const iZ = Math.min(lastBar, Math.ceil((vis[1] * 1000 - d.t0) / step) + 1);
    if (iZ < iA) {
      this.clearLabels();
      return;
    }
    const wv = this.weighted();
    // Grenze Kern/Endstück: erste Halbspalte mit τ > processedTo bzw. ohne Kernspalte (Spalte von j
    // ist ⌊j/2⌋ + j mod 2, nicht fallend: erste Halbspalte mit Spalte ≥ X ist 2X − 1)
    const pt = Number.isNaN(d.processedTo) ? d.t0 - 1 : d.processedTo;
    const firstCol = (X: number) => (X <= 0 ? 0 : 2 * X - 1);
    const jTail = Math.min(2 * nb, firstCol(Math.floor((pt - d.t0) / step) + 1), firstCol(d.nCols));
    const jEnd = 2 * (lastBar + 1);
    // Bezug aus dem sichtbaren Ausschnitt
    const pTop = this.host.coordinateToPrice(0);
    const pBot = this.host.coordinateToPrice(Hm);
    if (pTop === null || pBot === null) return;
    const rv: [number, number] = [
      Math.floor((Math.min(pTop, pBot) * pd) / D),
      Math.floor((Math.max(pTop, pBot) * pd) / D),
    ];
    const ref = this.updateRef(wv, iA, iZ + 1, rv);
    if (!(ref > 0)) {
      this.clearLabels();
      return;
    }
    this.buildCore(jTail, wv, ref);
    if (!Number.isNaN(d.processedTo)) this.buildTail(jTail, jEnd, ref);
    // senkrecht: Bild-Zeile 0 = rowHi (oben)
    const yTop = this.host.priceToY(((d.req.rowHi + 1) * D) / pd);
    const yBot = this.host.priceToY((d.req.rowLo * D) / pd);
    if (yTop === null || yBot === null) return;
    ctx.save();
    ctx.imageSmoothingEnabled = false;
    ctx.globalAlpha = this.p.opacity / 100;
    // waagrecht: zusammenhängende Läufe von Bars (Lücken in den Items haben keine Breite)
    const runs: [number, number, number][] = []; // [i0, i1, logical(i0)]
    let r0 = -1;
    let l0 = 0;
    let prevL = 0;
    for (let i = iA; i <= iZ; i++) {
      const L = logicalOfSec(items, (d.t0 + i * step) / 1000, tfSec);
      if (r0 >= 0 && L === prevL + 1) {
        prevL = L;
        continue;
      }
      if (r0 >= 0) runs.push([r0, i - 1, l0]);
      // gleiche logische Stelle wie der Vorgänger (Bar ohne Item): überspringen
      if (r0 >= 0 && L === prevL) {
        r0 = -1;
        continue;
      }
      r0 = i;
      l0 = L;
      prevL = L;
    }
    if (r0 >= 0) runs.push([r0, iZ, l0]);
    const dy = Math.round(yTop * vpr);
    const dh = Math.round(yBot * vpr) - dy;
    for (const [i0, i1, L0] of runs) {
      const xl = xm.x0 + L0 * xm.bs - xm.bs / 2;
      for (const im of [this.core, this.tail]) {
        if (!im) continue;
        const a = Math.max(2 * i0, im.j0);
        const z = Math.min(2 * i1 + 2, im.j1);
        if (z <= a) continue;
        const x = xl + ((a - 2 * i0) * xm.bs) / 2;
        const w = ((z - a) * xm.bs) / 2;
        const X = Math.round(x * hpr);
        const Wd = Math.round((x + w) * hpr) - X;
        if (Wd <= 0) continue;
        // Bildband [y0, y0 + h) der Darstellungszeilen (Endstück: nur Zeilen mit Werten)
        const rowsAll = d.req.rowHi - d.req.rowLo + 1;
        const yb = dy + Math.round((im.y0 / rowsAll) * dh);
        const hbPx = dy + Math.round(((im.y0 + im.h) / rowsAll) * dh) - yb;
        ctx.drawImage(im.canvas, a - im.j0, 0, z - a, im.h, X, yb, Wd, hbPx);
        this.drewCells = true;
      }
    }
    ctx.globalAlpha = 1;
    // Dämpfung unter Footprint-Zahlen (Kontrast der Zellschrift ≥ 4,5 : 1, test/liqzone.test.ts)
    if (this.host.footprintNumbers()) {
      const damp = dampFor(this.p.opacity);
      if (damp > 0) {
        ctx.fillStyle = `rgba(${BG[0]},${BG[1]},${BG[2]},${damp})`;
        ctx.beginPath();
        const first = Math.max(0, Math.floor(logicalOfSec(items, vis[0], tfSec)) - 1);
        for (let k = first; k < items.length; k++) {
          const it = items[k]!;
          if (it.time > vis[1] + tfSec) break;
          const xa = xm.x0 + k * xm.bs - xm.bs / 2;
          const ya = this.host.priceToY(it.high);
          const yb = this.host.priceToY(it.low);
          if (ya === null || yb === null) continue;
          ctx.rect(
            Math.round(xa * hpr),
            Math.round(ya * vpr) - 1,
            Math.round(xm.bs * hpr),
            Math.round((yb - ya) * vpr) + 2,
          );
        }
        ctx.fill();
      }
    }
    // Einschwingen (erste W Tage ab Datenbeginn) und Abdeckung
    const xOfMs = (ms: number) =>
      xm.x0 + logicalOfSec(items, Math.floor(ms / 1000 / tfSec) * tfSec, tfSec) * xm.bs - xm.bs / 2;
    const ds = d.req.meta.dataStart;
    const warmEnd = Math.floor(ds / LZ_DAY_MS) * LZ_DAY_MS + d.req.lb * LZ_DAY_MS;
    const H = scope.bitmapSize.height;
    ctx.font = `${Math.round(10 * vpr)}px system-ui, sans-serif`;
    ctx.textBaseline = 'top';
    if (warmEnd > vis[0] * 1000) {
      const a = Math.max(-10, xOfMs(ds));
      const z = Math.min(Wm + 10, xOfMs(warmEnd));
      if (z > a) {
        this.hatch(ctx, a * hpr, 0, (z - a) * hpr, H, 'rgba(176, 142, 224, 0.16)', 10 * hpr);
        const t = `Liq-Zonen: Einschwingen (erste ${d.req.lb} Tage ab Datenbeginn)`;
        if ((z - a) * hpr > ctx.measureText(t).width + 12 * hpr) {
          ctx.fillStyle = 'rgba(190, 160, 235, 0.85)';
          // rechts vom Logo der Bibliothek unten links
          ctx.fillText(t, Math.max(a, 60) * hpr + 6 * hpr, H - Math.round(30 * vpr));
        }
      }
    }
    for (const c of d.coverage) {
      const a = Math.max(-10, xOfMs(c.from));
      const z = Math.min(Wm + 10, Math.max(a + 2, xOfMs(c.to)));
      if (z < 0 || a > Wm) continue;
      ctx.fillStyle = 'rgba(176, 142, 224, 0.07)';
      ctx.fillRect(a * hpr, 0, (z - a) * hpr, H);
      ctx.fillStyle = 'rgba(176, 142, 224, 0.45)';
      ctx.fillRect(a * hpr, H - Math.round(3 * vpr), (z - a) * hpr, Math.round(3 * vpr));
      const t = `Liq-Zonen: ${LQZ_REASON_TEXT[c.reason] ?? c.reason}`;
      if ((z - a) * hpr > ctx.measureText(t).width + 12 * hpr) {
        ctx.fillStyle = 'rgba(190, 160, 235, 0.85)';
        ctx.fillText(t, Math.max(a, 0) * hpr + 6 * hpr, H - Math.round(44 * vpr));
      }
    }
    // Linie „gerechnet bis"
    if (!Number.isNaN(d.processedTo) && d.processedTo < wallNow - 60_000) {
      const xp = xm.x0 + logicalOfSec(items, d.processedTo / 1000, tfSec) * xm.bs - xm.bs / 2;
      if (xp >= 0 && xp <= Wm) {
        ctx.strokeStyle = 'rgba(232, 190, 110, 0.55)';
        ctx.lineWidth = Math.max(1, Math.round(hpr));
        ctx.setLineDash([3 * hpr, 3 * hpr]);
        ctx.beginPath();
        ctx.moveTo(Math.round(xp * hpr) + 0.5, 0);
        ctx.lineTo(Math.round(xp * hpr) + 0.5, H);
        ctx.stroke();
        ctx.setLineDash([]);
        const t = `Liq-Zonen gerechnet bis ${fmtShown(d.processedTo).slice(11, 16)}`;
        ctx.fillStyle = 'rgba(232, 190, 110, 0.85)';
        // im Chartbereich links der Tiefenleiste (D2): passt er rechts der Linie nicht, steht er links davon
        const tw = ctx.measureText(t).width;
        const rightPx = (Wm - this.host.depthWidth() - 4) * hpr;
        let tx = Math.round(xp * hpr) + 4 * hpr;
        if (tx + tw > rightPx) tx = Math.round(xp * hpr) - 4 * hpr - tw;
        if (tx >= 0) ctx.fillText(t, tx, H - Math.round(58 * vpr));
      }
    }
    ctx.restore();
    // Labels vorbereiten (Zustand am rechten Rand des Ausschnitts). Rechtes Ende: Ende der Spalte iZ
    // (über den Live-Rand hinaus gescrollt: Ende der Zonen, nicht der rechte Chartrand; D3)
    const Lz = logicalOfSec(items, (d.t0 + iZ * step) / 1000, tfSec);
    this.zoneEndX = xm.x0 + Lz * xm.bs + xm.bs / 2;
    this.prepareLabels(Wm, Hm, iZ, jTail, rv);
    if (this.firstMs === null && this.core) {
      this.firstMs = performance.now() - this.enabledAt;
      queueMicrotask(() => this.onChange?.());
    }
    this.lastDrawMs = performance.now() - t0;
    this.maxDrawMs = Math.max(this.maxDrawMs, this.lastDrawMs);
    this.counters.draws++;
  }

  private hatch(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    color: string,
    step: number,
  ): void {
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.clip();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let d = -h; d < w + h; d += step) {
      ctx.moveTo(x + d, y + h);
      ctx.lineTo(x + d + h, y);
    }
    ctx.stroke();
    ctx.restore();
  }

  /** Werte je Darstellungszeile (gewichtet, je Seite) der Halbspalte j; null = keine Daten. */
  private colValues(
    j: number,
    rv: [number, number],
  ): { long: Float64Array; short: Float64Array } | null {
    const d = this.data!;
    const n = rv[1] - rv[0] + 1;
    if (n <= 0) return null;
    const long = new Float64Array(n);
    const short = new Float64Array(n);
    const tau = this.tau(j);
    const pt = d.processedTo;
    const c = Math.floor(j / 2) + (j % 2);
    if (!Number.isNaN(pt) && tau <= pt && c < d.nCols) {
      const wv = this.weighted();
      for (const side of [0, 1] as const)
        for (let i = d.off[2 * c + side]!; i < d.off[2 * c + 1 + side]!; i++) {
          const r = d.rows[i]!;
          if (r < rv[0] || r > rv[1]) continue;
          (side === 0 ? long : short)[r - rv[0]] = wv[i]!;
        }
      return { long, short };
    }
    if (Number.isNaN(pt)) return null;
    const s = this.host.sym()!;
    const G = s.liqZones!.gridUnits;
    const k = d.req.D / G;
    const { lowRow, highRow } = this.clearAt(tau);
    for (let i = 0; i < d.tailRows.length; i++) {
      const r = d.tailRows[i]!;
      const side = d.tailSide[i]!;
      if (side === 0 ? r >= lowRow : r <= highRow) continue;
      const dr = Math.floor(r / k);
      if (dr < rv[0] || dr > rv[1]) continue;
      let x = 0;
      for (let l = 0; l < LZ_NL; l++) x += this.w[l]! * d.tailQ[i * LZ_NL + l]!;
      const arr = side === 0 ? long : short;
      arr[dr - rv[0]] = arr[dr - rv[0]]! + x;
    }
    return { long, short };
  }

  private prepareLabels(Wm: number, Hm: number, iZ: number, jTail: number, rv: [number, number]) {
    const d = this.data!;
    const s = this.host.sym()!;
    const n = this.p.n;
    // Zustand am rechten Rand des Ausschnitts (bzw. live)
    const j = 2 * iZ + 1;
    const cl = j >= jTail ? this.clearAt(this.tau(j)) : { lowRow: 0, highRow: 0 };
    const key = `${this.topInset}|${this.bottomInset}|${this.wvKey}|${this.dataRev}|${j}|${jTail}|${rv[0]}|${rv[1]}|${n}|${cl.lowRow}|${cl.highRow}|${Wm}|${Hm}|${this.host.depthWidth()}|${this.host.priceToY(0)}|${this.host.priceToY(1)}`;
    if (key === this.labelKey) return;
    this.labelKey = key;
    this.labelsOut = [];
    this.labelPlan = [];
    if (n <= 0) return;
    const v = this.colValues(j, rv);
    if (!v) return;
    const pd = 10 ** s.priceDecimals;
    const qd = 10 ** s.qtyDecimals;
    const D = d.req.D;
    const zones = [0, 1].flatMap((side) => {
      const vals = side === 0 ? v.long : v.short;
      const notional = new Float64Array(vals.length);
      for (let i = 0; i < vals.length; i++)
        notional[i] = (vals[i]! / qd) * (((rv[0] + i + 0.5) * D) / pd);
      return topZones(zonesOf(side as 0 | 1, rv[0], vals, notional), n);
    });
    const ys = zones.map((z) => this.host.priceToY(((z.peak + 0.5) * D) / pd) ?? -1000);
    const rank = zones.map((z) => -z.notional);
    const order = rank.map((_, i) => i).sort((a, b) => rank[a]! - rank[b]!);
    const rk = new Array<number>(zones.length);
    order.forEach((i, r) => (rk[i] = r));
    const top = Math.min(Hm / 3, this.topInset + 2);
    const bottom = Math.max((2 * Hm) / 3, Hm - this.bottomInset - 2);
    const pos = placeLabels(ys, LABEL_H, 2, top, bottom, rk);
    zones.forEach((z, i) => {
      const y = pos[i];
      if (y === null || y === undefined || ys[i]! < -LABEL_H || ys[i]! > Hm + LABEL_H) return;
      const text = zoneLabelText(z.side, z.notional);
      this.labelPlan.push({ y, y0: ys[i]!, side: z.side, text, id: this.labelsOut.length });
      this.labelsOut.push({
        side: z.side,
        text,
        price: ((z.peak + 0.5) * D) / pd,
        lo: (z.r0 * D) / pd,
        hi: ((z.r1 + 1) * D) / pd,
        notional: z.notional,
      });
    });
  }
  private labelPlan: { y: number; y0: number; side: 0 | 1; text: string; id: number }[] = [];

  private drawLabels(scope: Scope): void {
    this.labelBoxes = [];
    if (!this.on || !this.data || this.labelPlan.length === 0) return;
    const ctx = scope.context;
    const hpr = scope.horizontalPixelRatio;
    const vpr = scope.verticalPixelRatio;
    const Wm = scope.mediaSize.width;
    ctx.save();
    ctx.font = `600 ${Math.round(10 * vpr)}px ui-monospace, Menlo, monospace`;
    ctx.textBaseline = 'middle';
    // rechtes Ende: links der Tiefenleiste, höchstens am Ende der Zonen (D3); liegt das Ende der Zonen
    // links außerhalb des Charts, keine Labels (dort ist keine Zone)
    const right = Math.min(Wm - this.host.depthWidth() - 6, this.zoneEndX - 2);
    const wMax = Math.max(
      0,
      ...this.labelPlan.map((l) => ctx.measureText(l.text).width / hpr + 10),
    );
    if (right - wMax < 0) {
      ctx.restore();
      return;
    }
    for (const l of this.labelPlan) {
      const tw = ctx.measureText(l.text).width / hpr;
      const w = tw + 10;
      const x = right - w;
      const col = l.side === 0 ? LIQ_LONG_COLOR : LIQ_SHORT_COLOR;
      if (Math.abs(l.y - l.y0) > 3) {
        ctx.strokeStyle = col;
        ctx.lineWidth = Math.max(1, Math.round(hpr));
        ctx.beginPath();
        ctx.moveTo((x + w) * hpr, l.y * vpr);
        ctx.lineTo((x + w + 5) * hpr, l.y0 * vpr);
        ctx.stroke();
      }
      ctx.fillStyle = 'rgba(15, 18, 23, 0.88)';
      ctx.fillRect(
        Math.round(x * hpr),
        Math.round((l.y - LABEL_H / 2) * vpr),
        Math.round(w * hpr),
        Math.round(LABEL_H * vpr),
      );
      ctx.strokeStyle = col;
      ctx.lineWidth = Math.max(1, Math.round(hpr));
      ctx.strokeRect(
        Math.round(x * hpr) + 0.5,
        Math.round((l.y - LABEL_H / 2) * vpr) + 0.5,
        Math.round(w * hpr) - 1,
        Math.round(LABEL_H * vpr) - 1,
      );
      ctx.fillStyle = '#eef1f5';
      ctx.fillText(l.text, Math.round((x + 5) * hpr), Math.round(l.y * vpr));
      this.labelBoxes.push({ x, y: l.y, w, side: l.side, text: l.text, id: l.id });
    }
    ctx.restore();
  }

  // ---------------------------------------------------------------- Hover, Legende

  /** Liegt (x, y) auf einem Label am rechten Rand? */
  hitsLabel(x: number, y: number): boolean {
    return (
      this.on &&
      this.labelBoxes.some((b) => x >= b.x && x <= b.x + b.w && Math.abs(y - b.y) <= LABEL_H / 2)
    );
  }

  /**
   * Hover über einer Zone: geschätztes Notional der Zeile, Anteile je Hebelstufe, Entstehungszeitraum
   * (asynchron aus dem Worker), Stand. '' = keine Zone über der Schwelle.
   */
  hoverText(x: number, y: number, tSec: number | null): string {
    if (!this.on || !this.data) return '';
    const d = this.data;
    const s = this.host.sym();
    const xm = this.xMap();
    const items = this.host.items();
    if (!s || !xm || items.length === 0 || d.req.meta.sym !== s.name) return '';
    const label = this.labelBoxes.find(
      (b) => x >= b.x && x <= b.x + b.w && Math.abs(y - b.y) <= LABEL_H / 2,
    );
    const price = this.host.coordinateToPrice(label ? label.y : y);
    if (price === null) return '';
    const pd = 10 ** s.priceDecimals;
    const D = d.req.D;
    // Label über seine Kennung (nicht über den Text: zwei Zonen können gleich beschriftet sein, L5)
    const lz = label ? this.labelsOut[label.id] : undefined;
    const dr = Math.floor(((lz?.price ?? price) * pd) / D);
    const tfSec = this.host.tfSec();
    const step = d.req.step;
    let i: number;
    let j: number;
    if (label) {
      const vis = this.host.visibleTimeRange();
      if (!vis) return '';
      const nb = Math.round((d.req.to - d.t0) / step);
      i = Math.min(
        nb - 1,
        Math.floor((Date.now() - d.t0) / step),
        Math.ceil((vis[1] * 1000 - d.t0) / step) + 1,
      );
      j = 2 * i + 1;
    } else {
      if (tSec === null) return '';
      i = Math.round((tSec * 1000 - d.t0) / step);
      const xc = xm.x0 + logicalOfSec(items, tSec, tfSec) * xm.bs;
      j = 2 * i + (x >= xc ? 1 : 0);
    }
    if (i < 0) return '';
    const v = this.colValues(j, [dr, dr]);
    if (!v) return '';
    const side: 0 | 1 = v.long[0]! >= v.short[0]! ? 0 : 1;
    const val = side === 0 ? v.long[0]! : v.short[0]!;
    const thr = this.p.min / 100;
    if (!(val > 0) || (this.ref !== null && val < thr * this.ref && !label)) return '';
    // Mengen je Stufe (ungewichtet) dieser Zeile
    const q = this.levelQ(j, dr, side);
    const qd = 10 ** s.qtyDecimals;
    const mid = ((dr + 0.5) * D) / pd;
    const notional = (val / qd) * mid;
    let tot = 0;
    for (let l = 0; l < LZ_NL; l++) tot += this.w[l]! * q[l]!;
    const shares = LZ_LEVELS.map((L, l) => [L, tot > 0 ? (this.w[l]! * q[l]!) / tot : 0] as const)
      .filter(([, f]) => f >= 0.005)
      .map(([L, f]) => `${L}× ${Math.round(f * 100)} %`)
      .join(' · ');
    const tau = this.tau(j);
    const pt = d.processedTo;
    const tail = Number.isNaN(pt) || tau > pt;
    const tRead = tail ? pt : tau;
    const z = (t: number) => `${fmtShown(t)} ${zoneLabel(t, displayZone())}`;
    const G = s.liqZones!.gridUnits;
    const k = D / G;
    const okey = `${this.dataRev}|${d.key}|${tRead}|${side}|${dr}|${D}`;
    let origin = this.origins.get(okey);
    if (origin === undefined && !Number.isNaN(tRead)) {
      origin = 'wird ermittelt …';
      const meta = d.req.meta;
      const lb = d.req.lb;
      const hl = d.req.hl;
      this.wantOrigin(okey, side, {
        id: this.id,
        base: this.absBase(),
        meta,
        lb,
        hl,
        t: tRead,
        side,
        rowMin: dr * k,
        rowMax: (dr + 1) * k - 1,
      });
    }
    const what = side === 0 ? 'Long-Liquidationen (unterhalb)' : 'Short-Liquidationen (oberhalb)';
    const zone = lz
      ? `Zone ${groupInt(lz.lo)}–${groupInt(lz.hi)} ≈ ${groupInt(lz.notional)} USDT (Label), stärkste Zeile `
      : '';
    return (
      `Liq-Zone ${what} ${zone}${exactDecimal(dr * D, s.priceDecimals)}–${exactDecimal((dr + 1) * D, s.priceDecimals)}:` +
      ` ≈ ${groupInt(notional)} USDT · ${shares || '–'} · entstanden ${origin ?? '–'}` +
      ` · Stand ${tail ? `${z(pt)} (gerechnet bis; danach nur Abräumen)` : z(tau)}` +
      ` · ${LQZ_NOTE}`
    );
  }

  /**
   * Herkunft anfragen – entprellt (ORIGIN_DEBOUNCE_MS), nur die jüngste Zeile; eine schon laufende
   * Anfrage für dieselbe Zeile nicht doppelt (Review M3). Antworten „überholt" werden nicht gemerkt.
   */
  private wantOrigin(okey: string, side: 0 | 1, req: Parameters<LiqZoneHub['origin']>[0]): void {
    const now = performance.now();
    if (this.originPending === okey && now - this.originSentAt < ORIGIN_TIMEOUT_MS) return;
    if (this.originWant?.okey === okey) return;
    this.originWant = {
      okey,
      side,
      send: () => {
        this.originPending = okey;
        this.originSentAt = performance.now();
        void this.host.hub.origin(req).then((r) => {
          if (this.originPending === okey) this.originPending = '';
          if (r.error === 'überholt') return;
          if (this.origins.size >= ORIGIN_CACHE) {
            const first = this.origins.keys().next().value;
            if (first !== undefined) this.origins.delete(first);
          }
          this.origins.set(okey, this.originText(r, side));
          this.host.refreshHover();
        });
      },
    };
    if (this.originTimer) clearTimeout(this.originTimer);
    this.originTimer = setTimeout(() => {
      this.originTimer = null;
      const w = this.originWant;
      this.originWant = null;
      if (w && this.on) w.send();
    }, ORIGIN_DEBOUNCE_MS);
  }

  private originText(r: LzOriginResult, side: 0 | 1): string {
    void side;
    if (r.error || r.days.length === 0) return r.error ? `unbekannt (${r.error})` : 'unbekannt';
    let best = 0;
    let bestV = -1;
    for (let i = 0; i < r.days.length; i++) {
      let v = 0;
      for (let l = 0; l < LZ_NL; l++) v += this.w[l]! * r.q[i * LZ_NL + l]!;
      if (v > bestV) {
        bestV = v;
        best = i;
      }
    }
    const dd = (day: number) => {
      const t = new Date(day * LZ_DAY_MS);
      return `${String(t.getUTCDate()).padStart(2, '0')}.${String(t.getUTCMonth() + 1).padStart(2, '0')}.`;
    };
    const a = r.days[0]!;
    const z = r.days[r.days.length - 1]!;
    return `${a === z ? dd(a) : `${dd(a)}–${dd(z)}`} (UTC-Tage; meist ${dd(r.days[best]!)})`;
  }

  /** Mengen je Stufe (Lots) einer Darstellungszeile in Halbspalte j. */
  private levelQ(j: number, dr: number, side: 0 | 1): Float64Array {
    const d = this.data!;
    const out = new Float64Array(LZ_NL);
    const tau = this.tau(j);
    const c = Math.floor(j / 2) + (j % 2);
    if (!Number.isNaN(d.processedTo) && tau <= d.processedTo && c < d.nCols) {
      for (let i = d.off[2 * c + side]!; i < d.off[2 * c + 1 + side]!; i++)
        if (d.rows[i] === dr) for (let l = 0; l < LZ_NL; l++) out[l] = d.q[i * LZ_NL + l]!;
      return out;
    }
    const G = this.host.sym()!.liqZones!.gridUnits;
    const k = d.req.D / G;
    const { lowRow, highRow } = this.clearAt(tau);
    for (let i = 0; i < d.tailRows.length; i++) {
      const r = d.tailRows[i]!;
      if (d.tailSide[i] !== side || Math.floor(r / k) !== dr) continue;
      if (side === 0 ? r >= lowRow : r <= highRow) continue;
      for (let l = 0; l < LZ_NL; l++) out[l] = out[l]! + d.tailQ[i * LZ_NL + l]!;
    }
    return out;
  }

  /** Hover-Zusatz für einen Bar mit eingeschränkter Abdeckung ('' = nichts). */
  barNote(tSec: number): string {
    if (!this.on || !this.data) return '';
    const ms = tSec * 1000;
    const end = ms + this.host.tfSec() * 1000;
    const c = this.data.coverage.find((x) => x.to > ms && x.from < end);
    return c ? `Liq-Zonen: ${LQZ_REASON_TEXT[c.reason] ?? c.reason}` : '';
  }

  readout(): LqzReadout {
    const s = this.host.sym();
    const d = this.data;
    const avail = this.available();
    const old = !!s && s.liqZones === undefined;
    let explainedL: number | null = null;
    let explainedS: number | null = null;
    if (d && d.oi && d.oi > 0) {
      let a = 0;
      let b = 0;
      for (let l = 0; l < LZ_NL; l++) {
        a += this.w[l]! * d.open[l]!;
        b += this.w[l]! * d.open[LZ_NL + l]!;
      }
      explainedL = a / d.oi;
      explainedS = b / d.oi;
    }
    let warmup = '';
    let coverageNote = '';
    let gridNote = '';
    const vis = this.host.visibleTimeRange();
    if (s?.liqZones && d) {
      const G = s.liqZones.gridUnits;
      const r = displayRowUnits(this.host.rowUnits(), G);
      if (r.coarser)
        gridNote = `Raster ${exactDecimal(r.D, s.priceDecimals)} (${r.D === G ? 'Modellraster, feiner nicht' : 'Vielfaches des Modellrasters'})`;
      const ds = d.req.meta.dataStart;
      const warmEnd = Math.floor(ds / LZ_DAY_MS) * LZ_DAY_MS + d.req.lb * LZ_DAY_MS;
      if (vis && vis[0] * 1000 < warmEnd)
        warmup = `Einschwingen bis ${fmtShown(warmEnd).slice(0, 10)} (erste ${d.req.lb} Tage ab Datenbeginn: älterer Bestand fehlt)`;
      if (vis) {
        const a = vis[0] * 1000;
        const z = (vis[1] + this.host.tfSec()) * 1000;
        const hit = new Set(d.coverage.filter((c) => c.to > a && c.from < z).map((c) => c.reason));
        coverageNote = [...hit].map((r) => LQZ_REASON_TEXT[r] ?? r).join(', ');
      }
    }
    if (this.coarsen > 1 && s?.liqZones) {
      const D = displayRowUnits(this.host.rowUnits(), s.liqZones.gridUnits).D * this.coarsen;
      gridNote = `Raster ${exactDecimal(D, s.priceDecimals)} (gröber: zu viele Zellen im Ausschnitt)`;
    }
    const state: LqzReadout['state'] = !this.enabled
      ? 'off'
      : old
        ? 'old'
        : !avail
          ? 'unavailable'
          : this.error && !d?.nCols
            ? 'error'
            : !d || (this.sent && this.data?.seq !== this.seq)
              ? 'loading'
              : 'ok';
    return {
      available: avail,
      enabled: this.enabled,
      state,
      // „gerechnet bis" nur, wenn der Ausschnitt bis dorthin reicht (Sicht in der Vergangenheit: fertig)
      processedTo:
        d && !Number.isNaN(d.processedTo) && d.processedTo < Math.min(d.req.to, Date.now())
          ? d.processedTo
          : null,
      explainedL,
      explainedS,
      lb: this.p.lb,
      hl: this.p.hl,
      D: d?.req.D ?? 0,
      gridNote,
      warmup,
      coverageNote,
      ref: this.ref ?? 0,
      error: this.error || this.host.hub.error,
      stats: d?.stats ?? null,
      firstMs: this.firstMs,
      lastDrawMs: this.lastDrawMs,
      maxDrawMs: this.maxDrawMs,
      imageMs: this.imageMs,
      labels: this.labelsOut,
    };
  }

  /** Diagnose/Prüfung: Daten des Ergebnisses (Abräum-Ereignisse, Spalten) – nur lesen. */
  debugData(): LzViewResult | null {
    return this.data;
  }
}

function groupInt(v: number): string {
  return Math.round(v).toLocaleString('de-DE');
}
