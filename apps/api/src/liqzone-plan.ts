// Abdeckung, Unveränderlichkeit und Version der Liquidationszonen-Eingaben (GET /api/v1/liqzones/input,
// docs/LIQZONES-API.md). Rein, ohne I/O.
//
// Je Minute ein Grund, bei mehreren der stärkste (Rangfolge von oben):
//   not_available     vor dem Datenbeginn (symbol.data_from) bzw. vor dem ersten OI-Punkt
//   pending           ab committedTo (Minuten noch nicht geschrieben) bzw. ab dem jüngsten bekannten
//                     OI-Punkt (das Fenster dahinter ist noch nicht bestimmbar)
//   bars_missing      Tag ohne Daten, Live-Tag vor dem Aufzeichnungsbeginn, Lückenminute (data_minute_issue
//                     gap/missing): Kerzen werden in der Antwort genullt (weder Abräumen noch Verteilung)
//   oi_gap            Minuten eines OI-Fensters > 30 min (keine Zugänge, Netto-Rückgang wird angewandt)
//   oi_interp         Minuten eines OI-Fensters > 5 und ≤ 30 min (ΔOI über das Fenster verteilt)
//   bars_provisional  Tag nicht unveränderlich (Live-Tag, offene Randminute, veraltet)
//   ok                sonst
// Die OI-Fenster bestimmt dieselbe Regel wie im Rechenkern (oiWindowKind); dazu liest die Route auch den
// Punkt vor `from` und nach `to`.
//
// final (Antwort ändert sich nicht mehr):
//   - jeder Tag d0 … d1 hat einen unveränderlichen Tagesstand (data_day.immutable, wie /bars);
//   - jeder OI-Slot in [from, to] ist vorhanden oder als fehlend bestätigt (oi_day des Slot-Tages mit
//     Status ok = Archiv ohne diesen Slot bzw. missing = Archiv 404). Vorhandene Zeilen ändern sich nicht:
//     der oi-recorder fügt hinter dem jüngsten Punkt an und füllt nur unbestätigte Löcher (bis ≈ 6 h nach
//     der Entdeckung) nach; nur ein Archivimport von Hand ersetzt REST-Zeilen bei abweichenden Werten
//     (gemessen nie, §13.12) – er ändert oi_day und damit die Version;
//   - kein pending (dann ist auch das letzte Fenster bis zum Punkt nach `to` bestimmt).
import { createHash } from 'node:crypto';
import {
  LZ_REASON_STATUS,
  oiWindowKind,
  type LzCoverageReason,
  type LzCoverageSpan,
} from '@orderflow/core';
import { DAY_MS, MINUTE_MS } from './params.ts';

export const OI_STEP_MS = 300_000;

/** Codes je Minute, aufsteigend nach Rang. */
export const LZ_CODE = {
  ok: 0,
  bars_provisional: 1,
  oi_interp: 2,
  oi_gap: 3,
  bars_missing: 4,
  pending: 5,
  not_available: 6,
} as const;
const REASON_OF: (LzCoverageReason | null)[] = [
  null,
  'bars_provisional',
  'oi_interp',
  'oi_gap',
  'bars_missing',
  'pending',
  'not_available',
];

export interface LzBarDay {
  hasData: boolean;
  immutable: boolean;
  /** Live-Tag: aufgezeichneter Bereich [recordedFrom, recordedTo) in ms; fehlt = ganzer Tag. */
  live?: { recordedFrom: number; recordedTo: number } | null;
}

export interface LzPlanInput {
  from: number;
  to: number;
  /** Datenbeginn des Symbols (ms, symbol.data_from). */
  dataFrom: number;
  /** Minuten ab hier sind noch nicht geschrieben (readCommittedTo; null = keine Daten). */
  committedTo: number | null;
  day: (d: number) => LzBarDay | null | undefined;
  /** Lückenminuten (gap/missing) aufsteigend, Beginn in ms. */
  holes: readonly number[];
  /** OI-Zeitpunkte aufsteigend: alle in [from, to] und je ein Nachbar davor und danach (falls vorhanden). */
  oiTs: readonly number[];
}

/**
 * Grund je Minute als Code (Index i = Minute from + i·60 000). `missing` (Länge n) bekommt 1 für jede
 * Minute ohne verlässliche Kerze, unabhängig vom Rang des Grundes.
 */
export function lzCodes(x: LzPlanInput, missing?: Uint8Array): Uint8Array {
  const n = (x.to - x.from) / MINUTE_MS;
  const c = new Uint8Array(n);
  const mark = (a: number, b: number, code: number) => {
    const i0 = Math.max(0, Math.ceil((a - x.from) / MINUTE_MS));
    const i1 = Math.min(n, Math.ceil((b - x.from) / MINUTE_MS));
    for (let i = i0; i < i1; i++) {
      if (c[i]! < code) c[i] = code;
      // fehlende Kerzen unabhängig vom Rang (auch unter pending/not_available) für das Nullen merken
      if (missing && code === LZ_CODE.bars_missing) missing[i] = 1;
    }
  };
  // Kerzen je Tag
  for (let d = Math.floor(x.from / DAY_MS); d * DAY_MS < x.to; d++) {
    const a = d * DAY_MS;
    const b = a + DAY_MS;
    const info = x.day(d);
    if (!info || !info.hasData) {
      mark(a, b, LZ_CODE.bars_missing);
      continue;
    }
    if (!info.immutable) mark(a, b, LZ_CODE.bars_provisional);
    if (info.live) {
      mark(a, info.live.recordedFrom, LZ_CODE.bars_missing);
      mark(info.live.recordedTo, b, LZ_CODE.pending);
    }
  }
  for (const h of x.holes) mark(h, h + MINUTE_MS, LZ_CODE.bars_missing);
  mark(x.committedTo ?? x.from, x.to, LZ_CODE.pending);
  // OI-Fenster
  const ts = x.oiTs;
  if (ts.length === 0) mark(x.from, x.to, LZ_CODE.not_available);
  else {
    mark(x.from, ts[0]!, LZ_CODE.not_available);
    for (let k = 0; k + 1 < ts.length; k++) {
      const kind = oiWindowKind(ts[k + 1]! - ts[k]!);
      if (kind === 'interp') mark(ts[k]!, ts[k + 1]!, LZ_CODE.oi_interp);
      else if (kind === 'gap') mark(ts[k]!, ts[k + 1]!, LZ_CODE.oi_gap);
    }
    mark(ts[ts.length - 1]!, x.to, LZ_CODE.pending);
  }
  mark(x.from, x.dataFrom, LZ_CODE.not_available);
  return c;
}

/** Lückenlose Abschnitte aus den Codes je Minute. */
export function lzSpans(from: number, codes: Uint8Array): LzCoverageSpan[] {
  const spans: LzCoverageSpan[] = [];
  for (let i = 0; i < codes.length;) {
    let j = i + 1;
    while (j < codes.length && codes[j] === codes[i]) j++;
    const reason = REASON_OF[codes[i]!]!;
    spans.push({
      from: from + i * MINUTE_MS,
      to: from + j * MINUTE_MS,
      status: reason === null ? 'ok' : LZ_REASON_STATUS[reason],
      reason,
    });
    i = j;
  }
  return spans;
}

/** OI-Stand eines Tages für `final` und Version: Punkte (im Bereich), Punkt um 00:00, Manifest. */
export interface OiDayState {
  /** Anzahl Punkte des Tages (bzw. im Bereich). */
  n: number;
  /** Punkt um 00:00 vorhanden. */
  first: boolean;
  /** erster Punkt nach 00:00 bis 00:30 (Sekunden im Tag) oder null (Nachreview N3) */
  nx: number | null;
  /** oi_day.status oder null. */
  status: string | null;
  /** Fingerabdruck des Manifests (Status, SHA256, Importzeit) oder null. */
  fp: string | null;
}

/**
 * REST-Horizont: openInterestHist liefert nur die letzten 30 Tage; nur so alte Slots kann der
 * oi-recorder nicht mehr nachfüllen (§13.12).
 */
export const OI_REST_HORIZON_MS = 30 * DAY_MS;

/**
 * Fehlende Slots eines Tages bis `slotMax` gelten als bestätigt, wenn das Archiv den Tag kennt (oi_day
 * ok = Archiv ohne den Slot, missing = Archiv 404) UND der Slot älter als der REST-Horizont ist.
 */
const confirmed = (s: OiDayState | undefined, slotMax: number, now: number) =>
  (s?.status === 'ok' || s?.status === 'missing') && slotMax < now - OI_REST_HORIZON_MS;

/**
 * Alle OI-Slots in [from, to] vorhanden oder als fehlend bestätigt: Tage d0 … d1 vollständig (288) bzw.
 * bestätigt, dazu der Slot `to` (00:00 des Folgetags). Ein fehlender 00:00-Slot eines Tages D kann aus
 * der Archivdatei von D − 1 kommen (Zeitbezug `shifted`, §13.12): dann muss auch D − 1 bestätigt sein.
 */
export function oiSlotsFinal(
  from: number,
  to: number,
  day: (d: number) => OiDayState | undefined,
  now: number,
): boolean {
  const d0 = Math.floor(from / DAY_MS);
  const d1 = Math.floor((to - 1) / DAY_MS);
  const midnight = (d: number) => {
    const t = d * DAY_MS;
    return confirmed(day(d), t, now) && confirmed(day(d - 1), t, now);
  };
  for (let d = d0; d <= d1; d++) {
    const s = day(d);
    if (s && s.n === DAY_MS / OI_STEP_MS) continue;
    if (!confirmed(s, (d + 1) * DAY_MS - OI_STEP_MS, now)) return false;
    if (!s?.first && !midnight(d)) return false;
  }
  return day(d1 + 1)?.first === true || midnight(d1 + 1);
}

export interface LzVersionInput {
  parts: (string | number)[];
  d0: number;
  d1: number;
  /** Ende des Zeitraums (ms, = (d1 + 1) Tage) */
  to: number;
  /** Tagesstand der Kerzen (d0 − 1 … d1): Version, unveränderlich, Lückenminuten. */
  barDay: (d: number) => { version: number; immutable: boolean; holes?: number } | null | undefined;
  oiDay: (d: number) => OiDayState | undefined;
  final: boolean;
  /** jüngster OI-Punkt des Symbols (ms) oder null */
  oiLast: number | null;
}

/**
 * Bis hierhin kann der jüngste OI-Punkt den Inhalt eines Zeitraums [from, to) bestimmen: als Punkt im
 * Bereich, als Beginn von `pending` (auch vor `from`) oder als Nachbar nach `to`, dessen Abstand die Art
 * des letzten Fensters festlegt (oiWindowKind: > 30 min ist immer `oi_gap`).
 */
export const LZ_OI_NEIGHBOR_MS = 30 * MINUTE_MS;
/** dasselbe in Sekunden im Tag (Katalog und Route lesen den ersten Punkt nach 00:00 bis dorthin) */
export const LZ_NX_SEC = LZ_OI_NEIGHBOR_MS / 1000;

/**
 * dataVersion: Hash über den INHALT – Parameter, Tagesstände (Kerzen) d0 − 1 … d1, OI-Tagesstände d0 − 1 … d1
 * (d1 + 1 nur Punkt um 00:00, erster Punkt bis 00:30 und Manifest),
 * `final` und den jüngsten OI-Punkt, soweit er den Inhalt bestimmen kann (bis to + 30 min; ein späterer
 * ist für den Bereich nur „danach"). Keine Uhrzeit: Ein unveränderter nicht finaler Zeitraum behält seine
 * Version (304), Review B2c H1. Neue Minuten des Live-Tages ändern dessen Tagesversion (der Recorder
 * erhöht data_day.version mit live_until je Minute), neue oder nachgefüllte OI-Punkte die Punkte je Tag.
 */
export function lzVersion(x: LzVersionInput): string {
  const h = createHash('sha256');
  h.update(`lz1|${x.parts.join('|')}|${x.d0}..${x.d1}|`);
  // d0 − 1: dessen last_agg_id entscheidet, ob ein Live-Tag d0 ab 00:00 aufgezeichnet ist (Anschluss);
  // jede Änderung von last_agg_id erhöht data_day.version (Recorder, Importer), Nachreview N2
  const pv = x.barDay(x.d0 - 1);
  h.update(pv ? `p${pv.version}${pv.immutable ? 'i' : 'm'},` : 'p-,');
  for (let d = x.d0; d <= x.d1; d++) {
    const v = x.barDay(d);
    h.update(v ? `${v.version}${v.immutable ? 'i' : 'm'}${v.holes ?? 0},` : '-,');
  }
  for (let d = x.d0 - 1; d <= x.d1; d++) {
    const o = x.oiDay(d);
    h.update(o ? `${o.n}${o.first ? 'f' : ''}:${o.fp ?? '-'};` : '-;');
  }
  // d1 + 1 nur so weit, wie er den Inhalt bestimmen kann (Nachreview N3): Punkt um 00:00 (= to, im
  // Bereich), der erste Punkt danach bis to + 30 min (Nachbar: Art des letzten Fensters) und das Manifest
  // (final). Weitere Punkte des Tages ändern den Inhalt nicht – sonst bekäme der Block vor dem offenen am
  // ersten Tag mit jedem neuen OI-Punkt eine neue Version.
  const o = x.oiDay(x.d1 + 1);
  h.update(o ? `n${o.first ? 'f' : ''}${o.nx ?? '-'}:${o.fp ?? '-'};` : '-;');
  if (x.final) h.update('final');
  else {
    const last =
      x.oiLast === null ? '-' : x.oiLast <= x.to + LZ_OI_NEIGHBOR_MS ? String(x.oiLast) : 'after';
    h.update(`open|${last}`);
  }
  return h.digest('base64url').slice(0, 27);
}
