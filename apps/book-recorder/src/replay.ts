// Nachrechnen aus den gespeicherten Rohdaten (book_snap + book_diff + book_gap): derselbe
// MinuteAggregator wie im Live-Prozess, mit denselben Ereignissen in derselben Reihenfolge.
// Liefert zusätzlich zwei Beweise:
//   - Schnappschuss-Probe: jeder gespeicherte periodic/check-Schnappschuss muss exakt dem aus dem
//     vorigen Schnappschuss + Diffs rekonstruierten gefensterten Buch entsprechen;
//   - Ketten-Probe: innerhalb einer gültigen Strecke schließt jede Binance-Nachricht an die vorige an
//     (pu == u_vorher, beim Verbindungswechsel pu < u_vorher < u); pu > u_vorher ohne vermerkte
//     Lücke wäre eine UNENTDECKTE Sequenzlücke.
// Ordnung: nach u; bei gleichem u Nachricht → Hilfsdatensatz → Schnappschuss → Invalidierung.
import {
  MinuteAggregator,
  type BookMsg,
  type BookSnapshot,
  type Level,
  type MinuteRow,
} from '@orderflow/core';
import type { SnapKind } from './symbolbook.ts';

export interface ReplaySnap {
  kind: SnapKind;
  snap: BookSnapshot;
}

export interface ReplayGap {
  stream: string;
  from: number;
  to: number | null;
  reason: string;
  /** u der letzten angewandten Nachricht vor der Lücke (aus detail), falls bekannt */
  lastU: number | null;
}

export interface ReplayReport {
  msgs: number;
  aux: number;
  snapshotsChecked: number;
  snapshotMismatches: { u: number; kind: string; T: number; diff: number; first: unknown[] }[];
  chainOk: number;
  chainOverlap: number;
  /** pu > u_vorher ohne Lücke dazwischen */
  undetectedGaps: { u: number; pu: number; prevU: number; T: number }[];
  /** Nachrichten außerhalb einer gültigen Strecke (nach Lücke ohne neuen Schnappschuss) */
  orphanMsgs: number;
  resets: number;
  invalidations: number;
  firstT: number | null;
  lastT: number | null;
  /**
   * Unabhängige Probe gegen die Börse: rekonstruiertes Fenster bei u = L gegen den gespeicherten
   * REST-Prüfstand ('rest'), im gemeinsamen Fenster und verglichenen Bereich; Stufen der Nachricht,
   * deren Spanne L enthält, ausgenommen.
   */
  restChecked: number;
  restLevelsCompared: number;
  restMismatches: { u: number; T: number; diff: number; first: unknown[] }[];
  restSkipped: number;
}

type Ev =
  | { o: 0; u: number; seq: number; m: BookMsg }
  | { o: 1; u: number; seq: number; s: ReplaySnap }
  | { o: 2; u: number; seq: number; g: ReplayGap };

function sameLevels(a: Level[], b: Level[]): { n: number; first: unknown[] } {
  const key = (l: Level) => `${l.side}|${l.px}`;
  const ma = new Map(a.map((l) => [key(l), l.q]));
  const mb = new Map(b.map((l) => [key(l), l.q]));
  const first: unknown[] = [];
  let n = 0;
  for (const [k, q] of ma)
    if (mb.get(k) !== q) {
      n++;
      if (first.length < 5) first.push({ k, ours: q, stored: mb.get(k) ?? 0 });
    }
  for (const [k, q] of mb)
    if (!ma.has(k)) {
      n++;
      if (first.length < 5) first.push({ k, ours: 0, stored: q });
    }
  return { n, first };
}

/**
 * Ereignisse ordnen und durch den Aggregator schicken. `blocks` in u-Reihenfolge (book_diff nach ts,
 * u_first). Gaps ohne lastU werden nach Zeit eingeordnet (nach der letzten Nachricht mit T ≤ from).
 */
export function replay(
  snaps: ReplaySnap[],
  blocks: BookMsg[][],
  gaps: ReplayGap[],
  rowPx: number,
  onMinute: (ts: number, rows: MinuteRow[]) => void,
): ReplayReport {
  const evs: Ev[] = [];
  let seq = 0;
  const msgs: BookMsg[] = [];
  for (const b of blocks) for (const m of b) msgs.push(m);
  for (const m of msgs) evs.push({ o: 0, u: m.u, seq: seq++, m });
  for (const s of snaps) evs.push({ o: 1, u: s.snap.u, seq: seq++, s });
  for (const g of gaps) {
    // diff-Lücke: Rohdaten fehlen → ungültig bis zum nächsten Wiederaufsetzen. Ausnahme
    // window_mismatch: die Daten sind vorhanden, ein Hilfsdatensatz korrigiert das Fenster (die
    // Minuten der Lücke werden nur nicht verglichen)
    if (g.stream !== 'book' && (g.stream !== 'diff' || g.reason === 'window_mismatch')) continue;
    let u = g.lastU;
    if (u === null) {
      // nach Zeit: letzte Nachricht mit T ≤ from (binäre Suche über T, monoton)
      let lo = 0;
      let hi = msgs.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (msgs[mid]!.T <= g.from) lo = mid + 1;
        else hi = mid;
      }
      u = lo > 0 ? msgs[lo - 1]!.u : -1;
    }
    evs.push({ o: 2, u, seq: seq++, g });
  }
  evs.sort((a, b) => a.u - b.u || a.o - b.o || a.seq - b.seq);
  const r: ReplayReport = {
    msgs: 0,
    aux: 0,
    snapshotsChecked: 0,
    snapshotMismatches: [],
    chainOk: 0,
    chainOverlap: 0,
    undetectedGaps: [],
    orphanMsgs: 0,
    resets: 0,
    invalidations: 0,
    firstT: null,
    lastT: null,
    restChecked: 0,
    restLevelsCompared: 0,
    restMismatches: [],
    restSkipped: 0,
  };
  const agg = new MinuteAggregator(rowPx, (rows, ts) => onMinute(ts, rows));
  let valid = false;
  let prevU = 0;
  let lastT = 0;
  let pendingRest: BookSnapshot | null = null;
  const evalRest = (s: BookSnapshot, next: BookMsg | null) => {
    // Stand bei L: exakt, wenn die letzte Nachricht u = L hatte; sonst ohne die Stufen der
    // nächsten Nachricht (ihre Spanne (prevU, u] enthält L)
    let excluded = new Set<string>();
    if (prevU < s.u) {
      if (!next) {
        r.restSkipped++;
        return;
      }
      excluded = new Set(next.diffs.map((l) => `${l.side}|${l.px}`));
    }
    const v = agg.view;
    const lo = Math.max(v.window.lo, s.window.lo);
    const hi = Math.min(v.window.hi, s.window.hi);
    const keep = (l: Level) =>
      l.px >= lo &&
      l.px <= hi &&
      (l.side === 1 ? l.px >= s.coverage.bidLo : l.px <= s.coverage.askHi) &&
      !excluded.has(`${l.side}|${l.px}`);
    const ours = v.levels().filter(keep);
    const theirs = s.levels.filter(keep);
    const d = sameLevels(ours, theirs);
    r.restChecked++;
    r.restLevelsCompared += Math.max(ours.length, theirs.length);
    if (d.n) r.restMismatches.push({ u: s.u, T: s.T, diff: d.n, first: d.first });
  };
  for (const e of evs) {
    if (pendingRest) {
      const s = pendingRest;
      pendingRest = null;
      if (valid) evalRest(s, e.o === 0 && !e.m.aux ? e.m : null);
      else r.restSkipped++;
    }
    if (e.o === 0) {
      const m = e.m;
      if (!valid) {
        r.orphanMsgs++;
        continue;
      }
      if (m.aux) r.aux++;
      else {
        r.msgs++;
        if (m.pu === prevU) r.chainOk++;
        else if (m.pu < prevU && m.u > prevU) r.chainOverlap++;
        else if (m.pu > prevU) r.undetectedGaps.push({ u: m.u, pu: m.pu, prevU, T: m.T });
        prevU = m.u;
      }
      agg.message(m);
      lastT = Math.max(lastT, m.T);
      r.firstT ??= m.T;
      r.lastT = m.T;
    } else if (e.o === 1) {
      const { kind, snap } = e.s;
      if (kind === 'rest') {
        // Prüfstand, kein Startpunkt; ausgewertet vor dem nächsten Ereignis
        if (valid) pendingRest = snap;
        else r.restSkipped++;
        continue;
      }
      if (kind === 'start' || kind === 'sync' || kind === 'resume' || !valid) {
        if (kind === 'start' || kind === 'sync') {
          if (valid) {
            // Lücke ohne gespeicherte Zeile (z. B. Absturz): vor dem Neuaufsetzen ungültig
            agg.invalidate(lastT);
            r.invalidations++;
          }
          if (kind === 'start') agg.processStart(snap.T);
        }
        agg.reset(snap);
        valid = true;
        prevU = snap.u;
        r.resets++;
        r.firstT ??= snap.T;
      } else {
        // Probe: rekonstruiertes Fenster = gespeicherter Schnappschuss
        r.snapshotsChecked++;
        const v = agg.view;
        const d = sameLevels(v.levels(), snap.levels);
        const winOk = v.window.lo === snap.window.lo && v.window.hi === snap.window.hi;
        if (d.n || !winOk)
          r.snapshotMismatches.push({
            u: snap.u,
            kind,
            T: snap.T,
            diff: d.n + (winOk ? 0 : 1),
            first: d.first,
          });
        agg.setCoverage(snap.coverage, snap.T);
      }
      lastT = Math.max(lastT, snap.T);
    } else {
      if (valid) {
        agg.invalidate(e.g.from);
        r.invalidations++;
        valid = false;
      }
    }
  }
  if (pendingRest) {
    if (valid) evalRest(pendingRest, null);
    else r.restSkipped++;
  }
  if (valid) agg.invalidate(lastT);
  agg.flush();
  return r;
}

/** Gefenstertes Buch zum Zeitpunkt t aus Schnappschuss + Nachrichten (T ≤ t, u > snap.u). */
export function reconstructAt(snap: BookSnapshot, msgs: BookMsg[], t: number): BookSnapshot {
  const agg = new MinuteAggregator(1, () => {});
  agg.reset(snap);
  let u = snap.u;
  let T = snap.T;
  for (const m of msgs) {
    if (m.u <= snap.u) continue; // auch Hilfsdatensätze mit u = snap.u (liegen vor dem Schnappschuss)
    if (m.T > t) break;
    agg.message(m);
    u = m.u;
    T = m.T;
  }
  return agg.view.snapshot(T, u, snap.coverage);
}
