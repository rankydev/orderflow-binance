<!-- Legende der aktuellen Ansicht (Inhalt wie bisher; gezeigt im „?"-Feld bzw. angeheftet in der Fußzeile). -->
<script lang="ts">
  import type { PanelState } from '../panel-state.svelte.ts';
  let { ps }: { ps: PanelState } = $props();
  const fpo = $derived(ps.fpo);
  const prof = $derived(ps.prof);
</script>

{#if ps.view === 'tpo'}
  TPO: Buchstaben = Blöcke ab Sitzungsbeginn (A = erster Block), Farbe früh (blau) → spät (orange) ·
  gelber Rahmen = POC · helle Linien = VAH/VAL ({prof.va} %) · türkiser Balken links = Initial Balance
  · oranger Strich rechts = Single Prints · violett gestrichelt = Poor High/Low · heller Strich links
  = Open, roter Strich rechts = Close{ps.tpo.volume
    ? ' · Volumenprofil rechts: Bid (rot) links, Ask (grün) rechts'
    : ''} · Blöcke ohne Bars fehlen (Löcher)
{:else}
  Mengen in Basiswährung ({ps.base}){fpo.footprint
    ? ' · Delta = Ask − Bid · Bid×Ask: Bid links, Ask rechts · Δ + Vol: Delta links, Volumen (blau) rechts · gelber Rahmen = POC · türkis/orange Rahmen = Δ-POC (+/−)'
    : ' · Kerzen: OHLC, Footprint aus'}{fpo.footprint && fpo.imbalance
    ? ' · Imbalance: grüner Strich rechts = Ask dominiert (diagonal gegen Bid eine Zeile tiefer), roter Strich links = Bid dominiert, breit + Fläche = Stacked (nach rechts bis zur Berührung)'
    : ''}{fpo.footprint && fpo.barVa ? ' · Bar-VA: Balken links der Spalte' : ''}{fpo.stats
    ? ' · Stats: Minuten ohne Trades fehlen in den Daten (z. B. Loch 2026-10-27): der Tages-CVD summiert die vorhandenen Bars, „–" nach einem fehlenden Datenabschnitt bzw. wenn die Tagesgrenze nicht auf einer Bar-Grenze liegt'
    : ''}{prof.mode !== 'off'
    ? ` · Profil: Bid (rot) links, Ask (grün) rechts; Delta grün/rot nach Vorzeichen; gelbe Linie = POC, graue Linien = VAH/VAL; Skala ${prof.scale === 'common' ? 'gemeinsam über die sichtbaren Tage' : 'je Profil (längster Balken = größte Zeile des Tages)'}`
    : ''}{ps.btOn
    ? ' · Big Trades: Kreise an Bar-Zeit und VWAP, Größe wächst mit dem Notional, Rand ab 2,5× / 10× der Schwelle'
    : ''}
{/if}
