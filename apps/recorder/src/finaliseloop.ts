// Tägliche Finalisierungsschleife des Recorders (aus main.ts herausgelöst, testbar ohne DB).
// Je Symbol werden die Tage nach dem letzten finalen Tag bis gestern der Reihe nach versucht; ein
// Tag, der (noch) nicht geht, beendet die Reihe für dieses Symbol bis zum nächsten Durchlauf.
// Ein Fehler NACH dem Festschreiben (postCommitError) zählt als finalisiert (Review H3): der Tag ist
// in der DB final, die Folgetage werden weiter versucht, der Fehler wird getrennt gemeldet.
// Fehlgeschlagene Versuche (Fehler, abgebrochener Kindprozess, im Versuch beendeter Prozess) werden mit
// wachsendem Abstand wiederholt (Vorfall 2026-12-04: ein Tag, dessen Finalisierung den Prozess
// beendete, wurde nach jedem Neustart sofort wieder versucht → Neustartschleife).
import { dayIndex, formatDay, type SymbolSpec } from '@orderflow/core';
import { nextAttempt, type FinaliseResult, type PostCommitError } from './finalize.ts';

export interface LoopSymbol {
  spec: SymbolSpec;
  final: { day: number } | null;
  days: Map<number, { frozen: string | null; completeBefore: number }>;
}

/** Fehlgeschlagene Versuche je `${symbol}|${day}` (übersteht Neustarts, siehe finalisestate.ts). */
export interface FinaliseFailure {
  count: number;
  /** Zeitpunkt des letzten fehlgeschlagenen Versuchs (ms) */
  lastAt: number;
  error: string;
}

/** Höchster Abstand zwischen zwei Versuchen nach Fehlern. */
export const FINALISE_BACKOFF_MAX_MS = 6 * 3600_000;

/** Abstand nach `count` Fehlern in Folge: everyMs · 2^(count−1), höchstens 6 h. */
export function failureBackoffMs(count: number, everyMs: number): number {
  if (count <= 0) return 0;
  return Math.min(everyMs * 2 ** Math.min(count - 1, 20), FINALISE_BACKOFF_MAX_MS);
}

export interface FinaliseLoopOptions {
  now: number;
  symbols: Iterable<[string, LoopSymbol]>;
  /** letzter Versuch je `${symbol}|${day}` (wird fortgeschrieben) */
  attempts: Map<string, number>;
  /** Fehler in Folge je `${symbol}|${day}` (wird fortgeschrieben; Erfolg löscht den Eintrag) */
  failures?: Map<string, FinaliseFailure>;
  /**
   * Seit wann (ms) die Importer-Sperre für `${symbol}|${day}` belegt ist (lock_busy in Folge; jedes
   * andere Ergebnis löscht den Eintrag). Dauert das an, meldet Health es (finaliseLockBusy).
   */
  lockBusySince?: Map<string, number>;
  everyMs?: number;
  finalise: (spec: SymbolSpec, day: number) => Promise<FinaliseResult>;
  /** Tag ist final: Zustand nachladen (markFinal), Rohdaten aufräumen … */
  afterFinal: (name: string, spec: SymbolSpec, day: number) => Promise<void>;
  onPostCommitError: (name: string, day: number, e: PostCommitError) => void;
  /** Unmittelbar vor bzw. nach einem Versuch (z. B. Marke „Versuch läuft" persistieren). */
  onAttemptStart?: (key: string) => void;
  onAttemptEnd?: (key: string) => void;
  /**
   * true, sobald der Recorder beendet wird (SIGTERM, Release): kein neuer Versuch, ein dadurch
   * abgebrochener Versuch zählt nicht als Fehlschlag (Review N1).
   */
  aborted?: () => boolean;
  log: (msg: string, fields: Record<string, unknown>) => void;
}

export async function finaliseDue(o: FinaliseLoopOptions): Promise<void> {
  const today = dayIndex(o.now);
  const everyMs = o.everyMs ?? 15 * 60_000;
  for (const [name, s] of o.symbols) {
    const from = s.final ? s.final.day + 1 : today - 1;
    for (let d = from; d < today; d++) {
      if (o.aborted?.()) return;
      const key = `${name}|${d}`;
      const fail = o.failures?.get(key);
      const at = Math.max(
        nextAttempt(d, o.now, o.attempts.get(key) ?? null, everyMs),
        fail ? fail.lastAt + failureBackoffMs(fail.count, everyMs) : 0,
      );
      if (o.now < at) break;
      // erst nach dem letzten geschriebenen Tagesende (+ Marge) des Recorders
      const di = s.days.get(d);
      if (di && !di.frozen && di.completeBefore < 1440) break;
      o.attempts.set(key, o.now);
      o.onAttemptStart?.(key);
      try {
        const r = await o.finalise(s.spec, d);
        if (r === 'lock_busy') {
          if (!o.lockBusySince?.has(key)) o.lockBusySince?.set(key, o.now);
        } else o.lockBusySince?.delete(key);
        if (r === 'not_available' || r === 'lock_busy') {
          o.log('finalise later', { symbol: name, day: formatDay(d), reason: r });
          break;
        }
        o.failures?.delete(key);
        if (r !== 'done' && r.postCommitError) o.onPostCommitError(name, d, r.postCommitError);
        await o.afterFinal(name, s.spec, d);
        o.log('finalised', { symbol: name, day: formatDay(d) });
      } catch (e) {
        o.lockBusySince?.delete(key);
        if (o.aborted?.()) {
          o.log('finalise aborted (shutdown), not counted', { symbol: name, day: formatDay(d) });
          return;
        }
        const f: FinaliseFailure = {
          count: (fail?.count ?? 0) + 1,
          lastAt: o.now,
          error: e instanceof Error ? e.message : String(e),
        };
        o.failures?.set(key, f);
        o.log('finalise failed', {
          symbol: name,
          day: formatDay(d),
          error: String(e),
          failures: f.count,
          retryInMin: Math.round(failureBackoffMs(f.count, everyMs) / 60_000),
        });
        break;
      } finally {
        o.onAttemptEnd?.(key);
      }
    }
  }
}
