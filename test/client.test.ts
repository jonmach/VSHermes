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
