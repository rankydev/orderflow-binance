// Forschungstag (Setup-Labor LAB-1, KONZEPT-DAILY-BIAS §5.2): aus den Abgleich-Ergebnissen eines Tages
// (Importer-Pipeline, ohne Datenbank) die Größen, die das Labor braucht – rein, ohne Ein-/Ausgabe.
//
// Inhalt je (Symbol, UTC-Tag), alle Zahlen ganzzahlig in den Einheiten des Symbols (price_unit, Lots):
//   kline  Minuten-OHLC, Volumen, Taker-Kauf aus der Kline-Datei (null-Einträge: Minute fehlt)
//   agg    Minuten-OHLC, Kauf, Verkauf, Delta seit Hoch/Tief (d_from_high/d_from_low wie bar_1m)
//          aus den aggTrades (null: Minute ohne Trades)
//   vp     Volumen je Preiszeile des Tages (fp_1d_b100: Zeilen 100 Ticks = 10 USDT BTC / 1 USDT ETH,
//          E6), untere Zeilenkante in price_unit
//   cls    Klasse je Minute aus dem Minutenabgleich (1 exact, 2 shift, 3 mismatch, 4 edge_pending,
//          5 missing)
// Ausschluss (Lückenregel §2.1, ergänzt): ein Tag liefert keine Level, wenn
//   - der Abgleich eine `missing`-Minute meldet,
//   - mehr als eine Kline-Minute fehlt,
//   - aggId-Löcher bzw. Bruch der aggId-Kette zum Vortag (Datenverlust),
//   - in Regime B (ab 2026-06-10) eine `mismatch`-Minute auftritt (dort erklärt kein Tail-Verlust sie),
//   - er als Kline-Defekt bekannt ist (KONZEPT §4.5 [Doku]).
// In Regime A (bis 2026-06-09) sind `mismatch`-Minuten durch fehlende Tail-Fills erwartet (KONZEPT
// §3.1); sie werden gezählt, schließen den Tag aber nicht aus – ihre Wirkung auf die VP-Level beziffert
// `research tailfill`.
import { createHash } from 'node:crypto';
import {
  formatDay,
  MinuteClass,
  parseDay,
  pocIndex,
  valueArea,
  type Bar,
  type FpTable,
  type Kline,
  type SymbolSpec,
} from '@orderflow/core';

export const RESEARCH_FORMAT = 'ofb-research-day';
/** Version des Dateiinhalts; ändert sich bei jeder inhaltlichen Änderung (alte Dateien neu erzeugen). */
// 2: Qualitätsfeld tailLossPct (Review 11, S2)
export const RESEARCH_VERSION = 2;
/** Erster Tag von Regime B (KONZEPT §3.1). */
export const REGIME_B_FROM = parseDay('2026-06-10');
/** Zeilengröße des Tagesprofils in Ticks (fp_1d_b100, E6). */
export const VP_ROW_TICKS = 100;

/** Bekannte Kline-Dump-Defekte (KONZEPT §4.5, [Doku]; REST-Klines als Ersatz sind P7). */
export const KNOWN_KLINE_DEFECTS: Readonly<Record<string, string>> = {
  // Kline-Dumps weichen von REST und trades-Dump ab, beide Symbole
  'BTCUSDT 2025-01-14': 'Kline-Dump-Defekt (KONZEPT §4.5)',
  'ETHUSDT 2025-01-14': 'Kline-Dump-Defekt (KONZEPT §4.5)',
  'BTCUSDT 2025-01-29': 'Kline-Dump-Defekt (KONZEPT §4.5)',
  'ETHUSDT 2025-01-29': 'Kline-Dump-Defekt (KONZEPT §4.5)',
  // Lücke in der Kline-Quelle (Dump und REST), nur BTCUSDT
  'BTCUSDT 2025-03-10': 'Lücke in der Kline-Quelle (KONZEPT §4.5)',
};

type Col = (number | null)[];

export interface ResearchDay {
  format: typeof RESEARCH_FORMAT;
  version: number;
  symbol: string;
  day: string;
  regime: 'A' | 'B';
  units: { priceDecimals: number; qtyDecimals: number; tickRefUnits: number; vpRowPx: number };
  sources: {
    agg: { path: string; sha256: string };
    kline: { path: string; sha256: string };
  };
  quality: {
    counts: Record<'exact' | 'shift' | 'mismatch' | 'missing' | 'edge_pending', number>;
    klineMissing: number;
    aggMinutes: number;
    /**
     * Tail-Verlust des Tages: (Σ Kline-Volumen − Σ aggTrades-Volumen) / Σ Kline-Volumen in %, über alle
     * Minuten (null ohne Kline-Volumen). In Regime A der Anteil fehlender Tail-Fills (an den
     * Dump-Tagen gleich dem Dump-Fehlbetrag); in Regime B ≈ 0. Schließt nicht aus – die Schwelle für
     * die vp_*-Level legt LAB-2a fest.
     */
    tailLossPct: number | null;
    extraBad: string[];
    /**
     * Randminute offen: Minute 0 (Vortag nicht gelesen, z. B. erster Datentag) bzw. Minute 1439
     * (Folgetag nicht gelesen, z. B. letzter Tag des Laufs). Schließt den Tag nicht aus (eine Minute
     * ohne Abgleich, Daten vorhanden); LAB-2a kann danach filtern.
     */
    edge0Pending: boolean;
    edge1439Pending: boolean;
  };
  usable: boolean;
  excluded: string[];
  cls: number[];
  kline: { o: Col; h: Col; l: Col; c: Col; v: Col; tb: Col };
  agg: { o: Col; h: Col; l: Col; c: Col; buy: Col; sell: Col; dFromHigh: Col; dFromLow: Col };
  vp: { px: number[]; buy: number[]; sell: number[] };
}

export interface DayInput {
  spec: SymbolSpec;
  day: number;
  klines: readonly Kline[];
  bars: readonly Bar[];
  vp: FpTable;
  cls: ArrayLike<number>;
  extraBad: readonly string[];
  aggSource: { path: string; sha256: string };
  klineSource: { path: string; sha256: string };
}

const MIN = 60_000;

function cols<K extends string>(keys: readonly K[]): Record<K, Col> {
  const o = {} as Record<K, Col>;
  for (const k of keys) o[k] = new Array<number | null>(1440).fill(null);
  return o;
}

/** Zählt die Klassen und wendet die Ausschlussregeln an (rein; auch nach einer Randentscheidung). */
export function assess(d: ResearchDay): void {
  const counts = { exact: 0, shift: 0, mismatch: 0, missing: 0, edge_pending: 0 };
  for (const c of d.cls) {
    if (c === MinuteClass.exact) counts.exact++;
    else if (c === MinuteClass.shift) counts.shift++;
    else if (c === MinuteClass.mismatch) counts.mismatch++;
    else if (c === MinuteClass.missing) counts.missing++;
    else counts.edge_pending++;
  }
  d.quality.counts = counts;
  d.quality.edge0Pending = d.cls[0] === MinuteClass.edge_pending;
  d.quality.edge1439Pending = d.cls[1439] === MinuteClass.edge_pending;
  const ex: string[] = [];
  if (counts.missing > 0) ex.push(`${counts.missing} missing-Minute(n) im Abgleich`);
  if (d.quality.klineMissing > 1) ex.push(`${d.quality.klineMissing} Kline-Minuten fehlen`);
  for (const b of d.quality.extraBad) ex.push(b);
  if (d.regime === 'B' && counts.mismatch > 0)
    ex.push(`${counts.mismatch} mismatch-Minute(n) in Regime B`);
  const known = KNOWN_KLINE_DEFECTS[`${d.symbol} ${d.day}`];
  if (known) ex.push(known);
  d.excluded = ex;
  d.usable = ex.length === 0;
}

export function buildResearchDay(x: DayInput): ResearchDay {
  const t0 = x.day * 86_400_000;
  const k = cols(['o', 'h', 'l', 'c', 'v', 'tb'] as const);
  let klineMissing = 1440;
  for (const kl of x.klines) {
    const m = (kl.openTime - t0) / MIN;
    if (!Number.isInteger(m) || m < 0 || m >= 1440) throw new Error(`Kline außerhalb des Tages`);
    if (k.o[m] === null) klineMissing--;
    k.o[m] = kl.open;
    k.h[m] = kl.high;
    k.l[m] = kl.low;
    k.c[m] = kl.close;
    k.v[m] = kl.vol;
    k.tb[m] = kl.takerBuy;
  }
  const a = cols(['o', 'h', 'l', 'c', 'buy', 'sell', 'dFromHigh', 'dFromLow'] as const);
  for (const b of x.bars) {
    const m = (b.ts - t0) / MIN;
    if (!Number.isInteger(m) || m < 0 || m >= 1440) throw new Error(`Bar außerhalb des Tages`);
    a.o[m] = b.open;
    a.h[m] = b.high;
    a.l[m] = b.low;
    a.c[m] = b.close;
    a.buy[m] = b.buyQ;
    a.sell[m] = b.sellQ;
    a.dFromHigh[m] = b.dFromHigh;
    a.dFromLow[m] = b.dFromLow;
  }
  let kSum = 0;
  for (const v of k.v) kSum += v ?? 0;
  let aSum = 0;
  for (const b of x.bars) aSum += b.buyQ + b.sellQ;
  const vp = { px: [] as number[], buy: [] as number[], sell: [] as number[] };
  for (let i = 0; i < x.vp.n; i++) {
    if (x.vp.ts[i] !== t0) throw new Error('Tagesprofil mit fremdem Zeitpunkt');
    vp.px.push(x.vp.px[i]!);
    vp.buy.push(x.vp.buyQ[i]!);
    vp.sell.push(x.vp.sellQ[i]!);
  }
  const d: ResearchDay = {
    format: RESEARCH_FORMAT,
    version: RESEARCH_VERSION,
    symbol: x.spec.name,
    day: formatDay(x.day),
    regime: x.day >= REGIME_B_FROM ? 'B' : 'A',
    units: {
      priceDecimals: x.spec.priceDecimals,
      qtyDecimals: x.spec.qtyDecimals,
      tickRefUnits: x.spec.tickRefUnits,
      vpRowPx: VP_ROW_TICKS * x.spec.tickRefUnits,
    },
    sources: { agg: { ...x.aggSource }, kline: { ...x.klineSource } },
    quality: {
      counts: { exact: 0, shift: 0, mismatch: 0, missing: 0, edge_pending: 0 },
      klineMissing,
      aggMinutes: x.bars.length,
      tailLossPct: kSum > 0 ? ((kSum - aSum) / kSum) * 100 : null,
      extraBad: [...x.extraBad],
      edge0Pending: false,
      edge1439Pending: false,
    },
    usable: false,
    excluded: [],
    cls: Array.from(x.cls),
    kline: k,
    agg: a,
    vp,
  };
  assess(d);
  return d;
}

/** Kanonischer Text (Schlüsselreihenfolge wie erzeugt) und SHA-256 des Inhalts. */
export function serialize(d: ResearchDay): { text: string; sha256: string } {
  const text = JSON.stringify(d) + '\n';
  return { text, sha256: createHash('sha256').update(text).digest('hex') };
}

export interface VpLevels {
  /** untere Kanten (price_unit) der Zeilen von POC, VAL, VAH; null ohne Volumen */
  poc: number | null;
  val: number | null;
  vah: number | null;
  total: number;
}

/**
 * POC und Value Area (70 %, E6) eines Tagesprofils mit den Rechenwegen aus core (value-area.ts):
 * dichte Zeilen zwischen kleinster und größter Zeile, leere innere Zeilen = 0. Für den Vergleich
 * zweier Profile (tailfill); die Level-Definition des Labors (Kante oder Mitte der Zeile) legt LAB-2a fest.
 */
export function vpLevels(
  vp: { px: readonly number[]; buy: readonly number[]; sell: readonly number[] },
  rowPx: number,
  vaPct = 70,
): VpLevels {
  if (!vp.px.length) return { poc: null, val: null, vah: null, total: 0 };
  const lo = Math.min(...vp.px);
  const hi = Math.max(...vp.px);
  const n = (hi - lo) / rowPx + 1;
  if (!Number.isInteger(n)) throw new Error('Zeilen nicht auf dem Raster');
  const buy = new Float64Array(n);
  const sell = new Float64Array(n);
  for (let i = 0; i < vp.px.length; i++) {
    const r = (vp.px[i]! - lo) / rowPx;
    buy[r]! += vp.buy[i]!;
    sell[r]! += vp.sell[i]!;
  }
  const vol = new Float64Array(n);
  let total = 0;
  for (let i = 0; i < n; i++) total += vol[i] = buy[i]! + sell[i]!;
  const poc = pocIndex(buy, sell);
  const va = poc < 0 ? null : valueArea(vol, poc, vaPct);
  return {
    poc: poc < 0 ? null : lo + poc * rowPx,
    val: va ? lo + va[0] * rowPx : null,
    vah: va ? lo + va[1] * rowPx : null,
    total,
  };
}
