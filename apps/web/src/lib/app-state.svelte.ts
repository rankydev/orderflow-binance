// App-weiter UI-Zustand (Etappe 2): gilt für alle Panels – Anzeigezone, schwebender Tooltip, angeheftete
// Legende, Diagnosezeile. Die Zone ist global (time-format.setDisplayZone), Tooltip und Legende werden je
// Gerät gemerkt (localStorage-Schlüssel unverändert: ofb.tooltip.on, ofb.legend.open).
import { setDisplayZone, type ZoneSetting } from './time-format.ts';
import { loadLegendOpen, loadTooltipOn, storeLegendOpen, storeTooltipOn } from './ui-state.ts';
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

  constructor(url: AppUrl, dev: boolean) {
    this.tz = url.tz;
    this.debug = url.debug;
    this.diagOpen = dev || url.debug;
    this.tipOn = loadTooltipOn();
    this.legendPinned = loadLegendOpen();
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

  url(): AppUrl {
    return { tz: this.tz, debug: this.debug };
  }
}
