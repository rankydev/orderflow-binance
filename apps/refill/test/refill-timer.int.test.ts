// Steuerskript des täglichen Refill-Laufs (deploy/bin/orderflow-refill) gegen eine echte DB nach allen Migrationen:
// prüft die SQL-Abfragen (Kandidaten, Rohdatenbeginn je Symbol, Verfall aus der Retention-Policy, Sperre 7042029).
// psql läuft wie am Server per `docker exec` im Wegwerf-Container (OF_TEST_DB_CONTAINER; ohne die Variable wird die
// Suite übersprungen: `npm run test:db:throwaway`). book-ctl.sh, curl und flock sind Attrappen.
import { getSymbol, parseConfig, type DbConfig } from '@orderflow/core';
import { connect, dropAndCreateDatabase, migrateUp, type Sql } from '@orderflow/db';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tmpDir } from '../../importer/test/helpers.ts';

const CONTAINER = process.env.OF_TEST_DB_CONTAINER;
const suite = CONTAINER ? describe : describe.skip;
const SCRIPT = resolve(import.meta.dirname, '../../../deploy/bin/orderflow-refill');
const base = parseConfig(process.env).db;
const cfg: DbConfig = { ...base, database: `${base.database}_test_refill_timer` };
const BTC = getSymbol('BTCUSDT');
const ETH = getSymbol('ETHUSDT');
const DAY = 86_400_000;
const TODAY = Math.floor(Date.now() / DAY) * DAY;
const day = (n: number) => new Date(TODAY - n * DAY).toISOString().slice(0, 10); // n Tage vor heute
const unit = (d: number) => (d === 0 ? '1' : `0.${'0'.repeat(d - 1)}1`);
let admin: Sql;
let dir: string;

function run(args: string[] = [], extra: Record<string, string> = {}) {
  const log = join(dir, 'calls.log');
  writeFileSync(log, '');
  const r = spawnSync('bash', [SCRIPT, ...args], {
    env: {
      PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}`,
      FAKE_LOG: log,
      OF_ROOT: dir,
      OF_DB_CONTAINER: CONTAINER!,
      OF_DB_NAME: cfg.database,
      OF_REFILL_CTL: join(dir, 'bin', 'ctl'),
      OF_REFILL_ARCHIVE: join(dir, 'archive'),
      OF_REFILL_WORKARCH: join(dir, 'work'),
      OF_REFILL_LOCKFILE: join(dir, 'lock'),
      OF_REFILL_DB_TRIES: '1',
      OF_REFILL_RV_CACHE: join(dir, 'rv'),
      OF_REFILL_STATE: join(dir, 'state'),
      OF_REFILL_LAST_OK: join(dir, 'last-ok'),
      ...extra,
    },
    encoding: 'utf8',
    timeout: 60_000,
  });
  const runs = readFileSync(log, 'utf8')
    .split('\n')
    .filter((l) => l.startsWith('ctl refill-backfill'))
    .map((l) => l.split(' ').slice(2, 3).concat(l.split(' ').slice(4)).join(' '));
  return { code: r.status, out: r.stdout + r.stderr, runs };
}

suite('orderflow-refill gegen die DB', () => {
  beforeAll(async () => {
    dir = tmpDir('refill-timer-');
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const exe = (n: string, body: string) => {
      writeFileSync(join(bin, n), `#!/bin/bash\n${body}\n`);
      chmodSync(join(bin, n), 0o755);
    };
    exe('curl', 'exit 0'); // alle Vision-Dateien veröffentlicht
    exe('flock', 'exit 0'); // macOS hat kein flock
    exe(
      'ctl',
      '[ "$1" = refill-rv ] && { echo "1 1"; exit 0; }; echo "ctl $*" >> "$FAKE_LOG"; echo "{\\"state\\":\\"ok\\"}"',
    );
    writeFileSync(join(dir, '.env'), 'OF_RELEASE=test\n');
    await dropAndCreateDatabase(cfg);
    admin = connect(cfg);
    await migrateUp(admin);
    for (const s of [BTC, ETH])
      await admin`
        INSERT INTO symbol (sym_id, name, price_unit, price_decimals, tick_ref_units, qty_unit, qty_decimals, data_from)
        VALUES (${s.symId}, ${s.name}, ${unit(s.priceDecimals)}::numeric, ${s.priceDecimals}, ${s.tickRefUnits},
                ${unit(s.qtyDecimals)}::numeric, ${s.qtyDecimals}, '2025-01-01')`;
    // Rohdaten: BTC ab 10 Tage − 2 h (Tag −10 vollständig), ETH ab 2 Tage + 1 h (Tag −2 unvollständig, −1 vollständig)
    const diff = (symId: number, t: number) =>
      admin`INSERT INTO book_diff VALUES (${symId}, ${new Date(t)}, 1, 1, ${new Date(t)}, 1, 0, '\\x00'::bytea)`;
    await diff(BTC.symId, TODAY - 10 * DAY - 2 * 3_600_000);
    await diff(BTC.symId, TODAY - 3_600_000);
    await diff(ETH.symId, TODAY - 2 * DAY + 3_600_000);
    const st = (symId: number, n: number, state: string, run: string) =>
      admin`INSERT INTO refill_status (sym_id, day, rv, state, run_state) VALUES (${symId}, ${day(n)}::date, 1, ${state}, ${run})`;
    await st(BTC.symId, 5, 'ok', 'done');
    await st(BTC.symId, 4, 'tail_pending', 'done');
    await st(BTC.symId, 3, 'none', 'failed');
    await st(BTC.symId, 1, 'tail_pending', 'done'); // gestern: Folgetag offen → nicht fällig
    await st(ETH.symId, 2, 'tail_pending', 'refused'); // Rohdaten unvollständig
    // nur in einer anderen Regelversion gerechnet: kein automatischer Lauf, kein Befund
    await admin`INSERT INTO refill_status (sym_id, day, rv, state, run_state) VALUES (${BTC.symId}, ${day(7)}::date, 9, 'ok', 'done')`;
  }, 120_000);

  afterAll(async () => {
    await admin?.end();
  });

  it('wählt alle offenen Tage mit vollständigen Rohdaten, älteste zuerst', () => {
    const r = run();
    expect(r.out).toContain('Exit 0');
    expect(r.code).toBe(0);
    const want: string[] = [];
    for (let n = 10; n >= 2; n--) if (n !== 5 && n !== 7) want.push(`${day(n)} BTCUSDT`);
    want.push(`${day(1)} ETHUSDT`);
    expect(r.runs).toEqual(want);
    expect(r.out).toContain(`ETHUSDT ${day(2)}: tail_pending, Rohdaten nicht mehr vollständig`);
    expect(r.out).toContain(`BTCUSDT ${day(7)}: nur in einer anderen Regelversion`);
  });

  it('Abfragefehler bei erreichbarer DB (Schema fehlt): Exit 1 bzw. alarm, nicht „vertagt“', () => {
    // Basis-DB des Wegwerf-Servers: erreichbar, aber ohne Migrationen (refill_status fehlt)
    const r = run([], { OF_DB_NAME: base.database });
    expect(r.code).toBe(1);
    expect(r.out).toContain('Kandidatenabfrage scheitert bei erreichbarer DB');
    expect(r.out).toContain('does not exist');
    const c = run(['--check'], { OF_DB_NAME: base.database });
    expect(c.out).toMatch(/alarm: Refill-Prüfabfrage scheitert bei erreichbarer DB/);
  });

  it('--check: überfällige Tage samt Restzeit aus der Retention-Policy (14 Tage)', () => {
    writeFileSync(join(dir, 'last-ok'), `${Math.floor(Date.now() / 1000)}\n`);
    const r = run(['--check']);
    expect(r.code).toBe(0);
    // BTC −10, −9, −8, −6 (−5 ok, −7 nur rv 9), −4 tail_pending, −3 failed; ETH −1 und BTC −1/−2 nicht überfällig;
    // Restzeit 3 Tage ≤ 5 → alarm
    const lines = r.out.trim().split('\n');
    // R3b: rv-1-Tage ok/tail_pending ohne Tagestabelle (BTC −5, −4, −1; ETH −2) → Hinweis
    expect(lines[0]).toBe(
      'warn: 4 gespeicherte Symbol-Tag(e) ohne passende Tagestabelle der Kandidaten (cand=fehlt) – deploy/book.sh refill-cand',
    );
    expect(lines[1]).toMatch(
      /^alarm: 6 Symbol-Tag\(e\) nicht ok \(rv 1\), kürzeste Restzeit der Rohdaten ≈ 3 Tag\(e\)/,
    );
    expect(lines).toHaveLength(2);
    expect(r.out).toContain(
      `BTCUSDT ${day(10)} missing/Lauf - (Rohdaten noch ≈ 3 d, bis ${day(-4)})`,
    );
    expect(r.out).toContain(`BTCUSDT ${day(3)} none/Lauf failed`);
    expect(r.out).not.toContain(day(2));
    expect(r.out).not.toContain(day(7));
    expect(r.out).not.toContain('ETHUSDT');
  });

  it('book-ctl.sh refill-check (lesend): Sperre, Sitzungen, Container, Status', async () => {
    const ctl = resolve(import.meta.dirname, '../../../deploy/bin/book-ctl.sh');
    const check = () =>
      spawnSync('bash', [ctl, 'refill-check'], {
        env: {
          ...process.env,
          PATH: `/usr/bin:/bin:${process.env.PATH ?? ''}`,
          OF_ROOT: dir,
          OF_DB_CONTAINER: CONTAINER!,
          OF_DB_NAME: cfg.database,
          OF_COMPOSE_PROJECT: 'ofb-test-none',
          OF_REFILL_RV_CACHE: join(dir, 'rv'), // vom Timer-Lauf oben geschrieben: „test 1 1“
        },
        encoding: 'utf8',
        timeout: 60_000,
      });
    const a = check();
    expect(a.status).toBe(0);
    expect(a.stdout).toContain('container|keiner');
    expect(a.stdout).toContain('lock|7042029|frei');
    expect(a.stdout).toContain('cand_missing|4|rv1/dv1(cache)|deploy/book.sh refill-cand');
    // passende Ableitung für BTC −5 (ok) → einer weniger; Einheiten wie symbol, Quelle = finished_at (hier NULL)
    await admin`
      INSERT INTO refill_cand_day (sym_id, day, rv, dv, n, src_finished, tick_ref, units)
      SELECT sym_id, ${day(5)}::date, 1, 1, 0, NULL, tick_ref_units, price_unit * qty_unit FROM symbol WHERE sym_id = ${BTC.symId}`;
    expect(check().stdout).toContain('cand_missing|3|');
    writeFileSync(join(dir, 'last-ok'), `${Math.floor(Date.now() / 1000)}\n`);
    expect(run(['--check']).out).toContain('warn: 3 gespeicherte Symbol-Tag(e)');
    expect(a.stdout).toContain(`status|BTCUSDT|${day(3)}|rv1|none|run=failed@`);
    const c = await admin.reserve();
    try {
      await c`SET application_name = 'orderflow-refill'`;
      await c`SELECT pg_advisory_lock(7042029)`;
      const b = check();
      expect(b.stdout).toMatch(/lock\|7042029\|gehalten pid=\d+/);
      expect(b.stdout).toMatch(/session\|\d+\|orderflow-refill\|/);
      expect(b.stdout).toContain('sessions|1');
    } finally {
      await c`SELECT pg_advisory_unlock_all()`;
      await c`RESET application_name`;
      c.release();
    }
  });

  it('gehaltene Sperre 7042029 (anderer Lauf): vertagt ohne Batch-Aufruf', async () => {
    const c = await admin.reserve();
    try {
      await c`SELECT pg_advisory_lock(7042029)`;
      const r = run();
      expect(r.code).toBe(0);
      expect(r.runs).toEqual([]);
      expect(r.out).toContain('DB-Sperre 7042029 gehalten');
    } finally {
      await c`SELECT pg_advisory_unlock_all()`;
      c.release();
    }
  });
});
