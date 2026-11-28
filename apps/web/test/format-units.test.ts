// UX Etappe 1 (UX-Review P2-7): einheitliche Zahlenformate – Tausendergruppen, Vorzeichen, Preisschritte.
import { describe, expect, it } from 'vitest';
import { fmtQty, groupDecimal, priceStepLabel } from '../src/lib/format.ts';
import { rowLabel } from '../src/lib/controller.ts';

describe('Zahlenformate', () => {
  it('Tausendergruppen im ganzzahligen Teil, Nachkommastellen unverändert', () => {
    expect(groupDecimal('1709914.422')).toBe('1\u202f709\u202f914.422');
    expect(groupDecimal('-39036.562')).toBe('-39\u202f036.562');
    expect(groupDecimal('999.5')).toBe('999.5');
    expect(groupDecimal('1234')).toBe('1\u202f234');
  });
  it('Vorzeichen immer bei Delta, nie bei 0', () => {
    expect(fmtQty(15_211, 3, true)).toBe('+15.211');
    expect(fmtQty(-15_211, 3, true)).toBe('-15.211');
    expect(fmtQty(0, 3, true)).toBe('0.000');
    expect(groupDecimal('-0.0', true)).toBe('0.0');
    expect(fmtQty(1_709_914_422, 3)).toBe('1\u202f709\u202f914.422');
  });
  it('Preisschritte ohne überflüssige Nullen (BTC und ETH gleich)', () => {
    expect(priceStepLabel(500, 2)).toBe('5 USDT'); // BTC: 5.00 → 5
    expect(priceStepLabel(10_000, 3)).toBe('10 USDT'); // ETH: 10.000 → 10
    expect(priceStepLabel(50, 2)).toBe('0.5 USDT');
    // exakt, nie Exponentenschreibweise, keine Rundung auf 6 Stellen
    expect(priceStepLabel(1, 8)).toBe('0.00000001 USDT');
    expect(priceStepLabel(1_234_567, 3)).toBe('1234.567 USDT');
    expect(priceStepLabel(500, 0)).toBe('500 USDT');
    expect(rowLabel(50, { tickRefUnits: 10, priceDecimals: 2, name: 'BTCUSDT' })).toBe('5 USDT');
  });
});
