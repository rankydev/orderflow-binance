// App-Logik des Split View (Etappe 6, SplitModel): Split an/aus behält Panel A (dieselbe Instanz),
// aktives Panel springt beim Einschalten nicht, ✕ schließt ausdrücklich ein Panel, Tauschen, gemerktes B.
import { describe, expect, it } from 'vitest';
import { SplitModel } from '../src/lib/split-model.svelte.ts';
import { parseAppUrl } from '../src/lib/url-state.ts';

function mem(): Storage {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
    removeItem: (k) => void m.delete(k),
    clear: () => m.clear(),
    key: () => null,
    get length() {
      return m.size;
    },
  };
}
const app = parseAppUrl(new URLSearchParams(''));
const model = (q: string, session = mem()) =>
  new SplitModel(new URLSearchParams(q), session, mem());

describe('SplitModel', () => {
  it('Split an: B als Kopie von A, aktives Panel bleibt A; aus: A bleibt dieselbe Instanz', () => {
    const m = model('?sym=ETHUSDT&tf=15m&type=delta&r=auto&view=tpo');
    const a = m.panels[0]!;
    expect(m.enable()).toBe(true);
    expect(m.active).toBe(0);
    const b = m.panels[1]!;
    expect([b.sym, b.tf, b.view, b.prefix]).toEqual(['ETHUSDT', '15m', 'tpo', 'b.']);
    expect(b).not.toBe(a);
    m.toggle(); // aus
    expect(m.panels).toEqual([a]);
    expect(m.panels[0]).toBe(a);
    expect(a.prefix).toBe('');
  });

  it('10× an/aus: A bleibt immer dieselbe Instanz, auch wenn B aktiv war', () => {
    const m = model('?sym=BTCUSDT&tf=1m');
    const a = m.panels[0]!;
    for (let i = 0; i < 10; i++) {
      m.toggle();
      if (i % 2) m.setActive(1); // Klick in B
      m.toggle();
      expect(m.panels[0]).toBe(a);
      expect(m.active).toBe(0);
    }
  });

  it('B wird für erneutes Einschalten gemerkt (sessionStorage), samt Teiler', () => {
    const session = mem();
    const m = model('?sym=BTCUSDT&tf=1m', session);
    m.enable();
    m.panels[1]!.sym = 'ETHUSDT';
    m.panels[1]!.tf = '15m';
    m.setSp(0.3);
    m.toggle();
    expect(m.search(app)).toBe('?sym=BTCUSDT&tf=1m&type=delta&r=auto');
    m.toggle();
    expect([m.panels[1]!.sym, m.panels[1]!.tf, m.sp]).toEqual(['ETHUSDT', '15m', 0.3]);
    expect(m.search(app)).toContain('&b.sym=ETHUSDT&b.tf=15m');
    expect(m.search(app)).toContain('&split=1&sp=0.3');
  });

  it('✕ an A schließt ausdrücklich A: B wird Panel 0 (ohne Präfix), A wird gemerkt', () => {
    const m = model(
      '?sym=BTCUSDT&tf=1m&type=delta&r=auto&b.sym=ETHUSDT&b.tf=15m&b.type=delta&b.r=auto&split=1&sp=0.5',
    );
    const b = m.panels[1]!;
    const closed = m.close(0);
    expect(closed?.sym).toBe('BTCUSDT');
    expect(m.panels).toEqual([b]);
    expect(b.prefix).toBe('');
    expect(m.search(app)).toBe('?sym=ETHUSDT&tf=15m&type=delta&r=auto');
    m.toggle();
    expect(m.panels[1]!.sym).toBe('BTCUSDT');
    expect(m.close(5)).toBeNull();
  });

  it('Tauschen: Präfixe wechseln, das aktive Panel wechselt mit', () => {
    const m = model(
      '?sym=BTCUSDT&tf=1m&type=delta&r=auto&b.sym=ETHUSDT&b.tf=15m&b.type=delta&b.r=auto&split=1&sp=0.6',
    );
    const [a, b] = m.panels;
    m.setActive(1);
    m.swap();
    expect(m.panels).toEqual([b, a]);
    expect(m.active).toBe(0);
    expect(m.search(app)).toBe(
      '?sym=ETHUSDT&tf=15m&type=delta&r=auto&b.sym=BTCUSDT&b.tf=1m&b.type=delta&b.r=auto&split=1&sp=0.6',
    );
    expect(model('?sym=BTCUSDT').swap()).toBe(false);
  });

  it('Live-Symbole: nur Chart-Panels, je Symbol einmal (TPO gibt die Verbindung frei)', () => {
    const m = model(
      '?sym=BTCUSDT&tf=1m&type=delta&r=auto&view=tpo&b.sym=ETHUSDT&b.tf=15m&b.type=delta&b.r=auto&split=1',
    );
    expect(m.liveSymbols()).toEqual(['ETHUSDT']);
    m.panels[0]!.view = 'chart';
    m.panels[0]!.sym = 'ETHUSDT';
    expect(m.liveSymbols()).toEqual(['ETHUSDT']);
    expect(m.setActive(1)).toBe(true);
    expect(m.setActive(1)).toBe(false);
    expect(m.setActive(2)).toBe(false);
  });
});
