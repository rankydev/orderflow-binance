// Orderbuch-Recorder: zwei eigene WebSocket-Verbindungen (Diff-Tiefe unter /public, Liquidationen
// unter /market), REST nur für Schnappschüsse (Synchronisation, Selbstprüfung) mit eigenem Budget,
// je Symbol ein SymbolBook, Notbremse Platte, Schreiber mit Rückstau-Grenze.
import { statfsSync } from 'node:fs';
import type { SymbolSpec } from '@orderflow/core';
import {
  type BookRest,
  DEPTH_WEIGHT,
  type LiqEvent,
  liqKey,
  parseDepthEvent,
  parseDepthSnapshot,
  parseForceOrder,
  type RawDepth,
  type RawForceOrder,
} from './binance.ts';
import type { BookConfig } from './config.ts';
import { SymbolBook } from './symbolbook.ts';
import type { DepthEvent } from './sync.ts';
import type { BookWriter } from './writer.ts';
import { DualFeed, type Role, type SocketFactory } from './ws.ts';

export type Log = (msg: string, f?: Record<string, unknown>) => void;

export interface RecorderDeps {
  cfg: BookConfig;
  writer: BookWriter;
  rest: BookRest;
  factory: SocketFactory;
  log: Log;
  now?: () => number;
  freeBytes?: () => number;
}

interface SymState {
  spec: SymbolSpec;
  book: SymbolBook;
  /** Ereignisse der zweiten Verbindung während des Wechsels */
  pending: DepthEvent[];
  snapInFlight: boolean;
  snapAttempts: number;
  snapLastAt: number;
  checkInFlight: boolean;
  nextCheck: number;
  /** Beginn der letzten Selbstprüfung (Takt oder Rand) */
  lastCheckAt: number;
  edge: EdgeStats;
  edgePending: EdgePending | null;
  /** fällige Rand-Prüfung scheitert gerade am Budget (für budgetBlocked je Phase) */
  edgeBlocked: boolean;
  timerDeferred: boolean;
  liqCount: number;
  liqDup: number;
  liqLastAt: number;
  liqGapFrom: number | null;
  parseErrors: number;
}

/** Rand-Prüfungen je Symbol (Health `symbols.<S>.edge`). */
export interface EdgeStats {
  /** gestartete Rand-Prüfungen (REST-Abrufe) */
  checks: number;
  /** davon ausgewertet: bestanden (Bereich erweitert bzw. nicht), abweichend (→ Neusynchronisation), übersprungen */
  passed: number;
  failed: number;
  skipped: number;
  /** bestanden, aber der Abstand wuchs um weniger als edgeGainBp/2 (zählt für den Backoff) */
  ineffective: number;
  /** REST-Abruf der Rand-Prüfung fehlgeschlagen (zählt nicht für den Backoff) */
  restErrors: number;
  /** wirkungslose Rand-Prüfungen in Folge: Mindestabstand edgeMinMs · 2^(streak) bis checkMs */
  streak: number;
  /** Phasen, in denen eine fällige Rand-Prüfung am Budget scheiterte (je Phase einmal gezählt) */
  budgetBlocked: number;
  /** Takt-Prüfungen, die wegen der Budget-Reserve für Synchronisationen verschoben wurden (je Verschiebung einmal) */
  timerDeferred: number;
  /** Fehler in der Entscheidung selbst (abgefangen; dann keine Rand-Prüfung) */
  errors: number;
  lastAt: number | null;
  /** Abstand der Mitte zum Rand des bekannten Bereichs (Bp, jeden Takt); null = nicht synchron oder nie gemessen */
  marginBp: number | null;
  /** eine Seite des Buchs fehlt ganz (Bereich sicher verlassen; marginBp dann null) */
  sideMissing: boolean;
  /** Reichweite des zuletzt übernommenen REST-Schnappschusses (Bp); null = unbekannt */
  reachBp: number | null;
  /** wirksame Schwelle min(edgeBp, reachBp − edgeGainBp) (Bp) */
  thresholdBp: number | null;
}

/** Laufende Rand-Prüfung: Stand beim Auslösen, für die Auswertung (Backoff). */
interface EdgePending {
  at: number;
  /** Abstand beim Auslösen (Bp; −∞ = Seite fehlte) */
  margin: number;
}

export function newEdgeStats(): EdgeStats {
  return {
    checks: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    ineffective: 0,
    restErrors: 0,
    streak: 0,
    budgetBlocked: 0,
    timerDeferred: 0,
    errors: 0,
    lastAt: null,
    marginBp: null,
    sideMissing: false,
    reachBp: null,
    thresholdBp: null,
  };
}

/**
 * Budget-Reserven (eigenes Minutenbudget, Standard 120): Takt-Prüfungen nur, solange danach noch Platz für zwei
 * Synchronisationen bleibt; Rand-Prüfungen nur, solange danach zusätzlich noch eine Takt-Prüfung passt. Damit
 * verbrauchen Prüfungen höchstens perMinute − 40 (Rand allein höchstens perMinute − 60) je Minute.
 */
export function checkReserves(perMinute: number): { timer: number; edge: number } {
  const timer = Math.min(2 * DEPTH_WEIGHT, Math.max(0, perMinute - DEPTH_WEIGHT));
  return { timer, edge: timer + DEPTH_WEIGHT };
}

const GB = 1024 ** 3;

/** Wartezeit vor dem n-ten REST-Schnappschuss einer Neusynchronisationsfolge (0, 1, 2, 4 … 60 s). */
export function snapshotDelayMs(attempts: number): number {
  return attempts === 0 ? 0 : Math.min(60_000, 1000 * 2 ** (attempts - 1));
}

/** Wartezeit beim Start nach n Starts binnen 10 min (1: sofort, 2: 10 s, 3: 20 s … höchstens 5 min). */
export function startDelayMs(recentStarts: number): number {
  return recentStarts <= 1 ? 0 : Math.min(300_000, 10_000 * 2 ** (recentStarts - 2));
}

export function diskFree(path: string): number {
  const s = statfsSync(path);
  return s.bavail * s.bsize;
}

export class BookRecorder {
  readonly cfg: BookConfig;
  readonly writer: BookWriter;
  readonly rest: BookRest;
  readonly sym = new Map<string, SymState>();
  readonly depth: DualFeed;
  readonly liqFeed: DualFeed;
  private readonly log: Log;
  private readonly now: () => number;
  private readonly freeBytes: () => number;
  private timers: ReturnType<typeof setInterval>[] = [];
  private abortStartWait: (() => void) | null = null;
  /** teilweise komprimierte eigene Chunks (book_1m, liq_event), alle 5 min geprüft */
  partialBookChunks: string[] = [];
  private startsReset = false;
  private stopping = false;
  private readonly liqSeen = new Map<string, number>();
  brake = { diff: false, minute: false, liq: false };
  freeBytesLast = 0;
  readonly startedAt: number;
  /**
   * Beobachter neuer Liquidationen (Live-Tap, Etappe B): nach der Duplikatprüfung, vor dem Schreiben.
   * Ein Fehler darin wird abgefangen und ändert nichts an der Aufzeichnung.
   */
  onLiqEvent: ((sym: string, ev: LiqEvent) => void) | null = null;
  liqObserverErrors = 0;

  constructor(d: RecorderDeps) {
    this.cfg = d.cfg;
    this.writer = d.writer;
    this.rest = d.rest;
    this.log = d.log;
    this.now = d.now ?? Date.now;
    this.freeBytes = d.freeBytes ?? (() => diskFree(this.cfg.diskPath));
    this.startedAt = this.now();
    for (const spec of d.cfg.symbols) {
      const book = new SymbolBook(
        {
          spec,
          windowBp: d.cfg.windowBp,
          stepBp: d.cfg.stepBp,
          keepBp: d.cfg.keepBp,
          rowPx: d.cfg.rowTicks[spec.name]! * spec.tickRefUnits,
          blockMs: d.cfg.blockMs,
          snapshotMs: d.cfg.snapshotMs,
          diffEnabled: d.cfg.diffEnabled,
        },
        d.writer,
        (reason) => this.requestSnapshot(spec.name, reason),
        this.now,
      );
      book.log = this.log;
      this.sym.set(spec.name, {
        spec,
        book,
        pending: [],
        snapInFlight: false,
        snapAttempts: 0,
        snapLastAt: 0,
        checkInFlight: false,
        nextCheck: 0,
        lastCheckAt: 0,
        edge: newEdgeStats(),
        edgePending: null,
        edgeBlocked: false,
        timerDeferred: false,
        liqCount: 0,
        liqDup: 0,
        liqLastAt: 0,
        liqGapFrom: null,
        parseErrors: 0,
      });
    }
    const streams = d.cfg.symbols.map((s) => `${s.name.toLowerCase()}@depth@100ms`).join('/');
    this.depth = new DualFeed({
      url: `${d.cfg.wsPublic}/stream?streams=${streams}`,
      factory: d.factory,
      onMessage: (role, stream, data) => this.onDepth(role, stream, data),
      onUp: () => {
        this.log('depth ws up');
        for (const s of this.sym.values()) s.book.sync.connected();
      },
      onDown: (reason) => {
        if (this.stopping) return;
        this.log('depth ws down', { reason });
        for (const s of this.sym.values()) {
          s.pending = [];
          s.book.sync.disconnected(`ws_down: ${reason}`);
        }
      },
      onRotation: (phase, info) => {
        this.log(`depth ws rotation ${phase}`, { info });
        if (phase !== 'done') for (const s of this.sym.values()) s.pending = [];
        else {
          // Übernahme nach Ausfall der ersten Verbindung (nicht über maybePromote): gepufferte
          // Ereignisse der zweiten einspeisen (die Folgeprüfung entscheidet über Lücken)
          for (const s of this.sym.values()) {
            const evs = s.pending;
            s.pending = [];
            for (const ev of evs) this.safe(s, () => s.book.sync.event(ev));
          }
        }
      },
      now: this.now,
    });
    // Liquidationen + markPrice@1s als Herzschlag (forceOrder kann minutenlang still sein)
    const liqStreams = [
      ...d.cfg.symbols.map((s) => `${s.name.toLowerCase()}@forceOrder`),
      ...d.cfg.symbols.map((s) => `${s.name.toLowerCase()}@markPrice@1s`),
    ].join('/');
    this.liqFeed = new DualFeed({
      url: `${d.cfg.wsMarket}/stream?streams=${liqStreams}`,
      factory: d.factory,
      onMessage: (role, stream, data) => this.onLiq(role, stream, data),
      onUp: () => {
        this.log('liq ws up');
        const t = this.now();
        for (const s of this.sym.values()) {
          if (s.liqGapFrom !== null) {
            this.writer.gapClose(s.spec.symId, 'liq', s.liqGapFrom, t);
            s.liqGapFrom = null;
          }
        }
        // überlappende zweite Verbindung beim geplanten Wechsel: umschalten, sobald sie Daten hat
      },
      onDown: (reason) => {
        if (this.stopping) return;
        this.log('liq ws down', { reason });
        this.openLiqGaps(`ws_down: ${reason}`);
      },
      onRotation: (phase, info) => this.log(`liq ws rotation ${phase}`, { info }),
      now: this.now,
    });
  }

  private openLiqGaps(reason: string, at?: number): void {
    for (const s of this.sym.values()) {
      if (s.liqGapFrom !== null) continue;
      const from = at ?? (this.liqFeed.lastMsgAt || this.now());
      s.liqGapFrom = from;
      this.writer.gapOpen(s.spec.symId, 'liq', from, reason);
    }
  }

  /** Startzustand aus der DB übernehmen (offene Lücken, Absturz) und Verbindungen öffnen. */
  async start(): Promise<void> {
    // Start-Backoff über Neustarts (Absturzschleife): jeder Start kostet je Symbol einen
    // REST-Schnappschuss (Gewicht 20); ab dem zweiten Start binnen 10 min wird gewartet
    let starts = 1;
    for (const s of this.sym.values())
      starts = Math.max(starts, await this.writer.registerStart(s.spec.symId));
    const wait = startDelayMs(starts);
    if (wait > 0) {
      this.log('start backoff (recent restarts)', { recentStarts: starts, waitMs: wait });
      await new Promise<void>((r) => {
        const tm = setTimeout(r, wait);
        this.abortStartWait = () => {
          clearTimeout(tm);
          r();
        };
      });
      if (this.stopping) return;
    }
    const t = this.now();
    for (const s of this.sym.values()) {
      const st = await this.writer.startState(s.spec.symId);
      const stale = await this.writer.closeStaleGaps(s.spec.symId, t);
      if (stale)
        this.log('closed stale diff/1m gaps of previous run', { symbol: s.spec.name, n: stale });
      let bookGap = st.openBookGap;
      if (bookGap === null && st.lastWritten !== null) {
        // voriger Lauf endete ohne geordnetes Beenden (keine offene Lücke): ab zuletzt geschrieben
        bookGap = st.lastWritten;
        this.writer.gapOpen(s.spec.symId, 'book', bookGap, 'crash');
      }
      s.book.recordingSince = st.recordingSince;
      s.book.start(bookGap);
      // Absturz: Liquidationen fehlen ab ihrem Wasserstand (liq_written, 0019), sonst ab last_written.
      // Nie vor dem Wasserstand – sonst änderte sich ein schon finaler Bereich der API nachträglich.
      const liqFrom = st.liqWritten ?? st.lastWritten;
      if (st.openLiqGap !== null) s.liqGapFrom = st.openLiqGap;
      else if (liqFrom !== null) {
        s.liqGapFrom = liqFrom;
        this.writer.gapOpen(s.spec.symId, 'liq', liqFrom, 'crash');
      }
      await this.writer.writeStatus(this.statusRow(s));
    }
    this.checkDisk();
    this.depth.start();
    this.liqFeed.start();
    this.timers.push(setInterval(() => this.tick(), 1000));
    this.timers.push(setInterval(() => this.checkDisk(), 15_000));
    const checkPartial = () =>
      this.writer
        .partialBookChunks()
        .then((p) => {
          if (p.length && p.join() !== this.partialBookChunks.join())
            this.log('PARTIAL BOOK CHUNKS (deploy/book.sh recompress)', { chunks: p });
          this.partialBookChunks = p;
        })
        .catch((e: unknown) => this.log('partial chunk check failed', { error: String(e) }));
    void checkPartial();
    this.timers.push(setInterval(() => void checkPartial(), 300_000));
    this.timers.push(
      setInterval(() => {
        for (const s of this.sym.values())
          this.writer
            .writeStatus(this.statusRow(s))
            .catch((e: unknown) => this.log('status write failed', { error: String(e) }));
        // stabil gelaufen: Zähler der Neustarts zurücksetzen
        if (!this.startsReset && this.now() - this.startedAt > 600_000) {
          this.startsReset = true;
          for (const s of this.sym.values()) this.writer.resetStarts(s.spec.symId).catch(() => {});
        }
      }, 10_000),
    );
    for (const t of this.timers) t.unref?.();
  }

  private statusRow(s: SymState) {
    const b = s.book;
    return {
      symId: s.spec.symId,
      recordingSince: b.recordingSince,
      synced: b.sync.state === 'synced',
      lastU: b.sync.lastU || null,
      diffEnabled: this.cfg.diffEnabled,
      details: this.symbolHealth(s),
    };
  }

  // ---- Tiefe ----
  private symbolOf(stream: string): SymState | undefined {
    const name = stream.split('@')[0]!.toUpperCase();
    return this.sym.get(name);
  }

  private onDepth(role: Role, stream: string, data: unknown): void {
    const s = this.symbolOf(stream);
    if (!s) return;
    let ev: DepthEvent;
    try {
      ev = parseDepthEvent(data as RawDepth, s.spec);
    } catch (e) {
      s.parseErrors++;
      this.log('depth parse error', { symbol: s.spec.name, role, error: String(e) });
      // eine nicht lesbare Nachricht der ersten Verbindung ist eine Lücke in der Folge; auf der
      // zweiten (Wechsel) nur verworfen – deren Kette prüft die Folgeprüfung nach dem Umschalten
      if (role === 'primary')
        this.safe(s, () => s.book.sync.resync('parse_error', { error: String(e) }));
      return;
    }
    if (role === 'primary') {
      this.safe(s, () => s.book.sync.event(ev));
      if (this.depth.rotating && s.pending.length) this.maybePromote();
      return;
    }
    s.pending.push(ev);
    if (s.pending.length > 600) s.pending.shift();
    this.maybePromote();
  }

  /**
   * Umschalten auf die zweite Verbindung, sobald sie für jedes synchrone Symbol lückenlos an den
   * Stand der ersten anschließt (ihr erstes gepuffertes Ereignis hat u ≤ lastU).
   */
  private maybePromote(): void {
    for (const s of this.sym.values()) {
      if (s.book.sync.state !== 'synced') continue;
      const first = s.pending[0];
      if (!first || first.u > s.book.sync.lastU) return;
    }
    const queued = [...this.sym.values()].map((s) => [s, s.pending] as const);
    for (const s of this.sym.values()) s.pending = [];
    this.depth.promote();
    for (const [s, evs] of queued) for (const ev of evs) this.safe(s, () => s.book.sync.event(ev));
  }

  /** Ausnahme im Datenpfad: nie den Prozess beenden – Buch neu synchronisieren (Lücke vermerkt). */
  private safe(s: SymState, fn: () => void): void {
    try {
      fn();
    } catch (e) {
      s.parseErrors++;
      this.log('BOOK PIPELINE ERROR, resync', {
        symbol: s.spec.name,
        error: e instanceof Error ? (e.stack ?? e.message) : String(e),
      });
      try {
        s.book.sync.resync('pipeline_error', { error: String(e) });
      } catch (e2) {
        this.log('resync failed', { symbol: s.spec.name, error: String(e2) });
      }
    }
  }

  // ---- REST-Schnappschüsse ----
  private requestSnapshot(name: string, reason: string): void {
    const s = this.sym.get(name)!;
    if (s.snapInFlight) return;
    s.snapInFlight = true;
    // Backoff bei wiederholten Synchronisationen (Lücken, veraltete Schnappschüsse)
    const t = this.now();
    if (t - s.snapLastAt > 600_000) s.snapAttempts = 0;
    const delay = snapshotDelayMs(s.snapAttempts);
    s.snapAttempts++;
    s.snapLastAt = t;
    setTimeout(() => {
      this.rest.depth(name).then(
        (raw) => {
          s.snapInFlight = false;
          if (this.stopping) return;
          let snap;
          try {
            snap = parseDepthSnapshot(raw, s.spec);
          } catch (e) {
            this.log('depth snapshot unreadable', { symbol: name, error: String(e) });
            this.safe(s, () => s.book.snapshot(null));
            return;
          }
          this.safe(s, () => s.book.snapshot(snap));
        },
        (e: unknown) => {
          s.snapInFlight = false;
          this.log('depth snapshot failed', { symbol: name, reason, error: String(e) });
          if (!this.stopping) this.safe(s, () => s.book.snapshot(null));
        },
      );
    }, delay).unref?.();
  }

  private tick(): void {
    const t = this.now();
    if (this.cfg.checkMs <= 0) return;
    for (const s of this.sym.values()) {
      this.edgeSettle(s);
      if (s.book.sync.state !== 'synced') {
        s.nextCheck = 0;
        s.edge.marginBp = null;
        s.edge.sideMissing = false;
        continue;
      }
      if (this.cfg.edgeBp > 0) this.edgeObserve(s);
      if (s.nextCheck === 0) s.nextCheck = t + this.cfg.checkMs * (0.5 + Math.random() * 0.5);
      if (s.checkInFlight) continue;
      let edge = false;
      if (t >= s.nextCheck) {
        // Takt-Prüfung: nur mit Platz für zwei Synchronisationen, sonst im nächsten Takt erneut
        if (!this.budgetFits(checkReserves(this.rest.budget.perMinute).timer)) {
          if (!s.timerDeferred) s.edge.timerDeferred++;
          s.timerDeferred = true;
          continue;
        }
        s.timerDeferred = false;
      } else if (this.edgeDue(s, t)) edge = true;
      else continue;
      s.checkInFlight = true;
      s.lastCheckAt = t;
      if (edge) {
        s.edge.checks++;
        s.edge.lastAt = t;
        s.edgePending = { at: t, margin: s.book.sync.coverageMarginBp() ?? -Infinity };
      }
      // jede Prüfung (auch die am Rand) startet den 5-min-Takt neu: spart Gewicht in Bewegungen
      s.nextCheck = t + this.cfg.checkMs * (0.9 + Math.random() * 0.2);
      this.rest.depth(s.spec.name).then(
        (raw) => {
          s.checkInFlight = false;
          if (!this.stopping)
            this.safe(s, () => s.book.sync.check(parseDepthSnapshot(raw, s.spec)));
        },
        (e: unknown) => {
          s.checkInFlight = false;
          if (edge && s.edgePending) {
            s.edgePending = null;
            s.edge.restErrors++;
          }
          this.log('self-check snapshot failed', {
            symbol: s.spec.name,
            trigger: edge ? 'edge' : 'timer',
            error: String(e),
          });
        },
      );
    }
  }

  /** Passt eine Prüfung (Gewicht 20) jetzt ohne Warten ins Budget und bleibt danach `reserve` frei? */
  private budgetFits(reserve: number): boolean {
    const b = this.rest.budget;
    return b.waitFor(DEPTH_WEIGHT) === 0 && b.used() + DEPTH_WEIGHT + reserve <= b.perMinute;
  }

  /**
   * Ausgang der zuletzt gestarteten Rand-Prüfung zählen (Backoff nur bei „bestanden, Abstand kaum gewachsen").
   * Abweichung (→ Neusynchronisation), übersprungene Prüfung (nicht synchron, verdrängt) und REST-Fehler
   * eskalieren den Backoff nicht: im Crash wäre ein längerer Abstand genau falsch, und REST-Sperren regelt das Budget.
   */
  private edgeSettle(s: SymState): void {
    const p = s.edgePending;
    if (!p || s.checkInFlight) return;
    const e = s.edge;
    try {
      const last = s.book.stats.lastCheck;
      if (last && last.at >= p.at) {
        s.edgePending = null;
        if (last.status === 'pass') {
          e.passed++;
          // wirksam: der Abstand wuchs um mindestens den halben Mindestgewinn (auch wenn der Preis im Crash
          // schon weitergelaufen ist und der Abstand noch unter der Schwelle liegt)
          const m = s.book.sync.coverageMarginBp() ?? -Infinity;
          const gained =
            p.margin === -Infinity ? m > -Infinity : m - p.margin >= this.cfg.edgeGainBp / 2;
          if (gained) e.streak = 0;
          else {
            e.ineffective++;
            e.streak++;
          }
        } else if (last.status === 'fail') e.failed++;
        else e.skipped++;
      } else if (s.book.sync.state !== 'synced') {
        // Antwort da, aber das Buch wurde vorher neu synchronisiert: die Prüfung ist hinfällig
        s.edgePending = null;
        e.skipped++;
      }
    } catch (err) {
      s.edgePending = null;
      if (e.errors++ === 0)
        this.log('edge check error (ignored)', { symbol: s.spec.name, error: String(err) });
    }
  }

  /**
   * Rand-Prüfung, Messung je Takt (auch während einer Prüfung): Abstand, Reichweite, wirksame Schwelle. Ein Fehler
   * heißt nur „keine Rand-Prüfung".
   */
  private edgeObserve(s: SymState): void {
    const e = s.edge;
    try {
      const sy = s.book.sync;
      const m = sy.coverageMarginBp();
      e.sideMissing = m === -Infinity;
      e.marginBp = m !== null && Number.isFinite(m) ? Math.round(m * 10) / 10 : null;
      e.reachBp = sy.snapReachBp === null ? null : Math.round(sy.snapReachBp * 10) / 10;
      const thr =
        sy.snapReachBp === null
          ? this.cfg.edgeBp
          : Math.min(this.cfg.edgeBp, sy.snapReachBp - this.cfg.edgeGainBp);
      e.thresholdBp = Math.round(thr * 10) / 10;
      // deutlich vom Rand entfernt: Backoff vergessen
      if (m !== null && m >= thr + this.cfg.edgeGainBp) e.streak = 0;
      if (m === null || m >= thr) s.edgeBlocked = false;
    } catch (err) {
      if (e.errors++ === 0)
        this.log('edge check error (ignored)', { symbol: s.spec.name, error: String(err) });
    }
  }

  /**
   * Rand-Prüfung (OF_BOOK_EDGE_BP): zusätzliche Selbstprüfung, sobald die Mitte näher als die wirksame Schwelle
   * min(edgeBp, Reichweite des letzten REST-Schnappschusses − edgeGainBp) am Rand des vollständig bekannten Bereichs
   * liegt – geprüft wird also nur, wenn der neue Schnappschuss den Abstand um mindestens edgeGainBp vergrößern kann.
   * Die bestandene Prüfung erweitert den Bereich (BookSync.runCheck) – derselbe Weg wie die 5-min-Prüfung.
   * Grenzen: Mindestabstand edgeMinMs je Symbol, verdoppelt (bis checkMs) nach jeder wirkungslosen Prüfung
   * (bestanden, Abstand um weniger als edgeGainBp/2 gewachsen); nur ohne Warten auf das Budget und mit Reserve (checkReserves). Ein Fehler hier heißt
   * nur „keine Rand-Prüfung", nie Störung der Aufzeichnung.
   */
  private edgeDue(s: SymState, t: number): boolean {
    if (this.cfg.edgeBp <= 0) return false;
    const e = s.edge;
    try {
      if (e.thresholdBp === null) return false;
      const m = e.sideMissing ? -Infinity : e.marginBp;
      if (m === null || m >= e.thresholdBp) return false;
      const gap = Math.min(
        Math.max(this.cfg.checkMs, this.cfg.edgeMinMs),
        this.cfg.edgeMinMs * 2 ** e.streak,
      );
      if (t - s.lastCheckAt < gap) return false;
      if (!this.budgetFits(checkReserves(this.rest.budget.perMinute).edge)) {
        if (!s.edgeBlocked) e.budgetBlocked++;
        s.edgeBlocked = true;
        return false;
      }
      s.edgeBlocked = false;
      return true;
    } catch (err) {
      if (e.errors++ === 0)
        this.log('edge check error (ignored)', { symbol: s.spec.name, error: String(err) });
      return false;
    }
  }

  // ---- Liquidationen ----
  /**
   * Engine-Zeit E der zuletzt verarbeiteten Nachricht der Liquidations-Verbindung (forceOrder oder
   * markPrice@1s als Herzschlag); 0 = noch keine. Deckel des Wasserstands (Writer.liqClock).
   */
  liqLastE = 0;

  private onLiq(role: Role, stream: string, data: unknown): void {
    const d = data as { e?: string; E?: number };
    if (typeof d.E === 'number' && Number.isFinite(d.E) && d.E > this.liqLastE) this.liqLastE = d.E;
    if (role === 'secondary') {
      // die zweite Verbindung liefert: übernehmen (Duplikate fängt der Schlüssel ab)
      this.liqFeed.promote();
    }
    if (d.e !== 'forceOrder') return;
    const s = this.symbolOf(stream);
    if (!s) return;
    try {
      const ev = parseForceOrder(data as RawForceOrder, s.spec);
      if (ev.symbol !== s.spec.name) return;
      const k = liqKey(ev);
      if (this.liqSeen.has(k)) {
        s.liqDup++;
        return;
      }
      this.liqSeen.set(k, ev.T);
      if (this.liqSeen.size > 5000) {
        const first = this.liqSeen.keys().next().value;
        if (first !== undefined) this.liqSeen.delete(first);
      }
      s.liqCount++;
      s.liqLastAt = this.now();
      if (!this.brake.liq) this.writer.liq(s.spec.symId, ev);
      if (this.onLiqEvent)
        try {
          this.onLiqEvent(s.spec.name, ev);
        } catch {
          this.liqObserverErrors++;
        }
    } catch (e) {
      s.parseErrors++;
      this.log('forceOrder parse error', { symbol: s.spec.name, error: String(e) });
    }
  }

  // ---- Notbremse Platte ----
  checkDisk(): void {
    let free: number;
    try {
      free = this.freeBytes();
    } catch (e) {
      this.log('disk check failed', { error: String(e) });
      return;
    }
    this.freeBytesLast = free;
    const hyst = GB;
    const next = {
      diff: this.brake.diff
        ? free < this.cfg.diffMinFreeBytes + hyst
        : free < this.cfg.diffMinFreeBytes,
      minute: this.brake.minute
        ? free < this.cfg.minuteMinFreeBytes + hyst
        : free < this.cfg.minuteMinFreeBytes,
      liq: this.brake.liq
        ? free < this.cfg.liqMinFreeBytes + hyst
        : free < this.cfg.liqMinFreeBytes,
    };
    if (next.diff !== this.brake.diff) {
      this.log(next.diff ? 'DISK BRAKE: book_diff paused' : 'disk ok: book_diff resumed', {
        freeGb: +(free / GB).toFixed(1),
      });
      for (const s of this.sym.values()) s.book.setDiffPaused(next.diff, 'disk_low');
    }
    if (next.minute !== this.brake.minute) {
      this.log(next.minute ? 'DISK BRAKE: book_1m paused' : 'disk ok: book_1m resumed', {
        freeGb: +(free / GB).toFixed(1),
      });
      for (const s of this.sym.values()) s.book.setMinutePaused(next.minute, 'disk_low');
    }
    if (next.liq !== this.brake.liq) {
      this.log(next.liq ? 'DISK BRAKE: liquidations paused' : 'disk ok: liquidations resumed', {
        freeGb: +(free / GB).toFixed(1),
      });
      const t = this.now();
      for (const s of this.sym.values()) {
        if (next.liq) this.writer.gapOpen(s.spec.symId, 'liq', t, 'disk_low');
        else this.writer.gapClose(s.spec.symId, 'liq', this.brakeLiqFrom, t);
      }
      if (next.liq) this.brakeLiqFrom = t;
    }
    this.brake = next;
  }
  private brakeLiqFrom = 0;

  // ---- Rückmeldungen des Schreibers ----
  diffDropped(symId: number, from: number): void {
    for (const s of this.sym.values())
      if (s.spec.symId === symId) s.book.diffDropped(from, 'backlog');
  }
  minuteDropped(symId: number, from: number, to: number): void {
    for (const s of this.sym.values())
      if (s.spec.symId === symId) s.book.minuteDropped(from, to, 'backlog');
  }
  liqDropped(symId: number, from: number, to: number): void {
    this.writer.gapOpen(symId, 'liq', from, 'backlog');
    this.writer.gapClose(symId, 'liq', from, to);
  }

  // ---- Health ----
  symbolHealth(s: SymState) {
    const b = s.book;
    const sy = b.sync;
    const t = this.now();
    return {
      state: sy.state,
      lastEventAgeMs: sy.lastE ? t - sy.lastE : null,
      eventLagMs: sy.lastE && sy.lastT ? sy.lastE - sy.lastT : null,
      lastU: sy.lastU || null,
      coverage: sy.coverage,
      edge: s.edge,
      window: b.emitter.view.window,
      windowLevels: b.emitter.view.bids.size + b.emitter.view.asks.size,
      bookLevels: sy.bids.size + sy.asks.size,
      minuteRowsHeld: b.agg.rowCount,
      bookGapOpenSince: b.bookGapFrom,
      recordingSince: b.recordingSince,
      diffPaused: b.isDiffPaused,
      minutePaused: b.isMinutePaused,
      sync: sy.stats,
      out: b.stats,
      liq: {
        count: s.liqCount,
        duplicates: s.liqDup,
        lastAt: s.liqLastAt || null,
        gapOpenSince: s.liqGapFrom,
      },
      pendingRotation: s.pending.length,
      parseErrors: s.parseErrors,
    };
  }

  health() {
    const t = this.now();
    const mem = process.memoryUsage();
    const symbols = Object.fromEntries([...this.sym].map(([n, s]) => [n, this.symbolHealth(s)]));
    const reasons: string[] = [];
    for (const [n, s] of this.sym) {
      const b = s.book;
      if (
        b.sync.state !== 'synced' &&
        (b.bookGapFrom === null || t - Math.max(b.bookGapFrom, this.startedAt) > 120_000)
      )
        reasons.push(`${n}: nicht synchron`);
      if (b.sync.lastE && t - b.sync.lastE > 30_000)
        reasons.push(`${n}: keine Tiefe seit ${t - b.sync.lastE} ms`);
    }
    if (!this.liqFeed.up && t - this.startedAt > 60_000)
      reasons.push('Liquidations-Strom getrennt');
    if (this.writer.queued > 0 && this.writer.oldestQueuedAgeMs(t) > 60_000)
      reasons.push('Schreibrückstand > 60 s');
    if (this.writer.queueBytes > this.cfg.queueBytes * 0.5)
      reasons.push('Schreib-Warteschlange > 50 %');
    if (this.brake.diff || this.brake.minute || this.brake.liq)
      reasons.push('Notbremse Platte aktiv');
    const ve = [...this.sym.values()].reduce((a, s) => a + s.book.stats.viewErrors, 0);
    if (this.partialBookChunks.length)
      reasons.push(
        `teilweise komprimierte Book-Chunks: ${this.partialBookChunks.length} (book.sh recompress)`,
      );
    if (ve) reasons.push(`Fensterstrom-Fehler: ${ve} Stufen (siehe lastViewError)`);
    if (mem.rss > 450 * 2 ** 20) reasons.push(`RSS ${Math.round(mem.rss / 2 ** 20)} MB > 450 MB`);
    return {
      healthy: reasons.length === 0,
      reasons,
      uptimeS: Math.round((t - this.startedAt) / 1000),
      diffEnabled: this.cfg.diffEnabled,
      rssMb: Math.round(mem.rss / 2 ** 20),
      heapUsedMb: Math.round(mem.heapUsed / 2 ** 20),
      diskFreeGb: +(this.freeBytesLast / GB).toFixed(2),
      partialBookChunks: this.partialBookChunks,
      brake: this.brake,
      depthWs: {
        up: this.depth.up,
        reconnects: this.depth.reconnects,
        rotations: this.depth.rotations,
        rotationAborts: this.depth.rotationAborts,
        lastMsgAgeMs: this.depth.lastMsgAt ? t - this.depth.lastMsgAt : null,
        messages: this.depth.messages,
      },
      liqWs: {
        up: this.liqFeed.up,
        reconnects: this.liqFeed.reconnects,
        rotations: this.liqFeed.rotations,
        lastMsgAgeMs: this.liqFeed.lastMsgAt ? t - this.liqFeed.lastMsgAt : null,
      },
      rest: {
        requests: this.rest.requests,
        weight: this.rest.weight,
        errors: this.rest.errors,
        ownWeight1m: this.rest.budget.used(),
        ipWeight1m: this.rest.budget.serverUsed,
      },
      writer: {
        liqWritten: this.writer.liqWritten,
        queued: this.writer.queued,
        queueBytes: this.writer.queueBytes,
        queueMaxBytes: this.writer.queueMaxBytes,
        oldestQueuedAgeMs: this.writer.oldestQueuedAgeMs(t),
        writes: this.writer.writes,
        writeMsAvg: this.writer.writes
          ? Math.round(this.writer.writeMsTotal / this.writer.writes)
          : null,
        writeMsMax: Math.round(this.writer.writeMsMax),
        errors: this.writer.errors,
        lastError: this.writer.lastError,
        dropped: this.writer.dropped,
        rows: this.writer.rows,
      },
      symbols,
    };
  }

  /** Sauberes Beenden: Lücken ab Stopp, Teilminuten und Blöcke schreiben, Verbindungen schließen. */
  async stop(): Promise<{ left: number }> {
    this.stopping = true;
    this.abortStartWait?.();
    for (const t of this.timers) clearInterval(t);
    for (const s of this.sym.values()) {
      s.book.stop('stop');
      s.book.sync.disconnected('stop');
    }
    this.openLiqGaps('stop', this.now());
    this.depth.stop();
    this.liqFeed.stop();
    for (const s of this.sym.values()) {
      await this.writer.writeStatus(this.statusRow(s)).catch(() => {});
    }
    return this.writer.close();
  }
}
