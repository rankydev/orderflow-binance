// CVD-Divergenz-Ebene (Beobachtung, Regel cvd-div-1; docs/KONZEPT-CVD-DIVERGENZ.md, docs/CVD-DIVERGENZ-API.md):
// reine Teile – URL-Parameter, Blöcke, Auswahl der sichtbaren Marker, Bündeln gleichzeitiger Marker, Texte
// (Legende, Tooltip, Bänder). Keine DOM-/Chart-Abhängigkeit (unit-getestet in test/cvddiv.test.ts).
//
// Namensraum der URL: `dv…` gehört dieser Ebene: dv=1 (an), dvq=<%> (Schwelle, nur abweichend vom Standard 5),
// dvx=1 (4-h-Beobachtung), dvh=1 (ausgeblendete zeigen). Ohne dv=1 steht nichts in der URL (alte Links unverändert).
//
// Darstellung (Entscheidung des Nutzers): verworfene, abgelaufene und „keine Aussage"-Marker sind standardmäßig
// ausgeblendet; die Legende nennt neutral „n sichtbar · m ausgeblendet" – nie eine Quote oder Prozentzahl über
// bestätigt/verworfen.
import { exactDecimal, groupDecimal } from '../format.ts';

export const DV_Q_STEPS: readonly number[] = [3, 5, 8, 12];
export const DV_DEFAULT_Q = 5;
/** Größter Zeitrahmen mit Markern (s): darüber sind Minuten-Marker nicht sinnvoll lesbar (Ebene ruht mit Hinweis). */
export const DV_MAX_TF_SEC = 3600;
/** Blockgröße der Anfragen (UTC-Tage) */
export const DV_BLOCK_DAYS = 7;
export const DAY_MS = 86_400_000;

export const DV_LABEL = 'CVD-Divergenz';
export const DV_NOTE = 'Beobachtung, kein Signal – Aussagekraft ungeprüft';

export interface DvParams {
  on: boolean;
  /** Schwelle q in % (Stufe aus DV_Q_STEPS) */
  q: number;
  /** 4-h-Beobachtung zuschalten */
  ext: boolean;
  /** ausgeblendete (verworfen/abgelaufen/keine Aussage) blass zeigen */
  hidden: boolean;
}

export const DV_DEFAULT_PARAMS: DvParams = {
  on: false,
  q: DV_DEFAULT_Q,
  ext: false,
  hidden: false,
};

export function parseDvParams(q: URLSearchParams): DvParams {
  const qv = Number(q.get('dvq'));
  return {
    on: q.get('dv') === '1',
    q: DV_Q_STEPS.includes(qv) ? qv : DV_DEFAULT_Q,
    ext: q.get('dvx') === '1',
    hidden: q.get('dvh') === '1',
  };
}

/** Query-Teil (mit &): nur wenn an; Standardwerte fehlen. */
export function dvParamsQuery(p: DvParams): string {
  if (!p.on) return '';
  return (
    '&dv=1' +
    (p.q !== DV_DEFAULT_Q ? `&dvq=${p.q}` : '') +
    (p.ext ? '&dvx=1' : '') +
    (p.hidden ? '&dvh=1' : '')
  );
}

// ---------------------------------------------------------------- Antwort (docs/CVD-DIVERGENZ-API.md)

export type DvKind = 'pdh' | 'pdl' | 'vah' | 'val' | 'hi4' | 'lo4';
export type DvState = 'vorlaeufig' | 'bestaetigt' | 'verworfen' | 'abgelaufen' | 'keine_aussage';

export interface DvMarker {
  day: number;
  kind: DvKind;
  side: 'up' | 'down';
  level: number;
  band: number;
  t1: number;
  p1: number;
  start2: number;
  t2: number;
  p2: number;
  dC: number;
  vol: number;
  r: number;
  c0: number;
  x: number;
  state: DvState;
  tProv: number;
  tDecided: number | null;
  reason: 'weiter' | 'luecke' | null;
}

export interface DvBody {
  kind: 'cvd-div';
  sym: string;
  from: number;
  to: number;
  rule: string;
  constantsSha256: string;
  params: { q: number; ext: boolean; frozen: boolean };
  priceDecimals: number;
  qtyDecimals: number;
  days: {
    day: number;
    levels: Record<string, number | null> | null;
    data: boolean;
    final: boolean;
    /** der Tag selbst endgültig importiert (fehlt bei älteren Antworten → aus `final`) */
    immutable?: boolean;
  }[];
  markers: DvMarker[];
  gaps: { from: number; to: number }[];
  computedTo: number | null;
  dataVersion: string;
  final: boolean;
}

/** Antwort prüfen (Form, passende Anfrage); wirft bei Abweichung. */
export function parseDvBody(text: string, want: { sym: string; from: number; to: number }): DvBody {
  const b = JSON.parse(text) as DvBody;
  if (b.kind !== 'cvd-div' || !Array.isArray(b.markers) || !Array.isArray(b.days))
    throw new Error('keine CVD-Divergenz-Antwort');
  if (b.sym !== want.sym || b.from !== want.from || b.to !== want.to)
    throw new Error('Antwort passt nicht zur Anfrage');
  return b;
}

// ---------------------------------------------------------------- Blöcke

/** Block c umfasst die Tage [c · 7, c · 7 + 7). */
export function dvBlockRange(c: number): { from: number; to: number } {
  return { from: c * DV_BLOCK_DAYS * DAY_MS, to: (c + 1) * DV_BLOCK_DAYS * DAY_MS };
}

/**
 * Gewünschte Blöcke für den sichtbaren Bereich [fromMs, toMs): alle überlappenden (Priorität 0) und je einer
 * davor/danach (1), begrenzt auf den Datenbereich.
 */
export function dvWantedBlocks(
  fromMs: number,
  toMs: number,
  dataFrom: number,
  dataTo: number,
): { c: number; priority: number }[] {
  if (!(toMs > fromMs) || !(dataTo > dataFrom)) return [];
  const span = DV_BLOCK_DAYS * DAY_MS;
  const cMin = Math.floor(dataFrom / span);
  const cMax = Math.floor((dataTo - 1) / span);
  const a = Math.max(Math.floor(fromMs / span), cMin);
  const b = Math.min(Math.floor((toMs - 1) / span), cMax);
  if (a > b) return [];
  const out: { c: number; priority: number }[] = [];
  for (let c = a; c <= b; c++) out.push({ c, priority: 0 });
  if (a - 1 >= cMin) out.push({ c: a - 1, priority: 1 });
  if (b + 1 <= cMax) out.push({ c: b + 1, priority: 1 });
  return out;
}

// ---------------------------------------------------------------- Auswahl, Bündeln

export const DV_SHOWN_STATES: readonly DvState[] = ['vorlaeufig', 'bestaetigt'];
export const isDvShown = (s: DvState): boolean => DV_SHOWN_STATES.includes(s);

/** Ein gezeichneter Marker: gleichzeitige Marker derselben Seite (gleiche Minute „vorläufig") gebündelt. */
export interface DvGroup {
  /** führender Marker (Level-Reihenfolge pdh, pdl, vah, val, hi4, lo4) */
  m: DvMarker;
  /** alle Level-Arten im Bündel */
  kinds: DvKind[];
  /** sichtbar (vorläufig/bestätigt) oder ausgeblendet (nur mit „ausgeblendete zeigen") */
  shown: boolean;
}

const KIND_ORDER: readonly DvKind[] = ['pdh', 'pdl', 'vah', 'val', 'hi4', 'lo4'];

export function dvGroups(markers: readonly DvMarker[]): DvGroup[] {
  const by = new Map<string, DvMarker[]>();
  for (const m of markers) {
    const k = `${m.side}|${m.tProv}`;
    const a = by.get(k);
    if (a) a.push(m);
    else by.set(k, [m]);
  }
  const out: DvGroup[] = [];
  for (const ms of by.values()) {
    ms.sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
    // sichtbar, wenn einer der Marker im Bündel sichtbar ist (gleiche Minute, gleiche Seite, eigene Schranken)
    const lead = ms.find((m) => isDvShown(m.state)) ?? ms[0]!;
    out.push({ m: lead, kinds: ms.map((m) => m.kind), shown: isDvShown(lead.state) });
  }
  return out.sort((a, b) => a.m.tProv - b.m.tProv || a.m.side.localeCompare(b.m.side));
}

/** Zählung für die Legende (nur Mengen, keine Quote). */
export interface DvCounts {
  shown: number;
  /** verworfen oder abgelaufen */
  hidden: number;
  /** keine Aussage (Datenlücke vor der Entscheidung) */
  noStatement: number;
  /** davon noch offen (vorläufig) */
  open: number;
}

export function dvCounts(groups: readonly DvGroup[]): DvCounts {
  const c: DvCounts = { shown: 0, hidden: 0, noStatement: 0, open: 0 };
  for (const g of groups) {
    if (g.shown) {
      c.shown++;
      if (g.m.state === 'vorlaeufig') c.open++;
    } else if (g.m.state === 'keine_aussage') c.noStatement++;
    else c.hidden++;
  }
  return c;
}

/** Legendenzeile (neutral, ohne Quote). */
export function dvLegendText(c: DvCounts): string {
  const parts = [`${c.shown} sichtbar${c.open > 0 ? ` (${c.open} vorläufig)` : ''}`];
  parts.push(`${c.hidden} ausgeblendet (verworfen/abgelaufen)`);
  if (c.noStatement > 0) parts.push(`${c.noStatement} ohne Aussage (Datenlücke)`);
  return parts.join(' · ');
}

// ---------------------------------------------------------------- Texte

export const DV_KIND_TEXT: Readonly<Record<DvKind, string>> = {
  pdh: 'Vortageshoch',
  pdl: 'Vortagestief',
  vah: 'VAH Vortag',
  val: 'VAL Vortag',
  hi4: '4-h-Hoch',
  lo4: '4-h-Tief',
};

export const DV_STATE_TEXT: Readonly<Record<DvState, string>> = {
  vorlaeufig: 'vorläufig (noch offen)',
  bestaetigt:
    'bestätigt – der Kurs kam danach zuerst 3 Minutenspannen zurück (kein Treffer, nur Beschreibung)',
  verworfen: 'verworfen – der Kurs lief danach zuerst 3 Minutenspannen weiter',
  abgelaufen: 'abgelaufen – 60 min ohne Entscheidung',
  keine_aussage: 'keine Aussage – Datenlücke vor der Entscheidung',
};

/**
 * Zahlen wie im Rest der App (OHLC-Zeile, CVD-Tooltip): Punkt als Dezimaltrenner, Tausender als schmales Leerzeichen.
 * Preis exakt mit allen Preisstellen ohne Gruppen („78057.60"); Menge auf eine Nachkommastelle gerundet und
 * gruppiert („809.9", „1 234.5") – eine Nachkommastelle kann nie als Tausenderpunkt gelesen werden.
 */
export const dvPx = (v: number, pd: number): string => exactDecimal(v, pd);
export function dvQty(lots: number, qd: number): string {
  if (qd <= 0) return groupDecimal(exactDecimal(lots, 0));
  // unter einer ganzen Einheit alle Stellen („0.040"), sonst würde daraus „0.0"
  if (Math.abs(lots) < 10 ** qd) return exactDecimal(lots, qd);
  const tenths = Math.round(lots / 10 ** (qd - 1));
  return groupDecimal(exactDecimal(tenths, 1));
}
export const dvPct = (r: number): string => `${(Math.abs(r) * 100).toFixed(1)} %`;
const px = dvPx;

/**
 * Tooltip in Alltagssprache. `time(ms)` formatiert eine Uhrzeit (Anzeigezone); `base` = Basiswährung (BTC).
 */
export function dvTooltip(
  g: DvGroup,
  o: { pd: number; qd: number; base: string; time: (ms: number) => string },
): string {
  const m = g.m;
  const up = m.side === 'up';
  const levels = g.kinds.map((k) => DV_KIND_TEXT[k]).join(' + ');
  const net = dvQty(Math.abs(m.dC), o.qd);
  const share = dvPct(m.r);
  const flow = up
    ? `Preis wieder am Level, netto ${net} ${o.base} weniger gekauft als verkauft (CVD −${net}) = ${share} des Volumens dazwischen`
    : `Preis wieder am Level, netto ${net} ${o.base} mehr gekauft als verkauft (CVD +${net}) = ${share} des Volumens dazwischen`;
  const extreme = up ? 'Hoch' : 'Tief';
  const decided =
    m.tDecided !== null && m.state !== 'vorlaeufig' ? ` (seit ${o.time(m.tDecided)})` : '';
  return (
    `${DV_LABEL} (${DV_NOTE}) · ${levels} ${px(m.level, o.pd)} · ` +
    `1. Test ${o.time(m.t1)}, ${extreme} ${px(m.p1, o.pd)} · ` +
    `Zweittest ${o.time(m.t2)}, ${extreme} beim Marker ${px(m.p2, o.pd)} · ${flow} · ` +
    `vorläufig seit ${o.time(m.tProv)} · Zustand: ${DV_STATE_TEXT[m.state]}${decided}`
  );
}

/** Bänder „keine Aussage" (Lücken, Tage ohne Vortags-Level, noch nicht gerechnet) aus den Antworten. */
export function dvBands(
  bodies: readonly DvBody[],
  now: number,
): { from: number; to: number; reason: string }[] {
  const out: { from: number; to: number; reason: string }[] = [];
  for (const b of bodies) {
    for (const g of b.gaps) out.push({ from: g.from, to: g.to, reason: 'Datenlücke' });
    for (const d of b.days)
      if (d.data && d.levels === null)
        out.push({
          from: d.day * DAY_MS,
          to: (d.day + 1) * DAY_MS,
          reason: 'kein Vortag (keine Level)',
        });
    // nur am laufenden Tag: zwischen der letzten gerechneten Minute und jetzt (Tage ohne Daten: kein Band)
    const end = Math.min(b.to, now - (now % 60_000));
    if (b.computedTo !== null && !b.final && now - b.computedTo < DAY_MS && b.computedTo < end)
      out.push({ from: b.computedTo, to: end, reason: 'noch nicht gerechnet' });
  }
  return out.sort((a, z) => a.from - z.from);
}

// ---------------------------------------------------------------- Nachladen des laufenden Tags

/** Nachladen kurz nach jedem Minutenschluss (der Server hat die Minute dann in der Regel geschrieben). */
export const DV_TICK_DELAY_MS = 5_000;

/** Letzter Nachlade-Zeitpunkt ≤ now: Minutengrenze + 5 s (Uhrzeit, kein Driften). */
export function dvLastTick(now: number): number {
  return Math.floor((now - DV_TICK_DELAY_MS) / 60_000) * 60_000 + DV_TICK_DELAY_MS;
}
/** Nächster Nachlade-Zeitpunkt > now. */
export function dvNextTick(now: number): number {
  return dvLastTick(now) + 60_000;
}
/** Nicht finaler Block neu laden? Ja, wenn er vor dem letzten Takt geladen wurde. */
export function dvNeedsReload(loadedAtWall: number, now: number): boolean {
  return loadedAtWall < dvLastTick(now);
}

// ---------------------------------------------------------------- Linie in der CVD-Fläche

/**
 * Endpunkte der Verbindungslinie in der CVD-Fläche (Werte in Basiswährung): der zweite Punkt liegt auf der
 * angezeigten Linie (Wert am Bar des Zweittests), der erste bei „zweiter − ΔC". Die gezeichnete Höhendifferenz ist
 * damit immer genau ΔC aus dem Tooltip – unabhängig von Tagesreset, Sitzungsbeginn oder Modus „fortlaufend" (dort
 * kann die angezeigte Linie am ersten Punkt anders stehen, weil sie dazwischen neu bei null begann).
 */
export function dvCvdSegment(
  v2: number | null,
  dCLots: number,
  qd: number,
): { v1: number; v2: number } | null {
  if (v2 === null || !Number.isFinite(v2)) return null;
  return { v1: v2 - dCLots / 10 ** qd, v2 };
}

/**
 * Erster Punkt (xa, ya) außerhalb der Fläche [m, H − m]: Ende der Linie dort, wo sie vom zweiten Punkt (xb, yb, in
 * der Fläche) aus den Rand schneidet; clipped = Rand oder null (Punkt sichtbar).
 */
export function dvClipToPane(
  xa: number,
  ya: number,
  xb: number,
  yb: number,
  H: number,
  m = 0,
): { x: number; y: number; clipped: 'top' | 'bottom' | null } {
  const lo = m;
  const hi = H - m;
  if (ya >= lo && ya <= hi) return { x: xa, y: ya, clipped: null };
  const edge = ya < lo ? lo : hi;
  const t = ya === yb ? 1 : (edge - yb) / (ya - yb);
  return {
    x: xb + (xa - xb) * Math.max(0, Math.min(1, t)),
    y: edge,
    clipped: ya < lo ? 'top' : 'bottom',
  };
}

// ---------------------------------------------------------------- vorläufige Tage

/**
 * Tage im Bereich [a, z) mit Daten, die selbst noch nicht endgültig importiert sind (live geschrieben – der
 * Tagesimport kann Minuten ersetzen). Nicht gemeint: endgültige Tage, deren Nachbartag noch offen ist.
 */
export function dvProvisionalDays(bodies: readonly DvBody[], a: number, z: number): number[] {
  const out = new Set<number>();
  for (const b of bodies)
    for (const d of b.days)
      if (d.data && !(d.immutable ?? d.final) && (d.day + 1) * DAY_MS > a && d.day * DAY_MS < z)
        out.add(d.day);
  return [...out].sort((x, y) => x - y);
}
