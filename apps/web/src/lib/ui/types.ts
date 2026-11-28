// Gemeinsame Typen der Bedienelemente (lib/ui).

/** Ein Segment einer Segmentsteuerung (Auswahl, genau eins aktiv). */
export interface SegOption<V extends string> {
  value: V;
  label: string;
  title: string;
  testid?: string;
  disabled?: boolean;
}
