// Befehlsstapel je Symbol (Undo/Redo) für alle Operationen an Zeichnungen: anlegen, verschieben, Griff
// ziehen, Stil, Schloss, löschen, alles löschen, Import. Jede Operation ist eine Liste von Änderungen
// (vorher → nachher, null = gab es nicht); Undo schreibt die Vorher-, Redo die Nachher-Stände – stets
// mit neuem `updated`, damit sie im Abgleich (andere Tabs, Import, später Server) gewinnen.
// Getestet in test/drawings-store.test.ts.
import { revise, type Drawing } from './model.ts';

export interface Change {
  before: Drawing | null;
  after: Drawing | null;
}

export interface Command {
  label: string;
  changes: Change[];
}

/** Höchstzahl gemerkter Schritte je Symbol */
export const HISTORY_LIMIT = 200;

export class History {
  private undoStack: Command[] = [];
  private redoStack: Command[] = [];

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }
  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }
  /** Beschriftung des nächsten Undo/Redo-Schritts (Tooltip) */
  get undoLabel(): string {
    return this.undoStack.at(-1)?.label ?? '';
  }
  get redoLabel(): string {
    return this.redoStack.at(-1)?.label ?? '';
  }

  push(c: Command): void {
    if (c.changes.length === 0) return;
    this.undoStack.push(c);
    if (this.undoStack.length > HISTORY_LIMIT) this.undoStack.shift();
    this.redoStack = [];
  }

  /** Nächster Undo-Schritt (vom Stapel genommen) oder null. */
  takeUndo(): Command | null {
    const c = this.undoStack.pop() ?? null;
    if (c) this.redoStack.push(c);
    return c;
  }

  takeRedo(): Command | null {
    const c = this.redoStack.pop() ?? null;
    if (c) this.undoStack.push(c);
    return c;
  }

  /**
   * Schritte vergessen, die eine dieser Zeichnungen betreffen (sie wurde anderswo geändert, z. B. in
   * einem anderen Tab): ein Undo würde sonst die fremde Änderung stumm überschreiben.
   */
  forget(ids: ReadonlySet<string>): void {
    const touches = (c: Command) => c.changes.some((x) => ids.has((x.after ?? x.before)!.id));
    this.undoStack = this.undoStack.filter((c) => !touches(c));
    this.redoStack = this.redoStack.filter((c) => !touches(c));
  }

  clear(): void {
    this.undoStack = [];
    this.redoStack = [];
  }
}

/**
 * Stände, die ein Schritt in Richtung `dir` schreibt. `current` liefert den aktuellen Stand (für die
 * Löschmarke und ein monotones `updated`). Was es vorher nicht gab, bekommt eine Löschmarke.
 */
export function statesFor(
  c: Command,
  dir: 'undo' | 'redo',
  current: (id: string) => Drawing | undefined,
  now: number,
): Drawing[] {
  const out: Drawing[] = [];
  for (const ch of c.changes) {
    const target = dir === 'undo' ? ch.before : ch.after;
    const other = (dir === 'undo' ? ch.after : ch.before)!;
    const id = (target ?? other).id;
    const cur = current(id);
    const base = cur ?? target ?? other;
    if (target) out.push(revise({ ...target, updated: base.updated }, {}, now));
    else out.push(revise({ ...other, updated: base.updated }, { deleted: true }, now));
  }
  return out;
}
