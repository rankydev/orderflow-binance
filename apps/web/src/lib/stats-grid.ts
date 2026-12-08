// Stats-Grid unter dem Chart (KONZEPT §6.2, Phase P4): eine Zeile je Kennzahl, eine Spalte je Bar, an den
// Bars ausgerichtet. Umsetzung als Custom Series in einer zweiten Pane von lightweight-charts: die
// Bibliothek liefert je Frame die x-Position jedes sichtbaren Bars, Pannen/Zoomen bleibt dadurch exakt
// synchron, gezeichnet wird im Zeichenzyklus der Bibliothek (kein DOM-Tabellengitter, nichts je
// Mausbewegung). Die Werte je Bar entstehen einmal je Datenfenster (Typed Arrays, nicht reaktiv); je Frame
// werden nur Mittelwert/Streuung der sichtbaren Bars (Schattierung) und Texte gebildet.
import {
  customSeriesDefaultOptions,
  type CustomData,
  type CustomSeriesOptions,
  type CustomSeriesPricePlotValues,
  type CustomSeriesWhitespaceData,
  type ICustomSeriesPaneRenderer,
  type ICustomSeriesPaneView,
  type PaneRendererCustomData,
  type Time,
} from 'lightweight-charts';
import { groupDecimal } from './format.ts';
import type { BarItem } from './types.ts';

type Target = Parameters<ICustomSeriesPaneRenderer['draw']>[0];
type Scope = Parameters<Parameters<Target['useBitmapCoordinateSpace']>[0]>[0];

export type StatRow =
  | 'vol'
  | 'buy'
  | 'sell'
  | 'delta'
  | 'deltaPct'
  | 'cvd'
  | 'aggN'
  | 'aggDelta'
  | 'volSec'
  | 'hiRatio'
  | 'loRatio'
  | 'trades'
  | 'maxDelta'
  | 'minDelta'
  | 'cotHigh'
  | 'cotLow'
  | 'liqLong'
  | 'liqShort';

type Unit = 'qty' | 'pct' | 'count' | 'ratio' | 'qtyPerSec' | 'usdt';

/** Zeilen aus der Liquidations-Ebene (Etappe B): Werte über StatsContext.liq, nicht aus /bars. */
export const LIQ_STAT_ROWS: readonly StatRow[] = ['liqLong', 'liqShort'];

export interface StatRowDef {
  id: StatRow;
  label: string;
  unit: Unit;
  /** Vorzeichen trägt Bedeutung (grün/rot) */
  signed: boolean;
  /** Zusatzspalte der Bar-Kachel, ohne die die Zeile nicht berechnet werden kann (API-Erweiterung) */
  column?: string;
  title: string;
}

/**
 * Zeilen (Reihenfolge = Anzeige). Ohne `column` aus den heutigen Bar-Spalten (buyQ, sellQ, buyA, sellA)
 * bzw. aus den Footprint-Leveln (High/Low Ratio); mit `column` erst, wenn /bars die `x.`-Spalte liefert –
 * bis dahin „API fehlt", nie geschätzt.
 */
export const STAT_ROWS: readonly StatRowDef[] = [
  { id: 'vol', label: 'Volumen', unit: 'qty', signed: false, title: 'Volumen: Bid + Ask (b + s)' },
  {
    id: 'buy',
    label: 'Ask',
    unit: 'qty',
    signed: false,
    title: 'Ask: Volumen der Käufer-Aggressoren (b)',
  },
  {
    id: 'sell',
    label: 'Bid',
    unit: 'qty',
    signed: false,
    title: 'Bid: Volumen der Verkäufer-Aggressoren (s)',
  },
  { id: 'delta', label: 'Delta', unit: 'qty', signed: true, title: 'Delta: Ask − Bid (b − s)' },
  {
    id: 'deltaPct',
    label: 'Delta %',
    unit: 'pct',
    signed: true,
    title: 'Delta in Prozent des Volumens: (b − s) / (b + s)',
  },
  {
    id: 'cvd',
    label: 'CVD Tag',
    unit: 'qty',
    signed: true,
    title: 'Kumuliertes Delta seit Sitzungsbeginn (Profil ▾ Sitzungsbeginn)',
  },
  {
    id: 'aggN',
    label: 'Agg-Trades',
    unit: 'count',
    signed: false,
    title: 'Anzahl der aggregierten Trades (Binance aggTrades)',
  },
  {
    id: 'aggDelta',
    label: 'Agg-Trades Δ',
    unit: 'count',
    signed: true,
    title: 'Agg-Trades der Käufer minus der Verkäufer (buy_a − sell_a)',
  },
  {
    id: 'volSec',
    label: 'Volumen/s',
    unit: 'qtyPerSec',
    signed: false,
    title: 'Volumen je Sekunde (Volumen / Bar-Dauer)',
  },
  {
    id: 'hiRatio',
    label: 'Ratio Hoch',
    unit: 'ratio',
    signed: false,
    title: 'High Ratio: Ask der zweitobersten / Ask der obersten Footprint-Zeile',
  },
  {
    id: 'loRatio',
    label: 'Ratio Tief',
    unit: 'ratio',
    signed: false,
    title: 'Low Ratio: Bid der zweituntersten / Bid der untersten Footprint-Zeile',
  },
  {
    id: 'trades',
    label: 'Trades',
    unit: 'count',
    signed: false,
    column: 'x.trades',
    title:
      'Binance-Trade-Anzahl (Σ Kline-Trades der Minuten), nicht die aggTrades-Zahl; an Tagen mit Lücken in den Binance-Daten kann sie größer sein als die Summe der 1m-Bars',
  },
  {
    id: 'maxDelta',
    label: 'Max Δ',
    unit: 'qty',
    signed: true,
    column: 'x.maxDelta',
    title: 'Höchststand des laufenden Deltas im Bar',
  },
  {
    id: 'minDelta',
    label: 'Min Δ',
    unit: 'qty',
    signed: true,
    column: 'x.minDelta',
    title: 'Tiefststand des laufenden Deltas im Bar',
  },
  {
    id: 'cotHigh',
    label: 'COT High',
    unit: 'qty',
    signed: true,
    column: 'x.cotHigh',
    title: 'COT High: Delta seit Bildung des Lows',
  },
  {
    id: 'cotLow',
    label: 'COT Low',
    unit: 'qty',
    signed: true,
    column: 'x.cotLow',
    title: 'COT Low: Delta seit Bildung des Highs',
  },
  {
    id: 'liqLong',
    label: 'Liq Long',
    unit: 'usdt',
    signed: false,
    title:
      'Liquidierte Long-Positionen je Bar (Σ Notional in USDT, Zwangsverkäufe). Unvollständig laut Börse: höchstens die größte Liquidation je Sekunde und Symbol – Untergrenze',
  },
  {
    id: 'liqShort',
    label: 'Liq Short',
    unit: 'usdt',
    signed: false,
    title:
      'Liquidierte Short-Positionen je Bar (Σ Notional in USDT, Zwangskäufe). Unvollständig laut Börse: höchstens die größte Liquidation je Sekunde und Symbol – Untergrenze',
  },
];

/** Hinweis der Ratio-Zeilen bei ausgeschaltetem Footprint (keine Level, W-1). */
export const RATIO_OFF_NOTE = '– (Footprint aus)';

/** Hinweise der Ratio-Zeilen: bei „nur Kerzen" statt Werten (auch nicht aus noch gehaltenen Kacheln). */
export function ratioNotes(footprintOff: boolean): Partial<Record<StatRow, string>> {
  return footprintOff ? { hiRatio: RATIO_OFF_NOTE, loRatio: RATIO_OFF_NOTE } : {};
}

/** Standard: Volume, Delta, Delta %, CVD (ruhig; weitere Zeilen per Schalter). */
export const STATS_DEFAULT_ROWS: readonly StatRow[] = ['vol', 'delta', 'deltaPct', 'cvd'];

/** Detailstufe (§6.2): Text, sobald eine kompakte Zahl in die Spalte passt, darunter nur Schattierung, unter 4 px ausgeblendet. */
export const STATS_SHADE_MIN_BS = 4;
/** Zeilenhöhe (CSS-px): aus der Pane-Höhe abgeleitet, begrenzt auf [MIN, MAX]; Standard beim Einschalten. */
export const STATS_ROW_MIN_PX = 16;
export const STATS_ROW_MAX_PX = 40;
export const STATS_ROW_DEFAULT_PX = 20;
/** Schrift (CSS-px) relativ zur Zeile, begrenzt auf [MIN, MAX]. */
export const STATS_FONT_MIN_PX = 11;
export const STATS_FONT_MAX_PX = 18;
export const STATS_FONT_PER_ROW = 0.62;
/** Rand unter der letzten Zeile (Pane-Höhe = Zeilen × Zeilenhöhe + Rand). */
export const STATS_PAD_PX = 8;
/** Abstand der Etikettenspalte zu den Werten (CSS-px). */
export const STATS_LABEL_GAP_PX = 8;
/** Mindestzahl Zeichen, die in eine Spalte passen müssen, damit Text gezeichnet wird (kompakt, z. B. „12K"). */
export const STATS_TEXT_MIN_CHARS = 3;

/** Standardhöhe der Stats-Pane (CSS-px) für n Zeilen. */
export function statsDefaultHeight(rows: number): number {
  return Math.max(1, rows) * STATS_ROW_DEFAULT_PX + STATS_PAD_PX;
}

/** Die Schrift wächst nur so weit, dass so viele Zeichen (Monospace ≈ 0,6 × Schriftgröße) in die Spalte passen. */
export const STATS_FONT_FIT_CHARS = 5.5;

/**
 * Zeilenhöhe und Schrift (CSS-px) aus der Höhe der Pane: rh = clamp(16, ⌊(H − Rand) / Zeilen⌋, 40),
 * Schrift = clamp(11, round(rh × 0.62), 18). Wächst die Pane, wachsen Zeilen, Balken und Schrift mit;
 * oberhalb von 40 px je Zeile bleibt unten freier Raum. Mit Bar-Abstand bs zusätzlich höchstens so groß,
 * dass eine kompakte Zahl (STATS_FONT_FIT_CHARS Zeichen) in die Spalte passt – eine größere Schrift
 * soll keine Werte verdrängen (nie unter 11 px).
 */
export function statsLayout(
  paneHeightPx: number,
  rows: number,
  barSpacing = Infinity,
): { rowPx: number; fontPx: number } {
  const n = Math.max(1, rows);
  const raw = Math.floor((paneHeightPx - STATS_PAD_PX) / n);
  const rowPx = Math.min(STATS_ROW_MAX_PX, Math.max(STATS_ROW_MIN_PX, raw));
  const byWidth = Math.floor((barSpacing * 0.94) / (STATS_FONT_FIT_CHARS * 0.6));
  const fontPx = Math.min(
    STATS_FONT_MAX_PX,
    Math.max(STATS_FONT_MIN_PX, Math.min(Math.round(rowPx * STATS_FONT_PER_ROW), byWidth)),
  );
  return { rowPx, fontPx };
}

/**
 * Höhe, auf die die Stats-Pane gesetzt wird, oder null (Höhe nicht anfassen). Beim Einschalten die vom
 * Nutzer gezogene (gemerkte) Höhe, sonst die Standardhöhe. Danach nur, wenn sich die Zeilenzahl ändert:
 * ohne gezogene Höhe die neue Standardhöhe; mit gezogener Höhe bleibt sie, außer die Zeilen passen mit
 * der Mindesthöhe nicht hinein (dann gerade so hoch). Andere Optionen ändern die Höhe nie.
 */
export function statsPaneHeight(o: {
  created: boolean;
  rows: number;
  prevRows: number;
  stored: number | null;
  current: number;
}): number | null {
  if (o.created) return o.stored ?? statsDefaultHeight(o.rows);
  if (o.rows === o.prevRows) return null;
  if (o.stored === null) return statsDefaultHeight(o.rows);
  const need = Math.max(1, o.rows) * STATS_ROW_MIN_PX + STATS_PAD_PX;
  return o.current < need ? need : null;
}

/** Mindesthöhe der Hauptpane: der Chart hat immer Vorrang vor den Stats. */
export const MAIN_MIN_PX = 200;
export const MAIN_MIN_SHARE = 0.4;
/** Mindesthöhe einer Pane in lightweight-charts (MIN_PANE_HEIGHT). */
export const STATS_MIN_PANE_PX = 30;

/** Größte sinnvolle Höhe für n Zeilen (alle Zeilen 40 px, kein Leerraum darunter). */
export function statsMaxHeight(rows: number): number {
  return Math.max(1, rows) * STATS_ROW_MAX_PX + STATS_PAD_PX;
}

/**
 * Anzuwendende Höhe für die gewünschte (Regel, in dieser Reihenfolge):
 *  1. höchstens Zeilen × 40 + 8 (größer bringt nur Leerraum),
 *  2. mindestens so hoch, dass alle Zeilen mit 16 px passen,
 *  3. die Hauptpane behält mindestens max(200 px, 40 %) der Chart-Höhe – reicht der Rest nicht für alle
 *     Zeilen, werden die unteren Zeilen abgeschnitten (Vorrang hat der Chart),
 *  4. nie unter 30 px (Mindesthöhe der Bibliothek).
 * totalPx = Summe der Pane-Höhen; 0 = noch unbekannt (keine Grenze aus 3). reservedPx = Höhe anderer
 * Unterflächen (Volumenbalken), die zusätzlich von der Hauptpane abgehen.
 */
export function clampStatsHeight(
  want: number,
  rows: number,
  totalPx: number,
  reservedPx = 0,
): number {
  const need = Math.max(1, rows) * STATS_ROW_MIN_PX + STATS_PAD_PX;
  const room =
    totalPx > 0
      ? totalPx - reservedPx - Math.max(MAIN_MIN_PX, Math.ceil(totalPx * MAIN_MIN_SHARE))
      : Infinity;
  const h = Math.min(Math.max(Math.min(want, statsMaxHeight(rows)), need), room);
  return Math.max(STATS_MIN_PANE_PX, h);
}

/**
 * Zeilen, die in einer Pane der Höhe paneHeightPx (CSS-px) bei der Zeilenhöhe rowPx nicht ganz
 * sichtbar sind (die Hauptpane hat Vorrang, kleines Fenster): 0 = alle sichtbar.
 */
export function statsHiddenRows(paneHeightPx: number, rows: number, rowPx: number): number {
  if (rows <= 0 || !(rowPx > 0)) return 0;
  return Math.max(0, rows - Math.max(0, Math.floor((paneHeightPx + 0.5) / rowPx)));
}

/** Hinweis zu abgeschnittenen Zeilen (Zählung: nicht ganz sichtbar, also auch die angeschnittene). */
export function statsHiddenNote(hidden: number): string {
  return `${hidden} ${hidden === 1 ? 'Zeile' : 'Zeilen'} nicht ganz sichtbar (Fenster zu klein)`;
}

/**
 * Trenner gezogen? Höhe vor (from) und nach (h) einem Zeigerdruck: unter 2 px Änderung kein Ziehen
 * (null), sonst die zu merkende Höhe, höchstens Zeilen × 40 + 8.
 */
export function draggedStatsHeight(from: number | null, h: number, rows: number): number | null {
  if (from === null || Math.abs(h - from) < 2) return null;
  return Math.min(Math.round(h), statsMaxHeight(rows));
}

/**
 * Ende eines Zeigerdrucks: null = kein Ziehen; sonst die zu merkende Höhe (keep) und – wenn die Grenzen
 * aus clampStatsHeight sie nicht zulassen – die sofort anzuwendende Höhe (apply), sonst apply null.
 */
export function statsDragResult(
  from: number | null,
  h: number,
  rows: number,
  totalPx: number,
  reservedPx = 0,
): { keep: number; apply: number | null } | null {
  const keep = draggedStatsHeight(from, h, rows);
  if (keep === null) return null;
  const applied = clampStatsHeight(keep, rows, totalPx, reservedPx);
  return { keep, apply: Math.abs(applied - h) > 1 ? applied : null };
}

/**
 * Mindest-Bar-Abstand (CSS-px) für Text: STATS_TEXT_MIN_CHARS Zeichen der Schriftbreite plus Rand passen
 * in die Spalte (Spalte = 94 % des Bar-Abstands). Gekoppelt an die Schrift: größere Schrift → später Text.
 */
export function statsTextMinBs(charWidthPx: number): number {
  return (STATS_TEXT_MIN_CHARS * charWidthPx + 2) / 0.94;
}

export interface StatsInput {
  offsetH: number;
  tfSec: number;
  /** Datenende (ms, exklusiv): Dauer des letzten, noch laufenden Bars */
  dataTo: number;
  /** Beginn des Datenfensters (s): CVD nur, wenn der Tagesbeginn im Fenster liegt */
  windowStartSec: number;
  /** Bar-Abschnitte im Fenster ohne Daten (Lücken, markEmpty) als [von, bis) in s */
  gaps?: readonly [number, number][];
}

/** F-1: Tages-CVD nur, wenn die Tagesgrenze (UTC + offsetH) auf einer Bar-Grenze liegt. */
export const CVD_UNALIGNED_NOTE = 'CVD: Tagesgrenze liegt nicht auf der Bar-Grenze';

export function cvdAligned(offsetH: number, tfSec: number): boolean {
  return (((offsetH * 3600) % tfSec) + tfSec) % tfSec === 0;
}

/** Spalten je Zeile, Index = Item-Index des Fensters; NaN = nicht berechenbar („–"). */
export type StatsColumns = Partial<Record<StatRow, Float64Array>>;

/**
 * Werte je Bar aus den Items des Fensters (einmal je Fensterwechsel). Mengen in Lots, Delta % in Prozent,
 * Vol/s in Lots je Sekunde. CVD setzt an jeder Tagesgrenze (UTC + offsetH) zurück und ist NaN
 *  - solange der Tagesbeginn vor dem Fenster liegt (sonst fehlte der Anfang des Tages),
 *  - ab einer Lücke (Abschnitt ohne Daten) bis zur nächsten Tagesgrenze (F-2),
 *  - immer, wenn die Tagesgrenze nicht auf einer Bar-Grenze liegt (F-1; dann fehlt die Spalte ganz).
 * Minuten ohne Trades fehlen in den Daten der API grundsätzlich (z. B. das Loch am 2026-10-27): der CVD
 * summiert die vorhandenen Bars – das ist der Datenstand, kein Rechenfehler.
 */
export function computeStats(items: readonly BarItem[], x: StatsInput): StatsColumns {
  const n = items.length;
  const col = () => new Float64Array(n);
  const out: StatsColumns = {
    vol: col(),
    buy: col(),
    sell: col(),
    delta: col(),
    deltaPct: col(),
    ...(cvdAligned(x.offsetH, x.tfSec) ? { cvd: col() } : {}),
    aggN: col(),
    aggDelta: col(),
    volSec: col(),
  };
  const off = x.offsetH * 3600;
  const gaps = x.gaps ?? [];
  let day = Number.NaN;
  let dayStart = 0;
  let cvd = Number.NaN;
  for (let i = 0; i < n; i++) {
    const it = items[i]!;
    const b = it.b;
    const s = it.s;
    const v = b + s;
    out.vol![i] = v;
    out.buy![i] = b;
    out.sell![i] = s;
    out.delta![i] = b - s;
    out.deltaPct![i] = v > 0 ? ((b - s) / v) * 100 : Number.NaN;
    if (out.cvd) {
      const d = Math.floor((it.t - off) / 86_400);
      if (d !== day) {
        day = d;
        dayStart = d * 86_400 + off;
        // Tagesbeginn im Fenster? Sonst fehlt der Anfang → unbekannt bis zur nächsten Grenze
        cvd = dayStart >= x.windowStartSec ? 0 : Number.NaN;
      }
      // Lücke zwischen Tagesbeginn und diesem Bar → unbekannt bis zur nächsten Grenze
      for (const [gs, ge] of gaps) if (gs < it.t && ge > dayStart) cvd = Number.NaN;
      cvd += b - s;
      out.cvd[i] = cvd;
    }
    out.aggN![i] = it.ba + it.sa;
    out.aggDelta![i] = it.ba - it.sa;
    const dur = Math.min(x.tfSec, x.dataTo / 1000 - it.t);
    out.volSec![i] = dur > 0 ? v / dur : Number.NaN;
  }
  // Zusatzspalten der API (falls geliefert)
  for (const def of STAT_ROWS) {
    if (!def.column) continue;
    if (!items.some((it) => it.x?.[def.column!] !== undefined)) continue;
    const c = col();
    for (let i = 0; i < n; i++) c[i] = items[i]!.x?.[def.column] ?? Number.NaN;
    out[def.id] = c;
  }
  return out;
}

/**
 * High/Low Ratio (§6.1) aus den dünn besetzten Leveln eines Bars: High = b(oberste−1) / b(oberste),
 * Low = s(unterste+1) / s(unterste); nur bei ≥ 3 Zeilen im Bar-Range und Nenner > 0, sonst NaN.
 */
export function highLowRatio(
  row: ArrayLike<number>,
  buy: ArrayLike<number>,
  sell: ArrayLike<number>,
  s: number,
  e: number,
  rowLow: number,
  rowHigh: number,
): [number, number] {
  if (rowHigh - rowLow + 1 < 3 || e <= s) return [Number.NaN, Number.NaN];
  const at = (r: number, side: ArrayLike<number>) => {
    for (let j = s; j < e; j++) if (row[j] === r) return side[j]!;
    return 0;
  };
  const top = at(rowHigh, buy);
  const bot = at(rowLow, sell);
  return [
    top > 0 ? at(rowHigh - 1, buy) / top : Number.NaN,
    bot > 0 ? at(rowLow + 1, sell) / bot : Number.NaN,
  ];
}

/**
 * Hover über dem Stats-Grid (y in CSS-px der Stats-Pane): Zeile und exakter Wert des Bars, sonst ''.
 * value(id) liefert den Wert der Zeile für den Bar (NaN/null = keiner); notes = Hinweise statt Werten.
 */
export function statsHoverText(
  rows: readonly StatRow[],
  y: number,
  rowPx: number,
  value: (id: StatRow) => number | null,
  notes: Partial<Record<StatRow, string>>,
  qtyDecimals: number,
  base: string,
): string {
  if (!(rowPx > 0) || y < 0) return '';
  const id = rows[Math.floor(y / rowPx)];
  const def = id ? STAT_ROWS.find((r) => r.id === id) : undefined;
  if (!def) return '';
  const v = value(def.id);
  let txt: string;
  if (notes[def.id] && (v === null || !Number.isFinite(v))) txt = notes[def.id]!;
  else if (v === null || !Number.isFinite(v)) txt = '–';
  else {
    // wie überall: Tausendergruppen, Vorzeichen bei Zeilen mit Vorzeichen-Bedeutung (nie bei 0)
    const sg = def.signed;
    const q = (lots: number) => (lots / 10 ** qtyDecimals).toFixed(qtyDecimals);
    txt =
      def.unit === 'pct'
        ? `${groupDecimal(v.toFixed(1), sg)} %`
        : def.unit === 'ratio'
          ? groupDecimal(v.toFixed(2))
          : def.unit === 'count'
            ? groupDecimal(String(Math.round(v)), sg)
            : def.unit === 'qtyPerSec'
              ? `${groupDecimal(q(v))} ${base}/s`
              : def.unit === 'usdt'
                ? `${groupDecimal(v.toFixed(0))} USDT (Untergrenze)`
                : `${groupDecimal(q(v), sg)} ${base}`;
  }
  return `Stats ${def.label}: ${txt} · ${def.title}`;
}

/** K-/M-Formatierung (§6.2): Menge in Lots → Basiswährung, kurz. */
export function formatStat(v: number, unit: Unit, qtyDecimals: number): string {
  if (!Number.isFinite(v)) return '–';
  // Prozent: ab |x| ≥ 10 ganzzahlig, darunter eine Stelle (einheitlich mit der kompakten Form)
  if (unit === 'pct') return Math.abs(v) >= 9.95 ? `${Math.round(v)}%` : `${v.toFixed(1)}%`;
  if (unit === 'ratio') return v.toFixed(2);
  if (unit === 'usdt' && Math.abs(v) < 1000) return String(Math.round(v));
  const q = unit === 'count' || unit === 'usdt' ? v : v / 10 ** qtyDecimals;
  const a = Math.abs(q);
  const sign = q < 0 ? '-' : '';
  if (a >= 1e6) return `${sign}${(a / 1e6).toFixed(2)}M`;
  if (a >= 1e4) return `${sign}${(a / 1e3).toFixed(1)}K`;
  if (a >= 1e3) return `${sign}${(a / 1e3).toFixed(2)}K`;
  if (unit === 'count') return `${sign}${Math.round(a)}`;
  return `${sign}${a >= 100 ? a.toFixed(0) : a >= 10 ? a.toFixed(1) : a.toFixed(2)}`;
}

/**
 * Formatierte Zahl mit Vorzeichenregel: Zeilen mit Vorzeichen-Bedeutung zeigen „+" bei positiven
 * Werten; eine auf Null gerundete Anzeige trägt nie ein Vorzeichen (auch kein „-").
 */
export function signedStat(str: string, signed: boolean): string {
  if (str === '–') return str;
  const neg = str.startsWith('-');
  const body = neg ? str.slice(1) : str;
  if (!/[1-9]/.test(body)) return body;
  return neg ? str : signed ? `+${body}` : body;
}

/**
 * Kompakte Form (höchstens etwa 4–5 Zeichen) für schmale Spalten: Prozent ganzzahlig, Ratio mit einer
 * Stelle, Mengen ohne Nachkommastellen ab 10, K/M mit einer Stelle unter 10 (z. B. „1.2K", „45K", „-3%").
 */
export function formatStatCompact(v: number, unit: Unit, qtyDecimals: number): string {
  if (!Number.isFinite(v)) return '–';
  if (unit === 'pct') return `${Math.round(v)}%`;
  if (unit === 'ratio') return v.toFixed(1);
  if (unit === 'usdt' && Math.abs(v) < 999.5) return String(Math.round(v));
  const q = unit === 'count' || unit === 'usdt' ? v : v / 10 ** qtyDecimals;
  const a = Math.abs(q);
  const sign = q < 0 ? '-' : '';
  const short = (x: number, suffix: string) =>
    `${sign}${x >= 9.95 ? Math.round(x) : x.toFixed(1)}${suffix}`;
  if (a >= 999_500) return short(a / 1e6, 'M');
  if (a >= 999.5) return short(a / 1e3, 'K');
  if (a >= 9.95 || unit === 'count') return `${sign}${Math.round(a)}`;
  return `${sign}${a.toFixed(1)}`;
}

/** Schattierung (§6.2): z = (x − μ)/σ über die sichtbaren Bars, Intensität min(1, |z|/3). */
export function shadeIntensity(v: number, mean: number, sd: number): number {
  if (!Number.isFinite(v) || !(sd > 0)) return 0;
  return Math.min(1, Math.abs((v - mean) / sd) / 3);
}

export function meanSd(values: Float64Array, from: number, to: number): [number, number] {
  let n = 0;
  let sum = 0;
  let sq = 0;
  for (let i = from; i < to; i++) {
    const v = values[i]!;
    if (!Number.isFinite(v)) continue;
    n++;
    sum += v;
    sq += v * v;
  }
  if (n === 0) return [0, 0];
  const m = sum / n;
  return [m, Math.sqrt(Math.max(0, sq / n - m * m))];
}

export const STATS_STEPS = 8;
const POS = [38, 166, 154];
const NEG = [239, 83, 80];
const NEU = [86, 132, 214];
const rgba = (c: number[], a: number) => `rgba(${c[0]},${c[1]},${c[2]},${a.toFixed(3)})`;
/** Farbtabelle: [positiv | negativ | ohne Vorzeichen] × STATS_STEPS Stufen. */
export const STATS_PALETTE: readonly string[] = [POS, NEG, NEU].flatMap((c) =>
  Array.from({ length: STATS_STEPS }, (_, s) => rgba(c, 0.06 + (0.5 * (s + 1)) / STATS_STEPS)),
);

/** Farbindex einer Zelle oder −1 (keine Füllung). */
export function statColor(v: number, signed: boolean, mean: number, sd: number): number {
  const t = shadeIntensity(v, mean, sd);
  if (t <= 0) return -1;
  const step = Math.min(STATS_STEPS - 1, Math.floor(t * STATS_STEPS));
  if (signed) return (v >= 0 ? 0 : 1) * STATS_STEPS + step;
  return v > mean ? 2 * STATS_STEPS + step : -1;
}

/**
 * Farben der Liquidationszeilen: Long-Liquidationen magenta, Short cyan (wie die Marker), Stufe nach
 * Höhe über dem Mittel; 0 bleibt leer.
 */
const LIQ_L = [214, 79, 214];
const LIQ_S = [38, 198, 218];
export const LIQ_PALETTE: readonly string[] = [LIQ_L, LIQ_S].flatMap((c) =>
  Array.from({ length: STATS_STEPS }, (_, s) => rgba(c, 0.1 + (0.55 * (s + 1)) / STATS_STEPS)),
);

/** Farbindex einer Liquidationszelle in LIQ_PALETTE (+ STATS_PALETTE.length) oder −1. */
export function liqColor(v: number, long: boolean, mean: number, sd: number): number {
  if (!Number.isFinite(v) || v <= 0) return -1;
  const t = sd > 0 ? Math.min(1, Math.max(0.15, (v - mean) / sd / 3 + 0.3)) : 0.5;
  const step = Math.min(STATS_STEPS - 1, Math.floor(t * STATS_STEPS));
  return STATS_PALETTE.length + (long ? 0 : STATS_STEPS) + step;
}

export type StatsItem = BarItem & CustomData<Time>;

/** Vom Controller gesetzter Zustand des Grids (nicht reaktiv). */
export class StatsContext {
  rows: StatRow[] = [...STATS_DEFAULT_ROWS];
  cols: StatsColumns = {};
  qtyDecimals = 3;
  /** High/Low Ratio eines Bars (Footprint-Level der gezeichneten Zeilengröße) oder null */
  hlRatio: ((t: number) => [number, number] | null) | null = null;
  /**
   * Liquidationen eines Bars (Etappe B): [Long, Short] in USDT; null = unbekannt (nicht aufgezeichnet,
   * nicht geladen). 0 = aufgezeichnet, keine gemeldete Liquidation.
   */
  liq: ((t: number) => [number, number] | null) | null = null;
  /** Hinweis statt Werten je Zeile (z. B. CVD bei nicht ausgerichteter Tagesgrenze) */
  notes: Partial<Record<StatRow, string>> = {};
  /** Zeilengröße, mit der Ratios (und Imbalances) gerechnet sind, z. B. „20 USDT" (H-4) */
  rowSize = '';

  /** Hinweise für Zeilen, deren API-Spalte im Fenster fehlt (nicht geliefert ≠ 0). */
  missingNotes(
    statsRequested: boolean,
    bad: ReadonlyMap<string, string> = new Map(),
  ): Partial<Record<StatRow, string>> {
    const out: Partial<Record<StatRow, string>> = {};
    for (const def of STAT_ROWS)
      if (def.column && bad.has(def.column))
        out[def.id] = `Werte unbrauchbar (${bad.get(def.column)}) – verworfen`;
      else if (def.column && !this.cols[def.id])
        out[def.id] = statsRequested
          ? '– (vom Server für diesen Zeitrahmen nicht geliefert)'
          : '– (vom Server nicht geliefert)';
    return out;
  }

  /** Serie gewechselt (Symbol/tf): Werte der alten Serie verwerfen (H-1). */
  reset(): void {
    this.cols = {};
    this.notes = {};
    this.rowSize = '';
  }
  /** Letzter Frame: Stufe ('text' | 'shade' | 'hidden'), gezeichnete Zellen, Zeit */
  stats = {
    lod: 'hidden' as 'text' | 'shade' | 'hidden',
    cells: 0,
    /** Zeilenhöhe und Schrift (CSS-px) des letzten Frames */
    rowPx: 0,
    fontPx: 0,
    /** Zeilen, die in der Pane nicht ganz sichtbar sind (kleines Fenster) */
    hiddenRows: 0,
    lastMs: 0,
    frames: 0,
    maxMs: 0,
  };
}

class StatsRenderer implements ICustomSeriesPaneRenderer {
  data: PaneRendererCustomData<Time, StatsItem> | null = null;
  readonly sc: StatsContext;
  /** Schriftmaße (Bitmap-px) zum Schlüssel Schrift/Pixelverhältnis/Zeilen */
  private metricsKey = '';
  private charW = 0;
  private labelW = 0;
  constructor(sc: StatsContext) {
    this.sc = sc;
  }

  draw(target: Target): void {
    const t0 = performance.now();
    target.useBitmapCoordinateSpace((s) => this.drawImpl(s));
    const ms = performance.now() - t0;
    const st = this.sc.stats;
    st.lastMs = ms;
    st.maxMs = Math.max(st.maxMs, ms);
    st.frames++;
  }

  private drawImpl(scope: Scope): void {
    const d = this.data;
    const sc = this.sc;
    const ctx = scope.context;
    const hpr = scope.horizontalPixelRatio;
    const vpr = scope.verticalPixelRatio;
    sc.stats.cells = 0;
    if (!d || !d.visibleRange || d.bars.length === 0) return;
    const from = Math.max(0, d.visibleRange.from);
    const to = Math.min(d.bars.length, d.visibleRange.to);
    const bs = d.barSpacing;
    const rows = sc.rows.map((id) => STAT_ROWS.find((r) => r.id === id)!).filter(Boolean);
    // Zeilenhöhe und Schrift aus der Pane-Höhe (wächst mit dem gezogenen Trenner)
    const { rowPx, fontPx } = statsLayout(scope.bitmapSize.height / vpr, rows.length, bs);
    sc.stats.fontPx = fontPx;
    const rh = Math.round(rowPx * vpr);
    // tatsächlich gezeichnete Zeilenhöhe in CSS-px (gerundet auf Bitmap-px): gleiche Grundlage für
    // Hover und ausgeblendete Zeilen wie fürs Zeichnen, auch bei gebrochenem Pixelverhältnis
    sc.stats.rowPx = rh / vpr;
    ctx.font = `${Math.round(fontPx * vpr)}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
    ctx.textBaseline = 'middle';
    // Schriftmaße und Etikettenbreite nur bei geänderter Schrift/Zeilen messen, nicht je Frame
    const key = `${fontPx}|${hpr}|${vpr}|${sc.rows.join(',')}`;
    if (key !== this.metricsKey) {
      this.metricsKey = key;
      this.charW = ctx.measureText('0').width;
      this.labelW = Math.max(0, ...rows.map((r) => ctx.measureText(r.label).width));
    }
    const charW = this.charW;
    // H-5: unten links sitzt das Logo der Bibliothek (Attribution) – Etiketten dort eingerückt
    // (Logo gemessen: ca. 12…28 px über dem unteren Rand, bis x ≈ 44 px)
    const logoTop = scope.bitmapSize.height - Math.round(28 * vpr);
    const inLogo = (ri: number) => (ri + 1) * rh > logoTop + vpr;
    const labelX = (ri: number) => Math.round((inLogo(ri) ? 48 : 4) * hpr);
    const lastRow = rows.length - 1;
    // Etikettenspalte: deckend, so breit wie das breiteste (ggf. eingerückte) Etikett plus Abstand
    const lw = Math.round(
      Math.max(labelX(0), lastRow >= 0 ? labelX(lastRow) : 0) +
        this.labelW +
        STATS_LABEL_GAP_PX * hpr,
    );
    const lod =
      bs >= statsTextMinBs(charW / hpr) ? 'text' : bs >= STATS_SHADE_MIN_BS ? 'shade' : 'hidden';
    sc.stats.lod = lod;
    if (lod !== 'hidden' && to > from) {
      // High/Low Ratio je Frame aus den Kacheln (nur sichtbare Bars, billig)
      const needHl = rows.some((r) => r.id === 'hiRatio' || r.id === 'loRatio');
      let hiCol: Float64Array | null = null;
      let loCol: Float64Array | null = null;
      let lqL: Float64Array | null = null;
      let lqS: Float64Array | null = null;
      if (rows.some((r) => LIQ_STAT_ROWS.includes(r.id)) && sc.liq) {
        lqL = new Float64Array(to - from).fill(Number.NaN);
        lqS = new Float64Array(to - from).fill(Number.NaN);
        for (let i = from; i < to; i++) {
          const r = sc.liq(d.bars[i]!.originalData.t);
          if (r) {
            lqL[i - from] = r[0];
            lqS[i - from] = r[1];
          }
        }
      }
      if (needHl) {
        hiCol = new Float64Array(to - from).fill(Number.NaN);
        loCol = new Float64Array(to - from).fill(Number.NaN);
        for (let i = from; i < to; i++) {
          const r = sc.hlRatio?.(d.bars[i]!.originalData.t);
          if (r) {
            hiCol[i - from] = r[0];
            loCol[i - from] = r[1];
          }
        }
      }
      const colW = Math.max(1, Math.round(bs * 0.94 * hpr));
      ctx.textAlign = 'center';
      rows.forEach((def, ri) => {
        const y = ri * rh;
        const col =
          def.id === 'hiRatio'
            ? hiCol
            : def.id === 'loRatio'
              ? loCol
              : def.id === 'liqLong'
                ? lqL
                : def.id === 'liqShort'
                  ? lqS
                  : (sc.cols[def.id] ?? null);
        if (!col) return; // API-Spalte fehlt: nur das Etikett (unten)
        const off =
          def.id === 'hiRatio' || def.id === 'loRatio' || LIQ_STAT_ROWS.includes(def.id) ? from : 0;
        const [mean, sd] = meanSd(col, from - off, to - off);
        // Füllungen je Farbe gebündelt
        const buckets: number[][] = Array.from(
          { length: STATS_PALETTE.length + LIQ_PALETTE.length },
          () => [],
        );
        for (let i = from; i < to; i++) {
          const c =
            def.id === 'liqLong' || def.id === 'liqShort'
              ? liqColor(col[i - off]!, def.id === 'liqLong', mean, sd)
              : statColor(col[i - off]!, def.signed, mean, sd);
          if (c >= 0) buckets[c]!.push(Math.round(d.bars[i]!.x * hpr - colW / 2));
        }
        buckets.forEach((xs, c) => {
          if (xs.length === 0) return;
          ctx.fillStyle =
            c < STATS_PALETTE.length ? STATS_PALETTE[c]! : LIQ_PALETTE[c - STATS_PALETTE.length]!;
          ctx.beginPath();
          for (const x of xs) ctx.rect(x, y + 1, colW, rh - 2);
          ctx.fill();
        });
        if (lod === 'text') {
          ctx.fillStyle = '#d7dde6';
          const room = colW - 2 * hpr;
          for (let i = from; i < to; i++) {
            const v = col[i - off]!;
            // volle Form, bei Platzmangel kompakte Zahl statt gar keiner
            // Vorzeichen immer bei Zeilen mit Vorzeichen-Bedeutung (Delta, CVD, …): „+" wie „-",
            // aber nie an einer gerundeten Null („0%", nicht „+0%"/„-0%")
            let str = signedStat(formatStat(v, def.unit, sc.qtyDecimals), def.signed);
            if (str.length * charW > room)
              str = signedStat(formatStatCompact(v, def.unit, sc.qtyDecimals), def.signed);
            if (str.length * charW > room) continue;
            const cx = Math.round(d.bars[i]!.x * hpr);
            // nicht halb unter der Etikettenspalte
            if (cx - (str.length * charW) / 2 < lw) continue;
            ctx.fillText(str, cx, y + rh / 2);
            sc.stats.cells++;
          }
        }
      });
    }
    // Etiketten links in eigener, deckender Spalte (keine Werte scheinen durch)
    ctx.fillStyle = '#0f1217';
    ctx.fillRect(0, 0, lw, rows.length * rh);
    ctx.fillStyle = '#2a313c';
    ctx.fillRect(lw - Math.round(4 * hpr), 0, Math.max(1, Math.round(hpr)), rows.length * rh);
    ctx.textAlign = 'left';
    rows.forEach((def, ri) => {
      const y = ri * rh;
      const missing = !!def.column && !sc.cols[def.id];
      ctx.fillStyle = missing ? '#8b949e' : '#9aa4b2';
      ctx.fillText(def.label, labelX(ri), y + rh / 2);
      const note =
        sc.notes[def.id] ??
        ((def.id === 'hiRatio' || def.id === 'loRatio') && sc.rowSize ? `Zeile ${sc.rowSize}` : '');
      if (note) {
        // Hinweis rechts (Ratios: Zeilengröße der Footprint-Level) bzw. statt Werten
        const w = ctx.measureText(note).width;
        const x = sc.notes[def.id]
          ? lw + Math.round(8 * hpr)
          : scope.bitmapSize.width - w - 6 * hpr;
        ctx.fillStyle = 'rgba(15, 18, 23, 0.92)';
        ctx.fillRect(x - 3 * hpr, y + 1, w + 6 * hpr, rh - 2);
        ctx.fillStyle = '#c9a74a';
        ctx.fillText(note, x, y + rh / 2);
      }
      ctx.fillStyle = '#1f2630';
      ctx.fillRect(0, y + rh - 1, scope.bitmapSize.width, 1);
    });
    // Fenster zu klein: untere Zeilen ganz oder teilweise abgeschnitten – dezent links in der letzten
    // ganz sichtbaren Zeile (über den ältesten Werten, nie über den neuesten am rechten Rand)
    const hidden = statsHiddenRows(scope.bitmapSize.height / vpr, rows.length, rh / vpr);
    sc.stats.hiddenRows = hidden;
    if (hidden > 0 && hidden < rows.length) {
      const text = statsHiddenNote(hidden);
      const w = ctx.measureText(text).width;
      const y = (rows.length - hidden - 1) * rh;
      const x = lw + Math.round(8 * hpr);
      ctx.fillStyle = 'rgba(15, 18, 23, 0.92)';
      ctx.fillRect(x - 3 * hpr, y + 1, w + 6 * hpr, rh - 2);
      ctx.fillStyle = '#8b949e';
      ctx.fillText(text, x, y + rh / 2);
    }
    if (lod === 'hidden') {
      ctx.fillStyle = '#6b7380';
      ctx.fillText('Stats: Bars zu schmal (< 4 px)', lw + Math.round(8 * hpr), rh / 2);
    }
  }
}

export class StatsSeriesView implements ICustomSeriesPaneView<
  Time,
  StatsItem,
  CustomSeriesOptions
> {
  private readonly r: StatsRenderer;
  constructor(sc: StatsContext) {
    this.r = new StatsRenderer(sc);
  }
  renderer(): StatsRenderer {
    return this.r;
  }
  update(data: PaneRendererCustomData<Time, StatsItem>): void {
    this.r.data = data;
  }
  priceValueBuilder(): CustomSeriesPricePlotValues {
    return [0];
  }
  isWhitespace(
    item: StatsItem | CustomSeriesWhitespaceData<Time>,
  ): item is CustomSeriesWhitespaceData<Time> {
    return (item as Partial<StatsItem>).close === undefined;
  }
  defaultOptions(): CustomSeriesOptions {
    return { ...customSeriesDefaultOptions, lastValueVisible: false, priceLineVisible: false };
  }
}
