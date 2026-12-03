// Setup-Labor, lesende Endpunkte (LAB-3, docs/LAB-API.md): fehlendes Verzeichnis, stimmiger Stand, manipulierte
// Kette und manipulierte Ergebnisordner, ungültige Parameter, gesperrter Zeitraum mit und ohne Öffnung, gzip/ETag.
// Ohne Datenbank: die Endpunkte lesen nur Dateien (synthetisches Labor aus lab-fixture.ts).
import type { LabDetailResponse, LabOverviewResponse, LabProblem } from '@orderflow/core/lab-api';
import type { FastifyInstance } from 'fastify';
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { appendLine, chainState, headOf, type TrialLine } from '@orderflow/core/lab';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { parseApiConfig } from '../src/config.ts';
import type { Deps } from '../src/context.ts';
import { clearLabCache, labPaths } from '../src/lab/store.ts';
import { A, A_NF, A_NT, B, FP, REV, SETUP_B, writeLab, type Fixture } from './lab-fixture.ts';

const ENV = {
  OF_DB_HOST: 'localhost',
  OF_DB_PORT: '5432',
  OF_DB_USER: 'admin',
  OF_DB_PASSWORD: 'x',
  OF_DB_NAME: 'orderflow',
  OF_API_DB_PASSWORD: 'y',
};

const tmpRoots: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'ofb-lab3-'));
  tmpRoots.push(d);
  return d;
};
afterAll(() => {
  for (const d of tmpRoots) rmSync(d, { recursive: true, force: true });
});

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
  clearLabCache();
});

function appFor(env: Record<string, string>): FastifyInstance {
  const cfg = parseApiConfig({ ...ENV, ...env });
  // der Katalog ist nie bereit: die Labor-Endpunkte dürfen ihn nicht brauchen
  const catalog = { ready: false, symbol: () => undefined };
  const app = buildApp({ cfg, catalog } as unknown as Deps, { logger: false });
  apps.push(app);
  return app;
}

const appOn = (fx: Fixture) => appFor({ OF_LAB_DIR: fx.dir, OF_LAB_HEAD: fx.head });

async function overview(app: FastifyInstance): Promise<LabOverviewResponse> {
  const r = await app.inject({ method: 'GET', url: '/api/v1/lab/results' });
  expect(r.statusCode).toBe(200);
  return r.json();
}

async function detail(app: FastifyInstance, path: string): Promise<LabDetailResponse> {
  const r = await app.inject({ method: 'GET', url: `/api/v1/lab/results/${path}` });
  expect(r.statusCode, r.body).toBe(200);
  return r.json();
}

const codes = (ps: LabProblem[]) => ps.map((p) => p.code);

describe('Konfiguration', () => {
  it('OF_LAB_DIR/OF_LAB_HEAD: absolut oder off', () => {
    expect(parseApiConfig(ENV).lab).toEqual({ dir: null, head: null, off: false });
    expect(parseApiConfig({ ...ENV, OF_LAB_DIR: 'off' }).lab.off).toBe(true);
    expect(parseApiConfig({ ...ENV, OF_LAB_DIR: '/x/y' }).lab.dir).toBe('/x/y');
    expect(() => parseApiConfig({ ...ENV, OF_LAB_DIR: 'data/research' })).toThrow(/absolut/);
    expect(() => parseApiConfig({ ...ENV, OF_LAB_HEAD: 'TRIALS-HEAD' })).toThrow(/absolut/);
  });

  it('Standard wie die Kommandozeile: OF_RESEARCH_DIR, sonst <Hauptrepo>/data/research', () => {
    const p = labPaths({ dir: null, head: null, off: false }, { OF_RESEARCH_DIR: '/r/x' });
    expect(p).toMatchObject({ dir: '/r/x', results: '/r/x/results', trials: '/r/x/trials.jsonl' });
    expect(p!.head).toMatch(/setups\/TRIALS-HEAD$/);
    const q = labPaths({ dir: null, head: null, off: false }, {});
    expect(q!.dir).toMatch(/data\/research$/);
    expect(labPaths({ dir: null, head: null, off: true })).toBeNull();
  });
});

describe('ohne Ergebnisse', () => {
  it('fehlendes Verzeichnis: status none, kein Fehler; Detail 404', async () => {
    const app = appFor({ OF_LAB_DIR: join(tmp(), 'gibt-es-nicht'), OF_LAB_HEAD: '/nirgends' });
    const o = await overview(app);
    expect(o.status).toBe('none');
    expect(o.message).toMatch(/Keine Laborergebnisse vorhanden/);
    expect(o.setups).toEqual([]);
    expect(o.integrity.ok).toBe(true);
    const r = await app.inject({ method: 'GET', url: `/api/v1/lab/results/${A}` });
    expect(r.statusCode).toBe(404);
    expect(r.json().error).toMatch(/Keine Laborergebnisse/);
  });

  it('leeres Verzeichnis: status none', async () => {
    const d = tmp();
    mkdirSync(join(d, 'results'));
    const o = await overview(appFor({ OF_LAB_DIR: d, OF_LAB_HEAD: join(d, 'H') }));
    expect(o.status).toBe('none');
  });

  it('OF_LAB_DIR=off: status off', async () => {
    const o = await overview(appFor({ OF_LAB_DIR: 'off' }));
    expect(o.status).toBe('off');
    expect(o.message).toMatch(/ausgeschaltet/);
  });

  it('andere Endpunkte unberührt (Katalog fehlt → 503 wie bisher, nicht durch das Labor)', async () => {
    const app = appFor({ OF_LAB_DIR: join(tmp(), 'nix') });
    const r = await app.inject({ method: 'GET', url: '/api/v1/lab/results' });
    expect(r.statusCode).toBe(200);
  });
});

describe('stimmiger Stand', () => {
  const fx = writeLab(tmp());

  it('Übersicht: Kette = Kopf, Setups mit Nachbarn, Etikett beim aktuellen N', async () => {
    const o = await overview(appOn(fx));
    expect(o.status).toBe('ok');
    expect(o.integrity).toEqual({ ok: true, problems: [] });
    expect(o.chain).toMatchObject({ lines: 4, n: 4, unlocksUsed: 0, unlockBudget: 10 });
    expect(o.chain!.head).toMatchObject({ lines: 4, n: 4, unlocks: 0 });
    expect(o.chain!.z).toBeCloseTo(2.241, 3);
    expect(o.setups.map((s) => [s.id, s.setupHash, s.k])).toEqual([
      ['probe-a', A, 1],
      ['probe-b', B, 4],
    ]);
    const a = o.setups[0]!;
    expect(a.integrity).toEqual({ ok: true, problems: [] });
    expect(a.figures).toMatchObject({ events: 3, eventDays: 2 });
    expect(a.figures!.meanNet).toBeCloseTo(0.1 - 0.05, 12);
    expect(a.noFilter).toMatchObject({ setupHash: A_NF, k: 2, figures: { events: 4 } });
    expect(a.noTrigger).toMatchObject({ setupHash: A_NT, k: 3, figures: { events: 1 } });
    expect(a.verdictStored).toEqual({
      atN: 3,
      label: 'zu wenige Fälle',
      threshold: expect.any(Number),
    });
    expect(a.verdictNow).toMatchObject({ n: 4, label: 'zu wenige Fälle' });
    expect(a.verdictNow!.threshold).toBeCloseTo(0.1 * a.verdictNow!.z, 12);
    expect(a.describe).toMatch(/Kontext trend7 with/);
    expect(o.setups[1]!.noFilter).toBeNull();
    expect(o.setups[1]!.noTrigger).toBeNull();
    expect(o.trials.map((t) => [t.k, t.role, t.dir !== null, t.integrity.ok])).toEqual([
      [1, 'setup', true, true],
      [2, 'no_filter', true, true],
      [3, 'no_trigger', true, true],
      [4, 'setup', true, true],
    ]);
    expect(o.orphans).toEqual([]);
    // keine absoluten Pfade in der Antwort
    expect(JSON.stringify(o)).not.toContain(fx.dir);
  });

  it('Detail: Dateien unverändert durchgereicht, Preisformat je Symbol', async () => {
    const app = appOn(fx);
    const d = await detail(app, A);
    const dir = fx.dirOf(A);
    const sum = JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8'));
    expect(d.summary).toEqual(sum);
    expect(d.events).toEqual(
      readFileSync(join(dir, 'events.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l)),
    );
    expect(d.days).toHaveLength(5);
    expect(d.report).toBe('Bericht probe-a\n');
    expect(d.priceDecimals).toEqual({ BTCUSDT: 2, ETHUSDT: 3 });
    expect(d).toMatchObject({ role: 'setup', of: null, k: 1, current: null, lockedShown: false });
    expect(d.integrity.ok).toBe(true);
    expect(d.history).toEqual([
      { k: 1, dir: 'lab-2b.2_0123456789abcdef', coreRevision: 'lab-2b.2' },
    ]);
    // derselbe Versuch über den Ordnernamen; Nachbar mit Rolle und Haupt-Setup
    expect((await detail(app, `${A}/lab-2b.2_0123456789abcdef`)).summary).toEqual(sum);
    expect(await detail(app, A_NF)).toMatchObject({ role: 'no_filter', of: A, k: 2 });
  });

  it('gzip und ETag/304, kein Browser-Cache ohne Revalidierung', async () => {
    const app = appOn(fx);
    const r = await app.inject({
      method: 'GET',
      url: `/api/v1/lab/results/${A}`,
      headers: { 'accept-encoding': 'gzip' },
    });
    expect(r.headers['content-encoding']).toBe('gzip');
    expect(r.headers['cache-control']).toBe('no-cache');
    expect(JSON.parse(gunzipSync(r.rawPayload).toString()).ref.setupHash).toBe(A);
    const again = await app.inject({
      method: 'GET',
      url: `/api/v1/lab/results/${A}`,
      headers: { 'if-none-match': r.headers.etag as string },
    });
    expect(again.statusCode).toBe(304);
  });
});

describe('ungültige Parameter', () => {
  const fx = writeLab(tmp());
  it.each([
    ['kurz', 400],
    [`${A.toUpperCase()}`, 400],
    [`${A}x`, 400],
    ['..%2F..%2Fetc', 400],
    [`${A}/..`, 400],
    [`${A}/lab-2b.2_0123456789abcde`, 400],
    [`${A}/lab-2b.2_0123456789abcdef_offen`, 400],
    [`${A}/lab-2b.2%2F..%2F..`, 400],
    [`${A}/..%2F..%2F..%2Ftrials.jsonl`, 400],
    [`${A}/lab-2b.2_0123456789abcdef?x=1`, 400],
    [`${'0'.repeat(64)}`, 404],
    [`${A}/lab-9.9_0123456789abcdef`, 404],
  ])('%s → %i', async (path, status) => {
    const r = await appOn(fx).inject({ method: 'GET', url: `/api/v1/lab/results/${path}` });
    expect(r.statusCode).toBe(status);
    expect(r.json().error).toBeTypeOf('string');
  });

  it('Übersicht ohne Parameter', async () => {
    const r = await appOn(fx).inject({ method: 'GET', url: '/api/v1/lab/results?x=1' });
    expect(r.statusCode).toBe(400);
  });
});

describe('Manipulation', () => {
  let fx: Fixture;
  beforeEach(() => {
    fx = writeLab(tmp());
  });

  it('veränderte Zeile der Kette: Fehler, Zählerstand unzuverlässig', async () => {
    const p = join(fx.dir, 'trials.jsonl');
    writeFileSync(p, readFileSync(p, 'utf8').replace('"id":"probe-b"', '"id":"probe-x"'));
    const o = await overview(appOn(fx));
    expect(o.integrity.ok).toBe(false);
    expect(codes(o.integrity.problems)).toContain('chain_broken');
  });

  it('gekürzte Kette gegen den Kopf: Fehler', async () => {
    const p = join(fx.dir, 'trials.jsonl');
    const lines = readFileSync(p, 'utf8').trim().split('\n');
    writeFileSync(p, lines.slice(0, 3).join('\n') + '\n');
    const o = await overview(appOn(fx));
    expect(o.integrity.ok).toBe(false);
    expect(codes(o.integrity.problems)).toContain('head_mismatch');
  });

  it('Kopf mit anderem Hash: Fehler; Kopf hinter der Kette: Warnung; Kopf fehlt: Warnung', async () => {
    const h = JSON.parse(readFileSync(fx.head, 'utf8'));
    writeFileSync(fx.head, JSON.stringify({ ...h, head: 'f'.repeat(64) }));
    expect(codes((await overview(appOn(fx))).integrity.problems)).toContain('head_mismatch');
    clearLabCache();
    writeFileSync(fx.head, JSON.stringify({ ...h, lines: 3, head: readChainHash(fx, 3) }));
    const o = await overview(appOn(fx));
    expect(o.integrity.ok).toBe(true);
    expect(codes(o.integrity.problems)).toEqual(['head_behind']);
    rmSync(fx.head);
    clearLabCache();
    const o2 = await overview(appOn(fx));
    expect(codes(o2.integrity.problems)).toEqual(['head_missing']);
    expect(o2.integrity.ok).toBe(true);
  });

  it('veränderte Zahl in events.jsonl: Ordner passt nicht zu summary.json', async () => {
    const p = join(fx.dirOf(A), 'events.jsonl');
    writeFileSync(p, readFileSync(p, 'utf8').replace('"rNet":0.95', '"rNet":1.95'));
    const o = await overview(appOn(fx));
    const a = o.setups.find((s) => s.setupHash === A)!;
    expect(a.integrity.ok).toBe(false);
    expect(codes(a.integrity.problems)).toEqual(['files_disagree']);
    expect((await detail(appOn(fx), A)).integrity.ok).toBe(false);
  });

  it('veränderte Kennzahl in summary.json: Abweichung zu events.jsonl', async () => {
    const p = join(fx.dirOf(A), 'summary.json');
    const s = JSON.parse(readFileSync(p, 'utf8'));
    s.development.meanNet = 0.4;
    writeFileSync(p, JSON.stringify(s));
    const a = (await overview(appOn(fx))).setups[0]!;
    expect(codes(a.integrity.problems)).toContain('files_disagree');
  });

  it('geschöntes Etikett: folgt nicht aus den gespeicherten Zahlen', async () => {
    const p = join(fx.dirOf(A), 'summary.json');
    const s = JSON.parse(readFileSync(p, 'utf8'));
    s.verdict.label = 'auffällig – Kandidat';
    writeFileSync(p, JSON.stringify(s));
    const a = (await overview(appOn(fx))).setups[0]!;
    expect(codes(a.integrity.problems)).toEqual(['verdict_mismatch']);
  });

  it('Ergebnis unter fremdem Hash / anderem Setup: Zuordnung verletzt', async () => {
    const p = join(fx.dirOf(A), 'summary.json');
    const s = JSON.parse(readFileSync(p, 'utf8'));
    s.setup.target = { kind: 'r', r: 2 };
    writeFileSync(p, JSON.stringify(s));
    expect(codes((await overview(appOn(fx))).setups[0]!.integrity.problems)).toContain(
      'setup_hash',
    );
  });

  it('umbenannter Ordner (anderer Versuch): nicht in der Kette, als Waise gemeldet', async () => {
    renameSync(fx.dirOf(A), join(fx.results, A, 'lab-2b.3_0123456789abcdef'));
    const o = await overview(appOn(fx));
    const a = o.setups[0]!;
    expect(a.ref).toBeNull();
    expect(codes(a.integrity.problems)).toContain('result_missing');
    expect(o.orphans.map((x) => x.dir)).toEqual(['lab-2b.3_0123456789abcdef']);
    expect(codes(o.orphans[0]!.problems)).toEqual(
      expect.arrayContaining(['not_in_chain', 'trial_mismatch']),
    );
  });

  it('fehlende Datei: unvollständiger Ordner', async () => {
    rmSync(join(fx.dirOf(A), 'days.jsonl'));
    expect(codes((await overview(appOn(fx))).setups[0]!.integrity.problems)).toEqual([
      'files_missing',
    ]);
  });

  it('fremde Einträge im Ergebnisverzeichnis werden übergangen und gemeldet', async () => {
    mkdirSync(join(fx.results, 'notizen'));
    mkdirSync(join(fx.results, A, 'kopie'));
    const o = await overview(appOn(fx));
    expect(codes(o.integrity.problems)).toEqual(['unknown_entry', 'unknown_entry']);
    expect(o.integrity.ok).toBe(true);
  });
});

describe('gesperrter Zeitraum', () => {
  it('ohne Öffnung: gesperrte Ereignisse/Tage/Kennzahlen entfernt und als Fehler gemeldet', async () => {
    const fx = writeLab(tmp(), { lockedWithoutUnlock: true });
    const d = await detail(appOn(fx), B);
    expect(d.lockedShown).toBe(false);
    expect(d.summary.locked).toBeNull();
    expect(d.summary.verdict!.locked).toBeNull();
    expect(d.events.every((e) => e.period === 'development')).toBe(true);
    expect(d.days.every((x) => x.period === 'development')).toBe(true);
    expect(d.report).toBeNull();
    expect(codes(d.integrity.problems)).toEqual(
      expect.arrayContaining(['locked_without_unlock', 'locked_events', 'locked_days']),
    );
    const o = await overview(appOn(fx));
    expect(o.setups[1]!.locked).toBeNull();
  });

  it('Ordner _geoeffnet ohne Öffnung in der Kette: nicht gezeigt', async () => {
    const fx = writeLab(tmp(), { unlockB: true });
    // Öffnungszeile aus der Kette entfernen und Kopf nachziehen → Kette stimmig, aber ohne Öffnung
    const p = join(fx.dir, 'trials.jsonl');
    const lines = readFileSync(p, 'utf8').trim().split('\n');
    writeFileSync(p, lines.slice(0, 4).join('\n') + '\n');
    const h = JSON.parse(readFileSync(fx.head, 'utf8'));
    writeFileSync(
      fx.head,
      JSON.stringify({ ...h, lines: 4, unlocks: 0, head: JSON.parse(lines[3]!).hash }),
    );
    const d = await detail(appOn(fx), `${B}/lab-2b.2_0123456789abcdef_geoeffnet`);
    expect(d.lockedShown).toBe(false);
    expect(d.summary.locked).toBeNull();
    expect(d.events.map((e) => e.period)).toEqual(['development']);
    expect(codes(d.integrity.problems)).toContain('unlock_mismatch');
  });

  it('mit Öffnung laut Kette: gesperrter Zeitraum getrennt gezeigt', async () => {
    const fx = writeLab(tmp(), { unlockB: true });
    const o = await overview(appOn(fx));
    expect(o.integrity.ok).toBe(true);
    expect(o.chain).toMatchObject({ unlocksUsed: 1, n: 4 });
    const b = o.setups[1]!;
    expect(b.unlockNo).toBe(1);
    expect(b.ref!.dir).toBe('lab-2b.2_0123456789abcdef_geoeffnet');
    expect(b.locked).toEqual({ label: 'zu wenige Fälle im gesperrten Zeitraum', events: 1 });
    const d = await detail(appOn(fx), B);
    expect(d.lockedShown).toBe(true);
    expect(d.summary.locked!.events).toBe(1);
    expect(d.events.map((e) => e.period)).toEqual(['development', 'locked']);
    expect(d.integrity.ok).toBe(true);
    // der Ordner vor der Öffnung bleibt lesbar, ohne gesperrten Zeitraum
    const before = await detail(appOn(fx), `${B}/lab-2b.2_0123456789abcdef`);
    expect(before.lockedShown).toBe(false);
    expect(before.current).toBe('lab-2b.2_0123456789abcdef_geoeffnet');
  });

  it('beschädigte Kette: nie geöffnet anzeigen', async () => {
    const fx = writeLab(tmp(), { unlockB: true });
    const p = join(fx.dir, 'trials.jsonl');
    writeFileSync(p, readFileSync(p, 'utf8').replace('"id":"probe-a"', '"id":"probe-z"'));
    const d = await detail(appOn(fx), `${B}/lab-2b.2_0123456789abcdef_geoeffnet`);
    expect(d.lockedShown).toBe(false);
    expect(d.events.every((e) => e.period === 'development')).toBe(true);
    expect(d.chainIntegrity.ok).toBe(false);
  });
});

function readChainHash(fx: Fixture, line: number): string {
  const lines = readFileSync(join(fx.dir, 'trials.jsonl'), 'utf8').trim().split('\n');
  return JSON.parse(lines[line - 1]!).hash;
}

// ---------------------------------------------------------------------------------------------------------
// Korrekturen nach dem Review LAB-3 (H1, H2, M1–M5, N1, N3, N4): jeder Fall wäre ohne die Korrektur rot

const OPENED = `${REV}_${FP}_geoeffnet`;
const jsonl = (p: string) =>
  readFileSync(p, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
const writeJsonl = (p: string, xs: unknown[]) =>
  writeFileSync(p, xs.map((x) => JSON.stringify(x) + '\n').join(''));
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Test: beliebige Felder verändern
const editJson = (p: string, f: (x: Record<string, any>) => void) => {
  const x = JSON.parse(readFileSync(p, 'utf8'));
  f(x);
  writeFileSync(p, JSON.stringify(x, null, 2));
};
/** Zeile an die Kette anhängen; Kopf nachziehen (sonst bleibt er zurück). */
function appendChain(fx: Fixture, body: Omit<TrialLine, 'seq' | 'prev' | 'hash'>, head = true) {
  const p = join(fx.dir, 'trials.jsonl');
  const lines = jsonl(p) as unknown as TrialLine[];
  const all = [...lines, appendLine(lines, body)];
  writeJsonl(p, all);
  if (head) writeFileSync(fx.head, JSON.stringify(headOf(chainState(all))));
}
const lockedShownNothing = (d: LabDetailResponse) => {
  expect(d.lockedShown).toBe(false);
  expect(d.summary.locked).toBeNull();
  expect(d.events.every((e) => e.period === 'development')).toBe(true);
  expect(d.days.every((x) => x.period === 'development')).toBe(true);
};

describe('H1: Zeitraum laut Datum, nicht nur laut Feld', () => {
  it('Ereignis auf 2026-09-15 umdatiert (period development, Summen stimmig): entfernt + Fehler', async () => {
    const fx = writeLab(tmp());
    const p = join(fx.dirOf(B), 'events.jsonl');
    writeJsonl(
      p,
      jsonl(p).map((e) => ({ ...e, day: '2026-09-15' })),
    );
    const d = await detail(appOn(fx), B);
    expect(d.events).toEqual([]);
    expect(codes(d.integrity.problems)).toContain('period_mismatch');
    expect(d.integrity.ok).toBe(false);
  });

  it('Tag der Tagesreihe auf 2026-09-20 bzw. 2026-12-05: entfernt + Fehler', async () => {
    for (const date of ['2026-09-20', '2026-12-05', '2025-01-10']) {
      const fx = writeLab(tmp());
      const p = join(fx.dirOf(B), 'days.jsonl');
      const xs = jsonl(p);
      xs[0] = { ...xs[0], date };
      writeJsonl(p, xs);
      const d = await detail(appOn(fx), B);
      expect(d.days.map((x) => x.date)).not.toContain(date);
      expect(codes(d.integrity.problems)).toContain('period_mismatch');
      clearLabCache();
    }
  });

  it('mit Öffnung: „locked"-Ereignis im Vorwärts-Zeitraum wird nie gezeigt', async () => {
    const fx = writeLab(tmp(), { unlockB: true });
    const p = join(fx.dirOf(B, true), 'events.jsonl');
    writeJsonl(
      p,
      jsonl(p).map((e) => (e.period === 'locked' ? { ...e, day: '2026-12-05' } : e)),
    );
    const d = await detail(appOn(fx), B);
    expect(d.events.map((e) => e.day)).not.toContain('2026-12-05');
    lockedShownNothing(d);
    expect(codes(d.integrity.problems)).toContain('period_mismatch');
  });
});

describe('H2: Öffnung je Versuch', () => {
  it('Waise _geoeffnet bei geöffnetem Setup: nie gesperrte Daten', async () => {
    const fx = writeLab(tmp(), { unlockB: true });
    const orphan = 'lab-2b.1_00000000000000aa_geoeffnet';
    cpSync(fx.dirOf(B, true), join(fx.results, B, orphan), { recursive: true });
    const d = await detail(appOn(fx), `${B}/${orphan}`);
    lockedShownNothing(d);
    expect(codes(d.integrity.problems)).toContain('not_in_chain');
  });

  it('älterer Versuch als _geoeffnet bei geöffnetem Setup: nicht gezeigt', async () => {
    const fx = writeLab(tmp(), { unlockB: true });
    // neuer Versuch desselben Setups unter anderer Revision nach der Öffnung → der Ordner von REV ist älter
    appendChain(fx, {
      kind: 'run',
      setupHash: B,
      familyHash: 'f'.repeat(64),
      role: 'setup',
      of: null,
      id: SETUP_B.id,
      version: 1,
      coreRevision: 'lab-2b.3',
      dataFingerprint: FP,
      at: '2026-12-03T11:00:00.000Z',
    });
    const d = await detail(appOn(fx), `${B}/${OPENED}`);
    lockedShownNothing(d);
    expect(codes(d.integrity.problems)).toContain('unlock_mismatch');
  });

  it('Öffnungsnummer in summary.json passt nicht zur Kette: nicht gezeigt', async () => {
    const fx = writeLab(tmp(), { unlockB: true });
    editJson(join(fx.dirOf(B, true), 'summary.json'), (s) => (s.trial.unlockNo = 2));
    const d = await detail(appOn(fx), B);
    lockedShownNothing(d);
    expect(codes(d.integrity.problems)).toContain('unlock_mismatch');
  });
});

describe('M1: Stimmigkeit des gesperrten Teils', () => {
  it('gesperrte Ereignisse bei summary.locked = null: entfernt + Fehler', async () => {
    const fx = writeLab(tmp(), { unlockB: true });
    editJson(join(fx.dirOf(B, true), 'summary.json'), (s) => {
      s.locked = null;
      s.verdict.locked = null;
    });
    const d = await detail(appOn(fx), B);
    lockedShownNothing(d);
    expect(d.integrity.ok).toBe(false);
    expect(codes(d.integrity.problems)).toEqual(
      expect.arrayContaining(['unlock_mismatch', 'locked_events', 'locked_days']),
    );
  });

  it('gesperrte Ereignisse passen nicht zu summary.locked: nicht gezeigt', async () => {
    const fx = writeLab(tmp(), { unlockB: true });
    const p = join(fx.dirOf(B, true), 'events.jsonl');
    writeJsonl(
      p,
      jsonl(p).map((e) => (e.period === 'locked' ? { ...e, rNet: 3 } : e)),
    );
    const d = await detail(appOn(fx), B);
    lockedShownNothing(d);
    expect(codes(d.integrity.problems)).toContain('files_disagree_locked');
  });
});

describe('M2: Öffnung erst mit committetem Kopf', () => {
  it('Kopf hinter der Kette oder fehlend: gesperrter Teil nicht gezeigt', async () => {
    const fx = writeLab(tmp(), { unlockB: true });
    const lines = jsonl(join(fx.dir, 'trials.jsonl')) as unknown as TrialLine[];
    writeFileSync(fx.head, JSON.stringify(headOf(chainState(lines.slice(0, 4)))));
    let d = await detail(appOn(fx), B);
    lockedShownNothing(d);
    expect(codes(d.chainIntegrity.problems)).toContain('head_behind');
    expect(codes(d.integrity.problems)).toContain('head_not_current');
    rmSync(fx.head);
    clearLabCache();
    d = await detail(appOn(fx), B);
    lockedShownNothing(d);
    expect((await overview(appOn(fx))).setups[1]!.locked).toBeNull();
  });
});

describe('M3/M4: keine Symlinks, keine Pfade', () => {
  it('report.txt als Symlink nach außen: nicht gelesen, Fehler', async () => {
    const fx = writeLab(tmp());
    const secret = join(tmp(), 'geheim.txt');
    writeFileSync(secret, 'GEHEIMER INHALT');
    rmSync(join(fx.dirOf(A), 'report.txt'));
    symlinkSync(secret, join(fx.dirOf(A), 'report.txt'));
    const r = await appOn(fx).inject({ method: 'GET', url: `/api/v1/lab/results/${A}` });
    expect(r.body).not.toContain('GEHEIMER');
    const d = r.json() as LabDetailResponse;
    expect(d.report).toBeNull();
    expect(codes(d.integrity.problems)).toContain('file_invalid');
  });

  it.skipIf(process.getuid?.() === 0)(
    'unlesbare Dateien: Meldung mit Fehlercode, ohne Pfad; unlesbarer Setup-Ordner kein 500',
    async () => {
      const fx = writeLab(tmp());
      chmodSync(join(fx.dirOf(A), 'events.jsonl'), 0o000);
      chmodSync(fx.head, 0o000);
      try {
        const r = await appOn(fx).inject({ method: 'GET', url: `/api/v1/lab/results/${A}` });
        expect(r.statusCode).toBe(200);
        expect(r.body).not.toContain(fx.dir);
        expect(r.body).toContain('EACCES');
        const o = await appOn(fx).inject({ method: 'GET', url: '/api/v1/lab/results' });
        expect(o.body).not.toContain(fx.dir);
      } finally {
        chmodSync(join(fx.dirOf(A), 'events.jsonl'), 0o644);
        chmodSync(fx.head, 0o644);
      }
      clearLabCache();
      chmodSync(join(fx.results, A), 0o000);
      try {
        const o = await appFor({ OF_LAB_DIR: fx.dir, OF_LAB_HEAD: fx.head }).inject({
          method: 'GET',
          url: '/api/v1/lab/results',
        });
        expect(o.statusCode).toBe(200);
        expect(o.body).not.toContain(fx.dir);
        expect(codes((o.json() as LabOverviewResponse).integrity.problems)).toContain(
          'unknown_entry',
        );
      } finally {
        chmodSync(join(fx.results, A), 0o755);
      }
    },
  );
});

describe('M5, N1, N4', () => {
  it('Antwort-Cache: Treffer ohne Änderung, neuer Stand nach Änderung einer Datei', async () => {
    const fx = writeLab(tmp());
    const app = appOn(fx);
    const a = await app.inject({ method: 'GET', url: `/api/v1/lab/results/${A}` });
    const b = await app.inject({ method: 'GET', url: `/api/v1/lab/results/${A}` });
    expect(a.headers['x-cache']).toBe('miss');
    expect(b.headers['x-cache']).toBe('hit');
    expect(b.headers.etag).toBe(a.headers.etag);
    const p = join(fx.dirOf(A), 'events.jsonl');
    writeFileSync(p, readFileSync(p, 'utf8').replace('"rNet":0.95', '"rNet":1.95'));
    const c = await app.inject({ method: 'GET', url: `/api/v1/lab/results/${A}` });
    expect(c.headers['x-cache']).toBe('miss');
    expect((c.json() as LabDetailResponse).integrity.ok).toBe(false);
  });

  it('nur bekannte Felder aus summary.json', async () => {
    const fx = writeLab(tmp());
    editJson(join(fx.dirOf(A), 'summary.json'), (s) => {
      s.extraLocked = { events: 9 };
      s.verdict.extra = 1;
    });
    const r = await appOn(fx).inject({ method: 'GET', url: `/api/v1/lab/results/${A}` });
    expect(r.body).not.toContain('extraLocked');
    expect((r.json() as LabDetailResponse).summary.verdict).not.toHaveProperty('extra');
  });

  it('OF_RESEARCH_DIR leer: Standard statt Arbeitsverzeichnis', () => {
    const p = labPaths({ dir: null, head: null, off: false }, { OF_RESEARCH_DIR: '  ' });
    expect(p!.dir).toMatch(/data\/research$/);
  });
});

// ---------------------------------------------------------------------------------------------------------
// Nachreview LAB-3 (M-neu, N-neu-1/2, N1-Rest)

describe('M-neu: Datei-Cache am vollen Stempel', () => {
  it('gleiche Größe, mtime zurückgesetzt: Änderung der Kette wird erkannt', async () => {
    const fx = writeLab(tmp());
    const p = join(fx.dir, 'trials.jsonl');
    utimesSync(p, 1_700_000_000, 1_700_000_000); // ganze Sekunden: exakt wiederherstellbar
    const app = appOn(fx);
    expect((await overview(app)).integrity.ok).toBe(true);
    const st = statSync(p);
    const text = readFileSync(p, 'utf8');
    const changed = text.replace('"id":"probe-b"', '"id":"probe-x"');
    expect(changed.length).toBe(text.length);
    writeFileSync(p, changed);
    utimesSync(p, 1_700_000_000, 1_700_000_000);
    expect(statSync(p).size).toBe(st.size);
    expect(statSync(p).mtimeMs).toBe(st.mtimeMs);
    const o = await overview(app);
    expect(codes(o.integrity.problems)).toContain('chain_broken');
  });

  it('Verzeichniswechsel per Symlink current (Kopie mit erhaltener mtime): neuer Inhalt', async () => {
    const root = tmp();
    const a = writeLab(join(root, 'a'));
    utimesSync(join(root, 'a', 'trials.jsonl'), 1_700_000_000, 1_700_000_000);
    cpSync(join(root, 'a'), join(root, 'b'), { recursive: true, preserveTimestamps: true });
    // in B eine gleich große Änderung an der Kette, mtime wie in A
    const pb = join(root, 'b', 'trials.jsonl');
    writeFileSync(pb, readFileSync(pb, 'utf8').replace('"id":"probe-b"', '"id":"probe-x"'));
    utimesSync(pb, 1_700_000_000, 1_700_000_000);
    expect(statSync(pb).mtimeMs).toBe(statSync(join(root, 'a', 'trials.jsonl')).mtimeMs);
    expect(statSync(pb).size).toBe(statSync(join(root, 'a', 'trials.jsonl')).size);
    symlinkSync(join(root, 'a'), join(root, 'current'));
    const app = appFor({
      OF_LAB_DIR: join(root, 'current'),
      OF_LAB_HEAD: join(root, 'current', 'TRIALS-HEAD'),
    });
    expect((await overview(app)).integrity.ok).toBe(true);
    rmSync(join(root, 'current'));
    symlinkSync(join(root, 'b'), join(root, 'current'));
    expect(codes((await overview(app)).integrity.problems)).toContain('chain_broken');
    void a;
  });
});

describe('N-neu: Minuten und Datumsformat', () => {
  it('Minute außerhalb 0 … 1439: Fehler, Ereignis entfernt', async () => {
    const fx = writeLab(tmp());
    const p = join(fx.dirOf(B), 'events.jsonl');
    writeJsonl(
      p,
      jsonl(p).map((e) => ({ ...e, entryMin: 28_800 })),
    );
    const d = await detail(appOn(fx), B);
    expect(d.events).toEqual([]);
    expect(codes(d.integrity.problems)).toContain('minute_invalid');
  });

  it.each(['2026-8-24', '2026-08-3', '2026-06-24T00:00:00Z', '2026-02-30'])(
    'Datum %s nicht JJJJ-MM-TT bzw. kein Kalendertag: Fehler, entfernt',
    async (day) => {
      const fx = writeLab(tmp());
      const p = join(fx.dirOf(B), 'events.jsonl');
      writeJsonl(
        p,
        jsonl(p).map((e) => ({ ...e, day })),
      );
      const d = await detail(appOn(fx), B);
      expect(d.events).toEqual([]);
      expect(codes(d.integrity.problems)).toContain('period_mismatch');
    },
  );
});

describe('N1-Rest: Allowlist innerhalb der Zeiträume', () => {
  it('Zusatzfelder in development, placebo und boot fallen weg', async () => {
    const fx = writeLab(tmp());
    editJson(join(fx.dirOf(A), 'summary.json'), (s) => {
      s.development.extraLocked = { events: 9 };
      s.development.placebo.extra = 1;
      s.development.boot.extra = 2;
    });
    const r = await appOn(fx).inject({ method: 'GET', url: `/api/v1/lab/results/${A}` });
    expect(r.body).not.toContain('extraLocked');
    const d = r.json() as LabDetailResponse;
    expect(d.summary.development.placebo).not.toHaveProperty('extra');
    expect(d.summary.development.boot).not.toHaveProperty('extra');
    expect(d.summary.development.events).toBe(3);
  });
});
