// Rechenkern der geschätzten Liquidationszonen im Web Worker (Etappe B2c, KONZEPT §13.14). Ein Worker
// app-weit; jede Ebene (Panel) schickt ihre Sicht (Symbol, W, H, Spaltenbereich, Zeilenfenster), der
// Worker lädt die Eingaben in 7-Tage-Blöcken (GET /api/v1/liqzones/input, über den Abfrage-Begrenzer des
// Hauptthreads, HTTP-Cache), rechnet mit dem gemeinsamen Kern (packages/core/src/liqzone) und schickt
// Spalten JE HEBELSTUFE zurück – die Gewichte wendet die Ebene beim Zeichnen an.
//
// Ablauf eines Laufs (Review B2c M1): erst alle Blöcke holen (ohne Sperre; Abrufe mit Zeitgrenze), dann
// unter der Rechensperre rechnen (Sichten vor Herkunft), zwischen den Blöcken kurz unterbrechen. Ein
// hängender Abruf hält so keinen anderen Lauf auf. Jede neue Sicht einer Ebene bricht den Lauf der alten
// ab (auch beim Schwenken, Nachreview M1); deren Abrufe ohne Abnehmer laufen noch LZW_ORPHAN_HOLD_MS
// weiter (die neue Sicht übernimmt sie, wenn sie denselben Block braucht) und belegen keinen Platz.
//
// Prüfpunkte: nach process() an jeder vollständigen Blockgrenze, nur wenn der Zustand dort exakt ist
// (Rechenbeginn ≥ W + 1 Tage davor oder Datenbeginn). Jeder Prüfpunkt merkt die Versionen der Blöcke,
// aus denen er entstand (Review L3): passt eine davon nicht mehr zur bekannten Version, gilt er nicht.
//
// Neue Version eines Blocks (Review H1): Inhalt mit dem alten vergleichen. Prüfpunkte gelten weiter, wenn
// sie keine Eingabe ab der ersten Abweichung enthalten (lzCheckpointUsable); reines Anhängen am Ende
// verwirft keinen. Eine Sicht rechnet nur neu, wenn sich Verbrauchtes geändert hat, processedTo weiter
// rücken kann oder sich die Abdeckung im Bereich ändert – am Live-Rand nur das Endstück (die Sicht hält
// ihren Kern und rechnet weiter).
//
// Live: der offene Block (und nicht finale Blöcke) wird nach jeder 5-min-Grenze neu geprüft (+60 s, bei
// fehlendem neuen OI-Punkt +100/+150/+210 s; B2a misst REST-Verspätungen bis ≈ 170 s), mit ETag/304.
// Kommt an einer Grenze kein Punkt, wird seltener geprüft (nach 5, dann alle 10 min; Review H1c). Ein
// wieder eintreffender Punkt erscheint so spätestens ≈ 10 min + 60 s später (Nachreview N4: vorher bis
// 30 min; ein billigeres Signal für den OI-Stand gibt es ohne neue API nicht).
// „Jetzt" des Kerns ist processedTo; das Abräumen danach zeigt die Ebene aus den Minuten (tail*).
import {
  decodeLzInput,
  defaultParams,
  LZ_DAY_MS,
  LZ_MINUTE_MS,
  LZ_NL,
  LzEngine,
  LzInputChangedError,
  lzCheckpointUsable,
  type DecodedLzInput,
  type LzCheckpoint,
  type LzParams,
  type LzSide,
} from '@orderflow/core/browser';
import { blockOf, exactAt, freshStart } from './model.ts';
import { LZ_BUDGET_ERROR } from './protocol.ts';
import type {
  LzFromWorker,
  LzOriginRequest,
  LzSpan,
  LzSymMeta,
  LzTailUpdate,
  LzToWorker,
  LzViewRequest,
  LzViewResult,
} from './protocol.ts';

export interface LzFetchInit {
  cache: RequestCache;
  signal: AbortSignal;
  /** gebraucht für eine sichtbare Sicht (sonst Prüfen im Hintergrund) */
  urgent: boolean;
  /**
   * Nur bei urgent = false: erfüllt, sobald sich eine sichtbare Sicht an den Abruf hängt (Nachreview N5).
   * Der Hub hebt dann den Rang im Begrenzer an (gleiche Abfrage dringend, der Begrenzer bündelt sie).
   */
  urgentLater?: Promise<void>;
}

export interface LzWorkerEnv {
  fetch(url: string, init: LzFetchInit): Promise<Response>;
  now(): number;
  perf(): number;
  setTimer(f: () => void, ms: number): unknown;
  clearTimer(id: unknown): void;
  post(msg: LzFromWorker, transfer: Transferable[]): void;
  /** übertragene Bytes einer Anfrage (Resource Timing; 0 = aus dem Cache bzw. unbekannt) */
  transferSize?(url: string): number;
  /** Rechenlauf kurz unterbrechen, damit Nachrichten ankommen (fehlt: Mikroschritt) */
  yieldNow?(): Promise<void>;
}

export const LZW_FETCH_PARALLEL = 2;
/**
 * Abruf ohne Abnehmer (Sicht überholt) so lange halten, bevor er abbricht (ms): die neue Sicht derselben
 * Ebene übernimmt ihn, wenn sie denselben Block braucht (Review B2c M1, wie ABORT_RELEASE_MS im
 * Begrenzer). Er belegt währenddessen keinen der LZW_FETCH_PARALLEL Plätze.
 */
export const LZW_ORPHAN_HOLD_MS = 1_000;
/** Zeitgrenze eines Abrufs (ms, ab dem Start inkl. Warten im Begrenzer) */
export const LZW_FETCH_TIMEOUT_MS = 30_000;
/** Speicher für Prüfpunkte bzw. dekodierte Blöcke (Bytes, LRU). */
export const LZW_CP_BUDGET = 96 * 2 ** 20;
export const LZW_BLOCK_BUDGET = 64 * 2 ** 20;
/** Prüfpunkte höchstens so viele Blöcke vor dem Beginn einer Sicht (Scrollen zurück). */
export const LZW_CP_BEFORE_BLOCKS = 2;
/** Nachladen des offenen Blocks: Sekunden nach jeder 5-min-Grenze (Wiederholung ohne neuen OI-Punkt). */
export const LZW_REFRESH_DELAYS_S: readonly number[] = [60, 100, 150, 210];
/**
 * Ohne neuen OI-Punkt: Abstand der Prüfungen nach 1, ≥ 2 Grenzen ohne Punkt (Minuten). Obergrenze 10 min
 * (Nachreview N4): eine Prüfung ist eine bedingte Anfrage (304), die Erholung dauert höchstens so lange.
 */
export const LZW_BACKOFF_MIN: readonly number[] = [5, 10];
/**
 * Ältere nicht finale Blöcke höchstens so oft neu prüfen. Jede Runde geprüft werden nur der offene Block
 * und – am ersten Tag des offenen Blocks – der davor (sein letzter Tag ist dann gestern: Tagesabschluss,
 * Randpunkt und erster OI-Punkt danach, Nachreview N7).
 */
export const LZW_OLD_REVALIDATE_MS = 30 * 60_000;
/** vorübergehender Fehler (Netz, 503, Zeitgrenze): Sicht nach so langer Zeit erneut rechnen */
export const LZW_RETRY_MS = 30_000;
/**
 * Höchstens so viele Zellen je Ergebnis (Review L1; je Zelle 4 B Zeile + 8 × 4 B Mengen ≈ 36 MB): darüber
 * antwortet der Worker mit LZ_BUDGET_ERROR, die Ebene fragt mit gröberen Zeilen neu.
 */
export const LZW_MAX_CELLS = 1_000_000;
/** 422 (keine OI-Daten): so lange keine Abrufe mehr für das Symbol (Review L8) */
export const LZW_UNAVAILABLE_MS = 10 * 60_000;
const OI_STEP = 5 * LZ_MINUTE_MS;
/** Abdeckungsgründe, die das Ergebnis zeigt (ok/pending/oi_interp/bars_provisional nicht) */
const SHOWN = ['oi_gap', 'bars_missing', 'not_available'];

export class LzHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'LzHttpError';
    this.status = status;
  }
}

function abortError(): Error {
  return typeof DOMException === 'function'
    ? new DOMException('Aborted', 'AbortError')
    : Object.assign(new Error('Aborted'), { name: 'AbortError' });
}

interface Block {
  key: string;
  sym: string;
  B: number;
  data: DecodedLzInput;
  version: string;
  final: boolean;
  /** Beginn von pending (ms) oder null */
  pendingFrom: number | null;
  /** Ende der verwendbaren Minuten: pendingFrom bzw. Blockende */
  end: number;
  /** jüngster OI-Punkt ≤ end (bis dorthin kann der Kern mit diesem Block rechnen); −∞ ohne */
  reach: number;
  bytes: number;
  checkedAt: number;
  used: number;
}

interface Cp {
  cp: LzCheckpoint;
  /**
   * Beginn der Rechenkette (Blockgrenze; −∞ = exakt, d. h. Kette ab Datenbeginn bzw. aus einem exakten
   * Prüfpunkt). Weiterrechnen ab diesem Prüfpunkt gibt exakte Zustände ab exactAt(t, S, W).
   */
  S: number;
  /** Versionen der Blöcke, deren Eingaben im Prüfpunkt stecken (Blockbeginn → dataVersion) */
  deps: Map<number, string>;
  bytes: number;
  used: number;
}

/** Erste Abweichung zweier Fassungen eines Blocks (ms; +∞ = keine). */
export interface LzBlockDiff {
  /** Eingaben des Kerns (Minuten, OI-Punkte, Ende der verwendbaren Minuten) */
  engine: number;
  /** angezeigte Abdeckung (oi_gap, bars_missing, not_available) */
  cover: number;
  /** erste abweichende Minute (Kerzen) */
  minutes: number;
}

function shownCodes(d: DecodedLzInput, B: number): Uint8Array {
  const n = d.minutes.lo.length;
  const c = new Uint8Array(n);
  for (const s of d.meta.coverage) {
    const k = SHOWN.indexOf(s.reason ?? '') + 1;
    if (k === 0) continue;
    const i0 = Math.max(0, (s.from - B) / LZ_MINUTE_MS);
    const i1 = Math.min(n, (s.to - B) / LZ_MINUTE_MS);
    for (let i = i0; i < i1; i++) c[i] = k;
  }
  return c;
}

const blockEnd = (d: DecodedLzInput, B: number) =>
  d.meta.coverage.find((c) => c.reason === 'pending')?.from ?? B + (d.meta.to - d.meta.from);

/**
 * Inhaltsvergleich zweier Fassungen des Blocks ab B (Review H1). Minuten: erste abweichende Minute.
 * OI: erster abweichender, hinzugekommener oder fehlender Punkt t → t − 1 ms (ein Prüfpunkt mit diesem
 * Punkt als oiTo ist dann ungültig; ein nur hinten angehängter Punkt liegt hinter jedem Prüfpunkt).
 */
export function lzBlockDiff(a: DecodedLzInput, b: DecodedLzInput, B: number): LzBlockDiff {
  let engine = Number.POSITIVE_INFINITY;
  const ma = a.minutes;
  const mb = b.minutes;
  const n = Math.min(ma.lo.length, mb.lo.length);
  for (let i = 0; i < n; i++)
    if (
      ma.lo[i] !== mb.lo[i] ||
      ma.hi[i] !== mb.hi[i] ||
      ma.buyQ[i] !== mb.buyQ[i] ||
      ma.sellQ[i] !== mb.sellQ[i]
    ) {
      engine = B + i * LZ_MINUTE_MS;
      break;
    }
  if (ma.lo.length !== mb.lo.length) engine = Math.min(engine, B + n * LZ_MINUTE_MS);
  const minutes = engine;
  const ta = a.oi.oiTs;
  const tb = b.oi.oiTs;
  for (let i = 0; i < Math.max(ta.length, tb.length); i++) {
    if (i >= ta.length || i >= tb.length) {
      engine = Math.min(engine, (i < ta.length ? ta[i]! : tb[i]!) - 1);
      break;
    }
    if (ta[i] !== tb[i] || a.oi.oi[i] !== b.oi.oi[i]) {
      engine = Math.min(engine, Math.min(ta[i]!, tb[i]!) - 1);
      break;
    }
  }
  // weniger verwendbare Minuten als vorher (pending früher): ab dem neuen Ende
  const ea = blockEnd(a, B);
  const eb = blockEnd(b, B);
  if (eb < ea) engine = Math.min(engine, eb);
  let cover = Number.POSITIVE_INFINITY;
  const ca = shownCodes(a, B);
  const cb = shownCodes(b, B);
  for (let i = 0; i < Math.min(ca.length, cb.length); i++)
    if (ca[i] !== cb[i]) {
      cover = B + i * LZ_MINUTE_MS;
      break;
    }
  return { engine, cover, minutes };
}

/** Wachsende Spalten im D-Raster je Hebelstufe (Long vor Short). */
class ColRec {
  off = new Int32Array(257);
  rows = new Int32Array(4096);
  q = new Float32Array(4096 * LZ_NL);
  nc = 0;
  nr = 0;
  /** Zellbudget überschritten: keine weiteren Spalten (Review L1) */
  overflow = false;
  readonly gMin: number;
  readonly gMax: number;
  private readonly acc = new Float64Array(LZ_NL);
  readonly t0: number;
  readonly step: number;
  readonly k: number;
  constructor(t0: number, step: number, k: number, rowLo: number, rowHi: number) {
    this.t0 = t0;
    this.step = step;
    this.k = k;
    this.gMin = rowLo * k;
    this.gMax = (rowHi + 1) * k - 1;
  }

  private ensureCols(n: number): void {
    if (2 * n + 1 <= this.off.length) return;
    const o = new Int32Array(Math.max(2 * n + 1, this.off.length * 2));
    o.set(this.off);
    this.off = o;
  }
  private push(dr: number): void {
    if (this.nr + 1 > this.rows.length) {
      const r = new Int32Array(this.rows.length * 2);
      r.set(this.rows);
      this.rows = r;
      const q = new Float32Array(this.q.length * 2);
      q.set(this.q);
      this.q = q;
    }
    this.rows[this.nr] = dr;
    for (let l = 0; l < LZ_NL; l++) this.q[this.nr * LZ_NL + l] = this.acc[l]!;
    this.nr++;
  }

  /** Spalte zum Zeitpunkt t (Zustand des Kerns bei t; t − t0 Vielfaches von step). */
  sample(e: LzEngine, t: number): void {
    const c = (t - this.t0) / this.step;
    if (!Number.isInteger(c) || c < this.nc || this.overflow) return;
    if (this.nr > LZW_MAX_CELLS) {
      this.overflow = true;
      return;
    }
    this.ensureCols(c + 1);
    while (this.nc < c) {
      this.off[2 * this.nc + 1] = this.nr;
      this.off[2 * this.nc + 2] = this.nr;
      this.nc++;
    }
    for (const side of [0, 1] as LzSide[]) {
      const lv = e.levels(side, t, this.gMin, this.gMax);
      let cur = Number.NaN;
      this.acc.fill(0);
      for (let i = 0; i < lv.rows.length; i++) {
        const dr = Math.floor(lv.rows[i]! / this.k);
        if (dr !== cur) {
          if (!Number.isNaN(cur)) this.push(cur);
          cur = dr;
          this.acc.fill(0);
        }
        for (let l = 0; l < LZ_NL; l++) this.acc[l] = this.acc[l]! + lv.q[i * LZ_NL + l]!;
      }
      if (!Number.isNaN(cur)) this.push(cur);
      this.off[2 * c + 1 + side] = this.nr;
    }
    this.nc = c + 1;
  }

  get bytes(): number {
    return this.off.byteLength + this.rows.byteLength + this.q.byteLength;
  }
}

/** Anfrage ohne Kennungen (Teil des Ergebnisses). */
function reqPart(r: LzViewRequest): LzViewResult['req'] {
  return {
    meta: r.meta,
    lb: r.lb,
    hl: r.hl,
    from: r.from,
    to: r.to,
    step: r.step,
    D: r.D,
    rowLo: r.rowLo,
    rowHi: r.rowHi,
  };
}

/** Ungefähre Größe eines Prüfpunkts (Bytes). */
function cpBytes(cp: LzCheckpoint): number {
  let b = cp.lo.byteLength + cp.hi.byteLength + cp.buy.byteLength + cp.sell.byteLength;
  for (const f of [...cp.fields, cp.agg]) for (const a of f.arr) if (a) b += a.byteLength;
  return b + 1024 * (cp.fields.length + 1);
}

/**
 * Laufzustand einer Sicht: Kern, Spalten und was er verbraucht hat. Am Live-Rand (Ende in einem Block
 * mit pending) bleibt er stehen; kommen nur Daten hinten dazu, rechnet die Sicht damit weiter.
 */
interface RunState {
  req: LzViewRequest;
  key: string;
  e: LzEngine;
  rec: ColRec;
  /** Spalten bis hier (min(req.to, jetzt)) */
  to: number;
  startAt: number;
  fresh: boolean;
  chainS: number;
  /** Kennung dieser Rechenkette (neu bei jedem frischen bzw. aus einem Prüfpunkt begonnenen Lauf) */
  chain: number;
  /** Blockversionen im Kern (für Prüfpunkte) */
  deps: Map<number, string>;
  /** nächster zu verarbeitender Block (bei pending: dieser Block) */
  nextB: number;
  /** Block mit pending, in dem der Lauf stehen blieb (Live-Rand), sonst null */
  pendingB: number | null;
  /** zuletzt verwendete Blöcke (Abdeckung, Endstück) */
  blocks: Map<number, Block>;
  ev: { t: number[]; side: number[]; row: number[]; q: number[] } | null;
  /** Verbrauchtes hat sich geändert: nicht weiterverwenden */
  invalid: boolean;
}

interface LastRun {
  req: LzViewRequest;
  /** Ende der Minuten im Kern (ms) */
  consumedTo: number;
  processedTo: number;
}

interface Waiter {
  prio: number;
  seq: number;
  go: () => void;
}

interface Flight {
  p: Promise<Block>;
  ac: AbortController;
  sym: string;
  users: number;
  /** ohne Abnehmer: Zeitgeber bis zum Abbruch (eine neue Sicht kann den Abruf übernehmen) */
  hold: unknown;
  /** belegt einen der LZW_FETCH_PARALLEL Plätze */
  hasSlot: boolean;
  /** Anfrage läuft (Platz bekommen, noch nicht fertig) – auch ohne Platz, wenn gehalten (orphan) */
  running: boolean;
  /** Abnehmer für sichtbare Sichten (Vorrang bei den Plätzen, Nachreview N5) */
  urgentUsers: number;
  /** Abruf läuft im Hintergrund (urgent = false): Rang anheben, wenn eine Sicht dazukommt */
  raise: (() => void) | null;
}

interface SlotWaiter {
  f: Flight;
  seq: number;
  go: () => void;
}

interface Watch {
  gen: number;
  timer: unknown;
  boundary: number;
  attempt: number;
  /** Grenzen in Folge ohne neuen OI-Punkt */
  misses: number;
  ac: AbortController;
}

class Restart extends Error {
  constructor() {
    super('Rechenplan geändert (Blöcke fehlen), erneut versuchen');
  }
}

export class LzWorkerCore {
  private readonly env: LzWorkerEnv;
  private readonly blocks = new Map<string, Block>();
  /** zuletzt bekannte Version je Block, auch nach Verdrängung (Review L3) */
  private readonly versions = new Map<string, string>();
  private readonly inflight = new Map<string, Flight>();
  private readonly cps = new Map<string, Map<number, Cp>>();
  private readonly views = new Map<number, LzViewRequest>();
  private readonly runAc = new Map<number, AbortController>();
  /** Sichten mit ausstehendem Lauf bzw. mit laufendem Lauf */
  private readonly queued = new Set<number>();
  private readonly running = new Set<number>();
  private readonly lastRun = new Map<number, LastRun>();
  private readonly live = new Map<number, RunState>();
  /** Laufzustände in Arbeit (unter der Sperre) */
  private readonly active = new Set<RunState>();
  private readonly origins = new Map<number, { req: LzOriginRequest; ac: AbortController }>();
  private readonly watches = new Map<string, Watch>();
  private readonly retries = new Map<number, unknown>();
  private readonly unavailable = new Map<string, { until: number; message: string }>();
  private readonly tasks = new Set<Promise<void>>();
  private lockBusy = false;
  private readonly lockQ: Waiter[] = [];
  private lockSeq = 0;
  private slots = LZW_FETCH_PARALLEL;
  private readonly slotQ: SlotWaiter[] = [];
  private slotSeq = 0;
  /** übernommene laufende Abrufe ohne Platz: bekommen vor allen anderen den nächsten freien */
  private readonly owed = new Set<Flight>();
  private tick = 0;
  private gen = 0;
  private chainSeq = 0;
  /** Sitzung: entpackte bzw. übertragene Bytes, Anfragen, Läufe, Prüfungen */
  readonly session = {
    bytes: 0,
    transfer: 0,
    requests: 0,
    runs: 0,
    continued: 0,
    refreshes: 0,
    origins: 0,
    timeouts: 0,
    tails: 0,
  };

  constructor(env: LzWorkerEnv) {
    this.env = env;
  }

  handle(msg: LzToWorker): void {
    if (msg.type === 'view') {
      const old = this.views.get(msg.id);
      // Jede neue Sicht bricht den Lauf der alten ab (Review B2c M1): sonst wartete sie auf deren
      // Abrufe. Gemeinsame Abrufe ohne Abnehmer hält block() kurz (LZW_ORPHAN_HOLD_MS), die neue Sicht
      // übernimmt sie beim Schwenken; beim Symbolwechsel brechen sie sofort ab. Erst die Sicht setzen,
      // dann abbrechen: so sieht der Abbruch, ob das Symbol noch gebraucht wird.
      const prevAc = this.runAc.get(msg.id);
      this.views.set(msg.id, msg);
      this.runAc.set(msg.id, new AbortController());
      if (!old || old.meta.sym !== msg.meta.sym) this.live.delete(msg.id);
      prevAc?.abort();
      this.enqueueView(msg.id);
      if (old && old.meta.sym !== msg.meta.sym) this.ensureWatch(old.meta.sym);
      this.ensureWatch(msg.meta.sym);
    } else if (msg.type === 'origin') {
      const prev = this.origins.get(msg.id);
      const same = prev && prev.req.meta.sym === msg.meta.sym && !prev.ac.signal.aborted;
      if (prev && !same) prev.ac.abort();
      const o = { req: msg, ac: same ? prev.ac : new AbortController() };
      this.origins.set(msg.id, o);
      this.track(this.runOrigin(o));
    } else if (msg.type === 'release') {
      const v = this.views.get(msg.id);
      this.views.delete(msg.id);
      this.runAc.get(msg.id)?.abort();
      this.runAc.delete(msg.id);
      this.queued.delete(msg.id);
      this.lastRun.delete(msg.id);
      this.live.delete(msg.id);
      this.origins.get(msg.id)?.ac.abort();
      const r = this.retries.get(msg.id);
      if (r !== undefined) this.env.clearTimer(r);
      this.retries.delete(msg.id);
      if (v) this.ensureWatch(v.meta.sym);
    }
  }

  private track(p: Promise<void>): void {
    const q = p.catch(() => undefined);
    this.tasks.add(q);
    void q.then(() => this.tasks.delete(q));
  }

  /** Für Tests und Messung: wartet, bis alle laufenden Läufe und Prüfungen fertig sind. */
  async idle(): Promise<void> {
    while (this.tasks.size > 0) await Promise.allSettled([...this.tasks]);
  }

  get stats() {
    let cpB = 0;
    let n = 0;
    for (const m of this.cps.values())
      for (const c of m.values()) {
        cpB += c.bytes;
        n++;
      }
    let bB = 0;
    for (const b of this.blocks.values()) bB += b.bytes;
    return { cps: n, cpBytes: cpB, blocks: this.blocks.size, blockBytes: bB, ...this.session };
  }

  private enqueueView(id: number): void {
    if (!this.views.has(id)) return;
    this.queued.add(id);
    if (!this.running.has(id)) this.track(this.viewLoop(id));
  }

  private async viewLoop(id: number): Promise<void> {
    this.running.add(id);
    try {
      while (this.queued.has(id)) {
        this.queued.delete(id);
        try {
          await this.runView(id);
        } catch {
          /* runView fängt selbst; nie die Schleife verlieren */
        }
      }
    } finally {
      this.running.delete(id);
    }
  }

  // ---------------------------------------------------------------- Sperre (ein Rechenlauf zugleich)

  /** Rechensperre: Sichten (prio 0) vor Herkunft (prio 1), sonst in Ankunftsreihenfolge. */
  private async lock(prio: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw abortError();
    if (!this.lockBusy) {
      this.lockBusy = true;
      return;
    }
    await new Promise<void>((go, fail) => {
      const w: Waiter = { prio, seq: ++this.lockSeq, go: () => {} };
      const onAbort = () => {
        const i = this.lockQ.indexOf(w);
        if (i >= 0) {
          this.lockQ.splice(i, 1);
          fail(abortError());
        }
      };
      w.go = () => {
        signal.removeEventListener('abort', onAbort);
        go();
      };
      this.lockQ.push(w);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private unlock(): void {
    let bi = -1;
    for (let i = 0; i < this.lockQ.length; i++) {
      const w = this.lockQ[i]!;
      const b = bi >= 0 ? this.lockQ[bi]! : null;
      if (!b || w.prio < b.prio || (w.prio === b.prio && w.seq < b.seq)) bi = i;
    }
    if (bi < 0) {
      this.lockBusy = false;
      return;
    }
    const w = this.lockQ.splice(bi, 1)[0]!;
    w.go();
  }

  private yieldNow(): Promise<void> {
    return this.env.yieldNow ? this.env.yieldNow() : Promise.resolve();
  }

  // ---------------------------------------------------------------- Blöcke

  /**
   * Einen der LZW_FETCH_PARALLEL Plätze für den Abruf f. Ein Abruf ohne Abnehmer (überholt, gehalten)
   * bekommt keinen und gibt seinen sofort ab (orphan).
   */
  private slot(f: Flight): Promise<void> {
    const signal = f.ac.signal;
    if (signal.aborted) return Promise.reject(abortError());
    return new Promise<void>((go, fail) => {
      const w: SlotWaiter = {
        f,
        seq: ++this.slotSeq,
        go: () => {
          signal.removeEventListener('abort', onAbort);
          go();
        },
      };
      const onAbort = () => {
        const i = this.slotQ.indexOf(w);
        if (i >= 0) {
          this.slotQ.splice(i, 1);
          fail(abortError());
        }
      };
      this.slotQ.push(w);
      signal.addEventListener('abort', onAbort, { once: true });
      this.pumpSlots();
    });
  }

  /**
   * Freie Plätze vergeben: zuerst an übernommene laufende Abrufe (owed: sie laufen schon und zählen
   * gegen das Limit, sobald ein Platz frei ist), dann nur an Abrufe mit Abnehmern, Sichten zuerst
   * (slotBefore).
   */
  private pumpSlots(): void {
    for (const f of this.owed) {
      if (this.slots <= 0) return;
      this.owed.delete(f);
      if (f.users === 0 || !f.running || f.hasSlot) continue;
      this.slots--;
      f.hasSlot = true;
    }
    while (this.slots > 0) {
      let bi = -1;
      for (let i = 0; i < this.slotQ.length; i++) {
        const w = this.slotQ[i]!;
        if (w.f.users === 0) continue;
        if (bi < 0 || this.slotBefore(w, this.slotQ[bi]!)) bi = i;
      }
      if (bi < 0) return;
      const w = this.slotQ.splice(bi, 1)[0]!;
      this.slots--;
      w.f.hasSlot = true;
      w.go();
    }
  }

  /** Sichten vor Hintergrund-Prüfungen bzw. Herkunft (Nachreview N5), sonst Ankunftsreihenfolge. */
  private slotBefore(a: SlotWaiter, b: SlotWaiter): boolean {
    const ua = a.f.urgentUsers > 0;
    const ub = b.f.urgentUsers > 0;
    return ua !== ub ? ua : a.seq < b.seq;
  }

  private unslot(f: Flight): void {
    if (!f.hasSlot) return;
    f.hasSlot = false;
    this.slots++;
    this.pumpSlots();
  }

  /** Wird das Symbol noch von einer Sicht gebraucht? */
  private symWanted(sym: string): boolean {
    for (const v of this.views.values()) if (v.meta.sym === sym) return true;
    return false;
  }

  /**
   * Letzter Abnehmer weg: Platz sofort frei; abbrechen erst nach LZW_ORPHAN_HOLD_MS (eine neue Sicht
   * desselben Symbols übernimmt den Abruf), ohne Sicht des Symbols sofort.
   */
  private orphan(key: string, f: Flight): void {
    this.owed.delete(f);
    this.unslot(f);
    const drop = () => {
      f.hold = null;
      if (f.users > 0) return;
      f.ac.abort();
      if (this.inflight.get(key) === f) this.inflight.delete(key);
    };
    if (!this.symWanted(f.sym)) drop();
    else if (f.hold === null) f.hold = this.env.setTimer(drop, LZW_ORPHAN_HOLD_MS);
  }

  private blockKey(m: LzSymMeta, B: number) {
    return `${m.sym}|${B}|${m.blockDays}`;
  }

  /** 422 gemerkt: ohne Abruf ablehnen (Review L8). */
  private checkUnavailable(sym: string): void {
    const u = this.unavailable.get(sym);
    if (!u) return;
    if (this.env.now() < u.until) throw new LzHttpError(422, u.message);
    this.unavailable.delete(sym);
  }

  /**
   * Block [B, B + span) aus dem Speicher bzw. laden (revalidate: am Server neu prüfen, ETag). Abbruch über
   * `signal`: ein gemeinsamer Abruf ohne Abnehmer gibt seinen Platz ab und bricht nach
   * LZW_ORPHAN_HOLD_MS ab (orphan). Zeitgrenze LZW_FETCH_TIMEOUT_MS.
   */
  block(
    m: LzSymMeta,
    base: string,
    B: number,
    o: { revalidate?: boolean; signal?: AbortSignal; urgent?: boolean } = {},
  ): Promise<Block> {
    const key = this.blockKey(m, B);
    const have = this.blocks.get(key);
    if (have && !o.revalidate) {
      have.used = ++this.tick;
      return Promise.resolve(have);
    }
    try {
      this.checkUnavailable(m.sym);
    } catch (e) {
      return Promise.reject(e);
    }
    let fl = this.inflight.get(key);
    if (!fl || fl.ac.signal.aborted) {
      fl = this.startFetch(m, base, B, key, !!o.revalidate);
      this.inflight.set(key, fl);
    }
    const f = fl;
    const signal = o.signal;
    return new Promise<Block>((res, rej) => {
      if (signal?.aborted) {
        rej(abortError());
        if (f.users === 0) this.orphan(key, f);
        return;
      }
      const urgent = o.urgent ?? true;
      f.users++;
      if (urgent && f.urgentUsers++ === 0 && f.raise) {
        // Sicht hängt sich an eine laufende Hintergrund-Prüfung: Rang im Begrenzer anheben
        f.raise();
        f.raise = null;
      }
      if (f.hold !== null) {
        // gehaltener Abruf einer überholten Sicht: übernehmen
        this.env.clearTimer(f.hold);
        f.hold = null;
      }
      // läuft er schon ohne Platz (orphan gab ihn ab), belegt er den nächsten freien wieder; bis dahin
      // kann kurz ein Abruf mehr laufen (harte Grenze bleibt der FetchLimiter des Hauptthreads)
      if (f.running && !f.hasSlot) this.owed.add(f);
      this.pumpSlots();
      let done = false;
      const onAbort = () => {
        if (done) return;
        done = true;
        rej(abortError());
        if (urgent) f.urgentUsers--;
        if (--f.users === 0) this.orphan(key, f);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      f.p.then(
        (b) => {
          if (done) return;
          done = true;
          f.users--;
          if (urgent) f.urgentUsers--;
          signal?.removeEventListener('abort', onAbort);
          res(b);
        },
        (e: unknown) => {
          if (done) return;
          done = true;
          f.users--;
          if (urgent) f.urgentUsers--;
          signal?.removeEventListener('abort', onAbort);
          rej(e);
        },
      );
    });
  }

  private startFetch(
    m: LzSymMeta,
    base: string,
    B: number,
    key: string,
    revalidate: boolean,
  ): Flight {
    const ac = new AbortController();
    const span = m.blockDays * LZ_DAY_MS;
    const f: Flight = {
      ac,
      sym: m.sym,
      users: 0,
      hold: null,
      hasSlot: false,
      running: false,
      urgentUsers: 0,
      raise: null,
      p: Promise.resolve(null as never),
    };
    f.p = (async () => {
      let timedOut = false;
      let timer: unknown = null;
      try {
        // erst nach dem Anmelden des ersten Abnehmers (block() zählt synchron danach)
        await Promise.resolve();
        await this.slot(f);
        f.running = true;
        try {
          timer = this.env.setTimer(() => {
            timedOut = true;
            ac.abort();
          }, LZW_FETCH_TIMEOUT_MS);
          const url = `${base}/api/v1/liqzones/input?sym=${encodeURIComponent(m.sym)}&from=${B}&to=${B + span}`;
          // dringend, wenn beim Start eine Sicht wartet; sonst kann eine später dazukommende den Rang heben
          const urgent = f.urgentUsers > 0;
          const init: LzFetchInit = {
            cache: revalidate ? 'no-cache' : 'default',
            signal: ac.signal,
            urgent,
          };
          if (!urgent) init.urgentLater = new Promise<void>((r) => (f.raise = r));
          const r = await this.env.fetch(url, init);
          f.raise = null;
          if (!r.ok) {
            let why = '';
            try {
              const j = (await r.json()) as { error?: string; reason?: string };
              why = j.reason ?? j.error ?? '';
            } catch {
              /* kein JSON */
            }
            const err = new LzHttpError(r.status, `HTTP ${r.status}${why ? ` (${why})` : ''}`);
            if (r.status === 422)
              this.unavailable.set(m.sym, {
                until: this.env.now() + LZW_UNAVAILABLE_MS,
                message: err.message,
              });
            throw err;
          }
          const buf = await r.arrayBuffer();
          const d = decodeLzInput(buf);
          if (d.meta.sym !== m.sym || d.meta.from !== B || d.meta.to !== B + span)
            throw new Error('Antwort passt nicht zur Anfrage');
          if (d.meta.gridUnits !== m.gridUnits)
            throw new Error(`Raster ${d.meta.gridUnits} statt ${m.gridUnits}`);
          this.session.bytes += buf.byteLength;
          this.session.requests++;
          this.session.transfer += this.env.transferSize?.(url) ?? 0;
          return this.accept(m, key, B, d, buf.byteLength);
        } finally {
          if (timer !== null) this.env.clearTimer(timer);
          f.running = false;
          this.owed.delete(f);
          this.unslot(f);
        }
      } catch (e) {
        if (timedOut) {
          this.session.timeouts++;
          throw new LzHttpError(0, `Zeitüberschreitung nach ${LZW_FETCH_TIMEOUT_MS / 1000} s`);
        }
        throw e;
      } finally {
        f.raise = null;
        if (f.hold !== null) this.env.clearTimer(f.hold);
        f.hold = null;
        if (this.inflight.get(key) === f) this.inflight.delete(key);
      }
    })();
    f.p.catch(() => undefined);
    return f;
  }

  /** Geladene Fassung übernehmen; eine neue Version mit der alten vergleichen (onChanged). */
  private accept(m: LzSymMeta, key: string, B: number, d: DecodedLzInput, bytes: number): Block {
    const end = blockEnd(d, B);
    let reach = Number.NEGATIVE_INFINITY;
    for (const t of d.oi.oiTs) if (t <= end) reach = t;
    const b: Block = {
      key,
      sym: m.sym,
      B,
      data: d,
      version: d.meta.dataVersion,
      final: d.meta.final,
      pendingFrom: d.meta.coverage.find((c) => c.reason === 'pending')?.from ?? null,
      end,
      reach,
      bytes,
      checkedAt: this.env.now(),
      used: ++this.tick,
    };
    const prevV = this.versions.get(key);
    const prev = this.blocks.get(key);
    this.blocks.set(key, b);
    this.versions.set(key, b.version);
    this.evictBlocks();
    if (prevV !== undefined && prevV !== b.version)
      this.onChanged(m.sym, B, prevV, prev && prev.version === prevV ? prev : null, b);
    return b;
  }

  private evictBlocks(): void {
    let total = 0;
    for (const b of this.blocks.values()) total += b.bytes;
    if (total <= LZW_BLOCK_BUDGET) return;
    const byAge = [...this.blocks.values()].sort((a, b) => a.used - b.used);
    for (const b of byAge) {
      if (total <= LZW_BLOCK_BUDGET) break;
      // die bekannte Version bleibt (versions): ein später neu geladener Block mit anderer Version
      // macht die Prüfpunkte dahinter ungültig, auch ohne alten Inhalt (Review L3)
      this.blocks.delete(b.key);
      total -= b.bytes;
    }
  }

  /** neuester Stand eines Blocks im Speicher, sonst der übergebene */
  private cur(m: LzSymMeta, B: number, fallback?: Block): Block | undefined {
    const key = this.blockKey(m, B);
    const b = this.blocks.get(key);
    return b && b.version === this.versions.get(key) ? b : fallback;
  }

  /**
   * Neue Version eines Blocks: Prüfpunkte, Laufzustände und Sichten nachziehen. Ohne alten Inhalt
   * (verdrängt) gilt die Änderung ab Blockbeginn.
   */
  private onChanged(
    sym: string,
    B: number,
    prevV: string,
    prev: Block | null,
    nu: Block,
  ): LzBlockDiff {
    const d = prev ? lzBlockDiff(prev.data, nu.data, B) : { engine: B, cover: B, minutes: B };
    // Prüfpunkte: gültig, wenn sie nichts ab der Änderung enthalten (dann gehört die neue Version dazu)
    for (const [k, mp] of this.cps) {
      if (!k.startsWith(`${sym}|`)) continue;
      for (const [at, c] of mp) {
        const v = c.deps.get(B);
        if (v === undefined || v === nu.version) continue;
        if (v === prevV && lzCheckpointUsable(c.cp, d.engine)) c.deps.set(B, nu.version);
        else mp.delete(at);
      }
    }
    // Laufzustände (am Live-Rand bzw. in Arbeit): nur mit unverändertem Verbrauchtem weiterrechnen
    for (const rs of new Set([...this.live.values(), ...this.active])) {
      if (rs.req.meta.sym !== sym || !rs.deps.has(B)) continue;
      if (!lzCheckpointUsable(rs.e, d.engine)) {
        rs.invalid = true;
        if (this.live.get(rs.req.id) === rs) this.live.delete(rs.req.id);
      } else rs.deps.set(B, nu.version);
    }
    // Sichten
    const now = this.env.now();
    for (const v of this.views.values()) {
      if (v.meta.sym !== sym) continue;
      const last = this.lastRun.get(v.id);
      const rerun =
        !last ||
        last.req !== v ||
        d.engine < last.consumedTo ||
        (nu.reach > last.processedTo && last.processedTo < Math.min(v.to, now)) ||
        (d.cover < v.to + v.step && d.cover + v.step > v.from);
      if (rerun) this.enqueueView(v.id);
      else if (d.minutes < B + nu.data.minutes.lo.length * LZ_MINUTE_MS && v.to > last.processedTo)
        this.postTail(v, last, nu, d.minutes);
    }
    return d;
  }

  /**
   * Neue Minuten nach processedTo ohne Neurechnung (nur angehängt): als Endstück-Nachtrag an die Ebene,
   * damit das Abräumen nach processedTo vollständig bleibt (der Live-Strom hält nur ≈ 4 h).
   */
  private postTail(v: LzViewRequest, last: LastRun, blk: Block, changed: number): void {
    const from = Math.max(
      blk.B,
      last.processedTo,
      Math.floor(changed / LZ_MINUTE_MS) * LZ_MINUTE_MS,
    );
    const to = blk.B + blk.data.minutes.lo.length * LZ_MINUTE_MS;
    const t: number[] = [];
    const lo: number[] = [];
    const hi: number[] = [];
    const d = blk.data.minutes;
    for (let i = (from - blk.B) / LZ_MINUTE_MS; i < d.lo.length; i++) {
      if (d.buyQ[i]! + d.sellQ[i]! <= 0) continue;
      t.push(blk.B + i * LZ_MINUTE_MS);
      lo.push(d.lo[i]!);
      hi.push(d.hi[i]!);
    }
    const msg: LzTailUpdate = {
      type: 'tail',
      id: v.id,
      seq: v.seq,
      from,
      to,
      t: Float64Array.from(t),
      lo: Int32Array.from(lo),
      hi: Int32Array.from(hi),
    };
    this.session.tails++;
    this.env.post(msg, [msg.t.buffer, msg.lo.buffer, msg.hi.buffer]);
  }

  // ---------------------------------------------------------------- Prüfpunkte

  private cpsFor(key: string): Map<number, Cp> {
    let m = this.cps.get(key);
    if (!m) this.cps.set(key, (m = new Map()));
    return m;
  }

  private putCp(key: string, at: number, cp: LzCheckpoint, S: number, deps: Map<number, string>) {
    this.cpsFor(key).set(at, { cp, S, deps, bytes: cpBytes(cp), used: ++this.tick });
    let total = 0;
    const all: [string, number, Cp][] = [];
    for (const [k, m] of this.cps)
      for (const [b, c] of m) {
        total += c.bytes;
        all.push([k, b, c]);
      }
    if (total <= LZW_CP_BUDGET) return;
    all.sort((a, b) => a[2].used - b[2].used);
    for (const [k, b, c] of all) {
      if (total <= LZW_CP_BUDGET) break;
      this.cps.get(k)!.delete(b);
      total -= c.bytes;
    }
  }

  /** Passt jede Blockversion des Prüfpunkts zur bekannten? Sonst verwerfen (Review L3). */
  private cpValid(m: LzSymMeta, key: string, at: number, c: Cp): boolean {
    if (this.depsCurrent(m, c.deps)) return true;
    this.cps.get(key)?.delete(at);
    return false;
  }

  private depsCurrent(m: LzSymMeta, deps: Map<number, string>): boolean {
    for (const [B, v] of deps) {
      const known = this.versions.get(this.blockKey(m, B));
      if (known !== undefined && known !== v) return false;
    }
    return true;
  }

  /**
   * Jüngster Prüfpunkt B ≤ t, ab dem der Zustand bei t exakt ist: Kette exakt (S = −∞) oder t ≥ S + W + 1
   * Tage (exactAt). Ein Prüfpunkt aus einer jungen Kette dient so späteren, nicht früheren Sichten.
   */
  private bestCp(
    m: LzSymMeta,
    key: string,
    t: number,
    W: number,
    first: number,
  ): { B: number; c: Cp } | null {
    let out: { B: number; c: Cp } | null = null;
    for (const [B, c] of [...this.cpsFor(key)])
      if (
        B <= t &&
        (!out || B > out.B) &&
        (c.S === Number.NEGATIVE_INFINITY || exactAt(t, c.S, W, first)) &&
        this.cpValid(m, key, B, c)
      )
        out = { B, c };
    return out;
  }

  /** Eingaben eines Symbols ab changedFrom geändert: ungültige Prüfpunkte verwerfen (alle W, H). */
  invalidate(sym: string, changedFrom: number): number {
    let n = 0;
    for (const [k, m] of this.cps) {
      if (!k.startsWith(`${sym}|`)) continue;
      for (const [b, c] of m)
        if (!lzCheckpointUsable(c.cp, changedFrom)) {
          m.delete(b);
          n++;
        }
    }
    for (const rs of new Set([...this.live.values(), ...this.active]))
      if (rs.req.meta.sym === sym && !lzCheckpointUsable(rs.e, changedFrom)) {
        rs.invalid = true;
        if (this.live.get(rs.req.id) === rs) this.live.delete(rs.req.id);
      }
    return n;
  }

  /** Prüfpunkte (Zeitpunkte) einer Sitzung – Tests/Diagnose. */
  checkpointTimes(sym: string, lb: number, hl: number): number[] {
    return [...(this.cps.get(`${sym}|${lb}|${hl}`)?.keys() ?? [])].sort((a, b) => a - b);
  }

  // ---------------------------------------------------------------- Rechnen

  private params(m: LzSymMeta, lb: number, hl: number): LzParams {
    const p = { ...defaultParams(m.sym, m.tickRefUnits), lookbackDays: lb, halfLifeDays: hl };
    if (p.gridUnits !== m.gridUnits)
      throw new Error(`Modellraster ${p.gridUnits} ≠ ${m.gridUnits} laut /symbols`);
    return p;
  }

  private async runView(id: number): Promise<void> {
    const req = this.views.get(id);
    const ac = this.runAc.get(id);
    if (!req || !ac) return;
    const stale = () => this.views.get(id) !== req || ac.signal.aborted;
    let res: LzViewResult | null;
    try {
      res = await this.compute(req, stale, ac.signal);
    } catch (e) {
      if (stale()) return;
      const budget = e instanceof Error && e.message === LZ_BUDGET_ERROR;
      const transient =
        !budget &&
        (!(e instanceof LzHttpError) || e.status >= 500 || e.status === 429 || e.status === 0);
      if (transient && this.views.has(id) && !this.retries.has(id))
        this.retries.set(
          id,
          this.env.setTimer(() => {
            this.retries.delete(id);
            if (this.views.has(id)) this.enqueueView(id);
          }, LZW_RETRY_MS),
        );
      res = this.emptyResult(req, e instanceof Error ? e.message : String(e));
    }
    if (!res || stale()) return;
    // gleich folgt ein Lauf mit neueren Daten: dieses Ergebnis nicht erst übertragen
    if (this.queued.has(id) && !res.error) return;
    if (!res.error)
      this.lastRun.set(id, {
        req,
        consumedTo: res.stats.consumedTo,
        processedTo: res.processedTo,
      });
    this.session.runs++;
    this.env.post(res, [
      res.off.buffer,
      res.rows.buffer,
      res.q.buffer,
      res.open.buffer,
      res.tailRows.buffer,
      res.tailSide.buffer,
      res.tailQ.buffer,
      res.tailT.buffer,
      res.tailLo.buffer,
      res.tailHi.buffer,
      res.evT.buffer,
      res.evSide.buffer,
      res.evRow.buffer,
      res.evQ.buffer,
    ]);
  }

  private emptyResult(req: LzViewRequest, error: string): LzViewResult {
    const rest = reqPart(req);
    return {
      type: 'view',
      id: req.id,
      seq: req.seq,
      key: `${req.meta.sym}|${req.lb}|${req.hl}`,
      req: rest,
      t0: req.from,
      nCols: 0,
      off: new Int32Array(1),
      rows: new Int32Array(0),
      q: new Float32Array(0),
      processedTo: Number.NaN,
      oi: null,
      open: new Float64Array(2 * LZ_NL),
      tailRows: new Int32Array(0),
      tailSide: new Uint8Array(0),
      tailQ: new Float32Array(0),
      tailT: new Float64Array(0),
      tailLo: new Int32Array(0),
      tailHi: new Int32Array(0),
      evT: new Float64Array(0),
      evSide: new Uint8Array(0),
      evRow: new Int32Array(0),
      evQ: new Float32Array(0),
      coverage: [],
      pendingFrom: null,
      stats: {
        computeMs: 0,
        fetchMs: 0,
        startAt: Number.NaN,
        fresh: false,
        continued: false,
        chain: 0,
        days: 0,
        consumedTo: Number.NaN,
        blocks: 0,
        loaded: 0,
        bytes: this.session.bytes,
        transfer: this.session.transfer,
        requests: this.session.requests,
        stateBytes: 0,
        cps: 0,
        cpBytes: 0,
        blockBytes: 0,
        colBytes: 0,
      },
      error,
    };
  }

  private async compute(
    req: LzViewRequest,
    stale: () => boolean,
    signal: AbortSignal,
  ): Promise<LzViewResult | null> {
    for (let attempt = 0, restarts = 0; ;) {
      try {
        return await this.computeOnce(req, stale, signal);
      } catch (e) {
        if (e instanceof Restart && restarts++ < 4) continue;
        if (!(e instanceof LzInputChangedError) || attempt++ >= 2) throw e;
        // ein bekannter OI-Punkt kam mit anderem Wert: Blöcke um t neu laden, ab dem Block davor neu
        const a = blockOf(e.t - 1, req.meta.blockDays);
        for (const B of new Set([a, blockOf(e.t, req.meta.blockDays)]))
          await this.block(req.meta, req.base, B, { revalidate: true, signal });
        this.invalidate(req.meta.sym, a);
        this.live.delete(req.id);
      }
    }
  }

  /**
   * Blöcke [a, z] holen (parallel, höchstens LZW_FETCH_PARALLEL gleichzeitig); Fehler werfen. Mit `signal`
   * (Sicht überholt) lehnen alle Abnehmer sofort ab: der Lauf wartet nicht auf hängende Abrufe.
   */
  private async fetchRange(
    m: LzSymMeta,
    base: string,
    a: number,
    z: number,
    signal: AbortSignal,
    urgent: boolean,
  ): Promise<{ blocks: Map<number, Block>; loaded: number }> {
    const span = m.blockDays * LZ_DAY_MS;
    const want: number[] = [];
    for (let B = a; B <= z; B += span) want.push(B);
    let loaded = 0;
    for (const B of want) if (!this.blocks.has(this.blockKey(m, B))) loaded++;
    const got = await Promise.allSettled(
      want.map((B) => this.block(m, base, B, { signal, urgent })),
    );
    if (signal.aborted) throw abortError();
    const blocks = new Map<number, Block>();
    for (let i = 0; i < want.length; i++) {
      const g = got[i]!;
      if (g.status === 'rejected') throw g.reason;
      blocks.set(want[i]!, g.value);
    }
    return { blocks, loaded };
  }

  private async computeOnce(
    req: LzViewRequest,
    stale: () => boolean,
    signal: AbortSignal,
  ): Promise<LzViewResult | null> {
    const m = req.meta;
    this.checkUnavailable(m.sym);
    const p = this.params(m, req.lb, req.hl);
    const key = `${m.sym}|${req.lb}|${req.hl}`;
    const span = m.blockDays * LZ_DAY_MS;
    const first = blockOf(m.dataStart, m.blockDays);
    const G = m.gridUnits;
    if (req.D % G !== 0) throw new Error(`Zeilenhöhe ${req.D} kein Vielfaches von ${G}`);
    const k = req.D / G;
    const plan = () => {
      const now = this.env.now();
      const to = Math.min(req.to, now);
      const lastB = Math.max(first, blockOf(to, m.blockDays));
      const lv = this.live.get(req.id);
      if (lv && lv.req === req && !lv.invalid)
        return { now, to, lastB, live: lv, a: lv.nextB, best: null };
      // Beginn: jüngster (exakter) Prüfpunkt ≤ from, sonst frisch mit W + 1 Tagen Vorlauf
      const S0 = freshStart(req.from, req.lb, m.dataStart, m.blockDays);
      const b = this.bestCp(m, key, req.from, req.lb, first);
      const best = b !== null && b.B >= S0 ? b : null;
      return { now, to, lastB, live: null, a: best ? best.B : S0, best, S0 };
    };
    // 1. Blöcke holen – ohne Sperre (ein langsamer Abruf hält keine andere Sicht auf)
    let pl = plan();
    const f0 = this.env.perf();
    const got = await this.fetchRange(
      m,
      req.base,
      Math.min(pl.a, pl.lastB),
      pl.lastB,
      signal,
      true,
    );
    const fetchMs = this.env.perf() - f0;
    if (stale()) return null;
    // 2. rechnen unter der Sperre
    await this.lock(0, signal);
    try {
      if (stale()) return null;
      pl = plan();
      for (let B = Math.min(pl.a, pl.lastB); B <= pl.lastB; B += span)
        if (!got.blocks.has(B)) {
          // Plan hat sich geändert (Prüfpunkt verworfen, Tag gewechselt): Blöcke fehlen → neu
          const b = this.cur(m, B);
          if (!b) throw new Restart();
          got.blocks.set(B, b);
        }
      const c0 = this.env.perf();
      let rs: RunState;
      let startAt: number;
      if (pl.live) {
        rs = pl.live;
        rs.to = pl.to;
        startAt = Number.isNaN(rs.e.processedTo) ? rs.startAt : rs.e.processedTo;
      } else {
        const fresh = pl.best === null;
        startAt = pl.a;
        const chainS = fresh ? (pl.S0! <= first ? Number.NEGATIVE_INFINITY : pl.S0!) : pl.best!.c.S;
        const rec = new ColRec(req.from, req.step, k, req.rowLo, req.rowHi);
        const ev = req.events ? { t: [], side: [], row: [], q: [] } : null;
        const st = { rs: null as RunState | null };
        const onSample = (t: number) => {
          const r = st.rs!;
          if (t >= r.req.from && t <= r.to) r.rec.sample(r.e, t);
        };
        const opt = { onSample, sampleStepMs: req.step, events: req.events === true };
        let e: LzEngine;
        let deps: Map<number, string>;
        if (fresh) {
          e = new LzEngine(p, opt);
          deps = new Map();
        } else {
          const c = pl.best!.c;
          c.used = ++this.tick;
          e = LzEngine.restore(c.cp, opt, p);
          deps = new Map(c.deps);
        }
        rs = {
          req,
          key,
          e,
          rec,
          to: pl.to,
          startAt,
          fresh,
          chainS,
          chain: ++this.chainSeq,
          deps,
          nextB: startAt,
          pendingB: null,
          blocks: new Map(),
          ev,
          invalid: false,
        };
        st.rs = rs;
        const t = e.stateTime;
        if (!fresh && t >= req.from && t <= rs.to && (t - req.from) % req.step === 0)
          rec.sample(e, t);
      }
      this.active.add(rs);
      let computeMs = this.env.perf() - c0;
      let blocks = 0;
      // 3. Blöcke verarbeiten; zwischen den Blöcken kurz unterbrechen (neue Sichten, Abbruch)
      for (let B = rs.nextB; B <= pl.lastB; B += span) {
        const c1 = this.env.perf();
        const blk = this.cur(m, B, got.blocks.get(B))!;
        const e = rs.e;
        const mt = e.minutesTo;
        if (!Number.isNaN(mt) && (mt < B || mt > B + span)) break; // Lücke (sollte nicht vorkommen)
        const i0 = Number.isNaN(mt) ? 0 : (mt - B) / LZ_MINUTE_MS;
        const n = Math.max(0, (blk.end - B) / LZ_MINUTE_MS);
        const d = blk.data;
        if (n > i0)
          e.pushMinutes(
            B + i0 * LZ_MINUTE_MS,
            d.minutes.lo.subarray(i0, n),
            d.minutes.hi.subarray(i0, n),
            d.minutes.buyQ.subarray(i0, n),
            d.minutes.sellQ.subarray(i0, n),
          );
        const ot = e.oiTo;
        let j0 = 0;
        if (!Number.isNaN(ot)) while (j0 < d.oi.oiTs.length && d.oi.oiTs[j0]! < ot) j0++;
        e.pushOi(d.oi.oiTs.subarray(j0), d.oi.oi.subarray(j0));
        e.process();
        if (rs.rec.overflow) {
          rs.invalid = true; // Spalten unvollständig: nicht weiterverwenden
          throw new Error(LZ_BUDGET_ERROR);
        }
        rs.deps.set(B, blk.version);
        rs.blocks.set(B, blk);
        blocks++;
        if (rs.ev) {
          const ev = e.takeEvents();
          for (let i = 0; i < ev.t.length; i++) {
            const t = ev.t[i]!;
            if (t < req.from - req.step || t >= rs.to + req.step) continue;
            rs.ev.t.push(t);
            rs.ev.side.push(ev.side[i]!);
            rs.ev.row.push(ev.row[i]!);
            for (let l = 0; l < LZ_NL; l++) rs.ev.q.push(ev.q[i * LZ_NL + l]!);
          }
        }
        const E = B + span;
        // Prüfpunkt mit Kettenbeginn, nur nahe am Bereich: weiter zurück wäre er nie der beste (die Sicht
        // braucht einen Prüfpunkt ≤ from, ab dem sie exakt ist; frühere Kettenglieder sind es nicht bzw.
        // liegen hinter einem näheren). Einen vorhandenen nur durch einen „exakteren" ersetzen.
        if (blk.pendingFrom === null && E >= req.from - LZW_CP_BEFORE_BLOCKS * span) {
          const have = this.cpsFor(key).get(E);
          if (!have || rs.chainS < have.S || !this.cpValid(m, key, E, have))
            this.putCp(key, E, e.checkpoint(), rs.chainS, new Map(rs.deps));
        }
        computeMs += this.env.perf() - c1;
        if (blk.pendingFrom !== null) {
          rs.pendingB = B;
          rs.nextB = B;
          break;
        }
        rs.pendingB = null;
        rs.nextB = E;
        if (e.processedTo >= rs.to && E > rs.to) break;
        await this.yieldNow();
        if (stale()) return null;
      }
      const c2 = this.env.perf();
      // während des Laufs wurde Verbrauchtes geändert (onChanged): nicht mit alten Eingaben antworten
      if (rs.invalid) throw new Restart();
      const res = this.result(rs, pl.lastB, got.blocks, {
        computeMs,
        fetchMs,
        startAt,
        continued: pl.live !== null,
        blocks,
        loaded: got.loaded,
      });
      res.stats.computeMs += this.env.perf() - c2;
      // Live-Rand: Zustand behalten (nur Blöcke ab dem Bereich), sonst verwerfen. Kam während des Laufs
      // eine neue Version eines verbrauchten Blocks, gilt der Zustand nicht (onChanged hat neu eingereiht)
      if (rs.pendingB !== null && !rs.invalid && this.depsCurrent(m, rs.deps)) {
        for (const B of rs.blocks.keys())
          if (B < blockOf(req.from - req.step, m.blockDays)) rs.blocks.delete(B);
        this.live.set(req.id, rs);
      } else this.live.delete(req.id);
      if (pl.live) this.session.continued++;
      return res;
    } finally {
      for (const r of this.active) if (r.req === req) this.active.delete(r);
      this.unlock();
    }
  }

  /** Ergebnis aus dem Laufzustand: Spalten, Stand bei processedTo, Endstück, Abdeckung. */
  private result(
    rs: RunState,
    lastB: number,
    fetched: Map<number, Block>,
    s: {
      computeMs: number;
      fetchMs: number;
      startAt: number;
      continued: boolean;
      blocks: number;
      loaded: number;
    },
  ): LzViewResult {
    const req = rs.req;
    const m = req.meta;
    const e = rs.e;
    const rec = rs.rec;
    const span = m.blockDays * LZ_DAY_MS;
    const blockAt = (B: number) => this.cur(m, B, rs.blocks.get(B) ?? fetched.get(B));
    // Zustand bei processedTo (Fenster im Raster G) und Minuten danach (Abräumen live in der Ebene)
    const pt = e.processedTo;
    const tailRows: number[] = [];
    const tailSide: number[] = [];
    const tailQ: number[] = [];
    const open = new Float64Array(2 * LZ_NL);
    if (!Number.isNaN(pt)) {
      for (const side of [0, 1] as LzSide[]) {
        const lv = e.levels(side, pt, rec.gMin, rec.gMax);
        for (let i = 0; i < lv.rows.length; i++) {
          tailRows.push(lv.rows[i]!);
          tailSide.push(side);
          for (let l = 0; l < LZ_NL; l++) tailQ.push(lv.q[i * LZ_NL + l]!);
        }
        open.set(e.openByLevel(side, pt), side * LZ_NL);
      }
    }
    const tT: number[] = [];
    const tLo: number[] = [];
    const tHi: number[] = [];
    if (!Number.isNaN(pt) && rs.to >= pt) {
      for (let b = blockOf(pt, m.blockDays); b <= lastB; b += span) {
        const blk = blockAt(b);
        if (!blk) continue;
        const d = blk.data;
        const i0 = Math.max(0, (pt - b) / LZ_MINUTE_MS);
        for (let i = i0; i < d.minutes.lo.length; i++) {
          if (d.minutes.buyQ[i]! + d.minutes.sellQ[i]! <= 0) continue;
          tT.push(b + i * LZ_MINUTE_MS);
          tLo.push(d.minutes.lo[i]!);
          tHi.push(d.minutes.hi[i]!);
        }
      }
    }
    // Abdeckung im Bereich (nur oi_gap, bars_missing, not_available), zusammengefasst
    const cov: LzSpan[] = [];
    const a0 = req.from - req.step;
    const z0 = rs.to + req.step;
    for (let b = blockOf(a0, m.blockDays); b <= lastB; b += span) {
      const blk = blockAt(b);
      if (!blk) continue;
      for (const c of blk.data.meta.coverage) {
        if (!SHOWN.includes(c.reason ?? '')) continue;
        const a = Math.max(c.from, a0);
        const z = Math.min(c.to, z0);
        if (z <= a) continue;
        const last = cov[cov.length - 1];
        if (last && last.to === a && last.reason === c.reason) last.to = z;
        else cov.push({ from: a, to: z, reason: c.reason! });
      }
    }
    const pendB = rs.pendingB === null ? null : blockAt(rs.pendingB);
    const off = rec.off.slice(0, 2 * rec.nc + 1);
    const rows = rec.rows.slice(0, rec.nr);
    const q = rec.q.slice(0, rec.nr * LZ_NL);
    const ev = rs.ev;
    const st = this.stats;
    return {
      type: 'view',
      id: req.id,
      seq: req.seq,
      key: rs.key,
      req: reqPart(req),
      t0: req.from,
      nCols: rec.nc,
      off,
      rows,
      q,
      processedTo: pt,
      oi: e.oi,
      open,
      tailRows: Int32Array.from(tailRows),
      tailSide: Uint8Array.from(tailSide),
      tailQ: Float32Array.from(tailQ),
      tailT: Float64Array.from(tT),
      tailLo: Int32Array.from(tLo),
      tailHi: Int32Array.from(tHi),
      evT: Float64Array.from(ev?.t ?? []),
      evSide: Uint8Array.from(ev?.side ?? []),
      evRow: Int32Array.from(ev?.row ?? []),
      evQ: Float32Array.from(ev?.q ?? []),
      coverage: cov,
      pendingFrom: pendB?.pendingFrom ?? null,
      stats: {
        computeMs: s.computeMs,
        fetchMs: s.fetchMs,
        startAt: s.startAt,
        fresh: rs.fresh && !s.continued,
        continued: s.continued,
        chain: rs.chain,
        days: Number.isNaN(pt) ? 0 : Math.max(0, pt - s.startAt) / LZ_DAY_MS,
        consumedTo: e.minutesTo,
        blocks: s.blocks,
        loaded: s.loaded,
        bytes: st.bytes,
        transfer: st.transfer,
        requests: st.requests,
        stateBytes: e.stateBytes,
        cps: st.cps,
        cpBytes: st.cpBytes,
        blockBytes: st.blockBytes,
        colBytes: off.byteLength + rows.byteLength + q.byteLength,
      },
      error: '',
    };
  }

  /**
   * Herkunft (Entstehungstage) der Zeilen [rowMin, rowMax] einer Seite zum Zeitpunkt t. Nur die jüngste
   * Anfrage je Ebene zählt; Sichten haben Vorrang (Rechensperre prio 1), Überholtes bricht ab.
   */
  private async runOrigin(o: { req: LzOriginRequest; ac: AbortController }): Promise<void> {
    const req = o.req;
    const signal = o.ac.signal;
    const post = (days: Int32Array, q: Float64Array, error: string) =>
      this.env.post({ type: 'origin', id: req.id, seq: req.seq, days, q, error }, [
        days.buffer,
        q.buffer,
      ]);
    const superseded = () => this.origins.get(req.id) !== o || signal.aborted;
    try {
      const m = req.meta;
      this.checkUnavailable(m.sym);
      const p = this.params(m, req.lb, req.hl);
      const key = `${m.sym}|${req.lb}|${req.hl}`;
      const span = m.blockDays * LZ_DAY_MS;
      const first = blockOf(m.dataStart, m.blockDays);
      const S0 = freshStart(req.t, req.lb, m.dataStart, m.blockDays);
      const lastB = blockOf(req.t, m.blockDays);
      const plan = () => {
        const b = this.bestCp(m, key, req.t, req.lb, first);
        return b !== null && b.B >= S0 ? b : null;
      };
      let best = plan();
      const got = await this.fetchRange(m, req.base, best ? best.B : S0, lastB, signal, false);
      if (superseded()) throw abortError();
      await this.lock(1, signal);
      let held = true;
      try {
        if (superseded()) throw abortError();
        best = plan();
        const a = best ? best.B : S0;
        for (let B = a; B <= lastB; B += span)
          if (!got.blocks.has(B)) {
            const b = this.cur(m, B);
            if (!b) throw new Error('Block fehlt (erneut versuchen)');
            got.blocks.set(B, b);
          }
        this.session.origins++;
        let out: { days: Int32Array; q: Float64Array } | null = null;
        let e!: LzEngine;
        const onSample = (t: number) => {
          if (t === req.t) out = e.rowOrigins(req.side, req.rowMin, req.rowMax, t);
        };
        const opt = { onSample, sampleStepMs: LZ_MINUTE_MS, events: false };
        if (!best) e = new LzEngine(p, opt);
        else {
          e = LzEngine.restore(best.c.cp, opt, p);
          if (e.stateTime === req.t) out = e.rowOrigins(req.side, req.rowMin, req.rowMax, req.t);
        }
        for (let B = a; out === null && B <= lastB; B += span) {
          const blk = this.cur(m, B, got.blocks.get(B))!;
          const n = Math.max(0, (blk.end - B) / LZ_MINUTE_MS);
          const d = blk.data;
          if (n > 0)
            e.pushMinutes(
              B,
              d.minutes.lo.subarray(0, n),
              d.minutes.hi.subarray(0, n),
              d.minutes.buyQ.subarray(0, n),
              d.minutes.sellQ.subarray(0, n),
            );
          e.pushOi(d.oi.oiTs, d.oi.oi);
          e.process();
          if (blk.pendingFrom !== null) break;
          await this.yieldNow();
          if (superseded()) throw abortError();
          // eine wartende Sicht hat Vorrang: Sperre abgeben und danach weiterrechnen (Review M3)
          if (this.lockQ.some((w) => w.prio === 0)) {
            this.unlock();
            try {
              await this.lock(1, signal);
            } catch (e) {
              held = false; // Sperre schon abgegeben, nicht wieder erhalten
              throw e;
            }
            if (superseded()) throw abortError();
          }
        }
        const r = out as { days: Int32Array; q: Float64Array } | null;
        if (r) post(r.days, r.q, '');
        else post(new Int32Array(0), new Float64Array(0), 'Zeitpunkt nicht gerechnet');
      } finally {
        if (held) this.unlock();
      }
    } catch (e) {
      // jede Anfrage bekommt eine Antwort (die Ebene wartet sonst ewig)
      const msg = superseded() ? 'überholt' : e instanceof Error ? e.message : String(e);
      post(new Int32Array(0), new Float64Array(0), msg);
    } finally {
      if (this.origins.get(req.id) === o) this.origins.delete(req.id);
    }
  }

  // ---------------------------------------------------------------- Live: offener Block

  private ensureWatch(sym: string): void {
    const has = [...this.views.values()].some((v) => v.meta.sym === sym);
    const w = this.watches.get(sym);
    if (!has) {
      if (w) {
        if (w.timer !== null) this.env.clearTimer(w.timer);
        w.ac.abort();
      }
      this.watches.delete(sym);
      return;
    }
    if (w) return;
    const nw: Watch = {
      gen: ++this.gen,
      timer: null,
      boundary: Math.ceil(this.env.now() / OI_STEP) * OI_STEP,
      attempt: 0,
      misses: 0,
      ac: new AbortController(),
    };
    this.watches.set(sym, nw);
    this.armWatch(sym, nw);
  }

  private armWatch(sym: string, w: Watch): void {
    const at = w.boundary + LZW_REFRESH_DELAYS_S[w.attempt]! * 1000;
    const gen = w.gen;
    w.timer = this.env.setTimer(
      () => {
        w.timer = null;
        this.track(this.refresh(sym, gen));
      },
      Math.max(0, at - this.env.now()),
    );
  }

  private latestOi(sym: string): number {
    let x = Number.NEGATIVE_INFINITY;
    for (const b of this.blocks.values()) {
      if (b.sym !== sym) continue;
      const ts = b.data.oi.oiTs;
      if (ts.length > 0) x = Math.max(x, ts[ts.length - 1]!);
    }
    return x;
  }

  /**
   * Nicht finale Blöcke des Symbols am Server neu prüfen (ETag/304). Eine neue Version zieht über
   * onChanged Prüfpunkte und Sichten nach. `gen`: nur die aktuelle Prüfkette läuft weiter (Review L2).
   */
  async refresh(sym: string, gen?: number): Promise<void> {
    const w = this.watches.get(sym);
    if (gen !== undefined && (!w || w.gen !== gen)) return;
    const views = [...this.views.values()].filter((v) => v.meta.sym === sym);
    if (views.length === 0) return;
    this.session.refreshes++;
    const v0 = views[0]!;
    const m = v0.meta;
    const now = this.env.now();
    const openB = blockOf(now, m.blockDays);
    const span = m.blockDays * LZ_DAY_MS;
    const list = [...this.blocks.values()]
      .filter((b) => b.sym === sym && !b.final)
      .map((b) => ({ B: b.B, checkedAt: b.checkedAt }));
    // der offene Block auch, wenn er noch nicht geladen ist, aber eine Sicht den Live-Rand braucht
    if (!list.some((b) => b.B === openB) && views.some((v) => v.to >= openB))
      list.push({ B: openB, checkedAt: 0 });
    const signal = w?.ac.signal ?? new AbortController().signal;
    const before = this.latestOi(sym);
    await Promise.allSettled(
      list
        .filter(
          (b) =>
            b.B >= openB ||
            (b.B === openB - span && now < openB + LZ_DAY_MS) ||
            now - b.checkedAt >= LZW_OLD_REVALIDATE_MS,
        )
        .map((b) => this.block(m, v0.base, b.B, { revalidate: true, signal, urgent: false })),
    );
    // nächste Prüfung: nur die aktuelle Kette (release → view während dieser Prüfung: neue Kette)
    if (!w || this.watches.get(sym) !== w || w.gen !== gen) return;
    const latest = this.latestOi(sym);
    if (latest >= w.boundary || (latest > before && Number.isFinite(before))) {
      w.misses = 0;
      w.boundary = Math.ceil((this.env.now() + 1) / OI_STEP) * OI_STEP;
      w.attempt = 0;
    } else if (w.misses === 0 && w.attempt + 1 < LZW_REFRESH_DELAYS_S.length) {
      w.attempt++;
    } else {
      // kein Punkt an dieser Grenze: seltener prüfen (Review H1c)
      w.misses++;
      const wait = LZW_BACKOFF_MIN[Math.min(w.misses, LZW_BACKOFF_MIN.length) - 1]! * 60_000;
      w.boundary = Math.ceil((w.boundary + wait) / OI_STEP) * OI_STEP;
      if (w.boundary <= this.env.now())
        w.boundary = Math.ceil((this.env.now() + 1) / OI_STEP) * OI_STEP;
      w.attempt = 0;
    }
    this.armWatch(sym, w);
  }
}
