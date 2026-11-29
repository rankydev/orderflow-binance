// WebSocket-Verbindung mit geplantem Wechsel (vor Ablauf der 24 h) und Überlappung. Die neue
// Verbindung läuft parallel; ihre Nachrichten gehen als „secondary" an den Empfänger, der entscheidet,
// wann umgeschaltet wird (promote). Stille → Neuaufbau mit exponentiellem Backoff. Socket-Fabrik und
// Uhr sind injizierbar (Tests). Eigene Implementierung (nicht die des Trade-Recorders): beide
// Prozesse teilen keinen Code mit Laufzeitzustand.

export interface SocketLike {
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  close(code?: number, reason?: string): void;
}

export type SocketFactory = (url: string) => SocketLike;
export type Role = 'primary' | 'secondary';

export interface DualFeedOptions {
  url: string;
  factory: SocketFactory;
  onMessage: (role: Role, stream: string, data: unknown) => void;
  /** primary verbunden (erste Nachricht) bzw. verloren (Grund). */
  onUp?: () => void;
  onDown?: (reason: string) => void;
  /** Wechsel begonnen (secondary offen) / abgeschlossen / abgebrochen. */
  onRotation?: (phase: 'start' | 'done' | 'abort', info: string) => void;
  rotateAfterMs?: number;
  /** Höchstdauer der Überlappung, bevor der Wechsel abgebrochen wird. */
  rotateTimeoutMs?: number;
  silenceMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

interface Conn {
  sock: SocketLike;
  openedAt: number;
  lastMsg: number;
  gotData: boolean;
}

export class DualFeed {
  private readonly o: Required<Omit<DualFeedOptions, 'onUp' | 'onDown' | 'onRotation'>> &
    Pick<DualFeedOptions, 'onUp' | 'onDown' | 'onRotation'>;
  private primary: Conn | null = null;
  private secondary: Conn | null = null;
  private attempt = 0;
  private stopped = true;
  private timer: unknown = null;
  private reconnectPending = false;
  up = false;
  reconnects = 0;
  rotations = 0;
  rotationAborts = 0;
  messages = 0;
  lastMsgAt = 0;

  constructor(o: DualFeedOptions) {
    this.o = {
      rotateAfterMs: 23 * 3600_000,
      rotateTimeoutMs: 60_000,
      silenceMs: 15_000,
      now: Date.now,
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (t) => clearTimeout(t as NodeJS.Timeout),
      ...o,
    };
  }

  get rotating(): boolean {
    return this.secondary !== null;
  }

  start(): void {
    this.stopped = false;
    this.connect();
    this.tick();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) this.o.clearTimer(this.timer);
    this.primary?.sock.close(1000, 'stop');
    this.secondary?.sock.close(1000, 'stop');
    this.primary = null;
    this.secondary = null;
    if (this.up) {
      this.up = false;
      this.o.onDown?.('stop');
    }
  }

  lastMessageAgeMs(): number {
    return this.lastMsgAt ? this.o.now() - this.lastMsgAt : Infinity;
  }

  private tick(): void {
    if (this.stopped) return;
    const now = this.o.now();
    const p = this.primary;
    if (p && p.gotData && now - p.lastMsg > this.o.silenceMs) {
      this.drop(p, `keine Nachricht seit ${now - p.lastMsg} ms`);
    } else if (p && !p.gotData && now - p.openedAt > this.o.silenceMs * 2) {
      this.drop(p, 'keine erste Nachricht');
    }
    const s = this.secondary;
    if (s && now - s.openedAt > this.o.rotateTimeoutMs) {
      this.secondary = null;
      s.sock.close(1000, 'rotation timeout');
      this.rotationAborts++;
      this.o.onRotation?.('abort', 'Zeitlimit der Überlappung');
    } else if (
      this.primary &&
      this.up &&
      !this.secondary &&
      now - this.primary.openedAt > this.o.rotateAfterMs
    ) {
      this.rotate();
    }
    this.timer = this.o.setTimer(() => this.tick(), 1000);
  }

  private wire(c: Conn): void {
    const s = c.sock;
    s.onopen = () => {
      c.openedAt = this.o.now();
    };
    s.onmessage = (ev) => {
      if (c !== this.primary && c !== this.secondary) return;
      const now = this.o.now();
      c.lastMsg = now;
      let msg: { stream?: string; data?: unknown };
      try {
        msg = JSON.parse(String(ev.data)) as { stream?: string; data?: unknown };
      } catch {
        return;
      }
      if (!msg.stream || msg.data === undefined) return;
      if (c === this.primary) {
        this.messages++;
        this.lastMsgAt = now;
        if (!c.gotData) {
          c.gotData = true;
          this.attempt = 0;
          if (!this.up) {
            this.up = true;
            this.o.onUp?.();
          }
        }
        this.o.onMessage('primary', msg.stream, msg.data);
      } else {
        c.gotData = true;
        this.o.onMessage('secondary', msg.stream, msg.data);
      }
    };
    s.onclose = (ev) => {
      if (c === this.secondary) {
        this.secondary = null;
        this.rotationAborts++;
        this.o.onRotation?.('abort', `secondary geschlossen (${ev.code ?? '?'})`);
        return;
      }
      if (c !== this.primary) return;
      this.drop(c, `geschlossen (${ev.code ?? '?'} ${ev.reason ?? ''})`);
    };
    s.onerror = () => {
      /* close folgt */
    };
  }

  private connect(): void {
    this.reconnectPending = false;
    const c: Conn = {
      sock: this.o.factory(this.o.url),
      openedAt: this.o.now(),
      lastMsg: 0,
      gotData: false,
    };
    this.primary = c;
    this.wire(c);
  }

  /** primary verloren: secondary mit Daten übernimmt sofort, sonst Neuaufbau mit Backoff. */
  private drop(c: Conn, reason: string): void {
    if (c !== this.primary) return;
    this.primary = null;
    c.sock.close(4000, 'drop');
    if (this.secondary && this.secondary.gotData) {
      // Übernahme ohne Unterbrechung des Empfangs (der Empfänger prüft die Folge)
      this.promote();
      return;
    }
    if (this.up) {
      this.up = false;
      this.o.onDown?.(reason);
    }
    this.secondary?.sock.close(1000, 'primary lost');
    this.secondary = null;
    if (!this.stopped) this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.reconnectPending) return;
    this.reconnectPending = true;
    const delay = Math.min(60_000, 1000 * 2 ** this.attempt);
    this.attempt++;
    this.reconnects++;
    this.o.setTimer(() => {
      if (!this.stopped && !this.primary) this.connect();
      else this.reconnectPending = false;
    }, delay);
  }

  /** Zweite Verbindung öffnen (geplanter Wechsel). */
  rotate(): void {
    if (this.secondary || !this.primary) return;
    const c: Conn = {
      sock: this.o.factory(this.o.url),
      openedAt: this.o.now(),
      lastMsg: 0,
      gotData: false,
    };
    this.secondary = c;
    this.wire(c);
    this.o.onRotation?.('start', 'zweite Verbindung geöffnet');
  }

  /** secondary wird primary; die alte Verbindung wird geschlossen. */
  promote(): void {
    const s = this.secondary;
    if (!s) return;
    const old = this.primary;
    this.secondary = null;
    this.primary = s;
    s.openedAt = this.o.now();
    this.rotations++;
    old?.sock.close(1000, 'rotation');
    if (!this.up) {
      this.up = true;
      this.o.onUp?.();
    }
    this.o.onRotation?.('done', 'umgeschaltet');
  }
}
