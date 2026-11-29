// Orderbuch (KONZEPT §13): Buchseite, Binärformat verlustfrei, Fenster/Eintritte, Minutenaggregat
// zeitgewichtet (gegen eine unabhängige Referenzrechnung), Minutengrenzen, Lücken, Prozessstart.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  ASK,
  BID,
  BookRecordError,
  BookSide,
  decodeBookBlock,
  decodeBookSnapshot,
  encodeBookBlock,
  encodeBookSnapshot,
  MinuteAggregator,
  packBook,
  unpackBook,
  WindowEmitter,
  WindowedBook,
  type BookMsg,
  type BookSnapshot,
  type Level,
  type MinuteRow,
  type Side,
} from '../src/index.ts';

const norm = (ls: Level[]) => [...ls].sort((a, b) => a.side - b.side || a.px - b.px);
const normMsg = (m: BookMsg) => ({ ...m, diffs: norm(m.diffs), entries: norm(m.entries) });

describe('BookSide', () => {
  it('verhält sich wie eine Map mit sortierter Iteration', () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.integer({ min: 0, max: 200 }), fc.integer({ min: 0, max: 5 })), {
          maxLength: 300,
        }),
        (ops) => {
          const s = new BookSide();
          const ref = new Map<number, number>();
          for (const [p, q] of ops) {
            const old = s.set(p, q);
            expect(old).toBe(ref.get(p) ?? 0);
            if (q === 0) ref.delete(p);
            else ref.set(p, q);
          }
          const keys = [...ref.keys()].sort((a, b) => a - b);
          expect(s.px).toEqual(keys);
          expect(s.q).toEqual(keys.map((k) => ref.get(k)));
          expect([...s.range(50, 120)].map(([p]) => p)).toEqual(
            keys.filter((k) => k >= 50 && k <= 120),
          );
          const n = s.retain(30, 150);
          expect(n).toBe(keys.filter((k) => k < 30 || k > 150).length);
          expect(s.px).toEqual(keys.filter((k) => k >= 30 && k <= 150));
        },
      ),
    );
  });
});

const level = (side: Side, px: number, q: number): Level => ({ side, px, q });

const arbLevel = fc.record({
  side: fc.constantFrom(BID, ASK) as fc.Arbitrary<Side>,
  px: fc.integer({ min: 0, max: 2_000_000_000 }).map((x) => x * 10),
  q: fc.integer({ min: 0, max: 2 ** 40 }),
});
const uniqLevels = fc.uniqueArray(arbLevel, {
  selector: (l) => `${l.side}|${l.px}`,
  maxLength: 30,
});

describe('Binärformat book_diff / book_snap', () => {
  it('Block: Rundreise verlustfrei (Zufallsfolgen, auch große Zahlen, Fenster, aux)', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            dT: fc.integer({ min: -5, max: 5000 }),
            du: fc.integer({ min: 0, max: 100_000 }),
            back: fc.integer({ min: 0, max: 3 }),
            diffs: uniqLevels,
            entries: uniqLevels,
            win: fc.option(
              fc.tuple(fc.integer({ min: 0, max: 2 ** 40 }), fc.integer({ min: 0, max: 10 ** 7 })),
            ),
            aux: fc.boolean(),
          }),
          { minLength: 1, maxLength: 20 },
        ),
        fc.integer({ min: 1_700_000_000_000, max: 1_900_000_000_000 }),
        fc.integer({ min: 1, max: 2 ** 50 }),
        (spec, T0, U0) => {
          let T = T0;
          let u = U0;
          const msgs: BookMsg[] = spec.map((x, i) => {
            T += i ? x.dT : 0;
            u += i ? x.du : 0;
            return {
              T,
              u,
              pu: Math.max(0, u - x.back - (i ? 0 : 1)),
              diffs: x.diffs,
              entries: x.entries,
              window: x.win ? { lo: x.win[0], hi: x.win[0] + x.win[1] } : null,
              aux: x.aux,
            };
          });
          const b = encodeBookBlock(msgs, 10);
          expect(decodeBookBlock(b)).toEqual(msgs.map(normMsg));
          expect(decodeBookBlock(unpackBook(packBook(b)))).toEqual(msgs.map(normMsg));
          expect(decodeBookBlock(unpackBook(packBook(b, false)))).toEqual(msgs.map(normMsg));
        },
      ),
      { numRuns: 200 },
    );
  });

  it('Preise außerhalb des Rasters: Schritt 1 statt Verlust', () => {
    const m: BookMsg = {
      T: 1,
      u: 5,
      pu: 4,
      diffs: [level(BID, 101, 3), level(ASK, 110, 0)],
      entries: [],
      window: null,
      aux: false,
    };
    expect(decodeBookBlock(encodeBookBlock([m], 10))).toEqual([m]);
  });

  it('Schnappschuss: Rundreise verlustfrei', () => {
    fc.assert(
      fc.property(uniqLevels, fc.integer({ min: 0, max: 2 ** 45 }), (levels, u) => {
        const s: BookSnapshot = {
          T: 1_795_990_000_123,
          u,
          window: { lo: 5_800_001, hi: 6_000_003 },
          coverage: { bidLo: 5_900_000, askHi: Number.MAX_SAFE_INTEGER },
          levels: levels.filter((l) => l.q > 0),
        };
        expect(decodeBookSnapshot(unpackBook(packBook(encodeBookSnapshot(s, 10))))).toEqual({
          ...s,
          levels: norm(s.levels),
        });
      }),
      { numRuns: 100 },
    );
  });

  it('lehnt beschädigte Daten ab', () => {
    const m: BookMsg = {
      T: 1,
      u: 5,
      pu: 4,
      diffs: [level(BID, 100, 3)],
      entries: [],
      window: null,
      aux: false,
    };
    const b = encodeBookBlock([m], 10);
    expect(() => decodeBookBlock(b.subarray(0, b.length - 1))).toThrow(BookRecordError);
    expect(() => decodeBookBlock(new Uint8Array([...b, 0]))).toThrow(/nach dem Ende/);
    expect(() => decodeBookBlock(new Uint8Array([9, ...b.subarray(1)]))).toThrow(/Version/);
    expect(() => unpackBook(new Uint8Array([7, 1, 2]))).toThrow(/Hülle/);
    expect(() => encodeBookBlock([])).toThrow(/leer/);
  });
});

/** volles Buch aus zwei Seiten + Emitter für Tests */
function fullBook(levels: Level[]) {
  const bids = new BookSide();
  const asks = new BookSide();
  for (const l of levels) (l.side === BID ? bids : asks).set(l.px, l.q);
  return { bids, asks };
}

describe('Fenster und Eintritte', () => {
  it('Diffs nur im Fenster; bei Bewegung treten Stufen mit aktueller Menge ein; das gefensterte Buch bleibt = volles Buch ∩ Fenster', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.array(
            fc.record({
              side: fc.constantFrom(BID, ASK) as fc.Arbitrary<Side>,
              off: fc.integer({ min: 1, max: 400 }),
              q: fc.integer({ min: 0, max: 9 }),
            }),
            { maxLength: 8 },
          ),
          { maxLength: 60 },
        ),
        fc.array(fc.integer({ min: -60, max: 60 }), { maxLength: 60 }),
        (steps, drifts) => {
          let mid = 10_000;
          const init: Level[] = [];
          for (let i = 1; i <= 300; i++) init.push(level(BID, mid - i, 1), level(ASK, mid + i, 1));
          const { bids, asks } = fullBook(init);
          const em = new WindowEmitter({ windowBp: 100, stepBp: 10 });
          const snap = em.start(bids, asks, 0, 1, { bidLo: 0, askHi: 1e9 });
          const shadow = new WindowedBook();
          shadow.load(snap);
          let u = 1;
          steps.forEach((chg, i) => {
            mid += drifts[i] ?? 0;
            // Seitenbereinigung um den neuen Mittelpreis (kein gekreuztes Buch)
            const changes: Level[] = [];
            for (const [p] of [...bids.range(mid, Infinity)]) changes.push(level(BID, p, 0));
            for (const [p] of [...asks.range(-Infinity, mid)]) changes.push(level(ASK, p, 0));
            changes.push(level(BID, mid - 1, 2), level(ASK, mid + 1, 2));
            for (const c of chg) {
              const px = c.side === BID ? mid - 1 - c.off : mid + 1 + c.off;
              if (!changes.some((x) => x.side === c.side && x.px === px))
                changes.push(level(c.side, px, c.q));
            }
            for (const c of changes) (c.side === BID ? bids : asks).set(c.px, c.q);
            const m = em.message(bids, asks, i + 1, ++u, u - 1, changes);
            shadow.apply(m);
            const w = shadow.window;
            const want = [
              ...[...bids.range(w.lo, w.hi)].map(([p, q]) => level(BID, p, q)),
              ...[...asks.range(w.lo, w.hi)].map(([p, q]) => level(ASK, p, q)),
            ];
            expect(shadow.levels()).toEqual(norm(want));
            expect(em.view.levels()).toEqual(shadow.levels());
          });
        },
      ),
      { numRuns: 150 },
    );
  });

  it('Diff außerhalb des Fensters wird abgewiesen (Rekonstruktion wäre falsch)', () => {
    const w = new WindowedBook();
    w.load({
      T: 0,
      u: 1,
      window: { lo: 90, hi: 110 },
      coverage: { bidLo: 0, askHi: 999 },
      levels: [],
    });
    expect(() =>
      w.apply({
        T: 1,
        u: 2,
        pu: 1,
        diffs: [level(BID, 80, 1)],
        entries: [],
        window: null,
        aux: false,
      }),
    ).toThrow(/außerhalb/);
  });
});

// ---- Minutenaggregat ----
const MIN = 60_000;
const M0 = 29_000_000 * MIN; // Minutengrenze

function snapAt(
  T: number,
  levels: Level[],
  win = { lo: 0, hi: 1_000_000 },
  cov = { bidLo: 0, askHi: 1_000_000 },
): BookSnapshot {
  return { T, u: T, window: win, coverage: cov, levels };
}
function msg(T: number, diffs: Level[], extra: Partial<BookMsg> = {}): BookMsg {
  return { T, u: T + 1, pu: T, diffs, entries: [], window: null, aux: false, ...extra };
}

function collect(rowPx: number) {
  const out = new Map<number, MinuteRow[]>();
  const a = new MinuteAggregator(rowPx, (rows, ts) => out.set(ts, rows));
  return { a, out };
}

describe('MinuteAggregator', () => {
  it('zeitgewichtet, Maximum, Ende, Zu-/Abnahmen, Minutengrenze', () => {
    const { a, out } = collect(100);
    a.reset(snapAt(M0 + 10_000, [level(BID, 1050, 4), level(ASK, 1210, 7)]));
    a.message(msg(M0 + 30_000, [level(BID, 1050, 10), level(BID, 1099, 1)])); // Zeile 10: 4 → 11
    a.message(msg(M0 + 50_000, [level(BID, 1050, 0)])); // 11 → 1
    a.message(msg(M0 + 70_000, [level(ASK, 1210, 2)])); // nächste Minute
    a.message(msg(M0 + 2 * MIN + 1, []));
    const r0 = out.get(M0)!;
    expect(r0).toEqual([
      // Zeile px 1000 (Gebote): 4 für 20 s, 11 für 20 s, 1 für 10 s → 80 000 + 220 000 + 10 000
      {
        ts: M0,
        side: BID,
        px: 1000,
        qms: 310_000,
        qMax: 11,
        qEnd: 1,
        inc: 7,
        dec: 10,
        coverMs: 50_000,
        complete: true,
      },
      {
        ts: M0,
        side: ASK,
        px: 1200,
        qms: 350_000,
        qMax: 7,
        qEnd: 7,
        inc: 0,
        dec: 0,
        coverMs: 50_000,
        complete: true,
      },
    ]);
    const r1 = out.get(M0 + MIN)!;
    expect(r1).toEqual([
      {
        ts: M0 + MIN,
        side: BID,
        px: 1000,
        qms: 60_000,
        qMax: 1,
        qEnd: 1,
        inc: 0,
        dec: 0,
        coverMs: 60_000,
        complete: true,
      },
      {
        ts: M0 + MIN,
        side: ASK,
        px: 1200,
        qms: 7 * 10_000 + 2 * 50_000,
        qMax: 7,
        qEnd: 2,
        inc: 0,
        dec: 5,
        coverMs: 60_000,
        complete: true,
      },
    ]);
  });

  it('Fensterbewegung und Eintritte zählen nicht als Zu-/Abnahme; complete nur ganz im Fenster/Coverage', () => {
    const { a, out } = collect(100);
    a.reset(
      snapAt(
        M0,
        [level(BID, 950, 5), level(BID, 1010, 3)],
        { lo: 900, hi: 1100 },
        { bidLo: 1000, askHi: 2000 },
      ),
    );
    // Fenster wandert nach oben: 950 fällt heraus, 1150 tritt ein
    a.message(
      msg(M0 + 30_000, [], { window: { lo: 1000, hi: 1200 }, entries: [level(ASK, 1150, 9)] }),
    );
    a.message(msg(M0 + MIN, []));
    const r = out.get(M0)!;
    const by = (side: number, px: number) => r.find((x) => x.side === side && x.px === px)!;
    expect(by(BID, 900)).toMatchObject({
      qms: 5 * 30_000,
      inc: 0,
      dec: 0,
      qEnd: 0,
      complete: false,
    });
    expect(by(BID, 1000)).toMatchObject({ qms: 3 * 60_000, inc: 0, dec: 0, complete: true });
    // Zeile 1100…1199 lag zu Beginn der Minute nicht ganz im Fenster [900, 1100] → nicht vollständig
    expect(by(ASK, 1100)).toMatchObject({
      qms: 9 * 30_000,
      inc: 0,
      dec: 0,
      qMax: 9,
      complete: false,
    });
  });

  it('Lücke: nur gültige Zeit zählt, qEnd null, Neusynchronisation ohne Zunahme', () => {
    const { a, out } = collect(100);
    a.reset(snapAt(M0, [level(BID, 1000, 2)]));
    a.invalidate(M0 + 20_000);
    a.reset(snapAt(M0 + 50_000, [level(BID, 1000, 6)]));
    a.message(msg(M0 + MIN + 5, []));
    expect(out.get(M0)).toEqual([
      {
        ts: M0,
        side: BID,
        px: 1000,
        qms: 2 * 20_000 + 6 * 10_000,
        qMax: 6,
        qEnd: 6,
        inc: 0,
        dec: 0,
        coverMs: 30_000,
        complete: true,
      },
    ]);
    const b = collect(100);
    b.a.reset(snapAt(M0, [level(BID, 1000, 2)]));
    b.a.invalidate(M0 + 59_000);
    b.a.message(msg(M0 + 3 * MIN, [])); // ohne gültiges Buch: ignoriert, Minuten ohne Daten
    expect(b.out.get(M0)![0]).toMatchObject({ qEnd: null, coverMs: 59_000 });
    expect(b.out.size).toBe(1);
  });

  it('Prozessstart: Rest der Minute zählt nicht (Teilminute des vorigen Prozesses bleibt allein)', () => {
    const { a, out } = collect(100);
    a.reset(snapAt(M0, [level(BID, 1000, 2)]));
    a.invalidate(M0 + 10_000); // Stopp des alten Prozesses
    a.processStart(M0 + 30_000);
    a.reset(snapAt(M0 + 30_000, [level(BID, 1000, 5)]));
    a.message(msg(M0 + 40_000, [level(BID, 1000, 1)]));
    a.message(msg(M0 + MIN + 30_000, []));
    expect(out.get(M0)).toEqual([
      {
        ts: M0,
        side: BID,
        px: 1000,
        qms: 20_000,
        qMax: 2,
        qEnd: null,
        inc: 0,
        dec: 0,
        coverMs: 10_000,
        complete: true,
      },
    ]);
    // ab der nächsten Minute normal
    a.message(msg(M0 + 2 * MIN, []));
    expect(out.get(M0 + MIN)![0]).toMatchObject({ qms: 60_000, coverMs: 60_000, qEnd: 1 });
    // neuer Prozess allein: in der Startminute keine Ausgabe
    const b = collect(100);
    b.a.processStart(M0 + 30_000);
    b.a.reset(snapAt(M0 + 30_000, [level(BID, 1000, 5)]));
    b.a.message(msg(M0 + MIN + 1, []));
    expect(b.out.has(M0)).toBe(false);
  });

  it('flush gibt die Teilminute aus (Beenden)', () => {
    const { a, out } = collect(100);
    a.reset(snapAt(M0 + 1000, [level(ASK, 1500, 3)]));
    a.message(msg(M0 + 21_000, [level(ASK, 1500, 4)]));
    a.invalidate(M0 + 31_000);
    a.flush();
    expect(out.get(M0)).toEqual([
      {
        ts: M0,
        side: ASK,
        px: 1500,
        qms: 3 * 20_000 + 4 * 10_000,
        qMax: 4,
        qEnd: null,
        inc: 1,
        dec: 0,
        coverMs: 30_000,
        complete: true,
      },
    ]);
  });

  it('entspricht einer unabhängigen Referenzrechnung (Zufallsfolgen über mehrere Minuten)', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            dt: fc.integer({ min: 0, max: 25_000 }),
            kind: fc.constantFrom('m', 'm', 'm', 'm', 'gap', 'win'),
            lv: fc.array(
              fc.record({
                side: fc.constantFrom(BID, ASK) as fc.Arbitrary<Side>,
                px: fc.integer({ min: 0, max: 30 }).map((x) => 1000 + x * 25),
                q: fc.integer({ min: 0, max: 6 }),
              }),
              { maxLength: 5 },
            ),
          }),
          { maxLength: 80 },
        ),
        (steps) => {
          const rowPx = 100;
          const { a, out } = collect(rowPx);
          // Referenz: Liste (t, Zustand) und Ereignisse; integriert je Minute über Stückweise-konstant
          let t = M0 + 7_000;
          const state = new Map<string, number>();
          let win = { lo: 900, hi: 1900 };
          let valid = true;
          type Seg = { from: number; q: Map<string, number> };
          const segs: { t: number; valid: boolean; q: Map<string, number> }[] = [];
          const changes: { t: number; key: string; d: number; real: boolean }[] = [];
          const rowOf = (side: number, px: number) => `${side}|${Math.floor(px / rowPx) * rowPx}`;
          const rowsNow = () => {
            const m = new Map<string, number>();
            for (const [k, q] of state) {
              const [s, p] = k.split('|').map(Number);
              const r = rowOf(s!, p!);
              m.set(r, (m.get(r) ?? 0) + q);
            }
            return m;
          };
          a.reset(snapAt(t, [], win));
          segs.push({ t, valid, q: rowsNow() });
          let u = 10;
          for (const s of steps) {
            t += s.dt;
            if (s.kind === 'gap') {
              if (valid) {
                a.invalidate(t);
                valid = false;
                for (const [k] of state) state.delete(k);
              } else {
                const lv = s.lv.filter((l) => l.q > 0 && l.px >= win.lo && l.px <= win.hi);
                const uniq = new Map(lv.map((l) => [`${l.side}|${l.px}`, l]));
                a.reset(snapAt(t, [...uniq.values()], win));
                for (const [k, l] of uniq) state.set(k, l.q);
                valid = true;
              }
              segs.push({ t, valid, q: rowsNow() });
              continue;
            }
            if (!valid) continue;
            const m: BookMsg = {
              T: t,
              u: ++u,
              pu: u - 1,
              diffs: [],
              entries: [],
              window: null,
              aux: false,
            };
            const seen = new Set<string>();
            for (const l of s.lv) {
              const k = `${l.side}|${l.px}`;
              if (seen.has(k) || l.px < win.lo || l.px > win.hi) continue;
              seen.add(k);
              m.diffs.push(l);
              const old = state.get(k) ?? 0;
              if (l.q) state.set(k, l.q);
              else state.delete(k);
              if (l.q !== old)
                changes.push({ t, key: rowOf(l.side, l.px), d: l.q - old, real: true });
            }
            if (s.kind === 'win') {
              win = { lo: win.lo + 50, hi: win.hi + 50 };
              m.window = win;
              for (const [k] of [...state]) {
                const px = Number(k.split('|')[1]);
                if (px < win.lo || px > win.hi) state.delete(k);
              }
            }
            a.message(m);
            segs.push({ t, valid, q: rowsNow() });
          }
          if (valid) a.invalidate(t);
          a.flush();
          // Referenz je Minute
          const minutes = new Set<number>();
          for (const sg of segs) minutes.add(sg.t - (sg.t % MIN));
          const endT = t;
          const expected = new Map<
            number,
            Map<
              string,
              {
                qms: number;
                max: number;
                inc: number;
                dec: number;
                end: number | null;
                cover: number;
              }
            >
          >();
          for (const M of minutes) {
            const res = new Map<
              string,
              {
                qms: number;
                max: number;
                inc: number;
                dec: number;
                end: number | null;
                cover: number;
              }
            >();
            let cover = 0;
            for (let i = 0; i < segs.length; i++) {
              const sg = segs[i]!;
              const next = i + 1 < segs.length ? segs[i + 1]!.t : endT;
              const lo = Math.max(sg.t, M);
              const hi = Math.min(next, M + MIN);
              if (!sg.valid) continue;
              const touches = (sg.t >= M && sg.t < M + MIN) || lo < hi;
              if (!touches) continue;
              if (hi > lo) cover += hi - lo;
              for (const [r, q] of sg.q) {
                const e = res.get(r) ?? { qms: 0, max: 0, inc: 0, dec: 0, end: null, cover: 0 };
                e.qms += q * Math.max(0, hi - lo);
                if (q > e.max) e.max = q;
                res.set(r, e);
              }
            }
            for (const c of changes)
              if (c.t >= M && c.t < M + MIN) {
                const e = res.get(c.key) ?? { qms: 0, max: 0, inc: 0, dec: 0, end: null, cover: 0 };
                if (c.d > 0) e.inc += c.d;
                else e.dec -= c.d;
                res.set(c.key, e);
              }
            for (const e of res.values()) e.cover = cover;
            if (cover > 0) expected.set(M, res);
          }
          // Vergleich
          for (const [M, res] of expected) {
            const got = out.get(M) ?? [];
            const want = [...res.entries()].filter(([, e]) => e.qms || e.max || e.inc || e.dec);
            expect(got.length, `Minute ${M}`).toBe(want.length);
            for (const [k, e] of want) {
              const [s, p] = k.split('|').map(Number);
              const g = got.find((x) => x.side === s && x.px === p)!;
              expect(g, k).toBeDefined();
              expect({ qms: g.qms, max: g.qMax, inc: g.inc, dec: g.dec, cover: g.coverMs }).toEqual(
                { qms: e.qms, max: e.max, inc: e.inc, dec: e.dec, cover: e.cover },
              );
            }
          }
          for (const M of out.keys()) expect(expected.has(M), `unerwartete Minute ${M}`).toBe(true);
          void (null as unknown as Seg);
        },
      ),
      { numRuns: 300 },
    );
  });
});
