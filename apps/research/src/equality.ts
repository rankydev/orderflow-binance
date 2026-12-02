// Gleichheit Forschungsbasis ↔ Produktions-DB (KONZEPT-DAILY-BIAS §5.2, §10; LAB-2a): an den festgelegten Tagen
// müssen das Volumen je Preiszeile (fp_1d_b100) und damit die VP-Level aus der Rohdatei identisch mit der DB
// sein; dazu der Tagesbalken (bar_1d) gegen die Minuten der aggTrades. Zwei Quellen für die DB-Seite:
//   --db      eine Datenbank aus OF_DB_* (die Wegwerf-DB, in die der Importer die Tage geladen hat)
//   --export  eine Exportdatei aus der Produktions-DB (nur lesende Abfrage, Format siehe parseExport)
// Verglichen wird nur (keine Setup-Auswertung) – darum dürfen hier auch Tage des gesperrten Zeitraums stehen.
import { formatDay, parseDay } from '@orderflow/core';
import { vpLevelPrices } from '@orderflow/core/lab';
import type { Sql } from '@orderflow/db';
import type { ResearchDay } from './day.ts';

/** Gleichheitstage (§10; BTC 2026-10-30 ergänzt nach Review 13 N1). */
export const EQUALITY_DAYS: Readonly<Record<string, readonly string[]>> = {
  BTCUSDT: [
    '2026-06-10',
    '2026-06-30',
    '2026-07-01',
    '2026-08-15',
    '2026-08-31',
    '2026-09-01',
    '2026-10-26',
    '2026-10-30',
    '2026-10-31',
    '2026-11-01',
    '2026-11-21',
  ],
  ETHUSDT: [
    '2026-06-10',
    '2026-06-30',
    '2026-07-01',
    '2026-08-15',
    '2026-08-31',
    '2026-09-01',
    '2026-10-26',
    '2026-10-31',
    '2026-11-01',
    '2026-11-21',
  ],
};

export interface FpRow {
  px: number;
  buy: number;
  sell: number;
}

export interface Bar1d {
  open: number;
  high: number;
  low: number;
  close: number;
  buy: number;
  sell: number;
}

export interface DbDay {
  fp: FpRow[];
  bar: Bar1d | null;
}

export const dbKey = (sym: string, day: string) => `${sym} ${day}`;

/**
 * Exportdatei (psql -At, eine Zeile je Datensatz; andere Zeilen werden ignoriert):
 *   fp|<SYM>|<YYYY-MM-DD>|<px>|<buy_q>|<sell_q>
 *   bar|<SYM>|<YYYY-MM-DD>|<open>|<high>|<low>|<close>|<buy_q>|<sell_q>
 */
export function parseExport(text: string): Map<string, DbDay> {
  const out = new Map<string, DbDay>();
  const get = (sym: string, day: string) => {
    parseDay(day);
    const k = dbKey(sym, day);
    let d = out.get(k);
    if (!d) out.set(k, (d = { fp: [], bar: null }));
    return d;
  };
  const int = (s: string, what: string) => {
    if (!/^-?\d+$/.test(s))
      throw new Error(`Export: ${what} keine ganze Zahl: ${JSON.stringify(s)}`);
    const n = Number(s);
    if (!Number.isSafeInteger(n)) throw new Error(`Export: ${what} zu groß`);
    return n;
  };
  text.split('\n').forEach((line, i) => {
    const f = line.trim().split('|');
    if (f[0] === 'fp') {
      if (f.length !== 6) throw new Error(`Export Zeile ${i + 1}: fp mit ${f.length} Feldern`);
      get(f[1]!, f[2]!).fp.push({
        px: int(f[3]!, 'px'),
        buy: int(f[4]!, 'buy_q'),
        sell: int(f[5]!, 'sell_q'),
      });
    } else if (f[0] === 'bar') {
      if (f.length !== 9) throw new Error(`Export Zeile ${i + 1}: bar mit ${f.length} Feldern`);
      const d = get(f[1]!, f[2]!);
      if (d.bar) throw new Error(`Export Zeile ${i + 1}: bar doppelt`);
      d.bar = {
        open: int(f[3]!, 'open'),
        high: int(f[4]!, 'high'),
        low: int(f[5]!, 'low'),
        close: int(f[6]!, 'close'),
        buy: int(f[7]!, 'buy_q'),
        sell: int(f[8]!, 'sell_q'),
      };
    }
  });
  for (const d of out.values()) d.fp.sort((a, b) => a.px - b.px);
  return out;
}

/** Dieselben Datensätze aus einer Datenbank (nur lesend; je Tag Gleichheit auf ts, Index-Zugriff). */
export async function readDbDays(
  sql: Sql,
  sym: string,
  days: readonly string[],
): Promise<Map<string, DbDay>> {
  const out = new Map<string, DbDay>();
  for (const day of days) {
    const ts = new Date(`${day}T00:00:00Z`);
    const fp = await sql<{ px: number; buy: string; sell: string }[]>`
      SELECT f.px, f.buy_q::text AS buy, f.sell_q::text AS sell
        FROM fp_1d_b100 f JOIN symbol s USING (sym_id)
       WHERE s.name = ${sym} AND f.ts = ${ts} ORDER BY f.px`;
    const [b] = await sql<
      { o: number; h: number; l: number; c: number; buy: string; sell: string }[]
    >`
      SELECT b.open_px AS o, b.high_px AS h, b.low_px AS l, b.close_px AS c, b.buy_q::text AS buy, b.sell_q::text AS sell
        FROM bar_1d b JOIN symbol s USING (sym_id)
       WHERE s.name = ${sym} AND b.ts = ${ts}`;
    if (!fp.length && !b) continue;
    out.set(dbKey(sym, day), {
      fp: fp.map((r) => ({ px: r.px, buy: Number(r.buy), sell: Number(r.sell) })),
      bar: b
        ? { open: b.o, high: b.h, low: b.l, close: b.c, buy: Number(b.buy), sell: Number(b.sell) }
        : null,
    });
  }
  return out;
}

/** Tagesbalken aus den aggTrades-Minuten einer Forschungsdatei. */
export function researchBar(d: ResearchDay): Bar1d | null {
  let open: number | null = null;
  let close: number | null = null;
  let high = -Infinity;
  let low = Infinity;
  let buy = 0;
  let sell = 0;
  for (let m = 0; m < 1440; m++) {
    const o = d.agg.o[m];
    if (o === null || o === undefined) continue;
    if (open === null) open = o;
    close = d.agg.c[m]!;
    high = Math.max(high, d.agg.h[m]!);
    low = Math.min(low, d.agg.l[m]!);
    buy += d.agg.buy[m]!;
    sell += d.agg.sell[m]!;
  }
  return open === null ? null : { open, high, low, close: close!, buy, sell };
}

export interface DayComparison {
  sym: string;
  day: string;
  equal: boolean;
  rows: { research: number; db: number; differing: number };
  levels: { research: ReturnType<typeof vpLevelPrices>; db: ReturnType<typeof vpLevelPrices> };
  bar: 'equal' | 'differs' | 'missing';
  notes: string[];
}

export function compareDay(d: ResearchDay, db: DbDay | undefined): DayComparison {
  const notes: string[] = [];
  const rowPx = d.units.vpRowPx;
  const r = new Map<number, FpRow>();
  d.vp.px.forEach((px, i) => r.set(px, { px, buy: d.vp.buy[i]!, sell: d.vp.sell[i]! }));
  const fp = db?.fp ?? [];
  const k = new Map(fp.map((x) => [x.px, x]));
  let differing = 0;
  for (const px of new Set([...r.keys(), ...k.keys()])) {
    const a = r.get(px);
    const b = k.get(px);
    if (!a || !b || a.buy !== b.buy || a.sell !== b.sell) {
      differing++;
      if (differing <= 5)
        notes.push(
          `Zeile ${px}: Rohdatei ${a ? `${a.buy}/${a.sell}` : '–'} · DB ${b ? `${b.buy}/${b.sell}` : '–'}`,
        );
    }
  }
  const lr = vpLevelPrices({ rowPx, px: d.vp.px, buy: d.vp.buy, sell: d.vp.sell });
  const ld = vpLevelPrices({
    rowPx,
    px: fp.map((x) => x.px),
    buy: fp.map((x) => x.buy),
    sell: fp.map((x) => x.sell),
  });
  const rb = researchBar(d);
  const bar = !db?.bar
    ? 'missing'
    : rb && JSON.stringify(rb) === JSON.stringify(db.bar)
      ? 'equal'
      : 'differs';
  if (bar === 'differs')
    notes.push(`bar_1d: Rohdatei ${JSON.stringify(rb)} · DB ${JSON.stringify(db!.bar)}`);
  if (!db) notes.push('Tag fehlt auf der DB-Seite');
  const equal =
    !!db && differing === 0 && JSON.stringify(lr) === JSON.stringify(ld) && bar === 'equal';
  return {
    sym: d.symbol,
    day: d.day,
    equal,
    rows: { research: r.size, db: k.size, differing },
    levels: { research: lr, db: ld },
    bar,
    notes,
  };
}

export const todayList = (sym: string, only?: string[]): string[] =>
  (only ?? [...(EQUALITY_DAYS[sym] ?? [])]).map((d) => formatDay(parseDay(d)));
