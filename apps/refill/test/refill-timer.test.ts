// Steuerskript des täglichen Refill-Laufs (deploy/bin/orderflow-refill, systemd orderflow-refill.timer) gegen
// nachgebildete Zustände: docker (psql/ps), curl (Vision), flock und book-ctl.sh sind Attrappen. Geprüft: welche
// Symbol-Tage gewählt werden, Regelversion, Exit 3 (vertagen), fehlende Vision-Datei, DB nicht bereit, paralleler
// Lauf, Fehlschlag samt Obergrenze je Tag, SIGTERM an die ganze Prozessgruppe (wie systemd) und die Monitor-Prüfung
// (--check). Läuft mit dem System-bash (macOS 3.2 wie Ubuntu 5.x).
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = resolve(import.meta.dirname, '../../../deploy/bin/orderflow-refill');

let dir: string;
let fake: string;
let log: string;

function exe(name: string, body: string): void {
  const p = join(fake, name);
  writeFileSync(p, `#!/bin/bash\n${body}\n`);
  chmodSync(p, 0o755);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'refill-timer-'));
  fake = join(dir, 'bin');
  mkdirSync(fake);
  log = join(dir, 'calls.log');
  writeFileSync(log, '');
  writeFileSync(join(dir, '.env'), 'OF_RELEASE=rel-a\n');
  // docker: ps → FAKE_PS; exec … psql → je nach SQL Sperre / Monitor-Zeilen / Kandidaten (FAKE_PSQL_RC ≠ 0: Fehler;
  // FAKE_DIR/psql-fail-after N: ab dem (N+1)-ten Aufruf Fehler)
  exe(
    'docker',
    `case "$*" in
  *"-c SELECT 1"*)
    echo "docker select1" >> "$FAKE_LOG"
    [ "\${FAKE_PSQL_RC:-0}" = 0 ] || exit 2
    echo 1; exit 0 ;;
esac
echo "docker $1" >> "$FAKE_LOG"
case "$1" in
  ps) printf '%s' "\${FAKE_PS:-}" ;;
  exec)
    sql=$(cat)
    echo "sql rv=$(printf '%s ' "$@" | sed -n 's/.*rv=\\([0-9]*\\).*/\\1/p')" >> "$FAKE_LOG"
    [ "\${FAKE_PSQL_RC:-0}" = 0 ] || { echo "psql: connection refused" >&2; exit "$FAKE_PSQL_RC"; }
    if [ -f "$FAKE_DIR/psql-fail-after" ]; then
      n=$(grep -c '^docker exec' "$FAKE_LOG")
      [ "$n" -le "$(cat "$FAKE_DIR/psql-fail-after")" ] || { echo "psql: connection refused" >&2; exit 2; }
    fi
    case "$sql" in *pg_locks*) ;; *)
      [ -z "\${FAKE_QUERY_ERR:-}" ] || { echo 'ERROR:  permission denied for table refill_status' >&2; exit 3; } ;;
    esac
    case "$sql" in
      *pg_locks*) echo "\${FAKE_LOCK:-0}" ;;
      *refill_cand_day*) echo "\${FAKE_CAND:-0}" ;;
      *drop_after*) cat "$FAKE_DIR/check-rows" 2>/dev/null ;;
      *) cat "$FAKE_DIR/rows" 2>/dev/null ;;
    esac ;;
esac`,
  );
  // curl: Erfolg, wenn der Dateiname (ohne .zip.CHECKSUM) in FAKE_DIR/vision steht
  exe(
    'curl',
    `url=\${!#}; f=\${url##*/}; f=\${f%.zip.CHECKSUM}
echo "curl $f" >> "$FAKE_LOG"
grep -qx "$f" "$FAKE_DIR/vision" 2>/dev/null`,
  );
  exe('flock', 'exit "${FAKE_FLOCK_RC:-0}"');
  // book-ctl.sh: protokolliert den Aufruf; refill-rv → FAKE_RV; Exit-Codes der Reihe nach aus FAKE_DIR/rcs
  exe(
    'ctl',
    `echo "ctl $*" >> "$FAKE_LOG"
[ "$1" = refill-stop ] && exit 0
[ "$1" = refill-rv ] && { [ -n "\${FAKE_RV-1}" ] && echo "\${FAKE_RV-1} \${FAKE_DV-1}" || echo "Unable to find image 'orderflow-api:rel-a' locally" >&2; exit 0; }
n=$(grep -c '^ctl refill-backfill' "$FAKE_LOG")
rc=$(sed -n "\${n}p" "$FAKE_DIR/rcs" 2>/dev/null); rc=\${rc:-0}
case "$rc" in
  sleep) echo "[refill] Fortschritt $4 $2"; sleep 20; exit 0 ;;
  lock) echo "ein anderer Refill-Lauf hält die Sperre 7042029 – abgebrochen" >&2; exit 1 ;;
  0) echo "{\\"symbol\\":\\"$4\\",\\"day\\":\\"$2\\",\\"state\\":\\"ok\\"}" ;;
  3) echo "[refill] angehalten vor $4 $2: Ruhefenster" >&2 ;;
  *) echo "[refill] $4 $2: FEHLER keine book_diff-Daten" >&2 ;;
esac
exit "$rc"`,
  );
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PATH: `${fake}:/usr/bin:/bin`,
    FAKE_LOG: log,
    FAKE_DIR: dir,
    OF_ROOT: dir,
    OF_REFILL_CTL: join(fake, 'ctl'),
    OF_REFILL_ARCHIVE: join(dir, 'archive'),
    OF_REFILL_WORKARCH: join(dir, 'work'),
    OF_REFILL_LOCKFILE: join(dir, 'lock'),
    OF_REFILL_RV_CACHE: join(dir, 'rv'),
    OF_REFILL_STATE: join(dir, 'state'),
    OF_REFILL_DB_WAIT_S: '0',
    OF_REFILL_LAST_OK: join(dir, 'last-ok'),
    ...extra,
  };
}

function calls(): string[] {
  return readFileSync(log, 'utf8').split('\n').filter(Boolean);
}

function run(args: string[] = [], extra: Record<string, string> = {}) {
  const r = spawnSync('bash', [SCRIPT, ...args], { env: env(extra), encoding: 'utf8' });
  const c = calls();
  return {
    code: r.status,
    out: r.stdout + r.stderr,
    runs: c.filter((x) => x.startsWith('ctl refill-backfill')).map((x) => x.slice(4)),
    calls: c,
  };
}

/** Kandidatenzeilen: Tag|Folgetag|Folgetag abgeschlossen|Symbol|state|run_state|Rohdaten vollständig|nur andere rv */
function rows(...r: string[]): void {
  writeFileSync(join(dir, 'rows'), r.join('\n') + '\n');
}
function vision(...files: string[]): void {
  writeFileSync(join(dir, 'vision'), files.join('\n') + '\n');
}
function archived(sym: string, day: string): void {
  const d = join(dir, 'archive', 'futures/um/daily/aggTrades', sym);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, `${sym}-aggTrades-${day}.zip`), '');
  writeFileSync(join(d, `${sym}-aggTrades-${day}.zip.CHECKSUM`), '');
}
function rcs(...c: string[]): void {
  writeFileSync(join(dir, 'rcs'), c.join('\n') + '\n');
}

describe('orderflow-refill: Auswahl der Symbol-Tage', () => {
  it('wählt fehlende und nachholbare tail_pending-Tage, älteste zuerst, nie ok/refused/abgelaufene/übersprungene/fremde rv', () => {
    rows(
      '2026-11-25|2026-11-26|true|BTCUSDT|none|failed|false|false', // Rohdaten abgelaufen
      '2026-11-30|2026-12-01|true|ETHUSDT|missing|-|true|true', // nur in anderer rv gerechnet → von Hand
      '2026-12-01|2026-12-02|true|BTCUSDT|missing|-|true|false', // Vision des Tages fehlt
      '2026-12-02|2026-12-03|true|ETHUSDT|tail_pending|refused|true|false', // Überschreibschutz → von Hand
      '2026-12-03|2026-12-04|true|BTCUSDT|missing|-|true|false', // in refill.skip (CRLF)
      '2026-12-04|2026-12-05|true|BTCUSDT|ok|done|true|false',
      '2026-12-04|2026-12-05|true|ETHUSDT|tail_pending|done|true|false', // Folgetag-Datei da → fällig
      '2026-12-05|2026-12-06|true|BTCUSDT|tail_pending|done|true|false', // Folgetag-Datei fehlt noch
      '2026-12-06|2026-12-07|false|BTCUSDT|tail_pending|done|true|false', // gestern, Folgetag offen → nichts
      '2026-12-06|2026-12-07|false|ETHUSDT|none|failed|true|false', // gestern, fehlgeschlagen → neu
    );
    writeFileSync(join(dir, 'refill.skip'), '# Buchausfall\r\n2026-12-03 BTCUSDT\r\n');
    archived('ETHUSDT', '2026-12-04');
    archived('ETHUSDT', '2026-12-05');
    archived('BTCUSDT', '2026-12-05');
    vision('ETHUSDT-aggTrades-2026-12-06', 'BTCUSDT-aggTrades-2026-12-03');
    const r = run();
    expect(r.code).toBe(0);
    expect(r.runs).toEqual([
      'refill-backfill 2026-12-04 2026-12-04 ETHUSDT',
      'refill-backfill 2026-12-06 2026-12-06 ETHUSDT',
    ]);
    expect(r.out).toContain('BTCUSDT 2026-12-01: missing, Vision-Datei des Tages fehlt noch');
    expect(r.out).toContain(
      'BTCUSDT 2026-12-05: tail_pending, Vision-Datei des Folgetags 2026-12-06 fehlt',
    );
    expect(r.out).toContain('ETHUSDT 2026-12-02: tail_pending, letzter Lauf refused');
    expect(r.out).toContain('BTCUSDT 2026-11-25: none, Rohdaten nicht mehr vollständig');
    expect(r.out).toContain('ETHUSDT 2026-11-30: nur in einer anderen Regelversion');
    expect(r.out).toContain('BTCUSDT 2026-12-03: missing, in');
    expect(r.out).toContain('2 von 2 fälligen Symbol-Tagen gerechnet, Exit 0');
    // Batch-Ausgabe im Journal
    expect(r.out).toContain('"day":"2026-12-04","state":"ok"');
    // nie --redo/--allow-degrade/--force
    expect(r.runs.join(' ')).not.toMatch(/--/);
  });

  it('Regelversion aus dem Image (refill-rv), je Release zwischengespeichert', () => {
    rows('2026-12-05|2026-12-06|true|BTCUSDT|ok|done|true|false');
    run([], { FAKE_RV: '2' });
    expect(calls()).toContain('sql rv=2');
    expect(calls().filter((c) => c === 'ctl refill-rv')).toHaveLength(1);
    writeFileSync(log, '');
    run([], { FAKE_RV: '2' });
    expect(calls()).not.toContain('ctl refill-rv'); // aus dem Zwischenspeicher
    writeFileSync(join(dir, '.env'), 'OF_RELEASE=rel-b\n');
    writeFileSync(log, '');
    run([], { FAKE_RV: '3' });
    expect(calls()).toContain('ctl refill-rv'); // neues Release → neu ermittelt
    expect(calls()).toContain('sql rv=3');
  });

  it('Regelversion nicht ermittelbar: Abbruch vor jedem Lauf, Exit 1', () => {
    rows('2026-12-05|2026-12-06|true|BTCUSDT|missing|-|true|false');
    const r = run([], { FAKE_RV: '' });
    expect(r.code).toBe(1);
    expect(r.runs).toEqual([]);
    expect(r.out).toContain('Regelversion nicht ermittelbar');
    expect(r.out).toContain("Unable to find image 'orderflow-api:rel-a' locally"); // Ursache im Journal
  });

  it('Abfragefehler bei erreichbarer DB (SQL/Rechte/Schema): Exit 1, nie still vertagt', () => {
    rows('2026-12-05|2026-12-06|true|BTCUSDT|missing|-|true|false');
    const r = run([], { FAKE_QUERY_ERR: '1' });
    expect(r.code).toBe(1);
    expect(r.runs).toEqual([]);
    expect(r.out).toContain(
      'Kandidatenabfrage scheitert bei erreichbarer DB: ERROR:  permission denied',
    );
    expect(r.calls.filter((c) => c === 'docker exec')).toHaveLength(1); // keine Wartezeit
  });

  it('Zeitpunkt des letzten erfolgreichen Laufs: bei Erfolg/nichts fällig ja, bei vertagt/Fehler nein', () => {
    const lastOk = join(dir, 'last-ok');
    const has = () => {
      try {
        return /^\d{10}$/.test(readFileSync(lastOk, 'utf8').trim());
      } catch {
        return false;
      }
    };
    rows('2026-12-05|2026-12-06|true|BTCUSDT|missing|-|true|false');
    vision('BTCUSDT-aggTrades-2026-12-05');
    rcs('3', '1', '0');
    run(); // Exit 3 → vertagt
    expect(has()).toBe(false);
    run(); // Fehlschlag
    expect(has()).toBe(false);
    run([], { FAKE_PSQL_RC: '2', OF_REFILL_DB_TRIES: '1' }); // DB nicht erreichbar → vertagt
    expect(has()).toBe(false);
    run(); // Erfolg
    expect(has()).toBe(true);
    rmSync(lastOk);
    rows('2026-12-05|2026-12-06|true|BTCUSDT|ok|done|true|false');
    run(); // nichts fällig
    expect(has()).toBe(true);
  });

  it('nichts fällig: kein Batch-Aufruf, Exit 0', () => {
    rows(
      '2026-12-05|2026-12-06|true|BTCUSDT|ok|done|true|false',
      '2026-12-06|2026-12-07|false|BTCUSDT|tail_pending|done|true|false',
    );
    const r = run();
    expect(r.code).toBe(0);
    expect(r.runs).toEqual([]);
    expect(r.out).toContain('nichts zu tun');
  });

  it('Vision-Datei fehlt überall: wartet (Exit 0), der nächste Zeitpunkt versucht es erneut', () => {
    rows('2026-12-06|2026-12-07|false|BTCUSDT|missing|-|true|false');
    vision();
    const r = run();
    expect(r.code).toBe(0);
    expect(r.runs).toEqual([]);
    expect(r.out).toContain('wartet auf Vision-Dateien');
    expect(r.calls).toContain('curl BTCUSDT-aggTrades-2026-12-06');
  });

  it('ungültige Zahlen in der Umgebung: Abbruch statt „nichts zu tun"', () => {
    const r = run([], { OF_REFILL_DB_TRIES: 'abc' });
    expect(r.code).toBe(2);
    expect(r.out).toContain('OF_REFILL_DB_TRIES muss eine ganze Zahl sein');
    expect(run([], { OF_REFILL_DB_TRIES: '0' }).code).toBe(2);
  });
});

describe('orderflow-refill: Fehlerfälle', () => {
  const two = [
    '2026-12-05|2026-12-06|true|BTCUSDT|missing|-|true|false',
    '2026-12-05|2026-12-06|true|ETHUSDT|missing|-|true|false',
  ];
  beforeEach(() => {
    rows(...two);
    vision('BTCUSDT-aggTrades-2026-12-05', 'ETHUSDT-aggTrades-2026-12-05');
  });

  it('Exit 3 (Ruhefenster/Importer-Sperre): hält an, vertagt, Exit 0', () => {
    rcs('3');
    const r = run();
    expect(r.code).toBe(0);
    expect(r.runs).toEqual(['refill-backfill 2026-12-05 2026-12-05 BTCUSDT']);
    expect(r.out).toContain('Exit 3');
    expect(r.out).toContain('vertagt');
  });

  it('Fehlschlag eines Symbol-Tags: übrige laufen weiter, Exit 1; nach 2 Fehlschlägen am Tag Ruhe bis morgen', () => {
    rcs('1', '0', '1');
    const a = run();
    expect(a.code).toBe(1);
    expect(a.runs).toHaveLength(2);
    expect(a.out).toContain('BTCUSDT 2026-12-05: FEHLGESCHLAGEN (Exit 1, heute 1/2)');
    expect(a.out).toContain('FEHLER keine book_diff-Daten'); // Batch-Ausgabe im Journal
    rows(two[0]!);
    writeFileSync(log, '');
    const b = run();
    expect(b.code).toBe(1);
    expect(b.out).toContain('heute 2/2');
    writeFileSync(log, '');
    const c = run();
    expect(c.code).toBe(0);
    expect(c.runs).toEqual([]);
    expect(c.out).toContain('BTCUSDT 2026-12-05: heute schon 2 Fehlschläge');
    // ein Eintrag eines früheren Tages zählt nicht
    writeFileSync(
      join(dir, 'state'),
      '2000-01-01 2026-12-05 BTCUSDT\n2000-01-01 2026-12-05 BTCUSDT\n',
    );
    writeFileSync(log, '');
    expect(run().runs).toHaveLength(1);
  });

  it('anderer Lauf (Container refill-batch) aktiv: kein Aufruf, Exit 0', () => {
    const r = run([], { FAKE_PS: 'abc123' });
    expect(r.code).toBe(0);
    expect(r.runs).toEqual([]);
    expect(r.out).toContain('anderer Refill-Lauf aktiv (refill-batch-Container läuft');
  });

  it('anderer Lauf (DB-Sperre 7042029 gehalten): kein Aufruf, Exit 0', () => {
    const r = run([], { FAKE_LOCK: '1' });
    expect(r.code).toBe(0);
    expect(r.runs).toEqual([]);
    expect(r.out).toContain('DB-Sperre 7042029 gehalten');
  });

  it('DB mitten im Lauf weg (Sperrprüfung scheitert): vertagt, Exit 0', () => {
    writeFileSync(join(dir, 'psql-fail-after'), '1'); // Kandidaten gelingen, danach ist die DB weg
    const r = run();
    expect(r.code).toBe(0);
    expect(r.runs).toEqual([]);
    expect(r.out).toContain('Sperrprüfung: DB nicht erreichbar – vertagt');
  });

  it('Wettlauf um die Sperre (Batch meldet sie): vertagt statt Fehler', () => {
    rcs('lock');
    const r = run();
    expect(r.code).toBe(0);
    expect(r.runs).toHaveLength(1);
    expect(r.out).toContain('anderer Refill-Lauf hält die Sperre');
  });

  it('zweite Instanz des Skripts (flock belegt): sofort Exit 0 ohne DB-Zugriff', () => {
    const r = run([], { FAKE_FLOCK_RC: '1' });
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([]);
    expect(r.out).toContain('läuft bereits');
  });

  it('DB (noch) nicht erreichbar, z. B. nach Neustart: wartet, dann vertagt mit Exit 0', () => {
    const r = run([], { FAKE_PSQL_RC: '2', OF_REFILL_DB_TRIES: '3' });
    expect(r.code).toBe(0);
    expect(r.calls.filter((c) => c === 'docker exec')).toHaveLength(3);
    expect(r.calls.filter((c) => c === 'docker select1')).toHaveLength(3);
    expect(r.out).toContain('DB nicht erreichbar (3 Versuche) – vertagt');
    expect(r.runs).toEqual([]);
  });

  it('SIGTERM an die ganze Prozessgruppe (wie systemd): refill-stop, Exit 143, Ausgabe bis dahin im Journal', async () => {
    rcs('sleep');
    const p = spawn('bash', [SCRIPT], { env: env(), detached: true });
    let out = '';
    p.stdout.on('data', (b: Buffer) => (out += b.toString()));
    const deadline = Date.now() + 10_000;
    while (!out.includes('[refill] Fortschritt') && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 50));
    expect(out).toContain('[refill] Fortschritt BTCUSDT 2026-12-05'); // laufend, nicht erst am Ende
    const exited = new Promise<number | null>((r) => p.on('exit', (c) => r(c)));
    process.kill(-p.pid!, 'SIGTERM'); // Skript, book-ctl und sleep gleichzeitig
    expect(await exited).toBe(143);
    expect(readFileSync(log, 'utf8')).toContain('ctl refill-stop');
    expect(out).toContain('SIGTERM');
  }, 15_000);
});

describe('orderflow-refill --check (Monitor)', () => {
  function checkRows(...r: string[]): void {
    writeFileSync(join(dir, 'check-rows'), r.join('\n') + '\n');
  }
  const now = () => Math.floor(Date.now() / 1000);
  beforeEach(() => writeFileSync(join(dir, 'last-ok'), `${now() - 3600}\n`));

  it('seit > 36 h kein erfolgreicher Lauf bzw. keiner aufgezeichnet: alarm', () => {
    checkRows();
    writeFileSync(join(dir, 'last-ok'), `${now() - 37 * 3600}\n`);
    expect(run(['--check']).out).toBe(
      'alarm: seit 37 h kein erfolgreicher Refill-Lauf (> 36 h; journalctl -u orderflow-refill.service)\n',
    );
    writeFileSync(join(dir, 'last-ok'), `${now() - 35 * 3600}\n`);
    expect(run(['--check']).out).toBe('');
    rmSync(join(dir, 'last-ok'));
    expect(run(['--check']).out).toMatch(/^alarm: kein erfolgreicher Refill-Lauf aufgezeichnet/);
  });

  it('R3b: gespeicherte Tage ohne Tagestabelle (cand=fehlt) → Hinweis, kein Alarm; ohne R3b-Image keine Abfrage', () => {
    checkRows();
    expect(run(['--check'], { FAKE_CAND: '3' }).out).toBe(
      'warn: 3 gespeicherte Symbol-Tag(e) ohne passende Tagestabelle der Kandidaten (cand=fehlt) – deploy/book.sh refill-cand\n',
    );
    expect(run(['--check'], { FAKE_CAND: '-' }).out).toBe('');
    rmSync(join(dir, 'rv'), { force: true });
    writeFileSync(log, '');
    expect(run(['--check'], { FAKE_CAND: '3', FAKE_DV: '-' }).out).toBe('');
  });

  it('Prüfabfrage scheitert bei erreichbarer DB: alarm (nicht nur Hinweis)', () => {
    const r = run(['--check'], { FAKE_QUERY_ERR: '1' });
    expect(r.out).toMatch(
      /^alarm: Refill-Prüfabfrage scheitert bei erreichbarer DB: ERROR: {2}permission denied/,
    );
  });

  it('überfällige und failed/refused-Tage: Hinweis (warn), solange die Restzeit > 5 Tage ist', () => {
    checkRows(
      'BTCUSDT|2026-12-02|tail_pending|done|true|9|2026-12-16',
      'ETHUSDT|2026-12-03|missing|-|true|10|2026-12-17',
      'BTCUSDT|2026-12-04|tail_pending|done|true|11|2026-12-18', // in refill.skip
      'ETHUSDT|2026-12-05|none|failed|false|12|2026-12-19', // jung, aber failed
      'BTCUSDT|2026-12-06|tail_pending|done|false|13|2026-12-20', // normal
    );
    writeFileSync(join(dir, 'refill.skip'), '2026-12-04\n');
    const r = run(['--check']);
    expect(r.code).toBe(0);
    expect(r.out.trim().split('\n')).toHaveLength(1);
    expect(r.out).toMatch(
      /^warn: 3 Symbol-Tag\(e\) nicht ok \(rv 1\), kürzeste Restzeit der Rohdaten ≈ 9 Tag\(e\)/,
    );
    expect(r.out).toContain(
      'BTCUSDT 2026-12-02 tail_pending/Lauf done (Rohdaten noch ≈ 9 d, bis 2026-12-16)',
    );
    expect(r.out).toContain('ETHUSDT 2026-12-05 none/Lauf failed');
    expect(r.out).not.toContain('2026-12-04');
    expect(r.out).not.toContain('2026-12-06');
    // nur lesend: keine Sperre, kein Batch
    expect(r.runs).toEqual([]);
  });

  it('Restzeit ≤ 5 Tage: alarm (Schwelle OF_REFILL_ALARM_LEFT_DAYS)', () => {
    checkRows('BTCUSDT|2026-11-28|tail_pending|done|true|5|2026-12-12');
    expect(run(['--check']).out).toMatch(/^alarm: 1 Symbol-Tag/);
    expect(run(['--check'], { OF_REFILL_ALARM_LEFT_DAYS: '4' }).out).toMatch(/^warn: 1 Symbol-Tag/);
  });

  it('alles in Ordnung: keine Ausgabe; DB-Fehler: nur Hinweis; Regelversion fehlt: alarm', () => {
    checkRows('BTCUSDT|2026-12-06|tail_pending|done|false|13|2026-12-20');
    expect(run(['--check']).out).toBe('');
    const bad = run(['--check'], { FAKE_PSQL_RC: '2' });
    expect(bad.code).toBe(0);
    expect(bad.out).toBe('warn: Refill-Prüfung: DB nicht erreichbar\n');
    rmSync(join(dir, 'rv'), { force: true });
    expect(run(['--check'], { FAKE_RV: '' }).out).toMatch(
      /^alarm: Refill-Prüfung: Regelversion nicht ermittelbar/,
    );
  });
});
