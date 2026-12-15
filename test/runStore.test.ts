/**
 * The record that has to survive a window reload — and the reason it is a file
 * and not Memento. `state.vscdb` was observed dead on this install (0 bytes, no
 * tables), so anything written through globalState would have been lost in
 * silence while the feature looked implemented.
 */
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RunStore } from '../src/runStore';

const dir = () => mkdtempSync(join(tmpdir(), 'vsh-store-'));

describe('RunStore', () => {
  it('round-trips the pending run through a NEW instance (a reload)', async () => {
    const d = dir();
    const rec = { key: 'k1', sessionId: 'api_1', runId: 'run_1', startedAt: 123 };
    await new RunStore(d).setPending(rec);

    // A fresh object per activation: this is what a window reload does.
    const afterReload = new RunStore(d);
    expect(await afterReload.pending('api_1')).toEqual(rec);
  });

  it('writes a real file, not just memory', async () => {
    const d = dir();
    const store = new RunStore(d);
    await store.setLastSession('api_9');
    const raw = JSON.parse(readFileSync(store.file, 'utf8'));
    expect(raw.lastSession).toBe('api_9');
  });

  it('clears a settled run and keeps the rest', async () => {
    const d = dir();
    const store = new RunStore(d);
    await store.setPending({ key: 'a', sessionId: 's1', runId: 'run_a', startedAt: 1 });
    await store.setPending({ key: 'b', sessionId: 's2', runId: 'run_b', startedAt: 2 });
    await store.clearPending('s1');
    expect(await store.pending('s1')).toBeUndefined();
    expect((await store.pending('s2'))?.runId).toBe('run_b');
  });

  it('keeps model locks, so a reloaded window still shows the session model', async () => {
    const d = dir();
    const store = new RunStore(d);
    await store.setLock('api_2', { model: 'deepseek-v4-flash', provider: 'deepseek' });
    const afterReload = new RunStore(d);
    await afterReload.load();
    // chatState() reads synchronously, hence lockSync.
    expect(afterReload.lockSync('api_2')).toEqual({ model: 'deepseek-v4-flash', provider: 'deepseek' });
  });

  it('starts empty when the file is missing or corrupt, without throwing', async () => {
    const d = dir();
    expect(await new RunStore(d).lastSession()).toBeUndefined();

    const broken = new RunStore(d);
    await broken.setLastSession('x');
    // Simulate a half-written file from a killed window.
    await import('node:fs').then((fs) => fs.writeFileSync(broken.file, '{ not json'));
    const recovered = new RunStore(d);
    expect(await recovered.lastSession()).toBeUndefined();
    expect(await recovered.pending('anything')).toBeUndefined();
  });

  it('serializes concurrent writes instead of interleaving them', async () => {
    const d = dir();
    const store = new RunStore(d);
    await Promise.all([
      store.setLastSession('api_a'),
      store.setPending({ key: 'p', sessionId: 'api_a', runId: 'run_p', startedAt: 5 }),
      store.setLock('api_a', { model: 'm', provider: 'p' }),
    ]);
    const afterReload = new RunStore(d);
    await afterReload.load();
    expect(await afterReload.lastSession()).toBe('api_a');
    expect((await afterReload.pending('api_a'))?.runId).toBe('run_p');
    expect(afterReload.lockSync('api_a')?.model).toBe('m');
  });
});
