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
  spanOf,
  exactTfs,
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

/** Messung wie im Chart: feste Spanne aus den Punkten im Zeitrahmen der Daten */
const mv = (
  a: { t: number; p: number },
  b: { t: number; p: number },
  mode: 'both' | 'time' | 'price',
  d: MeasureData,
  sums = new BarSums(),
) => measureValues(a, b, mode, d, sums, spanOf(d.items, a.t, b.t, d.tfSec));

describe('Werte: von Hand gerechnet', () => {
  it('Preis: Δ absolut, %, Richtung, von/bis (exakt)', () => {
    const r = mv(
      { t: (B + 120) * 1000, p: 5_900_000 },
      { t: (B + 300) * 1000, p: 5_930_750 },
      'both',
      data(bars(10)),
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
      measureValues(
        { t: 0, p: 5_930_750 },
        { t: 0, p: 5_900_000 },
        'price',
        null,
        new BarSums(),
        undefined,
      ),
      SYM,
    );
    expect(down.price?.delta).toBe('-307.50 USDT');
    expect(down.price?.pct).toBe('-0.52 %');
    expect(down.dir).toBe(-1);
    expect(down.time).toBeNull();
  });
  it('Zeit: Bars, Dauer, Spanne, Volumen und Delta über genau die Bars unter A und B', () => {
    // A in Bar 2, B bei L = 5.3 → Bar 5: Bars 2…5 = 4 Bars, 4 min
    const r = mv(
      { t: (B + 120) * 1000, p: 1 },
      { t: (B + 318) * 1000, p: 1 },
      'time',
      data(bars(10)),
    );
    const t = r.time!;
    expect([t.from, t.to, t.spanTf]).toEqual([(B + 120) * 1000, (B + 360) * 1000, 60]);
    expect([t.intervals, t.loaded, t.future, t.gaps]).toEqual([4, 4, 0, 0]);
    // v: 3000 + 4000 + 5000 + 6000; Delta: b − s = 200·(i+1) → 200·(3+4+5+6)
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
    const rev = mv(
      { t: (B + 318) * 1000, p: 1 },
      { t: (B + 120) * 1000, p: 1 },
      'time',
      data(bars(10)),
    );
    expect(rev.time).toEqual(t);
  });
  it('ein einzelner Bar (A und B im selben Bar)', () => {
    const r = mv(
      { t: (B + 60) * 1000, p: 1 },
      { t: (B + 70) * 1000, p: 2 },
      'both',
      data(bars(10)),
    );
    expect(r.time).toMatchObject({ loaded: 1, vol: 2000, delta: 400 });
  });
  it('teilweise geladen: keine Summe, sondern „–" mit Hinweis; zu groß für das Fenster: anderer Hinweis', () => {
    const items = bars(10);
    const r = mv({ t: (B - 300) * 1000, p: 1 }, { t: (B + 120) * 1000, p: 1 }, 'time', data(items));
    expect(r.time).toMatchObject({
      partial: true,
      tooBig: false,
      vol: null,
      delta: null,
      loaded: 3,
      intervals: 8,
    });
    const tx = measureText(r, SYM).time!;
    expect(tx.bars).toBe('8 Bars');
    expect(tx.vol).toBe('–');
    expect(tx.note).toMatch(
      /nur teilweise geladen \(3 Bars geladen\) – Ansicht verschieben lädt nach/,
    );
    const big = mv(
      { t: (B - 300) * 1000, p: 1 },
      { t: (B + 120) * 1000, p: 1 },
      'time',
      data(items, 60, 1, { cap: 5 }),
    );
    expect(big.time?.tooBig).toBe(true);
    expect(measureText(big, SYM).time!.note).toMatch(
      /zu groß für 1m \(8 Bars\) – gröberen Zeitrahmen wählen/,
    );
  });
  it('über das Datenende hinaus: vorhandene Bars (+künftige); Lücken kenntlich; ganz außerhalb: „–"', () => {
    const items = bars(10);
    const r = mv(
      { t: (B + 8 * 60) * 1000, p: 1 },
      { t: (B + 15 * 60) * 1000, p: 1 },
      'time',
      data(items),
    );
    expect(r.time).toMatchObject({
      intervals: 8,
      loaded: 2,
      future: 6,
      vol: 9000 + 10_000,
      beyondEnd: true,
    });
    const tx = measureText(r, SYM).time!;
    expect(tx.bars).toBe('2 Bars (+6 künftig)');
    expect(tx.note).toMatch(/über das Datenende/);
    // Lücke: Bar 4 fehlt in den Daten
    const gap = bars(10).filter((_, i) => i !== 4);
    const g = mv(
      { t: (B + 2 * 60) * 1000, p: 1 },
      { t: (B + 6 * 60) * 1000, p: 1 },
      'time',
      data(gap),
    );
    expect(g.time).toMatchObject({ intervals: 5, loaded: 4, gaps: 1 });
    expect(measureText(g, SYM).time!.bars).toBe('4 Bars · 1 ohne Daten');
    const out = mv(
      { t: (B + 20 * 60) * 1000, p: 1 },
      { t: (B + 25 * 60) * 1000, p: 1 },
      'time',
      data(items),
    );
    expect(out.time).toMatchObject({ outside: true, vol: null });
  });
  it('Live-Bar zählt vorläufig mit und aktualisiert sich mit dem Datenstand (rev)', () => {
    const items = bars(10, 60, B, true);
    const sums = new BarSums();
    const a = { t: (B + 7 * 60) * 1000, p: 1 };
    const b = { t: (B + 9 * 60) * 1000, p: 1 };
    const r1 = mv(a, b, 'time', data(items, 60, 1), sums);
    expect(r1.time).toMatchObject({ live: true, vol: 8000 + 9000 + 10_000 });
    expect(measureText(r1, SYM).time!.note).toMatch(/vorläufigem Live-Bar/);
    items[9] = { ...items[9]!, v: 10_500, b: 6_300, s: 4_200 };
    const r2 = mv(a, b, 'time', data(items, 60, 2), sums);
    expect(r2.time).toMatchObject({ vol: 8000 + 9000 + 10_500, delta: 200 * 8 + 200 * 9 + 2100 });
    expect(sums.builds).toBe(2);
    mv(a, { t: b.t - 60_000, p: 1 }, 'time', data(items, 60, 2), sums);
    expect(sums.builds).toBe(2);
  });
});

describe('Feste Spanne: eine angeheftete Messung hat in jedem Zeitrahmen dieselbe Zeitspanne', () => {
  // Reviewer-Beispiel: 1h-Messung über 5 Bars 23:00–04:00; Bars von 1d … 1m über dieselben Minuten
  const T0 = Date.UTC(2026, 10, 27, 0) / 1000; // 00:00 UTC, auf 1d ausgerichtet
  /** Minutenbars über 2 Tage: v = 1000 + (i mod 7), b − s abwechselnd */
  const minutes: MeasureBar[] = Array.from({ length: 2 * 1440 }, (_, i) => {
    const v = 1000 + (i % 7);
    const b = i % 2 ? 600 : 400;
    return { time: T0 + i * 60, v, b, s: v - b };
  });
  /** Bars eines gröberen Zeitrahmens aus den Minuten aggregiert */
  const agg = (tf: number) => {
    const out: MeasureBar[] = [];
    for (const m of minutes) {
      const t = Math.floor(m.time / tf) * tf;
      const last = out.at(-1);
      if (last && last.time === t)
        Object.assign(last, { v: last.v + m.v, b: last.b + m.b, s: last.s + m.s });
      else out.push({ time: t, v: m.v, b: m.b, s: m.s });
    }
    return out;
  };
  const view = (tf: number) => data(tf === 60 ? minutes : agg(tf), tf);
  // im 1h-Chart: A über Bar 23:00 (Tag 1), B über Bar 03:00 (Tag 2) → Spanne 23:00–04:00 (5 Bars)
  const h1 = view(3600);
  const a = { t: (T0 + 23 * 3600 + 600) * 1000, p: 5_900_000 };
  const b = { t: (T0 + 27 * 3600 + 900) * 1000, p: 5_850_000 };
  const span = spanOf(h1.items, a.t, b.t, 3600);
  const at = (tf: number) => measureValues(a, b, 'both', view(tf), new BarSums(), span).time!;
  let sum = 0;
  let dsum = 0;
  for (const m of minutes)
    if (m.time >= T0 + 23 * 3600 && m.time < T0 + 28 * 3600) {
      sum += m.v;
      dsum += m.b - m.s;
    }
  it('Spanne = ganze Bars der Entstehung (1h): 23:00–04:00; tf = gröbstes passendes Raster', () => {
    expect(span).toEqual({ from: (T0 + 23 * 3600) * 1000, to: (T0 + 28 * 3600) * 1000, tf: 3600 });
  });
  it('Hinweis nennt die Zeitrahmen, in denen die Spanne tatsächlich exakt ist (nicht „≤")', () => {
    // 5m-Raster, nicht 3m: 00:05–00:20
    const sp = { from: T0 * 1000 + 5 * 60_000, to: T0 * 1000 + 20 * 60_000, tf: 300 };
    expect(exactTfs(sp.from, sp.to)).toEqual([60, 300]);
    const tx = measureText(measureValues(a, b, 'both', view(900), new BarSums(), sp), SYM).time!;
    expect(tx.note).toBe('Spanne liegt nicht auf 15m-Grenzen – exakt in 1m, 5m');
  });
  it('gleicher und feinerer Zeitrahmen (1h, 15m, 1m): identische Spanne, Volumen und Delta', () => {
    for (const tf of [3600, 900, 300, 60]) {
      const t = at(tf);
      expect([t.from, t.to, t.aligned, t.vol, t.delta]).toEqual([
        span.from,
        span.to,
        true,
        sum,
        dsum,
      ]);
      expect(t.intervals).toBe((5 * 3600) / tf);
    }
    setDisplayZone('utc');
    const s = (tf: number) =>
      measureText(measureValues(a, b, 'both', view(tf), new BarSums(), span), SYM).time!;
    expect(s(900).range).toBe(s(60).range);
    expect(s(900).dur).toBe('5 h');
    expect(s(900).bars).toBe('20 Bars');
    expect(s(60).bars).toBe('300 Bars');
  });
  it('gröberer Zeitrahmen ohne passende Grenzen (4h, 1d): keine verfälschte Summe, Spanne bleibt', () => {
    const t4 = at(14_400);
    expect([t4.aligned, t4.vol, t4.delta, t4.from, t4.to]).toEqual([
      false,
      null,
      null,
      span.from,
      span.to,
    ]);
    // ganz enthaltene 4h-Bars: 00:00–04:00 des zweiten Tages
    expect(t4.intervals).toBe(1);
    const tx = measureText(
      measureValues(a, b, 'both', view(14_400), new BarSums(), span),
      SYM,
    ).time!;
    expect(tx.vol).toBe('–');
    expect(tx.note).toBe('Spanne liegt nicht auf 4h-Grenzen – exakt in 1m, 3m, 5m, 15m, 30m, 1h');
    expect(tx.dur).toBe('5 h');
    const td = measureText(
      measureValues(a, b, 'both', view(86_400), new BarSums(), span),
      SYM,
    ).time!;
    expect(td.bars).toBe('– Bars');
    expect(td.vol).toBe('–');
    // kein ganz enthaltener Bar ist nicht „außerhalb der Daten"
    expect(td.note).toBe('Spanne liegt nicht auf 1d-Grenzen – exakt in 1m, 3m, 5m, 15m, 30m, 1h');
    // 13:00–19:00 in 4h: kein ganz enthaltener Bar, Hinweis ebenso
    const sp = { from: (T0 + 13 * 3600) * 1000, to: (T0 + 19 * 3600) * 1000, tf: 3600 };
    const t4b = measureValues(a, b, 'both', view(14_400), new BarSums(), sp).time!;
    expect([t4b.intervals, t4b.outside, t4b.vol]).toEqual([0, false, null]);
  });
  it('gröberer Zeitrahmen mit passenden Grenzen (15m-Spanne 00:00–04:00 in 4h): exakt', () => {
    const sp = { from: (T0 + 24 * 3600) * 1000, to: (T0 + 28 * 3600) * 1000, tf: 900 };
    const t = measureValues(a, b, 'both', view(14_400), new BarSums(), sp).time!;
    const t1 = measureValues(a, b, 'both', view(60), new BarSums(), sp).time!;
    expect(t.aligned).toBe(true);
    expect(t.vol).toBe(t1.vol);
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
    // symmetrisch: ±0.005 runden beide vom Nullpunkt weg
    expect(fmtPct(0.005)).toBe('+0.01 %');
    expect(fmtPct(-0.005)).toBe('-0.01 %');
    expect(fmtPct(-0.004)).toBe('0.00 %');
    const sums = new BarSums();
    const t = measureText(
      mv(
        { t: (B + 120) * 1000, p: 5_900_000 },
        { t: (B + 300) * 1000, p: 5_930_750 },
        'both',
        data(bars(10)),
      ),
      SYM,
    );
    expect(measureLabel(t)).toBe('+307.50 USDT (+0.52 %) · 4 Bars · 4 min');
    // ohne Bars (TPO): Zeitwerte „–" mit Hinweis
    const tpo = measureText(
      measureValues({ t: 0, p: 5_900_000 }, { t: 1, p: 5_930_750 }, 'both', null, sums, undefined),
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
