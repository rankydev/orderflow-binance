// Wächter der Kern-Revision (Nachreview LAB-2a S-A): ein synthetisches Setup mit allen Level-Arten auf
// synthetischen Daten hat je LAB_CORE_REVISION einen eingefrorenen Ergebnis-Hash. Ändert sich das Ergebnis, ohne
// dass die Revision erhöht wurde, wird dieser Test rot.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { canonicalJson, LAB_CORE_REVISION, runSetup, setupHash, validateSetup } from './lab-all.ts';
import { synthData } from './lab-helpers.ts';

/** Ergebnis-Hash je Kern-Revision. Neue Revision ⇒ neuer Eintrag (alte Einträge bleiben stehen). */
const FROZEN: Record<string, string> = {
  'lab-2a.2': '01fd66cb40577e39b24a60e0412f001e7f8cb1ec160d878c1c2d5d5bd99f4b70',
};

const SETUP = validateSetup({
  id: 'wachter',
  version: 1,
  symbols: ['BTCUSDT', 'ETHUSDT'],
  context: [],
  zone: {
    kinds: ['vp_vah', 'vp_val', 'vp_poc', 'tpo_vah', 'tpo_val', 'tpo_poc', 'pdh', 'pdl'],
    minConfluence: 1,
  },
  approach: 'both',
  trigger: { kind: 'touch' },
  invalidation: { kind: 'zone_edge', bufferAtr: 0.25 },
  extraExit: null,
  target: { kind: 'r', r: 1 },
  watch: false,
  chart: false,
});

describe('Kern-Revision', () => {
  it('Ergebnis passt zum eingefrorenen Hash der aktuellen LAB_CORE_REVISION', () => {
    const data = synthData({ days: 200, seed: 31337, syms: ['BTCUSDT', 'ETHUSDT'] });
    const r = runSetup(data, SETUP, setupHash(SETUP), { unlocked: false });
    const hash = createHash('sha256')
      .update(canonicalJson(JSON.parse(JSON.stringify(r))))
      .digest('hex');
    const want = FROZEN[LAB_CORE_REVISION];
    expect(
      want,
      `Für LAB_CORE_REVISION ${LAB_CORE_REVISION} ist kein Ergebnis-Hash eingefroren. Nach einer Revisionserhöhung ` +
        `den Eintrag '${LAB_CORE_REVISION}': '${hash}' in FROZEN ergänzen (alte Einträge stehen lassen).`,
    ).toBeDefined();
    expect(
      hash,
      `Das Ergebnis des Labor-Kerns hat sich geändert, LAB_CORE_REVISION (${LAB_CORE_REVISION}) aber nicht. ` +
        'Wenn die Änderung Ergebnisse verschieben soll: LAB_CORE_REVISION in packages/core/src/lab/setup.ts erhöhen ' +
        `(Liste dort nachtragen) und hier '<neue Revision>': '${hash}' eintragen. Wenn nicht: die Änderung ist ein ` +
        'Fehler – zurücknehmen.',
    ).toBe(want);
  }, 60_000);
});
