// Kopplung der beiden Panels (Etappe 6): Fadenkreuz in der Zeit (Standard an) und optional der
// Zeitbereich (Standard aus). Rein, ohne DOM; getestet in test/coupling.test.ts.
//
// Abbildung des Fadenkreuzes (mapSync):
//  - Chart → Chart: Zeit exakt (anderer Zeitrahmen: der Bar, der die Zeit enthält); gleiches Symbol
//    zusätzlich der Preis (waagrechte Linie), sonst nur die senkrechte Linie.
//  - Chart → TPO: die Spalte des Tages der Zeit wird markiert (eine TPO-Spalte hat keine lineare
//    Zeitachse – eine Uhrzeit innerhalb der Spalte wäre erfunden); gleiches Symbol zusätzlich der Preis.
//  - TPO → Chart: nur der Preis (gleiches Symbol) als gestrichelte Linie; die x-Lage im TPO ist nur
//    ein Tag, keine Uhrzeit – eine senkrechte Linie im Chart wäre irreführend.
//  - TPO → TPO: Tagesspalte (+ Preis bei gleichem Symbol).
// Keine Rückkopplung: Quelle ist nur eine echte Zeigerbewegung (der Controller meldet kein von außen
// gesetztes Fadenkreuz), und während des Anwendens nimmt die Kopplung nichts an (applying).

export type ViewKind = 'chart' | 'tpo';

export interface SyncPoint {
  sym: string;
  view: ViewKind;
  /** Zeit (ms) unter dem Zeiger oder null; im TPO nur der Tag (approx) */
  tMs: number | null;
  /** Preis (ganze Einheiten des Symbols) oder null */
  pUnits: number | null;
}

/** Was das Zielpanel zeigt: Zeit (Chart: Fadenkreuz, TPO: Tagesspalte) und/oder Preis. */
export interface SyncShow {
  tMs: number | null;
  pUnits: number | null;
}

export function mapSync(
  p: SyncPoint | null,
  dst: { sym: string; view: ViewKind },
): SyncShow | null {
  if (!p) return null;
  const pUnits = p.sym === dst.sym ? p.pUnits : null;
  const tMs = dst.view === 'chart' && p.view === 'tpo' ? null : p.tMs;
  if (tMs === null && pUnits === null) return null;
  return { tMs, pUnits };
}

export interface CouplerOptions<T> {
  /** Ziel `to` zeigt `v` (null = nichts) */
  apply: (to: number, v: T | null) => void;
  /** Bündelung (Standard: requestAnimationFrame); Tests: sofort */
  schedule?: (f: () => void) => void;
}

/**
 * Weitergabe von einem Panel ans andere (zwei Panels: 0 ↔ 1), höchstens einmal je Frame. Während apply
 * läuft, werden Meldungen ignoriert (ein Ziel, das synchron zurückmeldet, erzeugt keine Schleife).
 */
export class Coupler<T> {
  enabled = true;
  private readonly o: Required<CouplerOptions<T>>;
  /** je Quelle die letzte Meldung des Frames (beide Richtungen getrennt, z. B. „weg" aus B und Zeiger in A) */
  private readonly pending = new Map<number, T | null>();
  private queued = false;
  private applying = false;
  /** Ziele, die gerade etwas zeigen (zum Aufräumen beim Abschalten) */
  private readonly shownOn = new Set<number>();
  readonly stats = { sent: 0, applied: 0, ignored: 0 };

  constructor(o: CouplerOptions<T>) {
    this.o = { schedule: (f) => void requestAnimationFrame(() => f()), ...o };
  }

  /** Meldung von Panel `from` (null = Zeiger weg). */
  send(from: number, v: T | null): void {
    if (this.applying) {
      this.stats.ignored++;
      return;
    }
    if (!this.enabled && v !== null) return;
    this.stats.sent++;
    this.pending.set(from, v);
    if (this.queued) return;
    this.queued = true;
    this.o.schedule(() => this.flush());
  }

  /** Abschalten: Anzeige im Ziel entfernen. */
  clear(): void {
    this.pending.clear();
    for (const to of [...this.shownOn]) this.run(to, null);
  }

  /** Ausstehendes verwerfen, ohne etwas anzuwenden (Seiten getauscht, Panel geschlossen). */
  reset(): void {
    this.pending.clear();
    this.shownOn.clear();
  }

  private flush(): void {
    this.queued = false;
    const list = [...this.pending];
    this.pending.clear();
    for (const [from, v] of list) this.run(from === 0 ? 1 : 0, this.enabled ? v : null);
  }

  private run(to: number, v: T | null): void {
    this.applying = true;
    try {
      this.o.apply(to, v);
      this.stats.applied++;
    } finally {
      this.applying = false;
    }
    if (v === null) this.shownOn.delete(to);
    else this.shownOn.add(to);
  }
}
