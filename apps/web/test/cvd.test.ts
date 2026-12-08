import { describe, expect, it } from 'vitest';
import type { UTCTimestamp } from 'lightweight-charts';
import {
  clampCvdWant,
  computeCvd,
  CVD_UNALIGNED,
  CVD_UNKNOWN_NOTE,
  cvdDefaultHeight,
  cvdHoverText,
  cvdPointAt,
  cvdPoints,
  CvdSeriesView,
  type CvdInput,
  type CvdPoint,
} from '../src/lib/cvd.ts';
import { computeStats } from '../src/lib/stats-grid.ts';
import {
  layoutSubPanes,
  parseCvdMode,
  cvdModeQuery,
  parseSubPaneToggles,
  subPaneFits,
  subPaneIndex,
  subPaneHiddenNote,
  subPaneTogglesQuery,
  SUB_PANE_RANK,
} from '../src/lib/sub-panes.ts';
import { panelQuery, parsePanelUrl } from '../src/lib/url-state.ts';
import { setDisplayZone } from '../src/lib/time-format.ts';
import type { BarItem } from '../src/lib/types.ts';

const DAY = 86_400;
const T0 = 1_795_132_800; // 2026-11-20 00:00 UTC

function bar(t: number, b: number, s: number, live = false): BarItem {
  return {
    time: t as UTCTimestamp,
    t,
    open: 1,
    high: 1,
    low: 1,
    close: 1,
    o: 10,
    h: 10,
    l: 10,
    c: 10,
    v: b + s,
    b,
    s,
    ba: 1,
    sa: 1,
    ...(live ? { live: true } : {}),
  };
}

/** Bars alle tf Sekunden von t0 bis t1 (exklusiv), Delta pseudozufällig. */
function bars(t0: number, t1: number, tf: number, seed = 7): BarItem[] {
  let x = seed;
  const rnd = () => (x = (x * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const out: BarItem[] = [];
  for (let t = t0; t < t1; t += tf)
    out.push(bar(t, Math.floor(rnd() * 1000), Math.floor(rnd() * 1000)));
  return out;
}

const input = (o: Partial<CvdInput> = {}): CvdInput => ({
  offsetH: 0,
  tfSec: 300,
  windowStartSec: T0,
  gaps: [],
  ...o,
});

describe('CVD-Linie: Rechnung = Stats-Zeile „CVD Tag"', () => {
  it('für viele Fenster, Tagesgrenzen, Lücken und Zeitrahmen exakt gleich (auch NaN)', () => {
    for (const tf of [60, 300, 3600, 4 * 3600])
      for (const offsetH of [0, -5, 3, 1])
        for (const ws of [T0, T0 + 3 * 3600, T0 - DAY])
          for (const gaps of [[], [[T0 + DAY + 7200, T0 + DAY + 9000]] as [number, number][]]) {
            const items = bars(T0, T0 + 3 * DAY, tf, tf + offsetH);
            const x = { ...input({ offsetH, tfSec: tf, windowStartSec: ws, gaps }) };
            const stats = computeStats(items, { ...x, dataTo: (T0 + 3 * DAY) * 1000 }).cvd;
            const line = computeCvd(items, x, 'day').cvd;
            if (!stats) {
              // nicht ausgerichtete Tagesgrenze: Stats ohne Spalte, Linie ganz unbekannt
              expect(line.every((v) => Number.isNaN(v))).toBe(true);
              continue;
            }
            expect(Array.from(line)).toEqual(Array.from(stats));
          }
  });
  it('Reset um 00:00 UTC (Sitzungsbeginn 0): erster Bar des Tages = sein Delta', () => {
    const items = bars(T0, T0 + 2 * DAY, 3600);
    const c = computeCvd(items, input({ tfSec: 3600 }), 'day');
    expect(c.cvd[24]).toBe(items[24]!.b - items[24]!.s);
    expect(c.from[23]).toBe(T0);
    expect(c.from[24]).toBe(T0 + DAY);
    let sum = 0;
    for (let i = 0; i < 24; i++) sum += items[i]!.b - items[i]!.s;
    expect(c.cvd[23]).toBe(sum);
  });
  it('Tagesbeginn vor dem geladenen Fenster: unbekannt bis zur nächsten Grenze (nichts erfunden)', () => {
    const items = bars(T0 + 6 * 3600, T0 + 2 * DAY, 3600);
    const c = computeCvd(items, input({ tfSec: 3600, windowStartSec: T0 + 6 * 3600 }), 'day');
    expect(Number.isNaN(c.cvd[0]!)).toBe(true);
    expect(Number.isNaN(c.cvd[17]!)).toBe(true);
    expect(c.cvd[18]).toBe(items[18]!.b - items[18]!.s); // 00:00 des Folgetags
  });
  it('Lücke: je Tag unbekannt bis zur nächsten Tagesgrenze; fortlaufend neu ab dem Bar nach der Lücke', () => {
    const items = bars(T0, T0 + 2 * DAY, 3600).filter(
      (it) => it.t < T0 + 5 * 3600 || it.t >= T0 + 8 * 3600,
    );
    const gaps: [number, number][] = [[T0 + 5 * 3600, T0 + 8 * 3600]];
    const day = computeCvd(items, input({ tfSec: 3600, gaps }), 'day');
    const i8 = items.findIndex((it) => it.t === T0 + 8 * 3600);
    expect(Number.isFinite(day.cvd[i8 - 1]!)).toBe(true);
    expect(Number.isNaN(day.cvd[i8]!)).toBe(true);
    const iNext = items.findIndex((it) => it.t === T0 + DAY);
    expect(day.cvd[iNext]).toBe(items[iNext]!.b - items[iNext]!.s);
    const run = computeCvd(items, input({ tfSec: 3600, gaps }), 'run');
    expect(run.cvd[i8]).toBe(items[i8]!.b - items[i8]!.s);
    expect(run.from[i8]).toBe(T0 + 8 * 3600);
    expect(run.from[0]).toBe(T0);
  });
  it('fortlaufend: Summe ab dem ersten Bar, ohne Tagesreset', () => {
    const items = bars(T0 + 3600, T0 + 2 * DAY, 3600);
    const run = computeCvd(items, input({ tfSec: 3600, windowStartSec: T0 + 3600 }), 'run');
    let sum = 0;
    items.forEach((it, i) => {
      sum += it.b - it.s;
      expect(run.cvd[i]).toBe(sum);
      expect(run.from[i]).toBe(T0 + 3600);
    });
  });
});

describe('CVD-Linie: Punkte, Abschnitte, Live', () => {
  it('ein Punkt je Kerze (gleiche Zeit), Basiswährung; NaN = Lücke in der Linie', () => {
    const items = bars(T0 + 6 * 3600, T0 + 2 * DAY, 3600);
    const c = computeCvd(items, input({ tfSec: 3600, windowStartSec: T0 + 6 * 3600 }), 'day');
    const p = cvdPoints(items, c, 3);
    expect(p.map((x) => x.time)).toEqual(items.map((x) => x.time));
    expect('v' in p[0]!).toBe(false); // unbekannt → Whitespace
    const first = p[18] as CvdPoint;
    expect(first.v).toBe((items[18]!.b - items[18]!.s) / 1000);
    expect(first.brk).toBe(true); // erster Punkt nach Unbekanntem
    expect((p[19] as CvdPoint).brk).toBe(false);
  });
  it('Tagesreset beginnt einen neuen Abschnitt (kein Verbindungsstrich über Mitternacht)', () => {
    const items = bars(T0, T0 + 2 * DAY, 3600);
    const p = cvdPoints(items, computeCvd(items, input({ tfSec: 3600 }), 'day'), 0) as CvdPoint[];
    expect(p.filter((x) => x.brk).map((x) => x.time)).toEqual([T0, T0 + DAY]);
  });
  it('Live: laufende Kerze wächst, neue Kerze kommt dazu – einzeln = komplett neu gerechnet', () => {
    const items = bars(T0, T0 + DAY - 3600, 3600);
    const x = input({ tfSec: 3600 });
    const last = items.length - 1;
    items[last] = { ...items[last]!, b: items[last]!.b + 500, live: true };
    items.push(bar(T0 + DAY - 3600, 40, 10, true));
    const c = computeCvd(items, x, 'day');
    const full = cvdPoints(items, c, 0);
    for (const i of [last, last + 1]) expect(cvdPointAt(items, c, i, 1)).toEqual(full[i]);
    // neue Kerze nach Mitternacht: Reset, neuer Abschnitt
    items.push(bar(T0 + DAY, 7, 2, true));
    const c2 = computeCvd(items, x, 'day');
    expect(cvdPointAt(items, c2, items.length - 1, 1)).toMatchObject({ v: 5, brk: true });
  });
});

describe('CVD-Linie: Tooltip', () => {
  setDisplayZone('utc');
  const it0 = bar(T0 + 3600, 1500, 500);
  it('je Tag: Wert, Abschnittsbeginn, Delta der Kerze, Einheit', () => {
    const t = cvdHoverText({
      item: it0,
      cvdLots: 123456,
      from: T0,
      mode: 'day',
      aligned: true,
      qtyDecimals: 3,
      base: 'BTC',
    });
    expect(t).toMatch(
      /^CVD Tag \+123\.456 BTC \(seit 2026-11-20 00:00 UTC\) · Δ Kerze \+1\.000 BTC$/,
    );
  });
  it('fortlaufend: Nullpunkt ehrlich benannt; unbekannt und nicht ausgerichtet erklärt; live markiert', () => {
    const base = { item: it0, from: T0, qtyDecimals: 3, base: 'BTC', aligned: true };
    expect(cvdHoverText({ ...base, cvdLots: -5, mode: 'run', anchorT: T0 })).toContain(
      'CVD ab linkem Bildrand -0.005 BTC (ab Kerze 2026-11-20 00:00 UTC)',
    );
    expect(cvdHoverText({ ...base, cvdLots: 7, mode: 'run', anchorT: null })).toContain(
      'CVD neu ab Datenlücke +0.007 BTC (seit 2026-11-20 00:00 UTC)',
    );
    expect(cvdHoverText({ ...base, cvdLots: Number.NaN, mode: 'day' })).toContain(CVD_UNKNOWN_NOTE);
    expect(cvdHoverText({ ...base, cvdLots: 1, mode: 'day', aligned: false })).toContain(
      CVD_UNALIGNED,
    );
    expect(
      cvdHoverText({ ...base, item: { ...it0, live: true }, cvdLots: 1, mode: 'day' }),
    ).toContain('vorläufig (live)');
  });
});

/** Attrappe: zeichnet Pfad-Operationen auf. */
function mockCtx() {
  const ops: (string | number)[][] = [];
  const ctx = new Proxy(
    {},
    {
      get: (_t, p) =>
        [
          'moveTo',
          'lineTo',
          'stroke',
          'beginPath',
          'setLineDash',
          'save',
          'restore',
          'rect',
          'fillText',
        ].includes(String(p))
          ? (...a: number[]) => ops.push([String(p), ...a])
          : () => {},
      set: () => true,
    },
  );
  const target = {
    useBitmapCoordinateSpace: (cb: (s: unknown) => void) =>
      cb({
        context: ctx,
        horizontalPixelRatio: 1,
        verticalPixelRatio: 1,
        bitmapSize: { width: 500, height: 100 },
      }),
  };
  return { ops, target };
}

describe('CVD-Linie: Zeichnen (Attrappen-Kontext)', () => {
  const pt = (t: number, v: number, brk = false): CvdPoint => ({
    time: t as UTCTimestamp,
    v,
    from: 0,
    brk,
  });
  const draw = (bars: { x: number; originalData: CvdPoint }[], from: number, to: number) => {
    const v = new CvdSeriesView();
    v.update({ bars, barSpacing: 10, visibleRange: { from, to }, conflationFactor: 1 } as never);
    const m = mockCtx();
    v.renderer().draw(m.target as never, ((p: number) => 50 - p) as never, true);
    return m.ops;
  };
  it('Nulllinie und Linie; neuer Abschnitt (brk) ohne Verbindungsstrich', () => {
    const ops = draw(
      [
        { x: 10, originalData: pt(1, 5, true) },
        { x: 20, originalData: pt(2, 8) },
        { x: 30, originalData: pt(3, 1, true) }, // Tagesreset
        { x: 40, originalData: pt(4, 2) },
      ],
      0,
      4,
    );
    const path = ops.filter((o) => o[0] === 'moveTo' || o[0] === 'lineTo');
    expect(path[0]).toEqual(['moveTo', 0, 50.5]); // Nulllinie bei y(0) = 50
    expect(path[1]).toEqual(['lineTo', 500, 50.5]);
    expect(path.slice(2)).toEqual([
      ['moveTo', 10, 45],
      ['lineTo', 20, 42],
      ['moveTo', 30, 49],
      ['lineTo', 40, 48],
    ]);
  });
  it('H3: bis an die Bildränder – Nachbarn außerhalb mit selbst gerechnetem x (Bibliothek: veraltet)', () => {
    const ops = draw(
      [
        { x: 9999, originalData: pt(1, 5) }, // veraltet, außerhalb
        { x: 20, originalData: pt(2, 8) },
        { x: 30, originalData: pt(3, 9) },
        { x: -9999, originalData: pt(4, 2) }, // veraltet, außerhalb
      ],
      1,
      3,
    );
    const xs = ops
      .filter((o) => o[0] === 'lineTo' || o[0] === 'moveTo')
      .slice(2)
      .map((o) => o[1]);
    // Nachbar links: 20 − 10, rechts: 30 + 10 (Bar-Abstand 10), nicht die veralteten 9999/−9999
    expect(xs).toEqual([10, 20, 30, 40]);
  });
  it('Whitespace (unbekannt) unterbricht die Linie', () => {
    const ws = { time: 3 as UTCTimestamp } as unknown as CvdPoint;
    const ops = draw(
      [
        { x: 10, originalData: pt(1, 5, true) },
        { x: 20, originalData: pt(2, 8) },
        { x: 30, originalData: ws },
        { x: 40, originalData: pt(4, 2) },
      ],
      0,
      4,
    );
    expect(
      ops
        .filter((o) => o[0] === 'moveTo')
        .slice(1)
        .map((o) => o[1]),
    ).toEqual([10, 40]);
  });
  it('Skala nur über die Werte; Whitespace erkannt', () => {
    const v = new CvdSeriesView();
    expect(v.priceValueBuilder(pt(1, -3))).toEqual([-3]);
    expect(v.isWhitespace({ time: 1 as UTCTimestamp })).toBe(true);
    expect(v.isWhitespace(pt(1, 0))).toBe(false);
  });
});

describe('CVD-Linie: URL, Reihenfolge, Höhe', () => {
  it('Standard aus; cvd=1 an, cvdm=run fortlaufend; alte Links unverändert', () => {
    const old = parsePanelUrl(new URLSearchParams('sym=BTCUSDT&tf=1h&type=delta&r=auto&sg=1'));
    expect(old.panes.cvd).toBe(false);
    expect(old.cvdMode).toBe('day');
    const q = panelQuery({ ...old, btFloor: null });
    expect(q).not.toContain('cvd');
    const on = parseSubPaneToggles(new URLSearchParams('cvd=1'));
    expect(on.cvd).toBe(true);
    expect(subPaneTogglesQuery(on)).toBe('&cvd=1');
    expect(parseCvdMode(new URLSearchParams('cvdm=run'))).toBe('run');
    expect(parseCvdMode(new URLSearchParams('cvdm=x'))).toBe('day');
    expect(cvdModeQuery('day')).toBe('');
    expect(cvdModeQuery('run')).toBe('&cvdm=run');
  });
  it('je Panel mit Präfix b.; Rundreise', () => {
    const q = new URLSearchParams(
      'sym=BTCUSDT&tf=1m&b.sym=BTCUSDT&b.tf=5m&b.cvd=1&b.cvdm=run&b.vb=0',
    );
    const b = parsePanelUrl(q, 'b.');
    expect(b.panes).toEqual({ vol: false, cvd: true });
    expect(b.cvdMode).toBe('run');
    const out = panelQuery({ ...b, btFloor: null }, 'b.');
    expect(out).toContain('&b.vb=0&b.cvd=1&b.cvdm=run');
    expect(parsePanelUrl(new URLSearchParams(out.slice(1)), 'b.').cvdMode).toBe('run');
    expect(parsePanelUrl(q, '').panes).toEqual({ vol: true, cvd: false });
  });
  it('Reihenfolge Kurs, Volumen, CVD, Stats – unabhängig von der Einschaltfolge', () => {
    const { vol, cvd, stats } = SUB_PANE_RANK;
    expect(subPaneIndex(cvd, [vol, stats])).toBe(2);
    expect(subPaneIndex(cvd, [stats])).toBe(1);
    expect(subPaneIndex(vol, [cvd, stats])).toBe(1);
    expect(subPaneIndex(stats, [vol, cvd])).toBe(3);
  });
  it('drei Flächen: Summe konstant; wenig Platz → zuerst CVD, dann Volumen ausgeblendet', () => {
    for (let total = 0; total <= 1500; total += 11) {
      const L = layoutSubPanes(total, [108, 108, 88]);
      expect(L.main + L.sizes.reduce((a, b) => a + b, 0)).toBe(total);
    }
    expect(layoutSubPanes(703, [127, 127, 88])).toEqual({ main: 361, sizes: [127, 127, 88] });
    expect(subPaneFits('cvd', 359)).toBe(false);
    expect(subPaneFits('vol', 359)).toBe(true);
    expect(subPaneFits('vol', 259)).toBe(false);
    expect(subPaneFits('stats', 100)).toBe(true);
    expect(subPaneHiddenNote(['vol', 'cvd'])).toBe(
      'Volumenbalken (unter 260 px), CVD (unter 360 px) ausgeblendet: Chart zu niedrig (Fenster vergrößern)',
    );
  });
  it('Höhe: Standard ≈ 18 %, 60–180 px; gezogen höchstens 45 %', () => {
    expect(cvdDefaultHeight(700)).toBe(126);
    expect(cvdDefaultHeight(200)).toBe(60);
    expect(cvdDefaultHeight(2000)).toBe(180);
    expect(clampCvdWant(10, 800)).toBe(60);
    expect(clampCvdWant(900, 800)).toBe(360);
  });
});
