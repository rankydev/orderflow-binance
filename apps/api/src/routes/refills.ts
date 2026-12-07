// GET /api/v1/refills – vorläufige Refill-Kandidaten (Etappe R3), Vertrag in docs/REFILL-API.md.
//
// Ablauf: Parameter prüfen (wie /liquidations: tf, ausgerichtetes [from, to), höchstens REFILL_MAX_BARS Bars,
// höchstens REFILL_MAX_SPAN_DAYS) → Abdeckung und Version vorab aus dem Katalog (refill_status, refill_gap) →
// in einer Lesetransaktion: Abdeckung aus dem Snapshot, gespeicherte Zeilen im Bereich aus refill_hour
// (exakt, je Stunde; Grenze REFILL_MAX_SOURCE_ROWS mit Vorschlag suggestTo), dann EINE Abfrage über
// refill_episode: vorläufige Regel (isRefillCandidate, ganzzahlig in SQL), Rang je (Bar, Seite) nach G · P,
// Ausdünnung auf höchstens REFILL_MAX_ROWS (je (Bar, Seite) die k größten, k wie thinK) und Summen je Bar
// über alle Kandidaten – ein Lauf über die Tabelle (MATERIALIZED CTE), Antwortgröße begrenzt.
//
// Die Regel ist vorläufig und unkalibriert (KONZEPT-REFILL §10); jede Antwort trägt rule/provisional.
import { createHash } from 'node:crypto';
import {
  encodeRfl,
  RFL_CAND_DV,
  RFL_EXCLUDE_MASK,
  rflClassSql,
  RFL_DEFAULT_N_PCT,
  RFL_DEFAULT_X_BP,
  RFL_MAX_MIN_USDT,
  RFL_MIN_USDT_FLOOR,
  RFL_N_PCT_MAX,
  RFL_RULE,
  RFL_X_BP_MAX,
  TIMEFRAMES,
  type RflBarColumns,
  type RflEventColumns,
  type RflLoc,
  type RflMeta,
} from '@orderflow/core';
import { vpLevelPrices } from '@orderflow/core/lab';
import type { FastifyInstance } from 'fastify';
import type { SymbolState } from '../catalog.ts';
import { guardedRead, requireSymbol, type Deps } from '../context.ts';
import { int, type ReadTx } from '../db.ts';
import { badRequest, unprocessable } from '../errors.ts';
import { makeResponse } from '../http.ts';
import { checkRange, DAY_MS, HOUR_MS, MAX_TIME_MS, Params, SYMBOL_RE } from '../params.ts';
import { tsLit } from '../queries.ts';
import {
  ms,
  REFILL_CAND_JOIN_SQL,
  REFILL_DAY_FP_SQL,
  REFILL_DERIVED_SQL,
  REFILL_RV,
  refillPlan,
  refillSuggestTo,
  type RefillInfo,
} from '../refill-plan.ts';
import { serveVersioned } from '../respond.ts';

/** Höchstzahl Bars je Anfrage (der Browser fragt Abschnitte zu 1 000 Bars an). */
export const REFILL_MAX_BARS = 2_500;
/**
 * Längster Zeitraum je Anfrage (Tage): ein Abschnitt des Browsers im Zeitrahmen 1d umfasst 1 000 Tage. Die Last
 * begrenzt nicht die Spanne, sondern die Zahl der gespeicherten Zeilen (REFILL_MAX_SOURCE_ROWS).
 */
export const REFILL_MAX_SPAN_DAYS = 1_100;
/** Höchstzahl Kandidaten je Antwort (≥ 2 · 2 · REFILL_MAX_BARS: k ≥ 2 bleibt immer möglich). */
export const REFILL_MAX_ROWS = 10_000;
/**
 * Höchstzahl zu lesender Kandidaten je Anfrage (refill_cand in den Größenklassen der Mindestgröße, vorab exakt aus
 * refill_cand_hour gezählt). Gemessen (R3b, Mac, Wegwerf-DB, 34 BTC-Extremtage, ohne Parallelarbeiter, warm):
 * Standardschwellen ≈ 0,28 µs je gelesener Zeile (15m: 341 Tsd. Zeilen in 97 ms), kleinste Schwellen (fast jede
 * Zeile ein Kandidat; Rang, Sortierung, Summen ≈ 1,2 µs je Kandidat) ≈ 1,1 µs je Zeile (1m: ≈ 167 Tsd. in 179 ms).
 * Der VPS war bei der alten Abfrage ≈ 4–5 × langsamer als der Mac (≈ 1,0–1,3 µs/Zeile warm). Hochrechnung mit
 * Faktor 5 für 200 000 Zeilen, warm: Standard ≈ 0,3 s, kleinste Schwellen ≈ 1,1 s; kalt ist nicht gemessen. Das
 * Zeitlimit (5 s) hat in beiden Fällen Abstand; am Server nachmessen. ≈ 6 Extremtage bzw. ≈ 25 gewöhnliche BTC-Tage
 * je Anfrage bei Standardschwellen. Darüber 422 mit suggestTo (der Browser teilt am sichtbaren Bereich).
 */
export const REFILL_MAX_SOURCE_ROWS = 200_000;
/** Ortsfilter: halbe Bandbreite um ein Level in Basispunkten des Preises. */
export const REFILL_LOC_TOL_BP = 5;
/** Ortsfilter: Fenster des 4-h-Extrems. */
export const REFILL_LOC_EXT_MS = 4 * HOUR_MS;
/**
 * Ortsfilter: höchstens so viele UTC-Tage zwischen dem ersten und dem letzten gespeicherten Tag im Bereich.
 * Gelesen werden nur diese Tage (1-min-Bars ab 4 h davor, Tagesprofile ab dem Vortag) – harte Obergrenze
 * ≈ 14 · 1 440 + 240 Minuten und 15 Tagesprofile je Anfrage, unabhängig von Zeitrahmen und Abschnittslänge.
 * Darüber 422 `loc_span_exceeded` mit suggestTo.
 */
export const REFILL_LOC_MAX_DAYS = 14;
/** Version des Antwortaufbaus (Teil der dataVersion). */
export const REFILL_BUILD_VERSION = 1;

if (REFILL_MAX_ROWS < 4 * REFILL_MAX_BARS) throw new Error('REFILL_MAX_ROWS zu klein');

const BIN = 'application/octet-stream';
const LOC_RE = /^(all|levels)$/;

/** Ankündigung in /symbols: Ebene verfügbar (Tabellen lesbar, Einheiten passend) und gespeicherte Tage. */
export function refillsInfo(s: SymbolState): {
  available: boolean;
  days: number;
  from: number | null;
  to: number | null;
} | null {
  const r = s.refill;
  if (!r) return null;
  let n = 0;
  let a: number | null = null;
  let b: number | null = null;
  for (const [d, x] of r.days)
    if ((x.state === 'ok' || x.state === 'tail_pending') && x.derived) {
      n++;
      a = Math.min(a ?? d, d);
      b = Math.max(b ?? d, d);
    }
  return {
    available: n > 0,
    days: n,
    from: a === null ? null : a * DAY_MS,
    to: b === null ? null : (b + 1) * DAY_MS,
  };
}

export function refillLimits() {
  return {
    maxBars: REFILL_MAX_BARS,
    maxRows: REFILL_MAX_ROWS,
    maxSourceRows: REFILL_MAX_SOURCE_ROWS,
    maxSpanDays: REFILL_MAX_SPAN_DAYS,
    minUsdt: { min: RFL_MIN_USDT_FLOOR, max: RFL_MAX_MIN_USDT },
    nPct: { min: 0, max: RFL_N_PCT_MAX, default: RFL_DEFAULT_N_PCT },
    xBp: { min: 1, max: RFL_X_BP_MAX, default: RFL_DEFAULT_X_BP },
    pre: { default: 1 },
    v0MinUsdt: { min: 0, max: RFL_MAX_MIN_USDT, default: 0 },
    locMaxDays: REFILL_LOC_MAX_DAYS,
    loc: ['all', 'levels'],
    rule: RFL_RULE,
    provisional: true,
  };
}

const lit = (n: number, what: string) => {
  if (!Number.isSafeInteger(n)) throw new Error(`${what} ${n}`);
  return String(n);
};

export interface RefillQuery {
  symId: number;
  from: number;
  to: number;
  /**
   * gespeicherte (abgeleitete) UTC-Tage im Bereich (plan.storedDays): nur Kandidaten dieser Tage zählen – Zeilen
   * eines nicht (mehr) passend abgeleiteten Nachbartags erscheinen weder als Marker noch in Summen oder `total`
   */
  days: readonly number[];
  tfSec: number;
  tickUnits: number;
  /** 10^(Preis- + Mengenstellen): G · P je USDT */
  unitsPerUsdt: number;
  minUsdt: number;
  nPct: number;
  xBp: number;
  /** V0 > 0 verlangen */
  pre: boolean;
  /** V0 · P ≥ v0MinUsdt (0 = keine Bedingung) */
  v0MinUsdt: number;
  /** Quelle der Zeilen: Tagestabelle (Standard) oder die Episoden (Referenz, Tests) */
  source?: 'cand' | 'episode';
  maxRows: number;
  /** Ortsfilter (nur über die gespeicherten Tage, s. RefillLevels); null = aus */
  levels: RefillLevels | null;
}

/**
 * Ortsfilter als Felder für einen Zugriff per Index (kein Verbund, kein Fenster in der Abfrage – O(1) je Zeile,
 * unabhängig von Statistik und Plan): Level je UTC-Tag ab d0 (Index Tag − d0), 4-h-Hoch/-Tief je Minute ab mFrom
 * (Index Minute − mFrom; null = keine 1-min-Bar in dieser Minute bzw. keine in den 4 h davor).
 */
export interface RefillLevels {
  d0: number;
  pdh: (number | null)[];
  pdl: (number | null)[];
  vah: (number | null)[];
  val: (number | null)[];
  /** erste Minute (ms) der Felder hi4/lo4 */
  mFrom: number;
  hi4: (number | null)[];
  lo4: (number | null)[];
}

const arrLit = (a: readonly (number | null)[], what: string) =>
  `{${a.map((v) => (v === null ? 'NULL' : lit(v, what))).join(',')}}`;

/**
 * Kandidaten, Ausdünnung und Summen in EINER Abfrage. Zeilen: ['e', ts, dur, side, px, g, v0, v1, nq, G·P,
 * x10, n_trades, flags], ['b', bar (s), side, count, …, ΣG·P (Spalte 9), ΣN·P (Spalte 10)], ['k', k oder
 * NULL, total] (Spalten je Position typgleich; Summen als float8, sie können 2^63 überschreiten). Werte nur als geprüfte Ganzzahl-Literale bzw. Parameter.
 */
export function refillSql(q: RefillQuery): { text: string; params: (string | number)[] } {
  const tfMs = q.tfSec * 1000;
  const U = q.unitsPerUsdt;
  const minUnits = q.minUsdt * U;
  if (!Number.isSafeInteger(minUnits)) throw new Error('Schwelle außerhalb');
  const v0Units = q.v0MinUsdt * U;
  if (!Number.isSafeInteger(v0Units)) throw new Error('V0-Schwelle außerhalb');
  // Ortsfilter: Level (pdh, pdl, VAH, VAL des Vortags) und 4-h-Extrem per Index in Feld-Parametern
  const tol = lit(REFILL_LOC_TOL_BP, 'tol');
  const near = (c: string) =>
    `(${c} IS NOT NULL AND abs(e.px::int8 - ${c}) * 10000 <= ${tol} * e.px::int8)`;
  let loc = '';
  if (q.levels) {
    const L = q.levels;
    if (L.mFrom % 60_000 !== 0) throw new Error('mFrom nicht auf Minuten');
    const iD = `(floor(extract(epoch FROM e.t0))::int8 / 86400 - ${lit(L.d0, 'd0')} + 1)::int`;
    const iM = `(floor(extract(epoch FROM e.t0))::int8 / 60 - ${lit(L.mFrom / 60_000, 'mfrom')} + 1)::int`;
    const hi = `($6::int8[])[${iM}]`;
    const lo = `($7::int8[])[${iM}]`;
    loc = `AND (${near(`($2::int8[])[${iD}]`)} OR ${near(`($3::int8[])[${iD}]`)}
            OR ${near(`($4::int8[])[${iD}]`)} OR ${near(`($5::int8[])[${iD}]`)}
            OR (e.side = 2 AND ${hi} IS NOT NULL AND (${hi} - e.px::int8) * 10000 <= ${tol} * e.px::int8)
            OR (e.side = 1 AND ${lo} IS NOT NULL AND (e.px::int8 - ${lo}) * 10000 <= ${tol} * e.px::int8))`;
  }
  const join = '';
  // Quelle: Tagestabelle der Kandidaten (Standard, R3b; nur die Größenklassen der Mindestgröße) oder – Referenz für
  // den Vergleichstest – die Episoden selbst. Die Regel ist in beiden Fällen dieselbe vollständige Bedingung.
  const cand = (q.source ?? 'cand') === 'cand';
  const table = cand ? 'refill_cand' : 'refill_episode';
  const V1 = cand ? 'e.v1' : 'e.v1_1';
  const dur = cand
    ? 'e.dur'
    : '((extract(epoch FROM e.t_last) - extract(epoch FROM e.t0)) * 1000)::int4';
  const srcCond = cand
    ? ` AND e.dv = ${lit(RFL_CAND_DV, 'dv')} AND e.ub >= ${rflClassSql(`${lit(q.minUsdt, 'min')}::numeric`)}`
    : '';
  // nur gespeicherte Tage (Parameter nach den Ortsfilter-Feldern)
  const pDays = q.levels ? 8 : 2;
  const dayCond = `
             AND floor(extract(epoch FROM e.t0))::int8 / 86400 = ANY($${pDays}::int8[])`;
  const text = `
    WITH
    c AS MATERIALIZED (
      SELECT *, row_number() OVER (PARTITION BY b, side ORDER BY gp DESC, ts, px) AS rk
        FROM (
          SELECT (extract(epoch FROM e.t0) * 1000)::int8 AS ts,
                 (extract(epoch FROM e.t0) * 1000)::int8 / ${lit(tfMs, 'tf')} AS b,
                 ${dur} AS dur,
                 e.side, e.px, e.g, e.v0, ${V1} AS v1, e.g - (e.v0 - ${V1}) AS nq,
                 e.g * e.px::int8 AS gp, (e.g - (e.v0 - ${V1})) * e.px::int8 AS np,
                 e.x10, e.n_trades, e.flags
            FROM ${table} e ${join}
           WHERE e.sym_id = $1 AND e.rv = ${lit(REFILL_RV, 'rv')}${srcCond}
             AND e.t0 >= ${tsLit(q.from)} AND e.t0 < ${tsLit(q.to)}${dayCond}
             AND (e.flags & ${lit(RFL_EXCLUDE_MASK, 'mask')}) = 0
             AND e.v0 IS NOT NULL AND e.x10 IS NOT NULL AND ${V1} > 0${q.pre ? ' AND e.v0 > 0' : ''}
             AND e.g * e.px::int8 >= ${lit(minUnits, 'min')}${
               q.v0MinUsdt > 0
                 ? `
             AND e.v0 * e.px::int8 >= ${lit(v0Units, 'v0min')}`
                 : ''
             }
             AND e.x10::int8 * ${lit(q.tickUnits * 10_000, 'tick')} < ${lit(q.xBp, 'xbp')} * e.px::int8
             AND e.g - (e.v0 - ${V1}) > 0
             AND (e.g - (e.v0 - ${V1})) * 100 >= ${lit(q.nPct, 'npct')} * e.g
             ${loc}) r),
    tot AS (SELECT count(*) AS n FROM c),
    kk AS (
      SELECT CASE WHEN (SELECT n FROM tot) <= ${lit(q.maxRows, 'max')} THEN NULL
                  ELSE (SELECT max(rk) FROM (SELECT rk, sum(count(*)) OVER (ORDER BY rk) AS cum
                                               FROM c GROUP BY rk) z
                         WHERE cum <= ${lit(q.maxRows, 'max')}) END AS k)
    SELECT 'e', ts, dur::int8, side::int8, px::int8, g, v0, v1, nq, gp::float8, x10::float8, n_trades::int8,
           flags::int8
      FROM c, kk WHERE kk.k IS NULL OR c.rk <= kk.k
    UNION ALL
    SELECT 'b', b * ${lit(q.tfSec, 'tfs')}, side::int8, count(*), NULL, NULL, NULL, NULL, NULL,
           sum(gp)::float8, sum(np)::float8, NULL, NULL
      FROM c GROUP BY b, side
    UNION ALL
    SELECT 'k', (SELECT k FROM kk), (SELECT n FROM tot), NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
           NULL, NULL`;
  const params: (string | number)[] = [q.symId];
  if (q.levels) {
    const L = q.levels;
    params.push(
      arrLit(L.pdh, 'pdh'),
      arrLit(L.pdl, 'pdl'),
      arrLit(L.vah, 'vah'),
      arrLit(L.val, 'val'),
      arrLit(L.hi4, 'hi4'),
      arrLit(L.lo4, 'lo4'),
    );
  }
  params.push(arrLit(q.days, 'day'));
  if (params.length !== pDays) throw new Error('Parameterzählung');
  return { text, params };
}

export interface RefillResult {
  events: RflEventColumns;
  bars: RflBarColumns;
  total: number;
  k: number | null;
}

export async function queryRefills(tx: ReadTx, q: RefillQuery): Promise<RefillResult> {
  const { text, params } = refillSql(q);
  const rows = await tx.rows(text, params);
  const ev = rows.filter((r) => r[0] === 'e');
  // Reihenfolge nach Zeit (Seite, Preis als Gleichstand), wie validateRows es verlangt
  ev.sort((a, b) => int(a[1]) - int(b[1]) || int(a[3]) - int(b[3]) || int(a[4]) - int(b[4]));
  const tfMs = q.tfSec * 1000;
  const U = q.unitsPerUsdt;
  const events: RflEventColumns = {
    ts: Float64Array.from(ev, (r) => int(r[1])),
    dur: Int32Array.from(ev, (r) => int(r[2])),
    bar: Int32Array.from(ev, (r) => {
      const t = int(r[1]);
      return (t - (t % tfMs)) / 1000;
    }),
    side: Int32Array.from(ev, (r) => int(r[3])),
    px: Int32Array.from(ev, (r) => int(r[4])),
    g: Float64Array.from(ev, (r) => int(r[5])),
    v0: Float64Array.from(ev, (r) => int(r[6])),
    v1: Float64Array.from(ev, (r) => int(r[7])),
    nq: Float64Array.from(ev, (r) => int(r[8])),
    usdt: Float64Array.from(ev, (r) => Number(r[9]) / U),
    x10: Int32Array.from(ev, (r) => int(r[10])),
    nTrades: Int32Array.from(ev, (r) => int(r[11])),
    flags: Int32Array.from(ev, (r) => int(r[12])),
  };
  const by = new Map<
    number,
    { bidC: number; askC: number; bidG: number; askG: number; bidN: number; askN: number }
  >();
  for (const r of rows) {
    if (r[0] !== 'b') continue;
    const t = int(r[1]);
    let x = by.get(t);
    if (!x) by.set(t, (x = { bidC: 0, askC: 0, bidG: 0, askG: 0, bidN: 0, askN: 0 }));
    const n = int(r[3]);
    const gp = Number(r[9]) / U;
    const np = Number(r[10]) / U;
    if (int(r[2]) === 1) {
      x.bidC += n;
      x.bidG += gp;
      x.bidN += np;
    } else {
      x.askC += n;
      x.askG += gp;
      x.askN += np;
    }
  }
  const barsT = [...by.keys()].sort((a, b) => a - b);
  const bars: RflBarColumns = {
    bar: Int32Array.from(barsT),
    bidC: Int32Array.from(barsT, (t) => by.get(t)!.bidC),
    askC: Int32Array.from(barsT, (t) => by.get(t)!.askC),
    bidG: Float64Array.from(barsT, (t) => by.get(t)!.bidG),
    askG: Float64Array.from(barsT, (t) => by.get(t)!.askG),
    bidN: Float64Array.from(barsT, (t) => by.get(t)!.bidN),
    askN: Float64Array.from(barsT, (t) => by.get(t)!.askN),
  };
  const kr = rows.find((r) => r[0] === 'k')!;
  const total = int(kr[2]);
  const k = kr[1] === null ? null : int(kr[1]);
  if (k !== null && k < 1) throw new Error('Ausdünnung ohne Ergebnis (Grenzen inkonsistent)');
  return { events, bars, total, k };
}

/**
 * Zu lesende Kandidaten je Stunde im Bereich (refill_cand_hour, nur die Größenklassen der Mindestgröße – genau die
 * Zeilen, die die Abfrage liest).
 */
export async function queryRefillHours(
  tx: ReadTx,
  symId: number,
  from: number,
  to: number,
  minUsdt: number,
): Promise<[number, number][]> {
  const a = Math.floor(from / HOUR_MS) * HOUR_MS;
  const rows = await tx.rows(
    `SELECT ((extract(epoch FROM day::timestamp) * 1000)::int8 + hour::int8 * ${HOUR_MS}) AS h,
            sum(n)::int8
       FROM refill_cand_hour
      WHERE sym_id = $1 AND rv = ${lit(REFILL_RV, 'rv')} AND dv = ${lit(RFL_CAND_DV, 'dv')}
        AND ub >= ${rflClassSql(`${lit(minUsdt, 'min')}::numeric`)}
        AND day >= (${tsLit(a)} AT TIME ZONE 'UTC')::date AND day <= (${tsLit(to)} AT TIME ZONE 'UTC')::date
      GROUP BY 1 ORDER BY 1`,
    [symId],
  );
  return rows
    .map((r) => [int(r[0]), int(r[1])] as [number, number])
    .filter(([h]) => h >= a && h < to);
}

/**
 * Level des Ortsfilters je UTC-Tag D in [d0, d1] (nur gespeicherte Tage, höchstens REFILL_LOC_MAX_DAYS):
 * Hoch/Tief (pdh/pdl) und VAH/VAL (Volumenprofil fp_1d_b100, VA 70 %, Zeilenmitten wie im Chart; core/lab
 * vpLevelPrices) des Vortags D − 1. Tage ohne Daten des Vortags fehlen in `day` (dort wirkt nur das 4-h-Extrem;
 * der Header meldet ihre Zahl).
 */
export async function queryRefillLevels(
  tx: ReadTx,
  s: SymbolState,
  d0: number,
  d1: number,
): Promise<{
  day: number[];
  d0: number;
  pdh: (number | null)[];
  pdl: (number | null)[];
  vah: (number | null)[];
  val: (number | null)[];
}> {
  if (d1 - d0 + 1 > REFILL_LOC_MAX_DAYS) throw new Error('Ortsfilter: zu viele Tage');
  const by = new Map<
    number,
    { pdh: number | null; pdl: number | null; vah: number | null; val: number | null }
  >();
  const at = (d: number) => {
    let x = by.get(d);
    if (!x) by.set(d, (x = { pdh: null, pdl: null, vah: null, val: null }));
    return x;
  };
  const hl = await tx.rows(
    `SELECT floor(extract(epoch FROM ts))::int8 / 86400 AS d, max(high_px)::int8, min(low_px)::int8
       FROM bar_1m WHERE sym_id = $1 AND ts >= ${tsLit((d0 - 1) * DAY_MS)} AND ts < ${tsLit(d1 * DAY_MS)}
      GROUP BY 1 ORDER BY 1`,
    [s.symId],
  );
  for (const r of hl) {
    const x = at(int(r[0]) + 1);
    x.pdh = int(r[1]);
    x.pdl = int(r[2]);
  }
  const vp = await tx.rows(
    `SELECT floor(extract(epoch FROM ts))::int8 / 86400 AS d, px, buy_q::float8, sell_q::float8
       FROM fp_1d_b100 WHERE sym_id = $1 AND ts >= ${tsLit((d0 - 1) * DAY_MS)} AND ts < ${tsLit(d1 * DAY_MS)}
      ORDER BY 1, 2`,
    [s.symId],
  );
  const rowPx = 100 * s.tickRefUnits;
  const prof = new Map<number, { px: number[]; buy: number[]; sell: number[] }>();
  for (const r of vp) {
    const d = int(r[0]);
    let x = prof.get(d);
    if (!x) prof.set(d, (x = { px: [], buy: [], sell: [] }));
    x.px.push(int(r[1]));
    x.buy.push(Number(r[2]));
    x.sell.push(Number(r[3]));
  }
  for (const [d, x] of prof) {
    const lv = vpLevelPrices({ rowPx, px: x.px, buy: x.buy, sell: x.sell });
    if (!lv) continue;
    const y = at(d + 1);
    y.vah = Math.round(lv.vah);
    y.val = Math.round(lv.val);
  }
  const days = [...by.keys()].filter((d) => d >= d0 && d <= d1).sort((a, b) => a - b);
  const span = Array.from({ length: d1 - d0 + 1 }, (_, i) => d0 + i);
  return {
    day: days,
    d0,
    pdh: span.map((d) => by.get(d)?.pdh ?? null),
    pdl: span.map((d) => by.get(d)?.pdl ?? null),
    vah: span.map((d) => by.get(d)?.vah ?? null),
    val: span.map((d) => by.get(d)?.val ?? null),
  };
}

/**
 * 4-h-Extrem je Minute in [mFrom, mTo): Hoch bzw. Tief der 1-min-Bars in [Minute − 4 h, Minute − 1 min] – wie die
 * Fensterfunktion `RANGE BETWEEN '4 hours' PRECEDING AND '1 minute' PRECEDING` über die vorhandenen Bars, gezählt nur
 * an Minuten mit eigener Bar (eine Episode hat immer Trades in ihrer Minute). Gleitendes Maximum/Minimum in O(n)
 * über höchstens REFILL_LOC_MAX_DAYS · 1 440 + 240 Bars.
 */
export async function queryRefillExtremes(
  tx: ReadTx,
  symId: number,
  mFrom: number,
  mTo: number,
): Promise<{ hi4: (number | null)[]; lo4: (number | null)[] }> {
  const M = 60_000;
  const W = REFILL_LOC_EXT_MS / M;
  const base = mFrom / M - W;
  const n = (mTo - mFrom) / M;
  if (!Number.isInteger(n) || n < 0 || n > (REFILL_LOC_MAX_DAYS + 1) * 1440)
    throw new Error('4-h-Extrem: Bereich');
  const len = n + W;
  const hi = new Array<number | null>(len).fill(null);
  const lo = new Array<number | null>(len).fill(null);
  for (const r of await tx.rows(
    `SELECT (extract(epoch FROM ts)::int8 / 60)::int8, high_px, low_px FROM bar_1m
      WHERE sym_id = $1 AND ts >= ${tsLit(mFrom - REFILL_LOC_EXT_MS)} AND ts < ${tsLit(mTo)}`,
    [symId],
  )) {
    const k = int(r[0]) - base;
    if (k >= 0 && k < len) {
      hi[k] = int(r[1]);
      lo[k] = int(r[2]);
    }
  }
  const hi4 = new Array<number | null>(n).fill(null);
  const lo4 = new Array<number | null>(n).fill(null);
  // gleitendes Fenster [k − W, k − 1] (monotone Deques über Indizes mit Bar)
  const dh: number[] = [];
  const dl: number[] = [];
  let hh = 0;
  let hl = 0;
  for (let k = 1; k < len; k++) {
    const add = k - 1;
    if (hi[add] !== null) {
      while (dh.length > hh && hi[dh[dh.length - 1]!]! <= hi[add]!) dh.pop();
      dh.push(add);
      while (dl.length > hl && lo[dl[dl.length - 1]!]! >= lo[add]!) dl.pop();
      dl.push(add);
    }
    while (dh.length > hh && dh[hh]! < k - W) hh++;
    while (dl.length > hl && dl[hl]! < k - W) hl++;
    if (k >= W && hi[k] !== null) {
      hi4[k - W] = dh.length > hh ? hi[dh[hh]!]! : null;
      lo4[k - W] = dl.length > hl ? lo[dl[hl]!]! : null;
    }
  }
  return { hi4, lo4 };
}

function versionOf(parts: unknown[], final: boolean, fp: string): string {
  return createHash('sha256')
    .update(JSON.stringify([parts, final ? 'final' : 'open', fp]))
    .digest('base64url')
    .slice(0, 27);
}

/** Refill-Zustand aus dem Snapshot (gleiches Format wie der Katalog). */
async function readRefillInfo(
  tx: ReadTx,
  symId: number,
  from: number,
  to: number,
): Promise<RefillInfo> {
  const info: RefillInfo = { days: new Map(), gaps: [] };
  for (const r of await tx.rows(
    `SELECT (s.day - DATE '1970-01-01')::int, s.state, s.f_usdt::float8,
            coalesce(s.n_episodes, 0)::int8 + coalesce(s.n_sampled, 0)::int8, ${REFILL_DAY_FP_SQL},
            ${REFILL_DERIVED_SQL}
       FROM refill_status s ${REFILL_CAND_JOIN_SQL}
      WHERE s.sym_id = $1 AND s.rv = ${lit(REFILL_RV, 'rv')}
        AND s.day >= (${tsLit(from)} AT TIME ZONE 'UTC')::date AND s.day <= (${tsLit(to)} AT TIME ZONE 'UTC')::date`,
    [symId],
  ))
    info.days.set(int(r[0]), {
      state: String(r[1]),
      fUsdt: r[2] === null ? null : Number(r[2]),
      rows: int(r[3]),
      fp: String(r[4]),
      derived: r[5] === true,
    });
  for (const r of await tx.rows(
    `SELECT ${ms('from_ts')}, ${ms('to_ts')}, reason FROM refill_gap
      WHERE sym_id = $1 AND rv = ${lit(REFILL_RV, 'rv')} AND to_ts >= ${tsLit(from)} AND from_ts < ${tsLit(to)}
      ORDER BY from_ts, reason`,
    [symId],
  ))
    info.gaps.push({ from: int(r[0]), to: int(r[1]), reason: String(r[2]) });
  return info;
}

/** Katalogstand auf den Bereich beschränkt (dieselbe Form wie readRefillInfo, für die Vorab-Version). */
function infoInRange(info: RefillInfo | null, from: number, to: number): RefillInfo | null {
  if (!info) return null;
  const d0 = Math.floor(from / DAY_MS);
  const d1 = Math.floor(to / DAY_MS);
  const days = new Map([...info.days].filter(([d]) => d >= d0 && d <= d1));
  return { days, gaps: info.gaps.filter((g) => g.to >= from && g.from < to) };
}

export function registerRefillRoutes(app: FastifyInstance, deps: Deps): void {
  app.get('/api/v1/refills', async (req, reply) => {
    const p = new Params(req.query);
    const symName = p.str('sym', SYMBOL_RE);
    const tf = p.tf();
    const from = p.int('from', 0, MAX_TIME_MS);
    const to = p.int('to', 0, MAX_TIME_MS);
    const minReq = p.int('min', RFL_MIN_USDT_FLOOR, RFL_MAX_MIN_USDT);
    const nPct = p.int('npct', 0, RFL_N_PCT_MAX, RFL_DEFAULT_N_PCT);
    const xBp = p.int('xbp', 1, RFL_X_BP_MAX, RFL_DEFAULT_X_BP);
    const preVis = p.int('pre', 0, 1, 1) === 1;
    const v0Min = p.int('v0min', 0, RFL_MAX_MIN_USDT, 0);
    const loc = (p.strOpt('loc', LOC_RE) ?? 'all') as RflLoc;
    p.done();
    const s = requireSymbol(deps, symName);
    if (!s.refill) throw badRequest(`Refills für ${s.name} nicht verfügbar`);
    const tfSec = TIMEFRAMES[tf];
    checkRange(from, to, tfSec * 1000, 'refills');
    if ((to - from) / (tfSec * 1000) > REFILL_MAX_BARS)
      throw badRequest(`höchstens ${REFILL_MAX_BARS} Bars je Anfrage`);
    if (to - from > REFILL_MAX_SPAN_DAYS * DAY_MS)
      throw badRequest(`höchstens ${REFILL_MAX_SPAN_DAYS} Tage je Anfrage`);
    const parts = [
      'rfl',
      REFILL_BUILD_VERSION,
      RFL_RULE,
      s.name,
      tf,
      from,
      to,
      minReq,
      nPct,
      xBp,
      preVis,
      v0Min,
      loc,
      REFILL_MAX_ROWS,
      REFILL_MAX_SOURCE_ROWS,
    ];
    const now = Date.now();
    const plan0 = refillPlan(from, to, infoInRange(s.refill, from, to), now);
    const pre = {
      dataVersion: versionOf(parts, plan0.final, plan0.fingerprint),
      final: plan0.final,
    };
    req.ctx.src = 'refill_cand';
    const key = `rfl|${s.name}|${tf}|${from}|${to}|${minReq}|${nPct}|${xBp}|${preVis ? 1 : 0}|${v0Min}|${loc}`;
    const unitsPerUsdt = 10 ** (s.priceDecimals + s.qtyDecimals);
    return serveVersioned(deps, req, reply, key, pre, async (ctx) => {
      const r = await guardedRead(deps, ctx, async (tx) => {
        const info = await readRefillInfo(tx, s.symId, from, to);
        const plan = refillPlan(from, to, info, now);
        // F der gespeicherten Tage: darunter gibt es keine Zeilen (nur die Stichprobe, nie ein Ereignis)
        const minUsdt = Math.max(minReq, Math.ceil(plan.storedMinUsdt ?? 0));
        // gezählt (und gelesen) werden nur Zeilen gespeicherter Tage, s. RefillQuery.days
        const stored = new Set(plan.storedDays);
        const hours = (await queryRefillHours(tx, s.symId, from, to, minUsdt)).filter(([h]) =>
          stored.has(Math.floor(h / DAY_MS)),
        );
        const scanned = hours.reduce((a, h) => a + h[1], 0);
        if (scanned > REFILL_MAX_SOURCE_ROWS) {
          const suggestTo = refillSuggestTo(hours, from, tfSec * 1000, REFILL_MAX_SOURCE_ROWS);
          throw unprocessable(
            `Bereich zu groß (${scanned} zu lesende Kandidaten > ${REFILL_MAX_SOURCE_ROWS}); kürzer anfragen`,
            {
              reason: 'source_rows_exceeded',
              rows: scanned,
              limit: REFILL_MAX_SOURCE_ROWS,
              suggestTo: suggestTo !== null && suggestTo < to ? suggestTo : null,
            },
          );
        }
        const empty = scanned === 0 || plan.storedDays.length === 0;
        // Ortsfilter: nur über die gespeicherten Tage (harte Obergrenze REFILL_LOC_MAX_DAYS, unabhängig vom
        // Zeitrahmen); 1-min-Bars ab 4 h vor dem ersten Tag bzw. Bereichsbeginn
        let levels: RefillQuery['levels'] = null;
        let locMissingDays = 0;
        if (loc === 'levels' && !empty) {
          const fd = plan.storedDays[0]!;
          const ld = plan.storedDays[plan.storedDays.length - 1]!;
          if (ld - fd + 1 > REFILL_LOC_MAX_DAYS) {
            const end =
              Math.floor(((fd + REFILL_LOC_MAX_DAYS) * DAY_MS) / (tfSec * 1000)) * tfSec * 1000;
            throw unprocessable(
              `Ortsfilter höchstens über ${REFILL_LOC_MAX_DAYS} Tage mit Refill-Daten; kürzer anfragen`,
              {
                reason: 'loc_span_exceeded',
                days: ld - fd + 1,
                limit: REFILL_LOC_MAX_DAYS,
                suggestTo: end > from && end < to ? end : null,
              },
            );
          }
          const lv = await queryRefillLevels(tx, s, fd, ld);
          const have = new Set(lv.day);
          locMissingDays = plan.storedDays.filter((d) => !have.has(d)).length;
          const mFrom = Math.max(from, fd * DAY_MS);
          const mTo = Math.min(to, (ld + 1) * DAY_MS);
          const ex = await queryRefillExtremes(tx, s.symId, mFrom, mTo);
          levels = {
            d0: lv.d0,
            pdh: lv.pdh,
            pdl: lv.pdl,
            vah: lv.vah,
            val: lv.val,
            mFrom,
            hi4: ex.hi4,
            lo4: ex.lo4,
          };
        }
        const res = empty
          ? null
          : await queryRefills(tx, {
              symId: s.symId,
              from,
              to,
              days: plan.storedDays,
              tfSec,
              tickUnits: s.tickRefUnits,
              unitsPerUsdt,
              minUsdt,
              nPct,
              xBp,
              pre: preVis,
              v0MinUsdt: v0Min,
              maxRows: REFILL_MAX_ROWS,
              levels,
            });
        return { plan, res, scanned, minUsdt, locMissingDays };
      });
      const { plan, res, scanned, minUsdt, locMissingDays } = r;
      const dataVersion = versionOf(parts, plan.final, plan.fingerprint);
      const events: RflEventColumns = res?.events ?? {
        ts: new Float64Array(0),
        dur: new Int32Array(0),
        bar: new Int32Array(0),
        side: new Int32Array(0),
        px: new Int32Array(0),
        g: new Float64Array(0),
        v0: new Float64Array(0),
        v1: new Float64Array(0),
        nq: new Float64Array(0),
        usdt: new Float64Array(0),
        x10: new Int32Array(0),
        nTrades: new Int32Array(0),
        flags: new Int32Array(0),
      };
      const bars: RflBarColumns = res?.bars ?? {
        bar: new Int32Array(0),
        bidC: new Int32Array(0),
        askC: new Int32Array(0),
        bidG: new Float64Array(0),
        askG: new Float64Array(0),
        bidN: new Float64Array(0),
        askN: new Float64Array(0),
      };
      const total = res?.total ?? 0;
      const meta: RflMeta = {
        kind: 'refills',
        sym: s.name,
        tf,
        tfSec,
        priceDecimals: s.priceDecimals,
        qtyDecimals: s.qtyDecimals,
        tickRefUnits: s.tickRefUnits,
        from,
        to,
        rule: RFL_RULE,
        provisional: true,
        minUsdt,
        nPct,
        xBp,
        pre: preVis,
        v0MinUsdt: v0Min,
        loc,
        locMissingDays,
        storedMinUsdt: plan.storedMinUsdt,
        maxRows: REFILL_MAX_ROWS,
        total,
        omitted: total - events.ts.length,
        k: total > events.ts.length ? (res?.k ?? null) : null,
        scanned,
        coverage: plan.spans,
        dataVersion,
        final: plan.final,
      };
      const u8 = encodeRfl({ meta, events, bars });
      const body = Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength);
      return makeResponse(body, BIN, dataVersion, plan.final, true);
    });
  });
}
