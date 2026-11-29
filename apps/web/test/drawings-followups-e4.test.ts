// Review-Nachträge zu Etappe 3 (vor Etappe 4): Tastatur (Autorepeat, Caps Lock), Speicher neu angelegt,
// Verdichten ohne Wiederbelebung über den localStorage-Fallback, kein paralleles Laden beim Wiederholen.
import { describe, expect, it, vi } from 'vitest';
import { drawKeyAction, type DrawKeyInput } from '../src/lib/drawings/keys.ts';
import { defaultStyle, makeDrawing, type Drawing } from '../src/lib/drawings/model.ts';
import {
  adoptLocalStorage,
  LocalStorageBackend,
  LS_PREFIX,
  MemoryBackend,
  purgeOlder,
  type DrawingBackend,
} from '../src/lib/drawings/storage.ts';
import { DrawingStore, LOAD_RETRY_MS, TOMBSTONE_TTL_MS } from '../src/lib/drawings/store.svelte.ts';

const NOW = 1_795_000_000_000;
let n = 0;
const id = () => `00000000-0000-4000-9000-${String(++n).padStart(12, '0')}`;
const hline = (sym = 'BTCUSDT', at = NOW) =>
  makeDrawing(sym, 'hline', [{ t: NOW - 60_000, p: 5_900_000 }], defaultStyle('hline'), at, id());

class FakeLS {
  m = new Map<string, string>();
  get length() {
    return this.m.size;
  }
  key(i: number) {
    return [...this.m.keys()][i] ?? null;
  }
  getItem(k: string) {
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.m.set(k, v);
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
}

const key = (o: Partial<DrawKeyInput>): DrawKeyInput => ({
  key: 'h',
  code: 'KeyH',
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  targetTag: 'DIV',
  editable: false,
  inMenu: false,
  chartFocus: true,
  ...o,
});

describe('Tastatur: Autorepeat und Caps Lock', () => {
  it('gehaltene Taste schaltet das Werkzeug nicht im Takt um; Löschen/Magnet ebenso nicht', () => {
    expect(drawKeyAction(key({}))).toEqual({ kind: 'tool', tool: 'hline' });
    expect(drawKeyAction(key({ repeat: true }))).toBeNull();
    expect(drawKeyAction(key({ key: 'Delete', code: 'Delete', repeat: true }))).toBeNull();
    expect(drawKeyAction(key({ key: 'm', code: 'KeyM', repeat: true }))).toBeNull();
    // Rückgängig darf beim Halten wiederholen (wie in Editoren)
    expect(drawKeyAction(key({ key: 'z', code: 'KeyZ', ctrlKey: true, repeat: true }))).toEqual({
      kind: 'undo',
    });
  });
  it('Caps Lock: Großbuchstabe ohne Umschalt wie Kleinbuchstabe; mit Umschalt bleibt der Strahl', () => {
    expect(drawKeyAction(key({ key: 'H', capsLock: true }))).toEqual({
      kind: 'tool',
      tool: 'hline',
    });
    expect(drawKeyAction(key({ key: 'T', code: 'KeyT', capsLock: true }))).toEqual({
      kind: 'tool',
      tool: 'trend',
    });
    // Caps Lock + Umschalt liefert „t" – das ist weiter Umschalt+T = Strahl
    expect(drawKeyAction(key({ key: 't', code: 'KeyT', shiftKey: true, capsLock: true }))).toEqual({
      kind: 'tool',
      tool: 'ray',
    });
    // macOS: Caps Lock + Umschalt liefert weiter „T" – ebenfalls der Strahl
    expect(drawKeyAction(key({ key: 'T', code: 'KeyT', shiftKey: true, capsLock: true }))).toEqual({
      kind: 'tool',
      tool: 'ray',
    });
    expect(drawKeyAction(key({ key: 'M', code: 'KeyM', capsLock: true }))).toEqual({
      kind: 'magnet',
    });
    // ohne Caps Lock bleibt „H" (z. B. Umschalt vergessen zu melden) wie bisher kein Kürzel
    expect(drawKeyAction(key({ key: 'H' }))).toBeNull();
  });
});

describe('Speicher: während der Sitzung neu angelegt', () => {
  it('onRecreated schreibt den ganzen Stand (alle Symbole, auch Löschmarken) neu', async () => {
    const be = new MemoryBackend() as MemoryBackend & DrawingBackend;
    const s = new DrawingStore(be, null, () => NOW);
    await s.ensure('BTCUSDT');
    await s.ensure('ETHUSDT');
    const a = hline();
    const b = hline('ETHUSDT');
    s.add(a);
    s.add(b);
    s.remove('ETHUSDT', [b.id]);
    await s.flush();
    // Datenbank „gelöscht": leerer Speicher, dann meldet das Backend das Neuanlegen
    const fresh = new MemoryBackend();
    be.put = (x) => fresh.put(x);
    be.onRecreated?.();
    await s.flush();
    const rows = await fresh.loadAll();
    expect(rows.map((d) => d.id).sort()).toEqual([a.id, b.id].sort());
    expect(rows.find((d) => d.id === b.id)?.deleted).toBe(true);
    expect(s.rewrites).toBe(1);
  });
});

describe('Verdichten: keine Wiederbelebung über den localStorage-Fallback', () => {
  it('purgeOlder entfernt ältere und gleiche Stände der verdichteten ids, neuere bleiben', async () => {
    const ls = new FakeLS();
    const src = new LocalStorageBackend(ls);
    const a = hline('BTCUSDT', NOW - 40 * 86_400_000);
    const b = hline('BTCUSDT', NOW - 40 * 86_400_000);
    const c = hline('BTCUSDT', NOW);
    await src.put([a, b, c]);
    const tombA = { ...a, deleted: true as const, updated: a.updated + 10 };
    // b wurde nach der Löschmarke im Fallback noch geändert (neuer): bleibt
    const tombB = { ...b, deleted: true as const, updated: b.updated - 10 };
    purgeOlder(ls, [tombA, tombB]);
    expect((await src.load('BTCUSDT')).map((d) => d.id).sort()).toEqual([b.id, c.id].sort());
    // ein Datensatz, den diese Fassung nicht versteht (z. B. v3 einer neueren App), bleibt stehen
    const raw = JSON.parse(ls.getItem(LS_PREFIX + 'BTCUSDT')!) as unknown[];
    ls.setItem(LS_PREFIX + 'BTCUSDT', JSON.stringify([...raw, { id: 'future-0001', v: 3 }]));
    purgeOlder(ls, [{ ...c, deleted: true, updated: c.updated }]);
    expect(ls.getItem(LS_PREFIX + 'BTCUSDT')).toContain('future-0001');
    ls.setItem(
      LS_PREFIX + 'BTCUSDT',
      JSON.stringify(
        (JSON.parse(ls.getItem(LS_PREFIX + 'BTCUSDT')!) as { id: string }[]).filter(
          (x) => x.id !== 'future-0001',
        ),
      ),
    );
    purgeOlder(ls, [{ ...b, deleted: true, updated: b.updated + 1 }]);
    expect(ls.getItem(LS_PREFIX + 'BTCUSDT')).toBeNull();
  });
  it('Ablauf: Löschmarke verdichtet → nächster Start übernimmt den Fallback, Zeichnung bleibt weg', async () => {
    const ls = new FakeLS();
    const live = hline('BTCUSDT', NOW - 40 * 86_400_000);
    // früherer Stand im Fallback (Sitzung ohne IndexedDB), später in „IndexedDB" gelöscht
    await new LocalStorageBackend(ls).put([live]);
    const db = new MemoryBackend();
    const tomb = { ...live, deleted: true as const, updated: NOW - 31 * 86_400_000 };
    await db.put([tomb]);
    // Backend wie IdbBackend: remove bereinigt den Fallback mit
    const be: DrawingBackend = {
      kind: 'indexeddb',
      load: (s) => db.load(s),
      loadAll: () => db.loadAll(),
      put: (x) => db.put(x),
      remove: async (x) => {
        await db.remove(x);
        purgeOlder(ls, x);
      },
    };
    const s = new DrawingStore(be, null, () => NOW);
    await s.ensure('BTCUSDT');
    await new Promise((r) => setTimeout(r, 0));
    expect(await db.loadAll()).toEqual([]);
    expect(TOMBSTONE_TTL_MS).toBeLessThan(NOW - tomb.updated);
    // nächster Start: Fallback übernehmen – nichts mehr da, nichts lebt wieder auf
    expect(await adoptLocalStorage(ls, db)).toBe(0);
    expect(await db.loadAll()).toEqual([]);
  });
});

describe('Laden: kein paralleles Laden während des Wiederholungs-Timers', () => {
  it('ensure() während der Wartezeit lädt nicht erneut; der Wiederholungsversuch lädt genau einmal', async () => {
    vi.useFakeTimers();
    try {
      let fail = true;
      let loads = 0;
      const be = new MemoryBackend();
      const d: Drawing = hline();
      await be.put([d]);
      const flaky: DrawingBackend = {
        kind: 'memory',
        load: (sym) => {
          loads++;
          return fail ? Promise.reject(new Error('busy')) : be.load(sym);
        },
        loadAll: () => be.loadAll(),
        put: (x) => be.put(x),
      };
      const s = new DrawingStore(flaky, null, () => NOW);
      await s.ensure('BTCUSDT');
      expect(loads).toBe(1);
      fail = false;
      // Symbol hin und zurück während der Wartezeit
      const p1 = s.ensure('BTCUSDT');
      const p2 = s.ensure('BTCUSDT');
      await vi.advanceTimersByTimeAsync(10);
      expect(loads).toBe(1);
      await vi.advanceTimersByTimeAsync(LOAD_RETRY_MS);
      await Promise.all([p1, p2]);
      expect(loads).toBe(2);
      expect(s.list('BTCUSDT')).toHaveLength(1);
      // danach: geladen, kein weiteres Laden
      await s.ensure('BTCUSDT');
      expect(loads).toBe(2);
      s.destroy();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Werkzeugspalte: Doppelklick auf ein aktives Werkzeug behält es', () => {
  it('Klickfolgen', async () => {
    const { toolAfterPress } = await import('../src/lib/tools.ts');
    // Doppelklick auf ein inaktives Werkzeug: wählen, dann behalten
    let st = toolAfterPress('select', 'hline', 1);
    expect(st).toEqual({ tool: 'hline', keep: false });
    st = toolAfterPress(st.tool, 'hline', 2);
    expect(st).toEqual({ tool: 'hline', keep: true });
    // Doppelklick auf das schon aktive Werkzeug: der erste Klick wählt ab, der zweite behält es –
    // am Ende aktiv und behalten (nicht ausgeschaltet)
    st = toolAfterPress('rect', 'rect', 1);
    expect(st.tool).toBe('select');
    st = toolAfterPress(st.tool, 'rect', 2);
    expect(st).toEqual({ tool: 'rect', keep: true });
    // einfacher Klick auf das aktive Werkzeug schaltet weiter ab
    expect(toolAfterPress('trend', 'trend', 1).tool).toBe('select');
  });
});

describe('Speicher: Datensätze unbekannter Fassung bleiben erhalten', () => {
  const future = { id: 'future-v3-0001', v: 3, sym: 'BTCUSDT', kind: 'spiral', extra: [1, 2] };
  it('localStorage: put und remove schreiben unbekannte Rohdatensätze unverändert zurück', async () => {
    const ls = new FakeLS();
    const be = new LocalStorageBackend(ls);
    ls.setItem(LS_PREFIX + 'BTCUSDT', JSON.stringify([future]));
    const a = hline();
    await be.put([a]);
    expect(await be.load('BTCUSDT')).toHaveLength(1);
    expect(JSON.parse(ls.getItem(LS_PREFIX + 'BTCUSDT')!)).toContainEqual(future);
    await be.remove([a]);
    expect(JSON.parse(ls.getItem(LS_PREFIX + 'BTCUSDT')!)).toEqual([future]);
  });
  it('Übernahme in den Hauptspeicher nimmt sie roh mit (erst danach aus dem localStorage entfernt)', async () => {
    const ls = new FakeLS();
    const a = hline();
    ls.setItem(LS_PREFIX + 'BTCUSDT', JSON.stringify([a, future]));
    const db = new MemoryBackend();
    expect(await adoptLocalStorage(ls, db)).toBe(1);
    expect((await db.loadAll()).map((d) => d.id)).toEqual([a.id]);
    expect(db.raw.get(future.id)).toEqual(future);
    expect(ls.getItem(LS_PREFIX + 'BTCUSDT')).toBeNull();
    // ohne Rohablage (älterer Hauptspeicher): bleibt im localStorage
    const ls2 = new FakeLS();
    ls2.setItem(LS_PREFIX + 'BTCUSDT', JSON.stringify([a, future]));
    const plain: DrawingBackend = {
      kind: 'memory',
      load: async () => [],
      loadAll: async () => [],
      put: async () => {},
    };
    await adoptLocalStorage(ls2, plain);
    expect(JSON.parse(ls2.getItem(LS_PREFIX + 'BTCUSDT')!)).toEqual([future]);
  });
});

describe('Laden: destroy() löst wartende Wiederholungen auf', () => {
  it('ensure() hängt nach destroy() nicht', async () => {
    vi.useFakeTimers();
    try {
      const flaky: DrawingBackend = {
        kind: 'memory',
        load: () => Promise.reject(new Error('busy')),
        loadAll: async () => [],
        put: async () => {},
      };
      const s = new DrawingStore(flaky, null, () => NOW);
      await s.ensure('BTCUSDT');
      let done = false;
      void s.ensure('BTCUSDT').then(() => (done = true));
      s.destroy();
      await vi.advanceTimersByTimeAsync(0);
      expect(done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
