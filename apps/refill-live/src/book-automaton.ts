// Buch-Automat der Live-Erkennung (docs/KONZEPT-REFILL-LIVE.md §3.2): Push-Fassung des Buchstroms der Nachrechnung
// (apps/refill/src/book-source.ts `bookEvents`, unverändert) für Daten, die stückweise sichtbar werden.
//
// Eingabe: je Lesung (eine REPEATABLE-READ-Transaktion bzw. ein Wiedergabeschritt) die neu sichtbaren Blöcke (in
// Schreibreihenfolge = ts, u_first), Schnappschüsse und Lücken. Ausgabe: dieselbe Ereignisfolge wie `bookEvents`
// über `emit`. Die Entscheidungen (Ordnung nach u, Probe, Neuaufsetzen, Lücken) sind Zeile für Zeile dieselben wie
// in book-source.ts; abweichen kann die Folge nur, wenn ein Datensatz sichtbar wird, nachdem schon Nachrichten mit
// größerem u verarbeitet sind:
//   - späte REST-Probe (u = L): wird mit einer Rückschau (Protokoll + Zwischenstände, LOOKBACK_MS) an Position L
//     ausgewertet – bestanden: wie im Batch (kein Ereignis, nur lastGood); abweichend: Lücke [lastGood, jetzt] und
//     ungültig ab jetzt (Batch: ab L); älter als die Rückschau: Lücke `probe_late`;
//   - späte Lücke ohne lastU (z. B. window_mismatch, Beginn in der Vergangenheit): wird beim nächsten Ereignis
//     eingeordnet; die Engine führt sie als nachträgliche Lücke (pastGaps). Bereits abgeschlossene Episoden im
//     Zeitraum kennzeichnet der Aufrufer nach (Widerruf, `onLateGap`);
//   - später Schnappschuss anderer Art: nicht verwendet, Lücke `snap_late` (sollte bei einer Lesung je Transaktion
//     nie vorkommen, gezählt).
import {
  unpackBook,
  decodeBookBlock,
  WindowedBook,
  type BookMsg,
  type BookSnapshot,
  type Level,
} from '@orderflow/core';
import type { RefillBookEvent } from '@orderflow/core/refill';
import {
  lazySnap,
  type BookSourceStats,
  type GapIn,
  type SnapIn,
} from '../../refill/src/book-source.ts';

/** Rückschau für späte Proben (Konzept §3.2 Nr. 3). */
export const LOOKBACK_MS = 120_000;
/** Abstand der Zwischenstände der Rückschau (ein Zwischenstand = Kopie des gefensterten Buchs) */
const CHECKPOINT_MS = 20_000;

export interface DiffIn {
  ts: number;
  uFirst: number;
  uLast: number;
  tLast: number;
  /** gepackt (wie book_diff.data) */
  data: Uint8Array;
}

export interface SnapRowIn {
  ts: number;
  u: number;
  kind: string;
  /** gepackt (wie book_snap.data) */
  data: Uint8Array;
}

export interface GapRowIn {
  stream: string;
  from: number;
  to: number | null;
  reason: string;
  lastU: number | null;
}

/** Neu sichtbare Zeilen einer Lesung (eine Transaktion). */
export interface BookRows {
  diffs: DiffIn[];
  snaps: SnapRowIn[];
  gaps: GapRowIn[];
}

/** Dekodierter Block (einmal je Symbol dekodiert, von allen Tages-Automaten geteilt). */
export interface DecodedBlock {
  ts: number;
  msgs: BookMsg[];
}

export function decodeDiff(d: DiffIn): DecodedBlock {
  return { ts: d.ts, msgs: decodeBookBlock(unpackBook(d.data)) };
}

export interface LiveBookStats {
  lateRestChecked: number;
  lateRestMismatches: number;
  probeLate: number;
  lateSnaps: number;
  dupSnaps: number;
  dupBlocks: number;
  lateGaps: number;
  /** größte Verspätung einer Probe (Buch-T der zuletzt verarbeiteten Nachricht − T der Probe) */
  maxRestLateMs: number;
  journalMax: number;
  checkpoints: number;
}

export function newLiveBookStats(): LiveBookStats {
  return {
    lateRestChecked: 0,
    lateRestMismatches: 0,
    probeLate: 0,
    lateSnaps: 0,
    dupSnaps: 0,
    dupBlocks: 0,
    lateGaps: 0,
    maxRestLateMs: 0,
    journalMax: 0,
    checkpoints: 0,
  };
}

interface Due {
  u: number;
  o: number; // 0 = Schnappschuss, 1 = Lücke
  seq: number;
  ts: number;
  kind: string;
  s?: SnapIn;
  g?: GapIn;
  /** erst sichtbar, nachdem der Batch ihn schon eingeordnet hätte */
  late?: boolean;
}

/** Protokolleintrag der Rückschau: Zustandsänderungen in Verarbeitungsreihenfolge. */
type Op =
  | { k: 'msg'; u: number; T: number; m: BookMsg; applied: boolean; prevU: number }
  | { k: 'reset'; u: number; T: number; snap: BookSnapshot }
  | { k: 'invalid'; u: number; T: number }
  | { k: 'good'; u: number; T: number; lastGood: number }
  /** Beginn der Fälligkeitsprüfung vor der Nachricht mit diesem u (Grenze für Zwischenstände) */
  | { k: 'flush'; u: number; T: number };

interface Checkpoint {
  /** Index in `journal` (Zustand vor diesem Eintrag) */
  at: number;
  T: number;
  snap: BookSnapshot;
  valid: boolean;
  prevU: number;
  lastGood: number;
}

const lkey = (l: Level) => l.px * 2 + l.side;

/** wie diffLevels in book-source.ts */
function diffLevels(a: Level[], b: Level[], keep: (l: Level) => boolean, excluded?: Set<number>) {
  const ma = new Map<number, number>();
  for (const l of a) if (keep(l) && !excluded?.has(lkey(l))) ma.set(lkey(l), l.q);
  const mb = new Map<number, number>();
  for (const l of b) if (keep(l) && !excluded?.has(lkey(l))) mb.set(lkey(l), l.q);
  let n = 0;
  for (const [k, q] of ma) if (mb.get(k) !== q) n++;
  for (const k of mb.keys()) if (!ma.has(k)) n++;
  return { n, compared: Math.max(ma.size, mb.size) };
}

export interface LiveBookOptions {
  /** Datenfenster wie bookEvents(store, from, to): Start am Schnappschuss ≤ from */
  from: number;
  to: number;
  /** Startschnappschuss (wie store.snapBefore(from)); null = ohne Startpunkt */
  start: SnapRowIn | null;
  stats: BookSourceStats;
  live?: LiveBookStats;
  emit: (ev: RefillBookEvent) => void;
  lookbackMs?: number;
  /** Lücke mit Beginn in der Vergangenheit, die der Batch früher gesehen hätte (Widerruf ausgegebener Zeilen) */
  onLateGap?: (from: number, to: number, reason: string) => void;
}

export class LiveBook {
  readonly from: number;
  readonly to: number;
  readonly t0: number;
  readonly baseU: number;
  readonly stats: BookSourceStats;
  readonly live: LiveBookStats;
  private readonly emitFn: (ev: RefillBookEvent) => void;
  private readonly onLateGap: (from: number, to: number, reason: string) => void;
  private readonly lookbackMs: number;
  private readonly ver = new WindowedBook();
  private valid = false;
  private prevU = -1;
  private skipToU = -1;
  private first = true;
  private lastGood = -Infinity;
  private seq = 0;
  private snapQ: Due[] = [];
  private pendingGaps: Due[] = [];
  private readonly seenGaps = new Set<string>();
  private readonly seenSnapKeys = new Map<string, number>();
  private readonly seenBlockKeys = new Map<string, number>();
  private readonly out: RefillBookEvent[] = [];
  /** u bzw. T der zuletzt in die Fälligkeitsprüfung gegangenen Nachricht */
  private maxSeenU = -Infinity;
  private curT = -Infinity;
  private journal: Op[] = [];
  private checkpoints: Checkpoint[] = [];
  private lastCheckpointT = -Infinity;
  /** Sortierschlüssel u des gerade behandelten fälligen Eintrags (für das Protokoll) */
  private dueU = -1;

  constructor(o: LiveBookOptions) {
    this.from = o.from;
    this.to = o.to;
    this.stats = o.stats;
    this.live = o.live ?? newLiveBookStats();
    this.emitFn = o.emit;
    this.onLateGap = o.onLateGap ?? (() => {});
    this.lookbackMs = o.lookbackMs ?? LOOKBACK_MS;
    const start = o.start ? lazySnap(o.start.kind, o.start.u, o.start.data) : null;
    this.t0 = start ? start.snap.T : o.from;
    this.baseU = start ? start.snap.u : -1;
    if (start) {
      // Startpunkt der Nachrechnung (auch periodic/check: vollständiger Stand des Fensters); keine Lücke
      this.doReset(start, false);
      this.first = false;
    }
    this.drainOut();
  }

  /** Blöcke vor t0 − 60 s liest die Nachrechnung nicht (book-source: firstBlockFrom). */
  get firstBlockFrom(): number {
    return this.t0 - 60_000;
  }

  // ------------------------------------------------------------------------------------------ Eingabe

  /** Neu sichtbare Schnappschüsse und Lücken (vor den Blöcken derselben Lesung aufrufen). */
  addMeta(snaps: readonly SnapRowIn[], gaps: readonly GapRowIn[]): void {
    for (const r of snaps) {
      if (r.ts < this.t0 || r.ts >= this.to || r.u <= this.baseU) continue;
      // Entdopplung (zweite Sicherung neben dem Leseprotokoll): dieselbe Zeile zweimal geliefert
      const sk = `${r.ts}|${r.u}|${r.kind}`;
      if (this.seenSnapKeys.has(sk)) {
        this.live.dupSnaps++;
        continue;
      }
      this.seenSnapKeys.set(sk, r.ts);
      const s = lazySnap(r.kind, r.u, r.data);
      if (r.u < this.maxSeenU) {
        // schon überholt: REST-Probe mit Rückschau, alles andere ist ein Fehler der Lesereihenfolge
        if (r.kind === 'rest') this.lateRest(s);
        else this.lateSnap(s);
        continue;
      }
      this.snapQ.push({ u: r.u, o: 0, seq: this.seq++, ts: r.ts, kind: r.kind, s });
    }
    // Ordnung wie die Nachrechnung: nach u, bei gleichem u nach ts (Stundenstücke nach ts, darin nach u, ts)
    this.snapQ.sort(
      (a, b) => a.u - b.u || a.ts - b.ts || a.kind.localeCompare(b.kind) || a.seq - b.seq,
    );
    for (const g of gaps) {
      // Filter wie bookEvents (store.gaps(t0, to) und Stream/Startbedingung)
      if (!(g.from < this.to && (g.to === null || g.to >= this.t0))) continue;
      if (!(g.stream === 'book' || g.stream === 'diff')) continue;
      if (!(g.lastU !== null ? g.lastU >= this.baseU : g.from >= this.t0)) continue;
      // window_mismatch braucht das Ende (offen + geschlossen schreibt der Recorder zusammen); sonst zählt der Beginn
      if (g.stream === 'diff' && g.reason === 'window_mismatch' && g.to === null) continue;
      const key = `${g.stream}|${g.from}`;
      if (this.seenGaps.has(key)) continue;
      this.seenGaps.add(key);
      const gi: GapIn = {
        stream: g.stream,
        from: g.from,
        to: g.to,
        reason: g.reason,
        lastU: g.lastU,
      };
      const late = gi.lastU !== null ? gi.lastU < this.maxSeenU : gi.from < this.curT;
      if (late) this.live.lateGaps++;
      this.pendingGaps.push({
        u: gi.lastU ?? -1,
        o: 1,
        seq: this.seq++,
        ts: gi.from,
        kind: '',
        g: gi,
        late,
      });
    }
  }

  /** Neu sichtbare Blöcke in Schreibreihenfolge (ts, u_first). */
  addBlocks(blocks: readonly DecodedBlock[]): void {
    for (const b of blocks) {
      if (b.ts < this.firstBlockFrom || b.ts >= this.to) continue;
      const bk = `${b.ts}|${b.msgs[0]?.u}`;
      if (this.seenBlockKeys.has(bk)) {
        this.live.dupBlocks++;
        continue;
      }
      this.seenBlockKeys.set(bk, b.ts);
      for (const m of b.msgs) this.message(m);
    }
    // Entdopplungsmengen auf 30 min begrenzen
    if (this.seenBlockKeys.size > 2_000 || this.seenSnapKeys.size > 2_000) {
      const cut = this.curT - 30 * 60_000;
      for (const [k, ts] of this.seenBlockKeys) if (ts < cut) this.seenBlockKeys.delete(k);
      for (const [k, ts] of this.seenSnapKeys) if (ts < cut) this.seenSnapKeys.delete(k);
    }
  }

  /** Eine Lesung: erst Schnappschüsse/Lücken, dann Blöcke. */
  ingest(snaps: readonly SnapRowIn[], gaps: readonly GapRowIn[], blocks: readonly DecodedBlock[]) {
    this.addMeta(snaps, gaps);
    this.addBlocks(blocks);
  }

  /** Letztes verarbeitetes Buch-T (für Wasserstand und Lebenszeichen). */
  get lastT(): number {
    return this.curT;
  }

  // ------------------------------------------------------------------------------------------ Kern (wie bookEvents)

  private emit(ev: RefillBookEvent): void {
    this.out.push(ev);
  }

  private drainOut(): void {
    for (const e of this.out.splice(0)) this.emitFn(e);
  }

  private bad(T: number, reason: string, to = T): void {
    const from = Number.isFinite(this.lastGood) ? this.lastGood : T;
    this.stats.badRanges.push({ from, to, reason });
    this.emit({ k: 'gap', from, to, reason, book: true });
  }

  private setGood(T: number): void {
    this.lastGood = T;
    this.stats.lastGoodT = T;
    this.journal.push({ k: 'good', u: this.dueU, T, lastGood: T });
  }

  private doReset(s: SnapIn, gap: boolean): void {
    this.ver.load(s.snap);
    this.valid = true;
    this.prevU = s.snap.u;
    this.skipToU = s.snap.u;
    this.stats.resets++;
    this.stats.firstT ??= s.snap.T;
    this.lastGood = s.snap.T;
    this.stats.lastGoodT = this.lastGood;
    this.emit({ k: 'reset', snap: s.snap, gap });
    this.journal.push({ k: 'reset', u: s.snap.u, T: s.snap.T, snap: s.snap });
  }

  private invalidate(T: number, reason: string): void {
    this.valid = false;
    this.stats.invalidations++;
    this.emit({ k: 'invalid', T, reason });
    this.journal.push({ k: 'invalid', u: this.dueU, T });
  }

  private handleSnap(s: SnapIn, next: BookMsg | null): void {
    const k = s.kind;
    if (k === 'rest') {
      if (!this.valid) {
        this.stats.restSkipped++;
        return;
      }
      let excluded: Set<number> | undefined;
      if (this.prevU < s.snap.u) {
        if (!next) {
          this.stats.restSkipped++;
          return;
        }
        excluded = new Set(next.diffs.map(lkey));
      }
      const r = this.compareRest(this.ver, s, excluded);
      this.stats.restChecked++;
      this.stats.restLevels += r.compared;
      if (r.n) {
        this.stats.restMismatches++;
        if (this.stats.examples.length < 10)
          this.stats.examples.push({ rest: s.snap.u, T: s.snap.T, diff: r.n });
        this.bad(s.snap.T, 'rest_mismatch');
        this.invalidate(s.snap.T, 'rest_mismatch');
      } else this.setGood(s.snap.T);
      return;
    }
    if (k === 'start' || k === 'sync' || k === 'resume' || !this.valid) {
      this.doReset(s, !this.first);
      this.first = false;
      return;
    }
    this.stats.snapshotsChecked++;
    const r = diffLevels(this.ver.levels(), s.snap.levels, () => true);
    const winOk =
      this.ver.window.lo === s.snap.window.lo && this.ver.window.hi === s.snap.window.hi;
    if (r.n || !winOk) {
      this.stats.snapshotMismatches++;
      if (this.stats.examples.length < 10)
        this.stats.examples.push({ snap: s.snap.u, kind: k, T: s.snap.T, diff: r.n, winOk });
      this.bad(s.snap.T, 'snapshot_mismatch');
      this.emit({ k: 'invalid', T: s.snap.T, reason: 'snapshot_mismatch' });
      this.journal.push({ k: 'invalid', u: this.dueU, T: s.snap.T });
      this.doReset(s, true);
      return;
    }
    this.setGood(s.snap.T);
    this.emit({ k: 'coverage', T: s.snap.T, coverage: s.snap.coverage });
  }

  private compareRest(ver: WindowedBook, s: SnapIn, excluded: Set<number> | undefined) {
    const lo = Math.max(ver.window.lo, s.snap.window.lo);
    const hi = Math.min(ver.window.hi, s.snap.window.hi);
    const c = s.snap.coverage;
    const keep = (l: Level) =>
      l.px >= lo && l.px <= hi && (l.side === 1 ? l.px >= c.bidLo : l.px <= c.askHi);
    return diffLevels(ver.levels(), s.snap.levels, keep, excluded);
  }

  private handleGap(g: GapIn, late = false): void {
    if (g.stream === 'diff' && g.reason === 'window_mismatch') {
      if (late) this.onLateGap(g.from, g.to ?? Infinity, 'window_mismatch');
      this.emit({
        k: 'gap',
        from: g.from,
        to: g.to ?? Infinity,
        reason: 'window_mismatch',
        book: true,
      });
      return;
    }
    if (this.valid) {
      // spät gesehene Lücke (Beginn liegt hinter dem Verarbeiteten): schon ausgegebene Zeilen widerrufen
      if (late) this.onLateGap(g.from, Math.max(this.curT, g.from), `${g.stream}:${g.reason}`);
      this.valid = false;
      this.stats.invalidations++;
      this.emit({ k: 'invalid', T: g.from, reason: `${g.stream}:${g.reason}` });
      this.journal.push({ k: 'invalid', u: this.dueU, T: g.from });
    }
  }

  private flushBefore(m: BookMsg): void {
    const due: Due[] = [];
    while (this.snapQ.length && this.snapQ[0]!.u < m.u) due.push(this.snapQ.shift()!);
    const keepG: Due[] = [];
    for (const g of this.pendingGaps) {
      const isDue = g.g!.lastU !== null ? g.g!.lastU < m.u : g.g!.from < m.T;
      if (isDue) due.push(g.g!.lastU !== null ? g : { ...g, u: this.prevU });
      else keepG.push(g);
    }
    this.pendingGaps = keepG;
    due.sort((a, b) => a.u - b.u || a.o - b.o || a.seq - b.seq);
    for (const x of due) {
      this.dueU = x.u;
      if (x.o === 0) this.handleSnap(x.s!, m);
      else this.handleGap(x.g!, x.late);
    }
  }

  /** Ende des Leseraums (wie flushBefore(null) am Ende von bookEvents): alles Übrige einordnen. */
  end(): void {
    const due: Due[] = [...this.snapQ];
    this.snapQ = [];
    for (const g of this.pendingGaps) due.push(g.g!.lastU !== null ? g : { ...g, u: this.prevU });
    this.pendingGaps = [];
    due.sort((a, b) => a.u - b.u || a.o - b.o || a.seq - b.seq);
    for (const x of due) {
      this.dueU = x.u;
      if (x.o === 0) this.handleSnap(x.s!, null);
      else this.handleGap(x.g!, x.late);
    }
    this.drainOut();
  }

  private message(m: BookMsg): void {
    if (m.T >= this.to) return;
    this.maybeCheckpoint(m.T);
    this.journal.push({ k: 'flush', u: m.u, T: m.T });
    this.flushBefore(m);
    this.maxSeenU = Math.max(this.maxSeenU, m.u);
    this.curT = Math.max(this.curT, m.T);
    this.drainOut();
    const prevU0 = this.prevU;
    if (m.u <= this.skipToU) {
      this.journal.push({ k: 'msg', u: m.u, T: m.T, m, applied: false, prevU: prevU0 });
      return;
    }
    if (!this.valid) {
      this.stats.orphanMsgs++;
      this.journal.push({ k: 'msg', u: m.u, T: m.T, m, applied: false, prevU: prevU0 });
      return;
    }
    if (m.aux) this.stats.aux++;
    else {
      this.stats.msgs++;
      if (m.pu === this.prevU) this.stats.chainOk++;
      else if (m.pu < this.prevU && m.u > this.prevU) this.stats.chainOverlap++;
      else if (m.pu > this.prevU) {
        this.stats.undetectedGaps++;
        if (this.stats.examples.length < 10)
          this.stats.examples.push({ undetected: m.u, pu: m.pu, prevU: this.prevU, T: m.T });
        this.valid = false;
        this.journal.push({ k: 'msg', u: m.u, T: m.T, m, applied: false, prevU: prevU0 });
        this.journal.push({ k: 'invalid', u: m.u, T: m.T });
        this.emitFn({ k: 'invalid', T: m.T, reason: 'undetected_gap' });
        return;
      }
      this.prevU = m.u;
    }
    this.ver.apply(m);
    this.stats.lastT = m.T;
    this.journal.push({ k: 'msg', u: m.u, T: m.T, m, applied: true, prevU: prevU0 });
    this.emitFn({ k: 'msg', m });
  }

  // ------------------------------------------------------------------------------------------ Rückschau

  private maybeCheckpoint(T: number): void {
    if (T - this.lastCheckpointT < CHECKPOINT_MS) return;
    this.lastCheckpointT = T;
    this.checkpoints.push({
      at: this.journal.length,
      T,
      snap: this.ver.snapshot(T, this.prevU, { bidLo: 0, askHi: 0 }),
      valid: this.valid,
      prevU: this.prevU,
      lastGood: this.lastGood,
    });
    this.live.checkpoints++;
    // älter als die Rückschau: Zwischenstände und Protokoll kürzen (mindestens ein Zwischenstand davor bleibt)
    const cut = T - this.lookbackMs - CHECKPOINT_MS - 5_000;
    let i = 0;
    while (i + 1 < this.checkpoints.length && this.checkpoints[i + 1]!.T < cut) i++;
    if (i > 0) {
      const drop = this.checkpoints[i]!.at;
      this.checkpoints = this.checkpoints.slice(i);
      this.journal = this.journal.slice(drop);
      for (const c of this.checkpoints) c.at -= drop;
    }
    this.live.journalMax = Math.max(this.live.journalMax, this.journal.length);
  }

  /** REST-Probe, die erst nach Nachrichten mit u > L sichtbar wurde: an Position L auswerten. */
  private lateRest(s: SnapIn): void {
    const L = s.snap.u;
    this.live.maxRestLateMs = Math.max(this.live.maxRestLateMs, this.curT - s.snap.T);
    // erste verarbeitete Nachricht mit u > L und Beginn ihrer Fälligkeitsprüfung
    let nextIdx = -1;
    let flushIdx = -1;
    for (let i = 0; i < this.journal.length; i++) {
      const op = this.journal[i]!;
      if (op.k === 'flush' && op.u > L) {
        flushIdx = i;
        for (let j = i + 1; j < this.journal.length; j++)
          if (this.journal[j]!.k === 'msg') {
            nextIdx = j;
            break;
          }
        break;
      }
    }
    const cp = [...this.checkpoints].reverse().find((c) => flushIdx >= 0 && c.at <= flushIdx);
    if (flushIdx < 0 || nextIdx < 0 || !cp || s.snap.T < this.curT - this.lookbackMs) {
      // außerhalb der Rückschau: keine Aussage über das Buch seit der Probe
      this.live.probeLate++;
      this.emitFn({ k: 'gap', from: s.snap.T, to: this.curT, reason: 'probe_late', book: true });
      this.onLateGap(s.snap.T, this.curT, 'probe_late');
      return;
    }
    // Zustand an Position L nachbauen: Zwischenstand + Protokoll bis vor die Nachricht `next`, ohne Einträge der
    // Fälligkeitsprüfung mit u > L (die stehen im Batch nach der Probe)
    const ver = new WindowedBook();
    ver.load(cp.snap);
    let valid = cp.valid;
    let prevU = cp.prevU;
    let lastGood = cp.lastGood;
    for (let i = cp.at; i < nextIdx; i++) {
      const op = this.journal[i]!;
      if (i > flushIdx && op.u > L) continue;
      if (op.k === 'msg') {
        if (op.applied) {
          ver.apply(op.m);
          if (!op.m.aux) prevU = op.m.u;
        }
      } else if (op.k === 'reset') {
        ver.load(op.snap);
        valid = true;
        prevU = op.snap.u;
        lastGood = op.snap.T;
      } else if (op.k === 'invalid') valid = false;
      else if (op.k === 'good') lastGood = op.lastGood;
    }
    const next = (this.journal[nextIdx] as Extract<Op, { k: 'msg' }>).m;
    this.live.lateRestChecked++;
    if (!valid) {
      this.stats.restSkipped++;
      return;
    }
    let excluded: Set<number> | undefined;
    if (prevU < L) excluded = new Set(next.diffs.map(lkey));
    const r = this.compareRest(ver, s, excluded);
    this.stats.restChecked++;
    this.stats.restLevels += r.compared;
    if (!r.n) {
      // bestanden: lastGood nur, wenn es seither nicht neu gesetzt wurde
      let laterGood = false;
      for (let i = flushIdx + 1; i < this.journal.length; i++) {
        const op = this.journal[i]!;
        if ((op.k === 'good' || op.k === 'reset') && (i > nextIdx || op.u > L)) laterGood = true;
      }
      if (!laterGood) {
        this.lastGood = s.snap.T;
        this.stats.lastGoodT = s.snap.T;
      }
      return;
    }
    // abweichend: Batch kennzeichnet [lastGood, T(L)] und verwirft ab L; live wurde bis jetzt mit diesem Buch
    // gerechnet → Lücke bis jetzt, ungültig ab jetzt (bis zum nächsten Schnappschuss)
    this.stats.restMismatches++;
    this.live.lateRestMismatches++;
    if (this.stats.examples.length < 10)
      this.stats.examples.push({ rest: L, T: s.snap.T, diff: r.n, late: true });
    const from = Number.isFinite(lastGood) ? lastGood : s.snap.T;
    const to = Math.max(this.curT, s.snap.T);
    this.stats.badRanges.push({ from, to, reason: 'rest_mismatch' });
    this.emitFn({ k: 'gap', from, to, reason: 'rest_mismatch', book: true });
    this.onLateGap(from, to, 'rest_mismatch_late');
    if (this.valid) {
      this.valid = false;
      this.stats.invalidations++;
      this.journal.push({ k: 'invalid', u: this.prevU, T: to });
      this.emitFn({ k: 'invalid', T: to, reason: 'rest_mismatch' });
    }
  }

  private lateSnap(s: SnapIn): void {
    this.live.lateSnaps++;
    const to = Math.max(this.curT, s.snap.T);
    this.emitFn({ k: 'gap', from: s.snap.T, to, reason: 'snap_late', book: true });
    this.onLateGap(s.snap.T, to, 'snap_late');
  }
}
