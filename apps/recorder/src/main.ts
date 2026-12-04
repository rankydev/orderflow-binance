// Recorder-Daemon (KONZEPT §2.1, §2.5, §4.2, §4.3). Aufruf aus dem Repo-Wurzelverzeichnis:
//   node --env-file-if-exists=.env apps/recorder/src/main.ts run
//   node --env-file-if-exists=.env apps/recorder/src/main.ts replay --symbol BTCUSDT --day 2026-11-21 [--db --db-name orderflow_test_x]
// Konfiguration über Umgebungsvariablen (OF_DB_* wie überall, dazu):
//   OF_RECORDER_SYMBOLS      Symbole, Komma-getrennt (Standard BTCUSDT,ETHUSDT)
//   OF_SPOOL_DIR             Spool-Verzeichnis (Standard <OF_DATA_DIR>/live, §3.1)
//   OF_SPOOL_KEEP_DAYS       Spool-Tage behalten, gezählt ab heute, unabhängig von der Finalisierung (Standard 7)
//   OF_SPOOL_MIN_FREE_GB     darunter: Spoolen gestoppt (DB-Schreiben läuft weiter), Health unhealthy (Standard 5)
//   OF_RAW_KEEP_DAYS         >0: geladene Tagesdateien finaler Tage älter als so viele Tage löschen
//                            (VPS 14, §2.3; Mac 0 = nie, dort ist das Archiv die Quelle der Wahrheit).
//                            Verlangt die Marker-Datei <OF_DATA_DIR>/raw/binance-vision/.of-recorder-raw-cache
//                            und keine Monatsdateien dort; sonst startet der Recorder nicht.
//   OF_REST_WEIGHT_PER_MIN   eigenes REST-Gewichtsbudget (Standard 1200 = 50 % von 2400, §4.2)
//   OF_BINANCE_WS_BASE / OF_BINANCE_REST_BASE   Endpunkte (Standard Binance USDⓈ-M, /market)
//   OF_RECORDER_HTTP_PORT    Health-/Ereignis-Port (Standard 7701, 0 = aus)
//   OF_RECORDER_HTTP_HOST    Bind-Adresse (Standard 127.0.0.1; im Container 0.0.0.0 nur ohne Host-Port)
//   OF_RECORDER_DB_USER / OF_RECORDER_DB_PASSWORD   eigene Rolle (Pflicht; OF_DB_* nur Host/Port/Name)
//   OF_RECORDER_FINALISE     tägliche Finalisierung (Standard 1); läuft in einem Kindprozess
//   OF_FINALISE_HEAP_MB      Heap-Grenze (Old Space) des Finalisierungs-Kindprozesses in MB (Standard 512,
//                            64…4096); Überschreiten beendet nur das Kind, nicht den Recorder. Begrenzt
//                            NICHT den RSS des Kindes (Typed Arrays/ZIP-Puffer, BTC 03.12. ≈ 0,3–0,5 GB)
//   OF_FINALISE_TIMEOUT_MIN  Zeitlimit eines Finalisierungsversuchs in min (Standard 90, 1…1440);
//                            danach SIGKILL des Kindes, zählt als Fehlschlag
//   OF_LIVE                  Live-Tap GET /live (KONZEPT §5.7, Etappe 1; Standard 1, 0 = aus)
//   OF_LIVE_HZ               Durchgänge der Live-Tap je Sekunde (Standard 4, 1…20)
//
// Betrieb (Review-Hinweise):
//  - Speicher: Recorder ≈ 0,2–0,35 GB (gemessen, Nachholen zweier Symbole). Die Finalisierung
//    importiert einen ganzen Tag in einem Kindprozess (eigene Heap-Grenze OF_FINALISE_HEAP_MB);
//    gemessen BTC 2026-12-03 (10,1 Mio. aggTrades, 2 Mio. fp_1m-Zeilen): Heap ≈ 80 MB, RSS ≈ 0,56 GB
//    (vor dem Fix 2026-12-04: Heap ≈ 1,05 GB → Neustartschleife). Fehlgeschlagene Versuche werden
//    mit wachsendem Abstand (15 min … 6 h) wiederholt, auch über Neustarts (.finalise-state.json im
//    Spool-Verzeichnis); Health: finaliseAlert / finaliseFailures.
//  - Watchdog: WATCHDOG=1 nur bei Trades jünger als 30 s; bei einem Binance-Ausfall startet systemd
//    den Recorder daher wiederholt neu (gewollt, §2.5). Ein Neustart ist billig: Spool-Wiedergabe
//    (abgeschnittene Frames werden gekürzt) + REST ab der letzten ID.
//  - Ruhiger Markt: nur dann entscheidet die lokale Uhr den Minutenabschluss (nach einer REST-Probe);
//    die Uhr muss per NTP stimmen. Health zeigt eventLagMs (Uhr − Ereigniszeit E der letzten
//    Nachricht); dauerhaft > 3 000 ms → Uhr prüfen.
//  - Nachverdichtung bei der Finalisierung (Importer, Review W3): je teilweise komprimiertem Chunk
//    bis zu 10 Sperrversuche à 500 ms mit Pausen 1, 2, 3, 4, 5, 5, 5, 5, 5 s → schlimmstenfalls
//    ≈ 40 s je Chunk, während der Importer-Advisory-Lock die ganze Zeit gehalten wird (ein paralleler
//    Importer-Lauf wartet bzw. bricht mit „lock_busy" ab). Gelingt die Sperre nicht, bleibt der Chunk
//    teilweise (lesbar, konsistent) und der nächste schreibende Lauf versucht es erneut.
//  - Health/ingest_status: hotCompressedChunks (offene Chunks im Columnstore – nie normal, sofort
//    Alarm; Abhilfe: importer repair-open-chunks), partialChunks, partialChunkOldestAgeMs (Alter seit
//    erster Beobachtung, über Neustarts in details.partialChunkFirstSeen gehalten),
//    partialChunkAlert/-Reason (> 1 h,
//    oder teilweise Chunks bei mehr als einem Tag Finalisierungsrückstand); postCommitErrors /
//    lastPostCommitError {source: conversion|settle|cascade|close|other}: Tag ist final, aber danach
//    schlug etwas fehl (Konvertierung, Randminute des Vortags, Kaskade, close-Durchlauf)
//    (z. B. fehlende Migration 0014 oder Rechte) – nie normal, immer prüfen.
import {
  DAY_MS,
  dayIndex,
  formatDay,
  getSymbol,
  parseConfig,
  parseDay,
  type DbConfig,
} from '@orderflow/core';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { EventHub } from './events.ts';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { BinanceRest, DEFAULT_REST_BASE, DEFAULT_WS_BASE, WeightBudget } from './binance.ts';
import { failureBackoffMs, finaliseDue } from './finaliseloop.ts';
import { FinaliseState } from './finalisestate.ts';
import {
  FINALISE_HEAP_MB_DEFAULT,
  FINALISE_TIMEOUT_MIN_DEFAULT,
  finaliseIsolated,
  settleWithin,
} from './finaliseproc.ts';
import { PartialChunkTracker, type PartialChunkState } from './partialchunks.ts';
import { LiveWriter } from './livewriter.ts';
import { LIVE_HZ_DEFAULT, LiveTap } from './livetap.ts';
import { Recorder } from './recorder.ts';
import { replayDay } from './replay.ts';
import { assertRawPrunable, freeBytes, pruneRaw } from './spool.ts';
import type { SocketLike } from './ws.ts';

type Env = Record<string, string | undefined>;

export interface RecorderConfig {
  symbols: string[];
  spoolDir: string;
  dataDir: string;
  keepDays: number;
  minFreeBytes: number;
  rawKeepDays: number;
  weightPerMin: number;
  wsBase: string;
  restBase: string;
  httpPort: number;
  httpHost: string;
  finalise: boolean;
  /** Heap-Grenze des Finalisierungs-Kindprozesses (MB). */
  finaliseHeapMb: number;
  /** Zeitlimit eines Finalisierungsversuchs (ms). */
  finaliseTimeoutMs: number;
  /** Live-Tap an (GET /live). */
  live: boolean;
  liveHz: number;
}

/**
 * Datenbankzugang des Recorders (wie die API, apps/api/src/config.ts): eigene Rolle aus
 * OF_RECORDER_DB_USER (Standard of_recorder) und OF_RECORDER_DB_PASSWORD; Host, Port, Datenbank aus
 * OF_DB_*. Admin-Zugangsdaten werden nie übernommen – der Recorder-Dienst braucht db.env nicht.
 */
export function recorderDbConfig(env: Env): DbConfig {
  const user = env.OF_RECORDER_DB_USER?.trim() || 'of_recorder';
  const password = env.OF_RECORDER_DB_PASSWORD?.trim();
  if (!password)
    throw new Error('OF_RECORDER_DB_PASSWORD fehlt (Passwort der Rolle of_recorder, recorder.env)');
  if (env.OF_DB_USER?.trim() && user === env.OF_DB_USER.trim() && user !== 'of_recorder')
    throw new Error(`OF_RECORDER_DB_USER (${user}) darf nicht die Admin-Rolle OF_DB_USER sein`);
  return parseConfig({ ...env, OF_DB_USER: user, OF_DB_PASSWORD: password }).db;
}

export function recorderConfig(env: Env): RecorderConfig {
  const dataDir = env.OF_DATA_DIR ?? 'data';
  const num = (k: string, d: number) => {
    const v = env[k];
    if (v === undefined || v === '') return d;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) throw new Error(`${k} ist keine nichtnegative Zahl: "${v}"`);
    return n;
  };
  const symbols = (env.OF_RECORDER_SYMBOLS ?? 'BTCUSDT,ETHUSDT')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
  for (const s of symbols) getSymbol(s);
  const weightPerMin = num('OF_REST_WEIGHT_PER_MIN', 1200);
  const liveHz = num('OF_LIVE_HZ', LIVE_HZ_DEFAULT);
  if (liveHz < 1 || liveHz > 20) throw new Error('OF_LIVE_HZ muss in 1…20 liegen');
  const finaliseHeapMb = num('OF_FINALISE_HEAP_MB', FINALISE_HEAP_MB_DEFAULT);
  if (!Number.isInteger(finaliseHeapMb) || finaliseHeapMb < 64 || finaliseHeapMb > 4096)
    throw new Error('OF_FINALISE_HEAP_MB muss eine ganze Zahl in 64…4096 sein');
  const finaliseTimeoutMin = num('OF_FINALISE_TIMEOUT_MIN', FINALISE_TIMEOUT_MIN_DEFAULT);
  if (!Number.isFinite(finaliseTimeoutMin) || finaliseTimeoutMin < 1 || finaliseTimeoutMin > 1440)
    throw new Error('OF_FINALISE_TIMEOUT_MIN muss in 1…1440 liegen');
  if (weightPerMin > 2400) throw new Error('OF_REST_WEIGHT_PER_MIN über dem IP-Limit 2400');
  return {
    symbols,
    dataDir,
    spoolDir: env.OF_SPOOL_DIR ?? join(dataDir, 'live'),
    keepDays: num('OF_SPOOL_KEEP_DAYS', 7),
    minFreeBytes: num('OF_SPOOL_MIN_FREE_GB', 5) * 1024 ** 3,
    rawKeepDays: num('OF_RAW_KEEP_DAYS', 0),
    weightPerMin,
    wsBase: env.OF_BINANCE_WS_BASE ?? DEFAULT_WS_BASE,
    restBase: env.OF_BINANCE_REST_BASE ?? DEFAULT_REST_BASE,
    httpPort: num('OF_RECORDER_HTTP_PORT', 7701),
    // Health/Ereignisse: Standard Loopback. Im Container ggf. 0.0.0.0 (nur Compose-Netz), den Port
    // aber nie auf dem Host veröffentlichen.
    httpHost: env.OF_RECORDER_HTTP_HOST?.trim() || '127.0.0.1',
    finalise: (env.OF_RECORDER_FINALISE ?? '1') !== '0',
    finaliseHeapMb,
    finaliseTimeoutMs: Math.round(finaliseTimeoutMin * 60_000),
    live: (env.OF_LIVE ?? '1') !== '0',
    liveHz,
  };
}

/** Strukturierte Logzeile (JSON, eine Zeile, keine Secrets). */
export function logLine(msg: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ t: new Date().toISOString(), c: 'recorder', msg, ...fields }));
}

/** systemd sd_notify über `systemd-notify` (NotifyAccess=all nötig); ohne NOTIFY_SOCKET ein No-op. */
export function sdNotify(state: string): void {
  if (!process.env.NOTIFY_SOCKET) return;
  execFile('systemd-notify', [`--pid=${process.pid}`, state], () => {});
}

async function run(): Promise<number> {
  const cfg = recorderConfig(process.env);
  if (cfg.rawKeepDays > 0) assertRawPrunable(cfg.dataDir); // vor dem Start, nicht erst nach Tagen
  const db = recorderDbConfig(process.env);
  const writer = new LiveWriter(db, (s) => logLine(s));
  await writer.open();
  {
    const elevated = await writer.elevatedRole();
    if (elevated) {
      await writer.close();
      throw new Error(
        `Recorder verweigert den Start mit erhöhten Rechten: ${elevated} (of_recorder verwenden)`,
      );
    }
  }
  // Review S2: Symbolzeilen sicherstellen und Einheiten prüfen, bevor geschrieben wird
  for (const name of cfg.symbols) {
    try {
      await writer.checkSymbol(getSymbol(name));
    } catch (e) {
      await writer.close();
      throw e;
    }
  }
  // Review H2a – Start-Prüfung: offene Chunks im Columnstore (dürfen seit 0015 nie vorkommen).
  // Der Recorder startet trotzdem, meldet aber sofort Alarm und bleibt unhealthy, bis
  // `importer repair-open-chunks` gelaufen ist: Live-Daten jenseits des REST-Fensters (48 h) wären
  // bei einer Startverweigerung unwiederbringlich verloren, das Schreiben in einen komprimierten
  // Chunk ist dagegen korrekt (nur teilweise komprimiert) und durch die Reparatur behebbar.
  {
    const hot = await writer.hotCompressedChunks();
    if (hot.length > 0)
      logLine('PREFLIGHT ALERT: open chunks in columnstore, run importer repair-open-chunks', {
        chunks: hot,
      });
  }
  const rest = new BinanceRest(cfg.restBase, new WeightBudget(cfg.weightPerMin), getSymbol);
  const events = new EventHub();
  // Live-Tap (§5.7): nur lesend; Fehler bleiben in der Tap (Zähler in /health)
  let tap: LiveTap | null = null;
  const rec = new Recorder({
    symbols: cfg.symbols,
    wsUrl: cfg.wsBase,
    socketFactory: (url) => new WebSocket(url) as unknown as SocketLike,
    rest,
    sink: writer,
    spoolDir: cfg.spoolDir,
    log: logLine,
    freeBytes: () => freeBytes(cfg.spoolDir),
    minFreeBytes: cfg.minFreeBytes,
    spoolKeepDays: cfg.keepDays,
    onMinuteCommitted: (symbol, ms) => {
      // lokaler Ereignis-Feed für die API (§4.2 „Minute M committed")
      events.minute(symbol, ms);
      tap?.commit(symbol, ms);
    },
  });
  await rec.start();
  if (cfg.live) {
    tap = new LiveTap(rec, { hz: cfg.liveHz, log: logLine });
    tap.start();
  }
  let lastFinalised: Record<string, string | null> = {};
  let rawPrunedFiles = 0;
  // Review H3/H3a: Fehler nach dem Festschreiben eines finalen Tages, mit Quelle
  // (conversion / settle / cascade / close / other)
  let postCommitErrors = 0;
  let lastPostCommitError: { symbol: string; day: string; source: string; message: string } | null =
    null;
  // Review H2/H2a: teilweise komprimierte Chunks, „zuerst gesehen" überdauert Neustarts
  const partial = new PartialChunkTracker();
  for (const d of await writer.statusDetails())
    partial.seed(d.partialChunkFirstSeen as Record<string, unknown> | undefined);
  let partialState: PartialChunkState = {
    count: 0,
    hotCompressed: 0,
    oldestAgeMs: 0,
    firstSeen: partial.firstSeen(), // bis zur ersten Prüfung die übernommenen Zeitpunkte erhalten
    alert: false,
    alertReason: null,
  };
  const checkPartialChunks = async () => {
    const now = Date.now();
    const finals = [...rec.sym.values()].map((x) => x.final?.day ?? null);
    const lastFinal = finals.includes(null) ? null : Math.min(...(finals as number[]));
    partialState = partial.update(
      await writer.partialChunks(),
      now,
      lastFinal,
      dayIndex(now),
      await writer.hotCompressedChunks(),
    );
    if (partialState.alert)
      logLine('PARTIAL CHUNK ALERT', {
        reason: partialState.alertReason,
        count: partialState.count,
      });
  };
  const partialTimer = setInterval(() => {
    checkPartialChunks().catch((e: unknown) =>
      logLine('partial chunk check failed', { error: String(e) }),
    );
  }, 5 * 60_000);
  void checkPartialChunks().catch(() => {});
  const attempts = new Map<string, number>();
  const FINALISE_EVERY_MS = 15 * 60_000;
  // Fehlschläge der Finalisierung über Neustarts (Vorfall 2026-12-04)
  try {
    mkdirSync(cfg.spoolDir, { recursive: true });
  } catch {
    // FinaliseState meldet einen Schreibfehler selbst
  }
  const finState = new FinaliseState(cfg.spoolDir, logLine);
  if (finState.recovered)
    logLine('FINALISE ALERT: previous process ended during finalisation, retry with backoff', {
      key: finState.recovered,
      failures: finState.failures.get(finState.recovered)?.count,
    });
  // Importer-Sperre dauerhaft belegt (z. B. verwaiste Sitzung eines abgebrochenen Imports): nach
  // 30 min Alarm statt stillem „finalise later" (Review M-neu-1)
  const lockBusySince = new Map<string, number>();
  const LOCK_BUSY_ALERT_MS = 30 * 60_000;
  const finaliseLockBusy = () =>
    [...lockBusySince]
      .filter(([, since]) => Date.now() - since > LOCK_BUSY_ALERT_MS)
      .map(([k, since]) => {
        const [symbol, d] = k.split('|');
        return {
          symbol: symbol!,
          day: formatDay(Number(d)),
          since: new Date(since).toISOString(),
          minutes: Math.round((Date.now() - since) / 60_000),
        };
      });
  const finaliseFailures = () =>
    [...finState.failures].map(([k, f]) => {
      const [symbol, d] = k.split('|');
      return {
        symbol: symbol!,
        day: formatDay(Number(d)),
        failures: f.count,
        lastError: String(f.error ?? '')
          .split('\n')[0]!
          .slice(0, 300),
        lastAt: new Date(f.lastAt).toISOString(),
        nextAttemptAt: new Date(
          f.lastAt + failureBackoffMs(f.count, FINALISE_EVERY_MS),
        ).toISOString(),
      };
    });
  const health = () => {
    const now = Date.now();
    const free = freeBytes(cfg.spoolDir);
    const symbols = Object.fromEntries(
      [...rec.sym.entries()].map(([name, s]) => [
        name,
        {
          lastTradeAgeMs: s.feed.lastT ? now - s.feed.lastT : null,
          lastWsMessageAgeMs: s.wsLastMsg ? now - s.wsLastMsg : null,
          expectedAggId: s.feed.expected,
          gapOpen: s.feed.gapOpen(),
          buffered: s.feed.stats.buffered,
          catchUpRows: s.catchUpRows,
          duplicates: s.feed.stats.duplicates,
          jumps: s.feed.stats.jumps,
          provenMissing: s.feed.stats.provenMissing,
          gapsAbandoned: s.gapsAbandoned,
          unwrittenMinutes: s.unwritten,
          lastCommittedMinute: s.lastCommittedMinute
            ? new Date(s.lastCommittedMinute).toISOString()
            : null,
          spoolLagMs: s.spool?.oldestUnflushed ? now - s.spool.oldestUnflushed : 0,
          eventLagMs: s.eventLagMs,
          frozenDays: rec.frozenDays(s),
          restCatchUpAlert: s.restAlert,
          lastFinalisedDay: lastFinalised[name] ?? null,
        },
      ]),
    );
    const fresh = Object.values(symbols).every(
      (x) => x.lastTradeAgeMs !== null && x.lastTradeAgeMs < 120_000,
    );
    return {
      healthy:
        fresh &&
        free >= cfg.minFreeBytes &&
        rec.stream?.connected === true &&
        rec.spoolEnabled &&
        partialState.hotCompressed === 0 &&
        [...rec.sym.values()].every((x) => x.restAlert === null),
      spoolEnabled: rec.spoolEnabled,
      spoolPrunedDays: rec.spoolPruned.length,
      rawPrunedFiles,
      partialChunks: partialState.count,
      hotCompressedChunks: partialState.hotCompressed,
      partialChunkOldestAgeMs: partialState.oldestAgeMs,
      partialChunkAlert: partialState.alert,
      partialChunkAlertReason: partialState.alertReason,
      postCommitErrors,
      lastPostCommitError,
      // Finalisierung schlägt fehl (Fehler, Abbruch des Kindprozesses, Prozessende im Versuch): Live-Betrieb
      // läuft weiter, Tag bleibt provisorisch; nie normal → Monitor meldet es
      finaliseAlert:
        [
          ...finaliseFailures().map(
            (f) => `${f.symbol} ${f.day}: ${f.failures}x (${f.lastError.slice(0, 120)})`,
          ),
          ...finaliseLockBusy().map(
            (b) => `${b.symbol} ${b.day}: Importer-Sperre seit ${b.minutes} min belegt (lock_busy)`,
          ),
        ].join('; ') || null,
      finaliseFailures: finaliseFailures(),
      finaliseLockBusy: finaliseLockBusy(),
      wsConnected: rec.stream?.connected ?? false,
      wsReconnects: rec.stream?.reconnects ?? 0,
      wsRotations: rec.stream?.rotations ?? 0,
      restRequests: rest.requests,
      restWeight: rest.weight,
      restWeightUsed1m: rest.budget.serverUsed,
      dbWrites: writer.writes,
      dbWriteMsAvg: writer.writes ? Math.round(writer.writeMsTotal / writer.writes) : null,
      dbWriteMsMax: Math.round(writer.writeMsMax),
      dbWriteErrors: rec.writeErrors,
      freeSpoolBytes: free,
      rssMb: Math.round(process.memoryUsage().rss / 2 ** 20),
      live: tap ? { clients: tap.clients, dropped: tap.hub.dropped, ...tap.stats } : null,
      symbols,
    };
  };
  const server =
    cfg.httpPort > 0
      ? createServer((req, res) => {
          if (req.url === '/health') {
            const h = health();
            res.writeHead(h.healthy ? 200 : 503, { 'content-type': 'application/json' });
            res.end(JSON.stringify(h));
          } else if (req.url === '/events') {
            events.attach(req, res);
          } else if (req.url === '/live' && tap) {
            tap.attach(req, res);
          } else {
            res.writeHead(404).end();
          }
        }).listen(cfg.httpPort, cfg.httpHost)
      : null;
  sdNotify('READY=1');
  const status = setInterval(() => {
    const h = health();
    for (const [name, s] of rec.sym) {
      const x = h.symbols[name]!;
      void writer
        .writeStatus({
          sym_id: s.spec.symId,
          last_agg_id: s.feed.expected !== null ? s.feed.expected - 1 : null,
          last_trade_ms: s.feed.lastT || null,
          ws_connected: h.wsConnected,
          open_gaps: s.feed.gapOpen() ? 1 : 0,
          unwritten_minutes: s.unwritten,
          rest_weight_1m: h.restWeightUsed1m,
          spool_lag_ms: x.spoolLagMs,
          last_committed_minute: s.lastCommittedMinute ? new Date(s.lastCommittedMinute) : null,
          last_finalised_day: lastFinalised[name] ?? null,
          details: {
            ...x,
            partialChunks: h.partialChunks,
            hotCompressedChunks: h.hotCompressedChunks,
            partialChunkOldestAgeMs: h.partialChunkOldestAgeMs,
            partialChunkAlert: h.partialChunkAlert,
            partialChunkAlertReason: h.partialChunkAlertReason,
            partialChunkFirstSeen: partialState.firstSeen, // H2a: übersteht Neustarts
            postCommitErrors: h.postCommitErrors,
            lastPostCommitError: h.lastPostCommitError,
            finaliseFailures: h.finaliseFailures.filter((f) => f.symbol === name),
          },
        })
        .catch((e: unknown) => logLine('status write failed', { error: String(e) }));
    }
    // Watchdog nur bei frischen Daten (§2.5: letzter Trade < 30 s)
    if (
      Object.values(h.symbols).every((x) => x.lastTradeAgeMs !== null && x.lastTradeAgeMs < 30_000)
    ) {
      sdNotify('WATCHDOG=1');
    }
    if (h.freeSpoolBytes < cfg.minFreeBytes) logLine('low disk', { freeBytes: h.freeSpoolBytes });
  }, 10_000);
  const statsLog = setInterval(() => logLine('stats', health()), 60_000);
  // tägliche Finalisierung: Tage vor heute, die noch nicht final sind, ab 06:00 UTC des Folgetags
  // Ein Durchlauf zur Zeit (ein Versuch kann länger als das Intervall dauern); Fehler bleiben hier.
  let finRunning = false;
  let finPromise: Promise<void> | null = null;
  // Beenden (SIGTERM/Release): laufendes Kind beenden, Versuch nicht als Fehlschlag zählen (N1)
  const finAbort = new AbortController();
  const fin = setInterval(() => {
    if (!cfg.finalise || finRunning) return;
    finRunning = true;
    finPromise = runFinalise()
      .catch((e: unknown) => logLine('finalise loop error', { error: String(e) }))
      .finally(() => {
        finRunning = false;
        finPromise = null;
      });
  }, 60_000);
  const runFinalise = () =>
    finaliseDue({
      now: Date.now(),
      symbols: rec.sym,
      attempts,
      failures: finState.failures,
      everyMs: FINALISE_EVERY_MS,
      onAttemptStart: (key) => finState.start(key, Date.now()),
      onAttemptEnd: () => finState.end(),
      aborted: () => finAbort.signal.aborted,
      lockBusySince,
      finalise: (spec, day) =>
        finaliseIsolated({
          dataDir: cfg.dataDir,
          cfg: db,
          symbol: spec.name,
          day,
          heapMb: cfg.finaliseHeapMb,
          timeoutMs: cfg.finaliseTimeoutMs,
          signal: finAbort.signal,
        }),
      afterFinal: async (name, spec) => {
        const st = await writer.startState(spec);
        if (st.final) rec.markFinal(name, st.final);
        const finalDay = rec.sym.get(name)!.final?.day ?? -1;
        if (finalDay >= 0) finState.forgetUpTo(name, finalDay);
        lastFinalised = {
          ...lastFinalised,
          [name]: finalDay >= 0 ? formatDay(finalDay) : null,
        };
        if (cfg.rawKeepDays > 0) {
          const gone = pruneRaw(
            cfg.dataDir,
            name,
            dayIndex(Date.now()) - cfg.rawKeepDays,
            (x) => x <= finalDay,
          );
          rawPrunedFiles += gone.length;
          if (gone.length) logLine('raw files pruned', { symbol: name, files: gone.length });
        }
      },
      onPostCommitError: (name, day, e) => {
        // Tag ist final (zählt für die Schleife), aber danach schlug etwas fehl: laut melden
        postCommitErrors++;
        lastPostCommitError = { symbol: name, day: formatDay(day), ...e };
        logLine('FINALISE POST-COMMIT ERROR (day is final)', {
          symbol: name,
          day: formatDay(day),
          source: e.source,
          error: e.message,
        });
      },
      log: (m, f) => logLine(m, f),
    });
  void DAY_MS;
  await new Promise<void>((resolve) => {
    const stop = (sig: string) => {
      logLine('shutdown', { signal: sig });
      sdNotify('STOPPING=1');
      // sofort (nicht erst nach dem Kind): die Marke „Versuch läuft" entfernen, sonst zählte der
      // nächste Start einen sauber abgebrochenen Versuch als Fehlschlag
      if (finRunning) logLine('finalise aborted by shutdown');
      finAbort.abort();
      finState.end();
      resolve();
    };
    process.once('SIGINT', () => stop('SIGINT'));
    process.once('SIGTERM', () => stop('SIGTERM'));
  });
  // Review M-neu-1: auf das abgebrochene Kind warten (höchstens 10 s; stop_grace_period des
  // Containers 120 s), damit es seine DB-Sitzungen beendet, bevor der Container endet
  if (finPromise) {
    const ok = await settleWithin(finPromise, 10_000);
    logLine(
      ok ? 'finalise child ended before shutdown' : 'finalise child still running at shutdown',
    );
  }
  clearInterval(status);
  clearInterval(statsLog);
  clearInterval(fin);
  clearInterval(partialTimer);
  tap?.stop();
  await rec.stop();
  server?.close();
  events.close();
  await writer.close();
  logLine('stopped', health());
  return 0;
}

async function replay(argv: string[]): Promise<number> {
  const { values: v } = parseArgs({
    args: argv,
    options: {
      symbol: { type: 'string' },
      day: { type: 'string' },
      db: { type: 'boolean' },
      'db-name': { type: 'string' },
      'data-dir': { type: 'string' },
    },
  });
  if (!v.symbol || !v.day)
    throw new Error('replay --symbol S --day YYYY-MM-DD [--db --db-name <test-db>]');
  // --db ersetzt den Tag in der Datenbank: nur mit ausdrücklich genannter Test-Datenbank
  // (replayDay prüft zusätzlich current_database() gegen TEST_DB_PATTERN)
  if (v.db && !v['db-name'])
    throw new Error(
      'replay --db verlangt --db-name <test-db> (nie die Entwicklungs-/Produktions-DB)',
    );
  const r = await replayDay({
    dataDir: v['data-dir'] ?? process.env.OF_DATA_DIR ?? 'data',
    symbol: v.symbol,
    day: parseDay(v.day),
    db: v.db ? { ...parseConfig(process.env).db, database: v['db-name']! } : null,
    log: logLine,
  });
  logLine('replay result', r as unknown as Record<string, unknown>);
  return r.equal ? 0 : 1;
}

export async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (cmd === 'run') {
    const code = await run();
    // Hintergrundschleifen (z. B. eine im Gewichtsbudget wartende REST-Anfrage) nicht abwarten:
    // Schreiber, Spool und Lock sind zu diesem Zeitpunkt geordnet geschlossen.
    process.exit(code);
  }
  if (cmd === 'replay') return replay(rest);
  console.error('Verwendung: main.ts run | replay --symbol S --day D [--db --db-name <test-db>]');
  return 2;
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (c) => {
      process.exitCode = c;
    },
    (e: unknown) => {
      logLine('fatal', { error: e instanceof Error ? (e.stack ?? e.message) : String(e) });
      process.exitCode = 1;
    },
  );
}
