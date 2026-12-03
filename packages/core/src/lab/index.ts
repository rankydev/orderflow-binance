// Setup-Labor, Rechenkern (KONZEPT-DAILY-BIAS §7.1): rein, ohne I/O. Eigener Unterpfad `@orderflow/core/lab`
// (Review H3): nicht im Haupteinstieg, damit API und Recorder ihn nicht laden; nicht im Browser-Teil.
export * from './periods.ts';
export * from './view.ts';
export * from './session.ts';
export * from './zones.ts';
export * from './setup.ts';
export * from './context/index.ts';
export * from './trigger/index.ts';
export * from './invalidation.ts';
export * from './target.ts';
export * from './costs.ts';
export * from './engine.ts';
export * from './rng.ts';
export * from './placebo.ts';
export * from './stats.ts';
export * from './chain.ts';
export * from './run.ts';
export * from './report.ts';
