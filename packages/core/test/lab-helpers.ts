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
  type OiPoint,
  type RowVolume,
  CANDLE_KEYS,
  contextValues,
  validateSetup,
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

/** Orderflow einer Minute: Kauf, Verkauf (Kline und aggTrades gleich), Delta seit Hoch/Tief. */
export interface Flow {
  buy: number;
  sell: number;
  dFromHigh?: number;
  dFromLow?: number;
}

/** LabDay aus 1 440 Minutenkerzen (null = Minute fehlt); aggTrades-Spalten = Kline (Hoch/Tief, Kauf/Verkauf). */
export function labDay(
  bars: (Bar | null)[],
  o: {
    usable?: boolean;
    tailLossPct?: number | null;
    vol?: (number | null)[];
    vp?: RowVolume;
    /** Orderflow je Minute (Standard: Volumen 10 hälftig, Deltas 0) */
    flow?: (i: number) => Flow | null;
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
    const fl = o.flow?.(i) ?? { buy: Math.floor(v / 2), sell: v - Math.floor(v / 2) };
    d.buy[i] = fl.buy;
    d.sell[i] = fl.sell;
    d.dFromHigh[i] = fl.dFromHigh ?? 0;
    d.dFromLow[i] = fl.dFromLow ?? 0;
    d.aggH[i] = b.h;
    d.aggL[i] = b.l;
    d.aggBuy[i] = fl.buy;
    d.aggSell[i] = fl.sell;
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
  oi?: OiPoint[],
): LabSeries {
  return { sym, units: { tick: TICK, rowPx: ROW }, firstDay, days, funding, ...(oi ? { oi } : {}) };
}

/** OI alle 5 min ab firstDay über n Tage (Irrfahrt um 1 000 000 Lots, einzelne Lücken). */
export function oiSeries(firstDay: number, n: number, seed: number): OiPoint[] {
  const r = rng(seed);
  const out: OiPoint[] = [];
  let x = 1_000_000;
  for (let t = firstDay * DAYMS; t < (firstDay + n) * DAYMS; t += 5 * MIN) {
    x = Math.max(100_000, Math.round(x * (1 + (r() - 0.5) * 0.004)));
    if (r() < 0.002) continue; // Archivlücke
    out.push({ ts: t, oi: x });
  }
  return out;
}

/** Zufälliger Orderflow je Minute passend zur Kerze (Kauf-Anteil folgt der Richtung, mit Rauschen). */
export function randomFlow(bars: Bar[], seed: number): (i: number) => Flow {
  const r = rng(seed);
  const fl = bars.map((b) => {
    const v = 5 + Math.floor(r() * 60);
    const dir = b.h > b.l ? (b.c - b.o) / (b.h - b.l) : 0;
    const share = Math.min(1, Math.max(0, 0.5 + 0.35 * dir + (r() - 0.5) * 0.5));
    const buy = Math.round(v * share);
    return {
      buy,
      sell: v - buy,
      dFromHigh: Math.round((r() - 0.65) * v),
      dFromLow: Math.round((r() - 0.35) * v),
    };
  });
  return (i) => fl[i]!;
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
        randomWalkDays(o.days, o.seed + i * 7919).map((b, j) =>
          labDay(b, { flow: randomFlow(b, o.seed + i * 7919 + j * 31) }),
        ),
        fundingSeries(first, o.days, o.seed + 13 + i),
        oiSeries(first, o.days, o.seed + 29 + i),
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
      const x = { ...day } as { -readonly [K in keyof LabDay]: LabDay[K] };
      for (const k of CANDLE_KEYS) x[k] = Float64Array.from(day[k]);
      for (let m = 0; m < 1440; m++) {
        if (start + (m + 1) * MIN <= cut) continue; // Kerze vor dem Schnitt geschlossen
        if (mode === 'delete') {
          for (const k of CANDLE_KEYS) x[k][m] = NaN;
          continue;
        }
        if (mode === 'gaps' && r() < 0.05) {
          for (const k of CANDLE_KEYS) x[k][m] = NaN;
          continue;
        }
        const f = 0.5 + 1.5 * r();
        for (const k of ['o', 'h', 'l', 'c', 'aggH', 'aggL'] as const)
          x[k][m] = Math.round(x[k][m]! * f);
        [x.buy[m], x.sell[m]] = [x.sell[m]! * 3, x.buy[m]!];
        [x.aggBuy[m], x.aggSell[m]] = [x.aggSell[m]!, x.aggBuy[m]! * 2];
        x.dFromHigh[m] = -x.dFromHigh[m]! + 1;
        x.dFromLow[m] = -x.dFromLow[m]! - 1;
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
    // OI: verfügbar ab ts + 5 min
    const oi = s.oi
      ? mode === 'delete'
        ? s.oi.filter((p) => p.ts + 5 * MIN <= cut)
        : s.oi.map((p) => (p.ts + 5 * MIN <= cut ? p : { ...p, oi: p.oi * 3 + 7 }))
      : undefined;
    out.set(sym, { ...s, days, funding, ...(oi ? { oi } : {}) });
  }
  return { series: out };
}

/**
 * LAB-2b: alle neuen Bausteine auf drei Setups verteilt (je höchstens zwei Kontextfilter) – für die
 * Verfälschungstests (synthetisch und golden) und den Revisions-Wächter. `ALL` liefert Symbole, Zone und Annäherung.
 */
export function blockSetups(ALL: Setup): [Setup, Setup, Setup] {
  const B1 = validateSetup({
    ...ALL,
    id: 'b1',
    context: [
      { kind: 'trend7', is: 'with' },
      { kind: 'funding_sign', is: 'against', reading: 'sentiment' },
    ],
    trigger: { kind: 'absorption', windowMin: 60, quantile: 0.7 },
    invalidation: { kind: 'next_level' },
    extraExit: { kind: 'acceptance', candleMin: 15, n: 1 },
    target: { kind: 'next_level' },
  });
  const B2 = validateSetup({
    ...ALL,
    id: 'b2',
    context: [
      { kind: 'funding_extreme', is: 'none', reading: 'contra' },
      { kind: 'oi_price', is: 'with' },
    ],
    trigger: { kind: 'delta_reversal', windowMin: 60, quantile: 0.7 },
    invalidation: { kind: 'trigger_extreme' },
    target: { kind: 'none' },
  });
  const B3 = validateSetup({
    ...ALL,
    id: 'b3',
    context: [{ kind: 'open_location', is: 'against' }],
    trigger: { kind: 'absorption', windowMin: 30, quantile: 0.7 },
    invalidation: { kind: 'zone_edge', bufferAtr: 0.15 },
    extraExit: { kind: 'acceptance', candleMin: 30, n: 2 },
    target: { kind: 'r', r: 2 },
  });
  return [B1, B2, B3];
}

export const J = (x: unknown) => canonicalJson(JSON.parse(JSON.stringify(x)));

/** Alles, was zur Sitzung `day` zum Stand `asOf` gerechnet wird: Plan, Zonen, Placebo, Szenarien. */
export function snapshot(view: PointInTimeView, sym: string, day: number, setup: Setup) {
  const plan = computePlan(view, sym, day);
  if (typeof plan === 'string') return { plan };
  const S = day * DAYMS;
  const context = contextValues(view, plan, setup.context);
  const planView = view.at(Math.min(view.asOf, S));
  const cache = new Map<number, ReturnType<typeof computePlan>>();
  const planOf = (j: number) => {
    if (!cache.has(j)) cache.set(j, computePlan(planView, sym, j));
    return cache.get(j)!;
  };
  const donors = placeboDonors(sym, day, planOf);
  const sets = [
    { levels: plan.levels, zones: buildZones(plan.levels, plan.atr) },
    ...(donors ?? []).map((p) => {
      const levels = placeboLevels(p, plan);
      return { levels, zones: buildZones(levels, plan.atr) };
    }),
  ];
  const zones = sets.flatMap((x) => x.zones);
  const scen =
    view.asOf > S
      ? sets.flatMap((x) =>
          x.zones.flatMap((z) => {
            const side = sideOf(z, plan.pRef);
            if (!side) return [];
            return [
              evaluateScenario(
                view,
                plan,
                z,
                side,
                setup,
                framedSession(view, sym, day, side),
                undefined,
                { levels: x.levels },
              ),
            ];
          }),
        )
      : [];
  return { plan, context, donors: donors?.map((p) => p.day), zones, scen };
}
