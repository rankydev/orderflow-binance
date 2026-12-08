// CVD-Divergenz am Level (docs/KONZEPT-CVD-DIVERGENZ.md): durchgerechnete Fälle, eingefrorene Entscheidung,
// Spiegelung, Lücke, Tageswechsel, mehrere Level, 4-h-Gruppe (hi4/lo4, Zulässigkeit, Scharfschalten), Test ohne
// Abschluss, Kausalität, fester Startpunkt, Stückelung, JSON-Rundlauf.
import fc from 'fast-check';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  DIV_DEFAULTS,
  DIV_RULE_VERSION,
  divConstantsJson,
  divergenceDays,
  divMarkerDay,
  DivergenceRunner,
  dayLevelsFromPrev,
  divArtAHolds,
  divCalcStart,
  initDivState,
  runDivergence,
  stepDivergence,
  type DayLevels,
  type DivCandle,
  type DivEvent,
  type DivMarker,
  type DivParams,
  type DivState,
} from '../src/cvd-div/index.ts';

const MIN = 60_000;
const DAY = 86_400_000;
const D0 = 20_600 * DAY; // ein beliebiger UTC-Tag
const L = 100_000; // Level in price_unit; Band ± 5 Bp = ± 50

/** Kerze mit Spanne 20 (ATR bleibt exakt 20): Hoch h, Schluss c. */
const k = (min: number, h: number, c: number, buy = 10, sell = 10, t0 = D0): DivCandle => ({
  t: t0 + min * MIN,
  h,
  l: h - 20,
  c,
  buy,
  sell,
});

const P = (over: Partial<DivParams> = {}): DivParams => ({ ...DIV_DEFAULTS, ...over });
const lv = (day: number, x: Partial<Omit<DayLevels, 'day'>>): DayLevels => ({
  day,
  pdh: null,
  pdl: null,
  vah: null,
  val: null,
  ...x,
});

const markers = (ev: readonly DivEvent[]): DivMarker[] =>
  ev.flatMap((e) => (e.type === 'marker' ? [e.marker] : []));
const tests = (ev: readonly DivEvent[]) => ev.filter((e) => e.type === 'test');
const seconds = (ev: readonly DivEvent[]) =>
  ev.flatMap((e) => (e.type === 'test' ? [e.second] : []));

/**
 * Grundfall (Konzept §5): pdh = 100 000, ATR 20, q 5 %, k = 3. Erster Test 00:60 (Hoch 100 010, gekauft), Abschluss
 * 00:61, Zweittest 00:80 (20 min nach dem ersten Hoch) mit Hoch 100 015 und Verkäufen. Σ Delta über (e1, e2] =
 * −10 + 18·0 − 50 = −60, Volumen 10 + 18·20 + 50 = 420, r = −14,3 % → Art A vorläufig zum Schluss von 00:80.
 * Eingefroren: c₀ = 100 000, ATR₀ = 20, x = 60 → bestätigt bei Schluss ≤ 99 940, verworfen bei Schluss ≥ 100 060.
 */
function base(after: DivCandle[] = [], at80: Partial<DivCandle> = {}): DivCandle[] {
  const xs: DivCandle[] = [];
  for (let m = 0; m < 60; m++) xs.push(k(m, 99_500, 99_490));
  xs.push(k(60, 100_010, 100_000, 100, 0)); // erster Test (Extrem P1 = 100 010)
  xs.push(k(61, 99_920, 99_905, 0, 10)); // klar weg: Schluss ≤ L − w − ATR = 99 930 → Abschluss
  for (let m = 62; m < 80; m++) xs.push(k(m, 99_920, 99_910));
  xs.push({ ...k(80, 100_015, 100_000, 0, 50), ...at80 }); // Zweittest
  return [...xs, ...after];
}
const pdhOnly = P({ levels: ['pdh'] });
const levelsPdh = (d: number) => lv(d, { pdh: L });

describe('CVD-Divergenz – Grundfall Widerstand (Art A)', () => {
  it('vorläufig zum Minutenschluss mit eingefrorenem c₀/ATR₀/x; bestätigt bei Schluss ≤ c₀ − 3·ATR₀', () => {
    const ev = runDivergence(pdhOnly, base([k(81, 99_960, 99_940)]), levelsPdh);
    const t = tests(ev);
    expect(t).toHaveLength(2);
    expect(t[0]).toMatchObject({ kind: 'pdh', side: 'up', second: false, start: D0 + 60 * MIN });
    expect(t[1]).toMatchObject({ second: true, e1: D0 + 60 * MIN, start: D0 + 80 * MIN });
    const ms = markers(ev);
    expect(ms.map((m) => [m.state, m.art])).toEqual([
      ['vorlaeufig', 'A'],
      ['bestaetigt', 'A'],
    ]);
    expect(ms[0]).toMatchObject({
      kind: 'pdh',
      side: 'up',
      level: L,
      band: 50,
      p1: 100_010,
      e1: D0 + 60 * MIN,
      p2: 100_015,
      e2: D0 + 80 * MIN,
      dC: -60,
      vol: 420,
      c0: 100_000,
      atr0: 20,
      x: 60,
      tProv: D0 + 81 * MIN,
    });
    expect(ms[0]!.r).toBeCloseTo(-60 / 420, 12);
    expect(ms[1]).toMatchObject({ tDecided: D0 + 82 * MIN, reason: null });
  });

  it('verworfen bei Schluss ≥ c₀ + 3·ATR₀ (Durchbruchrichtung)', () => {
    const ms = markers(runDivergence(pdhOnly, base([k(81, 100_070, 100_060)]), levelsPdh));
    expect(ms.at(-1)).toMatchObject({
      state: 'verworfen',
      reason: 'weiter',
      tDecided: D0 + 82 * MIN,
    });
  });

  it('nur der Schluss zählt: Docht über beide Schranken in derselben Minute entscheidet nichts', () => {
    const wide: DivCandle = {
      t: D0 + 81 * MIN,
      h: 100_200,
      l: 99_800,
      c: 100_000,
      buy: 10,
      sell: 10,
    };
    const ms = markers(runDivergence(pdhOnly, base([wide]), levelsPdh));
    expect(ms.map((m) => m.state)).toEqual(['vorlaeufig']);
  });

  it('Schranken bleiben eingefroren, auch wenn die ATR danach wächst', () => {
    const wide = (m: number): DivCandle => ({
      t: D0 + m * MIN,
      h: 100_050,
      l: 99_960,
      c: 100_000,
      buy: 10,
      sell: 10,
    });
    const ms = markers(
      runDivergence(
        pdhOnly,
        base([wide(81), wide(82), wide(83), k(84, 99_960, 99_940)]),
        levelsPdh,
      ),
    );
    expect(ms.at(-1)).toMatchObject({ state: 'bestaetigt', x: 60, tDecided: D0 + 85 * MIN });
  });

  it('nach „vorläufig" wird nichts nachgezogen: neues Hoch mit Kauf ändert den Marker nicht', () => {
    const ms = markers(
      runDivergence(
        pdhOnly,
        base([k(81, 100_030, 100_015, 500, 0), k(82, 99_960, 99_940)]),
        levelsPdh,
      ),
    );
    expect(ms.map((m) => m.state)).toEqual(['vorlaeufig', 'bestaetigt']);
    expect(ms[1]).toMatchObject({ p2: 100_015, dC: -60, vol: 420 });
  });

  it('abgelaufen 60 min nach „vorläufig" ohne Entscheidung', () => {
    const after: DivCandle[] = [];
    for (let m = 81; m <= 150; m++) after.push(k(m, 100_010, 100_000));
    const ms = markers(runDivergence(pdhOnly, base(after), levelsPdh));
    expect(ms.at(-1)).toMatchObject({ state: 'abgelaufen', tDecided: D0 + 141 * MIN });
    expect(ms).toHaveLength(2);
  });

  it('kein Marker unter der Schwelle q; der Zweittest zählt trotzdem', () => {
    const ev = runDivergence(P({ levels: ['pdh'], q: 0.2 }), base(), levelsPdh);
    expect(markers(ev)).toHaveLength(0);
    expect(seconds(ev)).toEqual([false, true]);
  });

  it('keine Art B: CVD höher, Preis unter dem alten Hoch → kein Marker', () => {
    const ev = runDivergence(
      pdhOnly,
      base([], { h: 99_990, l: 99_970, c: 99_980, buy: 200, sell: 0 }),
      levelsPdh,
    );
    expect(markers(ev)).toHaveLength(0);
  });

  it('Mindestabstand 15 min: Wiederanlauf 14 min nach dem ersten Extrem hat keinen Vergleichspunkt', () => {
    const ys = base()
      .slice(0, 62)
      .concat(Array.from({ length: 12 }, (_, i) => k(62 + i, 99_920, 99_910)))
      .concat([k(74, 100_015, 100_000, 0, 50)]);
    const ev = runDivergence(pdhOnly, ys, levelsPdh);
    expect(seconds(ev)).toEqual([false, false]);
    expect(markers(ev)).toHaveLength(0);
  });

  it('Durchbruch statt Test: Extrem > L + w + 1 ATR (100 070) ist kein Vergleichspunkt, liefert keinen Marker', () => {
    const a = runDivergence(
      pdhOnly,
      base().map((c) => (c.t === D0 + 60 * MIN ? k(60, 100_200, 100_190, 100, 0) : c)),
      levelsPdh,
    );
    expect(a.find((e) => e.type === 'test_end')).toMatchObject({ broken: true, p: 100_200 });
    // (der Rücklauf von oben ist zusätzlich ein Test der Unterstützungsseite)
    expect(
      tests(a).flatMap((e) => (e.type === 'test' && e.side === 'up' ? [e.second] : [])),
    ).toEqual([false, false]);
    expect(markers(a)).toHaveLength(0);
    const b = runDivergence(pdhOnly, base([], { h: 100_080, l: 100_060, c: 100_060 }), levelsPdh);
    expect(seconds(b)).toEqual([false, true]);
    expect(markers(b)).toHaveLength(0);
  });

  it('Test ohne Abschluss: kein Zweittest, solange der Kurs nicht klar weg war', () => {
    const xs: DivCandle[] = [];
    for (let m = 0; m < 60; m++) xs.push(k(m, 99_500, 99_490));
    xs.push(k(60, 100_010, 100_000, 100, 0));
    for (let m = 61; m < 120; m++) xs.push(k(m, 99_990, 99_975, 0, 30)); // Schluss > 99 930
    xs.push(k(120, 100_020, 100_010, 0, 50));
    const ev = runDivergence(pdhOnly, xs, levelsPdh);
    expect(tests(ev)).toHaveLength(1);
    expect(ev.some((e) => e.type === 'test_end')).toBe(false);
    expect(markers(ev)).toHaveLength(0);
  });

  it('ohne ATR (zu wenig Kerzen) keine Tests', () => {
    const xs = base().slice(50); // erst ab 00:50 → ATR ab 01:20, erster Test 00:60 ungezählt
    const ev = runDivergence(pdhOnly, xs, levelsPdh);
    expect(seconds(ev).every((x) => !x)).toBe(true);
    expect(markers(ev)).toHaveLength(0);
  });

  it('Parameter: Höchstabstand größer als das Fenster des gleitenden Extrems wird abgelehnt', () => {
    expect(() => initDivState(P({ maxAgeMin: 300 }))).toThrow();
    expect(() => initDivState(P({ decideAtr: 0 }))).toThrow();
  });
});

/** Spiegelung um a: Preis p → 2a − p, Hoch ↔ Tief, Kauf ↔ Verkauf. */
const mirror = (c: DivCandle, a = L): DivCandle => ({
  t: c.t,
  h: 2 * a - c.l,
  l: 2 * a - c.h,
  c: 2 * a - c.c,
  buy: c.sell,
  sell: c.buy,
});
const shape = (m: DivMarker) => [m.state, m.reason, m.tProv, m.tDecided, m.vol, m.x];

describe('CVD-Divergenz – Spiegelung (Unterstützung)', () => {
  const cases: [string, DivCandle[]][] = [
    ['bestätigt', base([k(81, 99_960, 99_940)])],
    ['verworfen', base([k(81, 100_070, 100_060)])],
    ['abgelaufen', base(Array.from({ length: 70 }, (_, i) => k(81 + i, 100_010, 100_000)))],
  ];
  for (const [name, xs] of cases)
    it(`${name}: gespiegelt gleiche Zustände, Seite down, ΔC mit umgekehrtem Vorzeichen`, () => {
      const up = markers(runDivergence(pdhOnly, xs, levelsPdh));
      const dn = markers(
        runDivergence(
          P({ levels: ['pdl'] }),
          xs.map((c) => mirror(c)),
          (d) => lv(d, { pdl: L }),
        ),
      );
      expect(up.length).toBeGreaterThan(0);
      expect(dn.map(shape)).toEqual(up.map(shape));
      expect(dn.map((m) => m.dC)).toEqual(up.map((m) => -m.dC));
      expect(dn.every((m) => m.side === 'down' && m.kind === 'pdl')).toBe(true);
      expect(dn.map((m) => [m.p1, m.p2, m.c0])).toEqual(
        up.map((m) => [2 * L - m.p1, 2 * L - m.p2, 2 * L - m.c0]),
      );
    });
});

describe('CVD-Divergenz – Lücken, Tageswechsel, mehrere Level', () => {
  it('Datenlücke: offener Marker → keine Aussage, Vergleichstests vergessen', () => {
    const xs = base([k(83, 100_000, 99_990), k(84, 99_920, 99_905)]); // 00:81, 00:82 fehlen
    const ev = runDivergence(pdhOnly, xs, levelsPdh);
    expect(ev.find((e) => e.type === 'gap')).toMatchObject({ t: D0 + 83 * MIN, missingMin: 2 });
    expect(markers(ev).at(-1)).toMatchObject({
      state: 'keine_aussage',
      reason: 'luecke',
      tDecided: D0 + 83 * MIN,
    });
    expect(ev.filter((e) => e.type === 'test_cut')).toHaveLength(1);
  });

  it('nach einer Lücke erst wieder Tests, wenn ATR (30 Kerzen) und Scharfschalten neu erfüllt sind', () => {
    const xs = base().slice(0, 61);
    for (let m = 100; m < 129; m++) xs.push(k(m, 99_500, 99_490));
    xs.push(k(129, 100_010, 100_000)); // 29 Kerzen nach der Lücke → kein ATR → kein Test
    expect(tests(runDivergence(pdhOnly, xs, levelsPdh))).toHaveLength(1);
  });

  it('Tageswechsel: alle Tracker neu, Test vom Vortag ist kein Vergleich; offene Marker laufen weiter', () => {
    // erster Test 22:40, Zweittest 23:00 → vorläufig 23:01; Entscheidung erst 00:00-Kerze des Folgetags
    const t0 = D0 + 21 * 60 * MIN;
    const xs: DivCandle[] = [];
    for (let m = 0; m < 100; m++) xs.push(k(m, 99_500, 99_490, 10, 10, t0)); // 21:00 … 22:39
    xs.push(k(100, 100_010, 100_000, 100, 0, t0)); // 22:40
    xs.push(k(101, 99_920, 99_905, 0, 10, t0));
    for (let m = 102; m < 120; m++) xs.push(k(m, 99_920, 99_910, 10, 10, t0));
    xs.push(k(120, 100_015, 100_000, 0, 50, t0)); // 23:00 Zweittest → vorläufig
    for (let m = 121; m < 180; m++) xs.push(k(m, 100_010, 100_000, 10, 10, t0)); // bis 23:59
    xs.push(k(180, 99_960, 99_940, 10, 10, t0)); // 00:00 Folgetag: Schluss ≤ 99 940 → bestätigt
    xs.push(k(181, 99_920, 99_905, 10, 10, t0)); // scharf am neuen pdh
    for (let m = 182; m < 200; m++) xs.push(k(m, 99_920, 99_910, 10, 10, t0));
    xs.push(k(200, 100_015, 100_000, 0, 50, t0)); // 00:20 am neuen pdh: erster Test des Tages
    const ev = runDivergence(pdhOnly, xs, (d) => lv(d, { pdh: L }));
    const ms = markers(ev);
    expect(ms.map((m) => m.state)).toEqual(['vorlaeufig', 'bestaetigt']);
    expect(ms[1]!.tDecided).toBe(D0 + DAY + MIN);
    expect(seconds(ev)).toEqual([false, true, false]);
    expect(ev.find((e) => e.type === 'test_cut')).toMatchObject({ why: 'tag', t: D0 + DAY });
  });

  it('ohne Vortags-Level (null) keine Tests an pdh; Level eines anderen Tages werden ignoriert', () => {
    expect(tests(runDivergence(pdhOnly, base(), (d) => lv(d, {})))).toHaveLength(0);
    expect(tests(runDivergence(pdhOnly, base(), (d) => lv(d - 1, { pdh: L })))).toHaveLength(0);
  });

  it('mehrere Level gleichzeitig: pdh und VAH im selben Band → je ein Marker zur selben Minute', () => {
    const ev = runDivergence(P({ levels: ['pdh', 'vah'] }), base([k(81, 99_960, 99_940)]), (d) =>
      lv(d, { pdh: L, vah: L + 20 }),
    );
    const prov = markers(ev).filter((m) => m.state === 'vorlaeufig');
    expect(prov.map((m) => m.kind).sort()).toEqual(['pdh', 'vah']);
    expect(new Set(prov.map((m) => m.tProv)).size).toBe(1);
    expect(tests(ev).every((e) => e.type === 'test' && e.side === 'up')).toBe(true);
  });

  it('Standard: nur Vortags-Level (4-h-Gruppe aus)', () => {
    expect(DIV_DEFAULTS.levels).toEqual(['pdh', 'pdl', 'vah', 'val']);
  });
});

describe('CVD-Divergenz – 4-h-Gruppe', () => {
  const hi4 = P({ levels: ['hi4'] });
  /**
   * 0..249 ruhig bei 99 000 (Hoch 99 010), außer Minute `hm` mit Hoch 99 600 (das 4-h-Hoch). Test 1 an Minute 250
   * (Hoch `h1`), Abschluss 251, ruhig bis 269, Zweittest 270 (Hoch `h2`, Verkäufe).
   */
  function ext(hm: number, h1: number, h2: number): DivCandle[] {
    const xs: DivCandle[] = [];
    for (let m = 0; m < 250; m++) xs.push(m === hm ? k(m, 99_600, 99_590) : k(m, 99_010, 99_000));
    xs.push(k(250, h1, h1 - 10, 100, 0));
    xs.push(k(251, 99_010, 99_000, 0, 10));
    for (let m = 252; m < 270; m++) xs.push(k(m, 99_010, 99_000));
    xs.push(k(270, h2, h2 - 10, 0, 50));
    return xs;
  }

  it('zulässig: altes 4-h-Hoch (170 min alt, nicht vom ersten Test gesetzt) → Zweittest und Marker', () => {
    const ev = runDivergence(hi4, ext(100, 99_590, 99_595), () => null);
    expect(tests(ev).map((e) => e.type === 'test' && [e.kind, e.level, e.second])).toEqual([
      ['hi4', 99_600, false],
      ['hi4', 99_600, true],
    ]);
    expect(markers(ev)[0]).toMatchObject({
      kind: 'hi4',
      p1: 99_590,
      p2: 99_595,
      dC: -60,
      vol: 420,
    });
  });

  it('unzulässig: erster Test setzt das 4-h-Hoch selbst (gewöhnliches Doppelhoch)', () => {
    const ev = runDivergence(hi4, ext(100, 99_620, 99_625), () => null);
    expect(seconds(ev)).toEqual([false, false]);
    expect(markers(ev)).toHaveLength(0);
  });

  it('unzulässig: 4-h-Hoch beim Zweittest jünger als 60 min', () => {
    const ev = runDivergence(hi4, ext(230, 99_590, 99_595), () => null);
    expect(seconds(ev)).toEqual([false, false]);
  });

  it('lo4 gespiegelt: gleiche Tests und Marker', () => {
    const up = runDivergence(hi4, ext(100, 99_590, 99_595), () => null);
    const dn = runDivergence(
      P({ levels: ['lo4'] }),
      ext(100, 99_590, 99_595).map((c) => mirror(c, 99_000)),
      () => null,
    );
    expect(seconds(dn)).toEqual(seconds(up));
    expect(markers(dn).map(shape)).toEqual(markers(up).map(shape));
    expect(markers(dn)[0]).toMatchObject({ kind: 'lo4', side: 'down', p1: 2 * 99_000 - 99_590 });
  });

  it('fällt das alte Hoch aus dem Fenster und liegt der Kurs dann direkt am Level: nicht mehr scharf', () => {
    const xs: DivCandle[] = [];
    for (let m = 0; m < 300; m++) xs.push(m === 0 ? k(m, 99_600, 99_590) : k(m, 99_010, 99_000));
    expect(tests(runDivergence(hi4, xs, () => null))).toHaveLength(0);
  });

  it('fällt das alte Hoch aus dem Fenster, bleibt der Kurs aber klar darunter: bleibt scharf', () => {
    // 00:00 Hoch 99 600, 00:50 Hoch 99 300; ab 04:01 ist 99 300 das Level, Schluss 99 000 ist klar darunter
    const xs: DivCandle[] = [];
    for (let m = 0; m < 245; m++)
      xs.push(
        m === 0 ? k(m, 99_600, 99_590) : m === 50 ? k(m, 99_300, 99_290) : k(m, 99_010, 99_000),
      );
    xs.push(k(245, 99_290, 99_280)); // Anlauf an 99 300 − 49,65
    const ev = runDivergence(hi4, xs, () => null);
    expect(tests(ev)).toHaveLength(1);
    expect(tests(ev)[0]).toMatchObject({ level: 99_300 });
  });
});

// ------------------------------------------------------------------------------------------------ Eigenschaften

/** einfacher, fester Zufallsgenerator (LCG) für lange Pfade */
function lcg(seed: number) {
  let x = seed >>> 0;
  return () => (x = (Math.imul(x, 1_664_525) + 1_013_904_223) >>> 0) / 2 ** 32;
}
/** Pfad um L über `days` Tage mit seltenen Lücken */
function path(seed: number, days: number): DivCandle[] {
  const rnd = lcg(seed);
  const out: DivCandle[] = [];
  let px = L;
  for (let t = D0; t < D0 + days * DAY; t += MIN) {
    if (rnd() < 0.0007) continue;
    px = Math.max(L - 1500, Math.min(L + 1500, px + Math.round((rnd() - 0.5) * 70)));
    const rng = Math.round(rnd() * 60);
    const h = px + Math.round(rnd() * rng);
    out.push({
      t,
      h,
      l: h - rng,
      c: Math.max(h - rng, Math.min(h, px)),
      buy: Math.round(rnd() * 200),
      sell: Math.round(rnd() * 200),
    });
  }
  return out;
}
const params = P({ q: 0.02, levels: ['pdh', 'pdl', 'vah', 'val', 'hi4', 'lo4'] });
const levelsOf = (d: number) => lv(d, { pdh: L + 200, pdl: L - 400, vah: L - 100, val: L - 800 });
const strip = (m: DivMarker) => ({ ...m, id: 0 });

describe('CVD-Divergenz – Kausalität, Reinheit, Stückelung, fester Startpunkt', () => {
  /** zufälliger Pfad um L mit gelegentlichen Lücken und einem Tageswechsel */
  const arbPath = fc
    .array(
      fc.record({
        step: fc.integer({ min: -60, max: 60 }),
        rng: fc.integer({ min: 0, max: 80 }),
        up: fc.integer({ min: 0, max: 60 }),
        buy: fc.integer({ min: 0, max: 200 }),
        sell: fc.integer({ min: 0, max: 200 }),
        skip: fc.integer({ min: 0, max: 199 }),
      }),
      { minLength: 100, maxLength: 700 },
    )
    .map((xs) => {
      let px = L - 300;
      let t = D0 + 23 * 60 * MIN - 200 * MIN;
      const out: DivCandle[] = [];
      for (const x of xs) {
        t += x.skip === 0 ? 3 * MIN : MIN;
        px = Math.max(L - 1500, Math.min(L + 1500, px + x.step));
        const h = px + Math.min(x.up, x.rng);
        const l = h - x.rng;
        out.push({ t, h, l, c: Math.max(l, Math.min(h, px)), buy: x.buy, sell: x.sell });
      }
      return out;
    });

  it('Ergebnis bis t ändert sich nicht durch angehängte Kerzen', () => {
    fc.assert(
      fc.property(arbPath, fc.nat(), (xs, cut) => {
        const m = 1 + (cut % (xs.length - 1));
        const full = runDivergence(params, xs, levelsOf);
        const part = runDivergence(params, xs.slice(0, m), levelsOf);
        expect(full.filter((e) => e.t <= xs[m - 1]!.t + MIN)).toEqual(part);
        expect(full.slice(0, part.length)).toEqual(part);
      }),
      { numRuns: 60 },
    );
  });

  it('stepDivergence verändert den Eingabezustand nicht; Runner, Stückelung und JSON-Rundlauf ergeben dasselbe', () => {
    fc.assert(
      fc.property(arbPath, fc.nat(), (xs, cut) => {
        const m = cut % xs.length;
        let st = initDivState(params);
        const evStep: DivEvent[] = [];
        for (const c of xs) {
          const before = JSON.stringify(st);
          const r = stepDivergence(st, c, levelsOf(Math.floor(c.t / DAY)));
          expect(JSON.stringify(st)).toBe(before);
          st = r.state;
          evStep.push(...r.events);
        }
        expect(evStep).toEqual(runDivergence(params, xs, levelsOf));
        // Unterbrechen, Zustand als JSON hin und zurück (Naht API/Browser), weiterrechnen
        const r1 = new DivergenceRunner(params);
        const ev1: DivEvent[] = [];
        for (const c of xs.slice(0, m)) ev1.push(...r1.push(c, levelsOf(Math.floor(c.t / DAY))));
        let s2 = JSON.parse(JSON.stringify(r1.snapshot())) as DivState;
        for (const c of xs.slice(m)) {
          const r = stepDivergence(s2, c, levelsOf(Math.floor(c.t / DAY)));
          s2 = r.state;
          ev1.push(...r.events);
        }
        expect(ev1).toEqual(evStep);
      }),
      { numRuns: 40 },
    );
  });

  it('Zustände monoton: je Marker ein vorläufig, höchstens eine Entscheidung, frühestens eine Minute später', () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      const seen = new Map<number, DivMarker[]>();
      for (const e of runDivergence(params, path(seed, 3), levelsOf))
        if (e.type === 'marker')
          seen.set(e.marker.id, [...(seen.get(e.marker.id) ?? []), e.marker]);
      expect(seen.size).toBeGreaterThan(0);
      for (const a of seen.values()) {
        expect(a[0]!.state).toBe('vorlaeufig');
        expect(a.length).toBeLessThanOrEqual(2);
        if (a.length === 2) {
          expect(a[1]!.state).not.toBe('vorlaeufig');
          if (a[1]!.state !== 'keine_aussage')
            expect(a[1]!.tDecided! - a[0]!.tProv).toBeGreaterThanOrEqual(MIN);
        }
      }
    }
  });

  it('fester Startpunkt: Rechnung ab divCalcStart(Tag) oder früher liefert für den Tag dieselben Marker', () => {
    const ofDay = (ev: DivEvent[], day: number) => {
      const ms = markers(ev);
      const ids = new Set(
        ms.filter((m) => m.tProv > day * DAY && m.tProv <= (day + 1) * DAY).map((m) => m.id),
      );
      return ms.filter((m) => ids.has(m.id)).map(strip);
    };
    let total = 0;
    for (const seed of [11, 12, 13, 14, 15, 16]) {
      const xs = path(seed, 3);
      const full = runDivergence(params, xs, levelsOf);
      for (const day of [20_601, 20_602]) {
        const want = ofDay(full, day);
        total += want.length;
        for (const start of [
          divCalcStart(day, params),
          divCalcStart(day, params) - 7 * 60 * MIN,
          (day - 1) * DAY,
        ]) {
          const part = runDivergence(
            params,
            xs.filter((c) => c.t >= start),
            levelsOf,
          );
          expect(ofDay(part, day)).toEqual(want);
        }
      }
    }
    expect(total).toBeGreaterThan(0);
  });

  it('wirft bei nicht aufsteigenden Kerzen oder ungültiger Kerze', () => {
    const r = new DivergenceRunner(params);
    r.push(k(0, 99_500, 99_490), null);
    expect(() => r.push(k(0, 99_500, 99_490), null)).toThrow();
    expect(() => r.push({ ...k(1, 99_500, 99_490), c: 99_600 }, null)).toThrow();
    expect(() => r.push({ ...k(1, 99_500, 99_490), t: D0 + MIN + 1 }, null)).toThrow();
  });
});

describe('Vortags-Level', () => {
  it('pdh/pdl aus den Kerzen, VAH/VAL aus dem Profil (vpLevelPrices, Zeilenmitte)', () => {
    const x = dayLevelsFromPrev(
      7,
      [
        { h: 105, l: 95 },
        { h: 110, l: 99 },
      ],
      { rowPx: 10, px: [80, 90, 100, 110], buy: [1, 5, 50, 2], sell: [1, 5, 40, 2] },
    );
    expect(x).toMatchObject({ day: 7, pdh: 110, pdl: 95 });
    expect(x.val! <= 105 && x.vah! >= 105).toBe(true);
    expect(dayLevelsFromPrev(7, [], null)).toEqual({
      day: 7,
      pdh: null,
      pdl: null,
      vah: null,
      val: null,
    });
  });
});

describe('Festschreibung und Tagesrechnung', () => {
  it('Regelversion und Prüfsumme der Konstanten sind eingefroren (Änderung = neue Regelversion)', () => {
    expect(DIV_RULE_VERSION).toBe('cvd-div-1');
    expect(createHash('sha256').update(divConstantsJson()).digest('hex')).toBe(
      '5a34ca4e45490fce999e7573b3cb3006b218dce2a7e916292c5bfe60f3d07ff9',
    );
  });

  it('Tag eines Markers = Tag der Kerze vor tProv (Kerze 23:59 → Vortag)', () => {
    expect(divMarkerDay({ tProv: D0 + DAY })).toBe(20_600);
    expect(divMarkerDay({ tProv: D0 + DAY + MIN })).toBe(20_601);
  });

  it('divergenceDays: mehrere Tage in einem Lauf = jeder Tag einzeln; Vorlauf-Marker verworfen', () => {
    let total = 0;
    for (const seed of [21, 22, 23, 24]) {
      const xs = path(seed, 4);
      const all = divergenceDays(params, xs, levelsOf, 20_601, 20_603);
      const single = [20_601, 20_602, 20_603].flatMap(
        (d) => divergenceDays(params, xs, levelsOf, d, d).markers,
      );
      expect(all.markers.map(strip)).toEqual(single.map(strip));
      expect(all.markers.every((m) => divMarkerDay(m) >= 20_601 && divMarkerDay(m) <= 20_603)).toBe(
        true,
      );
      // derselbe Tag, Lauf früher begonnen (Ausschnitt egal)
      const early = divergenceDays(params, xs, levelsOf, 20_600, 20_603).markers.filter(
        (m) => divMarkerDay(m) >= 20_601,
      );
      expect(early.map(strip)).toEqual(all.markers.map(strip));
      total += all.markers.length;
    }
    expect(total).toBeGreaterThan(0);
  });

  it('divergenceDays: Lücken im Tagesbereich werden gemeldet, computedTo = Schluss der letzten Kerze', () => {
    const xs = base([k(83, 100_000, 99_990)]); // 00:81, 00:82 fehlen
    const r = divergenceDays(pdhOnly, xs, levelsPdh, 20_600, 20_600);
    expect(r.gaps).toEqual([{ from: D0 + 81 * MIN, to: D0 + 83 * MIN }]);
    expect(r.computedTo).toBe(D0 + 84 * MIN);
    expect(r.markers.at(-1)).toMatchObject({ state: 'keine_aussage', reason: 'luecke' });
  });
});

describe('Festwert der Rechenlogik (cvd-div-1)', () => {
  // Fester Pfad (4 Tage, mit Lücken) → Hash aller Ereignisse. Scheitert dieser Test, hat sich das Verhalten der Regel
  // geändert: dann ist es eine NEUE Regelversion (DIV_RULE_VERSION anheben, Festschreibung im Konzept §12 neu, neuer
  // Stichtag) – nicht einfach den Festwert ersetzen.
  const levels = (d: number) => lv(d, { pdh: L + 200, pdl: L - 400, vah: L - 100, val: L - 800 });
  const hashOf = (p: DivParams) =>
    createHash('sha256')
      .update(JSON.stringify(runDivergence(p, path(4242, 4), levels)))
      .digest('hex');
  it('Startwerte: Ereignisse unverändert', () => {
    const ev = runDivergence(DIV_DEFAULTS, path(4242, 4), levels);
    expect(markers(ev).length).toBeGreaterThan(0);
    expect(hashOf(DIV_DEFAULTS)).toBe(
      '538c794e783cfdd64750fdaf7d044f7ed39939a423cecfaa93f964231638a035',
    );
  });
  it('q 3 % mit 4-h-Gruppe: Ereignisse unverändert', () => {
    const p = P({ q: 0.03, levels: ['pdh', 'pdl', 'vah', 'val', 'hi4', 'lo4'] });
    expect(
      markers(runDivergence(p, path(4242, 4), levels)).some(
        (m) => m.kind === 'hi4' || m.kind === 'lo4',
      ),
    ).toBe(true);
    expect(hashOf(p)).toBe('007b6a788711888e88c09f3d679aa6cbd7160364ddb32848a301e86e490c5371');
  });
});

describe('Grenze der Art-Bedingung (divArtAHolds, eingefroren)', () => {
  it('Seite up: P₂ = P₁ und P₂ = P₁ − ε gelten noch („≥"), knapp darunter nicht; r = −q gilt noch („≤")', () => {
    // P₁ 100 000, ε 5, q 5 %
    expect(divArtAHolds('up', 100_000, 100_000, -0.05, 0.05, 5)).toBe(true);
    expect(divArtAHolds('up', 100_000, 99_995, -0.06, 0.05, 5)).toBe(true);
    expect(divArtAHolds('up', 100_000, 99_994, -0.06, 0.05, 5)).toBe(false);
    expect(divArtAHolds('up', 100_000, 100_000, -0.049, 0.05, 5)).toBe(false);
  });
  it('Seite down gespiegelt: P₂ = P₁ und P₂ = P₁ + ε gelten noch („≤"), r = +q gilt noch („≥")', () => {
    expect(divArtAHolds('down', 100_000, 100_000, 0.05, 0.05, 5)).toBe(true);
    expect(divArtAHolds('down', 100_000, 100_005, 0.06, 0.05, 5)).toBe(true);
    expect(divArtAHolds('down', 100_000, 100_006, 0.06, 0.05, 5)).toBe(false);
    expect(divArtAHolds('down', 100_000, 100_000, 0.049, 0.05, 5)).toBe(false);
  });
});
