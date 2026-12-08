// Vortags-Level für die CVD-Divergenz – dieselbe Rechenvorschrift wie der Refill-Ortsfilter
// (apps/api/src/routes/refills.ts queryRefillLevels): pdh/pdl = Hoch/Tief der 1-min-Kerzen des UTC-Vortags,
// VAH/VAL = Tagesprofil des Vortags (fp_1d_b100, VA 70 %, Zeilenmitten wie im Chart) über `vpLevelPrices`,
// gerundet auf price_unit. Rein.
import { vpLevelPrices } from '../lab/zones.ts';
import type { RowVolume } from '../lab/view.ts';
import type { DayLevels } from './types.ts';

/**
 * Level des Tages `day` aus den Daten des Vortags `day − 1`: `prevHL` = Hoch/Tief der vorhandenen 1-min-Kerzen des
 * Vortags (leer → kein pdh/pdl), `prevProfile` = sein Tagesprofil (null/leer → kein VAH/VAL).
 */
export function dayLevelsFromPrev(
  day: number,
  prevHL: readonly { h: number; l: number }[],
  prevProfile: RowVolume | null,
): DayLevels {
  let pdh: number | null = null;
  let pdl: number | null = null;
  for (const b of prevHL) {
    if (pdh === null || b.h > pdh) pdh = b.h;
    if (pdl === null || b.l < pdl) pdl = b.l;
  }
  const vp = prevProfile ? vpLevelPrices(prevProfile) : null;
  return {
    day,
    pdh,
    pdl,
    vah: vp ? Math.round(vp.vah) : null,
    val: vp ? Math.round(vp.val) : null,
  };
}
