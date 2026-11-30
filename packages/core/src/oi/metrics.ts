// Parser der Binance-Archivdateien futures/um/daily/metrics/<S>/<S>-metrics-<D>.csv (Etappe B2a,
// KONZEPT §13.12). Reine Funktion ohne Ein-/Ausgabe.
//
// Format (geprüft an allen Dateien BTCUSDT/ETHUSDT ab 2025-01-01, §13.12):
//   create_time,symbol,sum_open_interest,sum_open_interest_value,count_toptrader_long_short_ratio,
//   sum_toptrader_long_short_ratio,count_long_short_ratio,sum_taker_long_short_vol_ratio
//   2025-01-01 00:35:00,BTCUSDT,91327.1500000000000000,8572678650.7700000000000000,1.84441239,…
// - create_time: UTC „YYYY-MM-DD HH:MM:SS", 5-Minuten-Raster, Zeilen NICHT sortiert (00:00 steht oft
//   am Ende).
// - sum_open_interest: Menge in Basiswährung mit 16 Nachkommastellen; exakt in Lots (qty_decimals) –
//   eine Nicht-Null-Stelle jenseits davon verwirft die Datei (nie runden).
// - sum_open_interest_value (USDT) und die Verhältnisse: Dezimaltext, exakt übernommen (abschließende
//   Nullen entfernt). Leere Verhältnisfelder → null.
// - Null kommt im Archiv als „0E-16" (Java-BigDecimal) vor – gemessen an 8 BTC-Tagen, auch blockweise
//   (2025-07-21 16:20–17:05 mit leeren Verhältnissen). OI = 0 bzw. Wert = 0 ist für BTC/ETH kein
//   Marktzustand, sondern ein fehlender Messwert: solche Zeilen sind „ungültig", werden nicht
//   übernommen (der Slot zählt als fehlend) und gezählt (`invalid`). Exponentenschreibweise wird nur
//   für Null akzeptiert; jede andere führt zum Verwerfen der Datei.
//
// Zuordnung der Verhältnisspalten (gegen die REST-Endpunkte geprüft, §13.12):
//   count_toptrader_long_short_ratio → topAcc  (oi_5m.top_acc_ratio; topLongShortAccountRatio)
//   sum_toptrader_long_short_ratio   → topPos  (oi_5m.top_pos_ratio; topLongShortPositionRatio)
//   count_long_short_ratio           → acc     (oi_5m.acc_ratio;     globalLongShortAccountRatio)
//   sum_taker_long_short_vol_ratio   → taker   (oi_5m.taker_ratio;   takerlongshortRatio buySellRatio)
//
// Zeitbezug (gemessen 2026-11-30, KONZEPT §13.12): sum_open_interest_value = sum_open_interest ×
// Mark-Preis exakt. Im Archiv gibt es ZWEI Konventionen:
//   'at'      Wert = Stand zum Zeitpunkt create_time (Mark-Schluss der Minute [ts − 1 min, ts)); so
//             liefert auch REST openInterestHist, so sind alle Dateien ab 2026-11-16 und von Binance
//             neu erzeugte ältere Dateien.
//   'shifted' Wert = Stand bei create_time + 5 min (ältere Erzeugung; 2025-03-15…03-31 und
//             2025-06-13…2026-11-15, Stand 2026-11-30 – Binance erzeugt das Archiv offenbar gerade neu).
// classifyTimeRef bestimmt die Konvention je Datei aus den Mark-Preis-Klines desselben Tages; der
// Importer verschiebt 'shifted' um +5 min und verwirft 'unclear'.
//
// Duplikate (gleiche create_time): identische Zeilen werden verworfen und gezählt; widersprüchliche
// werden gezählt (mit Werten), vorläufig gilt die ERSTE in Dateireihenfolge; endgültig entscheidet
// resolveConflicts den Wert, der zum Mark-Preis passt (sonst wird die Datei verworfen).
import { DAY_MS } from '../constants.ts';
import { ParseError, parseDecimal } from '../parser/decimal.ts';
import type { SymbolSpec } from '../symbols.ts';

export const METRICS_HEADER = [
  'create_time',
  'symbol',
  'sum_open_interest',
  'sum_open_interest_value',
  'count_toptrader_long_short_ratio',
  'sum_toptrader_long_short_ratio',
  'count_long_short_ratio',
  'sum_taker_long_short_vol_ratio',
] as const;

export const OI_SLOT_MS = 300_000;
export const OI_SLOTS_PER_DAY = DAY_MS / OI_SLOT_MS; // 288

export interface OiRow {
  /** Zeitpunkt (ms, UTC), Vielfaches von 5 min */
  ts: number;
  /** Open Interest in Lots (qty_unit) */
  oi: number;
  /** Wert in USDT, kanonischer Dezimaltext */
  oiVal: string;
  topAcc: string | null;
  topPos: string | null;
  acc: string | null;
  taker: string | null;
}

export interface OiConflict {
  ts: number;
  kept: OiRow;
  dropped: OiRow;
}

export interface MetricsParse {
  /** nach ts sortiert, je Slot höchstens eine Zeile */
  rows: OiRow[];
  dataLines: number;
  dupIdentical: number;
  dupConflict: number;
  conflicts: OiConflict[];
  /** Zeilen mit OI = 0 oder Wert = 0 (fehlender Messwert, nicht übernommen), Zeitpunkte */
  invalid: number[];
  /** Slots des Tages ohne gültige Zeile (288 − rows.length) */
  missingSlots: number;
  /** fehlende Slots als Zeitpunkte (ms) */
  missing: number[];
}

export class MetricsError extends ParseError {}

const DEC = /^\d+(\.\d+)?$/;
/** Null in Exponentenschreibweise (z. B. „0E-16"); andere Exponenten werden abgelehnt. */
const ZERO_EXP = /^0(\.0+)?E[-+]?\d{1,3}$/;
const TIME = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/;

/** Dezimaltext ohne Vorzeichen/Exponent → kanonische Form (keine abschließenden Nullen, kein „.“ am Ende). */
export function canonDecimal(s: string, what: string): string {
  if (ZERO_EXP.test(s)) return '0';
  if (!DEC.test(s)) throw new MetricsError(`${what}: ungültige Dezimalzahl ${JSON.stringify(s)}`);
  let [i, f = ''] = s.split('.') as [string, string?];
  i = i.replace(/^0+(?=\d)/, '');
  f = f.replace(/0+$/, '');
  return f ? `${i}.${f}` : i;
}

function ratio(s: string, what: string): string | null {
  return s === '' ? null : canonDecimal(s, what);
}

/** „YYYY-MM-DD HH:MM:SS" (UTC) → ms; strikt (gültiges Datum, Rückumwandlung gleich). */
export function parseCreateTime(s: string): number {
  const m = TIME.exec(s);
  if (!m) throw new MetricsError(`create_time: Format ${JSON.stringify(s)}`);
  const t = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!);
  if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 19).replace('T', ' ') !== s)
    throw new MetricsError(`create_time: ungültig ${JSON.stringify(s)}`);
  return t;
}

const same = (a: OiRow, b: OiRow) =>
  a.oi === b.oi &&
  a.oiVal === b.oiVal &&
  a.topAcc === b.topAcc &&
  a.topPos === b.topPos &&
  a.acc === b.acc &&
  a.taker === b.taker;

/**
 * Liest den Inhalt einer metrics-CSV für `spec` und den UTC-Tag `day` (Tagesindex). Wirft
 * MetricsError bei falschem Kopf, fremdem Symbol, Zeit außerhalb des Tages oder des Rasters, falscher
 * Spaltenzahl oder Skala – die Datei wird dann ganz verworfen (keine Teilübernahme).
 */
export function parseMetricsCsv(text: string, spec: SymbolSpec, day: number): MetricsParse {
  const lines = text.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const strip = (l: string) => (l.endsWith('\r') ? l.slice(0, -1) : l);
  if (!lines.length) throw new MetricsError('leere Datei (Kopfzeile fehlt)');
  const head = strip(lines[0]!).replace(/^\uFEFF/, '');
  if (head !== METRICS_HEADER.join(','))
    throw new MetricsError(`Kopfzeile unerwartet: ${JSON.stringify(head.slice(0, 300))}`);
  const dayStart = day * DAY_MS;
  const byTs = new Map<number, OiRow>();
  let dupIdentical = 0;
  let dupConflict = 0;
  const conflicts: OiConflict[] = [];
  const invalid: number[] = [];
  for (let n = 1; n < lines.length; n++) {
    const line = strip(lines[n]!);
    const at = `Zeile ${n + 1}`;
    if (line === '') throw new MetricsError(`${at}: leer`);
    const f = line.split(',');
    if (f.length !== METRICS_HEADER.length)
      throw new MetricsError(`${at}: ${f.length} statt ${METRICS_HEADER.length} Spalten`);
    let row: OiRow;
    try {
      if (f[1] !== spec.name)
        throw new MetricsError(`Symbol ${JSON.stringify(f[1])} ≠ ${spec.name}`);
      const ts = parseCreateTime(f[0]!);
      if (ts < dayStart || ts >= dayStart + DAY_MS)
        throw new MetricsError(`create_time ${f[0]} außerhalb des Tages`);
      if (ts % OI_SLOT_MS !== 0)
        throw new MetricsError(`create_time ${f[0]} nicht auf dem 5-Minuten-Raster`);
      row = {
        ts,
        oi: ZERO_EXP.test(f[2]!) ? 0 : parseDecimal(f[2]!, spec.qtyDecimals, 'sum_open_interest'),
        oiVal: canonDecimal(f[3]!, 'sum_open_interest_value'),
        topAcc: ratio(f[4]!, 'count_toptrader_long_short_ratio'),
        topPos: ratio(f[5]!, 'sum_toptrader_long_short_ratio'),
        acc: ratio(f[6]!, 'count_long_short_ratio'),
        taker: ratio(f[7]!, 'sum_taker_long_short_vol_ratio'),
      };
    } catch (e) {
      throw new MetricsError(`${at}: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (row.oi === 0 || row.oiVal === '0') {
      invalid.push(row.ts);
      continue;
    }
    const prev = byTs.get(row.ts);
    if (!prev) byTs.set(row.ts, row);
    else if (same(prev, row)) dupIdentical++;
    else {
      dupConflict++;
      conflicts.push({ ts: row.ts, kept: prev, dropped: row });
    }
  }
  const rows = [...byTs.values()].sort((a, b) => a.ts - b.ts);
  const missing: number[] = [];
  for (let t = dayStart; t < dayStart + DAY_MS; t += OI_SLOT_MS) if (!byTs.has(t)) missing.push(t);
  return {
    rows,
    dataLines: lines.length - 1,
    dupIdentical,
    dupConflict,
    conflicts,
    invalid: [...new Set(invalid)].sort((a, b) => a - b),
    missingSlots: missing.length,
    missing,
  };
}

/** Fehlende Slots als zusammenhängende Bereiche [von, bis] (ms, je einschließlich). */
export function slotRanges(ts: readonly number[]): [number, number][] {
  const out: [number, number][] = [];
  for (const t of ts) {
    const last = out[out.length - 1];
    if (last && t === last[1] + OI_SLOT_MS) last[1] = t;
    else out.push([t, t]);
  }
  return out;
}

export type OiTimeRef = 'at' | 'shifted' | 'unclear';

/** Höchstanteil vergleichbarer Zeilen, die NUR zur anderen Konvention passen (Datei sonst „gemischt"). */
export const TIME_REF_MAX_OTHER = 0.02;

export interface TimeRefResult {
  ref: OiTimeRef;
  /** Zeilen mit beiden Vergleichskursen */
  n: number;
  /**
   * Zeilen mit oi_val = oi × Mark-Schluss (relativ ≤ 1e-6 = 0,01 bp; meist exakt auf den Cent, in
   * frühen Dateien bis ≈ 1e-8 Abweichung) bei Minute ts − 1 (at) bzw. ts + 4 (shifted).
   */
  atExact: number;
  shiftedExact: number;
  /** passt nur zu 'at' / nur zu 'shifted' / zu beiden (Kurs in den 5 min unverändert) / zu keiner */
  atOnly: number;
  shiftedOnly: number;
  both: number;
  neither: number;
  /** ohne exakten Treffer, aber näher an 'at' / an 'shifted' und höchstens 0,2 bp davon entfernt */
  nearAt: number;
  nearShifted: number;
  /**
   * fremde Zeilen der gewählten Konvention: passen nur zur anderen oder liegen ohne exakten Treffer
   * näher an ihr (bei 'unclear': das Maximum beider Richtungen)
   */
  other: number;
}

const EXACT = 1e-6;
/**
 * „nahe" (0,2 bp): eine Zeile ohne exakten Treffer zählt zu einer Konvention, wenn sie ihr näher ist und
 * höchstens so weit von ihr abweicht. Weiter entfernte Zeilen tragen keine Zeitinformation (z. B.
 * BTCUSDT 2026-10-15 11:00: 150 bp neben beiden Kursen). Gemessen an allen 1 396 Dateien (Stand
 * 2026-11-30 abends): fremd (exakt + nahe) höchstens 3 Zeilen je Datei; ohne die 0,2-bp-Grenze bis 14
 * (über 2 %, drei Dateien wären verworfen worden), mit 0,5 bp bis 5.
 */
const NEAR = 2e-5;

/** Passt der Wert der Zeile zu OI × Mark-Schluss der Minute mit Öffnungszeit `openTime`? */
function fits(r: OiRow, scale: number, close: number | undefined): boolean {
  if (close === undefined) return false;
  const v = Number(r.oiVal);
  return Math.abs(v - (r.oi / scale) * close) <= EXACT * v;
}

/**
 * Konvention einer Datei aus dem Mark-Preis (Schlusskurs je Minuten-Öffnungszeit; für die Zeile 00:00
 * braucht 'at' die Minute 23:59 des Vortags). Gezählt werden nur Zeilen mit beiden Vergleichskursen,
 * „passt" heißt auf 0,01 bp genau. Eine Zeile passt nur zu 'at', nur zu 'shifted', zu beiden (Kurs in
 * den 5 min unverändert, an ruhigen Tagen gemessen bis 11,5 %) oder zu keiner (frühe Dateien: Wert um
 * 0,03–2 bp neben dem Mark-Schluss, gemessen bis 49 % der Zeilen, davon ≈ 98 % näher an der eigenen
 * Konvention). Fremd sind Zeilen, die nur zur anderen Konvention exakt passen oder ohne exakten Treffer
 * nahe (≤ 0,2 bp) und näher an ihr liegen. 'at', wenn mindestens ein Viertel der Zeilen NUR zu 'at'
 * passt (gemessen min. 51 %) und höchstens TIME_REF_MAX_OTHER (2 %) fremd sind (gemessen max. 3 Zeilen
 * ≈ 1 %); 'shifted' umgekehrt;
 * sonst 'unclear' – gemischte Datei, nicht entscheidbar (z. B. ganz flacher Kurs) oder weniger als 48
 * vergleichbare Zeilen. Geprüft an allen 1 396 Dateien (KONZEPT §13.12).
 */
export function classifyTimeRef(
  rows: readonly OiRow[],
  spec: SymbolSpec,
  markClose: (openTime: number) => number | undefined,
): TimeRefResult {
  const scale = 10 ** spec.qtyDecimals;
  const c = {
    n: 0,
    atExact: 0,
    shiftedExact: 0,
    atOnly: 0,
    shiftedOnly: 0,
    both: 0,
    neither: 0,
    nearAt: 0,
    nearShifted: 0,
  };
  for (const r of rows) {
    const a = markClose(r.ts - 60_000);
    const b = markClose(r.ts + 240_000);
    if (a === undefined || b === undefined) continue;
    c.n++;
    const fa = fits(r, scale, a);
    const fb = fits(r, scale, b);
    if (fa) c.atExact++;
    if (fb) c.shiftedExact++;
    if (fa && fb) c.both++;
    else if (fa) c.atOnly++;
    else if (fb) c.shiftedOnly++;
    else {
      c.neither++;
      // keine exakt: liegt sie nahe (≤ 0,2 bp) und näher an einer Konvention? (sonst keiner)
      const v = Number(r.oiVal);
      const q = r.oi / scale;
      const ea = Math.abs(v - q * a);
      const eb = Math.abs(v - q * b);
      if (ea < eb && ea <= NEAR * v) c.nearAt++;
      else if (eb < ea && eb <= NEAR * v) c.nearShifted++;
    }
  }
  const max = c.n * TIME_REF_MAX_OTHER;
  let ref: OiTimeRef = 'unclear';
  // fremd = passt nur zur anderen Konvention oder liegt (ohne exakten Treffer) näher an ihr
  const otherAt = c.shiftedOnly + c.nearShifted;
  const otherShifted = c.atOnly + c.nearAt;
  if (c.n >= 48 && c.atOnly >= c.n / 4 && otherAt <= max) ref = 'at';
  else if (c.n >= 48 && c.shiftedOnly >= c.n / 4 && otherShifted <= max) ref = 'shifted';
  const other =
    ref === 'at' ? otherAt : ref === 'shifted' ? otherShifted : Math.max(otherAt, otherShifted);
  return { ref, ...c, other };
}

/**
 * Widersprüchliche Duplikate auflösen: je Zeitpunkt gilt der Wert, der unter der Konvention `ref`
 * zum Mark-Preis passt. Passt keiner oder mehr als einer (oder fehlt der Kurs), wird die Datei
 * verworfen (MetricsError). Ohne Konflikte unverändert.
 */
export function resolveConflicts(
  p: MetricsParse,
  ref: 'at' | 'shifted',
  spec: SymbolSpec,
  markClose: (openTime: number) => number | undefined,
): OiRow[] {
  if (!p.conflicts.length) return p.rows;
  const scale = 10 ** spec.qtyDecimals;
  const off = ref === 'at' ? -60_000 : 240_000;
  const cands = new Map<number, OiRow[]>();
  for (const x of p.conflicts) {
    const l = cands.get(x.ts) ?? [x.kept];
    l.push(x.dropped);
    cands.set(x.ts, l);
  }
  const win = new Map<number, OiRow>();
  for (const [ts, l] of cands) {
    const ok = l.filter((r) => fits(r, scale, markClose(ts + off)));
    const distinct = new Map(ok.map((r) => [`${r.oi}|${r.oiVal}`, r]));
    if (distinct.size !== 1)
      throw new MetricsError(
        `widersprüchliche Duplikate bei ${new Date(ts).toISOString()}: ${distinct.size} von ${l.length} Werten passen zum Mark-Preis`,
      );
    win.set(ts, [...distinct.values()][0]!);
  }
  return p.rows.map((r) => win.get(r.ts) ?? r);
}
