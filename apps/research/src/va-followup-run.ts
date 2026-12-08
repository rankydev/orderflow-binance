// VA-Ausbruch – Folgeverlauf: Laden, Kennzahlen, Bericht (Rechenkern va-followup.ts; docs/KONZEPT-DAILY-BIAS.md §18). Nur auf
// dem Mac, nur lesend: Forschungsbasis über den Labor-Lader ohne Öffnung (Tage ab 2026-09-01 werden nie gelesen).
// Beschreibend, kein Labor-Versuch, kein Eintrag in trials.jsonl.
//
//   node apps/research/src/va-followup-run.ts --out DIR [--research DIR]
//
// Schreibt DIR/va-followup.md (Bericht mit Szenariobaum), DIR/va-followup.json (Konstanten, Zählungen, Kennzahlen) und
// DIR/va-followup-events.json (je erstem Ausbruch und Fenster-Variante die Stufen, kompakt).
import { formatDay, parseDay } from '@orderflow/core';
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
import {
  COND_KEYS,
  followUp,
  VF,
  type CondKey,
  type FuRecord,
  type Stage2,
  type WindowKind,
} from './va-followup.ts';

export const NOTICE_FU =
  'erkundende Auswertung auf dem Entwicklungszeitraum, nicht bestätigt; 1 min/5 min und BTC/ETH sind keine unabhängigen Bestätigungen; VP- und TPO-VA überlappen stark';

// ------------------------------------------------------------------------------------------- Extraktion

export interface FuExtraction {
  records: FuRecord[];
  counts: Record<
    string,
    { first: number; drops: Record<string, number>; s2: Record<string, number> }
  >;
}

export function extractFu(
  series: ReadonlyMap<string, MinuteSeries>,
  vas: ReadonlyMap<string, Map<number, DayVa>>,
  from: number,
  to: number,
): FuExtraction {
  const records: FuRecord[] = [];
  const counts: FuExtraction['counts'] = {};
  for (const sym of VB.symbols)
    for (const tf of VB.tfs)
      for (const variant of VB.variants as readonly Variant[])
        for (const window of VF.windows as readonly WindowKind[]) {
          const s = series.get(sym)!;
          const k = {
            first: 0,
            drops: {} as Record<string, number>,
            s2: {} as Record<string, number>,
          };
          counts[`${sym} ${tf} ${variant} ${window}`] = k;
          for (let d = from; d <= to; d++) {
            const dv = vas.get(sym)?.get(d);
            const va = dv?.[variant];
            if (!dv || !va) continue;
            for (const b of detectBreakouts(s, d, va, tf)) {
              if (b.rep !== 0) continue;
              k.first++;
              const r = followUp(
                s,
                b,
                va,
                tf,
                { sym, variant, tail: variant === 'vp' && dv.tail, poc: dv.poc[variant] },
                window,
              );
              if (typeof r === 'string') {
                k.drops[r] = (k.drops[r] ?? 0) + 1;
                continue;
              }
              if (typeof r.s2 === 'string') k.s2[r.s2] = (k.s2[r.s2] ?? 0) + 1;
              records.push(r);
            }
          }
        }
  return { records, counts };
}

// ------------------------------------------------------------------------------------------- Kennzahlen

const s2 = (r: FuRecord): Stage2 | null => (r.s2 && typeof r.s2 === 'object' ? r.s2 : null);
const ev = (x: VbEvent | string | null): VbEvent | null => (x && typeof x === 'object' ? x : null);
const volHi = (r: FuRecord) => r.volRatio >= VF.volHigh;
const quick = (r: FuRecord) => r.s1.ret && r.s1.retMin <= VF.quickReturnMin;
const pair = (r: FuRecord) => !!ev(r.b2) && !!ev(r.e1);

interface QDef {
  key: string;
  den: (r: FuRecord) => boolean;
  num: (r: FuRecord) => number;
}

function qDefs(): QDef[] {
  const q: QDef[] = [];
  const add = (key: string, den: QDef['den'], num: QDef['num']) => q.push({ key, den, num });
  const all = () => true;
  add('ret', all, (r) => +r.s1.ret);
  add('away', all, (r) => +!r.s1.ret);
  add(
    'quick',
    (r) => r.s1.ret,
    (r) => +quick(r),
  );
  const ok = (r: FuRecord) => !!s2(r);
  for (const o of ['second', 'counter', 'neither'] as const)
    add(`A_${o}`, ok, (r) => +(s2(r)!.race === o));
  for (const o of ['second', 'counterBreak', 'neither'] as const)
    add(`B_${o}`, ok, (r) => +(s2(r)!.raceBreak === o));
  const tr = (r: FuRecord) => ok(r) && s2(r)!.touch.res !== null;
  add('T_raw', tr, (r) => s2(r)!.touch.res!);
  add('T_p0', tr, (r) => s2(r)!.touch.p0);
  add('T_ex', tr, (r) => s2(r)!.touch.res! - s2(r)!.touch.p0);
  for (const k of COND_KEYS) {
    const c = (r: FuRecord) => s2(r)!.cond[k];
    add(
      `${k}_reach`,
      (r) => ok(r) && c(r).state !== 'na',
      (r) => +['race', 'ambig'].includes(c(r).state),
    );
    const rs = (r: FuRecord) => {
      if (!ok(r)) return false;
      const x = c(r);
      return x.state === 'race' && x.res !== null;
    };
    const get = (r: FuRecord) => c(r) as { p0: number; res: number };
    add(`${k}_raw`, rs, (r) => get(r).res);
    add(`${k}_p0`, rs, (r) => get(r).p0);
    add(`${k}_ex`, rs, (r) => get(r).res - get(r).p0);
  }
  add('S3_e1stays', pair, (r) => +ev(r.e1)!.staysOut);
  add('S3_b2stays', pair, (r) => +ev(r.b2)!.staysOut);
  add('S3_e1out60', pair, (r) => +ev(r.e1)!.outAt[2]!);
  add('S3_b2out60', pair, (r) => +ev(r.b2)!.outAt[2]!);
  add(
    'S3_ret',
    (r) => !!r.s3,
    (r) => +r.s3!.ret,
  );
  add(
    'S3_third',
    (r) => !!r.s3?.ret,
    (r) => +r.s3!.third,
  );
  // Review 1 (H1): faire Vergleiche erster/zweiter Ausbruch – alle gegen alle, und gleich bedingt (kehrt im Fenster zurück)
  add(
    'S3_e1stays_all',
    (r) => !!ev(r.e1),
    (r) => +ev(r.e1)!.staysOut,
  );
  add(
    'S3_b2stays_all',
    (r) => !!ev(r.b2),
    (r) => +ev(r.b2)!.staysOut,
  );
  add(
    'S3_b2stays_cond',
    (r) => !!ev(r.b2) && !!r.s3?.ret,
    (r) => +ev(r.b2)!.staysOut,
  );
  // Review 1 (H2): Stufe 2b als Berührungsrennen mit p₀ (Mitte gegen halbe VA-Breite jenseits der Gegenkante)
  const yr = (r: FuRecord) => !!r.s2b && r.s2b !== 'ambig' && r.s2b.res !== null;
  const yv = (r: FuRecord) => r.s2b as { p0: number; res: number };
  add('Y_raw', yr, (r) => yv(r).res);
  add('Y_p0', yr, (r) => yv(r).p0);
  add('Y_ex', yr, (r) => yv(r).res - yv(r).p0);
  const ctr = (r: FuRecord) => ok(r) && s2(r)!.race === 'counter';
  for (const o of ['break', 'mid', 'neither'] as const)
    add(`X_${o}`, ctr, (r) => +(s2(r)!.after === o));
  for (const [sfx, p] of [
    ['vH', volHi],
    ['vL', (r: FuRecord) => !volHi(r)],
  ] as const) {
    add(`ret_${sfx}`, p, (r) => +r.s1.ret);
    for (const o of ['second', 'counter', 'neither'] as const)
      add(
        `A_${o}_${sfx}`,
        (r) => p(r) && ok(r),
        (r) => +(s2(r)!.race === o),
      );
  }
  for (const [sfx, p] of [
    ['q', quick],
    ['s', (r: FuRecord) => r.s1.ret && !quick(r)],
  ] as const)
    for (const o of ['second', 'counter', 'neither'] as const)
      add(
        `A_${o}_${sfx}`,
        (r) => p(r) && ok(r),
        (r) => +(s2(r)!.race === o),
      );
  return q;
}

const DIFFS_FU: [string, string][] = [
  ['ret_vH', 'ret_vL'],
  ['A_second_vH', 'A_second_vL'],
  ['A_counter_vH', 'A_counter_vL'],
  ['A_second_q', 'A_second_s'],
  ['A_counter_q', 'A_counter_s'],
  ['S3_b2stays', 'S3_e1stays'],
  ['S3_b2out60', 'S3_e1out60'],
  ['S3_b2stays_cond', 'S3_e1stays'],
  ['S3_b2stays_all', 'S3_e1stays_all'],
];

/** Größen der Neben-Scheiben (Coins, Hälften, Richtung) */
const SUBSET = [
  'ret',
  'A_second',
  'A_counter',
  'A_neither',
  'T_raw',
  'T_p0',
  'T_ex',
  'd50_raw',
  'd50_p0',
  'd50_ex',
  'poc_raw',
  'poc_p0',
  'poc_ex',
  'S3_e1stays',
  'S3_b2stays',
  'S3_b2stays_cond',
  'S3_e1stays_all',
  'S3_b2stays_all',
];

export interface QStat {
  n: number;
  value: number;
  range: Interval | null;
  few: boolean;
}

export interface FuSlice {
  q: Record<string, QStat>;
  diffs: Record<string, { value: number; range: Interval | null; few: boolean }>;
  dist?: Record<string, [number, number, number] | null>;
  counts?: Record<string, number>;
}

const q3 = (xs: number[]): [number, number, number] | null => {
  if (!xs.length) return null;
  const s = Float64Array.from(xs).sort();
  return [quantile(s, 0.25), quantile(s, 0.5), quantile(s, 0.75)];
};

const idxCache = new Map<number, Int32Array>();

export function fuSlice(
  recs: readonly FuRecord[],
  from: number,
  to: number,
  full: boolean,
): FuSlice {
  const defs = qDefs().filter((d) => full || SUBSET.includes(d.key));
  const nDays = to - from + 1;
  const rows = Array.from({ length: nDays }, () => new Float64Array(defs.length * 2));
  const n = new Array<number>(defs.length).fill(0);
  const sum = new Array<number>(defs.length).fill(0);
  const rs = recs.filter((r) => r.day >= from && r.day <= to);
  for (const r of rs)
    defs.forEach((d, j) => {
      if (!d.den(r)) return;
      const x = d.num(r);
      rows[r.day - from]![2 * j]! += x;
      rows[r.day - from]![2 * j + 1]! += 1;
      n[j]!++;
      sum[j]! += x;
    });
  let idx = idxCache.get(nDays);
  if (!idx) idxCache.set(nDays, (idx = bootIndices(nDays)));
  const qi = (k: string) => defs.findIndex((d) => d.key === k);
  const diffs = full ? DIFFS_FU : DIFFS_FU.filter(([a, b]) => qi(a) >= 0 && qi(b) >= 0);
  const specs: ({ ratio: number } | { diff: [number, number] })[] = [
    ...defs.map((_, j) => ({ ratio: j })),
    ...diffs.map(([a, b]) => ({ diff: [qi(a), qi(b)] as [number, number] })),
  ];
  const iv = bootRatios(rows, idx, specs);
  const q: FuSlice['q'] = {};
  defs.forEach((d, j) => {
    q[d.key] = {
      n: n[j]!,
      value: n[j] ? sum[j]! / n[j]! : NaN,
      range: iv[j] ?? null,
      few: n[j]! < VB.minGroup,
    };
  });
  const out: FuSlice = { q, diffs: {} };
  diffs.forEach(([a, b], j) => {
    out.diffs[`${a}-${b}`] = {
      value: q[a]!.value - q[b]!.value,
      range: iv[defs.length + j] ?? null,
      few: q[a]!.few || q[b]!.few,
    };
  });
  if (full) {
    const ret = rs.filter((r) => r.s1.ret);
    const away = rs.filter((r) => !r.s1.ret);
    const w = (r: FuRecord) => r.vah - r.val;
    const sec = rs.filter((r) => s2(r)?.race === 'second');
    out.dist = {
      retMin: q3(ret.map((r) => (r.s1.ret ? r.s1.retMin : NaN))),
      retExcW: q3(ret.map((r) => r.s1.excess)),
      retExcAtr: q3(ret.map((r) => (r.s1.excess * w(r)) / r.atr)),
      awayExcW: q3(away.map((r) => r.s1.excess)),
      awayExcAtr: q3(away.map((r) => (r.s1.excess * w(r)) / r.atr)),
      depthBefore2: q3(sec.map((r) => s2(r)!.depthBefore2!)),
      vaWidthAtr: q3(rs.map((r) => w(r) / r.atr)),
      e1Mfe: q3(rs.filter(pair).map((r) => ev(r.e1)!.mfeAtr)),
      e1Mae: q3(rs.filter(pair).map((r) => ev(r.e1)!.maeAtr)),
      b2Mfe: q3(rs.filter(pair).map((r) => ev(r.b2)!.mfeAtr)),
      b2Mae: q3(rs.filter(pair).map((r) => ev(r.b2)!.maeAtr)),
    };
    const cnt: Record<string, number> = {
      records: rs.length,
      s2ok: rs.filter((r) => !!s2(r)).length,
    };
    for (const k of COND_KEYS)
      for (const st of ['na', 'none', 'ambig', 'race']) {
        cnt[`${k}_${st}`] = rs.filter((r) => s2(r)?.cond[k].state === st).length;
        if (st === 'race')
          cnt[`${k}_open`] = rs.filter((r) => {
            const c = s2(r)?.cond[k];
            return c?.state === 'race' && c.res === null;
          }).length;
      }
    cnt.T_open = rs.filter((r) => s2(r) && s2(r)!.touch.res === null).length;
    cnt.b2 = rs.filter((r) => !!r.b2).length;
    cnt.b2pair = rs.filter(pair).length;
    out.counts = cnt;
  }
  return out;
}

// ------------------------------------------------------------------------------------------- Bericht

export interface FuResult {
  constants: { VB: typeof VB; VF: typeof VF };
  commit: string;
  from: string;
  to: string;
  counts: FuExtraction['counts'];
  slices: Record<string, FuSlice>;
  seconds: number;
}

const key = (tf: number, v: string, w: string, coins = 'beide', per = 'gesamt', dir = 'alle') =>
  `${tf} ${v} ${w} ${coins} ${per} ${dir}`;
const WARN = ' ⚠ zu wenige Fälle';
const sh = (x: QStat | undefined) => (x ? `${pc(x.value)} %` : '–');
const shr = (x: QStat | undefined) =>
  x ? `${pc(x.value)} % ${rg(x.range)} (n ${x.n})${x.few ? WARN : ''}` : '–';
const ex = (x: QStat | undefined) =>
  x ? `${pp(x.value)} pp ${rg(x.range, pp)}${x.few ? WARN : ''}` : '–';
const df = (s: FuSlice, k: string) => {
  const d = s.diffs[k];
  return d ? `${pp(d.value)} pp ${rg(d.range, pp)}${d.few ? WARN : ''}` : '–';
};
const qd = (x: [number, number, number] | null | undefined, f: (v: number) => string) =>
  x ? `${f(x[1])} (${f(x[0])}–${f(x[2])})` : '–';
const pcw = (v: number) => `${pc(v)} %`;
const VLABEL: Record<string, string> = { vp: 'VA aus Volumen', tpo: 'VA aus TPO' };
const CLABEL: Record<CondKey, string> = {
  d25: '25 % eingedrungen',
  d50: '50 % (VA-Mitte)',
  d75: '75 % eingedrungen',
  poc: 'Vortags-POC berührt',
};

function tree(r: FuResult, tf: number, v: string): string[] {
  const m = r.slices[key(tf, v, '24h')]!;
  const t = r.slices[key(tf, v, 'tag')]!;
  const Q = (k: string) => m.q[k];
  const T = (k: string) => `Tag ${sh(t.q[k])}`;
  const d = m.dist!;
  return [
    `${tf} min · ${VLABEL[v]} · BTC+ETH · erster Ausbruch je Tag und Kante (Fenster 24 h; „Tag" = nur bis Ende des UTC-Tages)`,
    `E1 Ausbruch (n ${Q('ret')!.n})`,
    `├─ läuft weg, keine Rückkehr: ${shr(Q('away'))} · ${T('away')} · Weite jenseits der Kante Median ${qd(d.awayExcW, pcw)} der VA-Breite = ${qd(d.awayExcAtr, nf)} ATR`,
    `└─ Rückkehr in die VA: ${shr(Q('ret'))} · ${T('ret')} · Zeit bis Rückkehr ${qd(d.retMin, (x) => nf(x, 0))} min · vorher jenseits ${qd(d.retExcW, pcw)} der VA-Breite = ${qd(d.retExcAtr, nf)} ATR · binnen ${VF.quickReturnMin} min: ${sh(Q('quick'))}`,
    `   ├─ zweiter Ausbruch zuerst: ${shr(Q('A_second'))} · ${T('A_second')} · größte Eindringtiefe davor ${qd(d.depthBefore2, pcw)}`,
    `   │  ├─ bleibt 60 min draußen: ${shr(Q('S3_b2stays'))}. Fairer Vergleich mit dem ersten Ausbruch: gleich bedingt (beide kehren im Fenster zurück) ${sh(Q('S3_b2stays_cond'))} gegen ${sh(Q('S3_e1stays'))}, ${df(m, 'S3_b2stays_cond-S3_e1stays')}; alle gegen alle ${sh(Q('S3_b2stays_all'))} gegen ${sh(Q('S3_e1stays_all'))}, ${df(m, 'S3_b2stays_all-S3_e1stays_all')} → kein Vorteil des zweiten Ausbruchs`,
    `   │  ├─ Schluss nach 60 min draußen: ${sh(Q('S3_b2out60'))} (erster Ausbruch derselben Fälle ${sh(Q('S3_e1out60'))}; ungleich bedingt, nur Beiwerk), Weite mit/gegen ${qd(d.b2Mfe, nf)} / ${qd(d.b2Mae, nf)} ATR (erster ${qd(d.e1Mfe, nf)} / ${qd(d.e1Mae, nf)})`,
    `   │  └─ kehrt erneut zurück: ${shr(Q('S3_ret'))} → danach dritter Ausbruch: ${shr(Q('S3_third'))}`,
    `   ├─ Gegenkante berührt zuerst: ${shr(Q('A_counter'))} · ${T('A_counter')}`,
    `   │  ├─ Schluss jenseits der Gegenkante zuerst: ${shr(Q('X_break'))} – Geometrie: der Schluss jenseits liegt einen Kerzenschluss entfernt, die Mitte eine halbe VA-Breite; grobe Irrfahrt-Schätzung (Review 1) „Mitte zuerst" nur ≈ 6–12 % (5 min) bzw. 3–8 % (1 min); der Rohwert ist kein Argument für einen Handel in Ausbruchsrichtung dort – das exakte Berührungsrennen unten liegt beim Zufall`,
    `   │  ├─ zurück zur VA-Mitte zuerst: ${shr(Q('X_mid'))}`,
    `   │  ├─ weder noch: ${sh(Q('X_neither'))}`,
    `   │  └─ gleiche Messart mit p₀ (Berührung VA-Mitte gegen halbe VA-Breite jenseits der Gegenkante): Mitte zuerst ${shr(Q('Y_raw'))}, p₀ ${sh(Q('Y_p0'))}, Überschuss ${ex(Q('Y_ex'))}`,
    `   └─ weder noch (Balance bis Fensterende): ${shr(Q('A_neither'))} · ${T('A_neither')}`,
    `   Variante Gegenkante per Schluss jenseits: zweiter Ausbruch ${sh(Q('B_second'))} / Ausbruch auf der Gegenseite ${sh(Q('B_counterBreak'))} / weder ${sh(Q('B_neither'))}`,
    `   Geometrie (Berührungsrennen ab Schluss der Rückkehr): Ausbruchskante zuerst ${sh(Q('T_raw'))}, Zufall p₀ ${sh(Q('T_p0'))}, Überschuss ${ex(Q('T_ex'))}`,
    `   ⚠ Rückkehr → zweiter Ausbruch → erneute Rückkehr → dritter Ausbruch ist Pendeln um die Kante (größte Eindringtiefe vor dem zweiten Ausbruch im Median ${qd(d.depthBefore2, pcw)} der VA-Breite); ohne p₀ nicht als Signal lesbar – mit p₀ kein Überschuss.`,
  ];
}

export function renderFu(r: FuResult): string {
  const o: string[] = [];
  o.push(
    '# VA-Ausbruch – Folgeverlauf als Szenariobaum (beschreibend)',
    '',
    `> **Hinweis:** ${NOTICE_FU}.`,
    '',
    `Zeitraum ${r.from} … ${r.to} (Entwicklung; Tage ab 2026-09-01 gesperrt, kein Fenster läuft hinein). Bericht erzeugt mit \`${r.commit}\` (Konstanten-Commit: docs §18). ` +
      'E1 = erster Ausbruch je Tag und Kante wie `va-breakout` (Schluss jenseits VAH/VAL nach einem Schluss innerhalb, VA des UTC-Vortags). ' +
      'Auf- und Abwärtsausbrüche gespiegelt zusammengefasst („Ausbruchskante"/„Gegenkante"); getrennt unten. ' +
      'Rückkehr = erster Kerzenschluss wieder auf der VA-Seite der Ausbruchskante. Zweiter Ausbruch = Schluss wieder jenseits der Ausbruchskante; Gegenkante = Berührung (Docht). ' +
      `Fenster: Stufe 1 ab Schluss E1, Stufe 2 ab Schluss der Rückkehr, je ${VF.windowMin / 60} h (VA bleibt die des E1-Tages) bzw. nur bis Ende des UTC-Tages von E1. ` +
      'Bereiche 90 %, Block-Bootstrap über Tage (wie va-breakout). p₀ = Zufallswert einer driftlosen Irrfahrt (Ruin-Formel): Abstand zur Gegenkante ÷ VA-Breite am Startkurs.',
    '',
    `**Fazit (Review 1):** Ein Ausbruch per einzelnem Kerzenschluss aus der Vortags-VA ist fast immer kurz; meist folgt ein weiterer Schluss jenseits derselben Kante – so oft, wie es der Zufall bei dieser Lage erwarten lässt. Rückkehr und zweiter Ausbruch sind meist Pendeln um die Kante, kein Signal. Nach diesen Daten bringt das Warten auf Rückkehr und zweiten Ausbruch keinen messbaren Vorteil gegenüber dem ersten Ausbruch; für einen Handel Richtung Gegenkante gibt es keinen Beleg.`,
    '',
    `Die Volumen-Aufteilung bei ${nf(VF.volHigh, 1)} folgt aus dem ersten Lauf von \`va-breakout\` (dort lag der Rohvorteil in der Stufe ≥ 2,5) – sie ist also nicht unabhängig von diesen Daten gewählt.`,
    '',
    '## Szenariobaum',
    '',
  );
  for (const [tf, v] of [
    [5, 'vp'],
    [1, 'vp'],
    [5, 'tpo'],
    [1, 'tpo'],
  ] as const)
    o.push('```', ...tree(r, tf, v), '```', '');

  o.push(
    '## Bedingte Rennen nach der Rückkehr: Ausbruchskante oder Gegenkante zuerst? (Berührung, 24 h)',
    '',
    'Start, sobald der Kurs nach der Rückkehr (solange weder zweiter Ausbruch noch Gegenkante) die Marke erreicht; p₀ aus dem Schluss der auslösenden Minute. „erreicht" = Anteil der Fälle mit Stufe 2, in denen die Marke ausgelöst wurde. Ambig = auslösende Minute berührte selbst eine Kante (nicht gewertet).',
    '',
    '| Zeitrahmen · VA | Marke | erreicht | n gewertet | Ausbruchskante zuerst | p₀ | Überschuss | ambig / offen |',
    '|---|---|---|---:|---|---|---|---|',
  );
  for (const tf of VB.tfs)
    for (const v of VB.variants) {
      const m = r.slices[key(tf, v, '24h')]!;
      o.push(
        `| ${tf} min ${v.toUpperCase()} | ab Schluss der Rückkehr | – | ${m.q.T_raw!.n} | ${sh(m.q.T_raw)} | ${sh(m.q.T_p0)} | ${ex(m.q.T_ex)} | – / ${m.counts!.T_open} |`,
      );
      for (const k of COND_KEYS)
        o.push(
          `| ${tf} min ${v.toUpperCase()} | ${CLABEL[k]} | ${sh(m.q[`${k}_reach`])} | ${m.q[`${k}_raw`]!.n} | ${shr(m.q[`${k}_raw`])} | ${sh(m.q[`${k}_p0`])} | ${ex(m.q[`${k}_ex`])} | ${m.counts![`${k}_ambig`]} / ${m.counts![`${k}_open`]} |`,
        );
    }

  o.push(
    '',
    '**Einordnung der Überschüsse:** Die Marken 25/50/75 % und POC sind fast dieselben Fälle (wer 75 % erreicht, hat auch 50 % erreicht) – das ist **ein** Befund, nicht vier. Er zeigt sich nur bei 5 min Volumen-VA. Je Coin und Richtung (ab VA-Mitte, 24 h; Standardfehler ≈ halbe Breite des 90-%-Bereichs ÷ 1,645):',
    '',
    '| Zeitrahmen · VA | Coin · Richtung | n | Überschuss ab VA-Mitte | ≈ Standardfehler |',
    '|---|---|---:|---|---|',
  );
  for (const tf of VB.tfs)
    for (const v of VB.variants)
      for (const coins of ['BTCUSDT', 'ETHUSDT'])
        for (const dir of ['up', 'down']) {
          const x = r.slices[key(tf, v, '24h', coins, 'gesamt', dir)]?.q.d50_ex;
          if (!x) continue;
          const se = x.range ? (x.range.hi - x.range.lo) / 2 / 1.645 : NaN;
          o.push(
            `| ${tf} min ${v.toUpperCase()} | ${coins} ${dir === 'up' ? 'aufwärts' : 'abwärts'} | ${x.n} | ${ex(x)} | ${nf(se * 100, 1)} pp |`,
          );
        }
  o.push(
    '',
    'Drift erklärt die Richtungsasymmetrie nicht (BTC fiel, ETH stieg im Zeitraum, die Asymmetrie verläuft quer dazu; ein Jahrestrend verschiebt p₀ bei Rennen von Stunden um höchstens ≈ 2 pp). Die Werte sind mit Rauschen vereinbar.',
  );
  o.push(
    '',
    '## Aufteilungen (24 h, BTC+ETH)',
    '',
    `| Zeitrahmen · VA | Gruppe | Rückkehr | zweiter Ausbruch zuerst | Gegenkante zuerst | weder noch |`,
    '|---|---|---|---|---|---|',
  );
  for (const tf of VB.tfs)
    for (const v of VB.variants) {
      const m = r.slices[key(tf, v, '24h')]!;
      const row = (lbl: string, sfx: string, ret: boolean) =>
        o.push(
          `| ${tf} min ${v.toUpperCase()} | ${lbl} | ${ret ? shr(m.q[`ret_${sfx}`]) : '–'} | ${shr(m.q[`A_second_${sfx}`])} | ${shr(m.q[`A_counter_${sfx}`])} | ${sh(m.q[`A_neither_${sfx}`])} |`,
        );
      row(`Vol.-Quotient E1 ≥ ${nf(VF.volHigh, 1)}`, 'vH', true);
      row(`Vol.-Quotient E1 < ${nf(VF.volHigh, 1)}`, 'vL', true);
      row(`Rückkehr binnen ${VF.quickReturnMin} min`, 'q', false);
      row(`Rückkehr später`, 's', false);
      o.push(
        `| ${tf} min ${v.toUpperCase()} | Unterschiede | hoch − niedrig ${df(m, 'ret_vH-ret_vL')} | hoch − niedrig ${df(m, 'A_second_vH-A_second_vL')}; schnell − später ${df(m, 'A_second_q-A_second_s')} | hoch − niedrig ${df(m, 'A_counter_vH-A_counter_vL')}; schnell − später ${df(m, 'A_counter_q-A_counter_s')} | |`,
      );
    }

  o.push(
    '',
    '## Stabilität: Coins, Hälften, Richtung (24 h)',
    '',
    '| Zeitrahmen · VA | Scheibe | Rückkehr | zweiter Ausbruch zuerst | Gegenkante zuerst | weder | Überschuss ab Rückkehr | Überschuss ab VA-Mitte | bleibt draußen gleich bedingt: zweiter / erster | alle: zweiter / erster |',
    '|---|---|---|---|---|---|---|---|---|---|',
  );
  for (const tf of VB.tfs)
    for (const v of VB.variants) {
      const sl: [string, string][] = [];
      for (const coins of ['beide', 'BTCUSDT', 'ETHUSDT'])
        for (const per of ['gesamt', 'H1', 'H2'])
          sl.push([`${coins} ${per}`, key(tf, v, '24h', coins, per)]);
      sl.push(['aufwärts', key(tf, v, '24h', 'beide', 'gesamt', 'up')]);
      sl.push(['abwärts', key(tf, v, '24h', 'beide', 'gesamt', 'down')]);
      for (const [lbl, k] of sl) {
        const m = r.slices[k]!;
        o.push(
          `| ${tf} min ${v.toUpperCase()} | ${lbl} | ${shr(m.q.ret)} | ${shr(m.q.A_second)} | ${shr(m.q.A_counter)} | ${sh(m.q.A_neither)} | ${ex(m.q.T_ex)} | ${ex(m.q.d50_ex)} | ${sh(m.q.S3_b2stays_cond)} / ${sh(m.q.S3_e1stays)} | ${sh(m.q.S3_b2stays_all)} / ${sh(m.q.S3_e1stays_all)} |`,
        );
      }
    }

  o.push(
    '',
    '## Zählung und Ausfälle',
    '',
    '| Symbol · Zeitrahmen · VA · Fenster | erste Ausbrüche | Ausfälle E1 | Stufe 2 nicht lesbar |',
    '|---|---:|---|---|',
  );
  for (const [k, c] of Object.entries(r.counts))
    o.push(
      `| ${k} | ${c.first} | ${
        Object.entries(c.drops)
          .map(([a, b]) => `${a} ${b}`)
          .join(', ') || '–'
      } | ${
        Object.entries(c.s2)
          .map(([a, b]) => `${a} ${b}`)
          .join(', ') || '–'
      } |`,
    );
  o.push(
    '',
    `Laufzeit ${Math.round(r.seconds)} s.`,
    '',
    '## Vorbehalte',
    '',
    '- Beschreibend, viele Zellen, keine Fehlerkontrolle; einzelne Bereiche ohne 0 sind zu erwarten.',
    '- Zweiter Ausbruch liegt mechanisch näher als die Gegenkante (Start knapp innerhalb der Ausbruchskante) – deshalb p₀ und die bedingten Rennen. p₀ unterstellt eine driftlose Irrfahrt; Trend über den Tag hebt den Überschuss für beide Richtungen nicht auf, kann ihn aber je Richtung verschieben.',
    '- Im 24-h-Fenster gilt weiter die VA des E1-Tages, obwohl ab 00:00 eine neue VA gilt; die Variante „Tag" vermeidet das, hat aber kürzere Fenster. Liegt E1 in der letzten Kerze des Tages, ist ihr Fenster leer und der Fall zählt als „läuft weg" (5 min VP: 9 Fälle); späte Rückkehrer erhöhen dort „weder noch" – die 24-h-Zahlen sind die Hauptzahlen.',
    '- „Zweiter Ausbruch bleibt öfter draußen" ist im gepaarten Vergleich ein Auswahl-Artefakt (die erste Menge verliert die Weglaufer, die zweite nicht); maßgeblich sind die fairen Vergleiche im Baum.',
    '- „Rückkehr" = Schluss auf der VA-Seite der Ausbruchskante; ein Schluss, der in einer Kerze bis jenseits der Gegenkante durchschlägt, zählt ebenfalls als Rückkehr (praktisch bedeutungslos).',
    '- Fehlt eine Minute im Fenster oder liefe es in gesperrte Tage, fällt der Fall (bzw. seine Stufe 2) heraus; Zählung oben.',
    '- Erste Ausbrüche liegen oft kurz nach 00:00 UTC; keine Aufteilung nach Tageszeit.',
    '- Die Entwicklung ist für VAH/VAL schon mehrfach benutzt (Labor va-edge-*, va-breakout).',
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

export function runFu(o: { researchDir: string; outDir: string }): FuResult {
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
    vas.set(sym, vaByDay(data, sym, from, to));
  }
  const ex = extractFu(series, vas, from, to);
  series.clear();
  const half = parseDay(VB.halfFrom);
  const periods: [string, number, number][] = [
    ['gesamt', from, to],
    ['H1', from, half - 1],
    ['H2', half, to],
  ];
  const slices: FuResult['slices'] = {};
  for (const tf of VB.tfs)
    for (const v of VB.variants)
      for (const w of VF.windows) {
        const rs = ex.records.filter((r) => r.tf === tf && r.variant === v && r.window === w);
        for (const coins of ['beide', 'BTCUSDT', 'ETHUSDT']) {
          const cr = coins === 'beide' ? rs : rs.filter((r) => r.sym === coins);
          for (const [per, a, b] of periods)
            slices[key(tf, v, w, coins, per)] = fuSlice(
              cr,
              a,
              b,
              coins === 'beide' && per === 'gesamt',
            );
        }
        for (const dir of ['up', 'down'] as const) {
          slices[key(tf, v, w, 'beide', 'gesamt', dir)] = fuSlice(
            rs.filter((r) => r.edge === dir),
            from,
            to,
            false,
          );
          if (w === '24h')
            for (const coins of ['BTCUSDT', 'ETHUSDT'])
              slices[key(tf, v, w, coins, 'gesamt', dir)] = fuSlice(
                rs.filter((r) => r.edge === dir && r.sym === coins),
                from,
                to,
                false,
              );
        }
      }
  const r: FuResult = {
    constants: { VB, VF },
    commit: gitHead(),
    from: VB.from,
    to: VB.to,
    counts: ex.counts,
    slices,
    seconds: (Date.now() - t0) / 1000,
  };
  mkdirSync(o.outDir, { recursive: true });
  writeFileSync(join(o.outDir, 'va-followup.md'), renderFu(r));
  writeFileSync(join(o.outDir, 'va-followup.json'), JSON.stringify(r, null, 1));
  const keys = [
    'sym',
    'tf',
    'variant',
    'window',
    'day',
    'tClose',
    'edge',
    'vah',
    'val',
    'atr',
    'volRatio',
    'ret',
    'retMin',
    'excessW',
    'race',
    'raceBreak',
    'depthBefore2',
    'touch',
    'd25',
    'd50',
    'd75',
    'poc',
    'after',
    'e1StaysOut',
    'b2StaysOut',
    'retAfterB2',
    'third',
    's2b',
  ] as const;
  const cond = (x: Stage2 | null, k: CondKey) => {
    const c = x?.cond[k];
    return !c ? null : c.state === 'race' ? [c.p0, c.res] : c.state;
  };
  writeFileSync(
    join(o.outDir, 'va-followup-events.json'),
    JSON.stringify({
      keys,
      rows: ex.records.map((x) => {
        const t = s2(x);
        return [
          x.sym,
          x.tf,
          x.variant,
          x.window,
          formatDay(x.day),
          new Date(x.tClose).toISOString(),
          x.edge,
          x.vah,
          x.val,
          x.atr,
          x.volRatio,
          x.s1.ret,
          x.s1.ret ? x.s1.retMin : null,
          x.s1.excess,
          t?.race ?? (typeof x.s2 === 'string' ? x.s2 : null),
          t?.raceBreak ?? null,
          t?.depthBefore2 ?? null,
          t ? [t.touch.p0, t.touch.res] : null,
          cond(t, 'd25'),
          cond(t, 'd50'),
          cond(t, 'd75'),
          cond(t, 'poc'),
          t?.after ?? null,
          ev(x.e1)?.staysOut ?? x.e1,
          x.b2 === null ? null : (ev(x.b2)?.staysOut ?? x.b2),
          x.s3?.ret ?? null,
          x.s3?.third ?? null,
          x.s2b === null || x.s2b === 'ambig' ? x.s2b : [x.s2b.p0, x.s2b.res],
        ];
      }),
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
  const r = runFu({ researchDir: v.research ?? defaultResearchDir(), outDir: v.out });
  process.stdout.write(`fertig in ${Math.round(r.seconds)} s → ${join(v.out, 'va-followup.md')}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
