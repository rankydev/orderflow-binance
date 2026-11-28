import { describe, expect, it } from 'vitest';
import {
  appQuery,
  buildSearch,
  PANEL_PREFIX,
  panelQuery,
  parseAppUrl,
  parsePanelUrl,
  parseRowMode,
  prefixQuery,
  scopedParams,
  type PanelUrl,
} from '../src/lib/url-state.ts';
import { FOOTPRINT_DEFAULTS } from '../src/lib/footprint-options.ts';
import { TPO_DEFAULTS } from '../src/lib/tpo/model.ts';

/** Was ein Panel aus seinem gelesenen Zustand schreibt (wie PanelState.query nach dem Start). */
function serialize(u: PanelUrl, prefix = '', btFloor: number | null = null): string {
  return panelQuery(
    {
      sym: u.sym,
      tf: u.tf,
      r: u.r,
      fpo: u.fpo,
      prof: u.prof,
      bt: u.bt,
      btFloor,
      view: u.view,
      tpo: u.tpo,
    },
    prefix,
  );
}

/** Vergleichbarer Zustand: ohne at (nur gelesen) und ohne den einmaligen Hinweis „vertauscht". */
function comparable(u: PanelUrl) {
  return {
    ...u,
    at: null,
    symParam: null,
    prof: { ...u.prof, rangeNote: '' },
  };
}

// Breite Sammlung alter Links (Paket 1, E1 und früher; auch kaputte Werte). Jede muss nach
// parse → serialize → parse denselben Zustand ergeben.
const OLD_LINKS = [
  '',
  '?sym=BTCUSDT&tf=1m&type=delta&r=auto',
  '?sym=ETHUSDT&tf=15m&type=bidask&r=50',
  '?sym=BTCUSDT&tf=1h&type=volume&r=auto&fp=0',
  '?sym=BTCUSDT&tf=5m&type=deltavol&r=20&fm=profile&poc=0&dpoc=1&bva=1',
  '?sym=BTCUSDT&tf=1m&type=delta&r=auto&imb=1&imbr=250&imbd=500&imbz=1&imbh=1&imbs=4',
  '?sym=BTCUSDT&tf=1m&type=delta&r=auto&sg=1&sgr=vol,delta,cvd,trades,cotHigh',
  '?sym=BTCUSDT&tf=1m&type=delta&r=auto&pm=both&pv=delta&va=80&oh=-5&pr=50&pe=1&pl=0&ps=common&pf=2026-10-27T08:00&pt=2026-10-27T12:00',
  '?sym=BTCUSDT&tf=1m&pm=off',
  '?sym=BTCUSDT&tf=1m&pm=range&pf=2026-10-27T08:00&pt=2026-10-27T09:30',
  // vertauschter Bereich: wird beim Lesen geordnet
  '?sym=BTCUSDT&tf=1m&pf=2026-10-27T12:00&pt=2026-10-27T08:00',
  // Bereich in ms
  '?sym=BTCUSDT&tf=1m&pf=1761552000000&pt=1761566400000',
  '?sym=BTCUSDT&tf=1h&type=delta&r=auto&bt=1&btmin=500000',
  '?sym=ETHUSDT&tf=1d&bt=1',
  '?sym=BTCUSDT&tf=1m&btmin=250000',
  '?sym=BTCUSDT&tf=1m&type=delta&r=auto&view=tpo',
  '?sym=BTCUSDT&tf=1m&view=tpo&tb=5&tib=90&ts=1&tvp=0&tr=200',
  '?sym=BTCUSDT&tf=1m&view=tpo&tbl=1',
  '?sym=BTCUSDT&tf=1m&type=delta&r=auto&tz=utc',
  '?sym=BTCUSDT&tf=1m&debug',
  '?sym=BTCUSDT&tf=1m&at=1761552000',
  '?sym=BTCUSDT&tf=1m&at=1761552000000&view=tpo',
  // ungültige Werte → Standard
  '?sym=BTCUSDT&tf=1m&type=x&r=0&imbr=50&imbs=99&sgr=nope&pm=zzz&pv=?&va=0&oh=99&pr=3&tb=7&tr=0&btmin=0',
  '?r=-5&fp=1&poc=1&dpoc=0&bva=0&imb=0',
  // alles zugleich
  '?sym=SOLUSDT&tf=4h&type=bidask&r=100&fp=0&fm=profile&poc=0&dpoc=1&bva=1&imb=1&imbr=400&imbd=1000&imbz=1&imbh=1&imbs=5&sg=1&sgr=buy,sell&pm=both&pv=total&va=68&oh=3&pr=100&pe=1&pl=0&ps=common&pf=2026-11-01T00:00&pt=2026-11-03T00:00&bt=1&btmin=1000000&view=tpo&tb=60&tib=30&ts=1&tvp=0&tbl=1&tr=500&tz=utc&debug',
];

describe('URL-Codec je Panel', () => {
  it.each(OLD_LINKS)('Rundlauf ohne Präfix: %s', (link) => {
    const a = parsePanelUrl(new URLSearchParams(link));
    const q = serialize(a);
    const b = parsePanelUrl(new URLSearchParams(q));
    expect(comparable(b)).toEqual(comparable(a));
    // und stabil: ein zweiter Durchlauf schreibt exakt dasselbe
    expect(serialize(b)).toBe(q);
  });

  it.each(OLD_LINKS)('Rundlauf mit Präfix b.: %s', (link) => {
    const a = parsePanelUrl(new URLSearchParams(link));
    const q = serialize(a, PANEL_PREFIX.b);
    expect(
      q
        .split('&')
        .filter(Boolean)
        .every((p) => p.startsWith('b.')),
    ).toBe(true);
    const b = parsePanelUrl(new URLSearchParams(q), PANEL_PREFIX.b);
    expect(comparable(b)).toEqual(comparable(a));
    // Panel ohne Präfix sieht davon nichts (nur Standardwerte)
    const plain = parsePanelUrl(new URLSearchParams(q));
    expect(comparable(plain)).toEqual(comparable(parsePanelUrl(new URLSearchParams(''))));
  });

  it('Panel 0 schreibt exakt die bisherige Form (Reihenfolge, Namen)', () => {
    const link =
      'sym=BTCUSDT&tf=1m&type=bidask&r=50&fm=profile&imb=1&sg=1&pm=both&pv=delta&pf=2026-10-27T08:00&pt=2026-10-27T12:00&bt=1&btmin=500000&view=tpo&ts=1';
    const u = parsePanelUrl(new URLSearchParams(link));
    expect(
      buildSearch([serialize(u, '', 100_000)], parseAppUrl(new URLSearchParams('tz=utc'))),
    ).toBe(`?${link}&tz=utc`);
  });

  it('kanonische Links bleiben Zeichen für Zeichen gleich', () => {
    for (const link of [
      'sym=BTCUSDT&tf=1m&type=delta&r=auto',
      'sym=ETHUSDT&tf=15m&type=volume&r=20&fp=0&poc=0&imb=1&imbr=250',
      'sym=BTCUSDT&tf=1h&type=delta&r=auto&pm=off&bt=1&btmin=500000',
      'sym=BTCUSDT&tf=1m&type=delta&r=auto&view=tpo&tb=5&tbl=1',
    ]) {
      const u = parsePanelUrl(new URLSearchParams(link));
      expect(serialize(u).slice(1)).toBe(link);
    }
  });

  it('zwei Panels in einer URL stören sich nicht; App-Parameter ohne Präfix', () => {
    const a = parsePanelUrl(new URLSearchParams('sym=BTCUSDT&tf=1m&type=delta&r=auto&sg=1'));
    const b = parsePanelUrl(new URLSearchParams('sym=ETHUSDT&tf=1h&type=volume&r=auto&view=tpo'));
    const search = buildSearch([serialize(a), serialize(b, PANEL_PREFIX.b)], {
      tz: 'utc',
      debug: true,
    });
    expect(search).toBe(
      '?sym=BTCUSDT&tf=1m&type=delta&r=auto&sg=1&b.sym=ETHUSDT&b.tf=1h&b.type=volume&b.r=auto&b.view=tpo&tz=utc&debug',
    );
    const q = new URLSearchParams(search);
    expect(comparable(parsePanelUrl(q))).toEqual(comparable(a));
    expect(comparable(parsePanelUrl(q, PANEL_PREFIX.b))).toEqual(comparable(b));
    expect(parseAppUrl(q)).toEqual({ tz: 'utc', debug: true });
  });

  it('Standardwerte und Einzelheiten', () => {
    const u = parsePanelUrl(new URLSearchParams(''));
    expect(u).toMatchObject({ sym: 'BTCUSDT', tf: '1m', r: 'auto', view: 'chart', at: null });
    expect(u.symParam).toBeNull();
    expect(u.fpo).toEqual(FOOTPRINT_DEFAULTS);
    expect(u.tpo).toEqual(TPO_DEFAULTS);
    expect(parsePanelUrl(new URLSearchParams('at=1761552000')).at).toBe(1761552000);
    expect(parsePanelUrl(new URLSearchParams('at=abc')).at).toBeNull();
    expect(parseRowMode('0')).toBe('auto');
    expect(parseRowMode('05')).toBe('auto');
    expect(parseRowMode('20')).toBe('20');
    expect(prefixQuery('&a=1&b', 'b.')).toBe('&b.a=1&b.b');
    expect(prefixQuery('&a=1', '')).toBe('&a=1');
    expect([...scopedParams(new URLSearchParams('a=1&b.a=2&b.=3'), 'b.')]).toEqual([['a', '2']]);
    expect([...scopedParams(new URLSearchParams('a=1&b.a=2'), '')]).toEqual([['a', '1']]);
    expect(appQuery({ tz: 'local', debug: false })).toBe('');
    expect(buildSearch([], { tz: 'utc', debug: false })).toBe('?tz=utc');
  });

  it('Symbol mit Sonderzeichen wird kodiert und zurückgelesen', () => {
    const u = parsePanelUrl(new URLSearchParams('sym=1000PEPE%26X'));
    expect(u.sym).toBe('1000PEPE&X');
    const q = serialize(u, PANEL_PREFIX.b);
    expect(parsePanelUrl(new URLSearchParams(q), PANEL_PREFIX.b).sym).toBe('1000PEPE&X');
  });
});
