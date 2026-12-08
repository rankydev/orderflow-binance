// Ausgabe eines Tages-Strangs als Dateien (Konzept §5.1: volle Episodenzeilen nur als Datei im Arbeitsverzeichnis):
// Episoden und Stichproben im COPY-Text der Nachrechnung (rows.ts episodeText/probeText, src = 1 – damit sind die
// Zeilen byteweise mit dem Batch vergleichbar; die spätere Tabelle refill_live_cand bekommt eine eigene Quelle).
// Dazu der Verzug je Episode: Serverzeit der Ausgabe − (t_last + 30 s), also der Weg durch Recorder, DB/Spool und
// Rechnung nach dem fachlichen Abschlusszeitpunkt.
import { closeSync, openSync, writeSync } from 'node:fs';
import { FINAL_DELAY_MS, FLAG, type EpisodeRow, type ProbeRow } from '@orderflow/core/refill';
import { episodeText, probeText } from '../../refill/src/rows.ts';
import type { DaySink } from './pipeline.ts';

class Lines {
  private fd: number;
  private buf: string[] = [];
  private len = 0;
  rows = 0;
  constructor(path: string) {
    this.fd = openSync(path, 'w', 0o600);
  }
  add(s: string): void {
    this.buf.push(s);
    this.len += s.length;
    this.rows++;
    if (this.len > 1 << 20) this.flush();
  }
  flush(): void {
    if (this.buf.length) writeSync(this.fd, this.buf.join(''));
    this.buf = [];
    this.len = 0;
  }
  close(): void {
    this.flush();
    closeSync(this.fd);
  }
}

export interface LatencyStats {
  n: number;
  sumMs: number;
  maxMs: number;
  /** Histogramm in Sekunden (0…60, letzter Eimer ≥ 60) */
  hist: number[];
}

export class FileSink implements DaySink {
  private readonly ep: Lines;
  private readonly pr: Lines;
  readonly latency: LatencyStats = { n: 0, sumMs: 0, maxMs: 0, hist: new Array(61).fill(0) };
  /** Episoden je Sekunde Serverzeit (Spitzenlast des späteren Kanals), nur ≥ F */
  readonly perSecond = new Map<number, number>();
  /** je Untergrenze rmin (USDT) die Episoden je Sekunde Serverzeit (Kanal `rfl`, §6.2) */
  readonly rminClasses = [10_000, 100_000, 500_000];
  readonly perSecondClass = new Map<number, number[]>();
  private readonly unitsPerUsdt: number;
  constructor(base: string, unitsPerUsdt = 1e5) {
    this.unitsPerUsdt = unitsPerUsdt;
    this.ep = new Lines(`${base}.episodes.tsv`);
    this.pr = new Lines(`${base}.probes.tsv`);
  }
  episode(r: EpisodeRow, emittedAt: number): void {
    this.ep.add(episodeText(r));
    if (r.flags & FLAG.SAMPLED_BELOW_F) return;
    const lag = emittedAt - (r.tLast + FINAL_DELAY_MS);
    if (Number.isFinite(lag)) {
      this.latency.n++;
      this.latency.sumMs += lag;
      this.latency.maxMs = Math.max(this.latency.maxMs, lag);
      this.latency.hist[Math.max(0, Math.min(60, Math.floor(lag / 1000)))]!++;
    }
    const s = Math.floor(emittedAt / 1000);
    this.perSecond.set(s, (this.perSecond.get(s) ?? 0) + 1);
    const usdt = (r.g * r.px) / this.unitsPerUsdt;
    let c = this.perSecondClass.get(s);
    if (!c) this.perSecondClass.set(s, (c = this.rminClasses.map(() => 0)));
    this.rminClasses.forEach((m, i) => {
      if (usdt >= m) c[i]!++;
    });
  }
  probe(r: ProbeRow): void {
    this.pr.add(probeText(r));
  }
  close(): { episodes: number; probes: number } {
    this.ep.close();
    this.pr.close();
    return { episodes: this.ep.rows, probes: this.pr.rows };
  }
}

/** Ausgabe, die die Engine sofort in Text wandelt und verwirft (Messläufe ohne Dateien). */
export class NullSink implements DaySink {
  episodes = 0;
  probes = 0;
  episode(): void {
    this.episodes++;
  }
  probe(): void {
    this.probes++;
  }
}

/** Ausgabe im Speicher (Tests): COPY-Text wie FileSink. */
export class MemSink implements DaySink {
  readonly episodes: string[] = [];
  readonly probes: string[] = [];
  episode(r: EpisodeRow): void {
    this.episodes.push(episodeText(r));
  }
  probe(r: ProbeRow): void {
    this.probes.push(probeText(r));
  }
}
