// UX Etappe 1 (UX-Review P1-1 b / P2-5): schwebender Tooltip am Zeiger – Lage und Schalter.
import { describe, expect, it } from 'vitest';
import {
  loadTooltipOn,
  placeTip,
  storeTooltipOn,
  TIP_EDGE_PX,
  TIP_GAP_PX,
  TOOLTIP_ON_KEY,
} from '../src/lib/ui-state.ts';
import { signedStat, statsHiddenNote, statsHoverText } from '../src/lib/stats-grid.ts';

describe('schwebender Tooltip: Lage', () => {
  it('rechts unterhalb des Zeigers', () => {
    expect(placeTip(100, 100, 200, 40, 1000, 600)).toEqual({
      x: 100 + TIP_GAP_PX,
      y: 100 + TIP_GAP_PX,
    });
  });
  it('am rechten/unteren Rand auf die andere Seite gespiegelt', () => {
    expect(placeTip(900, 580, 200, 40, 1000, 600)).toEqual({
      x: 900 - TIP_GAP_PX - 200,
      y: 580 - TIP_GAP_PX - 40,
    });
  });
  it('immer ganz im Chart, auch wenn er breiter ist als der Platz auf beiden Seiten', () => {
    const p = placeTip(150, 10, 400, 40, 500, 300);
    expect(p.x).toBeGreaterThanOrEqual(TIP_EDGE_PX);
    expect(p.x + 400).toBeLessThanOrEqual(500 - TIP_EDGE_PX);
    // größer als der Chart: links/oben bündig
    expect(placeTip(10, 10, 800, 40, 500, 300).x).toBe(TIP_EDGE_PX);
  });
});

describe('schwebender Tooltip: weicht der Bereichskarte aus', () => {
  const card = { x: 600, y: 20, w: 380, h: 90 }; // oben rechts
  it('rechts unten frei: bevorzugte Lage', () => {
    expect(placeTip(100, 300, 200, 40, 1000, 600, card)).toEqual({ x: 114, y: 314 });
  });
  it('rechts unten über der Karte: links bzw. darunter/darüber ausweichen, nie überlappend', () => {
    // Zeiger links neben der Karte: rechts unterhalb läge über ihr → links unterhalb
    const p = placeTip(590, 50, 200, 40, 1000, 600, card);
    const hit =
      p.x < card.x + card.w && card.x < p.x + 200 && p.y < card.y + card.h && card.y < p.y + 40;
    expect(hit).toBe(false);
    expect(p).toEqual({ x: 376, y: 64 });
  });
  it('keine freie Lage: bevorzugte (im Chart)', () => {
    const big = { x: 0, y: 0, w: 1000, h: 600 };
    expect(placeTip(100, 100, 200, 40, 1000, 600, big)).toEqual({ x: 114, y: 114 });
  });
});

describe('schwebender Tooltip: abschaltbar, je Gerät gemerkt', () => {
  it('Standard an; aus/an gespeichert; ohne Speicher an', () => {
    const m = new Map<string, string>();
    const s = {
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => void m.set(k, v),
    };
    expect(loadTooltipOn(s)).toBe(true);
    storeTooltipOn(false, s);
    expect(m.get(TOOLTIP_ON_KEY)).toBe('0');
    expect(loadTooltipOn(s)).toBe(false);
    storeTooltipOn(true, s);
    expect(loadTooltipOn(s)).toBe(true);
    expect(loadTooltipOn(null)).toBe(true);
  });
});

describe('Hover über dem Stats-Grid', () => {
  const rows = ['vol', 'delta', 'deltaPct', 'cvd'] as const;
  const vals: Record<string, number> = {
    vol: 12_345,
    delta: 1_234,
    deltaPct: -12.34,
    cvd: Number.NaN,
  };
  const v = (id: string) => vals[id] ?? null;
  it('Zeile aus y und Zeilenhöhe, exakter Wert mit Vorzeichen und Einheit', () => {
    expect(statsHoverText([...rows], 5, 20, v, {}, 3, 'BTC')).toMatch(
      /^Stats Volumen: 12\.345 BTC · /,
    );
    expect(statsHoverText([...rows], 25, 20, v, {}, 3, 'BTC')).toMatch(
      /^Stats Delta: \+1\.234 BTC/,
    );
    expect(statsHoverText([...rows], 45, 20, v, {}, 3, 'BTC')).toMatch(/^Stats Delta %: -12\.3 %/);
  });
  it('ohne Wert: Hinweis bzw. „–"; außerhalb der Zeilen: nichts', () => {
    expect(statsHoverText([...rows], 65, 20, v, { cvd: 'CVD: Grenze' }, 3, 'BTC')).toMatch(
      /^Stats CVD Tag: CVD: Grenze/,
    );
    expect(statsHoverText([...rows], 65, 20, v, {}, 3, 'BTC')).toMatch(/^Stats CVD Tag: – /);
    expect(statsHoverText([...rows], 85, 20, v, {}, 3, 'BTC')).toBe('');
    expect(statsHoverText([...rows], 5, 0, v, {}, 3, 'BTC')).toBe('');
  });
});

describe('Stats: Zahlenformat im Hover und im Grid (Review Etappe 1)', () => {
  it('Hover mit Tausendergruppen wie überall', () => {
    const big = (id: string) =>
      (({ vol: 1_234_567_890, delta: -2_345_678, aggN: 12_345 }) as Record<string, number>)[id] ??
      null;
    expect(statsHoverText(['vol'], 1, 20, big, {}, 3, 'BTC')).toMatch(
      /^Stats Volumen: 1\u202f234\u202f567\.890 BTC/,
    );
    expect(statsHoverText(['delta'], 1, 20, big, {}, 3, 'BTC')).toMatch(
      /^Stats Delta: -2\u202f345\.678 BTC/,
    );
    expect(statsHoverText(['aggN'], 1, 20, big, {}, 3, 'BTC')).toMatch(
      /^Stats Agg-Trades: 12\u202f345 /,
    );
    // gerundete Null ohne Vorzeichen
    expect(statsHoverText(['deltaPct'], 1, 20, () => 0.01, {}, 3, 'BTC')).toMatch(
      /^Stats Delta %: 0\.0 % /,
    );
    expect(statsHoverText(['deltaPct'], 1, 20, () => -0.01, {}, 3, 'BTC')).toMatch(
      /^Stats Delta %: 0\.0 % /,
    );
  });
  it('Grid: Vorzeichen nie an einer gerundeten Null', () => {
    expect(signedStat('0%', true)).toBe('0%');
    expect(signedStat('-0%', true)).toBe('0%');
    expect(signedStat('-0.0%', true)).toBe('0.0%');
    expect(signedStat('0.4%', true)).toBe('+0.4%');
    expect(signedStat('-12%', true)).toBe('-12%');
    expect(signedStat('12', false)).toBe('12');
    expect(signedStat('–', true)).toBe('–');
  });
  it('Kürzungshinweis: Singular/Plural', () => {
    expect(statsHiddenNote(1)).toBe('1 Zeile nicht ganz sichtbar (Fenster zu klein)');
    expect(statsHiddenNote(6)).toBe('6 Zeilen nicht ganz sichtbar (Fenster zu klein)');
  });
});
