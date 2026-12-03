// Register der Kontextfilter: kind → Funktion (KONZEPT-DAILY-BIAS §2.2, §7.1). Ein neuer Filter ist eine Datei plus
// Eintrag plus Tests. `contextAllows` prüft die Forderungen des Setups (with/against/none, UND-verknüpft).
import type { ContextFilter, ContextKind } from '../setup.ts';
import type { PointInTimeView } from '../view.ts';
import type { Plan, TradeSide } from '../zones.ts';
import { fundingExtreme, fundingSign } from './funding.ts';
import { oiPrice } from './oi-price.ts';
import { openLocation } from './open-location.ts';
import { trend7 } from './trend7.ts';
import type { ContextFn, ContextValue } from './types.ts';

export * from './types.ts';
export { f3At, FUNDING_EXTREME_Z } from './funding.ts';
export { oiAt } from './oi-price.ts';
export { TREND7_DEADBAND } from './trend7.ts';

export const CONTEXTS: Readonly<Record<ContextKind, ContextFn>> = {
  trend7,
  funding_sign: fundingSign,
  funding_extreme: fundingExtreme,
  oi_price: oiPrice,
  open_location: openLocation,
};

/** Werte aller Filter des Setups zur Sitzung des Plans (Reihenfolge wie `filters`). */
export function contextValues(
  view: PointInTimeView,
  plan: Plan,
  filters: readonly ContextFilter[],
): ContextValue[] {
  return filters.map((f) => CONTEXTS[f.kind](view, plan, f));
}

/** Erfüllen die Filterwerte die Forderungen für ein Szenario der Seite `side`? `unknown` erfüllt nichts. */
export function contextAllows(
  values: readonly ContextValue[],
  filters: readonly ContextFilter[],
  side: TradeSide,
): boolean {
  const other = side === 'short' ? 'long' : 'short';
  return filters.every((f, i) => {
    const s = values[i]!.side;
    if (f.is === 'with') return s === side;
    if (f.is === 'against') return s === other;
    return s === 'none';
  });
}
