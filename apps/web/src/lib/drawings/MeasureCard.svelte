<!--
  Messkarte (Etappe 4): kompakte Werte einer Messung direkt am gemessenen Bereich im Chart. Absolut
  positioniert (nur transform, vom Panel je Frame gesetzt), feste Breite – ändert nie das Layout und
  bleibt im Chart. Knöpfe: anheften (flüchtige Messung → Zeichnung), als Bereichsprofil anzeigen (gleiche
  Bar-Spanne), schließen. Bedienelement im Chart (data-chart-control): Klicks gehen nicht an Chart oder
  Zeichenbedienung.
-->
<script lang="ts">
  import type { MeasureText } from './measure.ts';

  interface Props {
    t: MeasureText;
    /** angeheftet (gespeicherte Zeichnung) statt flüchtig */
    pinned: boolean;
    /** Bereichsprofil möglich (Chart-Ansicht mit Zeitwerten) */
    canProfile: boolean;
    /** Spanne ist schon das aktuelle Bereichsprofil */
    profileActive: boolean;
    onpin: () => void;
    onprofile: () => void;
    onclose: () => void;
    /** Messung entsteht gerade (Zeiger zieht/zweiter Klick aus): Karte nimmt keine Zeigerereignisse an */
    drafting?: boolean;
    /** schmale Variante bei kleinem Chart */
    compact?: boolean;
    el?: HTMLDivElement | null;
  }
  let {
    t,
    pinned,
    canProfile,
    profileActive,
    onpin,
    onprofile,
    onclose,
    drafting = false,
    compact = false,
    el = $bindable(null),
  }: Props = $props();

  const dirCls = $derived(t.dir > 0 ? 'up' : t.dir < 0 ? 'down' : '');
  const title = $derived(
    t.mode === 'time' ? 'Zeitmessung' : t.mode === 'price' ? 'Preismessung' : 'Messung',
  );
</script>

<div
  class="mcard"
  class:drafting
  class:compact
  bind:this={el}
  data-chart-control
  data-testid="measure-card"
  data-mode={t.mode}
  data-pinned={pinned ? '1' : '0'}
  role="group"
  aria-label="{title}{pinned ? ' (angeheftet)' : ''}"
>
  <div class="head">
    <b>{title}</b>
    {#if pinned}<span class="muted">angeheftet</span>{/if}
    <span class="btns">
      {#if !pinned}
        <button
          class="ico"
          data-testid="measure-pin"
          title="Anheften: Messung als Zeichnung behalten (verschiebbar, rückgängig machbar; Werte je Ansicht neu berechnet)"
          aria-label="Messung anheften"
          onclick={onpin}
        >
          <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
            <path
              d="M4 1.5 H8 L7.3 5 L9 6.6 H6.6 L6 10.5 L5.4 6.6 H3 L4.7 5 Z"
              fill="currentColor"
            />
          </svg>
        </button>
      {/if}
      <button
        class="ico"
        data-testid="measure-close"
        title={pinned ? 'Karte schließen (Auswahl aufheben)' : 'Messung entfernen (Esc)'}
        aria-label={pinned ? 'Messkarte schließen' : 'Messung entfernen'}
        onclick={onclose}
      >
        ✕
      </button>
    </span>
  </div>
  {#if t.price}
    <div class="row" data-k="price">
      <span class="big {dirCls}" data-k="dp">{t.price.delta}</span>
      <span class={dirCls} title="Prozent bezogen auf den Preis bei A (Startpunkt der Messung)">
        <span data-k="pct">{t.price.pct}</span><span class="muted"> zu A</span>
      </span>
    </div>
    <div class="row muted" data-k="prange">
      <span>{t.price.from} → {t.price.to}</span>
    </div>
  {/if}
  {#if t.time}
    <div class="row" data-k="time">
      <span data-k="bars">{t.time.bars}</span>
      <span data-k="dur">{t.time.dur}</span>
    </div>
    <div class="row muted" data-k="trange"><span>{t.time.range}</span></div>
    <div class="row">
      <span data-k="vol" title="Volumen der Bars im Zeitbereich (Käufer + Verkäufer)">
        Vol {t.time.vol}
      </span>
      <span
        data-k="delta"
        class:up={t.time.deltaDir > 0}
        class:down={t.time.deltaDir < 0}
        title="Delta der Bars im Zeitbereich (Käufer − Verkäufer)"
      >
        Δ {t.time.delta}
      </span>
    </div>
    {#if t.time.note}<div class="note" data-k="note">{t.time.note}</div>{/if}
  {:else if t.timeNote}
    <div class="note" data-k="note">{t.timeNote}</div>
  {/if}
  {#if canProfile && t.time}
    <button
      class="prof"
      data-testid="measure-profile"
      disabled={profileActive}
      title="Diese Zeitspanne (gleiche Bars) als Bereichsprofil anzeigen – Volumenprofil mit POC, VA und VWAP"
      onclick={onprofile}
    >
      {profileActive ? 'ist das Bereichsprofil' : 'als Bereichsprofil anzeigen'}
    </button>
  {/if}
</div>

<style>
  .mcard {
    position: absolute;
    z-index: 7;
    top: 0;
    left: 0;
    box-sizing: border-box;
    width: 292px;
    display: flex;
    flex-direction: column;
    gap: 1px;
    padding: 4px 8px 6px;
    background: rgba(15, 18, 23, 0.97);
    border: 1px solid #3a4452;
    border-radius: 3px;
    color: #e6edf3;
    font:
      12px/1.45 ui-monospace,
      Menlo,
      monospace;
    visibility: hidden;
    will-change: transform;
  }
  /* kleiner Chart: schmal, kleinere Schrift, Spannen-Zeilen umbrechen */
  .mcard.compact {
    width: 214px;
    padding: 3px 6px 4px;
    font-size: 11px;
  }
  /* während des Messens: Klicks gehen durch die Karte an den Chart (der zweite Klick darf sie treffen) */
  .mcard.drafting {
    pointer-events: none;
  }
  .mcard.drafting .btns,
  .mcard.drafting .prof {
    visibility: hidden;
  }
  .head {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .btns {
    display: flex;
    gap: 2px;
    margin-left: auto;
  }
  .ico {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 22px;
    height: 20px;
    padding: 0;
  }
  .row {
    display: flex;
    flex-wrap: wrap;
    gap: 0 10px;
    justify-content: space-between;
  }
  .big {
    font-weight: 600;
  }
  .up {
    color: #26a69a;
  }
  .down {
    color: #ef5350;
  }
  .muted {
    color: #8b949e;
  }
  .note {
    color: #f2c94c;
    font-size: 11px;
    white-space: normal;
  }
  .prof {
    margin-top: 4px;
    height: 22px;
  }
</style>
