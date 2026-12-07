// deploy/release.sh, Härtungsprüfung (harden_check) beim Release mit neuer Rolle (B2a, Migration 0020):
// nachgestellt wie auf dem Server – eigener Wegwerf-Postgres (Datenbank `orderflow`, nur postgres/
// template1 daneben), Stand 0019 mit Produktionsmarker und den Rollen of_api/of_recorder/of_book, dann
//   Härtung vorher (of_oi fehlt, 0020 offen → muss bestehen) → 0020 → Härtung nachher (streng) →
//   Fehlerfälle (of_oi ohne CONNECT, 0020 angewendet aber Rolle fehlt).
// Die Funktion wird unverändert aus deploy/release.sh gelesen; ersetzt wird nur der Containername.
// Nur mit `npm run test:db:throwaway` (braucht Docker; OF_TEST_DB_CONTAINER als Schalter).
import { parseConfig, type DbConfig } from '@orderflow/core';
import { connect, loadMigrations, migrateUp, MIGRATIONS_DIR, type Sql } from '@orderflow/db';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tmpDir } from './helpers.ts';

const suite = process.env.OF_TEST_DB_CONTAINER ? describe : describe.skip;
const REPO = resolve(import.meta.dirname, '../../..');
const NAME = `ofb-harden-${randomBytes(4).toString('hex')}`;
const PW = `t${randomBytes(12).toString('hex')}`;
const IMAGE = 'timescale/timescaledb:2.31.2-pg17';
let cfg: DbConfig;
let sql: Sql;
let work: string;

function docker(...args: string[]) {
  return spawnSync('docker', args, { encoding: 'utf8', timeout: 120_000 });
}

/** harden_check aus release.sh in einer Hülle mit say/dbq wie im Server-Skript. */
/**
 * Schreiber, der Zeile für Zeile mit Pausen liefert (wie ein ausgelasteter Server, der den Schreiber
 * zwischen zwei write()s nicht einplant): überschreibt das Builtin `printf` nur für `printf '%s\n' TEXT`.
 * Mit dem früheren Muster `printf '%s\n' "$h" | grep -q …` endet grep beim ersten Treffer, der nächste
 * write bekommt SIGPIPE, unter pipefail scheitert die Bedingung – obwohl die Zeile da ist.
 */
/**
 * GNU-grep-Verhalten von `grep -q` (Ende beim ersten Treffer, Rest der Eingabe ungelesen) auch auf
 * macOS (BSD grep liest bei -q bis zum Ende): zeilenweise prüfen und beim ersten Treffer zurückkehren.
 */
const EARLY_GREP = `grep() { local a q=0 l; for a in "$@"; do case "$a" in -*q*) q=1 ;; esac; done; if [ "$q" = 0 ]; then command grep "$@"; return; fi; while IFS= read -r l; do if command grep "$@" <<<"$l"; then return 0; fi; done; return 1; }`;
const SLOW_WRITER = `printf() { if [ "$#" = 2 ] && [ "$1" = '%s\\n' ]; then local l; while IFS= read -r l; do builtin printf '%s\\n' "$l" || return; sleep 0.02; done <<<"$2"; else builtin printf "$@"; fi; }`;

function harden(
  label: string,
  o: { slowWriter?: boolean; source?: string } = {},
): { status: number | null; out: string } {
  const src = o.source ?? readFileSync(join(REPO, 'deploy/release.sh'), 'utf8');
  const fn = /^harden_check\(\) \{[\s\S]*?^\}$/m.exec(src)?.[0];
  if (!fn) throw new Error('harden_check nicht gefunden');
  const script = [
    'set -euo pipefail',
    `R=${work}`,
    `say() { printf '[release] %s\\n' "$*" >&2; }`,
    `false_dbq() { return 2; }`,
    `odd_dbq() { echo x; }`,
    `dbq() { docker exec ${NAME} psql -X -At -v ON_ERROR_STOP=1 -U of_admin -d orderflow -c "$1" </dev/null; }`,
    fn.replaceAll('orderflow-db', NAME),
    ...(o.slowWriter ? [SLOW_WRITER, EARLY_GREP] : []),
    `harden_check '${label}'`,
    'echo HARDEN_OK',
  ].join('\n');
  const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', timeout: 120_000 });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

suite('release.sh harden_check: Release mit Migration 0020 (neue Rolle of_oi)', () => {
  beforeAll(async () => {
    const r = docker(
      'run',
      '-d',
      '--name',
      NAME,
      '-e',
      'POSTGRES_USER=of_admin',
      '-e',
      `POSTGRES_PASSWORD=${PW}`,
      '-e',
      'POSTGRES_DB=orderflow',
      '-p',
      '127.0.0.1::5432',
      IMAGE,
      'postgres',
      '-c',
      'timescaledb.telemetry_level=off',
    );
    if (r.status !== 0) throw new Error(r.stderr);
    const port = Number(
      /:(\d+)\s*$/.exec(docker('port', NAME, '5432/tcp').stdout.trim().split('\n')[0]!)![1],
    );
    cfg = {
      ...parseConfig(process.env).db,
      host: '127.0.0.1',
      port,
      user: 'of_admin',
      password: PW,
      database: 'orderflow',
    };
    for (let i = 0; i < 60; i++) {
      if (
        docker('exec', NAME, 'pg_isready', '-U', 'of_admin', '-d', 'orderflow', '-h', '127.0.0.1')
          .status === 0
      )
        break;
      await new Promise((res) => setTimeout(res, 1000));
    }
    await new Promise((res) => setTimeout(res, 2500)); // Init startet den Server einmal neu
    sql = connect(cfg);
    await migrateUp(
      sql,
      loadMigrations(MIGRATIONS_DIR).filter((m) => m.version <= '0019'),
    );
    await sql`COMMENT ON DATABASE orderflow IS 'orderflow:production'`;
    work = tmpDir('ofb-harden-');
    const sqlDir = join(work, 'sql');
    spawnSync('mkdir', ['-p', sqlDir]);
    writeFileSync(
      join(sqlDir, 'harden-db.sql'),
      readFileSync(join(REPO, 'deploy/sql/harden-db.sql')),
    );
  }, 180_000);

  afterAll(async () => {
    await sql?.end();
    docker('rm', '-f', '-v', NAME);
    if (work) spawnSync('rm', ['-rf', work]);
  });

  it('vor den Migrationen: of_oi fehlt, 0020 offen → bestanden', () => {
    const r = harden('vor den Migrationen');
    expect(r.out).toContain('HARDEN_OK');
    expect(r.out).not.toContain('of_oi');
    expect(r.status).toBe(0);
  });

  it('SIGPIPE-Race deterministisch: zeilenweise liefernder Schreiber – das frühere Pipe-Muster scheitert, das jetzige nicht', () => {
    const old = spawnSync('git', ['show', 'bd9cb5a:deploy/release.sh'], {
      cwd: REPO,
      encoding: 'utf8',
    });
    if (old.status === 0) {
      const r = harden('vor den Migrationen', { slowWriter: true, source: old.stdout });
      expect(r.status, r.out).toBe(1);
      expect(r.out).toMatch(
        /nicht wie erwartet: Produktionsmarker fehlt; of_api ohne genau CONNECT/,
      );
    }
    const now = harden('vor den Migrationen', { slowWriter: true });
    expect(now.out).toContain('HARDEN_OK');
  });

  it('0020 anwenden, danach streng: of_oi mit genau CONNECT → bestanden', async () => {
    await migrateUp(sql);
    const r = harden('nach den Migrationen');
    expect(r.out).toContain(
      'dbpriv|orderflow|of_oi_connect=true|of_oi_temp=false|of_oi_create=false',
    );
    expect(r.out).toContain('HARDEN_OK');
  });

  it('of_oi ohne CONNECT → Abbruch mit Grund', async () => {
    await sql`REVOKE CONNECT ON DATABASE orderflow FROM of_oi`;
    const r = harden('nach den Migrationen');
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/of_oi \(Migration 0020: 1, Rolle: 1\) ohne genau CONNECT/);
    await sql`GRANT CONNECT ON DATABASE orderflow TO of_oi`;
    expect(harden('nach den Migrationen').out).toContain('HARDEN_OK');
  });

  it('Rolle vorhanden, Migration noch offen → ebenfalls streng (CONNECT verlangt)', async () => {
    await sql`DELETE FROM schema_migrations WHERE version = '0020'`;
    expect(harden('vor den Migrationen').out).toContain('HARDEN_OK');
    await sql`REVOKE CONNECT ON DATABASE orderflow FROM of_oi`;
    expect(harden('vor den Migrationen').out).toMatch(/of_oi \(Migration 0020: 0, Rolle: 1\)/);
    await sql`GRANT CONNECT ON DATABASE orderflow TO of_oi`;
  });

  it('0023: of_api liest refill_episode/hour/gap/status, nicht refill_probe – Abweichung → Abbruch mit Grund', async () => {
    const ok = harden('nach den Migrationen');
    expect(ok.out).toContain('apirefill|episode=true|hour=true|gap=true|status=true|probe=false');
    expect(ok.out).toContain('HARDEN_OK');
    await sql`REVOKE SELECT ON refill_status FROM of_api`;
    const r = harden('nach den Migrationen');
    expect(r.status).toBe(1);
    expect(r.out).toMatch(
      /of_api-Leserechte auf refill_\* nicht wie nach Migration 0023 \(apirefill\|.*status=false/,
    );
    await sql`GRANT SELECT ON refill_status TO of_api`;
    await sql`GRANT SELECT ON refill_probe TO of_api`;
    expect(harden('nach den Migrationen').status).toBe(1);
    await sql`REVOKE SELECT ON refill_probe FROM of_api`;
    expect(harden('nach den Migrationen').out).toContain('HARDEN_OK');
  });

  it('0024: Tagestabelle – of_api liest nur, of_refill schreibt; Abweichung → Abbruch mit Grund', async () => {
    const ok = harden('nach den Migrationen');
    expect(ok.out).toContain('refillcand|api_read=true|api_write=false|refill_write=true');
    expect(ok.out).toContain('HARDEN_OK');
    await sql`GRANT INSERT ON refill_cand TO of_api`;
    const r = harden('nach den Migrationen');
    expect(r.status).toBe(1);
    expect(r.out).toMatch(
      /Rechte auf refill_cand\* nicht wie nach Migration 0024 \(refillcand\|.*api_write=true/,
    );
    await sql`REVOKE INSERT ON refill_cand FROM of_api`;
    expect(harden('nach den Migrationen').out).toContain('HARDEN_OK');
    // auch die Neben-Tabellen: Schreibrecht von of_api fällt auf, fehlendes UPDATE von of_refill ebenso
    await sql`GRANT DELETE ON refill_cand_day TO of_api`;
    expect(harden('nach den Migrationen').out).toMatch(/refillcand\|.*api_write=true/);
    await sql`REVOKE DELETE ON refill_cand_day FROM of_api`;
    await sql`REVOKE UPDATE ON refill_cand_day FROM of_refill`;
    const u = harden('nach den Migrationen');
    expect(u.status).toBe(1);
    expect(u.out).toMatch(/refillcand\|.*refill_write=false/);
    await sql`GRANT UPDATE ON refill_cand_day TO of_refill`;
    expect(harden('nach den Migrationen').out).toContain('HARDEN_OK');
  });

  it('dbq-Fehler und unerwartete Antworten brechen ausdrücklich ab', () => {
    const src = readFileSync(join(REPO, 'deploy/release.sh'), 'utf8');
    // dbq-Aufrufe der Funktion auf scheiternde bzw. unsinnig antwortende Varianten umlenken
    const r = harden('vor den Migrationen', { source: src.replace(/\$\(dbq /g, '$(false_dbq ') });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/Abfrage schema_migrations \(0013\) fehlgeschlagen/);
    const odd = src.replace(/\$\(dbq /g, '$(odd_dbq ');
    const r2 = harden('vor den Migrationen', { source: odd });
    expect(r2.status).toBe(1);
    expect(r2.out).toMatch(/unerwartete Antwort für of_recorder\/0013: 'x'/);
  });

  it('Migration angewendet, Rolle fehlt → Abbruch mit klarer Meldung', async () => {
    await sql`INSERT INTO schema_migrations (version, name, checksum) VALUES ('0099', 'probe', 'x')`;
    const r = harden('nach den Migrationen');
    // 0099 betrifft keine Rolle: weiter bestanden
    expect(r.out).toContain('HARDEN_OK');
    await sql`DELETE FROM schema_migrations WHERE version = '0099'`;
    await sql.unsafe(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM of_oi`);
    await sql.unsafe(`REVOKE ALL ON SCHEMA public FROM of_oi`);
    await sql.unsafe(`REVOKE CONNECT ON DATABASE orderflow FROM of_oi`);
    await sql.unsafe(`DROP ROLE of_oi`);
    await sql`INSERT INTO schema_migrations (version, name, checksum) VALUES ('0020', 'oi', 'x')`;
    const f = harden('nach den Migrationen');
    expect(f.status).toBe(1);
    expect(f.out).toContain('Migration 0020 angewendet, aber Rolle of_oi fehlt');
  });
});
