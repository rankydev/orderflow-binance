// deploy/bin/mask.sh (Rollout-Plan LAB-3b): maskiert IPv4/IPv6 und den Ziel-Host in der Ausgabe, schreibt sie in die
// Protokolldatei und gibt den Exit-Code des Befehls weiter – aufgerufen aus bash und aus zsh.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const MASK = resolve(import.meta.dirname, '../../../deploy/bin/mask.sh');
const dir = mkdtempSync(join(tmpdir(), 'ofb-mask-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function run(script: string, shell = 'bash', host = 'srv.example.invalid') {
  const log = join(dir, `log-${Math.random().toString(36).slice(2)}.txt`);
  const r = spawnSync(shell, ['-c', `"${MASK}" "${log}" bash -c '${script}'; echo "rc=$?"`], {
    encoding: 'utf8',
    env: { ...process.env, OF_MASK_HOST: host },
  });
  return { out: r.stdout, log: existsSync(log) ? readFileSync(log, 'utf8') : '' };
}

describe('mask.sh', () => {
  it('maskiert IPv4 (vier Oktette) und IPv6, lässt Versionen, Zeiten, Hashes stehen', () => {
    const { out, log } = run(
      [
        'echo "ip=203.0.113.7 dns → 198.51.100.20 = Server 198.51.100.20"',
        'echo "listen|0.0.0.0:80 [::]:443 [2001:db8::1]:22 fe80::1 2001:db8:0:0:1:0:0:1"',
        'echo "node v24.22.3, timescaledb 2.31.2, release 1.2.3"',
        'echo "2026-12-03T12:00:00Z 12:00:00 sha256:2b09a766b4281bb4fd3d2bec09fcd1ca"',
        'echo "kein ip: 1.2.3.4.5 und 256.1.1.1" >&2',
        'echo "Dateien übertragen (root@srv.example.invalid)"',
      ].join('; '),
    );
    expect(out).toContain('ip=<ip> dns → <ip> = Server <ip>');
    expect(out).toContain('listen|<ip>:80 [<ip>]:443 [<ip>]:22 <ip> <ip>');
    expect(out).toContain('node v24.22.3, timescaledb 2.31.2, release 1.2.3');
    expect(out).toContain('2026-12-03T12:00:00Z 12:00:00 sha256:2b09a766b4281bb4fd3d2bec09fcd1ca');
    expect(out).toContain('kein ip: 1.2.3.4.5 und 256.1.1.1');
    expect(out).toContain('Dateien übertragen (root@<host>)');
    expect(out).not.toMatch(/203\.0\.113|198\.51|2001:db8|srv\.example/);
    // dieselbe maskierte Ausgabe in der Protokolldatei
    expect(log).toContain('ip=<ip>');
    expect(log).not.toMatch(/203\.0\.113|srv\.example/);
  });

  it.each(['bash', 'zsh'])('gibt den Exit-Code des Befehls weiter (%s)', (shell) => {
    if (shell === 'zsh' && spawnSync('zsh', ['-c', 'true']).error) return;
    expect(run('echo a; exit 3', shell).out).toContain('rc=3');
    expect(run('echo a; exit 0', shell).out).toContain('rc=0');
    expect(run('false', shell).out).toContain('rc=1');
  });

  it('Host als IP aus .env.deploy wird ebenfalls maskiert', () => {
    const { out } = run('echo "ssh: connect to host 192.0.2.10 port 22"', 'bash', '192.0.2.10');
    expect(out).toMatch(/connect to host <(host|ip)> port 22/);
    expect(out).not.toContain('192.0.2.10');
  });

  it('Rückfrage ohne Zeilenende erscheint, Eingabe erreicht den Befehl', () => {
    const log = join(dir, 'prompt.txt');
    const r = spawnSync(
      'bash',
      [
        '-c',
        `printf 'n\\n' | "${MASK}" "${log}" bash -c 'printf "Trotzdem? [y/N] " >&2; read -r a; echo "antwort=$a"'`,
      ],
      { encoding: 'utf8', env: { ...process.env, OF_MASK_HOST: '' } },
    );
    expect(r.stdout).toContain('Trotzdem? [y/N] ');
    expect(r.stdout).toContain('antwort=n');
    expect(r.status).toBe(0);
  });
});
