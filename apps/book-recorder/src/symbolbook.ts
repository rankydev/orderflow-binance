// Ein Symbol: Synchronisation (BookSync) → Fenster-Datensätze (WindowEmitter) → book_diff-Blöcke,
// Schnappschüsse, Minutenwerte (MinuteAggregator) und Lücken. Rein bis auf die Ausgabe an die Senke
// (Writer) und die Zeit; Tests treiben es mit synthetischen Ereignissen.
import {
  encodeBookBlock,
  encodeBookSnapshot,
  MinuteAggregator,
  packBook,
  WindowEmitter,
  type BookMsg,
  type BookSnapshot,
  type MinuteRow,
  type SymbolSpec,
} from '@orderflow/core';
import {
  BookSync,
  levelKey,
  type CheckResult,
  type DepthEvent,
  type DepthSnapshot,
} from './sync.ts';

export type GapStream = 'book' | 'diff' | '1m' | 'liq';
export type SnapKind = 'start' | 'sync' | 'periodic' | 'check' | 'resume' | 'rest';

export interface DiffBlockRow {
  symId: number;
  t0: number;
  tLast: number;
  uFirst: number;
  uLast: number;
  nMsg: number;
  nLev: number;
  data: Uint8Array;
}

export interface SnapRow {
  symId: number;
  kind: SnapKind;
  snap: BookSnapshot;
  data: Uint8Array;
}

/** Ausgabe des Recorders (Writer); jede Methode reiht nur ein (kein await im Datenpfad). */
export interface BookSink {
  diffBlock(b: DiffBlockRow): void;
  snapshot(s: SnapRow): void;
  minuteRows(symId: number, ts: number, rows: MinuteRow[]): void;
  gapOpen(
    symId: number,
    stream: GapStream,
    fromMs: number,
    reason: string,
    detail?: Record<string, unknown>,
  ): void;
  gapClose(symId: number, stream: GapStream, fromMs: number, toMs: number): void;
}

export interface SymbolBookConfig {
  spec: SymbolSpec;
  windowBp: number;
  stepBp: number;
  /** Speicherband: Stufen weiter als keepBp vom Mittelpreis werden verworfen. */
  keepBp: number;
  rowPx: number;
  blockMs: number;
  snapshotMs: number;
  /** book_diff/book_snap schreiben (OF_BOOK_DIFF). */
  diffEnabled: boolean;
  zstdLevel?: number;
}

export interface SymbolBookStats {
  blocks: number;
  blockBytes: number;
  snapshots: number;
  minutes: number;
  minuteRows: number;
  lastCheck:
    | (Pick<CheckResult, 'status' | 'reason' | 'L' | 'compared' | 'learned'> & {
        mismatches: number;
        at: number;
      })
    | null;
  windowMoves: number;
  entries: number;
  diffs: number;
  /** REST-Prüfstände in book_snap (Art 'rest') */
  restSnapshots: number;
  /** Speicherband-Kappungen des vollen Buchs (alle snapshotMs, vor einem periodic- oder check-Schnappschuss) */
  prunes: number;
  /**
   * Fensterstrom-Fehler: das gespeicherte Fenster wich vom vollen Buch ab (periodische Invariante)
   * bzw. eine Selbstprüfung änderte Fensterstufen, die sie nicht neu gelernt hat. Nie normal.
   */
  viewErrors: number;
  lastViewError: { at: number; reason: string; levels: number; first: unknown[] } | null;
}

export class SymbolBook {
  readonly cfg: SymbolBookConfig;
  readonly sync: BookSync;
  readonly emitter: WindowEmitter;
  readonly agg: MinuteAggregator;
  private readonly sink: BookSink;
  private readonly now: () => number;
  private readonly requestSnapshot: (reason: string) => void;
  private block: BookMsg[] = [];
  private blockStart = 0;
  private lastSnapAt = 0;
  /** letzte Speicherband-Kappung (eigene Zeitmarke: häufige check-Schnappschüsse verdrängen periodic) */
  private lastPruneAt = 0;
  /** Diff-Speicherung angehalten (Notbremse/Rückstau): Beginn der offenen diff-Lücke. */
  private diffGapFrom: number | null = null;
  private diffPaused = false;
  private needResume = false;
  /** offene book-Lücke (Beginn ms) */
  bookGapFrom: number | null = null;
  /** book_1m angehalten (Notbremse): Beginn der offenen 1m-Lücke. */
  private minuteGapFrom: number | null = null;
  private minutePaused = false;
  recordingSince: number | null = null;
  lastWrittenT = 0;
  readonly stats: SymbolBookStats = {
    blocks: 0,
    blockBytes: 0,
    snapshots: 0,
    minutes: 0,
    minuteRows: 0,
    lastCheck: null,
    windowMoves: 0,
    entries: 0,
    diffs: 0,
    restSnapshots: 0,
    prunes: 0,
    viewErrors: 0,
    lastViewError: null,
  };
  log: (msg: string, f?: Record<string, unknown>) => void = () => {};

  constructor(
    cfg: SymbolBookConfig,
    sink: BookSink,
    requestSnapshot: (reason: string) => void,
    now: () => number = Date.now,
  ) {
    this.cfg = cfg;
    this.sink = sink;
    this.now = now;
    this.requestSnapshot = requestSnapshot;
    this.emitter = new WindowEmitter({ windowBp: cfg.windowBp, stepBp: cfg.stepBp });
    this.agg = new MinuteAggregator(cfg.rowPx, (rows, ts) => this.minute(ts, rows));
    this.sync = new BookSync({
      requestSnapshot: (r) => this.requestSnapshot(r),
      onSynced: (ev, L) => this.synced(ev, L),
      onApplied: (ev) => this.applied(ev),
      onLost: (reason, lastT, d) => this.lost(reason, lastT, d),
      onCheck: (r) => this.checked(r),
      afterStep: () => this.afterStep(),
    });
  }

  get symId(): number {
    return this.cfg.spec.symId;
  }

  private firstSync = true;

  /**
   * Prozessstart: offene Lücke (aus der DB übernommen oder neu). Die erste Synchronisation dieses
   * Prozesses unterdrückt den Rest ihrer Minute in book_1m (Schnappschuss-Art 'start'; das
   * Prüfwerkzeug macht dasselbe).
   */
  start(openGapFrom: number | null): void {
    this.bookGapFrom = openGapFrom;
    this.firstSync = true;
  }

  private minute(ts: number, rows: MinuteRow[]): void {
    if (this.minutePaused) return;
    this.stats.minutes++;
    this.stats.minuteRows += rows.length;
    this.sink.minuteRows(this.symId, ts, rows);
  }

  private synced(ev: DepthEvent, L: number): void {
    const snap = this.emitter.start(this.sync.bids, this.sync.asks, ev.T, ev.u, this.sync.coverage);
    const kind: SnapKind = this.firstSync ? 'start' : 'sync';
    if (this.firstSync) this.agg.processStart(ev.T);
    this.firstSync = false;
    this.agg.reset(snap);
    if (this.bookGapFrom !== null) {
      this.sink.gapClose(this.symId, 'book', this.bookGapFrom, ev.T);
      this.bookGapFrom = null;
    }
    this.recordingSince ??= ev.T;
    this.blockStart = ev.T - (ev.T % this.cfg.blockMs);
    this.writeSnapshot(kind, snap);
    this.needResume = false;
    if (this.diffGapFrom !== null && !this.diffPaused) {
      this.sink.gapClose(this.symId, 'diff', this.diffGapFrom, ev.T);
      this.diffGapFrom = null;
    }
    this.log('synced', {
      symbol: this.cfg.spec.name,
      L,
      u: ev.u,
      coverage: this.sync.coverage,
      windowLevels: snap.levels.length,
    });
  }

  private applied(ev: DepthEvent): void {
    const m = this.emitter.message(this.sync.bids, this.sync.asks, ev.T, ev.u, ev.pu, ev.levels);
    this.push(m);
  }

  private push(m: BookMsg): void {
    if (m.window) this.stats.windowMoves++;
    this.stats.entries += m.entries.length;
    this.stats.diffs += m.diffs.length;
    this.agg.message(m);
    if (!this.cfg.diffEnabled || this.diffPaused) return;
    if (this.needResume) return; // erst nach dem Wiederaufsetz-Schnappschuss (afterStep)
    if (m.T >= this.blockStart + this.cfg.blockMs) {
      this.flushBlock();
      this.blockStart = m.T - (m.T % this.cfg.blockMs);
    }
    this.block.push(m);
  }

  private lost(reason: string, lastT: number, detail: Record<string, unknown>): void {
    this.flushBlock();
    this.agg.invalidate(lastT);
    if (this.bookGapFrom === null) {
      this.bookGapFrom = lastT;
      this.sink.gapOpen(this.symId, 'book', lastT, reason, detail);
    }
    this.log('book lost', { symbol: this.cfg.spec.name, reason, lastT, ...detail });
  }

  private checked(r: CheckResult): void {
    this.stats.lastCheck = {
      status: r.status,
      ...(r.reason ? { reason: r.reason } : {}),
      L: r.L,
      compared: r.compared,
      learned: r.learned,
      mismatches: r.mismatches.length,
      at: this.now(),
    };
    if (r.status === 'fail')
      this.log('SELF-CHECK MISMATCH', {
        symbol: this.cfg.spec.name,
        L: r.L,
        mismatches: r.mismatches.length,
        first: r.mismatches.slice(0, 5),
      });
    else this.log('self-check', { symbol: this.cfg.spec.name, ...this.stats.lastCheck });
    if (r.rest && r.region) this.writeRest(r.L, r.rest, r.region);
    if (r.status !== 'pass') return;
    // Ergänzte Stufen ins Fenster übernehmen (Hilfsdatensatz), neue Coverage, Schnappschuss.
    // Erlaubt sind nur Änderungen an neu gelernten Stufen; jede andere ist ein Fensterstrom-Fehler.
    const aux = this.syncView(r.learnedKeys ?? new Set(), 'check_extra');
    const changed =
      r.coverageAfter.bidLo !== r.coverageBefore.bidLo ||
      r.coverageAfter.askHi !== r.coverageBefore.askHi;
    if (changed) this.agg.setCoverage(this.sync.coverage, this.sync.lastT);
    if (aux || changed) this.pendingSnap = 'check';
  }

  private pendingSnap: SnapKind | null = null;

  private afterStep(): void {
    const t = this.sync.lastT;
    if (this.cfg.diffEnabled && !this.diffPaused && this.needResume) {
      this.needResume = false;
      this.blockStart = t - (t % this.cfg.blockMs);
      this.writeSnapshot(
        'resume',
        this.emitter.view.snapshot(t, this.sync.lastU, this.sync.coverage),
      );
      if (this.diffGapFrom !== null) {
        this.sink.gapClose(this.symId, 'diff', this.diffGapFrom, t);
        this.diffGapFrom = null;
      }
      return;
    }
    if (this.pendingSnap === null && t - this.lastSnapAt >= this.cfg.snapshotMs)
      this.pendingSnap = 'periodic';
    if (this.pendingSnap === null) return;
    const kind = this.pendingSnap;
    this.pendingSnap = null;
    // Invariante vor jedem Schnappschuss: gefenstertes Buch = volles Buch ∩ Fenster
    this.syncView(new Set(), 'periodic_invariant');
    if (t - this.lastPruneAt >= this.cfg.snapshotMs) {
      // Speicherband: weit entfernte Stufen verwerfen (nie innerhalb des Fensters). Eigene Zeitmarke statt der
      // Art 'periodic': Rand-Prüfungen im 30-s-Takt schreiben check-Schnappschüsse, nach denen kein periodic fällig
      // wird – der Prune darf dann trotzdem nicht aussetzen. Vor dem Schnappschuss, damit dessen Coverage stimmt.
      this.lastPruneAt = t;
      this.stats.prunes++;
      const mid = this.emitter.center;
      const half = Math.floor((mid * this.cfg.keepBp) / 10_000);
      const before = this.sync.coverage;
      this.sync.prune(mid - half, mid + half);
      const c = this.sync.coverage;
      if (c.bidLo !== before.bidLo || c.askHi !== before.askHi) this.agg.setCoverage(c, t);
    }
    this.writeSnapshot(kind, this.emitter.view.snapshot(t, this.sync.lastU, this.sync.coverage));
  }

  /**
   * Gefenstertes Buch an das volle Buch angleichen (Hilfsdatensatz). Änderungen an Stufen
   * außerhalb von `allowed` sind Fehler: Zähler, Log und Lücken (diff, 1m) ab dem letzten
   * Schnappschuss, denn Rohdaten und Minutenwerte dazwischen sind nicht verlässlich.
   */
  private syncView(allowed: Set<number>, reason: string): BookMsg | null {
    const aux = this.emitter.resyncView(
      this.sync.bids,
      this.sync.asks,
      this.sync.lastT,
      this.sync.lastU,
    );
    if (!aux) return null;
    const bad = aux.entries.filter((l) => !allowed.has(levelKey(l.side, l.px)));
    if (bad.length) {
      const t = this.sync.lastT;
      const from = Math.min(this.lastSnapAt || t, t);
      this.stats.viewErrors += bad.length;
      this.stats.lastViewError = {
        at: t,
        reason,
        levels: bad.length,
        first: bad.slice(0, 5).map((l) => ({ side: l.side, px: l.px, q: l.q })),
      };
      this.log('WINDOW STREAM MISMATCH', {
        symbol: this.cfg.spec.name,
        ...this.stats.lastViewError,
      });
      for (const st of ['diff', '1m'] as const) {
        this.sink.gapOpen(this.symId, st, from, 'window_mismatch', { reason, levels: bad.length });
        this.sink.gapClose(this.symId, st, from, t);
      }
    }
    this.push(aux);
    return aux;
  }

  /** REST-Prüfstand der Selbstprüfung (unabhängig vom eigenen Strom) für book-check verify. */
  private writeRest(
    L: number,
    rest: DepthSnapshot,
    region: { bidLo: number; askHi: number },
  ): void {
    if (!this.cfg.diffEnabled || this.diffPaused || this.needResume) return;
    const w = this.emitter.view.window;
    const levels = [...rest.bids, ...rest.asks].filter(
      (l) =>
        l.q > 0 &&
        l.px >= w.lo &&
        l.px <= w.hi &&
        (l.side === 1 ? l.px >= region.bidLo : l.px <= region.askHi),
    );
    const snap: BookSnapshot = {
      T: rest.T,
      u: L,
      window: { ...w },
      coverage: { ...region },
      levels,
    };
    const data = packBook(
      encodeBookSnapshot(snap, this.cfg.spec.tickRefUnits),
      true,
      this.cfg.zstdLevel ?? 3,
    );
    this.stats.restSnapshots++;
    this.sink.snapshot({ symId: this.symId, kind: 'rest', snap, data });
  }

  private writeSnapshot(kind: SnapKind, snap: BookSnapshot): void {
    this.lastSnapAt = snap.T;
    if (!this.cfg.diffEnabled || this.diffPaused) return;
    this.flushBlock();
    const data = packBook(
      encodeBookSnapshot(snap, this.cfg.spec.tickRefUnits),
      true,
      this.cfg.zstdLevel ?? 3,
    );
    this.stats.snapshots++;
    this.sink.snapshot({ symId: this.symId, kind, snap, data });
  }

  /** offenen Block abschließen und an die Senke geben */
  flushBlock(): void {
    if (!this.block.length) return;
    const msgs = this.block;
    this.block = [];
    const raw = encodeBookBlock(msgs, this.cfg.spec.tickRefUnits);
    const data = packBook(raw, true, this.cfg.zstdLevel ?? 3);
    const last = msgs[msgs.length - 1]!;
    this.stats.blocks++;
    this.stats.blockBytes += data.length;
    this.lastWrittenT = last.T;
    this.sink.diffBlock({
      symId: this.symId,
      t0: msgs[0]!.T,
      tLast: last.T,
      uFirst: msgs[0]!.u,
      uLast: last.u,
      nMsg: msgs.length,
      nLev: msgs.reduce((a, m) => a + m.diffs.length + m.entries.length, 0),
      data,
    });
  }

  /**
   * Rohdaten-Speicherung anhalten (Notbremse, Rückstau) bzw. fortsetzen. Fortsetzen schreibt
   * zuerst einen Wiederaufsetz-Schnappschuss, dann wieder Blöcke; dazwischen liegt eine diff-Lücke.
   */
  setDiffPaused(paused: boolean, reason: string): void {
    if (!this.cfg.diffEnabled || paused === this.diffPaused) return;
    if (paused) {
      this.flushBlock();
      this.diffPaused = true;
      const from = this.sync.lastT || this.now();
      if (this.diffGapFrom === null) {
        this.diffGapFrom = from;
        this.sink.gapOpen(this.symId, 'diff', from, reason);
      }
    } else {
      this.diffPaused = false;
      this.needResume = true;
      if (this.sync.state !== 'synced' && this.diffGapFrom !== null) {
        // ohne synchrones Buch übernimmt die book-Lücke; der nächste sync-Schnappschuss setzt auf
        this.sink.gapClose(this.symId, 'diff', this.diffGapFrom, this.now());
        this.diffGapFrom = null;
        this.needResume = false;
      }
    }
  }

  /** Vom Writer gemeldet: Rohdaten dieses Symbols verworfen (Rückstau) → Lücke und Wiederaufsetzen. */
  diffDropped(fromMs: number, reason: string): void {
    if (!this.cfg.diffEnabled) return;
    if (this.diffGapFrom === null) {
      this.diffGapFrom = fromMs;
      this.sink.gapOpen(this.symId, 'diff', fromMs, reason);
    } else if (fromMs < this.diffGapFrom) {
      // verworfene Blöcke vor einer schon offenen Lücke (z. B. Notbremse): eigener Vermerk
      this.sink.gapOpen(this.symId, 'diff', fromMs, reason);
      this.sink.gapClose(this.symId, 'diff', fromMs, this.diffGapFrom);
    }
    if (!this.diffPaused) this.needResume = true;
    this.block = [];
  }

  get isDiffPaused(): boolean {
    return this.diffPaused;
  }

  setMinutePaused(paused: boolean, reason: string): void {
    if (paused === this.minutePaused) return;
    const t = this.sync.lastT || this.now();
    this.minutePaused = paused;
    if (paused) {
      this.minuteGapFrom = t;
      this.sink.gapOpen(this.symId, '1m', t, reason);
    } else if (this.minuteGapFrom !== null) {
      this.sink.gapClose(this.symId, '1m', this.minuteGapFrom, t);
      this.minuteGapFrom = null;
    }
  }

  get isMinutePaused(): boolean {
    return this.minutePaused;
  }

  /** Vom Writer gemeldet: Minutenwerte verworfen (Rückstau). */
  minuteDropped(fromMs: number, toMs: number, reason: string): void {
    this.sink.gapOpen(this.symId, '1m', fromMs, reason);
    this.sink.gapClose(this.symId, '1m', fromMs, toMs);
  }

  /** REST-Schnappschuss für die Synchronisation. */
  snapshot(s: DepthSnapshot | null): void {
    this.sync.snapshot(s);
  }

  /** Sauberes Beenden: Block schreiben, Teilminute ausgeben, Lücke ab Stopp. */
  stop(reason: string): void {
    const t = this.sync.lastT;
    this.flushBlock();
    if (this.sync.state === 'synced') {
      this.agg.invalidate(t);
      this.agg.flush();
      if (this.bookGapFrom === null) {
        this.bookGapFrom = t;
        this.sink.gapOpen(this.symId, 'book', t, reason, { lastU: this.sync.lastU });
      }
    } else {
      this.agg.flush();
    }
    if (this.diffGapFrom !== null) {
      this.sink.gapClose(this.symId, 'diff', this.diffGapFrom, t || this.now());
      this.diffGapFrom = null;
    }
    if (this.minuteGapFrom !== null) {
      this.sink.gapClose(this.symId, '1m', this.minuteGapFrom, t || this.now());
      this.minuteGapFrom = null;
    }
  }
}
