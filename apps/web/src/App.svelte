<script lang="ts">
  // App-Hülle: liest die URL einmal, hält den App-weiten Zustand, die geteilten Dienste und die Panels
  // und schreibt URL und Fenstertitel. Alles Chartbezogene steht in lib/panel/Panel.svelte (Zustand:
  // lib/panel-state.svelte.ts, URL-Codec: lib/url-state.ts).
  //
  // Split View (Etappe 6, lib/split.ts): bis zu zwei Panels nebeneinander (CSS-Grid, ziehbarer Teiler,
  // Anteil `sp`), Panel 0 ohne URL-Präfix, Panel 1 mit `b.`. Aktives Panel: Klick oder Fokus hinein
  // (Erfassungsphase, vor den Menüs); Tastatur, Fenstertitel und Vorrang der Abfragen gehören ihm.
  // Unter SPLIT_NARROW_PX Fensterbreite liegen beide übereinander, ein Umschalter zeigt eines (das
  // andere bleibt geladen, inert, Live stark gedrosselt). Kopplung (lib/coupling.ts): Fadenkreuz in der
  // Zeit (Standard an), Zeitbereich (Standard aus), beides je Gerät gemerkt.
  import './app.css';
  import { onDestroy, onMount } from 'svelte';
  import { APP_TITLE } from './app-info.ts';
  import { AppState } from './lib/app-state.svelte.ts';
  import { PanelState } from './lib/panel-state.svelte.ts';
  import { buildSearch, PANEL_PREFIX, parseAppUrl } from './lib/url-state.ts';
  import Panel from './lib/panel/Panel.svelte';
  import { DrawingStore } from './lib/drawings/store.svelte.ts';
  import { openBackend } from './lib/drawings/storage.ts';
  import { AppServices, type PanelServices } from './lib/services.ts';
  import { STATS_HEIGHT_KEY } from './lib/ui-state.ts';
  import {
    hasPrefixed,
    loadPref,
    loadStoredB,
    panelSlotOf,
    parseSplitUrl,
    rangeSyncReason,
    roundSp,
    SP_DEFAULT,
    SPLIT_NARROW_PX,
    SPLIT_RANGE_KEY,
    SPLIT_XHAIR_KEY,
    spFromKey,
    spFromPointer,
    splitQuery,
    storeB,
    storePref,
  } from './lib/split.ts';
  import { Coupler, mapSync, type SyncPoint } from './lib/coupling.ts';
  import type { SplitUi } from './lib/panel/actions.ts';

  const storage = (k: 'localStorage' | 'sessionStorage'): Storage | null => {
    try {
      return window[k];
    } catch {
      return null;
    }
  };
  const local = storage('localStorage');
  const session = storage('sessionStorage');

  const params = new URLSearchParams(location.search);
  const app = new AppState(parseAppUrl(params), import.meta.env.DEV);
  const sv = parseSplitUrl(params);
  const first = PanelState.fromSearch(params, PANEL_PREFIX.a);
  /** zweites Panel als Kopie (gleiches Symbol, gleiche Ansicht, gleicher Zeitrahmen, gleiche Ebenen) */
  const copyOf = (ps: PanelState) =>
    PanelState.fromSearch(new URLSearchParams(ps.query(PANEL_PREFIX.b)), PANEL_PREFIX.b);
  let panels = $state.raw<PanelState[]>(
    sv.split
      ? [
          first,
          hasPrefixed(params, PANEL_PREFIX.b)
            ? PanelState.fromSearch(params, PANEL_PREFIX.b)
            : copyOf(first),
        ]
      : [first],
  );
  let sp = $state(sv.sp);
  let active = $state(0);
  let winW = $state(typeof window === 'undefined' ? 1600 : window.innerWidth);
  let dragging = $state(false);
  let xhair = $state(loadPref(local, SPLIT_XHAIR_KEY, true));
  let rangeOn = $state(loadPref(local, SPLIT_RANGE_KEY, false));
  const isSplit = $derived(panels.length > 1);
  const narrow = $derived(isSplit && winW < SPLIT_NARROW_PX);
  const rangeReason = $derived(
    panels.length > 1 ? rangeSyncReason(panels[0]!, panels[1]!) : 'nur mit zwei Panels',
  );

  // Zeichnungen: eine Instanz für alle Panels (IndexedDB, sonst localStorage, sonst nur im Speicher;
  // Abgleich mit anderen Tabs). Nicht in der URL.
  const drawings = DrawingStore.forBrowser(openBackend());
  // geteilte Dienste: eine SSE-Verbindung je Symbol, globaler Abfrage-Begrenzer, /symbols einmal
  const services = new AppServices();
  // Dienste je Panel (fest ab dem ersten Aufbau; die Stats-Höhe merkt sich das zweite Panel getrennt)
  // eslint-disable-next-line svelte/prefer-svelte-reactivity
  const svcs = new Map<string, PanelServices>();
  function svcOf(ps: PanelState): PanelServices {
    let s = svcs.get(ps.id);
    if (!s) {
      s = services.forPanel(ps.id, ps.prefix === '' ? STATS_HEIGHT_KEY : `${STATS_HEIGHT_KEY}.b`);
      svcs.set(ps.id, s);
    }
    return s;
  }
  $effect(() => services.setActive(panels[active]?.id ?? null));

  /** Panel-Komponenten (Kopplung: showSync/syncRange) je Kennung */
  const refs: Record<string, ReturnType<typeof Panel> | undefined> = $state({});

  // ---------------------------------------------------------------- URL und Titel

  function syncUrl(): void {
    history.replaceState(
      null,
      '',
      buildSearch(
        panels.map((p, i) => p.query(i === 0 ? PANEL_PREFIX.a : PANEL_PREFIX.b)),
        app.url(),
        splitQuery({ split: panels.length > 1, sp }),
      ),
    );
    syncTitle();
  }
  function syncTitle(): void {
    const a = panels[active] ?? panels[0]!;
    document.title = `${a.sym} ${a.tf} · ${APP_TITLE}`;
  }

  // ---------------------------------------------------------------- Split an/aus, schließen, tauschen

  function assignPrefixes(): void {
    panels.forEach((p, i) => (p.prefix = i === 0 ? PANEL_PREFIX.a : PANEL_PREFIX.b));
  }

  function enableSplit(): void {
    if (panels.length > 1) return;
    const st = loadStoredB(session);
    const b = st
      ? PanelState.fromSearch(new URLSearchParams(st.q), PANEL_PREFIX.b)
      : copyOf(panels[0]!);
    if (st) sp = st.sp;
    panels = [panels[0]!, b];
    assignPrefixes();
    active = 1; // die neue Seite ist bereit für die Änderung
    syncUrl();
  }

  /** Panel i schließen: das andere bleibt (wird Panel 0); das geschlossene wird für dieses Tab gemerkt. */
  function closePanel(i: number): void {
    if (panels.length < 2) return;
    const closed = panels[i]!;
    const keep = panels[1 - i]!;
    xc.clear();
    xc.reset();
    rc.reset();
    svcs.delete(closed.id);
    storeB(session, { q: closed.query(PANEL_PREFIX.b), sp });
    panels = [keep];
    assignPrefixes();
    active = 0;
    syncUrl();
  }

  function toggleSplit(): void {
    if (panels.length > 1)
      closePanel(1 - active); // Split beenden: das aktive Panel bleibt
    else enableSplit();
  }

  function swap(): void {
    if (panels.length < 2) return;
    xc.clear();
    xc.reset();
    rc.reset();
    panels = [panels[1]!, panels[0]!];
    assignPrefixes();
    active = 1 - active;
    syncUrl();
  }

  function setActive(i: number): void {
    if (i === active || i < 0 || i >= panels.length) return;
    active = i;
    syncTitle();
  }

  // ---------------------------------------------------------------- Kopplung

  const xc = new Coupler<SyncPoint>({
    apply: (to, p) => {
      const dst = panels[to];
      if (dst) refs[dst.id]?.showSync(mapSync(p, dst));
    },
  });
  const rc = new Coupler<[number, number]>({
    apply: (to, r) => {
      const dst = panels[to];
      if (dst && r && !rangeReason) refs[dst.id]?.syncRange(r[0], r[1]);
    },
  });
  $effect(() => {
    const on = isSplit && xhair && !narrow;
    xc.enabled = on;
    if (!on) xc.clear();
  });
  $effect(() => {
    rc.enabled = isSplit && rangeOn && !rangeReason && !narrow;
  });
  const indexOf = (ps: PanelState) => panels.indexOf(ps);

  // ---------------------------------------------------------------- Teiler

  let mainEl: HTMLElement;
  function onDividerDown(e: PointerEvent): void {
    if (e.button !== 0) return;
    const t = e.currentTarget as HTMLElement;
    try {
      t.setPointerCapture(e.pointerId);
    } catch {
      // synthetischer Zeiger: ohne Capture
    }
    dragging = true;
    e.preventDefault();
  }
  function onDividerMove(e: PointerEvent): void {
    if (!dragging) return;
    const r = mainEl.getBoundingClientRect();
    sp = roundSp(spFromPointer(e.clientX - r.left, r.width));
  }
  function onDividerUp(): void {
    if (!dragging) return;
    dragging = false;
    syncUrl(); // URL erst am Ende (replaceState je Zeigerbewegung wäre zu häufig)
  }
  function onDividerKey(e: KeyboardEvent): void {
    const n = spFromKey(sp, e.key);
    if (n === null) return;
    e.preventDefault();
    sp = n;
    syncUrl();
  }
  function resetSp(): void {
    sp = SP_DEFAULT;
    syncUrl();
  }

  // ---------------------------------------------------------------- Kopfzeile je Panel

  const label = (p: PanelState) =>
    `${p.sym.replace(/USDT$/, '')} ${p.view === 'tpo' ? 'TPO' : p.tf}`;

  function splitUi(i: number): SplitUi {
    const n = panels.length;
    return {
      on: n > 1,
      global: n < 2 ? true : narrow ? i === active : i === n - 1,
      narrow,
      index: i,
      shown: active,
      labels: panels.map(label),
      xhair,
      range: rangeOn,
      rangeReason,
      sp,
      toggle: toggleSplit,
      close: () => closePanel(i),
      swap,
      show: setActive,
      setXhair: (on) => {
        xhair = on;
        storePref(local, SPLIT_XHAIR_KEY, on);
      },
      setRange: (on) => {
        rangeOn = on;
        storePref(local, SPLIT_RANGE_KEY, on);
      },
      resetSp,
    };
  }

  // ---------------------------------------------------------------- Aktivierung, Fensterbreite

  // Erfassungsphase und vor allen Menüs registriert: aktiviert auch, wenn ein offenes Menü den Druck
  // anschließend verschluckt (Popover.svelte) – im anderen Panel wird dann nichts ausgelöst
  const onDown = (e: PointerEvent) => {
    const i = panelSlotOf(e.target as Element | null);
    if (i !== null) setActive(i);
  };
  const onFocus = (e: FocusEvent) => {
    const i = panelSlotOf(e.target as Element | null);
    if (i !== null) setActive(i);
  };
  const onResize = () => (winW = window.innerWidth);
  onMount(() => {
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('focusin', onFocus, true);
    window.addEventListener('resize', onResize);
    if (import.meta.env.DEV || app.debug)
      (window as unknown as { __split: unknown }).__split = {
        services,
        get panels() {
          return panels;
        },
        get active() {
          return active;
        },
        xc,
        rc,
      };
  });
  onDestroy(() => {
    window.removeEventListener('pointerdown', onDown, true);
    window.removeEventListener('focusin', onFocus, true);
    window.removeEventListener('resize', onResize);
  });
</script>

<main
  bind:this={mainEl}
  class:split={isSplit && !narrow}
  class:narrow
  class:dragging
  style:grid-template-columns={isSplit && !narrow
    ? `minmax(0, ${sp}fr) 6px minmax(0, ${1 - sp}fr)`
    : 'minmax(0, 1fr)'}
>
  {#each panels as ps, i (ps.id)}
    <div
      class="slot"
      class:hidden={narrow && i !== active}
      style:grid-column={isSplit && !narrow ? (i === 0 ? '1' : '3') : '1'}
      style:grid-row="1"
    >
      <Panel
        bind:this={refs[ps.id]}
        {ps}
        {app}
        {drawings}
        svc={svcOf(ps)}
        slot={i}
        split={splitUi(i)}
        hidden={narrow && i !== active}
        active={i === active}
        exposeDebug={i === 0}
        onurl={syncUrl}
        onsync={(p) => xc.send(indexOf(ps), p)}
        onrange={(a, b) => rc.send(indexOf(ps), [a, b])}
      />
    </div>
  {/each}
  {#if isSplit && !narrow}
    <!-- Teiler: ziehen, Doppelklick = 50 %, Tastatur ← / → (Pos1/Ende, Enter = 50 %) -->
    <!-- fokussierbarer Teiler (ARIA: separator mit Wert ist bedienbar) -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
    <div
      class="divider"
      role="separator"
      aria-orientation="vertical"
      aria-label="Teiler zwischen den Panels"
      aria-valuemin={20}
      aria-valuemax={80}
      aria-valuenow={Math.round(sp * 100)}
      tabindex="0"
      title="Teiler ziehen (Doppelklick: 50 %)"
      data-testid="split-divider"
      style:grid-column="2"
      style:grid-row="1"
      onpointerdown={onDividerDown}
      onpointermove={onDividerMove}
      onpointerup={onDividerUp}
      onpointercancel={onDividerUp}
      onlostpointercapture={onDividerUp}
      ondblclick={resetSp}
      onkeydown={onDividerKey}
    ></div>
  {/if}
</main>

<style>
  main {
    display: grid;
    grid-template-rows: minmax(0, 1fr);
    height: 100%;
    min-height: 0;
  }
  .slot {
    position: relative;
    min-width: 0;
    min-height: 0;
    height: 100%;
  }
  /* schmales Fenster: das nicht gezeigte Panel bleibt mit gleicher Größe geladen, unsichtbar */
  .slot.hidden {
    visibility: hidden;
    pointer-events: none;
  }
  .divider {
    position: relative;
    background: #1a1f27;
    cursor: col-resize;
    touch-action: none;
  }
  .divider::after {
    content: '';
    position: absolute;
    inset: 0 2px;
    background: #2a313c;
  }
  .divider:hover::after,
  .divider:focus-visible::after,
  .dragging .divider::after {
    background: #5b8ad6;
  }
  .dragging {
    cursor: col-resize;
    user-select: none;
  }
</style>
