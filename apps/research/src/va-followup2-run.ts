// VA-Ausbruch – „echte Rückkehr", Placebo und Treffer-Skizze: Laden, Kennzahlen, Bericht (Rechenkern va-followup2.ts;
// docs/KONZEPT-DAILY-BIAS.md §18 Teil B). Nur auf dem Mac, nur lesend, Labor-Lader ohne Öffnung (Tage ab 2026-09-01 nie).
// Beschreibend, kein Labor-Versuch.
//
//   node apps/research/src/va-followup2-run.ts --out DIR [--research DIR]
import { parseDay } from '@orderflow/core';
import { mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadLabData } from './lab/store.ts';
import { defaultResearchDir } from './paths.ts';
import {
  bootIndices,
  bootRatios,
  detectBreakouts,
  quantile,
  VB,
  type Interval,
  type MinuteSeries,
  type Variant,
  type VbEvent,
} from './va-breakout.ts';
import {
  assertDevRange,
  nf,
  pc,
  pp,
  rg,
  seriesOf,
  vaByDay,
  type DayVa,
} from './va-breakout-run.ts';
import { COND_KEYS, followUp, type FuRecord } from './va-followup.ts';
import {
  followUp2,
  placeboBands,
  VF2,
  type F2Rec,
  type Kind,
  type TrigKind,
} from './va-followup2.ts';

export const NOTICE_FU2 =
  'erkundende Auswertung auf dem Entwicklungszeitraum, nicht bestätigt; 1 min/5 min und BTC/ETH sind keine unabhängigen Bestätigungen; VP- und TPO-VA überlappen stark; die Treffer-Skizze ist grob und ohne Kosten';

interface Rec {
  r: F2Rec;
  /** bedingte Rennen des ersten Laufs (va-followup, 24 h) an demselben Band */
  fu: FuRecord | null;
}

export function extract2(
  series: ReadonlyMap<string, MinuteSeries>,
  vas: ReadonlyMap<string, Map<number, DayVa>>,
  from: number,
  to: number,
): { recs: Rec[]; counts: Record<string, Record<string, number>> } {
  const recs: Rec[] = [];
  const counts: Record<string, Record<string, number>> = {};
  for (const sym of VB.symbols)
    for (const tf of VB.tfs)
      for (const variant of VB.variants as readonly Variant[]) {
        const s = series.get(sym)!;
        for (let d = from; d <= to; d++) {
          const dv = vas.get(sym)?.get(d) ?? null;
          const pv = vas.get(sym)?.get(d - 1) ?? null;
          for (const band of placeboBands(dv?.[variant] ?? null, pv?.[variant] ?? null)) {
            const c = (counts[`${sym} ${tf} ${variant} ${band.kind}`] ??= {});
            const poc0 = band.kind === 'p1' ? pv!.poc[variant] : dv!.poc[variant];
            const poc = poc0 === null ? null : poc0 + band.shift;
            for (const b of detectBreakouts(s, d, band.va, tf)) {
              if (b.rep !== 0) continue;
              c.e1 = (c.e1 ?? 0) + 1;
              const r = followUp2(s, b, band.va, tf, { sym, variant, kind: band.kind });
              if (typeof r === 'string') {
                c[r] = (c[r] ?? 0) + 1;
                continue;
              }
              const fu = followUp(s, b, band.va, tf, { sym, variant, tail: false, poc }, '24h');
              recs.push({ r, fu: typeof fu === 'string' ? null : fu });
            }
          }
        }
      }
  return { recs, counts };
}

// ------------------------------------------------------------------------------------------- Kennzahlen

const ev = (x: VbEvent | string | null | undefined): VbEvent | null =>
  x && typeof x === 'object' ? x : null;

interface QDef {
  key: string;
  den: (x: Rec) => boolean;
  num: (x: Rec) => number;
}

function qDefs(): QDef[] {
  const q: QDef[] = [];
  const add = (key: string, den: QDef['den'], num: QDef['num']) => q.push({ key, den, num });
  for (const K of VF2.kinds as readonly Kind[]) {
    const isK = (x: Rec) => x.r.kind === K;
    add(
      `E1stays_${K}`,
      (x) => isK(x) && !!ev(x.r.e1),
      (x) => +ev(x.r.e1)!.staysOut,
    );
    for (const V of VF2.triggers as readonly TrigKind[]) {
      const t = (x: Rec) => x.r.trig[V];
      add(`${V}_reach_${K}`, isK, (x) => +!!t(x));
      const rr = (x: Rec) => isK(x) && !!t(x)?.race && t(x)!.race!.res !== null;
      add(`${V}_raw_${K}`, rr, (x) => t(x)!.race!.res!);
      add(`${V}_p0_${K}`, rr, (x) => t(x)!.race!.p0);
      add(`${V}_ex_${K}`, rr, (x) => t(x)!.race!.res! - t(x)!.race!.p0);
      add(
        `${V}_B_${K}`,
        (x) => isK(x) && !!t(x) && !t(x)!.fail,
        (x) => +(t(x)!.b !== null),
      );
      add(
        `${V}_Bstays_${K}`,
        (x) => isK(x) && !!ev(t(x)?.bEval),
        (x) => +ev(t(x)!.bEval)!.staysOut,
      );
      add(
        `${V}_BstaysC_${K}`,
        (x) => isK(x) && !!ev(t(x)?.bEval) && t(x)!.again === true,
        (x) => +ev(t(x)!.bEval)!.staysOut,
      );
      add(
        `${V}_E1staysC_${K}`,
        (x) => isK(x) && !!ev(x.r.e1) && !!t(x),
        (x) => +ev(x.r.e1)!.staysOut,
      );
      VF2.tradeK.forEach((k, j) => {
        const lr = (x: Rec) => isK(x) && t(x)?.L?.[j] !== undefined && t(x)!.L![j] !== null;
        add(`${V}_L${k}_${K}`, lr, (x) => t(x)!.L![j]!);
        if (V === 'T') {
          const sr = (x: Rec) => isK(x) && t(x)?.S?.[j] !== undefined && t(x)!.S![j] !== null;
          add(`T_S${k}_${K}`, sr, (x) => t(x)!.S![j]!);
        }
      });
    }
    for (const c of COND_KEYS) {
      const cc = (x: Rec) => {
        const s2 = x.fu?.s2;
        if (!s2 || typeof s2 !== 'object') return null;
        const y = s2.cond[c];
        return y.state === 'race' && y.res !== null ? y : null;
      };
      add(
        `${c}_raw_${K}`,
        (x) => isK(x) && !!cc(x),
        (x) => cc(x)!.res!,
      );
      add(
        `${c}_p0_${K}`,
        (x) => isK(x) && !!cc(x),
        (x) => cc(x)!.p0,
      );
      add(
        `${c}_ex_${K}`,
        (x) => isK(x) && !!cc(x),
        (x) => cc(x)!.res! - cc(x)!.p0,
      );
    }
  }
  return q;
}

function diffDefs(): [string, string][] {
  const d: [string, string][] = [];
  const exs = [
    'T_ex',
    'Z_ex',
    ...COND_KEYS.map((c) => `${c}_ex`),
    ...VF2.tradeK.flatMap((k) => [`T_L${k}`, `Z_L${k}`, `T_S${k}`]),
    'T_Bstays',
    'Z_Bstays',
  ];
  for (const e of exs) d.push([`${e}_echt`, `${e}_p1`], [`${e}_echt`, `${e}_p2`]);
  for (const V of VF2.triggers) {
    d.push([`${V}_Bstays_echt`, 'E1stays_echt'], [`${V}_BstaysC_echt`, `${V}_E1staysC_echt`]);
  }
  return d;
}

const SUB_PREFIX = [
  'T_ex',
  'Z_ex',
  'T_raw',
  'T_p0',
  'Z_raw',
  'Z_p0',
  'd50_ex',
  'T_L3',
  'Z_L3',
  'T_S3',
  'T_L6',
  'Z_L6',
  'T_S6',
  'T_Bstays',
  'Z_Bstays',
  'E1stays',
];
const inSub = (k: string) => SUB_PREFIX.some((p) => k.startsWith(p + '_'));

export interface QStat {
  n: number;
  value: number;
  range: Interval | null;
  few: boolean;
}
export interface Slice2 {
  q: Record<string, QStat>;
  diffs: Record<string, { value: number; range: Interval | null; few: boolean }>;
  dist?: Record<string, [number, number, number] | null>;
}

const q3 = (xs: number[]): [number, number, number] | null => {
  if (!xs.length) return null;
  const s = Float64Array.from(xs).sort();
  return [quantile(s, 0.25), quantile(s, 0.5), quantile(s, 0.75)];
};
const idxCache = new Map<number, Int32Array>();

export function slice2(recs: readonly Rec[], from: number, to: number, full: boolean): Slice2 {
  const defs = qDefs().filter((d) => full || inSub(d.key));
  const nDays = to - from + 1;
  const rows = Array.from({ length: nDays }, () => new Float64Array(defs.length * 2));
  const n = new Array<number>(defs.length).fill(0);
  const sum = new Array<number>(defs.length).fill(0);
  const rs = recs.filter((x) => x.r.day >= from && x.r.day <= to);
  for (const x of rs)
    defs.forEach((d, j) => {
      if (!d.den(x)) return;
      const v = d.num(x);
      rows[x.r.day - from]![2 * j]! += v;
      rows[x.r.day - from]![2 * j + 1]! += 1;
      n[j]!++;
      sum[j]! += v;
    });
  let idx = idxCache.get(nDays);
  if (!idx) idxCache.set(nDays, (idx = bootIndices(nDays)));
  const qi = (k: string) => defs.findIndex((d) => d.key === k);
  const diffs = diffDefs().filter(([a, b]) => qi(a) >= 0 && qi(b) >= 0);
  const iv = bootRatios(rows, idx, [
    ...defs.map((_, j) => ({ ratio: j })),
    ...diffs.map(([a, b]) => ({ diff: [qi(a), qi(b)] as [number, number] })),
  ]);
  const out: Slice2 = { q: {}, diffs: {} };
  defs.forEach((d, j) => {
    out.q[d.key] = {
      n: n[j]!,
      value: n[j] ? sum[j]! / n[j]! : NaN,
      range: iv[j] ?? null,
      few: n[j]! < VB.minGroup,
    };
  });
  diffs.forEach(([a, b], j) => {
    out.diffs[`${a}-${b}`] = {
      value: out.q[a]!.value - out.q[b]!.value,
      range: iv[defs.length + j] ?? null,
      few: out.q[a]!.few || out.q[b]!.few,
    };
  });
  if (full) {
    const echt = rs.filter((x) => x.r.kind === 'echt');
    const e1 = echt.map((x) => ev(x.r.e1)).filter((x): x is VbEvent => !!x);
    out.dist = { e1Mfe: q3(e1.map((e) => e.mfeAtr)), e1Mae: q3(e1.map((e) => e.maeAtr)) };
    for (const V of VF2.triggers) {
      const b = echt.map((x) => ev(x.r.trig[V]?.bEval)).filter((x): x is VbEvent => !!x);
      const e1c = echt
        .filter((x) => !!x.r.trig[V])
        .map((x) => ev(x.r.e1))
        .filter((x): x is VbEvent => !!x);
      out.dist[`${V}_bMfe`] = q3(b.map((e) => e.mfeAtr));
      out.dist[`${V}_bMae`] = q3(b.map((e) => e.maeAtr));
      out.dist[`${V}_e1cMfe`] = q3(e1c.map((e) => e.mfeAtr));
      out.dist[`${V}_e1cMae`] = q3(e1c.map((e) => e.maeAtr));
    }
  }
  return out;
}

// ------------------------------------------------------------------------------------------- Bericht

export interface F2Result {
  constants: { VB: typeof VB; VF2: typeof VF2 };
  commit: string;
  from: string;
  to: string;
  counts: Record<string, Record<string, number>>;
  slices: Record<string, Slice2>;
  seconds: number;
}

const key = (tf: number, v: string, coins = 'beide', per = 'gesamt', dir = 'alle') =>
  `${tf} ${v} ${coins} ${per} ${dir}`;
const WARN = ' ⚠ zu wenige Fälle';
const sh = (x: QStat | undefined) => (x && Number.isFinite(x.value) ? `${pc(x.value)} %` : '–');
const shr = (x: QStat | undefined) =>
  x ? `${pc(x.value)} % ${rg(x.range)} (n ${x.n})${x.few ? WARN : ''}` : '–';
const ex = (x: QStat | undefined) =>
  x ? `${pp(x.value)} pp ${rg(x.range, pp)}${x.few ? WARN : ''}` : '–';
const df = (s: Slice2, k: string) => {
  const d = s.diffs[k];
  return d ? `${pp(d.value)} pp ${rg(d.range, pp)}${d.few ? WARN : ''}` : '–';
};
const qd = (x: [number, number, number] | null | undefined) =>
  x ? `${nf(x[1])} (${nf(x[0])}–${nf(x[2])})` : '–';
const TV: Record<TrigKind, string> = {
  T: 'T (25-%-Marke berührt)',
  Z: 'Z (3 × 5 min bzw. 15 × 1 min innen)',
};
const CL: Record<string, string> = { d25: '25 %', d50: '50 % (Mitte)', d75: '75 %', poc: 'POC' };

export function render2(r: F2Result): string {
  const o: string[] = [];
  const M = (tf: number, v: string) => r.slices[key(tf, v)]!;
  const tv = VB.tfs.flatMap((tf) => VB.variants.map((v) => [tf, v] as const));
  const lbl = (tf: number, v: string) => `${tf} min ${v.toUpperCase()}`;
  o.push(
    '# VA-Ausbruch – „echte Rückkehr", Placebo und Treffer-Skizze (beschreibend)',
    '',
    `> **Hinweis:** ${NOTICE_FU2}.`,
    '',
    `Zeitraum ${r.from} … ${r.to} (Entwicklung; Tage ab 2026-09-01 gesperrt). Bericht erzeugt mit \`${r.commit}\` (Konstanten-Commit: docs §18). ` +
      'E1 = erster Ausbruch je Tag und Kante wie `va-breakout`. Echte Rückkehr ab Schluss von E1 binnen 24 h: **T** = Berührung der 25-%-Marke (ein Viertel der VA-Breite eingedrungen), **Z** = 3 aufeinanderfolgende 5-min- bzw. 15 aufeinanderfolgende 1-min-Schlüsse innerhalb der VA. ' +
      'Ab dem Schluss der auslösenden Minute bzw. Kerze (tatsächlicher Kurs): Berührungsrennen Ausbruchskante gegen Gegenkante mit p₀ = Abstand zur Gegenkante ÷ VA-Breite; erneuter Schluss jenseits der Ausbruchskante (B) und dessen Kennzahlen wie `va-breakout`. ' +
      'Placebo: **P1** = VA von vor zwei Tagen, **P2** = Band gleicher Breite um ± eine VA-Breite verschoben (beide Richtungen zusammen); dieselbe Rechnung inklusive Erkennung von E1 am Placebo-Band. ' +
      'Bereiche 90 %, Block-Bootstrap über Tage; „echt − Placebo" gepaart über dieselben Ziehungen.',
    '',
    '## 1. Rennen ab echter Rückkehr: Ausbruchskante oder Gegenkante zuerst?',
    '',
    '| Zeitrahmen · VA | Rückkehr | erreicht | n | Ausbruchskante zuerst | p₀ | Überschuss echt | Überschuss P1 | Überschuss P2 | echt − P1 | echt − P2 |',
    '|---|---|---|---:|---|---|---|---|---|---|---|',
  );
  for (const [tf, v] of tv)
    for (const V of VF2.triggers) {
      const m = M(tf, v);
      o.push(
        `| ${lbl(tf, v)} | ${TV[V]} | ${sh(m.q[`${V}_reach_echt`])} | ${m.q[`${V}_raw_echt`]!.n} | ${sh(m.q[`${V}_raw_echt`])} | ${sh(m.q[`${V}_p0_echt`])} | ${ex(m.q[`${V}_ex_echt`])} | ${ex(m.q[`${V}_ex_p1`])} | ${ex(m.q[`${V}_ex_p2`])} | ${df(m, `${V}_ex_echt-${V}_ex_p1`)} | ${df(m, `${V}_ex_echt-${V}_ex_p2`)} |`,
      );
    }
  o.push(
    '',
    '## 2. Bedingte Rennen des ersten Laufs (va-followup, ab Rückkehr per Schluss): echte VA gegen Placebo',
    '',
    '| Zeitrahmen · VA | Marke | n echt | Überschuss echt | Überschuss P1 | Überschuss P2 | echt − P1 | echt − P2 |',
    '|---|---|---:|---|---|---|---|---|',
  );
  for (const [tf, v] of tv)
    for (const c of COND_KEYS) {
      const m = M(tf, v);
      o.push(
        `| ${lbl(tf, v)} | ${CL[c]} | ${m.q[`${c}_ex_echt`]!.n} | ${ex(m.q[`${c}_ex_echt`])} | ${ex(m.q[`${c}_ex_p1`])} | ${ex(m.q[`${c}_ex_p2`])} | ${df(m, `${c}_ex_echt-${c}_ex_p1`)} | ${df(m, `${c}_ex_echt-${c}_ex_p2`)} |`,
      );
    }
  o.push(
    '',
    '## 3. Erneuter Ausbruch nach echter Rückkehr gegen den ersten Ausbruch (bleibt 60 min draußen; Weite in 1-min-ATR, 60 min)',
    '',
    'Fair: B gegen **alle** ersten Ausbrüche (ohne Auswahl auf Rückkehrer) sowie gleich bedingt (B kehrt selbst echt zurück gegen E1 mit echter Rückkehr).',
    '',
    '| Zeitrahmen · VA | Rückkehr | B folgt | B bleibt draußen | alle E1 | B − alle E1 | B gleich bedingt | E1 gleich bedingt | Unterschied | Weite mit / gegen B | Weite mit / gegen alle E1 | Weite mit / gegen E1 bedingt | B bleibt draußen Placebo P2 |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|',
  );
  for (const [tf, v] of tv)
    for (const V of VF2.triggers) {
      const m = M(tf, v);
      const d = m.dist!;
      o.push(
        `| ${lbl(tf, v)} | ${V} | ${sh(m.q[`${V}_B_echt`])} | ${shr(m.q[`${V}_Bstays_echt`])} | ${sh(m.q.E1stays_echt)} | ${df(m, `${V}_Bstays_echt-E1stays_echt`)} | ${shr(m.q[`${V}_BstaysC_echt`])} | ${sh(m.q[`${V}_E1staysC_echt`])} | ${df(m, `${V}_BstaysC_echt-${V}_E1staysC_echt`)} | ${qd(d[`${V}_bMfe`])} / ${qd(d[`${V}_bMae`])} | ${qd(d.e1Mfe)} / ${qd(d.e1Mae)} | ${qd(d[`${V}_e1cMfe`])} / ${qd(d[`${V}_e1cMae`])} | ${sh(m.q[`${V}_Bstays_p2`])} |`,
      );
    }
  o.push(
    '',
    '## 4. Grobe Treffer-Skizze (ohne Kosten): Ziel zuerst bei symmetrischem Ziel/Stopp ± k · 1-min-ATR, Zufall 50 %',
    '',
    '**L** = Einstieg beim Schluss von B (erneuter Schluss jenseits nach echter Rückkehr) in Ausbruchsrichtung. **S** = Einstieg am Startkurs von T (25-%-Marke) Richtung Gegenkante. Offene Fälle (24 h) nicht gewertet.',
    '',
    '| Zeitrahmen · VA | Idee | k | echt beide Richtungen | aufwärts-Ausbrüche | abwärts-Ausbrüche | Placebo P2 | echt − P2 |',
    '|---|---|---|---|---|---|---|---|',
  );
  for (const [tf, v] of tv)
    for (const [idea, base] of [
      ['L nach T', 'T_L'],
      ['L nach Z', 'Z_L'],
      ['S ab T', 'T_S'],
    ] as const)
      for (const k of VF2.tradeK) {
        const q = `${base}${k}`;
        const m = M(tf, v);
        o.push(
          `| ${lbl(tf, v)} | ${idea} | ${k} | ${shr(m.q[`${q}_echt`])} | ${shr(r.slices[key(tf, v, 'beide', 'gesamt', 'up')]!.q[`${q}_echt`])} | ${shr(r.slices[key(tf, v, 'beide', 'gesamt', 'down')]!.q[`${q}_echt`])} | ${sh(m.q[`${q}_p2`])} | ${df(m, `${q}_echt-${q}_p2`)} |`,
        );
      }
  o.push(
    '',
    '**Gesamtaussage: kein verwertbarer Vorteil.** Das einzige Muster mit durchgehend gleichem Vorzeichen: **S ab T** liegt in allen 8 Zellen über dem Placebo P2 (+2,5 bis +6,5 pp) – am Placebo-Band liegt S selbst bei ≈ 47 %, „Zufall 50 %" gilt also nur näherungsweise, der fairere Bezug ist echt − Placebo. **L nach Z bei k = 6** liegt in allen 4 Zellen 3,7–6,1 pp unter dem Placebo und unter 50 % (46–48 %; L nach T bei k = 6 ähnlich, aber uneinheitlich): Long nach erneutem Ausbruch mit weitem Ziel ist eher schlechter als Zufall. Ein Handelsvorteil folgt daraus nicht: die absolute Quote liegt höchstens bei ≈ 53 %; nach Kosten wären grob deutlich über 55 % nötig (grobe Einordnung, nicht aus diesem Lauf gerechnet).',
  );
  o.push(
    '',
    '## 5. Stabilität (echt): Coins und Hälften',
    '',
    '| Zeitrahmen · VA | Scheibe | Überschuss T | Überschuss Z | T: echt − P2 | L3 nach T | L3 nach Z | S3 ab T | B(T) bleibt draußen / alle E1 |',
    '|---|---|---|---|---|---|---|---|---|',
  );
  for (const [tf, v] of tv)
    for (const coins of ['beide', 'BTCUSDT', 'ETHUSDT'])
      for (const per of ['gesamt', 'H1', 'H2']) {
        const m = r.slices[key(tf, v, coins, per)]!;
        o.push(
          `| ${lbl(tf, v)} | ${coins} ${per} | ${ex(m.q.T_ex_echt)} | ${ex(m.q.Z_ex_echt)} | ${df(m, 'T_ex_echt-T_ex_p2')} | ${shr(m.q.T_L3_echt)} | ${shr(m.q.Z_L3_echt)} | ${shr(m.q.T_S3_echt)} | ${sh(m.q.T_Bstays_echt)} / ${sh(m.q.E1stays_echt)} |`,
        );
      }
  o.push(
    '',
    '## Zählung',
    '',
    '| Symbol · Zeitrahmen · VA · Band | erste Ausbrüche und Ausfälle |',
    '|---|---|',
  );
  for (const [k, c] of Object.entries(r.counts))
    o.push(
      `| ${k} | ${Object.entries(c)
        .map(([a, b]) => `${a} ${b}`)
        .join(', ')} |`,
    );
  o.push(
    '',
    `Laufzeit ${Math.round(r.seconds)} s.`,
    '',
    '## Vorbehalte',
    '',
    '- Beschreibend, sehr viele Zellen, keine Fehlerkontrolle; einzelne Bereiche ohne 0 sind zu erwarten.',
    '- Die Treffer-Skizze ist keine Strategie: keine Kosten, keine Slippage, Einstieg exakt am Schluss, Ziel/Stopp per Minuten-Hoch/-Tief (beides in einer Minute = ½). Ein symmetrisches Ziel/Stopp hat ohne Vorteil 50 %.',
    '- Placebo P2 liegt eine VA-Breite neben der echten VA; seine „Kanten" sind beliebige Preise. P1 ist eine echte, aber veraltete VA und überlappt oft mit der aktuellen.',
    '- Das 24-h-Fenster nutzt die VA des E1-Tages auch am Folgetag.',
    '- Die Entwicklung ist für VAH/VAL schon mehrfach benutzt (Labor va-edge-*, va-breakout, va-followup).',
    '',
  );
  return o.join('\n');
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

export function run2(o: { researchDir: string; outDir: string }): F2Result {
  const t0 = Date.now();
  assertDevRange(VB.from, VB.to);
  const from = parseDay(VB.from);
  const to = parseDay(VB.to);
  const { data } = loadLabData({
    researchDir: o.researchDir,
    symbols: VB.symbols,
    unlocked: false,
  });
  const series = new Map<string, MinuteSeries>();
  const vas = new Map<string, Map<number, DayVa>>();
  for (const sym of VB.symbols) {
    series.set(sym, seriesOf(data, sym, to));
    // ein Tag mehr Vorlauf für P1 (VA von vor zwei Tagen); liegt in der Aufwärmzeit, nur als Ort benutzt
    vas.set(sym, vaByDay(data, sym, from - 1, to));
  }
  const ex = extract2(series, vas, from, to);
  series.clear();
  const half = parseDay(VB.halfFrom);
  const periods: [string, number, number][] = [
    ['gesamt', from, to],
    ['H1', from, half - 1],
    ['H2', half, to],
  ];
  const slices: F2Result['slices'] = {};
  for (const tf of VB.tfs)
    for (const v of VB.variants) {
      const rs = ex.recs.filter((x) => x.r.tf === tf && x.r.variant === v);
      for (const coins of ['beide', 'BTCUSDT', 'ETHUSDT']) {
        const cr = coins === 'beide' ? rs : rs.filter((x) => x.r.sym === coins);
        for (const [per, a, b] of periods)
          slices[key(tf, v, coins, per)] = slice2(cr, a, b, coins === 'beide' && per === 'gesamt');
      }
      for (const dir of ['up', 'down'] as const)
        slices[key(tf, v, 'beide', 'gesamt', dir)] = slice2(
          rs.filter((x) => x.r.edge === dir),
          from,
          to,
          false,
        );
    }
  const r: F2Result = {
    constants: { VB, VF2 },
    commit: gitHead(),
    from: VB.from,
    to: VB.to,
    counts: ex.counts,
    slices,
    seconds: (Date.now() - t0) / 1000,
  };
  mkdirSync(o.outDir, { recursive: true });
  writeFileSync(join(o.outDir, 'va-followup2.md'), render2(r));
  writeFileSync(join(o.outDir, 'va-followup2.json'), JSON.stringify(r, null, 1));
  return r;
}

function main(argv: string[]): void {
  const { values: v } = parseArgs({
    args: argv,
    options: { out: { type: 'string' }, research: { type: 'string' } },
    strict: true,
  });
  if (!v.out) throw new Error('--out DIR fehlt');
  const r = run2({ researchDir: v.research ?? defaultResearchDir(), outDir: v.out });
  process.stdout.write(
    `fertig in ${Math.round(r.seconds)} s → ${join(v.out, 'va-followup2.md')}\n`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
