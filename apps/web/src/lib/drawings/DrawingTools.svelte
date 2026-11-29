<!--
  Werkzeugspalte der Zeichnungen (Etappe 3/4), links neben dem Chart (32 px, Raster-Bereich `tools` des
  Panels): Auswahl · horizontale Linie · Trendlinie/Strahl (Untermenü) · Rechteck · vertikale Linie ·
  Messen · Magnet · ein-/ausblenden · „⋯" (Werkzeug behalten, Export, Import, alle löschen).
  TPO-Ansicht (Etappe 5): Auswahl, horizontale Linie, Rechteck (Preisband) und Messen (Preis) aktiv, die
  übrigen aus – mit erklärendem Tooltip.
  Doppelklick auf ein Zeichenwerkzeug = „Werkzeug behalten" (bleibt nach dem Zeichnen aktiv; auch auf
  ein schon aktives Werkzeug) – angezeigt durch ein kleines Schloss am aktiven Werkzeug.
  Schmal (collapsed): ein einzelner Knopf „✎ ▾" mit allem im Aufklappfeld. Die Spalte hat eine feste
  Breite und beeinflusst die Chart-Höhe nie (überlaufender Inhalt wird abgeschnitten/rollt).
-->
<script lang="ts" module>
  import type { DrawTool, Tool } from '../tools.ts';

  export interface DrawActions {
    setTool(t: Tool): void;
    /** Klick auf ein Zeichenwerkzeug (detail = MouseEvent.detail; ≥ 2 = Doppelklick: behalten) */
    press(t: DrawTool, detail: number): void;
    toggleKeep(): void;
    toggleMagnet(): void;
    toggleVisible(): void;
    exportFile(): void;
    importFile(): void;
    /** alle Zeichnungen des Symbols löschen (nach Rückfrage) */
    clearAll(): void;
  }
</script>

<script lang="ts">
  import Popover from '../ui/Popover.svelte';
  import Toggle from '../ui/Toggle.svelte';
  import ToolIcon, { type IconName } from './ToolIcon.svelte';
  import type { PanelState } from '../panel-state.svelte.ts';
  import type { AppState } from '../app-state.svelte.ts';
  import { isDrawTool, isPointerTool, toolInTpo, TOOL_NAMES, TPO_TOOL_OFF } from '../tools.ts';

  interface Props {
    ps: PanelState;
    app: AppState;
    da: DrawActions;
    collapsed: boolean;
    /** Zahl der Zeichnungen des Symbols */
    count: number;
    /** Hinweis zum Speicher (z. B. „nur bis zum Neuladen") oder '' */
    storeNote: string;
  }
  let { ps, app, da, collapsed, count, storeNote }: Props = $props();

  const enabled = $derived(ps.ready);
  const tpo = $derived(ps.view === 'tpo');
  /**
   * Werkzeug in dieser Ansicht nicht verfügbar (TPO: keine lineare Zeitachse). Als aria-disabled statt
   * disabled, damit der Tooltip mit der Begründung in allen Browsern erscheint; Klicks bleiben wirkungslos.
   */
  const na = (t: Tool) => tpo && !toolInTpo(t);
  const off = (t: Tool) => !enabled || na(t);
  /** zuletzt gewählte Variante der Linie (Trendlinie/Strahl) für den Hauptknopf */
  let lineKind = $state<'trend' | 'ray'>('trend');
  $effect(() => {
    if (ps.tool === 'trend' || ps.tool === 'ray') lineKind = ps.tool;
  });
  let confirmClear = $state(false);
  let lineMenu = $state(false);
  let moreMenu = $state(false);
  let compactMenu = $state(false);

  const KEYS: Partial<Record<Tool, string>> = {
    hline: 'H',
    vline: 'V',
    trend: 'T',
    ray: 'Umschalt+T',
    rect: 'R',
    measure: 'D',
    select: 'Esc',
  };
  const tip = (t: Tool) =>
    tpo && !toolInTpo(t)
      ? `${TOOL_NAMES[t]} – ${TPO_TOOL_OFF}`
      : `${TOOL_NAMES[t]}${KEYS[t] ? ` (${KEYS[t]})` : ''}${
          t === 'measure'
            ? tpo
              ? ' – Preisdifferenz messen (exakt; Zeitwerte nur im Chart). Ziehen oder Klick-Klick; Karte: anheften'
              : ' – Preis, Zeit, Bars, Volumen und Delta von A nach B: ziehen oder Klick-Klick; fast waagrecht = Zeit, fast senkrecht = Preis (Umschalt rastet 0/45/90°). Karte: anheften, als Bereichsprofil anzeigen; Esc entfernt'
            : isDrawTool(t)
              ? `${tpo && t === 'rect' ? ' – im TPO als Preisband über ganze Tage' : ''} – Klick-Klick oder Ziehen; Doppelklick: Werkzeug behalten (Schloss am Werkzeug); Umschalt: 0/45/90° bzw. Quadrat`
              : ' – Zeichnungen auswählen, Griffe ziehen, verschieben; Entf löscht'
        }`;
  const active = (t: Tool) => (isPointerTool(t) ? isPointerTool(ps.tool) : ps.tool === t);
  function pick(t: Tool): void {
    da.setTool(t);
  }
  /**
   * Klick auf ein Zeichenwerkzeug: einfach = wählen (bzw. abwählen). Der zweite Klick eines Doppelklicks
   * (detail ≥ 2) „behält" das Werkzeug immer – auch wenn es vorher schon aktiv war und der erste Klick
   * es abgewählt hat (sonst schaltete ein Doppelklick auf das aktive Werkzeug es aus).
   */
  function press(t: DrawTool, e: MouseEvent): void {
    if (na(t)) return;
    da.press(t, e.detail);
  }
  /** Name für Screenreader: mit „bleibt aktiv", wenn das Werkzeug behalten wird */
  const aria = (t: Tool) => `${TOOL_NAMES[t]}${active(t) && ps.keepTool ? ' (bleibt aktiv)' : ''}`;
  function pickClose(t: Tool): void {
    if (na(t)) return;
    da.setTool(t);
    lineMenu = false;
    compactMenu = false;
  }
  const LIST: { t: Tool; icon: IconName }[] = [
    { t: 'select', icon: 'select' },
    { t: 'hline', icon: 'hline' },
    { t: 'trend', icon: 'trend' },
    { t: 'ray', icon: 'ray' },
    { t: 'rect', icon: 'rect' },
    { t: 'vline', icon: 'vline' },
    { t: 'measure', icon: 'measure' },
  ];
  const compactIcon = $derived<IconName>(isDrawTool(ps.tool) ? (ps.tool as IconName) : 'pen');
</script>

{#snippet keepBadge()}
  <!-- „bleibt aktiv": kleines Schloss oben rechts am Werkzeug -->
  <svg
    class="keep"
    data-testid="draw-kept"
    width="9"
    height="9"
    viewBox="0 0 9 9"
    aria-hidden="true"
  >
    <rect x="1" y="4" width="7" height="4.5" rx="0.8" fill="#f2c94c" />
    <path d="M2.6 4 V2.8 a1.9 1.9 0 0 1 3.8 0 V4" fill="none" stroke="#f2c94c" stroke-width="1.2" />
  </svg>
{/snippet}

{#snippet moreItems()}
  <Toggle
    on={ps.keepTool}
    label="Werkzeug behalten"
    title="Nach dem Zeichnen bleibt das Werkzeug aktiv (sonst zurück auf Auswahl). Auch per Doppelklick auf ein Werkzeug."
    testid="draw-keep"
    onclick={() => da.toggleKeep()}
  />
  <span class="sec">Datei (alle Symbole)</span>
  <div class="row">
    <button
      data-testid="draw-export"
      title="Alle Zeichnungen aller Symbole als JSON-Datei speichern"
      onclick={() => da.exportFile()}
    >
      Exportieren …
    </button>
    <button
      data-testid="draw-import"
      title="Zeichnungen aus einer JSON-Datei dieser App übernehmen (je Zeichnung gewinnt der neuere Stand; rückgängig machbar)"
      onclick={() => da.importFile()}
    >
      Importieren …
    </button>
  </div>
  <span class="sec">{ps.sym}</span>
  {#if confirmClear}
    <div class="confirm" role="alert">
      <span>{count} {count === 1 ? 'Zeichnung' : 'Zeichnungen'} von {ps.sym} löschen?</span>
      <div class="row">
        <button
          class="danger"
          data-testid="draw-clear-confirm"
          onclick={() => {
            confirmClear = false;
            moreMenu = false;
            compactMenu = false;
            da.clearAll();
          }}
        >
          Löschen
        </button>
        <button onclick={() => (confirmClear = false)}>Abbrechen</button>
      </div>
      <span class="hint-small">Rückgängig mit Strg/Cmd+Z oder dem Hinweis im Chart.</span>
    </div>
  {:else}
    <button
      data-testid="draw-clear"
      disabled={count === 0}
      title="Alle Zeichnungen dieses Symbols löschen (mit Rückfrage, rückgängig machbar)"
      onclick={() => (confirmClear = true)}
    >
      Alle Zeichnungen löschen ({count})
    </button>
  {/if}
  {#if storeNote}<span class="hint-small" data-testid="draw-store-note">{storeNote}</span>{/if}
{/snippet}

{#if collapsed}
  <div class="compact" data-testid="draw-compact">
    <Popover
      label="Zeichenwerkzeuge"
      title="Zeichenwerkzeuge"
      testid="draw-compact-menu"
      triggerClass={isDrawTool(ps.tool) ? 'pen active' : 'pen'}
      disabled={!enabled}
      bind:open={compactMenu}
    >
      {#snippet trigger()}<span class="pen-in"><ToolIcon name={compactIcon} /> ▾</span>{/snippet}
      <span class="sec">Zeichnen</span>
      <div class="list">
        {#each LIST as it (it.t)}
          <button
            class="item"
            class:active={active(it.t)}
            aria-pressed={active(it.t)}
            data-testid="draw-tool-{it.t}"
            title={tip(it.t)}
            class:na={na(it.t)}
            aria-disabled={na(it.t)}
            onclick={() => pickClose(it.t)}
          >
            <ToolIcon name={it.icon} />
            {TOOL_NAMES[it.t]}
          </button>
        {/each}
      </div>
      <Toggle
        on={app.drawMagnet}
        label="Magnet"
        title="Magnet: Zeit rastet auf Bar-Beginne, Preis auf O/H/L/C (Footprint: POC; Zeilenmitte nur nah an der Mitte); Strg/Cmd/Alt halten: kurz aus (M)"
        testid="draw-magnet"
        onclick={() => da.toggleMagnet()}
      />
      <Toggle
        on={app.drawVisible}
        label="Zeichnungen zeigen"
        title="Zeichnungen ein-/ausblenden (je Gerät gemerkt)"
        testid="draw-visible"
        onclick={() => da.toggleVisible()}
      />
      {@render moreItems()}
    </Popover>
  </div>
{:else}
  <nav class="col" aria-label="Zeichenwerkzeuge" data-testid="draw-tools">
    <button
      class="tb"
      class:active={active('select')}
      aria-pressed={active('select')}
      aria-label={TOOL_NAMES.select}
      data-testid="draw-tool-select"
      title={tip('select')}
      disabled={!enabled}
      onclick={() => pick('select')}
    >
      <ToolIcon name="select" />
    </button>
    {#each ['hline'] as const as t (t)}
      <button
        class="tb"
        class:active={active(t)}
        class:kept={active(t) && ps.keepTool}
        aria-pressed={active(t)}
        aria-label={aria(t)}
        data-testid="draw-tool-{t}"
        title={tip(t)}
        disabled={!enabled}
        class:na={na(t)}
        aria-disabled={na(t)}
        onclick={(e) => press(t, e)}
      >
        <ToolIcon name={t} />
        {#if active(t) && ps.keepTool}{@render keepBadge()}{/if}
      </button>
    {/each}
    <div class="split">
      <button
        class="tb"
        class:active={active(lineKind)}
        class:kept={active(lineKind) && ps.keepTool}
        aria-pressed={active(lineKind)}
        aria-label={aria(lineKind)}
        data-testid="draw-tool-line"
        title={tip(lineKind)}
        disabled={!enabled}
        class:na={na(lineKind)}
        aria-disabled={na(lineKind)}
        onclick={(e) => press(lineKind, e)}
      >
        <ToolIcon name={lineKind} />
        {#if active(lineKind) && ps.keepTool}{@render keepBadge()}{/if}
      </button>
      <Popover
        label="Linie: Trendlinie oder Strahl"
        title="Trendlinie oder Strahl wählen"
        testid="draw-line-menu"
        triggerClass="caret"
        disabled={off('trend')}
        bind:open={lineMenu}
      >
        {#snippet trigger()}<span class="caret-in" aria-hidden="true"></span>{/snippet}
        <span class="sec">Linie</span>
        {#each ['trend', 'ray'] as const as t (t)}
          <button
            class="item"
            class:active={active(t)}
            aria-pressed={active(t)}
            data-testid="draw-tool-{t}"
            title={tip(t)}
            onclick={() => pickClose(t)}
          >
            <ToolIcon name={t} />
            {TOOL_NAMES[t]}
            <span class="kbd">{KEYS[t]}</span>
          </button>
        {/each}
      </Popover>
    </div>
    {#each ['rect', 'vline', 'measure'] as const as t (t)}
      <button
        class="tb"
        class:active={active(t)}
        class:kept={active(t) && ps.keepTool}
        aria-pressed={active(t)}
        aria-label={aria(t)}
        data-testid="draw-tool-{t}"
        title={tip(t)}
        disabled={!enabled}
        class:na={na(t)}
        aria-disabled={na(t)}
        onclick={(e) => press(t, e)}
      >
        <ToolIcon name={t} />
        {#if active(t) && ps.keepTool}{@render keepBadge()}{/if}
      </button>
    {/each}
    <span class="sep" aria-hidden="true"></span>
    <button
      class="tb"
      class:active={app.drawMagnet}
      aria-pressed={app.drawMagnet}
      aria-label="Magnet"
      data-testid="draw-magnet"
      title="Magnet {app.drawMagnet
        ? 'an'
        : 'aus'} (M): Zeit rastet auf Bar-Beginne, Preis auf O/H/L/C (Footprint: POC; Zeilenmitte nur nah an der Mitte) im Umkreis von 8 px; Strg/Cmd/Alt halten: kurz aus"
      disabled={!enabled}
      onclick={() => da.toggleMagnet()}
    >
      <ToolIcon name="magnet" />
    </button>
    <button
      class="tb"
      class:off={!app.drawVisible}
      aria-pressed={!app.drawVisible}
      aria-label={app.drawVisible ? 'Zeichnungen ausblenden' : 'Zeichnungen einblenden'}
      data-testid="draw-visible"
      title={app.drawVisible
        ? `Zeichnungen ausblenden (${count} für ${ps.sym}; je Gerät gemerkt)`
        : 'Zeichnungen sind ausgeblendet – einblenden'}
      disabled={!enabled}
      onclick={() => da.toggleVisible()}
    >
      <ToolIcon name={app.drawVisible ? 'eye' : 'eye-off'} />
    </button>
    <Popover
      label="Zeichnungen: weitere Funktionen"
      title="Zeichnungen: Werkzeug behalten, Export, Import, alle löschen"
      testid="draw-more"
      triggerClass="tb more"
      disabled={!enabled}
      bind:open={moreMenu}
    >
      {#snippet trigger()}⋯{/snippet}
      <span class="sec">Zeichnungen</span>
      {@render moreItems()}
    </Popover>
  </nav>
{/if}

<style>
  .col {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 2px;
    box-sizing: border-box;
    width: 32px;
    height: 100%;
    padding: 4px 0;
    overflow: hidden auto;
    scrollbar-width: none;
    border-right: 1px solid #1a1f27;
  }
  .col :global(.tb),
  .col .tb {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    padding: 0;
    border-color: transparent;
    background: transparent;
  }
  .col .tb:not(:disabled):hover,
  .col :global(.tb:not(:disabled):hover) {
    border-color: #4a5566;
    background: #171c24;
  }
  .col .tb.active {
    background: #2d4a75;
    border-color: #5b8ad6;
    color: #fff;
    box-shadow: inset 0 -2px 0 #79b8ff;
  }
  /* „Werkzeug behalten": kleines Schloss oben rechts (unten rechts liegt beim Linien-Knopf das ▾) */
  .col .tb.kept {
    position: relative;
  }
  .keep {
    position: absolute;
    top: 1px;
    right: 1px;
    pointer-events: none;
  }
  .col .tb.off {
    color: #8b949e;
  }
  /* in dieser Ansicht nicht verfügbar (TPO): blass, Tooltip erklärt warum */
  .col .tb.na,
  .item.na {
    opacity: 0.35;
    cursor: not-allowed;
  }
  .sep {
    flex: none;
    width: 18px;
    height: 1px;
    margin: 3px 0;
    background: #2a313c;
  }
  .split {
    position: relative;
    flex: none;
    width: 28px;
    height: 28px;
  }
  .split :global(.caret) {
    position: absolute;
    right: -2px;
    bottom: -2px;
    width: 11px;
    height: 11px;
    min-width: 0;
    padding: 0;
    border: none;
    background: transparent;
  }
  .caret-in {
    position: absolute;
    right: 2px;
    bottom: 2px;
    width: 0;
    height: 0;
    border-left: 5px solid transparent;
    border-bottom: 5px solid #8b949e;
  }
  .split :global(.caret:hover .caret-in),
  .split :global(.caret.open .caret-in) {
    border-bottom-color: #e6edf3;
  }
  .col :global(.more) {
    font-size: 15px;
    line-height: 1;
  }
  .compact {
    position: absolute;
    /* über der Eigenschaften-Leiste (7): sein Aufklappfeld liegt in diesem Stapelkontext */
    z-index: 8;
    top: 6px;
    left: 6px;
  }
  .compact :global(.pen) {
    display: inline-flex;
    align-items: center;
    height: 28px;
    padding: 0 6px;
    background: rgba(23, 28, 36, 0.92);
  }
  .pen-in {
    display: inline-flex;
    align-items: center;
    gap: 3px;
  }
  .list {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .item {
    display: flex;
    align-items: center;
    gap: 8px;
    height: 28px;
    text-align: left;
  }
  .kbd {
    margin-left: auto;
    padding-left: 10px;
    color: #8b949e;
    font-size: 11px;
  }
  .sec {
    color: #8b949e;
    font-size: 10px;
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .row {
    display: flex;
    gap: 6px;
    align-items: center;
  }
  .confirm {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 6px;
    border: 1px solid #ef5350;
    border-radius: 3px;
  }
  .danger {
    background: #4a1d1d;
    border-color: #ef5350;
  }
  .hint-small {
    max-width: 300px;
    color: #8b949e;
    font-size: 11px;
  }
</style>
