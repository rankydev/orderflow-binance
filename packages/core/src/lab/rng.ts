// Deterministischer Zufall für Placebo und Bootstrap (fester Startwert, §3.1/§3.2). Rein.

/** Fester Startwert des Labors (Teil der Rechenregeln, keine Stellschraube je Lauf). */
export const LAB_SEED = 20261202;

/** 32-bit FNV-1a eines Texts (Startwert je Tag/Symbol). */
export function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** mulberry32: gleichverteilt in [0, 1). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** k verschiedene Elemente aus `pool` (Reihenfolge der Ziehung), Teil-Fisher-Yates auf einer Kopie. */
export function sample<T>(pool: readonly T[], k: number, rand: () => number): T[] {
  const a = [...pool];
  const n = Math.min(k, a.length);
  for (let i = 0; i < n; i++) {
    const j = i + Math.floor(rand() * (a.length - i));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a.slice(0, n);
}
