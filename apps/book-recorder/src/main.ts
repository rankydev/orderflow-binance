// Orderbuch-Recorder (Etappe A, KONZEPT §13) – eigener Prozess, vom Trade-Recorder vollständig
// getrennt (eigene Verbindungen, eigene DB-Rolle of_book, eigener Lock, eigenes REST-Budget).
//   node --env-file-if-exists=.env apps/book-recorder/src/main.ts run
// Unterbefehl oi-run: eigener Prozess oi-recorder (Etappe B2a, src/oi/main.ts) – teilt nur Code, keinen
// Laufzeitzustand; `run` bleibt unverändert. Ebenso funding-run / funding-sync: eigener Prozess
// funding-recorder (Setup-Labor LAB-1, src/funding/main.ts).
// Konfiguration: src/config.ts. Health: GET http://<OF_BOOK_HTTP_HOST>:<OF_BOOK_HTTP_PORT>/health
// (200 gesund / 503 mit Gründen). Logs: eine JSON-Zeile je Ereignis auf stdout (keine Secrets).
// SIGTERM/SIGINT: Lücke ab Stopp vermerken, offene Blöcke und die Teilminute schreiben, Warteschlange
// leeren (≤ 20 s), Lock freigeben.
import { createServer } from 'node:http';
import { BookRest, BookWeightBudget } from './binance.ts';
import { BookTap } from './booktap.ts';
import { bookConfig, bookDbConfig } from './config.ts';
import { BookRecorder } from './recorder.ts';
import { BookWriter } from './writer.ts';
import type { SocketLike } from './ws.ts';

export function logLine(msg: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ t: new Date().toISOString(), c: 'book-recorder', msg, ...fields }));
}

async function run(): Promise<number> {
  const cfg = bookConfig(process.env);
  const db = bookDbConfig(process.env);
  let rec: BookRecorder | null = null;
  const writer = new BookWriter(db, {
    maxQueueBytes: cfg.queueBytes,
    log: logLine,
    rowPx: (symId) => {
      const s = cfg.symbols.find((x) => x.symId === symId)!;
      return cfg.rowTicks[s.name]! * s.tickRefUnits;
    },
    onDiffDropped: (sym, from) => rec?.diffDropped(sym, from),
    onMinuteDropped: (sym, from, to) => rec?.minuteDropped(sym, from, to),
    onLiqDropped: (sym, from, to) => rec?.liqDropped(sym, from, to),
  });
  await writer.open();
  try {
    const elevated = await writer.elevatedRole();
    if (elevated)
      throw new Error(
        `Book-Recorder verweigert den Start mit erhöhten Rechten: ${elevated} (of_book verwenden)`,
      );
    for (const s of cfg.symbols) await writer.checkSymbol(s);
    // Wasserstand der Liquidationen (Migration 0019): Rand der Liquidations-API
    if (!(await writer.enableLiqWatermark(cfg.symbols.map((s) => s.symId))))
      logLine('liq watermark disabled: book_status.liq_written missing (migration 0019)');
    const r = await writer.applyRetention(cfg.retentionDays);
    logLine('retention', { days: r.after, before: r.before });
  } catch (e) {
    await writer.close(0);
    throw e;
  }
  const rest = new BookRest(cfg.restBase, new BookWeightBudget(cfg.weightPerMin, cfg.ipWeightMax));
  rec = new BookRecorder({
    cfg,
    writer,
    rest,
    factory: (url) => new WebSocket(url) as unknown as SocketLike,
    log: logLine,
  });
  logLine('start', {
    symbols: cfg.symbols.map((s) => s.name),
    diffEnabled: cfg.diffEnabled,
    retentionDays: cfg.retentionDays,
    windowBp: cfg.windowBp,
    rowTicks: cfg.rowTicks,
    checkMs: cfg.checkMs,
    weightPerMin: cfg.weightPerMin,
    live: cfg.live
      ? { hz: cfg.liveHz, bp: cfg.liveBp, kbps: cfg.liveKbps, rowTicks: cfg.liveRowTicks }
      : false,
  });
  // Signale zuerst: auch ein Stopp während des Start-Backoffs endet geordnet
  const stopped = new Promise<void>((resolve) => {
    const stop = (sig: string) => {
      logLine('shutdown', { signal: sig });
      resolve();
    };
    process.once('SIGINT', () => stop('SIGINT'));
    process.once('SIGTERM', () => stop('SIGTERM'));
  });
  // Live-Tap (Etappe B): liest nur; Fehler bleiben in der Tap
  const tap =
    cfg.live && cfg.httpPort > 0
      ? new BookTap(rec, {
          hz: cfg.liveHz,
          bp: cfg.liveBp,
          kbps: cfg.liveKbps,
          grid: Object.fromEntries(
            cfg.symbols.map((s) => [s.name, cfg.liveRowTicks[s.name]! * s.tickRefUnits]),
          ),
          log: logLine,
        })
      : null;
  if (tap) rec.onLiqEvent = (sym, ev) => tap.liq(sym, ev);
  // Wasserstand nie über die Engine-Zeit der zuletzt verarbeiteten Liquidations-Nachricht hinaus
  writer.liqClock = () => (rec && rec.liqLastE > 0 ? rec.liqLastE : null);
  writer.start();
  await Promise.race([rec.start(), stopped]);
  tap?.start();
  const server =
    cfg.httpPort > 0
      ? createServer((req, res) => {
          if (req.url === '/health') {
            const h = { ...rec!.health(), live: tap ? tap.health() : null };
            res.writeHead(h.healthy ? 200 : 503, { 'content-type': 'application/json' });
            res.end(JSON.stringify(h));
          } else if (req.url === '/live' && req.method === 'GET' && tap) tap.attach(req, res);
          else res.writeHead(404).end();
        }).listen(cfg.httpPort, cfg.httpHost)
      : null;
  const statsLog = setInterval(
    () => logLine('stats', { ...rec!.health(), live: tap ? tap.health() : null }),
    60_000,
  );
  await stopped;
  clearInterval(statsLog);
  tap?.stop();
  const r = await rec.stop();
  server?.close();
  logLine('stopped', { unwrittenItems: r.left, ...rec.health() });
  return r.left === 0 ? 0 : 1;
}

export async function main(argv: string[]): Promise<number> {
  const [cmd] = argv;
  if (cmd === 'run') {
    const code = await run();
    process.exit(code);
  }
  if (cmd === 'oi-run') {
    const { oiLog, runOi } = await import('./oi/main.ts');
    let code = 1;
    try {
      code = await runOi();
    } catch (e) {
      oiLog('fatal', { error: e instanceof Error ? (e.stack ?? e.message) : String(e) });
    }
    process.exit(code);
  }
  if (cmd === 'funding-run' || cmd === 'funding-sync') {
    const { fundingLog, runFunding, runFundingSync } = await import('./funding/main.ts');
    let code = 1;
    try {
      code = cmd === 'funding-run' ? await runFunding() : await runFundingSync(argv.slice(1));
    } catch (e) {
      fundingLog('fatal', { error: e instanceof Error ? (e.stack ?? e.message) : String(e) });
    }
    process.exit(code);
  }
  console.error(
    'Verwendung: main.ts run | oi-run | funding-run | funding-sync [--db] [--symbol S]',
  );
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
