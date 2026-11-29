// Panels der App (Etappe 6): Start aus der URL, Split an/aus, Panel schließen, Seiten tauschen, aktives
// Panel und Teilerposition – die Logik von App.svelte als testbares Modul (test/split-model.test.ts).
//
// Regeln:
//  - Split an: Panel B entsteht als Kopie von A (bzw. wie zuletzt in diesem Tab, sessionStorage); das
//    aktive Panel bleibt (kein Sprung), B wird erst durch Klick/Fokus aktiv.
//  - Split aus: Panel A (links) bleibt immer – dieselbe Instanz mit Ladezustand und Ansicht –, B wird
//    für erneutes Einschalten gemerkt. Nur das ✕ eines Panels schließt ausdrücklich dieses Panel; das
//    verbleibende wird Panel 0.
//  - URL: Panel 0 ohne Präfix (alte Links zeichengleich), Panel 1 mit `b.`, dazu split=1&sp.
/* eslint-disable svelte/prefer-svelte-reactivity -- URLSearchParams/Set hier nur als Zwischenwerte */
import { PanelState } from './panel-state.svelte.ts';
import {
  hasPrefixed,
  loadStoredB,
  parseSplitUrl,
  roundSp,
  SP_DEFAULT,
  splitQuery,
  storeB,
} from './split.ts';
import { buildSearch, PANEL_PREFIX, type AppUrl } from './url-state.ts';

type KV = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
type PanelStore = Pick<Storage, 'getItem' | 'setItem'> | null | undefined;

export class SplitModel {
  panels = $state.raw<PanelState[]>([]);
  /** aktives Panel (Index): Tastatur, Fenstertitel, Vorrang der Abfragen */
  active = $state(0);
  /** Teiler: Anteil des linken Panels */
  sp = $state(SP_DEFAULT);
  private readonly session: KV | null;
  /** Speicher der Panels (gemerkter Profilmodus; Tests: eigener) */
  private readonly store: PanelStore;

  constructor(params: URLSearchParams, session: KV | null, store?: PanelStore) {
    this.session = session;
    this.store = store;
    const sv = parseSplitUrl(params);
    const a = PanelState.fromSearch(params, PANEL_PREFIX.a, store);
    this.sp = sv.sp;
    this.panels = sv.split
      ? [
          a,
          hasPrefixed(params, PANEL_PREFIX.b)
            ? PanelState.fromSearch(params, PANEL_PREFIX.b, store)
            : this.copyOf(a),
        ]
      : [a];
  }

  get isSplit(): boolean {
    return this.panels.length > 1;
  }

  /** zweites Panel als Kopie (gleiches Symbol, gleiche Ansicht, gleicher Zeitrahmen, gleiche Ebenen) */
  private copyOf(ps: PanelState): PanelState {
    return PanelState.fromSearch(
      new URLSearchParams(ps.query(PANEL_PREFIX.b)),
      PANEL_PREFIX.b,
      this.store,
    );
  }

  private assignPrefixes(): void {
    this.panels.forEach((p, i) => (p.prefix = i === 0 ? PANEL_PREFIX.a : PANEL_PREFIX.b));
  }

  /** Suche der App (`?…`) aus den Panels, Split-Teil und App-Parametern. */
  search(app: AppUrl): string {
    return buildSearch(
      this.panels.map((p, i) => p.query(i === 0 ? PANEL_PREFIX.a : PANEL_PREFIX.b)),
      app,
      splitQuery({ split: this.isSplit, sp: this.sp }),
    );
  }

  /** Split an; false = schon an. Das aktive Panel bleibt. */
  enable(): boolean {
    if (this.panels.length > 1) return false;
    const st = loadStoredB(this.session);
    const b = st
      ? PanelState.fromSearch(new URLSearchParams(st.q), PANEL_PREFIX.b, this.store)
      : this.copyOf(this.panels[0]!);
    if (st) this.sp = st.sp;
    this.panels = [this.panels[0]!, b];
    this.assignPrefixes();
    return true;
  }

  /**
   * Panel i ausdrücklich schließen (sein ✕): das andere bleibt und wird Panel 0; das geschlossene wird
   * für erneutes Einschalten gemerkt. Liefert das geschlossene Panel (oder null).
   */
  close(i: number): PanelState | null {
    if (this.panels.length < 2 || (i !== 0 && i !== 1)) return null;
    const closed = this.panels[i]!;
    const keep = this.panels[1 - i]!;
    storeB(this.session, { q: closed.query(PANEL_PREFIX.b), sp: this.sp });
    this.panels = [keep];
    this.assignPrefixes();
    this.active = 0;
    return closed;
  }

  /** Split-Knopf: an bzw. aus (aus = Panel B schließen, A bleibt immer). */
  toggle(): PanelState | null {
    if (this.panels.length > 1) return this.close(1);
    this.enable();
    return null;
  }

  /** Seiten tauschen; das aktive Panel bleibt aktiv (wechselt die Seite mit). */
  swap(): boolean {
    if (this.panels.length < 2) return false;
    this.panels = [this.panels[1]!, this.panels[0]!];
    this.assignPrefixes();
    this.active = 1 - this.active;
    return true;
  }

  /** false = schon aktiv bzw. ungültig */
  setActive(i: number): boolean {
    if (i === this.active || i < 0 || i >= this.panels.length) return false;
    this.active = i;
    return true;
  }

  setSp(x: number): void {
    this.sp = roundSp(x);
  }

  /** Symbole, die eine Live-Verbindung brauchen (Chart-Ansicht; TPO gibt sie frei). */
  liveSymbols(): string[] {
    return [...new Set(this.panels.filter((p) => p.view === 'chart').map((p) => p.sym))];
  }
}
