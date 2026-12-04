// Synthetischer offizieller Tag (nur die Felder, die der Minutenvergleich liest): je Minute
// `perMinute` fp_1m-Zeilen, ein Bar je Minute mit Zeilen, einige big orders. Minuten in
// `noFpMinutes` haben einen Bar, aber keine fp_1m-Zeilen (Randfall, Hash des leeren Textes).
import { DAY_MS, getSymbol, MINUTE_MS, parseDay, type Bar, type DayData } from '@orderflow/core';

export function synthDay(perMinute: number, noFpMinutes: number[] = []): DayData {
  const spec = getSymbol('BTCUSDT');
  const day = parseDay('2026-12-03');
  const skip = new Set(noFpMinutes);
  const fpMinutes = 1440 - [...skip].filter((m) => m >= 0 && m < 1440).length;
  const n = fpMinutes * perMinute;
  const t = {
    n,
    ts: new Float64Array(n),
    px: new Int32Array(n),
    buyQ: new Float64Array(n),
    sellQ: new Float64Array(n),
    buyA: new Float64Array(n),
    sellA: new Float64Array(n),
  };
  const bars: Bar[] = [];
  let i = 0;
  for (let m = 0; m < 1440; m++) {
    const ts = day * DAY_MS + m * MINUTE_MS;
    if (!skip.has(m)) {
      for (let k = 0; k < perMinute; k++, i++) {
        t.ts[i] = ts;
        t.px[i] = 9_000_000 + m * 7 + k * 10;
        t.buyQ[i] = (k * 13 + m) % 997;
        t.sellQ[i] = (k * 7 + m) % 991;
        t.buyA[i] = (k % 5) + 1;
        t.sellA[i] = (k % 3) + 1;
      }
    }
    bars.push({
      ts,
      open: 9_000_000 + m,
      high: 9_000_100 + m,
      low: 8_999_900 + m,
      close: 9_000_010 + m,
      buyQ: m * 3,
      sellQ: m * 2,
      buyA: m + 1,
      sellA: m + 2,
      notional: BigInt(m) * 123_456_789n,
      firstAggId: m * 1000,
      lastAggId: m * 1000 + 999,
      firstTradeMs: ts + 5,
      lastTradeMs: ts + 59_000,
      runMax: 5,
      runMin: -3,
      dFromLow: 1,
      dFromHigh: -1,
    });
  }
  const bigOrders = [];
  for (let m = 0; m < 1440; m += 37) {
    for (let k = 0; k < 2; k++) {
      bigOrders.push({
        ts: day * DAY_MS + m * MINUTE_MS + 1234 + k,
        firstAggId: m * 1000 + k * 10,
        lastAggId: m * 1000 + k * 10 + 4,
        side: (k % 2 ? 2 : 1) as 1 | 2,
        pxFirst: 9_000_000 + m,
        pxLast: 9_000_005 + m,
        qty: 1000 + k,
        notional: 9_000_000_000 + m,
        aggN: 5,
      });
    }
  }
  return {
    spec,
    day,
    dayStr: '2026-12-03',
    agg: { bigOrders },
    fp: { fp_1m: t },
    bar_1m: bars,
    digests: {},
  } as unknown as DayData;
}
