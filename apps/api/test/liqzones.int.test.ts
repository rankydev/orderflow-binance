// Integrationstests von GET /api/v1/liqzones/input gegen "<OF_DB_NAME>_test_api_lz" (eigene Testdatenbank,
// Rolle als Spiegel von of_api). Beweist:
//  - of_api genügt (bar_1m, data_day, data_minute_issue, oi_5m, oi_day lesen; Chunk-Sperren);
//  - Spalten: Minuten dicht (genullt ohne Kerze bzw. in bars_missing), OI-Punkte in [from, to];
//  - Abdeckung: not_available, oi_interp, oi_gap, bars_missing, bars_provisional, pending;
//  - final (Tage unveränderlich, OI-Slots vorhanden oder bestätigt, kein pending), Cache-Control, 304;
//  - Grenzen und Fehler (400, 404, 422);
//  - /symbols: liqZones je Symbol, limits.liqzones;
//  - die Antwort lässt sich direkt in den Rechenkern füttern.
import {
  decodeLzInput,
  defaultParams,
  LzEngine,
  parseConfig,
  type DbConfig,
  type DecodedLzInput,
} from '@orderflow/core';
import { connect, dropAndCreateDatabase, migrateUp, type Sql } from '@orderflow/db';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Catalog } from '../src/catalog.ts';
import { parseApiConfig, type ApiConfig } from '../src/config.ts';
import { createPool } from '../src/db.ts';
import { startApi, type RunningApi } from '../src/main.ts';
import { mirrorApiRole } from './api-role.ts';

const base = parseConfig(process.env).db;
const testDb = `${base.database}_test_api_lz`;
const adminCfg: DbConfig = { ...base, database: testDb };
const TEST_ROLE = 'of_api_test_lz';
const apiPassword = randomBytes(18).toString('hex');

const MIN = 60_000;
const H = 3_600_000;
const DAY = 86_400_000;
const DD = 20_700; // 2026-09-04
const D0 = DD * DAY;
const iso = (t: number) => new Date(t).toISOString();
const date = (d: number) => iso(d * DAY).slice(0, 10);

let admin: Sql;
let api: RunningApi;

function apiCfg(over: Partial<ApiConfig> = {}): ApiConfig {
  const c = parseApiConfig({
    ...process.env,
    OF_DB_NAME: testDb,
    OF_API_DB_USER: TEST_ROLE,
    OF_API_DB_PASSWORD: apiPassword,
  });
  return { ...c, port: 0, pollMs: 100, adminPort: 0, diagHeaders: true, ...over };
}

async function get(path: string, init: RequestInit = {}) {
  const res = await fetch(api.url + path, init);
  const buf = new Uint8Array(await res.arrayBuffer());
  return {
    res,
    buf,
    json: () => JSON.parse(new TextDecoder().decode(buf)) as Record<string, unknown>,
    decode: (): DecodedLzInput => decodeLzInput(buf),
  };
}

const url = (from: number, to: number, sym = 'BTCUSDT') =>
  `/api/v1/liqzones/input?sym=${sym}&from=${from}&to=${to}`;

/** Preis der Minute (price_unit 0,01): 100 000 USDT + Minute im Tag · 1 USDT. */
const lowOf = (t: number) => 10_000_000 + ((t % DAY) / MIN) * 100;

beforeAll(async () => {
  await dropAndCreateDatabase(adminCfg);
  admin = connect(adminCfg);
  await migrateUp(admin);
  await mirrorApiRole(admin, TEST_ROLE, apiPassword);
  await admin`INSERT INTO symbol (sym_id, name, price_unit, price_decimals, tick_ref_units, qty_unit,
                                  qty_decimals, data_from)
              VALUES (1, 'BTCUSDT', 0.01, 2, 10, 0.001, 3, ${date(DD - 1)}::date),
                     (2, 'ETHUSDT', 0.001, 3, 10, 0.001, 3, ${date(DD - 1)}::date)`;
  // Tage DD−1 … DD+2 final_ok (unveränderlich), DD+3 Live-Tag bis 12:00 (provisional), DD+4 ohne Zeile
  for (let d = DD - 1; d <= DD + 3; d++) {
    const live = d === DD + 3;
    await admin`INSERT INTO data_day (sym_id, day, state, version, source, edge_pending, edge_first_pending,
                                      edge_last_pending, rows, first_agg_id, last_agg_id, live_until)
                VALUES (1, ${date(d)}::date, ${live ? 'provisional' : 'final_ok'}, 3,
                        ${live ? 'live' : 'vision'}, ${live}, false, ${live}, 1440,
                        ${(d - DD + 2) * 1_000_000}, ${(d - DD + 3) * 1_000_000 - 1},
                        ${live ? new Date(d * DAY + 12 * H) : null})`;
  }
  // Kerzen: jede Minute bis DD+3 12:00
  await admin.unsafe(
    `INSERT INTO bar_1m
     SELECT 1, t, lp + 50, lp + 300, lp, lp + 100, 1000 + m, 2000 + m, 10, 10, 1, 1, 1, 0, 0, 0, 0, 0, 0, 3, 1
       FROM (SELECT t, (extract(epoch FROM t)::int8 % 86400) / 60 AS m,
                    10000000 + ((extract(epoch FROM t)::int8 % 86400) / 60) * 100 AS lp
               FROM generate_series($1::timestamptz, $2::timestamptz - interval '1 minute',
                                    interval '1 minute') t) x`,
    [iso(D0 - DAY), iso(D0 + 3 * DAY + 12 * H)],
  );
  // Kerze im pending-Bereich (DD+3 13:00, hinter live_until) mit Lückenminute: muss genullt ankommen
  await admin.unsafe(
    `INSERT INTO bar_1m VALUES (1, $1::timestamptz, 9000000, 9000100, 9000000, 9000050, 5, 5, 1, 1, 1, 1, 1, 0,
                                0, 0, 0, 0, 0, 1, 0)`,
    [iso(D0 + 3 * DAY + 13 * H)],
  );
  await admin`INSERT INTO data_minute_issue (sym_id, ts, kind) VALUES (1, ${new Date(D0 + 3 * DAY + 13 * H)}, 'gap')`;
  // Lückenminute (missing) DD+1 05:00 – die Kerze dort wird genullt; mismatch DD+1 06:00 bleibt
  await admin`INSERT INTO data_minute_issue (sym_id, ts, kind, d_q) VALUES
    (1, ${new Date(D0 + DAY + 5 * H)}, 'missing', 5), (1, ${new Date(D0 + DAY + 6 * H)}, 'mismatch', 7)`;
  // OI ab DD−1 06:00 bis DD+3 18:00, ohne: DD 10:05/10:10 (oi_interp), DD+1 12:00 … 12:50 (oi_gap),
  // DD+2 08:00 (im Archiv bestätigt fehlend: oi_day ok)
  await admin.unsafe(
    `INSERT INTO oi_5m (sym_id, ts, oi, oi_val, src)
     SELECT 1, t, 8000000 + (extract(epoch FROM t)::int8 / 300) % 1000, 1, 1
       FROM generate_series($1::timestamptz, $2::timestamptz, interval '5 minutes') t
      WHERE NOT (t IN ($3::timestamptz, $4::timestamptz, $5::timestamptz)
                 OR (t >= $6::timestamptz AND t <= $7::timestamptz))`,
    [
      iso(D0 - DAY + 6 * H),
      iso(D0 + 3 * DAY + 18 * H),
      iso(D0 + 10 * H + 5 * MIN),
      iso(D0 + 10 * H + 10 * MIN),
      iso(D0 + 2 * DAY + 8 * H),
      iso(D0 + DAY + 12 * H),
      iso(D0 + DAY + 12 * H + 50 * MIN),
    ],
  );
  await admin`INSERT INTO oi_day (sym_id, day, status, path, sha256, checksum_ok, rows, missing_slots,
                                  time_ref, importer_version)
              VALUES (1, ${date(DD + 2)}::date, 'ok', 'x', 'abc', true, 287, 1, 'at', 'test')`;
  const chunks = await admin<{ c: string }[]>`
    SELECT format('%I.%I', chunk_schema, chunk_name) AS c FROM timescaledb_information.chunks
     WHERE hypertable_name = 'bar_1m'`;
  for (const { c } of chunks)
    await admin.unsafe(`CALL convert_to_columnstore('${c}'::regclass, if_not_columnstore => true)`);
  api = await startApi(apiCfg(), { logger: false });
}, 180_000);

afterAll(async () => {
  try {
    await api?.close();
    await admin?.unsafe(`DROP OWNED BY ${TEST_ROLE}`);
    await admin?.unsafe(`DROP ROLE IF EXISTS ${TEST_ROLE}`);
  } finally {
    await admin?.end();
  }
});

const span = (from: number, to: number, reason: string | null) => ({
  from,
  to,
  status:
    reason === null
      ? 'ok'
      : ['oi_interp', 'oi_gap', 'bars_provisional'].includes(reason)
        ? 'partial'
        : 'none',
  reason,
});

describe('GET /api/v1/liqzones/input', () => {
  it('finaler Block: Spalten, OI in [from, to], bestätigt fehlender Slot, 304', async () => {
    const from = D0 + 2 * DAY;
    const r = await get(url(from, from + DAY));
    expect(r.res.status).toBe(200);
    const d = r.decode();
    expect(d.meta.final).toBe(true);
    expect(r.res.headers.get('cache-control')).toBe('public, max-age=604800');
    expect(d.meta.gridUnits).toBe(1000);
    expect(d.meta.modelHint).toBe('LZ1');
    expect(d.meta.oiSince).toBe(D0 - DAY + 6 * H);
    expect(d.header.n).toBe(1440);
    expect(d.minutes.lo[0]).toBe(lowOf(from));
    expect(d.minutes.hi[0]).toBe(lowOf(from) + 300);
    expect(d.minutes.buyQ[17]).toBe(1017);
    expect(d.minutes.sellQ[17]).toBe(2017);
    // 289 Slots in [from, to] (beide Ränder) ohne den fehlenden 08:00
    expect(d.header.m).toBe(288);
    expect(d.oi.oiTs[0]).toBe(from);
    expect(d.oi.oiTs[287]).toBe(from + DAY);
    expect(d.meta.coverage).toEqual([
      span(from, from + 7 * H + 55 * MIN, null),
      span(from + 7 * H + 55 * MIN, from + 8 * H + 5 * MIN, 'oi_interp'),
      span(from + 8 * H + 5 * MIN, from + DAY, null),
    ]);
    const etag = r.res.headers.get('etag')!;
    const again = await get(url(from, from + DAY), { headers: { 'if-none-match': etag } });
    expect(again.res.status).toBe(304);
  });

  it('oi_interp ohne Bestätigung: nicht final', async () => {
    const d = (await get(url(D0, D0 + DAY))).decode();
    expect(d.meta.final).toBe(false);
    expect(d.meta.coverage).toEqual([
      span(D0, D0 + 10 * H, null),
      span(D0 + 10 * H, D0 + 10 * H + 15 * MIN, 'oi_interp'),
      span(D0 + 10 * H + 15 * MIN, D0 + DAY, null),
    ]);
  });

  it('oi_gap und bars_missing (Kerze genullt), mismatch bleibt', async () => {
    const from = D0 + DAY;
    const r = await get(url(from, from + DAY));
    const d = r.decode();
    expect(d.meta.final).toBe(false);
    expect(r.res.headers.get('cache-control')).toBe('no-cache');
    expect(d.meta.coverage).toEqual([
      span(from, from + 5 * H, null),
      span(from + 5 * H, from + 5 * H + MIN, 'bars_missing'),
      span(from + 5 * H + MIN, from + 11 * H + 55 * MIN, null),
      span(from + 11 * H + 55 * MIN, from + 12 * H + 55 * MIN, 'oi_gap'),
      span(from + 12 * H + 55 * MIN, from + DAY, null),
    ]);
    const i = 5 * 60;
    expect([d.minutes.lo[i], d.minutes.hi[i], d.minutes.buyQ[i], d.minutes.sellQ[i]]).toEqual([
      0, 0, 0, 0,
    ]);
    expect(d.minutes.buyQ[i + 60]).toBe(1000 + 360);
  });

  it('Ränder: not_available, bars_provisional, pending; der Kern rechnet bis zum Rand', async () => {
    const from = D0 - DAY;
    const to = D0 + 5 * DAY;
    const r = await get(url(from, to));
    const d = r.decode();
    expect(d.meta.final).toBe(false);
    const cov = d.meta.coverage;
    expect(cov[0]).toEqual(span(from, from + 6 * H, 'not_available'));
    expect(cov.find((c) => c.reason === 'bars_provisional')).toEqual(
      span(D0 + 3 * DAY, D0 + 3 * DAY + 12 * H, 'bars_provisional'),
    );
    expect(cov[cov.length - 1]).toEqual(span(D0 + 3 * DAY + 12 * H, to, 'pending'));
    // keine Kerzen in not_available
    expect(d.minutes.buyQ[0]).toBe(0);
    // Lückenminute unter pending: genullt, obwohl pending den höheren Rang hat
    const ig = (D0 + 3 * DAY + 13 * H - from) / MIN;
    expect([d.minutes.lo[ig], d.minutes.buyQ[ig]]).toEqual([0, 0]);
    // Kern: rechnet bis zum letzten OI-Punkt, dessen Fenster vollständig ist
    const e = new LzEngine(defaultParams('BTCUSDT', 10));
    e.pushMinutes(from, d.minutes.lo, d.minutes.hi, d.minutes.buyQ, d.minutes.sellQ);
    e.pushOi(d.oi.oiTs, d.oi.oi);
    expect(e.process()).toBe(D0 + 3 * DAY + 18 * H);
    expect(e.stats.windows.gap).toBe(1);
    expect(e.stats.windows.interp).toBe(2);
    expect(e.levels(0).rows.length).toBeGreaterThan(0);
  });

  it('Grenzen und Fehler', async () => {
    expect((await get(url(D0 + H, D0 + DAY))).res.status).toBe(400);
    expect((await get(url(D0, D0))).res.status).toBe(400);
    expect((await get(url(D0, D0 + 32 * DAY))).res.status).toBe(400);
    expect((await get(url(D0, D0 + 31 * DAY))).res.status).toBe(200);
    expect((await get(`${url(D0, D0 + DAY)}&tf=1m`)).res.status).toBe(400);
    expect((await get(url(D0, D0 + DAY, 'XRPUSDT'))).res.status).toBe(404);
    const eth = await get(url(D0, D0 + DAY, 'ETHUSDT'));
    expect(eth.res.status).toBe(422);
    expect(eth.json().reason).toBe('liqzones_unavailable');
  });

  it('nachgefüllter älterer OI-Punkt: Katalog zählt neu, danach wieder 304 ohne Datenbank', async () => {
    const u = url(D0 - DAY, D0 + DAY);
    await get(u);
    // REST füllt das Loch DD 10:05 nach (Tag DD liegt mehr als 2 Tage vor dem jüngsten Punkt)
    await admin`INSERT INTO oi_5m (sym_id, ts, oi, oi_val, src)
                VALUES (1, ${new Date(D0 + 10 * H + 5 * MIN)}, 8000123, 1, 2)`;
    const d = (await get(url(D0, D0 + 2 * DAY))).decode(); // neuer Schlüssel: Abweichung bemerkt
    expect(d.oi.oiTs).toContain(D0 + 10 * H + 5 * MIN);
    let revalidated = false;
    for (let k = 0; k < 50 && !revalidated; k++) {
      await new Promise((r) => setTimeout(r, 100));
      const a = await get(u);
      // nur eine Antwort MIT dem nachgefüllten Punkt zählt (eine alte aus dem Server-Cache nicht)
      if (!a.decode().oi.oiTs.includes(D0 + 10 * H + 5 * MIN)) continue;
      const b = await get(u, { headers: { 'if-none-match': a.res.headers.get('etag')! } });
      revalidated = b.res.status === 304 && b.res.headers.get('x-cache') === 'revalidated';
    }
    expect(revalidated).toBe(true);
    await admin`DELETE FROM oi_5m WHERE sym_id = 1 AND ts = ${new Date(D0 + 10 * H + 5 * MIN)}`;
  });

  it('nicht final: Version nur aus dem Inhalt – Minuten später 304, neue Live-Minute neue Version', async () => {
    const u = url(D0 + 2 * DAY, D0 + 9 * DAY);
    const a = await get(u);
    expect(a.decode().meta.final).toBe(false);
    const etag = a.res.headers.get('etag')!;
    const realNow = Date.now.bind(Date);
    // die Uhr läuft über eine Minutengrenze weiter (75 s; unter der Katalog-Frische 3 × 30 s), der Inhalt
    // bleibt: 304 (vorher hashte die Version die Minute „jetzt“). Die Berechnung liegt länger als
    // nonFinalVerifyMs (60 s) zurück: einmal gegen die Datenbank geprüft (N1, nur Metadaten, ohne den
    // Block zu rechnen), danach 304 ohne Datenbank
    expect(apiCfg().nonFinalVerifyMs).toBeLessThan(75_000);
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 75_000);
    try {
      const b = await get(u, { headers: { 'if-none-match': etag } });
      expect(b.res.status).toBe(304);
      expect(b.res.headers.get('x-cache')).toBe('verified');
      const c = await get(u, { headers: { 'if-none-match': etag } });
      expect(c.res.status).toBe(304);
      expect(c.res.headers.get('x-cache')).toBe('revalidated');
    } finally {
      spy.mockRestore();
    }
    // der Recorder schreibt eine Minute (Tagesversion + 1): neue Version, sobald der Katalog sie kennt
    await admin`UPDATE data_day SET version = version + 1 WHERE sym_id = 1 AND day = ${date(DD + 3)}::date`;
    try {
      let changed = false;
      for (let k = 0; k < 50 && !changed; k++) {
        await new Promise((r) => setTimeout(r, 100));
        const c = await get(u, { headers: { 'if-none-match': etag } });
        changed = c.res.status === 200 && c.res.headers.get('etag') !== etag;
      }
      expect(changed).toBe(true);
    } finally {
      await admin`UPDATE data_day SET version = version - 1 WHERE sym_id = 1 AND day = ${date(DD + 3)}::date`;
    }
  });

  /** Warten, bis der Katalog den neuen Stand kennt: Revalidierung mit `etag` gibt nicht mehr 304. */
  async function revalidateUntilChanged(u: string, etag: string, tries = 50) {
    for (let k = 0; k < tries; k++) {
      await new Promise((r) => setTimeout(r, 100));
      const c = await get(u, { headers: { 'if-none-match': etag } });
      if (c.res.status === 200) return c;
    }
    return null;
  }

  it('Nachreview N2: Reparatur des Vortags d0 − 1 (last_agg_id) ändert Inhalt und Version des Blocks', async () => {
    // DD+3 ist ein Live-Tag, der an DD+2 anschließt (first_agg_id = last_agg_id(DD+2) + 1)
    const u = url(D0 + 3 * DAY, D0 + 4 * DAY);
    const a = await get(u);
    const etag = a.res.headers.get('etag')!;
    const covA = a.decode().meta.coverage;
    expect(covA[0]!.reason).toBe('bars_provisional');
    // Neuimport von DD+2 mit anderem Ende (Version + 1): kein Anschluss mehr, DD+3 ab seiner ersten
    // gespeicherten Minute (angeschnitten) → bars_missing am Tagesbeginn
    await admin`UPDATE data_day SET version = version + 1, last_agg_id = last_agg_id - 10
                 WHERE sym_id = 1 AND day = ${date(DD + 2)}::date`;
    try {
      const b = await revalidateUntilChanged(u, etag);
      expect(b).not.toBeNull();
      expect(b!.res.headers.get('etag')).not.toBe(etag);
      expect(b!.decode().meta.coverage[0]!.reason).toBe('bars_missing');
    } finally {
      await admin`UPDATE data_day SET version = version - 1, last_agg_id = last_agg_id + 10
                   WHERE sym_id = 1 AND day = ${date(DD + 2)}::date`;
    }
  });

  it('Nachreview N3: neuer OI-Punkt am Tag d1 + 1 nach to + 30 min ändert die Version nicht', async () => {
    // Block DD+1 … DD+2 (nicht final, oi_gap unbestätigt); DD+3 hat Punkte bis 18:00
    const u = url(D0 + DAY, D0 + 3 * DAY);
    const a = await get(u);
    expect(a.decode().meta.final).toBe(false);
    const etag = a.res.headers.get('etag')!;
    const t = new Date(D0 + 3 * DAY + 18 * H + 5 * MIN);
    await admin`INSERT INTO oi_5m (sym_id, ts, oi, oi_val, src) VALUES (1, ${t}, 8000777, 1, 2)`;
    try {
      // Katalog (pollMs 100) und Server-Cache (nonFinalTtlMs) haben den neuen Punkt sicher gesehen
      await new Promise((r) => setTimeout(r, 1500));
      expect((await get(u, { headers: { 'if-none-match': etag } })).res.status).toBe(304);
      const b = await get(u);
      expect(b.res.headers.get('etag')).toBe(etag);
      expect(b.buf).toEqual(a.buf);
    } finally {
      await admin`DELETE FROM oi_5m WHERE sym_id = 1 AND ts = ${t}`;
    }
  });

  it('Nachreview N1: veralteter Katalog (älterer nachgefüllter Punkt) – nach nonFinalVerifyMs neue Version', async () => {
    const u = url(D0 - DAY, D0 + DAY);
    const a = await get(u);
    expect(a.decode().meta.final).toBe(false);
    const etag = a.res.headers.get('etag')!;
    const t = new Date(D0 + 10 * H + 5 * MIN); // Tag DD: der Katalog zählt ihn nicht neu
    await admin`INSERT INTO oi_5m (sym_id, ts, oi, oi_val, src) VALUES (1, ${t}, 8000123, 1, 2)`;
    const realNow = Date.now.bind(Date);
    try {
      await new Promise((r) => setTimeout(r, 400)); // Katalog läuft (pollMs 100), zählt DD nicht neu
      // innerhalb von nonFinalVerifyMs: 304 aus dem Katalog (bekanntes, benanntes Fenster)
      const b = await get(u, { headers: { 'if-none-match': etag } });
      expect(b.res.status).toBe(304);
      // danach prüft die Route die Version gegen die Datenbank: weicht ab → neue Version mit dem Punkt
      const iv = apiCfg().nonFinalVerifyMs;
      const spy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + iv + 1_000);
      try {
        const c = await get(u, { headers: { 'if-none-match': etag } });
        expect(c.res.status).toBe(200);
        expect(c.res.headers.get('etag')).not.toBe(etag);
        expect(c.decode().oi.oiTs).toContain(t.getTime());
      } finally {
        spy.mockRestore();
      }
    } finally {
      await admin`DELETE FROM oi_5m WHERE sym_id = 1 AND ts = ${t}`;
    }
  });

  it('jede Inhaltsänderung ändert die Version (aus der Datenbank, ohne Server-Cache)', async () => {
    // eigene Instanz ohne Cache für nicht finale Antworten: jede Antwort kommt aus einem Snapshot
    const api2 = await startApi(apiCfg({ nonFinalTtlMs: 0 }), { logger: false });
    const g = async (u: string) => {
      const res = await fetch(api2.url + u);
      return { etag: res.headers.get('etag')!, body: new Uint8Array(await res.arrayBuffer()) };
    };
    const same = (a: Uint8Array, b: Uint8Array) =>
      a.length === b.length && a.every((x, i) => x === b[i]);
    type Step = () => Promise<unknown>;
    const cases: { name: string; u: string; on: Step; off: Step; pre?: Step; post?: Step }[] = [
      {
        name: 'neue Live-Minute (Recorder: Kerze, live_until, Tagesversion)',
        u: url(D0 + DAY, D0 + 4 * DAY),
        on: async () => {
          await admin.unsafe(
            `INSERT INTO bar_1m VALUES (1, $1::timestamptz, 9000000, 9000100, 9000000, 9000050, 5, 5, 1, 1, 1,
                                          1, 1, 0, 0, 0, 0, 0, 0, 1, 0)`,
            [iso(D0 + 3 * DAY + 12 * H)],
          );
          await admin`UPDATE data_day SET version = version + 1, live_until = ${new Date(D0 + 3 * DAY + 12 * H + MIN)}
                         WHERE sym_id = 1 AND day = ${date(DD + 3)}::date`;
        },
        off: async () => {
          await admin`UPDATE data_day SET version = version - 1, live_until = ${new Date(D0 + 3 * DAY + 12 * H)}
                         WHERE sym_id = 1 AND day = ${date(DD + 3)}::date`;
          await admin`DELETE FROM bar_1m WHERE sym_id = 1 AND ts = ${new Date(D0 + 3 * DAY + 12 * H)}`;
        },
      },
      {
        name: 'OI-Nachfüllung (REST, im Neuzählfenster)',
        u: url(D0 + DAY, D0 + 4 * DAY),
        on: () =>
          admin`INSERT INTO oi_5m (sym_id, ts, oi, oi_val, src)
                  VALUES (1, ${new Date(D0 + 2 * DAY + 8 * H)}, 8000999, 1, 2)`,
        off: () =>
          admin`DELETE FROM oi_5m WHERE sym_id = 1 AND ts = ${new Date(D0 + 2 * DAY + 8 * H)}`,
      },
      {
        name: 'Archiv-Neuimport (anderer OI-Wert, oi_day neu geschrieben)',
        u: url(D0 + DAY, D0 + 4 * DAY),
        on: async () => {
          await admin`UPDATE oi_5m SET oi = oi + 1 WHERE sym_id = 1 AND ts = ${new Date(D0 + 2 * DAY + 9 * H)}`;
          await admin`UPDATE oi_day SET sha256 = 'abd', imported_at = imported_at + interval '1 hour'
                         WHERE sym_id = 1 AND day = ${date(DD + 2)}::date`;
        },
        off: async () => {
          await admin`UPDATE oi_5m SET oi = oi - 1 WHERE sym_id = 1 AND ts = ${new Date(D0 + 2 * DAY + 9 * H)}`;
          await admin`UPDATE oi_day SET sha256 = 'abc', imported_at = imported_at - interval '1 hour'
                         WHERE sym_id = 1 AND day = ${date(DD + 2)}::date`;
        },
      },
      {
        name: 'Reparatur des Vortags d0 − 1 (last_agg_id, Version)',
        u: url(D0 + 3 * DAY, D0 + 4 * DAY),
        on: () =>
          admin`UPDATE data_day SET version = version + 1, last_agg_id = last_agg_id - 10
                   WHERE sym_id = 1 AND day = ${date(DD + 2)}::date`,
        off: () =>
          admin`UPDATE data_day SET version = version - 1, last_agg_id = last_agg_id + 10
                   WHERE sym_id = 1 AND day = ${date(DD + 2)}::date`,
      },
      {
        // Tag DD+2 vorher provisorisch, dann vom Importer abgeschlossen (unveränderlich)
        name: 'provisional → final (Tagesstand unveränderlich)',
        u: url(D0 + 2 * DAY, D0 + 3 * DAY),
        pre: () =>
          admin`UPDATE data_day SET state = 'provisional' WHERE sym_id = 1 AND day = ${date(DD + 2)}::date`,
        on: () =>
          admin`UPDATE data_day SET state = 'final_ok' WHERE sym_id = 1 AND day = ${date(DD + 2)}::date`,
        off: () =>
          admin`UPDATE data_day SET state = 'provisional' WHERE sym_id = 1 AND day = ${date(DD + 2)}::date`,
        post: () =>
          admin`UPDATE data_day SET state = 'final_ok' WHERE sym_id = 1 AND day = ${date(DD + 2)}::date`,
      },
    ];
    try {
      for (const c of cases) {
        if (c.pre) {
          await c.pre();
          await new Promise((r) => setTimeout(r, 300)); // Katalog-Lauf (s. unten)
        }
        const a = await g(c.u);
        await c.on();
        try {
          const b = await g(c.u);
          expect(same(a.body, b.body), c.name).toBe(false);
          expect(b.etag, c.name).not.toBe(a.etag);
        } finally {
          await c.off();
        }
        // zurückgesetzt: wieder derselbe Inhalt und dieselbe Version (nach einem Katalog-Lauf: eine finale
        // Antwort liegt unter der Vorab-Version im Cache, final → provisorisch gibt es nur im Test)
        await new Promise((r) => setTimeout(r, 300));
        const z = await g(c.u);
        expect(same(a.body, z.body), c.name).toBe(true);
        expect(z.etag, c.name).toBe(a.etag);
        await c.post?.();
      }
    } finally {
      await api2.close();
    }
  });

  it('Katalog: Neuzähl-Marke wird auch bei zwei parallelen Aktualisierungen verbraucht, Zählung stimmt', async () => {
    const sql = createPool(apiCfg());
    const cat = new Catalog(sql, {
      pollMs: 3_600_000,
      lockRetries: 3,
      maxSourceRows: 300_000,
      log: () => {},
    });
    const t = new Date(D0 + 10 * H + 10 * MIN);
    try {
      await cat.refresh();
      const before = cat.symbol('BTCUSDT')!.oi!.counts.get(DD)!.n;
      await admin`INSERT INTO oi_5m (sym_id, ts, oi, oi_val, src) VALUES (1, ${t}, 8000456, 1, 2)`;
      cat.markOiDirty('BTCUSDT', DD);
      // zweite Aktualisierung parallel (wie nach einem Zeitlimit der ersten)
      const run = () => (cat as unknown as { doRefresh(): Promise<void> }).doRefresh();
      await Promise.all([run(), run()]);
      expect(cat.symbol('BTCUSDT')!.oi!.counts.get(DD)!.n).toBe(before + 1);
      expect((cat as unknown as { oiDirty: Map<string, number> }).oiDirty.size).toBe(0);
    } finally {
      await admin`DELETE FROM oi_5m WHERE sym_id = 1 AND ts = ${t}`;
      await cat.stop();
      await sql.end();
    }
  });

  it('/symbols: liqZones und limits.liqzones', async () => {
    const j = (await get('/api/v1/symbols')).json() as {
      limits: Record<string, unknown>;
      symbols: { name: string; liqZones: unknown }[];
    };
    expect(j.limits.liqzones).toEqual({
      maxSpanDays: 31,
      blockDays: 7,
      gridTicks: 100,
      model: 'LZ1',
    });
    expect(j.symbols.find((s) => s.name === 'BTCUSDT')!.liqZones).toEqual({
      available: true,
      oiSince: D0 - DAY + 6 * H,
      gridUnits: 1000,
    });
    expect(j.symbols.find((s) => s.name === 'ETHUSDT')!.liqZones).toEqual({
      available: false,
      oiSince: null,
      gridUnits: 1000,
    });
  });
});
