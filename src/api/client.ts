/**
 * HermesClient — typed HTTP + SSE client for the Hermes API Server.
 *
 * All endpoint paths and response shapes verified against Hermes 0.20.0.
 */

import type {
  ApprovalDecision,
  Capabilities,
  ChatMessage,
  HealthDetailed,
  HealthStatus,
  MessagePart,
  MessagesResponse,
  ModelLockResponse,
  ModelOptionsResponse,
  RunControl,
  RunInfo,
  RunResolution,
  RuntimeInfo,
  SessionChatRequest,
  SessionChatResponse,
  SessionListResponse,
  SessionResponse,
  SkillInfo,
  StreamEvent,
  ToolsetInfo,
  UserMessage,
} from './types';

export class HermesApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly type?: string,
  ) {
    super(message);
    this.name = 'HermesApiError';
  }
}

export interface StreamHandle {
  /** Abort the underlying request (used by Stop). */
  abort(): void;
  /** Resolves when the stream ends (or fails). */
  done: Promise<void>;
}

interface RawSseFrame {
  event: string;
  data: string;
}

/**
 * Parse an SSE byte stream from a ReadableStream<Uint8Array>.
 * Emits { event, data } frames for each blank-line-delimited block.
 * Handles CRLF, multi-line `data:` continuation, and `data: [DONE]`.
 *
 * Comment-only blocks (e.g. the gateway's `: keepalive` lines) carry no
 * event or data — they are not emitted as frames, but `onKeepalive` (when
 * provided) fires so the caller can distinguish "connection alive, server
 * grinding" from "connection dead" (no bytes at all).
 */
export async function parseSse(
  body: ReadableStream<Uint8Array>,
  onFrame: (frame: RawSseFrame) => void,
  signal?: AbortSignal,
  onKeepalive?: () => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const flushBlock = (block: string) => {
    let event = 'message';
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) {
        event = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) {
      // Comment-only frame (`: keepalive`) — the connection is alive but
      // no event arrived. Not a frame; report the liveness signal.
      if (onKeepalive && block.trim().length > 0) onKeepalive();
      return;
    }
    const data = dataLines.join('\n');
    if (data === '[DONE]') return;
    onFrame({ event, data });
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    // Block separator is \n\n (LF) or \r\n\r\n (CRLF) — take the earliest.
    let idx: number;
    for (;;) {
      const sepLf = buffer.indexOf('\n\n');
      const sepCrlf = buffer.indexOf('\r\n\r\n');
      if (sepLf === -1 && sepCrlf === -1) break;
      idx = sepLf === -1 ? sepCrlf : sepCrlf === -1 ? sepLf : Math.min(sepLf, sepCrlf);
      const block = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      flushBlock(block.replace(/\r$/, ''));
    }
  }
  if (buffer.trim().length > 0) {
    flushBlock(buffer);
  }
}

/** A Last-Event-ID past any real sequence: attach with no replay at all. The
 *  gateway only sends events whose seq is higher, so this asks for the live
 *  tail and nothing before it. */
const SKIP_REPLAY = 9_007_199_254_740_991;

export class HermesClient {
  readonly baseUrl: string;
  private readonly apiKey: string;

  constructor(baseUrl: string, apiKey: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.apiKey = apiKey;
  }

  // ── plumbing ─────────────────────────────────────────────────────

  private headers(extra?: Record<string, string>): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json', ...extra };
    // Keyless clients (loopback with no resolved key) send no Authorization
    // header at all — an empty `Bearer ` token is not the same as no key.
    if (this.apiKey) h.Authorization = `Bearer ${this.apiKey}`;
    return h;
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    return (await this.requestWithResponse<T>(path, init)).body;
  }

  /** The same call, keeping the Response object: the runs submit needs a
   *  header (`Idempotency-Replayed`) that only the response carries. */
  private async requestWithResponse<T>(
    path: string,
    init?: RequestInit,
  ): Promise<{ body: T; res: Response }> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, {
        ...init,
        headers: this.headers(init?.headers as Record<string, string> | undefined),
      });
    } catch (err) {
      throw new HermesApiError(
        `Cannot reach Hermes at ${this.baseUrl} (${(err as Error).message}). Is the gateway running?`,
        0,
        'connection_failed',
      );
    }
    if (!res.ok) {
      const detail = await this.readErrorBody(res);
      throw new HermesApiError(
        detail.message || `${res.status} ${res.statusText}`,
        res.status,
        detail.code,
        detail.type,
      );
    }
    if (res.status === 204) return { body: undefined as T, res };
    return { body: (await res.json()) as T, res };
  }

  private async readErrorBody(res: Response): Promise<{ message?: string; code?: string; type?: string }> {
    try {
      const body = (await res.json()) as {
        error?: { message?: string; code?: string; type?: string };
      };
      return body.error ?? {};
    } catch {
      return {};
    }
  }

  // ── health & capabilities ────────────────────────────────────────

  health(): Promise<HealthStatus> {
    return this.request<HealthStatus>('/health', { method: 'GET' });
  }

  capabilities(): Promise<Capabilities> {
    return this.request<Capabilities>('/v1/capabilities', { method: 'GET' });
  }

  // ── sessions ─────────────────────────────────────────────────────

  listSessions(limit = 100): Promise<SessionListResponse> {
    return this.request<SessionListResponse>(
      `/api/sessions?limit=${limit}&order=latest`,
      { method: 'GET' },
    );
  }

  /** Titles are unique per API server — omit it and let Hermes derive one. */
  createSession(title?: string): Promise<SessionResponse> {
    return this.request<SessionResponse>('/api/sessions', {
      method: 'POST',
      body: JSON.stringify(title ? { title } : {}),
    });
  }

  getSession(id: string): Promise<SessionResponse> {
    return this.request<SessionResponse>(`/api/sessions/${encodeURIComponent(id)}`, {
      method: 'GET',
    });
  }

  patchSession(id: string, patch: { title?: string }): Promise<SessionResponse> {
    return this.request<SessionResponse>(`/api/sessions/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  }

  /** Fetch the complete transcript (oldest→newest), paginating past the
   *  server's 500-message page cap. The response's session_id is the
   *  server-RESOLVED id: the messages endpoint resolves compression chains
   *  to their current tip (verified live), so a resolved id different from
   *  the one asked for is how a client detects that the session was
   *  compacted — the /v1/runs surface never announces rotation. */
  async fetchAllMessages(id: string): Promise<MessagesResponse> {
    const data: ChatMessage[] = [];
    let sessionId = id;
    const PAGE = 200;
    for (let offset = 0; ; offset += PAGE) {
      const page = await this.sessionMessages(id, PAGE, offset);
      if (page.session_id) sessionId = page.session_id;
      data.push(...page.data);
      if (page.data.length < PAGE) break;
    }
    return {
      object: 'list',
      session_id: sessionId,
      data,
      pagination: { limit: PAGE, offset: 0, order: 'oldest', returned: data.length },
    };
  }

  deleteSession(id: string): Promise<void> {
    return this.request<void>(`/api/sessions/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  /** GET /api/sessions/{id}/messages.
   *  With NO limit → the server's default page: the LATEST 500 messages
   *  (cheap poll for the tail). With a limit → deterministic oldest-first
   *  pagination via limit+offset+order=oldest (verified live 0.20.5: an
   *  explicit limit without order defaults to OLDEST, which would silently
   *  miss the newest messages of a >500-message session). */
  sessionMessages(id: string, limit?: number, offset = 0): Promise<MessagesResponse> {
    const query =
      limit === undefined
        ? ''
        : `?limit=${limit}&offset=${offset}&order=oldest`;
    return this.request<MessagesResponse>(
      `/api/sessions/${encodeURIComponent(id)}/messages${query}`,
      { method: 'GET' },
    );
  }

  forkSession(id: string): Promise<SessionResponse> {
    return this.request<SessionResponse>(`/api/sessions/${encodeURIComponent(id)}/fork`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  }

  lockModel(sessionId: string, model: string, provider?: string): Promise<ModelLockResponse> {
    const body: Record<string, string> = { model };
    if (provider) body.provider = provider;
    return this.request<ModelLockResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/model`,
      { method: 'POST', body: JSON.stringify(body) },
    );
  }

  // ── chat ─────────────────────────────────────────────────────────

  async sessionChat(sessionId: string, message: UserMessage): Promise<SessionChatResponse> {
    const body: SessionChatRequest = { message };
    return this.request<SessionChatResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/chat`,
      { method: 'POST', body: JSON.stringify(body) },
    );
  }

  /**
   * Streaming chat. Parses the SSE stream and dispatches typed events.
   * Returns a handle with abort() + done (for the Stop button).
   */
  sessionChatStream(
    sessionId: string,
    message: UserMessage,
    onEvent: (event: StreamEvent) => void,
    signal?: AbortSignal,
    onKeepalive?: () => void,
  ): StreamHandle {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });

    const body: SessionChatRequest = { message };
    const done = (async () => {
      let res: Response;
      try {
        res = await fetch(`${this.baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/chat/stream`, {
          method: 'POST',
          headers: this.headers(),
          body: JSON.stringify(body),
          signal: controller.signal,
        });
      } catch (err) {
        if ((err as Error).name === 'AbortError') return;
        throw new HermesApiError(
          `Cannot reach Hermes at ${this.baseUrl} (${(err as Error).message})`,
          0,
          'connection_failed',
        );
      }
      if (!res.ok || !res.body) {
        const detail = await this.readErrorBody(res);
        throw new HermesApiError(
          detail.message || `${res.status} ${res.statusText}`,
          res.status,
          detail.code,
          detail.type,
        );
      }
      await parseSse(res.body, (frame) => {
        try {
          const parsed = JSON.parse(frame.data) as StreamEvent;
          onEvent({ ...parsed, type: frame.event } as StreamEvent);
        } catch {
          // Non-JSON data frames are ignored.
        }
      }, controller.signal, onKeepalive);
    })();

    return {
      abort: () => controller.abort(),
      done,
    };
  }

  // ── runs ─────────────────────────────────────────────────────────

  createRun(
    model: string | undefined,
    input: UserMessage,
    sessionId?: string,
    provider?: string,
    history?: { role: string; content: string }[],
    idempotencyKey?: string,
  ): Promise<RunInfo> {
    // The runs API needs the model+provider explicitly (it does NOT fall
    // back to the session's locked model — that lock is honored only by the
    // session-chat surface, verified live 0.20.5) and persists the turn into
    // `session_id`'s transcript. `input` accepts a plain string OR an
    // OpenAI-style message array whose last item carries `content` —
    // VSHermes parts are content blocks, so wrap them in a user message (a
    // bare parts array 400s with "No user message found in input").
    // `history` rides the explicit conversation_history field — the runs
    // surface is stateless BY DESIGN (it never loads session history), so
    // this is the client's only way to give the model context.
    const body: Record<string, unknown> = {};
    body.input =
      typeof input === 'string'
        ? input
        : [{ role: 'user', content: input as MessagePart[] }];
    if (model) body.model = model;
    if (provider) body.provider = provider;
    if (sessionId) body.session_id = sessionId;
    if (history && history.length > 0) body.conversation_history = history;
    // A key makes the submit safely retryable: an identical retry returns the
    // ORIGINAL run_id with `Idempotency-Replayed: true` (202, live-verified),
    // including after a gateway restart. The same key with a different body is
    // a 409 idempotency_key_conflict by design, so one key per submission.
    const headers: Record<string, string> = {};
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    return this.requestWithResponse<RunInfo>('/v1/runs', {
      method: 'POST',
      body: JSON.stringify(body),
      headers,
    }).then(({ body: run, res }) =>
      res.headers.get('Idempotency-Replayed') === 'true' ? { ...run, replayed: true } : run,
    );
  }

  /**
   * Runs-based streaming chat — the approval-capable surface on stock Hermes.
   *
   * POST /v1/runs (input + model + provider + session_id) → run_id, then GET
   * /v1/runs/{run_id}/events (SSE). Unlike the session-chat stream, the runs
   * stream embeds the event type INSIDE each JSON frame ({"event":
   * "message.delta", ...}) — there is no `event:` SSE line — and ends after
   * `run.completed` with NO `done` frame (verified live 0.20.5). Events are
   * normalized to the same StreamEvent vocabulary the webview already
   * consumes, including a synthesized run.started / message.started /
   * assistant.completed / done.
   *
   * `provider` must be sent explicitly: the runs surface ignores the
   * session's persisted model lock (model_config.browser_model_lock is not
   * consulted, and the API does not expose it), so a picked local model
   * would otherwise fall back to the gateway default provider.
   */
  runChatStream(
    sessionId: string,
    model: string | undefined,
    provider: string | undefined,
    message: UserMessage,
    onEvent: (event: StreamEvent) => void,
    signal?: AbortSignal,
    onKeepalive?: () => void,
    history?: { role: string; content: string }[],
    idempotencyKey?: string,
  ): StreamHandle {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });

    const done = (async () => {
      let run: RunInfo;
      try {
        run = await this.createRun(model, message, sessionId, provider, history, idempotencyKey);
      } catch (err) {
        if ((err as Error).name === 'AbortError') return;
        throw err;
      }
      const runId = run.run_id;
      const messageId = `msg_${runId.replace(/^run_/, '')}`;
      const base = { run_id: runId, session_id: sessionId };
      const synth = (type: string, extra: Record<string, unknown> = {}): StreamEvent =>
        ({ ...base, ...extra, type } as StreamEvent);

      // The POST response IS the start signal — the runs stream has no
      // run.started and no message.started.
      onEvent(synth('run.started', {
        user_message: { role: 'user', content: message },
        runtime: { provider: '', model: '', route_source: '' },
      }));
      onEvent(synth('message.started', { message: { id: messageId, role: 'assistant' } }));

      await this.readRunEvents(run.run_id, sessionId, onEvent, controller.signal, onKeepalive);
    })();

    return {
      abort: () => controller.abort(),
      done,
    };
  }

  /** Read a run's events and normalize them to the webview's vocabulary.
   *  Shared by a fresh submit and a reattach: Hermes replays a run's buffered
   *  tail to a new subscriber, which is what makes reload-resume work. */
  private async readRunEvents(
    runId: string,
    sessionId: string,
    onEvent: (event: StreamEvent) => void,
    signal: AbortSignal | undefined,
    onKeepalive?: () => void,
    lastSeq = -1,
  ): Promise<void> {
    const messageId = `msg_${runId.replace(/^run_/, '')}`;
    const base = { run_id: runId, session_id: sessionId };
    // `frameSeq` is set per frame before each normalization and rides along, so
    // downstream code (the pending-run record) can see how far it has read.
    let frameSeq: number | undefined;
    const synth = (type: string, extra: Record<string, unknown> = {}): StreamEvent =>
      ({
        ...base,
        ...(frameSeq === undefined ? {} : { seq: frameSeq }),
        ...extra,
        type,
      }) as StreamEvent;
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/v1/runs/${encodeURIComponent(runId)}/events`, {
        method: 'GET',
        // Last-Event-ID is the standard SSE resume header and the gateway reads
        // it (also as ?last_seq=): only events with a HIGHER seq are sent.
        headers: this.headers(lastSeq >= 0 ? { 'Last-Event-ID': String(lastSeq) } : undefined),
        signal,
      });
    } catch (err) {
      if ((err as Error).name === 'AbortError') return;
      throw new HermesApiError(
        `Cannot reach Hermes at ${this.baseUrl} (${(err as Error).message})`,
        0,
        'connection_failed',
      );
    }
    if (!res.ok || !res.body) {
      const detail = await this.readErrorBody(res);
      throw new HermesApiError(
        detail.message || `${res.status} ${res.statusText}`,
        res.status,
        detail.code,
        detail.type,
      );
    }
    await parseSse(res.body, (frame) => {
      try {
        const parsed = JSON.parse(frame.data) as { event?: string } & Record<string, unknown>;
        const type = parsed.event;
        if (!type) return;
        // Keep the gateway's sequence number on every normalized event: it is
        // the resume point a reloaded window asks for (Last-Event-ID), and
        // dropping it here silently disabled resume.
        frameSeq = typeof parsed.seq === 'number' ? parsed.seq : undefined;
        switch (type) {
          case 'message.delta':
            onEvent(synth('assistant.delta', { message_id: messageId, delta: String(parsed.delta ?? '') }));
            break;
          case 'tool.started':
            onEvent(synth('tool.started', {
              message_id: messageId,
              tool_name: String(parsed.tool ?? ''),
              preview: (parsed.preview as string | null) ?? null,
              args: null,
            }));
            break;
          case 'tool.completed':
            onEvent(synth('tool.completed', {
              message_id: messageId,
              tool_name: String(parsed.tool ?? ''),
              preview: null,
              args: null,
            }));
            // The runs stream flags failures on tool.completed itself
            // (error: true) — the webview needs tool.failed to flip the card.
            if (parsed.error) {
              onEvent(synth('tool.failed', {
                message_id: messageId,
                tool_name: String(parsed.tool ?? ''),
                preview: null,
                args: null,
              }));
            }
            break;
          case 'reasoning.available':
            onEvent(synth('tool.progress', {
              message_id: messageId,
              tool_name: '_thinking',
              delta: String(parsed.text ?? ''),
            }));
            break;
          case 'approval.request':
            onEvent(synth('approval.request', {
              command: parsed.command,
              preview: parsed.preview,
              pattern_key: parsed.pattern_key,
              pattern_keys: parsed.pattern_keys,
              description: parsed.description,
              allow_permanent: parsed.allow_permanent,
              allow_session: parsed.allow_session,
              request_id: parsed.request_id,
              choices: parsed.choices,
            }));
            break;
          case 'approval.responded':
            onEvent(synth('approval.responded', { choice: parsed.choice, resolved: parsed.resolved }));
            break;
          case 'run.completed':
            onEvent(synth('assistant.completed', {
              message_id: messageId,
              content: String(parsed.output ?? ''),
              completed: true,
              partial: false,
              interrupted: false,
              runtime: ((parsed.usage as { runtime?: RuntimeInfo } | undefined)?.runtime ?? {}) as RuntimeInfo,
            }));
            onEvent(synth('run.completed', {
              message_id: messageId,
              completed: true,
              messages: [],
              usage: parsed.usage,
            }));
            onEvent(synth('done'));
            break;
          case 'run.interrupted':
            // The gateway is shutting down mid-run; 1.0.x reports this as its
            // own event instead of ending the stream silently.
            onEvent(
              synth('run.interrupted', {
                message: String(parsed.message ?? 'The gateway shut down during this turn.'),
                shutdown_requested_at: parsed.shutdown_requested_at ?? null,
              }),
            );
            break;
          case 'run.failed':
            onEvent(synth('run.failed', { error: String(parsed.error ?? 'unknown error') }));
            break;
          case 'run.cancelled':
            onEvent(synth('run.cancelled'));
            break;
          case 'error':
            onEvent(synth('error', { message: String(parsed.message ?? 'unknown error') }));
            break;
          default:
            // Unknown frames are ignored — forward compatibility.
            break;
        }
      } catch {
        // Non-JSON data frames are ignored.
      }
    }, signal, onKeepalive);
  }

  /** Attach to a run that is already in flight — e.g. after a window reload —
   *  and stream its events. Hermes replays a run's buffered tail to a new
   *  subscriber, so the caller sees the frames the original subscriber saw.
   *
   *  A reattach deliberately SKIPS the replay: the transcript that was just
   *  fetched is the record of everything before the reload, so re-rendering
   *  the buffer on top of it would duplicate finished turns — and would show
   *  approval cards that were already answered. A still-pending approval is
   *  rebuilt from the run projection instead, which is the only source that
   *  knows it is still live. */
  attachRun(
    runId: string,
    sessionId: string,
    onEvent: (event: StreamEvent) => void,
    onKeepalive?: () => void,
  ): StreamHandle {
    const controller = new AbortController();
    return {
      done: this.readRunEvents(runId, sessionId, onEvent, controller.signal, onKeepalive, SKIP_REPLAY),
      abort: () => controller.abort(),
    };
  }
  /** Acknowledge a run whose outcome was lost (authority restart mid-turn).
   *  The gateway refuses further turns in that session until it is done, so
   *  this is the difference between "stuck forever" and "here is what
   *  happened". The server validates the field set exactly:
   *  {admission_id, execution_generation} and nothing else. */
  async resolveUnknownRun(
    runId: string,
    admissionId: string,
    executionGeneration: number,
  ): Promise<RunResolution> {
    return this.request<RunResolution>(
      `/v1/runs/${encodeURIComponent(runId)}/resolve-unknown`,
      {
        method: 'POST',
        body: JSON.stringify({
          admission_id: admissionId,
          execution_generation: executionGeneration,
        }),
      },
    );
  }



  getRun(runId: string): Promise<RunInfo> {
    return this.request<RunInfo>(`/v1/runs/${encodeURIComponent(runId)}`, {
      method: 'GET',
    });
  }

  stopRun(runId: string): Promise<unknown> {
    return this.request(`/v1/runs/${encodeURIComponent(runId)}/stop`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  }

  /** POST /v1/runs/{runId}/steer — inject guidance into a running agent (0.20.4+). */
  steerRun(runId: string, input: string): Promise<unknown> {
    return this.request(`/v1/runs/${encodeURIComponent(runId)}/steer`, {
      method: 'POST',
      body: JSON.stringify({ input }),
    });
  }

  approveRun(runId: string, decision: ApprovalDecision, control?: RunControl | null): Promise<unknown> {
    // The API server reads the `choice` field (values: once/session/always/
    // deny) — sending `decision` made every approval fail with 400
    // "Invalid approval choice".
    //
    // Two server generations answer this route. A gateway with a session
    // authority (Hermes 1.0.x, the build that advertises
    // `run_unknown_resolution`) hands the POST to
    // api_server_authority_runs.respond_run, which refuses unless the body's
    // key set is EXACTLY {request_id, execution_generation, choice} — missing
    // and extra keys both come back as HTTP 400 invalid_params, and a body of
    // just {choice} therefore fails every time and leaves the approval
    // pending. Older gateways take the bare {choice}. Both accept the bare
    // form only in the old build, so the triple is sent whenever the run
    // projection supplied a generation.
    const body =
      control && typeof control.execution_generation === 'number'
        ? {
            request_id: control.prompt_id,
            execution_generation: control.execution_generation,
            choice: decision,
          }
        : { choice: decision };
    return this.request(`/v1/runs/${encodeURIComponent(runId)}/approval`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  // ── discovery ────────────────────────────────────────────────────

  /** Picker payload. With `refresh`, ask the gateway to re-read every
   *  provider's live model list (e.g. a local server's /v1/models) instead
   *  of serving the list it already holds. */
  modelOptions(refresh = false): Promise<ModelOptionsResponse> {
    return this.request<ModelOptionsResponse>(
      `/api/model/options${refresh ? '?refresh=1' : ''}`,
      { method: 'GET' },
    );
  }

  listSkills(): Promise<{ data: SkillInfo[] }> {
    return this.request<{ data: SkillInfo[] }>('/v1/skills', { method: 'GET' });
  }

  listToolsets(): Promise<{ data: ToolsetInfo[] }> {
    return this.request<{ data: ToolsetInfo[] }>('/v1/toolsets', { method: 'GET' });
  }

  /** Detailed server diagnostics (readiness checks, gateway state, disk). */
  healthDetailed(): Promise<HealthDetailed> {
    return this.request<HealthDetailed>('/health/detailed', { method: 'GET' });
  }
}

/** Convenience: map stored messages to the client-side render shape. */
export function messagesToRender(messages: ChatMessage[]): ChatMessage[] {
  return messages;
}
