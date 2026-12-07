// Kalibrierung R2 – Auswertungswerkzeug (docs/REFILL-KALIBRIERUNG.md). Arbeitet nur auf Dateien, ohne DB:
//   Episoden + Metadaten je Symbol-Tag aus deploy/refill-export.sh (<SYM>-<TAG>.episodes.csv.gz, <SYM>-<TAG>.meta.txt)
//   aggTrades aus den Binance-Vision-Tagesdateien (wie die Nachrechnung: Archiv, Arbeitsverzeichnis, optional Download
//   mit .CHECKSUM; jede Datei wird gegen ihre CHECKSUM geprüft).
// Die Rechenregeln liegen rein in @orderflow/core/refill (calib.ts); hier nur Lesen, Zusammensetzen, Bericht.
//
// Phasen (Dokument §6/§9) – das Werkzeug liest nur die Tage der Phase und verweigert alles andere:
//   tech      technischer Lauf über alle vorhandenen Tage, BLIND: keine Zielgröße, nur Anzahlen und Laufzeit
//   tune      Einstelltage: alle 24 Zellen, Auswahlregel §7.1
//   test      Prüftage: genau EINE vorher gewählte Zelle (--cell), Entscheidungsregel §7.2
//   followup  Nachmessung ab CALIB_FOLLOWUP_FROM: dieselbe Zelle, dieselbe Regel
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { createGunzip } from 'node:zlib';
import { getSymbol, type SymbolSpec } from '@orderflow/core';
import {
  blockOf,
  bootstrap,
  buildEvents,
  BusyIndex,
  CALIB,
  CALIB_FOLLOWUP_FROM,
  CALIB_FOLLOWUP_MIN_DAYS,
  CALIB_TEST_DAYS,
  CALIB_TUNE_DAYS,
  CALIB_VERSION,
  calibCells,
  compare,
  decide,
  decisionTime,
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
  tallyA,
  tallyB,
  tallyEvB,
  touchSeconds,
  tallyEvent,
  type CalibCell,
  type CalibEpisode,
  type CalibEvent,
  type EventContext,
  type Role,
  type CellSummary,
  type CellTallies,
  type Comparison,
  type Outcome,
  type Tally,
} from '@orderflow/core/refill';
import { newTradeStats, tradeEvents, type TradeSourceOptions } from './trade-source.ts';

const DAY = 86_400_000;
export type CalibPhase = 'tech' | 'tune' | 'test' | 'followup';
export const EPISODE_HEADER = 't0,t_last,side,px,g,v0,v1,x10,n_trades,flags';

export interface CalibOptions {
  episodesDir: string;
  outDir: string;
  phase: CalibPhase;
  cellId?: string | undefined;
  symbols?: string[] | undefined;
  trades: TradeSourceOptions;
  reps?: number | undefined;
  log?: (s: string) => void;
}

export interface SymDayMeta {
  symbol: string;
  day: string;
  state: string;
  count: number;
  gaps: { from: number; to: number; reason: string }[];
}

const num = (s: string): number | null => (s === '' ? null : Number(s));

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

const epFile = (dir: string, sym: string, day: string) =>
  join(dir, `${sym}-${day}.episodes.csv.gz`);
const metaFile = (dir: string, sym: string, day: string) => join(dir, `${sym}-${day}.meta.txt`);
const dayStr = (t: number) => new Date(t).toISOString().slice(0, 10);

/** Vorhandene Symbol-Tage im Exportverzeichnis. */
export function listSymDays(dir: string): { symbol: string; day: string }[] {
  const out: { symbol: string; day: string }[] = [];
  for (const f of readdirSync(dir)) {
    const m = /^([A-Z0-9]+)-(\d{4}-\d{2}-\d{2})\.episodes\.csv\.gz$/.exec(f);
    if (m && existsSync(metaFile(dir, m[1]!, m[2]!))) out.push({ symbol: m[1]!, day: m[2]! });
  }
  return out.sort((a, b) => a.day.localeCompare(b.day) || a.symbol.localeCompare(b.symbol));
}

/** Welche Tage gehören zur Phase (§6)? */
export function phaseDays(phase: CalibPhase, present: readonly string[]): string[] {
  const set = new Set(present);
  if (phase === 'tech') return [...set].sort();
  if (phase === 'tune') return CALIB_TUNE_DAYS.filter((d) => set.has(d));
  if (phase === 'test') return CALIB_TEST_DAYS.filter((d) => set.has(d));
  return [...set]
    .filter((d) => d >= CALIB_FOLLOWUP_FROM && !(CALIB_TEST_DAYS as readonly string[]).includes(d))
    .sort();
}

interface Tech {
  symDay: string;
  episodes: number;
  episodesNeighbor: number;
  events: number;
  invalid: number;
  otherDay: number;
  boundary: number;
  noContext: number;
  trades: number;
  tradeFiles: string;
  ms: number;
  rssMb: number;
  heapMb: number;
  /** je Zelle: Ereignisse, Kontrolle A, Ziehungen B, Ereignisse ohne B, je Horizont ohne vollen Horizont (nodata) */
  cells: Record<string, { ev: number; a: number; b: number; evNoB: number; nodata: number[] }>;
}

/** Einen Symbol-Tag auswerten (Zähler in `tallies` je Zelle und Horizont). */
async function runSymDay(
  opt: CalibOptions,
  spec: SymbolSpec,
  day: string,
  cells: readonly CalibCell[],
  tallies: Map<string, CellTallies[]>,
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
  const nextDay = dayStr(dayEnd);
  const hasPrev = existsSync(epFile(dir, spec.name, prevDay));
  const hasNext = existsSync(epFile(dir, spec.name, nextDay));
  const cur = await readEpisodes(epFile(dir, spec.name, day));
  if (cur.rows !== meta.count)
    throw new Error(`${spec.name} ${day}: ${cur.rows} Zeilen, Metadatei sagt ${meta.count}`);
  const prev = hasPrev ? (await readEpisodes(epFile(dir, spec.name, prevDay))).eps : [];
  const next = hasNext
    ? (await readEpisodes(epFile(dir, spec.name, nextDay), dayEnd + CALIB.NEIGHBOR_MS)).eps
    : [];
  const all = buildEvents([...prev, ...cur.eps, ...next]);
  const { events, otherDay, boundary } = eventsOfDay(all, dayStart, dayEnd, hasPrev, hasNext);

  // Preisverlauf: vor dem Tag ATR/Volumen der Stunde vor der frühesten Kontrolle B, danach Horizont der spätesten
  const from = dayStart - CALIB.B_WINDOW_MS - CALIB.VOL_MS - 10 * 60_000;
  const to = dayEnd + CALIB.NEIGHBOR_MS + CALIB.B_WINDOW_MS + 2 * CALIB.HORIZONS_MS[2]!;
  const bars = new SecondBars(from, to);
  const ts = newTradeStats();
  for await (const t of tradeEvents(spec, from, to, opt.trades, ts)) bars.add(t.T, t.px, t.q);
  for (const f of ts.files)
    if (f.path) {
      const d0 = Date.parse(`${f.day}T00:00:00Z`);
      bars.markAvailable(d0, d0 + DAY);
    }
  bars.finish();

  const unitsPerUsdt = 10 ** (spec.priceDecimals + spec.qtyDecimals);
  const tech: Tech = {
    symDay: `${spec.name} ${day}`,
    episodes: cur.rows,
    episodesNeighbor: prev.length + next.length,
    events: events.length,
    invalid: 0,
    otherDay,
    boundary,
    noContext: 0,
    trades: ts.used,
    tradeFiles: ts.files.map((f) => `${f.day}:${f.source}`).join(' '),
    ms: 0,
    rssMb: 0,
    heapMb: 0,
    cells: Object.fromEntries(
      cells.map((c) => [
        c.id,
        { ev: 0, a: 0, b: 0, evNoB: 0, nodata: CALIB.HORIZONS_MS.map(() => 0) },
      ]),
    ),
  };
  const H = CALIB.HORIZONS_MS;
  const horizonOk = (start: number, h: number) => {
    const a = bars.idx(start) + 1;
    return !bars.missing(a, a + Math.round(h / 1000) - 1);
  };
  // 1. Kontext und Rolle je Zelle
  type Row = { ev: CalibEvent; ctx: EventContext; roles: Role[] };
  const rows: Row[] = [];
  const unknown: CalibEvent[] = []; // ungültig oder ohne Kontext: für B als „belegt" behandelt (vorsichtig)
  const inDay = new Set(events);
  for (const ev of all)
    if (ev.tFirst >= dayStart && ev.tFirst < dayEnd && !inDay.has(ev)) unknown.push(ev); // Tagesgrenze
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
    rows.push({ ev, ctx, roles: cells.map((c) => roleIn(ev, ctx, c)) });
  }
  // 2. je Zelle: Kontrolle B meidet die Ereignisse DIESER Zelle, unklare Ereignisse und Lücken der Erkennung
  const outCache = new Map<CalibEvent, Outcome[]>();
  const touchCache = new Map<CalibEvent, number[]>();
  const outcomes = (r: Row): Outcome[] => {
    let o = outCache.get(r.ev);
    if (!o) {
      const tDec = decisionTime(r.ev);
      o = H.map((h) =>
        firstPassage(
          bars,
          r.ev.side,
          r.ev.pCore,
          tDec,
          h,
          moveDistance(r.ctx.atr!, h, spec.tickRefUnits),
        ),
      );
      outCache.set(r.ev, o);
    }
    return o;
  };
  cells.forEach((cell, ci) => {
    const tc = tech.cells[cell.id]!;
    const ct = tallies.get(cell.id)!;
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
      const tDec = decisionTime(ev);
      const blk = blockOf(ev.tFirst);
      const st = `${spec.name}|${ev.side}|${sizeStratum(ev.notional, unitsPerUsdt)}`;
      H.forEach((h, i) => {
        if (!horizonOk(tDec, h)) tc.nodata[i]!++;
      });
      if (role === 'ctrlA') {
        tc.a++;
        if (!blind) outcomes(r).forEach((o, i) => o !== 'nodata' && tallyA(ct[i]!, blk, st, o));
        continue;
      }
      tc.ev++;
      if (!blind) outcomes(r).forEach((o, i) => o !== 'nodata' && tallyEvent(ct[i]!, blk, st, o));
      let tch = touchCache.get(ev);
      if (!tch)
        touchCache.set(
          ev,
          (tch = touchSeconds(bars, ev.pCore, ev.tFirst, { from: dayStart, to: dayEnd })),
        );
      const draws = drawControlB(
        bars,
        ev,
        cell,
        busy[ev.side - 1]!,
        seedOf(spec.symId, ev.tFirst, ev.side, ev.pCore),
        { from: dayStart, to: dayEnd },
        tch,
      );
      tc.b += draws.length;
      if (!draws.length) tc.evNoB++;
      if (blind || !draws.length) continue;
      H.forEach((h, i) => {
        const os = draws
          .map((d) =>
            firstPassage(
              bars,
              ev.side,
              ev.pCore,
              d.tDec,
              h,
              moveDistance(d.atr, h, spec.tickRefUnits),
            ),
          )
          .filter((o) => o !== 'nodata');
        const own = outcomes(r)[i]!;
        if (!os.length || own === 'nodata') return;
        // gepaart: jedes Ereignis mit Ziehungen zählt einmal, seine Ziehungen zusammen ebenfalls einmal
        for (const o of os) tallyB(ct[i]!, blk, st, o, 1 / os.length);
        tallyEvB(ct[i]!, blk, st, own);
      });
    }
  });
  const mu = process.memoryUsage();
  tech.ms = Math.round(performance.now() - t0);
  tech.rssMb = Math.round(mu.rss / 1048576);
  tech.heapMb = Math.round(mu.heapUsed / 1048576);
  return tech;
}

const pp = (x: number | null | undefined) =>
  x === null || x === undefined ? '–' : (x * 100).toFixed(1);
const ci = (x: [number, number] | null) => (x ? `[${pp(x[0])}; ${pp(x[1])}]` : '–');

/** Lauf über alle Tage der Phase; schreibt report.md, cells.csv, tech.json in outDir. */
export async function runCalib(opt: CalibOptions): Promise<{ code: number; summary: string }> {
  const log = opt.log ?? (() => {});
  const blind = opt.phase === 'tech';
  const allCells = calibCells();
  let cells = allCells;
  if (opt.phase === 'test' || opt.phase === 'followup') {
    const c = allCells.find((x) => x.id === opt.cellId);
    if (!c)
      throw new Error(
        `--cell fehlt oder unbekannt (Phase ${opt.phase} prüft genau eine vorher gewählte Zelle)`,
      );
    cells = [c];
  } else if (opt.cellId) throw new Error(`--cell nur in den Phasen test/followup`);
  const present = listSymDays(opt.episodesDir).filter(
    (x) => !opt.symbols || opt.symbols.includes(x.symbol),
  );
  const days = phaseDays(
    opt.phase,
    present.map((x) => x.day),
  );
  const symDays = present.filter((x) => days.includes(x.day));
  if (!symDays.length)
    throw new Error(`keine Symbol-Tage der Phase ${opt.phase} in ${opt.episodesDir}`);
  if (opt.phase === 'followup' && days.length < CALIB_FOLLOWUP_MIN_DAYS)
    throw new Error(
      `Nachmessung verlangt ≥ ${CALIB_FOLLOWUP_MIN_DAYS} neue Tage, vorhanden ${days.length}`,
    );
  mkdirSync(opt.outDir, { recursive: true });
  const tallies = new Map(cells.map((c) => [c.id, CALIB.HORIZONS_MS.map(() => newCellTallies())]));
  const techs: Tech[] = [];
  const tStart = performance.now();
  let rssPeak = 0;
  for (const { symbol, day } of symDays) {
    const spec = getSymbol(symbol);
    const t = await runSymDay(opt, spec, day, cells, tallies, blind);
    rssPeak = Math.max(rssPeak, t.rssMb);
    techs.push(t);
    log(
      `${t.symDay}: ${t.episodes} Episoden, ${t.events} Ereignisse (ungültig ${t.invalid}, Grenze ${t.boundary}, ` +
        `ohne Kontext ${t.noContext}), ${t.trades} Trades, ${(t.ms / 1000).toFixed(1)} s, RSS ${t.rssMb} MB`,
    );
  }
  const totalMs = Math.round(performance.now() - tStart);
  const L: string[] = [];
  L.push(`# Refill-Kalibrierung – Phase ${opt.phase}`, '');
  L.push(`Fassung \`${CALIB_VERSION}\`, Tage: ${days.join(', ')}, Symbol-Tage: ${symDays.length}.`);
  L.push(`Laufzeit ${(totalMs / 1000).toFixed(1)} s, RSS höchstens ${rssPeak} MB.`, '');
  L.push('## Technische Kennzahlen', '');
  L.push(
    '| Symbol-Tag | Episoden | Ereignisse | ungültig | Tagesgrenze | ohne Kontext | Trades | Dateien | s | RSS MB |',
  );
  L.push('|---|---|---|---|---|---|---|---|---|---|');
  for (const t of techs)
    L.push(
      `| ${t.symDay} | ${t.episodes} | ${t.events} | ${t.invalid} | ${t.boundary} | ${t.noContext} | ${t.trades} | ${t.tradeFiles} | ${(t.ms / 1000).toFixed(1)} | ${t.rssMb} |`,
    );
  L.push(
    '',
    '| Zelle | Ereignisse | Kontrolle A | Ziehungen B | Ereignisse ohne B | ohne vollen Horizont 5/15/60 min (Ereignisse + A) |',
  );
  L.push('|---|---|---|---|---|---|');
  const perCellCount = new Map<string, number>();
  for (const c of cells) {
    const s = { ev: 0, a: 0, b: 0, evNoB: 0, nodata: [0, 0, 0] };
    for (const t of techs) {
      const x = t.cells[c.id]!;
      s.ev += x.ev;
      s.a += x.a;
      s.b += x.b;
      s.evNoB += x.evNoB;
      x.nodata.forEach((v, i) => (s.nodata[i]! += v));
    }
    perCellCount.set(c.id, s.ev);
    L.push(`| ${c.id} | ${s.ev} | ${s.a} | ${s.b} | ${s.evNoB} | ${s.nodata.join(' / ')} |`);
  }
  const techJson = {
    version: CALIB_VERSION,
    phase: opt.phase,
    days,
    totalMs,
    rssPeakMb: rssPeak,
    symDays: techs,
  };
  writeFileSync(join(opt.outDir, 'tech.json'), JSON.stringify(techJson, null, 1));
  let code = 0;
  let summary = `${symDays.length} Symbol-Tage, ${(totalMs / 1000).toFixed(1)} s, RSS ≤ ${rssPeak} MB`;
  if (blind) {
    L.push('', '_Blindlauf: die Zielgröße wurde nicht berechnet (Präregistrierung)._');
    writeFileSync(join(opt.outDir, 'report.md'), L.join('\n') + '\n');
    return { code, summary };
  }
  // Ergebnisse
  const csv = [
    'cell,horizon_min,n_ev,n_a,n_b,rate_ev,rate_a_std,rate_b,delta_a,delta_a_lo,delta_a_hi,delta_b,delta_b_lo,delta_b_hi,ev_without_a,open_ev,open_a,open_b,ties_ev',
  ];
  const sums: CellSummary[] = [];
  for (const c of cells) {
    const ct = tallies.get(c.id)!;
    const blocks = [
      ...new Set(ct.flatMap((x) => [...x.ev.keys(), ...x.a.keys(), ...x.b.keys()])),
    ].sort();
    const boot = ct.map((x, i) =>
      bootstrap(x, blocks, opt.reps ?? CALIB.BOOT_R, CALIB.BOOT_SEED + i),
    );
    sums.push({
      cell: c,
      boot,
      eventsPerSymDay: boot[CALIB.PRIMARY_H]!.point.nEvents / symDays.length,
    });
    boot.forEach((b, i) => {
      const p = b.point;
      csv.push(
        [
          c.id,
          CALIB.HORIZONS_MS[i]! / 60_000,
          p.nEvents,
          p.nA,
          p.nB,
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
          p.open.b,
          p.ties.ev,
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
    '| Zelle | Ereignisse | je Symbol-Tag | Ereignis | A (standard.) | B | Δ_A [5 %; 95 %] | Δ_B [5 %; 95 %] |',
  );
  L.push('|---|---|---|---|---|---|---|---|');
  for (const s of sums) {
    const b = s.boot[CALIB.PRIMARY_H]!;
    L.push(
      `| ${s.cell.id} | ${b.point.nEvents} | ${s.eventsPerSymDay.toFixed(1)} | ${pp(b.point.rateEv)} | ${pp(b.point.rateA)} | ${pp(b.point.rateB)} | ${pp(b.point.deltaA)} ${ci(b.deltaA)} | ${pp(b.point.deltaB)} ${ci(b.deltaB)} |`,
    );
  }
  if (opt.phase === 'tune') {
    const sel = selectCell(sums);
    L.push('', '## Auswahl (§7.1)', '', sel.reason);
    summary += `; Auswahl: ${sel.reason}`;
    if (!sel.cell) code = 4;
  } else {
    const s = sums[0]!;
    const ct = tallies.get(s.cell.id)![CALIB.PRIMARY_H]!;
    const blocks = [...new Set([...ct.ev.keys(), ...ct.a.keys(), ...ct.b.keys()])].sort();
    const perSymbol: Record<string, Comparison> = {};
    const filt = (m: Map<string, Map<string, Tally>>, sym: string) =>
      new Map(
        [...m].map(([blk, x]) => [blk, new Map([...x].filter(([k]) => k.startsWith(`${sym}|`)))]),
      );
    for (const sym of [...new Set(symDays.map((x) => x.symbol))])
      perSymbol[sym] = compare(
        { ev: filt(ct.ev, sym), a: filt(ct.a, sym), b: filt(ct.b, sym), evB: filt(ct.evB, sym) },
        blocks,
      );
    let daysPos = 0;
    for (const d of days) {
      const c = compare(
        ct,
        blocks.filter((b) => b.startsWith(`${d}#`)),
      );
      if ((c.deltaA ?? -1) > 0 && (c.deltaB ?? -1) > 0) daysPos++;
    }
    const v = decide(s, perSymbol, daysPos, days.length);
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
    summary += v.standard ? '; Standard ableitbar' : '; kein Standard ableitbar';
    code = v.standard ? 0 : 4;
  }
  writeFileSync(join(opt.outDir, 'report.md'), L.join('\n') + '\n');
  return { code, summary };
}
