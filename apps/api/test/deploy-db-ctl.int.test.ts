// deploy/bin/db-ctl.sh gegen ein echtes Postgres (Wegwerf-Container, OF_TEST_DB_CONTAINER; ohne die Variable wird die
// Suite übersprungen: `npm run test:db:throwaway`): alle SQL-Texte des Skripts (Einstellungen, Sperren, Sitzungen samt
// Erlaubtliste, Wiederverbindung, eingefrorene Tage, Lücken) laufen per `docker exec … psql` wie am Server. docker ist
// eine Hülle: `exec` und `inspect … Config.Cmd` gehen an das echte docker, Zustand/Hash/Limits des Containers, compose
// und die übrigen Container sind nachgebildet.
import { getSymbol, parseConfig, type DbConfig } from '@orderflow/core';
import { connect, dropAndCreateDatabase, migrateUp, type Sql } from '@orderflow/db';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const CONTAINER = process.env.OF_TEST_DB_CONTAINER;
const suite = CONTAINER ? describe : describe.skip;
const SCRIPT = resolve(import.meta.dirname, '../../../deploy/bin/db-ctl.sh');
const base = parseConfig(process.env).db;
const cfg: DbConfig = { ...base, database: `${base.database}_test_db_ctl` };
const BTC = getSymbol('BTCUSDT');
const unit = (d: number) => (d === 0 ? '1' : `0.${'0'.repeat(d - 1)}1`);

let dir: string;
let admin: Sql;
const extra: Sql[] = [];

// Verbindung mit festem application_name, sofort geöffnet (postgres.js verbindet sonst erst bei der ersten Abfrage)
async function session(name: string): Promise<Sql> {
  const s = connect(cfg, cfg.database, { applicationName: name });
  await s`SELECT 1`;
  extra.push(s);
  return s;
}

function run(args: string[], env: Record<string, string> = {}) {
  const r = spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}`,
      REAL_DOCKER: execFileSync('bash', ['-c', 'command -v docker'], { encoding: 'utf8' }).trim(),
      OF_ROOT: dir,
      OF_COMPOSE: 'docker compose',
      OF_DB_CONTAINER: CONTAINER!,
      OF_DB_NAME: cfg.database,
      OF_DBCTL_STATE: join(dir, 'state'),
      OF_DBCTL_NOW: String(Date.UTC(2026, 11, 7, 12, 30) / 1000),
      OF_DBCTL_MEMINFO: join(dir, 'meminfo'),
      OF_DBCTL_SLEEP_S: '1',
      OF_DBCTL_FOLLOW_S: '0.1',
      OF_DBCTL_RECONNECT_S: '20',
      OF_DBCTL_START_WAIT_S: '0',
      ...env,
    },
  });
  return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') };
}

suite('db-ctl.sh gegen die DB', () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'db-ctl-int-'));
    mkdirSync(join(dir, 'bin'));
    mkdirSync(join(dir, 'state'));
    writeFileSync(join(dir, 'meminfo'), 'MemAvailable: 13000000 kB\n');
    const exe = (n: string, body: string) => {
      writeFileSync(join(dir, 'bin', n), `#!/bin/bash\n${body}\n`);
      chmodSync(join(dir, 'bin', n), 0o755);
    };
    exe('curl', 'echo 200');
    exe('systemctl', 'exit 1');
    exe(
      'docker',
      `if [ "$1" = compose ]; then
  shift
  case "$*" in
    "config --hash db") echo "db \${FAKE_WANT:-h1}" ;;
    "config db") printf 'services:\\n  db:\\n    mem_limit: "6442450944"\\n' ;;
    up*) echo "up nicht erwartet" >&2; exit 1 ;;
  esac
  exit 0
fi
case "$1" in
  exec)
    [ "$2" = orderflow-api ] && { echo 0; exit 0; }
    exec "$REAL_DOCKER" "$@" ;;
  inspect)
    [ "$2" = -f ] || exit 0
    f=$3 c=$4
    if [ "$c" = "$OF_DB_CONTAINER" ]; then
      case "$f" in
        *Config.Cmd*) if [ -n "\${FAKE_CMD:-}" ]; then printf "$FAKE_CMD"; else exec "$REAL_DOCKER" "$@"; fi ;;
        *State.Status*State.Health*) echo 'running|healthy' ;;
        *State.Running*) echo true ;;
        *State.Health*) echo healthy ;;
        *config-hash*) echo h1 ;;
        "{{.HostConfig.Memory}}") echo 2147483648 ;;
        *) echo "mem=2147483648" ;;
      esac
      exit 0
    fi
    case "$c" in orderflow-api|orderflow-recorder|orderflow-book-recorder) ;; *) exit 1 ;; esac
    case "$f" in *State.Running*) echo true ;; *) echo healthy ;; esac ;;
esac
exit 0`,
    );
    await dropAndCreateDatabase(cfg);
    admin = connect(cfg, cfg.database, { applicationName: 'orderflow-api' });
    await migrateUp(admin);
    await admin`
      INSERT INTO symbol (sym_id, name, price_unit, price_decimals, tick_ref_units, qty_unit, qty_decimals, data_from)
      VALUES (${BTC.symId}, ${BTC.name}, ${unit(BTC.priceDecimals)}::numeric, ${BTC.priceDecimals}, ${BTC.tickRefUnits},
              ${unit(BTC.qtyDecimals)}::numeric, ${BTC.qtyDecimals}, '2025-01-01')`;
    await admin`INSERT INTO ingest_status (component, sym_id, unwritten_minutes, open_gaps, updated_at)
                VALUES ('recorder', ${BTC.symId}, 0, 0, now())`;
    await admin`INSERT INTO book_status (sym_id, updated_at) VALUES (${BTC.symId}, now())`;
    await admin`INSERT INTO book_gap (sym_id, stream, from_ts, to_ts, reason)
                VALUES (${BTC.symId}, 'diff', now() - interval '1 minute', now(), 'test')`;
    await admin`INSERT INTO data_day (sym_id, day, state, live_frozen)
                VALUES (${BTC.symId}, (now() AT TIME ZONE 'UTC')::date, 'provisional', 'Testgrund')`;
    // Dauerverbindungen der Dienste (Erlaubtliste), darunter der Katalog-Pool der API (Review B1)
    for (const n of [
      'orderflow-api-catalog',
      'orderflow-recorder',
      'orderflow-book-recorder',
      'orderflow-oi-recorder',
    ])
      await session(n);
  }, 120_000);

  afterAll(async () => {
    for (const s of extra) await s.end();
    await admin?.end();
    rmSync(dir, { recursive: true, force: true });
  });

  it('show: Einstellungen aus pg_settings', () => {
    const r = run(['show']);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('setting|max_connections|60|command line');
    expect(r.out).toMatch(/setting\|shared_buffers\|\d+[kMG]B\|/);
  });

  it('check: Dauerverbindungen der Dienste (auch orderflow-api-catalog) sind kein Hindernis', () => {
    const r = run(['check'], { FAKE_WANT: 'h2' });
    expect(r.out).not.toContain('problem|');
    expect(r.code, r.out).toBe(0);
  });

  it('check: Sperre 7042025 und eine Werkzeug-Sitzung werden erkannt', async () => {
    const tool = await session('orderflow-db-tools');
    const locker = await session('orderflow-recorder');
    await locker`SELECT pg_advisory_lock(7042025)`;
    try {
      const r = run(['check'], { FAKE_WANT: 'h2' });
      expect(r.code).toBe(3);
      expect(r.out).toMatch(/problem\|Sperre gehalten .*: 7042025 pid=\d+/);
      expect(r.out).toMatch(/problem\|fremde DB-Sitzung .*orderflow-db-tools pid=\d+/);
      expect(r.out).not.toContain('orderflow-api-catalog pid');
    } finally {
      await locker`SELECT pg_advisory_unlock(7042025)`;
      await tool.end();
      extra.splice(extra.indexOf(tool), 1);
    }
  });

  it('apply bei aktueller Konfiguration: volle Nachprüfung gegen pg_settings und die Statustabellen, Exit 0', () => {
    const r = run(['apply']);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('nur Nachprüfung');
    expect(r.out).toContain('setting|max_connections|60|command line|true');
    expect(r.out).toContain('setting|timezone|UTC|command line|-');
    expect(r.out).toContain('Recorder wieder verbunden');
    expect(r.out).toContain('Book-Recorder wieder verbunden');
    expect(r.out).toContain('ingest|BTCUSDT|');
    expect(r.out).toContain('frozen|BTCUSDT');
    expect(r.out).toContain('book_gap|BTCUSDT|diff|');
  });

  it('apply: Einstellung im Befehl, die nicht wirkt (Quelle und Wert), Exit 1', () => {
    const r = run(['apply'], {
      FAKE_CMD: 'postgres\\n-c\\nshared_buffers=1536MB\\n-c\\nmax_connections=60\\n',
    });
    expect(r.code, r.out).toBe(1);
    expect(r.out).toMatch(/shared_buffers=\d+[kMG]B nicht aus der Befehlszeile/);
    expect(r.out).toMatch(/shared_buffers=\d+[kMG]B ≠ Befehl/);
  });
});
