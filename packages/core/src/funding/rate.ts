// Funding-Sätze USDⓈ-M (Setup-Labor LAB-1, KONZEPT-DAILY-BIAS §5.1, §6.1, §10). Reine Funktionen ohne
// Ein-/Ausgabe: Parser des Binance-Archivs futures/um/monthly/fundingRate und der REST-Antwort
// GET /fapi/v1/fundingRate, Abrechnungszeitpunkt, Lückenprüfung.
//
// Format (geprüft 2026-12-02, KONZEPT-DAILY-BIAS §10):
//   Archiv  calc_time,funding_interval_hours,last_funding_rate
//           1735689600015,8,0.00010000
//           1737993600000,8,9.8E-7          ← kleine Sätze in Exponentenschreibweise
//   REST    {"symbol":"BTCUSDT","fundingTime":1735689600015,"fundingRate":"0.00010000",
//            "markPrice":"93549.66175177","rateType":"Regular"}
// - calc_time/fundingTime: ms, einige ms nach der vollen Stunde (gemessen bis 26 ms), in Archiv und REST
//   identisch. Gespeichert wird der Abrechnungszeitpunkt `ts` = volle Stunde (Schlüssel) und der
//   gelieferte Wert als `calcTime`; mehr als FUNDING_TS_TOLERANCE_MS Abstand zur vollen Stunde verwirft
//   die Datei bzw. Antwort.
// - Satz: Dezimaltext mit Vorzeichen, exakt übernommen und kanonisiert (keine abschließenden Nullen,
//   Exponent aufgelöst: „9.8E-7" → „0.00000098"); nie Gleitkomma.
// - Intervall: ganze Stunden (Archivspalte; REST liefert es nicht – dort aus dem Abstand zum Vorgänger
//   bzw. 8 h). Für BTCUSDT/ETHUSDT 2025-01 … 2026-12 durchgehend 8 h.
//
// Point-in-time (KONZEPT-DAILY-BIAS §6.1): ein Satz gilt in der Rückschau als verfügbar ab
// ts + FUNDING_AVAIL_DELAY_MS.
import { ParseError } from '../parser/decimal.ts';
import type { SymbolSpec } from '../symbols.ts';

export const FUNDING_HEADER = ['calc_time', 'funding_interval_hours', 'last_funding_rate'] as const;
export const HOUR_MS = 3_600_000;
/** Größter erlaubter Abstand von calc_time zur vollen Stunde. */
export const FUNDING_TS_TOLERANCE_MS = 60_000;
/** Verfügbarkeit in der Rückschau: Abrechnungszeitpunkt + 5 min (§6.1). */
export const FUNDING_AVAIL_DELAY_MS = 300_000;
/** Erlaubte Intervalle in Stunden (Binance kennt 1, 2, 4, 8). */
export const FUNDING_INTERVALS_H = [1, 2, 4, 8] as const;
/** Obergrenze |Satz| – Plausibilität (Binance-Deckel liegen bei ±0,3 % … ±3 %). */
export const FUNDING_RATE_ABS_MAX = 0.05;

export class FundingError extends ParseError {}

export interface FundingRow {
  /** Abrechnungszeitpunkt (ms, UTC), volle Stunde */
  ts: number;
  /** gelieferter Zeitpunkt (calc_time bzw. fundingTime, ms) */
  calcTime: number;
  /** Satz als kanonischer Dezimaltext mit Vorzeichen, z. B. „0.0001", „-0.00003076" */
  rate: string;
  /** Intervall in Stunden; null, wenn die Quelle es nicht liefert (REST) */
  intervalH: number | null;
  /** Mark-Preis bei der Abrechnung (nur REST; Archiv: null) */
  markPrice: string | null;
}

const DEC = /^(-?)(\d+)(?:\.(\d+))?$/;
const EXP = /^(-?)(\d+)(?:\.(\d+))?[eE]([-+]?\d{1,3})$/;

/**
 * Dezimaltext (Vorzeichen erlaubt, Exponent erlaubt) → kanonischer Dezimaltext: keine führenden
 * Nullen im Ganzteil, keine abschließenden Nullen, kein „-0". Exakt (Zeichenkettenarithmetik).
 */
export function canonSignedDecimal(s: string, what: string): string {
  let sign: string;
  let digits: string;
  let point: number; // Stellen vor dem Komma in `digits`
  const d = DEC.exec(s);
  if (d) {
    sign = d[1]!;
    digits = d[2]! + (d[3] ?? '');
    point = d[2]!.length;
  } else {
    const e = EXP.exec(s);
    if (!e) throw new FundingError(`${what}: ungültige Dezimalzahl ${JSON.stringify(s)}`);
    sign = e[1]!;
    digits = e[2]! + (e[3] ?? '');
    point = e[2]!.length + Number(e[4]);
  }
  if (point <= 0) {
    digits = '0'.repeat(1 - point) + digits;
    point = 1;
  } else if (point > digits.length) digits = digits + '0'.repeat(point - digits.length);
  const int = digits.slice(0, point).replace(/^0+(?=\d)/, '');
  const frac = digits.slice(point).replace(/0+$/, '');
  const out = frac ? `${int}.${frac}` : int;
  return out === '0' ? '0' : sign + out;
}

/**
 * Text einer PostgreSQL-numeric-Spalte (nie Exponent) → dieselbe kanonische Form wie der Parser
 * (keine abschließenden Nullen, kein „-0").
 */
export function canonNumericText(s: string): string {
  const t = s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
  return t === '-0' ? '0' : t;
}

/** Volle Stunde zu calc_time; wirft, wenn calc_time mehr als die Toleranz davon abweicht. */
export function settlementTs(calcTime: number, what = 'calc_time'): number {
  if (!Number.isSafeInteger(calcTime) || calcTime <= 0)
    throw new FundingError(`${what}: ungültig ${String(calcTime)}`);
  const ts = Math.round(calcTime / HOUR_MS) * HOUR_MS;
  if (Math.abs(calcTime - ts) > FUNDING_TS_TOLERANCE_MS)
    throw new FundingError(
      `${what} ${calcTime} liegt ${calcTime - ts} ms neben der vollen Stunde (erlaubt ±${FUNDING_TS_TOLERANCE_MS})`,
    );
  return ts;
}

function checkRate(rate: string, what: string): string {
  if (Math.abs(Number(rate)) > FUNDING_RATE_ABS_MAX)
    throw new FundingError(`${what}: Satz ${rate} unplausibel (|Satz| > ${FUNDING_RATE_ABS_MAX})`);
  return rate;
}

export interface FundingConflict {
  ts: number;
  kept: FundingRow;
  dropped: FundingRow;
}

export interface FundingParse {
  /** nach ts sortiert, je Abrechnung höchstens eine Zeile */
  rows: FundingRow[];
  dataLines: number;
  dupIdentical: number;
  dupConflict: number;
  conflicts: FundingConflict[];
  /** Sätze, die im Archiv in Exponentenschreibweise standen */
  expNotation: number;
}

const sameRow = (a: FundingRow, b: FundingRow) =>
  a.rate === b.rate && a.intervalH === b.intervalH && a.markPrice === b.markPrice;

/** „YYYY-MM" → [Beginn, Ende) in ms (UTC). */
export function monthRange(month: string): [number, number] {
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  if (!m || +m[2]! < 1 || +m[2]! > 12) throw new FundingError(`Monat ungültig: ${month}`);
  return [Date.UTC(+m[1]!, +m[2]! - 1, 1), Date.UTC(+m[1]!, +m[2]!, 1)];
}

/**
 * Inhalt einer fundingRate-Monats-CSV für `month` („YYYY-MM"). Wirft FundingError bei falschem Kopf,
 * Spaltenzahl, Zeit außerhalb des Monats oder neben der vollen Stunde, unzulässigem Intervall oder
 * unplausiblem Satz – die Datei wird dann ganz verworfen. Duplikate: identische werden gezählt und
 * verworfen; widersprüchliche gezählt, die erste gilt (der Importer verwirft die Datei, wenn es welche gibt).
 */
export function parseFundingCsv(text: string, month: string): FundingParse {
  const [from, to] = monthRange(month);
  const lines = text.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const strip = (l: string) => (l.endsWith('\r') ? l.slice(0, -1) : l);
  if (!lines.length) throw new FundingError('leere Datei (Kopfzeile fehlt)');
  const head = strip(lines[0]!).replace(/^\uFEFF/, '');
  if (head !== FUNDING_HEADER.join(','))
    throw new FundingError(`Kopfzeile unerwartet: ${JSON.stringify(head.slice(0, 200))}`);
  const by = new Map<number, FundingRow>();
  let dupIdentical = 0;
  let dupConflict = 0;
  let expNotation = 0;
  const conflicts: FundingConflict[] = [];
  for (let n = 1; n < lines.length; n++) {
    const at = `Zeile ${n + 1}`;
    const line = strip(lines[n]!);
    if (line === '') throw new FundingError(`${at}: leer`);
    const f = line.split(',');
    if (f.length !== FUNDING_HEADER.length)
      throw new FundingError(`${at}: ${f.length} statt ${FUNDING_HEADER.length} Spalten`);
    let row: FundingRow;
    try {
      if (!/^\d{13}$/.test(f[0]!)) throw new FundingError(`calc_time ${JSON.stringify(f[0])}`);
      const calcTime = Number(f[0]);
      const ts = settlementTs(calcTime);
      if (ts < from || ts >= to) throw new FundingError(`calc_time ${f[0]} außerhalb von ${month}`);
      if (!/^\d{1,2}$/.test(f[1]!)) throw new FundingError(`Intervall ${JSON.stringify(f[1])}`);
      const intervalH = Number(f[1]);
      if (!(FUNDING_INTERVALS_H as readonly number[]).includes(intervalH))
        throw new FundingError(`Intervall ${intervalH} h nicht erlaubt`);
      if (/[eE]/.test(f[2]!)) expNotation++;
      row = {
        ts,
        calcTime,
        rate: checkRate(canonSignedDecimal(f[2]!, 'last_funding_rate'), 'last_funding_rate'),
        intervalH,
        markPrice: null,
      };
    } catch (e) {
      throw new FundingError(`${at}: ${e instanceof Error ? e.message : String(e)}`);
    }
    const prev = by.get(row.ts);
    if (!prev) by.set(row.ts, row);
    else if (sameRow(prev, row)) dupIdentical++;
    else {
      dupConflict++;
      conflicts.push({ ts: row.ts, kept: prev, dropped: row });
    }
  }
  return {
    rows: [...by.values()].sort((a, b) => a.ts - b.ts),
    dataLines: lines.length - 1,
    dupIdentical,
    dupConflict,
    conflicts,
    expNotation,
  };
}

export interface RawFundingRest {
  symbol: string;
  fundingTime: number;
  fundingRate: string;
  markPrice?: string;
  rateType?: string;
}

/**
 * Eine Zeile der REST-Antwort /fapi/v1/fundingRate → FundingRow (Intervall null: REST liefert es nicht).
 * Wirft bei fremdem Symbol, Zeit neben der vollen Stunde, ungültigem Satz/Mark-Preis.
 */
export function parseFundingRest(d: RawFundingRest, spec: SymbolSpec): FundingRow {
  if (d.symbol !== spec.name)
    throw new FundingError(`fundingRate: Symbol ${String(d.symbol)} ≠ ${spec.name}`);
  const ts = settlementTs(d.fundingTime, 'fundingTime');
  const mp = d.markPrice === undefined || d.markPrice === '' ? null : String(d.markPrice);
  if (mp !== null && !/^\d+(\.\d+)?$/.test(mp))
    throw new FundingError(`fundingRate: markPrice ${JSON.stringify(mp)}`);
  const mark = mp === null ? null : canonSignedDecimal(mp, 'markPrice');
  return {
    ts,
    calcTime: d.fundingTime,
    rate: checkRate(canonSignedDecimal(String(d.fundingRate), 'fundingRate'), 'fundingRate'),
    intervalH: null,
    // „0.00000000" wie leer: kein Mark-Preis (funding_rate verlangt mark_price > 0)
    markPrice: mark === '0' ? null : mark,
  };
}

/**
 * REST-Zeilen nach ts sortieren, Duplikate entfernen (gleicher ts: gleicher Satz → eine Zeile, sonst
 * FundingError) und das Intervall aus dem Abstand zum Vorgänger ergänzen; der erste Punkt bekommt
 * `firstIntervalH` (Standard: das des Nachfolgers, sonst 8). Abstände, die kein erlaubtes Intervall
 * sind, bleiben null (die Lückenprüfung meldet sie).
 */
export function normalizeRest(rows: readonly FundingRow[], firstIntervalH?: number): FundingRow[] {
  const by = new Map<number, FundingRow>();
  for (const r of rows) {
    const p = by.get(r.ts);
    if (p && p.rate !== r.rate)
      throw new FundingError(
        `fundingRate: widersprüchliche Sätze bei ${new Date(r.ts).toISOString()}: ${p.rate} / ${r.rate}`,
      );
    if (!p) by.set(r.ts, r);
  }
  const s = [...by.values()].sort((a, b) => a.ts - b.ts);
  const ok = (h: number) => (FUNDING_INTERVALS_H as readonly number[]).includes(h);
  return s.map((r, i) => {
    let h: number | null;
    if (i > 0) {
      const g = (r.ts - s[i - 1]!.ts) / HOUR_MS;
      h = ok(g) ? g : null;
    } else if (firstIntervalH !== undefined) h = firstIntervalH;
    else if (s.length > 1) {
      const g = (s[1]!.ts - r.ts) / HOUR_MS;
      h = ok(g) ? g : 8;
    } else h = 8;
    return { ...r, intervalH: h };
  });
}

export interface FundingGap {
  /** letzter vorhandener Zeitpunkt vor der Lücke (ms) */
  after: number;
  /** nächster vorhandener Zeitpunkt (ms) */
  before: number;
  /** fehlende Abrechnungen nach dem Intervall des späteren Punkts */
  missing: number;
}

/**
 * Lücken einer sortierten Reihe: zwischen zwei Punkten muss genau das Intervall des späteren liegen
 * (dessen Intervall gilt seit der vorigen Abrechnung). Abstände, die ein Vielfaches davon sind, zählen
 * als Lücke; andere Abstände (Intervallwechsel ohne passende Angabe) ebenfalls, mit missing = −1.
 */
export function fundingGaps(rows: readonly FundingRow[]): FundingGap[] {
  const out: FundingGap[] = [];
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1]!;
    const b = rows[i]!;
    const step = (b.intervalH ?? 8) * HOUR_MS;
    const d = b.ts - a.ts;
    if (d === step) continue;
    out.push({ after: a.ts, before: b.ts, missing: d % step === 0 ? d / step - 1 : -1 });
  }
  return out;
}

/** Zahl der Abrechnungen eines Monats bei festem Intervall (Erwartung für das Archiv). */
export function expectedSettlements(month: string, intervalH: number): number {
  const [a, b] = monthRange(month);
  return (b - a) / (intervalH * HOUR_MS);
}
