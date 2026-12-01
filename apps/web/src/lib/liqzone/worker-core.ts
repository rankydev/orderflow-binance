// Rechenkern der geschätzten Liquidationszonen im Web Worker (Etappe B2c, KONZEPT §13.14). Ein Worker
// app-weit; jede Ebene (Panel) schickt ihre Sicht (Symbol, W, H, Spaltenbereich, Zeilenfenster), der
// Worker lädt die Eingaben in 7-Tage-Blöcken (GET /api/v1/liqzones/input, HTTP-Cache), rechnet mit dem
// gemeinsamen Kern (packages/core/src/liqzone) und schickt Spalten JE HEBELSTUFE zurück – die Gewichte
// wendet die Ebene beim Zeichnen an (eine Gewichtsänderung rechnet nichts neu).
//
// Prüfpunkte: nach process() an jeder vollständigen Blockgrenze, nur wenn der Zustand dort exakt ist
// (Rechenbeginn ≥ W + 1 Tage davor oder Datenbeginn). Scrollen und neue Zeilenfenster rechnen ab dem
// jüngsten Prüfpunkt vor dem Bereich (≤ 7 Tage), nicht W Tage.
//
// Neu rechnen: neue Version eines nicht finalen Blocks ab B → Prüfpunkte mit minutesTo/oiTo > B verwerfen
// (lzCheckpointUsable); LzInputChangedError(t) → die Blöcke um t neu laden, Änderung ab dem Block vor t.
//
// Live: der offene Block (und nicht finale Blöcke) wird nach jeder 5-min-Grenze neu geprüft (+60 s, bei
// fehlendem neuen OI-Punkt +100/+150/+210 s; B2a misst REST-Verspätungen bis ≈ 170 s), mit ETag/304.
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
import type {
  LzFromWorker,
  LzOriginRequest,
  LzSpan,
  LzSymMeta,
  LzToWorker,
  LzViewRequest,
  LzViewResult,
} from './protocol.ts';

export interface LzWorkerEnv {
  fetch(url: string, init: { cache: RequestCache }): Promise<Response>;
  now(): number;
  perf(): number;
  setTimer(f: () => void, ms: number): unknown;
  clearTimer(id: unknown): void;
  post(msg: LzFromWorker, transfer: Transferable[]): void;
  /** übertragene Bytes einer Anfrage (Resource Timing; 0 = aus dem Cache bzw. unbekannt) */
  transferSize?(url: string): number;
}

export const LZW_FETCH_PARALLEL = 2;
/** Speicher für Prüfpunkte bzw. dekodierte Blöcke (Bytes, LRU). */
export const LZW_CP_BUDGET = 96 * 2 ** 20;
export const LZW_BLOCK_BUDGET = 64 * 2 ** 20;
/** Prüfpunkte höchstens so viele Blöcke vor dem Beginn einer Sicht (Scrollen zurück). */
export const LZW_CP_BEFORE_BLOCKS = 2;
/** Nachladen des offenen Blocks: Sekunden nach jeder 5-min-Grenze (Wiederholung ohne neuen OI-Punkt). */
export const LZW_REFRESH_DELAYS_S: readonly number[] = [60, 100, 150, 210];
/** ältere nicht finale Blöcke höchstens so oft neu prüfen */
export const LZW_OLD_REVALIDATE_MS = 30 * 60_000;
/** vorübergehender Fehler (Netz, 503): Sicht nach so langer Zeit erneut rechnen */
export const LZW_RETRY_MS = 30_000;
const OI_STEP = 5 * LZ_MINUTE_MS;

export class LzHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'LzHttpError';
    this.status = status;
  }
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
  bytes: number;
  used: number;
}

/** Wachsende Spalten im D-Raster je Hebelstufe (Long vor Short). */
class ColRec {
  off = new Int32Array(257);
  rows = new Int32Array(4096);
  q = new Float32Array(4096 * LZ_NL);
  nc = 0;
  nr = 0;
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
    if (!Number.isInteger(c) || c < this.nc) return;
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

export class LzWorkerCore {
  private readonly env: LzWorkerEnv;
  private readonly blocks = new Map<string, Block>();
  private readonly inflight = new Map<string, Promise<Block>>();
  private readonly cps = new Map<string, Map<number, Cp>>();
  private readonly views = new Map<number, LzViewRequest>();
  private readonly queued = new Set<number>();
  private readonly watches = new Map<
    string,
    { timer: unknown; boundary: number; attempt: number }
  >();
  private readonly retries = new Map<number, unknown>();
  private chain: Promise<void> = Promise.resolve();
  private slots = LZW_FETCH_PARALLEL;
  private readonly waiting: (() => void)[] = [];
  private tick = 0;
  /** Sitzung: entpackte bzw. übertragene Bytes, Anfragen */
  readonly session = { bytes: 0, transfer: 0, requests: 0, runs: 0, refreshes: 0 };

  constructor(env: LzWorkerEnv) {
    this.env = env;
  }

  handle(msg: LzToWorker): void {
    if (msg.type === 'view') {
      this.views.set(msg.id, msg);
      this.enqueueView(msg.id);
      this.ensureWatch(msg.meta.sym);
    } else if (msg.type === 'origin') {
      this.chain = this.chain.then(() => this.runOrigin(msg));
    } else if (msg.type === 'release') {
      const v = this.views.get(msg.id);
      this.views.delete(msg.id);
      const r = this.retries.get(msg.id);
      if (r !== undefined) this.env.clearTimer(r);
      this.retries.delete(msg.id);
      if (v) this.ensureWatch(v.meta.sym);
    }
  }

  /** Für Tests und Messung: wartet, bis alle eingereihten Läufe fertig sind. */
  async idle(): Promise<void> {
    for (;;) {
      const c = this.chain;
      await c;
      if (c === this.chain) return;
    }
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
    if (this.queued.has(id)) return;
    this.queued.add(id);
    this.chain = this.chain.then(() => this.runView(id));
  }

  // ---------------------------------------------------------------- Blöcke

  private async slot(): Promise<void> {
    if (this.slots > 0) {
      this.slots--;
      return;
    }
    await new Promise<void>((r) => this.waiting.push(r));
  }
  private unslot(): void {
    const w = this.waiting.shift();
    if (w) w();
    else this.slots++;
  }

  private blockKey(m: LzSymMeta, B: number) {
    return `${m.sym}|${B}|${m.blockDays}`;
  }

  /** Block [B, B + span) aus dem Speicher bzw. laden (revalidate: am Server neu prüfen, ETag). */
  block(m: LzSymMeta, base: string, B: number, revalidate = false): Promise<Block> {
    const key = this.blockKey(m, B);
    const have = this.blocks.get(key);
    if (have && !revalidate) {
      have.used = ++this.tick;
      return Promise.resolve(have);
    }
    const fl = this.inflight.get(key);
    if (fl) return fl;
    const span = m.blockDays * LZ_DAY_MS;
    const p = (async () => {
      await this.slot();
      try {
        const url = `${base}/api/v1/liqzones/input?sym=${encodeURIComponent(m.sym)}&from=${B}&to=${B + span}`;
        const r = await this.env.fetch(url, { cache: revalidate ? 'no-cache' : 'default' });
        if (!r.ok) {
          let why = '';
          try {
            const j = (await r.json()) as { error?: string; reason?: string };
            why = j.reason ?? j.error ?? '';
          } catch {
            /* kein JSON */
          }
          throw new LzHttpError(r.status, `HTTP ${r.status}${why ? ` (${why})` : ''}`);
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
        const pend = d.meta.coverage.find((c) => c.reason === 'pending');
        const b: Block = {
          key,
          sym: m.sym,
          B,
          data: d,
          version: d.meta.dataVersion,
          final: d.meta.final,
          pendingFrom: pend ? pend.from : null,
          bytes: buf.byteLength,
          checkedAt: this.env.now(),
          used: ++this.tick,
        };
        this.blocks.set(key, b);
        this.evictBlocks();
        return b;
      } finally {
        this.unslot();
        this.inflight.delete(key);
      }
    })();
    this.inflight.set(key, p);
    return p;
  }

  private evictBlocks(): void {
    let total = 0;
    for (const b of this.blocks.values()) total += b.bytes;
    if (total <= LZW_BLOCK_BUDGET) return;
    const byAge = [...this.blocks.values()].sort((a, b) => a.used - b.used);
    for (const b of byAge) {
      if (total <= LZW_BLOCK_BUDGET) break;
      this.blocks.delete(b.key);
      total -= b.bytes;
    }
  }

  // ---------------------------------------------------------------- Prüfpunkte

  private cpsFor(key: string): Map<number, Cp> {
    let m = this.cps.get(key);
    if (!m) this.cps.set(key, (m = new Map()));
    return m;
  }

  private putCp(key: string, at: number, cp: LzCheckpoint, S: number): void {
    this.cpsFor(key).set(at, { cp, S, bytes: cpBytes(cp), used: ++this.tick });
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

  /**
   * Jüngster Prüfpunkt B ≤ t, ab dem der Zustand bei t exakt ist: Kette exakt (S = −∞) oder t ≥ S + W + 1
   * Tage (exactAt). Ein Prüfpunkt aus einer jungen Kette dient so späteren, nicht früheren Sichten.
   */
  private bestCp(key: string, t: number, W: number, first: number): { B: number; c: Cp } | null {
    let out: { B: number; c: Cp } | null = null;
    for (const [B, c] of this.cpsFor(key))
      if (
        B <= t &&
        (!out || B > out.B) &&
        (c.S === Number.NEGATIVE_INFINITY || exactAt(t, c.S, W, first))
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
    this.queued.delete(id);
    const req = this.views.get(id);
    if (!req) return;
    const stale = () => this.views.get(id) !== req;
    let res: LzViewResult | null;
    try {
      res = await this.compute(req, stale);
    } catch (e) {
      if (stale()) return;
      const transient = !(e instanceof LzHttpError) || e.status >= 500 || e.status === 429;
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
        days: 0,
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

  private async compute(req: LzViewRequest, stale: () => boolean): Promise<LzViewResult | null> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.computeOnce(req, stale);
      } catch (e) {
        if (!(e instanceof LzInputChangedError) || attempt >= 2) throw e;
        // ein bekannter OI-Punkt kam mit anderem Wert: Blöcke um t neu laden, ab dem Block davor neu
        const a = blockOf(e.t - 1, req.meta.blockDays);
        for (const B of new Set([a, blockOf(e.t, req.meta.blockDays)]))
          await this.block(req.meta, req.base, B, true);
        this.invalidate(req.meta.sym, a);
      }
    }
  }

  private async computeOnce(
    req: LzViewRequest,
    stale: () => boolean,
  ): Promise<LzViewResult | null> {
    const m = req.meta;
    const p = this.params(m, req.lb, req.hl);
    const key = `${m.sym}|${req.lb}|${req.hl}`;
    const span = m.blockDays * LZ_DAY_MS;
    const first = blockOf(m.dataStart, m.blockDays);
    const now = this.env.now();
    const from = req.from;
    const to = Math.min(req.to, now);
    const lastB = Math.max(first, blockOf(Math.min(req.to, now), m.blockDays));
    const G = m.gridUnits;
    if (req.D % G !== 0) throw new Error(`Zeilenhöhe ${req.D} kein Vielfaches von ${G}`);
    const k = req.D / G;
    // Beginn: jüngster (exakter) Prüfpunkt ≤ from, sonst frisch mit W + 1 Tagen Vorlauf
    const S0 = freshStart(from, req.lb, m.dataStart, m.blockDays);
    const best = this.bestCp(key, from, req.lb, first);
    const fresh = !(best !== null && best.B >= S0);
    const startAt = fresh ? S0 : best!.B;
    // Kette: Beginn der Rechnung, die zu den Prüfpunkten dieses Laufs führt
    const chainS = fresh ? (S0 <= first ? Number.NEGATIVE_INFINITY : S0) : best!.c.S;
    // Blöcke vorab anfordern (höchstens LZW_FETCH_PARALLEL gleichzeitig)
    let loaded = 0;
    for (let B = startAt; B <= lastB; B += span)
      if (!this.blocks.has(this.blockKey(m, B))) {
        loaded++;
        void this.block(m, req.base, B).catch(() => undefined);
      }
    const rec = new ColRec(from, req.step, k, req.rowLo, req.rowHi);
    let e!: LzEngine;
    const onSample = (t: number) => {
      if (t >= from && t <= to) rec.sample(e, t);
    };
    let computeMs = 0;
    let fetchMs = 0;
    let c0 = this.env.perf();
    if (fresh) e = new LzEngine(p, { onSample, sampleStepMs: req.step });
    else {
      const c = best!.c;
      c.used = ++this.tick;
      e = LzEngine.restore(c.cp, { onSample, sampleStepMs: req.step }, p);
      const st = e.stateTime;
      if (st >= from && st <= to && (st - from) % req.step === 0) rec.sample(e, st);
    }
    computeMs += this.env.perf() - c0;
    const evT: number[] = [];
    const evSide: number[] = [];
    const evRow: number[] = [];
    const evQ: number[] = [];
    const cov: LzSpan[] = [];
    let pendingFrom: number | null = null;
    let blocks = 0;
    let B = startAt;
    for (; B <= lastB; B += span) {
      const f0 = this.env.perf();
      const blk = await this.block(m, req.base, B);
      fetchMs += this.env.perf() - f0;
      if (stale()) return null;
      c0 = this.env.perf();
      blocks++;
      const d = blk.data;
      if (!Number.isNaN(e.minutesTo) && e.minutesTo !== B) break; // Lücke (sollte nicht vorkommen)
      const end = blk.pendingFrom ?? B + span;
      const n = Math.max(0, (end - B) / LZ_MINUTE_MS);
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
      const ev = e.takeEvents();
      for (let i = 0; i < ev.t.length; i++) {
        const t = ev.t[i]!;
        if (t < from - req.step || t >= to + req.step) continue;
        evT.push(t);
        evSide.push(ev.side[i]!);
        evRow.push(ev.row[i]!);
        for (let l = 0; l < LZ_NL; l++) evQ.push(ev.q[i * LZ_NL + l]!);
      }
      for (const c of d.meta.coverage) {
        if (c.reason !== 'oi_gap' && c.reason !== 'bars_missing' && c.reason !== 'not_available')
          continue;
        const a = Math.max(c.from, from - req.step);
        const z = Math.min(c.to, to + req.step);
        if (z <= a) continue;
        const last = cov[cov.length - 1];
        if (last && last.to === a && last.reason === c.reason) last.to = z;
        else cov.push({ from: a, to: z, reason: c.reason });
      }
      const E = B + span;
      // Prüfpunkt mit Kettenbeginn, nur nahe am Bereich: weiter zurück wäre er nie der beste (die Sicht
      // braucht einen Prüfpunkt ≤ from, ab dem sie exakt ist; frühere Kettenglieder sind es nicht bzw.
      // liegen hinter einem näheren). Einen vorhandenen nur durch einen „exakteren" ersetzen.
      if (blk.pendingFrom === null && E >= from - LZW_CP_BEFORE_BLOCKS * span) {
        const have = this.cpsFor(key).get(E);
        if (!have || chainS < have.S) this.putCp(key, E, e.checkpoint(), chainS);
      }
      computeMs += this.env.perf() - c0;
      if (blk.pendingFrom !== null) {
        pendingFrom = blk.pendingFrom;
        break;
      }
      if (e.processedTo >= to && E > to) break;
    }
    // Zustand bei processedTo (Fenster im Raster G) und Minuten danach (Abräumen live in der Ebene)
    c0 = this.env.perf();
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
    computeMs += this.env.perf() - c0;
    const tT: number[] = [];
    const tLo: number[] = [];
    const tHi: number[] = [];
    if (!Number.isNaN(pt) && to >= pt) {
      for (let b = blockOf(pt, m.blockDays); b <= lastB; b += span) {
        const blk = await this.block(m, req.base, b);
        if (stale()) return null;
        const d = blk.data;
        const i0 = Math.max(0, (pt - b) / LZ_MINUTE_MS);
        for (let i = i0; i < d.minutes.lo.length; i++) {
          if (d.minutes.buyQ[i]! + d.minutes.sellQ[i]! <= 0) continue;
          tT.push(b + i * LZ_MINUTE_MS);
          tLo.push(d.minutes.lo[i]!);
          tHi.push(d.minutes.hi[i]!);
        }
        for (const c of d.meta.coverage) {
          if (c.reason !== 'oi_gap' && c.reason !== 'bars_missing' && c.reason !== 'not_available')
            continue;
          const a = Math.max(c.from, pt, from - req.step);
          const z = Math.min(c.to, to + req.step);
          if (z > a) cov.push({ from: a, to: z, reason: c.reason });
        }
      }
    }
    const off = rec.off.slice(0, 2 * rec.nc + 1);
    const rows = rec.rows.slice(0, rec.nr);
    const q = rec.q.slice(0, rec.nr * LZ_NL);
    const st = this.stats;
    const rest = reqPart(req);
    return {
      type: 'view',
      id: req.id,
      seq: req.seq,
      key,
      req: rest,
      t0: from,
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
      evT: Float64Array.from(evT),
      evSide: Uint8Array.from(evSide),
      evRow: Int32Array.from(evRow),
      evQ: Float32Array.from(evQ),
      coverage: cov,
      pendingFrom,
      stats: {
        computeMs,
        fetchMs,
        startAt,
        fresh,
        days: Number.isNaN(pt) ? 0 : (pt - startAt) / LZ_DAY_MS,
        blocks,
        loaded,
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

  /** Herkunft (Entstehungstage) der Zeilen [rowMin, rowMax] einer Seite zum Zeitpunkt t. */
  private async runOrigin(req: LzOriginRequest): Promise<void> {
    const post = (days: Int32Array, q: Float64Array, error: string) =>
      this.env.post({ type: 'origin', id: req.id, seq: req.seq, days, q, error }, [
        days.buffer,
        q.buffer,
      ]);
    try {
      const m = req.meta;
      const p = this.params(m, req.lb, req.hl);
      const key = `${m.sym}|${req.lb}|${req.hl}`;
      const span = m.blockDays * LZ_DAY_MS;
      const S0 = freshStart(req.t, req.lb, m.dataStart, m.blockDays);
      const best = this.bestCp(key, req.t, req.lb, blockOf(m.dataStart, m.blockDays));
      const bestB = best ? best.B : Number.NEGATIVE_INFINITY;
      const fresh = !(bestB >= S0);
      let out: { days: Int32Array; q: Float64Array } | null = null;
      let e!: LzEngine;
      const onSample = (t: number) => {
        if (t === req.t) out = e.rowOrigins(req.side, req.rowMin, req.rowMax, t);
      };
      const opt = { onSample, sampleStepMs: LZ_MINUTE_MS, events: false };
      if (fresh) e = new LzEngine(p, opt);
      else {
        e = LzEngine.restore(best!.c.cp, opt, p);
        if (e.stateTime === req.t) out = e.rowOrigins(req.side, req.rowMin, req.rowMax, req.t);
      }
      for (
        let B = fresh ? S0 : bestB;
        out === null && B <= blockOf(req.t, m.blockDays);
        B += span
      ) {
        const blk = await this.block(m, req.base, B);
        const end = blk.pendingFrom ?? B + span;
        const n = Math.max(0, (end - B) / LZ_MINUTE_MS);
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
      }
      const o = out as { days: Int32Array; q: Float64Array } | null;
      if (o) post(o.days, o.q, '');
      else post(new Int32Array(0), new Float64Array(0), 'Zeitpunkt nicht gerechnet');
    } catch (e) {
      post(new Int32Array(0), new Float64Array(0), e instanceof Error ? e.message : String(e));
    }
  }

  // ---------------------------------------------------------------- Live: offener Block

  private ensureWatch(sym: string): void {
    const has = [...this.views.values()].some((v) => v.meta.sym === sym);
    const w = this.watches.get(sym);
    if (!has) {
      if (w) this.env.clearTimer(w.timer);
      this.watches.delete(sym);
      return;
    }
    if (w) return;
    const boundary = Math.ceil(this.env.now() / OI_STEP) * OI_STEP;
    this.armWatch(sym, boundary, 0);
  }

  private armWatch(sym: string, boundary: number, attempt: number): void {
    const at = boundary + LZW_REFRESH_DELAYS_S[attempt]! * 1000;
    const timer = this.env.setTimer(
      () => {
        this.chain = this.chain.then(() => this.refresh(sym, boundary, attempt));
      },
      Math.max(0, at - this.env.now()),
    );
    this.watches.set(sym, { timer, boundary, attempt });
  }

  /** Nicht finale Blöcke des Symbols am Server neu prüfen; bei neuer Version neu rechnen. */
  async refresh(sym: string, boundary: number, attempt: number): Promise<void> {
    const views = [...this.views.values()].filter((v) => v.meta.sym === sym);
    if (views.length === 0) {
      this.watches.delete(sym);
      return;
    }
    this.session.refreshes++;
    const v0 = views[0]!;
    const m = v0.meta;
    const now = this.env.now();
    const openB = blockOf(now, m.blockDays);
    const span = m.blockDays * LZ_DAY_MS;
    let changed = Number.POSITIVE_INFINITY;
    let latestOi = Number.NEGATIVE_INFINITY;
    const cands = [...this.blocks.values()].filter((b) => b.sym === sym && !b.final);
    // der offene Block auch, wenn er noch nicht geladen ist, aber eine Sicht den Live-Rand braucht
    const list: { B: number; version: string; checkedAt: number }[] = cands;
    if (!cands.some((b) => b.B === openB) && views.some((v) => v.to >= openB))
      list.push({ B: openB, version: '', checkedAt: 0 });
    for (const b of list) {
      const recent = b.B >= openB - span;
      if (!recent && now - b.checkedAt < LZW_OLD_REVALIDATE_MS) continue;
      try {
        const nb = await this.block(m, v0.base, b.B, true);
        if (nb.version !== b.version) changed = Math.min(changed, b.B);
      } catch {
        /* Netz/Server: nächster Versuch */
      }
    }
    for (const b of this.blocks.values()) {
      if (b.sym !== sym) continue;
      const ts = b.data.oi.oiTs;
      if (ts.length > 0) latestOi = Math.max(latestOi, ts[ts.length - 1]!);
    }
    if (Number.isFinite(changed)) {
      this.invalidate(sym, changed);
      for (const v of views) this.enqueueView(v.id);
    }
    // nächster Versuch: ohne neuen OI-Punkt mit kurzer Wiederholung, sonst nächste 5-min-Grenze
    if (!this.watches.has(sym)) return;
    if (latestOi < boundary && attempt + 1 < LZW_REFRESH_DELAYS_S.length)
      this.armWatch(sym, boundary, attempt + 1);
    else this.armWatch(sym, Math.ceil((this.env.now() + 1) / OI_STEP) * OI_STEP, 0);
  }
}
