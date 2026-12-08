// Chart-Steuerung (KONZEPT §5.4, §7.2, §7.3). Hält alle Chartdaten außerhalb der Svelte-Reaktivität
// (Typed Arrays in BarStore/FootprintStore, ein Item-Array je Datenfenster). Regeln, die die Fehler des
// Vorgängers strukturell ausschließen:
//  - Pannen/Zoomen ändert nur den sichtbaren Bereich der Bibliothek; Daten werden nie je Frame neu
//    aggregiert. setData nur bei Fensterwechsel (Gestenende/Ankunft, tf-/Symbolwechsel), Fenster
//    begrenzt (Footprint ≤ 5 000, Kerzen ≤ 20 000 Bars).
//  - Bedarfsberechnung höchstens einmal je Animation-Frame; Zeichnen macht die Bibliothek (ein
//    Frame, eigenes Canvas gibt es nicht); Mausbewegungen lösen hier nichts aus.
//  - Zeilengröße und Modus (Footprint/Kerzen) ändern sich nur am Gestenende (Debounce 150 ms).
//  - Kacheln: sichtbar + Padding + Prefetch, höchstens 4 parallel, Abbruch beim Verlassen des Bedarfs,
//    LRU nach Zellen; 4xx endgültig, Fehler mit Backoff (keine Nachladeschleifen).
import { panStepBars, panTarget, zoomedBarSpacing } from './chart-keys.ts';
import {
  CandlestickSeries,
  ColorType,
  createChart,
  CrosshairMode,
  LineStyle,
  PriceScaleMode,
  type IPriceLine,
  type TickMarkType,
  type AutoscaleInfo,
  type IChartApi,
  type ISeriesApi,
  type SeriesType,
  type Time,
  type WhitespaceData,
} from 'lightweight-charts';
import { ApiClient, IncompatibleServerError, SERVER_MISMATCH, timeoutSignal } from './api.ts';
import { baseAsset, exactDecimal, fmtQty, priceStepLabel } from './format.ts';
import { displayZone, fmtShown, tickMarkLabel, zoneLabel } from './time-format.ts';
import { GestureTracker } from './gesture.ts';
import { MismatchRecovery, REFETCH_TIMEOUT_MS, RETRY_MS, tileConfigChanged } from './mismatch.ts';
import {
  BarStore,
  CANDLE_WINDOW_BARS,
  FOOTPRINT_WINDOW_BARS,
  indexAtOrBefore,
  logicalIndexOfTime,
  chunksReadyInWindow,
  rangeAfterRebuild,
  tfSwitchAnchorTime,
  timeAtLogical,
} from './bar-store.ts';
import { palette, quantileInPlace, COLOR_REF_PERCENTILE } from './color.ts';
import { FootprintStore, TileMismatchError, type PreparedTile } from './footprint-store.ts';
import {
  nextFallback,
  DOWN_COLOR,
  FootprintSeriesView,
  RenderContext,
  UP_COLOR,
  type FpItem,
} from './footprint-series.ts';
import {
  chooseRowSize,
  initialRowSize,
  L2_MIN_BAR_SPACING,
  L3_MIN_BAR_SPACING,
  L3_MIN_ROW_HEIGHT,
  MANUAL_R_NO_TEXT,
  MANUAL_R_TOO_FINE,
  rowClassFor,
  rowHeightPx,
  selectLod,
  visibleCells,
  wantsFootprintMode,
  type RowClass,
  type ViewGeometry,
} from './lod.ts';
import type { FootprintOptions } from './footprint-options.ts';
import { ProfileLayer } from './profile/layer.ts';
import { BigTradesLayer } from './bigtrades/layer.ts';
import { DepthLayer } from './depth/layer.ts';
import { LiqLayer } from './liq/layer.ts';
import { LiqZoneLayer } from './liqzone/layer.ts';
import { RefillLayer } from './refill/layer.ts';
import { DvLayer } from './cvddiv/layer.ts';
import type { DvParams } from './cvddiv/model.ts';
import type { RflResolved } from './refill/model.ts';
import type { LqzParams } from './liqzone/model.ts';
import { bookUiState, type BookUiState } from './live.ts';
import { DrawingAxisLabels, DrawingLayer, type LayerView } from './drawings/layer.ts';
import type { DrawHost, DrawHostSource } from './drawings/host.ts';
import { footprintSnap, type SnapBar } from './drawings/geometry.ts';
import { axisMapOf, fracLogical, timeOfFracLogical } from './time-axis.ts';
import { spanOf, type MeasureData } from './drawings/measure.ts';
import {
  computeStats,
  CVD_UNALIGNED_NOTE,
  cvdAligned,
  highLowRatio,
  ratioNotes,
  clampStatsHeight,
  LIQ_STAT_ROWS,
  statsDefaultHeight,
  statsKeptHeight,
  StatsContext,
  statsPaneHeight,
  StatsSeriesView,
  statsHoverText,
  type StatRow,
  type StatsItem,
} from './stats-grid.ts';
import {
  loadPaneHeight,
  CVD_HEIGHT_KEY,
  STATS_HEIGHT_KEY,
  storePaneHeight,
  VOLUME_HEIGHT_KEY,
} from './ui-state.ts';
import {
  clampVolumeWant,
  fmtVolumeCompact,
  VOLUME_TOP_MARGIN,
  volumeDefaultHeight,
  volumeHoverText,
  VolumeSeriesView,
  type VolumeItem,
} from './volume-pane.ts';
import {
  clampCvdWant,
  computeCvd,
  CVD_UNALIGNED,
  cvdDefaultHeight,
  cvdHoverText,
  cvdAnchorAt,
  cvdLegend,
  cvdPointAt,
  cvdPoints,
  CvdSeriesView,
  cvdShown,
  effectiveCvdMode,
  extendCvd,
  type CvdAnchor,
  type CvdColumns,
  type CvdDatum,
  type CvdInput,
  type CvdMode,
} from './cvd.ts';
import {
  draggedSubPanes,
  forwardBarUpdates,
  layoutSubPanes,
  SUB_PANE_RANK,
  SUB_PANE_TOGGLES,
  subPaneFits,
  subPaneHiddenNote,
  SubPaneStack,
  type SubPaneId,
  type SubPaneToggles,
} from './sub-panes.ts';
import { RequestQueue, type FetchFn, type Want } from './request-queue.ts';
import { panelFetch, queueFetch, standaloneServices, type PanelServices } from './services.ts';
import type { LiveSub } from './live-hub.ts';
import { crossPlan, rangeTimes, syncRangePlan } from './sync-geometry.ts';
import { BAR_CHUNK_BARS, chunkIndexAt, chunkSpanSec, wantedTiles, windowChunks } from './tiles.ts';
import type { BarItem, ColorMode, ColorScope, FootprintType, Lod, SymbolInfo } from './types.ts';
import {
  bucketOf,
  isTimeframe,
  MINUTE_MS,
  tfSeconds,
  type CommitMsg,
} from '@orderflow/core/browser';
import {
  checkHandover,
  composeLive,
  LIVE_LABELS,
  LIVE_RELOAD_JITTER_MS,
  mergeLive,
  type LiveUiState,
} from './live.ts';

export type Mode = 'footprint' | 'candle';

/** Neuversuche (Frames) der Profil-Zeilengröße, solange die Preisskala noch nicht vermessen ist */
export const PROFILE_EVAL_RETRIES = 60;

const NO_DRAWINGS: LayerView = {
  items: [],
  override: null,
  draft: null,
  selected: null,
  hover: null,
  visible: false,
};

/** Höchstzahl sichtbarer Footprint-Kacheln, die gleichzeitig angefordert werden (W1). */
// N6: an die tatsächliche Sichtbarkeit gekoppelt – bei n = 32 und bs ≥ 6 px deckt 24 bis ≈ 4 600 px
// Breite; darüber sagt die Anzeige, dass Randkacheln fehlen (statt still Kerzen zu zeichnen).
export const MAX_VISIBLE_TILES = 24;
/** K1: Abstand der Abschnittsanforderungen während einer Geste. */
export const CHUNK_REQUEST_THROTTLE_MS = 250;
/** Hinweis, wenn der Footprint per Schalter aus ist (normale Zeile, kein Banner). */
export const FOOTPRINT_OFF_NOTE = 'Footprint aus – nur Kerzen';
/** Profil-Querprüfung mit vorläufigen Bar-Abschnitten erst für Tage, die so lange vor dem Laden endeten. */
export const PROFILE_SETTLE_MS = 86_400_000;

/** Live-Anzeige (KONZEPT §5.7): Zustand und laufende Kerze, für die Statuszeile. */
export interface LiveInfo {
  state: LiveUiState;
  label: string;
  /** Erläuterung (Tooltip der Anzeige) */
  title: string;
  /** Letzter Preis, Volumen und Delta der laufenden Kerze (Basiswährung) oder '' */
  price: string;
  vol: string;
  delta: string;
  /** Zeit des letzten Live-Trades (Binance-Ereigniszeit, ms) oder null (nicht verbunden/kein Trade) */
  lastTradeMs: number | null;
}

/** Live-Bucket nicht sichtbar: höchstens so oft (ms) einarbeiten. */
export const LIVE_OFFSCREEN_APPLY_MS = 1_000;
/** Etappe 6: Panel nicht aktiv (Split) – höchstens so oft (ms) einarbeiten und neu zeichnen. */
export const LIVE_INACTIVE_APPLY_MS = 500;
/** Etappe 6: Panel unsichtbar (schmales Fenster, Umschalter) – höchstens so oft (ms). */
export const LIVE_HIDDEN_APPLY_MS = 5_000;
/** Fenster zum Live-Rand wachsen lassen: höchstens so oft (ms). */
export const LIVE_BEYOND_ENSURE_MS = 5_000;

/** Preislinie der Kopplung (Preis aus dem anderen Panel ohne Zeit, z. B. TPO). */
const SYNC_LINE = {
  price: 0,
  color: '#8b949e',
  lineWidth: 1 as const,
  lineStyle: LineStyle.Dotted,
  lineVisible: false,
  axisLabelVisible: false,
  title: '',
};

/** Neuladen des letzten vorläufigen Bar-Abschnitts nach commit (höchstens so viele Versuche). */
export const LIVE_RELOAD_ATTEMPTS = 4;

export interface Readout {
  sym: string;
  tf: string;
  R: number;
  rAuto: boolean;
  mode: Mode;
  lod: Lod;
  visibleCells: number;
  cellsDrawn: number;
  lastFrameMs: number;
  barSpacing: number;
  rowHeight: number;
  windowBars: number;
  hint: string;
  requests: number;
  inFlight: number;
  aborted: number;
  fpTiles: number;
  fpCells: number;
  barChunks: number;
  /** Zeilenklasse der automatischen Wahl (text = Zahlen, cells = Blöcke). */
  rowClass: string;
  /** Zeilengröße in Preiseinheiten (z. B. "5 USDT"). */
  rLabel: string;
  /** Letzter Frame: Bars mit Zellen bzw. mit Zahlen, sichtbare Zeilen je Bar (Median/Max). */
  barsWithCells: number;
  textBars: number;
  rowsMedian: number;
  rowsMax: number;
  textsShortened: number;
  textsSkipped: number;
  /** Sichtbarer Fehler (z. B. unbrauchbare Kachel), sonst ''. */
  error: string;
  /** Echte Sperre (Server unverträglich) – Banner; sonst ''. */
  blocked: string;
  /** Nicht zoombedingter, aber erwarteter/vorübergehender Grund ohne Footprint – normale Zeile. */
  notice: string;
}

interface Anchor {
  centerSec: number;
  logicalWidth: number;
  /** Startansicht: rechter Datenrand, ≤ 200 Bars bei Bar-Abstand ≥ 7 px. */
  initial?: boolean;
  /** Startansicht um eine Zeit (URL-Parameter at): Start-Bar-Abstand, Bildmitte = centerSec. */
  at?: boolean;
  /** „Zum aktuellen Stand": Fenster am Datenende, Ansicht an den rechten Rand, Bar-Abstand bleibt. */
  live?: boolean;
  /** Pos1: Fenster am Datenanfang, Ansicht ab dem ersten Bar (nie vor ihm zentriert) */
  start?: boolean;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Serien verschiedener Datenformen
type SubSeries = ISeriesApi<SeriesType, Time, any, any, any>;

/** Eine Unterfläche unter dem Kursbereich (generisch, sub-panes.ts); Reihenfolge über `rank`. */
interface SubPane {
  readonly id: SubPaneId;
  readonly rank: number;
  /** Serie der Fläche (beliebiger Serientyp: Custom, Linie, …) */
  readonly series: SubSeries;
  /** gewünschte Höhe (CSS-px): gemerkt, gesetzt oder gezogen; null = Standard der Fläche */
  want: number | null;
  /** Basisschlüssel der gemerkten Höhe (+ Seite '' / '.b') */
  readonly heightKey: string;
  /** Wunsch (null = Standard) → nach der Regel der Fläche begrenzte Höhe bei Chart-Höhe total */
  resolve(want: number | null, total: number): number;
  /** gezogene Höhe → zu merkende */
  dragged(h: number, total: number): number;
  /** Hover-Text über der Fläche (y relativ zur Pane), `time` = Zeit des Bars */
  hover(p: { t: number; x: number; y: number }, time: string): string;
  /** Daten der Fläche aus den Bar-Items des Fensters setzen (einzige setData-Stelle je Fläche) */
  setItems(items: readonly BarItem[]): void;
  /** Live-Änderungen einzelner Bars (Abbildung je Fläche: Bar-Item, Linienpunkt, …); fehlt = keine */
  applyUpdates?(updates: readonly { item: BarItem; historical: boolean }[]): void;
  /** Skala nach Gesten und Serienwechseln wieder automatisch (feste Grundlinie) */
  readonly autoScale: boolean;
  /** als unterste Fläche: Logo der Bibliothek oben links statt unten links (über den Balken) */
  readonly logoTop: boolean;
}

export class ChartController {
  readonly chart: IChartApi;
  private readonly candle: ISeriesApi<'Candlestick'>;
  private readonly fp: ISeriesApi<'Custom', Time, FpItem | WhitespaceData<Time>>;
  readonly rc = new RenderContext();
  /** Stats-Grid (P4): Zustand und Serie der zweiten Pane (null = aus) */
  readonly statsCtx = new StatsContext();
  /** Bars werden mit `stats=1` geladen (seit das Grid in dieser Sitzung eingeschaltet wurde). */
  private barsStats = false;
  /** Footprint ausgeschaltet („nur Kerzen") */
  private footprintOff = false;
  /** Profil-Grenzen aus /symbols (limits.profile) */
  private profileLimits: { maxRows: number; maxR: number; maxRangeDays: number } | null = null;
  private statsSeries: ISeriesApi<'Custom', Time, StatsItem | WhitespaceData<Time>> | null = null;
  /** Volumenbalken: Custom Series (volume-pane.ts) als Unterfläche unter der Hauptpane (null = aus) */
  private volSeries: ISeriesApi<'Custom', Time, VolumeItem | WhitespaceData<Time>> | null = null;
  /** Ansicht der Volumen-Serie (je Einschalten neu, wie die Serie) */
  private volView: VolumeSeriesView | null = null;
  /**
   * Unterflächen unter dem Kursbereich (Volumen, Stats, …), nach Rang geordnet (sub-panes.ts): Layout,
   * Trenner, Hover, gemerkte Höhen und Live-Weitergabe laufen generisch über diese Liste.
   */
  private readonly stack: SubPaneStack<SubSeries, SubPane>;
  private get subs(): readonly SubPane[] {
    return this.stack.items;
  }
  /** Seite des Panels für die gemerkten Höhen ('' = erste, '.b' = zweite; Etappe 6) */
  private paneSide = '';
  /** Chart-Container (Höhe vor dem ersten Layout der Bibliothek) */
  private readonly container: HTMLElement;
  /** Volume-Profile (Tages- und Bereichsprofil), als Pane-Primitive unter den Serien. */
  readonly profile: ProfileLayer;
  /** Big Trades (P5): Marker je Order als Pane-Primitive über den Kerzen/Zellen. */
  readonly bigTrades: BigTradesLayer;
  /** Liquidationen (Etappe B): Marker, Abdeckung, Summen je Bar für die Stats-Zeilen. */
  readonly liq: LiqLayer;
  /** Geschätzte Liquidationszonen (Etappe B2c): Heatmap ganz unten, Labels am rechten Rand. */
  readonly liqZones: LiqZoneLayer;
  /** Refill (Etappe R3, vorläufig): Rauten am Preis der Stufe, Bänder ohne Daten. */
  readonly refill: RefillLayer;
  /** CVD-Divergenz (Beobachtung, Regel cvd-div-1): Marker am Zweittest, Linien in Kurs und CVD-Fläche. */
  readonly cvdDiv: DvLayer;
  /** Server kündigt /cvd-div an (limits.cvdDiv) */
  private cvdDivOffered = false;
  /** Blockgröße der Zonen-Eingaben (limits.liqzones.blockDays) */
  private lqzBlockDays = 7;
  /** Tiefenleiste (Etappe B): aktueller L2-Stand am rechten Rand der Hauptpane. */
  readonly depth: DepthLayer;
  /** Zeichnungen (Etappe 3): Pane-Primitive über allem, Achsenetiketten an beiden Serien. */
  readonly drawings: DrawingLayer;
  /** Was die Zeichnungs-Schicht zeichnet (vom Panel gesetzt: Store + Bedienung) */
  drawView: () => LayerView = () => NO_DRAWINGS;
  /** Hat die Zeichenbedienung den laufenden Zeigerdruck übernommen? Dann ist er keine Chart-Geste. */
  drawClaimed: (() => boolean) | null = null;
  /** Abbildung Zeit/Preis ↔ Pixel für Zeichnungen, je Frame bzw. Zeigerereignis frisch */
  readonly drawSource: DrawHostSource = { frame: () => this.drawHost() };
  /** Größte Big-Trades-Schwelle aus /symbols (limits.bigtrades.maxMinUsdt) oder null */
  bigTradesMaxMin: number | null = null;
  private readonly api: ApiClient;
  symbols: SymbolInfo[] = [];
  private sym!: SymbolInfo;
  private tf = '1m';
  private tfSec = 60;
  private R = 1;
  private rAuto = true;
  private rInit = false;
  /** Zeilenklasse der letzten automatischen Wahl (Hysterese text/cells). */
  private rowClass: RowClass | null = null;
  private mode: Mode = 'candle';
  private items: BarItem[] = [];
  /** Datenstand der Bars: +1 bei jedem neuen Fenster und jeder Änderung einzelner Bars (Live) */
  private barsRev = 0;
  private win: [number, number] | null = null;
  private anchor: Anchor | null = null;
  private bars!: BarStore;
  private fpStore!: FootprintStore;
  private readonly barQueue: RequestQueue;
  private readonly fpQueue: RequestQueue;
  private readonly gesture = new GestureTracker({
    onBegin: () => {
      this.initialView = false;
      // eine Nutzergeste gewinnt gegen einen noch ausstehenden Rand-Scroll
      this.edge.cancel();
      // eine Nutzergeste beendet ein noch offenes „zum aktuellen Stand"
      if (this.anchor?.live) this.anchor = null;
    },
    onEnd: () => {
      this.counters.gestureEnds++;
      // Kopplung: den Endstand einer Nutzergeste noch einmal senden (das Ziel landet sicher deckungsgleich)
      this.emitUserRange();
      this.evaluate();
      // Refill: Bedarf am Gestenende auch im Modus „nur Kerzen" (evaluate kehrt dort vor frame() zurück) –
      // sonst lüde ein beim Scrollen ins Bild gekommener, zurückgestellter Abschnitt erst nach 60 s
      this.refill?.frame();
      this.cvdDiv?.frame();
    },
    onResize: () => {
      if (!this.destroyed) this.evaluate();
    },
  });
  private frameReq = 0;
  private lastCenter = Number.NaN;
  private panDir: -1 | 0 | 1 = 0;
  private colorRefDirty = false;
  private hint = '';
  private estVc = 0;
  private estRh = 0;
  private firstCandles = false;
  /** Startansicht bis zur ersten Nutzereingabe: rechter Rand, fester Bar-Abstand. */
  private initialView = false;
  /** Rand-Scroll ausstehend (performance.now), siehe scrollToEdge. */
  private readonly edge = new EdgeScrollMark();

  /**
   * Einziger Weg an den rechten Rand (Startansicht, Typwechsel, „zum aktuellen Stand"): nicht animiert
   * (scrollToRealTime animiert ≈ 400 ms mit Zwischenständen). Auch ohne Animation übernimmt die
   * Bibliothek die Position erst im nächsten Frame – getVisibleLogicalRange liefert bis dahin den alten
   * Ausschnitt. Darum gilt der Rand-Scroll bis einen Frame + EDGE_SCROLL_MS lang als ausstehend:
   * Startansicht und Live-Rand gelten als sichtbar, ein Neuaufbau bleibt am Rand.
   */
  private scrollToEdge(): void {
    const ts = this.chart.timeScale();
    ts.scrollToPosition(ts.options().rightOffset, false);
    const gen = this.edge.mark(performance.now());
    requestAnimationFrame(() => this.edge.frame(gen, performance.now()));
  }

  private edgeScrollPending(): boolean {
    return this.edge.pending(performance.now());
  }

  private stillInitial(lr: { from: number; to: number } | null, n: number): boolean {
    return stillInitialView(this.initialView, lr, n, performance.now(), this.edge.untilMs);
  }
  private wantedFp = new Set<string>();
  private readonly listeners: (() => void)[] = [];
  /** Zähler für die Messung: Fensterwechsel (setData), Gestenenden, R-Wechsel. */
  readonly counters = {
    setData: 0,
    gestureEnds: 0,
    rChanges: 0,
    modeChanges: 0,
    colorRefs: 0,
    /** Längste Dekodier- + Vorbereitungszeit einer Kachel (ms, W4). */
    maxPrepareMs: 0,
  };

  /** Live-Strom (SSE /api/v1/live) des aktuellen Symbols – geteilt je Symbol (live-hub.ts) */
  private readonly live: LiveSub;
  /** Geteilte Dienste (Live, Begrenzer, /symbols) bzw. eigene des alleinstehenden Controllers */
  private readonly svc: PanelServices;
  /**
   * Live seltener einarbeiten (ms, 0 = jedes Frame): Etappe 6, nicht aktives bzw. unsichtbares Panel
   * (vom Panel gesetzt, LIVE_INACTIVE_APPLY_MS / LIVE_HIDDEN_APPLY_MS).
   */
  private liveThrottleMs = 0;
  private lastThrottledApply = 0;

  /** Live-Einarbeitung drosseln (Etappe 6); kürzer/aus wirkt sofort. */
  setLiveThrottle(ms: number): void {
    if (ms === this.liveThrottleMs) return;
    const sooner = ms < this.liveThrottleMs;
    this.liveThrottleMs = ms;
    if (sooner && !this.destroyed) {
      if (this.liveRetry) clearTimeout(this.liveRetry);
      this.liveRetry = null;
      this.lastThrottledApply = 0;
      this.scheduleLiveApply();
    }
  }
  private liveReq = 0;
  /** Ende der neuesten Live-Minute (ms): Fenster darf bis hierher wachsen (dataTo kommt aus /symbols) */
  private liveEdgeMs = 0;
  private priceLines: { candle: IPriceLine; fp: IPriceLine } | null = null;
  private priceLineKey = '';
  private reload: {
    c: number;
    target: number;
    timer: ReturnType<typeof setTimeout> | null;
    inFlight: boolean;
    again: boolean;
    attempts: number;
  } | null = null;
  private lastBeyondEnsure = 0;
  private lastOffscreenApply = 0;
  private liveRetry: ReturnType<typeof setTimeout> | null = null;
  /** „Abschnitt älter als der Live-Vorhalt" je (Abschnitt, from) nur einmal neu laden */
  private reloadedFor = '';
  /** Zähler: Ablösen live → DB, Abweichungen (auch in der Konsole), Neuladen */
  readonly liveStats = {
    applies: 0,
    updates: 0,
    rebuilds: 0,
    reloads: 0,
    reloadsStale: 0,
    reloadsSkipped: 0,
    handovers: 0,
    mismatches: 0,
    lastMismatch: '',
  };

  constructor(container: HTMLElement, api = new ApiClient(), svc?: PanelServices) {
    this.api = api;
    this.container = container;
    this.svc = svc ?? standaloneServices(api);
    this.live = this.svc.live.subscribe((k, m) => this.onLive(k, m));
    this.stack = new SubPaneStack<SubSeries, SubPane>({
      paneIndexOf: (s) => s.getPane().paneIndex(),
      paneCount: () => this.chart.panes().length,
      swapPanes: (a, b) => this.chart.swapPanes(a, b),
      removeSeriesAndPane: (s) => {
        const idx = s.getPane().paneIndex();
        this.chart.removeSeries(s);
        const p = this.chart.panes()[idx];
        if (idx > 0 && p && p.getSeries().length === 0) this.chart.removePane(idx);
      },
    });
    this.chart = createChart(container, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: '#0f1217' },
        textColor: '#c9d1d9',
        fontSize: 11,
      },
      grid: { vertLines: { color: '#1a1f27' }, horzLines: { color: '#1a1f27' } },
      rightPriceScale: { borderColor: '#2a313c' },
      timeScale: {
        borderColor: '#2a313c',
        timeVisible: true,
        secondsVisible: false,
        minBarSpacing: 0.1,
        rightOffset: 2,
        enableConflation: true,
        ...timeScaleFormatters().timeScale,
      },
      localization: timeScaleFormatters().localization,
      crosshair: { mode: CrosshairMode.Normal },
      kineticScroll: { mouse: false, touch: true },
    });
    this.candle = this.chart.addSeries(CandlestickSeries, {
      upColor: UP_COLOR,
      downColor: DOWN_COLOR,
      wickUpColor: UP_COLOR,
      wickDownColor: DOWN_COLOR,
      borderVisible: false,
      lastValueVisible: false,
      priceLineVisible: false,
    });
    this.fp = this.chart.addCustomSeries(new FootprintSeriesView(this.rc), {});
    // Preislinie des Live-Preises (an beiden Serien, sichtbar nur an der gezeichneten)
    const pl = {
      price: 0,
      color: '#d29922',
      lineWidth: 1 as const,
      lineStyle: LineStyle.Dashed,
      lineVisible: false,
      axisLabelVisible: false,
      title: '',
    };
    this.priceLines = { candle: this.candle.createPriceLine(pl), fp: this.fp.createPriceLine(pl) };
    this.rc.palette = palette(this.rc.colorMode);
    this.rc.onFirstFootprint = () => performance.mark('of:first-footprint');

    // Vorrang im globalen Begrenzer: Bars des mittleren Abschnitts ± 1 und sichtbare Kacheln
    this.barQueue = new RequestQueue(
      (key, buf) => this.onBarChunk(key, buf),
      (key) => this.onBarRejected(key),
      this.queueFetch((p) => p <= 1),
    );
    this.barQueue.label = (k) => `Bars ${tileLabel(k)}`;
    this.fpQueue = new RequestQueue(
      (key, buf) => this.onFpTile(key, buf),
      (key, status, err, body) => this.onFpRejected(key, status, err, body),
      this.queueFetch((p) => p < 1000),
    );
    this.fpQueue.label = (k) => `Kachel ${tileLabel(k)}`;

    // Etappe B2c: geschätzte Liquidationszonen als erste Ebene der Hauptpane (ganz unten: unter dem
    // Profil, den Kerzen/dem Footprint und den gemeldeten Liquidationen)
    this.liqZones = new LiqZoneLayer({
      chart: this.chart,
      apiBase: api.base,
      hub: this.svc.liqZones,
      sym: () => this.sym ?? null,
      tfSec: () => this.tfSec,
      items: () => this.items,
      visibleTimeRange: () => this.visibleTimeRange(),
      priceToY: (price) =>
        (this.mode === 'footprint' ? this.fp : this.candle).priceToCoordinate(price),
      coordinateToPrice: (y) =>
        (this.mode === 'footprint' ? this.fp : this.candle).coordinateToPrice(y),
      rowUnits: () => (this.sym ? this.R * this.sym.tickRefUnits : 1),
      gestureActive: () => this.gestureActive,
      liveMinutes: () => (this.live.book?.ready ? this.live.book.sortedBars() : null),
      // Stand des Live-Buchs: die Ebene holt die Minuten nur bei neuem Stand (snap nach einem
      // Neuverbinden kann die Folgenummer wiederholen, deshalb mit Beginn und Zahl der Minuten)
      liveRev: () => {
        const b = this.live.book;
        return b?.ready ? `${b.sym}|${b.seq}|${b.from}|${b.bars.size}` : '-';
      },
      depthWidth: () => (this.depth?.enabled ? this.depth.width : 0),
      footprintNumbers: () => this.mode === 'footprint' && this.rc.stats.lod === 3,
      blockDays: () => this.lqzBlockDays,
      refreshHover: () => {
        if (this.hoverReq || !this.onHover) return;
        this.hoverReq = requestAnimationFrame(() => {
          this.hoverReq = 0;
          this.onHover?.(this.hoverText());
        });
      },
    });
    this.chart.panes()[0]!.attachPrimitive(this.liqZones);
    this.candle.attachPrimitive(this.liqZones.labelPrimitive(() => this.mode === 'candle'));
    this.fp.attachPrimitive(this.liqZones.labelPrimitive(() => this.mode === 'footprint'));
    this.profile = new ProfileLayer(
      {
        chart: this.chart,
        apiBase: api.base,
        sym: () => this.sym ?? null,
        tfSec: () => this.tfSec,
        items: () => this.items,
        visibleTimeRange: () => this.visibleTimeRange(),
        priceToY: (price) =>
          (this.mode === 'footprint' ? this.fp : this.candle).priceToCoordinate(price),
        barsCoverFinal: (fromMs, toMs) => this.barsCoverFinal(fromMs, toMs),
        // H-1: Modus vom Gestenende, nicht die Detailstufe je Frame (sonst springt die Profilbreite)
        footprintActive: () => this.mode === 'footprint',
        // B2c D1: über den Liq-Zonen ohne deckenden Kastenhintergrund – nur wenn sie Zellen zeichnen
        zonesBelow: () => this.liqZones.drawingCells,
        gestureActive: () => this.gestureActive,
        limits: () => this.profileLimits,
        // W-4: Kacheln und Bars zuerst (die API hat 4 Datenbank-Slots)
        busy: () => {
          const f = this.fpQueue.stats;
          const b = this.barQueue.stats;
          return f.inFlight + f.queued + b.inFlight + b.queued > 0;
        },
      },
      this.queueFetch((p) => p === 0),
    );
    this.chart.panes()[0]!.attachPrimitive(this.profile);
    this.bigTrades = new BigTradesLayer(
      {
        chart: this.chart,
        apiBase: api.base,
        sym: () => this.sym ?? null,
        tf: () => this.tf,
        tfSec: () => this.tfSec,
        items: () => this.items,
        visibleTimeRange: () => this.visibleTimeRange(),
        priceToY: (price) =>
          (this.mode === 'footprint' ? this.fp : this.candle).priceToCoordinate(price),
        footprintActive: () => this.mode === 'footprint',
        gestureActive: () => this.gestureActive,
        busy: () => {
          const f = this.fpQueue.stats;
          const b = this.barQueue.stats;
          return f.inFlight + f.queued + b.inFlight + b.queued > 0;
        },
      },
      this.queueFetch((p) => p === 0),
    );
    this.chart.panes()[0]!.attachPrimitive(this.bigTrades);
    this.liq = new LiqLayer(
      {
        chart: this.chart,
        apiBase: api.base,
        sym: () => this.sym ?? null,
        tf: () => this.tf,
        tfSec: () => this.tfSec,
        items: () => this.items,
        visibleTimeRange: () => this.visibleTimeRange(),
        priceToY: (price) =>
          (this.mode === 'footprint' ? this.fp : this.candle).priceToCoordinate(price),
        gestureActive: () => this.gestureActive,
        busy: () => {
          const f = this.fpQueue.stats;
          const b = this.barQueue.stats;
          return f.inFlight + f.queued + b.inFlight + b.queued > 0;
        },
        liveLiqs: () => this.live.bookLive?.liqs ?? null,
        liveState: () => this.bookState(false),
      },
      this.queueFetch((p) => p === 0),
    );
    this.chart.panes()[0]!.attachPrimitive(this.liq);
    this.refill = new RefillLayer(
      {
        chart: this.chart,
        apiBase: api.base,
        sym: () => this.sym ?? null,
        tf: () => this.tf,
        tfSec: () => this.tfSec,
        items: () => this.items,
        visibleTimeRange: () => this.visibleTimeRange(),
        priceToY: (price) =>
          (this.mode === 'footprint' ? this.fp : this.candle).priceToCoordinate(price),
        gestureActive: () => this.gestureActive,
        busy: () => {
          const f = this.fpQueue.stats;
          const b = this.barQueue.stats;
          return f.inFlight + f.queued + b.inFlight + b.queued > 0;
        },
      },
      this.queueFetch((p) => p === 0),
    );
    this.chart.panes()[0]!.attachPrimitive(this.refill);
    this.cvdDiv = new DvLayer(
      {
        chart: this.chart,
        apiBase: api.base,
        sym: () => this.sym ?? null,
        tfSec: () => this.tfSec,
        items: () => this.items,
        visibleTimeRange: () => this.visibleTimeRange(),
        priceToY: (price) =>
          (this.mode === 'footprint' ? this.fp : this.candle).priceToCoordinate(price),
        cvdValue: (tSec) => this.cvdValueAt(tSec),
        cvdToY: (v) => this.cvdSeries?.priceToCoordinate(v) ?? null,
        serverHasLayer: () => this.cvdDivOffered,
        gestureActive: () => this.gestureActive,
        busy: () => {
          const f = this.fpQueue.stats;
          const b = this.barQueue.stats;
          return f.inFlight + f.queued + b.inFlight + b.queued > 0;
        },
      },
      this.queueFetch((p) => p === 0),
    );
    this.chart.panes()[0]!.attachPrimitive(this.cvdDiv);
    this.depth = new DepthLayer({
      sym: () => this.sym ?? null,
      priceToY: (price) =>
        (this.mode === 'footprint' ? this.fp : this.candle).priceToCoordinate(price),
      coordinateToPrice: (y) =>
        (this.mode === 'footprint' ? this.fp : this.candle).coordinateToPrice(y),
      rowUnits: () => (this.sym ? this.R * this.sym.tickRefUnits : 1),
      bookLive: () => this.live.bookLive,
      uiState: () => this.bookState(true),
      atLiveEdge: () => this.liveEdgeVisible(),
    });
    this.chart.panes()[0]!.attachPrimitive(this.depth);
    this.statsCtx.liq = (t) => this.liq.barSum(t);
    this.drawings = new DrawingLayer(this.drawSource, () => this.drawView());
    this.chart.panes()[0]!.attachPrimitive(this.drawings);
    this.candle.attachPrimitive(
      new DrawingAxisLabels(
        this.drawSource,
        () => this.drawView(),
        () => this.mode === 'candle',
      ),
    );
    this.fp.attachPrimitive(
      new DrawingAxisLabels(
        this.drawSource,
        () => this.drawView(),
        () => this.mode === 'footprint',
      ),
    );
    // Stats-Grid: High/Low Ratio aus den Leveln der gezeichneten Zeilengröße
    this.statsCtx.hlRatio = (t) => {
      // W-1: bei „nur Kerzen" keine Ratios aus noch gehaltenen Kacheln
      if (!ratioAllowed(this.footprintOff)) return null;
      const hit = this.lookupBar(t);
      if (!hit) return null;
      const [tile, bi, w] = hit;
      return highLowRatio(
        tile.row,
        tile.buy,
        tile.sell,
        tile.levelOffset[bi]!,
        tile.levelOffset[bi + 1]!,
        Math.floor(tile.low[bi]! / w),
        Math.floor(tile.high[bi]! / w),
      );
    };
    // Bereichsauswahl (zwei Klicks, Bar-genau); außerhalb des Auswahlmodus ohne Wirkung
    this.chart.subscribeClick((p) => {
      // Klick/Tipp, der nur ein offenes Menü geschlossen hat, löst im Chart nichts aus
      if (this.clickBlocked?.()) return;
      if (p.time !== undefined && this.profile.click(p.time as number)) this.onProfile?.();
    });

    this.chart.timeScale().subscribeVisibleLogicalRangeChange(this.onRangeChange);
    // Hover-Anzeige (W10): exakte Werte der Zelle unter dem Zeiger, als DOM-Text, höchstens einmal
    // je Animation-Frame berechnet (O(log Zeilen)); kein Neuzeichnen des Charts.
    this.chart.subscribeCrosshairMove((p) => {
      // Tiefenleiste: auch rechts vom letzten Bar (dort hat das Fadenkreuz keine Zeit)
      this.hoverPoint = p.point && (p.paneIndex ?? 0) === 0 ? { x: p.point.x, y: p.point.y } : null;
      this.hoverParam =
        p.point && p.time !== undefined
          ? { t: p.time as number, x: p.point.x, y: p.point.y, pane: p.paneIndex ?? 0 }
          : null;
      // Etappe 6: nur echte Zeigerbewegungen koppeln (ein von außen gesetztes Fadenkreuz hat kein
      // sourceEvent bzw. fällt in applyingSync) – keine Rückkopplung
      const user = !!p.sourceEvent && !this.applyingSync;
      if (user) {
        if (this.syncHorzHidden) this.restoreCrosshairLines();
        if (this.onPointerSync) {
          let price: number | null = null;
          if (p.point && (p.paneIndex ?? 0) === 0) {
            const v = (this.mode === 'footprint' ? this.fp : this.candle).coordinateToPrice(
              p.point.y,
            );
            price = v === null ? null : Math.round(v * this.rc.priceScale);
          }
          this.onPointerSync(p.time === undefined ? null : (p.time as number), price);
        }
      }
      // Auswahlvorschau: nur im Auswahlmodus mit gesetztem Anfang wird neu gezeichnet
      if (this.profile.selecting && !this.applyingSync)
        this.profile.pointer(p.time === undefined ? null : (p.time as number));
      if (this.hoverReq || !this.onHover) return;
      this.hoverReq = requestAnimationFrame(() => {
        this.hoverReq = 0;
        this.onHover?.(this.hoverText());
      });
    });
    const on = <K extends keyof HTMLElementEventMap>(
      el: HTMLElement | Window,
      ev: K,
      f: (e: HTMLElementEventMap[K]) => void,
    ) => {
      el.addEventListener(ev, f as EventListener, { passive: true });
      this.listeners.push(() => el.removeEventListener(ev, f as EventListener));
    };
    // Gesten (N1/K3/W7): Regeln in gesture.ts
    const g = this.gesture;
    const onWheel = () => g.wheel();
    on(container, 'pointerdown', () => {
      // von der Zeichenbedienung übernommen (Zeichnen, Griff ziehen): kein Pannen, keine Geste
      if (this.drawClaimed?.()) return;
      g.pointerDown();
      this.panePointer(true);
    });
    // auch außerhalb des Charts weiterziehen (z. B. Preisachse bis in die Werkzeugleiste)
    on(window, 'pointermove', (e) => {
      if (g.active || g.held) g.pointerMove(e.buttons);
    });
    on(window, 'pointerup', () => {
      g.pointerUp();
      this.panePointer(false);
      this.restoreSubScales();
    });
    on(window, 'pointercancel', () => {
      g.pointerUp();
      this.paneDragFrom = null;
      // abgebrochene (Touch-)Geste an einer Achse: Skala trotzdem wieder automatisch
      this.restoreSubScales();
    });
    on(window, 'blur', () => {
      g.pointerUp();
      this.paneDragFrom = null;
    });
    on(container, 'contextmenu', () => g.pointerUp());
    on(container, 'lostpointercapture', () => g.pointerUp());
    // Erfassungsphase: die Bibliothek zoomt im eigenen Rad-Handler und meldet den neuen Bereich sofort –
    // die Geste muss davor beginnen (sonst gälte ein Rad-Zoom nicht als Nutzergeste, z. B. für die
    // Kopplung des Zeitbereichs)
    container.addEventListener('wheel', onWheel, { passive: true, capture: true });
    this.listeners.push(() =>
      container.removeEventListener('wheel', onWheel, { capture: true } as EventListenerOptions),
    );
    const onVis = () => {
      if (document.visibilityState !== 'visible') g.pointerUp();
    };
    document.addEventListener('visibilitychange', onVis);
    this.listeners.push(() => document.removeEventListener('visibilitychange', onVis));
    const ro = new ResizeObserver(() => {
      g.resize();
      if (this.subs.length > 0) this.keepPaneHeights();
      // H7: Flächen mit Mindest-Chart-Höhe anlegen/entfernen (im nächsten Frame, nach dem Layout)
      requestAnimationFrame(() => this.syncSubPanes());
    });
    ro.observe(container);
    this.listeners.push(() => ro.disconnect());
  }

  /**
   * FetchFn einer Abfrage-Warteschlange dieses Panels (über den globalen Begrenzer, falls vorhanden);
   * auch für die TPO-Ansicht des Panels. `urgentIf`: Priorität des Bedarfs → sichtbarer Bereich?
   */
  queueFetch(urgentIf: (priority: number) => boolean): FetchFn {
    return queueFetch(this.svc, urgentIf);
  }

  /** Rückruf für die Hover-Anzeige (Text oder ''), gesetzt vom UI. */
  onHover: ((text: string) => void) | null = null;
  private hoverParam: { t: number; x: number; y: number; pane: number } | null = null;
  private hoverPoint: { x: number; y: number } | null = null;
  /** true = Klicks im Chart gerade ignorieren (ein Klick hat nur ein Menü geschlossen); vom UI gesetzt. */
  clickBlocked: (() => boolean) | null = null;
  /** Rückruf nach Änderungen am Profilzustand durch Chart-Eingaben (Bereich gewählt). */
  onProfile: (() => void) | null = null;
  private hoverReq = 0;

  /**
   * Hover-Text; über einem Bar mit fehlenden Big-Trade-Daten (Lücke, Live-Rand, …) zusätzlich deren
   * Minuten und Grund – eine dünne Lücken-Markierung ist so immer auflösbar.
   */
  hoverText(): string {
    const hp = this.hoverPoint;
    if (hp && this.depth.hits(hp.x)) return this.depth.hoverText(hp.x, hp.y);
    // Label einer geschätzten Zone am rechten Rand (auch rechts vom letzten Bar)
    if (hp && this.liqZones.hitsLabel(hp.x, hp.y)) return this.liqZones.hoverText(hp.x, hp.y, null);
    const t = this.hoverTextInner();
    const p = this.hoverParam;
    if (
      !p ||
      t.startsWith('Big Trade ') ||
      t.startsWith('Liquidation') ||
      t.startsWith('Tiefe') ||
      t.startsWith('Refill') ||
      t.startsWith('CVD-Divergenz')
    )
      return t;
    const notes = [
      this.bigTrades.barNote(p.t),
      this.liq.barNote(p.t),
      this.refill.barNote(p.t),
      this.liqZones.barNote(p.t),
    ]
      .filter(Boolean)
      .join(' · ');
    // geschätzte Zone unter dem Zeiger (nur Hauptpane): als Zusatz hinter den Zellwerten
    const lqz = p.pane === 0 ? this.liqZones.hoverText(p.x, p.y, p.t) : '';
    const all = [notes, lqz].filter(Boolean).join(' · ');
    return all ? (t ? `${t} · ${all}` : all) : t;
  }

  /** Text der Zelle unter dem Zeiger: Zeit, Zeilenintervall, Bid/Ask/Delta in Lots und Basiswährung. */
  private hoverTextInner(): string {
    const p = this.hoverParam;
    if (!p || !this.sym) {
      this.bigTrades.hoverText(Number.NaN, Number.NaN); // Hervorhebung aufheben
      return '';
    }
    const time = `${fmtShown(p.t * 1000)} ${zoneLabel(p.t * 1000, displayZone())}`;
    // Unterflächen (Volumen, Stats, …): Text der Fläche unter dem Zeiger
    if (p.pane > 0) {
      this.bigTrades.hoverText(Number.NaN, Number.NaN);
      const sub = this.subs.find((x) => x.series.getPane().paneIndex() === p.pane);
      return sub ? sub.hover(p, time) : time;
    }
    // über der Tiefenleiste (rechter Rand der Hauptpane): Zeile, Mengen, kumuliert
    const dep = p.pane === 0 ? this.depth.hoverText(p.x, p.y) : '';
    if (dep) return dep;
    // über einem Liquidations-Marker: dessen Werte
    const lq = p.pane === 0 ? this.liq.hoverText(p.x, p.y) : '';
    if (lq) return lq;
    // über einer Refill-Raute: deren Werte (Schätzung)
    const rf = p.pane === 0 ? this.refill.hoverText(p.x, p.y) : '';
    if (rf) return rf;
    // über einem CVD-Divergenz-Marker: Beschreibung in Alltagssprache
    const dv = p.pane === 0 ? this.cvdDiv.hoverText(p.x, p.y) : '';
    if (dv) return dv;
    // über einem Big-Trade-Marker (Hauptpane): dessen Werte (exakt)
    const big = p.pane === 0 ? this.bigTrades.hoverText(p.x, p.y) : '';
    if (big) return big;
    const s = this.mode === 'footprint' ? this.fp : this.candle;
    const price = s.coordinateToPrice(p.y);
    if (price === null) return '';
    const unit = Math.round(price * this.rc.priceScale);
    // über einem gezeichneten Profil: dessen Zeile (exakte Werte)
    const prof = this.profile.hoverText(p.x, unit);
    // Profil: Datum steht im Sitzungsetikett, hier nur die Uhrzeit des Bars
    if (prof)
      return `${prof} · Bar ${fmtShown(p.t * 1000).slice(11)} ${zoneLabel(p.t * 1000, displayZone())}`;
    // N8: wo Kerzen gezeichnet werden, Kerzenwerte zeigen (keine Footprint-Werte aus dem Cache)
    const candles = this.mode === 'candle' || this.rc.stats.lod === 1;
    const hit = candles ? null : this.lookupBar(p.t);
    if (candles) {
      const it = this.items[indexAtOrBefore(this.items, p.t)];
      if (!it || it.time !== p.t) return `${time}`;
      const px2 = (u: number) => exactDecimal(u, this.sym.priceDecimals);
      // wichtigste Werte zuerst, die Zeit (steht auch an der Achse) zuletzt
      const ohlc = `O ${px2(it.o)} · H ${px2(it.h)} · L ${px2(it.l)} · C ${px2(it.c)}`;
      if (!it.live) return `${ohlc} · ${time}`;
      const q2 = (lots: number, signed = false) => fmtQty(lots, this.sym.qtyDecimals, signed);
      return `${ohlc} · V ${q2(it.v)} · Δ ${q2(it.b - it.s, true)} · vorläufig (live) · ${time}`;
    }
    const liveIt = this.items[indexAtOrBefore(this.items, p.t)];
    const liveNote = liveIt?.time === p.t && liveIt.live ? ' · Kerze vorläufig (live)' : '';
    if (!hit) return `${time}${liveNote}`;
    const [tile, bi, width] = hit;
    const row = Math.floor(unit / width);
    let lo = tile.levelOffset[bi]!;
    let hi = tile.levelOffset[bi + 1]!;
    while (lo < hi) {
      const m = (lo + hi) >>> 1;
      if (tile.row[m]! < row) lo = m + 1;
      else hi = m;
    }
    const pd = this.sym.priceDecimals;
    const qd = this.sym.qtyDecimals;
    const base = baseAsset(this.sym);
    const px = (u: number) => exactDecimal(u, pd);
    const q = (lots: number, signed = false) => fmtQty(lots, qd, signed);
    const iv = `${px(row * width)}–${px((row + 1) * width)}`;
    if (lo >= tile.levelOffset[bi + 1]! || tile.row[lo] !== row)
      return `Zeile ${iv}: keine Trades${liveNote} · ${time}`;
    const b = tile.buy[lo]!;
    const sl = tile.sell[lo]!;
    // kompakt, wichtigste Werte zuerst (exakt in Basiswährung; Lots nur in der Diagnose)
    return `Zeile ${iv} · Bid ${q(sl)} · Ask ${q(b)} · Δ ${q(b - sl, true)} ${base}${liveNote} · ${time}`;
  }

  /** Kachel und Bar-Index zur Zeit t (aktuelle Zeilengröße, sonst die vorige), mit Zeilenbreite. */
  private lookupBar(t: number): [PreparedTile, number, number] | null {
    const cands: [string, number, number][] = [[this.rc.series, this.rc.n, this.rc.width]];
    if (this.rc.prev) cands.push([this.rc.prev.series, this.rc.prev.n, this.rc.prev.width]);
    for (const [series, n, width] of cands) {
      const st = this.fpStore?.get(series, Math.floor(t / (n * this.tfSec)));
      if (!st || st === 'rejected') continue;
      const bi = st.slot[(t - st.fromSec) / this.tfSec];
      if (bi !== undefined && bi >= 0) return [st, bi, width];
    }
    return null;
  }

  // ---------------------------------------------------------------- Zeichnungen

  /**
   * Abbildung für Zeichnungen in diesem Moment: Zeit ↔ x über die Bars des Fensters (lib/time-axis.ts,
   * Anteil innerhalb des Bars, außerhalb linear), Preis ↔ y über die sichtbare Serie. null, solange
   * nichts gezeichnet ist (keine Bars, TPO-Ansicht).
   */
  private drawHost(): DrawHost | null {
    if (this.suspended || !this.sym || this.items.length === 0) return null;
    const ts = this.chart.timeScale();
    const map = axisMapOf((l) => ts.logicalToCoordinate(l as never));
    if (!map) return null;
    const items = this.items;
    const tf = this.tfSec;
    const series = this.mode === 'footprint' ? this.fp : this.candle;
    const scale = this.rc.priceScale;
    const pane = this.chart.paneSize(0);
    const footprint = this.mode === 'footprint';
    const host: DrawHost = {
      xOfTime: (t) => {
        const L = fracLogical(items, t / 1000, tf);
        return L === null ? null : map.x0 + L * map.bs;
      },
      timeOfX: (x) => {
        const t = timeOfFracLogical(items, (x - map.x0) / map.bs, tf);
        return t === null ? null : t * 1000;
      },
      yOfPrice: (u) => series.priceToCoordinate(u / scale),
      priceOfY: (y) => {
        const p = series.coordinateToPrice(y);
        return p === null ? null : p * scale;
      },
      size: () => ({ w: pane.width, h: pane.height }),
      snapBar: (t, y) => {
        const i = indexAtOrBefore(items, t / 1000);
        const it = items[i];
        if (!it || t / 1000 >= it.time + tf) return null;
        const bar: SnapBar = { t: it.time * 1000, o: it.o, h: it.h, l: it.l, c: it.c };
        // Footprint: zusätzlich POC und die Mitte der Zeile unter dem Zeiger (aus der Kachel, O(1));
        // die Zeilenmitte rastet nur bei ausreichend hohen Zeilen und nah an der Mitte (geometry.snap)
        const hit = footprint ? this.lookupBar(it.time) : null;
        if (hit) {
          const [tile, bi, w] = hit;
          const u = host.priceOfY(y);
          const ya = host.yOfPrice(it.c);
          const yb = host.yOfPrice(it.c + w);
          const pxPerUnit = ya === null || yb === null ? 0 : Math.abs(yb - ya) / w;
          Object.assign(bar, footprintSnap(tile.poc[bi]!, w, u, pxPerUnit));
        }
        return bar;
      },
      // Format der Preisachse (gleiche Stellen wie ihre Beschriftung): ein Etikett macht die Achse nie
      // breiter (sonst verschöbe sich der sichtbare Bereich beim Zeichnen)
      fmtPrice: (u) => series.priceFormatter().format(u / scale),
      fmtTime: (t) => fmtShown(t),
      spanOf: (a, b) => spanOf(items, a, b, tf),
      edgeX: (t) => {
        const L = fracLogical(items, t / 1000, tf);
        return L === null ? null : map.x0 + (L - 0.5) * map.bs;
      },
    };
    return host;
  }

  /**
   * Bars der Ansicht für das Messwerkzeug (drawings/measure.ts): Fenster, Zeitrahmen, Datenstand,
   * abgedeckte Zeit der geladenen Abschnitte und Datenbereich (Ende = Live-Rand); null ohne Bars.
   */
  measureData(): MeasureData | null {
    if (this.suspended || !this.sym || !this.win || this.items.length === 0) return null;
    const span = chunkSpanSec(this.tfSec);
    const cover: [number, number] = [this.win[0] * span, (this.win[1] + 1) * span];
    const [df, dt] = this.dataRangeSec();
    // dataTo aus /symbols ist tagesgenau: reicht das Fenster bis ans Datenende, endet die Datenlage am
    // letzten Bar (Live-Rand), nicht erst am Ende des Tages
    const last = this.items[this.items.length - 1]!.time + this.tfSec;
    const end = cover[1] >= dt ? Math.min(dt, Math.max(last, this.liveEdgeMs / 1000)) : dt;
    return {
      items: this.items,
      tfSec: this.tfSec,
      rev: this.barsRev,
      cover,
      data: [df, end],
      cap: this.capChunks() * BAR_CHUNK_BARS,
    };
  }

  /** Zeitrahmen (s) und Symbol der Ansicht (Messwerte, Bereichsprofil-Übergabe) */
  get timeframeSec(): number {
    return this.tfSec;
  }

  private savedHandles: {
    scroll: ReturnType<IChartApi['options']>['handleScroll'];
    scale: ReturnType<IChartApi['options']>['handleScale'];
  } | null = null;

  /**
   * Scrollen/Zoomen des Charts sperren (Zeichnen, Griff ziehen) bzw. die vorigen Einstellungen genau
   * wiederherstellen. Idempotent; die Bedienung gibt bei Abbruch (pointercancel, Fensterwechsel, Esc)
   * immer frei.
   */
  lockInteraction(on: boolean): void {
    if (on) {
      if (this.savedHandles) return;
      const o = this.chart.options();
      this.savedHandles = {
        scroll: structuredClone(o.handleScroll),
        scale: structuredClone(o.handleScale),
      };
      this.chart.applyOptions({ handleScroll: false, handleScale: false });
    } else if (this.savedHandles) {
      const s = this.savedHandles;
      this.savedHandles = null;
      this.chart.applyOptions({ handleScroll: s.scroll, handleScale: s.scale });
    }
  }

  get interactionLocked(): boolean {
    return this.savedHandles !== null;
  }

  destroy(): void {
    this.destroyed = true;
    if (this.syncEvalTimer) clearTimeout(this.syncEvalTimer);
    this.onPointerSync = null;
    this.onUserRange = null;
    this.live.close();
    if (this.liveReq) cancelAnimationFrame(this.liveReq);
    if (this.liveRetry) clearTimeout(this.liveRetry);
    this.cancelReload();
    if (this.hoverReq) cancelAnimationFrame(this.hoverReq);
    this.barQueue.cancelAll();
    this.fpQueue.cancelAll();
    this.profile.destroy();
    this.bigTrades.destroy();
    this.liq.destroy();
    this.refill.destroy();
    this.cvdDiv.destroy();
    this.liqZones.destroy();
    for (const f of this.listeners) f();
    this.gesture.dispose();
    this.cancelRetry?.();
    this.cancelSymbolsRefresh?.();
    if (this.frameReq) cancelAnimationFrame(this.frameReq);
    this.chart.remove();
    // große Daten sofort freigeben (falls noch irgendwo ein Verweis auf den Controller hängt)
    this.items = [];
    this.symbols = [];
    this.wantedFp.clear();
    this.requestCfg.clear();
    this.deferredTiles.clear();
    this.statsCtx.reset();
    this.rc.store = null;
    this.rc.prev = null;
    const self = this as unknown as { bars: unknown; fpStore: unknown };
    self.bars = null;
    self.fpStore = null;
    this.scratch = new Float64Array(0);
    this.scratch2 = new Float64Array(0);
  }

  /**
   * Start: /symbols laden, Symbol/tf wählen (tf nur aus dem Angebot des Servers), optional Ansicht um
   * `atSec` (URL-Parameter at) statt am rechten Datenrand. Danach /symbols alle SYMBOLS_REFRESH_MS
   * neu laden (neue Symbole, dataTo, geänderte Kachelkonfiguration).
   */
  async init(
    sym?: string,
    tf = '1m',
    rowMode: 'auto' | number = 'auto',
    atSec?: number,
  ): Promise<void> {
    if (rowMode !== 'auto') {
      this.rAuto = false;
      this.manualR = rowMode;
    }
    let r;
    try {
      r = await this.svc.symbols.load(REFETCH_TIMEOUT_MS * 3);
    } catch (e) {
      this.blocked = e instanceof Error ? e.message : String(e);
      throw e;
    }
    this.blocked = ''; // erneuter Start nach einem Fehler (App wiederholt init)
    if (this.destroyed) return;
    this.symbols = r.symbols;
    // Etappe B: Live-Kanäle nur, wenn der Server sie anbietet (sonst bliebe ch beim alten Server ein 400)
    this.svc.live.setOffered(r.live?.channels);
    this.profileLimits = r.limits?.profile ?? null;
    this.bigTradesMaxMin = r.limits?.bigtrades?.maxMinUsdt ?? null;
    this.lqzBlockDays = r.limits?.liqzones?.blockDays ?? 7;
    this.cvdDivOffered = r.limits?.cvdDiv !== undefined;
    const s = this.symbols.find((x) => x.name === sym) ?? this.symbols[0];
    if (!s) throw new Error('keine Symbole');
    const tfs = offeredTimeframes(s);
    const tf0 = tfs.includes(tf) ? tf : (tfs.find((x) => x === '1m') ?? tfs[0] ?? '1m');
    let anchor: Anchor | null = null;
    atSec = parseAt(atSec, s.dataFrom, s.dataTo);
    if (atSec !== undefined) {
      const paneW = this.chart.paneSize(0).width || 1200;
      anchor = {
        centerSec: atSec,
        logicalWidth: paneW / startBarSpacing(this.rc.type, paneW),
        at: true,
      };
    }
    this.setSeries(s.name, tf0, anchor);
    this.scheduleSymbolsRefresh();
  }

  /**
   * Zuletzt gesetzter Bereich bis zum nächsten Frame: die Bibliothek übernimmt setVisibleLogicalRange
   * erst beim Zeichnen; mehrere Fensterwechsel im selben Frame lasen sonst einen veralteten Bereich.
   */
  private pendingRange: { from: number; to: number } | null = null;

  private logicalRange(): { from: number; to: number } | null {
    return this.pendingRange ?? this.chart.timeScale().getVisibleLogicalRange();
  }

  /**
   * Mitte des Ausschnitts auf die Mitte von r legen, Bar-Abstand exakt behalten (scrollToPosition =
   * Abstand des letzten Bars zum rechten Rand). setVisibleLogicalRange verkleinerte den Bar-Abstand
   * bei jedem Fensterwechsel leicht (gemessen 46 → 42,9 px).
   */
  private setRange(r: { from: number; to: number }, spacing?: number): void {
    const ts = this.chart.timeScale();
    const bs = spacing ?? this.pendingSpacing ?? ts.options().barSpacing;
    if (spacing !== undefined) ts.applyOptions({ barSpacing: spacing });
    const w = ts.width() || this.chart.paneSize(0).width || 1200;
    const W = w / bs;
    const c = (r.from + r.to) / 2;
    ts.scrollToPosition(c + W / 2 - (this.items.length - 1), false);
    if (!this.pendingRange) {
      requestAnimationFrame(() => {
        this.pendingRange = null;
        this.pendingSpacing = null;
      });
    }
    this.pendingRange = { from: c - W / 2, to: c + W / 2 };
    if (spacing !== undefined) this.pendingSpacing = spacing;
  }

  private pendingSpacing: number | null = null;

  /** Bildmitte auf die Zeit t legen, sobald die Pane eine Breite hat (höchstens 60 Frames warten). */
  private centerAt(t: number, tries: number, spacing: number): void {
    const w = this.chart.timeScale().width();
    if (!w && tries < 60) {
      requestAnimationFrame(() => {
        if (!this.destroyed) this.centerAt(t, tries + 1, spacing);
      });
      return;
    }
    // Bar-Abstand explizit (options() liefert direkt nach applyOptions noch den alten Wert)
    const width = (w || 1200) / spacing;
    const c = logicalIndexOfTime(this.items, t, this.tfSec);
    this.setRange({ from: c - width / 2, to: c + width / 2 }, spacing);
    if (this.anchor?.at) this.anchor = null;
  }

  /** Rückruf, wenn sich die Symbolliste oder ihre Daten (dataTo) geändert haben. */
  onSymbols: (() => void) | null = null;
  private cancelSymbolsRefresh: (() => void) | null = null;

  /** /symbols-Auffrischung (app-weit eine, symbols-hub.ts) abonnieren. */
  private scheduleSymbolsRefresh(): void {
    this.cancelSymbolsRefresh?.();
    this.cancelSymbolsRefresh = this.svc.symbols.subscribe(
      (r) => {
        if (this.destroyed) return;
        this.svc.live.setOffered(r.live?.channels);
        const s = r.symbols.find((x) => x.name === this.sym.name);
        if (s && tileConfigChanged(this.sym, s)) this.applyNewSymbols(r.symbols);
        else {
          // gleiche Kachelkonfiguration: nur Liste und Datenbereich übernehmen
          this.symbols = r.symbols;
          if (s) this.sym = s;
        }
        this.onSymbols?.();
      },
      (e) => {
        // 5: neuere API nach einem Deployment → sichtbar „Seite neu laden"; Netzfehler still (nächster
        // Versuch durch die Auffrischung, bei 503/429 früher)
        if (!this.destroyed && e instanceof IncompatibleServerError) this.blocked = SERVER_MISMATCH;
      },
    );
  }

  /** Zeitrahmen, die der Server für das aktuelle Symbol anbietet (aufsteigend). */
  timeframes(): string[] {
    return this.sym ? offeredTimeframes(this.sym) : [];
  }

  /** Ende der Daten (ms, exklusiv) des aktuellen Symbols. */
  dataTo(): number {
    return this.sym?.dataTo ?? 0;
  }

  // ---------------------------------------------------------------- Einstellungen (vom UI)

  /**
   * H-2: Chart ruht (TPO-Ansicht): keine Anfragen, keine Bewertung; Symbol-/tf-Wechsel werden vorgemerkt
   * und beim Fortsetzen angewendet.
   */
  suspend(): void {
    this.suspended = true;
    this.barQueue.cancelAll();
    this.fpQueue.cancelAll();
    this.profile.suspended = true;
    this.profile.frame();
    this.bigTrades.suspended = true;
    this.bigTrades.frame();
    this.liq.suspended = true;
    this.liq.frame();
    this.refill.suspended = true;
    this.refill.frame();
    this.cvdDiv.suspended = true;
    this.cvdDiv.frame();
    this.liqZones.suspended = true;
    // Etappe 6: die Live-Verbindung freigeben, solange das Panel TPO zeigt (spart eine Verbindung zum
    // Host und einen Platz im Begrenzer); das Symbol bleibt vorgemerkt
    this.live.detach();
    this.updatePriceLine();
  }

  resume(): void {
    if (!this.suspended) return;
    this.suspended = false;
    this.scheduleLiveApply();
    this.profile.suspended = false;
    this.bigTrades.suspended = false;
    this.liq.suspended = false;
    this.refill.suspended = false;
    this.cvdDiv.suspended = false;
    this.liqZones.suspended = false;
    this.liqZones.redraw();
    const p = this.pending;
    this.pending = null;
    if (p && this.sym) {
      if (p.sym !== this.sym.name) this.setSeries(p.sym, p.tf, null);
      else if (p.tf !== this.tf) this.setTimeframe(p.tf);
      else this.ensureWindow();
    } else this.ensureWindow();
    // erst nach einem vorgemerkten Symbolwechsel verbinden (nie kurz das alte Symbol)
    this.live.attach();
    this.evaluate();
    this.scheduleFrame();
  }

  get isSuspended(): boolean {
    return this.suspended;
  }

  private suspended = false;
  private pending: { sym: string; tf: string } | null = null;

  setSymbol(name: string): void {
    if (this.suspended) {
      this.pending = { sym: name, tf: this.pending?.tf ?? this.tf };
      return;
    }
    if (name === this.sym?.name) return;
    this.setSeries(name, this.tf, null);
  }

  setTimeframe(tf: string): void {
    if (this.suspended && this.sym) {
      this.pending = { sym: this.pending?.sym ?? this.sym.name, tf };
      return;
    }
    if (!this.sym || tf === this.tf) return;
    const a = this.currentAnchor();
    // W8: beim Wechsel auf einen feineren tf die Mitte des alten Bars verankern, nicht seinen Beginn
    if (a) a.centerSec = tfSwitchAnchorTime(a.centerSec, this.tfSec, tfSeconds(tf));
    this.profile.cancelSelect(); // der Anfang einer laufenden Auswahl ist ein Bar des alten tf
    this.setSeries(this.sym.name, tf, a);
  }

  setType(t: FootprintType): void {
    this.rc.type = t;
    this.colorRefDirty = true;
    // Unberührte Startansicht: Bar-Abstand passend zum Typ (Bid×Ask braucht ≥ 80 px für Zahlen)
    this.initialView = this.stillInitial(this.logicalRange(), this.items.length);
    if (this.initialView && this.items.length > 0) {
      const ts = this.chart.timeScale();
      ts.applyOptions({ barSpacing: startBarSpacing(t, this.chart.paneSize(0).width || 1200) });
      this.scrollToEdge();
      requestAnimationFrame(() => {
        if (!this.destroyed) this.evaluate();
      });
    }
    this.evaluate();
  }

  setColorMode(m: ColorMode): void {
    this.rc.colorMode = m;
    this.rc.palette = palette(m);
    this.redraw();
  }

  /**
   * Footprint-Marken und Stats-Grid (P4). Typwechsel über setType (Bar-Abstand/Detailstufe); Marken
   * werden je Kachel beim nächsten Zeichnen (einmal je Optionswechsel) berechnet, nicht je Frame.
   */
  setFootprintOptions(o: FootprintOptions, vaPct: number): void {
    const rc = this.rc;
    // „nur Kerzen": Footprint ganz aus – keine Kacheln, Kerzen in jeder Zoomstufe; Profil und Stats bleiben
    if (o.footprint === this.footprintOff) {
      this.footprintOff = !o.footprint;
      if (this.footprintOff) {
        // Gehaltene Kacheln bleiben bewusst im Cache (sofortige Rückkehr ohne Neuladen). Freigegeben werden
        // sie nur beim Symbolwechsel oder einer neuen Kachelkonfiguration (neuer Kachelspeicher), sonst über das LRU-Zellbudget (≤ 2 Mio.
        // Zellen); ein Zeitrahmenwechsel gibt sie nicht frei, sie altern dort über das LRU aus.
        this.fpQueue.cancelAll();
        this.wantedFp.clear();
      }
      this.evaluate();
      this.refreshStats();
    }
    rc.mode = o.mode;
    rc.showPoc = o.poc;
    rc.showDeltaPoc = o.deltaPoc;
    rc.showBarVa = o.barVa;
    rc.vaPct = vaPct;
    rc.imbalance = o.imbalance ? { ...o.imb } : null;
    if (o.type !== rc.type) this.setType(o.type);
    this.setStats(o.stats, o.statsRows);
    this.redraw();
  }

  /** Stats-Grid in einer zweiten Pane (an/aus, Zeilen). */
  setStats(on: boolean, rows: StatRow[]): void {
    this.statsCtx.rows = [...rows];
    const sums = on && rows.some((r) => LIQ_STAT_ROWS.includes(r));
    if (sums !== this.liq.sumsWanted) {
      this.liq.sumsWanted = sums;
      this.liq.changed();
      this.updateLiveChannels();
    }
    if (on && !this.barsStats) {
      // einmal je Sitzung: Bars mit Stats-Spalten neu laden (Ansicht bleibt), danach immer mit stats=1
      this.barsStats = true;
      if (this.sym) this.setSeries(this.sym.name, this.tf, this.currentAnchor());
    }
    this.statsWanted = on;
    let created = false;
    if (on && !this.statsSeries) {
      const total = this.paneTotal();
      let series: ISeriesApi<'Custom', Time, StatsItem | WhitespaceData<Time>> | null = null;
      const entry = this.addSub(() => {
        // Preisachse der Pane bleibt (eine unsichtbare rechte Achse in nur einer Pane bringt
        // lightweight-charts 5.3 zum Absturz), zeigt aber nichts: leere Beschriftung, keine Striche
        const s = this.chart.addCustomSeries(
          new StatsSeriesView(this.statsCtx),
          { priceFormat: { type: 'custom', formatter: () => '', minMove: 1 } },
          this.chart.panes().length,
        );
        series = s;
        s.priceScale().applyOptions({ ticksVisible: false, borderVisible: false });
        return {
          id: 'stats',
          rank: SUB_PANE_RANK.stats,
          series: s,
          heightKey: STATS_HEIGHT_KEY,
          resolve: (want, t) => {
            const n = this.statsCtx.rows.length;
            return clampStatsHeight(want ?? statsDefaultHeight(n), n, t);
          },
          dragged: (h) => statsKeptHeight(h, this.statsCtx.rows.length),
          hover: (q, time) => this.statsHover(q, time),
          setItems: (items) => s.setData(items as StatsItem[]),
          autoScale: false,
          logoTop: false,
        };
      });
      if (entry && series) {
        this.statsSeries = series;
        created = true;
        this.subAdded(entry, total);
        this.refreshStats();
      }
    } else if (!on && this.statsSeries) {
      this.removeSub('stats');
      this.statsSeries = null;
    }
    // Höhe nur beim Einschalten bzw. bei geänderter Zeilenzahl setzen; die vom Nutzer gezogene Höhe
    // (je Gerät und Seite gemerkt) bleibt bei allen anderen Optionen und nach dem Neuladen erhalten
    const sub = this.subs.find((x) => x.id === 'stats');
    if (sub && on) {
      const h = statsPaneHeight({
        created,
        rows: rows.length,
        prevRows: this.statsRowCount,
        stored: loadPaneHeight(STATS_HEIGHT_KEY, this.paneSide),
        current: sub.series.getPane().getHeight(),
      });
      if (h !== null) {
        sub.want = h;
        this.layoutPanes(undefined, true);
        this.keepPaneHeights();
      }
    }
    this.statsRowCount = on ? rows.length : 0;
    this.statsSeries?.applyOptions({});
  }

  /** Hover-Text im Stats-Grid (y relativ zur Pane): Zeile und exakter Wert des Bars. */
  private statsHover(p: { t: number; y: number }, time: string): string {
    const i = indexAtOrBefore(this.items, p.t);
    const it = this.items[i];
    if (!it || it.time !== p.t) return time;
    const txt = statsHoverText(
      this.statsCtx.rows,
      p.y,
      this.statsCtx.stats.rowPx,
      (id) => {
        if (id === 'hiRatio' || id === 'loRatio') {
          const r = this.statsCtx.hlRatio?.(p.t);
          return r ? r[id === 'hiRatio' ? 0 : 1] : null;
        }
        if (id === 'liqLong' || id === 'liqShort') {
          const r = this.liq.barSum(p.t);
          return r ? r[id === 'liqLong' ? 0 : 1] : null;
        }
        return this.statsCtx.cols[id]?.[i] ?? null;
      },
      this.statsCtx.notes,
      this.sym.qtyDecimals,
      baseAsset(this.sym),
    );
    return txt ? `${txt} · ${time}` : time;
  }

  private statsRowCount = 0;
  /** Höhen der Unterflächen beim Zeigerdruck (Erkennung „Trenner gezogen"), sonst null */
  private paneDragFrom: Map<string, number> | null = null;

  /**
   * Schaltbare Unterflächen (sub-panes.ts SUB_PANE_TOGGLES) an/aus – heute die Volumenbalken. Keine
   * eigene Abfrage: die Werte stehen in den Bars des Fensters.
   */
  setSubPanes(t: SubPaneToggles, cvdMode: CvdMode = 'day'): void {
    this.subWanted = { ...t };
    const modeChanged = cvdMode !== this.cvdMode;
    this.cvdMode = cvdMode;
    this.syncSubPanes();
    if (modeChanged) this.refreshCvd();
  }

  /** Gewünschte schaltbare Unterflächen (URL) */
  private subWanted: Partial<SubPaneToggles> = {};
  /** Gewünscht, aber wegen zu kleiner Chart-Höhe nicht angelegt (H7) */
  private subHidden: SubPaneId[] = [];

  /**
   * Schaltbare Unterflächen anlegen/entfernen: gewünscht und die Chart-Höhe reicht (sub-panes.ts
   * subPaneFits). Bei Schalterwechsel und Größenänderung; die Summe der Pane-Höhen hängt nicht davon ab,
   * welche Flächen bestehen – kein Hin und Her.
   */
  private syncSubPanes(): void {
    if (this.destroyed) return;
    const total = this.paneTotal();
    const hidden: SubPaneId[] = [];
    for (const t of SUB_PANE_TOGGLES) {
      const want = !!this.subWanted[t.id];
      const fits = subPaneFits(t.id, total);
      if (want && !fits) hidden.push(t.id);
      if (t.id === 'vol') this.setVolBars(want && fits);
      else if (t.id === 'cvd') this.setCvdLine(want && fits);
    }
    this.subHidden = hidden;
  }

  /** Volumenbalken an/aus: Unterfläche direkt unter der Hauptpane (Rang in sub-panes.ts). */
  private setVolBars(on: boolean): void {
    if (on === (this.volSeries !== null)) return;
    if (!on) {
      this.removeSub('vol');
      this.volSeries = null;
      this.volView = null;
      return;
    }
    const total = this.paneTotal();
    const view = new VolumeSeriesView();
    view.qtyDecimals = this.sym?.qtyDecimals ?? 3;
    let series: ISeriesApi<'Custom', Time, VolumeItem | WhitespaceData<Time>> | null = null;
    const entry = this.addSub(() => {
      const s = this.chart.addCustomSeries(
        view,
        { priceFormat: this.volPriceFormat() },
        this.chart.panes().length,
      );
      series = s;
      s.priceScale().applyOptions({ scaleMargins: { top: VOLUME_TOP_MARGIN, bottom: 0 } });
      return {
        id: 'vol',
        rank: SUB_PANE_RANK.vol,
        series: s,
        heightKey: VOLUME_HEIGHT_KEY,
        resolve: (want, t) => clampVolumeWant(want ?? volumeDefaultHeight(t), t),
        dragged: (h, t) => clampVolumeWant(h, t),
        hover: (p, time) => {
          const it = this.items[indexAtOrBefore(this.items, p.t)];
          if (!it || it.time !== p.t || !this.sym) return time;
          return `${volumeHoverText(it, this.sym.qtyDecimals, baseAsset(this.sym))} · ${time}`;
        },
        setItems: (items) => s.setData(items as VolumeItem[]),
        applyUpdates: (updates) => forwardBarUpdates(updates, [s]),
        autoScale: true,
        logoTop: true,
      };
    });
    if (!entry || !series) return;
    this.volView = view;
    this.volSeries = series;
    this.subAdded(entry, total);
  }

  /** CVD-Linie an/aus: Unterfläche zwischen Volumen und Stats (Rang in sub-panes.ts). */
  private setCvdLine(on: boolean): void {
    if (on === (this.cvdSeries !== null)) return;
    if (!on) {
      this.cvdSeries?.detachPrimitive(this.cvdDiv.cvdPrimitive);
      this.removeSub('cvd');
      this.cvdSeries = null;
      this.cvdView = null;
      this.cvdCols = null;
      return;
    }
    const total = this.paneTotal();
    const view = new CvdSeriesView();
    view.anchor = () => this.cvdAnchor();
    let series: ISeriesApi<'Custom', Time, CvdDatum> | null = null;
    const entry = this.addSub(() => {
      const s = this.chart.addCustomSeries(
        view,
        {
          priceFormat: this.volPriceFormat(),
          // „fortlaufend": Skala über die angezeigten (verankerten) Werte; „je Tag": Standard
          autoscaleInfoProvider: (base: () => AutoscaleInfo | null) => this.cvdAutoscale(base),
        },
        this.chart.panes().length,
      );
      series = s;
      s.priceScale().applyOptions({ scaleMargins: { top: 0.2, bottom: 0.1 } });
      return {
        id: 'cvd',
        rank: SUB_PANE_RANK.cvd,
        series: s,
        heightKey: CVD_HEIGHT_KEY,
        resolve: (want, t) => clampCvdWant(want ?? cvdDefaultHeight(t), t),
        dragged: (h, t) => clampCvdWant(h, t),
        hover: (p, time) => this.cvdHover(p, time),
        setItems: () => this.refreshCvd(),
        applyUpdates: (updates) => this.cvdLiveUpdates(updates),
        autoScale: true,
        logoTop: true,
      };
    });
    if (!entry || !series) return;
    this.cvdView = view;
    this.cvdSeries = series;
    (series as ISeriesApi<'Custom', Time, CvdDatum>).attachPrimitive(this.cvdDiv.cvdPrimitive);
    this.subAdded(entry, total);
  }

  /** CVD-Linie: Serie, Modus und Spalten des Fensters (null = aus) */
  private cvdSeries: ISeriesApi<'Custom', Time, CvdDatum> | null = null;
  private cvdView: CvdSeriesView | null = null;
  /** gewählter Modus (URL); wirksam ist effectiveCvdMode (bei ≥ 1d immer fortlaufend) */
  private cvdMode: CvdMode = 'day';
  private cvdCols: CvdColumns | null = null;
  /** Eingaben der letzten Rechnung (Live schreibt mit denselben fort, ohne gapChunks je Tick) */
  private cvdIn: CvdInput | null = null;
  private cvdEff: { mode: CvdMode; note: string } = { mode: 'day', note: '' };
  /** Zahl der Items beim letzten Setzen der CVD-Daten (Live: nur das Ende einzeln nachführen) */
  private cvdLen = 0;
  /** Anker „ab linkem Bildrand": Merker (Index der ersten sichtbaren Kerze, Datenstand) */
  private cvdAnchorKey = '';
  private cvdAnchorVal: CvdAnchor | null = null;
  private cvdRev = 0;

  /** Eingaben der CVD-Rechnung – dieselben wie für die Stats-Zeile „CVD Tag" (refreshStats). */
  private cvdInput(): CvdInput {
    const span = chunkSpanSec(this.tfSec);
    return {
      offsetH: this.profile.offsetH,
      tfSec: this.tfSec,
      windowStartSec: this.win ? this.win[0] * span : Infinity,
      gaps: this.win
        ? this.bars.gapChunks(this.win[0], this.win[1]).map((c) => [c * span, (c + 1) * span])
        : [],
    };
  }

  /** CVD des Fensters neu (Fensterwechsel, Tagesgrenze/Modus geändert) und als Linie setzen. */
  private refreshCvd(): void {
    const series = this.cvdSeries;
    if (!series) return;
    this.cvdRev++;
    this.cvdEff = effectiveCvdMode(this.cvdMode, this.tfSec, this.tf);
    if (this.cvdView)
      this.cvdView.legend = cvdLegend({
        mode: this.cvdEff.mode,
        aligned: cvdAligned(this.profile.offsetH, this.tfSec),
        note: this.cvdEff.note,
      });
    if (!this.sym || this.items.length === 0) {
      this.cvdCols = null;
      this.cvdIn = null;
      this.cvdLen = 0;
      series.setData([]);
      return;
    }
    this.cvdIn = this.cvdInput();
    this.cvdCols = computeCvd(this.items, this.cvdIn, this.cvdEff.mode);
    series.setData(cvdPoints(this.items, this.cvdCols, this.sym.qtyDecimals));
    this.cvdLen = this.items.length;
  }

  /**
   * Live (H2): nur die betroffenen Punkte am Ende aus dem jeweils vorigen fortschreiben (laufende bzw.
   * neue Kerze) – keine Neuberechnung der ganzen Reihe, Arrays wachsen nur bei neuen Kerzen. Eine
   * Korrektur weiter vorn ändert alle späteren Werte des Abschnitts: dann alles neu.
   */
  private cvdLiveUpdates(updates: readonly { item: BarItem; historical: boolean }[]): void {
    const series = this.cvdSeries;
    if (!series || !this.sym || updates.length === 0) return;
    let first = Infinity;
    for (const u of updates) first = Math.min(first, indexAtOrBefore(this.items, u.item.time));
    if (!(first >= this.cvdLen - 1) || !this.cvdCols || !this.cvdIn) {
      this.refreshCvd();
      return;
    }
    this.cvdCols = extendCvd(this.cvdCols, this.items, first, this.cvdIn, this.cvdEff.mode);
    this.cvdRev++;
    const scale = 10 ** this.sym.qtyDecimals;
    for (let i = Math.max(0, first); i < this.items.length; i++)
      series.update(cvdPointAt(this.items, this.cvdCols, i, scale));
    this.cvdLen = this.items.length;
  }

  /**
   * Anker „ab linkem Bildrand" (wirksamer Modus fortlaufend): erste Kerze, deren Mitte im Bild liegt.
   * Je Frame von Renderer und Skala gelesen (gleicher Wert), nur bei neuem Index/Datenstand neu – beim
   * Scrollen verschiebt sich die Linie nur (billiger Versatz, kein setData).
   */
  private cvdAnchor(): CvdAnchor | null {
    if (this.cvdEff.mode !== 'run' || !this.cvdCols || !this.sym || this.items.length === 0)
      return null;
    const lr = this.chart.timeScale().getVisibleLogicalRange();
    if (!lr) return null;
    const idx = Math.min(this.items.length - 1, Math.max(0, Math.ceil(lr.from - 1e-6)));
    const key = `${idx}|${this.cvdRev}`;
    if (key !== this.cvdAnchorKey) {
      this.cvdAnchorKey = key;
      this.cvdAnchorVal = cvdAnchorAt(this.cvdCols, this.items, idx, 10 ** this.sym.qtyDecimals);
    }
    return this.cvdAnchorVal;
  }

  /** Skala der CVD-Fläche: „fortlaufend" über die angezeigten Werte des sichtbaren Bereichs (± 1 Bar). */
  private cvdAutoscale(base: () => AutoscaleInfo | null): AutoscaleInfo | null {
    const a = this.cvdAnchor();
    const c = this.cvdCols;
    if (!a || !c || !this.sym) return base();
    const lr = this.chart.timeScale().getVisibleLogicalRange();
    if (!lr) return base();
    const n = this.items.length;
    const i0 = Math.max(0, Math.floor(lr.from) - 1);
    const i1 = Math.min(n - 1, Math.ceil(lr.to) + 1);
    const scale = 10 ** this.sym.qtyDecimals;
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = i0; i <= i1; i++) {
      const v = c.cvd[i]!;
      if (!Number.isFinite(v)) continue;
      const shown = cvdShown(v / scale, c.from[i]!, a);
      if (shown < lo) lo = shown;
      if (shown > hi) hi = shown;
    }
    if (!(hi >= lo)) return base();
    return { priceRange: { minValue: lo, maxValue: hi } };
  }

  /** Tooltip über der CVD-Linie: Wert (wie „CVD Tag" im Stats-Grid bzw. ab linkem Bildrand), Delta. */
  private cvdHover(p: { t: number }, time: string): string {
    const i = indexAtOrBefore(this.items, p.t);
    const it = this.items[i];
    const c = this.cvdCols;
    if (!it || it.time !== p.t || !this.sym || !c) return time;
    const scale = 10 ** this.sym.qtyDecimals;
    const a = this.cvdAnchor();
    const from = c.from[i]!;
    const shownLots = a ? cvdShown(c.cvd[i]! / scale, from, a) * scale : c.cvd[i]!;
    const txt = cvdHoverText({
      item: it,
      cvdLots: shownLots,
      from,
      mode: this.cvdEff.mode,
      aligned: cvdAligned(this.profile.offsetH, this.tfSec),
      qtyDecimals: this.sym.qtyDecimals,
      base: baseAsset(this.sym),
      anchorT: a && from === a.from ? a.t : null,
      note: this.cvdEff.note,
    });
    return `${txt} · ${time}`;
  }

  /**
   * Abgeleitete Daten neu nach Footprint-/Profiloptionen: die CVD-Linie nur, wenn sich ihre Eingaben
   * geändert haben (Tagesgrenze) – andere Optionen (POC, Typ, …) setzen sie nicht neu (H2).
   */
  refreshDerived(): void {
    if (this.cvdSeries && this.cvdIn && this.cvdIn.offsetH !== this.profile.offsetH)
      this.refreshCvd();
    this.refreshStats();
  }

  /** Volumenachse: kompakte Zahlen; kleinster Schritt = eine Mengeneinheit des Symbols. */
  private volPriceFormat() {
    const qd = this.sym?.qtyDecimals ?? 3;
    return { type: 'custom' as const, formatter: fmtVolumeCompact, minMove: 1 / 10 ** qd };
  }

  /**
   * Neue Unterfläche über den fehlersicheren Stapel anlegen (sub-panes.ts SubPaneStack: Reihenfolge per
   * swapPanes im Modell). null = fehlgeschlagen – Serie und Pane sind wieder entfernt; neuer Versuch im
   * nächsten Frame (höchstens einige Male hintereinander).
   */
  private addSub(make: () => Omit<SubPane, 'want'>): SubPane | null {
    let made: SubPane | null = null;
    const ok = this.stack.add(() => {
      made = { ...make(), want: null };
      return made;
    });
    if (!ok || !made) {
      this.scheduleSubRetry();
      return null;
    }
    this.subRetries = 0;
    return made;
  }

  /** Nach erfolgreichem Anlegen (Felder des Aufrufers gesetzt): Höhe, Daten, Layout. */
  private subAdded(sub: SubPane, totalPx: number): void {
    sub.want = loadPaneHeight(sub.heightKey, this.paneSide);
    sub.setItems(this.items);
    this.subsChanged(totalPx);
  }

  private subRetries = 0;
  private subRetryReq = 0;
  /** Stats-Grid gewünscht (für den erneuten Versuch nach einem Fehler) */
  private statsWanted = false;

  private scheduleSubRetry(): void {
    if (this.subRetryReq || this.subRetries >= 5) return;
    this.subRetries++;
    this.subRetryReq = requestAnimationFrame(() => {
      this.subRetryReq = 0;
      if (this.destroyed) return;
      this.syncSubPanes();
      if (this.statsWanted && !this.statsSeries) this.setStats(true, this.statsCtx.rows);
    });
  }

  /** Unterfläche entfernen (Serie und ihre dann leere Pane), Höhen neu verteilen. */
  private removeSub(id: SubPaneId): void {
    if (!this.stack.has(id)) return;
    const total = this.paneTotal();
    this.stack.remove(id);
    this.subsChanged(total);
  }

  /**
   * Nach dem Anlegen/Entfernen einer Unterfläche: Höhen sofort verteilen (kein Zwischenbild), im nächsten
   * Frame nachziehen; Logo der Bibliothek passend setzen; die Hauptpane hat eine neue Höhe – Zeilengröße,
   * Modus und Profil einmal neu bewerten (H6: der Container selbst bleibt gleich groß, ResizeObserver
   * meldet nichts).
   */
  private subsChanged(totalPx: number): void {
    this.layoutPanes(totalPx, true);
    this.keepPaneHeights();
    const last = this.subs[this.subs.length - 1];
    this.container.classList.toggle('ofb-logo-top', !!last?.logoTop);
    requestAnimationFrame(() => {
      if (!this.destroyed && !this.suspended) this.evaluate();
    });
  }

  /**
   * Seite des Panels für die gemerkten Höhen ('' bzw. '.b'): beim Start und nach dem Tauschen der Seiten.
   * Gemerkte Höhen der neuen Seite gelten sofort (ohne eigene Höhe die der ersten Seite).
   */
  setPaneSide(side: string): void {
    if (side === this.paneSide) return;
    this.paneSide = side;
    // ohne gemerkte Höhe der neuen Seite: deren Standard (nicht die Höhe der alten Seite)
    for (const sub of this.subs) sub.want = loadPaneHeight(sub.heightKey, side);
    if (this.subs.length > 0) this.layoutPanes(undefined, true);
  }

  /** Summe der Pane-Höhen (CSS-px); vor dem ersten Layout aus dem Container geschätzt (ohne Zeitachse). */
  private paneTotal(): number {
    const t = this.chart.panes().reduce((a, p) => a + p.getHeight(), 0);
    return t > 0 ? t : Math.max(0, this.container.clientHeight - 28);
  }

  /**
   * Höhen aller Panes setzen (sub-panes.ts layoutSubPanes): die Gesamthöhe bleibt fest, die Hauptpane
   * gibt ab. Gesetzt als Streckfaktoren in Pixeln – die Aufteilung gilt so schon im ersten Frame (kein
   * Sprung) und skaliert bei Größenänderungen mit, bis keepPaneHeights die Pixelgrenzen nachzieht.
   */
  private layoutPanes(totalPx?: number, force = false): void {
    if (this.destroyed) return;
    const main = this.chart.panes()[0];
    if (!main) return;
    if (this.subs.length === 0) {
      // letzte Unterfläche entfernt: die Hauptpane hat wieder die ganze Höhe
      if (force) main.setStretchFactor(1);
      return;
    }
    const total = totalPx ?? this.paneTotal();
    if (!(total > 0)) return;
    const L = layoutSubPanes(
      total,
      this.subs.map((x) => x.resolve(x.want, total)),
    );
    const panes = this.subs.map((x) => x.series.getPane());
    const off =
      Math.abs(main.getHeight() - L.main) > 1 ||
      panes.some((p, k) => Math.abs(p.getHeight() - L.sizes[k]!) > 1);
    if (!force && !off) return;
    main.setStretchFactor(Math.max(1, L.main));
    panes.forEach((p, k) => p.setStretchFactor(Math.max(1, L.sizes[k]!)));
  }

  /**
   * Pane-Höhen im nächsten Frame nachziehen (nach dem Anlegen oder einer Größenänderung des Charts
   * verteilt die Bibliothek nach Streckfaktoren – Mindest-/Höchsthöhen gelten erst danach wieder).
   */
  private keepPaneHeights(): void {
    requestAnimationFrame(() => this.layoutPanes());
  }

  /** Höhen der Unterflächen je Kennung (CSS-px). */
  private subHeights(): Map<string, number> {
    return new Map(this.subs.map((x) => [x.id, x.series.getPane().getHeight()]));
  }

  /**
   * Zeiger gedrückt/losgelassen: hat sich eine Unterfläche dabei verändert, war es ein Trenner – deren
   * neue Höhe merken (je Gerät und Seite). Ein Trenner ändert nur die beiden angrenzenden Panes.
   */
  private panePointer(down: boolean): void {
    if (down) {
      this.paneDragFrom = this.subs.length > 0 ? this.subHeights() : null;
      return;
    }
    const from = this.paneDragFrom;
    this.paneDragFrom = null;
    if (!from) return;
    // Pane-Höhen setzt die Bibliothek erst in ihrem Layout-Frame: danach lesen
    requestAnimationFrame(() => {
      if (this.destroyed) return;
      const to = this.subHeights();
      const ids = draggedSubPanes(from, to);
      if (ids.length === 0) return;
      const total = this.paneTotal();
      for (const id of ids) {
        const sub = this.subs.find((x) => x.id === id)!;
        sub.want = sub.dragged(to.get(id)!, total);
        storePaneHeight(sub.want, sub.heightKey, this.paneSide);
      }
      // sofort begrenzen (nicht erst bei der nächsten Größenänderung): zu weit gezogen → zurück auf die
      // Grenze; die Hauptpane behält immer max(200 px, 40 %)
      this.layoutPanes();
      this.evaluate();
    });
  }

  /**
   * Skalen der Unterflächen mit fester Grundlinie (Volumen: [0, Maximum]) wieder automatisch – nach jeder
   * Zeigergeste (die Bibliothek erlaubt Strecken an jeder Preisachse) und jedem Serienwechsel. So steht
   * die Grundlinie immer bei 0 und eine gestreckte Achse gilt nie für einen anderen Zeitrahmen.
   */
  private restoreSubScales(): void {
    for (const sub of this.subs) {
      if (!sub.autoScale) continue;
      const ps = sub.series.priceScale();
      if (!ps.options().autoScale) ps.applyOptions({ autoScale: true });
    }
  }

  /** Stats-Spalten des Fensters neu (Fensterwechsel, Tagesgrenze/offsetH geändert). */
  refreshStats(): void {
    if (!this.statsSeries || !this.sym) return;
    const span = chunkSpanSec(this.tfSec);
    this.statsCtx.qtyDecimals = this.sym.qtyDecimals;
    const offsetH = this.profile.offsetH;
    this.statsCtx.cols = computeStats(this.items, {
      offsetH,
      tfSec: this.tfSec,
      dataTo: this.sym.dataTo,
      windowStartSec: this.win ? this.win[0] * span : Infinity,
      // F-2: Abschnitte ohne Daten im Fenster → CVD ab dort bis zur nächsten Tagesgrenze unbekannt
      gaps: this.win
        ? this.bars.gapChunks(this.win[0], this.win[1]).map((c) => [c * span, (c + 1) * span])
        : [],
    });
    this.statsCtx.notes = {
      ...this.statsCtx.missingNotes(this.barsStats, this.bars.badColumns),
      ...(cvdAligned(offsetH, this.tfSec) ? {} : { cvd: CVD_UNALIGNED_NOTE }),
      ...ratioNotes(this.footprintOff),
    };
    this.statsCtx.rowSize = this.footprintOff ? '' : rowLabel(this.R, this.sym);
    this.statsSeries.applyOptions({});
  }

  setColorScope(s: ColorScope): void {
    this.rc.colorScope = s;
    this.colorRefDirty = true;
    this.scheduleFrame();
  }

  /** 'auto' oder feste Zeilengröße in Ticks. */
  setRowMode(r: 'auto' | number): void {
    this.manualNote = '';
    if (r === 'auto') {
      this.rAuto = true;
      this.manualR = null;
    } else {
      this.rAuto = false;
      this.manualR = r;
      const rs = this.availableR();
      if (rs.includes(r)) this.applyR(r);
      else if (rs.length > 0) {
        // N7: nicht angebotenes R nicht still ignorieren – nächstes nehmen und sagen
        const near = nearestR(rs, r);
        this.applyR(near);
        this.manualNote = `R ${r} für ${this.tf} nicht verfügbar → ${near}`;
      }
    }
    this.evaluate();
  }

  /**
   * Bewertung wie am Gestenende (Zeilengröße, Modus, Fenster) – für programmatische Änderungen des
   * Ausschnitts (z. B. Messskripte, die den Preisbereich direkt setzen).
   */
  reevaluate(): void {
    this.initialView = false;
    this.evaluate();
  }

  /** Anzeigezone gewechselt (time-format.ts): Zeitachse/Fadenkreuz neu beschriften, Profile neu zeichnen. */
  applyTimeZone(): void {
    this.chart.applyOptions(timeScaleFormatters());
    this.profile.redraw();
    this.bigTrades.redraw();
    this.liq.redraw();
    this.refill.redraw();
    this.cvdDiv.redraw();
    this.liqZones.redraw();
  }

  availableR(tf = this.tf): number[] {
    const m = this.sym?.tiles[tf] ?? {};
    return Object.keys(m)
      .map(Number)
      .filter((r) => r * this.sym.tickRefUnits >= this.sym.tickUnits)
      .sort((a, b) => a - b);
  }

  readout(): Readout {
    const st = this.rc.stats;
    const fpMode = this.mode === 'footprint';
    return {
      sym: this.sym?.name ?? '',
      tf: this.tf,
      R: this.R,
      rAuto: this.rAuto,
      mode: this.mode,
      lod: fpMode ? st.lod : 1,
      visibleCells: fpMode ? st.vc : this.estVc,
      cellsDrawn: fpMode ? st.cellsDrawn : 0,
      lastFrameMs: st.lastDrawMs,
      barSpacing: this.chart.timeScale().options().barSpacing,
      rowHeight: fpMode ? st.rh : this.estRh,
      windowBars: this.items.length,
      hint: [this.hint, this.tileNote].filter(Boolean).join('; '),
      requests: this.fpQueue.stats.started + this.barQueue.stats.started,
      inFlight: this.fpQueue.stats.inFlight + this.barQueue.stats.inFlight,
      aborted: this.fpQueue.stats.aborted + this.barQueue.stats.aborted,
      fpTiles: this.fpStore?.tileCount ?? 0,
      fpCells: this.fpStore?.cells ?? 0,
      barChunks: this.bars?.size ?? 0,
      rowClass: this.rowClass ?? '',
      rLabel: this.sym ? rowLabel(this.R, this.sym) : '',
      barsWithCells: fpMode ? st.barsWithCells : 0,
      textBars: fpMode ? st.textBars : 0,
      rowsMedian: fpMode ? median(st.rowsPerBar) : 0,
      rowsMax: fpMode ? Math.max(0, ...st.rowsPerBar) : 0,
      textsShortened: fpMode ? st.textsShortened : 0,
      textsSkipped: fpMode ? st.textsSkipped : 0,
      error: this.blocked || this.windowError || this.fpQueue.lastError || this.barQueue.lastError,
      blocked: this.blocked,
      notice: [
        this.noFootprint && this.noFootprint !== this.blocked ? this.noFootprint : '',
        subPaneHiddenNote(this.subHidden),
        this.cvdSeries &&
        this.cvdEff.mode === 'day' &&
        !cvdAligned(this.profile.offsetH, this.tfSec)
          ? CVD_UNALIGNED
          : '',
      ]
        .filter(Boolean)
        .join(' · '),
    };
  }

  /** Für Messungen (Playwright): Rohzähler. */
  debugSnapshot(): Record<string, unknown> {
    const st = this.rc.stats;
    return {
      readout: this.readout(),
      fpQueue: { ...this.fpQueue.stats },
      barQueue: { ...this.barQueue.stats },
      frames: st.frames,
      maxVcWithCells: st.maxVcWithCells,
      maxCellsDrawn: st.maxCellsDrawn,
      lodFrames: [...st.lodFrames],
      budgetFallbacks: st.budgetFallbacks,
      counters: { ...this.counters },
      textTable: this.fpStore?.text.size ?? 0,
      fpBytes: this.fpStore?.bytes ?? 0,
      gestureActive: this.gestureActive,
      watchdogReleases: this.gesture.watchdogReleases,
      live: {
        state: this.live.uiState(),
        ...this.liveStats,
        client: { ...this.live.stats },
        seq: this.live.book?.seq ?? null,
        committedTo: this.live.book?.committedTo ?? null,
        bars: this.live.book?.bars.size ?? 0,
        edge: this.liveEdgeMs,
      },
    };
  }

  /** Letzte n Zeichenzeiten des Footprint-Renderers (ms). */
  drawTimes(sinceFrame: number): number[] {
    const st = this.rc.stats;
    const out: number[] = [];
    const ring = st.drawMs.length;
    for (let f = Math.max(sinceFrame, st.frames - ring); f < st.frames; f++)
      out.push(st.drawMs[f % ring]!);
    return out;
  }

  // ---------------------------------------------------------------- Serie (Symbol/tf) und Fenster

  private setSeries(symName: string, tf: string, anchor: Anchor | null): void {
    const s = this.symbols.find((x) => x.name === symName);
    if (!s) throw new Error(`unbekanntes Symbol ${symName}`);
    const symChanged = s !== this.sym;
    // vor dem Leeren der Serie: steht die Ansicht nicht mehr am rechten Rand, ist sie keine
    // Startansicht mehr (sonst spränge der Neuaufbau, z. B. nach einer /symbols-Auffrischung, dorthin)
    this.initialView = this.stillInitial(this.logicalRange(), this.items.length);
    this.sym = s;
    this.tf = tf;
    this.tfSec = tfSeconds(tf);
    this.barQueue.cancelAll();
    this.fpQueue.cancelAll();
    // Bars mit Stats-Spalten (stats=1) ab dem ersten Einschalten des Grids in dieser Sitzung: andere URL
    // und ETag, daher eigene Serie; nicht zwischen beiden Formen hin und her laden
    this.bars = new BarStore(`${s.name}|${tf}${this.barsStats ? '+s' : ''}`, s.priceDecimals);
    if (symChanged || !this.fpStore) this.fpStore = new FootprintStore(s.qtyDecimals);
    if (symChanged) {
      this.profile.resetForSymbol();
      this.bigTrades.resetForSymbol();
      this.liq.resetForSymbol();
      this.refill.resetForSymbol();
      this.cvdDiv.resetForSymbol();
      this.liqZones.resetForSymbol();
    }
    this.rc.store = this.fpStore;
    this.rc.priceScale = 10 ** s.priceDecimals;
    const minMove = s.tickRefUnits / 10 ** s.priceDecimals;
    const precision = pricePrecision(s.tickRefUnits, s.priceDecimals); // H3: auch für Ticks ≠ 10^k
    const priceFormat = { type: 'price' as const, precision, minMove };
    this.candle.applyOptions({ priceFormat });
    this.fp.applyOptions({ priceFormat });
    this.items = [];
    this.barsRev++;
    this.win = null;
    this.rInit = false;
    this.rowClass = null;
    this.manualNote = '';
    // Preisskala wieder an die sichtbaren Bars anpassen (eine gestreckte Skala gilt nicht für den neuen tf).
    this.chart.priceScale('right').applyOptions({ autoScale: true });
    this.lastCenter = Number.NaN;
    const dataToSec = s.dataTo / 1000;
    this.anchor = anchor ?? {
      centerSec: dataToSec - 100 * this.tfSec,
      logicalWidth: 200,
      initial: true,
    };
    this.candle.setData([]);
    this.fp.setData([]);
    if (this.volView) this.volView.qtyDecimals = s.qtyDecimals;
    this.volSeries?.applyOptions({ priceFormat: this.volPriceFormat() });
    this.cvdSeries?.applyOptions({ priceFormat: this.volPriceFormat() });
    // eine von Hand gestreckte Achse gilt nicht für die neue Serie (Grundlinie wieder bei 0)
    this.restoreSubScales();
    // H-1: Unterflächen (Stats, Volumen, CVD) gehören zur alten Serie
    this.subsSetItems([]);
    this.statsCtx.reset();
    this.liveEdgeMs = 0;
    this.seenEndMs = 0;
    this.cancelReload();
    this.reloadedFor = '';
    this.ensureWindow();
    this.live.setSymbol(s.name);
  }

  private currentAnchor(): Anchor | null {
    // W8: ohne Daten (Fenster noch leer) den noch ausstehenden Anker behalten statt zum Datenende zu springen
    if (this.items.length === 0) return this.anchor ? { ...this.anchor, initial: false } : null;
    // ein noch ausstehendes „zum aktuellen Stand" bleibt (Neuaufbau, erstes Einschalten der Stats)
    if (this.anchor?.live) return { ...this.anchor };
    const lr = this.logicalRange();
    if (!lr) return null;
    const mid = (lr.from + lr.to) / 2;
    return { centerSec: this.timeAtLogical(mid), logicalWidth: lr.to - lr.from };
  }

  /** Zeit (s) an einer logischen Position; außerhalb des Fensters linear mit tf fortgesetzt. */
  private timeAtLogical(x: number): number {
    return timeAtLogical(this.items, x, this.tfSec, this.anchor?.centerSec ?? 0);
  }

  private visibleTimeRange(): [number, number] | null {
    const lr = this.logicalRange();
    if (!lr) return null;
    return [this.timeAtLogical(lr.from), this.timeAtLogical(lr.to)];
  }

  /** Datenbereich der Serie; das Ende folgt dem Live-Rand (dataTo aus /symbols ist bis 5 min alt). */
  private dataRangeSec(): [number, number] {
    return [this.sym.dataFrom / 1000, Math.max(this.sym.dataTo, this.liveEdgeMs) / 1000];
  }

  private capChunks(): number {
    return (
      (this.mode === 'footprint' ? FOOTPRINT_WINDOW_BARS : CANDLE_WINDOW_BARS) / BAR_CHUNK_BARS
    );
  }

  /**
   * Lädt fehlende Abschnitte und wechselt das Fenster, wenn das aktuelle den Bedarf nicht deckt.
   * `rebuild = false`: nur anfordern (während einer Geste, K1). Liefert true bei neuem Fenster.
   */
  private ensureWindow(force = false, rebuild = true): boolean {
    if (this.suspended) return false;
    const [df, dt] = this.dataRangeSec();
    const vis = this.anchor ? null : this.visibleTimeRange();
    const center = this.anchor ? this.anchor.centerSec : vis ? (vis[0] + vis[1]) / 2 : dt;
    const cap = this.capChunks();
    const [c0, c1] = windowChunks(center, this.tfSec, cap, df, dt);
    const cc = Math.min(Math.max(chunkIndexAt(center, this.tfSec), c0), c1);
    // Abschnitte anfordern: Mitte zuerst
    const wants: Want[] = [];
    for (let c = c0; c <= c1; c++) {
      if (this.bars.has(c)) continue;
      const span = chunkSpanSec(this.tfSec);
      wants.push({
        key: `${this.bars.series}#${c}`,
        url: this.api.barsUrl(
          this.sym.name,
          this.tf,
          c * span * 1000,
          (c + 1) * span * 1000,
          this.barsStats,
        ),
        priority: Math.abs(c - cc),
      });
    }
    this.barQueue.setWanted(wants, new Set(wants.map((w) => w.key)));
    this.bars.evict(c0, c1);
    if (!rebuild) return false;
    // Deckt das aktuelle Fenster den sichtbaren Bereich ± 1 Abschnitt?
    if (!force && this.win && vis) {
      const n0 = Math.max(c0, chunkIndexAt(vis[0], this.tfSec) - 1);
      const n1 = Math.min(c1, chunkIndexAt(vis[1], this.tfSec) + 1);
      if (this.win[0] <= n0 && this.win[1] >= n1 && this.win[1] - this.win[0] + 1 <= cap)
        return false;
    }
    const run = this.bars.loadedRun(c0, c1, cc);
    if (!run) return false;
    if (!force && this.win && run[0] === this.win[0] && run[1] === this.win[1]) return false;
    this.rebuildWindow(run);
    return true;
  }

  private rebuildWindow(run: [number, number]): void {
    const ts = this.chart.timeScale();
    const lr = this.logicalRange();
    const oldItems = this.items;
    // Startansicht nur, solange der letzte Bar sichtbar ist: eine Live-/Fenster-Auffrischung darf
    // eine Ansicht in der Historie nie an den rechten Rand verschieben
    // ein Neuaufbau für die Kopplung (syncRange) lässt die Startansicht nie wieder aufleben (sonst
    // spränge das Ziel an den rechten Rand und auf den Start-Bar-Abstand zurück)
    this.initialView = !this.applyingSync && this.stillInitial(lr, oldItems.length);
    const items = this.bars.items(run[0], run[1]);
    // Live-Buckets (vorläufig) gleich mit setzen: DB-Anteil < committedTo + Live-Minuten ≥ committedTo
    this.overlayLive(items, run, true);
    // K1: neuer Ausschnitt aus der Zeit der Bildmitte (auch weit außerhalb des alten Fensters),
    // begrenzt auf das neue Fenster (rangeAfterRebuild, getestet)
    let range: { from: number; to: number };
    if (this.anchor?.start) {
      // Pos1: ab dem ersten Bar (eine Lücke zwischen dataFrom und dem ersten Bar zeigt nie ein leeres Bild)
      range = { from: -1, to: this.anchor.logicalWidth - 1 };
    } else if (this.anchor || !lr || oldItems.length === 0) {
      const a = this.anchor ?? { centerSec: this.dataRangeSec()[1], logicalWidth: 200 };
      const c = logicalIndexOfTime(items, a.centerSec, this.tfSec);
      range = { from: c - a.logicalWidth / 2, to: c + a.logicalWidth / 2 };
    } else {
      range = rangeAfterRebuild(oldItems, lr, items, this.tfSec);
    }
    const idx = Math.round((range.from + range.to) / 2);
    this.items = items;
    this.barsRev++;
    this.win = run;
    this.candle.setData(items);
    this.subsSetItems(items);
    if (this.statsSeries) this.refreshStats();
    this.fp.setData(this.mode === 'footprint' ? items : []);
    this.counters.setData++;
    // neue Bars im Fenster: geladene finale Profile gegen sie prüfen (Auftrag 6)
    this.profile.crossCheckAll();
    if (this.anchor?.initial) this.initialView = true;
    if (this.anchor?.at) {
      // Start um eine Zeit: Bar-Abstand setzen und die Mitte erst platzieren, wenn das Chart eine
      // Breite hat (vor dem ersten Layout ist die Pane 0 px breit und der Bereich ginge verloren)
      const spacing = startBarSpacing(this.rc.type, this.chart.paneSize(0).width || 1200);
      ts.applyOptions({ barSpacing: spacing });
      this.centerAt(this.anchor.centerSec, 0, spacing);
    } else if (this.initialView) {
      // Startansicht (Nutzerentscheid, statt §1.4 „~200 Bars"): lesbarer Footprint mit Zahlen, d. h.
      // Bar-Abstand über der L3-Schwelle des Typs, rechter Rand, Preisskala auf die sichtbaren Bars
      // angepasst (autoScale). Siehe START_CANDLES.
      ts.applyOptions({
        barSpacing: startBarSpacing(this.rc.type, this.chart.paneSize(0).width || 1200),
      });
      this.scrollToEdge();
    } else if (this.anchor?.live || this.edgeScrollPending()) {
      // „zum aktuellen Stand", bzw. ein Neuaufbau, bevor die Bibliothek den Rand-Scroll übernommen hat
      // (lr ist dann noch der alte Ausschnitt): am Rand bleiben, Bar-Abstand bleibt
      this.scrollToEdge();
    } else {
      this.setRange(range);
    }
    const hadAnchor = this.anchor !== null;
    // at-Anker bleibt bestehen, bis centerAt ihn angewendet hat (sonst zentriert ein weiterer
    // Fensterwechsel auf die Standardansicht der Bibliothek)
    // „zum aktuellen Stand": Anker bleibt, bis das Fenster das Datenende erreicht (Abschnitte laden noch)
    if (!this.anchor?.at && !(this.anchor?.live && !this.windowHasEnd())) this.anchor = null;
    if (!this.firstCandles && items.length > 0) {
      this.firstCandles = true;
      requestAnimationFrame(() => performance.mark('of:first-candles'));
    }
    if (!this.rInit && items.length > 0) {
      this.rInit = true;
      const rs = this.availableR();
      if (rs.length === 0) {
        // N3: kein Wurf mehr – ohne angebotene Zeilengröße nur Kerzen, sichtbar begründet
      } else if (this.rAuto) {
        const r0 = this.initialR(idx); // vorläufig; die erste Bewertung wählt nach Lesbarkeit
        if (r0 !== null) this.applyR(r0);
      } else if (rs.includes(this.manualR ?? -1)) {
        this.applyR(this.manualR!);
      } else {
        // manuelles R gibt es für diesen tf nicht: nächstes zulässiges, sichtbar im Hinweis
        const want = this.manualR ?? this.R;
        const near = nearestR(rs, want);
        this.applyR(near);
        this.manualNote = `R ${want} für ${this.tf} nicht verfügbar → ${near}`;
      }
    }
    // Erstes Fenster einer Serie: Detailstufe sofort bewerten (wie ein Gestenende).
    // Nach dem ersten Zeichnen (Preisskala steht erst dann fest) wie ein Gestenende bewerten.
    if (hadAnchor)
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (!this.destroyed) this.evaluate(); // H3: nach destroy() nichts mehr
        }),
      );
    this.scheduleFrame();
  }

  private manualNote = '';
  /** Nicht zoombedingter Grund, warum kein Footprint gezeigt wird ('' = keiner). */
  private noFootprint = '';
  private tileNote = '';
  private evalRetries = 0;
  /** A: dauerhafte Sperre (Server unverträglich) – sichtbar in der Anzeige. */
  private blocked = '';
  private readonly recovery = new MismatchRecovery();
  /** Kachelkonfiguration je laufender Anfrage (W-1) */
  private readonly requestCfg = new Map<string, number>();
  /** b: Kacheln, die erst nach dem Neuladen ihrer Bar-Abschnitte wieder angefordert werden */
  private readonly deferredTiles = new Map<string, [number, number]>();
  private cancelRetry: (() => void) | null = null;
  /** Querprüfungs-Abweichungen je Kachel (W-3) */
  private readonly crossFails = new Map<string, number>();
  /** N3: Fehler beim Fensterwechsel (sichtbar). */
  private windowError = '';
  private destroyed = false;

  private lastChunkRequest = 0;
  /** Vom Nutzer gewähltes R (Ticks) oder null bei Auto. */
  private manualR: number | null = null;

  private initialR(atIndex = this.items.length - 1): number | null {
    const to = Math.max(0, Math.min(this.items.length - 1, atIndex));
    const from = Math.max(0, to - 199);
    const highs: number[] = [];
    const lows: number[] = [];
    for (let i = from; i <= to; i++) {
      highs.push(this.items[i]!.h);
      lows.push(this.items[i]!.l);
    }
    // Abweichung (bewusst): Median der 200 Bars bis zur Ankerposition statt „der letzten 200
    // abgeschlossenen Bars" (§6.1), damit ein tf-Wechsel mitten in der Historie passend startet.
    return initialRowSize(
      highs,
      lows,
      this.availableR(),
      this.sym.tickRefUnits,
      this.sym.tickUnits,
    );
  }

  private applyR(r: number): void {
    const n = this.sym.tiles[this.tf]?.[String(r)];
    if (!n) return;
    const series = `${this.sym.name}|${this.tf}|${r}`;
    if (r !== this.R) this.counters.rChanges++;
    // Ratios/Imbalances gelten für die gezeichnete Größe (bei „nur Kerzen" keine)
    this.statsCtx.rowSize = this.footprintOff ? '' : rowLabel(r, this.sym);
    // W6: bis die sichtbaren Kacheln der neuen Größe da sind, zeichnet der Renderer fehlende Bars mit
    // der bisherigen Größe (gleicher tf) statt als Kerzen.
    if (this.rc.series !== series && this.rc.series.startsWith(`${this.sym.name}|${this.tf}|`)) {
      // N2: die bisherige Größe nur dann als Rückfall nehmen, wenn sie sichtbar vollständig geladen
      // ist; sonst die ältere (geladene) behalten
      this.rc.prev = nextFallback(
        this.rc.prev,
        { series: this.rc.series, n: this.rc.n, width: this.rc.width },
        this.visibleComplete(this.rc.series, this.rc.n),
        series,
      );
    } else if (this.rc.series !== series) {
      this.rc.prev = null;
    }
    this.R = r;
    this.rc.series = series;
    this.rc.n = n;
    this.rc.tfSec = this.tfSec;
    this.rc.width = r * this.sym.tickRefUnits;
    this.colorRefDirty = true;
    this.scheduleFrame();
    this.redraw();
  }

  /** Sind alle sichtbaren Kacheln dieser Serie geladen? (ohne sichtbaren Bereich: ja) */
  private visibleComplete(series: string, n: number): boolean {
    const vis = this.items.length > 0 ? this.visibleTimeRange() : null;
    if (!vis) return true;
    const [df, dt] = this.dataRangeSec();
    const span = n * this.tfSec;
    const a = Math.floor(Math.max(vis[0], df) / span);
    const b = Math.floor(Math.min(vis[1], dt - 1) / span);
    for (let k = a; k <= b; k++) if (!this.fpStore.has(series, k)) return false;
    return true;
  }

  private setMode(m: Mode): void {
    if (m === this.mode) return;
    this.mode = m;
    this.counters.modeChanges++;
    this.candle.applyOptions({ visible: m === 'candle' });
    // Zu großes Fenster für den Footprint-Modus: aus den (geladenen) Abschnitten neu zuschneiden.
    if (this.win && this.win[1] - this.win[0] + 1 > this.capChunks() && this.ensureWindow(true))
      return;
    const lr = this.logicalRange();
    this.fp.setData(m === 'footprint' ? this.items : []);
    if (lr) this.setRange(lr);
    this.bigTrades.redraw(); // Sweep-Linie nur im Footprint-Modus
    this.updatePriceLine();
    this.colorRefDirty = true;
    this.scheduleFrame();
  }

  // ---------------------------------------------------------------- Gesten

  // Gesten beginnen nur mit Nutzereingaben (Zeiger, Rad, Tasten); Bereichsänderungen verlängern eine
  // laufende Geste (z. B. Touch-Kinetik), programmatische Änderungen (setData, Fensterwechsel) nicht.
  private readonly onRangeChange = (): void => {
    this.gesture.rangeChange();
    this.scheduleFrame();
    // Etappe 6: nur Nutzergesten (Ziehen, Rad, Tasten) an das andere Panel weitergeben
    if (this.gesture.active) this.emitUserRange();
  };

  private rangeMutedUntil = 0;

  /**
   * Pos1/Ende: das andere Panel springt selbst (Panel.nav), die Zwischenstände dieses Sprungs (Fenster
   * wird erst aufgebaut) nicht als Zeitbereich weitergeben.
   */
  muteRangeSync(ms = 1_500): void {
    this.rangeMutedUntil = performance.now() + ms;
    this.syncTrailing = null;
  }

  /** Sichtbaren Bereich (Zeiten mit Bruchteil im Bar) an das andere Panel melden. */
  private emitUserRange(): void {
    if (!this.onUserRange || this.applyingSync || this.destroyed || this.suspended) return;
    if (this.rangeMutedUntil > performance.now()) return;
    const lr = this.logicalRange();
    const v = lr ? rangeTimes(this.items, lr, this.tfSec) : null;
    if (v) this.onUserRange(v[0], v[1]);
  }

  // ---------------------------------------------------------------- Kopplung (Etappe 6, Split)

  /** Zeiger über dem Chart (Zeit s des Bars, Preis in Einheiten oder null); null = kein Bar. */
  onPointerSync: ((tSec: number | null, priceUnits: number | null) => void) | null = null;
  /** Sichtbarer Zeitbereich durch eine Nutzergeste geändert (s). */
  onUserRange: ((fromSec: number, toSec: number) => void) | null = null;
  /** gerade wird ein Zustand des anderen Panels angewendet (dessen Rückmeldungen nicht weitergeben) */
  private applyingSync = false;
  private syncHorzHidden = false;
  private syncPriceLines: { candle: IPriceLine; fp: IPriceLine } | null = null;
  private syncEvalTimer: ReturnType<typeof setTimeout> | null = null;
  private lastSyncRebuild = 0;
  private syncTrailing: [number, number] | null = null;

  private restoreCrosshairLines(): void {
    this.syncHorzHidden = false;
    this.chart.applyOptions({ crosshair: { horzLine: { visible: true, labelVisible: true } } });
  }

  /**
   * Fadenkreuz des anderen Panels zeigen: Zeit → Fadenkreuz am Bar, der sie enthält (anderer Zeitrahmen:
   * der umfassende Bar; ohne Preis nur die senkrechte Linie), nur Preis → gestrichelte Preislinie,
   * null → nichts.
   */
  showSync(s: { tMs: number | null; pUnits: number | null } | null): void {
    if (this.destroyed || this.suspended) return;
    this.applyingSync = true;
    try {
      const series = this.mode === 'footprint' ? this.fp : this.candle;
      const cp =
        s && this.sym
          ? crossPlan(this.items, this.tfSec, s.tMs, s.pUnits, this.rc.priceScale)
          : null;
      if (cp) {
        if (cp.hidePrice !== this.syncHorzHidden) {
          this.syncHorzHidden = cp.hidePrice;
          this.chart.applyOptions({
            crosshair: { horzLine: { visible: !cp.hidePrice, labelVisible: !cp.hidePrice } },
          });
        }
        this.chart.setCrosshairPosition(cp.price, cp.time as Time, series);
      } else this.chart.clearCrosshairPosition();
      // nur Preis (z. B. aus der TPO-Ansicht desselben Symbols): Preislinie
      const priceOnly = cp === null && s?.pUnits != null ? s.pUnits : null;
      if (priceOnly !== null || this.syncPriceLines) {
        const pl = (this.syncPriceLines ??= {
          candle: this.candle.createPriceLine(SYNC_LINE),
          fp: this.fp.createPriceLine(SYNC_LINE),
        });
        const show = priceOnly !== null;
        const price = (priceOnly ?? 0) / this.rc.priceScale;
        pl.candle.applyOptions({
          price,
          lineVisible: show && this.mode === 'candle',
          axisLabelVisible: show && this.mode === 'candle',
        });
        pl.fp.applyOptions({
          price,
          lineVisible: show && this.mode === 'footprint',
          axisLabelVisible: show && this.mode === 'footprint',
        });
      }
    } finally {
      this.applyingSync = false;
    }
  }

  /**
   * Zeitbereich des anderen Panels übernehmen (gleicher Zeitrahmen, beide Chart): liegt er im Fenster,
   * wird er direkt gesetzt (Bar-Abstand aus der eigenen Breite), sonst das Fenster dort aufgebaut.
   */
  syncRange(fromSec: number, toSec: number): void {
    if (this.destroyed || this.suspended || !this.sym || this.items.length === 0) return;
    if (this.gesture.active || !(toSec > fromSec)) return;
    // springt gerade selbst (Pos1/Ende): keine fremden Zwischenstände übernehmen
    if (this.rangeMutedUntil > performance.now()) return;
    this.applyingSync = true;
    try {
      this.initialView = false;
      this.edge.cancel();
      if (this.anchor?.live) this.anchor = null;
      const w = this.chart.timeScale().width() || this.chart.paneSize(0).width || 1200;
      const plan = syncRangePlan(this.items, this.tfSec, fromSec, toSec, w);
      if (plan?.kind === 'set') {
        // getVisibleLogicalRange meldet `to − from` = sichtbare Bars − 1 (from = rechter Rand − Breite + 1):
        // für einen deckungsgleichen Bereich eine Bar mehr Breite und die Mitte entsprechend links
        const bars = plan.to - plan.from + 1;
        this.setRange({ from: plan.from - 1, to: plan.to }, Math.max(0.1, w / bars));
      } else if (plan) {
        // außerhalb des Fensters: Neuaufbau höchstens alle CHUNK_REQUEST_THROTTLE_MS (schnelles Ziehen
        // im anderen Panel baute sonst je Frame neu); der letzte Stand folgt mit dem Nachlauf unten
        const now = performance.now();
        if (now - this.lastSyncRebuild >= CHUNK_REQUEST_THROTTLE_MS) {
          this.lastSyncRebuild = now;
          this.syncTrailing = null;
          this.anchor = { centerSec: plan.centerSec, logicalWidth: plan.logicalWidth };
          this.ensureWindow(true);
        } else this.syncTrailing = [fromSec, toSec];
      }
    } finally {
      this.applyingSync = false;
    }
    // wie ein Gestenende bewerten (Zeilengröße, Modus, Bedarf), gebündelt
    if (this.syncEvalTimer) clearTimeout(this.syncEvalTimer);
    this.syncEvalTimer = setTimeout(() => {
      this.syncEvalTimer = null;
      if (this.destroyed) return;
      const t = this.syncTrailing;
      this.syncTrailing = null;
      if (t) {
        this.lastSyncRebuild = 0;
        this.syncRange(t[0], t[1]);
      } else this.evaluate();
    }, 150);
  }

  private get gestureActive(): boolean {
    return this.gesture.active;
  }

  /** Sichtbare Geometrie aus der Bibliothek (nur am Gestenende/bei Bedarf, nicht je Frame). */
  private measure(): ViewGeometry | null {
    const lr = this.logicalRange();
    const n = this.items.length;
    if (!lr || n === 0) return null;
    const from = Math.max(0, Math.ceil(lr.from));
    const to = Math.min(n - 1, Math.floor(lr.to));
    const h = this.chart.paneSize(0).height;
    const s = this.mode === 'footprint' ? this.fp : this.candle;
    const pTop = s.coordinateToPrice(0);
    const pBot = s.coordinateToPrice(h);
    if (pTop === null || pBot === null || to < from || h <= 0) return null;
    const unitTop = pTop * this.rc.priceScale;
    const unitBottom = pBot * this.rc.priceScale;
    if (unitTop <= unitBottom) return null;
    const highs: number[] = [];
    const lows: number[] = [];
    for (let i = from; i <= to; i++) {
      highs.push(this.items[i]!.h);
      lows.push(this.items[i]!.l);
    }
    return {
      highs,
      lows,
      from: 0,
      to: highs.length - 1,
      unitBottom,
      unitTop,
      pxPerUnit: h / (unitTop - unitBottom),
    };
  }

  /** Gestenende: Zeilengröße, Modus, Fenster, Farbreferenz (KONZEPT §7.2). */
  private evaluate(): void {
    if (this.suspended || !this.sym) return;
    // Noch kein Fenster: kamen die Abschnitte während einer Geste an (onBarChunk baut dann nicht), wird
    // es hier am Gestenende aus dem Cache gebaut – sonst bliebe die Serie leer (z. B. Zeitrahmenwechsel
    // direkt nach einem Klick in den Chart, Etappe 6 Browser-Prüfung)
    if (this.items.length === 0) {
      this.noFootprint = noFootprintReason({
        footprintOff: this.footprintOff,
        rs: this.availableR(),
        tf: this.tf,
        scaleMode: this.chart.priceScale('right').options().mode,
        blocked: this.blocked,
      });
      this.ensureWindow();
      return;
    }
    this.evaluateProfile();
    const rs = this.availableR();
    // Gründe, warum kein Footprint möglich ist (nicht zoombedingt) – sichtbar in der Anzeige (A)
    const scaleMode = this.chart.priceScale('right').options().mode;
    this.noFootprint = noFootprintReason({
      footprintOff: this.footprintOff,
      rs,
      tf: this.tf,
      scaleMode,
      blocked: this.blocked,
    });
    if (this.noFootprint) {
      this.setMode('candle');
      // kein alter Footprint-Hinweis; der Hinweis zu sehr vielen Bars gilt auch für Kerzen
      const lr0 = this.logicalRange();
      this.hint = candleHint(lr0 ? lr0.to - lr0.from : 0);
      this.ensureWindow();
      return;
    }
    const g = this.measure();
    if (!g) {
      // Preisskala noch nicht vermessen (vor dem ersten Zeichnen): nicht still aufgeben, im
      // nächsten Frame erneut (begrenzt); sichtbar als Grund
      this.noFootprint = 'Ansicht wird vermessen …';
      if (this.evalRetries++ < 60) {
        requestAnimationFrame(() => {
          if (!this.destroyed) this.evaluate();
        });
      } else this.noFootprint = 'Ansicht nicht vermessbar (Preisskala leer)';
    }
    if (g) {
      this.evalRetries = 0;
      const bs = this.chart.timeScale().options().barSpacing;
      const cls = rowClassFor(bs, this.rc.type, this.rowClass);
      this.rowClass = cls;
      if (this.rAuto) {
        const cur = rs.includes(this.R) ? this.R : null;
        const r = chooseRowSize(cur, rs, g, this.sym.tickRefUnits, cls);
        if (r !== this.R) this.applyR(r);
      }
      const w = this.R * this.sym.tickRefUnits;
      const rh = rowHeightPx(g, w);
      const vc = visibleCells(g, w);
      this.estVc = vc;
      this.estRh = rh;
      const lod = selectLod({ bs, rh, vc, type: this.rc.type });
      // Manuelles R wird respektiert; ist es hier nicht darstellbar, sagt die Anzeige es.
      this.hint = this.rAuto
        ? ''
        : lod === 1 && bs >= L2_MIN_BAR_SPACING
          ? MANUAL_R_TOO_FINE
          : bs >= L3_MIN_BAR_SPACING[this.rc.type] && rh < L3_MIN_ROW_HEIGHT
            ? MANUAL_R_NO_TEXT
            : '';
      if (this.manualNote)
        this.hint = this.hint ? `${this.manualNote}; ${this.hint}` : this.manualNote;
      // K1/§7.3: mehr sichtbare Bars als das Kerzen-Fenster fasst → Hinweis statt leerer Fläche
      const lr = this.logicalRange();
      const ch = candleHint(lr ? lr.to - lr.from : 0);
      if (ch) this.hint = ch;
      const fp = wantsFootprintMode(this.mode === 'footprint', { bs, rh, vc });
      this.setMode(fp ? 'footprint' : 'candle');
    }
    this.ensureWindow();
    this.colorRefDirty = true;
    this.scheduleFrame();
  }

  // ---------------------------------------------------------------- Frame: Bedarf, Farbe, Neuzeichnen

  private scheduleFrame(): void {
    if (this.frameReq) return;
    this.frameReq = requestAnimationFrame(() => {
      this.frameReq = 0;
      this.frame();
    });
  }

  private frame(): void {
    if (this.suspended || !this.sym || this.items.length === 0) return;
    const vis = this.visibleTimeRange();
    if (!vis) return;
    const center = (vis[0] + vis[1]) / 2;
    // K1: während einer Geste, die den Bereich des Fensters verlässt, Abschnitte schon anfordern
    // (gedrosselt, ohne Fensterwechsel); am Gestenende wird das Fenster dann aus dem Cache gebaut.
    if (
      this.gestureActive &&
      this.win &&
      performance.now() - this.lastChunkRequest > CHUNK_REQUEST_THROTTLE_MS
    ) {
      const span = chunkSpanSec(this.tfSec);
      if (vis[0] < this.win[0] * span || vis[1] >= (this.win[1] + 1) * span) {
        this.lastChunkRequest = performance.now();
        this.ensureWindow(false, false);
      }
    }
    if (!Number.isNaN(this.lastCenter) && center !== this.lastCenter)
      this.panDir = center > this.lastCenter ? 1 : -1;
    this.lastCenter = center;
    // Profile: Bedarf erst am Gestenende (die Profil-Zeilengröße wird dort neu bestimmt; sonst würde
    // während des Zoomens mit der alten Zeilengröße geladen)
    if (!this.gestureActive) {
      // Profil-Zeilengröße noch nie bestimmt (die Bewertung nach dem ersten Fenster fiel in einen
      // Moment ohne Preisskala): jetzt nachholen, sonst lädt kein Profil bis zur ersten Geste
      if (this.profile.R === null) this.evaluateProfile();
      this.profile.frame();
      this.bigTrades.frame();
      this.liq.frame();
      this.refill.frame();
      this.cvdDiv.frame();
    }
    if (this.mode === 'footprint') this.updateFootprintWants(vis);
    else if (this.wantedFp.size > 0) {
      this.wantedFp.clear();
      this.fpQueue.cancelAll();
    }
    if (this.colorRefDirty && this.mode === 'footprint') {
      this.colorRefDirty = false;
      this.recomputeColorRef();
    }
  }

  private updateFootprintWants(vis: [number, number]): void {
    const [df, dt] = this.dataRangeSec();
    const n = this.rc.n;
    const list = wantedTiles({
      fromSec: vis[0],
      toSec: vis[1],
      n,
      tfSec: this.tfSec,
      dataFromSec: df,
      dataToSec: dt,
      panDir: this.panDir,
    });
    // W1: solange der Renderer in einer laufenden Geste nur Kerzen zeichnet, keine Kacheln anfordern
    // (der Bedarf wird am Gestenende neu bestimmt); höchstens MAX_VISIBLE_TILES sichtbare Kacheln.
    if (this.gestureActive && this.rc.stats.lod < 2) return;
    let vis0 = 0;
    const capped = list.filter((w) =>
      w.priority === 0 ? ++vis0 <= MAX_VISIBLE_TILES : vis0 <= MAX_VISIBLE_TILES,
    );
    this.tileNote =
      vis0 > MAX_VISIBLE_TILES
        ? `${vis0} Kacheln sichtbar, ${MAX_VISIBLE_TILES} geladen – Ränder als Kerzen`
        : '';
    const series = this.rc.series;
    const wants: Want[] = [];
    const retain = new Set<string>();
    const pinned = new Set<string>();
    let minK = Infinity;
    let maxK = -Infinity;
    let visibleMissing = 0;
    for (const w of capped) {
      const key = FootprintStore.key(series, w.k);
      pinned.add(key);
      retain.add(key);
      minK = Math.min(minK, w.k);
      maxK = Math.max(maxK, w.k);
      if (this.fpStore.has(series, w.k)) continue;
      const def = this.deferredTiles.get(key);
      if (def) {
        if (!this.deferredReady(def)) continue;
        this.deferredTiles.delete(key);
      }
      if (this.fpQueue.isFinal(key)) this.fpQueue.forgetFailure(key); // abgelaufene Ablehnung (W-3)
      this.requestCfg.set(key, this.sym.tileConfigVersion);
      if (w.priority === 0) visibleMissing++;
      wants.push({
        key,
        url: this.api.footprintUrl(this.sym.name, this.tf, this.R, w.k, this.sym.tileConfigVersion),
        priority: w.priority * 1000 + wants.length,
      });
    }
    // Rückhaltezone: eine weitere Kachel je Seite wird nicht abgebrochen (kein Hin-und-her beim Pannen).
    if (minK <= maxK) {
      retain.add(FootprintStore.key(series, minK - 1));
      retain.add(FootprintStore.key(series, maxK + 1));
    }
    const prev = this.rc.prev;
    if (prev) {
      if (visibleMissing === 0) {
        this.rc.prev = null; // neue Größe vollständig sichtbar → alte nicht mehr zeichnen
        this.colorRefDirty = true;
        this.redraw();
      } else {
        // sichtbare Kacheln der alten Größe nicht verdrängen, solange sie gezeichnet werden
        const a = Math.floor(vis[0] / (prev.n * this.tfSec));
        const b = Math.floor(vis[1] / (prev.n * this.tfSec));
        for (let k = a; k <= b; k++) pinned.add(FootprintStore.key(prev.series, k));
      }
    }
    this.wantedFp = pinned;
    this.fpQueue.setWanted(wants, retain);
    // d: Einträge abgebrochener/nie geladener Anfragen entfernen
    for (const k of this.requestCfg.keys()) if (!retain.has(k)) this.requestCfg.delete(k);
  }

  private onBarChunk(key: string, buf: ArrayBuffer): void {
    if (this.destroyed) return;
    const [series, c] = key.split('#') as [string, string];
    if (series !== this.bars.series) return;
    const span = chunkSpanSec(this.tfSec) * 1000;
    // K2: Abschnitt gegen die Anfrage prüfen (wirft → als unbrauchbar gezählt, nicht wiederholt)
    this.bars.addEncoded(
      Number(c),
      buf,
      {
        sym: this.sym.name,
        tf: this.tf,
        from: Number(c) * span,
        to: (Number(c) + 1) * span,
      },
      this.sym.dataTo,
    );
    // N3: Fehler beim Fensterwechsel gehören nicht zur Antwort (sonst würde der gültige Abschnitt
    // als Lücke überschrieben) – eigene, sichtbare Meldung
    // b: gehört der Abschnitt zu einer zurückgestellten Kachel, Fenster sofort aus den neuen Daten bauen
    const reloaded = [...this.deferredTiles.values()].some(
      ([a, b]) => Number(c) >= a && Number(c) <= b,
    );
    if (reloaded) this.safely('Fensterwechsel', () => this.ensureWindow(true));
    else if (!this.gestureActive) this.safely('Fensterwechsel', () => this.ensureWindow());
  }

  /** b: Sind die neu geladenen Abschnitte einer zurückgestellten Kachel im aktuellen Fenster? */
  private deferredReady(range: [number, number]): boolean {
    return chunksReadyInWindow(range, (c) => this.bars.has(c), this.win);
  }

  /** Führt fn aus; ein Fehler wird sichtbar (Anzeige + Konsole), statt die Ursache zu verschleiern. */
  private safely(what: string, fn: () => unknown): void {
    try {
      fn();
      this.windowError = '';
    } catch (e) {
      this.windowError = `${what}: ${e instanceof Error ? e.message : String(e)}`;
      console.error(this.windowError, e);
    }
  }

  /** H3: ein endgültig fehlender Abschnitt wird als Lücke geführt, damit das Fenster darüber wachsen kann. */
  private onBarRejected(key: string): void {
    if (this.destroyed) return; // d: nach destroy() keine Verarbeitung mehr
    const [series, c] = key.split('#') as [string, string];
    if (series !== this.bars.series) return;
    // N3: einen bereits geladenen Abschnitt nie durch eine Lücke ersetzen
    if (!this.bars.has(Number(c))) this.bars.markEmpty(Number(c));
    this.hint = `Bar-Abschnitt ${c} nicht ladbar – Lücke`;
    if (!this.gestureActive) this.safely('Fensterwechsel', () => this.ensureWindow());
  }

  private onFpTile(key: string, buf: ArrayBuffer): void {
    if (this.destroyed) return; // d: nach destroy() keine Verarbeitung mehr
    const i = key.lastIndexOf('#');
    const series = key.slice(0, i);
    if (!series.startsWith(`${this.sym.name}|`)) return;
    const reqCfg = this.takeRequestCfg(key);
    if (reqCfg !== this.sym.tileConfigVersion) return; // W-1: Antwort der alten Konfiguration verwerfen
    const [sym, tf, R] = series.split('|') as [string, string, string];
    const n = this.sym.tiles[tf]?.[R];
    // K2: Header gegen die Anfrage prüfen; Abweichung wirft (→ endgültig, sichtbar, keine Schleife)
    const t0 = performance.now();
    this.fpStore.addEncoded(series, buf, {
      sym,
      tf,
      R: Number(R),
      k: Number(key.slice(i + 1)),
      n: n ?? -1,
    });
    const ms = performance.now() - t0;
    if (ms > this.counters.maxPrepareMs) this.counters.maxPrepareMs = ms;
    // A/W-3/H-1: Querprüfung gegen die Bars desselben Zeitraums (gleiche Bars, gleiche Mengen). Nur auf
    // finalen Daten ohne Lücken (sonst sind Unterschiede legitim). Erste Abweichung: Bar-Abschnitte und
    // Kachel neu laden; erst eine wiederholte Abweichung gilt als Server/Seite-Abweichung.
    const tile = this.fpStore.get(series, Number(key.slice(i + 1)));
    if (tile && tile !== 'rejected' && tile.final && tf === this.tf && this.items.length > 0) {
      const a = Math.max(tile.fromSec, this.items[0]!.time);
      const b = Math.min(
        tile.fromSec + tile.n * this.tfSec,
        this.items[this.items.length - 1]!.time + 1,
      );
      const c0 = chunkIndexAt(a, this.tfSec);
      const c1 = chunkIndexAt(b - 1, this.tfSec);
      if (b > a && this.bars.allFinal(c0, c1)) {
        const diff = compareTileWithBars(this.items, tile.time, tile.vol, tile.nBars, a, b);
        if (diff) {
          const n = (this.crossFails.get(key) ?? 0) + 1;
          this.crossFails.set(key, n);
          console.warn(`Kachel ${key}: ${diff}`);
          this.fpQueue.lastError = `Kachel ${tileLabel(key)}: passt nicht zu /bars`;
          if (n === 1) {
            // b: Abschnitte neu laden; die Kachel erst wieder anfordern, wenn die neuen Abschnitte im
            // Fenster sind (sonst prüfte sie gegen die alten Items und zählte als zweite Abweichung)
            for (let c = c0; c <= c1; c++) this.bars.drop(c);
            this.fpStore.forget(series, tile.k);
            this.deferredTiles.set(key, [c0, c1]);
            this.safely('Neuladen', () => this.ensureWindow());
          } else {
            this.fpStore.markRejected(series, tile.k);
            this.onServerMismatch(reqCfg);
          }
          return;
        }
        this.crossFails.delete(key);
      }
    }
    this.fpStore.evict(this.wantedFp);
    if (series === this.rc.series) {
      this.colorRefDirty = true;
      this.scheduleFrame();
      this.redraw();
    }
  }

  private onFpRejected(key: string, status: number, err?: unknown, body?: string): void {
    if (this.destroyed) return; // d: nach destroy() keine Verarbeitung mehr
    const i = key.lastIndexOf('#');
    const cfg = this.takeRequestCfg(key);
    if (cfg !== this.sym.tileConfigVersion) return; // Antwort der alten Konfiguration (W-1)
    // TILE-FORMAT.md: 422 mit `reason` (tile_cells_exceeded / tile_source_rows_exceeded) gilt nur für
    // diese Kachel und den Datenstand → nach REJECT_TTL_MS erneut (Kerzen bis dahin); 422 ohne `reason`
    // = (tf, R) nicht angeboten → für diese Konfiguration endgültig.
    this.fpStore.markRejected(
      key.slice(0, i),
      Number(key.slice(i + 1)),
      status === 422 && !tileRejectReason(body),
    );
    // A: Kachel passt nicht zur Anfrage (n/R/…) oder 409 (Kachelkonfiguration veraltet) → Server und
    // Seite sind nicht auf demselben Stand
    if (status === 409 || err instanceof TileMismatchError) this.onServerMismatch(cfg);
  }

  /** Kachelkonfiguration, mit der eine Anfrage gestellt wurde (W-1: späte Antworten erkennen). */
  private takeRequestCfg(key: string): number {
    const c = this.requestCfg.get(key);
    this.requestCfg.delete(key);
    return c ?? this.sym.tileConfigVersion;
  }

  /**
   * A/W-1: Server und Seite nicht auf demselben Stand. Zustandsautomat (mismatch.ts): ein Neuladen von
   * /symbols je Welle; weitere Abweichungen währenddessen und Antworten der alten Konfiguration werden
   * ignoriert; gesperrt nur, wenn das Neuladen nichts geändert hat (nach RETRY_MS neuer Versuch).
   */
  private onServerMismatch(responseCfg: number): void {
    const act = this.recovery.onMismatch(responseCfg, this.sym.tileConfigVersion, Date.now());
    if (act !== 'refetch') return;
    const before = this.sym;
    this.svc.symbols
      .refetch(REFETCH_TIMEOUT_MS) // d: nie ewig „refetching"
      .then((r) => {
        if (this.destroyed) return;
        const s = r.symbols.find((x) => x.name === before.name);
        // c: nur Kachelkonfiguration zählt (dataTo ändert sich auf einem Live-Server laufend)
        const changed = !!s && tileConfigChanged(before, s);
        this.recovery.onRefetched(changed, Date.now());
        if (!changed || !s) {
          this.block();
          return;
        }
        this.applyNewSymbols(r.symbols);
      })
      .catch((e: unknown) => {
        if (this.destroyed) return;
        this.recovery.onRefetchFailed(Date.now());
        this.block(` (${e instanceof Error ? e.message : String(e)})`);
      });
  }

  /** Sperre setzen; nach RETRY_MS von selbst wieder versuchen (Review a). */
  private block(detail = ''): void {
    this.blocked = SERVER_MISMATCH + detail;
    this.fpQueue.cancelAll();
    this.requestCfg.clear();
    this.cancelRetry?.();
    const id = setTimeout(() => {
      this.cancelRetry = null;
      if (this.destroyed) return;
      if (this.recovery.expire(Date.now())) {
        this.blocked = '';
        this.evaluate(); // Footprint-Modus wieder möglich → neue Anfragen → ggf. neue Prüfung
      }
    }, RETRY_MS);
    this.cancelRetry = () => clearTimeout(id);
  }

  /** Neue /symbols übernehmen (Konfiguration geändert): Kachel-Caches neu, Serie neu aufsetzen. */
  private applyNewSymbols(symbols: SymbolInfo[]): void {
    const s = symbols.find((x) => x.name === this.sym.name);
    if (!s) return;
    this.blocked = '';
    this.symbols = symbols;
    this.fpStore = new FootprintStore(s.qtyDecimals);
    this.crossFails.clear();
    this.deferredTiles.clear();
    this.requestCfg.clear();
    this.fpQueue.clearFailures();
    this.setSeries(s.name, this.tf, this.currentAnchor());
  }

  /** P95 der |Werte| über die sichtbaren Bars (KONZEPT §6.1), nicht je Frame. */
  private scratch = new Float64Array(1 << 15);
  private scratch2 = new Float64Array(1 << 12);
  private recomputeColorRef(): void {
    const lr = this.logicalRange();
    const tiles = this.fpStore.tiles(this.rc.series);
    if (!lr || !tiles) return;
    const from = Math.max(0, Math.floor(lr.from));
    const to = Math.min(this.items.length - 1, Math.ceil(lr.to));
    const type = this.rc.type;
    const bid = type === 'bidask';
    let m = 0;
    let m2 = 0;
    const push = (v: number) => {
      if (m === this.scratch.length) {
        const b = new Float64Array(m * 2);
        b.set(this.scratch);
        this.scratch = b;
      }
      this.scratch[m++] = v;
    };
    // Typ Delta + Volume: zweite Referenz für die Volumen-Hälfte
    const push2 = (v: number) => {
      if (m2 === this.scratch2.length) {
        const b = new Float64Array(m2 * 2);
        b.set(this.scratch2);
        this.scratch2 = b;
      }
      this.scratch2[m2++] = v;
    };
    const prev = this.rc.prev;
    const prevTiles = prev ? this.fpStore.tiles(prev.series) : undefined;
    const lookup = (t: number): [PreparedTile, number] | null => {
      for (const [m, n] of [
        [tiles, this.rc.n],
        [prevTiles, prev?.n ?? 1],
      ] as const) {
        const st = m?.get(Math.floor(t / (n * this.tfSec)));
        if (!st || st === 'rejected') continue;
        const bi = st.slot[(t - st.fromSec) / this.tfSec];
        if (bi !== undefined && bi >= 0) return [st, bi];
      }
      return null;
    };
    for (let i = from; i <= to; i++) {
      const t = this.items[i]!.time;
      const hit = lookup(t);
      if (!hit) continue;
      const [tile, bi] = hit;
      for (let j = tile.levelOffset[bi]!; j < tile.levelOffset[bi + 1]!; j++) {
        const b = tile.buy[j]!;
        const x = tile.sell[j]!;
        if (bid) {
          push(b);
          push(x);
        } else if (type === 'volume') push(b + x);
        else {
          push(Math.abs(b - x));
          if (type === 'deltavol') push2(b + x);
        }
      }
      if (m > 200_000) break;
    }
    if (m === 0) return;
    this.rc.colorRef = Math.max(1, quantileInPlace(this.scratch, m, COLOR_REF_PERCENTILE));
    if (m2 > 0)
      this.rc.colorRef2 = Math.max(1, quantileInPlace(this.scratch2, m2, COLOR_REF_PERCENTILE));
    this.counters.colorRefs++;
    this.redraw();
  }

  /** Neuzeichnen anstoßen, ohne Daten zu setzen (die Bibliothek zeichnet im nächsten Frame). */
  private redraw(): void {
    this.fp.applyOptions({});
    this.statsSeries?.applyOptions({});
  }

  /**
   * Profil-Zeilengröße nach der Pixelhöhe der Preisskala (Gestenende, unabhängig vom Footprint-R).
   * Ist die Preisskala noch nicht vermessen und das Profil-R noch nie bestimmt, im nächsten Frame
   * erneut (begrenzt, wie evaluate) – ein ruhender Chart ohne Live-Daten bliebe sonst ohne Profil.
   */
  private evaluateProfile(): boolean {
    const h = this.chart.paneSize(0).height;
    const s = this.mode === 'footprint' ? this.fp : this.candle;
    const pTop = s.coordinateToPrice(0);
    const pBot = s.coordinateToPrice(h);
    if (pTop === null || pBot === null || h <= 0 || pTop <= pBot) {
      if (this.profile.R === null && this.profRetries++ < PROFILE_EVAL_RETRIES)
        requestAnimationFrame(() => {
          if (!this.destroyed && this.profile.R === null) this.evaluateProfile();
        });
      return false;
    }
    this.profRetries = 0;
    this.profile.evaluate(h / ((pTop - pBot) * this.rc.priceScale));
    return true;
  }
  private profRetries = 0;

  // ---------------------------------------------------------------- Buch/Liquidationen (Etappe B)

  /** Zustand der Book-Ebenen (Tiefe: synchrones Buch nötig; Liquidationen: Strom genügt). */
  bookState(depth: boolean): BookUiState {
    return bookUiState(
      this.live.offers(depth ? 'depth' : 'liq'),
      this.live.connected,
      this.live.bookLive,
      depth,
      this.sym?.liquidations?.available !== false,
    );
  }

  /** Kanäle der Live-Verbindung nach den sichtbaren Ebenen (liq: Marker oder Stats-Zeilen; depth). */
  private updateLiveChannels(): void {
    const ch: ('liq' | 'depth')[] = [];
    if (this.liq.active) ch.push('liq');
    if (this.depth.enabled) ch.push('depth');
    this.live.setChannels(ch);
  }

  /** Ebene Liquidationen: Marker an/aus und Schwelle (ganze USDT). */
  setLiq(on: boolean, minUsdt: number, cluster = true): void {
    this.liq.enabled = on;
    this.liq.minUsdt = minUsdt;
    this.liq.cluster = cluster;
    this.liq.changed();
    this.updateLiveChannels();
  }

  /** Ebene „Refill" (Etappe R3, vorläufig): an/aus und Regelparameter (Mindestgröße aufgelöst). */
  setRefill(p: RflResolved): void {
    this.refill.enabled = p.on;
    this.refill.params = { ...p };
    this.refill.changed();
  }

  /** Ebene „CVD-Divergenz" (Beobachtung): an/aus, Schwelle, 4-h-Beobachtung, ausgeblendete zeigen. */
  setCvdDiv(p: DvParams): void {
    this.cvdDiv.enabled = p.on;
    this.cvdDiv.params = { ...p };
    this.cvdDiv.changed();
  }

  /** angezeigter CVD-Wert (Basiswährung) am Schluss des Bars mit Beginn tSec (null: CVD-Fläche aus/unbekannt). */
  private cvdValueAt(tSec: number): number | null {
    const c = this.cvdCols;
    if (!this.cvdSeries || !c || !this.sym) return null;
    const i = indexAtOrBefore(this.items, tSec);
    const it = this.items[i];
    if (!it || it.time !== tSec) return null;
    const v = c.cvd[i];
    if (v === undefined || !Number.isFinite(v)) return null;
    return cvdShown(v / 10 ** this.sym.qtyDecimals, c.from[i]!, this.cvdAnchor());
  }

  /** Ebene „Liq-Zonen (geschätzt)" (Etappe B2c): an/aus und Einstellungen. */
  setLiqZones(p: LqzParams): void {
    this.liqZones.set(p);
  }

  /** Tiefenleiste an/aus, Breite (CSS-px), Skalierung. */
  setDepth(on: boolean, width: number, scale: 'lin' | 'sqrt'): void {
    this.depth.enabled = on;
    this.depth.width = width;
    this.depth.scale = scale;
    this.depth.redraw();
    this.updateLiveChannels();
  }

  // ---------------------------------------------------------------- Live (KONZEPT §5.7, Etappe 1)

  private onLive(kind: string, m?: unknown): void {
    if (this.destroyed) return;
    // Buch/Liquidationen (Etappe B): nur die Ebenen neu zeichnen, die Bars bleiben unberührt
    if (kind === 'liq' || kind === 'bstat' || kind === 'dsnap' || kind === 'ddelta') {
      if (kind === 'liq' || kind === 'bstat') {
        // neue Verbindung oder Wiederkehr des Book-Recorders (Epoche): Naht neu laden
        const b = this.live.bookLive;
        this.liq.liveChanged(
          b ? b.id * 1000 + b.epoch : 0,
          b?.liqVersion ?? 0,
          b?.since ?? Date.now(),
        );
      }
      if (kind !== 'liq' && this.depth.enabled) this.depth.redraw();
      return;
    }
    if (kind === 'conn' && this.depth.enabled) this.depth.redraw();
    // Etappe B2c: neue Live-Minuten räumen geschätzte Zonen nach processedTo ab
    if (kind === 'tick' || kind === 'snap') this.liqZones.liveChanged();
    if (kind === 'commit') this.scheduleReload((m as CommitMsg).committedTo);
    // neuer Stand (Verbindung, Neustart des Recorders): letzten vorläufigen Abschnitt auffrischen
    else if (kind === 'snap') this.scheduleReload(this.live.book?.committedTo ?? 0);
    this.scheduleLiveApply();
  }

  private scheduleLiveApply(): void {
    if (this.liveReq || this.destroyed) return;
    this.liveReq = requestAnimationFrame(() => {
      this.liveReq = 0;
      this.applyLive();
    });
  }

  /**
   * Live-Buckets in `items` einarbeiten (Fenster `run`). `beforeSetData`: Liste wird gleich gesetzt
   * (einfügen erlaubt, keine series.update). Liefert die Aktualisierungen bzw. null (nichts zu tun).
   * Wirft nie: ein Fehler hier darf die DB-Ansicht nicht stören.
   */
  private overlayLive(
    items: BarItem[],
    run: [number, number],
    beforeSetData: boolean,
  ): ReturnType<typeof mergeLive> | null {
    try {
      const book = this.live.book;
      if (!book?.ready || !this.sym) return null;
      const latest = book.latest();
      if (latest) {
        const edge = latest.ts + MINUTE_MS;
        // Live-Rand nur plausibel weit (Serverzeit + 2 min), nie zurück
        if (edge > this.liveEdgeMs && edge <= book.serverMs + 2 * MINUTE_MS) this.liveEdgeMs = edge;
      }
      const r = composeLive(
        book.sortedBars(),
        book.from,
        this.tfSec,
        chunkSpanSec(this.tfSec),
        run,
        this.bars,
        this.sym.priceDecimals,
      );
      for (const c of r.reload) {
        const key = `${this.bars.series}#${c}|${book.from}`;
        if (key === this.reloadedFor) continue;
        this.reloadedFor = key;
        this.scheduleReload(0, c);
      }
      // Live-Rand hat das Fenster verlassen: Fenster wachsen lassen, höchstens alle 5 s
      if (r.beyond && !beforeSetData && !this.gestureActive) {
        const now = performance.now();
        if (now - this.lastBeyondEnsure >= LIVE_BEYOND_ENSURE_MS) {
          this.lastBeyondEnsure = now;
          this.ensureWindow();
        }
      }
      return mergeLive(items, r.items, beforeSetData);
    } catch (e) {
      console.warn('Live-Einarbeitung fehlgeschlagen', e);
      return null;
    }
  }

  /** Live-Stand auf die Serien (series.update), Preislinie; höchstens einmal je Frame. */
  private applyLive(): void {
    if (this.destroyed) return;
    // Etappe 6: nicht aktives/unsichtbares Panel seltener (auch die Preislinie: kein Neuzeichnen)
    if (this.liveThrottleMs > 0) {
      const t = performance.now();
      const wait = this.liveThrottleMs - (t - this.lastThrottledApply);
      if (wait > 0) {
        if (!this.liveRetry)
          this.liveRetry = setTimeout(() => {
            this.liveRetry = null;
            this.scheduleLiveApply();
          }, wait);
        return;
      }
      this.lastThrottledApply = t;
    }
    // Live-Rand außerhalb des sichtbaren Bereichs (Historie): höchstens 1 Hz einarbeiten
    const lr = this.logicalRange();
    const offscreen = !!lr && lr.to < this.items.length - 2;
    const now = performance.now();
    if (offscreen && now - this.lastOffscreenApply < LIVE_OFFSCREEN_APPLY_MS) {
      this.updatePriceLine();
      if (!this.liveRetry)
        this.liveRetry = setTimeout(() => {
          this.liveRetry = null;
          this.scheduleLiveApply();
        }, LIVE_OFFSCREEN_APPLY_MS);
      return;
    }
    if (offscreen) this.lastOffscreenApply = now;
    if (!this.suspended && this.sym && this.win && this.items.length > 0) {
      const res = this.overlayLive(this.items, this.win, false);
      if (res) {
        this.liveStats.applies++;
        if (res.rebuild) {
          this.liveStats.rebuilds++;
          this.rebuildWindow(this.win);
        } else {
          this.forwardLive(res.updates);
          if (res.updates.length > 0) this.barsRev++;
          this.liveStats.updates += res.updates.length;
        }
      }
    }
    this.updatePriceLine();
  }

  private updatePriceLine(): void {
    const pl = this.priceLines;
    if (!pl || !this.sym) return;
    const book = this.live.book;
    const st = this.live.uiState();
    const p = book?.ready ? book.price : null;
    const show = p !== null && !this.suspended && st !== 'disconnected' && st !== 'frozen';
    const price = (p ?? 0) / 10 ** this.sym.priceDecimals;
    const key = `${show}|${price}|${this.mode}`;
    if (key === this.priceLineKey) return;
    this.priceLineKey = key;
    pl.candle.applyOptions({
      price,
      lineVisible: show && this.mode === 'candle',
      axisLabelVisible: show && this.mode === 'candle',
    });
    pl.fp.applyOptions({
      price,
      lineVisible: show && this.mode === 'footprint',
      axisLabelVisible: show && this.mode === 'footprint',
    });
  }

  private cancelReload(): void {
    if (this.reload?.timer) clearTimeout(this.reload.timer);
    this.reload = null;
  }

  /**
   * Letzten vorläufigen Bar-Abschnitt neu laden (nach commit 0…2 s Zufallsverzug, damit nicht alle
   * Besucher gleichzeitig kommen). `target`: committedTo, das die Antwort mindestens haben soll (der
   * Server-Cache hält nicht finale Antworten bis 10 s, der Katalog folgt dem commit nach ≤ pollMs) –
   * sonst später erneut, höchstens LIVE_RELOAD_ATTEMPTS Mal.
   */
  private scheduleReload(target: number, chunk?: number): void {
    if (!this.sym || !this.win || this.suspended) return;
    const span = chunkSpanSec(this.tfSec);
    const c =
      chunk ??
      (target > 0 ? Math.floor(bucketOf(target - 1, this.tfSec) / 1000 / span) : this.win[1]);
    if (this.bars.committedTo(c) === undefined) return; // nicht geladen (kommt beim Fensterbedarf frisch)
    const r = this.reload;
    if (r && r.c === c) {
      r.target = Math.max(r.target, target);
      if (r.inFlight) r.again = true;
      return;
    }
    this.cancelReload();
    const nr: NonNullable<ChartController['reload']> = {
      c,
      target,
      timer: null,
      inFlight: false,
      again: false,
      attempts: 0,
    };
    this.reload = nr;
    nr.timer = setTimeout(() => this.runReload(nr), Math.random() * LIVE_RELOAD_JITTER_MS);
  }

  private runReload(r: NonNullable<ChartController['reload']>): void {
    if (this.reload !== r || this.destroyed) return;
    r.timer = null;
    r.inFlight = true;
    r.again = false;
    r.attempts++;
    const store = this.bars;
    const sym = this.sym;
    const tf = this.tf;
    const span = chunkSpanSec(this.tfSec) * 1000;
    const from = r.c * span;
    const to = from + span;
    this.liveStats.reloads++;
    let done = false;
    panelFetch(this.svc, this.api.barsUrl(sym.name, tf, from, to, this.barsStats), {
      cache: 'no-cache',
      signal: timeoutSignal(REFETCH_TIMEOUT_MS),
    })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.arrayBuffer();
      })
      .then((buf) => {
        if (this.destroyed || this.reload !== r || store !== this.bars) return;
        // Verbindung wird gerade neu aufgebaut (kein snap): nicht ablösen – der snap lädt erneut
        if (!this.live.book?.ready) {
          done = true;
          this.liveStats.reloadsSkipped++;
          return;
        }
        const oldC = store.committedTo(r.c);
        const oldCols = store.columns(r.c);
        const took = store.addEncoded(r.c, buf, { sym: sym.name, tf, from, to }, sym.dataTo, true);
        const newC = store.committedTo(r.c);
        if (!took || oldC === undefined || newC === undefined || !oldCols) {
          this.liveStats.reloadsStale++;
        } else {
          this.afterReload(r.c, oldC, newC, oldCols);
          if (newC >= r.target) done = true;
          else this.liveStats.reloadsStale++;
        }
      })
      .catch((e: unknown) => console.warn('Live: Abschnitt neu laden fehlgeschlagen', e))
      .finally(() => {
        if (this.reload !== r) return;
        r.inFlight = false;
        if (done && !r.again) {
          this.reload = null;
          return;
        }
        if (done) r.attempts = 0; // neuer commit während des Ladens
        if (r.attempts >= LIVE_RELOAD_ATTEMPTS) {
          this.reload = null;
          return;
        }
        r.timer = setTimeout(() => this.runReload(r), done ? 0 : 2_000 * r.attempts);
      });
  }

  /**
   * Neu geladener Abschnitt: Ablösen prüfen (alter DB-Anteil + Live-Minuten in [oldC, newC) = neuer
   * DB-Anteil; Abweichungen zählen und melden), dann die Items ab dem älteren committedTo aus DB +
   * Live neu (series.update; nur wenn nötig setData).
   */
  private afterReload(
    c: number,
    oldC: number,
    newC: number,
    oldCols: NonNullable<ReturnType<BarStore['columns']>>,
  ): void {
    const book = this.live.book;
    if (book?.ready) {
      const h = checkHandover(
        book.sortedBars(),
        book.from,
        oldC,
        newC,
        this.tfSec,
        (t) => this.bars.itemAt(c, t, oldCols),
        (t) => this.bars.itemAt(c, t),
      );
      this.liveStats.handovers += h.checked;
      if (h.diffs.length > 0) {
        this.liveStats.mismatches += h.diffs.length;
        this.liveStats.lastMismatch = h.diffs[0]!;
        console.warn(`Live → Datenbank: ${h.diffs.length} Abweichung(en) beim Ablösen`, h.diffs);
      }
    }
    if (!this.win || c < this.win[0] || c > this.win[1] || this.suspended) return;
    const fromSec = bucketOf(Math.min(oldC, newC), this.tfSec) / 1000;
    const toSec = (c + 1) * chunkSpanSec(this.tfSec);
    const db = this.bars.itemsFrom(c, fromSec);
    const i0 = indexAtOrBefore(this.items, fromSec - 1) + 1;
    // ein Bucket des alten Stands ohne Gegenstück in der neuen Antwort (DB + Live) → neu aufbauen
    const have = new Set(db.map((x) => x.time as number));
    const liveTimes = new Set<number>();
    const r = this.overlayLive(db, this.win, true); // DB-Items + Live (eingefügt)
    for (const x of db) if (x.live) liveTimes.add(x.time);
    let missing = false;
    for (let i = i0; i < this.items.length && this.items[i]!.time < toSec; i++) {
      const t = this.items[i]!.time;
      if (!have.has(t) && !liveTimes.has(t)) missing = true;
    }
    if (!r || missing) {
      this.rebuildWindow(this.win);
      return;
    }
    const res = mergeLive(this.items, db);
    if (res.rebuild) {
      this.liveStats.rebuilds++;
      this.rebuildWindow(this.win);
      return;
    }
    this.forwardLive(res.updates);
    if (res.updates.length > 0) this.barsRev++;
    this.liveStats.updates += res.updates.length;
  }

  /**
   * Live-Änderungen einzelner Bars an beiden Live-Stellen gleich weitergeben: Kerzen, Footprint (nur im
   * Footprint-Modus) und jede Unterfläche mit ihrer eigenen Abbildung (Volumen: das Bar-Item, CVD: der
   * neu gerechnete Linienpunkt).
   */
  private forwardLive(updates: readonly { item: BarItem; historical: boolean }[]): void {
    forwardBarUpdates(updates, [this.candle, this.mode === 'footprint' ? this.fp : null]);
    for (const sub of this.subs) sub.applyUpdates?.(updates);
  }

  /** Daten aller Unterflächen aus den Bar-Items setzen (einzige Stelle; Fenster- und Serienwechsel). */
  private subsSetItems(items: readonly BarItem[]): void {
    for (const sub of this.subs) sub.setItems(items);
  }

  /** Zustand der Live-Anzeige (Statuszeile; ≤ 4 Hz abgefragt). */
  liveInfo(): LiveInfo | null {
    // ruhend (TPO-Ansicht): keine Live-Anzeige statt „getrennt"
    if (!this.sym || this.live.isDetached) return null;
    const book = this.live.book;
    const state = this.live.uiState();
    const st = book?.status;
    const title: string[] = [];
    if (state === 'disconnected')
      title.push(
        st && book?.ready && !st.recorder
          ? 'Recorder nicht erreichbar'
          : this.live.paused
            ? 'Tab im Hintergrund – getrennt'
            : 'Live-Verbindung getrennt, verbinde neu …',
      );
    if (st?.frozen) title.push(`Tag wird nicht live geschrieben: ${st.frozen}`);
    if (st?.catchUp)
      title.push(
        `Lücke im Datenstrom – Recorder holt per REST nach; keine Live-Daten ab ${st.gapFrom ? fmtShown(st.gapFrom) : '?'}`,
      );
    if (st && !st.stream && state !== 'disconnected') title.push('Binance-Stream getrennt');
    if (book?.ready && book.eventMs !== null && state !== 'disconnected') {
      const lag = ((book.recvMs ?? book.serverMs) - book.eventMs) / 1000;
      title.push(`Verzögerung Binance → Recorder ${lag.toFixed(1)} s`);
      const quiet = (this.live.health?.quietMs ?? 0) / 1000;
      if (quiet >= 5) title.push(`seit ${quiet.toFixed(0)} s keine Trades`);
    }
    if (st && st.backlog > 1) title.push(`${st.backlog} Minuten noch nicht geschrieben`);
    if (this.liveStats.mismatches > 0)
      title.push(`${this.liveStats.mismatches} Abweichung(en) live ↔ Datenbank (Konsole)`);
    let price = '';
    let vol = '';
    let delta = '';
    const last = this.items[this.items.length - 1];
    if (book?.ready && book.price !== null && state !== 'disconnected') {
      price = exactDecimal(book.price, this.sym.priceDecimals);
      if (last?.live) {
        vol = fmtQty(last.v, this.sym.qtyDecimals);
        delta = fmtQty(last.b - last.s, this.sym.qtyDecimals, true);
      }
    }
    const lastTradeMs =
      book?.ready && book.eventMs !== null && state !== 'disconnected' ? book.eventMs : null;
    return {
      state,
      label: LIVE_LABELS[state],
      title: title.join(' · '),
      price,
      vol,
      delta,
      lastTradeMs,
    };
  }

  /**
   * Belegtes Datenende (ms, exklusiv) der aktuellen Serie, größter je gesehener Wert (0 = kein Beleg):
   * Ende des letzten endgültigen (nicht live) Bars am Datenrand – über 1m nur dessen erste Minute –
   * bzw. das Ende der vorletzten Live-Minute (die neueste kann noch laufen).
   */
  dataEvidenceMs(): number {
    let e = this.liveEdgeMs > 0 ? this.liveEdgeMs - MINUTE_MS : 0;
    if (this.windowHasEnd()) {
      for (let i = this.items.length - 1; i >= 0; i--) {
        const it = this.items[i]!;
        if (it.live) continue;
        e = Math.max(e, (it.time + Math.min(this.tfSec, 60)) * 1000);
        break;
      }
    }
    this.seenEndMs = Math.max(this.seenEndMs, e);
    return this.seenEndMs;
  }

  /** Größter je gesehener Beleg des Datenendes der Serie (dataEvidenceMs), beim Serienwechsel 0. */
  private seenEndMs = 0;

  /** Reicht das geladene Fenster bis zum letzten Abschnitt der Daten (Live-Rand)? */
  private windowHasEnd(): boolean {
    if (!this.sym || !this.win) return false;
    return this.win[1] >= chunkIndexAt(this.dataRangeSec()[1] - 1, this.tfSec);
  }

  /** Ist der Live-Rand (letzter Bar) sichtbar? Solange die Serie lädt: ja (kein Knopf). */
  liveEdgeVisible(): boolean {
    if (!this.sym || this.suspended) return true;
    return liveEdgeVisible(
      this.logicalRange(),
      this.items.length,
      this.windowHasEnd(),
      performance.now(),
      this.edge.untilMs,
    );
  }

  /**
   * Zum aktuellen Stand (Knopf/Taste End): an den rechten Rand scrollen, Bar-Abstand bleibt. Liegt das
   * Fenster in der Historie, zuerst das Fenster am Datenende aufbauen (Anker `live`). Die Startansicht
   * (initialView) wird dabei nicht wieder eingeschaltet: spätere Auffrischungen verschieben eine danach
   * wieder verlassene Ansicht nicht (stillInitialView, 8fc9978).
   */
  goLive(): void {
    if (!this.sym || this.suspended || this.items.length === 0) return;
    if (this.windowHasEnd()) {
      this.scrollToEdge();
      // wie ein Gestenende bewerten, sobald die Bibliothek den neuen Ausschnitt übernommen hat
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (!this.destroyed) this.evaluate();
        }),
      );
      return;
    }
    const lr = this.logicalRange();
    this.anchor = {
      centerSec: this.dataRangeSec()[1],
      logicalWidth: lr ? lr.to - lr.from : 200,
      live: true,
    };
    this.ensureWindow(true);
  }

  /**
   * Tastatur (P3-3): um 10 % (big: 50 %) des sichtbaren Bereichs verschieben; dir −1 = früher. Gilt
   * wie eine Mausgeste (beendet Startansicht und ausstehenden Rand-Scroll, danach Bewertung).
   */
  keyPan(dir: -1 | 1, big: boolean): void {
    const lr = this.logicalRange();
    if (!this.sym || this.suspended || !lr || this.items.length === 0) return;
    this.gesture.wheel();
    const step = panStepBars(lr.to - lr.from, big);
    const ts = this.chart.timeScale();
    const pos = ts.scrollPosition();
    // nach rechts mit Anschlag am Live-Rand (gleiche Definition wie liveEdgeVisible: letzter Bar des
    // Fensters, das das Datenende enthält)
    const next = panTarget(pos, dir, step, ts.options().rightOffset, this.windowHasEnd());
    if (next !== pos) ts.scrollToPosition(next, false);
  }

  /**
   * Tastatur: Zoomschritt (dir 1 = hinein). Ist der Live-Rand sichtbar, bleibt er am rechten Rand (wie
   * die Bibliothek beim Mausrad), sonst bleibt die Bildmitte.
   */
  keyZoom(dir: -1 | 1): void {
    const lr = this.logicalRange();
    if (!this.sym || this.suspended || !lr || this.items.length === 0) return;
    const atEdge = this.liveEdgeVisible();
    this.gesture.wheel();
    const ts = this.chart.timeScale();
    const bs = zoomedBarSpacing(this.pendingSpacing ?? ts.options().barSpacing, dir);
    if (atEdge) {
      ts.applyOptions({ barSpacing: bs });
      this.scrollToEdge();
    } else this.setRange(lr, bs);
  }

  /** Tastatur Pos1: an den Anfang der Daten (Fenster dort aufbauen, Bar-Abstand bleibt). */
  goStart(): void {
    const lr = this.logicalRange();
    if (!this.sym || this.suspended || !lr || this.items.length === 0) return;
    this.gesture.wheel();
    const w = lr.to - lr.from;
    const df = this.dataRangeSec()[0];
    if (this.win && this.win[0] <= chunkIndexAt(df, this.tfSec)) {
      // erster Datenabschnitt ist im Fenster (der erste Bar kann nach dataFrom liegen): nur verschieben
      this.setRange({ from: -1, to: w - 1 });
      return;
    }
    this.anchor = { centerSec: df + (w / 2) * this.tfSec, logicalWidth: w, start: true };
    this.ensureWindow(true);
  }

  /** Bars von [fromMs, toMs) vollständig, unveränderlich und lückenlos im aktuellen Fenster? */
  private barsCoverFinal(fromMs: number, toMs: number): boolean {
    if (!this.win || !this.bars) return false;
    // nur bei an den Bars ausgerichteten Grenzen vergleichbar (z. B. offsetH 1 bei 4h nicht)
    if ((fromMs / 1000) % this.tfSec !== 0 || (toMs / 1000) % this.tfSec !== 0) return false;
    const c0 = chunkIndexAt(fromMs / 1000, this.tfSec);
    const c1 = chunkIndexAt((toMs - 1) / 1000, this.tfSec);
    return (
      c0 >= this.win[0] && c1 <= this.win[1] && this.bars.settled(c0, c1, toMs, PROFILE_SETTLE_MS)
    );
  }
}

/** Start-Bar-Abstand: L3-Schwelle des Typs + 5 % (Delta 46 px, Bid×Ask 84 px). */
export function initialBarSpacing(type: FootprintType): number {
  return Math.round(L3_MIN_BAR_SPACING[type] * 1.05);
}

/**
 * Anzahl Delta-Kerzen in der Startansicht. null = so viele, wie bei 46 px Bar-Abstand passen (heute
 * ≈ 32 auf 1600 px, Median ≈ 5–7 Zeilen je Kerze). Eine Zahl (z. B. 20) ergibt weniger, breitere Kerzen
 * mit mehr Zeilen (≈ 7 Zeilen auf 15m/1h). Bid×Ask skaliert entsprechend (Verhältnis der L3-Schwellen).
 * Umschalten = diese eine Zeile ändern.
 */
export const START_CANDLES: number | null = null;

/** Bar-Abstand der Startansicht (nie unter der Zahlenschwelle des Typs). */
export function startBarSpacing(type: FootprintType, paneWidth: number): number {
  const min = initialBarSpacing(type);
  if (START_CANDLES === null) return min;
  const scale = L3_MIN_BAR_SPACING[type] / L3_MIN_BAR_SPACING.delta;
  return Math.max(min, (paneWidth / START_CANDLES) * scale);
}

/** Zeitrahmen mit Footprint-Angebot des Symbols, aufsteigend nach Dauer (nur bekannte Kürzel). */
export function offeredTimeframes(s: Pick<SymbolInfo, 'tiles'>): string[] {
  return Object.keys(s.tiles)
    .filter((tf) => isTimeframe(tf) && Object.keys(s.tiles[tf] ?? {}).length > 0)
    .sort((a, b) => tfSeconds(a) - tfSeconds(b));
}

/** Abstand der /symbols-Aktualisierung (neue Symbole, dataTo; Konfigurationswechsel). */
export { SYMBOLS_REFRESH_MS } from './symbols-hub.ts';

/**
 * Gilt die Startansicht (rechter Rand, folgt neuen Bars) noch? Nur solange der letzte Bar sichtbar
 * ist. `initialView` wird sonst nur von Nutzergesten (Zeiger, Rad) zurückgesetzt; wurde der
 * Ausschnitt ohne Geste verschoben (programmatisch, oder eine Geste vor dem ersten Fensteraufbau),
 * schob jeder spätere Neuaufbau (/symbols mit geänderter Kachelkonfiguration → applyNewSymbols,
 * Live-Neuladen) die Ansicht per Rand-Scroll an den rechten Rand. Ohne Bereich oder Bars
 * (Serie lädt noch) bleibt der Zustand.
 */
export function stillInitialView(
  initialView: boolean,
  lr: { from: number; to: number } | null,
  n: number,
  now = 0,
  edgeScrollUntil = 0,
): boolean {
  if (!initialView) return false;
  // Rand-Scroll ausstehend: getVisibleLogicalRange liefert noch den alten Ausschnitt (z. B.
  // Symbolwechsel aus der Historie) – nicht als „verlassen" werten
  if (now < edgeScrollUntil) return true;
  return lr === null || n === 0 || lastBarVisible(lr, n);
}

/** Letzter Bar (Index n − 1) im sichtbaren Bereich – eine Definition für Startansicht und Live-Knopf. */
export function lastBarVisible(lr: { from: number; to: number }, n: number): boolean {
  return lr.from <= n - 1 && lr.to >= n - 1;
}

/**
 * Ist der Live-Rand sichtbar (Knopf „zum aktuellen Stand" ausblenden)? Gleiche Definition wie
 * stillInitialView (lastBarVisible, ausstehender Rand-Scroll zählt als sichtbar), zusätzlich muss das
 * Fenster bis zum Datenende reichen. Ohne Bereich oder Bars (Serie lädt) gilt er als sichtbar.
 */
export function liveEdgeVisible(
  lr: { from: number; to: number } | null,
  n: number,
  windowHasEnd: boolean,
  now = 0,
  edgeScrollUntil = 0,
): boolean {
  if (lr === null || n === 0) return true;
  if (!windowHasEnd) return false;
  return now < edgeScrollUntil || lastBarVisible(lr, n);
}

/**
 * Marke „Rand-Scroll ausstehend": gesetzt bei jedem scrollToEdge, im nächsten Frame verlängert – aber
 * nur, wenn keine neuere Marke oder Nutzergeste dazwischenkam (Generation). Eine Geste löscht sie.
 */
export class EdgeScrollMark {
  private until = 0;
  private gen = 0;
  get untilMs(): number {
    return this.until;
  }
  mark(now: number): number {
    this.until = now + EDGE_SCROLL_MS;
    return ++this.gen;
  }
  frame(gen: number, now: number): void {
    if (gen === this.gen) this.until = Math.max(this.until, now + EDGE_SCROLL_MS);
  }
  cancel(): void {
    this.until = 0;
    this.gen++;
  }
  pending(now: number): boolean {
    return now < this.until;
  }
}

/**
 * Rand-Scroll gilt so lange (ms) nach dem ersten Frame als ausstehend: die Bibliothek übernimmt die
 * Position im nächsten Frame (gemessen: 1 Frame); Reserve für langsame Frames.
 */
export const EDGE_SCROLL_MS = 250;

/** Nächstes R (logarithmisch) aus einer aufsteigenden Liste. */
export function nearestR(rs: readonly number[], r: number): number {
  let best = rs[0] ?? r;
  for (const x of rs) if (Math.abs(Math.log(x / r)) < Math.abs(Math.log(best / r))) best = x;
  return best;
}

/** Zeilengröße R (Ticks) in Preiseinheiten, z. B. BTC R=50 → "5 USDT". */
export function rowLabel(
  R: number,
  sym: Pick<SymbolInfo, 'tickRefUnits' | 'priceDecimals' | 'name'>,
): string {
  return priceStepLabel(
    R * sym.tickRefUnits,
    sym.priceDecimals,
    sym.name.includes('USDT') ? 'USDT' : '',
  );
}

function median(a: readonly number[]): number {
  if (a.length === 0) return 0;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

export { exactDecimal };

/** Nachkommastellen von minMove = tickRefUnits / 10^priceDecimals (z. B. 25 / 100 = 0.25 → 2). */
export function pricePrecision(tickRefUnits: number, priceDecimals: number): number {
  let d = priceDecimals;
  let t = tickRefUnits;
  while (d > 0 && t % 10 === 0) {
    t /= 10;
    d--;
  }
  return d;
}

/** Anzahl Items mit time in [a, b). */
export function countItemsIn(items: readonly BarItem[], a: number, b: number): number {
  return Math.max(0, indexAtOrBefore(items, b - 1) - indexAtOrBefore(items, a - 1));
}

/**
 * Vergleicht Bars einer Footprint-Kachel mit den Items aus /bars im Zeitraum [a, b): gleiche Zeiten und
 * gleiche Mengen je Bar (H-1). Liefert eine Beschreibung der ersten Abweichung oder ''.
 */
export function compareTileWithBars(
  items: readonly BarItem[],
  time: ArrayLike<number>,
  vol: ArrayLike<number>,
  nBars: number,
  a: number,
  b: number,
): string {
  let i = indexAtOrBefore(items, a - 1) + 1;
  let j = 0;
  while (j < nBars && time[j]! < a) j++;
  let n = 0;
  for (;;) {
    const ti = i < items.length && items[i]!.time < b ? items[i]!.time : Infinity;
    const tj = j < nBars && time[j]! < b ? time[j]! : Infinity;
    if (ti === Infinity && tj === Infinity) return '';
    if (ti !== tj)
      return `Bar ${Math.min(ti, tj)} nur in ${ti < tj ? '/bars' : 'Kachel'} (nach ${n} gleichen)`;
    if (items[i]!.v !== vol[j]) return `Bar ${ti}: Menge ${vol[j]} ≠ ${items[i]!.v} aus /bars`;
    i++;
    j++;
    n++;
  }
}

/** Kurzform eines Anfrageschlüssels für die Anzeige: "BTCUSDT|1m|20#29219" → "1m R20 #29219". */
export function tileLabel(key: string): string {
  const [series = '', k = ''] = key.split('#');
  const [, tf = '', R] = series.split('|');
  return R ? `${tf} R${R} #${k}` : `${tf} #${k}`;
}

/**
 * 6: URL-Parameter at → Sekunden im Datenbereich. Werte > 1e11 gelten als Millisekunden; plausible
 * Zeiten (2001…2286) werden in [dataFrom, dataTo) geklemmt, alles andere ignoriert.
 */
export function parseAt(
  raw: number | undefined,
  dataFromMs: number,
  dataToMs: number,
): number | undefined {
  if (raw === undefined || !Number.isFinite(raw) || raw <= 0) return undefined;
  const sec = raw > 1e11 ? Math.floor(raw / 1000) : Math.floor(raw);
  if (sec < 1e9 || sec >= 1e10) return undefined;
  const lo = Math.ceil(dataFromMs / 1000);
  const hi = Math.floor(dataToMs / 1000) - 1;
  if (hi < lo) return undefined;
  return Math.min(hi, Math.max(lo, sec));
}

/** `reason` einer 422-Kachelantwort (TILE-FORMAT.md) oder '' (kein JSON / ohne reason). */
export function tileRejectReason(body: string | undefined): string {
  try {
    const j = JSON.parse(body ?? '') as { reason?: unknown };
    return typeof j.reason === 'string' ? j.reason : '';
  } catch {
    return '';
  }
}

/** K1/§7.3: Hinweis, wenn mehr Bars sichtbar sind, als das Kerzen-Fenster fasst ('' sonst). */
export function candleHint(visibleBars: number): string {
  return visibleBars > CANDLE_WINDOW_BARS
    ? `Mehr als ${CANDLE_WINDOW_BARS} Bars sichtbar – größeren Zeitrahmen wählen`
    : '';
}

/**
 * Warum kein Footprint möglich ist (nicht zoombedingt), '' = möglich. Reihenfolge: Schalter „nur Kerzen",
 * keine Zeilengröße für den Zeitrahmen, nicht lineare Preisskala, sonst die Sperre (blocked, ggf. '').
 */
export function noFootprintReason(a: {
  footprintOff: boolean;
  rs: readonly number[];
  tf: string;
  scaleMode: PriceScaleMode;
  blocked: string;
}): string {
  if (a.footprintOff) return FOOTPRINT_OFF_NOTE;
  if (a.rs.length === 0) return `kein Footprint für ${a.tf} (keine Zeilengröße angeboten)`;
  if (a.scaleMode !== PriceScaleMode.Normal) return 'Preisskala nicht linear – nur Kerzen';
  return a.blocked;
}

/** High/Low Ratio nur mit eingeschaltetem Footprint (W-1: keine Werte aus noch gehaltenen Kacheln). */
export function ratioAllowed(footprintOff: boolean): boolean {
  return !footprintOff;
}

/** Zeitachse und Fadenkreuz in der Anzeigezone (Ortszeit oder UTC, time-format.ts). */
function timeScaleFormatters() {
  return {
    timeScale: {
      tickMarkFormatter: (t: Time, type: TickMarkType) =>
        typeof t === 'number' ? tickMarkLabel(t, type, displayZone()) : null,
    },
    localization: {
      timeFormatter: (t: Time) => (typeof t === 'number' ? fmtShown(t * 1000) : String(t)),
    },
  };
}
