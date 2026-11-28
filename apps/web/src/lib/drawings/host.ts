// Schnittstelle zwischen Zeichnungen und einer Ansicht (Etappe 3: Chart; später TPO, Etappe 5).
// Alles in CSS-px der Zeichenfläche (Pane), Zeit in ms UTC, Preis in Ganzzahl-Einheiten.
import type { SnapBar } from './geometry.ts';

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
}

/** Liefert je Frame bzw. je Zeigerereignis einen gültigen Host (Achsen dieses Moments). */
export interface DrawHostSource {
  frame(): DrawHost | null;
}
