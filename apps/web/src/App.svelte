<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { APP_TITLE, CHARTS_ATTRIBUTION, CHARTS_URL } from './app-info.ts';
  import { ChartController, rowLabel, type LiveInfo, type Readout } from './lib/controller.ts';
  import { chartKeyAction } from './lib/chart-keys.ts';
  import { exactDecimal } from './lib/format.ts';
  import type { ColorMode, ColorScope, FootprintType, SymbolInfo } from './lib/types.ts';
  import type { ProfileReadout, RangeSummary } from './lib/profile/layer.ts';
  import {
    chartStyleOf,
    chartStylePatch,
    footprintParamsQuery,
    parseFootprintParams,
    type ChartStyle,
    type FootprintOptions,
  } from './lib/footprint-options.ts';
  import {
    dataStand,
    fmtDataStand,
    loadLegendOpen,
    loadTooltipOn,
    placeTip,
    storeLegendOpen,
    storeTooltipOn,
    type DataStand,
  } from './lib/ui-state.ts';
  import { STAT_ROWS, type StatRow } from './lib/stats-grid.ts';
  import { ApiClient } from './lib/api.ts';
  import {
    browserZoneName,
    parseZoneSetting,
    setDisplayZone,
    zoneLabel,
    zoneOf,
    zoneSettingQuery,
    type ZoneSetting,
  } from './lib/time-format.ts';
  import { TpoView, type TpoReadout } from './lib/tpo/view.ts';
  import {
    parseTpoParams,
    TPO_BLOCK_MINUTES,
    tpoParamsQuery,
    type TpoOptions,
  } from './lib/tpo/model.ts';
  import {
    parseProfileParams,
    profileParamsQuery,
    type ProfileMode,
    type ProfileParams,
    type ProfileView,
  } from './lib/profile/model.ts';
  import type { BigTradesReadout } from './lib/bigtrades/layer.ts';
  import {
    bigTradesParamsQuery,
    btLegendDetails,
    countNoun,
    fmtUsdtCompact,
    groupThousands,
    loadStoredMin,
    MAX_MIN_USDT,
    parseBigTradesParams,
    resolveThreshold,
    stepAfter,
    stepsWith,
    storeMin,
    thresholdSteps,
  } from './lib/bigtrades/model.ts';

  // Nur UI-Einstellungen sind reaktiv (KONZEPT §7.3); Chartdaten liegen im Controller.
  const params = new URLSearchParams(location.search);
  let sym = $state(params.get('sym') ?? 'BTCUSDT');
  // Zeitrahmen kommen aus /symbols (nur angebotene); bis dahin der aus der URL
  let tf = $state(params.get('tf') ?? '1m');
  let timeframes = $state.raw<string[]>([]);
  let dataTo = $state(0);
  // Zeitanzeige: Ortszeit (Standard) oder UTC (URL tz=utc); nur Anzeige, Daten bleiben UTC
  const tzInit = parseZoneSetting(params);
  setDisplayZone(tzInit);
  let tzSet = $state<ZoneSetting>(tzInit);
  const tzNow = $derived(zoneLabel(dataTo || Date.now(), zoneOf(tzSet)));
  const atParam = Number(params.get('at'));
  // Diagnosezeile: in der Entwicklung offen, sonst eingeklappt (für Fehlerberichte aufklappbar)
  let diagOpen = $state(import.meta.env.DEV || params.has('debug'));
  // Footprint-Typ, Marken, Stats-Grid (URL: type, fm, poc, dpoc, bva, imb*, sg, sgr)
  let fpo = $state<FootprintOptions>(parseFootprintParams(params));
  // Ansicht: Chart (Kerzen/Footprint) oder TPO (eigenes Canvas; URL view=tpo, tb, tib, ts, tvp, tr)
  const tpoInit = parseTpoParams(params);
  let view = $state<'chart' | 'tpo'>(tpoInit.view);
  let tpo = $state<TpoOptions>(tpoInit.tpo);
  let tro = $state.raw<TpoReadout | null>(null);
  let tpoView: TpoView | null = null;
  const type = $derived(fpo.type);
  // Zeilengröße: 'auto' oder Ticks (URL-Parameter r, z. B. r=50 = 5 USDT bei BTC)
  const rParam = params.get('r');
  // nur positive ganze Ticks; alles andere (z. B. r=0) = Auto
  let rMode = $state<string>(rParam && /^[1-9]\d*$/.test(rParam) ? rParam : 'auto');
  let colorMode = $state<ColorMode>('gradient');
  let colorScope = $state<ColorScope>('visible');
  let symbols = $state.raw<string[]>([]);
  let rOptions = $state.raw<number[]>([]);
  let symInfo = $state.raw<SymbolInfo | null>(null);
  let ro = $state.raw<Readout | null>(null);
  // Live-Anzeige (Zustand, laufende Kerze), 4×/s mit der Anzeige aufgefrischt
  let live = $state.raw<LiveInfo | null>(null);
  let error = $state('');
  // Volume-Profile-Einstellungen (URL: pm, pv, va, oh, pr, pe, pl, pf/pt)
  let prof = $state<ProfileParams>(parseProfileParams(params));
  let pro = $state.raw<ProfileReadout | null>(null);
  let summary = $state.raw<RangeSummary | null>(null);
  // Karte der Bereichszusammenfassung geschlossen (bis zum nächsten Bereich)
  let summaryHidden = $state(false);
  let profLadder = $state.raw<number[]>([]);
  // Big Trades (URL: bt=1, btmin=<USDT>; Schwelle zusätzlich je Symbol in localStorage)
  const btInit = parseBigTradesParams(params);
  let btOn = $state(btInit.on);
  let btMin = $state<number | null>(null);
  let bro = $state.raw<BigTradesReadout | null>(null);
  const btFloor = $derived(symInfo?.bigTrades?.minUsdt ?? null);
  const btSteps = $derived(
    btFloor === null ? [] : stepsWith(thresholdSteps(btFloor, ctlMaxMin()), btMin ?? btFloor),
  );

  let el: HTMLDivElement;
  // Hover-Text: höchstens einmal je Animation-Frame gesetzt (Controller bündelt per rAF). Eigene Zeile
  // fester Höhe (eine Zeile, Rest per Ellipse, voller Text im Tooltip): die Chart-Höhe ändert sich beim
  // Hovern nie (sonst sprang der Chart bei jedem Wechsel ein-/zweizeilig, UX-Review P1-1).
  let hover = $state('');
  // Datenstand der Statuszeile (nie in der Zukunft) und Sichtbarkeit des Live-Rands, 4×/s
  let stand = $state.raw<DataStand | null>(null);
  let atLiveEdge = $state(true);
  // Verlassen des Charts: letzter Hover-Text bleibt (abgeblendet), damit sein Tooltip erreichbar ist;
  // ersetzt beim nächsten Hover, geleert bei Symbol-/Zeitrahmen-/Ansichts-/Zonenwechsel
  let hoverStale = $state(false);
  // Ladehinweis: seit wann ohne Bars (ms) bzw. nach NO_DATA_MS „keine Daten"
  let loadSince = 0;
  let noData = $state(false);
  const NO_DATA_MS = 15_000;
  // Schwebender Tooltip am Zeiger (P1-1 b, P2-5): ein absolut positioniertes Element im Chart, das
  // das Layout nie verändert (pointer-events none, nur transform), höchstens einmal je Frame gesetzt;
  // abschaltbar (je Gerät gemerkt). Die Hover-Zeile darunter bleibt.
  let tipOn = $state(loadTooltipOn());
  let tipEl: HTMLDivElement | null = $state(null);
  let tipPtr: { x: number; y: number } | null = $state(null);
  let tipDrag = $state(false);
  const tipShow = $derived(tipOn && !!hover && !hoverStale && tipPtr !== null && !tipDrag);
  // Legende: standardmäßig eingeklappt, Zustand je Gerät gemerkt
  let legendOpen = $state(loadLegendOpen());
  const base = $derived(sym.replace(/USDT$/, ''));
  const style = $derived(chartStyleOf(fpo));
  let ready = $state(false);
  let ctl: ChartController | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let removeKey: (() => void) | null = null;

  onMount(() => {
    ctl = new ChartController(el);
    if (import.meta.env.DEV || params.has('debug')) {
      (window as unknown as { __of: ChartController }).__of = ctl;
    }
    ctl.setType(fpo.type);
    applyProfile();
    applyFootprint();
    ctl.onProfile = () => {
      readProfile();
      syncUrl();
    };
    ctl.profile.onChange = () => {
      summary = ctl?.profile.summary() ?? null;
    };
    // Esc bricht die Bereichsauswahl ab
    // H-7: Menüs (<details>) schließen bei Esc und Klick außerhalb
    const closeMenus = (except?: Element | null) => {
      for (const d of document.querySelectorAll('details.menu[open]'))
        if (d !== except) d.removeAttribute('open');
    };
    const onDown = (e: PointerEvent) =>
      closeMenus((e.target as Element | null)?.closest('details.menu') ?? null);
    window.addEventListener('pointerdown', onDown);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeMenus();
      // Chart-Tastatur (P3-3): Pfeile verschieben, +/− zoomen, Pos1/Ende; nie beim Tippen in Feldern,
      // Auswahllisten oder offenen Menüs, nie mit Strg/Cmd/Alt (chart-keys.ts)
      const t = e.target as HTMLElement | null;
      const act =
        view === 'chart' && ready && !e.defaultPrevented
          ? chartKeyAction({
              key: e.key,
              ctrlKey: e.ctrlKey,
              metaKey: e.metaKey,
              altKey: e.altKey,
              shiftKey: e.shiftKey,
              targetTag: t?.tagName ?? '',
              editable: !!t?.isContentEditable,
              inMenu: !!t?.closest?.('details.menu[open]'),
              // nur mit Fokus im Chart oder ohne Fokus (body); ein fokussierter Knopf behält seine Tasten
              chartFocus: !t || t === document.body || el.contains(t),
            })
          : null;
      if (act && ctl) {
        e.preventDefault();
        if (act.kind === 'pan') ctl.keyPan(act.dir, act.big);
        else if (act.kind === 'zoom') ctl.keyZoom(act.dir);
        else if (act.kind === 'start') ctl.goStart();
        else goLive();
      }
      if (e.key === 'Escape' && ctl?.profile.selecting) {
        ctl.profile.cancelSelect();
        pro = ctl.profile.readout();
      }
    };
    window.addEventListener('keydown', onKey);
    // Zeigerposition für den schwebenden Tooltip (passiv; Lage per rAF, nur transform)
    // Zeigerposition (Client-Koordinaten); umgerechnet und platziert wird im $effect unten
    const onMove = (e: PointerEvent) => {
      tipPtr = { x: e.clientX, y: e.clientY };
      tipDrag = e.buttons !== 0; // beim Ziehen (Pannen, Trenner) kein Tooltip
    };
    const onLeave = () => {
      tipPtr = null;
      if (tipEl) tipEl.style.transform = 'translate(0px, 0px)';
    };
    el.addEventListener('pointermove', onMove, { passive: true });
    el.addEventListener('pointerleave', onLeave, { passive: true });
    removeKey = () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onDown);
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerleave', onLeave);
      if (tipReq) cancelAnimationFrame(tipReq);
    };
    ctl.onHover = onHoverText;
    ctl.onSymbols = () => {
      refreshLists();
      // Untergrenze kann sich mit /symbols ändern: Schwelle nie darunter (Wert sonst unverändert)
      // Big Trades für das Symbol neu verfügbar oder entfallen: Schwelle neu bestimmen
      if ((btFloor === null) !== (btMin === null)) resolveBt(sym, false);
      else if (btFloor !== null && btMin !== null && btMin < btFloor) setBtMin(btFloor);
    };
    ctl.bigTrades.onChange = () => {
      if (ctl) bro = ctl.bigTrades.readout();
    };
    // Start; ist die API (noch) nicht erreichbar, sichtbar melden und alle 10 s erneut versuchen
    const start = (): void => {
      if (!ctl) return;
      ctl
        .init(
          sym,
          tf,
          rMode === 'auto' ? 'auto' : Number(rMode),
          params.has('at') ? atParam : undefined, // Prüfung/Klemmung in parseAt
        )
        .then(() => {
          error = '';
          sym = ctl!.readout().sym;
          tf = ctl!.readout().tf;
          refreshLists();
          // URL-Schwelle gilt für das Symbol der URL; sonst die gespeicherte des Symbols
          resolveBt(sym, !params.get('sym') || params.get('sym') === sym);
          ready = true;
          // Bereich aus der URL erst mit bekanntem Datenbereich setzen
          if (view === 'tpo') showTpo();
          if (prof.range && !ctl!.profile.range) {
            if (!ctl!.profile.setRange(prof.range, prof.rangeNote)) readProfile();
          }
          syncUrl();
        })
        .catch((e: unknown) => {
          error = `${e instanceof Error ? e.message : String(e)} – neuer Versuch in 10 s`;
          retryTimer = setTimeout(start, 10_000);
        });
    };
    start();
    // Anzeige höchstens 4×/s aktualisieren (keine Kopplung an Frames).
    timer = setInterval(() => {
      if (!ctl) return;
      ro = ctl.readout();
      live = ctl.liveInfo();
      if (tpoView) tro = tpoView.readout();
      pro = ctl.profile.readout();
      bro = ctl.bigTrades.readout();
      atLiveEdge = ctl.liveEdgeVisible();
      stand = dataStand({
        dataToMs: ctl.dataTo(),
        nowMs: Date.now(),
        lastTradeMs: view === 'chart' ? (live?.lastTradeMs ?? null) : null,
        evidenceEndMs: ctl.dataEvidenceMs(),
      });
      const waiting = view === 'chart' && !ro.blocked && !ro.error && ro.windowBars === 0;
      if (!waiting) loadSince = 0;
      else if (loadSince === 0) loadSince = Date.now();
      noData = waiting && Date.now() - loadSince > NO_DATA_MS;
      // Auswahl, URL und Controller konsistent halten: angezeigt wird das wirksame R
      const eff = ro.rAuto ? 'auto' : String(ro.R);
      if (ready && eff !== rMode && (ro.rAuto || rOptions.includes(ro.R))) {
        rMode = eff;
        syncUrl();
      }
    }, 250);
  });

  onDestroy(() => {
    tpoView?.destroy();
    if (timer) clearInterval(timer);
    if (retryTimer) clearTimeout(retryTimer);
    removeKey?.();
    ctl?.destroy();
  });

  /** Symbol-/Zeitrahmen-/R-Listen und Datenstand aus dem Controller (nach Start und Aktualisierung). */
  function refreshLists(): void {
    if (!ctl) return;
    symbols = ctl.symbols.map((s) => s.name);
    symInfo = ctl.symbols.find((s) => s.name === sym) ?? null;
    timeframes = ctl.timeframes();
    rOptions = ctl.availableR(tf);
    dataTo = ctl.dataTo();
    profLadder = ctl.profile.ladder();
  }

  /** UI-Zustand → Profilschicht. */
  function applyProfile(): void {
    if (!ctl) return;
    const p = ctl.profile;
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
    pro = p.readout();
    summary = p.summary();
  }
  /** Profilschicht → UI-Zustand (nach Bereichsauswahl im Chart). */
  function readProfile(): void {
    if (!ctl) return;
    const p = ctl.profile;
    // neuer Bereich gewählt: Karte wieder zeigen (an die Aktion gekoppelt, nicht an den Text)
    if (p.range && (p.range[0] !== prof.range?.[0] || p.range[1] !== prof.range?.[1]))
      summaryHidden = false;
    prof = { ...prof, mode: p.mode, range: p.range };
    pro = p.readout();
    summary = p.summary();
  }
  function setProf(patch: Partial<ProfileParams>): void {
    prof = { ...prof, ...patch };
    applyProfile();
    applyFootprint(); // VA % und Tagesgrenze gelten auch für Bar-VA und Stats-CVD
    if (tpoView) showTpo(); // Tagesgrenze und VA % gelten auch für TPO
    syncUrl();
  }
  /** TPO-Ansicht anlegen (beim ersten Umschalten) und mit den Einstellungen versorgen. */
  function showTpo(): void {
    if (!ctl || !ready) return;
    if (!tpoView) {
      tpoView = new TpoView(el, {
        api: new ApiClient(),
        sym: () => ctl?.symbols.find((s) => s.name === sym) ?? null,
        offsetH: () => prof.offsetH,
      });
      tpoView.onHover = onHoverText;
      tpoView.onChange = () => {
        if (tpoView) tro = tpoView.readout();
      };
      if (import.meta.env.DEV || params.has('debug'))
        (window as unknown as { __tpo: TpoView }).__tpo = tpoView;
      if (params.has('at') && Number.isFinite(atParam)) tpoView.centerOn(atParam * 1000);
    }
    tpoView.setOptions({ ...$state.snapshot(tpo), vaPct: prof.va } as TpoOptions);
    ctl.suspend(); // H-2: der verdeckte Chart lädt nichts, solange TPO sichtbar ist
  }
  /** Hover-Text von Chart/TPO: '' (Zeiger verlassen) lässt den letzten Text abgeblendet stehen. */
  function onHoverText(t: string): void {
    if (t) {
      hover = t;
      hoverStale = false;
    } else hoverStale = true;
  }
  // Lage des schwebenden Tooltips, je Frame gebündelt (rAF): Zeigerbewegungen und Textwechsel planen
  // höchstens eine Berechnung je Frame. Die Größe wird nur bei einem Textwechsel neu gemessen (im
  // Effekt nach dem DOM-Update); im Frame nur Chart-Rechteck, ggf. die Bereichskarte, dann transform.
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
  // Textwechsel: Größe einmal messen (DOM ist hier schon aktualisiert), dann im nächsten Frame setzen
  $effect(() => {
    void hover;
    const t = tipEl;
    if (!t || !tipOn) return;
    tipW = t.offsetWidth;
    tipH = t.offsetHeight;
    scheduleTip();
  });
  // Zeigerbewegung bzw. Ein-/Ausblenden: nur neu platzieren
  $effect(() => {
    void tipPtr;
    if (tipShow) scheduleTip();
  });
  function toggleTip(): void {
    tipOn = !tipOn;
    storeTooltipOn(tipOn);
  }
  /** Nach Symbol-/Zeitrahmen-/Ansichtswechsel: Hover leeren, Live-Knopf und Ladezustand sofort neu. */
  function seriesChanged(): void {
    hover = '';
    hoverStale = false;
    loadSince = 0;
    noData = false;
    if (ctl) {
      ro = ctl.readout();
      atLiveEdge = ctl.liveEdgeVisible();
    }
  }
  function setView(v: 'chart' | 'tpo'): void {
    view = v;
    if (v === 'tpo') showTpo();
    else {
      tpoView?.destroy();
      tpoView = null;
      tro = null;
      ctl?.resume(); // vorgemerkten Symbolwechsel anwenden, Bedarf neu
      refreshLists();
    }
    seriesChanged();
    syncUrl();
  }
  function setTpo(patch: Partial<TpoOptions>): void {
    tpo = { ...tpo, ...patch };
    showTpo();
    syncUrl();
  }
  function applyFootprint(): void {
    if (!ctl) return;
    ctl.setFootprintOptions($state.snapshot(fpo) as FootprintOptions, prof.va);
    ctl.refreshStats();
  }
  function setFp(patch: Partial<FootprintOptions>): void {
    fpo = { ...fpo, ...patch };
    applyFootprint();
    syncUrl();
  }
  function setImb(patch: Partial<FootprintOptions['imb']>): void {
    setFp({ imb: { ...fpo.imb, ...patch } });
  }
  function toggleStatRow(r: StatRow): void {
    const has = fpo.statsRows.includes(r);
    const rows = STAT_ROWS.map((x) => x.id).filter((x) =>
      x === r ? !has : fpo.statsRows.includes(x),
    );
    if (rows.length > 0) setFp({ statsRows: rows });
  }
  const TYPES: [FootprintType, string, string][] = [
    ['delta', 'Delta', 'Footprint: Delta (Ask − Bid) je Preiszeile'],
    ['bidask', 'Bid×Ask', 'Footprint: Bid links, Ask rechts je Preiszeile'],
    ['volume', 'Volumen', 'Footprint: Volumen (Bid + Ask) je Preiszeile'],
    ['deltavol', 'Δ + Vol', 'Footprint: Delta links, Volumen rechts je Preiszeile'],
  ];
  const RATIOS = [150, 200, 250, 300, 400, 500];
  const MINDIFF_BASE = [0, 0.1, 0.5, 1, 5, 10];
  // H-8: Werte aus der URL, die nicht in der Liste stehen, als eigene Option zeigen
  const withValue = (list: number[], v: number) =>
    list.includes(v) ? list : [...list, v].sort((a, b) => a - b);
  const ratioOptions = $derived(withValue(RATIOS, fpo.imb.ratio));
  const minDiffOptions = $derived(
    withValue(
      MINDIFF_BASE.map((m) => Math.round(m * 10 ** (symInfo?.qtyDecimals ?? 3))),
      fpo.imb.minDiff,
    ),
  );
  const stackOptions = $derived(withValue([2, 3, 4, 5, 6], fpo.imb.stack));

  function ctlMaxMin(): number {
    return ctl?.bigTradesMaxMin ?? MAX_MIN_USDT;
  }
  /** Schwelle für ein Symbol bestimmen: URL (nur beim Start), sonst gespeichert, sonst Untergrenze. */
  function resolveBt(name: string, preferUrl: boolean): void {
    const info = ctl?.symbols.find((s) => s.name === name);
    const floor = info?.bigTrades?.minUsdt ?? null;
    if (floor === null) btMin = null;
    else {
      const raw = preferUrl && btInit.min !== null ? btInit.min : loadStoredMin(name);
      btMin = resolveThreshold(raw, floor, ctlMaxMin());
    }
    applyBt();
  }
  function applyBt(): void {
    if (!ctl) return;
    ctl.bigTrades.enabled = btOn;
    ctl.bigTrades.minUsdt = btMin;
    ctl.bigTrades.changed();
    bro = ctl.bigTrades.readout();
  }
  function setBtMin(v: number): void {
    if (btFloor === null) return;
    btMin = resolveThreshold(v, btFloor, ctlMaxMin());
    storeMin(sym, btMin);
    applyBt();
    syncUrl();
  }
  function toggleBt(): void {
    btOn = !btOn;
    applyBt();
    syncUrl();
  }

  function syncUrl(): void {
    const bt = bigTradesParamsQuery(
      { on: btOn, min: ready ? btMin : (btMin ?? btInit.min) },
      btFloor,
    );
    const q = `?sym=${encodeURIComponent(sym)}&tf=${tf}&type=${type}&r=${rMode}${footprintParamsQuery(fpo)}${profileParamsQuery(prof)}${bt}${tpoParamsQuery(view, tpo)}${zoneSettingQuery(tzSet)}${params.has('debug') ? '&debug' : ''}`;
    history.replaceState(null, '', q);
    document.title = `${sym} ${tf} · ${APP_TITLE}`;
  }

  /** Tooltip des Datenstands: was gezeigt wird und das (tagesgenaue) Datenende des Servers. */
  const standTitle = (d: DataStand, to: number) =>
    `${d.kind === 'trade' ? 'Zeit des letzten Live-Trades' : d.kind === 'minute' ? 'Letzte belegte volle Minute (geladene Bars bzw. Live-Strom)' : 'Kein minutengenauer Beleg (Live getrennt, Ansicht in der Historie) – nur der Tag'} · Server-Datenende tagesgenau: ${new Date(to).toISOString().slice(0, 10)} (UTC, exklusiv)`;

  function goLive(): void {
    if (view !== 'chart' || !ready) return;
    ctl?.goLive();
    if (ctl) atLiveEdge = ctl.liveEdgeVisible();
  }
  function toggleLegend(): void {
    legendOpen = !legendOpen;
    storeLegendOpen(legendOpen);
  }

  function toggleZone(): void {
    tzSet = tzSet === 'local' ? 'utc' : 'local';
    setDisplayZone(tzSet);
    ctl?.applyTimeZone();
    if (ctl) summary = ctl.profile.summary();
    tpoView?.schedule();
    hover = '';
    syncUrl();
  }

  function chooseTf(v: string): void {
    if (!ready) return; // H3: vor init() keine Umschaltung
    tf = v;
    ctl?.setTimeframe(v); // manuelles R bleibt, falls für v verfügbar (sonst nächstes, mit Hinweis)
    rOptions = ctl?.availableR(v) ?? [];
    seriesChanged();
    syncUrl();
  }
  function chooseSym(v: string): void {
    if (!ready) return;
    sym = v;
    ctl?.setSymbol(v);
    if (ctl) tf = ctl.readout().tf;
    readProfile(); // Bereich gehört zum alten Symbol
    tpoView?.reset();
    prof = { ...prof, R: null };
    if (ctl) ctl.profile.manualR = null;
    refreshLists();
    resolveBt(v, false);
    seriesChanged();
    syncUrl();
  }
  /** Auswahl „Kerzen | Delta | …": immer genau eine aktiv; Kerzen merkt den Typ (URL type, fp=0). */
  function chooseStyle(v: ChartStyle): void {
    if (v === style) return;
    setFp(chartStylePatch(v));
  }
  function chooseR(v: string): void {
    if (!ready) return;
    rMode = v;
    ctl?.setRowMode(v === 'auto' ? 'auto' : Number(v));
    syncUrl();
  }
  const label = (r: number) => (symInfo ? rowLabel(r, symInfo) : `${r} Ticks`);
  const MODES: [ProfileMode, string][] = [
    ['off', 'aus'],
    ['daily', 'Tage'],
    ['range', 'Bereich'],
    ['both', 'Tage + Bereich'],
  ];
  // Beschriftung der Profilansichten; sichtbar unter dem Gruppenetikett „Profil" (das Delta des
  // Footprints steht in der Gruppe „Darstellung" – zwei gleich beschriftete Knöpfe ohne Bezug, P1-3)
  const VIEWS: [ProfileView, string, string][] = [
    ['total', 'Gesamt', 'Volumen je Preiszeile (Bid + Ask)'],
    ['buysell', 'Bid/Ask', 'Bid (rot) links, Ask (grün) rechts je Preiszeile'],
    ['delta', 'Delta', 'Delta (Ask − Bid) je Preiszeile, grün/rot nach Vorzeichen'],
  ];
  const modeLabel = (m: ProfileMode) => MODES.find(([k]) => k === m)?.[1] ?? m;
  // −11…+12: −12 und +12 ergäben dieselben Tagesgrenzen (12:00 UTC)
  const OFFSETS = Array.from({ length: 24 }, (_, i) => i - 11);
  /** Sitzungsbeginn: UTC-Zeit, in Ortszeit zusätzlich die Uhrzeit der Anzeigezone (heute). */
  function offsetLabel(o: number): string {
    const utc = `${String((o + 24) % 24).padStart(2, '0')}:00 UTC`;
    if (tzSet === 'utc') return utc;
    const d = new Date();
    const ms = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), (o + 24) % 24);
    const local = new Date(ms).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
    return `${utc} (${local} Ortszeit)`;
  }
  const statRowTitle = (r: (typeof STAT_ROWS)[number]) =>
    `${r.title}${r.column ? ` · API-Spalte ${r.column}` : ''}`;
  function startSelect(): void {
    if (!ctl || !ready) return;
    if (ctl.profile.selecting) ctl.profile.cancelSelect();
    else ctl.profile.startSelect();
    pro = ctl.profile.readout();
  }
  function dismissProfileError(): void {
    ctl?.profile.dismissError();
    if (ctl) pro = ctl.profile.readout();
  }
  function clearRange(): void {
    ctl?.profile.clearRange();
    readProfile();
    syncUrl();
  }
</script>

<main>
  <header class="toolbar">
    <span class="app-title" title={APP_TITLE}>{APP_TITLE}</span>
    {#if symbols.length > 1}
      <select
        class="sym-select"
        aria-label="Symbol"
        title="Symbol (Binance USDT-M Futures)"
        value={sym}
        onchange={(e) => chooseSym(e.currentTarget.value)}
      >
        {#each symbols as s (s)}<option value={s}>{s}</option>{/each}
      </select>
    {:else}
      <span class="sym">{sym}</span>
    {/if}
    {#if view === 'chart'}
      <!-- P3-8: Symbol mit Live-Preis statt großem App-Titel; Platz fest reserviert (kein Umbruch der
           Leiste, wenn der Preis erscheint/verschwindet oder Stellen dazukommen) -->
      <span
        class="hdr-price live-{live?.state ?? 'none'}"
        data-testid="hdr-price"
        title={live?.title ?? 'Live-Preis (noch nicht verbunden)'}
      >
        {live?.price || '–'} <span class="dot">●</span>
      </span>
    {/if}
    <div class="group" role="group" aria-label="Ansicht">
      <button
        class:active={view === 'chart'}
        aria-pressed={view === 'chart'}
        title="Chart: Kerzen/Footprint mit Volumenprofil, Stats und Big Trades"
        onclick={() => setView('chart')}
      >
        Chart
      </button>
      <button
        class:active={view === 'tpo'}
        aria-pressed={view === 'tpo'}
        title="TPO (Market Profile): eigene Ansicht, ein Profil je Tag"
        onclick={() => setView('tpo')}
      >
        TPO
      </button>
    </div>
    <div class="group" role="group" aria-label="Zeitanzeige">
      <button
        class="tz"
        data-testid="tz-toggle"
        title={tzSet === 'local'
          ? `Zeiten in Ortszeit (${browserZoneName()}, ${tzNow}) – klicken für UTC. Der Sitzungsbeginn (Profil ▾) ist in UTC festgelegt und wird in der Anzeigezone gezeigt.`
          : `Zeiten in UTC – klicken für Ortszeit (${browserZoneName()})`}
        onclick={toggleZone}
      >
        Zeit: {tzSet === 'local' ? `Ortszeit ${tzNow}` : 'UTC'}
      </button>
    </div>
    {#if view === 'chart'}
      <div class="group" role="group" aria-label="Zeitrahmen">
        {#each timeframes as t (t)}
          <button
            class:active={tf === t}
            aria-pressed={tf === t}
            title={`Zeitrahmen ${t} (Bar-Dauer)`}
            onclick={() => chooseTf(t)}
          >
            {t}
          </button>
        {/each}
      </div>
      <!-- Eine Auswahl (P1-4): genau eine Darstellung aktiv; Kerzen = Footprint aus, Typ bleibt gemerkt -->
      <span class="glabel" aria-hidden="true">Darstellung</span>
      <div class="group" role="group" aria-label="Darstellung">
        <button
          class:active={style === 'candles'}
          aria-pressed={style === 'candles'}
          data-testid="style-candles"
          title="Nur OHLC-Kerzen in jeder Zoomstufe (Footprint aus, keine Kachel-Anfragen); Profil und Stats bleiben"
          onclick={() => chooseStyle('candles')}
        >
          Kerzen
        </button>
        {#each TYPES as [t, l, tip] (t)}
          <button
            class:active={style === t}
            aria-pressed={style === t}
            data-testid={`style-${t}`}
            title={tip}
            onclick={() => chooseStyle(t)}
          >
            {l}
          </button>
        {/each}
      </div>
      <select
        aria-label="Zeilengröße"
        title="Zeilengröße des Footprints"
        value={rMode}
        onchange={(e) => chooseR(e.currentTarget.value)}
      >
        <option value="auto">R auto{ro && ro.rAuto ? ` (${ro.rLabel})` : ''}</option>
        {#each rOptions as r (r)}<option value={String(r)}>R {label(r)}</option>{/each}
      </select>
      <span class="glabel" aria-hidden="true">Ebenen</span>
      <div class="group" role="group" aria-label="Ebenen">
        <button
          class="toggle"
          class:active={fpo.imbalance}
          aria-pressed={fpo.imbalance}
          title="Imbalances (Markierung am Zellrand) und Stacked Imbalances (Zone, nach rechts projiziert)"
          onclick={() => setFp({ imbalance: !fpo.imbalance })}
        >
          Imbalance
        </button>
        <button
          class="toggle"
          class:active={fpo.stats}
          aria-pressed={fpo.stats}
          title="Stats-Grid unter dem Chart (an den Bars ausgerichtet)"
          onclick={() => setFp({ stats: !fpo.stats })}
        >
          Stats
        </button>
        <details class="menu">
          <summary
            title="Einstellungen: Footprint-Marken, Farbe, Imbalance-Parameter und Stats-Zeilen"
          >
            Footprint ▾
          </summary>
          <div class="panel">
            <b>Footprint-Marken</b>
            <div class="group" role="group" aria-label="Marken je Bar">
              <button
                class="toggle"
                class:active={fpo.mode === 'profile'}
                aria-pressed={fpo.mode === 'profile'}
                title="Profil im Footprint: Balken je Zeile (Länge ∝ Wert / Maximum im Bar) statt gefärbter Box"
                onclick={() => setFp({ mode: fpo.mode === 'profile' ? 'box' : 'profile' })}
              >
                Balken
              </button>
              <button
                class="toggle"
                class:active={fpo.poc}
                aria-pressed={fpo.poc}
                title="POC je Bar (gelber Rahmen)"
                onclick={() => setFp({ poc: !fpo.poc })}
              >
                POC
              </button>
              <button
                class="toggle"
                class:active={fpo.deltaPoc}
                aria-pressed={fpo.deltaPoc}
                title="Delta-POC je Bar: Zeile mit größtem |Delta|, Rahmen türkis (+) bzw. orange (−)"
                onclick={() => setFp({ deltaPoc: !fpo.deltaPoc })}
              >
                Δ-POC
              </button>
              <button
                class="toggle"
                class:active={fpo.barVa}
                aria-pressed={fpo.barVa}
                title="Value Area je Bar (VA-% wie beim Profil) als schmaler Balken links der Spalte (ab 12 px Bar-Abstand)"
                onclick={() => setFp({ barVa: !fpo.barVa })}
              >
                Bar-VA
              </button>
            </div>
            <label>
              Farbe
              <select
                aria-label="Farbmodus"
                title="Färbung der Footprint-Zellen"
                value={colorMode}
                onchange={(e) => {
                  colorMode = e.currentTarget.value as ColorMode;
                  ctl?.setColorMode(colorMode);
                }}
              >
                <option value="gradient">Verlauf</option>
                <option value="fixed">fest</option>
                <option value="off">aus</option>
              </select>
              <select
                aria-label="Farbbereich"
                title="Bezug der Färbung: sichtbarer Bereich oder je Bar"
                value={colorScope}
                onchange={(e) => {
                  colorScope = e.currentTarget.value as ColorScope;
                  ctl?.setColorScope(colorScope);
                }}
              >
                <option value="visible">sichtbar</option>
                <option value="bar">je Bar</option>
              </select>
            </label>
            <b>Imbalance</b>
            <label>
              Faktor
              <select
                aria-label="Imbalance-Faktor"
                title="Imbalance ab diesem Verhältnis Ask : Bid (diagonal)"
                value={String(fpo.imb.ratio)}
                onchange={(e) => setImb({ ratio: Number(e.currentTarget.value) })}
              >
                {#each ratioOptions as r (r)}<option value={String(r)}>{r} %</option>{/each}
              </select>
            </label>
            <label>
              Mindestdifferenz
              <select
                aria-label="Imbalance-Mindestdifferenz"
                title="Mindestdifferenz Ask − Bid für eine Imbalance"
                value={String(fpo.imb.minDiff)}
                onchange={(e) => setImb({ minDiff: Number(e.currentTarget.value) })}
              >
                {#each minDiffOptions as m (m)}<option value={String(m)}>
                    {exactDecimal(m, symInfo?.qtyDecimals ?? 3)}
                    {sym.replace(/USDT$/, '')}
                  </option>{/each}
              </select>
            </label>
            <label>
              Stacked Imbalance ab
              <select
                aria-label="Stacked-Länge"
                title="Stacked Imbalance ab so vielen aufeinanderfolgenden Zeilen"
                value={String(fpo.imb.stack)}
                onchange={(e) => setImb({ stack: Number(e.currentTarget.value) })}
              >
                {#each stackOptions as n (n)}<option value={String(n)}>{n} Zeilen</option>{/each}
              </select>
            </label>
            <label
              title="Auch eine Gegenseite ohne Volumen (0) zählt als Imbalance, wenn die Mindestdifferenz erreicht ist"
            >
              <input
                type="checkbox"
                checked={fpo.imb.includeZero}
                onchange={(e) => setImb({ includeZero: e.currentTarget.checked })}
              /> Gegenseite 0 zählt
            </label>
            <label
              title="Ask und Bid derselben Preiszeile vergleichen statt diagonal (Ask gegen Bid eine Zeile tiefer)"
            >
              <input
                type="checkbox"
                checked={fpo.imb.horizontal}
                onchange={(e) => setImb({ horizontal: e.currentTarget.checked })}
              /> horizontal (statt diagonal)
            </label>
            <b>Stats-Zeilen</b>
            <div class="stat-rows">
              {#each STAT_ROWS as r (r.id)}
                <!-- verständliche Bezeichnung; der API-Spaltenname nur im Tooltip (P2-2) -->
                <label title={statRowTitle(r)}>
                  <input
                    type="checkbox"
                    checked={fpo.statsRows.includes(r.id)}
                    onchange={() => toggleStatRow(r.id)}
                  />
                  {r.label}
                </label>
              {/each}
            </div>
          </div>
        </details>
      </div>
      <span class="glabel" aria-hidden="true">Profil</span>
      <div class="group" role="group" aria-label="Volumenprofil">
        {#each VIEWS as [v, t, tip] (v)}
          <button
            class:active={prof.mode !== 'off' && prof.view === v}
            aria-pressed={prof.mode !== 'off' && prof.view === v}
            aria-label={`Profil: ${t}`}
            title={prof.mode === 'off'
              ? `Volumenprofil einschalten (Tage), Ansicht ${t}: ${tip}`
              : `Volumenprofil, Ansicht ${t}: ${tip}`}
            onclick={() => setProf(prof.mode === 'off' ? { view: v, mode: 'daily' } : { view: v })}
          >
            {t}
          </button>
        {/each}
        <button
          class:active={pro?.selecting}
          aria-pressed={pro?.selecting ?? false}
          title={`Bereichsprofil: zwei Klicks in den Chart, Anfang und Ende (Bar-genau); Esc bricht ab. ${
            prof.mode === 'off'
              ? 'Das Profil zeigt danach nur den Bereich.'
              : prof.mode === 'daily'
                ? 'Das Profil zeigt danach Tage + Bereich.'
                : ''
          }`}
          onclick={startSelect}
        >
          {pro?.selecting ? 'Bereich … (Esc)' : 'Bereich'}
        </button>
        {#if prof.range}<button
            title="Bereichsprofil entfernen"
            aria-label="Bereichsprofil entfernen"
            onclick={clearRange}
          >
            ✕ Bereich
          </button>{/if}
        <details class="menu right">
          <!-- Modus sichtbar: „Bereich" erweitert ihn (Tage → Tage + Bereich), nie stillschweigend -->
          <summary
            data-testid="profile-menu"
            title="Volumenprofil: Sitzungen, Value Area, Sitzungsbeginn, Zeilenhöhe"
          >
            Profil: {modeLabel(prof.mode)} ▾
          </summary>
          <div class="panel">
            <select
              aria-label="Profilmodus"
              title="Tagesprofile, Bereichsprofil oder beides"
              value={prof.mode}
              onchange={(e) => setProf({ mode: e.currentTarget.value as ProfileMode })}
            >
              {#each MODES as [m, t] (m)}<option value={m}>Sitzungen: {t}</option>{/each}
            </select>
            <!-- Value Area: Schalter und Anteil in einer Zeile (P2-3) -->
            <div class="row">
              <button
                class="toggle"
                class:active={prof.showVa}
                aria-pressed={prof.showVa}
                title="Value Area anzeigen (Fläche + VAH/VAL)"
                onclick={() => setProf({ showVa: !prof.showVa })}
              >
                Value Area
              </button>
              <select
                aria-label="Value-Area-Anteil"
                title="Anteil des Volumens in der Value Area (gilt auch für TPO und Bar-VA)"
                value={String(prof.va)}
                onchange={(e) => setProf({ va: Number(e.currentTarget.value) })}
              >
                {#each [60, 68, 70, 80, 90] as v (v)}<option value={String(v)}>{v} %</option>{/each}
              </select>
            </div>
            <div class="group" role="group" aria-label="Profiloptionen">
              <button
                class="toggle"
                class:active={prof.extend}
                aria-pressed={prof.extend}
                title="POC/VAH/VAL nach rechts verlängern, bis der Preis sie erreicht (naked)"
                onclick={() => setProf({ extend: !prof.extend })}
              >
                POC/VA verlängern
              </button>
              <button
                class="toggle"
                class:active={prof.scale === 'common'}
                aria-pressed={prof.scale === 'common'}
                title="Tagesprofile: gemeinsame Skala über die sichtbaren Tage statt je Profil"
                onclick={() => setProf({ scale: prof.scale === 'common' ? 'profile' : 'common' })}
              >
                gemeinsame Skala
              </button>
            </div>
            <label>
              Sitzungsbeginn
              <select
                aria-label="Tagesbeginn (UTC-Offset in Stunden)"
                title="Sitzungsbeginn (gilt für Profil, TPO, Bar-VA und Stats-CVD)"
                value={String(prof.offsetH)}
                onchange={(e) => setProf({ offsetH: Number(e.currentTarget.value) })}
              >
                {#each OFFSETS as o (o)}<option value={String(o)}>
                    {offsetLabel(o)}
                  </option>{/each}
              </select>
            </label>
            <span class="hint-small">gilt für Profil, TPO, Bar-VA und Stats-CVD</span>
            <label>
              Zeilenhöhe
              <select
                aria-label="Profil-Zeilengröße"
                title="Preiszeile des Volumenprofils"
                value={prof.R === null ? 'auto' : String(prof.R)}
                onchange={(e) =>
                  setProf({
                    R: e.currentTarget.value === 'auto' ? null : Number(e.currentTarget.value),
                  })}
              >
                <option value="auto">
                  Auto{pro && pro.rAuto && pro.rLabel ? ` (${pro.rLabel})` : ''}
                </option>
                {#each profLadder as r (r)}<option value={String(r)}>{label(r)}</option>{/each}
              </select>
            </label>
          </div>
        </details>
      </div>
      <div class="group" role="group" aria-label="Big Trades">
        <button
          class="toggle"
          class:active={btOn}
          aria-pressed={btOn}
          data-testid="bt-toggle"
          disabled={!btOn && symInfo !== null && !symInfo.bigTrades}
          title={symInfo && !symInfo.bigTrades
            ? `Big Trades für ${sym} nicht verfügbar (keine Untergrenze)`
            : 'Big Trades: einzelne große Orders (Notional ≥ Schwelle) als Kreise an Bar-Zeit und VWAP; Größe wächst mit dem Notional, Rand ab 2,5× / 10× der Schwelle'}
          onclick={toggleBt}
        >
          Big Trades
        </button>
        {#if btOn && btFloor !== null && btMin !== null}
          <button
            title="Schwelle eine Stufe niedriger"
            aria-label="Schwelle niedriger"
            disabled={btMin <= btFloor}
            onclick={() => setBtMin(stepAfter(btSteps, btMin!, -1))}
          >
            −
          </button>
          <select
            aria-label="Big-Trades-Schwelle"
            data-testid="bt-min"
            title={`Schwelle in USDT (Notional der Order); nie unter der gespeicherten Untergrenze ${groupThousands(String(btFloor))} USDT`}
            value={String(btMin)}
            onchange={(e) => setBtMin(Number(e.currentTarget.value))}
          >
            {#each btSteps as v (v)}<option value={String(v)}>≥ {fmtUsdtCompact(v)}</option>{/each}
          </select>
          <button
            title="Schwelle eine Stufe höher"
            aria-label="Schwelle höher"
            disabled={btMin >= btSteps[btSteps.length - 1]!}
            onclick={() => setBtMin(stepAfter(btSteps, btMin!, 1))}
          >
            +
          </button>
        {/if}
      </div>
    {:else}
      <div class="group" role="group" aria-label="TPO">
        <button
          class="toggle"
          class:active={tpo.split}
          aria-pressed={tpo.split}
          title="Split: jeder Buchstabe in seiner eigenen Spalte (Spalte = Block)"
          onclick={() => setTpo({ split: !tpo.split })}
        >
          Split
        </button>
        <button
          class="toggle"
          class:active={tpo.volume}
          aria-pressed={tpo.volume}
          title="Volumenprofil rechts neben jedem TPO-Profil"
          onclick={() => setTpo({ volume: !tpo.volume })}
        >
          Volumen
        </button>
        <details class="menu">
          <summary title="TPO: Blockgröße, Initial Balance, Zeilengröße">TPO ▾</summary>
          <div class="panel">
            <label>
              Block
              <select
                aria-label="TPO-Blockgröße"
                title="Dauer eines TPO-Blocks (ein Buchstabe)"
                value={String(tpo.blockMin)}
                onchange={(e) => setTpo({ blockMin: Number(e.currentTarget.value) })}
              >
                {#each TPO_BLOCK_MINUTES as m (m)}<option value={String(m)}>
                    {m < 60 ? `${m} min` : `${m / 60} h`}
                  </option>{/each}
              </select>
            </label>
            <label>
              Initial Balance
              <select
                aria-label="Initial Balance (Minuten)"
                title="Dauer der Initial Balance ab Sitzungsbeginn"
                value={String(tpo.ibMin)}
                onchange={(e) => setTpo({ ibMin: Number(e.currentTarget.value) })}
              >
                {#each [30, 60, 90, 120] as m (m)}<option value={String(m)}>{m} min</option>{/each}
              </select>
            </label>
            <label>
              Zeilengröße
              <select
                aria-label="TPO-Zeilengröße"
                title="Preiszeile der TPO-Profile"
                value={tpo.R === null ? 'auto' : String(tpo.R)}
                onchange={(e) =>
                  setTpo({
                    R: e.currentTarget.value === 'auto' ? null : Number(e.currentTarget.value),
                  })}
              >
                <option value="auto">Auto{tro && tro.rAuto ? ` (${tro.rLabel})` : ''}</option>
                {#each profLadder as r (r)}<option value={String(r)}>{label(r)}</option>{/each}
              </select>
            </label>
            <span class="hint-small">
              Sitzungsbeginn und Value-Area-Anteil wie beim Volumenprofil (Profil ▾ in der
              Chart-Ansicht). Blöcke ohne Bars fehlen (Löcher); ein nur teilweise gefüllter Block
              (z. B. Loch 2026-10-27 00:02–00:30) ist aus den Quell-Bars nicht erkennbar und zählt
              mit den vorhandenen Trades.
            </span>
          </div>
        </details>
      </div>
    {/if}
  </header>

  <!-- fokussierbar: Tastaturbedienung (Pfeile, +/−, Pos1/Ende, Esc) auch ohne Mausklick erreichbar -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div
    class="chart"
    class:selecting={pro?.selecting}
    bind:this={el}
    tabindex="0"
    role="application"
    aria-label="Chart – Pfeiltasten verschieben, Plus/Minus zoomen, Pos1/Ende springen, Esc bricht ab"
  >
    {#if tipOn}
      <!-- schwebender Tooltip: absolut, ohne Einfluss auf das Layout, nie Ziel von Zeigerereignissen -->
      <div
        class="ftip"
        class:show={tipShow}
        bind:this={tipEl}
        data-testid="float-tip"
        aria-hidden="true"
      >
        {hover}
      </div>
    {/if}
    {#if !error && view === 'chart' && !ro?.error && !ro?.blocked && (!ready || !ro || ro.windowBars === 0)}
      <!-- Ladehinweis statt leerer Fläche (erstes Laden, Symbol-/Zeitrahmenwechsel); nach 15 s ohne
           Bars „noch keine Daten" – ohne Fehler wird weiter geladen, das sagt der Text auch -->
      <div class="loading" role="status" data-testid="loading">
        {noData ? `noch keine Daten für ${sym} ${tf} (lädt weiter …)` : `lädt ${sym} ${tf} …`}
      </div>
    {/if}
    {#if view === 'chart' && ready && !atLiveEdge}
      <!-- nur, wenn der Live-Rand nicht sichtbar ist; Bar-Abstand bleibt -->
      <button
        class="go-live"
        data-testid="go-live"
        title="Zum aktuellen Stand (rechter Rand) – Taste Ende; Pfeile verschieben, +/− zoomen, Pos1 = Datenanfang"
        aria-label="Zum aktuellen Stand"
        onclick={goLive}
      >
        aktuell »
      </button>
    {/if}
    {#if (ro && ro.blocked) || error}
      <!-- A: nicht zoombedingte Gründe ohne Footprint dauerhaft sichtbar -->
      <div class="banner" role="alert">{error || ro?.blocked}</div>
    {/if}
    {#if view === 'chart' && live && (live.state === 'catchup' || live.state === 'frozen')}
      <!-- Nachholen/Lücke bzw. eingefrorener Tag: deutlicher Hinweis, keine Live-Daten in der Lücke -->
      <div class="live-warn" role="status" data-testid="live-warn" title={live.title}>
        {live.state === 'catchup'
          ? 'Recorder holt nach – Live-Daten in der Lücke fehlen noch'
          : 'Laufender Tag eingefroren – keine Live-Daten'}
      </div>
    {/if}
    {#if pro?.selecting}
      <!-- Bereichsauswahl: Hinweis im Chart, Fadenkreuz-Cursor (P3-5) -->
      <div class="select-hint" role="status" data-testid="select-hint">
        Bereich: {pro.selectAnchored ? 'Ende' : 'Anfang'} anklicken · Esc bricht ab
      </div>
    {/if}
    {#if summary && !summaryHidden}
      <!-- Zusammenfassung als Karte im Chart: kein Layout-Sprung (P2-11), schließbar -->
      <div class="summary" data-testid="range-summary">
        <div class="summary-head">
          <b>Bereich</b>
          {summary.range}
          <button
            class="dismiss"
            title="Karte schließen (das Bereichsprofil bleibt; entfernen mit „✕ Bereich“)"
            aria-label="Zusammenfassung schließen"
            onclick={() => (summaryHidden = true)}
          >
            ✕
          </button>
        </div>
        {#if summary.loading}<span class="hint">wird geladen …</span>
        {:else}
          <span>Gesamt {summary.total}</span>
          <span class="buy">Ask (Käufer) {summary.buy}</span>
          <span class="sell">Bid (Verkäufer) {summary.sell}</span>
          <span>Delta {summary.delta}</span>
          <span class="poc">POC {summary.poc}</span>
          <span>VA {summary.va}</span>
          <span title="Notional / Volumen (Anzeige; exakt ist das Notional)">
            VWAP {summary.vwap}
          </span>
        {/if}
      </div>
    {/if}
    {#if view === 'chart' && btOn && bro}
      <!-- Legende Big Trades: Schwelle, Marker, Ausdünnung, Abdeckung (keine Daten ≠ keine Big Trades) -->
      <div class="bt-legend" data-testid="bt-legend">
        {#if !bro.available}
          <span class="hint">Big Trades für {sym} nicht verfügbar</span>
        {:else if bro.minUsdt !== null}
          <!-- Klartext, eine Zeile; Einzelheiten (Ausdünnung, Server-Auslassung) im Tooltip (P2-6) -->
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
            <!-- dezenter Hinweis statt Schraffur; die Schwelle ändert sich nur mit dem Klick -->
            <span class="muted">· dafür</span>
            <button
              class="bt-suggest"
              data-testid="bt-suggest"
              title="Vorschlag des Servers für diesen Ausschnitt; ändert die Schwelle erst mit diesem Klick"
              onclick={() => setBtMin(bro!.suggestMinUsdt!)}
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
  </div>

  <div class="hover" class:stale={hoverStale} data-testid="hover" title={hover}>{hover}</div>

  <footer class="readout" data-testid="readout">
    {#if error}<span class="err">{error}</span>{/if}
    {#if live && view === 'chart'}<span
        class="live live-{live.state}"
        data-testid="live-state"
        data-state={live.state}
        title={live.title}
      >
        <span class="dot">●</span>
        {live.label}{live.price ? ` · ${live.price}` : ''}{live.vol
          ? ` · V ${live.vol} · Δ ${live.delta}`
          : ''}
      </span>{/if}
    {#if stand && dataTo}<span
        class="datato"
        data-testid="data-stand"
        data-kind={stand.kind}
        title={standTitle(stand, dataTo)}
      >
        {fmtDataStand(stand, zoneOf(tzSet))}
      </span>{/if}
    <button
      class="diag-toggle"
      aria-pressed={tipOn}
      data-testid="tip-toggle"
      title="Werte unter dem Zeiger zusätzlich als schwebenden Tooltip am Zeiger zeigen (je Gerät gemerkt)"
      onclick={toggleTip}
    >
      {tipOn ? '☑' : '☐'} Tooltip
    </button>
    <button
      class="diag-toggle"
      aria-expanded={legendOpen}
      data-testid="legend-toggle"
      title="Legende der aktuellen Ansicht ein-/ausklappen"
      onclick={toggleLegend}
    >
      {legendOpen ? '▾' : '▸'} Legende
    </button>
    <button
      class="diag-toggle diag-btn"
      aria-expanded={diagOpen}
      title="Technische Details (Zeilengröße, Detailstufe, Anfragen) ein-/ausklappen"
      onclick={() => (diagOpen = !diagOpen)}
    >
      {diagOpen ? '▾' : '▸'} Diagnose
    </button>
    {#if view === 'tpo' && tro}
      <span class="compact" data-k="tpo">
        TPO · Bars {tro.tf} · Zeile {tro.rLabel}{tro.rAuto ? ' (auto)' : ''} · {tro.lod ===
        'letters'
          ? 'Buchstaben'
          : 'Blöcke'} · {tro.daysVisible}
        {tro.daysVisible === 1 ? 'Tag' : 'Tage'} sichtbar · Requests {tro.requests}
        {#if tro.note}<span class="hint">· {tro.note}</span>{/if}
        {#if tro.error}<span class="err">· {tro.error}</span>{/if}
      </span>
    {:else if ro && !diagOpen}
      <span class="compact">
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
    {#if ro && diagOpen}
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
    {#if legendOpen}
      <span class="legend" data-testid="legend">
        {#if view === 'tpo'}
          TPO: Buchstaben = Blöcke ab Sitzungsbeginn (A = erster Block), Farbe früh (blau) → spät
          (orange) · gelber Rahmen = POC · helle Linien = VAH/VAL ({prof.va} %) · türkiser Balken links
          = Initial Balance · oranger Strich rechts = Single Prints · violett gestrichelt = Poor High/Low
          · heller Strich links = Open, roter Strich rechts = Close{tpo.volume
            ? ' · Volumenprofil rechts: Bid (rot) links, Ask (grün) rechts'
            : ''} · Blöcke ohne Bars fehlen (Löcher)
        {:else}
          Mengen in Basiswährung ({base}){fpo.footprint
            ? ' · Delta = Ask − Bid · Bid×Ask: Bid links, Ask rechts · Δ + Vol: Delta links, Volumen (blau) rechts · gelber Rahmen = POC · türkis/orange Rahmen = Δ-POC (+/−)'
            : ' · Kerzen: OHLC, Footprint aus'}{fpo.footprint && fpo.imbalance
            ? ' · Imbalance: grüner Strich rechts = Ask dominiert (diagonal gegen Bid eine Zeile tiefer), roter Strich links = Bid dominiert, breit + Fläche = Stacked (nach rechts bis zur Berührung)'
            : ''}{fpo.footprint && fpo.barVa ? ' · Bar-VA: Balken links der Spalte' : ''}{fpo.stats
            ? ' · Stats: Minuten ohne Trades fehlen in den Daten (z. B. Loch 2026-10-27): der Tages-CVD summiert die vorhandenen Bars, „–" nach einem fehlenden Datenabschnitt bzw. wenn die Tagesgrenze nicht auf einer Bar-Grenze liegt'
            : ''}{prof.mode !== 'off'
            ? ` · Profil: Bid (rot) links, Ask (grün) rechts; Delta grün/rot nach Vorzeichen; gelbe Linie = POC, graue Linien = VAH/VAL; Skala ${prof.scale === 'common' ? 'gemeinsam über die sichtbaren Tage' : 'je Profil (längster Balken = größte Zeile des Tages)'}`
            : ''}
        {/if}
      </span>
    {/if}
    <a class="attr" href={CHARTS_URL} rel="noreferrer">{CHARTS_ATTRIBUTION}</a>
  </footer>
</main>

<style>
  :global(html, body) {
    margin: 0;
    height: 100%;
    background: #0f1217;
    color: #c9d1d9;
    font:
      13px/1.4 system-ui,
      sans-serif;
  }
  :global(#app) {
    height: 100%;
  }
  main {
    display: flex;
    flex-direction: column;
    height: 100%;
  }
  .toolbar {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    align-items: center;
    padding: 6px 10px;
    border-bottom: 1px solid #222934;
  }
  .group {
    display: inline-flex;
  }
  button,
  select {
    background: #171c24;
    color: inherit;
    border: 1px solid #2a313c;
    padding: 3px 8px;
    font: inherit;
  }
  button,
  select,
  .menu summary {
    border-radius: 3px;
  }
  button:not(:disabled),
  .menu summary {
    cursor: pointer;
  }
  button:not(:disabled):hover,
  .menu summary:hover {
    border-color: #4a5566;
  }
  /* aktiv deutlich vom Normalzustand unterscheidbar (P2-12): hellerer Grund, blaue Unterkante,
     weiße Schrift; Schalter (an/aus) zusätzlich mit Häkchen */
  button.active {
    background: #2d4a75;
    border-color: #5b8ad6;
    color: #fff;
    box-shadow: inset 0 -2px 0 #79b8ff;
  }
  button.toggle.active::before {
    content: '✓ ';
  }
  /* sichtbarer Fokusring auf dunklem Grund (P3-3), nur bei Tastaturbedienung */
  :global(:focus-visible) {
    outline: 2px solid #79c0ff;
    outline-offset: 1px;
  }
  .chart:focus-visible {
    outline-offset: -2px;
  }
  .glabel {
    margin-right: -6px;
    color: #8b949e;
    font-size: 10px;
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .app-title {
    color: #8b949e;
    font-size: 11px;
  }
  .hdr-price {
    display: inline-block;
    min-width: 11ch;
    white-space: nowrap;
    text-align: right;
    font:
      600 13px/1.4 ui-monospace,
      Menlo,
      monospace;
  }
  .hdr-price .dot {
    font-size: 10px;
    color: #6e7681;
  }
  .hdr-price.live-live .dot {
    color: #3fb950;
  }
  .hdr-price.live-delayed .dot {
    color: #d29922;
  }
  .hdr-price.live-disconnected .dot {
    color: #f85149;
  }
  .row {
    display: flex;
    gap: 6px;
    align-items: center;
  }
  .stat-rows {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 2px 10px;
  }
  .chart :global(.tpo-canvas) {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    z-index: 4;
    touch-action: none;
  }
  .hint-small {
    color: #8b949e;
    font-size: 11px;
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
  button:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }
  .chart {
    flex: 1;
    min-height: 0;
    position: relative;
    /* nichts im Chart (z. B. ein versteckter Tooltip) erzeugt Überlauf/Scrollbalken */
    overflow: hidden;
  }
  .readout {
    display: flex;
    flex-wrap: wrap;
    gap: 14px;
    padding: 4px 10px;
    border-top: 1px solid #222934;
    font:
      12px/1.5 ui-monospace,
      Menlo,
      monospace;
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
  .sym {
    font-weight: 600;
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
  .sym-select {
    max-width: 9.5em;
  }
  .diag-toggle {
    padding: 0 6px;
    font: inherit;
  }
  .dismiss {
    padding: 0 4px;
    font: inherit;
  }
  .legend {
    flex-basis: 100%;
    color: #8b949e;
  }
  /* Hover-Zeile: feste Höhe, eine Zeile, Rest per Ellipse (voller Text im Tooltip) – die Chart-Höhe
     hängt nie vom Hover-Text ab */
  .hover {
    flex: none;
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
  .hover.stale {
    color: #8b949e;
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
  .go-live {
    position: absolute;
    z-index: 4;
    right: 76px;
    bottom: 34px;
    padding: 2px 10px;
    background: #2a3a55;
    border-color: #3d5a88;
    border-radius: 3px;
    cursor: pointer;
  }
  .menu {
    position: relative;
    display: inline-block;
  }
  .menu.right .panel {
    left: auto;
    right: 0;
  }
  .menu .panel button {
    white-space: nowrap;
  }
  .menu summary {
    list-style: none;
    cursor: pointer;
    background: #171c24;
    border: 1px solid #2a313c;
    padding: 3px 6px;
  }
  .menu summary::-webkit-details-marker {
    display: none;
  }
  .menu .panel {
    position: absolute;
    z-index: 10;
    top: 100%;
    left: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 280px;
    max-height: calc(100vh - 120px);
    overflow-y: auto;
    padding: 8px;
    background: #12161d;
    border: 1px solid #2a313c;
  }
  .chart.selecting :global(canvas) {
    cursor: crosshair !important;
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
  .attr {
    margin-left: auto;
    order: 98;
    color: #8b949e;
  }
  /* Diagnose ganz rechts, nicht zwischen den Nutzerinformationen (P3-9) */
  .diag-btn {
    order: 99;
  }
</style>
