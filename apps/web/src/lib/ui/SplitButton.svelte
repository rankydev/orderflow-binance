<!--
  Ebene als Split-Button: Hauptklick = an/aus (Toggle), „▾" = Einstellungen genau dieser Ebene
  (Aufklappfeld). Eingebettet in ein anderes Aufklappfeld (inline, z. B. „Ebenen ▾" bei schmalem
  Fenster) klappen die Einstellungen stattdessen darunter auf – nie zwei Felder übereinander.
-->
<script lang="ts">
  import type { Snippet } from 'svelte';
  import Popover from './Popover.svelte';
  import Toggle from './Toggle.svelte';

  interface Props {
    label: string;
    on: boolean;
    title: string;
    settingsTitle: string;
    ontoggle: () => void;
    children: Snippet;
    disabled?: boolean;
    testid?: string | undefined;
    inline?: boolean;
    align?: 'start' | 'end';
  }
  let {
    label,
    on,
    title,
    settingsTitle,
    ontoggle,
    children,
    disabled = false,
    testid,
    inline = false,
    align = 'start',
  }: Props = $props();
  const id = $props.id();
  let expanded = $state(false);
</script>

<div class="split" class:inline role="group" aria-label={label}>
  <div class="split-row">
    <Toggle {on} {label} {title} onclick={ontoggle} {disabled} {testid} cls="split-main" />
    {#if inline}
      <button
        class="split-caret"
        aria-expanded={expanded}
        aria-controls={id}
        aria-label={`${label}: Einstellungen`}
        title={settingsTitle}
        data-testid={testid ? `${testid}-menu` : undefined}
        onclick={() => (expanded = !expanded)}
      >
        {expanded ? '▾' : '▸'}
      </button>
    {:else}
      <Popover
        label={`${label}: Einstellungen`}
        title={settingsTitle}
        triggerClass="split-caret"
        testid={testid ? `${testid}-menu` : undefined}
        {align}
      >
        {#snippet trigger()}▾{/snippet}
        {@render children()}
      </Popover>
    {/if}
  </div>
  {#if inline && expanded}
    <div class="split-inline" {id}>{@render children()}</div>
  {/if}
</div>

<style>
  .split {
    display: inline-flex;
    flex-direction: column;
    flex: none;
  }
  .split-row {
    display: inline-flex;
  }
  .split-row :global(.split-main) {
    border-radius: 3px 0 0 3px;
  }
  .split-row :global(.split-caret) {
    margin-left: -1px;
    padding: 3px 5px;
    border-radius: 0 3px 3px 0;
  }
  .split.inline .split-row {
    display: flex;
  }
  .split.inline .split-row :global(.split-main) {
    flex: 1;
    text-align: left;
  }
  .split-inline {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 6px 0 4px 10px;
    padding-left: 10px;
    border-left: 2px solid #2a313c;
  }
</style>
