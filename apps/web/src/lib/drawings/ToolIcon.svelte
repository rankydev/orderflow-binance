<!--
  Schlichte, eigene Linien-Symbole der Zeichenwerkzeuge (18 × 18, Strichfarbe = Textfarbe).
-->
<script lang="ts" module>
  export type IconName =
    | 'select'
    | 'hline'
    | 'vline'
    | 'trend'
    | 'ray'
    | 'rect'
    | 'measure'
    | 'magnet'
    | 'eye'
    | 'eye-off'
    | 'pen';
</script>

<script lang="ts">
  let { name }: { name: IconName } = $props();
</script>

<svg
  class="ti"
  width="18"
  height="18"
  viewBox="0 0 18 18"
  fill="none"
  stroke="currentColor"
  stroke-width="1.5"
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
>
  {#if name === 'select'}
    <path d="M4 2.5 L4 14 L7.2 11 L9.4 15.6 L11.2 14.8 L9 10.3 L13.4 10.3 Z" />
  {:else if name === 'hline'}
    <path d="M2 9 H16" />
    <circle cx="9" cy="9" r="1.6" fill="currentColor" stroke="none" />
  {:else if name === 'vline'}
    <path d="M9 2 V16" />
    <circle cx="9" cy="9" r="1.6" fill="currentColor" stroke="none" />
  {:else if name === 'trend'}
    <path d="M4 14 L14 4" />
    <circle cx="4" cy="14" r="1.8" fill="currentColor" stroke="none" />
    <circle cx="14" cy="4" r="1.8" fill="currentColor" stroke="none" />
  {:else if name === 'ray'}
    <path d="M4 14 L15.5 2.5" />
    <circle cx="4" cy="14" r="1.8" fill="currentColor" stroke="none" />
    <path d="M11.6 2.6 H15.4 V6.4" />
  {:else if name === 'rect'}
    <rect x="3" y="4.5" width="12" height="9" rx="0.5" />
  {:else if name === 'measure'}
    <!-- Lineal mit Teilstrichen -->
    <path d="M2.5 12.5 L12.5 2.5 L15.5 5.5 L5.5 15.5 Z" />
    <path d="M5.2 9.8 L6.8 11.4 M7.6 7.4 L9.2 9 M10 5 L11.6 6.6" />
  {:else if name === 'magnet'}
    <path d="M4.5 3 V9 a4.5 4.5 0 0 0 9 0 V3" />
    <path d="M4.5 5.5 H7 M11 5.5 H13.5" />
    <path d="M7 3 V9 a2 2 0 0 0 4 0 V3" />
  {:else if name === 'eye'}
    <path d="M1.8 9 C4 5 6.4 3.8 9 3.8 S14 5 16.2 9 C14 13 11.6 14.2 9 14.2 S4 13 1.8 9 Z" />
    <circle cx="9" cy="9" r="2.2" />
  {:else if name === 'eye-off'}
    <path d="M1.8 9 C4 5 6.4 3.8 9 3.8 S14 5 16.2 9 C14 13 11.6 14.2 9 14.2 S4 13 1.8 9 Z" />
    <path d="M3 15 L15 3" />
  {:else if name === 'pen'}
    <path d="M3 15 L3.8 11.6 L11.8 3.6 L14.4 6.2 L6.4 14.2 Z" />
    <path d="M10.4 5 L13 7.6" />
  {/if}
</svg>

<style>
  .ti {
    display: block;
    flex: none;
  }
</style>
