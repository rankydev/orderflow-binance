// Zahl der offenen Aufklappfelder (Popover). Die Werkzeugleiste klappt nicht um, solange eines offen ist:
// ein offenes Menü schließt nie kommentarlos durch ein Neu-Layout.
export const popovers = $state({ open: 0 });

/**
 * Bis zu diesem Zeitpunkt (performance.now) gilt ein Tipp in den Chart als „Menü schließen" und löst
 * dort nichts aus (Touch: die Ereignisse laufen weiter, der Chart fragt chartClickBlocked()).
 */
let blockUntil = 0;
export function blockChartClick(ms = 700): void {
  blockUntil = performance.now() + ms;
}
export function chartClickBlocked(): boolean {
  return performance.now() < blockUntil;
}

/**
 * Echte Bedienelemente innerhalb der Chart-Fläche („aktuell »", ✕ der Bereichskarte, „Schwelle …
 * laden", Eigenschaften einer Zeichnung): ein Klick darauf schließt ein offenes Menü UND wirkt.
 */
export const CHART_CONTROL =
  'button, a[href], select, input, textarea, label, summary, [role="button"], [data-chart-control]';

/**
 * Trifft ein Druck die Zeichenfläche des Charts (nicht ein Bedienelement darin)? Nur dann verschluckt
 * ein offenes Menü den Klick (er setzt sonst z. B. einen Anker beim Messen oder beginnt eine Zeichnung).
 */
export function isChartSurface(
  t: { closest?: (sel: string) => unknown } | null | undefined,
): boolean {
  if (!t?.closest?.('.chart')) return false;
  return !t.closest(CHART_CONTROL);
}
