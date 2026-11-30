// oi-recorder (Etappe B2a, KONZEPT §13.12) – eigener kleiner Prozess/Container, getrennt vom
// Book-Recorder-Prozess (teilt nur Code: BookWeightBudget, DB-Bibliothek):
//   node apps/book-recorder/src/main.ts oi-run
// Konfiguration (Umgebung; OF_DB_HOST/PORT/NAME wie überall):
//   OF_OI                 1 (Standard) | 0 = Abschalt-Schalter: Prozess bleibt untätig am Leben (kein REST,
//                         keine DB-Schreibzugriffe; Health 200 mit enabled:false) – kein Neustart-Kreislauf
//   OF_OI_SYMBOLS         Standard BTCUSDT,ETHUSDT
//   OF_OI_DB_USER / OF_OI_DB_PASSWORD   Rolle of_oi (Pflicht; nie die Admin-Rolle)
//   OF_OI_OFFSET_S        Abruf so viele Sekunden nach jeder 5-Minuten-Grenze (Standard 60, gemessen §13.12)
//   OF_OI_RETRIES / OF_OI_RETRY_S   Wiederholungen, solange der Punkt fehlt (Standard 3 × 45 s)
//   OF_OI_REQ_PER_MIN     eigenes Anfrage-Budget (Standard 20; Binance erlaubt 1 000 / 5 min je IP)
//   OF_OI_IP_WEIGHT_MAX   warten, solange X-MBX-USED-WEIGHT-1M der IP darüber liegt (Standard 1 200; der
//                         Endpunkt liefert den Header heute nicht)
//   OF_OI_MAX_AGE_S       Health ungesund, wenn der jüngste Punkt älter ist (Standard 900)
//   OF_OI_HTTP_PORT / _HOST   Health (Standard 7703 auf 127.0.0.1 – nur im Container; 0 = aus)
//   OF_OI_HEALTH_FILE     Herzschlag-Datei (Standard aus): alle 30 s geschrieben, solange gesund, sonst
//                         gelöscht – für den Docker-Healthcheck ohne zweiten Node-Prozess (128–192 MB Limit)
//   OF_BINANCE_REST_BASE  Standard https://fapi.binance.com
// Logs: eine JSON-Zeile je Ereignis (keine Secrets). SIGTERM/SIGINT: laufenden Abruf abbrechen,
// Verbindung schließen (Lock frei), Exit 0.
import { getSymbol, parseConfig, type DbConfig, type SymbolSpec } from '@orderflow/core';
import { rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { BookWeightBudget, DEFAULT_REST_BASE } from '../binance.ts';
import { OiPoller } from './poller.ts';
import { OiRest } from './rest.ts';
import { OiStore } from './store.ts';

type Env = Record<string, string | undefined>;

export interface OiConfig {
  enabled: boolean;
  symbols: SymbolSpec[];
  offsetMs: number;
  retries: number;
  retryMs: number;
  reqPerMin: number;
  ipWeightMax: number;
  maxAgeMs: number;
  httpPort: number;
  httpHost: string;
  healthFile: string;
  restBase: string;
}

export function oiConfig(env: Env): OiConfig {
  const num = (k: string, d: number, min: number, max: number) => {
    const v = env[k];
    if (v === undefined || v.trim() === '') return d;
    const n = Number(v);
    if (!Number.isFinite(n) || n < min || n > max)
      throw new Error(`${k} muss in ${min}…${max} liegen: "${v}"`);
    return n;
  };
  const f = env.OF_OI?.trim();
  if (f !== undefined && f !== '' && f !== '0' && f !== '1')
    throw new Error(`OF_OI muss 0 oder 1 sein: "${f}"`);
  const symbols = (env.OF_OI_SYMBOLS ?? 'BTCUSDT,ETHUSDT')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
    .map(getSymbol);
  if (!symbols.length) throw new Error('OF_OI_SYMBOLS leer');
  return {
    enabled: f !== '0',
    symbols,
    offsetMs: num('OF_OI_OFFSET_S', 60, 5, 280) * 1000,
    retries: num('OF_OI_RETRIES', 3, 0, 5),
    retryMs: num('OF_OI_RETRY_S', 45, 5, 120) * 1000,
    reqPerMin: num('OF_OI_REQ_PER_MIN', 20, 2, 100),
    ipWeightMax: num('OF_OI_IP_WEIGHT_MAX', 1200, 100, 2000),
    maxAgeMs: num('OF_OI_MAX_AGE_S', 900, 300, 86_400) * 1000,
    httpPort: num('OF_OI_HTTP_PORT', 7703, 0, 65535),
    httpHost: env.OF_OI_HTTP_HOST?.trim() || '127.0.0.1',
    healthFile: env.OF_OI_HEALTH_FILE?.trim() || '',
    restBase: env.OF_BINANCE_REST_BASE?.trim() || DEFAULT_REST_BASE,
  };
}

export function oiDbConfig(env: Env): DbConfig {
  const user = env.OF_OI_DB_USER?.trim() || 'of_oi';
  const password = env.OF_OI_DB_PASSWORD?.trim();
  if (!password) throw new Error('OF_OI_DB_PASSWORD fehlt (Passwort der Rolle of_oi, oi.env)');
  if (env.OF_DB_USER?.trim() && user === env.OF_DB_USER.trim() && user !== 'of_oi')
    throw new Error(`OF_OI_DB_USER (${user}) darf nicht die Admin-Rolle OF_DB_USER sein`);
  return parseConfig({ ...env, OF_DB_USER: user, OF_DB_PASSWORD: password }).db;
}

/**
 * Herzschlag-Datei für den Docker-Healthcheck: schreiben, solange gesund, sonst löschen (leerer Pfad =
 * aus). Fehler werden geloggt, nie geworfen.
 */
export function heartbeat(
  file: string,
  healthy: () => boolean,
  now: () => Date = () => new Date(),
): void {
  if (!file) return;
  try {
    if (healthy()) writeFileSync(file, JSON.stringify({ t: now().toISOString() }));
    else rmSync(file, { force: true });
  } catch (e) {
    oiLog('health file error', { error: e instanceof Error ? e.message : String(e) });
  }
}

export function oiLog(msg: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ t: new Date().toISOString(), c: 'oi-recorder', msg, ...fields }));
}

export async function runOi(env: Env = process.env): Promise<number> {
  const cfg = oiConfig(env);
  const t0 = Date.now();
  // vor dem ersten Stand: deaktiviert = gesund (untätig), sonst „startet" (ungesund)
  let health: () => { healthy: boolean } & Record<string, unknown> = () =>
    cfg.enabled
      ? { healthy: false, enabled: true, reasons: ['startet'] }
      : { healthy: true, enabled: false };
  const server =
    cfg.httpPort > 0
      ? createServer((req, res) => {
          if (req.url === '/health') {
            const h = health();
            res.writeHead(h.healthy ? 200 : 503, { 'content-type': 'application/json' });
            res.end(JSON.stringify(h));
          } else res.writeHead(404).end();
        }).listen(cfg.httpPort, cfg.httpHost)
      : null;
  const stopped = new Promise<string>((resolve) => {
    process.once('SIGINT', () => resolve('SIGINT'));
    process.once('SIGTERM', () => resolve('SIGTERM'));
  });
  const mem = () => ({
    rssMb: Math.round(process.memoryUsage().rss / 1048576),
    heapUsedMb: Math.round(process.memoryUsage().heapUsed / 1048576),
  });
  const beat = () => heartbeat(cfg.healthFile, () => health().healthy);
  const beatTimer = setInterval(beat, 30_000);
  beat();
  if (!cfg.enabled) {
    oiLog('disabled (OF_OI=0): idle, no REST, no DB writes');
    const sig = await stopped;
    oiLog('shutdown', { signal: sig });
    clearInterval(beatTimer);
    server?.close();
    return 0;
  }
  const store = new OiStore(oiDbConfig(env));
  await store.open();
  try {
    const elevated = await store.elevatedRole();
    if (elevated)
      throw new Error(
        `oi-recorder verweigert den Start mit erhöhten Rechten: ${elevated} (of_oi verwenden)`,
      );
    for (const s of cfg.symbols) await store.checkSymbol(s);
  } catch (e) {
    await store.close();
    throw e;
  }
  const rest = new OiRest(cfg.restBase, new BookWeightBudget(cfg.reqPerMin, cfg.ipWeightMax));
  const poller = new OiPoller({
    symbols: cfg.symbols,
    rest,
    sink: store,
    offsetMs: cfg.offsetMs,
    retries: cfg.retries,
    retryMs: cfg.retryMs,
    maxAgeMs: cfg.maxAgeMs,
    log: oiLog,
  });
  await poller.init();
  const archive: Record<string, string | null> = {};
  for (const s of cfg.symbols) archive[s.name] = await store.archiveUntil(s.symId);
  health = () => {
    const h = poller.health();
    return {
      ...h,
      enabled: true,
      uptimeS: Math.round((Date.now() - t0) / 1000),
      cycles: poller.cycles,
      archiveUntil: archive,
      rest: {
        requests: rest.requests,
        errors: rest.errors,
        rateLimited: rest.rateLimited,
        zeroDropped: rest.zeroDropped,
        lastUsedWeight: rest.lastUsedWeight,
        ownUsedLastMin: rest.budget.used(),
      },
      db: { reconnects: store.reconnects },
      ...mem(),
    };
  };
  oiLog('start', {
    symbols: cfg.symbols.map((s) => s.name),
    offsetS: cfg.offsetMs / 1000,
    retries: cfg.retries,
    retryS: cfg.retryMs / 1000,
    reqPerMin: cfg.reqPerMin,
    last: Object.fromEntries(
      [...poller.state].map(([k, v]) => [k, v.last && new Date(v.last).toISOString()]),
    ),
    archiveUntil: archive,
  });
  const loop = poller.start();
  const stats = setInterval(() => oiLog('stats', health()), 300_000);
  const why = await Promise.race([stopped, loop.then(() => 'loop-end')]);
  clearInterval(stats);
  clearInterval(beatTimer);
  if (cfg.healthFile) rmSync(cfg.healthFile, { force: true });
  oiLog('shutdown', { signal: why });
  await poller.stop();
  await store.close();
  server?.close();
  oiLog('stopped', health());
  return poller.fatal ? 1 : 0;
}
