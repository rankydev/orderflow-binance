<!--
  Werkzeugleiste eines Panels (Etappe 2, UX-Review „Vorschlag neue Menüstruktur", P1-3, P2-2):
  Zeile 1: Symbol · Live-Preis · Zeitrahmen · Ansicht [Chart | TPO] · rechts Zeitzone ▾, „?", „⋯".
  Zeile 2 (Chart): DARSTELLUNG [Kerzen | Delta | Bid×Ask | Volumen | Δ+Vol] · Zeile ▾ · ⚙ Footprint-Marken ·
  EBENEN [Imbalance ▾] [Profil ▾] [Big Trades ▾] [Liquidationen ▾] [Tiefe ▾] [Volumenbalken] [CVD ▾] [Stats ▾] · WERKZEUG ⟷ Bereichsprofil.
  Zeile 2 (TPO): DARSTELLUNG [Buchstaben | Blöcke] [Split] · EBENEN [Volumen] · TPO ▾.
  Beide Zeilen haben eine feste Höhe (kein Umbruch): die Chart-Höhe hängt nie vom Inhalt ab. Unter
  ~1100 px Panelbreite klappt EBENEN in „Ebenen ▾", unter ~700 px auch DARSTELLUNG.
  Platz für später (nicht angezeigt): Knopf „Split" (Etappe 6) im Slot `split-slot` rechts in Zeile 1.
-->
<script lang="ts">
  import Popover from '../ui/Popover.svelte';
  import Segmented from '../ui/Segmented.svelte';
  import SplitButton from '../ui/SplitButton.svelte';
  import { SUB_PANE_TOGGLES } from '../sub-panes.ts';
  import Toggle from '../ui/Toggle.svelte';
  import type { SegOption } from '../ui/types.ts';
  import Legend from './Legend.svelte';
  import type { PanelActions, SplitUi } from './actions.ts';
  import type { PanelState } from '../panel-state.svelte.ts';
  import type { AppState } from '../app-state.svelte.ts';
  import type { ChartStyle } from '../footprint-options.ts';
  import { rowLabel } from '../controller.ts';
  import { exactDecimal } from '../format.ts';
  import { LIQ_STAT_ROWS, STAT_ROWS, type StatRow } from '../stats-grid.ts';
  import { fmtUsdtShort, LIQ_INCOMPLETE_NOTE, LIQ_STEPS, liqStepAfter } from '../liq/model.ts';
  import { DEPTH_NOTE, DEPTH_WIDTHS } from '../depth/model.ts';
  import {
    fmtUsdtK,
    RFL_ASK_COLOR,
    RFL_BID_COLOR,
    RFL_MIN_STEPS,
    RFL_N_STEPS,
    RFL_V0_STEPS,
    RFL_NOTE,
    RFL_X_STEPS,
    rflStepAfter,
  } from '../refill/model.ts';
  import { DV_MAX_TF_SEC, DV_NOTE, DV_Q_STEPS } from '../cvddiv/model.ts';
  import { DV_DOWN_COLOR, DV_UP_COLOR } from '../cvddiv/layer.ts';
  import {
    glowCss,
    LQZ_DEFAULT_LEV,
    LQZ_LEV_STEPS,
    LQZ_MIN_STEPS,
    LQZ_N_MAX,
    LQZ_NOTE,
    LQZ_OPACITY_STEPS,
  } from '../liqzone/model.ts';
  import { LZ_HALF_LIFE_DAYS, LZ_LEVELS, LZ_LOOKBACK_DAYS } from '@orderflow/core/browser';
  import type { ProfileMode, ProfileScaleMode, ProfileView } from '../profile/model.ts';
  import { TPO_BLOCK_MINUTES } from '../tpo/model.ts';
  import { browserZoneName } from '../time-format.ts';
  import type { ColorMode, ColorScope } from '../types.ts';
  import {
    fmtUsdtCompact,
    groupThousands,
    stepAfter,
    stepsWith,
    thresholdSteps,
  } from '../bigtrades/model.ts';
  import { APP_TITLE } from '../../app-info.ts';
  import { popoverScope } from '../ui/popover-registry.svelte.ts';
  import { DRAW_KEYS } from '../drawings/keys.ts';
  import {
    FIT_START,
    fitStep,
    ROW1_MAX,
    row1MinLevel,
    ROW2_CHART_MAX,
    row2ChartMinLevel,
    ROW2_TPO_MAX,
    type FitState,
  } from '../toolbar-fit.ts';

  interface Props {
    ps: PanelState;
    app: AppState;
    act: PanelActions;
    /** Breite des Panels (CSS-px) für das Einklappen */
    width: number;
    /** Kurzname der Anzeigezone, z. B. UTC+1 */
    tzNow: string;
    /** Split View (Etappe 6); null = ohne Split-Knopf (einzelnes Panel ohne App-Hülle) */
    split?: SplitUi | null;
  }
  let { ps, app, act, width, tzNow, split = null }: Props = $props();
  /** trägt dieses Panel die app-weiten Elemente (Split, Zeitzone, „⋯")? Ohne Split-Hülle: ja */
  const global = $derived(split?.global ?? true);
  /** sehr schmal (Telefon): Umschalter nur „A | B" (voller Name im Tooltip) */
  const tiny = $derived(width < 600);
  const splitTitle = $derived(
    split?.on
      ? 'Split beenden: das linke Panel (A) bleibt, das rechte wird für dieses Tab gemerkt (einzeln schließen: ✕ am Panel)'
      : 'Split View: zweites Panel rechts – startet als Kopie des linken (bzw. wie zuletzt in diesem Tab)',
  );
  /** offene Menüs dieses Panels (Etappe 6: je Panel, ein Menü im anderen sperrt hier nichts) */
  const popovers = popoverScope();

  // Einklappen messbasiert und mehrstufig (lib/toolbar-fit.ts): nach jedem Layout prüfen, ob eine Zeile
  // überläuft, dann eine Stufe weiter einklappen; zurück erst mit Hysterese. Solange ein Menü offen ist,
  // wird nie umgebaut (es schlösse sonst kommentarlos).
  let row1: HTMLDivElement;
  let row2: HTMLDivElement;
  let fit1 = $state<FitState>(FIT_START);
  let fit2 = $state<FitState>(FIT_START);
  const l1 = $derived(fit1.level);
  const l2 = $derived(fit2.level);
  // Inhalt, der die Breite einer Zeile ändert (nicht die 4×/s wechselnden Anzeigewerte)
  const contentKey = $derived(
    `${ps.sym}|${ps.view}|${ps.prof.range ? 1 : 0}|${ps.timeframes.length}|${ps.symbols.length}|${app.tz}|${ps.ready}|${global}|${split?.on}|${split?.narrow}`,
  );
  /** Läuft die Zeile über? Rechte Kante des äußersten sichtbaren Elements gegen die Innenkante. */
  function overflows(row: HTMLElement): boolean {
    const r = row.getBoundingClientRect();
    const inner = r.right - parseFloat(getComputedStyle(row).paddingRight);
    let right = r.left;
    for (const c of row.children) {
      if ((c as HTMLElement).dataset?.popover !== undefined) continue;
      const cr = c.getBoundingClientRect();
      if (cr.width > 0) right = Math.max(right, cr.right);
    }
    return right > inner + 0.5;
  }
  // Inhalt geändert: alte Überlaufbreiten vergessen und neu einpassen (geht in einem Durchlauf, ohne
  // sichtbares Zwischenbild); bei 4×/s wechselnden Anzeigewerten passiert das nicht
  let fitKey = '';
  $effect(() => {
    const k = contentKey;
    if (fitKey && k !== fitKey && popovers.open === 0) {
      fit1 = { level: fit1.level, upAt: [] };
      fit2 = { level: fit2.level, upAt: [] };
    }
    fitKey = k;
  });
  $effect(() => {
    void contentKey;
    const w = width;
    const s1 = fit1;
    const s2 = fit2;
    if (popovers.open > 0 || !row1 || !row2 || w <= 0) return;
    const n1 = fitStep(s1, w, overflows(row1), row1MinLevel(w), ROW1_MAX);
    const chart = ps.view === 'chart';
    const n2 = fitStep(
      s2,
      w,
      overflows(row2),
      chart ? row2ChartMinLevel(w) : 0,
      chart ? ROW2_CHART_MAX : ROW2_TPO_MAX,
    );
    if (n1 !== s1) fit1 = n1;
    if (n2 !== s2) fit2 = n2;
  });
  // Ansichtswechsel: Zeile 2 hat andere Stufen – neu einpassen
  let lastView = '';
  $effect(() => {
    const v = ps.view;
    if (lastView && v !== lastView) fit2 = FIT_START;
    lastView = v;
  });
  const layersCollapsed = $derived(ps.view === 'chart' && l2 >= 1);
  const styleCollapsed = $derived(ps.view === 'chart' && l2 >= 2);
  const toolCompact = $derived(ps.view === 'chart' && l2 >= 3);
  const noLabels = $derived(ps.view === 'chart' ? l2 >= 4 : l2 >= 1);
  const tpoTogglesInMenu = $derived(ps.view === 'tpo' && l2 >= 2);
  const tfAsSelect = $derived(l1 >= 1);
  const zoneInMore = $derived(l1 >= 2);
  // ohne „⋯" (Panel ohne app-weite Elemente) bleibt die Legende „?" in der Zeile (nur 26 px)
  const legendInMore = $derived(global && l1 >= 3);
  const priceHidden = $derived(l1 >= 4);

  const fpo = $derived(ps.fpo);
  const prof = $derived(ps.prof);
  const candles = $derived(ps.style === 'candles');
  const qd = $derived(ps.symInfo?.qtyDecimals ?? 3);
  const label = (r: number) => (ps.symInfo ? rowLabel(r, ps.symInfo) : `${r} Ticks`);

  // ---------------------------------------------------------------- Auswahlgruppen
  const VIEW_OPTS: SegOption<'chart' | 'tpo'>[] = [
    {
      value: 'chart',
      label: 'Chart',
      title: 'Chart: Kerzen/Footprint mit Volumenprofil, Stats und Big Trades',
      testid: 'view-chart',
    },
    {
      value: 'tpo',
      label: 'TPO',
      title: 'TPO (Market Profile): eigene Ansicht, ein Profil je Tag',
      testid: 'view-tpo',
    },
  ];
  const tfOpts = $derived(
    ps.timeframes.map((t) => ({ value: t, label: t, title: `Zeitrahmen ${t} (Bar-Dauer)` })),
  );
  const STYLE_OPTS: SegOption<ChartStyle>[] = [
    {
      value: 'candles',
      label: 'Kerzen',
      title:
        'Nur OHLC-Kerzen in jeder Zoomstufe (Footprint aus, keine Kachel-Anfragen); Profil und Stats bleiben',
      testid: 'style-candles',
    },
    {
      value: 'delta',
      label: 'Delta',
      title: 'Footprint: Delta (Ask − Bid) je Preiszeile',
      testid: 'style-delta',
    },
    {
      value: 'bidask',
      label: 'Bid×Ask',
      title: 'Footprint: Bid links, Ask rechts je Preiszeile',
      testid: 'style-bidask',
    },
    {
      value: 'volume',
      label: 'Volumen',
      title: 'Footprint: Volumen (Bid + Ask) je Preiszeile',
      testid: 'style-volume',
    },
    {
      value: 'deltavol',
      label: 'Δ+Vol',
      title: 'Footprint: Delta links, Volumen rechts je Preiszeile',
      testid: 'style-deltavol',
    },
  ];
  const styleLabel = $derived(STYLE_OPTS.find((o) => o.value === ps.style)?.label ?? '');
  const COLOR_OPTS: SegOption<ColorMode>[] = [
    { value: 'gradient', label: 'Verlauf', title: 'Zellen nach Wert abgestuft gefärbt' },
    { value: 'fixed', label: 'fest', title: 'Zellen in fester Farbe je Vorzeichen' },
    { value: 'off', label: 'aus', title: 'Zellen ohne Färbung' },
  ];
  const SCOPE_OPTS: SegOption<ColorScope>[] = [
    {
      value: 'visible',
      label: 'sichtbarer Bereich',
      title: 'Bezug der Färbung: größter Wert im sichtbaren Bereich',
    },
    { value: 'bar', label: 'je Bar', title: 'Bezug der Färbung: größter Wert je Bar' },
  ];
  const SESSION_OPTS: SegOption<Exclude<ProfileMode, 'off'>>[] = [
    { value: 'daily', label: 'Tage', title: 'Ein Volumenprofil je Sitzung (Tag)' },
    {
      value: 'range',
      label: 'nur Bereich',
      title: 'Nur das Bereichsprofil (Werkzeug „Bereichsprofil")',
    },
    { value: 'both', label: 'Tage + Bereich', title: 'Tagesprofile und Bereichsprofil' },
  ];
  const PVIEW_OPTS: SegOption<ProfileView>[] = [
    { value: 'total', label: 'Gesamt', title: 'Volumen je Preiszeile (Bid + Ask)' },
    {
      value: 'buysell',
      label: 'Bid/Ask',
      title: 'Bid (rot) links, Ask (grün) rechts je Preiszeile',
    },
    {
      value: 'delta',
      label: 'Delta',
      title: 'Delta (Ask − Bid) je Preiszeile, grün/rot nach Vorzeichen',
    },
  ];
  const SCALE_OPTS: SegOption<ProfileScaleMode>[] = [
    { value: 'profile', label: 'je Profil', title: 'Längster Balken = größte Zeile des Tages' },
    {
      value: 'common',
      label: 'gemeinsam',
      title: 'Tagesprofile: gemeinsame Skala über die sichtbaren Tage',
    },
  ];
  const TPO_LOD_OPTS: SegOption<'letters' | 'blocks'>[] = [
    {
      value: 'letters',
      label: 'Buchstaben',
      title: 'Buchstaben je Block, sobald Zeile und Spalte groß genug sind (sonst Blöcke)',
      testid: 'tpo-letters',
    },
    {
      value: 'blocks',
      label: 'Blöcke',
      title: 'Immer farbige Blöcke statt Buchstaben',
      testid: 'tpo-blocks',
    },
  ];
  const zoneOpts = $derived<SegOption<'local' | 'utc'>[]>([
    {
      value: 'local',
      label: `Ortszeit (${tzNow})`,
      title: `Zeiten in Ortszeit (${browserZoneName()})`,
      testid: 'tz-local',
    },
    { value: 'utc', label: 'UTC', title: 'Zeiten in UTC', testid: 'tz-utc' },
  ]);

  // ---------------------------------------------------------------- Listen
  const RATIOS = [150, 200, 250, 300, 400, 500];
  const MINDIFF_BASE = [0, 0.1, 0.5, 1, 5, 10];
  // H-8: Werte aus der URL, die nicht in der Liste stehen, als eigene Option zeigen
  const withValue = (list: number[], v: number) =>
    list.includes(v) ? list : [...list, v].sort((a, b) => a - b);
  const ratioOptions = $derived(withValue(RATIOS, fpo.imb.ratio));
  const minDiffOptions = $derived(
    withValue(
      MINDIFF_BASE.map((m) => Math.round(m * 10 ** qd)),
      fpo.imb.minDiff,
    ),
  );
  const stackOptions = $derived(withValue([2, 3, 4, 5, 6], fpo.imb.stack));
  const VA_OPTS = [60, 68, 70, 80, 90];
  // −11…+12: −12 und +12 ergäben dieselben Tagesgrenzen (12:00 UTC)
  const OFFSETS = Array.from({ length: 24 }, (_, i) => i - 11);
  function offsetLabel(o: number): string {
    const utc = `${String((o + 24) % 24).padStart(2, '0')}:00 UTC`;
    if (app.tz === 'utc') return utc;
    const d = new Date();
    const ms = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), (o + 24) % 24);
    const local = new Date(ms).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
    return `${utc} (${local} Ortszeit)`;
  }
  const btSteps = $derived(
    ps.btFloor === null
      ? []
      : stepsWith(thresholdSteps(ps.btFloor, ps.btMaxMin), ps.btMin ?? ps.btFloor),
  );
  const btUnavailable = $derived(ps.symInfo !== null && !ps.symInfo.bigTrades);
  // Etappe B: Liquidationen nur mit Aufzeichnung (älterer Server: Feld fehlt → nicht verfügbar)
  const lqUnavailable = $derived(ps.symInfo !== null && !ps.symInfo.liquidations?.available);
  const lqRowsOn = $derived(
    ps.fpo.stats && LIQ_STAT_ROWS.every((r) => ps.fpo.statsRows.includes(r)),
  );
  // Etappe B2c: geschätzte Zonen nur mit Ankündigung des Servers (/symbols liqZones)
  const lqzText = $derived(
    ps.symInfo === null
      ? ''
      : ps.symInfo.liqZones === undefined
        ? 'Der Server kündigt die geschätzten Zonen nicht an (älterer Server).'
        : !ps.symInfo.liqZones.available
          ? `Für ${ps.sym} gibt es keine OI-Daten – keine Zonen.`
          : '',
  );
  const lqzSum = $derived(ps.lqz.lev.reduce((a, b) => a + b, 0));
  const withStep = (steps: readonly number[], v: number) =>
    steps.includes(v) ? steps : [...steps, v].sort((a, b) => a - b);
  const GLOW = glowCss();
  // Etappe R3: Refill nur mit Ankündigung des Servers (/symbols refills.available; älterer Server: Feld fehlt)
  const rfUnavailable = $derived(ps.symInfo !== null && ps.symInfo.refills?.available !== true);
  const rfText = $derived(
    ps.symInfo === null
      ? ''
      : ps.symInfo.refills === undefined
        ? 'Der Server kündigt die Refill-Ebene nicht an (älterer Server).'
        : ps.symInfo.refills === null
          ? `Refill für ${ps.sym} nicht verfügbar: der Server kann die Refill-Tabellen nicht lesen (bzw. die Einheiten des Symbols passen nicht).`
          : !ps.symInfo.refills.available
            ? `Für ${ps.sym} gibt es noch keine berechneten Tage.`
            : '',
  );
  // CVD-Divergenz: nur mit Ankündigung des Servers (/symbols limits.cvdDiv; älterer Server: Feld fehlt)
  const dvUnavailable = $derived(ps.dvro !== null && ps.dvro.state === 'old');
  const rfMinSteps = $derived(withStep(RFL_MIN_STEPS, ps.rf.min ?? RFL_MIN_STEPS[0]!));
  const rfNSteps = $derived(withStep(RFL_N_STEPS, ps.rf.nPct));
  const rfV0Steps = $derived(withStep(RFL_V0_STEPS, ps.rf.v0Min ?? 0));
  const rfXSteps = $derived(withStep(RFL_X_STEPS, ps.rf.xBp));
  const lqSteps = $derived(
    ps.lqMin !== null && !LIQ_STEPS.includes(ps.lqMin)
      ? [...LIQ_STEPS, ps.lqMin].sort((a, b) => a - b)
      : LIQ_STEPS,
  );

  // Stats-Zeilen: Grundzeilen sichtbar, der Rest unter „Erweitert" (eingeklappt); verständliche Namen,
  // der API-Spaltenname nur im Tooltip (P2-2)
  const BASIC_ROWS: readonly StatRow[] = ['vol', 'buy', 'sell', 'delta', 'deltaPct', 'cvd'];
  const ROW_NAMES: Partial<Record<StatRow, string>> = {
    vol: 'Volumen (Bid + Ask)',
    buy: 'Ask – Käufe',
    sell: 'Bid – Verkäufe',
    delta: 'Delta (Ask − Bid)',
    deltaPct: 'Delta in %',
    cvd: 'CVD seit Sitzungsbeginn',
    aggN: 'Anzahl Agg-Trades',
    aggDelta: 'Agg-Trades Käufer − Verkäufer',
    volSec: 'Volumen je Sekunde',
    hiRatio: 'Ratio am Hoch',
    loRatio: 'Ratio am Tief',
    trades: 'Anzahl Trades',
    maxDelta: 'Höchstes Delta im Bar',
    minDelta: 'Tiefstes Delta im Bar',
    cotHigh: 'Delta seit dem Tief (COT High)',
    cotLow: 'Delta seit dem Hoch (COT Low)',
  };
  const basicRows = STAT_ROWS.filter((r) => BASIC_ROWS.includes(r.id));
  const advRows = STAT_ROWS.filter((r) => !BASIC_ROWS.includes(r.id));
  const advOn = $derived(advRows.filter((r) => fpo.statsRows.includes(r.id)).length);
  const statRowTitle = (r: (typeof STAT_ROWS)[number]) =>
    `${r.title}${r.column ? ` · API-Spalte ${r.column}` : ''}`;

  const KEYS: [string, string][] = [
    ['← / →', 'Chart verschieben (mit Umschalt: weiter)'],
    ['+ / − bzw. ↑ / ↓', 'zoomen'],
    ['Pos1', 'zum Datenanfang'],
    ['Ende', 'zum aktuellen Stand'],
    [
      'Esc',
      'Menü schließen, Zeichnen/Messen/Bereichsprofil abbrechen, Messung entfernen, Auswahl aufheben',
    ],
    ['Tab / Pfeile', 'Menüs bedienen (Enter/Leertaste öffnen)'],
    ...DRAW_KEYS,
    [
      'Klick / Tab in ein Panel',
      'Split: macht es aktiv – Tastenkürzel wirken nur im aktiven Panel',
    ],
    ['Strg/Cmd + Z', 'Split: Rückgängig gilt je Symbol über beide Panels'],
    ['Teiler: ← / →, Pos1 / Ende', 'Split: Breite ändern; Doppelklick oder Enter = 50 %'],
  ];
  let copied = $state<'' | 'ok' | 'fail'>('');
  async function copy(): Promise<void> {
    copied = (await act.copyLink()) ? 'ok' : 'fail';
    setTimeout(() => (copied = ''), 2000);
  }
</script>

<div class="tb-row row1" data-testid="toolbar-row1">
  <!-- alles außer „⋯" schrumpft/klappt ein; „⋯" bleibt immer rechts sichtbar -->
  <div class="row1-main" bind:this={row1}>
    {#if ps.symbols.length > 1}
      <select
        class="sym-select"
        aria-label="Symbol"
        data-testid="sym-select"
        title="Symbol (Binance USDT-M Futures)"
        value={ps.sym}
        onchange={(e) => act.chooseSym(e.currentTarget.value)}
      >
        {#each ps.symbols as s (s)}<option value={s}>{s}</option>{/each}
      </select>
    {:else}
      <span class="sym" title="Symbol (Binance USDT-M Futures)">{ps.sym}</span>
    {/if}
    <!-- P3-8: Symbol mit Live-Preis; Platz fest reserviert (auch in der TPO-Ansicht), damit nichts springt -->
    {#if !priceHidden}
      <span
        class="hdr-price live-{ps.live?.state ?? 'none'}"
        class:hidden={ps.view !== 'chart'}
        data-testid="hdr-price"
        title={ps.live?.title ?? 'Live-Preis (noch nicht verbunden)'}
      >
        {ps.live?.price || '–'} <span class="dot">●</span>
      </span>
    {/if}
    {#if ps.view === 'chart'}
      {#if tfAsSelect}
        <!-- schmal: Zeitrahmen als Auswahlliste, damit Zeile 1 nie abgeschnitten wird -->
        <select
          class="tf-select"
          aria-label="Zeitrahmen"
          data-testid="tf-select"
          title="Zeitrahmen (Bar-Dauer)"
          value={ps.tf}
          onchange={(e) => act.chooseTf(e.currentTarget.value)}
        >
          {#each ps.timeframes as t (t)}<option value={t}>{t}</option>{/each}
        </select>
      {:else}
        <Segmented
          options={tfOpts}
          value={ps.tf}
          label="Zeitrahmen"
          testid="tf-group"
          manual
          onchange={(v) => act.chooseTf(v)}
        />
      {/if}
    {/if}
    <Segmented
      options={VIEW_OPTS}
      value={ps.view}
      label="Ansicht"
      testid="view-group"
      manual
      onchange={(v) => act.setView(v)}
    />
    <span class="spacer"></span>
    <!-- Platz für „Split" (Etappe 6): <span class="split-slot"></span> – bewusst noch nicht angezeigt -->
    {#if global && !zoneInMore}
      <span class="gwrap" data-global>
        <Popover
          label="Zeitzone"
          title={app.tz === 'local'
            ? `Zeiten in Ortszeit (${browserZoneName()}, ${tzNow}). Der Sitzungsbeginn (Profil ▾) ist in UTC festgelegt und wird in der Anzeigezone gezeigt.`
            : `Zeiten in UTC (Ortszeit: ${browserZoneName()})`}
          testid="tz-toggle"
          align="end"
        >
          {#snippet trigger()}🕐 {app.tz === 'local' ? tzNow : 'UTC'} ▾{/snippet}
          <span class="sec">Zeitanzeige</span>
          <Segmented
            options={zoneOpts}
            value={app.tz}
            label="Zeitanzeige"
            onchange={(v) => act.setZone(v)}
          />
          <span class="hint-small">
            Nur die Anzeige; Daten, Tagesgrenzen und URL bleiben in UTC. Der Sitzungsbeginn ist in
            UTC festgelegt (Profil ▾).
          </span>
        </Popover>
      </span>
    {/if}
    {#if !legendInMore}
      <Popover
        label="Legende"
        title="Legende der aktuellen Ansicht"
        testid="legend-toggle"
        triggerClass="icon"
        pressed={app.legendPinned}
        align="end"
      >
        {#snippet trigger()}?{/snippet}
        <span class="sec">Legende · {ps.view === 'tpo' ? 'TPO' : 'Chart'}</span>
        <div class="legend-pop" data-testid="legend-pop"><Legend {ps} /></div>
        <Toggle
          on={app.legendPinned}
          label="In der Fußzeile anheften"
          title="Legende dauerhaft unter dem Chart zeigen (je Gerät gemerkt)"
          testid="legend-pin"
          onclick={() => act.toggleLegendPin()}
        />
      </Popover>
    {/if}
    {#if split?.on && (!split.narrow || !tiny)}
      <button
        class="icon panel-close"
        data-testid="panel-close"
        title={`Dieses Panel (${split.index === 0 ? 'links' : 'rechts'}) schließen – das andere bleibt`}
        aria-label="Dieses Panel schließen"
        onclick={() => split.close()}
      >
        ✕
      </button>
    {/if}
  </div>
  {#if split && global}
    <!-- app-weite Elemente (gelten für beide Panels): Split, Umschalter im schmalen Fenster, „⋯" -->
    <div class="global" data-global data-testid="global-cluster" title="gilt für beide Panels">
      {#if split.on && split.narrow}
        <Segmented
          options={split.labels.map((l, i) => ({
            value: String(i),
            label: tiny ? (i === 0 ? 'A' : 'B') : l,
            title: `Panel ${i === 0 ? 'A' : 'B'} (${l}) zeigen – beide bleiben geladen`,
            testid: `split-show-${i}`,
          }))}
          value={String(split.shown)}
          label="Angezeigtes Panel"
          testid="split-switch"
          onchange={(v) => split.show(Number(v))}
        />
      {/if}
      {#if tiny}
        <!-- Telefon: Split nur als Menü „⧉" (spart Platz für Symbol, Zeitrahmen und Ansicht) -->
        <Popover
          label="Split View"
          title="Split View: an/aus, Kopplung, Seiten tauschen"
          testid="split-menu"
          triggerClass="icon"
          pressed={split.on}
          align="end"
        >
          {#snippet trigger()}⧉{/snippet}
          <Toggle
            on={split.on}
            label="Split View"
            title={splitTitle}
            testid="split-toggle"
            onclick={() => split.toggle()}
          />
          {@render splitMenu(split)}
        </Popover>
      {:else}
        <SplitButton
          label="Split"
          on={split.on}
          testid="split-toggle"
          title={splitTitle}
          settingsTitle="Split: Kopplung, Seiten tauschen, Teiler"
          ontoggle={() => split.toggle()}
          align="end"
        >
          {@render splitMenu(split)}
        </SplitButton>
      {/if}
    </div>
  {/if}
  {#if global}
    <span class="gwrap" data-global>
      <Popover
        label="Weitere Funktionen"
        title="Weitere Funktionen"
        testid="more-menu"
        triggerClass="icon"
        align="end"
      >
        {#snippet trigger()}⋯{/snippet}
        <span class="sec">{APP_TITLE}</span>
        {#if zoneInMore}
          <span class="sec">Zeitanzeige</span>
          <Segmented
            options={zoneOpts}
            value={app.tz}
            label="Zeitanzeige"
            testid="tz-more"
            onchange={(v) => act.setZone(v)}
          />
        {/if}
        {#if legendInMore}
          <span class="sec">Legende · {ps.view === 'tpo' ? 'TPO' : 'Chart'}</span>
          <div class="legend-pop" data-testid="legend-pop"><Legend {ps} /></div>
          <Toggle
            on={app.legendPinned}
            label="Legende in der Fußzeile anheften"
            title="Legende dauerhaft unter dem Chart zeigen (je Gerät gemerkt)"
            testid="legend-pin"
            onclick={() => act.toggleLegendPin()}
          />
          <span class="sec">Weitere</span>
        {/if}
        <Toggle
          on={app.tipOn}
          label="Tooltip am Zeiger"
          title="Werte unter dem Zeiger zusätzlich als schwebenden Tooltip am Zeiger zeigen (je Gerät gemerkt)"
          testid="tip-toggle"
          onclick={() => act.toggleTip()}
        />
        <Toggle
          on={app.diagOpen}
          label="Diagnose"
          title="Technische Details (Zeilengröße, Detailstufe, Anfragen) in der Fußzeile"
          testid="diag-toggle"
          onclick={() => act.toggleDiag()}
        />
        <button
          data-testid="copy-link"
          title="Link mit allen Einstellungen in die Zwischenablage kopieren"
          onclick={copy}
        >
          {copied === 'ok'
            ? '✓ Link kopiert'
            : copied === 'fail'
              ? 'Kopieren nicht möglich'
              : 'Link kopieren'}
        </button>
        <!-- Setup-Labor (LAB-3b): eigene Seite, statischer Link – kein Abruf im Ladepfad des Charts -->
        <a
          class="menu-link"
          href="./lab.html"
          data-testid="lab-link"
          title="Setup-Labor: Ergebnisse der ausgewerteten Setups (eigene Seite, nur lesend)"
        >
          Labor – Setup-Ergebnisse
        </a>
        <span class="sec">Tastenkürzel (Fokus im Chart)</span>
        <dl class="keys" data-testid="keys">
          {#each KEYS as [k, d] (k)}<dt>{k}</dt>
            <dd>{d}</dd>{/each}
        </dl>
      </Popover>
    </span>
  {/if}
</div>

<div class="tb-row row2" data-testid="toolbar-row2" bind:this={row2}>
  {#if ps.view === 'chart'}
    {#if !noLabels}<span class="glabel">Darstellung</span>{/if}
    {#if styleCollapsed}
      <Popover
        label="Darstellung"
        title="Darstellung: Kerzen oder Footprint-Typ, Zeilengröße, Footprint-Marken"
        testid="style-menu"
      >
        {#snippet trigger()}{styleLabel} ▾{/snippet}
        <span class="sec">Darstellung</span>
        {@render styleSeg()}
        {@render rowSelect()}
        <span class="sec">Footprint-Marken</span>
        {@render marks()}
      </Popover>
    {:else}
      {@render styleSeg()}
      {@render rowSelect()}
      <Popover
        label="Footprint-Marken"
        title={candles
          ? 'Footprint-Marken (bei Kerzen ohne Wirkung)'
          : 'Footprint-Marken: Balken, POC, Δ-POC, Bar-VA, Färbung'}
        testid="marks-menu"
        triggerClass="icon"
        disabled={candles}
      >
        {#snippet trigger()}⚙{/snippet}
        <span class="sec">Footprint-Marken</span>
        {@render marks()}
      </Popover>
    {/if}
    {#if !noLabels}<span class="glabel">Ebenen</span>{/if}
    {#if layersCollapsed}
      <Popover
        label="Ebenen"
        title="Ebenen: Imbalance, Profil, Big Trades, Liquidationen, Refill, CVD-Divergenz, Tiefe, Volumenbalken, CVD, Stats"
        testid="layers-menu"
      >
        {#snippet trigger()}Ebenen ({[
            fpo.imbalance,
            ps.profileOn,
            ps.btOn,
            ps.lqOn || ps.lqz.on,
            ps.rf.on,
            ps.dp.on,
            ...SUB_PANE_TOGGLES.map((t) => ps.panes[t.id]),
            fpo.stats,
          ].filter(Boolean).length}) ▾{/snippet}
        <span class="sec">Ebenen</span>
        {@render layers(true)}
      </Popover>
    {:else}
      {@render layers(false)}
    {/if}
    {#if !noLabels}<span class="glabel">Werkzeug</span>{/if}
    <button
      class="tool"
      class:active={ps.tool === 'range'}
      aria-pressed={ps.tool === 'range'}
      data-testid="tool-range"
      disabled={!ps.ready}
      title={`Bereichsprofil: Volumenprofil über einen gewählten Zeitraum – zwei Klicks in den Chart, Anfang und Ende (Bar-genau); Esc bricht ab. Zum Messen von Preis/Zeit/Volumen: Werkzeug „Messen“ (D) links. ${
        prof.mode === 'off'
          ? 'Das Profil zeigt danach nur den Bereich.'
          : prof.mode === 'daily'
            ? 'Das Profil zeigt danach Tage + Bereich.'
            : ''
      }`}
      aria-label="Bereichsprofil"
      onclick={() => act.toggleRange()}
    >
      {toolCompact ? '⟷' : '⟷ Bereichsprofil'}
    </button>
    {#if prof.range}
      <button
        class="icon"
        data-testid="range-clear"
        title="Bereichsprofil entfernen"
        aria-label="Bereichsprofil entfernen"
        onclick={() => act.clearRange()}
      >
        ✕
      </button>
    {/if}
  {:else}
    {#if !noLabels}<span class="glabel">Darstellung</span>{/if}
    <Segmented
      options={TPO_LOD_OPTS}
      value={ps.tpo.blocks ? 'blocks' : 'letters'}
      label="TPO-Darstellung"
      onchange={(v) => act.setTpo({ blocks: v === 'blocks' })}
    />
    {#if !tpoTogglesInMenu}
      <Toggle
        on={ps.tpo.split}
        label="Split"
        title="Split: jeder Buchstabe in seiner eigenen Spalte (Spalte = Block)"
        testid="tpo-split"
        onclick={() => act.setTpo({ split: !ps.tpo.split })}
      />
      {#if !noLabels}<span class="glabel">Ebenen</span>{/if}
      <Toggle
        on={ps.tpo.volume}
        label="Volumen"
        title="Volumenprofil rechts neben jedem TPO-Profil"
        testid="tpo-volume"
        onclick={() => act.setTpo({ volume: !ps.tpo.volume })}
      />
    {/if}
    <Popover
      label="TPO-Einstellungen"
      title="TPO: Blockgröße, Initial Balance, Zeilengröße"
      testid="tpo-menu"
    >
      {#snippet trigger()}TPO ▾{/snippet}
      <span class="sec">TPO</span>
      {#if tpoTogglesInMenu}
        <Toggle
          on={ps.tpo.split}
          label="Split"
          title="Split: jeder Buchstabe in seiner eigenen Spalte (Spalte = Block)"
          testid="tpo-split"
          onclick={() => act.setTpo({ split: !ps.tpo.split })}
        />
        <Toggle
          on={ps.tpo.volume}
          label="Volumen"
          title="Volumenprofil rechts neben jedem TPO-Profil"
          testid="tpo-volume"
          onclick={() => act.setTpo({ volume: !ps.tpo.volume })}
        />
      {/if}
      <label class="fld">
        Block
        <select
          aria-label="TPO-Blockgröße"
          title="Dauer eines TPO-Blocks (ein Buchstabe)"
          value={String(ps.tpo.blockMin)}
          onchange={(e) => act.setTpo({ blockMin: Number(e.currentTarget.value) })}
        >
          {#each TPO_BLOCK_MINUTES as m (m)}<option value={String(m)}>
              {m < 60 ? `${m} min` : `${m / 60} h`}
            </option>{/each}
        </select>
      </label>
      <label class="fld">
        Initial Balance
        <select
          aria-label="Initial Balance (Minuten)"
          title="Dauer der Initial Balance ab Sitzungsbeginn"
          value={String(ps.tpo.ibMin)}
          onchange={(e) => act.setTpo({ ibMin: Number(e.currentTarget.value) })}
        >
          {#each [30, 60, 90, 120] as m (m)}<option value={String(m)}>{m} min</option>{/each}
        </select>
      </label>
      <label class="fld">
        Zeilengröße
        <select
          aria-label="TPO-Zeilengröße"
          title="Preiszeile der TPO-Profile"
          value={ps.tpo.R === null ? 'auto' : String(ps.tpo.R)}
          onchange={(e) =>
            act.setTpo({
              R: e.currentTarget.value === 'auto' ? null : Number(e.currentTarget.value),
            })}
        >
          <option value="auto">Auto{ps.tro && ps.tro.rAuto ? ` (${ps.tro.rLabel})` : ''}</option>
          {#each ps.profLadder as r (r)}<option value={String(r)}>{label(r)}</option>{/each}
        </select>
      </label>
      <span class="hint-small">
        Sitzungsbeginn und Value-Area-Anteil wie beim Volumenprofil (Profil ▾ in der Chart-Ansicht).
        Blöcke ohne Bars fehlen (Löcher); ein nur teilweise gefüllter Block (z. B. Loch 2026-10-27
        00:02–00:30) ist aus den Quell-Bars nicht erkennbar und zählt mit den vorhandenen Trades.
      </span>
    </Popover>
  {/if}
</div>

{#snippet splitMenu(split: SplitUi)}
  <span class="sec">Split View</span>
  <Toggle
    on={split.xhair}
    label="Fadenkreuz koppeln"
    title="Zeit unter dem Zeiger im anderen Panel zeigen (gleiches Symbol: auch der Preis; TPO: Tagesspalte) – je Gerät gemerkt"
    testid="split-xhair"
    onclick={() => split.setXhair(!split.xhair)}
  />
  <Toggle
    on={split.range && !split.rangeReason}
    label="Zeitbereich synchronisieren"
    title={split.rangeReason
      ? `Zeitbereich synchronisieren: ${split.rangeReason}`
      : 'Verschieben/Zoomen einer Seite verschiebt die andere mit (gleicher Zeitrahmen, beide Chart) – je Gerät gemerkt'}
    testid="split-range"
    disabled={!split.on || !!split.rangeReason}
    onclick={() => split.setRange(!split.range)}
  />
  {#if split.on && split.rangeReason}
    <span class="hint-small" data-testid="split-range-reason">
      Zeitbereich: {split.rangeReason}
    </span>
  {/if}
  {#if split.on && split.narrow}
    <button
      data-testid="split-close-shown"
      title="Das angezeigte Panel schließen – das andere bleibt"
      onclick={() => split.close()}
    >
      ✕ Angezeigtes Panel schließen
    </button>
  {/if}
  <button
    data-testid="split-swap"
    disabled={!split.on}
    title="Linkes und rechtes Panel tauschen"
    onclick={() => split.swap()}
  >
    ⇄ Seiten tauschen
  </button>
  <button
    data-testid="split-reset"
    disabled={!split.on || split.narrow || split.sp === 0.5}
    title="Teiler in die Mitte (auch Doppelklick auf den Teiler)"
    onclick={() => split.resetSp()}
  >
    Teiler 50 %
  </button>
  <span class="hint-small">
    Klick oder Tab in ein Panel macht es aktiv; Tastenkürzel wirken nur dort. Zeichnungen und
    Rückgängig gelten je Symbol in beiden Panels. „Split" aus behält das linke Panel.
  </span>
{/snippet}

{#snippet styleSeg()}
  <!-- Eine Auswahl (P1-4): genau eine Darstellung aktiv; Kerzen = Footprint aus, Typ bleibt gemerkt -->
  <Segmented
    options={STYLE_OPTS}
    value={ps.style}
    label="Darstellung"
    testid="style-group"
    onchange={(v) => act.chooseStyle(v)}
  />
{/snippet}

{#snippet rowSelect()}
  <label
    class="inl"
    title={candles
      ? 'Zeilengröße des Footprints (bei Kerzen ohne Wirkung)'
      : 'Zeilengröße des Footprints'}
  >
    <span class="inl-l">Zeile</span>
    <select
      aria-label="Zeilengröße"
      class="row-select"
      data-testid="row-select"
      disabled={candles}
      value={ps.rMode}
      onchange={(e) => act.chooseR(e.currentTarget.value)}
    >
      <option value="auto">auto{ps.ro && ps.ro.rAuto ? ` (${ps.ro.rLabel})` : ''}</option>
      {#each ps.rOptions as r (r)}<option value={String(r)}>{label(r)}</option>{/each}
    </select>
  </label>
{/snippet}

{#snippet marks()}
  <div class="col" class:dim={candles}>
    <Toggle
      on={fpo.mode === 'profile'}
      label="Balken statt Box"
      title="Profil im Footprint: Balken je Zeile (Länge ∝ Wert / Maximum im Bar) statt gefärbter Box"
      testid="mark-bars"
      disabled={candles}
      onclick={() => act.setFp({ mode: fpo.mode === 'profile' ? 'box' : 'profile' })}
    />
    <Toggle
      on={fpo.poc}
      label="POC je Bar"
      title="POC je Bar (gelber Rahmen)"
      testid="mark-poc"
      disabled={candles}
      onclick={() => act.setFp({ poc: !fpo.poc })}
    />
    <Toggle
      on={fpo.deltaPoc}
      label="Δ-POC"
      title="Delta-POC je Bar: Zeile mit größtem |Delta|, Rahmen türkis (+) bzw. orange (−)"
      testid="mark-dpoc"
      disabled={candles}
      onclick={() => act.setFp({ deltaPoc: !fpo.deltaPoc })}
    />
    <Toggle
      on={fpo.barVa}
      label="Bar-VA"
      title="Value Area je Bar (VA-% wie beim Profil) als schmaler Balken links der Spalte (ab 12 px Bar-Abstand)"
      testid="mark-bva"
      disabled={candles}
      onclick={() => act.setFp({ barVa: !fpo.barVa })}
    />
    <span class="sub">Färbung</span>
    <Segmented
      options={COLOR_OPTS}
      value={ps.colorMode}
      label="Färbung"
      disabled={candles}
      onchange={(v) => act.setColorMode(v)}
    />
    <span class="sub">Bezug</span>
    <Segmented
      options={SCOPE_OPTS}
      value={ps.colorScope}
      label="Bezug der Färbung"
      disabled={candles}
      onchange={(v) => act.setColorScope(v)}
    />
  </div>
{/snippet}

{#snippet layers(inline: boolean)}
  <SplitButton
    label="Imbalance"
    on={fpo.imbalance}
    {inline}
    testid="layer-imb"
    title="Imbalances (Markierung am Zellrand) und Stacked Imbalances (Zone, nach rechts projiziert)"
    settingsTitle="Imbalance: Faktor, Mindestdifferenz, Stacked, Optionen"
    ontoggle={() => act.setFp({ imbalance: !fpo.imbalance })}
  >
    <span class="sec">Imbalance</span>
    <label class="fld">
      Faktor
      <select
        aria-label="Imbalance-Faktor"
        title="Imbalance ab diesem Verhältnis Ask : Bid (diagonal)"
        value={String(fpo.imb.ratio)}
        onchange={(e) => act.setImb({ ratio: Number(e.currentTarget.value) })}
      >
        {#each ratioOptions as r (r)}<option value={String(r)}>{r} %</option>{/each}
      </select>
    </label>
    <label class="fld">
      Mindestdifferenz
      <select
        aria-label="Imbalance-Mindestdifferenz"
        title="Mindestdifferenz Ask − Bid für eine Imbalance"
        value={String(fpo.imb.minDiff)}
        onchange={(e) => act.setImb({ minDiff: Number(e.currentTarget.value) })}
      >
        {#each minDiffOptions as m (m)}<option value={String(m)}>
            {exactDecimal(m, qd)}
            {ps.base}
          </option>{/each}
      </select>
    </label>
    <label class="fld">
      Stacked ab
      <select
        aria-label="Stacked-Länge"
        title="Stacked Imbalance ab so vielen aufeinanderfolgenden Zeilen"
        value={String(fpo.imb.stack)}
        onchange={(e) => act.setImb({ stack: Number(e.currentTarget.value) })}
      >
        {#each stackOptions as n (n)}<option value={String(n)}>{n} Zeilen</option>{/each}
      </select>
    </label>
    <label
      class="chk"
      title="Auch eine Gegenseite ohne Volumen (0) zählt als Imbalance, wenn die Mindestdifferenz erreicht ist"
    >
      <input
        type="checkbox"
        checked={fpo.imb.includeZero}
        onchange={(e) => act.setImb({ includeZero: e.currentTarget.checked })}
      /> Gegenseite 0 zählt
    </label>
    <label
      class="chk"
      title="Ask und Bid derselben Preiszeile vergleichen statt diagonal (Ask gegen Bid eine Zeile tiefer)"
    >
      <input
        type="checkbox"
        checked={fpo.imb.horizontal}
        onchange={(e) => act.setImb({ horizontal: e.currentTarget.checked })}
      /> horizontal statt diagonal
    </label>
  </SplitButton>
  <SplitButton
    label="Profil"
    on={ps.profileOn}
    {inline}
    testid="layer-profile"
    title={ps.profileOn
      ? 'Volumenprofil ausschalten'
      : 'Volumenprofil einschalten (zuletzt gewählte Sitzungen)'}
    settingsTitle="Volumenprofil: Sitzungen, Anzeige, Value Area, Skala, Zeilenhöhe, Sitzungsbeginn"
    ontoggle={() => act.toggleProfile()}
  >
    <span class="sec">Volumenprofil</span>
    <span class="sub">Sitzungen</span>
    <Segmented
      options={SESSION_OPTS}
      value={prof.mode === 'off' ? null : prof.mode}
      label="Profil: Sitzungen"
      testid="profile-mode"
      onchange={(v) => act.setProf({ mode: v })}
    />
    <span class="sub">Anzeige</span>
    <Segmented
      options={PVIEW_OPTS}
      value={prof.view}
      label="Profil: Anzeige"
      testid="profile-view"
      onchange={(v) => act.setProf({ view: v })}
    />
    <!-- Value Area: Schalter und Anteil in einer Zeile (P2-3) -->
    <div class="row">
      <Toggle
        on={prof.showVa}
        label="Value Area"
        title="Value Area anzeigen (Fläche + VAH/VAL)"
        testid="profile-va"
        onclick={() => act.setProf({ showVa: !prof.showVa })}
      />
      <select
        aria-label="Value-Area-Anteil"
        title="Anteil des Volumens in der Value Area (gilt auch für TPO und Bar-VA)"
        value={String(prof.va)}
        onchange={(e) => act.setProf({ va: Number(e.currentTarget.value) })}
      >
        {#each VA_OPTS.includes(prof.va) ? VA_OPTS : [...VA_OPTS, prof.va].sort((a, b) => a - b) as v (v)}<option
            value={String(v)}
          >
            {v} %
          </option>{/each}
      </select>
    </div>
    <Toggle
      on={prof.extend}
      label="POC/VAH/VAL verlängern (naked)"
      title="POC/VAH/VAL nach rechts verlängern, bis der Preis sie erreicht (naked)"
      testid="profile-extend"
      onclick={() => act.setProf({ extend: !prof.extend })}
    />
    <span class="sub">Skala</span>
    <Segmented
      options={SCALE_OPTS}
      value={prof.scale}
      label="Profil: Skala"
      onchange={(v) => act.setProf({ scale: v })}
    />
    <label class="fld">
      Zeilenhöhe
      <select
        aria-label="Profil-Zeilengröße"
        title="Preiszeile des Volumenprofils"
        value={prof.R === null ? 'auto' : String(prof.R)}
        onchange={(e) =>
          act.setProf({
            R: e.currentTarget.value === 'auto' ? null : Number(e.currentTarget.value),
          })}
      >
        <option value="auto">
          auto{ps.pro && ps.pro.rAuto && ps.pro.rLabel ? ` (${ps.pro.rLabel})` : ''}
        </option>
        {#each ps.profLadder as r (r)}<option value={String(r)}>{label(r)}</option>{/each}
      </select>
    </label>
    <label class="fld">
      Sitzungsbeginn
      <select
        aria-label="Tagesbeginn (UTC-Offset in Stunden)"
        title="Sitzungsbeginn (gilt für Profil, TPO, Bar-VA und Stats-CVD)"
        value={String(prof.offsetH)}
        onchange={(e) => act.setProf({ offsetH: Number(e.currentTarget.value) })}
      >
        {#each OFFSETS as o (o)}<option value={String(o)}>{offsetLabel(o)}</option>{/each}
      </select>
    </label>
    <span class="hint-small">
      Sitzungsbeginn und VA % gelten auch für TPO, Bar-VA und Stats-CVD
    </span>
    {#if prof.range}
      <button title="Bereichsprofil entfernen" onclick={() => act.clearRange()}>
        ✕ Bereich entfernen
      </button>
    {/if}
  </SplitButton>
  <SplitButton
    label="Big Trades"
    on={ps.btOn}
    {inline}
    testid="bt-toggle"
    disabled={!ps.btOn && btUnavailable}
    title={btUnavailable
      ? `Big Trades für ${ps.sym} nicht verfügbar (keine Untergrenze)`
      : 'Big Trades: einzelne große Orders (Notional ≥ Schwelle) als Kreise an Bar-Zeit und VWAP; Größe wächst mit dem Notional, Rand ab 2,5× / 10× der Schwelle'}
    settingsTitle="Big Trades: Schwelle"
    ontoggle={() => act.toggleBt()}
    align="end"
  >
    <span class="sec">Big Trades</span>
    {#if ps.btFloor !== null && ps.btMin !== null}
      <span class="sub">Schwelle (Notional der Order)</span>
      <div class="row">
        <button
          title="Schwelle eine Stufe niedriger"
          aria-label="Schwelle niedriger"
          data-testid="bt-down"
          disabled={ps.btMin <= ps.btFloor}
          onclick={() => act.setBtMin(stepAfter(btSteps, ps.btMin!, -1))}
        >
          −
        </button>
        <select
          aria-label="Big-Trades-Schwelle"
          data-testid="bt-min"
          title={`Schwelle in USDT (Notional der Order); nie unter der gespeicherten Untergrenze ${groupThousands(String(ps.btFloor))} USDT`}
          value={String(ps.btMin)}
          onchange={(e) => act.setBtMin(Number(e.currentTarget.value))}
        >
          {#each btSteps as v (v)}<option value={String(v)}>≥ {fmtUsdtCompact(v)}</option>{/each}
        </select>
        <button
          title="Schwelle eine Stufe höher"
          aria-label="Schwelle höher"
          data-testid="bt-up"
          disabled={ps.btMin >= btSteps[btSteps.length - 1]!}
          onclick={() => act.setBtMin(stepAfter(btSteps, ps.btMin!, 1))}
        >
          +
        </button>
      </div>
      <span class="hint-small" data-testid="bt-floor">
        Untergrenze {groupThousands(String(ps.btFloor))} USDT (darunter speichert der Server keine Big
        Trades); die Schwelle wird je Symbol gemerkt.
      </span>
    {:else if btUnavailable}
      <span class="hint-small">Big Trades für {ps.sym} nicht verfügbar.</span>
    {:else}
      <span class="hint-small">Schwelle wird geladen …</span>
    {/if}
  </SplitButton>
  <SplitButton
    label="Liquidationen"
    on={ps.lqOn}
    {inline}
    testid="lq-toggle"
    disabled={!ps.lqOn && lqUnavailable}
    title={lqUnavailable
      ? `Liquidationen für ${ps.sym} nicht aufgezeichnet`
      : 'Liquidationen (Binance): ▼ magenta = Long liquidiert (Zwangsverkauf), ▲ cyan = Short liquidiert (Zwangskauf); Größe nach Notional ab der Schwelle. Unvollständig laut Börse.'}
    settingsTitle="Liquidationen: gemeldet / geschätzt"
    ontoggle={() => act.toggleLq()}
    align="end"
  >
    <span class="sec">Liquidationen – gemeldet</span>
    <span class="sub">
      <span style="color:#d64fd6">▼</span> Long liquidiert ·
      <span style="color:#26c6da">▲</span> Short liquidiert
    </span>
    {#if ps.lqMin !== null}
      <span class="sub">Schwelle der Marker (Notional)</span>
      <div class="row">
        <button
          title="Schwelle eine Stufe niedriger"
          aria-label="Schwelle niedriger"
          data-testid="lq-down"
          disabled={ps.lqMin <= LIQ_STEPS[0]!}
          onclick={() => act.setLqMin(liqStepAfter(ps.lqMin!, -1))}
        >
          −
        </button>
        <select
          aria-label="Liquidations-Schwelle"
          data-testid="lq-min"
          title="Marker ab diesem Notional (USDT); je Symbol gemerkt"
          value={String(ps.lqMin)}
          onchange={(e) => act.setLqMin(Number(e.currentTarget.value))}
        >
          {#each lqSteps as v (v)}<option value={String(v)}>≥ {fmtUsdtShort(v)}</option>{/each}
        </select>
        <button
          title="Schwelle eine Stufe höher"
          aria-label="Schwelle höher"
          data-testid="lq-up"
          disabled={ps.lqMin >= LIQ_STEPS[LIQ_STEPS.length - 1]!}
          onclick={() => act.setLqMin(liqStepAfter(ps.lqMin!, 1))}
        >
          +
        </button>
      </div>
    {/if}
    <label
      class="chk"
      title="Marker derselben Position, die sich auf dem Bildschirm überlagern, als Kaskade zusammenfassen (Dreieck mit Doppelrand und Anzahl ×n, Größe nach Σ Notional); löst sich beim Hineinzoomen auf"
    >
      <input
        type="checkbox"
        data-testid="lq-cluster"
        checked={ps.lqCluster}
        onchange={() => act.toggleLqCluster()}
      />
      Kaskaden bündeln
    </label>
    <label
      class="chk"
      title="Stats-Zeilen „Liq Long“ und „Liq Short“: Σ Notional je Bar (Untergrenze)"
    >
      <input
        type="checkbox"
        data-testid="lq-rows"
        checked={lqRowsOn}
        onchange={() => act.toggleLqRows()}
      />
      Histogramm je Bar (Stats-Zeilen)
    </label>
    <span class="sec">Liquidationen – geschätzt</span>
    {#if lqzText}
      <span class="hint-small" data-testid="lq-estimated">{lqzText}</span>
    {:else}
      <label
        class="chk"
        title="Heatmap der geschätzten Liquidationszonen (Modell LZ1 aus OI-Zuwachs, Kurs und angenommenen Hebeln) unter Kerzen/Footprint; Labels der stärksten offenen Zonen am rechten Rand. Rechnet im Browser (Worker)."
      >
        <input
          type="checkbox"
          data-testid="lqz-on"
          checked={ps.lqz.on}
          onchange={() => act.setLqz({ on: !ps.lqz.on })}
        />
        Zonen anzeigen <span class="ramp" style:background={GLOW}></span>
      </label>
      <span class="sub">Hebelprofil (Anteil je Stufe; auf 100 % normiert · Summe {lqzSum} %)</span>
      <div class="lev-grid" data-testid="lqz-lev">
        {#each LZ_LEVELS as L, i (L)}
          <label class="lev" title={`Anteil der Positionen mit ${L}× Hebel`}>
            <span>{L}×</span>
            <select
              aria-label={`Anteil ${L}×`}
              data-testid={`lqz-lev-${L}`}
              value={String(ps.lqz.lev[i] ?? 0)}
              onchange={(e) => {
                const lev = [...ps.lqz.lev];
                lev[i] = Number(e.currentTarget.value);
                // nie alles 0: dann bleibt das Profil
                if (lev.some((x) => x > 0)) act.setLqz({ lev });
                else e.currentTarget.value = String(ps.lqz.lev[i] ?? 0);
              }}
            >
              {#each withStep(LQZ_LEV_STEPS, ps.lqz.lev[i] ?? 0) as v (v)}<option value={String(v)}>
                  {v} %
                </option>{/each}
            </select>
          </label>
        {/each}
      </div>
      <div class="row">
        <button
          data-testid="lqz-lev-default"
          title="Standardprofil: 10×, 25×, 50×, 100× je 25 %"
          onclick={() => act.setLqz({ lev: [...LQZ_DEFAULT_LEV] })}
        >
          Standard
        </button>
      </div>
      <span class="sub">Rückblick (Alter der Positionen höchstens)</span>
      <div class="row">
        {#each LZ_LOOKBACK_DAYS as d (d)}
          <button
            class:active={ps.lqz.lb === d}
            aria-pressed={ps.lqz.lb === d}
            data-testid={`lqz-lb-${d}`}
            onclick={() => act.setLqz({ lb: d })}
          >
            {d} T
          </button>
        {/each}
      </div>
      <span class="sub">Halbwertszeit (ältere Positionen zählen weniger)</span>
      <div class="row">
        {#each LZ_HALF_LIFE_DAYS as d (d)}
          <button
            class:active={ps.lqz.hl === d}
            aria-pressed={ps.lqz.hl === d}
            data-testid={`lqz-hl-${d}`}
            onclick={() => act.setLqz({ hl: d })}
          >
            {d === 0 ? 'aus' : `${d} T`}
          </button>
        {/each}
      </div>
      <span class="sub">Darstellung</span>
      <div class="row">
        <select
          aria-label="Schwelle der Zonen"
          data-testid="lqz-min"
          title="Zellen unter diesem Anteil des Bezugs (p99 der sichtbaren Zellen) bleiben leer"
          value={String(ps.lqz.min)}
          onchange={(e) => act.setLqz({ min: Number(e.currentTarget.value) })}
        >
          {#each withStep(LQZ_MIN_STEPS, ps.lqz.min) as v (v)}<option value={String(v)}>
              ab {v} %
            </option>{/each}
        </select>
        <button
          class:active={ps.lqz.scale === 'sqrt'}
          aria-pressed={ps.lqz.scale === 'sqrt'}
          data-testid="lqz-sqrt"
          onclick={() => act.setLqz({ scale: 'sqrt' })}
        >
          Wurzel
        </button>
        <button
          class:active={ps.lqz.scale === 'lin'}
          aria-pressed={ps.lqz.scale === 'lin'}
          data-testid="lqz-lin"
          onclick={() => act.setLqz({ scale: 'lin' })}
        >
          linear
        </button>
      </div>
      <div class="row">
        <select
          aria-label="Deckkraft der Zonen"
          data-testid="lqz-opacity"
          value={String(ps.lqz.opacity)}
          onchange={(e) => act.setLqz({ opacity: Number(e.currentTarget.value) })}
        >
          {#each withStep(LQZ_OPACITY_STEPS, ps.lqz.opacity) as v (v)}<option value={String(v)}>
              Deckkraft {v} %
            </option>{/each}
        </select>
        <select
          aria-label="Labels je Seite"
          data-testid="lqz-n"
          title="Labels der stärksten offenen Zonen je Seite am rechten Rand"
          value={String(ps.lqz.n)}
          onchange={(e) => act.setLqz({ n: Number(e.currentTarget.value) })}
        >
          {#each Array.from({ length: LQZ_N_MAX + 1 }, (_, i) => i) as v (v)}<option
              value={String(v)}
            >
              {v === 0 ? 'keine Labels' : `${v} Labels je Seite`}
            </option>{/each}
        </select>
      </div>
      <span class="hint-small" data-testid="lq-estimated">
        {LQZ_NOTE}. Bänder beginnen, wo Positionen entstanden, und enden in der Kerze, die sie
        abräumt.
      </span>
    {/if}
    <span class="hint-small">{LIQ_INCOMPLETE_NOTE}.</span>
  </SplitButton>
  <SplitButton
    label="Refill"
    on={ps.rf.on}
    {inline}
    testid="rf-toggle"
    disabled={!ps.rf.on && rfUnavailable}
    title={rfUnavailable
      ? rfText || `Refill für ${ps.sym} nicht verfügbar`
      : `Refill (Schätzung, vorläufig): an einer Preisstufe wurde gehandelt, der Preis hielt und das sichtbare Buch lud nach. ◆ blau = Bid-Stufe (Käufer laden nach), ◆ orange = Ask-Stufe (Verkäufer laden nach); Größe nach gehandeltem Volumen. ${RFL_NOTE}.`}
    settingsTitle="Refill: vorläufige Regel"
    ontoggle={() => act.toggleRf()}
    align="end"
  >
    <span class="sec">Refill (Schätzung, vorläufig)</span>
    <span class="sub">
      <span style:color={RFL_BID_COLOR}>◆</span> Bid-Stufe – Käufer laden nach ·
      <span style:color={RFL_ASK_COLOR}>◆</span> Ask-Stufe – Verkäufer laden nach
    </span>
    {#if rfText}
      <span class="hint-small" data-testid="rf-unavailable">{rfText}</span>
    {/if}
    {#if ps.rf.min !== null}
      <span class="sub">Mindestgröße: gehandelt G an der Stufe (je Symbol gemerkt)</span>
      <div class="row">
        <button
          title="Mindestgröße eine Stufe niedriger"
          aria-label="Mindestgröße niedriger"
          data-testid="rf-down"
          disabled={ps.rf.min <= rfMinSteps[0]!}
          onclick={() => act.setRf({ min: rflStepAfter(rfMinSteps, ps.rf.min!, -1) })}
        >
          −
        </button>
        <select
          aria-label="Refill-Mindestgröße"
          data-testid="rf-min"
          title="nur Stufen, an denen mindestens so viel gehandelt wurde (G · Preis, USDT)"
          value={String(ps.rf.min)}
          onchange={(e) => act.setRf({ min: Number(e.currentTarget.value) })}
        >
          {#each rfMinSteps as v (v)}<option value={String(v)}>G ≥ {fmtUsdtK(v)}</option>{/each}
        </select>
        <button
          title="Mindestgröße eine Stufe höher"
          aria-label="Mindestgröße höher"
          data-testid="rf-up"
          disabled={ps.rf.min >= rfMinSteps[rfMinSteps.length - 1]!}
          onclick={() => act.setRf({ min: rflStepAfter(rfMinSteps, ps.rf.min!, 1) })}
        >
          +
        </button>
      </div>
    {/if}
    <span class="sub">Mindest-Nachschub N (Anteil von G)</span>
    <div class="row">
      <select
        aria-label="Refill-Mindest-Nachschub"
        data-testid="rf-n"
        title="Nachschub N = gehandelt − (sichtbar vorher − sichtbar 1 s danach), eine Untergrenze; 0 % = nur N > 0"
        value={String(ps.rf.nPct)}
        onchange={(e) => act.setRf({ nPct: Number(e.currentTarget.value) })}
      >
        {#each rfNSteps as v (v)}<option value={String(v)}>
            {v === 0 ? 'N > 0' : `N ≥ ${v} % von G`}
          </option>{/each}
      </select>
    </div>
    <span class="sub">Preis hält: Durchbruch ab</span>
    <div class="row">
      <select
        aria-label="Refill-Durchbruchsgrenze"
        data-testid="rf-x"
        title="Kein Durchbruch: vom Beginn der Episode bis 10 s nach ihrem Ende höchstens so weit (Basispunkte des Preises) jenseits der Stufe gehandelt; die Stufe ist 1 s nach dem Ende noch sichtbar"
        value={String(ps.rf.xBp)}
        onchange={(e) => act.setRf({ xBp: Number(e.currentTarget.value) })}
      >
        {#each rfXSteps as v (v)}<option value={String(v)}>{v} Bp in 10 s</option>{/each}
      </select>
    </div>
    <span class="sub">Sichtbar vorher mindestens (V0 · Preis, je Symbol gemerkt)</span>
    <div class="row">
      <select
        aria-label="Refill sichtbar vorher mindestens"
        data-testid="rf-v0"
        title="Nur Stufen, an denen vor dem ersten Trade schon mindestens so viel sichtbar war: unterscheidet „eine Wand wird nachgeladen“ (hoch) von „die Wand entsteht erst nach dem ersten Treffer“ (0). Standard 0 = keine Bedingung."
        value={String(ps.rf.v0Min ?? 0)}
        onchange={(e) => act.setRf({ v0Min: Number(e.currentTarget.value) })}
      >
        {#each rfV0Steps as v (v)}<option value={String(v)}>
            {v === 0 ? 'keine Bedingung' : `V0 ≥ ${fmtUsdtK(v)} USDT`}
          </option>{/each}
      </select>
    </div>
    <label
      class="chk"
      title="Nur Stufen, an denen vor dem ersten Trade schon Volumen sichtbar war (V0 > 0). Aus: auch Stufen, die erst im selben 100-ms-Takt erschienen – dort ist „nachgeladen“ nicht von „neu gestellt“ zu unterscheiden."
    >
      <input
        type="checkbox"
        data-testid="rf-pre"
        checked={ps.rf.pre}
        onchange={() => act.setRf({ pre: !ps.rf.pre })}
      />
      Stufe vorher sichtbar (V0 &gt; 0)
    </label>
    <label
      class="chk"
      title="Ortsfilter: nur Stufen nahe (± 5 Bp) Vortageshoch/-tief und VAH/VAL des Vortags (UTC) oder am 4-h-Extrem der vorigen 4 Stunden"
    >
      <input
        type="checkbox"
        data-testid="rf-loc"
        checked={ps.rf.loc === 'levels'}
        onchange={() => act.setRf({ loc: ps.rf.loc === 'levels' ? 'all' : 'levels' })}
      />
      nur an Levels (pdh/pdl, VAH/VAL, 4-h-Extrem)
    </label>
    <span class="hint-small" data-testid="rf-hint">
      {RFL_NOTE}. Nie „versteckte Order“: N ist eine Untergrenze aus dem sichtbaren Buch.
    </span>
  </SplitButton>
  <SplitButton
    label="CVD-Divergenz"
    on={ps.dv.on}
    {inline}
    testid="dv-toggle"
    disabled={!ps.dv.on && dvUnavailable}
    title={dvUnavailable
      ? 'Der Server kündigt die CVD-Divergenz nicht an (älterer Server).'
      : `CVD-Divergenz (${DV_NOTE}): Kurs läuft ein Vortags-Level zum zweiten Mal an und kommt mindestens fast so weit wie beim ersten Mal, aber seit dem ersten Test wurde netto dagegen gehandelt. ▼ am Hoch (von unten angelaufen), ▲ am Tief; hohl = vorläufig, gefüllt = bestätigt. Zeitrahmen bis ${DV_MAX_TF_SEC / 3600} h.`}
    settingsTitle="CVD-Divergenz: Regler"
    ontoggle={() => act.toggleDv()}
    align="end"
  >
    <span class="sec">CVD-Divergenz (Beobachtung)</span>
    <span class="sub">
      <span style:color={DV_UP_COLOR}>▼</span> am Hoch: Preis wieder oben, netto mehr verkauft ·
      <span style:color={DV_DOWN_COLOR}>▲</span> am Tief: Preis wieder unten, netto mehr gekauft
    </span>
    <span class="sub">Schwelle: Netto-Delta zwischen den Tests mindestens</span>
    <div class="row">
      <select
        aria-label="CVD-Divergenz-Schwelle"
        data-testid="dv-q"
        title="Mindestanteil des Netto-Deltas am Volumen zwischen den zwei Tests; eingefrorener Standard 5 %"
        value={String(ps.dv.q)}
        onchange={(e) => act.setDv({ q: Number(e.currentTarget.value) })}
      >
        {#each DV_Q_STEPS as v (v)}<option value={String(v)}>
            {v} % des Volumens{v === 5 ? ' (Standard)' : ''}
          </option>{/each}
      </select>
    </div>
    <label
      class="chk"
      title="Zusätzlich das Hoch/Tief der letzten 4 Stunden – nur wenn es mindestens 60 min alt ist und nicht vom ersten Test selbst gesetzt wurde (sonst wäre es ein gewöhnliches Doppelhoch)"
    >
      <input
        type="checkbox"
        data-testid="dv-ext"
        checked={ps.dv.ext}
        onchange={() => act.setDv({ ext: !ps.dv.ext })}
      />
      4-h-Beobachtung
    </label>
    <label
      class="chk"
      title="Verworfene (Kurs lief zuerst weiter), abgelaufene und durch Datenlücken offene Marker blass zeigen. Ohne diesen Schalter sähe im Rückblick jeder sichtbare Marker wie ein Treffer aus."
    >
      <input
        type="checkbox"
        data-testid="dv-hidden"
        checked={ps.dv.hidden}
        onchange={() => act.setDv({ hidden: !ps.dv.hidden })}
      />
      ausgeblendete zeigen
    </label>
    <span class="hint-small" data-testid="dv-hint">
      {DV_NOTE}. Feste Regel „cvd-div-1“; die Regler ändern nur die Ansicht. Bestätigt heißt nur:
      der Kurs kam danach zuerst 3 Minutenspannen zurück.
    </span>
  </SplitButton>
  <SplitButton
    label="Tiefe"
    on={ps.dp.on}
    {inline}
    testid="dp-toggle"
    title="Tiefe: aktuelle ruhende Limit-Orders (L2) je Preiszeile am rechten Rand – Bids grün, Asks rot; nur der vollständig bekannte Bereich, außerhalb „unbekannt“"
    settingsTitle="Tiefe: Breite und Skalierung"
    ontoggle={() => act.toggleDp()}
    align="end"
  >
    <span class="sec">Tiefe (jetzt)</span>
    <span class="sub">Breite</span>
    <div class="row">
      <select
        aria-label="Breite der Tiefenleiste"
        data-testid="dp-width"
        value={String(ps.dp.w)}
        onchange={(e) => act.setDp({ w: Number(e.currentTarget.value) })}
      >
        {#each DEPTH_WIDTHS.includes(ps.dp.w) ? DEPTH_WIDTHS : [...DEPTH_WIDTHS, ps.dp.w].sort((a, b) => a - b) as v (v)}<option
            value={String(v)}
          >
            {v} px
          </option>{/each}
      </select>
    </div>
    <span class="sub">Skalierung (relativ zum sichtbaren Maximum)</span>
    <div class="row">
      <button
        class:active={ps.dp.scale === 'sqrt'}
        aria-pressed={ps.dp.scale === 'sqrt'}
        data-testid="dp-sqrt"
        onclick={() => act.setDp({ scale: 'sqrt' })}
      >
        Wurzel
      </button>
      <button
        class:active={ps.dp.scale === 'lin'}
        aria-pressed={ps.dp.scale === 'lin'}
        data-testid="dp-lin"
        onclick={() => act.setDp({ scale: 'lin' })}
      >
        linear
      </button>
    </div>
    <span class="hint-small">{DEPTH_NOTE}; zeigt immer den aktuellen Stand (keine Historie).</span>
  </SplitButton>
  {#each SUB_PANE_TOGGLES as t (t.id)}
    {#if t.id === 'cvd'}
      <SplitButton
        label={t.label}
        on={ps.panes[t.id]}
        {inline}
        testid="layer-cvd"
        title={t.title}
        settingsTitle="CVD: Modus"
        ontoggle={() => act.setPane(t.id, !ps.panes[t.id])}
      >
        <span class="sec">CVD-Linie</span>
        <div class="row">
          <button
            class:active={ps.cvdMode === 'day'}
            aria-pressed={ps.cvdMode === 'day'}
            data-testid="cvd-day"
            title="Reset an jeder Tagesgrenze (Sitzungsbeginn, Profil ▾; Standard 00:00 UTC) – gleiche Werte wie „CVD Tag“ im Stats-Grid"
            onclick={() => act.setCvdMode('day')}
          >
            je Tag
          </button>
          <button
            class:active={ps.cvdMode === 'run'}
            aria-pressed={ps.cvdMode === 'run'}
            data-testid="cvd-run"
            title="Fortlaufend ab linkem Bildrand: Nullpunkt = erste sichtbare Kerze (nach einer Datenlücke im Bild neu)"
            onclick={() => act.setCvdMode('run')}
          >
            fortlaufend
          </button>
        </div>
        <span class="hint-small">
          Fortlaufend: Nullpunkt = erste sichtbare Kerze am linken Bildrand (Scrollen verschiebt nur
          den Bezug, Nachladen ändert nichts); nach einer Datenlücke im Bild beginnt die Summe neu.
          Bei Kerzen ab 1 Tag gilt immer „fortlaufend“.
        </span>
      </SplitButton>
    {:else}
      <Toggle
        on={ps.panes[t.id]}
        label={t.label}
        testid={`layer-${t.id}bars`}
        title={t.title}
        cls={inline ? 'layer-inline' : ''}
        onclick={() => act.setPane(t.id, !ps.panes[t.id])}
      />
    {/if}
  {/each}
  <SplitButton
    label="Stats"
    on={fpo.stats}
    {inline}
    testid="layer-stats"
    title="Stats-Grid unter dem Chart (an den Bars ausgerichtet); Höhe am Trenner ziehen (je Gerät gemerkt)"
    settingsTitle="Stats: Zeilen"
    ontoggle={() => act.setFp({ stats: !fpo.stats })}
    align="end"
  >
    <span class="sec">Stats-Zeilen</span>
    <div class="stat-rows">
      {#each basicRows as r (r.id)}
        <label class="chk" title={statRowTitle(r)}>
          <input
            type="checkbox"
            checked={fpo.statsRows.includes(r.id)}
            onchange={() => act.toggleStatRow(r.id)}
          />
          {ROW_NAMES[r.id] ?? r.label}
        </label>
      {/each}
    </div>
    <details class="adv" data-testid="stats-advanced">
      <summary title="Weitere Zeilen, teils aus Zusatzspalten der API">
        Erweitert{advOn > 0 ? ` (${advOn} an)` : ''}
      </summary>
      <div class="stat-rows">
        {#each advRows as r (r.id)}
          <label class="chk" title={statRowTitle(r)}>
            <input
              type="checkbox"
              checked={fpo.statsRows.includes(r.id)}
              onchange={() => act.toggleStatRow(r.id)}
            />
            {ROW_NAMES[r.id] ?? r.label}
          </label>
        {/each}
      </div>
    </details>
    <span class="hint-small">Mindestens eine Zeile bleibt an.</span>
  </SplitButton>
{/snippet}

<style>
  /* Ebene ohne Einstellungen im Menü „Ebenen ▾": linksbündig wie die Split-Buttons darüber */
  :global(.toggle.layer-inline) {
    text-align: left;
  }
  /* feste Zeilenhöhe, kein Umbruch: die Chart-Höhe hängt nie vom Inhalt der Leiste ab */
  .tb-row {
    box-sizing: border-box;
    display: flex;
    flex-wrap: nowrap;
    align-items: center;
    gap: 6px;
    height: 36px;
    min-width: 0;
    padding: 0 8px;
    /* nie scrollbar (auch nicht per Fokus): was nicht passt, klappt vorher ein (toolbar-fit) */
    overflow: clip;
  }
  .tb-row > :global(*) {
    flex: none;
  }
  .row1 {
    border-bottom: 1px solid #1a1f27;
  }
  /* app-weite Elemente: abgesetzt, immer sichtbar (klappen nicht ein) */
  .global {
    display: flex;
    flex: none;
    align-items: center;
    gap: 6px;
    height: 100%;
    padding-left: 8px;
    border-left: 1px solid #2a313c;
  }
  .panel-close {
    color: #8b949e;
  }
  .gwrap {
    display: inline-flex;
    flex: none;
    align-items: center;
  }
  .row2 {
    border-bottom: 1px solid #222934;
  }
  .row1-main {
    display: flex;
    flex: 1 1 0;
    align-items: center;
    gap: 6px;
    min-width: 0;
    height: 100%;
    overflow: clip;
  }
  .row1-main > :global(*) {
    flex: none;
  }
  .row1-main > .spacer {
    flex: 1 1 0;
    min-width: 0;
  }
  .tf-select {
    flex: none;
  }
  .glabel {
    flex: none;
    margin-left: 2px;
    margin-right: -2px;
    color: #8b949e;
    font-size: 10px;
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .glabel:first-child {
    margin-left: 0;
  }
  .sym {
    font-weight: 600;
  }
  .sym-select {
    flex: none;
    max-width: 9.5em;
    font-weight: 600;
  }
  .hdr-price {
    flex: none;
    display: inline-block;
    box-sizing: border-box;
    width: 12ch;
    overflow: hidden;
    white-space: nowrap;
    text-align: right;
    font:
      600 13px/1.4 ui-monospace,
      Menlo,
      monospace;
  }
  .hdr-price.hidden {
    visibility: hidden;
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
  .tb-row :global(.icon) {
    min-width: 26px;
    padding: 0 6px;
  }
  .inl {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 4px;
  }
  /* feste Breite: die wechselnde Auto-Beschriftung ändert das Layout nie */
  .row-select {
    width: 10.5em;
    text-overflow: ellipsis;
  }
  .inl-l {
    color: #8b949e;
    font-size: 12px;
  }
  .tool.active {
    cursor: crosshair;
  }
  /* Inhalte der Aufklappfelder */
  .sec {
    color: #8b949e;
    font-size: 10px;
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .sub {
    margin-bottom: -4px;
    color: #8b949e;
    font-size: 11px;
  }
  .fld {
    display: flex;
    gap: 8px;
    align-items: center;
    justify-content: space-between;
  }
  .chk {
    display: flex;
    gap: 6px;
    align-items: center;
    cursor: pointer;
  }
  .row {
    display: flex;
    gap: 6px;
    align-items: center;
  }
  .col {
    display: flex;
    flex-direction: column;
    gap: 8px;
    align-items: flex-start;
  }
  .col.dim {
    opacity: 0.6;
  }
  .stat-rows {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 4px 14px;
  }
  .adv summary {
    cursor: pointer;
    color: #b3bac4;
  }
  .adv .stat-rows {
    margin-top: 6px;
  }
  /* Etappe B2c: Hebelprofil der geschätzten Zonen (4 × 2) und Farbskala */
  .lev-grid {
    display: grid;
    grid-template-columns: repeat(4, auto);
    gap: 4px 8px;
  }
  .lev {
    display: flex;
    gap: 3px;
    align-items: center;
    font-size: 11px;
  }
  .lev span {
    min-width: 30px;
    color: #b3bac4;
    text-align: right;
  }
  .ramp {
    display: inline-block;
    width: 44px;
    height: 9px;
    border: 1px solid #2b3340;
  }
  .menu-link {
    display: block;
    box-sizing: border-box;
    height: 26px;
    line-height: 24px;
    padding: 0 8px;
    border: 1px solid #2a313c;
    border-radius: 3px;
    background: #171c24;
    color: inherit;
    text-decoration: none;
    white-space: nowrap;
  }
  .menu-link:hover {
    border-color: #4a5566;
  }
  .hint-small {
    max-width: 360px;
    color: #8b949e;
    font-size: 11px;
  }
  .legend-pop {
    max-width: 460px;
    color: #b3bac4;
    font-size: 12px;
  }
  .keys {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 2px 12px;
    margin: 0;
    font-size: 12px;
  }
  .keys dt {
    color: #e6edf3;
    font-family: ui-monospace, Menlo, monospace;
  }
  .keys dd {
    margin: 0;
    color: #8b949e;
  }
</style>
