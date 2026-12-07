// Ganze Kette eines Symbols ohne Netz und DB: synthetischer Markt → BookSync → Fenster → Blöcke,
// Schnappschüsse, Minuten, Lücken. Danach aus den „gespeicherten" Ausgaben nachrechnen (replay):
// book_1m exakt gleich, jeder periodische Schnappschuss exakt rekonstruierbar, keine unentdeckte
// Sequenzlücke; dazu Neustart, Rohdaten-Pause und verworfene Rohdaten.
import {
  decodeBookBlock,
  decodeBookSnapshot,
  getSymbol,
  unpackBook,
  type BookMsg,
  type BookSnapshot,
  type MinuteRow,
} from '@orderflow/core';
import { describe, expect, it } from 'vitest';
import { replay, reconstructAt, type ReplayGap, type ReplaySnap } from '../src/replay.ts';
import {
  SymbolBook,
  type BookSink,
  type DiffBlockRow,
  type GapStream,
  type SnapRow,
} from '../src/symbolbook.ts';
import { Market } from './sim.ts';

const BTC = getSymbol('BTCUSDT');

class Capture implements BookSink {
  blocks: BookMsg[][] = [];
  snaps: ReplaySnap[] = [];
  minutes = new Map<number, MinuteRow[]>();
  gaps: (ReplayGap & { closed: boolean })[] = [];
  diffBlock(b: DiffBlockRow): void {
    const msgs = decodeBookBlock(unpackBook(b.data));
    expect(msgs.length).toBe(b.nMsg);
    expect(msgs[0]!.u).toBe(b.uFirst);
    this.blocks.push(msgs);
  }
  snapshot(s: SnapRow): void {
    const snap = decodeBookSnapshot(unpackBook(s.data));
    expect(snap).toEqual({
      ...s.snap,
      levels: [...s.snap.levels].sort((a, b) => a.side - b.side || a.px - b.px),
    });
    this.snaps.push({ kind: s.kind, snap });
  }
  minuteRows(_sym: number, ts: number, rows: MinuteRow[]): void {
    expect(this.minutes.has(ts), `Minute ${ts} doppelt`).toBe(false);
    this.minutes.set(ts, rows);
  }
  gapOpen(
    _sym: number,
    stream: GapStream,
    from: number,
    reason: string,
    detail?: Record<string, unknown>,
  ): void {
    if (this.gaps.some((g) => g.stream === stream && g.from === from)) return;
    const lu = detail?.lastU;
    this.gaps.push({
      stream,
      from,
      to: null,
      reason,
      lastU: typeof lu === 'number' ? lu : null,
      closed: false,
    });
  }
  gapClose(_sym: number, stream: GapStream, from: number, to: number): void {
    const g = this.gaps.find((x) => x.stream === stream && x.from === from);
    if (!g) {
      this.gaps.push({ stream, from, to, reason: 'unknown', lastU: null, closed: true });
      return;
    }
    g.to ??= to;
    g.closed = true;
  }
}

function newBook(
  sink: BookSink,
  req: (r: string) => void,
  diffEnabled = true,
  over: { windowBp?: number; stepBp?: number; keepBp?: number } = {},
) {
  return new SymbolBook(
    {
      spec: BTC,
      windowBp: 100,
      stepBp: 10,
      keepBp: 500,
      rowPx: 100,
      blockMs: 10_000,
      snapshotMs: 60_000,
      diffEnabled,
      ...over,
    },
    sink,
    req,
  );
}

interface Driver {
  mkt: Market;
  book: SymbolBook;
  pendingSnap: { at: number; s: ReturnType<Market['snapshot']> } | null;
  pendingCheck: { at: number; s: ReturnType<Market['snapshot']> } | null;
  n: number;
  views: { t: number; snap: BookSnapshot }[];
}

/** n Ereignisse einspeisen; Schnappschüsse kommen mit Verzögerung (Ereignisse), wie bei REST. */
function drive(
  d: Driver,
  events: number,
  o: { gapAt?: number[]; dupEvery?: number; checkEvery?: number; driftEvery?: number } = {},
) {
  for (let i = 0; i < events; i++) {
    d.n++;
    const drift =
      o.driftEvery && d.n % o.driftEvery === 0 ? (d.n % (3 * o.driftEvery) === 0 ? -150 : 120) : 0;
    const ev = d.mkt.next(100, drift);
    if (o.gapAt?.includes(d.n)) continue; // verlorene Nachricht
    d.book.sync.event(ev);
    if (o.dupEvery && d.n % o.dupEvery === 0) d.book.sync.event(ev); // zweite Verbindung
    if (d.pendingSnap && d.n >= d.pendingSnap.at) {
      const s = d.pendingSnap.s;
      d.pendingSnap = null;
      d.book.snapshot(s);
    }
    if (d.pendingCheck && d.n >= d.pendingCheck.at) {
      const s = d.pendingCheck.s;
      d.pendingCheck = null;
      d.book.sync.check(s);
    }
    if (o.checkEvery && d.n % o.checkEvery === 0 && d.book.sync.state === 'synced')
      d.pendingCheck = { at: d.n + 2, s: d.mkt.snapshot(300) };
    if (d.n % 997 === 0 && d.book.sync.state === 'synced')
      d.views.push({
        t: d.book.sync.lastT,
        snap: d.book.emitter.view.snapshot(
          d.book.sync.lastT,
          d.book.sync.lastU,
          d.book.sync.coverage,
        ),
      });
  }
}

function setup(
  seed: number,
  sink: Capture,
  diffEnabled = true,
  mkt?: Market,
  over: Parameters<typeof newBook>[3] = {},
): Driver {
  const d: Driver = {
    mkt: mkt ?? new Market(seed),
    book: null as unknown as SymbolBook,
    pendingSnap: null,
    pendingCheck: null,
    n: 0,
    views: [],
  };
  d.book = newBook(
    sink,
    () => {
      d.pendingSnap = { at: d.n + 3, s: d.mkt.snapshot(300) };
    },
    diffEnabled,
    over,
  );
  return d;
}

function compareMinutes(
  cap: Capture,
  ours: Map<number, MinuteRow[]>,
  skip: (ts: number) => boolean = () => false,
) {
  let compared = 0;
  for (const ts of new Set([...cap.minutes.keys(), ...ours.keys()])) {
    if (skip(ts)) continue;
    expect(ours.get(ts) ?? [], `Minute ${new Date(ts).toISOString()}`).toEqual(
      cap.minutes.get(ts) ?? [],
    );
    compared++;
  }
  return compared;
}

describe('Speicherband in einer Dauer-Randphase (Rand-Prüfungen alle 25 s)', () => {
  it('check-Schnappschüsse verdrängen periodic: der Prune läuft trotzdem alle 60 s, die Daten bleiben exakt', () => {
    const cap = new Capture();
    // kleines Fenster/Speicherband, damit der Prune im synthetischen Markt (±2 000 Ticks) greift
    const d = setup(5, cap, true, undefined, { windowBp: 10, stepBp: 2, keepBp: 20 });
    d.book.start(null);
    d.book.sync.connected();
    drive(d, 6000, { checkEvery: 250, driftEvery: 53 }); // 10 min, Prüfung alle 25 s, Preis wandert
    d.book.stop('stop');
    const kinds = cap.snaps.map((s) => s.kind);
    const checks = kinds.filter((k) => k === 'check').length;
    const periodic = kinds.filter((k) => k === 'periodic').length;
    expect(checks).toBeGreaterThanOrEqual(15); // Dauer-Randphase: fast jede Prüfung erweitert den Bereich
    expect(periodic).toBeLessThanOrEqual(3); // … und verdrängt die periodischen Schnappschüsse
    // früher: Prune nur bei periodic (≤ 3×); jetzt alle 60 s vor dem nächsten Schnappschuss
    expect(d.book.stats.prunes).toBeGreaterThanOrEqual(8);
    expect(d.book.sync.stats.prunedLevels).toBeGreaterThan(0);
    // Bereich höchstens Speicherband ± eine Prüfung: nie unbegrenzt gewachsen
    const mid = d.book.emitter.center;
    const half = Math.floor((mid * 20) / 10_000);
    const c = d.book.sync.coverage;
    expect(c.askHi - c.bidLo).toBeLessThanOrEqual(4 * half);
    // gespeicherte Daten exakt: jeder Schnappschuss und jede REST-Probe aus den Rohdaten rekonstruierbar,
    // book_1m gleich, keine unentdeckte Lücke, kein Fensterstrom-Fehler
    const ours = new Map<number, MinuteRow[]>();
    const r = replay(cap.snaps, cap.blocks, cap.gaps, 100, (ts, rows) => ours.set(ts, rows));
    expect(r.undetectedGaps).toEqual([]);
    expect(r.snapshotMismatches).toEqual([]);
    expect(r.restMismatches).toEqual([]);
    expect(r.restChecked).toBeGreaterThanOrEqual(15);
    expect(d.book.stats.viewErrors).toBe(0);
    expect(d.book.sync.stats.checksFailed).toBe(0);
    expect(compareMinutes(cap, ours)).toBeGreaterThan(5);
  });
});

describe('Kette Synchronisation → Rohdaten → Minuten; Nachrechnen aus den Rohdaten', () => {
  it('book_1m exakt nachrechenbar; Schnappschuss-Probe; Selbstprüfungen bestehen; Lücke wird vermerkt und neu synchronisiert', () => {
    const cap = new Capture();
    const d = setup(7, cap);
    d.book.start(null);
    d.book.sync.connected();
    drive(d, 9000, { gapAt: [4000], dupEvery: 7, checkEvery: 1500, driftEvery: 211 });
    d.book.stop('stop');
    const st = d.book.sync.stats;
    expect(st.gaps).toBe(1);
    expect(st.resyncs).toBe(1);
    expect(st.duplicates).toBeGreaterThan(1000);
    expect(st.checksPassed).toBeGreaterThanOrEqual(4);
    expect(st.checksFailed).toBe(0);
    expect(d.book.stats.windowMoves).toBeGreaterThanOrEqual(2);
    expect(d.book.stats.entries).toBeGreaterThan(0);
    expect(cap.gaps.filter((g) => g.stream === 'book').map((g) => g.reason)).toEqual([
      'sequence_gap',
      'stop',
    ]);
    expect(cap.gaps[0]!.closed).toBe(true);
    expect(cap.snaps.map((s) => s.kind).filter((k) => k !== 'periodic')).toEqual(
      expect.arrayContaining(['start', 'sync']),
    );
    const ours = new Map<number, MinuteRow[]>();
    const r = replay(cap.snaps, cap.blocks, cap.gaps, 100, (ts, rows) => ours.set(ts, rows));
    expect(r.undetectedGaps).toEqual([]);
    expect(r.snapshotMismatches).toEqual([]);
    expect(r.snapshotsChecked).toBeGreaterThan(10);
    expect(r.orphanMsgs).toBe(0);
    // unabhängige Probe: Rekonstruktion bei u = L = REST-Stand der Börse (wahres Buch) ∩ Fenster ∩ Bereich
    expect(r.restChecked).toBeGreaterThanOrEqual(4);
    expect(r.restLevelsCompared).toBeGreaterThan(500);
    expect(r.restMismatches).toEqual([]);
    expect(d.book.stats.viewErrors).toBe(0);
    expect(r.msgs).toBe(st.applied - 2); // die beiden ersten Ereignisse stecken im Schnappschuss
    expect(compareMinutes(cap, ours)).toBeGreaterThan(10);
    // Rekonstruktion zu beliebigen Zeitpunkten = Live-Fenster zu diesem Zeitpunkt
    const all = cap.blocks.flat();
    for (const v of d.views) {
      const s = [...cap.snaps].reverse().find((x) => x.snap.T <= v.t && x.snap.u <= v.snap.u)!;
      const rec = reconstructAt(s.snap, all, v.t);
      expect(rec.levels).toEqual(v.snap.levels);
      expect(rec.window).toEqual(v.snap.window);
    }
    // lokales Buch = wahres Buch im vollständig bekannten Bereich (vor dem Stopp)
  });

  it('lokales Buch stimmt im vollständig bekannten Bereich exakt mit dem wahren Buch überein', () => {
    const cap = new Capture();
    const d = setup(11, cap);
    d.book.start(null);
    d.book.sync.connected();
    drive(d, 5000, { checkEvery: 700, driftEvery: 97 });
    const { bidLo, askHi } = d.book.sync.coverage;
    const ours = (m: { px: number[]; q: number[] }, keep: (p: number) => boolean) =>
      m.px.map((p, i) => [p, m.q[i]]).filter(([p]) => keep(p!));
    const truth = (m: Map<number, number>, keep: (p: number) => boolean) =>
      [...m].filter(([p]) => keep(p)).sort((a, b) => a[0] - b[0]);
    expect(ours(d.book.sync.bids, (p) => p >= bidLo)).toEqual(truth(d.mkt.bids, (p) => p >= bidLo));
    expect(ours(d.book.sync.asks, (p) => p <= askHi)).toEqual(truth(d.mkt.asks, (p) => p <= askHi));
    // der Bereich ist durch die Ergänzungen der Selbstprüfungen gewachsen (REST-Tiefe 300 Stufen)
    expect(d.book.sync.stats.learnedLevels).toBeGreaterThan(0);
  });

  it('Neustart: Teilminute des alten Prozesses bleibt, Rest der Startminute unterdrückt – Nachrechnen über beide Läufe exakt', () => {
    const cap = new Capture();
    const a = setup(5, cap);
    a.book.start(null);
    a.book.sync.connected();
    drive(a, 2350, { driftEvery: 150 });
    a.book.stop('stop');
    const gap = cap.gaps.find((g) => g.reason === 'stop')!;
    // Prozess B: gleicher Markt, 13 s später (dieselbe Minute), offene Lücke aus der DB übernommen
    for (let i = 0; i < 130; i++) a.mkt.next(100);
    const b = setup(5, cap, true, a.mkt);
    b.book.start(gap.from);
    b.book.sync.connected();
    drive(b, 2400, { driftEvery: 150 });
    b.book.stop('stop');
    expect(gap.closed).toBe(true);
    expect(cap.snaps.filter((s) => s.kind === 'start')).toHaveLength(2);
    const ours = new Map<number, MinuteRow[]>();
    const r = replay(cap.snaps, cap.blocks, cap.gaps, 100, (ts, rows) => ours.set(ts, rows));
    expect(r.undetectedGaps).toEqual([]);
    expect(r.snapshotMismatches).toEqual([]);
    expect(compareMinutes(cap, ours)).toBeGreaterThan(5);
    const stopMinute = gap.from - (gap.from % 60_000);
    expect(cap.minutes.get(stopMinute)![0]!.coverMs).toBeLessThan(60_000);
  });

  it('Rohdaten angehalten (Notbremse) bzw. verworfen (Rückstau): diff-Lücke, Wiederaufsetz-Schnappschuss; book_1m läuft durch', () => {
    const cap = new Capture();
    const d = setup(9, cap);
    d.book.start(null);
    d.book.sync.connected();
    drive(d, 1500);
    d.book.setDiffPaused(true, 'disk_low');
    const blocksAtPause = cap.blocks.length;
    drive(d, 1000);
    expect(cap.blocks.length).toBe(blocksAtPause);
    d.book.setDiffPaused(false, 'disk_low');
    drive(d, 1200);
    d.book.diffDropped(d.book.sync.lastT - 5000, 'backlog');
    drive(d, 1500);
    d.book.stop('stop');
    const diffGaps = cap.gaps.filter((g) => g.stream === 'diff');
    expect(diffGaps.map((g) => [g.reason, g.closed])).toEqual([
      ['disk_low', true],
      ['backlog', true],
    ]);
    expect(cap.snaps.filter((s) => s.kind === 'resume')).toHaveLength(2);
    // Minuten liefen ohne Unterbrechung weiter (nicht von Rohdaten abhängig)
    const mins = [...cap.minutes.keys()].sort((x, y) => x - y);
    for (let i = 1; i < mins.length; i++) expect(mins[i]! - mins[i - 1]!).toBe(60_000);
    const ours = new Map<number, MinuteRow[]>();
    const r = replay(cap.snaps, cap.blocks, cap.gaps, 100, (ts, rows) => ours.set(ts, rows));
    expect(r.undetectedGaps).toEqual([]);
    expect(r.snapshotMismatches).toEqual([]);
    const touches = (ts: number) =>
      diffGaps.some((g) => g.from < ts + 60_000 && (g.to ?? Infinity) >= ts);
    expect(compareMinutes(cap, ours, touches)).toBeGreaterThan(3);
  });

  it('absichtlicher Emitter-Fehler (verlorene Fenster-Änderung) wird live erkannt und vom unabhängigen REST-Vergleich aufgedeckt', () => {
    const cap = new Capture();
    const d = setup(13, cap);
    d.book.start(null);
    d.book.sync.connected();
    drive(d, 1210); // danach direkt nach einem periodischen Schnappschuss
    // Fehler: die nächste Nachricht verliert die mittelpreisnächste Fenster-Änderung
    const em = d.book.emitter;
    const orig = em.message.bind(em);
    let dropped: { side: number; px: number } | null = null;
    em.message = (bids, asks, T, u, pu, changes) => {
      if (dropped === null && changes.length > 0) {
        const mid = em.center;
        const inWin = changes.filter((l) => l.px >= em.view.window.lo && l.px <= em.view.window.hi);
        const c = [...inWin]
          .filter((l) => l.q !== em.view.side(l.side).get(l.px))
          .sort((x, y) => Math.abs(x.px - mid) - Math.abs(y.px - mid))[0];
        if (c) {
          dropped = { side: c.side, px: c.px };
          const m = orig(
            bids,
            asks,
            T,
            u,
            pu,
            changes.filter((l) => l !== c),
          );
          // die Sicht des Emitters bleibt beim alten Wert (wie ein echter Fehler im Strom)
          return m;
        }
      }
      return orig(bids, asks, T, u, pu, changes);
    };
    for (let i = 0; i < 20 && dropped === null; i++) drive(d, 1);
    expect(dropped).not.toBeNull();
    em.message = orig;
    // Selbstprüfung unmittelbar danach (REST-Stand bei der aktuellen Update-ID)
    d.book.sync.check(d.mkt.snapshot(300));
    drive(d, 3);
    drive(d, 1300);
    d.book.stop('stop');
    // live: Fensterstrom-Fehler gezählt, diff- und 1m-Lücke mit Grund
    expect(d.book.stats.viewErrors).toBeGreaterThanOrEqual(1);
    expect(d.book.stats.lastViewError!.reason).toMatch(/check_extra|periodic_invariant/);
    const wm = cap.gaps.filter((g) => g.reason === 'window_mismatch');
    expect(wm.map((g) => g.stream).sort()).toEqual(['1m', 'diff']);
    // Nachrechnen: der unabhängige REST-Vergleich deckt den Fehler auf; die Schnappschuss-Probe
    // besteht (der Hilfsdatensatz hat das Fenster vor dem nächsten Schnappschuss korrigiert)
    const r = replay(cap.snaps, cap.blocks, cap.gaps, 100, () => {});
    expect(r.restMismatches.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(r.restMismatches[0]!.first)).toContain(`${dropped!.side}|${dropped!.px}`);
    expect(r.snapshotMismatches).toEqual([]);
    expect(r.undetectedGaps).toEqual([]);
  });

  it('OF_BOOK_DIFF=0: keine Rohdaten, Minuten und Lücken trotzdem', () => {
    const cap = new Capture();
    const d = setup(3, cap, false);
    d.book.start(null);
    d.book.sync.connected();
    drive(d, 3000, { gapAt: [1500] });
    d.book.stop('stop');
    expect(cap.blocks).toHaveLength(0);
    expect(cap.snaps).toHaveLength(0);
    expect(cap.minutes.size).toBeGreaterThan(2);
    expect(cap.gaps.map((g) => g.reason)).toEqual(['sequence_gap', 'stop']);
  });
});
