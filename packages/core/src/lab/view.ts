// Point-in-time-Sicht des Setup-Labors (KONZEPT-DAILY-BIAS §6.2). Bausteine bekommen keinen Daten- oder
// Dateizugriff, nur eine Sicht mit festem `asOf` (ms UTC). Jede Methode wirft, wenn sie nach Daten hinter
// `asOf` gefragt wird (ViewLeakError) – auch der absichtliche Leck-Köder im Verfälschungstest scheitert hier.
//
// Verfügbarkeit in der Rückschau (§6.1): 1-min-Kerze ab ihrem Schluss (Beginn + 60 s); Funding ab
// Abrechnung + 5 min (`availableAt` je Satz); Volumen je Preiszeile und Datenqualität einer Sitzung erst,
// wenn die Sitzung abgeschlossen ist.
//
// Abweichung vom Konzepttext (begründet in §12): die Methoden sind synchron (die Forschungsbasis liegt
// ganz im Speicher; die DB-Sicht für das Protokoll ab LAB-4 lädt je Sitzung vor), und Kerzen kommen
// spaltenweise. `openInterest` seit LAB-2b (Kontextfilter `oi_price`), `footprint1m` mit LAB-5.
import { DAY_MS, MINUTE_MS } from '../constants.ts';

/**
 * Kerzen eines Minutenbereichs [from, to), spaltenweise; Minute i beginnt bei from + i·60 s. NaN = Minute
 * fehlt. Nur lesen: innerhalb einer Sitzung sind die Spalten Ausschnitte der Daten (keine Kopie).
 */
export interface CandleCols {
  readonly from: number;
  readonly length: number;
  readonly o: Float64Array;
  readonly h: Float64Array;
  readonly l: Float64Array;
  readonly c: Float64Array;
  /** Taker-Kauf- bzw. -Verkaufsvolumen (Kline) */
  readonly buy: Float64Array;
  readonly sell: Float64Array;
  /** Delta seit Hoch/Tief der Minute (aggTrades, bar_1m.d_from_*); NaN ohne Trades */
  readonly dFromHigh: Float64Array;
  readonly dFromLow: Float64Array;
  /** Hoch/Tief und Kauf/Verkauf der Minute aus den aggTrades (bar_1m); NaN ohne Trades (LAB-2b, delta_reversal) */
  readonly aggH: Float64Array;
  readonly aggL: Float64Array;
  readonly aggBuy: Float64Array;
  readonly aggSell: Float64Array;
}

/** Open Interest (5-min-Raster, Stand zum Zeitpunkt ts, oi_5m bzw. Archiv `metrics`). */
export interface OiPoint {
  /** Stand-Zeitpunkt (ms, Vielfaches von 5 min) */
  readonly ts: number;
  /** Open Interest in Lots */
  readonly oi: number;
}

/** Verfügbarkeit eines OI-Punkts in der Rückschau: ts + 5 min (§6.1). */
export const OI_AVAIL_DELAY_MS = 5 * 60_000;

export interface FundingPoint {
  /** Abrechnungszeitpunkt (volle Stunde, ms) */
  readonly ts: number;
  /** Satz (Dezimalzahl, z. B. 0.0001) */
  readonly rate: number;
  /** Verfügbarkeit in der Rückschau: ts + 5 min */
  readonly availableAt: number;
}

/** Volumen je Preiszeile einer abgeschlossenen Sitzung (fp_1d_b100: untere Zeilenkante in price_unit). */
export interface RowVolume {
  readonly rowPx: number;
  readonly px: readonly number[];
  readonly buy: readonly number[];
  readonly sell: readonly number[];
}

/** Datenqualität einer abgeschlossenen Sitzung aus der Forschungsbasis (Lückenregel §2.1, §5.2). */
export interface SessionQuality {
  /** false: Sitzung liefert keine Level (missing-Minuten, > 1 fehlende Kline-Minute, Datenverlust …) */
  readonly usable: boolean;
  /** Tail-Verlust in % (Kline − aggTrades); null ohne Kline-Volumen */
  readonly tailLossPct: number | null;
}

export interface PointInTimeView {
  readonly asOf: number;
  /** Dieselbe Sicht mit früherem Stand; wirft bei t > asOf. */
  at(t: number): PointInTimeView;
  /** Geschlossene 1-min-Kerzen mit Beginn in [from, to); wirft bei to > asOf. */
  candles1m(sym: string, from: number, to: number): CandleCols;
  /** Abgerechnete Funding-Sätze mit ts in [from, to) und availableAt ≤ asOf; wirft bei to > asOf. */
  funding(sym: string, from: number, to: number): readonly FundingPoint[];
  /** OI-Punkte mit ts in [from, to) und ts + 5 min ≤ asOf; wirft bei to > asOf oder ohne geladene OI-Daten. */
  openInterest(sym: string, from: number, to: number): readonly OiPoint[];
  /** Volumen je Preiszeile der Sitzung `day` (Tagesindex); nur abgeschlossene Sitzungen. */
  sessionVolume(sym: string, day: number): RowVolume;
  /** Datenqualität der Sitzung `day`; nur abgeschlossene Sitzungen. Sitzung ohne Daten: usable false. */
  sessionQuality(sym: string, day: number): SessionQuality;
  /** Einheiten des Symbols (fest, keine Zeitdaten). */
  units(sym: string): SymbolUnits;
}

export interface SymbolUnits {
  /** Referenz-Tick in price_unit */
  readonly tick: number;
  /** Zeilengröße der Profile in price_unit (100 Ticks, E6) */
  readonly rowPx: number;
}

export class ViewLeakError extends Error {}

// ---------------------------------------------------------------- In-Memory-Daten (Labor, Tests)

/** Daten einer Sitzung (UTC-Tag) eines Symbols; Spalten je 1 440 Minuten, NaN = Minute fehlt. */
export interface LabDay {
  readonly usable: boolean;
  readonly tailLossPct: number | null;
  readonly o: Float64Array;
  readonly h: Float64Array;
  readonly l: Float64Array;
  readonly c: Float64Array;
  readonly buy: Float64Array;
  readonly sell: Float64Array;
  readonly dFromHigh: Float64Array;
  readonly dFromLow: Float64Array;
  readonly aggH: Float64Array;
  readonly aggL: Float64Array;
  readonly aggBuy: Float64Array;
  readonly aggSell: Float64Array;
  readonly vp: RowVolume;
}

export interface LabSeries {
  readonly sym: string;
  readonly units: SymbolUnits;
  /** Tagesindex des ersten Eintrags von `days` */
  readonly firstDay: number;
  /** je Tag ab firstDay; null = keine Daten (nicht geladen oder fehlt) */
  readonly days: readonly (LabDay | null)[];
  /** aufsteigend nach ts */
  readonly funding: readonly FundingPoint[];
  /** OI aufsteigend nach ts; fehlt, wenn kein Baustein des Laufs OI braucht (dann wirft openInterest) */
  readonly oi?: readonly OiPoint[];
}

export interface LabData {
  readonly series: ReadonlyMap<string, LabSeries>;
}

/** Spalten je Minute (LabDay, CandleCols). */
export const CANDLE_KEYS = [
  'o',
  'h',
  'l',
  'c',
  'buy',
  'sell',
  'dFromHigh',
  'dFromLow',
  'aggH',
  'aggL',
  'aggBuy',
  'aggSell',
] as const;

const EMPTY_VOLUME = (rowPx: number): RowVolume => ({ rowPx, px: [], buy: [], sell: [] });

export function emptyLabDay(rowPx: number): LabDay {
  const nan = () => new Float64Array(1440).fill(NaN);
  return {
    usable: false,
    tailLossPct: null,
    o: nan(),
    h: nan(),
    l: nan(),
    c: nan(),
    buy: nan(),
    sell: nan(),
    dFromHigh: nan(),
    dFromLow: nan(),
    aggH: nan(),
    aggL: nan(),
    aggBuy: nan(),
    aggSell: nan(),
    vp: EMPTY_VOLUME(rowPx),
  };
}

class MemoryView implements PointInTimeView {
  readonly asOf: number;
  private readonly data: LabData;

  constructor(data: LabData, asOf: number) {
    if (!Number.isFinite(asOf)) throw new ViewLeakError('asOf muss endlich sein');
    this.data = data;
    this.asOf = asOf;
  }

  at(t: number): PointInTimeView {
    if (t > this.asOf)
      throw new ViewLeakError(`Sicht ${iso(this.asOf)} kann nicht auf ${iso(t)} erweitert werden`);
    return new MemoryView(this.data, t);
  }

  private series(sym: string): LabSeries {
    const s = this.data.series.get(sym);
    if (!s) throw new Error(`Symbol ${sym} nicht geladen`);
    return s;
  }

  units(sym: string): SymbolUnits {
    return this.series(sym).units;
  }

  candles1m(sym: string, from: number, to: number): CandleCols {
    if (to > this.asOf)
      throw new ViewLeakError(`candles1m bis ${iso(to)} > asOf ${iso(this.asOf)}`);
    if (from % MINUTE_MS !== 0 || to % MINUTE_MS !== 0 || to < from)
      throw new RangeError('candles1m: from/to auf Minuten und from ≤ to');
    const s = this.series(sym);
    const n = (to - from) / MINUTE_MS;
    // häufigster Fall: Bereich innerhalb einer Sitzung → Ausschnitt ohne Kopie (nur lesen!)
    const d0 = Math.floor(from / DAY_MS);
    const m0 = (from - d0 * DAY_MS) / MINUTE_MS;
    const one = s.days[d0 - s.firstDay];
    if (one && n > 0 && m0 + n <= 1440) {
      const sub = (a: Float64Array) => a.subarray(m0, m0 + n);
      return {
        from,
        length: n,
        o: sub(one.o),
        h: sub(one.h),
        l: sub(one.l),
        c: sub(one.c),
        buy: sub(one.buy),
        sell: sub(one.sell),
        dFromHigh: sub(one.dFromHigh),
        dFromLow: sub(one.dFromLow),
        aggH: sub(one.aggH),
        aggL: sub(one.aggL),
        aggBuy: sub(one.aggBuy),
        aggSell: sub(one.aggSell),
      };
    }
    const out = {
      from,
      length: n,
      o: new Float64Array(n).fill(NaN),
      h: new Float64Array(n).fill(NaN),
      l: new Float64Array(n).fill(NaN),
      c: new Float64Array(n).fill(NaN),
      buy: new Float64Array(n).fill(NaN),
      sell: new Float64Array(n).fill(NaN),
      dFromHigh: new Float64Array(n).fill(NaN),
      dFromLow: new Float64Array(n).fill(NaN),
      aggH: new Float64Array(n).fill(NaN),
      aggL: new Float64Array(n).fill(NaN),
      aggBuy: new Float64Array(n).fill(NaN),
      aggSell: new Float64Array(n).fill(NaN),
    };
    let i = 0;
    while (i < n) {
      const t = from + i * MINUTE_MS;
      const day = Math.floor(t / DAY_MS);
      const m0 = (t - day * DAY_MS) / MINUTE_MS;
      const take = Math.min(n - i, 1440 - m0);
      const d = s.days[day - s.firstDay];
      if (d) {
        for (const k of CANDLE_KEYS) out[k].set(d[k].subarray(m0, m0 + take), i);
      }
      i += take;
    }
    return out;
  }

  funding(sym: string, from: number, to: number): readonly FundingPoint[] {
    if (to > this.asOf) throw new ViewLeakError(`funding bis ${iso(to)} > asOf ${iso(this.asOf)}`);
    return this.series(sym).funding.filter(
      (f) => f.ts >= from && f.ts < to && f.availableAt <= this.asOf,
    );
  }

  openInterest(sym: string, from: number, to: number): readonly OiPoint[] {
    if (to > this.asOf)
      throw new ViewLeakError(`openInterest bis ${iso(to)} > asOf ${iso(this.asOf)}`);
    const all = this.series(sym).oi;
    if (!all) throw new Error(`OI für ${sym} nicht geladen`);
    // binäre Suche nach dem ersten Punkt mit ts ≥ from
    let lo = 0;
    let hi = all.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (all[mid]!.ts < from) lo = mid + 1;
      else hi = mid;
    }
    const out: OiPoint[] = [];
    for (let i = lo; i < all.length && all[i]!.ts < to; i++)
      if (all[i]!.ts + OI_AVAIL_DELAY_MS <= this.asOf) out.push(all[i]!);
    return out;
  }

  private completed(day: number, what: string): void {
    if ((day + 1) * DAY_MS > this.asOf)
      throw new ViewLeakError(
        `${what}: Sitzung ${iso(day * DAY_MS)} ist zu ${iso(this.asOf)} nicht abgeschlossen`,
      );
  }

  sessionVolume(sym: string, day: number): RowVolume {
    this.completed(day, 'sessionVolume');
    const s = this.series(sym);
    return s.days[day - s.firstDay]?.vp ?? EMPTY_VOLUME(s.units.rowPx);
  }

  sessionQuality(sym: string, day: number): SessionQuality {
    this.completed(day, 'sessionQuality');
    const s = this.series(sym);
    const d = s.days[day - s.firstDay];
    return d
      ? { usable: d.usable, tailLossPct: d.tailLossPct }
      : { usable: false, tailLossPct: null };
  }
}

/** Sicht auf In-Memory-Daten mit Stand asOf. */
export function memoryView(data: LabData, asOf: number): PointInTimeView {
  return new MemoryView(data, asOf);
}

function iso(t: number): string {
  return new Date(t).toISOString();
}
