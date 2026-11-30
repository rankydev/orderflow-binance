// Live-Tap des Book-Recorders (KONZEPT §13.11, Etappe B): GET /live (SSE, nur im Compose-Netz) mit
//   - Liquidationen sofort (liq),
//   - Tiefenstand für die Tiefenleiste (dsnap beim Verbinden, danach ddelta gedrosselt),
//   - Zustand (bstat: Tiefen-/Liquidations-Strom, synchron) bei Änderung.
// Format: @orderflow/core book-wire.ts. Muster: livetap.ts des Trade-Recorders. Die Tap liest das Buch nur
// (BookSync.bids/asks/coverage/state); jeder Fehler wird hier gefangen und gezählt, die Aufzeichnung
// merkt davon nichts. Abschaltbar (OF_BOOK_LIVE=0), höchstens maxClients Clients (die API braucht
// einen), Gegendruck: ein Client mit mehr als maxBuffer ungesendeten Bytes wird getrennt.
//
// Tiefe: Zeilenraster grid (price_unit; Standard = Zeilenhöhe von book_1m, 10 Ticks), nur Zeilen ganz im
// bekannten Bereich (Coverage ∩ ±bp um die Mitte; außerhalb unbekannt, nicht null). Takt hz je Symbol,
// Delta gegen den zuletzt gesendeten Stand. Bandbreite: gleitend über 10 s gemessen; über kbps je Symbol
// wird der Takt halbiert (bis 1 Hz), unter der Hälfte wieder verdoppelt (bis hz).
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  BOOK_WIRE_VERSION,
  buildDepth,
  depthDeltaMsg,
  depthSnapMsg,
  emptyDepth,
  liqPosOfOrderSide,
  type BookLiveMsg,
  type BookLiveStatus,
  type DepthState,
  type LiveLiq,
} from '@orderflow/core';
import type { LiqEvent } from './binance.ts';
import type { BookRecorder } from './recorder.ts';

export const BOOK_LIVE_HZ_DEFAULT = 2;
export const BOOK_LIVE_BP_DEFAULT = 100;
export const BOOK_LIVE_KBPS_DEFAULT = 8;
export const BOOK_LIVE_MAX_CLIENTS = 2;
/** Kommentar-Herzschlag (die API trennt einen stummen Upstream nach 10 s). */
export const BOOK_LIVE_KEEPALIVE_MS = 2_000;
export const BOOK_LIVE_MAX_BUFFER = 1024 * 1024;
/** Fenster der Bandbreitenmessung. */
export const BOOK_LIVE_RATE_WINDOW_MS = 10_000;

export interface BookTapOptions {
  hz?: number;
  bp?: number;
  kbps?: number;
  /** Zeilenraster je Symbol (price_unit). */
  grid: Record<string, number>;
  maxClients?: number;
  keepaliveMs?: number;
  maxBuffer?: number;
  now?: () => number;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
}

interface SymTap {
  name: string;
  grid: number;
  last: DepthState;
  dseq: number;
  status: BookLiveStatus | null;
  /** aktueller Takt (ms) und nächster Durchgang */
  periodMs: number;
  nextAt: number;
  /** gesendete Bytes (Tiefe) je Zeitpunkt, für die gleitende Messung */
  sent: { t: number; b: number }[];
  bytes: number;
  messages: number;
  liqs: number;
  throttled: number;
}

export class BookTap {
  private readonly rec: BookRecorder;
  private readonly o: Required<Omit<BookTapOptions, 'log'>> & Pick<BookTapOptions, 'log'>;
  private readonly syms = new Map<string, SymTap>();
  private readonly clients = new Set<ServerResponse>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private keepalive: ReturnType<typeof setInterval> | null = null;
  private lastErrorLog = 0;
  readonly stats = {
    errors: 0,
    lastError: null as string | null,
    messages: 0,
    bytes: 0,
    snaps: 0,
    deltas: 0,
    /** gebaute Tiefenstände (ohne Clients keine) */
    builds: 0,
    liqs: 0,
    rejected: 0,
    dropped: 0,
    maxMsgBytes: 0,
  };

  constructor(rec: BookRecorder, o: BookTapOptions) {
    this.rec = rec;
    this.o = {
      hz: BOOK_LIVE_HZ_DEFAULT,
      bp: BOOK_LIVE_BP_DEFAULT,
      kbps: BOOK_LIVE_KBPS_DEFAULT,
      maxClients: BOOK_LIVE_MAX_CLIENTS,
      keepaliveMs: BOOK_LIVE_KEEPALIVE_MS,
      maxBuffer: BOOK_LIVE_MAX_BUFFER,
      now: Date.now,
      ...o,
    };
    const base = Math.round(1000 / this.o.hz);
    for (const name of rec.sym.keys()) {
      const grid = this.o.grid[name];
      if (!grid || !Number.isSafeInteger(grid) || grid <= 0) throw new Error(`Raster für ${name}`);
      this.syms.set(name, {
        name,
        grid,
        last: emptyDepth(grid),
        dseq: 0,
        status: null,
        periodMs: base,
        nextAt: 0,
        sent: [],
        bytes: 0,
        messages: 0,
        liqs: 0,
        throttled: 0,
      });
    }
  }

  get basePeriodMs(): number {
    return Math.round(1000 / this.o.hz);
  }

  start(): void {
    if (this.timer) return;
    // feiner Takt; je Symbol entscheidet nextAt (adaptive Drossel)
    this.timer = setInterval(() => this.poll(), Math.max(50, Math.floor(this.basePeriodMs / 2)));
    this.timer.unref?.();
    this.keepalive = setInterval(() => this.write(': k\n\n'), this.o.keepaliveMs);
    this.keepalive.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.keepalive) clearInterval(this.keepalive);
    this.timer = this.keepalive = null;
    for (const c of this.clients) c.end();
    this.clients.clear();
  }

  get clientCount(): number {
    return this.clients.size;
  }

  /** GET /live: Kopfzeilen, je Symbol bstat + dsnap, danach alle Nachrichten. */
  attach(_req: IncomingMessage, res: ServerResponse): void {
    res.on('error', () => this.clients.delete(res));
    try {
      if (this.clients.size >= this.o.maxClients) {
        this.stats.rejected++;
        res.writeHead(503, { 'content-type': 'text/plain', 'retry-after': '10' });
        res.end('zu viele Live-Clients\n');
        return;
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      let out = ': ok\n\n';
      const now = this.o.now();
      for (const st of this.syms.values()) {
        try {
          const status = this.statusOf(st.name);
          st.status = status;
          out += this.sse({
            v: BOOK_WIRE_VERSION,
            t: 'bstat',
            sym: st.name,
            serverMs: now,
            status,
          });
          // erster Client: Stand frisch bauen (ohne Clients wurde nichts gebaut); mit weiteren
          // Clients den zuletzt gesendeten Stand (deren Deltas bauen darauf auf)
          if (this.clients.size === 0) {
            st.last = this.build(st);
            st.dseq++;
            st.nextAt = now + st.periodMs;
          }
          out += this.sse(depthSnapMsg(st.name, st.last, st.dseq, now));
          this.stats.snaps++;
        } catch (e) {
          this.fail(e);
        }
      }
      res.write(out);
      this.clients.add(res);
      res.on('close', () => this.clients.delete(res));
    } catch (e) {
      this.fail(e);
      try {
        if (res.headersSent) res.destroy();
        else res.writeHead(500).end();
      } catch {
        /* weg */
      }
    }
  }

  /** Liquidation (nach der Duplikatprüfung des Recorders). Wirft nie. */
  liq(sym: string, ev: LiqEvent): void {
    try {
      const st = this.syms.get(sym);
      if (!st) return;
      const live: LiveLiq = {
        T: ev.T,
        pos: liqPosOfOrderSide(ev.side),
        px: ev.px,
        ap: ev.avgPx,
        q: ev.qty,
        z: ev.filled,
        X: ev.status,
      };
      st.liqs++;
      this.stats.liqs++;
      this.emit(
        st,
        { v: BOOK_WIRE_VERSION, t: 'liq', sym, serverMs: this.o.now(), ev: live },
        false,
      );
    } catch (e) {
      this.fail(e);
    }
  }

  private statusOf(name: string): BookLiveStatus {
    const s = this.rec.sym.get(name)!;
    return {
      recorder: true,
      depthWs: this.rec.depth.up,
      synced: s.book.sync.state === 'synced',
      liqWs: this.rec.liqFeed.up,
    };
  }

  /** Ein Durchgang (Timer; öffentlich für Tests). Wirft nie. */
  poll(): void {
    const now = this.o.now();
    for (const st of this.syms.values()) {
      try {
        this.pollSym(st, now);
      } catch (e) {
        this.fail(e);
      }
    }
  }

  private pollSym(st: SymTap, now: number): void {
    const status = this.statusOf(st.name);
    const p = st.status;
    if (
      !p ||
      p.depthWs !== status.depthWs ||
      p.synced !== status.synced ||
      p.liqWs !== status.liqWs
    ) {
      st.status = status;
      this.emit(
        st,
        { v: BOOK_WIRE_VERSION, t: 'bstat', sym: st.name, serverMs: now, status },
        false,
      );
    }
    // ohne Clients keine Tiefe bauen und keine Drossel führen (beim Verbinden frisch, attach)
    if (this.clients.size === 0) {
      st.sent.length = 0;
      st.periodMs = this.basePeriodMs;
      return;
    }
    if (now < st.nextAt) return;
    this.adapt(st, now);
    st.nextAt = now + st.periodMs;
    const next = this.build(st);
    const m = depthDeltaMsg(st.name, st.last, next, st.dseq + 1, now);
    if (!m) return;
    st.dseq++;
    st.last = next;
    this.stats.deltas++;
    this.emit(st, m, true);
  }

  /** Tiefenstand aus dem lokalen Buch (nur lesend). */
  private build(st: SymTap): DepthState {
    const sync = this.rec.sym.get(st.name)!.book.sync;
    this.stats.builds++;
    return buildDepth({
      bids: sync.bids,
      asks: sync.asks,
      coverage: sync.coverage,
      synced: sync.state === 'synced',
      T: sync.lastT || null,
      grid: st.grid,
      bp: this.o.bp,
    });
  }

  /** Takt anpassen: gleitende Bytes/s der Tiefe gegen das Budget. */
  private adapt(st: SymTap, now: number): void {
    const from = now - BOOK_LIVE_RATE_WINDOW_MS;
    while (st.sent.length && st.sent[0]!.t < from) st.sent.shift();
    const bps = st.sent.reduce((a, x) => a + x.b, 0) / (BOOK_LIVE_RATE_WINDOW_MS / 1000);
    const budget = this.o.kbps * 1024;
    const base = this.basePeriodMs;
    if (bps > budget && st.periodMs < 1000) {
      st.periodMs = Math.min(1000, st.periodMs * 2);
      st.throttled++;
      this.o.log?.('book live tap throttled', {
        symbol: st.name,
        bps: Math.round(bps),
        periodMs: st.periodMs,
      });
    } else if (bps < budget / 2 && st.periodMs > base) {
      st.periodMs = Math.max(base, Math.round(st.periodMs / 2));
    }
  }

  /** Bytes/s der Tiefe je Symbol (gleitend, 10 s) – Health, Messung. */
  rates(): Record<string, { bytesPerS: number; periodMs: number; dseq: number; liqs: number }> {
    const now = this.o.now();
    const out: Record<string, { bytesPerS: number; periodMs: number; dseq: number; liqs: number }> =
      {};
    for (const st of this.syms.values()) {
      const b = st.sent
        .filter((x) => x.t >= now - BOOK_LIVE_RATE_WINDOW_MS)
        .reduce((a, x) => a + x.b, 0);
      out[st.name] = {
        bytesPerS: Math.round(b / (BOOK_LIVE_RATE_WINDOW_MS / 1000)),
        periodMs: st.periodMs,
        dseq: st.dseq,
        liqs: st.liqs,
      };
    }
    return out;
  }

  health() {
    return {
      clients: this.clients.size,
      hz: this.o.hz,
      bp: this.o.bp,
      ...this.stats,
      symbols: this.rates(),
    };
  }

  private sse(m: BookLiveMsg): string {
    return `data: ${JSON.stringify(m)}\n\n`;
  }

  private emit(st: SymTap, m: BookLiveMsg, depth: boolean): void {
    const s = this.sse(m);
    this.stats.messages++;
    this.stats.bytes += s.length;
    st.messages++;
    st.bytes += s.length;
    if (depth) st.sent.push({ t: m.serverMs, b: s.length });
    if (s.length > this.stats.maxMsgBytes) this.stats.maxMsgBytes = s.length;
    this.write(s);
  }

  private write(s: string): void {
    for (const c of this.clients) {
      if (c.writableLength > this.o.maxBuffer) {
        this.clients.delete(c);
        this.stats.dropped++;
        c.destroy();
        continue;
      }
      c.write(s);
    }
  }

  private fail(e: unknown): void {
    this.stats.errors++;
    this.stats.lastError = e instanceof Error ? e.message : String(e);
    const now = this.o.now();
    if (now - this.lastErrorLog > 60_000) {
      this.lastErrorLog = now;
      this.o.log?.('book live tap error', {
        error: this.stats.lastError,
        errors: this.stats.errors,
      });
    }
  }
}
