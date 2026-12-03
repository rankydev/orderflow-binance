<script lang="ts">
  // Ereignisliste (KONZEPT-DAILY-BIAS §4.2): Datum, Coin, Zone mit Herkunft, Kontextwerte, Einstieg, Invalidierung,
  // Ziel, Ausgang, R – unverändert aus events.jsonl; sortier- und filterbar; Sprung in den Chart, wo er Daten hat.
  import type { LabEventJson, LabSetupJson } from '@orderflow/core/lab-api';
  import {
    chartHref,
    contextValueText,
    EXIT_TEXT,
    filterEvents,
    levelText,
    minuteOfDay,
    NO_FILTER,
    num,
    price,
    SIDE_TEXT,
    signed,
    sortEvents,
    type ChartRange,
    type EventFilter,
    type EventSort,
  } from '../lib/lab/model.ts';

  interface Props {
    events: LabEventJson[];
    setup: LabSetupJson;
    priceDecimals: Record<string, number>;
    ranges: Record<string, ChartRange> | null | undefined;
    lockedShown: boolean;
  }
  let { events, setup, priceDecimals, ranges, lockedShown }: Props = $props();

  let f = $state<EventFilter>({ ...NO_FILTER });
  let sortBy = $state<EventSort>('date');
  let desc = $state(false);
  const syms = $derived([...new Set(events.map((e) => e.sym))].sort());
  const shown = $derived(sortEvents(filterEvents(events, f), sortBy, desc));
  const withChart = $derived(events.filter((e) => chartHref(e, ranges ?? null)).length);

  function sort(by: EventSort) {
    if (sortBy === by) desc = !desc;
    else {
      sortBy = by;
      desc = by !== 'date';
    }
  }
  const arrow = (by: EventSort) => (sortBy === by ? (desc ? ' ▼' : ' ▲') : '');
  const ctxName = (i: number) => {
    const c = setup.context[i];
    return c ? `${c.kind}${c.reading ? `/${c.reading}` : ''}` : `Filter ${i + 1}`;
  };
</script>

<div class="filters" role="group" aria-label="Ereignisse filtern">
  <label>
    Coin
    <select bind:value={f.sym}>
      <option value="">alle</option>
      {#each syms as s (s)}<option value={s}>{s}</option>{/each}
    </select>
  </label>
  <label>
    Richtung
    <select bind:value={f.side}>
      <option value="">beide</option>
      <option value="long">Long</option>
      <option value="short">Short</option>
    </select>
  </label>
  <label>
    Ausgang
    <select bind:value={f.exit}>
      <option value="">alle</option>
      {#each Object.entries(EXIT_TEXT) as [k, t] (k)}<option value={k}>{t}</option>{/each}
    </select>
  </label>
  <label>
    Ergebnis
    <select bind:value={f.result}>
      <option value="">alle</option>
      <option value="win">nur Gewinner (R nach Kosten &gt; 0)</option>
      <option value="loss">nur Verlierer (R nach Kosten &lt; 0)</option>
    </select>
  </label>
  <label>
    Konfluenz
    <select bind:value={f.minConfluence}>
      <option value={1}>alle</option>
      <option value={2}>≥ 2</option>
      <option value={3}>≥ 3</option>
    </select>
  </label>
  {#if lockedShown}
    <label>
      Zeitraum
      <select bind:value={f.period}>
        <option value="">alle</option>
        <option value="development">Entwicklung</option>
        <option value="locked">gesperrter Zeitraum</option>
      </select>
    </label>
  {/if}
  <button onclick={() => (f = { ...NO_FILTER })}>zurücksetzen</button>
  <span class="muted sm">{shown.length} von {events.length} Ereignissen</span>
</div>
<p class="sm muted">
  {#if ranges === undefined}Chartdaten werden geprüft …
  {:else if ranges === null}Chart nicht erreichbar – keine Sprünge in den Chart.
  {:else}Sprung in den Chart für {withChart} von {events.length} Ereignissen (nur wo der Chart Daten hat,
    ab 2026-06-10); ältere Ereignisse nur als Zahlen (Minutenansicht folgt in LAB-3b). Der Chart öffnet
    zur Einstiegszeit, ohne eingezeichnete Linien.{/if}
  Zeiten in UTC, Preise in USDT.
</p>

<div class="tablewrap events">
  <table>
    <thead>
      <tr>
        <th class="sticky">
          <button class="th" onclick={() => sort('date')}>Datum{arrow('date')}</button>
        </th>
        <th>Coin</th>
        <th>Richtung</th>
        <th>Zone (Herkunft)</th>
        <th>
          <button class="th" onclick={() => sort('confluence')}>Konfl.{arrow('confluence')}</button>
        </th>
        {#if setup.context.length}<th>Kontext</th>{/if}
        <th>Berührt</th>
        <th>Einstieg</th>
        <th>Invalidierung</th>
        <th>Ziel</th>
        <th>Ausgang</th>
        <th><button class="th" onclick={() => sort('rGross')}>R vor{arrow('rGross')}</button></th>
        <th title="Gebühren + Slippage + Funding in R">Kosten</th>
        <th><button class="th" onclick={() => sort('rNet')}>R nach{arrow('rNet')}</button></th>
        <th title="größter Lauf für / gegen die Position (R)">MFE / MAE</th>
        <th>Chart</th>
      </tr>
    </thead>
    <tbody>
      {#each shown as e (e.id)}
        {@const pd = priceDecimals[e.sym]}
        {@const href = chartHref(e, ranges ?? null)}
        {@const cost = e.cost ? e.cost.feeR + e.cost.slipR + e.cost.fundR : null}
        <tr class:locked={e.period === 'locked'}>
          <td class="sticky">
            {e.day}{#if e.period === 'locked'}<span class="sm warnc"> gesperrt</span>{/if}
          </td>
          <td>{e.sym.replace('USDT', '')}</td>
          <td class={e.side}>{SIDE_TEXT[e.side]}</td>
          <td class="zone">
            {price(e.zoneLo, pd)} – {price(e.zoneHi, pd)}
            <div class="sm">
              {#each e.levels as l, i (i)}{i ? ' + ' : ''}<span
                  class:lstar={l.kind === e.levelKind && l.price === e.level}
                  title="{levelText(l.kind)} bei {price(l.price, pd)}{l.tail
                    ? ' (Tail-Verlust markiert)'
                    : ''}"
                >
                  {levelText(l.kind)}{l.tail ? '*' : ''}
                </span>{/each}
            </div>
          </td>
          <td class="n">{e.confluence}</td>
          {#if setup.context.length}
            <td class="sm">
              {#each e.context ?? [] as c, i (i)}<div>
                  {ctxName(i)}: {c.side} ({contextValueText(setup.context[i]?.kind ?? '', c.value)})
                </div>{/each}
            </td>
          {/if}
          <td>{minuteOfDay(e.touchMin)}</td>
          <td>
            {minuteOfDay(e.entryMin)} · {price(e.entry, pd)}
            <div class="sm muted">{e.entryExec === 'limit' ? 'Limit am Level' : 'Markt'}</div>
          </td>
          <td>
            {price(e.inval, pd)}{#if e.invalFallback && e.invalFallback !== 'none'}<div
                class="sm warnc"
              >
                Rückfall {e.invalFallback}
              </div>{/if}
          </td>
          <td>
            {e.target === null ? 'keins' : price(e.target, pd)}{#if e.targetFallback}<div
                class="sm warnc"
              >
                Rückfall 1 R
              </div>{/if}
          </td>
          <td>
            {EXIT_TEXT[e.exit ?? ''] ?? e.exit ?? '–'}
            <div class="sm muted">{minuteOfDay(e.exitMin)} · {price(e.exitPx, pd)}</div>
            {#if e.ambiguous}<div class="sm warnc" title="mehrdeutige Minute: Invalidierung zählt">
                mehrdeutig
              </div>{/if}
          </td>
          <td class="n">{signed(e.rGross)}</td>
          <td class="n">{num(cost)}</td>
          <td class="n" class:pos={(e.rNet ?? 0) > 0} class:neg={(e.rNet ?? 0) < 0}>
            <strong>{signed(e.rNet)}</strong>
          </td>
          <td class="n sm">{num(e.mfeR, 2)} / {num(e.maeR, 2)}</td>
          <td>
            {#if href}<a {href} target="_blank" rel="noopener">öffnen</a>{:else}<span class="muted">
                –
              </span>{/if}
          </td>
        </tr>
      {/each}
    </tbody>
  </table>
</div>
<p class="sm muted">
  Zone = Band um die Level (Hülle zusammengelegter Level); unterstrichen das Level, an dem
  eingestiegen wird (L*), * = Volumenprofil-Level eines Tages mit Tail-Verlust &gt; 0,1 %. Kosten =
  Gebühren + Slippage + Funding in R.
</p>
