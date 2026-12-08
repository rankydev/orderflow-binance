// Ebene „CVD-Divergenz" (cvddiv/model.ts): URL (alte Links unverändert), Blöcke, Auswahl/Bündeln, neutrale
// Legende ohne Quote, Tooltip in Alltagssprache, Bänder „keine Aussage", Antwortprüfung.
import { describe, expect, it } from 'vitest';
import {
  DAY_MS,
  DV_DEFAULT_PARAMS,
  dvBands,
  dvBlockRange,
  dvCounts,
  dvGroups,
  dvLegendText,
  dvParamsQuery,
  dvTooltip,
  dvWantedBlocks,
  parseDvBody,
  parseDvParams,
  type DvBody,
  type DvMarker,
} from '../src/lib/cvddiv/model.ts';
import { panelQuery, parsePanelUrl, PANEL_PREFIX } from '../src/lib/url-state.ts';

const D = 20_700;
const T = D * DAY_MS;
const MIN = 60_000;

const mk = (over: Partial<DvMarker> = {}): DvMarker => ({
  day: D,
  kind: 'pdh',
  side: 'up',
  level: 9_200_000,
  band: 4_600,
  t1: T + 14 * 3_600_000 + 2 * MIN,
  p1: 9_202_000,
  start2: T + 14 * 3_600_000 + 31 * MIN,
  t2: T + 14 * 3_600_000 + 31 * MIN,
  p2: 9_203_500,
  dC: -230_000,
  vol: 4_000_000,
  r: -0.0575,
  c0: 9_201_000,
  x: 12_000,
  state: 'vorlaeufig',
  tProv: T + 14 * 3_600_000 + 32 * MIN,
  tDecided: null,
  reason: null,
  ...over,
});

describe('URL', () => {
  it('aus = nichts in der URL; an mit Standard = nur dv=1; Abweichungen kurz', () => {
    expect(dvParamsQuery(DV_DEFAULT_PARAMS)).toBe('');
    expect(dvParamsQuery({ ...DV_DEFAULT_PARAMS, on: true })).toBe('&dv=1');
    expect(dvParamsQuery({ on: true, q: 8, ext: true, hidden: true })).toBe(
      '&dv=1&dvq=8&dvx=1&dvh=1',
    );
    expect(parseDvParams(new URLSearchParams('dv=1&dvq=8&dvx=1&dvh=1'))).toEqual({
      on: true,
      q: 8,
      ext: true,
      hidden: true,
    });
    // ungültige Schwelle → Standard
    expect(parseDvParams(new URLSearchParams('dv=1&dvq=4')).q).toBe(5);
  });

  it('Panel-URL: Rundlauf mit und ohne Präfix; alte Links bleiben Zeichen für Zeichen gleich', () => {
    const old = 'sym=BTCUSDT&tf=1m&type=delta&r=auto&rf=1&rfmin=100000';
    const u = parsePanelUrl(new URLSearchParams(old));
    expect(u.dv).toEqual(DV_DEFAULT_PARAMS);
    const out = (x: ReturnType<typeof parsePanelUrl>, prefix = '') =>
      panelQuery(
        {
          sym: x.sym,
          tf: x.tf,
          r: x.r,
          fpo: x.fpo,
          prof: x.prof,
          bt: x.bt,
          btFloor: null,
          rf: x.rf,
          dv: x.dv,
          view: x.view,
          tpo: x.tpo,
        },
        prefix,
      );
    expect(out(u).slice(1)).toBe(old);
    const on = parsePanelUrl(new URLSearchParams(`${old}&dv=1&dvq=12&dvh=1`));
    expect(out(on).slice(1)).toBe(`${old}&dv=1&dvq=12&dvh=1`);
    const b = parsePanelUrl(new URLSearchParams(out(on, PANEL_PREFIX.b)), PANEL_PREFIX.b);
    expect(b.dv).toEqual({ on: true, q: 12, ext: false, hidden: true });
  });
});

describe('Blöcke', () => {
  it('Blöcke zu 7 UTC-Tagen; sichtbar mit Priorität 0, Nachbarn 1, im Datenbereich', () => {
    expect(dvBlockRange(3)).toEqual({ from: 21 * DAY_MS, to: 28 * DAY_MS });
    const b = dvWantedBlocks(10 * DAY_MS, 16 * DAY_MS, 0, 100 * DAY_MS);
    expect(b).toEqual([
      { c: 1, priority: 0 },
      { c: 2, priority: 0 },
      { c: 0, priority: 1 },
      { c: 3, priority: 1 },
    ]);
    expect(dvWantedBlocks(10 * DAY_MS, 11 * DAY_MS, 9 * DAY_MS, 12 * DAY_MS)).toEqual([
      { c: 1, priority: 0 },
    ]);
    expect(dvWantedBlocks(5, 5, 0, 10)).toEqual([]);
  });
});

describe('Auswahl, Bündeln, Legende', () => {
  it('gleiche Seite und Minute → ein Bündel mit allen Level-Arten; sichtbar, wenn einer sichtbar ist', () => {
    const g = dvGroups([
      mk({ kind: 'vah' }),
      mk({ kind: 'pdh', state: 'verworfen', reason: 'weiter' }),
      mk({ side: 'down', kind: 'pdl' }),
    ]);
    expect(g).toHaveLength(2);
    const up = g.find((x) => x.m.side === 'up')!;
    expect(up.kinds).toEqual(['pdh', 'vah']);
    expect(up.shown).toBe(true);
    expect(up.m.kind).toBe('vah');
  });

  it('Legende: Mengen ohne Quote oder Prozentzahl', () => {
    const groups = dvGroups([
      mk({ tProv: T + 1 * MIN }),
      mk({ tProv: T + 2 * MIN, state: 'bestaetigt' }),
      mk({ tProv: T + 3 * MIN, state: 'verworfen', reason: 'weiter' }),
      mk({ tProv: T + 4 * MIN, state: 'abgelaufen' }),
      mk({ tProv: T + 5 * MIN, state: 'keine_aussage', reason: 'luecke' }),
    ]);
    const c = dvCounts(groups);
    expect(c).toEqual({ shown: 2, hidden: 2, noStatement: 1, open: 1 });
    const t = dvLegendText(c);
    expect(t).toBe(
      '2 sichtbar (1 vorläufig) · 2 ausgeblendet (verworfen/abgelaufen) · 1 ohne Aussage (Datenlücke)',
    );
    expect(t).not.toMatch(/%|Quote|Treffer/);
  });

  it('Tooltip: Level, beide Zeitpunkte, Netto-Delta und Anteil, Zustand, Hinweis', () => {
    const t = dvTooltip(dvGroups([mk()])[0]!, {
      pd: 2,
      qd: 3,
      base: 'BTC',
      time: (ms) => new Date(ms).toISOString().slice(11, 16),
    });
    expect(t).toContain('Vortageshoch 92000,00');
    expect(t).toContain('1. Test 14:02, Hoch 92020,00');
    expect(t).toContain('Zweittest 14:31, Hoch beim Marker 92035,00');
    expect(t).toContain('netto 230.000 BTC weniger gekauft als verkauft');
    expect(t).toContain('= 5,8 % des Volumens dazwischen');
    expect(t).toContain('vorläufig seit 14:32');
    expect(t).toContain('Beobachtung, kein Signal');
    const d = dvTooltip(
      dvGroups([
        mk({
          side: 'down',
          kind: 'val',
          dC: 50_000,
          r: 0.06,
          state: 'bestaetigt',
          tDecided: T + 14 * 3_600_000 + 45 * MIN,
        }),
      ])[0]!,
      { pd: 2, qd: 3, base: 'BTC', time: (ms) => new Date(ms).toISOString().slice(11, 16) },
    );
    expect(d).toContain('VAL Vortag');
    expect(d).toContain('mehr gekauft als verkauft (CVD +50.000)');
    expect(d).toContain('Tief beim Marker');
    expect(d).toContain('bestätigt');
    expect(d).toContain('(seit 14:45)');
  });
});

describe('Antwort und Bänder', () => {
  const body = (over: Partial<DvBody> = {}): DvBody => ({
    kind: 'cvd-div',
    sym: 'BTCUSDT',
    from: T,
    to: T + 7 * DAY_MS,
    rule: 'cvd-div-1',
    constantsSha256: 'x',
    params: { q: 5, ext: false, frozen: true },
    priceDecimals: 2,
    qtyDecimals: 3,
    days: [
      { day: D, levels: { pdh: 1, pdl: 1, vah: 1, val: 1 }, data: true, final: true },
      { day: D + 1, levels: null, data: true, final: true },
    ],
    markers: [],
    gaps: [{ from: T + 3_600_000, to: T + 3_600_000 + 20 * MIN }],
    computedTo: T + 2 * DAY_MS,
    dataVersion: 'v',
    final: false,
    ...over,
  });

  it('parseDvBody prüft Art und passende Anfrage', () => {
    const b = body();
    expect(
      parseDvBody(JSON.stringify(b), { sym: 'BTCUSDT', from: T, to: T + 7 * DAY_MS }).rule,
    ).toBe('cvd-div-1');
    expect(() =>
      parseDvBody(JSON.stringify(b), { sym: 'ETHUSDT', from: T, to: T + 7 * DAY_MS }),
    ).toThrow();
    expect(() => parseDvBody('{"kind":"x"}', { sym: 'BTCUSDT', from: T, to: T })).toThrow();
  });

  it('Bänder: Lücke, Tag ohne Vortags-Level, noch nicht gerechnet bis jetzt', () => {
    const now = T + 2 * DAY_MS + 30 * MIN + 5_000;
    expect(dvBands([body()], now)).toEqual([
      { from: T + 3_600_000, to: T + 3_600_000 + 20 * MIN, reason: 'Datenlücke' },
      { from: T + DAY_MS, to: T + 2 * DAY_MS, reason: 'kein Vortag (keine Level)' },
      { from: T + 2 * DAY_MS, to: T + 2 * DAY_MS + 30 * MIN, reason: 'noch nicht gerechnet' },
    ]);
  });
});
