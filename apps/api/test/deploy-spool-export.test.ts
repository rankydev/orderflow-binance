// deploy/spool-export.sh (Testdaten-Sicherung für Refill R4, nur lesend): ssh ist eine Attrappe, die das Skript lokal
// ausführt; die „Server"-Spool liegt in einem Temp-Verzeichnis (OF_SPOOL_EXPORT_DIR), die Serveruhr ist vorgegeben
// (OF_SPOOL_EXPORT_NOW). Geprüft: Auswahl der Stunden (Vorlauf 23 Uhr, Nachlauf 00 Uhr, offene Stunde ausgelassen),
// Trockenlauf ohne Übertragung, bytegleiche Kopie mit Manifest und SHA256SUMS, Wiederaufsetzen, Neuholen einer
// beschädigten bzw. zwischenzeitlich geänderten Datei, Ruhefenster (Exit 3), Argumentprüfung, dass auf der
// „Server"-Seite nichts geschrieben wird, präparierte Serverliste (Pfad-Traversal), Verbindungsabriss (Exit 4),
// zwischenzeitlich gelöschte Datei, fehlende Spool-Wurzel und der Zweig mit der echten Serveruhr (date-Attrappe).
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

const REPO = resolve(import.meta.dirname, '../../..');
const SCRIPT = join(REPO, 'deploy/spool-export.sh');
const root = mkdtempSync(join(tmpdir(), 'ofb-spool-export-'));
const fake = join(root, 'bin');
const srv = join(root, 'srv');
let out: string;
let n = 0;
afterAll(() => rmSync(root, { recursive: true, force: true }));

mkdirSync(fake);
// ssh: letztes Argument ist der Befehl für die Gegenseite – lokal ausführen. Steuerung für Tests:
//   OF_TEST_MUTATE  beim ersten Holen genau dieser Datei eine Zeile anhängen (Recorder schreibt in eine alte Stunde)
//   OF_TEST_DELETE  beim ersten Holen genau diese Datei löschen (Recorder räumt um Mitternacht auf)
//   OF_TEST_INJECT  diese Zeile vor der Dateiliste ausgeben (manipulierter Server)
//   OF_TEST_FAIL_AT ab dem n-ten Aufruf Exit 255 (Verbindungsabriss); Zähler in OF_TEST_COUNT
writeFileSync(
  join(fake, 'ssh'),
  `#!/bin/bash
[[ " $* " == *" -O "* ]] && exit 0
last="\${@: -1}"
if [ -n "\${OF_TEST_COUNT:-}" ]; then
  c=$(( $(cat "$OF_TEST_COUNT" 2>/dev/null || echo 0) + 1 )); echo "$c" > "$OF_TEST_COUNT"
  [ "$c" -lt "\${OF_TEST_FAIL_AT:-999999}" ] || exit 255
fi
for v in OF_TEST_MUTATE OF_TEST_DELETE; do
  t="\${!v:-}"
  if [ -n "$t" ] && [[ "$last" == *" cat " ]] && [[ "$last" == *"\${t##*/srv/}"* ]] && [ ! -e "$t.done" ]; then
    if [ "$v" = OF_TEST_MUTATE ]; then echo extra >> "$t"; else rm -f "$t"; fi
    : > "$t.done"
  fi
done
if [ -n "\${OF_TEST_INJECT:-}" ] && [[ "$last" == *"echo end"* ]]; then echo "$OF_TEST_INJECT"; fi
eval "$last"
`,
);
chmodSync(join(fake, 'ssh'), 0o755);
// date (nur für den Test der echten Serveruhr): GNU-artige Aufrufe der Gegenseite auf eine feste Zeit OF_TEST_EPOCH
// abbilden; alles andere an das System-date weiterreichen
const fakeDate = join(root, 'datebin');
mkdirSync(fakeDate);
writeFileSync(
  join(fakeDate, 'date'),
  `#!/bin/bash
if [ "$1" = -u ] && [ "$2" = -d ] && [ "$3" = "1 hour ago" ]; then exec /bin/date -u -r $((OF_TEST_EPOCH - 3600)) "$4"; fi
if [ "$1" = -u ] && [ $# -eq 2 ] && [ "\${2:0:1}" = + ]; then exec /bin/date -u -r "$OF_TEST_EPOCH" "$2"; fi
exec /bin/date "$@"
`,
);
chmodSync(join(fakeDate, 'date'), 0o755);

function put(rel: string, content: string) {
  const p = join(srv, rel);
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, content);
}

function build() {
  rmSync(srv, { recursive: true, force: true });
  for (const s of ['BTCUSDT', 'ETHUSDT']) {
    for (const h of ['22', '23']) put(`${s}/2026-12-02/${h}.csv.zst`, `${s} 02 ${h}\n`);
    put(`${s}/2026-12-02/23.rest`, '');
    for (const h of ['00', '07', '23']) {
      put(`${s}/2026-12-03/${h}.csv.zst`, `${s} 03 ${h}\n`.repeat(50));
      put(`${s}/2026-12-03/${h}.rest`, '1,2\n');
    }
    for (const h of ['00', '01']) put(`${s}/2026-12-04/${h}.csv.zst`, `${s} 04 ${h}\n`);
  }
}

/** Fingerabdruck der „Server"-Seite: Pfade, Größen, Änderungszeiten, Inhalte. */
function fingerprint(dir: string): string {
  const acc: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else {
        const st = statSync(p);
        const h = createHash('sha256').update(readFileSync(p)).digest('hex');
        acc.push(`${relative(dir, p)}|${st.size}|${st.mtimeMs}|${h}`);
      }
    }
  };
  walk(dir);
  return acc.join('\n');
}

function run(args: string[], env: Record<string, string> = {}, path = fake) {
  const r = spawnSync('bash', [SCRIPT, ...args], {
    cwd: REPO,
    env: {
      ...process.env,
      PATH: `${path}:${process.env.PATH}`,
      OF_DEPLOY_HOST: 'root@fake-host',
      OF_SPOOL_EXPORT_DIR: srv,
      OF_SPOOL_EXPORT_NOW: '2026-12-08T12:00',
      ...env,
    },
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

const files = (dir: string) => {
  const acc: string[] = [];
  const walk = (d: string) => {
    if (!existsSync(d)) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else acc.push(relative(dir, p));
    }
  };
  walk(dir);
  return acc.sort();
};

const BTC_EXPECTED = [
  'BTCUSDT/2026-12-02/23.csv.zst',
  'BTCUSDT/2026-12-02/23.rest',
  'BTCUSDT/2026-12-03/00.csv.zst',
  'BTCUSDT/2026-12-03/00.rest',
  'BTCUSDT/2026-12-03/07.csv.zst',
  'BTCUSDT/2026-12-03/07.rest',
  'BTCUSDT/2026-12-03/23.csv.zst',
  'BTCUSDT/2026-12-03/23.rest',
  'BTCUSDT/2026-12-04/00.csv.zst',
];

describe('deploy/spool-export.sh', () => {
  beforeEach(() => {
    build();
    out = join(root, `out-${n++}`);
  });

  it('Trockenlauf: Vorlauf 23 Uhr, ganzer Tag, Nachlauf 00 Uhr; nichts übertragen, nichts geschrieben', () => {
    const before = fingerprint(srv);
    const r = run(['2026-12-03', '2026-12-03', '--symbol', 'BTCUSDT', '--dry-run', '--out', out]);
    expect(r.status).toBe(0);
    const listed = r.stdout
      .trim()
      .split('\n')
      .map((l) => l.trim().split(/\s+/)[1]);
    expect(listed.sort()).toEqual(BTC_EXPECTED);
    expect(r.stderr).toContain('Trockenlauf: 9 Dateien');
    expect(r.stderr).toContain('nicht gehasht');
    expect(r.stdout).not.toContain('2026-12-02/22');
    expect(r.stdout).not.toContain('2026-12-04/01');
    expect(existsSync(out)).toBe(false);
    expect(fingerprint(srv)).toBe(before);
  });

  it('lässt die gerade geschriebene Stunde und kurz nach dem Wechsel die vorige aus', () => {
    const r = run(['2026-12-03', '2026-12-03', '--symbol', 'BTCUSDT', '--dry-run', '--out', out], {
      OF_SPOOL_EXPORT_NOW: '2026-12-04T00:03',
    });
    expect(r.status).toBe(0);
    expect(r.stderr).toMatch(/offen .*BTCUSDT\/2026-12-03\/23\.csv\.zst/);
    expect(r.stderr).toMatch(/offen .*BTCUSDT\/2026-12-04\/00\.csv\.zst/);
    expect(r.stdout).not.toContain('2026-12-03/23');
    expect(r.stdout).toContain('2026-12-03/07.csv.zst');
  });

  it('kopiert bytegleich mit Manifest und SHA256SUMS; Server unverändert; Wiederaufsetzen', () => {
    const before = fingerprint(srv);
    const r = run(['2026-12-03', '2026-12-03', '--out', out, '--pause-ms', '0']);
    expect(r.status, r.stderr).toBe(0);
    const got = files(out).filter((f) => !/^(MANIFEST\.server|SHA256SUMS)$/.test(f));
    expect(got).toEqual([...BTC_EXPECTED, ...BTC_EXPECTED.map((f) => f.replace('BTC', 'ETH'))]);
    for (const f of got) expect(readFileSync(join(out, f))).toEqual(readFileSync(join(srv, f)));
    const chk = spawnSync('shasum', ['-a', '256', '-c', 'SHA256SUMS'], { cwd: out });
    expect(chk.status).toBe(0);
    expect(readFileSync(join(out, 'MANIFEST.server'), 'utf8').trim().split('\n')).toHaveLength(18);
    expect(fingerprint(srv)).toBe(before);
    expect(files(out).some((f) => f.endsWith('.tmp'))).toBe(false);

    // zweiter Lauf: alles vorhanden
    const r2 = run(['2026-12-03', '2026-12-03', '--out', out, '--pause-ms', '0']);
    expect(r2.status).toBe(0);
    expect(r2.stderr).toContain('0 geholt');
    expect(r2.stderr).toContain('18 schon vorhanden');

    // beschädigte lokale Datei wird neu geholt
    writeFileSync(join(out, 'ETHUSDT/2026-12-03/07.csv.zst'), 'kaputt');
    const r3 = run(['2026-12-03', '2026-12-03', '--out', out, '--pause-ms', '0']);
    expect(r3.status).toBe(0);
    expect(r3.stderr).toContain('1 geholt');
    expect(readFileSync(join(out, 'ETHUSDT/2026-12-03/07.csv.zst'))).toEqual(
      readFileSync(join(srv, 'ETHUSDT/2026-12-03/07.csv.zst')),
    );
  });

  it('Datei ändert sich zwischen Liste und Kopie: neu gehasht, zweiter Versuch, Manifest nachgeführt', () => {
    const target = join(srv, 'BTCUSDT/2026-12-03/07.csv.zst');
    const r = run(
      ['2026-12-03', '2026-12-03', '--symbol', 'BTCUSDT', '--out', out, '--pause-ms', '0'],
      {
        OF_TEST_MUTATE: target,
      },
    );
    rmSync(`${target}.done`, { force: true });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toContain('Prüfsumme weicht ab');
    expect(readFileSync(join(out, 'BTCUSDT/2026-12-03/07.csv.zst'))).toEqual(readFileSync(target));
    expect(spawnSync('shasum', ['-a', '256', '-c', 'MANIFEST.server'], { cwd: out }).status).toBe(
      0,
    );
  });

  it('Ruhefenster 05:30–09:30 UTC: Exit 3, nichts übertragen', () => {
    for (const t of ['2026-12-08T05:30', '2026-12-08T09:29']) {
      const r = run(['2026-12-03', '2026-12-03', '--out', out], { OF_SPOOL_EXPORT_NOW: t });
      expect(r.status).toBe(3);
      expect(r.stderr).toContain('Ruhefenster');
    }
    expect(files(out)).toEqual([]);
    expect(
      run(['2026-12-03', '2026-12-03', '--dry-run', '--out', out], {
        OF_SPOOL_EXPORT_NOW: '2026-12-08T09:30',
      }).status,
    ).toBe(0);
  });

  it('gelöschter Tag wird gemeldet, nicht als Fehler', () => {
    rmSync(join(srv, 'ETHUSDT/2026-12-02'), { recursive: true });
    const r = run(['2026-12-03', '2026-12-03', '--dry-run', '--out', out]);
    expect(r.status).toBe(0);
    expect(r.stderr).toMatch(/kein Spool-Verzeichnis .*ETHUSDT\/2026-12-02/);
  });

  it('prüft Argumente', () => {
    expect(run(['2026-12-3', '2026-12-03']).status).toBe(1);
    expect(run(['2026-12-01', '2026-12-20']).status).toBe(1);
    expect(run(['2026-12-04', '2026-12-03']).status).toBe(1);
    expect(run(['2026-12-03', '2026-12-03', '--symbol', '../x']).status).toBe(1);
    expect(run(['2026-12-03', '2026-12-03', '--kbps', '0']).status).toBe(1);
    expect(run(['2026-12-03', '2026-12-03'], { OF_SPOOL_EXPORT_DIR: '/x;rm' }).status).toBe(1);
  });

  it('kein Eingriff in Container oder Compose, auf der Gegenseite nur lesende Befehle', () => {
    const code = readFileSync(SCRIPT, 'utf8')
      .split('\n')
      .filter((l) => !l.trimStart().startsWith('#'))
      .join('\n');
    expect(code).not.toMatch(/docker|\$SRV_COMPOSE|db-ctl/);
    const remote = code.slice(code.indexOf("REMOTE_PRE='"), code.indexOf('REL_RE='));
    expect(remote).toContain('echo end');
    // keine Here-Strings/Here-Docs auf der Gegenseite (bash < 5.1 legt dafür Temp-Dateien an)
    expect(remote).not.toMatch(/<</);
    expect(remote).not.toMatch(/\b(rm|mv|cp|tee|touch|mkdir|truncate|dd|install|chmod|chown)\b/);
    expect(remote).not.toMatch(/>\s*(?!\/dev\/null|&)\S/);
  });
  it('präparierte Serverliste (Pfad-Traversal, fremdes Symbol, falsches Format): Abbruch, nichts außerhalb geschrieben', () => {
    const victim = join(root, 'victim');
    const bad = [
      `file|../../victim/pwned.txt|4|${'a'.repeat(64)}`,
      `file|BTCUSDT/2026-12-03/../../../victim/x.rest|4|${'a'.repeat(64)}`,
      `file|XRPUSDT/2026-12-03/07.rest|4|${'a'.repeat(64)}`,
      `file|BTCUSDT/2026-12-03/07.rest|4x|${'a'.repeat(64)}`,
      `file|BTCUSDT/2026-12-03/07.rest|4|${'a'.repeat(63)}`,
      `file|/etc/passwd|4|${'a'.repeat(64)}`,
      'open|../x',
      'nodir|BTCUSDT/../../x',
      'weird|x',
    ];
    for (const line of bad) {
      const r = run(
        ['2026-12-03', '2026-12-03', '--symbol', 'BTCUSDT', '--out', out, '--pause-ms', '0'],
        {
          OF_TEST_INJECT: line,
        },
      );
      expect(r.status, line).toBe(1);
      expect(r.stderr).toContain('Dateiliste');
      expect(existsSync(victim)).toBe(false);
      expect(files(out)).toEqual([]);
    }
  });

  it('Verbindungsabriss: Exit 4 sofort, Wiederaufsetzen beim nächsten Aufruf', () => {
    const count = join(root, `count-${n}`);
    const r = run(
      ['2026-12-03', '2026-12-03', '--symbol', 'BTCUSDT', '--out', out, '--pause-ms', '0'],
      {
        OF_TEST_COUNT: count,
        OF_TEST_FAIL_AT: '4', // Liste + 2 Dateien, dann tot
      },
    );
    expect(r.status).toBe(4);
    expect(r.stderr).toContain('Verbindung abgebrochen');
    expect(readFileSync(count, 'utf8').trim()).toBe('4');
    const got = files(out).filter((f) => !/^(MANIFEST\.server|SHA256SUMS)$/.test(f));
    expect(got).toHaveLength(2);
    expect(files(out).some((f) => f.endsWith('.tmp'))).toBe(false);
    const r2 = run([
      '2026-12-03',
      '2026-12-03',
      '--symbol',
      'BTCUSDT',
      '--out',
      out,
      '--pause-ms',
      '0',
    ]);
    expect(r2.status, r2.stderr).toBe(0);
    expect(r2.stderr).toContain('7 geholt');
    expect(r2.stderr).toContain('2 schon vorhanden');
    // Abriss schon bei der Liste
    const r3 = run(['2026-12-03', '2026-12-03', '--dry-run', '--out', out], {
      OF_TEST_COUNT: join(root, `count-b-${n}`),
      OF_TEST_FAIL_AT: '1',
    });
    expect(r3.status).toBe(4);
  });

  it('Datei zwischen Liste und Kopie gelöscht: gemeldet, Exit 1, Rest vollständig, Manifest bleibt', () => {
    const target = join(srv, 'BTCUSDT/2026-12-03/07.rest');
    const r = run(
      ['2026-12-03', '2026-12-03', '--symbol', 'BTCUSDT', '--out', out, '--pause-ms', '0'],
      {
        OF_TEST_DELETE: target,
      },
    );
    rmSync(`${target}.done`, { force: true });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/07\.rest: nicht übertragen \(am Server nicht mehr vorhanden/);
    const got = files(out).filter((f) => !/^(MANIFEST\.server|SHA256SUMS)$/.test(f));
    expect(got).toEqual(BTC_EXPECTED.filter((f) => f !== 'BTCUSDT/2026-12-03/07.rest'));
  });

  it('Manifest wird fortgeschrieben, nicht überschrieben', () => {
    expect(
      run(['2026-12-03', '2026-12-03', '--symbol', 'BTCUSDT', '--out', out, '--pause-ms', '0'])
        .status,
    ).toBe(0);
    // Recorder löscht den Vortag; ein späterer Lauf sieht ihn nicht mehr
    rmSync(join(srv, 'BTCUSDT/2026-12-02'), { recursive: true });
    expect(
      run(['2026-12-03', '2026-12-03', '--symbol', 'BTCUSDT', '--out', out, '--pause-ms', '0'])
        .status,
    ).toBe(0);
    const man = readFileSync(join(out, 'MANIFEST.server'), 'utf8');
    expect(man).toContain('./BTCUSDT/2026-12-02/23.csv.zst');
    expect(man.trim().split('\n')).toHaveLength(9);
    expect(spawnSync('shasum', ['-a', '256', '-c', 'MANIFEST.server'], { cwd: out }).status).toBe(
      0,
    );
  });

  it('räumt nur eigene .tmp-Dateien auf', () => {
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, 'fremd.tmp'), 'bleibt');
    expect(
      run(['2026-12-03', '2026-12-03', '--symbol', 'BTCUSDT', '--out', out, '--pause-ms', '0'])
        .status,
    ).toBe(0);
    expect(readFileSync(join(out, 'fremd.tmp'), 'utf8')).toBe('bleibt');
  });

  it('fehlende oder unlesbare Spool-Wurzel: Exit ≠ 0 auch im Trockenlauf', () => {
    for (const dir of [join(root, 'gibtsnicht'), join(root, 'leer')]) {
      if (dir.endsWith('leer')) mkdirSync(dir, { recursive: true });
      const r = run(['2026-12-03', '2026-12-03', '--dry-run', '--out', out], {
        OF_SPOOL_EXPORT_DIR: dir,
      });
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/Spool-Wurzel|keine Dateien/);
    }
    const locked = join(root, 'locked');
    mkdirSync(locked, { recursive: true });
    chmodSync(locked, 0o000);
    try {
      const r = run(['2026-12-03', '2026-12-03', '--dry-run', '--out', out], {
        OF_SPOOL_EXPORT_DIR: locked,
      });
      expect(r.status).not.toBe(0);
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  it('echte Serveruhr (ohne OF_SPOOL_EXPORT_NOW): Ruhefenster und offene Stunde', () => {
    const env = { OF_SPOOL_EXPORT_NOW: '' };
    const at = (iso: string) => String(Date.parse(iso) / 1000);
    const q = run(
      ['2026-12-03', '2026-12-03', '--dry-run', '--out', out],
      { ...env, OF_TEST_EPOCH: at('2026-12-09T06:00:00Z') },
      `${fakeDate}:${fake}`,
    );
    expect(q.status).toBe(3);
    const r = run(
      ['2026-12-03', '2026-12-03', '--symbol', 'BTCUSDT', '--dry-run', '--out', out],
      { ...env, OF_TEST_EPOCH: at('2026-12-04T00:03:00Z') },
      `${fakeDate}:${fake}`,
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toMatch(/offen .*BTCUSDT\/2026-12-03\/23\.csv\.zst/);
    expect(r.stderr).toMatch(/offen .*BTCUSDT\/2026-12-04\/00\.csv\.zst/);
    const ok = run(
      ['2026-12-03', '2026-12-03', '--symbol', 'BTCUSDT', '--dry-run', '--out', out],
      { ...env, OF_TEST_EPOCH: at('2026-12-08T12:00:00Z') },
      `${fakeDate}:${fake}`,
    );
    expect(ok.status).toBe(0);
    expect(ok.stderr).toContain('Trockenlauf: 9 Dateien');
  });
});
