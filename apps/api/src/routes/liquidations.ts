// GET /api/v1/liquidations – Vertrag in docs/LIQUIDATIONS-API.md.
//
// Ablauf: Parameter prüfen (wie /bigtrades: tf, ausgerichtetes [from, to), höchstens LIQ_MAX_BARS Bars,
// höchstens LIQ_MAX_SPAN_DAYS) → Abdeckung und Version vorab aus dem Katalog (book_status, book_gap) →
// in einer Lesetransaktion: Abdeckung aus dem Snapshot, Summen je (Bar, Position) über ALLE Ereignisse
// (ein Scan, GROUP BY; Grenze LIQ_MAX_SOURCE_ROWS mit Vorschlag suggestTo), dann die Einzelereignisse ≥
// Schwelle, bei mehr als LIQ_MAX_ROWS je (Bar, Position) die k größten.
//
// Entscheidung „serverseitige Verdichtung": jede Antwort trägt beides – die Bar-Summen (für das
// Histogramm, exakt über alle gemeldeten Liquidationen) und die Einzelereignisse ab der Schwelle (für
// die Marker). Ein Endpunkt für alle Zeitrahmen; gemessen in docs/LIQUIDATIONS-API.md.
import { createHash } from 'node:crypto';
import {
  encodeLiq,
  liqPosOfOrderSide,
  TIMEFRAMES,
  type LiqBarColumns,
  type LiqEventColumns,
  type LiqMeta,
} from '@orderflow/core';
import type { FastifyInstance } from 'fastify';
import { guardedRead, requireSymbol, type Deps } from '../context.ts';
import { int, type ReadTx } from '../db.ts';
import { badRequest, unprocessable } from '../errors.ts';
import { makeResponse } from '../http.ts';
import { liqEdge, liqPlan, thinK } from '../liq-plan.ts';
import {
  checkRange,
  DAY_MS,
  MAX_BARS_PER_REQUEST,
  MAX_TIME_MS,
  Params,
  SYMBOL_RE,
} from '../params.ts';
import { tsLit } from '../queries.ts';
import { serveVersioned } from '../respond.ts';

export const LIQ_MAX_BARS = MAX_BARS_PER_REQUEST;
/** Längster Zeitraum je Anfrage (Tage). */
export const LIQ_MAX_SPAN_DAYS = 400;
/** Höchstzahl Einzelereignisse je Antwort (≥ 2 · 2 · LIQ_MAX_BARS: k ≥ 2 bleibt immer möglich). */
export const LIQ_MAX_ROWS = 20_000;
/**
 * Höchstzahl gelesener liq_event-Zeilen je Anfrage (Summen über alle). Gemessen (apps/api/bench/
 * liquidations.ts, Wegwerf-DB, Mac, Columnstore): ≈ 1 µs je gelesene Zeile (1 000 Stundenbars mit
 * 1,5 Mio. Zeilen 1,2–1,6 s). 1 Mio. ≈ 1 s; bei gemessenen ≈ 100–120 Liquidationen je Stunde und Symbol
 * (ruhiger Markt) sind das ≈ 1 Jahr, bei 1 500/h noch ≈ 4 Wochen. Darüber 422 mit suggestTo.
 */
export const LIQ_MAX_SOURCE_ROWS = 1_000_000;
/** Größte Schwelle (USDT). */
export const LIQ_MAX_MIN_USDT = 1_000_000_000;
/** Version des Antwortaufbaus (Teil der dataVersion). */
export const LIQ_BUILD_VERSION = 1;

if (LIQ_MAX_ROWS < 4 * LIQ_MAX_BARS) throw new Error('LIQ_MAX_ROWS zu klein');

const BIN = 'application/octet-stream';

/** Summen je (Bar, Orderseite) über alle Ereignisse in [from, to). */
export interface LiqAggRow {
  bar: number;
  side: number;
  count: number;
  sum: number;
  max: number;
  /** Ereignisse ≥ Schwelle */
  over: number;
}

/**
 * Notional in USDT als SQL-Ausdruck: avg_px · gefüllte Lots / 10^qtyDecimals in float8 (numeric-Arithmetik
 * kostete gemessen ≈ das Doppelte; die Abweichung liegt bei ≈ 1e-16 relativ, für Schwellen und Summen
 * in USDT ohne Bedeutung). Beide Abfragen nutzen denselben Ausdruck (Schwelle konsistent).
 */
const notionalSql = (qd: number) => {
  if (!Number.isSafeInteger(qd) || qd < 0 || qd > 8) throw new Error(`qtyDecimals ${qd}`);
  return `(avg_px::float8 * filled::float8 / ${10 ** qd}::float8)`;
};

export async function queryLiqAgg(
  tx: ReadTx,
  symId: number,
  from: number,
  to: number,
  tfSec: number,
  qd: number,
  minUsdt: number,
): Promise<LiqAggRow[]> {
  const tfMs = tfSec * 1000;
  const rows = await tx.rows(
    `SELECT b, side, count(*)::int8, sum(n)::float8, max(n)::float8,
            count(*) FILTER (WHERE n >= $2::float8)::int8
       FROM (SELECT (extract(epoch FROM ts) * 1000)::int8 / ${tfMs} AS b, side,
                    ${notionalSql(qd)} AS n
               FROM liq_event WHERE sym_id = $1 AND ts >= ${tsLit(from)} AND ts < ${tsLit(to)}) x
      GROUP BY b, side ORDER BY b, side`,
    [symId, minUsdt],
  );
  return rows.map((r) => ({
    bar: int(r[0]) * tfSec,
    side: int(r[1]),
    count: int(r[2]),
    sum: Number(r[3]),
    max: Number(r[4]),
    over: int(r[5]),
  }));
}

export async function queryLiqEvents(
  tx: ReadTx,
  symId: number,
  from: number,
  to: number,
  tfSec: number,
  qd: number,
  minUsdt: number,
  k: number | null,
) {
  const tfMs = tfSec * 1000;
  const n = notionalSql(qd);
  const where = `sym_id = $1 AND ts >= ${tsLit(from)} AND ts < ${tsLit(to)} AND ${n} >= $2::float8`;
  const inner =
    k === null
      ? `SELECT ts, side, px, avg_px, qty, filled, ${n} AS n FROM liq_event WHERE ${where}`
      : `SELECT * FROM (
           SELECT ts, side, px, avg_px, qty, filled, ${n} AS n,
                  row_number() OVER (PARTITION BY (extract(epoch FROM ts) * 1000)::int8 / ${tfMs}, side
                                     ORDER BY ${n} DESC, ts, px, qty, filled) AS rk
             FROM liq_event WHERE ${where}) r WHERE rk <= ${k}`;
  const rows = await tx.rows(
    `SELECT (extract(epoch FROM ts) * 1000)::int8, side, px, avg_px::float8, qty, filled, n
       FROM (${inner}) e ORDER BY ts, side, px, qty, filled`,
    [symId, String(minUsdt)],
  );
  return rows.map((r) => ({
    ts: int(r[0]),
    side: int(r[1]),
    px: int(r[2]),
    avgPx: Number(r[3]),
    qty: int(r[4]),
    filled: int(r[5]),
    notional: Number(r[6]),
  }));
}

/** Bar-Spalten aus den Summen je (Bar, Orderseite). Orderseite 1 = BUY = Short, 2 = SELL = Long. */
export function barColumns(agg: readonly LiqAggRow[]): LiqBarColumns {
  const by = new Map<
    number,
    { longN: number; shortN: number; longC: number; shortC: number; maxN: number; maxPos: number }
  >();
  for (const a of agg) {
    let b = by.get(a.bar);
    if (!b) by.set(a.bar, (b = { longN: 0, shortN: 0, longC: 0, shortC: 0, maxN: -1, maxPos: 1 }));
    const pos = liqPosOfOrderSide(a.side);
    if (pos === 1) {
      b.longN += a.sum;
      b.longC += a.count;
    } else {
      b.shortN += a.sum;
      b.shortC += a.count;
    }
    if (a.max > b.maxN) {
      b.maxN = a.max;
      b.maxPos = pos;
    }
  }
  const bars = [...by.keys()].sort((x, y) => x - y);
  return {
    bar: Int32Array.from(bars),
    longN: Float64Array.from(bars, (t) => by.get(t)!.longN),
    shortN: Float64Array.from(bars, (t) => by.get(t)!.shortN),
    longC: Int32Array.from(bars, (t) => by.get(t)!.longC),
    shortC: Int32Array.from(bars, (t) => by.get(t)!.shortC),
    maxN: Float64Array.from(bars, (t) => Math.max(0, by.get(t)!.maxN)),
    maxPos: Int32Array.from(bars, (t) => by.get(t)!.maxPos),
  };
}

function versionOf(parts: unknown[], final: boolean, edge: number, fp: string): string {
  return createHash('sha256')
    .update(JSON.stringify([parts, final ? 'final' : edge, fp]))
    .digest('base64url')
    .slice(0, 27);
}

export function registerLiquidationRoutes(app: FastifyInstance, deps: Deps): void {
  app.get('/api/v1/liquidations', async (req, reply) => {
    const p = new Params(req.query);
    const symName = p.str('sym', SYMBOL_RE);
    const tf = p.tf();
    const from = p.int('from', 0, MAX_TIME_MS);
    const to = p.int('to', 0, MAX_TIME_MS);
    const minUsdt = p.int('min', 0, LIQ_MAX_MIN_USDT, 0);
    p.done();
    const s = requireSymbol(deps, symName);
    const tfSec = TIMEFRAMES[tf];
    checkRange(from, to, tfSec * 1000, 'liquidations');
    if ((to - from) / (tfSec * 1000) > LIQ_MAX_BARS)
      throw badRequest(`höchstens ${LIQ_MAX_BARS} Bars je Anfrage`);
    if (to - from > LIQ_MAX_SPAN_DAYS * DAY_MS)
      throw badRequest(`höchstens ${LIQ_MAX_SPAN_DAYS} Tage je Anfrage`);
    const parts = ['liq', LIQ_BUILD_VERSION, s.name, tf, from, to, minUsdt, LIQ_MAX_ROWS];
    const now = Date.now();
    const edge0 = liqEdge(now, s.book);
    const plan0 = liqPlan(from, to, s.book, edge0);
    const pre = {
      dataVersion: versionOf(parts, plan0.final, edge0, plan0.fingerprint),
      final: plan0.final,
    };
    req.ctx.src = 'liq_event';
    const key = `liq|${s.name}|${tf}|${from}|${to}|${minUsdt}`;
    let edge = edge0;
    return serveVersioned(deps, req, reply, key, pre, async (ctx) => {
      const r = await guardedRead(
        deps,
        ctx,
        async (tx) => {
          const st = await tx.rows(
            `SELECT (extract(epoch FROM recording_since) * 1000)::int8,
                    (extract(epoch FROM last_written) * 1000)::int8,
                    (extract(epoch FROM (to_jsonb(b) ->> 'liq_written')::timestamptz) * 1000)::int8
               FROM book_status b WHERE sym_id = $1`,
            [s.symId],
          );
          const gaps = await tx.rows(
            `SELECT (extract(epoch FROM from_ts) * 1000)::int8, (extract(epoch FROM to_ts) * 1000)::int8
               FROM book_gap WHERE sym_id = $1 AND stream = 'liq' ORDER BY from_ts`,
            [s.symId],
          );
          const book =
            st.length === 0 && gaps.length === 0
              ? null
              : {
                  recordingSince: st[0]?.[0] == null ? null : int(st[0][0]),
                  lastWritten: st[0]?.[1] == null ? null : int(st[0][1]),
                  liqGaps: gaps.map((g) => ({
                    from: int(g[0]),
                    to: g[1] === null ? null : int(g[1]),
                  })),
                  liqWritten: st[0]?.[2] == null ? null : int(st[0][2]),
                };
          // Rand aus dem Snapshot: nie hinter dem festgeschriebenen Wasserstand
          edge = liqEdge(now, book);
          const plan = liqPlan(from, to, book, edge);
          // Naht zum Live-Strom: gelesen wird nur bis zum Rand „jetzt" (edge, Abschnitt pending);
          // Liquidationen ab edge liefert der Live-Strom (Client: T ≥ edge), ohne Doppelzählung
          const readTo = Math.min(to, edge);
          const agg =
            readTo > from
              ? await queryLiqAgg(tx, s.symId, from, readTo, tfSec, s.qtyDecimals, minUsdt)
              : [];
          const scanned = agg.reduce((a, x) => a + x.count, 0);
          if (scanned > LIQ_MAX_SOURCE_ROWS) {
            // Vorschlag: größtes ausgerichtetes to, bis zu dem die Summe in der Grenze bleibt
            let cum = 0;
            let suggestTo: number | null = null;
            for (const a of agg) {
              cum += a.count;
              if (cum > LIQ_MAX_SOURCE_ROWS) break;
              suggestTo = (a.bar + tfSec) * 1000;
            }
            if (suggestTo !== null && suggestTo <= from) suggestTo = null;
            throw unprocessable(
              `Bereich zu groß (${scanned} Liquidationen > ${LIQ_MAX_SOURCE_ROWS}); kürzer anfragen`,
              {
                reason: 'source_rows_exceeded',
                rows: scanned,
                limit: LIQ_MAX_SOURCE_ROWS,
                suggestTo,
              },
            );
          }
          const counts = agg.map((a) => a.over);
          const total = counts.reduce((a, c) => a + c, 0);
          const k = thinK(counts, LIQ_MAX_ROWS);
          if (k !== null && k < 1)
            throw new Error('Ausdünnung ohne Ergebnis (Grenzen inkonsistent)');
          const events =
            readTo > from
              ? await queryLiqEvents(tx, s.symId, from, readTo, tfSec, s.qtyDecimals, minUsdt, k)
              : [];
          return { plan, agg, events, total, k };
        },
        [{ table: 'liq_event', from, to }],
      );
      const { plan, agg, events, total, k } = r;
      const dataVersion = versionOf(parts, plan.final, edge, plan.fingerprint);
      const tfMs = tfSec * 1000;
      const ev: LiqEventColumns = {
        ts: Float64Array.from(events, (e) => e.ts),
        bar: Int32Array.from(events, (e) => (e.ts - (e.ts % tfMs)) / 1000),
        pos: Int32Array.from(events, (e) => liqPosOfOrderSide(e.side)),
        px: Int32Array.from(events, (e) => e.px),
        avgPx: Float64Array.from(events, (e) => e.avgPx),
        qty: Float64Array.from(events, (e) => e.qty),
        filled: Float64Array.from(events, (e) => e.filled),
        notional: Float64Array.from(events, (e) => e.notional),
      };
      const meta: LiqMeta = {
        kind: 'liquidations',
        sym: s.name,
        tf,
        tfSec,
        priceDecimals: s.priceDecimals,
        qtyDecimals: s.qtyDecimals,
        tickRefUnits: s.tickRefUnits,
        from,
        to,
        minUsdt,
        maxRows: LIQ_MAX_ROWS,
        total,
        omitted: total - events.length,
        k: total > events.length ? k : null,
        recordingSince: plan.recordingSince,
        coverage: plan.spans,
        dataVersion,
        final: plan.final,
      };
      const u8 = encodeLiq({ meta, events: ev, bars: barColumns(agg) });
      const body = Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength);
      return makeResponse(body, BIN, dataVersion, plan.final, true);
    });
  });
}
