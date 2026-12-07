// Konfiguration der Refill-Nachrechnung aus Umgebungsvariablen (Secrets nur aus refill.env auf dem Server).
//   OF_DB_HOST / OF_DB_PORT / OF_DB_NAME       Verbindung
//   OF_REFILL_DB_USER / OF_REFILL_DB_PASSWORD  eigene Rolle of_refill (Pflicht; nie die Admin-Rolle)
//   OF_DATA_DIR                                Wurzel der Rohdateien (raw/binance-vision/…), im Container nur lesend
//   OF_REFILL_WORK_DIR                         beschreibbar: Zwischendateien je Symbol-Tag, nachgeladene ZIPs
//   OF_REFILL_MIN_USDT                         Mindestgröße F je Symbol in USDT, z. B. BTCUSDT:10000,ETHUSDT:5000
//                                              (eingebrannt; bis zur Festlegung nach R0 hier konfigurierbar)
//   OF_REFILL_DOWNLOAD                         1 = fehlende Vision-Tagesdateien laden (mit CHECKSUM), 0 = nie
//   OF_REFILL_PAUSE_MS                         Pause zwischen den Stundenabfragen auf book_diff (Leselast)
//   OF_REFILL_QUIET_FROM / OF_REFILL_QUIET_TO  UTC-Zeitfenster ohne Start (Finalisierung), Standard 07:45–09:30
import type { DbConfig, Env } from '@orderflow/core';

export interface RefillAppConfig {
  db: DbConfig;
  dataDir: string;
  workDir: string;
  minUsdt: Record<string, number>;
  download: boolean;
  pauseMs: number;
  quiet: [number, number];
}

/** Mindestgröße F je Symbol in USDT – Nutzerentscheidung 2026-12-07 (BTC und ETH je 10 000); je Symbol überschreibbar. */
export const DEFAULT_MIN_USDT: Record<string, number> = { BTCUSDT: 10_000, ETHUSDT: 10_000 };

function hhmm(s: string, what: string): number {
  const m = /^(\d{2}):(\d{2})$/.exec(s);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59)
    throw new Error(`${what}: HH:MM erwartet: ${s}`);
  return Number(m[1]) * 60 + Number(m[2]);
}

export function parseMinUsdt(s: string | undefined): Record<string, number> {
  const out = { ...DEFAULT_MIN_USDT };
  if (!s?.trim()) return out;
  for (const part of s.split(',')) {
    const m = /^([A-Z0-9]+):(\d+(?:\.\d+)?)$/.exec(part.trim());
    if (!m) throw new Error(`OF_REFILL_MIN_USDT: SYMBOL:USDT erwartet, nicht "${part}"`);
    const v = Number(m[2]);
    if (!(v > 0 && v <= 10_000_000))
      throw new Error(`OF_REFILL_MIN_USDT: ${m[1]} außerhalb (0, 10 000 000]`);
    out[m[1]!] = v;
  }
  return out;
}

export function parseRefillConfig(env: Env): RefillAppConfig {
  const user = env.OF_REFILL_DB_USER?.trim() || 'of_refill';
  const password = env.OF_REFILL_DB_PASSWORD?.trim();
  if (!password)
    throw new Error('OF_REFILL_DB_PASSWORD fehlt (Passwort der Rolle of_refill, refill.env)');
  const admin = env.OF_DB_USER?.trim() || 'of_admin';
  if (user === admin || user === 'of_admin')
    throw new Error(`OF_REFILL_DB_USER (${user}) darf nicht die Admin-Rolle sein`);
  const port = Number(env.OF_DB_PORT?.trim() || '54320');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('OF_DB_PORT ungültig');
  const database = env.OF_DB_NAME?.trim() || 'orderflow';
  if (!/^[a-z_][a-z0-9_]*$/.test(database)) throw new Error('OF_DB_NAME ungültig');
  const pauseMs = Number(env.OF_REFILL_PAUSE_MS?.trim() || '200');
  if (!Number.isInteger(pauseMs) || pauseMs < 0 || pauseMs > 60_000)
    throw new Error('OF_REFILL_PAUSE_MS in 0…60000');
  return {
    db: { host: env.OF_DB_HOST?.trim() || '127.0.0.1', port, user, password, database },
    dataDir: env.OF_DATA_DIR?.trim() || 'data',
    workDir: env.OF_REFILL_WORK_DIR?.trim() || 'data/refill-work',
    minUsdt: parseMinUsdt(env.OF_REFILL_MIN_USDT),
    download: (env.OF_REFILL_DOWNLOAD?.trim() ?? '1') !== '0',
    pauseMs,
    quiet: [
      hhmm(env.OF_REFILL_QUIET_FROM?.trim() || '07:45', 'OF_REFILL_QUIET_FROM'),
      hhmm(env.OF_REFILL_QUIET_TO?.trim() || '09:30', 'OF_REFILL_QUIET_TO'),
    ],
  };
}

/** Liegt t im Ruhefenster (UTC, Minuten seit Mitternacht, [from, to))? */
export function inQuiet(t: number, q: [number, number]): boolean {
  const m = Math.floor((t % 86_400_000) / 60_000);
  return q[0] <= q[1] ? m >= q[0] && m < q[1] : m >= q[0] || m < q[1];
}
