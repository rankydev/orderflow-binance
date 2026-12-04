// Finalisierung in einem eigenen Node-Kindprozess mit fester Heap-Grenze (Vorfall 2026-12-04): ein
// Fehler oder „heap out of memory" der Finalisierung beendet nur den Kindprozess, nie den Recorder –
// der Live-Betrieb (WebSocket, Spool, DB-Schreiben, Live-Tap) läuft weiter, die Schleife wiederholt
// den Tag mit wachsendem Abstand (finaliseloop.ts). Bewusst kein Worker-Thread: ein Worker, der
// seine resourceLimits überschreitet, kann den ganzen Prozess per V8-„Reached heap limit"
// abbrechen (gemessen im Test, Node 24.22).
// Der Kindprozess öffnet eigene Verbindungen (Importer-Schreiber + eine lesende für den Vergleich;
// of_recorder hat CONNECTION LIMIT 4: Recorder 1 + Kind 2). Zugangsdaten bekommt das Kind über IPC,
// nie über argv; aus seiner Umgebung werden Variablen mit PASSWORD/SECRET/TOKEN im Namen entfernt.
// Die Heap-Grenze (--max-old-space-size) begrenzt nur den V8-Heap, NICHT den RSS des Kindes: der
// liegt überwiegend in ArrayBuffers (Typed Arrays des Tages, ZIP-Puffer), BTC 2026-12-03 ≈ 0,3–0,5 GB.
// Gegen den cgroup-OOM-Killer setzt das Kind als Erstes oom_score_adj = 1000 (Review H1): bei
// Speichermangel im Container trifft es dann in der Regel das Kind – solange RSS(Recorder) −
// RSS(Kind) < 0,3 · Limit (Kernel-Regel Punkte = RSS + adj/1000 · Limit), sonst den Recorder.
// Aufruf als Kind: node --max-old-space-size=<MB> finaliseproc.ts --orderflow-finalise-child
import { getSymbol, type DbConfig } from '@orderflow/core';
import { connect } from '@orderflow/db';
import { fork } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { finaliseDay, type FinaliseResult } from './finalize.ts';

const CHILD_FLAG = '--orderflow-finalise-child';

/** Standard-Heap (Old Space) des Kindprozesses in MB; Bedarf BTC 2026-12-03 ≈ 80 MB. */
export const FINALISE_HEAP_MB_DEFAULT = 512;
/** Standard-Zeitlimit des Kindprozesses (Review M1); BTC 2026-12-03 dauert lokal ≈ 10 s, am VPS Minuten. */
export const FINALISE_TIMEOUT_MIN_DEFAULT = 90;

/**
 * oom_score_adj des eigenen Prozesses anheben (nur Linux; anderswo oder ohne Datei: false, kein
 * Fehler). Anheben braucht kein Recht, auch nicht im gehärteten Container (cap_drop ALL).
 */
export function raiseOomScore(path = '/proc/self/oom_score_adj', value = 1000): boolean {
  try {
    writeFileSync(path, String(value));
    return true;
  } catch {
    return false;
  }
}

/** Umgebung des Kindes: wie die eigene, ohne Variablen mit PASSWORD/SECRET/TOKEN im Namen. */
export function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !/PASSWORD|SECRET|TOKEN/i.test(k)));
}

interface Job {
  dataDir: string;
  cfg: DbConfig;
  symbol: string;
  day: number;
}

type Reply = { ok: true; result: FinaliseResult } | { ok: false; error: string };

export interface IsolatedOptions extends Job {
  heapMb: number;
  /** Zeitlimit: danach SIGKILL und Fehlschlag (Review M1). */
  timeoutMs: number;
  /** Abbruch von außen (Recorder wird beendet): Kind per SIGTERM beenden, Promise abgelehnt. */
  signal?: AbortSignal;
  /** nur Tests: anderes Kind-Skript (gleiches Protokoll) */
  entry?: string;
}

/**
 * finaliseDay im Kindprozess. Wirft bei Fehler, Abbruch oder Speichergrenze des Kindes (dann mit
 * Exit-Code bzw. Signal im Text); der aufrufende Prozess bleibt unberührt.
 */
export function finaliseIsolated(o: IsolatedOptions): Promise<FinaliseResult> {
  return new Promise((resolve, reject) => {
    if (o.signal?.aborted) {
      reject(new Error('Finalisierung abgebrochen (Recorder wird beendet)'));
      return;
    }
    const child = fork(o.entry ?? fileURLToPath(import.meta.url), [CHILD_FLAG], {
      execArgv: [`--max-old-space-size=${o.heapMb}`],
      env: childEnv(process.env),
      // stdout/stderr erben: Logzeilen und ein V8-FATAL des Kindes erscheinen im Containerlog
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      serialization: 'advanced',
    });
    let reply: Reply | null = null;
    let why: string | null = null; // eigener Abbruch: Zeitlimit oder Beenden des Recorders
    const timer = setTimeout(() => {
      why = `Zeitlimit ${Math.round(o.timeoutMs / 60_000)} min überschritten, Kind per SIGKILL beendet`;
      child.kill('SIGKILL');
    }, o.timeoutMs);
    const onAbort = () => {
      why = 'Finalisierung abgebrochen (Recorder wird beendet)';
      child.kill('SIGTERM');
    };
    o.signal?.addEventListener('abort', onAbort, { once: true });
    child.on('message', (m: Reply) => {
      reply = m;
    });
    child.once('error', (e) => {
      // Start gescheitert (sonst folgt close ohnehin); ohne Prozess kommt kein close
      if (child.pid === undefined) {
        clearTimeout(timer);
        o.signal?.removeEventListener('abort', onAbort);
        reject(new Error(`Finalisierungs-Prozess nicht gestartet: ${e.message}`));
      }
    });
    // close (nicht exit): erst nach dem Schließen aller Kanäle, die letzte IPC-Nachricht ist dann
    // sicher angekommen (Review N2)
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', onAbort);
      const r = reply as Reply | null;
      if (r?.ok) resolve(r.result);
      else if (r) reject(new Error(r.error));
      else if (why) reject(new Error(why));
      else
        reject(
          new Error(
            `Finalisierungs-Prozess ohne Ergebnis beendet (${signal ? `Signal ${signal}` : `Code ${code}`}` +
              `${signal === 'SIGABRT' || code === 134 || signal === 'SIGKILL' ? ', vermutlich Speichergrenze' : ''})`,
          ),
        );
    });
    child.send({ dataDir: o.dataDir, cfg: o.cfg, symbol: o.symbol, day: o.day } satisfies Job);
  });
}

/**
 * Auf das Ende eines Versuchs warten, höchstens `ms` (Beenden des Recorders, Review M-neu-1): das
 * abgebrochene Kind soll beendet sein, bevor der Recorder (und mit ihm der Container) endet – sonst
 * kann seine DB-Sitzung samt Transaktion und Importer-Sperre verwaist stehen bleiben, bis TCP-
 * Keepalive sie beendet (≈ 2 h). Ein beendetes Kind schließt seine Sockets; Postgres sieht das Ende
 * und rollt die offene Transaktion zurück. true = rechtzeitig beendet.
 */
export async function settleWithin(p: Promise<unknown> | null, ms: number): Promise<boolean> {
  if (!p) return true;
  let t: NodeJS.Timeout | undefined;
  const done = await Promise.race([
    p.then(
      () => true,
      () => true,
    ),
    new Promise<boolean>((r) => {
      t = setTimeout(() => r(false), ms);
    }),
  ]);
  clearTimeout(t);
  return done;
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
  raiseOomScore();
  // Eltern weg (Recorder beendet): abbrechen. Das Prozessende schließt die Sockets; solange der
  // Container noch läuft (der Recorder wartet bis 10 s), rollt Postgres die Transaktion zurück
  process.once('disconnect', () => process.exit(1));
  process.once('message', (job: Job) => void childMain(job));
}
