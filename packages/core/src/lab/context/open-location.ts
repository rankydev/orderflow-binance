// Kontextfilter `open_location` (KONZEPT-DAILY-BIAS §2.2): P_ref über der Volumenprofil-Value-Area des Vortags → long,
// darunter → short, darin (Kanten eingeschlossen) → none. VAH/VAL als Level-Preise (Zeilenmitte, wie die Zonen).
// Kennzahl: (P_ref − VA-Mitte) / (VAH − VAL); ohne Profil: unknown.
import { sessionStart } from '../session.ts';
import { vpLevelPrices } from '../zones.ts';
import { UNKNOWN, type ContextFn } from './types.ts';

export const openLocation: ContextFn = (view, plan) => {
  const v = view.at(sessionStart(plan.day));
  const vp = vpLevelPrices(v.sessionVolume(plan.sym, plan.day - 1));
  if (!vp) return UNKNOWN;
  const width = vp.vah - vp.val;
  return {
    side: plan.pRef > vp.vah ? 'long' : plan.pRef < vp.val ? 'short' : 'none',
    value: width > 0 ? (plan.pRef - (vp.vah + vp.val) / 2) / width : null,
  };
};
