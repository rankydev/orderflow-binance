// Güte der Entscheidungsregel §7.2 (Dokument §7.7): synthetische Zählungen mit realistischen Fallzahlen, wahre
// Haltquote der Kontrollen 50 %, der Refill-Ereignisse 50 % + δ. Wie oft besteht die Regel?
//   node apps/refill/scripts/calib-power.ts [Simulationen=300] [Bootstrap=1000]
// Annahmen (vereinfacht): 4 Prüftage × 2 Symbole, Fälle gleichmäßig auf die 6 Blöcke je Tag verteilt, je
// Ereignis mit B drei Ziehungen; Tag-zu-Tag-Schwankung des wahren Unterschieds (SD 3 pp) und der Grundquote
// (SD 3 pp, alle Gruppen gleich). Bootstrap mit weniger Wiederholungen als in der echten Auswertung (Laufzeit).
import {
  blocksOfDays,
  bootstrap,
  CALIB,
  CALIB_TEST_DAYS,
  calibCells,
  compare,
  consistentDays,
  decide,
  newCellTallies,
  rng32,
  tallyA,
  tallyB,
  tallyEvent,
  type Comparison,
  type Outcome,
} from '@orderflow/core/refill';

const SIMS = Number(process.argv[2] ?? 300);
const REPS = Number(process.argv[3] ?? 1000);
const rnd = rng32(4242);
const gauss = () => {
  const u = Math.max(1e-12, rnd());
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rnd());
};
const bern = (p: number): Outcome => (rnd() < p ? 'hold' : 'break');
const days = [...CALIB_TEST_DAYS];
const blocks = blocksOfDays(days);
const SYMS = ['BTCUSDT', 'ETHUSDT'];

/** gezählte entschiedene Fälle je Symbol-Tag: Ereignisse, A, Ereignisse mit B */
const SCEN: Record<string, [number, number, number]> = {
  'Mindestzahlen (20/10/10)': [20, 10, 10],
  'mittel (50/35/25)': [50, 35, 25],
  'hoch (90/50/35)': [90, 50, 35],
};

console.log(`Güte §7.2: ${SIMS} Simulationen je Feld, Bootstrap ${REPS}`);
console.log('Fallzahlen je Symbol-Tag | δ = 0 | δ = 5 pp | δ = 7 pp | δ = 10 pp');
for (const [name, [nEv, nA, nB]] of Object.entries(SCEN)) {
  const row: string[] = [];
  for (const delta of [0, 0.05, 0.07, 0.1]) {
    let pass = 0;
    for (let s = 0; s < SIMS; s++) {
      const c = newCellTallies();
      for (const day of days) {
        const base = 0.5 + 0.03 * gauss();
        const dd = delta + 0.03 * gauss();
        for (const sym of SYMS) {
          const st = `${sym}|1|5`;
          const blk = () => `${day}#${Math.floor(rnd() * 6)}`;
          for (let i = 0; i < nEv; i++) tallyEvent(c, blk(), st, bern(base + dd));
          for (let i = 0; i < nA; i++) tallyA(c, blk(), st, bern(base));
          for (let i = 0; i < nB; i++) tallyB(c, blk(), st, [bern(base), bern(base), bern(base)]);
        }
      }
      const b = bootstrap(c, blocks, REPS, s);
      const perSymbol: Record<string, Comparison> = {};
      for (const sym of SYMS)
        perSymbol[sym] = compare(c, blocks, undefined, (st) => st.startsWith(`${sym}|`));
      const leaveOneOut: Record<string, Comparison> = {};
      for (const d of days)
        leaveOneOut[d] = compare(
          c,
          blocks.filter((x) => !x.startsWith(`${d}#`)),
        );
      const cons = consistentDays(c, days);
      const v = decide({
        sum: {
          cell: calibCells()[0]!,
          // Nebenhorizonte hier wie der Hauptwert (gleiche Zählungen; dort zählt nur die Punktschätzung)
          boot: CALIB.HORIZONS_MS.map(() => b),
          eventsPerSymDay: nEv,
          markersPerSymDay: nEv,
          aPerSymDay: nA,
          evBPerSymDay: nB,
          consistent: cons.positive,
          days: days.length,
          symDaysRequired: days.length * SYMS.length,
        },
        perSymbol,
        leaveOneOut,
      });
      if (v.standard) pass++;
    }
    row.push(`${((100 * pass) / SIMS).toFixed(0)} %`);
  }
  console.log(`${name} | ${row.join(' | ')}`);
}
