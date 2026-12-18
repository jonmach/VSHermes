import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HermesApiError, HermesClient } from '../src/api/client';
import type { StreamEvent } from '../src/api/types';
import { MockHermesServer } from './mockServer';

let server: MockHermesServer;
let client: HermesClient;

beforeAll(async () => {
  server = new MockHermesServer();
  await server.start();
  client = new HermesClient(server.baseUrl, server.apiKey);
});

afterAll(async () => {
  await server.stop();
});

describe('HermesClient (against contract mock)', () => {
  it('fetches health', async () => {
    const h = await client.health();
    expect(h.version).toBe('0.20.0');
  });

  it('fetches capabilities', async () => {
    const c = await client.capabilities();
    expect(c.features.session_chat).toBe(true);
    expect(c.endpoints.session_chat_stream.path).toBe('/api/sessions/{session_id}/chat/stream');
  });

  it('fetches model options with string model IDs (real Hermes shape)', async () => {
    const opts = await client.modelOptions();
    expect(opts.providers.length).toBeGreaterThan(0);
    const prov = opts.providers[0];
    // Real Hermes returns `models` as an array of plain string IDs, not objects.
    expect(Array.isArray(prov.models)).toBe(true);
    expect(prov.models[0]).toBe('deepseek-v4-flash');
  });

  it('asks for a live refresh on ?refresh=1 and returns the refreshed list', async () => {
    const plain = await client.modelOptions();
    expect(plain.providers.some((p) => p.slug === 'lmstudio')).toBe(false);
    expect(server.modelOptionsQueries.at(-1)).toBe('');

    const refreshed = await client.modelOptions(true);
    const lm = refreshed.providers.find((p) => p.slug === 'lmstudio');
    expect(lm?.models).toEqual(['qwen3-8b', 'gemma-3-12b']);
    expect(server.modelOptionsQueries.at(-1)).toBe('?refresh=1');
  });

  it('lists sessions', async () => {
    const res = await client.listSessions();
    expect(res.data.length).toBe(2);
  });

  it('creates a session', async () => {
    const res = await client.createSession();
    expect(res.session.id).toMatch(/^api_/);
  });

  it('maps duplicate-title error to HermesApiError with code', async () => {
    await client.createSession('Taken title');
    const err = await client.createSession('Taken title').catch((e) => e);
    expect(err).toBeInstanceOf(HermesApiError);
    expect((err as HermesApiError).status).toBe(400);
    expect((err as HermesApiError).code).toBe('invalid_title');
    expect((err as HermesApiError).message).toContain('Title already in use');
  });

  it('gets, patches and deletes a session', async () => {
    const created = await client.createSession();
    const id = created.session.id;
    const got = await client.getSession(id);
    expect(got.session.id).toBe(id);
    await client.patchSession(id, { title: 'renamed' });
    const after = await client.getSession(id);
    expect(after.session.title).toBe('renamed');
    await client.deleteSession(id);
    const err = await client.getSession(id).catch((e) => e);
    expect((err as HermesApiError).status).toBe(404);
  });

  it('forks a session (auto-suffixed title)', async () => {
    const created = await client.createSession('Forkable');
    const fork = await client.forkSession(created.session.id);
    expect(fork.session.id).not.toBe(created.session.id);
    expect(fork.session.title).toBe('Forkable #2');
  });

  it('locks a model on a session', async () => {
    const created = await client.createSession();
    const res = await client.lockModel(created.session.id, 'gpt-x');
    expect(res.runtime.model_lock).toBe('accepted');
  });

  it('locks a model with a provider (picker path sends the slug)', async () => {
    const created = await client.createSession();
    const res = await client.lockModel(created.session.id, 'qwen3.6-27b-mtp', 'lmstudio');
    expect(res.runtime.model_lock).toBe('accepted');
    expect(res.runtime.provider).toBe('lmstudio');
  });

  it('sends the locked provider with the run (runs surface has no lock fallback)', async () => {
    const created = await client.createSession();
    const handle = client.runChatStream(created.session.id, 'qwen3.6-27b-mtp', 'lmstudio', 'Reply with exactly: PONG', () => {});
    await handle.done;
    expect(server.lastRunBody?.model).toBe('qwen3.6-27b-mtp');
    expect(server.lastRunBody?.provider).toBe('lmstudio');
  });

  it('sends a non-streaming chat', async () => {
    const created = await client.createSession();
    const res = await client.sessionChat(created.session.id, 'Reply with exactly: PONG');
    expect(res.message.content).toBe('PONG');
    expect(res.usage.total_tokens).toBeGreaterThan(0);
  });

  it('streams chat and receives the full event sequence', async () => {
    const created = await client.createSession();
    const events: string[] = [];
    const handle = client.sessionChatStream(created.session.id, 'Reply with exactly: PONG', (ev) => events.push(ev.type));
    await handle.done;
    expect(events).toEqual([
      'run.started',
      'message.started',
      'assistant.delta',
      'assistant.delta',
      'tool.started',
      'tool.progress',
      'tool.completed',
      'assistant.completed',
      'run.completed',
      'done',
    ]);
  });

  it('stream aborts on request', async () => {
    const created = await client.createSession();
    let done = false;
    const handle = client.sessionChatStream(created.session.id, 'x', () => undefined);
    handle.done.then(() => (done = true));
    handle.abort();
    await new Promise((r) => setTimeout(r, 50));
    expect(done).toBe(true);
  });

  it('creates and stops a run', async () => {
    const run = await client.createRun('hermes-agent', 'PONG');
    expect(run.run_id).toMatch(/^run_/);
    const stopped = await client.stopRun(run.run_id);
    expect(stopped).toEqual({ ok: true });
  });

  it('steers a run (live-verified 0.20.4+ contract)', async () => {
    const run = await client.createRun('hermes-agent', 'PONG');
    const res = await client.steerRun(run.run_id, 'focus on the failing test');
    expect(res).toEqual({ object: 'hermes.run.steer', run_id: run.run_id, accepted: true });
  });

  it('resolves an approval', async () => {
    const run = await client.createRun('hermes-agent', 'PONG');
    const res = await client.approveRun(run.run_id, 'once');
    expect(res).toEqual({
      object: 'hermes.run.approval_response',
      run_id: run.run_id,
      choice: 'once',
      resolved: 1,
    });
    // Pre-authority gateway: the legacy body is what it accepts, and no extra
    // keys may be added.
    expect(server.lastApprovalBody).toEqual({ choice: 'once' });
  });

  it('answers an approval with the authority triple when the run has a control', async () => {
    // The user-facing symptom this guards (VSHermes 2.0.14 on Hermes 1.0.2):
    // clicking Once sent {choice:"once"} to a gateway whose session authority
    // requires the key set to be exactly {request_id, execution_generation,
    // choice}, so every click returned 400 invalid_params, the approval stayed
    // pending, and the turn ended with no output.
    const run = await client.createRun('hermes-agent', 'PONG');
    const res = await client.approveRun(run.run_id, 'once', {
      kind: 'approval',
      prompt_id: 'prompt_abc123',
      execution_generation: 4,
      choices: ['once', 'deny', 'session', 'always'],
    });
    expect(res).toEqual({ run_id: run.run_id, status: 'resolved', prompt_id: 'prompt_abc123' });
    expect(server.lastApprovalBody).toEqual({
      request_id: 'prompt_abc123',
      execution_generation: 4,
      choice: 'once',
    });
    // Exact key set: set equality is what the authority checks, so an extra
    // key is a 400 just as surely as a missing one.
    expect(Object.keys(server.lastApprovalBody ?? {}).sort()).toEqual([
      'choice',
      'execution_generation',
      'request_id',
    ]);
  });

  it('falls back to the bare choice when the control has no generation', async () => {
    // A projection that carries a control without a generation cannot satisfy
    // the authority — sending request_id alone would be a guaranteed 400, so
    // the client keeps the legacy body rather than half the triple.
    const run = await client.createRun('hermes-agent', 'PONG');
    await client.approveRun(run.run_id, 'deny', { kind: 'approval', prompt_id: 'prompt_abc123' });
    expect(server.lastApprovalBody).toEqual({ choice: 'deny' });
  });

  it('sends an Idempotency-Key and reports a replay', async () => {
    const run = await client.createRun('hermes-agent', 'PONG', undefined, undefined, undefined, 'vsh-key-1');
    expect(server.lastRunHeaders['idempotency-key']).toBe('vsh-key-1');
    expect(run.replayed).toBeFalsy();

    // Same key, same body: the gateway replays the original run instead of
    // starting a second turn (live-verified: 202 + Idempotency-Replayed: true).
    const again = await client.createRun('hermes-agent', 'PONG', undefined, undefined, undefined, 'vsh-key-1');
    expect(again.run_id).toBe(run.run_id);
    expect(again.replayed).toBe(true);
  });

  it('omits the header when no key is given', async () => {
    await client.createRun('hermes-agent', 'PONG');
    expect(server.lastRunHeaders['idempotency-key']).toBeUndefined();
  });

  it('attaches to an existing run and delivers its events', async () => {
    // The reattach path used after a window reload: no POST, just the events
    // stream, normalized the same way a fresh submit is.
    const seen: string[] = [];
    await client.attachRun('run_test_runs1', 'api_seed_1', (ev) => seen.push(ev.type)).done;
    expect(seen).toContain('tool.started');
    expect(seen).toContain('approval.request');
    expect(seen[seen.length - 1]).toBe('done');
  });

  it('reattaches with no replay at all', async () => {
    // The transcript just fetched is the record of the past; replaying the
    // buffer on top of it duplicates finished turns and resurrects approval
    // cards that were already answered. So the reattach asks for the live tail
    // only, via a Last-Event-ID past any real sequence.
    await client.attachRun('run_test_runs1', 'api_seed_1', () => undefined).done;
    expect(server.lastEventsHeaders['last-event-id']).toBe('9007199254740991');
  });

  it('reads the shutdown signals 1.0.x puts on the run projection', async () => {
    // A run cut short by a gateway restart is not a mystery connection error:
    // the status says `interrupted`, and a run still draining carries
    // shutdown_requested_at.
    server.runProjection = { object: 'hermes.run', status: 'interrupted', shutdown_requested_at: 1797200000 };
    const run = await client.getRun('run_test_runs1');
    expect(run.status).toBe('interrupted');
    expect(run.shutdown_requested_at).toBe(1797200000);
  });

  it('acknowledges a lost outcome with exactly the two ids the gateway wants', async () => {
    // Field set is validated exactly: extra or missing keys are 400.
    const receipt = await client.resolveUnknownRun('run_test_runs1', 'adm_known', 3);
    expect(server.lastResolveUnknownBody).toEqual({ admission_id: 'adm_known', execution_generation: 3 });
    expect(receipt.status).toBe('terminal');
    expect(receipt.outcome).toBe('interrupted');
  });

  it('surfaces a rejected acknowledgement instead of pretending it worked', async () => {
    await expect(client.resolveUnknownRun('run_test_runs1', 'adm_wrong', 1)).rejects.toThrow(/not_found/);
  });

  it('keeps the gateway seq on normalized events (the resume point)', async () => {
    // Dropping seq here silently disabled resume: the record had nothing to
    // store, so every reload replayed the run from zero.
    const seen: { type: string; seq?: number }[] = [];
    await client.attachRun('run_test_runs1', 'api_seed_1', (ev) => seen.push(ev)).done;
    const withSeq = seen.filter((e) => typeof e.seq === 'number');
    expect(withSeq.length).toBe(seen.length);
    expect(seen.at(-1)?.type).toBe('done');
  });

  it('creates a run with model and session_id in the body', async () => {
    const run = await client.createRun('deepseek-v4-flash', 'PONG', 'api_seed_1');
    expect(run.run_id).toMatch(/^run_/);
    expect(server.lastRunBody).toEqual({
      input: 'PONG',
      model: 'deepseek-v4-flash',
      session_id: 'api_seed_1',
    });
    // No session_id when omitted (fresh-session path).
    await client.createRun(undefined, 'PONG');
    expect(server.lastRunBody).toEqual({ input: 'PONG' });
    // Parts (the extension's real message shape) get wrapped in a user
    // message — the runs API 400s on a bare parts array.
    await client.createRun('deepseek-v4-flash', [{ type: 'text', text: 'hello' }], 'api_seed_1');
    expect(server.lastRunBody).toEqual({
      input: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      model: 'deepseek-v4-flash',
      session_id: 'api_seed_1',
    });
  });

  it('streams a runs-based chat and normalizes events (approval flow)', async () => {
    const events: StreamEvent[] = [];
    const handle = client.runChatStream(
      'api_seed_1',
      'deepseek-v4-flash',
      undefined,
      'run rm -rf /tmp/x',
      (ev) => events.push(ev),
    );
    await handle.done;
    expect(events.map((e) => e.type)).toEqual([
      'run.started',
      'message.started',
      'tool.started',
      'approval.request',
      'approval.responded',
      'tool.completed',
      'tool.failed',
      'assistant.delta',
      'assistant.completed',
      'run.completed',
      'done',
    ]);
    // The runs POST carried the session + model.
    expect(server.lastRunBody).toEqual({
      input: 'run rm -rf /tmp/x',
      model: 'deepseek-v4-flash',
      session_id: 'api_seed_1',
    });
    // Normalized payloads: tool.started carries tool_name, approval.request
    // passes the server's command/choices through, run.completed carries usage.
    const toolStarted = events.find((e) => e.type === 'tool.started') as { tool_name: string };
    expect(toolStarted.tool_name).toBe('terminal');
    const approval = events.find((e) => e.type === 'approval.request') as {
      command?: string;
      choices?: string[];
      request_id?: string;
    };
    expect(approval.command).toBe('rm -rf /tmp/x');
    expect(approval.choices).toEqual(['once', 'session', 'always', 'deny']);
    expect(approval.request_id).toBe('req_1');
    const completed = events.find((e) => e.type === 'run.completed') as { usage?: { total_tokens: number } };
    expect(completed.usage?.total_tokens).toBe(12);
    const assistant = events.find((e) => e.type === 'assistant.completed') as { content: string };
    expect(assistant.content).toContain('BLOCKED');
  });

  it('throws a friendly connection error when unreachable', async () => {
    const c = new HermesClient('http://127.0.0.1:1', 'x');
    const err = await c.health().catch((e) => e);
    expect(err).toBeInstanceOf(HermesApiError);
    expect((err as HermesApiError).code).toBe('connection_failed');
    expect((err as HermesApiError).message).toContain('gateway running');
  });

  it('rejects unauthenticated requests with 401 mapping', async () => {
    const bad = new HermesClient(server.baseUrl, 'wrong-key');
    const err = await bad.listSessions().catch((e) => e);
    expect(err).toBeInstanceOf(HermesApiError);
    expect((err as HermesApiError).status).toBe(401);
  });

  it('fetches skills and toolsets', async () => {
    const skills = await client.listSkills();
    expect(skills.data.length).toBeGreaterThan(0);
    const ts = await client.listToolsets();
    expect(ts.data[0].name).toBe('web');
  });
});
