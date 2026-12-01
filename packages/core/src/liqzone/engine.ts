// Rechenkern LZ1 der geschätzten Liquidationszonen (KONZEPT §13.13). Rein, ohne Node-APIs: läuft in Node
// und im Browser (Web Worker). Inkrementell: Minuten und OI-Punkte werden angehängt, process() rechnet so
// weit, wie die Eingaben reichen (ein OI-Fenster erst, wenn sein Endpunkt und alle seine Minuten da sind).
//
// Ablauf je OI-Fenster (a, b] zwischen zwei bekannten Punkten (Minuten [a, b)):
//   ΔOI = oi(b) − oi(a); Abstand 5 min normal, ≤ 30 min „oi_interp" (ΔOI über das ganze Fenster), länger
//   „oi_gap" (keine Zugänge). Je Minute in Zeitfolge: (1) Abräumen mit Low/High der Minute (Long-Zeilen
//   r ≥ ⌊Low/G⌋, Short-Zeilen r ≤ ⌊High/G⌋), (2) bei ΔOI > 0 Zugang des Minutenanteils ΔOI · vol/Σvol
//   gleichmäßig über [Low, High] je Seite und Hebelstufe auf die Zeile des Liquidationspreises
//   (Dreieckskern). Nach dem Fenster bei ΔOI < 0: Faktor oi(b)/oi(a) auf alle offenen Mengen.
//   Minuten ohne Umsatz (keine Kerze bzw. fehlend) räumen nicht ab und bekommen nichts.
//
// Zustand je „Feld" = UTC-Entstehungstag (nur Zugänge dieses Tages), darin je Seite und Hebelstufe ein
// dichtes Float64Array über einen Zeilenbereich. Mengen sind gespeichert in Feldeinheiten: gespeichert =
// Menge / P(t_zugang) · 2^((t_zugang − Tagesbeginn)/H); gelesen = gespeichert · P(t) · 2^(−(t −
// Tagesbeginn)/H), P = Produkt der Rückgangsfaktoren seit dem ersten Zugang des Felds, H = Halbwertszeit.
// Damit ist jedes Feld eine Funktion NUR seiner eigenen Zugänge und der Daten danach – Felder älter als
// W Tage werden verworfen (Alterskappe), und der Zustand zum Zeitpunkt t ist bitgleich unabhängig vom
// Rechenbeginn S, sobald S ≤ Tagesbeginn(Tag(t) − W) − 30 min (bzw. ohne die 30 min, wenn der OI-Punkt
// um Tagesbeginn(Tag(t) − W) vorhanden ist; ein Fenster mit Zugängen beginnt höchstens 30 min vor seinem
// Tag). Gewichte der Hebelstufen werden erst beim Auslesen angewandt (Ergebnis linear in ihnen).
import {
  checkParams,
  LZ_CORE_REVISION,
  LZ_MODEL,
  LZ_DAY_MS,
  LZ_LEVELS,
  LZ_MINUTE_MS,
  LZ_NL,
  LZ_OI_STEP_MS,
  LZ_KERNEL_FRACTION,
  liqFactor,
  oiWindowKind,
  type LzParams,
  type LzSide,
} from './model.ts';

const NK = 2 * LZ_NL;
const I32_MAX = 2 ** 31 - 1;
const EMPTY_LO = 2 ** 31 - 1;
const EMPTY_HI = -(2 ** 31);

/** Offene Mengen einer Seite: Zeilen aufsteigend, Menge je Zeile und Stufe (Lots, Index i·8 + l). */
export interface LzSideLevels {
  rows: Int32Array;
  q: Float64Array;
}

/** Offene Mengen einer Seite, mit Gewichten zusammengefasst (Lots). */
export interface LzSideWeighted {
  rows: Int32Array;
  w: Float64Array;
}

/** Abräum-Ereignisse (Spalten): Minute (Beginn, ms), Seite, Zeile, Menge je Stufe (Index i·8 + l). */
export interface LzClearEvents {
  t: Float64Array;
  side: Uint8Array;
  row: Int32Array;
  q: Float64Array;
}

export interface LzStats {
  /** verarbeitete OI-Fenster je Art */
  windows: { normal: number; interp: number; gap: number };
  /** ΔOI > 0 ohne Verteilung (Fenster ohne Umsatz bzw. oi_gap), Lots */
  unplaced: number;
  /** übersprungene Minuten (ohne Umsatz oder fehlend) */
  idleMinutes: number;
  /** verworfene offene Menge durch die Alterskappe (Lots, ungewichtet, Summe über Stufen) */
  expired: number;
  /** Abräum-Ereignisse */
  clearEvents: number;
}

/** Ungültige Eingabe (Raster, Werte, Reihenfolge). */
export class LzInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LzInputError';
  }
}

/**
 * Eine schon bekannte Eingabe kommt mit anderem Wert (z. B. derselbe OI-Punkt am Blockrand). Der Client
 * muss den Kern ab einem Prüfpunkt vor `t` (bzw. ganz) neu rechnen; der Zustand ist unverändert.
 */
export class LzInputChangedError extends LzInputError {
  readonly t: number;
  constructor(message: string, t: number) {
    super(message);
    this.name = 'LzInputChangedError';
    this.t = t;
  }
}

/** Prüfpunkt nicht möglich (während der Verarbeitung) bzw. unbrauchbar (Revision, Parameter, Struktur). */
export class LzCheckpointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LzCheckpointError';
  }
}

/**
 * Eingabe während der Verarbeitung (in onSample): pushMinutes/pushOi sind dort verboten wie checkpoint()
 * – ein Fenster ist halb verbucht, angehängte Daten würden still in dasselbe process() hineingezogen.
 */
export class LzBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LzBusyError';
  }
}

/** Auslesen zu einem Zeitpunkt, zu dem der Kern keinen Zustand hat. */
export class LzReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LzReadError';
  }
}

class Field {
  readonly day: number;
  /** Produkt der Rückgangsfaktoren seit dem ersten Zugang. */
  P = 1;
  readonly arr: (Float64Array | null)[] = new Array<Float64Array | null>(NK).fill(null);
  readonly base = new Int32Array(NK);
  /** belegter Zeilenbereich je (Seite, Stufe), inklusive; leer: lo > hi */
  readonly lo = new Int32Array(NK).fill(EMPTY_LO);
  readonly hi = new Int32Array(NK).fill(EMPTY_HI);
  /** Summe der gespeicherten Mengen je (Seite, Stufe) */
  readonly tot = new Float64Array(NK);
  /** zwischengespeichert: topLong() bzw. bottomShort() */
  tL = EMPTY_HI;
  bS = EMPTY_LO;
  constructor(day: number) {
    this.day = day;
  }
  /** größte belegte Long-Zeile bzw. kleinste belegte Short-Zeile über alle Stufen */
  topLong(): number {
    let h = EMPTY_HI;
    for (let l = 0; l < LZ_NL; l++) if (this.hi[l]! > h) h = this.hi[l]!;
    return h;
  }
  bottomShort(): number {
    let lo = EMPTY_LO;
    for (let l = LZ_NL; l < NK; l++) if (this.lo[l]! < lo) lo = this.lo[l]!;
    return lo;
  }
  ensure(k: number, a: number, b: number): Float64Array {
    let arr = this.arr[k];
    if (arr && a >= this.base[k]! && b < this.base[k]! + arr.length) return arr;
    if (!arr) {
      const pad = 64;
      arr = new Float64Array(b - a + 1 + 2 * pad);
      this.base[k] = a - pad;
      this.arr[k] = arr;
      return arr;
    }
    const oldBase = this.base[k]!;
    const grow = Math.max(64, arr.length >> 2);
    const nb = Math.min(a, oldBase) - (a < oldBase ? grow : 0);
    const ne = Math.max(b, oldBase + arr.length - 1) + (b >= oldBase + arr.length ? grow : 0);
    const next = new Float64Array(ne - nb + 1);
    next.set(arr, oldBase - nb);
    this.base[k] = nb;
    this.arr[k] = next;
    return next;
  }
}

/** Wachsende Spalten der Abräum-Ereignisse. */
class EventLog {
  t: number[] = [];
  side: number[] = [];
  row: number[] = [];
  q: number[] = [];
  take(): LzClearEvents {
    const out = {
      t: Float64Array.from(this.t),
      side: Uint8Array.from(this.side),
      row: Int32Array.from(this.row),
      q: Float64Array.from(this.q),
    };
    this.t = [];
    this.side = [];
    this.row = [];
    this.q = [];
    return out;
  }
}

export interface LzEngineOptions {
  /** Abräum-Ereignisse sammeln (Standard true). */
  events?: boolean;
  /** Rückruf am Ende jeder Minute, deren Ende ein Vielfaches von sampleStepMs ist. */
  onSample?: (t: number) => void;
  sampleStepMs?: number;
}

export class LzEngine {
  readonly p: LzParams;
  private readonly hlMs: number;
  private readonly fields: Field[] = [];
  /**
   * Summe aller Felder je (Seite, Stufe, Zeile) in Tageseinheiten: offene Lots = agg · gC · 2^(−(t −
   * Tagesbeginn)/H). Zum Tagesbeginn aus den Felder neu gebildet (aufsteigend: bitgleich unabhängig vom
   * Rechenbeginn), danach mit denselben Zugängen und Abräumungen fortgeschrieben wie die Felder. Damit
   * kostet das Auslesen nur die Zeilen, nicht Felder × Zeilen.
   */
  private agg = new Field(0);
  /** Produkt der Rückgangsfaktoren seit Tagesbeginn. */
  private gC = 1;
  private readonly mult = new Float64Array(NK);
  // Minuten (fortlaufend ab mStart; bereits verarbeitete werden vorn abgeschnitten)
  private mStart = Number.NaN;
  private mLen = 0;
  private lo = new Int32Array(0);
  private hi = new Int32Array(0);
  private buy = new Float64Array(0);
  private sell = new Float64Array(0);
  // OI-Punkte ab dem Beginn des nächsten Fensters
  private oiT: number[] = [];
  private oiV: number[] = [];
  /** zuletzt verbrauchter OI-Punkt (Doppelprüfung beim Anhängen) */
  private lastOiT = Number.NaN;
  private lastOiV = Number.NaN;
  /** alle Minuten < cursor sind verarbeitet (NaN = noch kein Fenster begonnen) */
  private cursor = Number.NaN;
  /** Zeitpunkt, den der Zustand darstellt (Minutenende bzw. Fensterende); NaN vor dem ersten Fenster. */
  private stateT = Number.NaN;
  private curDay = Number.NEGATIVE_INFINITY;
  private oiNow: number | null = null;
  private readonly log: EventLog | null;
  private readonly onSample: ((t: number) => void) | null;
  private readonly sampleStep: number;
  readonly stats: LzStats = {
    windows: { normal: 0, interp: 0, gap: 0 },
    unplaced: 0,
    idleMinutes: 0,
    expired: 0,
    clearEvents: 0,
  };
  // Hilfspuffer
  private eW = new Float64Array(64);
  private eE = new Float64Array(64);
  private cS = new Int32Array(64);
  private hS = new Int32Array(64);
  private dd = new Float64Array(1024);
  private acc = new Float64Array(1024);

  constructor(p: LzParams, opt: LzEngineOptions = {}) {
    checkParams(p);
    this.p = { ...p };
    this.hlMs = p.halfLifeDays > 0 ? p.halfLifeDays * LZ_DAY_MS : 0;
    for (let s = 0; s < 2; s++)
      for (let l = 0; l < LZ_NL; l++)
        this.mult[s * LZ_NL + l] = liqFactor(s as LzSide, LZ_LEVELS[l]!, p.mmr);
    this.log = opt.events === false ? null : new EventLog();
    this.onSample = opt.onSample ?? null;
    this.sampleStep = opt.sampleStepMs ?? 0;
    if (this.onSample && !(this.sampleStep > 0 && this.sampleStep % LZ_MINUTE_MS === 0))
      throw new Error('sampleStepMs muss ein Vielfaches einer Minute sein');
  }

  /** Bis hierhin verarbeitet (ms, exklusiv); NaN vor dem ersten Fenster. */
  get processedTo(): number {
    return this.cursor;
  }

  /** Ende der angehängten Minuten (ms, exklusiv). */
  get minutesTo(): number {
    return this.mStart + this.mLen * LZ_MINUTE_MS;
  }

  /**
   * Zeitpunkt des Zustands: außerhalb von onSample = processedTo, in onSample der Abtastzeitpunkt. Nur
   * zu diesem Zeitpunkt lässt sich lesen (levels, weighted, openByLevel).
   */
  get stateTime(): number {
    return this.stateT;
  }

  /**
   * Zeitpunkt des zuletzt angehängten OI-Punkts (gepuffert oder schon verbraucht, ms); NaN ohne Punkt.
   * Mit minutesTo die Gültigkeit eines Prüfpunkts nach einer Änderung (lzCheckpointUsable).
   */
  get oiTo(): number {
    return this.oiT.length ? this.oiT[this.oiT.length - 1]! : this.lastOiT;
  }

  /** Zuletzt verarbeiteter OI-Stand (Lots) oder null. */
  get oi(): number | null {
    return this.oiNow;
  }

  /** Speicher des Zonenzustands in Bytes (Float64Arrays aller Felder; ohne Minutenpuffer). */
  get stateBytes(): number {
    let b = 0;
    for (const f of [...this.fields, this.agg]) for (const a of f.arr) if (a) b += a.byteLength;
    return b;
  }

  /** Anzahl der lebenden Felder (Entstehungstage). */
  get fieldCount(): number {
    return this.fields.length;
  }

  /**
   * Hängt fortlaufende Minuten ab t0 an (ms, minutengenau). Eine Minute ohne Umsatz (buyQ + sellQ = 0)
   * gilt als „keine Kerze": weder Abräumen noch Zugang (so auch fehlende Minuten übergeben).
   */
  pushMinutes(
    t0: number,
    lo: ArrayLike<number>,
    hi: ArrayLike<number>,
    buyQ: ArrayLike<number>,
    sellQ: ArrayLike<number>,
  ): void {
    if (this.busy)
      throw new LzBusyError('pushMinutes nur außerhalb der Verarbeitung (nicht in onSample)');
    const n = lo.length;
    if (hi.length !== n || buyQ.length !== n || sellQ.length !== n)
      throw new LzInputError('Minutenspalten unterschiedlich lang');
    if (!Number.isSafeInteger(t0) || t0 % LZ_MINUTE_MS !== 0)
      throw new LzInputError(`t0 ${t0} nicht minutengenau`);
    if (!Number.isNaN(this.mStart) && t0 !== this.minutesTo)
      throw new LzInputError(`Minuten nicht fortlaufend (${t0} ≠ ${this.minutesTo})`);
    for (let i = 0; i < n; i++) {
      const b = buyQ[i]!;
      const s = sellQ[i]!;
      const t = t0 + i * LZ_MINUTE_MS;
      if (!Number.isFinite(b) || !Number.isFinite(s) || b < 0 || s < 0)
        throw new LzInputError(`Minute ${t}: Volumen ungültig`);
      if (b + s > 0) {
        const l = lo[i]!;
        const h = hi[i]!;
        if (!Number.isInteger(l) || !Number.isInteger(h) || l <= 0 || h < l || h > I32_MAX)
          throw new LzInputError(`Minute ${t}: Low/High ungültig`);
      }
    }
    if (Number.isNaN(this.mStart)) this.mStart = t0;
    this.compact();
    const need = this.mLen + n;
    if (need > this.lo.length) {
      const cap = Math.max(need, this.lo.length * 2, 1440);
      const grow = <T extends Int32Array | Float64Array>(a: T, make: (c: number) => T): T => {
        const b = make(cap);
        b.set(a.subarray(0, this.mLen) as never);
        return b;
      };
      this.lo = grow(this.lo, (c) => new Int32Array(c));
      this.hi = grow(this.hi, (c) => new Int32Array(c));
      this.buy = grow(this.buy, (c) => new Float64Array(c));
      this.sell = grow(this.sell, (c) => new Float64Array(c));
    }
    for (let i = 0; i < n; i++) {
      const b = buyQ[i]!;
      const s = sellQ[i]!;
      this.lo[this.mLen + i] = b + s > 0 ? lo[i]! : 0;
      this.hi[this.mLen + i] = b + s > 0 ? hi[i]! : 0;
      this.buy[this.mLen + i] = b;
      this.sell[this.mLen + i] = s;
    }
    this.mLen = need;
  }

  /**
   * Hängt OI-Punkte an (streng aufsteigend, 5-Minuten-Raster). Der zuletzt bekannte Punkt darf mit
   * gleichem Wert wiederkommen (gemeinsamer Blockrand); mit anderem Wert: LzInputChangedError. Alle
   * Punkte werden vorab geprüft; bei einem Fehler bleibt der Kern unverändert.
   */
  pushOi(ts: ArrayLike<number>, oi: ArrayLike<number>): void {
    if (this.busy)
      throw new LzBusyError('pushOi nur außerhalb der Verarbeitung (nicht in onSample)');
    if (ts.length !== oi.length) throw new LzInputError('OI-Spalten unterschiedlich lang');
    let last = this.oiT.length ? this.oiT[this.oiT.length - 1]! : this.lastOiT;
    let lastV = this.oiT.length ? this.oiV[this.oiV.length - 1]! : this.lastOiV;
    const add: number[] = [];
    for (let i = 0; i < ts.length; i++) {
      const t = ts[i]!;
      const v = oi[i]!;
      if (!Number.isSafeInteger(t) || t % LZ_OI_STEP_MS !== 0)
        throw new LzInputError(`OI-Zeit ${t} nicht im 5-Minuten-Raster`);
      if (!Number.isFinite(v) || !(v > 0)) throw new LzInputError(`OI ungültig bei ${t}`);
      if (t === last) {
        if (lastV !== v) throw new LzInputChangedError(`OI-Punkt ${t} hat sich geändert`, t);
        continue;
      }
      if (!Number.isNaN(last) && !(t > last))
        throw new LzInputError(`OI nicht aufsteigend bei ${t} (zuletzt ${last})`);
      add.push(i);
      last = t;
      lastV = v;
    }
    for (const i of add) {
      this.oiT.push(ts[i]!);
      this.oiV.push(oi[i]!);
    }
  }
  /** true während process() (auch in onSample): kein Prüfpunkt. */
  private busy = false;

  /** Rechnet so weit wie möglich; liefert processedTo. */
  process(): number {
    if (this.busy) throw new LzCheckpointError('process() ist nicht wiedereintrittsfähig');
    this.busy = true;
    try {
      return this.processInner();
    } finally {
      this.busy = false;
    }
  }

  private processInner(): number {
    if (Number.isNaN(this.mStart)) return this.cursor;
    if (Number.isNaN(this.cursor)) {
      // erstes Fenster: erster OI-Punkt ab dem Minutenbeginn
      let i = 0;
      while (i < this.oiT.length && this.oiT[i]! < this.mStart) i++;
      this.oiT.splice(0, i);
      this.oiV.splice(0, i);
      if (this.oiT.length === 0) return this.cursor;
      this.cursor = this.oiT[0]!;
      this.stateT = this.cursor;
      this.oiNow = this.oiV[0]!;
    }
    let i = 0;
    while (i + 1 < this.oiT.length) {
      const a = this.oiT[i]!;
      const b = this.oiT[i + 1]!;
      if (b > this.minutesTo) break;
      this.window(a, this.oiV[i]!, b, this.oiV[i + 1]!);
      this.cursor = b;
      i++;
    }
    if (i > 0) {
      this.lastOiT = this.oiT[i - 1]!;
      this.lastOiV = this.oiV[i - 1]!;
      this.oiT.splice(0, i);
      this.oiV.splice(0, i);
    }
    return this.cursor;
  }

  /** Verarbeitete Minuten vorn abschneiden (Speicher). */
  private compact(): void {
    if (Number.isNaN(this.cursor) || this.cursor <= this.mStart) return;
    const drop = Math.min(this.mLen, (this.cursor - this.mStart) / LZ_MINUTE_MS);
    if (drop < 4096 && drop < this.mLen / 2) return;
    this.lo.copyWithin(0, drop, this.mLen);
    this.hi.copyWithin(0, drop, this.mLen);
    this.buy.copyWithin(0, drop, this.mLen);
    this.sell.copyWithin(0, drop, this.mLen);
    this.mLen -= drop;
    this.mStart += drop * LZ_MINUTE_MS;
  }

  private window(a: number, oa: number, b: number, ob: number): void {
    const kind = oiWindowKind(b - a);
    this.stats.windows[kind]++;
    const d = ob - oa;
    const i0 = (a - this.mStart) / LZ_MINUTE_MS;
    const n = (b - a) / LZ_MINUTE_MS;
    let V = 0;
    const place = kind !== 'gap' && d > 0;
    if (place) for (let i = i0; i < i0 + n; i++) V += this.buy[i]! + this.sell[i]!;
    if (d > 0 && (!place || V === 0)) this.stats.unplaced += d;
    for (let k = 0; k < n; k++) {
      const i = i0 + k;
      const m = a + k * LZ_MINUTE_MS;
      this.beginDay(Math.floor(m / LZ_DAY_MS));
      const bq = this.buy[i]!;
      const sq = this.sell[i]!;
      const vol = bq + sq;
      if (vol > 0) {
        const lo = this.lo[i]!;
        const hi = this.hi[i]!;
        this.clear(m, lo, hi);
        if (place && V > 0) {
          const q = (d * vol) / V;
          const shareLong = (1 - this.p.alpha) * 0.5 + (this.p.alpha * bq) / vol;
          const qL = 2 * q * shareLong;
          this.add(m, lo, hi, qL, 2 * q - qL);
        }
      } else this.stats.idleMinutes++;
      const end = m + LZ_MINUTE_MS;
      if (end < b) {
        // Tageswechsel am Minutenende (vor einem Rückgang am Fensterende): Lesen ohne Seiteneffekt
        this.stateT = end;
        if (end % LZ_DAY_MS === 0) this.beginDay(end / LZ_DAY_MS);
        if (this.onSample && end % this.sampleStep === 0) this.onSample(end);
      }
    }
    if (d < 0) {
      const f = ob / oa;
      for (const fl of this.fields) fl.P *= f;
      this.gC *= f;
    }
    this.oiNow = ob;
    this.stateT = b;
    if (b % LZ_DAY_MS === 0) this.beginDay(b / LZ_DAY_MS);
    if (this.onSample && b % this.sampleStep === 0) this.onSample(b);
  }

  /** Lesen nur zum Zeitpunkt des Zustands (sonst wären Alterskappe und Tagessumme falsch). */
  private readAt(t: number): void {
    if (Number.isNaN(t) && Number.isNaN(this.stateT)) return;
    if (t !== this.stateT)
      throw new LzReadError(
        `Lesen nur zum Stand des Kerns (${this.stateT}), nicht zu ${t}; spätere Zeitpunkte erst nach process()`,
      );
  }

  /** Alterskappe: Felder mit Entstehungstag < day − W verwerfen. */
  private beginDay(day: number): void {
    if (day <= this.curDay) return;
    this.curDay = day;
    const min = day - this.p.lookbackDays;
    let k = 0;
    while (k < this.fields.length && this.fields[k]!.day < min) {
      const f = this.fields[k]!;
      // nur Statistik: verworfene Menge zum Tagesbeginn
      const sc = this.scaleOf(f, day * LZ_DAY_MS);
      for (let j = 0; j < NK; j++) if (f.lo[j]! <= f.hi[j]!) this.stats.expired += f.tot[j]! * sc;
      k++;
    }
    if (k > 0) this.fields.splice(0, k);
    this.rebuildAgg(day);
  }

  /** Summe zum Tagesbeginn aus den Feldern (aufsteigend). */
  private rebuildAgg(day: number): void {
    const agg = new Field(day);
    const t = day * LZ_DAY_MS;
    for (const f of this.fields) {
      const sc = this.scaleOf(f, t);
      for (let k = 0; k < NK; k++) {
        const lo = f.lo[k]!;
        const hi = f.hi[k]!;
        if (lo > hi) continue;
        const dst = agg.ensure(k, lo, hi);
        const db = agg.base[k]!;
        const src = f.arr[k]!;
        const sb = f.base[k]!;
        let tot = 0;
        for (let r = lo; r <= hi; r++) {
          const v = src[r - sb]!;
          if (v !== 0) {
            dst[r - db] = dst[r - db]! + v * sc;
            tot += v;
          }
        }
        // Summe je Tag neu (keine Drift durch Abziehen beim Abräumen)
        f.tot[k] = tot;
        if (lo < agg.lo[k]!) agg.lo[k] = lo;
        if (hi > agg.hi[k]!) agg.hi[k] = hi;
      }
    }
    this.agg = agg;
    this.gC = 1;
  }

  /** Faktor Tageseinheiten → Lots zum Zeitpunkt t (t im Tag der Summe). */
  private aggScale(t: number): number {
    return this.hlMs > 0
      ? this.gC * Math.pow(2, -(t - this.agg.day * LZ_DAY_MS) / this.hlMs)
      : this.gC;
  }

  /** Faktor gespeichert → Lots zum Zeitpunkt t. */
  private scaleOf(f: Field, t: number): number {
    return this.hlMs > 0 ? f.P * Math.pow(2, -(t - f.day * LZ_DAY_MS) / this.hlMs) : f.P;
  }

  private clear(m: number, lo: number, hi: number): void {
    const G = this.p.gridUnits;
    const lowRow = Math.floor(lo / G);
    const highRow = Math.floor(hi / G);
    // Long: Zeilen r ≥ lowRow
    let top = EMPTY_HI;
    for (const f of this.fields) if (f.tL >= lowRow && f.tL > top) top = f.tL;
    if (top >= lowRow) this.clearRange(m, 0, lowRow, top);
    // Short: Zeilen r ≤ highRow
    let bot = EMPTY_LO;
    for (const f of this.fields) if (f.bS <= highRow && f.bS < bot) bot = f.bS;
    if (bot <= highRow) this.clearRange(m, 1, bot, highRow);
  }

  /** Räumt die Zeilen [r0, r1] einer Seite in allen Feldern ab (Felder aufsteigend: bitgleiche Summen). */
  private clearRange(m: number, side: LzSide, r0: number, r1: number): void {
    const span = r1 - r0 + 1;
    const acc = this.scratchAcc(span * LZ_NL);
    for (const f of this.fields) {
      const sc = this.scaleOf(f, m);
      for (let l = 0; l < LZ_NL; l++) {
        const k = side * LZ_NL + l;
        const flo = f.lo[k]!;
        const fhi = f.hi[k]!;
        if (flo > fhi || fhi < r0 || flo > r1) continue;
        const arr = f.arr[k]!;
        const base = f.base[k]!;
        const a = Math.max(flo, r0);
        const b = Math.min(fhi, r1);
        let removed = 0;
        for (let r = a; r <= b; r++) {
          const v = arr[r - base]!;
          if (v !== 0) {
            acc[(r - r0) * LZ_NL + l] = acc[(r - r0) * LZ_NL + l]! + v * sc;
            removed += v;
            arr[r - base] = 0;
          }
        }
        f.tot[k] = f.tot[k]! - removed;
        if (side === 0) f.hi[k] = r0 - 1;
        else f.lo[k] = r1 + 1;
        if (f.lo[k]! > f.hi[k]!) {
          f.lo[k] = EMPTY_LO;
          f.hi[k] = EMPTY_HI;
          f.tot[k] = 0;
        }
      }
      f.tL = f.topLong();
      f.bS = f.bottomShort();
    }
    const g = this.agg;
    for (let l = 0; l < LZ_NL; l++) {
      const k = side * LZ_NL + l;
      const a = Math.max(g.lo[k]!, r0);
      const b = Math.min(g.hi[k]!, r1);
      if (a <= b) g.arr[k]!.fill(0, a - g.base[k]!, b - g.base[k]! + 1);
      if (side === 0) g.hi[k] = Math.min(g.hi[k]!, r0 - 1);
      else g.lo[k] = Math.max(g.lo[k]!, r1 + 1);
      if (g.lo[k]! > g.hi[k]!) {
        g.lo[k] = EMPTY_LO;
        g.hi[k] = EMPTY_HI;
      }
    }
    for (let i = 0; i < span; i++) {
      let any = false;
      for (let l = 0; l < LZ_NL; l++) if (acc[i * LZ_NL + l] !== 0) any = true;
      if (!any) continue;
      this.stats.clearEvents++;
      if (this.log) {
        this.log.t.push(m);
        this.log.side.push(side);
        this.log.row.push(r0 + i);
        for (let l = 0; l < LZ_NL; l++) this.log.q.push(acc[i * LZ_NL + l]!);
      }
    }
  }

  private scratchAcc(n: number): Float64Array {
    if (this.acc.length < n) this.acc = new Float64Array(Math.max(n, this.acc.length * 2));
    this.acc.fill(0, 0, n);
    return this.acc;
  }

  private add(m: number, lo: number, hi: number, qLong: number, qShort: number): void {
    const G = this.p.gridUnits;
    const day = Math.floor(m / LZ_DAY_MS);
    let f = this.fields[this.fields.length - 1];
    if (!f || f.day !== day) {
      f = new Field(day);
      this.fields.push(f);
    }
    const addScale = this.hlMs > 0 ? Math.pow(2, (m - day * LZ_DAY_MS) / this.hlMs) / f.P : 1 / f.P;
    // Einstiege: gleichmäßig über [lo, hi], je Zeile Anteil und Mitte des überdeckten Stücks
    let ne = 0;
    if (hi === lo) {
      this.eW[0] = 1;
      this.eE[0] = lo;
      ne = 1;
    } else {
      const r0 = Math.floor(lo / G);
      const r1 = Math.floor(hi / G);
      if (r1 - r0 + 1 > this.eW.length) {
        const c = 2 * (r1 - r0 + 1);
        this.eW = new Float64Array(c);
        this.eE = new Float64Array(c);
        this.cS = new Int32Array(c);
        this.hS = new Int32Array(c);
      }
      const span = hi - lo;
      for (let r = r0; r <= r1; r++) {
        const a = Math.max(lo, r * G);
        const b = Math.min(hi, (r + 1) * G);
        if (b <= a) continue;
        this.eW[ne] = (b - a) / span;
        this.eE[ne] = (a + b) / 2;
        ne++;
      }
    }
    for (let s = 0; s < 2; s++) {
      const q = s === 0 ? qLong : qShort;
      if (!(q > 0)) continue;
      for (let l = 0; l < LZ_NL; l++) {
        const k = s * LZ_NL + l;
        this.addLevel(f, k, ne, q * addScale);
      }
    }
  }

  /** Zugang einer Stufe: je Einstieg j Dreieck um die Zeile des Liquidationspreises. */
  private addLevel(f: Field, k: number, ne: number, q: number): void {
    const G = this.p.gridUnits;
    const mult = this.mult[k]!;
    const sharp = this.p.sharp;
    let a = EMPTY_LO;
    let b = EMPTY_HI;
    let maxH = 0;
    let total = 0;
    for (let j = 0; j < ne; j++) {
      const E = this.eE[j]!;
      const lp = E * mult;
      const c = Math.floor(lp / G);
      const h = sharp ? 0 : Math.round((LZ_KERNEL_FRACTION * Math.abs(lp - E)) / G);
      this.cS[j] = c;
      this.hS[j] = h;
      if (c - h < a) a = c - h;
      if (c + h > b) b = c + h;
      if (h > maxH) maxH = h;
      total += q * this.eW[j]!;
    }
    const arr = f.ensure(k, a, b);
    const base = f.base[k]!;
    // Summe in Tageseinheiten: das Feld ist das des laufenden Tages (gleiche Halbwertszeit-Basis)
    const g = this.agg;
    const ga = g.ensure(k, a, b);
    const gb = g.base[k]!;
    const ratio = f.P / this.gC;
    // Zweite Differenzen nur bei breitem Kern und zusammenhängendem Träger (sonst direkt): dann ist jede
    // Zeile in [a, b] echt positiv, Rundungsreste können keine Zeile „erfinden".
    let contiguous = maxH >= 3;
    for (let j = 1; contiguous && j < ne; j++) {
      const gap = Math.abs(this.cS[j]! - this.cS[j - 1]!);
      if (gap > this.hS[j]! + this.hS[j - 1]! + 1) contiguous = false;
    }
    if (!contiguous) {
      for (let j = 0; j < ne; j++) {
        const c = this.cS[j]!;
        const h = this.hS[j]!;
        const inv = (q * this.eW[j]!) / ((h + 1) * (h + 1));
        for (let d = -h; d <= h; d++) {
          const v = inv * (h + 1 - Math.abs(d));
          arr[c + d - base] = arr[c + d - base]! + v;
          ga[c + d - gb] = ga[c + d - gb]! + v * ratio;
        }
      }
    } else {
      const n = b - a + 3;
      if (this.dd.length < n) this.dd = new Float64Array(Math.max(n, this.dd.length * 2));
      const dd = this.dd;
      dd.fill(0, 0, n);
      for (let j = 0; j < ne; j++) {
        const c = this.cS[j]!;
        const h = this.hS[j]!;
        const inv = (q * this.eW[j]!) / ((h + 1) * (h + 1));
        dd[c - h - a] = dd[c - h - a]! + inv;
        dd[c + 1 - a] = dd[c + 1 - a]! - 2 * inv;
        dd[c + h + 2 - a] = dd[c + h + 2 - a]! + inv;
      }
      let d1 = 0;
      let v = 0;
      for (let r = a; r <= b; r++) {
        d1 += dd[r - a]!;
        v += d1;
        if (v > 0) {
          arr[r - base] = arr[r - base]! + v;
          ga[r - gb] = ga[r - gb]! + v * ratio;
        }
      }
    }
    if (a < f.lo[k]!) f.lo[k] = a;
    if (b > f.hi[k]!) f.hi[k] = b;
    if (k < LZ_NL) {
      if (b > f.tL) f.tL = b;
    } else if (a < f.bS) f.bS = a;
    f.tot[k] = f.tot[k]! + total;
    if (a < g.lo[k]!) g.lo[k] = a;
    if (b > g.hi[k]!) g.hi[k] = b;
  }

  /**
   * Prüfpunkt des Zustands (Kopie, strukturiert klonbar: postMessage/IndexedDB, nicht JSON).
   * - Nur außerhalb der Verarbeitung (nach process(), nie in onSample: dort ist ein Fenster halb
   *   verbucht) – sonst LzCheckpointError. Empfohlen: nach process() an einer Blockgrenze.
   * - Enthält Felder, Tagessumme, Zähler und ALLE schon angehängten, noch nicht verarbeiteten Minuten und
   *   OI-Punkte (Entscheidung: der wiederhergestellte Kern ist in jeder Hinsicht derselbe; der Client hängt
   *   danach genau so weiter an wie beim Original – Minuten ab minutesTo, OI hinter dem zuletzt
   *   angehängten Punkt – und muss sich nicht merken, was verworfen wurde).
   * - Nicht enthalten: die Abräum-Ereignisse (vorher takeEvents()).
   * LzEngine.restore() rechnet bitgleich weiter.
   */
  checkpoint(): LzCheckpoint {
    if (this.busy)
      throw new LzCheckpointError(
        'Prüfpunkt nur außerhalb der Verarbeitung (nach process(), nicht in onSample)',
      );
    const from = Number.isNaN(this.cursor)
      ? 0
      : Math.max(0, Math.min(this.mLen, (this.cursor - this.mStart) / LZ_MINUTE_MS));
    return {
      v: LZ_CHECKPOINT_VERSION,
      model: LZ_MODEL,
      rev: LZ_CORE_REVISION,
      params: { ...this.p },
      fields: this.fields.map(fieldState),
      agg: fieldState(this.agg),
      gC: this.gC,
      curDay: this.curDay,
      cursor: this.cursor,
      stateT: this.stateT,
      oiNow: this.oiNow,
      lastOiT: this.lastOiT,
      lastOiV: this.lastOiV,
      oiT: [...this.oiT],
      oiV: [...this.oiV],
      mStart: Number.isNaN(this.mStart) ? this.mStart : this.mStart + from * LZ_MINUTE_MS,
      lo: this.lo.slice(from, this.mLen),
      hi: this.hi.slice(from, this.mLen),
      buy: this.buy.slice(from, this.mLen),
      sell: this.sell.slice(from, this.mLen),
      stats: { ...this.stats, windows: { ...this.stats.windows } },
      minutesTo: this.minutesTo,
      oiTo: this.oiTo,
    };
  }

  /**
   * Kern aus einem Prüfpunkt (Optionen wie beim Konstruktor; die Parameter kommen aus dem Prüfpunkt).
   * Mit `expected` muss der Prüfpunkt genau diese Parameter haben. Format, Modell, Kern-Revision und
   * Struktur werden geprüft; ein unbrauchbarer Prüfpunkt wirft LzCheckpointError (dann neu rechnen).
   */
  static restore(cp: LzCheckpoint, opt: LzEngineOptions = {}, expected?: LzParams): LzEngine {
    checkCheckpoint(cp, expected);
    const e = new LzEngine(cp.params, opt);
    for (const f of cp.fields) e.fields.push(fieldFrom(f));
    e.agg = fieldFrom(cp.agg);
    e.gC = cp.gC;
    e.curDay = cp.curDay;
    e.cursor = cp.cursor;
    e.stateT = cp.stateT;
    e.oiNow = cp.oiNow;
    e.lastOiT = cp.lastOiT;
    e.lastOiV = cp.lastOiV;
    e.oiT = [...cp.oiT];
    e.oiV = [...cp.oiV];
    e.mStart = cp.mStart;
    e.mLen = cp.lo.length;
    e.lo = cp.lo.slice();
    e.hi = cp.hi.slice();
    e.buy = cp.buy.slice();
    e.sell = cp.sell.slice();
    Object.assign(e.stats, { ...cp.stats, windows: { ...cp.stats.windows } });
    return e;
  }

  /** Abräum-Ereignisse seit dem letzten Aufruf (und leert den Puffer). */
  takeEvents(): LzClearEvents {
    if (!this.log) throw new Error('Ereignisse abgeschaltet');
    return this.log.take();
  }

  /**
   * Offene Mengen je Zeile und Stufe einer Seite zum verarbeiteten Zeitpunkt t (Standard processedTo;
   * innerhalb von onSample der Abtastzeitpunkt), optional auf Zeilen [rowMin, rowMax] begrenzt.
   */
  levels(
    side: LzSide,
    t: number = this.stateT,
    rowMin = EMPTY_HI,
    rowMax = EMPTY_LO,
  ): LzSideLevels {
    this.readAt(t);
    const g = this.agg;
    const sc = this.aggScale(t);
    let a = EMPTY_LO;
    let b = EMPTY_HI;
    for (let l = 0; l < LZ_NL; l++) {
      const k = side * LZ_NL + l;
      if (g.lo[k]! > g.hi[k]!) continue;
      if (g.lo[k]! < a) a = g.lo[k]!;
      if (g.hi[k]! > b) b = g.hi[k]!;
    }
    a = Math.max(a, rowMin);
    b = Math.min(b, rowMax);
    if (a > b) return { rows: new Int32Array(0), q: new Float64Array(0) };
    const span = b - a + 1;
    const acc = new Float64Array(span * LZ_NL);
    const used = new Uint8Array(span);
    let n = 0;
    for (let l = 0; l < LZ_NL; l++) {
      const k = side * LZ_NL + l;
      const x0 = Math.max(g.lo[k]!, a);
      const x1 = Math.min(g.hi[k]!, b);
      if (x0 > x1) continue;
      const arr = g.arr[k]!;
      const base = g.base[k]!;
      for (let r = x0; r <= x1; r++) {
        const v = arr[r - base]!;
        if (v === 0) continue;
        acc[(r - a) * LZ_NL + l] = v * sc;
        if (used[r - a] === 0) {
          used[r - a] = 1;
          n++;
        }
      }
    }
    const rows = new Int32Array(n);
    const q = new Float64Array(n * LZ_NL);
    let j = 0;
    for (let i = 0; i < span; i++) {
      if (used[i] === 0) continue;
      rows[j] = a + i;
      q.set(acc.subarray(i * LZ_NL, (i + 1) * LZ_NL), j * LZ_NL);
      j++;
    }
    return { rows, q };
  }

  /**
   * Gewichtete offene Mengen einer Seite (Lots) zum Zeitpunkt t, auf Zeilen [rowMin, rowMax] begrenzt:
   * bitgleich mit weightLevels(levels(…), weights), aber ohne die Stufen einzeln anzulegen.
   */
  weighted(
    side: LzSide,
    weights: ArrayLike<number>,
    t: number = this.stateT,
    rowMin = EMPTY_HI,
    rowMax = EMPTY_LO,
  ): LzSideWeighted {
    if (weights.length !== LZ_NL) throw new Error('8 Gewichte erwartet');
    this.readAt(t);
    const g = this.agg;
    const sc = this.aggScale(t);
    let a = EMPTY_LO;
    let b = EMPTY_HI;
    for (let l = 0; l < LZ_NL; l++) {
      const k = side * LZ_NL + l;
      if (g.lo[k]! > g.hi[k]!) continue;
      if (g.lo[k]! < a) a = g.lo[k]!;
      if (g.hi[k]! > b) b = g.hi[k]!;
    }
    a = Math.max(a, rowMin);
    b = Math.min(b, rowMax);
    if (a > b) return { rows: new Int32Array(0), w: new Float64Array(0) };
    const span = b - a + 1;
    const acc = new Float64Array(span);
    const used = new Uint8Array(span);
    for (let l = 0; l < LZ_NL; l++) {
      const k = side * LZ_NL + l;
      const x0 = Math.max(g.lo[k]!, a);
      const x1 = Math.min(g.hi[k]!, b);
      const gl = weights[l]!;
      // gleiche Summationsreihenfolge wie weightLevels (Stufen aufsteigend, auch mit Gewicht 0)
      for (let r = a; r <= b; r++) {
        const v = r >= x0 && r <= x1 ? g.arr[k]![r - g.base[k]!]! : 0;
        acc[r - a] = acc[r - a]! + gl * (v * sc);
        if (v !== 0) used[r - a] = 1;
      }
    }
    let n = 0;
    for (let i = 0; i < span; i++) n += used[i]!;
    const rows = new Int32Array(n);
    const w = new Float64Array(n);
    let j = 0;
    for (let i = 0; i < span; i++) {
      if (used[i] === 0) continue;
      rows[j] = a + i;
      w[j] = acc[i]!;
      j++;
    }
    return { rows, w };
  }

  /**
   * Herkunft der offenen Menge in den Zeilen [rowMin, rowMax] einer Seite zum Zeitpunkt t: je
   * Entstehungstag (UTC-Tag, Felder aufsteigend) die Menge je Stufe (Lots, Index i·8 + l). Nur Lesen
   * (für den Hover „Entstehungszeitraum"); Tage ohne offene Menge in den Zeilen fehlen.
   */
  rowOrigins(
    side: LzSide,
    rowMin: number,
    rowMax: number,
    t: number = this.stateT,
  ): { days: Int32Array; q: Float64Array } {
    this.readAt(t);
    const days: number[] = [];
    const q: number[] = [];
    for (const f of this.fields) {
      const sc = this.scaleOf(f, t);
      const row = new Float64Array(LZ_NL);
      let any = false;
      for (let l = 0; l < LZ_NL; l++) {
        const k = side * LZ_NL + l;
        const a = Math.max(f.lo[k]!, rowMin);
        const b = Math.min(f.hi[k]!, rowMax);
        if (a > b) continue;
        const arr = f.arr[k]!;
        const base = f.base[k]!;
        let s = 0;
        for (let r = a; r <= b; r++) s += arr[r - base]!;
        if (s !== 0) {
          row[l] = s * sc;
          any = true;
        }
      }
      if (!any) continue;
      days.push(f.day);
      for (let l = 0; l < LZ_NL; l++) q.push(row[l]!);
    }
    return { days: Int32Array.from(days), q: Float64Array.from(q) };
  }

  /** Offene Menge je Stufe einer Seite (Lots) zum Zeitpunkt t, Felder aufsteigend summiert. */
  openByLevel(side: LzSide, t: number = this.stateT): Float64Array {
    this.readAt(t);
    const out = new Float64Array(LZ_NL);
    for (const f of this.fields) {
      const sc = this.scaleOf(f, t);
      for (let l = 0; l < LZ_NL; l++) {
        const k = side * LZ_NL + l;
        if (f.lo[k]! <= f.hi[k]!) out[l] = out[l]! + f.tot[k]! * sc;
      }
    }
    return out;
  }
}

/** Format der Prüfpunkte (2: mit minutesTo/oiTo). */
export const LZ_CHECKPOINT_VERSION = 2;

export interface LzFieldState {
  day: number;
  P: number;
  tL: number;
  bS: number;
  base: Int32Array;
  lo: Int32Array;
  hi: Int32Array;
  tot: Float64Array;
  arr: (Float64Array | null)[];
}

export interface LzCheckpoint {
  v: number;
  /** LZ_MODEL und LZ_CORE_REVISION beim Erzeugen */
  model: string;
  rev: number;
  params: LzParams;
  fields: LzFieldState[];
  agg: LzFieldState;
  gC: number;
  curDay: number;
  cursor: number;
  stateT: number;
  oiNow: number | null;
  lastOiT: number;
  lastOiV: number;
  oiT: number[];
  oiV: number[];
  mStart: number;
  lo: Int32Array;
  hi: Int32Array;
  buy: Float64Array;
  sell: Float64Array;
  stats: LzStats;
  /**
   * Ende der angehängten Minuten (ms, exklusiv) und Zeitpunkt des zuletzt angehängten OI-Punkts (NaN:
   * keiner) beim Erzeugen. Der Prüfpunkt enthält alle Eingaben davor; nach einer Änderung ab `t` ist er
   * nur gültig, wenn beide ≤ t sind (lzCheckpointUsable).
   */
  minutesTo: number;
  oiTo: number;
}

/**
 * Darf ein Prüfpunkt nach einer Änderung der Eingaben ab `changedFrom` (ms; z. B. Beginn eines Blocks mit
 * neuer Version) weiterverwendet werden? Ja, wenn er keine Eingabe ab dort enthält: minutesTo ≤
 * changedFrom und oiTo ≤ changedFrom. Der Punkt GENAU bei changedFrom gehört beiden Blöcken (gemeinsamer
 * Rand); er darf im Prüfpunkt stecken, solange er selbst unverändert ist – bei LzInputChangedError(t) ist
 * deshalb der Block VOR t zu nehmen (changedFrom < t).
 */
export function lzCheckpointUsable(
  cp: Pick<LzCheckpoint, 'minutesTo' | 'oiTo'>,
  changedFrom: number,
): boolean {
  const m = Number.isNaN(cp.minutesTo) || cp.minutesTo <= changedFrom;
  const o = Number.isNaN(cp.oiTo) || cp.oiTo <= changedFrom;
  return m && o;
}

function fieldState(f: Field): LzFieldState {
  return {
    day: f.day,
    P: f.P,
    tL: f.tL,
    bS: f.bS,
    base: f.base.slice(),
    lo: f.lo.slice(),
    hi: f.hi.slice(),
    tot: f.tot.slice(),
    arr: f.arr.map((a) => (a ? a.slice() : null)),
  };
}

const PARAM_KEYS: readonly (keyof LzParams)[] = [
  'gridUnits',
  'mmr',
  'lookbackDays',
  'halfLifeDays',
  'sharp',
  'alpha',
];

/** Prüft Format, Modell, Revision, Parameter und Struktur eines Prüfpunkts. */
function checkCheckpoint(cp: LzCheckpoint, expected?: LzParams): void {
  const fail = (m: string): never => {
    throw new LzCheckpointError(`Prüfpunkt: ${m}`);
  };
  if (typeof cp !== 'object' || cp === null) fail('kein Objekt');
  if (cp.v !== LZ_CHECKPOINT_VERSION) fail(`Format ${String(cp.v)} unbekannt`);
  if (cp.model !== LZ_MODEL) fail(`Modell ${String(cp.model)} statt ${LZ_MODEL}`);
  if (cp.rev !== LZ_CORE_REVISION)
    fail(`Kern-Revision ${String(cp.rev)} statt ${LZ_CORE_REVISION}`);
  if (typeof cp.params !== 'object' || cp.params === null) fail('Parameter fehlen');
  try {
    checkParams(cp.params);
  } catch (e) {
    fail(`Parameter ungültig (${e instanceof Error ? e.message : String(e)})`);
  }
  if (expected)
    for (const k of PARAM_KEYS)
      if (cp.params[k] !== expected[k])
        fail(`Parameter ${k} ${String(cp.params[k])} statt ${String(expected[k])}`);
  const num = (x: unknown, name: string) => {
    if (typeof x !== 'number' || !Number.isFinite(x)) fail(`${name} ungültig`);
  };

  const field = (f: LzFieldState, name: string) => {
    if (typeof f !== 'object' || f === null) fail(`${name} fehlt`);
    num(f.day, `${name}.day`);
    num(f.P, `${name}.P`);
    if (!(f.base instanceof Int32Array) || f.base.length !== NK) fail(`${name}.base`);
    if (!(f.lo instanceof Int32Array) || f.lo.length !== NK) fail(`${name}.lo`);
    if (!(f.hi instanceof Int32Array) || f.hi.length !== NK) fail(`${name}.hi`);
    if (!(f.tot instanceof Float64Array) || f.tot.length !== NK) fail(`${name}.tot`);
    if (!Array.isArray(f.arr) || f.arr.length !== NK) fail(`${name}.arr`);
    for (let k = 0; k < NK; k++) {
      const a = f.arr[k];
      if (a !== null && !(a instanceof Float64Array)) fail(`${name}.arr[${k}]`);
      if (f.lo[k]! > f.hi[k]!) continue;
      if (!a || f.lo[k]! < f.base[k]! || f.hi[k]! >= f.base[k]! + a.length)
        fail(`${name}: Zeilenbereich ${k} außerhalb des Arrays`);
    }
  };
  if (!Array.isArray(cp.fields)) fail('fields fehlen');
  cp.fields.forEach((f, i) => {
    field(f, `fields[${i}]`);
    if (i > 0 && !(f.day > cp.fields[i - 1]!.day)) fail('Felder nicht aufsteigend');
  });
  field(cp.agg, 'agg');
  num(cp.gC, 'gC');
  for (const k of [
    'curDay',
    'cursor',
    'stateT',
    'lastOiT',
    'lastOiV',
    'mStart',
    'minutesTo',
    'oiTo',
  ] as const)
    if (typeof cp[k] !== 'number') fail(`${k} ungültig`);
  if (cp.oiNow !== null) num(cp.oiNow, 'oiNow');
  if (!Array.isArray(cp.oiT) || !Array.isArray(cp.oiV) || cp.oiT.length !== cp.oiV.length)
    fail('OI-Puffer');
  for (let i = 0; i < cp.oiT.length; i++) {
    num(cp.oiT[i], 'oiT');
    num(cp.oiV[i], 'oiV');
    if (i > 0 && !(cp.oiT[i]! > cp.oiT[i - 1]!)) fail('OI-Puffer nicht aufsteigend');
  }
  const n = cp.lo?.length;
  if (
    !(cp.lo instanceof Int32Array) ||
    !(cp.hi instanceof Int32Array) ||
    !(cp.buy instanceof Float64Array) ||
    !(cp.sell instanceof Float64Array) ||
    cp.hi.length !== n ||
    cp.buy.length !== n ||
    cp.sell.length !== n
  )
    fail('Minutenpuffer');
  if (typeof cp.stats !== 'object' || cp.stats === null || typeof cp.stats.windows !== 'object')
    fail('stats');
  // minutesTo/oiTo entscheiden über die Gültigkeit nach einer Änderung (lzCheckpointUsable): sie müssen
  // zum Zustand passen, sonst würde ein Prüfpunkt mit Eingaben ab t als „ohne" gelten (Review B2c L9)
  const same = (a: number, b: number) => a === b || (Number.isNaN(a) && Number.isNaN(b));
  const mTo = Number.isNaN(cp.mStart) ? Number.NaN : cp.mStart + n * LZ_MINUTE_MS;
  if (Number.isNaN(cp.mStart) && n !== 0) fail('Minutenpuffer ohne Beginn');
  if (!same(cp.minutesTo, mTo)) fail(`minutesTo ${cp.minutesTo} passt nicht zum Minutenpuffer`);
  const oTo = cp.oiT.length ? cp.oiT[cp.oiT.length - 1]! : cp.lastOiT;
  if (!same(cp.oiTo, oTo)) fail(`oiTo ${cp.oiTo} passt nicht zu den OI-Punkten`);
  if (cp.oiT.length && !Number.isNaN(cp.lastOiT) && !(cp.oiT[0]! > cp.lastOiT))
    fail('OI-Puffer vor dem zuletzt verarbeiteten Punkt');
}

function fieldFrom(x: LzFieldState): Field {
  const f = new Field(x.day);
  f.P = x.P;
  f.tL = x.tL;
  f.bS = x.bS;
  f.base.set(x.base);
  f.lo.set(x.lo);
  f.hi.set(x.hi);
  f.tot.set(x.tot);
  x.arr.forEach((a, k) => (f.arr[k] = a ? a.slice() : null));
  return f;
}

/** Gewichtete Summe je Zeile: w_i = Σ_l g_l · q[i·8 + l] (Reihenfolge fest: bitgleich bei gleicher Eingabe). */
export function weightLevels(s: LzSideLevels, weights: ArrayLike<number>): LzSideWeighted {
  if (weights.length !== LZ_NL) throw new Error('8 Gewichte erwartet');
  const n = s.rows.length;
  const w = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let x = 0;
    for (let l = 0; l < LZ_NL; l++) x += weights[l]! * s.q[i * LZ_NL + l]!;
    w[i] = x;
  }
  return { rows: s.rows, w };
}

/** Σ_l g_l · x_l. */
export function weightSum(x: ArrayLike<number>, weights: ArrayLike<number>): number {
  let s = 0;
  for (let l = 0; l < LZ_NL; l++) s += weights[l]! * x[l]!;
  return s;
}
