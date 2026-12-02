// Zeiträume des Setup-Labors (KONZEPT-DAILY-BIAS §3.5, E4 a) und ihre Sperre. Rein, ohne I/O.
//
//   Aufwärmzeit  2025-01-01 … 2025-03-01   nur Vorgeschichte (ATR, Placebo-Spender), nie ausgewertet
//   Entwicklung  2025-03-02 … 2026-08-31   wird immer ganz ausgewertet (kein Teilzeitraum wählbar)
//   gesperrt     2026-09-01 … 2026-11-30   nur nach `lab unlock <setup_hash>` (Budget, chain.ts)
//   Vorwärts     ab 2026-12-01             nie rückblickend (nur das Protokoll ab LAB-4)
import { formatDay, parseDay } from '../time.ts';

export const LAB_DATA_FROM = '2025-01-01';
export const DEV_FROM = '2025-03-02';
export const DEV_TO = '2026-08-31';
export const LOCK_FROM = '2026-09-01';
export const LOCK_TO = '2026-11-30';
export const FORWARD_FROM = '2026-12-01';

export type Period = 'warmup' | 'development' | 'locked' | 'forward';

export function periodOf(day: string | number): Period {
  const d = typeof day === 'number' ? day : parseDay(day);
  if (d < parseDay(DEV_FROM)) return 'warmup';
  if (d <= parseDay(DEV_TO)) return 'development';
  if (d <= parseDay(LOCK_TO)) return 'locked';
  return 'forward';
}

export class LockedPeriodError extends Error {}

/**
 * Darf der Tag ausgewertet (Setup-Ergebnis erzeugt) werden? Entwicklung immer; gesperrter Zeitraum nur
 * mit Öffnung für genau dieses Setup; Aufwärmzeit und Vorwärts-Zeitraum nie. Wirft sonst.
 */
export function assertEvaluable(day: string | number, unlocked: boolean): void {
  const p = periodOf(day);
  const s = typeof day === 'number' ? formatDay(day) : day;
  if (p === 'development') return;
  if (p === 'locked' && unlocked) return;
  if (p === 'locked')
    throw new LockedPeriodError(
      `${s} liegt im gesperrten Zeitraum ${LOCK_FROM} … ${LOCK_TO} – nur nach lab unlock <setup_hash>`,
    );
  if (p === 'forward')
    throw new LockedPeriodError(
      `${s} liegt im Vorwärts-Zeitraum ab ${FORWARD_FROM} – das Labor rechnet ihn nie rückblickend`,
    );
  throw new LockedPeriodError(`${s} liegt in der Aufwärmzeit (vor ${DEV_FROM}) – nicht auswertbar`);
}

/**
 * Letzter Tag, den das Labor überhaupt laden darf: Ende der Entwicklung, mit Öffnung Ende des gesperrten
 * Zeitraums. Tage ab dem Vorwärts-Zeitraum nie.
 */
export function loadUntil(unlocked: boolean): string {
  return unlocked ? LOCK_TO : DEV_TO;
}

/** Alle auswertbaren Tage (Tagesindex) in Reihenfolge: Entwicklung, mit Öffnung dazu der gesperrte Zeitraum. */
export function evaluationDays(unlocked: boolean): number[] {
  const out: number[] = [];
  for (let d = parseDay(DEV_FROM); d <= parseDay(loadUntil(unlocked)); d++) out.push(d);
  return out;
}
