<!--
  Eigenschaften-Leiste der ausgewählten Zeichnung (Etappe 3): Farbe (kleine Palette), Strichstärke,
  gestrichelt, Füllung (Rechteck), Text, Schloss, Löschen. Liegt absolut im Chart (Lage setzt das Panel
  je Frame per transform) und ändert das Layout nie. data-chart-control: Klicks darauf gehören weder
  der Zeichenbedienung noch dem Chart.
-->
<script lang="ts">
  import { onDestroy } from 'svelte';
  import { PALETTE, WIDTHS, type Drawing, type DrawStyle } from './model.ts';

  interface Props {
    d: Drawing;
    onstyle: (patch: Partial<DrawStyle>) => void;
    /** Text einer bestimmten Zeichnung setzen (auch nachdem die Auswahl schon gewechselt hat) */
    onlabel: (d: Drawing, text: string) => void;
    onlock: () => void;
    ondelete: () => void;
    /** Hinweis, wenn die Zeichnung in dieser Ansicht nur angenähert liegt (TPO), sonst '' */
    approx?: string;
    el?: HTMLDivElement | null;
  }
  let {
    d,
    onstyle,
    onlabel,
    onlock,
    ondelete,
    approx = '',
    el = $bindable(null),
  }: Props = $props();

  const locked = $derived(!!d.locked);
  let label = $state('');
  let lastId = '';
  /** getippter, noch nicht übernommener Text samt der Zeichnung, zu der er gehört */
  let pending: { d: Drawing; text: string } | null = null;
  $effect(() => {
    // neues Objekt ausgewählt: offenen Text der vorigen übernehmen, dann den neuen zeigen
    if (d.id !== lastId) {
      flush();
      lastId = d.id;
      label = d.style.label ?? '';
    }
  });
  function flush(): void {
    const p = pending;
    pending = null;
    if (!p) return;
    const v = p.text.trim().slice(0, 80);
    if (v !== (p.d.style.label ?? '')) onlabel(p.d, v);
  }
  // Auswahl aufgehoben (Klick in den Chart): Leiste verschwindet vor dem blur – Text trotzdem übernehmen
  onDestroy(flush);
</script>

<div
  class="dprops"
  bind:this={el}
  data-chart-control
  data-testid="draw-props"
  role="toolbar"
  aria-label="Eigenschaften der Zeichnung"
>
  <div class="sw" role="group" aria-label="Farbe">
    {#each PALETTE as c (c)}
      <button
        class="swatch"
        class:on={d.style.color === c}
        style:background={c}
        aria-label="Farbe {c}"
        aria-pressed={d.style.color === c}
        title="Farbe"
        disabled={locked}
        onclick={() => onstyle({ color: c })}
      ></button>
    {/each}
  </div>
  <span class="sep" aria-hidden="true"></span>
  {#each WIDTHS as w (w)}
    <button
      class="ib"
      class:active={d.style.width === w}
      aria-pressed={d.style.width === w}
      aria-label="Strichstärke {w}"
      title="Strichstärke {w} px"
      data-testid="draw-width-{w}"
      disabled={locked}
      onclick={() => onstyle({ width: w })}
    >
      <span class="wl" style:height="{w}px"></span>
    </button>
  {/each}
  <button
    class="ib"
    class:active={d.style.dash}
    aria-pressed={d.style.dash}
    aria-label="gestrichelt"
    title="gestrichelt"
    data-testid="draw-dash"
    disabled={locked}
    onclick={() => onstyle({ dash: !d.style.dash })}
  >
    <span class="dl"></span>
  </button>
  {#if d.kind === 'rect'}
    <button
      class="ib"
      class:active={!!d.style.fill}
      aria-pressed={!!d.style.fill}
      aria-label="Fläche füllen"
      title="Fläche halbtransparent füllen"
      data-testid="draw-fill"
      disabled={locked}
      onclick={() => onstyle({ fill: !d.style.fill })}
    >
      <span class="fl"></span>
    </button>
  {/if}
  <input
    class="lbl"
    type="text"
    maxlength="80"
    placeholder="Text"
    aria-label="Text an der Zeichnung"
    title="Text an der Zeichnung (Enter übernimmt)"
    data-testid="draw-label"
    disabled={locked}
    bind:value={label}
    oninput={() => (pending = { d, text: label })}
    onkeydown={(e) => {
      if (e.key === 'Enter') flush();
      if (e.key === 'Escape') {
        // nur das Feld zurücksetzen; die Auswahl bleibt (kein Esc an den Chart)
        e.stopPropagation();
        pending = null;
        label = d.style.label ?? '';
        (e.currentTarget as HTMLInputElement).blur();
      }
    }}
    onblur={flush}
  />
  <span class="sep" aria-hidden="true"></span>
  {#if approx}
    <span class="approx" data-testid="draw-approx" title={approx} aria-label={approx} role="note">
      ≈
    </span>
  {/if}
  <button
    class="ib"
    class:active={locked}
    aria-pressed={locked}
    aria-label={locked ? 'entsperren' : 'sperren'}
    title={locked ? 'Gesperrt – Klick entsperrt' : 'Sperren (nicht verschieben/ändern/löschen)'}
    data-testid="draw-lock"
    onclick={onlock}
  >
    <svg
      width="14"
      height="14"
      viewBox="0 0 14 14"
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      aria-hidden="true"
    >
      <rect x="2.5" y="6.2" width="9" height="6" rx="1" />
      {#if locked}<path d="M4.5 6.2 V4.4 a2.5 2.5 0 0 1 5 0 V6.2" />{:else}<path
          d="M4.5 6.2 V4.4 a2.5 2.5 0 0 1 4.9 -0.7"
        />{/if}
    </svg>
  </button>
  <button
    class="ib"
    aria-label="Zeichnung löschen"
    title="Löschen (Entf)"
    data-testid="draw-delete"
    disabled={locked}
    onclick={ondelete}
  >
    ✕
  </button>
</div>

<style>
  .approx {
    padding: 0 4px;
    color: #f2c94c;
    cursor: help;
  }
  .dprops {
    position: absolute;
    z-index: 7;
    top: 0;
    left: 0;
    display: flex;
    align-items: center;
    gap: 3px;
    padding: 3px 4px;
    background: rgba(18, 22, 29, 0.96);
    border: 1px solid #36404e;
    border-radius: 4px;
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.45);
    will-change: transform;
    white-space: nowrap;
  }
  .sw {
    display: flex;
    gap: 2px;
  }
  .swatch {
    width: 16px;
    height: 16px;
    padding: 0;
    border: 1px solid rgba(0, 0, 0, 0.4);
    border-radius: 2px;
  }
  .swatch.on {
    outline: 2px solid #e6edf3;
    outline-offset: 0;
  }
  .ib {
    display: flex;
    align-items: center;
    justify-content: center;
    min-width: 24px;
    height: 22px;
    padding: 0 4px;
    font-size: 12px;
  }
  .wl {
    display: block;
    width: 14px;
    background: currentColor;
  }
  .dl {
    display: block;
    width: 14px;
    border-top: 2px dashed currentColor;
  }
  .fl {
    display: block;
    width: 12px;
    height: 9px;
    border: 1px solid currentColor;
    background: rgba(121, 184, 255, 0.35);
  }
  .lbl {
    box-sizing: border-box;
    width: 7.5em;
    height: 22px;
    padding: 0 5px;
    background: #0f1217;
    color: inherit;
    border: 1px solid #2a313c;
    border-radius: 3px;
    font: inherit;
    font-size: 12px;
  }
  .sep {
    width: 1px;
    height: 16px;
    background: #2a313c;
  }
</style>
