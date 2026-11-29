// Bedienung der Zeichnungen (Etappe 3): Zeichnen (Klick-Klick und Ziehen, Touch Tippen-Tippen),
// Auswahl, Griffe, Körper verschieben, Schloss, Löschen, Esc, Magnet, Umschalt-Beschränkung, Cursor.
// DrawInteraction ist eine reine Zustandsmaschine über Zeigereingaben in CSS-px der Pane (ohne DOM,
// getestet in test/drawings-interaction.test.ts); bindPointer() hängt sie an das Chart-Element.
//
// Regeln:
//  - Welches Werkzeug gilt, entscheidet allein der Werkzeugzustand des Panels (deps.tool()); nie zwei
//    Modi, die gleichzeitig Klicks verbrauchen. Mit „Bereichsprofil" (range) ist die Zeichenbedienung
//    ganz aus.
//  - Ein Druck, den die Bedienung übernimmt (Zeichnen, Griff/Körper ziehen), sperrt Scrollen/Zoomen des
//    Charts (deps.lockChart) bis zum Loslassen bzw. Abbruch (pointercancel, Fensterwechsel, Esc); er
//    zählt nicht als Chart-Geste (claimed).
//  - Ein Druck ohne Treffer gehört dem Chart (Pannen) und hebt die Auswahl auf.
//  - Messen (Etappe 4) nutzt dieselbe Zeichenbedienung (Klick-Klick/Ziehen, Magnet, Umschalt = 0/45/90°);
//    das Ergebnis ist flüchtig (`measure`, nicht im Store): es verschwindet mit Esc, dem nächsten Klick
//    ins Leere oder einer neuen Messung/Zeichnung; pin() heftet es als Zeichnung (kind 'measure') an.
//  - Angenäherte Ansicht (host.approx, TPO): nur hline/rect/measure zeichnen; hline und Rechteck nur im
//    Preis verschieben/ändern (die Zeit bleibt); angenäherte Objekte (vline, Linien, Messung) nur
//    auswählen, löschen, Stil – nie in der Zeit verschieben (keine falsche Präzision).
import {
  constrainAngle,
  constrainSquare,
  hitTest,
  snap,
  type Hit,
  type Pt,
  type ScreenShape,
} from './geometry.ts';
import type { DrawHost, DrawHostSource } from './host.ts';
import { approxKind, shapeOf, type LayerView } from './layer.ts';
import {
  makeDrawing,
  pointCount,
  revise,
  type DrawKind,
  type DrawPoint,
  type DrawStyle,
  type Drawing,
  type MeasureMode,
  type MeasureSpan,
} from './model.ts';
import { classifyGesture, dragEdge, pinPoints, shiftSpan } from './measure.ts';
import { isDrawTool, toolInTpo, type Tool } from '../tools.ts';

/** Zeigereingabe in CSS-px der Pane. */
export interface PointerIn {
  x: number;
  y: number;
  shift: boolean;
  /** Strg, Cmd oder Alt gedrückt: Magnet kurz aus */
  mod: boolean;
  pointerType?: string;
}

/** Was die Bedienung vom Panel/Store braucht. */
export interface InteractionDeps {
  source: DrawHostSource;
  sym(): string | null;
  list(sym: string): readonly Drawing[];
  add(d: Drawing): void;
  replace(sym: string, next: Drawing[], label: string): void;
  remove(sym: string, ids: string[]): void;
  tool(): Tool;
  /** Zeichnen beendet: Werkzeug zurück auf Auswahl (außer „Werkzeug behalten") */
  finished(): void;
  magnet(): boolean;
  visible(): boolean;
  style(kind: DrawKind): DrawStyle;
  now(): number;
  /** Zustand geändert (neu zeichnen, Auswahl/Cursor anzeigen) */
  changed(): void;
  /** Scrollen/Zoomen des Charts sperren (true) bzw. wieder freigeben */
  lockChart(on: boolean): void;
}

/** Zeiger muss sich so weit bewegen (CSS-px), bis aus einem Druck ein Ziehen wird. */
export const DRAG_PX = 4;

type Phase =
  /** erster Punkt gedrückt (noch kein Ziehen) */
  | 'down'
  /** Ziehen vom ersten Punkt aus */
  | 'drag'
  /** Klick-Klick: erster Punkt gesetzt, wartet auf den zweiten Klick (Vorschau folgt dem Zeiger) */
  | 'await'
  /** zweiter Klick gedrückt */
  | 'second';

interface Edit {
  mode: 'handle' | 'body';
  index: number;
  id: string;
  start: Pt;
  orig: Drawing;
  moved: boolean;
}

export class DrawInteraction {
  selected: string | null = null;
  hover: string | null = null;
  cursor = '';
  private draft: Drawing | null = null;
  private phase: Phase | null = null;
  private downAt: Pt | null = null;
  private edit: Edit | null = null;
  private override: Drawing | null = null;
  /** flüchtige Messung (Ergebnis des Messwerkzeugs, nicht gespeichert) */
  measure: Drawing | null = null;
  private locked = false;
  /** Zeigerdruck, den die Bedienung übernommen hat, ist noch unten (von bindPointer gesetzt) */
  held = false;

  private readonly deps: InteractionDeps;

  constructor(deps: InteractionDeps) {
    this.deps = deps;
  }

  /** Für die Schicht: was zu zeichnen ist. */
  view(): LayerView {
    const sym = this.deps.sym();
    return {
      items: sym ? this.deps.list(sym) : [],
      override: this.override,
      draft: this.draft,
      selected: this.selected,
      hover: this.hover,
      visible: this.deps.visible(),
      measure: this.measure && this.measure.sym === sym ? this.measure : null,
    };
  }

  /** Läuft gerade eine Zeichen- oder Ziehbedienung (Zeiger gehört nicht dem Chart)? */
  get busy(): boolean {
    return this.phase !== null || this.edit !== null;
  }
  get drawing(): boolean {
    return this.phase !== null;
  }
  /** Erster Punkt gesetzt, zweiter Klick ausstehend (Hinweis im Chart) */
  get awaiting(): boolean {
    return this.phase === 'await';
  }

  /** Ausgewählte Zeichnung (gespeicherter Stand) */
  selection(): Drawing | null {
    const sym = this.deps.sym();
    if (!sym || !this.selected) return null;
    return this.deps.list(sym).find((d) => d.id === this.selected) ?? null;
  }

  // ---------------------------------------------------------------- Zeiger

  /** Druck (Haupttaste/Finger). true = übernommen (Chart pannt nicht, keine Chart-Geste). */
  down(p: PointerIn): boolean {
    const sym = this.deps.sym();
    const tool = this.deps.tool();
    if (!sym || tool === 'range') return false;
    const h = this.deps.source.frame();
    if (!h) return false;
    if (isDrawTool(tool)) {
      // TPO: nur die dort exakt darstellbaren Werkzeuge
      if (h.approx && !toolInTpo(tool)) return false;
      if (this.phase === 'await' && this.draft) {
        this.phase = 'second';
        this.lock(true);
        this.moveDraft(h, p);
        this.emit();
        return true;
      }
      const kind = tool;
      const a = this.anchor(h, p, kind, null);
      if (!a) return false;
      const pts: DrawPoint[] = pointCount(kind) === 1 ? [a] : [a, { ...a }];
      this.draft = makeDrawing(
        sym,
        kind,
        pts,
        this.deps.style(kind),
        this.deps.now(),
        undefined,
        kind === 'measure' ? (h.approx ? 'price' : 'both') : undefined,
      );
      // eine neue Messung oder Zeichnung ersetzt die flüchtige Messung
      this.measure = null;
      this.phase = 'down';
      this.downAt = { x: p.x, y: p.y };
      this.selected = null;
      this.lock(true);
      this.emit();
      return true;
    }
    // Zeiger: Auswahl, Griff, Körper
    if (!this.deps.visible()) return false;
    const hit = this.hitAt(h, p);
    if (!hit) {
      // Druck ins Leere: Auswahl weg; die flüchtige Messung erst bei einem Klick ohne Bewegung
      // (tapEmpty) – Pannen/Zoomen behält sie
      if (this.selected) {
        this.selected = null;
        this.emit();
      }
      return false;
    }
    this.selected = hit.id;
    const d = this.deps.list(sym).find((x) => x.id === hit.id);
    // gesperrt bzw. im TPO nur angenähert darstellbar: nur auswählen, die Ansicht pannt weiter
    if (!d || d.locked || (h.approx && approxKind(d))) {
      this.emit();
      return false;
    }
    this.edit = {
      mode: hit.part === 'handle' ? 'handle' : 'body',
      index: hit.part === 'handle' ? hit.index : -1,
      id: d.id,
      start: { x: p.x, y: p.y },
      orig: d,
      moved: false,
    };
    this.lock(true);
    this.cursor = 'grabbing';
    this.emit();
    return true;
  }

  /** Zeigerbewegung; pressed = Taste/Finger unten. */
  move(p: PointerIn, pressed: boolean): void {
    const h = this.deps.source.frame();
    if (!h) return;
    if (this.phase && this.draft) {
      if (this.phase === 'down') {
        if (!pressed || !this.downAt) return;
        if (Math.hypot(p.x - this.downAt.x, p.y - this.downAt.y) < DRAG_PX) return;
        this.phase = 'drag';
      }
      this.moveDraft(h, p);
      this.emit();
      return;
    }
    if (this.edit) {
      if (!pressed) return;
      const e = this.edit;
      if (!e.moved && Math.hypot(p.x - e.start.x, p.y - e.start.y) < DRAG_PX / 2) return;
      e.moved = true;
      const next = e.mode === 'body' ? this.moved(h, e, p) : this.reshaped(h, e, p);
      if (next) this.override = next;
      this.emit();
      return;
    }
    if (!pressed) this.hoverAt(h, p);
  }

  /** Loslassen. */
  up(p: PointerIn): void {
    this.held = false;
    this.upInner(p);
    // eine während des Drucks zurückgehaltene Freigabe nachholen
    if (this.locked && !this.busy) this.lock(false);
  }

  private upInner(p: PointerIn): void {
    if (this.phase && this.draft) {
      const h = this.deps.source.frame();
      if (this.phase === 'down') {
        // Klick ohne Ziehen: Ein-Punkt-Werkzeuge fertig, sonst auf den zweiten Klick warten
        if (pointCount(this.draft.kind) === 1) this.finish();
        else {
          this.phase = 'await';
          this.lock(false); // zwischen den Klicks: Rad-Zoom/Scrollen frei
          this.emit();
        }
        return;
      }
      if (h) this.moveDraft(h, p);
      if (this.phase === 'drag' && this.tooShort(h)) {
        // kaum gezogen: wie ein Klick behandeln
        this.phase = 'await';
        this.lock(false);
        this.emit();
        return;
      }
      this.finish();
      return;
    }
    if (this.edit) {
      const e = this.edit;
      const sym = this.deps.sym();
      this.edit = null;
      if (e.moved && this.override && sym)
        this.deps.replace(sym, [this.override], e.mode === 'body' ? 'Verschieben' : 'Punkt ändern');
      this.override = null;
      this.lock(false);
      this.cursor = '';
      this.emit();
    }
  }

  /** Abbruch (pointercancel, Fensterwechsel, Werkzeug-/Symbolwechsel): nichts übernehmen. */
  cancel(release = false): void {
    if (release) this.held = false;
    const had = this.busy || this.override !== null;
    this.draft = null;
    this.phase = null;
    this.downAt = null;
    this.edit = null;
    this.override = null;
    this.lock(false);
    if (had) {
      this.cursor = '';
      this.emit();
    }
  }

  /**
   * Esc: laufendes Zeichnen/Ziehen abbrechen, sonst die flüchtige Messung entfernen, sonst Auswahl
   * aufheben. true = verbraucht.
   */
  escape(): boolean {
    if (this.busy) {
      this.cancel();
      return true;
    }
    if (this.clearMeasure()) return true;
    if (this.selected) {
      this.selected = null;
      this.emit();
      return true;
    }
    return false;
  }

  /**
   * Werkzeug gewechselt: ein Entwurf eines anderen Werkzeugs endet (ein Ziehen am Griff läuft weiter);
   * Cursor neu.
   */
  toolChanged(): void {
    const t = this.deps.tool();
    if (this.draft && t !== this.draft.kind) {
      this.draft = null;
      this.phase = null;
      this.downAt = null;
      this.lock(false);
    }
    if (isDrawTool(t) || t === 'range') {
      // neues Werkzeug: Auswahl (und ihre Eigenschaften-Leiste) weg, sie läge sonst im Weg
      if (!this.edit) this.selected = null;
      this.hover = null;
      this.hoverPart = '';
    }
    this.emit();
  }

  /** Symbolwechsel: alles zurücksetzen. */
  reset(): void {
    this.cancel();
    this.selected = null;
    this.hover = null;
    this.measure = null;
    this.emit();
  }

  /**
   * Klick ohne Bewegung, den der Chart bekam (kein Treffer auf eine Zeichnung): ins Leere – die
   * flüchtige Messung verschwindet (ein Klick in sie selbst behält sie).
   */
  tapEmpty(p: Pt): void {
    if (!this.measure || this.busy) return;
    const h = this.deps.source.frame();
    if (!h || this.insideMeasure(h, p)) return;
    if (this.deps.visible() && this.hitAt(h, p)) return;
    this.measure = null;
    this.emit();
  }

  /** Flüchtige Messung entfernen; true = es gab eine. */
  clearMeasure(): boolean {
    if (!this.measure) return false;
    this.measure = null;
    this.emit();
    return true;
  }

  /**
   * Flüchtige Messung anheften: als Zeichnung (kind 'measure') in den Store, ausgewählt (verschiebbar,
   * Stil, Undo wie andere Zeichnungen). Liefert die id oder null.
   */
  pin(): string | null {
    const m = this.measure;
    const sym = this.deps.sym();
    if (!m || !sym || m.sym !== sym) return null;
    const now = this.deps.now();
    const d = { ...m, pts: m.pts.map((q) => ({ ...q })), created: now, updated: now };
    this.measure = null;
    this.deps.add(d);
    this.selected = d.id;
    this.emit();
    return d.id;
  }

  /** Liegt p im Rahmen der flüchtigen Messung (Pixel, mit Treffer-Rand)? */
  private insideMeasure(h: DrawHost, p: Pt): boolean {
    const s = this.measure ? shapeOf(this.measure, h) : null;
    if (!s) return false;
    // gezeichnete Fläche (Zeit: Band über die ganze Höhe, Preis: über die ganze Breite)
    const b = s.band;
    if (b && p.x >= b.x0 && p.x <= b.x1 && p.y >= b.y0 && p.y <= b.y1) return true;
    return hitTest([s], p, null) !== null;
  }

  /** Entf/Rücktaste: ausgewählte (nicht gesperrte) Zeichnung löschen. */
  deleteSelected(): boolean {
    const d = this.selection();
    const sym = this.deps.sym();
    if (!d || !sym || d.locked || this.busy) return false;
    this.deps.remove(sym, [d.id]);
    this.selected = null;
    this.hover = null;
    this.emit();
    return true;
  }

  select(id: string | null): void {
    this.selected = id;
    this.emit();
  }

  // ---------------------------------------------------------------- intern

  private emit(): void {
    this.updateCursor();
    this.deps.changed();
  }

  private updateCursor(): void {
    if (this.edit) this.cursor = 'grabbing';
    else if (isDrawTool(this.deps.tool())) this.cursor = 'crosshair';
    else if (this.edit === null && this.hoverPart) this.cursor = this.hoverPart;
    else this.cursor = '';
  }
  private hoverPart = '';

  private lock(on: boolean): void {
    // Abbruch (Esc, Alt+Werkzeug) mitten im Druck: Sperre bis zum Loslassen halten, sonst pannte der
    // Rest dieses Drucks den Chart (die Bibliothek prüft handleScroll je Bewegung)
    if (!on && this.held) return;
    if (on === this.locked) return;
    this.locked = on;
    this.deps.lockChart(on);
  }

  private shapes(h: DrawHost): ScreenShape[] {
    const sym = this.deps.sym();
    if (!sym) return [];
    const out: ScreenShape[] = [];
    for (const d of this.deps.list(sym)) {
      const s = shapeOf(d, h);
      if (s) out.push(s);
    }
    return out;
  }

  private hitAt(h: DrawHost, p: Pt): Hit | null {
    return hitTest(this.shapes(h), p, this.selected);
  }

  private hoverAt(h: DrawHost, p: Pt): void {
    if (isDrawTool(this.deps.tool()) || this.deps.tool() === 'range' || !this.deps.visible()) {
      if (this.hover !== null || this.hoverPart) {
        this.hover = null;
        this.hoverPart = '';
        this.emit();
      }
      return;
    }
    const hit = this.hitAt(h, p);
    const sym = this.deps.sym();
    const d = hit && sym ? this.deps.list(sym).find((x) => x.id === hit.id) : undefined;
    const id = hit?.id ?? null;
    const fixed = d?.locked || (h.approx && d && approxKind(d));
    const part = !hit ? '' : fixed ? 'pointer' : hit.part === 'handle' ? 'move' : 'grab';
    if (id === this.hover && part === this.hoverPart) return;
    this.hover = id;
    this.hoverPart = part;
    this.emit();
  }

  /**
   * Ankerpunkt an der Zeigerposition: Zeit (ms) und Preis (Einheiten) für die Art; Magnet (wenn an und
   * Strg/Cmd nicht gedrückt), ohne Umschalt-Beschränkung (die macht der Aufrufer im Pixelraum).
   */
  private anchor(
    h: DrawHost,
    p: PointerIn,
    kind: DrawKind,
    constrained: Pt | null,
  ): DrawPoint | null {
    const at = constrained ?? p;
    let t = h.timeOfX(at.x);
    let u = h.priceOfY(at.y);
    if (t === null || u === null || !Number.isFinite(t) || !Number.isFinite(u)) return null;
    t = Math.round(t);
    u = Math.round(u);
    if (!constrained && this.deps.magnet() && !p.mod && h.snapBar) {
      const bar = h.snapBar(t, at.y);
      if (bar) {
        const r = snap({
          x: at.x,
          y: at.y,
          bar,
          xOfBar: h.xOfTime(bar.t),
          yOfPrice: (v) => h.yOfPrice(v),
        });
        if (r.t !== null) t = r.t;
        if (r.p !== null) u = r.p;
      }
    }
    if (u < 1) u = 1;
    // alle Arten speichern Zeit und Preis (hline: Zeit = Lage des Griffs, vline: Preis = Lage des Griffs)
    void kind;
    return { t, p: u };
  }

  /** Zweiten Punkt (bzw. den einzigen) des Entwurfs an den Zeiger setzen. */
  private moveDraft(h: DrawHost, p: PointerIn): void {
    const d = this.draft!;
    if (pointCount(d.kind) === 1) {
      const a = this.anchor(h, p, d.kind, null);
      if (a) this.draft = { ...d, pts: [a] };
      return;
    }
    const first = d.pts[0]!;
    const c = this.constrain(h, d.kind, first, p);
    const a = this.anchor(h, p, d.kind, c);
    if (!a) return;
    if (d.kind === 'measure') {
      const mode = this.measureMode(h, first, c ?? p);
      const pts = normalizeMeasure(first, a, mode);
      this.draft = withSpan(h, { ...d, mode, pts });
      return;
    }
    this.draft = { ...d, pts: [first, a] };
  }

  /** Art der Messung aus der Geste (Pixel von A zum Zeiger); im TPO immer Preis. */
  private measureMode(h: DrawHost, first: DrawPoint, to: Pt): MeasureMode {
    if (h.approx) return 'price';
    const x = first.t === undefined ? null : h.xOfTime(first.t);
    const y = first.p === undefined ? null : h.yOfPrice(first.p);
    if (x === null || y === null) return 'both';
    return classifyGesture(to.x - x, to.y - y);
  }

  /** Umschalt: Pixel des beschränkten Punkts relativ zum festen Punkt fixed, sonst null. */
  private constrain(h: DrawHost, kind: DrawKind, fixed: DrawPoint, p: PointerIn): Pt | null {
    if (!p.shift || fixed.t === undefined || fixed.p === undefined) return null;
    const x = h.xOfTime(fixed.t);
    const y = h.yOfPrice(fixed.p);
    if (x === null || y === null) return null;
    if (kind === 'trend' || kind === 'ray' || kind === 'measure')
      return constrainAngle({ x, y }, p);
    if (kind === 'rect') return constrainSquare({ x, y }, p);
    return null;
  }

  private tooShort(h: DrawHost | null): boolean {
    if (!h || !this.draft || pointCount(this.draft.kind) === 1) return false;
    const s = shapeOf(this.draft, h);
    if (!s) return true;
    const [a, b] = s.pts as [Pt, Pt];
    return Math.hypot(b.x - a.x, b.y - a.y) < DRAG_PX;
  }

  private finish(): void {
    const d = this.draft;
    this.draft = null;
    this.phase = null;
    this.downAt = null;
    this.lock(false);
    if (d) {
      const now = this.deps.now();
      const done = { ...d, created: now, updated: now };
      // TPO: Rechteck als Preisband – Zeitanker auf die Tagesgrenzen der überstrichenen Spalten
      const h = d.kind === 'rect' ? this.deps.source.frame() : null;
      if (h?.bandAnchors) {
        const [a, b] = d.pts as [Required<DrawPoint>, Required<DrawPoint>];
        const [t0, t1] = h.bandAnchors(a.t, b.t);
        done.pts =
          a.t <= b.t
            ? [
                { ...a, t: t0 },
                { ...b, t: t1 },
              ]
            : [
                { ...a, t: t1 },
                { ...b, t: t0 },
              ];
      }
      if (d.kind === 'measure') {
        // Messung: flüchtig (Karte im Chart); erst „anheften" legt sie als Zeichnung an. Punkte auf die
        // Kanten der festen Spanne (sie laufen beim späteren Verschieben nie auseinander)
        if (done.span && done.mode !== 'price') done.pts = pinPoints(done.pts, done.span);
        this.measure = done;
        this.selected = null;
      } else {
        this.deps.add(done);
        this.selected = done.id;
      }
    }
    this.deps.finished();
    this.emit();
  }

  /** Körper verschieben: alle Punkte um den Zeigerweg (Pixel) versetzt, zurück in Zeit/Preis. */
  private moved(h: DrawHost, e: Edit, p: PointerIn): Drawing | null {
    // angenähert (TPO): nur im Preis verschieben, die Zeit bleibt
    const dx = h.approx ? 0 : p.x - e.start.x;
    const o = e.orig;
    if (o.kind === 'measure' && o.span && o.mode !== 'price') {
      // Messung: Spanne um ganze Bars des aktuellen Zeitrahmens versetzen (Länge exakt), Preise frei
      const span = this.shiftedSpan(h, o.span, dx);
      const pr = this.movedPrices(h, o.pts, p.y - e.start.y);
      if (!span || !pr) return null;
      return revise(o, { span, pts: pinPoints(pr, span) }, this.deps.now());
    }
    const dy = p.y - e.start.y;
    const pts: DrawPoint[] = [];
    for (const q of e.orig.pts) {
      const n: DrawPoint = {};
      if (q.t !== undefined && dx === 0) n.t = q.t;
      else if (q.t !== undefined) {
        const x = h.xOfTime(q.t);
        const t = x === null ? null : h.timeOfX(x + dx);
        if (t === null) return null;
        n.t = Math.round(t);
      }
      if (q.p !== undefined) {
        const y = h.yOfPrice(q.p);
        const u = y === null ? null : h.priceOfY(y + dy);
        if (u === null) return null;
        n.p = Math.max(1, Math.round(u));
      }
      pts.push(n);
    }
    // horizontale Linie: nur der Preis wandert sichtbar (die Zeit hält nur den Griff); vertikal umgekehrt
    return revise(e.orig, { pts }, this.deps.now());
  }

  /** Spanne um den Zeigerweg dx (px) in ganzen Bars des aktuellen Zeitrahmens versetzt. */
  private shiftedSpan(h: DrawHost, span: MeasureSpan, dx: number): MeasureSpan | null {
    if (dx === 0 || !h.spanOf) return { ...span };
    const bar = h.spanOf(span.from, span.from);
    if (!bar) return null;
    const w = bar.to - bar.from;
    const ex = (t: number) => (h.edgeX ? h.edgeX(t) : h.xOfTime(t));
    const x0 = ex(bar.from);
    const x1 = ex(bar.to);
    if (x0 === null || x1 === null || !(x1 > x0)) return null;
    return shiftSpan(span, Math.round(dx / (x1 - x0)), w);
  }

  /** Preise der Punkte um dy (px) versetzt. */
  private movedPrices(h: DrawHost, pts: readonly DrawPoint[], dy: number): DrawPoint[] | null {
    const out: DrawPoint[] = [];
    for (const q of pts) {
      const n: DrawPoint = { ...q };
      if (q.p !== undefined) {
        const y = h.yOfPrice(q.p);
        const u = y === null ? null : h.priceOfY(y + dy);
        if (u === null) return null;
        n.p = Math.max(1, Math.round(u));
      }
      out.push(n);
    }
    return out;
  }

  /** Griff ziehen: Punkt bzw. Ecke an den Zeiger (Magnet, Umschalt relativ zum Gegenpunkt). */
  private reshaped(h: DrawHost, e: Edit, p: PointerIn): Drawing | null {
    const d = e.orig;
    const pts = d.pts.map((q) => ({ ...q }));
    if (h.approx) {
      // TPO: nur der Preis des Griffs (horizontale Linie, Rechteckkante); die Zeit bleibt
      const a = this.anchor(h, p, d.kind, null);
      if (!a || a.p === undefined) return null;
      if (d.kind === 'hline') pts[0] = { ...pts[0]!, p: a.p };
      else if (d.kind === 'rect') {
        // Ecken 0 = pts0, 1 = pts1, 2 = (t0, p1), 3 = (t1, p0)
        const which = e.index === 0 || e.index === 3 ? 0 : 1;
        pts[which] = { ...pts[which]!, p: a.p };
      } else return null;
      return revise(d, { pts }, this.deps.now());
    }
    if (d.kind === 'measure') {
      const other = pts[e.index === 0 ? 1 : 0]!;
      const c = this.constrain(h, d.kind, other, p);
      const a = this.anchor(h, p, d.kind, c);
      if (!a) return null;
      const mode = d.mode ?? 'both';
      // die Art bleibt: Zeitmessung waagrecht, Preismessung senkrecht (A bestimmt die feste Achse)
      const n = e.index === 0 ? normalizeMeasure(a, other, mode) : normalizeMeasure(other, a, mode);
      if (!d.span || mode === 'price' || !h.spanOf || a.t === undefined)
        return revise(d, { pts: n }, this.deps.now());
      // nur die gezogene Kante ändert sich (Raster des aktuellen Zeitrahmens), die andere bleibt exakt
      const aFirst = (d.pts[0]!.t ?? 0) <= (d.pts[1]!.t ?? 0);
      const edge = (e.index === 0) === aFirst ? 'from' : 'to';
      const bar = h.spanOf(a.t, a.t);
      if (!bar) return null;
      const span = dragEdge(d.span, edge, bar);
      return revise(
        d,
        {
          span,
          pts: pinPoints(
            d.pts.map((q, i) => {
              const np = n[i]!.p;
              return np === undefined ? q : { ...q, p: np };
            }),
            span,
          ),
        },
        this.deps.now(),
      );
    }
    if (d.kind === 'hline' || d.kind === 'vline') {
      const a = this.anchor(h, p, d.kind, null);
      if (!a) return null;
      pts[0] = a;
    } else if (d.kind === 'trend' || d.kind === 'ray') {
      const other = pts[e.index === 0 ? 1 : 0]!;
      const c = this.constrain(h, d.kind, other, p);
      const a = this.anchor(h, p, d.kind, c);
      if (!a) return null;
      pts[e.index] = a;
    } else {
      // Ecken: 0 = pts0, 1 = pts1, 2 = (t0, p1), 3 = (t1, p0); Gegenecke 0↔1, 2↔3
      const opp = [1, 0, 3, 2][e.index]!;
      const [p0, p1] = pts as [Required<DrawPoint>, Required<DrawPoint>];
      const corner = (i: number): DrawPoint =>
        i === 0 ? p0 : i === 1 ? p1 : i === 2 ? { t: p0.t, p: p1.p } : { t: p1.t, p: p0.p };
      const c = this.constrain(h, d.kind, corner(opp), p);
      const a = this.anchor(h, p, d.kind, c);
      if (!a || a.t === undefined || a.p === undefined) return null;
      if (e.index === 0) pts[0] = a;
      else if (e.index === 1) pts[1] = a;
      else if (e.index === 2) {
        pts[0] = { t: a.t, p: p0.p };
        pts[1] = { t: p1.t, p: a.p };
      } else {
        pts[1] = { t: a.t, p: p1.p };
        pts[0] = { t: p0.t, p: a.p };
      }
    }
    return revise(d, { pts }, this.deps.now());
  }
}

/**
 * Feste Spanne einer Messung (ganze Bars des aktuellen Zeitrahmens) aus ihren Punkten, wenn die Ansicht
 * sie bestimmen kann (Chart); sonst bleibt die bisherige.
 */
function withSpan(h: DrawHost, d: Drawing): Drawing {
  if (d.kind !== 'measure' || !h.spanOf) return d;
  const [a, b] = d.pts;
  if (a?.t === undefined || b?.t === undefined) return d;
  const span = h.spanOf(a.t, b.t);
  return span ? { ...d, span } : d;
}

/**
 * Punkte einer Messung nach ihrer Art: Zeitmessung waagrecht (B im Preis von A), Preismessung senkrecht
 * (B in der Zeit von A), sonst unverändert.
 */
export function normalizeMeasure(a: DrawPoint, b: DrawPoint, mode: MeasureMode): DrawPoint[] {
  const pt = (t: number | undefined, p: number | undefined): DrawPoint => {
    const o: DrawPoint = {};
    if (t !== undefined) o.t = t;
    if (p !== undefined) o.p = p;
    return o;
  };
  if (mode === 'time') return [{ ...a }, pt(b.t, a.p)];
  if (mode === 'price') return [{ ...a }, pt(a.t, b.p)];
  return [{ ...a }, { ...b }];
}

// ------------------------------------------------------------------ Zeiger-Weiche

export interface BindOptions {
  /** Pane-Bereich (CSS-px relativ zum Element), in dem gezeichnet wird */
  pane(): { w: number; h: number };
  /** Klick hat nur ein Menü geschlossen (Touch) */
  blocked(): boolean;
  /** Ziel ist ein Bedienelement/Überlagerung im Chart (nicht die Zeichenfläche): nicht übernehmen */
  isControl(t: EventTarget | null): boolean;
}

/** Was die Weiche von einem PointerEvent braucht (in Tests ersetzbar). */
export interface PointerLike {
  pointerId: number;
  isPrimary: boolean;
  button: number;
  buttons: number;
  pointerType: string;
  target: EventTarget | null;
  clientX: number;
  clientY: number;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
}

/**
 * Zeigerereignisse → Bedienung, ohne DOM (getestet): übernimmt nur Drücke der Haupttaste/des ersten
 * Fingers auf der Zeichenfläche; ein weiterer Finger, eine andere Taste oder ein Abbruch eines anderen
 * Zeigers ändern an einem laufenden Druck nichts. `claimed` sagt der Gestenerkennung des Charts, ob der
 * gerade laufende Druck der Bedienung gehört.
 */
export class PointerRouter {
  /** übernommener Zeiger oder null */
  active: number | null = null;
  claimed = false;
  /** nicht übernommener Druck des Hauptzeigers (Klick ins Leere, falls er sich nicht bewegt) */
  private tap: { id: number; x: number; y: number; moved: boolean } | null = null;
  private readonly ia: DrawInteraction;
  private readonly o: BindOptions;
  private readonly origin: () => { left: number; top: number };

  constructor(ia: DrawInteraction, o: BindOptions, origin: () => { left: number; top: number }) {
    this.ia = ia;
    this.o = o;
    this.origin = origin;
  }

  local(e: PointerLike): PointerIn {
    const r = this.origin();
    return {
      x: e.clientX - r.left,
      y: e.clientY - r.top,
      shift: e.shiftKey,
      // Magnet kurz aus: Strg, Cmd oder Alt (macOS: Strg+Klick ist ein Rechtsklick)
      mod: e.ctrlKey || e.metaKey || e.altKey,
      pointerType: e.pointerType,
    };
  }

  private inPane(p: PointerIn): boolean {
    const s = this.o.pane();
    return p.x >= 0 && p.y >= 0 && p.x < s.w && p.y < s.h;
  }

  down(e: PointerLike): void {
    // weiterer Finger / andere Taste: ein laufender Druck bleibt übernommen (keine Chart-Geste mitten
    // im Zeichnen), sonst gehört der Druck dem Chart
    if (!e.isPrimary || e.button !== 0) {
      this.claimed = this.active !== null;
      if (this.tap) this.tap.moved = true; // zweiter Finger/andere Taste: kein Klick ins Leere
      return;
    }
    this.claimed = false;
    this.tap = null;
    if (this.o.isControl(e.target) || this.o.blocked()) return;
    const p = this.local(e);
    if (!this.inPane(p)) return;
    if (this.ia.down(p)) {
      this.claimed = true;
      this.active = e.pointerId;
      this.ia.held = true;
    } else this.tap = { id: e.pointerId, x: p.x, y: p.y, moved: false };
  }

  move(e: PointerLike): void {
    const t = this.tap;
    if (t && e.pointerId === t.id && !t.moved) {
      const q = this.local(e);
      if (Math.hypot(q.x - t.x, q.y - t.y) >= DRAG_PX) t.moved = true;
    }
    if (this.active !== null && e.pointerId !== this.active) return;
    const p = this.local(e);
    // Hover nur über der Pane; Ziehen/Zeichnen auch außerhalb weiter
    if (this.active === null && !this.ia.awaiting && !this.inPane(p)) return;
    this.ia.move(p, e.buttons !== 0 || (e.pointerType !== 'mouse' && this.active !== null));
  }

  up(e: PointerLike): void {
    const t = this.tap;
    if (t && e.pointerId === t.id) {
      this.tap = null;
      if (!t.moved) this.ia.tapEmpty(this.local(e));
    }
    if (this.active === null || e.pointerId !== this.active) return;
    this.active = null;
    this.ia.up(this.local(e));
  }

  /** pointercancel: nur der übernommene Zeiger (ein zweiter Finger bricht nichts ab) */
  cancelPointer(e: Pick<PointerLike, 'pointerId'>): void {
    if (this.active === null || e.pointerId === this.active) this.cancel();
  }

  /** Fensterwechsel, verborgene Seite: immer abbrechen und freigeben */
  cancel(): void {
    this.active = null;
    this.claimed = false;
    this.tap = null;
    this.ia.cancel(true);
  }

  leave(): void {
    if (this.active === null && !this.ia.awaiting)
      this.ia.move({ x: -1e6, y: -1e6, shift: false, mod: false }, false);
  }

  /** Touch: solange ein Druck übernommen ist, darf der Browser nicht scrollen (sonst pointercancel) */
  get holdsTouch(): boolean {
    return this.active !== null;
  }
}

/**
 * Zeigerereignisse des Chart-Elements an die Bedienung: Druck in der Erfassungsphase (vor der
 * Bibliothek und der Gestenerkennung), Bewegen/Loslassen am Fenster (auch außerhalb weiterziehen),
 * Abbruch bei pointercancel (nur des eigenen Zeigers), Fensterwechsel und verborgener Seite.
 * Touch: lightweight-charts behandelt Ziehen bei gesperrtem Scrollen als Seiten-Scroll und ruft kein
 * preventDefault – der Browser bräche den Druck dann nach wenigen ms mit pointercancel ab. Darum hier
 * touchmove (nicht passiv, Erfassungsphase) während eines übernommenen Drucks verhindern.
 */
export function bindPointer(
  el: HTMLElement,
  ia: DrawInteraction,
  o: BindOptions,
): { claimed: () => boolean; dispose: () => void } {
  const r = new PointerRouter(ia, o, () => el.getBoundingClientRect());
  const onDown = (e: PointerEvent) => r.down(e);
  const onMove = (e: PointerEvent) => r.move(e);
  const onUp = (e: PointerEvent) => r.up(e);
  const onPointerCancel = (e: PointerEvent) => r.cancelPointer(e);
  const onCancel = () => r.cancel();
  const onVis = () => {
    if (document.visibilityState !== 'visible') r.cancel();
  };
  const onLeave = () => r.leave();
  const onTouchMove = (e: TouchEvent) => {
    if (r.holdsTouch && e.cancelable) e.preventDefault();
  };
  el.addEventListener('pointerdown', onDown, true);
  el.addEventListener('pointerleave', onLeave);
  el.addEventListener('touchmove', onTouchMove, { capture: true, passive: false });
  window.addEventListener('pointermove', onMove, { passive: true });
  window.addEventListener('pointerup', onUp, true);
  window.addEventListener('pointercancel', onPointerCancel, true);
  window.addEventListener('blur', onCancel);
  document.addEventListener('visibilitychange', onVis);
  return {
    claimed: () => r.claimed,
    dispose: () => {
      el.removeEventListener('pointerdown', onDown, true);
      el.removeEventListener('pointerleave', onLeave);
      el.removeEventListener('touchmove', onTouchMove, true);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onPointerCancel, true);
      window.removeEventListener('blur', onCancel);
      document.removeEventListener('visibilitychange', onVis);
    },
  };
}
