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
  /** Datensätze schreiben (ersetzen je id) */
  put(items: readonly Drawing[]): Promise<void>;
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
    for (const d of items) this.rows.set(d.id, clone(d));
  }
}

const clone = (d: Drawing): Drawing => structuredClone(d);

// ------------------------------------------------------------------ localStorage

export const LS_PREFIX = 'ofb.drawings.v1.';

type KV = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>;

export class LocalStorageBackend implements DrawingBackend {
  readonly kind: BackendKind = 'localstorage';
  private readonly ls: KV;
  constructor(ls: KV) {
    this.ls = ls;
  }

  private read(sym: string): Drawing[] {
    const raw = this.ls.getItem(LS_PREFIX + sym);
    if (!raw) return [];
    try {
      const arr: unknown = JSON.parse(raw);
      if (!Array.isArray(arr)) return [];
      return arr.map(checkDrawing).filter((d): d is Drawing => d !== null && d.sym === sym);
    } catch {
      return [];
    }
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
      const m = new Map(this.read(sym).map((d) => [d.id, d]));
      // nur Neueres schreiben (ein anderer Tab kann inzwischen einen neueren Stand gespeichert haben)
      for (const d of list) if (newer(m.get(d.id), d)) m.set(d.id, d);
      // wirft bei vollem Speicher: der Store meldet es sichtbar
      this.ls.setItem(LS_PREFIX + sym, JSON.stringify([...m.values()]));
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
  private readonly db: IDBDatabase;
  constructor(db: IDBDatabase) {
    this.db = db;
  }

  static open(factory: IDBFactory, timeoutMs = 3000): Promise<IdbBackend> {
    return new Promise((res, rej) => {
      let done = false;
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
        runMigrations(r.result as unknown as UpgradeDb, e.oldVersion, e.newVersion ?? IDB_VERSION);
      };
      r.onsuccess = () => {
        clearTimeout(timer);
        const db = r.result;
        if (done) {
          db.close();
          return;
        }
        // eine neuere Fassung der App in einem anderen Tab will das Schema heben: Platz machen
        db.onversionchange = () => db.close();
        res(new IdbBackend(db));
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

  private store(mode: IDBTransactionMode): IDBObjectStore {
    return this.db.transaction(IDB_STORE, mode).objectStore(IDB_STORE);
  }
  async load(sym: string): Promise<Drawing[]> {
    const rows = await req(this.store('readonly').index('sym').getAll(sym));
    return rows.map(checkDrawing).filter((d): d is Drawing => d !== null && d.sym === sym);
  }
  async loadAll(): Promise<Drawing[]> {
    const rows = await req(this.store('readonly').getAll());
    return rows.map(checkDrawing).filter((d): d is Drawing => d !== null);
  }
  put(items: readonly Drawing[]): Promise<void> {
    if (items.length === 0) return Promise.resolve();
    return new Promise((res, rej) => {
      const tx = this.db.transaction(IDB_STORE, 'readwrite');
      const s = tx.objectStore(IDB_STORE);
      // je id nur Neueres schreiben (lesen und schreiben in derselben Transaktion: kein anderer Tab
      // dazwischen)
      for (const d of items) {
        const g = s.get(d.id);
        g.onsuccess = () => {
          const cur = g.result === undefined ? undefined : (checkDrawing(g.result) ?? undefined);
          if (newer(cur, d)) s.put(structuredClone(d));
        };
      }
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error ?? new Error('Schreiben fehlgeschlagen'));
      tx.onabort = () => rej(tx.error ?? new Error('Schreiben abgebrochen'));
    });
  }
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
      db = await IdbBackend.open(idb);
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
 * localStorage-Bestand (Fallback einer früheren Sitzung) in IndexedDB übernehmen und danach dort
 * entfernen; je id gewinnt das neuere `updated`. Fehler lassen den Bestand stehen (nächster Versuch).
 */
export async function adoptLocalStorage(ls: KV, db: DrawingBackend): Promise<number> {
  const keys: string[] = [];
  for (let i = 0; i < ls.length; i++) {
    const k = ls.key(i);
    if (k?.startsWith(LS_PREFIX)) keys.push(k);
  }
  if (keys.length === 0) return 0;
  try {
    const items = await new LocalStorageBackend(ls).loadAll();
    await db.put(items);
    for (const k of keys) ls.removeItem(k);
    return items.length;
  } catch {
    return 0;
  }
}
