// Orderbuch ↔ Datenbank (Migration 0018) auf einer eigenen Test-DB: Rollenrechte (of_book nichts an
// Trade-Tabellen, of_api nur lesend), Schreiben/Lesen idempotent, Lücken, Aufbewahrung,
// Columnstore, Ende-zu-Ende: synthetischer Markt → BookWriter → DB → Nachrechnen und Rekonstruktion.
import { getSymbol, parseConfig, unitString, type DbConfig } from '@orderflow/core';
import { connect, dropAndCreateDatabase, migrateUp, type Sql } from '@orderflow/db';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { reconstructAt } from '../src/replay.ts';
import { loadBlocks, snapBefore, verifyRange } from '../src/store.ts';
import { SymbolBook } from '../src/symbolbook.ts';
import { BookWriter } from '../src/writer.ts';
import { Market } from './sim.ts';

const base = parseConfig(process.env).db;
const cfg: DbConfig = { ...base, database: `${base.database}_test_book` };
const BTC = getSymbol('BTCUSDT');
const ROLE = `of_book_t_${randomBytes(4).toString('hex')}`;
const APIR = `of_api_t_${randomBytes(4).toString('hex')}`;
const PW = randomBytes(18).toString('hex');
let sql: Sql;
let bookCfg: DbConfig;

/**
 * Test-Race „tuple concurrently updated" (Review guards): GRANT/REVOKE schreiben die Katalogzeile der Tabelle
 * (pg_class.relacl, bei Hypertables auch der Chunks); trifft das auf ein gleichzeitiges Autovacuum/Autoanalyze oder
 * einen Timescale-Hintergrundjob derselben Test-DB, bricht PostgreSQL ≤ 17 mit diesem Fehler ab. Abhilfe nur im
 * Test: Hintergrundjobs der Test-DB pausieren, Autovacuum für die betroffenen Tabellen aus, und GRANT/REVOKE bei
 * genau diesem Fehler wiederholen.
 */
async function quietCatalog(): Promise<void> {
  await sql`SELECT alter_job(job_id, scheduled => false) FROM timescaledb_information.jobs WHERE job_id >= 1000`;
  for (const t of ['book_gap', 'book_status', 'liq_event'])
    await sql.unsafe(
      `ALTER TABLE ${t} SET (autovacuum_enabled = false, toast.autovacuum_enabled = false)`,
    );
}

/** GRANT/REVOKE mit Wiederholung bei „tuple concurrently updated" (höchstens 5 Versuche). */
async function acl(q: () => Promise<unknown>): Promise<void> {
  for (let i = 1; ; i++) {
    try {
      await q();
      return;
    } catch (e) {
      if (i >= 5 || !/tuple concurrently updated/.test((e as Error).message)) throw e;
      await new Promise((r) => setTimeout(r, 50 * i));
    }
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
  // Test-Login-Rollen als Mitglieder (gleiche Rechte, kein Eigentum)
  await sql.unsafe(`CREATE ROLE ${ROLE} LOGIN PASSWORD '${PW}' IN ROLE of_book`);
  await sql.unsafe(`CREATE ROLE ${APIR} LOGIN PASSWORD '${PW}' IN ROLE of_api`);
  await sql.unsafe(`ALTER ROLE ${APIR} SET default_transaction_read_only = on`);
  bookCfg = { ...cfg, user: ROLE, password: PW };
  await quietCatalog();
});
afterAll(async () => {
  await sql?.end();
  const admin = connect(base);
  await admin.unsafe(`DROP DATABASE IF EXISTS ${cfg.database} WITH (FORCE)`).catch(() => {});
  await admin.unsafe(`DROP ROLE IF EXISTS ${ROLE}`).catch(() => {});
  await admin.unsafe(`DROP ROLE IF EXISTS ${APIR}`).catch(() => {});
  await admin.end();
});

const writer = (o: Partial<ConstructorParameters<typeof BookWriter>[1]> = {}) =>
  // Testdaten liegen in der Vergangenheit: Altersgrenze aus (eigener Test unten)
  new BookWriter(bookCfg, {
    maxQueueBytes: 32 * 1024 ** 2,
    rowPx: () => 100,
    maxRowAgeMs: Number.MAX_SAFE_INTEGER,
    ...o,
  });

describe('Rollen und Rechte (0018)', () => {
  it('of_book: nur die eigenen Tabellen, nichts an Trade-/Footprint-/Recorder-Tabellen, kein DDL', async () => {
    const b = connect(bookCfg);
    try {
      for (const t of [
        'fp_1m',
        'bar_1m',
        'data_day',
        'ingest_status',
        'big_order',
        'kline_1m',
        'raw_file',
      ]) {
        await expect(b.unsafe(`SELECT 1 FROM ${t} LIMIT 1`), `${t} lesen`).rejects.toMatchObject({
          code: '42501',
        });
        await expect(b.unsafe(`DELETE FROM ${t}`), `${t} löschen`).rejects.toMatchObject({
          code: '42501',
        });
      }
      await expect(
        b`INSERT INTO symbol (sym_id, name, price_unit, price_decimals, tick_ref_units, qty_unit, qty_decimals, data_from) VALUES (9, 'X', 1, 0, 1, 1, 0, '2025-01-01')`,
      ).rejects.toMatchObject({ code: '42501' });
      await expect(b`CREATE TABLE of_book_probe (x int)`).rejects.toMatchObject({ code: '42501' });
      await expect(b`UPDATE book_diff SET n_lev = 0`).rejects.toMatchObject({ code: '42501' });
      await expect(b`DELETE FROM book_1m`).rejects.toMatchObject({ code: '42501' });
      await expect(b`TRUNCATE liq_event`).rejects.toMatchObject({ code: '42501' });
      expect((await b`SELECT count(*)::int AS n FROM symbol`)[0]!.n).toBe(1);
      await b`INSERT INTO book_status (sym_id) VALUES (1) ON CONFLICT DO NOTHING`;
      const [p] = await sql`
        SELECT has_table_privilege('of_book', 'fp_1m', 'SELECT') AS fp, has_table_privilege('of_book', 'book_gap', 'UPDATE') AS gap,
               has_table_privilege('of_book', 'book_1m', 'UPDATE') AS m_upd, has_schema_privilege('of_book', 'public', 'CREATE') AS ddl,
               pg_has_role('of_book', 'of_recorder', 'MEMBER') AS rec`;
      expect(p).toEqual({ fp: false, gap: true, m_upd: false, ddl: false, rec: false });
    } finally {
      await b.end();
    }
  });

  it('of_api: liest die neuen Tabellen, schreibt nichts, darf die Aufbewahrung nicht ändern', async () => {
    const a = connect({ ...cfg, user: APIR, password: PW });
    try {
      for (const t of ['book_diff', 'book_snap', 'book_1m', 'liq_event', 'book_gap', 'book_status'])
        await a.unsafe(`SELECT count(*) FROM ${t}`);
      await expect(
        a`INSERT INTO book_gap (sym_id, stream, from_ts, reason) VALUES (1, 'liq', now(), 'x')`,
      ).rejects.toThrow(/read-only|permission/);
      await expect(a`SELECT of_book_set_retention(3)`).rejects.toThrow();
    } finally {
      await a.end();
    }
  });

  it('Aufbewahrung der Rohdaten über of_book_set_retention (nur 1…365, nur book_diff/book_snap)', async () => {
    const w = writer();
    await w.open();
    try {
      expect(await w.applyRetention(7)).toEqual({ before: 14, after: 7 });
      const jobs = await sql`
        SELECT hypertable_name AS t, config->>'drop_after' AS d FROM timescaledb_information.jobs
         WHERE proc_name = 'policy_retention' ORDER BY 1`;
      expect(jobs.map((j) => [j.t, j.d])).toEqual([
        ['book_diff', '7 days'],
        ['book_snap', '7 days'],
      ]);
      await expect(w.db`SELECT of_book_set_retention(0)`).rejects.toThrow(/außerhalb/);
      expect(await w.applyRetention(14)).toEqual({ before: 7, after: 14 });
      expect(await w.elevatedRole()).toBeNull();
      await w.checkSymbol(BTC);
      await expect(w.checkSymbol(getSymbol('ETHUSDT'))).rejects.toThrow(/fehlt oder passt nicht/);
    } finally {
      await w.close();
    }
    // ein zweiter Book-Recorder bekommt den Lock nicht
    const a = writer();
    const b = writer();
    await a.open();
    await expect(b.open()).rejects.toThrow(/Book-Lock/);
    await a.close();
  });
});

describe('Schreiben, Idempotenz, Kompression', () => {
  it('Liquidationen und Lücken: Wiederholung schreibt nichts doppelt; Minutenwerte im Columnstore unverändert lesbar', async () => {
    const w = writer();
    await w.open();
    try {
      await w.writeStatus({
        symId: 1,
        recordingSince: 1_700_000_000_000,
        synced: true,
        lastU: 5,
        diffEnabled: true,
        details: {},
      });
      const ev = {
        symbol: 'BTCUSDT',
        T: 1_700_000_000_123,
        E: 1_700_000_000_130,
        side: 2 as const,
        px: 5_900_010,
        avgPx: '59012.3456',
        qty: 10,
        filled: 10,
        lastQ: 10,
        status: 'FILLED',
        orderType: 'LIMIT',
        tif: 'IOC',
      };
      w.liq(1, ev);
      w.liq(1, ev);
      w.gapOpen(1, 'liq', 1_700_000_001_000, 'ws_down');
      w.gapClose(1, 'liq', 1_700_000_001_000, 1_700_000_003_000);
      w.gapClose(1, 'liq', 1_700_000_001_000, 1_700_000_009_000); // zweites Schließen ändert nichts
      // alte Minute (Chunk vor > 4 Tagen) für die Kompression
      const old = Date.parse('2026-01-05T10:00:00Z');
      const rows = Array.from({ length: 50 }, (_, i) => ({
        ts: old,
        side: (1 + (i % 2)) as 1 | 2,
        px: 5_900_000 + i * 100,
        qms: i * 60_000,
        qMax: i + 1,
        qEnd: i % 3 ? i : null,
        inc: i,
        dec: 2 * i,
        coverMs: 60_000,
        complete: i % 2 === 0,
      }));
      w.minuteRows(1, old, rows);
      w.minuteRows(1, old, rows); // Wiederholung
      await w.flush();
      await w.flush();
      expect(w.errors).toBe(0);
      const [n] =
        await sql`SELECT (SELECT count(*)::int FROM liq_event) AS liq, (SELECT count(*)::int FROM book_1m) AS m,
                                   (SELECT to_ts FROM book_gap WHERE stream = 'liq') AS gto,
                                   (SELECT avg_px::text FROM liq_event) AS ap, (SELECT side FROM liq_event) AS side`;
      expect(n).toEqual({
        liq: 1,
        m: 50,
        gto: new Date(1_700_000_003_000),
        ap: '59012.3456',
        side: 2,
      });
      const before = await sql`SELECT * FROM book_1m ORDER BY side, px`;
      const [ch] =
        await sql`SELECT format('%I.%I', chunk_schema, chunk_name) AS c FROM timescaledb_information.chunks WHERE hypertable_name = 'book_1m'`;
      await sql.unsafe('CALL convert_to_columnstore($1::regclass)', [ch!.c as string]);
      const [cs] =
        await sql`SELECT is_compressed FROM timescaledb_information.chunks WHERE hypertable_name = 'book_1m'`;
      expect(cs!.is_compressed).toBe(true);
      expect(await sql`SELECT * FROM book_1m ORDER BY side, px`).toEqual(before);
      // Wiederholung nach der Kompression: ON CONFLICT greift weiter
      w.minuteRows(1, old, rows);
      await w.flush();
      expect(w.errors).toBe(0);
      expect((await sql`SELECT count(*)::int AS n FROM book_1m`)[0]!.n).toBe(50);
    } finally {
      await w.close();
    }
  });

  it('DB-Fehler: Einträge bleiben in der Warteschlange und werden nachgeschrieben; Lock nach Neuverbindung', async () => {
    await quietCatalog();
    const logs: string[] = [];
    const w = writer({ log: (m) => logs.push(m) });
    await w.open();
    try {
      await acl(() => sql`REVOKE INSERT ON book_gap FROM of_book`);
      w.gapOpen(1, 'liq', 1_700_000_200_000, 'retry-probe');
      await w.flush();
      expect(w.errors).toBe(1);
      expect(w.queued).toBe(1);
      await acl(() => sql`GRANT INSERT ON book_gap TO of_book`);
      await w.flush();
      expect(w.queued).toBe(0);
      // Verbindung serverseitig getrennt: nächster Schreibvorgang verbindet neu und holt den Lock
      await sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'orderflow-book-recorder' AND datname = current_database()`;
      w.gapClose(1, 'liq', 1_700_000_200_000, 1_700_000_201_000);
      for (let i = 0; i < 3 && w.queued; i++) await w.flush();
      expect(w.queued).toBe(0);
      expect(logs).toContain('Book-Lock nach Verbindungsneuaufbau neu erworben');
      const [g] = await sql`SELECT to_ts FROM book_gap WHERE reason = 'retry-probe'`;
      expect(g!.to_ts).toEqual(new Date(1_700_000_201_000));
    } finally {
      await acl(() => sql`GRANT INSERT ON book_gap TO of_book`);
      await w.close();
    }
  });

  it('Wasserstand liq_written (0019): je erfolgreicher Transaktion, auch ohne Einträge; bei Fehler nie vor', async () => {
    await quietCatalog();
    let now = 1_800_000_000_000;
    const w = writer({ now: () => now });
    await w.open();
    try {
      await sql`INSERT INTO book_status (sym_id, synced) VALUES (${BTC.symId}, true)
                ON CONFLICT (sym_id) DO UPDATE SET liq_written = NULL`;
      expect(await w.enableLiqWatermark([BTC.symId])).toBe(true);
      const wm = async () =>
        (
          (await sql`SELECT liq_written FROM book_status WHERE sym_id = ${BTC.symId}`)[0]!
            .liq_written as Date | null
        )?.getTime() ?? null;
      // leere Warteschlange: trotzdem fortgeschrieben (Entnahme − 2 s)
      await w.flush();
      expect(await wm()).toBe(now - 2_000);
      // verspäteter Commit (Schreibrechte entzogen): Liquidation bleibt in der Warteschlange,
      // Wasserstand bleibt stehen
      await acl(() => sql`REVOKE INSERT ON liq_event FROM of_book`);
      now += 10_000;
      w.liq(BTC.symId, {
        symbol: 'BTCUSDT',
        T: now - 500,
        E: now - 499,
        side: 2,
        px: 6_000_000,
        avgPx: '60000',
        qty: 10,
        filled: 10,
        lastQ: 10,
        status: 'FILLED',
        orderType: 'LIMIT',
        tif: 'IOC',
      });
      await w.flush();
      expect(w.queued).toBe(1);
      expect(await wm()).toBe(now - 10_000 - 2_000);
      // ohne Einträge, aber Fehler beim Fortschreiben (Rechte): auch dann nicht vor
      await acl(() => sql`GRANT INSERT ON liq_event TO of_book`);
      now += 10_000;
      await w.flush();
      expect(w.queued).toBe(0);
      expect(await wm()).toBe(now - 2_000);
      expect(w.liqWritten).toBe(now - 2_000);
      // nie zurück
      now -= 60_000;
      w.gapOpen(BTC.symId, 'liq', now, 'wm-probe');
      await w.flush();
      expect(await wm()).toBe(now + 60_000 - 2_000);
      now += 60_000;
      // Leerlauf mit Fehler → Backoff; nach Erfolg im Leerlauf wieder 0
      await acl(() => sql`REVOKE UPDATE ON book_status FROM of_book`);
      now += 6_000;
      await w.flush();
      expect((w as unknown as { backoff: number }).backoff).toBeGreaterThan(0);
      await acl(() => sql`GRANT UPDATE ON book_status TO of_book`);
      now += 6_000;
      await w.flush();
      expect((w as unknown as { backoff: number }).backoff).toBe(0);
      expect(await wm()).toBe(now - 2_000);
      // Deckel: Engine-Zeit der zuletzt verarbeiteten Liquidations-Nachricht − 1 s (Event-Loop-Block,
      // Uhrabweichung); im Leerlauf läuft er mit E weiter, nie zurück
      let e = now - 10_000;
      w.liqClock = () => e;
      now += 6_000;
      await w.flush();
      const before = await wm();
      expect(before).toBe(now - 6_000 - 2_000); // e − 2 s liegt dahinter: bleibt stehen
      e = now - 500;
      now += 6_000;
      await w.flush();
      expect(await wm()).toBe(e - 2_000);
    } finally {
      await acl(() => sql`GRANT INSERT ON liq_event TO of_book`);
      await acl(() => sql`GRANT UPDATE ON book_status TO of_book`);
      await sql`DELETE FROM liq_event`;
      await w.close();
    }
  });

  it.skipIf(!process.env.OF_TEST_DB_CONTAINER)(
    'teilweise komprimierter book_1m-Chunk: Health-Abfrage findet ihn, book-ctl recompress repariert ihn unter Sperre',
    async () => {
      const w = writer();
      await w.open();
      const ctl = (args: string[]) =>
        execFileSync(new URL('../../../deploy/bin/book-ctl.sh', import.meta.url).pathname, args, {
          env: {
            ...process.env,
            OF_ROOT: '/nonexistent',
            OF_DB_CONTAINER: process.env.OF_TEST_DB_CONTAINER,
            OF_DB_NAME: cfg.database,
          },
        }).toString();
      try {
        await sql`SELECT drop_chunks('book_1m', older_than => now() + interval '100 years')`;
        const ins = (px: number) =>
          sql`INSERT INTO book_1m (sym_id, ts, side, px, h, qms, q_max, q_end, q_inc, q_dec, cover_ms, complete)
              VALUES (1, '2026-01-05 10:00:00+00', 1, ${px}, 100, 7, 1, 1, 0, 0, 60000, true) ON CONFLICT DO NOTHING`;
        await ins(100);
        const [ch] =
          await sql`SELECT format('%I.%I', chunk_schema, chunk_name) AS c FROM timescaledb_information.chunks WHERE hypertable_name = 'book_1m'`;
        await sql.unsafe('CALL convert_to_columnstore($1::regclass)', [ch!.c as string]);
        expect(await w.partialBookChunks()).toEqual([]);
        await ins(100); // wirkungslose Wiederholung (INSERT 0 0) …
        await ins(200);
        expect(await w.partialBookChunks()).toEqual([ch!.c]); // … macht den Chunk teilweise komprimiert
        expect(ctl(['recompress'])).toContain('partial_count|1');
        ctl(['recompress', '--apply']);
        expect(await w.partialBookChunks()).toEqual([]);
        const rows = await sql`SELECT px, qms FROM book_1m ORDER BY px`;
        expect(rows.map((r) => [r.px, Number(r.qms)])).toEqual([
          [100, 7],
          [200, 7],
        ]);
        expect(ctl(['recompress'])).toContain('partial_count|0');
      } finally {
        await sql`SELECT drop_chunks('book_1m', older_than => now() + interval '100 years')`;
        await w.close();
      }
    },
  );

  it('Datenfehler blockiert die Warteschlange nicht: Eintrag verworfen, als Lücke gemeldet', async () => {
    const dropped: string[] = [];
    const w = writer({ onMinuteDropped: (s, f, t) => dropped.push(`${s}:${f}:${t}`) });
    await w.open();
    try {
      const bad = [
        {
          ts: 1_700_000_100_000,
          side: 1 as const,
          px: 1,
          qms: -1,
          qMax: 0,
          qEnd: null,
          inc: 0,
          dec: 0,
          coverMs: 1,
          complete: true,
        },
      ];
      w.minuteRows(1, 1_700_000_100_000, bad);
      w.gapOpen(1, 'diff', 1_700_000_100_000, 'probe');
      await w.flush();
      expect(dropped).toEqual(['1:1700000100000:1700000160000']);
      expect(w.dropped.poison).toBe(1);
      expect(
        (await sql`SELECT count(*)::int AS n FROM book_gap WHERE reason = 'probe'`)[0]!.n,
      ).toBe(1);
    } finally {
      await w.close();
    }
  });
});

describe('Ende zu Ende: Markt → DB → Nachrechnen / Rekonstruktion', () => {
  it('book_1m aus book_diff exakt nachrechenbar, Schnappschüsse rekonstruierbar, keine unentdeckte Lücke', async () => {
    await sql`DELETE FROM book_1m`;
    await sql`DELETE FROM book_gap`;
    const w = writer();
    await w.open();
    const mkt = new Market(99, 6_000_000, Date.parse('2026-11-20T10:00:00Z'));
    const box: { pending: { at: number; s: ReturnType<Market['snapshot']> } | null } = {
      pending: null,
    };
    let n = 0;
    const book = new SymbolBook(
      {
        spec: BTC,
        windowBp: 100,
        stepBp: 10,
        keepBp: 500,
        rowPx: 100,
        blockMs: 10_000,
        snapshotMs: 60_000,
        diffEnabled: true,
      },
      w,
      () => (box.pending = { at: n + 2, s: mkt.snapshot(300) }),
      () => mkt.T,
    );
    const views: { t: number; levels: unknown }[] = [];
    try {
      await w.writeStatus({
        symId: 1,
        recordingSince: null,
        synced: false,
        lastU: null,
        diffEnabled: true,
        details: {},
      });
      book.start(null);
      book.sync.connected();
      for (let i = 0; i < 8000; i++) {
        n++;
        const ev = mkt.next(100, n % 173 === 0 ? 140 : n % 251 === 0 ? -170 : 0);
        if (n === 3500) continue; // Sequenzlücke
        book.sync.event(ev);
        if (box.pending && n >= box.pending.at) {
          const s = box.pending.s;
          box.pending = null;
          book.snapshot(s);
        }
        if (n % 1200 === 0) book.sync.check(mkt.snapshot(300));
        if (n % 1531 === 0 && book.sync.state === 'synced')
          views.push({ t: book.sync.lastT, levels: book.emitter.view.levels() });
        if (n % 50 === 0) await w.flush();
      }
      book.stop('stop');
      await w.flush();
      expect(w.errors).toBe(0);
      const from = Date.parse('2026-11-20T10:00:00Z');
      const to = mkt.T + 60_000;
      const r = await verifyRange(sql, 1, 100, from, to);
      expect(r.undetectedGaps).toEqual([]);
      expect(r.snapshotMismatches).toEqual([]);
      expect(r.minutesDiffer).toEqual([]);
      expect(r.minutesCompared).toBeGreaterThanOrEqual(12);
      expect(r.minutesEqual).toBe(r.minutesCompared);
      expect(r.snapshotsChecked).toBeGreaterThan(10);
      // unabhängiger REST-Prüfstand (Art 'rest') = Rekonstruktion bei u = L
      expect(r.restChecked).toBeGreaterThanOrEqual(5);
      expect(r.restMismatches).toEqual([]);
      expect(r.restUndetected).toBe(0);
      expect(book.sync.stats.checksPassed).toBeGreaterThan(3);
      // in Fenstern nachrechnen (wie das CLI): gleiche Antwort
      let eq = 0;
      for (let a = from; a < to; a += 5 * 60_000)
        eq += (await verifyRange(sql, 1, 100, a, Math.min(to, a + 5 * 60_000))).minutesDiffer
          .length;
      expect(eq).toBe(0);
      for (const v of views) {
        const s = (await snapBefore(sql, 1, v.t))!;
        const msgs = (await loadBlocks(sql, 1, s.snap.T, v.t + 1)).flat();
        expect(reconstructAt(s.snap, msgs, v.t).levels).toEqual(v.levels);
      }
      const gaps =
        await sql`SELECT stream, reason, to_ts IS NOT NULL AS closed FROM book_gap ORDER BY from_ts`;
      expect(gaps.map((g) => [g.stream, g.reason, g.closed])).toEqual([
        ['book', 'sequence_gap', true],
        ['book', 'stop', false],
      ]);
      const [st] = await sql`SELECT last_written FROM book_status WHERE sym_id = 1`;
      expect((st!.last_written as Date).getTime()).toBeGreaterThan(from);
    } finally {
      await w.close();
    }
  });

  it('Rückstau verwirft Blöcke mitten im laufenden Block: diff-Lücke, Wiederaufsetzen, verify ohne Abweichung', async () => {
    await sql`DELETE FROM book_1m`;
    await sql`DELETE FROM book_gap`;
    await sql`DELETE FROM book_diff`;
    await sql`DELETE FROM book_snap`;
    const box: {
      book: SymbolBook | null;
      pending: { at: number; s: ReturnType<Market['snapshot']> } | null;
    } = { book: null, pending: null };
    const w = writer({
      maxQueueBytes: 400_000,
      onDiffDropped: (_s, from) => box.book!.diffDropped(from, 'backlog'),
      onMinuteDropped: (_s, from, to) => box.book!.minuteDropped(from, to, 'backlog'),
    });
    await w.open();
    const T0 = Date.parse('2026-11-21T10:00:00Z');
    const mkt = new Market(77, 6_000_000, T0);
    let n = 0;
    const book = new SymbolBook(
      {
        spec: BTC,
        windowBp: 100,
        stepBp: 10,
        keepBp: 500,
        rowPx: 100,
        blockMs: 10_000,
        snapshotMs: 60_000,
        diffEnabled: true,
      },
      w,
      () => (box.pending = { at: n + 2, s: mkt.snapshot(300) }),
      () => mkt.T,
    );
    box.book = book;
    try {
      await w.writeStatus({
        symId: 1,
        recordingSince: null,
        synced: false,
        lastU: null,
        diffEnabled: true,
        details: {},
      });
      book.start(null);
      book.sync.connected();
      for (let i = 0; i < 6000; i++) {
        n++;
        book.sync.event(mkt.next(100, n % 211 === 0 ? 130 : 0));
        if (box.pending && n >= box.pending.at) {
          const s = box.pending.s;
          box.pending = null;
          book.snapshot(s);
        }
        if (n % 900 === 0) book.sync.check(mkt.snapshot(300));
        // zwischen 1 500 und 4 500 schreibt die DB nicht (Rückstau baut sich auf), sonst laufend
        if (n % 50 === 0 && (n < 1500 || n > 4500)) await w.flush();
      }
      book.stop('stop');
      await w.flush();
      expect(w.dropped.diff + w.dropped.snap).toBeGreaterThan(0);
      const gaps =
        await sql`SELECT stream, reason, to_ts IS NOT NULL AS closed FROM book_gap WHERE stream = 'diff'`;
      expect(gaps.length).toBeGreaterThanOrEqual(1);
      expect(gaps.every((g) => g.reason === 'backlog' && g.closed)).toBe(true);
      // reicht das Verwerfen der Rohdaten nicht, folgen Minuten – beides als Lücke vermerkt
      const [rs] = await sql`SELECT count(*)::int AS n FROM book_snap WHERE kind = 'resume'`;
      expect(rs!.n).toBeGreaterThanOrEqual(1);
      const r = await verifyRange(sql, 1, 100, T0, mkt.T + 60_000);
      expect(r.undetectedGaps).toEqual([]);
      expect(r.snapshotMismatches).toEqual([]);
      expect(r.minutesDiffer).toEqual([]);
      expect(r.restUndetected).toBe(0);
      expect(r.minutesCompared).toBeGreaterThanOrEqual(2);
      expect(r.skippedReasons['diff:backlog']).toBeGreaterThan(0);
    } finally {
      await w.close();
    }
  });

  it('main.ts: SIGTERM beendet geordnet (Exit 0, Stopp-Lücke, Lock frei) – ohne erreichbares Binance', async () => {
    const env = {
      ...process.env,
      OF_DB_NAME: cfg.database,
      OF_DB_USER: '',
      OF_DB_PASSWORD: '',
      OF_BOOK_DB_USER: ROLE,
      OF_BOOK_DB_PASSWORD: PW,
      OF_BOOK_SYMBOLS: 'BTCUSDT',
      OF_BOOK_HTTP_PORT: '0',
      OF_BINANCE_WS_PUBLIC: 'ws://127.0.0.1:9',
      OF_BINANCE_WS_MARKET: 'ws://127.0.0.1:9',
      OF_BINANCE_REST_BASE: 'http://127.0.0.1:9',
      OF_BOOK_DIFF_MIN_FREE_GB: '0',
      OF_BOOK_1M_MIN_FREE_GB: '0',
      OF_BOOK_LIQ_MIN_FREE_GB: '0',
    };
    await sql`UPDATE book_status SET recent_starts = 0, last_start = NULL`;
    const p = spawn(process.execPath, ['apps/book-recorder/src/main.ts', 'run'], {
      cwd: new URL('../../..', import.meta.url).pathname,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    p.stdout.on('data', (b: Buffer) => (out += b.toString()));
    p.stderr.on('data', (b: Buffer) => (out += b.toString()));
    const exited = new Promise<number | null>((r) => p.on('exit', (c) => r(c)));
    for (let i = 0; i < 100 && !out.includes('"msg":"start"'); i++)
      await new Promise((r) => setTimeout(r, 100));
    expect(out).toContain('"msg":"start"');
    await new Promise((r) => setTimeout(r, 1500));
    p.kill('SIGTERM');
    const code = await Promise.race([
      exited,
      new Promise<string>((r) => setTimeout(() => r('timeout'), 30_000)),
    ]);
    expect(code, out.slice(-2000)).toBe(0);
    expect(out).toContain('"msg":"shutdown","signal":"SIGTERM"');
    expect(out).toContain('"msg":"stopped"');
    const [lk] =
      await sql`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND objid = 7042027`;
    expect(lk!.n).toBe(0);
    // offene liq-Lücke (Binance nie erreichbar; Grund crash/stop je nach Vorgeschichte der Test-DB)
    const [g] =
      await sql`SELECT count(*)::int AS n FROM book_gap WHERE stream = 'liq' AND to_ts IS NULL`;
    expect(g!.n).toBeGreaterThanOrEqual(1);
    const [st] = await sql`SELECT recent_starts FROM book_status WHERE sym_id = 1`;
    expect(st!.recent_starts).toBe(1);
  }, 60_000);
});
