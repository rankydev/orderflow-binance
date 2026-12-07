// Messlauf R0 (Festlegung §3, Messaufgabe M0): Verteilungen je Symbol-Tag, um die eingebrannte Mindestgröße F
// festzulegen. Nutzt nur Eingangsgrößen (G, V0, N, C, Dauer, Anzahl) – keine Ergebnisspalten (Xmax) außer der
// Klassenverteilung als Häufigkeit. Rein.
import { derive } from './classify.ts';
import { CLS, CLS_NAMES, INVALID_MASK, RULE, type EndedInfo, type EpisodeRow } from './types.ts';

/** Kandidaten für F in USDT (Notional). */
export const F_CANDIDATES_USDT = [1_000, 2_000, 5_000, 10_000, 20_000, 50_000, 100_000] as const;

/**
 * Größenannahmen bis zur Messung im Columnstore: Bytes je Zeile roh bzw. komprimiert (Festlegung §3: roh
 * 250–300 B, Columnstore 50–80 B). Im Messbericht als Annahme ausgewiesen; nach dem Ladetest ersetzen.
 */
export const DEFAULT_ROW_BYTES = { raw: 280, compressed: 70 };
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
  /** Lots je ganzer Einheit (10^qtyDecimals) */
  lotsPerUnit: number;
  rowBytes?: { raw: number; compressed: number };
}

interface StoredLite {
  gUsdt: number;
  v0: number | null;
  n: number | null;
  c: number | null;
  durMs: number;
  invalid: boolean;
  cls: number;
}

/** Sammelt die Verteilungen eines Symbol-Tags (Engine mit minNotional = kleinster Kandidat). */
export class RefillMeasure {
  readonly opt: MeasureOptions;
  private readonly allG: number[] = [];
  private readonly stored: StoredLite[] = [];
  private probes = 0;

  constructor(opt: MeasureOptions) {
    this.opt = opt;
  }

  ended(e: EndedInfo): void {
    if (e.inDay) this.allG.push((e.g * e.px) / this.opt.notionalPerUsdt);
  }

  episode(r: EpisodeRow): void {
    const v1 = r.v1[RULE.V1_STD] ?? null;
    const d = r.v0 !== null && v1 !== null ? derive(r.g, r.v0, v1) : null;
    this.stored.push({
      gUsdt: (r.g * r.px) / this.opt.notionalPerUsdt,
      v0: r.v0,
      n: d ? d.n : null,
      c: d ? d.c : null,
      durMs: r.tLast - r.t0,
      invalid: (r.flags & INVALID_MASK) !== 0,
      cls: r.cls,
    });
  }

  probe(): void {
    this.probes++;
  }

  result(extra: Record<string, unknown> = {}): MeasureResult {
    const rb = this.opt.rowBytes ?? DEFAULT_ROW_BYTES;
    const lots = (x: number) => x / this.opt.lotsPerUnit;
    const perF = F_CANDIDATES_USDT.map((f) => {
      const s = this.stored.filter((x) => x.gUsdt >= f);
      const cls: Record<string, number> = {};
      for (const k of Object.values(CLS)) cls[CLS_NAMES[k]!] = 0;
      for (const x of s) cls[CLS_NAMES[x.cls]!]!++;
      return {
        fUsdt: f,
        rows: s.length,
        invalidShare: s.length ? round(s.filter((x) => x.invalid).length / s.length, 4) : 0,
        estRawMb: round((s.length * rb.raw) / 1048576, 1),
        estCompressedMb: round((s.length * rb.compressed) / 1048576, 2),
        classes: cls,
        gUsdt: quantiles(s.map((x) => round(x.gUsdt, 0))),
        v0Units: quantiles(s.filter((x) => x.v0 !== null).map((x) => lots(x.v0!))),
        nUnits: quantiles(s.filter((x) => x.n !== null).map((x) => lots(x.n!))),
        nPositiveShare: s.length ? round(s.filter((x) => (x.n ?? 0) > 0).length / s.length, 4) : 0,
        cUnits: quantiles(s.filter((x) => x.c !== null).map((x) => lots(x.c!))),
        durMs: quantiles(s.map((x) => x.durMs)),
      };
    });
    return {
      symbol: this.opt.symbol,
      day: this.opt.day,
      rowBytesAssumed: rb,
      episodesAll: this.allG.length,
      gAllUsdt: quantiles(this.allG.map((x) => round(x, 0))),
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
  perF: { fUsdt: number; rows: number; estCompressedMb: number; [k: string]: unknown }[];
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
        const n = r.perF.find((x) => x.fUsdt === f)?.rows ?? 0;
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
