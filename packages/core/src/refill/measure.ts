// Messlauf R0 (Festlegung §3, Messaufgabe M0): Verteilungen je Symbol-Tag, um die eingebrannte Mindestgröße F
// festzulegen. Nutzt nur Eingangsgrößen (G, V0, N, C, Dauer, Anzahl) – keine Ergebnisspalten (Xmax) außer der
// Klassenverteilung als Häufigkeit. Rein.
import { derive } from './classify.ts';
import { sampledBelowF } from './probe.ts';
import { CLS, CLS_NAMES, INVALID_MASK, RULE, type EndedInfo, type EpisodeRow } from './types.ts';

/** Kandidaten für F in USDT (Notional). */
export const F_CANDIDATES_USDT = [1_000, 2_000, 5_000, 10_000, 20_000, 50_000, 100_000] as const;

/**
 * Bytes je Zeile roh bzw. im Columnstore, gemessen 2026-12-07 an BTC+ETH 2026-12-03 (2,55 Mio. Episoden bei
 * F = 1 000 USDT, Wegwerf-DB, TimescaleDB 2.31.2): roh 426 B, komprimiert 84 B; bei F = 100 000 / 50 000 USDT
 * (212 763 Zeilen) 106 B – der größere, vorsichtigere Wert gilt (Stichprobe: 104 B). Festlegung hatte 250–300 B bzw.
 * 50–80 B angenommen.
 */
export const DEFAULT_ROW_BYTES = { raw: 426, compressed: 106 };
/** Budget der Festlegung (Entscheidung 1): ≤ 30 MB je Tag komprimiert, alle Symbole zusammen. */
export const BUDGET_BYTES_PER_DAY = 30 * 1024 * 1024;
/** Stichprobe: 8 640 Zeilen je Symbol und Tag, gleiche Spaltenzahl wie Episoden (Schätzung). */
export const PROBE_ROWS_PER_DAY = 86_400_000 / RULE.PROBE_EVERY_MS;

const QS = [0.1, 0.25, 0.5, 0.75, 0.9, 0.95, 0.99] as const;

export function quantiles(a: number[]): Record<string, number> | null {
  if (!a.length) return null;
  const s = Float64Array.from(a).sort();
  const o: Record<string, number> = {};
  for (const q of QS)
    o[`p${Math.round(q * 100)}`] = s[Math.min(s.length - 1, Math.floor(q * s.length))]!;
  o.max = s[s.length - 1]!;
  o.n = s.length;
  return o;
}

export interface MeasureOptions {
  symbol: string;
  day: string;
  /** price_unit·qty_unit je USDT (10^(priceDecimals + qtyDecimals)) */
  notionalPerUsdt: number;
  /** für die Auswahl der Stichprobe unter F */
  symId: number;
  /** Lots je ganzer Einheit (10^qtyDecimals) */
  lotsPerUnit: number;
  rowBytes?: { raw: number; compressed: number };
}

/**
 * Histogramm mit logarithmischen Klassen (64 je Verdopplung, relativer Fehler < 1,1 %) und exakter Null: konstanter
 * Speicher, unabhängig von der Tagesgröße (ein Messlauf über 7 Mio. Episoden darf nicht alle Werte halten).
 */
export class LogHist {
  private zeros = 0;
  private readonly b = new Map<number, number>();
  n = 0;
  max = 0;

  add(x: number): void {
    this.n++;
    if (x > this.max) this.max = x;
    if (!(x > 0)) {
      this.zeros++;
      return;
    }
    const k = Math.floor(Math.log2(x) * 64);
    this.b.set(k, (this.b.get(k) ?? 0) + 1);
  }

  quantiles(): Record<string, number> | null {
    if (!this.n) return null;
    const keys = [...this.b.keys()].sort((x, y) => x - y);
    const o: Record<string, number> = {};
    for (const q of QS) {
      const want = Math.min(this.n - 1, Math.floor(q * this.n));
      let acc = this.zeros;
      let v = 0;
      if (want >= acc) {
        for (const k of keys) {
          acc += this.b.get(k)!;
          if (acc > want) {
            v = 2 ** ((k + 1) / 64);
            break;
          }
        }
      }
      o[`p${Math.round(q * 100)}`] = Math.round(Math.min(v, this.max) * 1000) / 1000;
    }
    o.max = this.max;
    o.n = this.n;
    return o;
  }
}

interface PerF {
  rows: number;
  /** Stichprobe unter diesem F (1 von RULE.SAMPLE_BELOW_F) */
  sampled: number;
  invalid: number;
  nPos: number;
  cls: number[];
  g: LogHist;
  v0: LogHist;
  n: LogHist;
  c: LogHist;
  dur: LogHist;
}

/** Sammelt die Verteilungen eines Symbol-Tags (Engine mit minNotional = kleinster Kandidat); Speicher konstant. */
export class RefillMeasure {
  readonly opt: MeasureOptions;
  private readonly allG = new LogHist();
  private readonly per: PerF[] = F_CANDIDATES_USDT.map(() => ({
    rows: 0,
    sampled: 0,
    invalid: 0,
    nPos: 0,
    cls: [0, 0, 0, 0, 0],
    g: new LogHist(),
    v0: new LogHist(),
    n: new LogHist(),
    c: new LogHist(),
    dur: new LogHist(),
  }));
  private probes = 0;

  constructor(opt: MeasureOptions) {
    this.opt = opt;
  }

  ended(e: EndedInfo): void {
    if (!e.inDay) return;
    const g = (e.g * e.px) / this.opt.notionalPerUsdt;
    this.allG.add(g);
    if (sampledBelowF(this.opt.symId, e.t0, e.side, e.px))
      F_CANDIDATES_USDT.forEach((f, i) => {
        if (g < f) this.per[i]!.sampled++;
      });
  }

  episode(r: EpisodeRow): void {
    const v1 = r.v1[RULE.V1_STD] ?? null;
    const d = r.v0 !== null && v1 !== null ? derive(r.g, r.v0, v1) : null;
    const g = (r.g * r.px) / this.opt.notionalPerUsdt;
    const lots = this.opt.lotsPerUnit;
    F_CANDIDATES_USDT.forEach((f, i) => {
      if (g < f) return;
      const p = this.per[i]!;
      p.rows++;
      if (r.flags & INVALID_MASK) p.invalid++;
      p.cls[r.cls]!++;
      p.g.add(g);
      p.dur.add(r.tLast - r.t0);
      if (r.v0 !== null) p.v0.add(r.v0 / lots);
      if (d) {
        p.n.add(d.n / lots);
        p.c.add(d.c / lots);
        if (d.n > 0) p.nPos++;
      }
    });
  }

  probe(): void {
    this.probes++;
  }

  result(extra: Record<string, unknown> = {}): MeasureResult {
    const rb = this.opt.rowBytes ?? DEFAULT_ROW_BYTES;
    const perF = F_CANDIDATES_USDT.map((f, i) => {
      const p = this.per[i]!;
      const cls: Record<string, number> = {};
      for (const k of Object.values(CLS)) cls[CLS_NAMES[k]!] = p.cls[k]!;
      return {
        fUsdt: f,
        rows: p.rows,
        sampledRows: p.sampled,
        probeRows: this.probes,
        invalidShare: p.rows ? round(p.invalid / p.rows, 4) : 0,
        estRawMb: round((p.rows * rb.raw) / 1048576, 1),
        estCompressedMb: round((p.rows * rb.compressed) / 1048576, 2),
        /** Episoden + Stichprobe unter F + Nicht-Ereignis-Stichprobe */
        estTotalMb: round(((p.rows + p.sampled + this.probes) * rb.compressed) / 1048576, 2),
        classes: cls,
        gUsdt: p.g.quantiles(),
        v0Units: p.v0.quantiles(),
        nUnits: p.n.quantiles(),
        nPositiveShare: p.rows ? round(p.nPos / p.rows, 4) : 0,
        cUnits: p.c.quantiles(),
        durMs: p.dur.quantiles(),
      };
    });
    return {
      symbol: this.opt.symbol,
      day: this.opt.day,
      rowBytesAssumed: rb,
      episodesAll: this.allG.n,
      gAllUsdt: this.allG.quantiles(),
      probes: this.probes,
      perF,
      ...extra,
    };
  }
}

export interface MeasureResult {
  symbol: string;
  day: string;
  rowBytesAssumed: { raw: number; compressed: number };
  episodesAll: number;
  gAllUsdt: Record<string, number> | null;
  probes: number;
  perF: {
    fUsdt: number;
    rows: number;
    sampledRows?: number;
    estCompressedMb: number;
    [k: string]: unknown;
  }[];
  [k: string]: unknown;
}

function round(x: number, d: number): number {
  const m = 10 ** d;
  return Math.round(x * m) / m;
}

/**
 * Entscheidungsregel (Festlegung §3/§10.1): F so niedrig wie möglich, sodass die Tabelle komprimiert ≤ Budget je
 * Tag bleibt. Je Symbol der kleinste Kandidat, dessen Zeilen (am aktivsten gemessenen Tag) plus Stichprobe in den
 * gleichen Anteil des Budgets passen. Ergebnis ist ein Vorschlag; festgeschrieben wird F vom Nutzer.
 */
export function decideMinNotional(
  results: MeasureResult[],
  opts: { budgetBytes?: number; compressedRowBytes?: number } = {},
): {
  budgetMb: number;
  compressedRowBytes: number;
  perSymbol: { symbol: string; fUsdt: number | null; worstDay: string; rows: number; mb: number }[];
  totalMb: number;
  fits: boolean;
} {
  const budget = opts.budgetBytes ?? BUDGET_BYTES_PER_DAY;
  const bpr = opts.compressedRowBytes ?? DEFAULT_ROW_BYTES.compressed;
  const syms = [...new Set(results.map((r) => r.symbol))].sort();
  const share = budget / Math.max(1, syms.length);
  const perSymbol = syms.map((symbol) => {
    const rs = results.filter((r) => r.symbol === symbol);
    for (const f of F_CANDIDATES_USDT) {
      // am aktivsten Tag (meiste Zeilen bei diesem F)
      let worst = rs[0]!;
      let rows = -1;
      for (const r of rs) {
        const pf = r.perF.find((x) => x.fUsdt === f);
        const n = (pf?.rows ?? 0) + (pf?.sampledRows ?? 0);
        if (n > rows) {
          rows = n;
          worst = r;
        }
      }
      const bytes = (rows + PROBE_ROWS_PER_DAY) * bpr;
      if (bytes <= share)
        return {
          symbol,
          fUsdt: f as number | null,
          worstDay: worst.day,
          rows,
          mb: round(bytes / 1048576, 2),
        };
    }
    return { symbol, fUsdt: null, worstDay: '-', rows: 0, mb: 0 };
  });
  const totalMb = round(
    perSymbol.reduce((s, x) => s + x.mb, 0),
    2,
  );
  return {
    budgetMb: round(budget / 1048576, 1),
    compressedRowBytes: bpr,
    perSymbol,
    totalMb,
    fits: perSymbol.every((x) => x.fUsdt !== null) && totalMb * 1048576 <= budget,
  };
}
