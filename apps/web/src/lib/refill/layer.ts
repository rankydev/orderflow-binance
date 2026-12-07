// Refill-Ebene (Etappe R3, vorläufig, docs/REFILL-API.md): vorläufige Refill-Kandidaten als Rauten am Preis der
// Stufe auf der Hauptpane (Kerzen und Footprint) und Bänder für Zeiträume ohne Daten („nicht berechnet",
// „Lücke", „Tag noch nicht abgeschlossen"). Laden wie Liquidationen/Big Trades: Abschnitte zu 1 000 Bars für
// den sichtbaren Bereich ± 1, Bedarf erst am Gestenende, hinter Kacheln/Bars zurückstehend; nicht finale
// Abschnitte nach 60 s neu. Kein Live-Anteil: die Nachrechnung rechnet nur abgeschlossene Tage.
//
// Formensprache: Rauten (Preisstufe) mit dunklem Rand – Bid-Stufe (Käufer laden nach) blau, Ask-Stufe
// (Verkäufer laden nach) orange; Größe nach G · P relativ zur Mindestgröße. Überlagernde Rauten derselben Seite
// werden (an Daten verankert, wie Liquidations-Kaskaden) zu einer Raute mit Doppelrand und „×n" gebündelt –
// in großen Zeitrahmen fallen so viele Kandidaten je Kerze zusammen. Nie „Iceberg".
import { decodeRfl, type RflCoverageSpan, type RflEventColumns } from '@orderflow/core/browser';
import type {
  IChartApi,
  IPanePrimitive,
  IPanePrimitivePaneView,
  IPrimitivePaneRenderer,
  PaneAttachedParameter,
  Time,
} from 'lightweight-charts';
import { logicalOfSec, lowerBound } from '../bigtrades/layer.ts';
import { HitGrid, wantedChunks } from '../bigtrades/model.ts';
import {
  clusterCellHyst,
  clusterMarks,
  drawnGroups,
  groupOf,
  type LiqGroup,
} from '../liq/model.ts';
import {
  plainFetch,
  RequestQueue,
  retryAfterMs,
  type FetchFn,
  type Want,
} from '../request-queue.ts';
import { chunkSpanSec } from '../tiles.ts';
import { displayZone, fmtShown, zoneLabel } from '../time-format.ts';
import type { BarItem, SymbolInfo } from '../types.ts';
import {
  fmtQty,
  fmtUsdtK,
  marksIn,
  rflBands,
  rflBarSums,
  rflMarkText,
  RFL_ASK_COLOR,
  RFL_BID_COLOR,
  RFL_LABEL,
  RFL_NOTE,
  RFL_OUTLINE,
  RFL_REASON_TEXT,
  rflRadius,
  RFL_SIDE_TEXT,
  type RflBarSum,
  type RflMark,
  type RflResolved,
} from './model.ts';

type Target = Parameters<IPrimitivePaneRenderer['draw']>[0];
type Scope = Parameters<Parameters<Target['useBitmapCoordinateSpace']>[0]>[0];

export interface RflHost {
  chart: IChartApi;
  apiBase: string;
  sym(): SymbolInfo | null;
  tf(): string;
  tfSec(): number;
  items(): readonly BarItem[];
  visibleTimeRange(): [number, number] | null;
  priceToY(price: number): number | null;
  busy(): boolean;
  gestureActive(): boolean;
}

export const RFL_NONFINAL_TTL_MS = 60_000;
export const RFL_REJECT_TTL_MS = 5 * 60_000;
export const RFL_MAX_CHUNKS = 24;
/**
 * Teilung bei 422 (zu viele gespeicherte Zeilen bzw. Ortsfilter zu weit), am SICHTBAREN Bereich ausgerichtet:
 * überschneidet ein abgelehntes Stück den sichtbaren Bereich, wird es zuerst an dessen Grenzen geschnitten (das
 * Sichtbare wird ein eigenes Stück), ein Stück ganz im Sichtbaren am Vorschlag des Servers (suggestTo). Stücke
 * außerhalb des Bildes werden nicht weiter geteilt, sondern zurückgestellt (Band „nicht geladen – wird beim
 * Hineinscrollen geladen") und erst geteilt, wenn sie ins Bild kommen. Höchstens RFL_MAX_PIECES Stücke je
 * Abschnitt; je Ansicht entstehen so nur Anfragen für das Sichtbare und seine beiden Ränder (2 gleichzeitig).
 */
export const RFL_MAX_PIECES = 16;
/** Längste Wartezeit der Bremse bei einem langsamen Server (ms). */
export const RFL_SLOW_MAX_MS = 60_000;
/** Die Steigerung der Bremse fällt erst zurück, wenn so lange (mindestens) kein Fehler kam (ms). */
export const RFL_SLOW_CALM_MS = 10_000;

/**
 * Bremse bei langsamem Server, gemeinsam für ALLE Refill-Ebenen derselben API-Basis (auch beide Panels im Split
 * View): nach einer vorübergehenden Ablehnung (5xx, 408/429, Netzwerkfehler/Zeitlimit) wird bis `until` nichts
 * Neues angefragt; die Wartezeit wächst je Fehler (2, 4, 8 … 60 s, mindestens Retry-After). Eine 2xx-Antwort hebt
 * die Pause NICHT auf (sie kann aus dem Browser-Cache stammen oder vor dem Fehler gestartet sein) und setzt die
 * Steigerung erst zurück, wenn seit dem letzten Fehler mindestens max(RFL_SLOW_CALM_MS, letzte Wartezeit)
 * vergangen ist – bei einem halb überlasteten Server steigt die Wartezeit also weiter.
 */
interface SlowBrake {
  until: number;
  fails: number;
  lastFail: number;
  lastWait: number;
}
const brakes = new Map<string, SlowBrake>();
function brakeOf(apiBase: string): SlowBrake {
  let b = brakes.get(apiBase);
  if (!b) brakes.set(apiBase, (b = { until: 0, fails: 0, lastFail: -Infinity, lastWait: 0 }));
  return b;
}
/** Nur für Tests: Bremsen aller API-Basen zurücksetzen. */
export function resetRefillBrakes(): void {
  brakes.clear();
}
export const RFL_CLUSTER_MARGIN = 16;
/** Mindestabstand (CSS-px) zweier Rauten derselben Seite, unter dem sie gebündelt werden. */
export const RFL_CLUSTER_PX = 12;
/**
 * Cache: höchstens so viele Antworten und Bytes (Spalten als Typed Arrays, ≈ 80 B je Kandidat; Marker-Objekte
 * entstehen nur für den sichtbaren Bereich). 24 MB ≈ 300 000 Kandidaten je Panel; viele kleine Stücke eines geteilten
 * Abschnitts zählen nach Bytes, nicht nach Anzahl.
 */
const RFL_CACHE_ENTRIES = 64;
export const RFL_CACHE_BYTES = 24 * 1024 * 1024;
const HOLD_MS = 150;
const MAX_HOLD_MS = 2_000;
/** Höchstzahl gezeichneter Marker (darüber nur die größten). */
export const RFL_MAX_DRAWN = 3000;

interface Entry {
  key: string;
  from: number;
  to: number;
  /** Kandidaten als Spalten (ts aufsteigend), Preisstellen für den Preis in USDT */
  ev: RflEventColumns;
  pd: number;
  bytes: number;
  bars: {
    bar: Int32Array;
    bidC: Int32Array;
    askC: Int32Array;
    bidG: Float64Array;
    askG: Float64Array;
  };
  coverage: RflCoverageSpan[];
  final: boolean;
  omitted: number;
  total: number;
  minUsdt: number;
  locMissingDays: number;
  loadedAt: number;
}

export interface RflReadout {
  available: boolean;
  enabled: boolean;
  params: RflResolved;
  /** wirksame Mindestgröße (≥ F der gespeicherten Tage) */
  minUsdt: number;
  /** Kandidaten im sichtbaren Bereich (geladen), davon Bid/Ask, gezeichnet (Bündel zählen einmal) */
  markers: number;
  bid: number;
  ask: number;
  drawn: number;
  clusters: number;
  /** Kandidaten im sichtbaren Bereich laut Bar-Summen (auch ausgedünnte) */
  visibleTotal: number;
  omitted: number;
  loading: number;
  /** gezeichnete Gruppen gekappt (nur die größten RFL_MAX_DRAWN) */
  capped: boolean;
  /** Ortsfilter: geladene Tage ohne Vortageslevel (Antworten im Bild, größter Wert) */
  locMissingDays: number;
  coverageNote: string;
  /** Fehler der im Bild endgültig nicht geladenen Abschnitte (bleibt, bis sie geladen sind) */
  error: string;
}

interface State {
  key: string;
  entries: Entry[];
  bands: { from: number; to: number; reason: string }[];
  /** Meldungen der abgelehnten Abschnitte im Bedarf */
  errors: string[];
  sums: Map<number, RflBarSum>;
  loading: number;
  omitted: number;
  minUsdt: number;
}

interface Layout {
  key: string;
  groups: LiqGroup<RflMark>[];
  cell: { kT: number; kP: number } | null;
  x: Float64Array;
  y: Float64Array;
  r: Float64Array;
  bands: { a: number; z: number; reason: string }[];
  grid: HitGrid;
  capped: boolean;
}

export class RefillLayer implements IPanePrimitive<Time> {
  enabled = false;
  params: RflResolved = {
    on: false,
    min: 100_000,
    nPct: 50,
    xBp: 2,
    pre: true,
    v0Min: 0,
    loc: 'all',
  };
  suspended = false;
  onChange: (() => void) | null = null;

  private cellPrev: { kT: number; kP: number } | null = null;
  private cellFor = '';
  private readonly host: RflHost;
  private readonly queue: RequestQueue;
  private readonly cache = new Map<string, Entry>();
  /** endgültig abgelehnte Stücke: Zeitpunkt und Meldung (als Band „nicht geladen" sichtbar) */
  private readonly rejected = new Map<string, { at: number; msg: string }>();
  /** zurückgestellte Stücke: zu groß (teilbares 422), nicht im Bild – beim Hineinscrollen erneut und geteilt */
  private readonly deferred = new Set<string>();
  private readonly plans = new Map<string, number[]>();
  private requestUpdate: (() => void) | null = null;
  private readonly views: IPanePrimitivePaneView[];
  private holdTimer: ReturnType<typeof setTimeout> | null = null;
  private holdSince: number | null = null;
  private version = 0;
  private state: State | null = null;
  private layout: Layout | null = null;
  private hovered = -1;
  readonly counters = { collects: 0, layouts: 0, draws: 0 };
  lastDrawMs = 0;

  constructor(host: RflHost, fetchFn?: FetchFn) {
    this.host = host;
    const f = fetchFn ?? plainFetch;
    // Rückmeldung je Antwort für die Bremse der ganzen Ebene (langsamer Server: 503/Zeitlimit)
    const watched: FetchFn = async (u, i) => {
      try {
        const r = await f(u, i);
        this.noteStatus(r.status, r.headers.get('Retry-After'));
        return r;
      } catch (e) {
        if (!i.signal.aborted) this.noteStatus(0, null);
        throw e;
      }
    };
    this.queue = new RequestQueue(
      (key, buf) => this.onLoaded(key, buf),
      (key, status, err, body) => this.onRejected(key, status, err, body),
      watched,
      2,
    );
    this.queue.label = () => 'Refill';
    const bottom: IPrimitivePaneRenderer = {
      draw: (t: Target) => t.useBitmapCoordinateSpace((s) => this.drawBands(s)),
    };
    const top: IPrimitivePaneRenderer = {
      draw: (t: Target) => t.useBitmapCoordinateSpace((s) => this.drawMarkers(s)),
    };
    this.views = [
      { zOrder: () => 'bottom', renderer: () => bottom },
      { zOrder: () => 'top', renderer: () => top },
    ];
  }

  attached(p: PaneAttachedParameter<Time>): void {
    this.requestUpdate = p.requestUpdate;
  }
  detached(): void {
    this.requestUpdate = null;
  }
  paneViews(): readonly IPanePrimitivePaneView[] {
    return this.views;
  }

  redraw(): void {
    this.version++;
    this.requestUpdate?.();
  }

  destroy(): void {
    if (this.holdTimer) clearTimeout(this.holdTimer);
    this.holdTimer = null;
    this.queue.cancelAll();
  }

  resetForSymbol(): void {
    this.hovered = -1;
    this.queue.cancelAll();
    this.redraw();
  }

  changed(): void {
    this.hovered = -1;
    this.frame();
    this.redraw();
  }

  /**
   * Bremse (s. SlowBrake): gemeinsam je API-Basis – auch andere Abschnitte, Nachbarn, Gesten und das zweite Panel
   * fragen in der Pause nichts Neues an. Die Warteschlange hat zusätzlich ihren Backoff je Schlüssel.
   */
  private get slowUntil(): number {
    return brakeOf(this.host.apiBase).until;
  }

  private noteStatus(status: number, retryAfter: string | null): void {
    const b = brakeOf(this.host.apiBase);
    const now = performance.now();
    if (status >= 200 && status < 300) {
      if (b.fails > 0 && now - b.lastFail >= Math.max(RFL_SLOW_CALM_MS, b.lastWait)) b.fails = 0;
      return;
    }
    if (!(status === 0 || status >= 500 || status === 408 || status === 429)) return;
    b.fails++;
    const ra = retryAfterMs(retryAfter) ?? 0;
    const wait = Math.max(
      Math.min(RFL_SLOW_MAX_MS, 2000 * 2 ** (b.fails - 1)),
      Math.min(ra, RFL_SLOW_MAX_MS),
    );
    b.lastFail = now;
    b.lastWait = wait;
    b.until = Math.max(b.until, now + wait);
  }

  /** Ebene für dieses Symbol angekündigt (/symbols refills.available)? Ältere Server: nein. */
  available(): boolean {
    return this.host.sym()?.refills?.available === true;
  }

  private paramKey(): string {
    const p = this.params;
    return `${p.min}|${p.nPct}|${p.xBp}|${p.pre ? 1 : 0}|${p.v0Min}|${p.loc}`;
  }

  private pieceKey(sym: string, tf: string, c: number, a: number, b: number) {
    return `rf|${sym}|${tf}|${c}|${this.paramKey()}|${a}|${b}`;
  }

  private bounds(sym: string, tf: string, c: number, spanMs: number): number[] {
    return this.plans.get(`${sym}|${tf}|${c}|${this.paramKey()}`) ?? [c * spanMs, (c + 1) * spanMs];
  }

  private chunks(): { c: number; priority: number }[] {
    const s = this.host.sym();
    const vis = this.host.visibleTimeRange();
    if (!s || !vis) return [];
    const span = chunkSpanSec(this.host.tfSec());
    const to = (Math.max(s.dataTo, Date.now()) + 1) / 1000;
    return wantedChunks(vis[0], vis[1], span, s.dataFrom / 1000, to, 1, RFL_MAX_CHUNKS);
  }

  /** Bedarf bestimmen (Controller: einmal je Frame außerhalb einer Geste). */
  frame(): void {
    const s = this.host.sym();
    if (this.suspended || !this.enabled || !s || !this.available()) {
      this.queue.setWanted([], new Set());
      return;
    }
    if (this.host.gestureActive()) {
      this.armRetry();
      return;
    }
    const tf = this.host.tf();
    const spanMs = chunkSpanSec(this.host.tfSec()) * 1000;
    const now = performance.now();
    for (const [k, r] of this.rejected)
      if (now - r.at > RFL_REJECT_TTL_MS) {
        this.rejected.delete(k);
        this.queue.forgetFailure(k);
      }
    const p = this.params;
    const wants: Want[] = [];
    const retain = new Set<string>();
    const chunks = this.chunks();
    if (chunks.length === 0) {
      // noch kein sichtbarer Bereich (Start, Sprung per at=): bald erneut – der Controller ruft frame()
      // nicht in jedem Pfad (z. B. „nur Kerzen") nach dem ersten Fenster
      this.queue.setWanted([], retain);
      this.armRetry();
      return;
    }
    for (const { c, priority } of chunks) {
      const b = this.bounds(s.name, tf, c, spanMs);
      for (let i = 0; i + 1 < b.length; i++) {
        const key = this.pieceKey(s.name, tf, c, b[i]!, b[i + 1]!);
        if (this.rejected.has(key)) continue;
        // geteilter Abschnitt: nur Stücke beim sichtbaren Bereich anfragen (sonst wüchse der Bedarf mit jedem
        // Schnitt und verdrängte sich im Cache gegenseitig); die übrigen stehen als „nicht geladen – wird beim
        // Hineinscrollen geladen" im Bild
        if (b.length > 2 && !this.cache.has(key) && !this.nearVisible(b[i]!, b[i + 1]!)) {
          if (this.queue.isPending(key)) retain.add(key);
          continue;
        }
        if (this.deferred.has(key)) {
          // erst wenn es ins Bild kommt: erneut anfragen (die Antwort 422 teilt es dann am Sichtbaren)
          if (!this.overlapsVisible(b[i]!, b[i + 1]!)) continue;
          this.deferred.delete(key);
          this.queue.forgetFailure(key);
        }
        retain.add(key);
        const e = this.cache.get(key);
        if (e) {
          this.cache.delete(key);
          this.cache.set(key, e);
          if (e.final || now - e.loadedAt < RFL_NONFINAL_TTL_MS) continue;
          if (this.queue.isFinal(key)) this.queue.forgetFailure(key);
        }
        wants.push({
          key,
          url:
            `${this.host.apiBase}/api/v1/refills?sym=${encodeURIComponent(s.name)}&tf=${tf}` +
            `&from=${b[i]}&to=${b[i + 1]}&min=${p.min}&npct=${p.nPct}&xbp=${p.xBp}` +
            `&pre=${p.pre ? 1 : 0}${p.v0Min > 0 ? `&v0min=${p.v0Min}` : ''}&loc=${p.loc}`,
          priority,
          reload: e !== undefined,
        });
      }
    }
    if (now < this.slowUntil) {
      // Bremse: nur laufende Anfragen behalten, nichts Neues (Wiederholung erst nach der Wartezeit)
      this.queue.setWanted(
        wants.filter((w) => this.queue.isPending(w.key)),
        retain,
      );
      this.armRetry(this.slowUntil - now + 20);
      return;
    }
    if (wants.length > 0 && this.host.busy()) {
      this.holdSince ??= now;
      if (now - this.holdSince < MAX_HOLD_MS) {
        this.queue.setWanted([], retain);
        this.armRetry();
        return;
      }
    }
    this.holdSince = null;
    this.queue.setWanted(wants, retain);
    this.armRetry(RFL_NONFINAL_TTL_MS);
  }

  /**
   * Erneut prüfen in `ms`. Ein schon gesetzter späterer Termin (z. B. die 60-s-Prüfung nicht finaler
   * Abschnitte) wird vorgezogen – sonst verschluckte er das kurze Warten auf das Gestenende bzw. freie
   * Warteschlangen und die Ebene lüde erst nach 60 s.
   */
  private armRetry(ms = HOLD_MS): void {
    const due = performance.now() + ms;
    if (this.holdTimer) {
      if (this.holdDue <= due) return;
      clearTimeout(this.holdTimer);
    }
    this.holdDue = due;
    this.holdTimer = setTimeout(() => {
      this.holdTimer = null;
      this.frame();
    }, ms);
  }
  private holdDue = 0;

  private parseKey(key: string) {
    const f = key.split('|');
    // rf|sym|tf|c|min|npct|xbp|pre|v0|loc|a|b
    return {
      sym: f[1]!,
      tf: f[2]!,
      c: Number(f[3]),
      pk: f.slice(4, 10).join('|'),
      a: Number(f[10]),
      b: Number(f[11]),
    };
  }

  private onLoaded(key: string, buf: ArrayBuffer): void {
    const k = this.parseKey(key);
    const d = decodeRfl(buf);
    if (d.meta.sym !== k.sym || d.meta.tf !== k.tf || d.meta.from !== k.a || d.meta.to !== k.b)
      throw new Error('Antwort passt nicht zur Anfrage');
    const e: Entry = {
      key,
      from: k.a,
      to: k.b,
      ev: d.events,
      pd: d.meta.priceDecimals,
      bytes: buf.byteLength,
      bars: {
        bar: d.bars.bar,
        bidC: d.bars.bidC,
        askC: d.bars.askC,
        bidG: d.bars.bidG,
        askG: d.bars.askG,
      },
      coverage: d.meta.coverage,
      final: d.meta.final,
      omitted: d.meta.omitted,
      total: d.meta.total,
      minUsdt: d.meta.minUsdt,
      locMissingDays: d.meta.locMissingDays,
      loadedAt: performance.now(),
    };
    this.cache.delete(key);
    this.cache.set(key, e);
    this.rejected.delete(key);
    let bytes = 0;
    for (const x of this.cache.values()) bytes += x.bytes;
    // älteste zuerst; die gerade geladene Antwort bleibt immer
    while (
      this.cache.size > 1 &&
      (this.cache.size > RFL_CACHE_ENTRIES || bytes > RFL_CACHE_BYTES)
    ) {
      const old = this.cache.keys().next().value!;
      bytes -= this.cache.get(old)!.bytes;
      this.cache.delete(old);
    }
    this.redraw();
    queueMicrotask(() => this.onChange?.());
  }

  /**
   * Teilungsplan verdichten: einen Schnitt nur behalten, wenn ein angrenzendes Stück geladen (Cache), gerade
   * angefragt oder das abgelehnte Stück selbst ist.
   */
  private compactPlan(prefix: string, plan: readonly number[], rejectedKey: string): number[] {
    const live = (a: number, b: number) => {
      const key = `${prefix}|${a}|${b}`;
      return key === rejectedKey || this.cache.has(key) || this.queue.isPending(key);
    };
    const out = [plan[0]!];
    for (let i = 1; i + 1 < plan.length; i++) {
      const left = live(out[out.length - 1]!, plan[i]!) || live(plan[i - 1]!, plan[i]!);
      const right = live(plan[i]!, plan[i + 1]!);
      if (left || right) out.push(plan[i]!);
    }
    out.push(plan[plan.length - 1]!);
    return out;
  }

  /** Sichtbarer Bereich in ms, an den Zeitrahmen ausgerichtet [va, vb); null ohne Bereich. */
  private visibleMs(): [number, number] | null {
    const vis = this.host.visibleTimeRange();
    if (!vis) return null;
    const tfMs = this.host.tfSec() * 1000;
    return [
      Math.floor((vis[0] * 1000) / tfMs) * tfMs,
      (Math.floor((vis[1] * 1000) / tfMs) + 1) * tfMs,
    ];
  }

  /** Stück schneidet den sichtbaren Bereich oder liegt höchstens eine Bildbreite daneben. */
  private nearVisible(a: number, b: number): boolean {
    const v = this.visibleMs();
    if (v === null) return false;
    const w = v[1] - v[0];
    return a < v[1] + w && b > v[0] - w;
  }

  private overlapsVisible(a: number, b: number): boolean {
    const v = this.visibleMs();
    return v !== null && a < v[1] && b > v[0];
  }

  private onRejected(key: string, status: number, err: unknown, body?: string): void {
    const k = this.parseKey(key);
    if (status === 422 && body) {
      try {
        const j = JSON.parse(body) as { reason?: string; suggestTo?: number | null };
        const pk = `${k.sym}|${k.tf}|${k.c}|${k.pk}`;
        const plan = this.plans.get(pk) ?? [k.a, k.b];
        const splittable = j.reason === 'source_rows_exceeded' || j.reason === 'loc_span_exceeded';
        const v = this.visibleMs();
        if (splittable && (v === null || k.b <= v[0] || k.a >= v[1])) {
          // nicht im Bild: zurückstellen statt endgültig ablehnen (M4); geteilt wird beim Hineinscrollen. Die
          // Warteschlange behält die Ablehnung (sonst fragte sie sofort erneut an); frame() vergisst sie, sobald
          // das Stück ins Bild kommt
          this.deferred.add(key);
          this.redraw();
          queueMicrotask(() => this.onChange?.());
          return;
        }
        if (splittable && v !== null) {
          // zuerst an den Grenzen des Sichtbaren schneiden; liegt das Stück ganz im Sichtbaren, am Vorschlag
          const cuts = [v[0], v[1]].filter((t) => t > k.a && t < k.b);
          if (cuts.length === 0 && j.suggestTo && j.suggestTo > k.a && j.suggestTo < k.b)
            cuts.push(j.suggestTo);
          // Grenze nur für noch nicht geladene Stücke (geladene kosten nichts mehr, M6); vorher den Plan
          // verdichten – Schnitte zwischen Stücken, von denen keines geladen ist oder läuft, sind überflüssig
          const prefix0 = `rf|${k.sym}|${k.tf}|${k.c}|${k.pk}`;
          const open = (bs: readonly number[]) =>
            bs.slice(1).filter((b, n) => !this.cache.has(`${prefix0}|${bs[n]}|${b}`)).length;
          let next = [...new Set([...plan, ...cuts])].sort((x, y) => x - y);
          if (open(next) > RFL_MAX_PIECES) {
            const base = this.compactPlan(prefix0, plan, key);
            next = [...new Set([...base, ...cuts])].sort((x, y) => x - y);
          }
          if (cuts.length > 0 && open(next) <= RFL_MAX_PIECES) {
            // zurückgestellte Stücke, die es nach dem Verdichten nicht mehr gibt, vergessen
            const prefix = `rf|${k.sym}|${k.tf}|${k.c}|${k.pk}|`;
            const keep = new Set(next.slice(1).map((b, n) => `${prefix}${next[n]}|${b}`));
            for (const d of this.deferred)
              if (d.startsWith(prefix) && !keep.has(d)) this.deferred.delete(d);
            this.plans.set(pk, next);
            this.queue.forgetFailure(key);
            this.frame();
            return;
          }
        }
      } catch {
        /* kein JSON */
      }
    }
    const msg =
      status === 422
        ? 'Refill: Bereich zu groß – kleineren Zeitrahmen oder kürzeren Ausschnitt wählen'
        : `Refill: HTTP ${status}${err instanceof Error ? ` (${err.message})` : ''}`;
    this.rejected.set(key, { at: performance.now(), msg });
    this.redraw();
    queueMicrotask(() => this.onChange?.());
  }

  // ---------------------------------------------------------------- Zustand

  private collect(): State {
    const s = this.host.sym();
    const vis = this.host.visibleTimeRange();
    const tf = this.host.tf();
    const key = `${this.version}|${s?.name}|${tf}|${this.enabled}|${this.paramKey()}|${vis?.[0]}|${vis?.[1]}`;
    if (this.state?.key === key) return this.state;
    this.counters.collects++;
    const st: State = {
      key,
      entries: [],
      bands: [],
      errors: [],
      sums: new Map(),
      loading: 0,
      omitted: 0,
      minUsdt: this.params.min,
    };
    this.state = st;
    if (!s || !this.enabled || !this.available()) return st;
    const spanMs = chunkSpanSec(this.host.tfSec()) * 1000;
    const failed: { from: number; to: number; status: 'none'; reason: string }[] = [];
    for (const { c, priority } of this.chunks()) {
      const b = this.bounds(s.name, tf, c, spanMs);
      for (let i = 0; i + 1 < b.length; i++) {
        const pk = this.pieceKey(s.name, tf, c, b[i]!, b[i + 1]!);
        const e = this.cache.get(pk);
        if (e) {
          st.entries.push(e);
          continue;
        }
        if (this.deferred.has(pk) || (b.length > 2 && !this.nearVisible(b[i]!, b[i + 1]!))) {
          failed.push({ from: b[i]!, to: b[i + 1]!, status: 'none', reason: 'deferred' });
          continue;
        }
        const rej = this.rejected.get(pk);
        if (rej) {
          // endgültig nicht geladen: als eigenes Band, nie wie „keine Refills"
          failed.push({ from: b[i]!, to: b[i + 1]!, status: 'none', reason: 'not_loaded' });
          if (priority === 0 && !st.errors.includes(rej.msg)) st.errors.push(rej.msg);
        } else if (priority === 0) st.loading++;
      }
    }
    st.entries.sort((a, b) => a.from - b.from);
    for (const e of st.entries) {
      st.omitted += e.omitted;
      st.minUsdt = Math.max(st.minUsdt, e.minUsdt);
    }
    st.bands = rflBands([...st.entries.map((e) => e.coverage), failed]);
    st.sums = rflBarSums(st.entries.map((e) => e.bars));
    return st;
  }

  readout(): RflReadout {
    const st = this.collect();
    const vis = this.host.visibleTimeRange();
    let note = '';
    let markers = 0;
    let bid = 0;
    let ask = 0;
    let visibleTotal = 0;
    if (vis) {
      const a = vis[0] * 1000;
      const z = (vis[1] + this.host.tfSec()) * 1000;
      const hit = st.bands.filter((b) => b.to > a && b.from < z);
      const reasons = [...new Set(hit.map((b) => b.reason))];
      note = reasons.map((r) => RFL_REASON_TEXT[r] ?? r).join('; ');
      for (const e of st.entries) {
        if (e.to <= a || e.from >= z) continue;
        for (let i = lowerBound(e.ev.ts, a); i < e.ev.ts.length && e.ev.ts[i]! < z; i++) {
          markers++;
          if (e.ev.side[i] === 1) bid++;
          else ask++;
        }
      }
      for (const [t, v] of st.sums)
        if (t * 1000 >= a && t * 1000 < z) visibleTotal += v.bidC + v.askC;
    }
    return {
      available: this.available(),
      enabled: this.enabled,
      params: this.params,
      minUsdt: st.minUsdt,
      markers,
      bid,
      ask,
      drawn: this.layout?.groups.length ?? 0,
      clusters: this.layout?.groups.filter((g) => g.members.length > 1).length ?? 0,
      visibleTotal,
      omitted: st.omitted,
      loading: st.loading,
      capped: this.layout?.capped ?? false,
      locMissingDays: st.entries.reduce((a, e) => Math.max(a, e.locMissingDays), 0),
      coverageNote: note,
      error: st.errors.join('; '),
    };
  }

  // ---------------------------------------------------------------- Anordnung, Zeichnen

  private arrange(W: number, H: number): Layout | null {
    const st = this.collect();
    const items = this.host.items();
    if (!this.enabled || items.length === 0) return null;
    const ts = this.host.chart.timeScale();
    const x0 = ts.logicalToCoordinate(0 as never);
    const x1 = ts.logicalToCoordinate(1 as never);
    if (x0 === null || x1 === null) return null;
    const bs = x1 - x0;
    const s = this.host.sym();
    if (!s) return null;
    const pd = s.priceDecimals;
    const probeA = this.host.priceToY(items[0]!.c / 10 ** pd);
    const key = `${st.key}#${x0}|${bs}|${W}|${H}|${probeA}|${this.host.priceToY(0)}|${items.length}|${items[0]!.time}`;
    if (this.layout?.key === key) return this.layout;
    this.counters.layouts++;
    const tfSec = this.host.tfSec();
    const xOfMs = (ms: number) =>
      x0 + logicalOfSec(items, Math.floor(ms / 1000 / tfSec) * tfSec, tfSec) * bs;
    const bands: Layout['bands'] = [];
    for (const b of st.bands) {
      const a = x0 + logicalOfSec(items, b.from / 1000, tfSec) * bs - bs / 2;
      const z = Math.max(a + 2, x0 + logicalOfSec(items, b.to / 1000, tfSec) * bs - bs / 2);
      if (z >= 0 && a <= W) bands.push({ a, z, reason: b.reason });
    }
    const vis = this.host.visibleTimeRange();
    const pRef = items[items.length - 1]!.close;
    const yA = this.host.priceToY(pRef);
    const yB = this.host.priceToY(pRef + 1);
    const ck = `${s.name}|${this.host.tf()}`;
    if (this.cellFor !== ck) {
      this.cellFor = ck;
      this.cellPrev = null;
    }
    const cell =
      yA !== null && yB !== null
        ? clusterCellHyst(this.cellPrev, bs, yB - yA, RFL_CLUSTER_PX)
        : null;
    if (cell) this.cellPrev = cell;
    const span = (cell?.kT ?? 1) * tfSec;
    const margin = cell ? RFL_CLUSTER_MARGIN : 0;
    const fromMs = vis ? (Math.floor(vis[0] / span) - margin) * span * 1000 : -Infinity;
    const toMs = vis ? (Math.floor((vis[1] + tfSec) / span) + 1 + margin) * span * 1000 : Infinity;
    // Marker-Objekte nur für den Ausschnitt (samt Rand der Bündelung) aus den Spalten
    const cand: RflMark[] = [];
    for (const e of st.entries)
      if (e.to > fromMs && e.from < toMs)
        for (const m of marksIn(e.ev, e.pd, fromMs, toMs)) cand.push(m);
    cand.sort((a, b) => a.T - b.T);
    const all = cell ? clusterMarks(cand, tfSec, cell) : cand.map((m) => groupOf([m]));
    const visA = vis ? vis[0] * 1000 : -Infinity;
    const visZ = vis ? (vis[1] + tfSec) * 1000 : Infinity;
    const groups = drawnGroups(all, visA, visZ, RFL_MAX_DRAWN);
    const capped = all.filter((g) => g.T >= visA && g.T < visZ).length > groups.length;
    groups.sort((x, y) => y.sum - x.sum || x.T - y.T);
    const n = groups.length;
    const L: Layout = {
      key,
      groups: [],
      cell,
      x: new Float64Array(n),
      y: new Float64Array(n),
      r: new Float64Array(n),
      bands,
      grid: new HitGrid(32),
      capped,
    };
    for (const g of groups) {
      const y = this.host.priceToY(g.px);
      if (y === null || !Number.isFinite(y)) continue;
      const x = xOfMs(g.T);
      const r = rflRadius(g.sum, st.minUsdt);
      if (x < -r || x > W + r || y < -r || y > H + r) continue;
      const q = L.groups.length;
      L.groups.push(g);
      L.x[q] = x;
      L.y[q] = y;
      L.r[q] = r;
      L.grid.add(q, x, y, r);
    }
    this.layout = L;
    return L;
  }

  private drawBands(scope: Scope): void {
    const L = this.arrange(scope.mediaSize.width, scope.mediaSize.height);
    if (!L || L.bands.length === 0) return;
    const ctx = scope.context;
    const hpr = scope.horizontalPixelRatio;
    const vpr = scope.verticalPixelRatio;
    const H = scope.bitmapSize.height;
    ctx.save();
    ctx.font = `${Math.round(10 * vpr)}px system-ui, sans-serif`;
    ctx.textBaseline = 'top';
    for (const b of L.bands) {
      const a = Math.max(0, Math.round(b.a * hpr));
      const z = Math.min(scope.bitmapSize.width, Math.round(b.z * hpr));
      if (z <= a) continue;
      // blau getönt (Refill), schwach; Leiste am oberen Rand (Liquidationen: unten). Beschriftung unten
      // (oben liegen die Legenden der Ebenen über dem Chart)
      ctx.fillStyle = 'rgba(61, 155, 255, 0.06)';
      ctx.fillRect(a, 0, z - a, H);
      ctx.fillStyle = 'rgba(61, 155, 255, 0.45)';
      ctx.fillRect(a, 0, z - a, Math.round(3 * vpr));
      const label = `Refill: ${RFL_REASON_TEXT[b.reason] ?? b.reason}`;
      const w = ctx.measureText(label).width;
      if (z - a > w + 12 * hpr) {
        ctx.fillStyle = 'rgba(61, 155, 255, 0.85)';
        ctx.fillText(label, a + 6 * hpr, H - Math.round(58 * vpr));
      }
    }
    ctx.restore();
  }

  private drawMarkers(scope: Scope): void {
    const t0 = performance.now();
    const L = this.arrange(scope.mediaSize.width, scope.mediaSize.height);
    if (!L || L.groups.length === 0) return;
    this.counters.draws++;
    const ctx = scope.context;
    const hpr = scope.horizontalPixelRatio;
    const vpr = scope.verticalPixelRatio;
    ctx.save();
    ctx.lineWidth = Math.max(1, Math.round(1.2 * hpr));
    ctx.strokeStyle = RFL_OUTLINE;
    for (const side of [1, 2] as const) {
      ctx.fillStyle = side === 1 ? RFL_BID_COLOR : RFL_ASK_COLOR;
      ctx.beginPath();
      for (let q = 0; q < L.groups.length; q++) {
        if (L.groups[q]!.pos !== side) continue;
        diamond(ctx, L.x[q]! * hpr, L.y[q]! * vpr, L.r[q]! * hpr, L.r[q]! * vpr);
      }
      ctx.fill();
      ctx.stroke();
    }
    // Bündel: zweite, helle Kontur innen und Anzahl „×n" daneben
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
    ctx.lineWidth = Math.max(1, Math.round(hpr));
    ctx.beginPath();
    for (let q = 0; q < L.groups.length; q++) {
      if (L.groups[q]!.members.length < 2) continue;
      const r = Math.max(2, L.r[q]! - 3);
      diamond(ctx, L.x[q]! * hpr, L.y[q]! * vpr, r * hpr, r * vpr);
    }
    ctx.stroke();
    ctx.font = `600 ${Math.round(10 * vpr)}px system-ui, sans-serif`;
    ctx.textBaseline = 'middle';
    for (let q = 0; q < L.groups.length; q++) {
      const g = L.groups[q]!;
      if (g.members.length < 2) continue;
      const t = `×${g.members.length}`;
      const tx = (L.x[q]! + L.r[q]! + 3) * hpr;
      const ty = L.y[q]! * vpr;
      ctx.fillStyle = 'rgba(15, 18, 23, 0.8)';
      ctx.fillRect(tx - 2 * hpr, ty - 6 * vpr, ctx.measureText(t).width + 4 * hpr, 12 * vpr);
      ctx.fillStyle = g.pos === 1 ? RFL_BID_COLOR : RFL_ASK_COLOR;
      ctx.fillText(t, tx, ty);
    }
    if (this.hovered >= 0 && this.hovered < L.groups.length) {
      const q = this.hovered;
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = Math.max(1, Math.round(2 * hpr));
      ctx.beginPath();
      diamond(ctx, L.x[q]! * hpr, L.y[q]! * vpr, (L.r[q]! + 2) * hpr, (L.r[q]! + 2) * vpr);
      ctx.stroke();
    }
    ctx.restore();
    this.lastDrawMs = performance.now() - t0;
  }

  /** Hover-Text über einer Raute oder einem Bündel ('' = keine); NaN hebt die Hervorhebung auf. */
  hoverText(x: number, y: number): string {
    const L = this.layout;
    const s = this.host.sym();
    const hit = L && s && this.enabled && Number.isFinite(x) ? (L.grid.query(x, y) ?? -1) : -1;
    if (hit !== this.hovered) {
      this.hovered = hit;
      this.requestUpdate?.();
    }
    if (hit < 0 || !L || !s) return '';
    const g = L.groups[hit]!;
    const base = s.name.replace(/USDT$/, '');
    const qd = s.qtyDecimals;
    const hms = (t: number) =>
      `${fmtShown(t).slice(11)}:${String(Math.floor(t / 1000) % 60).padStart(2, '0')}`;
    if (g.members.length > 1) {
      let gs = 0;
      let v0 = 0;
      let n = 0;
      let pxMin = Infinity;
      let pxMax = -Infinity;
      for (const m of g.members) {
        gs += m.g;
        v0 += m.v0;
        n += m.nq;
        pxMin = Math.min(pxMin, m.avgPx);
        pxMax = Math.max(pxMax, m.avgPx);
      }
      const p = (v: number) => v.toFixed(s.priceDecimals).replace('.', ',');
      return (
        `${RFL_LABEL} ×${g.members.length} · ${RFL_SIDE_TEXT[g.pos]} · Preis ${p(pxMin)}–${p(pxMax)}` +
        ` · Σ gehandelt ${fmtQty(gs, qd)} ${base} (${fmtUsdtK(g.sum)} USDT) / Σ sichtbar vorher ${fmtQty(v0, qd)}` +
        ` / Σ Nachschub ≥ ${fmtQty(n, qd)} ${base} · ${fmtShown(g.t0).slice(0, 10)} ${hms(g.t0)}–${hms(g.t1)}` +
        ` ${zoneLabel(g.t0, displayZone())} · ${RFL_NOTE}`
      );
    }
    const m = g.max;
    const time = `${fmtShown(m.T).slice(0, 10)} ${hms(m.T)} ${zoneLabel(m.T, displayZone())}`;
    return rflMarkText(m, base, qd, s.priceDecimals, time);
  }

  /** Hover-Zusatz für einen Bar: Anzahl je Seite bzw. fehlende Daten ('' = nichts). */
  barNote(tSec: number): string {
    if (!this.enabled) return '';
    const st = this.collect();
    const ms = tSec * 1000;
    const end = ms + this.host.tfSec() * 1000;
    const b = st.bands.find((x) => x.to > ms && x.from < end && x.reason !== 'gap');
    if (b) return `Refill: ${RFL_REASON_TEXT[b.reason] ?? b.reason}`;
    const v = st.sums.get(tSec);
    if (!v || v.bidC + v.askC === 0) return '';
    return `Refill (vorläufig): ${v.bidC} Bid / ${v.askC} Ask`;
  }
}

/** Raute um (cx, cy), halbe Breite rx, halbe Höhe ry. */
function diamond(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
): void {
  ctx.moveTo(cx, cy - ry);
  ctx.lineTo(cx + rx, cy);
  ctx.lineTo(cx, cy + ry);
  ctx.lineTo(cx - rx, cy);
  ctx.closePath();
}
