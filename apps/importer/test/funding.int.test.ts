// Funding (Setup-Labor LAB-1, Migration 0021) auf einer eigenen Test-DB: Archivimport idempotent,
// Übernahme von REST-Zeilen (gleich/abweichend), fehlende und verworfene Monate, Lückenzählung,
// Rollenrechte (of_oi, of_api), FundingStore (funding-recorder), Migration 0021 down/up.
import {
  FUNDING_HEADER,
  getSymbol,
  parseConfig,
  unitString,
  type DbConfig,
  type FundingRow,
} from '@orderflow/core';
import { connect, dropAndCreateDatabase, migrateDown, migrateUp, type Sql } from '@orderflow/db';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FundingStore } from '../../book-recorder/src/funding/store.ts';
import { FundingDbWriter, monthGaps, readFundingMonth } from '../src/funding.ts';
import { putVisionFile, tmpDir } from './helpers.ts';

const base = parseConfig(process.env).db;
const cfg: DbConfig = { ...base, database: `${base.database}_test_funding` };
const BTC = getSymbol('BTCUSDT');
const ROLE = `of_oi_f_${randomBytes(4).toString('hex')}`;
const APIR = `of_api_f_${randomBytes(4).toString('hex')}`;
const PW = randomBytes(18).toString('hex');
const H8 = 8 * 3_600_000;
const M1 = Date.UTC(2026, 0, 1); // 2026-01
const M2 = Date.UTC(2026, 1, 1); // 2026-02
let sql: Sql;
let dataDir: string;

const rateOf = (i: number) => (i % 5 === 0 ? '9.8E-7' : `0.000${10 + (i % 7)}0000`);

function putMonth(
  month: string,
  from: number,
  n: number,
  o: { drop?: number[]; head?: string } = {},
) {
  const lines = [o.head ?? FUNDING_HEADER.join(',')];
  for (let i = 0; i < n; i++) {
    if (o.drop?.includes(i)) continue;
    lines.push(`${from + i * H8 + (i % 3) * 11},8,${rateOf(i)}`);
  }
  putVisionFile(
    dataDir,
    `futures/um/monthly/fundingRate/BTCUSDT/BTCUSDT-fundingRate-${month}.zip`,
    lines.join('\n') + '\n',
  );
}

async function importMonths(months: string[]) {
  const w = new FundingDbWriter(cfg, 'test');
  await w.open(BTC);
  try {
    const out = [];
    for (const m of months) {
      const r = await readFundingMonth(dataDir, BTC, m);
      out.push({ r, res: await w.writeMonth(BTC, r) });
    }
    return out;
  } finally {
    await w.close();
  }
}

beforeAll(async () => {
  await dropAndCreateDatabase(cfg);
  sql = connect(cfg);
  await migrateUp(sql);
  await sql`
    INSERT INTO symbol (sym_id, name, price_unit, price_decimals, tick_ref_units, qty_unit, qty_decimals, data_from)
    VALUES (${BTC.symId}, ${BTC.name}, ${unitString(BTC.priceDecimals)}::numeric, ${BTC.priceDecimals}, ${BTC.tickRefUnits},
            ${unitString(BTC.qtyDecimals)}::numeric, ${BTC.qtyDecimals}, '2025-01-01')`;
  await sql.unsafe(`CREATE ROLE ${ROLE} LOGIN PASSWORD '${PW}' IN ROLE of_oi`);
  await sql.unsafe(`CREATE ROLE ${APIR} LOGIN PASSWORD '${PW}' IN ROLE of_api`);
  await sql.unsafe(`ALTER ROLE ${APIR} SET default_transaction_read_only = on`);
  dataDir = tmpDir('ofb-funding-');
  putMonth('2026-01', M1, 93);
  putMonth('2026-02', M2, 84, { drop: [10, 11] });
});
afterAll(async () => {
  await sql?.end();
  const admin = connect(base);
  await admin.unsafe(`DROP DATABASE IF EXISTS ${cfg.database} WITH (FORCE)`).catch(() => {});
  await admin.unsafe(`DROP ROLE IF EXISTS ${ROLE}`).catch(() => {});
  await admin.unsafe(`DROP ROLE IF EXISTS ${APIR}`).catch(() => {});
  await admin.end();
});

describe('Archivimport funding', () => {
  it('REST-Zeilen vorab (funding-recorder): gleiche werden übernommen, abweichende gezählt und ersetzt', async () => {
    const st = new FundingStore({ ...cfg, user: ROLE, password: PW });
    expect(await st.elevatedRole()).toBeNull();
    await st.checkSymbols([BTC]);
    const rest = (i: number, rate: string): FundingRow => ({
      ts: M1 + i * H8,
      calcTime: M1 + i * H8 + 5,
      rate,
      intervalH: 8,
      markPrice: '95000.12',
    });
    const r = await st.insert(BTC.symId, [rest(0, '0.00000098'), rest(1, '0.0002')]);
    expect(r).toEqual({ inserted: 2, differing: 0 });
    // nochmals: nichts eingefügt, abweichende Werte nur gezählt
    expect(await st.insert(BTC.symId, [rest(1, '0.0003')])).toEqual({ inserted: 0, differing: 1 });
    expect(await st.last(BTC.symId)).toEqual({ ts: M1 + H8, intervalH: 8 });
  });

  it('importiert zwei Monate, zählt Lücken und Exponenten, ersetzt REST-Zeilen', async () => {
    const [jan, feb] = await importMonths(['2026-01', '2026-02']);
    expect(jan!.r.status).toBe('ok');
    expect(jan!.res).toMatchObject({ inserted: 91, updated: 2, restSame: 1, restDiff: 1 });
    expect(feb!.r.missing).toBe(2);
    const m = await sql`
      SELECT to_char(month, 'YYYY-MM') AS m, status, rows, missing, exp_notation, rest_diff, rest_same, note
        FROM funding_month ORDER BY month`;
    expect(
      m.map((x) => [x.m, x.status, x.rows, x.missing, x.exp_notation, x.rest_diff, x.rest_same]),
    ).toEqual([
      ['2026-01', 'ok', 93, 0, 19, 1, 1],
      ['2026-02', 'ok', 82, 2, 16, 0, 0],
    ]);
    expect(m[1]!.note).toMatch(/2 zwischen/);
    const [x] = await sql`
      SELECT rate::text AS rate, src, mark_price::text AS mp, calc_time = ts + interval '0 ms' AS exact
        FROM funding_rate WHERE ts = ${new Date(M1)}`;
    // Satz aus dem Archiv (src 1), Mark-Preis der REST-Zeile bleibt
    expect(x).toEqual({ rate: '0.00000098', src: 1, mp: '95000.12', exact: true });
    const [y] =
      await sql`SELECT rate::text AS rate FROM funding_rate WHERE ts = ${new Date(M1 + H8)}`;
    expect(Number(y!.rate)).toBe(Number('0.00011'));
    const [c] =
      await sql`SELECT count(*)::int AS n, count(*) FILTER (WHERE src = 2)::int AS rest FROM funding_rate`;
    expect(c).toEqual({ n: 175, rest: 0 });
  });

  it('ist idempotent', async () => {
    const [jan, feb] = await importMonths(['2026-01', '2026-02']);
    expect(jan!.res).toMatchObject({ inserted: 0, updated: 0, deleted: 0, unchanged: 93 });
    expect(feb!.res).toMatchObject({ inserted: 0, updated: 0, deleted: 0, unchanged: 82 });
    const [m] =
      await sql`SELECT rest_diff, rest_same FROM funding_month WHERE month = '2026-01-01'`;
    expect(m).toEqual({ rest_diff: 1, rest_same: 1 });
  });

  it('verworfene Datei schreibt nur das Manifest', async () => {
    putMonth('2026-03', Date.UTC(2026, 2, 1), 93, { head: 'calc_time,interval,rate' });
    const [mar] = await importMonths(['2026-03']);
    expect(mar!.r.status).toBe('rejected');
    const [m] = await sql`SELECT status, rows, note FROM funding_month WHERE month = '2026-03-01'`;
    expect(m!.status).toBe('rejected');
    expect(m!.note).toMatch(/Kopfzeile/);
    const [c] = await sql`SELECT count(*)::int AS n FROM funding_rate WHERE ts >= '2026-03-01'`;
    expect(c!.n).toBe(0);
  });

  it('ein späteres Verwerfen ändert einen ok-Monat nicht (nur Notiz)', async () => {
    putMonth('2026-01', M1, 93, { head: 'kaputt' });
    // Datei liegt schon vor (SHA256 passt zur neuen .CHECKSUM): Import liest sie neu
    const [jan] = await importMonths(['2026-01']);
    expect(jan!.r.status).toBe('rejected');
    const [m] = await sql`SELECT status, rows, note FROM funding_month WHERE month = '2026-01-01'`;
    expect(m).toMatchObject({ status: 'ok', rows: 93 });
    expect(m!.note).toMatch(/letzter Versuch .*rejected/);
    putMonth('2026-01', M1, 93);
  });

  it('leere Datei wird verworfen; gekürzte Datei löscht keine gespeicherten Sätze', async () => {
    putMonth('2026-02', M2, 0);
    const [e] = await importMonths(['2026-02']);
    expect(e!.r.status).toBe('rejected');
    expect(e!.r.note).toMatch(/ohne Sätze/);
    putMonth('2026-02', M2, 40);
    const [f] = await importMonths(['2026-02']);
    expect(f!.r.status).toBe('ok');
    expect(f!.res.refused).toMatch(/40 Sätze, gespeichert sind 82/);
    const [c] =
      await sql`SELECT count(*)::int AS n FROM funding_rate WHERE ts >= ${new Date(M2)} AND ts < '2026-03-01'`;
    expect(c!.n).toBe(82);
    const [m] = await sql`SELECT status, rows, note FROM funding_month WHERE month = '2026-02-01'`;
    expect(m).toMatchObject({ status: 'ok', rows: 82 });
    expect(m!.note).toMatch(/verweigert/);
    putMonth('2026-02', M2, 84, { drop: [10, 11] });
  });

  it('monthGaps zählt Ränder', () => {
    const r = (ts: number): FundingRow => ({
      ts,
      calcTime: ts,
      rate: '0',
      intervalH: 8,
      markPrice: null,
    });
    expect(monthGaps('2026-02', [r(M2 + H8), r(M2 + 2 * H8)]).missing).toBe(1 + 81);
    expect(monthGaps('2026-02', []).missing).toBe(84);
    // Abstand kein Vielfaches, Ende neben dem Raster: je eine
    const full = Array.from({ length: 84 }, (_, i) => r(M2 + i * H8));
    full[83] = r(M2 + 83 * H8 - 3 * 3_600_000);
    const g = monthGaps('2026-02', full);
    expect(g.missing).toBe(2);
    expect(g.gaps.join(' ')).toMatch(/passt nicht zum Intervall.*|Ende neben dem Raster/);
  });
});

describe('Rollen (0021)', () => {
  it('of_oi: SELECT/INSERT funding_rate, SELECT funding_month – kein UPDATE/DELETE', async () => {
    const o = connect({ ...cfg, user: ROLE, password: PW });
    try {
      await o`SELECT count(*) FROM funding_rate`;
      await o`SELECT count(*) FROM funding_month`;
      for (const q of [
        o`UPDATE funding_rate SET rate = 0`,
        o`DELETE FROM funding_rate`,
        o`TRUNCATE funding_rate`,
        o`INSERT INTO funding_month (sym_id, month, status, path, importer_version) VALUES (1, '2026-05-01', 'missing', 'x', 'x')`,
        o`UPDATE funding_month SET rows = 0`,
        // src nur per Standard (2): of_oi darf keine „Archivzeilen" anlegen
        o`INSERT INTO funding_rate (sym_id, ts, calc_time, rate, interval_h, src) VALUES (1, '2027-02-01', '2027-02-01', 0, 8, 1)`,
      ])
        await expect(q).rejects.toMatchObject({ code: '42501' });
    } finally {
      await o.end();
    }
  });

  it('of_api liest funding_rate/funding_month und schreibt nichts; Admin-Store wird abgelehnt', async () => {
    const a = connect({ ...cfg, user: APIR, password: PW });
    try {
      await a`SELECT count(*) FROM funding_rate`;
      await a`SELECT count(*) FROM funding_month`;
      const [p] =
        await sql`SELECT has_table_privilege('of_api', 'funding_rate', 'INSERT') AS i, has_table_privilege('of_api', 'funding_month', 'SELECT') AS s`;
      expect(p).toEqual({ i: false, s: true });
    } finally {
      await a.end();
    }
    expect(await new FundingStore(cfg).elevatedRole()).toMatch(
      /Superuser|of_admin|Schema|funding_rate/,
    );
  });

  it('Prüfbedingungen', async () => {
    for (const q of [
      sql`INSERT INTO funding_rate (sym_id, ts, calc_time, rate, interval_h, src) VALUES (1, '2027-01-01 00:30', '2027-01-01 00:30', 0, 8, 2)`,
      sql`INSERT INTO funding_rate (sym_id, ts, calc_time, rate, interval_h, src) VALUES (1, '2027-01-01 00:00', '2027-01-01 00:02', 0, 8, 2)`,
      sql`INSERT INTO funding_rate (sym_id, ts, calc_time, rate, interval_h, src) VALUES (1, '2027-01-01 00:00', '2027-01-01 00:00', 0, 3, 2)`,
      sql`INSERT INTO funding_rate (sym_id, ts, calc_time, rate, interval_h, src) VALUES (1, '2027-01-01 00:00', '2027-01-01 00:00', 0.5, 8, 2)`,
      sql`INSERT INTO funding_month (sym_id, month, status, path, importer_version) VALUES (1, '2027-01-02', 'missing', 'x', 'x')`,
      sql`INSERT INTO funding_month (sym_id, month, status, path, importer_version) VALUES (1, '2027-01-01', 'ok', 'x', 'x')`,
    ])
      await expect(q).rejects.toThrow(/check/i);
  });
});

describe('Migration 0021', () => {
  it('down entfernt die Tabellen, up stellt sie samt Rechten wieder her', async () => {
    // 0022/0023 (Refill) liegen darüber und werden mit zurückgerollt
    expect(await migrateDown(sql, 4)).toEqual([
      '0024_refill_cand',
      '0023_refill_api',
      '0022_refill',
      '0021_funding',
    ]);
    const [g] =
      await sql`SELECT to_regclass('funding_rate') AS a, to_regclass('funding_month') AS b,
                                 to_regclass('oi_5m') IS NOT NULL AS oi`;
    expect(g).toEqual({ a: null, b: null, oi: true });
    expect(await migrateUp(sql)).toEqual([
      '0021_funding',
      '0022_refill',
      '0023_refill_api',
      '0024_refill_cand',
    ]);
    const [h] = await sql`
      SELECT has_column_privilege('of_oi', 'funding_rate', 'rate', 'INSERT') AS i,
             has_table_privilege('of_oi', 'funding_rate', 'UPDATE') AS u,
             has_table_privilege('of_api', 'funding_rate', 'SELECT') AS a,
             has_table_privilege('of_oi', 'oi_5m', 'INSERT') AS oi`;
    expect(h).toEqual({ i: true, u: false, a: true, oi: true });
  });
});
