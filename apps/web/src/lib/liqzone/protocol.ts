// Nachrichten zwischen LiqZoneHub (Hauptthread) und dem Rechen-Worker der geschätzten Liquidationszonen
// (Etappe B2c). Alle Felder strukturiert klonbar; große Spalten werden übertragen (transfer), nicht kopiert.

/** Fehlertext, wenn ein Ergebnis das Zellbudget sprengt (Ebene fragt mit gröberen Zeilen neu). */
export const LZ_BUDGET_ERROR = 'Zellbudget überschritten';

/** Was der Worker über ein Symbol wissen muss (aus /symbols). */
export interface LzSymMeta {
  sym: string;
  tickRefUnits: number;
  /** Zeilenhöhe des Modellrasters G (price_unit), laut /symbols liqZones.gridUnits */
  gridUnits: number;
  /** Datenbeginn: max(liqZones.oiSince, dataFrom) (ms) */
  dataStart: number;
  blockDays: number;
}

export interface LzViewRequest {
  type: 'view';
  /** Ebene (eine je Panel) */
  id: number;
  /** Folgenummer je Ebene: nur die jüngste Anfrage zählt */
  seq: number;
  /** absolute API-Basis (ohne / am Ende) */
  base: string;
  meta: LzSymMeta;
  /** Rückblick W und Halbwertszeit (Tage) */
  lb: number;
  hl: number;
  /** Spalten t = from + c·step, c ≥ 0, t ≤ to (ms; from, to Vielfache von step) */
  from: number;
  to: number;
  step: number;
  /** Zeilen der Darstellung: Höhe D (Vielfaches von G), Fenster [rowLo, rowHi] in D-Zeilen */
  D: number;
  rowLo: number;
  rowHi: number;
  /** Abräum-Ereignisse mitschicken (nur Diagnose/Prüfung gegen den Kern; kostet Rechnen und Übertragung) */
  events?: boolean;
}

export interface LzOriginRequest {
  type: 'origin';
  id: number;
  seq: number;
  base: string;
  meta: LzSymMeta;
  lb: number;
  hl: number;
  /** Zeitpunkt (ms, Spaltenzeit ≤ processedTo) */
  t: number;
  side: 0 | 1;
  /** Zeilen des Modellrasters (G) */
  rowMin: number;
  rowMax: number;
}

export interface LzReleaseRequest {
  type: 'release';
  id: number;
}

/**
 * Antwort des Hauptthreads auf eine Abfrage des Workers (Review B2c M2: alle Abfragen laufen über den
 * Begrenzer des Hauptthreads). status 0 = Netzfehler/Abbruch (error), body nur bei status ≥ 200.
 */
export interface LzFetched {
  type: 'fetched';
  rid: number;
  status: number;
  body: ArrayBuffer | null;
  /** übertragene Bytes laut Resource Timing (0 = Cache/unbekannt) */
  transfer: number;
  error: string;
}

export type LzToWorker = LzViewRequest | LzOriginRequest | LzReleaseRequest | LzFetched;

export interface LzSpan {
  from: number;
  to: number;
  reason: string;
}

export interface LzViewStats {
  /** Rechenzeit dieses Laufs im Worker (ms, ohne Warten auf Netz) */
  computeMs: number;
  /** Wartezeit auf Blöcke (ms) */
  fetchMs: number;
  /** Rechenbeginn: Prüfpunkt (Blockgrenze) oder frischer Beginn */
  startAt: number;
  fresh: boolean;
  /** am Live-Rand mit dem gehaltenen Kern weitergerechnet (nur das Endstück) */
  continued: boolean;
  /** Rechenkette: ein fortgesetztes Ergebnis gehört nur zu Ergebnissen derselben Kette */
  chain: number;
  /** gerechnete Tage */
  days: number;
  /** Ende der Minuten im Kern (ms) */
  consumedTo: number;
  /** Blöcke im Lauf, davon neu geladen */
  blocks: number;
  loaded: number;
  /** Sitzung: geladene Bytes (entpackt) und übertragen (laut Resource Timing, sonst 0) */
  bytes: number;
  transfer: number;
  requests: number;
  /** Zustand des Kerns, Prüfpunkte (Anzahl, Bytes), Blöcke im Speicher (Bytes) */
  stateBytes: number;
  cps: number;
  cpBytes: number;
  blockBytes: number;
  /** Spalten-Bytes dieses Ergebnisses */
  colBytes: number;
}

export interface LzViewResult {
  type: 'view';
  id: number;
  seq: number;
  /** Symbol|W|H: Daten dieser Ergebnisse passen zu genau diesen Parametern */
  key: string;
  req: Omit<LzViewRequest, 'type' | 'id' | 'seq' | 'base'>;
  /** Spalte c ist der Zustand zum Zeitpunkt t0 + c·step (c < nCols, alle ≤ processedTo) */
  t0: number;
  nCols: number;
  /** Long-Zellen der Spalte c in [off[2c], off[2c+1]), Short in [off[2c+1], off[2c+2]) */
  off: Int32Array;
  /** D-Zeile je Zelle (aufsteigend je Seite) */
  rows: Int32Array;
  /** Menge (Lots) je Zelle und Hebelstufe (Index i·8 + l) */
  q: Float32Array;
  /** bis hierhin gerechnet (ms; NaN: noch nichts) */
  processedTo: number;
  /** OI und offene Menge je Seite und Stufe bei processedTo (Long 0…7, Short 8…15) */
  oi: number | null;
  open: Float64Array;
  /** Zustand bei processedTo im Fenster, Raster G: Zeile, Seite, Menge je Stufe */
  tailRows: Int32Array;
  tailSide: Uint8Array;
  tailQ: Float32Array;
  /** Minuten mit Kerze ab processedTo aus den Blöcken (ms, Low/High in price_unit) */
  tailT: Float64Array;
  tailLo: Int32Array;
  tailHi: Int32Array;
  /** Abräum-Ereignisse im Spaltenbereich (Minute, Seite, Zeile G, Menge je Stufe); leer ohne `events` */
  evT: Float64Array;
  evSide: Uint8Array;
  evRow: Int32Array;
  evQ: Float32Array;
  /** Abdeckung ohne „ok"/„pending" im Bereich, zusammengefasst */
  coverage: LzSpan[];
  /** Beginn von pending im jüngsten Block (ms) oder null */
  pendingFrom: number | null;
  stats: LzViewStats;
  error: string;
}

export interface LzOriginResult {
  type: 'origin';
  id: number;
  seq: number;
  /** Entstehungstage (Tage seit der Epoche) und Menge je Stufe (Index i·8 + l) */
  days: Int32Array;
  q: Float64Array;
  error: string;
}

/**
 * Endstück-Nachtrag: Minuten [from, to) mit Kerze aus einem neu geladenen Block, ohne Neurechnung (nur
 * hinten angehängt). Ersetzt die Minuten der Ebene in [from, to).
 */
export interface LzTailUpdate {
  type: 'tail';
  id: number;
  seq: number;
  from: number;
  to: number;
  t: Float64Array;
  lo: Int32Array;
  hi: Int32Array;
}

/** Abfrage des Workers, ausgeführt im Hauptthread über den Begrenzer */
export interface LzFetchRequest {
  type: 'fetch';
  rid: number;
  url: string;
  cache: RequestCache;
  urgent: boolean;
}

/** Abfrage abbrechen (Sicht überholt, Zeitgrenze) */
export interface LzFetchAbort {
  type: 'fetch-abort';
  rid: number;
}

/** Eine sichtbare Sicht hängt sich an diese Hintergrund-Abfrage: Rang im Begrenzer anheben (N5) */
export interface LzFetchUrgent {
  type: 'fetch-urgent';
  rid: number;
}

export type LzFromWorker =
  LzViewResult | LzTailUpdate | LzOriginResult | LzFetchRequest | LzFetchAbort | LzFetchUrgent;
