// Etappe 4: Messwerkzeug – Werte gegen von Hand gerechnete Fälle (Teilabdeckung, Live-Bar,
// Zeitrahmenwechsel), Rundung der Bereichsprofil-Übergabe, Gestenart, Texte, Kartenlage.
import { describe, expect, it } from 'vitest';
import {
  BarSums,
  barUnder,
  classifyGesture,
  fmtDuration,
  fmtPct,
  measureLabel,
  measureSpan,
  measureText,
  measureValues,
  type MeasureBar,
  type MeasureData,
} from '../src/lib/drawings/measure.ts';
import { rangeFromBars } from '../src/lib/profile/model.ts';
import { placeCard, type Box } from '../src/lib/drawings/geometry.ts';
import { setDisplayZone } from '../src/lib/time-format.ts';

/** Bar-Beginn (s, auf 60 und 300 s ausgerichtet) */
const B = 1_795_000_200;
const SYM = { name: 'BTCUSDT', priceDecimals: 2, qtyDecimals: 3 };

/** n Bars à tf ab B: v = (i+1)·1000 Lots, b = 600·(i+1), s = v − b */
function bars(n: number, tf = 60, from = B, live = false): MeasureBar[] {
  return Array.from({ length: n }, (_, i) => {
    const v = (i + 1) * 1000;
    const b = 600 * (i + 1);
    return { time: from + i * tf, v, b, s: v - b, live: live && i === n - 1 };
  });
}
const data = (items: MeasureBar[], tf = 60, rev = 1, over: Partial<MeasureData> = {}) =>
  ({
    items,
    tfSec: tf,
    rev,
    cover: [items[0]!.time, items.at(-1)!.time + tf],
    data: [items[0]!.time - 100 * tf, items.at(-1)!.time + tf],
    ...over,
  }) as MeasureData;

/** Klick-Rundung der Bibliothek (lightweight-charts 5.3: Index = ⌈L − ½⌉) */
const clickIndex = (L: number) => Math.ceil(Math.round((L - 0.5) * 1e6) / 1e6);

describe('Bar unter einem Punkt = Klick-Rundung des Charts', () => {
  const items = bars(10);
  it('Bar-Beginn liegt auf der Bar-Mitte; ab ½ Bar rechts davon der nächste Bar; Gleichstand links', () => {
    expect(barUnder(items, B + 2 * 60, 60)).toBe(B + 120); // L = 2
    expect(barUnder(items, B + 2 * 60 + 18, 60)).toBe(B + 120); // L = 2.3
    expect(barUnder(items, B + 2 * 60 + 30, 60)).toBe(B + 120); // L = 2.5 → links (⌈2.0⌉)
    expect(barUnder(items, B + 2 * 60 + 31, 60)).toBe(B + 180); // L ≈ 2.52
    expect(barUnder(items, B + 60 - 25, 60)).toBe(B + 60); // L ≈ 0.58 → Bar 1
  });
  it('entspricht für viele Lagen dem Index, den ein Klick an derselben Stelle liefert', () => {
    for (let k = 0; k <= 900; k += 7) {
      const L = k / 100; // logische Position 0 … 9
      const t = B + L * 60;
      expect(barUnder(items, t, 60)).toBe(items[clickIndex(L)]?.time ?? B + clickIndex(L) * 60);
    }
  });
  it('außerhalb der Bars linear mit tf fortgesetzt', () => {
    expect(barUnder(items, B - 61, 60)).toBe(B - 60);
    expect(barUnder(items, B + 9 * 60 + 200, 60)).toBe(B + 12 * 60);
    expect(barUnder([], B + 29, 60)).toBe(B);
    expect(barUnder([], B + 31, 60)).toBe(B + 60);
  });
});

describe('Werte: von Hand gerechnet', () => {
  it('Preis: Δ absolut, %, Richtung, von/bis (exakt)', () => {
    const sums = new BarSums();
    const r = measureValues(
      { t: (B + 120) * 1000, p: 5_900_000 },
      { t: (B + 300) * 1000, p: 5_930_750 },
      'both',
      data(bars(10)),
      sums,
    );
    expect(r.price).toEqual({
      from: 5_900_000,
      to: 5_930_750,
      delta: 30_750,
      pct: (30_750 / 5_900_000) * 100,
    });
    const t = measureText(r, SYM);
    expect(t.dir).toBe(1);
    expect(t.price).toEqual({
      delta: '+307.50 USDT',
      pct: '+0.52 %',
      from: '59000.00',
      to: '59307.50',
    });
    const down = measureText(
      measureValues({ t: 0, p: 5_930_750 }, { t: 0, p: 5_900_000 }, 'price', null, sums),
      SYM,
    );
    expect(down.price?.delta).toBe('-307.50 USDT');
    expect(down.price?.pct).toBe('-0.52 %');
    expect(down.dir).toBe(-1);
    expect(down.time).toBeNull();
  });
  it('Zeit: Bars, Dauer, Spanne, Volumen und Delta über genau die Bars unter A und B', () => {
    const sums = new BarSums();
    // A in Bar 2, B bei L = 5.3 → Bar 5: Bars 2…5 = 4 Bars, 4 min
    const r = measureValues(
      { t: (B + 120) * 1000, p: 1 },
      { t: (B + 318) * 1000, p: 1 },
      'time',
      data(bars(10)),
      sums,
    );
    const t = r.time!;
    expect([t.from, t.to]).toEqual([(B + 120) * 1000, (B + 360) * 1000]);
    expect(t.bars).toBe(4);
    // v: 3000 + 4000 + 5000 + 6000; Delta: b − s = 1200·(i+1) − 1000·(i+1) = 200·(i+1) → 200·(3+4+5+6)
    expect(t.vol).toBe(18_000);
    expect(t.delta).toBe(3_600);
    expect(t.partial).toBe(false);
    expect(r.price).toBeNull();
    setDisplayZone('utc');
    const tx = measureText(r, SYM).time!;
    expect(tx.bars).toBe('4 Bars');
    expect(tx.dur).toBe('4 min');
    expect(tx.vol).toBe('18.000 BTC');
    expect(tx.delta).toBe('+3.600 BTC');
    expect(tx.range).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d – \d{4}-\d\d-\d\d \d\d:\d\d UTC$/);
    // Reihenfolge der Punkte egal
    const rev = measureValues(
      { t: (B + 318) * 1000, p: 1 },
      { t: (B + 120) * 1000, p: 1 },
      'time',
      data(bars(10)),
      sums,
    );
    expect(rev.time).toEqual(t);
  });
  it('ein einzelner Bar (A und B im selben Bar)', () => {
    const r = measureValues(
      { t: (B + 60) * 1000, p: 1 },
      { t: (B + 70) * 1000, p: 2 },
      'both',
      data(bars(10)),
      new BarSums(),
    );
    expect(r.time).toMatchObject({ bars: 1, vol: 2000, delta: 400 });
  });
  it('teilweise geladen: keine Summe, sondern „–" mit Hinweis', () => {
    const items = bars(10);
    // Datenbereich beginnt 100 Bars früher, geladen ist nur ab B
    const r = measureValues(
      { t: (B - 300) * 1000, p: 1 },
      { t: (B + 120) * 1000, p: 1 },
      'time',
      data(items),
      new BarSums(),
    );
    expect(r.time).toMatchObject({ partial: true, vol: null, delta: null, loaded: 3, bars: 8 });
    const tx = measureText(r, SYM).time!;
    expect(tx.vol).toBe('–');
    expect(tx.delta).toBe('–');
    expect(tx.note).toMatch(/nur teilweise geladen \(3 Bars geladen\)/);
  });
  it('über das Datenende hinaus: nur vorhandene Bars, mit Hinweis; ganz außerhalb: „–"', () => {
    const items = bars(10);
    const r = measureValues(
      { t: (B + 8 * 60) * 1000, p: 1 },
      { t: (B + 15 * 60) * 1000, p: 1 },
      'time',
      data(items),
      new BarSums(),
    );
    expect(r.time).toMatchObject({ bars: 8, vol: 9000 + 10_000, beyondEnd: true, partial: false });
    expect(measureText(r, SYM).time!.note).toMatch(/über das Datenende/);
    const out = measureValues(
      { t: (B + 20 * 60) * 1000, p: 1 },
      { t: (B + 25 * 60) * 1000, p: 1 },
      'time',
      data(items),
      new BarSums(),
    );
    expect(out.time).toMatchObject({ outside: true, vol: null });
  });
  it('Live-Bar zählt vorläufig mit und aktualisiert sich mit dem Datenstand (rev)', () => {
    const items = bars(10, 60, B, true);
    const sums = new BarSums();
    const a = { t: (B + 7 * 60) * 1000, p: 1 };
    const b = { t: (B + 9 * 60) * 1000, p: 1 };
    const r1 = measureValues(a, b, 'time', data(items, 60, 1), sums);
    expect(r1.time).toMatchObject({ live: true, vol: 8000 + 9000 + 10_000 });
    expect(measureText(r1, SYM).time!.note).toMatch(/vorläufigem Live-Bar/);
    // Live-Update: der letzte Bar wächst (im selben Array ersetzt, neuer Datenstand)
    items[9] = { ...items[9]!, v: 10_500, b: 6_300, s: 4_200 };
    const r2 = measureValues(a, b, 'time', data(items, 60, 2), sums);
    expect(r2.time).toMatchObject({ vol: 8000 + 9000 + 10_500, delta: 200 * 8 + 200 * 9 + 2100 });
    expect(sums.builds).toBe(2);
    // gleicher Datenstand: keine neue Präfixsumme (nicht je Frame über alle Bars)
    measureValues(a, { t: b.t - 60_000, p: 1 }, 'time', data(items, 60, 2), sums);
    expect(sums.builds).toBe(2);
  });
  it('Zeitrahmenwechsel: dieselben Punkte ergeben in 5m die 5m-Bars unter ihnen', () => {
    const a = { t: (B + 2 * 60) * 1000, p: 1 }; // 1m: Bar 2
    const b = { t: (B + 13 * 60) * 1000, p: 1 }; // 1m: Bar 13
    const m1 = measureValues(a, b, 'time', data(bars(20)), new BarSums()).time!;
    expect(m1.bars).toBe(12);
    expect(m1.vol).toBe(1000 * (3 + 4 + 5 + 6 + 7 + 8 + 9 + 10 + 11 + 12 + 13 + 14));
    // 5m-Bars ab B: A (2 min in Bar 0 → L 0.4 → Bar 0), B (13 min → L 2.6 → Bar 3)
    const m5 = measureValues(a, b, 'time', data(bars(10, 300), 300), new BarSums()).time!;
    expect([m5.from, m5.to]).toEqual([B * 1000, (B + 4 * 300) * 1000]);
    expect(m5.bars).toBe(4);
    expect(m5.vol).toBe(1000 + 2000 + 3000 + 4000);
    expect(fmtDuration(m5.to - m5.from)).toBe('20 min');
  });
});

describe('Bereichsprofil-Übergabe: exakt die Rundung zweier Klicks', () => {
  it('measureSpan = rangeFromBars über die Bars, die Klicks an A und B träfen', () => {
    const items = bars(50, 900, B - 200); // 15m-Bars
    const tf = 900;
    for (const [la, lb] of [
      [3.2, 10.7],
      [10.7, 3.2],
      [4.5, 4.5],
      [0, 49],
      [12.49, 12.51],
    ] as const) {
      const ta = (items[0]!.time + la * tf) * 1000;
      const tb = (items[0]!.time + lb * tf) * 1000;
      const ca = items[clickIndex(la)]!.time;
      const cb = items[clickIndex(lb)]!.time;
      expect(measureSpan(items, ta, tb, tf)).toEqual(rangeFromBars(ca, cb, tf));
    }
  });
});

describe('Gestenart und Texte', () => {
  it('fast waagrecht = Zeit, fast senkrecht = Preis, sonst beides', () => {
    expect(classifyGesture(200, 3)).toBe('time');
    expect(classifyGesture(-200, 20)).toBe('time'); // 5,7°
    expect(classifyGesture(200, 40)).toBe('both');
    expect(classifyGesture(2, -150)).toBe('price');
    expect(classifyGesture(15, 150)).toBe('price');
    expect(classifyGesture(60, 60)).toBe('both');
    expect(classifyGesture(2, 2)).toBe('both');
  });
  it('Dauer, Prozent, Etikett', () => {
    expect(fmtDuration(4 * 60_000)).toBe('4 min');
    expect(fmtDuration(3_600_000)).toBe('1 h');
    expect(fmtDuration(2 * 86_400_000 + 3 * 3_600_000 + 15 * 60_000)).toBe('2 d 3 h 15 min');
    expect(fmtPct(0.004)).toBe('0.00 %');
    expect(fmtPct(-1.2)).toBe('-1.20 %');
    expect(fmtPct(null)).toBe('–');
    const sums = new BarSums();
    const t = measureText(
      measureValues(
        { t: (B + 120) * 1000, p: 5_900_000 },
        { t: (B + 300) * 1000, p: 5_930_750 },
        'both',
        data(bars(10)),
        sums,
      ),
      SYM,
    );
    expect(measureLabel(t)).toBe('+307.50 USDT (+0.52 %) · 4 Bars · 4 min');
    // ohne Bars (TPO): Zeitwerte „–" mit Hinweis
    const tpo = measureText(
      measureValues({ t: 0, p: 5_900_000 }, { t: 1, p: 5_930_750 }, 'both', null, sums),
      SYM,
      'nur im Chart',
    );
    expect(tpo.time).toBeNull();
    expect(tpo.timeNote).toBe('nur im Chart');
    expect(measureLabel(tpo)).toBe('+307.50 USDT (+0.52 %) · Zeit –');
  });
});

describe('Lage der Messkarte', () => {
  it('rechts neben dem Bereich; weicht einer Überlagerung aus; bleibt in der Fläche', () => {
    const box: Box = { x0: 100, y0: 100, x1: 300, y1: 200 };
    expect(placeCard(box, 200, 100, 1000, 600)).toEqual({ x: 310, y: 100 });
    // rechts liegt die Bereichskarte: links daneben ist zu eng → unterhalb
    const avoid: Box[] = [{ x0: 300, y0: 0, x1: 1000, y1: 400 }];
    const p = placeCard(box, 200, 100, 1000, 600, avoid);
    expect(p).toEqual({ x: 100, y: 210 });
    // Bereich füllt die Fläche: eine Ecke
    const full = placeCard({ x0: -50, y0: -50, x1: 1050, y1: 650 }, 200, 100, 1000, 600);
    expect(full.x >= 4 && full.x + 200 <= 996 && full.y >= 4 && full.y + 100 <= 596).toBe(true);
  });
});
