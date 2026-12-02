// Placebo-Zonen (KONZEPT-DAILY-BIAS §3.2): je Tag 20 Spendertage aus den vorangegangenen bis zu 250
// Sitzungen (nur Vergangenheit; fester Startwert je Tag und Symbol; Pool mindestens 60 Sitzungen mit Plan).
// Übertragen wird der ganze Level-Vektor des Spendertags samt Arten als Abstände (L − P_ref)/A, angewandt
// auf das heutige P_ref und A_d. Für die Placebo-Zonen gelten dieselben Regeln wie für echte Zonen.
import { fnv1a, LAB_SEED, rng, sample } from './rng.ts';
import type { ZoneLevel, NoPlan, Plan } from './zones.ts';
import { sortLevels } from './zones.ts';

export const PLACEBO_DONORS = 20;
export const PLACEBO_LOOKBACK = 250;
export const PLACEBO_MIN_POOL = 60;

/**
 * Spendertage zur Sitzung `day`: aus den Sitzungen day−250 … day−1 mit Plan. `planOf` liefert den Plan
 * einer früheren Sitzung (gerechnet mit asOf = deren Beginn, also vor `day`). null, wenn der Pool kleiner
 * als 60 ist.
 */
export function placeboDonors(
  sym: string,
  day: number,
  planOf: (d: number) => Plan | NoPlan,
  seed = LAB_SEED,
): Plan[] | null {
  const pool: Plan[] = [];
  for (let j = day - PLACEBO_LOOKBACK; j < day; j++) {
    const p = planOf(j);
    if (typeof p !== 'string') pool.push(p);
  }
  if (pool.length < PLACEBO_MIN_POOL) return null;
  return sample(pool, PLACEBO_DONORS, rng(fnv1a(`${seed}|${sym}|${day}`)));
}

/** Level eines Spendertags, übertragen auf heutiges P_ref und A_d. */
export function placeboLevels(donor: Plan, today: { pRef: number; atr: number }): ZoneLevel[] {
  return sortLevels(
    donor.levels.map((L) => ({
      kind: L.kind,
      price: today.pRef + ((L.price - donor.pRef) / donor.atr) * today.atr,
      tail: L.tail,
    })),
  );
}
