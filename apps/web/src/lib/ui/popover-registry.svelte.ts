// Offene Aufklappfelder (Popover) und Touch-Sperre – je Panel (Etappe 6; vorher modulweit). Jedes Panel
// hat einen eigenen Bereich (PopoverScope): ein offenes Menü in Panel A sperrt nur dessen Werkzeugleiste
// gegen Umbau (toolbar-fit, ein offenes Menü schließt nie kommentarlos durch ein Neu-Layout) und nur
// dessen Chart-Klicks; Panel B bleibt bedienbar. Popover holen ihren Bereich über den Svelte-Kontext
// (setPopoverScope im Panel); ohne Panel gilt der App-Bereich.
import { getContext, setContext } from 'svelte';

export class PopoverScope {
  /** Zahl offener Felder dieses Bereichs; die Werkzeugleiste klappt nicht um, solange eines offen ist */
  open = $state(0);
  /**
   * Bis zu diesem Zeitpunkt (performance.now) gilt ein Tipp in den Chart als „Menü schließen" und löst
   * dort nichts aus (Touch: die Ereignisse laufen weiter, der Chart fragt chartClickBlocked()).
   */
  private blockUntil = 0;
  private readonly now: () => number;
  readonly name: string;

  constructor(name: string, now: () => number = () => performance.now()) {
    this.name = name;
    this.now = now;
  }

  blockChartClick(ms = 700): void {
    this.blockUntil = this.now() + ms;
  }

  chartClickBlocked(): boolean {
    return this.now() < this.blockUntil;
  }
}

/** Bereich für Felder außerhalb eines Panels */
export const appScope = new PopoverScope('app');

const KEY = Symbol('popover-scope');
/** Attribut am Wurzelelement eines Bereichs (Panel), siehe scopeOf */
export const SCOPE_ATTR = 'data-popover-scope';
// reine Nachschlagetabelle (nicht reaktiv)
// eslint-disable-next-line svelte/prefer-svelte-reactivity
const scopes = new Map<string, PopoverScope>();

/** Bereich unter `name` auffindbar machen (scopeOf); liefert das Abmelden. */
export function registerScope(s: PopoverScope): () => void {
  scopes.set(s.name, s);
  return () => {
    if (scopes.get(s.name) === s) scopes.delete(s.name);
  };
}

/** Im Panel (Komponenten-Initialisierung): eigenen Bereich für alle Popover darin setzen. */
export function setPopoverScope(s: PopoverScope): () => void {
  setContext(KEY, s);
  return registerScope(s);
}

/** Bereich des umgebenden Panels (Popover), sonst der App-Bereich. */
export function popoverScope(): PopoverScope {
  return getContext<PopoverScope | undefined>(KEY) ?? appScope;
}

type Closest = { closest?: (sel: string) => { getAttribute(n: string): string | null } | null };

/** Bereich des Panels, in dem ein Element liegt (Ziel eines Zeigerdrucks), oder null. */
export function scopeOf(t: Closest | null | undefined): PopoverScope | null {
  const host = t?.closest?.(`[${SCOPE_ATTR}]`);
  const name = host?.getAttribute(SCOPE_ATTR);
  return name ? (scopes.get(name) ?? null) : null;
}

/** Zahl registrierter Bereiche (Tests, Lecksuche) */
export function scopeCount(): number {
  return scopes.size;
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
