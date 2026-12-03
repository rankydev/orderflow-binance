// Vertrag der lesenden Labor-Endpunkte (KONZEPT-DAILY-BIAS §4.2, §7.4; LAB-3; docs/LAB-API.md):
// GET /api/v1/lab/results, /results/:hash, /results/:hash/:trial. Nur Typen und Konstanten – keine Rechenlogik.
// Eigener Unterpfad `@orderflow/core/lab-api`, damit die Berichtsseite (Browser) die Formen kennt, ohne den
// Rechenkern (`@orderflow/core/lab`, Node) zu laden.
//
// Die Formen von summary.json, events.jsonl und days.jsonl spiegeln, was `lab run` schreibt (apps/research/src/lab.ts,
// packages/core/src/lab/run.ts) – die API reicht diese Werte unverändert durch.

/** Version der Antwortform; ändert sich die Form unverträglich, wird sie erhöht. */
export const LAB_API_SCHEMA = 1;

/** Setup-Hash (SHA-256, hex). */
export const LAB_HASH_RE = /^[0-9a-f]{64}$/;
/** Ergebnisordner eines Versuchs: `<kern-revision>_<daten-fingerabdruck>[_geoeffnet]`. */
export const LAB_TRIAL_DIR_RE = /^(lab-[0-9a-z][0-9a-z.]{0,30})_([0-9a-f]{16})(_geoeffnet)?$/;

export interface LabInterval {
  lo: number;
  hi: number;
}

export interface LabSetupJson {
  id: string;
  version: number;
  symbols: string[];
  context: { kind: string; is: string; reading?: string }[];
  zone: { kinds: string[]; minConfluence: number };
  approach: string;
  trigger: { kind: string; windowMin?: number; quantile?: number };
  invalidation: { kind: string; bufferAtr?: number };
  extraExit: { kind: string; candleMin: number; n: number } | null;
  target: { kind: string; r?: number };
  watch: boolean;
  chart: boolean;
}

// Felder mit „?" fehlen in Ergebnissen älterer Kern-Revisionen (lab-2a.x: ohne Kontextfilter, Kerzen-Auslöser,
// Rückfallregeln und Zusatz-Ausstieg; lab-2a.1 zusätzlich ohne L*-Art und Konfluenz). Die Seite muss sie fehlen lassen
// können (Test mit den Formen aller vorhandenen Revisionen: apps/web/test/lab-legacy.test.ts).
export interface LabFunnelJson {
  matching: number;
  undefinedInBand: number;
  filtered?: number;
  early: number;
  untouched: number;
  touched: number;
  noEntry: number;
  noEntryBroken: number;
  noEntryNoTrigger?: number;
  noEntryNoThreshold?: number;
  entered: number;
  gap: number;
}

export interface LabPeriodJson {
  period: 'development' | 'locked';
  from: string;
  to: string;
  days: number;
  sessions: Record<
    string,
    { evaluated: number; noData: number; gapDays: string[]; noPlan: Record<string, number> }
  >;
  funnel: LabFunnelJson;
  placeboFunnel: LabFunnelJson;
  events: number;
  eventDays: number;
  meanGross: number | null;
  meanNet: number | null;
  meanNetStress: [number | null, number | null];
  medianNet: number | null;
  sumNet: number;
  exits: Record<'target' | 'invalidated' | 'time', number> & { acceptance?: number };
  hitRate: number | null;
  meanCostR: number | null;
  breakEvenHitRate: number | null;
  ambiguous: Record<'entry_inval' | 'inval_target' | 'target_in_entry_minute', number>;
  placebo: {
    events: number;
    meanNet: number | null;
    daysWithD: number;
    daysSkipped: number;
    symDaysSkipped?: number;
    noPool: number;
    meanD: number | null;
    overlapZones: number;
  };
  boot: {
    blockLen: number;
    draws: number;
    gross: LabInterval | null;
    net: LabInterval | null;
    netStress: [LabInterval | null, LabInterval | null];
    d: LabInterval | null;
    seD: number | null;
    emptyDraws: number;
    emptyDrawsD: number;
  };
  split: Record<string, { n: number; meanGross: number | null; meanNet: number | null }>;
  measure: {
    eventsByKind: Record<string, number>;
    lStarKind?: Record<string, number>;
    confluence?: Record<string, number>;
    atrPct: Record<
      string,
      { n: number; p10: number | null; median: number | null; p90: number | null }
    >;
    costR: Record<string, { mean: number | null; median: number | null }>;
    rPct: Record<string, { median: number | null }>;
    tailMarkedEvents: number;
    zonesPerSession: number | null;
    triggerRate?: number | null;
    fallbacks?: { inval: Record<'no_level' | 'too_far' | 'min_distance', number>; target: number };
    context?: Record<
      string,
      { kind: string; sides: Record<string, number>; meanRun: number | null }[]
    >;
  };
}

export interface LabVerdictJson {
  z: number;
  threshold: number | null;
  label: string;
  locked: { label: string; events: number } | null;
}

/** summary.json eines Versuchs (wie geschrieben). */
export interface LabSummaryJson {
  format: 'ofb-lab-summary';
  version: number;
  coreRevision: string;
  setup: LabSetupJson;
  setupHash: string;
  familyHash: string;
  seed: number;
  costs: { makerBp: number; takerBp: number; slipMarketBp: number; slipInvalBp: number };
  data: { fingerprint: string; note: string };
  trial: {
    k: number | null;
    n: number;
    unlocksUsed: number;
    unlockNo: number | null;
    predecessor?: { k: number; coreRevision: string; dataFingerprint: string } | null;
    offRepo?: boolean;
  };
  verdict?: LabVerdictJson & { atN?: number };
  development: LabPeriodJson;
  locked: LabPeriodJson | null;
}

/** Eine Zeile von events.jsonl (nur Ereignisse mit Einstieg). Preise in price_unit (10^-priceDecimals). */
export interface LabEventJson {
  id: string;
  day: string;
  sym: string;
  period: 'development' | 'locked';
  state: string;
  side: 'long' | 'short';
  level: number;
  levelKind?: string;
  inval: number;
  touchMin: number | null;
  invalFallback?: string;
  entryMin?: number;
  entry?: number;
  entryExec?: 'limit' | 'market';
  r?: number;
  target?: number | null;
  targetFallback?: boolean;
  exit?: 'target' | 'invalidated' | 'acceptance' | 'time';
  exitMin?: number;
  exitPx?: number;
  ambiguous?: string | null;
  rGross?: number;
  cost?: { feeR: number; slipR: number; fundR: number };
  rNet?: number;
  mfeR?: number;
  maeR?: number;
  fundingN?: number;
  finalAt?: number;
  zoneLo: number;
  zoneHi: number;
  levels: { kind: string; price: number; tail: boolean }[];
  confluence: number;
  pRef: number;
  atr: number;
  context?: { side: string; value: number | null }[];
}

/** Eine Zeile von days.jsonl (Tagesreihe des Bootstraps). */
export interface LabDayJson {
  day: number;
  date: string;
  period: string;
  n: number;
  sumGross: number;
  sumNet: number;
  sumNetStress: [number, number];
  d: number | null;
  placeboN: number;
  placeboMeanNet: number | null;
}

// ---------------------------------------------------------------------------------------------------------
// Antworten der API

/**
 * Befund der Integritätsprüfung. `error`: Kette, Kopf oder Ergebnisordner passen nicht zusammen – die Zahlen
 * sind nicht verlässlich. `warn`: auffällig, aber erklärbar (z. B. Kopf nicht nachgezogen). `info`: Hinweis.
 */
export interface LabProblem {
  level: 'error' | 'warn' | 'info';
  code: string;
  message: string;
}

export interface LabIntegrity {
  ok: boolean;
  problems: LabProblem[];
}

/** Etikett zu einem Zählerstand N (Zufallsschwelle z · Standardfehler). */
export interface LabVerdictAt {
  n: number;
  z: number;
  threshold: number | null;
  label: string;
}

/** Kennzahlen eines Versuchs für Tabellen (unverändert aus summary.json). */
export interface LabKeyFigures {
  events: number;
  eventDays: number;
  meanGross: number | null;
  meanNet: number | null;
  gross: LabInterval | null;
  net: LabInterval | null;
  meanD: number | null;
  d: LabInterval | null;
  seD: number | null;
}

/** Verweis auf ein Ergebnis eines Versuchs. */
export interface LabTrialRef {
  setupHash: string;
  /** Ordnername `<kern>_<fingerabdruck>[_geoeffnet]` */
  dir: string;
  coreRevision: string;
  fingerprint: string;
  /** Ordner mit Zusatz _geoeffnet (enthält den gesperrten Zeitraum) */
  opened: boolean;
}

export interface LabNeighbour {
  role: 'no_filter' | 'no_trigger';
  setupHash: string;
  id: string | null;
  /** null: Ergebnisordner fehlt */
  ref: LabTrialRef | null;
  figures: LabKeyFigures | null;
  k: number | null;
  integrity: LabIntegrity;
}

/** Zeile der Übersicht: ein Setup (Rolle „setup" in der Kette) mit seinem jüngsten Versuch. */
export interface LabSetupRow {
  id: string;
  version: number;
  setupHash: string;
  familyHash: string;
  /** Bausteine in einer Zeile (wie im Textbericht) */
  describe: string;
  ref: LabTrialRef | null;
  k: number | null;
  figures: LabKeyFigures | null;
  /** Etikett mit dem aktuellen N (wie `lab compare`) */
  verdictNow: LabVerdictAt | null;
  /** Etikett, wie beim Schreiben gespeichert */
  verdictStored: { atN: number | null; label: string; threshold: number | null } | null;
  /** Nachbar-Setups „ohne Filter"/„ohne Auslöser"; null = das Setup hat keinen Filter bzw. ist schon touch */
  noFilter: LabNeighbour | null;
  noTrigger: LabNeighbour | null;
  /** gesperrter Zeitraum laut Kette geöffnet (Nummer der Öffnung) */
  unlockNo: number | null;
  /** Ergebnis des gesperrten Zeitraums – nur, wenn laut Kette geöffnet und im Ordner _geoeffnet */
  locked: { label: string; events: number } | null;
  /** weitere (ältere) Versuche desselben Setups */
  history: { k: number; dir: string | null; coreRevision: string }[];
  integrity: LabIntegrity;
}

/** Ein Versuch laut Kette (Reihenfolge = k). */
export interface LabTrialRow {
  k: number;
  seq: number;
  at: string;
  setupHash: string;
  role: 'setup' | 'no_filter' | 'no_trigger' | null;
  of: string | null;
  id: string;
  version: number;
  coreRevision: string;
  fingerprint: string | null;
  /** Ergebnisordner (null = fehlt) */
  dir: string | null;
  figures: LabKeyFigures | null;
  integrity: LabIntegrity;
}

export interface LabPeriods {
  devFrom: string;
  devTo: string;
  lockFrom: string;
  lockTo: string;
  forwardFrom: string;
}

export interface LabChainInfo {
  /** Zeilen der Kette */
  lines: number;
  /** N = verschiedene Versuche */
  n: number;
  unlocksUsed: number;
  unlockBudget: number;
  /** letzter Hash der Kette */
  last: string | null;
  /** committeter Kettenkopf (setups/TRIALS-HEAD) */
  head: { lines: number; n: number; unlocks: number; head: string | null } | null;
  /** Zufallsschwelle in Standardfehlern beim aktuellen N */
  z: number;
}

export type LabStatus = 'ok' | 'none' | 'off';

export interface LabOverviewResponse {
  schema: number;
  status: LabStatus;
  /** Erklärung bei status none/off */
  message: string | null;
  /** Kern-Revision des laufenden Codes (zum Vergleich mit den Revisionen der Ergebnisse) */
  coreRevision: string;
  periods: LabPeriods;
  chain: LabChainInfo | null;
  /** Befunde zu Kette und Kopf */
  integrity: LabIntegrity;
  setups: LabSetupRow[];
  trials: LabTrialRow[];
  /** Ergebnisordner ohne Ketteneintrag (nicht gezählt) */
  orphans: { setupHash: string; dir: string; problems: LabProblem[] }[];
}

export interface LabDetailResponse {
  schema: number;
  status: LabStatus;
  message: string | null;
  coreRevision: string;
  periods: LabPeriods;
  chain: LabChainInfo | null;
  ref: LabTrialRef;
  /** jüngster Versuch dieses Setups laut Kette (Ordner), falls dies ein älterer ist */
  current: string | null;
  role: 'setup' | 'no_filter' | 'no_trigger' | null;
  /** Nachbar-Setup: Hash des Haupt-Setups laut Kette */
  of: string | null;
  k: number | null;
  describe: string;
  verdictNow: LabVerdictAt | null;
  /** Ist der gesperrte Zeitraum laut Kette geöffnet und im Ordner enthalten? Sonst ist er entfernt. */
  lockedShown: boolean;
  unlockNo: number | null;
  /** summary.json unverändert, außer `locked` = null, wenn nicht laut Kette geöffnet */
  summary: LabSummaryJson;
  events: LabEventJson[];
  days: LabDayJson[];
  /** report.txt unverändert (Zählerstand zum Zeitpunkt des Schreibens) */
  report: string | null;
  noFilter: LabNeighbour | null;
  noTrigger: LabNeighbour | null;
  history: { k: number; dir: string | null; coreRevision: string }[];
  /** Nachkommastellen der Preise je Symbol (price_unit = 10^-priceDecimals) */
  priceDecimals: Record<string, number>;
  integrity: LabIntegrity;
  /** Befunde zu Kette und Kopf (wie in der Übersicht) */
  chainIntegrity: LabIntegrity;
}
