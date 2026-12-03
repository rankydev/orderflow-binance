<script lang="ts">
  // Übersicht (KONZEPT-DAILY-BIAS §4.2): Tabelle aller Setups mit ihrem jüngsten Versuch, Kopfzeile mit Zählerstand,
  // Zufallsschwelle und Öffnungen, darunter alle Versuche laut Zähler. Zahlen unverändert aus der API.
  import type { LabNeighbour, LabOverviewResponse } from '@orderflow/core/lab-api';
  import {
    detailHref,
    int,
    isFew,
    iv,
    labelClass,
    num,
    ROLE_TEXT,
    shortHash,
    signed,
  } from '../lib/lab/model.ts';
  import Problems from './Problems.svelte';

  interface Props {
    o: LabOverviewResponse;
  }
  let { o }: Props = $props();
  const c = $derived(o.chain);
  const headOk = $derived(
    !!c?.head && c.head.lines === c.lines && c.head.head === c.last && o.integrity.ok,
  );
</script>

{#snippet nb(x: LabNeighbour | null, none: string)}
  {#if x === null}
    <span class="muted" title={none}>–</span>
  {:else if !x.ref || !x.figures}
    <span class="muted">kein Ergebnis</span>
  {:else}
    <a href={detailHref(x.setupHash, x.ref.dir)} class:bad={!x.integrity.ok}>
      {int(x.figures.events)}/{int(x.figures.eventDays)}
    </a>
    <div class="sm">{signed(x.figures.meanNet)} R</div>
  {/if}
{/snippet}

<section class="intro">
  <h1>Setup-Labor – Übersicht</h1>
  {#if o.status !== 'ok'}
    <div class="banner info">{o.message}</div>
  {:else}
    <p>
      Je Setup: wie oft es im Entwicklungszeitraum ({o.periods.devFrom} … {o.periods.devTo})
      eingetreten wäre und was es im Mittel gebracht hätte – in <strong>R</strong> (1 R = Abstand
      vom Einstieg zur Invalidierung), vor und nach Kosten. In eckigen Klammern der
      <strong>90-%-Bereich</strong>: so weit kann der Wert allein durch Zufall schwanken. Der
      <strong>Vorsprung vor Placebo</strong>
      vergleicht mit denselben Regeln an Zufallszonen. Nur wenn dieser Vorsprung über der
      <strong>Zufallsschwelle</strong> liegt und das Ergebnis nach Kosten positiv ist, heißt ein Setup
      „auffällig – Kandidat" – ein Kandidat zum Beobachten, kein Beleg. „Zu wenige Fälle" ist kein Urteil:
      unter 30 Ereignissen oder 20 Tagen sagt das Labor bewusst nichts.
    </p>
  {/if}
</section>

{#if o.status === 'ok' && c}
  <div class="headline" class:bad={!o.integrity.ok}>
    <span><strong>{c.n}</strong> Varianten gerechnet (N)</span>
    <span>Zufallsschwelle <strong>{num(c.z, 2)}</strong> Standardfehler</span>
    <span>
      Öffnungen des gesperrten Zeitraums <strong>{c.unlocksUsed} von {c.unlockBudget}</strong>
    </span>
    <span>
      Zähler {c.lines} Zeilen ·
      {#if headOk}<span class="ok">passt zum Kettenkopf im Repo</span>
      {:else if o.integrity.ok}<span class="warnc">Kettenkopf siehe Hinweis</span>
      {:else}<span class="errc">Integrität verletzt</span>{/if}
    </span>
    <span class="muted">Kern im Code {o.coreRevision}</span>
  </div>
  <Problems problems={o.integrity.problems} title="Versuchszähler und Kettenkopf" />

  <div class="tablewrap">
    <table class="setups">
      <thead>
        <tr>
          <th class="sticky">Setup</th>
          <th title="Ereignisse / Ereignistage">Fälle / Tage</th>
          <th>R vor Kosten<br /><span class="sm">[90 %]</span></th>
          <th>R nach Kosten<br /><span class="sm">[90 %]</span></th>
          <th>Vorsprung vor Placebo<br /><span class="sm">[90 %]</span></th>
          <th title="Zufallsschwelle in R beim aktuellen N">Schwelle</th>
          <th title="dasselbe Setup ohne Kontextfilter">ohne Filter</th>
          <th title="dasselbe Setup mit Auslöser touch (Limit am Level)">ohne Auslöser</th>
          <th>Etikett</th>
          <th>Versuch</th>
          <th>Gesperrter Zeitraum</th>
          <th title="Vorwärts-Protokoll (ab LAB-4)">Protokoll</th>
        </tr>
      </thead>
      <tbody>
        {#each o.setups as s (s.setupHash)}
          {@const f = s.figures}
          {@const few = isFew(s.verdictNow?.label)}
          <tr class:few class:badrow={!s.integrity.ok}>
            <td class="sticky name">
              {#if s.ref}
                <a href={detailHref(s.setupHash)}>{s.id}</a>
              {:else}{s.id}{/if}
              <span class="sm muted">v{s.version} · {shortHash(s.setupHash)}</span>
              <div class="desc" title={s.describe}>{s.describe}</div>
              {#if !s.integrity.ok}<div class="errc sm">
                  Integrität verletzt – Zahlen nicht verlässlich
                </div>{/if}
            </td>
            <td class="n">{f ? `${int(f.events)} / ${int(f.eventDays)}` : '–'}</td>
            <td class="n">
              {num(f?.meanGross)}
              <div class="sm">{iv(f?.gross)}</div>
            </td>
            <td class="n">
              {num(f?.meanNet)}
              <div class="sm">{iv(f?.net)}</div>
            </td>
            <td class="n">
              {signed(f?.meanD)}
              <div class="sm">{iv(f?.d)}</div>
            </td>
            <td class="n">
              {s.verdictNow?.threshold == null ? '–' : `+${num(s.verdictNow.threshold)}`}
            </td>
            <td class="n">{@render nb(s.noFilter, 'das Setup hat keinen Kontextfilter')}</td>
            <td class="n">{@render nb(s.noTrigger, 'der Auslöser ist bereits touch')}</td>
            <td>
              <span class="lbl {labelClass(s.verdictNow?.label)}">
                {s.verdictNow?.label ?? '–'}
              </span>
              <div class="sm muted">bei N = {s.verdictNow?.n ?? '–'}</div>
              {#if s.verdictStored && (s.verdictStored.atN !== s.verdictNow?.n || s.verdictStored.label !== s.verdictNow?.label)}
                <div class="sm muted" title="beim Schreiben des Ergebnisses gespeichert">
                  gespeichert: {s.verdictStored.label} (N = {s.verdictStored.atN ?? '–'})
                </div>
              {/if}
            </td>
            <td class="sm">
              {s.k ?? '–'} von {c.n}
              <div class="muted">{s.ref?.coreRevision ?? '–'}</div>
              {#if s.history.length}<div class="muted">{s.history.length} ältere</div>{/if}
            </td>
            <td class="sm">
              {#if s.unlockNo}
                geöffnet (Öffnung {s.unlockNo} von {c.unlockBudget})
                {#if s.locked}<div class="lbl {labelClass(s.locked.label)}">
                    {s.locked.label} (n = {s.locked.events})
                  </div>{/if}
              {:else}gesperrt{/if}
            </td>
            <td class="sm muted">– (ab LAB-4)</td>
          </tr>
        {/each}
      </tbody>
    </table>
  </div>
  <p class="sm muted">
    Etikett und Schwelle mit dem aktuellen Zählerstand N = {c.n} (wie <code>lab compare</code>);
    „gespeichert" = Stand beim Schreiben des Ergebnisses. Graue Zeilen: zu wenige Fälle – Zahlen nur
    zur Information. Die Spalten „ohne Filter" und „ohne Auslöser" sind eigene, mitgezählte Versuche
    (Fälle/Tage, darunter R nach Kosten).
  </p>

  <details class="trials">
    <summary>Alle {o.trials.length} Versuche laut Zähler</summary>
    <div class="tablewrap">
      <table>
        <thead>
          <tr>
            <th>k</th>
            <th>Setup</th>
            <th>Rolle</th>
            <th>Kern</th>
            <th>Daten</th>
            <th>gerechnet (UTC)</th>
            <th>Fälle / Tage</th>
            <th>R nach Kosten</th>
            <th>Vorsprung</th>
            <th>Ordner</th>
          </tr>
        </thead>
        <tbody>
          {#each o.trials as t (t.k)}
            <tr class:badrow={!t.integrity.ok}>
              <td class="n">{t.k}</td>
              <td>{t.id} <span class="sm muted">{shortHash(t.setupHash)}</span></td>
              <td>{t.role ? ROLE_TEXT[t.role] : '–'}</td>
              <td>{t.coreRevision}</td>
              <td class="sm">{t.fingerprint ?? '– (ältere Zeile)'}</td>
              <td class="sm">{t.at.replace('T', ' ').slice(0, 16)}</td>
              <td class="n">
                {t.figures ? `${int(t.figures.events)} / ${int(t.figures.eventDays)}` : '–'}
              </td>
              <td class="n">{num(t.figures?.meanNet)}</td>
              <td class="n">{signed(t.figures?.meanD)}</td>
              <td class="sm">
                {#if t.dir}<a href={detailHref(t.setupHash, t.dir)}>{t.dir}</a>{:else}<span
                    class="warnc"
                  >
                    fehlt
                  </span>{/if}
                {#if !t.integrity.ok}<span class="errc"> · Integrität verletzt</span>{/if}
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  </details>

  {#if o.orphans.length}
    <div class="banner err">
      {o.orphans.length} Ergebnisordner ohne Eintrag im Versuchszähler (nicht gezählt, Herkunft unklar):
      <ul>
        {#each o.orphans as x (x.setupHash + x.dir)}
          <li><a href={detailHref(x.setupHash, x.dir)}>{shortHash(x.setupHash)}/{x.dir}</a></li>
        {/each}
      </ul>
    </div>
  {/if}
{/if}
