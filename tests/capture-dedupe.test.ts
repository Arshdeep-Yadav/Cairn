import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { initVault } from '../src/core/vault.js';
import { openStore, type Store } from '../src/core/store.js';

const tempDirs: string[] = [];

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

function stageBlob(dir: string, file: string, content: string): void {
  const sha = execFileSync('git', ['hash-object', '-w', '--stdin'], {
    cwd: dir,
    input: content,
    encoding: 'utf8',
  }).trim();
  execFileSync('git', ['update-index', '--cacheinfo', `100644,${sha},${file}`], { cwd: dir });
}

function setup(): { dir: string; store: Store } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cairn-capture-'));
  tempDirs.push(dir);
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 'test@cairn.test');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.cairn/\n');
  fs.writeFileSync(path.join(dir, 'app.txt'), 'initial\n');
  git(dir, 'add', '.gitignore', 'app.txt');
  git(dir, 'commit', '-qm', 'initial');
  const vaultDir = path.join(dir, '.cairn');
  initVault(vaultDir, { cwd: dir });
  return { dir, store: openStore({ vault: vaultDir, cwd: dir, autoInit: false }) };
}

afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('workspace capture deduplication', () => {
  it('creates a new note for two edits with identical line counts', () => {
    const { dir, store } = setup();
    fs.writeFileSync(path.join(dir, 'app.txt'), 'ALPHA\nbeta\ngamma\n');
    const first = store.captureChanges({ repo: dir, scope: 'workspace', includeDiff: true });
    fs.writeFileSync(path.join(dir, 'app.txt'), 'ALPHA\nBETA\ngamma\n');
    const second = store.captureChanges({ repo: dir, scope: 'workspace', includeDiff: true });
    expect(first.notes[0].id).not.toBe(second.notes[0].id);
    expect(second.created).toBe(1);
    expect(second.existing).toBe(0);
  });

  it('detects changes to an untracked file with the same line count', () => {
    const { dir, store } = setup();
    const file = path.join(dir, 'untracked.txt');
    fs.writeFileSync(file, 'one\ntwo\n');
    const first = store.captureChanges({ repo: dir, scope: 'workspace' });
    fs.writeFileSync(file, 'ONE\ntwo\n');
    const second = store.captureChanges({ repo: dir, scope: 'workspace' });
    expect(first.notes[0].id).not.toBe(second.notes[0].id);
    expect(second.created).toBe(1);
  });

  it('detects changes beyond the displayed diff truncation limit', () => {
    const { dir, store } = setup();
    const file = path.join(dir, 'app.txt');
    const long = 'x'.repeat(13_000);
    fs.writeFileSync(file, `head\n${long}\ntail\n`);
    const first = store.captureChanges({ repo: dir, scope: 'workspace', includeDiff: true });
    fs.writeFileSync(file, `head\n${'y'.repeat(13_000)}\ntail\n`);
    const second = store.captureChanges({ repo: dir, scope: 'workspace', includeDiff: true });
    expect(first.notes[0].id).not.toBe(second.notes[0].id);
    expect(second.created).toBe(1);
  });

  it('distinguishes changes whose displayed diff redacts to the same text', () => {
    const { dir, store } = setup();
    const file = path.join(dir, 'app.txt');
    fs.writeFileSync(file, 'ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaa\n');
    const first = store.captureChanges({ repo: dir, scope: 'workspace', includeDiff: true });
    fs.writeFileSync(file, 'ghp_bbbbbbbbbbbbbbbbbbbbbbbbbbbb\n');
    const second = store.captureChanges({ repo: dir, scope: 'workspace', includeDiff: true });
    expect(first.notes[0].id).not.toBe(second.notes[0].id);
    const body = fs.readFileSync(path.join(dir, '.cairn', second.notes[0].path), 'utf8');
    expect(body).toContain('[redacted token]');
    expect(body).not.toContain('ghp_bbbbbbbbbbbbbbbbbbbbbbbbbbbb');
  });

  it('captures again with a diff when an earlier capture had none', () => {
    const { dir, store } = setup();
    fs.writeFileSync(path.join(dir, 'app.txt'), 'changed\n');
    const plain = store.captureChanges({ repo: dir, scope: 'workspace' });
    const withDiff = store.captureChanges({ repo: dir, scope: 'workspace', includeDiff: true });
    expect(withDiff.notes[0].id).not.toBe(plain.notes[0].id);
    expect(withDiff.created).toBe(1);
    const body = fs.readFileSync(path.join(dir, '.cairn', withDiff.notes[0].path), 'utf8');
    expect(body).toContain('## Diff');
  });

  it('detects staged-only content changes with an unchanged working tree', () => {
    const { dir, store } = setup();
    fs.writeFileSync(path.join(dir, 'app.txt'), 'initial\n');
    stageBlob(dir, 'app.txt', 'one\ntwo\nthree\n');
    const first = store.captureChanges({ repo: dir, scope: 'workspace' });
    stageBlob(dir, 'app.txt', 'ONE\nTWO\nTHREE\n');
    const second = store.captureChanges({ repo: dir, scope: 'workspace' });
    expect(fs.readFileSync(path.join(dir, 'app.txt'), 'utf8')).toBe('initial\n');
    expect(first.notes[0].id).not.toBe(second.notes[0].id);
    expect(second.created).toBe(1);
  });

  it('separates mixed staged and unstaged changes', () => {
    const { dir, store } = setup();
    stageBlob(dir, 'app.txt', 'staged-one\n');
    fs.writeFileSync(path.join(dir, 'app.txt'), 'unstaged-one\n');
    const first = store.captureChanges({ repo: dir, scope: 'workspace' });
    fs.writeFileSync(path.join(dir, 'app.txt'), 'unstaged-two\n');
    const second = store.captureChanges({ repo: dir, scope: 'workspace' });
    stageBlob(dir, 'app.txt', 'staged-two\n');
    const third = store.captureChanges({ repo: dir, scope: 'workspace' });
    expect(new Set([first.notes[0].id, second.notes[0].id, third.notes[0].id]).size).toBe(3);
  });

  it('states that untracked contents are omitted from the diff', () => {
    const { dir, store } = setup();
    fs.writeFileSync(path.join(dir, 'untracked.txt'), 'hello\n');
    const captured = store.captureChanges({ repo: dir, scope: 'workspace', includeDiff: true });
    const body = fs.readFileSync(path.join(dir, '.cairn', captured.notes[0].path), 'utf8');
    expect(body).toContain('_Untracked files are listed above; their contents are omitted from the diff._');
  });

  it('dedupes repeated captures of truly identical state', () => {
    const { dir, store } = setup();
    fs.writeFileSync(path.join(dir, 'app.txt'), 'stable\n');
    const first = store.captureChanges({ repo: dir, scope: 'workspace', includeDiff: true });
    const again = store.captureChanges({ repo: dir, scope: 'workspace', includeDiff: true });
    expect(again.notes[0].id).toBe(first.notes[0].id);
    expect(again.created).toBe(0);
    expect(again.existing).toBe(1);
  });
});
