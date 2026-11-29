// Etappe 4: Datenmodell der angehefteten Messung (kind 'measure', Fassung 2), Migration und
// Abwärtskompatibilität (Speicher und Dateiformat alt + neu), Store/Undo, Bedienung des Messwerkzeugs.
import { describe, expect, it } from 'vitest';
import {
  buildExport,
  checkDrawing,
  defaultStyle,
  makeDrawing,
  parseImport,
  versionFor,
  type Drawing,
} from '../src/lib/drawings/model.ts';
import { MemoryBackend } from '../src/lib/drawings/storage.ts';
import { DrawingStore } from '../src/lib/drawings/store.svelte.ts';
import { DrawInteraction, type InteractionDeps } from '../src/lib/drawings/interaction.ts';
import type { DrawHost } from '../src/lib/drawings/host.ts';
import type { Tool } from '../src/lib/tools.ts';

const NOW = 1_795_000_000_000;
let n = 0;
const id = () => `00000000-0000-4000-a000-${String(++n).padStart(12, '0')}`;
const measure = (mode: 'both' | 'time' | 'price' = 'both') =>
  makeDrawing(
    'BTCUSDT',
    'measure',
    [
      { t: NOW - 3_600_000, p: 5_800_000 },
      { t: NOW, p: 5_900_000 },
    ],
    defaultStyle('measure'),
    NOW,
    id(),
    mode,
    { from: NOW - 3_600_000 - 40_000, to: NOW + 20_000, tf: 60 },
  );
const hline = () =>
  makeDrawing('BTCUSDT', 'hline', [{ t: NOW, p: 5_900_000 }], defaultStyle('hline'), NOW, id());

describe('Modell: Fassungen', () => {
  it('Messung ist Fassung 2 mit mode; Linien bleiben Fassung 1', () => {
    const m = measure('time');
    expect(m.v).toBe(2);
    expect(m.mode).toBe('time');
    expect(hline().v).toBe(1);
    expect(versionFor('measure')).toBe(2);
    expect(checkDrawing(structuredClone(m))).toEqual(m);
  });
  it('Prüfung: Messung ohne mode → beides; unbekannter mode, Messung als v1/v0, v3 → unbrauchbar', () => {
    const m = measure();
    const { mode: _m, ...noMode } = m;
    void _m;
    expect(checkDrawing(noMode)?.mode).toBe('both');
    expect(checkDrawing({ ...m, mode: 'volume' })).toBeNull();
    expect(checkDrawing({ ...m, v: 1 })).toBeNull();
    const { v: _v, ...v0 } = m;
    void _v;
    expect(checkDrawing(v0)).toBeNull();
    expect(checkDrawing({ ...m, v: 3 })).toBeNull();
    // Zeitmessung braucht eine feste, ausgerichtete Spanne bekannten Zeitrahmens (Preis-Messung nicht)
    const { span: _s, ...noSpan } = m;
    void _s;
    expect(checkDrawing(noSpan)).toBeNull();
    expect(checkDrawing({ ...noSpan, mode: 'price' })?.mode).toBe('price');
    expect(checkDrawing({ ...m, span: { ...m.span, from: m.span!.from + 1 } })).toBeNull();
    expect(checkDrawing({ ...m, span: { ...m.span, tf: 120 } })).toBeNull();
    expect(checkDrawing({ ...m, span: { ...m.span, to: m.span!.from } })).toBeNull();
    // Messung braucht Zeit und Preis an beiden Punkten; Fremdfelder (z. B. gespeicherte Werte) fallen weg
    expect(checkDrawing({ ...m, pts: [{ t: NOW }, { t: NOW, p: 1 }] })).toBeNull();
    const extra = checkDrawing({ ...m, values: { delta: 1 } }) as unknown as Record<
      string,
      unknown
    >;
    expect(extra.values).toBeUndefined();
  });
});

describe('Dateiformat alt + neu', () => {
  const oldFile = (items: unknown[]) =>
    JSON.stringify({ format: 'ofb-drawings', v: 1, exported: '2026-11-01T00:00:00Z', items });
  it('Export ohne Messung bleibt Fassung 1 (für ältere Apps lesbar), mit Messung Fassung 2', () => {
    const a = JSON.parse(buildExport([hline()], NOW)) as { v: number; items: Drawing[] };
    expect(a.v).toBe(1);
    expect(a.items.every((d) => d.v === 1)).toBe(true);
    const b = JSON.parse(buildExport([hline(), measure()], NOW)) as {
      v: number;
      items: Drawing[];
    };
    expect(b.v).toBe(2);
    expect(b.items.map((d) => d.v)).toEqual([1, 2]);
    // Werte einer Messung werden nie gespeichert/exportiert
    expect(Object.keys(b.items[1]!).sort()).toEqual(
      ['created', 'id', 'kind', 'mode', 'pts', 'span', 'style', 'sym', 'updated', 'v'].sort(),
    );
  });
  it('Import: alte Datei (v1, auch Einträge ohne v), neue Datei (v2) mit Messung; v1 mit Messung übersprungen', () => {
    const h = hline();
    const { v: _v, ...h0 } = h;
    void _v;
    const r1 = parseImport(oldFile([h, { ...h0, id: id() }]));
    expect(r1.ok && r1.items.length).toBe(2);
    const m = measure('price');
    const r2 = parseImport(buildExport([h, m], NOW));
    expect(r2.ok && r2.items.map((d) => [d.kind, d.v, d.mode])).toEqual([
      ['hline', 1, undefined],
      ['measure', 2, 'price'],
    ]);
    const r3 = parseImport(oldFile([h, m]));
    expect(r3.ok && r3.items.length).toBe(1);
    expect(r3.ok && r3.skips.invalid).toBe(1);
    expect(parseImport(JSON.stringify({ format: 'ofb-drawings', v: 3, items: [] }))).toEqual({
      ok: false,
      error: 'unbekannte Dateifassung 3',
    });
  });
});

describe('Store: angeheftete Messung wie andere Zeichnungen', () => {
  it('Speichern, Laden, Verschieben, Undo/Redo, Export', async () => {
    const be = new MemoryBackend();
    let t = NOW;
    const s = new DrawingStore(be, null, () => ++t);
    await s.ensure('BTCUSDT');
    const m = measure('both');
    s.add(m, 'Anheften');
    const moved = { ...m, pts: m.pts.map((q) => ({ t: q.t! + 60_000, p: q.p! + 100 })) };
    s.replace('BTCUSDT', [moved], 'Verschieben');
    await s.flush();
    const s2 = new DrawingStore(be, null, () => ++t);
    await s2.ensure('BTCUSDT');
    expect(s2.list('BTCUSDT')[0]).toMatchObject({ kind: 'measure', mode: 'both', v: 2 });
    expect(s2.list('BTCUSDT')[0]!.pts[0]!.t).toBe(NOW - 3_600_000 + 60_000);
    s.undo('BTCUSDT');
    expect(s.list('BTCUSDT')[0]!.pts[0]!.t).toBe(NOW - 3_600_000);
    s.undo('BTCUSDT');
    expect(s.list('BTCUSDT')).toHaveLength(0);
    s.redo('BTCUSDT');
    expect(s.list('BTCUSDT')).toHaveLength(1);
    const { text } = await s.exportAll();
    expect((JSON.parse(text) as { v: number }).v).toBe(2);
  });
});

// ------------------------------------------------------------------ Bedienung des Messwerkzeugs

const MIN = 60_000;
const host = (approx = false): DrawHost => ({
  // Spanne in ganzen Minuten (Bar unter dem Punkt: Rundung zur nächsten Minute wie die Klick-Rundung)
  ...(approx
    ? {}
    : {
        spanOf: (a: number, b: number) => {
          const bar = (t: number) => Math.floor((t + 30_000) / MIN) * MIN;
          return { from: bar(Math.min(a, b)), to: bar(Math.max(a, b)) + MIN, tf: 60 };
        },
      }),
  xOfTime: (t) => ((t - NOW) / MIN) * 10,
  timeOfX: (x) => NOW + (x / 10) * MIN,
  yOfPrice: (u) => 1000 - u / 10,
  priceOfY: (y) => (1000 - y) * 10,
  size: () => ({ w: 1000, h: 1000 }),
  ...(approx
    ? {
        approx: true,
        bandOf: (t0: number, t1: number) => [((t0 - NOW) / MIN) * 10, ((t1 - NOW) / MIN) * 10],
        // „Tage" à 10 min
        bandAnchors: (a: number, b: number) => {
          const day = 10 * MIN;
          const lo = Math.floor((Math.min(a, b) - NOW) / day) * day + NOW;
          const hi = Math.floor((Math.max(a, b) - NOW) / day) * day + NOW + day;
          return [lo, hi] as [number, number];
        },
      }
    : {}),
});

function make(tool0: Tool, approx = false) {
  let items: Drawing[] = [];
  const s = { tool: tool0, finished: 0 };
  let now = NOW;
  const deps: InteractionDeps = {
    source: { frame: () => host(approx) },
    sym: () => 'BTCUSDT',
    list: () => items,
    add: (d) => (items = [...items, d]),
    replace: (_s, next) => (items = items.map((d) => next.find((x) => x.id === d.id) ?? d)),
    remove: (_s, ids) => (items = items.filter((d) => !ids.includes(d.id))),
    tool: () => s.tool,
    finished: () => {
      s.finished++;
      s.tool = 'select';
    },
    magnet: () => false,
    visible: () => true,
    style: (k) => defaultStyle(k),
    now: () => ++now,
    changed: () => {},
    lockChart: () => {},
  };
  return { ia: new DrawInteraction(deps), s, items: () => items };
}
const P = (x: number, y: number, shift = false) => ({ x, y, shift, mod: false });

describe('Messwerkzeug: Bedienung', () => {
  it('Ziehen fast waagrecht = Zeitmessung (flüchtig, B auf dem Preis von A); kein Store-Eintrag', () => {
    const { ia, s, items } = make('measure');
    ia.down(P(100, 500));
    ia.move(P(300, 510), true);
    expect(ia.view().draft?.mode).toBe('time');
    ia.up(P(300, 510));
    expect(items()).toHaveLength(0);
    expect(ia.measure?.mode).toBe('time');
    expect(ia.measure?.pts).toEqual([
      { t: NOW + 10 * MIN, p: 5000 },
      { t: NOW + 30 * MIN, p: 5000 },
    ]);
    expect(s.tool).toBe('select'); // wie die Zeichenwerkzeuge zurück auf Auswahl
    expect(ia.view().measure).toBe(ia.measure);
  });
  it('Klick-Klick fast senkrecht = Preismessung; schräg = beides; Umschalt rastet auf 90°', () => {
    const { ia, s } = make('measure');
    ia.down(P(100, 500));
    ia.up(P(100, 500));
    ia.down(P(102, 300));
    ia.up(P(102, 300));
    expect(ia.measure?.mode).toBe('price');
    expect(ia.measure?.pts[1]).toEqual({ t: NOW + 10 * MIN, p: 7000 });
    s.tool = 'measure';
    ia.down(P(100, 500));
    ia.move(P(300, 300), true);
    ia.up(P(300, 300));
    expect(ia.measure?.mode).toBe('both');
    s.tool = 'measure';
    ia.down(P(100, 500));
    ia.move(P(140, 300, true), true);
    ia.up(P(140, 300, true));
    expect(ia.measure?.mode).toBe('price');
    expect(ia.measure?.pts[1]!.t).toBe(NOW + 10 * MIN);
  });
  it('flüchtig: Esc, Klick ins Leere (ohne Bewegung), neue Messung entfernen sie; Klick in die Messung behält sie', () => {
    const { ia, s } = make('measure');
    const draw = () => {
      s.tool = 'measure';
      ia.down(P(100, 500));
      ia.move(P(300, 300), true);
      ia.up(P(300, 300));
    };
    draw();
    expect(ia.escape()).toBe(true);
    expect(ia.measure).toBeNull();
    draw();
    const first = ia.measure;
    expect(ia.down(P(800, 900))).toBe(false); // Druck ins Leere gehört dem Chart (Pannen) …
    expect(ia.measure).toBe(first); // … und entfernt die Messung noch nicht
    ia.tapEmpty(P(200, 400)); // Klick in die Messung
    expect(ia.measure).toBe(first);
    ia.tapEmpty(P(800, 900)); // Klick ohne Bewegung ins Leere
    expect(ia.measure).toBeNull();
    draw();
    const m1 = ia.measure;
    draw();
    expect(ia.measure).not.toBe(m1);
    // eine neue Zeichnung ersetzt die Messung ebenfalls
    s.tool = 'hline';
    ia.down(P(50, 50));
    expect(ia.measure).toBeNull();
  });
  it('anheften: als Zeichnung (kind measure, mode) im Store, ausgewählt, verschiebbar', () => {
    const { ia, items } = make('measure');
    ia.down(P(100, 500));
    ia.move(P(300, 300), true);
    ia.up(P(300, 300));
    const pid = ia.pin();
    expect(pid).not.toBeNull();
    expect(items()[0]).toMatchObject({ kind: 'measure', mode: 'both', v: 2 });
    expect(ia.selected).toBe(pid);
    expect(ia.measure).toBeNull();
    // Körper ziehen
    ia.down(P(200, 400));
    ia.move(P(250, 400), true);
    ia.up(P(250, 400));
    expect(items()[0]!.pts[0]!.t).toBe(NOW + 15 * MIN);
    // Griff B einer Zeitmessung bleibt waagrecht
  });
  it('Griff einer angehefteten Zeitmessung: B bleibt auf dem Preis von A', () => {
    const { ia, items } = make('measure');
    ia.down(P(100, 500));
    ia.move(P(300, 500), true);
    ia.up(P(300, 500));
    ia.pin();
    ia.down(P(310, 500)); // Griff B liegt an der Kante der Spanne (Ende des Bars unter B)
    ia.move(P(400, 350), true);
    ia.up(P(400, 350));
    expect(items()[0]!.pts[1]).toEqual({ t: NOW + 40 * MIN, p: 5000 });
  });
});

describe('Angenäherte Ansicht (TPO): Bedienung', () => {
  it('Messen ist dort immer Preis; Werkzeuge ohne TPO-Darstellung zeichnen nicht', () => {
    const { ia, s, items } = make('measure', true);
    ia.down(P(100, 500));
    ia.move(P(300, 300), true);
    ia.up(P(300, 300));
    expect(ia.measure?.mode).toBe('price');
    expect(ia.measure?.pts[1]!.t).toBe(ia.measure?.pts[0]!.t);
    s.tool = 'trend';
    expect(ia.down(P(100, 500))).toBe(false);
    s.tool = 'vline';
    expect(ia.down(P(100, 500))).toBe(false);
    expect(items()).toHaveLength(0);
  });
  it('Rechteck: Zeitanker auf die Tagesgrenzen der überstrichenen Spalten', () => {
    const { ia, items } = make('rect', true);
    ia.down(P(123, 500)); // 12,3 min → „Tag" [10, 20)
    ia.move(P(347, 300), true); // 34,7 min → „Tag" [30, 40)
    ia.up(P(347, 300));
    expect(items()[0]!.pts.map((q) => q.t)).toEqual([NOW + 10 * MIN, NOW + 40 * MIN]);
  });
  it('horizontale Linie/Rechteck nur im Preis verschieben; angenäherte Objekte nur auswählen', () => {
    const { ia, s, items } = make('hline', true);
    ia.down(P(100, 500));
    ia.up(P(100, 500));
    const t0 = items()[0]!.pts[0]!.t;
    s.tool = 'select';
    ia.down(P(400, 500));
    ia.move(P(600, 450), true);
    ia.up(P(600, 450));
    expect(items()[0]!.pts[0]).toEqual({ t: t0, p: 5500 });
    // angenäherte Messung (aus dem Chart angeheftet): Auswahl ja, Ziehen nein
    const m = makeDrawing(
      'BTCUSDT',
      'measure',
      [
        { t: NOW + 50 * MIN, p: 3000 },
        { t: NOW + 70 * MIN, p: 2000 },
      ],
      defaultStyle('measure'),
      NOW,
      id(),
      'both',
    );
    const { ia: ib, items: it2 } = (() => {
      const x = make('select', true);
      x.ia['deps'].add(m);
      return x;
    })();
    expect(ib.down(P(600, 750))).toBe(false); // nicht übernommen: die Ansicht pannt
    expect(ib.selected).toBe(m.id);
    ib.move(P(700, 700), true);
    ib.up(P(700, 700));
    expect(it2()[0]!.pts).toEqual(m.pts);
  });
});

describe('Zeit-/Preismessung: gezeichnete Fläche', () => {
  it('Band bestimmt Sichtbarkeit und den Klick in die flüchtige Messung', async () => {
    const { shapeOf } = await import('../src/lib/drawings/layer.ts');
    const { shapeVisible } = await import('../src/lib/drawings/geometry.ts');
    const m = makeDrawing(
      'BTCUSDT',
      'measure',
      [
        { t: NOW + 10 * MIN, p: 50_000 }, // Preis weit über dem Bild (y < 0)
        { t: NOW + 30 * MIN, p: 50_000 },
      ],
      defaultStyle('measure'),
      NOW,
      id(),
      'time',
    );
    const s = shapeOf(m, host())!;
    expect(s.band).toEqual({ x0: 100, x1: 300, y0: 0, y1: 1000 });
    expect(shapeVisible(s, 1000, 1000)).toBe(true);
    const { ia, s: st } = make('measure');
    ia.down(P(100, 500));
    ia.move(P(300, 505), true);
    ia.up(P(300, 505));
    st.tool = 'select';
    ia.tapEmpty(P(200, 900)); // im Band, weit weg vom Pfeil: Messung bleibt
    expect(ia.measure).not.toBeNull();
    ia.tapEmpty(P(600, 900)); // außerhalb: weg
    expect(ia.measure).toBeNull();
  });
});

describe('Feste Spanne beim Messen und Verschieben', () => {
  it('Entwurf/flüchtige Messung trägt die Spanne; Verschieben legt sie im aktuellen Zeitrahmen neu fest', () => {
    const { ia, items } = make('measure');
    ia.down(P(100, 500));
    ia.move(P(300, 300), true);
    ia.up(P(300, 300));
    const bar = (t: number) => Math.floor((t + 30_000) / MIN) * MIN;
    const sp = ia.measure!.span!;
    expect(sp.tf).toBe(60);
    expect(sp.from).toBe(bar(ia.measure!.pts[0]!.t!));
    expect(sp.to).toBe(bar(ia.measure!.pts[1]!.t!) + MIN);
    ia.pin();
    // Körper um 50 px (5 min) ziehen
    ia.down(P(200, 400));
    ia.move(P(250, 400), true);
    ia.up(P(250, 400));
    expect(items()[0]!.span).toEqual({ from: sp.from + 5 * MIN, to: sp.to + 5 * MIN, tf: 60 });
  });
});
