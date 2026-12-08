// CVD-Divergenz am Level – Häufigkeits-Auszählung M1 (docs/KONZEPT-CVD-DIVERGENZ.md §9). Nur auf dem Mac, nur lesend:
// liest die Forschungsbasis (<Hauptrepo>/data/research/v2, Tagesdateien aus den Vision-aggTrades), füttert den
// Rechenkern @orderflow/core/cvd-div Kerze für Kerze und zählt NUR Häufigkeiten (Tests, Zweittests, Marker) und
// Verweildauern (vorläufig → Entscheidung). Es wird nichts über den Kursverlauf nach einem Marker ausgewertet; die
// Aufteilung der Entscheidungen in „bestätigt" und „verworfen" wird bewusst NICHT ausgegeben (Konzept §4.8).
//
// Datensperre (KONZEPT-DAILY-BIAS §3.5, README „Sperre"): gelesen werden nur Tage bis DEV_TO (2026-08-31); ein
// späteres --to wird abgelehnt. Kein Eintrag in trials.jsonl, kein Labor-Versuch.
//
//   node apps/research/src/cvd-div-count.ts [--from 2026-06-11] [--to 2026-08-31] [--symbols BTCUSDT,ETHUSDT]
//        [--source agg|kline] [--band 5] [--qs 5,8,12] [--seps 1,2,3] [--groups tag,tag+4h] [--ks 3]
//        [--json DATEI] [--research DIR]
//
// --source agg (Standard): Kerzen und Kauf/Verkauf aus den aggTrades (= bar_1m, dieselbe Taker-Seite wie die
// CVD-Linie im Chart). Erster Zähltag 2026-06-11: so liegen Vorlauf- und Leveltag (06-10) schon im Regime B
// (vollständige aggTrades). Vor 2026-06-10 (Regime A) fehlen Tail-Fills; dort --source kline (OHLC und Taker-Kauf der
// Binance-Kline, Verkauf = Volumen − Taker-Kauf) als Gegenprobe der Häufigkeit.
import { DAY_MS, formatDay, MINUTE_MS, parseDay } from '@orderflow/core';
import {
  DIV_DAY_LEVELS,
  DIV_DEFAULTS,
  DIV_EXT_LEVELS,
  DivergenceRunner,
  dayLevelsFromPrev,
  type DayLevels,
  type DivCandle,
  type DivEvent,
  type DivLevelKind,
  type DivMarker,
  type DivParams,
} from '@orderflow/core/cvd-div';
import type { RowVolume } from '@orderflow/core/lab';
import { DEV_FROM, DEV_TO } from '@orderflow/core/lab';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { ResearchDay } from './day.ts';
import { readDayChecked, readManifest } from './lab/store.ts';
import { defaultResearchDir } from './paths.ts';

/** Erster Tag mit vollständigen aggTrades (Regime B) */
const REGIME_B_FIRST = '2026-06-10';

export interface DayInfo {
  day: number;
  candles: DivCandle[];
  /** mittlere 1-min-Spanne in Bp des Schlusskurses (Maß für ruhig/bewegt) */
  rangeBp: number;
  profile: RowVolume | null;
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

/**
 * Vortags-Level je Tag in [from, to]: ausschließlich aus Tag d − 1 (Kerzen für pdh/pdl, Profil für VAH/VAL); fehlt der
 * Vortag oder hat er keine Kerzen → keine Level. Rein.
 */
export function levelsByDay(
  days: ReadonlyMap<number, Pick<DayInfo, 'candles' | 'profile'>>,
  from: number,
  to: number,
): Map<number, DayLevels> {
  const out = new Map<number, DayLevels>();
  for (let d = from; d <= to; d++) {
    const prev = days.get(d - 1);
    out.set(
      d,
      prev && prev.candles.length
        ? dayLevelsFromPrev(d, prev.candles, prev.profile)
        : { day: d, pdh: null, pdl: null, vah: null, val: null },
    );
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

/** Endzustand für die Zählung: bestätigt und verworfen werden absichtlich zusammengefasst. */
export type CountFinal = 'entschieden' | 'abgelaufen' | 'keine_aussage' | 'offen';

/** Ergebnis eines Laufs (ein Symbol, ein Parametersatz) über die gezählten Tage. */
export interface CountResult {
  days: number[];
  tests: Map<number, number>;
  second: Map<number, number>;
  /** vorläufige Marker je Tag (roh, je Level-Tracker) und zusammengefasst (Seite, Zeitpunkt) */
  prov: Map<number, number>;
  provDedup: Map<number, number>;
  byKind: Map<string, number>;
  finals: Map<CountFinal, number>;
  /** Minuten Zweittest bekannt → vorläufig; vorläufig → Entscheidung (nur entschiedene) */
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
    byKind: new Map(),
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
    if (e.type === 'marker' && counted.has(e.marker.id)) {
      last.set(e.marker.id, e.marker); // Entscheidung eines gezählten Markers, auch am Folgetag
      continue;
    }
    const d = dayOf(e.t);
    if (!countDays.has(d)) continue;
    if (e.type === 'gap') {
      r.gaps++;
      r.missingMin += e.missingMin;
    } else if (e.type === 'test') {
      inc(r.tests, d);
      if (e.second) inc(r.second, d);
    } else if (e.type === 'marker' && e.marker.state === 'vorlaeufig') {
      const m = e.marker;
      counted.add(m.id);
      last.set(m.id, m);
      inc(r.prov, d);
      const key = `${m.side}|${m.tProv}`;
      if (!dedup.has(key)) {
        dedup.add(key);
        inc(r.provDedup, d);
      }
      inc(r.byKind, m.kind);
      r.tToProv.push((m.tProv - (m.start2 + MINUTE_MS)) / MINUTE_MS);
    }
  }
  for (const m of last.values()) {
    const f: CountFinal =
      m.state === 'bestaetigt' || m.state === 'verworfen'
        ? 'entschieden'
        : m.state === 'vorlaeufig'
          ? 'offen'
          : m.state;
    inc(r.finals, f);
    if (f === 'entschieden') r.tToDecide.push((m.tDecided! - m.tProv) / MINUTE_MS);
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
  // ein Tag Vorlauf (Level und ATR-/4-h-Fenster); nie über `to` (≤ DEV_TO) hinaus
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
  return { days, levels: levelsByDay(days, from, to) };
}

const f1 = (x: number) =>
  Number.isFinite(x) ? (Math.round(x * 10) / 10).toString().replace('.', ',') : '–';
const f0 = (x: number) => (Number.isFinite(x) ? String(Math.round(x)) : '–');
const perDay = (m: Map<number, number>, days: readonly number[]) => days.map((d) => m.get(d) ?? 0);
const dist = (xs: number[]) => `${f0(pct(xs, 50))} (${f0(pct(xs, 10))}–${f0(pct(xs, 90))})`;
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const pctOf = (a: number, b: number) => (b ? `${f0((100 * a) / b)} %` : '–');

const GROUPS: Record<string, readonly DivLevelKind[]> = {
  tag: DIV_DAY_LEVELS,
  'tag+4h': [...DIV_DAY_LEVELS, ...DIV_EXT_LEVELS],
  '4h': DIV_EXT_LEVELS,
};

function main(argv: string[]): void {
  const { values: v } = parseArgs({
    args: argv,
    options: {
      from: { type: 'string', default: '2026-06-11' },
      to: { type: 'string', default: DEV_TO },
      symbols: { type: 'string', default: 'BTCUSDT,ETHUSDT' },
      source: { type: 'string', default: 'agg' },
      band: { type: 'string', default: String(DIV_DEFAULTS.bandBp) },
      qs: { type: 'string', default: '5,8,12' },
      seps: { type: 'string', default: '1,2,3' },
      groups: { type: 'string', default: 'tag,tag+4h' },
      ks: { type: 'string', default: String(DIV_DEFAULTS.decideAtr) },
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
  if (source === 'agg' && from - 1 < parseDay(REGIME_B_FIRST))
    process.stderr.write(
      `Hinweis: Vorlauf/Zähltage vor ${REGIME_B_FIRST} mit unvollständigen aggTrades (Regime A)\n`,
    );
  const researchDir = v.research ?? defaultResearchDir();
  const bandBp = Number(v.band);
  const qs = v.qs.split(',').map((x) => Number(x) / 100);
  const seps = v.seps.split(',').map(Number);
  const ks = v.ks.split(',').map(Number);
  const groups = v.groups.split(',');
  for (const g of groups) if (!GROUPS[g]) throw new Error(`--groups: unbekannt ${g}`);
  if (!(bandBp > 0) || [...seps, ...ks].some((x) => !(x > 0)) || qs.some((q) => !(q >= 0)))
    throw new Error('--band/--seps/--ks/--qs ungültig');
  const out: string[] = [];
  const results: unknown[] = [];
  out.push(
    `# CVD-Divergenz – Häufigkeit (M1), ${v.from} … ${v.to}, Quelle ${source}, Band ± ${bandBp} Bp`,
    '',
    'Nur Häufigkeiten und Verweildauern. Die Aufteilung der Entscheidungen in bestätigt/verworfen wird nicht ausgegeben.',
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
    const candles: DivCandle[] = [];
    for (let d = from - 1; d <= to; d++)
      for (const c of days.get(d)?.candles ?? []) candles.push(c);
    out.push(
      `## ${sym}`,
      '',
      `Tage gezählt: ${cd.length}; mittlere 1-min-Spanne je Tag: Median ${f1(medRange)} Bp (ruhig = höchstens Median: ${quiet.length} Tage, bewegt: ${moving.length} Tage).`,
      '',
      '| Level | klar weg | q | k | Tests/Tag | Zweittests/Tag | Marker/Tag Median (P10–P90) | Mittel | ruhig / bewegt | Tage ohne | Summe | davon 4 h | vorläufig→Entscheidung min: P25 / Median / P75 / P90 | abgelaufen | Lücke |',
      '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
    );
    for (const g of groups)
      for (const sepAtr of seps)
        for (const decideAtr of ks)
          for (const q of qs) {
            const params: DivParams = {
              ...DIV_DEFAULTS,
              bandBp,
              q,
              sepAtr,
              decideAtr,
              levels: GROUPS[g]!,
            };
            const runner = new DivergenceRunner(params);
            const ev: DivEvent[] = [];
            for (const c of candles) {
              const d = Math.floor(c.t / DAY_MS);
              for (const e of runner.push(c, levels.get(d) ?? null)) ev.push(e);
            }
            const r = countEvents(ev, countDays);
            const pd = perDay(r.provDedup, cd);
            const tot = perDay(r.prov, cd).reduce((a, b) => a + b, 0);
            const ext = (r.byKind.get('hi4') ?? 0) + (r.byKind.get('lo4') ?? 0);
            const nMark = [...r.finals.values()].reduce((a, b) => a + b, 0);
            const D = r.tToDecide;
            out.push(
              `| ${g} | ${sepAtr} | ${Math.round(q * 100)} % | ${decideAtr} | ${f0(pct(perDay(r.tests, cd), 50))} | ${f0(pct(perDay(r.second, cd), 50))} | ${dist(pd)} | ${f1(mean(pd))} | ${f0(pct(perDay(r.provDedup, quiet), 50))} / ${f0(pct(perDay(r.provDedup, moving), 50))} | ${pd.filter((x) => x === 0).length} | ${tot} | ${ext} | ${f0(pct(D, 25))} / ${f0(pct(D, 50))} / ${f0(pct(D, 75))} / ${f0(pct(D, 90))} | ${pctOf(r.finals.get('abgelaufen') ?? 0, nMark)} | ${r.finals.get('keine_aussage') ?? 0} |`,
            );
            results.push({
              sym,
              group: g,
              bandBp,
              q,
              sepAtr,
              decideAtr,
              days: cd.length,
              tests: perDay(r.tests, cd),
              second: perDay(r.second, cd),
              prov: perDay(r.prov, cd),
              provDedup: pd,
              byKind: Object.fromEntries(r.byKind),
              finals: Object.fromEntries(r.finals),
              tToProv: [pct(r.tToProv, 50), pct(r.tToProv, 90)],
              tToDecide: [25, 50, 75, 90].map((x) => pct(D, x)),
              gaps: r.gaps,
              missingMin: r.missingMin,
            });
          }
    out.push('');
  }
  process.stdout.write(out.join('\n') + '\n');
  if (v.json)
    writeFileSync(
      v.json,
      JSON.stringify({ from: v.from, to: v.to, source, defaults: DIV_DEFAULTS, results }),
    );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
