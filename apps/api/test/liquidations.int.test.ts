// Integrationstests von GET /api/v1/liquidations gegen "<OF_DB_NAME>_test_api_liq" (eigene Testdatenbank,
// Rolle als Spiegel von of_api), mit synthetischen liq_event-Zeilen (teils im Columnstore). Beweist:
//  - of_api genügt (liq_event, book_status, book_gap lesen; Chunk-Sperren);
//  - Seitenbedeutung: liq_event.side 1 (BUY) → pos 2 = Short liquidiert, 2 (SELL) → pos 1 = Long;
//  - Einzelereignisse = alle ≥ Schwelle (Notional = avg_px · gefüllt), Bar-Summen über ALLE;
//  - Abdeckung: not_recorded vor recording_since, gap (geschlossen/offen), pending ab jetzt;
//  - final/ETag/304/Cache-Control; nicht finaler laufender Bereich;
//  - Grenzen: Bars, Tage, Ausdünnung je (Bar, Position) auf die k größten, 422 bei zu vielen Zeilen;
//  - /symbols: Abschnitt liquidations, limits.liquidations; ohne Live-Verteiler kein `live`.
import { decodeLiq, parseConfig, type DbConfig, type DecodedLiq } from '@orderflow/core';
import { connect, dropAndCreateDatabase, migrateUp, type Sql } from '@orderflow/db';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseApiConfig, type ApiConfig } from '../src/config.ts';
import { startApi, type RunningApi } from '../src/main.ts';
import { LIQ_MAX_ROWS, LIQ_MAX_SOURCE_ROWS } from '../src/routes/liquidations.ts';
import { mirrorApiRole } from './api-role.ts';

const base = parseConfig(process.env).db;
const testDb = `${base.database}_test_api_liq`;
const adminCfg: DbConfig = { ...base, database: testDb };
const TEST_ROLE = 'of_api_test_liq';
const apiPassword = randomBytes(18).toString('hex');

const H = 3_600_000;
const DAY = 86_400_000;
// alter Bereich (final): Tag 20 700 (2026-09-04); laufender Bereich: jetzt
const D0 = 20_700 * DAY;
const NOW = Date.now();
const HNOW = NOW - (NOW % H);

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
    decode: (): DecodedLiq => decodeLiq(buf),
  };
}

const url = (from: number, to: number, min?: number, tf = '1h', sym = 'BTCUSDT') =>
  `/api/v1/liquidations?sym=${sym}&tf=${tf}&from=${from}&to=${to}${min === undefined ? '' : `&min=${min}`}`;

interface Ev {
  t: number;
  side: 1 | 2;
  px: number;
  qty: number;
  filled: number;
  ap: string;
}

// BTC: price_unit 0,1 (1 Nachkommastelle), qty_unit 0,001
const EVENTS: Ev[] = [
  { t: D0 + 10_000, side: 2, px: 900_000, qty: 500, filled: 500, ap: '90000.25' }, // Long, 45 000,125 USDT
  { t: D0 + 20_000, side: 1, px: 901_000, qty: 10, filled: 10, ap: '90100' }, // Short, 901 USDT
  { t: D0 + H + 5, side: 1, px: 905_000, qty: 2000, filled: 1000, ap: '90500.5' }, // Short, 90 500,5 (teilgefüllt)
  { t: D0 + 3 * H, side: 2, px: 899_000, qty: 3, filled: 3, ap: '89900' }, // Long, 269,7 — in der Lücke
  { t: D0 + 5 * H + 1, side: 2, px: 898_000, qty: 100, filled: 100, ap: '89800' }, // Long, 8 980
];

async function insertEvents(evs: Ev[], symId = 1): Promise<void> {
  for (const e of evs)
    await admin`INSERT INTO liq_event (sym_id, ts, side, px, qty, filled, avg_px, last_q, status, otype, tif, event_ts)
                VALUES (${symId}, ${new Date(e.t)}, ${e.side}, ${e.px}, ${e.qty}, ${e.filled}, ${e.ap}::numeric,
                        ${e.filled}, 'FILLED', 'LIMIT', 'IOC', ${new Date(e.t + 2)})`;
}

beforeAll(async () => {
  await dropAndCreateDatabase(adminCfg);
  admin = connect(adminCfg);
  await migrateUp(admin);
  await mirrorApiRole(admin, TEST_ROLE, apiPassword);
  await admin`INSERT INTO symbol (sym_id, name, price_unit, price_decimals, tick_ref_units, qty_unit,
                                  qty_decimals, data_from)
              VALUES (1, 'BTCUSDT', 0.1, 1, 1, 0.001, 3, '2026-01-01'),
                     (2, 'ETHUSDT', 0.01, 2, 1, 0.001, 3, '2026-01-01'),
                     (3, 'SOLUSDT', 0.01, 2, 1, 0.01, 2, '2026-01-01'),
                     (4, 'BNBUSDT', 0.01, 2, 1, 0.01, 2, '2026-01-01')`;
  // BNB: Book-Recorder schreibt verspätet – Wasserstand (0019) 125 s hinter jetzt, eine Liquidation
  // danach (60 s alt) ist schon in der DB sichtbar, gilt aber noch nicht als festgeschrieben
  await admin`INSERT INTO book_status (sym_id, recording_since, last_written, liq_written, synced)
              VALUES (4, ${new Date(HNOW - 6 * H)}, ${new Date(NOW)}, ${new Date(NOW - 125_000)}, true)`;
  // BTC: Aufzeichnung ab D0, geschlossene Lücke 2–4 h, offene Lücke ab HNOW − 2 h … (jetzt)
  await admin`INSERT INTO book_status (sym_id, recording_since, last_written, synced)
              VALUES (1, ${new Date(D0)}, ${new Date(NOW)}, true),
                     (2, ${new Date(HNOW - 6 * H)}, ${new Date(NOW)}, true)`;
  await admin`INSERT INTO book_gap (sym_id, stream, from_ts, to_ts, reason)
              VALUES (1, 'liq', ${new Date(D0 + 2 * H)}, ${new Date(D0 + 4 * H)}, 'ws_down'),
                     (1, 'liq', ${new Date(HNOW - 2 * H)}, NULL, 'stop'),
                     (1, 'book', ${new Date(D0 + H)}, ${new Date(D0 + 2 * H)}, 'gap')`;
  await insertEvents(EVENTS);
  // Ausdünnung: 30 000 Ereignisse in Bar D0 + 6 h (> LIQ_MAX_ROWS), Notional steigend
  await admin.unsafe(
    `INSERT INTO liq_event (sym_id, ts, side, px, qty, filled, avg_px, last_q, status, otype, tif, event_ts)
     SELECT 1, $1::timestamptz + g * interval '1 millisecond', 1 + g % 2, 900000, 1000 + g, 1000 + g,
            90000, 0, 'FILLED', 'LIMIT', 'IOC', $1::timestamptz
       FROM generate_series(0, 29999) g`,
    [new Date(D0 + 6 * H).toISOString()],
  );
  // Columnstore für den alten Chunk (wie nach 4 Tagen im Betrieb)
  const chunks = await admin<{ c: string; e: Date }[]>`
    SELECT format('%I.%I', chunk_schema, chunk_name) AS c, range_end AS e FROM timescaledb_information.chunks
     WHERE hypertable_name = 'liq_event'`;
  for (const { c, e } of chunks)
    if (e.getTime() < NOW - 5 * DAY)
      await admin.unsafe(`CALL convert_to_columnstore('${c}'::regclass)`);
  // ETH (laufend): ein Ereignis vor einer Stunde
  await insertEvents(
    [{ t: HNOW - H + 1000, side: 1, px: 300_000, qty: 1000, filled: 1000, ap: '3000' }],
    2,
  );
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

describe('GET /api/v1/liquidations', () => {
  it('Ereignisse ≥ Schwelle, Seitenbedeutung, Notional', async () => {
    const r = await get(url(D0, D0 + 6 * H, 500));
    expect(r.res.status).toBe(200);
    const d = r.decode();
    expect(d.header.pos).toEqual({ '1': 'long', '2': 'short' });
    // 901 USDT ≥ 500 ja, 269,7 nein; 8 980 ja
    expect([...d.events.ts]).toEqual([D0 + 10_000, D0 + 20_000, D0 + H + 5, D0 + 5 * H + 1]);
    expect([...d.events.pos]).toEqual([1, 2, 2, 1]); // SELL → Long, BUY → Short
    expect(d.events.notional[0]).toBeCloseTo(45_000.125, 6);
    expect(d.events.notional[2]).toBeCloseTo(90_500.5, 6); // gefüllte Menge, nicht Ordermenge
    expect(d.events.qty[2]).toBe(2000);
    expect(d.events.filled[2]).toBe(1000);
    expect(d.events.avgPx[0]).toBe(90000.25);
    expect(d.meta.total).toBe(4);
    expect(d.meta.k).toBeNull();
  });

  it('Bar-Summen über alle Ereignisse (unabhängig von der Schwelle)', async () => {
    const d = (await get(url(D0, D0 + 6 * H, 100_000))).decode();
    expect(d.events.ts.length).toBe(0);
    expect([...d.bars.bar]).toEqual([
      D0 / 1000,
      (D0 + H) / 1000,
      (D0 + 3 * H) / 1000,
      (D0 + 5 * H) / 1000,
    ]);
    expect(d.bars.longN[0]).toBeCloseTo(45_000.125, 6);
    expect(d.bars.shortN[0]).toBeCloseTo(901, 6);
    expect([...d.bars.longC]).toEqual([1, 0, 1, 1]);
    expect([...d.bars.shortC]).toEqual([1, 1, 0, 0]);
    expect([...d.bars.maxPos]).toEqual([1, 2, 1, 1]);
  });

  it('Abdeckung: not_recorded, gap, ok; final und 304', async () => {
    const r = await get(url(D0 - 2 * H, D0 + 6 * H));
    const d = r.decode();
    expect(d.meta.coverage).toEqual([
      { from: D0 - 2 * H, to: D0, status: 'none', reason: 'not_recorded' },
      { from: D0, to: D0 + 2 * H, status: 'ok', reason: null },
      { from: D0 + 2 * H, to: D0 + 4 * H, status: 'none', reason: 'gap' },
      { from: D0 + 4 * H, to: D0 + 6 * H, status: 'ok', reason: null },
    ]);
    expect(d.meta.recordingSince).toBe(D0);
    // ändert sich nicht mehr: final auch mit not_recorded und geschlossener Lücke (Wasserstand weit dahinter)
    expect(d.meta.final).toBe(true);
    expect(r.res.headers.get('cache-control')).toBe('public, max-age=604800');
    const f = await get(url(D0, D0 + 2 * H));
    expect(f.decode().meta.final).toBe(true);
    expect(f.res.headers.get('cache-control')).toBe('public, max-age=604800');
    const etag = f.res.headers.get('etag')!;
    const again = await get(url(D0, D0 + 2 * H), { headers: { 'if-none-match': etag } });
    expect(again.res.status).toBe(304);
  });

  it('laufender Bereich: offene Lücke bis jetzt, danach pending, nicht final, no-cache', async () => {
    const r = await get(url(HNOW - 3 * H, HNOW + 2 * H));
    const d = r.decode();
    const reasons = d.meta.coverage.map((c) => c.reason);
    // offene Lücke (Stopp) hat Vorrang vor pending: bis zum Ende als Lücke sichtbar
    expect(reasons).toEqual([null, 'gap']);
    expect(d.meta.coverage[1]!.to).toBe(HNOW + 2 * H);
    expect(d.meta.coverage[1]!.from).toBe(HNOW - 2 * H);
    expect(d.meta.final).toBe(false);
    expect(r.res.headers.get('cache-control')).toBe('no-cache');
  });

  it('verspäteter Commit: Rand bleibt am Wasserstand, die neuere Liquidation kommt nicht aus der DB', async () => {
    const t = NOW - 60_000;
    await insertEvents([{ t, side: 2, px: 60_000, qty: 100, filled: 100, ap: '600' }], 4);
    const d = (await get(url(HNOW - 2 * H, HNOW + H, undefined, '1h', 'BNBUSDT'))).decode();
    const wm = NOW - 125_000;
    const edge = wm - (wm % 10_000);
    const pend = d.meta.coverage.find((c) => c.reason === 'pending')!;
    expect(pend.from).toBe(edge);
    expect(t).toBeGreaterThan(edge);
    // nicht in der Antwort (der Browser nimmt sie live ab dem Rand), und nicht doppelt
    expect([...d.events.ts]).not.toContain(t);
    expect(d.bars.bar.length).toBe(0);
    expect(d.meta.final).toBe(false);
  });

  it('ETH: Aufzeichnung seit 6 h, Ereignis der letzten Stunde (Short)', async () => {
    const d = (await get(url(HNOW - 2 * H, HNOW + H, undefined, '1h', 'ETHUSDT'))).decode();
    expect([...d.events.pos]).toEqual([2]);
    expect(d.events.notional[0]).toBe(3000);
    expect(d.meta.coverage[0]!.status).toBe('ok');
  });

  it('Symbol ohne Book-Recorder: alles not_recorded/pending, keine Zeilen', async () => {
    const d = (await get(url(D0, D0 + H, undefined, '1h', 'SOLUSDT'))).decode();
    expect(d.meta.recordingSince).toBeNull();
    expect(d.meta.coverage).toEqual([
      { from: D0, to: D0 + H, status: 'none', reason: 'not_recorded' },
    ]);
  });

  it('Ausdünnung je (Bar, Position) auf die k größten', async () => {
    const d = (await get(url(D0 + 6 * H, D0 + 7 * H, 0))).decode();
    expect(d.meta.total).toBe(30_000);
    expect(d.events.ts.length).toBe(LIQ_MAX_ROWS);
    expect(d.meta.k).toBe(LIQ_MAX_ROWS / 2);
    // die größten: g = 10 000 … 29 999 (Menge 1000 + g)
    let minQ = Infinity;
    for (const q of d.events.filled) minQ = Math.min(minQ, q);
    expect(minQ).toBe(1000 + 10_000);
    // Summen dennoch über alle
    expect(d.bars.longC[0]! + d.bars.shortC[0]!).toBe(30_000);
  });

  it('Grenzen: Parameter, Bars, Tage, Ausrichtung', async () => {
    expect((await get(url(D0, D0 + 6 * H) + '&x=1')).res.status).toBe(400);
    expect((await get(url(D0 + 1, D0 + H))).res.status).toBe(400);
    expect((await get(url(D0, D0 + 5001 * 60_000, undefined, '1m'))).res.status).toBe(400);
    expect((await get(url(D0, D0 + 401 * DAY, undefined, '1d'))).res.status).toBe(400);
    expect((await get(url(D0, D0 + H, undefined, '1h', 'XXXUSDT'))).res.status).toBe(404);
  });

  it('/symbols: Abschnitt liquidations und limits.liquidations (kein live ohne Verteiler)', async () => {
    const b = (await get('/api/v1/symbols')).json();
    const syms = b.symbols as { name: string; liquidations: unknown }[];
    expect(syms.find((x) => x.name === 'BTCUSDT')!.liquidations).toEqual({
      available: true,
      recordingSince: D0,
    });
    expect(syms.find((x) => x.name === 'SOLUSDT')!.liquidations).toEqual({
      available: false,
      recordingSince: null,
    });
    expect((b.limits as Record<string, unknown>).liquidations).toMatchObject({
      maxRows: LIQ_MAX_ROWS,
      maxSourceRows: LIQ_MAX_SOURCE_ROWS,
    });
    expect(b.live).toBeUndefined();
  });

  it('422 bei zu vielen gelesenen Zeilen, mit suggestTo', async () => {
    // ETH, Tag D0 + 10: LIQ_MAX_SOURCE_ROWS + 1 Ereignisse über 10 h verteilt
    const n = LIQ_MAX_SOURCE_ROWS + 1;
    await admin.unsafe(
      `INSERT INTO liq_event (sym_id, ts, side, px, qty, filled, avg_px, last_q, status, otype, tif, event_ts)
       SELECT 2, $1::timestamptz + (g * 36) * interval '1 millisecond', 1, 300000, 1, 1, 3000, 0, 'FILLED',
              'LIMIT', 'IOC', $1::timestamptz
         FROM generate_series(0, ${n - 1}) g`,
      [new Date(D0 + 10 * DAY).toISOString()],
    );
    const r = await get(url(D0 + 10 * DAY, D0 + 11 * DAY, 1_000_000, '1h', 'ETHUSDT'));
    expect(r.res.status).toBe(422);
    const j = r.json();
    expect(j.reason).toBe('source_rows_exceeded');
    expect(j.suggestTo).toBe(D0 + 10 * DAY + 10 * H);
    const ok = await get(url(D0 + 10 * DAY, j.suggestTo as number, 1_000_000, '1h', 'ETHUSDT'));
    expect(ok.res.status).toBe(200);
  }, 120_000);
});
