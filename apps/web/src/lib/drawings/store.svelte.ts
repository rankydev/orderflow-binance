// Reaktiver Zeichnungs-Store (Etappe 3): hält die Zeichnungen je Symbol im Speicher (eine Instanz für
// die ganze App, damit Panels – später auch ein zweites – dieselben Daten sehen), schreibt sie in den
// dauerhaften Speicher (storage.ts) und gleicht andere Tabs über BroadcastChannel('ofb-drawings') ab.
// Jede Änderung ist ein Befehl im Stapel des Symbols (Undo/Redo, commands.ts).
// Abgleich überall gleich: je id gewinnt das neuere `updated` (Laden, andere Tabs, Import).
// Getestet in test/drawings-store.test.ts.
//
// Reaktiv (Svelte-$state) sind nur der Änderungszähler `rev` und der Speicherzustand; die Datensätze
// selbst liegen bewusst in gewöhnlichen Maps (die Chart-Schicht liest sie je Frame, Komponenten leiten
// über `rev` ab) – daher hier ohne SvelteMap/SvelteSet.
/* eslint-disable svelte/prefer-svelte-reactivity */
import { History, statesFor, type Change } from './commands.ts';
import {
  buildExport,
  checkDrawing,
  newer,
  parseImport,
  revise,
  type Drawing,
  type ImportSkips,
} from './model.ts';
import type { BackendKind, DrawingBackend } from './storage.ts';

export const CHANNEL_NAME = 'ofb-drawings';

/** Was der Store vom BroadcastChannel braucht (in Tests ersetzbar). */
export interface ChannelLike {
  postMessage(m: unknown): void;
  onmessage: ((e: { data: unknown }) => void) | null;
  close(): void;
}

interface PutMsg {
  type: 'put';
  from: string;
  items: unknown[];
}

export interface ImportSummary {
  added: number;
  updated: number;
  unchanged: number;
  skipped: number;
  /** übersprungen nach Grund (unbrauchbar, doppelt, unbekanntes Symbol, id gehört anderem Symbol) */
  skips: ImportSkips & { foreignId: number };
  symbols: string[];
}

/** Ergebnis eines Imports als ein Satz: „n übernommen, m übersprungen (Grund)". */
export function importSummaryText(r: ImportSummary): string {
  const n = r.added + r.updated;
  const why = [
    r.skips.invalid ? `${r.skips.invalid} unbrauchbar` : '',
    r.skips.unknownSymbol ? `${r.skips.unknownSymbol} unbekanntes Symbol` : '',
    r.skips.duplicate ? `${r.skips.duplicate} doppelt` : '',
    r.skips.foreignId ? `${r.skips.foreignId} id eines anderen Symbols` : '',
  ].filter(Boolean);
  return (
    `Import: ${n} übernommen (${r.added} neu, ${r.updated} aktualisiert)` +
    (r.unchanged ? `, ${r.unchanged} unverändert` : '') +
    (r.skipped ? `, ${r.skipped} übersprungen (${why.join(', ')})` : '') +
    (r.symbols.length ? ` · ${r.symbols.join(', ')}` : '')
  );
}

/** Löschmarken älter als diese Frist werden beim Laden verdichtet (entfernt). */
export const TOMBSTONE_TTL_MS = 30 * 86_400_000;
/** Laden fehlgeschlagen: so oft im Abstand von LOAD_RETRY_MS erneut versuchen */
export const LOAD_RETRIES = 3;
export const LOAD_RETRY_MS = 3000;

export class DrawingStore {
  /** Änderungszähler (reaktiv): Komponenten lesen ihn, um bei Änderungen neu abzuleiten */
  rev = $state(0);
  /** genutzter Speicher und letzter Speicherfehler (sichtbar im Menü) */
  backendKind = $state<BackendKind | 'pending'>('pending');
  error = $state('');

  private backend: DrawingBackend | null = null;
  private readonly ready: Promise<void>;
  /** sym → id → Datensatz (auch Löschmarken) */
  private readonly rows = new Map<string, Map<string, Drawing>>();
  /** sym → sichtbare Zeichnungen (ohne Löschmarken, nach created), bis zur nächsten Änderung */
  private readonly lists = new Map<string, Drawing[]>();
  /**
   * sym → laufendes Laden; nach einem Fehler bis zum Wiederholungsversuch der wartende Versuch (kein
   * paralleles Laden, solange der Wiederholungs-Timer läuft)
   */
  private readonly loads = new Map<string, Promise<void>>();
  /** laufende Wiederholungs-Timer und das Auflösen ihrer wartenden Promise (destroy löst sie auf) */
  private readonly retryTimers = new Map<ReturnType<typeof setTimeout>, () => void>();
  private readonly histories = new Map<string, History>();
  private readonly listeners = new Set<(sym: string) => void>();
  private readonly tab = Math.random().toString(36).slice(2);
  private writeChain: Promise<void> = Promise.resolve();

  private readonly channel: ChannelLike | null;
  private readonly now: () => number;

  constructor(
    backend: Promise<DrawingBackend> | DrawingBackend,
    channel: ChannelLike | null = null,
    now: () => number = () => Date.now(),
  ) {
    this.channel = channel;
    this.now = now;
    this.ready = Promise.resolve(backend).then(
      (b) => {
        this.backend = b;
        this.backendKind = b.kind;
        // Speicher während der Sitzung gelöscht und neu angelegt: ganzen Stand neu schreiben
        b.onRecreated = () => this.rewriteAll();
      },
      (e: unknown) => {
        this.error = `Speicher nicht verfügbar: ${e instanceof Error ? e.message : String(e)}`;
      },
    );
    if (channel) channel.onmessage = (e) => this.onMessage(e.data);
  }

  /** Store für den Browser: bester Speicher, Abgleich mit anderen Tabs. */
  static forBrowser(backend: Promise<DrawingBackend>): DrawingStore {
    let ch: ChannelLike | null = null;
    try {
      if (typeof BroadcastChannel !== 'undefined')
        ch = new BroadcastChannel(CHANNEL_NAME) as unknown as ChannelLike;
    } catch {
      ch = null;
    }
    return new DrawingStore(backend, ch);
  }

  destroy(): void {
    this.channel?.close();
    this.listeners.clear();
    for (const [t, done] of this.retryTimers) {
      clearTimeout(t);
      done(); // wer auf das Laden wartet, hängt nach destroy() nicht
    }
    this.retryTimers.clear();
  }

  /**
   * Ganzen Stand im Speicher (alle Symbole, auch Löschmarken) erneut schreiben – nach dem Neuanlegen
   * des dauerhaften Speichers (DB während der Sitzung gelöscht). Je id gilt dort weiter „neuer gewinnt".
   */
  private rewriteAll(): void {
    const all: Drawing[] = [];
    for (const rows of this.rows.values()) all.push(...rows.values());
    if (all.length === 0) return;
    this.rewrites++;
    this.writeChain = this.writeChain
      .then(() => this.backend?.put(all))
      .catch((e: unknown) => {
        this.error = `Speichern fehlgeschlagen: ${e instanceof Error ? e.message : String(e)}`;
      });
  }
  /** Zahl der Neuschreibungen nach neu angelegtem Speicher (Messung/Tests) */
  rewrites = 0;

  /** Rückruf je geändertem Symbol (Chart-Schicht: neu zeichnen). */
  onChange(fn: (sym: string) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  // ---------------------------------------------------------------- Lesen

  /** Zeichnungen eines Symbols laden (einmal; später nur noch Abgleich). */
  ensure(sym: string, attempt = 0): Promise<void> {
    let p = this.loads.get(sym);
    if (!p) {
      p = this.ready.then(async () => {
        if (!this.backend) return;
        try {
          const rows = await this.backend.load(sym);
          this.merge(this.compact(rows), false);
          if (this.error.startsWith('Laden')) this.error = '';
        } catch (e) {
          this.error = `Laden fehlgeschlagen: ${e instanceof Error ? e.message : String(e)}`;
          // später erneut (ein vorübergehender Fehler soll das Symbol nicht bis zum Reload leer lassen);
          // bis dahin bleibt der wartende Versuch eingetragen: ein weiterer ensure() (z. B. Symbol hin
          // und zurück) wartet auf ihn, statt parallel zu laden
          if (attempt < LOAD_RETRIES) {
            const next = new Promise<void>((res) => {
              const t = setTimeout(() => {
                this.retryTimers.delete(t);
                this.loads.delete(sym);
                void this.ensure(sym, attempt + 1).then(res);
              }, LOAD_RETRY_MS);
              this.retryTimers.set(t, res);
            });
            this.loads.set(sym, next);
          } else this.loads.delete(sym);
        }
        this.changed(sym);
      });
      this.loads.set(sym, p);
    }
    return p;
  }

  /**
   * Löschmarken älter als TOMBSTONE_TTL_MS aus dem Speicher entfernen (dauerhaft, falls der Speicher
   * es kann) und nicht übernehmen; alle anderen Datensätze unverändert.
   */
  private compact(rows: Drawing[]): Drawing[] {
    const limit = this.now() - TOMBSTONE_TTL_MS;
    const old = rows.filter((d) => d.deleted && d.updated < limit);
    if (old.length === 0) return rows;
    const ids = new Set(old.map((d) => d.id));
    void this.backend?.remove?.(old).catch(() => {});
    return rows.filter((d) => !ids.has(d.id));
  }

  /** Sichtbare Zeichnungen des Symbols (ohne Löschmarken), in Zeichenreihenfolge. */
  list(sym: string): readonly Drawing[] {
    let l = this.lists.get(sym);
    if (!l) {
      l = [...(this.rows.get(sym)?.values() ?? [])]
        .filter((d) => !d.deleted)
        .sort((a, b) => a.created - b.created || (a.id < b.id ? -1 : 1));
      this.lists.set(sym, l);
    }
    return l;
  }

  get(sym: string, id: string): Drawing | undefined {
    const d = this.rows.get(sym)?.get(id);
    return d && !d.deleted ? d : undefined;
  }

  history(sym: string): History {
    let h = this.histories.get(sym);
    if (!h) {
      h = new History();
      this.histories.set(sym, h);
    }
    return h;
  }

  // ---------------------------------------------------------------- Ändern (jeweils ein Befehl)

  /** Neue Zeichnung */
  add(d: Drawing, label = 'Zeichnen'): void {
    this.commit(d.sym, label, [{ before: null, after: d }]);
  }

  /** Neue Stände bestehender Zeichnungen (Verschieben, Griff, Stil, Schloss) als ein Schritt. */
  replace(sym: string, next: readonly Drawing[], label: string): void {
    const ch: Change[] = [];
    for (const n of next) {
      const cur = this.get(sym, n.id);
      if (!cur) continue;
      ch.push({ before: cur, after: revise(n, {}, this.now()) });
    }
    this.commit(sym, label, ch);
  }

  /** Stil/Schloss einer Zeichnung ändern */
  patch(
    sym: string,
    id: string,
    patch: Partial<Pick<Drawing, 'style' | 'locked'>>,
    label: string,
  ): void {
    const cur = this.get(sym, id);
    if (!cur) return;
    this.commit(sym, label, [{ before: cur, after: revise(cur, patch, this.now()) }]);
  }

  remove(sym: string, ids: readonly string[], label = 'Löschen'): number {
    const ch: Change[] = [];
    for (const id of ids) {
      const cur = this.get(sym, id);
      if (cur) ch.push({ before: cur, after: revise(cur, { deleted: true }, this.now()) });
    }
    this.commit(sym, label, ch);
    return ch.length;
  }

  /** Alle Zeichnungen des Symbols löschen (ein Schritt, rückgängig machbar). */
  clearSymbol(sym: string): number {
    return this.remove(
      sym,
      this.list(sym).map((d) => d.id),
      'Alle löschen',
    );
  }

  undo(sym: string): boolean {
    const c = this.history(sym).takeUndo();
    if (!c) return false;
    this.write(
      sym,
      statesFor(c, 'undo', (id) => this.rows.get(sym)?.get(id), this.now()),
    );
    return true;
  }

  redo(sym: string): boolean {
    const c = this.history(sym).takeRedo();
    if (!c) return false;
    this.write(
      sym,
      statesFor(c, 'redo', (id) => this.rows.get(sym)?.get(id), this.now()),
    );
    return true;
  }

  // ---------------------------------------------------------------- Datei

  /** Alle Zeichnungen aller Symbole als Datei-Text (ohne Löschmarken). */
  async exportAll(): Promise<{ text: string; count: number }> {
    await this.ready;
    let all: Drawing[] = [];
    try {
      all = (await this.backend?.loadAll()) ?? [];
    } catch (e) {
      this.error = `Lesen fehlgeschlagen: ${e instanceof Error ? e.message : String(e)}`;
    }
    // Speicher und aktueller Stand im Speicher zusammenführen (je id das neuere)
    const m = new Map<string, Drawing>();
    for (const d of all) if (newer(m.get(d.id), d)) m.set(d.id, d);
    for (const rows of this.rows.values())
      for (const d of rows.values()) if (newer(m.get(d.id), d)) m.set(d.id, d);
    const items = [...m.values()].filter((d) => !d.deleted);
    return { text: buildExport(items, this.now()), count: items.length };
  }

  /**
   * Datei-Text importieren: je id gewinnt das neuere `updated` (hier Gelöschtes wird wiederhergestellt);
   * je Symbol ein Undo-Schritt; nur Symbole aus `known` (falls gegeben). Kaputte oder fremde Dateien →
   * Fehlertext, nichts geändert.
   */
  async importText(
    text: string,
    known?: ReadonlySet<string>,
  ): Promise<ImportSummary | { error: string }> {
    const r = parseImport(text, known);
    if (!r.ok) return { error: r.error };
    const sum: ImportSummary = {
      added: 0,
      updated: 0,
      unchanged: 0,
      skipped: r.skipped,
      skips: { ...r.skips, foreignId: 0 },
      symbols: [],
    };
    // ids sind über alle Symbole eindeutig (IndexedDB-Schlüssel): eine id, die hier schon zu einem
    // anderen Symbol gehört, wird nicht übernommen (sie ersetzte sonst jene Zeichnung)
    const owner = await this.idOwners();
    const bySym = new Map<string, Drawing[]>();
    for (const d of r.items) {
      const o = owner.get(d.id);
      if (o !== undefined && o !== d.sym) {
        sum.skipped++;
        sum.skips.foreignId++;
        continue;
      }
      bySym.set(d.sym, [...(bySym.get(d.sym) ?? []), d]);
    }
    for (const [sym, items] of bySym) {
      await this.ensure(sym);
      const ch: Change[] = [];
      for (const d of items) {
        const cur = this.rows.get(sym)?.get(d.id);
        // Ausnahme von „neuer gewinnt": eine hier gelöschte Zeichnung (Löschmarke) stellt der Import
        // wieder her (Sicherung zurückspielen, z. B. Export → alle löschen → Import), mit neuem Stand
        if (cur?.deleted) {
          sum.added++;
          ch.push({ before: null, after: revise(d, {}, this.now()) });
          continue;
        }
        if (!newer(cur, d)) {
          sum.unchanged++;
          continue;
        }
        if (!cur) sum.added++;
        else sum.updated++;
        ch.push({ before: cur ?? null, after: d });
      }
      if (ch.length) {
        sum.symbols.push(sym);
        this.commit(sym, 'Import', ch);
      }
    }
    return sum;
  }

  // ---------------------------------------------------------------- intern

  /** id → Symbol aller bekannten Datensätze (Speicher und dauerhafter Speicher). */
  private async idOwners(): Promise<Map<string, string>> {
    const m = new Map<string, string>();
    await this.ready;
    try {
      for (const d of (await this.backend?.loadAll()) ?? []) m.set(d.id, d.sym);
    } catch {
      // ohne Lesen: nur der Speicher
    }
    for (const [sym, rows] of this.rows) for (const id of rows.keys()) m.set(id, sym);
    return m;
  }

  private commit(sym: string, label: string, ch: Change[]): void {
    if (ch.length === 0) return;
    const after = ch.map((c) => {
      const a = c.after!;
      // ein neuer Stand muss den aktuellen schlagen (gleiche Millisekunde, Uhr zurückgestellt)
      const cur = this.rows.get(sym)?.get(a.id);
      return cur && !newer(cur, a) ? revise(a, {}, this.now()) : a;
    });
    // der Befehl merkt sich die tatsächlich geschriebenen Stände
    this.history(sym).push({
      label,
      changes: ch.map((c, i) => ({ before: c.before, after: after[i]! })),
    });
    this.write(sym, after);
  }

  /** Stände übernehmen, speichern und an andere Tabs senden. */
  private write(sym: string, items: Drawing[]): void {
    if (items.length === 0) return;
    this.merge(items, true);
    this.changed(sym);
    this.channel?.postMessage({ type: 'put', from: this.tab, items } satisfies PutMsg);
    this.writeChain = this.writeChain
      .then(() => this.ready)
      .then(() => this.backend?.put(items))
      .then(
        () => {
          if (this.error.startsWith('Speichern')) this.error = '';
        },
        (e: unknown) => {
          this.error = `Speichern fehlgeschlagen: ${e instanceof Error ? e.message : String(e)}`;
        },
      );
  }

  /** Warten, bis alle Schreibvorgänge durch sind (Tests, Export). */
  flush(): Promise<void> {
    return this.writeChain;
  }

  /** Datensätze übernehmen, wenn neuer (force: eigene Änderung, immer). Liefert die geänderten ids. */
  private merge(items: readonly Drawing[], force: boolean): Set<string> {
    const changed = new Set<string>();
    for (const d of items) {
      let m = this.rows.get(d.sym);
      if (!m) {
        m = new Map();
        this.rows.set(d.sym, m);
      }
      if (force || newer(m.get(d.id), d)) {
        m.set(d.id, d);
        this.lists.delete(d.sym);
        changed.add(d.id);
      }
    }
    return changed;
  }

  private onMessage(data: unknown): void {
    if (typeof data !== 'object' || data === null) return;
    const m = data as Partial<PutMsg>;
    if (m.type !== 'put' || m.from === this.tab || !Array.isArray(m.items)) return;
    const items = m.items.map(checkDrawing).filter((d): d is Drawing => d !== null);
    const ids = this.merge(items, false);
    if (ids.size === 0) return;
    const syms = new Set(items.filter((d) => ids.has(d.id)).map((d) => d.sym));
    for (const s of syms) {
      this.histories.get(s)?.forget(ids);
      this.changed(s);
    }
  }

  private changed(sym: string): void {
    this.rev++;
    for (const f of this.listeners) f(sym);
  }
}
