// Ziel (KONZEPT-DAILY-BIAS §2.6): Register kind → Funktion; Preise im Short-Rahmen (Ziel unter dem
// Einstieg). LAB-2a: `r` – Einstieg − k × R; erreicht, wenn 1 Tick darüber hinaus gehandelt (engine.ts).

export type TargetFn = (entry: number, r: number, params: { r: number }) => number;

export const targetR: TargetFn = (entry, r, p) => entry - p.r * r;

export const TARGETS: Readonly<Record<string, TargetFn>> = { r: targetR };
