// Kalibrierung R2 (docs/REFILL-KALIBRIERUNG.md): reine Bausteine der vorab festgelegten Auswertung – Ereignisbildung
// aus gespeicherten Episoden, Sekunden-Preisverlauf aus aggTrades, Zielgröße („was kommt zuerst: Halt oder
// Durchbruch um denselben Betrag"), die beiden Kontrollen, das Kandidatenraster, Bootstrap über Blöcke,
// Auswahl- und Entscheidungsregel. Ohne I/O; das Werkzeug liegt in apps/refill (Unterbefehl `calib`).
//
// Alle Festlegungen, die das Ergebnis beeinflussen können, stehen hier als Konstanten (CALIB) und im Dokument
// (§-Verweise). Eine Änderung nach dem Ansehen von Ergebnissen ist eine neue Fassung (CALIB.VERSION) und macht die
// bisherigen Prüftage für diese Fassung wertlos (Dokument §9).
//
// Einheiten: Preise in price_unit (ganzzahlig), Mengen in Lots, Zeiten in ms (UTC). Notional = Menge · Preis in
// price_unit·qty_unit; `unitsPerUsdt` = 10^(priceDecimals + qtyDecimals).
import { RFL_EXCLUDE_MASK } from './chart.ts';

/** Fassung der vorab festgelegten Auswertung (steht in jedem Bericht). */
export const CALIB_VERSION = 'r2-prereg-1';

/** Vorab festgelegte Parameter (Dokument §2–§6). Nicht nach dem Ansehen von Ergebnissen ändern. */
export const CALIB = {
  /** Ereignis (§2): höchstens so lange Pause zwischen Episoden eines Ereignisses (= Kette der Regelversion 1). */
  GAP_MS: 30_000,
  /** Ereignis: höchstens so breit (höchste − tiefste Stufe), relativ zum Preis. */
  SPAN_BP: 2,
  /** Ereignis: höchstens so lang (erste t0 bis letzte t0); danach beginnt ein neues Ereignis. */
  MAX_DUR_MS: 600_000,
  /** Schwankung (§3): mittlere Spanne (Hoch − Tief) der 1-min-Bars der letzten 60 min vor dem Ereignis. */
  ATR_MINUTES: 60,
  /** … mit mindestens so vielen Minuten mit Handel (sonst „kein Kontext", ausgeschlossen). */
  ATR_MIN_MINUTES: 30,
  /** Laufendes Volumen (§4): gehandeltes Notional beider Seiten in der Stunde vor dem Ereignis. */
  VOL_MS: 3_600_000,
  /** Zielgröße (§3): Horizonte; der mittlere ist der Hauptwert der Entscheidung. */
  HORIZONS_MS: [300_000, 900_000, 3_600_000] as const,
  PRIMARY_H: 1,
  /** Betrag d(H) = D_FACTOR · ATR · √(H / 1 min), mindestens D_MIN_TICKS Ticks. */
  D_FACTOR: 0.5,
  D_MIN_TICKS: 2,
  /** Kontrolle A (§5): „kaum Nachschub" heißt N < A_N_SHARE · V0 (Ereignisse verlangen N ≥ 1 · V0 oder mehr). */
  A_N_SHARE: 0.25,
  /** Kontrolle B (§5): je Ereignis so viele Zufallsberührungen derselben Stufe … */
  B_PER_EVENT: 3,
  /** … in ± B_WINDOW_MS um den Beginn, aber nicht näher als B_MIN_DIST_MS daran … */
  B_WINDOW_MS: 3_600_000,
  B_MIN_DIST_MS: 300_000,
  /** … höchstens so viele geprüfte Berührungen je Ereignis. */
  B_MAX_TRIES: 200,
  /** Tagesgrenze: so viel vom Folgetag wird für die Ereignisbildung mitgelesen (vom Vortag: der ganze Tag). */
  NEIGHBOR_MS: 900_000,
  /** Bootstrap (§7): Blocklänge (UTC, beide Symbole gemeinsam), Wiederholungen, Startwert. */
  BLOCK_MS: 4 * 3_600_000,
  BOOT_R: 10_000,
  BOOT_SEED: 20_261_207,
  /**
   * Auswahl auf Einstelltagen (§7.1): mindestens so viele entschiedene Ereignisse je Symbol-Tag im Mittel – und
   * höchstens so viele Ereignisse (Markerflut im Chart ist kein brauchbarer Hinweis).
   */
  MIN_EVENTS_PER_SYMDAY: 20,
  MAX_EVENTS_PER_SYMDAY: 500,
  /** Entscheidung auf Prüftagen (§7.2) */
  MIN_TEST_EVENTS: 200,
  MIN_DELTA: 0.05,
  /** Nebenhorizonte: Punktschätzung nicht schlechter als −NOT_WORSE (Anteil) */
  NOT_WORSE: 0.0,
} as const;

/** Tagesaufteilung (§6), vor dem Ansehen von Ergebnissen festgelegt. */
export const CALIB_TUNE_DAYS = ['2026-11-30', '2026-12-01', '2026-12-03', '2026-12-06'] as const;
export const CALIB_TEST_DAYS = ['2026-12-02', '2026-12-04', '2026-12-05', '2026-12-07'] as const;
/** Nachmessung (§6): frühestens ab diesem Tag, mindestens so viele neue Tage, unverändert. */
export const CALIB_FOLLOWUP_FROM = '2026-12-08';
export const CALIB_FOLLOWUP_MIN_DAYS = 10;

/** Kandidatenraster (§4): 3 · 2 · 2 · 2 = 24 Zellen, vollständig vorab festgelegt. */
export const CALIB_GRID = {
  /** Größe G · P relativ zum Volumen der Stunde davor (beide Seiten) */
  sizeRel: [1e-3, 2e-3, 4e-3],
  /** Mindest-V0: V0 ≥ Anteil · G */
  v0Share: [0.1, 0.3],
  /** Nachschub: N ≥ k · V0 */
  nK: [1, 2],
  /** Preis hält bis zur Erkennung: höchstens so weit jenseits der Stufe (Vielfaches der ATR) */
  xAtr: [0.25, 0.5],
} as const;

export interface CalibCell {
  id: string;
  sizeRel: number;
  v0Share: number;
  nK: number;
  xAtr: number;
}

export function calibCells(): CalibCell[] {
  const out: CalibCell[] = [];
  for (const s of CALIB_GRID.sizeRel)
    for (const v of CALIB_GRID.v0Share)
      for (const k of CALIB_GRID.nK)
        for (const x of CALIB_GRID.xAtr)
          out.push({ id: `s${s}-v${v}-k${k}-x${x}`, sizeRel: s, v0Share: v, nK: k, xAtr: x });
  return out;
}

// ---------------------------------------------------------------- Episoden und Ereignisse

/** Gespeicherte Episode (Export deploy/sql/refill-export.sql). */
export interface CalibEpisode {
  t0: number;
  tLast: number;
  side: 1 | 2;
  px: number;
  g: number;
  v0: number | null;
  v1: number | null;
  x10: number | null;
  nTrades: number;
  flags: number;
}

/** Episode ungültig für die Auswertung: Ausschluss-Kennzeichen der Chart-Regel oder Buchwerte fehlen. */
export function episodeInvalid(e: CalibEpisode): boolean {
  return (e.flags & RFL_EXCLUDE_MASK) !== 0 || e.v0 === null || e.v1 === null;
}

/** Ereignis (§2): zusammengefasste Episoden derselben Seite an benachbarten Stufen. */
export interface CalibEvent {
  side: 1 | 2;
  tFirst: number;
  /** spätestes t_last der Episoden */
  tLast: number;
  /** t0 der letzten Episode (für die Höchstdauer) */
  t0Last: number;
  /** Stufe mit dem größten G (bei Gleichstand die frühere) – Bezug für Halt/Durchbruch */
  pCore: number;
  pMin: number;
  pMax: number;
  gCore: number;
  /** Σ G (Lots) und Σ G · P (Notional) */
  g: number;
  notional: number;
  /** Σ max(0, G_i − (V0_i − V1_i)) – Untergrenze des Nachgeladenen */
  n: number;
  /** Σ über verschiedene Stufen: V0 der ersten Episode an dieser Stufe */
  v0: number;
  nEp: number;
  /** mindestens eine Episode ungültig → Ereignis ausgeschlossen */
  invalid: boolean;
  /** intern: Stufen mit schon gezähltem V0 */
  levels: Set<number>;
}

/** Zeitpunkt, ab dem das Ereignis feststeht (keine weitere Episode kann sich anschließen) – Beginn der Messung. */
export function decisionTime(ev: Pick<CalibEvent, 'tLast'>): number {
  return ev.tLast + CALIB.GAP_MS;
}

/** Breite in price_unit, die SPAN_BP bei Preis p entspricht (abgerundet, mindestens 0). */
export function spanUnits(p: number): number {
  return Math.floor((p * CALIB.SPAN_BP) / 10_000);
}

/**
 * Ereignisbildung (§2), fest und zoomunabhängig. Eingabe: Episoden nach t0 aufsteigend (alle gespeicherten, auch
 * ungültige; keine Stichprobe unter F). Eine Episode schließt sich einem offenen Ereignis derselben Seite an, wenn
 * (1) t0 − spätestes t_last ≤ GAP_MS, (2) die Breite einschließlich der neuen Stufe ≤ SPAN_BP · P bleibt und
 * (3) t0 − erstes t0 ≤ MAX_DUR_MS. Passen mehrere: das mit dem spätesten t_last, dann der kleinste Abstand zur
 * Kernstufe, dann die niedrigere Kernstufe. Sonst beginnt ein neues Ereignis.
 */
export function buildEvents(eps: readonly CalibEpisode[]): CalibEvent[] {
  const done: CalibEvent[] = [];
  const open: [CalibEvent[], CalibEvent[]] = [[], []];
  let lastT0 = -Infinity;
  for (const e of eps) {
    if (e.t0 < lastT0) throw new Error('buildEvents: Episoden nicht nach t0 sortiert');
    lastT0 = e.t0;
    const list = open[e.side - 1]!;
    // geschlossene Ereignisse abgeben
    for (let i = list.length - 1; i >= 0; i--) {
      const c = list[i]!;
      if (e.t0 - c.tLast > CALIB.GAP_MS) {
        done.push(c);
        list.splice(i, 1);
      }
    }
    let best: CalibEvent | null = null;
    for (const c of list) {
      const lo = Math.min(c.pMin, e.px);
      const hi = Math.max(c.pMax, e.px);
      if (hi - lo > spanUnits(e.px)) continue;
      if (e.t0 - c.tFirst > CALIB.MAX_DUR_MS) continue;
      if (
        best === null ||
        c.tLast > best.tLast ||
        (c.tLast === best.tLast &&
          (Math.abs(c.pCore - e.px) < Math.abs(best.pCore - e.px) ||
            (Math.abs(c.pCore - e.px) === Math.abs(best.pCore - e.px) && c.pCore < best.pCore)))
      )
        best = c;
    }
    const bad = episodeInvalid(e);
    const nI = bad ? 0 : Math.max(0, e.g - (e.v0! - e.v1!));
    if (best === null) {
      list.push({
        side: e.side,
        tFirst: e.t0,
        tLast: e.tLast,
        t0Last: e.t0,
        pCore: e.px,
        pMin: e.px,
        pMax: e.px,
        gCore: e.g,
        g: e.g,
        notional: e.g * e.px,
        n: nI,
        v0: bad ? 0 : e.v0!,
        nEp: 1,
        invalid: bad,
        levels: new Set([e.px]),
      });
      continue;
    }
    const c = best;
    c.tLast = Math.max(c.tLast, e.tLast);
    c.t0Last = e.t0;
    c.pMin = Math.min(c.pMin, e.px);
    c.pMax = Math.max(c.pMax, e.px);
    if (e.g > c.gCore) {
      c.gCore = e.g;
      c.pCore = e.px;
    }
    c.g += e.g;
    c.notional += e.g * e.px;
    c.n += nI;
    if (!c.levels.has(e.px)) {
      c.levels.add(e.px);
      if (!bad) c.v0 += e.v0!;
    }
    c.nEp++;
    if (bad) c.invalid = true;
  }
  for (const l of open) done.push(...l);
  done.sort((a, b) => a.tFirst - b.tFirst || a.side - b.side || a.pCore - b.pCore);
  return done;
}

/**
 * Tagesgrenzen (§2): Ein Ereignis gehört zum Tag seiner ersten Episode. Gebildet wird über den Vortag (ganz) und die
 * ersten NEIGHBOR_MS des Folgetags, damit Ereignisse über Mitternacht weder zerschnitten noch zu früh geschlossen
 * werden. Fehlt die Datei des Vortags, ist für Ereignisse mit Beginn < Tagesbeginn + GAP_MS unbekannt, ob sie zu
 * einem Ereignis des Vortags gehören; fehlt die des Folgetags, ist für Ereignisse mit spätestem t_last + GAP_MS ≥
 * Tagesende unbekannt, ob sie schon abgeschlossen sind. Beide werden ausgeschlossen und gezählt (boundary).
 */
export function eventsOfDay(
  evs: readonly CalibEvent[],
  dayStart: number,
  dayEnd: number,
  hasPrev: boolean,
  hasNext: boolean,
): { events: CalibEvent[]; otherDay: number; boundary: number } {
  const events: CalibEvent[] = [];
  let otherDay = 0;
  let boundary = 0;
  for (const e of evs) {
    if (e.tFirst < dayStart || e.tFirst >= dayEnd) otherDay++;
    else if (!hasPrev && e.tFirst < dayStart + CALIB.GAP_MS) boundary++;
    else if (!hasNext && decisionTime(e) >= dayEnd) boundary++;
    else events.push(e);
  }
  return { events, otherDay, boundary };
}

// ---------------------------------------------------------------- Sekunden-Preisverlauf

/**
 * Preisverlauf je Sekunde aus aggTrades: Hoch/Tief (price_unit; ohne Handel −∞/+∞), Notional, und ob die Sekunde
 * von Daten abgedeckt ist (Tradedatei vorhanden). Abfragen über Bereichstabellen in O(1) bzw. O(log n).
 */
export class SecondBars {
  readonly start: number;
  readonly n: number;
  readonly hi: Float64Array;
  readonly lo: Float64Array;
  readonly vol: Float64Array;
  readonly avail: Uint8Array;
  private volPre: Float64Array | null = null;
  private missPre: Int32Array | null = null;
  private maxT: Float64Array[] | null = null;
  private minT: Float64Array[] | null = null;
  private minuteRange: Float64Array | null = null;
  private minuteOk: Uint8Array | null = null;

  constructor(startMs: number, endMs: number) {
    if (startMs % 1000 !== 0 || endMs % 1000 !== 0 || endMs <= startMs)
      throw new Error('SecondBars: Grenzen auf volle Sekunden');
    this.start = startMs;
    this.n = (endMs - startMs) / 1000;
    this.hi = new Float64Array(this.n).fill(-Infinity);
    this.lo = new Float64Array(this.n).fill(Infinity);
    this.vol = new Float64Array(this.n);
    this.avail = new Uint8Array(this.n);
  }

  get end(): number {
    return this.start + this.n * 1000;
  }

  /** Index der Sekunde, die t enthält (kann außerhalb liegen). */
  idx(t: number): number {
    return Math.floor((t - this.start) / 1000);
  }

  /** Datenabdeckung [from, to) eintragen (ganze Tradedatei vorhanden). */
  markAvailable(from: number, to: number): void {
    const a = Math.max(0, this.idx(from));
    const b = Math.min(this.n, Math.ceil((to - this.start) / 1000));
    for (let i = a; i < b; i++) this.avail[i] = 1;
  }

  add(T: number, px: number, q: number): void {
    const i = this.idx(T);
    if (i < 0 || i >= this.n) return;
    if (px > this.hi[i]!) this.hi[i] = px;
    if (px < this.lo[i]!) this.lo[i] = px;
    this.vol[i] = this.vol[i]! + px * q;
  }

  /** Nach dem Füllen einmal aufrufen. */
  finish(): void {
    const n = this.n;
    this.volPre = new Float64Array(n + 1);
    this.missPre = new Int32Array(n + 1);
    for (let i = 0; i < n; i++) {
      this.volPre[i + 1] = this.volPre[i]! + this.vol[i]!;
      this.missPre[i + 1] = this.missPre[i]! + (this.avail[i] ? 0 : 1);
    }
    this.maxT = [Float64Array.from(this.hi)];
    this.minT = [Float64Array.from(this.lo)];
    for (let k = 1; 1 << k <= n; k++) {
      const pm = this.maxT[k - 1]!;
      const pn = this.minT[k - 1]!;
      const len = n - (1 << k) + 1;
      const m = new Float64Array(len);
      const mn = new Float64Array(len);
      const h = 1 << (k - 1);
      for (let i = 0; i < len; i++) {
        m[i] = Math.max(pm[i]!, pm[i + h]!);
        mn[i] = Math.min(pn[i]!, pn[i + h]!);
      }
      this.maxT.push(m);
      this.minT.push(mn);
    }
    const nm = Math.floor(n / 60);
    this.minuteRange = new Float64Array(nm);
    this.minuteOk = new Uint8Array(nm);
    // Minuten relativ zu start (start ist bei der Benutzung auf volle Minuten gelegt)
    for (let m = 0; m < nm; m++) {
      const a = m * 60;
      if (this.missing(a, a + 59)) continue;
      const h = this.rangeMax(a, a + 59);
      const l = this.rangeMin(a, a + 59);
      if (h === -Infinity) continue;
      this.minuteOk[m] = 1;
      this.minuteRange[m] = h - l;
    }
  }

  private ready(): void {
    if (!this.maxT) throw new Error('SecondBars: finish() fehlt');
  }

  /** Fehlt in den Sekunden [a, b] (Indizes, inklusive) Datenabdeckung? Außerhalb gilt als fehlend. */
  missing(a: number, b: number): boolean {
    this.ready();
    if (a < 0 || b >= this.n) return true;
    if (b < a) return false;
    return this.missPre![b + 1]! - this.missPre![a]! > 0;
  }

  rangeMax(a: number, b: number): number {
    this.ready();
    if (b < a) return -Infinity;
    const k = 31 - Math.clz32(b - a + 1);
    const t = this.maxT![k]!;
    return Math.max(t[a]!, t[b - (1 << k) + 1]!);
  }

  rangeMin(a: number, b: number): number {
    this.ready();
    if (b < a) return Infinity;
    const k = 31 - Math.clz32(b - a + 1);
    const t = this.minT![k]!;
    return Math.min(t[a]!, t[b - (1 << k) + 1]!);
  }

  /** Erster Index in [a, b] mit hi ≥ x, sonst −1. */
  firstHiAtLeast(a: number, b: number, x: number): number {
    this.ready();
    for (let k = this.maxT!.length - 1; k >= 0; k--) {
      const len = 1 << k;
      if (a + len - 1 <= b && this.maxT![k]![a]! < x) a += len;
    }
    return a <= b && this.hi[a]! >= x ? a : -1;
  }

  /** Erster Index in [a, b] mit lo ≤ x, sonst −1. */
  firstLoAtMost(a: number, b: number, x: number): number {
    this.ready();
    for (let k = this.minT!.length - 1; k >= 0; k--) {
      const len = 1 << k;
      if (a + len - 1 <= b && this.minT![k]![a]! > x) a += len;
    }
    return a <= b && this.lo[a]! <= x ? a : -1;
  }

  /** Notional beider Seiten in [t − ms, t) (volle Sekunden davor); null ohne vollständige Abdeckung. */
  volumeBefore(t: number, ms: number): number | null {
    this.ready();
    const b = this.idx(t) - 1;
    const a = b - Math.round(ms / 1000) + 1;
    if (this.missing(a, b)) return null;
    return this.volPre![b + 1]! - this.volPre![a]!;
  }

  /**
   * Mittlere Spanne der vollständigen 1-min-Bars der letzten `minutes` Minuten vor der Minute von t (nur Minuten mit
   * Handel; mindestens `minMinutes`), sonst null. Verlangt start auf voller Minute.
   */
  atrBefore(t: number, minutes: number, minMinutes: number): number | null {
    this.ready();
    if (this.start % 60_000 !== 0)
      throw new Error('SecondBars.atrBefore: start nicht auf voller Minute');
    const m1 = Math.floor((t - this.start) / 60_000) - 1;
    const m0 = m1 - minutes + 1;
    if (m0 < 0 || m1 >= this.minuteOk!.length) return null;
    let s = 0;
    let c = 0;
    for (let m = m0; m <= m1; m++)
      if (this.minuteOk![m]) {
        s += this.minuteRange![m]!;
        c++;
      }
    // Abdeckung der ganzen Stunde verlangt (eine fehlende Datei ist keine ruhige Phase)
    if (this.missing(m0 * 60, m1 * 60 + 59)) return null;
    return c >= minMinutes ? s / c : null;
  }
}

// ---------------------------------------------------------------- Zielgröße

export type Outcome = 'hold' | 'break' | 'tie' | 'open' | 'nodata';

/**
 * „Was kommt zuerst" (§3): in den H/1000 vollen Sekunden ab der ersten vollen Sekunde nach `start`: Halt = Preis mindestens d von der Stufe weg in Halte-Richtung (Bid-Stufe: Hoch ≥ P + d;
 * Ask-Stufe: Tief ≤ P − d), Durchbruch = mindestens d jenseits (Bid: Tief ≤ P − d; Ask: Hoch ≥ P + d). Beides in
 * derselben Sekunde = tie (zählt halb). Nichts davon = open. Fehlt Datenabdeckung im Fenster (Datenende, fehlende
 * Datei) = nodata (ausgeschlossen und gezählt).
 */
export function firstPassage(
  bars: SecondBars,
  side: 1 | 2,
  p: number,
  start: number,
  horizonMs: number,
  d: number,
): Outcome {
  const a = bars.idx(start) + 1;
  const b = a + Math.round(horizonMs / 1000) - 1;
  if (b < a || bars.missing(a, b)) return 'nodata';
  const up = bars.firstHiAtLeast(a, b, p + d);
  const dn = bars.firstLoAtMost(a, b, p - d);
  const holdI = side === 1 ? up : dn;
  const brkI = side === 1 ? dn : up;
  if (holdI < 0 && brkI < 0) return 'open';
  if (holdI >= 0 && brkI >= 0 && holdI === brkI) return 'tie';
  if (brkI < 0 || (holdI >= 0 && holdI < brkI)) return 'hold';
  return 'break';
}

/** Ausschlag jenseits der Stufe in [from, to] (Bid: P − Tief, Ask: Hoch − P; ≥ 0), null ohne Abdeckung. */
export function excursionBeyond(
  bars: SecondBars,
  side: 1 | 2,
  p: number,
  from: number,
  to: number,
): number | null {
  const a = bars.idx(from);
  const b = bars.idx(to);
  if (bars.missing(a, b)) return null;
  if (side === 1) {
    const l = bars.rangeMin(a, b);
    return l === Infinity ? 0 : Math.max(0, p - l);
  }
  const h = bars.rangeMax(a, b);
  return h === -Infinity ? 0 : Math.max(0, h - p);
}

/** Betrag d(H) (§3) in price_unit. */
export function moveDistance(atr: number, horizonMs: number, tick: number): number {
  return Math.max(CALIB.D_MIN_TICKS * tick, CALIB.D_FACTOR * atr * Math.sqrt(horizonMs / 60_000));
}

// ---------------------------------------------------------------- Kontext und Einordnung

/** Äußerer Rand des Ereignisses in Durchbruchsrichtung (Bid-Stufe: tiefste, Ask-Stufe: höchste Stufe). */
export function zoneEdge(ev: Pick<CalibEvent, 'side' | 'pMin' | 'pMax'>): number {
  return ev.side === 1 ? ev.pMin : ev.pMax;
}

export interface EventContext {
  atr: number | null;
  vol: number | null;
  /** Ausschlag jenseits des äußeren Rands (zoneEdge) von tFirst bis zur Erkennung */
  exc: number | null;
}

export function eventContext(bars: SecondBars, ev: CalibEvent): EventContext {
  return {
    atr: bars.atrBefore(ev.tFirst, CALIB.ATR_MINUTES, CALIB.ATR_MIN_MINUTES),
    vol: bars.volumeBefore(ev.tFirst, CALIB.VOL_MS),
    exc: excursionBeyond(bars, ev.side, zoneEdge(ev), ev.tFirst, decisionTime(ev)),
  };
}

export type Role = 'event' | 'ctrlA' | null;

/**
 * Rolle eines (gültigen, mit Kontext versehenen) Ereignisses in einer Zelle (§4/§5): „event" = alle Bedingungen
 * erfüllt (Nachschub N ≥ k · V0 und N > 0); „ctrlA" = Größe, Mindest-V0 und Preis hält wie gefordert, aber kaum
 * Nachschub (N < A_N_SHARE · V0) – gleich viel Handel an einer sichtbaren Wand, die (fast) nicht nachgeladen wurde;
 * sonst null (dazwischen: weder noch).
 */
export function roleIn(ev: CalibEvent, ctx: EventContext, cell: CalibCell): Role {
  if (ev.invalid || ctx.atr === null || ctx.vol === null || ctx.exc === null) return null;
  if (!(ctx.vol > 0)) return null;
  if (ev.notional < cell.sizeRel * ctx.vol) return null;
  if (!(ev.v0 > 0) || ev.v0 < cell.v0Share * ev.g) return null;
  if (ctx.exc > cell.xAtr * ctx.atr) return null;
  if (ev.n > 0 && ev.n >= cell.nK * ev.v0) return 'event';
  if (ev.n < CALIB.A_N_SHARE * ev.v0) return 'ctrlA';
  return null;
}

/** Größenklasse für die Schichtung der Kontrolle A: ⌊log2(G · P / 10 000 USDT)⌋, 0 … 15 (wie refill_cand.ub). */
export function sizeStratum(notional: number, unitsPerUsdt: number): number {
  const usdt = notional / unitsPerUsdt;
  if (!(usdt > 0)) return 0;
  return Math.max(0, Math.min(15, Math.floor(Math.log2(usdt / 10_000))));
}

// ---------------------------------------------------------------- Kontrolle B

/** Deterministischer 32-Bit-Zufall (mulberry32) aus einem Startwert. */
export function rng32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export function seedOf(symId: number, t: number, side: number, px: number): number {
  let h = Math.imul(symId ^ 0x2545f491, 0x9e3779b1);
  for (const v of [t % 4_294_967_296, Math.floor(t / 4_294_967_296), side, px]) {
    h ^= v | 0;
    h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    h ^= h >>> 16;
  }
  return h >>> 0;
}

/** Zeitfenster [von, bis] der Ereignisse einer Seite, nach Beginn sortiert – „hier wurde an der Stufe gehandelt". */
export class BusyIndex {
  private readonly from: Float64Array;
  private readonly to: Float64Array;
  private readonly lo: Float64Array;
  private readonly hi: Float64Array;
  private readonly maxLen: number;

  /** `gaps`: Lücken der Erkennung (refill_gap) – dort ist unbekannt, ob gehandelt wurde; gelten für alle Preise. */
  constructor(evs: readonly CalibEvent[], gaps: readonly { from: number; to: number }[] = []) {
    const s = [
      ...evs.map((e) => ({
        from: e.tFirst - CALIB.GAP_MS,
        to: decisionTime(e),
        lo: e.pMin - spanUnits(e.pMin),
        hi: e.pMax + spanUnits(e.pMax),
      })),
      ...gaps.map((g) => ({ from: g.from, to: g.to, lo: -Infinity, hi: Infinity })),
    ].sort((a, b) => a.from - b.from);
    this.from = Float64Array.from(s, (e) => e.from);
    this.to = Float64Array.from(s, (e) => e.to);
    this.lo = Float64Array.from(s, (e) => e.lo);
    this.hi = Float64Array.from(s, (e) => e.hi);
    let m = 0;
    for (let i = 0; i < s.length; i++) m = Math.max(m, this.to[i]! - this.from[i]!);
    this.maxLen = m;
  }

  /** Überdeckt ein Ereignisfenster (± SPAN) den Preis p irgendwo in [a, b]? */
  overlaps(a: number, b: number, p: number): boolean {
    // erstes i mit from ≥ a − maxLen
    let l = 0;
    let r = this.from.length;
    const x = a - this.maxLen;
    while (l < r) {
      const m = (l + r) >> 1;
      if (this.from[m]! < x) l = m + 1;
      else r = m;
    }
    for (let i = l; i < this.from.length && this.from[i]! <= b; i++)
      if (this.to[i]! >= a && this.lo[i]! <= p && this.hi[i]! >= p) return true;
    return false;
  }
}

export interface ControlBDraw {
  tau: number;
  tDec: number;
  atr: number;
}

/**
 * Sekunden (Beginn in ms), in denen an der Stufe p gehandelt wurde (Tief ≤ p ≤ Hoch), im Fenster
 * [tFirst − B_WINDOW, tFirst + B_WINDOW] ∩ bounds, mit |τ − tFirst| ≥ B_MIN_DIST, aufsteigend.
 */
export function touchSeconds(
  bars: SecondBars,
  p: number,
  tFirst: number,
  bounds: { from: number; to: number } = { from: -Infinity, to: Infinity },
): number[] {
  const from = Math.max(bounds.from, tFirst - CALIB.B_WINDOW_MS);
  const to = Math.min(bounds.to - 1, tFirst + CALIB.B_WINDOW_MS);
  const out: number[] = [];
  for (let s = Math.max(0, bars.idx(from)); s <= Math.min(bars.n - 1, bars.idx(to)); s++) {
    const tau = bars.start + s * 1000;
    if (tau < from || Math.abs(tau - tFirst) < CALIB.B_MIN_DIST_MS) continue;
    if (bars.avail[s] && bars.lo[s]! <= p && bars.hi[s]! >= p) out.push(tau);
  }
  return out;
}

/**
 * Kontrolle B (§5): bis zu B_PER_EVENT Berührungen der Kernstufe (touchSeconds) in zufälliger, aus `seed`
 * bestimmter Reihenfolge, höchstens B_MAX_TRIES geprüft. Angenommen wird τ, wenn im Fenster [τ, τ + Wartezeit des
 * Ereignisses] an dieser Stufe kein Ereignis der Zelle (bzw. unklares Ereignis, Lücke der Erkennung) lief
 * (BusyIndex), die ATR bei τ bestimmbar ist und der Preis bis zur Erkennung hielt (Ausschlag jenseits desselben
 * Rands zoneEdge ≤ xAtr · ATR bei τ) – dieselbe Vorbedingung wie beim Ereignis.
 */
export function drawControlB(
  bars: SecondBars,
  ev: CalibEvent,
  cell: CalibCell,
  busy: BusyIndex,
  seed: number,
  /** Ziehungen nur in [from, to) – der UTC-Tag des Ereignisses (keine Daten anderer Tage, auch nicht der Prüftage) */
  bounds: { from: number; to: number } = { from: -Infinity, to: Infinity },
  touches: readonly number[] = touchSeconds(bars, ev.pCore, ev.tFirst, bounds),
): ControlBDraw[] {
  const rnd = rng32(seed);
  const pool = touches.slice();
  const out: ControlBDraw[] = [];
  const delay = decisionTime(ev) - ev.tFirst;
  for (let i = 0; i < CALIB.B_MAX_TRIES && i < pool.length && out.length < CALIB.B_PER_EVENT; i++) {
    // Fisher-Yates schrittweise: Position i bekommt ein zufälliges Element aus [i, n)
    const j = i + Math.floor(rnd() * (pool.length - i));
    const tau = pool[j]!;
    pool[j] = pool[i]!;
    pool[i] = tau;
    const tDec = tau + delay;
    if (busy.overlaps(tau, tDec, ev.pCore)) continue;
    const atr = bars.atrBefore(tau, CALIB.ATR_MINUTES, CALIB.ATR_MIN_MINUTES);
    if (atr === null) continue;
    const exc = excursionBeyond(bars, ev.side, zoneEdge(ev), tau, tDec);
    if (exc === null || exc > cell.xAtr * atr) continue;
    out.push({ tau, tDec, atr });
  }
  return out.sort((x, y) => x.tau - y.tau);
}

// ---------------------------------------------------------------- Zählen und Bootstrap

/** Zähler hold/break/tie/open je Block (und für A je Schicht). */
export interface Tally {
  hold: number;
  brk: number;
  tie: number;
  open: number;
}

export const emptyTally = (): Tally => ({ hold: 0, brk: 0, tie: 0, open: 0 });

export function addOutcome(t: Tally, o: Outcome, w = 1): void {
  if (o === 'hold') t.hold += w;
  else if (o === 'break') t.brk += w;
  else if (o === 'tie') t.tie += w;
  else if (o === 'open') t.open += w;
}

/** Haltquote unter den entschiedenen (Halt + ½ Gleichzeitig) / (Halt + Durchbruch + Gleichzeitig); null ohne. */
export function holdRate(t: Tally): number | null {
  const d = t.hold + t.brk + t.tie;
  return d > 0 ? (t.hold + 0.5 * t.tie) / d : null;
}

export const decided = (t: Tally) => t.hold + t.brk + t.tie;

/** Ergebnisse einer Zelle und eines Horizonts, je Block; A zusätzlich je Schicht. */
export interface CellTallies {
  /** Block → Schicht → Zähler (Ereignisse) */
  ev: Map<string, Map<string, Tally>>;
  /** Block → Schicht → Zähler (Kontrolle A) */
  a: Map<string, Map<string, Tally>>;
  /** Block → Schicht (des Ereignisses) → Zähler (Kontrolle B; gepoolt über die Schichten) */
  b: Map<string, Map<string, Tally>>;
  /** Block → Schicht → Zähler der Ereignisse MIT mindestens einer Ziehung B (gepaarter Vergleich mit B) */
  evB: Map<string, Map<string, Tally>>;
}

export const newCellTallies = (): CellTallies => ({
  ev: new Map(),
  a: new Map(),
  b: new Map(),
  evB: new Map(),
});

function bump(m: Map<string, Map<string, Tally>>, blk: string, st: string): Tally {
  let x = m.get(blk);
  if (!x) m.set(blk, (x = new Map()));
  let t = x.get(st);
  if (!t) x.set(st, (t = emptyTally()));
  return t;
}

export function tallyEvent(c: CellTallies, blk: string, st: string, o: Outcome): void {
  addOutcome(bump(c.ev, blk, st), o);
}
export function tallyA(c: CellTallies, blk: string, st: string, o: Outcome): void {
  addOutcome(bump(c.a, blk, st), o);
}
/** Kontrolle B: eine Ziehung (Gewicht 1/Anzahl Ziehungen des Ereignisses, jedes Ereignis zählt gleich). */
export function tallyB(c: CellTallies, blk: string, st: string, o: Outcome, w = 1): void {
  addOutcome(bump(c.b, blk, st), o, w);
}
/** Ereignis mit mindestens einer Ziehung B (für Δ_B). */
export function tallyEvB(c: CellTallies, blk: string, st: string, o: Outcome): void {
  addOutcome(bump(c.evB, blk, st), o);
}

/** Block (§7): UTC-Tag und 4-h-Abschnitt, beide Symbole gemeinsam. */
export function blockOf(t: number): string {
  const day = new Date(Math.floor(t / 86_400_000) * 86_400_000).toISOString().slice(0, 10);
  return `${day}#${Math.floor((t % 86_400_000) / CALIB.BLOCK_MS)}`;
}

export interface Comparison {
  /** entschiedene Ereignisse (Halt + Durchbruch + Gleichzeitig) */
  nEvents: number;
  nA: number;
  /** Ziehungen B (gewichtet: jedes Ereignis mit Ziehungen zählt 1) */
  nB: number;
  /** entschiedene Ereignisse mit mindestens einer Ziehung B */
  nEvB: number;
  rateEv: number | null;
  /** Kontrolle A, standardisiert auf die Schichten der Ereignisse (nur Schichten mit beiden) */
  rateA: number | null;
  rateB: number | null;
  /** Δ_A = Haltquote der Ereignisse in Schichten mit A − standardisierte Quote A */
  deltaA: number | null;
  /** Δ_B = Haltquote der Ereignisse mit Ziehungen − Quote der Ziehungen */
  deltaB: number | null;
  /** entschiedene Ereignisse in Schichten ohne Kontrolle A (für A nicht verglichen) */
  evNoA: number;
  open: { ev: number; a: number; b: number };
  ties: { ev: number; a: number; b: number };
}

function addInto(d: Tally, t: Tally, w = 1): void {
  d.hold += w * t.hold;
  d.brk += w * t.brk;
  d.tie += w * t.tie;
  d.open += w * t.open;
}

/** Vergleich aus Zählern über eine Blockauswahl (mit Wiederholungen: mult[i] = Anzahl Ziehungen von blocks[i]). */
export function compare(
  c: CellTallies,
  blocks: readonly string[],
  mult?: ArrayLike<number>,
): Comparison {
  const ev = new Map<string, Tally>();
  const a = new Map<string, Tally>();
  const b = emptyTally();
  const evB = emptyTally();
  const acc = (dst: Map<string, Tally>, src: Map<string, Tally> | undefined, w: number) => {
    if (!src) return;
    for (const [st, t] of src) {
      let d = dst.get(st);
      if (!d) dst.set(st, (d = emptyTally()));
      addInto(d, t, w);
    }
  };
  blocks.forEach((blk, i) => {
    const w = mult ? mult[i]! : 1;
    if (!w) return;
    acc(ev, c.ev.get(blk), w);
    acc(a, c.a.get(blk), w);
    for (const t of c.b.get(blk)?.values() ?? []) addInto(b, t, w);
    for (const t of c.evB.get(blk)?.values() ?? []) addInto(evB, t, w);
  });
  const evAll = emptyTally();
  const evWithA = emptyTally();
  let evNoA = 0;
  let wSum = 0;
  let aStd = 0;
  for (const [st, t] of ev) {
    addInto(evAll, t);
    const ta = a.get(st);
    const ra = ta ? holdRate(ta) : null;
    const dEv = decided(t);
    if (ra === null) {
      evNoA += dEv;
      continue;
    }
    wSum += dEv;
    aStd += dEv * ra;
    addInto(evWithA, t);
  }
  const aAll = emptyTally();
  for (const t of a.values()) addInto(aAll, t);
  const rateA = wSum > 0 ? aStd / wSum : null;
  const rateEvA = holdRate(evWithA);
  const rateEvB = holdRate(evB);
  const rateB = holdRate(b);
  return {
    nEvents: decided(evAll),
    nA: decided(aAll),
    nB: decided(b),
    nEvB: decided(evB),
    rateEv: holdRate(evAll),
    rateA,
    rateB,
    // Δ_A nur über die Schichten mit beiden (gleiche Gewichte auf beiden Seiten)
    deltaA: rateEvA !== null && rateA !== null ? rateEvA - rateA : null,
    // Δ_B gepaart: nur Ereignisse, zu denen es Ziehungen gibt
    deltaB: rateEvB !== null && rateB !== null ? rateEvB - rateB : null,
    evNoA,
    open: { ev: evAll.open, a: aAll.open, b: b.open },
    ties: { ev: evAll.tie, a: aAll.tie, b: b.tie },
  };
}

export interface BootResult {
  point: Comparison;
  /** 5. und 95. Perzentil (zweiseitiges 90-%-Intervall); null, wenn nicht bestimmbar */
  deltaA: [number, number] | null;
  deltaB: [number, number] | null;
  blocks: number;
  reps: number;
}

function pct(a: number[], q: number): number {
  const s = Float64Array.from(a).sort();
  return s[Math.min(s.length - 1, Math.max(0, Math.floor(q * (s.length - 1) + 0.5)))]!;
}

/**
 * Block-Bootstrap (§7): Blöcke mit Zurücklegen ziehen, Δ_A und Δ_B je Wiederholung neu rechnen. Wiederholungen, in
 * denen ein Δ nicht bestimmbar ist, zählen für dieses Δ als −1 (ungünstigster Wert) – das Intervall wird dadurch
 * nur vorsichtiger.
 */
export function bootstrap(
  c: CellTallies,
  blocks: readonly string[],
  reps: number = CALIB.BOOT_R,
  seed: number = CALIB.BOOT_SEED,
): BootResult {
  const point = compare(c, blocks);
  if (!blocks.length) return { point, deltaA: null, deltaB: null, blocks: 0, reps: 0 };
  const rnd = rng32(seed);
  const da: number[] = [];
  const db: number[] = [];
  const mult = new Int32Array(blocks.length);
  for (let r = 0; r < reps; r++) {
    mult.fill(0);
    for (let i = 0; i < blocks.length; i++) mult[Math.floor(rnd() * blocks.length)]!++;
    const x = compare(c, blocks, mult);
    da.push(x.deltaA ?? -1);
    db.push(x.deltaB ?? -1);
  }
  return {
    point,
    deltaA: point.deltaA === null ? null : [pct(da, 0.05), pct(da, 0.95)],
    deltaB: point.deltaB === null ? null : [pct(db, 0.05), pct(db, 0.95)],
    blocks: blocks.length,
    reps,
  };
}

// ---------------------------------------------------------------- Auswahl und Entscheidung

export interface CellSummary {
  cell: CalibCell;
  /** je Horizont (Index wie CALIB.HORIZONS_MS) */
  boot: BootResult[];
  /** entschiedene Ereignisse im Hauptwert je Symbol-Tag (Mittel) */
  eventsPerSymDay: number;
}

/**
 * Auswahl auf Einstelltagen (§7.1): unter den Zellen mit MIN_EVENTS_PER_SYMDAY … MAX_EVENTS_PER_SYMDAY
 * entschiedenen Ereignissen je Symbol-Tag die mit dem größten min(unteres Ende Δ_A, unteres Ende Δ_B) im Hauptwert; Gleichstand → mehr
 * Ereignisse → Reihenfolge des Rasters. Ist dieser Wert ≤ 0, wird keine Zelle gewählt (Abbruch, §7.3).
 */
export function selectCell(s: readonly CellSummary[]): { cell: CalibCell | null; reason: string } {
  const H = CALIB.PRIMARY_H;
  let best: CellSummary | null = null;
  let bestV = -Infinity;
  for (const x of s) {
    if (x.eventsPerSymDay < CALIB.MIN_EVENTS_PER_SYMDAY) continue;
    if (x.eventsPerSymDay > CALIB.MAX_EVENTS_PER_SYMDAY) continue;
    const b = x.boot[H]!;
    if (!b.deltaA || !b.deltaB) continue;
    const v = Math.min(b.deltaA[0], b.deltaB[0]);
    if (v > bestV || (v === bestV && best && x.eventsPerSymDay > best.eventsPerSymDay)) {
      best = x;
      bestV = v;
    }
  }
  if (!best)
    return {
      cell: null,
      reason:
        'keine Zelle mit passender Ereigniszahl und bestimmbaren Vergleichen – kein Standard ableitbar',
    };
  if (!(bestV > 0))
    return {
      cell: null,
      reason: `beste Zelle ${best.cell.id}: unteres Ende ${bestV.toFixed(3)} ≤ 0 – kein Standard ableitbar`,
    };
  return { cell: best.cell, reason: `gewählt ${best.cell.id}, unteres Ende ${bestV.toFixed(3)}` };
}

export interface Verdict {
  standard: boolean;
  checks: { name: string; ok: boolean; detail: string }[];
}

/**
 * Entscheidung auf Prüftagen (§7.2) für die EINE gewählte Zelle: alle Bedingungen müssen gelten.
 * `perSymbol`: Punktschätzungen je Symbol im Hauptwert; `perDayPositive`: Anzahl Prüftage mit Δ_A > 0 und Δ_B > 0.
 */
export function decide(
  sum: CellSummary,
  perSymbol: Record<string, Comparison>,
  daysPositive: number,
  days: number,
): Verdict {
  const H = CALIB.PRIMARY_H;
  const b = sum.boot[H]!;
  const p = b.point;
  const checks: Verdict['checks'] = [];
  const f = (x: number | null | undefined) =>
    x === null || x === undefined ? '–' : (x * 100).toFixed(1);
  checks.push({
    name: 'Anzahl',
    ok: p.nEvents >= CALIB.MIN_TEST_EVENTS,
    detail: `${p.nEvents} entschiedene Ereignisse (≥ ${CALIB.MIN_TEST_EVENTS})`,
  });
  checks.push({
    name: 'Abstand',
    ok: (p.deltaA ?? -1) >= CALIB.MIN_DELTA && (p.deltaB ?? -1) >= CALIB.MIN_DELTA,
    detail: `Δ_A ${f(p.deltaA)} pp, Δ_B ${f(p.deltaB)} pp (je ≥ ${CALIB.MIN_DELTA * 100})`,
  });
  checks.push({
    name: 'Unsicherheit',
    ok: !!b.deltaA && !!b.deltaB && b.deltaA[0] > 0 && b.deltaB[0] > 0,
    detail: `5.-Perzentil Δ_A ${f(b.deltaA?.[0])} pp, Δ_B ${f(b.deltaB?.[0])} pp (je > 0)`,
  });
  const syms = Object.entries(perSymbol);
  checks.push({
    name: 'beide Symbole',
    ok: syms.length >= 2 && syms.every(([, c]) => (c.deltaA ?? -1) > 0 && (c.deltaB ?? -1) > 0),
    detail: syms.map(([s, c]) => `${s} Δ_A ${f(c.deltaA)} / Δ_B ${f(c.deltaB)}`).join(', '),
  });
  checks.push({
    name: 'Tage',
    ok: daysPositive >= Math.ceil((3 / 4) * days),
    detail: `${daysPositive} von ${days} Prüftagen mit Δ_A > 0 und Δ_B > 0 (≥ ¾)`,
  });
  for (let h = 0; h < sum.boot.length; h++) {
    if (h === H) continue;
    const q = sum.boot[h]!.point;
    checks.push({
      name: `Nebenhorizont ${CALIB.HORIZONS_MS[h]! / 60_000} min`,
      ok: (q.deltaA ?? -1) >= -CALIB.NOT_WORSE && (q.deltaB ?? -1) >= -CALIB.NOT_WORSE,
      detail: `Δ_A ${f(q.deltaA)} pp, Δ_B ${f(q.deltaB)} pp (je ≥ 0)`,
    });
  }
  return { standard: checks.every((c) => c.ok), checks };
}
