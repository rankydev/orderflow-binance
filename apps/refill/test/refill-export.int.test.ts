// Export der Refill-Episoden für die Kalibrierung R2 (deploy/refill-export.sh + deploy/sql/refill-export.sql) gegen
// den Wegwerf-Server von scripts/test-db-throwaway.sh: ssh ist eine Attrappe, die das Skript lokal ausführt, docker
// geht an den Wegwerf-Container (OF_TEST_DB_CONTAINER; ohne die Variable wird die Suite übersprungen). Geprüft:
// Inhalt und Format (lesbar vom Werkzeug `calib`, lokal sortiert), Stichprobe unter F ausgeschlossen, Tagesgrenzen,
// Zähler, Ruhefenster/anstehender Timerlauf und gehaltene Refill-Sperre brechen vor jedem Tag ab, Rolle of_api, nicht gespeicherte Tage werden übersprungen,
// und die DB bleibt unverändert (nur lesend).
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { getSymbol, parseConfig, unitString, type DbConfig } from '@orderflow/core';
import { FLAG } from '@orderflow/core/refill';
import { connect, dropAndCreateDatabase, migrateUp, type Sql } from '@orderflow/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tmpDir } from '../../importer/test/helpers.ts';
import { parseMeta, readEpisodes } from '../src/calib.ts';

const CONTAINER = process.env.OF_TEST_DB_CONTAINER;
const suite = CONTAINER ? describe : describe.skip;
const REPO = resolve(import.meta.dirname, '../../..');
const base = parseConfig(process.env).db;
const cfg: DbConfig = { ...base, database: `${base.database}_test_rexport` };
const BTC = getSymbol('BTCUSDT');
const DS = '2026-11-10';
const D = Date.parse(`${DS}T00:00:00Z`);
let admin: Sql;
let root: string;
let fake: string;

function run(args: string[], env: Record<string, string> = {}) {
  const r = spawnSync('bash', [join(REPO, 'deploy/refill-export.sh'), ...args], {
    cwd: REPO,
    env: {
      ...process.env,
      PATH: `${fake}:${process.env.PATH}`,
      OF_DEPLOY_HOST: 'fake-host',
      OF_REFILL_EXPORT_DBC: CONTAINER!,
      OF_REFILL_EXPORT_DB: cfg.database,
      OF_REFILL_EXPORT_NOW: '12:00',
      ...env,
    },
    encoding: 'utf8',
    timeout: 120_000,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

async function fingerprint(): Promise<string> {
  const [r] = await admin`
    SELECT (SELECT count(*) FROM refill_episode)::text AS e, (SELECT count(*) FROM refill_status)::text AS s,
           (SELECT md5(string_agg(ROW(sym_id, day, state, run_state)::text, ',')) FROM refill_status) AS h,
           (SELECT count(*) FROM pg_class WHERE relpersistence = 't')::text AS tmp`;
  return JSON.stringify(r);
}

suite('deploy/refill-export.sh', () => {
  beforeAll(async () => {
    root = tmpDir('refill-export-');
    fake = join(root, 'bin');
    mkdirSync(fake);
    const realDocker = spawnSync('bash', ['-c', 'command -v docker'], {
      encoding: 'utf8',
    }).stdout.trim();
    // ssh: letztes Argument ist der Befehl für die Gegenseite – lokal ausführen
    writeFileSync(join(fake, 'ssh'), '#!/bin/bash\neval "${@: -1}"\n');
    // docker: der Wegwerf-Container hat keinen Healthcheck → „healthy" vorspielen, sonst echtes docker
    writeFileSync(
      join(fake, 'docker'),
      `#!/bin/bash\nif [ "$1" = inspect ]; then echo healthy; exit 0; fi\nexec ${realDocker} "$@"\n`,
    );
    chmodSync(join(fake, 'ssh'), 0o755);
    chmodSync(join(fake, 'docker'), 0o755);
    await dropAndCreateDatabase(cfg);
    admin = connect(cfg);
    await migrateUp(admin);
    await admin`
      INSERT INTO symbol (sym_id, name, price_unit, price_decimals, tick_ref_units, qty_unit, qty_decimals, data_from)
      VALUES (${BTC.symId}, ${BTC.name}, ${unitString(BTC.priceDecimals)}::numeric, ${BTC.priceDecimals},
              ${BTC.tickRefUnits}, ${unitString(BTC.qtyDecimals)}::numeric, ${BTC.qtyDecimals}, '2025-01-01')`;
    await admin`
      INSERT INTO refill_status (sym_id, day, rv, state, f_usdt, written_to, n_episodes, finished_at, run_state)
      VALUES (${BTC.symId}, ${DS}::date, 1, 'ok', 10000, ${new Date(D + 86_400_000)}, 5, now(), 'done')`;
    await admin`
      INSERT INTO refill_gap (sym_id, from_ts, to_ts, reason, rv)
      VALUES (${BTC.symId}, ${new Date(D + 3_600_000)}, ${new Date(D + 3_660_000)}, 'book_invalid', 1),
             (${BTC.symId}, ${new Date(D - 10 * 86_400_000)}, ${new Date(D - 10 * 86_400_000 + 1000)}, 'old', 1)`;
    const ep = (t0: number, px: number, flags: number, v0: number | null) => ({
      sym_id: BTC.symId,
      t0: new Date(t0),
      side: 1,
      px,
      rv: 1,
      t_last: new Date(t0 + 700),
      n_trades: 2,
      a_first: 1,
      a_last: 2,
      g: 1500,
      g_band: 1500,
      g_row: 1500,
      v0,
      v1_1: v0 === null ? null : 300,
      x10: v0 === null ? null : 4,
      flags,
      cls: 0,
    });
    await admin`INSERT INTO refill_episode ${admin([
      ep(D - 1, 9_000_000, 0, 100), // Vortag
      ep(D, 9_000_000, 0, 100),
      ep(D + 5_000, 9_000_010, FLAG.V0_NULL, 0),
      ep(D + 7_000, 9_000_020, FLAG.SAMPLED_BELOW_F, 100), // Stichprobe unter F → nicht exportiert
      ep(D + 9_000, 9_000_030, FLAG.NO_BOOK, null),
      { ...ep(D + 5_000, 8_999_990, 0, 100), side: 2 }, // gleiches t0, andere Seite: Sortierung t0, Seite, Preis
      ep(D + 86_400_000 - 1, 9_000_000, 0, 100),
      ep(D + 86_400_000, 9_000_000, 0, 100), // Folgetag
    ])}`;
  });

  afterAll(async () => {
    await admin?.end();
  });

  it('exportiert einen gespeicherten Tag lesbar für das Werkzeug, ohne die DB zu ändern', async () => {
    const before = await fingerprint();
    const out = join(root, 'out');
    const r = run([DS, DS, '--symbol', 'BTCUSDT', '--out', out]);
    expect(r.status, r.stderr).toBe(0);
    expect(await fingerprint()).toBe(before);
    const meta = parseMeta(readFileSync(join(out, `BTCUSDT-${DS}.meta.txt`), 'utf8'), BTC, DS);
    expect(meta.state).toBe('ok');
    expect(meta.count).toBe(5);
    expect(meta.gaps).toEqual([{ from: D + 3_600_000, to: D + 3_660_000, reason: 'book_invalid' }]);
    const e = await readEpisodes(join(out, `BTCUSDT-${DS}.episodes.csv.gz`));
    expect(e.rows).toBe(5);
    expect(e.eps.map((x) => [x.t0, x.side])).toEqual([
      [D, 1],
      [D + 5_000, 1],
      [D + 5_000, 2],
      [D + 9_000, 1],
      [D + 86_400_000 - 1, 1],
    ]);
    expect(e.eps[0]).toMatchObject({
      tLast: D + 700,
      side: 1,
      px: 9_000_000,
      g: 1500,
      v0: 100,
      v1: 300,
      x10: 4,
    });
    expect(e.eps[3]).toMatchObject({ v0: null, v1: null, x10: null, flags: FLAG.NO_BOOK });
    const sums = readFileSync(join(out, 'SHA256SUMS'), 'utf8');
    expect(sums).toContain(`BTCUSDT-${DS}.episodes.csv.gz`);
    expect(sums).toContain(`BTCUSDT-${DS}.meta.txt`);
    expect(r.stderr).not.toContain('fake-host');
  });

  it('nicht gespeicherter Tag: übersprungen, Exit 1, keine Datei', () => {
    const out = join(root, 'missing');
    const r = run(['2026-11-11', '2026-11-11', '--symbol', 'BTCUSDT', '--out', out]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('nicht gespeichert');
    expect(existsSync(join(out, 'BTCUSDT-2026-11-11.episodes.csv.gz'))).toBe(false);
  });

  it('Ruhefenster, anstehender Timerlauf und gehaltene Refill-Sperre: Exit 3 vor dem Lesen', async () => {
    const out = join(root, 'quiet');
    for (const now of ['07:40', '08:00', '09:29', '09:55', '21:59']) {
      const q = run([DS, DS, '--symbol', 'BTCUSDT', '--out', out], { OF_REFILL_EXPORT_NOW: now });
      expect(q.status, now).toBe(3);
    }
    expect(existsSync(join(out, `BTCUSDT-${DS}.meta.txt`))).toBe(false);
    expect(
      run([DS, DS, '--symbol', 'BTCUSDT', '--out', out], { OF_REFILL_EXPORT_NOW: '09:30' }).status,
    ).toBe(0);
    const held = connect(cfg);
    try {
      await held`SELECT pg_advisory_lock(7042029)`;
      const l = run([DS, DS, '--symbol', 'BTCUSDT', '--out', join(root, 'lock')]);
      expect(l.status).toBe(3);
      expect(l.stderr).toContain('refill_lock');
    } finally {
      await held`SELECT pg_advisory_unlock_all()`;
      await held.end();
    }
  });

  it('ungültiges Datum wird vorab abgelehnt; keine *.tmp bleiben liegen', () => {
    const out = join(root, 'bad');
    const r = run(['2026-13-45', '2026-13-45', '--out', out]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('kein gültiges Datum');
    const ok = join(root, 'out');
    expect(readdirSync(ok).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('Rolle of_api kann nicht schreiben; das Skript ruft kein Compose auf (DB-Sperre unberührt)', () => {
    const w = spawnSync(
      'docker',
      [
        'exec',
        '-i',
        CONTAINER!,
        'psql',
        '-X',
        '-At',
        '-v',
        'ON_ERROR_STOP=1',
        '-U',
        'of_api',
        '-d',
        cfg.database,
        '-c',
        'CREATE TABLE refill_x (a int)',
      ],
      { encoding: 'utf8' },
    );
    expect(w.status).not.toBe(0);
    const sh = readFileSync(join(REPO, 'deploy/refill-export.sh'), 'utf8')
      .split('\n')
      .filter((l) => !l.trimStart().startsWith('#'))
      .join('\n');
    expect(sh).not.toMatch(/docker compose|\$SRV_COMPOSE|db-ctl/);
    expect(sh).toContain('-U of_api');
  });

  it('die Abfrage selbst ist nur lesend', () => {
    const sqlText = readFileSync(join(REPO, 'deploy/sql/refill-export.sql'), 'utf8')
      .split('\n')
      .filter((l) => !l.trimStart().startsWith('--'))
      .join('\n');
    expect(sqlText).toMatch(/BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;/);
    expect(sqlText).not.toMatch(
      /\b(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE|GRANT|COPY\s+\w+\s+FROM)\b/i,
    );
  });
});
