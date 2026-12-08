// CVD-Divergenz am Level (docs/KONZEPT-CVD-DIVERGENZ.md): durchgerechnete Fälle, Spiegelung, Lücke, Tageswechsel,
// mehrere Level, Test ohne Abschluss, Kausalität und Stückelung.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  DIV_DEFAULTS,
  DivergenceRunner,
  dayLevelsFromPrev,
  initDivState,
  runDivergence,
  stepDivergence,
  type DayLevels,
  type DivCandle,
  type DivEvent,
  type DivLevelKind,
  type DivMarker,
  type DivParams,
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

/**
 * Grundfall (Konzept §5, Beispiel): pdh = 100 000, ATR 20. Erster Test 00:60 (Hoch 100 010, stark gekauft), Abschluss
 * 00:61, Zweittest 00:70 mit Hoch 100 015 und Verkäufen. Σ Delta über (e1, e2] = −10 + 0 − 50 = −60, Volumen 220,
 * r = −27,3 % → Art A vorläufig zum Schluss von 00:70.
 */
function base(after: DivCandle[] = [], at70: Partial<DivCandle> = {}): DivCandle[] {
  const xs: DivCandle[] = [];
  for (let m = 0; m < 60; m++) xs.push(k(m, 99_500, 99_490));
  xs.push(k(60, 100_010, 100_000, 100, 0)); // erster Test (Extrem P1 = 100 010)
  xs.push(k(61, 99_920, 99_905, 0, 10)); // klar weg: Schluss ≤ L − w − ATR = 99 930 → Abschluss
  for (let m = 62; m < 70; m++) xs.push(k(m, 99_920, 99_910));
  xs.push({ ...k(70, 100_015, 100_000, 0, 50), ...at70 }); // Zweittest
  return [...xs, ...after];
}
const pdhOnly = P({ levels: ['pdh'] });
const levelsPdh = (d: number) => lv(d, { pdh: L });

describe('CVD-Divergenz – Grundfall Widerstand (Art A)', () => {
  it('vorläufig zum Minutenschluss, bestätigt beim Rücksetzer um 1 ATR', () => {
    const ev = runDivergence(pdhOnly, base([k(71, 100_000, 99_990)]), levelsPdh);
    const t = tests(ev);
    expect(t).toHaveLength(2);
    expect(t[0]).toMatchObject({ kind: 'pdh', side: 'up', second: false, start: D0 + 60 * MIN });
    expect(t[1]).toMatchObject({ second: true, e1: D0 + 60 * MIN, start: D0 + 70 * MIN });
    const ms = markers(ev);
    expect(ms.map((m) => [m.state, m.art])).toEqual([
      ['vorlaeufig', 'A'],
      ['bestaetigt', 'A'],
    ]);
    const [prov, conf] = ms;
    expect(prov).toMatchObject({
      kind: 'pdh',
      side: 'up',
      level: L,
      band: 50,
      p1: 100_010,
      e1: D0 + 60 * MIN,
      p2: 100_015,
      e2: D0 + 70 * MIN,
      dC: -60,
      vol: 220,
      tProv: D0 + 71 * MIN,
    });
    expect(prov!.r).toBeCloseTo(-60 / 220, 12);
    expect(conf).toMatchObject({ tDecided: D0 + 72 * MIN, reason: null });
  });

  it('verworfen bei Durchbruch: Schluss > max(P1, L + w) + 1 ATR = 100 070', () => {
    const ms = markers(runDivergence(pdhOnly, base([k(71, 100_100, 100_095)]), levelsPdh));
    expect(ms.at(-1)).toMatchObject({
      state: 'verworfen',
      reason: 'durchbruch',
      tDecided: D0 + 72 * MIN,
    });
  });

  it('verworfen, wenn die Bedingung am neuen Extrem nicht mehr gilt (CVD holt auf)', () => {
    // 00:71 neues Hoch 100 030 mit 500 Kauf: ΔC = −60 + 500 > 0 → Art A gilt nicht mehr; kein Durchbruch (100 015 ≤ 100 070)
    const ms = markers(runDivergence(pdhOnly, base([k(71, 100_030, 100_015, 500, 0)]), levelsPdh));
    expect(ms.map((m) => [m.art, m.state, m.reason])).toEqual([
      ['A', 'vorlaeufig', null],
      ['A', 'verworfen', 'bedingung'],
    ]);
    expect(ms[1]).toMatchObject({ p2: 100_030, e2: D0 + 71 * MIN, dC: 440, vol: 720 });
  });

  it('abgelaufen 30 min nach „vorläufig" ohne Entscheidung', () => {
    const after: DivCandle[] = [];
    for (let m = 71; m <= 110; m++) after.push(k(m, 100_010, 100_000));
    const ms = markers(runDivergence(pdhOnly, base(after), levelsPdh));
    expect(ms.at(-1)).toMatchObject({ state: 'abgelaufen', tDecided: D0 + 101 * MIN });
    expect(ms).toHaveLength(2);
  });

  it('Art B: CVD höher, Preis bleibt unter dem alten Hoch (P2 < P1 − ε)', () => {
    // Zweittest mit Hoch 99 990 (im Band, < 100 010 − 5) und 100 Kauf: ΔC = −10 + 100 = 90, V = 270
    const ev = runDivergence(
      pdhOnly,
      base([], { h: 99_990, l: 99_970, c: 99_980, buy: 100, sell: 0 }),
      levelsPdh,
    );
    const ms = markers(ev);
    expect(ms[0]).toMatchObject({ art: 'B', state: 'vorlaeufig', p2: 99_990, dC: 90, vol: 270 });
  });

  it('kein Marker unter der Schwelle q', () => {
    // r = −60/220 = −27 % → mit q = 30 % kein Marker, der Zweittest zählt trotzdem
    const ev = runDivergence(P({ levels: ['pdh'], q: 0.3 }), base(), levelsPdh);
    expect(markers(ev)).toHaveLength(0);
    expect(tests(ev).filter((e) => e.type === 'test' && e.second)).toHaveLength(1);
  });

  it('Zweittest zu kurz nach dem ersten Extrem (< 5 min) hat keinen Vergleichspunkt', () => {
    // erster Test 00:60, Abschluss 00:61, Wiederanlauf schon 00:63 (3 min nach dem Extrem)
    const ys = base()
      .slice(0, 62)
      .concat([k(62, 99_920, 99_910), k(63, 100_015, 100_000, 0, 50)]);
    const ev = runDivergence(pdhOnly, ys, levelsPdh);
    expect(tests(ev).map((e) => e.type === 'test' && e.second)).toEqual([false, false]);
    expect(markers(ev)).toHaveLength(0);
  });

  it('Durchbruch statt Test: Extrem > L + w + 1 ATR (100 070) ist kein Vergleichspunkt und liefert keine Marker', () => {
    // erster Anlauf schießt bis 100 200 → Durchbruch; der Zweittest hat keinen Vergleich
    const a = runDivergence(
      pdhOnly,
      base([], {}).map((c) => (c.t === D0 + 60 * MIN ? k(60, 100_200, 100_190, 100, 0) : c)),
      levelsPdh,
    );
    expect(a.find((e) => e.type === 'test_end')).toMatchObject({ broken: true, p: 100_200 });
    // (der Rücklauf von oben ist zusätzlich ein Test der Unterstützungsseite)
    expect(
      tests(a).flatMap((e) => (e.type === 'test' && e.side === 'up' ? [e.second] : [])),
    ).toEqual([false, false]);
    expect(markers(a)).toHaveLength(0);
    // Zweittest schießt bis 100 080 (> 100 070) → kein Marker, obwohl r ≤ −q
    const b = runDivergence(pdhOnly, base([], { h: 100_080, l: 100_060, c: 100_060 }), levelsPdh);
    expect(tests(b).map((e) => e.type === 'test' && e.second)).toEqual([false, true]);
    expect(markers(b)).toHaveLength(0);
  });

  it('Test ohne Abschluss: kein Zweittest, solange der Kurs nicht klar weg war', () => {
    const xs: DivCandle[] = [];
    for (let m = 0; m < 60; m++) xs.push(k(m, 99_500, 99_490));
    xs.push(k(60, 100_010, 100_000, 100, 0));
    for (let m = 61; m < 120; m++) xs.push(k(m, 99_990, 99_975, 0, 30)); // bleibt im/am Band (Schluss > 99 930)
    xs.push(k(120, 100_020, 100_010, 0, 50));
    const ev = runDivergence(pdhOnly, xs, levelsPdh);
    expect(tests(ev)).toHaveLength(1);
    expect(ev.some((e) => e.type === 'test_end')).toBe(false);
    expect(markers(ev)).toHaveLength(0);
  });

  it('ohne ATR (zu wenig Kerzen) keine Tests', () => {
    const xs = base().slice(40); // erst ab 00:40 → ATR ab 00:70 (30 Kerzen), erster Test 00:60 ungezählt
    const ev = runDivergence(pdhOnly, xs, levelsPdh);
    expect(tests(ev).every((e) => e.type === 'test' && !e.second)).toBe(true);
    expect(markers(ev)).toHaveLength(0);
  });
});

describe('CVD-Divergenz – Spiegelung (Unterstützung)', () => {
  /** Spiegelung um L: Preis p → 2L − p, Hoch ↔ Tief, Kauf ↔ Verkauf; pdh → pdl. */
  const mirror = (c: DivCandle): DivCandle => ({
    t: c.t,
    h: 2 * L - c.l,
    l: 2 * L - c.h,
    c: 2 * L - c.c,
    buy: c.sell,
    sell: c.buy,
  });
  const cases: [string, DivCandle[]][] = [
    ['bestätigt', base([k(71, 100_000, 99_990)])],
    ['Durchbruch', base([k(71, 100_100, 100_095)])],
    ['Bedingung', base([k(71, 100_030, 100_015, 500, 0)])],
    ['Art B', base([], { h: 99_990, l: 99_970, c: 99_980, buy: 100, sell: 0 })],
  ];
  for (const [name, xs] of cases)
    it(`${name}: gespiegelt gleiche Zustände, Seite down, r mit umgekehrtem Vorzeichen`, () => {
      const up = markers(runDivergence(pdhOnly, xs, levelsPdh));
      const dn = markers(
        runDivergence(P({ levels: ['pdl'] }), xs.map(mirror), (d) => lv(d, { pdl: L })),
      );
      expect(up.length).toBeGreaterThan(0);
      expect(dn.map((m) => [m.art, m.state, m.reason, m.tProv, m.tDecided, m.dC, m.vol])).toEqual(
        up.map((m) => [m.art, m.state, m.reason, m.tProv, m.tDecided, -m.dC, m.vol]),
      );
      expect(dn.every((m) => m.side === 'down' && m.kind === 'pdl')).toBe(true);
      expect(dn.map((m) => [m.p1, m.p2])).toEqual(up.map((m) => [2 * L - m.p1, 2 * L - m.p2]));
    });
});

describe('CVD-Divergenz – Lücken, Tageswechsel, mehrere Level', () => {
  it('Datenlücke: offener Marker → keine Aussage, Vergleichstests vergessen', () => {
    const xs = base([k(73, 100_000, 99_990), k(74, 99_920, 99_905)]); // 00:71, 00:72 fehlen
    const ev = runDivergence(pdhOnly, xs, levelsPdh);
    expect(ev.find((e) => e.type === 'gap')).toMatchObject({ t: D0 + 73 * MIN, missingMin: 2 });
    expect(markers(ev).at(-1)).toMatchObject({
      state: 'keine_aussage',
      reason: 'luecke',
      tDecided: D0 + 73 * MIN,
    });
    expect(ev.filter((e) => e.type === 'test_cut')).toHaveLength(1);
  });

  it('nach einer Lücke erst wieder Tests, wenn ATR (30 Kerzen) und Scharfschalten neu erfüllt sind', () => {
    const xs = base().slice(0, 61); // bis zum ersten Test
    const t1 = 100;
    for (let m = t1; m < t1 + 29; m++) xs.push(k(m, 99_500, 99_490));
    xs.push(k(t1 + 29, 100_010, 100_000)); // 29 Kerzen nach der Lücke → kein ATR → kein Test
    const ev = runDivergence(pdhOnly, xs, levelsPdh);
    expect(tests(ev)).toHaveLength(1);
  });

  it('Tageswechsel: Vortags-Level neu, Test vom Vortag ist kein Vergleich; offene Marker laufen weiter', () => {
    // erster Test 23:40, Abschluss 23:41, Zweittest 23:50 → vorläufig; Bestätigung erst 00:01 des Folgetags
    const t0 = D0 + 22 * 60 * MIN;
    const xs: DivCandle[] = [];
    for (let m = 0; m < 100; m++) xs.push(k(m, 99_500, 99_490, 10, 10, t0)); // 22:00 … 23:39
    xs.push(k(100, 100_010, 100_000, 100, 0, t0)); // 23:40
    xs.push(k(101, 99_920, 99_905, 0, 10, t0));
    for (let m = 102; m < 110; m++) xs.push(k(m, 99_920, 99_910, 10, 10, t0));
    xs.push(k(110, 100_015, 100_000, 0, 50, t0)); // 23:50 Zweittest → vorläufig
    for (let m = 111; m < 120; m++) xs.push(k(m, 100_010, 100_000, 10, 10, t0)); // bis 23:59
    xs.push(k(120, 100_000, 99_990, 10, 10, t0)); // 00:00 Folgetag: Schluss ≤ 99 995 → bestätigt
    xs.push(k(121, 99_920, 99_905, 10, 10, t0));
    for (let m = 122; m < 130; m++) xs.push(k(m, 99_920, 99_910, 10, 10, t0));
    xs.push(k(130, 100_015, 100_000, 0, 50, t0)); // 00:10 am neuen pdh (gleicher Preis): erster Test des Tages
    const ev = runDivergence(pdhOnly, xs, (d) => lv(d, { pdh: L }));
    const ms = markers(ev);
    expect(ms.map((m) => m.state)).toEqual(['vorlaeufig', 'bestaetigt']);
    expect(ms[1]!.tDecided).toBe(D0 + DAY + MIN);
    const t = tests(ev);
    expect(t.map((e) => e.type === 'test' && e.second)).toEqual([false, true, false]);
    expect(ev.find((e) => e.type === 'test_cut')).toMatchObject({ why: 'tag', t: D0 + DAY });
  });

  it('ohne Vortags-Level (null) an dem Tag keine Tests an pdh', () => {
    const ev = runDivergence(pdhOnly, base(), (d) => lv(d, {}));
    expect(tests(ev)).toHaveLength(0);
  });

  it('Level eines anderen Tages werden ignoriert', () => {
    const ev = runDivergence(pdhOnly, base(), (d) => lv(d - 1, { pdh: L }));
    expect(tests(ev)).toHaveLength(0);
  });

  it('mehrere Level gleichzeitig: pdh und VAH im selben Band → je ein Marker (Konfluenz im Zählwerkzeug)', () => {
    const ev = runDivergence(P({ levels: ['pdh', 'vah'] }), base([k(71, 100_000, 99_990)]), (d) =>
      lv(d, { pdh: L, vah: L + 20 }),
    );
    const prov = markers(ev).filter((m) => m.state === 'vorlaeufig');
    expect(prov.map((m) => m.kind).sort()).toEqual(['pdh', 'vah']);
    expect(new Set(prov.map((m) => m.tProv)).size).toBe(1);
    // VAH-Unterstützungsseite ist nie scharf (Kurs nie klar über VAH + w + ATR)
    expect(tests(ev).every((e) => e.type === 'test' && e.side === 'up')).toBe(true);
  });

  it('gleitendes 4-h-Hoch: Doppeltest am eigenen Extrem', () => {
    // 0..239 ruhig bei 99 000 außer 00:100 (Hoch 99 600) → 4-h-Hoch 99 600 ab 04:00
    const xs: DivCandle[] = [];
    for (let m = 0; m < 250; m++) xs.push(m === 100 ? k(m, 99_600, 99_590) : k(m, 99_010, 99_000));
    xs.push(k(250, 99_620, 99_610, 100, 0)); // Test 1 (Band 99 600 − 49,8)
    xs.push(k(251, 99_010, 99_000, 0, 10)); // Abschluss: Schluss ≤ 99 620 − 49,81 − 20
    for (let m = 252; m < 260; m++) xs.push(k(m, 99_010, 99_000));
    xs.push(k(260, 99_625, 99_615, 0, 50)); // Zweittest am neuen 4-h-Hoch 99 620
    const ev = runDivergence(P({ levels: ['hi4'] }), xs, () => null);
    const t = tests(ev);
    expect(t.map((e) => e.type === 'test' && [e.kind, e.level, e.second])).toEqual([
      ['hi4', 99_600, false],
      ['hi4', 99_620, true],
    ]);
    expect(markers(ev)[0]).toMatchObject({ art: 'A', p1: 99_620, p2: 99_625, dC: -60, vol: 220 });
  });

  it('gleitendes Extrem: fällt das alte Hoch aus dem Fenster, wird nicht ohne Abstand scharf', () => {
    // Hoch 99 600 bei 00:00 fällt um 04:01 aus dem Fenster; danach liegt der Kurs direkt am neuen 4-h-Hoch
    const xs: DivCandle[] = [];
    for (let m = 0; m < 300; m++) xs.push(m === 0 ? k(m, 99_600, 99_590) : k(m, 99_010, 99_000));
    expect(tests(runDivergence(P({ levels: ['hi4'] }), xs, () => null))).toHaveLength(0);
  });
});

describe('CVD-Divergenz – Kausalität, Reinheit, Stückelung', () => {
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
  const params = P({ q: 0.02 });
  const levelsOf = (d: number) => lv(d, { pdh: L, pdl: L - 400, vah: L - 100, val: L - 800 });

  it('Ergebnis bis t ändert sich nicht durch angehängte Kerzen; Ereignisse nur mit t ≥ Kerzenbeginn', () => {
    fc.assert(
      fc.property(arbPath, fc.nat(), (xs, cut) => {
        const m = 1 + (cut % (xs.length - 1));
        const full = runDivergence(params, xs, levelsOf);
        const part = runDivergence(params, xs.slice(0, m), levelsOf);
        const tEnd = xs[m - 1]!.t + MIN;
        expect(full.filter((e) => e.t <= tEnd)).toEqual(part);
        expect(full.slice(0, part.length)).toEqual(part);
      }),
      { numRuns: 60 },
    );
  });

  it('stepDivergence verändert den Eingabezustand nicht und stimmt mit dem Runner überein; Stückelung egal', () => {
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
        // Unterbrechen, Zustand kopieren, weiterrechnen
        const r1 = new DivergenceRunner(params);
        const ev1: DivEvent[] = [];
        for (const c of xs.slice(0, m)) ev1.push(...r1.push(c, levelsOf(Math.floor(c.t / DAY))));
        let s2 = r1.snapshot();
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

  it('Zustände monoton: je Marker genau ein vorläufig, höchstens eine Entscheidung, danach nichts mehr', () => {
    fc.assert(
      fc.property(arbPath, (xs) => {
        const seen = new Map<number, string[]>();
        for (const e of runDivergence(params, xs, levelsOf))
          if (e.type === 'marker') {
            const a = seen.get(e.marker.id) ?? [];
            a.push(e.marker.state);
            seen.set(e.marker.id, a);
          }
        for (const a of seen.values()) {
          expect(a[0]).toBe('vorlaeufig');
          expect(a.length).toBeLessThanOrEqual(2);
          if (a.length === 2) expect(a[1]).not.toBe('vorlaeufig');
        }
      }),
      { numRuns: 60 },
    );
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
    expect(x.vah).not.toBeNull();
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

// Typ-Kontrolle: alle Level-Arten sind abgedeckt
const _kinds: DivLevelKind[] = ['pdh', 'pdl', 'vah', 'val', 'hi4', 'lo4'];
void _kinds;
