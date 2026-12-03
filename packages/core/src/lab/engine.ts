// Auswertung eines Szenarios (KONZEPT-DAILY-BIAS §2.4–2.7): Zustände, Einstieg, Ausgänge, R, Kosten – für
// jedes Setup derselbe Ablauf. Die Sitzung wird Minute für Minute durchlaufen; die Sicht liefert nur
// geschlossene Kerzen bis zu ihrem Stand. Reicht der Stand nicht, ist das Ergebnis `pending` (für den
// Verfälschungstest an zufälligen Minuten).
//
// Short-Fall (Long ist die Spiegelung, umgesetzt über den Short-Rahmen x → −x, Hoch ↔ Tief, Deltas negiert):
//   early       eine Kerze der Minuten 0–4 hat Hoch ≥ nahe Bandkante (Zone vor Gültigkeit berührt)
//   untouched   keine Kerze der Minuten 5–1437 mit Hoch ≥ nahe Bandkante
//   no_entry    berührt, aber der Auslöser greift bis 1437 bzw. im Fenster nicht (`not_filled` bei touch,
//               `no_trigger` bei Kerzen-Auslösern, `no_threshold` ohne |Delta|-Schwelle), oder die Zone bricht vorher
//               (`broken`: Hoch ≥ Bruchstelle = zone_edge mit dem Puffer des Setups bzw. 0,25 × ATR, §2.4)
//   gap         eine Minute fehlt (keine Kerze), während das Szenario noch offen ist → „unbekannt" statt 0
//               (§6.1); kein Ereignis. Zeitlich korrekt: das Fehlen ist zu dieser Minute bekannt
//   entered     Einstieg → Ereignis. Einstieg: touch als Limit bei L* in der Füllminute; Kerzen-Auslöser am Markt zur
//               Eröffnung der Minute nach dem Kerzenschluss (liegt sie schon auf/über der Bruchstelle: broken).
//               Invalidierung N steht mit dem Einstieg fest (invalidation.ts). Ausgang (der zeitlich erste):
//     invalidated  Hoch ≥ N; Füllung N + 1 Tick (Slippage in den Kosten)
//     target       Tief ≤ Ziel − 1 Tick; Füllung zum Ziel (Limit)
//     acceptance   (Zusatz) n aufeinanderfolgende geschlossene Kerzen (15/30 min, Raster ab S_d, Beginn nach der
//                  Einstiegsminute) schließen jenseits der fernen Bandkante; Ausstieg am Markt zur Eröffnung der
//                  nächsten Minute (fällt sie auf 23:58, gilt der Zeit-Ausstieg zum selben Preis)
//     time         Eröffnung der Minute 1438 (fehlt sie: Schluss der Minute 1437)
// Mehrdeutige Minute (§2.5): Limit-Einstieg und Invalidierung bzw. Invalidierung und Ziel in derselben Minute →
// Invalidierung zählt (`ambiguous`). Liegt das Ziel schon in der Minute eines Limit-Einstiegs, wird es dort nicht
// gezählt (Reihenfolge unbekannt) und ebenfalls ausgewiesen. Ein Markteinstieg zur Eröffnung liegt vor allem anderen
// in seiner Minute: diese Minute wird wie jede spätere geprüft (Invalidierung vor Ziel).
// Größter Lauf für/gegen die Position (MFE/MAE, in R) über die geprüften Minuten nach dem Einstieg bis zum Ausgang.
// Funding zählt für jede Abrechnung in (Einstiegsminute, Ausgangsminute]; das Ergebnis ist endgültig
// (`finalAt`), wenn die Ausgangskerze geschlossen ist und 5 min vergangen sind (Funding-Verfügbarkeit).
import { MINUTE_MS } from '../constants.ts';
import { costParts, DEFAULT_COSTS, totalCostR, type CostModel, type CostParts } from './costs.ts';
import { breakLevel, INVALIDATIONS, type InvalidationResult } from './invalidation.ts';
import { TIME_EXIT_MIN, VALID_FROM_MIN, sessionStart } from './session.ts';
import type { Setup } from './setup.ts';
import { TARGETS } from './target.ts';
import {
  deltaThreshold,
  TRIGGERS,
  type FramedCandles,
  type TriggerEntry,
} from './trigger/index.ts';
import type { PointInTimeView } from './view.ts';
import {
  scenarioLevel,
  zoneEdges,
  type LevelKind,
  type Plan,
  type TradeSide,
  type Zone,
  type ZoneLevel,
} from './zones.ts';

export type ScenarioState = 'early' | 'untouched' | 'no_entry' | 'entered' | 'gap' | 'pending';
export type ExitKind = 'target' | 'invalidated' | 'acceptance' | 'time';
export type NoEntryReason = 'not_filled' | 'no_trigger' | 'no_threshold' | 'broken';
export type Ambiguity = 'entry_inval' | 'inval_target' | 'target_in_entry_minute';

export interface ScenarioResult {
  state: ScenarioState;
  side: TradeSide;
  /** L* (Originalrichtung) */
  level: number;
  /** Art von L* (immer eine Art des Setups) */
  levelKind: LevelKind;
  /** Invalidierung N (Originalrichtung); vor dem Einstieg die Bruchstelle der Zone (bei zone_edge = N) */
  inval: number;
  touchMin: number | null;
  /** state gap: Minute der fehlenden Kerze */
  gapMin?: number;
  noEntry?: NoEntryReason;
  entryMin?: number;
  entry?: number;
  entryExec?: 'limit' | 'market';
  /** Rückfall-/Mindestabstandsregel der Invalidierung (next_level, trigger_extreme) */
  invalFallback?: InvalidationResult['fallback'];
  /** 1 R = |Einstieg − N| */
  r?: number;
  /** Ziel (Originalrichtung); null bei Ziel `none` */
  target?: number | null;
  /** Ziel next_level fiel auf 1 R zurück */
  targetFallback?: boolean;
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
  const diff = (a: Float64Array, b: Float64Array) => a.map((x, i) => x - b[i]!);
  if (side === 'short')
    return {
      k: {
        o: c.o,
        h: c.h,
        l: c.l,
        c: c.c,
        delta: diff(c.buy, c.sell),
        aggH: c.aggH,
        dFromHigh: c.dFromHigh,
        aggDelta: diff(c.aggBuy, c.aggSell),
      },
      avail,
    };
  const neg = (a: Float64Array) => a.map((x) => -x);
  return {
    k: {
      o: neg(c.o),
      h: neg(c.l),
      l: neg(c.h),
      c: neg(c.c),
      delta: diff(c.sell, c.buy),
      aggH: neg(c.aggL),
      dFromHigh: neg(c.dFromLow),
      aggDelta: diff(c.aggSell, c.aggBuy),
    },
    avail,
  };
}

const sideSign = (side: TradeSide) => (side === 'short' ? 1 : -1);

/** Zusatzangaben je Szenario (aus dem Lauf, sonst hier berechnet). */
export interface ScenarioAux {
  /** alle Level des Plans, zu dem die Zone gehört (echt bzw. Placebo); Standard: plan.levels */
  levels?: readonly ZoneLevel[];
  /** |Delta|-Schwelle der Kerzen-Auslöser zur Sitzung (deltaThreshold); Standard: hier berechnet */
  absDeltaMin?: number | null;
}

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
  aux: ScenarioAux = {},
): ScenarioResult {
  const sg = sideSign(side);
  const f = (x: number) => sg * x; // Original ↔ Short-Rahmen (selbstinvers)
  const { tick } = view.units(plan.sym);
  const { k, avail } = framed;
  const edges = zoneEdges(zone, side);
  const near = f(edges.near);
  const far = f(edges.far);
  const lStarLevel = scenarioLevel(zone, side, setup.zone.kinds);
  const lStar = f(lStarLevel.price);
  const breakPx = breakLevel(far, plan.atr, setup.invalidation);
  const base: ScenarioResult = {
    state: 'pending',
    side,
    level: f(lStar),
    levelKind: lStarLevel.kind,
    inval: f(breakPx),
    touchMin: null,
  };
  const missing = (m: number) => Number.isNaN(k.h[m]!);
  const gap = (m: number, touchMin: number | null): ScenarioResult => ({
    ...base,
    state: 'gap',
    touchMin,
    gapMin: m,
  });
  const noEntry = (touchMin: number, why: NoEntryReason): ScenarioResult => ({
    ...base,
    state: 'no_entry',
    touchMin,
    noEntry: why,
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
  const tr = setup.trigger;
  let absDeltaMin: number | null = null;
  if (!trig.fillsInMinute && tr.kind !== 'touch') {
    absDeltaMin =
      aux.absDeltaMin !== undefined
        ? aux.absDeltaMin
        : deltaThreshold(view, plan.sym, plan.day, tr.quantile);
    if (absDeltaMin === null) return noEntry(touchMin, 'no_threshold');
  }
  const ctx = {
    k,
    lStar,
    near,
    tick,
    touchMin,
    windowMin: tr.kind === 'touch' ? 0 : tr.windowMin,
    absDeltaMin,
  };
  let sig: TriggerEntry | null = null;
  for (let m = touchMin; m < TIME_EXIT_MIN; m++) {
    if (m >= avail) return { ...base, touchMin };
    if (missing(m)) return gap(m, touchMin);
    // Kerzen-Auslöser entscheiden mit dem Schluss der Minute: ein Bruch in der Kerze liegt davor
    if (!trig.fillsInMinute && k.h[m]! >= breakPx) return noEntry(touchMin, 'broken');
    const x = trig(ctx, m);
    if (x === 'expired') return noEntry(touchMin, 'no_trigger');
    if (x) {
      sig = x;
      break;
    }
    if (trig.fillsInMinute && k.h[m]! >= breakPx) return noEntry(touchMin, 'broken');
  }
  if (!sig) return noEntry(touchMin, trig.fillsInMinute ? 'not_filled' : 'no_trigger');
  const e = sig.m;
  if (e >= TIME_EXIT_MIN) return noEntry(touchMin, 'no_trigger');
  if (e >= avail) return { ...base, touchMin };
  if (missing(e)) return gap(e, touchMin);
  const entryPx = sig.exec === 'limit' ? sig.px : k.o[e]!;
  if (sig.exec === 'market' && entryPx >= breakPx) return noEntry(touchMin, 'broken');
  const levels = (aux.levels ?? plan.levels).map((L) => f(L.price));
  const inv = INVALIDATIONS[setup.invalidation.kind](
    {
      far,
      atr: plan.atr,
      entry: entryPx,
      levels,
      candleHigh: sig.exec === 'market' ? sig.candleHigh : null,
    },
    setup.invalidation,
  );
  const N = inv.price;
  const R = N - entryPx;
  if (!(R > 0)) throw new Error(`1 R nicht positiv (Einstieg ${entryPx}, N ${N})`);
  const tg = TARGETS[setup.target.kind](entryPx, R, setup.target, levels);
  const T = tg.price;
  const acc = setup.extraExit;
  let exit: ExitKind | null = null;
  let exitMin = -1;
  let exitPx = NaN;
  let ambiguous: Ambiguity | null = null;
  let mfe = 0;
  let mae = 0;
  let from = e;
  if (sig.exec === 'limit') {
    from = e + 1;
    if (k.h[e]! >= N) {
      exit = 'invalidated';
      exitMin = e;
      exitPx = N + tick;
      ambiguous = 'entry_inval';
      mae = 1;
    } else if (k.l[e]! <= T - tick) ambiguous = 'target_in_entry_minute';
  }
  let run = 0;
  if (!exit) {
    for (let m = from; m < TIME_EXIT_MIN; m++) {
      if (m >= avail) return { ...base, touchMin };
      if (missing(m)) return gap(m, touchMin);
      const inv = k.h[m]! >= N;
      const tgt = k.l[m]! <= T - tick;
      mae = Math.max(mae, (k.h[m]! - entryPx) / R);
      mfe = Math.max(mfe, (entryPx - k.l[m]!) / R);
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
      // Zusatz acceptance: Kerze [m+1−L, m] schließt mit Minute m; nur Kerzen, die nach der Einstiegsminute beginnen
      if (acc && (m + 1) % acc.candleMin === 0 && m + 1 - acc.candleMin > e) {
        run = k.c[m]! > far ? run + 1 : 0;
        if (run >= acc.n && m + 1 < TIME_EXIT_MIN) {
          if (m + 1 >= avail) return { ...base, touchMin };
          if (missing(m + 1)) return gap(m + 1, touchMin);
          exit = 'acceptance';
          exitMin = m + 1;
          exitPx = k.o[m + 1]!;
          break;
        }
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
  const rGross = (entryPx - exitPx) / R;
  const cost = costParts(costs, {
    side,
    r: R,
    entryPx: f(entryPx),
    entryExec: sig.exec,
    exitPx: f(exitPx),
    exitExec: exit === 'target' ? 'limit' : 'market',
    exitIsInval: exit === 'invalidated',
    fundingRates: rates,
  });
  return {
    ...base,
    state: 'entered',
    touchMin,
    inval: f(N),
    invalFallback: inv.fallback,
    entryMin: e,
    entry: f(entryPx),
    entryExec: sig.exec,
    r: R,
    target: Number.isFinite(T) ? f(T) : null,
    targetFallback: tg.fallback,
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
