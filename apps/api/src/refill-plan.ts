// Abdeckung, Unveränderlichkeit und Grenzen der Refill-Antwort (GET /api/v1/refills, docs/REFILL-API.md).
// Rein, ohne I/O.
//
// Quelle: refill_status (je Symbol-UTC-Tag, Regelversion REFILL_RV) und refill_gap. Je Zeitpunkt t in [from, to):
//   pending       der UTC-Tag von t ist noch nicht abgeschlossen (Tagesende > jetzt): die Nachrechnung rechnet
//                 nur abgeschlossene Tage
//   not_computed  der Tag ist abgeschlossen, aber nicht (oder noch nicht) gespeichert (state none, keine Zeile –
//                 etwa vor dem Beginn der Buchaufzeichnung oder bevor der tägliche Lauf ihn gerechnet hat)
//   gap           in einer Lücke der Erkennung (refill_gap: book_invalid, trades_gap, tail_open, …)
//   ok            sonst (Tag ok oder tail_pending)
// final: alle berührten Tage im Zustand ok. Ein Tag ok wird nur durch eine ausdrückliche Wiederholung
// (refill-backfill --redo) ersetzt; die Version enthält dafür den Fingerabdruck (Zustand, Ende des Laufs,
// Zeilenzahl) jedes berührten Tages – eine ersetzte Fassung bekommt eine neue Version (der Browser
// revalidiert finale Antworten nach höchstens einer Woche, FINAL_CACHE).
import { RFL_CAND_DV, type RflCoverageReason, type RflCoverageSpan } from '@orderflow/core';
import { DAY_MS } from './params.ts';

/** Regelversion der gespeicherten Episoden, die die Ebene liest (KONZEPT-REFILL §2). */
export const REFILL_RV = 1;

export const ms = (c: string) => `(extract(epoch FROM ${c}) * 1000)::int8`;

/**
 * Gemeinsame SQL-Teile für Katalog und Antwort (gleicher Fingerabdruck → gleiche Version): refill_status als `s`,
 * die Ableitung der Tagestabelle (R3b) als `c`. Ein Tag zählt nur als gespeichert, wenn er in der aktuellen
 * Ableitungsversion aus GENAU diesem Lauf abgeleitet ist (src_finished = finished_at) und die Einheiten des Symbols
 * seitdem gleich sind; eine Wiederholung ohne neue Ableitung erscheint bis dahin als „nicht berechnet".
 */
export const REFILL_CAND_JOIN_SQL = `LEFT JOIN refill_cand_day c ON c.sym_id = s.sym_id AND c.day = s.day
                       AND c.rv = s.rv AND c.dv = ${RFL_CAND_DV}
                     LEFT JOIN symbol cs ON cs.sym_id = s.sym_id`;
/** abgeleitet aus genau diesem Lauf UND mit den aktuellen Einheiten des Symbols (X-Grenze, Größenklasse) */
export const REFILL_DERIVED_SQL = `(c.sym_id IS NOT NULL AND c.src_finished IS NOT DISTINCT FROM s.finished_at
              AND c.tick_ref = cs.tick_ref_units AND c.units = cs.price_unit * cs.qty_unit)`;
export const REFILL_DAY_FP_SQL = `s.state || '|' || coalesce(${ms('s.finished_at')}::text, '') || '|' ||
              coalesce(s.n_episodes::text, '') || '|' || coalesce(s.n_sampled::text, '') || '|' ||
              coalesce(${ms('s.written_to')}::text, '') || '|' || coalesce(c.n::text, '-') || '|' ||
              coalesce(${ms('c.derived_at')}::text, '')`;

export interface RefillDay {
  state: string;
  /** Mindestgröße F der gespeicherten Daten (USDT) oder null */
  fUsdt: number | null;
  /** gespeicherte Zeilen (Episoden + Stichprobe unter F) */
  rows: number;
  /** Fingerabdruck (Zustand, Ende des Laufs, Zähler, Ableitung) */
  fp: string;
  /** Tagestabelle der Kandidaten für diesen Lauf in der aktuellen Version abgeleitet (R3b) */
  derived: boolean;
}

/** Refill je Symbol (Migration 0022); null im Katalog = Tabellen fehlen oder nicht lesbar. */
export interface RefillInfo {
  /** UTC-Tag (Tage seit der Epoche) → Zustand */
  days: Map<number, RefillDay>;
  /** Lücken der Erkennung, aufsteigend */
  gaps: { from: number; to: number; reason: string }[];
}

export interface RefillPlan {
  spans: RflCoverageSpan[];
  final: boolean;
  fingerprint: string;
  /** größte F (USDT) der gespeicherten Tage im Bereich oder null */
  storedMinUsdt: number | null;
  /** UTC-Tage im Bereich mit gespeicherten Daten */
  storedDays: number[];
}

const stored = (d: RefillDay | undefined) =>
  (d?.state === 'ok' || d?.state === 'tail_pending') && d.derived;

export function refillPlan(
  from: number,
  to: number,
  info: RefillInfo | null,
  now: number,
): RefillPlan {
  const d0 = Math.floor(from / DAY_MS);
  const d1 = Math.floor((to - 1) / DAY_MS);
  const cuts = new Set<number>([from, to]);
  const add = (t: number) => {
    if (t > from && t < to) cuts.add(t);
  };
  for (let d = d0; d <= d1 + 1; d++) add(d * DAY_MS);
  const gaps = (info?.gaps ?? [])
    // eine Lücke [t, t] zählt als [t, t + 1)
    .map((g) => ({ from: g.from, to: Math.max(g.to, g.from + 1), reason: g.reason }))
    .filter((g) => g.to > from && g.from < to);
  for (const g of gaps) {
    add(g.from);
    add(g.to);
  }
  const pts = [...cuts].sort((a, b) => a - b);
  const reasonAt = (t: number): RflCoverageReason | null => {
    const day = Math.floor(t / DAY_MS);
    if ((day + 1) * DAY_MS > now) return 'pending';
    if (!stored(info?.days.get(day))) return 'not_computed';
    for (const g of gaps) if (t >= g.from && t < g.to) return 'gap';
    return null;
  };
  const spans: RflCoverageSpan[] = [];
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    const reason = reasonAt(a);
    const last = spans[spans.length - 1];
    if (last && last.reason === reason) last.to = b;
    else spans.push({ from: a, to: b, status: reason === null ? 'ok' : 'none', reason });
  }
  let final = true;
  let storedMinUsdt: number | null = null;
  const storedDays: number[] = [];
  const fps: unknown[] = [];
  for (let d = d0; d <= d1; d++) {
    const x = info?.days.get(d);
    // laufender Tag als eigenes Merkmal: nach Mitternacht wird „pending" zu „not_computed" bzw. „ok" – die
    // Version ändert sich damit auch ohne neue Statuszeile (kein 304 auf die alte Abdeckung)
    fps.push([x ? x.fp : null, (d + 1) * DAY_MS > now ? 1 : 0]);
    if (x?.state !== 'ok' || (d + 1) * DAY_MS > now) final = false;
    if (stored(x)) {
      storedDays.push(d);
      if (x!.fUsdt !== null) storedMinUsdt = Math.max(storedMinUsdt ?? 0, x!.fUsdt);
    }
  }
  const fingerprint = JSON.stringify([fps, gaps.map((g) => [g.from, g.to, g.reason])]);
  return { spans, final, fingerprint, storedMinUsdt, storedDays };
}

/**
 * Größtes k, sodass Σ min(Anzahl je (Bar, Seite), k) ≤ maxRows; null, wenn alles passt (wie Big Trades und
 * Liquidationen). Referenz für die Rechnung in SQL (routes/refills.ts) und die Tests.
 */
export function refillThinK(counts: readonly number[], maxRows: number): number | null {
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

/**
 * Vorschlag bei zu vielen gelesenen Zeilen: größtes an tfMs ausgerichtetes Ende, bis zu dem die stündlichen
 * Zeilen (aufsteigend, [Stundenbeginn ms, Zeilen]) in der Grenze bleiben; null, wenn keines > from passt.
 */
export function refillSuggestTo(
  hours: readonly (readonly [number, number])[],
  from: number,
  tfMs: number,
  limit: number,
): number | null {
  let cum = 0;
  let best: number | null = null;
  for (const [h, n] of hours) {
    cum += n;
    if (cum > limit) break;
    // Ende dieser Stunde, auf den Zeitrahmen abgerundet
    const end = Math.floor((h + 3_600_000) / tfMs) * tfMs;
    if (end > from) best = end;
  }
  return best;
}
