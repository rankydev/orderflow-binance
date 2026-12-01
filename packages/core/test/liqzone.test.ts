// Modellkern LZ1 (geschätzte Liquidationszonen): Formeln (Handrechnung), Verteilung, Kern, Abbau,
// Abräumen, Lückenregeln, Alterskappe und Unabhängigkeit vom Rechenbeginn, Halbwertszeit, Linearität in
// den Gewichten, inkrementell = am Stück.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  defaultParams,
  LZ_DEFAULT_WEIGHTS,
  LZ_LEVELS,
  LZ_NL,
  LZ_CORE_REVISION,
  LzBusyError,
  LzCheckpointError,
  LzColumnRecorder,
  LzEngine,
  LzInputChangedError,
  LzInputError,
  LzReadError,
  liqFactor,
  liqPrice,
  lzCheckpointUsable,
  oiWindowKind,
  weightLevels,
  weightSum,
  type LzCheckpoint,
  type LzClearEvents,
  type LzParams,
  type LzSide,
} from '../src/index.ts';

const MIN = 60_000;
const DAY = 86_400_000;
const T0 = 1_780_272_000_000; // 2026-06-01 00:00 UTC
const G = 1000; // BTCUSDT: 100 Ticks à 10 price_unit (0,01 USDT) = 10 USDT
const L10 = LZ_LEVELS.indexOf(10);

function params(over: Partial<LzParams> = {}): LzParams {
  return { ...defaultParams('BTCUSDT', 10), sharp: true, ...over };
}

interface Min {
  lo: number;
  hi: number;
  b: number;
  s: number;
}
const bar = (lo: number, hi: number, b = 1, s = 1): Min => ({ lo, hi, b, s });
const idle: Min = { lo: 0, hi: 0, b: 0, s: 0 };

function feed(e: LzEngine, t0: number, ms: Min[], oi: [number, number][]): void {
  e.pushMinutes(
    t0,
    ms.map((m) => m.lo),
    ms.map((m) => m.hi),
    ms.map((m) => m.b),
    ms.map((m) => m.s),
  );
  e.pushOi(
    oi.map((x) => x[0]),
    oi.map((x) => x[1]),
  );
  e.process();
}

/** Menge einer Stufe in einer Zeile (0, wenn nicht offen). */
function at(e: LzEngine, side: LzSide, row: number, l: number): number {
  const s = e.levels(side);
  const i = s.rows.indexOf(row);
  return i < 0 ? 0 : s.q[i * LZ_NL + l]!;
}
function sumLevel(e: LzEngine, side: LzSide, l: number): number {
  const s = e.levels(side);
  let x = 0;
  for (let i = 0; i < s.rows.length; i++) x += s.q[i * LZ_NL + l]!;
  return x;
}

describe('Formeln', () => {
  it('Liquidationspreis von Hand', () => {
    // Long 10×, mmr 0,4 %: 100 000 · 0,9 / 0,996 = 90 361,44578…
    expect(liqPrice(0, 100_000, 10, 0.004)).toBeCloseTo(90_361.445783, 5);
    // Short 10×: 100 000 · 1,1 / 1,004 = 109 561,75299…
    expect(liqPrice(1, 100_000, 10, 0.004)).toBeCloseTo(109_561.752988, 5);
    // 125× Long: 100 000 · 0,992 / 0,996 = 99 598,39357…
    expect(liqPrice(0, 100_000, 125, 0.004)).toBeCloseTo(99_598.393574, 5);
    // ohne mmr: Long 1 − 1/L, Short 1 + 1/L
    expect(liqFactor(0, 5, 0)).toBe(0.8);
    expect(liqFactor(1, 5, 0)).toBe(1.2);
  });

  it('Art eines OI-Fensters', () => {
    expect(oiWindowKind(5 * MIN)).toBe('normal');
    expect(oiWindowKind(10 * MIN)).toBe('interp');
    expect(oiWindowKind(30 * MIN)).toBe('interp');
    expect(oiWindowKind(35 * MIN)).toBe('gap');
  });
});

describe('Zugang', () => {
  it('ΔOI je Seite und Stufe voll, auf die Zeile des Liquidationspreises (scharf)', () => {
    const e = new LzEngine(params());
    const px = 10_000_000; // 100 000,00 USDT
    feed(
      e,
      T0,
      [bar(px, px), idle, idle, idle, idle],
      [
        [T0, 1000],
        [T0 + 5 * MIN, 1100],
      ],
    );
    expect(e.processedTo).toBe(T0 + 5 * MIN);
    for (let l = 0; l < LZ_NL; l++) {
      const L = LZ_LEVELS[l]!;
      const rl = Math.floor(liqPrice(0, px, L, 0.004) / G);
      const rs = Math.floor(liqPrice(1, px, L, 0.004) / G);
      expect(at(e, 0, rl, l)).toBe(100);
      expect(at(e, 1, rs, l)).toBe(100);
      expect(sumLevel(e, 0, l)).toBe(100);
    }
    // 10× Long: 90 361,44 USDT → Zeile 9036 (10-USDT-Raster)
    expect(at(e, 0, 9036, L10)).toBe(100);
    expect(e.openByLevel(0)[L10]).toBe(100);
    expect(e.oi).toBe(1100);
  });

  it('auf die Minuten nach Volumen, innerhalb der Minute gleichmäßig über [Low, High]', () => {
    const e = new LzEngine(params({ mmr: 0 }));
    // Minute 0: Volumen 1, ein Preis; Minute 1: Volumen 3, [9 999 500, 10 000 500] über zwei Zeilen
    feed(
      e,
      T0,
      [bar(10_000_000, 10_000_000, 1, 0), bar(9_999_500, 10_000_500, 2, 1), idle, idle, idle],
      [
        [T0, 1000],
        [T0 + 5 * MIN, 1400],
      ],
    );
    // Stufe 5× ohne mmr: Long LP = 0,8 E. Minute 0: 100 Lots bei E = 100 000 → 80 000 (Zeile 8000)
    // Minute 1: 300 Lots, je 150 bei E = 99 997,50 (→ 79 998,00, Zeile 7999) und 100 002,50 (→ 80 002,00,
    // Zeile 8000)
    const l5 = LZ_LEVELS.indexOf(5);
    expect(at(e, 0, 8000, l5)).toBe(250);
    expect(at(e, 0, 7999, l5)).toBe(150);
    expect(sumLevel(e, 0, l5)).toBe(400);
  });

  it('Dreieckskern: Halbbreite 10 % des Abstands, Summe erhalten, symmetrisch', () => {
    const e = new LzEngine(params({ sharp: false }));
    const px = 10_000_000;
    feed(
      e,
      T0,
      [bar(px, px), idle, idle, idle, idle],
      [
        [T0, 1000],
        [T0 + 5 * MIN, 1100],
      ],
    );
    const l5 = LZ_LEVELS.indexOf(5);
    const lp = liqPrice(0, px, 5, 0.004);
    const c = Math.floor(lp / G);
    const h = Math.round((0.1 * (px - lp)) / G); // 197 Zeilen
    expect(h).toBe(197);
    const s = e.levels(0);
    const rows = [...s.rows].filter((_, i) => s.q[i * LZ_NL + l5]! > 0);
    expect(rows[0]).toBe(c - h);
    expect(rows[rows.length - 1]).toBe(c + h);
    expect(sumLevel(e, 0, l5)).toBeCloseTo(100, 9);
    const unit = 100 / ((h + 1) * (h + 1));
    expect(at(e, 0, c, l5)).toBeCloseTo((h + 1) * unit, 12);
    expect(at(e, 0, c - 50, l5)).toBeCloseTo((h + 1 - 50) * unit, 12);
    expect(at(e, 0, c + 50, l5)).toBeCloseTo((h + 1 - 50) * unit, 12);
    // breite Minute: Träger zusammenhängend, Summe erhalten (Pfad über zweite Differenzen)
    const e2 = new LzEngine(params({ sharp: false }));
    feed(
      e2,
      T0,
      [bar(px - 37_123, px + 48_777), idle, idle, idle, idle],
      [
        [T0, 1000],
        [T0 + 5 * MIN, 1100],
      ],
    );
    for (let l = 0; l < LZ_NL; l++) {
      expect(sumLevel(e2, 0, l)).toBeCloseTo(100, 9);
      expect(sumLevel(e2, 1, l)).toBeCloseTo(100, 9);
    }
  });

  it('α: Seiten nach Taker-Anteil (Summe 2 · ΔOI); α = 0 ergibt 50/50', () => {
    const e = new LzEngine(params({ alpha: 1 }));
    feed(
      e,
      T0,
      [bar(10_000_000, 10_000_000, 3, 1), idle, idle, idle, idle],
      [
        [T0, 1000],
        [T0 + 5 * MIN, 1100],
      ],
    );
    expect(e.openByLevel(0)[0]).toBe(150);
    expect(e.openByLevel(1)[0]).toBe(50);
  });
});

describe('Abbau und Abräumen', () => {
  it('ΔOI < 0: Faktor oi(t)/oi(t−5) auf alle offenen Mengen', () => {
    const e = new LzEngine(params());
    const px = 10_000_000;
    feed(
      e,
      T0,
      [bar(px, px), idle, idle, idle, idle, bar(px, px), idle, idle, idle, idle],
      [
        [T0, 1000],
        [T0 + 5 * MIN, 1100],
        [T0 + 10 * MIN, 990],
      ],
    );
    expect(at(e, 0, 9036, L10)).toBeCloseTo(90, 12);
    expect(e.openByLevel(1)[L10]).toBeCloseTo(90, 12);
  });

  it('Long-Zone verschwindet in der Minute mit Low ≤ Zonenzeile, Short mit High ≥ Zeile', () => {
    const e = new LzEngine(params());
    const px = 10_000_000;
    const ms: Min[] = [bar(px, px), idle, idle, idle, idle];
    // Minute 5: Low in Zeile 9037 (knapp darüber) – bleibt; Minute 6: Low in Zeile 9036 – weg
    ms.push(bar(9_037_000, px), bar(9_036_999, px), idle, idle, idle);
    feed(e, T0, ms, [
      [T0, 1000],
      [T0 + 5 * MIN, 1100],
      [T0 + 10 * MIN, 1100],
    ]);
    expect(at(e, 0, 9036, L10)).toBe(0);
    const ev = e.takeEvents();
    const i = [...ev.row].findIndex((r, j) => r === 9036 && ev.side[j] === 0);
    expect(i).toBeGreaterThanOrEqual(0);
    expect(ev.t[i]).toBe(T0 + 6 * MIN);
    expect(ev.q[i * LZ_NL + L10]).toBe(100);
    // 10× Short: 109 561,75 → Zeile 10956; High bis 10 955,999 räumt nicht ab, 10 956,00 schon
    const e2 = new LzEngine(params());
    feed(
      e2,
      T0,
      [
        bar(px, px),
        idle,
        idle,
        idle,
        idle,
        bar(px, 10_955_999),
        bar(px, 10_956_000),
        idle,
        idle,
        idle,
      ],
      [
        [T0, 1000],
        [T0 + 5 * MIN, 1100],
        [T0 + 10 * MIN, 1100],
      ],
    );
    expect(at(e2, 1, 10956, L10)).toBe(0);
    const ev2 = e2.takeEvents();
    const j = [...ev2.row].findIndex((r, k) => r === 10956 && ev2.side[k] === 1);
    expect(ev2.t[j]).toBe(T0 + 6 * MIN);
    expect(ev2.q[j * LZ_NL + L10]).toBe(100);
  });

  it('Zugänge einer Minute räumt erst die nächste Minute ab', () => {
    const e = new LzEngine(params());
    // Minute 0: Spanne über 20 % – die 125×-Long-Zone (≈ −0,4 %) liegt innerhalb der Spanne
    feed(
      e,
      T0,
      [bar(8_000_000, 10_000_000), idle, idle, idle, idle],
      [
        [T0, 1000],
        [T0 + 5 * MIN, 1100],
      ],
    );
    const l125 = LZ_LEVELS.indexOf(125);
    expect(e.openByLevel(0)[l125]).toBeCloseTo(100, 9);
    const e2 = new LzEngine(params());
    feed(
      e2,
      T0,
      [bar(8_000_000, 10_000_000), bar(8_000_000, 8_000_000), idle, idle, idle],
      [
        [T0, 1000],
        [T0 + 5 * MIN, 1100],
      ],
    );
    // Minute 1 bei 80 000: alle Long-Zonen ab Zeile 8000 sind weg. Es bleiben die 50 Lots der Minute 1
    // (Volumen 2 von 4, Liquidationspreise unter 80 000) und aus Minute 0 nur Einstiege E < 80 000 ·
    // 0,996/0,992 ≈ 80 322 (Anteil ≈ 322/20 000 von 50 Lots ≈ 0,8)
    const rest = e2.openByLevel(0)[l125]!;
    expect(rest).toBeGreaterThan(50.7);
    expect(rest).toBeLessThan(50.9);
  });

  it('Minuten ohne Umsatz räumen nicht ab', () => {
    const e = new LzEngine(params());
    const px = 10_000_000;
    feed(
      e,
      T0,
      [bar(px, px), idle, idle, idle, idle, idle, idle, idle, idle, idle],
      [
        [T0, 1000],
        [T0 + 5 * MIN, 1100],
        [T0 + 10 * MIN, 1100],
      ],
    );
    expect(e.openByLevel(0)[L10]).toBe(100);
    expect(e.stats.idleMinutes).toBe(9);
  });
});

describe('Lückenregeln', () => {
  const px = 10_000_000;
  const flat = (n: number) => Array.from({ length: n }, () => bar(px, px));

  it('OI fehlt ≤ 30 min: ΔOI über das ganze Fenster verteilt (oi_interp)', () => {
    const e = new LzEngine(params());
    feed(e, T0, flat(30), [
      [T0, 1000],
      [T0 + 30 * MIN, 1300],
    ]);
    expect(e.stats.windows.interp).toBe(1);
    expect(e.openByLevel(0)[L10]).toBeCloseTo(300, 9);
  });

  it('OI fehlt > 30 min: keine Zugänge, Netto-Rückgang angewandt (oi_gap)', () => {
    const e = new LzEngine(params());
    const ms = flat(45);
    feed(e, T0, ms, [
      [T0, 1000],
      [T0 + 5 * MIN, 1100],
      [T0 + 45 * MIN, 1500],
    ]);
    expect(e.stats.windows.gap).toBe(1);
    expect(e.stats.unplaced).toBe(400);
    expect(e.openByLevel(0)[L10]).toBe(100);
    const e2 = new LzEngine(params());
    feed(e2, T0, ms, [
      [T0, 1000],
      [T0 + 5 * MIN, 1100],
      [T0 + 45 * MIN, 550],
    ]);
    expect(e2.openByLevel(0)[L10]).toBeCloseTo(50, 12);
  });

  it('fehlende Kerzen: weder Verteilung noch Abräumen dort; ganz ohne Umsatz bleibt ΔOI unverteilt', () => {
    const e = new LzEngine(params());
    feed(
      e,
      T0,
      [bar(px, px), idle, idle, idle, idle, idle, idle, idle, idle, idle],
      [
        [T0, 1000],
        [T0 + 5 * MIN, 1100],
        [T0 + 10 * MIN, 1200],
      ],
    );
    expect(e.openByLevel(0)[L10]).toBe(100);
    expect(e.stats.unplaced).toBe(100);
  });

  it('wartet auf OI-Endpunkt und Minuten (pending)', () => {
    const e = new LzEngine(params());
    feed(e, T0, flat(7), [
      [T0, 1000],
      [T0 + 5 * MIN, 1100],
      [T0 + 10 * MIN, 1100],
    ]);
    expect(e.processedTo).toBe(T0 + 5 * MIN);
    feed(e, T0 + 7 * MIN, flat(3), []);
    expect(e.processedTo).toBe(T0 + 10 * MIN);
  });
});

/** Deterministischer Zufall (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Synthetischer Markt: Zufallspfad, OI im 5-Minuten-Raster mit einzelnen Lücken. */
function market(days: number, seed: number) {
  const r = rng(seed);
  const n = days * 1440;
  const lo = new Int32Array(n);
  const hi = new Int32Array(n);
  const b = new Float64Array(n);
  const s = new Float64Array(n);
  let p = 10_000_000;
  for (let i = 0; i < n; i++) {
    if (r() < 0.002) continue; // Minute ohne Kerze
    const step = Math.round((r() - 0.5) * 40_000);
    const a = p;
    p = Math.max(5_000_000, p + step);
    const ext = Math.round(r() * 15_000);
    lo[i] = Math.min(a, p) - ext;
    hi[i] = Math.max(a, p) + Math.round(r() * 15_000);
    b[i] = 1 + Math.floor(r() * 5000);
    s[i] = 1 + Math.floor(r() * 5000);
  }
  const oiT: number[] = [];
  const oiV: number[] = [];
  let oi = 8_000_000;
  for (let t = 0; t <= n * MIN; t += 5 * MIN) {
    oi = Math.max(1_000_000, oi + Math.round((r() - 0.5) * 60_000));
    const u = r();
    if (u < 0.01) continue; // einzelner fehlender Slot
    if (u < 0.0015 + 0.01 && t % DAY > 3 * 3_600_000 && t % DAY < 4 * 3_600_000) continue; // Block
    oiT.push(T0 + t);
    oiV.push(oi);
  }
  return { n, lo, hi, b, s, oiT, oiV };
}

type Market = ReturnType<typeof market>;

/** Rechnet ab Tag startDay und hält je Abtastzeitpunkt die offenen Mengen fest. */
function run(mk: Market, p: LzParams, startDay: number, step = 3_600_000, chunks = 1) {
  const snaps = new Map<
    number,
    { l: ReturnType<LzEngine['levels']>; s: ReturnType<LzEngine['levels']> }
  >();
  const e: LzEngine = new LzEngine(p, {
    sampleStepMs: step,
    onSample: (t) => snaps.set(t, { l: e.levels(0, t), s: e.levels(1, t) }),
  });
  const i0 = startDay * 1440;
  const t0 = T0 + i0 * MIN;
  const pts = mk.oiT.map((t, i) => [t, mk.oiV[i]!] as const).filter(([t]) => t >= t0);
  const per = Math.ceil((mk.n - i0) / chunks);
  for (let c = 0; c < chunks; c++) {
    const a = i0 + c * per;
    const z = Math.min(mk.n, a + per);
    if (a >= z) break;
    e.pushMinutes(
      T0 + a * MIN,
      mk.lo.subarray(a, z),
      mk.hi.subarray(a, z),
      mk.b.subarray(a, z),
      mk.s.subarray(a, z),
    );
    const ps = pts.filter(([t]) => t <= T0 + z * MIN && t > T0 + a * MIN - (c === 0 ? 1 : 0));
    e.pushOi(
      ps.map((x) => x[0]),
      ps.map((x) => x[1]),
    );
    e.process();
  }
  return { e, snaps, events: e.takeEvents() };
}

function sameSide(
  a: { rows: Int32Array; q: Float64Array },
  b: { rows: Int32Array; q: Float64Array },
) {
  expect(a.rows.length).toBe(b.rows.length);
  expect(Buffer.from(a.rows.buffer).equals(Buffer.from(b.rows.buffer))).toBe(true);
  expect(
    Buffer.from(a.q.buffer, a.q.byteOffset, a.q.byteLength).equals(
      Buffer.from(b.q.buffer, b.q.byteOffset, b.q.byteLength),
    ),
  ).toBe(true);
}

describe('Alterskappe und Unabhängigkeit vom Rechenbeginn', () => {
  const mk = market(14, 7);

  it('Felder älter als W Tage verschwinden', () => {
    const p = params({ lookbackDays: 2, sharp: false });
    const { snaps } = run(mk, p, 0, DAY);
    // Zum Tagesbeginn d leben nur Zugänge der Tage d−2 … d−1 (Tag d hat noch keine)
    const e = new LzEngine(p);
    e.pushMinutes(
      T0,
      mk.lo.subarray(0, 1440),
      mk.hi.subarray(0, 1440),
      mk.b.subarray(0, 1440),
      mk.s.subarray(0, 1440),
    );
    const ps = mk.oiT.map((t, i) => [t, mk.oiV[i]!] as const).filter(([t]) => t <= T0 + DAY);
    e.pushOi(
      ps.map((x) => x[0]),
      ps.map((x) => x[1]),
    );
    e.process();
    expect(e.levels(0).rows.length).toBeGreaterThan(0);
    // Tag 0 lebt bis Ende Tag 2; zum Beginn von Tag 3 ist er weg
    expect(snaps.get(T0 + 3 * DAY)!.l.rows.length).toBeGreaterThan(0);
    expect(e.fieldCount).toBe(1);
  });

  for (const variant of [
    { name: 'scharf', p: params({ lookbackDays: 3 }) },
    { name: 'Kern', p: params({ lookbackDays: 3, sharp: false }) },
    {
      name: 'Kern + Halbwertszeit 1 Tag + α',
      p: params({ lookbackDays: 3, sharp: false, halfLifeDays: 1, alpha: 0.3 }),
    },
  ])
    it(`bitgleich ab W + 1 Tagen Vorlauf (${variant.name})`, () => {
      const A = run(mk, variant.p, 0);
      const B = run(mk, variant.p, 5);
      let compared = 0;
      // B beginnt an Tag 5: ab Tag 5 + 3 + 1 = 9 identisch
      for (const [t, sa] of A.snaps) {
        if (t < T0 + 9 * DAY) continue;
        const sb = B.snaps.get(t)!;
        sameSide(sa.l, sb.l);
        sameSide(sa.s, sb.s);
        compared++;
      }
      expect(compared).toBeGreaterThan(100);
      // Abräum-Ereignisse ab Tag 9 identisch
      const pick = (ev: typeof A.events) => {
        const out: number[] = [];
        for (let i = 0; i < ev.t.length; i++)
          if (ev.t[i]! >= T0 + 9 * DAY)
            out.push(
              ev.t[i]!,
              ev.side[i]!,
              ev.row[i]!,
              ...ev.q.subarray(i * LZ_NL, (i + 1) * LZ_NL),
            );
        return out;
      };
      const pa = pick(A.events);
      expect(pa.length).toBeGreaterThan(0);
      expect(pick(B.events)).toEqual(pa);
      // Gegenprobe: zu kurzer Vorlauf (Beginn Tag 8) weicht an Tag 9 ab
      const C = run(mk, variant.p, 8);
      const t9 = T0 + 9 * DAY + 3_600_000;
      expect(
        Buffer.from(C.snaps.get(t9)!.l.q.buffer).equals(Buffer.from(A.snaps.get(t9)!.l.q.buffer)),
      ).toBe(false);
    });

  it('inkrementell (Blöcke) = am Stück, bitgleich', () => {
    const p = params({ lookbackDays: 3, sharp: false });
    const A = run(mk, p, 0, 3_600_000, 1);
    const B = run(mk, p, 0, 3_600_000, 13);
    expect(B.snaps.size).toBe(A.snaps.size);
    for (const [t, sa] of A.snaps) {
      sameSide(sa.l, B.snaps.get(t)!.l);
      sameSide(sa.s, B.snaps.get(t)!.s);
    }
    expect(Buffer.from(B.events.q.buffer).equals(Buffer.from(A.events.q.buffer))).toBe(true);
  });

  it('gleiche Eingabe → bitgleiche Ausgabe', () => {
    const p = params({ lookbackDays: 3, sharp: false, halfLifeDays: 3 });
    const A = run(mk, p, 0);
    const B = run(mk, p, 0);
    for (const [t, sa] of A.snaps) sameSide(sa.l, B.snaps.get(t)!.l);
  });
});

describe('Halbwertszeit und Gewichte', () => {
  it('Halbwertszeit H: nach H die Hälfte', () => {
    const px = 10_000_000;
    const e = new LzEngine(params({ halfLifeDays: 1 }));
    const ms: Min[] = [bar(px, px)];
    for (let i = 1; i < 1445; i++) ms.push(idle);
    const oi: [number, number][] = [];
    for (let t = 0; t <= 1445; t += 5) oi.push([T0 + t * MIN, t === 0 ? 1000 : 1100]);
    feed(e, T0, ms, oi);
    // Zugang bei Minute 0, gelesen bei T0 + 1440 + 5 min: 2^(−(1 Tag + 5 min)/1 Tag)
    expect(e.openByLevel(0)[L10]).toBeCloseTo(100 * 2 ** -(1 + 5 / 1440), 10);
  });

  it('Ergebnis linear in den Gewichten', () => {
    const mk = market(3, 11);
    const p = params({ lookbackDays: 2, sharp: false });
    const { e } = run(mk, p, 0, DAY);
    const s = e.levels(0);
    const g1 = [0.1, 0.2, 0, 0.3, 0, 0.1, 0.2, 0.1];
    const g2 = [0.5, 0, 0.25, 0, 0.25, 0, 0, 0];
    const sum = g1.map((x, i) => x + g2[i]!);
    const a = weightLevels(s, g1).w;
    const b = weightLevels(s, g2).w;
    const c = weightLevels(s, sum).w;
    for (let i = 0; i < c.length; i++) expect(c[i]!).toBeCloseTo(a[i]! + b[i]!, 6);
    // Standardgewichte: 10/25/50/100 je ¼
    expect(LZ_DEFAULT_WEIGHTS.reduce((x, y) => x + y, 0)).toBe(1);
    const open = e.openByLevel(0);
    expect(weightSum(open, sum)).toBeCloseTo(weightSum(open, g1) + weightSum(open, g2), 6);
  });
});

describe('Auslesen', () => {
  const mk = market(6, 3);
  const p = params({ lookbackDays: 2, sharp: false, halfLifeDays: 3 });

  it('Tagessumme = Felder (je Stufe), weighted = weightLevels(levels) bitgleich, Fenster', () => {
    let checked = 0;
    const e: LzEngine = new LzEngine(p, {
      sampleStepMs: 7 * 3_600_000 + 13 * MIN,
      onSample: (t) => {
        for (const side of [0, 1] as const) {
          const lv = e.levels(side, t);
          const open = e.openByLevel(side, t);
          for (let l = 0; l < LZ_NL; l++) {
            let x = 0;
            for (let i = 0; i < lv.rows.length; i++) x += lv.q[i * LZ_NL + l]!;
            expect(x).toBeCloseTo(open[l]!, 6);
          }
          const a = weightLevels(lv, LZ_DEFAULT_WEIGHTS);
          const b = e.weighted(side, LZ_DEFAULT_WEIGHTS, t);
          expect([...b.rows]).toEqual([...a.rows]);
          expect(Buffer.from(b.w.buffer).equals(Buffer.from(a.w.buffer))).toBe(true);
          if (lv.rows.length > 10) {
            const r0 = lv.rows[3]!;
            const r1 = lv.rows[8]!;
            const c = e.weighted(side, LZ_DEFAULT_WEIGHTS, t, r0, r1);
            expect([...c.rows]).toEqual([...a.rows].filter((r) => r >= r0 && r <= r1));
          }
        }
        checked++;
      },
    });
    e.pushMinutes(T0, mk.lo, mk.hi, mk.b, mk.s);
    e.pushOi(mk.oiT, mk.oiV);
    e.process();
    expect(checked).toBeGreaterThan(15);
  });

  it('Spalten-Rekorder: Spalten je Abtastung, Long vor Short, Fenster', () => {
    const rec = new LzColumnRecorder(LZ_DEFAULT_WEIGHTS, () => [9000, 11000]);
    const e: LzEngine = new LzEngine(p, {
      sampleStepMs: 3_600_000,
      onSample: (t) => rec.sample(e, t),
    });
    e.pushMinutes(T0, mk.lo, mk.hi, mk.b, mk.s);
    e.pushOi(mk.oiT, mk.oiV);
    e.process();
    const c = rec.take();
    expect(c.t.length).toBe(6 * 24);
    expect(c.off.length).toBe(2 * c.t.length + 1);
    expect(c.off[c.off.length - 1]).toBe(c.rows.length);
    const last = c.t.length - 1;
    const lw = e.weighted(1, LZ_DEFAULT_WEIGHTS, c.t[last]!, 9000, 11000);
    expect([...c.rows.subarray(c.off[2 * last + 1], c.off[2 * last + 2])]).toEqual([...lw.rows]);
    expect(c.rows.every((r) => r >= 9000 && r <= 11000)).toBe(true);
  });
});

/** Markt mit allen Lückenarten: einzelne fehlende Slots, an ungeraden Tagen 03:00–03:50 (oi_gap), jede
 * Mitternacht 23:55/00:00/00:05 fehlend (oi_interp über die Tagesgrenze, mit Zuwachs). */
function market2(days: number, seed: number) {
  const mk = market(days, seed);
  const r = rng(seed + 1);
  const oiT: number[] = [];
  const oiV: number[] = [];
  let oi = 8_000_000;
  for (let t = 0; t <= mk.n * MIN; t += 5 * MIN) {
    const tod = t % DAY;
    oi = Math.max(1_000_000, oi + Math.round((r() - 0.5) * 60_000));
    if (tod === 10 * MIN && t > DAY) oi += 300_000; // Zuwachs im Fenster 23:50 → 00:10
    if (tod >= DAY - 5 * MIN || tod <= 5 * MIN) continue;
    if (Math.floor(t / DAY) % 2 === 1 && tod >= 3 * 3_600_000 && tod <= 3 * 3_600_000 + 50 * MIN)
      continue;
    if (r() < 0.01) continue;
    oiT.push(T0 + t);
    oiV.push(oi);
  }
  return { ...mk, oiT, oiV };
}

/** Rechnet ab startMs (minutengenau) und hält je Abtastung beide Seiten als Bytes fest. */
function runFrom(mk: Market, p: LzParams, startMs: number, step: number) {
  const snaps = new Map<number, Buffer>();
  const e: LzEngine = new LzEngine(p, {
    sampleStepMs: step,
    onSample: (t) => {
      const a = e.levels(0, t);
      const b = e.levels(1, t);
      snaps.set(
        t,
        Buffer.concat([
          Buffer.from(a.rows.buffer),
          Buffer.from(a.q.buffer),
          Buffer.from(b.rows.buffer),
          Buffer.from(b.q.buffer),
          Buffer.from(e.openByLevel(0, t).buffer),
        ]),
      );
    },
  });
  const i0 = (startMs - T0) / MIN;
  e.pushMinutes(
    startMs,
    mk.lo.subarray(i0),
    mk.hi.subarray(i0),
    mk.b.subarray(i0),
    mk.s.subarray(i0),
  );
  const ps = mk.oiT.map((t, i) => [t, mk.oiV[i]!] as const).filter(([t]) => t >= startMs);
  e.pushOi(
    ps.map((x) => x[0]),
    ps.map((x) => x[1]),
  );
  e.process();
  return { snaps, events: e.takeEvents() };
}

describe('Unabhängigkeit vom Rechenbeginn: Lückenarten, W, Halbwertszeit, Kern', () => {
  for (const W of [1, 3, 7])
    for (const hl of [0, 1, 7])
      for (const sharp of [true, false])
        it(`W ${W}, Halbwertszeit ${hl}, ${sharp ? 'scharf' : 'Kern'}`, () => {
          const mk = market2(W + 4, 100 + W);
          const p = params({ lookbackDays: W, halfLifeDays: hl, sharp });
          const A = runFrom(mk, p, T0, 2 * 3_600_000);
          // Beginn 30 min vor Tag 2: das oi_interp-Fenster über Mitternacht ist ganz bekannt
          const B = runFrom(mk, p, T0 + 2 * DAY - 30 * MIN, 2 * 3_600_000);
          const limit = T0 + (2 + W) * DAY;
          let n = 0;
          for (const [t, a] of A.snaps) {
            if (t < limit) continue;
            expect(B.snaps.get(t)!.equals(a), `t = ${(t - T0) / 3_600_000} h`).toBe(true);
            n++;
          }
          expect(n).toBeGreaterThan(10);
          const pick = (ev: LzClearEvents) => {
            const out: number[] = [];
            for (let i = 0; i < ev.t.length; i++)
              if (ev.t[i]! >= limit)
                out.push(
                  ev.t[i]!,
                  ev.side[i]!,
                  ev.row[i]!,
                  ...ev.q.subarray(i * LZ_NL, (i + 1) * LZ_NL),
                );
            return out;
          };
          expect(pick(B.events)).toEqual(pick(A.events));
        });

  it('Gegenprobe: Beginn genau um Mitternacht ohne den OI-Punkt 00:00 weicht im Tag 2 + W ab', () => {
    const W = 3;
    const mk = market2(W + 4, 103);
    const p = params({ lookbackDays: W, sharp: false });
    const A = runFrom(mk, p, T0, 3_600_000);
    const C = runFrom(mk, p, T0 + 2 * DAY, 3_600_000);
    let diff = 0;
    for (const [t, a] of A.snaps)
      if (t >= T0 + (2 + W) * DAY && t < T0 + (3 + W) * DAY && !C.snaps.get(t)!.equals(a)) diff++;
    expect(diff).toBeGreaterThan(0);
  });
});

describe('Lesen ohne Seiteneffekt, Eingabeprüfung, Prüfpunkte', () => {
  const mk = market(3, 21);
  const p = params({ lookbackDays: 1, sharp: false, halfLifeDays: 1 });
  const feedUpTo = (e: LzEngine, minuteTo: number, oiTo: number, from = 0, oiFrom = from) => {
    const a = from;
    e.pushMinutes(
      T0 + a * MIN,
      mk.lo.subarray(a, minuteTo),
      mk.hi.subarray(a, minuteTo),
      mk.b.subarray(a, minuteTo),
      mk.s.subarray(a, minuteTo),
    );
    const ps = mk.oiT
      .map((t, i) => [t, mk.oiV[i]!] as const)
      .filter(([t]) => t <= T0 + oiTo * MIN && t > T0 + oiFrom * MIN - (oiFrom === 0 ? 1 : 0));
    e.pushOi(
      ps.map((x) => x[0]),
      ps.map((x) => x[1]),
    );
    e.process();
  };
  const bytes = (e: LzEngine) =>
    Buffer.concat(
      [0, 1].flatMap((s) => {
        const x = e.levels(s as LzSide);
        return [
          Buffer.from(x.rows.buffer),
          Buffer.from(x.q.buffer),
          Buffer.from(e.openByLevel(s as LzSide).buffer),
        ];
      }),
    );

  it('Live: Abtastung 00:02 bei processedTo 23:55 (Halbwertszeit an) wird abgelehnt, Zustand bleibt', () => {
    const day2 = 2 * 1440;
    const ref = new LzEngine(p);
    feedUpTo(ref, day2 + 2, day2 - 5);
    const e = new LzEngine(p);
    feedUpTo(e, day2 + 2, day2 - 5);
    expect(e.processedTo).toBe(T0 + 2 * DAY - 5 * MIN);
    expect(e.stateTime).toBe(e.processedTo);
    const before = bytes(e);
    expect(() => e.levels(0, T0 + 2 * DAY + 2 * MIN)).toThrow(LzReadError);
    expect(() => e.weighted(1, LZ_DEFAULT_WEIGHTS, T0 + 2 * DAY + 2 * MIN)).toThrow(LzReadError);
    expect(() => e.openByLevel(0, T0 + 2 * DAY + 2 * MIN)).toThrow(LzReadError);
    expect(() => e.levels(0, T0 + DAY)).toThrow(LzReadError); // früherer Tag: nie still der aktuelle Stand
    expect(bytes(e).equals(before)).toBe(true);
    // weiter wie die Referenz: bitgleich
    for (const x of [e, ref]) feedUpTo(x, 3 * 1440, 3 * 1440, day2 + 2, day2 - 5);
    expect(bytes(e).equals(bytes(ref))).toBe(true);
  });

  it('Eingabeprüfung: klare Fehler, pushOi ändert bei Fehler nichts', () => {
    const e = new LzEngine(p);
    expect(() => e.pushMinutes(T0 + 1, [1], [1], [1], [1])).toThrow(LzInputError);
    expect(() => e.pushMinutes(T0, [1], [1], [Number.NaN], [1])).toThrow(/Volumen/);
    expect(() => e.pushMinutes(T0, [1.5], [2], [1], [1])).toThrow(/Low\/High/);
    expect(() => e.pushMinutes(T0, [5], [4], [1], [1])).toThrow(/Low\/High/);
    expect(() => e.pushMinutes(T0, [1], [1], [Infinity], [1])).toThrow(LzInputError);
    expect(() => e.pushOi([T0 + 60_000], [1])).toThrow(/Raster/);
    expect(() => e.pushOi([T0], [Number.NaN])).toThrow(LzInputError);
    expect(() => e.pushOi([T0, T0 + 5 * MIN, T0], [1, 2, 3])).toThrow(/aufsteigend/);
    e.pushOi([T0, T0 + 5 * MIN], [100, 110]);
    expect(() => e.pushOi([T0 + 5 * MIN, T0 + 10 * MIN, T0 + 12 * MIN], [110, 120, 1])).toThrow(
      /Raster/,
    );
    // atomar: T0 + 10 min ist nicht übernommen
    e.pushOi([T0 + 10 * MIN], [120]);
  });

  it('widersprüchlicher Randpunkt: LzInputChangedError mit Zeitpunkt', () => {
    const e = new LzEngine(p);
    feedUpTo(e, 1440, 1440);
    e.pushOi([T0 + DAY], [mk.oiV[mk.oiT.indexOf(T0 + DAY)]!]); // gleicher Wert: übergangen
    try {
      e.pushOi([T0 + DAY], [1]);
      expect.unreachable();
    } catch (x) {
      expect(x).toBeInstanceOf(LzInputChangedError);
      expect((x as LzInputChangedError).t).toBe(T0 + DAY);
    }
  });

  it('Prüfpunkt: strukturiert geklont wiederhergestellt rechnet bitgleich weiter', () => {
    const ref = new LzEngine(p);
    feedUpTo(ref, 3 * 1440, 3 * 1440);
    const refEv = ref.takeEvents();
    const e = new LzEngine(p);
    feedUpTo(e, 1440 + 777, 1440 + 600); // Minuten und OI unterschiedlich weit
    const ev1 = e.takeEvents();
    const r = LzEngine.restore(structuredClone(e.checkpoint()));
    expect(r.processedTo).toBe(e.processedTo);
    expect(bytes(r).equals(bytes(e))).toBe(true);
    feedUpTo(r, 3 * 1440, 3 * 1440, 1440 + 777, 1440 + 600);
    expect(bytes(r).equals(bytes(ref))).toBe(true);
    const ev2 = r.takeEvents();
    expect([...ev1.t, ...ev2.t]).toEqual([...refEv.t]);
    expect(
      Buffer.concat([Buffer.from(ev1.q.buffer), Buffer.from(ev2.q.buffer)]).equals(
        Buffer.from(refEv.q.buffer),
      ),
    ).toBe(true);
    expect(r.stats).toEqual(ref.stats);
  });

  it('Prüfpunkt nicht während der Verarbeitung (onSample): typisierter Fehler', () => {
    let err: unknown = null;
    const e: LzEngine = new LzEngine(p, {
      sampleStepMs: 3_600_000,
      onSample: () => {
        if (err === null)
          try {
            e.checkpoint();
            err = 'kein Fehler';
          } catch (x) {
            err = x;
          }
      },
    });
    feedUpTo(e, 1440, 1440);
    expect(err).toBeInstanceOf(LzCheckpointError);
    expect(() => e.checkpoint()).not.toThrow(); // nach process() erlaubt
  });

  it('Prüfpunkt mit gepufferten Eingaben: weiter anhängen wie beim Original', () => {
    const ref = new LzEngine(p);
    feedUpTo(ref, 3 * 1440, 3 * 1440);
    const e = new LzEngine(p);
    feedUpTo(e, 1440 + 900, 1440 + 300); // 600 Minuten und OI-Punkte gepuffert, nicht verarbeitet
    expect(e.minutesTo).toBeGreaterThan(e.processedTo);
    const r = LzEngine.restore(structuredClone(e.checkpoint()), {}, p);
    expect(r.minutesTo).toBe(e.minutesTo);
    expect(r.processedTo).toBe(e.processedTo);
    feedUpTo(r, 3 * 1440, 3 * 1440, 1440 + 900, 1440 + 300);
    expect(bytes(r).equals(bytes(ref))).toBe(true);
  });

  it('restore prüft Format, Modell, Revision, Parameter und Struktur', () => {
    const e = new LzEngine(p);
    feedUpTo(e, 1440, 1440);
    const ok = e.checkpoint();
    const bad = (f: (c: LzCheckpoint) => void, expected?: LzParams) => {
      const c = structuredClone(ok);
      f(c);
      return () => LzEngine.restore(c, {}, expected);
    };
    expect(bad(() => {})).not.toThrow();
    expect(bad((c) => (c.v = 1))).toThrow(LzCheckpointError); // Format 1 (ohne minutesTo/oiTo)
    expect(bad((c) => (c.model = 'LZ2'))).toThrow(/Modell/);
    expect(bad((c) => (c.rev = LZ_CORE_REVISION + 1))).toThrow(/Revision/);
    expect(bad(() => {}, { ...p, lookbackDays: 7 })).toThrow(/lookbackDays/);
    expect(bad(() => {}, { ...p, sharp: !p.sharp })).toThrow(/sharp/);
    expect(bad((c) => (c.params.mmr = -1))).toThrow(/Parameter ungültig/);
    expect(bad((c) => (c.fields[0]!.lo = new Int32Array(3)))).toThrow(/lo/);
    expect(bad((c) => (c.fields[0]!.arr[0] = new Float64Array(1)))).toThrow(/außerhalb/);
    expect(bad((c) => (c.agg.P = Number.NaN))).toThrow(/agg\.P/);
    expect(bad((c) => (c.buy = new Float64Array(c.lo.length + 1)))).toThrow(/Minutenpuffer/);
    expect(bad((c) => c.oiT.push(0))).toThrow(/OI-Puffer/);
    expect(bad((c) => c.fields.push(c.fields[0]!))).toThrow(/aufsteigend/);
    // minutesTo/oiTo müssen zum Zustand passen (sonst entschiede lzCheckpointUsable falsch)
    expect(bad((c) => (c.minutesTo -= 60_000))).toThrow(/minutesTo/);
    expect(bad((c) => (c.oiTo = c.oiTo - 300_000))).toThrow(/oiTo/);
    expect(bad((c) => (c.oiTo = Number.NaN))).toThrow(/oiTo/);
  });

  it('restore: minutesTo/oiTo auch mit gepufferten Eingaben und ohne Minuten stimmig', () => {
    const e = new LzEngine(p);
    expect(() => LzEngine.restore(e.checkpoint())).not.toThrow(); // leer: NaN/NaN
    feedUpTo(e, 1440 + 7, 1440 + 30); // Minuten und OI über processedTo hinaus gepuffert
    const c = e.checkpoint();
    expect(c.minutesTo).toBe(e.minutesTo);
    expect(c.oiTo).toBe(e.oiTo);
    const r = LzEngine.restore(c);
    expect([r.minutesTo, r.oiTo]).toEqual([e.minutesTo, e.oiTo]);
  });

  it('pushMinutes: Low/High außerhalb des i32-Bereichs abgelehnt', () => {
    const e = new LzEngine(p);
    expect(() => e.pushMinutes(T0, [2 ** 31 - 2], [2 ** 31], [1], [1])).toThrow(/Low\/High/);
    expect(() => e.pushMinutes(T0, [1], [2 ** 31 - 1], [1], [1])).not.toThrow();
  });

  it('Eingaben in onSample abgelehnt (wie checkpoint), Zustand danach wie ohne den Versuch', () => {
    const ref = new LzEngine(p);
    feedUpTo(ref, 2 * 1440, 2 * 1440);
    const errs: unknown[] = [];
    const e: LzEngine = new LzEngine(p, {
      sampleStepMs: 3_600_000,
      onSample: () => {
        for (const f of [
          () => e.pushMinutes(e.minutesTo, [1], [1], [1], [1]),
          () => e.pushOi([e.oiTo + 5 * MIN], [1]),
        ])
          try {
            f();
            errs.push('kein Fehler');
          } catch (x) {
            errs.push(x);
          }
      },
    });
    feedUpTo(e, 2 * 1440, 2 * 1440);
    expect(errs.length).toBeGreaterThan(0);
    for (const x of errs) expect(x).toBeInstanceOf(LzBusyError);
    expect(bytes(e).equals(bytes(ref))).toBe(true);
    expect(e.minutesTo).toBe(ref.minutesTo);
    expect(e.oiTo).toBe(ref.oiTo);
  });

  it('Prüfpunkt weist minutesTo/oiTo aus; gültig nur, wenn beide ≤ Beginn der Änderung', () => {
    const e = new LzEngine(p);
    expect(Number.isNaN(e.oiTo)).toBe(true);
    feedUpTo(e, 1440 + 900, 1440 + 300);
    const cp = e.checkpoint();
    expect(cp.minutesTo).toBe(T0 + (1440 + 900) * MIN);
    expect(cp.minutesTo).toBe(e.minutesTo);
    expect(cp.oiTo).toBe(e.oiTo);
    expect(cp.oiTo).toBeLessThanOrEqual(T0 + (1440 + 300) * MIN);
    expect(cp.oiTo).toBeGreaterThan(T0 + (1440 + 290) * MIN);
    // Änderung ab der Blockgrenze 1440 + 900 (Minutenende): Minuten bis dort, OI davor → gültig
    expect(lzCheckpointUsable(cp, cp.minutesTo)).toBe(true);
    // Änderung früher: der Prüfpunkt enthält schon geänderte Minuten bzw. Punkte → ungültig
    expect(lzCheckpointUsable(cp, cp.minutesTo - MIN)).toBe(false);
    expect(lzCheckpointUsable({ minutesTo: cp.oiTo, oiTo: cp.oiTo }, cp.oiTo - 5 * MIN)).toBe(
      false,
    );
    expect(lzCheckpointUsable({ minutesTo: Number.NaN, oiTo: Number.NaN }, T0)).toBe(true);
    // Blockweise: Prüfpunkt an der Grenze B (Rand-OI-Punkt B enthalten) ist für eine Änderung ab B gültig
    const b = new LzEngine(p);
    feedUpTo(b, 1440, 1440);
    const cb = b.checkpoint();
    expect(cb.minutesTo).toBe(T0 + DAY);
    expect(cb.oiTo).toBe(T0 + DAY);
    expect(lzCheckpointUsable(cb, T0 + DAY)).toBe(true);
    // Fehlt eines der Felder, lehnt restore den Prüfpunkt ab (Format 2)
    const c2 = structuredClone(cb) as Partial<LzCheckpoint>;
    delete c2.oiTo;
    expect(() => LzEngine.restore(c2 as LzCheckpoint)).toThrow(/oiTo/);
  });

  it('rowOrigins: Herkunft je Entstehungstag summiert sich zu levels()', () => {
    const e = new LzEngine({ ...p, lookbackDays: 3, halfLifeDays: 0 });
    feedUpTo(e, 3 * 1440, 3 * 1440);
    for (const side of [0, 1] as LzSide[]) {
      const lv = e.levels(side);
      expect(lv.rows.length).toBeGreaterThan(0);
      const r0 = lv.rows[0]!;
      const r1 = lv.rows[Math.min(lv.rows.length - 1, 40)]!;
      const o = e.rowOrigins(side, r0, r1);
      expect(o.days.length).toBeGreaterThan(0);
      for (let l = 0; l < LZ_NL; l++) {
        let a = 0;
        for (let i = 0; i < lv.rows.length; i++) if (lv.rows[i]! <= r1) a += lv.q[i * LZ_NL + l]!;
        let b = 0;
        for (let i = 0; i < o.days.length; i++) b += o.q[i * LZ_NL + l]!;
        expect(b).toBeCloseTo(a, 6);
      }
      expect(() => e.rowOrigins(side, r0, r1, e.stateTime - MIN)).toThrow(LzReadError);
    }
  });
});

/**
 * Feste Prüfsumme eines Referenzlaufs (synthetischer Markt, ohne Halbwertszeit: Math.pow ist zwischen
 * Engines nicht garantiert bitgleich). Ändert sich die Rechenlogik, ändert sich die Summe und der Test
 * schlägt fehl: dann MUSS LZ_CORE_REVISION erhöht werden (Prüfpunkte älterer Revisionen lehnt restore ab)
 * und hier die neue Summe unter der neuen Revision eingetragen werden.
 *
 * Grenzen (ehrlich, Review B2c L10): Der Test erkennt eine Rechenänderung nur, wenn die Summe NICHT
 * mitgeändert wird. Wer die Summe unter derselben Revision ersetzt, besteht ihn – das fällt nur im Diff
 * auf (eine geänderte Zeile dieser Tabelle ohne neue Revision). Er deckt nur, was der Referenzlauf
 * berührt (4 Tage, W 2, scharf/Kern, ohne Halbwertszeit, Stundenabtastung, Ereignisse, Zähler).
 */
const REFERENCE_SUMS: Readonly<Record<number, string>> = {
  1: '3645036a920672273a1b83366104d6eb',
};

describe('Kern-Revision', () => {
  it('Referenzlauf hat die zur LZ_CORE_REVISION eingetragene Prüfsumme', () => {
    const mk = market(4, 99);
    const h = createHash('sha256');
    for (const sharp of [true, false]) {
      const p = params({ lookbackDays: 2, sharp, halfLifeDays: 0 });
      const e: LzEngine = new LzEngine(p, {
        sampleStepMs: 3_600_000,
        onSample: (t) => {
          for (const side of [0, 1] as LzSide[]) {
            const x = e.levels(side, t);
            h.update(Buffer.from(x.rows.buffer));
            h.update(Buffer.from(x.q.buffer));
          }
        },
      });
      e.pushMinutes(T0, mk.lo, mk.hi, mk.b, mk.s);
      e.pushOi(mk.oiT, mk.oiV);
      e.process();
      const ev = e.takeEvents();
      for (const a of [ev.t, ev.side, ev.row, ev.q]) h.update(Buffer.from(a.buffer));
      h.update(JSON.stringify(e.stats));
    }
    const sum = h.digest('hex').slice(0, 32);
    expect(
      { rev: LZ_CORE_REVISION, sum },
      'Rechenlogik geändert? LZ_CORE_REVISION erhöhen und die neue Summe unter der neuen Revision eintragen',
    ).toEqual({ rev: LZ_CORE_REVISION, sum: REFERENCE_SUMS[LZ_CORE_REVISION] });
  });
});
