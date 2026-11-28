<!--
  Schalter (an/aus): aria-pressed, sichtbares ✓ (Platz immer reserviert, die Breite springt nicht) und
  deutlicher Aktiv-Zustand.
-->
<script lang="ts">
  interface Props {
    on: boolean;
    label: string;
    title: string;
    onclick: () => void;
    disabled?: boolean;
    testid?: string | undefined;
    cls?: string;
  }
  let { on, label, title, onclick, disabled = false, testid, cls = '' }: Props = $props();
</script>

<button
  class="toggle {cls}"
  class:active={on}
  aria-pressed={on}
  data-testid={testid}
  {title}
  {disabled}
  {onclick}
>
  <span class="ck" aria-hidden="true">✓</span>{label}
</button>

<style>
  .ck {
    display: inline-block;
    width: 0.95em;
    visibility: hidden;
  }
  .active .ck {
    visibility: visible;
  }
</style>
