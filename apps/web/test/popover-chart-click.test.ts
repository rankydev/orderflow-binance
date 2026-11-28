// Review-Nachtrag Etappe 2: ein Klick auf einen echten Knopf in der Chart-Fläche bei offenem Menü
// schließt das Menü UND wirkt (wird nicht verschluckt); ein Klick auf die Zeichenfläche bleibt verschluckt.
import { describe, expect, it } from 'vitest';
import { CHART_CONTROL, isChartSurface } from '../src/lib/ui/popover-registry.svelte.ts';

/** Minimales Element: Kette von Vorfahren mit Tag/Klasse/Attributen, closest() über einfache Selektoren. */
interface Fake {
  tag: string;
  cls?: string[];
  attrs?: Record<string, string>;
  parent?: Fake;
}
function matches(e: Fake, sel: string): boolean {
  return sel.split(',').some((raw) => {
    const s = raw.trim();
    if (s.startsWith('.')) return e.cls?.includes(s.slice(1)) ?? false;
    const m = /^([a-z]*)(?:\[([a-z-]+)(?:="([^"]*)")?\])?$/.exec(s);
    if (!m) throw new Error(`Selektor nicht unterstützt: ${s}`);
    const [, tag, attr, val] = m;
    if (tag && tag !== e.tag) return false;
    if (attr && !(attr in (e.attrs ?? {}))) return false;
    if (attr && val !== undefined && e.attrs?.[attr] !== val) return false;
    return true;
  });
}
function el(f: Fake) {
  return {
    closest(sel: string): Fake | null {
      for (let e: Fake | undefined = f; e; e = e.parent) if (matches(e, sel)) return e;
      return null;
    },
  };
}

const chart: Fake = { tag: 'div', cls: ['chart'] };
const canvas: Fake = { tag: 'canvas', parent: { tag: 'div', parent: chart } };

describe('Menü offen: Klick in die Chart-Fläche', () => {
  it('Zeichenfläche (Canvas) wird verschluckt', () => {
    expect(isChartSurface(el(canvas))).toBe(true);
  });
  it('Knöpfe im Chart wirken: „aktuell »", ✕ der Bereichskarte, „Schwelle … laden"', () => {
    expect(isChartSurface(el({ tag: 'button', cls: ['go-live'], parent: chart }))).toBe(false);
    const card: Fake = { tag: 'div', cls: ['summary'], parent: chart };
    const head: Fake = { tag: 'div', cls: ['summary-head'], parent: card };
    expect(isChartSurface(el({ tag: 'button', cls: ['dismiss'], parent: head }))).toBe(false);
    // Text in einem Knopf (z. B. ein <span> im Knopf) zählt wie der Knopf
    const btn: Fake = { tag: 'button', parent: { tag: 'div', cls: ['bt-legend'], parent: chart } };
    expect(isChartSurface(el({ tag: 'span', parent: btn }))).toBe(false);
  });
  it('Links, Auswahllisten, Eingabefelder und markierte Bedienelemente im Chart wirken', () => {
    for (const tag of ['select', 'input', 'textarea', 'label', 'summary'])
      expect(isChartSurface(el({ tag, parent: chart }))).toBe(false);
    expect(isChartSurface(el({ tag: 'a', attrs: { href: '#' }, parent: chart }))).toBe(false);
    expect(isChartSurface(el({ tag: 'div', attrs: { role: 'button' }, parent: chart }))).toBe(
      false,
    );
    expect(
      isChartSurface(el({ tag: 'div', attrs: { 'data-chart-control': '' }, parent: chart })),
    ).toBe(false);
    expect(CHART_CONTROL).toContain('button');
  });
  it('außerhalb des Charts: kein Verschlucken (normales Schließen)', () => {
    expect(isChartSurface(el({ tag: 'div' }))).toBe(false);
    expect(isChartSurface(null)).toBe(false);
    expect(isChartSurface({})).toBe(false);
  });
});
