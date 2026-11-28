<!--
  Segmentsteuerung (Auswahl, genau eins aktiv): role=radiogroup mit role=radio/aria-checked, ein Tab-Halt
  (das gewählte Segment), Pfeil links/rechts bzw. Pos1/Ende wählen das Nachbarsegment (ARIA-Muster
  „Radio Group"). Pfeil auf/ab bleiben frei (in Aufklappfeldern: zum nächsten Element).
  manual: Pfeile bewegen nur den Fokus, gewählt wird mit Enter/Leertaste bzw. Klick (für Gruppen, deren
  Wahl Daten lädt: Zeitrahmen, Ansicht).
-->
<script lang="ts" generics="T extends string">
  import type { SegOption } from './types.ts';
  interface Props {
    options: readonly SegOption<T>[];
    value: T | null;
    label: string;
    onchange: (v: T) => void;
    disabled?: boolean;
    testid?: string | undefined;
    /** Pfeile bewegen nur den Fokus (Aktivierung mit Enter/Leertaste) */
    manual?: boolean;
  }
  let {
    options,
    value,
    label,
    onchange,
    disabled = false,
    testid,
    manual = false,
  }: Props = $props();
  /** fokussiertes Segment bei manueller Aktivierung (null = das gewählte) */
  let focusV = $state<T | null>(null);
  let root: HTMLDivElement;

  // Tab-Halt: das gewählte Segment, sonst das erste wählbare
  const stop = $derived(
    (focusV !== null && options.some((o) => o.value === focusV) ? focusV : null) ??
      options.find((o) => o.value === value && !o.disabled)?.value ??
      options.find((o) => !o.disabled)?.value ??
      null,
  );

  function pick(o: SegOption<T>): void {
    if (disabled || o.disabled) return;
    if (o.value !== value) onchange(o.value);
  }

  function onKey(e: KeyboardEvent): void {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    const list = options.filter((o) => !o.disabled);
    if (list.length === 0 || disabled) return;
    // nichts gewählt (z. B. Profil aus): der erste Pfeil wählt das erste bzw. letzte Segment
    const cur = manual ? stop : value;
    const i = list.findIndex((o) => o.value === cur);
    const j =
      e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? list.length - 1
          : i < 0
            ? e.key === 'ArrowRight'
              ? 0
              : list.length - 1
            : (i + (e.key === 'ArrowRight' ? 1 : -1) + list.length) % list.length;
    e.preventDefault();
    const o = list[j]!;
    if (manual) focusV = o.value;
    else pick(o);
    // Fokus folgt der Auswahl (nach dem Neuzeichnen)
    queueMicrotask(() =>
      root?.querySelector<HTMLElement>(`[data-v="${CSS.escape(o.value)}"]`)?.focus(),
    );
  }
</script>

<div
  bind:this={root}
  class="seg"
  class:disabled
  role="radiogroup"
  aria-label={label}
  aria-disabled={disabled || undefined}
  data-testid={testid}
  tabindex="-1"
  onkeydown={onKey}
>
  {#each options as o (o.value)}
    <button
      role="radio"
      aria-checked={o.value === value}
      class:active={o.value === value}
      tabindex={o.value === stop ? 0 : -1}
      data-v={o.value}
      data-testid={o.testid}
      title={o.title}
      disabled={disabled || o.disabled}
      onclick={() => {
        focusV = null;
        pick(o);
      }}
      onblur={() => {
        // Fokus verlässt die Gruppe: Tab-Halt wieder auf das gewählte Segment
        queueMicrotask(() => {
          if (!root?.contains(document.activeElement)) focusV = null;
        });
      }}
    >
      {o.label}
    </button>
  {/each}
</div>

<style>
  .seg {
    display: inline-flex;
    flex: none;
  }
  .seg:focus {
    outline: none;
  }
  .seg button {
    padding: 0 7px;
    border-radius: 0;
    margin-left: -1px;
  }
  .seg button:first-child {
    margin-left: 0;
    border-radius: 3px 0 0 3px;
  }
  .seg button:last-child {
    border-radius: 0 3px 3px 0;
  }
  .seg button.active {
    position: relative;
    z-index: 1;
  }
</style>
