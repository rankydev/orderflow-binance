// Liquidations-Ebene (Etappe B): reine Teile – URL-Parameter, Schwelle je Symbol, Markergröße, Naht DB/Live,
// Summen je Bar, Abdeckung. Keine DOM-/Chart-Abhängigkeit (unit-getestet in test/liq.test.ts).
//
// Namensraum der URL: `lq…` gehört den Liquidations-Ebenen. Heute: lq=1 (gemeldete Liquidationen als
// Marker), lqmin=<USDT>, lqc=0 (Kaskaden nicht bündeln). `lqz…` gehört den geschätzten Zonen (Etappe B2c,
// eigener Parser in liqzone/model.ts).
import type { DecodedLiq, LiqCoverageSpan, LiveLiq } from '@orderflow/core/browser';

/** Kleinste und größte Schwelle (ganze USDT). */
export const LIQ_MIN_FLOOR = 100;
export const LIQ_MAX_MIN = 1_000_000_000;
/** Standard-Schwelle je Symbol (ganze USDT), sonst LIQ_DEFAULT_MIN. */
export const LIQ_DEFAULT_MINS: Record<string, number> = { BTCUSDT: 10_000, ETHUSDT: 5_000 };
export const LIQ_DEFAULT_MIN = 5_000;

/** Stufen der Schwelle (1-2-5). */
export const LIQ_STEPS: readonly number[] = (() => {
  const out: number[] = [];
  for (let p = 100; p <= LIQ_MAX_MIN; p *= 10) for (const k of [1, 2, 5]) out.push(k * p);
  return out.filter((v) => v <= LIQ_MAX_MIN);
})();

export function liqStepAfter(v: number, dir: 1 | -1): number {
  if (dir > 0) return LIQ_STEPS.find((s) => s > v) ?? LIQ_STEPS[LIQ_STEPS.length - 1]!;
  for (let i = LIQ_STEPS.length - 1; i >= 0; i--) if (LIQ_STEPS[i]! < v) return LIQ_STEPS[i]!;
  return LIQ_STEPS[0]!;
}

export function defaultLiqMin(sym: string): number {
  return LIQ_DEFAULT_MINS[sym] ?? LIQ_DEFAULT_MIN;
}

// ---------------------------------------------------------------- URL

export interface LiqParams {
  /** Marker gemeldeter Liquidationen an (lq=1); Standard aus */
  on: boolean;
  /** Schwelle in ganzen USDT (lqmin) oder null */
  min: number | null;
  /** Kaskaden bündeln (Standard an; lqc=0 schaltet ab) */
  cluster: boolean;
}

const MIN_RE = /^[1-9]\d{0,9}$/;

export function parseLiqParams(q: URLSearchParams): LiqParams {
  const raw = q.get('lqmin');
  const n = raw !== null && MIN_RE.test(raw) ? Number(raw) : null;
  return {
    on: q.get('lq') === '1',
    min: n !== null && n >= LIQ_MIN_FLOOR && n <= LIQ_MAX_MIN ? n : null,
    cluster: q.get('lqc') !== '0',
  };
}

/**
 * Query-Teil (mit &): lq=1 wenn an, dann lqmin (geteilter Link zeigt dieselbe Schwelle) und lqc=0 nur
 * bei ausgeschalteter Bündelung (Standard an, nicht in der URL).
 */
export function liqParamsQuery(p: LiqParams): string {
  if (!p.on) return '';
  return `&lq=1${p.min !== null ? `&lqmin=${p.min}` : ''}${p.cluster === false ? '&lqc=0' : ''}`;
}

// ---------------------------------------------------------------- Schwelle je Symbol

export const liqStorageKey = (sym: string) => `ofb.liq.min.${sym}`;
type KV = Pick<Storage, 'getItem' | 'setItem'>;

function store(): KV | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export function loadLiqMin(sym: string, kv: KV | null = store()): number | null {
  try {
    const v = kv?.getItem(liqStorageKey(sym)) ?? null;
    if (v === null || !MIN_RE.test(v)) return null;
    const n = Number(v);
    return n >= LIQ_MIN_FLOOR && n <= LIQ_MAX_MIN ? n : null;
  } catch {
    return null;
  }
}

export function storeLiqMin(sym: string, v: number, kv: KV | null = store()): void {
  try {
    kv?.setItem(liqStorageKey(sym), String(v));
  } catch {
    /* privat/voll: nur nicht gemerkt */
  }
}

/** Schwelle: URL vor gespeichert vor Standard des Symbols. */
export function resolveLiqMin(sym: string, url: number | null, stored: number | null): number {
  return url ?? stored ?? defaultLiqMin(sym);
}

// ---------------------------------------------------------------- Marker

export const LIQ_R_MIN = 4;
export const LIQ_R_MAX = 16;

/** Halbe Dreieckshöhe (CSS-px) nach Notional relativ zur Schwelle (Fläche ∝ Notional, gekappt). */
export function liqRadius(notional: number, minUsdt: number): number {
  const k = Math.sqrt(Math.max(1, notional / Math.max(1, minUsdt)));
  return Math.min(LIQ_R_MAX, LIQ_R_MIN * k);
}

/** Farben: Long-Liquidation (Zwangsverkauf) magenta ▼, Short-Liquidation (Zwangskauf) cyan ▲. */
export const LIQ_LONG_COLOR = '#d64fd6';
export const LIQ_SHORT_COLOR = '#26c6da';
export const LIQ_OUTLINE = 'rgba(10, 12, 16, 0.85)';

/** Ein Ereignis (aus der API oder live), Preis als Gleitkomma nur zur Position. */
export interface LiqMark {
  T: number;
  /** 1 Long, 2 Short */
  pos: 1 | 2;
  /** Orderpreis (price_unit) */
  px: number;
  avgPx: number;
  qty: number;
  filled: number;
  notional: number;
  live: boolean;
}

/** Schlüssel wie der Primärschlüssel von liq_event (Duplikate DB/Live). */
export const liqKey = (m: Pick<LiqMark, 'T' | 'pos' | 'px' | 'qty' | 'filled'>) =>
  `${m.T}|${m.pos}|${m.px}|${m.qty}|${m.filled}`;

export function marksOf(d: DecodedLiq): LiqMark[] {
  const e = d.events;
  const out: LiqMark[] = [];
  for (let i = 0; i < e.ts.length; i++)
    out.push({
      T: e.ts[i]!,
      pos: e.pos[i] as 1 | 2,
      px: e.px[i]!,
      avgPx: e.avgPx[i]!,
      qty: e.qty[i]!,
      filled: e.filled[i]!,
      notional: e.notional[i]!,
      live: false,
    });
  return out;
}

export function liveMark(l: LiveLiq, qtyDecimals: number): LiqMark {
  const ap = Number(l.ap);
  return {
    T: l.T,
    pos: l.pos,
    px: l.px,
    avgPx: ap,
    qty: l.q,
    filled: l.z,
    notional: (ap * l.z) / 10 ** qtyDecimals,
    live: true,
  };
}

/** Rand „jetzt" einer Antwort: Beginn des pending-Abschnitts (ab dort liest der Server nicht). */
export function edgeOf(coverage: readonly LiqCoverageSpan[], to: number): number {
  for (const c of coverage) if (c.reason === 'pending') return c.from;
  return to;
}

/**
 * Naht DB/Live: Live-Ereignisse ab dem Rand der jeweils letzten Antwort ergänzen (nie davor: dort ist
 * die DB vollständig). Duplikate (gleicher Schlüssel) zählen einmal.
 */
export function liveTailMarks(
  live: readonly LiveLiq[],
  edge: number,
  qtyDecimals: number,
): LiqMark[] {
  const seen = new Set<string>();
  const out: LiqMark[] = [];
  for (const l of live) {
    if (l.T < edge) continue;
    const m = liveMark(l, qtyDecimals);
    const k = liqKey(m);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(m);
  }
  return out;
}

/** Summen je Bar (Long, Short in USDT) aus Antwort-Bars + Live-Ereignissen ab Rand. */
export function barSums(
  bars: { bar: ArrayLike<number>; longN: ArrayLike<number>; shortN: ArrayLike<number> }[],
  live: readonly LiqMark[],
  tfSec: number,
): Map<number, [number, number]> {
  const m = new Map<number, [number, number]>();
  for (const b of bars)
    for (let i = 0; i < b.bar.length; i++) {
      const t = b.bar[i]!;
      const v = m.get(t) ?? [0, 0];
      v[0] += b.longN[i]!;
      v[1] += b.shortN[i]!;
      m.set(t, v);
    }
  for (const l of live) {
    const t = Math.floor(l.T / 1000 / tfSec) * tfSec;
    const v = m.get(t) ?? [0, 0];
    v[l.pos === 1 ? 0 : 1] += l.notional;
    m.set(t, v);
  }
  return m;
}

/** Marker ≥ Schwelle (Client-Filter, z. B. Live oder nach Anheben der Schwelle). */
export function selectMarks(marks: readonly LiqMark[], minUsdt: number): LiqMark[] {
  return marks.filter((m) => m.notional >= minUsdt);
}

/** Bereich [from, to) ist vollständig abgedeckt („ok") laut Abdeckung? */
export function coveredAt(spans: readonly LiqCoverageSpan[], t: number): LiqCoverageSpan | null {
  for (const c of spans) if (t >= c.from && t < c.to) return c;
  return null;
}

export const LIQ_REASON_TEXT: Record<string, string> = {
  not_recorded: 'nicht aufgezeichnet',
  gap: 'Lücke der Aufzeichnung',
  pending: 'noch nicht aufgezeichnet',
};

export const LIQ_INCOMPLETE_NOTE =
  'unvollständig laut Börse – höchstens die größte Liquidation je Sekunde und Symbol; Summen sind Untergrenzen';

/** Format kurz: 12,3K / 1,2M USDT. */
export function fmtUsdtShort(v: number): string {
  const a = Math.abs(v);
  if (a >= 1e6) return `${(v / 1e6).toFixed(a >= 1e7 ? 0 : 1)}M`;
  if (a >= 1e3) return `${(v / 1e3).toFixed(a >= 1e4 ? 0 : 1)}K`;
  return v.toFixed(0);
}

// ---------------------------------------------------------------- Kaskaden bündeln (Darstellung)

/** Mindestabstand (CSS-px) zweier Marker derselben Position, unter dem sie gebündelt werden. */
export const LIQ_CLUSTER_PX = 16;

/**
 * Was die Bündelung von einem Marker braucht (auch von der Refill-Ebene genutzt): Zeit, Seite/Position,
 * Preis (USDT) und Gewicht (Notional, USDT).
 */
export interface ClusterMark {
  T: number;
  pos: 1 | 2;
  avgPx: number;
  notional: number;
}

/** Sammel-Marker (bzw. Einzelmarker mit n = 1) einer Position. */
export interface LiqGroup<M extends ClusterMark = LiqMark> {
  pos: 1 | 2;
  members: M[];
  /** Σ Notional (USDT) */
  sum: number;
  /** größtes Einzelereignis */
  max: M;
  /** Zeit des Markers: die des größten Ereignisses (ms) */
  T: number;
  /** Preis des Markers: nach Notional gewichteter Durchschnittspreis (USDT) */
  px: number;
  /** Spannen der Mitglieder */
  pxMin: number;
  pxMax: number;
  t0: number;
  t1: number;
}

/** Kleinste Zweierpotenz ≥ v (auch für Brüche, z. B. 0,125); v ≤ 0 → 1. */
export function pow2Ceil(v: number): number {
  if (!(v > 0) || !Number.isFinite(v)) return 1;
  return 2 ** Math.ceil(Math.log2(v));
}

/**
 * Rasterzellen der Bündelung, an DATEN verankert (Bar-Nummer seit der Epoche, Preis in USDT), nicht am
 * Bildschirmrand: kT Bars × kP USDT, beides die nächste Zweierpotenz über „LIQ_CLUSTER_PX in Daten".
 * Beim Scrollen ändert sich nichts; beim Zoomen springt das Raster nur an Zweierpotenzen (Bündel
 * lösen sich dann schrittweise auf). Mindestens eine Bar breit.
 */
export function clusterCell(
  barSpacingPx: number,
  pxPerUsdt: number,
  minPx = LIQ_CLUSTER_PX,
): { kT: number; kP: number } {
  return {
    kT: Math.max(1, pow2Ceil(minPx / Math.max(1e-9, barSpacingPx))),
    kP: pow2Ceil(minPx / Math.max(1e-12, Math.abs(pxPerUsdt))),
  };
}

/**
 * Marker je (Position, Zeitzelle, Preiszelle) bündeln; danach benachbarte Zellen derselben Position
 * verbinden, wenn ihre Schwerpunkte (Bar des größten Ereignisses, gewichteter Preis) näher als eine
 * Zelle beieinander liegen – sonst trennte eine Rastergrenze zwei sich überlagernde Marker. Die
 * Verbindung ist eine transitive Hülle über Paare (Union-Find): das Ergebnis hängt nicht von der
 * Reihenfolge ab und nur von den Ereignissen der beteiligten Zellen, nie vom Bildschirmrand.
 * Long und Short werden nie gemischt. O(n). Ergebnis nach (T, pos) sortiert; ein Bündel mit einem
 * Mitglied ist ein gewöhnlicher Marker.
 */
export function clusterMarks<M extends ClusterMark = LiqMark>(
  marks: readonly M[],
  tfSec: number,
  cell: { kT: number; kP: number },
): LiqGroup<M>[] {
  const by = new Map<string, M[]>();
  const coord = new Map<string, [number, number, 1 | 2]>();
  for (const m of marks) {
    const bar = Math.floor(m.T / 1000 / tfSec);
    const ct = Math.floor(bar / cell.kT);
    const cp = Math.floor(m.avgPx / cell.kP);
    const k = `${m.pos}|${ct}|${cp}`;
    const l = by.get(k);
    if (l) l.push(m);
    else {
      by.set(k, [m]);
      coord.set(k, [ct, cp, m.pos]);
    }
  }
  const base = new Map<string, LiqGroup<M>>();
  for (const [k, ms] of by) base.set(k, groupOf(ms));
  // Union-Find über Nachbarzellen mit nahen Schwerpunkten
  const parent = new Map<string, string>();
  const find = (k: string): string => {
    let r = k;
    while (parent.get(r) !== r) r = parent.get(r)!;
    let c = k;
    while (parent.get(c) !== r) {
      const n = parent.get(c)!;
      parent.set(c, r);
      c = n;
    }
    return r;
  };
  for (const k of base.keys()) parent.set(k, k);
  for (const [k, g] of base) {
    const [ct, cp, pos] = coord.get(k)!;
    const barG = Math.floor(g.T / 1000 / tfSec);
    for (let dt = -1; dt <= 1; dt++)
      for (let dp = -1; dp <= 1; dp++) {
        if (dt === 0 && dp === 0) continue;
        const nk = `${pos}|${ct + dt}|${cp + dp}`;
        const h = base.get(nk);
        if (!h) continue;
        const barH = Math.floor(h.T / 1000 / tfSec);
        if (Math.abs(barG - barH) < cell.kT && Math.abs(g.px - h.px) < cell.kP) {
          const a = find(k);
          const b = find(nk);
          if (a !== b) parent.set(a < b ? b : a, a < b ? a : b);
        }
      }
  }
  const sets = new Map<string, M[]>();
  for (const [k, ms] of by) {
    const r = find(k);
    const l = sets.get(r);
    if (l) l.push(...ms);
    else sets.set(r, [...ms]);
  }
  const out: LiqGroup<M>[] = [];
  for (const ms of sets.values()) out.push(groupOf(ms));
  out.sort((a, b) => a.T - b.T || a.pos - b.pos || a.px - b.px);
  return out;
}

export function groupOf<M extends ClusterMark = LiqMark>(ms: readonly M[]): LiqGroup<M> {
  let sum = 0;
  let w = 0;
  let max = ms[0]!;
  let pxMin = Infinity;
  let pxMax = -Infinity;
  let t0 = Infinity;
  let t1 = -Infinity;
  for (const m of ms) {
    sum += m.notional;
    w += m.avgPx * m.notional;
    if (m.notional > max.notional || (m.notional === max.notional && m.T < max.T)) max = m;
    pxMin = Math.min(pxMin, m.avgPx);
    pxMax = Math.max(pxMax, m.avgPx);
    t0 = Math.min(t0, m.T);
    t1 = Math.max(t1, m.T);
  }
  return {
    pos: max.pos,
    members: [...ms].sort((a, b) => a.T - b.T),
    sum,
    max,
    T: max.T,
    px: sum > 0 ? w / sum : max.avgPx,
    pxMin,
    pxMax,
    t0,
    t1,
  };
}

/** Hysterese der Rasterstufe: erst wechseln, wenn die nötige Größe die Stufe um ≥ 15 % verlässt. */
export const LIQ_CLUSTER_HYST = 0.15;

/** Stufe (Zweierpotenz) mit Hysterese: bleibt bei kleinen Änderungen (z. B. Autoskalierung) stehen. */
export function stepHyst(prev: number | null, need: number, min = 0, h = LIQ_CLUSTER_HYST): number {
  const raw = Math.max(min, pow2Ceil(need));
  if (prev === null) return raw;
  if (need > prev * (1 + h)) return raw;
  if (need < prev / 2 / (1 + h)) return raw;
  return Math.max(min, prev);
}

/** clusterCell mit Hysterese gegenüber der vorigen Zelle (null = ohne Vorgänger). */
export function clusterCellHyst(
  prev: { kT: number; kP: number } | null,
  barSpacingPx: number,
  pxPerUsdt: number,
  minPx = LIQ_CLUSTER_PX,
): { kT: number; kP: number } {
  const needT = minPx / Math.max(1e-9, barSpacingPx);
  const needP = minPx / Math.max(1e-12, Math.abs(pxPerUsdt));
  return {
    kT: stepHyst(prev?.kT ?? null, needT, 1),
    kP: stepHyst(prev?.kP ?? null, needP),
  };
}

/**
 * Zu zeichnende Gruppen: erst auf den SICHTBAREN Zeitbereich [fromMs, toMs) filtern, dann auf die
 * größten `max` kappen – Gruppen der Zusatzzellen jenseits des Rands (nur für die Bündelung) verdrängen
 * so nie sichtbare.
 */
export function drawnGroups<G extends { T: number; sum: number }>(
  groups: readonly G[],
  fromMs: number,
  toMs: number,
  max: number,
): G[] {
  const vis = groups.filter((g) => g.T >= fromMs && g.T < toMs);
  return vis.length > max ? [...vis].sort((a, b) => b.sum - a.sum).slice(0, max) : vis;
}
