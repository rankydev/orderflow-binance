// URL-Zustand der App (Etappe 2): ein Codec je Chart-Panel mit optionalem Präfix plus die wenigen
// App-weiten Parameter. Panel 0 hat KEIN Präfix und behält exakt die bisherigen Parameternamen und deren
// Reihenfolge (sym, tf, type, r, Footprint, Profil, Big Trades, TPO), damit jeder alte Link unverändert
// funktioniert. Das zweite Panel (Split View, Etappe 6) hat das Präfix `b.` (b.sym, b.tf, …), dazu
// split=1&sp=… (split.ts). App-weit (nie mit Präfix): tz, debug.
//
// Die Einzel-Codecs (footprint-options, profile/model, bigtrades/model, tpo/model, time-format) bleiben
// die Quelle der Wahrheit; dieses Modul setzt sie nur je Panel zusammen.
import {
  footprintParamsQuery,
  parseFootprintParams,
  type FootprintOptions,
} from './footprint-options.ts';
import { parseProfileParams, profileParamsQuery, type ProfileParams } from './profile/model.ts';
import {
  bigTradesParamsQuery,
  parseBigTradesParams,
  type BigTradesParams,
} from './bigtrades/model.ts';
import { parseTpoParams, tpoParamsQuery, type TpoOptions } from './tpo/model.ts';
import { liqParamsQuery, parseLiqParams, type LiqParams } from './liq/model.ts';
import { lqzParamsQuery, parseLqzParams, type LqzParams } from './liqzone/model.ts';
import { parseRflParams, rflParamsQuery, type RflParams } from './refill/model.ts';
import { depthParamsQuery, parseDepthParams, type DepthParams } from './depth/model.ts';
import { dvParamsQuery, parseDvParams, type DvParams } from './cvddiv/model.ts';
import { parseZoneSetting, zoneSettingQuery, type ZoneSetting } from './time-format.ts';
import {
  cvdModeQuery,
  parseCvdMode,
  parseSubPaneToggles,
  subPaneDefaults,
  subPaneTogglesQuery,
  type CvdModeParam,
  type SubPaneToggles,
} from './sub-panes.ts';

/** Präfix des ersten (heutigen) Panels und eines späteren zweiten Panels. */
export const PANEL_PREFIX = { a: '', b: 'b.' } as const;

export const DEFAULT_SYM = 'BTCUSDT';
export const DEFAULT_TF = '1m';

export type PanelViewKind = 'chart' | 'tpo';

/** Zustand eines Panels, wie er aus der URL gelesen wird. */
export interface PanelUrl {
  /** sym aus der URL oder null (nicht angegeben) – wichtig für die Big-Trades-Schwelle der URL */
  symParam: string | null;
  sym: string;
  tf: string;
  /** Zeilengröße: 'auto' oder positive ganze Ticks als Text */
  r: string;
  fpo: FootprintOptions;
  prof: ProfileParams;
  bt: BigTradesParams;
  /** Liquidationen (Etappe B): lq, lqmin; Namensraum lq… (B2: lqz…) */
  lq: LiqParams;
  /** Geschätzte Liquidationszonen (Etappe B2c): lqz, lqzlev, lqzlb, lqzmin, lqzs, lqzo, lqzn, lqzhl */
  lqz: LqzParams;
  /** Tiefenleiste (Etappe B): dp, dpw, dps */
  dp: DepthParams;
  /** Refill (Etappe R3, vorläufig): rf, rfmin, rfn, rfx, rfpre, rfloc */
  rf: RflParams;
  /** CVD-Divergenz (Beobachtung): dv, dvq, dvx, dvh */
  dv: DvParams;
  /** Schaltbare Unterflächen (sub-panes.ts): vb=0 = Volumenbalken aus, cvd=1 = CVD-Linie an */
  panes: SubPaneToggles;
  /** CVD-Modus: je Tag (Standard) oder fortlaufend (cvdm=run) */
  cvdMode: CvdModeParam;
  view: PanelViewKind;
  tpo: TpoOptions;
  /** Zielzeit (s) aus at=… oder null; wird nur gelesen, nie geschrieben */
  at: number | null;
}

/** Was ein Panel in die URL schreibt (Big-Trades-Schwelle bereits aufgelöst). */
export interface PanelUrlOut {
  sym: string;
  tf: string;
  r: string;
  fpo: FootprintOptions;
  prof: ProfileParams;
  bt: BigTradesParams;
  /** Untergrenze der Big-Trades-Schwelle des Symbols (btmin wird bei „aus" nur abweichend geschrieben) */
  btFloor: number | null;
  lq?: LiqParams;
  lqz?: LqzParams;
  dp?: DepthParams;
  rf?: RflParams;
  dv?: DvParams;
  /** Unterflächen; fehlt = Standard (nichts geschrieben) */
  panes?: SubPaneToggles;
  cvdMode?: CvdModeParam;
  view: PanelViewKind;
  tpo: TpoOptions;
}

/** App-weite Parameter. */
export interface AppUrl {
  tz: ZoneSetting;
  debug: boolean;
}

/**
 * Sicht auf die Parameter eines Panels: mit Präfix nur die Schlüssel `<präfix>name`, ohne Präfix; ohne
 * Präfix alle Schlüssel ohne Punkt (Parameter anderer Panels werden so nie gelesen).
 */
export function scopedParams(q: URLSearchParams, prefix: string): URLSearchParams {
  const out = new URLSearchParams();
  for (const [k, v] of q) {
    if (prefix === '') {
      if (!k.includes('.')) out.append(k, v);
    } else if (k.startsWith(prefix) && k.length > prefix.length) {
      out.append(k.slice(prefix.length), v);
    }
  }
  return out;
}

/** Nur positive ganze Ticks gelten als manuelle Zeilengröße; alles andere (z. B. r=0) = auto. */
export function parseRowMode(v: string | null): string {
  return v && /^[1-9]\d*$/.test(v) ? v : 'auto';
}

export function parsePanelUrl(q: URLSearchParams, prefix = ''): PanelUrl {
  const p = scopedParams(q, prefix);
  const tpo = parseTpoParams(p);
  const atRaw = p.get('at');
  const at =
    atRaw !== null && atRaw !== '' && Number.isFinite(Number(atRaw)) ? Number(atRaw) : null;
  return {
    symParam: p.get('sym'),
    sym: p.get('sym') ?? DEFAULT_SYM,
    tf: p.get('tf') ?? DEFAULT_TF,
    r: parseRowMode(p.get('r')),
    fpo: parseFootprintParams(p),
    prof: parseProfileParams(p),
    bt: parseBigTradesParams(p),
    lq: parseLiqParams(p),
    lqz: parseLqzParams(p),
    dp: parseDepthParams(p),
    rf: parseRflParams(p),
    dv: parseDvParams(p),
    panes: parseSubPaneToggles(p),
    cvdMode: parseCvdMode(p),
    view: tpo.view,
    tpo: tpo.tpo,
    at,
  };
}

/** Jedem Schlüssel eines Query-Teils (`&k=v&k2`) das Präfix voranstellen. */
export function prefixQuery(q: string, prefix: string): string {
  if (!prefix || !q) return q;
  return q
    .split('&')
    .map((part) => (part === '' ? part : prefix + part))
    .join('&');
}

/**
 * Query-Teil eines Panels mit führendem & – ohne Präfix exakt in der bisherigen Form
 * (`&sym=…&tf=…&type=…&r=…` + Footprint + Profil + Big Trades + TPO).
 */
export function panelQuery(s: PanelUrlOut, prefix = ''): string {
  const q =
    `&sym=${encodeURIComponent(s.sym)}&tf=${encodeURIComponent(s.tf)}&type=${s.fpo.type}&r=${s.r}` +
    footprintParamsQuery(s.fpo) +
    // Unterflächen direkt nach den Footprint-/Stats-Parametern, nur Abweichungen vom Standard
    subPaneTogglesQuery(s.panes ?? subPaneDefaults()) +
    cvdModeQuery(s.cvdMode ?? 'day') +
    profileParamsQuery(s.prof) +
    bigTradesParamsQuery(s.bt, s.btFloor) +
    // Etappe B: nur wenn an (alte Links und die Form ohne diese Ebenen bleiben unverändert)
    (s.lq ? liqParamsQuery(s.lq) : '') +
    (s.lqz ? lqzParamsQuery(s.lqz) : '') +
    (s.dp ? depthParamsQuery(s.dp) : '') +
    (s.rf ? rflParamsQuery(s.rf) : '') +
    (s.dv ? dvParamsQuery(s.dv) : '') +
    tpoParamsQuery(s.view, s.tpo);
  return prefixQuery(q, prefix);
}

export function parseAppUrl(q: URLSearchParams): AppUrl {
  return { tz: parseZoneSetting(q), debug: q.has('debug') };
}

export function appQuery(a: AppUrl): string {
  return `${zoneSettingQuery(a.tz)}${a.debug ? '&debug' : ''}`;
}

/**
 * Vollständige Suche (`?…`): Panels in ihrer Reihenfolge, danach `extra` (Etappe 6: `&split=1&sp=…`,
 * split.ts), danach die App-Parameter. Ohne extra exakt die bisherige Form.
 */
export function buildSearch(panels: readonly string[], app: AppUrl, extra = ''): string {
  return `?${(panels.join('') + extra + appQuery(app)).replace(/^&/, '')}`;
}
