import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Spawning npm.cmd directly fails on Windows with Node 24; always run the
// npm CLI through node so this script behaves identically on every runner.
const npmCli =
  process.env.npm_execpath || path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
const runNpm = (args, options) => execFileSync(process.execPath, [npmCli, ...args], options);
let requested = process.argv[2] || '';
const createdTarball = requested === '--pack';
if (requested === '--pack') {
  const output = runNpm(['pack', '--ignore-scripts', '--silent'], {
    cwd: process.cwd(),
    encoding: 'utf8',
  });
  requested = path.resolve(process.cwd(), output.trim().split(/\r?\n/).pop() || '');
}
const tarball = path.resolve(requested);
if (!fs.existsSync(tarball)) throw new Error(`Pass an existing tarball path or --pack: ${tarball}`);

const consumer = fs.mkdtempSync(path.join(os.tmpdir(), 'cairn-dist-'));
fs.writeFileSync(
  path.join(consumer, 'package.json'),
  `${JSON.stringify({ name: 'cairn-consumer', private: true, type: 'module' }, null, 2)}\n`,
);
runNpm(['install', tarball, '--ignore-scripts', '--silent'], {
  cwd: consumer,
  stdio: 'inherit',
});

const pkgRoot = path.join(consumer, 'node_modules', 'cairn-memory');
const cli = path.join(pkgRoot, 'dist', 'cli', 'index.js');
const vaultDir = path.join(consumer, '.cairn');
const version = execFileSync(process.execPath, [cli, '--version'], { cwd: consumer, encoding: 'utf8' }).trim();
execFileSync(process.execPath, [cli, 'init', '--vault', vaultDir, '--project', 'dist-check', '--no-open'], {
  cwd: consumer,
  stdio: 'inherit',
});

const vaultUrl = pathToFileURL(path.join(pkgRoot, 'dist', 'core', 'vault.js')).href;
const { Vault } = await import(vaultUrl);
const vault = new Vault(vaultDir);
vault.withWriteLock(() => {});

const marker = path.join(consumer, 'held');
const holder = path.join(consumer, 'holder.mjs');
fs.writeFileSync(
  holder,
  `import fs from 'node:fs';\n` +
    `import { Vault } from ${JSON.stringify(vaultUrl)};\n` +
    `const v = new Vault(process.argv[2]);\n` +
    `v.withWriteLock(() => {\n` +
    `  fs.writeFileSync(process.argv[3], 'held');\n` +
    `  const end = Date.now() + 10000;\n` +
    `  while (Date.now() < end) { /* hold lock until killed */ }\n` +
    `});\n`,
);
const child = spawn(process.execPath, [holder, vaultDir, marker], { stdio: 'ignore' });
for (let i = 0; i < 500 && !fs.existsSync(marker); i++) {
  await new Promise((resolve) => setTimeout(resolve, 10));
}
if (!fs.existsSync(marker)) {
  child.kill();
  throw new Error('Installed CLI never acquired the native lock');
}
let contended = false;
try {
  vault.withWriteLock(() => {}, 150);
} catch (error) {
  contended = /Timed out/.test(error.message);
}
child.kill('SIGKILL');
await new Promise((resolve) => child.once('exit', resolve));
const recoveredAt = Date.now();
vault.withWriteLock(() => {}, 2000);
const recoveryMs = Date.now() - recoveredAt;

if (!contended) throw new Error('Second writer acquired a lock held by another process');
if (recoveryMs >= 2000) throw new Error(`Lock not released after owner crash (${recoveryMs}ms)`);

console.log(
  JSON.stringify({
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    abi: process.versions.modules,
    cliVersion: version,
    contention: 'blocked',
    crashRecoveryMs: recoveryMs,
    installScripts: 'disabled',
  }),
);
try {
  fs.rmSync(consumer, { recursive: true, force: true });
  if (createdTarball) fs.rmSync(tarball, { force: true });
} catch {
  // Windows can keep a transient handle open; leave the temp dir for cleanup.
}
