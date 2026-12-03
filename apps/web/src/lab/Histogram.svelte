<script lang="ts">
  // Verteilung der R-Werte nach Kosten (Auszählen der Ereignisse, Klassen 0,25 R; Ränder sammeln den Rest).
  import type { Bin } from '../lib/lab/model.ts';
  import { num } from '../lib/lab/model.ts';

  interface Props {
    bins: Bin[];
  }
  let { bins }: Props = $props();
  const W = 400;
  const H = 150;
  const PAD = { l: 8, r: 8, t: 12, b: 22 };
  const max = $derived(Math.max(1, ...bins.map((b) => b.count)));
  const bw = $derived((W - PAD.l - PAD.r) / bins.length);
</script>

<figure class="chartfig small">
  <svg viewBox="0 0 {W} {H}" role="img" aria-label="Verteilung der R-Werte nach Kosten">
    {#each bins as b, i (i)}
      {@const h = (b.count / max) * (H - PAD.t - PAD.b)}
      <rect
        x={PAD.l + i * bw + 1}
        y={H - PAD.b - h}
        width={bw - 2}
        height={h}
        class={b.hi <= 0 ? 'neg' : b.lo >= 0 ? 'pos' : 'mid'}
      >
        <title>{num(b.lo, 2)} … {num(b.hi, 2)} R: {b.count}</title>
      </rect>
      {#if b.count}
        <text x={PAD.l + i * bw + bw / 2} y={H - PAD.b - h - 2} class="clab">{b.count}</text>
      {/if}
      {#if i % 2 === 0}
        <text x={PAD.l + i * bw} y={H - 6} class="xlab">{num(b.lo, 1)}</text>
      {/if}
    {/each}
  </svg>
  <figcaption>
    R nach Kosten je Ereignis (Klassen 0,25 R; ganz links/rechts auch alles darunter/darüber)
  </figcaption>
</figure>
