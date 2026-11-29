// Dauerhafter Speicher der Zeichnungen (Etappe 3) hinter einer schmalen Schnittstelle:
//  1. IndexedDB (Datenbank „ofb-drawings", Objektspeicher `drawings`, Schlüssel id, Index `sym`;
//     Schema-Version + schrittweise Migrationen),
//  2. Fallback localStorage (je Symbol ein Schlüssel), wenn IndexedDB fehlt oder sich nicht öffnen lässt
//     (z. B. privater Modus mancher Browser),
//  3. reiner Speicher (nur bis zum Neuladen), wenn auch localStorage fehlt.
// Jeder gelesene Datensatz wird geprüft (checkDrawing); Löschmarken bleiben gespeichert (späterer
// Server-Abgleich). Getestet in test/drawings-store.test.ts (Speicher-Schnittstelle, Migrationen,
// localStorage-Fallback); IndexedDB selbst im Browser.
import { checkDrawing, newer, type Drawing } from './model.ts';

export type BackendKind = 'indexeddb' | 'localstorage' | 'memory';

export interface DrawingBackend {
  readonly kind: BackendKind;
  /** alle Datensätze eines Symbols (auch Löschmarken) */
  load(sym: string): Promise<Drawing[]>;
  /** alle Datensätze aller Symbole */
  loadAll(): Promise<Drawing[]>;
  /** Datensätze schreiben (je id nur, wenn neuer als der gespeicherte) */
  put(items: readonly Drawing[]): Promise<void>;
  /** Datensätze entfernen (Verdichten alter Löschmarken); nur genau diese Stände */
  remove?(items: readonly Drawing[]): Promise<void>;
  /**
   * Rohdatensätze, die diese App nicht versteht (z. B. Fassung 3 einer neueren App), unverändert
   * ablegen – nur, wenn es die id dort noch nicht gibt (Übernahme aus dem localStorage-Fallback).
   */
  putRaw?(rows: readonly RawRow[]): Promise<void>;
  /**
   * Der Speicher wurde während der Sitzung neu angelegt (IndexedDB gelöscht, z. B. „Website-Daten
   * löschen" bei offener Seite): der Store schreibt dann seinen ganzen Stand neu (vom Store gesetzt).
   */
  onRecreated?: (() => void) | null;
}

// ------------------------------------------------------------------ reiner Speicher

export class MemoryBackend implements DrawingBackend {
  readonly kind: BackendKind = 'memory';
  private readonly rows = new Map<string, Drawing>();
  async load(sym: string): Promise<Drawing[]> {
    return [...this.rows.values()].filter((d) => d.sym === sym).map(clone);
  }
  async loadAll(): Promise<Drawing[]> {
    return [...this.rows.values()].map(clone);
  }
  async put(items: readonly Drawing[]): Promise<void> {
    for (const d of items) if (newer(this.rows.get(d.id), d)) this.rows.set(d.id, clone(d));
  }
  async remove(items: readonly Drawing[]): Promise<void> {
    for (const d of items) if (this.rows.get(d.id)?.updated === d.updated) this.rows.delete(d.id);
  }
  /** unbekannte Rohdatensätze (nur ablegen, nie lesen) */
  readonly raw = new Map<string, RawRow>();
  async putRaw(rows: readonly RawRow[]): Promise<void> {
    for (const r of rows)
      if (!this.rows.has(r.id) && !this.raw.has(r.id)) this.raw.set(r.id, structuredClone(r));
  }
}

const clone = (d: Drawing): Drawing => structuredClone(d);

// ------------------------------------------------------------------ localStorage

export const LS_PREFIX = 'ofb.drawings.v1.';

type KV = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>;

/** Rohdatensatz, den diese Fassung nicht versteht (wird nur durchgereicht, nie gelöscht) */
export type RawRow = Record<string, unknown> & { id: string };

export class LocalStorageBackend implements DrawingBackend {
  readonly kind: BackendKind = 'localstorage';
  private readonly ls: KV;
  constructor(ls: KV) {
    this.ls = ls;
  }

  /**
   * Schlüssel eines Symbols lesen: gültige Datensätze und – roh, unverändert – alle übrigen Einträge
   * mit id (neuere Fassung, kaputt). Letztere werden beim Zurückschreiben immer mitgeschrieben.
   */
  private readBoth(sym: string): { known: Drawing[]; unknown: RawRow[] } {
    const raw = this.ls.getItem(LS_PREFIX + sym);
    if (!raw) return { known: [], unknown: [] };
    try {
      const arr: unknown = JSON.parse(raw);
      if (!Array.isArray(arr)) return { known: [], unknown: [] };
      const known: Drawing[] = [];
      const unknown: RawRow[] = [];
      for (const r of arr) {
        const d = checkDrawing(r);
        if (d && d.sym === sym) known.push(d);
        else if (typeof r === 'object' && r !== null && typeof (r as RawRow).id === 'string')
          unknown.push(r as RawRow);
      }
      return { known, unknown };
    } catch {
      return { known: [], unknown: [] };
    }
  }

  private read(sym: string): Drawing[] {
    return this.readBoth(sym).known;
  }

  /** Gültige und unbekannte Einträge zurückschreiben (unbekannte nie verlieren). */
  private writeBoth(sym: string, known: readonly Drawing[], unknown: readonly RawRow[]): void {
    const ids = new Set(known.map((d) => d.id));
    const rows = [...known, ...unknown.filter((r) => !ids.has(r.id))];
    if (rows.length) this.ls.setItem(LS_PREFIX + sym, JSON.stringify(rows));
    else this.ls.removeItem(LS_PREFIX + sym);
  }

  /** alle unbekannten Rohdatensätze je Symbol-Schlüssel */
  unknownAll(): { sym: string; rows: RawRow[] }[] {
    const out: { sym: string; rows: RawRow[] }[] = [];
    for (let i = 0; i < this.ls.length; i++) {
      const k = this.ls.key(i);
      if (!k?.startsWith(LS_PREFIX)) continue;
      const sym = k.slice(LS_PREFIX.length);
      const rows = this.readBoth(sym).unknown;
      if (rows.length) out.push({ sym, rows });
    }
    return out;
  }

  /** genau diese unbekannten Rohdatensätze (gleicher Inhalt) entfernen – nach bestätigter Übernahme */
  removeUnknown(sym: string, rows: readonly RawRow[]): void {
    const gone = new Set(rows.map((r) => JSON.stringify(r)));
    const { known, unknown } = this.readBoth(sym);
    this.writeBoth(
      sym,
      known,
      unknown.filter((r) => !gone.has(JSON.stringify(r))),
    );
  }
  async load(sym: string): Promise<Drawing[]> {
    return this.read(sym);
  }
  async loadAll(): Promise<Drawing[]> {
    const out: Drawing[] = [];
    for (let i = 0; i < this.ls.length; i++) {
      const k = this.ls.key(i);
      if (k?.startsWith(LS_PREFIX)) out.push(...this.read(k.slice(LS_PREFIX.length)));
    }
    return out;
  }
  async put(items: readonly Drawing[]): Promise<void> {
    const bySym = new Map<string, Drawing[]>();
    for (const d of items) {
      const l = bySym.get(d.sym) ?? [];
      l.push(d);
      bySym.set(d.sym, l);
    }
    for (const [sym, list] of bySym) {
      const { known, unknown } = this.readBoth(sym);
      const m = new Map(known.map((d) => [d.id, d]));
      // nur Neueres schreiben (ein anderer Tab kann inzwischen einen neueren Stand gespeichert haben)
      for (const d of list) if (newer(m.get(d.id), d)) m.set(d.id, d);
      // wirft bei vollem Speicher: der Store meldet es sichtbar; unbekannte Einträge bleiben
      this.writeBoth(sym, [...m.values()], unknown);
    }
  }
  /** Nur genau diese Stände entfernen (ein inzwischen neuerer Stand bleibt); leere Schlüssel weg. */
  async remove(items: readonly Drawing[]): Promise<void> {
    const bySym = new Map<string, Map<string, number>>();
    for (const d of items) {
      const m = bySym.get(d.sym) ?? new Map<string, number>();
      m.set(d.id, d.updated);
      bySym.set(d.sym, m);
    }
    for (const [sym, gone] of bySym) {
      const { known, unknown } = this.readBoth(sym);
      this.writeBoth(
        sym,
        known.filter((d) => gone.get(d.id) !== d.updated),
        unknown,
      );
    }
  }
}

// ------------------------------------------------------------------ IndexedDB

export const IDB_NAME = 'ofb-drawings';
export const IDB_STORE = 'drawings';
/** Schema-Version der Datenbank = Anzahl der Migrationen */
export const IDB_VERSION = 1;

/** Was eine Migration vom Upgrade-Ereignis braucht (in Tests ersetzbar). */
export interface UpgradeDb {
  objectStoreNames: { contains(name: string): boolean };
  createObjectStore(
    name: string,
    o: { keyPath: string },
  ): { createIndex(n: string, k: string): unknown };
}

/** Migrationen: MIGRATIONS[i] hebt das Schema von Version i auf i + 1. */
export const MIGRATIONS: ((db: UpgradeDb) => void)[] = [
  // 0 → 1: Objektspeicher mit Index nach Symbol
  (db) => {
    if (db.objectStoreNames.contains(IDB_STORE)) return;
    const s = db.createObjectStore(IDB_STORE, { keyPath: 'id' });
    s.createIndex('sym', 'sym');
  },
];

/** Alle Migrationen von oldVersion bis newVersion der Reihe nach (onupgradeneeded). */
export function runMigrations(db: UpgradeDb, oldVersion: number, newVersion: number): number {
  let n = 0;
  for (let v = oldVersion; v < newVersion; v++) {
    const m = MIGRATIONS[v];
    if (!m) throw new Error(`keine Migration ${v} → ${v + 1}`);
    m(db);
    n++;
  }
  return n;
}

const req = <T>(r: IDBRequest<T>): Promise<T> =>
  new Promise((res, rej) => {
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error ?? new Error('IndexedDB-Fehler'));
  });

export class IdbBackend implements DrawingBackend {
  readonly kind: BackendKind = 'indexeddb';
  private db: IDBDatabase | null;
  private readonly factory: IDBFactory | null;
  /** localStorage-Fallback (früherer Sitzungen): beim Verdichten mit bereinigt */
  private readonly fallback: KV | null;
  /** Neuverbindungen (Messung/Tests) */
  reconnects = 0;
  onRecreated: (() => void) | null = null;
  constructor(db: IDBDatabase, factory: IDBFactory | null = null, fallback: KV | null = null) {
    this.db = db;
    this.factory = factory;
    this.fallback = fallback;
    this.watch(db);
  }

  /** Verbindung schließt (neuere App-Fassung hebt das Schema, DB gelöscht): beim nächsten Zugriff neu */
  private watch(db: IDBDatabase): void {
    db.onversionchange = () => {
      db.close();
      if (this.db === db) this.db = null;
    };
    db.onclose = () => {
      if (this.db === db) this.db = null;
    };
  }

  static async open(
    factory: IDBFactory,
    timeoutMs = 3000,
    fallback: KV | null = null,
  ): Promise<IdbBackend> {
    return new IdbBackend((await openDb(factory, timeoutMs)).db, factory, fallback);
  }

  /** Verbindung (bei Bedarf einmal neu geöffnet) */
  private async conn(): Promise<IDBDatabase> {
    if (this.db) return this.db;
    if (!this.factory) throw new Error('IndexedDB-Verbindung geschlossen');
    const { db, created } = await openDb(this.factory, 3000);
    this.reconnects++;
    this.db = db;
    this.watch(db);
    // Datenbank inzwischen gelöscht (beim Neuöffnen frisch angelegt, oldVersion 0): der Store schreibt
    // seinen ganzen Stand neu – sonst stünden nur noch die Änderungen ab jetzt darin
    if (created) queueMicrotask(() => this.onRecreated?.());
    return db;
  }

  /** Vorgang ausführen; schlägt er an einer geschlossenen Verbindung fehl, einmal neu verbinden. */
  private async run<T>(f: (db: IDBDatabase) => Promise<T>): Promise<T> {
    const db = await this.conn();
    try {
      return await f(db);
    } catch (e) {
      const closed = e instanceof DOMException && e.name === 'InvalidStateError';
      if (!closed || !this.factory) throw e;
      if (this.db === db) this.db = null;
      return f(await this.conn());
    }
  }

  async load(sym: string): Promise<Drawing[]> {
    const rows = await this.run((db) =>
      req(db.transaction(IDB_STORE, 'readonly').objectStore(IDB_STORE).index('sym').getAll(sym)),
    );
    return rows.map(checkDrawing).filter((d): d is Drawing => d !== null && d.sym === sym);
  }
  async loadAll(): Promise<Drawing[]> {
    const rows = await this.run((db) =>
      req(db.transaction(IDB_STORE, 'readonly').objectStore(IDB_STORE).getAll()),
    );
    return rows.map(checkDrawing).filter((d): d is Drawing => d !== null);
  }
  put(items: readonly Drawing[]): Promise<void> {
    if (items.length === 0) return Promise.resolve();
    // je id nur Neueres schreiben (lesen und schreiben in derselben Transaktion: kein anderer Tab
    // dazwischen)
    return this.run((db) =>
      tx(db, (s) => {
        for (const d of items) {
          const g = s.get(d.id);
          g.onsuccess = () => {
            const cur = g.result === undefined ? undefined : (checkDrawing(g.result) ?? undefined);
            if (newer(cur, d)) s.put(structuredClone(d));
          };
        }
      }),
    );
  }
  /** Unbekannte Rohdatensätze ablegen, nur wenn die id noch fehlt (nichts überschreiben). */
  putRaw(rows: readonly RawRow[]): Promise<void> {
    if (rows.length === 0) return Promise.resolve();
    return this.run((db) =>
      tx(db, (s) => {
        for (const r of rows) {
          const g = s.get(r.id);
          g.onsuccess = () => {
            if (g.result === undefined) s.put(structuredClone(r));
          };
        }
      }),
    );
  }

  async remove(items: readonly Drawing[]): Promise<void> {
    if (items.length === 0) return;
    await this.run((db) =>
      tx(db, (s) => {
        for (const d of items) {
          const g = s.get(d.id);
          g.onsuccess = () => {
            if ((g.result as Drawing | undefined)?.updated === d.updated) s.delete(d.id);
          };
        }
      }),
    );
    // ein älterer Stand derselben id im localStorage-Fallback würde beim nächsten Start übernommen
    // (adoptLocalStorage) und die verdichtete – gelöschte – Zeichnung wiederbeleben
    if (this.fallback) purgeOlder(this.fallback, items);
  }
}

/**
 * Aus dem localStorage-Fallback alle Stände dieser ids entfernen, die nicht neuer sind als der
 * angegebene (verdichtete Löschmarken). Ein neuerer Stand (spätere Änderung in einem Tab ohne IndexedDB)
 * bleibt. Fehler (Speicher gesperrt) werden ignoriert: dann bleibt es beim bisherigen Verhalten.
 */
export function purgeOlder(ls: KV, items: readonly Drawing[]): void {
  try {
    const bySym = new Map<string, Map<string, number>>();
    for (const d of items) {
      const m = bySym.get(d.sym) ?? new Map<string, number>();
      m.set(d.id, d.updated);
      bySym.set(d.sym, m);
    }
    for (const [sym, gone] of bySym) {
      const raw = ls.getItem(LS_PREFIX + sym);
      if (raw === null) continue;
      // roh filtern: Datensätze, die diese Fassung nicht versteht (neuere App, kaputt), bleiben stehen
      const all: unknown = JSON.parse(raw);
      if (!Array.isArray(all)) continue;
      const rest = all.filter((d: unknown) => {
        const r = d as { id?: unknown; updated?: unknown } | null;
        const u = typeof r?.id === 'string' ? gone.get(r.id) : undefined;
        return u === undefined || typeof r?.updated !== 'number' || r.updated > u;
      });
      if (rest.length === all.length) continue;
      if (rest.length) ls.setItem(LS_PREFIX + sym, JSON.stringify(rest));
      else ls.removeItem(LS_PREFIX + sym);
    }
  } catch {
    // ohne Zugriff auf den localStorage nichts bereinigen
  }
}

/** Schreib-Transaktion; erfüllt sich erst, wenn sie bestätigt ist (oncomplete). */
function tx(db: IDBDatabase, f: (s: IDBObjectStore) => void): Promise<void> {
  return new Promise((res, rej) => {
    const t = db.transaction(IDB_STORE, 'readwrite');
    f(t.objectStore(IDB_STORE));
    t.oncomplete = () => res();
    t.onerror = () => rej(t.error ?? new Error('Schreiben fehlgeschlagen'));
    t.onabort = () => rej(t.error ?? new Error('Schreiben abgebrochen'));
  });
}

/** Datenbank öffnen (Migrationen im Upgrade), mit Frist; created = frisch angelegt (oldVersion 0). */
function openDb(
  factory: IDBFactory,
  timeoutMs: number,
): Promise<{ db: IDBDatabase; created: boolean }> {
  return new Promise((res, rej) => {
    let done = false;
    let created = false;
    const timer = setTimeout(() => {
      done = true;
      rej(new Error('IndexedDB antwortet nicht'));
    }, timeoutMs);
    let r: IDBOpenDBRequest;
    try {
      r = factory.open(IDB_NAME, IDB_VERSION);
    } catch (e) {
      clearTimeout(timer);
      rej(e instanceof Error ? e : new Error(String(e)));
      return;
    }
    r.onupgradeneeded = (e) => {
      if (e.oldVersion === 0) created = true;
      runMigrations(r.result as unknown as UpgradeDb, e.oldVersion, e.newVersion ?? IDB_VERSION);
    };
    r.onsuccess = () => {
      clearTimeout(timer);
      if (done) {
        r.result.close();
        return;
      }
      res({ db: r.result, created });
    };
    r.onerror = () => {
      clearTimeout(timer);
      rej(r.error ?? new Error('IndexedDB nicht verfügbar'));
    };
    r.onblocked = () => {
      // wartet auf andere Tabs; die Frist oben greift
    };
  });
}

// ------------------------------------------------------------------ Auswahl

function usableLocalStorage(): KV | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const k = `${LS_PREFIX}__probe`;
    localStorage.setItem(k, '1');
    localStorage.removeItem(k);
    return localStorage;
  } catch {
    return null;
  }
}

/** Bester verfügbarer Speicher: IndexedDB, sonst localStorage, sonst reiner Speicher. */
export async function openBackend(
  env: { indexedDB?: IDBFactory | null; localStorage?: KV | null } = {},
): Promise<DrawingBackend> {
  const idb =
    env.indexedDB !== undefined
      ? env.indexedDB
      : typeof indexedDB === 'undefined'
        ? null
        : indexedDB;
  const ls = env.localStorage !== undefined ? env.localStorage : usableLocalStorage();
  if (idb) {
    let db: IdbBackend | null = null;
    try {
      db = await IdbBackend.open(idb, 3000, ls);
    } catch {
      // weiter mit localStorage
    }
    if (db) {
      // Zeichnungen aus einer früheren Sitzung ohne IndexedDB (Fallback) übernehmen: je id das neuere
      if (ls) await adoptLocalStorage(ls, db);
      return db;
    }
  }
  if (ls) return new LocalStorageBackend(ls);
  return new MemoryBackend();
}

/**
 * localStorage-Bestand (Fallback einer früheren Sitzung) in IndexedDB übernehmen; je id gewinnt das
 * neuere `updated`. Erst nach bestätigtem Schreiben werden genau die übernommenen Stände aus dem
 * localStorage entfernt (schreibt ein anderer Tab inzwischen dorthin, bleibt dessen Stand erhalten).
 * Fehler lassen den Bestand stehen (nächster Versuch beim nächsten Start).
 */
export async function adoptLocalStorage(ls: KV, db: DrawingBackend): Promise<number> {
  let found = false;
  for (let i = 0; i < ls.length; i++) if (ls.key(i)?.startsWith(LS_PREFIX)) found = true;
  if (!found) return 0;
  const src = new LocalStorageBackend(ls);
  try {
    const items = await src.loadAll();
    await db.put(items);
    await src.remove(items);
    // Einträge, die diese Fassung nicht versteht (z. B. einer neueren App): roh mitnehmen, erst nach
    // bestätigter Übernahme aus dem localStorage entfernen; ohne putRaw bleiben sie im localStorage
    if (db.putRaw)
      for (const { sym, rows } of src.unknownAll()) {
        await db.putRaw(rows);
        src.removeUnknown(sym, rows);
      }
    return items.length;
  } catch {
    return 0;
  }
}
