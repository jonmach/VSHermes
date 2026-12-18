/**
 * VSHermes — extension host entry point.
 *
 * Owns the HermesClient (single instance), the active session, the streaming
 * run state (abort + run_id for stop/approval), sync checking, and routes
 * messages between the webview and the API server.
 */

import * as vscode from 'vscode';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { HermesApiError, HermesClient, StreamHandle } from './api/client';
import { checkSync, MANIFEST, SyncReport } from './api/sync';
import type {
  Capabilities,
  ChatMessage,
  HealthStatus,
  MessagePart,
  ModelLockResponse,
  RunControl,
  RunInfo,
  SessionSummary,
  StreamEvent,
} from './api/types';
import {
  clearApiKey,
  getApiKey,
  getActiveEndpoint,
  getBaseUrl,
  getCheckSyncOnStartup,
  getContextLength,
  getEndpointApiKey,
  getKeyForEndpoint,
  getEndpoints,
  getImageTransferMode,
  getLocalUrl,
  getMaxImageBytes,
  getMaxImageDimension,
  promptForApiKey,
  resolveContextLengthFor,
  saveEndpoints,
  setActiveEndpoint,
  setEndpointApiKey,
  setModelContextLength,
} from './config';
import {
  canonicalUrl,
  historyBudgetTokens,
  hostLabel,
  isRemoteUrl,
  LOCAL_ENDPOINT_ID,
  makeEndpointId,
  normalizeUrl,
  parseContextLengthInput,
} from './endpointCore';
import { SLASH_COMMANDS, type SlashCommandDef, type SlashHandlerId } from './slash/commands';
import { currentServerTarget, sessionTargetFromArg, type SessionTarget } from './sessionArg';
import { isDrivableSource, sourceLabel } from './sessionFilter';
import { classifyPendingRun, type PendingRun } from './pendingRun';
import { RunStore } from './runStore';
import { StatusBar } from './statusbar';
import { resolveHermesEnv } from './hermesEnv';
import { buildMessage, resolveImageMode } from './imageTransfer';
import { expandFileTokens } from './attach';
import { messagesToMarkdown } from './exportMarkdown';
import { enrichImageRefs } from './imageRefs';
import { ChatViewProvider } from './views/chatProvider';
import { HistoryProvider } from './views/historyProvider';
import { EndpointsViewProvider } from './endpointsPanel';
import type { EndpointsWebviewMessage } from './views/media/protocol';
import type { FileEntry, HostMessage, WebviewMessage } from './views/media/protocol';

export function activate(context: vscode.ExtensionContext): VSHermes {
  return new VSHermes(context);
}

/**
 * Stall watchdog threshold. The plugin cannot distinguish a slow provider
 * from a dead gateway while the SSE socket is still open — silence is
 * ambiguous, so the only honest silence-breaker is a neutral status note.
 * STALL_GRIND_MS: no EVENTS for this long → surface "Still working…" so the
 * run doesn't look ignored. A genuinely dropped gateway is caught by the
 * stream-end path (EOF without `done` → reconcileRunStatus), not by this
 * timer. The watchdog checks every STALL_CHECK_MS and notifies once per
 * episode (reset when a real event arrives).
 */
const STALL_GRIND_MS = 45_000;
/** File-backed record of the last session, the in-flight run and model locks.
 *  Not Memento: see src/runStore.ts for why. */
const STALL_CHECK_MS = 5_000;

class VSHermes {
  readonly context: vscode.ExtensionContext;
  readonly statusBar: StatusBar;
  readonly view: ChatViewProvider;
  readonly history: HistoryProvider;
  readonly endpoints: EndpointsViewProvider;

  private client: HermesClient | null = null;
  private sessionId: string | null = null;
  /** Session id → the surface that owns it (`api_server`, `local`, `cron`…).
   *  Only an `api_server` session accepts a run from this door; the gateway
   *  refuses the rest with 409 permission_denied, so the plugin answers that
   *  locally instead of spending a request on it. Populated on open/create,
   *  and on demand for a session id that arrived with a send. */
  private sessionSources = new Map<string, string | null>();
  /** Server-reported model for the current session (GET /api/sessions/{id}
   *  → session.model). Authoritative for display: survives plugin reloads
   *  and locks made by other clients (TUI). The API does NOT serialize the
   *  provider, so provider stays client-cache-only. */
  private sessionModel: string | null = null;
  /** Configured default selection from /api/model/options (picker
   *  "current"). Used for the no-session / un-locked badge — the
   *  /v1/capabilities model is a virtual alias ("hermes-agent"), not the
   *  model a run would actually use. */
  private defaultSelection: { model: string | null; provider: string | null } | null = null;
  private activeRunId: string | null = null;
  /** Idempotency key of the submission in flight: written to the pending-run
   *  record so a reload can find this turn again. */
  private submitKey: string | null = null;
  private stream: StreamHandle | null = null;
  /** Runs whose outcome was lost and that the user has been offered to
   *  acknowledge: card id → the two ids the gateway validates. */
  private readonly acks = new Map<string, { runId: string; admissionId: string; generation: number }>();
  /**
   * Stall watchdog state. Events update lastEventAt; a periodic check posts
   * `stream:stalled` once per episode (45s without events) so the webview
   * can surface "Still working…" instead of looking like the query was
   * ignored. A real event resets the episode. There is deliberately no
   * "dead connection" verdict here: while the socket is open, silence is
   * indistinguishable from a slow provider, and a genuinely dropped gateway
   * surfaces via the stream-end / reconcileRunStatus path instead.
   */
  private stallTimer: ReturnType<typeof setInterval> | null = null;
  private lastEventAt = 0;
  private stallNotified = false;
  /** True when the server's terminal `done` event was seen. Clean EOF
   *  without it means the stream dropped mid-run (gateway restart, network
   *  cut) — the run status is then polled to reconcile what happened. */
  private sawStreamDone = false;
  private syncReport: SyncReport | null = null;
  private health: HealthStatus | null = null;
  private caps: Capabilities | null = null;
  /** Base URL the current session was established against — endpoint
   *  switches that change it reset the session (server-scoped ids). */
  private lastBaseUrl: string | null = null;
  /** Signature of the last transcript snapshot posted to the webview —
   *  the polling loop only re-posts when the session's messages changed. */
  private lastTranscriptSig: {
    sessionId: string;
    lastId: string | null;
    lastTs: number | null;
  } | null = null;
  /** Dedupe key for the history-trim notice — one note per (session,
   *  budget, trimmed-count) so a long local-model session doesn't spam the
   *  transcript with an identical note on every send. */
  private lastTrimNoteKey: string | null = null;
  private readonly log = vscode.window.createOutputChannel('VSHermes');
  /** Tail of what this window logged. The real OutputChannel cannot be read
   *  back, so diagnostics would otherwise show an empty block. */
  private readonly recent: string[] = [];
  private readonly store: RunStore;

  /** Observable test surface — exposed via extension.exports. */
  get lastSyncReport(): SyncReport | null {
    return this.syncReport;
  }
  get isConnected(): boolean {
    return this.client !== null && this.health !== null;
  }
  get currentSessionId(): string | null {
    return this.sessionId;
  }

  constructor(context: vscode.ExtensionContext) {
    this.context = context;
    this.store = new RunStore(context.globalStorageUri?.fsPath ?? context.extensionPath);
    // Read the record before anything can ask for it; failures are silent and
    // leave an empty record, which is the same as a first run.
    void this.store.load();
    this.statusBar = new StatusBar('vsh.hermes.focusChat');
    this.view = new ChatViewProvider(context.extensionUri);
    this.history = new HistoryProvider({
      endpointLabel: (url) => this.endpointForUrl(url).label,
      endpointRemote: (url) => isRemoteUrl(url),
      endpointIdForUrl: (url) => this.endpointForUrl(url).id,
    });
    this.endpoints = new EndpointsViewProvider(context.extensionUri);

    context.subscriptions.push(
      this.statusBar,
      this.view,
      this.endpoints,
      this.log,
      vscode.window.registerWebviewViewProvider('vsh.hermes.chat', this.view, {
        webviewOptions: { retainContextWhenHidden: true },
      }),
      vscode.window.registerWebviewViewProvider('vsh.hermes.endpoints', this.endpoints, {
        webviewOptions: { retainContextWhenHidden: true },
      }),
      vscode.window.createTreeView('vsh.hermes.history', {
        treeDataProvider: this.history,
        showCollapseAll: false,
      }),
      this.view.onDidReceiveMessage((msg) => void this.handleWebviewMessage(msg)),
      this.endpoints.onDidReceiveMessage((msg) => void this.handleEndpointMessage(msg)),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (
          e.affectsConfiguration('vsh.hermes.baseUrl') ||
          e.affectsConfiguration('vsh.hermes.endpoints') ||
          e.affectsConfiguration('vsh.hermes.activeEndpoint')
        ) {
          this.noteEndpointChange();
          this.client = null;
          void this.connectAndSync();
          this.view.post(this.chatState());
          void this.refreshEndpointsPanel();
        }
      }),
      vscode.commands.registerCommand('vsh.hermes.focusChat', () => this.focusChat()),
      vscode.commands.registerCommand('vsh.hermes.newSession', () => void this.newSession()),
      vscode.commands.registerCommand('vsh.hermes.openHistory', () => this.focusHistory()),
      vscode.commands.registerCommand('vsh.hermes.refreshSessions', () => void this.listSessions()),
      vscode.commands.registerCommand('vsh.hermes.openSession', (arg: unknown) => {
        const target = sessionTargetFromArg(arg);
        if (target) void this.openSessionTarget(target);
      }),
      vscode.commands.registerCommand('vsh.hermes.forkSession', (arg?: unknown) => {
        const target = sessionTargetFromArg(arg);
        if (target) void this.forkSessionTarget(target);
      }),
      vscode.commands.registerCommand('vsh.hermes.deleteSession', (arg?: unknown) => {
        const target = sessionTargetFromArg(arg);
        if (target) void this.deleteSessionTarget(target);
      }),
      vscode.commands.registerCommand('vsh.hermes.checkSync', () => void this.checkSyncCommand()),
      vscode.commands.registerCommand('vsh.hermes.setApiKey', () => void this.setApiKeyFlow()),
      vscode.commands.registerCommand('vsh.hermes.chooseModel', () => void this.chooseModel()),
      vscode.commands.registerCommand('vsh.hermes.exportSession', () => void this.exportSession()),
      vscode.commands.registerCommand('vsh.hermes.searchHistory', () => void this.searchHistory()),
      vscode.commands.registerCommand('vsh.hermes.copyConversation', () => void this.copyConversation()),
      vscode.commands.registerCommand('vsh.hermes.attachFiles', () => void this.attachFiles()),
      vscode.commands.registerCommand('vsh.hermes.endpoints', () => this.focusEndpoints()),
      vscode.commands.registerCommand('vsh.hermes.diagnostics', () => void this.copyDiagnostics()),
    );

    this.statusBar.connecting();
    this.lastBaseUrl = getBaseUrl();
    this.logInfo(`VSHermes ${this.pluginVersion} activating… baseUrl=${getBaseUrl()}`);
    this.startHealthPolling();
    this.startTranscriptPolling();
    void this.connectAndSync();
  }

  private logInfo(msg: string): void {
    const line = `[${new Date().toISOString().slice(11, 19)}] ${msg}`;
    this.log.appendLine(line);
    this.recent.push(line);
    if (this.recent.length > 50) this.recent.shift();
  }

  private get pluginVersion(): string {
    return (this.context.extension.packageJSON.version as string) ?? '0.0.0';
  }

  // ── connection ────────────────────────────────────────────────────

  /** Reconnect + resync. Concurrent callers for the SAME server share one
   *  run — endpoint switches fire both the settings handler and the switch
   *  flow. A caller for a DIFFERENT server never reuses an in-flight run
   *  (its client would be stale). */
  private connectPromise: { url: string; promise: Promise<void> } | null = null;

  private connectAndSync(): Promise<void> {
    const url = getBaseUrl();
    const existing = this.connectPromise;
    if (existing && existing.url === url) return existing.promise;
    const run = this.doConnectAndSync().finally(() => {
      if (this.connectPromise?.promise === run) this.connectPromise = null;
    });
    this.connectPromise = { url, promise: run };
    return run;
  }

  private async doConnectAndSync(): Promise<void> {
    try {
      const c = await this.ensureClient();
      this.health = await c.health();
      this.caps = await c.capabilities();
      const lock = this.sessionLockFor(this.sessionId ?? '');
      this.statusBar.connected(this.pluginVersion, this.health.version, lock?.model ?? this.caps.model, getBaseUrl(), lock?.provider ?? null);
      this.logInfo(`connected to Hermes ${this.health.version} at ${getBaseUrl()}`);
      // The webview flipped to "offline" the moment a switch started
      // (client was nulled); a successful connect must push connected:true
      // or the badge stays stale until a health-poll transition.
      this.view.post(this.chatState());
      // Same rule for the Endpoints panel — its status line reads off
      // this.health, so every flip must reach it in both directions.
      void this.refreshEndpointsPanel();
    } catch (err) {
      this.health = null;
      this.caps = null;
      const msg = (err as Error).message;
      this.statusBar.offline(msg);
      this.logInfo(`connection failed: ${msg}`);
      const unreachable = err instanceof HermesApiError && err.code === 'connection_failed';
      this.view.post({
        type: 'error',
        message: unreachable
          ? `Cannot reach Hermes at ${getBaseUrl()} — is the gateway running? Try: hermes gateway run`
          : msg,
      });
      this.view.post(this.chatState());
      void this.refreshEndpointsPanel();
      return;
    }
    await this.runSyncCheck(false);
    void this.listSessions();
  }

  /** Full chat state snapshot (ready + every endpoint/connection change). */
  private chatState(): Extract<HostMessage, { type: 'state' }> {
    this.refreshChatTitle();
    return {
      type: 'state',
      connected: this.isConnected,
      baseUrl: getBaseUrl(),
      remote: isRemoteUrl(getBaseUrl()),
      syncReport: this.syncReport,
      sessionId: this.sessionId,
      model:
        this.sessionModel ??
        this.sessionLockFor(this.sessionId ?? '')?.model ??
        this.defaultSelection?.model ??
        // /v1/capabilities advertises a virtual alias ("hermes-agent"),
        // not a real configured model — never display it.
        (this.caps?.model && this.caps.model !== 'hermes-agent' ? this.caps.model : null) ??
        null,
      provider: this.displayProvider(),
      sessions: [],
      slashCommands: this.slashCatalog(), steerAvailable: this.steerAvailable,
      maxImageBytes: getMaxImageBytes(),
      maxImageDimension: getMaxImageDimension(),
    };
  }

  /** Keep the chat tab label in sync with the active server:
   *  "Chat (Docker — remote)" — profile name, "Chat (Local)" for the
   *  legacy connection (the built-in Local row's Activate posts
   *  setActive:null, so there is never an active 'local' profile id),
   *  hostname only for a genuinely remote profile-less URL.
   *  The title follows the SERVER, not the connection state: it stays
   *  put while offline, and only changes on endpoint switches. */
  private refreshChatTitle(): void {
    const active = getActiveEndpoint();
    let label: string;
    if (active) {
      label = active.name;
    } else {
      const host = hostLabel(getBaseUrl());
      label = host !== '' && !isRemoteUrl(getBaseUrl()) ? 'Local' : host;
    }
    this.view.setTitle(label ? `Chat (${label})` : 'Chat');
  }

  // ── endpoints view (sidebar webview) ─────────────────────────────

  /** Reveal the Endpoints view (the tab is the door). */
  private focusEndpoints(): void {
    void vscode.commands.executeCommand('vsh.hermes.endpoints.focus');
  }

  private async handleEndpointMessage(msg: EndpointsWebviewMessage): Promise<void> {
    try {
      switch (msg.type) {
        case 'ready':
          await this.refreshEndpointsPanel();
          break;
        case 'diag':
          this.logInfo(`endpoints view [${msg.level}]: ${msg.message}`);
          if (msg.level === 'error') {
            this.endpoints.post({
              type: 'note',
              text: `View script error: ${msg.message}`,
            });
          }
          break;
        case 'add': {
          const url = normalizeUrl(msg.url);
          if (!url) {
            this.endpoints.post({
              type: 'note',
              text: `Invalid URL "${msg.url}" — include http:// or https://`,
            });
            break;
          }
          const endpoints = getEndpoints();
          endpoints.push({ id: makeEndpointId(msg.name), name: msg.name.trim(), url });
          try {
            await saveEndpoints(endpoints);
          } catch (err) {
            this.endpoints.post({ type: 'note', text: `Could not save endpoint: ${(err as Error).message}` });
            break;
          }
          this.afterEndpointsChanged();
          break;
        }
        case 'update': {
          const url = normalizeUrl(msg.url);
          if (!url) {
            this.endpoints.post({ type: 'note', text: `Invalid URL "${msg.url}" — include http:// or https://` });
            break;
          }
          try {
            await saveEndpoints(
              getEndpoints().map((e) => (e.id === msg.id ? { ...e, name: msg.name.trim(), url } : e)),
            );
          } catch (err) {
            this.endpoints.post({ type: 'note', text: `Could not save endpoint: ${(err as Error).message}` });
            break;
          }
          this.afterEndpointsChanged();
          break;
        }
        case 'remove': {
          await saveEndpoints(getEndpoints().filter((e) => e.id !== msg.id));
          if (getActiveEndpoint()?.id === msg.id) setActiveEndpoint(null);
          this.afterEndpointsChanged();
          break;
        }
        case 'setActive':
          await setActiveEndpoint(msg.id);
          this.afterEndpointsChanged();
          break;
        case 'setKey': {
          if (msg.key.trim()) await setEndpointApiKey(this.context, msg.id, msg.key.trim());
          await this.refreshEndpointsPanel();
          // A cached client holds the credential from connect time — if the
          // key just changed for the ACTIVE endpoint, rebuild the connection
          // so the chat uses the new key immediately (otherwise sends keep
          // 401ing with the stale credential while Test — which resolves the
          // key fresh — reports the saved key as valid).
          if (msg.id === this.currentEndpointId() || (msg.id === LOCAL_ENDPOINT_ID && getActiveEndpoint() === null)) {
            this.client = null;
            this.health = null;
            await this.connectAndSync();
          }
          break;
        }
        case 'test':
          await this.testEndpoint(msg.id);
          break;
      }
    } catch (err) {
      this.logInfo(`endpoint message failed: ${(err as Error).message}`);
      this.endpoints.post({
        type: 'note',
        text: `Endpoint action failed: ${(err as Error).message}`,
      });
    }
  }

  /** Endpoint store changed → reconnect and refresh every surface (chat
   *  state incl. the remote flag, endpoints view). */
  private afterEndpointsChanged(): void {
    this.noteEndpointChange();
    this.client = null;
    void this.connectAndSync();
    this.view.post(this.chatState());
    void this.refreshEndpointsPanel();
  }

  /** Reset the current session when the active base URL changed — session
   *  ids are server-scoped, so a switched endpoint must start fresh. */
  private noteEndpointChange(): void {
    const prev = this.lastBaseUrl;
    const next = getBaseUrl();
    if (prev !== null && prev !== next && this.sessionId) {
      this.sessionId = null;
      this.view.postInfo(`Switched endpoint (${prev} → ${next}) — the previous session stays on its server.`);
    }
    this.lastBaseUrl = next;
  }

  /** The endpoint id the active connection is on ('local' = legacy chain). */
  private currentEndpointId(): string {
    return getActiveEndpoint()?.id ?? LOCAL_ENDPOINT_ID;
  }

  /** Resolve a server URL (session-cache key) to an endpoint id + label.
   *  Two profiles pointing at the same server share one identity, so the
   *  first matching profile wins. */
  private endpointForUrl(url: string): { id: string; label: string } {
    const canonical = canonicalUrl(url);
    const profile = getEndpoints().find((e) => canonicalUrl(e.url) === canonical);
    if (profile) return { id: profile.id, label: profile.name };
    return { id: LOCAL_ENDPOINT_ID, label: 'Local' };
  }

  /** Switch the active endpoint (auto-switch on session open) and wait for
   *  the connection to land; false when the target is unreachable or a
   *  keyless remote endpoint cannot be activated. */
  private async switchToEndpoint(endpointId: string): Promise<boolean> {
    if (endpointId === this.currentEndpointId()) return this.isConnected;
    const profile = endpointId === LOCAL_ENDPOINT_ID ? null : getEndpoints().find((e) => e.id === endpointId) ?? null;
    const url = profile ? profile.url : getLocalUrl();
    // Remote endpoints require the server's API_SERVER_KEY — a keyless
    // remote must never become the active endpoint (covers the panel
    // Activate button and auto-switch on session open alike).
    if (isRemoteUrl(url) && !(await getKeyForEndpoint(this.context, profile, url))) {
      const label = profile?.name ?? 'this remote server';
      this.endpoints.post({
        type: 'note',
        text: `Cannot activate ${label} — remote endpoints require the server's API_SERVER_KEY (set it in the key field and save).`,
      });
      this.view.post({
        type: 'error',
        message: `Cannot activate ${label}: remote endpoints require the server's API_SERVER_KEY — set it in the Endpoints view first.`,
      });
      return false;
    }
    await setActiveEndpoint(endpointId === LOCAL_ENDPOINT_ID ? null : endpointId);
    this.noteEndpointChange();
    this.client = null;
    await this.connectAndSync();
    this.view.post(this.chatState());
    void this.refreshEndpointsPanel();
    return this.isConnected;
  }

  // ── session cache (history grouped per server) ───────────────────

  /** Cached sessions keyed by canonical server URL (not endpoint id — two
   *  profiles on one server must collapse into a single section). */
  private getSessionCache(): Record<string, SessionSummary[]> {
    const raw = this.context.globalState.get<Record<string, SessionSummary[]>>(
      'vsh.hermes.sessionsByEndpoint',
      {},
    );
    // Drop legacy endpoint-id keys (pre-URL-keying caches).
    const out: Record<string, SessionSummary[]> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (/^https?:\/\//i.test(k)) out[k] = v;
    }
    return out;
  }

  private async setSessionCache(cache: Record<string, SessionSummary[]>): Promise<void> {
    await this.context.globalState.update('vsh.hermes.sessionsByEndpoint', cache);
  }

  /** Push the current endpoint store state to the endpoints view. */
  private async refreshEndpointsPanel(): Promise<void> {
    const keySet: string[] = [];
    for (const ep of getEndpoints()) {
      if (await getEndpointApiKey(this.context, ep.id)) keySet.push(ep.id);
    }
    this.endpoints.post({
      type: 'state',
      endpoints: getEndpoints(),
      activeId: getActiveEndpoint()?.id ?? null,
      keySet,
      remote: isRemoteUrl(getBaseUrl()),
      connected: this.isConnected,
      baseUrl: getBaseUrl(),
      localUrl: getLocalUrl(),
    });
  }

  /** Reachability + version probe for a profile (does not switch to it). */
  private async testEndpoint(id: string): Promise<void> {
    const ep =
      id === LOCAL_ENDPOINT_ID
        ? { id: LOCAL_ENDPOINT_ID, name: 'Local connection', url: getLocalUrl() }
        : getEndpoints().find((e) => e.id === id);
    if (!ep) return;
    const key =
      id === LOCAL_ENDPOINT_ID
        ? (await getApiKey(this.context)).key
        : (await getEndpointApiKey(this.context, ep.id)) ?? (await getApiKey(this.context)).key;
    try {
      // Remote endpoints require a key — never report a keyless remote
      // connection as OK, and never let it pass as "no API key required".
      if (isRemoteUrl(ep.url) && !key) {
        this.endpoints.post({
          type: 'testResult',
          id,
          ok: false,
          detail: 'Remote endpoints require the server\'s API_SERVER_KEY — set it in the key field and save',
        });
        return;
      }
      const res = await fetch(`${ep.url}/health`, {
        headers: key ? { Authorization: `Bearer ${key}` } : {},
        signal: AbortSignal.timeout(5000),
      });
      const body = (await res.json()) as { status?: string; version?: string };
      if (!(res.ok && body.status === 'ok')) {
        this.endpoints.post({
          type: 'testResult',
          id,
          ok: false,
          detail: `HTTP ${res.status} — check that the gateway exposes api_server`,
        });
        return;
      }
      // /health is unauthenticated — reachability alone must not be a green
      // light. Probe an authenticated route to validate the key (or confirm
      // the server requires none).
      const auth = await fetch(`${ep.url}/api/sessions?limit=1`, {
        headers: key ? { Authorization: `Bearer ${key}` } : {},
        signal: AbortSignal.timeout(5000),
      });
      if (auth.ok) {
        // Only a loopback (local) server may be keyless; remote is
        // compulsory, so a remote profile always has a key here.
        const note = !isRemoteUrl(ep.url) && !key ? ' (no API key required)' : ' (key valid)';
        this.endpoints.post({
          type: 'testResult',
          id,
          ok: true,
          detail: `OK — Hermes ${body.version ?? '?'} at ${ep.url}${note}`,
        });
      } else if (auth.status === 401 || auth.status === 403) {
        this.endpoints.post({
          type: 'testResult',
          id,
          ok: false,
          detail: `Reachable, but the API key is missing or wrong (HTTP ${auth.status}) — set it in the key field and save`,
        });
      } else {
        this.endpoints.post({
          type: 'testResult',
          id,
          ok: false,
          detail: `Reachable, but an authenticated probe failed (HTTP ${auth.status})`,
        });
      }
    } catch (err) {
      this.endpoints.post({
        type: 'testResult',
        id,
        ok: false,
        detail: `Unreachable: ${(err as Error).message}`,
      });
    }
  }

  // ── gateway health polling ────────────────────────────────────────

  /** Every 30s, check /health and flip connection state on change. */
  private startHealthPolling(): void {
    const timer = setInterval(() => void this.pollHealth(), 30_000);
    this.context.subscriptions.push({ dispose: () => clearInterval(timer) });
  }

  private async pollHealth(): Promise<void> {
    if (!this.client) return; // nothing to monitor until first connect
    const wasOnline = this.health !== null;
    try {
      const c = this.client;
      const h = await c.health();
      if (!wasOnline) {
        // Gateway came back — refresh capabilities, sync and the UI.
        this.health = h;
        this.caps = await c.capabilities();
        this.statusBar.connected(this.pluginVersion, h.version, this.sessionLockFor(this.sessionId ?? '')?.model ?? this.caps.model, getBaseUrl(), this.sessionLockFor(this.sessionId ?? '')?.provider ?? null);
        await this.runSyncCheck(true);
        void this.listSessions();
        let model: string | null = this.caps.model ?? null;
        if (this.sessionId) {
          const s = await c.getSession(this.sessionId).catch(() => null);
          if (s?.session.model) model = s.session.model;
        }
        // Server truth only — never the virtual "hermes-agent" alias.
        this.sessionModel = this.sessionId ? (model === 'hermes-agent' ? null : model) : null;
        this.view.post(this.chatState());
        this.view.postInfo('Reconnected to Hermes.');
        void this.refreshEndpointsPanel();
      } else {
        this.health = h;
      }
    } catch {
      if (wasOnline) {
        this.health = null;
        this.statusBar.offline('gateway unreachable');
        this.view.post({
          type: 'state', connected: false, baseUrl: getBaseUrl(), remote: isRemoteUrl(getBaseUrl()), syncReport: this.syncReport,
          sessionId: this.sessionId, model: null, provider: null, sessions: [], slashCommands: this.slashCatalog(), steerAvailable: this.steerAvailable,
          maxImageBytes: getMaxImageBytes(), maxImageDimension: getMaxImageDimension(),
        });
        void this.refreshEndpointsPanel();
      }
    }
  }

  // ── open-session transcript polling ───────────────────────────────

  /** Every 10s, refresh the open session's messages while idle. A session
   *  written by another client (the TUI, a second window) updates in place
   *  — new turns and tool cards appear — instead of staying a stale
   *  snapshot until the session is reopened or History is refreshed. */
  private startTranscriptPolling(): void {
    const timer = setInterval(() => void this.maybeRefreshTranscript(), 10_000);
    this.context.subscriptions.push({ dispose: () => clearInterval(timer) });
  }

  private async maybeRefreshTranscript(): Promise<void> {
    // Never clobber the live stream renderer, and only poll an open session.
    if (!this.sessionId || this.stream || !this.isConnected) return;
    try {
      const c = await this.ensureClient();
      // Cheap poll: the server's default page (LATEST 500). An explicit
      // limit would default to the OLDEST page and silently miss the tail
      // of a >500-message session (verified live 0.20.5).
      const page = await c.sessionMessages(this.sessionId);
      const resolved =
        page.session_id && page.session_id !== this.sessionId ? page.session_id : this.sessionId;
      const last = page.data.length > 0 ? page.data[page.data.length - 1] : null;
      const sig = {
        sessionId: resolved,
        lastId: last?.id != null ? String(last.id) : null,
        lastTs: last?.timestamp ?? null,
      };
      const prev = this.lastTranscriptSig;
      if (resolved !== this.sessionId) {
        // Another client (the TUI, a second window) compacted this session
        // while we watched — adopt the continuation and reload the full
        // transcript so the client reflects the server's compacted state.
        this.logInfo(`poll: session ${this.sessionId} compacted — adopting continuation ${resolved}`);
        await this.adoptCompressionChild(this.sessionId, resolved);
        const full = await c.fetchAllMessages(resolved);
        this.postTranscript(resolved, full.data);
        this.view.post({
          type: 'sessionNote',
          text: 'Session compacted by the server — transcript reloaded.',
        });
        return;
      }
      if (
        prev &&
        prev.sessionId === sig.sessionId &&
        prev.lastId === sig.lastId &&
        prev.lastTs === sig.lastTs
      ) {
        return; // unchanged — no re-render
      }
      // Something changed — re-post the FULL transcript (the page alone
      // would truncate a >500-message session to its tail).
      const full = await c.fetchAllMessages(resolved);
      this.postTranscript(resolved, full.data);
    } catch {
      // Non-fatal — the next tick retries.
    }
  }

  /** Post a full transcript snapshot and remember its signature. */
  private postTranscript(sessionId: string, messages: ChatMessage[]): void {
    const last = messages.length > 0 ? messages[messages.length - 1] : null;
    this.lastTranscriptSig = {
      sessionId,
      lastId: last?.id != null ? String(last.id) : null,
      lastTs: last?.timestamp ?? null,
    };
    this.view.post({
      type: 'messages',
      sessionId,
      messages: messages.map((m) => ({
        ...m,
        content: enrichImageRefs(m.content, (p) => this.view.asImageUri(p)),
      })),
    });
  }

  // ── export ────────────────────────────────────────────────────────

  private async exportSession(): Promise<void> {
    const sid = this.sessionId;
    if (!sid) {
      vscode.window.showWarningMessage('No active session to export — open one from History first.');
      return;
    }
    try {
      const c = await this.ensureClient();
      const [msgs, session] = await Promise.all([
        c.sessionMessages(sid),
        c.getSession(sid).catch(() => null),
      ]);
      const s = session?.session ?? null;
      const md = messagesToMarkdown(msgs.data, s);
      const safeTitle =
        (s?.title ?? `hermes-session-${sid.slice(0, 8)}`).replace(/[\\/:*?"<>|]+/g, '-').trim() ||
        'hermes-session';
      const folder = vscode.workspace.workspaceFolders?.[0]?.uri ?? vscode.Uri.file(os.homedir());
      const uri = await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.joinPath(folder, `${safeTitle}.md`),
        filters: { Markdown: ['md'] },
      });
      if (!uri) return; // user cancelled
      await vscode.workspace.fs.writeFile(uri, Buffer.from(md, 'utf8'));
      this.view.postInfo(`Session exported to ${uri.fsPath}`);
    } catch (err) {
      this.reportError(err);
    }
  }

  private async searchHistory(): Promise<void> {
    const current = this.history.filterActive ? this.history.filter : '';
    const q = await vscode.window.showInputBox({
      title: 'Filter History',
      prompt: 'Match by title, id, model or source. Empty input clears the filter.',
      value: current,
    });
    if (q === undefined) return; // cancelled
    this.history.setFilter(q);
  }

  private async copyConversation(): Promise<void> {
    const sid = this.sessionId;
    if (!sid) {
      vscode.window.showWarningMessage('No active session to copy — open one from History first.');
      return;
    }
    try {
      const c = await this.ensureClient();
      const [msgs, session] = await Promise.all([
        c.sessionMessages(sid),
        c.getSession(sid).catch(() => null),
      ]);
      const md = messagesToMarkdown(msgs.data, session?.session ?? null);
      await vscode.env.clipboard.writeText(md);
      this.view.postInfo(`Conversation copied to the clipboard (${msgs.data.length} messages).`);
    } catch (err) {
      this.reportError(err);
    }
  }

  /** @file picker: workspace files matching the query (relative paths). */
  private async handleFileQuery(query: string): Promise<void> {
    try {
      const folders = vscode.workspace.workspaceFolders;
      if (!folders || folders.length === 0) {
        this.view.post({ type: 'fileResults', query, files: [] });
        return;
      }
      const q = query.trim().toLowerCase();
      const uris = await vscode.workspace.findFiles(
        '**/*',
        '**/{node_modules,.git}/**',
        500,
      );
      const files: FileEntry[] = uris
        .map((u) => {
          for (const f of folders) {
            const rel = path.relative(f.uri.fsPath, u.fsPath);
            if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
              return { rel: rel.split(path.sep).join('/'), abs: u.fsPath };
            }
          }
          return null;
        })
        .filter((r): r is FileEntry => r !== null)
        .filter((r) => (q ? r.rel.toLowerCase().includes(q) : true))
        .sort((a, b) => a.rel.localeCompare(b.rel))
        .slice(0, 50);
      this.view.post({ type: 'fileResults', query, files });
    } catch {
      this.view.post({ type: 'fileResults', query, files: [] });
    }
  }

  /** Paperclip / palette: pick file(s) anywhere → insert `@file <path>` attach
   *  tokens. The copy into attachments happens at send time. Hard-disabled
   *  on remote endpoints (no upload channel to the gateway). */
  private async attachFiles(): Promise<void> {
    if (isRemoteUrl(getBaseUrl())) {
      void vscode.window.showWarningMessage(
        "File attach isn't available on remote endpoints — the gateway can't receive files. Use a @path reference if the file exists on the remote machine.",
      );
      return;
    }
    try {
      const picked = await vscode.window.showOpenDialog({
        canSelectFiles: true,
        canSelectFolders: false,
        canSelectMany: true,
        openLabel: 'Attach',
        title: 'VSHermes — attach file(s)',
      });
      if (!picked || picked.length === 0) return;
      this.view.post({ type: 'insertTokens', tokens: picked.map((u) => `@file ${u.fsPath}`) });
    } catch (err) {
      this.reportError(err);
    }
  }

  /** `@` picker "Browse…": pick a file or folder → insert a plain `@<path>`
   *  reference (never copied — the LLM reads it in place). */
  private async browseReference(): Promise<void> {
    try {
      const picked = await vscode.window.showOpenDialog({
        canSelectFiles: true,
        canSelectFolders: true,
        canSelectMany: false,
        openLabel: 'Reference',
        title: 'VSHermes — reference a file or folder',
      });
      this.view.post({ type: 'browseResult', path: picked?.[0]?.fsPath ?? null });
    } catch (err) {
      this.view.post({ type: 'browseResult', path: null });
      this.reportError(err);
    }
  }

  private async ensureClient(url?: string): Promise<HermesClient> {
    const want = url ?? getBaseUrl();
    // Rebuild when the requested server differs from the cached client's —
    // a stale client would query the wrong server after an endpoint switch.
    if (this.client && canonicalUrl(this.client.baseUrl) === canonicalUrl(want)) {
      return this.client;
    }
    const baseUrl = want;
    const { key, source } = await getApiKey(this.context);
    if (!key) {
      // Remote endpoints must present the server's API_SERVER_KEY — a
      // keyless remote connection is refused outright (a keyless remote
      // server would be open to anyone who can reach it).
      if (isRemoteUrl(baseUrl)) {
        throw new Error(
          'Remote endpoints require the server\'s API_SERVER_KEY — set it in the Endpoints panel (Save key). ' +
            'Keyless remote connections are not allowed.',
        );
      }
      // Loopback with no key: probe the server BEFORE blaming the missing
      // credential. If nothing is listening, the real problem is "no
      // gateway", not "no key" — the HermesApiError('connection_failed')
      // from the probe is what doConnectAndSync renders as
      // "Cannot reach Hermes at … — is the gateway running?".
      const probe = new HermesClient(baseUrl, '');
      await probe.health();
      this.logInfo('No API key resolved — connecting keyless to loopback Hermes.');
      this.client = probe;
      return this.client;
    }
    const envFile = source === 'hermes-env' ? resolveHermesEnv()?.envFile : undefined;
    this.logInfo(
      `API key resolved from ${source}${envFile ? ` (${envFile})` : ''} — baseUrl ${baseUrl}`,
    );
    this.client = new HermesClient(baseUrl, key);
    return this.client;
  }

  private async setApiKeyFlow(): Promise<void> {
    const pick = await vscode.window.showQuickPick(['Set new API key', 'Clear API key'], {
      placeHolder: 'VSHermes API key',
    });
    if (pick === 'Clear API key') {
      await clearApiKey(this.context);
      this.client = null;
      this.view.postInfo('API key cleared.');
      return;
    }
    if (pick === 'Set new API key' || pick === undefined) {
      // A key is only useful against a server that exists — and a missing
      // key was never the problem when nothing is listening. For a
      // loopback target, probe /health first and skip the prompt entirely
      // when there's no instance (the key is irrelevant to that failure).
      if (!isRemoteUrl(getBaseUrl())) {
        try {
          await new HermesClient(getBaseUrl(), '').health();
        } catch {
          void vscode.window.showWarningMessage(
            `No Hermes instance detected at ${getBaseUrl()} — start the gateway first: hermes gateway run`,
          );
          return;
        }
      }
      const key = await promptForApiKey(this.context);
      if (key) {
        this.client = null;
        this.statusBar.connecting();
        await this.connectAndSync();
      }
    }
  }

  private async checkSyncCommand(): Promise<void> {
    await this.runSyncCheck(true);
    await this.notifySyncResult();
  }

  // ── sync check (out-of-sync flagging) ─────────────────────────────

  private async runSyncCheck(force = false): Promise<void> {
    if (!force) {
      const cached = this.context.workspaceState.get<SyncReport>('vsh.hermes.syncReport');
      if (cached && Date.now() - cached.checkedAt < 60_000) {
        this.syncReport = cached;
        this.applySyncReport();
        return;
      }
    }
    try {
      const c = await this.ensureClient();
      const health = this.health ?? (await c.health());
      const caps = this.caps ?? (await c.capabilities());
      const report = checkSync(health, caps, MANIFEST, this.pluginVersion);
      this.syncReport = report;
      await this.context.workspaceState.update('vsh.hermes.syncReport', report);
      this.applySyncReport();
    } catch (err) {
      // Never leave a stale report on screen — flip to an honest
      // "unreachable" state so the banner stops claiming things work.
      this.syncReport = checkSync(null, null, MANIFEST, this.pluginVersion);
      await this.context.workspaceState.update('vsh.hermes.syncReport', this.syncReport);
      this.applySyncReport();
      this.logInfo(`sync check failed: ${(err as Error).message} — report set to unknown`);
    }
  }

  private applySyncReport(): void {
    const r = this.syncReport;
    if (!r) return;
    if (r.status === 'outdated') {
      const nFeat = r.missingRequiredFeatures.length;
      const nEp = r.missingRequiredEndpoints.length;
      const host = r.hermesVersion ? `Hermes ${r.hermesVersion}` : 'Hermes';
      const short =
        nFeat > 0 && nEp > 0
          ? `${host} — ${nFeat} features, ${nEp} endpoints missing`
          : nFeat > 0
            ? `${host} — ${nFeat} features missing`
            : `${host} — ${nEp} endpoints missing`;
      this.statusBar.syncWarning(short, r.messages.join(' '));
    } else {
      this.statusBar.connected(this.pluginVersion, this.health?.version ?? r.hermesVersion, this.caps?.model ?? null, getBaseUrl(), this.sessionLockFor(this.sessionId ?? '')?.provider ?? null);
    }
    this.logInfo(`sync check: ${r.status} — ${r.messages.join(' ')}`);
    this.view.post({ type: 'sync', report: r });
  }

  /** Visible feedback for the Compatibility Check command — silent success was a UX gap. */
  private async notifySyncResult(): Promise<void> {
    const r = this.syncReport;
    if (!r) return;
    if (r.status === 'ok') {
      await vscode.window.showInformationMessage(`VSHermes ${r.pluginVersion} works fully with Hermes ${r.hermesVersion ?? ''}.`);
    } else if (r.status === 'ahead' || r.status === 'untested') {
      await vscode.window.showInformationMessage(r.messages[0] ?? 'Hermes and VSHermes are compatible.');
    } else if (r.status === 'outdated') {
      await vscode.window.showWarningMessage(`⚠ ${r.messages[0] ?? 'Some VSHermes features are unavailable on this Hermes.'}`);
    } else {
      await vscode.window.showErrorMessage(r.messages[0] ?? 'Could not reach the Hermes API server to check compatibility.');
    }
  }

  // ── sessions ──────────────────────────────────────────────────────

  private async listSessions(): Promise<SessionSummary[]> {
    try {
      const c = await this.ensureClient();
      // Key by the server we ACTUALLY queried (captured at fetch time), not
      // getBaseUrl() at write time — an endpoint switch mid-fetch would
      // otherwise store the old server's sessions under the new server's
      // key (the "Docker — remote (200) full of local sessions" bug).
      const url = canonicalUrl(c.baseUrl);
      const res = await c.listSessions(200);
      const cache = this.getSessionCache();
      cache[url] = res.data;
      await this.setSessionCache(cache);
      this.history.refresh(cache);
      this.view.post({ type: 'sessions', sessions: res.data });
      return res.data;
    } catch (err) {
      this.reportError(err);
      return [];
    }
  }

  /** Open a session anywhere — auto-switches to its server first. */
  private async openSessionTarget(target: SessionTarget): Promise<void> {
    if (target.endpointId !== null && target.endpointId !== this.currentEndpointId()) {
      const ok = await this.switchToEndpoint(target.endpointId);
      if (!ok) return; // unreachable — connectAndSync surfaced the error
    }
    await this.openSession(target.sessionId);
  }

  /** Delete a session anywhere — auto-switches to its server first. */
  private async deleteSessionTarget(target: SessionTarget): Promise<void> {
    if (target.endpointId !== null && target.endpointId !== this.currentEndpointId()) {
      const ok = await this.switchToEndpoint(target.endpointId);
      if (!ok) return;
    }
    await this.deleteSession(target.sessionId);
  }

  /** Fork a session anywhere — auto-switches to its server first. */
  private async forkSessionTarget(target: SessionTarget): Promise<void> {
    if (target.endpointId !== null && target.endpointId !== this.currentEndpointId()) {
      const ok = await this.switchToEndpoint(target.endpointId);
      if (!ok) return;
    }
    await this.forkSession(target.sessionId);
  }

  private async newSession(): Promise<void> {
    this.abortStream();
    try {
      const c = await this.ensureClient();
      const res = await c.createSession();
      this.sessionId = res.session.id;
      this.activeRunId = null;
      this.sessionModel = res.session.model ?? null;
      // Post via chatState() — a fresh session has no model lock, and the
      // fallback chain shows the configured default in the header badge
      // instead of a bare host (raw res.session.model is null here).
      this.view.post(this.chatState());
      void this.listSessions();
    } catch (err) {
      this.reportError(err);
    }
  }

  private async openSession(id: string): Promise<void> {
    this.abortStream();
    this.sessionId = id;
    this.activeRunId = null;
    try {
      const c = await this.ensureClient();
      const [msgs, session] = await Promise.all([
        c.fetchAllMessages(id),
        c.getSession(id).catch(() => null),
      ]);
      // The messages endpoint resolves compression chains to their tip: a
      // stale id (opened from a link, or compacted by the TUI while the
      // plugin was closed) lands on the continuation, and the transcript
      // shown is the compacted copy — the server's view.
      const resolved = msgs.session_id && msgs.session_id !== id ? msgs.session_id : id;
      if (resolved !== id) {
        this.logInfo(`opened ${id} — resolved to continuation ${resolved} (compacted)`);
        await this.adoptCompressionChild(id, resolved);
      }
      this.postTranscript(resolved, msgs.data);
      void this.postLineageNotice(session?.session ?? null);
      void this.rememberSession(resolved);
      // Remember which surface owns this session: only api_server sessions
      // accept a run from here, and the send path answers the rest locally.
      const openedSource = session?.session.source ?? null;
      this.sessionSources.set(resolved, openedSource);
      if (!isDrivableSource(openedSource)) {
        this.view.post({ type: 'sessionNote', text: notDrivableNote(openedSource) });
      }
      this.sessionModel = this.cleanServerModel(session?.session.model);
      // chatState() applies the fallback chain — an unlocked session still
      // shows the configured default provider · model in the header.
      this.view.post(this.chatState());
      this.focusChat();
      // A run that was live when this window reloaded: attach to it instead of
      // pretending the turn vanished.
      await this.resumePendingRun(resolved, c);
    } catch (err) {
      this.reportError(err);
    }
  }

  /** A record left by a previous window: ask the gateway whether that run is
   *  still live. Live → attach to its events and keep rendering; anything
   *  terminal → drop the record and let the transcript refresh show the result.
   *  Never throws: a failed probe must not block opening a session. */
  private async resumePendingRun(sid: string, c: HermesClient): Promise<boolean> {
    const rec = await this.store.pending(sid);
    if (!rec) return false;
    const action = classifyPendingRun(rec, Date.now());
    this.logInfo(`pending run for ${sid}: ${action} (run ${rec.runId ?? 'none'})`);
    if (action !== 'reattach' || !rec.runId) {
      // 'replay' (no run id was ever recorded) is not wired yet: the safe move
      // is to forget it rather than resubmit a turn that may already have run.
      await this.clearPendingRun(sid);
      return false;
    }
    try {
      const run = await c.getRun(rec.runId);
      if (run.status === 'unknown') {
        // The gateway restarted mid-turn while this window was closed: the run
        // is not terminal, but it has no stream to attach to. Offer the
        // acknowledgement instead of dropping the turn without a word.
        this.offerUnknownResolution(run);
        await this.clearPendingRun(sid);
        return false;
      }
      if (run.status !== 'running' && run.status !== 'waiting_for_approval') {
        await this.clearPendingRun(sid);
        return false;
      }
      this.activeRunId = rec.runId;
      this.submitKey = rec.key;
      this.lastEventAt = Date.now();
      this.stallNotified = false;
      this.sawStreamDone = false;
      // The webview learns "a run is live" from run.started (it flips the Send
      // button to Stop and anchors failure notes to the last user message).
      // Post it here rather than through onStreamEvent so the record we just
      // read is not rewritten.
      this.view.post({
        type: 'stream',
        event: { type: 'run.started', run_id: rec.runId, session_id: sid } as unknown as StreamEvent,
      });
      this.stream = c.attachRun(rec.runId, sid, (ev) => this.onStreamEvent(ev));
      this.startStallWatchdog();
      this.logInfo(`reattached to ${rec.runId} (status ${run.status})`);
      this.view.post({
        type: 'sessionNote',
        text: 'Reconnected to the run that was already in progress.',
      });
      if (run.status === 'waiting_for_approval') {
        // Rebuild the card from the projection: same prompt_id + generation the
        // approval answer path reads (2.0.15), so the click works after a reload.
        const control = await this.pendingApprovalControl(rec.runId, c);
        if (control) {
          this.view.post({
            type: 'stream',
            event: { type: 'approval.request', ...control } as unknown as StreamEvent,
          });
        }
      }
      return true;
    } catch {
      await this.clearPendingRun(sid);
      return false;
    }
  }

  private async deleteSession(id?: string): Promise<void> {
    const target = id ?? this.sessionId;
    if (!target) return;
    const ok = await vscode.window.showWarningMessage(
      `Delete Hermes session ${target}?`,
      { modal: true },
      'Delete',
    );
    if (ok !== 'Delete') return;
    try {
      const c = await this.ensureClient();
      await c.deleteSession(target);
      await this.store.setLock(target, undefined);
      if (this.sessionId === target) {
        this.sessionId = null;
        this.sessionModel = null;
        this.view.post({ type: 'state', connected: true, baseUrl: getBaseUrl(), remote: isRemoteUrl(getBaseUrl()), syncReport: this.syncReport, sessionId: null, model: null, provider: null, sessions: [], slashCommands: this.slashCatalog(), steerAvailable: this.steerAvailable, maxImageBytes: getMaxImageBytes(), maxImageDimension: getMaxImageDimension() });
      }
      void this.listSessions();
    } catch (err) {
      this.reportError(err);
    }
  }

  private async forkSession(id?: string): Promise<void> {
    const target = id ?? this.sessionId;
    if (!target) return;
    try {
      const c = await this.ensureClient();
      const res = await c.forkSession(target);
      await this.openSession(res.session.id);
      void this.listSessions();
    } catch (err) {
      this.reportError(err);
    }
  }

  // ── chat / streaming ──────────────────────────────────────────────

  private async send(parts: MessagePart[], sessionId?: string): Promise<void> {
    if (sessionId) {
      this.sessionId = sessionId;
      this.activeRunId = null;
    }
    // Remote endpoints have no upload channel — @file attach is a hard
    // restriction (the gateway can't receive files). @<path> references are
    // plain text and remain allowed.
    const remote = isRemoteUrl(getBaseUrl());
    if (remote) {
      const text = parts.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
      if (/@file\s+\S/.test(text)) {
        this.view.post({
          type: 'error',
          message:
            "File attach isn't available on remote endpoints — the gateway can't receive files. Remove the @file mention, or use a @path reference if the file exists on the remote machine.",
        });
        return;
      }
    }
    // Image transfer strategy: text-only main models reject image_url parts
    // with 400, so file mode saves images to disk and references the path
    // (the agent's own vision fallback chain does the analysis). Remote
    // endpoints force inline — file mode needs a shared filesystem.
    try {
      const mode = remote ? 'inline' : resolveImageMode(getImageTransferMode(), await this.modelVisionCaps());
      const home = resolveHermesEnv()?.homeDir ?? os.tmpdir();
      const attachDir = path.join(home, 'attachments');
      if (remote && parts.some((p) => p.type === 'image_url') && getImageTransferMode() !== 'inline') {
        this.view.post({
          type: 'info',
          text: 'Remote endpoint: pasted images are sent inline (file mode needs a shared filesystem) — a vision-capable main model is required.',
        });
      }
      const { parts: transformed, written } = buildMessage(parts, mode, attachDir);
      if (written.length > 0) {
        this.logInfo(`image transfer (file mode) → ${written.join(', ')}`);
      }
      parts = transformed;
    } catch (err) {
      this.logInfo(`image transfer planning failed, sending as-is: ${(err as Error).message}`);
    }
    // @file attach expansion: copy mentioned files into attachments and
    // point the token at the copy — the message stays a small path per file
    // and the LLM loads the content when it decides to.
    try {
      const home = resolveHermesEnv()?.homeDir ?? os.tmpdir();
      const attachDir = path.join(home, 'attachments');
      const copied: string[] = [];
      const missing: string[] = [];
      parts = parts.map((p) => {
        if (p.type !== 'text') return p;
        const r = expandFileTokens(p.text, attachDir);
        copied.push(...r.copied);
        missing.push(...r.missing);
        return { ...p, text: r.text };
      });
      if (copied.length > 0) this.logInfo(`@file attach → ${copied.join(', ')}`);
      if (missing.length > 0) {
        void vscode.window.showWarningMessage(
          `VSHermes: ${missing.length} attached file(s) not found — sent as a path reference:\n${missing.join('\n')}\n\nIf you dragged them from the host filesystem (Finder), the container can't see them — drag them into the Explorer first, or use the attach button.`,
        );
      }
    } catch (err) {
      this.logInfo(`@file expansion failed, sending as-is: ${(err as Error).message}`);
    }
    let sid = this.sessionId;
    try {
      const c = await this.ensureClient();
      if (!sid) {
        const res = await c.createSession();
        sid = res.session.id;
        this.sessionId = sid;
        void this.rememberSession(sid);
        // Created through this door, so it is api_server by construction.
        this.sessionSources.set(sid, 'api_server');
        void this.listSessions();
      }
      // Refuse locally before spending a request: a session owned by another
      // surface (terminal, scheduler) can be read here but never run in. The
      // gateway answers that with 409 permission_denied
      // (gateway/session_api_turn.py rejects any stored source outside
      // api_server/bot_room), which surfaced as a raw API error and a
      // "stream ended" note on every send.
      const source = await this.sessionSource(c, sid);
      if (!isDrivableSource(source)) {
        this.logInfo(
          `send blocked: ${sid} is a ${source} session — /v1/runs accepts api_server sessions only`,
        );
        this.view.post({ type: 'stream:ended', sessionId: sid });
        this.view.post({ type: 'sessionNote', text: notDrivableNote(source) });
        return;
      }
      this.abortStream();
      // Reset stall-watchdog state for the new turn.
      this.lastEventAt = Date.now();
      this.stallNotified = false;
      this.sawStreamDone = false;
      // The runs API needs the model+provider explicitly (it does NOT fall
      // back to the session's locked model — that lock is honored only by
      // the session-chat surface, and the API does not expose it). Replay the
      // lock recorded at pick time (persisted per session, so it survives
      // reloads); fall back to the session's advertised model — the server
      // default — when no lock exists.
      const lock = this.sessionLockFor(sid);
      let runModel: string | undefined;
      let runProvider: string | undefined;
      if (lock) {
        runModel = lock.model || undefined;
        runProvider = lock.provider || undefined;
      } else {
        try {
          const s = await c.getSession(sid).catch(() => null);
          runModel = s?.session.model ?? undefined;
        } catch {
          runModel = undefined; // server default
        }
      }
      // Client-side context: /v1/runs is stateless by design — the server
      // loads NO session history (the only history it sees is the body's
      // conversation_history), so the plugin sends the transcript itself.
      // A history-build failure must never block the send — fall back to
      // the old stateless behavior (the turn still runs, just without
      // cross-turn context).
      let history: { role: string; content: string }[] | undefined;
      try {
        history = await this.buildRunHistory(c, sid);
      } catch (err) {
        this.logInfo(`history build failed, sending without context: ${(err as Error).message}`);
        history = undefined;
      }
      // Runs-based transport: the approval-capable surface on stock Hermes.
      // The adapter normalizes the runs SSE stream to the same events the
      // webview already consumes (incl. a synthesized `done`).
      //
      // Record the submission BEFORE it leaves the process: the key makes a
      // repeated send replay the same run instead of starting a second turn,
      // and the record is what a reloaded window uses to find the run again.
      const submitKey = randomUUID();
      this.submitKey = submitKey;
      await this.savePendingRun({ key: submitKey, sessionId: sid, runId: null, startedAt: Date.now() });
      this.stream = c.runChatStream(
        sid,
        runModel,
        runProvider,
        parts,
        (event) => this.onStreamEvent(event),
        undefined,
        undefined,
        history,
        submitKey,
      );
      this.startStallWatchdog();
      try {
        await this.stream.done;
      } catch (err) {
        this.stopStallWatchdog();
        if ((err as Error).name === 'AbortError') {
          // Intentional stop (/stop, /new, session switch) — clean end, not an error.
          this.view.post({ type: 'stream:ended', sessionId: sid });
          return;
        }
        if (err instanceof HermesApiError && err.status === 409 && err.message === 'permission_denied') {
          // The local guard above should make this unreachable; if it does
          // happen (a source changed under us), answer in one neutral note
          // rather than the raw API error plus a "stream ended" note.
          this.view.post({ type: 'stream:ended', sessionId: sid });
          this.view.post({
            type: 'sessionNote',
            text: notDrivableNote(this.sessionSources.get(sid) ?? null),
          });
          this.logInfo(`run refused for ${sid}: 409 permission_denied (not an api_server session)`);
          return;
        }
        this.view.post({ type: 'stream:ended', sessionId: sid, error: (err as Error).message });
        this.reportError(err);
        return;
      }
      this.stopStallWatchdog();
      // Clean EOF. A healthy stream always ends with the server's `done`
      // event; EOF without it means the stream dropped mid-run (gateway
      // restart, network cut) — the turn may have failed server-side with
      // no terminal event delivered. Reconcile against the run status so
      // the user sees what happened instead of a silent non-response.
      if (!this.sawStreamDone) {
        const runId = this.activeRunId;
        this.view.post({ type: 'stream:ended', sessionId: sid });
        if (runId) {
          // The run status is the only authority on what actually happened —
          // it can now distinguish a restart ("interrupted") from a failure,
          // so the generic "connection lost" sentence is only the fallback.
          void this.reconcileRunStatus(runId, { streamDropped: true });
        } else {
          this.view.post({
            type: 'error',
            message: 'The stream ended without a response. Check the gateway logs or try again.',
          });
        }
        return;
      }
      this.view.post({ type: 'stream:ended', sessionId: sid });
      this.logInfo(`stream ended (session ${sid})`);
      void this.refreshSessionAfterRun(sid);
    } catch (err) {
      this.reportError(err);
    }
  }

  /** A run whose outcome was lost is NOT terminal: the gateway holds later
   *  turns in that session until it is acknowledged. Offer that as one button
   *  instead of a dead-end note, and only where the server advertises it. */
  private offerUnknownResolution(run: RunInfo): void {
    if (!this.caps?.features?.run_unknown_resolution) return;
    if (!run.admission_id || typeof run.execution_generation !== 'number') return;
    const id = `resolve-unknown:${run.run_id}`;
    this.acks.set(id, {
      runId: run.run_id,
      admissionId: run.admission_id,
      generation: run.execution_generation,
    });
    this.view.post({
      type: 'action',
      id,
      label: 'Acknowledge',
      text:
        'This turn was interrupted when the gateway restarted, so its outcome was lost — ' +
        'it may have finished, or not started. The gateway holds new turns in this session ' +
        'until it is acknowledged.',
    });
  }

  private async acknowledgeUnknown(id: string): Promise<void> {
    const target = this.acks.get(id);
    if (!target) return;
    try {
      const c = await this.ensureClient();
      const receipt = await c.resolveUnknownRun(target.runId, target.admissionId, target.generation);
      this.acks.delete(id);
      const outcome =
        receipt.outcome === 'completed'
          ? 'it had completed'
          : receipt.outcome === 'interrupted'
            ? 'it was interrupted'
            : `the gateway recorded "${receipt.outcome}"`;
      this.view.post({
        type: 'sessionNote',
        text: `Acknowledged: ${outcome}. This session accepts new turns again.`,
      });
      this.logInfo(`resolve-unknown ${target.runId}: ${receipt.outcome}`);
      // The transcript is the authority on what that turn left behind.
      const sid = this.sessionId;
      if (sid) this.postTranscript(sid, (await c.fetchAllMessages(sid)).data);
    } catch (err) {
      this.view.post({
        type: 'info',
        text: `Could not acknowledge that run: ${(err as Error).message}`,
      });
      this.logInfo(`resolve-unknown failed for ${target.runId}: ${(err as Error).message}`);
    }
  }

  private onStreamEvent(event: StreamEvent): void {
    this.lastEventAt = Date.now();
    // Any real event is progress — a previously shown stall note is stale.
    this.stallNotified = false;
    if (event.type === 'run.started' && event.run_id) {
      this.activeRunId = event.run_id;
      this.logInfo(`run started: ${event.run_id}`);
      // Stamp the run id onto the record so a reload can reattach to it.
      const sid = event.session_id ?? this.sessionId ?? '';
      if (this.submitKey && sid) {
        void this.savePendingRun({
          key: this.submitKey,
          sessionId: sid,
          runId: event.run_id,
          startedAt: Date.now(),
        });
      }
    } else if (event.type === 'run.completed' || event.type === 'run.cancelled') {
      // The run is over — a late /steer must not hit a stale id, and a reload
      // must not try to reattach to a finished turn.
      this.activeRunId = null;
      this.submitKey = null;
      void this.clearPendingRun(event.session_id ?? this.sessionId ?? '');
    }
    if (event.type === 'done' || event.type === 'run.interrupted') {
      // Both are the server's own terminal word: the stream is over, so the
      // drop-reconcile must not talk over them with a second explanation.
      this.sawStreamDone = true;
    }
    if (event.type === 'run.interrupted') {
      this.view.post({
        type: 'sessionNote',
        text:
          'The gateway was restarted while this turn was running, so the turn was interrupted. ' +
          'Anything it had already produced is in the transcript; send again to retry.',
      });
      this.logInfo(`run ${event.run_id ?? this.activeRunId ?? '?'}: run.interrupted on the stream`);
    }
    this.view.post({ type: 'stream', event });
  }

  /**
   * Start the periodic stall check for the current stream. Posts at most
   * one `stream:stalled` per episode (45s without events); a real event
   * resets the episode.
   */
  private startStallWatchdog(): void {
    this.stopStallWatchdog();
    this.stallTimer = setInterval(() => {
      const now = Date.now();
      const idleEvents = now - this.lastEventAt;
      if (idleEvents > STALL_GRIND_MS && !this.stallNotified) {
        this.stallNotified = true;
        this.view.post({ type: 'stream:stalled' });
      }
    }, STALL_CHECK_MS);
  }

  private stopStallWatchdog(): void {
    if (this.stallTimer !== null) {
      clearInterval(this.stallTimer);
      this.stallTimer = null;
    }
  }

  /**
   * Best-effort reconciliation after a stream dropped without the server's
   * `done` event. The session-chat stream carries a run_id in every event;
   * the run status endpoint retains terminal status for an hour, so a
   * failed run's error can still be surfaced even though the stream died.
   */
  private async reconcileRunStatus(runId: string, opts: { streamDropped?: boolean } = {}): Promise<void> {
    try {
      const c = await this.ensureClient();
      const run = await c.getRun(runId);
      const settled =
        run.status === 'completed' ||
        run.status === 'failed' ||
        run.status === 'cancelled' ||
        run.status === 'interrupted';
      switch (run.status) {
        case 'failed':
          this.view.post({
            type: 'error',
            message: `The run failed on the gateway: ${run.error ?? 'unknown error'}`,
          });
          break;
        case 'unknown':
          // Not terminal: the gateway holds this session's turns until it is
          // acknowledged.
          this.offerUnknownResolution(run);
          break;
        case 'interrupted':
          // 1.0.x says so explicitly when a shutdown cut the turn short.
          this.view.post({
            type: 'sessionNote',
            text:
              'The gateway was restarted while this turn was running, so the turn was interrupted. ' +
              'Anything it had already produced is in the transcript; send again to retry.',
          });
          this.logInfo(`run ${runId} reported interrupted (gateway shutdown)`);
          break;
        case 'completed':
          if (opts.streamDropped) {
            // The answer landed after the stream died: put it on screen rather
            // than leaving the user with a connection error and no result.
            const sid = this.sessionId;
            if (sid) this.postTranscript(sid, (await c.fetchAllMessages(sid)).data);
            this.view.post({
              type: 'sessionNote',
              text: 'The turn finished on the gateway after the stream dropped — the transcript has been refreshed.',
            });
          }
          break;
        case 'running':
          this.view.post({
            type: 'info',
            text:
              typeof run.shutdown_requested_at === 'number'
                ? 'The gateway is shutting down — this turn may be cut short.'
                : 'The run is still active on the gateway — use Stop to cancel it.',
          });
          if (typeof run.shutdown_requested_at === 'number') {
            this.logInfo(`run ${runId}: gateway shutdown requested while still running`);
          }
          break;
        default:
          if (opts.streamDropped) {
            this.view.post({
              type: 'error',
              message: 'The connection to the gateway was lost before the run finished. Check the gateway logs or try again.',
            });
          }
          break;
      }
      if (settled) this.logInfo(`reconciled ${runId}: ${run.status}`);
    } catch {
      // The gateway itself is unreachable — say the only thing that is true.
      if (opts.streamDropped) {
        this.view.post({
          type: 'error',
          message: 'The connection to the gateway was lost before the run finished, and its status could not be read.',
        });
      }
    }
  }

  private visionCapsCache: Record<string, unknown> | null | undefined;

  /** Vision capability of the current provider/model, if the API tells us.
   *  Cached; undefined on failure (auto mode then falls back to file). */
  private async modelVisionCaps(): Promise<Record<string, unknown> | undefined> {
    if (this.visionCapsCache !== undefined) return this.visionCapsCache ?? undefined;
    try {
      const c = await this.ensureClient();
      const opts = await c.modelOptions();
      const prov = opts.providers.find((p) => p.is_current) ?? opts.providers[0];
      const firstModel = Array.isArray(prov?.models) ? prov.models[0] : undefined;
      const caps =
        firstModel && typeof firstModel === 'object' && 'capabilities' in firstModel
          ? (firstModel as { capabilities?: Record<string, unknown> }).capabilities
          : undefined;
      this.visionCapsCache = caps;
      this.logInfo(
        `model vision capabilities: ${caps ? JSON.stringify(caps) : 'unknown (auto→file)'}`,
      );
    } catch {
      this.visionCapsCache = undefined;
    }
    return this.visionCapsCache;
  }

  private async postLineageNotice(session: SessionSummary | null): Promise<void> {
    try {
      if (!session?.parent_session_id) {
        // No lineage — make sure any stale notice is cleared.
        this.view.post({ type: 'lineage', text: '' });
        return;
      }
      const c = await this.ensureClient();
      const parent = await c.getSession(session.parent_session_id).catch(() => null);
      const kind = parent?.session.end_reason;
      const parentTitle = parent?.session.title ?? session.parent_session_id;
      const text =
        kind === 'compression'
          ? `This session continues after context compression (parent: ${parentTitle})`
          : kind === 'branched'
            ? `This session was forked from “${parentTitle}”`
            : `This session continues from “${parentTitle}”`;
      this.view.post({ type: 'lineage', text });
    } catch (err) {
      this.logInfo(`lineage lookup failed: ${(err as Error).message}`);
    }
  }

  /** Build the conversation_history payload for /v1/runs: the session's
   *  full transcript, flattened to the {role, content} shape the runs
   *  contract accepts (tool_calls / tool_call_id are stripped server-side
   *  anyway — verified live: tool-role rows load fine and the model gets
   *  the context). Trimmed to a token budget safely below the server's own
   *  compaction trigger so the model never silently compacts mid-run; the
   *  immediately-preceding exchange is always kept. */
  private async buildRunHistory(
    c: HermesClient,
    sid: string,
  ): Promise<{ role: string; content: string }[]> {
    const msgs = await c.fetchAllMessages(sid);
    if (msgs.data.length === 0) return [];
    const hist: { role: string; content: string }[] = [];
    for (const m of msgs.data) {
      if (m.role === 'system') continue; // the server builds its own system prompt
      let content = m.content ?? '';
      if (m.role === 'assistant' && !content && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
        const names = m.tool_calls
          .map((t) =>
            t && typeof t === 'object' && 'name' in t
              ? String((t as { name?: unknown }).name ?? '')
              : '',
          )
          .filter(Boolean);
        content = names.length > 0 ? `[tool calls: ${names.join(', ')}]` : '';
      }
      hist.push({ role: m.role, content });
    }
    // Use the session lock's model/provider so a per-model context length
    // (vsh.hermes.modelContextLengths) is picked up for the model this
    // session actually runs.
    const lock = this.sessionLockFor(sid);
    const ctx = getContextLength(lock?.model, lock?.provider);
    const budgetTokens = historyBudgetTokens(ctx);
    const estimate = (arr: { role: string; content: string }[]): number =>
      arr.reduce((n, h) => n + h.content.length, 0) / 4; // chars/4 ≈ tokens
    if (estimate(hist) <= budgetTokens) return hist;
    // Drop oldest messages until the payload fits; never the last two —
    // the reply the user is answering must stay in context.
    let keepFrom = 0;
    while (keepFrom < hist.length - 2 && estimate(hist.slice(keepFrom)) > budgetTokens) {
      keepFrom += 1;
    }
    const trimmed = hist.slice(keepFrom);
    const dropped = hist.length - trimmed.length;
    const key = `${sid}:${budgetTokens}:${dropped}`;
    if (key !== this.lastTrimNoteKey) {
      this.lastTrimNoteKey = key;
      this.view.post({
        type: 'sessionNote',
        text: `History trimmed to fit the model window (${Math.round(budgetTokens / 1000)}K token budget) — the oldest ${dropped} message(s) were not sent.`,
      });
    }
    return trimmed;
  }

  /** Adopt a compression-rotation continuation: the server compacted
   *  `oldId` and moved the conversation to `newId`. Carry the model lock
   *  across the boundary (locks are keyed by session id — without this the
   *  continuation would fall back to the server-default model on the next
   *  run) and re-post state so the webview tracks the new id. Callers post
   *  the user-facing notice. */
  private async adoptCompressionChild(oldId: string, newId: string): Promise<void> {
    const lock = this.sessionLockFor(oldId);
    if (lock) {
      await this.store.setLock(newId, lock);
      await this.store.setLock(oldId, undefined);
    }
    this.sessionId = newId;
    void this.rememberSession(newId);
    this.view.post(this.chatState());
  }

  private async refreshSessionAfterRun(sid: string): Promise<void> {
    try {
      const c = await this.ensureClient();
      const msgs = await c.fetchAllMessages(sid);
      // /v1/runs never announces compression rotation (its events carry no
      // session_id / _compressed), but the messages endpoint resolves
      // compression chains to their current tip — a resolved id different
      // from the one we sent means the server compacted this session
      // mid-run. Adopt the tip and reload: the transcript IS the compacted
      // copy, so the client stays in sync with what the model sees.
      const resolved = msgs.session_id && msgs.session_id !== sid ? msgs.session_id : sid;
      const session = await c.getSession(sid).catch(() => null);
      if (session) {
        this.view.post({ type: 'session', session: session.session });
      }
      if (resolved !== sid || session?.session.end_reason === 'compression') {
        if (resolved !== sid) {
          this.logInfo(`session ${sid} was compacted by the server — adopting continuation ${resolved}`);
          await this.adoptCompressionChild(sid, resolved);
        }
        this.view.post({
          type: 'sessionNote',
          text: 'Session compacted by the server — transcript reloaded.',
        });
      }
      this.postTranscript(resolved, msgs.data);
      void this.listSessions();
    } catch {
      // Non-fatal: the stream already delivered everything.
    }
  }

  private stop(): void {
    this.abortStream();
    const runId = this.activeRunId;
    if (runId) {
      void this.ensureClient()
        .then((c) => c.stopRun(runId))
        .catch(() => undefined);
    }
  }

  /** True when the connected server advertises run steering (Hermes 0.20.4+). */
  private get steerAvailable(): boolean {
    return this.caps?.features?.run_steer === true;
  }

  /** Catalog with /steer demoted to unsupported on servers without run_steer —
   * the picker then hides it and a typed invocation is blocked locally. */
  private slashCatalog(): SlashCommandDef[] {
    if (this.steerAvailable) return SLASH_COMMANDS;
    return SLASH_COMMANDS.map((c) =>
      c.name === 'steer' ? { ...c, kind: 'unsupported' as const, handler: undefined } : c,
    );
  }

  /** /steer — inject guidance into the running agent via POST /v1/runs/{id}/steer. */
  private async steer(rawNote: string): Promise<void> {
    const note = rawNote.trim();
    const runId = this.activeRunId;
    if (!runId) {
      this.logInfo('steer: no active run');
      this.view.postInfo('No active run to steer.');
      return;
    }
    if (!this.steerAvailable) {
      this.logInfo('steer: server lacks run_steer');
      this.view.postInfo('Steering is not available on this Hermes server (0.20.4+ required).');
      return;
    }
    let text = note;
    if (!text) {
      this.logInfo('steer: prompting for note');
      text =
        (await vscode.window.showInputBox({
          prompt: 'Guidance for the running agent',
          placeHolder: 'e.g. Focus on the failing test first',
        }))?.trim() ?? '';
      if (!text) {
        this.logInfo('steer: prompt cancelled');
        return;
      }
    }
    this.logInfo(`steer: POST /v1/runs/${runId}/steer (${text.length} chars)`);
    try {
      const c = await this.ensureClient();
      await c.steerRun(runId, text);
      this.logInfo('steer: accepted');
      // Persistent record: the webview renders "✎ steer: <note> — accepted"
      // (flips to "delivered" when the run completes) and anchors it before
      // this run's response so the timeline stays readable after the
      // post-run transcript rebuild. Replaces the old transient
      // "Steer note accepted." note, which vanished on the rebuild.
      this.view.post({ type: 'steerResult', note: text, runId });
    } catch (err) {
      // A run that just finished or was stopped rejects steer with 409
      // (not accepting) or 404 (gone). The click is simply too late — say
      // so plainly instead of surfacing the raw API error.
      if (err instanceof HermesApiError && (err.status === 409 || err.status === 404)) {
        this.logInfo(`steer: rejected (${err.status})`);
        this.view.postInfo('The run is no longer accepting steer input — it finished or was stopped.');
        return;
      }
      this.logInfo(`steer: error — ${(err as Error).message}`);
      this.reportError(err);
    }
  }

  /** The surface that owns a session: cache first (set on open and create),
   *  then GET /api/sessions/{id}. Undefined when the lookup fails — an unknown
   *  owner is not proof of a foreign one, so the caller lets the server decide
   *  rather than blocking a send it cannot actually classify. */
  private async sessionSource(
    c: HermesClient,
    sid: string,
  ): Promise<string | null | undefined> {
    if (this.sessionSources.has(sid)) return this.sessionSources.get(sid) ?? null;
    const s = await c.getSession(sid).catch(() => null);
    if (!s?.session) return undefined;
    this.sessionSources.set(sid, s.session.source ?? null);
    return s.session.source ?? null;
  }

  private abortStream(): void {
    this.stopStallWatchdog();
    this.stream?.abort();
    this.stream = null;
  }

  private async approve(decision: 'once' | 'session' | 'always' | 'deny'): Promise<void> {
    const runId = this.activeRunId;
    if (!runId) {
      this.view.post({ type: 'error', message: 'No active run to approve.' });
      return;
    }
    try {
      const c = await this.ensureClient();
      // A gateway with a session authority requires the exact prompt_id plus
      // the run's execution generation. The approval card arrives over SSE
      // without a generation, so read the run projection first — the click
      // itself carries nothing the server will accept on its own.
      //
      // `null` means the projection HAS the control list and the approval is
      // not in it: already answered (a replayed card), or timed out. Sending
      // anything then is a guaranteed 400, so say so instead of making a
      // request the server can only refuse.
      const control = await this.pendingApprovalControl(runId, c);
      if (control === null) {
        this.view.postInfo(
          'This approval is no longer active — it timed out or was already resolved.',
        );
        return;
      }
      await c.approveRun(runId, decision, control);
      this.view.postInfo(`Approval resolved: ${decision}.`);
    } catch (err) {
      // A timed-out or already-resolved approval fails with 409 (no pending
      // approval) or 404 (run gone, e.g. gateway restart). The click is
      // simply too late — say so plainly instead of surfacing the raw API
      // error, which reads as a system failure.
      if (err instanceof HermesApiError && (err.status === 409 || err.status === 404)) {
        this.view.postInfo(
          'This approval is no longer active — it timed out or was already resolved.',
        );
        return;
      }
      this.reportError(err);
    }
  }

  /**
   * The run's pending approval control, read from GET /v1/runs/{id}.
   *   a control  → post the {request_id, execution_generation, choice} triple
   *   undefined  → the gateway has no pending_controls field at all (pre-1.0),
   *                so the legacy {choice} body is the right one
   *   null       → the gateway HAS the list and this approval is not in it:
   *                already answered or timed out, nothing to send
   * Never throws: a failed read must not block a click that might still be valid.
   */
  private async pendingApprovalControl(
    runId: string,
    c: HermesClient,
  ): Promise<RunControl | null | undefined> {
    try {
      const run = await c.getRun(runId);
      if (run.pending_controls === undefined) return undefined;
      return run.pending_controls.find((p) => p.kind === 'approval') ?? null;
    } catch {
      return null;
    }
  }

  // ── model switching ───────────────────────────────────────────────

  // ── session model lock memory ─────────────────────────────────────
  // The API never exposes a session's persisted lock (model_config is not
  // serialized) and the /v1/runs surface ignores it anyway — so the plugin
  // records the model+provider it locked and replays them on every run of
  // that session. Persisted per session in globalState so the lock survives
  // window reloads.


  // ── in-flight run record ──────────────────────────────────────────

  /** Remember a submitted turn. Survives a window reload, which is the whole
   *  point: without it the controller forgets a live run on restart. */
  private async savePendingRun(rec: PendingRun): Promise<void> {
    await this.store.setPending(rec);
  }

  private async clearPendingRun(sessionId: string): Promise<void> {
    await this.store.clearPending(sessionId);
  }

  /** Remember which session is open, so a reloaded window can come back to it. */
  private async rememberSession(sessionId: string): Promise<void> {
    await this.store.setLastSession(sessionId);
  }

  /** Reopen the session that was open when the window reloaded. Silent when it
   *  is gone (deleted, or another machine): the empty panel is the honest
   *  state, not an error note. An in-flight run rides on this — without a
   *  session open there is no surface to reattach to. */
  private async restoreLastSession(): Promise<void> {
    const sid = await this.store.lastSession();
    if (!sid || this.sessionId) return;
    try {
      const c = await this.ensureClient();
      await c.getSession(sid);
    } catch {
      this.logInfo(`last session ${sid} is gone — starting empty`);
      await this.store.setLastSession(undefined);
      return;
    }
    this.logInfo(`restoring last session ${sid}`);
    await this.openSession(sid);
  }

  /** If the record cannot be saved, say so once — a silent failure here is
   *  indistinguishable from a feature that was never implemented. */
  private async checkStateWritable(): Promise<void> {
    const err = await this.store.probe();
    if (!err) return;
    const text =
      `VSHermes can't save its session record at ${this.store.file} (${err}). ` +
      'A window reload will not restore the open session or a running turn.';
    this.logInfo(text);
    this.view.post({ type: 'info', text });
  }

  /** Copy the facts a support question actually needs. Copy, not a modal: it
   *  is meant to be pasted, and it must not block the panel. */
  private async copyDiagnostics(): Promise<void> {
    const snap = await this.store.snapshot();
    const pending = Object.entries(snap.pending).map(([sid2, r]) => `${sid2} → ${r.runId ?? 'submitting'}`).join(', ');
    const lines = [
      `VSHermes ${this.pluginVersion} · ${vscode.env.appName}`,
      `gateway: ${getBaseUrl()} · ${this.health ? `hermes ${this.health.version}` : 'health unknown'}`,
      `capabilities: ${this.caps ? `${this.caps.features.length} features` : 'not read'}`,
      `sync: ${this.syncReport?.status ?? 'not run'}`,
      `session: ${this.sessionId ?? '(none)'}${this.sessionId ? ` · source ${this.sessionSources.get(this.sessionId) ?? 'unknown'}` : ''}`,
      `live run: ${this.activeRunId ?? '(none)'}`,
      `record file: ${snap.file}`,
      `record error: ${snap.lastError ?? 'none'}`,
      `record: lastSession=${snap.lastSession ?? '-'} · pending=${pending || 'none'} · locks=${Object.keys(snap.locks).length}`,
      '--- log ---',
      ...this.logLines(20),
    ];
    const text = lines.join('\n');
    await vscode.env.clipboard.writeText(text);
    this.logInfo('diagnostics copied to clipboard');
    this.view.post({ type: 'info', text: 'Diagnostics copied to the clipboard.' });
  }

  /** The tail of this window's own log, for the diagnostics block. */
  private logLines(n: number): string[] {
    return this.recent.slice(-n);
  }

  private sessionLockFor(sessionId: string): { model: string; provider: string } | null {
    return this.store.lockSync(sessionId) ?? null;
  }

  private async rememberSessionLock(sessionId: string, res: ModelLockResponse): Promise<void> {
    const { model = '', provider = '' } = res.runtime ?? {};
    if (!model && !provider) return;
    await this.store.setLock(sessionId, { model, provider });
  }

  /** Provider for the display badge — only when it belongs to the model
   *  shown. The API does not serialize the provider, so when the server's
   *  reported model differs from the cached lock's model (e.g. a lock made
   *  by the TUI while the plugin was closed) the provider is unknown and
   *  the badge renders model-only rather than a mismatched pair. With no
   *  session model or lock at all, falls back to the configured default's
   *  provider. */
  private displayProvider(): string | null {
    const lock = this.sessionLockFor(this.sessionId ?? '');
    const shownModel = this.sessionModel ?? lock?.model ?? null;
    if (shownModel) {
      return lock && lock.model === shownModel ? (lock.provider ?? null) : null;
    }
    return this.defaultSelection?.provider ?? null;
  }

  /** The API server advertises a stable virtual model alias ("hermes-agent")
   *  that is not a real configured model — never display or store it. */
  private cleanServerModel(model: string | null | undefined): string | null {
    return model && model !== 'hermes-agent' ? model : null;
  }

  /** Fetch the configured default selection (/api/model/options picker
   *  "current") so the no-session badge shows the real default instead of
   *  the virtual "hermes-agent" alias. Fire-and-forget at activation;
   *  re-posts state when the value changes. */
  private async refreshDefaultSelection(): Promise<void> {
    const c = await this.ensureClient().catch(() => null);
    if (!c) return;
    const opts = await c.modelOptions().catch(() => null);
    if (!opts) return;
    const next = {
      model: opts.model ?? null,
      provider: opts.provider ?? null,
    };
    if (
      next.model !== this.defaultSelection?.model ||
      next.provider !== this.defaultSelection?.provider
    ) {
      this.defaultSelection = next;
      this.view.post(this.chatState());
    }
  }

  /** Refresh the server-reported model for the current session (GET
   *  /api/sessions/{id} → session.model). Makes the header/status bar
   *  authoritative after a plugin reload and picks up locks made by other
   *  clients (TUI). No-op when there is no session or the fetch fails. */
  private async refreshSessionModel(): Promise<void> {
    if (!this.sessionId) {
      if (this.sessionModel !== null) {
        this.sessionModel = null;
        this.view.post(this.chatState());
      }
      return;
    }
    const c = await this.ensureClient().catch(() => null);
    if (!c) return;
    const s = await c.getSession(this.sessionId).catch(() => null);
    const serverModel = this.cleanServerModel(s?.session?.model);
    if (serverModel !== this.sessionModel) {
      this.sessionModel = serverModel;
      this.view.post(this.chatState());
    }
  }

  private async chooseModel(): Promise<void> {
    try {
      const c = await this.ensureClient();
      const opts = await c.modelOptions();
      const providers = opts.providers.filter((p) => p.authenticated || p.is_current);
      // The server's is_current marks the GLOBAL default provider — NOT the
      // session's actual provider (the API never serializes the session
      // lock; the plugin replays the lock it recorded on every run). So
      // "current" for the picker = the locked provider/model of the active
      // session when a lock exists, else the server default.
      const lock = this.sessionId ? this.sessionLockFor(this.sessionId) : null;
      const currentProvider =
        lock?.provider ?? opts.providers.find((p) => p.is_current)?.slug ?? null;
      const currentModel = lock?.model ?? null;
      const provider = await vscode.window.showQuickPick(
        providers.map((p) => ({
          label: p.name,
          description: p.slug === currentProvider ? 'current' : p.auth_type ?? '',
          detail: p.warning ?? undefined,
          picked: p.slug === currentProvider,
          provider: p,
        })),
        { placeHolder: 'Provider' },
      );
      if (!provider) return;
      // Snapshot what the first listing already had, so a model that only the
      // refresh surfaced can be recognised below.
      const initialModels = new Set(
        provider.provider.models.map((m) => (typeof m === 'string' ? m : m.id)),
      );
      // The picker payload only live-probes the current provider; every other
      // row holds the list the gateway already has. Providers backed by a
      // local server (LM Studio, Ollama, llama.cpp) serve their models from a
      // live endpoint, so ask for a fresh pass now the provider is known and
      // prefer that list. If the refresh fails or comes back empty, the list
      // from the first fetch still stands.
      let selected = provider.provider;
      let listedByRefresh = false;
      const refreshed = await c.modelOptions(true).catch((err) => {
        this.logInfo(`model options refresh failed: ${(err as Error).message}`);
        return null;
      });
      const fresh = refreshed?.providers.find((p) => p.slug === selected.slug);
      if (fresh && Array.isArray(fresh.models) && fresh.models.length > 0) {
        selected = fresh;
        listedByRefresh = true;
      }
      // Hermes returns `models` as plain string IDs (e.g. "anthropic/claude-opus-5"),
      // not objects. Tolerate both shapes so the picker works against every server.
      const models = selected.models.map((m) =>
        typeof m === 'string' ? m : m.id,
      );
      const picked = await vscode.window.showQuickPick(
        models.map((m) => ({
          label: m,
          description:
            selected.slug === currentProvider && m === currentModel ? 'current' : '',
          picked: selected.slug === currentProvider && m === currentModel,
        })),
        { placeHolder: `Model (${selected.name})` },
      );
      if (!picked) return;
      const model = picked.label;
      if (!this.sessionId) {
        await this.newSession();
        if (!this.sessionId) return;
      }
      const lockRes = await c.lockModel(this.sessionId, model, selected.slug);
      await this.rememberSessionLock(this.sessionId, lockRes);
      const lockedModel = lockRes.runtime?.model || model;
      this.sessionModel = lockedModel;
      this.view.post({ type: 'model', model: lockedModel, provider: selected.slug });
      this.view.postInfo(`Model locked to ${lockedModel} for this session.`);
      this.statusBar.connected(this.pluginVersion, this.health?.version ?? null, lockedModel, getBaseUrl(), selected.slug);
      await this.ensureModelContextLength(
        selected.slug,
        lockedModel,
        listedByRefresh && !initialModels.has(model),
      );
    } catch (err) {
      this.reportError(err);
    }
  }

  /** A model only the refresh listing surfaced (typically a local server's
   *  model, never named in config) may have a context window other than the
   *  128K default. When no context length is configured for it — not in
   *  vsh.hermes.modelContextLengths, not on the active endpoint profile, not
   *  via an explicit vsh.hermes.contextLength — ask once and store what the
   *  user enters, keyed by server URL + provider + model. Left empty or
   *  dismissed: keep the 128K assumption and say so in the session, with the
   *  budget that will actually be sent. Models that were already in the
   *  first listing are left on the existing behaviour. */
  private async ensureModelContextLength(
    providerSlug: string,
    model: string,
    surfacedByRefresh: boolean,
  ): Promise<void> {
    if (!surfacedByRefresh) return;
    const res = resolveContextLengthFor(model, providerSlug);
    if (res.source !== 'default') return;
    let input: string | undefined;
    try {
      input = await vscode.window.showInputBox({
        title: `VSHermes — context window for ${model}`,
        prompt:
          `Context window in tokens for ${model} (${providerSlug}). The Hermes server does not report it; ` +
          'the plugin uses it to budget the history sent with every run.',
        placeHolder: 'e.g. 32768 or 131072 — leave empty to keep the 128K assumption',
        ignoreFocusOut: true,
        validateInput: (v) => parseContextLengthInput(v).error ?? undefined,
      });
    } catch (err) {
      this.logInfo(`context-window prompt failed: ${(err as Error).message}`);
    }
    const parsed = parseContextLengthInput(input ?? '');
    if (parsed.tokens !== null) {
      try {
        await setModelContextLength(getBaseUrl(), providerSlug, model, parsed.tokens);
        this.view.post({
          type: 'sessionNote',
          text: `Context window for ${model} recorded as ${parsed.tokens.toLocaleString()} tokens (vsh.hermes.modelContextLengths).`,
        });
        return;
      } catch (err) {
        this.logInfo(`saving model context length failed: ${(err as Error).message}`);
      }
    }
    const budget = historyBudgetTokens(res.tokens);
    this.view.post({
      type: 'sessionNote',
      text:
        `No context length is configured for ${model} — assuming a ${Math.round(res.tokens / 1000)}K window; ` +
        `history is budgeted at ${Math.round(budget / 1000)}K tokens. Set the endpoint profile's contextLength ` +
        'or vsh.hermes.contextLength to change it.',
    });
  }

  // ── webview message routing ───────────────────────────────────────

  private async handleWebviewMessage(msg: WebviewMessage): Promise<void> {
    switch (msg.type) {
      case 'ready':
        this.logInfo('webview booted (ready received)');
        this.view.post(this.chatState());
        // The initial state shows the cached lock / server default; the
        // server-reported session model arrives async and re-posts state
        // so the header reflects the true lock (even foreign TUI locks).
        void this.refreshSessionModel();
        void this.refreshDefaultSelection();
        void this.listSessions();
        if (getCheckSyncOnStartup()) void this.runSyncCheck(false);
        // Come back to the session that was open before the reload — without
        // it the panel starts empty and a live run has no surface to return to.
        void this.checkStateWritable();
        void this.restoreLastSession();
        break;
      case 'send':
        this.logInfo(
          `send received (session ${this.sessionId ?? 'new'}): ${previewOf(msg.parts)}`,
        );
        await this.send(msg.parts, msg.sessionId);
        break;
      case 'newSession':
        await this.newSession();
        break;
      case 'openSession':
        await this.openSessionTarget(currentServerTarget(msg.id));
        break;
      case 'deleteSession':
        await this.deleteSessionTarget(currentServerTarget(msg.id));
        break;
      case 'forkSession':
        if (this.sessionId) await this.forkSessionTarget(currentServerTarget(this.sessionId));
        break;
      case 'stop':
        this.stop();
        break;
      case 'steer':
        this.logInfo(`steer received (note: ${msg.note.length} chars)`);
        await this.steer(msg.note);
        break;
      case 'actionClick':
        await this.acknowledgeUnknown(msg.id);
        break;
      case 'approve':
        await this.approve(msg.decision);
        break;
      case 'setModel':
        if (this.sessionId) {
          try {
            const c = await this.ensureClient();
            const lockRes = await c.lockModel(this.sessionId, msg.model, msg.provider);
            await this.rememberSessionLock(this.sessionId, lockRes);
            const lockedModel = lockRes.runtime?.model || msg.model;
            this.sessionModel = lockedModel;
            this.view.post({ type: 'model', model: lockedModel, provider: msg.provider });
          } catch (err) {
            this.reportError(err);
          }
        }
        break;
      case 'chooseModel':
        await this.chooseModel();
        break;
      case 'skills':
        await this.handleSlashHandler('skills');
        break;
      case 'listSessions':
        void this.listSessions();
        break;
      case 'checkSync':
        await this.checkSyncCommand();
        break;
      case 'fileQuery':
        void this.handleFileQuery(msg.query);
        break;
      case 'attachDialog':
        await this.attachFiles();
        break;
      case 'browse':
        await this.browseReference();
        break;
      case 'focusHistory':
        this.focusHistory();
        break;
      case 'setTitle':
        await this.setTitle(msg.title);
        break;
      case 'showStatus':
        await this.showSessionStatus();
        break;
      case 'diag':
        this.logInfo(`webview [${msg.level}]: ${msg.message}`);
        if (msg.level === 'error') {
          await vscode.window.showErrorMessage(`VSHermes webview: ${msg.message}`);
        }
        break;
    }
  }

  // ── slash handlers ────────────────────────────────────────────────
  // The webview maps catalog entries (kind === 'action') to message types
  // itself; this method is the host-side implementation for the remaining
  // actions that have no dedicated message type (skills/help).

  async handleSlashHandler(handler: SlashHandlerId): Promise<void> {
    switch (handler) {
      case 'new-session':
      case 'clear-session':
        await this.newSession();
        break;
      case 'choose-model':
        await this.chooseModel();
        break;
      case 'stop':
        this.stop();
        break;
      case 'steer':
        await this.steer('');
        break;
      case 'history':
        this.focusHistory();
        break;
      case 'skills': {
        try {
          const c = await this.ensureClient();
          const res = await c.listSkills();
          const names = res.data.map((s) => `- ${s.name}: ${s.description}`).join('\n');
          this.view.postInfo(`Skills visible to Hermes (${res.data.length}):\n${names}`);
        } catch (err) {
          this.reportError(err);
        }
        break;
      }
      case 'fork':
        await this.forkSession();
        break;
      case 'set-title':
        await this.setTitle('');
        break;
      case 'status':
        await this.showSessionStatus();
        break;
      case 'help':
        this.view.postInfo(
          'VSHermes slash commands:\n' +
            SLASH_COMMANDS.map((c) => `/${c.name} — ${c.summary}`).join('\n'),
        );
        break;
      case 'toolsets': {
        try {
          const c = await this.ensureClient();
          const res = await c.listToolsets();
          const lines = res.data.map((t) =>
            `- ${t.name}: ${t.description}${t.enabled ? '' : ' (disabled)'}${t.configured ? '' : ' (not configured)'}`,
          );
          this.view.postInfo(`Toolsets (${res.data.length}):\n${lines.join('\n')}`);
        } catch (err) {
          this.reportError(err);
        }
        break;
      }
      case 'version':
        this.view.postInfo(
          `VSHermes ${this.pluginVersion} · Hermes ${this.health?.version ?? this.syncReport?.hermesVersion ?? 'unknown'}`,
        );
        break;
      case 'reload': {
        // Client-side equivalent of the TUI /reload: re-resolve the env
        // chain (base URL + API key) and reconnect from scratch.
        this.health = null;
        this.caps = null;
        this.client = null;
        this.statusBar.connecting();
        try {
          await this.connectAndSync();
          await this.runSyncCheck(true);
          void this.listSessions();
          this.view.postInfo('Reloaded server configuration and reconnected.');
        } catch (err) {
          this.reportError(err);
        }
        break;
      }
      case 'doctor': {
        try {
          const c = await this.ensureClient();
          const d = await c.healthDetailed();
          const checks = d.readiness?.checks ?? {};
          const summary = Object.entries(checks)
            .map(([k, v]) => `${k}: ${v.status}`)
            .join(', ');
          const gateway = checks.gateway;
          const gwState = gateway?.state ?? d.gateway_state ?? 'unknown';
          const disk = checks.disk && 'used_percent' in checks.disk ? ` · disk ${checks.disk.used_percent}% used` : '';
          this.view.postInfo(
            `Hermes ${d.version} — ${d.status}${disk}\n` +
              `gateway: ${gwState} · ${d.active_agents ?? '?'} active agent(s)\n` +
              `readiness: ${summary || 'no checks reported'}`,
          );
        } catch (err) {
          this.reportError(err);
        }
        break;
      }
    }
  }

  // ── misc ──────────────────────────────────────────────────────────

  private focusChat(): void {
    void vscode.commands.executeCommand('vsh.hermes.chat.focus');
  }

  private focusHistory(): void {
    void Promise.resolve(vscode.commands.executeCommand('vsh.hermes.history.focus'))
      .then(() => this.logInfo('history view focused'))
      .catch(() => {
        this.logInfo('vsh.hermes.history.focus not available; falling back to container focus');
        void vscode.commands.executeCommand('workbench.view.extension.vsh-hermes');
      });
  }

  /** /title — set the current session's title via PATCH /api/sessions/{id}. */
  private async setTitle(rawTitle: string): Promise<void> {
    let title = rawTitle.trim();
    if (!title) {
      title =
        (await vscode.window.showInputBox({
          prompt: 'Session title',
          placeHolder: 'My Session Name',
        }))?.trim() ?? '';
      if (!title) return;
    }
    if (!this.sessionId) {
      await this.newSession();
      if (!this.sessionId) return;
    }
    try {
      const c = await this.ensureClient();
      const res = await c.patchSession(this.sessionId, { title });
      this.view.postInfo(`Session titled: ${res.session.title}`);
      void this.listSessions();
    } catch (err) {
      this.reportError(err);
    }
  }

  /** /status — show the current session's client-safe metadata in chat. */
  private async showSessionStatus(): Promise<void> {
    if (!this.sessionId) {
      this.view.postInfo('No active session — type a message to start one.');
      return;
    }
    try {
      const c = await this.ensureClient();
      const res = await c.getSession(this.sessionId);
      const s = res.session;
      const started = s.started_at ? new Date(s.started_at * 1000).toLocaleString() : '?';
      this.view.postInfo(
        `Session ${s.id}\nTitle: ${s.title ?? '(none)'}\nModel: ${s.model ?? '?'}\nMessages: ${s.message_count ?? 0}\nSource: ${s.source ?? '?'}\nStarted: ${started}`,
      );
    } catch (err) {
      this.reportError(err);
    }
  }

  private reportError(err: unknown): void {
    if (err instanceof HermesApiError) {
      const msg = `Hermes API error (${err.status}): ${err.message}`;
      this.logInfo(msg);
      this.view.post({ type: 'error', message: msg });
    } else {
      const msg = (err as Error).message;
      this.logInfo(`error: ${msg}`);
      this.view.post({ type: 'error', message: msg });
    }
  }
}

/** Plain-language note for a session this door cannot run a turn in. Forking
 *  is the real escape hatch: POST /api/sessions/{id}/fork creates the child
 *  with source api_server, so the fork is continuable here. */
function notDrivableNote(source: string | null | undefined): string {
  return (
    `Read-only session — it belongs to ${sourceLabel(source)}, and Hermes only runs new turns in ` +
    'sessions started through the API (vsh-hermes). The transcript stays readable here. ' +
    'To continue this conversation in VSHermes, fork it — right-click it in History → Fork, or ' +
    'run /fork (a fork closes the original as branched, which is how Hermes branches) — and the ' +
    'fork runs here. Or start a new chat.'
  );
}

/** Short preview of an outbound message for the log. */
function previewOf(parts: MessagePart[]): string {
  const text = parts.find((p) => p.type === 'text')?.text ?? '';
  const images = parts.filter((p) => p.type === 'image_url').length;
  const t = text.replace(/\s+/g, ' ').trim();
  return `${t.slice(0, 80)}${t.length > 80 ? '…' : ''}${images ? ` [+${images} image${images > 1 ? 's' : ''}]` : ''}`;
}

export function deactivate(): void {
  // Streams abort when the webview disposes; nothing else to tear down.
}
