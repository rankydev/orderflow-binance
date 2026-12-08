<!--
  Ein Chart-Panel (Etappe 2): Werkzeugleiste, Chart bzw. TPO, Overlays (Ladehinweis, „aktuell »",
  Big-Trades-Legende, Bereichskarte, schwebender Tooltip), Hover-Zeile und Fußzeile. Zustand in
  PanelState (ps), App-weites in AppState (app). Tastatur, Tooltip und Hover beziehen sich auf dieses
  Panel; die Chart-Tastatur wirkt nur im aktiven Panel (active).

  Layout als CSS-Grid: links die Werkzeugspalte der Zeichnungen (Etappe 3, Bereich `tools`, 32 px; unter
  ~700 px Panelbreite 0 px, dann ein Knopf „✎ ▾" im Chart). Die Kopfzeilen spannen über beide Spalten
  (ihre Breite und damit toolbar-fit ändern sich durch die Spalte nicht).
-->
<script lang="ts">
  import { onDestroy, onMount, untrack } from 'svelte';
  import { CHARTS_ATTRIBUTION, CHARTS_URL } from '../../app-info.ts';
  import { ChartController } from '../controller.ts';
  import { chartKeyAction } from '../chart-keys.ts';
  import type { ChartStyle, FootprintOptions } from '../footprint-options.ts';
  import { dataStand, fmtDataStand, placeTip, type DataStand } from '../ui-state.ts';
  import { ApiClient } from '../api.ts';
  import { fmtShown, zoneLabel, zoneOf, type ZoneSetting } from '../time-format.ts';
  import { TpoView } from '../tpo/view.ts';
  import type { TpoOptions } from '../tpo/model.ts';
  import type { ProfileParams } from '../profile/model.ts';
  import {
    btLegendDetails,
    countNoun,
    fmtUsdtCompact,
    loadStoredMin,
    MAX_MIN_USDT,
    resolveThreshold,
    storeMin,
  } from '../bigtrades/model.ts';
  import { LIQ_STAT_ROWS, type StatRow } from '../stats-grid.ts';
  import {
    fmtUsdtShort,
    LIQ_INCOMPLETE_NOTE,
    loadLiqMin,
    resolveLiqMin,
    storeLiqMin,
  } from '../liq/model.ts';
  import { DEPTH_NOTE, type DepthParams } from '../depth/model.ts';
  import { fmtShare, glowCss, LQZ_NOTE, type LqzParams } from '../liqzone/model.ts';
  import {
    fmtUsdtK,
    loadRflMin,
    loadRflV0,
    resolveRflMin,
    resolveRflV0,
    RFL_ASK_COLOR,
    RFL_BID_COLOR,
    RFL_LABEL,
    RFL_NOTE,
    storeRflMin,
    storeRflV0,
    type RflParams,
  } from '../refill/model.ts';
  import type { ColorMode, ColorScope } from '../types.ts';
  import {
    DV_LABEL,
    DV_NOTE,
    DV_MAX_TF_SEC,
    dvLegendText,
    type DvParams,
  } from '../cvddiv/model.ts';
  import { DV_DOWN_COLOR, DV_UP_COLOR } from '../cvddiv/layer.ts';
  import type { PanelState, Tool } from '../panel-state.svelte.ts';
  import type { AppState } from '../app-state.svelte.ts';
  import type { PanelActions, SplitUi } from './actions.ts';
  import type { SyncPoint, SyncShow } from '../coupling.ts';
  import { panelKeyFocus } from '../split.ts';
  import type { SubPaneToggles } from '../sub-panes.ts';
  import { columnX, dayOf, tpoPriceOfY, tpoTimeOfX, tpoYOfPrice } from '../drawings/tpo-host.ts';
  import { LIVE_HIDDEN_APPLY_MS, LIVE_INACTIVE_APPLY_MS } from '../controller.ts';
  import type { PanelServices } from '../services.ts';
  import PanelToolbar from './PanelToolbar.svelte';
  import {
    CHART_CONTROL,
    PopoverScope,
    SCOPE_ATTR,
    setPopoverScope,
  } from '../ui/popover-registry.svelte.ts';
  import Legend from './Legend.svelte';
  import { bindPointer, DrawInteraction } from '../drawings/interaction.ts';
  import DrawingTools, { type DrawActions } from '../drawings/DrawingTools.svelte';
  import DrawingProps from '../drawings/DrawingProps.svelte';
  import type { DrawingStore } from '../drawings/store.svelte.ts';
  import { drawKeyAction, type DrawKeyAction } from '../drawings/keys.ts';
  import {
    exportFileName,
    IMPORT_MAX_CHARS,
    type Drawing,
    type DrawStyle,
  } from '../drawings/model.ts';
  import { importSummaryText } from '../drawings/store.svelte.ts';
  import { placeBar, placeCard, type Box, type ScreenShape } from '../drawings/geometry.ts';
  import MeasureCard from '../drawings/MeasureCard.svelte';
  import {
    BarSums,
    measureLabel,
    measureText,
    measureValues,
    type MeasureText,
  } from '../drawings/measure.ts';
  import { paintTpoDrawings } from '../drawings/tpo-layer.ts';
  import type { DrawHost } from '../drawings/host.ts';
  import { approxKind } from '../drawings/layer.ts';
  import { isDrawTool, toolAfterPress, toolInTpo, TOOL_NAMES } from '../tools.ts';

  interface Props {
    ps: PanelState;
    app: AppState;
    /** Chart-Tastatur nur im aktiven Panel */
    active?: boolean;
    /** window.__of / window.__tpo (Entwicklung, ?debug) auf dieses Panel setzen */
    exposeDebug?: boolean;
    /** Zustand geändert: URL (und Titel) neu schreiben */
    onurl: () => void;
    /** Zeichnungen (eine Instanz für alle Panels; null = ohne Zeichnungen) */
    drawings?: DrawingStore | null;
    /** geteilte Dienste (Etappe 6: Live je Symbol, Abfrage-Begrenzer, /symbols); null = eigene */
    svc?: PanelServices | null;
    /** Etappe 6 (Split): Lage des Panels (0 links, 1 rechts) für Aktivierung per Klick/Fokus */
    slot?: number;
    /** Split-Bedienung für die Kopfzeile (null = ohne Split-Knopf) */
    split?: SplitUi | null;
    /** unsichtbar (schmales Fenster, Umschalter A/B): nicht bedienbar, Live stark gedrosselt */
    hidden?: boolean;
    /** Kopplung: Zeiger über Chart/TPO (null = weg) bzw. Nutzergeste am Zeitbereich (s) */
    onsync?: ((p: SyncPoint | null) => void) | null;
    onrange?: ((fromSec: number, toSec: number) => void) | null;
    /** Pos1/Ende bzw. „aktuell »" vom Nutzer (Kopplung des Zeitbereichs) */
    onnav?: ((kind: 'start' | 'live') => void) | null;
  }
  let {
    ps,
    app,
    active = true,
    exposeDebug = true,
    onurl,
    drawings = null,
    svc = null,
    slot = 0,
    split = null,
    hidden = false,
    onsync = null,
    onrange = null,
    onnav = null,
  }: Props = $props();

  // Menüs und Touch-Sperre dieses Panels (Etappe 6: je Panel statt modulweit)
  // svelte-ignore state_referenced_locally
  const pscope = new PopoverScope(ps.id);
  const unregScope = setPopoverScope(pscope);
  const chartClickBlocked = () => pscope.chartClickBlocked();

  const NO_DATA_MS = 15_000;
  /** Farbskala der geschätzten Liq-Zonen (Legende) */
  const GLOW = glowCss();
  /** unter dieser Panelbreite (px) zeigt die Legende die Liq-Zonen-Zeile gekürzt */
  const LQZ_SHORT_PX = 1100;
  let root: HTMLDivElement;
  let el: HTMLDivElement;
  let width = $state(1400);
  let ctl: ChartController | null = null;
  let tpoView: TpoView | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let removeListeners: (() => void) | null = null;
  let loadSince = 0;

  const tzNow = $derived(zoneLabel(ps.dataTo || Date.now(), zoneOf(app.tz)));

  // Zeichnungen (Etappe 3): Bedienung (Zustandsmaschine), Anzeige der Auswahl, Hinweise
  let ia: DrawInteraction | null = null;
  let drawSel = $state.raw<Drawing | null>(null);
  let drawCursor = $state('');
  let drawAwait = $state(false);
  let propsEl: HTMLDivElement | null = $state(null);
  let fileInput: HTMLInputElement | null = $state(null);
  /** Hinweis im Chart; undo = Symbol, dessen letzter Schritt per Knopf rückgängig gemacht wird */
  let drawNote = $state<{ text: string; undo: string | null } | null>(null);
  let drawNoteTimer: ReturnType<typeof setTimeout> | null = null;
  /** Unter ~700 px klappt die Werkzeugspalte zu einem Knopf zusammen */
  const toolsCompact = $derived(width < 700);
  const drawCount = $derived.by(() => {
    void drawings?.rev;
    return drawings && ps.sym ? drawings.list(ps.sym).length : 0;
  });
  const storeNote = $derived(
    !drawings
      ? ''
      : drawings.error
        ? drawings.error
        : drawings.backendKind === 'memory'
          ? 'Ohne Browser-Speicher: Zeichnungen gelten nur bis zum Neuladen (Export sichert sie).'
          : drawings.backendKind === 'localstorage'
            ? 'Gespeichert im localStorage (IndexedDB nicht verfügbar).'
            : '',
  );
  const debugGlobals = () => exposeDebug && (import.meta.env.DEV || app.debug);

  // Schwebender Tooltip am Zeiger (P1-1 b, P2-5): absolut im Chart, ändert das Layout nie
  // (pointer-events none, nur transform), höchstens einmal je Frame platziert.
  let tipEl: HTMLDivElement | null = $state(null);
  let tipPtr: { x: number; y: number } | null = $state(null);
  let tipDrag = $state(false);
  const tipShow = $derived(
    app.tipOn && !!ps.hover && !ps.hoverStale && tipPtr !== null && !tipDrag,
  );

  onMount(() => {
    const c = new ChartController(el, undefined, svc ?? undefined);
    ctl = c;
    // Start in der TPO-Ansicht: Chart ruht von Anfang an (keine Bars, keine Live-Verbindung)
    if (ps.view === 'tpo') c.suspend();
    // Entwicklung/Diagnose: Zugriff je Panel am Wurzelelement (Split: beide Panels), nicht global
    if (import.meta.env.DEV || app.debug)
      (root as unknown as { __panel: unknown }).__panel = {
        ps,
        get ctl() {
          return ctl;
        },
        get tpo() {
          return tpoView;
        },
        get ia() {
          return ia;
        },
      };
    if (debugGlobals()) (window as unknown as { __of: ChartController }).__of = c;
    c.setType(ps.fpo.type);
    // Höhen der Unterflächen gehören der Seite (A/B): vor dem ersten Layout setzen (kein Sprung)
    c.setPaneSide(slot === 0 ? '' : '.b');
    applyProfile();
    applyPanes();
    applyFootprint();
    c.onProfile = () => {
      readProfile();
      syncToolFromLayer();
      onurl();
    };
    c.profile.onChange = () => {
      ps.summary = c.profile.summary();
      syncToolFromLayer();
    };
    const onKey = (e: KeyboardEvent) => {
      if (!active) return;
      // Chart-Tastatur (P3-3): Pfeile verschieben, +/− zoomen, Pos1/Ende; nie beim Tippen in Feldern,
      // Auswahllisten oder offenen Menüs, nie mit Strg/Cmd/Alt (chart-keys.ts)
      const t = e.target as HTMLElement | null;
      const inChart = ps.view === 'chart' && ps.ready && !e.defaultPrevented;
      const keyIn = {
        key: e.key,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        altKey: e.altKey,
        shiftKey: e.shiftKey,
        targetTag: t?.tagName ?? '',
        editable: !!t?.isContentEditable,
        inMenu: !!t?.closest?.('[data-popover]'),
        // nur im aktiven Panel, mit Fokus im eigenen Chart oder ohne Fokus (body); nie in der
        // Eigenschaften-Leiste (split.ts panelKeyFocus)
        chartFocus: panelKeyFocus({
          active,
          target: t,
          isBody: !t || t === document.body,
          inOwnChart: !!t && el.contains(t),
        }),
      };
      const act = inChart ? chartKeyAction(keyIn) : null;
      // Zeichnungen: Buchstabe Werkzeug, Entf löschen, Strg/Cmd+Z (+Umschalt) – gleiche Fokusregel; auch
      // in der TPO-Ansicht (dort nur die TPO-Werkzeuge)
      const inView = ps.ready && !e.defaultPrevented;
      const dk =
        inView && !act && drawings
          ? drawKeyAction({
              ...keyIn,
              code: e.code,
              repeat: e.repeat,
              capsLock: e.getModifierState?.('CapsLock') ?? false,
            })
          : null;
      if (dk) {
        e.preventDefault();
        runDrawKey(dk);
      }
      if (act) {
        e.preventDefault();
        if (act.kind === 'pan') c.keyPan(act.dir, act.big);
        else if (act.kind === 'zoom') c.keyZoom(act.dir);
        else if (act.kind === 'start') {
          c.muteRangeSync();
          c.goStart();
          onnav?.('start');
        } else goLive();
      }
      // Esc (ein offenes Menü hat das erste Esc schon verbraucht: defaultPrevented): laufendes Zeichnen/
      // Ziehen abbrechen → Zeichenwerkzeug beenden (zurück auf Auswahl) → „Bereichsprofil" beenden →
      // Auswahl einer Zeichnung aufheben – je Druck ein Schritt
      if (e.key === 'Escape' && !e.defaultPrevented) escapeStep();
    };
    window.addEventListener('keydown', onKey);
    const onMove = (e: PointerEvent) => {
      tipPtr = { x: e.clientX, y: e.clientY };
      tipDrag = e.buttons !== 0; // beim Ziehen (Pannen, Trenner) kein Tooltip
    };
    const onLeave = () => {
      tipPtr = null;
      if (tipEl) tipEl.style.transform = 'translate(0px, 0px)';
      onsync?.(null); // Kopplung: Zeiger hat dieses Panel verlassen
    };
    el.addEventListener('pointermove', onMove, { passive: true });
    el.addEventListener('pointerleave', onLeave, { passive: true });
    removeListeners = () => {
      window.removeEventListener('keydown', onKey);
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerleave', onLeave);
      if (tipReq) cancelAnimationFrame(tipReq);
    };
    c.onHover = (t) => ps.setHover(t);
    // Kopplung (Split): echte Zeigerbewegungen im Chart an das andere Panel
    c.onPointerSync = (tSec, pUnits) => {
      if (ps.view !== 'chart' || !ps.ready) return;
      onsync?.({ sym: ps.sym, view: 'chart', tMs: tSec === null ? null : tSec * 1000, pUnits });
    };
    c.onUserRange = (a, b) => {
      if (ps.view === 'chart' && ps.ready) onrange?.(a, b);
    };
    c.clickBlocked = chartClickBlocked;
    if (drawings) setupDrawings(c, drawings);
    c.onSymbols = () => {
      refreshLists();
      // Big Trades für das Symbol neu verfügbar oder entfallen: Schwelle neu bestimmen; nie unter der
      // (evtl. geänderten) Untergrenze
      if ((ps.btFloor === null) !== (ps.btMin === null)) resolveBt(ps.sym, false);
      else if (ps.btFloor !== null && ps.btMin !== null && ps.btMin < ps.btFloor)
        setBtMin(ps.btFloor);
    };
    c.bigTrades.onChange = () => {
      ps.bro = c.bigTrades.readout();
    };
    c.liq.onChange = () => {
      ps.lro = c.liq.readout();
    };
    c.liqZones.onChange = () => {
      ps.lzro = c.liqZones.readout();
    };
    c.refill.onChange = () => {
      ps.rfro = c.refill.readout();
    };
    c.cvdDiv.onChange = () => {
      ps.dvro = c.cvdDiv.readout();
    };
    // Start; ist die API (noch) nicht erreichbar, sichtbar melden und alle 10 s erneut versuchen
    const start = (): void => {
      if (ctl !== c) return;
      // Ebenen Liquidationen/Tiefe VOR dem ersten Verbinden setzen: die Live-Verbindung öffnet dann
      // gleich mit den richtigen Kanälen (sonst einmal ohne ch und nach 300 ms neu)
      resolveLq(ps.sym, true);
      applyDp();
      applyLqz();
      c.init(
        ps.sym,
        ps.tf,
        ps.rMode === 'auto' ? 'auto' : Number(ps.rMode),
        ps.init.at ?? undefined, // Prüfung/Klemmung in parseAt
      )
        .then(() => {
          if (ctl !== c) return; // Panel inzwischen zerstört
          ps.error = '';
          ps.sym = c.readout().sym;
          ps.tf = c.readout().tf;
          refreshLists();
          // URL-Schwelle gilt für das Symbol der URL; sonst die gespeicherte des Symbols
          resolveBt(ps.sym, !ps.init.symParam || ps.init.symParam === ps.sym);
          resolveLq(ps.sym, !ps.init.symParam || ps.init.symParam === ps.sym);
          resolveRf(ps.sym, !ps.init.symParam || ps.init.symParam === ps.sym);
          applyDv();
          applyDp();
          ps.ready = true;
          if (ps.view === 'tpo') showTpo();
          // Bereich aus der URL erst mit bekanntem Datenbereich setzen
          if (ps.prof.range && !c.profile.range) {
            if (!c.profile.setRange(ps.prof.range, ps.prof.rangeNote)) readProfile();
          }
          onurl();
        })
        .catch((e: unknown) => {
          if (ctl !== c) return;
          ps.error = `${e instanceof Error ? e.message : String(e)} – neuer Versuch in 10 s`;
          retryTimer = setTimeout(start, 10_000);
        });
    };
    start();
    // Anzeige höchstens 4×/s aktualisieren (keine Kopplung an Frames)
    timer = setInterval(() => {
      const ro = c.readout();
      ps.ro = ro;
      ps.live = c.liveInfo();
      if (tpoView) ps.tro = tpoView.readout();
      readAvoidBoxes();
      ps.pro = c.profile.readout();
      ps.bro = c.bigTrades.readout();
      ps.lro = c.liq.readout();
      ps.dro = c.depth.readout();
      if (ps.rf.on) ps.rfro = c.refill.readout();
      if (ps.dv.on) ps.dvro = c.cvdDiv.readout();
      if (ps.lqz.on) {
        ps.lzro = c.liqZones.readout();
        // Labels der Zonen unterhalb der Legenden-Box halten (sie liegt über dem Chart)
        // (el ist die Chart-Fläche; Legende und „aktuell »" liegen darin)
        const top = el.getBoundingClientRect().top;
        const lg = el.querySelector<HTMLElement>('[data-testid="lq-legend"]');
        const gl = el.querySelector<HTMLElement>('[data-testid="go-live"]');
        c.liqZones.setInsets(
          lg ? Math.max(0, Math.round(lg.getBoundingClientRect().bottom - top)) : 0,
          gl
            ? Math.max(
                0,
                Math.round(el.getBoundingClientRect().bottom - gl.getBoundingClientRect().top),
              )
            : 0,
        );
      }
      ps.atLiveEdge = c.liveEdgeVisible();
      // „aktuell »" an der Unterkante der Hauptpane (über Unterflächen wie Volumen/Stats lägen sonst Daten)
      const mainH = c.chart.paneSize(0).height;
      if (mainH > 0)
        goLiveBottom = Math.max(GO_LIVE_GAP_PX, el.clientHeight - mainH + GO_LIVE_GAP_PX);
      ps.stand = dataStand({
        dataToMs: c.dataTo(),
        nowMs: Date.now(),
        lastTradeMs: ps.view === 'chart' ? (ps.live?.lastTradeMs ?? null) : null,
        evidenceEndMs: c.dataEvidenceMs(),
      });
      const waiting = ps.view === 'chart' && !ro.blocked && !ro.error && ro.windowBars === 0;
      if (!waiting) loadSince = 0;
      else if (loadSince === 0) loadSince = Date.now();
      ps.noData = waiting && Date.now() - loadSince > NO_DATA_MS;
      // Auswahl, URL und Controller konsistent halten: angezeigt wird das wirksame R
      const eff = ro.rAuto ? 'auto' : String(ro.R);
      if (ps.ready && eff !== ps.rMode && (ro.rAuto || ps.rOptions.includes(ro.R))) {
        ps.rMode = eff;
        onurl();
      }
    }, 250);
  });

  onDestroy(() => {
    unregScope();
    // Diagnose-Globale nicht auf ein zerstörtes Panel zeigen lassen (hielten es sonst im Speicher)
    const w = window as unknown as Record<string, unknown>;
    if (ctl && w.__of === ctl) delete w.__of;
    if (tpoView && w.__tpo === tpoView) delete w.__tpo;
    if (ctl && (w.__draw as { layer?: unknown } | undefined)?.layer === ctl.drawings)
      delete w.__draw;
    removeDrawings?.();
    if (drawNoteTimer) clearTimeout(drawNoteTimer);
    tpoView?.destroy();
    if (timer) clearInterval(timer);
    if (retryTimer) clearTimeout(retryTimer);
    removeListeners?.();
    ctl?.destroy();
    ctl = null;
  });

  // Zonenwechsel (App-weit): Achsen, Bereichskarte und TPO neu beschriften
  let lastTz: ZoneSetting | null = null;
  $effect(() => {
    const z = app.tz;
    const first = lastTz === null;
    if (z === lastTz) return;
    lastTz = z;
    if (first) return;
    ctl?.applyTimeZone();
    if (ctl) ps.summary = ctl.profile.summary();
    tpoView?.schedule();
    ps.hover = '';
  });

  /** Symbol-/Zeitrahmen-/R-Listen und Datenstand aus dem Controller (nach Start und Aktualisierung). */
  function refreshLists(): void {
    if (!ctl) return;
    ps.symbols = ctl.symbols.map((s) => s.name);
    ps.symInfo = ctl.symbols.find((s) => s.name === ps.sym) ?? null;
    ps.timeframes = ctl.timeframes();
    ps.rOptions = ctl.availableR(ps.tf);
    ps.dataTo = ctl.dataTo();
    ps.profLadder = ctl.profile.ladder();
    ps.btMaxMin = ctl.bigTradesMaxMin ?? MAX_MIN_USDT;
  }

  // ---------------------------------------------------------------- Werkzeug (Bereichsprofil, Zeichnen, Messen)

  // Eine Quelle der Wahrheit: ps.tool. Die Bereichsauswahl der Profilschicht (profile.selecting) wird
  // daraus abgeleitet – bei jeder Änderung von ps.tool, gleich wer sie schreibt.
  function applyTool(): void {
    if (!ctl) return;
    ia?.toolChanged();
    if (ps.tool === 'range') {
      if (!ctl.profile.selecting) ctl.profile.startSelect();
    } else if (ctl.profile.selecting) ctl.profile.cancelSelect();
    ps.pro = ctl.profile.readout();
  }
  $effect(() => {
    void ps.tool;
    untrack(applyTool);
  });
  /** Werkzeug setzen und sofort anwenden (der Effekt oben hält es danach in Deckung). */
  function setTool(t: Tool): void {
    ps.setTool(t);
    applyTool();
  }
  /**
   * Die Profilschicht meldet das Ende der Auswahl (zweiter Klick, Zeitrahmenwechsel): das Werkzeug ist
   * damit erledigt – ps.tool zurücksetzen (Ereignis, keine zweite Quelle).
   */
  function syncToolFromLayer(): void {
    if (ps.tool === 'range' && ctl && !ctl.profile.selecting) ps.tool = 'none';
  }

  /** Esc: ein Schritt je Druck (siehe onKey); eine flüchtige Messung verschwindet vor dem Werkzeug. */
  function escapeStep(): void {
    if (ia?.busy) ia.cancel();
    else if (ia?.clearMeasure()) return;
    else if (isDrawTool(ps.tool)) setTool('select');
    else if (ps.tool === 'range') setTool('none');
    else ia?.escape();
  }

  // ---------------------------------------------------------------- Zeichnungen

  let removeDrawings: (() => void) | null = null;

  /** Zeichenbedienung: hat sie den laufenden Druck übernommen (auch für die TPO-Ansicht) */
  let drawClaimed: () => boolean = () => false;
  /** Abstand des Knopfs „aktuell »" zum unteren Rand der Chart-Fläche (CSS-px) */
  const GO_LIVE_GAP_PX = 6;
  let goLiveBottom = $state(34);

  /** Host der gerade sichtbaren Ansicht: Chart bzw. TPO (Etappe 5) */
  function viewHost(c: ChartController): DrawHost | null {
    if (ps.view === 'tpo') return tpoView?.drawHost() ?? null;
    return c.drawSource.frame();
  }

  /** Bedienung, Schicht und Store verbinden (einmal je Controller). */
  function setupDrawings(c: ChartController, store: DrawingStore): void {
    const x = new DrawInteraction({
      source: { frame: () => viewHost(c) },
      sym: () => (ps.ready ? ps.sym : null),
      list: (s) => store.list(s),
      add: (d) => store.add(d),
      replace: (s, next, label) => store.replace(s, next, label),
      remove: (s, ids) => {
        store.remove(s, ids);
      },
      tool: () => ps.tool,
      finished: () => {
        ps.drawingFinished();
      },
      magnet: () => app.drawMagnet,
      visible: () => app.drawVisible,
      style: (k) => app.drawStyle(k),
      now: () => Date.now(),
      changed: () => {
        c.drawings.redraw();
        tpoView?.schedule();
        syncDraw();
      },
      lockChart: (on) => {
        if (ps.view === 'chart') c.lockInteraction(on);
        else if (!on) c.lockInteraction(false);
      },
    });
    ia = x;
    c.drawView = () => ({ ...x.view(), label: pinnedLabel });
    c.drawings.onDrawn = (sel, W, H, m) => {
      // in der TPO-Ansicht legt die TPO-Ansicht Leiste und Karte (der verdeckte Chart zeichnet leer)
      if (ps.view !== 'chart') return;
      placeProps(sel, W, H);
      placeMeasure(m, W, H);
    };
    const bind = bindPointer(el, x, {
      pane: () => {
        if (ps.view === 'tpo') return tpoView?.drawPane() ?? { w: 0, h: 0 };
        const z = c.chart.paneSize(0);
        return { w: z.width, h: z.height };
      },
      blocked: chartClickBlocked,
      // nur Drücke auf die Zeichenfläche der Bibliothek bzw. das TPO-Canvas; Überlagerungen (Menüs,
      // Hinweise, Legenden, Eigenschaften-Leiste, Messkarte) und Bedienelemente nie
      isControl: (t) => {
        const e = t as Element | null;
        if (e?.closest?.(CHART_CONTROL)) return true;
        if (ps.view === 'tpo') return !e?.classList?.contains('tpo-canvas');
        return !e?.closest?.('.tv-lightweight-charts');
      },
    });
    c.drawClaimed = bind.claimed;
    drawClaimed = bind.claimed;
    const off = store.onChange((s) => {
      if (s !== ps.sym) return;
      // ausgewählte Zeichnung anderswo gelöscht (Undo, anderer Tab): Auswahl aufheben
      if (x.selected && !store.get(s, x.selected)) x.select(null);
      c.drawings.redraw();
      tpoView?.schedule();
      syncDraw();
    });
    if (debugGlobals())
      (window as unknown as { __draw: unknown }).__draw = { store, ia: x, layer: c.drawings };
    removeDrawings = () => {
      x.cancel();
      bind.dispose();
      off();
    };
  }

  function syncDraw(): void {
    if (!ia) return;
    drawSel = ia.selection();
    drawCursor = ia.cursor;
    drawAwait = ia.awaiting;
  }

  let propsSize: { key: string; w: number; h: number } | null = null;
  const propsKey = $derived(drawSel ? `${drawSel.id}|${drawSel.kind}|${drawSel.updated}` : '');
  /** Eigenschaften-Leiste je Frame an die ausgewählte Zeichnung legen (transform, kein Layout). */
  function placeProps(sel: ScreenShape | null, W: number, H: number): void {
    const p = propsEl;
    if (!p) return;
    if (!sel || ia?.busy) {
      p.style.visibility = 'hidden';
      return;
    }
    let x0 = Infinity;
    let x1 = -Infinity;
    let y0 = Infinity;
    let y1 = -Infinity;
    for (const q of sel.pts) {
      x0 = Math.min(x0, q.x);
      x1 = Math.max(x1, q.x);
      y0 = Math.min(y0, q.y);
      y1 = Math.max(y1, q.y);
    }
    // Größe nur bei neuer Auswahl/Änderung messen (nicht je Frame: erzwänge ein Layout)
    if (!propsSize || propsSize.key !== propsKey) {
      propsSize = { key: propsKey, w: p.offsetWidth, h: p.offsetHeight };
    }
    // neben die Zeichnung, nicht darüber (oberhalb, unterhalb, rechts, links; immer im Chart)
    const { x, y } = placeBar({ x0, y0, x1, y1 }, sel.kind, propsSize.w, propsSize.h, W, H);
    p.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
    p.style.visibility = 'visible';
    propsBox = { x0: x, y0: y, x1: x + propsSize.w, y1: y + propsSize.h };
  }

  // ---------------------------------------------------------------- Messen (Etappe 4)

  /** Karte der Messung: Texte (nur bei geänderten Werten neu), angeheftet?, Bereichsprofil möglich? */
  let measureT = $state.raw<MeasureText | null>(null);
  let measurePinned = $state(false);
  /** Messung entsteht gerade (Entwurf): Karte ohne Zeigerereignisse */
  let measureDraft = $state(false);
  let measureProfile = $state<[number, number] | null>(null);
  /** letzte Übergabe ans Bereichsprofil: Spanne der Messung → tatsächlich gesetzter (ggf. gekürzter) Bereich */
  let handoff = $state<{ span: string; range: [number, number] } | null>(null);
  const profileActive = $derived.by(() => {
    const m = measureProfile;
    const r = ps.prof.range;
    if (!m || !r) return false;
    if (r[0] === m[0] && r[1] === m[1]) return true;
    const h = handoff;
    return !!h && h.span === `${m[0]},${m[1]}` && h.range[0] === r[0] && h.range[1] === r[1];
  });
  let measureEl: HTMLDivElement | null = $state(null);
  let measureKey = '';
  let cardH = 0;
  let cardW = 0;
  /** Lage der Eigenschaften-Leiste im letzten Frame (die Messkarte weicht ihr aus) */
  let propsBox: Box | null = null;
  /** andere Überlagerungen im Chart (Bereichskarte, Legende, …), höchstens 4×/s neu gelesen */
  let avoidBoxes: Box[] = [];
  const sums = new BarSums();
  // reiner Zwischenspeicher (nicht reaktiv; gelesen im Zeichenzyklus)
  // eslint-disable-next-line svelte/prefer-svelte-reactivity
  const labelCache = new Map<string, { key: string; text: string }>();
  const TIMELESS = 'Zeitwerte nur im Chart (TPO-Spalten haben keine lineare Zeitachse)';

  /** Schlüssel aller Eingaben einer Messung in dieser Ansicht (Werte nur bei Änderung neu) */
  function measureInputKey(d: Drawing): string {
    const data = ps.view === 'chart' ? ctl?.measureData() : null;
    const pts = d.pts.map((q) => `${q.t},${q.p}`).join(';');
    const span = d.span ? `${d.span.from},${d.span.to},${d.span.tf}` : '-';
    const dk = data
      ? `${data.tfSec}|${data.rev}|${data.cover.join(',')}|${data.data.join(',')}`
      : '-';
    const si = ps.symInfo;
    const sk = si ? `${si.name},${si.priceDecimals},${si.qtyDecimals}` : '-';
    // flüchtig oder angeheftet (gleiche id und Punkte nach „anheften")
    const pin = drawings?.get(d.sym, d.id) ? 'P' : 'T';
    return `${d.id}|${d.mode}|${pts}|${span}|${ps.view}|${dk}|${app.tz}|${ps.sym}|${sk}|${pin}`;
  }

  function measureTextOf(d: Drawing): MeasureText | null {
    const info = ps.symInfo;
    const a = d.pts[0];
    const b = d.pts[1];
    if (!info || a?.t === undefined || a.p === undefined || b?.t === undefined || b.p === undefined)
      return null;
    const data = ps.view === 'chart' ? (ctl?.measureData() ?? null) : null;
    const r = measureValues(
      { t: a.t, p: a.p },
      { t: b.t, p: b.p },
      d.mode ?? 'both',
      data,
      sums,
      d.span,
    );
    return measureText(r, info, TIMELESS);
  }

  /** Etikett einer angehefteten Messung im Chart/TPO (je Ansicht neu, zwischengespeichert). */
  function pinnedLabel(d: Drawing): string {
    if (d.id === ia?.selected) return ''; // ausgewählt: die Karte zeigt die Werte
    const key = measureInputKey(d);
    const c = labelCache.get(d.id);
    if (c && c.key === key) return c.text;
    const t = measureTextOf(d);
    if (!t) return ''; // noch ohne Symbolangaben: nicht zwischenspeichern
    const text = measureLabel(t);
    if (labelCache.size > 500) labelCache.clear();
    labelCache.set(d.id, { key, text });
    return text;
  }

  /** Messkarte je Frame an die Messung legen (transform, kein Layout); Werte nur bei Änderung neu. */
  function placeMeasure(m: { s: ScreenShape; d: Drawing } | null, W: number, H: number): void {
    if (!m) {
      if (measureT) {
        measureT = null;
        measureKey = '';
      }
      return;
    }
    const key = measureInputKey(m.d);
    const draft = !!ia?.drawing;
    if (draft !== measureDraft) measureDraft = draft;
    if (key !== measureKey) {
      measureT = measureTextOf(m.d);
      // ohne Ergebnis (Symbolangaben fehlen noch) beim nächsten Frame erneut versuchen
      measureKey = measureT ? key : '';
      measurePinned = !!drawings?.get(m.d.sym, m.d.id);
      // „als Bereichsprofil anzeigen" nimmt genau die feste Spanne der Messung
      measureProfile =
        ps.view === 'chart' && m.d.mode !== 'price' && m.d.span
          ? [m.d.span.from, m.d.span.to]
          : null;
    }
    const c = measureEl;
    if (!c) return;
    let x0 = Infinity;
    let x1 = -Infinity;
    let y0 = Infinity;
    let y1 = -Infinity;
    for (const q of m.s.pts) {
      x0 = Math.min(x0, q.x);
      x1 = Math.max(x1, q.x);
      y0 = Math.min(y0, q.y);
      y1 = Math.max(y1, q.y);
    }
    const avoid = propsBox && drawSel ? [...avoidBoxes, propsBox] : avoidBoxes;
    const w = cardW || (width < 520 ? 214 : 292);
    const { x, y } = placeCard({ x0, y0, x1, y1 }, w, cardH || 120, W, H, avoid);
    c.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
    c.style.visibility = 'visible';
  }
  // Höhe der Karte ohne Messen je Frame (ResizeObserver statt offsetHeight im Zeichenzyklus)
  $effect(() => {
    const c = measureEl;
    if (!c) return;
    const ro = new ResizeObserver(() => {
      cardH = c.offsetHeight;
      cardW = c.offsetWidth;
      ctl?.drawings.redraw();
      tpoView?.schedule();
    });
    ro.observe(c);
    return () => ro.disconnect();
  });

  /** Rahmen der anderen Überlagerungen im Chart (relativ zum Chart), die die Messkarte meidet */
  function readAvoidBoxes(): void {
    if (!el || !measureT) return;
    const r = el.getBoundingClientRect();
    const out: Box[] = [];
    for (const sel of [
      '[data-testid="range-summary"]',
      '[data-testid="bt-legend"]',
      '[data-testid="draw-compact"]',
      '[data-testid="live-warn"]',
      '[data-testid="go-live"]',
      '[data-testid="draw-note"]',
    ]) {
      const e = el.querySelector<HTMLElement>(sel);
      if (!e) continue;
      const b = e.getBoundingClientRect();
      if (b.width === 0) continue;
      out.push({
        x0: b.left - r.left,
        y0: b.top - r.top,
        x1: b.right - r.left,
        y1: b.bottom - r.top,
      });
    }
    avoidBoxes = out;
  }

  const measureActs = {
    pin(): void {
      if (ia?.pin()) note('Messung angeheftet', true);
    },
    profile(): void {
      const span = measureProfile;
      if (!ctl || !span) return;
      if (ctl.profile.setRange(span)) {
        ps.summaryHidden = false;
        // gesetzter Bereich kann gekürzt sein (Datenende, Höchstdauer): merken, welcher Spanne er gehört
        const r = ctl.profile.range;
        handoff = r ? { span: `${span[0]},${span[1]}`, range: [r[0], r[1]] } : null;
      }
      readProfile();
      onurl();
    },
    close(): void {
      if (!ia) return;
      if (ia.measure) ia.clearMeasure();
      else ia.select(null);
    },
  };

  // Symbol oder Ansicht gewechselt: Zeichnungen des Symbols laden, Bedienung zurücksetzen
  $effect(() => {
    const s = ps.sym;
    void ps.view;
    const on = ps.ready;
    untrack(() => {
      if (s && on && drawings) void drawings.ensure(s);
      ia?.reset();
      // ein Hinweis mit „Rückgängig" gehört zum vorigen Symbol
      if (drawNote?.undo && drawNote.undo !== s) drawNote = null;
    });
  });
  // Sichtbarkeit: ausgeblendet hebt die Auswahl auf
  $effect(() => {
    const v = app.drawVisible;
    untrack(() => {
      if (!v) ia?.reset();
      ctl?.drawings.redraw();
    });
  });

  function note(text: string, undo = false): void {
    drawNote = { text, undo: undo ? ps.sym : null };
    if (drawNoteTimer) clearTimeout(drawNoteTimer);
    drawNoteTimer = setTimeout(() => (drawNote = null), undo ? 8000 : 4000);
  }

  function undoDraw(sym = ps.sym): void {
    if (!drawings || !sym) return;
    ia?.cancel();
    const lbl = drawings.history(sym).undoLabel;
    if (drawings.undo(sym) && sym === ps.sym) note(`Rückgängig: ${lbl}`);
  }
  function redoDraw(): void {
    if (!drawings || !ps.sym) return;
    ia?.cancel();
    const lbl = drawings.history(ps.sym).redoLabel;
    if (drawings.redo(ps.sym)) note(`Wiederholt: ${lbl}`);
  }

  function runDrawKey(k: DrawKeyAction): void {
    if (k.kind === 'undo') undoDraw();
    else if (k.kind === 'redo') redoDraw();
    else if (k.kind === 'delete') {
      if (ia?.deleteSelected()) note('Zeichnung gelöscht', true);
    } else if (k.kind === 'tool') {
      if (ps.view === 'tpo' && !toolInTpo(k.tool)) {
        note(`${TOOL_NAMES[k.tool]}: in der TPO-Ansicht nicht verfügbar (nur H, R, D)`);
        return;
      }
      setTool(ps.tool === k.tool ? 'select' : k.tool);
    } else {
      app.toggleDrawMagnet();
      note(`Magnet ${app.drawMagnet ? 'an' : 'aus'}`);
    }
  }

  function setDrawStyle(d0: Drawing, patch: Partial<DrawStyle>): void {
    // aktueller Stand (die Leiste kann einen älteren halten, z. B. nach Undo oder aus einem anderen Tab)
    const d = drawings?.get(d0.sym, d0.id);
    if (!drawings || !d) return;
    const st: DrawStyle = { ...d.style, ...patch };
    if (patch.label !== undefined && !patch.label) delete st.label;
    drawings.patch(d.sym, d.id, { style: st }, 'Stil');
    app.rememberDrawStyle(d.kind, st);
  }

  const da: DrawActions = {
    setTool(t) {
      setTool(ps.tool === t && isDrawTool(t) ? 'select' : t);
    },
    press(t, detail) {
      const r = toolAfterPress(ps.tool, t, detail);
      if (r.keep) ps.keepTool = true;
      setTool(r.tool);
    },
    toggleKeep() {
      ps.keepTool = !ps.keepTool;
    },
    toggleMagnet() {
      app.toggleDrawMagnet();
    },
    toggleVisible() {
      app.toggleDrawVisible();
    },
    async exportFile() {
      if (!drawings) return;
      const { text, count } = await drawings.exportAll();
      const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = exportFileName();
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      note(`${count} ${count === 1 ? 'Zeichnung' : 'Zeichnungen'} exportiert (${a.download})`);
    },
    importFile() {
      fileInput?.click();
    },
    clearAll() {
      if (!drawings || !ps.sym) return;
      ia?.reset();
      const n = drawings.clearSymbol(ps.sym);
      note(`${n} ${n === 1 ? 'Zeichnung' : 'Zeichnungen'} von ${ps.sym} gelöscht`, true);
    },
  };

  async function onImportFile(e: Event): Promise<void> {
    const input = e.currentTarget as HTMLInputElement;
    const f = input.files?.[0];
    input.value = '';
    if (!f || !drawings) return;
    // reiner Text: nur gelesen und als JSON geprüft (nichts wird ausgeführt)
    // gleiche Grenze wie die Prüfung des Texts (UTF-8: Bytes ≥ Zeichen)
    if (f.size > IMPORT_MAX_CHARS) {
      note('Import abgelehnt: Datei zu groß');
      return;
    }
    const r = await drawings.importText(await f.text(), new Set(ps.symbols));
    if ('error' in r) note(`Import abgelehnt: ${r.error}`);
    else note(importSummaryText(r), r.symbols.includes(ps.sym));
  }

  // ---------------------------------------------------------------- Profil

  /** UI-Zustand → Profilschicht. */
  function applyProfile(): void {
    if (!ctl) return;
    const p = ctl.profile;
    const prof = ps.prof;
    p.mode = prof.mode;
    p.view = prof.view;
    p.va = prof.va;
    p.offsetH = prof.offsetH;
    p.manualR = prof.R;
    p.extend = prof.extend;
    p.showVa = prof.showVa;
    p.scaleMode = prof.scale;
    if (!prof.range && p.range) p.clearRange();
    p.changed();
    ps.pro = p.readout();
    ps.summary = p.summary();
  }
  /** Profilschicht → UI-Zustand (nach Bereichsauswahl im Chart). */
  function readProfile(): void {
    if (!ctl) return;
    const p = ctl.profile;
    // neuer Bereich gewählt: Karte wieder zeigen (an die Aktion gekoppelt, nicht an den Text)
    if (p.range && (p.range[0] !== ps.prof.range?.[0] || p.range[1] !== ps.prof.range?.[1]))
      ps.summaryHidden = false;
    ps.patchProf({ mode: p.mode, range: p.range });
    ps.pro = p.readout();
    ps.summary = p.summary();
  }
  function setProf(patch: Partial<ProfileParams>): void {
    // vom Nutzer gewählte Sitzungen je Gerät merken (Hauptklick „Profil" nutzt sie)
    if (patch.mode && patch.mode !== 'off') ps.chooseProfileMode(patch.mode);
    ps.patchProf(patch);
    applyProfile();
    applyFootprint(); // VA % und Tagesgrenze gelten auch für Bar-VA und Stats-CVD
    if (tpoView) showTpo(); // Tagesgrenze und VA % gelten auch für TPO
    onurl();
  }
  function clearRange(): void {
    ctl?.profile.clearRange();
    readProfile();
    onurl();
  }
  function dismissProfileError(): void {
    ctl?.profile.dismissError();
    if (ctl) ps.pro = ctl.profile.readout();
  }

  // ---------------------------------------------------------------- TPO

  /** TPO-Ansicht anlegen (beim ersten Umschalten) und mit den Einstellungen versorgen. */
  function showTpo(): void {
    if (!ctl || !ps.ready) return;
    if (!tpoView) {
      const c = ctl;
      tpoView = new TpoView(el, {
        api: new ApiClient(),
        fetchFn: c.queueFetch((p) => p === 0),
        sym: () => c.symbols.find((s) => s.name === ps.sym) ?? null,
        offsetH: () => ps.prof.offsetH,
      });
      tpoView.onHover = (t) => {
        ps.setHover(t);
        emitTpoSync();
      };
      tpoView.onChange = () => {
        if (tpoView) ps.tro = tpoView.readout();
      };
      // Zeichnungen in der TPO-Ansicht (Etappe 5): gleiche Bedienung und Daten, eigener Host
      const tv = tpoView;
      tv.drawClaimed = () => drawClaimed();
      tv.overlay = (ctx, dpr) => {
        const g = tv.drawGeom();
        if (g && syncShow) paintTpoSync(ctx, dpr, g, syncShow);
        const host = g ? tv.drawHost() : null;
        if (!ia || !g || !host) {
          placeProps(null, 0, 0);
          placeMeasure(null, 0, 0);
          return;
        }
        const v = { ...ia.view(), label: pinnedLabel };
        const r = paintTpoDrawings(ctx, dpr, host, v, g, tv.axisW);
        placeProps(r.sel, g.pw, g.headerH + g.ph);
        placeMeasure(r.measure, g.pw, g.headerH + g.ph);
      };
      if (debugGlobals()) (window as unknown as { __tpo: TpoView }).__tpo = tpoView;
      if (ps.init.at !== null) tpoView.centerOn(ps.init.at * 1000);
    }
    tpoView.setOptions({ ...$state.snapshot(ps.tpo), vaPct: ps.prof.va } as TpoOptions);
    ctl.suspend(); // H-2: der verdeckte Chart lädt nichts, solange TPO sichtbar ist
  }

  // ---------------------------------------------------------------- Kopplung (Etappe 6, Split)

  /** Was das andere Panel gerade zeigt (Fadenkreuz/Preis), für die TPO-Ansicht */
  let syncShow: SyncShow | null = null;

  /** Zeiger über dem TPO-Canvas → Tag (Näherung) und Preis an das andere Panel */
  function emitTpoSync(): void {
    if (!onsync || !tpoView) return;
    const p = tpoView.pointer;
    const g = tpoView.drawGeom();
    if (!p || !g || p.x > g.pw || p.y < g.headerH || p.y > g.headerH + g.ph) {
      onsync(null);
      return;
    }
    onsync({
      sym: ps.sym,
      view: 'tpo',
      tMs: tpoTimeOfX(g, p.x),
      pUnits: Math.round(tpoPriceOfY(g, p.y)),
    });
  }

  /** Markierung der Kopplung im TPO: Spalte des Tages, gestrichelte Preislinie (CSS-px). */
  function paintTpoSync(
    ctx: CanvasRenderingContext2D,
    dpr: number,
    g: NonNullable<ReturnType<TpoView['drawGeom']>>,
    s: SyncShow,
  ): void {
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.beginPath();
    ctx.rect(0, 0, g.pw, g.headerH + g.ph);
    ctx.clip();
    if (s.tMs !== null) {
      const x0 = columnX(g, dayOf(s.tMs, g.offsetH));
      ctx.fillStyle = 'rgba(121, 184, 255, 0.08)';
      ctx.fillRect(x0, g.headerH, g.colW, g.ph);
      ctx.strokeStyle = 'rgba(121, 184, 255, 0.55)';
      ctx.lineWidth = 1;
      ctx.strokeRect(
        Math.round(x0) + 0.5,
        g.headerH + 0.5,
        Math.max(1, Math.round(g.colW) - 1),
        g.ph - 1,
      );
    }
    if (s.pUnits !== null) {
      const y = Math.round(tpoYOfPrice(g, s.pUnits)) + 0.5;
      ctx.strokeStyle = 'rgba(201, 209, 217, 0.7)';
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(g.pw, y);
      ctx.stroke();
    }
    ctx.restore();
  }

  /** Fadenkreuz/Preis des anderen Panels zeigen (null = nichts). */
  export function showSync(s: SyncShow | null): void {
    syncShow = s;
    if (ps.view === 'chart') ctl?.showSync(s);
    else tpoView?.schedule();
  }

  /** Zeitbereich des anderen Panels übernehmen (nur Chart, gleicher Zeitrahmen; prüft die App). */
  export function syncRange(fromSec: number, toSec: number): void {
    if (ps.view === 'chart' && ps.ready) ctl?.syncRange(fromSec, toSec);
  }

  // Höhen der Unterflächen (Stats, Volumen …) gehören der Seite (A/B), nicht dem Panel: nach dem
  // Tauschen gelten die gemerkten Höhen der neuen Seite
  $effect(() => {
    const side = slot === 0 ? '' : '.b';
    ctl?.setPaneSide(side);
  });

  // Live-Einarbeitung drosseln: nicht aktives Panel seltener, unsichtbares (schmales Fenster) selten
  $effect(() => {
    const ms = hidden ? LIVE_HIDDEN_APPLY_MS : split?.on && !active ? LIVE_INACTIVE_APPLY_MS : 0;
    ctl?.setLiveThrottle(ms);
  });

  // ---------------------------------------------------------------- Footprint

  function applyFootprint(): void {
    if (!ctl) return;
    ctl.setFootprintOptions($state.snapshot(ps.fpo) as FootprintOptions, ps.prof.va);
    // Tagesgrenze (Sitzungsbeginn) gilt für Stats-CVD und CVD-Linie
    ctl.refreshDerived();
  }
  /** Schaltbare Unterflächen (Volumenbalken …) auf den Controller anwenden. */
  function applyPanes(): void {
    ctl?.setSubPanes($state.snapshot(ps.panes) as SubPaneToggles, ps.cvdMode);
  }
  function setFp(patch: Partial<FootprintOptions>): void {
    ps.patchFp(patch);
    applyFootprint();
    onurl();
  }

  // ---------------------------------------------------------------- Big Trades

  /** Schwelle für ein Symbol bestimmen: URL (nur beim Start), sonst gespeichert, sonst Untergrenze. */
  function resolveBt(name: string, preferUrl: boolean): void {
    const info = ctl?.symbols.find((s) => s.name === name);
    const floor = info?.bigTrades?.minUsdt ?? null;
    if (floor === null) ps.btMin = null;
    else {
      const raw = preferUrl && ps.init.bt.min !== null ? ps.init.bt.min : loadStoredMin(name);
      ps.btMin = resolveThreshold(raw, floor, ctl?.bigTradesMaxMin ?? MAX_MIN_USDT);
    }
    applyBt();
  }
  function applyBt(): void {
    if (!ctl) return;
    ctl.bigTrades.enabled = ps.btOn;
    ctl.bigTrades.minUsdt = ps.btMin;
    ctl.bigTrades.changed();
    ps.bro = ctl.bigTrades.readout();
  }
  function setBtMin(v: number): void {
    if (ps.btFloor === null) return;
    ps.btMin = resolveThreshold(v, ps.btFloor, ctl?.bigTradesMaxMin ?? MAX_MIN_USDT);
    storeMin(ps.sym, ps.btMin);
    applyBt();
    onurl();
  }

  // ---------------------------------------------------------------- Liquidationen, Tiefe (Etappe B)

  /** Schwelle für ein Symbol: URL (nur beim Start), sonst gespeichert, sonst Standard des Symbols. */
  function resolveLq(name: string, preferUrl: boolean): void {
    ps.lqMin = resolveLiqMin(name, preferUrl ? ps.init.lq.min : null, loadLiqMin(name));
    applyLq();
  }
  function applyLq(): void {
    if (!ctl || ps.lqMin === null) return;
    ctl.setLiq(ps.lqOn, ps.lqMin, ps.lqCluster);
    ps.lro = ctl.liq.readout();
  }
  function setLqMin(v: number): void {
    ps.lqMin = v;
    storeLiqMin(ps.sym, v);
    applyLq();
    onurl();
  }
  /** Histogramm je Bar: Stats-Zeilen „Liq Long/Short" an/aus (Stats-Grid wird dafür eingeschaltet). */
  function toggleLqRows(): void {
    const rest = ps.fpo.statsRows.filter((r) => !LIQ_STAT_ROWS.includes(r));
    const has = ps.fpo.stats && LIQ_STAT_ROWS.every((r) => ps.fpo.statsRows.includes(r));
    if (has) {
      // ohne weitere Zeilen: Stats-Grid aus (die Zeilenliste bleibt nie leer)
      if (rest.length > 0) setFp({ statsRows: rest });
      else setFp({ stats: false });
    } else setFp({ stats: true, statsRows: [...rest, ...LIQ_STAT_ROWS] });
  }
  // ---------------------------------------------------------------- Refill (Etappe R3, vorläufig)

  /**
   * Mindestgröße und „sichtbar vorher ≥" für ein Symbol: URL (nur beim Start), sonst gespeichert, sonst Standard
   * des Symbols bzw. 0.
   */
  function resolveRf(name: string, preferUrl: boolean): void {
    ps.rf = {
      ...ps.rf,
      min: resolveRflMin(name, preferUrl ? ps.init.rf.min : null, loadRflMin(name)),
      v0Min: resolveRflV0(preferUrl ? ps.init.rf.v0Min : null, loadRflV0(name)),
    };
    applyRf();
  }
  function applyRf(): void {
    if (!ctl || ps.rf.min === null) return;
    ctl.setRefill({ ...ps.rf, min: ps.rf.min, v0Min: ps.rf.v0Min ?? 0 });
    ps.rfro = ctl.refill.readout();
  }
  function setRf(patch: Partial<RflParams>): void {
    ps.rf = { ...ps.rf, ...patch };
    if (patch.min !== undefined && patch.min !== null) storeRflMin(ps.sym, patch.min);
    if (patch.v0Min !== undefined && patch.v0Min !== null) storeRflV0(ps.sym, patch.v0Min);
    applyRf();
    onurl();
  }
  // ---------------------------------------------------------------- CVD-Divergenz (Beobachtung)

  function applyDv(): void {
    if (!ctl) return;
    ctl.setCvdDiv($state.snapshot(ps.dv) as DvParams);
    ps.dvro = ctl.cvdDiv.readout();
  }
  function setDv(patch: Partial<DvParams>): void {
    ps.dv = { ...ps.dv, ...patch };
    applyDv();
    onurl();
  }
  function applyDp(): void {
    if (!ctl) return;
    ctl.setDepth(ps.dp.on, ps.dp.w, ps.dp.scale);
    ps.dro = ctl.depth.readout();
  }
  function applyLqz(): void {
    if (!ctl) return;
    ctl.setLiqZones(ps.lqz);
    ps.lzro = ctl.liqZones.readout();
  }
  function setLqz(patch: Partial<LqzParams>): void {
    ps.lqz = { ...ps.lqz, ...patch, lev: [...(patch.lev ?? ps.lqz.lev)] };
    applyLqz();
    onurl();
  }
  function setDp(patch: Partial<DepthParams>): void {
    ps.dp = { ...ps.dp, ...patch };
    applyDp();
    onurl();
  }

  // ---------------------------------------------------------------- Serie und Ansicht

  /** Nach Symbol-/Zeitrahmen-/Ansichtswechsel: Hover leeren, Live-Knopf und Ladezustand sofort neu. */
  function seriesChanged(): void {
    ps.clearHover();
    loadSince = 0;
    ps.noData = false;
    if (ctl) {
      ps.ro = ctl.readout();
      ps.atLiveEdge = ctl.liveEdgeVisible();
    }
  }
  function goLive(): void {
    if (ps.view !== 'chart' || !ps.ready) return;
    ctl?.muteRangeSync();
    ctl?.goLive();
    if (ctl) ps.atLiveEdge = ctl.liveEdgeVisible();
    onnav?.('live'); // Kopplung des Zeitbereichs: das andere Panel folgt
  }

  /** Pos1/Ende aus dem anderen Panel (Zeitbereich gekoppelt); meldet nichts zurück. */
  export function nav(kind: 'start' | 'live'): void {
    if (ps.view !== 'chart' || !ps.ready || !ctl) return;
    ctl.muteRangeSync();
    if (kind === 'start') ctl.goStart();
    else ctl.goLive();
    ps.atLiveEdge = ctl.liveEdgeVisible();
  }

  const act: PanelActions = {
    chooseSym(v: string) {
      if (!ps.ready) return;
      setTool('none');
      ps.sym = v;
      ctl?.setSymbol(v);
      if (ctl) ps.tf = ctl.readout().tf;
      readProfile(); // Bereich gehört zum alten Symbol
      tpoView?.reset();
      ps.patchProf({ R: null });
      if (ctl) ctl.profile.manualR = null;
      refreshLists();
      resolveBt(v, false);
      resolveLq(v, false);
      resolveRf(v, false);
      seriesChanged();
      onurl();
    },
    chooseTf(v: string) {
      if (!ps.ready) return; // H3: vor init() keine Umschaltung
      ps.tf = v;
      ctl?.setTimeframe(v); // manuelles R bleibt, falls für v verfügbar (sonst nächstes, mit Hinweis)
      ps.rOptions = ctl?.availableR(v) ?? [];
      syncToolFromLayer();
      seriesChanged();
      onurl();
    },
    setView(v: 'chart' | 'tpo') {
      if (ps.view === v) return;
      setTool('none');
      ctl?.showSync(null); // Anzeige der Kopplung gehört zur alten Ansicht
      syncShow = null;
      onsync?.(null);
      ps.setView(v);
      if (v === 'tpo') showTpo();
      else {
        tpoView?.destroy();
        tpoView = null;
        ps.tro = null;
        ctl?.resume(); // vorgemerkten Symbolwechsel anwenden, Bedarf neu
        refreshLists();
      }
      seriesChanged();
      onurl();
    },
    chooseStyle(v: ChartStyle) {
      if (ps.chooseStyle(v)) {
        applyFootprint();
        onurl();
      }
    },
    chooseR(v: string) {
      if (!ps.ready) return;
      ps.rMode = v;
      ctl?.setRowMode(v === 'auto' ? 'auto' : Number(v));
      onurl();
    },
    setFp,
    setPane(id, on) {
      ps.setPane(id, on);
      applyPanes();
      onurl();
    },
    setCvdMode(m) {
      ps.cvdMode = m;
      applyPanes();
      onurl();
    },
    setImb(patch) {
      ps.patchImb(patch);
      applyFootprint();
      onurl();
    },
    toggleStatRow(r: StatRow) {
      if (ps.toggleStatRow(r)) {
        applyFootprint();
        onurl();
      }
    },
    setColorMode(m: ColorMode) {
      ps.colorMode = m;
      ctl?.setColorMode(m);
    },
    setColorScope(s: ColorScope) {
      ps.colorScope = s;
      ctl?.setColorScope(s);
    },
    setProf,
    toggleProfile() {
      ps.toggleProfile();
      setProf({});
    },
    toggleRange() {
      if (!ctl || !ps.ready) return;
      setTool(ps.tool === 'range' ? 'none' : 'range');
    },
    clearRange,
    toggleBt() {
      ps.btOn = !ps.btOn;
      applyBt();
      onurl();
    },
    setBtMin,
    toggleLq() {
      ps.lqOn = !ps.lqOn;
      applyLq();
      onurl();
    },
    setLqMin,
    toggleLqRows,
    toggleLqCluster() {
      ps.lqCluster = !ps.lqCluster;
      applyLq();
      onurl();
    },
    setLqz,
    toggleRf() {
      setRf({ on: !ps.rf.on });
    },
    setRf,
    toggleDv() {
      setDv({ on: !ps.dv.on });
    },
    setDv,
    toggleDp() {
      setDp({ on: !ps.dp.on });
    },
    setDp,
    setTpo(patch: Partial<TpoOptions>) {
      ps.patchTpo(patch);
      showTpo();
      onurl();
    },
    setZone(z: ZoneSetting) {
      if (app.setZone(z)) onurl();
    },
    toggleTip() {
      app.toggleTip();
    },
    toggleDiag() {
      app.diagOpen = !app.diagOpen;
    },
    toggleLegendPin() {
      app.toggleLegendPin();
    },
    async copyLink() {
      try {
        await navigator.clipboard.writeText(location.href);
        return true;
      } catch {
        return false;
      }
    },
  };

  // ---------------------------------------------------------------- schwebender Tooltip

  // Lage je Frame gebündelt (rAF): Zeigerbewegungen und Textwechsel planen höchstens eine Berechnung je
  // Frame. Die Größe wird nur bei einem Textwechsel neu gemessen (im Effekt nach dem DOM-Update).
  let tipReq = 0;
  let tipW = 0;
  let tipH = 0;
  function scheduleTip(): void {
    if (tipReq) return;
    tipReq = requestAnimationFrame(() => {
      tipReq = 0;
      const t = tipEl;
      const p = tipPtr;
      if (!t || !p || !tipShow) return;
      const r = el.getBoundingClientRect();
      // Bereichskarte nicht überdecken: ausweichen
      const card = el.querySelector<HTMLElement>('[data-testid="range-summary"]');
      const c = card?.getBoundingClientRect();
      const avoid = c ? { x: c.left - r.left, y: c.top - r.top, w: c.width, h: c.height } : null;
      const { x, y } = placeTip(
        p.x - r.left,
        p.y - r.top,
        tipW,
        tipH,
        el.clientWidth,
        el.clientHeight,
        avoid,
      );
      t.style.transform = `translate(${x}px, ${y}px)`;
    });
  }
  $effect(() => {
    void ps.hover;
    const t = tipEl;
    if (!t || !app.tipOn) return;
    tipW = t.offsetWidth;
    tipH = t.offsetHeight;
    scheduleTip();
  });
  $effect(() => {
    void tipPtr;
    if (tipShow) scheduleTip();
  });

  /** Tooltip des Datenstands: was gezeigt wird und das (tagesgenaue) Datenende des Servers. */
  const standTitle = (d: DataStand, to: number) =>
    `${d.kind === 'trade' ? 'Zeit des letzten Live-Trades' : d.kind === 'minute' ? 'Letzte belegte volle Minute (geladene Bars bzw. Live-Strom)' : 'Kein minutengenauer Beleg (Live getrennt, Ansicht in der Historie) – nur der Tag'} · Server-Datenende tagesgenau: ${new Date(to).toISOString().slice(0, 10)} (UTC, exklusiv)`;

  /** Liq-Zonen-Zeile der Legende kürzen (Split View, schmale Panels; D4) */
  const lqzShort = $derived(width > 0 && width < LQZ_SHORT_PX);
  /** Langtext der Liq-Zonen-Zeile für den Tooltip der gekürzten Fassung */
  const lqzLongText = (z: NonNullable<typeof ps.lzro>) =>
    [
      `Liq-Zonen (geschätzt) · W ${z.lb} T${z.hl ? ` · H ${z.hl} T` : ''}`,
      z.explainedL !== null
        ? `erklärt L ${fmtShare(z.explainedL)} / S ${fmtShare(z.explainedS)}`
        : '',
      z.processedTo !== null ? `gerechnet bis ${fmtShown(z.processedTo)}` : '',
      z.gridNote,
      z.warmup,
      z.coverageNote,
      z.error,
      LQZ_NOTE,
    ]
      .filter(Boolean)
      .join(' · ');

  const compactTitle = $derived.by(() => {
    const ro = ps.ro;
    const pro = ps.pro;
    if (!ro) return '';
    return [ro.hint, ro.notice, ro.error, pro?.note, pro?.error].filter(Boolean).join(' · ');
  });
</script>

<div
  class="panel"
  class:expanded={app.diagOpen || app.legendPinned}
  class:tools-compact={toolsCompact}
  class:split-active={!!split?.on && active}
  class:split-on={!!split?.on}
  data-panel-slot={slot}
  data-active={active ? '1' : '0'}
  inert={hidden}
  aria-hidden={hidden ? 'true' : undefined}
  bind:this={root}
  bind:clientWidth={width}
  data-testid="panel"
  {...{ [SCOPE_ATTR]: ps.id }}
>
  <header class="head">
    <PanelToolbar {ps} {app} {act} {width} {tzNow} {split} />
  </header>

  {#if drawings && !toolsCompact}
    <div class="tools">
      <DrawingTools {ps} {app} {da} collapsed={false} count={drawCount} {storeNote} />
    </div>
  {/if}

  <!-- fokussierbar: Tastaturbedienung (Pfeile, +/−, Pos1/Ende, Esc) auch ohne Mausklick erreichbar -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div
    class="chart"
    class:selecting={ps.tool === 'range'}
    class:drawing={isDrawTool(ps.tool)}
    data-cursor={drawCursor || undefined}
    bind:this={el}
    tabindex="0"
    role="application"
    aria-label="Chart – Pfeiltasten verschieben, Plus/Minus zoomen, Pos1/Ende springen, Esc bricht ab"
  >
    {#if drawings && toolsCompact}
      <DrawingTools {ps} {app} {da} collapsed={true} count={drawCount} {storeNote} />
    {/if}
    {#if drawSel}
      {@const d = drawSel}
      <DrawingProps
        {d}
        approx={ps.view === 'tpo' && approxKind(d)
          ? 'Zeitlage im TPO angenähert (Spalten ohne lineare Zeitachse): hier nur auswählen, Stil, löschen – verschieben im Chart'
          : ''}
        bind:el={propsEl}
        onstyle={(patch) => setDrawStyle(d, patch)}
        onlabel={(dd, text) => setDrawStyle(dd, { label: text })}
        onlock={() =>
          drawings?.patch(d.sym, d.id, { locked: !d.locked }, d.locked ? 'Entsperren' : 'Sperren')}
        ondelete={() => {
          if (ia?.deleteSelected()) note('Zeichnung gelöscht', true);
        }}
      />
    {/if}
    {#if measureT}
      <MeasureCard
        t={measureT}
        pinned={measurePinned}
        canProfile={ps.view === 'chart' && measureProfile !== null}
        {profileActive}
        compact={width < 520}
        drafting={measureDraft}
        bind:el={measureEl}
        onpin={measureActs.pin}
        onprofile={measureActs.profile}
        onclose={measureActs.close}
      />
    {/if}
    {#if isDrawTool(ps.tool)}
      <div class="select-hint" role="status" data-testid="draw-hint">
        {ps.tool === 'measure' && ps.view === 'tpo' ? 'Messen (Preis)' : TOOL_NAMES[ps.tool]}: {drawAwait
          ? 'Endpunkt anklicken'
          : ps.tool === 'hline' || ps.tool === 'vline'
            ? 'Stelle anklicken'
            : ps.tool === 'measure' && ps.view === 'chart'
              ? 'Anfang anklicken oder ziehen (waagrecht = Zeit, senkrecht = Preis; Umschalt rastet)'
              : ps.tool === 'rect' && ps.view === 'tpo'
                ? 'Preisband ziehen (ganze Tage)'
                : 'Anfang anklicken oder ziehen'}{ps.keepTool ? ' · Werkzeug bleibt' : ''} · Esc bricht
        ab
      </div>
    {/if}
    {#if drawNote}
      <div class="draw-note" role="status" data-testid="draw-note">
        {drawNote.text}
        {#if drawNote.undo}
          <button
            data-testid="draw-note-undo"
            onclick={() => {
              undoDraw(drawNote?.undo ?? ps.sym);
              drawNote = null;
            }}
          >
            Rückgängig
          </button>
        {/if}
      </div>
    {/if}
    {#if app.tipOn}
      <!-- schwebender Tooltip: absolut, ohne Einfluss auf das Layout, nie Ziel von Zeigerereignissen -->
      <div
        class="ftip"
        class:show={tipShow}
        bind:this={tipEl}
        data-testid="float-tip"
        aria-hidden="true"
      >
        {ps.hover}
      </div>
    {/if}
    {#if !ps.error && ps.view === 'chart' && !ps.ro?.error && !ps.ro?.blocked && (!ps.ready || !ps.ro || ps.ro.windowBars === 0)}
      <!-- Ladehinweis statt leerer Fläche; nach 15 s ohne Bars „noch keine Daten" (lädt weiter) -->
      <div class="loading" role="status" data-testid="loading">
        {ps.noData
          ? `noch keine Daten für ${ps.sym} ${ps.tf} (lädt weiter …)`
          : `lädt ${ps.sym} ${ps.tf} …`}
      </div>
    {/if}
    {#if ps.view === 'chart' && ps.ready && !ps.atLiveEdge}
      <button
        class="go-live"
        style:bottom={`${goLiveBottom}px`}
        data-testid="go-live"
        title="Zum aktuellen Stand (rechter Rand) – Taste Ende; Pfeile verschieben, +/− zoomen, Pos1 = Datenanfang"
        aria-label="Zum aktuellen Stand"
        onclick={goLive}
      >
        aktuell »
      </button>
    {/if}
    {#if (ps.ro && ps.ro.blocked) || ps.error}
      <div class="banner" role="alert">{ps.error || ps.ro?.blocked}</div>
    {/if}
    {#if ps.view === 'chart' && ps.live && (ps.live.state === 'catchup' || ps.live.state === 'frozen')}
      <div class="live-warn" role="status" data-testid="live-warn" title={ps.live.title}>
        {ps.live.state === 'catchup'
          ? 'Recorder holt nach – Live-Daten in der Lücke fehlen noch'
          : 'Laufender Tag eingefroren – keine Live-Daten'}
      </div>
    {/if}
    {#if ps.tool === 'range'}
      <!-- Werkzeug „Bereichsprofil": Hinweis im Chart, Fadenkreuz-Cursor (P3-5) -->
      <div class="select-hint" role="status" data-testid="select-hint">
        Bereichsprofil: {ps.pro?.selectAnchored ? 'Ende' : 'Anfang'} anklicken · Esc bricht ab
      </div>
    {/if}
    {#if ps.summary && !ps.summaryHidden}
      <div class="summary" data-testid="range-summary">
        <div class="summary-head">
          <b>Bereich</b>
          {ps.summary.range}
          <button
            class="dismiss"
            title="Karte schließen (das Bereichsprofil bleibt; entfernen mit ✕ neben „Bereichsprofil“)"
            aria-label="Zusammenfassung schließen"
            onclick={() => (ps.summaryHidden = true)}
          >
            ✕
          </button>
        </div>
        {#if ps.summary.loading}<span class="hint">wird geladen …</span>
        {:else}
          <span>Gesamt {ps.summary.total}</span>
          <span class="buy">Ask (Käufer) {ps.summary.buy}</span>
          <span class="sell">Bid (Verkäufer) {ps.summary.sell}</span>
          <span>Delta {ps.summary.delta}</span>
          <span class="poc">POC {ps.summary.poc}</span>
          <span>VA {ps.summary.va}</span>
          <span title="Notional / Volumen (Anzeige; exakt ist das Notional)">
            VWAP {ps.summary.vwap}
          </span>
        {/if}
      </div>
    {/if}
    {#if ps.view === 'chart' && ps.btOn && ps.bro}
      {@const bro = ps.bro}
      <!-- Legende Big Trades: Schwelle, Marker, Ausdünnung, Abdeckung (keine Daten ≠ keine Big Trades) -->
      <div class="bt-legend" data-testid="bt-legend">
        {#if !bro.available}
          <span class="hint">Big Trades für {ps.sym} nicht verfügbar</span>
        {:else if bro.minUsdt !== null}
          <span class="bt-info" title={btLegendDetails(bro)}>
            <b>Big Trades</b> ≥ {fmtUsdtCompact(bro.minUsdt)} · {countNoun(
              bro.drawn,
              'Kreis',
              'Kreise',
            )}{bro.drawn < bro.markers
              ? ` von ${countNoun(bro.markers, 'Order', 'Orders')}`
              : ''}{bro.omitted > 0 ? ' · nur die größten je Bar' : ''} ⓘ
          </span>
          {#if bro.loading > 0}<span class="muted">· lädt …</span>{/if}
          {#if bro.coverageNote}<span class="cov" data-testid="bt-coverage">
              · {bro.coverageNote}
            </span>{/if}
          {#if bro.suggestMinUsdt !== null}
            <span class="muted">· dafür</span>
            <button
              class="bt-suggest"
              data-testid="bt-suggest"
              title="Vorschlag des Servers für diesen Ausschnitt; ändert die Schwelle erst mit diesem Klick"
              onclick={() => setBtMin(bro.suggestMinUsdt!)}
            >
              Schwelle {fmtUsdtCompact(bro.suggestMinUsdt)} laden
            </button>
          {:else if bro.tooManyNoSuggest}
            <span class="muted">· kürzeren Bereich oder höhere Schwelle wählen</span>
          {/if}
          {#if bro.error}<span class="err">· {bro.error}</span>{/if}
        {/if}
      </div>
    {/if}
    {#if ps.view === 'chart' && (ps.lqOn || ps.dp.on || ps.lqz.on || ps.rf.on || ps.dv.on) && (ps.lro || ps.dro || ps.lzro || ps.rfro || ps.dvro)}
      <!-- Legende Liquidationen / Tiefe (Etappe B): Zustand und dauerhaft der Hinweis auf die Grenzen -->
      <div class="lq-legend" class:below={ps.btOn} data-testid="lq-legend">
        {#if ps.lqOn && ps.lro}
          {@const lro = ps.lro}
          {#if !lro.available}
            <span class="hint">Liquidationen für {ps.sym} nicht aufgezeichnet</span>
          {:else}
            <span class="lq-info" title={LIQ_INCOMPLETE_NOTE}>
              <b><span class="tri-l">▼</span><span class="tri-s">▲</span> Liquidationen</b>
              ≥ {fmtUsdtShort(lro.minUsdt)} USDT · {lro.drawn}{lro.drawn < lro.markers
                ? ` von ${lro.markers}`
                : ''}{lro.live ? ` · ${lro.live} live` : ''}{lro.omitted > 0
                ? ' · nur die größten je Bar'
                : ''}
            </span>
            {#if lro.loading > 0}<span class="muted">· lädt …</span>{/if}
            {#if lro.coverageNote}<span class="cov" data-testid="lq-coverage">
                · {lro.coverageNote}
              </span>{/if}
            <span class="warn" data-testid="lq-incomplete">· {LIQ_INCOMPLETE_NOTE}</span>
            {#if lro.liveState !== 'ok'}<span class="muted" data-testid="lq-state">
                · live: {lro.liveLabel}
              </span>{/if}
            {#if lro.error}<span class="err">· {lro.error}</span>{/if}
          {/if}
        {/if}
        {#if ps.lqz.on && ps.lzro}
          {@const z = ps.lzro}
          {@const short = lqzShort && (z.state === 'ok' || z.state === 'loading')}
          <span
            class="lqz-info"
            class:short
            data-testid="lqz-legend"
            data-state={z.state}
            title={short ? lqzLongText(z) : LQZ_NOTE}
          >
            <b><span class="ramp" style:background={GLOW}></span> Liq-Zonen (geschätzt)</b>
            {#if short}
              <!-- schmales Panel (Split View): eine Zeile, Langtext im Tooltip (D4); ein Fehler bleibt sichtbar -->
              · W {z.lb} T{#if z.processedTo !== null}&nbsp;<span data-testid="lqz-upto">
                  · bis {fmtShown(z.processedTo).slice(11, 16)}
                </span>{/if}{#if z.state === 'loading'}&nbsp;<span class="muted">
                  · rechnet …
                </span>{/if}{#if z.error}&nbsp;<span class="err" data-testid="lqz-error">
                  · {z.error}
                </span>{/if}{#if z.coverageNote || z.warmup}&nbsp;<span class="cov">
                  · Hinweise ⓘ
                </span>{/if}
            {:else if z.state === 'old'}
              · Server ohne Liq-Zonen
            {:else if z.state === 'unavailable'}
              · für {ps.sym} nicht verfügbar (keine OI-Daten)
            {:else if z.state === 'error'}
              <span class="err">· {z.error}</span>
            {:else}
              · W {z.lb} T{z.hl ? ` · H ${z.hl} T` : ''}
              {#if z.explainedL !== null}· erklärt L {fmtShare(z.explainedL)} / S {fmtShare(
                  z.explainedS,
                )}{/if}
              {#if z.processedTo !== null}<span data-testid="lqz-upto">
                  · gerechnet bis {fmtShown(z.processedTo)}
                </span>{/if}
              {#if z.state === 'loading'}<span class="muted">· rechnet …</span>{/if}
              {#if z.gridNote}<span class="muted">· {z.gridNote}</span>{/if}
              {#if z.warmup}<span class="cov" data-testid="lqz-warmup">· {z.warmup}</span>{/if}
              {#if z.coverageNote}<span class="cov">· {z.coverageNote}</span>{/if}
              {#if z.error}<span class="err">· {z.error}</span>{/if}
            {/if}
            {#if !short}<span class="warn">· {LQZ_NOTE}</span>{/if}
          </span>
        {/if}
        {#if ps.rf.on && ps.rfro}
          {@const r = ps.rfro}
          <!-- Refill (R3): Zustand, Zahl im sichtbaren Bereich und dauerhaft der Hinweis „Schätzung, vorläufig" -->
          <span class="rf-info" data-testid="rf-legend" title={RFL_NOTE}>
            <b>
              <span style:color={RFL_BID_COLOR}>◆</span><span style:color={RFL_ASK_COLOR}>◆</span>
              {RFL_LABEL}
            </b>
            {#if !r.available}
              · {ps.symInfo && ps.symInfo.refills === undefined
                ? 'Server ohne Refill-Ebene'
                : ps.symInfo && ps.symInfo.refills === null
                  ? `für ${ps.sym} nicht verfügbar (Refill-Tabellen nicht lesbar)`
                  : `für ${ps.sym} keine berechneten Tage`}
            {:else}
              · G ≥ {fmtUsdtK(r.minUsdt)} USDT · N ≥ {r.params.nPct} % · hält {r.params.xBp} Bp{r
                .params.pre
                ? ''
                : ' · auch ohne V0'}{r.params.v0Min > 0
                ? ` · V0 ≥ ${fmtUsdtK(r.params.v0Min)} USDT`
                : ''}{r.params.loc === 'levels' ? ' · nur an Levels' : ''}
              · <span data-testid="rf-count">{r.markers}</span>{r.visibleTotal > r.markers
                ? ` von ${r.visibleTotal}`
                : ''} sichtbar ({r.bid} Bid / {r.ask} Ask){r.omitted > 0
                ? ' · ausgedünnt: nur die größten je Bar geladen'
                : ''}{r.clusters > 0
                ? ` · ${r.drawn} Marker, ${r.clusters} davon gebündelt`
                : ''}{r.capped ? ` · nur die größten ${r.drawn} gezeichnet` : ''}{r.locMissingDays >
              0
                ? ` · ${r.locMissingDays} Tag(e) ohne Vortageslevel (nur 4-h-Extrem)`
                : ''}
              {#if r.loading > 0}<span class="muted">· lädt …</span>{/if}
              {#if r.coverageNote}<span class="cov" data-testid="rf-coverage">
                  · {r.coverageNote}
                </span>{/if}
              {#if r.error}<span class="err">· {r.error}</span>{/if}
            {/if}
            <span class="warn" data-testid="rf-note">· {RFL_NOTE}</span>
          </span>
        {/if}
        {#if ps.dv.on && ps.dvro}
          {@const d = ps.dvro}
          <!-- CVD-Divergenz: neutrale Mengen (keine Quote) und dauerhaft der Hinweis „Beobachtung, kein Signal" -->
          <span class="dv-info" data-testid="dv-legend" data-state={d.state} title={DV_NOTE}>
            <b>
              <span style:color={DV_UP_COLOR}>▼</span><span style:color={DV_DOWN_COLOR}>▲</span>
              {DV_LABEL}
            </b>
            {#if d.state === 'old'}
              · Server ohne CVD-Divergenz
            {:else if d.state === 'tf'}
              · ruht über {DV_MAX_TF_SEC / 3600} h (Minuten-Marker; Zeitrahmen ≤ 1h wählen)
            {:else}
              · q {d.params.q} %{d.params.ext ? ' · mit 4-h-Beobachtung' : ''} ·
              <span data-testid="dv-counts">{dvLegendText(d.counts)}</span>{d.params.hidden
                ? ' (blass gezeigt)'
                : ''}{!d.frozen ? ' · Regler abweichend von der eingefrorenen Regel' : ''}
              {#if d.provisionalDays > 0}<span
                  class="muted"
                  data-testid="dv-provisional"
                  title="Live geschriebene Tage: der Tagesimport kann einzelne Minuten noch ersetzen, dann werden die Marker dieser Tage neu gerechnet"
                >
                  · {d.provisionalDays === 1 ? '1 Tag' : `${d.provisionalDays} Tage`} vorläufig
                </span>{/if}
              {#if d.loading > 0}<span class="muted">· lädt …</span>{/if}
              {#if d.bandNote}<span class="cov" data-testid="dv-coverage">
                  · keine Aussage: {d.bandNote}
                </span>{/if}
              {#if d.error}<span class="err">· {d.error}</span>{/if}
            {/if}
            <span class="warn" data-testid="dv-note">· {DV_NOTE}</span>
          </span>
        {/if}
        {#if ps.dp.on && ps.dro}
          {@const dro = ps.dro}
          <span class="dp-info" data-testid="dp-legend" data-state={dro.state} title={DEPTH_NOTE}>
            <b>Tiefe jetzt</b> · {dro.state === 'ok' ? `${dro.rows} Zeilen` : dro.label}{dro.coarser
              ? ' · gröberes Raster'
              : ''} · <span class="muted">{DEPTH_NOTE}</span>
          </span>
        {/if}
      </div>
    {/if}
  </div>

  {#if drawings}
    <input
      class="file-in"
      type="file"
      accept=".json,application/json"
      tabindex="-1"
      aria-hidden="true"
      data-testid="draw-file"
      bind:this={fileInput}
      onchange={onImportFile}
    />
  {/if}

  <!-- Hover-Zeile: feste Höhe, eine Zeile (voller Text im Tooltip) – die Chart-Höhe hängt nie davon ab -->
  <div class="hover" class:stale={ps.hoverStale} data-testid="hover" title={ps.hover}>
    {ps.hover}
  </div>

  <footer class="readout" data-testid="readout">
    {#if ps.error}<span class="err">{ps.error}</span>{/if}
    {#if ps.live && ps.view === 'chart'}<span
        class="live live-{ps.live.state}"
        data-testid="live-state"
        data-state={ps.live.state}
        title={ps.live.title}
      >
        <span class="dot">●</span>
        {ps.live.label}{ps.live.price ? ` · ${ps.live.price}` : ''}{ps.live.vol
          ? ` · V ${ps.live.vol} · Δ ${ps.live.delta}`
          : ''}
      </span>{/if}
    {#if ps.stand && ps.dataTo}<span
        class="datato"
        data-testid="data-stand"
        data-kind={ps.stand.kind}
        title={standTitle(ps.stand, ps.dataTo)}
      >
        {fmtDataStand(ps.stand, zoneOf(app.tz))}
      </span>{/if}
    {#if ps.view === 'tpo' && ps.tro}
      {@const tro = ps.tro}
      <span class="compact" data-k="tpo" title={[tro.note, tro.error].filter(Boolean).join(' · ')}>
        TPO · Bars {tro.tf} · Zeile {tro.rLabel}{tro.rAuto ? ' (auto)' : ''} · {tro.lod ===
        'letters'
          ? 'Buchstaben'
          : 'Blöcke'} · {tro.daysVisible}
        {tro.daysVisible === 1 ? 'Tag' : 'Tage'} sichtbar · Requests {tro.requests}
        {#if tro.note}<span class="hint">· {tro.note}</span>{/if}
        {#if tro.error}<span class="err">· {tro.error}</span>{/if}
      </span>
    {:else if ps.ro && !app.diagOpen}
      {@const ro = ps.ro}
      {@const pro = ps.pro}
      <span class="compact" title={compactTitle}>
        {ro.tf} · Zeile {ro.rLabel}{ro.rAuto ? ' (auto)' : ''} · L{ro.lod}
        {#if ro.hint}<span class="hint">· {ro.hint}</span>{/if}
        {#if ro.notice}<span class="hint">· {ro.notice}</span>{/if}
        {#if ro.error}<span class="err">· {ro.error}</span>{/if}
        {#if pro && pro.mode !== 'off'}
          · Profil {pro.rLabel}{pro.rAuto ? ' (auto)' : ''}
          {#if pro.note}<span class="hint">· {pro.note}</span>{/if}
          {#if pro.error}<span class="err">· {pro.error}</span>
            <button class="dismiss" title="Meldung schließen" onclick={dismissProfileError}>
              ✕
            </button>{/if}
        {:else if pro?.note}<span class="hint">· {pro.note}</span>{/if}
      </span>
    {/if}
    {#if ps.ro && app.diagOpen}
      {@const ro = ps.ro}
      {@const pro = ps.pro}
      <span>tf <b data-k="tf">{ro.tf}</b></span>
      <span>
        Zeile <b data-k="R">{ro.rLabel}</b> ({ro.R} Ticks, {ro.rAuto
          ? `auto${ro.rowClass ? ' ' + ro.rowClass : ''}`
          : 'manuell'})
      </span>
      <span>LOD <b data-k="lod">L{ro.lod}</b> ({ro.mode})</span>
      <span>
        Bars mit Zahlen <b data-k="textBars">{ro.textBars}</b> · Zeilen/Bar {ro.rowsMedian} (max
        {ro.rowsMax})
      </span>
      <span>Zellen sichtbar <b data-k="vc">{ro.visibleCells}</b> / gezeichnet {ro.cellsDrawn}</span>
      <span>Frame <b data-k="frame">{ro.lastFrameMs.toFixed(2)} ms</b></span>
      <span>bs {ro.barSpacing.toFixed(1)} px · rh {ro.rowHeight.toFixed(1)} px</span>
      <span>
        Fenster {ro.windowBars} Bars · Kacheln {ro.fpTiles} ({ro.fpCells} Zellen) · Requests {ro.requests}
      </span>
      {#if ro.hint}<span class="hint">{ro.hint}</span>{/if}
      <!-- W-2: erwartete/vorübergehende Gründe ohne Footprint als normale Zeile, nicht als Banner -->
      {#if ro.notice}<span class="hint" data-k="notice">{ro.notice}</span>{/if}
      {#if ro.error}<span class="err">{ro.error}</span>{/if}
      {#if pro}
        <span>
          Profil <b data-k="pmode">{pro.mode}/{pro.view}</b> · Zeile <b data-k="pR">{pro.rLabel}</b>
          ({pro.R} Ticks, {pro.rAuto ? 'auto' : 'manuell'}) · Tage
          <b data-k="pdays">{pro.daysDrawn}</b>
          gezeichnet · Requests {pro.requests}
        </span>
        {#if pro.note}<span class="hint" data-k="pnote">{pro.note}</span>{/if}
        {#if pro.error}<span class="err" data-k="perror">{pro.error}</span>
          <button class="dismiss" title="Meldung schließen" onclick={dismissProfileError}>
            ✕
          </button>{/if}
      {/if}
    {/if}
    <a class="attr" href={CHARTS_URL} rel="noreferrer">{CHARTS_ATTRIBUTION}</a>
    {#if app.legendPinned}
      <span class="legend" data-testid="legend"><Legend {ps} /></span>
    {/if}
  </footer>
</div>

<style>
  /* Raster: Kopf (zwei feste Zeilen), links die Werkzeugspalte der Zeichnungen (--tools-w), Chart,
     Hover-Zeile, Fußzeile. */
  .panel {
    --tools-w: 32px;
    display: grid;
    grid-template-columns: var(--tools-w) minmax(0, 1fr);
    grid-template-rows: auto minmax(0, 1fr) auto auto;
    grid-template-areas:
      'head head'
      'tools chart'
      'tools hover'
      'foot foot';
    height: 100%;
    min-height: 0;
    min-width: 0;
  }
  .panel.tools-compact {
    --tools-w: 0px;
  }
  /* Split (Etappe 6): aktives Panel mit dezentem farbigem Kopfstreifen und Rand */
  .panel.split-on {
    box-shadow: inset 0 2px 0 transparent;
  }
  .panel.split-active {
    box-shadow:
      inset 0 2px 0 #5b8ad6,
      inset 0 0 0 1px rgba(91, 138, 214, 0.35);
  }
  .head {
    grid-area: head;
    min-width: 0;
  }
  /* Werkzeugspalte: feste Breite, Höhe = Chart + Hover-Zeile; ihr Inhalt ändert die Chart-Höhe nie */
  .tools {
    grid-area: tools;
    min-height: 0;
    overflow: hidden;
  }
  .file-in {
    display: none;
  }
  /* Touch: mit Zeichenwerkzeug gehört ein Finger-Ziehen der Zeichnung, nicht dem Seiten-Scroll */
  .chart.drawing :global(canvas) {
    touch-action: none;
  }
  .chart[data-cursor='crosshair'] :global(canvas) {
    cursor: crosshair !important;
  }
  .chart[data-cursor='move'] :global(canvas) {
    cursor: move !important;
  }
  .chart[data-cursor='grab'] :global(canvas) {
    cursor: grab !important;
  }
  .chart[data-cursor='grabbing'] :global(canvas) {
    cursor: grabbing !important;
  }
  .chart[data-cursor='pointer'] :global(canvas) {
    cursor: pointer !important;
  }
  .draw-note {
    position: absolute;
    z-index: 6;
    bottom: 34px;
    left: 50%;
    transform: translateX(-50%);
    display: flex;
    gap: 8px;
    align-items: center;
    max-width: 80%;
    padding: 3px 10px;
    background: rgba(22, 34, 56, 0.95);
    border: 1px solid #5b8ad6;
    color: #e6edf3;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .draw-note button {
    height: 22px;
  }
  .tools-compact .bt-legend,
  .tools-compact .lq-legend {
    left: 58px;
  }
  /* Etappe B: Legende Liquidationen/Tiefe (unter der Big-Trades-Legende, wenn beide an) */
  .lq-legend {
    position: absolute;
    z-index: 3;
    top: 6px;
    left: 8px;
    max-width: calc(100% - 200px);
    display: flex;
    flex-wrap: wrap;
    gap: 2px 6px;
    align-items: center;
    padding: 2px 6px;
    background: rgba(15, 18, 23, 0.82);
    border: 1px solid #222934;
    font:
      11px/1.45 ui-monospace,
      Menlo,
      monospace;
    pointer-events: none;
  }
  .lq-legend.below {
    top: 34px;
  }
  .lq-legend .lq-info,
  .lq-legend .rf-info,
  .lq-legend .dv-info,
  .lq-legend .dp-info {
    pointer-events: auto;
    cursor: help;
  }
  .lq-legend .lqz-info {
    pointer-events: auto;
    cursor: help;
  }
  .lqz-info .ramp {
    display: inline-block;
    width: 34px;
    height: 8px;
    vertical-align: middle;
    border: 1px solid #2b3340;
  }
  .lq-legend .warn {
    color: #e0b0e0;
  }
  .lq-legend .cov {
    color: #b3bac4;
  }
  .tri-l {
    color: #d64fd6;
  }
  .tri-s {
    color: #26c6da;
  }
  .chart {
    grid-area: chart;
    min-height: 0;
    min-width: 0;
    position: relative;
    /* nichts im Chart (z. B. ein versteckter Tooltip) erzeugt Überlauf/Scrollbalken */
    overflow: hidden;
  }
  .chart:focus-visible {
    outline-offset: -2px;
  }
  .chart :global(.tpo-canvas) {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    z-index: 4;
    touch-action: none;
  }
  .chart.selecting :global(canvas) {
    cursor: crosshair !important;
  }
  .hover {
    grid-area: hover;
    box-sizing: content-box;
    height: 18px;
    padding: 1px 10px;
    border-top: 1px solid #222934;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    color: #e6edf3;
    font:
      12px/18px ui-monospace,
      Menlo,
      monospace;
  }
  .hover.stale {
    color: #8b949e;
  }
  /* Fußzeile: im Normalfall eine feste Zeile (lange Hinweise per Ellipse, voller Text im Tooltip); nur
     mit offener Diagnose oder angehefteter Legende – beides bewusst eingeschaltet – mehrzeilig */
  .readout {
    grid-area: foot;
    display: flex;
    flex-wrap: nowrap;
    align-items: center;
    gap: 14px;
    box-sizing: border-box;
    height: 26px;
    min-width: 0;
    padding: 0 10px;
    overflow: hidden;
    white-space: nowrap;
    border-top: 1px solid #222934;
    font:
      12px/1.5 ui-monospace,
      Menlo,
      monospace;
  }
  /* feste Höhe auch mit Diagnose/Legende: die 4×/s wechselnde Diagnose ändert die Chart-Höhe nie
     (Bildlauf in der Fläche) */
  .panel.expanded .readout {
    flex-wrap: wrap;
    align-content: flex-start;
    height: 74px;
    overflow-y: auto;
    padding: 3px 10px;
    white-space: normal;
  }
  .readout > * {
    flex: none;
  }
  .readout .compact {
    flex: 0 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .panel.expanded .readout .compact {
    overflow: visible;
  }
  .readout button {
    height: 20px;
  }
  .legend {
    flex: 1 1 100% !important;
    color: #8b949e;
    white-space: normal;
  }
  .attr {
    margin-left: auto;
    color: #8b949e;
  }
  .datato {
    color: #8b949e;
  }
  .live {
    color: #8b949e;
  }
  .live .dot {
    color: #6e7681;
  }
  .live-live .dot {
    color: #3fb950;
  }
  .live-quiet .dot {
    color: #8b949e;
  }
  .live-delayed .dot {
    color: #d29922;
  }
  .live-disconnected .dot {
    color: #f85149;
  }
  .live-catchup,
  .live-frozen {
    color: #e3b341;
  }
  .live-catchup .dot,
  .live-frozen .dot {
    color: #e3b341;
  }
  .bt-legend {
    position: absolute;
    z-index: 3;
    top: 6px;
    left: 8px;
    max-width: calc(100% - 90px);
    display: flex;
    flex-wrap: wrap;
    gap: 4px 6px;
    align-items: center;
    padding: 2px 6px;
    background: rgba(15, 18, 23, 0.82);
    border: 1px solid #222934;
    font:
      12px/1.5 ui-monospace,
      Menlo,
      monospace;
    pointer-events: none;
  }
  .bt-legend button {
    pointer-events: auto;
    height: 20px;
    padding: 0 6px;
  }
  .bt-legend .bt-info {
    pointer-events: auto;
    cursor: help;
  }
  .bt-legend .cov {
    color: #b3bac4;
  }
  .muted {
    color: #8b949e;
  }
  .banner {
    position: absolute;
    z-index: 5;
    top: 8px;
    left: 50%;
    transform: translateX(-50%);
    max-width: 80%;
    padding: 6px 12px;
    background: #3b1d1d;
    border: 1px solid #ef5350;
    color: #ffd7d5;
    font-weight: 600;
  }
  .live-warn {
    position: absolute;
    z-index: 4;
    bottom: 34px;
    left: 8px;
    padding: 3px 8px;
    background: rgba(59, 45, 10, 0.92);
    border: 1px solid #e3b341;
    color: #f8e3a1;
    font:
      12px/1.5 ui-monospace,
      Menlo,
      monospace;
  }
  .dismiss {
    height: auto;
    padding: 0 4px;
  }
  .ftip {
    position: absolute;
    z-index: 6;
    top: 0;
    left: 0;
    max-width: min(380px, 70%);
    padding: 4px 8px;
    background: rgba(18, 22, 29, 0.94);
    border: 1px solid #3a4452;
    border-radius: 3px;
    color: #e6edf3;
    font:
      12px/1.45 ui-monospace,
      Menlo,
      monospace;
    white-space: normal;
    pointer-events: none;
    visibility: hidden;
    will-change: transform;
  }
  .ftip.show {
    visibility: visible;
  }
  .loading {
    position: absolute;
    z-index: 3;
    top: 45%;
    left: 50%;
    transform: translate(-50%, -50%);
    padding: 6px 14px;
    color: #8b949e;
    background: rgba(15, 18, 23, 0.85);
    border: 1px solid #222934;
    pointer-events: none;
  }
  /* Logo der Bibliothek: liegt die Volumenfläche unten, oben links statt unten links über den Balken
     (Klasse vom Controller; dort ist oben ein freier Rand) */
  .chart:global(.ofb-logo-top) :global(a#tv-attr-logo) {
    top: 6px;
    bottom: auto;
  }
  .go-live {
    position: absolute;
    z-index: 4;
    right: 76px;
    height: auto;
    padding: 2px 10px;
    background: #2a3a55;
    border-color: #3d5a88;
  }
  .select-hint {
    position: absolute;
    z-index: 5;
    top: 34px;
    left: 50%;
    transform: translateX(-50%);
    padding: 3px 10px;
    background: rgba(22, 34, 56, 0.92);
    border: 1px solid #5b8ad6;
    color: #e6edf3;
    pointer-events: none;
  }
  .summary {
    pointer-events: none; /* Crosshair, Pannen und Auswahlklicks gehen durch die Karte */
    position: absolute;
    z-index: 5;
    top: 34px;
    right: 80px;
    max-width: min(440px, 60%);
    display: flex;
    flex-wrap: wrap;
    gap: 2px 12px;
    padding: 4px 8px;
    background: rgba(15, 18, 23, 0.92);
    border: 1px solid #2f3a4a;
    border-radius: 3px;
    font:
      12px/1.5 ui-monospace,
      Menlo,
      monospace;
  }
  .summary-head {
    flex-basis: 100%;
    display: flex;
    gap: 8px;
    align-items: baseline;
  }
  .summary-head .dismiss {
    pointer-events: auto;
    margin-left: auto;
  }
  .buy {
    color: #26a69a;
  }
  .sell {
    color: #ef5350;
  }
  .poc {
    color: #f2c94c;
  }
  .hint {
    color: #f2c94c;
  }
  .err {
    color: #ef5350;
  }
</style>
