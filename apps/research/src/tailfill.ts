// Wirkung der fehlenden Tail-Fills (Regime A, KONZEPT §3.1) auf das Tagesprofil (Setup-Labor LAB-1,
// KONZEPT-DAILY-BIAS §5.2): an Tagen mit trades-Dump (jeder einzelne Fill) wird das Volumen je
// Preiszeile aus dem Dump gegen das aus den aggTrades (Forschungsdatei) gestellt, dazu POC, VAL, VAH.
// Nur lesend.
import { parseDecimalRange, rowPx, type SymbolSpec } from '@orderflow/core';
import { verifyFile } from '@orderflow/importer';
import { readSingleEntry, streamSingleEntry, textBlocks } from '@orderflow/importer';
import { vpLevels, type ResearchDay } from './day.ts';

export const TRADES_HEADER = 'id,price,qty,quote_qty,time,is_buyer_maker';

export interface Profile {
  px: number[];
  buy: number[];
  sell: number[];
}

/** Tagesprofil aus einem trades-Dump (Zeilen wie fp_1d_b100: untere Kante, Breite `width`). */
export async function tradesProfile(
  path: string,
  spec: SymbolSpec,
  day: number,
  width: number,
): Promise<{ profile: Profile; trades: number; ids: IdGaps }> {
  await verifyFile(path);
  const entry = await readSingleEntry(path);
  const t0 = day * 86_400_000;
  const by = new Map<number, [number, number]>();
  let trades = 0;
  const ids: IdGaps = { gaps: 0, missing: 0, maxGap: 0, nonAscending: 0 };
  let prevId = -1;
  let first = true;
  for await (const { text, lineEnd } of textBlocks(streamSingleEntry(path, entry))) {
    let p = 0;
    while (p < lineEnd) {
      let e = text.indexOf('\n', p);
      const next = e + 1;
      if (e > p && text.charCodeAt(e - 1) === 13) e--;
      if (first) {
        first = false;
        if (text.slice(p, e) === TRADES_HEADER) {
          p = next;
          continue;
        }
      }
      if (e === p) throw new Error(`${path}: leere Zeile`);
      const c1 = text.indexOf(',', p);
      const c2 = text.indexOf(',', c1 + 1);
      const c3 = text.indexOf(',', c2 + 1);
      const c4 = text.indexOf(',', c3 + 1);
      const c5 = text.indexOf(',', c4 + 1);
      if (c5 < 0 || c5 > e) throw new Error(`${path}: Spaltenzahl`);
      const id = Number(text.slice(p, c1));
      if (!Number.isSafeInteger(id)) throw new Error(`${path}: id ${text.slice(p, c1)}`);
      if (prevId >= 0) {
        if (id <= prevId) ids.nonAscending++;
        else if (id > prevId + 1) {
          ids.gaps++;
          ids.missing += id - prevId - 1;
          ids.maxGap = Math.max(ids.maxGap, id - prevId - 1);
        }
      }
      prevId = Math.max(prevId, id);
      const px = parseDecimalRange(text, c1 + 1, c2, spec.priceDecimals, 'price');
      const qty = parseDecimalRange(text, c2 + 1, c3, spec.qtyDecimals, 'qty');
      const t = Number(text.slice(c4 + 1, c5));
      if (!(t >= t0 && t < t0 + 86_400_000))
        throw new Error(`${path}: Zeit ${t} außerhalb des Tages`);
      const m = text.slice(c5 + 1, e);
      if (m !== 'true' && m !== 'false') throw new Error(`${path}: is_buyer_maker ${m}`);
      const r = rowPx(px, width);
      const cur = by.get(r) ?? [0, 0];
      if (m === 'true') cur[1] += qty;
      else cur[0] += qty;
      by.set(r, cur);
      trades++;
      p = next;
    }
  }
  const rows = [...by.keys()].sort((a, b) => a - b);
  return {
    profile: {
      px: rows,
      buy: rows.map((r) => by.get(r)![0]),
      sell: rows.map((r) => by.get(r)![1]),
    },
    trades,
    ids,
  };
}

/** Lücken in den Trade-IDs eines Dumps (ein vollständiger Dump hat fortlaufende IDs). */
export interface IdGaps {
  gaps: number;
  missing: number;
  maxGap: number;
  nonAscending: number;
}

export interface TailfillResult {
  symbol: string;
  day: string;
  regime: 'A' | 'B';
  trades: number;
  /** Σ Volumen (Lots) aus aggTrades bzw. Dump; Anteil, der den aggTrades fehlt */
  aggVol: number;
  tradesVol: number;
  missingPct: number;
  /** Zeilen mit abweichendem Volumen; größte Abweichung einer Zeile in % ihres Dump-Volumens */
  rowsDiffer: number;
  maxRowPct: number;
  /** Level (untere Zeilenkante, price_unit) und Abweichung in Zeilen (agg − Dump) */
  agg: { poc: number | null; val: number | null; vah: number | null };
  dump: { poc: number | null; val: number | null; vah: number | null };
  shiftRows: { poc: number | null; val: number | null; vah: number | null };
  /** Vollständigkeit der Referenz: ID-Lücken des Dumps und Kline-Tagesvolumen als zweite Referenz */
  ids: IdGaps;
  klineVol: number;
  /** (Kline − Dump) / Kline in % */
  dumpVsKlinePct: number;
  /**
   * 'dump=kline': Dump-Volumen = Kline-Volumen, der Dump taugt als Referenz;
   * 'dump-incomplete': Dump hat weniger Volumen als die Kline und ID-Lücken – Vergleich nicht belastbar;
   * 'dump≠kline': sonst (Abweichung ohne ID-Lücken, z. B. Kline-Defekt)
   */
  reference: 'dump=kline' | 'dump-incomplete' | 'dump≠kline';
  /** Tail-Verlust laut Forschungsdatei (Kline − agg), zum Vergleich mit missingPct */
  tailLossPct: number | null;
}

/** Vergleich Forschungsdatei (aggTrades) ↔ trades-Dump eines Tages. */
export function compareProfiles(
  d: ResearchDay,
  dump: Profile,
  trades: number,
  ids: IdGaps,
): TailfillResult {
  const w = d.units.vpRowPx;
  const a = vpLevels(d.vp, w);
  const b = vpLevels(dump, w);
  const am = new Map(d.vp.px.map((p, i) => [p, d.vp.buy[i]! + d.vp.sell[i]!]));
  const bm = new Map(dump.px.map((p, i) => [p, dump.buy[i]! + dump.sell[i]!]));
  let rowsDiffer = 0;
  let maxRowPct = 0;
  for (const p of new Set([...am.keys(), ...bm.keys()])) {
    const x = am.get(p) ?? 0;
    const y = bm.get(p) ?? 0;
    if (x !== y) {
      rowsDiffer++;
      maxRowPct = Math.max(maxRowPct, y > 0 ? (Math.abs(y - x) / y) * 100 : 100);
    }
  }
  let klineVol = 0;
  for (const v of d.kline?.v ?? []) klineVol += v ?? 0;
  const sh = (x: number | null, y: number | null) =>
    x === null || y === null ? null : (x - y) / w;
  return {
    symbol: d.symbol,
    day: d.day,
    regime: d.regime,
    trades,
    aggVol: a.total,
    tradesVol: b.total,
    missingPct: b.total > 0 ? ((b.total - a.total) / b.total) * 100 : 0,
    rowsDiffer,
    maxRowPct,
    agg: { poc: a.poc, val: a.val, vah: a.vah },
    dump: { poc: b.poc, val: b.val, vah: b.vah },
    shiftRows: { poc: sh(a.poc, b.poc), val: sh(a.val, b.val), vah: sh(a.vah, b.vah) },
    ids,
    klineVol,
    dumpVsKlinePct: klineVol > 0 ? ((klineVol - b.total) / klineVol) * 100 : 0,
    reference:
      b.total === klineVol
        ? 'dump=kline'
        : b.total < klineVol && ids.missing > 0
          ? 'dump-incomplete'
          : 'dump≠kline',
    tailLossPct: d.quality?.tailLossPct ?? null,
  };
}
