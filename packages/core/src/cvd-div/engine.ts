// CVD-Divergenz am Level – Rechenkern (docs/KONZEPT-CVD-DIVERGENZ.md §4). Rein und deterministisch: keine Uhr,
// keine I/O. Kerze für Kerze füttern (`stepDivergence` bzw. `DivergenceRunner.push`), der Zustand ist ein
// serialisierbares Datenobjekt (JSON-Hin-und-Zurück ergibt dieselbe Rechnung). Jede Entscheidung fällt am Schluss
// der gerade gefütterten Kerze und benutzt nur diese und frühere Kerzen (kausal); Ereignisse werden nur angehängt.
//
// Fester Startpunkt (Konzept §8): Alle Tracker beginnen um 00:00 UTC neu; ATR und 4-h-Extrem hängen nur an den
// Kerzen der 240 Minuten davor. Wer ab `divCalcStart(tag)` oder früher rechnet, erhält für die Marker, die an diesem
// Tag vorläufig werden, dasselbe Ergebnis – unabhängig vom abgefragten Ausschnitt.
import { DAY_MS, MINUTE_MS } from '../constants.ts';
import type {
  DayLevels,
  DivCandle,
  DivDropReason,
  DivEvent,
  DivLevelKind,
  DivMarker,
  DivMarkerState,
  DivParams,
  DivSide,
} from './types.ts';

/** Ein Test (Besuch des Bandes). cum/vol = kumulierte Summen am Schluss der Extremkerze e. */
export interface DivVisit {
  start: number;
  /** Beginn der Abschlusskerze; null solange der Test läuft */
  end: number | null;
  p: number;
  e: number;
  cum: number;
  vol: number;
  /**
   * festes Level: Extrem lag mehr als breakAtr·ATR jenseits des Bandes – ein Durchbruch, kein Test. Liefert keine
   * Marker und ist kein Vergleichspunkt (gleitendes Extrem: nie, dort ist das Extrem selbst das Level).
   */
  broken: boolean;
}

export interface DivTracker {
  kind: DivLevelKind;
  side: DivSide;
  /** festes Level (Vortag) bzw. null beim gleitenden Extrem (hi4/lo4) */
  fixed: number | null;
  /** scharf: seit dem letzten Test ein Schluss klar auf der Anlaufseite (jenseits Band + sepAtr·ATR) */
  armed: boolean;
  /**
   * Level beim Scharfschalten. Beim gleitenden Extrem gilt „scharf" nur, solange das Level nicht auf den Kurs zu
   * gewandert ist (altes Extrem aus dem Fenster gefallen) – sonst neu prüfen.
   */
  armL: number;
  visit: DivVisit | null;
  /** Vergleichstest des laufenden Tests (fest ab dessen Beginn), sonst null */
  cmp: DivVisit | null;
  /** Level und halbe Bandbreite beim Beginn des laufenden Tests */
  vLevel: number;
  vBand: number;
  /** im laufenden Test schon ein Marker erzeugt (je Test höchstens einer) */
  marked: boolean;
  /** letzter abgeschlossener Test (kein Durchbruch) */
  last: DivVisit | null;
}

export interface DivState {
  readonly params: DivParams;
  /** Beginn der zuletzt gefütterten Kerze, null vor der ersten */
  lastT: number | null;
  /** Beginn der ersten Kerze seit Start bzw. seit der letzten Lücke */
  coverFrom: number | null;
  /** UTC-Tag der Tracker; null = Tracker beim nächsten Bar neu anlegen */
  day: number | null;
  /** Σ Delta und Σ Volumen seit Start bzw. seit der letzten Lücke (benutzt werden nur Differenzen) */
  cum: number;
  vol: number;
  /** Kerzen der letzten max(extWindowMin, atrWindowMin) Minuten: Beginn, Hoch, Tief */
  winT: number[];
  winH: number[];
  winL: number[];
  trackers: DivTracker[];
  /** offene (vorläufige) Marker */
  pending: DivMarker[];
  nextId: number;
}

const DAY_KINDS = ['pdh', 'pdl', 'vah', 'val'] as const;

/** Fester Startpunkt der Rechnung für die Marker eines UTC-Tages (ms): 00:00 UTC minus Vorlauf für ATR/4-h. */
export function divCalcStart(day: number, params: DivParams): number {
  return day * DAY_MS - Math.max(params.extWindowMin, params.atrWindowMin) * MINUTE_MS;
}

export function initDivState(params: DivParams): DivState {
  if (
    !(params.bandBp > 0) ||
    !(params.q >= 0) ||
    !(params.sepAtr > 0) ||
    !(params.decideAtr > 0) ||
    !(params.expireMin >= 1) ||
    !(params.atrMinBars >= 1) ||
    !(params.atrWindowMin >= params.atrMinBars) ||
    !(params.extWindowMin >= 1) ||
    !(params.minSepMin >= 0) ||
    // Vergleich höchstens so alt wie das Fenster des gleitenden Extrems (sonst ist P₁ dort nicht mehr „das Level")
    !(params.maxAgeMin >= params.minSepMin && params.maxAgeMin <= params.extWindowMin)
  )
    throw new Error('CVD-Divergenz: ungültige Parameter');
  return {
    params,
    lastT: null,
    coverFrom: null,
    day: null,
    cum: 0,
    vol: 0,
    winT: [],
    winH: [],
    winL: [],
    trackers: [],
    pending: [],
    nextId: 1,
  };
}

function newTracker(kind: DivLevelKind, side: DivSide, fixed: number | null): DivTracker {
  return {
    kind,
    side,
    fixed,
    armed: false,
    armL: 0,
    visit: null,
    cmp: null,
    vLevel: 0,
    vBand: 0,
    marked: false,
    last: null,
  };
}

const copyVisit = (v: DivVisit | null): DivVisit | null => (v ? { ...v } : null);

/** Tiefe Kopie des Zustands (die Parameter werden geteilt, sie werden nie verändert). */
export function cloneDivState(s: DivState): DivState {
  return {
    params: s.params,
    lastT: s.lastT,
    coverFrom: s.coverFrom,
    day: s.day,
    cum: s.cum,
    vol: s.vol,
    winT: [...s.winT],
    winH: [...s.winH],
    winL: [...s.winL],
    trackers: s.trackers.map((k) => ({
      ...k,
      visit: copyVisit(k.visit),
      cmp: copyVisit(k.cmp),
      last: copyVisit(k.last),
    })),
    pending: s.pending.map((m) => ({ ...m })),
    nextId: s.nextId,
  };
}

/**
 * Reine Schrittfunktion: neuer Zustand und Ereignisse nach der geschlossenen Kerze `c`. `levels` = Vortags-Level des
 * UTC-Tages von `c` (gelesen beim ersten Bar eines Tages; Level eines anderen Tages werden ignoriert; null = keine).
 * Der Eingabezustand bleibt unverändert.
 */
export function stepDivergence(
  state: DivState,
  c: DivCandle,
  levels: DayLevels | null,
): { state: DivState; events: DivEvent[] } {
  const s = cloneDivState(state);
  const events = advance(s, c, levels);
  return { state: s, events };
}

/** Dieselbe Rechnung mit einem eigenen, fortgeschriebenen Zustand (lange Läufe ohne Kopie je Kerze). */
export class DivergenceRunner {
  private readonly s: DivState;
  constructor(params: DivParams) {
    this.s = initDivState(params);
  }
  push(c: DivCandle, levels: DayLevels | null): DivEvent[] {
    return advance(this.s, c, levels);
  }
  /** Kopie des aktuellen Zustands (z. B. zum Weiterrechnen mit stepDivergence) */
  snapshot(): DivState {
    return cloneDivState(this.s);
  }
}

/** Alle Ereignisse einer Kerzenfolge; `levelsOf(day)` liefert die Vortags-Level je UTC-Tag. */
export function runDivergence(
  params: DivParams,
  candles: readonly DivCandle[],
  levelsOf: (day: number) => DayLevels | null,
): DivEvent[] {
  const r = new DivergenceRunner(params);
  const out: DivEvent[] = [];
  for (const c of candles)
    for (const e of r.push(c, levelsOf(Math.floor(c.t / DAY_MS)))) out.push(e);
  return out;
}

// ------------------------------------------------------------------------------------------------ Kern

function decide(
  m: DivMarker,
  st: DivMarkerState,
  t: number,
  reason: DivDropReason | null,
  ev: DivEvent[],
): void {
  m.state = st;
  m.tDecided = t;
  m.reason = reason;
  ev.push({ type: 'marker', t, marker: { ...m } });
}

/** Bedingung der Art A an einem Extrem p2 bei Anteil r (eps in price_unit). */
export function divArtAHolds(
  side: DivSide,
  p1: number,
  p2: number,
  r: number,
  q: number,
  eps: number,
): boolean {
  return side === 'up' ? p2 >= p1 - eps && r <= -q : p2 <= p1 + eps && r >= q;
}

function cutTrackers(s: DivState, t: number, ev: DivEvent[], why: 'tag' | 'luecke'): void {
  for (const k of s.trackers)
    if (k.visit) ev.push({ type: 'test_cut', t, kind: k.kind, side: k.side, why });
  s.trackers = [];
}

function resetAll(s: DivState, t: number, ev: DivEvent[], missingMin: number): void {
  ev.push({ type: 'gap', t, missingMin });
  for (const m of s.pending) decide(m, 'keine_aussage', t, 'luecke', ev);
  s.pending = [];
  cutTrackers(s, t, ev, 'luecke');
  s.day = null; // Tracker beim nächsten Bar neu (nicht scharf)
  s.winT = [];
  s.winH = [];
  s.winL = [];
  s.coverFrom = null;
  s.cum = 0;
  s.vol = 0;
}

function advance(s: DivState, c: DivCandle, levels: DayLevels | null): DivEvent[] {
  const p = s.params;
  const ev: DivEvent[] = [];
  if (c.t % MINUTE_MS !== 0) throw new Error('CVD-Divergenz: Kerze nicht auf Minutengrenze');
  if (s.lastT !== null && c.t <= s.lastT)
    throw new Error('CVD-Divergenz: Kerzen nicht aufsteigend');
  if (!(c.h >= c.l) || !(c.c >= c.l && c.c <= c.h) || !(c.buy >= 0) || !(c.sell >= 0))
    throw new Error('CVD-Divergenz: ungültige Kerze');
  const tc = c.t + MINUTE_MS; // Schluss dieser Kerze = Entscheidungszeitpunkt

  // 1. Datenlücke (fehlende Minute) → keine Aussage für alles Offene, Neubeginn
  if (s.lastT !== null && c.t !== s.lastT + MINUTE_MS)
    resetAll(s, c.t, ev, (c.t - s.lastT) / MINUTE_MS - 1);
  if (s.coverFrom === null) s.coverFrom = c.t;
  s.lastT = c.t;

  // 2. Tagesgrenze (bzw. erster Bar nach Start/Lücke): alle Tracker neu; offene Marker laufen weiter
  const day = Math.floor(c.t / DAY_MS);
  if (s.day !== day) {
    if (s.day !== null) cutTrackers(s, c.t, ev, 'tag');
    s.day = day;
    const ts: DivTracker[] = [];
    const lv = levels && levels.day === day ? levels : null;
    if (lv)
      for (const kind of DAY_KINDS) {
        const x = lv[kind];
        if (x === null || !p.levels.includes(kind)) continue;
        ts.push(newTracker(kind, 'up', x), newTracker(kind, 'down', x));
      }
    if (p.levels.includes('hi4')) ts.push(newTracker('hi4', 'up', null));
    if (p.levels.includes('lo4')) ts.push(newTracker('lo4', 'down', null));
    s.trackers = ts;
  }

  // 3. ATR (Kerzen der atrWindowMin Minuten vor c) und gleitendes Extrem (extWindowMin Minuten vor c) samt der
  //    jüngsten Kerze, die es setzt
  const atrFrom = c.t - p.atrWindowMin * MINUTE_MS;
  const extFrom = c.t - p.extWindowMin * MINUTE_MS;
  let atrSum = 0;
  let atrN = 0;
  let hi4 = -Infinity;
  let lo4 = Infinity;
  let hi4T = 0;
  let lo4T = 0;
  for (let i = s.winT.length - 1; i >= 0; i--) {
    const t = s.winT[i]!;
    if (t < atrFrom && t < extFrom) break;
    if (t >= atrFrom) {
      atrSum += s.winH[i]! - s.winL[i]!;
      atrN++;
    }
    if (t >= extFrom) {
      if (s.winH[i]! > hi4) {
        hi4 = s.winH[i]!;
        hi4T = t;
      }
      if (s.winL[i]! < lo4) {
        lo4 = s.winL[i]!;
        lo4T = t;
      }
    }
  }
  const atr = atrN >= p.atrMinBars ? atrSum / atrN : null;
  const extOk = s.coverFrom <= extFrom && Number.isFinite(hi4); // volles Fenster ohne Lücke

  // 4. kumulierte Summen bis zum Schluss dieser Kerze
  s.cum += c.buy - c.sell;
  s.vol += c.buy + c.sell;

  // 5. offene Marker aus früheren Kerzen: eingefrorene Schranken c₀ ± x („was zuerst"), sonst Ablauf
  const still: DivMarker[] = [];
  for (const m of s.pending) {
    const rev = m.side === 'up' ? c.c <= m.c0 - m.x : c.c >= m.c0 + m.x;
    const brk = m.side === 'up' ? c.c >= m.c0 + m.x : c.c <= m.c0 - m.x;
    if (rev) decide(m, 'bestaetigt', tc, null, ev);
    else if (brk) decide(m, 'verworfen', tc, 'durchbruch', ev);
    else if (tc - m.tProv >= p.expireMin * MINUTE_MS) decide(m, 'abgelaufen', tc, null, ev);
    else still.push(m);
  }
  s.pending = still;

  // 6. Tracker: Scharfschalten, Testbeginn, Extrem, neuer Marker, Testabschluss
  if (atr !== null)
    for (const k of s.trackers) {
      const dyn = k.fixed === null;
      const L = dyn ? (extOk ? (k.kind === 'hi4' ? hi4 : lo4) : null) : k.fixed;
      if (L === null) continue;
      const w = (L * p.bandBp) / 10_000;
      const sep = p.sepAtr * atr;
      const up = k.side === 'up';
      const away = up ? c.c <= L - w - sep : c.c >= L + w + sep;
      if (k.armed && dyn && (up ? L < k.armL : L > k.armL)) {
        k.armed = away;
        k.armL = L;
      }
      if (!k.visit) {
        const touch = up ? c.h >= L - w : c.l <= L + w;
        if (k.armed && touch) {
          const l1 = k.last;
          let cmp =
            l1 && c.t - l1.e >= p.minSepMin * MINUTE_MS && c.t - l1.e <= p.maxAgeMin * MINUTE_MS
              ? l1
              : null;
          if (cmp && dyn) {
            // 4-h-Gruppe: das Extrem muss ein bekannter Ort sein – alt genug und nicht vom ersten Test gesetzt
            const extT = k.kind === 'hi4' ? hi4T : lo4T;
            const setByFirst = extT >= cmp.start && cmp.end !== null && extT <= cmp.end;
            if (c.t - extT < p.extMinAgeMin * MINUTE_MS || setByFirst) cmp = null;
          }
          k.visit = {
            start: c.t,
            end: null,
            p: up ? c.h : c.l,
            e: c.t,
            cum: s.cum,
            vol: s.vol,
            broken: false,
          };
          k.cmp = cmp;
          k.vLevel = L;
          k.vBand = w;
          k.marked = false;
          markBroken(k, atr, p.breakAtr);
          ev.push({
            type: 'test',
            t: tc,
            kind: k.kind,
            side: k.side,
            level: L,
            second: cmp !== null,
            e1: cmp ? cmp.e : null,
            start: c.t,
          });
          newExtreme(s, k, c, atr, tc, ev);
        } else if (away) {
          k.armed = true;
          k.armL = L;
        }
      } else if (up ? c.h > k.visit.p : c.l < k.visit.p) {
        k.visit.p = up ? c.h : c.l;
        k.visit.e = c.t;
        k.visit.cum = s.cum;
        k.visit.vol = s.vol;
        markBroken(k, atr, p.breakAtr);
        newExtreme(s, k, c, atr, tc, ev);
      }
      if (k.visit && away) {
        k.visit.end = c.t;
        ev.push({
          type: 'test_end',
          t: tc,
          kind: k.kind,
          side: k.side,
          p: k.visit.p,
          e: k.visit.e,
          broken: k.visit.broken,
        });
        k.last = k.visit.broken ? null : k.visit;
        k.visit = null;
        k.cmp = null;
        k.marked = false;
        k.armed = true;
        k.armL = L;
      }
    }

  // 7. Fenster fortschreiben
  s.winT.push(c.t);
  s.winH.push(c.h);
  s.winL.push(c.l);
  const keepFrom = c.t + MINUTE_MS - Math.max(p.extWindowMin, p.atrWindowMin) * MINUTE_MS;
  let cut = 0;
  while (cut < s.winT.length && s.winT[cut]! < keepFrom) cut++;
  if (cut > 0) {
    s.winT.splice(0, cut);
    s.winH.splice(0, cut);
    s.winL.splice(0, cut);
  }
  return ev;
}

/** Festes Level: Extrem mehr als breakAtr·ATR jenseits des Bandes (beim Beginn des Tests) → Durchbruch. */
function markBroken(k: DivTracker, atr: number, breakAtr: number): void {
  const v = k.visit!;
  if (k.fixed === null || v.broken) return;
  const lim = k.vBand + breakAtr * atr;
  v.broken = k.side === 'up' ? v.p > k.vLevel + lim : v.p < k.vLevel - lim;
}

/** Neues Extrem im laufenden Zweittest von k (Kerze c): Art A erstmals erfüllt → vorläufiger Marker. */
function newExtreme(
  s: DivState,
  k: DivTracker,
  c: DivCandle,
  atr: number,
  tc: number,
  ev: DivEvent[],
): void {
  const p = s.params;
  const v = k.visit!;
  const c1 = k.cmp;
  if (!c1 || k.marked || v.broken || v.e - c1.e > p.maxAgeMin * MINUTE_MS) return;
  const dC = v.cum - c1.cum;
  const vol = v.vol - c1.vol;
  if (!(vol > 0)) return;
  const r = dC / vol;
  if (!divArtAHolds(k.side, c1.p, v.p, r, p.q, p.epsAtr * atr)) return;
  k.marked = true;
  const m: DivMarker = {
    id: s.nextId++,
    kind: k.kind,
    side: k.side,
    art: 'A',
    level: k.vLevel,
    band: k.vBand,
    p1: c1.p,
    e1: c1.e,
    start2: v.start,
    p2: v.p,
    e2: v.e,
    dC,
    vol,
    r,
    c0: c.c,
    atr0: atr,
    x: p.decideAtr * atr,
    state: 'vorlaeufig',
    tProv: tc,
    tDecided: null,
    reason: null,
  };
  ev.push({ type: 'marker', t: tc, marker: { ...m } });
  s.pending.push(m); // entschieden frühestens am Schluss der nächsten Kerze
}
