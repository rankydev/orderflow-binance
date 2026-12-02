// Level, Zonen und Annäherung (KONZEPT-DAILY-BIAS §2.3) sowie der Tagesplan (Plan mit asOf = S_d, §6.2).
// Rein; Daten nur über die Sicht.
//
// Level (aus der abgeschlossenen Vorsitzung d−1):
//   vp_vah/vp_val/vp_poc   Volumenprofil (fp_1d_b100, Zeilen 100 Ticks, VA 70 %) – value-area.ts
//   tpo_vah/tpo_val/tpo_poc TPO aus den 1-min-Kerzen, 30-min-Blöcke, VA 70 %, gleiche Zeilengröße – computeTpo
//   pdh/pdl                 Vortageshoch/-tief (1-min-Kerzen)
// Preis eines Profil-Levels = Mitte seiner Zeile ((r + ½) · Zeilengröße), wie die Linien im Chart
// (apps/web profile/layer.ts, rowMidY) – LAB-2a-Festlegung (offen aus §11).
// Tail-Verlust (LAB-2a-Festlegung, Messung §12): hat d−1 tailLossPct > 0,1 %, tragen vp_vah/vp_val die
// Markierung `tail`, und vp_poc entfällt (sein Platz ist an solchen Tagen nicht gesichert).
// Lückenregel: d−1 nicht nutzbar → keine Level, kein Plan.
import { pocIndex, valueArea } from '../profile/value-area.ts';
import { computeTpo } from '../tpo/model.ts';
import { atrOf, ohlcOf, referencePrice, sessionCandles, sessionStart } from './session.ts';
import type { PointInTimeView, RowVolume } from './view.ts';

export const LEVEL_KINDS = [
  'vp_vah',
  'vp_val',
  'vp_poc',
  'tpo_vah',
  'tpo_val',
  'tpo_poc',
  'pdh',
  'pdl',
] as const;
export type LevelKind = (typeof LEVEL_KINDS)[number];

export const VA_PCT = 70;
export const TPO_BLOCK_MIN = 30;
export const TPO_IB_MIN = 60;
/** Halbe Bandbreite je Level in ATR (E6). */
export const BAND_ATR = 0.1;
/** Ab diesem Tail-Verlust (%) der Vorsitzung werden vp_*-Level markiert und vp_poc entfällt. */
export const TAIL_LOSS_MARK_PCT = 0.1;

export interface ZoneLevel {
  kind: LevelKind;
  price: number;
  /** vp_*-Level eines Tages mit Tail-Verlust > TAIL_LOSS_MARK_PCT */
  tail: boolean;
}

export interface Plan {
  sym: string;
  day: number;
  pRef: number;
  atr: number;
  /** nach Preis, dann Art (Reihenfolge von LEVEL_KINDS) */
  levels: ZoneLevel[];
}

export type NoPlan = 'prev_gap' | 'no_pref' | 'no_atr' | 'no_levels';

const kindOrder = (k: LevelKind) => LEVEL_KINDS.indexOf(k);
export const sortLevels = (ls: ZoneLevel[]): ZoneLevel[] =>
  ls.sort((a, b) => a.price - b.price || kindOrder(a.kind) - kindOrder(b.kind));

/** POC, VAL, VAH (Zeilenmitten) eines Tagesprofils; null ohne Volumen. */
export function vpLevelPrices(
  vp: RowVolume,
  vaPct = VA_PCT,
): { poc: number; val: number; vah: number } | null {
  if (!vp.px.length) return null;
  const w = vp.rowPx;
  let lo = Infinity;
  let hi = -Infinity;
  for (const p of vp.px) {
    if (p < lo) lo = p;
    if (p > hi) hi = p;
  }
  const n = (hi - lo) / w + 1;
  if (!Number.isInteger(n)) throw new Error('Profilzeilen nicht auf dem Raster');
  const buy = new Float64Array(n);
  const sell = new Float64Array(n);
  for (let i = 0; i < vp.px.length; i++) {
    const r = (vp.px[i]! - lo) / w;
    buy[r]! += vp.buy[i]!;
    sell[r]! += vp.sell[i]!;
  }
  const vol = new Float64Array(n);
  for (let i = 0; i < n; i++) vol[i] = buy[i]! + sell[i]!;
  const poc = pocIndex(buy, sell);
  const va = poc < 0 ? null : valueArea(vol, poc, vaPct);
  if (!va) return null;
  const mid = (i: number) => lo + i * w + w / 2;
  return { poc: mid(poc), val: mid(va[0]), vah: mid(va[1]) };
}

/** Level der abgeschlossenen Sitzung `prev` (die Sicht muss ihr Ende enthalten). */
export function sessionLevels(
  view: PointInTimeView,
  sym: string,
  prev: number,
): ZoneLevel[] | null {
  const q = view.sessionQuality(sym, prev);
  if (!q.usable) return null;
  const { rowPx } = view.units(sym);
  const out: ZoneLevel[] = [];
  const tail = q.tailLossPct !== null && q.tailLossPct > TAIL_LOSS_MARK_PCT;
  const vp = vpLevelPrices(view.sessionVolume(sym, prev));
  if (vp) {
    out.push({ kind: 'vp_vah', price: vp.vah, tail }, { kind: 'vp_val', price: vp.val, tail });
    if (!tail) out.push({ kind: 'vp_poc', price: vp.poc, tail });
  }
  const k = sessionCandles(view, sym, prev);
  const idx: number[] = [];
  for (let i = 0; i < k.length; i++) if (!Number.isNaN(k.o[i]!)) idx.push(i);
  if (idx.length) {
    const tpo = computeTpo(
      {
        time: idx.map((i) => (k.from + i * 60_000) / 1000),
        open: idx.map((i) => k.o[i]!),
        high: idx.map((i) => k.h[i]!),
        low: idx.map((i) => k.l[i]!),
        close: idx.map((i) => k.c[i]!),
      },
      sessionStart(prev),
      { blockMin: TPO_BLOCK_MIN, ibMin: TPO_IB_MIN, vaPct: VA_PCT },
      rowPx,
      sessionStart(prev + 1),
      sessionStart(prev),
    );
    const mid = (r: number) => r * rowPx + rowPx / 2;
    if (tpo.poc !== null && tpo.val !== null && tpo.vah !== null)
      out.push(
        { kind: 'tpo_vah', price: mid(tpo.vah), tail: false },
        { kind: 'tpo_val', price: mid(tpo.val), tail: false },
        { kind: 'tpo_poc', price: mid(tpo.poc), tail: false },
      );
    const x = ohlcOf(k)!;
    out.push({ kind: 'pdh', price: x.h, tail: false }, { kind: 'pdl', price: x.l, tail: false });
  }
  return sortLevels(out);
}

/** Tagesplan der Sitzung `day`; wird mit asOf = S_d gerechnet (die Sicht wird darauf verengt). */
export function computePlan(view: PointInTimeView, sym: string, day: number): Plan | NoPlan {
  const v = view.at(sessionStart(day));
  const levels = sessionLevels(v, sym, day - 1);
  if (levels === null) return 'prev_gap';
  if (!levels.length) return 'no_levels';
  const pRef = referencePrice(v, sym, day);
  if (pRef === null) return 'no_pref';
  const atr = atrOf(v, sym, day);
  if (atr === null || !(atr > 0)) return 'no_atr';
  return { sym, day, pRef, atr, levels };
}

// ---------------------------------------------------------------- Zonen

export interface Zone {
  lo: number;
  hi: number;
  /** beteiligte Level, nach Preis */
  levels: ZoneLevel[];
}

/** Bänder [L − w, L + w], w = BAND_ATR · atr; überlappende (auch berührende) Bänder bilden eine Zone (Hülle). */
export function buildZones(levels: readonly ZoneLevel[], atr: number): Zone[] {
  const w = BAND_ATR * atr;
  const sorted = sortLevels([...levels]);
  const zones: Zone[] = [];
  for (const L of sorted) {
    const lo = L.price - w;
    const hi = L.price + w;
    const last = zones[zones.length - 1];
    if (last && lo <= last.hi) {
      last.hi = Math.max(last.hi, hi);
      last.levels.push(L);
    } else zones.push({ lo, hi, levels: [L] });
  }
  return zones;
}

export type TradeSide = 'short' | 'long';

/**
 * Annäherung (§2.3 Regel 4): P_ref unter dem Band → von unten → Short; darüber → Long; im Band
 * (Kanten eingeschlossen) → null (Zone für die Sitzung nicht definiert).
 */
export function sideOf(zone: Zone, pRef: number): TradeSide | null {
  if (pRef < zone.lo) return 'short';
  if (pRef > zone.hi) return 'long';
  return null;
}

/**
 * Szenario-Level L* (§2.3 Regel 5, geändert 2026-12-03 nach Review LAB-2a E2): unter den Leveln der Zone, deren
 * Art in `kinds` des Setups steht, das P_ref nächste (Short: das tiefste, Long: das höchste). Bei gleichem Preis
 * nimmt Short das erste, Long das letzte Level in der Reihenfolge von LEVEL_KINDS (Preis und Ergebnis gleich, nur
 * die Statistik „Art von L*“ hängt daran). Fremde Level verbreitern die Zone und zählen zur Konfluenz, sind aber nie L*. Ohne
 * `kinds` (oder ohne passendes Level) gilt das nächste Level der Zone.
 */
export function scenarioLevel(
  zone: Zone,
  side: TradeSide,
  kinds?: readonly LevelKind[],
): ZoneLevel {
  const own = kinds ? zone.levels.filter((L) => kinds.includes(L.kind)) : [];
  const ls = own.length ? own : zone.levels;
  return side === 'short' ? ls[0]! : ls[ls.length - 1]!;
}

/** Nahe und ferne Bandkante von P_ref aus gesehen. */
export function zoneEdges(zone: Zone, side: TradeSide): { near: number; far: number } {
  return side === 'short' ? { near: zone.lo, far: zone.hi } : { near: zone.hi, far: zone.lo };
}

export const overlaps = (a: Zone, b: Zone): boolean => a.lo <= b.hi && b.lo <= a.hi;
