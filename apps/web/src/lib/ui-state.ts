// Kleine UI-Zustände ohne Chartdaten: gemerkte Einstellungen je Gerät (localStorage) und die
// Datenstand-Anzeige der Statuszeile. Reine Funktionen, getestet in test/stats-scaling.test.ts und
// test/live-edge-stand.test.ts.
import { formatDateTime, zoneLabel, type Zone } from './time-format.ts';

type KV = Pick<Storage, 'getItem' | 'setItem'>;

function defaultStorage(): KV | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/** Schlüssel: vom Nutzer gezogene Höhe der Stats-Pane (CSS-px, je Gerät). */
export const STATS_HEIGHT_KEY = 'ofb.stats.height';
/** Schlüssel: Legende aufgeklappt ('1') oder eingeklappt. */
export const LEGEND_OPEN_KEY = 'ofb.legend.open';

/**
 * Gemerkte Höhe einer Unterfläche (ganze CSS-px, 30…4000) oder null (nichts/ungültig/kein Speicher).
 * Schlüssel = Basisschlüssel der Fläche + Seite (Etappe 6: '' = erste Seite, '.b' = zweite); hat die
 * zweite Seite keine eigene Höhe, gilt die der ersten.
 */
export function loadPaneHeight(
  baseKey: string,
  side = '',
  store: KV | null = defaultStorage(),
): number | null {
  try {
    const own = store?.getItem(baseKey + side) ?? null;
    const v = own ?? (side !== '' ? (store?.getItem(baseKey) ?? null) : null);
    if (v === null || !/^\d{1,4}$/.test(v)) return null;
    const n = Number(v);
    return n >= 30 && n <= 4000 ? n : null;
  } catch {
    return null;
  }
}

export function storePaneHeight(
  px: number,
  baseKey: string,
  side = '',
  store: KV | null = defaultStorage(),
): void {
  try {
    store?.setItem(baseKey + side, String(Math.round(px)));
  } catch {
    // privater Modus / voller Speicher: Höhe gilt dann nur bis zum Neuladen
  }
}

/**
 * Gemerkte Stats-Höhe (ganze CSS-px, 30…4000) oder null (nichts/ungültig/kein Speicher). `key`: je Panel
 * (Etappe 6: das zweite Panel merkt seine Höhe unter `ofb.stats.height.b`, ohne eigene gilt die erste).
 */
export function loadStatsHeight(
  store: KV | null = defaultStorage(),
  key = STATS_HEIGHT_KEY,
): number | null {
  try {
    const own = store?.getItem(key) ?? null;
    const v = own ?? (key !== STATS_HEIGHT_KEY ? (store?.getItem(STATS_HEIGHT_KEY) ?? null) : null);
    if (v === null || !/^\d{1,4}$/.test(v)) return null;
    const n = Number(v);
    return n >= 30 && n <= 4000 ? n : null;
  } catch {
    return null;
  }
}

export function storeStatsHeight(
  px: number,
  store: KV | null = defaultStorage(),
  key = STATS_HEIGHT_KEY,
): void {
  try {
    store?.setItem(key, String(Math.round(px)));
  } catch {
    // privater Modus / voller Speicher: Höhe gilt dann nur bis zum Neuladen
  }
}

/** Schlüssel: vom Nutzer gezogene Höhe der Volumen-Pane (CSS-px, je Gerät und Seite wie die Stats-Höhe). */
export const VOLUME_HEIGHT_KEY = 'ofb.volume.height';

/** Schlüssel: schwebender Tooltip am Zeiger an ('1', Standard) oder aus ('0'). */
export const TOOLTIP_ON_KEY = 'ofb.tooltip.on';

export function loadTooltipOn(store: KV | null = defaultStorage()): boolean {
  try {
    return store?.getItem(TOOLTIP_ON_KEY) !== '0';
  } catch {
    return true;
  }
}

export function storeTooltipOn(on: boolean, store: KV | null = defaultStorage()): void {
  try {
    store?.setItem(TOOLTIP_ON_KEY, on ? '1' : '0');
  } catch {
    // ohne Speicher gilt der Standard (an) beim nächsten Laden
  }
}

/** Abstand des Tooltips zum Zeiger und zum Rand des Charts (CSS-px). */
export const TIP_GAP_PX = 14;
export const TIP_EDGE_PX = 4;

/** Rechteck in CSS-px relativ zum Chart. */
export interface TipRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

const overlaps = (a: TipRect, b: TipRect) =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/**
 * Lage des schwebenden Tooltips (linke obere Ecke, CSS-px relativ zum Chart) zum Zeiger (px, py):
 * bevorzugt rechts unterhalb, an den Rändern gespiegelt, immer ganz im Chart (cw × ch). Liegt eine
 * Karte im Chart (avoid, z. B. die Bereichszusammenfassung), weicht er ihr aus: die erste der vier
 * Lagen (rechts/links × unten/oben), die die Karte nicht schneidet; gibt es keine, die bevorzugte.
 */
export function placeTip(
  px: number,
  py: number,
  tw: number,
  th: number,
  cw: number,
  ch: number,
  avoid: TipRect | null = null,
): { x: number; y: number } {
  const clamp = (v: number, size: number, room: number) =>
    Math.round(Math.max(TIP_EDGE_PX, Math.min(v, room - TIP_EDGE_PX - size)));
  const after = (p: number, size: number, room: number) =>
    p + TIP_GAP_PX + size > room - TIP_EDGE_PX ? p - TIP_GAP_PX - size : p + TIP_GAP_PX;
  const before = (p: number, size: number) =>
    p - TIP_GAP_PX - size < TIP_EDGE_PX ? p + TIP_GAP_PX : p - TIP_GAP_PX - size;
  const xs = [after(px, tw, cw), before(px, tw)];
  const ys = [after(py, th, ch), before(py, th)];
  const cands = [
    [xs[0]!, ys[0]!],
    [xs[1]!, ys[0]!],
    [xs[0]!, ys[1]!],
    [xs[1]!, ys[1]!],
  ].map(([x, y]) => ({ x: clamp(x!, tw, cw), y: clamp(y!, th, ch) }));
  if (!avoid) return cands[0]!;
  return cands.find((c) => !overlaps({ ...c, w: tw, h: th }, avoid)) ?? cands[0]!;
}

export function loadLegendOpen(store: KV | null = defaultStorage()): boolean {
  try {
    return store?.getItem(LEGEND_OPEN_KEY) === '1';
  } catch {
    return false;
  }
}

export function storeLegendOpen(open: boolean, store: KV | null = defaultStorage()): void {
  try {
    store?.setItem(LEGEND_OPEN_KEY, open ? '1' : '0');
  } catch {
    // ohne Speicher bleibt die Legende beim nächsten Laden eingeklappt
  }
}

export interface DataStandInput {
  /** dataTo aus /symbols (ms, exklusiv; tagesgenau, kann in der Zukunft liegen) */
  dataToMs: number;
  nowMs: number;
  /** Zeit des letzten Live-Trades (Binance-Ereigniszeit) oder null (nicht verbunden) */
  lastTradeMs: number | null;
  /**
   * Belegtes Datenende der Serie (ms, exklusiv; größter je gesehener Wert: letzter endgültiger Bar am
   * Datenrand, Live-Rand − 1 min) oder 0 = kein Beleg (Controller.dataEvidenceMs)
   */
  evidenceEndMs: number;
}

export interface DataStand {
  /**
   * 'trade': Zeit des letzten Live-Trades (Sekunden); 'minute': Beginn der letzten belegten vollen
   * Minute; 'day': kein minutengenauer Beleg – nur der Tag (dataTo ist tagesgenau)
   */
  kind: 'trade' | 'minute' | 'day';
  ms: number;
}

/**
 * Datenstand der Statuszeile – nie in der Zukunft und nie frischer als belegt. Mit Live-Daten der letzte
 * Trade; sonst die letzte volle Minute vor dem belegten Ende (gekappt auf dataTo und jetzt); ohne jeden
 * Beleg nur der Tag („Daten bis 2026-11-28 (tagesgenau)"), nicht „jetzt − 1 min".
 */
export function dataStand(x: DataStandInput): DataStand | null {
  if (!(x.dataToMs > 0)) return null;
  if (x.lastTradeMs !== null && x.lastTradeMs > 0)
    return { kind: 'trade', ms: Math.min(x.lastTradeMs, x.nowMs) };
  const cap = Math.min(x.nowMs, Math.max(x.dataToMs, x.evidenceEndMs));
  if (x.evidenceEndMs > 0) {
    const end = Math.min(x.evidenceEndMs, cap);
    return { kind: 'minute', ms: Math.floor(end / 60_000) * 60_000 - 60_000 };
  }
  return { kind: 'day', ms: Math.min(x.dataToMs - 1, x.nowMs) };
}

/**
 * Text des Datenstands: „letzter Trade 20:22:13 UTC+1", „Daten bis 2026-11-28 20:21 UTC+1" bzw.
 * „Daten bis 2026-11-28 UTC (tagesgenau)". Der tagesgenaue Stand ist immer das UTC-Datum (das
 * Datenende des Servers ist eine UTC-Tagesgrenze): in Ortszeit ergäbe dataTo − 1 ms östlich von UTC
 * schon den Folgetag (00:59) und ließe einen ganzen Tag zu viel vermuten.
 */
export function fmtDataStand(d: DataStand, zone: Zone): string {
  if (d.kind === 'day')
    return `Daten bis ${new Date(d.ms).toISOString().slice(0, 10)} UTC (tagesgenau)`;
  const z = zoneLabel(d.ms, zone);
  if (d.kind === 'minute') return `Daten bis ${formatDateTime(d.ms, zone)} ${z}`;
  const s = String(Math.floor(d.ms / 1000) % 60).padStart(2, '0');
  return `letzter Trade ${formatDateTime(d.ms, zone).slice(11)}:${s} ${z}`;
}

/** Schlüssel: zuletzt eingeschalteter Profilmodus (Hauptklick „Profil" an/aus), je Gerät. */
export const PROFILE_LAST_MODE_KEY = 'ofb.profile.lastMode';
const PROFILE_ON_MODES = ['daily', 'range', 'both'] as const;
export type ProfileOnMode = (typeof PROFILE_ON_MODES)[number];

export function loadProfileLastMode(store: KV | null = defaultStorage()): ProfileOnMode | null {
  try {
    const v = store?.getItem(PROFILE_LAST_MODE_KEY) ?? null;
    return (PROFILE_ON_MODES as readonly string[]).includes(v ?? '') ? (v as ProfileOnMode) : null;
  } catch {
    return null;
  }
}

export function storeProfileLastMode(m: ProfileOnMode, store: KV | null = defaultStorage()): void {
  try {
    store?.setItem(PROFILE_LAST_MODE_KEY, m);
  } catch {
    // ohne Speicher gilt beim nächsten Laden „Tage"
  }
}

/** Schlüssel: Zeichnungen sichtbar ('1', Standard) bzw. Magnet an ('1', Standard) – je Gerät. */
export const DRAW_VISIBLE_KEY = 'ofb.drawings.visible';
export const DRAW_MAGNET_KEY = 'ofb.drawings.magnet';

export function loadFlag(key: string, dflt: boolean, store: KV | null = defaultStorage()): boolean {
  try {
    const v = store?.getItem(key) ?? null;
    return v === null ? dflt : v === '1';
  } catch {
    return dflt;
  }
}

export function storeFlag(key: string, on: boolean, store: KV | null = defaultStorage()): void {
  try {
    store?.setItem(key, on ? '1' : '0');
  } catch {
    // ohne Speicher gilt der Standard beim nächsten Laden
  }
}
