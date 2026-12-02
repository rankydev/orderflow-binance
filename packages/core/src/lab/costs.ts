// Kosten je Ereignis (KONZEPT-DAILY-BIAS §3.6): Gebühren Binance USDⓈ-M VIP 0 ohne BNB-Rabatt (geprüft §10),
// Slippage als Annahme, Funding je Abrechnung, über die die Position offen ist. Alles in R umgerechnet.

export interface CostModel {
  /** Gebühr Limit-Ausführung in Bp vom Preis */
  readonly makerBp: number;
  /** Gebühr Markt-Ausführung in Bp vom Preis */
  readonly takerBp: number;
  /** Slippage je Marktausführung (Einstieg/Zeit-Ausstieg) in Bp */
  readonly slipMarketBp: number;
  /** Slippage an der Invalidierung in Bp (zusätzlich zum einen Tick im Füllpreis) */
  readonly slipInvalBp: number;
}

export const DEFAULT_COSTS: CostModel = { makerBp: 2, takerBp: 5, slipMarketBp: 1, slipInvalBp: 2 };

/** Faktoren der Slippage-Gegenprobe (§3.6). */
export const SLIP_STRESS = [2, 4] as const;

export interface CostParts {
  /** Gebühren in R */
  feeR: number;
  /** Slippage in R (Faktor 1) */
  slipR: number;
  /** Funding in R (positiv = Kosten) */
  fundR: number;
}

/**
 * Kosten eines Ereignisses in R. Preise in Originalrichtung (positiv), r = |Einstieg − N| > 0.
 * Funding: Satz × Einstiegspreis als Näherung für den Nominalwert (das Archiv hat keinen Mark-Preis);
 * Long zahlt bei positivem Satz, Short erhält ihn.
 */
export function costParts(
  c: CostModel,
  o: {
    side: 'short' | 'long';
    r: number;
    entryPx: number;
    entryExec: 'limit' | 'market';
    exitPx: number;
    exitExec: 'limit' | 'market';
    exitIsInval: boolean;
    fundingRates: readonly number[];
  },
): CostParts {
  const fee =
    ((o.entryExec === 'limit' ? c.makerBp : c.takerBp) * o.entryPx +
      (o.exitExec === 'limit' ? c.makerBp : c.takerBp) * o.exitPx) /
    10_000;
  const slip =
    ((o.entryExec === 'market' ? c.slipMarketBp * o.entryPx : 0) +
      (o.exitExec === 'market' ? (o.exitIsInval ? c.slipInvalBp : c.slipMarketBp) * o.exitPx : 0)) /
    10_000;
  const sign = o.side === 'long' ? 1 : -1;
  let fund = 0;
  for (const rate of o.fundingRates) fund += sign * rate * o.entryPx;
  return { feeR: fee / o.r, slipR: slip / o.r, fundR: fund / o.r };
}

export const totalCostR = (p: CostParts, slipFactor = 1): number =>
  p.feeR + slipFactor * p.slipR + p.fundR;
