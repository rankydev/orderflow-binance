// Kalibrierung R2 – Auswertungswerkzeug (docs/REFILL-KALIBRIERUNG.md). Arbeitet nur auf Dateien, ohne DB:
//   Episoden + Metadaten je Symbol-Tag aus deploy/refill-export.sh (<SYM>-<TAG>.episodes.csv.gz, <SYM>-<TAG>.meta.txt)
//   aggTrades aus den Binance-Vision-Tagesdateien (wie die Nachrechnung: Archiv, Arbeitsverzeichnis, optional Download
//   mit .CHECKSUM; jede Datei wird gegen ihre CHECKSUM geprüft).
// Die Rechenregeln liegen rein in @orderflow/core/refill (calib.ts); hier nur Lesen, Zusammensetzen, Bericht.
//
// Phasen (Dokument §6/§7/§12) – das Werkzeug liest nur die Tage der Phase:
//   tech      BLIND auf den Einstelltagen: keine Zielgröße, nur Anzahlen, Startabstände, Laufzeit; von allen anderen
//             Tagen nur, ob die Dateien vorhanden sind
//   tune      Einstelltage (alle 8 Symbol-Tage nötig): 24 Zellen, Auswahl §7.1 → selection.json (mit Prüfsumme)
//   test      Prüftage: genau die Zelle aus selection.json (--selection), einmal (Protokoll; Wiederholung nur mit
//             --rerun, im Bericht sichtbar), Entscheidung §7.2, „nicht auswertbar" §7.3
//   followup  Nachmessung 8.–21.12.2026: dieselbe Zelle, dieselben Regeln (§7.4)
// Exit: 0 = Zelle gewählt bzw. Standard ableitbar, 4 = kein Standard ableitbar, 5 = nicht auswertbar.
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { createGunzip } from 'node:zlib';
import { getSymbol, type SymbolSpec } from '@orderflow/core';
import {
  blockOf,
  blocksOfDays,
  bootstrap,
  buildEvents,
  BusyIndex,
  CALIB,
  CALIB_FOLLOWUP_DAYS,
  CALIB_FOLLOWUP_NOT_BEFORE,
  calibConstantsJson,
  CALIB_SYMBOLS,
  CALIB_TEST_DAYS,
  CALIB_TUNE_DAYS,
  CALIB_VERSION,
  calibCells,
  compare,
  consistentDays,
  decide,
  decisionTime,
  Declusterer,
  drawControlB,
  eventContext,
  eventsOfDay,
  firstPassage,
  moveDistance,
  newCellTallies,
  roleIn,
  SecondBars,
  seedOf,
  selectCell,
  sizeStratum,
  startOffset,
  tallyA,
  tallyEvent,
  tallyB,
  touchSeconds,
  type CalibCell,
  type CalibEpisode,
  type CalibEvent,
  type CellSummary,
  type CellTallies,
  type Comparison,
  type EventContext,
  type Outcome,
  type Role,
} from '@orderflow/core/refill';
import { newTradeStats, tradeEvents, type TradeSourceOptions } from './trade-source.ts';

const DAY = 86_400_000;
export type CalibPhase = 'tech' | 'tune' | 'test' | 'followup';
export const EPISODE_HEADER = 't0,t_last,side,px,g,v0,v1,x10,n_trades,flags';
export const EXIT = { OK: 0, NO_STANDARD: 4, NOT_EVALUABLE: 5 } as const;

export interface CalibOptions {
  episodesDir: string;
  outDir: string;
  phase: CalibPhase;
  /** test/followup: Auswahldatei von tune */
  selectionFile?: string | undefined;
  /** test/followup ein zweites Mal rechnen (im Bericht sichtbar) */
  rerun?: boolean | undefined;
  /**
   * Protokoll der Läufe, fester Ort unabhängig vom Exportverzeichnis (Standard:
   * $OF_RELEASE_DIR bzw. ~/.cache/orderflow-binance + /state/refill-calib-protocol.jsonl); Schlüssel Fassung + Phase
   */
  protocolFile?: string | undefined;
  /** Uhr (ms) für die Sperre der Nachmessung vor CALIB_FOLLOWUP_NOT_BEFORE; Standard Date.now() (Tests) */
  now?: number | undefined;
  trades: TradeSourceOptions;
  reps?: number | undefined;
  log?: (s: string) => void;
}

const num = (s: string): number | null => (s === '' ? null : Number(s));
const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
/** Prüfsumme aller Konstanten der Fassung (§7.4). */
export const constantsSha256 = () => sha256(calibConstantsJson());

export interface SymDayMeta {
  symbol: string;
  day: string;
  state: string;
  count: number;
  gaps: { from: number; to: number; reason: string }[];
}

/** Metadatei (Format 1) lesen und gegen die Einheiten des Codes prüfen. */
export function parseMeta(text: string, spec: SymbolSpec, day: string): SymDayMeta {
  const lines = text.split('\n').filter((l) => l.trim());
  if (lines[0] !== 'format|1') throw new Error(`${spec.name} ${day}: Metadatei nicht im Format 1`);
  let state = '';
  let count = -1;
  let sym = false;
  const gaps: SymDayMeta['gaps'] = [];
  for (const l of lines.slice(1)) {
    const f = l.split('|');
    if (f[0] === 'symbol') {
      const [, name, id, pu, qu, tick] = f;
      if (
        name !== spec.name ||
        Number(id) !== spec.symId ||
        Math.abs(Number(pu) * 10 ** spec.priceDecimals - 1) > 1e-9 ||
        Math.abs(Number(qu) * 10 ** spec.qtyDecimals - 1) > 1e-9 ||
        Number(tick) !== spec.tickRefUnits
      )
        throw new Error(`${spec.name} ${day}: Einheiten der Quelle passen nicht zum Code (${l})`);
      sym = true;
    } else if (f[0] === 'status') {
      if (f[1] !== day) throw new Error(`${spec.name} ${day}: Status gehört zu ${f[1]}`);
      state = f[2] ?? '';
    } else if (f[0] === 'gap')
      gaps.push({ from: Number(f[1]), to: Number(f[2]), reason: f[3] ?? '' });
    else if (f[0] === 'count') count = Number(f[1]);
  }
  if (!sym || count < 0 || !state) throw new Error(`${spec.name} ${day}: Metadatei unvollständig`);
  return { symbol: spec.name, day, state, count, gaps };
}

/** Episoden einer Datei lesen (t0 aufsteigend), optional nur t0 < until (liest dann nicht weiter). */
export async function readEpisodes(
  path: string,
  until = Infinity,
): Promise<{ eps: CalibEpisode[]; rows: number }> {
  const stream = createReadStream(path);
  const rl = createInterface({ input: stream.pipe(createGunzip()), crlfDelay: Infinity });
  const eps: CalibEpisode[] = [];
  let rows = 0;
  let first = true;
  let last = -Infinity;
  try {
    for await (const line of rl) {
      if (first) {
        if (line !== EPISODE_HEADER) throw new Error(`${path}: unerwartete Kopfzeile ${line}`);
        first = false;
        continue;
      }
      if (!line) continue;
      const f = line.split(',');
      if (f.length !== 10) throw new Error(`${path}: Zeile mit ${f.length} Feldern`);
      const t0 = Number(f[0]);
      if (t0 >= until) break;
      if (t0 < last) throw new Error(`${path}: nicht nach t0 sortiert`);
      last = t0;
      rows++;
      const side = Number(f[2]);
      if (side !== 1 && side !== 2) throw new Error(`${path}: Seite ${f[2]}`);
      eps.push({
        t0,
        tLast: Number(f[1]),
        side,
        px: Number(f[3]),
        g: Number(f[4]),
        v0: num(f[5]!),
        v1: num(f[6]!),
        x10: num(f[7]!),
        nTrades: Number(f[8]),
        flags: Number(f[9]),
      });
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return { eps, rows };
}

/** Vorhandene Symbol-Tage im Exportverzeichnis. */
export function listSymDays(dir: string): { symbol: string; day: string }[] {
  const out: { symbol: string; day: string }[] = [];
  for (const f of readdirSync(dir)) {
    const m = /^([A-Z0-9]+)-(\d{4}-\d{2}-\d{2})\.episodes\.csv\.gz$/.exec(f);
    if (m && existsSync(metaFile(dir, m[1]!, m[2]!))) out.push({ symbol: m[1]!, day: m[2]! });
  }
  return out.sort((a, b) => a.day.localeCompare(b.day) || a.symbol.localeCompare(b.symbol));
}

const epFile = (dir: string, sym: string, day: string) =>
  join(dir, `${sym}-${day}.episodes.csv.gz`);
const metaFile = (dir: string, sym: string, day: string) => join(dir, `${sym}-${day}.meta.txt`);
const dayStr = (t: number) => new Date(t).toISOString().slice(0, 10);

/** Tage der Phase (§6/§7.4). tech: die Einstelltage. */
export function phaseDays(phase: CalibPhase): readonly string[] {
  if (phase === 'tech' || phase === 'tune') return CALIB_TUNE_DAYS;
  if (phase === 'test') return CALIB_TEST_DAYS;
  return CALIB_FOLLOWUP_DAYS;
}

/** Symbol-Tag gespeichert (Datei da, Metadatei ok/tail_pending)? */
function usable(dir: string, sym: string, day: string): boolean {
  if (!existsSync(epFile(dir, sym, day)) || !existsSync(metaFile(dir, sym, day))) return false;
  try {
    const m = parseMeta(readFileSync(metaFile(dir, sym, day), 'utf8'), getSymbol(sym), day);
    return m.state === 'ok' || m.state === 'tail_pending';
  } catch {
    return false;
  }
}

interface CellTech {
  /** Marker (alle Refill-Ereignisse der Zelle), Kontrolle A (alle) */
  ev: number;
  a: number;
  /** gezählt nach Entclusterung je Horizont */
  evCounted: number[];
  aCounted: number[];
  /** gezählte Ereignisse mit Gegenstück B (nur mit Zielgröße bestimmbar; im Blindlauf: mit ≥ 1 Ziehung) */
  evWithB: number[];
  bDraws: number;
  /** gezählte Fälle (Ereignis + A) ohne vollen Horizont */
  nodata: number[];
  /** Summe der Startabstände (ATR) und Anzahl: Ereignis, A, B */
  off: { ev: [number, number]; a: [number, number]; b: [number, number] };
}

interface Tech {
  symDay: string;
  dataHours: number;
  episodes: number;
  events: number;
  invalid: number;
  otherDay: number;
  boundary: number;
  windowEnd: number;
  noContext: number;
  trades: number;
  tradeFiles: string;
  ms: number;
  rssMb: number;
  cells: Record<string, CellTech>;
}

const newCellTech = (): CellTech => ({
  ev: 0,
  a: 0,
  evCounted: CALIB.HORIZONS_MS.map(() => 0),
  aCounted: CALIB.HORIZONS_MS.map(() => 0),
  evWithB: CALIB.HORIZONS_MS.map(() => 0),
  bDraws: 0,
  nodata: CALIB.HORIZONS_MS.map(() => 0),
  off: { ev: [0, 0], a: [0, 0], b: [0, 0] },
});

/** Einen Symbol-Tag auswerten (Zähler in `tallies` je Zelle und Horizont). */
async function runSymDay(
  opt: CalibOptions,
  spec: SymbolSpec,
  day: string,
  cells: readonly CalibCell[],
  tallies: Map<string, CellTallies[]>,
  split: Map<string, CellTallies[]>,
  blind: boolean,
): Promise<Tech> {
  const t0 = performance.now();
  const dir = opt.episodesDir;
  const dayStart = Date.parse(`${day}T00:00:00Z`);
  const dayEnd = dayStart + DAY;
  const meta = parseMeta(readFileSync(metaFile(dir, spec.name, day), 'utf8'), spec, day);
  if (meta.state !== 'ok' && meta.state !== 'tail_pending')
    throw new Error(`${spec.name} ${day}: Tag nicht gespeichert (state ${meta.state})`);
  const prevDay = dayStr(dayStart - DAY);
  const hasPrev = usable(dir, spec.name, prevDay);
  const cur = await readEpisodes(epFile(dir, spec.name, day));
  if (cur.rows !== meta.count)
    throw new Error(`${spec.name} ${day}: ${cur.rows} Zeilen, Metadatei sagt ${meta.count}`);
  const prev = hasPrev ? (await readEpisodes(epFile(dir, spec.name, prevDay))).eps : [];
  const all = buildEvents([...prev, ...cur.eps]);
  // Datenstunden (30.11. beginnt erst mittags): ab der vollen Stunde der ersten Episode
  const firstT = cur.eps.length ? cur.eps[0]!.t0 : dayEnd;
  const dataHours = Math.max(
    1,
    (dayEnd - Math.max(dayStart, Math.floor(firstT / 3_600_000) * 3_600_000)) / 3_600_000,
  );

  // Preisverlauf: Stunde vor dem Tag (ATR/Volumen) bis Tagesende – kein Kurs eines anderen Tags als Ergebnis
  const from = dayStart - CALIB.VOL_MS - 10 * 60_000;
  const bars = new SecondBars(from, dayEnd);
  const ts = newTradeStats();
  for await (const t of tradeEvents(spec, from, dayEnd, opt.trades, ts)) bars.add(t.T, t.px, t.q);
  for (const f of ts.files)
    if (f.path) {
      const d0 = Date.parse(`${f.day}T00:00:00Z`);
      bars.markAvailable(d0, d0 + DAY);
    }
  bars.finish();

  const tech = evaluateSymDay(
    {
      spec,
      day,
      all,
      hasPrev,
      bars,
      gaps: meta.gaps,
      episodes: cur.rows,
      dataHours,
      trades: ts.used,
      tradeFiles: ts.files.map((f) => `${f.day}:${f.source}`).join(' '),
    },
    cells,
    tallies,
    split,
    blind,
  );
  tech.ms = Math.round(performance.now() - t0);
  tech.rssMb = Math.round(process.memoryUsage().rss / 1048576);
  return tech;
}

/** Eingaben eines Symbol-Tags für die Auswertung (Dateien schon gelesen). */
export interface DayInput {
  spec: Pick<SymbolSpec, 'name' | 'symId' | 'priceDecimals' | 'qtyDecimals' | 'tickRefUnits'>;
  day: string;
  /** Ereignisse aus Vortag + Tag (buildEvents) */
  all: CalibEvent[];
  hasPrev: boolean;
  /** Sekundenkurse ab mindestens 70 min vor Tagesbeginn bis Tagesende (fertig, finish()) */
  bars: SecondBars;
  gaps: { from: number; to: number }[];
  episodes: number;
  dataHours: number;
  trades: number;
  tradeFiles: string;
}

/** Startabstand, ab dem ein Fall in der Zusatzauswertung (§7.5) als „weit" gilt (ATR). */
export const OFFSET_SPLIT_ATR = 1;

/**
 * Der eigentliche Ablauf je Symbol-Tag (rein bis auf Zeitmessung): Ereignisse des Tags, Kontext, Rollen, Entclusterung,
 * Zielgröße, Kontrollen. Zähler gehen in `tallies` (je Zelle und Horizont) und `split` (je Zelle: Hauptwert getrennt
 * nach Startabstand < / ≥ OFFSET_SPLIT_ATR, Zusatzauswertung ohne Einfluss). Auch vom Placebo benutzt.
 */
export function evaluateSymDay(
  inp: DayInput,
  cells: readonly CalibCell[],
  tallies: Map<string, CellTallies[]>,
  split: Map<string, CellTallies[]>,
  blind: boolean,
): Tech {
  const { spec, day, all, hasPrev, bars } = inp;
  const meta = { gaps: inp.gaps };
  const dayStart = Date.parse(`${day}T00:00:00Z`);
  const dayEnd = dayStart + DAY;
  const { events, otherDay, boundary, windowEnd } = eventsOfDay(all, dayStart, dayEnd, hasPrev);

  const unitsPerUsdt = 10 ** (spec.priceDecimals + spec.qtyDecimals);
  const tech: Tech = {
    symDay: `${spec.name} ${day}`,
    dataHours: inp.dataHours,
    episodes: inp.episodes,
    events: events.length,
    invalid: 0,
    otherDay,
    boundary,
    windowEnd,
    noContext: 0,
    trades: inp.trades,
    tradeFiles: inp.tradeFiles,
    ms: 0,
    rssMb: 0,
    cells: Object.fromEntries(cells.map((c) => [c.id, newCellTech()])),
  };
  const H = CALIB.HORIZONS_MS;
  const horizonOk = (start: number, h: number) => {
    const s = bars.idx(start);
    return !bars.missing(s, s + Math.round(h / 1000)) && !Number.isNaN(bars.close[s] ?? NaN);
  };
  // 1. Kontext und Rolle je Zelle; unklare Ereignisse (ungültig, ohne Kontext, Grenze) meidet Kontrolle B
  type Row = { ev: CalibEvent; ctx: EventContext; roles: Role[]; tDec: number };
  const rows: Row[] = [];
  const unknown: CalibEvent[] = [];
  const inDay = new Set(events);
  for (const ev of all)
    if (ev.tFirst >= dayStart && ev.tFirst < dayEnd && !inDay.has(ev)) unknown.push(ev);
  for (const ev of events) {
    if (ev.invalid) {
      tech.invalid++;
      unknown.push(ev);
      continue;
    }
    const ctx = eventContext(bars, ev);
    if (ctx.atr === null || ctx.vol === null || ctx.exc === null) {
      tech.noContext++;
      unknown.push(ev);
      continue;
    }
    rows.push({ ev, ctx, roles: cells.map((c) => roleIn(ev, ctx, c)), tDec: decisionTime(ev) });
  }
  rows.sort((x, y) => x.tDec - y.tDec || x.ev.tFirst - y.ev.tFirst || x.ev.side - y.ev.side);
  // 2. Zielgröße je Fall (einmal, nie im Blindlauf)
  const outCache = new Map<CalibEvent, Outcome[]>();
  const outcomes = (r: Row): Outcome[] => {
    let o = outCache.get(r.ev);
    if (!o) {
      o = H.map((h) =>
        firstPassage(bars, r.ev.side, r.tDec, h, moveDistance(r.ctx.atr!, h, spec.tickRefUnits)),
      );
      outCache.set(r.ev, o);
    }
    return o;
  };
  const touchCache = new Map<CalibEvent, number[]>();
  const bounds = { from: dayStart, to: dayEnd };
  cells.forEach((cell, ci) => {
    const tc = tech.cells[cell.id]!;
    const ct = tallies.get(cell.id)!;
    const sp = split.get(cell.id);
    const PH = CALIB.PRIMARY_H;
    const dc = new Declusterer();
    const busy = ([1, 2] as const).map(
      (s) =>
        new BusyIndex(
          [...rows.filter((r) => r.roles[ci] === 'event').map((r) => r.ev), ...unknown].filter(
            (e) => e.side === s,
          ),
          meta.gaps,
        ),
    );
    for (const r of rows) {
      const role = r.roles[ci];
      if (!role) continue;
      const ev = r.ev;
      const blk = blockOf(ev.tFirst);
      const st = `${spec.name}|${ev.side}|${sizeStratum(ev.notional, unitsPerUsdt)}`;
      const off = startOffset(bars, ev.side, ev.pCore, r.tDec, r.ctx.atr!);
      const grp = role === 'event' ? 'ev' : 'a';
      const half = off !== null && off >= OFFSET_SPLIT_ATR ? 1 : 0;
      if (role === 'event') tc.ev++;
      else tc.a++;
      if (off !== null) {
        tc.off[grp][0] += off;
        tc.off[grp][1]++;
      }
      const counted = H.map((h) => dc.take(`${spec.name}|${grp}`, r.tDec, h));
      counted.forEach((c, i) => {
        if (!c) return;
        if (role === 'event') tc.evCounted[i]!++;
        else tc.aCounted[i]!++;
        if (!horizonOk(r.tDec, H[i]!)) tc.nodata[i]!++;
      });
      if (role === 'ctrlA') {
        if (!blind)
          outcomes(r).forEach((o, i) => {
            if (!counted[i] || o === 'nodata') return;
            tallyA(ct[i]!, blk, st, o);
            if (i === PH && sp) tallyA(sp[half]!, blk, st, o);
          });
        continue;
      }
      if (!counted.some(Boolean)) continue;
      if (!blind)
        outcomes(r).forEach((o, i) => {
          if (!counted[i] || o === 'nodata') return;
          tallyEvent(ct[i]!, blk, st, o);
          if (i === PH && sp) tallyEvent(sp[half]!, blk, st, o);
        });
      let tch = touchCache.get(ev);
      if (!tch) touchCache.set(ev, (tch = touchSeconds(bars, ev.pCore, ev.tFirst, bounds)));
      const draws = drawControlB(
        bars,
        ev,
        cell,
        busy[ev.side - 1]!,
        seedOf(spec.symId, ev.tFirst, ev.side, ev.pCore),
        bounds,
        tch,
      );
      tc.bDraws += draws.length;
      for (const d of draws) {
        const o = startOffset(bars, ev.side, ev.pCore, d.tDec, d.atr);
        if (o !== null) {
          tc.off.b[0] += o;
          tc.off.b[1]++;
        }
      }
      H.forEach((h, i) => {
        if (!counted[i]) return;
        if (blind) {
          if (draws.length) tc.evWithB[i]!++;
          return;
        }
        const os = draws.map((d) =>
          firstPassage(bars, ev.side, d.tDec, h, moveDistance(d.atr, h, spec.tickRefUnits)),
        );
        if (tallyB(ct[i]!, blk, st, os)) tc.evWithB[i]!++;
        if (i === PH && sp) tallyB(sp[half]!, blk, st, os);
      });
    }
  });
  return tech;
}

const pp = (x: number | null | undefined) =>
  x === null || x === undefined ? '–' : (x * 100).toFixed(1);
const ci = (x: [number, number] | null) => (x ? `[${pp(x[0])}; ${pp(x[1])}]` : '–');
const mean = (x: [number, number]) => (x[1] ? (x[0] / x[1]).toFixed(2) : '–');

export interface Selection {
  version: string;
  cell: string | null;
  reason: string;
  days: string[];
  /** Prüfsummen der gelesenen Exportdateien */
  inputs: Record<string, string>;
  /** sha256 über alle Konstanten der Fassung (calibConstantsJson) */
  constantsSha256: string;
  /** sha256 über den Inhalt ohne dieses Feld */
  sha256: string;
}

function selectionHash(s: Omit<Selection, 'sha256'>): string {
  return sha256(
    JSON.stringify({
      version: s.version,
      cell: s.cell,
      reason: s.reason,
      days: s.days,
      inputs: s.inputs,
      constantsSha256: s.constantsSha256,
    }),
  );
}

/** Auswahldatei mit Prüfsumme bilden (tune; Tests). */
export function makeSelection(body: Omit<Selection, 'sha256'>): Selection {
  return { ...body, sha256: selectionHash(body) };
}

/** Auswahldatei von tune lesen und prüfen (Fassung, Prüfsumme, gewählte Zelle). */
export function readSelection(path: string): Selection & { fileSha256: string } {
  const raw = readFileSync(path);
  const s = JSON.parse(raw.toString('utf8')) as Selection;
  if (s.version !== CALIB_VERSION)
    throw new Error(`Auswahldatei: Fassung ${s.version}, Werkzeug ${CALIB_VERSION}`);
  if (selectionHash(s) !== s.sha256)
    throw new Error('Auswahldatei: Prüfsumme stimmt nicht (verändert?)');
  if (s.constantsSha256 !== constantsSha256())
    throw new Error(
      'Auswahldatei: Konstanten der Fassung weichen ab (geändert ohne neue Fassung?) – abgebrochen',
    );
  if (!s.cell)
    throw new Error(
      `Auswahldatei: keine Zelle gewählt (${s.reason}) – Prüftage bleiben ungeöffnet`,
    );
  if (!calibCells().some((c) => c.id === s.cell))
    throw new Error(`Auswahldatei: unbekannte Zelle ${s.cell}`);
  return { ...s, fileSha256: sha256(raw) };
}

interface ProtocolLine {
  version: string;
  phase: CalibPhase;
  at: string;
  cell: string | null;
  selectionSha256: string | null;
  rerun: boolean;
  result: string;
}

function readProtocol(path: string): ProtocolLine[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as ProtocolLine);
}

/** Lauf über die Tage der Phase; schreibt report.md, cells.csv, tech.json (tune: selection.json) in outDir. */
export async function runCalib(opt: CalibOptions): Promise<{ code: number; summary: string }> {
  const log = opt.log ?? (() => {});
  const blind = opt.phase === 'tech';
  const protocolFile =
    opt.protocolFile ??
    join(
      process.env.OF_RELEASE_DIR || join(homedir(), '.cache/orderflow-binance'),
      'state/refill-calib-protocol.jsonl',
    );
  if (opt.phase === 'followup') {
    const now = opt.now ?? Date.now();
    if (now < Date.parse(`${CALIB_FOLLOWUP_NOT_BEFORE}T00:00:00Z`))
      throw new Error(`Nachmessung erst ab ${CALIB_FOLLOWUP_NOT_BEFORE} (UTC) – verweigert`);
  }
  const allCells = calibCells();
  let cells = allCells;
  let selection: (Selection & { fileSha256: string }) | null = null;
  let runNo = 1;
  if (opt.phase === 'test' || opt.phase === 'followup') {
    if (!opt.selectionFile)
      throw new Error(`--selection fehlt (Phase ${opt.phase} prüft die von tune gewählte Zelle)`);
    selection = readSelection(opt.selectionFile);
    cells = allCells.filter((c) => c.id === selection!.cell);
    // „nicht auswertbar" verbraucht den Lauf nicht
    const before = readProtocol(protocolFile).filter(
      (p) => p.phase === opt.phase && p.version === CALIB_VERSION && p.result !== 'not_evaluable',
    );
    if (before.length && !opt.rerun)
      throw new Error(
        `Phase ${opt.phase} wurde schon gerechnet (${before[0]!.at}, ${protocolFile}) – nur mit --rerun, im Bericht sichtbar`,
      );
    runNo = before.length + 1;
  } else if (opt.selectionFile || opt.rerun)
    throw new Error('--selection/--rerun nur in test/followup');
  const days = [...phaseDays(opt.phase)];
  const wanted = days.flatMap((day) => CALIB_SYMBOLS.map((symbol) => ({ symbol, day })));
  const symDays = wanted.filter((x) => usable(opt.episodesDir, x.symbol, x.day));
  const missing = wanted.filter((x) => !symDays.includes(x));
  mkdirSync(opt.outDir, { recursive: true });
  const L: string[] = [];
  L.push(`# Refill-Kalibrierung – Phase ${opt.phase}`, '');
  L.push(
    `Fassung \`${CALIB_VERSION}\` (Konstanten-sha256 ${constantsSha256().slice(0, 16)}…), Tage: ${days.join(', ')}.`,
  );
  if (selection)
    L.push(
      `Zelle aus der Auswahldatei: \`${selection.cell}\` (Datei-sha256 ${selection.fileSha256.slice(0, 16)}…).`,
      runNo > 1
        ? `**WIEDERHOLUNG: ${runNo}. Lauf dieser Phase (--rerun).**`
        : 'Erster Lauf dieser Phase.',
    );
  L.push(
    `Symbol-Tage vorhanden: ${symDays.length} von ${wanted.length}` +
      (missing.length
        ? ` (fehlend: ${missing.map((m) => `${m.symbol} ${m.day}`).join(', ')})`
        : '') +
      '.',
  );
  const finish = (code: number, summary: string, result: string) => {
    writeFileSync(join(opt.outDir, 'report.md'), L.join('\n') + '\n');
    if (opt.phase !== 'tech') mkdirSync(dirname(protocolFile), { recursive: true });
    if (opt.phase !== 'tech')
      appendFileSync(
        protocolFile,
        JSON.stringify({
          version: CALIB_VERSION,
          phase: opt.phase,
          at: new Date().toISOString(),
          cell: selection?.cell ?? null,
          selectionSha256: selection?.fileSha256 ?? null,
          rerun: runNo > 1,
          result,
        } satisfies ProtocolLine) + '\n',
      );
    return { code, summary };
  };
  // §7.3: Vollständigkeit
  if (opt.phase === 'tune' && missing.length) {
    L.push('', '**Nicht auswertbar:** Einstelltage unvollständig (alle 8 Symbol-Tage nötig).');
    return finish(
      EXIT.NOT_EVALUABLE,
      'nicht auswertbar (Einstelltage unvollständig)',
      'not_evaluable',
    );
  }
  if (opt.phase === 'tech' && !symDays.length)
    throw new Error(`keine Einstelltage in ${opt.episodesDir}`);
  if (
    (opt.phase === 'test' || opt.phase === 'followup') &&
    symDays.length < Math.ceil(CALIB.MIN_SYMDAY_SHARE * wanted.length)
  ) {
    L.push(
      '',
      `**Nicht auswertbar:** weniger als ${Math.ceil(CALIB.MIN_SYMDAY_SHARE * wanted.length)} von ${wanted.length} Symbol-Tagen vorhanden (§7.3).`,
    );
    return finish(EXIT.NOT_EVALUABLE, 'nicht auswertbar (zu wenige Symbol-Tage)', 'not_evaluable');
  }
  const tallies = new Map(cells.map((c) => [c.id, CALIB.HORIZONS_MS.map(() => newCellTallies())]));
  const split = new Map(cells.map((c) => [c.id, [newCellTallies(), newCellTallies()]]));
  const techs: Tech[] = [];
  const inputs: Record<string, string> = {};
  const tStart = performance.now();
  let rssPeak = 0;
  for (const { symbol, day } of symDays) {
    for (const f of [epFile(opt.episodesDir, symbol, day), metaFile(opt.episodesDir, symbol, day)])
      inputs[f.split('/').pop()!] = sha256(readFileSync(f));
    const t = await runSymDay(opt, getSymbol(symbol), day, cells, tallies, split, blind);
    rssPeak = Math.max(rssPeak, t.rssMb);
    techs.push(t);
    log(
      `${t.symDay}: ${t.episodes} Episoden, ${t.events} Ereignisse (ungültig ${t.invalid}, Grenze ${t.boundary}, ` +
        `Messfenster über Mitternacht ${t.windowEnd}, ohne Kontext ${t.noContext}), ${(t.ms / 1000).toFixed(1)} s, RSS ${t.rssMb} MB`,
    );
  }
  const totalMs = Math.round(performance.now() - tStart);
  const hours = techs.reduce((s, t) => s + t.dataHours, 0);
  L.push(
    `Laufzeit ${(totalMs / 1000).toFixed(1)} s, RSS höchstens ${rssPeak} MB, Datenstunden ${hours.toFixed(1)}.`,
    '',
  );
  if (opt.phase === 'tech') {
    const others = [...CALIB_TEST_DAYS, ...CALIB_FOLLOWUP_DAYS].flatMap((day) =>
      CALIB_SYMBOLS.map((s) => ({ s, day })),
    );
    const there = others.filter((x) => usable(opt.episodesDir, x.s, x.day)).length;
    L.push(
      `Prüf-/Nachmessungs-Symbol-Tage vorhanden: ${there} von ${others.length} (nur Vorhandensein, keine Anzahlen).`,
      '',
    );
  }
  L.push('## Technische Kennzahlen', '');
  L.push(
    '| Symbol-Tag | Std. | Episoden | Ereignisse | ungültig | Tagesgrenze | Fenster über Mitternacht | ohne Kontext | Trades | Dateien | s | RSS MB |',
  );
  L.push('|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const t of techs)
    L.push(
      `| ${t.symDay} | ${t.dataHours.toFixed(1)} | ${t.episodes} | ${t.events} | ${t.invalid} | ${t.boundary} | ${t.windowEnd} | ${t.noContext} | ${t.trades} | ${t.tradeFiles} | ${(t.ms / 1000).toFixed(1)} | ${t.rssMb} |`,
    );
  L.push(
    '',
    '| Zelle | Marker/24 h | Ereignisse | A | gezählt Ereignis 5/15/60 | gezählt A 5/15/60 | Ereignis mit B 5/15/60 | Ziehungen B | ohne vollen Horizont 5/15/60 | Startabstand Ereignis / A / B (ATR) |',
  );
  L.push('|---|---|---|---|---|---|---|---|---|---|');
  const agg = new Map<string, CellTech>();
  for (const c of cells) {
    const s = newCellTech();
    for (const t of techs) {
      const x = t.cells[c.id]!;
      s.ev += x.ev;
      s.a += x.a;
      s.bDraws += x.bDraws;
      for (let i = 0; i < CALIB.HORIZONS_MS.length; i++) {
        s.evCounted[i]! += x.evCounted[i]!;
        s.aCounted[i]! += x.aCounted[i]!;
        s.evWithB[i]! += x.evWithB[i]!;
        s.nodata[i]! += x.nodata[i]!;
      }
      for (const k of ['ev', 'a', 'b'] as const) {
        s.off[k][0] += x.off[k][0];
        s.off[k][1] += x.off[k][1];
      }
    }
    agg.set(c.id, s);
    L.push(
      `| ${c.id} | ${((s.ev * 24) / hours).toFixed(0)} | ${s.ev} | ${s.a} | ${s.evCounted.join(' / ')} | ${s.aCounted.join(' / ')} | ${s.evWithB.join(' / ')} | ${s.bDraws} | ${s.nodata.join(' / ')} | ${mean(s.off.ev)} / ${mean(s.off.a)} / ${mean(s.off.b)} |`,
    );
  }
  writeFileSync(
    join(opt.outDir, 'tech.json'),
    JSON.stringify(
      {
        version: CALIB_VERSION,
        phase: opt.phase,
        days,
        totalMs,
        rssPeakMb: rssPeak,
        symDays: techs,
      },
      null,
      1,
    ),
  );
  const summaryBase = `${symDays.length} Symbol-Tage, ${(totalMs / 1000).toFixed(1)} s, RSS ≤ ${rssPeak} MB`;
  if (blind) {
    L.push('', '_Blindlauf: die Zielgröße wurde nicht berechnet (Präregistrierung)._');
    return finish(EXIT.OK, summaryBase, 'blind');
  }
  // §7.3: Anteil ohne vollen Horizont (gezählte Fälle, Hauptwert)
  if (opt.phase !== 'tune') {
    const c = agg.get(cells[0]!.id)!;
    const H = CALIB.PRIMARY_H;
    const tot = c.evCounted[H]! + c.aCounted[H]!;
    if (tot > 0 && c.nodata[H]! / tot > CALIB.MAX_NODATA_SHARE) {
      L.push(
        '',
        `**Nicht auswertbar:** ${c.nodata[H]} von ${tot} gezählten Fällen ohne vollen Horizont (> ${CALIB.MAX_NODATA_SHARE * 100} %, §7.3).`,
      );
      return finish(
        EXIT.NOT_EVALUABLE,
        `${summaryBase}; nicht auswertbar (Horizont)`,
        'not_evaluable',
      );
    }
  }
  const blocks = blocksOfDays(symDays.map((x) => x.day).filter((d, i, a) => a.indexOf(d) === i));
  const csv = [
    'cell,horizon_min,n_ev,n_a,n_ev_b,rate_ev,rate_a_std,rate_b,delta_a,delta_a_lo,delta_a_hi,delta_b,delta_b_lo,delta_b_hi,ev_without_a,open_ev,open_a,ties_ev,consistent_days',
  ];
  const sums: CellSummary[] = [];
  for (const c of cells) {
    const ct = tallies.get(c.id)!;
    const boot = ct.map((x, i) =>
      bootstrap(x, blocks, opt.reps ?? CALIB.BOOT_R, CALIB.BOOT_SEED + i),
    );
    const cons = consistentDays(ct[CALIB.PRIMARY_H]!, days);
    sums.push({
      cell: c,
      boot,
      eventsPerSymDay: (boot[CALIB.PRIMARY_H]!.point.nEvents * 24) / hours,
      markersPerSymDay: (agg.get(c.id)!.ev * 24) / hours,
      aPerSymDay: (boot[CALIB.PRIMARY_H]!.point.nA * 24) / hours,
      evBPerSymDay: (boot[CALIB.PRIMARY_H]!.point.nEvB * 24) / hours,
      consistent: cons.positive,
      days: cons.total,
      symDaysRequired: wanted.length,
    });
    boot.forEach((b, i) => {
      const p = b.point;
      csv.push(
        [
          c.id,
          CALIB.HORIZONS_MS[i]! / 60_000,
          p.nEvents,
          p.nA,
          p.nEvB,
          p.rateEv,
          p.rateA,
          p.rateB,
          p.deltaA,
          b.deltaA?.[0],
          b.deltaA?.[1],
          p.deltaB,
          b.deltaB?.[0],
          b.deltaB?.[1],
          p.evNoA,
          p.open.ev,
          p.open.a,
          p.ties.ev,
          i === CALIB.PRIMARY_H ? cons.positive : '',
        ]
          .map((v) =>
            v === null || v === undefined
              ? ''
              : typeof v === 'number'
                ? String(Math.round(v * 1e6) / 1e6)
                : v,
          )
          .join(','),
      );
    });
  }
  writeFileSync(join(opt.outDir, 'cells.csv'), csv.join('\n') + '\n');
  L.push(
    '',
    `## Ergebnisse (Hauptwert ${CALIB.HORIZONS_MS[CALIB.PRIMARY_H]! / 60_000} min; Haltquote unter den entschiedenen, Prozent)`,
    '',
  );
  L.push(
    '| Zelle | gezählt | je 24 h | Tage Δ>0 | Ereignis | A (standard.) | B | Δ_A [5 %; 95 %] | Δ_B [5 %; 95 %] |',
  );
  L.push('|---|---|---|---|---|---|---|---|---|');
  for (const s of sums) {
    const b = s.boot[CALIB.PRIMARY_H]!;
    L.push(
      `| ${s.cell.id} | ${b.point.nEvents} | ${s.eventsPerSymDay.toFixed(1)} | ${s.consistent}/${s.days} | ${pp(b.point.rateEv)} | ${pp(b.point.rateA)} | ${pp(b.point.rateB)} | ${pp(b.point.deltaA)} ${ci(b.deltaA)} | ${pp(b.point.deltaB)} ${ci(b.deltaB)} |`,
    );
  }
  // §7.5 Zusatzauswertung, ohne Einfluss auf Auswahl und Entscheidung
  const offsetSplit = (id: string) => {
    const sp = split.get(id)!;
    L.push(
      '',
      `## Zusatzauswertung (§7.5, ohne Einfluss) – ${id}, ${CALIB.HORIZONS_MS[CALIB.PRIMARY_H]! / 60_000} min nach Startabstand`,
      '',
      '| Startabstand | gezählt | Δ_A | Δ_B |',
      '|---|---|---|---|',
    );
    ['< 1 ATR', '≥ 1 ATR'].forEach((name, i) => {
      const x = compare(sp[i]!, blocks);
      L.push(`| ${name} | ${x.nEvents} | ${pp(x.deltaA)} | ${pp(x.deltaB)} |`);
    });
  };
  if (opt.phase === 'tune') {
    const sel = selectCell(sums);
    L.push('', '## Auswahl (§7.1)', '', sel.reason);
    const body = {
      version: CALIB_VERSION,
      cell: sel.cell?.id ?? null,
      reason: sel.reason,
      days,
      inputs,
      constantsSha256: constantsSha256(),
    };
    const file = makeSelection(body);
    if (sel.cell) offsetSplit(sel.cell.id);
    writeFileSync(join(opt.outDir, 'selection.json'), JSON.stringify(file, null, 1) + '\n');
    L.push('', `Auswahldatei: \`selection.json\` (für \`--phase test --selection …\`).`);
    return finish(
      sel.cell ? EXIT.OK : EXIT.NO_STANDARD,
      `${summaryBase}; Auswahl: ${sel.reason}`,
      sel.cell ? 'selected' : 'no_standard',
    );
  }
  const s = sums[0]!;
  const ct = tallies.get(s.cell.id)![CALIB.PRIMARY_H]!;
  const perSymbol: Record<string, Comparison> = {};
  for (const sym of CALIB_SYMBOLS)
    perSymbol[sym] = compare(ct, blocks, undefined, (st) => st.startsWith(`${sym}|`));
  const leaveOneOut: Record<string, Comparison> = {};
  for (const d of [...new Set(symDays.map((x) => x.day))])
    leaveOneOut[d] = compare(
      ct,
      blocks.filter((b) => !b.startsWith(`${d}#`)),
    );
  const v = decide({ sum: s, perSymbol, leaveOneOut });
  offsetSplit(s.cell.id);
  L.push(
    '',
    `## Entscheidung (§7.2) – Zelle ${s.cell.id}`,
    '',
    '| Prüfung | erfüllt | Wert |',
    '|---|---|---|',
  );
  for (const x of v.checks) L.push(`| ${x.name} | ${x.ok ? 'ja' : 'nein'} | ${x.detail} |`);
  L.push(
    '',
    v.standard
      ? '**Ergebnis: kalibrierter Standard ableitbar.**'
      : '**Ergebnis: kein Standard ableitbar.**',
  );
  return finish(
    v.standard ? EXIT.OK : EXIT.NO_STANDARD,
    `${summaryBase}; ${v.standard ? 'Standard ableitbar' : 'kein Standard ableitbar'}`,
    v.standard ? 'standard' : 'no_standard',
  );
}
