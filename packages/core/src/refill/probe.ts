// Stichprobe der Nicht-Ereignisse (Festlegung §8.4): je 10-s-Schlitz ein Zeitpunkt mit festem, aus Symbol, Tag
// und Schlitz abgeleitetem Versatz (0 … 9 999 ms) und einer zufälligen Seite. splitmix64, deterministisch.
import { ASK, BID, type Side } from '../book/records.ts';
import { RULE } from './types.ts';

const M64 = (1n << 64n) - 1n;

function splitmix64(x: bigint): bigint {
  let z = (x + 0x9e3779b97f4a7c15n) & M64;
  z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & M64;
  z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & M64;
  return z ^ (z >> 31n);
}

export function probeSlot(
  symId: number,
  dayIndex: number,
  slot: number,
): { offsetMs: number; side: Side } {
  const seed = (BigInt(symId) << 48n) ^ (BigInt(dayIndex) << 20n) ^ BigInt(slot);
  const r = splitmix64(seed);
  return {
    offsetMs: Number(r % BigInt(RULE.PROBE_EVERY_MS)),
    side: (r >> 63n) & 1n ? ASK : BID,
  };
}
