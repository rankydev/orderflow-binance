// Etappe 3: Datenmodell, Datei, Speicher (Schnittstelle, Migration, Fallback), Store, Befehlsstapel,
// Abgleich anderer Tabs.
import { describe, expect, it, vi } from 'vitest';
import {
  buildExport,
  checkDrawing,
  defaultStyle,
  makeDrawing,
  newer,
  parseImport,
  type Drawing,
} from '../src/lib/drawings/model.ts';
import {
  IDB_STORE,
  IDB_VERSION,
  LocalStorageBackend,
  LS_PREFIX,
  MemoryBackend,
  adoptLocalStorage,
  openBackend,
  runMigrations,
  type DrawingBackend,
  type UpgradeDb,
} from '../src/lib/drawings/storage.ts';
import {
  DrawingStore,
  importSummaryText,
  LOAD_RETRY_MS,
  type ChannelLike,
  type ImportSummary,
} from '../src/lib/drawings/store.svelte.ts';
import { HISTORY_LIMIT, History } from '../src/lib/drawings/commands.ts';

const NOW = 1_795_000_000_000;
let n = 0;
const id = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
const hline = (sym = 'BTCUSDT', p = 5_900_000, at = NOW) =>
  makeDrawing(sym, 'hline', [{ t: NOW - 60_000, p }], defaultStyle('hline'), at, id());
const trend = (sym = 'BTCUSDT') =>
  makeDrawing(
    sym,
    'trend',
    [
      { t: NOW - 3_600_000, p: 5_800_000 },
      { t: NOW, p: 5_900_000 },
    ],
    defaultStyle('trend'),
    NOW,
    id(),
  );

/** Uhr, die je Aufruf 1 ms weiterläuft */
const clock = () => {
  let t = NOW;
  return () => ++t;
};

/** Paar verbundener Kanäle (zwei Tabs) */
function channels(): [ChannelLike, ChannelLike] {
  const a: ChannelLike = {
    onmessage: null,
    postMessage: (m) => b.onmessage?.({ data: structuredClone(m) }),
    close() {},
  };
  const b: ChannelLike = {
    onmessage: null,
    postMessage: (m) => a.onmessage?.({ data: structuredClone(m) }),
    close() {},
  };
  return [a, b];
}

class FakeLS {
  m = new Map<string, string>();
  quota = Infinity;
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
    if (v.length > this.quota) throw new Error('QuotaExceededError');
    this.m.set(k, v);
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
}

describe('Modell: Prüfung', () => {
  it('gültige Zeichnungen bleiben gleich; v0 (ohne v) wird v1', () => {
    const d = trend();
    expect(checkDrawing(JSON.parse(JSON.stringify(d)))).toEqual(d);
    const { v: _v, ...v0 } = d;
    void _v;
    expect(checkDrawing(v0)?.v).toBe(1);
    // v2 (Etappe 4) liest diese App; eine Linie bleibt dabei v1, spätere Fassungen nicht
    expect(checkDrawing({ ...d, v: 2 })?.v).toBe(1);
    expect(checkDrawing({ ...d, v: 3 })).toBeNull();
  });
  it('kaputte Datensätze werden abgelehnt', () => {
    const d = trend();
    const bad: unknown[] = [
      null,
      [],
      { ...d, id: 'x' },
      { ...d, sym: 'btc' },
      { ...d, kind: 'circle' },
      { ...d, pts: [d.pts[0]] },
      { ...d, pts: [{ t: NOW }, { t: NOW, p: 1 }] },
      { ...d, pts: [{ t: 'x', p: 1 }, d.pts[1]] },
      { ...d, pts: [{ t: NOW, p: 1.5 }, d.pts[1]] },
      { ...d, style: { ...d.style, color: 'red' } },
      { ...d, style: { ...d.style, width: 9 } },
      { ...d, style: { ...d.style, dash: 'ja' } },
      { ...d, updated: 'gestern' },
      { ...d, locked: 1 },
    ];
    for (const b of bad) expect(checkDrawing(b)).toBeNull();
  });
  it('Text: Steuerzeichen entfernt, Länge begrenzt; Fremdfelder fallen weg', () => {
    const d = {
      ...hline(),
      style: { ...defaultStyle('hline'), label: 'a\u0000b'.padEnd(200, 'x') },
      evil: '<script>',
    };
    const c = checkDrawing(d)!;
    expect(c.style.label).toMatch(/^a b/);
    expect(c.style.label!.length).toBe(80);
    expect('evil' in c).toBe(false);
  });
});

describe('Datei: Export/Import', () => {
  it('Rundreise ohne Löschmarken', () => {
    const a = trend();
    const b = { ...hline(), deleted: true as const };
    const r = parseImport(buildExport([a, b], NOW));
    expect(r).toMatchObject({ ok: true, items: [a], skipped: 0 });
  });
  it('fremde/kaputte Dateien robust abgelehnt', () => {
    expect(parseImport('')).toMatchObject({ ok: false });
    expect(parseImport('{nicht json')).toMatchObject({ ok: false, error: 'kein gültiges JSON' });
    expect(parseImport('[]')).toMatchObject({ ok: false });
    expect(parseImport('{"format":"tv-drawings","v":1,"items":[]}')).toMatchObject({ ok: false });
    expect(parseImport('{"format":"ofb-drawings","v":9,"items":[]}')).toMatchObject({ ok: false });
    expect(parseImport('{"format":"ofb-drawings","v":1}')).toMatchObject({ ok: false });
    expect(parseImport('x'.repeat(9_000_000))).toMatchObject({ ok: false, error: 'Datei zu groß' });
  });
  it('einzelne unbrauchbare Einträge und doppelte ids werden übersprungen; nichts ausgeführt', () => {
    const a = trend();
    const text = JSON.stringify({
      format: 'ofb-drawings',
      v: 1,
      items: [a, a, { id: 'kaputt' }, { __proto__: { polluted: true }, ...hline(), toString: 'x' }],
    });
    const r = parseImport(text);
    expect(r.ok && r.items.length).toBe(2);
    expect(r.ok && r.skipped).toBe(2);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe('Speicher', () => {
  it('Migrationen 0 → aktuell legen Objektspeicher und Index an; bestehende nicht doppelt', () => {
    const made: string[] = [];
    const db: UpgradeDb = {
      objectStoreNames: { contains: (x) => made.includes(x) },
      createObjectStore: (name) => {
        made.push(name);
        return { createIndex: (n2: string) => made.push(`idx:${n2}`) };
      },
    };
    expect(runMigrations(db, 0, IDB_VERSION)).toBe(IDB_VERSION);
    expect(made).toEqual([IDB_STORE, 'idx:sym']);
    runMigrations(db, 0, 1);
    expect(made.length).toBe(2);
    expect(runMigrations(db, IDB_VERSION, IDB_VERSION)).toBe(0);
    expect(() => runMigrations(db, IDB_VERSION, IDB_VERSION + 1)).toThrow();
  });
  it('Fallback ohne IndexedDB: localStorage, ohne beides: reiner Speicher', async () => {
    const ls = new FakeLS();
    expect((await openBackend({ indexedDB: null, localStorage: ls })).kind).toBe('localstorage');
    expect((await openBackend({ indexedDB: null, localStorage: null })).kind).toBe('memory');
    const broken = {
      open: () => {
        throw new Error('SecurityError');
      },
    } as unknown as IDBFactory;
    expect((await openBackend({ indexedDB: broken, localStorage: ls })).kind).toBe('localstorage');
  });
  it('localStorage: je Symbol ein Schlüssel, kaputte Einträge verworfen', async () => {
    const ls = new FakeLS();
    const be = new LocalStorageBackend(ls);
    const a = trend('BTCUSDT');
    const b = hline('ETHUSDT', 300_000);
    await be.put([a, b]);
    expect(await be.load('BTCUSDT')).toEqual([a]);
    expect((await be.loadAll()).length).toBe(2);
    ls.setItem(LS_PREFIX + 'BTCUSDT', JSON.stringify([a, { id: 'kaputt' }]));
    expect(await be.load('BTCUSDT')).toEqual([a]);
    ls.setItem(LS_PREFIX + 'BTCUSDT', '{{{');
    expect(await be.load('BTCUSDT')).toEqual([]);
  });
});

async function setup(backend: DrawingBackend = new MemoryBackend(), ch: ChannelLike | null = null) {
  const s = new DrawingStore(backend, ch, clock());
  await s.ensure('BTCUSDT');
  return s;
}

describe('Store: Speichern/Laden, Undo/Redo aller Operationen', () => {
  it('Speichern und Laden (Reload)', async () => {
    const be = new MemoryBackend();
    const s = await setup(be);
    s.add(trend());
    s.add(hline());
    await s.flush();
    const s2 = await setup(be);
    expect(s2.list('BTCUSDT').map((d) => d.kind)).toEqual(['trend', 'hline']);
    expect(s2.list('ETHUSDT')).toEqual([]);
  });
  it('anlegen, verschieben, Stil, Schloss, löschen – je Schritt rückgängig und wiederholbar', async () => {
    const s = await setup();
    const sym = 'BTCUSDT';
    const d = trend();
    s.add(d);
    const moved = { ...d, pts: d.pts.map((p) => ({ ...p, p: p.p! + 100 })) };
    s.replace(sym, [moved], 'Verschieben');
    s.patch(sym, d.id, { style: { ...d.style, color: '#ef5350' } }, 'Stil');
    s.patch(sym, d.id, { locked: true }, 'Sperren');
    s.remove(sym, [d.id]);
    expect(s.list(sym)).toEqual([]);
    const states: (Drawing | undefined)[] = [];
    for (let i = 0; i < 5; i++) {
      expect(s.undo(sym)).toBe(true);
      states.push(s.get(sym, d.id));
    }
    expect(s.undo(sym)).toBe(false);
    expect(states[0]?.locked).toBe(true); // Löschen rückgängig
    expect(states[1]?.locked).toBeUndefined(); // Sperren rückgängig
    expect(states[2]?.style.color).toBe(d.style.color); // Stil rückgängig
    expect(states[3]?.pts).toEqual(d.pts); // Verschieben rückgängig
    expect(states[4]).toBeUndefined(); // Anlegen rückgängig
    for (let i = 0; i < 5; i++) expect(s.redo(sym)).toBe(true);
    expect(s.redo(sym)).toBe(false);
    expect(s.get(sym, d.id)).toBeUndefined(); // wieder gelöscht
    s.undo(sym);
    expect(s.get(sym, d.id)).toMatchObject({ locked: true, style: { color: '#ef5350' } });
    expect(s.get(sym, d.id)?.pts[0]?.p).toBe(d.pts[0]!.p! + 100);
  });
  it('neue Operation nach Undo verwirft Redo; Stapel je Symbol', async () => {
    const s = await setup();
    await s.ensure('ETHUSDT');
    s.add(trend('BTCUSDT'));
    s.add(hline('ETHUSDT', 300_000));
    s.undo('BTCUSDT');
    expect(s.list('ETHUSDT').length).toBe(1);
    expect(s.history('BTCUSDT').canRedo).toBe(true);
    s.add(hline('BTCUSDT'));
    expect(s.history('BTCUSDT').canRedo).toBe(false);
  });
  it('alle löschen: ein Schritt, rückgängig', async () => {
    const s = await setup();
    for (let i = 0; i < 5; i++) s.add(hline('BTCUSDT', 5_000_000 + i));
    expect(s.clearSymbol('BTCUSDT')).toBe(5);
    expect(s.list('BTCUSDT')).toEqual([]);
    s.undo('BTCUSDT');
    expect(s.list('BTCUSDT').length).toBe(5);
  });
  it('Stapel begrenzt', () => {
    const h = new History();
    const d = hline();
    for (let i = 0; i < HISTORY_LIMIT + 20; i++)
      h.push({ label: 'x', changes: [{ before: null, after: d }] });
    let k = 0;
    while (h.takeUndo()) k++;
    expect(k).toBe(HISTORY_LIMIT);
  });
});

describe('Store: Import-Zusammenführung', () => {
  it('je id gewinnt das neuere updated; Import ist ein Undo-Schritt je Symbol', async () => {
    const s = await setup();
    const a = trend();
    s.add(a);
    const cur = s.get('BTCUSDT', a.id)!;
    const older = { ...cur, style: { ...cur.style, color: '#26a69a' }, updated: cur.updated - 10 };
    const newer = {
      ...cur,
      style: { ...cur.style, color: '#c58af9' },
      updated: cur.updated + 10_000,
    };
    const fresh = hline('ETHUSDT', 300_000);
    let r = await s.importText(buildExport([older, fresh]));
    expect(r).toMatchObject({ added: 1, updated: 0, unchanged: 1, symbols: ['ETHUSDT'] });
    expect(s.get('BTCUSDT', a.id)!.style.color).toBe(cur.style.color);
    r = await s.importText(buildExport([newer]));
    expect(r).toMatchObject({ added: 0, updated: 1 });
    expect(s.get('BTCUSDT', a.id)!.style.color).toBe('#c58af9');
    s.undo('BTCUSDT');
    expect(s.get('BTCUSDT', a.id)!.style.color).toBe(cur.style.color);
    s.undo('ETHUSDT');
    expect(s.list('ETHUSDT')).toEqual([]);
  });
  it('Export → alle löschen → Import stellt alles wieder her', async () => {
    const be = new MemoryBackend();
    const s = await setup(be);
    s.add(trend());
    s.add(hline());
    await s.flush();
    const { text, count } = await s.exportAll();
    expect(count).toBe(2);
    s.clearSymbol('BTCUSDT');
    const r = await s.importText(text);
    // hier gelöschte Zeichnungen stellt der Import wieder her (trotz neuerer Löschmarke)
    expect(r).toMatchObject({ added: 2, unchanged: 0 });
    expect(s.list('BTCUSDT').length).toBe(2);
    // und der Import ist rückgängig machbar
    s.undo('BTCUSDT');
    expect(s.list('BTCUSDT').length).toBe(0);
  });
  it('kaputte Datei: Fehler, nichts geändert', async () => {
    const s = await setup();
    s.add(hline());
    expect(await s.importText('{"format":"x"}')).toHaveProperty('error');
    expect(s.list('BTCUSDT').length).toBe(1);
  });
});

describe('Review-Nachträge: Import und Speicher', () => {
  it('Löschmarken aus einer Datei werden nicht übernommen', () => {
    const d = { ...trend(), deleted: true };
    const r = parseImport(JSON.stringify({ format: 'ofb-drawings', v: 1, items: [d] }));
    expect(r).toMatchObject({ ok: true, items: [], skipped: 1, skips: { invalid: 1 } });
  });
  it('eine id, die schon einem anderen Symbol gehört, wird nicht importiert', async () => {
    const be = new MemoryBackend();
    const s = await setup(be);
    const a = trend('BTCUSDT');
    s.add(a);
    await s.flush();
    const foreign = { ...a, sym: 'ETHUSDT', updated: a.updated + 10_000 };
    const r = await s.importText(buildExport([foreign]));
    expect(r).toMatchObject({ added: 0, skipped: 1 });
    expect(s.get('BTCUSDT', a.id)).toBeDefined();
  });
  it('localStorage-Fallback einer früheren Sitzung wird in den Speicher übernommen (je id das neuere)', async () => {
    const ls = new FakeLS();
    const old = trend();
    await new LocalStorageBackend(ls).put([old]);
    const db = new MemoryBackend();
    const newerCopy = {
      ...old,
      style: { ...old.style, color: '#ef5350' },
      updated: old.updated + 5,
    };
    await db.put([newerCopy]);
    const extra = hline();
    await new LocalStorageBackend(ls).put([extra]);
    expect(await adoptLocalStorage(ls, new LocalStorageBackend(new FakeLS()))).toBe(2);
    // in einen echten Ziel-Speicher mit newer-Prüfung (localStorage-Backend prüft newer)
    const ls2 = new FakeLS();
    const target = new LocalStorageBackend(ls2);
    await target.put([newerCopy]);
    const src = new FakeLS();
    await new LocalStorageBackend(src).put([old, extra]);
    await adoptLocalStorage(src, target);
    const got = await target.load('BTCUSDT');
    expect(got.find((d) => d.id === old.id)?.style.color).toBe('#ef5350');
    expect(got.some((d) => d.id === extra.id)).toBe(true);
    expect(src.length).toBe(0);
  });
  it('localStorage schreibt nie einen älteren Stand über einen neueren', async () => {
    const ls = new FakeLS();
    const be = new LocalStorageBackend(ls);
    const d = trend();
    await be.put([{ ...d, updated: d.updated + 100, locked: true }]);
    await be.put([d]);
    expect((await be.load('BTCUSDT'))[0]?.locked).toBe(true);
  });
});

describe('Import-Grenzen und Gründe', () => {
  const file = (items: unknown[]) => JSON.stringify({ format: 'ofb-drawings', v: 1, items });
  it('Preis- und Zeitgrenzen', () => {
    const a = trend();
    const bad = [
      { ...a, id: id(), pts: [{ t: NOW, p: 0 }, a.pts[1]] },
      { ...a, id: id(), pts: [{ t: NOW, p: 1e13 + 1 }, a.pts[1]] },
      { ...a, id: id(), pts: [{ t: Date.UTC(2014, 11, 31), p: 1 }, a.pts[1]] },
      { ...a, id: id(), pts: [{ t: Date.UTC(2101, 0, 2), p: 1 }, a.pts[1]] },
      { ...a, id: id(), created: Date.UTC(2010, 0, 1) },
    ];
    const ok = { ...a, id: id(), pts: [{ t: Date.UTC(2015, 0, 1), p: 1e13 }, a.pts[1]] };
    const r = parseImport(file([...bad, ok]));
    expect(r).toMatchObject({ ok: true, skipped: 5, skips: { invalid: 5 } });
    expect(r.ok && r.items.map((d) => d.id)).toEqual([ok.id]);
  });
  it('nur bekannte Symbole; Gründe im Ergebnis', async () => {
    const s = await setup();
    const doge = { ...hline('DOGEUSDT'), id: id() };
    const a = trend();
    const res = await s.importText(
      file([a, a, doge, { id: 'x' }]),
      new Set(['BTCUSDT', 'ETHUSDT']),
    );
    expect(res).toMatchObject({
      added: 1,
      skipped: 3,
      skips: { invalid: 1, duplicate: 1, unknownSymbol: 1 },
    });
    expect(importSummaryText(res as ImportSummary)).toBe(
      'Import: 1 übernommen (1 neu, 0 aktualisiert), 3 übersprungen (1 unbrauchbar, 1 unbekanntes Symbol, 1 doppelt) · BTCUSDT',
    );
  });
  it('Limits konsistent: zu viele Einträge, zu groß', () => {
    expect(parseImport(file(new Array(50_001).fill(0)))).toMatchObject({ ok: false });
    expect(parseImport(' '.repeat(8_000_001))).toMatchObject({ ok: false, error: 'Datei zu groß' });
  });
});

describe('Speicher: Verdichten, Wiederholen, Gleichstand', () => {
  it('Löschmarken älter als 30 Tage werden beim Laden entfernt (auch dauerhaft)', async () => {
    const be = new MemoryBackend();
    const old = { ...trend(), deleted: true as const, updated: NOW - 31 * 86_400_000 };
    const young = { ...hline(), deleted: true as const, updated: NOW - 86_400_000 };
    await be.put([old, young]);
    const s = await setup(be);
    await s.flush();
    await new Promise((r) => setTimeout(r, 0));
    expect((await be.loadAll()).map((d) => d.id)).toEqual([young.id]);
    expect(s.list('BTCUSDT')).toEqual([]);
  });
  it('fehlgeschlagenes Laden wird wiederholt', async () => {
    vi.useFakeTimers();
    try {
      let fail = true;
      const be = new MemoryBackend();
      await be.put([trend()]);
      const flaky: DrawingBackend = {
        kind: 'memory',
        load: (sym) => (fail ? Promise.reject(new Error('busy')) : be.load(sym)),
        loadAll: () => be.loadAll(),
        put: (x) => be.put(x),
      };
      const s = new DrawingStore(flaky, null, clock());
      await s.ensure('BTCUSDT');
      expect(s.error).toMatch(/Laden fehlgeschlagen/);
      expect(s.list('BTCUSDT')).toEqual([]);
      fail = false;
      await vi.advanceTimersByTimeAsync(LOAD_RETRY_MS + 10);
      expect(s.list('BTCUSDT')).toHaveLength(1);
      expect(s.error).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });
  it('Gleichstand von updated: deterministisch, in beiden Richtungen gleich', () => {
    const a = trend();
    const b = { ...a, style: { ...a.style, color: '#ef5350' } };
    expect(newer(a, b)).not.toBe(newer(b, a));
    expect(newer(a, { ...a })).toBe(false);
  });
  it('adoptLocalStorage entfernt nur übernommene Stände (zweiter Tab schreibt dazwischen)', async () => {
    const ls = new FakeLS();
    const src = new LocalStorageBackend(ls);
    const a = trend();
    await src.put([a]);
    const b = hline();
    const target: DrawingBackend = {
      kind: 'memory',
      load: async () => [],
      loadAll: async () => [],
      // während des Schreibens legt ein anderer Tab im localStorage einen neueren Stand ab
      put: async () => {
        await src.put([b, { ...a, updated: a.updated + 50, locked: true }]);
      },
    };
    await adoptLocalStorage(ls, target);
    const rest = await src.load('BTCUSDT');
    expect(rest.map((d) => d.id).sort()).toEqual([a.id, b.id].sort());
    expect(rest.find((d) => d.id === a.id)?.locked).toBe(true);
  });
});

describe('Store: andere Tabs (BroadcastChannel)', () => {
  it('Änderungen erscheinen im anderen Tab; älteres verliert; Undo-Schritte der fremd geänderten Zeichnung verfallen', async () => {
    const [ca, cb] = channels();
    const be = new MemoryBackend();
    const a = await setup(be, ca);
    const b = await setup(be, cb);
    const seen: string[] = [];
    b.onChange((s) => seen.push(s));
    const d = trend();
    a.add(d);
    expect(b.list('BTCUSDT').map((x) => x.id)).toEqual([d.id]);
    expect(seen).toContain('BTCUSDT');
    b.patch('BTCUSDT', d.id, { locked: true }, 'Sperren');
    expect(a.get('BTCUSDT', d.id)?.locked).toBe(true);
    // a darf die fremde Änderung nicht per Undo stumm überschreiben
    expect(a.history('BTCUSDT').canUndo).toBe(false);
    // veraltete Nachricht verliert
    cb.postMessage({ type: 'put', from: 'x', items: [{ ...d, updated: 1 }] });
    expect(a.get('BTCUSDT', d.id)?.locked).toBe(true);
    // fremde/kaputte Nachrichten werden ignoriert
    cb.postMessage({ type: 'put', from: 'x', items: [{ id: 'kaputt' }] });
    cb.postMessage('hallo');
    expect(a.list('BTCUSDT').length).toBe(1);
  });
  it('Speicherfehler (voller localStorage) wird sichtbar gemeldet', async () => {
    const ls = new FakeLS();
    ls.quota = 10;
    const s = await setup(new LocalStorageBackend(ls));
    s.add(trend());
    await s.flush();
    expect(s.error).toMatch(/Speichern fehlgeschlagen/);
    expect(s.list('BTCUSDT').length).toBe(1); // im Speicher bleibt sie
  });
});
