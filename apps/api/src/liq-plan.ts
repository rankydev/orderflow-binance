// Abdeckung und Unveränderlichkeit der Liquidations-Antwort (docs/LIQUIDATIONS-API.md). Rein, ohne I/O.
//
// Je Zeitpunkt t in [from, to):
//   pending       t ≥ edge (jetzt, auf LIQ_EDGE_STEP_MS abgerundet): noch nicht aufgezeichnet
//   not_recorded  vor dem Beginn der Aufzeichnung (book_status.recording_since) bzw. nie aufgezeichnet
//   gap           in einer Lücke des Liquidations-Stroms (book_gap, stream liq; offen = bis jetzt)
//   ok            sonst
// final: alles ok, to + LIQ_FINAL_MARGIN_MS ≤ last_written und keine offene Lücke beginnt vor to. Eine
// spätere Lücke beginnt nie vor last_written (Absturz: ab last_written; Stopp/Trennung: ab jetzt), also
// ändert sich ein finaler Bereich nicht mehr.
import type { LiqCoverageReason, LiqCoverageSpan } from '@orderflow/core';
import type { BookInfo } from './catalog.ts';

/** Rand „jetzt" auf diese Schrittweite abgerundet (Version und Cache bleiben so lange gleich). */
export const LIQ_EDGE_STEP_MS = 10_000;
/** Abstand zu last_written, ab dem ein Bereich final ist (Schreibtakt 1 s, Warteschlange). */
export const LIQ_FINAL_MARGIN_MS = 120_000;

export interface LiqPlan {
  spans: LiqCoverageSpan[];
  final: boolean;
  /** Fingerabdruck der für [from, to) relevanten Lücken und des Beginns (Teil der Version). */
  fingerprint: string;
  /** Beginn der Aufzeichnung (ms) oder null. */
  recordingSince: number | null;
}

/** So viel vor „jetzt" ist alles geschrieben (Schreibtakt 1 s plus Reserve). */
export const LIQ_WRITE_DELAY_MS = 3_000;

export function liqEdge(now: number): number {
  const t = now - LIQ_WRITE_DELAY_MS;
  return t - (t % LIQ_EDGE_STEP_MS);
}

export function liqPlan(from: number, to: number, book: BookInfo | null, edge: number): LiqPlan {
  const since = book?.recordingSince ?? null;
  const gaps = (book?.liqGaps ?? [])
    // eine einzeln verworfene Liquidation steht als Lücke [t, t] (to = from): als [t, t + 1) zählen
    .map((g) => ({
      from: g.from,
      to: g.to === null ? Number.MAX_SAFE_INTEGER : Math.max(g.to, g.from + 1),
      open: g.to === null,
    }))
    .filter((g) => g.to > from && g.from < to && g.to > g.from);
  // Grenzen sammeln, dann je Teilstück klassifizieren
  const cuts = new Set<number>([from, to]);
  const add = (t: number) => {
    if (t > from && t < to) cuts.add(t);
  };
  if (since !== null) add(since);
  add(edge);
  for (const g of gaps) {
    add(g.from);
    add(g.to);
  }
  const pts = [...cuts].sort((a, b) => a - b);
  const reasonAt = (t: number): LiqCoverageReason | null => {
    if (t >= edge) return 'pending';
    if (since === null || t < since) return 'not_recorded';
    for (const g of gaps) if (t >= g.from && t < g.to) return 'gap';
    return null;
  };
  const spans: LiqCoverageSpan[] = [];
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    const reason = reasonAt(a);
    const last = spans[spans.length - 1];
    if (last && last.reason === reason) last.to = b;
    else spans.push({ from: a, to: b, status: reason === null ? 'ok' : 'none', reason });
  }
  const lw = book?.lastWritten ?? null;
  const openBefore = (book?.liqGaps ?? []).some((g) => g.to === null && g.from < to);
  const final =
    spans.every((s) => s.status === 'ok') &&
    lw !== null &&
    to + LIQ_FINAL_MARGIN_MS <= lw &&
    !openBefore;
  const fingerprint = JSON.stringify([since, gaps.map((g) => [g.from, g.open ? null : g.to])]);
  return { spans, final, fingerprint, recordingSince: since };
}

/**
 * Größtes k, sodass Σ min(Anzahl je (Bar, Position), k) ≤ maxRows (Ausdünnung wie bei Big Trades);
 * null, wenn alles passt.
 */
export function thinK(counts: readonly number[], maxRows: number): number | null {
  const total = counts.reduce((a, c) => a + c, 0);
  if (total <= maxRows) return null;
  let lo = 0;
  let hi = Math.max(0, ...counts);
  while (lo < hi) {
    const m = (lo + hi + 1) >> 1;
    let s = 0;
    for (const c of counts) s += Math.min(c, m);
    if (s <= maxRows) lo = m;
    else hi = m - 1;
  }
  return lo;
}
