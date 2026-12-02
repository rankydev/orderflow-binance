// Schreiber der Forschungsbasis (Setup-Labor LAB-1): ein DayWriter für die Importer-Pipeline, der
// statt in die Datenbank je Tag eine Datei schreibt. Die Pipeline (Lesen der ZIPs, Aggregation,
// Minutenabgleich mit Übertrag über Tages- und Monatsgrenzen) bleibt unverändert.
//
// Ablage unter <out>/v<RESEARCH_VERSION>/<SYM>/:
//   <YYYY>/<SYM>-<YYYY-MM-DD>.json.gz   Inhalt siehe day.ts (gzip, Inhalt kanonisch serialisiert)
//   manifest.jsonl                       je geschriebenem Tag eine Zeile (die letzte je Tag gilt):
//                                        Tag, Datei, SHA-256 des Inhalts und der Datei, Quellen,
//                                        nutzbar/ausgeschlossen mit Grund
// Ein Tag wird erst geschrieben, wenn seine Randminute 1439 entschieden ist (resolveEdge) oder der
// Lauf endet (dann mit edgePending). Schreiben atomar (*.part, dann umbenennen).
import { formatDay, MinuteClass, type SymbolSpec } from '@orderflow/core';
import type { DayWriter, StoredDay } from '@orderflow/importer';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { gzipSync } from 'node:zlib';
import { assess, buildResearchDay, RESEARCH_VERSION, serialize, type ResearchDay } from './day.ts';

type DayWrite = Parameters<DayWriter['writeDay']>[0];
type EdgeUpdate = Parameters<DayWriter['resolveEdge']>[0];

export interface ManifestLine {
  day: string;
  file: string;
  sha256: string;
  fileSha256: string;
  bytes: number;
  usable: boolean;
  excluded: string[];
  regime: 'A' | 'B';
  counts: ResearchDay['quality']['counts'];
  klineMissing: number;
  tailLossPct: number | null;
  edge0Pending: boolean;
  edge1439Pending: boolean;
  aggSha256: string;
  klineSha256: string;
  writtenAt: string;
}

export function symbolDir(out: string, symbol: string): string {
  return join(out, `v${RESEARCH_VERSION}`, symbol);
}

export function dayFile(out: string, symbol: string, day: string): string {
  return join(symbolDir(out, symbol), day.slice(0, 4), `${symbol}-${day}.json.gz`);
}

export class ResearchWriter implements DayWriter {
  readonly kind = 'dry-run' as const;
  private readonly pending = new Map<number, ResearchDay>();
  /** eigene Klasse der Minute 1439 je offenem Tag (gilt, wenn resolveEdge ohne Entscheidung kommt) */
  private readonly own = new Map<number, number>();
  readonly written: ManifestLine[] = [];
  private readonly out: string;
  private readonly spec: SymbolSpec;
  private readonly log: (s: string) => void;
  private readonly now: () => Date;

  constructor(
    out: string,
    spec: SymbolSpec,
    log: (s: string) => void = () => {},
    now = () => new Date(),
  ) {
    this.out = out;
    this.spec = spec;
    this.log = log;
    this.now = now;
  }

  async open(): Promise<void> {
    mkdirSync(symbolDir(this.out, this.spec.name), { recursive: true });
  }

  bigFloorN(): number | null {
    return null; // keine big orders nötig
  }

  async storedDay(): Promise<StoredDay | null> {
    return null; // immer neu rechnen
  }

  async touchDay(): Promise<void> {}

  async markStale(): Promise<void> {}

  async writeDay(
    w: DayWrite,
  ): Promise<{ dbDigest: null; state: 'final_ok' | 'final_bad'; version: null }> {
    const d = buildResearchDay({
      spec: this.spec,
      day: w.data.day,
      klines: w.data.klines,
      bars: w.data.bar_1m,
      vp: w.data.fp.fp_1d_b100,
      cls: w.recon.cls,
      extraBad: w.extraBad,
      aggSource: { path: w.aggFile.path, sha256: w.aggFile.sha256 },
      klineSource: { path: w.klineFile.path, sha256: w.klineFile.sha256 },
    });
    this.own.set(w.data.day, w.recon.ownCls[1439]!);
    this.pending.set(w.data.day, d);
    // ältere offene Tage, deren Rand nicht mehr kommt (Lücke im Bereich), sofort schreiben
    for (const k of [...this.pending.keys()]) if (k < w.data.day - 1) this.flush(k);
    const state =
      d.quality.counts.mismatch + d.quality.counts.missing === 0 && w.extraBad.length === 0
        ? 'final_ok'
        : 'final_bad';
    return { dbDigest: null, state, version: null };
  }

  async resolveEdge(e: EdgeUpdate): Promise<boolean> {
    const d = this.pending.get(e.day);
    if (!d) return false;
    const cls = e.decided?.cls ?? this.own.get(e.day) ?? MinuteClass.edge_pending;
    d.cls[e.minute] = cls;
    assess(d);
    if (e.minute === 1439 && d.cls[0] !== MinuteClass.edge_pending) this.flush(e.day);
    return true;
  }

  private flush(day: number): void {
    const d = this.pending.get(day);
    if (!d) return;
    this.pending.delete(day);
    this.own.delete(day);
    assess(d);
    const { text, sha256 } = serialize(d);
    const gz = gzipSync(Buffer.from(text, 'utf8'), { level: 9 });
    const path = dayFile(this.out, d.symbol, d.day);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(`${path}.part`, gz);
    renameSync(`${path}.part`, path);
    const line: ManifestLine = {
      day: d.day,
      file: relative(symbolDir(this.out, d.symbol), path),
      sha256,
      fileSha256: createHash('sha256').update(gz).digest('hex'),
      bytes: gz.length,
      usable: d.usable,
      excluded: d.excluded,
      regime: d.regime,
      counts: d.quality.counts,
      klineMissing: d.quality.klineMissing,
      tailLossPct: d.quality.tailLossPct,
      edge0Pending: d.quality.edge0Pending,
      edge1439Pending: d.quality.edge1439Pending,
      aggSha256: d.sources.agg.sha256,
      klineSha256: d.sources.kline.sha256,
      writtenAt: this.now().toISOString(),
    };
    appendFileSync(
      join(symbolDir(this.out, d.symbol), 'manifest.jsonl'),
      JSON.stringify(line) + '\n',
    );
    this.written.push(line);
    this.log(
      `RESEARCH ${d.symbol} ${d.day} ${d.usable ? 'ok' : 'ausgeschlossen'} regime=${d.regime} mismatch=${d.quality.counts.mismatch} missing=${d.quality.counts.missing}${d.excluded.length ? ` [${d.excluded.join('; ')}]` : ''}`,
    );
  }

  /**
   * Nach einem Abbruch des Laufs: offene Tage verwerfen statt schreiben (sie wären unvollständig
   * entschieden); bereits geschriebene Tage bleiben.
   */
  discard(): string[] {
    const days = [...this.pending.keys()].sort((a, b) => a - b).map(formatDay);
    this.pending.clear();
    this.own.clear();
    return days;
  }

  async close(): Promise<void> {
    for (const k of [...this.pending.keys()].sort((a, b) => a - b)) {
      this.log(`RESEARCH ${this.spec.name} ${formatDay(k)}: Randminute offen (Lauf endet)`);
      this.flush(k);
    }
  }
}
