// Leseprotokoll gegen eine echte Wegwerf-DB (npm run test:db:throwaway): Zeilen werden in getrennten Transaktionen
// festgeschrieben, eine REST-Probe und eine rückwirkende Lücke erst NACH späteren Zeilen; DbBookSource über
// PgBookTables liefert jede Zeile genau einmal (auch die späten), Lücken mit geändertem to_ts erneut; Nachholen in
// Stücken. Danach derselbe künstliche Tag über Detector = Nachrechnung.

import { getSymbol, parseConfig, unitString, type DbConfig } from '@orderflow/core';
import { connect, dropAndCreateDatabase, migrateUp, type Sql } from '@orderflow/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DbBookSource } from '../src/db-source.ts';
import { PgBookTables } from '../src/pg-tables.ts';
import { synth } from './synth.ts';

const base = parseConfig(process.env).db;
const cfg: DbConfig = { ...base, database: `${base.database}_test_refill_live` };
const BTC = getSymbol('BTCUSDT');
const D0 = Date.parse('2026-12-03T00:00:00Z');
const MIN = 60_000;

let admin: Sql;

beforeAll(async () => {
  await dropAndCreateDatabase(cfg);
  admin = connect(cfg);
  await migrateUp(admin);
  await admin`
    INSERT INTO symbol (sym_id, name, price_unit, price_decimals, tick_ref_units, qty_unit, qty_decimals, data_from)
    VALUES (${BTC.symId}, ${BTC.name}, ${unitString(BTC.priceDecimals)}::numeric, ${BTC.priceDecimals},
            ${BTC.tickRefUnits}, ${unitString(BTC.qtyDecimals)}::numeric, ${BTC.qtyDecimals}, '2025-01-01')`;
  await admin`INSERT INTO book_status (sym_id, synced) VALUES (${BTC.symId}, true)`;
}, 120_000);

afterAll(async () => {
  await admin?.end();
});

describe('PgBookTables + DbBookSource', () => {
  it('jede Zeile genau einmal, auch spät festgeschriebene REST-Probe und rückwirkende Lücke; Stücke', async () => {
    const s = synth({ seed: 41, from: D0 - 20 * MIN, to: D0 + 10 * MIN, restEveryMs: 120_000 });
    const x = s.x;
    const rests = x.snaps.filter((r) => r.kind === 'rest');
    const late = rests[rests.length - 2]!; // ≈ 3 min vor dem Ende: innerhalb der Rückschau des Lesens
    const commit = async (fn: (tx: Sql) => Promise<unknown>) => {
      await admin.begin(async (tx) => {
        await fn(tx as unknown as Sql);
        await tx`UPDATE book_status SET last_written = now(), updated_at = clock_timestamp() WHERE sym_id = ${BTC.symId}`;
      });
    };
    const putDiff = (tx: Sql, i: number) => {
      const df = x.diffs[i]!;
      return tx`INSERT INTO book_diff VALUES (${BTC.symId}, ${new Date(df.ts)}, ${df.uFirst}, ${df.uLast},
                 ${new Date(df.tLast)}, ${df.nMsg}, 1, ${x.block(df)})`;
    };
    const putSnap = (tx: Sql, sn: (typeof x.snaps)[number]) =>
      tx`INSERT INTO book_snap VALUES (${BTC.symId}, ${new Date(sn.ts)}, ${sn.u}, ${sn.kind}, 0, 1, 0, 1, 1, ${sn.data})`;
    const src = new DbBookSource(new PgBookTables(admin, BTC.symId), {
      maxDiffs: 4,
      recheckPolls: 1,
    });
    await src.open(D0 - 25 * MIN);
    const got = {
      diffs: new Set<string>(),
      snaps: new Set<string>(),
      gaps: [] as string[],
      dupD: 0,
      dupS: 0,
    };
    const drain = async () => {
      for (let k = 0; k < 50; k++) {
        const r = await src.poll();
        if (!r) {
          if (k > 2) return;
          continue;
        }
        for (const df of r.diffs) {
          const key = `${df.ts}|${df.uFirst}`;
          if (got.diffs.has(key)) got.dupD++;
          got.diffs.add(key);
        }
        for (const sn of r.snaps) {
          const key = `${sn.ts}|${sn.u}|${sn.kind}`;
          if (got.snaps.has(key)) got.dupS++;
          got.snaps.add(key);
        }
        for (const g of r.gaps) got.gaps.push(`${g.from}|${g.to}`);
      }
    };
    // Blöcke und Schnappschüsse in Schreibreihenfolge, je 10 Blöcke eine Transaktion; die späte REST-Probe fehlt
    const nonLate = x.snaps.filter((sn) => sn !== late);
    let si = 0;
    for (let i = 0; i < x.diffs.length; i += 10) {
      const upto = x.diffs[Math.min(x.diffs.length - 1, i + 9)]!.tLast;
      await commit(async (tx) => {
        for (let j = i; j < Math.min(x.diffs.length, i + 10); j++) await putDiff(tx, j);
        while (si < nonLate.length && nonLate[si]!.ts <= upto) await putSnap(tx, nonLate[si++]!);
      });
      await drain();
    }
    expect(got.snaps.has(`${late.ts}|${late.u}|rest`)).toBe(false);
    // späte Zeilen: REST-Probe (ts weit hinter dem Cursor), rückwirkende Lücke (offen, dann geschlossen)
    await commit(async (tx) => {
      await putSnap(tx, late);
      await tx`INSERT INTO book_gap VALUES (${BTC.symId}, 'diff', ${new Date(D0 - 3 * MIN)}, NULL, 'window_mismatch', NULL)`;
    });
    await drain();
    await commit(
      (tx) => tx`UPDATE book_gap SET to_ts = ${new Date(D0 - 2 * MIN)} WHERE sym_id = ${BTC.symId}`,
    );
    await drain();
    expect(got.dupD + got.dupS).toBe(0);
    expect(got.diffs.size).toBe(x.diffs.length);
    expect(got.snaps.size).toBe(x.snaps.length);
    expect(got.snaps.has(`${late.ts}|${late.u}|rest`)).toBe(true);
    expect(got.gaps).toEqual([`${D0 - 3 * MIN}|null`, `${D0 - 3 * MIN}|${D0 - 2 * MIN}`]);
    expect(src.reads.limitHits).toBeGreaterThan(0);

    // sparsam (Nachreview N1): `data` nur für ungesehene Zeilen, Schlüssel und Inhalt wie bei einer vollen Lesung
    const t = new PgBookTables(admin, BTC.symId);
    const q = {
      diffFrom: D0 - 25 * MIN,
      diffLimit: Infinity,
      snapFrom: D0 - 25 * MIN,
      gapFrom: -Infinity,
    };
    const full = await t.read(q);
    expect(full.diffs.length).toBe(x.diffs.length);
    const none = await t.read({ ...q, seenDiff: () => true, seenSnap: () => true });
    expect(none.diffs.length + none.snaps.length).toBe(0);
    expect(none.gaps.length).toBe(full.gaps.length);
    const half = await t.read({
      ...q,
      seenDiff: (_ts, u) => u % 2 === 0,
      seenSnap: (_ts, _u, kind) => kind !== 'rest',
    });
    expect(half.diffs).toEqual(full.diffs.filter((d) => d.uFirst % 2 !== 0));
    expect(half.snaps).toEqual(full.snaps.filter((sn) => sn.kind === 'rest'));
    expect(half.snaps.length).toBeGreaterThan(0);
  }, 120_000);
});
