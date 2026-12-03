// Kontextfilter `oi_price` (KONZEPT-DAILY-BIAS §2.2): OI-Änderung über 24 h mit z ≥ +0,5 → Seite = Vorzeichen der
// 24-h-Rendite (neue Positionen in Trendrichtung); sonst none.
//   OI zum Zeitpunkt t   letzter Punkt mit ts ≤ t und ts ≥ t − 15 min (Archivlücken), verfügbar ab ts + 5 min
//   Änderung zu S_d      ΔOI = OI(S_d − 5 min) / OI(S_d − 5 min − 24 h) − 1 (der jüngste zu S_d verfügbare Punkt)
//   z                    gegen ΔOI zu Beginn der 60 Vorsitzungen (ohne heute; ≥ 50 Werte, sonst unknown)
//   24-h-Rendite         P_ref(d) / P_ref(d−1) − 1 (gleiches Zeitfenster bis auf 5 min); 0 → none
// LAB-2b-Festlegungen (das Konzept nennt Fenster und Bezug des z-Werts nicht).
import { DAY_MS, MINUTE_MS } from '../../constants.ts';
import { referencePrice, sessionStart } from '../session.ts';
import { OI_AVAIL_DELAY_MS, type OiPoint } from '../view.ts';
import { meanSd, UNKNOWN, type ContextFn } from './types.ts';

export const OI_Z_MIN = 0.5;
export const OI_Z_SESSIONS = 60;
export const OI_Z_MIN_VALUES = 50;
/** Toleranz für fehlende 5-min-Punkte (Archivlücken) */
export const OI_TOLERANCE_MS = 15 * MINUTE_MS;

/** OI zum Zeitpunkt t aus aufsteigenden Punkten: letzter mit ts ≤ t und ts ≥ t − 15 min. */
export function oiAt(ps: readonly OiPoint[], t: number): number | null {
  let lo = 0;
  let hi = ps.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (ps[m]!.ts <= t) lo = m + 1;
    else hi = m;
  }
  const p = ps[lo - 1];
  return p && p.ts >= t - OI_TOLERANCE_MS ? p.oi : null;
}

export const oiPrice: ContextFn = (view, plan) => {
  const S = sessionStart(plan.day);
  const v = view.at(S);
  const t0 = S - OI_AVAIL_DELAY_MS;
  const ps = v.openInterest(plan.sym, t0 - (OI_Z_SESSIONS + 1) * DAY_MS - OI_TOLERANCE_MS, S);
  const chg = (t: number): number | null => {
    const a = oiAt(ps, t);
    const b = oiAt(ps, t - DAY_MS);
    return a === null || b === null || !(b > 0) ? null : a / b - 1;
  };
  const x = chg(t0);
  const p0 = referencePrice(v, plan.sym, plan.day);
  const p1 = referencePrice(v, plan.sym, plan.day - 1);
  if (x === null || p0 === null || p1 === null) return UNKNOWN;
  const hist: number[] = [];
  for (let j = 1; j <= OI_Z_SESSIONS; j++) {
    const y = chg(t0 - j * DAY_MS);
    if (y !== null) hist.push(y);
  }
  const ms = meanSd(hist);
  if (hist.length < OI_Z_MIN_VALUES || !ms || !(ms.sd > 0)) return UNKNOWN;
  const z = (x - ms.mean) / ms.sd;
  if (z < OI_Z_MIN) return { side: 'none', value: z };
  const ret = p0 / p1 - 1;
  return { side: ret > 0 ? 'long' : ret < 0 ? 'short' : 'none', value: z };
};
