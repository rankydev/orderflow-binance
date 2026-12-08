// VA-Ausbruch – Laden, Gruppen, Bericht (Rechenkern va-breakout.ts; docs/KONZEPT-DAILY-BIAS.md §17). Nur auf dem Mac, nur
// lesend: Forschungsbasis über den Labor-Lader (loadLabData ohne Öffnung → Tage ab 2026-09-01 werden nie gelesen).
// Beschreibend, kein Labor-Versuch, kein Eintrag in trials.jsonl.
//
//   node apps/research/src/va-breakout-run.ts --out DIR [--research DIR]
//
// Schreibt DIR/va-breakout.md (Bericht), DIR/va-breakout.json (Konstanten, Zählungen, alle Gruppenwerte) und
// DIR/va-breakout-events.json (alle ausgewerteten Ausbrüche, kompakt).
import { formatDay, parseDay } from '@orderflow/core';
import {
  DEV_FROM,
  DEV_TO,
  LockedPeriodError,
  memoryView,
  sessionLevels,
  sessionStart,
  type LabData,
} from '@orderflow/core/lab';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { execFileSync } from 'node:child_process';
import { loadLabData } from './lab/store.ts';
import { defaultResearchDir } from './paths.ts';
import {
  bootIndices,
  bootRatios,
  detectBreakouts,
  evaluate,
  isElevated,
  quantile,
  tierOf,
  VB,
  type DropReason,
  type Interval,
  type MinuteSeries,
  type Va,
  type Variant,
  type VbEvent,
} from './va-breakout.ts';

export const NOTICE =
  'erkundende Auswertung auf dem Entwicklungszeitraum, nicht bestätigt; BTC/ETH und 1 min/5 min sind keine unabhängigen Bestätigungen';

/** Sperre: nur Tage im Entwicklungszeitraum; alles ab 2026-09-01 wird hart verweigert. */
export function assertDevRange(from: string, to: string): void {
  if (parseDay(to) > parseDay(DEV_TO))
    throw new LockedPeriodError(
      `${to}: Tage ab 2026-09-01 sind gesperrt (Labor-Holdout bzw. Vorwärts-Zeitraum), höchstens ${DEV_TO}`,
    );
  if (parseDay(from) < parseDay(DEV_FROM))
    throw new LockedPeriodError(`${from}: vor ${DEV_FROM} (Aufwärmzeit) nicht auswertbar`);
  if (parseDay(from) > parseDay(to)) throw new Error('from nach to');
}

/** 1-min-Reihe eines Symbols aus den Labor-Daten (Kline: Volumen = Kauf + Verkauf, Delta = Kauf − Verkauf). */
export function seriesOf(data: LabData, sym: string, lastDay: number): MinuteSeries {
  const s = data.series.get(sym);
  if (!s) throw new Error(`${sym} nicht geladen`);
  const nDays = s.days.length;
  const len = nDays * 1440;
  const h = new Float64Array(len).fill(NaN);
  const l = new Float64Array(len).fill(NaN);
  const c = new Float64Array(len).fill(NaN);
  const v = new Float64Array(len).fill(NaN);
  const delta = new Float64Array(len).fill(NaN);
  s.days.forEach((d, j) => {
    if (!d) return;
    const o = j * 1440;
    for (let i = 0; i < 1440; i++) {
      if (Number.isNaN(d.c[i]!)) continue;
      h[o + i] = d.h[i]!;
      l[o + i] = d.l[i]!;
      c[o + i] = d.c[i]!;
      v[o + i] = d.buy[i]! + d.sell[i]!;
      delta[o + i] = d.buy[i]! - d.sell[i]!;
    }
  });
  return {
    firstDay: s.firstDay,
    h,
    l,
    c,
    v,
    delta,
    endIdx: Math.min(len, (lastDay + 1 - s.firstDay) * 1440),
  };
}

export interface DayVa {
  vp: Va | null;
  tpo: Va | null;
  tail: boolean;
  /** POC des Vortags je Variante (vp_poc entfällt an Tail-Tagen, Labor-Regel); nur für va-followup */
  poc: { vp: number | null; tpo: number | null };
}

/** VAH/VAL des Vortags je Tag, genau wie im Labor (sessionLevels, Sicht mit asOf = 00:00 des Tages). */
export function vaByDay(data: LabData, sym: string, from: number, to: number): Map<number, DayVa> {
  const out = new Map<number, DayVa>();
  for (let d = from; d <= to; d++) {
    const ls = sessionLevels(memoryView(data, sessionStart(d)), sym, d - 1);
    if (!ls) continue;
    const p = (k: string) => ls.find((x) => x.kind === k);
    const vah = p('vp_vah');
    const val = p('vp_val');
    const th = p('tpo_vah');
    const tl = p('tpo_val');
    out.set(d, {
      vp: vah && val ? { vah: vah.price, val: val.price } : null,
      tpo: th && tl ? { vah: th.price, val: tl.price } : null,
      tail: !!vah?.tail,
      poc: { vp: p('vp_poc')?.price ?? null, tpo: p('tpo_poc')?.price ?? null },
    });
  }
  return out;
}

export interface Extraction {
  events: VbEvent[];
  /** je "sym tf variant": Ausbrüche gesamt, erste, Ausfälle je Grund, Tage mit VA */
  counts: Record<
    string,
    { breakouts: number; first: number; vaDays: number; drops: Record<string, number> }
  >;
}

export function extract(
  series: ReadonlyMap<string, MinuteSeries>,
  vas: ReadonlyMap<string, Map<number, DayVa>>,
  from: number,
  to: number,
): Extraction {
  const events: VbEvent[] = [];
  const counts: Extraction['counts'] = {};
  for (const sym of VB.symbols)
    for (const tf of VB.tfs)
      for (const variant of VB.variants as readonly Variant[]) {
        const s = series.get(sym)!;
        const k = { breakouts: 0, first: 0, vaDays: 0, drops: {} as Record<DropReason, number> };
        counts[`${sym} ${tf} ${variant}`] = k;
        for (let d = from; d <= to; d++) {
          const dv = vas.get(sym)?.get(d);
          const va = dv?.[variant];
          if (!dv || !va) continue;
          k.vaDays++;
          for (const b of detectBreakouts(s, d, va, tf)) {
            k.breakouts++;
            if (b.rep === 0) k.first++;
            const e = evaluate(s, b, va, tf, { sym, variant, tail: variant === 'vp' && dv.tail });
            if (typeof e === 'string') k.drops[e] = (k.drops[e] ?? 0) + 1;
            else events.push(e);
          }
        }
      }
  return { events, counts };
}

// ------------------------------------------------------------------------------------------- Gruppen

interface GroupDef {
  key: string;
  label: string;
  pred: (e: VbEvent) => boolean;
}

/** Drittel-Grenzen der Kerzengröße (Spanne/ATR) je Zeitrahmen und Variante, über alle ersten Ausbrüche beider Coins. */
export function tercileBounds(xs: number[]): [number, number] {
  const s = Float64Array.from(xs).sort();
  return [quantile(s, 1 / 3), quantile(s, 2 / 3)];
}

function groupDefs(t: [number, number]): GroupDef[] {
  const first = (e: VbEvent) => e.rep === 0;
  const el = isElevated;
  const third = (e: VbEvent) => (e.sizeAtr < t[0] ? 0 : e.sizeAtr < t[1] ? 1 : 2);
  const g: GroupDef[] = [
    { key: 'all', label: 'alle', pred: first },
    { key: 'elev', label: 'erhöht (≥ 1,5)', pred: (e) => first(e) && el(e) },
    { key: 'not', label: 'nicht erhöht (< 1,5)', pred: (e) => first(e) && !el(e) },
  ];
  ['< 1,0', '1,0–1,5', '1,5–2,5', '≥ 2,5'].forEach((label, i) =>
    g.push({
      key: `tier${i}`,
      label: `Stufe ${label}`,
      pred: (e) => first(e) && tierOf(e.volRatio) === i,
    }),
  );
  g.push(
    { key: 'with', label: 'Delta mit', pred: (e) => first(e) && e.deltaWith },
    { key: 'against', label: 'Delta gegen', pred: (e) => first(e) && !e.deltaWith },
    { key: 'elevWith', label: 'erhöht · Delta mit', pred: (e) => first(e) && el(e) && e.deltaWith },
    {
      key: 'elevAgainst',
      label: 'erhöht · Delta gegen',
      pred: (e) => first(e) && el(e) && !e.deltaWith,
    },
    {
      key: 'notWith',
      label: 'nicht erhöht · Delta mit',
      pred: (e) => first(e) && !el(e) && e.deltaWith,
    },
    {
      key: 'notAgainst',
      label: 'nicht erhöht · Delta gegen',
      pred: (e) => first(e) && !el(e) && !e.deltaWith,
    },
  );
  for (let i = 0; i < 3; i++) {
    g.push(
      {
        key: `s${i}elev`,
        label: `Drittel ${i + 1} erhöht`,
        pred: (e) => first(e) && third(e) === i && el(e),
      },
      {
        key: `s${i}not`,
        label: `Drittel ${i + 1} nicht erhöht`,
        pred: (e) => first(e) && third(e) === i && !el(e),
      },
    );
  }
  g.push(
    { key: 'repElev', label: 'Wiederholung erhöht', pred: (e) => e.rep > 0 && el(e) },
    { key: 'repNot', label: 'Wiederholung nicht erhöht', pred: (e) => e.rep > 0 && !el(e) },
  );
  return g;
}

/** Größen mit Bootstrap-Bereich: bleibt draußen für alle Gruppen; 15/30/60 min und Zeit draußen für alle/erhöht/nicht. */
const METRICS = ['stays', 'out15', 'out30', 'out60', 'time'] as const;
type Metric = (typeof METRICS)[number];
const metricVal = (e: VbEvent, m: Metric): number =>
  m === 'stays'
    ? +e.staysOut
    : m === 'time'
      ? e.timeOut
      : +e.outAt[VB.horizons.indexOf(Number(m.slice(3)) as 15 | 30 | 60)]!;

const DIFFS: [string, string, Metric[]][] = [
  ['elev', 'not', [...METRICS]],
  ['with', 'against', ['stays']],
  ['s0elev', 's0not', ['stays']],
  ['s1elev', 's1not', ['stays']],
  ['s2elev', 's2not', ['stays']],
  ['elevWith', 'notWith', ['stays']],
  ['elevAgainst', 'notAgainst', ['stays']],
  ['elevWith', 'elevAgainst', ['stays']],
  ['notWith', 'notAgainst', ['stays']],
  ['repElev', 'repNot', ['stays']],
];

export interface GroupStat {
  n: number;
  days: number;
  few: boolean;
  share: Partial<Record<Metric, number>>;
  range: Partial<Record<Metric, Interval | null>>;
  mfe: [number, number, number];
  mae: [number, number, number];
  distMed: number;
  sizeMed: number;
  vrMed: number;
}

export interface SliceStat {
  groups: Record<string, GroupStat>;
  diffs: Record<string, { value: number; range: Interval | null; few: boolean }>;
}

const q3 = (xs: number[]): [number, number, number] => {
  const s = Float64Array.from(xs).sort();
  return [quantile(s, 0.25), quantile(s, 0.5), quantile(s, 0.75)];
};
const med = (xs: number[]) => quantile(Float64Array.from(xs).sort(), 0.5);

const idxCache = new Map<number, Int32Array>();

/** Kennzahlen einer Scheibe (Ereignisse, Tage from…to); Bootstrap über alle Kalendertage der Scheibe. */
export function sliceStats(
  evs: readonly VbEvent[],
  from: number,
  to: number,
  t: [number, number],
): SliceStat {
  const defs = groupDefs(t);
  const nDays = to - from + 1;
  const qs: { g: string; m: Metric }[] = [];
  for (const d of defs)
    for (const m of METRICS)
      if (m === 'stays' || ['all', 'elev', 'not'].includes(d.key)) qs.push({ g: d.key, m });
  const qIdx = (g: string, m: Metric) => qs.findIndex((q) => q.g === g && q.m === m);
  const rows = Array.from({ length: nDays }, () => new Float64Array(qs.length * 2));
  const members = new Map<string, VbEvent[]>(defs.map((d) => [d.key, []]));
  for (const e of evs) {
    if (e.day < from || e.day > to) continue;
    for (const d of defs) {
      if (!d.pred(e)) continue;
      members.get(d.key)!.push(e);
      for (const m of METRICS) {
        const qi = qIdx(d.key, m);
        if (qi < 0) continue;
        rows[e.day - from]![2 * qi]! += metricVal(e, m);
        rows[e.day - from]![2 * qi + 1]! += 1;
      }
    }
  }
  let idx = idxCache.get(nDays);
  if (!idx) idxCache.set(nDays, (idx = bootIndices(nDays)));
  const specs: ({ ratio: number } | { diff: [number, number] })[] = qs.map((_, i) => ({
    ratio: i,
  }));
  const diffKeys: string[] = [];
  for (const [a, b, ms] of DIFFS)
    for (const m of ms) {
      specs.push({ diff: [qIdx(a, m), qIdx(b, m)] });
      diffKeys.push(`${a}-${b}:${m}`);
    }
  const iv = bootRatios(rows, idx, specs);
  const groups: Record<string, GroupStat> = {};
  for (const d of defs) {
    const es = members.get(d.key)!;
    const share: GroupStat['share'] = {};
    const range: GroupStat['range'] = {};
    for (const m of METRICS) {
      const qi = qIdx(d.key, m);
      if (qi < 0) continue;
      share[m] = es.length ? es.reduce((a, e) => a + metricVal(e, m), 0) / es.length : NaN;
      range[m] = iv[qi] ?? null;
    }
    groups[d.key] = {
      n: es.length,
      days: new Set(es.map((e) => e.day)).size,
      few: es.length < VB.minGroup,
      share,
      range,
      mfe: q3(es.map((e) => e.mfeAtr)),
      mae: q3(es.map((e) => e.maeAtr)),
      distMed: med(es.map((e) => e.distAtr)),
      sizeMed: med(es.map((e) => e.sizeAtr)),
      vrMed: med(es.map((e) => e.volRatio)),
    };
  }
  const diffs: SliceStat['diffs'] = {};
  diffKeys.forEach((k, j) => {
    const [ab, m] = k.split(':') as [string, Metric];
    const [a, b] = ab.split('-') as [string, string];
    diffs[k] = {
      value: groups[a]!.share[m]! - groups[b]!.share[m]!,
      range: iv[qs.length + j] ?? null,
      few: groups[a]!.few || groups[b]!.few,
    };
  });
  return { groups, diffs };
}

// ------------------------------------------------------------------------------------------- Bericht

export const pc = (x: number | undefined) =>
  x === undefined || !Number.isFinite(x)
    ? '–'
    : (Math.round(x * 1000) / 10).toFixed(1).replace('.', ',');
export const pp = (x: number | undefined) =>
  x === undefined || !Number.isFinite(x)
    ? '–'
    : `${x >= 0 ? '+' : '−'}${(Math.round(Math.abs(x) * 1000) / 10).toFixed(1).replace('.', ',')}`;
export const nf = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d).replace('.', ',') : '–');
export const rg = (r: Interval | null | undefined, f = pc) =>
  r ? `[${f(r.lo)}; ${f(r.hi)}]` : '[–]';
const few = (g: GroupStat) => (g.few ? ' ⚠ zu wenige Fälle' : '');
const share = (g: GroupStat, m: Metric = 'stays') =>
  `${pc(g.share[m])} % ${rg(g.range[m])}${few(g)}`;
const diff = (s: SliceStat, k: string) => {
  const d = s.diffs[k]!;
  return `${pp(d.value)} pp ${rg(d.range, pp)}${d.few ? ' ⚠ zu wenige Fälle' : ''}`;
};

const VAR_LABEL: Record<Variant, string> = { vp: 'VA aus Volumenprofil', tpo: 'VA aus TPO' };

export interface RunResult {
  constants: typeof VB;
  commit: string;
  from: string;
  to: string;
  counts: Extraction['counts'];
  terciles: Record<string, [number, number]>;
  slices: Record<string, SliceStat>;
  tailEvents: number;
  /** je "tf variant", erste Ausbrüche beider Coins: Korrelation log(Vol.-Quotient)/log(Spanne/ATR), Anteil erhöht */
  context: Record<string, { corrLogVolSize: number; shareElevated: number }>;
  seconds: number;
}

/** Commit, mit dem die Konstanten VB festgeschrieben und der eine Lauf gerechnet wurde (§17). */
export const VB_COMMIT = 'ccb0a5f';

/** Pearson-Korrelation; NaN bei weniger als 2 Werten oder ohne Streuung. */
export function corr(xs: readonly number[], ys: readonly number[]): number {
  const n = xs.length;
  if (n < 2) return NaN;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i]! - mx) * (ys[i]! - my);
    sxx += (xs[i]! - mx) ** 2;
    syy += (ys[i]! - my) ** 2;
  }
  return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : NaN;
}

export function renderReport(r: RunResult): string {
  const o: string[] = [];
  const S = (tf: number, v: string, coins = 'beide', per = 'gesamt') =>
    r.slices[`${tf} ${v} ${coins} ${per}`]!;
  o.push(
    '# VA-Ausbruch mit/ohne erhöhtes Volumen – beschreibende Auswertung',
    '',
    `> **Hinweis:** ${NOTICE}.`,
    '',
    `Zeitraum ${r.from} … ${r.to} (Entwicklung; Tage ab 2026-09-01 gesperrt). Konstanten-Commit \`${VB_COMMIT}\` (Bericht erzeugt mit \`${r.commit}\`). ` +
      `Coins ${VB.symbols.join(', ')}; Zeitrahmen ${VB.tfs.join(' / ')} min; VA des UTC-Vortags (Volumenprofil bzw. TPO, ` +
      `wie Labor/Chart: VA 70 %, Zeilenmitte). Ausbruch = erste Kerze mit Schluss über VAH bzw. unter VAL nach mindestens ` +
      `einem Schluss innerhalb (am selben Tag). „Erhöht" = Volumen ÷ Median der ${VB.volLookback} Kerzen davor ≥ ${nf(VB.elevated, 1)}. ` +
      `Ergebnisse ab Schluss der Ausbruchskerze über ${VB.windowMin} min; ATR = mittlere 1-min-Spanne der ${VB.atrMin} min vor der Ausbruchskerze. ` +
      `Bereiche: 90 %, stationärer Block-Bootstrap über Tage (Blocklänge ${VB.blockLen}, ${VB.bootDraws} Ziehungen, beide Coins eines Tages zusammen). ` +
      `Haupttabellen: nur der erste Ausbruch je Tag und Kante. Delta aus der Kline (Taker-Kauf − Taker-Verkauf). ` +
      `„bleibt draußen" = keine Kerze des Zeitrahmens schließt binnen ${VB.windowMin} min wieder in der VA.`,
    '',
    '## Überblick: „bleibt draußen" erhöht vs. nicht erhöht (BTC+ETH, erster je Tag und Kante)',
    '',
    '| Zeitrahmen | VA | n erhöht | erhöht | n nicht | nicht erhöht | Unterschied |',
    '|---|---|---:|---|---:|---|---|',
  );
  for (const tf of VB.tfs)
    for (const v of VB.variants) {
      const s = S(tf, v);
      o.push(
        `| ${tf} min | ${v.toUpperCase()} | ${s.groups.elev!.n} | ${share(s.groups.elev!)} | ${s.groups.not!.n} | ${share(s.groups.not!)} | ${diff(s, 'elev-not:stays')} |`,
      );
    }
  o.push(
    '',
    '### Bei gleicher Kerzengröße (Drittel der Spanne/ATR): Unterschied erhöht − nicht erhöht',
    '',
  );
  o.push(
    '| Zeitrahmen | VA | Grenzen | Drittel 1 (klein) | Drittel 2 | Drittel 3 (groß) |',
    '|---|---|---|---|---|---|',
  );
  for (const tf of VB.tfs)
    for (const v of VB.variants) {
      const s = S(tf, v);
      const t = r.terciles[`${tf} ${v}`]!;
      o.push(
        `| ${tf} min | ${v.toUpperCase()} | ${nf(t[0])} / ${nf(t[1])} | ${[0, 1, 2].map((i) => `${diff(s, `s${i}elev-s${i}not:stays`)} (n ${s.groups[`s${i}elev`]!.n}/${s.groups[`s${i}not`]!.n})`).join(' | ')} |`,
      );
    }
  o.push('', '### Delta der Ausbruchskerze × erhöhtes Volumen (bleibt draußen)', '');
  o.push(
    '| Zeitrahmen | VA | erhöht · mit | erhöht · gegen | nicht · mit | nicht · gegen |',
    '|---|---|---|---|---|---|',
  );
  for (const tf of VB.tfs)
    for (const v of VB.variants) {
      const g = S(tf, v).groups;
      o.push(
        `| ${tf} min | ${v.toUpperCase()} | ${['elevWith', 'elevAgainst', 'notWith', 'notAgainst'].map((k) => `n ${g[k]!.n}: ${share(g[k]!)}`).join(' | ')} |`,
      );
    }

  o.push(...interpretation(r));

  for (const tf of VB.tfs)
    for (const v of VB.variants as readonly Variant[]) {
      const s = S(tf, v);
      const g = s.groups;
      o.push('', `## ${tf} min · ${VAR_LABEL[v]}`, '');
      o.push(
        '| Gruppe | n | Tage | bleibt draußen | Schluss draußen 15 / 30 / 60 min | Zeit draußen | Bewegung mit (ATR) Median (Q1–Q3) | dagegen (ATR) | Abstand Schluss–Kante (ATR, Median) | Kerzengröße (ATR, Median) | Vol.-Quotient (Median) |',
        '|---|---:|---:|---|---|---|---|---|---|---|---|',
      );
      const row = (k: string) => {
        const x = g[k]!;
        const hz = (['out15', 'out30', 'out60'] as const)
          .map((m) =>
            x.range[m] !== undefined ? `${pc(x.share[m])} ${rg(x.range[m])}` : pc(x.share[m]),
          )
          .join(' / ');
        const tm =
          x.range.time !== undefined ? `${pc(x.share.time)} ${rg(x.range.time)}` : pc(x.share.time);
        o.push(
          `| ${groupDefs([0, 0]).find((d) => d.key === k)!.label}${few(x)} | ${x.n} | ${x.days} | ${pc(x.share.stays)} % ${rg(x.range.stays)} | ${hz} | ${tm} | ${nf(x.mfe[1])} (${nf(x.mfe[0])}–${nf(x.mfe[2])}) | ${nf(x.mae[1])} (${nf(x.mae[0])}–${nf(x.mae[2])}) | ${nf(x.distMed)} | ${nf(x.sizeMed)} | ${nf(x.vrMed)} |`,
        );
      };
      ['all', 'elev', 'not', 'tier0', 'tier1', 'tier2', 'tier3'].forEach(row);
      o.push(
        '',
        `Unterschied erhöht − nicht erhöht: bleibt draußen ${diff(s, 'elev-not:stays')}; Schluss draußen 15 min ${diff(s, 'elev-not:out15')}, 30 min ${diff(s, 'elev-not:out30')}, 60 min ${diff(s, 'elev-not:out60')}; Zeit draußen ${diff(s, 'elev-not:time')}.`,
        '',
        '**Je Coin und Hälfte (bleibt draußen):**',
        '',
        '| Coins | Zeitraum | n erhöht | erhöht | n nicht | nicht erhöht | Unterschied |',
        '|---|---|---:|---|---:|---|---|',
      );
      for (const coins of ['BTCUSDT', 'ETHUSDT', 'beide'])
        for (const per of ['gesamt', 'H1', 'H2']) {
          const x = S(tf, v, coins, per);
          o.push(
            `| ${coins} | ${per} | ${x.groups.elev!.n} | ${share(x.groups.elev!)} | ${x.groups.not!.n} | ${share(x.groups.not!)} | ${diff(x, 'elev-not:stays')} |`,
          );
        }
      const t = r.terciles[`${tf} ${v}`]!;
      o.push(
        '',
        `**Kontrolle Kerzengröße** (Drittel der Spanne/ATR über alle ersten Ausbrüche beider Coins; Grenzen ${nf(t[0])} / ${nf(t[1])}):`,
        '',
        '| Drittel | n erhöht | erhöht | Abstand (ATR) erhöht | n nicht | nicht erhöht | Abstand (ATR) nicht | Unterschied |',
        '|---|---:|---|---|---:|---|---|---|',
      );
      for (let i = 0; i < 3; i++) {
        const a = g[`s${i}elev`]!;
        const b = g[`s${i}not`]!;
        o.push(
          `| ${i + 1} | ${a.n} | ${share(a)} | ${nf(a.distMed)} | ${b.n} | ${share(b)} | ${nf(b.distMed)} | ${diff(s, `s${i}elev-s${i}not:stays`)} |`,
        );
      }
      o.push(
        '',
        '**Gegenseite – Delta der Ausbruchskerze** (mit = in Ausbruchsrichtung, gegen = dagegen oder 0):',
        '',
        '| Gruppe | n | bleibt draußen | Abstand (ATR) | Kerzengröße (ATR) |',
        '|---|---:|---|---|---|',
      );
      for (const k of ['with', 'against', 'elevWith', 'elevAgainst', 'notWith', 'notAgainst']) {
        const x = g[k]!;
        o.push(
          `| ${groupDefs([0, 0]).find((d) => d.key === k)!.label} | ${x.n} | ${share(x)} | ${nf(x.distMed)} | ${nf(x.sizeMed)} |`,
        );
      }
      o.push(
        '',
        `Unterschiede: mit − gegen ${diff(s, 'with-against:stays')}; bei Delta mit: erhöht − nicht ${diff(s, 'elevWith-notWith:stays')}; bei Delta gegen: erhöht − nicht ${diff(s, 'elevAgainst-notAgainst:stays')}; bei erhöht: mit − gegen ${diff(s, 'elevWith-elevAgainst:stays')}; bei nicht erhöht: mit − gegen ${diff(s, 'notWith-notAgainst:stays')}.`,
        '',
        `**Wiederholungen** (zweiter und weitere Ausbruch desselben Tages an derselben Kante): erhöht n ${g.repElev!.n}: ${share(g.repElev!)}; nicht erhöht n ${g.repNot!.n}: ${share(g.repNot!)}; Unterschied ${diff(s, 'repElev-repNot:stays')}.`,
      );
    }
  o.push(
    '',
    '## Zählung und Ausfälle',
    '',
    '| Symbol · Zeitrahmen · VA | Tage mit VA | Ausbrüche | davon erste | Ausfälle |',
    '|---|---:|---:|---:|---|',
  );
  for (const [k, c] of Object.entries(r.counts))
    o.push(
      `| ${k} | ${c.vaDays} | ${c.breakouts} | ${c.first} | ${
        Object.entries(c.drops)
          .map(([a, b]) => `${a} ${b}`)
          .join(', ') || '–'
      } |`,
    );
  o.push(
    '',
    `Ausfälle: keine_volumenbasis = eine der ${VB.volLookback} Kerzen davor fehlt oder Median 0; keine_atr = unter ${VB.atrMinBars} Minuten in der ATR-Spanne; ` +
      `fenster_luecke = Minute im ${VB.windowMin}-min-Fenster fehlt; fenster_gesperrt = Fenster liefe in Tage ab 2026-09-01. ` +
      `Ausbrüche an Tagen mit VP-Tail-Markierung des Vortags (Labor, Tail-Verlust > 0,1 %), mitgezählt: ${r.tailEvents}. Laufzeit ${Math.round(r.seconds)} s.`,
    '',
    '## Vorbehalte',
    '',
    '- Beschreibend, keine Prüfung mit Fehlerkontrolle über die vielen Zellen; einzelne Bereiche ohne 0 sind bei dieser Zahl von Vergleichen zu erwarten.',
    '- Die Drittel-Grenzen der Kerzengröße sind über die ganze Stichprobe bestimmt (Beschreibung, keine Vorhersageregel).',
    '- „Bleibt draußen" hängt mechanisch am Abstand des Schlusses zur Kante; Spalte „Abstand" beachten.',
    '- Die Entwicklung wurde für Reaktionen an VAH/VAL schon im Labor benutzt (va-edge-*) – das ist keine frische Stichprobe.',
    '- „Bleibt draußen" prüft nur die Rückkehr in die VA; ein Schluss, der ohne Schluss innerhalb auf die andere Seite durchschlägt, zählt als draußen (praktisch bedeutungslos). „Schluss draußen" und „Zeit draußen" prüfen die Seite.',
    '- Ausbrüche an Tagen mit VP-Tail-Markierung des Vortags sind mitgezählt, ohne Gegenprobe ohne sie.',
    '- Viele erste Ausbrüche liegen kurz nach 00:00 UTC (Scharfschalten am selben Tag); eine Aufteilung nach Tageszeit gibt es nicht.',
    '',
  );
  return o.join('\n');
}

/** Kennzahlen zur Einordnung je Zeitrahmen und Variante (nur erste Ausbrüche beider Coins). */
export function contextOf(events: readonly VbEvent[]): RunResult['context'] {
  const out: RunResult['context'] = {};
  for (const tf of VB.tfs)
    for (const v of VB.variants) {
      const es = events.filter((e) => e.tf === tf && e.variant === v && e.rep === 0);
      out[`${tf} ${v}`] = {
        corrLogVolSize: corr(
          es.map((e) => Math.log(e.volRatio)),
          es.map((e) => Math.log(e.sizeAtr)),
        ),
        shareElevated: es.length ? es.filter(isElevated).length / es.length : NaN,
      };
    }
  return out;
}

/** Lesehilfe (Review 1, W1–W3, H1, H2): was die Zahlen hergeben und was nicht. */
function interpretation(r: RunResult): string[] {
  const S = (tf: number, v: string, per = 'gesamt') => r.slices[`${tf} ${v} beide ${per}`]!;
  const all = VB.tfs.flatMap((tf) => VB.variants.map((v) => [tf, v] as const));
  const lbl = (tf: number, v: string) => `${tf} min ${v.toUpperCase()}`;
  const list = (f: (tf: number, v: string) => string) =>
    all.map(([tf, v]) => `${lbl(tf, v)} ${f(tf, v)}`).join('; ');
  const ctx = (tf: number, v: string) => r.context[`${tf} ${v}`]!;
  const st = (g: GroupStat) => `${pc(g.share.stays)} %`;
  const dv = (tf: number, v: string, per: string) =>
    pp(S(tf, v, per).diffs['elev-not:stays']!.value);
  return [
    '',
    '## Einordnung (Lesehilfe)',
    '',
    `- **Volumen und Kerzengröße sind kaum zu trennen.** Korrelation log(Vol.-Quotient) zu log(Spanne/ATR) der ersten Ausbrüche: ${list((tf, v) => nf(ctx(tf, v).corrLogVolSize))}. ` +
      `Große, volumenstarke Ausbruchskerzen mit weitem Schluss jenseits der Kante bleiben häufiger draußen (oberes Drittel der Kerzengröße, erhöht: ${list((tf, v) => st(S(tf, v).groups.s2elev!))}), ` +
      'doch auch von ihnen kehren die meisten binnen 60 min in die VA zurück.',
    '- **Ob Volumen über die Kerzengröße hinaus etwas sagt, ist nur für kleine und mittlere Kerzen prüfbar** – im oberen Drittel gibt es fast keine nicht erhöhten Ausbrüche. ' +
      'Dort ist kein zusätzlicher Vorteil zu sehen; die Bereiche sind aber breit (etwa ± 5 bis 8 pp), ein Effekt von wenigen pp ist damit nicht ausgeschlossen. ' +
      'Für große Kerzen gibt es keine Vergleichsgruppe.',
    `- **„Erhöht" (≥ 1,5) trennt kaum:** Anteil erhöht unter den ersten Ausbrüchen ${list((tf, v) => `${pc(ctx(tf, v).shareElevated)} %`)}. ` +
      `Bei 1 min ist die Stufe 1,5–2,5 nicht besser als „nicht erhöht" (${VB.variants.map((v) => `${v.toUpperCase()} ${st(S(1, v).groups.tier2!)} gegen ${st(S(1, v).groups.not!)}`).join('; ')}); ` +
      `der Rohvorteil liegt in der Stufe ≥ 2,5 (${list((tf, v) => st(S(tf, v).groups.tier3!))}), also bei den großen Kerzen.`,
    `- **Zeitliche Stabilität:** Unterschied erhöht − nicht erhöht (bleibt draußen) in Hälfte 1 / Hälfte 2: ${list((tf, v) => `${dv(tf, v, 'H1')} / ${dv(tf, v, 'H2')} pp`)}. ` +
      'Bei 1 min ist der Rohvorteil im Wesentlichen ein Befund der zweiten Hälfte, bei 5 min ist er über beide Hälften ähnlich.',
    `- **Zeitrahmen nicht direkt vergleichbar:** „bleibt draußen" prüft bei 1 min ${VB.windowMin} Schlüsse, bei 5 min ${VB.windowMin / 5}; ein Teil des Unterschieds der Grundraten ist mechanisch. ` +
      'Zwischen den Zeitrahmen vergleichbar sind „Schluss draußen nach 60 min" und „Zeit draußen" (beide aus 1-min-Schlüssen).',
    '- **Gegenseite nur grob:** gemessen wird nur das Vorzeichen des Deltas *der Ausbruchskerze*; „gegen" ist selten und geht mit kleineren Kerzen und geringerem Abstand einher. ' +
      'Wie die Gegenseite *danach* reagiert (Delta der folgenden Kerzen, Delta im Verhältnis zum Volumen), beantwortet diese Auswertung nicht.',
  ];
}

// ------------------------------------------------------------------------------------------- Lauf

function gitHead(): string {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: fileURLToPath(new URL('.', import.meta.url)),
      encoding: 'utf8',
    }).trim();
  } catch {
    return 'unbekannt';
  }
}

export function run(o: { researchDir: string; outDir: string }): RunResult {
  const t0 = Date.now();
  assertDevRange(VB.from, VB.to);
  const from = parseDay(VB.from);
  const to = parseDay(VB.to);
  // Labor-Lader ohne Öffnung: liest nie Tage ab 2026-09-01
  const { data } = loadLabData({
    researchDir: o.researchDir,
    symbols: VB.symbols,
    unlocked: false,
  });
  const series = new Map<string, MinuteSeries>();
  const vas = new Map<string, Map<number, DayVa>>();
  for (const sym of VB.symbols) {
    series.set(sym, seriesOf(data, sym, to));
    vas.set(sym, vaByDay(data, sym, from, to));
  }
  const ex = extract(series, vas, from, to);
  series.clear();
  const half = parseDay(VB.halfFrom);
  const periods: [string, number, number][] = [
    ['gesamt', from, to],
    ['H1', from, half - 1],
    ['H2', half, to],
  ];
  const terciles: RunResult['terciles'] = {};
  const slices: RunResult['slices'] = {};
  for (const tf of VB.tfs)
    for (const v of VB.variants) {
      const evs = ex.events.filter((e) => e.tf === tf && e.variant === v);
      const t = tercileBounds(evs.filter((e) => e.rep === 0).map((e) => e.sizeAtr));
      terciles[`${tf} ${v}`] = t;
      for (const coins of ['BTCUSDT', 'ETHUSDT', 'beide']) {
        const ce = coins === 'beide' ? evs : evs.filter((e) => e.sym === coins);
        for (const [per, a, b] of periods)
          slices[`${tf} ${v} ${coins} ${per}`] = sliceStats(ce, a, b, t);
      }
    }
  const r: RunResult = {
    constants: VB,
    commit: gitHead(),
    from: VB.from,
    to: VB.to,
    counts: ex.counts,
    terciles,
    slices,
    tailEvents: ex.events.filter((e) => e.tail).length,
    context: contextOf(ex.events),
    seconds: (Date.now() - t0) / 1000,
  };
  mkdirSync(o.outDir, { recursive: true });
  writeFileSync(join(o.outDir, 'va-breakout.md'), renderReport(r));
  writeFileSync(join(o.outDir, 'va-breakout.json'), JSON.stringify(r, null, 1));
  const keys = [
    'sym',
    'tf',
    'variant',
    'day',
    'tClose',
    'edge',
    'dir',
    'vah',
    'val',
    'atr',
    'rep',
    'tail',
    'volRatio',
    'deltaWith',
    'sizeAtr',
    'distAtr',
    'outAt',
    'staysOut',
    'timeOut',
    'mfeAtr',
    'maeAtr',
  ] as const;
  writeFileSync(
    join(o.outDir, 'va-breakout-events.json'),
    JSON.stringify({
      keys,
      rows: ex.events.map((e) =>
        keys.map((k) =>
          k === 'day'
            ? formatDay(e.day)
            : k === 'tClose'
              ? new Date(e.tClose).toISOString()
              : k === 'dir'
                ? e.edge === 'up'
                  ? 1
                  : -1
                : e[k],
        ),
      ),
    }),
  );
  return r;
}

function main(argv: string[]): void {
  const { values: v } = parseArgs({
    args: argv,
    options: { out: { type: 'string' }, research: { type: 'string' } },
    strict: true,
  });
  if (!v.out) throw new Error('--out DIR fehlt');
  const r = run({ researchDir: v.research ?? defaultResearchDir(), outDir: v.out });
  process.stdout.write(`fertig in ${Math.round(r.seconds)} s → ${join(v.out, 'va-breakout.md')}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
