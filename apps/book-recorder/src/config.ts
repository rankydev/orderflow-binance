// Konfiguration des Orderbuch-Recorders (Umgebungsvariablen; OF_DB_HOST/PORT/NAME wie überall).
//   OF_BOOK_SYMBOLS              Symbole, Komma-getrennt (Standard BTCUSDT,ETHUSDT)
//   OF_BOOK_DB_USER / OF_BOOK_DB_PASSWORD   eigene Rolle of_book (Pflicht; nie die Admin-Rolle)
//   OF_BOOK_DIFF                 Rohdaten book_diff/book_snap schreiben: 1 (Standard) | 0 = ganz aus.
//                                book_1m, liq_event, book_gap hängen nicht davon ab
//   OF_BOOK_DIFF_RETENTION_DAYS  Aufbewahrung der Rohdaten in Tagen (Standard 14, 1…365; beim Start
//                                per of_book_set_retention angewandt, auch bei OF_BOOK_DIFF=0)
//   OF_BOOK_WINDOW_BP            halbe Fensterbreite in Basispunkten (Standard 100 = ±1 %)
//   OF_BOOK_WINDOW_STEP_BP       Fenster wandert ab dieser Abweichung der Mitte (Standard 10 = 0,1 %)
//   OF_BOOK_KEEP_BP              Speicherband des lokalen Buchs (Standard 500 = ±5 %)
//   OF_BOOK_ROW_TICKS            Zeilenhöhe book_1m in Ticks, global „10" oder je Symbol
//                                „BTCUSDT:10,ETHUSDT:10" (Standard 10: BTC 1 USDT, ETH 0,10 USDT)
//   OF_BOOK_BLOCK_MS             Blocklänge book_diff (Standard 10 000)
//   OF_BOOK_SNAPSHOT_MS          periodischer Schnappschuss (Standard 60 000)
//   OF_BOOK_CHECK_MS             Selbstprüfung gegen REST je Symbol (Standard 300 000, 0 = aus)
//   OF_BOOK_EDGE_BP              Rand-Prüfung: zusätzliche Selbstprüfung, sobald die Mitte näher als so viele
//                                Basispunkte am Rand des vollständig bekannten Bereichs liegt (Standard 15,
//                                0 = aus; nur mit OF_BOOK_CHECK_MS > 0). Wirksame Schwelle höchstens
//                                Reichweite des letzten REST-Schnappschusses − OF_BOOK_EDGE_GAIN_BP
//   OF_BOOK_EDGE_GAIN_BP         Mindestgewinn einer Rand-Prüfung in Bp (Standard 10): geprüft wird erst, wenn
//                                der neue Schnappschuss den Abstand um mindestens so viel vergrößern kann
//   OF_BOOK_EDGE_MIN_MS          Mindestabstand zur vorigen Prüfung desselben Symbols (Standard 30 000)
//                                Budget: Rand-Prüfungen nur bis 60, Takt-Prüfungen bis 80 von OF_BOOK_WEIGHT_PER_MIN
//                                (120) – 40 bleiben immer für zwei Synchronisationen frei
//   OF_BOOK_WEIGHT_PER_MIN       eigenes REST-Budget (Standard 120 = 5 % von 2 400)
//   OF_BOOK_IP_WEIGHT_MAX        warten, solange die IP (beide Prozesse) mehr als das verbraucht hat
//                                (Standard 1 200 = 50 %)
//   OF_BOOK_HTTP_PORT / _HOST    Health und Live-Tap (Standard 7702, 127.0.0.1; 0 = aus). Im Container
//                                0.0.0.0 ohne veröffentlichten Port: nur das Compose-Netz (API) erreicht ihn
//   OF_BOOK_LIVE                 Live-Tap GET /live (Etappe B: Liquidationen, Tiefe; Standard 1, 0 = aus)
//   OF_BOOK_LIVE_HZ              Tiefen-Takt je Symbol (Standard 2, 1…10; adaptive Drossel bis 1 Hz)
//   OF_BOOK_LIVE_BP              Tiefe höchstens ±bp um die Mitte (Standard 100 = ±1 %; zusätzlich nur
//                                im vollständig bekannten Bereich)
//   OF_BOOK_LIVE_KBPS            Bandbreitenbudget der Tiefe je Symbol in kB/s (Standard 8)
//   OF_BOOK_LIVE_ROW_TICKS       Zeilenraster der Tiefe in Ticks, global oder je Symbol wie
//                                OF_BOOK_ROW_TICKS (Standard = OF_BOOK_ROW_TICKS)
//   OF_BOOK_DISK_PATH            Pfad für den freien Plattenplatz (Standard /; im Container das
//                                Overlay-Dateisystem = Docker-Platte, auf der auch das DB-Volume liegt)
//   OF_BOOK_DIFF_MIN_FREE_GB     darunter Rohdaten anhalten (Standard 20)
//   OF_BOOK_1M_MIN_FREE_GB       darunter book_1m anhalten (Standard 12)
//   OF_BOOK_LIQ_MIN_FREE_GB      darunter Liquidationen anhalten (Standard 8; alle über der
//                                Spool-Grenze des Trade-Recorders 5 GB und der Monitor-Grenze 10 GB)
//   OF_BOOK_QUEUE_MB             Rückstau-Grenze der Schreib-Warteschlange (Standard 48)
//   OF_BINANCE_WS_PUBLIC / OF_BINANCE_WS_MARKET / OF_BINANCE_REST_BASE   Endpunkte
import { getSymbol, parseConfig, type DbConfig, type SymbolSpec } from '@orderflow/core';
import { DEFAULT_REST_BASE, DEFAULT_WS_MARKET, DEFAULT_WS_PUBLIC } from './binance.ts';

type Env = Record<string, string | undefined>;

export interface BookConfig {
  symbols: SymbolSpec[];
  diffEnabled: boolean;
  retentionDays: number;
  windowBp: number;
  stepBp: number;
  keepBp: number;
  rowTicks: Record<string, number>;
  blockMs: number;
  snapshotMs: number;
  checkMs: number;
  edgeBp: number;
  edgeGainBp: number;
  edgeMinMs: number;
  weightPerMin: number;
  ipWeightMax: number;
  httpPort: number;
  httpHost: string;
  live: boolean;
  liveHz: number;
  liveBp: number;
  liveKbps: number;
  liveRowTicks: Record<string, number>;
  diskPath: string;
  diffMinFreeBytes: number;
  minuteMinFreeBytes: number;
  liqMinFreeBytes: number;
  queueBytes: number;
  wsPublic: string;
  wsMarket: string;
  restBase: string;
}

export function bookDbConfig(env: Env): DbConfig {
  const user = env.OF_BOOK_DB_USER?.trim() || 'of_book';
  const password = env.OF_BOOK_DB_PASSWORD?.trim();
  if (!password)
    throw new Error('OF_BOOK_DB_PASSWORD fehlt (Passwort der Rolle of_book, book.env)');
  if (env.OF_DB_USER?.trim() && user === env.OF_DB_USER.trim() && user !== 'of_book')
    throw new Error(`OF_BOOK_DB_USER (${user}) darf nicht die Admin-Rolle OF_DB_USER sein`);
  return parseConfig({ ...env, OF_DB_USER: user, OF_DB_PASSWORD: password }).db;
}

export function bookConfig(env: Env): BookConfig {
  const num = (k: string, d: number, min = 0, max = Number.MAX_SAFE_INTEGER) => {
    const v = env[k];
    if (v === undefined || v.trim() === '') return d;
    const n = Number(v);
    if (!Number.isFinite(n) || n < min || n > max)
      throw new Error(`${k} muss in ${min}…${max} liegen: "${v}"`);
    return n;
  };
  const flag = (k: string, d: boolean) => {
    const v = env[k]?.trim();
    if (v === undefined || v === '') return d;
    if (v === '1') return true;
    if (v === '0') return false;
    throw new Error(`${k} muss 0 oder 1 sein: "${v}"`);
  };
  const symbols = (env.OF_BOOK_SYMBOLS ?? 'BTCUSDT,ETHUSDT')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
    .map(getSymbol);
  if (!symbols.length) throw new Error('OF_BOOK_SYMBOLS leer');
  const ticksPer = (key: string, def: Record<string, number>): Record<string, number> => {
    const out: Record<string, number> = { ...def };
    const rt = env[key]?.trim();
    if (rt === undefined || rt === '') return out;
    if (/^\d+$/.test(rt)) for (const s of symbols) out[s.name] = Number(rt);
    else
      for (const part of rt.split(',')) {
        const m = /^([A-Z0-9]+):(\d+)$/.exec(part.trim());
        if (!m) throw new Error(`${key} ungültig: "${rt}"`);
        out[m[1]!] = Number(m[2]);
      }
    for (const [k, v] of Object.entries(out))
      if (!Number.isSafeInteger(v) || v < 1 || v > 100_000) throw new Error(`${key} ${k}: ${v}`);
    return out;
  };
  const rowTicks = ticksPer(
    'OF_BOOK_ROW_TICKS',
    Object.fromEntries(symbols.map((s) => [s.name, 10])),
  );
  const windowBp = num('OF_BOOK_WINDOW_BP', 100, 1, 1000);
  const stepBp = num('OF_BOOK_WINDOW_STEP_BP', 10, 0, windowBp - 1);
  const keepBp = num('OF_BOOK_KEEP_BP', 500, windowBp * 2, 5000);
  const weightPerMin = num('OF_BOOK_WEIGHT_PER_MIN', 120, 20, 600);
  const gb = 1024 ** 3;
  return {
    symbols,
    diffEnabled: flag('OF_BOOK_DIFF', true),
    retentionDays: num('OF_BOOK_DIFF_RETENTION_DAYS', 14, 1, 365),
    windowBp,
    stepBp,
    keepBp,
    rowTicks,
    blockMs: num('OF_BOOK_BLOCK_MS', 10_000, 1000, 60_000),
    snapshotMs: num('OF_BOOK_SNAPSHOT_MS', 60_000, 10_000, 3_600_000),
    checkMs: num('OF_BOOK_CHECK_MS', 300_000, 0, 86_400_000),
    edgeBp: num('OF_BOOK_EDGE_BP', 15, 0, 200),
    edgeGainBp: num('OF_BOOK_EDGE_GAIN_BP', 10, 1, 100),
    edgeMinMs: num('OF_BOOK_EDGE_MIN_MS', 30_000, 10_000, 3_600_000),
    weightPerMin,
    ipWeightMax: num('OF_BOOK_IP_WEIGHT_MAX', 1200, 100, 2000),
    httpPort: num('OF_BOOK_HTTP_PORT', 7702, 0, 65535),
    httpHost: env.OF_BOOK_HTTP_HOST?.trim() || '127.0.0.1',
    live: flag('OF_BOOK_LIVE', true),
    liveHz: num('OF_BOOK_LIVE_HZ', 2, 1, 10),
    liveBp: num('OF_BOOK_LIVE_BP', 100, 1, keepBp),
    liveKbps: num('OF_BOOK_LIVE_KBPS', 8, 1, 1024),
    liveRowTicks: ticksPer('OF_BOOK_LIVE_ROW_TICKS', rowTicks),
    diskPath: env.OF_BOOK_DISK_PATH?.trim() || '/',
    diffMinFreeBytes: num('OF_BOOK_DIFF_MIN_FREE_GB', 20, 0, 10_000) * gb,
    minuteMinFreeBytes: num('OF_BOOK_1M_MIN_FREE_GB', 12, 0, 10_000) * gb,
    liqMinFreeBytes: num('OF_BOOK_LIQ_MIN_FREE_GB', 8, 0, 10_000) * gb,
    queueBytes: num('OF_BOOK_QUEUE_MB', 48, 4, 256) * 1024 ** 2,
    wsPublic: env.OF_BINANCE_WS_PUBLIC?.trim() || DEFAULT_WS_PUBLIC,
    wsMarket: env.OF_BINANCE_WS_MARKET?.trim() || DEFAULT_WS_MARKET,
    restBase: env.OF_BINANCE_REST_BASE?.trim() || DEFAULT_REST_BASE,
  };
}
