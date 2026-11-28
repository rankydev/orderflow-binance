// Reine Auswertung des Dauerlaufs (acceptance-live.ts soak), getrennt für den Unit-Test.

/**
 * Längste Folge ungesunder Proben (je Minute), gezählt erst ab der ersten gesunden: die
 * Start-Nachholphase (Spool-Wiedergabe + REST) zählt nicht. firstHealthy = Index der ersten
 * gesunden Probe (= Minuten Startphase) bzw. −1, wenn keine gesund war.
 */
export function longestUnhealthyRun(healthy: boolean[]): { firstHealthy: number; worst: number } {
  const firstHealthy = healthy.indexOf(true);
  let run = 0;
  let worst = 0;
  if (firstHealthy >= 0)
    for (const h of healthy.slice(firstHealthy)) worst = Math.max(worst, (run = h ? 0 : run + 1));
  return { firstHealthy, worst };
}
