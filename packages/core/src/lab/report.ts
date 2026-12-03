// Textbericht und Kurzergebnis eines Laufs (KONZEPT-DAILY-BIAS §3.1, §3.3, §3.4, §4.1). Rein; der Bericht
// hängt nur vom Ergebnis, vom Setup und vom Stand des Versuchszählers ab (keine Uhrzeit) – gleicher
// Setup-Hash + gleiche Daten + gleicher Startwert + gleicher Zählerstand → bitgleicher Bericht.
import type { CostModel } from './costs.ts';
import { SLIP_STRESS } from './costs.ts';
import { UNLOCK_BUDGET } from './chain.ts';
import { DEV_FROM, DEV_TO, LOCK_FROM, LOCK_TO } from './periods.ts';
import type { LabRunResult, PeriodResult } from './run.ts';
import type { Setup } from './setup.ts';
import {
  chanceZ,
  labelOf,
  lockedLabelOf,
  MIN_EVENT_DAYS,
  MIN_EVENTS,
  type Label,
  type LockedLabel,
} from './stats.ts';

export interface TrialInfo {
  /** „Versuch k von N" */
  k: number | null;
  n: number;
  unlocksUsed: number;
  /** Nummer der Öffnung dieses Setups (null = nicht geöffnet) */
  unlockNo: number | null;
  /** früherer Versuch desselben Setups mit anderen Rechenregeln oder Daten */
  predecessor?: { k: number; coreRevision: string; dataFingerprint: string } | null;
  /** Zähler/Kopf nicht am Standardort (Test- oder Fremdpfad) */
  offRepo?: boolean;
}

export interface Verdict {
  z: number;
  threshold: number | null;
  label: Label;
  locked: { label: LockedLabel; events: number } | null;
}

export function verdictOf(r: LabRunResult, trials: TrialInfo): Verdict {
  const p = r.development;
  const z = chanceZ(trials.n);
  const threshold = p.boot.seD === null ? null : z * p.boot.seD;
  return {
    z,
    threshold,
    label: labelOf({
      events: p.events,
      eventDays: p.eventDays,
      meanNet: p.meanNet,
      meanD: p.placebo.meanD,
      threshold,
    }),
    locked: r.locked
      ? {
          label: lockedLabelOf({
            events: r.locked.events,
            meanNet: r.locked.meanNet,
            meanD: r.locked.placebo.meanD,
          }),
          events: r.locked.events,
        }
      : null,
  };
}

/** Zahl mit Dezimalkomma; „–" für null. */
export function fmt(x: number | null | undefined, k = 3): string {
  if (x === null || x === undefined || Number.isNaN(x)) return '–';
  const s = x.toFixed(k);
  return (s === `-${(0).toFixed(k)}` ? (0).toFixed(k) : s).replace('.', ',');
}

const pct = (x: number | null, k = 1) => (x === null ? '–' : `${fmt(x * 100, k)} %`);
const iv = (i: { lo: number; hi: number } | null) => (i ? `[${fmt(i.lo)}; ${fmt(i.hi)}]` : '[–]');
const signed = (x: number | null, k = 3) => (x === null ? '–' : `${x > 0 ? '+' : ''}${fmt(x, k)}`);

export interface ReportMeta {
  coreRevision: string;
  dataFingerprint: string;
  dataNote: string;
  setupHash: string;
  familyHash: string;
}

/** Bausteine eines Setups in einer Zeile (Bericht, Übersicht). */
export function describeSetup(setup: Setup): string {
  const t = setup.trigger;
  const trig =
    t.kind === 'touch'
      ? 'touch'
      : `${t.kind} (Fenster ${t.windowMin} min, Quantil ${fmt(t.quantile, 1)})`;
  const inv = setup.invalidation;
  const invs =
    inv.kind === 'zone_edge'
      ? `zone_edge ${fmt(inv.bufferAtr, 2)} × ATR`
      : inv.kind === 'next_level'
        ? 'next_level (+0,15 × ATR; Rückfall zone_edge 0,25)'
        : 'trigger_extreme (Kerzenhoch +0,05 × ATR, mind. 0,25 × ATR)';
  const tg = setup.target;
  const tgs =
    tg.kind === 'r'
      ? `${fmt(tg.r, 1)} R`
      : tg.kind === 'next_level'
        ? 'next_level (Rückfall 1 R)'
        : 'none (nur Zeit-Ausstieg)';
  const ex = setup.extraExit
    ? ` · Zusatz acceptance (${setup.extraExit.n} × ${setup.extraExit.candleMin}-min-Kerze jenseits der fernen Kante)`
    : '';
  const ctx = setup.context.length
    ? setup.context.map((c) => `${c.kind}${c.reading ? `/${c.reading}` : ''} ${c.is}`).join(' UND ')
    : '–';
  return `Zone ${setup.zone.kinds.join(', ')} (Konfluenz ≥ ${setup.zone.minConfluence}) · Annäherung ${setup.approach} · Kontext ${ctx} · Auslöser ${trig} · Invalidierung ${invs} · Ziel ${tgs}${ex}`;
}

/** Kurzergebnis eines Nachbar-Setups für die Spalten „ohne Filter"/„ohne Auslöser" (§3.1). */
export interface NeighbourLine {
  setupHash: string;
  events: number;
  eventDays: number;
  meanNet: number | null;
  net: { lo: number; hi: number } | null;
  meanD: number | null;
}

export function neighbourLine(r: LabRunResult): NeighbourLine {
  const p = r.development;
  return {
    setupHash: r.setupHash,
    events: p.events,
    eventDays: p.eventDays,
    meanNet: p.meanNet,
    net: p.boot.net,
    meanD: p.placebo.meanD,
  };
}

const nbText = (x: NeighbourLine) =>
  `${x.events} Ereignisse an ${x.eventDays} Tagen, mittleres R nach Kosten ${fmt(x.meanNet)} ${iv(x.net)}, Vorsprung vor Placebo ${signed(x.meanD)} (Nachbar-Setup ${x.setupHash.slice(0, 12)}, eigener gezählter Versuch)`;

function periodBlock(p: PeriodResult, setup: Setup, few: boolean): string[] {
  const L: string[] = [];
  const grey = few ? ' (zu wenige Fälle – Zahlen nur zur Information)' : '';
  L.push(`Fallzahl: ${p.events} Ereignisse an ${p.eventDays} Ereignistagen${grey}`);
  const f = p.funnel;
  L.push(
    `Trichter: passende Zonen ${f.matching} (davon P_ref im Band ${f.undefinedInBand}, Kontextfilter nicht erfüllt ${f.filtered}) → vor 00:05 berührt ${f.early} · unberührt ${f.untouched} · berührt ${f.touched} → ohne Einstieg ${f.noEntry} (Zone vorher gebrochen ${f.noEntryBroken}${setup.trigger.kind === 'touch' ? '' : `, Auslöser im Fenster nicht erfüllt ${f.noEntryNoTrigger}, ohne |Delta|-Schwelle ${f.noEntryNoThreshold}`}) · Einstieg ${f.entered}; offen bei fehlender Minute (Lücke) ${f.gap}`,
  );
  L.push(
    `Mittleres R vor Kosten ${fmt(p.meanGross)} ${iv(p.boot.gross)} | nach Kosten ${fmt(p.meanNet)} ${iv(p.boot.net)}   (90-%-Bereich)`,
  );
  L.push(
    `Median nach Kosten ${fmt(p.medianNet)} · Summe nach Kosten ${fmt(p.sumNet, 2)} R · Ausgänge: Ziel ${p.exits.target}, invalidiert ${p.exits.invalidated}${setup.extraExit ? `, acceptance ${p.exits.acceptance}` : ''}, Zeit ${p.exits.time}`,
  );
  L.push(
    setup.target.kind === 'r'
      ? `Trefferquote (Ziel erreicht) ${pct(p.hitRate)} · allein für die Kosten nötig ${pct(p.breakEvenHitRate)} (Ziel ${fmt(setup.target.r, 1)} R; nicht gegen 50 % lesbar, maßgeblich ist R gegen Placebo)`
      : `Trefferquote (Ziel erreicht) ${pct(p.hitRate)} (Ziel ${setup.target.kind}: ungleich weite Ziele – nicht gegen 50 % lesbar, maßgeblich ist R gegen Placebo)`,
  );
  L.push(
    `Slippage-Gegenprobe nach Kosten: ×${SLIP_STRESS[0]} ${fmt(p.meanNetStress[0])} ${iv(p.boot.netStress[0])} · ×${SLIP_STRESS[1]} ${fmt(p.meanNetStress[1])} ${iv(p.boot.netStress[1])}`,
  );
  const pl = p.placebo;
  L.push(
    `Placebo-Zonen: ${pl.events} Ereignisse, mittleres R nach Kosten ${fmt(pl.meanNet)}; Vorsprung echt − Placebo (D_t = Mittel der D_t,Coin je Tag) ${signed(pl.meanD)} ${iv(p.boot.d)} über ${pl.daysWithD} Tage; ausgelassen: ${pl.daysSkipped} Tage ohne D_t, ${pl.symDaysSkipped} Symbol-Tage mit Ereignis ohne Placebo-Ereignis desselben Coins; Symbol-Tage ohne Spenderpool (< 60) ${pl.noPool}; Placebo-Zonen über einer echten Zone ${pl.overlapZones}`,
  );
  L.push(
    `Trichter Placebo: passend ${p.placeboFunnel.matching} (im Band ${p.placeboFunnel.undefinedInBand}) · berührt ${p.placeboFunnel.touched} · Einstieg ${p.placeboFunnel.entered}`,
  );
  L.push(
    `Mehrdeutige Minuten: Einstieg+Invalidierung ${p.ambiguous.entry_inval} · Invalidierung+Ziel ${p.ambiguous.inval_target} · Ziel schon in der Einstiegsminute (nicht gezählt) ${p.ambiguous.target_in_entry_minute} – Anteil ${pct(p.events ? (p.ambiguous.entry_inval + p.ambiguous.inval_target + p.ambiguous.target_in_entry_minute) / p.events : null)}`,
  );
  L.push('Aufteilung (beschreibend, n = Ereignisse; mittleres R vor | nach Kosten):');
  for (const [k, s] of Object.entries(p.split).sort(([a], [b]) => a.localeCompare(b)))
    L.push(
      `  ${k.padEnd(10)} n=${String(s.n).padStart(4)}  ${fmt(s.meanGross)} | ${fmt(s.meanNet)}`,
    );
  return L;
}

/** Textbericht eines Laufs. */
export function renderReport(
  setup: Setup,
  r: LabRunResult,
  trials: TrialInfo,
  meta: ReportMeta,
  costs: CostModel,
  nb: { noFilter: NeighbourLine | null; noTrigger: NeighbourLine | null; of?: string } = {
    noFilter: null,
    noTrigger: null,
  },
): string {
  const v = verdictOf(r, trials);
  const p = r.development;
  const few = v.label === 'zu wenige Fälle';
  const L: string[] = [];
  L.push('Setup-Labor – Bericht (Kommandozeile, LAB-2b). Analysewerkzeug, keine Anlageberatung.');
  if (trials.offRepo)
    L.push(
      'ACHTUNG: nicht gezählt – Testpfad (Versuchszähler/Kettenkopf außerhalb des Repo-Standards; „Versuch k von N" gilt nur dort).',
    );
  L.push('');
  L.push(`Setup        ${setup.id} v${setup.version}`);
  L.push(`Setup-Hash   ${meta.setupHash}`);
  L.push(`Familie      ${meta.familyHash}`);
  L.push(`Bausteine    ${describeSetup(setup)}`);
  if (nb.of)
    L.push(
      `Nachbar-Setup von ${nb.of} (§3.1: eigener Hash, eigener gezählter Versuch; seine eigenen Nachbarn werden hier nicht gerechnet)`,
    );
  L.push(`Symbole      ${setup.symbols.join(', ')}`);
  L.push(
    `Kern         ${meta.coreRevision} · Startwert ${r.seed} · Bootstrap ${p.boot.draws} Ziehungen, Blocklänge ${p.boot.blockLen} Tage`,
  );
  L.push(`Daten        ${meta.dataNote} · Fingerabdruck ${meta.dataFingerprint}`);
  L.push(
    `Kosten       Maker ${fmt(costs.makerBp, 0)} Bp, Taker ${fmt(costs.takerBp, 0)} Bp je Seite; Slippage ${fmt(costs.slipMarketBp, 0)} Bp je Marktausführung, ${fmt(costs.slipInvalBp, 0)} Bp an der Invalidierung (Annahme); Funding je Abrechnung`,
  );
  L.push('');
  const thr = v.threshold === null ? '–' : `+${fmt(v.threshold)}`;
  L.push(
    `Versuch ${trials.k ?? '–'} von ${trials.n}; ohne jeden Vorteil läge das beste von ${trials.n} Setups nur selten über ${thr} R gegenüber Placebo (Zufallsschwelle ${fmt(v.z, 2)} Standardfehler).`,
  );
  if (trials.predecessor)
    L.push(
      `Vorgänger: Versuch ${trials.predecessor.k} desselben Setups mit Kern ${trials.predecessor.coreRevision}, Daten ${trials.predecessor.dataFingerprint || '–'} (Ergebnis bleibt erhalten).`,
    );
  L.push(`Etikett: ${v.label.toUpperCase()} (Stand N = ${trials.n})`);
  L.push(
    `Gesperrter Zeitraum ${LOCK_FROM} … ${LOCK_TO}: ${trials.unlockNo === null ? 'gesperrt' : `geöffnet (Öffnung ${trials.unlockNo} von ${UNLOCK_BUDGET})`}; verbraucht ${trials.unlocksUsed} von ${UNLOCK_BUDGET} Öffnungen.`,
  );
  if (v.locked)
    L.push(
      `  → ${v.locked.label} (n = ${v.locked.events}), Öffnung ${trials.unlockNo} von ${UNLOCK_BUDGET}`,
    );
  L.push('');
  L.push(`== Entwicklung ${DEV_FROM} … ${DEV_TO} (${p.days} Tage, immer ganz) ==`);
  L.push(...periodBlock(p, setup, few));
  L.push(
    `Mindestfallzahl ${MIN_EVENTS} Ereignisse / ${MIN_EVENT_DAYS} Ereignistage; Etikett „auffällig – Kandidat" nur bei Vorsprung über der Zufallsschwelle und mittlerem R nach Kosten > 0.`,
  );
  L.push(
    `Ohne Kontextfilter: ${setup.context.length ? (nb.noFilter ? nbText(nb.noFilter) : nb.of ? '– (Nachbar-Setup, nicht gerechnet)' : '–') : '– (das Setup hat keinen Kontextfilter)'}`,
  );
  L.push(
    `Ohne Auslöser (touch): ${setup.trigger.kind === 'touch' ? '– (der Auslöser ist bereits touch)' : nb.noTrigger ? nbText(nb.noTrigger) : nb.of ? '– (Nachbar-Setup, nicht gerechnet)' : '–'}`,
  );
  L.push('');
  L.push('Messungen (Entwicklung):');
  L.push(
    `  Ereignisse je Zonenart (Zone enthält die Art): ${Object.entries(p.measure.eventsByKind)
      .map(([k, n]) => `${k} ${n}`)
      .join(' · ')}`,
  );
  L.push(
    `  Art von L* (Einstiegslevel): ${Object.entries(p.measure.lStarKind)
      .filter(([, n]) => n > 0)
      .map(([k, n]) => `${k} ${n}`)
      .join(' · ')} · Konfluenz der Zone: ${Object.entries(p.measure.confluence)
      .sort(([a], [b]) => +a - +b)
      .map(([k, n]) => `${k}: ${n}`)
      .join(' · ')}`,
  );
  for (const [s, a] of Object.entries(p.measure.atrPct))
    L.push(
      `  ATR in % vom Preis ${s}: Median ${fmt(a.median, 2)} (10 % ${fmt(a.p10, 2)}, 90 % ${fmt(a.p90, 2)}; ${a.n} Sitzungen mit Plan)`,
    );
  for (const [s, c] of Object.entries(p.measure.costR))
    L.push(
      `  Kosten je Ereignis ${s}: Mittel ${fmt(c.mean)} R, Median ${fmt(c.median)} R; 1 R in % vom Preis Median ${fmt(p.measure.rPct[s]?.median ?? null, 2)}`,
    );
  L.push(
    `  Zonen je Sitzung (echt, alle Arten): ${fmt(p.measure.zonesPerSession, 2)} · Ereignisse mit markiertem vp-Level (Tail-Verlust > 0,1 %): ${p.measure.tailMarkedEvents}`,
  );
  L.push(
    `  Auslöserquote (Einstiege je berührter Zone): ${pct(p.measure.triggerRate)} · Rückfallregeln: Invalidierung ohne Level jenseits ${p.measure.fallbacks.inval.no_level}, zu weit ${p.measure.fallbacks.inval.too_far}, Mindestabstand ${p.measure.fallbacks.inval.min_distance} · Ziel next_level auf 1 R ${p.measure.fallbacks.target}`,
  );
  for (const [s, cs] of Object.entries(p.measure.context))
    for (const c of cs)
      L.push(
        `  Kontextfilter ${c.kind} ${s}: Tage je Seite ${Object.entries(c.sides)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, n]) => `${k} ${n}`)
          .join(' · ')} · mittlere Lauflänge ${fmt(c.meanRun, 1)} Tage`,
      );
  L.push('');
  L.push('Sitzungen:');
  for (const [s, x] of Object.entries(p.sessions))
    L.push(
      `  ${s}: ausgewertet ${x.evaluated} · ohne Daten ${x.noData} · ohne Plan: Vortag lückenhaft ${x.noPlan.prev_gap}, ohne ATR ${x.noPlan.no_atr}, ohne P_ref ${x.noPlan.no_pref}, ohne Level ${x.noPlan.no_levels} · Tage mit Szenario „Lücke“ ${x.gapDays.length}${x.gapDays.length ? ` (${x.gapDays.join(', ')})` : ''}`,
    );
  if (r.locked) {
    L.push('');
    L.push(`== Gesperrter Zeitraum ${LOCK_FROM} … ${LOCK_TO} (geöffnet, getrennt ausgewiesen) ==`);
    L.push(...periodBlock(r.locked, setup, r.locked.events < 10));
  }
  L.push('');
  L.push(
    'Hinweise: BTC und ETH sind keine zwei Bestätigungen. Slippage ist eine Annahme. Ein auffälliges',
  );
  L.push(
    'Setup ist ein Kandidat zum Beobachten, kein Beleg. Keine Anlageberatung, kein Signaldienst.',
  );
  return L.join('\n') + '\n';
}
