// Synchronisations-Zustandsmaschine (offizielle Anleitung + Verbindungswechsel) mit synthetischen
// Ereignisfolgen: Puffer, erstes Ereignis, veraltete Ereignisse/Schnappschüsse, Lücke, Löschen,
// Duplikate, Überlappung, Selbstprüfung (bestanden/abweichend/übersprungen, Ergänzung), Band.
import { ASK, BID, type Level } from '@orderflow/core';
import { describe, expect, it } from 'vitest';
import {
  BookSync,
  snapshotReachBp,
  type CheckResult,
  type DepthEvent,
  type DepthSnapshot,
} from '../src/sync.ts';

const L = (side: 1 | 2, px: number, q: number): Level => ({ side, px, q });
function ev(U: number, u: number, pu: number, levels: Level[] = [], T = u): DepthEvent {
  return { E: T + 2, T, U, u, pu, levels };
}
function snap(L0: number, bids: [number, number][], asks: [number, number][]): DepthSnapshot {
  return {
    lastUpdateId: L0,
    T: L0,
    bids: bids.map(([p, q]) => L(BID, p, q)),
    asks: asks.map(([p, q]) => L(ASK, p, q)),
  };
}

function harness(o = {}) {
  const log: string[] = [];
  const checks: CheckResult[] = [];
  const s = new BookSync(
    {
      requestSnapshot: (r) => log.push(`req:${r}`),
      onSynced: (e, L0) => log.push(`synced:${L0}:${e.u}`),
      onApplied: (e) => log.push(`applied:${e.u}`),
      onLost: (r) => log.push(`lost:${r}`),
      onCheck: (r) => checks.push(r),
      afterStep: () => log.push('step'),
    },
    o,
  );
  return { s, log, checks };
}

const book = (s: BookSync) => ({
  bids: s.bids.px.map((p, i) => [p, s.bids.q[i]]),
  asks: s.asks.px.map((p, i) => [p, s.asks.q[i]]),
});

describe('BookSync nach der offiziellen Anleitung', () => {
  it('puffert, fordert den Schnappschuss mit dem ersten Ereignis an, verwirft u < lastUpdateId, wendet das erste passende an', () => {
    const { s, log } = harness();
    s.connected();
    expect(s.state).toBe('waiting');
    s.event(ev(90, 95, 89, [L(BID, 100, 9)])); // veraltet (u < 100)
    expect(log).toEqual(['req:sync']);
    s.event(ev(96, 105, 95, [L(BID, 101, 2), L(ASK, 103, 0)]));
    s.event(ev(106, 110, 105, [L(ASK, 104, 7)]));
    s.snapshot(
      snap(
        100,
        [
          [101, 1],
          [100, 5],
        ],
        [
          [103, 4],
          [105, 1],
        ],
      ),
    );
    expect(s.state).toBe('synced');
    expect(s.stats.stale).toBe(1);
    expect(log.slice(1)).toEqual(['synced:100:105', 'applied:110', 'step']);
    // Mengen absolut, 0 löscht
    expect(book(s)).toEqual({
      bids: [
        [100, 5],
        [101, 2],
      ],
      asks: [
        [104, 7],
        [105, 1],
      ],
    });
    expect(s.coverage).toEqual({ bidLo: 100, askHi: 105 });
    expect(s.lastU).toBe(110);
  });

  it('wartet, wenn der Schnappschuss neuer als alle gepufferten Ereignisse ist', () => {
    const { s, log } = harness();
    s.connected();
    s.event(ev(1, 5, 0));
    s.snapshot(snap(20, [[10, 1]], [[12, 1]]));
    expect(s.state).toBe('waiting');
    s.event(ev(6, 15, 5)); // u < 20: verwerfen
    expect(s.state).toBe('waiting');
    s.event(ev(16, 25, 15, [L(BID, 11, 3)]));
    expect(s.state).toBe('synced');
    expect(log).toContain('synced:20:25');
    // der wartende Schnappschuss genügt: keine zweite Anforderung (Gewicht 20)
    expect(log.filter((x) => x.startsWith('req:'))).toEqual(['req:sync']);
  });

  it('veralteter Schnappschuss (erstes Ereignis U > lastUpdateId) → neu anfordern', () => {
    const { s, log } = harness();
    s.connected();
    s.event(ev(50, 60, 49));
    s.snapshot(snap(40, [[10, 1]], [[12, 1]]));
    expect(s.state).toBe('waiting');
    expect(s.stats.staleSnapshots).toBe(1);
    expect(log).toEqual(['req:sync', 'req:stale']);
    s.snapshot(snap(55, [[10, 1]], [[12, 1]]));
    expect(s.state).toBe('synced');
  });

  it('fehlgeschlagener Schnappschuss → erneut anfordern', () => {
    const { s, log } = harness();
    s.connected();
    s.event(ev(1, 5, 0));
    s.snapshot(null);
    expect(log).toEqual(['req:sync', 'req:retry']);
  });

  it('Lücke (pu ≠ voriges u) → Buch verloren, das Ereignis beginnt den neuen Puffer', () => {
    const { s, log } = harness();
    s.connected();
    s.event(ev(5, 10, 4));
    s.snapshot(snap(8, [[10, 1]], [[12, 1]]));
    s.event(ev(11, 20, 10));
    s.event(ev(25, 30, 24)); // 21…24 fehlen
    expect(s.state).toBe('waiting');
    expect(s.stats.gaps).toBe(1);
    expect(log.slice(-2)).toEqual(['lost:sequence_gap', 'req:gap']);
    expect(s.bids.size + s.asks.size).toBe(0);
    s.snapshot(snap(27, [[10, 4]], [[12, 1]]));
    expect(s.state).toBe('synced');
    expect(s.lastU).toBe(30);
    expect(s.stats.resyncs).toBe(1);
  });

  it('Duplikate (zweite Verbindung) verwerfen; Überlappung pu < lastU < u exakt anwenden', () => {
    const { s } = harness();
    s.connected();
    s.event(ev(5, 10, 4));
    s.snapshot(snap(8, [[10, 1]], [[12, 1]]));
    s.event(ev(11, 20, 10, [L(BID, 10, 2)]));
    s.event(ev(11, 20, 10, [L(BID, 10, 2)])); // Duplikat
    s.event(ev(16, 25, 15, [L(BID, 10, 3), L(BID, 9, 1)])); // anders geschnitten: deckt (15, 25]
    expect(s.stats.duplicates).toBe(1);
    expect(s.stats.overlapApplied).toBe(1);
    expect(s.lastU).toBe(25);
    expect(book(s).bids).toEqual([
      [9, 1],
      [10, 3],
    ]);
  });

  it('Löschen einer unbekannten Stufe ist normal', () => {
    const { s } = harness();
    s.connected();
    s.event(ev(5, 10, 4));
    s.snapshot(snap(8, [[10, 1]], [[12, 1]]));
    s.event(ev(11, 20, 10, [L(ASK, 99, 0)]));
    expect(s.state).toBe('synced');
    expect(book(s).asks).toEqual([[12, 1]]);
  });

  it('Verbindungsabriss: Buch verloren, nach connected neuer Ablauf', () => {
    const { s, log } = harness();
    s.connected();
    s.event(ev(5, 10, 4));
    s.snapshot(snap(8, [[10, 1]], [[12, 1]]));
    s.disconnected('ws_down');
    expect(s.state).toBe('down');
    expect(log).toContain('lost:ws_down');
    s.event(ev(11, 20, 10)); // ignoriert
    s.connected();
    s.event(ev(21, 30, 20));
    expect(log.at(-1)).toBe('req:sync');
  });

  it('Pufferüberlauf beim Warten zählt und verwirft die ältesten', () => {
    const { s } = harness({ maxBuffer: 3 });
    s.connected();
    for (let i = 1; i <= 5; i++) s.event(ev(i * 10 - 9, i * 10, (i - 1) * 10));
    expect(s.stats.bufferOverflows).toBe(2);
    s.snapshot(snap(15, [[1, 1]], [[3, 1]]));
    expect(s.stats.staleSnapshots).toBe(1); // erstes gepuffertes hat U=21 > 15
  });

  it('Band verwerfen: Stufen außerhalb weg, vollständiger Bereich schrumpft, Folge bleibt synchron', () => {
    const { s } = harness();
    s.connected();
    s.event(ev(5, 10, 4));
    s.snapshot(
      snap(
        8,
        [
          [100, 1],
          [50, 1],
          [10, 2],
        ],
        [
          [110, 1],
          [300, 4],
        ],
      ),
    );
    expect(s.prune(40, 200)).toBe(2);
    expect(book(s)).toEqual({
      bids: [
        [50, 1],
        [100, 1],
      ],
      asks: [[110, 1]],
    });
    expect(s.coverage).toEqual({ bidLo: 40, askHi: 200 }); // bekannt bis 10 bzw. 300, gekappt aufs Band
    s.event(ev(11, 12, 10));
    expect(s.state).toBe('synced');
  });
});

describe('Selbstprüfung gegen REST auf derselben Update-ID', () => {
  function synced() {
    const h = harness();
    h.s.connected();
    h.s.event(ev(5, 10, 4));
    h.s.snapshot(
      snap(
        8,
        [
          [100, 5],
          [99, 2],
          [98, 1],
        ],
        [
          [101, 3],
          [102, 4],
          [103, 1],
        ],
      ),
    );
    return h;
  }

  it('bestanden: Werte bei L aus dem Rückgängig-Puffer, Stufen der Nachricht um L ausgenommen', () => {
    const { s, checks } = synced();
    s.event(ev(11, 20, 10, [L(BID, 100, 6)])); // enthält L=15 → 100 ausgenommen
    s.event(ev(21, 30, 20, [L(ASK, 101, 0), L(BID, 99, 7)])); // nach L: Werte davor zählen
    s.check(
      snap(
        15,
        [
          [100, 999],
          [99, 2],
          [98, 1],
        ],
        [
          [101, 3],
          [102, 4],
          [103, 1],
        ],
      ),
    );
    expect(checks).toHaveLength(0); // ausgewertet erst nach dem nächsten Ereignis
    s.event(ev(31, 32, 30));
    expect(checks[0]).toMatchObject({ status: 'pass', L: 15, learned: 0 });
    expect(checks[0]!.compared).toBe(5);
  });

  it('Abweichung → Zähler, Neusynchronisation', () => {
    const { s, checks, log } = synced();
    s.event(ev(11, 20, 10));
    s.check(
      snap(
        20,
        [
          [100, 5],
          [99, 3],
          [98, 1],
        ],
        [
          [101, 3],
          [102, 4],
        ],
      ),
    );
    s.event(ev(21, 22, 20));
    expect(checks[0]).toMatchObject({ status: 'fail' });
    // 99: 2 statt 3; 103 bei uns vorhanden, im Schnappschuss nicht (innerhalb seines Bereichs bis 102)
    expect(checks[0]!.mismatches).toEqual([{ side: BID, px: 99, ours: 2, theirs: 3 }]);
    expect(s.stats.checksFailed).toBe(1);
    expect(log).toContain('lost:check_mismatch');
    expect(s.state).toBe('waiting');
  });

  it('eigene Stufe fehlt im Schnappschuss → Abweichung', () => {
    const { s, checks } = synced();
    s.event(ev(11, 20, 10));
    s.check(
      snap(
        20,
        [
          [100, 5],
          [98, 1],
        ],
        [
          [101, 3],
          [102, 4],
          [103, 1],
        ],
      ),
    );
    s.event(ev(21, 22, 20));
    expect(checks[0]!.mismatches).toEqual([{ side: BID, px: 99, ours: 2, theirs: 0 }]);
  });

  it('Ergänzung: Stufen jenseits des vollständigen Bereichs übernehmen, Bereich wächst', () => {
    const { s, checks } = synced();
    s.event(ev(11, 20, 10, [L(BID, 90, 8)])); // außerhalb (bidLo 98) gesehen
    s.event(ev(21, 30, 20, [L(BID, 95, 1)]));
    // Schnappschuss bei L=25: reicht tiefer (bis 94), 96 kennt nur REST, 90 nicht mehr im REST-Bereich
    s.check(
      snap(
        25,
        [
          [100, 5],
          [99, 2],
          [98, 1],
          [96, 4],
          [94, 2],
        ],
        [
          [101, 3],
          [102, 4],
          [103, 1],
        ],
      ),
    );
    s.event(ev(31, 32, 30));
    expect(checks[0]).toMatchObject({ status: 'pass', learned: 2 });
    expect(s.coverage).toEqual({ bidLo: 94, askHi: 103 });
    // 95 wurde in der Nachricht um L geändert → eigener Stand bleibt
    expect(book(s).bids).toEqual([
      [90, 8],
      [94, 2],
      [95, 1],
      [96, 4],
      [98, 1],
      [99, 2],
      [100, 5],
    ]);
  });

  it('übersprungen: L vor dem Rückgängig-Puffer bzw. ohne Synchronisation', () => {
    const { s, checks } = synced();
    s.event(ev(11, 20, 10));
    s.check(snap(3, [], []));
    s.event(ev(21, 22, 20));
    expect(checks[0]).toMatchObject({ status: 'skipped', reason: 'outside_undo' });
    const h = harness();
    h.s.check(snap(1, [], []));
    expect(h.checks[0]).toMatchObject({ status: 'skipped', reason: 'not_synced' });
  });
});

describe('Abstand zum Rand des vollständig bekannten Bereichs (Rand-Prüfung)', () => {
  it('Bp von der Mitte zum näheren Rand; null ohne Synchronisation; −∞ ohne eine Seite', () => {
    const h = harness();
    expect(h.s.coverageMarginBp()).toBeNull();
    h.s.connected();
    h.s.event(ev(5, 10, 4));
    // Mitte 10 000, bekannt: Gebote ab 9 990, Angebote bis 10 040 → 10 Bp zum unteren Rand
    h.s.snapshot(
      snap(
        8,
        [
          [9_999, 1],
          [9_990, 1],
        ],
        [
          [10_001, 1],
          [10_040, 1],
        ],
      ),
    );
    expect(h.s.state).toBe('synced');
    expect(h.s.coverageMarginBp()).toBeCloseTo(10, 6);
    // Reichweite des Schnappschusses: Mitte 10 000 → tiefstes Gebot 9 990 (10 Bp), höchstes Angebot 10 040 (40 Bp)
    expect(h.s.snapReachBp).toBeCloseTo(10, 6);
    expect(snapshotReachBp(snap(1, [], [[5, 1]]))).toBeNull();
    // Kurs fällt unter den bekannten Bereich: negativ
    h.s.event(
      ev(11, 12, 10, [L(BID, 9_999, 0), L(BID, 9_990, 0), L(BID, 9_980, 2), L(ASK, 9_981, 1)]),
    );
    expect(h.s.coverageMarginBp()!).toBeLessThan(0);
    // keine Gebote mehr bekannt: Bereich sicher verlassen
    h.s.event(ev(13, 14, 12, [L(BID, 9_980, 0)]));
    expect(h.s.coverageMarginBp()).toBe(-Infinity);
  });
});
