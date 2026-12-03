// Labor-Kommandozeile (KONZEPT-DAILY-BIAS §4.1, §3.3, §3.5) auf einer synthetischen Forschungsbasis in einem
// Testverzeichnis: Zählen mit Hash-Kette und Kettenkopf (nie der Zähler im Repo), Trockenlauf ohne Ergebnis,
// bitgleicher Bericht, Sperre (gesperrte/Vorwärts-Tage werden ohne Öffnung nicht einmal gelesen),
// Öffnung mit Rückfrage und Budget, Kopf-Prüfung, Funding-Lücken (Review 13 N3), compare.
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { formatDay, parseDay } from '@orderflow/core';
import { rng, verdictOf, type LabRunResult } from '@orderflow/core/lab';
import { describe, expect, it } from 'vitest';
import { tmpDir } from '../../importer/test/helpers.ts';
import { RESEARCH_FORMAT, RESEARCH_VERSION, serialize, type ResearchDay } from '../src/day.ts';
import { labMain, type LabIo } from '../src/lab.ts';
import { guardTestPaths, REPO_HEAD } from '../src/lab/trials.ts';
import { defaultResearchDir, mainRepoRoot, realResearchDir } from '../src/paths.ts';
import { dayFile, symbolDir } from '../src/writer.ts';

const SYM = 'BTCUSDT';

/** der einzige Versuchsordner results/<hash>/<kern>_<daten>/ */
function only(dir: string): string {
  const xs = readdirSync(dir);
  expect(xs).toHaveLength(1);
  expect(xs[0]).toMatch(/^lab-[0-9a-z.]+_[0-9a-f]{16}(_geoeffnet)?$/);
  return join(dir, xs[0]!);
}

/** Irrfahrt-Tag als Forschungsdatei (Format 2). */
function researchDay(
  day: string,
  start: number,
  seed: number,
  sym = SYM,
): { d: ResearchDay; close: number } {
  const r = rng(seed);
  const q = (x: number) => Math.round(x / 10) * 10;
  const k = {
    o: [] as number[],
    h: [] as number[],
    l: [] as number[],
    c: [] as number[],
    v: [] as number[],
    tb: [] as number[],
  };
  const vp = new Map<number, [number, number]>();
  let p = start;
  for (let m = 0; m < 1440; m++) {
    const o = q(p);
    let hi = o;
    let lo = o;
    for (let s = 0; s < 4; s++) {
      p *= 1 + 0.0003 * (r() + r() + r() - 1.5) * 2;
      hi = Math.max(hi, q(p));
      lo = Math.min(lo, q(p));
    }
    const v = 100 + Math.floor(r() * 100);
    const tb = Math.floor(v * r());
    k.o.push(o);
    k.h.push(hi);
    k.l.push(lo);
    k.c.push(q(p));
    k.v.push(v);
    k.tb.push(tb);
    for (let row = Math.floor(lo / 1000); row <= Math.floor(hi / 1000); row++) {
      const x = vp.get(row) ?? [0, 0];
      x[0] += tb;
      x[1] += v - tb;
      vp.set(row, x);
    }
  }
  const rows = [...vp.keys()].sort((a, b) => a - b);
  const d: ResearchDay = {
    format: RESEARCH_FORMAT,
    version: RESEARCH_VERSION,
    symbol: sym,
    day,
    regime: day >= '2026-06-10' ? 'B' : 'A',
    units: { priceDecimals: 2, qtyDecimals: 3, tickRefUnits: 10, vpRowPx: 1000 },
    sources: { agg: { path: 'x', sha256: 'x' }, kline: { path: 'x', sha256: 'x' } },
    quality: {
      counts: { exact: 1440, shift: 0, mismatch: 0, missing: 0, edge_pending: 0 },
      klineMissing: 0,
      aggMinutes: 1440,
      tailLossPct: 0,
      extraBad: [],
      edge0Pending: false,
      edge1439Pending: false,
    },
    usable: true,
    excluded: [],
    cls: new Array(1440).fill(1),
    kline: k,
    agg: {
      o: k.o,
      h: k.h,
      l: k.l,
      c: k.c,
      buy: k.tb,
      sell: k.v.map((v, i) => v - k.tb[i]!),
      dFromHigh: k.v.map(() => 0),
      dFromLow: k.v.map(() => 0),
    },
    vp: {
      px: rows.map((x) => x * 1000),
      buy: rows.map((x) => vp.get(x)![0]),
      sell: rows.map((x) => vp.get(x)![1]),
    },
  };
  return { d, close: q(p) };
}

interface Base {
  research: string;
  days: string[];
}

/** Forschungsbasis: 2025-01-01 … 2025-05-31 und 2026-08-01 … 2026-09-15 (dazu kaputte Vorwärts-Tage). */
function makeBase(
  o: {
    fundingGap?: boolean;
    corruptLocked?: boolean;
    start?: number;
    oi?: number;
    /** Symbol und Ziel-Basis (für Basen mit mehreren Symbolen) */
    sym?: string;
    research?: string;
  } = {},
): Base {
  const SYM = o.sym ?? 'BTCUSDT';
  const research = o.research ?? tmpDir('lab-');
  const dir = symbolDir(research, SYM);
  mkdirSync(dir, { recursive: true });
  const manifest: string[] = [];
  const days: string[] = [];
  let px = o.start ?? 10_000_000;
  const ranges: [string, string][] = [
    ['2025-01-01', '2025-05-31'],
    ['2026-08-01', '2026-09-15'],
  ];
  for (const [a, b] of ranges)
    for (let i = parseDay(a); i <= parseDay(b); i++) {
      const day = formatDay(i);
      const { d, close } = researchDay(day, px, i, SYM);
      px = close;
      const { text, sha256 } = serialize(d);
      const path = dayFile(research, SYM, day);
      mkdirSync(join(path, '..'), { recursive: true });
      const gz = gzipSync(Buffer.from(text));
      writeFileSync(path, o.corruptLocked && day >= '2026-09-01' ? Buffer.from('kaputt') : gz);
      manifest.push(
        JSON.stringify({
          day,
          file: `${day.slice(0, 4)}/${SYM}-${day}.json.gz`,
          sha256,
          usable: true,
          excluded: [],
        }),
      );
      days.push(day);
    }
  // Vorwärts-Zeitraum: kaputte Dateien – dürfen nie gelesen werden
  for (const day of ['2026-12-01', '2026-12-02']) {
    const path = dayFile(research, SYM, day);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, 'kaputt');
    manifest.push(
      JSON.stringify({ day, file: 'x', sha256: '0'.repeat(64), usable: true, excluded: [] }),
    );
  }
  writeFileSync(join(dir, 'manifest.jsonl'), manifest.join('\n') + '\n');
  // Funding alle 8 h 2025-01-01 … 2026-12-31
  const lines: string[] = [];
  for (let t = Date.UTC(2025, 0, 1); t < Date.UTC(2027, 0, 1); t += 8 * 3_600_000)
    lines.push(
      JSON.stringify({
        ts: t,
        calcTime: t + 5,
        rate: '0.0001',
        intervalH: 8,
        availableAt: t + 300_000,
      }),
    );
  const text = lines.join('\n') + '\n';
  writeFileSync(join(dir, 'funding.jsonl'), text);
  writeFileSync(
    join(dir, 'funding-manifest.json'),
    JSON.stringify({
      format: 'ofb-research-funding',
      version: 2,
      symbol: SYM,
      from: '2025-01',
      to: '2026-12',
      rows: lines.length,
      sha256: createHash('sha256').update(text).digest('hex'),
      intervals: [8],
      gaps: o.fundingGap ? ['2025-03: 1 fehlt'] : [],
      seriesGaps: [],
      months: [],
    }),
  );
  if (o.oi !== undefined) {
    // OI alle 5 min 2025-01-01 … 2026-12-31 (Irrfahrt mit Startwert o.oi)
    const r = rng(o.oi);
    let x = 1_000_000;
    const oi: string[] = [];
    for (let t = Date.UTC(2025, 0, 1); t < Date.UTC(2027, 0, 1); t += 300_000) {
      x = Math.round(x * (1 + (r() - 0.5) * 0.004));
      oi.push(JSON.stringify({ ts: t, oi: x, availableAt: t + 300_000 }));
    }
    const ot = oi.join('\n') + '\n';
    writeFileSync(join(dir, 'oi.jsonl'), ot);
    writeFileSync(
      join(dir, 'oi-manifest.json'),
      JSON.stringify({
        format: 'ofb-research-oi',
        version: 1,
        symbol: SYM,
        rows: oi.length,
        sha256: createHash('sha256').update(ot).digest('hex'),
      }),
    );
  }
  return { research, days };
}

function setupFile(dir: string, over: object = {}): string {
  const p = join(
    dir,
    `s-${Object.keys(over).join('-') || 'base'}-${Math.floor(Math.random() * 1e9)}.json`,
  );
  writeFileSync(
    p,
    JSON.stringify({
      id: 'va-edge-touch',
      version: 1,
      symbols: [SYM],
      context: [],
      zone: { kinds: ['vp_vah', 'vp_val', 'tpo_vah', 'tpo_val'], minConfluence: 1 },
      approach: 'both',
      trigger: { kind: 'touch' },
      invalidation: { kind: 'zone_edge', bufferAtr: 0.25 },
      extraExit: null,
      target: { kind: 'r', r: 1 },
      watch: false,
      chart: false,
      ...over,
    }),
  );
  return p;
}

function io(answer = '') {
  const out: string[] = [];
  const err: string[] = [];
  const x: LabIo = {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    ask: async () => answer,
    now: () => new Date('2026-12-02T12:00:00Z'),
  };
  return { x, out, err };
}

function opts(b: Base, work: string) {
  return [
    '--research',
    b.research,
    '--results',
    join(work, 'results'),
    '--trials',
    join(work, 'trials.jsonl'),
    '--head',
    join(work, 'TRIALS-HEAD'),
  ];
}

const base = makeBase();

describe('lab validate', () => {
  it('OK mit Hashes; ungültig → Exit 3', async () => {
    const w = tmpDir('labw-');
    const a = io();
    expect(await labMain(['validate', setupFile(w)], a.x)).toBe(0);
    expect(a.out[0]).toMatch(/Setup-Hash [0-9a-f]{64}/);
    const b = io();
    expect(await labMain(['validate', setupFile(w, { target: { kind: 'r', r: 5 } })], b.x)).toBe(3);
    expect(b.err.join()).toMatch(/target\.r/);
  });
});

describe('lab run', () => {
  it('zählt einen neuen Hash einmal, schreibt Kopf und Ergebnis; Wiederholung: Bericht bitgleich, nicht neu gezählt', async () => {
    const w = tmpDir('labw-');
    const f = setupFile(w);
    const a = io();
    expect(await labMain(['run', f, ...opts(base, w)], a.x)).toBe(0);
    const report = a.out.join('\n');
    expect(report).toMatch(/Versuch 1 von 1/);
    // Testpfad außerhalb des Repo-Standards: gekennzeichnet und gewarnt (Review S2)
    expect(report).toMatch(/nicht gezählt – Testpfad/);
    expect(a.err.join()).toMatch(/außerhalb des Standards/);
    const trials = readFileSync(join(w, 'trials.jsonl'), 'utf8').trim().split('\n');
    expect(trials).toHaveLength(1);
    const head = JSON.parse(readFileSync(join(w, 'TRIALS-HEAD'), 'utf8'));
    expect(head).toMatchObject({ lines: 1, n: 1, unlocks: 0 });
    const hash = JSON.parse(trials[0]!).setupHash as string;
    for (const x of ['summary.json', 'events.jsonl', 'days.jsonl', 'report.txt'])
      expect(existsSync(join(only(join(w, 'results', hash)), x))).toBe(true);
    const b = io();
    expect(await labMain(['run', f, ...opts(base, w)], b.x)).toBe(0);
    expect(b.out.join('\n')).toBe(report);
    expect(readFileSync(join(w, 'trials.jsonl'), 'utf8').trim().split('\n')).toHaveLength(1);
    expect(readFileSync(join(only(join(w, 'results', hash)), 'report.txt'), 'utf8')).toBe(report);
    // gleiche Logik unter anderem Namen = dasselbe Setup
    const c = io();
    expect(
      await labMain(['run', setupFile(w, { id: 'anders', version: 3 }), ...opts(base, w)], c.x),
    ).toBe(0);
    expect(readFileSync(join(w, 'trials.jsonl'), 'utf8').trim().split('\n')).toHaveLength(1);
    // andere Stufe = neuer Versuch
    const d = io();
    expect(
      await labMain(
        [
          'run',
          setupFile(w, { invalidation: { kind: 'zone_edge', bufferAtr: 0.15 } }),
          ...opts(base, w),
        ],
        d.x,
      ),
    ).toBe(0);
    expect(d.out.join('\n')).toMatch(/Versuch 2 von 2/);
  }, 120_000);

  it('andere Daten = neuer Versuch mit Vorgänger; altes Ergebnis bleibt (Review E4)', async () => {
    const w = tmpDir('labw-');
    const f = setupFile(w);
    expect(await labMain(['run', f, ...opts(base, w)], io().x)).toBe(0);
    const other = makeBase({ start: 10_500_000 });
    const b = io();
    expect(await labMain(['run', f, ...opts(other, w)], b.x)).toBe(0);
    expect(b.out.join('\n')).toMatch(/Versuch 2 von 2/);
    expect(b.out.join('\n')).toMatch(/Vorgänger: Versuch 1 desselben Setups/);
    const hash = JSON.parse(readFileSync(join(w, 'trials.jsonl'), 'utf8').split('\n')[0]!)
      .setupHash as string;
    expect(readdirSync(join(w, 'results', hash))).toHaveLength(2);
    // Wiederholung mit den ersten Daten zählt nicht erneut
    expect(await labMain(['run', f, ...opts(base, w)], io().x)).toBe(0);
    expect(readFileSync(join(w, 'trials.jsonl'), 'utf8').trim().split('\n')).toHaveLength(2);
  }, 120_000);

  it('M2: Testpfade auf der echten Forschungsbasis nur für gezählte Versuche (Exit 6), synthetische Basen frei', async () => {
    const real = makeBase();
    const w = tmpDir('labw-');
    const f = setupFile(w);
    // „echte" Kette: ein gezählter Versuch (hier im Testverzeichnis gerechnet, die Basis ist noch nicht Standard)
    expect(await labMain(['run', f, ...opts(real, w)], io().x)).toBe(0);
    writeFileSync(join(real.research, 'trials.jsonl'), readFileSync(join(w, 'trials.jsonl')));
    const old = process.env.OF_LAB_REAL_RESEARCH_DIR;
    process.env.OF_LAB_REAL_RESEARCH_DIR = real.research; // diese Basis gilt jetzt als die echte (nur in Tests)
    try {
      // Wiederholung des gezählten Versuchs mit Kopien: erlaubt
      const w2 = tmpDir('labw-');
      expect(await labMain(['run', f, ...opts(real, w2)], io().x)).toBe(0);
      // anderer Versuch mit Testpfaden auf der echten Basis: Abbruch, nichts geschrieben
      const w3 = tmpDir('labw-');
      const a = io();
      expect(
        await labMain(['run', setupFile(w3, { approach: 'from_below' }), ...opts(real, w3)], a.x),
      ).toBe(6);
      expect(a.err.join()).toMatch(/kein gezählter Versuch/);
      expect(a.out.join()).toBe('');
      expect(existsSync(join(w3, 'trials.jsonl'))).toBe(false);
      expect(existsSync(join(w3, 'results'))).toBe(false);
      // Trockenlauf bleibt erlaubt
      expect(
        await labMain(
          ['run', setupFile(w3, { approach: 'from_below' }), '--dry-run', ...opts(real, w3)],
          io().x,
        ),
      ).toBe(0);
      // Symlink und Kopie der echten Basis gelten als echt (Nachreview N-A: Inhalt, nicht Pfad)
      const link = join(tmpDir('lablink-'), 'basis');
      symlinkSync(real.research, link);
      const copy = join(tmpDir('labcopy-'), 'basis');
      cpSync(real.research, copy, { recursive: true });
      for (const research of [link, copy]) {
        const w5 = tmpDir('labw-');
        const b = io();
        const s5 = setupFile(w5, { approach: 'from_below' });
        expect(await labMain(['run', s5, ...opts({ ...real, research }, w5)], b.x)).toBe(6);
        expect(b.err.join()).toMatch(/kein gezählter Versuch/);
        expect(existsSync(join(w5, 'results'))).toBe(false);
        // Wiederholung des gezählten Versuchs bleibt erlaubt
        const w6 = tmpDir('labw-');
        expect(await labMain(['run', f, ...opts({ ...real, research }, w6)], io().x)).toBe(0);
      }
      // eine andere (synthetische) Basis mit anderem Fingerabdruck bleibt frei
      const other = makeBase({ start: 10_700_000 });
      const w4 = tmpDir('labw-');
      expect(
        await labMain(
          ['run', setupFile(w4, { approach: 'from_below' }), ...opts(other, w4)],
          io().x,
        ),
      ).toBe(0);
    } finally {
      if (old === undefined) delete process.env.OF_LAB_REAL_RESEARCH_DIR;
      else process.env.OF_LAB_REAL_RESEARCH_DIR = old;
    }
  }, 180_000);

  it('N-D: Symbol-Teilmenge einer Kopie und umgelenktes OF_RESEARCH_DIR mit Symlink → Exit 6', async () => {
    // echte Basis mit zwei Symbolen; gezählt wurde ein Setup über beide
    const real = makeBase();
    makeBase({ sym: 'ETHUSDT', research: real.research, start: 200_000 });
    const w = tmpDir('labw-');
    const both = setupFile(w, { symbols: ['BTCUSDT', 'ETHUSDT'] });
    expect(await labMain(['run', both, ...opts(real, w)], io().x)).toBe(0);
    writeFileSync(join(real.research, 'trials.jsonl'), readFileSync(join(w, 'trials.jsonl')));
    const oldReal = process.env.OF_LAB_REAL_RESEARCH_DIR;
    const oldStd = process.env.OF_RESEARCH_DIR;
    process.env.OF_LAB_REAL_RESEARCH_DIR = real.research;
    try {
      // (1) unveränderte Kopie, neues Setup nur mit BTCUSDT: Fingerabdruck nie gezählt, Tagesdateien aber echt
      const copy = join(tmpDir('labcopy-'), 'basis');
      cpSync(real.research, copy, { recursive: true });
      const w1 = tmpDir('labw-');
      const a = io();
      const btc = setupFile(w1, { symbols: ['BTCUSDT'], approach: 'from_above' });
      expect(await labMain(['run', btc, ...opts({ ...real, research: copy }, w1)], a.x)).toBe(6);
      expect(existsSync(join(w1, 'results'))).toBe(false);
      // (2) OF_RESEARCH_DIR auf ein leeres Verzeichnis umgelenkt + --research auf einen Symlink der echten Basis
      process.env.OF_RESEARCH_DIR = tmpDir('labempty-');
      const link = join(tmpDir('lablink-'), 'basis');
      symlinkSync(real.research, link);
      const w2 = tmpDir('labw-');
      const b = io();
      expect(await labMain(['run', btc, ...opts({ ...real, research: link }, w2)], b.x)).toBe(6);
      expect(b.err.join()).toMatch(/kein gezählter Versuch/);
      expect(existsSync(join(w2, 'results'))).toBe(false);
    } finally {
      if (oldReal === undefined) delete process.env.OF_LAB_REAL_RESEARCH_DIR;
      else process.env.OF_LAB_REAL_RESEARCH_DIR = oldReal;
      if (oldStd === undefined) delete process.env.OF_RESEARCH_DIR;
      else process.env.OF_RESEARCH_DIR = oldStd;
    }
  }, 180_000);

  it('N-D: die echte Basis kommt aus dem Hauptrepo, nicht aus OF_RESEARCH_DIR', () => {
    const oldReal = process.env.OF_LAB_REAL_RESEARCH_DIR;
    const oldStd = process.env.OF_RESEARCH_DIR;
    delete process.env.OF_LAB_REAL_RESEARCH_DIR;
    process.env.OF_RESEARCH_DIR = tmpDir('labother-');
    try {
      expect(realResearchDir()).toBe(join(mainRepoRoot()!, 'data', 'research'));
      expect(realResearchDir()).not.toBe(defaultResearchDir());
    } finally {
      if (oldReal !== undefined) process.env.OF_LAB_REAL_RESEARCH_DIR = oldReal;
      if (oldStd === undefined) delete process.env.OF_RESEARCH_DIR;
      else process.env.OF_RESEARCH_DIR = oldStd;
    }
  });

  it('Testpfade ohne eigenes --results: Abbruch, bevor etwas geschrieben wird (Nachreview S-B)', async () => {
    const w = tmpDir('labw-');
    const a = io();
    const args = [
      'run',
      setupFile(w),
      '--research',
      base.research,
      '--trials',
      join(w, 't.jsonl'),
      '--head',
      join(w, 'H'),
    ];
    expect(await labMain(args, a.x)).toBe(2);
    expect(a.err.join()).toMatch(/eigenes --results Pflicht/);
    expect(existsSync(join(w, 't.jsonl'))).toBe(false);
    expect(existsSync(join(w, 'H'))).toBe(false);
    expect(existsSync(join(base.research, 'results'))).toBe(false);
  });

  it('geändertes Ergebnis bei gleichem Versuch: Abbruch Exit 5, nichts überschrieben (Nachreview S-A)', async () => {
    const w = tmpDir('labw-');
    const f = setupFile(w);
    expect(await labMain(['run', f, ...opts(base, w)], io().x)).toBe(0);
    const hash = JSON.parse(readFileSync(join(w, 'trials.jsonl'), 'utf8')).setupHash as string;
    const ev = join(only(join(w, 'results', hash)), 'events.jsonl');
    const changed = readFileSync(ev, 'utf8').replace(/"rGross":/, '"rGross":0.5+');
    writeFileSync(ev, changed);
    const trials = readFileSync(join(w, 'trials.jsonl'), 'utf8');
    const b = io();
    expect(await labMain(['run', f, ...opts(base, w)], b.x)).toBe(5);
    expect(b.err.join()).toMatch(/LAB_CORE_REVISION/);
    expect(b.out.join()).toBe('');
    expect(readFileSync(ev, 'utf8')).toBe(changed);
    expect(readFileSync(join(w, 'trials.jsonl'), 'utf8')).toBe(trials);
  }, 120_000);

  it('vorhandener Ordner unvollständig, beschädigt oder mit anderem Kurzergebnis: Abbruch Exit 5 (G1)', async () => {
    const w = tmpDir('labw-');
    const f = setupFile(w);
    expect(await labMain(['run', f, ...opts(base, w)], io().x)).toBe(0);
    const hash = JSON.parse(readFileSync(join(w, 'trials.jsonl'), 'utf8')).setupHash as string;
    const dir = only(join(w, 'results', hash));
    const sum = join(dir, 'summary.json');
    const good = readFileSync(sum, 'utf8');
    // Kurzergebnis anders (z. B. Bootstrap), Ereignisse gleich
    const j = JSON.parse(good);
    j.development.boot.blockLen = 11;
    writeFileSync(sum, JSON.stringify(j));
    const a = io();
    expect(await labMain(['run', f, ...opts(base, w)], a.x)).toBe(5);
    expect(a.err.join()).toMatch(/summary\.json \(Inhalt ohne Zählerstand\)/);
    // nur zählerabhängige Angaben anders (N, Etikett-Stand): erlaubt
    const k = JSON.parse(good);
    k.trial.n = 99;
    k.verdict = {
      ...verdictOf(k as LabRunResult, { k: null, n: 99, unlocksUsed: 0, unlockNo: null }),
      atN: 99,
    };
    writeFileSync(sum, JSON.stringify(k));
    expect(await labMain(['run', f, ...opts(base, w)], io().x)).toBe(0);
    // gespeichertes Etikett passt nicht zu den heutigen Etikettenregeln beim gespeicherten N (Guards2 H1)
    const e = JSON.parse(good);
    e.verdict.label = e.verdict.label === 'unauffällig' ? 'zu wenige Fälle' : 'unauffällig';
    writeFileSync(sum, JSON.stringify(e));
    const d = io();
    expect(await labMain(['run', f, ...opts(base, w)], d.x)).toBe(5);
    expect(d.err.join()).toMatch(/Etikettenregeln/);
    // beschädigt
    writeFileSync(sum, '{kaputt');
    const b = io();
    expect(await labMain(['run', f, ...opts(base, w)], b.x)).toBe(5);
    expect(b.err.join()).toMatch(/beschädigt.*umbenennen oder entfernen/s);
    expect(readFileSync(sum, 'utf8')).toBe('{kaputt');
    // unvollständig
    writeFileSync(sum, good);
    rmSync(join(dir, 'report.txt'));
    const c = io();
    expect(await labMain(['run', f, ...opts(base, w)], c.x)).toBe(5);
    expect(c.err.join()).toMatch(/unvollständig \(fehlt: report\.txt\)/);
    expect(existsSync(join(dir, 'report.txt'))).toBe(false);
    // bewusst repariert: Ordner entfernt → neu geschrieben, Zähler unverändert
    rmSync(dir, { recursive: true });
    expect(await labMain(['run', f, ...opts(base, w)], io().x)).toBe(0);
    expect(readFileSync(join(w, 'trials.jsonl'), 'utf8').trim().split('\n')).toHaveLength(1);
  }, 120_000);

  it('compare nach einer Öffnung ohne neuen Lauf: verständliche Meldung', async () => {
    const w = tmpDir('labw-');
    expect(await labMain(['run', setupFile(w), ...opts(base, w)], io().x)).toBe(0);
    const hash = JSON.parse(readFileSync(join(w, 'trials.jsonl'), 'utf8')).setupHash as string;
    expect(await labMain(['unlock', hash, '--yes', ...opts(base, w)], io().x)).toBe(0);
    const c = io();
    expect(await labMain(['compare', hash, hash, ...opts(base, w)], c.x)).toBe(2);
    expect(c.err.join()).toMatch(/seit der Öffnung wurde noch nicht gerechnet/);
  }, 120_000);

  it('Trockenlauf: zählt nicht, zeigt und schreibt kein Ergebnis', async () => {
    const w = tmpDir('labw-');
    const a = io();
    expect(await labMain(['run', setupFile(w), '--dry-run', ...opts(base, w)], a.x)).toBe(0);
    expect(a.out.join('\n')).toMatch(/TROCKENLAUF .* nicht gezählt/);
    expect(a.out.join('\n')).not.toMatch(/Etikett|Mittleres R/);
    expect(existsSync(join(w, 'trials.jsonl'))).toBe(false);
    expect(existsSync(join(w, 'TRIALS-HEAD'))).toBe(false);
    expect(existsSync(join(w, 'results'))).toBe(false);
  }, 60_000);

  it('verweigert einen Zähler, der kürzer ist als der Kopf', async () => {
    const w = tmpDir('labw-');
    const f = setupFile(w);
    expect(await labMain(['run', f, ...opts(base, w)], io().x)).toBe(0);
    rmSync(join(w, 'trials.jsonl'));
    const b = io();
    expect(await labMain(['run', f, ...opts(base, w)], b.x)).toBe(4);
    expect(b.err.join()).toMatch(/kürzer|Zeilen/);
  }, 60_000);

  it('bricht bei Funding-Lücken im Manifest ab', async () => {
    const g = makeBase({ fundingGap: true });
    const w = tmpDir('labw-');
    const a = io();
    expect(await labMain(['run', setupFile(w), ...opts(g, w)], a.x)).toBe(4);
    expect(a.err.join()).toMatch(/Funding hat Lücken/);
    expect(existsSync(join(w, 'trials.jsonl'))).toBe(false);
  }, 60_000);
});

describe('Sperre und Öffnung', () => {
  it('ohne Öffnung werden gesperrte und Vorwärts-Tage nicht gelesen (kaputte Dateien stören nicht)', async () => {
    const g = makeBase({ corruptLocked: true });
    const w = tmpDir('labw-');
    const a = io();
    expect(await labMain(['run', setupFile(w), ...opts(g, w)], a.x)).toBe(0);
    expect(a.out.join('\n')).toMatch(/Gesperrter Zeitraum 2026-09-01 … 2026-11-30: gesperrt/);
    const hash = JSON.parse(readFileSync(join(w, 'trials.jsonl'), 'utf8')).setupHash as string;
    const ev = readFileSync(join(only(join(w, 'results', hash)), 'events.jsonl'), 'utf8');
    expect(ev).not.toMatch(/"day":"2026-09/);
  }, 60_000);

  it('Öffnung: Rückfrage, dann gesperrter Zeitraum getrennt; je Familie eine; Vorwärts-Zeitraum nie', async () => {
    const w = tmpDir('labw-');
    const f = setupFile(w);
    expect(await labMain(['run', f, ...opts(base, w)], io().x)).toBe(0);
    const hash = JSON.parse(readFileSync(join(w, 'trials.jsonl'), 'utf8')).setupHash as string;
    // Rückfrage nicht bestätigt → nichts geändert
    const no = io('nein');
    expect(await labMain(['unlock', hash, ...opts(base, w)], no.x)).toBe(1);
    expect(readFileSync(join(w, 'trials.jsonl'), 'utf8').trim().split('\n')).toHaveLength(1);
    const yes = io('öffnen');
    expect(await labMain(['unlock', hash, ...opts(base, w)], yes.x)).toBe(0);
    expect(yes.out.join()).toMatch(/Öffnung 1 von 10/);
    expect(JSON.parse(readFileSync(join(w, 'TRIALS-HEAD'), 'utf8'))).toMatchObject({
      lines: 2,
      n: 1,
      unlocks: 1,
    });
    const r = io();
    expect(await labMain(['run', f, ...opts(base, w)], r.x)).toBe(0);
    const rep = r.out.join('\n');
    expect(rep).toMatch(/geöffnet \(Öffnung 1 von 10\)/);
    expect(rep).toMatch(/== Gesperrter Zeitraum 2026-09-01 … 2026-11-30/);
    // gleiche Familie (nur eine Stufe anders) kann nicht erneut öffnen
    const f2 = setupFile(w, { target: { kind: 'r', r: 2 } });
    expect(await labMain(['run', f2, ...opts(base, w)], io().x)).toBe(0);
    const h2 = JSON.parse(readFileSync(join(w, 'trials.jsonl'), 'utf8').trim().split('\n')[2]!)
      .setupHash as string;
    const fam = io();
    expect(await labMain(['unlock', h2, '--yes', ...opts(base, w)], fam.x)).toBe(3);
    expect(fam.err.join()).toMatch(/Familie/);
  }, 120_000);
});

describe('lab run: Nachbar-Setups und Daten je Setup (LAB-2b)', () => {
  const ABS = { kind: 'absorption', windowMin: 30, quantile: 0.8 };
  const lines = (w: string) =>
    readFileSync(join(w, 'trials.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map(
        (l) => JSON.parse(l) as { setupHash: string; role: string; of: string | null; id: string },
      );

  it('Setup mit Filter und Kerzen-Auslöser: drei gezählte Versuche, drei Ergebnisordner, Spalten im Bericht', async () => {
    const w = tmpDir('labw-');
    const a = io();
    const f = setupFile(w, { context: [{ kind: 'trend7', is: 'with' }], trigger: ABS });
    expect(await labMain(['run', f, ...opts(base, w)], a.x)).toBe(0);
    const ls = lines(w);
    expect(ls.map((l) => l.role)).toEqual(['setup', 'no_filter', 'no_trigger']);
    expect(ls[1]).toMatchObject({ of: ls[0]!.setupHash, id: 'va-edge-touch-ohne-filter' });
    expect(ls[2]).toMatchObject({ of: ls[0]!.setupHash, id: 'va-edge-touch-touch' });
    for (const l of ls) only(join(w, 'results', l.setupHash));
    const rep = a.out.join('\n');
    expect(rep).toMatch(/Ohne Kontextfilter: \d+ Ereignisse an \d+ Tagen/);
    expect(rep).toMatch(/Ohne Auslöser \(touch\): \d+ Ereignisse an \d+ Tagen/);
    expect(rep).toMatch(/Versuch 1 von 3/);
    const nbRep = readFileSync(
      join(only(join(w, 'results', ls[1]!.setupHash)), 'report.txt'),
      'utf8',
    );
    expect(nbRep).toMatch(new RegExp(`Nachbar-Setup von ${ls[0]!.setupHash}`));
    expect(nbRep).toMatch(/Versuch 2 von 3/);
    // Wiederholung: nichts neu gezählt, Nachbar-Ordner unverändert
    const before = readFileSync(
      join(only(join(w, 'results', ls[1]!.setupHash)), 'report.txt'),
      'utf8',
    );
    expect(await labMain(['run', f, ...opts(base, w)], io().x)).toBe(0);
    expect(lines(w)).toHaveLength(3);
    expect(
      readFileSync(join(only(join(w, 'results', ls[1]!.setupHash)), 'report.txt'), 'utf8'),
    ).toBe(before);
  }, 180_000);

  it('Nachbar = schon gerechnetes Setup: nicht erneut gezählt, sein Ergebnis bleibt unverändert', async () => {
    const w = tmpDir('labw-');
    expect(await labMain(['run', setupFile(w), ...opts(base, w)], io().x)).toBe(0);
    const touch = lines(w)[0]!.setupHash;
    const dir = only(join(w, 'results', touch));
    const rep = readFileSync(join(dir, 'report.txt'), 'utf8');
    const sum = readFileSync(join(dir, 'summary.json'), 'utf8');
    const a = io();
    expect(await labMain(['run', setupFile(w, { trigger: ABS }), ...opts(base, w)], a.x)).toBe(0);
    expect(lines(w).map((l) => l.role)).toEqual(['setup', 'setup']);
    expect(readFileSync(join(dir, 'report.txt'), 'utf8')).toBe(rep);
    expect(readFileSync(join(dir, 'summary.json'), 'utf8')).toBe(sum);
    expect(a.out.join('\n')).toMatch(/Ohne Auslöser \(touch\): \d+ Ereignisse/);
    expect(a.err.join()).toMatch(/vorhanden, unverändert/);
  }, 180_000);

  it('H5: Nachbarn nach eigenem Öffnungsstand – geöffnetes Setup, Nachbar bleibt auf der Entwicklung', async () => {
    const w = tmpDir('labw-');
    const f = setupFile(w, { trigger: ABS });
    expect(await labMain(['run', f, ...opts(base, w)], io().x)).toBe(0);
    const [main, nb] = lines(w).map((l) => l.setupHash) as [string, string];
    expect(await labMain(['unlock', main, '--yes', ...opts(base, w)], io().x)).toBe(0);
    expect(await labMain(['run', f, ...opts(base, w)], io().x)).toBe(0);
    const mains = readdirSync(join(w, 'results', main));
    expect(mains.some((x) => x.endsWith('_geoeffnet'))).toBe(true);
    const nbs = readdirSync(join(w, 'results', nb));
    expect(nbs).toHaveLength(1);
    expect(nbs[0]).not.toMatch(/_geoeffnet/);
    const s = JSON.parse(readFileSync(join(w, 'results', nb, nbs[0]!, 'summary.json'), 'utf8'));
    expect(s.locked).toBeNull();
  }, 180_000);

  it('Daten-Fingerabdruck je Setup: OI nur für Setups mit oi_price; ohne oi_price wird OI nicht gelesen', async () => {
    const w = tmpDir('labw-');
    const withOi = makeBase({ oi: 1 });
    const otherOi = makeBase({ oi: 2 });
    const f = setupFile(w, { context: [{ kind: 'oi_price', is: 'with' }] });
    expect(await labMain(['run', f, ...opts(withOi, w)], io().x)).toBe(0);
    const [oiSetup, plain] = lines(w).map((l) => l.setupHash) as [string, string];
    const fpOf = (h: string) => readdirSync(join(w, 'results', h))[0]!.split('_')[1];
    // ohne Filter (= va-edge-touch) hat den Fingerabdruck der Basis ohne OI
    const w2 = tmpDir('labw-');
    expect(await labMain(['run', setupFile(w2), ...opts(base, w2)], io().x)).toBe(0);
    expect(fpOf(plain)).toBe(readdirSync(join(w2, 'results', plain))[0]!.split('_')[1]);
    expect(fpOf(oiSetup)).not.toBe(fpOf(plain));
    // andere OI-Daten: nur das OI-Setup ist ein neuer Versuch
    expect(await labMain(['run', f, ...opts(otherOi, w)], io().x)).toBe(0);
    expect(lines(w)).toHaveLength(3);
    expect(lines(w)[2]!.setupHash).toBe(oiSetup);
  }, 180_000);
});

describe('lab trials / compare / Schutz des Repo-Zählers', () => {
  it('trials listet, compare vergleicht', async () => {
    const w = tmpDir('labw-');
    expect(await labMain(['run', setupFile(w), ...opts(base, w)], io().x)).toBe(0);
    expect(
      await labMain(['run', setupFile(w, { approach: 'from_below' }), ...opts(base, w)], io().x),
    ).toBe(0);
    const t = io();
    expect(await labMain(['trials', ...opts(base, w)], t.x)).toBe(0);
    expect(t.out[0]).toMatch(/N = 2 Versuche/);
    const hs = readFileSync(join(w, 'trials.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l).setupHash as string);
    const c = io();
    expect(await labMain(['compare', hs[0]!, hs[1]!, ...opts(base, w)], c.x)).toBe(0);
    expect(c.out.join('\n')).toMatch(/Gemeinsame Ereignistage/);
  }, 120_000);

  it('Tests dürfen den Kettenkopf im Repo nicht benutzen', () => {
    expect(() => guardTestPaths(REPO_HEAD)).toThrow(/Tests dürfen/);
  });
});
