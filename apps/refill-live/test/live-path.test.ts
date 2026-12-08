// Pfad-Gleichheit Live ↔ Nachrechnung (Konzept §10 T1/T3/T4, unit-Fassung auf künstlichen Daten): derselbe Tag über
// den unveränderten Batch-Code und über Detector → DayPipeline mit zufälliger Schreib-Stückelung, späten REST-Proben
// (Rückschau), DB-Ausfall mit Schub, Nachholen in kleinen Stücken, Neustart mitten im Tag, Tageswechsel, verspätetem
// Trade. Erwartung: Episoden, Stichproben, Stunden und Lücken bytegleich – außer in den dokumentierten Fällen (späte
// abweichende Probe, Probe außerhalb der Rückschau, verspäteter Trade), dort nur im betroffenen Zeitraum.
import { describe, expect, it } from 'vitest';
import { FLAG } from '@orderflow/core/refill';
import { EPISODE_COLS } from '../../refill/src/rows.ts';
import { batchDay, hoursFrom, liveDays } from './harness.ts';
import { synth } from './synth.ts';

const D = '2026-12-03';
const D0 = Date.parse(`${D}T00:00:00Z`);
const MIN = 60_000;

describe('Live-Pfad = Nachrechnung', () => {
  const s1 = synth({
    seed: 11,
    from: D0 - 40 * MIN,
    to: D0 + 75 * MIN,
    restMismatchAt: [D0 + 20 * MIN],
    bookGapAt: [D0 + 33 * MIN],
    windowMismatchAt: [D0 + 47 * MIN],
    tradeJumpAt: [D0 + 52 * MIN],
  });

  it('künstlicher Tag: Episoden, Stichproben, Stunden, Lücken bytegleich bei verschiedener Stückelung', async () => {
    const b = await batchDay(s1, D);
    expect(b.episodes.length).toBeGreaterThan(100);
    expect(b.r.book.restMismatches).toBeGreaterThan(0);
    expect(b.r.book.badRanges.length).toBeGreaterThan(0);
    expect(b.episodes.some((l) => Number(l.split('\t').at(-2)) & FLAG.GAP_TRADES)).toBe(true);
    const variants = [
      { seed: 1, vis: { restDelayMs: [0, 0] as [number, number] } },
      {
        seed: 2,
        vis: { writeTickMs: 250, restDelayMs: [0, 0] as [number, number], maxDiffsPerPoll: 1 },
      },
      {
        seed: 3,
        vis: {
          writeTickMs: 3_000,
          restDelayMs: [0, 0] as [number, number],
          outages: [{ from: D0 + 10 * MIN, to: D0 + 14 * MIN }],
        },
      },
      { seed: 4, vis: { restDelayMs: [0, 0] as [number, number] }, tradeLag: () => 1_900 },
    ];
    for (const v of variants) {
      const { days } = await liveDays(s1, D, v);
      const l = days.get(D)!;
      expect(l, `Variante ${v.seed}`).toBeDefined();
      expect(l.episodes).toEqual(b.episodes);
      expect(l.probes).toEqual(b.probes);
      expect(l.hours).toEqual(b.hours);
      expect(l.gaps).toEqual(b.gaps);
      // window_mismatch wird erst beim Schließen sichtbar: Engine bekommt sie nachträglich, Widerruf gleicht aus
      expect(l.r.live.lateGaps).toBeGreaterThan(0);
      expect(l.r.revocations.some((r) => r.reason === 'window_mismatch')).toBe(true);
    }
  }, 120_000);

  it('späte, bestandene REST-Proben werden in der Rückschau an Position L ausgewertet (gleiches Ergebnis)', async () => {
    const s = synth({ seed: 12, from: D0 - 40 * MIN, to: D0 + 50 * MIN, restEveryMs: 60_000 });
    const b = await batchDay(s, D);
    const { days } = await liveDays(s, D, {
      seed: 5,
      vis: { restLateFrac: 1, restLateMs: [2_000, 100_000] },
    });
    const l = days.get(D)!;
    expect(l.r.live.lateRestChecked).toBeGreaterThan(20);
    expect(l.r.live.probeLate).toBe(0);
    expect(l.r.book.restChecked).toBe(b.r.book.restChecked);
    expect(l.episodes).toEqual(b.episodes);
    expect(l.probes).toEqual(b.probes);
    expect(l.hours).toEqual(b.hours);
    expect(l.gaps).toEqual(b.gaps);
  }, 60_000);

  it('späte, abweichende REST-Probe: Lücke bis jetzt (live), Abweichungen nur im gekennzeichneten Zeitraum', async () => {
    const s = synth({
      seed: 13,
      from: D0 - 40 * MIN,
      to: D0 + 40 * MIN,
      restEveryMs: 300_000,
      restMismatchAt: [D0 + 10 * MIN],
    });
    const b = await batchDay(s, D);
    const { days } = await liveDays(s, D, {
      seed: 6,
      vis: { restLateFrac: 1, restLateMs: [20_000, 21_000] },
    });
    const l = days.get(D)!;
    expect(l.r.live.lateRestMismatches).toBe(1);
    const bad = l.r.badRanges.find((r) => r.reason === 'rest_mismatch')!;
    const bb = b.r.badRanges.find((r) => r.reason === 'rest_mismatch')!;
    expect(bad.from).toBe(bb.from);
    expect(bad.to).toBeGreaterThan(bb.to);
    const t0 = (x: string) => Date.parse(x.split('\t')[1]!.replace(' ', 'T').replace('+00', 'Z'));
    const outside = (x: string) => t0(x) < bad.from - 120_000 || t0(x) > bad.to + 120_000;
    expect(l.episodes.filter(outside)).toEqual(b.episodes.filter(outside));
    // innerhalb: alle live-Zeilen gekennzeichnet (keine falsche Anzeige)
    for (const x of l.episodes)
      if (t0(x) >= bad.from && t0(x) <= bad.to)
        expect(Number(x.split('\t').at(-2)) & FLAG.GAP_BOOK).toBeTruthy();
  }, 60_000);

  it('Probe außerhalb der Rückschau: Lücke probe_late statt Auswertung', async () => {
    const s = synth({ seed: 14, from: D0 - 40 * MIN, to: D0 + 30 * MIN, restEveryMs: 600_000 });
    const { days } = await liveDays(s, D, {
      seed: 7,
      lookbackMs: 10_000,
      vis: { restLateFrac: 1, restLateMs: [40_000, 41_000] },
    });
    const l = days.get(D)!;
    expect(l.r.live.probeLate).toBeGreaterThan(0);
    expect(l.r.revocations.some((r) => r.reason === 'probe_late')).toBe(true);
  }, 60_000);

  it('Neustart mitten im Tag (Nachholen ab liveTo − 35 min): ab liveTo bytegleich', async () => {
    const liveTo = D0 + 55 * MIN + 1_234;
    const s = synth({
      seed: 15,
      from: D0 - 40 * MIN,
      to: D0 + 100 * MIN,
      bookGapAt: [D0 + 70 * MIN],
    });
    const b = await batchDay(s, D, liveTo);
    for (const seed of [8, 9]) {
      const { days } = await liveDays(s, D, {
        seed,
        liveTo,
        vis: { maxDiffsPerPoll: seed === 9 ? 5 : 0 },
      });
      const l = days.get(D)!;
      expect(l.episodes.length).toBeGreaterThan(20);
      expect(l.episodes).toEqual(b.episodes);
      expect(l.probes).toEqual(b.probes);
      expect(hoursFrom(l.hours, liveTo, D0)).toEqual(hoursFrom(b.hours, liveTo, D0));
    }
  }, 60_000);

  it('Tageswechsel: zweiter Strang ab D + 1 − 35 min aus dem Ring, beide Tage = Nachrechnung', async () => {
    const D1 = D0 + 86_400_000;
    const day1 = '2026-12-04';
    const liveTo = D1 - 50 * MIN;
    const s = synth({ seed: 16, from: D1 - 90 * MIN, to: D1 + 25 * MIN });
    const b0 = await batchDay(s, D, liveTo);
    const b1 = await batchDay(s, day1);
    for (const ring of [15 * MIN, 30_000]) {
      const { days, det } = await liveDays(s, D, {
        seed: 10,
        liveTo,
        lastDay: day1,
        bookRingMs: ring,
      });
      expect(days.get(D)!.episodes).toEqual(b0.episodes);
      expect(days.get(day1)!.episodes).toEqual(b1.episodes);
      expect(days.get(day1)!.probes).toEqual(b1.probes);
      expect(days.get(day1)!.hours).toEqual(b1.hours);
      // kurzer Ring: Nachlesen aus der Quelle
      expect(det.stats.historyReads > 0).toBe(ring < MIN);
    }
  }, 60_000);

  it('Determinismus: zwei Läufe mit gleicher Saat liefern dieselben Zeilen in derselben Reihenfolge', async () => {
    const s = synth({ seed: 17, from: D0 - 40 * MIN, to: D0 + 20 * MIN });
    const a = await liveDays(s, D, { seed: 3, vis: { restLateFrac: 0.5 } });
    const c = await liveDays(s, D, { seed: 3, vis: { restLateFrac: 0.5 } });
    expect(a.days.get(D)!.episodes).toEqual(c.days.get(D)!.episodes);
    expect(a.days.get(D)!.r).toEqual(c.days.get(D)!.r);
  }, 60_000);

  it('verspätete Trades (Spool stockt, Lebenszeichen sagte „gesund"): verworfen, Lücke late ±30 s, sonst gleich', async () => {
    const s = synth({ seed: 18, from: D0 - 40 * MIN, to: D0 + 30 * MIN });
    const b = await batchDay(s, D);
    const stall = (t: { T: number }) => t.T >= D0 + 10 * MIN && t.T < D0 + 10 * MIN + 5_000;
    const { days } = await liveDays(s, D, {
      seed: 11,
      trustBook: true,
      tradeLag: (t) => (stall(t) ? 20_000 : 300),
    });
    const l = days.get(D)!;
    expect(l.r.live.lateTrades).toBeGreaterThan(0);
    const late = l.r.revocations.filter((r) => r.reason === 'late');
    expect(late.length).toBe(l.r.live.lateTrades);
    const lo = Math.min(...late.map((r) => r.from));
    const hi = Math.max(...late.map((r) => r.to));
    const t0 = (x: string) => Date.parse(x.split('\t')[1]!.replace(' ', 'T').replace('+00', 'Z'));
    // vorher bytegleich; danach gleich bis auf g_small_between/prev_stored_dt_ms (die verworfenen Trades fehlen im
    // 30-min-Rückblick kleiner Episoden derselben Stufe)
    const before = (x: string) => t0(x) < lo - 2 * MIN;
    expect(l.episodes.filter(before)).toEqual(b.episodes.filter(before));
    const after = (x: string) => t0(x) > hi + 2 * MIN;
    const strip = (x: string) => {
      const c = x.split('\t');
      c.splice(EPISODE_COLS.indexOf('g_small_between'), 2);
      return c.join('\t');
    };
    expect(l.episodes.filter(after).map(strip)).toEqual(b.episodes.filter(after).map(strip));
    // im Zeitraum: keine ungekennzeichnete Zeile
    for (const x of l.episodes)
      if (t0(x) >= lo + 30_000 && t0(x) <= hi - 30_000)
        expect(Number(x.split('\t').at(-2)) & FLAG.GAP_DETECTOR).toBeTruthy();
  }, 60_000);
});
