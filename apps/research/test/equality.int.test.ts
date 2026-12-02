// Gleichheit Forschungsbasis ↔ DB, Weg --db (LAB-2a) auf einer eigenen Test-DB: readDbDays liest fp_1d_b100 und
// bar_1d je Tag (nur lesend) und compareDay findet Gleichheit bzw. die abweichende Zeile.
import { getSymbol, parseConfig, unitString, type DbConfig } from '@orderflow/core';
import { connect, dropAndCreateDatabase, migrateUp, type Sql } from '@orderflow/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ResearchDay } from '../src/day.ts';
import { compareDay, dbKey, readDbDays } from '../src/equality.ts';

const base = parseConfig(process.env).db;
const cfg: DbConfig = { ...base, database: `${base.database}_test_equality` };
const BTC = getSymbol('BTCUSDT');
let sql: Sql;

function rd(): ResearchDay {
  const n = (xs: (number | null)[]) => [...xs, ...new Array(1440 - xs.length).fill(null)];
  return {
    symbol: 'BTCUSDT',
    day: '2026-06-10',
    units: { priceDecimals: 2, qtyDecimals: 3, tickRefUnits: 10, vpRowPx: 1000 },
    vp: { px: [100_000, 101_000], buy: [5, 20], sell: [1, 10] },
    agg: {
      o: n([100_500]),
      h: n([101_500]),
      l: n([100_100]),
      c: n([101_000]),
      buy: n([25]),
      sell: n([11]),
      dFromHigh: n([]),
      dFromLow: n([]),
    },
  } as unknown as ResearchDay;
}

beforeAll(async () => {
  await dropAndCreateDatabase(cfg);
  sql = connect(cfg);
  await migrateUp(sql);
  await sql`
    INSERT INTO symbol (sym_id, name, price_unit, price_decimals, tick_ref_units, qty_unit, qty_decimals, data_from)
    VALUES (${BTC.symId}, ${BTC.name}, ${unitString(BTC.priceDecimals)}::numeric, ${BTC.priceDecimals}, ${BTC.tickRefUnits},
            ${unitString(BTC.qtyDecimals)}::numeric, ${BTC.qtyDecimals}, '2025-01-01')`;
  const ts = new Date('2026-06-10T00:00:00Z');
  await sql`INSERT INTO fp_1d_b100 (sym_id, ts, px, buy_q, sell_q, buy_a, sell_a)
            VALUES (1, ${ts}, 100000, 5, 1, 1, 1), (1, ${ts}, 101000, 20, 10, 2, 2)`;
  await sql`INSERT INTO bar_1d (sym_id, ts, open_px, high_px, low_px, close_px, buy_q, sell_q, buy_a, sell_a,
              notional, first_agg_id, last_agg_id, first_trade_ms, last_trade_ms, run_max, run_min, d_from_low, d_from_high)
            VALUES (1, ${ts}, 100500, 101500, 100100, 101000, 25, 11, 1, 1, 0, 1, 2, 0, 0, 0, 0, 0, 0)`;
});
afterAll(async () => {
  await sql?.end();
  const admin = connect(base);
  await admin.unsafe(`DROP DATABASE IF EXISTS ${cfg.database} WITH (FORCE)`).catch(() => {});
  await admin.end();
});

describe('research equality --db', () => {
  it('liest je Tag fp_1d_b100 und bar_1d; gleich bzw. abweichend', async () => {
    const m = await readDbDays(sql, 'BTCUSDT', ['2026-06-10', '2026-06-11']);
    expect([...m.keys()]).toEqual([dbKey('BTCUSDT', '2026-06-10')]);
    expect(compareDay(rd(), m.get(dbKey('BTCUSDT', '2026-06-10'))).equal).toBe(true);
    const other = rd();
    other.vp.sell[1] = 11;
    const c = compareDay(other, m.get(dbKey('BTCUSDT', '2026-06-10')));
    expect(c.equal).toBe(false);
    expect(c.rows.differing).toBe(1);
  });
});
