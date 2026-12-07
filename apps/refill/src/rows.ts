// Zeilen der Refill-Tabellen als COPY-Text (Tab-getrennt, NULL = \N). Spaltenreihenfolge = Migration 0022.
import { pgTimestamptzMs } from '@orderflow/core';
import type { BookFields, EpisodeRow, GapRow, HourRow, ProbeRow } from '@orderflow/core/refill';

const BOOK_COLS = [
  'v0',
  'v0_1s',
  'v0_5s',
  'v0_30s',
  'vmax',
  'q_inc',
  'q_dec',
  'n_msg',
  'v1_0',
  'v1_03',
  'v1_1',
  'v1_3',
  'v1_10',
  'band_v0',
  'band_v1',
  'row_v0',
  'row_v1',
  'u0',
  'u1',
  'age_ms',
  'best_bid',
  'best_ask',
  'depth_bid0',
  'depth_ask0',
  'depth_bid1',
  'depth_ask1',
  'v_first',
  'cov_lo0',
  'cov_hi0',
  'cov_lo1',
  'cov_hi1',
  'x2',
  'x5',
  'x10',
  'x30',
  'xc2',
  'xc5',
  'xc10',
  'xc30',
];

export const EPISODE_COLS = [
  'sym_id',
  't0',
  'side',
  'px',
  'rv',
  'src',
  't_last',
  'n_trades',
  'a_first',
  'a_last',
  'g',
  'g_band',
  'g_row',
  ...BOOK_COLS,
  'pred_dt_ms',
  'pred_dpx',
  'g_small_between',
  'prev_stored_dt_ms',
  'flags',
  'cls',
];

export const PROBE_COLS = [
  'sym_id',
  'ts',
  'rv',
  'side',
  'px',
  'slot',
  'src',
  'g',
  'n_trades',
  ...BOOK_COLS,
  'flags',
];

const n = (v: number | null | undefined): string =>
  v === null || v === undefined ? '\\N' : String(v);

function bookVals(f: BookFields, xmax: (number | null)[], xc: (number | null)[]): string[] {
  return [
    n(f.v0),
    ...f.v0b.map(n),
    n(f.vmax),
    n(f.inc),
    n(f.dec),
    n(f.nMsg),
    ...f.v1.map(n),
    n(f.bandV0),
    n(f.bandV1),
    n(f.rowV0),
    n(f.rowV1),
    n(f.u0),
    n(f.u1),
    n(f.ageMs),
    n(f.bestBid),
    n(f.bestAsk),
    n(f.depthBid0),
    n(f.depthAsk0),
    n(f.depthBid1),
    n(f.depthAsk1),
    n(f.vFirst),
    n(f.covLo0),
    n(f.covHi0),
    n(f.covLo1),
    n(f.covHi1),
    ...xmax.map(n),
    ...xc.map(n),
  ];
}

export function episodeText(r: EpisodeRow, src = 1): string {
  const v = [
    n(r.symId),
    pgTimestamptzMs(r.t0),
    n(r.side),
    n(r.px),
    n(r.rv),
    n(src),
    pgTimestamptzMs(r.tLast),
    n(r.nTrades),
    n(r.aFirst),
    n(r.aLast),
    n(r.g),
    n(r.gBand),
    n(r.gRow),
    ...bookVals(r, r.xmax, r.xcounter),
    n(r.predDtMs),
    n(r.predDpx),
    n(r.gSmallBetween),
    n(r.prevStoredDtMs),
    n(r.flags),
    n(r.cls),
  ];
  if (v.length !== EPISODE_COLS.length)
    throw new Error(`episodeText: ${v.length} ≠ ${EPISODE_COLS.length}`);
  return v.join('\t') + '\n';
}

export function probeText(r: ProbeRow, src = 1): string {
  const v = [
    n(r.symId),
    pgTimestamptzMs(r.ts),
    n(r.rv),
    n(r.side),
    n(r.px),
    n(r.slot),
    n(src),
    n(r.g),
    n(r.nTrades),
    ...bookVals(r, r.xmax, r.xcounter),
    n(r.flags),
  ];
  if (v.length !== PROBE_COLS.length)
    throw new Error(`probeText: ${v.length} ≠ ${PROBE_COLS.length}`);
  return v.join('\t') + '\n';
}

export const HOUR_COLS = [
  'sym_id',
  'day',
  'hour',
  'side',
  'rv',
  'n_all',
  'g_all',
  'n_stored',
  'g_stored',
  'n_stored_invalid',
  'n_sampled',
  'n_trades',
  'q_trades',
];

export function hourText(symId: number, day: string, rv: number, h: HourRow): string {
  return (
    [
      symId,
      day,
      h.hour,
      h.side,
      rv,
      h.nAll,
      h.gAll,
      h.nStored,
      h.gStored,
      h.nStoredInvalid,
      h.nSampled,
      h.nTrades,
      h.qTrades,
    ].join('\t') + '\n'
  );
}

export const GAP_COLS = ['sym_id', 'from_ts', 'to_ts', 'reason', 'rv', 'src'];

export function gapText(symId: number, rv: number, g: GapRow, src = 1): string {
  return (
    [symId, pgTimestamptzMs(g.from), pgTimestamptzMs(g.to), g.reason, rv, src].join('\t') + '\n'
  );
}
