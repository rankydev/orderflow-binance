// Verfälschungstest (KONZEPT-DAILY-BIAS §6.3, Pflicht in der CI) für alle Bausteine von LAB-2a und LAB-2b: Plan (P_ref,
// ATR, vp-/tpo-Level, pdh/pdl, Tail-Markierung), Zonen, Placebo-Spender und -Level, Kontextfilter (trend7,
// funding_sign, funding_extreme, oi_price, open_location), Szenario-Auswertung (touch, absorption, delta_reversal mit
// |Delta|-Schwelle; zone_edge, next_level, trigger_extreme; Ziele r, next_level, none; acceptance; Kosten, Funding) und
// der ganze Lauf (Ereignisse und Tagesreihe samt Placebo, Filter und Blocklänge). Für ≈ 50 zufällige (Symbol, Sitzung):
// Ergebnis auf Originaldaten = mit allen Daten ab dem Schnitt gelöscht = mit allen Daten ab dem Schnitt
// verfälscht (Preise × 0,5–2, Kauf/Verkauf vertauscht, Profile und Qualität der Sitzung verändert,
// Funding-Vorzeichen gedreht, OI × 3, aggTrades-Spalten verändert) – bitgleich (kanonischer JSON-Text). „Ab dem Schnitt" heißt: Verfügbarkeit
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
  CANDLE_KEYS,
  type LabData,
  type LabDay,
  type PointInTimeView,
} from './lab-all.ts';
import { blockSetups, DAYMS, J, MIN, snapshot, synthData, tamper } from './lab-helpers.ts';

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

// LAB-2b: alle neuen Bausteine, verteilt auf drei Setups (je höchstens zwei Kontextfilter)
const [B1, B2, B3] = blockSetups(ALL);

const BASE = synthData({ days: 150, seed: 4242, syms: ['BTCUSDT', 'ETHUSDT'] });
const FIRST = BASE.series.get('BTCUSDT')!.firstDay;

describe('Verfälschungstest', () => {
  const r = rng(77);
  const picks = Array.from({ length: 50 }, () => ({
    sym: r() < 0.5 ? 'BTCUSDT' : 'ETHUSDT',
    day: FIRST + 80 + Math.floor(r() * 68),
    minute: Math.floor(r() * 1446),
  }));

  it('Plan, Zonen, Placebo und Kontextfilter zum Sitzungsbeginn: original = gelöscht = verfälscht (≈ 50 Sitzungen)', () => {
    let withPlan = 0;
    const sides = new Set<string>();
    for (const [i, p] of picks.entries()) {
      const S = p.day * DAYMS;
      for (const st of [ALL, B1, B2, B3]) {
        const a = J(snapshot(memoryView(BASE, S), p.sym, p.day, st));
        const b = J(snapshot(memoryView(tamper(BASE, S, 'delete', i), S), p.sym, p.day, st));
        const c = J(snapshot(memoryView(tamper(BASE, S, 'poison', i), S), p.sym, p.day, st));
        expect(b).toBe(a);
        expect(c).toBe(a);
        if (st === ALL && !a.includes('"plan":"')) withPlan++;
        for (const m of a.matchAll(/"side":"(long|short|none|unknown)","value"/g)) sides.add(m[1]!);
      }
    }
    expect(withPlan).toBeGreaterThan(40);
    // die Filter liefern tatsächlich alle Seiten (sonst prüfte der Test wenig)
    expect([...sides].sort()).toEqual(['long', 'none', 'short']);
  }, 300_000);

  it('Szenario-Auswertung an zufälligen Minuten t: original = gelöscht = verfälscht; endgültige Ergebnisse = Vollauswertung', () => {
    let decided = 0;
    let entered = 0;
    const kinds = new Map<string, number>();
    for (const [i, p] of picks.entries())
      for (const st of [ALL, B1, B2, B3]) {
        const t = p.day * DAYMS + p.minute * MIN;
        const full = snapshot(memoryView(BASE, (p.day + 2) * DAYMS), p.sym, p.day, st);
        const a = snapshot(memoryView(BASE, t), p.sym, p.day, st);
        const b = snapshot(memoryView(tamper(BASE, t, 'delete', 100 + i), t), p.sym, p.day, st);
        const c = snapshot(memoryView(tamper(BASE, t, 'poison', 100 + i), t), p.sym, p.day, st);
        for (const x of 'scen' in full ? full.scen! : [])
          if (x.state === 'entered')
            kinds.set(`${st.id}:${x.exit}`, (kinds.get(`${st.id}:${x.exit}`) ?? 0) + 1);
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
    expect(decided).toBeGreaterThan(200);
    expect(entered).toBeGreaterThan(20);
    // jeder Setup-Typ hat Ereignisse (auch Ausgang acceptance bzw. Zeit ohne Ziel)
    for (const id of ['alle', 'b1', 'b2', 'b3'])
      expect([...kinds.keys()].some((k) => k.startsWith(`${id}:`))).toBe(true);
    expect([...kinds.keys()].some((k) => k.endsWith(':acceptance'))).toBe(true);
  }, 300_000);

  it('ganzer Lauf: Ereignisse und Tagesreihe samt Placebo, die vor dem Schnitt feststehen, hängen nicht von späteren Daten ab', () => {
    let checked = 0;
    for (const st of [SETUP, B1, B2, B3]) {
      const h = setupHash(st);
      const full = runSetup(BASE, st, h, { unlocked: false });
      if (st !== SETUP) expect(full.events.length).toBeGreaterThan(3);
      for (const cut of [(FIRST + 120) * DAYMS + 700 * MIN, (FIRST + 100) * DAYMS]) {
        // Tagesreihe: Tag d steht fest, wenn alle Ereignisse des Tages endgültig sind ((d+1)·24 h + 5 min)
        const rows = (rs: typeof full) =>
          J(rs.dayRows.filter((x) => Date.parse(`${x.date}T00:00:00Z`) + DAYMS + 5 * MIN <= cut));
        const events = (rs: typeof full) => J(rs.events.filter((e) => e.finalAt! <= cut));
        for (const mode of ['poison', 'delete', 'gaps'] as const) {
          const t = runSetup(tamper(BASE, cut, mode, 5), st, h, { unlocked: false });
          expect(events(t)).toBe(events(full));
          expect(rows(t)).toBe(rows(full));
          checked++;
        }
      }
    }
    expect(checked).toBe(24);
    const h = setupHash(SETUP);
    const full = runSetup(BASE, SETUP, h, { unlocked: false });
    expect(full.events.filter((e) => e.finalAt! <= (FIRST + 100) * DAYMS).length).toBeGreaterThan(
      20,
    );
    expect(
      full.dayRows.filter((x) => x.placeboN > 0 && x.date < '2025-04-10').length,
    ).toBeGreaterThan(5);
  }, 900_000);

  it('Entscheidung vor der Ausführung: Markteinstieg und acceptance hängen nicht von ihrer Ausführungsminute ab', () => {
    // Ein Kerzen-Auslöser entscheidet mit dem Schluss der Minute e − 1 und füllt zur Eröffnung von e; acceptance
    // ebenso für den Ausstieg. Werden in der Sitzung alle Daten ab Minute e verfälscht (nur die Eröffnung von e
    // bleibt, sie ist der Füllpreis), müssen Einstieg samt N, R und Ziel bzw. der acceptance-Ausstieg gleich bleiben.
    // (Der zeitliche Verfälschungstest oben sieht das nicht: die Engine wartet für die Füllung ohnehin den Schluss
    // von e ab.)
    const poisonFrom = (d: LabData, sym: string, day: number, e: number): LabData => {
      const out = new Map(d.series);
      const s = d.series.get(sym)!;
      const days = [...s.days];
      const x = { ...days[day - s.firstDay]! } as { -readonly [K in keyof LabDay]: LabDay[K] };
      for (const k of CANDLE_KEYS) {
        x[k] = Float64Array.from(x[k]);
        for (let m = e; m < 1440; m++) {
          if (k === 'o' && m === e) continue;
          x[k][m] =
            k === 'o' || k === 'h' || k === 'l' || k === 'c' || k === 'aggH' || k === 'aggL'
              ? Math.round(x[k][m]! * (m % 2 ? 1.3 : 0.7))
              : -x[k][m]! * 5 + 3;
        }
      }
      days[day - s.firstDay] = x;
      out.set(sym, { ...s, days });
      return { series: out };
    };
    let entries = 0;
    let accExits = 0;
    for (const st of [B1, B2, B3]) {
      const full = runSetup(BASE, st, setupHash(st), { unlocked: false });
      const seen = new Set<string>();
      for (const ev of full.events) {
        const key = `${ev.sym}|${ev.day}`;
        if (seen.has(key) || seen.size >= 15) continue;
        seen.add(key);
        const day = Date.parse(`${ev.day}T00:00:00Z`) / DAYMS;
        const v0 = memoryView(BASE, (day + 2) * DAYMS);
        const a = snapshot(v0, ev.sym, day, st);
        const scen = 'scen' in a ? a.scen! : [];
        for (const [i, x] of scen.entries()) {
          if (x.state !== 'entered') continue;
          if (x.entryExec === 'market') {
            const t = snapshot(
              memoryView(poisonFrom(BASE, ev.sym, day, x.entryMin!), (day + 2) * DAYMS),
              ev.sym,
              day,
              st,
            );
            const y = ('scen' in t ? t.scen! : [])[i]!;
            const pick = (r: typeof x) =>
              J([
                r.state,
                r.touchMin,
                r.entryMin,
                r.entry,
                r.entryExec,
                r.inval,
                r.r,
                r.target,
                r.invalFallback,
                r.targetFallback,
              ]);
            expect(pick(y)).toBe(pick(x));
            entries++;
          }
          if (x.exit === 'acceptance') {
            const t = snapshot(
              memoryView(poisonFrom(BASE, ev.sym, day, x.exitMin!), (day + 2) * DAYMS),
              ev.sym,
              day,
              st,
            );
            expect(J(('scen' in t ? t.scen! : [])[i])).toBe(J(x));
            accExits++;
          }
        }
      }
    }
    expect(entries).toBeGreaterThan(20);
    expect(accExits).toBeGreaterThan(3);
  }, 600_000);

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
    expect(() => v.openInterest('BTCUSDT', day * DAYMS, day * DAYMS + 1)).toThrow(ViewLeakError);
    // OI-Punkt zu S_d − 4 min wäre erst S_d + 1 min verfügbar: nicht enthalten
    expect(v.openInterest('BTCUSDT', day * DAYMS - 10 * MIN, day * DAYMS).map((p) => p.ts)).toEqual(
      [day * DAYMS - 10 * MIN, day * DAYMS - 5 * MIN].filter((t) =>
        BASE.series.get('BTCUSDT')!.oi!.some((p) => p.ts === t),
      ),
    );
    expect(() => v.at(day * DAYMS + 1)).toThrow(ViewLeakError);
    // die erlaubte Frage (bis asOf) geht
    expect(v.candles1m('BTCUSDT', (day - 1) * DAYMS, day * DAYMS).length).toBe(1440);
  });
});
