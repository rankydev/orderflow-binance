<script lang="ts">
  // Detailbericht eines Versuchs (KONZEPT-DAILY-BIAS §3.1, §4.2): Kopf mit Etikett und Zählerstand, Kennzahlen,
  // Verlauf und Verteilung, Ausgänge, Trichter, Nachbar-Vergleich, Aufteilung, Messungen, Datenqualität,
  // Ereignisliste, Originalbericht. Zahlen unverändert aus summary.json/events.jsonl/days.jsonl.
  import type { LabDetailResponse, LabFunnelJson, LabNeighbour } from '@orderflow/core/lab-api';
  import {
    cumulative,
    detailHref,
    EXIT_TEXT,
    histogram,
    int,
    isFew,
    iv,
    labelClass,
    levelText,
    num,
    pct,
    ROLE_TEXT,
    shortHash,
    signed,
    type ChartRange,
  } from '../lib/lab/model.ts';
  import CumChart from './CumChart.svelte';
  import EventTable from './EventTable.svelte';
  import Histogram from './Histogram.svelte';
  import Problems from './Problems.svelte';

  interface Props {
    d: LabDetailResponse;
    ranges: Record<string, ChartRange> | null | undefined;
  }
  let { d, ranges }: Props = $props();
  const s = $derived(d.summary);
  const dev = $derived(s.development);
  const lk = $derived(d.lockedShown ? s.locked : null);
  const few = $derived(isFew(d.verdictNow?.label));
  const cum = $derived(cumulative(d.days, 'development'));
  const cumEnd = $derived(cum.at(-1)?.net ?? 0);
  const cumMatches = $derived(
    Math.abs(cumEnd - dev.sumNet) <= 1e-6 * Math.max(1, Math.abs(dev.sumNet)),
  );
  const devEvents = $derived(d.events.filter((e) => e.period === 'development'));
  const bins = $derived(histogram(devEvents.map((e) => e.rNet ?? NaN)));
  const NOPLAN: Record<string, string> = {
    prev_gap: 'Vortag lückenhaft',
    no_atr: 'ohne ATR (Vorsitzungen unvollständig)',
    no_pref: 'ohne Referenzpreis',
    no_levels: 'ohne Level',
  };
  const AMB: Record<string, string> = {
    entry_inval: 'Einstieg und Invalidierung in derselben Minute',
    inval_target: 'Invalidierung und Ziel in derselben Minute',
    target_in_entry_minute: 'Ziel schon in der Einstiegsminute (nicht gezählt)',
  };
  /** Hinweis für Kennzahlen, die ältere Kern-Revisionen (lab-2a.x) noch nicht schrieben */
  const NOT_YET = '– (unter diesem Kern noch nicht erfasst)';
  const splitOrder = (k: string) =>
    k.endsWith('USDT') ? `0${k}` : k === 'long' || k === 'short' ? `1${k}` : `2${k}`;
</script>

{#snippet funnel(fu: LabFunnelJson, trigger: boolean)}
  <table class="kv funnel">
    <tbody>
      <tr><th>passende Zonen</th><td class="n">{int(fu.matching)}</td></tr>
      <tr>
        <th class="ind">davon Referenzpreis im Band (nicht definiert)</th><td class="n">
          {int(fu.undefinedInBand)}
        </td>
      </tr>
      <tr><th class="ind">Kontextfilter nicht erfüllt</th><td class="n">{int(fu.filtered)}</td></tr>
      <tr><th class="ind">vor 00:05 berührt (verbraucht)</th><td class="n">{int(fu.early)}</td></tr>
      <tr><th class="ind">nicht berührt</th><td class="n">{int(fu.untouched)}</td></tr>
      <tr><th>berührt</th><td class="n">{int(fu.touched)}</td></tr>
      <tr>
        <th class="ind">ohne Einstieg</th>
        <td class="n">
          {int(fu.noEntry)}
          <div class="sm muted">
            Zone vorher gebrochen {int(fu.noEntryBroken)}{#if trigger}, Auslöser nicht erfüllt {int(
                fu.noEntryNoTrigger,
              )}, ohne |Delta|-Schwelle {int(fu.noEntryNoThreshold)}{/if}
          </div>
        </td>
      </tr>
      <tr class="strong"><th>Einstieg (= Ereignis)</th><td class="n">{int(fu.entered)}</td></tr>
      {#if fu.gap}<tr>
          <th class="ind">offen bei fehlender Minute</th><td class="n">{int(fu.gap)}</td>
        </tr>{/if}
    </tbody>
  </table>
{/snippet}

{#snippet nbRow(name: string, x: LabNeighbour | null, none: string)}
  <tr>
    <th>{name}</th>
    {#if x === null}
      <td colspan="4" class="muted">{none}</td>
    {:else if !x.figures || !x.ref}
      <td colspan="4" class="warnc">kein Ergebnis unter diesem Kern</td>
    {:else}
      <td class="n">
        <a href={detailHref(x.setupHash, x.ref.dir)}>
          {int(x.figures.events)} / {int(x.figures.eventDays)}
        </a>
      </td>
      <td class="n">{num(x.figures.meanNet)} <span class="sm">{iv(x.figures.net)}</span></td>
      <td class="n">{signed(x.figures.meanD)} <span class="sm">{iv(x.figures.d)}</span></td>
      <td class="sm">
        Versuch {x.k ?? '–'} · {shortHash(x.setupHash)}{#if !x.integrity.ok}<span class="errc">
            · Integrität verletzt
          </span>{/if}
      </td>
    {/if}
  </tr>
{/snippet}

<nav class="crumbs"><a href="#/">← Übersicht</a></nav>

<section class="dhead">
  <h1>
    {s.setup.id} <span class="muted">v{s.setup.version}</span>
    {#if d.role && d.role !== 'setup'}<span class="tag">{ROLE_TEXT[d.role]}</span>{/if}
  </h1>
  <p class="desc">{d.describe}</p>
  <p class="sm muted hashline">
    Setup-Hash {s.setupHash} · Familie {shortHash(s.familyHash)} · Symbole {s.setup.symbols.join(
      ', ',
    )}
    {#if d.of}· Nachbar-Setup von <a href={detailHref(d.of)}>{shortHash(d.of)}</a>{/if}
  </p>
</section>

{#if !d.chainIntegrity.ok || !d.integrity.ok}
  <div class="banner err" role="alert">
    Integrität verletzt: Dieses Ergebnis passt nicht zu Versuchszähler, Kettenkopf oder sich selbst.
    Die Zahlen sind nicht verlässlich.
  </div>
{/if}
<Problems problems={d.chainIntegrity.problems} title="Versuchszähler und Kettenkopf" />
<Problems problems={d.integrity.problems} title="Dieser Ergebnisordner" />
{#if d.current}
  <div class="banner info">
    Das ist ein älterer Versuch. Der jüngste Versuch dieses Setups:
    <a href={detailHref(s.setupHash, d.current)}>{d.current}</a>.
  </div>
{/if}
{#if d.ref.coreRevision !== d.coreRevision}
  <p class="sm muted">
    Gerechnet unter Kern {d.ref.coreRevision}; der Code steht auf {d.coreRevision}. Das Ergebnis
    gilt fort, solange sich für dieses Setup keine Rechenregel geändert hat. Eine Wiederholung wäre
    ein neuer, gezählter Versuch.
  </p>
{/if}

<section class="verdict">
  <div class="vbox">
    <div class="vlabel lbl {labelClass(d.verdictNow?.label)}">{d.verdictNow?.label ?? '–'}</div>
    <div class="sm">
      Versuch {d.k ?? '–'} von {d.chain?.n ?? '–'}; ohne jeden Vorteil läge das beste von {d.chain
        ?.n ?? '–'} Setups nur selten über
      <strong>{d.verdictNow?.threshold == null ? '–' : `+${num(d.verdictNow.threshold)}`} R</strong>
      gegenüber Placebo (Zufallsschwelle {num(d.verdictNow?.z, 2)} Standardfehler).
    </div>
    {#if s.verdict && (s.verdict.atN !== d.verdictNow?.n || s.verdict.label !== d.verdictNow?.label)}
      <div class="sm muted">
        Beim Schreiben gespeichert: {s.verdict.label} (N = {s.verdict.atN ?? '–'}, Schwelle
        {s.verdict.threshold == null ? '–' : `+${num(s.verdict.threshold)}`} R).
      </div>
    {/if}
    <div class="sm">
      Gesperrter Zeitraum {d.periods.lockFrom} … {d.periods.lockTo}:
      {#if d.unlockNo}geöffnet (Öffnung {d.unlockNo} von {d.chain?.unlockBudget ??
          10}){:else}gesperrt{/if}; verbraucht
      {d.chain?.unlocksUsed ?? '–'} von {d.chain?.unlockBudget ?? 10} Öffnungen.
    </div>
    {#if few}
      <div class="sm few-note">
        Zu wenige Fälle (unter 30 Ereignissen oder 20 Ereignistagen): Die Zahlen sind nur zur
        Information – das Labor gibt hier bewusst kein Urteil ab.
      </div>
    {/if}
  </div>
</section>

<section class="cards" class:few>
  <div class="card">
    <div class="k">Fälle</div>
    <div class="v">{int(dev.events)}</div>
    <div class="sm">
      an {int(dev.eventDays)} Tagen ({dev.from} … {dev.to}, {int(dev.days)} Tage)
    </div>
  </div>
  <div class="card">
    <div class="k">R vor Kosten</div>
    <div class="v">{signed(dev.meanGross)}</div>
    <div class="sm">{iv(dev.boot.gross)} 90 %</div>
  </div>
  <div class="card">
    <div class="k">R nach Kosten</div>
    <div class="v">{signed(dev.meanNet)}</div>
    <div class="sm">{iv(dev.boot.net)} 90 %</div>
  </div>
  <div class="card">
    <div class="k">Vorsprung vor Placebo</div>
    <div class="v">{signed(dev.placebo.meanD)}</div>
    <div class="sm">
      {iv(dev.boot.d)} 90 % · Schwelle {d.verdictNow?.threshold == null
        ? '–'
        : `+${num(d.verdictNow.threshold)}`}
    </div>
  </div>
  <div class="card">
    <div class="k">Trefferquote</div>
    <div class="v">{pct(dev.hitRate)}</div>
    <div class="sm">
      {#if dev.breakEvenHitRate !== null}allein für die Kosten nötig {pct(
          dev.breakEvenHitRate,
        )}{:else}Ziel ungleich weit – nicht gegen 50 % lesbar{/if}
    </div>
  </div>
  <div class="card">
    <div class="k">Median · Summe (nach Kosten)</div>
    <div class="v">{signed(dev.medianNet)}</div>
    <div class="sm">Summe {signed(dev.sumNet, 2)} R</div>
  </div>
</section>
<p class="sm muted">
  R = Gewinn/Verlust je Fall in Einheiten des Risikos (1 R = Abstand Einstieg – Invalidierung).
  90-%-Bereich aus dem Block-Bootstrap über Tage ({int(dev.boot.draws)} Ziehungen, Blocklänge {dev
    .boot.blockLen} Tage). Die Trefferquote ist nicht gegen 50 % lesbar; maßgeblich ist R gegen Placebo.
  Slippage-Gegenprobe nach Kosten: ×2 {signed(dev.meanNetStress[0])}
  {iv(dev.boot.netStress[0])}, ×4 {signed(dev.meanNetStress[1])}
  {iv(dev.boot.netStress[1])}.
</p>

<section class="grid2">
  <div>
    <h2>Verlauf über die Zeit</h2>
    <CumChart points={cum} />
    {#if !cumMatches}
      <p class="errc sm">
        Die Tagesreihe ergibt {signed(cumEnd, 3)} R, summary.json nennt {signed(dev.sumNet, 3)} R – Dateien
        passen nicht zusammen.
      </p>
    {/if}
    <p class="sm muted">
      Placebo-Fächer: die Ergebnisdateien enthalten keine Placebo-Pfade (nur je Tag das
      Placebo-Mittel) – Vorschlag für eine spätere Etappe.
    </p>
  </div>
  <div>
    <h2>Verteilung</h2>
    <Histogram {bins} />
    <h3>Ausgänge</h3>
    <table class="kv">
      <tbody>
        {#each Object.entries(dev.exits).filter(([, n]) => n !== undefined) as [k, n] (k)}
          {#if k !== 'acceptance' || s.setup.extraExit}
            <tr>
              <th>{EXIT_TEXT[k] ?? k}</th><td class="n">{int(n)}</td><td class="n sm">
                {pct(dev.events ? n / dev.events : null)}
              </td>
            </tr>
          {/if}
        {/each}
      </tbody>
    </table>
  </div>
</section>

<section class="grid2">
  <div>
    <h2>Trichter</h2>
    {@render funnel(dev.funnel, s.setup.trigger.kind !== 'touch')}
    <p class="sm muted">
      Auslöserquote (Einstiege je berührter Zone): {pct(dev.measure.triggerRate)}
    </p>
  </div>
  <div>
    <h2>Vergleich: trägt Filter, Auslöser, Level?</h2>
    <div class="tablewrap">
      <table class="kv cmp">
        <thead>
          <tr>
            <th></th><th>Fälle / Tage</th><th>R nach Kosten [90 %]</th><th>Vorsprung [90 %]</th><th
            ></th>
          </tr>
        </thead>
        <tbody>
          <tr class="strong">
            <th>dieses Setup</th>
            <td class="n">{int(dev.events)} / {int(dev.eventDays)}</td>
            <td class="n">{num(dev.meanNet)} <span class="sm">{iv(dev.boot.net)}</span></td>
            <td class="n">{signed(dev.placebo.meanD)} <span class="sm">{iv(dev.boot.d)}</span></td>
            <td class="sm">Versuch {d.k ?? '–'}</td>
          </tr>
          {@render nbRow(
            'ohne Kontextfilter',
            d.noFilter,
            s.setup.context.length
              ? 'nicht gerechnet (Nachbar-Setup)'
              : 'das Setup hat keinen Kontextfilter',
          )}
          {@render nbRow(
            'ohne Auslöser (touch)',
            d.noTrigger,
            s.setup.trigger.kind === 'touch'
              ? 'der Auslöser ist bereits touch'
              : 'nicht gerechnet (Nachbar-Setup)',
          )}
          <tr>
            <th>an Placebo-Zonen</th>
            <td class="n">{int(dev.placebo.events)}</td>
            <td class="n">{num(dev.placebo.meanNet)}</td>
            <td class="sm" colspan="2">Zufallszonen mit denselben Regeln (kein eigener Versuch)</td>
          </tr>
        </tbody>
      </table>
    </div>
    <p class="sm muted">
      Vorsprung vor Placebo = je Tag und Coin mittleres R der echten minus der Placebo-Ereignisse,
      gemittelt über
      {int(dev.placebo.daysWithD)} Tage. Ausgelassen: {int(dev.placebo.daysSkipped)} Tage ohne Vergleich,
      {int(dev.placebo.symDaysSkipped)} Symbol-Tage mit Ereignis ohne Placebo-Ereignis; ohne Spenderpool
      (Beginn der Entwicklung) {int(dev.placebo.noPool)} Symbol-Tage. Placebo-Zonen über einer echten
      Zone: {int(dev.placebo.overlapZones)}
      (nur als Summe; je Placebo-Ereignis nicht in den Dateien).
    </p>
  </div>
</section>

<section>
  <h2>Aufteilung (beschreibend)</h2>
  <div class="tablewrap">
    <table class="kv split">
      <thead><tr><th></th><th>n</th><th>R vor Kosten</th><th>R nach Kosten</th></tr></thead>
      <tbody>
        {#each Object.entries(dev.split).sort( ([a], [b]) => splitOrder(a).localeCompare(splitOrder(b)) ) as [k, x] (k)}
          <tr>
            <th>{k === 'long' ? 'Long' : k === 'short' ? 'Short' : k}</th>
            <td class="n">{int(x.n)}</td>
            <td class="n">{num(x.meanGross)}</td>
            <td class="n">{num(x.meanNet)}</td>
          </tr>
        {/each}
      </tbody>
    </table>
  </div>
  <p class="sm muted">
    Je Coin, Richtung und Halbjahr; kleine Gruppen schwanken stark. BTC und ETH sind keine zwei
    Bestätigungen.
  </p>
</section>

{#if lk}
  <section class="lockedsec">
    <h2>Gesperrter Zeitraum {lk.from} … {lk.to} (geöffnet, getrennt ausgewiesen)</h2>
    {#if s.verdict?.locked}
      <p>
        <span class="lbl {labelClass(s.verdict.locked.label)}">{s.verdict.locked.label}</span> (n = {s
          .verdict.locked.events}), Öffnung {d.unlockNo} von {d.chain?.unlockBudget ?? 10}
      </p>
    {/if}
    <section class="cards">
      <div class="card">
        <div class="k">Fälle</div>
        <div class="v">{int(lk.events)}</div>
        <div class="sm">an {int(lk.eventDays)} Tagen</div>
      </div>
      <div class="card">
        <div class="k">R vor Kosten</div>
        <div class="v">{signed(lk.meanGross)}</div>
        <div class="sm">{iv(lk.boot.gross)}</div>
      </div>
      <div class="card">
        <div class="k">R nach Kosten</div>
        <div class="v">{signed(lk.meanNet)}</div>
        <div class="sm">{iv(lk.boot.net)}</div>
      </div>
      <div class="card">
        <div class="k">Vorsprung vor Placebo</div>
        <div class="v">{signed(lk.placebo.meanD)}</div>
        <div class="sm">{iv(lk.boot.d)}</div>
      </div>
    </section>
    {@render funnel(lk.funnel, s.setup.trigger.kind !== 'touch')}
  </section>
{/if}

<section>
  <h2>Messungen</h2>
  <table class="kv meas">
    <tbody>
      <tr>
        <th>Ereignisse je Zonenart (Zone enthält die Art)</th>
        <td>
          {Object.entries(dev.measure.eventsByKind)
            .map(([k, n]) => `${levelText(k)} ${n}`)
            .join(' · ')}
        </td>
      </tr>
      <tr>
        <th>Art des Einstiegslevels (L*)</th>
        <td>
          {dev.measure.lStarKind
            ? Object.entries(dev.measure.lStarKind)
                .filter(([, n]) => n > 0)
                .map(([k, n]) => `${levelText(k)} ${n}`)
                .join(' · ')
            : NOT_YET}
        </td>
      </tr>
      <tr>
        <th>Konfluenz der Zone (Zahl der Level)</th>
        <td>
          {dev.measure.confluence
            ? Object.entries(dev.measure.confluence)
                .sort(([a], [b]) => +a - +b)
                .map(([k, n]) => `${k}: ${n}`)
                .join(' · ')
            : NOT_YET}
        </td>
      </tr>
      {#each Object.entries(dev.measure.atrPct) as [sym, a] (sym)}
        <tr>
          <th>ATR in % vom Preis {sym}</th>
          <td>
            Median {num(a.median, 2)} (10 % {num(a.p10, 2)}, 90 % {num(a.p90, 2)}; {int(a.n)} Sitzungen
            mit Plan)
          </td>
        </tr>
      {/each}
      {#each Object.entries(dev.measure.costR) as [sym, c] (sym)}
        <tr>
          <th>Kosten je Ereignis {sym}</th>
          <td>
            Mittel {num(c.mean)} R, Median {num(c.median)} R; 1 R in % vom Preis (Median) {num(
              dev.measure.rPct[sym]?.median,
              2,
            )}
          </td>
        </tr>
      {/each}
      <tr>
        <th>Zonen je Sitzung (echt, alle Arten)</th><td>{num(dev.measure.zonesPerSession, 2)}</td>
      </tr>
      <tr>
        <th>Rückfallregeln</th>
        <td>
          {#if dev.measure.fallbacks}
            Invalidierung ohne Level jenseits {dev.measure.fallbacks.inval.no_level}, zu weit {dev
              .measure.fallbacks.inval.too_far}, Mindestabstand {dev.measure.fallbacks.inval
              .min_distance} · Ziel next_level auf 1 R {dev.measure.fallbacks.target}
          {:else}{NOT_YET}{/if}
        </td>
      </tr>
      {#each Object.entries(dev.measure.context ?? {}) as [sym, cs] (sym)}
        {#each cs as c, i (i)}
          <tr>
            <th>Kontextfilter {c.kind} {sym}</th>
            <td>
              Tage je Seite {Object.entries(c.sides)
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([k, n]) => `${k} ${n}`)
                .join(' · ')}
              · mittlere Lauflänge {num(c.meanRun, 1)} Tage
            </td>
          </tr>
        {/each}
      {/each}
    </tbody>
  </table>
</section>

<section>
  <h2>Datenqualität</h2>
  <table class="kv meas">
    <tbody>
      <tr><th>Daten</th><td>{s.data.note} · Fingerabdruck {s.data.fingerprint}</td></tr>
      <tr><th>Kern · Startwert</th><td>{s.coreRevision} · {s.seed}</td></tr>
      <tr>
        <th>Kosten (Annahme)</th>
        <td>
          Maker {s.costs.makerBp} Bp, Taker {s.costs.takerBp} Bp je Seite; Slippage {s.costs
            .slipMarketBp} Bp je Marktausführung, {s.costs.slipInvalBp} Bp an der Invalidierung; Funding
          je Abrechnung
        </td>
      </tr>
      {#each Object.entries(dev.sessions) as [sym, x] (sym)}
        <tr>
          <th>Sitzungen {sym}</th>
          <td>
            ausgewertet {int(x.evaluated)} · ohne Daten {int(x.noData)} · ohne Plan:
            {Object.entries(x.noPlan)
              .map(([k, n]) => `${NOPLAN[k] ?? k} ${n}`)
              .join(', ')}
            · Tage mit fehlender Minute im offenen Szenario {x.gapDays.length}{x.gapDays.length
              ? ` (${x.gapDays.join(', ')})`
              : ''}
          </td>
        </tr>
      {/each}
      <tr>
        <th>Mehrdeutige Minuten</th>
        <td>
          {Object.entries(dev.ambiguous)
            .map(([k, n]) => `${AMB[k] ?? k}: ${n}`)
            .join(' · ')}
          (Invalidierung zählt)
        </td>
      </tr>
      <tr>
        <th>Tail-Verlust</th><td>
          Ereignisse mit markiertem Volumenprofil-Level (Tail-Verlust &gt; 0,1 %): {int(
            dev.measure.tailMarkedEvents,
          )}
        </td>
      </tr>
      <tr>
        <th>Placebo</th><td>
          Symbol-Tage ohne Spenderpool (&lt; 60 Sitzungen): {int(dev.placebo.noPool)}
        </td>
      </tr>
      <tr>
        <th>Prüfung der Dateien</th>
        <td>
          {#if d.integrity.ok}Stimmig: Ordnername, summary.json, Setup-Hash und Versuchszähler
            passen zusammen, Anzahlen, Mittelwerte und Summen von Ereignissen und Tagesreihe stimmen
            mit summary.json überein, jedes Ereignis liegt in seinem Zeitraum. Geprüft ist die
            Stimmigkeit, nicht die Echtheit: die Kette enthält keine Prüfsummen der Dateien – eine
            in sich stimmige Änderung fiele nicht auf.{:else}<span class="errc">
              Abweichungen – siehe oben.
            </span>{/if}
          {#if s.trial.predecessor}Vorgänger: Versuch {s.trial.predecessor.k} (Kern {s.trial
              .predecessor.coreRevision}).{/if}
        </td>
      </tr>
    </tbody>
  </table>
  {#if d.history.length > 1}
    <p class="sm">
      Versuche dieses Setups:
      {#each d.history as h, i (h.k)}{i ? ' · ' : ''}{#if h.dir && h.dir !== d.ref.dir}<a
            href={detailHref(s.setupHash, h.dir)}
          >
            Versuch {h.k} ({h.coreRevision})
          </a>{:else}Versuch {h.k} ({h.coreRevision}){h.dir === d.ref.dir
            ? ' – dieser'
            : ' – Ordner fehlt'}{/if}{/each}
    </p>
  {/if}
</section>

<section>
  <h2>Ereignisse</h2>
  <EventTable
    events={d.events}
    setup={s.setup}
    priceDecimals={d.priceDecimals}
    {ranges}
    lockedShown={d.lockedShown}
  />
</section>

{#if d.report}
  <details class="report">
    <summary>Originalbericht der Kommandozeile (report.txt, Zählerstand beim Schreiben)</summary>
    <pre>{d.report}</pre>
  </details>
{/if}
