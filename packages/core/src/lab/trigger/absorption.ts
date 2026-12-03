// Auslöser `absorption` (KONZEPT-DAILY-BIAS §2.4), Short-Fall: Bedingung (3) Delta der Kerze (Kauf − Verkauf) > 0 –
// Käufer drücken in die Zone, der Preis schließt trotzdem unter L*. Rahmen, Fenster, Quantil und Einstieg: candle.ts.
import { candleTrigger } from './candle.ts';

export const absorption = candleTrigger((_ctx, c) => c.delta > 0);
