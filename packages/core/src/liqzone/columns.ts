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
  private t: number[] = [];
  private off: number[] = [0];
  private rows: number[] = [];
  private w: number[] = [];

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
    for (const side of [0, 1] as LzSide[]) {
      const x = win
        ? e.weighted(side, this.weights, t, win[0], win[1])
        : e.weighted(side, this.weights, t);
      for (let i = 0; i < x.rows.length; i++) {
        this.rows.push(x.rows[i]!);
        this.w.push(x.w[i]!);
      }
      this.off.push(this.rows.length);
    }
    this.t.push(t);
  }

  get columns(): number {
    return this.t.length;
  }

  /** Bisherige Spalten (und leert den Rekorder). */
  take(): LzColumns {
    const out: LzColumns = {
      t: Float64Array.from(this.t),
      off: Int32Array.from(this.off),
      rows: Int32Array.from(this.rows),
      w: Float32Array.from(this.w),
    };
    this.t = [];
    this.off = [0];
    this.rows = [];
    this.w = [];
    return out;
  }
}
