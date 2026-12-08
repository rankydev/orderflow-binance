// VA-Ausbruch – strengere Folge-Auswertung „echte Rückkehr" mit Placebo und grober Treffer-Skizze (docs/KONZEPT-DAILY-BIAS.md
// §18, Teil B). Rein, ohne I/O; Laden und Bericht in va-followup2-run.ts. Nutzt va-breakout.ts und va-followup.ts unverändert.
//
// Ab Schluss des ersten Ausbruchs E1 (erster je Tag und Kante, wie va-breakout) wird eine „echte Rückkehr" gesucht, in zwei
// vorab festen Varianten:
//   T  der Kurs berührt die 25-%-Marke (x ≤ 0,75; x wie va-followup: 0 Gegenkante, 1 Ausbruchskante); Startkurs = Schluss
//      der auslösenden Minute
//   Z  k aufeinanderfolgende Kerzenschlüsse des Zeitrahmens innerhalb der VA (0 ≤ x ≤ 1): 5 min k = 3, 1 min k = 15;
//      Startkurs = Schluss der k-ten Kerze
// Ab dem Startkurs (Rennen beginnt mit der nächsten Minute; Markov ab dem Schluss, keine Ausschlüsse):
//   - Berührungsrennen Ausbruchskante (x ≥ 1) gegen Gegenkante (x ≤ 0), p₀ = x am Start (Ruin-Formel)
//   - erneuter Schluss jenseits der Ausbruchskante (Kerzen des Zeitrahmens auf dem Raster ab 00:00, erste Kerze, deren
//     Schluss nach dem Start liegt) = B; für B die Kennzahlen aus va-breakout und ob B selbst wieder echt zurückkehrt
//   - grobe Treffer-Skizze (ohne Kosten): L = Einstieg beim Schluss von B in Ausbruchsrichtung, S = Einstieg am Startkurs
//     von T Richtung Gegenkante; Ziel und Stopp symmetrisch ± k · 1-min-ATR (k = 3 und 6); Treffer = Ziel zuerst,
//     beides in derselben Minute = ½, offen bis Fensterende = nicht gewertet
// Fenster je 24 h ab Stufenbeginn (VA bleibt die des E1-Tages); nie in gesperrte Tage (dann fällt die Stufe aus).
//
// Die Konstanten VF2 sind vor dem ersten Lauf festgeschrieben (Commit im Bericht) und werden danach nicht verändert.
import {
  atr1m,
  evaluate,
  type Breakout,
  type Edge,
  type MinuteSeries,
  type Va,
  type Variant,
  type VbEvent,
} from './va-breakout.ts';
import { pxOf, ruinP0, windowCheck, type Px, type RaceRes } from './va-followup.ts';

export const VF2 = {
  /** Fenster je Stufe in Minuten */
  windowMin: 1440,
  /** Variante T: Berührung der Marke x ≤ 1 − 0,25 */
  depthT: 0.25,
  /** Variante Z: aufeinanderfolgende Schlüsse innerhalb je Zeitrahmen */
  insideCloses: { 1: 15, 5: 3 } as Record<number, number>,
  /** Ziel/Stopp der Treffer-Skizze in Vielfachen der 1-min-ATR */
  tradeK: [3, 6],
  /** Placebo P2: Band gleicher Breite, um ± so viele VA-Breiten verschoben (beide Richtungen zusammen) */
  placeboShift: 1,
  /** echt = Vortags-VA; p1 = VA von vor zwei Tagen; p2 = verschobenes Band */
  kinds: ['echt', 'p1', 'p2'],
  triggers: ['T', 'Z'],
} as const;

export type Kind = 'echt' | 'p1' | 'p2';
export type TrigKind = 'T' | 'Z';

/** Auslöser der echten Rückkehr: Minute `at` (deren Schluss der Startkurs ist) und Lage x dort; null = nicht im Fenster. */
export function trigger(
  px: Px,
  kind: TrigKind,
  from: number,
  wEnd: number,
  tf: number,
): { at: number; x: number } | null {
  if (kind === 'T') {
    for (let i = from; i < wEnd; i++) if (px.lo(i) <= 1 - VF2.depthT) return { at: i, x: px.c(i) };
    return null;
  }
  const k = VF2.insideCloses[tf]!;
  let run = 0;
  for (let b = from; b + tf <= wEnd; b += tf) {
    const x = px.c(b + tf - 1);
    run = x >= 0 && x <= 1 ? run + 1 : 0;
    if (run === k) return { at: b + tf - 1, x };
  }
  return null;
}

/** Berührungsrennen x = 1 gegen x = 0 ab Minute `from`. */
export function touchRace(px: Px, from: number, wEnd: number): RaceRes {
  for (let i = from; i < wEnd; i++) {
    const a = px.hi(i) >= 1;
    const b = px.lo(i) <= 0;
    if (a || b) return a && b ? 0.5 : a ? 1 : 0;
  }
  return null;
}

/** Erste Kerze des Rasters (Start Vielfaches von tf), deren Schluss nach Minute `at` liegt und jenseits x > 1 schließt. */
export function reBreak(px: Px, at: number, wEnd: number, tf: number): number | null {
  let b = Math.floor(at / tf) * tf;
  if (b + tf - 1 <= at) b += tf;
  for (; b + tf <= wEnd; b += tf) if (px.c(b + tf - 1) > 1) return b;
  return null;
}

/** Ziel/Stopp ± d ab Minute `from` in Richtung dir (+1 aufwärts): 1 Ziel zuerst, 0 Stopp, ½ beides, null offen. */
export function bracket(
  s: MinuteSeries,
  from: number,
  wEnd: number,
  entry: number,
  dir: 1 | -1,
  d: number,
): RaceRes {
  for (let i = from; i < wEnd; i++) {
    const up = s.h[i]! >= entry + d;
    const dn = s.l[i]! <= entry - d;
    if (!up && !dn) continue;
    if (up && dn) return 0.5;
    return (up ? 1 : -1) === dir ? 1 : 0;
  }
  return null;
}

export interface TrigOut {
  at: number;
  x: number;
  /** Fenster ab Start nicht lesbar → nur Erreichen gezählt */
  fail: 'gesperrt' | 'luecke' | null;
  race: { p0: number; res: RaceRes } | null;
  /** Kerzenstart von B */
  b: number | null;
  bEval: VbEvent | string | null;
  /** B kehrt selbst (gleiche Variante) echt zurück; null = nicht prüfbar */
  again: boolean | null;
  /** Treffer-Skizze je k (VF2.tradeK): L ab B, S ab Start (nur T) */
  L: (RaceRes | undefined)[] | null;
  S: (RaceRes | undefined)[] | null;
}

export interface F2Rec {
  sym: string;
  tf: number;
  variant: Variant;
  kind: Kind;
  day: number;
  edge: Edge;
  /** Kennzahlen (va-breakout) des ersten Ausbruchs E1; Text = Ausfallgrund */
  e1: VbEvent | string;
  /** je Auslöser: null = keine echte Rückkehr im Fenster */
  trig: Record<TrigKind, TrigOut | null>;
}

const chk = (s: MinuteSeries, a: number, b: number) => {
  const c = windowCheck(s, a, b);
  return c === 'ok' ? null : c;
};

/** Ein erster Ausbruch E1 (rep 0) an einem (echten oder Placebo-)Band; null-Grund, wenn das Stufe-1-Fenster fehlt. */
export function followUp2(
  s: MinuteSeries,
  e1: Breakout,
  va: Va,
  tf: number,
  meta: { sym: string; variant: Variant; kind: Kind },
): F2Rec | 'va_breite_0' | 'fenster_gesperrt' | 'fenster_luecke' {
  if (!(va.vah > va.val)) return 'va_breite_0';
  const e1End = e1.bar.start + tf;
  const w1 = e1End + VF2.windowMin;
  const c1 = chk(s, e1End, w1);
  if (c1) return c1 === 'gesperrt' ? 'fenster_gesperrt' : 'fenster_luecke';
  const px = pxOf(s, va, e1.edge);
  const dir: 1 | -1 = e1.edge === 'up' ? 1 : -1;
  const ev = (b: Breakout) =>
    evaluate(s, b, va, tf, { sym: meta.sym, variant: meta.variant, tail: false });
  const rec: F2Rec = {
    ...meta,
    tf,
    day: e1.day,
    edge: e1.edge,
    e1: ev(e1),
    trig: { T: null, Z: null },
  };
  for (const kind of VF2.triggers as readonly TrigKind[]) {
    const t = trigger(px, kind, e1End, w1, tf);
    if (!t) continue;
    const start = t.at + 1;
    const w2 = start + VF2.windowMin;
    const out: TrigOut = {
      at: t.at,
      x: t.x,
      fail: chk(s, start, w2),
      race: null,
      b: null,
      bEval: null,
      again: null,
      L: null,
      S: null,
    };
    rec.trig[kind] = out;
    if (out.fail) continue;
    out.race = { p0: ruinP0(t.x), res: touchRace(px, start, w2) };
    if (kind === 'T') {
      const a = atr1m(s, start);
      const entry = s.c[t.at]!;
      out.S =
        a === null
          ? null
          : VF2.tradeK.map((k) => bracket(s, start, w2, entry, dir === 1 ? -1 : 1, k * a));
    }
    const b = reBreak(px, t.at, w2, tf);
    out.b = b;
    if (b === null) continue;
    const bar = barOf(s, b, tf);
    out.bEval = ev({ day: e1.day, edge: e1.edge, rep: 1, bar });
    const bEnd = b + tf;
    const w3 = bEnd + VF2.windowMin;
    if (chk(s, bEnd, w3)) continue;
    out.again = trigger(px, kind, bEnd, w3, tf) !== null;
    const a = atr1m(s, bEnd);
    out.L = a === null ? null : VF2.tradeK.map((k) => bracket(s, bEnd, w3, bar.c, dir, k * a));
  }
  return rec;
}

function barOf(s: MinuteSeries, start: number, tf: number) {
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

/** Placebo-Bänder eines Tages: p1 = VA des Vortags-Eintrags (also aus Tag d − 2), p2 = echte VA ± eine VA-Breite. */
export function placeboBands(
  real: Va | null,
  prev: Va | null,
): { kind: Kind; va: Va; shift: number }[] {
  const out: { kind: Kind; va: Va; shift: number }[] = [];
  if (real) out.push({ kind: 'echt', va: real, shift: 0 });
  if (prev) out.push({ kind: 'p1', va: prev, shift: 0 });
  if (real) {
    const w = (real.vah - real.val) * VF2.placeboShift;
    out.push({ kind: 'p2', va: { val: real.val + w, vah: real.vah + w }, shift: w });
    out.push({ kind: 'p2', va: { val: real.val - w, vah: real.vah - w }, shift: -w });
  }
  return out;
}
