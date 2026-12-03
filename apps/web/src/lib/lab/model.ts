// Berichtsseite des Setup-Labors (KONZEPT-DAILY-BIAS §4.2, LAB-3) – reine Darstellungslogik, getestet.
//
// Die Seite rechnet keine Kennzahl selbst: alle Zahlen kommen unverändert aus summary.json/events.jsonl/
// days.jsonl über die API. Hier stehen nur Formatierung, Navigation, Filtern/Sortieren der Ereignisliste und zwei
// reine Darstellungshilfen ohne Statistik – die laufende Summe der Tagesreihe für die Kurve (ihr Endwert muss
// summary.sumNet sein, die Seite zeigt eine Abweichung an) und das Auszählen der R-Werte für die Verteilung.
import type { LabDayJson, LabEventJson, LabInterval } from '@orderflow/core/lab-api';
import { LAB_HASH_RE, LAB_TRIAL_DIR_RE } from '@orderflow/core/lab-api';

// --------------------------------------------------------------------------------------------- Formatierung

const MINUS = '−';

/** Zahl mit Dezimalkomma und echtem Minuszeichen; „–" für null/undefined/NaN. */
export function num(x: number | null | undefined, k = 3): string {
  if (x === null || x === undefined || !Number.isFinite(x)) return '–';
  const s = Math.abs(x).toFixed(k).replace('.', ',');
  const zero = Number(Math.abs(x).toFixed(k)) === 0;
  return x < 0 && !zero ? `${MINUS}${s}` : s;
}

/** Mit Vorzeichen (+/−). */
export function signed(x: number | null | undefined, k = 3): string {
  if (x === null || x === undefined || !Number.isFinite(x)) return '–';
  const s = num(x, k);
  return x > 0 && Number(x.toFixed(k)) !== 0 ? `+${s}` : s;
}

/** 90-%-Bereich „[lo; hi]". */
export function iv(i: LabInterval | null | undefined, k = 3): string {
  return i ? `[${num(i.lo, k)}; ${num(i.hi, k)}]` : '[–]';
}

/** Anteil als Prozent. */
export function pct(x: number | null | undefined, k = 1): string {
  return x === null || x === undefined || !Number.isFinite(x) ? '–' : `${num(x * 100, k)} %`;
}

/** Ganze Zahl mit schmalem Tausenderpunkt. */
export function int(x: number | null | undefined): string {
  if (x === null || x === undefined || !Number.isFinite(x)) return '–';
  const s = String(Math.abs(Math.round(x))).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return x < 0 ? `${MINUS}${s}` : s;
}

/** Preis aus price_unit (10^-priceDecimals) mit Dezimalkomma; Bruchteile (Bandkanten) gerundet. */
export function price(units: number | null | undefined, priceDecimals: number | undefined): string {
  if (units === null || units === undefined || !Number.isFinite(units)) return '–';
  if (priceDecimals === undefined) return String(units);
  const v = units / 10 ** priceDecimals;
  const [a, b] = Math.abs(v).toFixed(priceDecimals).split('.') as [string, string | undefined];
  const s = a.replace(/\B(?=(\d{3})+(?!\d))/g, '.') + (b ? `,${b}` : '');
  return v < 0 ? `${MINUS}${s}` : s;
}

/** Minute der Sitzung (0 = 00:00 UTC) → „HH:MM". */
export function minuteOfDay(m: number | null | undefined): string {
  if (m === null || m === undefined || !Number.isInteger(m) || m < 0 || m >= 1440) return '–';
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

/**
 * Kennzahl eines Kontextfilters mit Einheit (Review N5): Funding-Satz F3 in Prozent je Abrechnung (Werte um 0,001 %),
 * sonst die dimensionslosen Kennzahlen des Filters (K4, z-Werte, Lage in VA-Breiten).
 */
export function contextValueText(kind: string, value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '–';
  if (kind === 'funding_sign') return `F3 ${signed(value * 100, 4)} %`;
  if (kind === 'funding_extreme') return `zF ${signed(value, 2)}`;
  if (kind === 'trend7') return `K4 ${signed(value, 2)}`;
  if (kind === 'oi_price') return `z ${signed(value, 2)}`;
  if (kind === 'open_location') return `Lage ${signed(value, 2)} VA-Breiten`;
  return signed(value, 4);
}

export const shortHash = (h: string, n = 12): string => h.slice(0, n);

// --------------------------------------------------------------------------------------------- Texte

export const EXIT_TEXT: Record<string, string> = {
  target: 'Ziel',
  invalidated: 'invalidiert',
  acceptance: 'Akzeptanz',
  time: 'Zeit (23:58)',
};

export const ROLE_TEXT: Record<string, string> = {
  setup: 'Setup',
  no_filter: 'ohne Filter',
  no_trigger: 'ohne Auslöser',
};

export const SIDE_TEXT: Record<string, string> = { long: 'Long', short: 'Short' };

export const LEVEL_TEXT: Record<string, string> = {
  vp_vah: 'VP-VAH',
  vp_val: 'VP-VAL',
  vp_poc: 'VP-POC',
  tpo_vah: 'TPO-VAH',
  tpo_val: 'TPO-VAL',
  tpo_poc: 'TPO-POC',
  pdh: 'Vortageshoch',
  pdl: 'Vortagestief',
};

export const levelText = (k: string): string => LEVEL_TEXT[k] ?? k;

/** CSS-Klasse eines Etiketts: „zu wenige Fälle" grau, „auffällig" hervorgehoben (kein Grün: kein Kaufsignal). */
export function labelClass(label: string | null | undefined): string {
  if (!label) return 'lbl-none';
  if (label.startsWith('zu wenige')) return 'lbl-few';
  if (label.startsWith('auffällig')) return 'lbl-notable';
  if (label.includes('Zusammenbruch')) return 'lbl-broken';
  return 'lbl-plain';
}

export const isFew = (label: string | null | undefined): boolean =>
  !!label && label.startsWith('zu wenige');

// --------------------------------------------------------------------------------------------- Navigation

export type LabRoute =
  | { view: 'overview' }
  | { view: 'detail'; hash: string; trial: string | null }
  | { view: 'invalid'; raw: string };

/** Hash der Seite → Ansicht: `#/` Übersicht, `#/s/<setup-hash>[/<versuchsordner>]` Detail. */
export function parseRoute(hash: string): LabRoute {
  const h = hash.replace(/^#/, '');
  if (h === '' || h === '/') return { view: 'overview' };
  const m = /^\/s\/([^/]+)(?:\/([^/]+))?$/.exec(h);
  if (!m || !LAB_HASH_RE.test(m[1]!) || (m[2] !== undefined && !LAB_TRIAL_DIR_RE.test(m[2])))
    return { view: 'invalid', raw: h.slice(0, 120) };
  return { view: 'detail', hash: m[1]!, trial: m[2] ?? null };
}

export function routeHref(r: LabRoute): string {
  if (r.view === 'detail') return `#/s/${r.hash}${r.trial ? `/${r.trial}` : ''}`;
  return '#/';
}

export const detailHref = (hash: string, trial: string | null = null): string =>
  routeHref({ view: 'detail', hash, trial });

/** API-Pfad einer Ansicht (Muster vorher geprüft). */
export function apiPath(r: LabRoute): string | null {
  if (r.view === 'overview') return '/api/v1/lab/results';
  if (r.view === 'detail')
    return `/api/v1/lab/results/${r.hash}${r.trial ? `/${encodeURIComponent(r.trial)}` : ''}`;
  return null;
}

// --------------------------------------------------------------------------------------------- Chart-Sprung

/** Datenbereich eines Symbols im Chart (aus /api/v1/symbols, ms). */
export interface ChartRange {
  dataFrom: number;
  dataTo: number;
}

/** Zeitpunkt (s) des Einstiegs, sonst der Berührung. */
export function eventTimeSec(
  e: Pick<LabEventJson, 'day' | 'entryMin' | 'touchMin'>,
): number | null {
  const m = e.entryMin ?? e.touchMin;
  const d = Date.parse(`${e.day}T00:00:00Z`);
  if (m === null || m === undefined || !Number.isFinite(d)) return null;
  return d / 1000 + m * 60;
}

/**
 * Link in den Chart (gleicher Ursprung, `at=` zentriert auf die Zeit) – nur, wenn der Chart das Symbol zu dieser Zeit
 * hat (Trades ab 2026-06-10, KONZEPT-DAILY-BIAS §4.2); sonst null (ältere Ereignisse: Minutenansicht erst LAB-3b).
 */
export function chartHref(
  e: Pick<LabEventJson, 'day' | 'sym' | 'entryMin' | 'touchMin'>,
  ranges: Record<string, ChartRange> | null,
): string | null {
  const t = eventTimeSec(e);
  const r = ranges?.[e.sym];
  if (t === null || !r || t * 1000 < r.dataFrom || t * 1000 >= r.dataTo) return null;
  return `./?sym=${encodeURIComponent(e.sym)}&tf=1m&at=${t}`;
}

// --------------------------------------------------------------------------------------------- Ereignisliste

export interface EventFilter {
  sym: string;
  side: string;
  exit: string;
  /** 'win' = R nach Kosten > 0, 'loss' = < 0 */
  result: '' | 'win' | 'loss';
  minConfluence: number;
  period: string;
}

export const NO_FILTER: EventFilter = {
  sym: '',
  side: '',
  exit: '',
  result: '',
  minConfluence: 1,
  period: '',
};

export type EventSort = 'date' | 'rNet' | 'rGross' | 'confluence';

export function filterEvents(es: readonly LabEventJson[], f: EventFilter): LabEventJson[] {
  return es.filter(
    (e) =>
      (!f.sym || e.sym === f.sym) &&
      (!f.side || e.side === f.side) &&
      (!f.exit || e.exit === f.exit) &&
      (f.result !== 'win' || (e.rNet ?? 0) > 0) &&
      (f.result !== 'loss' || (e.rNet ?? 0) < 0) &&
      e.confluence >= f.minConfluence &&
      (!f.period || e.period === f.period),
  );
}

/** Stabil sortiert; bei Gleichstand nach Datum, Symbol, Ereignis-Id (Reihenfolge der Datei). */
export function sortEvents(
  es: readonly LabEventJson[],
  by: EventSort,
  desc: boolean,
): LabEventJson[] {
  const key = (e: LabEventJson): number | string =>
    by === 'date'
      ? `${e.day} ${String(e.entryMin ?? 0).padStart(4, '0')}`
      : by === 'confluence'
        ? e.confluence
        : ((by === 'rNet' ? e.rNet : e.rGross) ?? Number.NEGATIVE_INFINITY);
  const idx = new Map(es.map((e, i) => [e, i]));
  return [...es].sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    const c = ka < kb ? -1 : ka > kb ? 1 : 0;
    return (desc ? -c : c) || idx.get(a)! - idx.get(b)!;
  });
}

// --------------------------------------------------------------------------------------------- Kurve, Verteilung

export interface CumPoint {
  date: string;
  /** laufende Summe R nach bzw. vor Kosten bis einschließlich dieses Tages */
  net: number;
  gross: number;
  n: number;
}

/** Laufende Summe der Tagesreihe (eine Zeile je Tag; Tage ohne Ereignis tragen 0 bei). */
export function cumulative(days: readonly LabDayJson[], period = 'development'): CumPoint[] {
  let net = 0;
  let gross = 0;
  let n = 0;
  return days
    .filter((d) => d.period === period)
    .map((d) => {
      net += d.sumNet;
      gross += d.sumGross;
      n += d.n;
      return { date: d.date, net, gross, n };
    });
}

export interface Bin {
  lo: number;
  hi: number;
  count: number;
}

/**
 * R-Werte in Klassen der Breite `width` (halboffen [lo, hi)), Ränder bei −1,5 und +1,5 R; Werte außerhalb landen in
 * der ersten bzw. letzten Klasse. Reines Auszählen.
 */
export function histogram(values: readonly number[], width = 0.25, lo = -1.5, hi = 1.5): Bin[] {
  const n = Math.round((hi - lo) / width);
  const bins: Bin[] = Array.from({ length: n }, (_, i) => ({
    lo: lo + i * width,
    hi: lo + (i + 1) * width,
    count: 0,
  }));
  for (const v of values) {
    if (!Number.isFinite(v)) continue;
    const i = Math.min(n - 1, Math.max(0, Math.floor((v - lo) / width + 1e-9)));
    bins[i]!.count++;
  }
  return bins;
}

/** Sinnvolle y-Skala einer Kurve: [min, max] inklusive 0. */
export function extent(xs: readonly number[]): [number, number] {
  let a = 0;
  let b = 0;
  for (const x of xs) {
    if (x < a) a = x;
    if (x > b) b = x;
  }
  return a === b ? [a - 1, b + 1] : [a, b];
}
