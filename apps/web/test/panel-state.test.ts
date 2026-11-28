import { describe, expect, it } from 'vitest';
import { PanelState } from '../src/lib/panel-state.svelte.ts';
import { PANEL_PREFIX, parsePanelUrl } from '../src/lib/url-state.ts';

const make = (q = '', prefix = '') => PanelState.fromSearch(new URLSearchParams(q), prefix);

describe('PanelState', () => {
  it('übernimmt die URL', () => {
    const p = make(
      'sym=ETHUSDT&tf=15m&type=bidask&r=50&imb=1&pm=both&pf=2026-10-27T08:00&pt=2026-10-27T12:00&bt=1&view=tpo',
    );
    expect(p).toMatchObject({ sym: 'ETHUSDT', tf: '15m', rMode: '50', view: 'tpo', btOn: true });
    expect(p.fpo.type).toBe('bidask');
    expect(p.fpo.imbalance).toBe(true);
    expect(p.prof.mode).toBe('both');
    expect(p.lastProfileMode).toBe('both');
    expect(p.base).toBe('ETH');
    expect(p.tool).toBe('none');
  });

  it('Darstellung: genau eine aktiv, Kerzen merkt den Typ', () => {
    const p = make('type=volume');
    expect(p.style).toBe('volume');
    expect(p.chooseStyle('volume')).toBe(false);
    expect(p.chooseStyle('candles')).toBe(true);
    expect(p.style).toBe('candles');
    expect(p.fpo).toMatchObject({ footprint: false, type: 'volume' });
    expect(p.query()).toContain('&type=volume&r=auto&fp=0');
    p.chooseStyle('delta');
    expect(p.fpo).toMatchObject({ footprint: true, type: 'delta' });
  });

  it('Stats-Zeilen: feste Reihenfolge, die letzte bleibt', () => {
    const p = make('sgr=delta');
    expect(p.toggleStatRow('delta')).toBe(false);
    expect(p.fpo.statsRows).toEqual(['delta']);
    expect(p.toggleStatRow('vol')).toBe(true);
    expect(p.fpo.statsRows).toEqual(['vol', 'delta']);
    p.patchImb({ ratio: 400 });
    expect(p.fpo.imb.ratio).toBe(400);
    expect(p.query()).toContain('&imbr=400');
  });

  it('Profil an/aus merkt den letzten Modus', () => {
    const p = make('pm=range&pf=2026-10-27T08:00&pt=2026-10-27T12:00');
    expect(p.profileOn).toBe(true);
    p.toggleProfile();
    expect(p.prof.mode).toBe('off');
    expect(p.query()).toContain('&pm=off');
    expect(p.query()).not.toContain('pf=');
    p.toggleProfile();
    expect(p.prof.mode).toBe('range');
    expect(p.query()).toContain('&pf=2026-10-27T08:00&pt=2026-10-27T12:00');
    // „nur Bereich" ohne Bereich → beim Einschalten Tage
    const q = make('pm=off');
    q.patchProf({ mode: 'range' });
    q.patchProf({ mode: 'off' });
    q.toggleProfile();
    expect(q.prof.mode).toBe('daily');
    const r = make();
    r.patchProf({ mode: 'both' });
    r.toggleProfile();
    r.toggleProfile();
    expect(r.prof.mode).toBe('both');
  });

  it('Werkzeug: genau eins, nur in der Chart-Ansicht nach dem Start', () => {
    const p = make();
    expect(p.setTool('range')).toBe('none'); // vor dem Start
    p.ready = true;
    expect(p.toggleTool('range')).toBe('range');
    expect(p.toggleTool('range')).toBe('none');
    p.setTool('range');
    expect(p.setView('tpo')).toBe(true);
    expect(p.tool).toBe('none');
    expect(p.setTool('range')).toBe('none'); // TPO hat keine Bereichsauswahl
    expect(p.setView('tpo')).toBe(false);
    p.setView('chart');
    expect(p.setTool('range')).toBe('range');
    p.setTool('none');
    expect(p.tool).toBe('none');
  });

  it('Hover: Verlassen lässt den Text abgeblendet stehen', () => {
    const p = make();
    p.setHover('Bar 12:00');
    expect([p.hover, p.hoverStale]).toEqual(['Bar 12:00', false]);
    p.setHover('');
    expect([p.hover, p.hoverStale]).toEqual(['Bar 12:00', true]);
    p.clearHover();
    expect([p.hover, p.hoverStale]).toEqual(['', false]);
  });

  it('Big Trades: vor dem Start die Schwelle der URL, danach die aufgelöste', () => {
    const p = make('bt=1&btmin=750000');
    expect(p.query()).toContain('&bt=1&btmin=750000');
    p.ready = true;
    p.btMin = 500_000;
    expect(p.query()).toContain('&bt=1&btmin=500000');
    p.btOn = false;
    p.symInfo = { bigTrades: { minUsdt: 500_000 } } as never;
    expect(p.btFloor).toBe(500_000);
    expect(p.query()).not.toContain('btmin'); // aus und gleich der Untergrenze
  });

  it('Präfix: Panel b. schreibt und liest nur seine Parameter', () => {
    const a = make('sym=BTCUSDT&tf=1m&sg=1&b.sym=ETHUSDT&b.view=tpo');
    const b = make('sym=BTCUSDT&tf=1m&sg=1&b.sym=ETHUSDT&b.view=tpo', PANEL_PREFIX.b);
    expect([a.sym, a.view, a.fpo.stats]).toEqual(['BTCUSDT', 'chart', true]);
    expect([b.sym, b.view, b.fpo.stats]).toEqual(['ETHUSDT', 'tpo', false]);
    const q = b.query();
    expect(q.startsWith('&b.sym=ETHUSDT&b.tf=1m&b.type=delta&b.r=auto')).toBe(true);
    const again = parsePanelUrl(new URLSearchParams(q), PANEL_PREFIX.b);
    expect(again.sym).toBe('ETHUSDT');
    expect(again.view).toBe('tpo');
  });
});

describe('PanelState: gemerkter Profilmodus je Gerät', () => {
  it('überlebt einen Reload (Speicher), die URL bleibt wie heute', () => {
    const mem = new Map<string, string>();
    const store = {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => void mem.set(k, v),
    };
    const a = PanelState.fromSearch(new URLSearchParams(''), '', store);
    a.patchProf({ mode: 'both' });
    a.toggleProfile();
    expect(a.query()).toContain('&pm=off');
    expect(mem.get('ofb.profile.lastMode')).toBe('both');
    // „Reload" mit pm=off
    const b = PanelState.fromSearch(new URLSearchParams(a.query()), '', store);
    expect(b.prof.mode).toBe('off');
    b.toggleProfile();
    expect(b.prof.mode).toBe('both');
    // ungültiger Speicherwert → Tage
    mem.set('ofb.profile.lastMode', 'x');
    const c = PanelState.fromSearch(new URLSearchParams('pm=off'), '', store);
    c.toggleProfile();
    expect(c.prof.mode).toBe('daily');
  });
});
