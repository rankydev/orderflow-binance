<script lang="ts">
  // Verlauf: laufende Summe R nach (durchgezogen) und vor Kosten (gestrichelt) über die Tage der Entwicklung –
  // aus der Tagesreihe (days.jsonl), ohne eigene Statistik. Zeigerposition zeigt Datum und Stand.
  import type { CumPoint } from '../lib/lab/model.ts';
  import { extent, int, signed } from '../lib/lab/model.ts';

  interface Props {
    points: CumPoint[];
  }
  let { points }: Props = $props();
  const W = 800;
  const H = 220;
  const PAD = { l: 44, r: 8, t: 10, b: 22 };
  const yr = $derived(extent(points.flatMap((p) => [p.net, p.gross])));
  const x = (i: number) => PAD.l + (i / Math.max(1, points.length - 1)) * (W - PAD.l - PAD.r);
  const y = (v: number) => PAD.t + ((yr[1] - v) / (yr[1] - yr[0])) * (H - PAD.t - PAD.b);
  const path = (k: 'net' | 'gross') =>
    points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p[k]).toFixed(1)}`).join('');
  const months = $derived(
    points
      .map((p, i) => ({ i, d: p.date }))
      .filter((m) => m.d.endsWith('-01') && ['01', '04', '07', '10'].includes(m.d.slice(5, 7))),
  );
  const ticks = $derived.by(() => {
    const span = yr[1] - yr[0];
    const step = span > 40 ? 10 : span > 16 ? 5 : span > 6 ? 2 : span > 3 ? 1 : 0.5;
    const out: number[] = [];
    for (let v = Math.ceil(yr[0] / step) * step; v <= yr[1] + 1e-9; v += step) out.push(v);
    return out;
  });
  let hover = $state<number | null>(null);
  function move(e: PointerEvent) {
    const svg = e.currentTarget as SVGSVGElement;
    const r = svg.getBoundingClientRect();
    const px = ((e.clientX - r.left) / r.width) * W;
    const i = Math.round(((px - PAD.l) / (W - PAD.l - PAD.r)) * (points.length - 1));
    hover = i >= 0 && i < points.length ? i : null;
  }
</script>

{#if points.length > 1}
  <figure class="chartfig">
    <svg
      viewBox="0 0 {W} {H}"
      role="img"
      aria-label="Laufende Summe R über die Zeit"
      onpointermove={move}
      onpointerleave={() => (hover = null)}
    >
      {#each ticks as t (t)}
        <line x1={PAD.l} x2={W - PAD.r} y1={y(t)} y2={y(t)} class={t === 0 ? 'zero' : 'grid'} />
        <text x={PAD.l - 4} y={y(t) + 3} class="ylab">{t}</text>
      {/each}
      {#each months as m (m.i)}
        <line x1={x(m.i)} x2={x(m.i)} y1={PAD.t} y2={H - PAD.b} class="grid" />
        <text x={x(m.i)} y={H - 6} class="xlab">{m.d.slice(0, 7)}</text>
      {/each}
      <path d={path('gross')} class="gross" />
      <path d={path('net')} class="net" />
      {#if hover !== null}
        <line x1={x(hover)} x2={x(hover)} y1={PAD.t} y2={H - PAD.b} class="cursor" />
      {/if}
    </svg>
    <figcaption>
      {#if hover !== null}
        {@const p = points[hover]!}
        {p.date}: Summe nach Kosten <strong>{signed(p.net, 2)} R</strong>, vor Kosten {signed(
          p.gross,
          2,
        )} R ({int(p.n)} Ereignisse bis hier)
      {:else}
        <span class="key net"></span> Summe R nach Kosten <span class="key gross"></span> vor Kosten ·
        Zeiger auf die Kurve für Werte
      {/if}
    </figcaption>
  </figure>
{/if}
