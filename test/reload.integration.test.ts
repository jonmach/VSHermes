/**
 * Window reload, executed for real.
 *
 * Runs the extension's own code (controller, chat provider, API client) against
 * the live gateway with only the VS Code edges faked, then drops one activation
 * and starts another over the same state store — a window reload. This is the
 * path that broke three times while being described as fixed, so it is checked
 * here rather than by hand.
 *
 *   VSHERMES_LIVE=1 npm run test:reload
 *
 * Requires a gateway at $VSHERMES_BASE_URL (default http://127.0.0.1:8642) with
 * API_SERVER_KEY in $HERMES_HOME/.env, and `execute_code` NOT on the gateway's
 * command_allowlist (the test needs a real approval prompt).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { Host, loadBundle, logLines, type HarnessBundle } from './harness/host';
import type { MessagePart } from '../src/api/types';

const live = process.env.VSHERMES_LIVE === '1';
const BASE = process.env.VSHERMES_BASE_URL ?? 'http://127.0.0.1:8642';

/** API key from the Hermes env file, for the afterAll cleanup. */
function apiKey(): string {
  const home = process.env.HERMES_HOME ?? '/workspace/.hermes';
  try {
    const line = readFileSync(`${home}/.env`, 'utf8')
      .split('\n')
      .find((l) => l.startsWith('API_SERVER_KEY='));
    return line?.split('=').slice(1).join('=').trim().replace(/^["']|["']$/g, '') ?? '';
  } catch {
    return '';
  }
}

/** Ten seconds of real work in a tool that asks for approval first. */
const SLOW_PROMPT: MessagePart[] = [
  {
    type: 'text',
    text:
      'Use the execute_code tool to run exactly this, then show me the output:\n\n' +
      'import time\nfor i in range(1, 11):\n    print(i, flush=True)\n    time.sleep(1)',
  },
];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));



describe.skipIf(!live)('window reload (real extension code, real gateway)', () => {
  let bundle: HarnessBundle;
  /** Each test gets its own storage dir: the record is a real file now, and a
   *  shared one makes tests restore each other's sessions. */
  const newHost = (): Host =>
    new Host(bundle, {
      store: new Map(),
      secrets: new Map(),
      storageDir: mkdtempSync(path.join(tmpdir(), 'vsh-live-')),
    });
  let approvalPosts = 0;
  const createdSessions: string[] = [];
  const realFetch = globalThis.fetch;

  beforeAll(async () => {
    process.env.HERMES_HOME ??= '/workspace/.hermes';
    bundle = await loadBundle();
    bundle.__harness.config.baseUrl = BASE;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : String(input.url);
      if (url.includes('/approval') && (init?.method ?? 'GET').toUpperCase() === 'POST') approvalPosts += 1;
      return realFetch(input as RequestInfo, init);
    }) as typeof fetch;
  }, 120_000);

  afterAll(async () => {
    globalThis.fetch = realFetch;
    // Leave nothing behind: the harness creates real sessions on a real gateway.
    const key = apiKey();
    for (const id of createdSessions) {
      await realFetch(`${BASE}/api/sessions/${id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${key}` },
      }).catch(() => undefined);
    }
  });

  it(
    'reconnects to a live run after a reload, and does not replay it',
    async () => {
      const host = newHost();

      const first = await host.activate();
      await first.start();
      first.send({ type: 'send', parts: SLOW_PROMPT });

      // A real approval prompt, answered the way the card's button answers it.
      await first.waitFor(
        () => first.streamEvents().some((e) => e.type === 'approval.request'),
        90_000,
        'approval.request from the gate',
      );
      const sessionId = first.instance.currentSessionId;
      expect(sessionId).toBeTruthy();
      createdSessions.push(sessionId as string);

      first.send({ type: 'approve', decision: 'once' });
      await first.waitFor(
        () => first.infos().some((t) => t.startsWith('Approval resolved')),
        30_000,
        'approval to resolve',
      );

      // Let the tool start running, then note the resume point.
      await first.waitFor(
        () => first.streamEvents().some((e) => e.type === 'tool.started' || e.type === 'assistant.delta'),
        60_000,
        'run activity',
      );
      await sleep(500);
      const renderedBefore = first.streamEvents()
        .map((e) => Number(e.seq ?? -1))
        .filter((n) => n >= 0);
      expect(renderedBefore.length).toBeGreaterThan(0);

      // The record is a real file on disk, not an in-memory map: this is the
      // layer Memento silently failed at (0-byte state.vscdb).
      const stateFile = path.join(host.storageDir, 'vsh-state.json');
      const onDisk = JSON.parse(readFileSync(stateFile, 'utf8')) as {
        lastSession?: string;
        pending: Record<string, { runId?: string | null }>;
      };
      expect(onDisk.lastSession).toBe(sessionId);
      const runId = String(first.streamEvents()[0]?.run_id ?? '');
      expect(runId).toMatch(/^run_/);
      expect(onDisk.pending[sessionId as string]?.runId).toBe(runId);

      first.dispose(); // the window goes away mid-run

      // Same state store, new window.
      const second = await host.activate();
      await second.start();
      await second.waitFor(
        () => second.notes().some((n) => n.includes('Reconnected to the run')),
        45_000,
        'the reattach note',
      );

      const log = logLines(bundle).join('\n');
      expect(log).toContain(`restoring last session ${sessionId}`);
      expect(log).toMatch(/reattached to run_[0-9a-f]+ \(status/);
      expect(second.instance.currentSessionId).toBe(sessionId);
      expect(second.errors()).toEqual([]);

      // Wait for the resumed stream to actually deliver something (the run is
      // inside a 10 s tool call when the reload happens).
      await second.waitFor(
        () => second.streamEvents().some((e) => typeof e.seq === 'number'),
        120_000,
        'an event on the resumed stream',
      );

      // Live tail only: every event after the reload was produced after the
      // reload, so nothing the first window already rendered comes back.
      const afterSeqs = second
        .streamEvents()
        .map((e) => Number(e.seq ?? -1))
        .filter((n) => n >= 0);
      expect(afterSeqs.length).toBeGreaterThan(0);
      expect(Math.min(...afterSeqs)).toBeGreaterThan(Math.max(...renderedBefore));
      expect(afterSeqs.some((n) => renderedBefore.includes(n))).toBe(false);

      // The approval was answered before the reload, so no card may come back.
      expect(second.streamEvents().some((e) => e.type === 'approval.request')).toBe(false);

      // Clicking a card the gateway no longer lists must not reach it.
      const before = approvalPosts;
      second.send({ type: 'approve', decision: 'once' });
      await second.waitFor(
        () => second.infos().some((t) => t.includes('no longer active')),
        20_000,
        'the neutral "no longer active" note',
      );
      expect(approvalPosts).toBe(before);
      expect(second.errors()).toEqual([]);

      // And the run itself finishes, so the reconnect delivered a real stream.
      await second.waitFor(
        () => second.streamEvents().some((e) => e.type === 'run.completed' || e.type === 'done'),
        120_000,
        'the run to complete',
      );
      const text = second
        .streamEvents()
        .filter((e) => e.type === 'assistant.delta')
        .map((e) => String(e.delta ?? ''))
        .join('');
      expect(text.length).toBeGreaterThan(0);
      expect(second.errors()).toEqual([]);
    },
    300_000,
  );

  it('explains a dropped stream from the run status instead of guessing', async () => {
    const host = newHost();
    const activation = await host.activate();
    await activation.start();
    const inst = activation.instance as unknown as Record<string, unknown>;
    const fakeClient = (projection: Record<string, unknown> | Error) => ({
      baseUrl: BASE,
      getRun: async () => {
        if (projection instanceof Error) throw projection;
        return projection;
      },
      fetchAllMessages: async () => ({ data: [] }),
      health: async () => ({ version: '1.0.2', uptime: 1 }),
      capabilities: async () => ({ features: {} }),
    });
    // Called with the instance: the method reads this.view / this.client.
    const reconcile = (id: string, o: { streamDropped?: boolean }) =>
      (inst.reconcileRunStatus as (i: string, o: { streamDropped?: boolean }) => Promise<void>).call(inst, id, o);

    // A restart cut the turn short: the status says so, so say that.
    inst.client = fakeClient({ run_id: 'r1', status: 'interrupted' });
    await reconcile('r1', { streamDropped: true });
    expect(activation.notes().some((n) => n.includes('gateway was restarted'))).toBe(true);
    expect(activation.errors()).toEqual([]);

    // Still running while the gateway drains: warn, do not claim it ended.
    inst.client = fakeClient({ run_id: 'r2', status: 'running', shutdown_requested_at: 1 });
    await reconcile('r2', { streamDropped: true });
    expect(activation.infos().some((t) => t.includes('shutting down'))).toBe(true);

    // It finished after the stream died: the answer exists, so surface it.
    inst.client = fakeClient({ run_id: 'r3', status: 'completed' });
    await reconcile('r3', { streamDropped: true });
    expect(activation.notes().some((n) => n.includes('finished on the gateway after the stream dropped'))).toBe(true);

    // Gateway gone: one honest sentence, no invented cause.
    inst.client = fakeClient(new Error('ECONNREFUSED'));
    await reconcile('r4', { streamDropped: true });
    expect(activation.errors().some((e) => e.includes('could not be read'))).toBe(true);

    activation.dispose();
  }, 60_000);

  it('offers to acknowledge a lost outcome, and unblocks with the ids the gateway validates', async () => {
    // The gateway cannot be made to report status:"unknown" on demand (it needs
    // an authority restart mid-turn), so the run projection is the one fake
    // thing here. Everything downstream — the card, the click, the request
    // body — is the real code path.
    const host = newHost();
    const activation = await host.activate();
    await activation.start();

    const inst = activation.instance as unknown as Record<string, unknown>;
    let acked: Record<string, unknown> | null = null;
    inst.client = {
      // ensureClient() rebuilds a client whose baseUrl differs — the fake must
      // stand in for the same server, or the real one replaces it.
      baseUrl: BASE,
      getRun: async () => ({
        run_id: 'run_lost',
        status: 'unknown',
        admission_id: 'adm_lost',
        execution_generation: 2,
      }),
      resolveUnknownRun: async (runId: string, admissionId: string, executionGeneration: number) => {
        acked = { runId, admissionId, executionGeneration };
        return { run_id: runId, admission_id: admissionId, status: 'terminal', outcome: 'interrupted' };
      },
      fetchAllMessages: async () => ({ data: [] }),
      health: async () => ({ version: '1.0.2', uptime: 1 }),
      capabilities: async () => ({ features: { run_unknown_resolution: true } }),
    };
    inst.caps = { features: { run_unknown_resolution: true } };

    await (inst.reconcileRunStatus as (id: string) => Promise<void>)('run_lost');

    const card = activation.posts.find((p) => p.type === 'action');
    expect(card).toBeTruthy();
    expect(String(card?.text)).toContain('outcome was lost');
    expect(card?.label).toBe('Acknowledge');

    activation.send({ type: 'actionClick', id: String(card?.id) });
    await activation.waitFor(() => acked !== null, 10_000, 'the acknowledgement request');
    expect(acked).toEqual({ runId: 'run_lost', admissionId: 'adm_lost', executionGeneration: 2 });
    await activation.waitFor(
      () => activation.notes().some((n) => n.includes('Acknowledged')),
      10_000,
      'the receipt note',
    );
    expect(activation.errors()).toEqual([]);

    // The same recovery at reload time: a run left "unknown" while the window
    // was closed must offer the card, not vanish into the cleared record.
    const sid = activation.instance.currentSessionId ?? 'api_seed_1';
    await (inst.store as { setPending(r: unknown): Promise<void> }).setPending({
      key: 'k',
      sessionId: sid,
      runId: 'run_lost',
      startedAt: Date.now(),
    });
    const reattached = await (
      inst.resumePendingRun as (s: string, c: unknown) => Promise<boolean>
    )(sid, inst.client);
    expect(reattached).toBe(false);
    expect(activation.posts.filter((p) => p.type === 'action').length).toBeGreaterThan(1);
    expect(activation.errors()).toEqual([]);
    activation.dispose();
  }, 60_000);

  it('says so when it cannot save the record, instead of failing silently', async () => {
    // A read-only storage dir stands in for any install where the record
    // cannot be written. Silence here is what made the reload look broken.
    const dir = mkdtempSync(path.join(tmpdir(), 'vsh-ro-'));
    const inner = path.join(dir, 'storage');
    mkdirSync(inner, { recursive: true });
    chmodSync(inner, 0o555);
    try {
      const host = new Host(bundle, { store: new Map(), secrets: new Map(), storageDir: inner });
      const activation = await host.activate();
      activation.send({ type: 'ready' });
      await activation.waitFor(
        () => activation.infos().some((t) => t.includes("can't save its session record")),
        20_000,
        'the write-failure note',
      );
      // And it names the path, so nobody has to guess where it tried.
      expect(activation.infos().some((t) => t.includes('vsh-state.json'))).toBe(true);
      activation.dispose();
    } finally {
      chmodSync(inner, 0o755);
    }
  }, 60_000);

  it('copies a diagnostics block that names the gateway, session and record', async () => {
    const host = newHost();
    const activation = await host.activate();
    await activation.start();
    const cmd = bundle.__harness.commands.get('vsh.hermes.diagnostics');
    expect(cmd).toBeTypeOf('function');
    cmd?.();
    // The command is fire-and-forget (as VS Code invokes it); wait for the paste.
    await activation.waitFor(() => bundle.__harness.clipboard.length > 0, 20_000, 'the diagnostics paste');
    const pasted = bundle.__harness.clipboard;
    expect(pasted).toContain('gateway: http');
    expect(pasted).toContain('record file:');
    expect(pasted).toContain('vsh-state.json');
    expect(pasted).toContain('--- log ---');
    expect(pasted).toContain('VSHermes 2.1.1-wip');
    activation.dispose();
  }, 60_000);

  it(
    'rebuilds a still-pending approval card after a reload, and the click works',
    async () => {
      const host = newHost();
      const first = await host.activate();
      await first.start();
      first.send({ type: 'send', parts: SLOW_PROMPT });

      await first.waitFor(
        () => first.streamEvents().some((e) => e.type === 'approval.request'),
        90_000,
        'approval.request from the gate',
      );
      const sessionId = first.instance.currentSessionId as string;
      createdSessions.push(sessionId);

      first.dispose(); // reload WITHOUT answering

      const second = await host.activate();
      await second.start();
      await second.waitFor(
        () => second.notes().some((n) => n.includes('Reconnected to the run')),
        45_000,
        'the reattach note',
      );

      // The card comes back from the gateway's own list, not from a replay.
      await second.waitFor(
        () => second.streamEvents().some((e) => e.type === 'approval.request'),
        30_000,
        'the rebuilt approval card',
      );
      const before = approvalPosts;
      second.send({ type: 'approve', decision: 'once' });
      await second.waitFor(
        () => second.infos().some((t) => t.startsWith('Approval resolved')),
        30_000,
        'approval to resolve',
      );
      expect(approvalPosts).toBe(before + 1);
      expect(second.errors()).toEqual([]);

      // The turn must end visibly. Which signal arrives depends on timing: a
      // reattach deliberately skips the replay, so if the run finished while
      // the window was away there is no terminal event to deliver — the
      // reconcile path says so instead.
      await second.waitFor(
        () =>
          second.streamEvents().some((e) => e.type === 'run.completed' || e.type === 'done') ||
          second.notes().some((n) => n.includes('finished on the gateway after the stream dropped')),
        120_000,
        'the turn to end visibly',
      );
      expect(second.errors()).toEqual([]);
    },
    300_000,
  );
});
