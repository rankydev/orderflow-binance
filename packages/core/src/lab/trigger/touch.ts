// Auslöser `touch` (KONZEPT-DAILY-BIAS §2.4): keiner – misst das nackte Level. Limit bei L*; gefüllt, wenn das Hoch
// L* + 1 Tick erreicht (Short; Long gespiegelt). Hoch genau auf L* füllt nicht.
import type { TriggerStep } from './types.ts';

export const touch: TriggerStep = Object.assign(
  (ctx: Parameters<TriggerStep>[0], m: number) =>
    ctx.k.h[m]! >= ctx.lStar + ctx.tick ? { m, px: ctx.lStar, exec: 'limit' as const } : null,
  { fillsInMinute: true },
);
