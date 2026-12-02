// Laufende Fortschreibung von funding_rate per REST /fapi/v1/fundingRate (Setup-Labor LAB-1).
//
// Takt: jede volle Stunde + offset (Standard 120 s) ein Durchgang. Je Symbol werden alle Sätze nach
// dem jüngsten gespeicherten geholt (REST reicht beliebig weit zurück; ohne Bestand ab dataFrom des
// Symbols). Ist eine fällige Abrechnung (jüngster + Intervall ≤ jetzt − offset) noch nicht geliefert,
// bis zu `retries` Wiederholungen im Abstand `retryMs`; sonst holt sie der nächste Durchgang.
// Geschrieben wird nur eingefügt (ON CONFLICT DO NOTHING): Archivzeilen (importer funding) bleiben.
// Lücken zwischen gelieferten Sätzen werden gezählt und gemeldet; das Archiv schließt sie.
import {
  FUNDING_INTERVALS_H,
  fundingGaps,
  HOUR_MS,
  normalizeRest,
  parseDay,
  type FundingRow,
  type SymbolSpec,
} from '@orderflow/core';
import type { FundingRest } from './rest.ts';
import type { FundingSink } from './store.ts';

export interface FundingPollerOptions {
  symbols: SymbolSpec[];
  rest: Pick<FundingRest, 'range'>;
  sink: FundingSink;
  /** Abstand des Durchgangs zur vollen Stunde (ms) */
  offsetMs: number;
  retries: number;
  retryMs: number;
  /** Health: höchstes Alter des jüngsten Satzes (ms), sonst ungesund */
  maxAgeMs: number;
  log?: (msg: string, f?: Record<string, unknown>) => void;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface FundingSymState {
  last: number | null;
  intervalH: number | null;
  inserted: number;
  fetched: number;
  /** schon vorhandene Zeilen mit anderem Satz (nicht überschrieben) */
  differing: number;
  /** fehlende Abrechnungen zwischen gelieferten Sätzen */
  gapSettlements: number;
  gaps: { after: string; before: string }[];
  late: number;
  missed: number;
  lastCycleAt: number | null;
  lastError: string | null;
  errors: number;
}

const iso = (t: number) => new Date(t).toISOString();
const allowed = (h: number) => (FUNDING_INTERVALS_H as readonly number[]).includes(h);

/**
 * REST-Zeilen nach dem gespeicherten Stand `last` vervollständigen: Intervall aus dem Abstand (der
 * erste Punkt zum gespeicherten); unpassende Abstände (Lücke) übernehmen das vorige Intervall.
 */
export function completeRows(
  rows: readonly FundingRow[],
  last: { ts: number; intervalH: number } | null,
): FundingRow[] {
  const fresh = rows.filter((r) => !last || r.ts > last.ts);
  if (!fresh.length) return [];
  let first: number | undefined;
  if (last) {
    const g = (fresh[0]!.ts - last.ts) / HOUR_MS;
    first = allowed(g) ? g : last.intervalH;
  }
  const n = normalizeRest(fresh, first);
  let prev = last?.intervalH ?? 8;
  return n.map((r) => {
    const h = r.intervalH ?? prev;
    prev = h;
    return { ...r, intervalH: h };
  });
}

export class FundingPoller {
  readonly state = new Map<string, FundingSymState>();
  cycles = 0;
  private readonly o: FundingPollerOptions;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly ac = new AbortController();
  private running: Promise<void> | null = null;

  constructor(o: FundingPollerOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
    this.sleep =
      o.sleep ??
      ((ms, signal) =>
        new Promise((r) => {
          const t = setTimeout(r, ms);
          signal?.addEventListener('abort', () => (clearTimeout(t), r()), { once: true });
        }));
    for (const s of o.symbols)
      this.state.set(s.name, {
        last: null,
        intervalH: null,
        inserted: 0,
        fetched: 0,
        differing: 0,
        gapSettlements: 0,
        gaps: [],
        late: 0,
        missed: 0,
        lastCycleAt: null,
        lastError: null,
        errors: 0,
      });
  }

  private log(msg: string, f: Record<string, unknown> = {}): void {
    this.o.log?.(msg, f);
  }

  /** Fällige Abrechnung, die nach dem Stand `last` jetzt geliefert sein sollte (oder null). */
  due(st: FundingSymState): number | null {
    if (st.last === null || st.intervalH === null) return null;
    const next = st.last + st.intervalH * HOUR_MS;
    return next <= this.now() - this.o.offsetMs ? next : null;
  }

  /** Holt für ein Symbol alle Sätze nach dem gespeicherten Stand. Liefert true, wenn nichts mehr fällig ist. */
  async syncSymbol(spec: SymbolSpec): Promise<boolean> {
    const st = this.state.get(spec.name)!;
    const last = await this.o.sink.last(spec.symId);
    const now = this.now();
    // +30 min: sicher nach calc_time des gespeicherten Satzes (≤ 1 min neben der vollen Stunde)
    const start = last ? last.ts + HOUR_MS / 2 : parseDay(spec.dataFrom) * 86_400_000 - HOUR_MS / 2;
    const rows = completeRows(await this.o.rest.range(spec, start, now, this.ac.signal), last);
    st.fetched += rows.length;
    if (rows.length) {
      // Lücken: zwischen gespeichertem Stand und neuen Sätzen sowie innerhalb der Antwort (für den
      // gespeicherten Stand zählt nur der Zeitpunkt)
      const withLast: FundingRow[] = last
        ? [
            {
              ts: last.ts,
              calcTime: last.ts,
              rate: '0',
              intervalH: last.intervalH,
              markPrice: null,
            },
            ...rows,
          ]
        : rows;
      for (const g of fundingGaps(withLast)) {
        st.gapSettlements += Math.max(g.missing, 1);
        st.gaps.push({ after: iso(g.after), before: iso(g.before) });
        if (st.gaps.length > 20) st.gaps.shift();
        this.log('funding gap (REST did not deliver; archive import fills it)', {
          symbol: spec.name,
          after: iso(g.after),
          before: iso(g.before),
          missing: g.missing,
        });
      }
      const r = await this.o.sink.insert(spec.symId, rows);
      st.inserted += r.inserted;
      st.differing += r.differing;
      if (r.differing)
        this.log('funding rate differs from stored row (kept stored)', {
          symbol: spec.name,
          rows: r.differing,
        });
      const tail = rows[rows.length - 1]!;
      st.last = tail.ts;
      st.intervalH = tail.intervalH;
    } else if (last) {
      st.last = last.ts;
      st.intervalH = last.intervalH;
    }
    st.lastCycleAt = this.now();
    return this.due(st) === null;
  }

  /** Ein Durchgang mit Wiederholungen, solange eine fällige Abrechnung fehlt. */
  async cycle(retries = this.o.retries): Promise<void> {
    this.cycles++;
    const todo = new Set(this.o.symbols.map((s) => s.name));
    for (let attempt = 0; attempt <= retries && todo.size && !this.ac.signal.aborted; attempt++) {
      if (attempt > 0) await this.sleep(this.o.retryMs, this.ac.signal);
      for (const spec of this.o.symbols) {
        if (!todo.has(spec.name) || this.ac.signal.aborted) continue;
        const st = this.state.get(spec.name)!;
        try {
          if (await this.syncSymbol(spec)) {
            todo.delete(spec.name);
            if (attempt > 0) {
              st.late++;
              this.log('late funding rate', { symbol: spec.name, attempt });
            }
          }
        } catch (e) {
          st.errors++;
          st.lastError = e instanceof Error ? e.message : String(e);
          this.log('sync error', { symbol: spec.name, error: st.lastError, attempt });
        }
      }
    }
    if (retries === 0 || this.ac.signal.aborted) return;
    for (const n of todo) {
      const st = this.state.get(n)!;
      st.missed++;
      const d = this.due(st);
      this.log('funding rate not yet available', {
        symbol: n,
        due: d === null ? null : iso(d),
        last: st.last === null ? null : iso(st.last),
      });
    }
  }

  /** Dauerschleife: sofortiges Nachholen, dann je volle Stunde + offset. */
  start(): Promise<void> {
    this.running = (async () => {
      await this.cycle(0);
      while (!this.ac.signal.aborted) {
        const now = this.now();
        let next = now - (now % HOUR_MS) + this.o.offsetMs;
        if (next <= now) next += HOUR_MS;
        await this.sleep(next - now, this.ac.signal);
        if (this.ac.signal.aborted) break;
        await this.cycle();
      }
    })();
    return this.running;
  }

  async stop(): Promise<void> {
    this.ac.abort();
    await this.running?.catch(() => {});
  }

  health(): { healthy: boolean; reasons: string[]; symbols: Record<string, unknown> } {
    const now = this.now();
    const reasons: string[] = [];
    const symbols: Record<string, unknown> = {};
    for (const [name, st] of this.state) {
      const age = st.last === null ? null : now - st.last;
      if (age === null || age > this.o.maxAgeMs)
        reasons.push(
          `${name}: jüngster Satz ${age === null ? 'fehlt' : `${Math.round(age / 1000)} s alt`}`,
        );
      symbols[name] = {
        last: st.last === null ? null : iso(st.last),
        lastAgeS: age === null ? null : Math.round(age / 1000),
        intervalH: st.intervalH,
        inserted: st.inserted,
        fetched: st.fetched,
        differing: st.differing,
        gapSettlements: st.gapSettlements,
        gaps: st.gaps.slice(-5),
        late: st.late,
        missed: st.missed,
        errors: st.errors,
        lastError: st.lastError,
      };
    }
    return { healthy: reasons.length === 0, reasons, symbols };
  }
}
