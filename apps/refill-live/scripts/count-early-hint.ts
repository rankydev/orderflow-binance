// Auszählung „früher Hinweis" (Konzept §4.1 S2, Frage des Nutzers): Wie viele Episoden erfüllen zum Zeitpunkt des
// frühen Hinweises (≈ t_last + 1,1 s) alle dann schon bekannten Bedingungen der vorläufigen Chart-Regel
// (r3-provisional-1: Größe G·P ≥ min, V0 > 0 bzw. V0·P ≥ v0min, V1(1 s) > 0, N = G − (V0 − V1) ≥ nPct·G) – und wie
// viele davon erfüllen 10 s später auch „Preis hält" (x10 · Tick < xBp/10 000 · P)? Reine Bedingungs-Auszählung
// innerhalb der Episode (bis t_last + 10 s); kein Kursverlauf danach, nichts aus calib.ts.
//
// Zum frühen Zeitpunkt bekannte Kennzeichen: NO_BOOK und COVERAGE_OUT (beide aus dem Buch bei t0) und die Stichprobe
// unter F; Lücken (GAP_*) und TAIL_OPEN stehen erst bei + 30 s fest – sie gehen nur in die letzte Spalte ein
// („am Ende angezeigt" = volle Regel wie im Chart).
//
//   node apps/refill-live/scripts/count-early-hint.ts <episodes.tsv> [...]   (COPY-Text der Nachrechnung)
import { createReadStream } from 'node:fs';
import { basename } from 'node:path';
import { createInterface } from 'node:readline';
import { getSymbol } from '@orderflow/core';
import {
  FLAG,
  isRefillCandidate,
  RFL_DEFAULT_N_PCT,
  RFL_DEFAULT_X_BP,
  type RflEpisodeFields,
  type RflRule,
} from '@orderflow/core/refill';
import { EPISODE_COLS } from '../../refill/src/rows.ts';

const IX = Object.fromEntries(EPISODE_COLS.map((c, i) => [c, i])) as Record<string, number>;
const num = (s: string | undefined): number | null =>
  s === undefined || s === '\\N' ? null : Number(s);

export const EARLY_KNOWN_MASK = FLAG.NO_BOOK | FLAG.COVERAGE_OUT | FLAG.SAMPLED_BELOW_F;

export const SETTINGS: { name: string; rule: RflRule }[] = [
  {
    name: 'Standard (min 100k, N 50 %, 2 Bp, V0 > 0)',
    rule: {
      minUsdt: 100_000,
      nPct: RFL_DEFAULT_N_PCT,
      xBp: RFL_DEFAULT_X_BP,
      pre: true,
      v0MinUsdt: 0,
    },
  },
  {
    name: 'streng: min 500k',
    rule: {
      minUsdt: 500_000,
      nPct: RFL_DEFAULT_N_PCT,
      xBp: RFL_DEFAULT_X_BP,
      pre: true,
      v0MinUsdt: 0,
    },
  },
  {
    name: 'streng: v0min 50k',
    rule: {
      minUsdt: 100_000,
      nPct: RFL_DEFAULT_N_PCT,
      xBp: RFL_DEFAULT_X_BP,
      pre: true,
      v0MinUsdt: 50_000,
    },
  },
];

export interface EarlyCount {
  early: number;
  stays: number;
  vanishes: number;
  /** davon am Ende (volle Regel inkl. Lücken-Kennzeichen) angezeigt */
  final: number;
}

/** Zählt für eine Episode (Felder wie gespeichert) früh / bleibt / am Ende. */
export function classifyEarly(
  e: RflEpisodeFields,
  rule: RflRule,
  tick: number,
  unitsPerUsdt: number,
): { early: boolean; stays: boolean; final: boolean } {
  const known = e.flags & EARLY_KNOWN_MASK;
  // früh: alle Bedingungen außer „Preis hält" (x10 noch offen → als erfüllt gesetzt), nur früh bekannte Kennzeichen
  const early = isRefillCandidate({ ...e, x10: 0, flags: known }, rule, tick, unitsPerUsdt);
  const stays = early && isRefillCandidate({ ...e, flags: known }, rule, tick, unitsPerUsdt);
  const final = stays && isRefillCandidate(e, rule, tick, unitsPerUsdt);
  return { early, stays, final };
}

export async function countFile(path: string, symbol: string): Promise<EarlyCount[]> {
  const spec = getSymbol(symbol);
  const upu = 10 ** (spec.priceDecimals + spec.qtyDecimals);
  const out = SETTINGS.map(() => ({ early: 0, stays: 0, vanishes: 0, final: 0 }));
  const rl = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  for await (const l of rl) {
    if (!l) continue;
    const c = l.split('\t');
    const e: RflEpisodeFields = {
      px: Number(c[IX.px!]),
      g: Number(c[IX.g!]),
      v0: num(c[IX.v0!]),
      v1: num(c[IX.v1_1!]),
      x10: num(c[IX.x10!]),
      flags: Number(c[IX.flags!]),
    };
    SETTINGS.forEach((s, i) => {
      const r = classifyEarly(e, s.rule, spec.tickRefUnits, upu);
      const o = out[i]!;
      if (!r.early) return;
      o.early++;
      if (r.stays) o.stays++;
      else o.vanishes++;
      if (r.final) o.final++;
    });
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const rows: string[] = [
    '| Symbol-Tag | Einstellung | früher Hinweis | bleibt (Preis hält) | verschwindet | Anteil verschwindet | am Ende angezeigt |',
    '|---|---|---|---|---|---|---|',
  ];
  for (const p of process.argv.slice(2)) {
    const m = /(BTCUSDT|ETHUSDT)-(\d{4}-\d{2}-\d{2})/.exec(basename(p));
    if (!m) throw new Error(`Symbol/Tag nicht im Dateinamen: ${p}`);
    const res = await countFile(p, m[1]!);
    res.forEach((r, i) =>
      rows.push(
        `| ${m[1]} ${m[2]} | ${SETTINGS[i]!.name} | ${r.early} | ${r.stays} | ${r.vanishes} | ${r.early ? ((100 * r.vanishes) / r.early).toFixed(1) : '–'} % | ${r.final} |`,
      ),
    );
  }
  console.log(rows.join('\n'));
}
