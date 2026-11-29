// Menüs je Panel (Etappe 6): Zähler offener Felder, Touch-Sperre und Auffinden des Bereichs eines
// Druckziels sind je Panel getrennt – ein offenes Menü in Panel A sperrt Panel B nicht.
import { describe, expect, it } from 'vitest';
import {
  appScope,
  PopoverScope,
  registerScope,
  SCOPE_ATTR,
  scopeCount,
  scopeOf,
} from '../src/lib/ui/popover-registry.svelte.ts';

/** Element mit closest() über eine Kette von Vorfahren (nur Attribut SCOPE_ATTR). */
interface FakeEl {
  scope: string | null;
  parent: FakeEl | null;
  getAttribute(n: string): string | null;
  closest(sel: string): FakeEl | null;
}
function node(scope: string | null, parent: FakeEl | null = null): FakeEl {
  const self: FakeEl = {
    scope,
    parent,
    getAttribute: (n) => (n === SCOPE_ATTR ? self.scope : null),
    closest(sel) {
      if (sel !== `[${SCOPE_ATTR}]`) return null;
      for (let e: FakeEl | null = self; e; e = e.parent) if (e.scope !== null) return e;
      return null;
    },
  };
  return self;
}

describe('PopoverScope je Panel', () => {
  it('Zähler und Touch-Sperre sind je Bereich getrennt', () => {
    let t = 1000;
    const a = new PopoverScope('pa', () => t);
    const b = new PopoverScope('pb', () => t);
    a.open++;
    expect(a.open).toBe(1);
    expect(b.open).toBe(0);
    a.blockChartClick(700);
    expect(a.chartClickBlocked()).toBe(true);
    expect(b.chartClickBlocked()).toBe(false);
    t += 701;
    expect(a.chartClickBlocked()).toBe(false);
    expect(appScope.open).toBe(0);
  });

  it('scopeOf findet das Panel eines Druckziels; abgemeldete Bereiche nicht mehr', () => {
    const n0 = scopeCount();
    const a = new PopoverScope('p-a');
    const b = new PopoverScope('p-b');
    const offA = registerScope(a);
    const offB = registerScope(b);
    expect(scopeCount()).toBe(n0 + 2);
    const canvasB = node(null, node(null, node('p-b')));
    expect(scopeOf(canvasB)).toBe(b);
    expect(scopeOf(node(null, node('p-a')))).toBe(a);
    expect(scopeOf(node(null))).toBeNull();
    expect(scopeOf(null)).toBeNull();
    offB();
    expect(scopeOf(canvasB)).toBeNull();
    offA();
    expect(scopeCount()).toBe(n0);
  });

  it('Abmelden eines ersetzten Bereichs gleichen Namens lässt den neuen stehen', () => {
    const old = new PopoverScope('p-x');
    const offOld = registerScope(old);
    const neu = new PopoverScope('p-x');
    const offNew = registerScope(neu);
    offOld();
    expect(scopeOf(node('p-x'))).toBe(neu);
    offNew();
  });
});
