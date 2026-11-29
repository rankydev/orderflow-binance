// Aktionen eines Panels, die die Werkzeugleiste auslöst (umgesetzt in Panel.svelte: Zustand ändern,
// auf Controller/TPO anwenden, URL schreiben).
import type { ChartStyle, FootprintOptions } from '../footprint-options.ts';
import type { ProfileParams } from '../profile/model.ts';
import type { StatRow } from '../stats-grid.ts';
import type { TpoOptions } from '../tpo/model.ts';
import type { ZoneSetting } from '../time-format.ts';
import type { ColorMode, ColorScope } from '../types.ts';

export interface PanelActions {
  chooseSym(v: string): void;
  chooseTf(v: string): void;
  setView(v: 'chart' | 'tpo'): void;
  chooseStyle(v: ChartStyle): void;
  chooseR(v: string): void;
  setFp(patch: Partial<FootprintOptions>): void;
  setImb(patch: Partial<FootprintOptions['imb']>): void;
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
  setTpo(patch: Partial<TpoOptions>): void;
  setZone(z: ZoneSetting): void;
  toggleTip(): void;
  toggleDiag(): void;
  toggleLegendPin(): void;
  /** aktuelle URL in die Zwischenablage; true = kopiert */
  copyLink(): Promise<boolean>;
}
