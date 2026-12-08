// Unterflächen unter dem Kursbereich (Volumenbalken, Stats-Grid, später z. B. CVD): eine geordnete,
// generische Liste. Hier die reine, getestete Logik, die für jede Fläche gleich gilt:
//  - Rang (Reihenfolge von oben nach unten) und Einfügeposition der Pane,
//  - Aufteilung der festen Chart-Höhe (die Hauptpane gibt ab, die Gesamthöhe bleibt),
//  - Erkennung eines gezogenen Trenners,
//  - Weitergabe von Live-Änderungen einzelner Bars an alle Serien,
//  - URL-Schalter je Fläche (Tabelle; das Stats-Grid behält seine bisherigen Parameter sg/sgr).
// Den Zustand je Fläche (Serie, gewünschte Höhe, Hover-Text) hält der Controller in derselben Liste.
import { MAIN_MIN_PX, MAIN_MIN_SHARE, STATS_MIN_PANE_PX } from './stats-grid.ts';

/** Kennungen der Unterflächen. Neue Fläche: hier, in SUB_PANE_RANK und (falls schaltbar) in SUB_PANE_TOGGLES. */
export type SubPaneId = 'vol' | 'cvd' | 'stats';

/** Reihenfolge von oben nach unten (Lücken lassen Platz für weitere Flächen, z. B. CVD = 20). */
export const SUB_PANE_RANK: Readonly<Record<SubPaneId, number>> = { vol: 10, cvd: 20, stats: 100 };

/**
 * Schaltbare Unterflächen werden erst ab dieser Chart-Höhe (Summe aller Panes, CSS-px) angelegt; darunter
 * blieben Kurs und Fläche unlesbar (Review H7). Der Schalter bleibt an, die Fläche kommt zurück, sobald
 * das Fenster wieder groß genug ist; der Hinweis steht in der Statuszeile. Das Stats-Grid hat keine
 * Schwelle (Verhalten wie bisher: es schrumpft bis auf 30 px).
 *
 * Mindesthöhen-Regel bei drei Flächen (wenig Platz): zuerst weicht die CVD-Linie (optional, unter
 * 360 px), dann die Volumenbalken (unter 260 px); das Stats-Grid bleibt. Innerhalb der angelegten
 * Flächen verteilt layoutSubPanes von oben nach unten – die unterste Fläche schrumpft zuerst.
 */
export const SUB_PANE_MIN_CHART_PX: Readonly<Record<SubPaneId, number>> = {
  vol: 260,
  cvd: 360,
  stats: 0,
};

/** Passt die Fläche bei Chart-Höhe totalPx? Unbekannte Höhe (≤ 0, vor dem Layout, verborgen): ja. */
export function subPaneFits(id: SubPaneId, totalPx: number): boolean {
  return !(totalPx > 0) || totalPx >= SUB_PANE_MIN_CHART_PX[id];
}

/** Hinweis zu Flächen, die wegen zu kleiner Chart-Höhe nicht angelegt sind ('' = keine). */
export function subPaneHiddenNote(ids: readonly SubPaneId[]): string {
  if (ids.length === 0) return '';
  const names = ids.map(
    (id) =>
      `${SUB_PANE_TOGGLES.find((t) => t.id === id)?.label ?? id} (unter ${SUB_PANE_MIN_CHART_PX[id]} px)`,
  );
  return `${names.join(', ')} ausgeblendet: Chart zu niedrig (Fenster vergrößern)`;
}

/** Mindesthöhe einer Pane der Bibliothek (lightweight-charts MIN_PANE_HEIGHT). */
export const MIN_PANE_PX = STATS_MIN_PANE_PX;

/**
 * Index, an dem die Pane einer Unterfläche mit Rang `rank` stehen muss: Pane 0 ist die Hauptpane,
 * darunter alle aktiven Unterflächen nach Rang (`activeRanks` = Ränge der übrigen aktiven Flächen).
 */
export function subPaneIndex(rank: number, activeRanks: readonly number[]): number {
  return 1 + activeRanks.filter((r) => r < rank).length;
}

/**
 * Aufteilung der Chart-Höhe totalPx (Summe aller Panes, CSS-px) auf Hauptpane und Unterflächen.
 * `wants` = gewünschte Höhen der Unterflächen in Anzeige-Reihenfolge (von oben), bereits nach der
 * eigenen Regel der Fläche begrenzt. Regeln:
 *  - Die Summe ist immer genau totalPx (die Gesamthöhe ändert sich nie).
 *  - Die Hauptpane behält mindestens max(200 px, 40 %); die Flächen bekommen von oben nach unten ihre
 *    Wunschhöhe, soweit der Rest reicht – jede spätere Fläche behält dabei mindestens 30 px.
 *  - Jede Fläche hat mindestens 30 px (Mindesthöhe der Bibliothek); reicht die Höhe dafür nicht, gibt
 *    die Hauptpane bis auf 30 px ab.
 *  - Unter (Flächen + 1) × 30 px (z. B. < 90 px bei zwei Flächen) gibt es keine sinnvolle Aufteilung:
 *    alle Panes gleich hoch, den Rest bekommt die Hauptpane (die Bibliothek erzwingt dann ohnehin ihre
 *    Mindesthöhen; die Summe bleibt totalPx).
 */
export function layoutSubPanes(
  totalPx: number,
  wants: readonly number[],
): { main: number; sizes: number[] } {
  const n = wants.length;
  const total = Math.max(0, Math.floor(totalPx));
  if (n === 0) return { main: total, sizes: [] };
  if (total < (n + 1) * MIN_PANE_PX) {
    const each = Math.floor(total / (n + 1));
    return { main: total - each * n, sizes: wants.map(() => each) };
  }
  const mainMin = Math.max(MAIN_MIN_PX, Math.ceil(total * MAIN_MIN_SHARE));
  const sizes: number[] = [];
  let used = 0;
  for (let k = 0; k < n; k++) {
    const later = (n - 1 - k) * MIN_PANE_PX;
    const room = total - mainMin - used - later;
    const h = Math.max(MIN_PANE_PX, Math.min(Math.round(wants[k]!), room));
    sizes.push(h);
    used += h;
  }
  // die Hauptpane nie unter 30 px: notfalls geben die Flächen von unten wieder ab
  let main = total - used;
  for (let k = n - 1; k >= 0 && main < MIN_PANE_PX; k--) {
    const give = Math.min(MIN_PANE_PX - main, sizes[k]! - MIN_PANE_PX);
    if (give > 0) {
      sizes[k]! -= give;
      main += give;
    }
  }
  return { main, sizes };
}

/**
 * Ende eines Zeigerdrucks: Höhen der Unterflächen davor (`from`) und danach (`to`, gleiche Kennungen).
 * Ein gezogener Trenner ändert die beiden angrenzenden Panes; Änderungen unter 2 px gelten nicht als
 * Ziehen (Rundung beim Layout). Ergebnis: Kennungen der veränderten Flächen.
 */
export function draggedSubPanes(
  from: ReadonlyMap<string, number>,
  to: ReadonlyMap<string, number>,
): string[] {
  const out: string[] = [];
  for (const [id, h] of to) {
    const f = from.get(id);
    if (f !== undefined && Math.abs(h - f) >= 2) out.push(id);
  }
  return out;
}

/** Ziel einer Live-Änderung (Serie der Bibliothek). */
export interface BarUpdateTarget<T> {
  update(item: T, historical?: boolean): void;
}

/**
 * Live-Änderungen einzelner Bars an alle Serien weitergeben, die dieselben Bar-Items zeigen (Kerzen,
 * Footprint, Unterflächen) – an beiden Live-Stellen des Controllers dieselbe Liste, damit keine Serie
 * eine Änderung verpasst.
 */
export function forwardBarUpdates<T>(
  updates: readonly { item: T; historical: boolean }[],
  targets: readonly (BarUpdateTarget<T> | null | undefined)[],
): void {
  for (const u of updates) for (const t of targets) t?.update(u.item, u.historical);
}

// ---------------------------------------------------------------- URL-Schalter

/** Schaltbare Unterflächen mit eigenem URL-Parameter (das Stats-Grid hat sg/sgr in footprint-options). */
export interface SubPaneToggle {
  id: Exclude<SubPaneId, 'stats'>;
  /** URL-Parameter; geschrieben wird nur die Abweichung vom Standard (`<param>=0` bzw. `=1`) */
  param: string;
  def: boolean;
  label: string;
  title: string;
}

export const SUB_PANE_TOGGLES: readonly SubPaneToggle[] = [
  {
    id: 'vol',
    param: 'vb',
    def: true,
    label: 'Volumenbalken',
    title:
      'Volumenbalken unter dem Kurs: je Kerze das Volumen (Bid + Ask, Basiswährung), grün = Schluss ≥ Eröffnung, sonst rot; eigene Skala rechts; Höhe am Trenner ziehen (je Gerät und Seite gemerkt)',
  },
  {
    id: 'cvd',
    param: 'cvd',
    def: false,
    label: 'CVD',
    title:
      'CVD-Linie unter dem Kurs: kumuliertes Delta (Ask − Bid, Basiswährung) je Tag (Sitzungsbeginn, wie „CVD Tag" im Stats-Grid) oder fortlaufend; Nulllinie, eigene Skala rechts; Höhe am Trenner ziehen',
  },
];

/** CVD-Modus: je Tag (Standard) oder fortlaufend über den geladenen Bereich; URL cvdm=run. */
export type CvdModeParam = 'day' | 'run';

export function parseCvdMode(q: URLSearchParams): CvdModeParam {
  return q.get('cvdm') === 'run' ? 'run' : 'day';
}

export function cvdModeQuery(m: CvdModeParam): string {
  return m === 'run' ? '&cvdm=run' : '';
}

export type SubPaneToggles = Record<SubPaneToggle['id'], boolean>;

export function subPaneDefaults(): SubPaneToggles {
  return Object.fromEntries(SUB_PANE_TOGGLES.map((t) => [t.id, t.def])) as SubPaneToggles;
}

/** Fehlt der Parameter (auch in jedem alten Link), gilt der Standard; `0` = aus, sonst an. */
export function parseSubPaneToggles(q: URLSearchParams): SubPaneToggles {
  const out = subPaneDefaults();
  for (const t of SUB_PANE_TOGGLES) {
    const v = q.get(t.param);
    if (v !== null) out[t.id] = v !== '0';
  }
  return out;
}

/** Query-Teil (mit führendem &) nur für Abweichungen vom Standard – alte Links behalten ihre Form. */
export function subPaneTogglesQuery(s: SubPaneToggles): string {
  let q = '';
  for (const t of SUB_PANE_TOGGLES) if (s[t.id] !== t.def) q += `&${t.param}=${s[t.id] ? 1 : 0}`;
  return q;
}
