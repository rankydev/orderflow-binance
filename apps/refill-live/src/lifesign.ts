// Lebenszeichen der Trades (Konzept §3.3, nach Review B1 neu gefasst): Kommen keine Trades, darf der Detektor den
// Wasserstand der Trades nur vorrücken, wenn er sicher sein kann, dass keine älteren mehr kommen. Er weiß nur, was
// ein echter Dienst wissen kann:
//   - wann zuletzt Trades in der Spool erschienen (Serverzeit) und deren T;
//   - eine Antwort der Recorder-Health (höchstens alle `healthEveryMs` angefragt, nur bei Stille), mit Empfangszeit;
//     „ok" heißt verbunden, keine offene Lücke, Spool an. Sie zählt erst, wenn sie mindestens einen Flush-Takt
//     (`flushWaitMs`) nach Beginn der Stille empfangen wurde, und höchstens `healthMaxAgeMs` lang;
//   - T(Buch).
// Wasserstand = min(T(Buch), Empfangszeit der Antwort − sicherer Abstand). Der Abstand deckt Verzug vor und im
// Recorder (Börse/Netz liefert spät, blockierte Ereignisschleife, Flush ≤ 1 s); er hängt nicht von der Blocklänge
// des Buchs ab. Ohne gültige Antwort: kein Vorrücken. Nach `stallMs` ohne Trades und ohne Lebenszeichen: Stillstand
// (`trades_stall`) – der Aufrufer kennzeichnet den Zeitraum und rückt auf T(Buch) vor („keine Aussage" statt Warten
// ohne Ende).

export interface HealthAnswer {
  /** Serverzeit des Empfangs */
  receivedAt: number;
  ok: boolean;
  reason?: string;
}

/** Recorder-Health (Server: HTTP im Compose-Netz; Wiedergabe: Modell). */
export interface HealthSource {
  /** Anfrage stellen (asynchron; die Antwort kommt später über latest) */
  request(now: number): void;
  /** zuletzt empfangene Antwort bis `now` (oder null) */
  latest(now: number): HealthAnswer | null;
}

export interface LifesignOptions {
  /** sicherer Abstand (ms) */
  marginMs: number;
  flushWaitMs?: number;
  healthEveryMs?: number;
  healthMaxAgeMs?: number;
  /** Stillstand ohne Lebenszeichen, danach `trades_stall` */
  stallMs?: number;
  /** ab dieser Stille wird die Health gefragt */
  askAfterMs?: number;
}

export interface LifesignStats {
  requests: number;
  answersUsed: number;
  advances: number;
  stalls: number;
}

export type LifesignResult =
  { k: 'none' } | { k: 'advance'; horizon: number } | { k: 'stall'; from: number; to: number };

export class Lifesign {
  readonly marginMs: number;
  private readonly flushWaitMs: number;
  private readonly healthEveryMs: number;
  private readonly healthMaxAgeMs: number;
  private readonly stallMs: number;
  private readonly askAfterMs: number;
  private readonly health: HealthSource | null;
  private lastTradeAt = -Infinity;
  private lastTradeT = -Infinity;
  private lastRequest = -Infinity;
  private lastProgressAt = -Infinity;
  private stalledFrom: number | null = null;
  readonly stats: LifesignStats = { requests: 0, answersUsed: 0, advances: 0, stalls: 0 };

  constructor(o: LifesignOptions, health: HealthSource | null) {
    this.marginMs = o.marginMs;
    this.flushWaitMs = o.flushWaitMs ?? 1_000;
    this.healthEveryMs = o.healthEveryMs ?? 5_000;
    this.healthMaxAgeMs = o.healthMaxAgeMs ?? 5_000;
    this.stallMs = o.stallMs ?? 15 * 60_000;
    this.askAfterMs = o.askAfterMs ?? 1_000;
    this.health = health;
  }

  /** Nach jeder Lesung der Spool: Trades gesehen? (Serverzeit, letztes T) */
  onTrades(now: number, lastT: number | null): void {
    if (lastT === null) return;
    this.lastTradeAt = now;
    this.lastTradeT = Math.max(this.lastTradeT, lastT);
    this.lastProgressAt = now;
    this.stalledFrom = null;
  }

  /** Entscheidung für diese Lesung (nur bei Stille relevant). */
  decide(now: number, bookT: number): LifesignResult {
    if (!Number.isFinite(this.lastProgressAt)) this.lastProgressAt = now;
    const silence = now - this.lastTradeAt;
    if (silence < this.askAfterMs) return { k: 'none' };
    if (this.health && now - this.lastRequest >= this.healthEveryMs) {
      this.lastRequest = now;
      this.stats.requests++;
      this.health.request(now);
    }
    const a = this.health?.latest(now) ?? null;
    if (
      a &&
      a.ok &&
      a.receivedAt >= this.lastTradeAt + this.flushWaitMs &&
      now - a.receivedAt <= this.healthMaxAgeMs
    ) {
      const h = Math.min(bookT, a.receivedAt - this.marginMs);
      if (Number.isFinite(h)) {
        this.stats.answersUsed++;
        this.stats.advances++;
        this.lastProgressAt = now;
        return { k: 'advance', horizon: h };
      }
    }
    if (now - this.lastProgressAt >= this.stallMs && Number.isFinite(bookT)) {
      const from = this.stalledFrom ?? (Number.isFinite(this.lastTradeT) ? this.lastTradeT : bookT);
      if (bookT > from) {
        this.stats.stalls++;
        this.stalledFrom = bookT;
        return { k: 'stall', from, to: bookT };
      }
    }
    return { k: 'none' };
  }
}
