// Labor-Lauf (KONZEPT-DAILY-BIAS §3, §7.1 „Kette"): synthetische Irrfahrt → ≈ 0 R vor Kosten und echte =
// Placebo; deterministisch (gleiche Daten + Setup + Startwert → bitgleiches Ergebnis und bitgleicher
// Bericht); gesperrter Zeitraum ohne Öffnung unsichtbar, mit Öffnung getrennt ausgewiesen.
import { describe, expect, it } from 'vitest';
import {
  canonicalJson,
  dayD,
  DEFAULT_COSTS,
  familyHash,
  LAB_CORE_REVISION,
  LockedPeriodError,
  parseDay,
  renderReport,
  runSetup,
  setupHash,
  validateSetup,
  type LabData,
} from './lab-all.ts';
import { data, fundingSeries, labDay, randomWalkDays, series, synthData } from './lab-helpers.ts';

const SETUP = validateSetup({
  id: 'va-edge-touch',
  version: 1,
  symbols: ['BTCUSDT', 'ETHUSDT'],
  context: [],
  zone: { kinds: ['vp_vah', 'vp_val', 'tpo_vah', 'tpo_val'], minConfluence: 1 },
  approach: 'both',
  trigger: { kind: 'touch' },
  invalidation: { kind: 'zone_edge', bufferAtr: 0.25 },
  extraExit: null,
  target: { kind: 'r', r: 1 },
  watch: false,
  chart: false,
});
const H = setupHash(SETUP);
const META = {
  coreRevision: LAB_CORE_REVISION,
  dataFingerprint: 'synthetisch',
  dataNote: 'synthetische Irrfahrt',
  setupHash: H,
  familyHash: familyHash(SETUP),
};
const TRIALS = { k: 1, n: 1, unlocksUsed: 0, unlockNo: null };

describe('Irrfahrt', () => {
  const walk = synthData({ days: 420, seed: 99, syms: ['BTCUSDT', 'ETHUSDT'] });
  const r = runSetup(walk, SETUP, H, { unlocked: false });
  const p = r.development;

  it('≈ 0 R vor Kosten, nach Kosten darunter, echte ≈ Placebo', () => {
    expect(p.events).toBeGreaterThan(300);
    // vor Kosten: kein Vorteil (Bereich enthält 0 oder liegt knapp darunter – Mehrdeutigkeit zählt gegen)
    expect(Math.abs(p.meanGross!)).toBeLessThan(0.1);
    expect(p.boot.gross!.lo).toBeLessThan(0.02);
    expect(p.meanNet!).toBeLessThan(p.meanGross!);
    // echte Zonen = Placebo: Vorsprung klein, Bereich enthält 0
    expect(Math.abs(p.placebo.meanD!)).toBeLessThan(0.1);
    expect(p.boot.d!.lo).toBeLessThan(0);
    expect(p.boot.d!.hi).toBeGreaterThan(0);
    expect(p.placebo.events).toBeGreaterThan(p.events);
  });

  it('Trichter und Messungen sind stimmig', () => {
    const f = p.funnel;
    expect(f.early + f.untouched + f.touched + f.gap + f.undefinedInBand).toBe(f.matching);
    expect(f.noEntry + f.entered).toBe(f.touched);
    expect(f.entered).toBe(p.events);
    expect(p.exits.target + p.exits.invalidated + p.exits.time).toBe(p.events);
    expect(p.measure.atrPct.BTCUSDT!.median).toBeGreaterThan(1);
    expect(r.dayRows.filter((x) => x.period === 'development')).toHaveLength(548);
  });

  it('deterministisch: zweiter Lauf bitgleich, Bericht bitgleich', () => {
    const again = runSetup(walk, SETUP, H, { unlocked: false });
    expect(canonicalJson(JSON.parse(JSON.stringify(again)))).toBe(
      canonicalJson(JSON.parse(JSON.stringify(r))),
    );
    const a = renderReport(SETUP, r, TRIALS, META, DEFAULT_COSTS);
    expect(renderReport(SETUP, again, TRIALS, META, DEFAULT_COSTS)).toBe(a);
    expect(a).toContain('Versuch 1 von 1');
    expect(a).toContain('Etikett:');
  });
});

describe('D_t je Coin (Review S4)', () => {
  it('nur Coins mit echtem und Placebo-Ereignis; Mittel der D_t,c', () => {
    expect(
      dayD([
        { real: [1, 0], placebo: { n: 4, sumNet: -2 } }, // 0,5 − (−0,5) = 1
        { real: [-1], placebo: { n: 2, sumNet: 0 } }, // −1 − 0 = −1
      ]),
    ).toEqual({ d: 0, skipped: 0 });
    // zweiter Coin ohne Placebo: geht nicht ein (früher: echte beider Coins gegen Placebo eines Coins)
    expect(
      dayD([
        { real: [1], placebo: { n: 1, sumNet: 0 } },
        { real: [-5], placebo: null },
      ]),
    ).toEqual({
      d: 1,
      skipped: 1,
    });
    expect(dayD([{ real: [], placebo: { n: 3, sumNet: 1 } }])).toEqual({ d: null, skipped: 0 });
  });
});

describe('Sperre im Lauf', () => {
  /** Daten 2025-01-01 … 2026-12-05 (Irrfahrt), damit alle Zeiträume belegt sind */
  function full(): LabData {
    const first = parseDay('2025-01-01');
    const n = parseDay('2026-12-05') - first + 1;
    return data(
      series(
        'BTCUSDT',
        first,
        randomWalkDays(n, 5).map((b) => labDay(b)),
        fundingSeries(first, n, 6),
      ),
    );
  }
  const s1 = validateSetup({ ...SETUP, symbols: ['BTCUSDT'] });
  const h1 = setupHash(s1);
  const d = full();

  it('ohne Öffnung: kein Tag ab 2026-09-01 wird ausgewertet; Daten dort ändern nichts', () => {
    const a = runSetup(d, s1, h1, { unlocked: false });
    expect(a.locked).toBeNull();
    expect(a.events.every((e) => e.day <= '2026-08-31')).toBe(true);
    expect(a.dayRows.every((x) => x.date <= '2026-08-31')).toBe(true);
    // gesperrte und Vorwärts-Tage zerstören → identisches Ergebnis
    const s = d.series.get('BTCUSDT')!;
    const cut = parseDay('2026-09-01') - s.firstDay;
    const broken: LabData = {
      series: new Map([['BTCUSDT', { ...s, days: s.days.map((x, i) => (i >= cut ? null : x)) }]]),
    };
    const b = runSetup(broken, s1, h1, { unlocked: false });
    expect(canonicalJson(JSON.parse(JSON.stringify(b)))).toBe(
      canonicalJson(JSON.parse(JSON.stringify(a))),
    );
  }, 60_000);

  it('mit Öffnung: gesperrter Zeitraum getrennt, Entwicklung unverändert, Vorwärts-Zeitraum nie', () => {
    const a = runSetup(d, s1, h1, { unlocked: false });
    const u = runSetup(d, s1, h1, { unlocked: true });
    expect(u.locked).not.toBeNull();
    expect(u.locked!.from).toBe('2026-09-01');
    expect(u.locked!.to).toBe('2026-11-30');
    expect(u.events.some((e) => e.period === 'locked')).toBe(true);
    expect(u.events.every((e) => e.day <= '2026-11-30')).toBe(true);
    expect(canonicalJson(JSON.parse(JSON.stringify(u.development)))).toBe(
      canonicalJson(JSON.parse(JSON.stringify(a.development))),
    );
    const rep = renderReport(
      s1,
      u,
      { ...TRIALS, unlocksUsed: 1, unlockNo: 1 },
      META,
      DEFAULT_COSTS,
    );
    expect(rep).toMatch(/Öffnung 1 von 10/);
    expect(rep).toMatch(
      /gesperrter Zeitraum: (verträglich|Zusammenbruch)|zu wenige Fälle im gesperrten/,
    );
  }, 60_000);

  it('LockedPeriodError ist die Sperre der Auswertung', () => {
    expect(new LockedPeriodError('x')).toBeInstanceOf(Error);
  });
});
