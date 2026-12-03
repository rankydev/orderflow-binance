<script lang="ts">
  // Befunde der Integritätsprüfung (Kette, Kopf, Ergebnisordner): Fehler rot, Warnungen gelb, Hinweise grau.
  import type { LabProblem } from '@orderflow/core/lab-api';

  interface Props {
    problems: LabProblem[];
    title?: string;
  }
  let { problems, title = '' }: Props = $props();
  const LEVEL = { error: 'Fehler', warn: 'Warnung', info: 'Hinweis' } as const;
</script>

{#if problems.length}
  <div class="problems" class:has-error={problems.some((p) => p.level === 'error')}>
    {#if title}<div class="ptitle">{title}</div>{/if}
    <ul>
      {#each problems as p, i (i)}
        <li class="p-{p.level}">
          <span class="plevel">{LEVEL[p.level]}</span>
          {p.message} <span class="pcode">({p.code})</span>
        </li>
      {/each}
    </ul>
  </div>
{/if}
