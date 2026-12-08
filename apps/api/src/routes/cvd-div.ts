// GET /api/v1/cvd-div – CVD-Divergenz am Level (Beobachtung, Regel cvd-div-1), Vertrag in docs/CVD-DIVERGENZ-API.md.
//
// Rechenort Server: aus bar_1m (Hoch, Tief, Schluss, Taker-Kauf/-Verkauf) und den Vortags-Levels (dieselbe Funktion
// wie der Refill-Ortsfilter, queryRefillLevels) mit dem reinen Kern @orderflow/core/cvd-div. Unabhängig vom
// Zeitrahmen des Charts: Anfragen sind ganze UTC-Tage [from, to); jeder Tag wird mit festem Startpunkt
// (divCalcStart, 00:00 − 240 min) für sich gerechnet – verschiedene Ausschnitte liefern für einen Tag dieselben
// Marker samt Endzustand. Laufender Tag: bis zur letzten geschriebenen, abgeschlossenen Minute (committedTo).
//
// Zwischenspeicher: (1) die versionierte Antwort (serveVersioned, ETag/304); (2) je Tag das Ergebnis, sobald Vortag,
// Tag und Folgetag unveränderlich sind (Schlüssel mit deren Datenversionen) – ein warmer Abruf eines anderen
// Ausschnitts rechnet dann nichts und liest nichts.
import { createHash } from 'node:crypto';
import {
  DIV_DAY_LEVELS,
  DIV_DEFAULTS,
  DIV_EXT_LEVELS,
  DIV_RULE_VERSION,
  divCalcStart,
  divConstantsJson,
  divergenceDays,
  type DayLevels,
  type DivCandle,
  type DivMarker,
  type DivParams,
} from '@orderflow/core/cvd-div';
import type { FastifyInstance } from 'fastify';
import type { SymbolState } from '../catalog.ts';
import { guardedRead, requireSymbol, type Deps } from '../context.ts';
import { int, type ReadTx } from '../db.ts';
import { badRequest } from '../errors.ts';
import { makeResponse } from '../http.ts';
import { DAY_MS, MAX_TIME_MS, MINUTE_MS, Params, SYMBOL_RE } from '../params.ts';
import { readCommittedTo, readDays, tsLit } from '../queries.ts';
import { serveVersioned } from '../respond.ts';
import { versionOf, type DayVersion } from '../versions.ts';
import { queryRefillLevels, REFILL_LOC_MAX_DAYS } from './refills.ts';

/** Längster Zeitraum je Anfrage (UTC-Tage). Der Browser fragt Blöcke zu 7 Tagen an. */
export const CVD_DIV_MAX_DAYS = 31;
/** Wählbare Schwellen q in % (Regler); Standard = eingefrorener Wert. */
export const CVD_DIV_Q_STEPS: readonly number[] = [3, 5, 8, 12];
/** Version des Antwortaufbaus (Teil der dataVersion). */
export const CVD_DIV_BUILD_VERSION = 1;
/** Höchstzahl gemerkter Tagesergebnisse (je Symbol × Parameter; ein Tag ≈ wenige kB). */
export const CVD_DIV_DAY_CACHE = 4_000;

const CONSTANTS_SHA = createHash('sha256').update(divConstantsJson()).digest('hex');
const DEFAULT_Q_PCT = Math.round(DIV_DEFAULTS.q * 100);
if (!CVD_DIV_Q_STEPS.includes(DEFAULT_Q_PCT)) throw new Error('Standard-q nicht unter den Stufen');

/** Ankündigung in /symbols (limits): Ebene verfügbar, Regelversion, Regler. */
export function cvdDivLimits() {
  return {
    rule: DIV_RULE_VERSION,
    constantsSha256: CONSTANTS_SHA,
    maxDays: CVD_DIV_MAX_DAYS,
    q: { steps: CVD_DIV_Q_STEPS, default: DEFAULT_Q_PCT },
    ext: { default: false },
  };
}

export interface CvdDivDayOut {
  day: number;
  /** Vortags-Level des Tages (price_unit) oder null (kein Vortag) */
  levels: { pdh: number | null; pdl: number | null; vah: number | null; val: number | null } | null;
  /** Bars des Tages vorhanden */
  data: boolean;
  /** Tag vollständig gerechnet und unveränderlich (Vortag, Tag, Folgetag final) */
  final: boolean;
  /** der Tag selbst ist endgültig importiert (data_day.immutable); false = live geschrieben, Import steht aus */
  immutable: boolean;
}

export interface CvdDivMarkerOut {
  day: number;
  kind: DivMarker['kind'];
  side: DivMarker['side'];
  level: number;
  band: number;
  /** erster Test: Extremkerze (Beginn, ms) und Extrem; Zweittest: Beginn, Extremkerze, Extrem beim Marker */
  t1: number;
  p1: number;
  start2: number;
  t2: number;
  p2: number;
  /** Σ Delta und Σ Volumen (Lots) über die Kerzen (t1, t2]; r = dC / vol */
  dC: number;
  vol: number;
  r: number;
  c0: number;
  x: number;
  state: DivMarker['state'];
  tProv: number;
  tDecided: number | null;
  reason: DivMarker['reason'];
}

export interface CvdDivBody {
  kind: 'cvd-div';
  sym: string;
  from: number;
  to: number;
  rule: string;
  constantsSha256: string;
  /** q in %, 4-h-Beobachtung; frozen = genau die eingefrorenen Startwerte */
  params: { q: number; ext: boolean; frozen: boolean };
  priceDecimals: number;
  qtyDecimals: number;
  days: CvdDivDayOut[];
  markers: CvdDivMarkerOut[];
  /** fehlende Minuten [from, to) in den Tagen (keine Aussage) */
  gaps: { from: number; to: number }[];
  /** gerechnet bis (ms, Schluss der letzten Kerze); null ohne Daten */
  computedTo: number | null;
  dataVersion: string;
  final: boolean;
}

interface DayResult {
  day: CvdDivDayOut;
  markers: CvdDivMarkerOut[];
  gaps: { from: number; to: number }[];
  computedTo: number | null;
}

const dayCaches = new WeakMap<Deps, Map<string, DayResult>>();
function dayCache(deps: Deps): Map<string, DayResult> {
  let m = dayCaches.get(deps);
  if (!m) dayCaches.set(deps, (m = new Map()));
  return m;
}
/** Nur für Tests: Zahl und Leeren der gemerkten Tagesergebnisse. */
export function cvdDivDayCacheSize(deps: Deps): number {
  return dayCache(deps).size;
}

export function cvdDivParams(qPct: number, ext: boolean): DivParams {
  return {
    ...DIV_DEFAULTS,
    q: qPct / 100,
    levels: ext ? [...DIV_DAY_LEVELS, ...DIV_EXT_LEVELS] : DIV_DAY_LEVELS,
  };
}

function markerOut(m: DivMarker, day: number): CvdDivMarkerOut {
  return {
    day,
    kind: m.kind,
    side: m.side,
    level: m.level,
    band: m.band,
    t1: m.e1,
    p1: m.p1,
    start2: m.start2,
    t2: m.e2,
    p2: m.p2,
    dC: m.dC,
    vol: m.vol,
    r: m.r,
    c0: m.c0,
    x: m.x,
    state: m.state,
    tProv: m.tProv,
    tDecided: m.tDecided,
    reason: m.reason,
  };
}

/**
 * Rechnung eines Tages aus den Kerzen [divCalcStart(day), (day + 1) 00:00 + Ablauf) und den Vortags-Levels. Rein
 * (eigene Funktion für Tests: dieselbe Rechnung wie die Route).
 */
export function computeCvdDivDay(
  params: DivParams,
  day: number,
  candles: readonly DivCandle[],
  levels: DayLevels | null,
  final: boolean,
  immutable: boolean,
): DayResult {
  const r = divergenceDays(params, candles, (d) => (d === day ? levels : null), day, day);
  const lo = day * DAY_MS;
  const hi = lo + DAY_MS;
  const data = candles.some((c) => c.t >= lo && c.t < hi);
  return {
    day: {
      day,
      levels: levels
        ? { pdh: levels.pdh, pdl: levels.pdl, vah: levels.vah, val: levels.val }
        : null,
      data,
      final,
      immutable,
    },
    markers: r.markers.map((m) => markerOut(m, day)),
    gaps: r.gaps,
    computedTo: r.computedTo === null ? null : Math.min(r.computedTo, hi),
  };
}

/** 1-min-Kerzen [a, b) (nur geschlossene, geschriebene Minuten: Beginn + 60 s ≤ committedTo). */
async function readCandles(tx: ReadTx, symId: number, a: number, b: number): Promise<DivCandle[]> {
  const rows = await tx.rows(
    `SELECT (extract(epoch FROM ts) * 1000)::int8, high_px, low_px, close_px, buy_q, sell_q
       FROM bar_1m WHERE sym_id = $1 AND ts >= ${tsLit(a)} AND ts < ${tsLit(b)} ORDER BY ts`,
    [symId],
  );
  return rows.map((r) => ({
    t: int(r[0]),
    h: int(r[1]),
    l: int(r[2]),
    c: int(r[3]),
    buy: int(r[4]),
    sell: int(r[5]),
  }));
}

/** Vortags-Level je Tag [d0, d1] über queryRefillLevels (in Blöcken zu höchstens REFILL_LOC_MAX_DAYS). */
async function readLevels(
  tx: ReadTx,
  s: SymbolState,
  d0: number,
  d1: number,
): Promise<Map<number, DayLevels | null>> {
  const out = new Map<number, DayLevels | null>();
  for (let a = d0; a <= d1; a += REFILL_LOC_MAX_DAYS) {
    const b = Math.min(d1, a + REFILL_LOC_MAX_DAYS - 1);
    const lv = await queryRefillLevels(tx, s, a, b);
    const have = new Set(lv.day);
    for (let d = a; d <= b; d++) {
      const i = d - lv.d0;
      out.set(
        d,
        have.has(d)
          ? {
              day: d,
              pdh: lv.pdh[i] ?? null,
              pdl: lv.pdl[i] ?? null,
              vah: lv.vah[i] ?? null,
              val: lv.val[i] ?? null,
            }
          : null,
      );
    }
  }
  return out;
}

export function registerCvdDivRoutes(app: FastifyInstance, deps: Deps): void {
  app.get('/api/v1/cvd-div', async (req, reply) => {
    const p = new Params(req.query);
    const symName = p.str('sym', SYMBOL_RE);
    const from = p.int('from', 0, MAX_TIME_MS);
    const to = p.int('to', 0, MAX_TIME_MS);
    const qPct = p.int('q', 1, 50, DEFAULT_Q_PCT);
    const ext = p.int('ext', 0, 1, 0) === 1;
    p.done();
    if (!CVD_DIV_Q_STEPS.includes(qPct))
      throw badRequest(`q muss eine der Stufen ${CVD_DIV_Q_STEPS.join(', ')} sein`);
    // from ≥ 1 Tag: Vortag und Vorlauf (divCalcStart) liegen dann nie vor 1970-01-01
    if (from < DAY_MS || from % DAY_MS !== 0 || to % DAY_MS !== 0 || to <= from)
      throw badRequest(
        'from/to müssen ganze UTC-Tage sein (Vielfache von 86 400 000, 86 400 000 ≤ from < to)',
      );
    const d0 = from / DAY_MS;
    const d1 = to / DAY_MS - 1;
    if (d1 - d0 + 1 > CVD_DIV_MAX_DAYS)
      throw badRequest(`höchstens ${CVD_DIV_MAX_DAYS} Tage je Anfrage`);
    const s = requireSymbol(deps, symName);
    const params = cvdDivParams(qPct, ext);
    const frozen = qPct === DEFAULT_Q_PCT && !ext;
    const parts = [
      'cvddiv',
      CVD_DIV_BUILD_VERSION,
      DIV_RULE_VERSION,
      CONSTANTS_SHA,
      s.name,
      qPct,
      ext ? 1 : 0,
    ];
    // überdeckt: Vortag (Level), die Tage, Folgetag (Entscheidungen offener Marker bis 01:00)
    const pre = versionOf(
      parts,
      d0 - 1,
      d1 + 1,
      (d) => s.days.get(d),
      (d) => s.days.get(d)?.holes,
    );
    const key = `cvddiv|${s.name}|${from}|${to}|${qPct}|${ext ? 1 : 0}`;
    req.ctx.src = 'bar_1m';
    return serveVersioned(deps, req, reply, key, pre, async (ctx) => {
      const cache = dayCache(deps);
      const dayVer = (d: number, get: (x: number) => DayVersion | undefined) =>
        versionOf(parts, d - 1, d + 1, get, (x) => s.days.get(x)?.holes);
      // Tage aus dem Zwischenspeicher (nur unveränderliche, Version aus dem Katalog)
      const results = new Map<number, DayResult>();
      for (let d = d0; d <= d1; d++) {
        const v = dayVer(d, (x) => s.days.get(x));
        if (!v.final) continue;
        const hit = cache.get(`${s.name}|${d}|${qPct}|${ext ? 1 : 0}|${v.dataVersion}`);
        if (hit) {
          cache.delete(`${s.name}|${d}|${qPct}|${ext ? 1 : 0}|${v.dataVersion}`);
          cache.set(`${s.name}|${d}|${qPct}|${ext ? 1 : 0}|${v.dataVersion}`, hit);
          results.set(d, hit);
        }
      }
      let snapVersion = pre;
      const missing: number[] = [];
      for (let d = d0; d <= d1; d++) if (!results.has(d)) missing.push(d);
      if (missing.length > 0) {
        const m0 = missing[0]!;
        const m1 = missing[missing.length - 1]!;
        const a = divCalcStart(m0, params);
        const bWant = (m1 + 1) * DAY_MS + params.expireMin * MINUTE_MS;
        const r = await guardedRead(
          deps,
          ctx,
          async (tx) => {
            const days = await readDays(tx, s.symId, d0 - 1, d1 + 1);
            const committed = await readCommittedTo(tx, s.symId);
            const b = Math.min(bWant, committed ?? bWant);
            const candles = b > a ? await readCandles(tx, s.symId, a, b) : [];
            const levels = await readLevels(tx, s, m0, m1);
            return { days, candles: candles.filter((c) => c.t + MINUTE_MS <= b), levels };
          },
          [{ table: 'bar_1m', from: a, to: bWant }],
        );
        snapVersion = versionOf(
          parts,
          d0 - 1,
          d1 + 1,
          (d) => r.days.get(d),
          (d) => s.days.get(d)?.holes,
        );
        if (snapVersion.dataVersion !== pre.dataVersion) void deps.catalog.refresh();
        const ts = r.candles.map((c) => c.t);
        const lowerBound = (t: number) => {
          let lo = 0;
          let hi = ts.length;
          while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (ts[mid]! < t) lo = mid + 1;
            else hi = mid;
          }
          return lo;
        };
        for (const d of missing) {
          const v = dayVer(d, (x) => r.days.get(x));
          const slice = r.candles.slice(
            lowerBound(divCalcStart(d, params)),
            lowerBound((d + 1) * DAY_MS + params.expireMin * MINUTE_MS),
          );
          const res = computeCvdDivDay(
            params,
            d,
            slice,
            r.levels.get(d) ?? null,
            v.final,
            r.days.get(d)?.immutable === true,
          );
          results.set(d, res);
          if (v.final) {
            cache.set(`${s.name}|${d}|${qPct}|${ext ? 1 : 0}|${v.dataVersion}`, res);
            while (cache.size > CVD_DIV_DAY_CACHE) cache.delete(cache.keys().next().value!);
          }
        }
      }
      const ordered = [...results.entries()].sort((x, y) => x[0] - y[0]).map((x) => x[1]);
      let computedTo: number | null = null;
      for (const x of ordered) if (x.computedTo !== null) computedTo = x.computedTo;
      const body: CvdDivBody = {
        kind: 'cvd-div',
        sym: s.name,
        from,
        to,
        rule: DIV_RULE_VERSION,
        constantsSha256: CONSTANTS_SHA,
        params: { q: qPct, ext, frozen },
        priceDecimals: s.priceDecimals,
        qtyDecimals: s.qtyDecimals,
        days: ordered.map((x) => x.day),
        markers: ordered.flatMap((x) => x.markers),
        gaps: ordered.flatMap((x) => x.gaps),
        computedTo,
        dataVersion: snapVersion.dataVersion,
        final: snapVersion.final,
      };
      return makeResponse(
        Buffer.from(JSON.stringify(body)),
        'application/json; charset=utf-8',
        snapVersion.dataVersion,
        snapVersion.final,
        true,
      );
    });
  });
}
