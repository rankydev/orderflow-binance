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

/** Gemerkte Stats-Höhe (ganze CSS-px, 30…4000) oder null (nichts/ungültig/kein Speicher). */
export function loadStatsHeight(store: KV | null = defaultStorage()): number | null {
  try {
    const v = store?.getItem(STATS_HEIGHT_KEY) ?? null;
    if (v === null || !/^\d{1,4}$/.test(v)) return null;
    const n = Number(v);
    return n >= 30 && n <= 4000 ? n : null;
  } catch {
    return null;
  }
}

export function storeStatsHeight(px: number, store: KV | null = defaultStorage()): void {
  try {
    store?.setItem(STATS_HEIGHT_KEY, String(Math.round(px)));
  } catch {
    // privater Modus / voller Speicher: Höhe gilt dann nur bis zum Neuladen
  }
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
  /** Zeit des letzten Live-Trades (Binance-Ereigniszeit) oder null */
  lastTradeMs: number | null;
  /** Ende der neuesten Live-Minute (ms, exklusiv) oder 0 */
  liveEdgeMs: number;
  /** Ende des letzten geladenen Bars am Datenende (ms, exklusiv) oder 0 */
  lastBarEndMs: number;
}

export interface DataStand {
  /** 'trade': Zeit des letzten Trades (Sekunden); 'minute': Beginn der letzten vollen Minute */
  kind: 'trade' | 'minute';
  ms: number;
}

/**
 * Datenstand der Statuszeile – nie in der Zukunft. Mit Live-Daten der letzte Trade; sonst die letzte
 * volle Minute vor dem frühesten bekannten Ende aus Live-Rand bzw. letztem Bar, dataTo und jetzt
 * (dataTo allein ist tagesgenau, z. B. 29.11. 00:00 UTC schon am 28.11. abends).
 */
export function dataStand(x: DataStandInput): DataStand | null {
  if (!(x.dataToMs > 0)) return null;
  if (x.lastTradeMs !== null && x.lastTradeMs > 0)
    return { kind: 'trade', ms: Math.min(x.lastTradeMs, x.nowMs) };
  let end = Math.min(Math.max(x.dataToMs, x.liveEdgeMs), x.nowMs);
  if (x.liveEdgeMs > 0) end = Math.min(end, x.liveEdgeMs);
  else if (x.lastBarEndMs > 0) end = Math.min(end, x.lastBarEndMs);
  return { kind: 'minute', ms: Math.floor(end / 60_000) * 60_000 - 60_000 };
}

/** Text des Datenstands: „letzter Trade 20:22:13 UTC+1" bzw. „Daten bis 2026-11-28 20:21 UTC+1". */
export function fmtDataStand(d: DataStand, zone: Zone): string {
  const z = zoneLabel(d.ms, zone);
  if (d.kind === 'minute') return `Daten bis ${formatDateTime(d.ms, zone)} ${z}`;
  const s = String(Math.floor(d.ms / 1000) % 60).padStart(2, '0');
  return `letzter Trade ${formatDateTime(d.ms, zone).slice(11)}:${s} ${z}`;
}
