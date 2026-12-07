// deploy/bin/orderflow-monitor mit Attrappen (docker, curl, df, systemctl, timedatectl, orderflow-refill --check):
// Nachprüfung nach OF_MONITOR_RECHECK_S (kurzer Fehler → healthy, Dauerfehler → UNHEALTHY) und die Einordnung der
// Refill-Befunde (Hinweis vs. Alarm, eigener healthchecks-Check HC_REFILL_PING_URL).
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = resolve(import.meta.dirname, '../../../deploy/bin/orderflow-monitor');

let dir: string;
let log: string;

function exe(path: string, body: string): void {
  writeFileSync(path, `#!/bin/bash\n${body}\n`);
  chmodSync(path, 0o755);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'refill-monitor-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  mkdirSync(join(dir, 'root', 'bin'), { recursive: true });
  mkdirSync(join(dir, 'data'));
  log = join(dir, 'calls.log');
  writeFileSync(log, '');
  writeFileSync(join(dir, 'meminfo'), 'MemAvailable:    4000000 kB\n');
  writeFileSync(join(dir, 'hot.sql'), 'SELECT 1;\n');
  // docker: DB/API vorhanden und healthy, Recorder-Container fehlen; API-Detail-Health nach FAKE_API
  // (ok | fail | once = nur der erste Aufruf scheitert)
  exe(
    join(bin, 'docker'),
    `last=\${!#}
case "$1" in
  inspect)
    case "$*" in *orderflow-db*|*orderflow-api*) ;; *) exit 1 ;; esac
    case "$*" in *Health*) echo healthy ;; esac ;;
  exec)
    case "$2" in
      -i) cat >/dev/null; echo "hot_count|0" ;;
      orderflow-api)
        n=$(grep -c '^api' "$FAKE_LOG"); echo api >> "$FAKE_LOG"
        case "\${FAKE_API:-ok}" in fail) exit 1 ;; once) [ "$n" -ge 1 ] || exit 1 ;; esac ;;
      *) ;;
    esac ;;
esac`,
  );
  // curl: nginx-Prüfung 200; healthchecks-Pings protokollieren
  exe(
    join(bin, 'curl'),
    `case "$*" in *--resolve*) echo 200 ;; *) echo "ping \${!#}" >> "$FAKE_LOG" ;; esac`,
  );
  exe(join(bin, 'df'), 'echo "Avail"; echo " 50G"');
  exe(join(bin, 'timedatectl'), 'echo yes');
  exe(
    join(bin, 'systemctl'),
    `case "$*" in
  *is-enabled*orderflow-refill.timer*) exit "\${FAKE_TIMER_OFF:-0}" ;;
  *is-failed*orderflow-refill.service*) [ -n "\${FAKE_UNIT_FAILED:-}" ] ;;
  *) exit 1 ;;
esac`,
  );
  exe(
    join(dir, 'root', 'bin', 'orderflow-refill'),
    `echo "check $*" >> "$FAKE_LOG"; printf '%s' "\${FAKE_CHECK:-}"`,
  );
  writeFileSync(
    join(dir, 'hc.env'),
    'HC_PING_URL=https://hc.example/main\nHC_REFILL_PING_URL=https://hc.example/refill\n',
  );
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function run(extra: Record<string, string> = {}) {
  const r = spawnSync('bash', [SCRIPT], {
    env: {
      PATH: `${join(dir, 'bin')}:/usr/bin:/bin`,
      FAKE_LOG: log,
      OF_ROOT: join(dir, 'root'),
      OF_DATA: join(dir, 'data'),
      OF_HOT_SQL: join(dir, 'hot.sql'),
      OF_MEMINFO: join(dir, 'meminfo'),
      OF_HC_ENV: join(dir, 'hc.env'),
      OF_MONITOR_RECHECK_S: '1',
      ...extra,
    },
    encoding: 'utf8',
    timeout: 30_000,
  });
  const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean);
  return {
    code: r.status,
    out: r.stdout + r.stderr,
    pings: calls.filter((c) => c.startsWith('ping ')),
    calls,
  };
}

describe('orderflow-monitor: Nachprüfung', () => {
  it('alles gesund: healthy, Ping an beide Checks', () => {
    const r = run();
    expect(r.code).toBe(0);
    expect(r.out).toContain('orderflow healthy');
    expect(r.out).not.toContain('Nachprüfung');
    expect(r.pings).toEqual(['ping https://hc.example/refill', 'ping https://hc.example/main']);
  });

  it('kurzer Fehler (API-Neustart beim Rollout): nach der Nachprüfung healthy, kein /fail', () => {
    const r = run({ FAKE_API: 'once' });
    expect(r.code).toBe(0);
    expect(r.out).toContain('info: erste Prüfung: api health != 200 – Nachprüfung in 1 s');
    expect(r.out).toContain('orderflow healthy');
    expect(r.calls.filter((c) => c === 'api')).toHaveLength(2);
    expect(r.pings).toContain('ping https://hc.example/main');
  });

  it('Dauerfehler: bleibt nach der Nachprüfung gemeldet (UNHEALTHY, /fail)', () => {
    const r = run({ FAKE_API: 'fail' });
    expect(r.code).toBe(1);
    expect(r.out).toContain('orderflow UNHEALTHY: api health != 200');
    expect(r.pings).toContain('ping https://hc.example/main/fail');
  });

  it('Nachprüfung abschaltbar (OF_MONITOR_RECHECK_S=0): ein Fehler zählt sofort', () => {
    const r = run({ FAKE_API: 'once', OF_MONITOR_RECHECK_S: '0' });
    expect(r.code).toBe(1);
    expect(r.calls.filter((c) => c === 'api')).toHaveLength(1);
  });
});

describe('orderflow-monitor: Refill-Befunde', () => {
  it('Hinweis (warn) und Unit failed: Gesamtzustand bleibt healthy, nur der Refill-Check bekommt /fail', () => {
    const r = run({ FAKE_CHECK: 'warn: 1 Symbol-Tag(e) nicht ok (rv 1) …', FAKE_UNIT_FAILED: '1' });
    expect(r.code).toBe(0);
    expect(r.out).toContain('orderflow healthy');
    expect(r.out).toContain('info: refill: 1 Symbol-Tag(e) nicht ok (rv 1) …');
    expect(r.out).toContain('info: refill: letzter Lauf fehlgeschlagen');
    expect(r.pings).toEqual([
      'ping https://hc.example/refill/fail',
      'ping https://hc.example/main',
    ]);
  });

  it('Restzeit unter der Schwelle (alarm): UNHEALTHY', () => {
    const r = run({
      FAKE_CHECK: 'alarm: 1 Symbol-Tag(e) nicht ok (rv 1), kürzeste Restzeit ≈ 4 Tag(e)',
    });
    expect(r.code).toBe(1);
    expect(r.out).toContain('orderflow UNHEALTHY: refill: 1 Symbol-Tag(e) nicht ok');
    expect(r.pings).toEqual([
      'ping https://hc.example/refill/fail',
      'ping https://hc.example/main/fail',
    ]);
  });

  it('mehrere Zeilen der Prüfung: jede einzeln eingeordnet (alarm → UNHEALTHY, warn → Hinweis)', () => {
    const r = run({
      FAKE_CHECK:
        'alarm: seit 40 h kein erfolgreicher Refill-Lauf\nwarn: 1 Symbol-Tag(e) nicht ok (rv 1) …\n',
    });
    expect(r.code).toBe(1);
    expect(r.out).toContain(
      'orderflow UNHEALTHY: refill: seit 40 h kein erfolgreicher Refill-Lauf',
    );
    expect(r.out).not.toContain(
      'UNHEALTHY: refill: seit 40 h kein erfolgreicher Refill-Lauf;refill: 1',
    );
    expect(r.out).toContain('info: refill: 1 Symbol-Tag(e) nicht ok (rv 1) …');
  });

  it('Timer aus: keine Refill-Prüfung, kein Refill-Ping', () => {
    const r = run({ FAKE_TIMER_OFF: '1', FAKE_CHECK: 'alarm: x', FAKE_UNIT_FAILED: '1' });
    expect(r.code).toBe(0);
    expect(r.calls.some((c) => c.startsWith('check'))).toBe(false);
    expect(r.pings).toEqual(['ping https://hc.example/main']);
  });
});
