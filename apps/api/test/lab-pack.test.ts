// Ergebnis-Paket für den Server (LAB-3b, lab/pack.ts): packt nur Kette, Kopf und Ergebnisordner laut Kette, mit
// SHA-256-Liste und Manifest; verweigert bei Integritätsfehlern, Waisen, nicht aktuellem Kopf, gesperrten Daten ohne
// Öffnung, absoluten Pfaden und einem Ausgabeverzeichnis im Forschungsverzeichnis. Synthetisches Labor (lab-fixture.ts).
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { buildLabPack, PackRefused, privacyProblems } from '../src/lab/pack.ts';
import { clearLabCache, labOverview, type LabPaths } from '../src/lab/store.ts';
import { A, B, writeLab, type Fixture } from './lab-fixture.ts';

const roots: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'ofb-lab3b-'));
  roots.push(d);
  return d;
};
afterAll(() => {
  for (const d of roots) rmSync(d, { recursive: true, force: true });
});
afterEach(() => clearLabCache());

const pathsOf = (fx: Fixture): LabPaths => ({
  dir: fx.dir,
  results: fx.results,
  trials: join(fx.dir, 'trials.jsonl'),
  head: fx.head,
});
const now = () => new Date('2026-12-03T12:00:00Z');

function files(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const x of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, x.name);
      if (x.isDirectory()) walk(p);
      else out.push(relative(dir, p));
    }
  };
  walk(dir);
  return out.sort();
}

async function refused(fx: Fixture, out = join(tmp(), 'out')): Promise<string[]> {
  try {
    await buildLabPack({ paths: pathsOf(fx), out, now });
  } catch (e) {
    expect(e).toBeInstanceOf(PackRefused);
    expect(existsSync(out) ? readdirSync(out) : []).toEqual([]);
    return (e as PackRefused).reasons;
  }
  throw new Error('nicht verweigert');
}

describe('Ergebnis-Paket', () => {
  it('stimmiger Stand: nur Kette, Kopf, Ergebnisordner laut Kette; Prüfsummen und Manifest', async () => {
    const fx = writeLab(tmp());
    // Rohdaten neben den Ergebnissen dürfen nie ins Paket
    mkdirSync(join(fx.dir, 'v2', 'BTCUSDT'), { recursive: true });
    writeFileSync(join(fx.dir, 'v2', 'BTCUSDT', 'funding.jsonl'), '{}\n');
    writeFileSync(join(fx.dir, 'notiz.txt'), 'x');
    const out = join(tmp(), 'out');
    const r = await buildLabPack({ paths: pathsOf(fx), out, now });
    expect(r.id).toMatch(/^20261203T120000Z-[0-9a-f]{12}$/);
    expect(r.dir).toBe(join(out, `lab-pack-${r.id}`));
    const fs = files(r.dir);
    expect(fs.filter((f) => !f.startsWith('results/'))).toEqual([
      'MANIFEST.json',
      'SHA256SUMS',
      'TRIALS-HEAD',
      'trials.jsonl',
    ]);
    expect(fs.filter((f) => f.startsWith('results/'))).toHaveLength(4 * 4);
    expect(fs.some((f) => f.includes('v2') || f.includes('notiz'))).toBe(false);
    // SHA256SUMS: jede Datei außer sich selbst, Format von sha256sum -c
    const sums = readFileSync(join(r.dir, 'SHA256SUMS'), 'utf8').trim().split('\n');
    expect(sums).toHaveLength(fs.length - 1);
    for (const line of sums) {
      const [h, p] = line.split('  ') as [string, string];
      expect(
        createHash('sha256')
          .update(readFileSync(join(r.dir, p)))
          .digest('hex'),
      ).toBe(h);
    }
    const m = JSON.parse(readFileSync(join(r.dir, 'MANIFEST.json'), 'utf8'));
    expect(m).toMatchObject({
      format: 'ofb-lab-pack',
      lockedContent: 'none',
      chain: { lines: 4, n: 4, unlocks: 0 },
      files: 18,
    });
    expect(m.folders.map((f: { k: number }) => f.k)).toEqual([1, 2, 3, 4]);
    // keine absoluten Pfade im Paket
    for (const f of fs) expect(readFileSync(join(r.dir, f), 'utf8')).not.toContain(fx.dir);
    // Dateien byte-gleich zum Original, Paket mit derselben API-Prüfung stimmig
    expect(readFileSync(join(r.dir, 'trials.jsonl'))).toEqual(
      readFileSync(join(fx.dir, 'trials.jsonl')),
    );
    const o = await labOverview({
      dir: r.dir,
      results: join(r.dir, 'results'),
      trials: join(r.dir, 'trials.jsonl'),
      head: join(r.dir, 'TRIALS-HEAD'),
    });
    expect(o.integrity).toEqual({ ok: true, problems: [] });
    expect(o.setups.map((s) => s.setupHash)).toEqual([A, B]);
  });

  it('mit gültiger Öffnung: gesperrter Teil im Paket und im Manifest benannt', async () => {
    const fx = writeLab(tmp(), { unlockB: true });
    const r = await buildLabPack({ paths: pathsOf(fx), out: join(tmp(), 'out'), now });
    expect(r.manifest.lockedContent).toBe('opened-only');
    expect(r.manifest.folders.filter((f) => f.lockedPart).map((f) => f.dir)).toEqual([
      'lab-2b.2_0123456789abcdef_geoeffnet',
    ]);
  });

  it('verweigert: veränderte Kette', async () => {
    const fx = writeLab(tmp());
    const p = join(fx.dir, 'trials.jsonl');
    writeFileSync(p, readFileSync(p, 'utf8').replace('"id":"probe-b"', '"id":"probe-x"'));
    expect((await refused(fx)).join(' ')).toContain('chain_broken');
  });

  it('verweigert: Kopf nicht auf Stand der Kette', async () => {
    const fx = writeLab(tmp());
    const h = JSON.parse(readFileSync(fx.head, 'utf8'));
    const lines = readFileSync(join(fx.dir, 'trials.jsonl'), 'utf8').trim().split('\n');
    writeFileSync(
      fx.head,
      JSON.stringify({ ...h, lines: 3, n: 3, head: JSON.parse(lines[2]!).hash }),
    );
    expect((await refused(fx)).join(' ')).toMatch(/head_behind|nicht auf Stand/);
  });

  it('verweigert: gesperrte Daten ohne Öffnung', async () => {
    const fx = writeLab(tmp(), { lockedWithoutUnlock: true });
    expect((await refused(fx)).join(' ')).toMatch(/locked/);
  });

  it('verweigert: Ordner ohne Ketteneintrag', async () => {
    const fx = writeLab(tmp());
    cpSync(fx.dirOf(A), join(fx.results, A, 'lab-2b.1_00000000000000aa'), { recursive: true });
    expect((await refused(fx)).join(' ')).toMatch(/ohne Ketteneintrag|not_in_chain/);
  });

  it('verweigert: absoluter Pfad dieses Rechners in einer Datei', async () => {
    const fx = writeLab(tmp());
    writeFileSync(join(fx.dirOf(A), 'report.txt'), `Bericht aus ${fx.dir}\n`);
    expect((await refused(fx)).join(' ')).toMatch(
      /Pfad, Benutzer- oder Rechnername|absoluter Pfad/,
    );
  });

  it('verweigert: Ausgabe im Forschungsverzeichnis', async () => {
    const fx = writeLab(tmp());
    expect((await refused(fx, join(fx.dir, 'packs'))).join(' ')).toContain('Forschungsverzeichnis');
  });

  it.each([
    'Quelle: /Volumes/Daten/x',
    'Pfad "/home/someone/x"',
    'log=/var/folders/ab/cd/T/x',
    'Datei C:\\Daten\\x',
    'von ranky@MacBook',
    'Kontakt jemand@example.org',
  ])('verweigert: fremde Rechner-Angabe „%s"', async (txt) => {
    const fx = writeLab(tmp());
    writeFileSync(join(fx.dirOf(A), 'report.txt'), `Bericht\n${txt}\n`);
    expect((await refused(fx)).join(' ')).toMatch(/enthält/);
  });

  it('verweigert: Rechnername dieses Rechners', async () => {
    const fx = writeLab(tmp());
    writeFileSync(join(fx.dirOf(A), 'report.txt'), `Bericht auf ${hostname()}\n`);
    expect((await refused(fx)).join(' ')).toMatch(/Rechnername/);
  });

  it('Muster ohne Fehlalarm bei gewöhnlichem Berichtstext', () => {
    const ok = [
      'Setup-Labor – Bericht (Kommandozeile, LAB-2b). Analysewerkzeug, keine Anlageberatung.',
      'Daten        Forschungsbasis v2 2025-01-01 … 2026-08-31 (BTCUSDT 604/608 nutzbar)',
      'Ausgänge: Ziel 154, invalidiert 162, Zeit 129 · 1/2 · 90 % · R/Tag',
      '{"kind":"vp_val","price":8503500}',
    ];
    for (const t of ok) expect(privacyProblems(t, ['/x/research'])).toEqual([]);
  });
});
