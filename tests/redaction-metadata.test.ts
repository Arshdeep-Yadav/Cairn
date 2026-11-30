import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { initVault } from '../src/core/vault.js';
import { openStore } from '../src/core/store.js';

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cairn-redact-'));
  initVault(dir, { cwd: dir });
  return { dir, store: openStore({ vault: dir, cwd: dir, autoInit: false }) };
}

function persisted(dir: string, notePath: string): string {
  return fs.readFileSync(path.join(dir, notePath), 'utf8');
}

describe('note metadata redaction', () => {
  it('redacts nested metadata on create and update', () => {
    const { dir, store } = fixture();
    try {
      const created = store.write({
        kind: 'decision',
        title: 'Redaction check',
        body: 'No secrets here',
        metadata: {
          outer: { inner: 'token=abcdefghijklmnop' },
          list: [{ note: 'ghp_abcdefghijklmnopqrstuvwxyz1234' }],
        },
      }).note;
      let text = persisted(dir, created.path);
      expect(text).not.toContain('abcdefghijklmnop');
      expect(text).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz1234');

      const updated = store.update(created.id, {
        metadata: { deeper: { value: 'password=hunter2secret' } },
      });
      text = persisted(dir, updated.path);
      expect(text).not.toContain('hunter2secret');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('redacts session goals and summaries in the persisted note', () => {
    const { dir, store } = fixture();
    try {
      const started = store.sessionStart({
        agent: 'alice',
        goal: 'Deploy with password=hunter2secret',
      });
      let text = persisted(dir, started.session.path);
      expect(text).not.toContain('hunter2secret');

      const ended = store.sessionEnd({
        agent: 'alice',
        session: started.session.id,
        summary: 'Finished with ghp_abcdefghijklmnopqrstuvwxyz1234',
      });
      text = persisted(dir, ended.session.path);
      expect(text).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz1234');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps metadata as-is when redaction is disabled', () => {
    const { dir, store } = fixture();
    try {
      store.vault.config.settings.redact = false;
      const created = store.write({
        kind: 'note',
        title: 'Explicitly unredacted',
        body: 'plain',
        metadata: { nested: { value: 'token=abcdefghijklmnop' } },
      }).note;
      expect(persisted(dir, created.path)).toContain('token=abcdefghijklmnop');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
