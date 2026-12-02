// Verfälschungstest (KONZEPT-DAILY-BIAS §6.3, Pflicht in der CI) für alle Bausteine von LAB-2a: Plan (P_ref,
// ATR, vp-/tpo-Level, pdh/pdl, Tail-Markierung), Zonen, Placebo-Spender und -Level, Szenario-Auswertung
// (touch, zone_edge, Ziel r, Kosten, Funding) und der ganze Lauf. Für ≈ 50 zufällige (Symbol, Sitzung):
// Ergebnis auf Originaldaten = mit allen Daten ab dem Schnitt gelöscht = mit allen Daten ab dem Schnitt
// verfälscht (Preise × 0,5–2, Kauf/Verkauf vertauscht, Profile und Qualität der Sitzung verändert,
// Funding-Vorzeichen gedreht) – bitgleich (kanonischer JSON-Text). „Ab dem Schnitt" heißt: Verfügbarkeit
// nach dem Schnitt (Kerze schließt danach, Sitzung endet danach, Funding availableAt danach).
// Leck-Köder: ein verbotener Baustein (Tageshoch der laufenden Sitzung als Zone) scheitert an der Sicht.
import { describe, expect, it } from 'vitest';
import {
  memoryView,
  rng,
  runSetup,
  setupHash,
  validateSetup,
  ViewLeakError,
  type PointInTimeView,
} from './lab-all.ts';
import { DAYMS, J, MIN, snapshot, synthData, tamper } from './lab-helpers.ts';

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
// alle Level-Arten, damit Plan, Zonen und Placebo vollständig geprüft werden
const ALL = validateSetup({
  ...SETUP,
  id: 'alle',
  zone: {
    kinds: ['vp_vah', 'vp_val', 'vp_poc', 'tpo_vah', 'tpo_val', 'tpo_poc', 'pdh', 'pdl'],
    minConfluence: 1,
  },
});

const BASE = synthData({ days: 150, seed: 4242, syms: ['BTCUSDT', 'ETHUSDT'] });
const FIRST = BASE.series.get('BTCUSDT')!.firstDay;

describe('Verfälschungstest', () => {
  const r = rng(77);
  const picks = Array.from({ length: 50 }, () => ({
    sym: r() < 0.5 ? 'BTCUSDT' : 'ETHUSDT',
    day: FIRST + 80 + Math.floor(r() * 68),
    minute: Math.floor(r() * 1446),
  }));

  it('Plan, Zonen und Placebo zum Sitzungsbeginn: original = gelöscht = verfälscht (≈ 50 Sitzungen)', () => {
    let withPlan = 0;
    for (const [i, p] of picks.entries()) {
      const S = p.day * DAYMS;
      const a = J(snapshot(memoryView(BASE, S), p.sym, p.day, ALL));
      const b = J(snapshot(memoryView(tamper(BASE, S, 'delete', i), S), p.sym, p.day, ALL));
      const c = J(snapshot(memoryView(tamper(BASE, S, 'poison', i), S), p.sym, p.day, ALL));
      expect(b).toBe(a);
      expect(c).toBe(a);
      if (!a.includes('"plan":"')) withPlan++;
    }
    expect(withPlan).toBeGreaterThan(40);
  }, 120_000);

  it('Szenario-Auswertung an zufälligen Minuten t: original = gelöscht = verfälscht; endgültige Ergebnisse = Vollauswertung', () => {
    let decided = 0;
    let entered = 0;
    for (const [i, p] of picks.entries()) {
      const t = p.day * DAYMS + p.minute * MIN;
      const full = snapshot(memoryView(BASE, (p.day + 2) * DAYMS), p.sym, p.day, ALL);
      const a = snapshot(memoryView(BASE, t), p.sym, p.day, ALL);
      const b = snapshot(memoryView(tamper(BASE, t, 'delete', 100 + i), t), p.sym, p.day, ALL);
      const c = snapshot(memoryView(tamper(BASE, t, 'poison', 100 + i), t), p.sym, p.day, ALL);
      expect(J(b)).toBe(J(a));
      expect(J(c)).toBe(J(a));
      // was zum Stand t feststeht, stimmt mit der Vollauswertung überein; was endgültig vor t war, steht fest
      const fs = 'scen' in full ? full.scen! : [];
      const as = 'scen' in a ? a.scen! : [];
      expect(as.length).toBe(p.minute > 0 ? fs.length : 0);
      as.forEach((x, k) => {
        const y = fs[k]!;
        if (x.state !== 'pending') {
          decided++;
          expect(J(x)).toBe(J(y));
        }
        if (y.state === 'entered' && y.finalAt! <= t) {
          entered++;
          expect(x.state).toBe('entered');
        }
      });
    }
    expect(decided).toBeGreaterThan(50);
    expect(entered).toBeGreaterThan(5);
  }, 120_000);

  it('ganzer Lauf: Ereignisse und Tagesreihe samt Placebo, die vor dem Schnitt feststehen, hängen nicht von späteren Daten ab', () => {
    const h = setupHash(SETUP);
    const full = runSetup(BASE, SETUP, h, { unlocked: false });
    let checked = 0;
    for (const cut of [(FIRST + 120) * DAYMS + 700 * MIN, (FIRST + 100) * DAYMS]) {
      // Tagesreihe: Tag d steht fest, wenn alle Ereignisse des Tages endgültig sind ((d+1)·24 h + 5 min)
      const rows = (rs: typeof full) =>
        J(rs.dayRows.filter((x) => Date.parse(`${x.date}T00:00:00Z`) + DAYMS + 5 * MIN <= cut));
      const events = (rs: typeof full) => J(rs.events.filter((e) => e.finalAt! <= cut));
      for (const mode of ['poison', 'delete', 'gaps'] as const) {
        const t = runSetup(tamper(BASE, cut, mode, 5), SETUP, h, { unlocked: false });
        expect(events(t)).toBe(events(full));
        expect(rows(t)).toBe(rows(full));
        checked++;
      }
    }
    expect(checked).toBe(6);
    expect(full.events.filter((e) => e.finalAt! <= (FIRST + 100) * DAYMS).length).toBeGreaterThan(
      20,
    );
    expect(
      full.dayRows.filter((x) => x.placeboN > 0 && x.date < '2025-04-10').length,
    ).toBeGreaterThan(5);
  }, 300_000);

  it('Leck-Köder: Tageshoch der laufenden Sitzung als Zone scheitert an der Sicht', () => {
    const day = FIRST + 100;
    const v = memoryView(BASE, day * DAYMS);
    const forbiddenZone = (view: PointInTimeView) => {
      const k = view.candles1m('BTCUSDT', day * DAYMS, (day + 1) * DAYMS);
      return Math.max(...k.h);
    };
    expect(() => forbiddenZone(v)).toThrow(ViewLeakError);
    expect(() => v.sessionVolume('BTCUSDT', day)).toThrow(ViewLeakError);
    expect(() => v.sessionQuality('BTCUSDT', day)).toThrow(ViewLeakError);
    expect(() => v.funding('BTCUSDT', day * DAYMS, day * DAYMS + 1)).toThrow(ViewLeakError);
    expect(() => v.at(day * DAYMS + 1)).toThrow(ViewLeakError);
    // die erlaubte Frage (bis asOf) geht
    expect(v.candles1m('BTCUSDT', (day - 1) * DAYMS, day * DAYMS).length).toBe(1440);
  });
});
