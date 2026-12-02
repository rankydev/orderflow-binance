// Invalidierung als Preisstelle (KONZEPT-DAILY-BIAS §2.5): steht vor dem Einstieg fest; wird sie gehandelt
// (Short: Hoch ≥ N), endet das Szenario sofort. Register kind → Funktion; Preise im Short-Rahmen.
// LAB-2a: (a) `zone_edge` – ferne Bandkante + Puffer × ATR (Puffer 0,15 / 0,25, Standard 0,25 nach E1).

export interface InvalidationContext {
  /** ferne Bandkante im Short-Rahmen */
  readonly far: number;
  readonly atr: number;
}

export type InvalidationFn = (ctx: InvalidationContext, params: { bufferAtr: number }) => number;

export const zoneEdge: InvalidationFn = (ctx, p) => ctx.far + p.bufferAtr * ctx.atr;

export const INVALIDATIONS: Readonly<Record<string, InvalidationFn>> = { zone_edge: zoneEdge };
