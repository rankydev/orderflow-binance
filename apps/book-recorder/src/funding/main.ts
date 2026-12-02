// funding-recorder (Setup-Labor LAB-1, KONZEPT-DAILY-BIAS §7.3) – eigener kleiner Prozess, getrennt
// von Book- und oi-recorder (teilt nur Code: BookWeightBudget, DB-Bibliothek, Rolle of_oi):
//   node apps/book-recorder/src/main.ts funding-run     Dauerbetrieb
//   node apps/book-recorder/src/main.ts funding-sync [--db] [--symbol S]
//        einmal nachholen: ohne --db nur REST lesen und berichten (Probelauf), mit --db einfügen
// Konfiguration (Umgebung; OF_DB_HOST/PORT/NAME wie überall):
//   OF_FUNDING              0 (Standard) | 1. 0 = untätig: kein REST, keine DB-Zugriffe, Health 200 mit
//                           enabled:false (kein Neustart-Kreislauf). Nur funding-run.
//   OF_FUNDING_SYMBOLS      Standard BTCUSDT,ETHUSDT
//   OF_OI_DB_USER / OF_OI_DB_PASSWORD   Rolle of_oi (Pflicht für DB-Zugriffe; nie die Admin-Rolle)
//   OF_FUNDING_OFFSET_S     Durchgang so viele Sekunden nach jeder vollen Stunde (Standard 120)
//   OF_FUNDING_RETRIES / OF_FUNDING_RETRY_S   Wiederholungen, solange ein fälliger Satz fehlt (3 × 60 s)
//   OF_FUNDING_REQ_PER_MIN  eigenes Anfrage-Budget (Standard 10; Binance: 500 / 5 min je IP)
//   OF_FUNDING_MAX_AGE_S    Health ungesund, wenn der jüngste Satz älter ist (Standard 36 000 = 10 h)
//   OF_FUNDING_HTTP_PORT / _HOST   Health (Standard 7704 auf 127.0.0.1; 0 = aus)
//   OF_FUNDING_HEALTH_FILE  Herzschlag-Datei für den Docker-Healthcheck (Standard aus)
//   OF_BINANCE_REST_BASE    Standard https://fapi.binance.com
// Logs: eine JSON-Zeile je Ereignis (keine Secrets). SIGTERM/SIGINT: Abruf abbrechen, Exit 0.
import { fundingGaps, getSymbol, parseDay, type DbConfig, type SymbolSpec } from '@orderflow/core';
import { rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { parseArgs } from 'node:util';
import { BookWeightBudget, DEFAULT_REST_BASE } from '../binance.ts';
import { oiDbConfig } from '../oi/main.ts';
import { completeRows, FundingPoller } from './poller.ts';
import { FundingRest } from './rest.ts';
import { FundingStore } from './store.ts';

type Env = Record<string, string | undefined>;

export interface FundingConfig {
  enabled: boolean;
  symbols: SymbolSpec[];
  offsetMs: number;
  retries: number;
  retryMs: number;
  reqPerMin: number;
  maxAgeMs: number;
  httpPort: number;
  httpHost: string;
  healthFile: string;
  restBase: string;
}

export function fundingConfig(env: Env): FundingConfig {
  const num = (k: string, d: number, min: number, max: number) => {
    const v = env[k];
    if (v === undefined || v.trim() === '') return d;
    const n = Number(v);
    if (!Number.isFinite(n) || n < min || n > max)
      throw new Error(`${k} muss in ${min}…${max} liegen: "${v}"`);
    return n;
  };
  const f = env.OF_FUNDING?.trim();
  if (f !== undefined && f !== '' && f !== '0' && f !== '1')
    throw new Error(`OF_FUNDING muss 0 oder 1 sein: "${f}"`);
  const symbols = (env.OF_FUNDING_SYMBOLS ?? 'BTCUSDT,ETHUSDT')
    .split(',')
    .map((x) => x.trim())
    .filter((x, i, a) => x && a.indexOf(x) === i)
    .map(getSymbol);
  if (!symbols.length) throw new Error('OF_FUNDING_SYMBOLS leer');
  return {
    enabled: f === '1',
    symbols,
    offsetMs: num('OF_FUNDING_OFFSET_S', 120, 5, 1800) * 1000,
    retries: num('OF_FUNDING_RETRIES', 3, 0, 10),
    retryMs: num('OF_FUNDING_RETRY_S', 60, 5, 600) * 1000,
    reqPerMin: num('OF_FUNDING_REQ_PER_MIN', 10, 1, 60),
    maxAgeMs: num('OF_FUNDING_MAX_AGE_S', 36_000, 3_600, 7 * 86_400) * 1000,
    httpPort: num('OF_FUNDING_HTTP_PORT', 7704, 0, 65535),
    httpHost: env.OF_FUNDING_HTTP_HOST?.trim() || '127.0.0.1',
    healthFile: env.OF_FUNDING_HEALTH_FILE?.trim() || '',
    restBase: env.OF_BINANCE_REST_BASE?.trim() || DEFAULT_REST_BASE,
  };
}

export function fundingLog(msg: string, fields: Record<string, unknown> = {}): void {
  console.log(
    JSON.stringify({ t: new Date().toISOString(), c: 'funding-recorder', msg, ...fields }),
  );
}

function beat(file: string, healthy: boolean): void {
  if (!file) return;
  try {
    if (healthy) writeFileSync(file, JSON.stringify({ t: new Date().toISOString() }));
    else rmSync(file, { force: true });
  } catch (e) {
    fundingLog('health file error', { error: e instanceof Error ? e.message : String(e) });
  }
}

async function openStore(db: DbConfig, symbols: SymbolSpec[]): Promise<FundingStore> {
  const store = new FundingStore(db);
  const elevated = await store.elevatedRole();
  if (elevated)
    throw new Error(
      `funding-recorder verweigert den Start mit erhöhten Rechten: ${elevated} (of_oi verwenden)`,
    );
  await store.checkSymbols(symbols);
  return store;
}

export async function runFunding(env: Env = process.env): Promise<number> {
  const cfg = fundingConfig(env);
  const t0 = Date.now();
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
  const doBeat = () => beat(cfg.healthFile, health().healthy);
  const beatTimer = setInterval(doBeat, 30_000);
  doBeat();
  if (!cfg.enabled) {
    fundingLog('disabled (OF_FUNDING≠1): idle, no REST, no DB access');
    const sig = await stopped;
    fundingLog('shutdown', { signal: sig });
    clearInterval(beatTimer);
    server?.close();
    return 0;
  }
  const store = await openStore(oiDbConfig(env), cfg.symbols);
  const rest = new FundingRest(cfg.restBase, new BookWeightBudget(cfg.reqPerMin, 2400));
  const poller = new FundingPoller({
    symbols: cfg.symbols,
    rest,
    sink: store,
    offsetMs: cfg.offsetMs,
    retries: cfg.retries,
    retryMs: cfg.retryMs,
    maxAgeMs: cfg.maxAgeMs,
    log: fundingLog,
  });
  health = () => ({
    ...poller.health(),
    enabled: true,
    uptimeS: Math.round((Date.now() - t0) / 1000),
    cycles: poller.cycles,
    rest: { requests: rest.requests, errors: rest.errors, rateLimited: rest.rateLimited },
    db: { connects: store.connects },
    rssMb: Math.round(process.memoryUsage().rss / 1048576),
  });
  fundingLog('start', {
    symbols: cfg.symbols.map((s) => s.name),
    offsetS: cfg.offsetMs / 1000,
    retries: cfg.retries,
    reqPerMin: cfg.reqPerMin,
  });
  const loop = poller.start();
  const stats = setInterval(() => fundingLog('stats', health()), 3_600_000);
  const why = await Promise.race([stopped, loop.then(() => 'loop-end')]);
  clearInterval(stats);
  clearInterval(beatTimer);
  if (cfg.healthFile) rmSync(cfg.healthFile, { force: true });
  fundingLog('shutdown', { signal: why });
  await poller.stop();
  server?.close();
  fundingLog('stopped', health());
  return 0;
}

/**
 * Einmal nachholen. Ohne --db: REST ab dataFrom (bzw. --from) lesen, Zahl und Lücken berichten,
 * nichts schreiben. Mit --db: ein Durchgang des Pollers ohne Wiederholungen (Rolle of_oi).
 */
export async function runFundingSync(argv: string[], env: Env = process.env): Promise<number> {
  const { values: v } = parseArgs({
    args: argv,
    options: {
      symbol: { type: 'string', multiple: true },
      db: { type: 'boolean' },
      from: { type: 'string' },
    },
    strict: true,
  });
  const cfg = fundingConfig(env);
  const symbols = v.symbol?.length ? v.symbol.map(getSymbol) : cfg.symbols;
  const rest = new FundingRest(cfg.restBase, new BookWeightBudget(cfg.reqPerMin, 2400));
  if (!v.db) {
    for (const spec of symbols) {
      const from = parseDay(v.from ?? spec.dataFrom) * 86_400_000 - 1_800_000;
      const rows = completeRows(await rest.range(spec, from, Date.now()), null);
      const gaps = fundingGaps(rows);
      console.log(
        `FUNDING-SYNC ${JSON.stringify({ mode: 'dry-run', symbol: spec.name, rows: rows.length, first: rows[0] && new Date(rows[0].ts).toISOString(), last: rows.length ? new Date(rows[rows.length - 1]!.ts).toISOString() : null, intervals: [...new Set(rows.map((r) => r.intervalH))], gaps: gaps.length, requests: rest.requests })}`,
      );
    }
    return 0;
  }
  if (v.from) throw new Error('--from nur ohne --db (mit --db gilt der gespeicherte Stand)');
  const store = await openStore(oiDbConfig(env), symbols);
  const poller = new FundingPoller({
    symbols,
    rest,
    sink: store,
    offsetMs: cfg.offsetMs,
    retries: 0,
    retryMs: cfg.retryMs,
    maxAgeMs: cfg.maxAgeMs,
    log: fundingLog,
  });
  await poller.cycle(0);
  const h = poller.health();
  console.log(`FUNDING-SYNC ${JSON.stringify({ mode: 'db', ...h })}`);
  const errors = [...poller.state.values()].reduce((a, s) => a + s.errors, 0);
  return errors ? 1 : 0;
}
