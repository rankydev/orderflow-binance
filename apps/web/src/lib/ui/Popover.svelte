<!--
  Aufklappfeld an einem Knopf (Etappe 2): Einstellungen einer Ebene, Zeitzone, Legende, „⋯".
  - schließt bei Klick außerhalb, Esc (Fokus zurück auf den Knopf) und wenn der Fokus das Feld verlässt;
  - per Tastatur bedienbar: Enter/Leertaste/Pfeil ab öffnen und fokussieren das erste Element, Pfeil
    auf/ab und Pos1/Ende wandern zwischen den Elementen, Tab wie gewohnt;
  - liegt fest (position: fixed) und immer ganz im Fenster: horizontal verschoben, Höhe begrenzt (mit
    Bildlauf), Breite höchstens Fenster − 16 px;
  - data-popover markiert offene Felder: die Chart-Tastatur bleibt darin aus (chart-keys inMenu).
-->
<script lang="ts">
  import { tick, untrack, type Snippet } from 'svelte';
  import { isChartSurface, popoverScope, scopeOf } from './popover-registry.svelte.ts';

  interface Props {
    /** Inhalt des Knopfs */
    trigger: Snippet;
    /** Inhalt des Felds */
    children: Snippet;
    /** Tooltip des Knopfs */
    title: string;
    /** Name von Knopf und Feld für Hilfsmittel */
    label: string;
    open?: boolean;
    disabled?: boolean;
    testid?: string | undefined;
    triggerClass?: string;
    /** bevorzugte Ausrichtung am Knopf: linke ('start') oder rechte Kante ('end') */
    align?: 'start' | 'end';
    /** Knopf als „gedrückt" zeigen (z. B. Legende angeheftet) */
    pressed?: boolean;
  }
  let {
    trigger,
    children,
    title,
    label,
    open = $bindable(false),
    disabled = false,
    testid,
    triggerClass = '',
    align = 'start',
    pressed,
  }: Props = $props();

  const id = $props.id();
  /** Bereich (Panel) dieses Felds: zählt offene Felder nur dort (Etappe 6) */
  const scope = popoverScope();
  let btn: HTMLButtonElement;
  let pane: HTMLDivElement | null = $state(null);
  let pos = $state({ left: 0, top: 0, maxH: 400, maxW: 400 });
  const EDGE = 8;

  const FOCUSABLE =
    'button:not([disabled]):not([tabindex="-1"]), select:not([disabled]), input:not([disabled]), summary, a[href], [tabindex="0"]';

  function items(): HTMLElement[] {
    if (!pane) return [];
    return [...pane.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
      (e) => e.offsetParent !== null || e === document.activeElement,
    );
  }

  /** Lage im Fenster: unter dem Knopf, horizontal so verschoben, dass das Feld ganz sichtbar ist. */
  function place(): void {
    if (!pane || !btn) return;
    const r = btn.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const maxW = Math.max(160, vw - 2 * EDGE);
    // Breitenbegrenzung vor dem Messen anwenden (sonst ist die erste Lage zu breit gemessen)
    pane.style.maxWidth = `${maxW}px`;
    const w = Math.min(pane.offsetWidth, maxW);
    let left = align === 'end' ? r.right - w : r.left;
    left = Math.max(EDGE, Math.min(left, vw - EDGE - w));
    let top = r.bottom + 4;
    let maxH = vh - top - EDGE;
    // zu wenig Platz darunter (kleines Fenster): über dem Knopf, falls dort mehr Raum ist
    if (maxH < 160 && r.top - 4 - EDGE > maxH) {
      maxH = r.top - 4 - EDGE;
      top = Math.max(EDGE, r.top - 4 - Math.min(pane.scrollHeight, maxH));
    }
    // sehr kleines Fenster: Mindesthöhe, aber nie unter den Fensterrand
    if (maxH < 80) {
      maxH = 80;
      top = Math.max(EDGE, Math.min(top, vh - EDGE - maxH));
    }
    pos = { left: Math.round(left), top: Math.round(top), maxH, maxW };
  }

  async function show(focusFirst: boolean): Promise<void> {
    open = true;
    await tick();
    place();
    // zweimal: die erste Lage kann die Breite (Umbruch) noch ändern
    requestAnimationFrame(place);
    if (focusFirst) items()[0]?.focus();
  }

  export function close(refocus = false): void {
    if (!open) return;
    open = false;
    if (refocus) btn?.focus();
  }

  function onTriggerClick(e: MouseEvent): void {
    if (open) close();
    // detail 0 = per Tastatur (Enter/Leertaste) ausgelöst: erstes Element fokussieren
    else void show(e.detail === 0);
  }

  function onTriggerKey(e: KeyboardEvent): void {
    if (e.key === 'ArrowDown' && !open) {
      e.preventDefault();
      void show(true);
    }
  }

  function onPaneKey(e: KeyboardEvent): void {
    const t = e.target as HTMLElement;
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    // Auswahllisten und Eingabefelder behalten ihre Pfeiltasten
    if (
      t.tagName === 'SELECT' ||
      (t.tagName === 'INPUT' && (t as HTMLInputElement).type !== 'checkbox')
    )
      return;
    const list = items();
    if (list.length === 0) return;
    const i = list.indexOf(t.closest<HTMLElement>(FOCUSABLE) ?? t);
    let j: number;
    if (e.key === 'Home') j = 0;
    else if (e.key === 'End') j = list.length - 1;
    else if (e.key === 'ArrowDown') j = i < 0 ? 0 : (i + 1) % list.length;
    else j = i <= 0 ? list.length - 1 : i - 1;
    e.preventDefault();
    list[j]?.focus();
  }

  function onFocusOut(e: FocusEvent): void {
    const to = e.relatedTarget as Node | null;
    // nur schließen, wenn der Fokus wirklich woanders hin geht (Klick auf Text im Feld: relatedTarget null)
    if (to && !pane?.contains(to) && !btn?.contains(to)) close();
  }

  /**
   * Die übrigen Ereignisse dieses Mausklicks (mousedown … click) abfangen, bis der Klick
   * kommt, abgebrochen wird oder höchstens 800 ms lang.
   */
  function swallowRest(): void {
    const evs = ['mousedown', 'pointerup', 'mouseup', 'click'] as const;
    const ends = ['pointercancel', 'contextmenu', 'auxclick'] as const;
    const opts = { capture: true, passive: false } as const;
    const stop = (e: Event) => {
      e.stopPropagation();
      if (e.cancelable) e.preventDefault();
      if (e.type === 'click') done();
    };
    const done = () => {
      clearTimeout(timer);
      for (const ev of evs) window.removeEventListener(ev, stop, opts);
      for (const ev of ends) window.removeEventListener(ev, done, true);
    };
    for (const ev of evs) window.addEventListener(ev, stop, opts);
    for (const ev of ends) window.addEventListener(ev, done, true);
    const timer = setTimeout(done, 800);
  }

  $effect(() => {
    if (!open) return;
    untrack(() => scope.open++);
    const onDown = (e: PointerEvent) => {
      const t = e.target as Element | null;
      if (t && (pane?.contains(t) || btn?.contains(t))) return;
      // Klick außerhalb schließt; auf der Chart-Fläche wird er verschluckt (setzt z. B. keinen Anker
      // beim Messen). Ein echter Knopf/Link/Auswahl im Chart (z. B. „aktuell »") wirkt dagegen.
      if (isChartSurface(t) && e.button === 0) {
        // Touch: Ereignisse nicht anhalten (die Gestenerkennung des Charts käme sonst aus dem Tritt),
        // der Chart ignoriert den Tipp selbst; Maus: die übrigen Ereignisse dieses Klicks abfangen
        if (e.pointerType === 'mouse') {
          e.stopPropagation();
          e.preventDefault();
          swallowRest();
        } else (scopeOf(t) ?? scope).blockChartClick(); // nur der Chart, der getippt wurde
      }
      close();
    };
    // Erfassungsphase: Esc schließt zuerst das Feld (preventDefault), erst ein weiteres Esc erreicht
    // die Chart-Tastatur (z. B. Bereichsauswahl abbrechen)
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      close(true);
    };
    const onResize = () => place();
    // Inhalt wächst (z. B. eingebettete Einstellungen aufgeklappt): neu einpassen
    const ro = new ResizeObserver(() => place());
    if (pane) ro.observe(pane);
    window.addEventListener('pointerdown', onDown, true);

    window.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', onResize);
    return () => {
      untrack(() => scope.open--);
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', onResize);
      ro.disconnect();
    };
  });
</script>

<button
  bind:this={btn}
  class="pop-trigger {triggerClass}"
  class:open
  class:active={pressed}
  aria-haspopup="dialog"
  aria-expanded={open}
  aria-controls={open ? id : undefined}
  aria-label={label}
  data-testid={testid}
  {title}
  {disabled}
  onclick={onTriggerClick}
  onkeydown={onTriggerKey}
  onfocusout={onFocusOut}
>
  {@render trigger()}
</button>
{#if open}
  <div
    bind:this={pane}
    {id}
    class="pop"
    role="dialog"
    aria-label={label}
    data-popover
    tabindex="-1"
    style:left="{pos.left}px"
    style:top="{pos.top}px"
    style:max-height="{pos.maxH}px"
    style:max-width="{pos.maxW}px"
    onkeydown={onPaneKey}
    onfocusout={onFocusOut}
  >
    {@render children()}
  </div>
{/if}

<style>
  .pop {
    position: fixed;
    z-index: 50;
    display: flex;
    flex-direction: column;
    gap: 8px;
    box-sizing: border-box;
    min-width: 220px;
    overflow: auto;
    padding: 10px;
    background: #12161d;
    border: 1px solid #36404e;
    border-radius: 4px;
    box-shadow: 0 6px 24px rgba(0, 0, 0, 0.5);
    font:
      13px/1.4 system-ui,
      sans-serif;
  }
  .pop:focus {
    outline: none;
  }
  .pop-trigger.open {
    border-color: #5b8ad6;
  }
</style>
