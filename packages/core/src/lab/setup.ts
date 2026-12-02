// Setup-Datei (KONZEPT-DAILY-BIAS §2.1, §7.1): Schema, Prüfung gegen die erlaubten Stufen, kanonische
// Serialisierung, Setup-Hash, Familien-Hash, abgeleitete Nachbar-Setups. Rein (SHA-256 über node:crypto).
//
// LAB-2a kennt nur die Bausteine dieser Etappe: keine Kontextfilter, Auslöser `touch`, Invalidierung
// `zone_edge` (Puffer 0,15 oder 0,25 × ATR), Ziel `r` (1 / 1,5 / 2 / 3), kein Zusatz-Ausstieg. Andere
// Bausteine aus dem Katalog (§2.2–2.6) weist `validateSetup` mit „erst ab LAB-2b“ ab.
import { createHash } from 'node:crypto';
import { LEVEL_KINDS, type LevelKind } from './zones.ts';

/**
 * Stand der Rechenregeln des Labor-Kerns; steht in jedem Ergebnis und ist Teil des Versuchs-Schlüssels (chain.ts).
 * Regel (KONZEPT-DAILY-BIAS §3.3): erhöhen, sobald sich irgendein Ergebnis eines Setups ändern kann – Zahl,
 * Ereignisliste, Tagesreihe, Placebo, Bootstrap, Etikett. Nicht nötig für Änderungen, die nachweislich kein
 * Ergebnis ändern (Bericht-Text, Meldungen, Tests, Umbau mit bitgleichem Ergebnis).
 *   lab-2a.1  erster Stand (Versuch 1)
 *   lab-2a.2  L* nur aus den Level-Arten des Setups (E2); D_t je Coin (S4); Ereignis mit Art von L*
 */
export const LAB_CORE_REVISION = 'lab-2a.2';

export const LAB_SYMBOLS = ['BTCUSDT', 'ETHUSDT'] as const;
export const APPROACHES = ['from_below', 'from_above', 'both'] as const;
export const BUFFER_STEPS = [0.15, 0.25] as const;
export const TARGET_R_STEPS = [1, 1.5, 2, 3] as const;

/** Bausteine aus dem Katalog, die erst später kommen (Meldung statt „unbekannt"). */
const LATER: Record<string, string> = {
  absorption: 'LAB-2b',
  delta_reversal: 'LAB-2b',
  zone_delta: 'LAB-5',
  big_trades: 'LAB-5',
  stacked_imbalance: 'LAB-5',
  next_level: 'LAB-2b',
  trigger_extreme: 'LAB-2b',
  none: 'LAB-2b',
  acceptance: 'LAB-2b',
  trend7: 'LAB-2b',
  funding_sign: 'LAB-2b',
  funding_extreme: 'LAB-2b',
  oi_price: 'LAB-2b',
  open_location: 'LAB-2b',
};

export interface Setup {
  id: string;
  version: number;
  symbols: string[];
  context: { kind: string; is: 'with' | 'against' | 'none'; reading?: string }[];
  zone: { kinds: LevelKind[]; minConfluence: 1 | 2 };
  approach: (typeof APPROACHES)[number];
  trigger: { kind: 'touch' };
  invalidation: { kind: 'zone_edge'; bufferAtr: number };
  extraExit: null;
  target: { kind: 'r'; r: number };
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
  if (!Array.isArray(x.context)) p.push('context: Liste (leer = ohne Kontextfilter)');
  else
    for (const c of x.context as unknown[]) {
      const k = isObj(c) ? c.kind : undefined;
      if (!later(k, 'context', p)) p.push(`context: Filter ${JSON.stringify(k)} unbekannt`);
    }
  const z = x.zone;
  let kinds: LevelKind[] = [];
  if (!isObj(z)) p.push('zone: Objekt { kinds, minConfluence }');
  else {
    keys(z, ['kinds', 'minConfluence'], 'zone', p);
    const ks = Array.isArray(z.kinds) ? (z.kinds as unknown[]) : [];
    if (!Array.isArray(z.kinds) || !ks.length) p.push('zone.kinds: nicht leere Liste');
    for (const k of ks)
      if (!(LEVEL_KINDS as readonly unknown[]).includes(k))
        p.push(`zone.kinds: ${JSON.stringify(k)} unbekannt (${LEVEL_KINDS.join(', ')})`);
    if (new Set(ks).size !== ks.length) p.push('zone.kinds: doppelt');
    kinds = ks.filter((k): k is LevelKind => (LEVEL_KINDS as readonly unknown[]).includes(k));
    if (z.minConfluence !== 1 && z.minConfluence !== 2) p.push('zone.minConfluence: 1 oder 2');
  }
  if (!(APPROACHES as readonly unknown[]).includes(x.approach))
    p.push(`approach: ${APPROACHES.join(' | ')}`);
  const t = x.trigger;
  if (!isObj(t)) p.push('trigger: Objekt { kind }');
  else if (!later(t.kind, 'trigger', p)) {
    if (t.kind !== 'touch') p.push(`trigger.kind: ${JSON.stringify(t.kind)} unbekannt (touch)`);
    else keys(t, ['kind'], 'trigger', p);
  }
  const inv = x.invalidation;
  if (!isObj(inv)) p.push('invalidation: Objekt { kind, bufferAtr }');
  else if (!later(inv.kind, 'invalidation', p)) {
    if (inv.kind !== 'zone_edge')
      p.push(`invalidation.kind: ${JSON.stringify(inv.kind)} unbekannt (zone_edge)`);
    else {
      keys(inv, ['kind', 'bufferAtr'], 'invalidation', p);
      if (!(BUFFER_STEPS as readonly unknown[]).includes(inv.bufferAtr))
        p.push(`invalidation.bufferAtr: ${BUFFER_STEPS.join(' oder ')}`);
    }
  }
  if (x.extraExit !== null) {
    const k = isObj(x.extraExit) ? x.extraExit.kind : x.extraExit;
    if (!later(k, 'extraExit', p)) p.push('extraExit: null');
  }
  const tg = x.target;
  if (!isObj(tg)) p.push('target: Objekt { kind, r }');
  else if (!later(tg.kind, 'target', p)) {
    if (tg.kind !== 'r') p.push(`target.kind: ${JSON.stringify(tg.kind)} unbekannt (r)`);
    else {
      keys(tg, ['kind', 'r'], 'target', p);
      if (!(TARGET_R_STEPS as readonly unknown[]).includes(tg.r))
        p.push(`target.r: ${TARGET_R_STEPS.join(' / ')}`);
    }
  }
  if (typeof x.watch !== 'boolean') p.push('watch: true/false');
  if (typeof x.chart !== 'boolean') p.push('chart: true/false');
  if (p.length) throw new SetupError(p);
  const s = x as unknown as Setup;
  return {
    id: s.id,
    version: s.version,
    symbols: [...s.symbols].sort(),
    context: [],
    zone: {
      kinds: [...kinds].sort((a, b) => LEVEL_KINDS.indexOf(a) - LEVEL_KINDS.indexOf(b)),
      minConfluence: s.zone.minConfluence,
    },
    approach: s.approach,
    trigger: { kind: 'touch' },
    invalidation: { kind: 'zone_edge', bufferAtr: s.invalidation.bufferAtr },
    extraExit: null,
    target: { kind: 'r', r: s.target.r },
    watch: s.watch,
    chart: s.chart,
  };
}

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
 * Nachbar-Setups (§3.1): „ohne Kontextfilter" (null, wenn das Setup keinen hat) und „mit Auslöser touch"
 * (null, wenn es schon touch ist). In LAB-2a gibt es weder Filter noch andere Auslöser – beide sind null.
 */
export function neighbours(s: Setup): { noFilter: Setup | null; noTrigger: Setup | null } {
  return {
    noFilter: s.context.length ? { ...s, context: [] } : null,
    noTrigger: s.trigger.kind !== 'touch' ? { ...s, trigger: { kind: 'touch' } } : null,
  };
}
