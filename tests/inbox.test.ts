import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { initVault } from '../src/core/vault.js';
import { openStore } from '../src/core/store.js';

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cairn-inbox-'));
  initVault(dir, { cwd: dir });
  return { dir, store: openStore({ vault: dir, cwd: dir, autoInit: false }) };
}

describe('inbox read receipts', () => {
  it('keeps a broadcast unread for other agents after one agent reads it', () => {
    const { dir, store } = fixture();
    try {
      const broadcast = store.send({ from: 'human', to: '*', subject: 'All-hands', body: 'Read me' });
      store.inbox({ agent: 'alice', markRead: true });

      const forBob = store.inbox({ agent: 'bob' });
      expect(forBob.map((note) => note.id)).toContain(broadcast.id);

      const forAlice = store.inbox({ agent: 'alice' });
      expect(forAlice.map((note) => note.id)).not.toContain(broadcast.id);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still marks direct messages and handoffs read globally', () => {
    const { dir, store } = fixture();
    try {
      const direct = store.send({ from: 'human', to: 'alice', subject: 'Direct', body: 'Only for Alice' });
      const handoff = store.handoff({ from: 'human', to: 'bob', subject: 'Handoff', body: 'Only for Bob' });
      store.inbox({ agent: 'alice', markRead: true });
      store.inbox({ agent: 'bob', markRead: true });

      expect(store.inbox({ agent: 'alice' }).map((note) => note.id)).not.toContain(direct.id);
      expect(store.inbox({ agent: 'bob' }).map((note) => note.id)).not.toContain(handoff.id);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
