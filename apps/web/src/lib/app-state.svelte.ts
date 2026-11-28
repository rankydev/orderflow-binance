// App-weiter UI-Zustand (Etappe 2): gilt für alle Panels – Anzeigezone, schwebender Tooltip, angeheftete
// Legende, Diagnosezeile. Die Zone ist global (time-format.setDisplayZone), Tooltip und Legende werden je
// Gerät gemerkt (localStorage-Schlüssel unverändert: ofb.tooltip.on, ofb.legend.open).
import { setDisplayZone, type ZoneSetting } from './time-format.ts';
import {
  DRAW_MAGNET_KEY,
  DRAW_VISIBLE_KEY,
  loadFlag,
  loadLegendOpen,
  loadTooltipOn,
  storeFlag,
  storeLegendOpen,
  storeTooltipOn,
} from './ui-state.ts';
import { defaultStyle, type DrawKind, type DrawStyle } from './drawings/model.ts';
import type { AppUrl } from './url-state.ts';

export class AppState {
  tz = $state<ZoneSetting>('local');
  readonly debug: boolean;
  /** schwebender Tooltip am Zeiger (Standard an) */
  tipOn = $state(true);
  /** Legende angeheftet: steht dauerhaft in der Fußzeile (sonst nur im „?"-Popover) */
  legendPinned = $state(false);
  /** Diagnosezeile offen */
  diagOpen = $state(false);
  /** Zeichnungen sichtbar und Magnet an (je Gerät gemerkt; nicht in der URL) */
  drawVisible = $state(true);
  drawMagnet = $state(true);
  /** zuletzt gewählter Stil je Art (gilt für die nächste neue Zeichnung; nur bis zum Neuladen) */
  private drawStyles: Partial<Record<DrawKind, DrawStyle>> = {};

  constructor(url: AppUrl, dev: boolean) {
    this.tz = url.tz;
    this.debug = url.debug;
    this.diagOpen = dev || url.debug;
    this.tipOn = loadTooltipOn();
    this.legendPinned = loadLegendOpen();
    this.drawVisible = loadFlag(DRAW_VISIBLE_KEY, true);
    this.drawMagnet = loadFlag(DRAW_MAGNET_KEY, true);
    setDisplayZone(url.tz);
  }

  /** false = schon diese Zone */
  setZone(z: ZoneSetting): boolean {
    if (z === this.tz) return false;
    this.tz = z;
    setDisplayZone(z);
    return true;
  }

  toggleTip(): void {
    this.tipOn = !this.tipOn;
    storeTooltipOn(this.tipOn);
  }

  toggleLegendPin(): void {
    this.legendPinned = !this.legendPinned;
    storeLegendOpen(this.legendPinned);
  }

  toggleDrawVisible(): void {
    this.drawVisible = !this.drawVisible;
    storeFlag(DRAW_VISIBLE_KEY, this.drawVisible);
  }

  toggleDrawMagnet(): void {
    this.drawMagnet = !this.drawMagnet;
    storeFlag(DRAW_MAGNET_KEY, this.drawMagnet);
  }

  drawStyle(kind: DrawKind): DrawStyle {
    return { ...(this.drawStyles[kind] ?? defaultStyle(kind)) };
  }

  rememberDrawStyle(kind: DrawKind, st: DrawStyle): void {
    const { label: _label, ...rest } = st;
    void _label;
    this.drawStyles[kind] = rest;
  }

  url(): AppUrl {
    return { tz: this.tz, debug: this.debug };
  }
}
