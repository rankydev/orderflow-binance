// Auswertung eines Szenarios (KONZEPT-DAILY-BIAS §2.4–2.7): Zustände, Einstieg, Ausgänge, R, Kosten – für
// jedes Setup derselbe Ablauf. Die Sitzung wird Minute für Minute durchlaufen; die Sicht liefert nur
// geschlossene Kerzen bis zu ihrem Stand. Reicht der Stand nicht, ist das Ergebnis `pending` (für den
// Verfälschungstest an zufälligen Minuten).
//
// Short-Fall (Long ist die Spiegelung, umgesetzt über den Short-Rahmen x → −x, Hoch ↔ Tief):
//   early       eine Kerze der Minuten 0–4 hat Hoch ≥ nahe Bandkante (Zone vor Gültigkeit berührt)
//   untouched   keine Kerze der Minuten 5–1437 mit Hoch ≥ nahe Bandkante
//   no_entry    berührt, aber der Auslöser greift bis 1437 nicht, oder die Zone bricht vorher (Hoch ≥ N)
//   gap         eine Minute fehlt (keine Kerze), während das Szenario noch offen ist → „unbekannt" statt 0
//               (§6.1); kein Ereignis. Zeitlich korrekt: das Fehlen ist zu dieser Minute bekannt
//   entered     Einstieg → Ereignis; Ausgang (der zeitlich erste):
//     invalidated  Hoch ≥ N; Füllung N + 1 Tick (Slippage in den Kosten); auch in der Einstiegsminute
//     target       Tief ≤ Ziel − 1 Tick; Füllung zum Ziel (Limit); nicht in der Einstiegsminute
//     time         Eröffnung der Minute 1438 (fehlt sie: Schluss der Minute 1437)
// Mehrdeutige Minute (§2.5): Einstieg und Invalidierung bzw. Invalidierung und Ziel in derselben Minute →
// Invalidierung zählt (`ambiguous`). Liegt das Ziel schon in der Einstiegsminute, wird es dort nicht
// gezählt (Reihenfolge unbekannt) und ebenfalls als `ambiguous` ausgewiesen.
// Größter Lauf für/gegen die Position (MFE/MAE, in R) über die Minuten nach dem Einstieg bis zum Ausgang.
// Funding zählt für jede Abrechnung in (Einstiegsminute, Ausgangsminute]; das Ergebnis ist endgültig
// (`finalAt`), wenn die Ausgangskerze geschlossen ist und 5 min vergangen sind (Funding-Verfügbarkeit).
import { MINUTE_MS } from '../constants.ts';
import { costParts, DEFAULT_COSTS, totalCostR, type CostModel, type CostParts } from './costs.ts';
import { INVALIDATIONS } from './invalidation.ts';
import { TIME_EXIT_MIN, VALID_FROM_MIN, sessionStart } from './session.ts';
import type { Setup } from './setup.ts';
import { TARGETS } from './target.ts';
import { TRIGGERS, type FramedCandles } from './trigger/index.ts';
import type { PointInTimeView } from './view.ts';
import {
  scenarioLevel,
  zoneEdges,
  type LevelKind,
  type Plan,
  type TradeSide,
  type Zone,
} from './zones.ts';

export type ScenarioState = 'early' | 'untouched' | 'no_entry' | 'entered' | 'gap' | 'pending';
export type ExitKind = 'target' | 'invalidated' | 'time';
export type Ambiguity = 'entry_inval' | 'inval_target' | 'target_in_entry_minute';

export interface ScenarioResult {
  state: ScenarioState;
  side: TradeSide;
  /** L* (Originalrichtung) */
  level: number;
  /** Art von L* (immer eine Art des Setups) */
  levelKind: LevelKind;
  /** Invalidierung N (Originalrichtung) */
  inval: number;
  touchMin: number | null;
  /** state gap: Minute der fehlenden Kerze */
  gapMin?: number;
  noEntry?: 'not_filled' | 'broken';
  entryMin?: number;
  entry?: number;
  entryExec?: 'limit' | 'market';
  /** 1 R = |Einstieg − N| */
  r?: number;
  target?: number;
  exit?: ExitKind;
  exitMin?: number;
  exitPx?: number;
  ambiguous?: Ambiguity | null;
  rGross?: number;
  cost?: CostParts;
  rNet?: number;
  mfeR?: number;
  maeR?: number;
  fundingN?: number;
  /** Zeitpunkt (ms), ab dem das Ergebnis mit allen Eingaben feststeht */
  finalAt?: number;
}

/** Kerzen der Sitzung im Short-Rahmen; `avail` = Zahl der geschlossenen Minuten zum Stand der Sicht. */
export function framedSession(
  view: PointInTimeView,
  sym: string,
  day: number,
  side: TradeSide,
): { k: FramedCandles; avail: number } {
  const s = sessionStart(day);
  const end = Math.min(view.asOf, s + (TIME_EXIT_MIN + 1) * MINUTE_MS);
  const avail = Math.max(0, Math.floor((end - s) / MINUTE_MS));
  const c = view.candles1m(sym, s, s + avail * MINUTE_MS);
  if (side === 'short') return { k: { o: c.o, h: c.h, l: c.l, c: c.c }, avail };
  const neg = (a: Float64Array) => a.map((x) => -x);
  return { k: { o: neg(c.o), h: neg(c.l), l: neg(c.h), c: neg(c.c) }, avail };
}

const sideSign = (side: TradeSide) => (side === 'short' ? 1 : -1);

/**
 * Wertet ein Szenario aus. `framed` (aus framedSession mit derselben Sicht und Seite) darf zwischen
 * Zonen geteilt werden.
 */
export function evaluateScenario(
  view: PointInTimeView,
  plan: Plan,
  zone: Zone,
  side: TradeSide,
  setup: Setup,
  framed: { k: FramedCandles; avail: number },
  costs: CostModel = DEFAULT_COSTS,
): ScenarioResult {
  const sg = sideSign(side);
  const f = (x: number) => sg * x; // Original ↔ Short-Rahmen (selbstinvers)
  const { tick } = view.units(plan.sym);
  const { k, avail } = framed;
  const edges = zoneEdges(zone, side);
  const near = f(edges.near);
  const lStarLevel = scenarioLevel(zone, side, setup.zone.kinds);
  const lStar = f(lStarLevel.price);
  const N = INVALIDATIONS[setup.invalidation.kind]!(
    { far: f(edges.far), atr: plan.atr },
    { bufferAtr: setup.invalidation.bufferAtr },
  );
  const base: ScenarioResult = {
    state: 'pending',
    side,
    level: f(lStar),
    levelKind: lStarLevel.kind,
    inval: f(N),
    touchMin: null,
  };
  const missing = (m: number) => Number.isNaN(k.h[m]!);
  const gap = (m: number, touchMin: number | null): ScenarioResult => ({
    ...base,
    state: 'gap',
    touchMin,
    gapMin: m,
  });
  // early: Berührung vor Gültigkeitsbeginn
  for (let m = 0; m < VALID_FROM_MIN; m++) {
    if (m >= avail) return base;
    if (missing(m)) return gap(m, null);
    if (k.h[m]! >= near) return { ...base, state: 'early', touchMin: m };
  }
  let touchMin = -1;
  for (let m = VALID_FROM_MIN; m < TIME_EXIT_MIN; m++) {
    if (m >= avail) return base;
    if (missing(m)) return gap(m, null);
    if (k.h[m]! >= near) {
      touchMin = m;
      break;
    }
  }
  if (touchMin < 0) return { ...base, state: 'untouched' };
  const trig = TRIGGERS[setup.trigger.kind]!;
  let entry: { m: number; px: number; exec: 'limit' | 'market' } | null = null;
  for (let m = touchMin; m < TIME_EXIT_MIN; m++) {
    if (m >= avail) return { ...base, touchMin };
    if (missing(m)) return gap(m, touchMin);
    entry = trig({ k, lStar, tick }, m);
    if (entry) break;
    if (k.h[m]! >= N) return { ...base, state: 'no_entry', touchMin, noEntry: 'broken' };
  }
  if (!entry) return { ...base, state: 'no_entry', touchMin, noEntry: 'not_filled' };
  const e = entry.m;
  const R = N - entry.px;
  if (!(R > 0)) throw new Error(`1 R nicht positiv (Einstieg ${entry.px}, N ${N})`);
  const T = TARGETS[setup.target.kind]!(entry.px, R, { r: setup.target.r });
  let exit: ExitKind | null = null;
  let exitMin = -1;
  let exitPx = NaN;
  let ambiguous: Ambiguity | null = null;
  let mfe = 0;
  let mae = 0;
  if (k.h[e]! >= N) {
    exit = 'invalidated';
    exitMin = e;
    exitPx = N + tick;
    ambiguous = 'entry_inval';
    mae = 1;
  } else {
    if (k.l[e]! <= T - tick) ambiguous = 'target_in_entry_minute';
    for (let m = e + 1; m < TIME_EXIT_MIN; m++) {
      if (m >= avail) return { ...base, touchMin };
      if (missing(m)) return gap(m, touchMin);
      const inv = k.h[m]! >= N;
      const tgt = k.l[m]! <= T - tick;
      mae = Math.max(mae, (k.h[m]! - entry.px) / R);
      mfe = Math.max(mfe, (entry.px - k.l[m]!) / R);
      if (inv) {
        exit = 'invalidated';
        exitMin = m;
        exitPx = N + tick;
        if (tgt) ambiguous = 'inval_target';
        break;
      }
      if (tgt) {
        exit = 'target';
        exitMin = m;
        exitPx = T;
        break;
      }
    }
    if (!exit) {
      if (avail <= TIME_EXIT_MIN) return { ...base, touchMin };
      exit = 'time';
      exitMin = TIME_EXIT_MIN;
      exitPx = Number.isNaN(k.o[TIME_EXIT_MIN]!) ? k.c[TIME_EXIT_MIN - 1]! : k.o[TIME_EXIT_MIN]!;
    }
  }
  // Funding der Abrechnungen in (Einstiegsminute, Ausgangsminute]; endgültig 5 min nach Schluss der Ausgangskerze
  const s = sessionStart(plan.day);
  const finalAt = s + (exitMin + 1) * MINUTE_MS + 5 * MINUTE_MS;
  if (finalAt > view.asOf) return { ...base, touchMin };
  const rates = view
    .at(finalAt)
    .funding(plan.sym, s + (e + 1) * MINUTE_MS, s + (exitMin + 1) * MINUTE_MS)
    .map((p) => p.rate);
  const rGross = (entry.px - exitPx) / R;
  const cost = costParts(costs, {
    side,
    r: R,
    entryPx: f(entry.px),
    entryExec: entry.exec,
    exitPx: f(exitPx),
    exitExec: exit === 'target' ? 'limit' : 'market',
    exitIsInval: exit === 'invalidated',
    fundingRates: rates,
  });
  return {
    ...base,
    state: 'entered',
    touchMin,
    entryMin: e,
    entry: f(entry.px),
    entryExec: entry.exec,
    r: R,
    target: f(T),
    exit,
    exitMin,
    exitPx: f(exitPx),
    ambiguous,
    rGross,
    cost,
    rNet: rGross - totalCostR(cost),
    mfeR: mfe,
    maeR: mae,
    fundingN: rates.length,
    finalAt,
  };
}
