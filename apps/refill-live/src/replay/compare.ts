// Vergleich Live-Weg ↔ Nachrechnung für einen Symbol-Tag (Konzept §5.2 K1, §10 T1/T2):
//   - Episodenzeilen zeilengenau (Schlüssel t0/Seite/Preis), nach dem nachträglichen UPDATE der Kennzeichen, das die
//     Nachrechnung in writeDay ausführt (bstats.badRanges, ±30 s) – auf beiden Seiten mit derselben Funktion; live
//     zusätzlich die Widerrufe (späte Lücken);
//   - je Stunde/Seite die Zähler wie refill_hour und SHA-256 über alle Episodenzeilen ≥ F (COPY-Text, sortiert nach
//     t0, Seite, Preis) – das ist die spätere Kennzahl K1 (refill_live_hour);
//   - Stichproben, Lücken;
//   - jede abweichende Zeile mit Kategorie: Tradequelle (±90 s um eine aggId, die nur in Spool oder Vision steht bzw.
//     dort andere Felder hat), Tagesende ohne Vision-Datei D + 1 (TAIL_OPEN nur im Batch), späte Buchdaten (live-
//     Widerruf in der Nähe), sonst „unerklärt".
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { formatDay, parseAggTradeRange, type AggTrade, type SymbolSpec } from '@orderflow/core';
import { FLAG, INVALID_MASK, RULE, type HourRow, type TradeIn } from '@orderflow/core/refill';
import { EPISODE_COLS, PROBE_COLS } from '../../../refill/src/rows.ts';
import {
  newTradeStats,
  tradeEvents,
  type TradeSourceOptions,
} from '../../../refill/src/trade-source.ts';
import { zstdFrames } from '../../../recorder/src/spool.ts';
import type { Revocation } from '../pipeline.ts';

const IX = {
  t0: EPISODE_COLS.indexOf('t0'),
  side: EPISODE_COLS.indexOf('side'),
  px: EPISODE_COLS.indexOf('px'),
  tLast: EPISODE_COLS.indexOf('t_last'),
  flags: EPISODE_COLS.indexOf('flags'),
  g: EPISODE_COLS.indexOf('g'),
};
const PIX = { ts: PROBE_COLS.indexOf('ts'), flags: PROBE_COLS.indexOf('flags') };

export const parsePgTs = (s: string): number => Date.parse(s.replace(' ', 'T').replace('+00', 'Z'));

/** Datei nach (t0 bzw. ts, Seite, Preis) sortieren (C-Locale: Zeitstempeltext sortiert wie die Zeit). */
export function sortTsv(path: string, out: string): void {
  execFileSync('sort', ['-t', '\t', '-k2,2', '-k3,3n', '-k4,4n', '-o', out, path], {
    env: { ...process.env, LC_ALL: 'C' },
  });
}

export interface FlagUpdate {
  badRanges: { from: number; to: number; reason: string }[];
  revocations?: Revocation[];
  dayStart: number;
  dayEnd: number;
}

/** UPDATE refill_episode SET flags = flags | GAP_BOOK … wie writeDay; Widerrufe wie eine Lücke der Engine. */
export function applyEpisodeFlags(
  cols: string[],
  u: FlagUpdate,
  onInvalidated?: (hour: number, side: number) => void,
): void {
  const t0 = parsePgTs(cols[IX.t0]!);
  const tl = parsePgTs(cols[IX.tLast]!);
  let flags = Number(cols[IX.flags]);
  const g = RULE.GAP_GUARD_MS;
  const side = Number(cols[IX.side]);
  const px = Number(cols[IX.px]);
  for (const r of u.revocations ?? []) {
    const hit =
      r.px !== undefined
        ? r.side === side && Math.abs(px - r.px) <= (r.ticks ?? 0) && t0 >= r.from && t0 <= r.to
        : r.from <= tl + g && r.to >= t0 - g;
    if (hit) {
      const before = flags;
      flags |= r.flag;
      if (
        r.engineLike &&
        !(before & FLAG.SAMPLED_BELOW_F) &&
        !(before & INVALID_MASK) &&
        flags & INVALID_MASK &&
        t0 >= u.dayStart &&
        t0 < u.dayEnd
      )
        onInvalidated?.(Math.floor((t0 - u.dayStart) / 3_600_000), Number(cols[IX.side]));
    }
  }
  for (const r of u.badRanges) {
    const lo = r.from - g;
    const hi = r.to + g;
    if (t0 >= u.dayStart && t0 < u.dayEnd && t0 <= hi && tl >= lo) flags |= FLAG.GAP_BOOK;
  }
  cols[IX.flags] = String(flags);
}

export function applyProbeFlags(cols: string[], u: FlagUpdate): void {
  const ts = parsePgTs(cols[PIX.ts]!);
  let flags = Number(cols[PIX.flags]);
  // Widerruf wie eine Lücke der Engine (Stichprobe: t0 = t_last = τ)
  for (const r of u.revocations ?? [])
    if (r.px === undefined && r.from <= ts + RULE.GAP_GUARD_MS && r.to >= ts - RULE.GAP_GUARD_MS)
      flags |= r.flag;
  for (const r of u.badRanges) {
    const lo = r.from - RULE.GAP_GUARD_MS;
    const hi = r.to + RULE.GAP_GUARD_MS;
    if (ts >= u.dayStart && ts < u.dayEnd && ts >= lo && ts <= hi) flags |= FLAG.GAP_BOOK;
  }
  cols[PIX.flags] = String(flags);
}

async function* lines(path: string): AsyncGenerator<string> {
  if (!existsSync(path)) return;
  const rl = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  for await (const l of rl) if (l) yield l;
}

export interface HourHash {
  hour: number;
  side: number;
  n: number;
  hash: string;
}

export interface Diff {
  kind: 'only_batch' | 'only_live' | 'fields';
  t0: number;
  side: number;
  px: number;
  tLast: number;
  category: string;
  /** Spaltennamen mit Unterschied (nur fields) */
  cols?: string[];
  batch?: string;
  live?: string;
}

export interface LateRange {
  from: number;
  to: number;
  side?: number | undefined;
  px?: number | undefined;
  ticks?: number | undefined;
}

/** Deckt ein live gemeldeter Zeitraum die Zeile ab? Stufenbezogene (late_level) nur auf Seite und Stufe (Review N2). */
export function rangeCovers(
  r: LateRange,
  t0: number,
  tLast: number,
  side: number,
  px: number,
  guard: number,
): boolean {
  if (r.px !== undefined)
    return r.side === side && Math.abs(px - r.px) <= (r.ticks ?? 0) && t0 >= r.from && t0 <= r.to;
  return r.from <= tLast + guard && r.to >= t0 - guard;
}

export interface CompareContext {
  /** aggIds, die nur in einer Quelle stehen oder andere Felder haben (T je aggId) */
  tradeDiffT: number[];
  /** Zeiträume mit live-eigenen Lücken/Widerrufen; mit `px` nur für diese Seite/Stufe (± ticks) und t0 im Zeitraum */
  liveLateRanges: LateRange[];
  cmpFrom: number;
  /** nur Zeilen mit t0 < cmpTo (Anfang des Folgetags) */
  cmpTo?: number;
  /** Datenende der Nachrechnung (< dayEnd + 2 min: Vision-Datei D + 1 fehlt, Tag tail_pending) */
  batchDataEnd: number;
  batchTo: number;
}

export interface CompareResult {
  episodes: {
    batch: number;
    live: number;
    equal: number;
    diffs: number;
    /** abweichend und live nicht gekennzeichnet bzw. nicht in einem gemeldeten Zeitraum (Ziel 0) */
    silent: number;
    byCategory: Record<string, number>;
  };
  probes: { batch: number; live: number; equal: number; diffs: number };
  hours: {
    compared: number;
    countersEqual: number;
    hashEqual: number;
    differing: { hour: number; side: number; what: string }[];
  };
  gapsEqual: boolean;
  gaps: { batch: unknown[]; live: unknown[] };
  examples: Diff[];
}

function categorize(
  d: Omit<Diff, 'category'>,
  ctx: CompareContext,
  batchFlags: number | null,
  liveFlags: number | null,
): string {
  const lo = d.t0 - 90_000;
  const hi = d.tLast + 90_000;
  if (ctx.tradeDiffT.some((t) => t >= lo && t <= hi)) return 'trades_spool_vs_vision';
  if (
    (batchFlags !== null &&
      batchFlags & FLAG.TAIL_OPEN &&
      (liveFlags === null || !(liveFlags & FLAG.TAIL_OPEN))) ||
    (ctx.batchDataEnd < ctx.batchTo && d.tLast + RULE.GAP_GUARD_MS + 2_000 >= ctx.batchDataEnd)
  )
    return 'batch_tail_open_vision_d1_missing';
  const g = RULE.GAP_GUARD_MS;
  if (
    ctx.liveLateRanges.some(
      (r) => r.px === undefined && r.from <= d.tLast + g + 60_000 && r.to >= d.t0 - g - 60_000,
    )
  )
    return 'late_book_data';
  // Folge verworfener Trades: nur der 30-min-Rückblick kleiner Episoden derselben Stufe weicht ab
  if (
    d.cols?.every((c) => c === 'g_small_between' || c === 'prev_stored_dt_ms') &&
    ctx.liveLateRanges.some((r) => rangeCovers(r, d.t0, d.tLast, d.side, d.px, 0))
  )
    return 'late_followon_small_lookback';
  return 'unexplained';
}

/** Zeilenweiser Vergleich zweier sortierter Episodendateien, Stundenhash je Seite. */
export async function compareDay(o: {
  batchBase: string;
  liveBase: string;
  batchUpd: FlagUpdate;
  liveUpd: FlagUpdate;
  batchHours: HourRow[];
  liveHours: HourRow[];
  batchGaps: unknown[];
  liveGaps: unknown[];
  ctx: CompareContext;
  maxExamples?: number;
}): Promise<CompareResult> {
  const maxEx = o.maxExamples ?? 200;
  // sortierte Kopien je Vergleich (parallele Läufe mit derselben Batch-Datei stören sich nicht, Review S4)
  const sorted = (b: string, k: string) =>
    b === o.batchBase ? `${o.liveBase}.batch.${k}.sorted.tsv` : `${b}.${k}.sorted.tsv`;
  for (const b of [o.batchBase, o.liveBase])
    for (const k of ['episodes', 'probes']) sortTsv(`${b}.${k}.tsv`, sorted(b, k));
  const liveHours = o.liveHours.map((h) => ({ ...h }));
  const liveInv = (hour: number, side: number) => {
    const h = liveHours.find((x) => x.hour === hour && x.side === side);
    if (h) h.nStoredInvalid++;
  };
  const hashes = {
    batch: new Map<string, ReturnType<typeof createHash>>(),
    live: new Map<string, ReturnType<typeof createHash>>(),
  };
  const counts = { batch: new Map<string, number>(), live: new Map<string, number>() };
  const addHash = (w: 'batch' | 'live', cols: string[], line: string, dayStart: number) => {
    const fl = Number(cols[IX.flags]);
    if (fl & FLAG.SAMPLED_BELOW_F) return;
    const t0 = parsePgTs(cols[IX.t0]!);
    const k = `${Math.floor((t0 - dayStart) / 3_600_000)}|${cols[IX.side]}`;
    let h = hashes[w].get(k);
    if (!h) hashes[w].set(k, (h = createHash('sha256')));
    h.update(line + '\n');
    counts[w].set(k, (counts[w].get(k) ?? 0) + 1);
  };
  const res: CompareResult = {
    episodes: { batch: 0, live: 0, equal: 0, diffs: 0, silent: 0, byCategory: {} },
    probes: { batch: 0, live: 0, equal: 0, diffs: 0 },
    hours: { compared: 0, countersEqual: 0, hashEqual: 0, differing: [] },
    gapsEqual: JSON.stringify(o.batchGaps) === JSON.stringify(o.liveGaps),
    gaps: { batch: o.batchGaps, live: o.liveGaps },
    examples: [],
  };
  const covered = (d: Diff) =>
    o.ctx.liveLateRanges.some((r) =>
      rangeCovers(r, d.t0, d.tLast, d.side, d.px, RULE.GAP_GUARD_MS),
    );
  const addDiff = (d: Diff) => {
    // „still" = abweichend, aber live weder gekennzeichnet noch in einem live gemeldeten Zeitraum
    const lf = d.live ? Number(d.live.split('\t')[IX.flags]) : null;
    if (lf !== null ? !(lf & INVALID_MASK) && !covered(d) : !covered(d)) {
      if (
        d.category !== 'batch_tail_open_vision_d1_missing' &&
        d.category !== 'trades_spool_vs_vision'
      )
        res.episodes.silent++;
    }
    res.episodes.diffs++;
    res.episodes.byCategory[d.category] = (res.episodes.byCategory[d.category] ?? 0) + 1;
    // je Kategorie höchstens maxEx/4 Beispiele (seltene Kategorien sollen sichtbar bleiben)
    if (res.examples.filter((x) => x.category === d.category).length < maxEx / 4)
      res.examples.push(d);
  };
  const keyOf = (c: string[]) =>
    [parsePgTs(c[IX.t0]!), Number(c[IX.side]), Number(c[IX.px])] as const;
  const cmpKey = (a: readonly number[], b: readonly number[]) =>
    a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!;
  const bi = lines(sorted(o.batchBase, 'episodes'))[Symbol.asyncIterator]();
  const li = lines(sorted(o.liveBase, 'episodes'))[Symbol.asyncIterator]();
  const next = async (it: AsyncIterator<string>, upd: FlagUpdate, w: 'batch' | 'live') => {
    for (;;) {
      const r = await it.next();
      if (r.done) return null;
      const cols = r.value.split('\t');
      const tt = parsePgTs(cols[IX.t0]!);
      if (tt < o.ctx.cmpFrom || tt >= (o.ctx.cmpTo ?? Infinity)) continue;
      applyEpisodeFlags(cols, upd, w === 'live' ? liveInv : undefined);
      const line = cols.join('\t');
      addHash(w, cols, line, upd.dayStart);
      res.episodes[w]++;
      return { cols, line, key: keyOf(cols) };
    }
  };
  let b = await next(bi, o.batchUpd, 'batch');
  let l = await next(li, o.liveUpd, 'live');
  while (b || l) {
    const c = !b ? 1 : !l ? -1 : cmpKey(b.key, l.key);
    if (c === 0) {
      if (b!.line === l!.line) res.episodes.equal++;
      else {
        const cols = EPISODE_COLS.filter((_, i) => b!.cols[i] !== l!.cols[i]);
        const d = {
          kind: 'fields' as const,
          t0: b!.key[0],
          side: b!.key[1],
          px: b!.key[2],
          tLast: Math.max(parsePgTs(b!.cols[IX.tLast]!), parsePgTs(l!.cols[IX.tLast]!)),
          cols,
          batch: b!.line,
          live: l!.line,
        };
        addDiff({
          ...d,
          category: categorize(d, o.ctx, Number(b!.cols[IX.flags]), Number(l!.cols[IX.flags])),
        });
      }
      b = await next(bi, o.batchUpd, 'batch');
      l = await next(li, o.liveUpd, 'live');
    } else if (c < 0) {
      const d = {
        kind: 'only_batch' as const,
        t0: b!.key[0],
        side: b!.key[1],
        px: b!.key[2],
        tLast: parsePgTs(b!.cols[IX.tLast]!),
        batch: b!.line,
      };
      addDiff({ ...d, category: categorize(d, o.ctx, Number(b!.cols[IX.flags]), null) });
      b = await next(bi, o.batchUpd, 'batch');
    } else {
      const d = {
        kind: 'only_live' as const,
        t0: l!.key[0],
        side: l!.key[1],
        px: l!.key[2],
        tLast: parsePgTs(l!.cols[IX.tLast]!),
        live: l!.line,
      };
      addDiff({ ...d, category: categorize(d, o.ctx, null, Number(l!.cols[IX.flags])) });
      l = await next(li, o.liveUpd, 'live');
    }
  }
  // Stichproben: zeilengleich nach der Kennzeichnung
  const pb: string[] = [];
  const pl: string[] = [];
  for await (const x of lines(sorted(o.batchBase, 'probes'))) {
    const c = x.split('\t');
    const tp = parsePgTs(c[PIX.ts]!);
    if (tp < o.ctx.cmpFrom || tp >= (o.ctx.cmpTo ?? Infinity)) continue;
    applyProbeFlags(c, o.batchUpd);
    pb.push(c.join('\t'));
  }
  for await (const x of lines(sorted(o.liveBase, 'probes'))) {
    const c = x.split('\t');
    const tp = parsePgTs(c[PIX.ts]!);
    if (tp < o.ctx.cmpFrom || tp >= (o.ctx.cmpTo ?? Infinity)) continue;
    applyProbeFlags(c, o.liveUpd);
    pl.push(c.join('\t'));
  }
  res.probes.batch = pb.length;
  res.probes.live = pl.length;
  const sb = new Set(pb);
  for (const x of pl) if (sb.has(x)) res.probes.equal++;
  res.probes.diffs = pb.length + pl.length - 2 * res.probes.equal;
  // Stunden: Zähler wie refill_hour (nur volle Stunden nach cmpFrom) und Hash
  const cmpHour = Math.ceil((o.ctx.cmpFrom - o.batchUpd.dayStart) / 3_600_000);
  const hourTo =
    o.ctx.cmpTo === undefined ? 24 : Math.floor((o.ctx.cmpTo - o.batchUpd.dayStart) / 3_600_000);
  for (let hour = Math.max(0, cmpHour); hour < Math.min(24, hourTo); hour++)
    for (const side of [1, 2]) {
      res.hours.compared++;
      const hb = o.batchHours.find((h) => h.hour === hour && h.side === side);
      const hl = liveHours.find((h) => h.hour === hour && h.side === side);
      const ce = JSON.stringify(hb ?? null) === JSON.stringify(hl ?? null);
      if (ce) res.hours.countersEqual++;
      const k = `${hour}|${side}`;
      const xb = hashes.batch.get(k)?.digest('hex') ?? '';
      const xl = hashes.live.get(k)?.digest('hex') ?? '';
      if (xb === xl) res.hours.hashEqual++;
      if (!ce || xb !== xl)
        res.hours.differing.push({
          hour,
          side,
          what: `${ce ? '' : 'Zähler '}${xb === xl ? '' : `Hash (n ${counts.batch.get(k) ?? 0}/${counts.live.get(k) ?? 0})`}`.trim(),
        });
    }
  return res;
}

// ------------------------------------------------------------------------------------------ Tradequellen (T2)

export interface TradeSourceDiff {
  vision: number;
  spool: number;
  onlyVision: number;
  onlySpool: number;
  fieldDiffs: number;
  /** T der betroffenen aggIds (für die Kategorie der Episodenabweichungen) */
  diffT: number[];
  examples: unknown[];
  /** aggIds in .rest-Bereichen (per REST nachgeholt) */
  restFilled: number;
}

/** Spool-Trades als Feld (aggId aufsteigend, ohne Duplikate) – Batch-Vergleich auf derselben Tradequelle */
export function spoolTradeArray(
  dir: string,
  spec: SymbolSpec,
  from: number,
  to: number,
): TradeIn[] {
  const out: TradeIn[] = [];
  let last = -1;
  for (const t of spoolTrades(dir, spec, from, to))
    if (t.a > last) {
      out.push(t);
      last = t.a;
    }
  return out;
}

function* spoolTrades(dir: string, spec: SymbolSpec, from: number, to: number) {
  const t: AggTrade = { a: 0, px: 0, q: 0, f: 0, l: 0, T: 0, m: false };
  for (
    let h = Math.floor(from / 3_600_000) * 3_600_000 - 3_600_000;
    h < to + 3_600_000;
    h += 3_600_000
  ) {
    const day = formatDay(Math.floor(h / 86_400_000));
    const hh = String(new Date(h).getUTCHours()).padStart(2, '0');
    const p = join(dir, spec.name, day, `${hh}.csv.zst`);
    if (!existsSync(p)) continue;
    const { frames } = zstdFrames(readFileSync(p));
    for (const fr of frames) {
      const text = zstdDecompressSync(fr).toString('latin1');
      let s = 0;
      while (s < text.length) {
        let e = text.indexOf('\n', s);
        if (e < 0) e = text.length;
        if (e > s) {
          parseAggTradeRange(text, s, e, spec, t);
          if (t.T >= from && t.T < to) yield { a: t.a, px: t.px, q: t.q, T: t.T, m: t.m };
        }
        s = e + 1;
      }
    }
  }
}

function restRanges(dir: string, spec: SymbolSpec, from: number, to: number): [number, number][] {
  const out: [number, number][] = [];
  for (let h = Math.floor(from / 3_600_000) * 3_600_000; h < to; h += 3_600_000) {
    const day = formatDay(Math.floor(h / 86_400_000));
    const hh = String(new Date(h).getUTCHours()).padStart(2, '0');
    const p = join(dir, spec.name, day, `${hh}.rest`);
    if (!existsSync(p)) continue;
    for (const l of readFileSync(p, 'utf8').split('\n'))
      if (l) out.push(l.split(',').map(Number) as [number, number]);
  }
  return out;
}

/** aggId-Vergleich Spool ↔ Vision im Zeitraum [from, to) (beide aufsteigend nach aggId; Spool ohne Duplikate). */
export async function compareTradeSources(
  spec: SymbolSpec,
  from: number,
  to: number,
  spoolDir: string,
  vision: TradeSourceOptions,
): Promise<TradeSourceDiff> {
  const r: TradeSourceDiff = {
    vision: 0,
    spool: 0,
    onlyVision: 0,
    onlySpool: 0,
    fieldDiffs: 0,
    diffT: [],
    examples: [],
    restFilled: 0,
  };
  const rest = restRanges(spoolDir, spec, from, to);
  for (const [a, b] of rest) r.restFilled += b - a + 1;
  const vi = tradeEvents(spec, from, to, vision, newTradeStats())[Symbol.asyncIterator]();
  const si = spoolTrades(spoolDir, spec, from, to);
  let lastS = -1;
  const nextS = () => {
    for (;;) {
      const x = si.next();
      if (x.done) return null;
      if (x.value.a <= lastS) continue; // Duplikate (wie der Leser)
      lastS = x.value.a;
      return x.value;
    }
  };
  let v = await vi.next();
  let s = nextS();
  while (!v.done || s) {
    const va = v.done ? Infinity : v.value.a;
    const sa = s ? s.a : Infinity;
    if (va === sa) {
      r.vision++;
      r.spool++;
      const x = v.value!;
      if (x.px !== s!.px || x.q !== s!.q || x.T !== s!.T || x.m !== s!.m) {
        r.fieldDiffs++;
        r.diffT.push(x.T);
        if (r.examples.length < 20) r.examples.push({ field: true, vision: x, spool: s });
      }
      v = await vi.next();
      s = nextS();
    } else if (va < sa) {
      r.vision++;
      r.onlyVision++;
      r.diffT.push(v.value!.T);
      if (r.examples.length < 20) r.examples.push({ onlyVision: v.value });
      v = await vi.next();
    } else {
      r.spool++;
      r.onlySpool++;
      r.diffT.push(s!.T);
      if (r.examples.length < 20) r.examples.push({ onlySpool: s });
      s = nextS();
    }
  }
  return r;
}
