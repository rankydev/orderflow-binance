// Volles Placebo der Kalibrierung R2 (Dokument §7.6): synthetische Irrfahrt-Tage durch den echten Ablauf.
//   node apps/refill/scripts/calib-placebo.ts [Tage=1500] [Episoden je Tag=600]
// Exit 1, wenn |Δ_A| oder |Δ_B| in irgendeiner Zelle/Horizont > 1,5 Prozentpunkte.
import { runPlacebo } from '../src/calib-placebo.ts';

const days = Number(process.argv[2] ?? 1500);
const perDay = Number(process.argv[3] ?? 600);
const r = runPlacebo({ days, perDay });
const pp = (x: number | null) => (x === null ? '–' : (x * 100).toFixed(2));
let bad = 0;
console.log(`Placebo: ${r.days} Tage, ${perDay} Episoden je Tag, ${(r.ms / 1000).toFixed(1)} s`);
console.log(
  'Zelle | min | Ereignisse | A | Ereignisse mit B | Quote Ereignis | Δ_A ± SE | Δ_B ± SE',
);
for (const c of r.cells)
  for (const h of c.horizons) {
    const x = h.cmp;
    if (Math.abs(x.deltaA ?? 1) > 0.015 || Math.abs(x.deltaB ?? 1) > 0.015) bad++;
    console.log(
      `${c.id} | ${h.minutes} | ${x.nEvents} | ${x.nA} | ${x.nEvB} | ${pp(x.rateEv)} | ${pp(x.deltaA)} ± ${pp(h.seA)} | ${pp(x.deltaB)} ± ${pp(h.seB)}`,
    );
  }
console.log(bad ? `NICHT bestanden: ${bad} Werte über 1,5 pp` : 'bestanden: alle |Δ| ≤ 1,5 pp');
process.exitCode = bad ? 1 : 0;
