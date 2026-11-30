import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AuthManager } from '../src/core/auth.js';
import { initVault } from '../src/core/vault.js';
import { openStore } from '../src/core/store.js';
import { shouldRefreshForPath, startUiServer } from '../src/cli/ui-server.js';

const PASSWORD = 'correct-horse-battery-staple';

function waitForFrames(port: number, cookie: string, count: number, timeoutMs = 4000): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const request = http.get(
      { host: '127.0.0.1', port, path: '/api/events', headers: { Cookie: cookie } },
      (response) => {
        let text = '';
        const timer = setTimeout(() => {
          request.destroy();
          reject(new Error(`Only ${text.split('\n\n').length - 1} refresh frames in ${timeoutMs}ms`));
        }, timeoutMs);
        response.on('data', (chunk) => {
          text += chunk.toString();
          const frames = text
            .split('\n\n')
            .map((line) => line.replace(/^data: /, ''))
            .filter((line) => {
              if (!line.startsWith('{')) return false;
              try {
                return JSON.parse(line).type === 'refresh';
              } catch {
                return false;
              }
            });
          if (frames.length >= count) {
            clearTimeout(timer);
            request.destroy();
            resolve(frames);
          }
        });
        response.on('error', (error) => {
          clearTimeout(timer);
          reject(error);
        });
      },
    );
    request.on('error', reject);
  });
}

describe('live UI refresh', () => {
  it('ignores only the real vault state directory', () => {
    const vault = path.join(os.tmpdir(), 'cairn-refresh-filter');
    expect(shouldRefreshForPath(vault, 'state/auth.json')).toBe(false);
    expect(shouldRefreshForPath(vault, '.\\state\\auth.json')).toBe(false);
    expect(shouldRefreshForPath(vault, 'notes/change/state-of-memory.md')).toBe(true);
    expect(shouldRefreshForPath(vault, null)).toBe(true);
  });

  it('broadcasts after in-place edits and atomic replacements', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cairn-refresh-'));
    initVault(dir, { cwd: dir });
    const store = openStore({ vault: dir, cwd: dir, autoInit: false });
    const auth = AuthManager.ensure(dir, { password: PASSWORD }).auth;
    const ui = await startUiServer({
      store,
      auth,
      port: 0,
      host: '127.0.0.1',
      webRoot: path.join(path.resolve(import.meta.dirname, '..'), 'web'),
    });
    try {
      const note = store.write({ kind: 'decision', title: 'Live refresh', body: 'original' }).note;
      const filePath = path.join(dir, note.path);
      const login = await fetch(`${ui.url}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: PASSWORD }),
      });
      const setCookies = login.headers.getSetCookie();
      const session = setCookies.find((value) => value.startsWith('cairn_session='))!.split(';')[0];

      const frames = waitForFrames(ui.port, session, 2);
      const inPlace = fs.readFileSync(filePath, 'utf8');
      fs.writeFileSync(filePath, `${inPlace}\n\nin-place edit`);

      await new Promise((resolve) => setTimeout(resolve, 600));
      const atomic = path.join(dir, 'replacement.tmp');
      const current = fs.readFileSync(filePath, 'utf8');
      fs.writeFileSync(atomic, `${current}\n\natomic replacement`);
      fs.renameSync(atomic, filePath);

      const received = await frames;
      expect(received.length).toBeGreaterThanOrEqual(2);
      expect(store.index.getNote(note.id)?.body).toContain('atomic replacement');
    } finally {
      await ui.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});
