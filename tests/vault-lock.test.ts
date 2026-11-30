import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { initVault, Vault } from '../src/core/vault.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const tempDirs: string[] = [];

function makeVault(): { dir: string; vault: Vault } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cairn-lock-'));
  tempDirs.push(dir);
  initVault(dir, { cwd: dir });
  return { dir, vault: new Vault(dir) };
}

function lockFileOf(vault: Vault): string {
  return `${vault.lockPath}.lock`;
}

function writeHolder(dir: string, name: string, body: string): string {
  const script = path.join(dir, name);
  const vaultPath = path.join(ROOT, 'dist', 'core', 'vault.js').replace(/\\/g, '/');
  fs.writeFileSync(
    script,
    `import fs from 'node:fs';\nimport { Vault } from ${JSON.stringify(`file:///${vaultPath}`)};\n` +
      `const v = new Vault(process.argv[2]);\n${body}\n`,
  );
  return script;
}

afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('cross-process write lock', () => {
  it('is reentrant across Vault instances in one process and never deletes the lock file', () => {
    const { dir, vault } = makeVault();
    const other = new Vault(dir);
    expect(vault.withWriteLock(() => other.withWriteLock(() => 'nested'))).toBe('nested');
    expect(fs.existsSync(lockFileOf(vault))).toBe(true);
  });

  it('times out with an actionable error while another writer holds the lock', async () => {
    const { dir, vault } = makeVault();
    const marker = path.join(dir, 'marker');
    const script = writeHolder(
      dir,
      'hold-timeout.mjs',
      `v.withWriteLock(() => { fs.writeFileSync(process.argv[3], 'held'); const end = Date.now() + 1500; while (Date.now() < end) {} });`,
    );
    const child = spawn(process.execPath, [script, dir, marker], { stdio: 'ignore' });
    try {
      while (!fs.existsSync(marker)) await new Promise((resolve) => setTimeout(resolve, 10));
      expect(() => vault.withWriteLock(() => undefined, 120)).toThrow(/Timed out after 120ms/);
    } finally {
      child.kill();
    }
  });

  it('holds a long-running synchronous write without a heartbeat', async () => {
    const { dir, vault } = makeVault();
    const marker = path.join(dir, 'marker');
    const script = writeHolder(
      dir,
      'hold-long.mjs',
      `v.withWriteLock(() => { fs.writeFileSync(process.argv[3], 'held'); const end = Date.now() + 2500; while (Date.now() < end) {} });`,
    );
    const child = spawn(process.execPath, [script, dir, marker], { stdio: 'ignore' });
    try {
      while (!fs.existsSync(marker)) await new Promise((resolve) => setTimeout(resolve, 10));
      // No owner record, mtime or grace period exists to make stale.
      expect(() => vault.withWriteLock(() => undefined, 150)).toThrow(/Timed out/);
      expect(fs.readdirSync(path.join(dir, 'state')).filter((n) => n.includes('lock'))).toEqual(['.write.lock.lock']);
    } finally {
      child.kill();
    }
  });

  it('releases immediately when the owner process crashes', async () => {
    const { dir, vault } = makeVault();
    const marker = path.join(dir, 'marker');
    const script = writeHolder(
      dir,
      'hold-crash.mjs',
      `v.withWriteLock(() => { fs.writeFileSync(process.argv[3], 'held'); const end = Date.now() + 10000; while (Date.now() < end) {} });`,
    );
    const child = spawn(process.execPath, [script, dir, marker], { stdio: 'ignore' });
    while (!fs.existsSync(marker)) await new Promise((resolve) => setTimeout(resolve, 10));
    child.kill('SIGKILL');
    await new Promise((resolve) => child.once('exit', resolve));
    const started = Date.now();
    expect(vault.withWriteLock(() => 'recovered')).toBe('recovered');
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('hands off at an exact interleaving controlled by marker files', async () => {
    const { dir, vault } = makeVault();
    const held = path.join(dir, 'held');
    const release = path.join(dir, 'release');
    const script = writeHolder(
      dir,
      'hold-handoff.mjs',
      `v.withWriteLock(() => { fs.writeFileSync(process.argv[3], 'held'); while (!fs.existsSync(process.argv[4])) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); } });`,
    );
    const child = spawn(process.execPath, [script, dir, held, release], { stdio: 'ignore' });
    try {
      while (!fs.existsSync(held)) await new Promise((resolve) => setTimeout(resolve, 10));
      // The child now holds the OS lock; acquire cannot proceed until it exits.
      expect(() => vault.withWriteLock(() => undefined, 100)).toThrow(/Timed out/);
      fs.writeFileSync(release, 'go');
      await new Promise((resolve) => child.once('exit', resolve));
      expect(vault.withWriteLock(() => 'acquired')).toBe('acquired');
    } finally {
      if (child.exitCode === null) child.kill();
    }
  });

  it('serializes simultaneous writers from separate processes', async () => {
    const { dir, vault } = makeVault();
    const results = path.join(dir, 'results');
    fs.mkdirSync(results, { recursive: true });
    const script = writeHolder(
      dir,
      'contend.mjs',
      `try { v.withWriteLock(() => { fs.writeFileSync(process.argv[3] + '/' + process.argv[4], 'ok'); const end = Date.now() + 50; while (Date.now() < end) {} }, 5000); } catch (e) { fs.writeFileSync(process.argv[3] + '/' + process.argv[4] + '.err', String(e)); }`,
    );
    const children = [0, 1, 2, 3].map((i) =>
      spawn(process.execPath, [script, dir, results, String(i)], { stdio: 'ignore' }),
    );
    await Promise.all(children.map((c) => new Promise((resolve) => c.once('exit', resolve))));
    const entries = fs.readdirSync(results);
    expect(entries.filter((n) => n.endsWith('.err'))).toEqual([]);
    expect(entries.filter((n) => !n.endsWith('.err')).length).toBe(4);
    expect(fs.existsSync(lockFileOf(vault))).toBe(true);
  }, 20_000);
});
