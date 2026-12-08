// CVD-Divergenz am Level (docs/KONZEPT-CVD-DIVERGENZ.md): Typen und Startwerte. Rein, ohne I/O.

/**
 * Eine geschlossene 1-min-Kerze. Preise und Mengen in den Ganzzahl-Einheiten des Symbols (price_unit, Lots) wie
 * `bar_1m` bzw. `BarItem` im Browser; Kauf/Verkauf = Taker-Kauf/-Verkauf aus den aggTrades (`buyQ`/`sellQ`,
 * Delta = buy − sell wie die CVD-Linie in apps/web/src/lib/cvd.ts).
 */
export interface DivCandle {
  /** Minutenbeginn (ms UTC, Vielfaches von 60 000) */
  readonly t: number;
  readonly h: number;
  readonly l: number;
  readonly c: number;
  readonly buy: number;
  readonly sell: number;
}

/**
 * Vortags-Level eines UTC-Tages (bekannt ab Tagesbeginn 00:00 UTC): Hoch/Tief und VAH/VAL des Vortags (wie der
 * Refill-Ortsfilter, apps/api/src/routes/refills.ts queryRefillLevels). null = Level fehlt (kein Vortag, kein Profil).
 */
export interface DayLevels {
  /** UTC-Tagesindex, für den die Level gelten (nicht der Vortag) */
  readonly day: number;
  readonly pdh: number | null;
  readonly pdl: number | null;
  readonly vah: number | null;
  readonly val: number | null;
}

export const DIV_LEVEL_KINDS = ['pdh', 'pdl', 'vah', 'val', 'hi4', 'lo4'] as const;
export type DivLevelKind = (typeof DIV_LEVEL_KINDS)[number];

/**
 * Seite des Tests: 'up' = Level von unten angelaufen (Widerstand, verglichen werden Hochs);
 * 'down' = von oben angelaufen (Unterstützung, verglichen werden Tiefs) – alles gespiegelt.
 */
export type DivSide = 'up' | 'down';

/**
 * Art der Divergenz (beschreibend, keine Deutung). Version 1 kennt nur
 *  A „Preis wieder dort, CVD dagegen" – up: Preis gleich hoch/höher, CVD tiefer; down: Preis gleich tief/tiefer, CVD höher.
 * Art B „CVD weiter, Preis nicht" ist bewusst zurückgestellt (überschneidet sich mit Refill/Absorption und war bei der
 * ersten Berührung des Bandes fast immer erfüllt; Konzept §4.7).
 */
export type DivArt = 'A';

export type DivMarkerState =
  | 'vorlaeufig'
  | 'bestaetigt'
  | 'verworfen'
  | 'abgelaufen'
  /** Datenlücke, bevor eine Entscheidung fiel */
  | 'keine_aussage';

/** weiter = der Kurs lief nach „vorläufig" zuerst um x in Durchbruchrichtung weiter (kein Levelbruch); luecke = Datenlücke */
export type DivDropReason = 'weiter' | 'luecke';

export interface DivParams {
  /** halbe Bandbreite um ein Level in Basispunkten des Levels */
  readonly bandBp: number;
  /** Mindestanteil |ΔC| / V (0,05 = 5 %) */
  readonly q: number;
  /** „klar weg": Abschluss eines Tests / Scharfschalten, Schluss so viele ATR jenseits des Bandes */
  readonly sepAtr: number;
  /** festes Level: Test-Extrem mehr als Band + breakAtr·ATR jenseits des Levels = Durchbruch statt Test */
  readonly breakAtr: number;
  /** Toleranz „gleich hoch" in ATR */
  readonly epsAtr: number;
  /**
   * k: Entscheidungsabstand in ATR, eingefroren beim „vorläufig" (Schlusskurs c₀, ATR₀): bestätigt = erster Schluss
   * um k·ATR₀ in Umkehrrichtung, verworfen = erster Schluss um k·ATR₀ in Durchbruchrichtung.
   */
  readonly decideAtr: number;
  /** Mindestabstand Extrem des ersten Tests → Beginn des Zweittests (min) */
  readonly minSepMin: number;
  /** Höchstabstand Extrem des ersten Tests → Extrem des Zweittests (min); höchstens extWindowMin */
  readonly maxAgeMin: number;
  /** „abgelaufen" so viele Minuten nach „vorläufig" ohne Entscheidung */
  readonly expireMin: number;
  /** ATR-Fenster (min) und Mindestzahl Kerzen darin */
  readonly atrWindowMin: number;
  readonly atrMinBars: number;
  /** Fenster des gleitenden Extrems (min) */
  readonly extWindowMin: number;
  /**
   * 4-h-Gruppe: Zweittest nur, wenn das Extrem beim Beginn des Zweittests mindestens so alt ist (min) und nicht im
   * ersten Test desselben Vergleichs gesetzt wurde.
   */
  readonly extMinAgeMin: number;
  /** verwendete Level-Arten (Gruppe „Vortag": pdh, pdl, vah, val; Gruppe „4 h": hi4, lo4) */
  readonly levels: readonly DivLevelKind[];
}

/** Vortags-Level (Standard) und die abschaltbare 4-h-Gruppe */
export const DIV_DAY_LEVELS = [
  'pdh',
  'pdl',
  'vah',
  'val',
] as const satisfies readonly DivLevelKind[];
export const DIV_EXT_LEVELS = ['hi4', 'lo4'] as const satisfies readonly DivLevelKind[];

/** Startwerte (Begründung: docs/KONZEPT-CVD-DIVERGENZ.md §7). */
export const DIV_DEFAULTS: DivParams = {
  bandBp: 5,
  q: 0.05,
  sepAtr: 1,
  breakAtr: 1,
  epsAtr: 0.25,
  decideAtr: 3,
  minSepMin: 15,
  maxAgeMin: 240,
  expireMin: 60,
  atrWindowMin: 60,
  atrMinBars: 30,
  extWindowMin: 240,
  extMinAgeMin: 60,
  levels: DIV_DAY_LEVELS,
};

/**
 * Ein Divergenz-Marker. Alle Messgrößen sind beim „vorläufig" eingefroren; danach ändern sich nur Zustand,
 * Entscheidungszeitpunkt und Grund (jede Änderung erzeugt ein Ereignis mit Kopie).
 */
export interface DivMarker {
  readonly id: number;
  readonly kind: DivLevelKind;
  readonly side: DivSide;
  readonly art: DivArt;
  /** Level beim Beginn des Zweittests und halbe Bandbreite (price_unit) */
  readonly level: number;
  readonly band: number;
  /** Extrem und Extremkerze (Beginn, ms) des ersten Tests */
  readonly p1: number;
  readonly e1: number;
  /** Beginn (ms) der ersten Kerze des Zweittests */
  readonly start2: number;
  /** Extrem des Zweittests und seine Kerze beim „vorläufig" */
  readonly p2: number;
  readonly e2: number;
  /** Σ Delta und Σ Volumen über die Kerzen (e1, e2]; r = dC / vol */
  readonly dC: number;
  readonly vol: number;
  readonly r: number;
  /** eingefroren beim „vorläufig": Schlusskurs, ATR und Entscheidungsabstand x = decideAtr · atr0 */
  readonly c0: number;
  readonly atr0: number;
  readonly x: number;
  state: DivMarkerState;
  /** Zeitpunkt (ms, Kerzenschluss), zu dem „vorläufig" bekannt wurde */
  readonly tProv: number;
  /** Zeitpunkt der Entscheidung (Kerzenschluss bzw. Beginn der ersten Kerze nach einer Lücke); null solange offen */
  tDecided: number | null;
  reason: DivDropReason | null;
}

/** Ereignisse; `t` = Zeitpunkt, zu dem das Ereignis bekannt ist (Kerzenschluss = Kerzenbeginn + 60 s). */
export type DivEvent =
  | { type: 'gap'; t: number; missingMin: number }
  | {
      type: 'test';
      t: number;
      kind: DivLevelKind;
      side: DivSide;
      level: number;
      /** true: es gibt einen gültigen Vergleichstest (Zweittest) */
      second: boolean;
      /** Extremkerze des Vergleichstests, sonst null */
      e1: number | null;
      /** Beginn der ersten Kerze dieses Tests */
      start: number;
    }
  /** Test abgeschlossen (Schluss klar weg vom Level); broken = Durchbruch statt Test (kein Vergleichspunkt) */
  | {
      type: 'test_end';
      t: number;
      kind: DivLevelKind;
      side: DivSide;
      p: number;
      e: number;
      broken: boolean;
    }
  /** Test durch Tagesgrenze (alle Tracker beginnen 00:00 UTC neu) oder Lücke abgebrochen, ohne Abschluss */
  | { type: 'test_cut'; t: number; kind: DivLevelKind; side: DivSide; why: 'tag' | 'luecke' }
  | { type: 'marker'; t: number; marker: DivMarker };

/**
 * Eingefrorene Regelversion (docs/KONZEPT-CVD-DIVERGENZ.md §12 „Festschreibung"). Jede Änderung an Rechenlogik oder
 * Startwerten braucht eine neue Version; die Prüfsumme über `divConstantsJson()` ist in einem Test festgehalten.
 * Regler des Nutzers (q, 4-h-Beobachtung) ändern die Regelversion nicht – sie sind Ansichten derselben Regel.
 */
export const DIV_RULE_VERSION = 'cvd-div-1';

/** Alle Konstanten der Regelversion als kanonischer Text (Muster: calibConstantsJson der Refill-Kalibrierung). */
export function divConstantsJson(): string {
  return JSON.stringify({ version: DIV_RULE_VERSION, defaults: DIV_DEFAULTS });
}
