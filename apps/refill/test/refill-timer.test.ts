// Steuerskript des täglichen Refill-Laufs (deploy/bin/orderflow-refill, systemd orderflow-refill.timer) gegen
// nachgebildete Zustände: docker (psql/ps), curl (Vision), flock und book-ctl.sh sind Attrappen. Geprüft: welche
// Symbol-Tage gewählt werden, Exit 3 (vertagen), fehlende Vision-Datei, paralleler Lauf, Fehlschlag, SIGTERM und
// die Monitor-Prüfung (--check). Läuft mit dem System-bash (macOS 3.2 wie Ubuntu 5.x).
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
  // docker: ps → FAKE_PS; exec … psql → je nach SQL Sperre / Monitor-Zeilen / Kandidaten (FAKE_PSQL_RC ≠ 0: Fehler)
  exe(
    'docker',
    `echo "docker $1" >> "$FAKE_LOG"
case "$1" in
  ps) printf '%s' "\${FAKE_PS:-}" ;;
  exec)
    sql=$(cat)
    [ "\${FAKE_PSQL_RC:-0}" = 0 ] || { echo "psql: connection refused" >&2; exit "$FAKE_PSQL_RC"; }
    if [ -f "$FAKE_DIR/psql-fail-after" ]; then
      n=$(grep -c '^docker exec' "$FAKE_LOG")
      [ "$n" -le "$(cat "$FAKE_DIR/psql-fail-after")" ] || { echo "psql: connection refused" >&2; exit 2; }
    fi
    case "$sql" in
      *pg_locks*) echo "\${FAKE_LOCK:-0}" ;;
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
  // book-ctl.sh: protokolliert den Aufruf; Exit-Codes der Reihe nach aus FAKE_DIR/rcs (Standard 0)
  exe(
    'ctl',
    `echo "ctl $*" >> "$FAKE_LOG"
[ "$1" = refill-stop ] && exit 0
n=$(grep -c '^ctl refill-backfill' "$FAKE_LOG")
rc=$(sed -n "\${n}p" "$FAKE_DIR/rcs" 2>/dev/null); rc=\${rc:-0}
case "$rc" in
  sleep) sleep 20; exit 0 ;;
  lock) echo "ein anderer Refill-Lauf hält die Sperre 7042029 – abgebrochen" >&2; exit 1 ;;
  0) echo "{\\"symbol\\":\\"$4\\",\\"day\\":\\"$2\\",\\"state\\":\\"ok\\"}" ;;
  3) echo "[refill] angehalten vor $4 $2: Ruhefenster" >&2 ;;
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
    OF_REFILL_DB_WAIT_S: '0',
    ...extra,
  };
}

function run(args: string[] = [], extra: Record<string, string> = {}) {
  const r = spawnSync('bash', [SCRIPT, ...args], { env: env(extra), encoding: 'utf8' });
  const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean);
  return {
    code: r.status,
    out: r.stdout + r.stderr,
    runs: calls.filter((c) => c.startsWith('ctl ')).map((c) => c.slice(4)),
    calls,
  };
}

/** Kandidatenzeilen: Tag|Folgetag|Folgetag abgeschlossen|Symbol|state|run_state|Rohdaten vollständig */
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
  it('wählt fehlende und nachholbare tail_pending-Tage, älteste zuerst, nie ok/refused/abgelaufene/übersprungene', () => {
    rows(
      '2026-11-25|2026-11-26|true|BTCUSDT|none|failed|false', // Rohdaten abgelaufen
      '2026-12-01|2026-12-02|true|BTCUSDT|missing|-|true', // Vision des Tages fehlt
      '2026-12-02|2026-12-03|true|ETHUSDT|tail_pending|refused|true', // Überschreibschutz → von Hand
      '2026-12-03|2026-12-04|true|BTCUSDT|missing|-|true', // in refill.skip
      '2026-12-04|2026-12-05|true|BTCUSDT|ok|done|true',
      '2026-12-04|2026-12-05|true|ETHUSDT|tail_pending|done|true', // Folgetag-Datei da → fällig
      '2026-12-05|2026-12-06|true|BTCUSDT|tail_pending|done|true', // Folgetag-Datei fehlt noch
      '2026-12-06|2026-12-07|false|BTCUSDT|tail_pending|done|true', // gestern, Folgetag offen → nichts
      '2026-12-06|2026-12-07|false|ETHUSDT|none|failed|true', // gestern, fehlgeschlagen → neu
    );
    writeFileSync(join(dir, 'refill.skip'), '# Buchausfall\n2026-12-03 BTCUSDT\n');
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
    expect(r.out).toContain('2 von 2 fälligen Symbol-Tagen gerechnet, Exit 0');
    // nie --redo/--allow-degrade/--force
    expect(r.runs.join(' ')).not.toMatch(/--/);
  });

  it('nichts fällig: kein Batch-Aufruf, Exit 0', () => {
    rows(
      '2026-12-05|2026-12-06|true|BTCUSDT|ok|done|true',
      '2026-12-06|2026-12-07|false|BTCUSDT|tail_pending|done|true',
    );
    const r = run();
    expect(r.code).toBe(0);
    expect(r.runs).toEqual([]);
    expect(r.out).toContain('nichts zu tun');
  });

  it('Vision-Datei fehlt überall: wartet (Exit 0), der nächste Zeitpunkt versucht es erneut', () => {
    rows('2026-12-06|2026-12-07|false|BTCUSDT|missing|-|true');
    vision();
    const r = run();
    expect(r.code).toBe(0);
    expect(r.runs).toEqual([]);
    expect(r.out).toContain('wartet auf Vision-Dateien');
    expect(r.calls).toContain('curl BTCUSDT-aggTrades-2026-12-06');
  });
});

describe('orderflow-refill: Fehlerfälle', () => {
  const two = [
    '2026-12-05|2026-12-06|true|BTCUSDT|missing|-|true',
    '2026-12-05|2026-12-06|true|ETHUSDT|missing|-|true',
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

  it('Fehlschlag eines Symbol-Tags: übrige laufen weiter, Exit 1 (Unit failed → Monitor)', () => {
    rcs('1', '0');
    const r = run();
    expect(r.code).toBe(1);
    expect(r.runs).toHaveLength(2);
    expect(r.out).toContain('BTCUSDT 2026-12-05: FEHLGESCHLAGEN (Exit 1)');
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

  it('Sperrprüfung scheitert (DB weg) mitten im Lauf: Abbruch mit Exit 1', () => {
    // erste Abfrage (Kandidaten) gelingt, danach ist die DB weg
    writeFileSync(join(dir, 'psql-fail-after'), '1');
    const r = run();
    expect(r.code).toBe(1);
    expect(r.runs).toEqual([]);
    expect(r.out).toContain('Sperrprüfung (DB) fehlgeschlagen – Abbruch');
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

  it('DB nicht erreichbar: wiederholt, dann Exit 1', () => {
    const r = run([], { FAKE_PSQL_RC: '2', OF_REFILL_DB_TRIES: '2' });
    expect(r.code).toBe(1);
    expect(r.calls.filter((c) => c === 'docker exec')).toHaveLength(2);
    expect(r.out).toContain('DB-Abfrage fehlgeschlagen (2 Versuche');
  });

  it('SIGTERM während eines Laufs beendet den Container (refill-stop)', async () => {
    rcs('sleep');
    const p = spawn('bash', [SCRIPT], { env: env() });
    let out = '';
    p.stdout.on('data', (b: Buffer) => (out += b.toString()));
    const deadline = Date.now() + 10_000;
    while (!readFileSync(log, 'utf8').includes('ctl refill-backfill') && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 50));
    p.kill('SIGTERM');
    const code = await new Promise<number | null>((r) => p.on('exit', (c) => r(c)));
    expect(code).toBe(143);
    expect(readFileSync(log, 'utf8')).toContain('ctl refill-stop');
    expect(out).toContain('SIGTERM');
  }, 15_000);
});

describe('orderflow-refill --check (Monitor)', () => {
  function checkRows(...r: string[]): void {
    writeFileSync(join(dir, 'check-rows'), r.join('\n') + '\n');
  }

  it('meldet überfällige und failed/refused-Tage mit Restzeit, nicht frische oder übersprungene', () => {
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
      /^alarm: 3 Symbol-Tag\(e\) nicht ok, kürzeste Restzeit der Rohdaten ≈ 9 Tag\(e\)/,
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

  it('alles in Ordnung: keine Ausgabe; DB-Fehler: alarm und Exit 1', () => {
    checkRows('BTCUSDT|2026-12-06|tail_pending|done|false|13|2026-12-20');
    expect(run(['--check']).out).toBe('');
    const bad = run(['--check'], { FAKE_PSQL_RC: '2' });
    expect(bad.code).toBe(1);
    expect(bad.out).toContain('alarm: Refill-Prüfung: DB-Abfrage fehlgeschlagen');
  });
});
