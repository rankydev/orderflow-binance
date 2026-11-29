// Schnittstelle zwischen Zeichnungen und einer Ansicht (Etappe 3: Chart; Etappe 5: TPO, tpo-host.ts).
// Alles in CSS-px der Zeichenfläche (Pane), Zeit in ms UTC, Preis in Ganzzahl-Einheiten.
import type { SnapBar } from './geometry.ts';
import type { MeasureSpan } from './model.ts';

export interface DrawHost {
  /** x der Zeit (Bar-Beginn = Bar-Mitte, Anteil innerhalb des Bars); null = Achse leer */
  xOfTime(tMs: number): number | null;
  /** y des Preises (Einheiten) */
  yOfPrice(u: number): number | null;
  /** Zeit (ms) an x; null = Achse leer */
  timeOfX(x: number): number | null;
  /** Preis (Einheiten, ungerundet) an y */
  priceOfY(y: number): number | null;
  /** Größe der Zeichenfläche */
  size(): { w: number; h: number };
  /** Magnet: Bar, der tMs enthält (Preise in Einheiten) oder null; y für Footprint-Zeilen */
  snapBar?(tMs: number, y: number): SnapBar | null;
  /** Etikett eines Preises bzw. einer Zeit (Achsen) */
  fmtPrice?(u: number): string;
  fmtTime?(tMs: number): string;
  /**
   * Zeitlage nur angenähert (TPO: Tag → Spalte, Anteil des Tages → Lage in der Spalte). Dann gilt:
   * Preis exakt, Zeit gestrichelt gezeichnet, nie in der Zeit verschieben (keine falsche Präzision).
   */
  approx?: boolean;
  /** TPO: x-Bereich der Spalten, die die Zeitspanne [t0, t1) überstreicht (Rechteck als Preisband) */
  bandOf?(t0: number, t1: number): [number, number] | null;
  /** TPO: Zeitanker eines dort gezeichneten Rechtecks (Tagesgrenzen der überstrichenen Spalten) */
  bandAnchors?(tA: number, tB: number): [number, number];
  /** Chart: feste Spanne einer Messung von A nach B (ganze Bars des aktuellen Zeitrahmens) */
  spanOf?(tA: number, tB: number): MeasureSpan | null;
  /** Chart: x der Bar-Kante zur Zeit t (Bar-Beginn = linke Kante; Spanne als ganze Bars zeichnen) */
  edgeX?(tMs: number): number | null;
  /** Oberkante der Zeichenfläche (TPO: unter dem Spaltenkopf; Chart 0) */
  top?: number;
}

/** Liefert je Frame bzw. je Zeigerereignis einen gültigen Host (Achsen dieses Moments). */
export interface DrawHostSource {
  frame(): DrawHost | null;
}
