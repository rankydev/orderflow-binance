// Refill (nachgeladene Liquidität an einer Preisstufe), Regelversion 1 – Typen und eingebrannte Parameter
// (docs/KONZEPT-REFILL.md). Rein, ohne I/O.
//
// Begriffe: Stufe = ein Preis P auf einem Tick; Seite 2 = Ask-Stufe (angegriffen von Käufern, aggTrade m = false),
// Seite 1 = Bid-Stufe (angegriffen von Verkäufern, m = true). Mengen in Lots (qty_unit), Preise in price_unit, Zeiten
// in ms (T der Matching-Engine). Alle Buchwerte sind gemessene Schätzungen („gehandelt / sichtbar"), der Nachschub
// ist eine Untergrenze.
import type { BookMsg, BookSnapshot, Coverage, Side } from '../book/records.ts';

/** Regelversion: jede Änderung an Erkennung, Messpunkten oder Klassenregel erhöht sie. */
export const REFILL_RULE_VERSION = 1;

/**
 * Eingebrannte Parameter (Regelversion 1). Nachträglich nicht änderbar, weil die Buch-Rohdaten nach 14 Tagen
 * gelöscht werden; großzügig gewählt (Festlegung §0/§3).
 */
export const RULE = {
  /** Pause, die eine Episode beendet (Trade derselben Seite bei P mit Abstand ≤ PAUSE_MS setzt fort). */
  PAUSE_MS: 1_000,
  /** Höchstdauer einer Episode ab t0; ein Trade mit T − t0 ≥ MAX_DUR_MS beginnt die nächste (split). */
  MAX_DUR_MS: 60_000,
  /** Vorgänger („Kette"): gleiche Seite, |ΔP| ≤ CHAIN_TICKS, Pause (t0 − t_last des Vorgängers) ≤ CHAIN_PAUSE_MS. */
  CHAIN_TICKS: 2,
  CHAIN_PAUSE_MS: 30_000,
  /** Ungültig, wenn [t0 − GAP_GUARD_MS, t_last + GAP_GUARD_MS] eine Lücke schneidet. */
  GAP_GUARD_MS: 30_000,
  /** V0 zusätzlich bei t0 − 1/5/30 s (Stand nach der letzten Buchnachricht mit T < t0 − x). */
  V0_BACK_MS: [1_000, 5_000, 30_000] as const,
  /** V1(s): Stand nach der ersten Buchnachricht mit T ≥ t_last + V1_OFFSET_MS + s. */
  V1_OFFSET_MS: 100,
  V1_S_MS: [0, 300, 1_000, 3_000, 10_000] as const,
  /** Index von s = 1 s in V1_S_MS (Standard der Klassen, Band/Zeile, Tiefe bei t1). */
  V1_STD: 2,
  /** Ergebnisfenster W für Xmax/Gegenausschlag (Index 2 = 10 s ist der Standard der Klassen). */
  X_W_MS: [2_000, 5_000, 10_000, 30_000] as const,
  X_STD: 2,
  /** Alter der Stufe: Deckel. */
  AGE_CAP_MS: 1_800_000,
  /** Band: P und die zwei Ticks dahinter; Zeile: 10-Tick-Zeile wie book_1m/Footprint. */
  BAND_TICKS: 2,
  ROW_TICKS: 10,
  /** Tiefensummen und Erhebungsbereich: ±10 Bp um die Mitte. */
  DEPTH_BP: 10,
  /** Nicht-Ereignis-Stichprobe: ein Zeitpunkt je 10-s-Schlitz und Symbol; G über [τ, τ + PROBE_G_MS]. */
  PROBE_EVERY_MS: 10_000,
  PROBE_G_MS: 1_000,
  /** g_small_between: nicht gespeicherte Episoden bei P höchstens so weit zurück. */
  SMALL_LOOKBACK_MS: 1_800_000,
  /**
   * Stichprobe der Episoden unter F: jede 32. (Auswahl per Hash aus Symbol, t0, Seite, P – reproduzierbar,
   * unabhängig von Stückelung und Startpunkt) wird mit allen Feldern gespeichert, Kennzeichen SAMPLED_BELOW_F.
   * Hochrechnung: Gewicht 32.
   */
  SAMPLE_BELOW_F: 32,
} as const;

/** Spätester Messpunkt nach t_last (Xmax 30 s) – danach ist eine Episode vollständig. */
export const FINAL_DELAY_MS = RULE.X_W_MS[RULE.X_W_MS.length - 1]!;
/** Wie weit die Buch-Historie zurückreichen muss (Episode 60 s + 30 s Nachlauf + 30 s Rückblick + Reserve). */
export const HISTORY_MS = RULE.MAX_DUR_MS + FINAL_DELAY_MS + 30_000 + 5_000;
/**
 * Vorlauf der Nachrechnung vor Tagesbeginn: Alter (Deckel 30 min) und Rückblick von g_small_between (30 min)
 * plus eine Höchstdauer und Reserve. Mit diesem Vorlauf ist die Ausgabe für Tag D unabhängig vom Startpunkt
 * (bis auf ununterbrochene Angriffe > 35 min an einem Preis, siehe Konzept).
 */
export const WARMUP_MS = 35 * 60_000;
/** Nachlauf nach Tagesende: späteste Episode eines Tages ist bei t0 + 60 s + 1 s + 30 s vollständig. */
export const TAIL_MS = 120_000;

/** Kennzeichen (Bitmaske, Regelversion 1). */
export const FLAG = {
  /** Buchlücke, Neusynchronisation oder resume-Schnappschuss in [t0 − 30 s, t_last + 30 s] */
  GAP_BOOK: 1,
  /** Trade-Lücke (aggId-Sprung) im selben Bereich */
  GAP_TRADES: 2,
  /** Ausfall des Detektors bzw. von außen gemeldete Lücke (refill_gap, z. B. late) */
  GAP_DETECTOR: 4,
  /** P außerhalb ±10 Bp um die Mitte, außerhalb des Fensters oder des vollständig bekannten Bereichs */
  COVERAGE_OUT: 8,
  /** V0 = 0: die Stufe war vor t0 nicht sichtbar */
  V0_NULL: 16,
  /** durch die Höchstdauer beendet */
  SPLIT: 32,
  /** beginnt unmittelbar nach einem split derselben Stufe */
  SPLIT_CONT: 64,
  /** Alter zensiert (Synchronisation/Datenbeginn/Fenstereintritt innerhalb des Deckels) */
  AGE_CENSORED: 128,
  /** kein gültiges Buch – Buchfelder NULL */
  NO_BOOK: 256,
  /** Daten endeten vor dem letzten Messpunkt (Folgetag fehlt) – einige Felder NULL */
  TAIL_OPEN: 512,
  /** Symbol trägt RPI-Liquidität (unsichtbar im Depth-Stream); in R1 nicht gesetzt */
  RPI: 1024,
  /** Tiefe ±10 Bp bei t0 reicht über den vollständig bekannten Bereich bzw. das Fenster (Summe evtl. zu klein) */
  DEPTH0_PARTIAL: 2048,
  /** dasselbe für die Tiefe bei T_m(1 s) */
  DEPTH1_PARTIAL: 4096,
  /** Band (P … P ± 2 Ticks) bei t0 oder T_m(1 s) nicht vollständig bekannt */
  BAND_PARTIAL: 8192,
  /** Zeile (10 Ticks) bei t0 oder T_m(1 s) nicht vollständig bekannt */
  ROW_PARTIAL: 16384,
  /** Episode unter F, gespeichert als Stichprobe (1 von RULE.SAMPLE_BELOW_F) */
  SAMPLED_BELOW_F: 32768,
  /** Trades liegen weniger als 31 min vor t0 vor: g_small_between/prev_stored_dt_ms evtl. zu klein */
  LOOKBACK_SHORT: 65536,
} as const;

/** Episoden mit einem dieser Kennzeichen sind in der Standardansicht keine Ereignisse. */
export const INVALID_MASK =
  FLAG.GAP_BOOK |
  FLAG.GAP_TRADES |
  FLAG.GAP_DETECTOR |
  FLAG.COVERAGE_OUT |
  FLAG.NO_BOOK |
  FLAG.TAIL_OPEN;

/** Klassen (Regelversion 1), 0 = nicht klassifizierbar (Buchwerte fehlen). */
export const CLS = { NONE: 0, BREAK: 1, PULL: 2, REFILL: 3, HOLD: 4 } as const;
export const CLS_NAMES = ['–', 'Durchbruch', 'Rückzug', 'Refill', 'Wand hält'] as const;

export interface RefillConfig {
  symId: number;
  /** Tick in price_unit (BTC/ETH 10). */
  tickPx: number;
  /**
   * Mindestgröße F als Notional in price_unit·qty_unit (G·P ≥ F → gespeichert). BTC: 1 USDT = 10^5.
   * Eingebrannt, aber bis zur Messung R0 konfigurierbar.
   */
  minNotional: number;
  /** Ausgabebereich [dayStart, dayEnd): Episoden nach t0, Stichproben nach τ, Zähler nach Stunde. */
  dayStart: number;
  dayEnd: number;
  /** Tagesindex (UTC) für den Startwert der Stichprobe. */
  dayIndex: number;
  /** Stichprobe ein/aus (Messlauf braucht sie nicht). */
  probes?: boolean;
  /** Je beendeter Episode (auch < F) – für den Messlauf. */
  onEnded?: (e: EndedInfo) => void;
}

export interface EndedInfo {
  side: Side;
  px: number;
  t0: number;
  tLast: number;
  g: number;
  n: number;
  stored: boolean;
  sampled: boolean;
  inDay: boolean;
}

/** Ereignisse des Buchstroms (nach u geordnet; T monoton nach Klammerung). */
export type RefillBookEvent =
  /** Diff-Nachricht bzw. Hilfsdatensatz aus book_diff */
  | { k: 'msg'; m: BookMsg }
  /** Buch neu gültig (Schnappschuss start/sync/resume bzw. Startpunkt der Nachrechnung) */
  | { k: 'reset'; snap: BookSnapshot; gap: boolean }
  /** Coverage aus einem periodic/check-Schnappschuss */
  | { k: 'coverage'; T: number; coverage: Coverage }
  /** Buch ab T ungültig (book_gap book bzw. diff) */
  | { k: 'invalid'; T: number; reason: string }
  /** von außen bekannte Lücke [from, to] (Flag GAP_DETECTOR bzw. GAP_BOOK); eingeordnet bei T = from */
  | { k: 'gap'; from: number; to: number; reason: string; book: boolean };

export interface TradeIn {
  a: number;
  px: number;
  q: number;
  T: number;
  m: boolean;
}

/** Buchwerte einer Episode bzw. Stichprobe (null ohne gültiges Buch). */
export interface BookFields {
  v0: number | null;
  /** Stand bei t0 − 1/5/30 s */
  v0b: (number | null)[];
  vmax: number | null;
  inc: number | null;
  dec: number | null;
  nMsg: number | null;
  /** V1(s) für s ∈ RULE.V1_S_MS */
  v1: (number | null)[];
  bandV0: number | null;
  bandV1: number | null;
  rowV0: number | null;
  rowV1: number | null;
  u0: number | null;
  u1: number | null;
  ageMs: number | null;
  bestBid: number | null;
  bestAsk: number | null;
  depthBid0: number | null;
  depthAsk0: number | null;
  depthBid1: number | null;
  depthAsk1: number | null;
  /** Stand bei P nach allen Nachrichten mit T = erstes Nachrichten-T ≥ t0 (für N′ = G − (max(V0, v_first) − V1)) */
  vFirst: number | null;
  /**
   * Vollständig bekannter Bereich der Seite der Stufe relativ zu P in Ticks (Fenster ∩ Coverage): Gebote sind ab
   * P + lo, Angebote bis P + hi vollständig bekannt; das Fenster begrenzt beide Seiten. Bei t0 und T_m(1 s).
   */
  covLo0: number | null;
  covHi0: number | null;
  covLo1: number | null;
  covHi1: number | null;
}

export interface EpisodeRow extends BookFields {
  symId: number;
  t0: number;
  side: Side;
  px: number;
  rv: number;
  tLast: number;
  nTrades: number;
  aFirst: number;
  aLast: number;
  g: number;
  gBand: number;
  gRow: number;
  /** Xmax(W) und Gegenausschlag in Ticks für W ∈ RULE.X_W_MS (null: Fenster über das Datenende) */
  xmax: (number | null)[];
  xcounter: (number | null)[];
  /** Vorgänger in der Kette: t0 − t0_vor (ms) und P_vor − P (Ticks) */
  predDtMs: number | null;
  predDpx: number | null;
  /** Σ G nicht gespeicherter Episoden bei (Seite, P) seit der vorigen gespeicherten (≤ 30 min zurück) */
  gSmallBetween: number;
  /** t0 − t_last der vorigen gespeicherten Episode bei (Seite, P), null wenn keine in 30 min */
  prevStoredDtMs: number | null;
  flags: number;
  cls: number;
}

export interface ProbeRow extends BookFields {
  symId: number;
  ts: number;
  side: Side;
  px: number | null;
  rv: number;
  slot: number;
  g: number;
  nTrades: number;
  xmax: (number | null)[];
  xcounter: (number | null)[];
  flags: number;
}

export interface HourRow {
  hour: number;
  side: Side;
  /** alle Episoden mit t0 in der Stunde (auch < F) */
  nAll: number;
  gAll: number;
  nStored: number;
  gStored: number;
  /** davon mit Kennzeichen aus INVALID_MASK */
  nStoredInvalid: number;
  /** als Stichprobe unter F gespeichert (in nAll/gAll enthalten, nicht in nStored) */
  nSampled: number;
  /** aggTrades der angreifenden Seite mit T in der Stunde (Plausibilität: Σ gAll ≈ Σ qTrades) */
  nTrades: number;
  qTrades: number;
}

export interface GapRow {
  from: number;
  to: number;
  reason: string;
}

export interface RefillDayResult {
  hours: HourRow[];
  gaps: GapRow[];
  stats: RefillStats;
}

export interface RefillStats {
  bookMsgs: number;
  trades: number;
  resets: number;
  invalidations: number;
  episodesAll: number;
  episodesStored: number;
  /** Stichprobe unter F (zusätzlich zu episodesStored) */
  episodesSampled: number;
  probes: number;
  tailOpen: number;
  maxActive: number;
  maxPending: number;
  maxHistory: number;
  lateEvents: number;
  /** nachträglich gemeldete Lücken mit Beginn vor dem aktuellen Stand (keine verspäteten Ereignisse) */
  pastGaps: number;
}

export interface RefillSink {
  episode(r: EpisodeRow): void;
  probe(r: ProbeRow): void;
}
