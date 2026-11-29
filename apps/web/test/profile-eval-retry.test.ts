// Hinweis 7 (Review Etappe 4): Profil-Zeilengröße beim Start. Fällt die erste Bewertung in einen Moment
// ohne vermessene Preisskala (coordinateToPrice null), versucht evaluateProfile es in den nächsten Frames
// erneut (begrenzt), statt das Profil bis zur ersten Geste auf „wird geladen" stehen zu lassen.
// Getestet am Prototyp mit einem kleinen Ersatz für Chart, Serien und Profilschicht (ohne DOM).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChartController, PROFILE_EVAL_RETRIES } from '../src/lib/controller.ts';

type Fake = {
  chart: { paneSize: () => { height: number } };
  mode: 'candle';
  candle: { coordinateToPrice: (y: number) => number | null };
  fp: unknown;
  rc: { priceScale: number };
  profile: { R: number | null; evaluate: (px: number) => void };
  destroyed: boolean;
  profRetries: number;
};

function fake(readyAfter: number): { f: Fake; calls: number[] } {
  let frames = 0;
  const calls: number[] = [];
  const f: Fake = {
    chart: { paneSize: () => ({ height: 600 }) },
    mode: 'candle',
    // Preisskala erst nach readyAfter Frames vermessen (vorher null wie vor dem ersten Zeichnen)
    candle: { coordinateToPrice: (y) => (frames < readyAfter ? null : 60_000 - y) },
    fp: null,
    rc: { priceScale: 100 },
    profile: {
      R: null,
      evaluate(px) {
        calls.push(px);
        this.R = 100;
      },
    },
    destroyed: false,
    profRetries: 0,
  };
  const queue: (() => void)[] = [];
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => queue.push(cb));
  (f as unknown as { tick: () => void }).tick = () => {
    frames++;
    const q = queue.splice(0);
    for (const cb of q) cb();
  };
  return { f, calls };
}
const proto = ChartController.prototype as unknown as { evaluateProfile(this: Fake): boolean };
const evaluateProfile = (f: Fake) => {
  // die Neuversuche rufen this.evaluateProfile() auf dem Ersatzobjekt
  (f as unknown as { evaluateProfile: () => boolean }).evaluateProfile = () =>
    proto.evaluateProfile.call(f);
  return proto.evaluateProfile.call(f);
};
const tick = (f: Fake) => (f as unknown as { tick: () => void }).tick();

afterEach(() => vi.unstubAllGlobals());

describe('Profil-Zeilengröße beim Start ohne vermessene Preisskala', () => {
  it('versucht es in den nächsten Frames erneut, bis die Preisskala steht', () => {
    const { f, calls } = fake(3);
    expect(evaluateProfile(f)).toBe(false);
    expect(f.profile.R).toBeNull();
    for (let i = 0; i < 3; i++) tick(f);
    expect(f.profile.R).toBe(100);
    expect(calls).toEqual([600 / (600 * 100)]);
    expect(f.profRetries).toBe(0);
  });
  it('begrenzt: nach PROFILE_EVAL_RETRIES Frames ohne Preisskala keine weiteren Versuche', () => {
    const { f } = fake(Infinity);
    evaluateProfile(f);
    for (let i = 0; i < PROFILE_EVAL_RETRIES + 10; i++) tick(f);
    expect(f.profRetries).toBe(PROFILE_EVAL_RETRIES + 1);
    expect(f.profile.R).toBeNull();
  });
  it('ein bereits bestimmtes R wird nicht erneut angestoßen', () => {
    const { f } = fake(Infinity);
    f.profile.R = 200;
    evaluateProfile(f);
    tick(f);
    expect(f.profRetries).toBe(0);
  });
});
