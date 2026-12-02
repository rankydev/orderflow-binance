// Hilfen für die Labor-Tests: synthetische Forschungsdaten (Irrfahrt) und handgebaute Sitzungen.
import {
  buildZones,
  canonicalJson,
  computePlan,
  emptyLabDay,
  evaluateScenario,
  framedSession,
  placeboDonors,
  placeboLevels,
  sideOf,
  type PointInTimeView,
  type Setup,
  parseDay,
  rng,
  type FundingPoint,
  type LabData,
  type LabDay,
  type LabSeries,
  type RowVolume,
} from './lab-all.ts';

export const TICK = 10;
export const ROW = 1000;
export const MIN = 60_000;
export const DAYMS = 86_400_000;

export interface Bar {
  o: number;
  h: number;
  l: number;
  c: number;
}

/** Tagesprofil aus Minutenkerzen: Volumen je Minute gleichmäßig auf die Zeilen zwischen Tief und Hoch. */
export function vpFromBars(bars: (Bar | null)[], vol: (number | null)[], rowPx = ROW): RowVolume {
  const by = new Map<number, [number, number]>();
  bars.forEach((b, i) => {
    if (!b) return;
    const lo = Math.floor(b.l / rowPx);
    const hi = Math.floor(b.h / rowPx);
    const q = Math.max(1, Math.round((vol[i] ?? 0) / (hi - lo + 1)));
    for (let r = lo; r <= hi; r++) {
      const x = by.get(r) ?? [0, 0];
      if (b.c >= b.o) x[0] += q;
      else x[1] += q;
      by.set(r, x);
    }
  });
  const rows = [...by.keys()].sort((a, b) => a - b);
  return {
    rowPx,
    px: rows.map((r) => r * rowPx),
    buy: rows.map((r) => by.get(r)![0]),
    sell: rows.map((r) => by.get(r)![1]),
  };
}

/** LabDay aus 1 440 Minutenkerzen (null = Minute fehlt). */
export function labDay(
  bars: (Bar | null)[],
  o: {
    usable?: boolean;
    tailLossPct?: number | null;
    vol?: (number | null)[];
    vp?: RowVolume;
  } = {},
): LabDay {
  const d = emptyLabDay(ROW) as { -readonly [K in keyof LabDay]: LabDay[K] };
  const vol = o.vol ?? bars.map(() => 10);
  bars.forEach((b, i) => {
    if (!b) return;
    d.o[i] = b.o;
    d.h[i] = b.h;
    d.l[i] = b.l;
    d.c[i] = b.c;
    const v = vol[i] ?? 0;
    d.buy[i] = Math.floor(v / 2);
    d.sell[i] = v - Math.floor(v / 2);
    d.dFromHigh[i] = 0;
    d.dFromLow[i] = 0;
  });
  return {
    ...d,
    usable: o.usable ?? true,
    tailLossPct: o.tailLossPct ?? 0,
    vp: o.vp ?? vpFromBars(bars, vol),
  };
}

/** Irrfahrt je Minute (Preise in price_unit, auf den Tick gerundet). */
export function randomWalkDays(
  n: number,
  seed: number,
  start = 10_000_000,
  sdPerMin = 0.0006,
): Bar[][] {
  const r = rng(seed);
  // näherungsweise normalverteilt ohne transzendente Funktionen (Summe von 12 Gleichverteilten − 6): nur
  // exakt gerundete Grundrechenarten, damit die Testdaten über Node-/V8-Versionen bitgleich bleiben
  const gauss = () => {
    let x = -6;
    for (let k = 0; k < 12; k++) x += r();
    return x;
  };
  const days: Bar[][] = [];
  let p = start;
  const q = (x: number) => Math.round(x / TICK) * TICK;
  for (let d = 0; d < n; d++) {
    const bars: Bar[] = [];
    for (let m = 0; m < 1440; m++) {
      const o = q(p);
      let hi = o;
      let lo = o;
      let x = p;
      for (let s = 0; s < 4; s++) {
        x *= 1 + (sdPerMin / 2) * gauss();
        hi = Math.max(hi, q(x));
        lo = Math.min(lo, q(x));
      }
      p = x;
      bars.push({ o, h: hi, l: lo, c: q(x) });
    }
    days.push(bars);
  }
  return days;
}

/** Funding alle 8 h ab firstDay über n Tage (Satz aus rand, ±0,0003). */
export function fundingSeries(firstDay: number, n: number, seed: number): FundingPoint[] {
  const r = rng(seed);
  const out: FundingPoint[] = [];
  for (let d = firstDay; d < firstDay + n; d++)
    for (const h of [0, 8, 16]) {
      const ts = d * DAYMS + h * 3_600_000;
      out.push({ ts, rate: Math.round((r() - 0.4) * 6) / 10_000, availableAt: ts + 5 * MIN });
    }
  return out;
}

export function series(
  sym: string,
  firstDay: number,
  days: (LabDay | null)[],
  funding: FundingPoint[],
): LabSeries {
  return { sym, units: { tick: TICK, rowPx: ROW }, firstDay, days, funding };
}

export function data(...s: LabSeries[]): LabData {
  return { series: new Map(s.map((x) => [x.sym, x])) };
}

/** Synthetische Forschungsdaten für ein oder zwei Symbole ab `from` über n Tage. */
export function synthData(o: {
  from?: string;
  days: number;
  seed: number;
  syms?: string[];
}): LabData {
  const first = parseDay(o.from ?? '2025-01-01');
  const syms = o.syms ?? ['BTCUSDT'];
  return data(
    ...syms.map((sym, i) =>
      series(
        sym,
        first,
        randomWalkDays(o.days, o.seed + i * 7919).map((b) => labDay(b)),
        fundingSeries(first, o.days, o.seed + 13 + i),
      ),
    ),
  );
}

/** Flache Sitzung bei `px` (alle 1 440 Minuten o = h = l = c = px). */
export function flatBars(px: number): Bar[] {
  return Array.from({ length: 1440 }, () => ({ o: px, h: px, l: px, c: px }));
}

// ---------------------------------------------------------------- Verfälschungstest (§6.3)

/** delete: löschen; poison: verfälschen; gaps: verfälschen und ≈ 5 % der Minuten als Lücke */
export type Mode = 'delete' | 'poison' | 'gaps';

/** Kopie der Daten, in der alles, was nach `cut` verfügbar wird, gelöscht bzw. verfälscht ist. */
export function tamper(d: LabData, cut: number, mode: Mode, seed: number): LabData {
  const r = rng(seed);
  const out = new Map<string, LabSeries>();
  for (const [sym, s] of d.series) {
    const days = s.days.map((day, i): LabDay | null => {
      if (!day) return null;
      const start = (s.firstDay + i) * DAYMS;
      if (start + DAYMS <= cut) return day; // ganz vor dem Schnitt verfügbar
      if (mode === 'delete' && start >= cut) return null;
      const c = (a: Float64Array) => Float64Array.from(a);
      const x = {
        ...day,
        o: c(day.o),
        h: c(day.h),
        l: c(day.l),
        c: c(day.c),
        buy: c(day.buy),
        sell: c(day.sell),
        dFromHigh: c(day.dFromHigh),
        dFromLow: c(day.dFromLow),
      };
      for (let m = 0; m < 1440; m++) {
        if (start + (m + 1) * MIN <= cut) continue; // Kerze vor dem Schnitt geschlossen
        if (mode === 'delete') {
          for (const k of ['o', 'h', 'l', 'c', 'buy', 'sell', 'dFromHigh', 'dFromLow'] as const)
            x[k][m] = NaN;
          continue;
        }
        if (mode === 'gaps' && r() < 0.05) {
          for (const k of ['o', 'h', 'l', 'c', 'buy', 'sell', 'dFromHigh', 'dFromLow'] as const)
            x[k][m] = NaN;
          continue;
        }
        const f = 0.5 + 1.5 * r();
        for (const k of ['o', 'h', 'l', 'c'] as const) x[k][m] = Math.round(x[k][m]! * f);
        [x.buy[m], x.sell[m]] = [x.sell[m]!, x.buy[m]!];
        x.dFromHigh[m] = -x.dFromHigh[m]! + 1;
      }
      // Sitzung endet nach dem Schnitt: Profil und Qualität dürfen nicht sichtbar sein
      const vp =
        mode === 'delete'
          ? { rowPx: day.vp.rowPx, px: [], buy: [], sell: [] }
          : {
              rowPx: day.vp.rowPx,
              px: day.vp.px.map((p) => p + 7 * day.vp.rowPx),
              buy: day.vp.sell.map((q) => q * 3),
              sell: day.vp.buy.map((q) => q + 1),
            };
      return { ...x, vp, usable: mode !== 'delete' ? r() < 0.5 : false, tailLossPct: 0.9 };
    });
    const funding =
      mode === 'delete'
        ? s.funding.filter((p) => p.availableAt <= cut)
        : s.funding.map((p) => (p.availableAt <= cut ? p : { ...p, rate: -p.rate - 0.0001 }));
    out.set(sym, { ...s, days, funding });
  }
  return { series: out };
}

export const J = (x: unknown) => canonicalJson(JSON.parse(JSON.stringify(x)));

/** Alles, was zur Sitzung `day` zum Stand `asOf` gerechnet wird: Plan, Zonen, Placebo, Szenarien. */
export function snapshot(view: PointInTimeView, sym: string, day: number, setup: Setup) {
  const plan = computePlan(view, sym, day);
  if (typeof plan === 'string') return { plan };
  const S = day * DAYMS;
  const planView = view.at(Math.min(view.asOf, S));
  const cache = new Map<number, ReturnType<typeof computePlan>>();
  const planOf = (j: number) => {
    if (!cache.has(j)) cache.set(j, computePlan(planView, sym, j));
    return cache.get(j)!;
  };
  const donors = placeboDonors(sym, day, planOf);
  const zones = [
    ...buildZones(plan.levels, plan.atr),
    ...(donors ?? []).flatMap((p) => buildZones(placeboLevels(p, plan), plan.atr)),
  ];
  const scen =
    view.asOf > S
      ? zones.flatMap((z) => {
          const side = sideOf(z, plan.pRef);
          if (!side) return [];
          return [
            evaluateScenario(view, plan, z, side, setup, framedSession(view, sym, day, side)),
          ];
        })
      : [];
  return { plan, donors: donors?.map((p) => p.day), zones, scen };
}
