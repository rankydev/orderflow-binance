// App-weit geteilte Ressourcen (Etappe 6): Live-Verbindungen (eine je Symbol), globaler Abfrage-Begrenzer
// und /symbols. Die App legt EINE Instanz an und reicht jedem Panel seine Sicht (PanelServices) weiter;
// ein Controller ohne Dienste (Tests, Messskripte) legt sich eigene an und verhält sich wie bisher.
import { ApiClient } from './api.ts';
import { FetchLimiter, limiterCapacity } from './fetch-limiter.ts';
import { LiveHub } from './live-hub.ts';
import { LiqZoneHub } from './liqzone/hub.ts';
import { plainFetch, type FetchFn } from './request-queue.ts';
import { SymbolsHub } from './symbols-hub.ts';
import { STATS_HEIGHT_KEY } from './ui-state.ts';

export interface PanelServices {
  live: LiveHub;
  symbols: SymbolsHub;
  limiter: FetchLimiter | null;
  /** Geschätzte Liquidationszonen (Etappe B2c): ein Rechen-Worker app-weit */
  liqZones: LiqZoneHub;
  /** Kennung des Panels (Vorrang des aktiven Panels im Begrenzer) */
  panel: string;
  /** localStorage-Schlüssel der Stats-Höhe dieses Panels */
  statsKey: string;
}

/** FetchFn einer RequestQueue dieses Panels (`urgentIf`: Priorität des Bedarfs → sichtbar?). */
export function queueFetch(svc: PanelServices, urgentIf: (p: number) => boolean): FetchFn {
  return svc.limiter ? svc.limiter.bind(svc.panel, urgentIf) : plainFetch;
}

/** Einzelne Abfrage dieses Panels (z. B. Neuladen nach commit): dringend, über den Begrenzer. */
export function panelFetch(
  svc: PanelServices,
  url: string,
  init: { signal?: AbortSignal; cache?: RequestCache },
): Promise<Response> {
  return svc.limiter
    ? svc.limiter.fetch(url, init, { panel: svc.panel, urgent: true })
    : fetch(url, init);
}

/** Eigene Dienste eines alleinstehenden Controllers (ohne Begrenzer, wie vor Etappe 6). */
export function standaloneServices(api: ApiClient): PanelServices {
  return {
    live: new LiveHub({ base: api.base }),
    symbols: new SymbolsHub(api),
    limiter: null,
    liqZones: LiqZoneHub.browser(),
    panel: 'a',
    statsKey: STATS_HEIGHT_KEY,
  };
}

export class AppServices {
  readonly api: ApiClient;
  readonly live: LiveHub;
  readonly limiter: FetchLimiter;
  readonly symbols: SymbolsHub;
  /**
   * Geschätzte Liquidationszonen: ein Worker für alle Panels/Symbole (startet beim ersten Bedarf); seine
   * Abfragen laufen über den Begrenzer (app-weit, sichtbare Sicht dringend, Prüfen im Hintergrund nicht)
   */
  readonly liqZones: LiqZoneHub;
  private activePanel: string | null = null;
  private expectedLive = 0;

  constructor(base: string = import.meta.env.VITE_API_BASE ?? '') {
    this.limiter = new FetchLimiter({
      // offene, angeforderte (verbindend/Backoff) und gleich erwartete SSE-Verbindungen zählen
      capacity: () =>
        limiterCapacity(Math.max(this.live.openCount, this.live.symbols.length, this.expectedLive)),
      isActive: (p) => p === null || p === this.activePanel,
    });
    this.live = new LiveHub({ base, onCount: () => this.limiter.pump() });
    this.api = new ApiClient(base, (u, i) =>
      this.limiter.fetch(
        u,
        { signal: i.signal ?? undefined, cache: i.cache },
        { panel: null, urgent: true },
      ),
    );
    this.symbols = new SymbolsHub(this.api);
    this.liqZones = LiqZoneHub.browser((u, i) =>
      this.limiter.fetch(
        u,
        { signal: i.signal, cache: i.cache },
        { panel: null, urgent: i.urgent },
      ),
    );
  }

  /**
   * Zahl der Live-Verbindungen, die die Panels gleich brauchen (verschiedene Symbole in Chart-Ansicht):
   * der Begrenzer rechnet sie schon vor dem Öffnen ein (Start mit zwei Symbolen).
   */
  expectLive(n: number): void {
    if (n === this.expectedLive) return;
    this.expectedLive = n;
    this.limiter.pump();
  }

  /** Aktives Panel (Vorrang seiner Abfragen). */
  setActive(panel: string | null): void {
    if (panel === this.activePanel) return;
    this.activePanel = panel;
    this.limiter.pump();
  }

  forPanel(panel: string, statsKey: string): PanelServices {
    return {
      live: this.live,
      symbols: this.symbols,
      limiter: this.limiter,
      liqZones: this.liqZones,
      panel,
      statsKey,
    };
  }
}
