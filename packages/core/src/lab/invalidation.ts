// Invalidierung als Preisstelle (KONZEPT-DAILY-BIAS §2.5): steht mit dem Einstieg fest; wird sie gehandelt (Short:
// Hoch ≥ N), endet das Szenario sofort. Register kind → Funktion; Preise im Short-Rahmen.
//   (a) zone_edge        ferne Bandkante + Puffer × ATR (Puffer 0,15 / 0,25, Standard 0,25 nach E1)
//   (b) next_level       nächstes Level des Plans jenseits der Zone (alle Arten, auch POC und Vortagesextrem) + 0,15 ×
//                        ATR. Rückfall auf (a) mit 0,25 (ausgewiesen): kein Level jenseits, oder die Stelle läge
//                        weiter als 1,0 × ATR vom Einstieg
//   (c) trigger_extreme  Hoch der Bestätigungskerze + 0,05 × ATR, mindestens 0,25 × ATR vom Einstieg (sonst auf
//                        diesen Abstand gesetzt, ausgewiesen); nur mit Kerzen-Auslöser (setup.ts)
// Unabhängig davon gilt die Zone als „gebrochen" (vor dem Einstieg, §2.4), wenn zone_edge gehandelt wird – mit dem
// Puffer des Setups bei (a), sonst 0,25 × ATR (breakLevel).
import type { Invalidation } from './setup.ts';

export const NEXT_LEVEL_BUFFER_ATR = 0.15;
export const NEXT_LEVEL_MAX_ATR = 1.0;
export const FALLBACK_BUFFER_ATR = 0.25;
export const TRIGGER_EXTREME_BUFFER_ATR = 0.05;
export const TRIGGER_EXTREME_MIN_ATR = 0.25;

export interface InvalidationContext {
  /** ferne Bandkante im Short-Rahmen */
  readonly far: number;
  readonly atr: number;
  /** Einstiegspreis im Short-Rahmen */
  readonly entry: number;
  /** alle Level-Preise des Plans (echt bzw. Placebo) im Short-Rahmen */
  readonly levels: readonly number[];
  /** Hoch der Bestätigungskerze im Rahmen (Kerzen-Auslöser), sonst null */
  readonly candleHigh: number | null;
}

export interface InvalidationResult {
  price: number;
  /** Rückfall- bzw. Mindestabstandsregel hat gegriffen */
  fallback: 'none' | 'no_level' | 'too_far' | 'min_distance';
}

export type InvalidationFn = (ctx: InvalidationContext, p: Invalidation) => InvalidationResult;

export const zoneEdgePrice = (far: number, atr: number, bufferAtr: number): number =>
  far + bufferAtr * atr;

export const zoneEdge: InvalidationFn = (ctx, p) => ({
  price: zoneEdgePrice(ctx.far, ctx.atr, p.kind === 'zone_edge' ? p.bufferAtr : 0),
  fallback: 'none',
});

export const nextLevel: InvalidationFn = (ctx) => {
  let next = Infinity;
  for (const L of ctx.levels) if (L > ctx.far && L < next) next = L;
  if (next === Infinity)
    return { price: zoneEdgePrice(ctx.far, ctx.atr, FALLBACK_BUFFER_ATR), fallback: 'no_level' };
  const price = next + NEXT_LEVEL_BUFFER_ATR * ctx.atr;
  if (price - ctx.entry > NEXT_LEVEL_MAX_ATR * ctx.atr)
    return { price: zoneEdgePrice(ctx.far, ctx.atr, FALLBACK_BUFFER_ATR), fallback: 'too_far' };
  return { price, fallback: 'none' };
};

export const triggerExtreme: InvalidationFn = (ctx) => {
  if (ctx.candleHigh === null) throw new Error('trigger_extreme ohne Bestätigungskerze');
  const a = ctx.candleHigh + TRIGGER_EXTREME_BUFFER_ATR * ctx.atr;
  const min = ctx.entry + TRIGGER_EXTREME_MIN_ATR * ctx.atr;
  return a >= min ? { price: a, fallback: 'none' } : { price: min, fallback: 'min_distance' };
};

export const INVALIDATIONS: Readonly<Record<Invalidation['kind'], InvalidationFn>> = {
  zone_edge: zoneEdge,
  next_level: nextLevel,
  trigger_extreme: triggerExtreme,
};

/** Bruchstelle der Zone vor dem Einstieg (§2.4): zone_edge mit dem Puffer des Setups, sonst 0,25 × ATR. */
export function breakLevel(far: number, atr: number, inv: Invalidation): number {
  return zoneEdgePrice(far, atr, inv.kind === 'zone_edge' ? inv.bufferAtr : FALLBACK_BUFFER_ATR);
}
