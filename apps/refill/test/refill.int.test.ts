// Refill-Nachrechnung gegen eine eigene Test-DB: synthetische book_snap/book_diff/book_gap und Vision-ZIPs,
// ein Symbol-Tag schreiben (idempotent, auch über komprimierte Chunks), Proben und Lücken, Rechte von of_refill,
// Messlauf ohne Schreiben, Migration 0022 down/up.
import { randomBytes } from 'node:crypto';
import {
  encodeBookBlock,
  encodeBookSnapshot,
  getSymbol,
  packBook,
  parseConfig,
  unitString,
  type BookMsg,
  type DbConfig,
  type Level,
} from '@orderflow/core';
import { CLS, FLAG } from '@orderflow/core/refill';
import {
  alterRolePasswordSql,
  connect,
  dropAndCreateDatabase,
  migrateDown,
  migrateUp,
  type Sql,
} from '@orderflow/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { putVisionFile, tmpDir } from '../../importer/test/helpers.ts';
import { backfillCand } from '../src/cand.ts';
import { markRun, runDay, type RunDayOptions } from '../src/run-day.ts';

const base = parseConfig(process.env).db;
const cfg: DbConfig = { ...base, database: `${base.database}_test_refill` };
const BTC = getSymbol('BTCUSDT');
const PW = randomBytes(18).toString('hex');
const DAY = 86_400_000;
const D = Date.UTC(2026, 10, 10);
const DAYS = '2026-11-10';
const BB = 9_000_000;
const BA = 9_000_010;
let admin: Sql;
let sql: Sql;
let sqlRead: Sql;
let dataDir: string;
let workDir: string;

const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const csvLine = (a: number, px: number, q: number, T: number, m: boolean) =>
  `${a},${(px / 100).toFixed(2)},${(q / 1000).toFixed(3)},${a},${a},${T},${m}`;

function levels(qAsk: number): Level[] {
  const l: Level[] = [];
  for (let i = 0; i < 20; i++) {
    l.push({ side: 1, px: BB - i * 10, q: 50 });
    l.push({ side: 2, px: BA + i * 10, q: i === 0 ? qAsk : 50 });
  }
  return l;
}

async function seed(db: Sql): Promise<void> {
  // Buch: Schnappschuss bei D − 1 h, danach alle 10 s eine Nachricht (ferne Stufe wechselt), um die Episode
  // herum (D + 1 h) alle 100 ms; periodische Schnappschüsse stündlich; eine Lücke 15:00:00–15:00:20.
  const win = { lo: 8_910_000, hi: 9_090_000 };
  const cov = { bidLo: 0, askHi: Number.MAX_SAFE_INTEGER };
  const ep = D + 3_600_000;
  const book = new Map<string, number>();
  for (const l of levels(500)) book.set(`${l.side}|${l.px}`, l.q);
  const snapAt = (T: number, u: number, kind: string) =>
    db`INSERT INTO book_snap VALUES (${BTC.symId}, ${new Date(T)}, ${u}, ${kind}, ${win.lo}, ${win.hi}, 0,
           ${Number.MAX_SAFE_INTEGER}, ${book.size},
           ${packBook(encodeBookSnapshot({ T, u, window: win, coverage: cov, levels: [...book].map(([k, q]) => ({ side: Number(k.split('|')[0]) as 1 | 2, px: Number(k.split('|')[1]), q })).filter((l) => l.q > 0) }, 10))})`;
  let u = 1_000;
  const start = D - 3_600_000;
  await snapAt(start, u, 'start');
  const times: number[] = [];
  for (
    let T = start + 100;
    T < D + DAY + 600_000;
    T += T > ep - 120_000 && T < ep + 120_000 ? 100 : 10_000
  )
    times.push(T);
  const gapFrom = D + 15 * 3_600_000;
  let block: BookMsg[] = [];
  const flush = async () => {
    if (!block.length) return;
    const m0 = block[0]!;
    const ml = block[block.length - 1]!;
    await db`INSERT INTO book_diff VALUES (${BTC.symId}, ${new Date(m0.T)}, ${m0.u}, ${ml.u}, ${new Date(ml.T)},
                 ${block.length}, ${block.reduce((s, m) => s + m.diffs.length, 0)}, ${packBook(encodeBookBlock(block, 10))})`;
    block = [];
  };
  let flip = 1;
  let resynced = false;
  let corrupted = false;
  let nextSnap = start + 3_600_000;
  for (const T of times) {
    if (T >= gapFrom && T < gapFrom + 20_000) continue; // Lücke: keine Nachrichten
    if (T >= gapFrom + 20_000 && !resynced) {
      await flush();
      resynced = true;
      u += 100;
      await snapAt(T - 1, u, 'sync');
    }
    const diffs: Level[] = [{ side: 1, px: BB - 190, q: (flip = flip === 1 ? 2 : 1) }];
    if (T === ep + 100) diffs.push({ side: 2, px: BA, q: 440 });
    // V1 = 450 < V0 = 500, G = 120 → N = 120 − (500 − 450) = 70 > 0: ein echter Kandidat der Tagestabelle (R3b)
    if (T === ep + 300) diffs.push({ side: 2, px: BA, q: 450 });
    for (const d of diffs) book.set(`${d.side}|${d.px}`, d.q);
    const pu = u;
    u += 3;
    block.push({ T, u, pu, diffs, window: null, entries: [], aux: false });
    if (block.length >= 100 || T - block[0]!.T >= 10_000) await flush();
    if (T >= nextSnap) {
      await flush();
      if (T >= D + 5 * 3_600_000 && !corrupted) {
        // falscher periodic-Schnappschuss (Bid-Stufe weicht ab): Probe schlägt fehl → Zeitraum seit der letzten
        // guten Probe nachträglich gekennzeichnet (M1); danach setzt der Strom aus dem Schnappschuss neu auf
        corrupted = true;
        const keep = book.get('1|8999810');
        book.set('1|8999810', 999);
        await snapAt(T, u, 'periodic');
        book.set('1|8999810', keep!);
      } else if (nextSnap === D + DAY) {
        // N1: keine Probe am Tagesende; die nächste (falsche) kommt erst nach dem Nachlauf des Tages (D + 1 d + 150 s)
        nextSnap = D + DAY + 150_000;
        continue;
      } else if (nextSnap === D + DAY + 150_000) {
        const keep = book.get('1|8999810');
        book.set('1|8999810', 777);
        await snapAt(T, u, 'periodic');
        book.set('1|8999810', keep!);
      } else await snapAt(T, u, 'periodic');
      nextSnap += 3_600_000;
    }
  }
  await flush();
  await db`INSERT INTO book_gap VALUES (${BTC.symId}, 'book', ${new Date(gapFrom)}, ${new Date(gapFrom + 20_000)},
               'test', ${db.json({ lastU: 0 } as never)})`;
  // Trades: Vortag (Vorlauf), Tag (Episode „Wand hält" bei BA, kleine Trades, Episode in der Lücke), Folgetag
  const prev = [csvLine(1, BA, 5, D - 600_000, false)];
  const cur = [
    csvLine(2, BA, 60, ep, false),
    csvLine(3, BA, 60, ep + 200, false),
    csvLine(4, BB, 1, ep + 60_000, true),
    csvLine(5, BA, 150, D + 4.5 * 3_600_000, false),
    csvLine(6, BA, 200, gapFrom + 10_000, false),
    csvLine(7, BA, 200, D + DAY - 20_000, false),
    csvLine(8, BA, 3, D + DAY - 1_000, false),
  ];
  const next = [csvLine(9, BA, 1, D + DAY + 500_000, false)];
  const head =
    'agg_trade_id,price,quantity,first_trade_id,last_trade_id,transact_time,is_buyer_maker';
  for (const [d, rows] of [
    [D - DAY, prev],
    [D, cur],
    [D + DAY, next],
  ] as const)
    putVisionFile(
      dataDir,
      `futures/um/daily/aggTrades/BTCUSDT/BTCUSDT-aggTrades-${iso(d)}.zip`,
      [head, ...rows].join('\n') + '\n',
    );
}

const opts = (measure = false, more: Partial<RunDayOptions> = {}) => ({
  sql,
  sqlRead,
  spec: BTC,
  day: DAYS,
  minUsdt: 10_000,
  measure,
  trades: { dataDir, workDir, download: false },
  workDir,
  pauseMs: 0,
  log: () => {},
  rawFrom: D - 3_600_000,
  ...more,
});

const tableHash = async (t: string) =>
  (
    await admin.unsafe(
      `SELECT md5(string_agg(x::text, E'\\n' ORDER BY x::text)) AS h, count(*)::int AS n FROM ${t} x`,
    )
  )[0];

beforeAll(async () => {
  dataDir = tmpDir('refill-data-');
  workDir = tmpDir('refill-work-');
  await dropAndCreateDatabase(cfg);
  admin = connect(cfg);
  await migrateUp(admin);
  await admin`
    INSERT INTO symbol (sym_id, name, price_unit, price_decimals, tick_ref_units, qty_unit, qty_decimals, data_from)
    VALUES (${BTC.symId}, ${BTC.name}, ${unitString(BTC.priceDecimals)}::numeric, ${BTC.priceDecimals},
            ${BTC.tickRefUnits}, ${unitString(BTC.qtyDecimals)}::numeric, ${BTC.qtyDecimals}, '2025-01-01')`;
  await admin.unsafe(alterRolePasswordSql('of_refill', PW));
  const rc = { ...cfg, user: 'of_refill', password: PW };
  sql = connect(rc);
  sqlRead = connect(rc);
  await admin.begin((tx) => seed(tx as unknown as Sql));
}, 120_000);

afterAll(async () => {
  await sql?.end();
  await sqlRead?.end();
  await admin?.end();
});

describe('Nachrechnung eines Symbol-Tags', () => {
  it('schreibt Episoden, Stichprobe, Zähler, Lücken und Status; Proben ohne Abweichung', async () => {
    const r = await runDay(opts());
    expect(r.state).toBe('ok');
    expect(r.book.snapshotsChecked).toBeGreaterThan(20);
    expect(r.book.undetectedGaps).toBe(0);
    const eps = await admin`SELECT * FROM refill_episode ORDER BY t0`;
    // gespeichert: 120 Lots und 200 Lots bei BA (≥ 10 000 USDT); 3 und 1 Lot nur in den Zählern
    expect(
      eps.map((e) => [
        Number(e.g),
        e.v0 === null ? null : Number(e.v0),
        e.v1_1 === null ? null : Number(e.v1_1),
        e.cls,
      ]),
    ).toEqual([
      [120, 500, 450, CLS.HOLD],
      // zwischen guter Probe (D + 4 h) und abweichender (D + 5 h): Werte gerechnet, aber nachträglich GAP_BOOK
      [150, 450, 450, CLS.HOLD],
      // in der Lücke: kein V0 (Buch ungültig), V1 nach dem Neuaufsetzen bekannt, Klasse nicht bestimmbar
      [200, null, 450, CLS.NONE],
      // letzte Minute des Tages: die abweichende Probe kommt erst nach dem Nachlauf (N1) – trotzdem GAP_BOOK
      [200, 450, 450, CLS.HOLD],
    ]);
    expect(eps[3]!.flags & FLAG.GAP_BOOK).toBe(FLAG.GAP_BOOK);
    expect(eps[0]!.flags & FLAG.GAP_BOOK).toBe(0);
    expect(eps[1]!.flags & (FLAG.GAP_BOOK | FLAG.NO_BOOK)).toBe(FLAG.GAP_BOOK);
    expect(eps[2]!.flags & (FLAG.GAP_BOOK | FLAG.NO_BOOK)).toBe(FLAG.GAP_BOOK | FLAG.NO_BOOK);
    expect(r.book.snapshotMismatches).toBe(2); // D + 5 h und die nach dem Nachlauf (N1)
    expect(r.book.badRanges).toHaveLength(2);
    // neue Spalten: v_first, bekannter Bereich in Ticks (Fenster ±1 % ≈ 9 000 Ticks, Coverage unbegrenzt)
    expect(Number(eps[0]!.v_first)).toBe(500);
    expect([eps[0]!.cov_lo0, eps[0]!.cov_hi0]).toEqual([
      (8_910_000 - BA) / 10,
      (9_090_000 - BA) / 10,
    ]);
    expect(eps[0]!.cov_hi1).toBe((9_090_000 - BA) / 10);
    const [p] =
      await admin`SELECT count(*)::int AS n, count(*) FILTER (WHERE v0 IS NULL)::int AS nobook FROM refill_probe`;
    expect(p!.n).toBe(8640);
    expect(p!.nobook).toBeGreaterThanOrEqual(1);
    const hours =
      await admin`SELECT side, sum(n_all)::int AS n, sum(g_all)::int AS g, sum(q_trades)::int AS q
                                FROM refill_hour GROUP BY side ORDER BY side`;
    expect(hours).toEqual([
      { side: 1, n: 1, g: 1, q: 1 },
      { side: 2, n: 5, g: 673, q: 673 },
    ]);
    const gaps = await admin`SELECT reason, from_ts, to_ts FROM refill_gap ORDER BY from_ts`;
    expect(gaps.map((g) => g.reason)).toEqual([
      'snapshot_mismatch',
      'book_invalid',
      'book_invalid',
      'snapshot_mismatch',
    ]);
    const [st] =
      await admin`SELECT state, n_episodes, n_probes, f_usdt::int AS f, run_state FROM refill_status`;
    expect(st).toEqual({ state: 'ok', n_episodes: 4, n_probes: 8640, f: 10000, run_state: 'done' });
  });

  it('Wiederholung ersetzt den Tag bitgleich, auch wenn er schon komprimiert ist', async () => {
    // Die Columnstore-Policy (nach 4 Tagen) darf hier nicht dazwischenkommen: die Testtage sind alt, ein
    // Policy-Lauf zwischen den Schritten verdichtete Chunks auf eigene Faust (einmal beobachtet: compress_chunk
    // „already compressed"). Jobs für die Dauer des Tests anhalten, danach wieder einplanen.
    const jobs = await admin<{ id: number }[]>`
      SELECT job_id AS id FROM timescaledb_information.jobs
       WHERE proc_name IN ('policy_compression', 'policy_columnstore')
         AND hypertable_name IN ('refill_episode', 'refill_probe', 'refill_cand')`;
    expect(jobs.length).toBe(3);
    for (const j of jobs) await admin`SELECT alter_job(${j.id}, scheduled => false)`;
    try {
      const h1 = await tableHash('refill_episode');
      const p1 = await tableHash('refill_probe');
      const c1 = await tableHash('refill_cand');
      // Die Tagestabelle ist für genau diesen Lauf abgeleitet; die Wiederholung (als of_refill) öffnet auch ihren
      // komprimierten Chunk (of_refill_open_day) und schreibt bitgleich.
      const candDay = async () =>
        admin`SELECT d.n, (SELECT count(*)::int FROM refill_cand) AS rows,
                     d.src_finished = s.finished_at AS same_run
                FROM refill_cand_day d JOIN refill_status s USING (sym_id, day, rv)`;
      const cd1 = await candDay();
      expect(cd1).toHaveLength(1);
      expect(cd1[0]!.same_run).toBe(true);
      expect(cd1[0]!.n).toBe(cd1[0]!.rows);
      // mindestens ein echter Kandidat (Episode „Wand hält" bei BA), sonst verglichen die Hashes nur Leere
      expect(cd1[0]!.rows).toBeGreaterThan(0);
      // alle Chunks (auch die der Tagestabelle) liegen vor der Wiederholung im Columnstore
      for (const t of ['refill_episode', 'refill_probe', 'refill_cand'])
        await admin.unsafe(
          `SELECT compress_chunk(c, if_not_compressed => true) FROM show_chunks('${t}') c`,
        );
      const [b] =
        await admin`SELECT count(*) FILTER (WHERE NOT is_compressed)::int AS n FROM timescaledb_information.chunks
                     WHERE hypertable_name IN ('refill_episode', 'refill_probe', 'refill_cand')`;
      expect(b!.n).toBe(0);
      const r = await runDay(opts());
      expect(r.state).toBe('ok');
      expect(await tableHash('refill_episode')).toEqual(h1);
      expect(await tableHash('refill_probe')).toEqual(p1);
      expect(await tableHash('refill_cand')).toEqual(c1);
      const cd2 = await candDay();
      expect(cd2).toEqual(cd1);
      const [c] =
        await admin`SELECT count(*) FILTER (WHERE is_compressed)::int AS n FROM timescaledb_information.chunks
                               WHERE hypertable_name IN ('refill_episode', 'refill_probe', 'refill_cand')`;
      expect(c!.n).toBe(0);
    } finally {
      for (const j of jobs) await admin`SELECT alter_job(${j.id}, scheduled => true)`;
    }
  });

  it('cand: zieht nur nicht passend abgeleitete Tage nach und hält bei Sperre/Ruhefenster an (N1)', async () => {
    await admin`DELETE FROM refill_cand_day`;
    const logs: string[] = [];
    const stop = await backfillCand(
      sql,
      [BTC.symId],
      DAYS,
      DAYS,
      1,
      false,
      (x) => logs.push(x),
      async () => 'Ruhefenster',
    );
    expect(stop).toEqual({ days: 0, rows: 0, stopped: 'Ruhefenster' });
    expect((await admin`SELECT count(*)::int AS n FROM refill_cand_day`)[0]!.n).toBe(0);
    const r = await backfillCand(sql, [BTC.symId], DAYS, DAYS, 1, false, (x) => logs.push(x));
    expect(r.stopped).toBeNull();
    expect(r.days).toBe(1);
    expect(r.rows).toBeGreaterThan(0);
    // erneut: nichts zu tun
    expect((await backfillCand(sql, [BTC.symId], DAYS, DAYS, 1, false, () => {})).days).toBe(0);
  });

  it('Messlauf schreibt nichts und liefert die Verteilung je Kandidat', async () => {
    const before = await tableHash('refill_status');
    const r = await runDay(opts(true));
    expect(r.state).toBe('measured');
    expect(r.measure!.perF.find((x) => x.fUsdt === 10_000)!.rows).toBe(4);
    expect(r.measure!.episodesAll).toBe(6);
    expect(await tableHash('refill_status')).toEqual(before);
  });

  it('fehlender Folgetag → tail_pending', async () => {
    const dir2 = tmpDir('refill-data2-');
    // nur Vortag und Tag
    for (const d of [D - DAY, D]) {
      const src = `futures/um/daily/aggTrades/BTCUSDT/BTCUSDT-aggTrades-${iso(d)}.zip`;
      putVisionFile(
        dir2,
        src,
        'agg_trade_id,price,quantity,first_trade_id,last_trade_id,transact_time,is_buyer_maker\n' +
          (d === D
            ? csvLine(2, BA, 200, D + DAY - 500, false)
            : csvLine(1, BA, 5, D - 600_000, false)) +
          '\n',
      );
    }
    const t2 = { dataDir: dir2, workDir, download: false };
    // ok liegt vor: tail_pending wäre schlechter → verweigert, Daten unverändert
    const h0 = await tableHash('refill_episode');
    const refused = await runDay({ ...opts(), trades: t2 });
    expect(refused.state).toBe('refused');
    expect(await tableHash('refill_episode')).toEqual(h0);
    const r = await runDay({ ...opts(), trades: t2, allowDegrade: true });
    expect(r.state).toBe('tail_pending');
    const [e] = await admin`SELECT flags FROM refill_episode`;
    expect(e!.flags & FLAG.TAIL_OPEN).toBe(FLAG.TAIL_OPEN);
    const [st] = await admin`SELECT state FROM refill_status`;
    expect(st!.state).toBe('tail_pending');
    // Besserung (Folgetag da) ist erlaubt
    expect((await runDay(opts())).state).toBe('ok');
  });

  it('H4: fehlende Tagesdatei → failed, nichts geschrieben; Rohdaten später als der Vorlauf → refused', async () => {
    const h0 = await tableHash('refill_episode');
    const s0 = await tableHash('refill_status');
    const empty = tmpDir('refill-none-');
    const f = await runDay({ ...opts(), trades: { dataDir: empty, workDir, download: false } });
    expect(f.state).toBe('failed');
    expect(await tableHash('refill_episode')).toEqual(h0);
    expect(await tableHash('refill_status')).toEqual(s0);
    // book_diff beginnt erst nach Tagesbeginn (Aufbewahrung abgelaufen): guter Tag bleibt
    const late = await runDay(opts(false, { rawFrom: D + 60_000 }));
    expect(late.state).toBe('refused');
    expect(late.note).toMatch(/Rohdaten/);
    expect(await tableHash('refill_episode')).toEqual(h0);
  });

  it('M4: Laufzustand getrennt – failed/running überschreiben den gespeicherten Zustand nicht', async () => {
    await markRun(sql, BTC.symId, DAYS, 'running', null);
    await markRun(sql, BTC.symId, DAYS, 'failed', 'Test');
    const [st] = await admin`SELECT state, n_episodes, run_state, run_note FROM refill_status`;
    expect(st).toEqual({ state: 'ok', n_episodes: 4, run_state: 'failed', run_note: 'Test' });
    // ein neuer Tag ohne Daten: state none
    await markRun(sql, BTC.symId, '2026-11-11', 'running', null);
    const [n] = await admin`SELECT state FROM refill_status WHERE day = '2026-11-11'`;
    expect(n!.state).toBe('none');
    await admin`DELETE FROM refill_status WHERE day = '2026-11-11'`;
  });
});

describe('Rolle of_refill', () => {
  it('liest book_* und symbol, schreibt nur refill_*, sieht keine Trade-/Footprint-Tabellen', async () => {
    await sql`SELECT count(*) FROM book_diff`;
    await sql`SELECT count(*) FROM book_gap`;
    await expect(sql`SELECT count(*) FROM fp_1m`).rejects.toThrow(/permission denied/);
    await expect(sql`SELECT count(*) FROM big_order`).rejects.toThrow(/permission denied/);
    await expect(sql`DELETE FROM book_snap`).rejects.toThrow(/permission denied/);
    await expect(
      sql`INSERT INTO book_gap VALUES (1, 'book', now(), now(), 'x', NULL)`,
    ).rejects.toThrow(/permission denied/);
    await expect(sql`UPDATE refill_episode SET g = g`).rejects.toThrow(/permission denied/);
    await sql`UPDATE refill_episode SET flags = flags WHERE false`; // nur flags (nachträgliche Kennzeichnung)
    // fremde SECURITY-DEFINER-Funktionen anderer Rollen: kein EXECUTE
    for (const fn of [
      'of_book_set_retention(14)',
      "of_recompress_chunk('refill_episode'::regclass)",
    ])
      await expect(sql.unsafe(`SELECT ${fn}`)).rejects.toThrow(/permission denied/);
    const [d] = await admin`
      SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace
       WHERE ns.nspname = 'public' AND p.prosecdef AND has_function_privilege('of_refill', p.oid, 'EXECUTE')`;
    expect(d!.n).toBe(1); // nur of_refill_open_day
    await expect(sql`CREATE TABLE x (a int)`).rejects.toThrow(/permission denied/);
    const [r] =
      await admin`SELECT rolsuper, rolconnlimit, (SELECT setconfig FROM pg_db_role_setting s WHERE s.setrole = r.oid AND s.setdatabase = 0) AS cfg
                              FROM pg_roles r WHERE rolname = 'of_refill'`;
    expect(r!.rolsuper).toBe(false);
    expect(r!.rolconnlimit).toBe(3);
    expect(r!.cfg).toEqual(expect.arrayContaining(['statement_timeout=300s', 'lock_timeout=10s']));
  });

  it('Migration 0022 down entfernt Tabellen und Rechte, up stellt sie wieder her', async () => {
    await sql.end();
    await sqlRead.end();
    // 0023/0024 (Rechte der API, Tagestabelle) liegen darüber und werden mit zurückgerollt
    expect(await migrateDown(admin, 3)).toEqual([
      '0024_refill_cand',
      '0023_refill_api',
      '0022_refill',
    ]);
    const [g] =
      await admin`SELECT to_regclass('refill_episode') AS a, has_table_privilege('of_refill', 'book_diff', 'SELECT') AS s`;
    expect(g).toEqual({ a: null, s: false });
    expect(await migrateUp(admin)).toEqual(['0022_refill', '0023_refill_api', '0024_refill_cand']);
    const [h] =
      await admin`SELECT has_table_privilege('of_refill', 'refill_episode', 'INSERT') AS i,
                                   has_table_privilege('of_api', 'refill_episode', 'SELECT') AS a,
                                   has_table_privilege('of_api', 'refill_probe', 'SELECT') AS p`;
    expect(h).toEqual({ i: true, a: true, p: false });
    // 0024: Tagestabelle – of_refill schreibt, of_api liest; down entfernt sie und stellt of_refill_open_day her
    const [k] = await admin`
      SELECT has_table_privilege('of_refill', 'refill_cand', 'INSERT') AS w,
             has_table_privilege('of_refill', 'refill_cand_day', 'UPDATE') AS u,
             has_table_privilege('of_api', 'refill_cand_hour', 'SELECT') AS r,
             has_table_privilege('of_api', 'refill_cand', 'INSERT') AS x,
             pg_get_functiondef('of_refill_open_day(date)'::regprocedure) LIKE '%refill_cand%' AS f`;
    expect(k).toEqual({ w: true, u: true, r: true, x: false, f: true });
    expect(await migrateDown(admin, 1)).toEqual(['0024_refill_cand']);
    const [z] = await admin`
      SELECT to_regclass('refill_cand') AS t,
             pg_get_functiondef('of_refill_open_day(date)'::regprocedure) LIKE '%refill_cand%' AS f,
             has_function_privilege('of_refill', 'of_refill_open_day(date)', 'EXECUTE') AS e`;
    expect(z).toEqual({ t: null, f: false, e: true });
    // 0023 down: Stand nach 0022 (refill_probe wieder lesbar), up entzieht es wieder
    expect(await migrateDown(admin, 1)).toEqual(['0023_refill_api']);
    const [d] = await admin`SELECT has_table_privilege('of_api', 'refill_probe', 'SELECT') AS p,
                                   has_table_privilege('of_api', 'refill_status', 'SELECT') AS s`;
    expect(d).toEqual({ p: true, s: true });
    expect(await migrateUp(admin)).toEqual(['0023_refill_api', '0024_refill_cand']);
  });
});
