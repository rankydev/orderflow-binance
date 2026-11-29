// Split View (Etappe 6): reine Logik ohne DOM – URL-Teil (split, sp), Teilerposition, schmale Fenster,
// Merken des zweiten Panels, Tastatur-Fokusregel je Panel. Getestet in test/split.test.ts.
//
// URL: Panel 0 unverändert ohne Präfix (alte Links bleiben zeichengleich), Panel 1 mit Präfix `b.`, dazu
// `split=1&sp=…` (nach den Panels, vor tz/debug). Ohne Split stehen keine `b.`-Parameter in der URL.

/** Teilerposition: Anteil des linken Panels. */
export const SP_MIN = 0.2;
export const SP_MAX = 0.8;
export const SP_DEFAULT = 0.5;
/** Schritt der Pfeiltasten am Teiler */
export const SP_KEY_STEP = 0.02;
/** Unter dieser Fensterbreite (CSS-px) kein Nebeneinander, sondern Umschalter A/B. */
export const SPLIT_NARROW_PX = 900;

/** Schlüssel (sessionStorage): Zustand des zweiten Panels für erneutes Einschalten in diesem Tab. */
export const SPLIT_B_KEY = 'ofb.split.b';
/** Schlüssel (localStorage, je Gerät): Fadenkreuz koppeln (Standard an), Zeitbereich (Standard aus). */
export const SPLIT_XHAIR_KEY = 'ofb.split.xhair';
export const SPLIT_RANGE_KEY = 'ofb.split.range';

export function clampSp(x: number): number {
  if (!Number.isFinite(x)) return SP_DEFAULT;
  return Math.min(SP_MAX, Math.max(SP_MIN, x));
}

/** sp für URL und Anzeige: drei Nachkommastellen */
export function roundSp(x: number): number {
  return Math.round(clampSp(x) * 1000) / 1000;
}

export interface SplitUrl {
  split: boolean;
  sp: number;
}

export function parseSplitUrl(q: URLSearchParams): SplitUrl {
  const raw = q.get('sp');
  const n = raw === null || raw === '' ? Number.NaN : Number(raw);
  return { split: q.get('split') === '1', sp: Number.isFinite(n) ? roundSp(n) : SP_DEFAULT };
}

/** URL-Teil mit führendem & ('' ohne Split). */
export function splitQuery(s: SplitUrl): string {
  return s.split ? `&split=1&sp=${roundSp(s.sp)}` : '';
}

/** Enthält die Suche Parameter mit diesem Präfix? */
export function hasPrefixed(q: URLSearchParams, prefix: string): boolean {
  for (const k of q.keys()) if (k.startsWith(prefix) && k.length > prefix.length) return true;
  return false;
}

/** Teilerposition aus der Zeigerlage (x relativ zur Fläche der beiden Panels). */
export function spFromPointer(x: number, width: number): number {
  return width > 0 ? clampSp(x / width) : SP_DEFAULT;
}

/** Pfeiltasten am Teiler: neue Lage oder null (andere Taste). Pos1/Ende = Grenzen, Enter = 50 %. */
export function spFromKey(sp: number, key: string): number | null {
  switch (key) {
    case 'ArrowLeft':
      return roundSp(sp - SP_KEY_STEP);
    case 'ArrowRight':
      return roundSp(sp + SP_KEY_STEP);
    case 'Home':
      return SP_MIN;
    case 'End':
      return SP_MAX;
    case 'Enter':
      return SP_DEFAULT;
    default:
      return null;
  }
}

/** Zustand eines Panels im Speicher: nur dessen `b.`-Parameter, plus sp. */
export interface StoredB {
  q: string;
  sp: number;
}

type KV = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export function loadStoredB(store: KV | null): StoredB | null {
  try {
    const v = store?.getItem(SPLIT_B_KEY);
    if (!v) return null;
    const o = JSON.parse(v) as Partial<StoredB>;
    if (typeof o.q !== 'string' || !/^(&b\.[^&=]+(=[^&]*)?)*$/.test(o.q)) return null;
    return { q: o.q, sp: roundSp(Number(o.sp)) };
  } catch {
    return null;
  }
}

export function storeB(store: KV | null, b: StoredB): void {
  try {
    store?.setItem(SPLIT_B_KEY, JSON.stringify({ q: b.q, sp: roundSp(b.sp) }));
  } catch {
    // privater Modus / voller Speicher: dann startet das zweite Panel als Kopie
  }
}

export function loadPref(
  store: Pick<Storage, 'getItem'> | null,
  key: string,
  def: boolean,
): boolean {
  try {
    const v = store?.getItem(key);
    return v === '1' ? true : v === '0' ? false : def;
  } catch {
    return def;
  }
}

export function storePref(store: Pick<Storage, 'setItem'> | null, key: string, on: boolean): void {
  try {
    store?.setItem(key, on ? '1' : '0');
  } catch {
    // nur bis zum Neuladen
  }
}

/** Minimale Elementschnittstelle für die Fokusregel (DOM in den Tests nachgebildet). */
export interface KeyTargetLike {
  closest?: (sel: string) => unknown;
}

/**
 * Tastatur eines Panels (Chart-Kürzel, Zeichenkürzel, Esc, Undo): nur im aktiven Panel und nur mit
 * Fokus im eigenen Chart (nicht in dessen Bedienelementen) oder ganz ohne Fokus (body). Ein Fokus in
 * einem anderen Panel aktiviert jenes (focusin), darum reicht für zwei Panels diese eine Regel.
 */
export function panelKeyFocus(x: {
  active: boolean;
  target: KeyTargetLike | null;
  isBody: boolean;
  inOwnChart: boolean;
}): boolean {
  if (!x.active) return false;
  if (!x.target || x.isBody) return true;
  return x.inOwnChart && !x.target.closest?.('[data-chart-control]');
}

/**
 * Index des Panels, in dem ein Element liegt (Attribut data-panel-slot), sonst null. App-weite
 * Elemente (data-global: Split-Knopf, Zeitzone, „⋯" samt ihrer Menüs) aktivieren kein Panel – sonst
 * beendete „Split aus" immer das Panel, das zufällig die app-weiten Elemente trägt.
 */
export function panelSlotOf(
  t: { closest?: (sel: string) => { getAttribute(n: string): string | null } | null } | null,
): number | null {
  if (t?.closest?.('[data-global]')) return null;
  const v = t?.closest?.('[data-panel-slot]')?.getAttribute('data-panel-slot');
  if (v === null || v === undefined || !/^\d$/.test(v)) return null;
  return Number(v);
}

/** Zeitbereich synchronisieren ist nur bei gleichem Zeitrahmen und beiden im Chart-Modus möglich. */
export function rangeSyncReason(
  a: { view: string; tf: string },
  b: { view: string; tf: string },
): string {
  if (a.view !== 'chart' || b.view !== 'chart') return 'nur mit beiden Seiten im Chart-Modus';
  if (a.tf !== b.tf) return `nur bei gleichem Zeitrahmen (${a.tf} ≠ ${b.tf})`;
  return '';
}
