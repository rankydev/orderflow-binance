<script lang="ts">
  // Berichtsseite des Setup-Labors (KONZEPT-DAILY-BIAS §4.2, LAB-3): rein lesend. Übersicht aller Setups und
  // Versuche (#/) und Detailbericht je Versuch (#/s/<setup-hash>[/<versuchsordner>]). Alle Zahlen kommen
  // unverändert aus den Ergebnisdateien über die API; die Seite zählt nichts, öffnet nichts und rechnet keine Kennzahl.
  import './lab.css';
  import { onDestroy } from 'svelte';
  import type { LabDetailResponse, LabOverviewResponse } from '@orderflow/core/lab-api';
  import { fetchChartRanges, fetchJson, LabFetchError } from '../lib/lab/api.ts';
  import { apiPath, parseRoute, type ChartRange, type LabRoute } from '../lib/lab/model.ts';
  import Overview from './Overview.svelte';
  import Detail from './Detail.svelte';

  let route = $state<LabRoute>(parseRoute(location.hash));
  let overview = $state<LabOverviewResponse | null>(null);
  let detail = $state<LabDetailResponse | null>(null);
  let error = $state<string | null>(null);
  let loading = $state(false);
  /** zählt jede neu geladene Antwort: die Fehlergrenze beginnt mit jeder neuen Antwort neu */
  let seq = $state(0);
  /** Datenbereich des Charts je Symbol: undefined = lädt noch, null = nicht erreichbar */
  let ranges = $state<Record<string, ChartRange> | null | undefined>(undefined);
  let rangesStarted = false;
  let ac: AbortController | null = null;

  const onHash = () => {
    route = parseRoute(location.hash);
    detail = null; // nie die vorige Antwort unter neuer Adresse zeigen
  };
  window.addEventListener('hashchange', onHash);
  onDestroy(() => {
    window.removeEventListener('hashchange', onHash);
    ac?.abort();
  });

  async function load(r: LabRoute) {
    ac?.abort();
    const my = new AbortController();
    ac = my;
    error = null;
    const path = apiPath(r);
    if (!path) {
      error = 'Unbekannte Adresse – zurück zur Übersicht.';
      return;
    }
    loading = true;
    try {
      if (r.view === 'overview') {
        const o = await fetchJson<LabOverviewResponse>(path, my.signal);
        if (my.signal.aborted) return;
        overview = o;
        seq++;
        document.title = 'Setup-Labor – Übersicht';
      } else {
        detail = null;
        const d = await fetchJson<LabDetailResponse>(path, my.signal);
        if (my.signal.aborted) return;
        detail = d;
        seq++;
        document.title = `Setup-Labor – ${d.summary.setup.id}`;
        window.scrollTo(0, 0);
        if (!rangesStarted) {
          rangesStarted = true;
          void fetchChartRanges().then((x) => (ranges = x));
        }
      }
    } catch (e) {
      if (my.signal.aborted) return;
      error =
        e instanceof LabFetchError
          ? e.message
          : `Laborergebnisse nicht erreichbar (${e instanceof Error ? e.message : String(e)}).`;
    } finally {
      if (ac === my) loading = false;
    }
  }

  $effect(() => {
    void load(route);
  });
</script>

<div class="lab">
  <header class="top">
    <a class="home" href="#/">Setup-Labor</a>
    <span class="sub">Ergebnisse der Setups · nur lesend</span>
    <a class="chart" href="./">zum Chart</a>
  </header>

  {#if error}
    <div class="banner err" role="alert">{error}</div>
    {#if route.view !== 'overview'}<p><a href="#/">Zur Übersicht</a></p>{/if}
  {:else if loading && ((route.view === 'overview' && !overview) || (route.view === 'detail' && !detail))}
    <p class="muted">Lade Laborergebnisse …</p>
  {/if}

  <!-- Fehlergrenze (LAB-3b): ein Darstellungsfehler (z. B. eine unerwartete Form älterer Ergebnisse) zeigt eine
       lesbare Meldung, statt die Seite lahmzulegen; mit jeder neuen Adresse beginnt die Grenze neu (key) -->
  {#key `${JSON.stringify(route)}|${seq}`}
    <svelte:boundary onerror={(e) => console.error('Laborseite: Darstellungsfehler', e)}>
      {#if !error && route.view === 'overview' && overview}
        <Overview o={overview} />
      {:else if !error && route.view === 'detail' && detail}
        <Detail d={detail} {ranges} />
      {/if}
      {#snippet failed(e)}
        <div class="banner err" role="alert">
          Dieser Bericht lässt sich nicht darstellen ({e instanceof Error ? e.message : String(e)}).
          Die Seite liest nur; die gespeicherten Dateien wurden dabei nicht verändert. Bitte die
          Adresse dieser Seite melden.
        </div>
        <p><a href="#/">Zur Übersicht</a></p>
      {/snippet}
    </svelte:boundary>
  {/key}

  <footer class="hints">
    <p>
      Analysewerkzeug, <strong>keine Anlageberatung</strong>, kein Signaldienst. BTC und ETH sind
      keine zwei Bestätigungen (sie laufen fast gleich). Slippage ist eine Annahme. Ein auffälliges
      Setup ist ein Kandidat zum Beobachten, kein Beleg.
    </p>
  </footer>
</div>
