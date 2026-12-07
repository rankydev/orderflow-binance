// deploy/bin/db-ctl.sh (DB-Container geordnet neu erstellen, RUNBOOK „DB-Limits anheben") gegen nachgebildete
// Zustände: docker (compose/inspect/exec/ps), systemctl, curl und ssh sind Attrappen. Geprüft: Vorbedingungen
// (Zeitfenster, Refill-Timer/-Lauf, Container, Sperren, fremde Sitzungen, Speicher), apply je DB-Zustand (abweichend/
// aktuell × healthy/gestoppt), abgekoppelter Lauf (Abbruch des Verfolgens, zweiter Aufruf), Reihenfolge CHECKPOINT →
// up, Nachprüfung samt Exit-Codes, `guard` und seine Aufrufer (recorder-ctl.sh, book-ctl.sh, release.sh), Abgleich der
// Erlaubtliste der Sitzungen und der Refill-Zeitpunkte mit Code bzw. Timer-Unit. System-bash (macOS 3.2).
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const ROOT = resolve(import.meta.dirname, '../../..');
const SCRIPT = join(ROOT, 'deploy/bin/db-ctl.sh');
const GIB = 1024 ** 3;
// 2026-12-07 12:30 UTC (außerhalb aller Fenster)
const NOON = Date.UTC(2026, 11, 7, 12, 30) / 1000;

let dir: string;
let fake: string;
let log: string;

function exe(name: string, body: string): void {
  const p = join(fake, name);
  writeFileSync(p, `#!/bin/bash\n${body}\n`);
  chmodSync(p, 0o755);
}
const put = (name: string, v: string) => writeFileSync(join(dir, name), v);
// Zustand vor dem Neuerstellen (ein erfolgreiches `up` der Attrappe stellt Hash, Limit und Zustand auf das Soll um)
function reset(): void {
  put('have', 'oldhash');
  put('mem', String(2 * GIB));
  put('state-orderflow-db', 'running|healthy');
  put('frozen', '');
  rmSync(join(dir, 'state', 'db-apply.rc'), { force: true });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'db-ctl-'));
  fake = join(dir, 'bin');
  mkdirSync(fake);
  mkdirSync(join(dir, 'state'));
  mkdirSync(join(dir, 'run'));
  log = join(dir, 'calls.log');
  writeFileSync(log, '');
  reset();
  put('meminfo', 'MemTotal: 16000000 kB\nMemAvailable: 13000000 kB\n');
  put('running', 'orderflow-db\norderflow-api\norderflow-recorder\n');
  // docker: Zustand in FAKE_DIR (have = Hash-Label des Containers, mem = Limit, state-<name> = Status|Health, running =
  // laufende Container); `compose … up` stellt alles auf das Soll um. SQL je nach Inhalt (aus -c oder stdin).
  exe(
    'docker',
    `D=$FAKE_DIR
if [ "$1" = compose ]; then
  shift
  echo "compose $*" >> "$FAKE_LOG"
  case "$*" in
    "config -q") exit "\${FAKE_CONFIG_RC:-0}" ;;
    "config --hash db") [ -n "\${FAKE_HASH_RC:-}" ] && exit "$FAKE_HASH_RC"; [ -z "\${FAKE_NOHASH:-}" ] && echo "db \${FAKE_WANT:-newhash}" ;;
    "config db")
      printf 'services:\\n  db:\\n    command:\\n      - postgres\\n      - -c\\n      - %s\\n      - -c\\n      - timezone=UTC\\n    cpus: 2\\n    mem_limit: "%s"\\n' \\
        "\${FAKE_WANT_SET:-shared_buffers=1536MB}" "\${FAKE_WANT_MEM:-6442450944}" ;;
    up*)
      sleep "\${FAKE_UP_SLEEP:-0}"
      [ "\${FAKE_UP_RC:-0}" = 0 ] || exit 1
      echo "\${FAKE_WANT:-newhash}" > "$D/have"; echo 6442450944 > "$D/mem"; echo 'running|healthy' > "$D/state-orderflow-db"
      [ -z "\${FAKE_FROZEN_ON_UP:-}" ] || echo "$FAKE_FROZEN_ON_UP" > "$D/frozen" ;;
    *) ;;
  esac
  exit 0
fi
case "$1" in
  inspect)
    if [ "$2" != -f ]; then [ -f "$D/state-$2" ] || grep -qx "$2" "$D/running"; exit $?; fi
    f=$3 c=$4
    if [ -f "$D/state-$c" ]; then st=$(cat "$D/state-$c"); elif grep -qx "$c" "$D/running"; then st='running|healthy'; else exit 1; fi
    case "$f" in
      *State.Status*State.Health*) echo "$st" ;;
      *State.Running*) [ "\${st%%|*}" = running ] && echo true || echo false ;;
      *State.Health*) h=\${st#*|}; echo "\${h:-\${st%%|*}}" ;;
      *config-hash*) cat "$D/have" ;;
      "{{.HostConfig.Memory}}") cat "$D/mem" ;;
      *HostConfig.Memory*) echo "mem=$(cat "$D/mem")|memswap=$(cat "$D/mem")|nanocpus=2000000000|shm=536870912|stop_timeout=120" ;;
      *Config.Cmd*) printf 'postgres\\n-c\\nshared_buffers=1536MB\\n-c\\neffective_cache_size=4GB\\n-c\\nmax_connections=30\\n' ;;
    esac ;;
  ps)
    case "$*" in *service=refill-batch*) printf '%s' "\${FAKE_PS_REFILL:-}" ;; *service=importer*) printf '%s' "\${FAKE_PS_IMPORTER:-}" ;; esac ;;
  stats) echo "usage|orderflow-db|1.2GiB / 2GiB|cpu=3%" ;;
  logs) echo "fake log" ;;
  exec)
    if [ "$2" = orderflow-api ]; then echo "\${FAKE_CAT_AGE:-1000}"; exit 0; fi
    sql=
    prev=
    for a in "$@"; do [ "$prev" = -c ] && sql=$a; prev=$a; done
    [ -n "$sql" ] || sql=$(cat)
    case "$sql" in
      *CHECKPOINT*) echo "sql CHECKPOINT" >> "$FAKE_LOG"; exit "\${FAKE_CKPT_RC:-0}" ;;
      *pg_locks*) printf '%s\\n' "\${FAKE_LOCKS:-}" ;;
      *backend_type*) printf '%s\\n' "\${FAKE_SESS:-}" ;;
      *pg_postmaster_start_time*) echo "2026-12-07T12:31:00Z|$(( $(date +%s) - 100 ))" ;;
      *"to_char(now()"*) echo 2026-12-07T12:30:00Z ;;
      *live_frozen*) cat "$D/frozen" ;;
      *"ohne Einheit"*)
        echo "sql presettings $(printf '%s' "$sql" | grep -o "VALUES .*" | head -1)" >> "$FAKE_LOG"
        printf '%s\\ntimezone|ok\\n' "\${FAKE_PRE:-shared_buffers|ok}" ;;
      *"FROM (VALUES"*)
        echo "sql settings $(printf '%s' "$sql" | grep -o "VALUES .*" | head -1)" >> "$FAKE_LOG"
        printf 'effective_cache_size|4GB|command line|true\\nmax_connections|30|command line|true\\nshared_buffers|1536MB|%s|%s\\n' \\
          "\${FAKE_SRC:-command line}" "\${FAKE_EQ:-true}" ;;
      "SHOW shared_buffers") echo 1536MB ;;
      "SHOW effective_cache_size") echo 4GB ;;
      *"'ingest|'"*) echo "ingest|BTCUSDT|updated=x|last_committed=y|unwritten=0|open_gaps=0" ;;
      *ingest_status*) echo "\${FAKE_REC_OK:-t}" ;;
      *book_status*) echo t ;;
      *) : ;;
    esac ;;
esac
exit 0`,
  );
  exe(
    'systemctl',
    `case "$*" in
  *orderflow-refill.timer*) [ "\${FAKE_TIMER:-0}" = 1 ] ;;
  *orderflow-refill.service*) [ "\${FAKE_REFILL_RUN:-0}" = 1 ] ;;
  *) exit 1 ;;
esac`,
  );
  exe('curl', 'echo 200');
  // flock wie util-linux (macOS hat keins): `flock -n FD` bzw. `flock -n DATEI BEFEHL…`, BSD-Sperre über perl
  exe(
    'flock',
    `exec /usr/bin/perl -MFcntl=:flock -e '
my $nb = 0; while (@ARGV && $ARGV[0] =~ /^-/) { $nb = 1 if shift(@ARGV) eq "-n"; }
my $t = shift @ARGV; my $fh;
if ($t =~ /^\\d+$/) { open($fh, ">&=", $t) or exit 1 } else { open($fh, ">>", $t) or exit 1 }
flock($fh, LOCK_EX | ($nb ? LOCK_NB : 0)) or exit 1;
exit(@ARGV ? system(@ARGV) >> 8 : 0);' -- "$@"`,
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
    OF_COMPOSE: 'docker compose',
    OF_DBCTL_STATE: join(dir, 'state'),
    OF_DBCTL_RUN: join(dir, 'run'),
    OF_DBCTL_NOW: String(NOON),
    OF_DBCTL_MEMINFO: join(dir, 'meminfo'),
    OF_DBCTL_SLEEP_S: '0',
    OF_DBCTL_FOLLOW_S: '0.05',
    OF_DBCTL_RECONNECT_S: '0',
    OF_DBCTL_START_WAIT_S: '0',
    ...extra,
  };
}
const calls = () => readFileSync(log, 'utf8').split('\n').filter(Boolean);
const ups = () => calls().filter((c) => c.startsWith('compose up'));

function run(
  args: string[],
  extra: Record<string, string> = {},
  script = SCRIPT,
  timeout = 30_000,
) {
  const r = spawnSync('bash', [script, ...args], { encoding: 'utf8', env: env(extra), timeout });
  const stdout = r.stdout ?? '';
  return { code: r.status, out: stdout + (r.stderr ?? ''), stdout, calls: calls() };
}

const at = (h: number, m: number) => String(Date.UTC(2026, 11, 7, h, m) / 1000);
const rcFile = () => join(dir, 'state', 'db-apply.rc');
async function waitFor(cond: () => boolean, ms = 15_000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error('Zeitlimit beim Warten');
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe('db-ctl.sh check', () => {
  it('ohne Hindernis: Exit 0, Soll/Ist-Hash und „apply jetzt erlaubt"', () => {
    const r = run(['check']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('hash|soll=newhash|ist=oldhash|abweichend');
    expect(r.stdout).toContain('container|healthy|');
    expect(r.stdout).toContain('status|apply jetzt erlaubt');
    expect(r.stdout).not.toContain('problem|');
    expect(ups()).toEqual([]);
  });

  it('Konfiguration aktuell: Exit 4', () => {
    put('have', 'newhash');
    const r = run(['check']);
    expect(r.code).toBe(4);
    expect(r.stdout).toContain('status|Konfiguration aktuell');
  });

  it('Zeitfenster 05:30–09:30 UTC: Hindernis, --ignore-window übergeht es', () => {
    expect(run(['check'], { OF_DBCTL_NOW: at(5, 30) }).stdout).toContain(
      'problem|Zeitfenster 05:30–09:30',
    );
    expect(run(['check'], { OF_DBCTL_NOW: at(9, 29) }).code).toBe(3);
    expect(run(['check'], { OF_DBCTL_NOW: at(9, 30) }).code).toBe(0);
    expect(run(['check'], { OF_DBCTL_NOW: at(5, 29) }).code).toBe(0);
    expect(run(['check', '--ignore-window'], { OF_DBCTL_NOW: at(7, 0) }).code).toBe(0);
  });

  it('Refill-Timer aktiv: 15 min vor bis 5 min nach einem Zeitpunkt gesperrt; laufender Refill immer', () => {
    expect(run(['check'], { FAKE_TIMER: '1', OF_DBCTL_NOW: at(11, 45) }).stdout).toContain(
      'Refill-Timer-Zeitpunkt 12:00',
    );
    expect(run(['check'], { FAKE_TIMER: '1', OF_DBCTL_NOW: at(12, 4) }).code).toBe(3);
    expect(run(['check'], { FAKE_TIMER: '1', OF_DBCTL_NOW: at(12, 5) }).code).toBe(0);
    expect(run(['check'], { FAKE_TIMER: '1', OF_DBCTL_NOW: at(11, 44) }).code).toBe(0);
    expect(run(['check'], { FAKE_TIMER: '0', OF_DBCTL_NOW: at(11, 50) }).code).toBe(0);
    const r = run(['check', '--ignore-window'], { FAKE_REFILL_RUN: '1' });
    expect(r.code).toBe(3);
    expect(r.stdout).toContain('problem|Refill-Lauf aktiv');
  });

  it('Container, Sperren, fremde Sitzungen, DB ungesund: je eine problem-Zeile', () => {
    const r = run(['check'], {
      FAKE_PS_REFILL: 'abc123\n',
      FAKE_PS_IMPORTER: 'def456\n',
      FAKE_LOCKS: '7042025 pid=77',
      FAKE_SESS: 'orderflow-recorder-finalise pid=88 of_recorder active',
    });
    expect(r.code).toBe(3);
    expect(r.stdout).toContain('problem|Container des Dienstes refill-batch läuft: abc123');
    expect(r.stdout).toContain('problem|Container des Dienstes importer läuft: def456');
    expect(r.stdout).toContain('problem|Sperre gehalten');
    expect(r.stdout).toContain('7042025 pid=77');
    expect(r.stdout).toContain('problem|fremde DB-Sitzung');
    expect(r.stdout).toContain('status|apply jetzt NICHT erlaubt');
    put('state-orderflow-db', 'running|starting');
    expect(run(['check']).stdout).toContain('problem|orderflow-db nicht healthy (starting)');
  });

  it('Speicher: Zuwachs des Limits + 1 GiB Reserve muss in MemAvailable passen', () => {
    // Zuwachs 4096 MB + 1024 MB Reserve = 5120 MB
    put('meminfo', 'MemAvailable: 5242879 kB\n'); // 5119 MB
    const r = run(['check']);
    expect(r.code).toBe(3);
    expect(r.stdout).toContain('problem|zu wenig freier Speicher: MemAvailable 5119 MB < 5120 MB');
    put('meminfo', 'MemAvailable: 5242880 kB\n'); // 5120 MB
    expect(run(['check']).code).toBe(0);
    // Rückweg (Senkung auf 2 GiB): nur die Reserve
    put('mem', String(6 * GIB));
    put('meminfo', 'MemAvailable: 1048576 kB\n');
    expect(run(['check'], { FAKE_WANT_MEM: String(2 * GIB) }).code).toBe(0);
  });
});

describe('db-ctl.sh apply', () => {
  it('Erfolg: CHECKPOINT vor `up … -t 120 db`, Einstellungen geprüft, Exit 0', () => {
    const r = run(['apply'], { OF_DBCTL_RECONNECT_S: '5' });
    expect(r.code, r.out).toBe(0);
    const ck = r.calls.indexOf('sql CHECKPOINT');
    const up = r.calls.findIndex((c) => c.startsWith('compose up'));
    expect(ck).toBeGreaterThanOrEqual(0);
    expect(up).toBeGreaterThan(ck);
    expect(r.calls[up]).toBe('compose up -d --no-deps --wait --wait-timeout 300 -t 120 db');
    expect(r.calls.find((c) => c.startsWith('sql settings'))).toContain(
      "('shared_buffers','1536MB'),('effective_cache_size','4GB'),('max_connections','30')",
    );
    expect(r.stdout).toContain('show|shared_buffers|1536MB');
    expect(r.stdout).toContain('show|effective_cache_size|4GB');
    expect(r.stdout).toContain('Recorder wieder verbunden');
    expect(r.stdout).toContain('API wieder verbunden');
    expect(r.stdout).toContain('frozen|keiner');
    expect(readFileSync(rcFile(), 'utf8').trim()).toBe('0');
    expect(existsSync(join(dir, 'run', 'orderflow-db-apply.pid'))).toBe(false);
    // Log nicht weltlesbar (H-f)
    expect(statSync(join(dir, 'state', 'db-apply.log')).mode & 0o777).toBe(0o640);
  });

  it('Hindernis: Exit 3, nichts geändert (kein CHECKPOINT, kein up)', () => {
    const r = run(['apply'], { FAKE_LOCKS: '7042029 pid=5' });
    expect(r.code).toBe(3);
    expect(r.calls).not.toContain('sql CHECKPOINT');
    expect(ups()).toEqual([]);
  });

  it('Konfiguration aktuell, DB healthy: kein up, aber volle Nachprüfung', () => {
    put('have', 'newhash');
    const r = run(['apply']);
    expect(r.code, r.out).toBe(0);
    expect(ups()).toEqual([]);
    expect(r.calls).not.toContain('sql CHECKPOINT');
    expect(r.out).toContain('nur Nachprüfung');
    expect(r.calls.some((c) => c.startsWith('sql settings'))).toBe(true);
  });

  it('Konfiguration aktuell, DB gestoppt (abgebrochener Lauf): Wiederanlauf mit up, dann Nachprüfung (B2)', () => {
    put('have', 'newhash');
    put('state-orderflow-db', 'created|');
    const r = run(['apply']);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('Wiederanlauf');
    expect(ups()).toHaveLength(1);
    expect(r.calls).not.toContain('sql CHECKPOINT');
    expect(r.calls.some((c) => c.startsWith('sql settings'))).toBe(true);
  });

  it('Konfiguration weicht ab, DB gestoppt: Wiederanlauf mit neuer Konfiguration nur nach Speicherprüfung', () => {
    put('state-orderflow-db', 'exited|');
    put('meminfo', 'MemAvailable: 1048576 kB\n');
    const a = run(['apply']);
    expect(a.code).toBe(3);
    expect(ups()).toEqual([]);
    put('meminfo', 'MemAvailable: 13000000 kB\n');
    const b = run(['apply']);
    expect(b.code, b.out).toBe(0);
    expect(ups()).toHaveLength(1);
    expect(b.calls).not.toContain('sql CHECKPOINT');
  });

  it('DB läuft, aber ungesund: Exit 1, nichts geändert', () => {
    put('state-orderflow-db', 'running|unhealthy');
    const r = run(['apply']);
    expect(r.code).toBe(1);
    expect(ups()).toEqual([]);
  });

  it('psql-Fehler vor der ersten Änderung: Exit 1 (nicht 2), kein up (H2)', () => {
    const r = run(['apply'], { FAKE_CKPT_RC: '2' });
    expect(r.code).toBe(1);
    expect(r.out).toContain('CHECKPOINT fehlgeschlagen – nichts geändert');
    expect(ups()).toEqual([]);
  });

  it('Soll-Hash nicht ermittelbar: Exit 1, nichts geändert', () => {
    const r = run(['apply'], { FAKE_NOHASH: '1' });
    expect(r.code).toBe(1);
    expect(r.out).toContain('Soll-Hash nicht ermittelbar');
    expect(ups()).toEqual([]);
  });

  it('DB wird nicht healthy: Exit 1', () => {
    expect(run(['apply'], { FAKE_UP_RC: '1' }).code).toBe(1);
  });

  it('Einstellung nicht aus der Befehlszeile bzw. anderer Wert: Exit 1', () => {
    const a = run(['apply'], { FAKE_SRC: 'configuration file' });
    expect(a.code).toBe(1);
    expect(a.out).toContain('shared_buffers=1536MB nicht aus der Befehlszeile');
    reset();
    const b = run(['apply'], { FAKE_EQ: 'false' });
    expect(b.code).toBe(1);
    expect(b.out).toContain('shared_buffers=1536MB ≠ Befehl');
  });

  it('Client nicht wieder da (Recorder, API-Katalog, oi-recorder) bzw. neu eingefrorener Tag: Exit 2 (H3)', () => {
    const a = run(['apply'], { FAKE_REC_OK: 'f' });
    expect(a.code).toBe(2);
    expect(a.out).toContain('Recorder=0');
    reset();
    const b = run(['apply'], { FAKE_CAT_AGE: '999999' });
    expect(b.code).toBe(2);
    expect(b.out).toContain('API=0');
    reset();
    put('running', 'orderflow-db\norderflow-api\norderflow-oi-recorder\n');
    put('state-orderflow-oi-recorder', 'running|unhealthy');
    const c = run(['apply']);
    expect(c.code).toBe(2);
    expect(c.out).toContain('oi=0');
    reset();
    put('running', 'orderflow-db\norderflow-api\n');
    rmSync(join(dir, 'state-orderflow-oi-recorder'));
    const d = run(['apply'], { FAKE_FROZEN_ON_UP: 'BTCUSDT 2026-12-07: Schreibfehler' });
    expect(d.code).toBe(2);
    expect(d.out).toContain('Recorder-Tag neu eingefroren');
  });

  it('Recorder läuft nicht: wird nicht verlangt', () => {
    put('running', 'orderflow-db\norderflow-api\n');
    expect(run(['apply'], { FAKE_REC_OK: 'f' }).code).toBe(0);
  });

  it('abgekoppelt: Abbruch des Verfolgens beendet den Lauf nicht; der zweite apply prüft nur nach (B2)', async () => {
    const r = run(['apply'], { FAKE_UP_SLEEP: '2' }, SCRIPT, 700);
    expect(r.code).not.toBe(0); // vom Zeitlimit beendet (SIGTERM an das Verfolgen)
    expect(existsSync(rcFile())).toBe(false);
    await waitFor(() => existsSync(rcFile()));
    expect(readFileSync(rcFile(), 'utf8').trim()).toBe('0');
    expect(readFileSync(join(dir, 'state', 'db-apply.log'), 'utf8')).toContain('fertig');
    expect(ups()).toHaveLength(1);
    expect(run(['log']).stdout).toContain('status|beendet, Exit 0');
    const again = run(['apply']);
    expect(again.code, again.out).toBe(0);
    expect(again.out).toContain('nur Nachprüfung');
    expect(ups()).toHaveLength(1);
  });

  it('zweiter apply während eines laufenden: verfolgt ihn statt neu zu starten', async () => {
    const first = spawn('bash', [SCRIPT, 'apply'], {
      env: env({ FAKE_UP_SLEEP: '2' }),
      stdio: 'ignore',
    });
    const done = new Promise((r) => first.on('exit', r));
    await waitFor(() => calls().includes('sql CHECKPOINT'));
    const second = run(['apply']);
    expect(second.out).toContain('apply läuft bereits');
    expect(second.code, second.out).toBe(0);
    await done;
    expect(ups()).toHaveLength(1);
  });

  it('unbekannter Unterbefehl/Schalter: Exit 64', () => {
    expect(run(['restart']).code).toBe(64);
    expect(run(['apply', '--force']).code).toBe(64);
  });
});

describe('db-ctl.sh Nachreview (N1, H-a, H-b, H-d, H-j)', () => {
  const runDir = () => join(dir, 'run');

  it('verwaiste PID-Datei mit fremder lebender PID: apply startet trotzdem und endet (N1)', async () => {
    const other = spawn('sleep', ['30'], { stdio: 'ignore' });
    try {
      writeFileSync(join(runDir(), 'orderflow-db-apply.pid'), `${other.pid}\n`);
      writeFileSync(join(runDir(), 'orderflow-db-apply.lock'), '');
      const r = run(['apply'], {}, SCRIPT, 20_000);
      expect(r.code, r.out).toBe(0);
      expect(r.out).not.toContain('läuft bereits');
      expect(ups()).toHaveLength(1);
      expect(run(['log']).stdout).toContain('status|beendet, Exit 0');
    } finally {
      other.kill();
    }
  });

  it('Sperre gehalten (anderer Lauf): zweiter Start legt keinen eigenen Lauf an, auch nicht direkt über __run-apply', async () => {
    const holder = spawn('flock', ['-n', join(runDir(), 'orderflow-db-apply.lock'), 'sleep', '3'], {
      env: env(),
      stdio: 'ignore',
    });
    const gone = new Promise((r) => holder.on('exit', r));
    await new Promise((r) => setTimeout(r, 300));
    const direct = run(['__run-apply']);
    expect(direct.code).toBe(1);
    expect(direct.out).toContain('hält die Sperre');
    expect(ups()).toEqual([]);
    expect(existsSync(rcFile())).toBe(false); // der Verlierer fasst Ergebnis/PID nicht an
    expect(run(['log']).stdout).toContain('status|läuft');
    await gone;
  });

  it('check meldet fehlendes flock; apply verweigert ohne flock (N1)', () => {
    rmSync(join(fake, 'flock'));
    const r = run(['check']);
    expect(r.code).toBe(3);
    expect(r.stdout).toContain('problem|flock fehlt (Paket util-linux)');
    const a = run(['apply']);
    expect(a.code).toBe(1);
    expect(a.out).toContain('flock fehlt');
    expect(ups()).toEqual([]);
  });

  it('Zeitlimit beim Verfolgen: Exit 5 mit Hinweis, der Lauf am Server endet trotzdem (H-d)', async () => {
    const r = run(['apply'], { FAKE_UP_SLEEP: '3', OF_DBCTL_FOLLOW_MAX_S: '1' });
    expect(r.code).toBe(5);
    expect(r.out).toContain('der Lauf am Server läuft weiter');
    expect(r.out).toContain('deploy/db.sh log');
    await waitFor(() => existsSync(rcFile()));
    expect(readFileSync(rcFile(), 'utf8').trim()).toBe('0');
  });

  it('compose config --hash scheitert: check meldet es, apply und guard brechen mit Meldung ab (H-a)', () => {
    const c = run(['check'], { FAKE_HASH_RC: '1' });
    expect(c.code).toBe(3);
    expect(c.stdout).toContain('problem|Soll-Hash der db-Konfiguration nicht ermittelbar');
    const a = run(['apply'], { FAKE_HASH_RC: '1' });
    expect(a.code).toBe(1);
    expect(a.out).toContain('Soll-Hash nicht ermittelbar');
    const g = run(['guard'], { FAKE_HASH_RC: '1' });
    expect(g.code).toBe(1);
    expect(g.out).toContain('nicht ermittelbar');
  });

  it('check prüft den Soll-Befehl vorab gegen pg_settings; unprüfbare Werte sind ein Hindernis (H-b)', () => {
    const ok = run(['check']);
    expect(ok.calls.find((c) => c.startsWith('sql presettings'))).toContain(
      "('shared_buffers','1536MB'),('timezone','UTC')",
    );
    const bad = run(['check'], {
      FAKE_PRE: 'shared_buffers|Speicherwert ohne Einheit oder ungültig',
    });
    expect(bad.code).toBe(3);
    expect(bad.stdout).toContain(
      'problem|Soll-Befehl: Einstellung nicht prüfbar: shared_buffers|Speicherwert ohne Einheit',
    );
    const quote = run(['check'], { FAKE_WANT_SET: 'log_line_prefix=%m' });
    expect(quote.code).toBe(3);
    expect(quote.stdout).toContain(
      'problem|Soll-Befehl (command: in compose.prod.yml) nicht prüfbar',
    );
    // negative und Listenwerte sind zugelassen (z. B. autovacuum_work_mem=-1)
    const neg = run(['check'], { FAKE_WANT_SET: 'autovacuum_work_mem=-1' });
    expect(neg.calls.filter((c) => c.startsWith('sql presettings')).at(-1)).toContain(
      "('autovacuum_work_mem','-1')",
    );
  });

  it('eingefrorene Tage werden je Tag verglichen: ein finalisierter fällt weg ohne Alarm, ein neuer alarmiert (H-j)', () => {
    put('running', 'orderflow-db\norderflow-api\n');
    put('frozen', 'BTCUSDT 2026-12-05: alt\nETHUSDT 2026-12-06: alt\n');
    const a = run(['apply'], { FAKE_FROZEN_ON_UP: 'ETHUSDT 2026-12-06: alt' });
    expect(a.code, a.out).toBe(0);
    expect(a.stdout).toContain('frozen|ETHUSDT 2026-12-06: alt');
    reset();
    put('frozen', 'ETHUSDT 2026-12-06: alt\n');
    const b = run(['apply'], {
      FAKE_FROZEN_ON_UP: 'ETHUSDT 2026-12-06: alt\nBTCUSDT 2026-12-07: neu',
    });
    expect(b.code).toBe(2);
    expect(b.out).toContain('Recorder-Tag neu eingefroren: BTCUSDT 2026-12-07: neu');
  });
});

describe('db-ctl.sh guard und seine Aufrufer (S1, S4)', () => {
  it('abweichend: 3; gleich: 0; Soll-Hash leer: 1; Notweg OF_ALLOW_DB_RECREATE=1: 0 mit Warnung; keine DB: 0', () => {
    const a = run(['guard']);
    expect(a.code).toBe(3);
    expect(a.out).toContain('deploy/db.sh apply');
    put('have', 'newhash');
    expect(run(['guard']).code).toBe(0);
    expect(run(['guard'], { FAKE_NOHASH: '1' }).code).toBe(1);
    const w = run(['guard'], { FAKE_NOHASH: '1', OF_ALLOW_DB_RECREATE: '1' });
    expect(w.code).toBe(0);
    expect(w.out).toContain('WARNUNG: OF_ALLOW_DB_RECREATE=1');
    put('have', 'oldhash');
    expect(run(['guard'], { OF_ALLOW_DB_RECREATE: '1' }).code).toBe(0);
    put('running', 'orderflow-api\n');
    rmSync(join(dir, 'state-orderflow-db'));
    expect(run(['guard']).code).toBe(0);
  });

  const ctl = (name: string, args: string[], rc: number) => {
    exe('guard', `echo "guard" >> "$FAKE_LOG"; exit ${rc}`);
    mkdirSync(join(dir, 'data', 'live'), { recursive: true });
    writeFileSync(log, '');
    return run(
      args,
      { OF_DB_CTL: join(fake, 'guard'), OF_DATA: join(dir, 'data') },
      join(ROOT, 'deploy/bin', name),
    );
  };

  it('recorder-ctl.sh: catchup, repair-dry und start brechen bei abweichender DB ab, ohne compose aufzurufen', () => {
    for (const args of [['catchup', 'import', '--x'], ['repair-dry'], ['start', '1']]) {
      const r = ctl('recorder-ctl.sh', args, 3);
      expect(r.code, args.join(' ')).toBe(3);
      expect(r.calls).toEqual(['guard']);
    }
    const ok = ctl('recorder-ctl.sh', ['catchup', 'import', '--x'], 0);
    expect(ok.calls[0]).toBe('guard');
    expect(ok.calls[1]).toMatch(/^compose run --rm -T importer /);
  });

  it('book-ctl.sh: verify, oi-import, funding-import brechen bei abweichender DB ab', () => {
    // migrated(): psql liefert „1" (Migration vorhanden)
    exe(
      'docker',
      `if [ "$1" = compose ]; then shift; echo "compose $*" >> "$FAKE_LOG"; exit 0; fi
[ "$1" = exec ] && echo 1
exit 0`,
    );
    for (const args of [
      ['verify', '2026-11-01T00:00:00Z', '2026-11-01T01:00:00Z', 'BTCUSDT'],
      ['oi-import', '2026-11-01', '2026-11-02', 'BTCUSDT'],
      ['funding-import', '2026-09', '2026-10', 'BTCUSDT'],
    ]) {
      const r = ctl('book-ctl.sh', args, 3);
      expect(r.code, args[0]).toBe(3);
      expect(r.calls, args[0]).toEqual(['guard']);
      const ok = ctl('book-ctl.sh', args, 0);
      expect(ok.calls[0], args[0]).toBe('guard');
      expect(
        ok.calls.some((c) => c.startsWith('compose run --rm -T')),
        args[0],
      ).toBe(true);
    }
  });

  // release.sh --rollback (ohne lokales Release) bis zur Sperre: ssh liefert die Vorprüfung bzw. schluckt den Rest
  function release(pre: string, extra: Record<string, string> = {}) {
    put('pre', pre);
    writeFileSync(log, '');
    exe(
      'ssh',
      `case "$*" in *config-hash*) cat "$FAKE_DIR/pre" ;; *) echo "remote-main" >> "$FAKE_LOG" ;; esac
exit 0`,
    );
    const r = spawnSync(
      'bash',
      [join(ROOT, 'deploy/release.sh'), 'test@example.invalid', '--rollback'],
      {
        encoding: 'utf8',
        env: { ...env(extra), OF_YES: '1' },
      },
    );
    return { code: r.status, out: r.stdout + r.stderr, main: calls().includes('remote-main') };
  }
  const pre = (want: string, have: string) =>
    `target|id|20261201T000000Z-abc\ndb|want|${want}\ndb|have|${have}\ndb|exists|yes\nbk|running|false\noi|running|false\nrec|running|false\n`;

  it('release.sh: Sperre bei abweichender bzw. nicht ermittelbarer db-Konfiguration; Notweg mit Warnung', () => {
    const a = release(pre('newhash', 'oldhash'));
    expect(a.code).toBe(1);
    expect(a.out).toContain('ungeprüft neu erstellen');
    expect(a.main).toBe(false);
    const b = release(pre('', 'oldhash'));
    expect(b.code).toBe(1);
    expect(b.out).toContain('nicht ermittelbar');
    expect(b.main).toBe(false);
    const c = release(pre('newhash', 'oldhash'), { OF_ALLOW_DB_RECREATE: '1' });
    expect(c.out).toContain('OF_ALLOW_DB_RECREATE=1: fortgesetzt');
    expect(c.main, c.out).toBe(true);
    const d = release(pre('samehash', 'samehash'));
    expect(d.out).not.toContain('db-Konfiguration');
    expect(d.main, d.out).toBe(true);
  });
});

describe('Abgleich mit Code und Timer', () => {
  const script = readFileSync(SCRIPT, 'utf8');

  it('Erlaubtliste der Sitzungen = application_name der Dauerverbindungen aller Dienste (B1)', () => {
    const allowed = [...script.match(/^SERVICE_APPS="(.*)"$/m)![1]!.matchAll(/'([a-z-]+)'/g)].map(
      (m) => m[1],
    );
    // je Dienst mit Dauerverbindung (compose: api, recorder, book-recorder, oi-recorder, funding-recorder)
    const sources: [string, RegExp][] = [
      ['apps/api/src/db.ts', /applicationName = '([a-z-]+)'/g],
      ['apps/api/src/main.ts', /createPool\([^)]*'([a-z-]+)'/g],
      ['apps/recorder/src/livewriter.ts', /applicationName: '([a-z-]+)'/g],
      ['apps/book-recorder/src/writer.ts', /applicationName: '([a-z-]+)'/g],
      ['apps/book-recorder/src/oi/store.ts', /applicationName: '([a-z-]+)'/g],
      ['apps/book-recorder/src/funding/store.ts', /applicationName: '([a-z-]+)'/g],
    ];
    const used = sources.flatMap(([f, re]) =>
      [...readFileSync(join(ROOT, f), 'utf8').matchAll(re)].map((m) => m[1]),
    );
    expect([...new Set(used)].sort()).toEqual([...allowed].sort());
    // kurzlebige Werkzeuge (Finalisierung, Importer, Refill, Migration/Standard) stehen nicht darin
    for (const n of [
      'orderflow-recorder-finalise',
      'orderflow-refill',
      'orderflow-db-tools',
      'orderflow-oi-import',
    ])
      expect(allowed).not.toContain(n);
  });

  it('Refill-Zeitpunkte = OnCalendar von orderflow-refill.timer (H9)', () => {
    const hours = script
      .match(/^REFILL_HOURS="([0-9 ]+)"$/m)![1]!
      .split(' ')
      .map(Number);
    const timer = readFileSync(join(ROOT, 'deploy/systemd/orderflow-refill.timer'), 'utf8');
    const cal = timer
      .match(/^OnCalendar=\*-\*-\* ([0-9,]+):00:00 UTC$/m)![1]!
      .split(',')
      .map(Number);
    expect(hours).toEqual(cal);
  });
});
