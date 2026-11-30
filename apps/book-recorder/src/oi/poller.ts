// Laufende Fortschreibung von oi_5m per REST openInterestHist (Etappe B2a, KONZEPT §13.12).
//
// Takt: je 5-Minuten-Grenze B ein Durchgang um B + offset (Standard 60 s, gemessen §13.12). Je Symbol
// werden alle Slots nach dem jüngsten gespeicherten Punkt bis B geholt – in Seiten zu ≤ 500 Punkten
// mit startTime UND endTime. Fehlt der Punkt B noch (Binance liefert verspätet), bis zu `retries`
// Wiederholungen im Abstand `retryMs`; danach holt ihn der nächste Durchgang (er beginnt wieder nach
// dem jüngsten gespeicherten Punkt). Innere Löcher (Slots, nach denen schon Punkte kamen) liefert
// Binance laut Doku nie nach: sie werden gezählt, gemeldet und begrenzt erneut nachgefragt (je Loch
// 3 Versuche in den Folgedurchgängen, höchstens 6 h); den Rest ersetzt das Archiv (oi-import). Ein Bereich
// ohne spätere Punkte gilt nicht als Loch, sondern wird beim nächsten Versuch erneut geholt.
// Liegt der Rückstand weiter zurück als REST reicht (≈ 30 Tage), wird der ältere Teil als
// „Archivimport nötig" gemeldet und ab dem REST-Horizont nachgeholt.
// Geschrieben wird nur eingefügt (ON CONFLICT DO NOTHING): vorhandene Archiv- oder REST-Zeilen bleiben.
import type { SymbolSpec } from '@orderflow/core';
import {
  OI_PAGE_LIMIT,
  OI_PERIOD_MS,
  OI_REST_HORIZON_MS,
  type OiPoint,
  type OiRest,
} from './rest.ts';
import type { OiSink } from './store.ts';

export interface PollerOptions {
  symbols: SymbolSpec[];
  rest: Pick<OiRest, 'hist'>;
  sink: OiSink;
  /** Abstand des Durchgangs zur 5-Minuten-Grenze (ms) */
  offsetMs: number;
  /** Wiederholungen, solange der Punkt der Grenze fehlt */
  retries: number;
  retryMs: number;
  /** Health: höchstes Alter des jüngsten Punkts (ms), sonst ungesund */
  maxAgeMs: number;
  log?: (msg: string, f?: Record<string, unknown>) => void;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface SymState {
  last: number | null;
  inserted: number;
  fetched: number;
  pages: number;
  /** innere Löcher (Slots), die REST nicht geliefert hat */
  holeSlots: number;
  holes: { from: string; to: string }[];
  /**
   * offene Löcher, die begrenzt erneut nachgefragt werden: je Durchgang höchstens HOLE_PER_CYCLE je
   * Symbol, je Loch höchstens HOLE_TRIES Versuche und nur bis HOLE_MAX_AGE_MS nach der Entdeckung
   */
  open: { from: number; to: number; tries: number; since: number }[];
  holeRefilled: number;
  holeGivenUp: number;
  /** Punkte der Grenze, die erst bei einer Wiederholung kamen / im Durchgang ganz fehlten */
  late: number;
  missed: number;
  /** älterer Rückstand jenseits des REST-Horizonts → Archivimport nötig */
  archiveNeeded: { from: string; to: string } | null;
  lastCycleAt: number | null;
  lastError: string | null;
  errors: number;
}

const iso = (t: number) => new Date(t).toISOString();

/** offene Löcher je Symbol (älteste fallen heraus, gemeldet) */
export const HOLE_MAX_OPEN = 20;
/** Nachfragen je Loch (eine je regulärem Durchgang) */
export const HOLE_TRIES = 3;
/** Löcher je Symbol und Durchgang */
export const HOLE_PER_CYCLE = 2;
/** nach so langer Zeit seit der Entdeckung kein Nachfragen mehr (das Archiv ersetzt den Rest) */
export const HOLE_MAX_AGE_MS = 6 * 3_600_000;
const floorSlot = (t: number) => t - (t % OI_PERIOD_MS);
const ceilSlot = (t: number) => (t % OI_PERIOD_MS === 0 ? t : floorSlot(t) + OI_PERIOD_MS);

export class OiPoller {
  readonly state = new Map<string, SymState>();
  cycles = 0;
  private readonly o: PollerOptions;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly ac = new AbortController();
  private running: Promise<void> | null = null;
  fatal: string | null = null;

  constructor(o: PollerOptions) {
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
        inserted: 0,
        fetched: 0,
        pages: 0,
        holeSlots: 0,
        open: [],
        holeRefilled: 0,
        holeGivenUp: 0,
        holes: [],
        late: 0,
        missed: 0,
        archiveNeeded: null,
        lastCycleAt: null,
        lastError: null,
        errors: 0,
      });
  }

  private log(msg: string, f: Record<string, unknown> = {}): void {
    this.o.log?.(msg, f);
  }

  /** Stand aus der DB laden (jüngster Punkt je Symbol). */
  async init(): Promise<void> {
    for (const s of this.o.symbols)
      this.state.get(s.name)!.last = await this.o.sink.lastTs(s.symId);
  }

  /**
   * Holt für ein Symbol alle Slots nach dem jüngsten Punkt bis `target` (einschließlich). Liefert
   * true, wenn danach ein Punkt bei `target` (oder später) vorhanden ist.
   */
  async syncSymbol(spec: SymbolSpec, target: number): Promise<boolean> {
    const st = this.state.get(spec.name)!;
    const now = this.now();
    const horizon = ceilSlot(now - OI_REST_HORIZON_MS);
    let start = st.last === null ? horizon : st.last + OI_PERIOD_MS;
    if (start < horizon) {
      const gap = { from: iso(start), to: iso(horizon - OI_PERIOD_MS) };
      if (!st.archiveNeeded || st.archiveNeeded.from !== gap.from) {
        st.archiveNeeded = gap;
        this.log('rest horizon exceeded: archive import needed', { symbol: spec.name, ...gap });
      }
      start = horizon;
    } else if (st.last === null && !st.archiveNeeded) {
      st.archiveNeeded = { from: spec.dataFrom, to: iso(horizon - OI_PERIOD_MS) };
      this.log('no oi data yet: archive import needed for older part', {
        symbol: spec.name,
        ...st.archiveNeeded,
      });
    }
    // cover: erster Slot, über den noch nichts entschieden ist. Löcher gelten erst als bestätigt, wenn
    // ein SPÄTERER Punkt geliefert wurde – eine (auch ganz) leere Seite ohne spätere Daten wird nicht
    // übersprungen, sondern im nächsten Versuch erneut geholt (vorübergehend leere Antwort).
    let cover = start;
    while (start <= target) {
      const end = Math.min(target, start + (OI_PAGE_LIMIT - 1) * OI_PERIOD_MS);
      const raw = await this.o.rest.hist(spec, start, end, this.ac.signal);
      st.pages++;
      const seen = new Set<number>();
      const pts: OiPoint[] = [];
      for (const p of raw)
        if (!seen.has(p.ts)) {
          seen.add(p.ts);
          pts.push(p);
        }
      st.fetched += pts.length;
      if (pts.length) {
        const n = await this.o.sink.insert(spec.symId, pts);
        st.inserted += n;
        const maxTs = pts[pts.length - 1]!.ts;
        let hs: number | null = null;
        for (let t = cover; t <= maxTs; t += OI_PERIOD_MS) {
          const missing = !seen.has(t);
          if (missing && hs === null) hs = t;
          if (!missing && hs !== null) {
            this.hole(spec, st, hs, t - OI_PERIOD_MS);
            hs = null;
          }
        }
        cover = maxTs + OI_PERIOD_MS;
        st.last = Math.max(st.last ?? 0, maxTs);
      }
      if (end >= target) break;
      start = end + OI_PERIOD_MS;
    }
    return st.last !== null && st.last >= target;
  }

  private hole(spec: SymbolSpec, st: SymState, from: number, to: number): void {
    const n = (to - from) / OI_PERIOD_MS + 1;
    st.holeSlots += n;
    st.holes.push({ from: iso(from), to: iso(to) });
    if (st.holes.length > 20) st.holes.shift();
    st.open.push({ from, to, tries: 0, since: this.now() });
    if (st.open.length > HOLE_MAX_OPEN) {
      const x = st.open.shift()!;
      st.holeGivenUp++;
      this.log('rest hole dropped (too many open)', {
        symbol: spec.name,
        from: iso(x.from),
        to: iso(x.to),
      });
    }
    this.log('rest hole (not delivered, archive will fill)', {
      symbol: spec.name,
      from: iso(from),
      to: iso(to),
      slots: n,
    });
  }

  /**
   * Bestätigte Löcher begrenzt erneut nachfragen (Binance liefert sie laut Doku nie nach; falls doch,
   * wird es so erkannt). Je Symbol höchstens HOLE_PER_CYCLE Anfragen je Durchgang.
   */
  async refillHoles(spec: SymbolSpec): Promise<void> {
    const st = this.state.get(spec.name)!;
    const now = this.now();
    const horizon = ceilSlot(now - OI_REST_HORIZON_MS);
    const keep: SymState['open'] = [];
    let asked = 0;
    const list = st.open;
    let i = 0;
    let current: SymState['open'][number] | null = null;
    try {
      for (; i < list.length; i++) {
        const h = list[i]!;
        current = null;
        if (h.tries >= HOLE_TRIES || now - h.since > HOLE_MAX_AGE_MS || h.from < horizon) {
          st.holeGivenUp++;
          this.log('rest hole given up (archive import fills it)', {
            symbol: spec.name,
            from: iso(h.from),
            to: iso(h.to),
            tries: h.tries,
          });
          continue;
        }
        if (asked >= HOLE_PER_CYCLE || this.ac.signal.aborted) {
          keep.push(h);
          continue;
        }
        asked++;
        h.tries++;
        current = h; // bis der Versuch ausgewertet ist: bei einem Fehler bleibt das Loch offen
        const pts = await this.o.rest.hist(spec, h.from, h.to, this.ac.signal);
        st.pages++;
        if (pts.length) {
          st.inserted += await this.o.sink.insert(spec.symId, pts);
          st.fetched += pts.length;
          st.holeRefilled += pts.length;
          this.log('rest hole refilled', {
            symbol: spec.name,
            from: iso(h.from),
            to: iso(h.to),
            points: pts.length,
          });
        }
        const got = new Set(pts.map((p) => p.ts));
        let hs: number | null = null;
        for (let t = h.from; t <= h.to + OI_PERIOD_MS; t += OI_PERIOD_MS) {
          const miss = t <= h.to && !got.has(t);
          if (miss && hs === null) hs = t;
          if (!miss && hs !== null) {
            keep.push({ from: hs, to: t - OI_PERIOD_MS, tries: h.tries, since: h.since });
            hs = null;
          }
        }
        current = null;
      }
    } finally {
      // auch bei einem Fehler (REST, DB) mitten im Durchlauf: aufgegebene Löcher sind entfernt,
      // gefüllte Teile ebenso; das gerade bearbeitete und alle noch nicht bearbeiteten bleiben offen
      st.open = [...keep, ...(current ? [current] : []), ...list.slice(current ? i + 1 : i)];
    }
  }

  /** Ein Durchgang für die Grenze `target` mit Wiederholungen, solange ihr Punkt fehlt. */
  async cycle(target: number, retries = this.o.retries): Promise<void> {
    this.cycles++;
    const todo = new Set(this.o.symbols.map((s) => s.name));
    for (let attempt = 0; attempt <= retries && todo.size && !this.ac.signal.aborted; attempt++) {
      if (attempt > 0) await this.sleep(this.o.retryMs, this.ac.signal);
      for (const spec of this.o.symbols) {
        if (!todo.has(spec.name) || this.ac.signal.aborted) continue;
        const st = this.state.get(spec.name)!;
        try {
          if (await this.syncSymbol(spec, target)) {
            todo.delete(spec.name);
            if (attempt > 0) {
              st.late++;
              this.log('late point', {
                symbol: spec.name,
                ts: iso(target),
                attempt,
                afterS: Math.round((this.now() - target) / 1000),
              });
            }
          }
          st.lastCycleAt = this.now();
        } catch (e) {
          st.errors++;
          st.lastError = e instanceof Error ? e.message : String(e);
          this.log('sync error', { symbol: spec.name, error: st.lastError, attempt });
          if (e instanceof Error && e.name === 'LockLostError') {
            this.fatal = e.message;
            this.ac.abort();
          }
        }
      }
    }
    // Nachholen beim Start (ohne Wiederholungen) zählt nicht: der Punkt der laufenden Grenze ist
    // meist noch nicht veröffentlicht, der reguläre Durchgang holt ihn
    if (retries === 0 || this.ac.signal.aborted) return; // Stopp mitten im Warten ist kein Fehlen
    for (const spec of this.o.symbols) {
      if (this.ac.signal.aborted) break;
      try {
        await this.refillHoles(spec);
      } catch (e) {
        const st = this.state.get(spec.name)!;
        st.errors++;
        st.lastError = e instanceof Error ? e.message : String(e);
        this.log('hole refill error', { symbol: spec.name, error: st.lastError });
      }
    }
    for (const n of todo) {
      const st = this.state.get(n)!;
      st.missed++;
      this.log('point not yet available', {
        symbol: n,
        ts: iso(target),
        last: st.last === null ? null : iso(st.last),
      });
    }
  }

  /** Dauerschleife: sofortiges Nachholen, dann je Grenze + offset. */
  start(): Promise<void> {
    this.running = (async () => {
      await this.cycle(floorSlot(this.now()), 0);
      while (!this.ac.signal.aborted) {
        const now = this.now();
        let next = floorSlot(now) + this.o.offsetMs;
        if (next <= now) next += OI_PERIOD_MS;
        await this.sleep(next - now, this.ac.signal);
        if (this.ac.signal.aborted) break;
        await this.cycle(floorSlot(this.now()));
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
    if (this.fatal) reasons.push(`fatal: ${this.fatal}`);
    const symbols: Record<string, unknown> = {};
    for (const [name, st] of this.state) {
      const age = st.last === null ? null : now - st.last;
      if (age === null || age > this.o.maxAgeMs)
        reasons.push(
          `${name}: jüngster Punkt ${age === null ? 'fehlt' : `${Math.round(age / 1000)} s alt`}`,
        );
      symbols[name] = {
        last: st.last === null ? null : iso(st.last),
        lastAgeS: age === null ? null : Math.round(age / 1000),
        inserted: st.inserted,
        fetched: st.fetched,
        pages: st.pages,
        late: st.late,
        missed: st.missed,
        holeSlots: st.holeSlots,
        holes: st.holes.slice(-5),
        openHoles: st.open.map((h) => ({ from: iso(h.from), to: iso(h.to), tries: h.tries })),
        holeRefilled: st.holeRefilled,
        holeGivenUp: st.holeGivenUp,
        archiveNeeded: st.archiveNeeded,
        errors: st.errors,
        lastError: st.lastError,
      };
    }
    return { healthy: reasons.length === 0, reasons, symbols };
  }
}
