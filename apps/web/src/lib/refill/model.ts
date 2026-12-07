// Refill-Ebene (Etappe R3, vorläufig): reine Teile – URL-Parameter, Schwelle je Symbol, Regler-Stufen, Marker,
// Texte. Keine DOM-/Chart-Abhängigkeit (unit-getestet in test/refill.test.ts).
//
// Namensraum der URL: `rf…` gehört der Refill-Ebene: rf=1 (an), rfmin=<USDT> (Mindestgröße G · P), rfn=<%>
// (Mindest-Nachschub als Anteil von G), rfx=<Bp> (Preis hält: höchstens so weit jenseits der Stufe), rfpre=0
// (auch Stufen ohne sichtbares Volumen vorher), rfv0=<USDT> (sichtbar vorher mindestens), rfloc=levels (Ortsfilter).
// Standardwerte von rfn/rfx/rfpre/rfloc stehen nicht in der URL; rfmin und rfv0 (je Symbol gemerkt) stehen bei
// eingeschalteter Ebene immer darin (nach dem Auflösen: URL vor gespeichert je Symbol vor Standard), damit ein
// geteilter Link dasselbe zeigt.
//
// Begriff: immer „Refill"/„nachgeladen", nie „Iceberg"; alle Werte sind Schätzungen aus dem sichtbaren Buch.
import {
  RFL_DEFAULT_MIN_USDT,
  RFL_DEFAULT_MIN_USDT_OTHER,
  RFL_DEFAULT_N_PCT,
  RFL_DEFAULT_X_BP,
  RFL_MAX_MIN_USDT,
  RFL_MIN_USDT_FLOOR,
  RFL_N_PCT_MAX,
  RFL_X_BP_MAX,
  type DecodedRfl,
  type RflEventColumns,
  type RflCoverageSpan,
  type RflLoc,
} from '@orderflow/core/browser';
import type { ClusterMark } from '../liq/model.ts';

/** Mindestgröße: Stufen 1-2-5 von 10 000 bis 100 Mio. USDT. */
export const RFL_MIN_STEPS: readonly number[] = (() => {
  const out: number[] = [];
  for (let p = 10_000; p <= RFL_MAX_MIN_USDT; p *= 10) for (const k of [1, 2, 5]) out.push(k * p);
  return out.filter((v) => v >= RFL_MIN_USDT_FLOOR && v <= RFL_MAX_MIN_USDT);
})();
/** Mindest-Nachschub in % von G (0 = nur N > 0). */
export const RFL_N_STEPS: readonly number[] = [0, 10, 25, 50, 100, 200];
/** Preis hält: Durchbruch ab so vielen Basispunkten jenseits der Stufe (10 s nach dem Ende). */
export const RFL_X_STEPS: readonly number[] = [1, 2, 3, 5, 10];

export function rflStepAfter(steps: readonly number[], v: number, dir: 1 | -1): number {
  if (dir > 0) return steps.find((s) => s > v) ?? steps[steps.length - 1]!;
  for (let i = steps.length - 1; i >= 0; i--) if (steps[i]! < v) return steps[i]!;
  return steps[0]!;
}

export function defaultRflMin(sym: string): number {
  return RFL_DEFAULT_MIN_USDT[sym] ?? RFL_DEFAULT_MIN_USDT_OTHER;
}

// ---------------------------------------------------------------- URL

export interface RflParams {
  /** Ebene an (rf=1); Standard aus */
  on: boolean;
  /** Mindestgröße in ganzen USDT (rfmin) oder null (dann gespeichert/Standard je Symbol) */
  min: number | null;
  /** Mindest-Nachschub in % von G */
  nPct: number;
  /** Durchbruchsgrenze in Bp */
  xBp: number;
  /** Stufe vorher sichtbar verlangen (Standard an) */
  pre: boolean;
  /** sichtbar vorher mindestens V0 · P in USDT (rfv0) oder null (dann gespeichert je Symbol, sonst 0) */
  v0Min: number | null;
  loc: RflLoc;
}

/** Aufgelöste Parameter (Mindestgrößen je Symbol bestimmt), wie sie die Ebene benutzt. */
export type RflResolved = RflParams & { min: number; v0Min: number };

export const RFL_DEFAULT_PARAMS: RflParams = {
  on: false,
  min: null,
  nPct: RFL_DEFAULT_N_PCT,
  xBp: RFL_DEFAULT_X_BP,
  pre: true,
  v0Min: null,
  loc: 'all',
};

const INT_RE = /^(0|[1-9]\d{0,9})$/;
const intIn = (raw: string | null, lo: number, hi: number): number | null => {
  if (raw === null || !INT_RE.test(raw)) return null;
  const n = Number(raw);
  return n >= lo && n <= hi ? n : null;
};

export function parseRflParams(q: URLSearchParams): RflParams {
  return {
    on: q.get('rf') === '1',
    min: intIn(q.get('rfmin'), RFL_MIN_USDT_FLOOR, RFL_MAX_MIN_USDT),
    nPct: intIn(q.get('rfn'), 0, RFL_N_PCT_MAX) ?? RFL_DEFAULT_N_PCT,
    xBp: intIn(q.get('rfx'), 1, RFL_X_BP_MAX) ?? RFL_DEFAULT_X_BP,
    pre: q.get('rfpre') !== '0',
    v0Min: intIn(q.get('rfv0'), 0, RFL_MAX_MIN_USDT),
    loc: q.get('rfloc') === 'levels' ? 'levels' : 'all',
  };
}

/** Query-Teil (mit &): nur wenn an; Standardwerte fehlen (kurze geteilte Links). */
export function rflParamsQuery(p: RflParams): string {
  if (!p.on) return '';
  return (
    '&rf=1' +
    (p.min !== null ? `&rfmin=${p.min}` : '') +
    (p.nPct !== RFL_DEFAULT_N_PCT ? `&rfn=${p.nPct}` : '') +
    (p.xBp !== RFL_DEFAULT_X_BP ? `&rfx=${p.xBp}` : '') +
    (p.pre ? '' : '&rfpre=0') +
    (p.v0Min !== null ? `&rfv0=${p.v0Min}` : '') +
    (p.loc === 'levels' ? '&rfloc=levels' : '')
  );
}

// ---------------------------------------------------------------- Mindestgröße je Symbol

export const rflStorageKey = (sym: string) => `ofb.refill.min.${sym}`;
export const rflV0StorageKey = (sym: string) => `ofb.refill.v0.${sym}`;
/** „sichtbar vorher ≥" (V0 · P, USDT): 0 = keine Bedingung (Standard). */
export const RFL_V0_STEPS: readonly number[] = [
  0, 1_000, 5_000, 10_000, 25_000, 50_000, 100_000, 250_000, 500_000,
];
type KV = Pick<Storage, 'getItem' | 'setItem'>;

function store(): KV | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export function loadRflMin(sym: string, kv: KV | null = store()): number | null {
  try {
    return intIn(kv?.getItem(rflStorageKey(sym)) ?? null, RFL_MIN_USDT_FLOOR, RFL_MAX_MIN_USDT);
  } catch {
    return null;
  }
}

export function storeRflMin(sym: string, v: number, kv: KV | null = store()): void {
  try {
    kv?.setItem(rflStorageKey(sym), String(v));
  } catch {
    /* privat/voll: nur nicht gemerkt */
  }
}

/** Mindestgröße: URL vor gespeichert vor Standard des Symbols. */
export function resolveRflMin(sym: string, url: number | null, stored: number | null): number {
  return url ?? stored ?? defaultRflMin(sym);
}

export function loadRflV0(sym: string, kv: KV | null = store()): number | null {
  try {
    return intIn(kv?.getItem(rflV0StorageKey(sym)) ?? null, 0, RFL_MAX_MIN_USDT);
  } catch {
    return null;
  }
}

export function storeRflV0(sym: string, v: number, kv: KV | null = store()): void {
  try {
    kv?.setItem(rflV0StorageKey(sym), String(v));
  } catch {
    /* privat/voll: nur nicht gemerkt */
  }
}

/** „sichtbar vorher ≥": URL vor gespeichert vor 0. */
export function resolveRflV0(url: number | null, stored: number | null): number {
  return url ?? stored ?? 0;
}

// ---------------------------------------------------------------- Marker

/** Ein Kandidat aus der Antwort; Preis als Gleitkomma nur zur Position. */
export interface RflMark extends ClusterMark {
  /** t0 (ms) */
  T: number;
  /** Seite der Stufe: 1 = Bid (Käufer laden nach), 2 = Ask (Verkäufer laden nach) */
  pos: 1 | 2;
  /** Preis der Stufe (USDT) */
  avgPx: number;
  /** G · P (USDT) – Gewicht für Größe und Bündelung */
  notional: number;
  dur: number;
  px: number;
  g: number;
  v0: number;
  v1: number;
  nq: number;
  x10: number;
  nTrades: number;
  flags: number;
}

export function marksOf(d: Pick<DecodedRfl, 'meta' | 'events'>): RflMark[] {
  return marksIn(d.events, d.meta.priceDecimals, -Infinity, Infinity);
}

/**
 * Marker-Objekte nur für Kandidaten mit t0 in [fromMs, toMs) (Spalten ts aufsteigend). Die Ebene hält die
 * Antworten als Spalten (≈ 80 B je Kandidat) und bildet Objekte nur für den sichtbaren Ausschnitt.
 */
export function marksIn(
  e: RflEventColumns,
  priceDecimals: number,
  fromMs: number,
  toMs: number,
): RflMark[] {
  const pd = 10 ** priceDecimals;
  const out: RflMark[] = [];
  let lo = 0;
  let hi = e.ts.length;
  while (lo < hi) {
    const m = (lo + hi) >>> 1;
    if (e.ts[m]! < fromMs) lo = m + 1;
    else hi = m;
  }
  for (let i = lo; i < e.ts.length && e.ts[i]! < toMs; i++)
    out.push({
      T: e.ts[i]!,
      pos: e.side[i] as 1 | 2,
      avgPx: e.px[i]! / pd,
      notional: e.usdt[i]!,
      dur: e.dur[i]!,
      px: e.px[i]!,
      g: e.g[i]!,
      v0: e.v0[i]!,
      v1: e.v1[i]!,
      nq: e.nq[i]!,
      x10: e.x10[i]!,
      nTrades: e.nTrades[i]!,
      flags: e.flags[i]!,
    });
  return out;
}

export const RFL_R_MIN = 3.5;
export const RFL_R_MAX = 14;

/** Halbe Rautenhöhe (CSS-px) nach G · P relativ zur Mindestgröße (Fläche ∝ G, gekappt). */
export function rflRadius(usdt: number, minUsdt: number): number {
  const k = Math.sqrt(Math.max(1, usdt / Math.max(1, minUsdt)));
  return Math.min(RFL_R_MAX, RFL_R_MIN * k);
}

/** Farben: Bid-Stufe (Käufer laden nach) blau, Ask-Stufe (Verkäufer laden nach) orange. */
export const RFL_BID_COLOR = '#3d9bff';
export const RFL_ASK_COLOR = '#ffa53d';
export const RFL_OUTLINE = 'rgba(10, 12, 16, 0.85)';

export const RFL_LABEL = 'Refill (Schätzung, vorläufig)';
/** Dauerhafter Hinweis (Legende, Tooltip). */
export const RFL_NOTE =
  'Schätzung aus sichtbarem Buch (L2); Schwellen vorläufig; nur abgeschlossene Tage';

export const RFL_SIDE_TEXT: Record<1 | 2, string> = {
  1: 'Bid-Stufe – Käufer laden nach',
  2: 'Ask-Stufe – Verkäufer laden nach',
};

export const RFL_REASON_TEXT: Record<string, string> = {
  not_loaded: 'nicht geladen (zu groß oder Fehler) – keine Aussage',
  deferred: 'nicht geladen (zu groß) – wird beim Hineinscrollen geladen',
  not_computed: 'nicht berechnet',
  gap: 'Lücke der Erkennung',
  pending: 'Tag noch nicht abgeschlossen',
};

/** Menge in Basiswährung (Lots → z. B. BTC), kurz. */
export function fmtQty(lots: number, qtyDecimals: number): string {
  const v = lots / 10 ** qtyDecimals;
  const a = Math.abs(v);
  const d = a >= 100 ? 0 : a >= 10 ? 1 : a >= 1 ? 2 : 3;
  return v.toFixed(d).replace('.', ',');
}

/** Kurzform USDT: 12,3K / 1,2M. */
export function fmtUsdtK(v: number): string {
  const a = Math.abs(v);
  if (a >= 1e6) return `${(v / 1e6).toFixed(a >= 1e7 ? 0 : 1).replace('.', ',')}M`;
  if (a >= 1e3) return `${(v / 1e3).toFixed(a >= 1e4 ? 0 : 1).replace('.', ',')}K`;
  return v.toFixed(0);
}

/** Summen je Bar aus den Antwort-Bars (Anzahl und Σ G je Seite). */
export interface RflBarSum {
  bidC: number;
  askC: number;
  bidG: number;
  askG: number;
}

export function rflBarSums(
  bars: {
    bar: ArrayLike<number>;
    bidC: ArrayLike<number>;
    askC: ArrayLike<number>;
    bidG: ArrayLike<number>;
    askG: ArrayLike<number>;
  }[],
): Map<number, RflBarSum> {
  const m = new Map<number, RflBarSum>();
  for (const b of bars)
    for (let i = 0; i < b.bar.length; i++) {
      const t = b.bar[i]!;
      const v = m.get(t) ?? { bidC: 0, askC: 0, bidG: 0, askG: 0 };
      v.bidC += b.bidC[i]!;
      v.askC += b.askC[i]!;
      v.bidG += b.bidG[i]!;
      v.askG += b.askG[i]!;
      m.set(t, v);
    }
  return m;
}

/** Bänder ohne Daten (nicht berechnet, Lücke, laufender Tag) aus den Abdeckungen, zusammengefasst. */
export function rflBands(
  coverages: readonly (readonly (Omit<RflCoverageSpan, 'reason'> & { reason: string | null })[])[],
): { from: number; to: number; reason: string }[] {
  const out: { from: number; to: number; reason: string }[] = [];
  const all = coverages.flat().filter((c) => c.status === 'none');
  all.sort((a, b) => a.from - b.from);
  for (const c of all) {
    const reason = c.reason ?? 'unknown';
    const last = out[out.length - 1];
    if (last && last.to >= c.from && last.reason === reason) last.to = Math.max(last.to, c.to);
    else out.push({ from: c.from, to: c.to, reason });
  }
  return out;
}

/** Tooltip eines Einzelmarkers (Mengen in Basiswährung, alles Schätzung). */
export function rflMarkText(
  m: RflMark,
  base: string,
  qd: number,
  pd: number,
  time: string,
): string {
  const q = (v: number) => fmtQty(v, qd);
  const pre = m.v0 === 0 ? ' (Stufe vorher nicht sichtbar)' : '';
  return (
    `${RFL_LABEL} · ${RFL_SIDE_TEXT[m.pos]} @ ${(m.px / 10 ** pd).toFixed(pd).replace('.', ',')}` +
    ` · gehandelt ${q(m.g)} ${base} (${fmtUsdtK(m.notional)} USDT)` +
    ` / sichtbar vorher ${q(m.v0)}${pre} / Nachschub ≥ ${q(m.nq)} ${base}` +
    ` · sichtbar 1 s danach ${q(m.v1)} · ${m.nTrades} Trades in ${(m.dur / 1000).toFixed(1).replace('.', ',')} s` +
    ` · ${time} · ${RFL_NOTE}`
  );
}
