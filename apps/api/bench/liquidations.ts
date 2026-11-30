// Laufzeit und Größe von GET /api/v1/liquidations auf SYNTHETISCHEN liq_event-Zeilen im Columnstore –
// nie auf der Entwicklungsdatenbank: legt "<OF_DB_NAME>_test_bench_liq" an (Admin-Rolle aus OF_DB_*)
// und löscht sie am Ende. Gedacht für einen Wegwerf-Container:
//   scripts/test-db-throwaway.sh node apps/api/bench/liquidations.ts
// Daten: BENCH_DAYS Tage (Standard 90) × BENCH_PER_HOUR Liquidationen je Stunde (Standard 1 500; gemessen
// im ruhigen Markt ≈ 90–120/h, in lebhaften Phasen deutlich mehr – Obergrenze, nicht Mittel), Notional
// log-normal um ≈ 2 000 USDT, alle Chunks komprimiert. Misst je Anfrage Zeit (warm, Median von 3,
// ohne Server-Cache) und Bytes (roh, gzip).
import { randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { decodeLiq, parseConfig } from '@orderflow/core';
import { connect, dropAndCreateDatabase, migrateUp } from '@orderflow/db';
import { assertTestDatabase } from '../../importer/src/maintenance.ts';
import { parseApiConfig } from '../src/config.ts';
import { startApi } from '../src/main.ts';
import { mirrorApiRole } from '../test/api-role.ts';

const DAY = 86_400_000;
const H = 3_600_000;
const DAYS = Number(process.env.BENCH_DAYS ?? 90);
const PER_HOUR = Number(process.env.BENCH_PER_HOUR ?? 1_500);
const FIRST = 20_400; // 2025-11-08

const base = parseConfig(process.env).db;
const cfg = { ...base, database: `${base.database}_test_bench_liq` };
if (cfg.port === 54320 || !process.env.OF_DB_PORT)
  throw new Error('nur im Wegwerf-Container laufen lassen (scripts/test-db-throwaway.sh)');
await dropAndCreateDatabase(cfg);
const sql = connect(cfg);
const role = 'of_api_bench_liq';
const pw = randomBytes(12).toString('hex');
try {
  await assertTestDatabase(sql);
  await migrateUp(sql);
  await mirrorApiRole(sql, role, pw);
  await sql`INSERT INTO symbol (sym_id, name, price_unit, price_decimals, tick_ref_units, qty_unit,
                               qty_decimals, data_from)
            VALUES (1, 'BTCUSDT', 0.1, 1, 1, 0.001, 3, '2025-01-01')`;
  const from = FIRST * DAY;
  const to = from + DAYS * DAY;
  await sql`INSERT INTO book_status (sym_id, recording_since, last_written, synced)
            VALUES (1, ${new Date(from)}, ${new Date(to + DAY)}, true)`;
  const n = Math.round((DAYS * 24 * PER_HOUR) / 1);
  const t0 = performance.now();
  await sql.unsafe(`SELECT setseed(0.42)`);
  await sql.unsafe(
    `INSERT INTO liq_event (sym_id, ts, side, px, qty, filled, avg_px, last_q, status, otype, tif, event_ts)
     SELECT 1, $1::timestamptz + (g::float8 * ${(DAYS * DAY) / n}) * interval '1 millisecond', 1 + (g % 2),
            900000 + (g % 5000), q, q, 90000 + (g % 5000) / 10.0, q, 'FILLED', 'LIMIT', 'IOC', $1::timestamptz
       FROM (SELECT g, greatest(1, (exp(ln(22) + 1.5 * sqrt(-2 * ln(random())) * cos(2 * pi() * random())))::int8) AS q
               FROM generate_series(0, ${n - 1}) g) x`,
    [new Date(from).toISOString()],
  );
  const ins = performance.now() - t0;
  const chunks = await sql<{ c: string }[]>`
    SELECT format('%I.%I', chunk_schema, chunk_name) AS c FROM timescaledb_information.chunks
     WHERE hypertable_name = 'liq_event'`;
  for (const { c } of chunks) await sql.unsafe(`CALL convert_to_columnstore('${c}'::regclass)`);
  await sql.unsafe('VACUUM ANALYZE liq_event');
  const [{ sz }] = await sql<{ sz: string }[]>`
    SELECT pg_size_pretty(hypertable_size('liq_event')) AS sz`;
  console.log(`Daten: ${n} Ereignisse, ${DAYS} Tage, Einfügen ${(ins / 1000).toFixed(1)} s, ${sz}`);
  const api = await startApi(
    {
      ...parseApiConfig({
        ...process.env,
        OF_DB_NAME: cfg.database,
        OF_API_DB_USER: role,
        OF_API_DB_PASSWORD: pw,
      }),
      port: 0,
      adminPort: 0,
      nonFinalTtlMs: 0,
      cacheBytes: 0,
    },
    { logger: false },
  );
  try {
    const cases: [string, number, number, number][] = [
      ['1m', 1000, 0, 10_000],
      ['5m', 1000, 0, 10_000],
      ['15m', 1000, 0, 10_000],
      ['1h', 1000, 0, 10_000],
      ['1h', 1000, 0, 0],
      ['4h', 300, 0, 10_000],
      ['1d', 60, 0, 10_000],
    ];
    for (const [tf, bars, off, min] of cases) {
      const tfMs = { '1m': 60e3, '5m': 300e3, '15m': 900e3, '1h': H, '4h': 4 * H, '1d': DAY }[tf]!;
      const a = from + off;
      const b = Math.min(to, a + bars * tfMs);
      const u = `${api.url}/api/v1/liquidations?sym=BTCUSDT&tf=${tf}&from=${a}&to=${b}&min=${min}`;
      const times: number[] = [];
      let body = new Uint8Array();
      let status = 0;
      for (let i = 0; i < 4; i++) {
        const t = performance.now();
        // eigener Schlüssel je Durchgang über eine Kopfzeile ist nicht möglich: Cache ist 0 Bytes groß
        const r = await fetch(u, { headers: { 'accept-encoding': 'identity' } });
        status = r.status;
        body = new Uint8Array(await r.arrayBuffer());
        if (i > 0) times.push(performance.now() - t);
      }
      times.sort((x, y) => x - y);
      if (status !== 200) {
        console.log(`${tf} × ${bars} min=${min}: HTTP ${status} ${new TextDecoder().decode(body)}`);
        continue;
      }
      const d = decodeLiq(body);
      const src =
        d.bars.longC.reduce((x, c) => x + c, 0) + d.bars.shortC.reduce((x, c) => x + c, 0);
      console.log(
        `${tf} × ${bars} min=${min}: ${times[1]!.toFixed(0)} ms, gelesen ${src}, Ereignisse ${d.events.ts.length}` +
          ` (total ${d.meta.total}, k ${d.meta.k}), Bars ${d.bars.bar.length},` +
          ` ${(body.length / 1024).toFixed(0)} kB roh / ${(gzipSync(body).length / 1024).toFixed(0)} kB gzip`,
      );
    }
  } finally {
    await api.close();
  }
} finally {
  await sql.unsafe(`DROP OWNED BY ${role}`).catch(() => {});
  await sql.end();
}
