// Register der Auslöser: kind → Schrittfunktion. Ein neuer Auslöser ist eine Datei plus Eintrag plus Tests.
import { touch } from './touch.ts';
import type { TriggerStep } from './types.ts';

export * from './types.ts';
export const TRIGGERS: Readonly<Record<string, TriggerStep>> = { touch };
