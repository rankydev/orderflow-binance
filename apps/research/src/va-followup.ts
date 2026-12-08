// VA-Ausbruch – Folgeverlauf als Szenariobaum (docs/KONZEPT-DAILY-BIAS.md §18). Rein, ohne I/O; Laden und Bericht in
// va-followup-run.ts. Baut auf va-breakout.ts auf (Kerzen, Ausbruchserkennung, Merkmale, Bootstrap) und verändert dort
// nichts. Kein Labor-Versuch.
//
// Ablauf je erstem Ausbruch E1 (erster je Tag und Kante wie va-breakout):
//   Stufe 1   ab Schluss von E1: erster Schluss einer Kerze des Zeitrahmens wieder auf der VA-Seite der Ausbruchskante
//             (= Rückkehr R) oder keine Rückkehr im Fenster („läuft weg")
//   Stufe 2   ab Schluss von R: Rennen „zweiter Ausbruch" (Schluss jenseits der Ausbruchskante) gegen „Gegenkante"
//             (Berührung; Variante: Schluss jenseits) gegen „weder noch"; Zwischenmarken Eindringtiefe 25/50/75 % und
//             Vortags-POC mit Berührungsrennen Ausbruchskante ↔ Gegenkante und Zufallswert p₀ (Ruin-Formel)
//   Stufe 3   zweiter Ausbruch B2: Kennzahlen wie va-breakout, Rückkehr erneut ja/nein, dritter Ausbruch (nur gezählt)
//   Stufe 2b  nach Berührung der Gegenkante: Schluss jenseits der Gegenkante oder zurück zur VA-Mitte (was zuerst)
//
// Spiegelung: Lage in der VA als Anteil der VA-Breite W = VAH − VAL, gemessen von der Gegenkante: x = 0 an der
// Gegenkante, x = 1 an der Ausbruchskante, x > 1 jenseits der Ausbruchskante. Aufwärts x = (p − VAL)/W, abwärts
// x = (VAH − p)/W. Die VA bleibt die des Tages von E1, auch wenn ein Fenster in den Folgetag läuft.
//
// Die Konstanten VF sind vor dem ersten Lauf festgeschrieben (Commit im Bericht) und werden danach nicht verändert.
import {
  atr1m,
  evaluate,
  volRatio,
  type Bar,
  type Breakout,
  type Edge,
  type MinuteSeries,
  type Va,
  type Variant,
  type VbEvent,
} from './va-breakout.ts';

export const VF = {
  /** Beobachtungsfenster in Minuten: Stufe 1 ab Schluss E1, Stufe 2 ab Schluss R (Variante „24h") */
  windowMin: 1440,
  /** Fenster-Varianten: 24 h ab Stufenbeginn bzw. nur bis Ende des UTC-Tages von E1 */
  windows: ['24h', 'tag'],
  /** Zwischenmarken: Eindringtiefe nach der Rückkehr in Anteilen der VA-Breite (0,5 = VA-Mitte), dazu der Vortags-POC */
  depths: [0.25, 0.5, 0.75],
  /** Stufe 2b: „zurück zur VA-Mitte" = Berührung von x = 0,5 */
  midX: 0.5,
  /** Aufteilung Volumen der ersten Ausbruchskerze (Schwelle aus dem ersten Lauf von va-breakout) */
  volHigh: 2.5,
  /** Aufteilung Dauer des ersten Ausbruchs: Rückkehr binnen 15 min nach Schluss von E1 */
  quickReturnMin: 15,
} as const;

export type WindowKind = '24h' | 'tag';
export type CondKey = 'd25' | 'd50' | 'd75' | 'poc';
export const COND_KEYS: readonly CondKey[] = ['d25', 'd50', 'd75', 'poc'];

/** Lage in der VA (gespiegelt, s. Kopf). */
export function posFn(va: Va, edge: Edge): (p: number) => number {
  const w = va.vah - va.val;
  return edge === 'up' ? (p) => (p - va.val) / w : (p) => (va.vah - p) / w;
}

/** Zufallswert p₀ (Ruin-Formel, driftlose Irrfahrt): Wahrscheinlichkeit, x = 1 vor x = 0 zu berühren, ab Lage x. */
export const ruinP0 = (x: number): number => Math.min(1, Math.max(0, x));

/** Fenster [from, to) vollständig lesbar? 'gesperrt' hinter endIdx, 'luecke' bei fehlender Minute. */
export function windowCheck(
  s: MinuteSeries,
  from: number,
  to: number,
): 'ok' | 'gesperrt' | 'luecke' {
  if (to > s.endIdx) return 'gesperrt';
  if (to > s.c.length) return 'luecke';
  for (let i = from; i < to; i++) if (Number.isNaN(s.c[i]!)) return 'luecke';
  return 'ok';
}

export interface Px {
  /** Lage des Schlusses, des Extrems Richtung Ausbruchskante (hi) und Richtung Gegenkante (lo) der Minute i */
  c(i: number): number;
  hi(i: number): number;
  lo(i: number): number;
}

export function pxOf(s: MinuteSeries, va: Va, edge: Edge): Px {
  const x = posFn(va, edge);
  const up = edge === 'up';
  return {
    c: (i) => x(s.c[i]!),
    hi: (i) => x(up ? s.h[i]! : s.l[i]!),
    lo: (i) => x(up ? s.l[i]! : s.h[i]!),
  };
}

export type Stage1 =
  | { ret: true; rStart: number; rEnd: number; retMin: number; excess: number }
  | { ret: false; excess: number };

/**
 * Stufe 1 ab Schluss von E1 (Minute e1End) bis wEnd (exklusiv): erste Kerze des Zeitrahmens mit Schluss x ≤ 1. excess =
 * größte Lage jenseits der Ausbruchskante (x − 1) über die E1-Kerze und die Kerzen vor R (ohne R).
 */
export function stage1(px: Px, e1End: number, wEnd: number, tf: number): Stage1 {
  let maxHi = -Infinity;
  for (let i = e1End - tf; i < e1End; i++) maxHi = Math.max(maxHi, px.hi(i));
  for (let start = e1End; start + tf <= wEnd; start += tf) {
    if (px.c(start + tf - 1) <= 1)
      return {
        ret: true,
        rStart: start,
        rEnd: start + tf,
        retMin: start + tf - e1End,
        excess: maxHi - 1,
      };
    for (let i = start; i < start + tf; i++) maxHi = Math.max(maxHi, px.hi(i));
  }
  return { ret: false, excess: maxHi - 1 };
}

/** Berührungsrennen x = 1 gegen x = 0: 1 / 0 / 0,5 (beide in derselben Minute) / null (offen bis Fensterende). */
export type RaceRes = 1 | 0 | 0.5 | null;

export type Cond =
  | { state: 'na' }
  | { state: 'none' }
  | { state: 'ambig' }
  | { state: 'race'; start: number; p0: number; res: RaceRes };

export interface Stage2 {
  /** Rennen mit Berührung der Gegenkante */
  race: 'second' | 'counter' | 'neither';
  /** Variante: Gegenkante per Schluss jenseits */
  raceBreak: 'second' | 'counterBreak' | 'neither';
  /** Kerze des zweiten Ausbruchs, wenn `race` = second */
  b2: { start: number } | null;
  /** größte Eindringtiefe (1 − min x) ab Beginn von R bis zum Schluss des zweiten Ausbruchs (race = second) */
  depthBefore2: number | null;
  /** Berührungsrennen ab Schluss von R, p₀ aus dem Schluss von R */
  touch: { p0: number; res: RaceRes };
  cond: Record<CondKey, Cond>;
  /** Minute der ersten Berührung der Gegenkante (race = counter) */
  counterAt: number | null;
  /** Stufe 2b: nach Berührung der Gegenkante */
  after: 'break' | 'mid' | 'neither' | null;
}

/** Stufe 2b als Berührungsrennen VA-Mitte (x = 0,5) gegen x = −0,5 ab dem Schluss der Minute `at` (s. FuRecord.s2b). */
export function counterRace(
  px: Px,
  at: number,
  wEnd: number,
): { p0: number; res: RaceRes } | 'ambig' {
  if (px.hi(at) >= VF.midX || px.lo(at) <= VF.midX - 1) return 'ambig';
  const p0 = Math.min(1, Math.max(0, px.c(at) + 1 - VF.midX));
  for (let i = at + 1; i < wEnd; i++) {
    const a = px.hi(i) >= VF.midX;
    const b = px.lo(i) <= VF.midX - 1;
    if (a || b) return { p0, res: a && b ? 0.5 : a ? 1 : 0 };
  }
  return { p0, res: null };
}

const race1 = (hi: number, lo: number): RaceRes =>
  hi >= 1 && lo <= 0 ? 0.5 : hi >= 1 ? 1 : lo <= 0 ? 0 : null;

/**
 * Stufe 2 ab Schluss von R (rEnd) bis wEnd (exklusiv), Minute für Minute; Kerzenschlüsse des Zeitrahmens auf dem Raster
 * ab rEnd. Zwischenmarken lösen nur aus, solange das Hauptrennen (`race`) offen ist; liegt der Schluss von R schon tiefer,
 * beginnt das Rennen dort. Berührt die auslösende Minute selbst eine Kante, ist der Fall „ambig" (nicht gewertet).
 */
export function stage2(
  px: Px,
  rStart: number,
  rEnd: number,
  wEnd: number,
  tf: number,
  pocX: number | null,
): Stage2 {
  const thr: Record<CondKey, number | null> = {
    d25: 0.75,
    d50: 0.5,
    d75: 0.25,
    poc: pocX !== null && pocX > 0 && pocX < 1 ? pocX : null,
  };
  const cond = {} as Record<CondKey, Cond>;
  const c0 = px.c(rEnd - 1);
  for (const k of COND_KEYS) {
    const t = thr[k];
    cond[k] =
      t === null
        ? { state: 'na' }
        : c0 <= t
          ? { state: 'race', start: rEnd, p0: ruinP0(c0), res: null }
          : { state: 'none' };
  }
  let minLo = Infinity;
  for (let i = rStart; i < rEnd; i++) minLo = Math.min(minLo, px.lo(i));
  const out: Stage2 = {
    race: 'neither',
    raceBreak: 'neither',
    b2: null,
    depthBefore2: null,
    touch: { p0: ruinP0(c0), res: null },
    cond,
    counterAt: null,
    after: null,
  };
  let raceOpen = true;
  let breakOpen = true;
  let afterOpen = false;
  for (let i = rEnd; i < wEnd; i++) {
    const hi = px.hi(i);
    const lo = px.lo(i);
    const barEnd = (i - rEnd + 1) % tf === 0;
    const cl = px.c(i);
    minLo = Math.min(minLo, lo);
    // laufende Rennen (nur ab der Minute nach ihrem Start)
    if (out.touch.res === null) out.touch.res = race1(hi, lo);
    for (const k of COND_KEYS) {
      const c = cond[k];
      if (c.state === 'race' && c.res === null && i >= c.start) c.res = race1(hi, lo);
    }
    if (afterOpen && i > out.counterAt!) {
      if (hi >= VF.midX) {
        out.after = 'mid';
        afterOpen = false;
      } else if (barEnd && cl < 0) {
        out.after = 'break';
        afterOpen = false;
      }
    }
    if (raceOpen) {
      for (const k of COND_KEYS) {
        const c = cond[k];
        const t = thr[k];
        if (c.state !== 'none' || t === null || lo > t) continue;
        cond[k] =
          hi >= 1 || lo <= 0
            ? { state: 'ambig' }
            : { state: 'race', start: i + 1, p0: ruinP0(cl), res: null };
      }
      if (lo <= 0) {
        out.race = 'counter';
        out.counterAt = i;
        out.after = 'neither';
        afterOpen = true;
        raceOpen = false;
      } else if (barEnd && cl > 1) {
        out.race = 'second';
        out.b2 = { start: i - tf + 1 };
        out.depthBefore2 = 1 - minLo;
        raceOpen = false;
      }
    }
    if (breakOpen && barEnd) {
      if (cl > 1) {
        out.raceBreak = 'second';
        breakOpen = false;
      } else if (cl < 0) {
        out.raceBreak = 'counterBreak';
        breakOpen = false;
      }
    }
  }
  return out;
}

/** Nach dem zweiten Ausbruch (Schluss b2End): Rückkehr (Schluss x ≤ 1) und danach dritter Ausbruch (Schluss x > 1). */
export function afterSecond(
  px: Px,
  b2End: number,
  wEnd: number,
  tf: number,
): { ret: boolean; third: boolean } {
  let ret = false;
  for (let start = b2End; start + tf <= wEnd; start += tf) {
    const cl = px.c(start + tf - 1);
    if (!ret && cl <= 1) ret = true;
    else if (ret && cl > 1) return { ret, third: true };
  }
  return { ret, third: false };
}

export interface FuRecord {
  sym: string;
  tf: number;
  variant: Variant;
  window: WindowKind;
  day: number;
  edge: Edge;
  /** Schluss von E1 (ms UTC) */
  tClose: number;
  vah: number;
  val: number;
  atr: number;
  volRatio: number;
  s1: Stage1;
  /** null: Stufe 2 nicht erreicht; Text: Fenster der Stufe 2 nicht lesbar */
  s2: Stage2 | 'gesperrt' | 'luecke' | null;
  /** Kennzahlen (va-breakout) des ersten und zweiten Ausbruchs; Text = Ausfallgrund */
  e1: VbEvent | string;
  b2: VbEvent | string | null;
  /** nach dem zweiten Ausbruch */
  s3: { ret: boolean; third: boolean } | null;
  /**
   * Stufe 2b als Berührungsrennen (Review 1, H2; nachträglich, ändert keine bisherige Größe): ab dem Schluss der Minute
   * der ersten Berührung der Gegenkante, VA-Mitte (x = 0,5) gegen eine halbe VA-Breite jenseits der Gegenkante
   * (x = −0,5); res 1 = Mitte zuerst, p₀ = (x + 0,5) / 1. „ambig": die Berührungsminute selbst erreicht eine Schranke.
   */
  s2b: { p0: number; res: RaceRes } | 'ambig' | null;
}

export type FuDrop =
  'keine_volumenbasis' | 'keine_atr' | 'va_breite_0' | 'fenster_gesperrt' | 'fenster_luecke';

/** Ende des Fensters (exklusiv, Minutenindex der Reihe) ab Stufenbeginn `from` für den Tag `day` von E1. */
export function windowEnd(s: MinuteSeries, kind: WindowKind, from: number, day: number): number {
  return kind === '24h' ? from + VF.windowMin : (day + 1 - s.firstDay) * 1440;
}

/** Ganzer Szenariobaum für einen ersten Ausbruch E1 (rep 0) in einer Fenster-Variante. */
export function followUp(
  s: MinuteSeries,
  e1: Breakout,
  va: Va,
  tf: number,
  meta: { sym: string; variant: Variant; tail: boolean; poc: number | null },
  window: WindowKind,
): FuRecord | FuDrop {
  if (!(va.vah > va.val)) return 'va_breite_0';
  const vr = volRatio(s, e1.bar, tf);
  if (vr === null) return 'keine_volumenbasis';
  const atr = atr1m(s, e1.bar.start);
  if (atr === null) return 'keine_atr';
  const e1End = e1.bar.start + tf;
  const w1 = windowEnd(s, window, e1End, e1.day);
  const chk = windowCheck(s, e1End, w1);
  if (chk !== 'ok') return chk === 'gesperrt' ? 'fenster_gesperrt' : 'fenster_luecke';
  const px = pxOf(s, va, e1.edge);
  const s1 = stage1(px, e1End, w1, tf);
  const ev = (b: Breakout) => {
    const x = evaluate(s, b, va, tf, { sym: meta.sym, variant: meta.variant, tail: meta.tail });
    return x;
  };
  const rec: FuRecord = {
    sym: meta.sym,
    tf,
    variant: meta.variant,
    window,
    day: e1.day,
    edge: e1.edge,
    tClose: (s.firstDay * 1440 + e1End) * 60_000,
    vah: va.vah,
    val: va.val,
    atr,
    volRatio: vr,
    s1,
    s2: null,
    e1: ev(e1),
    b2: null,
    s3: null,
    s2b: null,
  };
  if (!s1.ret) return rec;
  const w2 = windowEnd(s, window, s1.rEnd, e1.day);
  const chk2 = windowCheck(s, s1.rEnd, w2);
  if (chk2 !== 'ok') {
    rec.s2 = chk2;
    return rec;
  }
  const pocX = meta.poc === null ? null : posFn(va, e1.edge)(meta.poc);
  const s2 = stage2(px, s1.rStart, s1.rEnd, w2, tf, pocX);
  rec.s2 = s2;
  if (s2.counterAt !== null) rec.s2b = counterRace(px, s2.counterAt, w2);
  if (s2.b2) {
    const bar: Bar = barOf(s, s2.b2.start, tf);
    rec.b2 = ev({ day: e1.day, edge: e1.edge, rep: 1, bar });
    rec.s3 = afterSecond(px, s2.b2.start + tf, w2, tf);
  }
  return rec;
}

function barOf(s: MinuteSeries, start: number, tf: number): Bar {
  let h = -Infinity;
  let l = Infinity;
  let v = 0;
  let delta = 0;
  for (let i = start; i < start + tf; i++) {
    h = Math.max(h, s.h[i]!);
    l = Math.min(l, s.l[i]!);
    v += s.v[i]!;
    delta += s.delta[i]!;
  }
  return { start, h, l, c: s.c[start + tf - 1]!, v, delta };
}
