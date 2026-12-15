/**
 * Durable record of what this window was doing, so a reloaded window can pick
 * it up again: the open session, the turn that was submitted and not finished,
 * and the model lock of a session.
 *
 * Written as a JSON file under `globalStorageUri`, NOT through Memento
 * (`context.globalState`). On a remote/container install Memento can be dead on
 * the floor — observed here as a 0-byte, table-less `state.vscdb` that nothing
 * had ever written to — and a record that silently isn't there is worse than no
 * feature at all, because it looks like the feature is broken. A file in a real
 * directory is checkable by eye and by test.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { PendingRun } from './pendingRun';

export interface ModelLock {
  model: string;
  provider: string;
}

interface StoreFile {
  lastSession?: string;
  pending: Record<string, PendingRun>;
  locks: Record<string, ModelLock>;
}

const EMPTY: StoreFile = { pending: {}, locks: {} };

export class RunStore {
  private state: StoreFile = { pending: {}, locks: {} };
  /** Shared load promise: concurrent callers must all wait for the ONE read,
   *  otherwise the second caller sees the empty state and reports "nothing
   *  recorded" while the file is still being read. */
  private loading: Promise<void> | null = null;
  /** Serializes writes: two saves in flight must not interleave in the file. */
  private queue: Promise<void> = Promise.resolve();
  /** Errno text of the last failed write. The panel reports it; a record that
   *  cannot be saved must never look like a feature that simply doesn't work. */
  lastError: string | null = null;

  constructor(private readonly dir: string) {}

  get file(): string {
    return path.join(this.dir, 'vsh-state.json');
  }

  load(): Promise<void> {
    this.loading ??= this.read();
    return this.loading;
  }

  private async read(): Promise<void> {
    try {
      const raw = await fs.readFile(this.file, 'utf8');
      const parsed = JSON.parse(raw) as Partial<StoreFile>;
      this.state = {
        lastSession: parsed.lastSession,
        pending: parsed.pending ?? {},
        locks: parsed.locks ?? {},
      };
    } catch {
      // No file yet (or unreadable): an empty record is the honest starting
      // point, and the next write creates it.
      this.state = { ...EMPTY, pending: {}, locks: {} };
    }
  }

  private persist(): Promise<void> {
    const snapshot = JSON.stringify(this.state, null, 2);
    this.queue = this.queue
      .then(async () => {
        await fs.mkdir(this.dir, { recursive: true });
        const tmp = `${this.file}.${process.pid}.tmp`;
        await fs.writeFile(tmp, snapshot, 'utf8');
        await fs.rename(tmp, this.file);
      })
      .catch((err: NodeJS.ErrnoException) => {
        this.lastError = `${err.code ?? 'error'}: ${err.message}`;
      });
    return this.queue;
  }

  async lastSession(): Promise<string | undefined> {
    await this.load();
    return this.state.lastSession;
  }

  async setLastSession(sessionId: string | undefined): Promise<void> {
    await this.load();
    this.state.lastSession = sessionId;
    await this.persist();
  }

  async pending(sessionId: string): Promise<PendingRun | undefined> {
    await this.load();
    return this.state.pending[sessionId];
  }

  async setPending(rec: PendingRun): Promise<void> {
    await this.load();
    this.state.pending[rec.sessionId] = rec;
    await this.persist();
  }

  async clearPending(sessionId: string): Promise<void> {
    await this.load();
    delete this.state.pending[sessionId];
    await this.persist();
  }

  /** Synchronous read of the loaded cache — for callers that build UI state
   *  (chatState) and cannot await. Valid after load() has completed. */
  lockSync(sessionId: string): ModelLock | undefined {
    return this.state.locks[sessionId];
  }

  /** Can this install actually store the record? null = yes. */
  async probe(): Promise<string | null> {
    try {
      await fs.mkdir(this.dir, { recursive: true });
      const f = path.join(this.dir, `.probe-${process.pid}`);
      await fs.writeFile(f, 'ok', 'utf8');
      await fs.unlink(f);
      return null;
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      return `${e.code ?? 'error'}: ${e.message}`;
    }
  }

  /** Everything the diagnostics command reports, from one place. */
  async snapshot(): Promise<{
    file: string;
    lastSession?: string;
    pending: Record<string, PendingRun>;
    locks: Record<string, ModelLock>;
    lastError: string | null;
  }> {
    await this.load();
    return {
      file: this.file,
      lastSession: this.state.lastSession,
      pending: { ...this.state.pending },
      locks: { ...this.state.locks },
      lastError: this.lastError,
    };
  }

  async lock(sessionId: string): Promise<ModelLock | undefined> {
    await this.load();
    return this.state.locks[sessionId];
  }

  async setLock(sessionId: string, lock: ModelLock | undefined): Promise<void> {
    await this.load();
    if (lock) this.state.locks[sessionId] = lock;
    else delete this.state.locks[sessionId];
    await this.persist();
  }
}
