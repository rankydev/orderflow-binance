// CVD-Divergenz am Level – Häufigkeits-Auszählung M1 (docs/KONZEPT-CVD-DIVERGENZ.md §8). Nur auf dem Mac, nur lesend:
// liest die Forschungsbasis (<Hauptrepo>/data/research/v2, Tagesdateien aus den Vision-aggTrades), füttert den
// Rechenkern @orderflow/core/cvd-div Kerze für Kerze und zählt NUR Häufigkeiten (Tests, Zweittests, Marker,
// Zustandsverteilung als Menge, Zeiten). Es wird nichts über den Kursverlauf nach einem Marker ausgewertet.
//
// Datensperre (KONZEPT-DAILY-BIAS §3.5, README „Sperre"): gelesen werden nur Tage bis DEV_TO (2026-08-31); ein
// späteres --to wird abgelehnt. Kein Eintrag in trials.jsonl, kein Labor-Versuch.
//
//   node apps/research/src/cvd-div-count.ts [--from 2026-06-10] [--to 2026-08-31] [--symbols BTCUSDT,ETHUSDT]
//        [--source agg|kline] [--bands 3,5,8] [--qs 1,2,3,5,8] [--sep 1] [--levels pdh,pdl,vah,val,hi4,lo4]
//        [--json DATEI] [--research DIR]
//
// --source agg (Standard): Kerzen und Kauf/Verkauf aus den aggTrades (= bar_1m, dieselbe Taker-Seite wie die
// CVD-Linie im Chart). Vor 2026-06-10 (Regime A) fehlen dort Tail-Fills; für diesen Zeitraum --source kline
// (OHLC und Taker-Kauf der Binance-Kline, Verkauf = Volumen − Taker-Kauf) als Gegenprobe der Häufigkeit.
import { DAY_MS, formatDay, MINUTE_MS, parseDay } from '@orderflow/core';
import {
  DIV_DEFAULTS,
  DIV_LEVEL_KINDS,
  DivergenceRunner,
  dayLevelsFromPrev,
  type DayLevels,
  type DivCandle,
  type DivEvent,
  type DivLevelKind,
  type DivMarker,
} from '@orderflow/core/cvd-div';
import { DEV_FROM, DEV_TO } from '@orderflow/core/lab';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { ResearchDay } from './day.ts';
import { readDayChecked, readManifest } from './lab/store.ts';
import { defaultResearchDir } from './paths.ts';

export interface DayInfo {
  day: number;
  candles: DivCandle[];
  /** mittlere 1-min-Spanne in Bp des Schlusskurses (Maß für ruhig/bewegt) */
  rangeBp: number;
  profile: { rowPx: number; px: number[]; buy: number[]; sell: number[] } | null;
}

export function candlesOf(d: ResearchDay, source: 'agg' | 'kline'): DivCandle[] {
  const t0 = parseDay(d.day) * DAY_MS;
  const out: DivCandle[] = [];
  for (let i = 0; i < 1440; i++) {
    if (source === 'agg') {
      const a = d.agg;
      const h = a.h[i];
      const l = a.l[i];
      const c = a.c[i];
      const b = a.buy[i];
      const s = a.sell[i];
      if (h == null || l == null || c == null || b == null || s == null) continue;
      out.push({ t: t0 + i * MINUTE_MS, h, l, c, buy: b, sell: s });
    } else {
      const k = d.kline;
      const h = k.h[i];
      const l = k.l[i];
      const c = k.c[i];
      const v = k.v[i];
      const tb = k.tb[i];
      if (h == null || l == null || c == null || v == null || tb == null) continue;
      out.push({ t: t0 + i * MINUTE_MS, h, l, c, buy: tb, sell: v - tb });
    }
  }
  return out;
}

const rangeBpOf = (cs: readonly DivCandle[]): number =>
  cs.length ? (cs.reduce((a, c) => a + (c.h - c.l) / c.c, 0) / cs.length) * 10_000 : NaN;

/** Perzentil (nächster Rang) einer Zahlenreihe; NaN bei leerer Reihe. */
export function pct(xs: readonly number[], p: number): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))]!;
}

/** Ergebnis eines Laufs (ein Symbol, eine Bandbreite, ein q) über die gezählten Tage. */
export interface CountResult {
  days: number[];
  tests: Map<number, number>;
  second: Map<number, number>;
  /** vorläufige Marker je Tag (roh, je Level-Tracker) und zusammengefasst (Seite, Art, Zeitpunkt) */
  prov: Map<number, number>;
  provDedup: Map<number, number>;
  byKindArt: Map<string, number>;
  bySide: Map<string, number>;
  /** Endzustand je Marker (roh): bestaetigt, verworfen:durchbruch, …, offen */
  finals: Map<string, number>;
  /** Minuten Zweittest bekannt → vorläufig; vorläufig → Entscheidung */
  tToProv: number[];
  tToDecide: number[];
  gaps: number;
  missingMin: number;
}

const inc = <K>(m: Map<K, number>, k: K, n = 1) => m.set(k, (m.get(k) ?? 0) + n);

/** Ereignisse eines Laufs auszählen; gezählt wird nach dem UTC-Tag des Zeitpunkts „bekannt" (`t`). */
export function countEvents(ev: readonly DivEvent[], countDays: ReadonlySet<number>): CountResult {
  const r: CountResult = {
    days: [...countDays].sort((a, b) => a - b),
    tests: new Map(),
    second: new Map(),
    prov: new Map(),
    provDedup: new Map(),
    byKindArt: new Map(),
    bySide: new Map(),
    finals: new Map(),
    tToProv: [],
    tToDecide: [],
    gaps: 0,
    missingMin: 0,
  };
  const dayOf = (t: number) => Math.floor((t - 1) / DAY_MS); // Kerzenschluss 00:00 gehört zum Vortag
  const counted = new Set<number>();
  const last = new Map<number, DivMarker>();
  const dedup = new Set<string>();
  for (const e of ev) {
    const d = dayOf(e.t);
    if (!countDays.has(d)) continue;
    if (e.type === 'gap') {
      r.gaps++;
      r.missingMin += e.missingMin;
    } else if (e.type === 'test') {
      inc(r.tests, d);
      if (e.second) inc(r.second, d);
    } else if (e.type === 'marker') {
      const m = e.marker;
      if (m.state === 'vorlaeufig') {
        counted.add(m.id);
        inc(r.prov, d);
        const key = `${m.side}|${m.art}|${m.tProv}`;
        if (!dedup.has(key)) {
          dedup.add(key);
          inc(r.provDedup, d);
        }
        inc(r.byKindArt, `${m.kind}|${m.art}`);
        inc(r.bySide, `${m.side}|${m.art}`);
        r.tToProv.push((m.tProv - (m.start2 + MINUTE_MS)) / MINUTE_MS);
      }
      if (counted.has(m.id)) last.set(m.id, m);
    }
  }
  for (const m of last.values()) {
    const k =
      m.state === 'verworfen'
        ? `verworfen:${m.reason}`
        : m.state === 'vorlaeufig'
          ? 'offen'
          : m.state;
    inc(r.finals, k);
    if (m.tDecided !== null) r.tToDecide.push((m.tDecided - m.tProv) / MINUTE_MS);
  }
  return r;
}

// ------------------------------------------------------------------------------------------------ CLI

function loadSymbol(
  researchDir: string,
  sym: string,
  from: number,
  to: number,
  source: 'agg' | 'kline',
) {
  const man = readManifest(researchDir, sym);
  const days = new Map<number, DayInfo>();
  // ein Tag Vorlauf (Level und ATR/4-h-Fenster); nie über DEV_TO hinaus
  for (let d = from - 1; d <= to; d++) {
    const m = man.get(formatDay(d));
    if (!m) continue;
    const rd = readDayChecked(researchDir, sym, m);
    const candles = candlesOf(rd, source);
    days.set(d, {
      day: d,
      candles,
      rangeBp: rangeBpOf(candles),
      profile: rd.vp.px.length
        ? { rowPx: rd.units.vpRowPx, px: rd.vp.px, buy: rd.vp.buy, sell: rd.vp.sell }
        : null,
    });
  }
  const levels = new Map<number, DayLevels>();
  for (let d = from; d <= to; d++) {
    const prev = days.get(d - 1);
    levels.set(
      d,
      prev && prev.candles.length
        ? dayLevelsFromPrev(d, prev.candles, prev.profile)
        : { day: d, pdh: null, pdl: null, vah: null, val: null },
    );
  }
  return { days, levels };
}

const f1 = (x: number) =>
  Number.isFinite(x) ? (Math.round(x * 10) / 10).toString().replace('.', ',') : '–';
const f0 = (x: number) => (Number.isFinite(x) ? String(Math.round(x)) : '–');
const perDay = (m: Map<number, number>, days: readonly number[]) => days.map((d) => m.get(d) ?? 0);
const dist = (xs: number[]) => `${f0(pct(xs, 50))} (${f0(pct(xs, 10))}–${f0(pct(xs, 90))})`;
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);

function main(argv: string[]): void {
  const { values: v } = parseArgs({
    args: argv,
    options: {
      from: { type: 'string', default: '2026-06-10' },
      to: { type: 'string', default: DEV_TO },
      symbols: { type: 'string', default: 'BTCUSDT,ETHUSDT' },
      source: { type: 'string', default: 'agg' },
      bands: { type: 'string', default: '3,5,8' },
      qs: { type: 'string', default: '1,2,3,5,8' },
      sep: { type: 'string', default: String(DIV_DEFAULTS.sepAtr) },
      levels: { type: 'string', default: DIV_DEFAULTS.levels.join(',') },
      json: { type: 'string' },
      research: { type: 'string' },
    },
  });
  const from = parseDay(v.from);
  const to = parseDay(v.to);
  // Datensperre: nur Entwicklungszeitraum (KONZEPT-DAILY-BIAS §3.5)
  if (to > parseDay(DEV_TO))
    throw new Error(
      `--to ${v.to}: Tage ab 2026-09-01 sind gesperrt (Labor-Holdout), höchstens ${DEV_TO}`,
    );
  if (from < parseDay(DEV_FROM))
    throw new Error(`--from vor ${DEV_FROM} (Aufwärmzeit) nicht zählbar`);
  if (from > to) throw new Error('--from nach --to');
  const source = v.source === 'kline' ? 'kline' : v.source === 'agg' ? 'agg' : null;
  if (!source) throw new Error('--source agg|kline');
  const researchDir = v.research ?? defaultResearchDir();
  const bands = v.bands.split(',').map(Number);
  const qs = v.qs.split(',').map((x) => Number(x) / 100);
  const sepAtr = Number(v.sep);
  const lvKinds = v.levels.split(',') as DivLevelKind[];
  if (!lvKinds.every((x) => (DIV_LEVEL_KINDS as readonly string[]).includes(x)))
    throw new Error('--levels: unbekannte Level-Art');
  if (!(sepAtr > 0) || bands.some((b) => !(b > 0)) || qs.some((q) => !(q >= 0)))
    throw new Error('--sep/--bands/--qs ungültig');
  const out: string[] = [];
  const json: Record<string, unknown> = {
    from: v.from,
    to: v.to,
    source,
    params: { ...DIV_DEFAULTS, sepAtr, levels: lvKinds },
    results: [] as unknown[],
  };
  out.push(
    `# CVD-Divergenz – Häufigkeit (M1), ${v.from} … ${v.to}, Quelle ${source}, Abstand ${sepAtr} ATR, Level ${lvKinds.join(' ')}`,
    '',
    'Nur Häufigkeiten. Zustände bestätigt/verworfen/abgelaufen sind Mengenangaben für die Darstellung, KEIN Gütemaß.',
    '',
  );
  for (const sym of v.symbols.split(',')) {
    const { days, levels } = loadSymbol(researchDir, sym, from, to, source);
    const countDays = new Set<number>();
    for (let d = from; d <= to; d++) if (days.get(d)?.candles.length) countDays.add(d);
    const cd = [...countDays].sort((a, b) => a - b);
    const ranges = cd.map((d) => days.get(d)!.rangeBp);
    const medRange = pct(ranges, 50);
    const quiet = cd.filter((d) => days.get(d)!.rangeBp <= medRange);
    const moving = cd.filter((d) => days.get(d)!.rangeBp > medRange);
    const noLv = cd.filter((d) => {
      const x = levels.get(d)!;
      return x.pdh === null || x.vah === null;
    }).length;
    const candles: DivCandle[] = [];
    for (let d = from - 1; d <= to; d++)
      for (const c of days.get(d)?.candles ?? []) candles.push(c);
    out.push(
      `## ${sym}`,
      '',
      `Tage gezählt: ${cd.length} (ohne Vortags-Level pdh oder VAH: ${noLv}); mittlere 1-min-Spanne je Tag: Median ${f1(medRange)} Bp` +
        ` (ruhig = höchstens Median: ${quiet.length} Tage, bewegt: ${moving.length} Tage).`,
      '',
    );
    for (const bandBp of bands) {
      let testsShown = false;
      const rows: string[] = [];
      const detail: string[] = [];
      for (const q of qs) {
        const params = { ...DIV_DEFAULTS, bandBp, q, sepAtr, levels: lvKinds };
        const runner = new DivergenceRunner(params);
        const ev: DivEvent[] = [];
        for (const c of candles) {
          const d = Math.floor(c.t / DAY_MS);
          for (const e of runner.push(c, levels.get(d) ?? null)) ev.push(e);
        }
        const r = countEvents(ev, countDays);
        if (!testsShown) {
          testsShown = true;
          const T = perDay(r.tests, cd);
          const S = perDay(r.second, cd);
          out.push(
            `### Band ± ${bandBp} Bp`,
            '',
            `Level-Tests je Tag: Median (10.–90. Perzentil) ${dist(T)}, Mittel ${f1(mean(T))}; ruhig ${dist(perDay(r.tests, quiet))}, bewegt ${dist(perDay(r.tests, moving))}.  `,
            `Zweittests je Tag: ${dist(S)}, Mittel ${f1(mean(S))}; ruhig ${dist(perDay(r.second, quiet))}, bewegt ${dist(perDay(r.second, moving))}.  `,
            `Datenlücken im Zeitraum: ${r.gaps} (zusammen ${r.missingMin} fehlende Minuten).`,
            '',
            '| q | vorläufig je Tag roh: Median (P10–P90) | Mittel | zusammengefasst: Median (P10–P90) | Mittel | ruhig / bewegt (zus., Median) | Tage ohne Marker | Summe |',
            '|---|---|---|---|---|---|---|---|',
          );
        }
        const pr = perDay(r.prov, cd);
        const pd = perDay(r.provDedup, cd);
        const tot = pr.reduce((a, b) => a + b, 0);
        rows.push(
          `| ${Math.round(q * 100)} % | ${dist(pr)} | ${f1(mean(pr))} | ${dist(pd)} | ${f1(mean(pd))} | ${f0(pct(perDay(r.provDedup, quiet), 50))} / ${f0(pct(perDay(r.provDedup, moving), 50))} | ${pd.filter((x) => x === 0).length} | ${tot} |`,
        );
        const share = (m: Map<string, number>, keys: string[]) =>
          keys.map((k) => `${k} ${m.get(k) ?? 0}`).join(', ');
        const kinds = ['pdh', 'pdl', 'vah', 'val', 'hi4', 'lo4'];
        detail.push(
          `- q ${Math.round(q * 100)} %: nach Level×Art: ${share(
            r.byKindArt,
            kinds.flatMap((k) => [`${k}|A`, `${k}|B`]),
          )}; nach Seite×Art: ${share(r.bySide, ['up|A', 'up|B', 'down|A', 'down|B'])}; Endzustand (Menge): ${share(
            r.finals,
            [
              'bestaetigt',
              'verworfen:durchbruch',
              'verworfen:bedingung',
              'abgelaufen',
              'keine_aussage',
              'offen',
            ],
          )}; Minuten Zweittest→vorläufig Median ${f0(pct(r.tToProv, 50))} / P90 ${f0(pct(r.tToProv, 90))}; vorläufig→Entscheidung Median ${f0(pct(r.tToDecide, 50))} / P90 ${f0(pct(r.tToDecide, 90))}`,
        );
        (json.results as unknown[]).push({
          sym,
          bandBp,
          q,
          sepAtr,
          levels: lvKinds,
          days: cd.length,
          tests: perDay(r.tests, cd),
          second: perDay(r.second, cd),
          prov: pr,
          provDedup: pd,
          byKindArt: Object.fromEntries(r.byKindArt),
          bySide: Object.fromEntries(r.bySide),
          finals: Object.fromEntries(r.finals),
          tToProv: [pct(r.tToProv, 50), pct(r.tToProv, 90)],
          tToDecide: [pct(r.tToDecide, 50), pct(r.tToDecide, 90)],
          gaps: r.gaps,
          missingMin: r.missingMin,
        });
      }
      out.push(...rows, '', 'Aufteilung:', '', ...detail, '');
    }
  }
  process.stdout.write(out.join('\n') + '\n');
  if (v.json) writeFileSync(v.json, JSON.stringify(json));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
