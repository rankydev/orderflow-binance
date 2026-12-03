// Register der Auslöser: kind → Schrittfunktion. Ein neuer Auslöser ist eine Datei plus Eintrag plus Tests.
import { absorption } from './absorption.ts';
import { deltaReversal } from './delta-reversal.ts';
import { touch } from './touch.ts';
import type { TriggerStep } from './types.ts';

export * from './types.ts';
export { candleEndingAt, deltaThreshold, CANDLE_MIN, DELTA_Q_SESSIONS } from './candle.ts';
export { deltaSinceHigh } from './delta-reversal.ts';
export const TRIGGERS: Readonly<Record<string, TriggerStep>> = {
  touch,
  absorption,
  delta_reversal: deltaReversal,
};
