<script lang="ts">
  // App-Hülle (Etappe 2): liest die URL einmal, hält den App-weiten Zustand und die Panels und schreibt
  // URL und Fenstertitel. Alles Chartbezogene steht in lib/panel/Panel.svelte (Zustand:
  // lib/panel-state.svelte.ts, URL-Codec: lib/url-state.ts). Heute ein Panel ohne Präfix; ein zweites
  // (Präfix „b.", Etappe 6) ist im Codec vorbereitet, aber nicht aktiviert.
  import './app.css';
  import { APP_TITLE } from './app-info.ts';
  import { AppState } from './lib/app-state.svelte.ts';
  import { PanelState } from './lib/panel-state.svelte.ts';
  import { buildSearch, PANEL_PREFIX, parseAppUrl } from './lib/url-state.ts';
  import Panel from './lib/panel/Panel.svelte';
  import { DrawingStore } from './lib/drawings/store.svelte.ts';
  import { openBackend } from './lib/drawings/storage.ts';
  import { AppServices } from './lib/services.ts';
  import { STATS_HEIGHT_KEY } from './lib/ui-state.ts';

  const params = new URLSearchParams(location.search);
  const app = new AppState(parseAppUrl(params), import.meta.env.DEV);
  const panels = [PanelState.fromSearch(params, PANEL_PREFIX.a)];
  // Zeichnungen: eine Instanz für alle Panels (IndexedDB, sonst localStorage, sonst nur im Speicher;
  // Abgleich mit anderen Tabs). Nicht in der URL.
  const drawings = DrawingStore.forBrowser(openBackend());
  // aktives Panel: Tastatur, Fenstertitel (mit einem Panel immer das erste)
  const activeIndex = 0;
  // geteilte Dienste: eine SSE-Verbindung je Symbol, globaler Abfrage-Begrenzer, /symbols einmal
  const services = new AppServices();
  services.setActive(panels[activeIndex]!.id);
  const svcOf = (i: number) => services.forPanel(panels[i]!.id, STATS_HEIGHT_KEY);

  function syncUrl(): void {
    history.replaceState(
      null,
      '',
      buildSearch(
        panels.map((p) => p.query()),
        app.url(),
      ),
    );
    const a = panels[activeIndex]!;
    document.title = `${a.sym} ${a.tf} · ${APP_TITLE}`;
  }
</script>

<main>
  {#each panels as ps, i (ps.prefix)}
    <Panel
      {ps}
      {app}
      {drawings}
      svc={svcOf(i)}
      active={i === activeIndex}
      exposeDebug={i === 0}
      onurl={syncUrl}
    />
  {/each}
</main>

<style>
  main {
    display: flex;
    height: 100%;
    min-height: 0;
  }
  main > :global(*) {
    flex: 1 1 0;
    min-width: 0;
  }
</style>
