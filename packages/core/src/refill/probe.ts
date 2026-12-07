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

/**
 * Auswahl der Stichprobe unter F: 32-Bit-Hash (murmur3-Finalisierer) aus Symbol, t0, Seite und P. Schnell genug für
 * Millionen Episoden je Tag, unabhängig von Stückelung und Startpunkt.
 */
export function sampledBelowF(symId: number, t0: number, side: number, px: number): boolean {
  let h = Math.imul(symId ^ 0x9e3779b9, 0x85ebca6b);
  for (const v of [t0 % 4_294_967_296, Math.floor(t0 / 4_294_967_296), side, px]) {
    h ^= v | 0;
    h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    h ^= h >>> 16;
  }
  return (h >>> 0) % RULE.SAMPLE_BELOW_F === 0;
}
