// Setup-Datei (KONZEPT-DAILY-BIAS §2.1, §7.1): Schema, Prüfung gegen die erlaubten Stufen und die Liste ungültiger
// Kombinationen, kanonische Serialisierung, Setup-Hash, Familien-Hash, abgeleitete Nachbar-Setups. Rein (SHA-256 über
// node:crypto).
//
// Bausteine v1 (LAB-2a + LAB-2b): Kontextfilter trend7, funding_sign, funding_extreme (Lesart sentiment/contra),
// oi_price, open_location (höchstens zwei, UND); Auslöser touch, absorption, delta_reversal (Fenster 15/30/60 min,
// Quantil 0,7/0,8/0,9); Invalidierung zone_edge (Puffer 0,15/0,25 × ATR), next_level, trigger_extreme; Ziel r
// (1/1,5/2/3), next_level, none; Zusatz-Ausstieg acceptance (Kerzen 15/30 min, n = 1/2). Bausteine späterer Etappen
// weist `validateSetup` mit „erst ab LAB-…“ ab.
import { createHash } from 'node:crypto';
import { LEVEL_KINDS, type LevelKind } from './zones.ts';

/**
 * Stand der Rechenregeln des Labor-Kerns; steht in jedem Ergebnis und ist Teil des Versuchs-Schlüssels (chain.ts).
 * Regel (KONZEPT-DAILY-BIAS §3.3): erhöhen, sobald sich irgendein Ergebnis eines Setups ändern kann – Zahl,
 * Ereignisliste, Tagesreihe, Placebo, Bootstrap, Etikett. Nicht nötig für Änderungen, die nachweislich kein
 * Ergebnis ändern (Bericht-Text, Meldungen, Tests, Umbau mit bitgleichem Ergebnis).
 *   lab-2a.1  erster Stand (Versuch 1)
 *   lab-2a.2  L* nur aus den Level-Arten des Setups (E2); D_t je Coin (S4); Ereignis mit Art von L*
 *   lab-2b.1  Bausteine LAB-2b (Kontextfilter, absorption, delta_reversal, next_level, trigger_extreme, Ziele
 *             next_level/none, acceptance), Trichter `filtered`, Blocklänge aus der Filterseite, Messungen; touch-Setups
 *             rechnen bitgleich wie lab-2a.2 (nur neue Felder im Ergebnis)
 *   lab-2b.2  funding_extreme absolute Lesart (Nutzerentscheidung 2026-12-03): Seite nach Vorzeichen von F3, extrem nur
 *             in dieser Richtung; alle anderen Bausteine unverändert
 */
export const LAB_CORE_REVISION = 'lab-2b.2';

export const LAB_SYMBOLS = ['BTCUSDT', 'ETHUSDT'] as const;
export const APPROACHES = ['from_below', 'from_above', 'both'] as const;
export const BUFFER_STEPS = [0.15, 0.25] as const;
export const TARGET_R_STEPS = [1, 1.5, 2, 3] as const;
export const CONTEXT_KINDS = [
  'trend7',
  'funding_sign',
  'funding_extreme',
  'oi_price',
  'open_location',
] as const;
export type ContextKind = (typeof CONTEXT_KINDS)[number];
/** Kontextfilter mit Lesart (Funding, §2.2) */
export const READING_KINDS: readonly ContextKind[] = ['funding_sign', 'funding_extreme'];
export const READINGS = ['sentiment', 'contra'] as const;
export const CONTEXT_IS = ['with', 'against', 'none'] as const;
export const MAX_CONTEXT = 2;
export const CANDLE_TRIGGERS = ['absorption', 'delta_reversal'] as const;
export const WINDOW_STEPS = [15, 30, 60] as const;
export const QUANTILE_STEPS = [0.7, 0.8, 0.9] as const;
export const ACCEPTANCE_CANDLE_STEPS = [15, 30] as const;
export const ACCEPTANCE_N_STEPS = [1, 2] as const;

/** Bausteine aus dem Katalog, die erst später kommen (Meldung statt „unbekannt"). */
const LATER: Record<string, string> = {
  zone_delta: 'LAB-5',
  big_trades: 'LAB-5',
  stacked_imbalance: 'LAB-5',
  naked: 'LAB-5',
  structure: 'LAB-5',
};

export interface ContextFilter {
  kind: ContextKind;
  is: (typeof CONTEXT_IS)[number];
  /** nur funding_sign / funding_extreme */
  reading?: (typeof READINGS)[number];
}

export type Trigger =
  | { kind: 'touch' }
  | { kind: (typeof CANDLE_TRIGGERS)[number]; windowMin: number; quantile: number };

export type Invalidation =
  { kind: 'zone_edge'; bufferAtr: number } | { kind: 'next_level' } | { kind: 'trigger_extreme' };

export type Target = { kind: 'r'; r: number } | { kind: 'next_level' } | { kind: 'none' };

export type ExtraExit = { kind: 'acceptance'; candleMin: number; n: number } | null;

export interface Setup {
  id: string;
  version: number;
  symbols: string[];
  context: ContextFilter[];
  zone: { kinds: LevelKind[]; minConfluence: 1 | 2 };
  approach: (typeof APPROACHES)[number];
  trigger: Trigger;
  invalidation: Invalidation;
  extraExit: ExtraExit;
  target: Target;
  watch: boolean;
  chart: boolean;
}

export class SetupError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`Setup ungültig:\n  - ${problems.join('\n  - ')}`);
    this.problems = problems;
  }
}

const isObj = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);

function keys(o: Record<string, unknown>, allowed: string[], where: string, p: string[]): void {
  for (const k of Object.keys(o))
    if (!allowed.includes(k)) p.push(`${where}: unbekanntes Feld "${k}"`);
  for (const k of allowed) if (!(k in o)) p.push(`${where}: Feld "${k}" fehlt`);
}

function later(kind: unknown, where: string, p: string[]): boolean {
  if (typeof kind === 'string' && kind in LATER) {
    p.push(`${where}: Baustein "${kind}" ist erst ab ${LATER[kind]} verfügbar`);
    return true;
  }
  return false;
}

const oneOf = (x: unknown, xs: readonly unknown[]) => xs.includes(x);

/** Prüft eine geparste Setup-Datei und gibt sie normalisiert zurück (Mengen sortiert); wirft SetupError. */
export function validateSetup(x: unknown): Setup {
  const p: string[] = [];
  if (!isObj(x)) throw new SetupError(['Setup muss ein JSON-Objekt sein']);
  keys(
    x,
    [
      'id',
      'version',
      'symbols',
      'context',
      'zone',
      'approach',
      'trigger',
      'invalidation',
      'extraExit',
      'target',
      'watch',
      'chart',
    ],
    'Setup',
    p,
  );
  if (typeof x.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(x.id))
    p.push('id: Kleinbuchstaben, Ziffern, Bindestrich (1–64 Zeichen)');
  if (!Number.isInteger(x.version) || (x.version as number) < 1) p.push('version: ganze Zahl ≥ 1');
  const symbols = Array.isArray(x.symbols) ? (x.symbols as unknown[]) : [];
  if (!Array.isArray(x.symbols) || !symbols.length) p.push('symbols: nicht leere Liste');
  for (const s of symbols)
    if (!(LAB_SYMBOLS as readonly unknown[]).includes(s))
      p.push(`symbols: ${JSON.stringify(s)} nicht erlaubt (${LAB_SYMBOLS.join(', ')})`);
  if (new Set(symbols).size !== symbols.length) p.push('symbols: doppelt');

  // Kontextfilter (§2.2): höchstens zwei, jeder Filter höchstens einmal, Lesart nur (und immer) bei Funding
  const context: ContextFilter[] = [];
  if (!Array.isArray(x.context)) p.push('context: Liste (leer = ohne Kontextfilter)');
  else {
    const list = x.context as unknown[];
    if (list.length > MAX_CONTEXT)
      p.push(`context: höchstens ${MAX_CONTEXT} Kontextfilter (UND-verknüpft)`);
    const seen = new Set<string>();
    list.forEach((c, i) => {
      const w = `context[${i}]`;
      if (!isObj(c)) {
        p.push(`${w}: Objekt { kind, is[, reading] }`);
        return;
      }
      if (later(c.kind, w, p)) return;
      if (!oneOf(c.kind, CONTEXT_KINDS)) {
        p.push(`${w}: Filter ${JSON.stringify(c.kind)} unbekannt (${CONTEXT_KINDS.join(', ')})`);
        return;
      }
      const kind = c.kind as ContextKind;
      const needsReading = READING_KINDS.includes(kind);
      keys(c, needsReading ? ['kind', 'is', 'reading'] : ['kind', 'is'], w, p);
      if (!oneOf(c.is, CONTEXT_IS)) p.push(`${w}.is: ${CONTEXT_IS.join(' | ')}`);
      if (needsReading && !oneOf(c.reading, READINGS))
        p.push(`${w}.reading: ${READINGS.join(' | ')}`);
      if (seen.has(kind))
        p.push(
          `context: Filter "${kind}" doppelt (auch mit anderer Lesart oder Seite nicht erlaubt)`,
        );
      seen.add(kind);
      const cf: ContextFilter = { kind, is: c.is as ContextFilter['is'] };
      if (needsReading) cf.reading = c.reading as NonNullable<ContextFilter['reading']>;
      context.push(cf);
    });
  }

  const z = x.zone;
  let kinds: LevelKind[] = [];
  if (!isObj(z)) p.push('zone: Objekt { kinds, minConfluence }');
  else {
    keys(z, ['kinds', 'minConfluence'], 'zone', p);
    const ks = Array.isArray(z.kinds) ? (z.kinds as unknown[]) : [];
    if (!Array.isArray(z.kinds) || !ks.length) p.push('zone.kinds: nicht leere Liste');
    for (const k of ks)
      if (!later(k, 'zone.kinds', p) && !(LEVEL_KINDS as readonly unknown[]).includes(k))
        p.push(`zone.kinds: ${JSON.stringify(k)} unbekannt (${LEVEL_KINDS.join(', ')})`);
    if (new Set(ks).size !== ks.length) p.push('zone.kinds: doppelt');
    kinds = ks.filter((k): k is LevelKind => (LEVEL_KINDS as readonly unknown[]).includes(k));
    if (z.minConfluence !== 1 && z.minConfluence !== 2) p.push('zone.minConfluence: 1 oder 2');
  }
  if (!(APPROACHES as readonly unknown[]).includes(x.approach))
    p.push(`approach: ${APPROACHES.join(' | ')}`);

  // Auslöser (§2.4)
  let trigger: Trigger | null = null;
  const t = x.trigger;
  if (!isObj(t)) p.push('trigger: Objekt { kind[, windowMin, quantile] }');
  else if (!later(t.kind, 'trigger', p)) {
    if (t.kind === 'touch') {
      keys(t, ['kind'], 'trigger', p);
      trigger = { kind: 'touch' };
    } else if (oneOf(t.kind, CANDLE_TRIGGERS)) {
      keys(t, ['kind', 'windowMin', 'quantile'], 'trigger', p);
      if (!oneOf(t.windowMin, WINDOW_STEPS))
        p.push(`trigger.windowMin: ${WINDOW_STEPS.join(' / ')}`);
      if (!oneOf(t.quantile, QUANTILE_STEPS))
        p.push(`trigger.quantile: ${QUANTILE_STEPS.join(' / ')}`);
      trigger = {
        kind: t.kind as (typeof CANDLE_TRIGGERS)[number],
        windowMin: t.windowMin as number,
        quantile: t.quantile as number,
      };
    } else
      p.push(
        `trigger.kind: ${JSON.stringify(t.kind)} unbekannt (touch, ${CANDLE_TRIGGERS.join(', ')})`,
      );
  }

  // Invalidierung (§2.5)
  let invalidation: Invalidation | null = null;
  const inv = x.invalidation;
  if (!isObj(inv)) p.push('invalidation: Objekt { kind[, bufferAtr] }');
  else if (!later(inv.kind, 'invalidation', p)) {
    if (inv.kind === 'zone_edge') {
      keys(inv, ['kind', 'bufferAtr'], 'invalidation', p);
      if (!(BUFFER_STEPS as readonly unknown[]).includes(inv.bufferAtr))
        p.push(`invalidation.bufferAtr: ${BUFFER_STEPS.join(' oder ')}`);
      invalidation = { kind: 'zone_edge', bufferAtr: inv.bufferAtr as number };
    } else if (inv.kind === 'next_level' || inv.kind === 'trigger_extreme') {
      keys(inv, ['kind'], 'invalidation', p);
      invalidation = { kind: inv.kind };
    } else
      p.push(
        `invalidation.kind: ${JSON.stringify(inv.kind)} unbekannt (zone_edge, next_level, trigger_extreme)`,
      );
  }

  // Zusatz-Ausstieg (§2.6)
  let extraExit: ExtraExit = null;
  if (x.extraExit !== null) {
    const e = x.extraExit;
    const k = isObj(e) ? e.kind : e;
    if (!later(k, 'extraExit', p)) {
      if (!isObj(e) || e.kind !== 'acceptance')
        p.push('extraExit: null oder { kind: "acceptance", candleMin, n }');
      else {
        keys(e, ['kind', 'candleMin', 'n'], 'extraExit', p);
        if (!oneOf(e.candleMin, ACCEPTANCE_CANDLE_STEPS))
          p.push(`extraExit.candleMin: ${ACCEPTANCE_CANDLE_STEPS.join(' oder ')}`);
        if (!oneOf(e.n, ACCEPTANCE_N_STEPS))
          p.push(`extraExit.n: ${ACCEPTANCE_N_STEPS.join(' oder ')}`);
        extraExit = { kind: 'acceptance', candleMin: e.candleMin as number, n: e.n as number };
      }
    }
  }

  // Ziel (§2.6)
  let target: Target | null = null;
  const tg = x.target;
  if (!isObj(tg)) p.push('target: Objekt { kind[, r] }');
  else if (!later(tg.kind, 'target', p)) {
    if (tg.kind === 'r') {
      keys(tg, ['kind', 'r'], 'target', p);
      if (!(TARGET_R_STEPS as readonly unknown[]).includes(tg.r))
        p.push(`target.r: ${TARGET_R_STEPS.join(' / ')}`);
      target = { kind: 'r', r: tg.r as number };
    } else if (tg.kind === 'next_level' || tg.kind === 'none') {
      keys(tg, ['kind'], 'target', p);
      target = { kind: tg.kind };
    } else p.push(`target.kind: ${JSON.stringify(tg.kind)} unbekannt (r, next_level, none)`);
  }

  // ungültige Kombinationen (§2.1)
  if (invalidation?.kind === 'trigger_extreme' && trigger?.kind === 'touch')
    p.push(
      'invalidation trigger_extreme braucht einen Kerzen-Auslöser (absorption, delta_reversal), nicht touch',
    );
  if (invalidation?.kind === 'trigger_extreme' && extraExit?.kind === 'acceptance')
    p.push(
      'extraExit acceptance zusammen mit invalidation trigger_extreme ist nicht erlaubt (die Kerzenregel bezieht sich auf die ferne Zonenkante, die dann jenseits der Invalidierung liegen kann)',
    );

  if (typeof x.watch !== 'boolean') p.push('watch: true/false');
  if (typeof x.chart !== 'boolean') p.push('chart: true/false');
  if (p.length) throw new SetupError(p);
  const s = x as unknown as Setup;
  return {
    id: s.id,
    version: s.version,
    symbols: [...s.symbols].sort(),
    context: context.sort((a, b) => CONTEXT_KINDS.indexOf(a.kind) - CONTEXT_KINDS.indexOf(b.kind)),
    zone: {
      kinds: [...kinds].sort((a, b) => LEVEL_KINDS.indexOf(a) - LEVEL_KINDS.indexOf(b)),
      minConfluence: s.zone.minConfluence,
    },
    approach: s.approach,
    trigger: trigger!,
    invalidation: invalidation!,
    extraExit,
    target: target!,
    watch: s.watch,
    chart: s.chart,
  };
}

/** Kerzen-Auslöser (absorption, delta_reversal)? */
export const isCandleTrigger = (t: Trigger): t is Exclude<Trigger, { kind: 'touch' }> =>
  t.kind !== 'touch';

/** Braucht das Setup Open Interest (Kontextfilter oi_price)? Für Laden und Daten-Fingerabdruck. */
export const usesOi = (s: Setup): boolean => s.context.some((c) => c.kind === 'oi_price');

/** Kanonischer JSON-Text: Schlüssel sortiert, keine Leerzeichen (Zahlen wie JSON.stringify). */
export function canonicalJson(x: unknown): string {
  if (Array.isArray(x)) return `[${x.map(canonicalJson).join(',')}]`;
  if (isObj(x))
    return `{${Object.keys(x)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(x[k])}`)
      .join(',')}}`;
  if (typeof x === 'number' && !Number.isFinite(x))
    throw new Error('canonicalJson: Zahl nicht endlich');
  return JSON.stringify(x);
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** Inhalt, der das Setup ausmacht (ohne id, version, watch, chart). */
export function setupContent(s: Setup): Omit<Setup, 'id' | 'version' | 'watch' | 'chart'> {
  return {
    symbols: s.symbols,
    context: s.context,
    zone: s.zone,
    approach: s.approach,
    trigger: s.trigger,
    invalidation: s.invalidation,
    extraExit: s.extraExit,
    target: s.target,
  };
}

/** Setup-Hash: SHA-256 des kanonisch serialisierten Inhalts ohne id, version, watch, chart. */
export function setupHash(s: Setup): string {
  return sha256(canonicalJson(setupContent(s)));
}

/**
 * Familien-Hash (§2.1): gleiche Zonen-Arten, Annäherung, Auslöser-Art, Invalidierungs-Art,
 * Kontextfilter-Arten samt Lesart – Stufen (Puffer, Ziel-k, minConfluence, Fenster …) zählen nicht.
 */
export function familyHash(s: Setup): string {
  return sha256(
    canonicalJson({
      zoneKinds: s.zone.kinds,
      approach: s.approach,
      trigger: s.trigger.kind,
      invalidation: s.invalidation.kind,
      context: s.context.map((c) => [c.kind, c.is, c.reading ?? null]).sort(),
    }),
  );
}

/**
 * Nachbar-Setups (§3.1): „ohne Kontextfilter" (null, wenn das Setup keinen hat) und „mit Auslöser touch" (null, wenn
 * es schon touch ist). Der touch-Nachbar eines Setups mit Invalidierung trigger_extreme (gibt es mit touch nicht)
 * bekommt die Standard-Invalidierung zone_edge 0,25 × ATR (E1) – LAB-2b-Festlegung. Beide sind normalisiert geprüft;
 * ihre id ist die des Setups mit Zusatz `-ohne-filter` bzw. `-touch` (die id geht nicht in den Hash ein).
 */
export function neighbours(s: Setup): { noFilter: Setup | null; noTrigger: Setup | null } {
  const id = s.id.slice(0, 50);
  return {
    noFilter: s.context.length
      ? validateSetup({ ...s, id: `${id}-ohne-filter`, context: [] })
      : null,
    noTrigger:
      s.trigger.kind !== 'touch'
        ? validateSetup({
            ...s,
            id: `${id}-touch`,
            trigger: { kind: 'touch' },
            invalidation:
              s.invalidation.kind === 'trigger_extreme'
                ? { kind: 'zone_edge', bufferAtr: 0.25 }
                : s.invalidation,
          })
        : null,
  };
}
