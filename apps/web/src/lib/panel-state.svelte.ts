// Zustand eines Chart-Panels (Etappe 2): Einstellungen (URL), Werkzeugzustand und die zuletzt gelesenen
// Anzeigewerte des Controllers. Reine Zustandslogik ohne Controller-Zugriff – angewendet wird in
// Panel.svelte. Getestet in test/panel-state.test.ts (Svelte-Runen über den Compiler in Vitest).
import { STAT_ROWS, type StatRow } from './stats-grid.ts';
import {
  chartStyleOf,
  chartStylePatch,
  type ChartStyle,
  type FootprintOptions,
} from './footprint-options.ts';
import type { ProfileMode, ProfileParams } from './profile/model.ts';
import type { TpoOptions } from './tpo/model.ts';
import type { ColorMode, ColorScope, SymbolInfo } from './types.ts';
import type { LiveInfo, Readout } from './controller.ts';
import type { ProfileReadout, RangeSummary } from './profile/layer.ts';
import type { BigTradesReadout } from './bigtrades/layer.ts';
import type { LiqReadout } from './liq/layer.ts';
import type { DepthReadout } from './depth/layer.ts';
import type { DepthParams } from './depth/model.ts';
import type { LqzParams } from './liqzone/model.ts';
import type { LqzReadout } from './liqzone/layer.ts';
import type { RflParams } from './refill/model.ts';
import type { RflReadout } from './refill/layer.ts';
import type { DvParams } from './cvddiv/model.ts';
import type { DvReadout } from './cvddiv/layer.ts';
import { MAX_MIN_USDT } from './bigtrades/model.ts';
import type { TpoReadout } from './tpo/view.ts';
import { loadProfileLastMode, storeProfileLastMode, type DataStand } from './ui-state.ts';
import { parsePanelUrl, panelQuery, type PanelUrl, type PanelViewKind } from './url-state.ts';
import type { CvdModeParam, SubPaneToggles } from './sub-panes.ts';
import { baseAsset } from './format.ts';
import { isDrawTool, toolInTpo, type Tool } from './tools.ts';

export type { Tool } from './tools.ts';

let panelSeq = 0;

export class PanelState {
  /** Feste Kennung (Etappe 6: bleibt beim Tauschen der Seiten; Vorrang im Abfrage-Begrenzer) */
  readonly id = `p${++panelSeq}`;
  /** URL-Präfix ('' = erstes Panel mit den bisherigen Parameternamen; Etappe 6: 'b.' = zweites) */
  prefix: string;
  /** Zustand beim Laden (URL), z. B. für at= und die Big-Trades-Schwelle der URL */
  readonly init: PanelUrl;

  // ---------------------------------------------------------------- Einstellungen (URL)
  sym = $state('');
  tf = $state('');
  /** Zeilengröße: 'auto' oder Ticks (Text) */
  rMode = $state('auto');
  fpo = $state<FootprintOptions>() as FootprintOptions;
  prof = $state<ProfileParams>() as ProfileParams;
  view = $state<PanelViewKind>('chart');
  tpo = $state<TpoOptions>() as TpoOptions;
  btOn = $state(false);
  btMin = $state<number | null>(null);
  /** Liquidationen (Etappe B): Marker an, Schwelle (ganze USDT; je Symbol gemerkt) */
  lqOn = $state(false);
  lqMin = $state<number | null>(null);
  /** Kaskaden bündeln (Standard an; URL lqc=0) */
  lqCluster = $state(true);
  /** Geschätzte Liquidationszonen (Etappe B2c) */
  lqz = $state<LqzParams>() as LqzParams;
  /** Tiefenleiste (Etappe B) */
  dp = $state<DepthParams>() as DepthParams;
  /** Refill (Etappe R3, vorläufig): an, Mindestgröße (je Symbol gemerkt; null bis aufgelöst), Regelparameter */
  rf = $state<RflParams>() as RflParams;
  /** CVD-Divergenz (Beobachtung): an, Schwelle, 4-h-Beobachtung, ausgeblendete zeigen */
  dv = $state<DvParams>() as DvParams;
  /** Schaltbare Unterflächen unter dem Kurs (sub-panes.ts), z. B. Volumenbalken */
  panes = $state<SubPaneToggles>() as SubPaneToggles;
  /** CVD-Linie: je Tag (Standard) oder fortlaufend */
  cvdMode = $state<CvdModeParam>('day');
  /** Färbung der Footprint-Zellen (nicht in der URL, wie bisher) */
  colorMode = $state<ColorMode>('gradient');
  colorScope = $state<ColorScope>('visible');
  /** zuletzt eingeschalteter Profilmodus (für den Hauptklick „Profil" an/aus) */
  lastProfileMode = $state<Exclude<ProfileMode, 'off'>>('daily');

  // ---------------------------------------------------------------- Werkzeug und Ansicht
  tool = $state<Tool>('none');
  /** „Werkzeug behalten": nach dem Zeichnen bleibt das Zeichenwerkzeug aktiv (Doppelklick/Schalter) */
  keepTool = $state(false);
  /** Karte der Bereichszusammenfassung geschlossen (bis zum nächsten Bereich) */
  summaryHidden = $state(false);
  /** Controller gestartet (Symbol und Zeitrahmen bekannt) */
  ready = $state(false);

  // ---------------------------------------------------------------- Anzeigewerte (vom Controller)
  symbols = $state.raw<string[]>([]);
  symInfo = $state.raw<SymbolInfo | null>(null);
  timeframes = $state.raw<string[]>([]);
  rOptions = $state.raw<number[]>([]);
  profLadder = $state.raw<number[]>([]);
  /** höchste wählbare Big-Trades-Schwelle (Server-Grenze) */
  btMaxMin = $state(MAX_MIN_USDT);
  dataTo = $state(0);
  ro = $state.raw<Readout | null>(null);
  live = $state.raw<LiveInfo | null>(null);
  pro = $state.raw<ProfileReadout | null>(null);
  tro = $state.raw<TpoReadout | null>(null);
  bro = $state.raw<BigTradesReadout | null>(null);
  lro = $state.raw<LiqReadout | null>(null);
  dro = $state.raw<DepthReadout | null>(null);
  lzro = $state.raw<LqzReadout | null>(null);
  rfro = $state.raw<RflReadout | null>(null);
  dvro = $state.raw<DvReadout | null>(null);
  summary = $state.raw<RangeSummary | null>(null);
  stand = $state.raw<DataStand | null>(null);
  atLiveEdge = $state(true);
  error = $state('');
  noData = $state(false);
  /** Hover-Text (Chart/TPO) und ob er nach Verlassen des Charts abgeblendet stehen bleibt */
  hover = $state('');
  hoverStale = $state(false);

  // ---------------------------------------------------------------- abgeleitet
  readonly style: ChartStyle = $derived(chartStyleOf(this.fpo));
  readonly base: string = $derived(
    baseAsset(this.symInfo?.name === this.sym ? this.symInfo : { name: this.sym }),
  );
  readonly profileOn: boolean = $derived(this.prof.mode !== 'off');
  readonly btFloor: number | null = $derived(this.symInfo?.bigTrades?.minUsdt ?? null);

  /** Speicher für den gemerkten Profilmodus (Tests: eigener Speicher) */
  private store: Pick<Storage, 'getItem' | 'setItem'> | null | undefined;

  constructor(url: PanelUrl, prefix = '', store?: Pick<Storage, 'getItem' | 'setItem'> | null) {
    this.prefix = prefix;
    this.init = url;
    this.sym = url.sym;
    this.tf = url.tf;
    this.rMode = url.r;
    this.fpo = url.fpo;
    this.prof = url.prof;
    this.view = url.view;
    this.tpo = url.tpo;
    this.btOn = url.bt.on;
    this.lqOn = url.lq.on;
    this.lqMin = url.lq.min;
    this.lqCluster = url.lq.cluster;
    this.dp = { ...url.dp };
    this.rf = { ...url.rf };
    this.dv = { ...url.dv };
    this.panes = { ...url.panes };
    this.cvdMode = url.cvdMode;
    this.lqz = { ...url.lqz, lev: [...url.lqz.lev] };
    // gemerkter Modus des Hauptklicks: aus der URL, sonst je Gerät (überlebt einen Reload)
    if (url.prof.mode !== 'off') this.lastProfileMode = url.prof.mode;
    else this.lastProfileMode = loadProfileLastMode(store) ?? 'daily';
    this.store = store;
  }

  static fromSearch(
    q: URLSearchParams,
    prefix = '',
    store?: Pick<Storage, 'getItem' | 'setItem'> | null,
  ): PanelState {
    return new PanelState(parsePanelUrl(q, prefix), prefix, store);
  }

  // ---------------------------------------------------------------- Footprint

  /** Unterfläche an/aus (Volumenbalken …) */
  setPane(id: keyof SubPaneToggles, on: boolean): void {
    this.panes = { ...this.panes, [id]: on };
  }

  patchFp(patch: Partial<FootprintOptions>): void {
    this.fpo = { ...this.fpo, ...patch };
  }

  patchImb(patch: Partial<FootprintOptions['imb']>): void {
    this.patchFp({ imb: { ...this.fpo.imb, ...patch } });
  }

  /** Stats-Zeile an/aus in fester Reihenfolge; die letzte Zeile bleibt (false = nichts geändert). */
  toggleStatRow(r: StatRow): boolean {
    const has = this.fpo.statsRows.includes(r);
    const rows = STAT_ROWS.map((x) => x.id).filter((x) =>
      x === r ? !has : this.fpo.statsRows.includes(x),
    );
    if (rows.length === 0) return false;
    this.patchFp({ statsRows: rows });
    return true;
  }

  /** Auswahl „Kerzen | Delta | …" (genau eine aktiv); false = schon gewählt. */
  chooseStyle(v: ChartStyle): boolean {
    if (v === this.style) return false;
    this.patchFp(chartStylePatch(v));
    return true;
  }

  // ---------------------------------------------------------------- Profil

  patchProf(patch: Partial<ProfileParams>): void {
    const next = { ...this.prof, ...patch };
    if (next.mode !== 'off') this.lastProfileMode = next.mode;
    this.prof = next;
  }

  /**
   * Vom Nutzer gewählter Profilmodus (Menü „Sitzungen"): merken, auch je Gerät. Automatische Wechsel
   * (Bereich gesetzt/entfernt, Symbolwechsel) gehen nur über patchProf und werden nicht gespeichert.
   */
  chooseProfileMode(m: Exclude<ProfileMode, 'off'>): void {
    this.patchProf({ mode: m });
    storeProfileLastMode(m, this.store);
  }

  /**
   * Hauptklick „Profil": aus ↔ zuletzt eingeschalteter Modus. Ohne Bereich wird ein gemerktes „nur
   * Bereich" zu „Tage" (sonst wäre nach dem Einschalten nichts zu sehen).
   */
  toggleProfile(): void {
    if (this.prof.mode !== 'off') {
      // der Modus beim Ausschalten ist der zuletzt gesehene: je Gerät merken
      storeProfileLastMode(this.prof.mode, this.store);
      this.patchProf({ mode: 'off' });
      return;
    }
    const m = this.lastProfileMode;
    this.patchProf({ mode: m === 'range' && !this.prof.range ? 'daily' : m });
  }

  // ---------------------------------------------------------------- TPO

  patchTpo(patch: Partial<TpoOptions>): void {
    this.tpo = { ...this.tpo, ...patch };
  }

  /** Ansicht wechseln; ein laufendes Werkzeug endet (TPO hat kein Bereichsprofil). */
  setView(v: PanelViewKind): boolean {
    if (v === this.view) return false;
    this.view = v;
    this.tool = 'none';
    return true;
  }

  // ---------------------------------------------------------------- Werkzeug

  /**
   * Werkzeug wählen. 'range' (Bereichsprofil) und die Zeichenwerkzeuge nur mit gestartetem Controller;
   * in der TPO-Ansicht nur Auswahl, horizontale Linie, Rechteck (Preisband) und Messen (Preis) – sonst
   * Zeiger 'none'. Ein neues Werkzeug ersetzt das alte (nie zwei zugleich, auch nicht Bereichsprofil
   * und Messen).
   */
  setTool(t: Tool): Tool {
    const needsData = t === 'range' || isDrawTool(t);
    const ok = !needsData || (this.ready && (this.view === 'chart' || toolInTpo(t)));
    this.tool = ok ? t : 'none';
    return this.tool;
  }

  /** Knopf eines Werkzeugs: aktiv → Zeiger, sonst dieses. */
  toggleTool(t: Exclude<Tool, 'none'>): Tool {
    if (this.tool === t) return this.setTool(isDrawTool(t) ? 'select' : 'none');
    return this.setTool(t);
  }

  /**
   * Zeichnung fertig: zurück auf Auswahl, außer „Werkzeug behalten" (keepTool) ist an. Liefert das
   * danach geltende Werkzeug.
   */
  drawingFinished(): Tool {
    if (isDrawTool(this.tool) && !this.keepTool) this.tool = 'select';
    return this.tool;
  }

  // ---------------------------------------------------------------- Hover

  /** Hover-Text von Chart/TPO: '' (Zeiger verlassen) lässt den letzten Text abgeblendet stehen. */
  setHover(t: string): void {
    if (t) {
      this.hover = t;
      this.hoverStale = false;
    } else this.hoverStale = true;
  }

  clearHover(): void {
    this.hover = '';
    this.hoverStale = false;
  }

  // ---------------------------------------------------------------- URL

  /** Query-Teil dieses Panels (mit führendem &, mit Präfix; Standard: das eigene). */
  query(prefix = this.prefix): string {
    return panelQuery(
      {
        sym: this.sym,
        tf: this.tf,
        r: this.rMode,
        fpo: this.fpo,
        prof: this.prof,
        // vor dem Start: Schwelle der URL weitertragen (die Untergrenze ist noch unbekannt)
        bt: { on: this.btOn, min: this.ready ? this.btMin : (this.btMin ?? this.init.bt.min) },
        btFloor: this.btFloor,
        lq: { on: this.lqOn, min: this.lqMin, cluster: this.lqCluster },
        lqz: this.lqz,
        dp: this.dp,
        rf: this.rf,
        dv: this.dv,
        panes: this.panes,
        cvdMode: this.cvdMode,
        view: this.view,
        tpo: this.tpo,
      },
      prefix,
    );
  }
}
