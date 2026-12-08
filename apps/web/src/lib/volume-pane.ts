// Volumenbalken unter dem Kursbereich (klassische Volumenreihe wie in TradingView): je Kerze ein Balken,
// Höhe = Volumen der Kerze (Basiswährung, Bid + Ask = BarItem.v), Farbe nach Kerzenrichtung. Umsetzung
// als Custom Series (wie das Stats-Grid) in einer eigenen Pane direkt unter der Hauptpane (über einem
// eingeschalteten Stats-Grid): sie liest dieselben Bar-Items wie die Kerzen (keine Kopie, keine eigene
// Abfrage), die Bibliothek liefert je Frame die x-Position jedes sichtbaren Bars – Ausrichtung,
// Zoom/Scroll und Fadenkreuz kommen von der gemeinsamen Zeitachse; Balken so breit wie die Kerzenkörper.
// Die rechte Preisachse der Pane ist die Volumenskala (Autoskalierung auf das Maximum der sichtbaren
// Bars, Achsenwerte der Bibliothek, kompakt formatiert). Die Pane verwaltet der Controller.
import {
  customSeriesDefaultOptions,
  type CustomData,
  type CustomSeriesOptions,
  type CustomSeriesPricePlotValues,
  type CustomSeriesWhitespaceData,
  type ICustomSeriesPaneRenderer,
  type ICustomSeriesPaneView,
  type PaneRendererCustomData,
  type PriceToCoordinateConverter,
  type Time,
} from 'lightweight-charts';
import { fmtQty } from './format.ts';
import { DOWN_COLOR, UP_COLOR } from './footprint-series.ts';
import { MAIN_MIN_PX, MAIN_MIN_SHARE, STATS_MIN_PANE_PX } from './stats-grid.ts';
import type { BarItem } from './types.ts';

/** Kerzenfarben (Chart) mit Deckkraft: die Balken stehen ruhiger als die Kerzen selbst. */
export const VOLUME_ALPHA = 0.6;
export const VOLUME_UP_COLOR = withAlpha(UP_COLOR, VOLUME_ALPHA);
export const VOLUME_DOWN_COLOR = withAlpha(DOWN_COLOR, VOLUME_ALPHA);

/** Standardhöhe: Anteil der Chart-Höhe (alle Panes), begrenzt auf [MIN, DEFAULT_MAX] CSS-px. */
export const VOLUME_DEFAULT_SHARE = 0.18;
export const VOLUME_MIN_PX = 48;
export const VOLUME_DEFAULT_MAX_PX = 160;
/** Gezogen höchstens so viel der Chart-Höhe (die Hauptpane hat ohnehin Vorrang, siehe paneLayout). */
export const VOLUME_MAX_SHARE = 0.45;

/** '#rrggbb' → 'rgba(r, g, b, a)'. */
export function withAlpha(hex: string, a: number): string {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

/** Richtung der Kerze: Schluss ≥ Eröffnung = steigend (grün), sonst fallend (rot). Ganzzahlige Preise. */
export function volumeUp(it: Pick<BarItem, 'o' | 'c'>): boolean {
  return it.c >= it.o;
}

export function volumeColor(it: Pick<BarItem, 'o' | 'c'>): string {
  return volumeUp(it) ? VOLUME_UP_COLOR : VOLUME_DOWN_COLOR;
}

/** Volumen eines Bars in Basiswährung (Lots / 10^qtyDecimals). */
export function volumeValue(it: Pick<BarItem, 'v'>, qtyDecimals: number): number {
  return it.v / 10 ** qtyDecimals;
}

/**
 * Breite eines Kerzenkörpers in Bitmap-px – dieselbe Formel wie die Kerzen der Bibliothek
 * (lightweight-charts 5.3 optimalCandlestickWidth): ein Volumenbalken ist so breit wie die Kerze darüber.
 */
export function candleBodyWidth(barSpacing: number, pixelRatio: number): number {
  if (barSpacing >= 2.5 && barSpacing <= 4) return Math.floor(3 * pixelRatio);
  const coeff = 1 - (0.2 * Math.atan(Math.max(4, barSpacing) - 4)) / (Math.PI * 0.5);
  const res = Math.floor(barSpacing * coeff * pixelRatio);
  return Math.max(Math.floor(pixelRatio), Math.min(res, Math.floor(barSpacing * pixelRatio)));
}

/**
 * Spalte eines Balkens in Bitmap-px [links, rechts) um die Bar-Mitte x (CSS-px) – wie ein Kerzenkörper
 * zentriert (gleiche Rundung wie die Bibliothek: links = round(x · pr) − ⌊w / 2⌋).
 */
export function volumeColumn(x: number, barSpacing: number, pixelRatio: number): [number, number] {
  const w = candleBodyWidth(barSpacing, pixelRatio);
  const left = Math.round(x * pixelRatio) - Math.floor(w / 2);
  return [left, left + w];
}

/** Stellen ohne überflüssige Nullen („1.50" → „1.5", „3.00" → „3"). */
function trim(s: string): string {
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
}

/**
 * Kompakte Zahl für Volumenachse und Fadenkreuz-Etikett: 950, 12.5, 0.042, 1.2K, 12.5K, 3.4M, 1.25B –
 * mit Punkt wie die übrigen Zahlen der App (Stats-Zeilen). Bis zu zwei Nachkommastellen bei K/M/B,
 * damit die Achsenwerte der Bibliothek (Schritte 1/2/2.5/5 × 10^k) unterscheidbar bleiben.
 */
export function fmtVolumeCompact(v: number): string {
  if (!Number.isFinite(v)) return '';
  const a = Math.abs(v);
  const sign = v < 0 ? '-' : '';
  const unit = (x: number, s: string) => `${sign}${trim(x.toFixed(2))}${s}`;
  if (a >= 999_995_000) return unit(a / 1e9, 'B');
  if (a >= 999_995) return unit(a / 1e6, 'M');
  if (a >= 999.995) return unit(a / 1e3, 'K');
  if (a === 0) return '0';
  if (a >= 100) return `${sign}${Math.round(a)}`;
  if (a >= 10) return `${sign}${trim(a.toFixed(1))}`;
  if (a >= 1) return `${sign}${trim(a.toFixed(2))}`;
  return `${sign}${trim(a.toFixed(4)) || '0'}`;
}

/**
 * Text des Fadenkreuzes über einem Volumenbalken: exakter Wert in Basiswährung (Einheit benannt) und
 * die Richtung der Kerze; eine laufende Kerze ist als vorläufig gekennzeichnet.
 */
export function volumeHoverText(it: BarItem, qtyDecimals: number, base: string): string {
  const dir = volumeUp(it) ? 'Kerze steigend' : 'Kerze fallend';
  const live = it.live ? ' · vorläufig (live)' : '';
  return `Volumen ${fmtQty(it.v, qtyDecimals)} ${base} (Bid + Ask) · ${dir}${live}`;
}

/** Standardhöhe der Volumen-Pane (CSS-px) bei Chart-Höhe totalPx (Summe aller Panes). */
export function volumeDefaultHeight(totalPx: number): number {
  const t = totalPx > 0 ? totalPx : 600;
  return Math.min(
    VOLUME_DEFAULT_MAX_PX,
    Math.max(VOLUME_MIN_PX, Math.round(t * VOLUME_DEFAULT_SHARE)),
  );
}

/** Gewünschte (gezogene) Höhe auf [MIN, MAX_SHARE × Chart-Höhe] begrenzen. */
export function clampVolumeWant(want: number, totalPx: number): number {
  const hi =
    totalPx > 0 ? Math.max(VOLUME_MIN_PX, Math.floor(totalPx * VOLUME_MAX_SHARE)) : Infinity;
  return Math.min(hi, Math.max(VOLUME_MIN_PX, Math.round(want)));
}

/** Höhen der Panes (CSS-px): Hauptpane, Volumen (0 = keine), Stats (0 = keine). */
export interface PaneHeights {
  main: number;
  vol: number;
  stats: number;
}

/**
 * Aufteilung der festen Chart-Höhe (Summe aller Panes): die Gesamthöhe ändert sich nie, die Hauptpane
 * gibt die Höhe der Unterflächen ab. Volumen zuerst (klein, feste Höhe), dann das Stats-Grid mit seiner
 * eigenen Regel (`stats` = bereits nach clampStatsHeight begrenzte Höhe unter Abzug des Volumens). Die
 * Hauptpane behält mindestens max(200 px, 40 %); reicht die Höhe dafür nicht, werden Volumen und Stats
 * kleiner, nie unter die Mindesthöhe einer Pane der Bibliothek (30 px).
 */
export function paneLayout(
  totalPx: number,
  volWant: number | null,
  stats: number | null,
): PaneHeights {
  const mainMin = Math.max(MAIN_MIN_PX, Math.ceil(totalPx * MAIN_MIN_SHARE));
  const statsMin = stats === null ? 0 : STATS_MIN_PANE_PX;
  let vol = 0;
  if (volWant !== null) {
    const room = totalPx - mainMin - statsMin;
    vol = Math.max(STATS_MIN_PANE_PX, Math.min(clampVolumeWant(volWant, totalPx), room));
  }
  let st = 0;
  if (stats !== null) st = Math.max(STATS_MIN_PANE_PX, Math.min(stats, totalPx - mainMin - vol));
  return { main: Math.max(STATS_MIN_PANE_PX, totalPx - vol - st), vol, stats: st };
}

export type VolumeItem = BarItem & CustomData<Time>;

type Target = Parameters<ICustomSeriesPaneRenderer['draw']>[0];

class VolumeRenderer implements ICustomSeriesPaneRenderer {
  data: PaneRendererCustomData<Time, VolumeItem> | null = null;
  qtyDecimals = 3;
  /** Letzter Frame: gezeichnete Balken und Zeit (ms) – Diagnose */
  readonly stats = { bars: 0, lastMs: 0 };

  draw(target: Target, priceToY: PriceToCoordinateConverter): void {
    const t0 = performance.now();
    target.useBitmapCoordinateSpace((scope) => {
      const d = this.data;
      this.stats.bars = 0;
      if (!d || !d.visibleRange || d.bars.length === 0) return;
      const ctx = scope.context;
      const hpr = scope.horizontalPixelRatio;
      const vpr = scope.verticalPixelRatio;
      const y0m = priceToY(0);
      if (y0m === null) return;
      const y0 = Math.round(y0m * vpr);
      const from = Math.max(0, d.visibleRange.from);
      const to = Math.min(d.bars.length, d.visibleRange.to);
      const scale = 10 ** this.qtyDecimals;
      // zwei Durchgänge (erst steigend, dann fallend): ein Farbwechsel je Frame statt je Balken
      for (const up of [true, false]) {
        ctx.fillStyle = up ? VOLUME_UP_COLOR : VOLUME_DOWN_COLOR;
        for (let i = from; i < to; i++) {
          const b = d.bars[i]!;
          const it = b.originalData;
          if (it.v === undefined || it.v <= 0 || volumeUp(it) !== up) continue;
          const ym = priceToY(it.v / scale);
          if (ym === null) continue;
          // mindestens 1 px hoch: ein Balken mit Volumen bleibt sichtbar
          const y = Math.min(Math.round(ym * vpr), y0 - 1);
          const [l, r] = volumeColumn(b.x, d.barSpacing, hpr);
          ctx.fillRect(l, y, r - l, y0 - y);
          this.stats.bars++;
        }
      }
    });
    this.stats.lastMs = performance.now() - t0;
  }
}

/** Custom Series der Volumenbalken: Daten = die Bar-Items des Fensters (dieselben wie die Kerzen). */
export class VolumeSeriesView implements ICustomSeriesPaneView<
  Time,
  VolumeItem,
  CustomSeriesOptions
> {
  private readonly r = new VolumeRenderer();
  /** Mengenstellen des Symbols (vor setData setzen; die Werte werden beim Setzen der Daten gelesen) */
  set qtyDecimals(qd: number) {
    this.r.qtyDecimals = qd;
  }
  get stats(): { bars: number; lastMs: number } {
    return this.r.stats;
  }
  renderer(): VolumeRenderer {
    return this.r;
  }
  update(data: PaneRendererCustomData<Time, VolumeItem>): void {
    this.r.data = data;
  }
  /** Autoskalierung über [0, Volumen] der sichtbaren Bars; der letzte Wert ist der des Fadenkreuzes. */
  priceValueBuilder(it: VolumeItem): CustomSeriesPricePlotValues {
    return [0, volumeValue(it, this.r.qtyDecimals)];
  }
  isWhitespace(
    item: VolumeItem | CustomSeriesWhitespaceData<Time>,
  ): item is CustomSeriesWhitespaceData<Time> {
    return (item as Partial<VolumeItem>).v === undefined;
  }
  defaultOptions(): CustomSeriesOptions {
    return { ...customSeriesDefaultOptions, lastValueVisible: false, priceLineVisible: false };
  }
}
