// deploy/bin/db-ctl.sh (DB-Container geordnet neu erstellen, RUNBOOK „DB-Limits anheben") gegen nachgebildete
// Zustände: docker (compose/inspect/exec/ps), systemctl und curl sind Attrappen. Geprüft: Vorbedingungen (Zeitfenster,
// Refill-Timer/-Lauf, Container, Sperren, fremde Sitzungen, Speicher), „nichts zu tun", Reihenfolge CHECKPOINT → up
// (nur db, --no-deps), Nachprüfung der Einstellungen und der Wiederverbindung samt Exit-Codes. System-bash (macOS 3.2).
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = resolve(import.meta.dirname, '../../../deploy/bin/db-ctl.sh');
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

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'db-ctl-'));
  fake = join(dir, 'bin');
  mkdirSync(fake);
  log = join(dir, 'calls.log');
  writeFileSync(log, '');
  reset();
  writeFileSync(join(dir, 'meminfo'), 'MemTotal: 16000000 kB\nMemAvailable: 13000000 kB\n');
  // docker: Zustand in FAKE_DIR (have = Hash des laufenden Containers, mem = sein Limit); `compose … up` stellt beides
  // auf das Soll um. SQL je nach Inhalt (aus -c oder stdin).
  exe(
    'docker',
    `D=$FAKE_DIR
if [ "$1" = compose ]; then
  shift
  echo "compose $*" >> "$FAKE_LOG"
  case "$*" in
    "config -q") exit "\${FAKE_CONFIG_RC:-0}" ;;
    "config --hash db") echo "db \${FAKE_WANT:-newhash}" ;;
    "config db") printf 'services:\\n  db:\\n    cpus: 2\\n    mem_limit: "%s"\\n' "\${FAKE_WANT_MEM:-6442450944}" ;;
    up*) [ "\${FAKE_UP_RC:-0}" = 0 ] || exit 1; echo "\${FAKE_WANT:-newhash}" > "$D/have"; echo 6442450944 > "$D/mem" ;;
  esac
  exit 0
fi
case "$1" in
  inspect)
    f=$3 c=$4
    case "$f" in
      *State.Running*) grep -qx "$c" "$D/running" 2>/dev/null && echo true || { echo false; exit 0; } ;;
      *State.Health*) if grep -qx "$c" "$D/running" 2>/dev/null; then cat "$D/health-$c" 2>/dev/null || echo healthy; else exit 1; fi ;;
      *config-hash*) cat "$D/have" ;;
      "{{.HostConfig.Memory}}") cat "$D/mem" ;;
      *HostConfig.Memory*) echo "mem=$(cat "$D/mem")|memswap=$(cat "$D/mem")|nanocpus=2000000000|shm=268435456|stop_timeout=120" ;;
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
      *CHECKPOINT*) echo "sql CHECKPOINT" >> "$FAKE_LOG" ;;
      *pg_locks*) printf '%s\\n' "\${FAKE_LOCKS:-}" ;;
      *backend_type*) printf '%s\\n' "\${FAKE_SESS:-}" ;;
      *to_char*) echo 2026-12-07T12:30:00Z ;;
      *extract*) echo "$(( $(date +%s) - 100 ))" ;;
      *"FROM (VALUES"*)
        echo "sql settings $(printf '%s' "$sql" | grep -o "VALUES .*" | head -1)" >> "$FAKE_LOG"
        printf 'effective_cache_size|4GB|command line|true\\nmax_connections|30|command line|true\\nshared_buffers|1536MB|%s|%s\\n' \\
          "\${FAKE_SRC:-command line}" "\${FAKE_EQ:-true}" ;;
      "SHOW shared_buffers") echo 1536MB ;;
      "SHOW effective_cache_size") echo 4GB ;;
      *"'orderflow-recorder'"*) echo "\${FAKE_REC_OK:-t}" ;;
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
  writeFileSync(join(dir, 'running'), 'orderflow-db\norderflow-api\norderflow-recorder\n');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function run(args: string[], extra: Record<string, string> = {}) {
  const r = spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    env: {
      PATH: `${fake}:/usr/bin:/bin`,
      FAKE_LOG: log,
      FAKE_DIR: dir,
      OF_ROOT: dir,
      OF_COMPOSE: 'docker compose',
      OF_DBCTL_NOW: String(NOON),
      OF_DBCTL_MEMINFO: join(dir, 'meminfo'),
      OF_DBCTL_SLEEP_S: '0',
      OF_DBCTL_RECONNECT_S: '0',
      ...extra,
    },
  });
  const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean);
  return { code: r.status, out: r.stdout, err: r.stderr, calls };
}

// Zustand vor dem Neuerstellen (ein erfolgreiches `up` der Attrappe stellt Hash und Limit auf das Soll um)
function reset(): void {
  writeFileSync(join(dir, 'have'), 'oldhash');
  writeFileSync(join(dir, 'mem'), String(2 * GIB));
}

const at = (h: number, m: number) => String(Date.UTC(2026, 11, 7, h, m) / 1000);

describe('db-ctl.sh check', () => {
  it('ohne Hindernis: Exit 0, Soll/Ist-Hash und „apply jetzt erlaubt"', () => {
    const r = run(['check']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('hash|soll=newhash|ist=oldhash|abweichend');
    expect(r.out).toContain('status|apply jetzt erlaubt');
    expect(r.out).not.toContain('problem|');
    expect(r.calls.some((c) => c.startsWith('compose up'))).toBe(false);
  });

  it('Konfiguration aktuell: Exit 4', () => {
    writeFileSync(join(dir, 'have'), 'newhash');
    const r = run(['check']);
    expect(r.code).toBe(4);
    expect(r.out).toContain('status|nichts zu tun');
  });

  it('Zeitfenster 05:30–09:30 UTC: Hindernis, --ignore-window übergeht es', () => {
    expect(run(['check'], { OF_DBCTL_NOW: at(5, 30) }).out).toContain(
      'problem|Zeitfenster 05:30–09:30',
    );
    expect(run(['check'], { OF_DBCTL_NOW: at(9, 29) }).code).toBe(3);
    expect(run(['check'], { OF_DBCTL_NOW: at(9, 30) }).code).toBe(0);
    expect(run(['check'], { OF_DBCTL_NOW: at(5, 29) }).code).toBe(0);
    expect(run(['check', '--ignore-window'], { OF_DBCTL_NOW: at(7, 0) }).code).toBe(0);
  });

  it('Refill-Timer aktiv: 15 min vor bis 5 min nach einem Zeitpunkt gesperrt; laufender Refill immer', () => {
    expect(run(['check'], { FAKE_TIMER: '1', OF_DBCTL_NOW: at(11, 45) }).out).toContain(
      'Refill-Timer-Zeitpunkt 12:00',
    );
    expect(run(['check'], { FAKE_TIMER: '1', OF_DBCTL_NOW: at(12, 4) }).code).toBe(3);
    expect(run(['check'], { FAKE_TIMER: '1', OF_DBCTL_NOW: at(12, 5) }).code).toBe(0);
    expect(run(['check'], { FAKE_TIMER: '1', OF_DBCTL_NOW: at(11, 44) }).code).toBe(0);
    expect(run(['check'], { FAKE_TIMER: '0', OF_DBCTL_NOW: at(11, 50) }).code).toBe(0);
    const r = run(['check', '--ignore-window'], { FAKE_REFILL_RUN: '1' });
    expect(r.code).toBe(3);
    expect(r.out).toContain('problem|Refill-Lauf aktiv');
  });

  it('Container, Sperren, fremde Sitzungen, DB ungesund: je eine problem-Zeile', () => {
    const r = run(['check'], {
      FAKE_PS_REFILL: 'abc123\n',
      FAKE_PS_IMPORTER: 'def456\n',
      FAKE_LOCKS: '7042025 pid=77',
      FAKE_SESS: 'orderflow-recorder-finalise pid=88 of_recorder active',
    });
    expect(r.code).toBe(3);
    expect(r.out).toContain('problem|Container des Dienstes refill-batch läuft: abc123');
    expect(r.out).toContain('problem|Container des Dienstes importer läuft: def456');
    expect(r.out).toContain('problem|Sperre gehalten');
    expect(r.out).toContain('7042025 pid=77');
    expect(r.out).toContain('problem|fremde DB-Sitzung');
    expect(r.out).toContain('status|apply jetzt NICHT erlaubt');
    writeFileSync(join(dir, 'health-orderflow-db'), 'starting');
    expect(run(['check']).out).toContain('problem|orderflow-db nicht healthy (starting)');
  });

  it('Speicher: Zuwachs des Limits + 1 GiB Reserve muss in MemAvailable passen', () => {
    // Zuwachs 4096 MB + 1024 MB Reserve = 5120 MB
    writeFileSync(join(dir, 'meminfo'), 'MemAvailable: 5242879 kB\n'); // 5119 MB
    const r = run(['check']);
    expect(r.code).toBe(3);
    expect(r.out).toContain('problem|zu wenig freier Speicher: MemAvailable 5119 MB < 5120 MB');
    writeFileSync(join(dir, 'meminfo'), 'MemAvailable: 5242880 kB\n'); // 5120 MB
    expect(run(['check']).code).toBe(0);
    // Rückweg (Senkung auf 2 GiB): nur die Reserve
    writeFileSync(join(dir, 'mem'), String(6 * GIB));
    writeFileSync(join(dir, 'meminfo'), 'MemAvailable: 1048576 kB\n');
    expect(run(['check'], { FAKE_WANT_MEM: String(2 * GIB) }).code).toBe(0);
  });
});

describe('db-ctl.sh apply', () => {
  it('Erfolg: CHECKPOINT vor `up -d --no-deps --wait … db`, Einstellungen geprüft, Exit 0', () => {
    const r = run(['apply'], { OF_DBCTL_RECONNECT_S: '5' });
    expect(r.code, r.err).toBe(0);
    const ck = r.calls.indexOf('sql CHECKPOINT');
    const up = r.calls.findIndex((c) => c.startsWith('compose up'));
    expect(ck).toBeGreaterThanOrEqual(0);
    expect(up).toBeGreaterThan(ck);
    expect(r.calls[up]).toBe('compose up -d --no-deps --wait --wait-timeout 300 db');
    expect(r.calls.find((c) => c.startsWith('sql settings'))).toContain(
      "('shared_buffers','1536MB'),('effective_cache_size','4GB'),('max_connections','30')",
    );
    expect(r.out).toContain('show|shared_buffers|1536MB');
    expect(r.out).toContain('show|effective_cache_size|4GB');
    expect(r.err).toContain('Recorder wieder verbunden');
    expect(r.err).toContain('API wieder verbunden');
  });

  it('Hindernis: Exit 3, nichts geändert (kein CHECKPOINT, kein up)', () => {
    const r = run(['apply'], { FAKE_LOCKS: '7042029 pid=5' });
    expect(r.code).toBe(3);
    expect(r.calls).not.toContain('sql CHECKPOINT');
    expect(r.calls.some((c) => c.startsWith('compose up'))).toBe(false);
  });

  it('bereits aktuell: Exit 0 ohne Neustart', () => {
    writeFileSync(join(dir, 'have'), 'newhash');
    const r = run(['apply']);
    expect(r.code).toBe(0);
    expect(r.calls.some((c) => c.startsWith('compose up'))).toBe(false);
  });

  it('DB wird nicht healthy: Exit 1', () => {
    expect(run(['apply'], { FAKE_UP_RC: '1' }).code).toBe(1);
  });

  it('Einstellung nicht aus der Befehlszeile bzw. anderer Wert: Exit 1', () => {
    const a = run(['apply'], { FAKE_SRC: 'configuration file' });
    expect(a.code).toBe(1);
    expect(a.err).toContain('shared_buffers=1536MB nicht aus der Befehlszeile');
    reset();
    const b = run(['apply'], { FAKE_EQ: 'false' });
    expect(b.code).toBe(1);
    expect(b.err).toContain('shared_buffers=1536MB ≠ Befehl');
  });

  it('Recorder verbindet sich nicht wieder bzw. API-Katalog veraltet: Exit 2 (DB selbst ok)', () => {
    const a = run(['apply'], { FAKE_REC_OK: 'f' });
    expect(a.code).toBe(2);
    expect(a.err).toContain('Recorder=0');
    reset();
    const b = run(['apply'], { FAKE_CAT_AGE: '999999' });
    expect(b.code).toBe(2);
    expect(b.err).toContain('API=0');
  });

  it('Recorder läuft nicht: wird nicht verlangt', () => {
    writeFileSync(join(dir, 'running'), 'orderflow-db\norderflow-api\n');
    expect(run(['apply'], { FAKE_REC_OK: 'f' }).code).toBe(0);
  });

  it('unbekannter Unterbefehl/Schalter: Exit 64', () => {
    expect(run(['restart']).code).toBe(64);
    expect(run(['apply', '--force']).code).toBe(64);
  });
});
