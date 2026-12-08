// Ebene „CVD-Divergenz" (cvddiv/model.ts): URL (alte Links unverändert), Blöcke, Auswahl/Bündeln, neutrale
// Legende ohne Quote, Tooltip in Alltagssprache, Bänder „keine Aussage", Antwortprüfung.
import { describe, expect, it } from 'vitest';
import { afterEach, vi } from 'vitest';
import { DvLayer, type DvHost } from '../src/lib/cvddiv/layer.ts';
import {
  DAY_MS,
  DV_DEFAULT_PARAMS,
  dvClipToPane,
  dvCvdSegment,
  dvLastTick,
  dvNeedsReload,
  dvNextTick,
  dvProvisionalDays,
  dvPct,
  dvPx,
  dvQty,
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
    expect(t).toContain('Vortageshoch 92000.00');
    expect(t).toContain('1. Test 14:02, Hoch 92020.00');
    expect(t).toContain('Zweittest 14:31, Hoch beim Marker 92035.00');
    expect(t).toContain('netto 230.0 BTC weniger gekauft als verkauft');
    expect(t).toContain('= 5.8 % des Volumens dazwischen');
    expect(t).toContain('vorläufig seit 14:32');
    expect(t).toContain('Beobachtung, kein Signal');
    // einheitlich Punkt als Dezimaltrenner (wie OHLC-Zeile und CVD-Tooltip), nie Komma zwischen Ziffern
    expect(t).not.toMatch(/\d,\d/);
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
    expect(d).toContain('mehr gekauft als verkauft (CVD +50.0)');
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

describe('Zahlenformat', () => {
  it('Preis exakt mit Punkt, Menge auf eine Nachkommastelle gruppiert, Anteil mit Punkt', () => {
    expect(dvPx(7_805_760, 2)).toBe('78057.60');
    expect(dvPx(345_678, 3)).toBe('345.678');
    expect(dvQty(809_854, 3)).toBe('809.9');
    expect(dvQty(1_234_449, 3)).toBe('1\u202f234.4');
    expect(dvQty(40, 3)).toBe('0.040');
    expect(dvQty(999, 3)).toBe('0.999');
    expect(dvQty(1_000, 3)).toBe('1.0');
    expect(dvQty(12, 0)).toBe('12');
    expect(dvPct(-0.1789)).toBe('17.9 %');
  });
});

describe('Takt des Nachladens', () => {
  const M = 60_000;
  it('Takt = Minutengrenze + 5 s aus der Uhrzeit (kein Driften)', () => {
    expect(dvLastTick(10 * M + 4_999)).toBe(9 * M + 5_000);
    expect(dvLastTick(10 * M + 5_000)).toBe(10 * M + 5_000);
    expect(dvNextTick(10 * M + 5_000)).toBe(11 * M + 5_000);
    expect(dvNextTick(10 * M + 59_999)).toBe(11 * M + 5_000);
  });
  it('neu laden, sobald seit dem Laden ein Takt vergangen ist – nicht erst nach 2 Minuten', () => {
    // geladen 10:00:06 (nach dem Takt 10:00:05) → nicht vor 10:01:05, dann ja
    expect(dvNeedsReload(10 * M + 6_000, 11 * M + 4_000)).toBe(false);
    expect(dvNeedsReload(10 * M + 6_000, 11 * M + 5_000)).toBe(true);
    // geladen kurz vor dem Takt → schon am Takt neu
    expect(dvNeedsReload(11 * M + 4_000, 11 * M + 5_000)).toBe(true);
  });
});

describe('Linie in der CVD-Fläche', () => {
  it('zweiter Punkt auf der Linie, erster bei „zweiter − ΔC" (Höhe = ΔC, auch über einen Reset)', () => {
    // angezeigter Wert am Zweittest −50 (nach Tagesreset), ΔC = +122.959 BTC → erster Punkt −172.959
    expect(dvCvdSegment(-50, 122_959, 3)).toEqual({ v1: -50 - 122.959, v2: -50 });
    const s = dvCvdSegment(800, -230_000, 3)!;
    expect(s.v2 - s.v1).toBeCloseTo(-230, 9);
    expect(dvCvdSegment(null, 1, 3)).toBeNull();
    expect(dvCvdSegment(Number.NaN, 1, 3)).toBeNull();
  });
});

describe('Begrenzung der CVD-Linie auf die Fläche', () => {
  it('erster Punkt sichtbar: unverändert; außerhalb: Schnitt mit dem Rand, Seite benannt', () => {
    expect(dvClipToPane(10, 50, 110, 80, 100)).toEqual({ x: 10, y: 50, clipped: null });
    // von (110, 80) nach (10, 280): Unterkante 100 nach 1/10 des Wegs → x = 100
    expect(dvClipToPane(10, 280, 110, 80, 100)).toEqual({ x: 100, y: 100, clipped: 'bottom' });
    // nach oben über den Rand (Rand 3 px): Schnitt bei y = 3
    const t = dvClipToPane(10, -120, 110, 80, 100, 3);
    expect(t.clipped).toBe('top');
    expect(t.y).toBe(3);
    expect(t.x).toBeCloseTo(110 - (100 * 77) / 200, 9);
  });
});

describe('vorläufige Tage', () => {
  it('Tage mit Daten, nicht final, im Bereich', () => {
    const b = {
      days: [
        { day: D, levels: null, data: true, final: true },
        { day: D + 1, levels: null, data: true, final: false },
        { day: D + 2, levels: null, data: false, final: false },
        // endgültig importiert, nur der Nachbartag offen → nicht „vorläufig"
        { day: D + 3, levels: null, data: true, final: false, immutable: true },
        { day: D + 4, levels: null, data: true, final: false, immutable: false },
      ],
    } as unknown as DvBody;
    expect(dvProvisionalDays([b], T, T + 5 * DAY_MS)).toEqual([D + 1, D + 4]);
    expect(dvProvisionalDays([b], T, T + DAY_MS)).toEqual([]);
  });
});

describe('DvLayer: Laden und Takt', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function setup(now: number) {
    vi.useFakeTimers({ now, toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    const urls: string[] = [];
    const fetchFn = async (u: string) => {
      urls.push(u);
      const q = new URL(u, 'http://x').searchParams;
      const from = Number(q.get('from'));
      const to = Number(q.get('to'));
      const body: DvBody = {
        kind: 'cvd-div',
        sym: 'BTCUSDT',
        from,
        to,
        rule: 'cvd-div-1',
        constantsSha256: 'x',
        params: { q: 5, ext: false, frozen: true },
        priceDecimals: 2,
        qtyDecimals: 3,
        days: [],
        markers: [],
        gaps: [],
        computedTo: null,
        dataVersion: 'v',
        final: to <= now - DAY_MS, // Block mit „heute" nicht final
      };
      return new Response(JSON.stringify(body), { status: 200 });
    };
    const host: DvHost = {
      chart: {} as never,
      apiBase: '',
      sym: () =>
        ({
          name: 'BTCUSDT',
          priceDecimals: 2,
          qtyDecimals: 3,
          dataFrom: now - 30 * DAY_MS,
          dataTo: now,
        }) as never,
      tfSec: () => 60,
      items: () => [],
      visibleTimeRange: () => [(now - 3_600_000) / 1000, now / 1000],
      priceToY: () => null,
      cvdValue: () => null,
      cvdToY: () => null,
      serverHasLayer: () => true,
      busy: () => false,
      gestureActive: () => false,
    };
    const layer = new DvLayer(host, fetchFn);
    layer.enabled = true;
    return { layer, urls };
  }

  it('lädt 7-Tage-Blöcke; den offenen Block kurz nach jedem Minutenschluss neu, sonst nicht', async () => {
    const now = Date.UTC(2026, 7, 26, 10, 0, 20); // 10:00:20
    const { layer, urls } = setup(now);
    layer.frame();
    await vi.advanceTimersByTimeAsync(10);
    const first = urls.length;
    expect(first).toBeGreaterThan(0);
    expect(urls.every((u) => /from=\d+&to=\d+/.test(u))).toBe(true);
    const span = urls.map((u) => {
      const q = new URL(u, 'http://x').searchParams;
      return (Number(q.get('to')) - Number(q.get('from'))) / DAY_MS;
    });
    expect(new Set(span)).toEqual(new Set([7]));
    // bis 10:01:04 nichts Neues
    await vi.advanceTimersByTimeAsync(44_000);
    expect(urls.length).toBe(first);
    // am Takt 10:01:05: genau der offene Block neu
    await vi.advanceTimersByTimeAsync(1_500);
    expect(urls.length).toBe(first + 1);
    // und eine Minute später wieder (kein Ausfall jeder zweiten Minute)
    await vi.advanceTimersByTimeAsync(60_000);
    expect(urls.length).toBe(first + 2);
    layer.destroy();
  });

  it('verborgener Tab: kein minütliches Nachladen', async () => {
    const now = Date.UTC(2026, 7, 26, 10, 0, 20);
    const listeners: (() => void)[] = [];
    const doc = {
      hidden: false,
      addEventListener: (_: string, f: () => void) => listeners.push(f),
      removeEventListener: () => {},
    };
    vi.stubGlobal('document', doc);
    const { layer, urls } = setup(now);
    layer.frame();
    await vi.advanceTimersByTimeAsync(10);
    const first = urls.length;
    doc.hidden = true;
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(urls.length).toBeLessThanOrEqual(first + 1); // höchstens ein schon geplanter Takt
    const hiddenCount = urls.length;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(urls.length).toBe(hiddenCount);
    // wieder sichtbar: sofort nachladen
    doc.hidden = false;
    for (const f of listeners) f();
    await vi.advanceTimersByTimeAsync(10);
    expect(urls.length).toBe(hiddenCount + 1);
    layer.destroy();
  });
});
