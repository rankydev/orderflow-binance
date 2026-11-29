// /symbols app-weit (Etappe 6): ein Laden beim Start (gleichzeitige Anfragen beider Panels teilen sich
// eine Abfrage, ein frisches Ergebnis wird kurz wiederverwendet) und EINE periodische Auffrischung für
// alle Panels (statt je Controller). Das gezielte Neuladen nach einer Kachel-Abweichung (refetch) geht
// am Zwischenspeicher vorbei und wird nicht an die anderen Panels verteilt (deren Verhalten bleibt wie
// bisher: sie sehen die neue Konfiguration bei der nächsten Auffrischung oder eigenen Abweichung).
// Rein (Quelle und Timer injizierbar), getestet in test/symbols-hub.test.ts.
import { SymbolsHttpError, timeoutSignal } from './api.ts';
import { isTransient } from './request-queue.ts';
import type { SymbolsResponse } from './types.ts';

export interface SymbolsSource {
  symbols(signal?: AbortSignal): Promise<SymbolsResponse>;
}

/** Abstand der Auffrischungen (wie bisher je Controller). */
export const SYMBOLS_REFRESH_MS = 5 * 60_000;
/** So lange (ms) gilt ein geladenes Ergebnis beim Start eines weiteren Panels noch als frisch. */
export const SYMBOLS_FRESH_MS = 30_000;

export interface SymbolsHubOptions {
  refreshMs?: number;
  freshMs?: number;
  /** Zeitgrenze der periodischen Abfrage (ms) */
  refreshTimeoutMs?: number;
  now?: () => number;
  setTimer?: (f: () => void, ms: number) => unknown;
  clearTimer?: (id: unknown) => void;
  signal?: (ms: number) => AbortSignal;
}

interface Sub {
  onResult: (r: SymbolsResponse) => void;
  onError?: ((e: unknown) => void) | undefined;
}

export class SymbolsHub {
  private readonly src: SymbolsSource;
  private readonly o: Required<SymbolsHubOptions>;
  private last: { at: number; r: SymbolsResponse } | null = null;
  private loading: Promise<SymbolsResponse> | null = null;
  private forced: Promise<SymbolsResponse> | null = null;
  private readonly subs = new Set<Sub>();
  private timer: unknown = null;
  readonly stats = { fetches: 0, shared: 0, refreshes: 0 };

  constructor(src: SymbolsSource, o: SymbolsHubOptions = {}) {
    this.src = src;
    this.o = {
      refreshMs: o.refreshMs ?? SYMBOLS_REFRESH_MS,
      freshMs: o.freshMs ?? SYMBOLS_FRESH_MS,
      refreshTimeoutMs: o.refreshTimeoutMs ?? 10_000,
      now: o.now ?? (() => Date.now()),
      setTimer: o.setTimer ?? ((f, ms) => setTimeout(f, ms)),
      clearTimer: o.clearTimer ?? ((id) => clearTimeout(id as ReturnType<typeof setTimeout>)),
      signal: o.signal ?? timeoutSignal,
    };
  }

  /** Start eines Panels: frisches Ergebnis, laufende Abfrage oder neue Abfrage. */
  load(timeoutMs: number): Promise<SymbolsResponse> {
    const l = this.last;
    if (l && this.o.now() - l.at < this.o.freshMs) {
      this.stats.shared++;
      return Promise.resolve(l.r);
    }
    if (this.loading) {
      this.stats.shared++;
      return this.loading;
    }
    this.loading = this.fetch(timeoutMs).finally(() => (this.loading = null));
    return this.loading;
  }

  /** Neu laden am Zwischenspeicher vorbei (Kachel-Abweichung); gleichzeitige teilen sich eine Abfrage. */
  refetch(timeoutMs: number): Promise<SymbolsResponse> {
    if (this.forced) {
      this.stats.shared++;
      return this.forced;
    }
    this.forced = this.fetch(timeoutMs).finally(() => (this.forced = null));
    return this.forced;
  }

  /** Periodische Auffrischung abonnieren (läuft, solange es Abonnenten gibt). */
  subscribe(onResult: (r: SymbolsResponse) => void, onError?: (e: unknown) => void): () => void {
    const s: Sub = { onResult, onError };
    this.subs.add(s);
    if (this.timer === null) this.arm(this.o.refreshMs);
    return () => {
      this.subs.delete(s);
      if (this.subs.size === 0 && this.timer !== null) {
        this.o.clearTimer(this.timer);
        this.timer = null;
      }
    };
  }

  get subscribers(): number {
    return this.subs.size;
  }

  private fetch(timeoutMs: number): Promise<SymbolsResponse> {
    this.stats.fetches++;
    return this.src.symbols(this.o.signal(timeoutMs)).then((r) => {
      this.last = { at: this.o.now(), r };
      return r;
    });
  }

  private arm(ms: number): void {
    this.timer = this.o.setTimer(() => {
      this.timer = null;
      if (this.subs.size === 0) return;
      this.stats.refreshes++;
      let next = this.o.refreshMs;
      this.fetch(this.o.refreshTimeoutMs)
        .then((r) => {
          for (const s of [...this.subs]) s.onResult(r);
        })
        .catch((e: unknown) => {
          // 503/429 (+ Retry-After), z. B. veralteter Katalog: früher erneut, Retry-After beachtet
          if (e instanceof SymbolsHttpError && isTransient(e.status))
            next = Math.min(this.o.refreshMs, Math.max(2_000, e.retryAfterMs ?? 10_000));
          for (const s of [...this.subs]) s.onError?.(e);
        })
        .finally(() => {
          if (this.subs.size > 0 && this.timer === null) this.arm(next);
        });
    }, ms);
  }
}
