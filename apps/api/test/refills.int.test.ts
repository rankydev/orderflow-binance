// Integrationstests von GET /api/v1/refills (Etappe R3, vorläufig) gegen "<OF_DB_NAME>_test_api_rfl" (eigene
// Testdatenbank, Rolle als Spiegel von of_api nach 0023). Beweist:
//  - of_api genügt (refill_episode, refill_hour, refill_gap, refill_status; refill_probe wird nicht gebraucht);
//  - die SQL-Regel ist dieselbe wie die Referenz isRefillCandidate (zufällige Episoden, auch im Columnstore);
//  - Stichprobe unter F und ungültige Episoden erscheinen nie; Seiten- und Mengenbedeutung;
//  - Ausdünnung je (Bar, Seite) auf die k größten (k wie refillThinK), Bar-Summen über alle Kandidaten;
//  - Abdeckung (not_computed, gap, pending), final/ETag/304, F der gespeicherten Tage als Untergrenze;
//  - Grenzen: Bars, Parameter, 422 mit suggestTo bei zu vielen gespeicherten Zeilen;
//  - Ortsfilter levels (Vortageshoch/-tief, 4-h-Extrem);
//  - /symbols kündigt die Ebene an (refills, limits.refills).
import {
  decodeRfl,
  candDeriveSql,
  rflSizeClass,
  isRefillCandidate,
  RFL_CAND_DV,
  parseConfig,
  RFL_RULE,
  type DbConfig,
  type DecodedRfl,
} from '@orderflow/core';
import { connect, dropAndCreateDatabase, migrateUp, type Sql } from '@orderflow/db';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseApiConfig, type ApiConfig } from '../src/config.ts';
import { startApi, type RunningApi } from '../src/main.ts';
import { refillThinK } from '../src/refill-plan.ts';
import {
  queryRefillExtremes,
  REFILL_MAX_ROWS,
  REFILL_MAX_SOURCE_ROWS,
  refillSql,
} from '../src/routes/refills.ts';
import { mirrorApiRole } from './api-role.ts';

const base = parseConfig(process.env).db;
const testDb = `${base.database}_test_api_rfl`;
const adminCfg: DbConfig = { ...base, database: testDb };
const TEST_ROLE = 'of_api_test_rfl';
const apiPassword = randomBytes(18).toString('hex');

const H = 3_600_000;
const DAY = 86_400_000;
// gerechnete Tage: D0 (ok, Columnstore), D1 (ok), D3 (ok, viele Zeilen laut refill_hour); D2 nicht gerechnet
const D0 = 20_700 * DAY;
const D1 = D0 + DAY;
const D3 = D0 + 3 * DAY;
// D5: tail_pending mit tail_open-Lücke am Tagesende; ETH: gespeicherte Tage weit auseinander (Ortsfilter-Grenze)
const D5 = D0 + 5 * DAY;
const E10 = D0 + 10 * DAY;
const E30 = D0 + 30 * DAY;
// BTC wie in Produktion: price_unit 0,01 (2 Stellen), Tick 10 Einheiten, qty_unit 0,001 → 1 USDT = 10^5
const U = 100_000;
const TICK = 10;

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
    decode: (): DecodedRfl => decodeRfl(buf),
  };
}

const url = (from: number, to: number, q = 'min=10000', tf = '1h', sym = 'BTCUSDT') =>
  `/api/v1/refills?sym=${sym}&tf=${tf}&from=${from}&to=${to}&${q}`;

interface Ep {
  t: number;
  side: 1 | 2;
  px: number;
  g: number;
  v0: number | null;
  v1: number | null;
  x10: number | null;
  flags: number;
  dur?: number;
}

async function insertEpisodes(eps: Ep[], symId = 1): Promise<void> {
  const cols = eps.map((e, i) => ({
    sym_id: symId,
    t0: new Date(e.t),
    side: e.side,
    px: e.px,
    rv: 1,
    t_last: new Date(e.t + (e.dur ?? 300)),
    n_trades: 1 + (i % 5),
    a_first: i,
    a_last: i,
    g: e.g,
    g_band: e.g,
    g_row: e.g,
    v0: e.v0,
    v1_1: e.v1,
    x10: e.x10,
    flags: e.flags,
    cls: 0,
  }));
  for (let i = 0; i < cols.length; i += 2000)
    await admin`INSERT INTO refill_episode ${admin(cols.slice(i, i + 2000))}`;
  // Tagestabelle der Kandidaten (R3b) für die berührten Tage neu ableiten – wie der Batch nach dem Schreiben
  for (const d of new Set(eps.map((e) => Math.floor(e.t / DAY) * DAY))) await derive(symId, d);
}

/** Ableitung eines Symbol-Tags (core candDeriveSql, wie apps/refill) in einer Transaktion. */
async function derive(symId: number, dayMs: number): Promise<void> {
  const day = new Date(dayMs).toISOString().slice(0, 10);
  await admin.begin(async (tx) => {
    for (const q of candDeriveSql(symId, day, 1)) await tx.unsafe(q);
  });
}

/** Deterministischer Zufall (Mulberry32). */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Zufällige Episoden über D0 (Columnstore) und D1: alle Regelzweige (Kennzeichen, NULL, V0 = 0, x10 um die
// Schwelle, N um den Anteil, G um die Schwelle)
const RANDOM: Ep[] = [];
{
  const r = rng(7);
  const flagsPool = [0, 0, 0, 0, 16, 32, 2048, 8192, 1, 2, 4, 8, 256, 512, 32768, 16 | 2048];
  const seen = new Set<string>();
  for (let i = 0; i < 3000; i++) {
    const day = i % 2 === 0 ? D0 : D1;
    const t = day + Math.floor(r() * (12 * H - 60_000)); // D1: nur vor 12 Uhr (danach Handfälle)
    const side = (r() < 0.5 ? 1 : 2) as 1 | 2;
    const px = 5_000_000 + Math.floor(r() * 100_000) * TICK; // 50 000 … 60 000 USDT
    const k = `${t}|${side}|${px}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const g = 1 + Math.floor(r() ** 2 * 40_000); // bis 40 BTC
    const v0 = r() < 0.05 ? null : r() < 0.3 ? 0 : Math.floor(r() * 30_000);
    const v1 = r() < 0.05 ? null : r() < 0.3 ? 0 : Math.floor(r() * 30_000);
    // x10: meist klein, jede vierte nahe der Grenze 50 Bp (±2 Ticks um x10 · Tick · 10 000 = 50 · P), die die
    // Ableitung und xbp=50 der Abfrage trennt
    const x10 =
      r() < 0.05
        ? null
        : r() < 0.25
          ? Math.round((px * 50) / 10_000 / TICK) + Math.floor(r() * 5) - 2
          : Math.floor(r() * 400);
    RANDOM.push({
      t,
      side,
      px,
      g,
      v0,
      v1,
      x10,
      flags: flagsPool[Math.floor(r() * flagsPool.length)]!,
    });
  }
}

// Handverlesene Episoden in D1, Stunde 12 (Seite, Mengen, Kennzeichen eindeutig)
const T12 = D1 + 12 * H;
const HAND: Ep[] = [
  // Bid-Stufe 55 000: G 3 BTC (165 000 USDT), V0 2, V1 4 → N = 3 − (2 − 4) = 5 BTC, x10 = 5 Ticks (≈ 0,09 Bp)
  { t: T12 + 1000, side: 1, px: 5_500_000, g: 3000, v0: 2000, v1: 4000, x10: 5, flags: 0 },
  // Ask-Stufe: N = 2 − (5 − 4) = 1 BTC = 50 % von G → mit npct=50 dabei, mit 51 nicht
  { t: T12 + 2000, side: 2, px: 5_500_100, g: 2000, v0: 5000, v1: 4000, x10: 0, flags: 2048 },
  // Stichprobe unter F mit sonst passenden Werten: nie
  { t: T12 + 3000, side: 1, px: 5_500_000, g: 3000, v0: 2000, v1: 4000, x10: 0, flags: 32768 },
  // Lücke (GAP_BOOK): nie
  { t: T12 + 4000, side: 1, px: 5_500_000, g: 3000, v0: 2000, v1: 4000, x10: 0, flags: 1 },
  // Durchbruch: x10 = 120 Ticks = 12 USDT ≈ 2,18 Bp ≥ 2 Bp → nicht bei xbp=2, aber bei xbp=3
  { t: T12 + 5000, side: 2, px: 5_500_000, g: 3000, v0: 2000, v1: 4000, x10: 120, flags: 0 },
  // V1 = 0 (Stufe weg): nie
  { t: T12 + 6000, side: 1, px: 5_500_000, g: 3000, v0: 2000, v1: 0, x10: 0, flags: 0 },
  // V0 = 0 (Stufe vorher nicht sichtbar): nur mit pre=0
  { t: T12 + 7000, side: 1, px: 5_500_000, g: 3000, v0: 0, v1: 1000, x10: 0, flags: 16 },
];

beforeAll(async () => {
  await dropAndCreateDatabase(adminCfg);
  admin = connect(adminCfg);
  await migrateUp(admin);
  await mirrorApiRole(admin, TEST_ROLE, apiPassword);
  await admin`INSERT INTO symbol (sym_id, name, price_unit, price_decimals, tick_ref_units, qty_unit,
                                  qty_decimals, data_from)
              VALUES (1, 'BTCUSDT', 0.01, 2, 10, 0.001, 3, '2026-01-01'),
                     (2, 'ETHUSDT', 0.001, 3, 10, 0.001, 3, '2026-01-01'),
                     (3, 'SOLUSDT', 0.001, 3, 10, 0.01, 2, '2026-01-01')`;
  const st = (d: number, state: string, f: number | null) => ({
    sym_id: 1,
    day: new Date(d).toISOString().slice(0, 10),
    rv: 1,
    state,
    f_usdt: f,
    min_notional: f === null ? null : f * U,
    written_to: state === 'none' ? null : new Date(d + DAY),
    n_episodes: 1,
    n_sampled: 0,
    finished_at: new Date(d + DAY + H),
    run_state: 'done',
  });
  await admin`INSERT INTO refill_status ${admin([st(D0, 'ok', 10_000), st(D1, 'ok', 10_000), st(D0 + 2 * DAY, 'none', null), st(D3, 'ok', 20_000), st(D5, 'tail_pending', 10_000), { ...st(E10, 'ok', 10_000), sym_id: 2 }, { ...st(E30, 'ok', 10_000), sym_id: 2 }])}`;
  await admin`INSERT INTO refill_gap (sym_id, from_ts, to_ts, reason, rv)
              VALUES (1, ${new Date(D1 + 3 * H)}, ${new Date(D1 + 3 * H + 30_000)}, 'book_invalid', 1),
                     (1, ${new Date(D5 + DAY - 30_000)}, ${new Date(D5 + DAY)}, 'tail_open', 1)`;
  // Tagesprofil D0 (fp_1d_b100, Zeilen 100 Ticks = 10 USDT): POC 55 000–55 010 → VAH = VAL = 55 005 für D1
  await admin`INSERT INTO fp_1d_b100 ${admin(
    [5_499_000, 5_500_000, 5_501_000].map((px) => ({
      sym_id: 1,
      ts: new Date(D0),
      px,
      buy_q: px === 5_500_000 ? 100_000 : 10,
      sell_q: px === 5_500_000 ? 100_000 : 10,
      buy_a: 1,
      sell_a: 1,
    })),
  )}`;
  await insertEpisodes([...RANDOM, ...HAND]);
  // Ausdünnung: Bar D1 + 20 h, je Seite 6 000 Kandidaten (G steigend) → 12 000 > REFILL_MAX_ROWS
  const thin: Ep[] = [];
  for (let i = 0; i < 6000; i++)
    for (const side of [1, 2] as const)
      thin.push({
        t: D1 + 20 * H + i * 500,
        side,
        px: 5_400_000 + side * TICK,
        g: 2000 + i,
        v0: 1000,
        v1: 1000,
        x10: 0,
        flags: 0,
      });
  await insertEpisodes(thin);
  // refill_hour: gespeicherte Zeilen je Stunde (Grenze); D3 mit zu vielen Zeilen (synthetisch)
  const hours: Record<string, unknown>[] = [];
  for (const d of [D0, D1, D3])
    for (let h = 0; h < 24; h++)
      for (const side of [1, 2])
        hours.push({
          sym_id: 1,
          day: new Date(d).toISOString().slice(0, 10),
          hour: h,
          side,
          rv: 1,
          n_all: 0,
          g_all: 0,
          n_stored: d === D3 ? 600_000 : d === D1 && h === 20 ? 6000 : 100,
          g_stored: 0,
          n_stored_invalid: 0,
          n_sampled: 0,
          n_trades: 0,
          q_trades: 0,
        });
  for (const d of [E10, E30])
    hours.push({
      sym_id: 2,
      day: new Date(d).toISOString().slice(0, 10),
      hour: 0,
      side: 1,
      rv: 1,
      n_all: 0,
      g_all: 0,
      n_stored: 10,
      g_stored: 0,
      n_stored_invalid: 0,
      n_sampled: 0,
      n_trades: 0,
      q_trades: 0,
    });
  await admin`INSERT INTO refill_hour ${admin(hours)}`;
  // ETH: je ein Kandidat an E10 und E30 (Ortsfilter-Grenze)
  for (const t of [E10 + H, E30 + H])
    await insertEpisodes(
      [{ t, side: 1, px: 2_000_000, g: 100_000, v0: 1000, v1: 1000, x10: 0, flags: 0 }],
      2,
    );
  // gespeicherte Tage ohne Episoden ableiten (Tageszeile n = 0), D3: synthetisch zu viele Kandidaten je Stunde
  for (const d of [D3, D5]) await derive(1, d);
  const ch: Record<string, unknown>[] = [];
  for (let h = 0; h < 24; h++)
    ch.push({
      sym_id: 1,
      day: new Date(D3).toISOString().slice(0, 10),
      hour: h,
      rv: 1,
      dv: RFL_CAND_DV,
      ub: 5,
      n: 90_000,
    });
  await admin`INSERT INTO refill_cand_hour ${admin(ch)}`;
  // Ortsfilter: 1-min-Bars für D0 (Vortag von D1: Hoch 56 000, Tief 54 000) und D1 bis Stunde 12
  const bars: Record<string, unknown>[] = [];
  for (let m = 0; m < 24 * 60 + 12 * 60 + 30; m++) {
    const t = D0 + m * 60_000;
    const hi = m === 100 ? 5_600_000 : m === 200 ? 5_400_000 + 1000 : 5_500_000 + 20_000;
    const lo = m === 200 ? 5_400_000 : 5_500_000 - 20_000;
    bars.push({
      sym_id: 1,
      ts: new Date(t),
      open_px: 5_500_000,
      high_px: hi,
      low_px: lo,
      close_px: 5_500_000,
      buy_q: 1,
      sell_q: 1,
      buy_a: 1,
      sell_a: 1,
      notional: 1,
      first_agg_id: m,
      last_agg_id: m,
      first_trade_ms: t,
      last_trade_ms: t,
      run_max: 0,
      run_min: 0,
      d_from_low: 0,
      d_from_high: 0,
      source: 1,
      check_state: 0,
    });
  }
  for (let i = 0; i < bars.length; i += 1000)
    await admin`INSERT INTO bar_1m ${admin(bars.slice(i, i + 1000))}`;
  // Columnstore für D0 (wie nach 4 Tagen im Betrieb)
  const chunks = await admin<{ c: string; s: Date }[]>`
    SELECT format('%I.%I', chunk_schema, chunk_name) AS c, range_start AS s FROM timescaledb_information.chunks
     WHERE hypertable_name IN ('refill_episode', 'refill_cand')`;
  for (const { c, s } of chunks)
    if (s.getTime() === D0) await admin.unsafe(`CALL convert_to_columnstore('${c}'::regclass)`);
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

const key = (t: number, side: number, px: number) => `${t}|${side}|${px}`;
const keysOf = (d: DecodedRfl) =>
  [...d.events.ts].map((t, i) => key(t, d.events.side[i]!, d.events.px[i]!)).sort();

describe('Tagestabelle der Kandidaten (R3b)', () => {
  const base = {
    symId: 1,
    days: [D0, D1, D3, D5].map((d) => d / DAY),
    tickUnits: TICK,
    unitsPerUsdt: U,
    maxRows: REFILL_MAX_ROWS,
    levels: null,
  };
  const tx = {
    rows: (t: string, p: unknown[] = []) => admin.unsafe(t, p as never[]).values(),
  } as never;
  const run = async (q: Parameters<typeof refillSql>[0]) => {
    const { text, params } = refillSql(q);
    const rows = await admin.unsafe(text, params as never[]).values();
    return rows.map((r) => JSON.stringify(r)).sort();
  };

  it('Abfrage über refill_cand = Abfrage über refill_episode (Kandidaten, Ausdünnung, Bar-Summen, Ortsfilter)', async () => {
    const cases = [
      {
        from: D0,
        to: D1 + 12 * H,
        tfSec: 300,
        minUsdt: 10_000,
        nPct: 50,
        xBp: 2,
        pre: true,
        v0MinUsdt: 0,
      },
      {
        from: D0,
        to: D1 + 12 * H,
        tfSec: 3600,
        minUsdt: 10_000,
        nPct: 0,
        xBp: 50,
        pre: false,
        v0MinUsdt: 0,
      },
      {
        from: D0,
        to: D1 + 12 * H,
        tfSec: 60,
        minUsdt: 100_000,
        nPct: 25,
        xBp: 5,
        pre: true,
        v0MinUsdt: 50_000,
      },
      {
        from: D0,
        to: D0 + 2 * DAY,
        tfSec: 86400,
        minUsdt: 160_000,
        nPct: 100,
        xBp: 1,
        pre: false,
        v0MinUsdt: 0,
      },
      // Ausdünnung (12 000 Kandidaten in einer Bar)
      {
        from: D1 + 20 * H,
        to: D1 + 21 * H,
        tfSec: 3600,
        minUsdt: 10_000,
        nPct: 50,
        xBp: 2,
        pre: true,
        v0MinUsdt: 0,
      },
    ];
    for (const c of cases) {
      const a = await run({ ...base, ...c, source: 'cand' });
      const b = await run({ ...base, ...c, source: 'episode' });
      expect(a.length).toBeGreaterThan(1);
      expect(a).toEqual(b);
    }
    const ex = await queryRefillExtremes(tx, 1, D1, D1 + DAY);
    const levels = {
      d0: D1 / DAY,
      pdh: [5_600_000],
      pdl: [5_400_000],
      vah: [5_500_500],
      val: [5_500_500],
      mFrom: D1,
      hi4: ex.hi4,
      lo4: ex.lo4,
    };
    const q = {
      ...base,
      from: D1,
      to: D1 + DAY,
      tfSec: 60,
      minUsdt: 10_000,
      nPct: 0,
      xBp: 50,
      pre: false,
      v0MinUsdt: 0,
      levels,
    };
    expect(await run({ ...q, source: 'cand' })).toEqual(await run({ ...q, source: 'episode' }));
    // Ortsfilter über mehrere Tage: Level nur für D1 (Index von D0 außerhalb der Felder → NULL, dort wirkt nur
    // das 4-h-Extrem), Kandidaten an D0 und D1
    const ex2 = await queryRefillExtremes(tx, 1, D0, D1 + DAY);
    const q2 = {
      ...q,
      from: D0,
      levels: { ...levels, mFrom: D0, hi4: ex2.hi4, lo4: ex2.lo4 },
    };
    const a2 = await run({ ...q2, source: 'cand' });
    expect(a2).toEqual(await run({ ...q2, source: 'episode' }));
    const evDays = new Set(
      a2
        .map((r) => JSON.parse(r) as unknown[])
        .filter((r) => r[0] === 'e')
        .map((r) => Math.floor(Number(r[1]) / DAY)),
    );
    expect([...evDays].sort()).toEqual([D0 / DAY, D1 / DAY]);
    // x10 an der Grenze 50 Bp: Episoden mit x10 · Tick · 10 000 = 50 · P gehören nicht dazu, eine darunter schon
    const edge = RANDOM.filter(
      (e) => e.x10 !== null && Math.abs(e.x10 * TICK * 10_000 - 50 * e.px) <= 2 * TICK * 10_000,
    );
    expect(edge.length).toBeGreaterThan(50);
  });

  it('4-h-Extrem in JS = Fensterfunktion RANGE 4 h … 1 min PRECEDING über bar_1m', async () => {
    const ex = await queryRefillExtremes(tx, 1, D0 + 2 * H, D1 + 13 * H);
    const rows = await admin.unsafe(
      `SELECT (extract(epoch FROM ts)::int8 * 1000) AS t, max(high_px) OVER w AS h, min(low_px) OVER w AS l
         FROM bar_1m WHERE sym_id = 1 AND ts >= $1 AND ts < $2
       WINDOW w AS (ORDER BY ts RANGE BETWEEN '4 hours'::interval PRECEDING AND '1 minute'::interval PRECEDING)`,
      [new Date(D0 - 2 * H), new Date(D1 + 13 * H)],
    );
    let n = 0;
    for (const r of rows) {
      const t = Number(r.t);
      if (t < D0 + 2 * H) continue;
      const k = (t - (D0 + 2 * H)) / 60_000;
      expect([ex.hi4[k], ex.lo4[k]]).toEqual([r.h, r.l]);
      n++;
    }
    expect(n).toBeGreaterThan(1000);
    // Minuten ohne Bar (nach 12:30 an D1): null
    expect(ex.hi4[ex.hi4.length - 1]).toBeNull();
  });

  it('Ableitung: nur mögliche Kandidaten, Größenklasse, Stundenzähler, wiederholbar', async () => {
    const day = new Date(D0).toISOString().slice(0, 10);
    const [x] = await admin`
      SELECT (SELECT count(*)::int FROM refill_cand WHERE sym_id = 1 AND t0 >= ${new Date(D0)} AND t0 < ${new Date(D1)}) AS c,
             (SELECT sum(n)::int FROM refill_cand_hour WHERE sym_id = 1 AND day = ${day}::date) AS h,
             (SELECT n FROM refill_cand_day WHERE sym_id = 1 AND day = ${day}::date AND dv = ${RFL_CAND_DV}) AS d`;
    const want = RANDOM.filter(
      (e) =>
        e.t < D1 &&
        isRefillCandidate(e, { minUsdt: 0, nPct: 0, xBp: 50, pre: false, v0MinUsdt: 0 }, TICK, U),
    ).length;
    expect(x).toEqual({ c: want, h: want, d: want });
    // Größenklasse = ⌊log2(G·P / 10 000 USDT)⌋
    const rows = await admin<{ g: string; px: number; ub: number }[]>`
      SELECT g, px, ub FROM refill_cand WHERE sym_id = 1 AND t0 >= ${new Date(D0)} AND t0 < ${new Date(D1)} LIMIT 300`;
    for (const r of rows) expect(r.ub).toBe(rflSizeClass((Number(r.g) * r.px) / U));
    // erneut ableiten (auch im Columnstore, D0): gleiches Ergebnis
    await derive(1, D0);
    const [y] = await admin`
      SELECT count(*)::int AS c FROM refill_cand WHERE sym_id = 1 AND t0 >= ${new Date(D0)} AND t0 < ${new Date(D1)}`;
    expect(y!.c).toBe(want);
  });

  it('nicht (oder nicht für diesen Lauf) abgeleiteter Tag erscheint als „nicht berechnet"', async () => {
    const D7 = D0 + 7 * DAY;
    const day = new Date(D7).toISOString().slice(0, 10);
    await admin`INSERT INTO refill_status (sym_id, day, rv, state, f_usdt, written_to, finished_at, run_state)
                VALUES (1, ${day}::date, 1, 'ok', 10000, ${new Date(D7 + DAY)}, ${new Date(D7 + DAY + H)}, 'done')`;
    await insertEpisodes([
      { t: D7 + H, side: 1, px: 5_500_000, g: 3000, v0: 2000, v1: 4000, x10: 0, flags: 0 },
    ]);
    const ok = (await get(url(D7, D7 + DAY, 'min=10000'))).decode();
    expect(ok.meta.coverage).toEqual([{ from: D7, to: D7 + DAY, status: 'ok', reason: null }]);
    expect(ok.events.ts.length).toBe(1);
    // Wiederholung des Tages ohne neue Ableitung (anderes Laufende): bis zur Ableitung „nicht berechnet"
    await admin`UPDATE refill_status SET finished_at = finished_at + interval '1 hour' WHERE sym_id = 1 AND day = ${day}::date`;
    const stale = (await get(url(D7, D7 + DAY, 'min=10001'))).decode();
    expect(stale.meta.coverage).toEqual([
      { from: D7, to: D7 + DAY, status: 'none', reason: 'not_computed' },
    ]);
    expect(stale.events.ts.length).toBe(0);
    // Mischbereich (M1): gespeicherter Nachbartag D5 mit einem Kandidaten + D7 mit noch vorhandenen Altzeilen der
    // alten Ableitung → nur D5 erscheint (Marker, Bar-Summen, total)
    await insertEpisodes([
      { t: D5 + H, side: 2, px: 5_500_000, g: 3000, v0: 2000, v1: 4000, x10: 0, flags: 0 },
    ]);
    const [old] = await admin`SELECT count(*)::int AS n FROM refill_cand
                                WHERE sym_id = 1 AND t0 >= ${new Date(D7)} AND t0 < ${new Date(D7 + DAY)}`;
    expect(old!.n).toBe(1);
    const mixed = (await get(url(D5, D7 + DAY, 'min=10000'))).decode();
    expect([...mixed.events.ts]).toEqual([D5 + H]);
    expect(mixed.meta.total).toBe(1);
    expect([...mixed.bars.bar].map((b) => b * 1000)).toEqual([D5 + H]);
    // D6 (keine Zeile) und D7 (nicht abgeleitet) bilden einen Abschnitt „nicht berechnet"
    expect(mixed.meta.coverage.find((c) => c.from <= D7 && c.to >= D7 + DAY)).toMatchObject({
      status: 'none',
      reason: 'not_computed',
    });
    // geänderte Einheiten des Symbols (tick_ref_units): Tage gelten bis zur neuen Ableitung als nicht abgeleitet
    await admin`UPDATE symbol SET tick_ref_units = 5 WHERE sym_id = 1`;
    try {
      const [u] = await admin`
        SELECT count(*)::int AS n FROM refill_cand_day c JOIN symbol y USING (sym_id)
         WHERE c.sym_id = 1 AND c.tick_ref = y.tick_ref_units`;
      expect(u!.n).toBe(0);
    } finally {
      await admin`UPDATE symbol SET tick_ref_units = 10 WHERE sym_id = 1`;
    }
    await derive(1, D7);
    const again = (await get(url(D7, D7 + DAY, 'min=10002'))).decode();
    expect(again.events.ts.length).toBe(1);
  });

  it('Neuableitung entfernt Zeilen älterer Ableitungsversionen des Tages', async () => {
    const day = new Date(D1).toISOString().slice(0, 10);
    await admin.unsafe(
      `INSERT INTO refill_cand SELECT sym_id, t0, side, px, rv, dv + 100, ub, dur, g, v0, v1, x10, n_trades, flags
         FROM refill_cand WHERE sym_id = 1 AND t0 >= $1 AND t0 < $2 LIMIT 10`,
      [new Date(D1), new Date(D1 + DAY)],
    );
    await admin`INSERT INTO refill_cand_day (sym_id, day, rv, dv, n, src_finished, tick_ref, units)
                VALUES (1, ${day}::date, 1, ${RFL_CAND_DV + 100}, 10, NULL, 10, 0.00001)`;
    await derive(1, D1);
    const [x] = await admin`
      SELECT (SELECT count(*)::int FROM refill_cand WHERE sym_id = 1 AND dv <> ${RFL_CAND_DV}) AS c,
             (SELECT count(*)::int FROM refill_cand_day WHERE sym_id = 1 AND dv <> ${RFL_CAND_DV}) AS d`;
    expect(x).toEqual({ c: 0, d: 0 });
  });
});

describe('GET /api/v1/refills', () => {
  it('SQL-Regel = Referenz isRefillCandidate (zufällige Episoden, Columnstore und Zeilenspeicher)', async () => {
    for (const q of [
      { minUsdt: 10_000, nPct: 50, xBp: 2, pre: true, v0MinUsdt: 0 },
      { minUsdt: 50_000, nPct: 0, xBp: 5, pre: false, v0MinUsdt: 0 },
      { minUsdt: 10_000, nPct: 100, xBp: 1, pre: true, v0MinUsdt: 0 },
      { minUsdt: 200_000, nPct: 25, xBp: 50, pre: false, v0MinUsdt: 0 },
      { minUsdt: 10_000, nPct: 0, xBp: 10, pre: false, v0MinUsdt: 50_000 },
      { minUsdt: 10_000, nPct: 50, xBp: 5, pre: true, v0MinUsdt: 250_000 },
    ]) {
      const r = await get(
        url(
          D0,
          D1 + 12 * H,
          `min=${q.minUsdt}&npct=${q.nPct}&xbp=${q.xBp}&pre=${q.pre ? 1 : 0}` +
            (q.v0MinUsdt ? `&v0min=${q.v0MinUsdt}` : ''),
        ),
      );
      expect(r.res.status).toBe(200);
      const d = r.decode();
      const want = RANDOM.filter(
        (e) => e.t < D1 + 12 * H && isRefillCandidate({ ...e }, q, TICK, U),
      ).map((e) => key(e.t, e.side, e.px));
      expect(want.length).toBeGreaterThan(20);
      expect(keysOf(d)).toEqual(want.sort());
      expect(d.meta.total).toBe(want.length);
      expect(d.meta.k).toBeNull();
      expect(d.meta.rule).toBe(RFL_RULE);
      expect(d.meta.provisional).toBe(true);
      expect(d.meta.pre).toBe(q.pre);
      expect(d.meta.v0MinUsdt).toBe(q.v0MinUsdt);
    }
  });

  it('Zeitrahmen 5m, 4h, 1d über denselben Tag: dieselben Kandidaten, Bars richtig zugeordnet', async () => {
    const out = [];
    for (const tf of ['5m', '4h', '1d']) {
      const d = (await get(url(D0, D1, 'min=10000&npct=25', tf))).decode();
      const tfMs = d.meta.tfSec * 1000;
      for (let i = 0; i < d.events.ts.length; i++)
        expect(d.events.bar[i]! * 1000).toBe(d.events.ts[i]! - (d.events.ts[i]! % tfMs));
      const sumC = [...d.bars.bidC, ...d.bars.askC].reduce((a, c) => a + c, 0);
      expect(sumC).toBe(d.meta.total);
      out.push({ keys: keysOf(d), n: d.bars.bar.length });
    }
    expect(out[0]!.keys.length).toBeGreaterThan(20);
    expect(out[1]!.keys).toEqual(out[0]!.keys);
    expect(out[2]!.keys).toEqual(out[0]!.keys);
    expect(out[1]!.n).toBeLessThanOrEqual(6);
    expect(out[2]!.n).toBe(1);
  });

  it('Seite, Mengen, Nachschub; Stichprobe unter F, Lücke, V1 = 0 nie; Parameter wirken', async () => {
    const at = (q: string) => get(url(T12, T12 + H, q));
    const d = (await at('min=10000')).decode();
    expect([...d.events.ts]).toEqual([T12 + 1000, T12 + 2000]);
    expect(d.header.side).toEqual({ '1': 'bid', '2': 'ask' });
    expect([...d.events.side]).toEqual([1, 2]);
    expect([...d.events.g]).toEqual([3000, 2000]);
    expect([...d.events.v0]).toEqual([2000, 5000]);
    expect([...d.events.v1]).toEqual([4000, 4000]);
    expect([...d.events.nq]).toEqual([5000, 1000]);
    expect(d.events.usdt[0]).toBeCloseTo(165_000, 6);
    expect([...d.events.flags]).toEqual([0, 2048]);
    expect([...d.events.dur]).toEqual([300, 300]);
    expect([...d.events.x10]).toEqual([5, 0]);
    // Anteil 51 %: die Ask-Stufe (N = 50 % von G) fällt heraus
    expect([...(await at('min=10000&npct=51')).decode().events.ts]).toEqual([T12 + 1000]);
    // Durchbruchsgrenze 3 Bp: die Episode mit x10 ≈ 2,18 Bp kommt hinzu
    expect([...(await at('min=10000&xbp=3')).decode().events.ts]).toEqual([
      T12 + 1000,
      T12 + 2000,
      T12 + 5000,
    ]);
    // ohne „vorher sichtbar": V0 = 0 dazu (Kennzeichen V0_NULL bleibt erhalten)
    const p = (await at('min=10000&pre=0')).decode();
    expect([...p.events.ts]).toEqual([T12 + 1000, T12 + 2000, T12 + 7000]);
    expect(p.events.flags[2]).toBe(16);
    // Schwelle 120 000 USDT: nur die 165 000-USDT-Episode
    expect([...(await at('min=120000')).decode().events.ts]).toEqual([T12 + 1000]);
  });

  it('Ausdünnung je (Bar, Seite) auf die k größten, Bar-Summen über alle Kandidaten', async () => {
    const d = (await get(url(D1 + 20 * H, D1 + 21 * H))).decode();
    const k = refillThinK([6000, 6000], REFILL_MAX_ROWS);
    expect(k).toBe(5000);
    expect(d.meta.k).toBe(k);
    expect(d.meta.total).toBe(12_000);
    expect(d.events.ts.length).toBe(10_000);
    expect(d.meta.omitted).toBe(2000);
    // die größten bleiben: G ≥ 2000 + 1000
    expect(Math.min(...d.events.g)).toBe(3000);
    expect(d.bars.bar.length).toBe(1);
    expect(d.bars.bidC[0]).toBe(6000);
    expect(d.bars.askC[0]).toBe(6000);
    // Σ G · P (USDT) der Bid-Seite über alle 6 000: Σ (2000 + i) · 5 400 010 / 10^5
    const sumG = (6000 * 2000 + (5999 * 6000) / 2) * 5_400_010;
    expect(d.bars.bidG[0]).toBeCloseTo(sumG / U, 3);
    // N = G (V0 = V1): ΣN = ΣG
    expect(d.bars.bidN[0]).toBeCloseTo(sumG / U, 3);
  });

  it('Abdeckung: not_computed, gap, pending; final nur aus ok-Tagen; 304', async () => {
    const d = (await get(url(D1, D0 + 3 * DAY))).decode();
    expect(d.meta.coverage).toEqual([
      { from: D1, to: D1 + 3 * H, status: 'ok', reason: null },
      { from: D1 + 3 * H, to: D1 + 3 * H + 30_000, status: 'none', reason: 'gap' },
      { from: D1 + 3 * H + 30_000, to: D0 + 2 * DAY, status: 'ok', reason: null },
      { from: D0 + 2 * DAY, to: D0 + 3 * DAY, status: 'none', reason: 'not_computed' },
    ]);
    expect(d.meta.final).toBe(false);
    const f = await get(url(D0, D1));
    expect(f.decode().meta.final).toBe(true);
    expect(f.res.headers.get('cache-control')).toBe('public, max-age=604800');
    const etag = f.res.headers.get('etag')!;
    expect((await get(url(D0, D1), { headers: { 'if-none-match': etag } })).res.status).toBe(304);
    // laufender Tag: pending, nie final
    const now = Date.now();
    const h0 = now - (now % H);
    const p = (await get(url(h0 - H, h0 + H))).decode();
    expect(p.meta.coverage.some((c) => c.reason === 'pending')).toBe(true);
    expect(p.meta.final).toBe(false);
  });

  it('F der gespeicherten Tage ist die Untergrenze der Schwelle (darunter nichts gespeichert)', async () => {
    const d = (await get(url(D3, D3 + H, 'min=10000'))).decode();
    expect(d.meta.storedMinUsdt).toBe(20_000);
    expect(d.meta.minUsdt).toBe(20_000);
  });

  it('zu viele gespeicherte Zeilen → 422 mit suggestTo (an tf ausgerichtet)', async () => {
    const r = await get(url(D3, D3 + DAY, 'min=10000', '1h'));
    expect(r.res.status).toBe(422);
    const j = r.json();
    expect(j.reason).toBe('source_rows_exceeded');
    expect(j.limit).toBe(REFILL_MAX_SOURCE_ROWS);
    // 90 000 je Stunde: 2 Stunden passen in 200 000
    expect(j.suggestTo).toBe(D3 + 2 * H);
    expect(r.res.headers.get('cache-control')).toBe('no-store');
  });

  it('Ortsfilter levels: nur nahe Vortageshoch/-tief oder am 4-h-Extrem', async () => {
    const t = D1 + 12 * H + 10 * 60_000;
    await insertEpisodes([
      // am Vortageshoch 56 000 (Ask): dabei
      { t, side: 2, px: 5_600_000 + 100, g: 3000, v0: 2000, v1: 2000, x10: 0, flags: 0 },
      // mitten im Bereich (55 500): nicht
      { t: t + 1, side: 1, px: 5_550_000, g: 3000, v0: 2000, v1: 2000, x10: 0, flags: 0 },
      // Bid am 4-h-Tief der Vorminuten (54 800 = 55 000 − 200): dabei
      { t: t + 2, side: 1, px: 5_480_000, g: 3000, v0: 2000, v1: 2000, x10: 0, flags: 0 },
    ]);
    const all = (await get(url(t - 60_000, t + 60_000, 'min=10000', '1m'))).decode();
    expect(all.events.ts.length).toBe(3);
    const lv = (await get(url(t - 60_000, t + 60_000, 'min=10000&loc=levels', '1m'))).decode();
    expect(lv.meta.loc).toBe('levels');
    expect(lv.meta.locMissingDays).toBe(0);
    expect([...lv.events.ts]).toEqual([t, t + 2]);
  });

  it('Ortsfilter: VAH/VAL des Vortags, falsche Seite am 4-h-Extrem, UTC-Tagesgrenze, Tage ohne Vortagesdaten', async () => {
    const t = D1 + 12 * H + 20 * 60_000;
    const late = D1 + DAY - 400; // 23:59:59,600 gehört zu D1 (Level aus D0), nicht zu D2
    await insertEpisodes([
      // Bid an VAL/VAH 55 005 (Profil von D0): dabei
      { t, side: 1, px: 5_500_500, g: 3000, v0: 2000, v1: 2000, x10: 0, flags: 0 },
      // Bid am 4-h-HOCH 55 200 (falsche Seite – Bid zählt nur am Tief): nicht
      { t: t + 1, side: 1, px: 5_520_000, g: 3000, v0: 2000, v1: 2000, x10: 0, flags: 0 },
      // Ask am 4-h-TIEF 54 800 (falsche Seite): nicht
      { t: t + 2, side: 2, px: 5_480_000, g: 3000, v0: 2000, v1: 2000, x10: 0, flags: 0 },
      // Ask am Vortageshoch von D1 (56 000 aus D0) um 23:59:59,6: dabei
      { t: late, side: 2, px: 5_600_100, g: 3000, v0: 2000, v1: 2000, x10: 0, flags: 0 },
    ]);
    const a = (await get(url(t - 60_000, t + 60_000, 'min=10000&loc=levels', '1m'))).decode();
    expect([...a.events.ts]).toEqual([t]);
    const b = (await get(url(late - 59_600, late + 400, 'min=10000&loc=levels', '1m'))).decode();
    expect([...b.events.ts]).toEqual([late]);
    // D0 hat keinen Vortag in bar_1m/fp_1d_b100: gemeldet statt still
    const c = (await get(url(D0, D0 + H, 'min=10000&loc=levels', '1h'))).decode();
    expect(c.meta.locMissingDays).toBe(1);
  });

  it('Ortsfilter: harte Obergrenze über die gespeicherten Tage (422 loc_span_exceeded mit suggestTo)', async () => {
    const r = await get(url(D0, D0 + 40 * DAY, 'min=10000&loc=levels', '1d', 'ETHUSDT'));
    expect(r.res.status).toBe(422);
    const j = r.json();
    expect(j.reason).toBe('loc_span_exceeded');
    expect(j.days).toBe(21);
    expect(j.suggestTo).toBe(E10 + 14 * DAY);
    // ohne Ortsfilter kein Problem; mit kurzem Bereich auch nicht
    expect((await get(url(D0, D0 + 40 * DAY, 'min=10000', '1d', 'ETHUSDT'))).res.status).toBe(200);
    expect(
      (await get(url(E10, E10 + 14 * DAY, 'min=10000&loc=levels', '1d', 'ETHUSDT'))).res.status,
    ).toBe(200);
  });

  it('tail_pending mit tail_open-Lücke: gespeichert, Schwanz als Lücke, nicht final', async () => {
    const d = (await get(url(D5, D5 + DAY, 'min=10000', '1h'))).decode();
    expect(d.meta.coverage).toEqual([
      { from: D5, to: D5 + DAY - 30_000, status: 'ok', reason: null },
      { from: D5 + DAY - 30_000, to: D5 + DAY, status: 'none', reason: 'gap' },
    ]);
    expect(d.meta.final).toBe(false);
  });

  it('Parameter und Grenzen', async () => {
    expect((await get(url(D0, D1, 'min=9999'))).res.status).toBe(400);
    expect((await get(url(D0, D1, 'min=10000&npct=501'))).res.status).toBe(400);
    expect((await get(url(D0, D1, 'min=10000&xbp=0'))).res.status).toBe(400);
    expect((await get(url(D0, D1, 'min=10000&loc=pdh'))).res.status).toBe(400);
    expect((await get(url(D0, D1, 'min=10000&x=1'))).res.status).toBe(400);
    expect((await get(url(D0, D1, 'min=10000&v0min=-1'))).res.status).toBe(400);
    expect((await get(url(D0, D0 + 3000 * 60_000, 'min=10000', '1m'))).res.status).toBe(400);
    expect((await get(url(D0 + 1, D1))).res.status).toBe(400);
    expect((await get(url(D0, D1, 'min=10000', '1h', 'XRPUSDT'))).res.status).toBe(404);
  });

  it('/symbols kündigt die Ebene an', async () => {
    const j = (await get('/api/v1/symbols')).json() as {
      limits: { refills: { maxRows: number; rule: string; provisional: boolean } };
      symbols: { name: string; refills: { available: boolean; days: number } | null }[];
    };
    expect(j.limits.refills.maxRows).toBe(REFILL_MAX_ROWS);
    expect(j.limits.refills.rule).toBe(RFL_RULE);
    expect(j.limits.refills.provisional).toBe(true);
    const btc = j.symbols.find((s) => s.name === 'BTCUSDT')!;
    expect(btc.refills).toEqual({ available: true, days: 5, from: D0, to: D0 + 8 * DAY });
    const eth = j.symbols.find((s) => s.name === 'ETHUSDT')!;
    expect(eth.refills).toEqual({ available: true, days: 2, from: E10, to: E30 + DAY });
    const sol = j.symbols.find((s) => s.name === 'SOLUSDT')!;
    expect(sol.refills).toEqual({ available: false, days: 0, from: null, to: null });
  });
});
