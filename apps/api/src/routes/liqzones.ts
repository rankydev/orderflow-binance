// GET /api/v1/liqzones/input – Vertrag in docs/LIQZONES-API.md.
//
// Liefert NUR die Eingaben der geschätzten Liquidationszonen (Modell LZ1, KONZEPT §13.13): Minutenkerzen
// (Low/High, Taker-Kauf/-Verkauf) und Open Interest eines an UTC-Tagen ausgerichteten Zeitraums von
// höchstens LZ_MAX_SPAN_DAYS Tagen, im Binärformat OFZ1 (packages/core/src/liqzone/codec.ts). Die Zonen
// rechnet der Client (Web Worker, packages/core/src/liqzone/engine.ts); der Server rechnet nichts.
//
// Ablauf: Parameter prüfen → Version und `final` vorab aus dem Katalog (Tagesstände, OI-Manifest und
// OI-Punkte je Tag) → in einer Lesetransaktion (bar_1m-Chunks gesperrt): Tagesstände, Live-Bereiche,
// Lückenminuten, committedTo, Kerzen, OI-Punkte in [from, to] samt Nachbarn, OI-Tagesstände → Abdeckung
// je Minute (liqzone-plan.ts), Kerzen in bars_missing genullt, `final` und Version aus demselben Snapshot.
import { encodeLzInput, LZ_GRID_TICKS, LZ_MODEL, type LzInputMeta } from '@orderflow/core';
import type { FastifyInstance } from 'fastify';
import type { OiInfo, SymbolState } from '../catalog.ts';
import { guardedRead, requireSymbol, type Deps } from '../context.ts';
import { int, type ReadTx } from '../db.ts';
import { badRequest, unprocessable } from '../errors.ts';
import { makeResponse } from '../http.ts';
import {
  LZ_CODE,
  LZ_NX_SEC,
  lzCodes,
  lzSpans,
  lzVersion,
  OI_STEP_MS,
  oiSlotsFinal,
  type LzBarDay,
  type OiDayState,
} from '../liqzone-plan.ts';
import { DAY_MS, MAX_TIME_MS, MINUTE_MS, Params, SYMBOL_RE } from '../params.ts';
import {
  queryFirstMinutes,
  queryHoleMinutes,
  readCommittedTo,
  readOrderDays,
  tsLit,
} from '../queries.ts';
import { serveVersioned } from '../respond.ts';

/** Längster Zeitraum je Anfrage (Tage); der Client lädt Blöcke zu LZ_BLOCK_DAYS. */
export const LZ_MAX_SPAN_DAYS = 31;
export const LZ_BLOCK_DAYS = 7;
/** Version des Antwortaufbaus (Teil der dataVersion). */
export const LZ_BUILD_VERSION = 1;

const BIN = 'application/octet-stream';

/** Liquidationszonen-Angaben eines Symbols für /symbols. */
export function liqZonesInfo(s: SymbolState) {
  return {
    available: s.oi?.since != null,
    oiSince: s.oi?.since ?? null,
    gridUnits: LZ_GRID_TICKS * s.tickRefUnits,
  };
}

export function liqZonesLimits() {
  return {
    maxSpanDays: LZ_MAX_SPAN_DAYS,
    blockDays: LZ_BLOCK_DAYS,
    gridTicks: LZ_GRID_TICKS,
    model: LZ_MODEL,
  };
}

/** OI-Tagesstand aus dem Katalog. */
function catalogOiDay(oi: OiInfo, d: number): OiDayState | undefined {
  const c = oi.counts.get(d);
  const m = oi.days.get(d);
  if (!c && !m) return undefined;
  return {
    n: c?.n ?? 0,
    first: c?.first ?? false,
    nx: c?.nx ?? null,
    status: m?.status ?? null,
    fp: m?.fp ?? null,
  };
}

export function registerLiqZoneRoutes(app: FastifyInstance, deps: Deps): void {
  app.get('/api/v1/liqzones/input', async (req, reply) => {
    const p = new Params(req.query);
    const symName = p.str('sym', SYMBOL_RE);
    const from = p.int('from', 0, MAX_TIME_MS);
    const to = p.int('to', 0, MAX_TIME_MS);
    p.done();
    const s = requireSymbol(deps, symName);
    if (from % DAY_MS !== 0 || to % DAY_MS !== 0)
      throw badRequest('liqzones: from/to nicht an UTC-Tagen ausgerichtet');
    if (to <= from) throw badRequest('liqzones: to muss größer als from sein');
    if (to - from > LZ_MAX_SPAN_DAYS * DAY_MS)
      throw badRequest(`höchstens ${LZ_MAX_SPAN_DAYS} Tage je Anfrage`);
    const oi = s.oi;
    if (!oi || oi.since === null)
      throw unprocessable('für dieses Symbol gibt es keine Open-Interest-Daten', {
        reason: 'liqzones_unavailable',
      });
    const d0 = Math.floor(from / DAY_MS);
    const d1 = Math.floor((to - 1) / DAY_MS);
    const gridUnits = LZ_GRID_TICKS * s.tickRefUnits;
    const parts = ['lzin', LZ_BUILD_VERSION, s.name, from, to, gridUnits, oi.since, s.dataFromDay];
    const now = Date.now();
    // vorab aus dem Katalog (für 304 ohne Datenbankabfrage)
    let barsFinal = true;
    for (let d = d0; d <= d1; d++) if (s.days.get(d)?.immutable !== true) barsFinal = false;
    const final0 = barsFinal && oiSlotsFinal(from, to, (d) => catalogOiDay(oi, d), now);
    const pre = {
      dataVersion: lzVersion({
        parts,
        d0,
        d1,
        barDay: (d) => s.days.get(d),
        oiDay: (d) => catalogOiDay(oi, d),
        to,
        final: final0,
        oiLast: oi.last,
      }),
      final: final0,
    };
    req.ctx.src = 'bar_1m+oi_5m';
    const key = `lzin|${s.name}|${from}|${to}`;
    return serveVersioned(
      deps,
      req,
      reply,
      key,
      pre,
      async (ctx) => {
        const r = await guardedRead(deps, ctx, (tx) => readInputs(tx, s, from, to, d0, d1), [
          { table: 'bar_1m', from, to },
        ]);
        const n = (to - from) / MINUTE_MS;
        const missing = new Uint8Array(n);
        const codes = lzCodes(
          {
            from,
            to,
            dataFrom: s.dataFromDay * DAY_MS,
            committedTo: r.committedTo,
            day: (d) => r.barDays.get(d),
            holes: r.holes,
            oiTs: r.oiAll,
          },
          missing,
        );
        // fehlende Kerzen nullen (weder Abräumen noch Verteilung im Modell) – auch unter pending, damit
        // eine Lückenminute nie als Kerze beim Client ankommt
        const lo = new Int32Array(n);
        const hi = new Int32Array(n);
        const buyQ = new Float64Array(n);
        const sellQ = new Float64Array(n);
        for (const b of r.bars) {
          const i = (b.t - from) / MINUTE_MS;
          const c = codes[i]!;
          if (missing[i] === 1 || c === LZ_CODE.not_available) continue;
          if (b.buy + b.sell === 0) continue;
          lo[i] = b.lo;
          hi[i] = b.hi;
          buyQ[i] = b.buy;
          sellQ[i] = b.sell;
        }
        const spans = lzSpans(from, codes);
        const pending = codes.includes(LZ_CODE.pending);
        let bf = true;
        for (let d = d0; d <= d1; d++) if (r.versions.get(d)?.immutable !== true) bf = false;
        const final = bf && !pending && oiSlotsFinal(from, to, (d) => r.oiDays.get(d), now);
        const dataVersion = lzVersion({
          parts,
          d0,
          d1,
          barDay: (d) => r.versions.get(d),
          oiDay: (d) => r.oiDays.get(d),
          to,
          final,
          oiLast: r.oiLast,
        });
        if (dataVersion !== pre.dataVersion) {
          // OI-Punkte je Tag im Katalog veraltet (z. B. nachgefüllte ältere REST-Punkte): ab dem frühesten
          // abweichenden Tag neu zählen lassen, sonst bliebe die Vorab-Version dauerhaft falsch (nie 304)
          for (let d = d0 - 1; d <= d1 + 1; d++) {
            const c = oi.counts.get(d);
            const x = r.oiDays.get(d);
            if (
              (c?.n ?? 0) !== (x?.n ?? 0) ||
              (c?.first ?? false) !== (x?.first ?? false) ||
              (c?.nx ?? null) !== (x?.nx ?? null)
            ) {
              deps.catalog.markOiDirty(s.name, d);
              break;
            }
          }
          void deps.catalog.refresh();
        }
        const inRange = r.oiPoints.filter((x) => x.t >= from && x.t <= to);
        const meta: LzInputMeta = {
          kind: 'liqzone-input',
          sym: s.name,
          from,
          to,
          priceDecimals: s.priceDecimals,
          qtyDecimals: s.qtyDecimals,
          tickRefUnits: s.tickRefUnits,
          gridUnits,
          oiSince: oi.since,
          coverage: spans,
          dataVersion,
          final,
          modelHint: 'LZ1',
        };
        const u8 = encodeLzInput({
          meta,
          minutes: { lo, hi, buyQ, sellQ },
          oi: {
            oiTs: Float64Array.from(inRange, (x) => x.t),
            oi: Float64Array.from(inRange, (x) => x.v),
          },
        });
        const body = Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength);
        return makeResponse(body, BIN, dataVersion, final, true);
      },
      // Vorab-Version aus dem Katalog: nicht final höchstens alle nonFinalVerifyMs einmal gegen die
      // Datenbank prüfen (ein veralteter Katalogstand gäbe sonst dauerhaft 304, Nachreview N1) – nur die
      // Metadaten der Version (data_day, OI-Tagesstände), nicht der Block
      {
        verify: async (ctx) => {
          const m = await guardedRead(deps, ctx, (tx) => readVersionMeta(tx, s, d0, d1));
          let bf = true;
          for (let d = d0; d <= d1; d++) if (m.versions.get(d)?.immutable !== true) bf = false;
          // final hinge noch an `pending` (Abdeckung je Minute): dann rechnen statt prüfen
          if (bf && oiSlotsFinal(from, to, (d) => m.oiDays.get(d), Date.now())) return null;
          return lzVersion({
            parts,
            d0,
            d1,
            barDay: (d) => m.versions.get(d),
            oiDay: (d) => m.oiDays.get(d),
            to,
            final: false,
            oiLast: m.oiLast,
          });
        },
      },
    );
  });
}

/**
 * Was die dataVersion bestimmt (ohne Kerzen und OI-Punkte): Tagesstände d0 − 1 … d1, jüngster OI-Punkt,
 * OI-Tagesstände d0 − 1 … d1 + 1. Auch für die Prüfung einer nicht finalen Vorab-Version (N1).
 */
async function readVersionMeta(tx: ReadTx, s: SymbolState, d0: number, d1: number) {
  // Tagesstände ab dem Vortag (Anschluss der ersten aggId eines Live-Tages, wie /bigtrades)
  const days = await readOrderDays(tx, s.symId, d0 - 1, d1);
  // Tagesstände d0 − 1 … d1 (d0 − 1 für die Version: Anschluss des ersten Tages, Nachreview N2)
  const versions = new Map<number, { version: number; immutable: boolean; holes: number }>();
  for (let d = d0 - 1; d <= d1; d++) {
    const x = days.get(d);
    if (x) versions.set(d, { version: x.version, immutable: x.immutable, holes: x.holes });
  }
  const last = await tx.rows(
    `SELECT (extract(epoch FROM max(ts)) * 1000)::int8 FROM oi_5m WHERE sym_id = $1`,
    [s.symId],
  );
  const oiLast = last[0]?.[0] == null ? null : int(last[0][0]);
  // OI-Tagesstände d0 − 1 … d1 + 1 (Version und final; gleiche Größen wie im Katalog)
  const oiDays = new Map<number, OiDayState>();
  for (const r of await tx.rows(
    `SELECT (extract(epoch FROM ts)::int8 / 86400)::int, count(*)::int,
            bool_or(extract(epoch FROM ts)::int8 % 86400 = 0),
            min(extract(epoch FROM ts)::int8 % 86400)
              FILTER (WHERE extract(epoch FROM ts)::int8 % 86400 BETWEEN 1 AND ${LZ_NX_SEC})
       FROM oi_5m WHERE sym_id = $1 AND ts >= ${tsLit((d0 - 1) * DAY_MS)}
        AND ts < ${tsLit((d1 + 2) * DAY_MS)} GROUP BY 1`,
    [s.symId],
  ))
    oiDays.set(int(r[0]), {
      n: int(r[1]),
      first: r[2] === true,
      nx: r[3] === null ? null : int(r[3]),
      status: null,
      fp: null,
    });
  for (const r of await tx.rows(
    `SELECT (day - DATE '1970-01-01')::int, status,
            status || '|' || coalesce(sha256, '') || '|' || (extract(epoch FROM imported_at) * 1000)::int8
       FROM oi_day WHERE sym_id = $1 AND day >= DATE '1970-01-01' + ${d0 - 1}
        AND day <= DATE '1970-01-01' + ${d1 + 1}`,
    [s.symId],
  )) {
    const d = int(r[0]);
    const o = oiDays.get(d) ?? { n: 0, first: false, nx: null, status: null, fp: null };
    o.status = String(r[1]);
    o.fp = String(r[2]);
    oiDays.set(d, o);
  }
  return { days, versions, oiLast, oiDays };
}

/** Alle Eingaben aus einem Snapshot. */
async function readInputs(
  tx: ReadTx,
  s: SymbolState,
  from: number,
  to: number,
  d0: number,
  d1: number,
) {
  const { days, versions, oiLast, oiDays } = await readVersionMeta(tx, s, d0, d1);
  const barDays = new Map<number, LzBarDay>();
  const needFirst: number[] = [];
  const holeDays: number[] = [];
  for (let d = d0; d <= d1; d++) {
    const x = days.get(d);
    if (!x) continue;
    if (x.holes > 0) holeDays.push(d);
    const info: LzBarDay = { hasData: x.hasData, immutable: x.immutable, live: null };
    if (x.hasData && x.source !== 'vision') {
      const prev = days.get(d - 1);
      const contiguous =
        prev?.lastAggId != null && x.firstAggId != null && x.firstAggId === prev.lastAggId + 1;
      const recordedTo = x.liveUntil ?? d * DAY_MS;
      info.live = { recordedFrom: contiguous ? d * DAY_MS : recordedTo, recordedTo };
      if (!contiguous) needFirst.push(d);
    }
    barDays.set(d, info);
  }
  // ohne Anschluss: aufgezeichnet erst ab dem Ende der ersten gespeicherten Minute (angeschnitten)
  for (const [d, t] of await queryFirstMinutes(tx, s.symId, needFirst)) {
    const l = barDays.get(d)!.live!;
    l.recordedFrom = Math.min(l.recordedTo, t + MINUTE_MS);
  }
  const holes = (await queryHoleMinutes(tx, s.symId, holeDays))
    .filter((h) => h.reason !== 'mismatch')
    .map((h) => h.ts);
  const committedTo = await readCommittedTo(tx, s.symId);
  const bars = (
    await tx.rows(
      `SELECT (extract(epoch FROM ts) * 1000)::int8, low_px, high_px, buy_q, sell_q FROM bar_1m
        WHERE sym_id = $1 AND ts >= ${tsLit(from)} AND ts < ${tsLit(to)} ORDER BY ts`,
      [s.symId],
    )
  ).map((r) => ({ t: int(r[0]), lo: int(r[1]), hi: int(r[2]), buy: int(r[3]), sell: int(r[4]) }));
  // OI: Punkte in [from, to], dazu je ein Nachbar (Fenster über die Ränder, gleiche Regel wie im Kern)
  const oiRows = await tx.rows(
    `(SELECT (extract(epoch FROM ts) * 1000)::int8, oi FROM oi_5m
       WHERE sym_id = $1 AND ts < ${tsLit(from)} ORDER BY ts DESC LIMIT 1)
     UNION ALL
     (SELECT (extract(epoch FROM ts) * 1000)::int8, oi FROM oi_5m
       WHERE sym_id = $1 AND ts >= ${tsLit(from)} AND ts <= ${tsLit(to)})
     UNION ALL
     (SELECT (extract(epoch FROM ts) * 1000)::int8, oi FROM oi_5m
       WHERE sym_id = $1 AND ts > ${tsLit(to)} ORDER BY ts LIMIT 1)`,
    [s.symId],
  );
  const oiPoints = oiRows.map((r) => ({ t: int(r[0]), v: int(r[1]) })).sort((a, b) => a.t - b.t);
  for (const x of oiPoints)
    if (x.t % OI_STEP_MS !== 0 || !(x.v > 0)) throw new Error(`OI-Punkt ungültig bei ${x.t}`);
  return {
    versions,
    barDays,
    holes,
    committedTo,
    bars,
    oiPoints,
    oiAll: oiPoints.map((x) => x.t),
    oiLast,
    oiDays,
  };
}
