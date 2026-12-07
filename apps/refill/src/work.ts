// Arbeitsverzeichnis der Nachrechnung (/work): Aufräumen alter Zwischendateien und nachgeladener Vision-Dateien.
import { readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

const DAY = 86_400_000;

/**
 * Arbeitsverzeichnis aufräumen: Zwischendateien abgebrochener Läufe (älter als 1 h) und nachgeladene Vision-Dateien,
 * die älter als 3 Tage sind (ein Tag braucht D − 1, D, D + 1; die Recorder-Kopie bleibt maßgeblich).
 */
export function cleanWork(dir: string, now = Date.now()): number {
  let n = 0;
  const walk = (d: string) => {
    let names: string[];
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const name of names) {
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (
        (/^refill-.*\.tsv$/.test(name) && now - st.mtimeMs > 3_600_000) ||
        (/\.zip(\.CHECKSUM)?$/.test(name) && now - st.mtimeMs > 3 * DAY)
      ) {
        rmSync(p, { force: true });
        n++;
      }
    }
  };
  walk(dir);
  return n;
}
