// Spool-Leser der Live-Erkennung (docs/KONZEPT-REFILL-LIVE.md §3.3): liest die Spool des Trade-Recorders
// (`<dir>/<SYM>/<YYYY-MM-DD>/<HH>.csv.zst`, je Flush ein zstd-Frame, Vision-CSV ohne Kopf; `<HH>.rest` = per REST
// nachgeholte aggId-Bereiche) nur lesend und schrittweise:
//   - Fortschritt über aggId, nicht über Uhrzeit oder Dateiname: a ≤ letzte → verworfen (Duplikat), a > letzte + 1 →
//     Sprung (gezählt; die Engine setzt GAP_TRADES selbst);
//   - Versatz rückt nur hinter vollständige zstd-Frames vor (teilgeschriebener letzter Frame wird beim nächsten
//     Lesen vollständig gelesen); wird eine Datei kürzer als der Versatz (Kürzen nach Absturz o. Ä.), ab 0 neu
//     (Duplikate fallen über die aggId weg);
//   - die nächste Stunde wird erst geöffnet, wenn sie Daten hat; die letzten `keepOpenHours` Stunden bleiben offen
//     (ältere Dateien können nach einem Ausfall noch wachsen).
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { formatDay, parseAggTradeRange, type AggTrade, type SymbolSpec } from '@orderflow/core';
import type { TradeIn } from '@orderflow/core/refill';
import { zstdFrames } from '../../recorder/src/spool.ts';

const HOUR = 3_600_000;

export interface SpoolJump {
  /** letzte aggId vor dem Sprung, erste danach */
  aFrom: number;
  aTo: number;
  tFrom: number;
  tTo: number;
}

export interface SpoolReaderStats {
  files: number;
  frames: number;
  bytes: number;
  rows: number;
  /** Zeilen mit T < Start (vor dem Lesebeginn) */
  beforeStart: number;
  dups: number;
  jumps: SpoolJump[];
  /** Dateien, die kürzer als der Lesestand wurden (neu ab 0) */
  rewinds: number;
  /** am Ende einer Lesung unvollständige Frames (wird später fertig gelesen) */
  partialReads: number;
  /** Frames, die nicht dekomprimierbar waren (Datei beschädigt) */
  badFrames: number;
  /** per REST nachgeholte aggId-Bereiche (aus .rest), nur Information */
  restRanges: [number, number][];
}

export function newSpoolStats(): SpoolReaderStats {
  return {
    files: 0,
    frames: 0,
    bytes: 0,
    rows: 0,
    beforeStart: 0,
    dups: 0,
    jumps: [],
    rewinds: 0,
    partialReads: 0,
    badFrames: 0,
    restRanges: [],
  };
}

interface OpenFile {
  hourStart: number;
  path: string;
  restPath: string;
  off: number;
  restOff: number;
}

export interface SpoolReaderOptions {
  dir: string;
  spec: SymbolSpec;
  /** Trades mit T ≥ startT (Lesebeginn: Stundendatei von startT) */
  startT: number;
  keepOpenHours?: number;
}

const keyPath = (dir: string, sym: string, hourStart: number) => {
  const day = formatDay(Math.floor(hourStart / 86_400_000));
  const hh = String(new Date(hourStart).getUTCHours()).padStart(2, '0');
  return join(dir, sym, day, `${hh}.csv.zst`);
};

export class SpoolReader {
  readonly stats = newSpoolStats();
  private readonly dir: string;
  private readonly spec: SymbolSpec;
  private readonly startT: number;
  private readonly keepOpenHours: number;
  private open: OpenFile[] = [];
  private newest: number;
  lastA = -1;
  lastT = -Infinity;
  private readonly t: AggTrade = { a: 0, px: 0, q: 0, f: 0, l: 0, T: 0, m: false };
  private lastScan = -Infinity;

  constructor(o: SpoolReaderOptions) {
    this.dir = o.dir;
    this.spec = o.spec;
    this.startT = o.startT;
    this.keepOpenHours = o.keepOpenHours ?? 2;
    this.newest = Math.floor(o.startT / HOUR) * HOUR - HOUR;
  }

  private openHour(h: number): void {
    const path = keyPath(this.dir, this.spec.name, h);
    this.open.push({
      hourStart: h,
      path,
      restPath: path.replace(/\.csv\.zst$/, '.rest'),
      off: 0,
      restOff: 0,
    });
    this.open.sort((a, b) => a.hourStart - b.hourStart);
    this.newest = Math.max(this.newest, h);
    this.stats.files++;
  }

  private hasData(path: string): boolean {
    try {
      return statSync(path).size > 0;
    } catch {
      return false;
    }
  }

  /** Nächste Stunde mit Daten nach `newest` (auch nach Ausfällen > 1 h: Verzeichnisse durchsuchen, gedrosselt). */
  private advanceFiles(nowMs: number): void {
    for (;;) {
      const h = this.newest + HOUR;
      if (this.hasData(keyPath(this.dir, this.spec.name, h))) {
        this.openHour(h);
        continue;
      }
      if (nowMs - this.lastScan < 10_000) break;
      this.lastScan = nowMs;
      const later = this.scanLater(h);
      if (later === null) break;
      this.openHour(later);
    }
    const cut = this.newest - this.keepOpenHours * HOUR;
    this.open = this.open.filter((f) => f.hourStart >= cut);
  }

  private scanLater(after: number): number | null {
    const base = join(this.dir, this.spec.name);
    if (!existsSync(base)) return null;
    let best: number | null = null;
    const dayFrom = formatDay(Math.floor(after / 86_400_000));
    for (const d of readdirSync(base)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || d < dayFrom) continue;
      for (const f of readdirSync(join(base, d))) {
        const m = /^(\d{2})\.csv\.zst$/.exec(f);
        if (!m) continue;
        const h = Date.parse(`${d}T${m[1]}:00:00Z`);
        if (h > after && (best === null || h < best) && this.hasData(join(base, d, f))) best = h;
      }
    }
    return best;
  }

  /** Alle bis jetzt vollständig geschriebenen neuen Trades (aufsteigend nach aggId, ohne Duplikate). */
  poll(nowMs = Date.now()): TradeIn[] {
    if (this.open.length === 0) {
      const h = Math.floor(this.startT / HOUR) * HOUR;
      // Startstunde öffnen, sobald sie (oder eine spätere) Daten hat
      if (this.hasData(keyPath(this.dir, this.spec.name, h))) this.openHour(h);
      else {
        const later = this.scanLater(h - 1);
        if (later === null) return [];
        this.openHour(later);
      }
    }
    const out: TradeIn[] = [];
    for (;;) {
      // älteste zuerst; unveränderte Dateien kosten nur ein stat
      for (const f of this.open) this.readFile(f, out);
      const before = this.newest;
      this.advanceFiles(nowMs);
      if (this.newest === before) break;
    }
    return out;
  }

  private readFile(f: OpenFile, out: TradeIn[]): void {
    let size: number;
    try {
      size = statSync(f.path).size;
    } catch {
      return;
    }
    if (size < f.off) {
      this.stats.rewinds++;
      f.off = 0;
    }
    if (size > f.off) {
      const len = size - f.off;
      const buf = Buffer.alloc(len);
      const fd = openSync(f.path, 'r');
      let got = 0;
      try {
        while (got < len) {
          const n = readSync(fd, buf, got, len - got, f.off + got);
          if (n === 0) break;
          got += n;
        }
      } finally {
        closeSync(fd);
      }
      const { frames, rest } = zstdFrames(buf.subarray(0, got));
      if (frames.length === 0 && got >= 4 && buf.readUInt32LE(0) !== 0xfd2fb528) {
        // am Lesestand beginnt kein Frame (Datei ersetzt): neu ab 0, Duplikate fallen über die aggId weg
        this.stats.rewinds++;
        f.off = 0;
        this.readFile(f, out);
        return;
      }
      if (rest > 0) this.stats.partialReads++;
      for (const fr of frames) {
        let text: string;
        try {
          text = zstdDecompressSync(fr).toString('latin1');
        } catch {
          this.stats.badFrames++;
          break;
        }
        f.off += fr.length;
        this.stats.frames++;
        this.stats.bytes += fr.length;
        this.parse(text, out);
      }
    }
    this.readRest(f);
  }

  private parse(text: string, out: TradeIn[]): void {
    const t = this.t;
    let p = 0;
    while (p < text.length) {
      let e = text.indexOf('\n', p);
      if (e < 0) e = text.length;
      if (e > p) {
        parseAggTradeRange(text, p, e, this.spec, t);
        this.stats.rows++;
        if (t.T < this.startT) this.stats.beforeStart++;
        else if (t.a <= this.lastA) this.stats.dups++;
        else {
          if (this.lastA >= 0 && t.a !== this.lastA + 1)
            this.stats.jumps.push({ aFrom: this.lastA, aTo: t.a, tFrom: this.lastT, tTo: t.T });
          this.lastA = t.a;
          this.lastT = Math.max(this.lastT, t.T);
          out.push({ a: t.a, px: t.px, q: t.q, T: t.T, m: t.m });
        }
      }
      p = e + 1;
    }
  }

  private readRest(f: OpenFile): void {
    let txt: string;
    try {
      const b = readFileSync(f.restPath);
      if (b.length <= f.restOff) return;
      txt = b.subarray(f.restOff).toString('utf8');
      const lastNl = txt.lastIndexOf('\n');
      if (lastNl < 0) return;
      txt = txt.slice(0, lastNl + 1);
      f.restOff += Buffer.byteLength(txt);
    } catch {
      return;
    }
    for (const l of txt.split('\n')) {
      if (!l) continue;
      const [a, b] = l.split(',').map(Number) as [number, number];
      if (Number.isSafeInteger(a) && Number.isSafeInteger(b)) this.stats.restRanges.push([a, b]);
    }
  }
}
