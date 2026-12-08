// Korrekturen nach Review (B1, S1, S2, H2, H3): Flächen-Stapel, Modus bei ≥ 1d, Anker „ab linkem
// Bildrand", Live fortschreiben.
import { describe, expect, it } from 'vitest';
import type { UTCTimestamp } from 'lightweight-charts';
import {
  computeCvd,
  cvdAnchorAt,
  cvdLegend,
  cvdPoints,
  CvdSeriesView,
  cvdShown,
  effectiveCvdMode,
  extendCvd,
  type CvdInput,
  type CvdPoint,
} from '../src/lib/cvd.ts';
import {
  SUB_PANE_RANK,
  SubPaneStack,
  visibleSubPanes,
  type StackEntry,
  type SubPaneChart,
  type SubPaneId,
} from '../src/lib/sub-panes.ts';
import type { BarItem } from '../src/lib/types.ts';

// ---------------------------------------------------------------- Attrappe des Pane-Modells

interface FakeSeries {
  id: string;
}

/**
 * Pane-Modell wie lightweight-charts 5.3: addSeries mit Pane-Index = Anzahl legt eine Pane an, größer
 * wirft; swapPanes prüft gegen das Modell. Gezeichnete Widgets entstehen erst bei draw() – ein
 * moveTo wie IPaneApi.moveTo prüfte gegen sie (B1); der Stapel benutzt es nicht.
 */
class FakeChart implements SubPaneChart<FakeSeries> {
  panes: FakeSeries[][] = [[{ id: 'main' }]];
  widgets = 1;
  failSwapOnce = false;
  calls: string[] = [];
  addSeries(id: string, paneIndex: number): FakeSeries {
    const s = { id };
    if (paneIndex === this.panes.length) this.panes.push([s]);
    else if (paneIndex < this.panes.length) this.panes[paneIndex]!.push(s);
    else throw new Error('Assertion failed: Invalid pane index');
    return s;
  }
  moveTo(from: number, to: number): void {
    if (to >= this.widgets) throw new Error('Assertion failed: Invalid pane index');
    const [p] = this.panes.splice(from, 1);
    this.panes.splice(to, 0, p!);
  }
  draw(): void {
    this.widgets = this.panes.length;
  }
  paneIndexOf(s: FakeSeries): number {
    return this.panes.findIndex((p) => p.includes(s));
  }
  paneCount(): number {
    return this.panes.length;
  }
  swapPanes(a: number, b: number): void {
    this.calls.push(`swap ${a} ${b}`);
    if (this.failSwapOnce) {
      this.failSwapOnce = false;
      throw new Error('Testfehler');
    }
    if (a < 0 || b < 0 || a >= this.panes.length || b >= this.panes.length)
      throw new Error('Assertion failed: Invalid pane index');
    [this.panes[a], this.panes[b]] = [this.panes[b]!, this.panes[a]!];
  }
  removeSeriesAndPane(s: FakeSeries): void {
    const i = this.paneIndexOf(s);
    if (i < 0) throw new Error('unbekannte Serie');
    this.panes[i] = this.panes[i]!.filter((x) => x !== s);
    if (i > 0 && this.panes[i]!.length === 0) this.panes.splice(i, 1);
  }
}

type Entry = StackEntry<FakeSeries>;
const ALL: SubPaneId[] = ['vol', 'cvd', 'stats'];

function setup() {
  const chart = new FakeChart();
  const stack = new SubPaneStack<FakeSeries, Entry>(chart);
  const add = (id: SubPaneId) =>
    stack.add(() => ({
      id,
      rank: SUB_PANE_RANK[id],
      series: chart.addSeries(id, chart.paneCount()),
    }));
  /** Zustand wie syncSubPanes + setStats in einem Durchlauf (ohne Zeichnen dazwischen) */
  const apply = (want: readonly SubPaneId[], order: readonly SubPaneId[] = ALL) => {
    for (const id of order) {
      const on = want.includes(id);
      if (on && !stack.has(id)) expect(add(id)).toBe(true);
      if (!on && stack.has(id)) stack.remove(id);
    }
  };
  const ids = () => chart.panes.slice(1).map((p) => p[0]!.id);
  return { chart, stack, add, apply, ids };
}

const subsets: SubPaneId[][] = [];
for (let m = 0; m < 8; m++) subsets.push(ALL.filter((_, k) => m & (1 << k)));
const ordered = (s: readonly SubPaneId[]) => ALL.filter((id) => s.includes(id));

describe('B1: Unterflächen-Stapel', () => {
  it('genau das Szenario: Stats besteht, Volumen und CVD im selben Durchlauf (vorher Ausnahme)', () => {
    const { chart, add, stack, ids } = setup();
    expect(add('stats')).toBe(true);
    chart.draw(); // Stats ist gezeichnet: 2 Widgets
    // altes Verfahren (moveTo gegen Widgets) scheitert hier nachweislich:
    const probe = new FakeChart();
    probe.addSeries('stats', 1);
    probe.draw();
    probe.addSeries('vol', 2);
    probe.moveTo(2, 1);
    probe.addSeries('cvd', 3);
    expect(() => probe.moveTo(3, 2)).toThrow('Invalid pane index');
    // neuer Stapel: Tausch im Modell, unabhängig vom Zeichnen
    expect(add('vol')).toBe(true);
    expect(add('cvd')).toBe(true);
    expect(ids()).toEqual(['vol', 'cvd', 'stats']);
    expect(stack.consistent()).toBe(true);
  });

  it('jede Teilmenge → jede andere Teilmenge, beide Einschaltfolgen, ohne Zeichnen dazwischen', () => {
    for (const from of subsets)
      for (const to of subsets)
        for (const order of [ALL, [...ALL].reverse()]) {
          const { stack, apply, ids } = setup();
          apply(from, order);
          expect(ids()).toEqual(ordered(from));
          apply(to, order);
          expect(ids(), `${from} → ${to} (${order})`).toEqual(ordered(to));
          expect(stack.consistent()).toBe(true);
          expect(stack.items.map((x) => x.id)).toEqual(ordered(to));
        }
  });

  it('Fenstergröße über beide Schwellen hin und zurück (alle drei gewünscht)', () => {
    const { stack, apply, ids } = setup();
    const wanted = { vol: true, cvd: true };
    for (const total of [800, 200, 800, 300, 800, 100, 400, 250, 900, 359, 360, 259, 260, 1200]) {
      const v = visibleSubPanes(wanted, total);
      const want: SubPaneId[] = [...v.show, 'stats'];
      apply(want);
      expect(ids(), `${total}`).toEqual(ordered(want));
      expect(stack.consistent()).toBe(true);
      expect(v.show.includes('cvd')).toBe(total >= 360);
      expect(v.show.includes('vol')).toBe(total >= 260);
      expect(v.hidden.length).toBe(2 - v.show.length);
    }
  });

  it('Fehler beim Anlegen: kein halber Zustand, keine verwaiste Pane, nächster Versuch gelingt', () => {
    const { chart, stack, add, ids } = setup();
    expect(add('stats')).toBe(true);
    chart.failSwapOnce = true;
    expect(add('vol')).toBe(false);
    expect(chart.paneCount()).toBe(2); // Serie und Pane wieder entfernt
    expect(stack.has('vol')).toBe(false);
    expect(stack.consistent()).toBe(true);
    expect(add('vol')).toBe(true);
    expect(ids()).toEqual(['vol', 'stats']);
  });

  it('Rang über swapPanes (nie über gezeichnete Widgets)', () => {
    const { chart, add } = setup();
    add('stats');
    add('cvd');
    add('vol');
    expect(chart.calls).toEqual(['swap 2 1', 'swap 3 2', 'swap 2 1']);
  });
});

// ---------------------------------------------------------------- CVD

const DAY = 86_400;
const T0 = 1_795_132_800;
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
function bars(t0: number, t1: number, tf: number, seed = 3): BarItem[] {
  let x = seed;
  const rnd = () => (x = (x * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const out: BarItem[] = [];
  for (let t = t0; t < t1; t += tf)
    out.push(bar(t, Math.floor(rnd() * 1000), Math.floor(rnd() * 1000)));
  return out;
}
const inp = (o: Partial<CvdInput> = {}): CvdInput => ({
  offsetH: 0,
  tfSec: 3600,
  windowStartSec: T0,
  gaps: [],
  ...o,
});

describe('S1: Kerzen ≥ 1 Tag', () => {
  it('„je Tag" bei 1d/1w automatisch fortlaufend, mit Hinweis; Einstellung bleibt', () => {
    expect(effectiveCvdMode('day', 86_400, '1d')).toEqual({
      mode: 'run',
      note: '„je Tag" nicht sinnvoll bei 1d – fortlaufend',
    });
    expect(effectiveCvdMode('day', 7 * 86_400, '1w').mode).toBe('run');
    expect(effectiveCvdMode('day', 3600, '1h')).toEqual({ mode: 'day', note: '' });
    expect(effectiveCvdMode('run', 86_400, '1d')).toEqual({ mode: 'run', note: '' });
    expect(
      cvdLegend({
        mode: 'run',
        aligned: true,
        note: '„je Tag" nicht sinnvoll bei 1d – fortlaufend',
      }),
    ).toBe('CVD ab linkem Bildrand · „je Tag" nicht sinnvoll bei 1d – fortlaufend');
  });
  it('synthetische 1d-Bars: eine durchgehende Linie statt lauter Einzelpunkte', () => {
    const items = bars(T0, T0 + 30 * DAY, DAY);
    const x = inp({ tfSec: DAY });
    const day = cvdPoints(items, computeCvd(items, x, 'day'), 0) as CvdPoint[];
    expect(day.every((p) => p.brk)).toBe(true); // je Tag: jede Kerze eigener Abschnitt (leer)
    const eff = effectiveCvdMode('day', DAY, '1d').mode;
    const run = cvdPoints(items, computeCvd(items, x, eff), 0) as CvdPoint[];
    expect(run.filter((p) => p.brk)).toHaveLength(1);
  });
});

describe('S2: fortlaufend ab linkem Bildrand', () => {
  it('Nachladen älterer Kacheln ändert keinen angezeigten Wert', () => {
    const all = bars(T0, T0 + 6 * DAY, 3600, 11);
    const late = all.filter((it) => it.t >= T0 + 3 * DAY); // Fenster vor dem Nachladen
    const anchorT = T0 + 4 * DAY + 5 * 3600; // erste sichtbare Kerze
    const shownFrom = (items: BarItem[], ws: number) => {
      const c = computeCvd(items, inp({ windowStartSec: ws }), 'run');
      const a = cvdAnchorAt(
        c,
        items,
        items.findIndex((it) => it.t === anchorT),
        1,
      )!;
      const out = new Map<number, number>();
      items.forEach((it, i) => {
        if (it.t >= anchorT) out.set(it.t, cvdShown(c.cvd[i]!, c.from[i]!, a));
      });
      return out;
    };
    const before = shownFrom(late, T0 + 3 * DAY);
    const after = shownFrom(all, T0);
    expect(after).toEqual(before);
    // erste sichtbare Kerze = ihr eigenes Delta (Linie beginnt am linken Rand bei 0)
    const it = all.find((x) => x.t === anchorT)!;
    expect(before.get(anchorT)).toBe(it.b - it.s);
  });
  it('Scrollen: nur Versatz – Form (Differenzen) bleibt, kein Neuaufbau nötig', () => {
    const items = bars(T0, T0 + 2 * DAY, 3600);
    const c = computeCvd(items, inp(), 'run');
    const a1 = cvdAnchorAt(c, items, 5, 1)!;
    const a2 = cvdAnchorAt(c, items, 9, 1)!;
    for (let i = 10; i < 20; i++) {
      const d1 = cvdShown(c.cvd[i]!, c.from[i]!, a1) - cvdShown(c.cvd[i - 1]!, c.from[i - 1]!, a1);
      const d2 = cvdShown(c.cvd[i]!, c.from[i]!, a2) - cvdShown(c.cvd[i - 1]!, c.from[i - 1]!, a2);
      expect(d1).toBe(d2);
    }
    expect(a2.base - a1.base).toBe(c.cvd[8]! - c.cvd[4]!);
  });
  it('Abschnitt nach einer Datenlücke im Bild: beginnt neu bei 0 (nicht verankert)', () => {
    const items = bars(T0, T0 + DAY, 3600).filter(
      (it) => it.t < T0 + 5 * 3600 || it.t >= T0 + 8 * 3600,
    );
    const c = computeCvd(items, inp({ gaps: [[T0 + 5 * 3600, T0 + 8 * 3600]] }), 'run');
    const a = cvdAnchorAt(c, items, 2, 1)!;
    const i8 = items.findIndex((it) => it.t === T0 + 8 * 3600);
    expect(cvdShown(c.cvd[i8]!, c.from[i8]!, a)).toBe(items[i8]!.b - items[i8]!.s);
  });
});

describe('H2: Live fortschreiben', () => {
  it('laufende und neue Kerze: gleiche Werte wie komplett neu gerechnet; Arrays wachsen nur bei neuen Kerzen', () => {
    for (const mode of ['day', 'run'] as const) {
      const items = bars(T0, T0 + DAY - 3600, 3600);
      const x = inp();
      let c = computeCvd(items, x, mode);
      // laufende Kerze ändert sich: gleiche Arrays (keine Allokation)
      const last = items.length - 1;
      items[last] = { ...items[last]!, b: items[last]!.b + 77, live: true };
      const same = extendCvd(c, items, last, x, mode);
      expect(same).toBe(c);
      expect(same.cvd[last]).toBe(computeCvd(items, x, mode).cvd[last]);
      // neue Kerzen (über Mitternacht): wachsen mit Reserve, Werte = komplett neu
      for (let k = 0; k < 40; k++) {
        items.push(bar(items[items.length - 1]!.t + 3600, k * 3, k, true));
        c = extendCvd(c, items, items.length - 1, x, mode);
        const full = computeCvd(items, x, mode);
        expect(Array.from(c.cvd.subarray(0, items.length))).toEqual(Array.from(full.cvd));
        expect(Array.from(c.from.subarray(0, items.length))).toEqual(Array.from(full.from));
      }
      expect(c.cvd.length).toBeGreaterThan(items.length - 40);
    }
  });
});

describe('Renderer: Einzelpunkt-Abschnitte und Legende', () => {
  it('ein Abschnitt mit nur einem Punkt wird als Punkt gezeichnet; Legende steht oben links', () => {
    const ops: unknown[][] = [];
    const ctx = new Proxy(
      {},
      {
        get:
          (_t, p) =>
          (...a: unknown[]) =>
            ops.push([String(p), ...a]),
        set: () => true,
      },
    );
    const v = new CvdSeriesView();
    v.legend = 'CVD je Tag (ab Sitzungsbeginn)';
    const pt = (t: number, val: number, brk: boolean): CvdPoint => ({
      time: t as UTCTimestamp,
      v: val,
      from: t,
      brk,
    });
    v.update({
      bars: [
        { x: 10, originalData: pt(1, 1, true) },
        { x: 20, originalData: pt(2, 2, true) },
        { x: 30, originalData: pt(3, 3, false) },
      ],
      barSpacing: 10,
      visibleRange: { from: 0, to: 3 },
      conflationFactor: 1,
    } as never);
    v.renderer().draw(
      {
        useBitmapCoordinateSpace: (cb: (s: unknown) => void) =>
          cb({
            context: ctx,
            horizontalPixelRatio: 1,
            verticalPixelRatio: 1,
            bitmapSize: { width: 100, height: 50 },
          }),
      } as never,
      ((p: number) => 25 - p) as never,
      true,
    );
    expect(ops.filter((o) => o[0] === 'rect')).toHaveLength(1); // Punkt bei x 10
    expect(ops.find((o) => o[0] === 'rect')![1]).toBe(10 - 2);
    expect(ops.find((o) => o[0] === 'fillText')![1]).toBe('CVD je Tag (ab Sitzungsbeginn)');
  });
});
