// Etappe 3: Bedienung der Zeichnungen als Zustandsmaschine (ohne DOM), Tastatur, Werkzeugzustand.
import { describe, expect, it } from 'vitest';
import {
  DrawInteraction,
  PointerRouter,
  type InteractionDeps,
  type PointerIn,
  type PointerLike,
} from '../src/lib/drawings/interaction.ts';
import type { DrawHost } from '../src/lib/drawings/host.ts';
import { defaultStyle, type Drawing } from '../src/lib/drawings/model.ts';
import { drawKeyAction, type DrawKeyInput } from '../src/lib/drawings/keys.ts';
import type { Tool } from '../src/lib/tools.ts';
import { PanelState } from '../src/lib/panel-state.svelte.ts';

const T0 = 1_795_000_000_000;
const MIN = 60_000;
// 10 px je Minute, 1 px je 10 Einheiten; Bars à 1 min mit O/H/L/C um 50 000
const host = (): DrawHost => ({
  xOfTime: (t) => ((t - T0) / MIN) * 10,
  timeOfX: (x) => T0 + (x / 10) * MIN,
  yOfPrice: (u) => 1000 - u / 10,
  priceOfY: (y) => (1000 - y) * 10,
  size: () => ({ w: 1000, h: 1000 }),
  snapBar: (t) => {
    const s = Math.floor((t - T0) / MIN) * MIN + T0;
    return { t: s, o: 5000, h: 6000, l: 4000, c: 5500 };
  },
});

function make(tool0: Tool = 'none', magnet = false) {
  let items: Drawing[] = [];
  const s = { tool: tool0, locked: [] as boolean[], finished: 0, magnet, labels: [] as string[] };
  let now = T0;
  const deps: InteractionDeps = {
    source: { frame: host },
    sym: () => 'BTCUSDT',
    list: () => items,
    add: (d) => (items = [...items, d]),
    replace: (_s, next, label) => {
      s.labels.push(label);
      items = items.map((d) => next.find((n) => n.id === d.id) ?? d);
    },
    remove: (_s, ids) => (items = items.filter((d) => !ids.includes(d.id))),
    tool: () => s.tool,
    finished: () => {
      s.finished++;
      s.tool = 'select';
    },
    magnet: () => s.magnet,
    visible: () => true,
    style: (k) => defaultStyle(k),
    now: () => ++now,
    changed: () => {},
    lockChart: (on) => s.locked.push(on),
  };
  const ia = new DrawInteraction(deps);
  return { ia, s, items: () => items };
}
const P = (x: number, y: number, o: Partial<PointerIn> = {}): PointerIn => ({
  x,
  y,
  shift: false,
  mod: false,
  ...o,
});

describe('Zeichnen', () => {
  it('Klick-Klick (Trendlinie): Vorschau folgt dem Zeiger, zweiter Klick setzt das Ende', () => {
    const { ia, s, items } = make('trend');
    expect(ia.down(P(100, 500))).toBe(true);
    ia.up(P(100, 500));
    expect(ia.awaiting).toBe(true);
    expect(s.locked).toEqual([true, false]); // zwischen den Klicks: Chart frei (Rad-Zoom)
    ia.move(P(200, 400), false);
    expect(ia.view().draft?.pts[1]).toEqual({ t: T0 + 20 * MIN, p: 6000 });
    expect(ia.down(P(300, 300))).toBe(true);
    ia.up(P(300, 300));
    expect(items()).toHaveLength(1);
    expect(items()[0]!.pts).toEqual([
      { t: T0 + 10 * MIN, p: 5000 },
      { t: T0 + 30 * MIN, p: 7000 },
    ]);
    expect(s.finished).toBe(1);
    expect(s.tool).toBe('select');
    expect(ia.selected).toBe(items()[0]!.id);
    expect(s.locked.at(-1)).toBe(false);
  });
  it('Ziehen (Rechteck) und Ein-Punkt-Werkzeuge per Klick', () => {
    const { ia, s, items } = make('rect');
    ia.down(P(100, 500));
    ia.move(P(102, 501), true); // unter der Schwelle
    ia.move(P(200, 400), true);
    ia.up(P(200, 400));
    expect(items()[0]!.kind).toBe('rect');
    s.tool = 'hline';
    ia.down(P(50, 600));
    ia.up(P(50, 600));
    expect(items()[1]).toMatchObject({ kind: 'hline', pts: [{ p: 4000 }] });
    s.tool = 'vline';
    ia.down(P(55, 600));
    ia.up(P(55, 600));
    expect(items()[2]!.pts[0]!.t).toBe(T0 + 5.5 * MIN);
  });
  it('Touch: Tippen-Tippen wie Klick-Klick', () => {
    const { ia, items } = make('ray');
    ia.down(P(100, 500, { pointerType: 'touch' }));
    ia.up(P(100, 500, { pointerType: 'touch' }));
    ia.down(P(150, 450, { pointerType: 'touch' }));
    ia.up(P(150, 450, { pointerType: 'touch' }));
    expect(items()[0]!.kind).toBe('ray');
  });
  it('Umschalt beschränkt die Trendlinie auf 0/45/90°, das Rechteck aufs Quadrat', () => {
    const { ia, items, s } = make('trend');
    ia.down(P(100, 500));
    ia.move(P(200, 490, { shift: true }), true);
    ia.up(P(200, 490, { shift: true }));
    expect(items()[0]!.pts[1]!.p).toBe(items()[0]!.pts[0]!.p); // waagrecht
    s.tool = 'rect';
    ia.down(P(100, 500));
    ia.move(P(160, 480, { shift: true }), true);
    ia.up(P(160, 480, { shift: true }));
    const [a, b] = items()[1]!.pts;
    expect(((b!.t! - a!.t!) / MIN) * 10).toBeCloseTo(Math.abs(a!.p! - b!.p!) / 10, 6);
  });
  it('Magnet rastet auf O/H/L/C und Bar-Beginn; Strg/Cmd hält ihn an', () => {
    const { ia, items, s } = make('hline', true);
    ia.down(P(57, 1000 - 597)); // Preis 5970 ≈ H 6000 (3 px)
    ia.up(P(57, 1000 - 597));
    expect(items()[0]!.pts[0]).toEqual({ t: T0 + 5 * MIN, p: 6000 });
    s.tool = 'hline';
    ia.down(P(57, 1000 - 597, { mod: true }));
    ia.up(P(57, 1000 - 597, { mod: true }));
    expect(items()[1]!.pts[0]!.p).toBe(5970);
  });
  it('Esc/Abbruch während des Zeichnens: nichts übernommen, Chart wieder frei', () => {
    const { ia, s, items } = make('trend');
    ia.down(P(100, 500));
    ia.move(P(200, 400), true);
    expect(ia.escape()).toBe(true);
    expect(items()).toHaveLength(0);
    expect(s.locked.at(-1)).toBe(false);
    ia.down(P(100, 500));
    ia.cancel(); // pointercancel / Fensterwechsel
    expect(ia.busy).toBe(false);
    expect(s.locked.at(-1)).toBe(false);
  });
  it('Esc mitten im Druck: Sperre bis zum Loslassen (der Rest des Drucks pannt nicht)', () => {
    const { ia, s } = make('trend');
    ia.down(P(100, 500));
    ia.held = true; // wie bindPointer
    ia.move(P(200, 400), true);
    ia.escape();
    expect(ia.view().draft).toBeNull();
    expect(s.locked.at(-1)).toBe(true);
    ia.up(P(200, 400));
    expect(s.locked.at(-1)).toBe(false);
    ia.down(P(100, 500));
    ia.held = true;
    ia.cancel(true); // pointercancel/blur: sofort frei
    expect(s.locked.at(-1)).toBe(false);
  });
  it('„Bereich messen" aktiv: Zeichenbedienung ganz aus (nie zwei Modi)', () => {
    const { ia } = make('range');
    expect(ia.down(P(100, 500))).toBe(false);
  });
  it('Werkzeugwechsel beendet einen Entwurf', () => {
    const { ia, s } = make('trend');
    ia.down(P(100, 500));
    ia.up(P(100, 500));
    s.tool = 'rect';
    ia.toolChanged();
    expect(ia.view().draft).toBeNull();
  });
  it('neues Zeichenwerkzeug hebt die Auswahl auf (Eigenschaften-Leiste läge sonst im Weg)', () => {
    const { ia, s } = make('none');
    ia.select('x');
    s.tool = 'hline';
    ia.toolChanged();
    expect(ia.selected).toBeNull();
  });
});

describe('Auswahl, Griffe, Verschieben, Schloss, Löschen', () => {
  function withTrend() {
    const m = make('trend');
    m.ia.down(P(100, 500));
    m.ia.move(P(200, 400), true);
    m.ia.up(P(200, 400));
    m.ia.select(null);
    return m;
  }
  it('Klick auf die Linie wählt aus, daneben hebt auf und gehört dem Chart', () => {
    const { ia } = withTrend();
    expect(ia.down(P(150, 452))).toBe(true);
    ia.up(P(150, 452));
    expect(ia.selected).not.toBeNull();
    expect(ia.down(P(600, 900))).toBe(false);
    expect(ia.selected).toBeNull();
  });
  it('Körper verschieben: beide Punkte um denselben Weg, ein Undo-Schritt', () => {
    const { ia, items, s } = withTrend();
    const before = items()[0]!.pts;
    ia.down(P(150, 450));
    ia.move(P(170, 430), true);
    expect(ia.view().override).not.toBeNull();
    ia.up(P(170, 430));
    const after = items()[0]!.pts;
    expect(after[0]!.t! - before[0]!.t!).toBe(2 * MIN);
    expect(after[1]!.p! - before[1]!.p!).toBe(200);
    expect(s.labels).toEqual(['Verschieben']);
  });
  it('Griff ziehen ändert nur diesen Punkt', () => {
    const { ia, items } = withTrend();
    ia.select(items()[0]!.id);
    ia.down(P(200, 400)); // Endpunkt
    ia.move(P(250, 350), true);
    ia.up(P(250, 350));
    expect(items()[0]!.pts[0]).toEqual({ t: T0 + 10 * MIN, p: 5000 });
    expect(items()[0]!.pts[1]).toEqual({ t: T0 + 25 * MIN, p: 6500 });
  });
  it('gesperrt: auswählen ja, verschieben/löschen nein; Chart pannt weiter', () => {
    const m = withTrend();
    const d = m.items()[0]!;
    m.ia.select(null);
    // Schloss setzen (wie der Store)
    (m.items()[0] as Drawing).locked = true;
    expect(m.ia.down(P(150, 450))).toBe(false);
    expect(m.ia.selected).toBe(d.id);
    expect(m.ia.deleteSelected()).toBe(false);
    (m.items()[0] as Drawing).locked = false;
    expect(m.ia.deleteSelected()).toBe(true);
    expect(m.items()).toHaveLength(0);
  });
  it('Esc hebt die Auswahl auf', () => {
    const { ia, items } = withTrend();
    ia.select(items()[0]!.id);
    expect(ia.escape()).toBe(true);
    expect(ia.selected).toBeNull();
    expect(ia.escape()).toBe(false);
  });
  it('Cursor je Zustand', () => {
    const { ia, s } = withTrend();
    ia.move(P(150, 450), false);
    expect(ia.cursor).toBe('grab');
    ia.move(P(600, 900), false);
    expect(ia.cursor).toBe('');
    s.tool = 'rect';
    ia.toolChanged();
    expect(ia.cursor).toBe('crosshair');
  });
});

describe('Tastatur der Zeichnungen', () => {
  const k = (key: string, code: string, o: Partial<DrawKeyInput> = {}): DrawKeyInput => ({
    key,
    code,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    targetTag: 'DIV',
    editable: false,
    inMenu: false,
    chartFocus: true,
    ...o,
  });
  it('Undo/Redo, Löschen, Buchstaben-Werkzeuge, Magnet', () => {
    expect(drawKeyAction(k('z', 'KeyZ', { metaKey: true }))).toEqual({ kind: 'undo' });
    expect(drawKeyAction(k('Z', 'KeyZ', { ctrlKey: true, shiftKey: true }))).toEqual({
      kind: 'redo',
    });
    expect(drawKeyAction(k('y', 'KeyY', { ctrlKey: true }))).toEqual({ kind: 'redo' });
    expect(drawKeyAction(k('y', 'KeyY', { metaKey: true }))).toBeNull();
    expect(drawKeyAction(k('Delete', 'Delete'))).toEqual({ kind: 'delete' });
    expect(drawKeyAction(k('Backspace', 'Backspace'))).toEqual({ kind: 'delete' });
    expect(drawKeyAction(k('h', 'KeyH'))).toEqual({ kind: 'tool', tool: 'hline' });
    expect(drawKeyAction(k('v', 'KeyV'))).toEqual({ kind: 'tool', tool: 'vline' });
    expect(drawKeyAction(k('t', 'KeyT'))).toEqual({ kind: 'tool', tool: 'trend' });
    expect(drawKeyAction(k('T', 'KeyT', { shiftKey: true }))).toEqual({
      kind: 'tool',
      tool: 'ray',
    });
    expect(drawKeyAction(k('r', 'KeyR'))).toEqual({ kind: 'tool', tool: 'rect' });
    expect(drawKeyAction(k('m', 'KeyM'))).toEqual({ kind: 'magnet' });
    // Alt-Kombinationen (Browser-Menüs unter Windows) und Umschalt+H usw. bleiben frei
    for (const [key, code] of [
      ['h', 'KeyH'],
      ['d', 'KeyD'],
      ['t', 'KeyT'],
    ])
      expect(drawKeyAction(k(key!, code!, { altKey: true }))).toBeNull();
    expect(drawKeyAction(k('H', 'KeyH', { shiftKey: true }))).toBeNull();
    expect(drawKeyAction(k('h', 'KeyH', { metaKey: true }))).toBeNull();
    // keine Überschneidung mit den Chart-Kürzeln (Pfeile, +/−, Pos1/Ende)
    for (const key of ['ArrowLeft', '+', '-', 'Home', 'End'])
      expect(drawKeyAction(k(key, key))).toBeNull();
  });
  it('gleiche Fokusregel wie die Chart-Kürzel', () => {
    expect(drawKeyAction(k('Backspace', 'Backspace', { targetTag: 'INPUT' }))).toBeNull();
    expect(drawKeyAction(k('z', 'KeyZ', { metaKey: true, inMenu: true }))).toBeNull();
    expect(drawKeyAction(k('z', 'KeyZ', { metaKey: true, chartFocus: false }))).toBeNull();
    expect(drawKeyAction(k('Delete', 'Delete', { editable: true }))).toBeNull();
  });
});

describe('Werkzeugzustand (PanelState)', () => {
  const ready = () => {
    const p = PanelState.fromSearch(new URLSearchParams(''));
    p.ready = true;
    return p;
  };
  it('Zeichenwerkzeuge nur in der Chart-Ansicht mit gestartetem Controller', () => {
    const p = PanelState.fromSearch(new URLSearchParams(''));
    expect(p.setTool('trend')).toBe('none');
    p.ready = true;
    expect(p.setTool('trend')).toBe('trend');
    p.setView('tpo');
    expect(p.tool).toBe('none');
    // Etappe 5: im TPO nur horizontale Linie, Rechteck (Preisband) und Messen
    expect(p.setTool('rect')).toBe('rect');
    expect(p.setTool('vline')).toBe('none');
    expect(p.setTool('trend')).toBe('none');
    expect(p.setTool('range')).toBe('none');
  });
  it('genau ein Werkzeug: Bereich messen ersetzt das Zeichenwerkzeug und umgekehrt', () => {
    const p = ready();
    p.setTool('hline');
    expect(p.toggleTool('range')).toBe('range');
    expect(p.toggleTool('rect')).toBe('rect');
    expect(p.toggleTool('rect')).toBe('select');
    expect(p.toggleTool('range')).toBe('range');
    expect(p.toggleTool('range')).toBe('none'); // „Bereich messen" funktionsgleich
  });
  it('nach dem Zeichnen zurück auf Auswahl, außer „Werkzeug behalten"', () => {
    const p = ready();
    p.setTool('trend');
    expect(p.drawingFinished()).toBe('select');
    p.keepTool = true;
    p.setTool('trend');
    expect(p.drawingFinished()).toBe('trend');
  });
  it('Werkzeug steht nicht in der URL', () => {
    const p = ready();
    const q = p.query();
    p.setTool('rect');
    expect(p.query()).toBe(q);
  });
});

describe('Zeiger-Weiche (pointercancel, zweiter Finger, andere Taste)', () => {
  const ev = (o: Partial<PointerLike> = {}): PointerLike => ({
    pointerId: 1,
    isPrimary: true,
    button: 0,
    buttons: 1,
    pointerType: 'touch',
    target: null,
    clientX: 100,
    clientY: 500,
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    ...o,
  });
  const setup = (tool: Tool = 'trend') => {
    const m = make(tool);
    const r = new PointerRouter(
      m.ia,
      { pane: () => ({ w: 1000, h: 1000 }), blocked: () => false, isControl: () => false },
      () => ({ left: 0, top: 0 }),
    );
    return { ...m, r };
  };
  it('Ziehen per Finger zeichnet; Druck gehört der Bedienung (keine Chart-Geste)', () => {
    const { r, items, s } = setup('rect');
    r.down(ev());
    expect(r.claimed).toBe(true);
    expect(r.holdsTouch).toBe(true); // touchmove wird verhindert (kein Seiten-Scroll/pointercancel)
    r.move(ev({ clientX: 200, clientY: 400 }));
    r.up(ev({ clientX: 200, clientY: 400, buttons: 0 }));
    expect(items()).toHaveLength(1);
    expect(r.holdsTouch).toBe(false);
    expect(s.locked.at(-1)).toBe(false);
  });
  it('zweiter Finger während des Zeichnens: Druck bleibt übernommen, sein Abbruch ändert nichts', () => {
    const { r, ia, s } = setup('trend');
    r.down(ev());
    r.move(ev({ clientX: 150, clientY: 450 }));
    r.down(ev({ pointerId: 2, isPrimary: false }));
    expect(r.claimed).toBe(true); // GestureTracker startet nicht mitten im Zeichnen
    r.cancelPointer({ pointerId: 2 });
    expect(ia.busy).toBe(true);
    expect(s.locked.at(-1)).toBe(true);
    // Bewegungen des zweiten Fingers werden ignoriert
    r.move(ev({ pointerId: 2, isPrimary: false, clientX: 900 }));
    expect(ia.view().draft?.pts[1]?.t).toBe(T0 + 15 * MIN);
  });
  it('Rechtsklick während eines Drucks: übernommen bleibt übernommen; sonst gehört er dem Chart', () => {
    const { r } = setup('trend');
    r.down(ev({ button: 2, pointerType: 'mouse' }));
    expect(r.claimed).toBe(false);
    r.down(ev({ pointerType: 'mouse' }));
    r.down(ev({ button: 2, pointerType: 'mouse' }));
    expect(r.claimed).toBe(true);
  });
  it('pointercancel des eigenen Zeigers: abbrechen und Chart freigeben (Freigabe-Pfade)', () => {
    const { r, ia, s } = setup('trend');
    r.down(ev());
    r.move(ev({ clientX: 200 }));
    r.cancelPointer({ pointerId: 1 });
    expect(ia.busy).toBe(false);
    expect(s.locked.at(-1)).toBe(false);
    expect(r.claimed).toBe(false);
    // Fensterwechsel/verborgene Seite
    r.down(ev());
    r.cancel();
    expect(s.locked.at(-1)).toBe(false);
    // Griff ziehen, dann Esc mitten im Druck: Sperre bis zum Loslassen, dann frei
    r.down(ev());
    r.up(ev({ buttons: 0 })); // Klick → wartet auf zweiten Punkt
    r.down(ev({ clientX: 300, clientY: 300 }));
    r.up(ev({ clientX: 300, clientY: 300, buttons: 0 }));
    ia.select(ia.view().items[0]!.id);
    r.down(ev({ clientX: 300, clientY: 300 }));
    ia.escape();
    expect(s.locked.at(-1)).toBe(true);
    r.up(ev({ clientX: 300, clientY: 300, buttons: 0 }));
    expect(s.locked.at(-1)).toBe(false);
  });
  it('Klick auf eine Überlagerung (kein Canvas) wird nicht übernommen', () => {
    const m = make('hline');
    const r = new PointerRouter(
      m.ia,
      { pane: () => ({ w: 1000, h: 1000 }), blocked: () => false, isControl: () => true },
      () => ({ left: 0, top: 0 }),
    );
    r.down(ev());
    expect(r.claimed).toBe(false);
    expect(m.items()).toHaveLength(0);
  });
  it('Alt hält den Magneten an (wie Strg/Cmd)', () => {
    const m = make('hline', true);
    const r = new PointerRouter(
      m.ia,
      { pane: () => ({ w: 1000, h: 1000 }), blocked: () => false, isControl: () => false },
      () => ({ left: 0, top: 0 }),
    );
    r.down(ev({ clientX: 57, clientY: 1000 - 597, altKey: true, pointerType: 'mouse' }));
    r.up(ev({ clientX: 57, clientY: 1000 - 597, altKey: true, pointerType: 'mouse', buttons: 0 }));
    expect(m.items()[0]!.pts[0]!.p).toBe(5970);
  });
});
