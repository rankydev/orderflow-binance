// Etappe 5: DrawHost-Adapter der TPO-Ansicht – Zeit ↔ Spalte (Tagesgrenzen, Sitzungs-Offset), Preis
// exakt, Rechteck als Preisband, Zeitanker der im TPO gezeichneten Rechtecke.
import { describe, expect, it } from 'vitest';
import {
  columnX,
  dayOf,
  dayStart,
  tpoBand,
  tpoBandAnchors,
  tpoDrawHost,
  tpoPriceOfY,
  tpoTimeOfX,
  tpoXOfTime,
  tpoYOfPrice,
  type TpoGeom,
} from '../src/lib/drawings/tpo-host.ts';
import { tpoDayOf, tpoDayStart } from '../src/lib/tpo/model.ts';
import { shapeOf } from '../src/lib/drawings/layer.ts';
import { defaultStyle, makeDrawing } from '../src/lib/drawings/model.ts';

const H = 3_600_000;
const D = 20_500; // Tagesnummer (2026-02-16)
const geom = (o: Partial<TpoGeom> = {}): TpoGeom => ({
  pw: 700,
  ph: 400,
  headerH: 18,
  colW: 100,
  scrollPx: 0,
  dLast: D,
  offsetH: 0,
  pTop: 6_000_000,
  pBot: 5_800_000,
  priceDecimals: 2,
  ...o,
});

describe('TPO: Zeit ↔ Spalte', () => {
  it('Tag und Tagesbeginn wie das TPO-Modell (mit Sitzungs-Offset)', () => {
    for (const off of [0, 2, -5, 22]) {
      for (const t of [D * 86_400_000, D * 86_400_000 + 1.5 * H, D * 86_400_000 - 1]) {
        expect(dayOf(t, off)).toBe(tpoDayOf(t, off));
        expect(dayStart(dayOf(t, off), off)).toBe(tpoDayStart(tpoDayOf(t, off), off));
      }
    }
  });
  it('letzter Tag rechts; Anteil des Tages → Lage in der Spalte', () => {
    const g = geom();
    expect(columnX(g, D)).toBe(600);
    expect(columnX(g, D - 1)).toBe(500);
    expect(tpoXOfTime(g, dayStart(D, 0))).toBe(600);
    expect(tpoXOfTime(g, dayStart(D, 0) + 6 * H)).toBe(625);
    expect(tpoXOfTime(g, dayStart(D - 2, 0) + 18 * H)).toBe(475);
    // Verschiebung nach rechts
    expect(tpoXOfTime(geom({ scrollPx: 250 }), dayStart(D, 0))).toBe(850);
  });
  it('Umkehrung exakt (auch an Tagesgrenzen)', () => {
    const g = geom({ offsetH: 2, colW: 137, scrollPx: 61 });
    for (const t of [
      dayStart(D, 2),
      dayStart(D, 2) - 1,
      dayStart(D - 3, 2) + 7 * H + 123_456,
      dayStart(D + 1, 2) + 1,
    ]) {
      expect(tpoTimeOfX(g, tpoXOfTime(g, t))).toBeCloseTo(t, -1);
    }
    expect(tpoTimeOfX(g, columnX(g, D - 1))).toBe(dayStart(D - 1, 2));
  });
  it('Sitzungs-Offset: 01:00 UTC gehört bei Tagesgrenze 02:00 zum Vortag (23/24 der Spalte)', () => {
    const g = geom({ offsetH: 2 });
    const t = D * 86_400_000 + 1 * H; // 01:00 UTC des Kalendertags D
    expect(dayOf(t, 2)).toBe(D - 1);
    expect(tpoXOfTime(g, t)).toBeCloseTo(columnX(g, D - 1) + (23 / 24) * 100, 9);
    // ohne Offset liegt derselbe Zeitpunkt am Anfang der Spalte D
    expect(tpoXOfTime(geom(), t)).toBeCloseTo(600 + 100 / 24, 9);
  });
});

describe('TPO: Preis exakt, Band, Anker', () => {
  it('Preis ↔ y linear über die Preisfläche (unter dem Kopf)', () => {
    const g = geom();
    expect(tpoYOfPrice(g, 6_000_000)).toBe(18);
    expect(tpoYOfPrice(g, 5_800_000)).toBe(418);
    expect(tpoYOfPrice(g, 5_900_000)).toBe(218);
    expect(tpoPriceOfY(g, tpoYOfPrice(g, 5_912_345))).toBeCloseTo(5_912_345, 6);
  });
  it('Rechteck als Preisband über ganze Spalten; Ende genau an der Tagesgrenze zählt zum Vortag', () => {
    const g = geom();
    expect(tpoBand(g, dayStart(D - 2, 0) + 5 * H, dayStart(D, 0) + H)).toEqual([400, 700]);
    expect(tpoBand(g, dayStart(D - 2, 0) + 5 * H, dayStart(D, 0))).toEqual([400, 600]);
    expect(tpoBand(g, dayStart(D, 0) + H, dayStart(D, 0) + H)).toEqual([600, 700]);
    const host = tpoDrawHost(g);
    const r = makeDrawing(
      'BTCUSDT',
      'rect',
      [
        { t: dayStart(D - 1, 0) + 3 * H, p: 5_950_000 },
        { t: dayStart(D - 1, 0) + 9 * H, p: 5_850_000 },
      ],
      defaultStyle('rect'),
      0,
    );
    expect(shapeOf(r, host)?.pts).toEqual([
      { x: 500, y: 118 },
      { x: 600, y: 318 },
    ]);
  });
  it('im TPO gezeichnetes Rechteck: Anker = Beginn des ersten bis Beginn des Tages nach dem letzten', () => {
    const g = geom({ offsetH: 2 });
    const a = dayStart(D - 2, 2) + 5 * H;
    const b = dayStart(D, 2) + 20 * H;
    expect(tpoBandAnchors(g, b, a)).toEqual([dayStart(D - 2, 2), dayStart(D + 1, 2)]);
    // zurück im TPO: genau diese drei Spalten
    const [t0, t1] = tpoBandAnchors(g, a, b);
    expect(tpoBand(g, t0, t1)).toEqual([columnX(g, D - 2), columnX(g, D) + 100]);
  });
  it('Host: angenähert, Preisetikett exakt, Fläche ohne Achse/Fuß', () => {
    const h = tpoDrawHost(geom());
    expect(h.approx).toBe(true);
    expect(h.fmtPrice?.(5_912_345)).toBe('59123.45');
    expect(h.size()).toEqual({ w: 700, h: 418 });
    expect(h.top).toBe(18);
  });
});
