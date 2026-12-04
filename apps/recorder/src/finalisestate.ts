// Zustand der Finalisierung über Neustarts (Vorfall 2026-12-04): Fehler in Folge je Tag und eine
// Marke „Versuch läuft". Endet der Prozess während eines Versuchs (z. B. OOM-Kill des Containers),
// zählt der nächste Start diesen Versuch als Fehlschlag – statt den Tag 60 s nach jedem Neustart
// erneut zu versuchen. Kleine JSON-Datei im Spool-Verzeichnis (beschreibbar, von pruneSpool nicht
// berührt), atomar ersetzt; ein Schreibfehler wird nur gemeldet (dann wirkt der Abstand nur im
// Speicher).
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FinaliseFailure } from './finaliseloop.ts';

export const FINALISE_STATE_FILE = '.finalise-state.json';

interface Persisted {
  v: 1;
  failures: Record<string, FinaliseFailure>;
  inflight: { key: string; at: number } | null;
}

export const CRASH_ERROR = 'Prozess endete während der Finalisierung (z. B. Speichergrenze)';

export class FinaliseState {
  readonly failures = new Map<string, FinaliseFailure>();
  /** Beim Laden erkannter, durch ein Prozessende abgebrochener Versuch (Schlüssel). */
  readonly recovered: string | null = null;
  private inflight: { key: string; at: number } | null = null;
  private readonly path: string;
  private readonly log: (msg: string, fields: Record<string, unknown>) => void;

  constructor(dir: string, log: (msg: string, fields: Record<string, unknown>) => void) {
    this.path = join(dir, FINALISE_STATE_FILE);
    this.log = log;
    let p: Persisted | null = null;
    try {
      p = JSON.parse(readFileSync(this.path, 'utf8')) as Persisted;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
        log('finalise state unreadable, starting empty', { error: String(e) });
    }
    if (p && p.v === 1) {
      for (const [k, f] of Object.entries(p.failures ?? {})) {
        // Review N3: nur vollständige Einträge; error notfalls ersetzen
        if (Number.isFinite(f?.count) && f.count > 0 && Number.isFinite(f?.lastAt))
          this.failures.set(k, {
            count: f.count,
            lastAt: f.lastAt,
            error: typeof f.error === 'string' ? f.error : 'unbekannt',
          });
      }
      if (p.inflight && typeof p.inflight.key === 'string' && Number.isFinite(p.inflight.at)) {
        const prev = this.failures.get(p.inflight.key);
        this.failures.set(p.inflight.key, {
          count: (prev?.count ?? 0) + 1,
          lastAt: p.inflight.at,
          error: CRASH_ERROR,
        });
        this.recovered = p.inflight.key;
        this.save();
      }
    }
  }

  start(key: string, now: number): void {
    this.inflight = { key, at: now };
    this.save();
  }

  end(): void {
    this.inflight = null;
    this.save();
  }

  /** Einträge für Tage ≤ finalem Tag des Symbols entfernen. */
  forgetUpTo(symbol: string, day: number): void {
    let changed = false;
    for (const k of [...this.failures.keys()]) {
      const [s, d] = k.split('|');
      if (s === symbol && Number(d) <= day) {
        this.failures.delete(k);
        changed = true;
      }
    }
    if (changed) this.save();
  }

  save(): void {
    const p: Persisted = {
      v: 1,
      failures: Object.fromEntries(this.failures),
      inflight: this.inflight,
    };
    try {
      writeFileSync(`${this.path}.tmp`, JSON.stringify(p));
      renameSync(`${this.path}.tmp`, this.path);
    } catch (e) {
      this.log('finalise state write failed', { error: String(e) });
    }
  }
}
