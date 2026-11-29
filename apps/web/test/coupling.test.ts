// Kopplung (Etappe 6): Abbildung des Fadenkreuzes zwischen Chart/TPO und Symbolen, Bündelung, keine
// Rückkopplungs-Schleife (ein Ziel, das beim Anwenden selbst meldet, löst nichts aus).
import { describe, expect, it } from 'vitest';
import { Coupler, mapSync, type SyncPoint, type SyncShow } from '../src/lib/coupling.ts';
import { rangeSyncReason } from '../src/lib/split.ts';

const P = (o: Partial<SyncPoint>): SyncPoint => ({
  sym: 'BTCUSDT',
  view: 'chart',
  tMs: 1_000_000,
  pUnits: 500,
  ...o,
});

describe('mapSync', () => {
  it('Chart → Chart: Zeit immer, Preis nur bei gleichem Symbol', () => {
    expect(mapSync(P({}), { sym: 'BTCUSDT', view: 'chart' })).toEqual({
      tMs: 1_000_000,
      pUnits: 500,
    });
    expect(mapSync(P({}), { sym: 'ETHUSDT', view: 'chart' })).toEqual({
      tMs: 1_000_000,
      pUnits: null,
    });
  });
  it('Chart → TPO: Tag (Zeit) und Preis bei gleichem Symbol', () => {
    expect(mapSync(P({}), { sym: 'BTCUSDT', view: 'tpo' })).toEqual({
      tMs: 1_000_000,
      pUnits: 500,
    });
    expect(mapSync(P({}), { sym: 'ETHUSDT', view: 'tpo' })).toEqual({
      tMs: 1_000_000,
      pUnits: null,
    });
  });
  it('TPO → Chart: nur der Preis; anderes Symbol: nichts', () => {
    expect(mapSync(P({ view: 'tpo' }), { sym: 'BTCUSDT', view: 'chart' })).toEqual({
      tMs: null,
      pUnits: 500,
    });
    expect(mapSync(P({ view: 'tpo' }), { sym: 'ETHUSDT', view: 'chart' })).toBeNull();
  });
  it('ohne Zeiger bzw. ohne Werte: nichts', () => {
    expect(mapSync(null, { sym: 'BTCUSDT', view: 'chart' })).toBeNull();
    expect(mapSync(P({ tMs: null, pUnits: null }), { sym: 'BTCUSDT', view: 'tpo' })).toBeNull();
  });
});

describe('Coupler', () => {
  function harness() {
    const queue: (() => void)[] = [];
    const shown: [number, SyncShow | null][] = [];
    let echo: ((to: number) => void) | null = null;
    const c = new Coupler<SyncShow>({
      apply: (to, v) => {
        shown.push([to, v]);
        echo?.(to);
      },
      schedule: (f) => queue.push(f),
    });
    const frame = () => {
      for (const f of queue.splice(0)) f();
    };
    return { c, shown, frame, setEcho: (f: (to: number) => void) => (echo = f) };
  }

  it('höchstens einmal je Frame, die letzte Meldung gewinnt, ins andere Panel', () => {
    const h = harness();
    h.c.send(0, { tMs: 1, pUnits: null });
    h.c.send(0, { tMs: 2, pUnits: null });
    h.c.send(0, { tMs: 3, pUnits: null });
    h.frame();
    expect(h.shown).toEqual([[1, { tMs: 3, pUnits: null }]]);
    h.c.send(1, { tMs: 4, pUnits: 9 });
    h.frame();
    expect(h.shown.at(-1)).toEqual([0, { tMs: 4, pUnits: 9 }]);
  });

  it('keine Schleife: ein Ziel, das beim Anwenden zurückmeldet, wird ignoriert', () => {
    const h = harness();
    h.setEcho((to) => h.c.send(to, { tMs: 99, pUnits: null }));
    h.c.send(0, { tMs: 1, pUnits: null });
    h.frame();
    h.frame();
    h.frame();
    expect(h.shown).toEqual([[1, { tMs: 1, pUnits: null }]]);
    expect(h.c.stats.ignored).toBe(1);
  });

  it('ein Pingpong über Frames hinweg entsteht nicht (Rückmeldung je Anwenden wird verworfen)', () => {
    const h = harness();
    h.setEcho((to) => h.c.send(to, { tMs: 5, pUnits: null }));
    h.c.send(0, { tMs: 1, pUnits: null });
    for (let i = 0; i < 10; i++) h.frame();
    expect(h.c.stats.applied).toBe(1);
  });

  it('zwei Quellen im selben Frame: beide Ziele bekommen ihre Meldung (z. B. „weg" aus B)', () => {
    const h = harness();
    h.c.send(1, { tMs: 1, pUnits: 5 });
    h.frame();
    h.c.send(1, null);
    h.c.send(0, { tMs: 2, pUnits: null });
    h.frame();
    expect(h.shown.slice(1)).toEqual([
      [0, null],
      [1, { tMs: 2, pUnits: null }],
    ]);
  });

  it('reset verwirft Ausstehendes (Seiten getauscht): nichts geht an die Quelle zurück', () => {
    const h = harness();
    h.c.send(0, { tMs: 1, pUnits: null });
    h.c.reset();
    h.frame();
    expect(h.shown).toEqual([]);
  });

  it('abgeschaltet: nichts weiter; clear entfernt die Anzeige im Ziel', () => {
    const h = harness();
    h.c.send(0, { tMs: 1, pUnits: null });
    h.frame();
    h.c.enabled = false;
    h.c.clear();
    expect(h.shown.at(-1)).toEqual([1, null]);
    h.c.send(0, { tMs: 2, pUnits: null });
    h.frame();
    expect(h.shown).toHaveLength(2);
  });

  it('Zeitbereich nur bei gleichem Zeitrahmen und beiden im Chart-Modus', () => {
    expect(rangeSyncReason({ view: 'chart', tf: '15m' }, { view: 'chart', tf: '15m' })).toBe('');
    expect(rangeSyncReason({ view: 'chart', tf: '1m' }, { view: 'chart', tf: '15m' })).toMatch(
      /gleichem Zeitrahmen/,
    );
    expect(rangeSyncReason({ view: 'tpo', tf: '1m' }, { view: 'chart', tf: '1m' })).toMatch(
      /Chart-Modus/,
    );
  });
});
