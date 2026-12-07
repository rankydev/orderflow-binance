// Open Interest (Etappe B2a, Migration 0020) auf einer eigenen Test-DB: Archivimport idempotent,
// Zeitbezug 'at'/'shifted' mit Übernahme des Slots 00:00, Ersetzen-Regel für REST-Zeilen, verworfene
// Dateien, Rollenrechte (of_oi, of_api), Speicher des oi-recorders, Migration 0020 down/up.
import {
  formatDay,
  getSymbol,
  METRICS_HEADER,
  parseConfig,
  parseDay,
  unitString,
  type DbConfig,
} from '@orderflow/core';
import { connect, dropAndCreateDatabase, migrateDown, migrateUp, type Sql } from '@orderflow/db';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LockLostError, OiStore } from '../../book-recorder/src/oi/store.ts';
import { assembleDay, OiDbWriter, readMetricsDay, type OiDayRead } from '../src/oi.ts';
import { putVisionFile, tmpDir } from './helpers.ts';

const base = parseConfig(process.env).db;
const cfg: DbConfig = { ...base, database: `${base.database}_test_oi` };
const BTC = getSymbol('BTCUSDT');
const ROLE = `of_oi_t_${randomBytes(4).toString('hex')}`;
const APIR = `of_api_t_${randomBytes(4).toString('hex')}`;
const PW = randomBytes(18).toString('hex');
const D = parseDay('2026-06-01');
const P = 300_000;
let sql: Sql;
let dataDir: string;

const mark = (openTime: number) => 60_000 + ((openTime / 60_000) % 41) * 2.5;
const time = (t: number) => new Date(t).toISOString().slice(0, 19).replace('T', ' ');
const oiAt = (t: number) => 90_000_000 + ((t / P) % 1000) * 7; // Lots
const val = (oi: number, t: number) => ((oi / 1000) * mark(t - 60_000)).toFixed(2);

/** metrics-Datei eines Tages; shifted: Werte = Stand 5 min nach create_time. */
function putMetrics(
  day: number,
  o: {
    shifted?: boolean;
    offsetMs?: number;
    drop?: number[];
    change?: Map<number, number>;
    head?: string;
    /** ab dieser Zeile Stand 5 min später (gemischte Datei) */
    shiftFrom?: number;
    extra?: string[];
  } = {},
) {
  const lines = [o.head ?? METRICS_HEADER.join(',')];
  for (let i = 0; i < 288; i++) {
    if (o.drop?.includes(i)) continue;
    const ct = day * 86_400_000 + i * P;
    const st =
      ct + (o.offsetMs ?? (o.shifted || (o.shiftFrom !== undefined && i >= o.shiftFrom) ? P : 0));
    const oi = o.change?.get(i) ?? oiAt(st - (st % P));
    lines.push(`${time(ct)},BTCUSDT,${oi / 1000},${val(oi, st)},1.5,2.25,1.75,0.9`);
  }
  lines.push(...(o.extra ?? []));
  putVisionFile(
    dataDir,
    `futures/um/daily/metrics/BTCUSDT/BTCUSDT-metrics-${formatDay(day)}.zip`,
    lines.join('\n') + '\n',
  );
}
function putMark(day: number) {
  const lines = [
    'open_time,open,high,low,close,volume,close_time,quote_volume,count,taker_buy_volume,taker_buy_quote_volume,ignore',
  ];
  for (let m = 0; m < 1440; m++) {
    const t = day * 86_400_000 + m * 60_000;
    lines.push(`${t},1,1,1,${mark(t)},0,${t + 59_999},0,60,0,0,0`);
  }
  putVisionFile(
    dataDir,
    `futures/um/daily/markPriceKlines/BTCUSDT/1m/BTCUSDT-1m-${formatDay(day)}.zip`,
    lines.join('\n') + '\n',
  );
}

async function importDays(days: number[]) {
  const w = new OiDbWriter(cfg, 'test');
  await w.open(BTC);
  const out = [];
  try {
    let prev: OiDayRead | null = await readMetricsDay(dataDir, BTC, days[0]! - 1);
    for (const d of days) {
      const r = await readMetricsDay(dataDir, BTC, d);
      const rows =
        r.status === 'ok'
          ? assembleDay(d, r, prev)
          : { rows: [], missing: [], carried: 0, carryConflict: 0, keep: [] };
      prev = r;
      out.push({ r, rows, res: await w.writeDay(BTC, r, rows) });
    }
  } finally {
    await w.close();
  }
  return out;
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
  dataDir = tmpDir('ofb-oi-');
  // Vortag (D−1) 'at', D 'shifted', D+1 'shifted', D+2 'at'
  putMetrics(D - 1);
  putMetrics(D, { shifted: true });
  putMetrics(D + 1, { shifted: true });
  putMetrics(D + 2);
  for (const d of [D - 1, D, D + 1, D + 2]) putMark(d);
});
afterAll(async () => {
  await sql?.end();
  const admin = connect(base);
  await admin.unsafe(`DROP DATABASE IF EXISTS ${cfg.database} WITH (FORCE)`).catch(() => {});
  await admin.unsafe(`DROP ROLE IF EXISTS ${ROLE}`).catch(() => {});
  await admin.unsafe(`DROP ROLE IF EXISTS ${APIR}`).catch(() => {});
  await admin.end();
});

const t0 = (d: number) => d * 86_400_000;
async function day(d: number) {
  return sql`
    SELECT (extract(epoch FROM ts) * 1000)::bigint::float8 AS ts, oi::float8 AS oi, oi_val::text AS v, src, inserted_at
      FROM oi_5m WHERE sym_id = 1 AND ts >= ${new Date(t0(d))} AND ts < ${new Date(t0(d + 1))} ORDER BY ts`;
}

describe('Archivimport oi', () => {
  it('Zeitbezug: shifted um +5 min, Slot 00:00 aus der Vortagsdatei, Wert = Stand bei ts', async () => {
    const out = await importDays([D, D + 1, D + 2]);
    expect(out.map((x) => x.r.timeRef?.ref)).toEqual(['shifted', 'shifted', 'at']);
    // D: Vortag 'at' liefert 00:00 nicht → genau dieser Slot fehlt
    expect(out[0]!.rows.missing).toEqual([t0(D)]);
    expect(out[1]!.rows).toMatchObject({ carried: 1, carryConflict: 0, missing: [] });
    // D+2 'at' und Vortag 'shifted' liefern beide 00:00 – gleich
    expect(out[2]!.rows).toMatchObject({ carried: 0, carryConflict: 0, missing: [] });
    for (const d of [D + 1, D + 2]) {
      const rows = await day(d);
      expect(rows).toHaveLength(288);
      for (const r of rows) {
        expect(r.oi).toBe(oiAt(r.ts));
        expect(r.v).toBe(val(oiAt(r.ts), r.ts).replace(/\.?0+$/, ''));
      }
    }
    const [m] =
      await sql`SELECT status, time_ref, rows, missing_slots, note FROM oi_day WHERE day = ${formatDay(D)}::date`;
    expect(m).toMatchObject({ status: 'ok', time_ref: 'shifted', rows: 287, missing_slots: 1 });
    expect(m!.note).toMatch(/Zeitbezug shifted/);
  });

  it('idempotent: zweiter Lauf ändert nichts (auch inserted_at nicht)', async () => {
    const before = await day(D + 1);
    const out = await importDays([D, D + 1, D + 2]);
    for (const x of out) expect(x.res).toMatchObject({ inserted: 0, updated: 0, deleted: 0 });
    expect(out[1]!.res.unchanged).toBe(288);
    expect(await day(D + 1)).toEqual(before);
  });

  it('REST-Zeilen nur ersetzen, wenn Werte abweichen; gezählt; REST-Zeile ohne Archivslot bleibt', async () => {
    const d = D + 3;
    putMetrics(d, { drop: [100] });
    putMark(d);
    const a = t0(d) + 10 * P;
    const b = t0(d) + 11 * P;
    const c = t0(d) + 100 * P;
    await sql`INSERT INTO oi_5m (sym_id, ts, oi, oi_val, src) VALUES
      (1, ${new Date(a)}, ${oiAt(a)}, ${val(oiAt(a), a)}, 2),
      (1, ${new Date(b)}, ${oiAt(b) + 5}, ${val(oiAt(b), b)}, 2),
      (1, ${new Date(c)}, 123, 456, 2)`;
    const [x] = await importDays([d]);
    expect(x!.res).toMatchObject({ restDiff: 1, restFilled: 1, inserted: 285, updated: 2 });
    expect(x!.res.restDiffSamples[0]!.ts).toBe(new Date(b).toISOString());
    const rows = await day(d);
    expect(rows.find((r) => r.ts === b)).toMatchObject({ oi: oiAt(b), src: 1 });
    expect(rows.find((r) => r.ts === c)).toMatchObject({ oi: 123, src: 2 });
    const [m] =
      await sql`SELECT rest_diff, rest_filled, missing_slots FROM oi_day WHERE day = ${formatDay(d)}::date`;
    expect(m).toEqual({ rest_diff: 1, rest_filled: 1, missing_slots: 1 });
    // Wiederholung: nichts mehr zu ersetzen, Zähler bleiben
    const [y] = await importDays([d]);
    expect(y!.res).toMatchObject({
      restDiff: 0,
      restFilled: 0,
      inserted: 0,
      updated: 0,
      deleted: 0,
    });
    const [m2] =
      await sql`SELECT rest_diff, rest_filled FROM oi_day WHERE day = ${formatDay(d)}::date`;
    expect(m2).toEqual({ rest_diff: 1, rest_filled: 1 });
  });

  it('neu erzeugte Archivdatei: geänderte Slots aktualisiert, weggefallene gelöscht', async () => {
    const d = D + 4;
    putMetrics(d);
    putMark(d);
    await importDays([d]);
    putMetrics(d, { drop: [5], change: new Map([[7, oiAt(t0(d) + 7 * P) + 1000]]) });
    const [x] = await importDays([d]);
    expect(x!.res).toMatchObject({ inserted: 0, deleted: 1, unchanged: 286 });
    // geänderte Menge passt nicht mehr exakt zum Mark-Preis, bleibt aber eine Archivzeile
    expect(x!.res.updated).toBe(1);
    expect((await day(d)).length).toBe(287);
  });

  it('verworfene Datei (Kopf) und unklarer Zeitbezug: nur oi_day, oi_5m unberührt', async () => {
    const d = D + 5;
    putMetrics(d, { head: METRICS_HEADER.join(',').replace('symbol', 'sym') });
    putMark(d);
    const [x] = await importDays([d]);
    expect(x!.r.status).toBe('rejected');
    expect(await day(d)).toHaveLength(0);
    const [m] =
      await sql`SELECT status, note, time_ref FROM oi_day WHERE day = ${formatDay(d)}::date`;
    expect(m).toMatchObject({ status: 'rejected', time_ref: null });
    expect(m!.note).toMatch(/Kopfzeile/);
    // Werte passen zu keinem der beiden Stände (Stand 2 min nach create_time)
    putMetrics(d, { offsetMs: 120_000 });
    const [y] = await importDays([d]);
    expect(y!.r.note).toMatch(/Zeitbezug unklar/);
  });

  it('späterer Fehlschlag (verworfen) überschreibt ein ok-Manifest nicht', async () => {
    const d = D + 4;
    const before = await day(d);
    putMetrics(d, { head: 'kaputt' });
    const [x] = await importDays([d]);
    expect(x!.r.status).toBe('rejected');
    const [m] =
      await sql`SELECT status, rows, time_ref, note FROM oi_day WHERE day = ${formatDay(d)}::date`;
    expect(m).toMatchObject({ status: 'ok', rows: 287, time_ref: 'at' });
    expect(m!.note).toMatch(/^letzter Versuch .*rejected/);
    expect(await day(d)).toEqual(before);
    putMetrics(d, { drop: [5], change: new Map([[7, oiAt(t0(d) + 7 * P) + 1000]]) });
  });

  it('Vortagsdatei beim Re-Import nicht ok: Slot 00:00 (aus der verschobenen Vortagsdatei) bleibt', async () => {
    const d = D + 1; // 00:00 stammt aus D ('shifted')
    const before = await day(d);
    expect(before[0]!.ts).toBe(t0(d));
    putMetrics(D, { head: 'kaputt' });
    try {
      const [x] = await importDays([d]);
      expect(x!.rows.keep).toEqual([t0(d)]);
      expect(x!.res).toMatchObject({ deleted: 0, keptSlots: 1, inserted: 0, updated: 0 });
      expect(await day(d)).toEqual(before);
      const [m] =
        await sql`SELECT status, rows, missing_slots, note FROM oi_day WHERE day = ${formatDay(d)}::date`;
      expect(m).toMatchObject({ status: 'ok', rows: 288, missing_slots: 0 });
      expect(m!.note).toMatch(/00:00 aus früherem Import behalten/);
    } finally {
      putMetrics(D, { shifted: true });
    }
  });

  it('gemischte Datei (ab 12:00 Stand 5 min später) wird verworfen; Zählung im Grund', async () => {
    const d = D + 6;
    putMetrics(d, { shiftFrom: 144 });
    putMark(d);
    const [x] = await importDays([d]);
    expect(x!.r.status).toBe('rejected');
    expect(x!.r.note).toMatch(/gemischt.*nur bei ts\+5 min: 14[34]/);
    expect(await day(d)).toHaveLength(0);
  });

  it('widersprüchliche Duplikate: der zum Mark-Preis passende Wert gilt, sonst Datei verworfen', async () => {
    const d = D + 7;
    putMark(d);
    const ct = t0(d) + 50 * P;
    const bad = `${time(ct)},BTCUSDT,${(oiAt(ct) + 3) / 1000},${val(oiAt(ct) + 3, ct + 7 * 60_000)},1,1,1,1`;
    putMetrics(d, { extra: [bad] }); // passende Zeile zuerst, falsche danach
    let [x] = await importDays([d]);
    expect(x!.r.status).toBe('ok');
    expect(x!.r.parse!.dupConflict).toBe(1);
    expect((await day(d)).find((r) => r.ts === ct)!.oi).toBe(oiAt(ct));
    // nur falsche Werte für denselben Slot → verworfen
    const bad2 = `${time(ct)},BTCUSDT,${(oiAt(ct) + 5) / 1000},${val(oiAt(ct) + 5, ct + 7 * 60_000)},1,1,1,1`;
    putMetrics(d, { drop: [50], extra: [bad, bad2] });
    [x] = await importDays([d]);
    expect(x!.r.status).toBe('rejected');
    expect(x!.r.note).toMatch(/widersprüchliche Duplikate/);
  });

  it('Zeile 00:00 einer at-Datei wird mit der Mark-Minute 23:59 des Vortags geprüft', async () => {
    const r = await readMetricsDay(dataDir, BTC, D + 2); // Vortags-Klines D+1 liegen vor
    expect(r.timeRef).toMatchObject({ ref: 'at', n: 288, atOnly: 288 });
    const r0 = await readMetricsDay(dataDir, BTC, D - 1); // Vortag D−2 ohne Klines: 00:00 ungeprüft
    expect(r0.timeRef!.n).toBe(287);
  });

  it('gleichzeitiges REST-Einfügen während des Imports: Import wartet auf die Tabellensperre, kein Konflikt', async () => {
    const d = D + 8;
    putMetrics(d);
    putMark(d);
    const o = connect({ ...cfg, user: ROLE, password: PW });
    try {
      const ts = t0(d) + 20 * P;
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      const tx = o.begin(async (t) => {
        await t`INSERT INTO oi_5m (sym_id, ts, oi, oi_val, src) VALUES (1, ${new Date(ts)}, ${oiAt(ts) + 1}, 1, 2)`;
        await held;
      });
      await new Promise((r) => setTimeout(r, 200));
      const imp = importDays([d]);
      await new Promise((r) => setTimeout(r, 500));
      release();
      await tx;
      const [x] = await imp;
      expect(x!.res).toMatchObject({ restDiff: 1, inserted: 287, updated: 1 });
      expect((await day(d)).find((r) => r.ts === ts)).toMatchObject({ oi: oiAt(ts), src: 1 });
    } finally {
      await o.end();
    }
  });

  it('Raster-CHECK der Tabelle', async () => {
    await expect(
      sql`INSERT INTO oi_5m (sym_id, ts, oi, oi_val, src) VALUES (1, '2026-01-01 00:01:00+00', 1, 1, 2)`,
    ).rejects.toThrow(/check/i);
    await expect(
      sql`INSERT INTO oi_5m (sym_id, ts, oi, oi_val, src) VALUES (1, '2026-01-01 00:05:00.5+00', 1, 1, 2)`,
    ).rejects.toThrow(/check/i);
  });
});

describe('Rollen (0020)', () => {
  it('of_oi: SELECT/INSERT oi_5m, SELECT oi_day/symbol – sonst nichts', async () => {
    const o = connect({ ...cfg, user: ROLE, password: PW });
    try {
      await o`INSERT INTO oi_5m (sym_id, ts, oi, oi_val, src) VALUES (1, '2026-01-01 00:00:00+00', 1, 1, 2)`;
      await o`SELECT count(*) FROM oi_5m`;
      await o`SELECT count(*) FROM oi_day`;
      await o`SELECT count(*) FROM symbol`;
      for (const q of [
        o`UPDATE oi_5m SET oi = 2`,
        o`DELETE FROM oi_5m`,
        o`TRUNCATE oi_5m`,
        o`INSERT INTO oi_day (sym_id, day, status, path, missing_slots, importer_version) VALUES (1, '2026-01-01', 'missing', 'x', 288, 'x')`,
        o`UPDATE oi_day SET rows = 0`,
        o`SELECT 1 FROM fp_1m LIMIT 1`,
        o`SELECT 1 FROM bar_1m LIMIT 1`,
        o`SELECT 1 FROM book_1m LIMIT 1`,
        o`SELECT 1 FROM liq_event LIMIT 1`,
        o`SELECT 1 FROM data_day LIMIT 1`,
        o`UPDATE symbol SET data_from = data_from`,
        o`CREATE TABLE of_oi_probe (x int)`,
      ])
        await expect(q).rejects.toMatchObject({ code: '42501' });
      const [p] = await sql`
        SELECT has_table_privilege('of_oi', 'oi_5m', 'UPDATE') AS upd, has_schema_privilege('of_oi', 'public', 'CREATE') AS ddl,
               (SELECT rolconnlimit FROM pg_roles WHERE rolname = 'of_oi') AS lim,
               (SELECT rolconfig FROM pg_roles WHERE rolname = 'of_oi') AS conf`;
      expect(p).toMatchObject({ upd: false, ddl: false, lim: 2 });
      expect(p!.conf).toEqual(expect.arrayContaining(['statement_timeout=30s', 'lock_timeout=5s']));
    } finally {
      await o.end();
      await sql`DELETE FROM oi_5m WHERE ts = '2026-01-01 00:00:00+00'`;
    }
  });

  it('of_api liest oi_5m/oi_day und schreibt nichts', async () => {
    const a = connect({ ...cfg, user: APIR, password: PW });
    try {
      await a`SELECT count(*) FROM oi_5m`;
      await a`SELECT count(*) FROM oi_day`;
      await expect(
        a`INSERT INTO oi_5m (sym_id, ts, oi, oi_val, src) VALUES (1, '2026-01-01', 1, 1, 2)`,
      ).rejects.toThrow(/read-only|permission/);
      const [p] =
        await sql`SELECT has_table_privilege('of_api', 'oi_5m', 'INSERT') AS i, has_table_privilege('of_api', 'oi_day', 'SELECT') AS s`;
      expect(p).toEqual({ i: false, s: true });
    } finally {
      await a.end();
    }
  });
});

describe('OiStore (oi-recorder, Rolle of_oi)', () => {
  it('fügt ein, überschreibt nie; Lock verhindert Doppelstart; erkennt keine erhöhten Rechte', async () => {
    const st = new OiStore({ ...cfg, user: ROLE, password: PW });
    await st.open();
    try {
      expect(await st.elevatedRole()).toBeNull();
      await st.checkSymbol(BTC);
      const second = new OiStore({ ...cfg, user: ROLE, password: PW });
      await expect(second.open()).rejects.toThrow(/oi-Lock/);
      const last = (await st.lastTs(1))!;
      expect(last).toBe(t0(D + 9) - P); // jüngster Archivslot (D+8 23:55)
      const n = await st.insert(1, [
        { ts: last, oi: 1, oiVal: '1' }, // vorhanden (Archiv) → bleibt
        { ts: last + P, oi: 7, oiVal: '8.5' },
        { ts: last + 2 * P, oi: 9, oiVal: '10' },
      ]);
      expect(n).toBe(2);
      expect(await st.lastTs(1)).toBe(last + 2 * P);
      const [r] = await sql`SELECT oi::int AS oi, src FROM oi_5m WHERE ts = ${new Date(last)}`;
      expect(r).toEqual({ oi: oiAt(last), src: 1 });
      expect(await st.archiveUntil(1)).toBe(formatDay(D + 8));
      // Verbindung serverseitig getrennt → neu verbinden, Lock neu nehmen
      await sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'orderflow-oi-recorder'`;
      expect(await st.insert(1, [{ ts: last + 3 * P, oi: 1, oiVal: '1' }])).toBe(1);
      expect(st.reconnects).toBe(1);
      const admin = new OiStore(cfg);
      await expect(admin.open()).rejects.toThrow(/oi-Lock/);
      // Verbindung weg und ein anderer Prozess hat den Lock inzwischen → LockLostError (kein stilles Schreiben)
      await sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'orderflow-oi-recorder'`;
      const other = new OiStore({ ...cfg, user: ROLE, password: PW });
      await other.open();
      try {
        const err = await st
          .insert(1, [{ ts: last + 4 * P, oi: 1, oiVal: '1' }])
          .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(LockLostError);
        expect((err as Error).name).toBe('LockLostError');
      } finally {
        await other.close();
      }
    } finally {
      await st.close();
    }
    const adm = new OiStore(cfg);
    await adm.open();
    try {
      expect(await adm.elevatedRole()).toMatch(/Superuser|of_admin|Schema|oi_5m/);
    } finally {
      await adm.close();
    }
  });
});

describe('Migration 0020', () => {
  it('down entfernt Tabellen und Rechte von of_oi, up stellt sie wieder her', async () => {
    // 0021 (Funding) baut auf 0020 auf (Rechte von of_oi) und wird mit zurückgerollt, 0022/0023 (Refill) liegen darüber
    expect(await migrateDown(sql, 5)).toEqual([
      '0024_refill_cand',
      '0023_refill_api',
      '0022_refill',
      '0021_funding',
      '0020_oi',
    ]);
    const [g] = await sql`
      SELECT to_regclass('oi_5m') AS a, to_regclass('oi_day') AS b,
             has_table_privilege('of_oi', 'symbol', 'SELECT') AS s`;
    expect(g).toEqual({ a: null, b: null, s: false });
    expect(await migrateUp(sql)).toEqual([
      '0020_oi',
      '0021_funding',
      '0022_refill',
      '0023_refill_api',
      '0024_refill_cand',
    ]);
    const [h] = await sql`
      SELECT has_table_privilege('of_oi', 'oi_5m', 'INSERT') AS i, has_table_privilege('of_api', 'oi_5m', 'SELECT') AS a,
             (SELECT count(*)::int FROM timescaledb_information.hypertables WHERE hypertable_name LIKE 'oi_%') AS ht`;
    expect(h).toEqual({ i: true, a: true, ht: 0 });
  });
});
