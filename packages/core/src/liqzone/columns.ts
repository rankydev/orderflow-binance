// Heatmap-Spalten der geschätzten Liquidationszonen für ein Chart (Etappe B2c): je Abtastzeitpunkt die
// gewichteten offenen Mengen je Zeile, nur im angefragten Zeilenfenster. Rein, ohne Node-APIs.
//
// Entscheidung (KONZEPT §13.13, gemessen): Ein Band „von Entstehung bis Abräumen" ist die Folge gleicher
// Zeilen über die Spalten; sein Ende steht minutengenau in den Abräum-Ereignissen des Kerns. Gespeichert
// werden nur Spalten im Chart-Raster (nicht der Zustand je Minute) und nur das sichtbare Zeilenfenster.
import type { LzEngine } from './engine.ts';
import type { LzSide } from './model.ts';

/**
 * Spalten: Zeitpunkt t[c]; Long-Zeilen der Spalte c in [off[2c], off[2c + 1]), Short-Zeilen in
 * [off[2c + 1], off[2c + 2]); rows aufsteigend, w = gewichtete offene Menge (Lots, Float32).
 */
export interface LzColumns {
  t: Float64Array;
  off: Int32Array;
  rows: Int32Array;
  w: Float32Array;
}

export class LzColumnRecorder {
  private readonly weights: ArrayLike<number>;
  private readonly window: ((t: number) => readonly [number, number] | null) | null;
  // wachsende typisierte Puffer (Zahlen-Arrays kosteten im Probelauf ein Vielfaches an Speicher)
  private t = new Float64Array(256);
  private off = new Int32Array(513);
  private rows = new Int32Array(1 << 16);
  private w = new Float32Array(1 << 16);
  private nc = 0;
  private nr = 0;

  /** window(t): Zeilen [min, max] der Spalte t, null = alle. */
  constructor(
    weights: ArrayLike<number>,
    window: ((t: number) => readonly [number, number] | null) | null = null,
  ) {
    this.weights = weights;
    this.window = window;
  }

  /** Spalte zum Zeitpunkt t (im onSample des Kerns aufrufen). */
  sample(e: LzEngine, t: number): void {
    const win = this.window?.(t) ?? null;
    if (this.nc + 1 > this.t.length) {
      this.t = grow(this.t, new Float64Array(this.t.length * 2));
      this.off = grow(this.off, new Int32Array(this.t.length * 2 + 1));
    }
    for (const side of [0, 1] as LzSide[]) {
      const x = win
        ? e.weighted(side, this.weights, t, win[0], win[1])
        : e.weighted(side, this.weights, t);
      const n = x.rows.length;
      if (this.nr + n > this.rows.length) {
        const c = Math.max(this.nr + n, this.rows.length * 2);
        this.rows = grow(this.rows, new Int32Array(c));
        this.w = grow(this.w, new Float32Array(c));
      }
      this.rows.set(x.rows, this.nr);
      this.w.set(x.w, this.nr);
      this.nr += n;
      this.off[2 * this.nc + 1 + side] = this.nr;
    }
    this.t[this.nc++] = t;
  }

  get columns(): number {
    return this.nc;
  }

  /** Bisherige Spalten (und leert den Rekorder). */
  take(): LzColumns {
    const out: LzColumns = {
      t: this.t.slice(0, this.nc),
      off: this.off.slice(0, 2 * this.nc + 1),
      rows: this.rows.slice(0, this.nr),
      w: this.w.slice(0, this.nr),
    };
    this.nc = 0;
    this.nr = 0;
    this.off[0] = 0;
    return out;
  }
}

function grow<T extends Int32Array | Float32Array | Float64Array>(a: T, b: T): T {
  b.set(a as never);
  return b;
}
