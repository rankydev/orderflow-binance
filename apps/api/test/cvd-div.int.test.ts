// Integrationstests von GET /api/v1/cvd-div (CVD-Divergenz, Regel cvd-div-1) gegen "<OF_DB_NAME>_test_api_cvddiv"
// (eigene Testdatenbank, Rolle als Spiegel von of_api). Beweist:
//  - of_api genügt (bar_1m, fp_1d_b100, data_day);
//  - Ergebnis = reiner Kern auf denselben Kerzen und Levels (Referenzrechnung im Test);
//  - Ausschnitt-Unabhängigkeit: verschiedene Ausschnitte → für jeden gemeinsamen Tag identische Marker samt Endzustand;
//  - Zwischenspeicher je unveränderlichem Tag (zweiter Ausschnitt ohne Datenbanklesen), ETag/304;
//  - Lücken (fehlende Minuten) als „keine Aussage", nicht finaler laufender Tag;
//  - Parameterprüfung; /symbols kündigt die Ebene an (limits.cvdDiv);
//  - Laufzeit (warm/kalt) wird gemessen und ausgegeben.
import { parseConfig, type DbConfig } from '@orderflow/core';
import {
  divergenceDays,
  dayLevelsFromPrev,
  DIV_RULE_VERSION,
  type DayLevels,
  type DivCandle,
} from '@orderflow/core/cvd-div';
import { connect, dropAndCreateDatabase, migrateUp, type Sql } from '@orderflow/db';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseApiConfig, type ApiConfig } from '../src/config.ts';
import { startApi, type RunningApi } from '../src/main.ts';
import {
  cvdDivDayCacheSize,
  cvdDivParams,
  type CvdDivBody,
  type CvdDivMarkerOut,
} from '../src/routes/cvd-div.ts';
import { mirrorApiRole } from './api-role.ts';

const base = parseConfig(process.env).db;
const testDb = `${base.database}_test_api_cvddiv`;
const adminCfg: DbConfig = { ...base, database: testDb };
const TEST_ROLE = 'of_api_test_cvddiv';
const apiPassword = randomBytes(18).toString('hex');

const DAY = 86_400_000;
const MIN = 60_000;
/** erster Tag mit Daten (nur Vortag für Level/Vorlauf), dann vier finale Tage und ein laufender Tag */
const F = 20_700;
const LAST_FINAL = F + 4;
const OPEN = F + 5;
/** Lücke am Tag F + 2: 13:00 … 13:20 */
const GAP_FROM = (F + 2) * DAY + 13 * 60 * MIN;
const GAP_TO = GAP_FROM + 20 * MIN;
/** laufender Tag: Daten bis 10:00 */
const OPEN_UNTIL = OPEN * DAY + 10 * 60 * MIN;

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
  const t0 = performance.now();
  const res = await fetch(api.url + path, init);
  const text = await res.text();
  return { res, text, ms: performance.now() - t0, json: () => JSON.parse(text) as CvdDivBody };
}

const url = (d0: number, d1: number, extra = '') =>
  `/api/v1/cvd-div?sym=BTCUSDT&from=${d0 * DAY}&to=${(d1 + 1) * DAY}${extra}`;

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

/** Kerzen: schwankend um 50 000 USDT (Rückkehr zur Mitte), damit Vortagesextreme öfter erneut getestet werden. */
const CANDLES: DivCandle[] = (() => {
  const r = rng(11);
  const out: DivCandle[] = [];
  let px = 5_000_000;
  for (let t = F * DAY; t < OPEN_UNTIL; t += MIN) {
    if (t >= GAP_FROM && t < GAP_TO) continue;
    px += Math.round((r() - 0.5) * 3_000 + (5_000_000 - px) * 0.004);
    const rngPx = 500 + Math.round(r() * 3_000);
    const h = px + Math.round(r() * rngPx);
    out.push({
      t,
      h,
      l: h - rngPx,
      c: Math.max(h - rngPx, Math.min(h, px)),
      buy: Math.round(r() * 20_000),
      sell: Math.round(r() * 20_000),
    });
  }
  return out;
})();

/** Tagesprofil (fp_1d_b100) je Tag: Volumen je 10-USDT-Zeile aus den Kerzen (Schlusskurs). */
const PROFILES = new Map<number, { px: number[]; buy: number[]; sell: number[] }>();
for (const c of CANDLES) {
  const d = Math.floor(c.t / DAY);
  let p = PROFILES.get(d);
  if (!p) PROFILES.set(d, (p = { px: [], buy: [], sell: [] }));
  const row = Math.floor(c.c / 1000) * 1000;
  const i = p.px.indexOf(row);
  if (i < 0) {
    p.px.push(row);
    p.buy.push(c.buy);
    p.sell.push(c.sell);
  } else {
    p.buy[i]! += c.buy;
    p.sell[i]! += c.sell;
  }
}
for (const p of PROFILES.values()) {
  const o = p.px.map((x, i) => [x, p.buy[i]!, p.sell[i]!] as const).sort((a, b) => a[0] - b[0]);
  p.px = o.map((x) => x[0]);
  p.buy = o.map((x) => x[1]);
  p.sell = o.map((x) => x[2]);
}

/** Referenz: reiner Kern, Level wie die API (Vortag: Hoch/Tief der Kerzen, Profil über vpLevelPrices). */
function reference(d: number, q = 5, ext = false): CvdDivMarkerOut[] {
  const prev = CANDLES.filter((c) => Math.floor(c.t / DAY) === d - 1);
  const p = PROFILES.get(d - 1);
  const lv: DayLevels | null = prev.length
    ? dayLevelsFromPrev(d, prev, p ? { rowPx: 1000, ...p } : null)
    : null;
  const r = divergenceDays(cvdDivParams(q, ext), CANDLES, (x) => (x === d ? lv : null), d, d);
  return r.markers.map((m) => ({
    day: d,
    kind: m.kind,
    side: m.side,
    level: m.level,
    band: m.band,
    t1: m.e1,
    p1: m.p1,
    start2: m.start2,
    t2: m.e2,
    p2: m.p2,
    dC: m.dC,
    vol: m.vol,
    r: m.r,
    c0: m.c0,
    x: m.x,
    state: m.state,
    tProv: m.tProv,
    tDecided: m.tDecided,
    reason: m.reason,
  }));
}

beforeAll(async () => {
  await dropAndCreateDatabase(adminCfg);
  admin = connect(adminCfg);
  await migrateUp(admin);
  await mirrorApiRole(admin, TEST_ROLE, apiPassword);
  await admin`INSERT INTO symbol (sym_id, name, price_unit, price_decimals, tick_ref_units, qty_unit,
                                  qty_decimals, data_from)
              VALUES (1, 'BTCUSDT', 0.01, 2, 10, 0.001, 3, '2026-01-01')`;
  const iso = (ms: number) => new Date(ms).toISOString();
  const rows = CANDLES.map((c, i) => ({
    sym_id: 1,
    ts: iso(c.t),
    open_px: c.c,
    high_px: c.h,
    low_px: c.l,
    close_px: c.c,
    buy_q: c.buy,
    sell_q: c.sell,
    buy_a: 1,
    sell_a: 1,
    notional: String(c.c * (c.buy + c.sell)),
    first_agg_id: i * 2,
    last_agg_id: i * 2 + 1,
    first_trade_ms: c.t,
    last_trade_ms: c.t + 59_000,
    run_max: 0,
    run_min: 0,
    d_from_low: 0,
    d_from_high: 0,
    source: 3,
    check_state: 1,
  }));
  for (let i = 0; i < rows.length; i += 5000)
    await admin.unsafe(
      `INSERT INTO bar_1m SELECT * FROM json_populate_recordset(NULL::bar_1m, ($1::text)::json)`,
      [JSON.stringify(rows.slice(i, i + 5000))],
    );
  for (const [d, p] of PROFILES)
    await admin`INSERT INTO fp_1d_b100 ${admin(
      p.px.map((px, i) => ({
        sym_id: 1,
        ts: new Date(d * DAY),
        px,
        buy_q: p.buy[i]!,
        sell_q: p.sell[i]!,
        buy_a: 1,
        sell_a: 1,
      })),
    )}`;
  for (let d = F; d <= OPEN; d++) {
    const state = d === OPEN ? 'provisional' : 'final_ok';
    await admin`INSERT INTO data_day (sym_id, day, state, version, source, edge_pending, edge_first_pending,
                                      edge_last_pending, min_exact, min_shift, min_mismatch, min_missing, min_gap, rows)
                VALUES (1, ${iso(d * DAY).slice(0, 10)}::date, ${state}, 1, 'vision', false, false, false,
                        1440, 0, 0, 0, 0, 1440)`;
  }
  api = await startApi(apiCfg(), { logger: false });
}, 120_000);

afterAll(async () => {
  await api?.close();
  await admin?.end();
});

describe('GET /api/v1/cvd-div', () => {
  it('liefert Regelversion, Prüfsumme und dieselben Marker wie der reine Kern (Referenz)', async () => {
    // [F + 1, F + 3]: Vortag, Tage und Folgetag (F + 4) final → Antwort final
    const r = await get(url(F + 1, F + 3));
    expect(r.res.status).toBe(200);
    const b = r.json();
    expect(b).toMatchObject({
      kind: 'cvd-div',
      sym: 'BTCUSDT',
      rule: DIV_RULE_VERSION,
      params: { q: 5, ext: false, frozen: true },
      final: true,
    });
    expect(b.constantsSha256).toBe(
      '5a34ca4e45490fce999e7573b3cb3006b218dce2a7e916292c5bfe60f3d07ff9',
    );
    const want = [F + 1, F + 2, F + 3].flatMap((d) => reference(d));
    expect(b.markers).toEqual(want);
    expect(b.days.map((d) => [d.day, d.data, d.final, d.levels !== null])).toEqual([
      [F + 1, true, true, true],
      [F + 2, true, true, true],
      [F + 3, true, true, true],
    ]);
    // genug Fälle, damit die Gleichheit etwas beweist (Schwelle 3 %, alle Level-Gruppen)
    const many = (await get(url(F + 1, LAST_FINAL, '&q=3&ext=1'))).json();
    expect(many.markers).toEqual(
      [F + 1, F + 2, F + 3, F + 4].flatMap((d) => reference(d, 3, true)),
    );
    expect(many.markers.length).toBeGreaterThan(0);
  });

  it('Ausschnitt-Unabhängigkeit: jeder gemeinsame Tag liefert identische Marker samt Endzustand', async () => {
    const wide = (await get(url(F + 1, LAST_FINAL, '&q=3&ext=1'))).json();
    for (const [a, z] of [
      [F + 2, F + 2],
      [F + 2, F + 3],
      [F + 3, OPEN],
      [F + 1, F + 1],
    ] as const) {
      const part = (await get(url(a, z, '&q=3&ext=1'))).json();
      for (let d = a; d <= Math.min(z, LAST_FINAL); d++)
        expect(part.markers.filter((m) => m.day === d)).toEqual(
          wide.markers.filter((m) => m.day === d),
        );
    }
  });

  it('Zwischenspeicher je unveränderlichem Tag: anderer Ausschnitt ohne Datenbanklesen; ETag/304', async () => {
    const first = await get(url(F + 1, F + 3, '&q=8'));
    expect(first.res.headers.get('x-cache')).toBe('miss');
    expect(cvdDivDayCacheSize(api.deps)).toBeGreaterThan(0);
    // Teilausschnitt mit denselben Parametern: Tage aus dem Zwischenspeicher → kein DB-Lesen (kein Server-Timing)
    const sub = await get(url(F + 2, F + 3, '&q=8'));
    expect(sub.res.headers.get('x-cache')).toBe('miss');
    expect(sub.res.headers.get('server-timing')).toBeNull();
    expect(sub.json().markers).toEqual(
      first.json().markers.filter((m) => m.day >= F + 2 && m.day <= F + 3),
    );
    const etag = first.res.headers.get('etag')!;
    const again = await fetch(api.url + url(F + 1, F + 3, '&q=8'), {
      headers: { 'If-None-Match': etag },
    });
    expect(again.status).toBe(304);
    expect(first.res.headers.get('cache-control')).toContain('max-age');
  });

  it('Lücke → gemeldet (keine Aussage); laufender Tag nicht final, gerechnet bis zur letzten Minute', async () => {
    const g = (await get(url(F + 2, F + 2))).json();
    expect(g.gaps).toEqual([{ from: GAP_FROM, to: GAP_TO }]);
    const o = await get(url(OPEN, OPEN));
    const b = o.json();
    expect(b.final).toBe(false);
    expect(o.res.headers.get('cache-control')).toBe('no-cache');
    expect(b.days[0]).toMatchObject({ day: OPEN, final: false, data: true, immutable: false });
    expect(b.computedTo).toBe(OPEN_UNTIL);
    // Tag F + 4 hängt am nicht finalen Folgetag: nicht final, aber dieselben Marker
    const d4 = (await get(url(LAST_FINAL, LAST_FINAL))).json();
    expect(d4.days[0]).toMatchObject({ final: false, immutable: true });
    expect(d4.markers).toEqual(reference(LAST_FINAL));
  });

  it('Parameterprüfung: q-Stufen, ganze Tage, höchstens 31 Tage, unbekannte Parameter', async () => {
    expect((await get(url(F + 1, F + 1, '&q=4'))).res.status).toBe(400);
    expect(
      (await get(`/api/v1/cvd-div?sym=BTCUSDT&from=${(F + 1) * DAY + MIN}&to=${(F + 2) * DAY}`)).res
        .status,
    ).toBe(400);
    expect((await get(url(F, F + 31))).res.status).toBe(400);
    // Randfälle: from = 0 (Vorlauf vor 1970), negative/zu große Werte, Text
    expect((await get(`/api/v1/cvd-div?sym=BTCUSDT&from=0&to=${DAY}`)).res.status).toBe(400);
    expect((await get(`/api/v1/cvd-div?sym=BTCUSDT&from=-${DAY}&to=${DAY}`)).res.status).toBe(400);
    expect((await get(`/api/v1/cvd-div?sym=BTCUSDT&from=x&to=${DAY}`)).res.status).toBe(400);
    expect((await get(`/api/v1/cvd-div?sym=BTCUSDT&from=${DAY}&to=${2 ** 53}`)).res.status).toBe(
      400,
    );
    expect((await get(url(F + 1, F + 1, '&q=5&q=8'))).res.status).toBe(400);
    expect((await get(url(F + 1, F + 1, '&tf=1m'))).res.status).toBe(400);
    expect((await get(url(F + 1, F + 1, '&ext=2'))).res.status).toBe(400);
  });

  it('/symbols kündigt die Ebene an (limits.cvdDiv mit Regelversion)', async () => {
    const r = await fetch(api.url + '/api/v1/symbols');
    const j = (await r.json()) as { limits: { cvdDiv: { rule: string; q: { steps: number[] } } } };
    expect(j.limits.cvdDiv.rule).toBe(DIV_RULE_VERSION);
    expect(j.limits.cvdDiv.q.steps).toEqual([3, 5, 8, 12]);
  });

  it('Laufzeit: kalt (neue Parameter) und warm (Tages-Zwischenspeicher), 4 Tage', async () => {
    const days = [F + 1, F + 4] as const;
    const cold = await get(url(days[0], days[1], '&q=12&ext=1'));
    const warmOther = await get(url(days[0] + 1, days[1], '&q=12&ext=1'));
    const hit = await get(url(days[0], days[1], '&q=12&ext=1'));
    // nur ausgeben (Rechner-abhängig); Zielgröße < 200 ms warm
    console.log(
      `cvd-div Laufzeit: kalt ${cold.ms.toFixed(1)} ms (${cold.text.length} B), anderer Ausschnitt warm ${warmOther.ms.toFixed(1)} ms, Cache-Treffer ${hit.ms.toFixed(1)} ms`,
    );
    expect(warmOther.ms).toBeLessThan(200);
  });
});
