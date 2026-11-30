// Live-Verbindungen der App (Etappe 6): genau EINE SSE-Verbindung (/api/v1/live) je Symbol, gleich wie
// viele Panels es zeigen. Jedes Panel hält ein Abonnement (LiveSub) mit derselben Oberfläche wie bisher
// der eigene LiveClient (book, uiState, paused, health, stats, setSymbol, close); dahinter teilen sich
// Abonnements desselben Symbols einen LiveClient samt LiveBook (Referenzzählung). Jedes Panel berechnet
// seine Naht DB/Live je Zeitrahmen selbst aus dem gemeinsamen LiveBook.
//
//  - Symbolwechsel eines Abonnements: erst das alte freigeben (die Verbindung schließt nur, wenn kein
//    anderes Panel sie braucht), dann das neue holen (eine neue Verbindung nur, wenn noch keine besteht).
//    So sind nie mehr Verbindungen offen als verschiedene Symbole angezeigt werden (≤ 2 bei zwei Panels).
//  - Unsichtbarer Tab, Neuverbinden, Stille-Wächter: unverändert im LiveClient (live.ts).
//  - onCount: Zahl offener Verbindungen geändert (der Abfrage-Begrenzer passt seine Kapazität an).
// Rein (ohne DOM, Fabrik/Timer/Dokument injizierbar), getestet in test/live-hub.test.ts.
//  - Kanäle (Etappe B): jedes Abonnement nennt, was seine sichtbaren Ebenen brauchen (liq, depth); die
//    Verbindung des Symbols fragt die Vereinigung an – aber nur Kanäle, die der Server anbietet
//    (/symbols live.channels, setOffered). Weiterhin EINE Verbindung je Symbol.
import { LiveClient, type LiveChannel, type LiveClientOptions, type LiveUiState } from './live.ts';
import type { BookLiveMsg, LiveMsg } from '@orderflow/core/browser';

export type LiveListener = (
  kind: LiveMsg['t'] | BookLiveMsg['t'] | 'conn',
  m?: LiveMsg | BookLiveMsg,
) => void;

interface Entry {
  client: LiveClient;
  subs: Set<LiveSub>;
}

export type LiveHubOptions = Omit<LiveClientOptions, 'onChange' | 'onChannelsRejected'> & {
  /** Zahl offener SSE-Verbindungen kann sich geändert haben */
  onCount?: () => void;
  /** Statusprüfung einer Live-URL (HEAD; Tests ersetzen sie) */
  probe?: (url: string) => Promise<number>;
};

export class LiveHub {
  private readonly entries = new Map<string, Entry>();
  private readonly o: LiveHubOptions;
  /** Zähler für Tests/Diagnose */
  readonly stats = { created: 0, closed: 0 };
  private lastOpen = 0;
  /** vom Server angebotene Kanäle (/symbols live.channels); ohne Angabe nur bars */
  private offered: readonly LiveChannel[] = ['bars'];

  /** Angebot des Servers (bei jedem /symbols-Ergebnis). Ändert ggf. die Kanäle offener Verbindungen. */
  setOffered(ch: readonly string[] | null | undefined): void {
    const next = (['bars', 'liq', 'depth'] as const).filter((c) => ch?.includes(c));
    if (next.join() === this.offered.join()) return;
    this.offered = next.length ? next : ['bars'];
    for (const sym of this.entries.keys()) this.updateChannels(sym);
  }

  /** Lehnt der Server ch ab (400)? Dann bis zum nächsten /symbols nur bars. Netzfehler: nichts. */
  private checkRejected(url: string): void {
    const f = this.o.probe ?? ((u: string) => fetch(u, { method: 'HEAD' }).then((r) => r.status));
    f(url).then(
      (status) => {
        if (status === 400) this.setOffered(['bars']);
      },
      () => {},
    );
  }

  offers(c: LiveChannel): boolean {
    return this.offered.includes(c);
  }

  /** @internal Kanäle der Verbindung eines Symbols = Vereinigung der Abonnements ∩ Angebot. */
  updateChannels(sym: string): void {
    const e = this.entries.get(sym);
    if (!e) return;
    const want = new Set<LiveChannel>(['bars']);
    for (const s of e.subs) for (const c of s.channels) if (this.offered.includes(c)) want.add(c);
    e.client.setChannels([...want]);
  }

  constructor(o: LiveHubOptions) {
    this.o = o;
  }

  /** Neues Abonnement (noch ohne Symbol). */
  subscribe(listener: LiveListener): LiveSub {
    return new LiveSub(this, listener);
  }

  /** Offene SSE-Verbindungen (verbindend oder verbunden). */
  get openCount(): number {
    let n = 0;
    for (const e of this.entries.values()) if (e.client.open) n++;
    return n;
  }

  /** Symbole mit Verbindung (auch pausiert, z. B. unsichtbarer Tab). */
  get symbols(): string[] {
    return [...this.entries.keys()];
  }

  refCount(sym: string): number {
    return this.entries.get(sym)?.subs.size ?? 0;
  }

  /** @internal */
  acquire(sym: string, sub: LiveSub): LiveClient {
    let e = this.entries.get(sym);
    if (!e) {
      const subs = new Set<LiveSub>();
      const client = new LiveClient({
        ...this.o,
        onChange: (k, m) => {
          for (const s of [...subs]) s.deliver(k, m);
          this.countChanged();
        },
        // älterer Server (z. B. nach einem Rollback): bis zum nächsten /symbols nur bars
        onChannelsRejected: (url) => this.checkRejected(url),
      });
      e = { client, subs };
      this.entries.set(sym, e);
      this.stats.created++;
      e.subs.add(sub);
      this.updateChannels(sym); // vor dem ersten Verbinden: gleich mit den richtigen Kanälen
      client.setSymbol(sym); // meldet 'conn' an alle (hier: nur sub)
      return client;
    }
    e.subs.add(sub);
    this.updateChannels(sym);
    // geteilte Verbindung: Stand sofort melden (ein vorhandenes LiveBook gilt auch für dieses Panel)
    sub.deliver('conn');
    return e.client;
  }

  /** @internal */
  release(sym: string, sub: LiveSub): void {
    const e = this.entries.get(sym);
    if (!e || !e.subs.delete(sub)) return;
    if (e.subs.size > 0) {
      this.updateChannels(sym);
      return;
    }
    this.entries.delete(sym);
    e.client.close();
    this.stats.closed++;
    this.countChanged();
  }

  /** Alles schließen (Tests, Abbau der App). */
  closeAll(): void {
    // jedes Abonnement gibt frei; die letzte Freigabe je Symbol schließt die Verbindung
    for (const e of [...this.entries.values()]) for (const s of [...e.subs]) s.close();
  }

  private countChanged(): void {
    const n = this.openCount;
    if (n === this.lastOpen) return;
    this.lastOpen = n;
    this.o.onCount?.();
  }
}

/** Abonnement eines Panels: Oberfläche wie LiveClient, dahinter die geteilte Verbindung des Symbols. */
export class LiveSub {
  private readonly hub: LiveHub;
  private listener: LiveListener | null;
  private sym: string | null = null;
  private client: LiveClient | null = null;
  private closed = false;
  private detached = false;
  /** Kanäle, die die sichtbaren Ebenen dieses Panels brauchen (liq, depth) */
  channels: readonly LiveChannel[] = [];

  constructor(hub: LiveHub, listener: LiveListener) {
    this.hub = hub;
    this.listener = listener;
  }

  get symbol(): string | null {
    return this.sym;
  }

  get book() {
    return this.client?.book ?? null;
  }

  /** Buch/Liquidationen der geteilten Verbindung (null ohne Kanäle liq/depth) */
  get bookLive() {
    return this.client?.bookLive ?? null;
  }

  /** Bietet der Server diesen Kanal an? */
  offers(c: LiveChannel): boolean {
    return this.hub.offers(c);
  }

  /** Kanäle dieses Panels setzen (z. B. Ebene „Tiefe" an/aus); die Verbindung folgt entprellt. */
  setChannels(ch: readonly LiveChannel[]): void {
    const norm = (['liq', 'depth'] as const).filter((c) => ch.includes(c));
    if (norm.join() === this.channels.join()) return;
    this.channels = norm;
    if (this.sym !== null && !this.detached && !this.closed) this.hub.updateChannels(this.sym);
  }

  get connected(): boolean {
    return this.client?.connected ?? false;
  }

  get paused(): boolean {
    return this.client?.paused ?? false;
  }

  get health() {
    return this.client?.health ?? null;
  }

  get stats() {
    return (
      this.client?.stats ?? {
        connects: 0,
        gaps: 0,
        invalid: 0,
        messages: 0,
        silences: 0,
        bookMessages: 0,
        bookBytes: 0,
        depthGaps: 0,
      }
    );
  }

  uiState(): LiveUiState {
    return this.client?.uiState() ?? 'disconnected';
  }

  /**
   * Symbol wechseln: altes freigeben, dann das neue holen (siehe Kopf). Ruhend (detach) wird es nur
   * vorgemerkt und bei attach() verbunden.
   */
  setSymbol(sym: string): void {
    if (this.closed || sym === this.sym) return;
    const old = this.sym;
    this.sym = sym;
    if (this.detached) return;
    this.client = null;
    if (old !== null) this.hub.release(old, this);
    this.client = this.hub.acquire(sym, this);
  }

  /** ruht (z. B. Panel zeigt TPO): Verbindung freigegeben, Symbol vorgemerkt */
  get isDetached(): boolean {
    return this.detached;
  }

  /** Verbindung freigeben, solange das Panel sie nicht braucht (TPO-Ansicht, Etappe 6). */
  detach(): void {
    if (this.closed || this.detached) return;
    this.detached = true;
    const s = this.sym;
    this.client = null;
    if (s !== null) this.hub.release(s, this);
    this.listener?.('conn');
  }

  /** Wieder verbinden (bzw. die geteilte Verbindung des Symbols mitnutzen). */
  attach(): void {
    if (this.closed || !this.detached) return;
    this.detached = false;
    if (this.sym !== null) this.client = this.hub.acquire(this.sym, this);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const s = this.sym;
    this.sym = null;
    this.client = null;
    this.listener = null;
    if (s !== null && !this.detached) this.hub.release(s, this);
  }

  /** @internal */
  deliver(kind: LiveMsg['t'] | BookLiveMsg['t'] | 'conn', m?: LiveMsg | BookLiveMsg): void {
    if (this.closed) return;
    this.listener?.(kind, m);
  }
}
