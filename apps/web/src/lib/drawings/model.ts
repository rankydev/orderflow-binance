// Zeichnungen (Etappe 3): Datenmodell, Prüfung (Speicher/Import), Datei-Format. Reine Logik ohne DOM,
// getestet in test/drawings-store.test.ts.
//
// Verankerung nie in Pixeln oder Bar-Indizes, sondern in
//  - Zeit: ms UTC (beliebige Zeit, auch innerhalb eines Bars; der Magnet rastet auf Bar-Beginne),
//  - Preis: ganzzahlige Preiseinheiten des Symbols (price_unit = 10^−priceDecimals, wie Bars, Kacheln,
//    Profile und Big Trades der App). Damit sind Etiketten exakt (exactDecimal), der Magnet trifft
//    O/H/L/C exakt, und Verschieben/Undo erzeugt keine Gleitkomma-Drift. Die Auflösung (1 Einheit, z. B.
//    0,01 USDT bei BTCUSDT) liegt weit unter einem Pixel.

//
// Fassungen der Datensätze (Feld v): 0 = vor dem Feld v, 1 = Etappe 3 (Linien, Rechteck), 2 = Etappe 4
// (zusätzlich die angeheftete Messung `measure` mit den Feldern `mode` und `span`). Jeder Datensatz trägt die
// kleinste Fassung, die ihn beschreibt (versionFor): Linien/Rechtecke bleiben v1 – eine ältere App
// liest sie weiter (aus dem Speicher und aus Export-Dateien) und überspringt nur die Messungen.

/** Art einer Zeichnung. */
export type DrawKind = 'hline' | 'vline' | 'trend' | 'ray' | 'rect' | 'measure';
export const DRAW_KINDS: readonly DrawKind[] = [
  'hline',
  'vline',
  'trend',
  'ray',
  'rect',
  'measure',
];
/** Arten der Fassung 1 (Etappe 3) */
export const V1_KINDS: readonly DrawKind[] = ['hline', 'vline', 'trend', 'ray', 'rect'];

/** Feste Zeitspanne einer Messung (ms, [from, to)) und Zeitrahmen ihrer Entstehung (s). */
export interface MeasureSpan {
  from: number;
  to: number;
  tf: number;
}

/** Zeitrahmen (s), in denen eine Spanne entstehen kann (wie die Bars der App). */
export const SPAN_TFS: readonly number[] = [60, 180, 300, 900, 1800, 3600, 7200, 14_400, 86_400];

/** Messung: Preis und Zeit, nur Zeit (fast waagrecht gezogen) oder nur Preis (fast senkrecht). */
export type MeasureMode = 'both' | 'time' | 'price';
export const MEASURE_MODES: readonly MeasureMode[] = ['both', 'time', 'price'];

/** Ankerpunkt: Zeit (ms UTC) und/oder Preis (Ganzzahl-Einheiten). */
export interface DrawPoint {
  t?: number;
  p?: number;
}

export interface DrawStyle {
  /** Farbe #rrggbb */
  color: string;
  /** Strichstärke 1…4 (CSS-px) */
  width: number;
  dash: boolean;
  /** Rechteck: Fläche halbtransparent füllen */
  fill?: boolean;
  /** kurzer Text an der Zeichnung */
  label?: string;
}

export interface Drawing {
  id: string;
  /** Fassung des Datensatzes (versionFor): 1 bzw. 2 für `measure` */
  v: 1 | 2;
  sym: string;
  kind: DrawKind;
  /**
   * hline: [{t, p}] (p = Preis, t = Lage des Griffs); vline: [{t, p}] (t = Zeit, p = Lage des Griffs);
   * trend/ray: [Anfang, Punkt auf der Linie]; rect: zwei gegenüberliegende Ecken; measure: [A, B].
   */
  pts: DrawPoint[];
  /** nur measure: was gemessen wird (Werte selbst werden nie gespeichert, je Ansicht neu berechnet) */
  mode?: MeasureMode;
  /**
   * nur measure (Zeit/beides): feste Zeitspanne der Messung – ganze Bars des Zeitrahmens, in dem sie
   * entstand bzw. zuletzt verschoben wurde: [Beginn Bar A, Ende Bar B) in ms, tf in s. Sie bleibt in
   * jedem Zeitrahmen gleich (die Punkte A/B halten nur den Preis und die Lage der Griffe).
   */
  span?: MeasureSpan;
  style: DrawStyle;
  locked?: boolean;
  /** ms (Date.now) */
  created: number;
  updated: number;
  /** Löschmarke (für einen späteren Server-Abgleich; nicht gezeichnet) */
  deleted?: boolean;
}

/** höchste Fassung, die diese App liest und schreibt */
export const DRAWING_VERSION = 2;

/** Kleinste Fassung, die eine Zeichnung dieser Art beschreibt. */
export function versionFor(kind: DrawKind): 1 | 2 {
  return kind === 'measure' ? 2 : 1;
}

/** Kleine Palette (gut lesbar auf dunklem Grund; eigene Auswahl). */
export const PALETTE: readonly string[] = [
  '#4f9dff',
  '#f2c94c',
  '#26a69a',
  '#ef5350',
  '#c58af9',
  '#ff9f43',
  '#e6edf3',
];
export const WIDTHS: readonly number[] = [1, 2, 3];

export function defaultStyle(kind: DrawKind): DrawStyle {
  if (kind === 'measure') return { color: PALETTE[0]!, width: 1, dash: false };
  return kind === 'rect'
    ? { color: PALETTE[0]!, width: 1, dash: false, fill: true }
    : {
        color: kind === 'hline' ? PALETTE[1]! : PALETTE[0]!,
        width: kind === 'vline' ? 1 : 2,
        dash: false,
      };
}

/** Anzahl der Punkte, die beim Zeichnen gesetzt werden. */
export function pointCount(kind: DrawKind): 1 | 2 {
  return kind === 'hline' || kind === 'vline' ? 1 : 2;
}

/** Neue, zufällige id (UUID v4; ohne crypto.randomUUID aus getRandomValues). */
export function newId(): string {
  const c = globalThis.crypto;
  if (typeof c?.randomUUID === 'function') return c.randomUUID();
  const b = new Uint8Array(16);
  if (c?.getRandomValues) c.getRandomValues(b);
  else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function makeDrawing(
  sym: string,
  kind: DrawKind,
  pts: DrawPoint[],
  style: DrawStyle,
  now: number,
  id = newId(),
  mode?: MeasureMode,
  span?: MeasureSpan,
): Drawing {
  const d: Drawing = {
    id,
    v: versionFor(kind),
    sym,
    kind,
    pts: pts.map((p) => ({ ...p })),
    style: { ...style },
    created: now,
    updated: now,
  };
  if (kind === 'measure') {
    d.mode = mode ?? 'both';
    if (span) d.span = { ...span };
  }
  return d;
}

/** Kopie mit neuem Stand (updated = now); Felder aus patch überschreiben. */
export function revise(d: Drawing, patch: Partial<Drawing>, now: number): Drawing {
  const n: Drawing = {
    ...d,
    ...patch,
    pts: (patch.pts ?? d.pts).map((p) => ({ ...p })),
    style: { ...(patch.style ?? d.style) },
    updated: Math.max(now, d.updated + 1),
  };
  if (!n.locked) delete n.locked;
  if (!n.deleted) delete n.deleted;
  return n;
}

/** Gewinnt b gegen a (gleiche id)? Neueres updated; bei Gleichstand gewinnt die Löschmarke. */
export function newer(a: Drawing | undefined, b: Drawing): boolean {
  if (!a) return true;
  if (b.updated !== a.updated) return b.updated > a.updated;
  if (!!b.deleted !== !!a.deleted) return !!b.deleted;
  // gleicher Stand (gleiche ms, z. B. zwei Tabs): deterministisch über den Inhalt, in jedem Tab gleich
  return canonical(b) > canonical(a);
}

/** Inhalt in fester Feldreihenfolge (Gleichstand-Entscheidung, unabhängig von der Objekt-Reihenfolge). */
export function canonical(d: Drawing): string {
  const s = d.style;
  return JSON.stringify([
    d.kind,
    d.pts.map((p) => [p.t ?? null, p.p ?? null]),
    s.color,
    s.width,
    s.dash,
    s.fill ?? null,
    s.label ?? null,
    !!d.locked,
    d.created,
    d.mode ?? null,
    d.span ? [d.span.from, d.span.to, d.span.tf] : null,
  ]);
}

// ------------------------------------------------------------------ Prüfung

const ID_RE = /^[A-Za-z0-9-]{8,64}$/;
const SYM_RE = /^[A-Z0-9]{2,30}$/;
const COLOR_RE = /^#[0-9a-f]{6}$/;
/** Plausible Zeiten: 2015 … 2100 (Binance-Futures-Daten beginnen 2019) */
const T_MIN = 1_420_070_400_000;
const T_MAX = 4_102_444_800_000;
const LABEL_MAX = 80;

const isObj = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);
const isTime = (x: unknown): x is number =>
  typeof x === 'number' && Number.isFinite(x) && x >= T_MIN && x <= T_MAX;
/** Größter Preis in Einheiten (harte Grenze; z. B. 10^11 USDT bei 2 Nachkommastellen) */
export const P_MAX = 1e13;
const isPrice = (x: unknown): x is number =>
  typeof x === 'number' && Number.isSafeInteger(x) && x > 0 && x <= P_MAX;

/** Spanne prüfen: bekannter Zeitrahmen, auf ihn ausgerichtet, from < to, plausible Zeiten. */
export function checkSpan(raw: unknown): MeasureSpan | null {
  if (!isObj(raw)) return null;
  const { from, to, tf } = raw;
  if (typeof tf !== 'number' || !SPAN_TFS.includes(tf)) return null;
  if (!isTime(from) || !isTime(to) || !(from < to)) return null;
  const w = tf * 1000;
  if (!Number.isInteger(from) || from % w !== 0 || to % w !== 0) return null;
  return { from, to, tf };
}

/** Ein Punkt der Art kind: welche Felder Pflicht sind. */
function checkPoint(kind: DrawKind, raw: unknown): DrawPoint | null {
  if (!isObj(raw)) return null;
  const out: DrawPoint = {};
  if (raw.t !== undefined) {
    if (!isTime(raw.t)) return null;
    out.t = Math.round(raw.t);
  }
  if (raw.p !== undefined) {
    if (!isPrice(raw.p)) return null;
    out.p = raw.p;
  }
  if (kind === 'hline' && out.p === undefined) return null;
  if (kind === 'vline' && out.t === undefined) return null;
  if (
    (kind === 'trend' || kind === 'ray' || kind === 'rect' || kind === 'measure') &&
    (out.t === undefined || out.p === undefined)
  )
    return null;
  return out;
}

/**
 * Datensatz aus Speicher oder Datei prüfen und auf die Fassung seiner Art heben (v0/v1 → v1, Messung
 * v2); null = unbrauchbar. Nur bekannte Felder werden übernommen (nichts Fremdes, nichts wird
 * ausgeführt). Eine Art, die es in der angegebenen Fassung noch nicht gab (measure in v0/v1), ist
 * unbrauchbar; spätere Fassungen kennt diese App nicht.
 */
export function checkDrawing(raw: unknown): Drawing | null {
  if (!isObj(raw)) return null;
  const v = raw.v === undefined ? 0 : raw.v;
  if (v !== 0 && v !== 1 && v !== 2) return null;
  const { id, sym, kind } = raw;
  if (typeof id !== 'string' || !ID_RE.test(id)) return null;
  if (typeof sym !== 'string' || !SYM_RE.test(sym)) return null;
  if (typeof kind !== 'string' || !(DRAW_KINDS as readonly string[]).includes(kind)) return null;
  const k = kind as DrawKind;
  // v0 (vor dem Feld v) ist Form-gleich mit v1
  if (versionFor(k) > Math.max(1, v as number)) return null;
  if (!Array.isArray(raw.pts) || raw.pts.length !== pointCount(k)) return null;
  const pts: DrawPoint[] = [];
  for (const r of raw.pts) {
    const p = checkPoint(k, r);
    if (!p) return null;
    pts.push(p);
  }
  const st = raw.style;
  if (!isObj(st)) return null;
  const color = typeof st.color === 'string' ? st.color.toLowerCase() : '';
  if (!COLOR_RE.test(color)) return null;
  if (typeof st.width !== 'number' || !Number.isInteger(st.width) || st.width < 1 || st.width > 4)
    return null;
  if (typeof st.dash !== 'boolean') return null;
  const style: DrawStyle = { color, width: st.width, dash: st.dash };
  if (st.fill !== undefined) {
    if (typeof st.fill !== 'boolean') return null;
    if (k === 'rect') style.fill = st.fill;
  }
  if (st.label !== undefined) {
    if (typeof st.label !== 'string') return null;
    // Steuerzeichen entfernen, Länge begrenzen (reiner Text, wird nur auf das Canvas geschrieben)
    // eslint-disable-next-line no-control-regex
    const l = st.label.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, LABEL_MAX);
    if (l.trim()) style.label = l;
  }
  const created = raw.created;
  const updated = raw.updated;
  if (!isTime(created) || !isTime(updated)) return null;
  const d: Drawing = { id, v: versionFor(k), sym, kind: k, pts, style, created, updated };
  if (k === 'measure') {
    const m = raw.mode === undefined ? 'both' : raw.mode;
    if (typeof m !== 'string' || !(MEASURE_MODES as readonly string[]).includes(m)) return null;
    d.mode = m as MeasureMode;
    if (raw.span !== undefined) {
      const sp = checkSpan(raw.span);
      if (!sp) return null;
      // die Spanne gehört zu den Punkten: sie muss [min tA − tf, max tB + tf] schneiden
      const ta = Math.min(pts[0]!.t!, pts[1]!.t!);
      const tb = Math.max(pts[0]!.t!, pts[1]!.t!);
      const w = sp.tf * 1000;
      if (!(sp.from <= tb + w && sp.to >= ta - w)) return null;
      d.span = sp;
    } else if (d.mode !== 'price') return null; // Zeitmessung ohne feste Spanne: unbrauchbar
  }
  if (raw.locked !== undefined) {
    if (typeof raw.locked !== 'boolean') return null;
    if (raw.locked) d.locked = true;
  }
  if (raw.deleted !== undefined) {
    if (typeof raw.deleted !== 'boolean') return null;
    if (raw.deleted) d.deleted = true;
  }
  return d;
}

// ------------------------------------------------------------------ Datei (Export/Import)

export const FILE_FORMAT = 'ofb-drawings';
/**
 * Dateifassung: 1 (Etappe 3) bzw. 2 (mit Messungen). Ein Export ohne Messungen bleibt Fassung 1 und
 * lässt sich so auch in eine ältere App importieren; gelesen werden beide.
 */
export const FILE_VERSION = 2;
export const FILE_VERSIONS: readonly number[] = [1, 2];
/** Größte Importdatei (Zeichen) und höchste Zahl an Einträgen */
export const IMPORT_MAX_CHARS = 8_000_000;
export const IMPORT_MAX_ITEMS = 50_000;

export interface DrawingFile {
  format: typeof FILE_FORMAT;
  v: 1 | 2;
  exported: string;
  items: Drawing[];
}

export function buildExport(items: readonly Drawing[], now = Date.now()): string {
  const out = items.filter((d) => !d.deleted).map((d) => ({ ...d, v: versionFor(d.kind) }));
  const f: DrawingFile = {
    format: FILE_FORMAT,
    // kleinste Fassung, die den Inhalt beschreibt (ältere Apps lesen Dateien ohne Messungen weiter)
    v: out.some((d) => d.v === 2) ? 2 : 1,
    exported: new Date(now).toISOString(),
    items: out,
  };
  return JSON.stringify(f, null, 1);
}

/** Gründe übersprungener Einträge eines Imports */
export interface ImportSkips {
  /** unbrauchbar (Form, Grenzen von Zeit/Preis, Löschmarke) */
  invalid: number;
  /** doppelte id in der Datei */
  duplicate: number;
  /** Symbol, das der Server nicht anbietet */
  unknownSymbol: number;
}

export type ImportResult =
  | { ok: true; items: Drawing[]; skipped: number; skips: ImportSkips }
  | { ok: false; error: string };

/**
 * Importdatei lesen: reiner Text, nur JSON.parse (kein eval, keine Funktionen, keine Prototypen –
 * Datensätze werden feldweise neu aufgebaut). Fremde Formate, falsche Fassung, kaputtes JSON oder zu
 * große Dateien → Fehler; einzelne unbrauchbare Einträge (auch Löschmarken und, wenn `known` gegeben,
 * unbekannte Symbole) werden übersprungen und nach Grund gezählt.
 */
export function parseImport(text: string, known?: ReadonlySet<string>): ImportResult {
  if (typeof text !== 'string' || text.length === 0) return { ok: false, error: 'leere Datei' };
  if (text.length > IMPORT_MAX_CHARS) return { ok: false, error: 'Datei zu groß' };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, error: 'kein gültiges JSON' };
  }
  if (!isObj(raw) || raw.format !== FILE_FORMAT)
    return { ok: false, error: 'keine Zeichnungsdatei dieser App (format ≠ ofb-drawings)' };
  if (typeof raw.v !== 'number' || !FILE_VERSIONS.includes(raw.v))
    return { ok: false, error: `unbekannte Dateifassung ${String(raw.v)}` };
  const fileV = raw.v;
  if (!Array.isArray(raw.items)) return { ok: false, error: 'items fehlt' };
  if (raw.items.length > IMPORT_MAX_ITEMS)
    return { ok: false, error: `zu viele Einträge (höchstens ${IMPORT_MAX_ITEMS})` };
  const items: Drawing[] = [];
  const seen = new Set<string>();
  const skips: ImportSkips = { invalid: 0, duplicate: 0, unknownSymbol: 0 };
  for (const r of raw.items) {
    const d = checkDrawing(r);
    // Löschmarken stehen nie in einem Export dieser App: aus einer Datei nicht übernehmen (sie könnten
    // sonst Zeichnungen löschen); eine Datei der Fassung 1 enthält keine Messungen
    if (!d || d.deleted || d.v > fileV) skips.invalid++;
    else if (seen.has(d.id)) skips.duplicate++;
    else if (known && known.size > 0 && !known.has(d.sym)) skips.unknownSymbol++;
    else {
      seen.add(d.id);
      items.push(d);
    }
  }
  return {
    ok: true,
    items,
    skipped: skips.invalid + skips.duplicate + skips.unknownSymbol,
    skips,
  };
}

/** Dateiname des Exports, z. B. ofb-drawings-2026-11-29.json */
export function exportFileName(now = Date.now()): string {
  return `ofb-drawings-${new Date(now).toISOString().slice(0, 10)}.json`;
}
