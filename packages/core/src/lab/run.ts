// Auswertung eines Setups über die Zeiträume (KONZEPT-DAILY-BIAS §3.1): je Sitzung und Symbol Plan,
// passende Zonen, Szenarien, Placebo-Zonen; dann Tagesreihe, Bootstrap, Aufteilungen und Messungen.
// Rein und deterministisch: gleiche Daten + gleiches Setup + gleicher Startwert → gleiches Ergebnis.
//
// Ausgewertet wird immer der ganze Entwicklungszeitraum (kein Teilzeitraum wählbar); der gesperrte
// Zeitraum nur mit `unlocked` und getrennt ausgewiesen. Sitzungen ohne Daten zählen als `no_data`.
// Fehlende Minuten der laufenden Sitzung machen offene Szenarien zu `gap` (engine.ts); die Qualität der
// laufenden Sitzung selbst (erst an ihrem Ende bekannt) wählt nichts aus.
import { DAY_MS } from '../constants.ts';
import { formatDay } from '../time.ts';
import { contextAllows, contextValues, type ContextValue } from './context/index.ts';
import { DEFAULT_COSTS, SLIP_STRESS, totalCostR, type CostModel } from './costs.ts';
import { evaluateScenario, framedSession, type ScenarioResult } from './engine.ts';
import { assertEvaluable, evaluationDays, periodOf } from './periods.ts';
import { placeboDonors, placeboLevels } from './placebo.ts';
import { LAB_SEED } from './rng.ts';
import type { Setup } from './setup.ts';
import { deltaThreshold } from './trigger/index.ts';
import {
  blockLength,
  bootstrap,
  median,
  quantileOf,
  type BootResult,
  type DayRow,
} from './stats.ts';
import { memoryView, type LabData, type PointInTimeView } from './view.ts';
import {
  buildZones,
  computePlan,
  overlaps,
  sideOf,
  type ZoneLevel,
  type LevelKind,
  type NoPlan,
  type Plan,
  type TradeSide,
  type Zone,
} from './zones.ts';

export interface LabEvent extends ScenarioResult {
  id: string;
  day: string;
  sym: string;
  period: 'development' | 'locked';
  zoneLo: number;
  zoneHi: number;
  levels: ZoneLevel[];
  confluence: number;
  pRef: number;
  atr: number;
  /** Kontextwerte des Tages je Filter des Setups (Seite und Kennzahl), §2.7 */
  context: ContextValue[];
}

export interface Funnel {
  /** Zonen mit passender Art/Konfluenz und erlaubter Annäherungsseite */
  matching: number;
  /** davon P_ref im Band (Zone für die Sitzung nicht definiert) */
  undefinedInBand: number;
  /** Kontextfilter nicht erfüllt (§2.7 `filtered`) */
  filtered: number;
  early: number;
  untouched: number;
  touched: number;
  noEntry: number;
  noEntryBroken: number;
  /** Kerzen-Auslöser: Fenster ohne Auslösung bzw. ohne |Delta|-Schwelle */
  noEntryNoTrigger: number;
  noEntryNoThreshold: number;
  entered: number;
  /** Szenario offen, als eine Minute fehlte (unbekannt, kein Ereignis) */
  gap: number;
}

const emptyFunnel = (): Funnel => ({
  matching: 0,
  undefinedInBand: 0,
  filtered: 0,
  early: 0,
  untouched: 0,
  touched: 0,
  noEntry: 0,
  noEntryBroken: 0,
  noEntryNoTrigger: 0,
  noEntryNoThreshold: 0,
  entered: 0,
  gap: 0,
});

export interface PeriodResult {
  period: 'development' | 'locked';
  from: string;
  to: string;
  days: number;
  /** Sitzungen je Symbol: ausgewertet, ohne Daten, ohne Plan (Grund), Tage mit Szenario `gap` */
  sessions: Record<
    string,
    { evaluated: number; noData: number; gapDays: string[]; noPlan: Record<NoPlan, number> }
  >;
  funnel: Funnel;
  placeboFunnel: Funnel;
  events: number;
  eventDays: number;
  meanGross: number | null;
  meanNet: number | null;
  meanNetStress: [number | null, number | null];
  medianNet: number | null;
  sumNet: number;
  exits: Record<'target' | 'invalidated' | 'acceptance' | 'time', number>;
  hitRate: number | null;
  meanCostR: number | null;
  /** Trefferquote, die bei Ziel r allein die Kosten deckt: (1 + Kosten)/(1 + k); null bei anderen Zielen */
  breakEvenHitRate: number | null;
  ambiguous: Record<'entry_inval' | 'inval_target' | 'target_in_entry_minute', number>;
  placebo: {
    events: number;
    meanNet: number | null;
    daysWithD: number;
    /** Tage mit echtem Ereignis, aber ohne D_t (kein Coin mit echtem und Placebo-Ereignis) – ausgelassen */
    daysSkipped: number;
    /** Symbol-Tage mit echtem Ereignis, aber ohne Placebo-Ereignis desselben Coins (gehen nicht in D_t ein) */
    symDaysSkipped: number;
    /** Symbol-Tage ohne Placebo, weil der Spenderpool < 60 war */
    noPool: number;
    meanD: number | null;
    overlapZones: number;
  };
  boot: BootResult;
  split: Record<string, { n: number; meanGross: number | null; meanNet: number | null }>;
  measure: {
    eventsByKind: Record<LevelKind, number>;
    /** Art von L* je Ereignis (Review H2/E2) */
    lStarKind: Record<LevelKind, number>;
    /** Ereignisse je Konfluenz (Zahl der Level der Zone) */
    confluence: Record<string, number>;
    atrPct: Record<
      string,
      { n: number; p10: number | null; median: number | null; p90: number | null }
    >;
    costR: Record<string, { mean: number | null; median: number | null }>;
    rPct: Record<string, { median: number | null }>;
    tailMarkedEvents: number;
    zonesPerSession: number | null;
    /** Auslöserquote: Einstiege / berührte Zonen (echt) */
    triggerRate: number | null;
    /** Rückfallregeln: Invalidierung (next_level: kein Level / zu weit; trigger_extreme: Mindestabstand), Ziel next_level */
    fallbacks: { inval: Record<'no_level' | 'too_far' | 'min_distance', number>; target: number };
    /**
     * Kontextfilter je Symbol: Tage je Seite (Sitzungen mit Plan) und mittlere Lauflänge der Seite in Tagen (§8
     * „Lauflängen der Filterseiten")
     */
    context: Record<
      string,
      { kind: string; sides: Record<string, number>; meanRun: number | null }[]
    >;
  };
}

export interface LabRunResult {
  setupHash: string;
  seed: number;
  costs: CostModel;
  development: PeriodResult;
  locked: PeriodResult | null;
  events: LabEvent[];
  dayRows: (DayRow & {
    date: string;
    period: string;
    placeboN: number;
    placeboMeanNet: number | null;
  })[];
}

const mean = (xs: readonly number[]): number | null =>
  xs.length ? xs.reduce((a, x) => a + x, 0) / xs.length : null;

const allowedSides = (s: Setup): TradeSide[] =>
  s.approach === 'from_below'
    ? ['short']
    : s.approach === 'from_above'
      ? ['long']
      : ['short', 'long'];

/** Passt die Zone zum Setup (mindestens ein Level seiner Arten, Konfluenz über alle Level der Zone)? */
export function zoneMatches(z: Zone, s: Setup): boolean {
  return (
    z.levels.length >= s.zone.minConfluence && z.levels.some((L) => s.zone.kinds.includes(L.kind))
  );
}

/**
 * D_t eines Tages (§3.2, je Coin nach Review LAB-2a S4): je Coin mit echtem und Placebo-Ereignis
 * D_t,c = mittleres R der echten − mittleres R der Placebo-Ereignisse dieses Coins; D_t = Mittel der D_t,c.
 * `skipped` = Coins mit echtem Ereignis, aber ohne Placebo-Ereignis.
 */
export function dayD(
  per: readonly { real: readonly number[]; placebo: { n: number; sumNet: number } | null }[],
): { d: number | null; skipped: number } {
  const dc: number[] = [];
  let skipped = 0;
  for (const c of per) {
    if (!c.real.length) continue;
    if (c.placebo && c.placebo.n)
      dc.push(c.real.reduce((s, x) => s + x, 0) / c.real.length - c.placebo.sumNet / c.placebo.n);
    else skipped++;
  }
  return { d: dc.length ? dc.reduce((s, x) => s + x, 0) / dc.length : null, skipped };
}

/** Mittlere Lauflänge einer Folge (Länge / Zahl der Läufe); null bei leerer Folge. */
export function meanRunLength(seq: readonly string[]): number | null {
  if (!seq.length) return null;
  let runs = 0;
  for (let i = 0; i < seq.length; i++) if (i === 0 || seq[i] !== seq[i - 1]) runs++;
  return seq.length / runs;
}

function halfYear(day: string): string {
  return `${day.slice(0, 4)}-H${+day.slice(5, 7) <= 6 ? 1 : 2}`;
}

/** Plan-Speicher je Lauf (Pläne hängen nur von Daten vor ihrer Sitzung ab, §6.2; geprüft im Verfälschungstest). */
export function planCache(view: PointInTimeView): (sym: string, day: number) => Plan | NoPlan {
  const m = new Map<string, Plan | NoPlan>();
  return (sym, day) => {
    const key = `${sym}|${day}`;
    let p = m.get(key);
    if (p === undefined) {
      p = computePlan(view, sym, day);
      m.set(key, p);
    }
    return p;
  };
}

interface Acc {
  real: LabEvent[];
  funnel: Funnel;
  placeboFunnel: Funnel;
  /** Placebo-Ereignisse je Symbol-Tag (Schlüssel `${tag}|${symbol}`) */
  placebo: Map<string, { n: number; sumNet: number }>;
  noPool: number;
  overlapZones: number;
  sessions: PeriodResult['sessions'];
  atrPct: Map<string, number[]>;
  zones: number;
  plans: number;
}

function count(f: Funnel, r: ScenarioResult): void {
  if (r.state === 'early') f.early++;
  else if (r.state === 'untouched') f.untouched++;
  else if (r.state === 'gap') f.gap++;
  else {
    f.touched++;
    if (r.state === 'no_entry') {
      f.noEntry++;
      if (r.noEntry === 'broken') f.noEntryBroken++;
      if (r.noEntry === 'no_trigger') f.noEntryNoTrigger++;
      if (r.noEntry === 'no_threshold') f.noEntryNoThreshold++;
    } else if (r.state === 'entered') f.entered++;
  }
}

export interface RunOptions {
  unlocked: boolean;
  seed?: number;
  costs?: CostModel;
}

/** Wertet ein (geprüftes) Setup auf den In-Memory-Daten aus. */
export function runSetup(
  data: LabData,
  setup: Setup,
  setupHash: string,
  o: RunOptions,
): LabRunResult {
  const seed = o.seed ?? LAB_SEED;
  const costs = o.costs ?? DEFAULT_COSTS;
  const days = evaluationDays(o.unlocked);
  const lastDay = days[days.length - 1]!;
  const view = memoryView(data, (lastDay + 2) * DAY_MS);
  const plans = planCache(view);
  const sides = allowedSides(setup);
  /** Kontextwerte je `${tag}|${symbol}` (Sitzungen mit Plan) – für Blocklänge und Lauflängen */
  const ctxSeries = new Map<string, ContextValue[]>();
  const accs = new Map<string, Acc>();
  const acc = (period: string): Acc => {
    let a = accs.get(period);
    if (!a) {
      a = {
        real: [],
        funnel: emptyFunnel(),
        placeboFunnel: emptyFunnel(),
        placebo: new Map(),
        noPool: 0,
        overlapZones: 0,
        sessions: {},
        atrPct: new Map(),
        zones: 0,
        plans: 0,
      };
      accs.set(period, a);
    }
    return a;
  };
  for (const d of days) {
    assertEvaluable(d, o.unlocked);
    const period = periodOf(d) as 'development' | 'locked';
    const a = acc(period);
    const date = formatDay(d);
    for (const sym of setup.symbols) {
      const ses = (a.sessions[sym] ??= {
        evaluated: 0,
        noData: 0,
        gapDays: [],
        noPlan: { prev_gap: 0, no_pref: 0, no_atr: 0, no_levels: 0 },
      });
      const series = data.series.get(sym);
      if (!series) throw new Error(`Symbol ${sym} nicht geladen`);
      if (!series.days[d - series.firstDay]) {
        ses.noData++;
        continue;
      }
      const plan = plans(sym, d);
      if (typeof plan === 'string') {
        ses.noPlan[plan]++;
        continue;
      }
      ses.evaluated++;
      a.plans++;
      const atrs = a.atrPct.get(sym) ?? [];
      atrs.push((plan.atr / plan.pRef) * 100);
      a.atrPct.set(sym, atrs);
      const framed = new Map<TradeSide, ReturnType<typeof framedSession>>();
      const fr = (side: TradeSide) => {
        let x = framed.get(side);
        if (!x) {
          x = framedSession(view, sym, d, side);
          framed.set(side, x);
        }
        return x;
      };
      const ctx = setup.context.length ? contextValues(view, plan, setup.context) : [];
      ctxSeries.set(`${d}|${sym}`, ctx);
      const tr = setup.trigger;
      const absDeltaMin = tr.kind === 'touch' ? null : deltaThreshold(view, sym, d, tr.quantile);
      const realZones = buildZones(plan.levels, plan.atr);
      a.zones += realZones.length;
      realZones.forEach((z, zi) => {
        if (!zoneMatches(z, setup)) return;
        const side = sideOf(z, plan.pRef);
        if (side !== null && !sides.includes(side)) return;
        a.funnel.matching++;
        if (side === null) {
          a.funnel.undefinedInBand++;
          return;
        }
        if (!contextAllows(ctx, setup.context, side)) {
          a.funnel.filtered++;
          return;
        }
        const r = evaluateScenario(view, plan, z, side, setup, fr(side), costs, {
          levels: plan.levels,
          absDeltaMin,
        });
        if (r.state === 'pending') throw new Error(`Szenario ${date} ${sym} offen – Daten zu kurz`);
        count(a.funnel, r);
        if (r.state === 'gap' && ses.gapDays.at(-1) !== date) ses.gapDays.push(date);
        if (r.state === 'entered')
          a.real.push({
            ...r,
            id: `${date}:${sym}:${zi}`,
            day: date,
            sym,
            period,
            zoneLo: z.lo,
            zoneHi: z.hi,
            levels: z.levels,
            confluence: z.levels.length,
            pRef: plan.pRef,
            atr: plan.atr,
            context: ctx,
          });
      });
      const donors = placeboDonors(sym, d, (j) => plans(sym, j), seed);
      if (!donors) {
        a.noPool++;
        continue;
      }
      for (const donor of donors) {
        const pLevels = placeboLevels(donor, plan);
        for (const z of buildZones(pLevels, plan.atr)) {
          if (!zoneMatches(z, setup)) continue;
          const side = sideOf(z, plan.pRef);
          if (side !== null && !sides.includes(side)) continue;
          a.placeboFunnel.matching++;
          if (side === null) {
            a.placeboFunnel.undefinedInBand++;
            continue;
          }
          if (!contextAllows(ctx, setup.context, side)) {
            a.placeboFunnel.filtered++;
            continue;
          }
          if (realZones.some((rz) => overlaps(rz, z))) a.overlapZones++;
          const r = evaluateScenario(view, plan, z, side, setup, fr(side), costs, {
            levels: pLevels,
            absDeltaMin,
          });
          if (r.state === 'pending')
            throw new Error(`Placebo ${date} ${sym} offen – Daten zu kurz`);
          count(a.placeboFunnel, r);
          if (r.state === 'entered') {
            const p = a.placebo.get(`${d}|${sym}`) ?? { n: 0, sumNet: 0 };
            p.n++;
            p.sumNet += r.rNet!;
            a.placebo.set(`${d}|${sym}`, p);
          }
        }
      }
    }
  }
  /**
   * Filterseite je Tag für die Blocklänge (§3.1): alle (Symbol, Filter)-Seiten des Tages zusammen; Sitzung ohne Plan
   * „–". Ohne Kontextfilter null (Blocklänge 10).
   */
  const filterStates = (pdays: readonly number[]): string[] | null =>
    setup.context.length
      ? pdays.map((d) =>
          setup.symbols
            .map(
              (sym) =>
                ctxSeries
                  .get(`${d}|${sym}`)
                  ?.map((v) => v.side)
                  .join(',') ?? '–',
            )
            .join('|'),
        )
      : null;
  const events: LabEvent[] = [];
  const dayRows: LabRunResult['dayRows'] = [];
  const result = (period: 'development' | 'locked'): PeriodResult => {
    const a = acc(period);
    const pdays = days.filter((d) => periodOf(d) === period);
    const byDay = new Map<number, LabEvent[]>();
    for (const e of a.real) {
      const d = Date.parse(`${e.day}T00:00:00Z`) / DAY_MS;
      byDay.set(d, [...(byDay.get(d) ?? []), e]);
    }
    const rows: DayRow[] = [];
    let daysWithD = 0;
    let daysSkipped = 0;
    let symDaysSkipped = 0;
    const ds: number[] = [];
    for (const d of pdays) {
      const ev = byDay.get(d) ?? [];
      const sumNet = ev.reduce((s, e) => s + e.rNet!, 0);
      // D_t je Coin (Review S4), dayD
      let pn = 0;
      let ps = 0;
      const per = setup.symbols.map((sym) => {
        const pl = a.placebo.get(`${d}|${sym}`) ?? null;
        if (pl) {
          pn += pl.n;
          ps += pl.sumNet;
        }
        return { real: ev.filter((e) => e.sym === sym).map((e) => e.rNet!), placebo: pl };
      });
      const x = dayD(per);
      symDaysSkipped += x.skipped;
      const dd = x.d;
      if (dd !== null) {
        daysWithD++;
        ds.push(dd);
      } else if (ev.length) daysSkipped++;
      const row: DayRow = {
        day: d,
        n: ev.length,
        sumGross: ev.reduce((s, e) => s + e.rGross!, 0),
        sumNet,
        sumNetStress: [
          ev.reduce((s, e) => s + e.rGross! - totalCostR(e.cost!, SLIP_STRESS[0]), 0),
          ev.reduce((s, e) => s + e.rGross! - totalCostR(e.cost!, SLIP_STRESS[1]), 0),
        ],
        d: dd,
      };
      rows.push(row);
      dayRows.push({
        ...row,
        date: formatDay(d),
        period,
        placeboN: pn,
        placeboMeanNet: pn ? ps / pn : null,
      });
    }
    const ev = a.real;
    events.push(...ev);
    const nets = ev.map((e) => e.rNet!);
    const costsR = ev.map((e) => totalCostR(e.cost!));
    const exits = { target: 0, invalidated: 0, acceptance: 0, time: 0 };
    const amb = { entry_inval: 0, inval_target: 0, target_in_entry_minute: 0 };
    for (const e of ev) {
      exits[e.exit!]++;
      if (e.ambiguous) amb[e.ambiguous]++;
    }
    const split: PeriodResult['split'] = {};
    const put = (key: string, e: LabEvent) => {
      const s = (split[key] ??= { n: 0, meanGross: 0, meanNet: 0 });
      s.n++;
      s.meanGross! += e.rGross!;
      s.meanNet! += e.rNet!;
    };
    for (const e of ev) {
      put(e.sym, e);
      put(e.side, e);
      put(halfYear(e.day), e);
    }
    for (const s of Object.values(split)) {
      s.meanGross = s.meanGross! / s.n;
      s.meanNet = s.meanNet! / s.n;
    }
    const byKind = Object.fromEntries(
      (
        ['vp_vah', 'vp_val', 'vp_poc', 'tpo_vah', 'tpo_val', 'tpo_poc', 'pdh', 'pdl'] as LevelKind[]
      ).map((k) => [k, ev.filter((e) => e.levels.some((L) => L.kind === k)).length]),
    ) as Record<LevelKind, number>;
    const perSym = <T>(f: (sym: string) => T) =>
      Object.fromEntries(setup.symbols.map((s) => [s, f(s)]));
    const mc = mean(costsR);
    const pn = [...a.placebo.entries()].filter(
      ([k]) => periodOf(Number(k.split('|')[0])) === period,
    );
    const pN = pn.reduce((s, [, p]) => s + p.n, 0);
    const pSum = pn.reduce((s, [, p]) => s + p.sumNet, 0);
    return {
      period,
      from: formatDay(pdays[0]!),
      to: formatDay(pdays[pdays.length - 1]!),
      days: pdays.length,
      sessions: a.sessions,
      funnel: a.funnel,
      placeboFunnel: a.placeboFunnel,
      events: ev.length,
      eventDays: byDay.size,
      meanGross: mean(ev.map((e) => e.rGross!)),
      meanNet: mean(nets),
      meanNetStress: [
        mean(ev.map((e) => e.rGross! - totalCostR(e.cost!, SLIP_STRESS[0]))),
        mean(ev.map((e) => e.rGross! - totalCostR(e.cost!, SLIP_STRESS[1]))),
      ],
      medianNet: median(nets),
      sumNet: nets.reduce((s, x) => s + x, 0),
      exits,
      hitRate: ev.length ? exits.target / ev.length : null,
      meanCostR: mc,
      breakEvenHitRate:
        mc === null || setup.target.kind !== 'r' ? null : (1 + mc) / (1 + setup.target.r),
      ambiguous: amb,
      placebo: {
        events: pN,
        meanNet: pN ? pSum / pN : null,
        daysWithD,
        daysSkipped,
        symDaysSkipped,
        noPool: a.noPool,
        meanD: mean(ds),
        overlapZones: a.overlapZones,
      },
      boot: bootstrap(rows, blockLength(filterStates(pdays)), undefined, seed),
      split,
      measure: {
        eventsByKind: byKind,
        lStarKind: Object.fromEntries(
          Object.keys(byKind).map((k) => [k, ev.filter((e) => e.levelKind === k).length]),
        ) as Record<LevelKind, number>,
        confluence: ev.reduce<Record<string, number>>((m, e) => {
          m[String(e.confluence)] = (m[String(e.confluence)] ?? 0) + 1;
          return m;
        }, {}),
        atrPct: perSym((s) => {
          const xs = a.atrPct.get(s) ?? [];
          return {
            n: xs.length,
            p10: quantileOf(xs, 0.1),
            median: median(xs),
            p90: quantileOf(xs, 0.9),
          };
        }),
        costR: perSym((s) => {
          const xs = ev.filter((e) => e.sym === s).map((e) => totalCostR(e.cost!));
          return { mean: mean(xs), median: median(xs) };
        }),
        rPct: perSym((s) => ({
          median: median(ev.filter((e) => e.sym === s).map((e) => (e.r! / e.entry!) * 100)),
        })),
        tailMarkedEvents: ev.filter((e) => e.levels.some((L) => L.tail)).length,
        zonesPerSession: a.plans ? a.zones / a.plans : null,
        triggerRate: a.funnel.touched ? a.funnel.entered / a.funnel.touched : null,
        fallbacks: {
          inval: {
            no_level: ev.filter((e) => e.invalFallback === 'no_level').length,
            too_far: ev.filter((e) => e.invalFallback === 'too_far').length,
            min_distance: ev.filter((e) => e.invalFallback === 'min_distance').length,
          },
          target: ev.filter((e) => e.targetFallback).length,
        },
        context: perSym((sym) =>
          setup.context.map((c, i) => {
            const seq: string[] = [];
            for (const d of pdays) {
              const v = ctxSeries.get(`${d}|${sym}`);
              if (v) seq.push(v[i]!.side);
            }
            const sidesN: Record<string, number> = {};
            for (const x of seq) sidesN[x] = (sidesN[x] ?? 0) + 1;
            return { kind: c.kind, sides: sidesN, meanRun: meanRunLength(seq) };
          }),
        ),
      },
    };
  };
  const development = result('development');
  const locked = o.unlocked ? result('locked') : null;
  return { setupHash, seed, costs, development, locked, events, dayRows };
}
