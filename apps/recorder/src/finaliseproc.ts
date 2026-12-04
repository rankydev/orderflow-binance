// Finalisierung in einem eigenen Node-Kindprozess mit fester Heap-Grenze (Vorfall 2026-12-04): ein
// Fehler oder „heap out of memory" der Finalisierung beendet nur den Kindprozess, nie den Recorder –
// der Live-Betrieb (WebSocket, Spool, DB-Schreiben, Live-Tap) läuft weiter, die Schleife wiederholt
// den Tag mit wachsendem Abstand (finaliseloop.ts). Bewusst kein Worker-Thread: ein Worker, der
// seine resourceLimits überschreitet, kann den ganzen Prozess per V8-„Reached heap limit"
// abbrechen (gemessen im Test, Node 24.22).
// Der Kindprozess öffnet eigene Verbindungen (Importer-Schreiber + eine lesende für den Vergleich;
// of_recorder hat CONNECTION LIMIT 4: Recorder 1 + Kind 2). Zugangsdaten nur über IPC, nie argv.
// Aufruf als Kind: node --max-old-space-size=<MB> finaliseproc.ts --orderflow-finalise-child
import { getSymbol, type DbConfig } from '@orderflow/core';
import { connect } from '@orderflow/db';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { finaliseDay, type FinaliseResult } from './finalize.ts';

const CHILD_FLAG = '--orderflow-finalise-child';

/** Standard-Heap (Old Space) des Kindprozesses in MB; Bedarf BTC 2026-12-03 ≈ 80 MB. */
export const FINALISE_HEAP_MB_DEFAULT = 512;

interface Job {
  dataDir: string;
  cfg: DbConfig;
  symbol: string;
  day: number;
}

type Reply = { ok: true; result: FinaliseResult } | { ok: false; error: string };

export interface IsolatedOptions extends Job {
  heapMb: number;
  /** nur Tests: anderes Kind-Skript (gleiches Protokoll) */
  entry?: string;
}

/**
 * finaliseDay im Kindprozess. Wirft bei Fehler, Abbruch oder Speichergrenze des Kindes (dann mit
 * Exit-Code bzw. Signal im Text); der aufrufende Prozess bleibt unberührt.
 */
export function finaliseIsolated(o: IsolatedOptions): Promise<FinaliseResult> {
  return new Promise((resolve, reject) => {
    const child = fork(o.entry ?? fileURLToPath(import.meta.url), [CHILD_FLAG], {
      execArgv: [`--max-old-space-size=${o.heapMb}`],
      // stdout/stderr erben: Logzeilen und ein V8-FATAL des Kindes erscheinen im Containerlog
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      serialization: 'advanced',
    });
    let reply: Reply | null = null;
    child.on('message', (m: Reply) => {
      reply = m;
    });
    child.once('error', (e) => {
      if (reply) return;
      reply = { ok: false, error: `Finalisierungs-Prozess nicht gestartet: ${e.message}` };
      reject(new Error(reply.error));
    });
    child.once('exit', (code, signal) => {
      const r = reply as Reply | null;
      if (r?.ok) resolve(r.result);
      else if (r) reject(new Error(r.error));
      else
        reject(
          new Error(
            `Finalisierungs-Prozess ohne Ergebnis beendet (${signal ? `Signal ${signal}` : `Code ${code}`}` +
              `${signal === 'SIGABRT' || code === 134 ? ', vermutlich Speichergrenze' : ''})`,
          ),
        );
    });
    child.send({ dataDir: o.dataDir, cfg: o.cfg, symbol: o.symbol, day: o.day } satisfies Job);
  });
}

function logLine(msg: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ t: new Date().toISOString(), c: 'recorder', msg, ...fields }));
}

async function childMain(job: Job): Promise<void> {
  const sql = connect(job.cfg, job.cfg.database, {
    applicationName: 'orderflow-recorder-finalise',
  });
  let reply: Reply;
  try {
    const result = await finaliseDay({
      dataDir: job.dataDir,
      cfg: job.cfg,
      spec: getSymbol(job.symbol),
      day: job.day,
      sql,
      log: (m) => logLine(m),
    });
    reply = { ok: true, result };
  } catch (e) {
    reply = { ok: false, error: e instanceof Error ? (e.stack ?? e.message) : String(e) };
  }
  try {
    await sql.end({ timeout: 5 });
  } catch {
    // Verbindung schließt spätestens mit dem Prozess
  }
  process.send!(reply, () => process.exit(0));
}

if (process.argv.includes(CHILD_FLAG) && process.send) {
  // Eltern weg (Recorder beendet): abbrechen; eine offene Transaktion rollt die DB zurück
  process.once('disconnect', () => process.exit(1));
  process.once('message', (job: Job) => void childMain(job));
}
