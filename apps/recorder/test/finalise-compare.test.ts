// Vergleich live ↔ offiziell bei der Finalisierung (Vorfall 2026-12-04): Ergebnis bitgleich zum
// früheren Verfahren (alle fp_1m-Zeilen als Strings, je Minute sha256(join('\n'))), Speicher
// unabhängig von der Zeilenzahl; Fehlschläge der Finalisierung mit wachsendem Abstand, auch über
// Neustarts.
import {
  bigOrderLine,
  DAY_MS,
  getSymbol,
  MINUTE_MS,
  parseDay,
  pgTimestamptz,
  sha256Hex,
  type DayData,
} from '@orderflow/core';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  compareMinutes,
  officialFpMinuteHashes,
  type LiveMinutes,
  type QualityResult,
} from '../src/finalize.ts';
import { failureBackoffMs, finaliseDue, type LoopSymbol } from '../src/finaliseloop.ts';
import { CRASH_ERROR, FINALISE_STATE_FILE, FinaliseState } from '../src/finalisestate.ts';
import { childEnv, finaliseIsolated, raiseOomScore, settleWithin } from '../src/finaliseproc.ts';
import { synthDay } from './fixtures/synth-day.ts';

/** Früheres Verfahren (finalize.ts bis bcc301f, Offline-Teil wörtlich) als Referenz. */
function referenceCompare(live: LiveMinutes, data: DayData): QualityResult {
  const symId = data.spec.symId;
  const obigLines = new Map<number, string[]>();
  for (const o of data.agg.bigOrders) {
    const m = o.ts - (o.ts % MINUTE_MS);
    const a = obigLines.get(m) ?? [];
    a.push(bigOrderLine(symId, o));
    obigLines.set(m, a);
  }
  const obig = new Map<number, string>([...obigLines].map(([m, a]) => [m, a.join('\n')]));
  const of = new Map<number, string[]>();
  const t = data.fp.fp_1m;
  for (let i = 0; i < t.n; i++) {
    const ts = t.ts[i]!;
    const line = `(${symId},"${pgTimestamptz(ts)}",${t.px[i]},${t.buyQ[i]},${t.sellQ[i]},${t.buyA[i]},${t.sellA[i]})`;
    const a = of.get(ts) ?? [];
    a.push(line);
    of.set(ts, a);
  }
  const ob = new Map<number, string>();
  for (const b of data.bar_1m) {
    ob.set(
      b.ts,
      `(${symId},"${pgTimestamptz(b.ts)}",${b.open},${b.high},${b.low},${b.close},${b.buyQ},${b.sellQ},${b.buyA},${b.sellA},${b.notional},${b.firstAggId},${b.lastAggId},${b.firstTradeMs},${b.lastTradeMs},${b.runMax},${b.runMin},${b.dFromLow},${b.dFromHigh})`,
    );
  }
  const r: QualityResult = {
    liveMinutes: live.bar.size,
    officialMinutes: ob.size,
    identical: 0,
    differing: 0,
    missing: 0,
    extra: 0,
    tablesEqual: {},
    firstDiff: [],
  };
  for (const [ts, bar] of ob) {
    const l = live.bar.get(ts);
    if (l === undefined) {
      r.missing++;
      continue;
    }
    const fpSame = live.fp.get(ts) === sha256Hex((of.get(ts) ?? []).join('\n'));
    const bigSame = (live.big.get(ts) ?? '') === (obig.get(ts) ?? '');
    if (fpSame && l === bar && bigSame) r.identical++;
    else {
      r.differing++;
      if (r.firstDiff.length < 10)
        r.firstDiff.push({
          minute: new Date(ts).toISOString(),
          what: !fpSame ? 'fp_1m' : l !== bar ? 'bar_1m' : 'big_order',
        });
    }
  }
  for (const ts of live.bar.keys()) if (!ob.has(ts)) r.extra++;
  return r;
}

/** Live-Stand = offizieller Stand (über das Referenzverfahren), optional gestört. */
function liveFrom(data: DayData, perturb: boolean): LiveMinutes {
  const symId = data.spec.symId;
  const t = data.fp.fp_1m;
  const lines = new Map<number, string[]>();
  for (let i = 0; i < t.n; i++) {
    const a = lines.get(t.ts[i]!) ?? [];
    a.push(
      `(${symId},"${pgTimestamptz(t.ts[i]!)}",${t.px[i]},${t.buyQ[i]},${t.sellQ[i]},${t.buyA[i]},${t.sellA[i]})`,
    );
    lines.set(t.ts[i]!, a);
  }
  const fp = new Map<number, string>();
  const bar = new Map<number, string>();
  const big = new Map<number, string>();
  for (const b of data.bar_1m) {
    fp.set(b.ts, sha256Hex((lines.get(b.ts) ?? []).join('\n')));
    bar.set(
      b.ts,
      `(${symId},"${pgTimestamptz(b.ts)}",${b.open},${b.high},${b.low},${b.close},${b.buyQ},${b.sellQ},${b.buyA},${b.sellA},${b.notional},${b.firstAggId},${b.lastAggId},${b.firstTradeMs},${b.lastTradeMs},${b.runMax},${b.runMin},${b.dFromLow},${b.dFromHigh})`,
    );
  }
  for (const o of data.agg.bigOrders) {
    const m = o.ts - (o.ts % MINUTE_MS);
    big.set(m, big.has(m) ? `${big.get(m)}\n${bigOrderLine(symId, o)}` : bigOrderLine(symId, o));
  }
  if (perturb) {
    let i = 0;
    for (const ts of [...bar.keys()]) {
      i++;
      if (i % 97 === 0) bar.delete(ts);
      else if (i % 89 === 0) bar.set(ts, `${bar.get(ts)}x`);
      else if (i % 83 === 0) fp.set(ts, sha256Hex('anders'));
      else if (i % 79 === 0) fp.delete(ts);
      else if (i % 37 === 0) big.set(ts, 'y');
    }
    bar.set(data.day * DAY_MS + DAY_MS, 'extra');
  }
  return { fp, bar, big };
}

describe('Minutenvergleich der Finalisierung (Vorfall 2026-12-04)', () => {
  it('Minuten-Hashes = sha256 der mit \\n verbundenen Zeilen, auch bei einer Zeile', () => {
    for (const per of [1, 2, 7]) {
      const data = synthDay(per);
      const h = officialFpMinuteHashes(data.spec.symId, data.fp.fp_1m);
      expect(h.size).toBe(1440);
      const live = liveFrom(data, false);
      for (const [ts, x] of h) expect(x).toBe(live.fp.get(ts));
    }
  });

  it('unsortierte fp_1m-Zeilen werden abgelehnt (der Hash setzt Minutenblöcke voraus)', () => {
    const data = synthDay(2);
    const t = data.fp.fp_1m;
    t.ts[2] = t.ts[0]! - MINUTE_MS;
    expect(() => officialFpMinuteHashes(data.spec.symId, t)).toThrow(/sortiert/);
  });

  it('Ergebnis gleich dem früheren Verfahren: identisch, gestört, Minuten ohne fp_1m-Zeilen', () => {
    for (const [per, noFp] of [
      [3, []],
      [5, [0, 17, 1439]],
      [1, [600]],
    ] as [number, number[]][]) {
      const data = synthDay(per, noFp);
      for (const perturb of [false, true]) {
        const live = liveFrom(data, perturb);
        const want = referenceCompare(live, data);
        expect(compareMinutes(live, data)).toEqual(want);
        if (!perturb) expect(want.identical).toBe(1440);
        else expect(want.differing + want.missing).toBeGreaterThan(30);
      }
    }
  });

  it('Speicher: ein Tag mit 6 Mio. fp_1m-Zeilen (≈ 3× BTC 2026-12-03) unter 192 MB Heap', async () => {
    // Vor dem Fix: ≈ 520 Bytes Heap je Zeile (Strings + Arrays) → ≈ 3 GB → heap out of memory
    const child = spawnSync(
      process.execPath,
      [
        '--max-old-space-size=192',
        fileURLToPath(new URL('./fixtures/compare-big-day.child.ts', import.meta.url)),
        '4200',
      ],
      { encoding: 'utf8', maxBuffer: 16 * 2 ** 20 },
    );
    expect(child.status, child.stderr.slice(0, 400)).toBe(0);
    const res = JSON.parse(child.stdout.trim().split('\n').pop()!);
    expect(res.rows).toBe(1440 * 4200);
    expect(res.officialMinutes).toBe(1440);
  }, 180_000);
});

describe('Finalisierung im Kindprozess: Fehler beenden nie den Recorder (Vorfall 2026-12-04)', () => {
  const entry = fileURLToPath(new URL('./fixtures/finalise-child.ts', import.meta.url));
  const job = (symbol: string) => ({
    dataDir: '/nicht-benutzt',
    cfg: {} as never,
    symbol,
    day: parseDay('2026-12-03'),
    heapMb: 64,
    timeoutMs: 60_000,
    entry,
  });

  it('Erfolg und gemeldeter Fehler kommen an', async () => {
    await expect(finaliseIsolated(job('BTCUSDT'))).resolves.toEqual({ quality: null });
    await expect(finaliseIsolated(job('FAIL'))).rejects.toThrow('Digest-Abweichung');
  });

  it('Speichergrenze und Ende ohne Antwort: Promise wird abgelehnt, dieser Prozess läuft weiter', async () => {
    await expect(finaliseIsolated(job('OOM'))).rejects.toThrow(
      /ohne Ergebnis beendet.*Speichergrenze/,
    );
    await expect(finaliseIsolated(job('EXIT'))).rejects.toThrow(/ohne Ergebnis beendet \(Code 3\)/);
    expect(process.memoryUsage().heapUsed).toBeGreaterThan(0); // noch am Leben
  }, 60_000);

  it('hängendes Kind: nach dem Zeitlimit per SIGKILL beendet, Promise abgelehnt (M1)', async () => {
    const t0 = Date.now();
    await expect(finaliseIsolated({ ...job('HANG'), timeoutMs: 1500 })).rejects.toThrow(
      /Zeitlimit .* SIGKILL/,
    );
    expect(Date.now() - t0).toBeLessThan(15_000);
  }, 30_000);

  it('Abbruch von außen (Recorder wird beendet): Kind beendet, eigener Fehlertext (N1)', async () => {
    const ac = new AbortController();
    const p = finaliseIsolated({ ...job('HANG'), signal: ac.signal });
    setTimeout(() => ac.abort(), 500);
    await expect(p).rejects.toThrow(/abgebrochen \(Recorder wird beendet\)/);
    ac.abort();
    await expect(finaliseIsolated({ ...job('BTCUSDT'), signal: ac.signal })).rejects.toThrow(
      /abgebrochen/,
    );
  }, 30_000);

  it('Abbruch: das Promise endet erst, wenn das Kind beendet ist (M-neu-1)', async () => {
    const d = mkdtempSync(join(tmpdir(), 'ofb-term-'));
    try {
      const ac = new AbortController();
      const p = finaliseIsolated({ ...job('SLOWTERM'), dataDir: d, signal: ac.signal });
      setTimeout(() => ac.abort(), 500);
      await expect(p).rejects.toThrow(/abgebrochen/);
      // das Kind hat seinen Abbruchpfad vollständig durchlaufen, bevor das Promise endete
      expect(readFileSync(join(d, 'closed'), 'utf8')).toBe('ja');
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  }, 30_000);

  it('settleWithin: wartet höchstens die Frist', async () => {
    expect(await settleWithin(null, 10)).toBe(true);
    expect(await settleWithin(Promise.reject(new Error('x')), 1000)).toBe(true);
    const t0 = Date.now();
    expect(await settleWithin(new Promise(() => {}), 200)).toBe(false);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('Kind erbt keine Passwort-Variablen (N4)', async () => {
    process.env.OF_RECORDER_DB_PASSWORD = 'geheim-test';
    try {
      const r = (await finaliseIsolated(job('ENV'))) as unknown as { pw: string[] };
      expect(r.pw).toEqual([]);
    } finally {
      delete process.env.OF_RECORDER_DB_PASSWORD;
    }
    expect(childEnv({ A: '1', OF_DB_PASSWORD: 'x', API_TOKEN: 'y', MY_SECRET: 'z' })).toEqual({
      A: '1',
    });
  });

  it('oom_score_adj: schreibt den Wert, ohne Datei bzw. ohne Recht kein Fehler (H1)', () => {
    const d = mkdtempSync(join(tmpdir(), 'ofb-oom-'));
    try {
      const f = join(d, 'oom_score_adj');
      writeFileSync(f, '700');
      expect(raiseOomScore(f)).toBe(true);
      expect(readFileSync(f, 'utf8')).toBe('1000');
      expect(raiseOomScore(join(d, 'fehlt', 'oom_score_adj'))).toBe(false);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
    // auf Linux: der echte Aufruf im Kind; anderswo (macOS) ein stilles false
    expect(typeof raiseOomScore()).toBe('boolean');
  });
});

describe('Fehlschläge der Finalisierung: Abstand und Neustart (Vorfall 2026-12-04)', () => {
  const spec = getSymbol('BTCUSDT');
  const today = parseDay('2026-12-04');
  const t0 = today * DAY_MS + 14 * 3600_000;
  const EVERY = 15 * 60_000;
  let dir: string | null = null;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  it('Abstand verdoppelt sich ab 15 min, höchstens 6 h', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 30].map((c) => failureBackoffMs(c, EVERY) / 60_000)).toEqual([
      15, 30, 60, 120, 240, 360, 360, 360,
    ]);
    expect(failureBackoffMs(0, EVERY)).toBe(0);
  });

  it('ein fehlschlagender Tag wird erst nach dem Abstand erneut versucht; Erfolg löscht den Fehler', async () => {
    const s: LoopSymbol = { spec, final: { day: today - 2 }, days: new Map() };
    const failures = new Map();
    const calls: number[] = [];
    let fail = true;
    const run = (now: number) =>
      finaliseDue({
        now,
        symbols: [['BTCUSDT', s]],
        attempts: new Map(), // wie nach einem Neustart: Versuchszeiten weg
        failures,
        everyMs: EVERY,
        finalise: async () => {
          calls.push(now);
          if (fail) throw new Error('Finalisierungs-Worker abgebrochen (ERR_WORKER_OUT_OF_MEMORY)');
          return { quality: null };
        },
        afterFinal: async () => {},
        onPostCommitError: () => {},
        log: () => {},
      });
    await run(t0);
    expect(failures.get(`BTCUSDT|${today - 1}`)).toMatchObject({ count: 1, lastAt: t0 });
    await run(t0 + 60_000); // 1 min später (früher: sofort erneut)
    await run(t0 + EVERY - 1);
    expect(calls).toEqual([t0]);
    await run(t0 + EVERY);
    expect(failures.get(`BTCUSDT|${today - 1}`)).toMatchObject({ count: 2 });
    await run(t0 + EVERY + 2 * EVERY - 1); // zweiter Abstand 30 min
    expect(calls).toHaveLength(2);
    fail = false;
    await run(t0 + 3 * EVERY);
    expect(calls).toHaveLength(3);
    expect(failures.size).toBe(0);
  });

  it('Prozessende während eines Versuchs zählt beim nächsten Start als Fehlschlag', async () => {
    dir = mkdtempSync(join(tmpdir(), 'ofb-finstate-'));
    const key = `BTCUSDT|${today - 1}`;
    // Lauf 1: Versuch beginnt, der Prozess „stirbt" (kein end())
    const a = new FinaliseState(dir, () => {});
    a.start(key, t0);
    // Lauf 2: Start erkennt den abgebrochenen Versuch
    const logs: string[] = [];
    const b = new FinaliseState(dir, (m) => logs.push(m));
    expect(b.recovered).toBe(key);
    expect(b.failures.get(key)).toEqual({ count: 1, lastAt: t0, error: CRASH_ERROR });
    const persisted = JSON.parse(readFileSync(join(dir, FINALISE_STATE_FILE), 'utf8'));
    expect(persisted.inflight).toBeNull();
    // die Schleife wartet den Abstand ab, statt 60 s nach dem Start erneut zu versuchen
    const s: LoopSymbol = { spec, final: { day: today - 2 }, days: new Map() };
    const calls: number[] = [];
    const loop = (now: number) =>
      finaliseDue({
        now,
        symbols: [['BTCUSDT', s]],
        attempts: new Map(),
        failures: b.failures,
        everyMs: EVERY,
        onAttemptStart: (k) => b.start(k, now),
        onAttemptEnd: () => b.end(),
        finalise: async () => {
          calls.push(now);
          throw new Error('wieder kaputt');
        },
        afterFinal: async () => {},
        onPostCommitError: () => {},
        log: () => {},
      });
    await loop(t0 + 2 * 60_000);
    expect(calls).toEqual([]);
    await loop(t0 + EVERY);
    expect(calls).toEqual([t0 + EVERY]);
    // Lauf 3: sauber beendeter Versuch → kein zusätzlicher Fehlschlag, Zähler bleibt erhalten
    const c = new FinaliseState(dir, () => {});
    expect(c.recovered).toBeNull();
    expect(c.failures.get(key)?.count).toBe(2);
    c.forgetUpTo('BTCUSDT', today - 1);
    expect(new FinaliseState(dir, () => {}).failures.size).toBe(0);
  });

  it('unlesbare Zustandsdatei: Start mit leerem Zustand', () => {
    dir = mkdtempSync(join(tmpdir(), 'ofb-finstate-'));
    const p = join(dir, FINALISE_STATE_FILE);
    rmSync(p, { force: true });
    const logs: string[] = [];
    // Verzeichnis statt Datei → Lesefehler ≠ ENOENT
    mkdirSync(p);
    const s = new FinaliseState(dir, (m) => logs.push(m));
    expect(s.failures.size).toBe(0);
    expect(logs).toContain('finalise state unreadable, starting empty');
  });

  it('Abbruch durch Beenden des Recorders zählt nicht als Fehlschlag (N1)', async () => {
    const s: LoopSymbol = { spec, final: { day: today - 3 }, days: new Map() };
    const failures = new Map();
    let aborted = false;
    const calls: number[] = [];
    const logs: string[] = [];
    await finaliseDue({
      now: t0,
      symbols: [
        ['BTCUSDT', s],
        ['ETHUSDT', { spec: getSymbol('ETHUSDT'), final: { day: today - 3 }, days: new Map() }],
      ],
      attempts: new Map(),
      failures,
      everyMs: EVERY,
      aborted: () => aborted,
      finalise: async (_sp, day) => {
        calls.push(day);
        aborted = true; // SIGTERM während des Versuchs
        throw new Error('Finalisierung abgebrochen (Recorder wird beendet)');
      },
      afterFinal: async () => {},
      onPostCommitError: () => {},
      log: (m) => logs.push(m),
    });
    expect(calls).toEqual([today - 2]); // weder Folgetag noch anderes Symbol
    expect(failures.size).toBe(0);
    expect(logs).toEqual(['finalise aborted (shutdown), not counted']);
  });

  it('Zustandsdatei mit unvollständigem Eintrag: Eintrag ohne error bleibt nutzbar (N3)', () => {
    dir = mkdtempSync(join(tmpdir(), 'ofb-finstate-'));
    writeFileSync(
      join(dir, FINALISE_STATE_FILE),
      JSON.stringify({
        v: 1,
        failures: { 'BTCUSDT|1': { count: 2, lastAt: 5 }, 'X|2': { count: 'a' }, 'Y|3': null },
        inflight: null,
      }),
    );
    const st = new FinaliseState(dir, () => {});
    expect([...st.failures]).toEqual([['BTCUSDT|1', { count: 2, lastAt: 5, error: 'unbekannt' }]]);
  });

  it('lock_busy in Folge: Beginn wird gemerkt, jedes andere Ergebnis löscht ihn (M-neu-1)', async () => {
    const s: LoopSymbol = { spec, final: { day: today - 2 }, days: new Map() };
    const busy = new Map<string, number>();
    let r: 'lock_busy' | 'ok' = 'lock_busy';
    const run = (now: number) =>
      finaliseDue({
        now,
        symbols: [['BTCUSDT', s]],
        attempts: new Map(),
        lockBusySince: busy,
        everyMs: EVERY,
        finalise: async () => (r === 'lock_busy' ? 'lock_busy' : { quality: null }),
        afterFinal: async () => {},
        onPostCommitError: () => {},
        log: () => {},
      });
    const key = `BTCUSDT|${today - 1}`;
    await run(t0);
    await run(t0 + 40 * 60_000);
    expect(busy.get(key)).toBe(t0);
    r = 'ok';
    await run(t0 + 80 * 60_000);
    expect(busy.size).toBe(0);
  });
});
