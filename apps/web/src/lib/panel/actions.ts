// Aktionen eines Panels, die die Werkzeugleiste auslöst (umgesetzt in Panel.svelte: Zustand ändern,
// auf Controller/TPO anwenden, URL schreiben).
import type { ChartStyle, FootprintOptions } from '../footprint-options.ts';
import type { ProfileParams } from '../profile/model.ts';
import type { StatRow } from '../stats-grid.ts';
import type { TpoOptions } from '../tpo/model.ts';
import type { ZoneSetting } from '../time-format.ts';
import type { ColorMode, ColorScope } from '../types.ts';
import type { DepthParams } from '../depth/model.ts';
import type { LqzParams } from '../liqzone/model.ts';
import type { RflParams } from '../refill/model.ts';
import type { DvParams } from '../cvddiv/model.ts';
import type { CvdModeParam, SubPaneToggles } from '../sub-panes.ts';

export interface PanelActions {
  chooseSym(v: string): void;
  chooseTf(v: string): void;
  setView(v: 'chart' | 'tpo'): void;
  chooseStyle(v: ChartStyle): void;
  chooseR(v: string): void;
  setFp(patch: Partial<FootprintOptions>): void;
  setImb(patch: Partial<FootprintOptions['imb']>): void;
  /** Unterfläche unter dem Kurs an/aus (sub-panes.ts SUB_PANE_TOGGLES) */
  setPane(id: keyof SubPaneToggles, on: boolean): void;
  /** CVD-Linie: je Tag (Sitzungsbeginn) oder fortlaufend über den geladenen Bereich */
  setCvdMode(m: CvdModeParam): void;
  toggleStatRow(r: StatRow): void;
  setColorMode(m: ColorMode): void;
  setColorScope(s: ColorScope): void;
  setProf(patch: Partial<ProfileParams>): void;
  toggleProfile(): void;
  /** Werkzeug „Bereichsprofil" an/aus */
  toggleRange(): void;
  clearRange(): void;
  toggleBt(): void;
  setBtMin(v: number): void;
  /** Liquidationen (Etappe B): Marker an/aus, Schwelle, Stats-Zeilen Liq Long/Short an/aus */
  toggleLq(): void;
  setLqMin(v: number): void;
  toggleLqRows(): void;
  /** Kaskaden bündeln an/aus (nur Darstellung) */
  toggleLqCluster(): void;
  /** Geschätzte Liquidationszonen (Etappe B2c): Einstellungen ändern (URL, Controller) */
  setLqz(patch: Partial<LqzParams>): void;
  /** Refill (Etappe R3, vorläufig): an/aus und Regler (Mindestgröße je Symbol gemerkt) */
  toggleRf(): void;
  setRf(patch: Partial<RflParams>): void;
  /** CVD-Divergenz (Beobachtung): an/aus, Schwelle, 4-h-Beobachtung, ausgeblendete zeigen */
  toggleDv(): void;
  setDv(patch: Partial<DvParams>): void;
  /** Tiefenleiste (Etappe B) */
  toggleDp(): void;
  setDp(patch: Partial<DepthParams>): void;
  setTpo(patch: Partial<TpoOptions>): void;
  setZone(z: ZoneSetting): void;
  toggleTip(): void;
  toggleDiag(): void;
  toggleLegendPin(): void;
  /** aktuelle URL in die Zwischenablage; true = kopiert */
  copyLink(): Promise<boolean>;
}

/** Split View (Etappe 6): Zustand und Bedienung für die Kopfzeile eines Panels. */
export interface SplitUi {
  /** zwei Panels aktiv */
  on: boolean;
  /** dieses Panel trägt die app-weiten Elemente (Split-Knopf, Zeitzone, „⋯") */
  global: boolean;
  /** schmales Fenster: Umschalter statt Nebeneinander */
  narrow: boolean;
  /** Lage dieses Panels (0 links/A, 1 rechts/B) */
  index: number;
  /** angezeigtes Panel im schmalen Fenster */
  shown: number;
  /** Kurzbezeichnung beider Panels (Umschalter), z. B. „BTC TPO" */
  labels: string[];
  xhair: boolean;
  range: boolean;
  /** '' = Zeitbereich synchronisierbar, sonst der Grund (Tooltip) */
  rangeReason: string;
  /** Teilerposition (Anteil links) */
  sp: number;
  toggle(): void;
  /** dieses Panel schließen (das andere wird Panel 0) */
  close(): void;
  swap(): void;
  show(i: number): void;
  setXhair(on: boolean): void;
  setRange(on: boolean): void;
  resetSp(): void;
}
