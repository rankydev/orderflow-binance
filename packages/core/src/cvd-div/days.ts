// Marker ganzer UTC-Tage mit festem Startpunkt (Konzept §8) – die Rechnung, die API und Zählung gemeinsam benutzen.
// Gerechnet wird ab divCalcStart(d0); Marker zählen zu dem Tag, an dem ihre Extremkerze beginnt (Tag von
// tProv − 1 min: ein Marker aus der Kerze 23:59 hat tProv = 00:00 und gehört zum Vortag). Marker aus den vier
// Vorlaufstunden (Tag < d0) werden verworfen – dort sind die Tracker frisch und wären nicht dieselben wie im
// Lauf des Vortags. Rein.
import { DAY_MS, MINUTE_MS } from '../constants.ts';
import { divCalcStart, DivergenceRunner } from './engine.ts';
import type { DayLevels, DivCandle, DivMarker, DivParams } from './types.ts';

/** UTC-Tag eines Markers: Tag der Kerze, an deren Schluss er vorläufig wurde. */
export const divMarkerDay = (m: Pick<DivMarker, 'tProv'>): number =>
  Math.floor((m.tProv - MINUTE_MS) / DAY_MS);

export interface DivDaysResult {
  /** letzter Stand je Marker der Tage [d0, d1], nach tProv (bei Gleichstand nach Level-Art, Seite) */
  markers: DivMarker[];
  /** fehlende Minuten [from, to) innerhalb der Tage [d0, d1] (bis zur letzten gefütterten Kerze) */
  gaps: { from: number; to: number }[];
  /** Beginn der letzten gefütterten Kerze + 60 s (Stand der Rechnung); null ohne Kerzen */
  computedTo: number | null;
}

/**
 * Marker der Tage [d0, d1]. `candles` aufsteigend; benutzt werden nur Kerzen ab divCalcStart(d0) (frühere werden
 * übersprungen). Damit die Endzustände vollständig sind, sollten die Kerzen bis (d1 + 1) 00:00 + expireMin reichen;
 * offene Marker am Ende bleiben „vorläufig". Lücken vor d0 oder am Rand des Laufs: siehe `gaps`.
 */
export function divergenceDays(
  params: DivParams,
  candles: readonly DivCandle[],
  levelsOf: (day: number) => DayLevels | null,
  d0: number,
  d1: number,
): DivDaysResult {
  const start = divCalcStart(d0, params);
  const r = new DivergenceRunner(params);
  const byId = new Map<number, DivMarker>();
  const gaps: { from: number; to: number }[] = [];
  const lo = d0 * DAY_MS;
  const hi = (d1 + 1) * DAY_MS;
  let prev: number | null = null;
  let last: number | null = null;
  for (const c of candles) {
    if (c.t < start) continue;
    // Lücke im Bereich der Tage (auch eine, die vor dem Lauf beginnt, ab dem Tagesbeginn)
    const gFrom = prev === null ? (c.t > lo ? lo : null) : prev + MINUTE_MS;
    if (gFrom !== null && c.t > gFrom) {
      const a = Math.max(gFrom, lo);
      const z = Math.min(c.t, hi);
      if (z > a) gaps.push({ from: a, to: z });
    }
    prev = c.t;
    last = c.t;
    for (const e of r.push(c, levelsOf(Math.floor(c.t / DAY_MS)))) {
      if (e.type !== 'marker') continue;
      const m = e.marker;
      if (m.state === 'vorlaeufig') {
        const d = divMarkerDay(m);
        if (d >= d0 && d <= d1) byId.set(m.id, m);
      } else if (byId.has(m.id)) byId.set(m.id, m);
    }
  }
  const markers = [...byId.values()].sort(
    (a, b) => a.tProv - b.tProv || a.kind.localeCompare(b.kind) || a.side.localeCompare(b.side),
  );
  return { markers, gaps, computedTo: last === null ? null : last + MINUTE_MS };
}
