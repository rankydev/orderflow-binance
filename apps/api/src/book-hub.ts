// Verteiler für Orderbuch und Liquidationen (KONZEPT §13.11, Etappe B): genau eine Upstream-Verbindung zur
// Live-Tap des Book-Recorders (OF_API_BOOK_LIVE_URL, SSE GET /live), Zustand je Symbol (bstat, DepthBook),
// Verteilung über DIESELBE Client-Verbindung wie die Bars (GET /api/v1/live?sym=…&ch=bars,liq,depth). Der
// LiveHub meldet Clients mit liq/depth hier an und stellt das Schreiben (Gegendruck, Keepalive, Grenze).
//
//  - Neuer Client: sofort bstat (bzw. „Book-Recorder nicht erreichbar") und, bei depth, ein dsnap aus dem
//    Stand des Verteilers mit eigener Folgenummer dseq; danach jede Änderung (ddelta mit dseq + 1).
//  - Upstream-dseq wird geprüft: Sprung → Upstream neu verbinden (der neue Strom beginnt mit dsnap, der
//    als dsnap mit eigener Nummer weitergeht).
//  - Upstream weg/stumm: bstat {recorder: false} an alle Book-Clients, alle statusEveryMs wiederholt. Der
//    Bars-Strom (anderer Upstream) läuft davon unberührt weiter.
//  - liq an Clients mit liq, Tiefe nur an Clients mit depth (Bandbreite nur, wo eine Tiefenleiste sichtbar).
import type { ServerResponse } from 'node:http';
import {
  BOOK_STATUS_DOWN,
  BOOK_WIRE_VERSION,
  DepthBook,
  depthSnapMsg,
  emptyDepth,
  parseBookLiveMsg,
  type BookLiveMsg,
  type BookLiveStatus,
  type BstatMsg,
  type LiveChannel,
} from '@orderflow/core';
import { runSseUpstream } from './sse-upstream.ts';

export const BOOK_STATUS_EVERY_MS = 5_000;
/** Die Tap sendet mindestens alle 2 s einen Kommentar. */
export const BOOK_UPSTREAM_IDLE_MS = 10_000;

export interface BookHubOptions {
  url: string;
  statusEveryMs?: number;
  idleMs?: number;
  fetchFn?: typeof fetch;
  log?: (level: 'info' | 'warn', msg: string, obj?: Record<string, unknown>) => void;
}

type Writer = (s: string) => void;

interface Sub {
  liq: boolean;
  depth: boolean;
  write: Writer;
}

interface SymState {
  status: BookLiveStatus;
  serverMs: number;
  up: DepthBook;
  /** eigene Folgenummer der Tiefe an die Clients */
  outSeq: number;
}

export class BookHub {
  readonly stats = {
    upstreamConnected: false,
    upstreamReconnects: 0,
    upstreamMessages: 0,
    upstreamGaps: 0,
    upstreamInvalid: 0,
    upstreamIdleAborts: 0,
    lastError: null as string | null,
    clients: 0,
    liqOut: 0,
    depthMessagesOut: 0,
    depthBytesOut: 0,
    liqBytesOut: 0,
    statusBytesOut: 0,
  };
  private readonly o: BookHubOptions & { statusEveryMs: number; idleMs: number };
  private readonly syms = new Map<string, SymState>();
  private readonly subs = new Map<string, Map<ServerResponse, Sub>>();
  private readonly ac = new AbortController();
  private loop: Promise<void> | null = null;
  private statusTimer: ReturnType<typeof setInterval> | null = null;

  constructor(o: BookHubOptions) {
    this.o = { statusEveryMs: BOOK_STATUS_EVERY_MS, idleMs: BOOK_UPSTREAM_IDLE_MS, ...o };
  }

  start(): void {
    this.statusTimer ??= setInterval(() => {
      if (!this.stats.upstreamConnected) this.broadcastDown();
    }, this.o.statusEveryMs);
    this.statusTimer.unref();
    this.loop ??= runSseUpstream({
      url: this.o.url,
      signal: this.ac.signal,
      idleMs: this.o.idleMs,
      ...(this.o.fetchFn ? { fetchFn: this.o.fetchFn } : {}),
      onConnected: () => {
        this.stats.upstreamConnected = true;
        this.stats.lastError = null;
        this.o.log?.('info', 'book upstream connected', { url: this.o.url });
      },
      onDown: (err, wasConnected, idle) => {
        this.stats.lastError = err;
        this.stats.upstreamReconnects++;
        if (idle) this.stats.upstreamIdleAborts++;
        // Book-Recorder läuft nicht (optional, Profil book): nur beim Verlust laut melden
        if (wasConnected) this.o.log?.('warn', 'book upstream lost', { error: err });
        this.upstreamDown();
      },
      onData: (data) => this.dispatch(data),
    });
  }

  async stop(): Promise<void> {
    this.ac.abort();
    if (this.statusTimer) clearInterval(this.statusTimer);
    this.statusTimer = null;
    this.subs.clear();
    await this.loop?.catch(() => {});
  }

  /** Client mit liq/depth anmelden (Schreiben über den LiveHub); sendet sofort den Stand. */
  add(sym: string, res: ServerResponse, ch: readonly LiveChannel[], write: Writer): void {
    const sub: Sub = { liq: ch.includes('liq'), depth: ch.includes('depth'), write };
    if (!sub.liq && !sub.depth) return;
    let m = this.subs.get(sym);
    if (!m) this.subs.set(sym, (m = new Map()));
    m.set(res, sub);
    this.stats.clients = this.count();
    const st = this.state(sym);
    let out = this.sse({
      v: BOOK_WIRE_VERSION,
      t: 'bstat',
      sym,
      // Uhr der API beim Anmelden (nicht die Zeit der letzten Upstream-Nachricht, die alt sein kann):
      // der Browser nimmt sie als Beginn seiner Live-Liquidationen (Naht)
      serverMs: Date.now(),
      // Upstream da, aber das Symbol unbekannt (Book-Recorder zeichnet es nicht auf): erreichbar,
      // ohne Ströme – nie „nicht erreichbar"
      status: !this.stats.upstreamConnected
        ? { ...BOOK_STATUS_DOWN }
        : st.serverMs > 0
          ? st.status
          : { recorder: true, depthWs: false, synced: false, liqWs: false },
    });
    if (sub.depth) out += this.sse(depthSnapMsg(sym, st.up.state, st.outSeq, st.serverMs));
    write(out);
  }

  remove(sym: string, res: ServerResponse): void {
    this.subs.get(sym)?.delete(res);
    this.stats.clients = this.count();
  }

  private count(): number {
    let n = 0;
    for (const m of this.subs.values()) n += m.size;
    return n;
  }

  private state(sym: string): SymState {
    let s = this.syms.get(sym);
    if (!s) {
      s = { status: { ...BOOK_STATUS_DOWN }, serverMs: 0, up: new DepthBook(sym), outSeq: 0 };
      s.up.state = emptyDepth(1);
      this.syms.set(sym, s);
    }
    return s;
  }

  /** Eine Upstream-Nachricht (öffentlich für Tests); false = Folgenummernsprung → neu verbinden. */
  onUpstream(m: BookLiveMsg): boolean {
    this.stats.upstreamMessages++;
    const st = this.state(m.sym);
    st.serverMs = m.serverMs;
    switch (m.t) {
      case 'bstat':
        st.status = { ...m.status };
        this.broadcast(m.sym, this.sse(m), () => true, 'status');
        return true;
      case 'liq':
        this.broadcast(m.sym, this.sse(m), (s) => s.liq, 'liq');
        return true;
      case 'dsnap':
      case 'ddelta': {
        const r = st.up.apply(m);
        if (r === 'duplicate') return true;
        if (r === 'gap' || r === 'nosnap') {
          this.stats.upstreamGaps++;
          return false;
        }
        if (r === 'invalid') {
          this.stats.upstreamInvalid++;
          return true;
        }
        st.outSeq++;
        const out =
          m.t === 'dsnap'
            ? depthSnapMsg(m.sym, st.up.state, st.outSeq, m.serverMs)
            : { ...m, dseq: st.outSeq };
        this.broadcast(m.sym, this.sse(out), (s) => s.depth, 'depth');
        return true;
      }
    }
  }

  private upstreamDown(): void {
    this.stats.upstreamConnected = false;
    // der Tiefenstand des alten Upstreams gilt nicht mehr: der neue beginnt mit dsnap
    for (const st of this.syms.values()) st.up.reset();
    this.broadcastDown();
  }

  private broadcastDown(): void {
    for (const [sym, st] of this.syms) {
      st.status = { ...BOOK_STATUS_DOWN };
      const m: BstatMsg = {
        v: BOOK_WIRE_VERSION,
        t: 'bstat',
        sym,
        serverMs: st.serverMs,
        status: { ...BOOK_STATUS_DOWN },
      };
      this.broadcast(sym, this.sse(m), () => true, 'status');
    }
    // Clients eines Symbols ohne Zustand bekommen den Ausfall bei der Anmeldung (add)
    for (const [sym, m] of this.subs)
      if (!this.syms.has(sym))
        for (const s of m.values())
          s.write(
            this.sse({
              v: BOOK_WIRE_VERSION,
              t: 'bstat',
              sym,
              serverMs: 0,
              status: { ...BOOK_STATUS_DOWN },
            }),
          );
  }

  private sse(m: BookLiveMsg): string {
    return `data: ${JSON.stringify(m)}\n\n`;
  }

  private broadcast(
    sym: string,
    s: string,
    want: (sub: Sub) => boolean,
    kind: 'status' | 'liq' | 'depth',
  ): void {
    const m = this.subs.get(sym);
    if (!m) return;
    for (const sub of [...m.values()]) {
      if (!want(sub)) continue;
      sub.write(s);
      if (kind === 'depth') {
        this.stats.depthMessagesOut++;
        this.stats.depthBytesOut += s.length;
      } else if (kind === 'liq') {
        this.stats.liqOut++;
        this.stats.liqBytesOut += s.length;
      } else this.stats.statusBytesOut += s.length;
    }
  }

  /** Ein SSE-data-Block. */
  private dispatch(data: string): boolean {
    let v: unknown;
    try {
      v = JSON.parse(data);
    } catch {
      this.stats.upstreamInvalid++;
      return true;
    }
    const m = parseBookLiveMsg(v);
    if (!m) {
      this.stats.upstreamInvalid++;
      return true;
    }
    return this.onUpstream(m);
  }
}
