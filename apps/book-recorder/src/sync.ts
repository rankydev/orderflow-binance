// Lokales Orderbuch je Symbol nach der offiziellen Anleitung „How to manage a local order book
// correctly" (Binance USDⓈ-M, geprüft 2026-11-29):
//   1. Stream öffnen, Ereignisse puffern  2. REST-Schnappschuss /fapi/v1/depth?limit=1000 holen
//   3. Ereignisse mit u < lastUpdateId verwerfen  4. erstes Ereignis: U ≤ lastUpdateId ≤ u
//   5. danach pu == u des vorigen Ereignisses, sonst neu ab 2  6. Mengen absolut, 0 = Stufe löschen
//   (das Löschen einer unbekannten Stufe ist normal).
// Erweiterung für den Verbindungswechsel (zwei Verbindungen, deren 100-ms-Bündel verschieden
// geschnitten sein können): ein Ereignis mit pu < lastU < u ist ebenfalls exakt anwendbar – es
// enthält alle Änderungen in (pu, u] ⊇ (lastU, u] mit ihrem Endstand (Mengen absolut); gezählt als
// `overlapApplied`. u ≤ lastU = Duplikat (zweite Verbindung). pu > lastU = Lücke → neu
// synchronisieren. Rein, ohne I/O (Zeit und Schnappschuss-Anforderung über Rückrufe).
import { ASK, BID, BookSide, NO_COVERAGE, type Coverage, type Level } from '@orderflow/core';

export interface DepthEvent {
  /** Ereigniszeit E und Matching-Engine-Zeit T (ms). */
  E: number;
  T: number;
  U: number;
  u: number;
  pu: number;
  levels: Level[];
}

export interface DepthSnapshot {
  lastUpdateId: number;
  T: number;
  bids: Level[];
  asks: Level[];
}

export type SyncState = 'down' | 'waiting' | 'synced';

export interface CheckResult {
  status: 'pass' | 'fail' | 'skipped';
  reason?: string;
  L: number;
  compared: number;
  mismatches: { side: number; px: number; ours: number; theirs: number }[];
  /** im Schnappschuss, außerhalb des bisher vollständigen Bereichs: übernommen */
  learned: number;
  coverageBefore: Coverage;
  coverageAfter: Coverage;
  /** übernommene Stufen (Schlüssel px · 2 + side − 1) – nur sie dürfen das Fenster ändern */
  learnedKeys?: Set<number>;
  /** der REST-Schnappschuss und der verglichene Bereich (Gebote ≥ bidLo, Angebote ≤ askHi) */
  rest?: DepthSnapshot;
  region?: Coverage;
}

/**
 * Reichweite eines REST-Schnappschusses in Bp: Abstand seiner Mitte (bestes Gebot/Angebot) zur näheren äußersten
 * Stufe. null ohne Gebote oder Angebote.
 */
export function snapshotReachBp(s: DepthSnapshot): number | null {
  let bb = -Infinity;
  let lo = Infinity;
  let ba = Infinity;
  let hi = -Infinity;
  for (const l of s.bids) {
    if (l.px > bb) bb = l.px;
    if (l.px < lo) lo = l.px;
  }
  for (const l of s.asks) {
    if (l.px < ba) ba = l.px;
    if (l.px > hi) hi = l.px;
  }
  if (!Number.isFinite(bb) || !Number.isFinite(ba)) return null;
  const mid = (bb + ba) / 2;
  if (!(mid > 0)) return null;
  return (Math.min(mid - lo, hi - mid) * 10_000) / mid;
}

/** Schlüssel einer Stufe (Seite, Preis) – wie in den Prüfungen. */
export const levelKey = (side: number, px: number): number => px * 2 + side - 1;

export interface SyncHooks {
  /** Schnappschuss anfordern (asynchron; Ergebnis über snapshot()). */
  requestSnapshot(reason: string): void;
  /** Buch ist (wieder) synchron: erstes Ereignis nach dem Schnappschuss ist angewandt. */
  onSynced(ev: DepthEvent, L: number): void;
  /** Ereignis auf das volle Buch angewandt (synchron). */
  onApplied(ev: DepthEvent): void;
  /** Buch nicht mehr synchron; lastT = T des letzten angewandten Ereignisses. */
  onLost(reason: string, lastT: number, detail: Record<string, unknown>): void;
  /** Ergebnis einer Selbstprüfung (nach dem Anwenden des passenden Ereignisses). */
  onCheck?(r: CheckResult): void;
  /**
   * Ende eines Schritts (Ereignis angewandt, ggf. Prüfung ausgewertet): Ort für periodische
   * Schnappschüsse. Reihenfolge im Strom je u: Nachricht → Hilfsdatensatz → Schnappschüsse.
   */
  afterStep?(): void;
}

export interface SyncStats {
  events: number;
  applied: number;
  duplicates: number;
  stale: number;
  overlapApplied: number;
  gaps: number;
  resyncs: number;
  staleSnapshots: number;
  bufferOverflows: number;
  checksPassed: number;
  checksFailed: number;
  checksSkipped: number;
  learnedLevels: number;
  prunedLevels: number;
}

interface Undo {
  U: number;
  u: number;
  pu: number;
  /** je Änderung: side, px, Menge davor */
  side: Uint8Array;
  px: Float64Array;
  prev: Float64Array;
}

export interface BookSyncOptions {
  /** höchstens so viele gepufferte Ereignisse beim Warten auf den Schnappschuss (Standard 600 ≈ 60 s). */
  maxBuffer?: number;
  /** Ereignisse für die Selbstprüfung behalten (Standard 300 ≈ 30 s). */
  undoDepth?: number;
}

export class BookSync {
  readonly bids = new BookSide();
  readonly asks = new BookSide();
  state: SyncState = 'down';
  lastU = 0;
  lastT = 0;
  lastE = 0;
  coverage: Coverage = { ...NO_COVERAGE };
  /**
   * Reichweite des zuletzt übernommenen REST-Schnappschusses (Synchronisation oder bestandene Prüfung): Abstand
   * seiner Mitte zur näheren äußersten Stufe in Bp – so weit kann eine Prüfung den Bereich höchstens tragen.
   * null = unbekannt.
   */
  snapReachBp: number | null = null;
  readonly stats: SyncStats = {
    events: 0,
    applied: 0,
    duplicates: 0,
    stale: 0,
    overlapApplied: 0,
    gaps: 0,
    resyncs: 0,
    staleSnapshots: 0,
    bufferOverflows: 0,
    checksPassed: 0,
    checksFailed: 0,
    checksSkipped: 0,
    learnedLevels: 0,
    prunedLevels: 0,
  };
  private buffer: DepthEvent[] = [];
  private pending: DepthSnapshot | null = null;
  private requested = false;
  private readonly undo: Undo[] = [];
  private pendingCheck: DepthSnapshot | null = null;
  private readonly hooks: SyncHooks;
  private readonly maxBuffer: number;
  private readonly undoDepth: number;

  constructor(hooks: SyncHooks, o: BookSyncOptions = {}) {
    this.hooks = hooks;
    this.maxBuffer = o.maxBuffer ?? 600;
    this.undoDepth = o.undoDepth ?? 300;
  }

  side(s: number): BookSide {
    return s === BID ? this.bids : this.asks;
  }

  /** Verbindung steht (bzw. neu): puffern, Schnappschuss mit dem ersten Ereignis anfordern. */
  connected(): void {
    if (this.state !== 'down') return;
    this.toWaiting();
  }

  /** Verbindung weg: Buch ungültig. */
  disconnected(reason: string): void {
    if (this.state === 'synced') this.lose(reason, {});
    this.state = 'down';
    this.buffer = [];
    this.pending = null;
    this.requested = false;
  }

  /** Gezielt neu synchronisieren (z. B. nach fehlgeschlagener Selbstprüfung). */
  resync(reason: string, detail: Record<string, unknown> = {}): void {
    if (this.state === 'synced') this.lose(reason, detail);
    else if (this.state !== 'down') this.toWaiting();
  }

  private toWaiting(): void {
    this.state = 'waiting';
    this.buffer = [];
    this.pending = null;
    this.requested = false;
    this.pendingCheck = null;
  }

  private lose(reason: string, detail: Record<string, unknown>): void {
    this.stats.resyncs++;
    this.undo.length = 0;
    this.pendingCheck = null;
    this.bids.clear();
    this.asks.clear();
    this.coverage = { ...NO_COVERAGE };
    this.toWaiting();
    this.hooks.onLost(reason, this.lastT, { lastU: this.lastU, ...detail });
  }

  event(ev: DepthEvent): void {
    this.stats.events++;
    this.lastE = Math.max(this.lastE, ev.E);
    if (this.state === 'down') return;
    if (this.state === 'waiting') {
      this.buffer.push(ev);
      if (this.buffer.length > this.maxBuffer) {
        this.buffer.shift();
        this.stats.bufferOverflows++;
      }
      // ein noch nicht anwendbarer Schnappschuss (neuer als der Strom) wartet auf seine Ereignisse – kein zweiter
      if (!this.requested && !this.pending) {
        this.requested = true;
        this.hooks.requestSnapshot('sync');
      }
      if (this.pending) this.tryStart();
      return;
    }
    this.step(ev);
  }

  /** Ergebnis der Schnappschuss-Anforderung (null = fehlgeschlagen → erneut anfordern lassen). */
  snapshot(s: DepthSnapshot | null): void {
    if (this.state !== 'waiting') return;
    this.requested = false;
    if (!s) {
      if (this.buffer.length) {
        this.requested = true;
        this.hooks.requestSnapshot('retry');
      }
      return;
    }
    this.pending = s;
    this.tryStart();
  }

  private tryStart(): void {
    const s = this.pending!;
    const L = s.lastUpdateId;
    let i = 0;
    while (i < this.buffer.length && this.buffer[i]!.u < L) i++;
    if (i > 0) {
      this.stats.stale += i;
      this.buffer.splice(0, i);
    }
    if (!this.buffer.length) return; // auf das erste passende Ereignis warten
    const first = this.buffer[0]!;
    if (first.U > L) {
      // Schnappschuss älter als der gepufferte Strom: neu anfordern
      this.stats.staleSnapshots++;
      this.pending = null;
      this.requested = true;
      this.hooks.requestSnapshot('stale');
      return;
    }
    this.bids.clear();
    this.asks.clear();
    for (const l of s.bids) if (l.q > 0) this.bids.set(l.px, l.q);
    for (const l of s.asks) if (l.q > 0) this.asks.set(l.px, l.q);
    this.coverage = {
      bidLo: this.bids.min() ?? NO_COVERAGE.bidLo,
      askHi: this.asks.max() ?? NO_COVERAGE.askHi,
    };
    this.snapReachBp = snapshotReachBp(s);
    this.pending = null;
    this.undo.length = 0;
    this.lastU = L;
    this.applyRaw(first);
    this.state = 'synced';
    this.hooks.onSynced(first, L);
    const rest = this.buffer.slice(1);
    this.buffer = [];
    for (const ev of rest) {
      if (this.state !== 'synced') break;
      this.step(ev);
    }
  }

  private step(ev: DepthEvent): void {
    if (ev.u <= this.lastU) {
      this.stats.duplicates++;
      return;
    }
    if (ev.pu > this.lastU) {
      this.stats.gaps++;
      this.lose('sequence_gap', { pu: ev.pu, u: ev.u, U: ev.U });
      // dieses Ereignis ist das erste des neuen Puffers
      this.buffer.push(ev);
      this.requested = true;
      this.hooks.requestSnapshot('gap');
      return;
    }
    if (ev.pu < this.lastU) this.stats.overlapApplied++;
    this.applyRaw(ev);
    this.hooks.onApplied(ev);
    if (this.pendingCheck && this.lastU >= this.pendingCheck.lastUpdateId) {
      const s = this.pendingCheck;
      this.pendingCheck = null;
      this.runCheck(s);
    }
    if (this.state === 'synced') this.hooks.afterStep?.();
  }

  private applyRaw(ev: DepthEvent): void {
    const n = ev.levels.length;
    const un: Undo = {
      U: ev.U,
      u: ev.u,
      pu: ev.pu,
      side: new Uint8Array(n),
      px: new Float64Array(n),
      prev: new Float64Array(n),
    };
    for (let i = 0; i < n; i++) {
      const l = ev.levels[i]!;
      un.side[i] = l.side;
      un.px[i] = l.px;
      un.prev[i] = this.side(l.side).set(l.px, l.q);
    }
    this.undo.push(un);
    if (this.undo.length > this.undoDepth) this.undo.shift();
    this.lastU = ev.u;
    this.lastT = Math.max(this.lastT, ev.T);
    this.stats.applied++;
  }

  /**
   * Abstand der Mitte zum näheren Rand des vollständig bekannten Bereichs in Basispunkten (negativ = die Mitte
   * liegt schon außerhalb). null = nicht synchron. Fehlt eine Seite ganz, gilt −∞ (Bereich sicher verlassen).
   * Grundlage der Rand-Prüfung (OF_BOOK_EDGE_BP).
   */
  coverageMarginBp(): number | null {
    if (this.state !== 'synced') return null;
    const bb = this.bids.max();
    const ba = this.asks.min();
    if (bb === null || ba === null) return -Infinity;
    const mid = (bb + ba) / 2;
    if (!(mid > 0)) return -Infinity;
    return (Math.min(mid - this.coverage.bidLo, this.coverage.askHi - mid) * 10_000) / mid;
  }

  /**
   * Stufen weit außerhalb des Bandes [lo, hi] verwerfen (Speicher). Der vollständig bekannte
   * Bereich schrumpft entsprechend; die Synchronisation (pu-Kette) bleibt unberührt.
   */
  prune(lo: number, hi: number): number {
    const n = this.bids.retain(lo, Number.MAX_SAFE_INTEGER) + this.asks.retain(0, hi);
    this.coverage = {
      bidLo: Math.max(this.coverage.bidLo, lo),
      askHi: Math.min(this.coverage.askHi, hi),
    };
    this.stats.prunedLevels += n;
    return n;
  }

  /**
   * Selbstprüfung gegen einen REST-Schnappschuss (gleiche Update-ID L). Ausgewertet wird immer nach
   * dem nächsten angewandten Ereignis mit u ≥ L (der Rückgängig-Puffer hält die Werte bei L) – so
   * entstehen Hilfsdatensätze nur innerhalb eines Schritts, vor dessen Schnappschüssen.
   */
  check(s: DepthSnapshot): void {
    if (this.state !== 'synced') {
      this.report(s, 'skipped', 'not_synced');
      return;
    }
    if (this.pendingCheck) this.report(this.pendingCheck, 'skipped', 'superseded');
    this.pendingCheck = s;
  }

  private report(s: DepthSnapshot, status: CheckResult['status'], reason?: string): void {
    if (status === 'skipped') this.stats.checksSkipped++;
    this.hooks.onCheck?.({
      status,
      ...(reason ? { reason } : {}),
      L: s.lastUpdateId,
      compared: 0,
      mismatches: [],
      learned: 0,
      coverageBefore: { ...this.coverage },
      coverageAfter: { ...this.coverage },
    });
  }

  private runCheck(s: DepthSnapshot): void {
    const L = s.lastUpdateId;
    const idx = this.undo.findIndex((x) => x.u >= L);
    if (idx < 0 || this.undo[idx]!.pu >= L) {
      this.report(s, 'skipped', 'outside_undo');
      return;
    }
    const key = (side: number, px: number) => px * 2 + side - 1;
    const excluded = new Set<number>();
    const m = this.undo[idx]!;
    for (let i = 0; i < m.px.length; i++) excluded.add(key(m.side[i]!, m.px[i]!));
    const atL = new Map<number, number>(); // Wert bei L für danach geänderte Stufen
    for (let k = idx + 1; k < this.undo.length; k++) {
      const x = this.undo[k]!;
      for (let i = 0; i < x.px.length; i++) {
        const kk = key(x.side[i]!, x.px[i]!);
        if (!excluded.has(kk) && !atL.has(kk)) atL.set(kk, x.prev[i]!);
      }
    }
    const valueAtL = (side: number, px: number) => {
      const kk = key(side, px);
      return atL.has(kk) ? atL.get(kk)! : this.side(side).get(px);
    };
    const before = { ...this.coverage };
    const snapBidLo = s.bids.length
      ? Math.min(...s.bids.map((l) => l.px))
      : Number.MAX_SAFE_INTEGER;
    const snapAskHi = s.asks.length ? Math.max(...s.asks.map((l) => l.px)) : 0;
    const mismatches: CheckResult['mismatches'] = [];
    let compared = 0;
    const theirs = new Map<number, number>();
    for (const l of [...s.bids, ...s.asks]) theirs.set(key(l.side, l.px), l.q);
    const region: Coverage = {
      bidLo: Math.max(snapBidLo, before.bidLo),
      askHi: Math.min(snapAskHi, before.askHi),
    };
    const inRegion = (side: number, px: number) =>
      side === BID
        ? px >= Math.max(snapBidLo, before.bidLo)
        : px <= Math.min(snapAskHi, before.askHi);
    // 1. Schnappschuss-Stufen im geprüften Bereich
    for (const l of [...s.bids, ...s.asks]) {
      if (!inRegion(l.side, l.px) || excluded.has(key(l.side, l.px))) continue;
      compared++;
      const ours = valueAtL(l.side, l.px);
      if (ours !== l.q && mismatches.length < 1000)
        mismatches.push({ side: l.side, px: l.px, ours, theirs: l.q });
    }
    // 2. eigene Stufen (bei L) im geprüften Bereich, die der Schnappschuss nicht hat
    const ownAtL = new Map<number, [number, number, number]>();
    for (const [side, book] of [
      [BID, this.bids],
      [ASK, this.asks],
    ] as const) {
      const lo = side === BID ? Math.max(snapBidLo, before.bidLo) : 0;
      const hi = side === BID ? Number.MAX_SAFE_INTEGER : Math.min(snapAskHi, before.askHi);
      for (const [px] of book.range(lo, hi))
        ownAtL.set(key(side, px), [side, px, valueAtL(side, px)]);
    }
    for (const [kk, v] of atL) {
      const side = (kk % 2) + 1;
      const px = Math.floor(kk / 2);
      if (inRegion(side, px)) ownAtL.set(kk, [side, px, v]);
    }
    for (const [kk, [side, px, q]] of ownAtL) {
      if (excluded.has(kk) || q === 0 || theirs.has(kk)) continue;
      compared++;
      if (mismatches.length < 1000) mismatches.push({ side, px, ours: q, theirs: 0 });
    }
    if (mismatches.length) {
      this.stats.checksFailed++;
      const r: CheckResult = {
        status: 'fail',
        L,
        compared,
        mismatches,
        learned: 0,
        coverageBefore: before,
        coverageAfter: before,
        rest: s,
        region,
      };
      this.hooks.onCheck?.(r);
      this.resync('check_mismatch', {
        L,
        mismatches: mismatches.length,
        first: mismatches.slice(0, 5),
      });
      return;
    }
    // 3. Bereich erweitern: Stufen jenseits des bisher vollständigen Bereichs übernehmen, soweit sie
    //    seit L nicht geändert wurden (sonst ist der eigene Stand ohnehin der neuere, exakte)
    let learned = 0;
    const learnedKeys = new Set<number>();
    const fresh = (side: number, px: number) => {
      const kk = key(side, px);
      return !excluded.has(kk) && !atL.has(kk);
    };
    if (snapBidLo < before.bidLo) {
      for (const [px] of [...this.bids.range(snapBidLo, before.bidLo - 1)])
        if (fresh(BID, px) && !theirs.has(key(BID, px))) {
          this.bids.set(px, 0);
          learnedKeys.add(key(BID, px));
          learned++;
        }
      for (const l of s.bids)
        if (l.px < before.bidLo && fresh(BID, l.px) && this.bids.get(l.px) !== l.q) {
          this.bids.set(l.px, l.q);
          learnedKeys.add(key(BID, l.px));
          learned++;
        }
    }
    if (snapAskHi > before.askHi) {
      for (const [px] of [...this.asks.range(before.askHi + 1, snapAskHi)])
        if (fresh(ASK, px) && !theirs.has(key(ASK, px))) {
          this.asks.set(px, 0);
          learnedKeys.add(key(ASK, px));
          learned++;
        }
      for (const l of s.asks)
        if (l.px > before.askHi && fresh(ASK, l.px) && this.asks.get(l.px) !== l.q) {
          this.asks.set(l.px, l.q);
          learnedKeys.add(key(ASK, l.px));
          learned++;
        }
    }
    this.coverage = {
      bidLo: Math.min(before.bidLo, snapBidLo),
      askHi: Math.max(before.askHi, snapAskHi),
    };
    this.snapReachBp = snapshotReachBp(s);
    this.stats.checksPassed++;
    this.stats.learnedLevels += learned;
    this.hooks.onCheck?.({
      status: 'pass',
      L,
      compared,
      mismatches: [],
      learned,
      coverageBefore: before,
      coverageAfter: { ...this.coverage },
      learnedKeys,
      rest: s,
      region,
    });
  }
}
