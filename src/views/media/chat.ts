/**
 * VSHermes webview frontend.
 *
 * Thin client: renders chat, streams events forwarded by the extension
 * host, and implements the input UX (Shift+Enter newline, image paste/drop,
 * slash command picker, approval dialogs, sync banner).
 */

import DOMPurify from 'dompurify';
import { marked } from 'marked';
import {
  blockedSlashCommand,
  filterSlash,
  matchSlash,
  SLASH_COMMANDS,
  type SlashCommandDef,
} from '../../slash/commands';
import type { SyncReport } from '../../api/sync';
import type {
  ApprovalDecision,
  ChatMessage,
  MessagePart,
  StreamEvent,
} from '../../api/types';
import type { FileEntry, HostMessage, WebviewMessage } from './protocol';

marked.setOptions({ breaks: true, gfm: true });

declare function acquireVsCodeApi(): {
  postMessage(msg: WebviewMessage): void;
  getState(): Record<string, unknown> | undefined;
  setState(state: Record<string, unknown>): void;
};

const vscode = acquireVsCodeApi();
const post = (msg: WebviewMessage): void => {
  vscode.postMessage(msg);
};

// Boot diagnostics — report any script-level failure to the host so a dead
// webview is never silent (the host logs it and shows an error toast).
window.addEventListener('error', (e) => {
  try {
    post({ type: 'diag', level: 'error', message: `webview error: ${e.message}` });
  } catch {
    /* host unreachable */
  }
});
window.addEventListener('unhandledrejection', (e) => {
  try {
    const reason = (e as PromiseRejectionEvent).reason;
    post({ type: 'diag', level: 'error', message: `webview unhandled rejection: ${String(reason ?? '')}` });
  } catch {
    /* host unreachable */
  }
});

// ── DOM refs ───────────────────────────────────────────────────────

const $ = <T extends HTMLElement>(id: string): T =>
  document.getElementById(id.replace(/^#/, '')) as T;
const messagesEl = $('#messages');
const inputEl = $('#input') as HTMLTextAreaElement;
const inputAreaEl = $('#input-area');
const sendBtn = $('#send-btn') as HTMLButtonElement;
const steerBtn = $('#steer-btn') as HTMLButtonElement;
const attachBtn = $('#attach-btn') as HTMLButtonElement;
const chipsEl = $('#chips');
const slashPopup = $('#slash-popup');
const approvalEl = $('#approval');
const approvalCmd = $('#approval-cmd');
const syncBanner = $('#sync-banner');
const connEl = $('#conn');

// ── image lightbox ────────────────────────────────────────────────
// Double-click any chat image (pasted thumbnails, assistant bubble
// images, chips) to view it enlarged; close via ✕, Esc, or clicking the
// backdrop. The overlay is built once here; a document-level delegated
// listener survives transcript rebuilds (renderMessages wipes #messages).
const lightboxEl = document.createElement('div');
lightboxEl.id = 'lightbox';
lightboxEl.innerHTML =
  '<button class="lb-close" title="Close (Esc)" aria-label="Close image">✕</button><img alt="">';
const lightboxImg = lightboxEl.querySelector('img') as HTMLImageElement;
const lightboxClose = lightboxEl.querySelector('.lb-close') as HTMLButtonElement;
document.body.appendChild(lightboxEl);

function openLightbox(src: string): void {
  lightboxImg.src = src;
  lightboxEl.classList.add('show');
}

function closeLightbox(): void {
  lightboxEl.classList.remove('show');
  lightboxImg.removeAttribute('src');
}

lightboxClose.addEventListener('click', closeLightbox);
// Clicking the backdrop (not the image itself) closes the lightbox.
lightboxEl.addEventListener('click', (e) => {
  if (e.target === lightboxEl) closeLightbox();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && lightboxEl.classList.contains('show')) closeLightbox();
});
// Delegated double-click: catches images rendered later by transcript
// rebuilds and images inside assistant markdown (`.bubble img`), which
// never get their own listeners. Both source shapes are zoomable —
// inline base64 data URLs and file-mode webview URIs (`![Image](…)`).
document.addEventListener('dblclick', (e) => {
  const target = e.target as HTMLElement;
  const img = target.tagName === 'IMG' ? (target as HTMLImageElement) : target.closest('img');
  if (!img || !img.src || img.closest('#lightbox')) return;
  openLightbox(img.currentSrc || img.src);
});

// ── state ──────────────────────────────────────────────────────────

interface ToolCard {
  el: HTMLElement;
  done: boolean;
  /** Card key (toolName:msgIndex) — used to re-attach duration after rebuilds. */
  key: string;
  /** Client-side wall-clock at tool.started — for the duration line. */
  startedAt?: number;
}

interface RenderMsg {
  el: HTMLElement;
  kind: 'user' | 'assistant' | 'note' | 'error';
  /** Assistant streaming content element. */
  contentEl?: HTMLElement;
  content?: string;
  thinkingEl?: HTMLElement;
  thinking?: string;
  tools: Map<string, ToolCard>;
  /** Ordinal of this user message within the transcript (1-based, user
   *  messages only). Failure notes anchor to it so an error renders next
   *  to the message that caused it, not at the transcript bottom. */
  userOrdinal?: number;
}

/**
 * A steer the user injected into a run. Rendered as a persistent "✎ steer:"
 * row that survives transcript rebuilds (the server does not persist steers
 * — no message write-back — so the record is client-side only).
 * status: 'accepted' = server returned 200; 'delivered' = the run completed
 * after the steer (we do NOT claim the model acted on it — unverifiable).
 */
interface SteerRecord {
  id: number;
  note: string;
  ts: number;
  /** Run the steer was accepted into — anchors the row before that run's
   *  first assistant message so the timeline survives transcript rebuilds. */
  runId: string;
  /** Assistant-message seq to insert BEFORE (run's first message, or the
   *  upcoming one if the run's message hadn't started yet). */
  anchorSeq: number;
  status: 'accepted' | 'delivered';
}

const state: {
  connected: boolean;
  sessionId: string | null;
  remote: boolean;
  slashCommands: SlashCommandDef[];
  syncReport: SyncReport | null;
  /** Server advertises run_steer (Hermes 0.20.4+) — show the Steer button. */
  steerAvailable: boolean;
  streaming: boolean;
  messages: RenderMsg[];
  active: RenderMsg | null;
  /** Lineage notice text (compression / fork) pinned above the transcript. */
  lineage: string | null;
  /**
   * Per-turn usage keyed by index into `messages`. The host re-posts the
   * full transcript after every run (refreshSessionAfterRun), which wipes
   * and rebuilds the DOM — this map lets renderMessages re-attach the
   * usage lines that were appended live during streaming.
   */
  usageByTurn: Map<number, { input_tokens: number; output_tokens: number; total_tokens: number }>;
  /** Per-card duration suffix (" · 0.4s") keyed by card key — survives
   * transcript rebuilds, like usageByTurn. */
  toolDurations: Map<string, string>;
  /** assistant.delta events received in the current turn. 0 at
   * assistant.completed means the stream delivered nothing before the
   * final content — the signature of a run that failed before delivery. */
  turnDeltaCount: number;
  /** tool.* events seen in the current turn. */
  turnToolCount: number;
  /** Notes that must survive transcript rebuilds, each anchored to the
   * user message that triggered the run (by user-message ordinal) so the
   * note renders next to the message that caused it — not stacked at the
   * transcript bottom. Re-appended after every rebuild: failed turns and
   * stream-end stall notes are NOT persisted server-side, so without this
   * the rebuild would erase the only visible trace. `error` picks the red
   * (verdict) vs neutral (status) style. Scoped to the current session. */
  persistentNotes: Array<{ text: string; userOrdinal: number | null; error: boolean }>;
  /** Ordinal of the user message that triggered the current run — failure
   * notes anchor to it. Set on run.started; null before any run. */
  activeUserOrdinal: number | null;
  /** The stall note element currently in the transcript (null when none).
   * Removed when real progress arrives; persisted as a neutral note if
   * still showing when the stream ends. */
  stallNote: HTMLElement | null;
  actionNote: HTMLElement | null;
  chips: string[];
  approval: unknown | null;
  slashIndex: number;
  slashQuery: string;
  popupMode: 'slash' | 'file' | null;
  fileResults: FileEntry[];
  fileQuery: string;
  fileIndex: number;
  fileDebounce: ReturnType<typeof setTimeout> | undefined;
  filePostedQuery: string | null;
  mentionStart: number;
  /** Picker insert form: `@<path>` (plain reference) or `@file <path>` (attach). */
  mentionKind: 'ref' | 'attach';
  maxImageBytes: number;
  maxImageDimension: number;
  /** Accepted steers in this session view, oldest first. */
  steerRecords: SteerRecord[];
  steerSeq: number;
  /** Assistant-message sequence counter (increments on every message.started).
   *  Stable across the stream/transcript boundary — message IDs are NOT
   *  (stream msg_* ids differ from stored numeric ids), so anchors use
   *  sequence, never ids. */
  assistantSeq: number;
  /** First assistant-message seq per run — steer rows anchor before it. */
  runAnchorSeq: Map<string, number>;
  /** Active model/provider for the header badge (lock or server default). */
  model: string | null;
  provider: string | null;
  /** Server base URL (drives the header host display). */
  baseUrl: string;
} = {
  connected: false,
  sessionId: null,
  remote: false,
  slashCommands: [],
  syncReport: null,
  steerAvailable: false,
  streaming: false,
  messages: [],
  active: null,
  lineage: null,
  usageByTurn: new Map(),
  toolDurations: new Map(),
  turnDeltaCount: 0,
  turnToolCount: 0,
  persistentNotes: [],
  activeUserOrdinal: null,
  stallNote: null,
  actionNote: null,
  chips: [],
  approval: null,
  slashIndex: 0,
  slashQuery: '',
  popupMode: null,
  fileResults: [],
  fileQuery: '',
  fileIndex: 0,
  fileDebounce: undefined,
  filePostedQuery: null,
  mentionStart: 0,
  mentionKind: 'ref',
  maxImageBytes: 8 * 1024 * 1024,
  maxImageDimension: 4096,
  steerRecords: [],
  steerSeq: 0,
  assistantSeq: 0,
  runAnchorSeq: new Map(),
  model: null,
  provider: null,
  baseUrl: '',
};

/**
 * The catalog the host sent (server-gated: /steer demoted to unsupported
 * when the server lacks run_steer). Falls back to the static catalog until
 * the first state message arrives.
 */
function effectiveCatalog(): SlashCommandDef[] {
  return state.slashCommands.length > 0 ? state.slashCommands : SLASH_COMMANDS;
}

// ── markdown ───────────────────────────────────────────────────────

function renderMarkdown(text: string): string {
  const raw = marked.parse(text, { async: false }) as string;
  return DOMPurify.sanitize(raw);
}

function setContent(el: HTMLElement, text: string): void {
  el.innerHTML = renderMarkdown(text);
  addCopyButtons(el);
  // Keep scroll pinned to bottom while streaming.
  const atBottom = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 60;
  if (atBottom) messagesEl.scrollTop = messagesEl.scrollHeight;
}

/** Copies text to the clipboard (async API with execCommand fallback). */
async function writeClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

function flashCopied(btn: HTMLButtonElement, label: string): void {
  btn.textContent = '✓';
  btn.title = 'Copied';
  setTimeout(() => {
    btn.textContent = '⧉';
    btn.title = label;
  }, 1200);
}

/** Hover-only copy button (class controls placement: msg-copy / thinking-copy). */
function makeCopyButton(title: string, getText: () => string, className = 'msg-copy'): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.className = className;
  btn.textContent = '⧉';
  btn.title = title;
  btn.addEventListener('click', () => {
    void writeClipboard(getText()).then((ok) => {
      if (ok) flashCopied(btn, title);
    });
  });
  return btn;
}

/** Adds a copy button to every code block (idempotent for streaming deltas). */
function addCopyButtons(root: HTMLElement): void {
  for (const pre of Array.from(root.querySelectorAll('pre'))) {
    if (pre.querySelector('.copy-btn')) continue;
    const btn = document.createElement('button');
    btn.className = 'copy-btn';
    btn.textContent = '⧉';
    btn.title = 'Copy code';
    btn.addEventListener('click', () => {
      const code = (pre.querySelector('code')?.textContent ?? pre.textContent ?? '').trimEnd();
      void writeClipboard(code).then((ok) => {
        if (ok) flashCopied(btn, 'Copy code');
      });
    });
    pre.appendChild(btn);
  }
}

// ── message construction ───────────────────────────────────────────

function addUserMessage(text: string, images: string[]): RenderMsg {
  const wrap = document.createElement('div');
  wrap.className = 'msg user';
  if (images.length > 0) {
    const imgs = document.createElement('div');
    imgs.className = 'images';
    for (const url of images) {
      const img = document.createElement('img');
      img.src = url;
      imgs.appendChild(img);
    }
    wrap.appendChild(imgs);
  }
  if (text.trim()) {
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    bubble.textContent = text;
    const row = document.createElement('div');
    row.className = 'bubble-row';
    row.appendChild(bubble);
    row.appendChild(makeCopyButton('Copy message', () => text));
    wrap.appendChild(row);
  }
  messagesEl.appendChild(wrap);
  const msg: RenderMsg = { el: wrap, kind: 'user', tools: new Map() };
  // Ordinal among user messages — failure notes anchor to it so an error
  // renders next to the message that caused it.
  msg.userOrdinal = state.messages.filter((m) => m.kind === 'user').length + 1;
  state.messages.push(msg);
  scrollBottom();
  return msg;
}

function addAssistantMessage(): RenderMsg {
  const wrap = document.createElement('div');
  wrap.className = 'msg assistant';
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.innerHTML = '<span class="meta">…</span>';
  const msg: RenderMsg = {
    el: wrap,
    kind: 'assistant',
    contentEl: bubble,
    content: '',
    tools: new Map(),
  };
  const row = document.createElement('div');
  row.className = 'bubble-row';
  row.appendChild(bubble);
  // Live content read at click time — safe during streaming deltas.
  row.appendChild(makeCopyButton('Copy message', () => msg.content ?? ''));
  wrap.appendChild(row);
  messagesEl.appendChild(wrap);
  state.messages.push(msg);
  scrollBottom();
  return msg;
}

function addToolCard(msg: RenderMsg, toolName: string, preview: string | null, args: Record<string, unknown> | null): ToolCard {
  const key = toolName + ':' + (state.messages.indexOf(msg));
  let card = msg.tools.get(key);
  if (card) return card;
  const el = document.createElement('div');
  el.className = 'tool-card';
  const previewText =
    preview ??
    (args && Object.keys(args).length > 0
      ? Object.entries(args)
          .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
          .join(' · ')
          .slice(0, 300)
      : null);
  el.innerHTML = `<span class="ticon">${toolIcon(toolName)}</span><span class="tname">${escapeHtml(toolName)}</span> <span class="tstatus">… running</span>${
    previewText ? `<pre>${escapeHtml(previewText)}</pre>` : ''
  }<span class="terr" hidden></span>`;
  const outPre = el.querySelector('pre');
  if (outPre) {
    // Sibling of the pre, not a child — progress updates rewrite pre.textContent.
    el.appendChild(makeCopyButton('Copy output', () => outPre.textContent ?? '', 'tool-copy'));
  }
  // Insert tool card above the message row if present.
  const anchor = msg.contentEl ? (msg.contentEl.parentElement ?? msg.contentEl) : null;
  if (anchor) {
    msg.el.insertBefore(el, anchor);
  } else {
    msg.el.appendChild(el);
  }
  card = { el, done: false, key };
  msg.tools.set(key, card);
  scrollBottom();
  return card;
}

/**
 * Set a tool card's status line, preserving an existing duration suffix
 * ("done · 0.4s") — re-called on transcript rebuilds where the duration
 * was recorded live but the DOM was recreated.
 */
function setToolStatus(card: ToolCard, status: string): void {
  const el = card.el.querySelector('.tstatus');
  if (el) el.textContent = status;
}

/** Apply a classified failure to a tool card: red state + error detail. */
function markToolFailed(card: ToolCard, failure: ToolFailure): void {
  card.el.classList.add('failed');
  setToolStatus(card, `failed${failure.suffix}`);
  card.done = true;
  const terr = card.el.querySelector('.terr') as HTMLElement | null;
  if (terr && failure.detail) {
    terr.textContent = failure.detail;
    terr.hidden = false;
  }
}

function ensureThinking(msg: RenderMsg): HTMLElement {
  if (msg.thinkingEl) return msg.thinkingEl;
  const el = document.createElement('details');
  el.className = 'thinking';
  el.innerHTML = '<summary>thinking…</summary><div class="body"></div>';
  const body = el.querySelector('.body') as HTMLElement;
  el.appendChild(makeCopyButton('Copy thinking', () => body.textContent ?? '', 'thinking-copy'));
  // Insert above the message row (the bubble sits inside .bubble-row).
  msg.el.insertBefore(el, msg.contentEl?.parentElement ?? null);
  msg.thinkingEl = el;
  return el;
}

function addNote(text: string, error = false): void {
  const el = document.createElement('div');
  el.className = error ? 'error-note' : 'info-note';
  el.textContent = text;
  messagesEl.appendChild(el);
  state.messages.push({ el, kind: error ? 'error' : 'note', tools: new Map() });
  scrollBottom();
}

/**
 * Note that survives transcript rebuilds, anchored to the user message
 * that triggered the run so it renders directly under that message
 * instead of at the transcript bottom. The host re-posts the full message
 * list after every run (refreshSessionAfterRun) and renderMessages rebuilds
 * the DOM from it; failed turns and stream-end stall notes are NOT
 * persisted server-side, so a plain addNote() would be wiped a moment
 * after appearing. renderMessages re-appends the notes recorded here after
 * each rebuild, re-anchoring each to its user message by ordinal. Scoped
 * to the current session (cleared on session switch). When no anchor
 * ordinal is known (e.g. failure before message.started), falls back to
 * the transcript bottom.
 */
function addPersistentNote(text: string, error: boolean, userOrdinal?: number | null): void {
  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (!trimmed) return;
  const ordinal = userOrdinal ?? state.activeUserOrdinal ?? null;
  state.persistentNotes.push({ text: trimmed, userOrdinal: ordinal, error });
  insertNoteElement(trimmed, error, ordinal);
}

/** Red persistent note for a run-level failure. */
function addPersistentErrorNote(text: string, userOrdinal?: number | null): void {
  addPersistentNote(text, true, userOrdinal);
}

/** Create a note element and insert it after the user message with the
 *  given ordinal (or append at the bottom when the anchor is unknown). */
function insertNoteElement(text: string, error: boolean, userOrdinal: number | null): HTMLElement {
  const el = document.createElement('div');
  el.className = error ? 'error-note' : 'info-note';
  el.textContent = text;
  if (userOrdinal !== null) {
    const anchor = state.messages.find((m) => m.kind === 'user' && m.userOrdinal === userOrdinal);
    if (anchor) {
      anchor.el.after(el);
      state.messages.push({ el, kind: error ? 'error' : 'note', tools: new Map() });
      scrollBottom();
      return el;
    }
  }
  messagesEl.appendChild(el);
  state.messages.push({ el, kind: error ? 'error' : 'note', tools: new Map() });
  scrollBottom();
  return el;
}

/**
 * Transient stall indicator. The host posts `stream:stalled` when no
 * events have arrived for a while (a slow provider or a long retry chain —
 * the plugin cannot tell which, and the note must not guess). Replaces any
 * prior stall note and is removed by clearStallNote() when real progress
 * resumes. It is a neutral status note — a stall is a status, not a
 * verdict. A genuinely dropped gateway surfaces via the stream-end path
 * (stream:ended with an error), not this note. If the stream ends while a
 * stall note is still showing, stream:ended persists it as a neutral,
 * copyable note so the text survives the transcript rebuild instead of
 * vanishing.
 */
function showStallNote(): void {
  clearStallNote();
  const el = document.createElement('div');
  el.className = 'info-note';
  el.textContent = 'Still working…';
  messagesEl.appendChild(el);
  state.stallNote = el;
  scrollBottom();
}

/** A one-button ask from the host. Rendered as a neutral note with a button,
 *  not a modal: it is an offer to unblock a session, not a verdict, and it must
 *  not trap the panel. The button disables itself on click so a double-click
 *  cannot send two acknowledgements. */
function showActionNote(msg: { id: string; text: string; label: string }): void {
  clearActionNote();
  const el = document.createElement('div');
  el.className = 'info-note action-note';
  const text = document.createElement('span');
  text.textContent = msg.text;
  const btn = document.createElement('button');
  btn.className = 'action-btn';
  btn.textContent = msg.label;
  btn.addEventListener('click', () => {
    btn.disabled = true;
    btn.textContent = 'Sent…';
    post({ type: 'actionClick', id: msg.id });
  });
  el.appendChild(text);
  el.appendChild(btn);
  messagesEl.appendChild(el);
  state.actionNote = el;
  scrollBottom();
}

function clearActionNote(): void {
  if (!state.actionNote) return;
  state.actionNote.remove();
  state.actionNote = null;
}

function clearStallNote(): void {
  if (!state.stallNote) return;
  state.stallNote.remove();
  state.stallNote = null;
}

/** Events that end the run — no further progress will arrive. A stall note
 * still showing at one of these must stay up so stream:ended can persist
 * it; only real progress (deltas, tool activity, message starts) clears it. */
function isTerminalStreamEvent(ev: StreamEvent): boolean {
  return (
    ev.type === 'done' ||
    ev.type === 'run.interrupted' ||
    ev.type === 'run.completed' ||
    ev.type === 'run.failed' ||
    ev.type === 'run.cancelled' ||
    ev.type === 'error'
  );
}

/** Last rendered assistant message, or null. */
function lastAssistant(): RenderMsg | null {
  for (let i = state.messages.length - 1; i >= 0; i--) {
    if (state.messages[i].kind === 'assistant') return state.messages[i];
  }
  return null;
}

/** Compact token count: 1234 → "1.2k", 1234567 → "1.2M", 152000 → "152k" (no trailing .0). Mirrors sessionFormat.ts. */
function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  return `${n}`;
}

// ── tool cards: icons, duration, failure classification ─────────────

/** TUI-style gutter icon per tool name. Unknown tools get a gear. */
const TOOL_ICONS: Record<string, string> = {
  terminal: '💻',
  search_files: '🔎',
  read_file: '📄',
  write_file: '✏️',
  patch: '🔧',
  web_search: '🌐',
  web_extract: '🧾',
  browser_exec: '🧭',
  execute_code: '🐍',
  skill_view: '📚',
  memory: '🧠',
  delegate_task: '🤝',
  vision_analyze: '👁️',
};

function toolIcon(toolName: string): string {
  return TOOL_ICONS[toolName] ?? '⚙️';
}

/** Wall-clock duration as the TUI renders it: "0.4s", "1.2s", "1m 02s". */
function fmtDuration(ms: number): string {
  if (ms < 1000) {
    const tenths = Math.round(ms / 100);
    return tenths >= 10 ? '1s' : `0.${tenths}s`;
  }
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
}

/** Mirror of the server's _trim_error (agent/display.py): collapse long
 * absolute paths to their filename, cap at 48 chars. */
function trimToolError(msg: string): string {
  let m = msg.trim();
  if (m.includes('File not found:')) {
    const tail = m.split('File not found:')[1]?.trim() ?? '';
    if (tail.includes('/')) m = `File not found: ${tail.split('/').pop()}`;
  }
  if (m.length > 48) m = m.slice(0, 45) + '...';
  return m;
}

export interface ToolFailure {
  failed: boolean;
  /** Short informational tag like "[exit 2]" or "[File not found: foo.py]". */
  suffix: string;
  /** Trimmed error text for the card's error line. */
  detail: string;
}

/**
 * Client-side mirror of the server's _detect_tool_failure
 * (agent/display.py:1335). The session-chat stream drops the is_error flag,
 * so the webview re-classifies from the stored tool result (role:"tool"
 * message content) after the run — same rules, same verdicts the TUI shows.
 */
export function classifyToolFailure(toolName: string, result: string | null | undefined): ToolFailure {
  const none: ToolFailure = { failed: false, suffix: '', detail: '' };
  if (!result) return none;
  let data: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(result);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed as Record<string, unknown>;
  } catch {
    /* not JSON — fall through to string heuristics */
  }

  // Terminal: non-zero exit code is the canonical failure signal.
  if (toolName === 'terminal' && data) {
    const exitCode = data.exit_code;
    if (typeof exitCode === 'number' && exitCode !== 0) {
      const err = typeof data.error === 'string' ? data.error : '';
      return err
        ? { failed: true, suffix: ` [${trimToolError(err)}]`, detail: err }
        : { failed: true, suffix: ` [exit ${exitCode}]`, detail: `exit ${exitCode}` };
    }
    return none;
  }

  // Memory: distinguish "store full" from real errors.
  if (toolName === 'memory' && data) {
    if (data.success === false && typeof data.error === 'string' && data.error.includes('exceed the limit')) {
      return { failed: true, suffix: ' [full]', detail: data.error };
    }
  }

  // Structured error in JSON result (any tool that surfaces {"error": ...}).
  if (data) {
    const err = data.error ?? data.message;
    if (err && (data.success === false || 'error' in data)) {
      const text = String(err);
      return { failed: true, suffix: ` [${trimToolError(text)}]`, detail: text };
    }
  }

  // Generic heuristic for non-terminal tools.
  const lower = result.slice(0, 500).toLowerCase();
  if (lower.includes('"error"') || lower.includes('"failed"') || result.startsWith('Error')) {
    return { failed: true, suffix: ' [error]', detail: result.slice(0, 120) };
  }
  return none;
}

/**
 * Per-turn usage line under the last assistant message, fed by
 * run.completed.usage. Rendered as a muted one-liner; the full breakdown
 * (incl. cache/reasoning when the session summary has it) lives in the
 * status-bar tooltip via the session totals.
 */
function appendUsageLine(msg: RenderMsg, usage: { input_tokens: number; output_tokens: number; total_tokens: number }): void {
  const line = document.createElement('div');
  line.className = 'usage-line';
  line.title = `${usage.input_tokens} in · ${usage.output_tokens} out · ${usage.total_tokens} total`;
  line.textContent = `↑${fmtTokens(usage.input_tokens)} in · ↓${fmtTokens(usage.output_tokens)} out · ${fmtTokens(usage.total_tokens)} total`;
  msg.el.appendChild(line);
  scrollBottom();
}

/** Session-lineage notice (compression / fork) — pinned above the transcript. */
function addLineageNote(text: string): void {
  state.lineage = text;
  renderLineageNote();
}

function renderLineageNote(): void {
  const existing = messagesEl.querySelector(':scope > .lineage-note');
  existing?.remove();
  const prior = state.messages.findIndex((m) => m.el.classList.contains('lineage-note'));
  if (prior >= 0) state.messages.splice(prior, 1);
  if (!state.lineage) return;
  const el = document.createElement('div');
  el.className = 'lineage-note';
  el.textContent = state.lineage;
  const spacer = messagesEl.querySelector(':scope > .spacer');
  if (spacer) spacer.after(el);
  else messagesEl.prepend(el);
  state.messages.push({ el, kind: 'note', tools: new Map() });
}

/**
 * Persistent steer records — re-rendered after every transcript rebuild so
 * the "✎ steer:" rows never vanish (idempotent per record id). Each row is
 * anchored before its run's first assistant message: the steer happened
 * before that response, and the placement must survive the rebuild.
 */
function steerRowText(rec: SteerRecord): string {
  const d = new Date(rec.ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `✎ steer ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())} — ${rec.note} — ${rec.status}`;
}

function renderSteerRecords(): void {
  // Status flips (accepted → delivered) update existing rows in place.
  for (const el of Array.from(messagesEl.querySelectorAll('.steer-note'))) {
    const rec = state.steerRecords.find((r) => r.id === Number(el.getAttribute('data-id')));
    if (rec) el.textContent = steerRowText(rec);
  }
  for (const rec of state.steerRecords) {
    if (messagesEl.querySelector(`.steer-note[data-id="${rec.id}"]`)) continue;
    const el = document.createElement('div');
    el.className = 'steer-note';
    el.dataset.id = String(rec.id);
    el.textContent = steerRowText(rec);
    // Anchor before the run's first assistant message (by sequence — ids
    // differ between the stream and the stored transcript). Falls back to
    // the bottom during live streaming (anchor element not in the DOM yet)
    // and for streams without a tracked seq — never a crash.
    const anchor = messagesEl.querySelector(`[data-msg-seq="${rec.anchorSeq}"]`);
    if (anchor) {
      messagesEl.insertBefore(el, anchor);
    } else {
      messagesEl.appendChild(el);
    }
  }
}

function scrollBottom(): void {
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}

// ── rendering from stored messages ─────────────────────────────────

function renderMessages(messages: ChatMessage[], sessionId?: string | null): void {
  const atBottom = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 60;
  const prevTop = messagesEl.scrollTop;
  const prevHeight = messagesEl.scrollHeight;
  // Failure notes are scoped to the session they occurred in — a different
  // session's transcript must not inherit them. Steer records are likewise
  // client-side view state for the current session.
  if (sessionId && sessionId !== state.sessionId) {
    state.persistentNotes = [];
    state.steerRecords = [];
    state.assistantSeq = 0;
    state.runAnchorSeq.clear();
  }
  messagesEl.innerHTML = '';
  state.messages = [];
  state.active = null;
  state.stallNote = null; // DOM wiped — the element reference is stale.
  const spacer = document.createElement('div');
  spacer.style.flex = '1';
  messagesEl.appendChild(spacer);

  // Collect tool results for failure classification: role:"tool" messages
  // carry the result content and a tool_call_id linking back to the
  // assistant's tool_calls entry. Results follow their assistant message in
  // the transcript, so a positional queue covers id-less fixtures.
  const toolResultById = new Map<string, string | null>();
  const toolResultsInOrder: (string | null)[] = [];
  for (const m of messages) {
    if (m.role === 'tool') {
      if (m.tool_call_id) toolResultById.set(m.tool_call_id, m.content);
      toolResultsInOrder.push(m.content);
    }
  }
  let toolResultCursor = 0;

  let assistantOrdinal = 0;
  for (const m of messages) {
    if (m.role === 'user') {
      const content = m.content ?? '';
      const images = [...extractImages(content), ...extractMarkdownImages(content)].slice(0, 4);
      const text = stripImageTokens(content);
      const msg = addUserMessage(text, images);
      if (m.id !== undefined && m.id !== null) msg.el.dataset.msgId = String(m.id);
      const bubble = msg.el.querySelector('.bubble');
      if (bubble) bubble.textContent = text;
    } else if (m.role === 'assistant') {
      const msg = addAssistantMessage();
      // Stamp the assistant ordinal so steer rows can anchor by sequence.
      // Ordinals count from 1 per render — the transcript's assistant
      // messages appear in the same order the stream started them, and ids
      // differ between the two, so seq (not id) is the stable anchor.
      assistantOrdinal += 1;
      msg.el.dataset.msgSeq = String(assistantOrdinal);
      msg.content = m.content ?? '';
      if (msg.content) setContent(msg.contentEl!, msg.content);
      else msg.contentEl!.textContent = '…';
      if (m.reasoning || m.reasoning_content) {
        const t = ensureThinking(msg);
        t.querySelector('.body')!.textContent = m.reasoning_content ?? m.reasoning ?? '';
      }
      if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
        for (const tc of m.tool_calls as Array<{
          id?: string;
          call_id?: string;
          name?: string;
          function?: { name?: string; arguments?: string };
        }>) {
          const name = tc.name ?? tc.function?.name ?? 'tool';
          let argsPreview: string | null = null;
          try {
            const args = JSON.parse(tc.function?.arguments ?? '{}');
            argsPreview = Object.entries(args)
              .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
              .join(' · ')
              .slice(0, 300);
          } catch {
            argsPreview = tc.function?.arguments?.slice(0, 300) ?? null;
          }
          const card = addToolCard(msg, name, argsPreview, null);
          // Match the tool result to this call: by call id when present,
          // else the next tool result in transcript order.
          const callId = tc.id ?? tc.call_id ?? null;
          const result =
            (callId !== null && toolResultById.has(callId) ? toolResultById.get(callId) : undefined) ??
            toolResultsInOrder[toolResultCursor++] ??
            null;
          const failure = classifyToolFailure(name, result);
          if (failure.failed) {
            markToolFailed(card, failure);
          } else {
            setToolStatus(card, `done${state.toolDurations.get(card.key) ?? ''}`);
            card.done = true;
          }
        }
      }
    }
  }
  // Keep the live counter in sync with the rendered transcript: the next
  // streamed message continues the sequence (message.started increments it
  // from here).
  state.assistantSeq = assistantOrdinal;
  // Re-attach per-turn usage lines recorded during streaming. The host
  // re-posts the full transcript after every run (refreshSessionAfterRun),
  // which rebuilds this list from stored messages — the lines appended
  // live by appendUsageLine would otherwise be wiped.
  for (const [idx, usage] of state.usageByTurn) {
    const msg = state.messages[idx];
    if (msg && msg.kind === 'assistant' && !msg.el.querySelector('.usage-line')) {
      appendUsageLine(msg, usage);
    }
  }
  // Re-attach persistent notes (run failures + stream-end stalls). The
  // server does not persist these, so the rebuild above would otherwise
  // erase the only trace (notes appended live during streaming live inside
  // messagesEl). Re-anchor each to its user message by ordinal so the note
  // stays under the message that caused it.
  for (const note of state.persistentNotes) {
    insertNoteElement(note.text, note.error, note.userOrdinal);
  }
  // Re-attach steer records — the server does not persist steers either.
  renderSteerRecords();
  if (atBottom) {
    scrollBottom();
  } else if (prevHeight > 0) {
    // Keep the reading position anchored — new content appended below
    // pushes the scroll range down by the height delta.
    messagesEl.scrollTop = prevTop + (messagesEl.scrollHeight - prevHeight);
  }
  renderLineageNote();
}

function extractImages(content: string | null): string[] {
  if (!content) return [];
  const out: string[] = [];
  const re = /data:image\/[a-zA-Z+]+;base64,[A-Za-z0-9+/=]+/g;
  for (const m of content.matchAll(re)) {
    if (m[0].length > 100) out.push(m[0]);
  }
  return out.slice(0, 4);
}

/**
 * Enriched file-mode image tokens — "![Image](<webview uri>)" — produced
 * host-side by enrichImageRefs from stored "[Image pasted: …]" references.
 * The webview can load those URIs (localResourceRoots + CSP img-src), so
 * they render as thumbnails exactly like inline data URLs.
 */
const MARKDOWN_IMG_RE = /!\[Image\]\(([^)]+)\)/g;

function extractMarkdownImages(content: string): string[] {
  const out: string[] = [];
  for (const m of content.matchAll(MARKDOWN_IMG_RE)) out.push(m[1]);
  return out.slice(0, 4);
}

/** Strip image tokens (markdown image refs + base64 data URLs) from the text
 * shown in the bubble — the image itself renders as a thumbnail, never as
 * raw mime text in the message body. */
function stripImageTokens(content: string): string {
  return content
    .replace(MARKDOWN_IMG_RE, '')
    .replace(/data:image\/[a-zA-Z+]+;base64,[A-Za-z0-9+/=]+/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Compact server identity for the header badge: hostname:port. */
function serverHost(url: string): string {
  try {
    const u = new URL(url);
    return u.hostname.toLowerCase() + (u.port ? `:${u.port}` : '');
  } catch {
    return url;
  }
}

/** Render the header badge: ● Hermes (host) · provider · model. */
function renderConn(): void {
  if (state.connected) {
    const host = state.baseUrl ? serverHost(state.baseUrl) : '';
    let label = host ? `● Hermes (${host})` : '● Hermes';
    if (state.model) {
      label += state.provider ? ` · ${state.provider} · ${state.model}` : ` · ${state.model}`;
    }
    connEl.textContent = label;
    connEl.style.color = 'var(--vsh-accent)';
    connEl.title = state.baseUrl;
  } else {
    connEl.textContent = `○ offline (${state.baseUrl})`;
    connEl.style.color = 'var(--vsh-error)';
    connEl.title = state.baseUrl;
  }
}

// ── sync banner ────────────────────────────────────────────────────

function renderSyncBanner(report: SyncReport | null): void {
  syncBanner.classList.remove('show', 'ok', 'warn');
  syncBanner.innerHTML = '';
  if (!report) return;

  const msg = document.createElement('div');
  msg.className = 'msg';
  const btn = document.createElement('button');
  btn.textContent = 'Re-check';
  btn.onclick = () => post({ type: 'checkSync' });

  if (report.status === 'ok' || report.status === 'ahead' || report.status === 'untested') {
    // Versions only when all is well — no scope-ambiguous claim like
    // "all features available" (that could read as a claim about every
    // Hermes feature). Explanatory text appears only in the other states.
    let text = `✓ VSHermes ${report.pluginVersion} · Hermes ${report.hermesVersion ?? '?'}`;
    if (report.status === 'untested') {
      text += ` (below the verified minimum ${report.pluginMinVersion})`;
    }
    msg.textContent = text;
    syncBanner.classList.add('show', 'ok');
  } else if (report.status === 'unknown') {
    msg.textContent = '? ' + (report.messages[0] ?? 'Could not reach Hermes for a check.');
    syncBanner.classList.add('show', 'warn');
  } else {
    msg.textContent = '⚠ ' + (report.messages[0] ?? 'Some VSHermes features are unavailable.');
    syncBanner.classList.add('show', 'warn');
  }
  syncBanner.appendChild(msg);
  syncBanner.appendChild(btn);
}

// ── streaming events ───────────────────────────────────────────────

function onStreamEvent(ev: StreamEvent): void {
  // Real progress drops a previously shown stall note; terminal events
  // leave it up so stream:ended can persist it (see showStallNote).
  // Any event — progress or the terminal one — settles the status. A run that
  // has finished is not "still working", so the note goes with the last event.
  clearStallNote();
  switch (ev.type) {
    case 'run.started':
      state.streaming = true;
      state.turnDeltaCount = 0;
      state.turnToolCount = 0;
      // The run was triggered by the last user message in the transcript —
      // failure notes anchor to it.
      const lastUser = [...state.messages].reverse().find((m) => m.kind === 'user');
      state.activeUserOrdinal = lastUser?.userOrdinal ?? null;
      updateRunUi();
      break;
    case 'message.started':
      state.turnDeltaCount = 0;
      state.turnToolCount = 0;
      state.active = addAssistantMessage();
      // Sequence anchor: every assistant message gets a stable ordinal
      // (stream and transcript count in the same order). Steer rows anchor
      // to the run's first message seq — message IDs are NOT stable across
      // the stream/transcript boundary, so never anchor on ids.
      state.assistantSeq += 1;
      state.active.el.dataset.msgSeq = String(state.assistantSeq);
      if (ev.run_id && !state.runAnchorSeq.has(ev.run_id)) {
        state.runAnchorSeq.set(ev.run_id, state.assistantSeq);
      }
      break;
    case 'assistant.delta': {
      state.turnDeltaCount += 1;
      if (!state.active) state.active = addAssistantMessage();
      state.active.content = (state.active.content ?? '') + ev.delta;
      setContent(state.active.contentEl!, state.active.content);
      break;
    }
    case 'tool.started': {
      state.turnToolCount += 1;
      if (!state.active) state.active = addAssistantMessage();
      const card = addToolCard(state.active, ev.tool_name, ev.preview, ev.args ?? null);
      card.startedAt = Date.now();
      setToolStatus(card, 'running…');
      break;
    }
    case 'tool.progress': {
      if (!state.active) break;
      if (ev.tool_name === '_thinking') {
        const t = ensureThinking(state.active);
        const body = t.querySelector('.body')!;
        body.textContent = (body.textContent ?? '') + ev.delta;
        scrollBottom();
      } else {
        const card = addToolCard(state.active, ev.tool_name, null, null);
        const pre = card.el.querySelector('pre');
        if (pre) {
          pre.textContent = (pre.textContent ?? '') + ev.delta;
          pre.scrollTop = pre.scrollHeight;
        }
      }
      break;
    }
    case 'tool.completed': {
      if (!state.active) break;
      const card = addToolCard(state.active, ev.tool_name, null, null);
      const dur =
        card.startedAt !== undefined && card.startedAt > 0
          ? ` · ${fmtDuration(Date.now() - card.startedAt)}`
          : '';
      state.toolDurations.set(card.key, dur);
      setToolStatus(card, `done${dur}`);
      card.done = true;
      break;
    }
    case 'tool.failed': {
      if (!state.active) break;
      const card = addToolCard(state.active, ev.tool_name, ev.preview ?? null, ev.args ?? null);
      const failure = classifyToolFailure(ev.tool_name, (ev as { error?: string }).error ?? null);
      markToolFailed(card, failure);
      break;
    }
    case 'assistant.completed': {
      // Non-retryable client failures (bad/delisted model ids, provider
      // 400s, stale client configs) arrive as a NORMAL completed turn: the
      // server returns the error text as the final content with ZERO
      // deltas streamed — no `error` / `run.failed` event is emitted, so
      // the failure is otherwise invisible. A successful turn always
      // streams deltas or tool events first, so "content with nothing
      // delivered" is the failure signature. Surface it as a persistent
      // red note, like the `error` / `run.failed` cases below.
      const deliveredNothing =
        !ev.interrupted &&
        state.turnDeltaCount === 0 &&
        state.turnToolCount === 0 &&
        typeof ev.content === 'string' &&
        ev.content.trim() !== '';
      if (deliveredNothing) {
        // Drop the empty bubble message.started created — the turn never
        // produced output, only an error. The note is the failure signal.
        if (state.active) {
          const idx = state.messages.indexOf(state.active);
          if (idx >= 0) state.messages.splice(idx, 1);
          state.active.el.remove();
          state.active = null;
        }
        addPersistentErrorNote(ev.content);
        break;
      }
      if (state.active) {
        state.active.content = ev.content;
        setContent(state.active.contentEl!, ev.content);
        if (ev.interrupted) {
          addNote('(interrupted)', false);
        }
      }
      break;
    }
    case 'run.completed':
      if (ev.usage && (ev.usage.input_tokens > 0 || ev.usage.output_tokens > 0)) {
        const target = state.active ?? lastAssistant();
        if (target) {
          appendUsageLine(target, ev.usage);
          // Remember the usage for this message so the post-run transcript
          // rebuild (host re-posts 'messages' after every run) re-attaches
          // the line instead of erasing it.
          const idx = state.messages.indexOf(target);
          if (idx >= 0) state.usageByTurn.set(idx, ev.usage);
        }
      }
      dismissStaleApproval();
      break;
    case 'run.interrupted':
      // The gateway shut down mid-turn: the turn is over, so the panel must go
      // back to Send and any permission card it was waiting on is dead.
      state.streaming = false;
      updateRunUi();
      dismissStaleApproval();
      break;
    case 'done':
      state.streaming = false;
      updateRunUi();
      dismissStaleApproval();
      // Steers accepted during the run are now delivered — the run that
      // received them has completed. (We do not claim the model acted on
      // them; 'delivered' means they were in the context the run used.)
      if (state.steerRecords.some((r) => r.status === 'accepted')) {
        for (const r of state.steerRecords) r.status = 'delivered';
        renderSteerRecords();
      }
      break;
    // Server-side failures. The session chat stream sends these as
    // well-formed events inside a 200 stream (then `done`), so the
    // transport never errors and the old code dropped them silently —
    // the run failed with nothing shown. Surface them like the TUI does.
    case 'error':
      state.streaming = false;
      updateRunUi();
      addPersistentErrorNote(ev.message || 'The run failed.');
      dismissStaleApproval();
      break;
    case 'run.failed':
      state.streaming = false;
      updateRunUi();
      addPersistentErrorNote(ev.error || 'The run failed.');
      dismissStaleApproval();
      break;
    case 'run.cancelled':
      state.streaming = false;
      updateRunUi();
      addNote('The run was cancelled.', false);
      dismissStaleApproval();
      break;
    case 'approval.request':
      state.approval = ev;
      showApproval(ev);
      break;
    // Only approval.request opens the dialog — a response event
    // (approval.responded) must not re-show it with the response payload.
  }
}

function updateRunUi(): void {
  // The send button doubles as Stop while streaming — it must stay clickable,
  // so it is never disabled here (the click handler routes to stop/send).
  sendBtn.textContent = state.streaming ? '■' : '➤';
  sendBtn.title = state.streaming ? 'Stop' : 'Send';
  // Steer is only meaningful while a run is live AND the server supports it.
  steerBtn.style.display = state.streaming && state.steerAvailable ? '' : 'none';
}

// ── approval dialog ────────────────────────────────────────────────

function showApproval(ev: unknown): void {
  const raw = ev as Record<string, unknown>;
  const cmd =
    (typeof raw.command === 'string' && raw.command) ||
    (typeof raw.preview === 'string' && raw.preview) ||
    (typeof raw.tool_name === 'string' && `${raw.tool_name} ${JSON.stringify(raw.args ?? '')}`) ||
    JSON.stringify(raw, null, 2).slice(0, 1000);
  approvalCmd.textContent = cmd;
  approvalEl.classList.add('show');
}

function hideApproval(): void {
  approvalEl.classList.remove('show');
  state.approval = null;
}

/** The run ended (or its stream closed) while an approval was still pending.
 * Server-side the deadline may have expired or the run was aborted — either
 * way the pending approval can no longer be answered, so close the dialog
 * instead of leaving it stuck (clicking it would fail against a dead run). */
function dismissStaleApproval(): void {
  if (!state.approval) return;
  hideApproval();
  addNote('The run ended — the pending approval is no longer active.');
}

approvalEl.querySelectorAll('button[data-d]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const decision = (btn as HTMLButtonElement).dataset.d as ApprovalDecision;
    post({ type: 'approve', decision });
    hideApproval();
  });
});

// ── images ─────────────────────────────────────────────────────────

async function addImageFile(file: File): Promise<void> {
  try {
    const url = await fileToDataUrl(file, state.maxImageBytes, state.maxImageDimension);
    state.chips.push(url);
    renderChips();
  } catch {
    addNote('Could not read pasted image.', true);
  }
}

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

/**
 * Downscale pasted images that exceed the configured byte or dimension
 * limits (screenshots are routinely >8MB; vision APIs reject oversized
 * payloads). Within limits the original bytes pass through untouched.
 */
async function fileToDataUrl(file: File, maxBytes: number, maxDim: number): Promise<string> {
  try {
    const bmp = await createImageBitmap(file);
    const longest = Math.max(bmp.width, bmp.height);
    if (file.size <= maxBytes && longest <= maxDim) {
      bmp.close();
      return await readAsDataUrl(file);
    }
    const scale = Math.min(1, maxDim / longest);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bmp.width * scale));
    canvas.height = Math.max(1, Math.round(bmp.height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      bmp.close();
      return await readAsDataUrl(file);
    }
    ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    bmp.close();
    const mime = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
    return canvas.toDataURL(mime, 0.85);
  } catch {
    return await readAsDataUrl(file);
  }
}

function renderChips(): void {
  chipsEl.innerHTML = '';
  state.chips.forEach((url, i) => {
    const chip = document.createElement('div');
    chip.className = 'chip';
    const img = document.createElement('img');
    img.src = url;
    const x = document.createElement('button');
    x.className = 'x';
    x.textContent = '✕';
    x.onclick = () => {
      state.chips.splice(i, 1);
      renderChips();
    };
    chip.appendChild(img);
    chip.appendChild(x);
    chipsEl.appendChild(chip);
  });
}

// ── slash + @file picker ───────────────────────────────────────────

function popupVisible(): boolean {
  return slashPopup.classList.contains('show');
}

function updatePopup(): void {
  const text = inputEl.value;
  const lineStart = text.lastIndexOf('\n') + 1;
  const line = text.slice(lineStart);
  const sm = /^\/([a-zA-Z0-9_-]*)$/.exec(line);
  if (sm) {
    state.popupMode = 'slash';
    renderSlashItems(sm[1]);
    return;
  }
  // The last '@' anywhere on the current line triggers the file picker —
  // the mention must be the final token on the line, so typing prose after
  // it dismisses the popup naturally. `@file ` selects the ATTACH form
  // (copied into attachments on send); a bare `@` selects the reference
  // form (never copied).
  const fm = /@(file\s+)?(\S*)$/.exec(line);
  if (fm) {
    state.popupMode = 'file';
    state.mentionStart = lineStart + fm.index;
    state.mentionKind = fm[1] ? 'attach' : 'ref';
    renderFileItems(fm[2]);
    return;
  }
  hideSlashPopup();
}

function hideSlashPopup(): void {
  slashPopup.classList.remove('show');
  state.popupMode = null;
  clearTimeout(state.fileDebounce);
  state.fileDebounce = undefined;
}

function renderSlashItems(query: string): void {
  state.slashQuery = query;
  // The picker only offers commands that actually do something — TUI-only
  // entries stay in the catalog as blocked/reference, but are never shown
  // as pickable (they would just produce a "TUI-only" note on click).
  const items = filterSlash(query, 8, effectiveCatalog()).filter((c) => c.kind === 'action');
  state.slashIndex = Math.min(state.slashIndex, Math.max(items.length - 1, 0));
  slashPopup.innerHTML = '';
  items.forEach((c, i) => {
    const el = document.createElement('div');
    el.className = 'slash-item' + (i === state.slashIndex ? ' selected' : '');
    el.innerHTML = `<span class="sname">/${escapeHtml(c.name)}</span><span class="ssum">${escapeHtml(c.summary)}</span><span class="skind">${c.kind}</span>`;
    el.onclick = () => selectSlash(c);
    slashPopup.appendChild(el);
  });
  slashPopup.classList.add('show');
}

function renderFileItems(query: string): void {
  state.fileQuery = query;
  // Debounced host query — the webview has no file access.
  if (query !== state.filePostedQuery) {
    state.filePostedQuery = query;
    clearTimeout(state.fileDebounce);
    state.fileDebounce = setTimeout(() => post({ type: 'fileQuery', query }), 250);
  }
  const items = filteredFiles();
  state.fileIndex = Math.min(state.fileIndex, Math.max(items.length - 1, 0));
  slashPopup.innerHTML = '';
  if (items.length === 0) {
    const el = document.createElement('div');
    el.className = 'slash-item';
    el.innerHTML = `<span class="sname">${state.mentionKind === 'attach' ? '@file' : '@'}</span><span class="ssum">no matching files</span><span class="skind">file</span>`;
    slashPopup.appendChild(el);
  }
  items.forEach((f, i) => {
    const el = document.createElement('div');
    el.className = 'slash-item' + (i === state.fileIndex ? ' selected' : '');
    const label = state.mentionKind === 'attach' ? `@file ${f.rel}` : `@${f.rel}`;
    el.innerHTML = `<span class="sname">${escapeHtml(label)}</span><span class="skind">file</span>`;
    el.onclick = () => selectFile(f.abs);
    slashPopup.appendChild(el);
  });
  const browse = document.createElement('div');
  browse.className = 'slash-item';
  browse.innerHTML = `<span class="sname">Browse…</span><span class="ssum">any file or folder on this machine</span>`;
  browse.onclick = () => {
    hideSlashPopup();
    post({ type: 'browse' });
  };
  slashPopup.appendChild(browse);
  slashPopup.classList.add('show');
}

function filteredFiles(): FileEntry[] {
  const q = state.fileQuery.toLowerCase();
  return state.fileResults.filter((f) => f.rel.toLowerCase().includes(q));
}

function selectFile(absPath: string): void {
  hideSlashPopup();
  const prefix = state.mentionKind === 'attach' ? '@file ' : '@';
  inputEl.value = inputEl.value.slice(0, state.mentionStart) + `${prefix}${absPath}`;
  resizeInput();
  inputEl.focus();
}

/** Insert attach tokens at the end of the input, each on its own line
 *  (paperclip picker, drag & drop, palette command). */
function appendTokens(tokens: string[]): void {
  hideSlashPopup();
  for (const t of tokens) {
    if (inputEl.value && !inputEl.value.endsWith('\n')) inputEl.value += '\n';
    inputEl.value += t;
  }
  resizeInput();
  inputEl.focus();
}

/** Keep the textarea height in step with its content (input events only fire
 *  on typing — programmatic value changes need an explicit call). */
function resizeInput(): void {
  inputEl.style.height = 'auto';
  inputEl.style.height = Math.min(inputEl.scrollHeight, 180) + 'px';
}

function selectSlash(c: SlashCommandDef): void {
  hideSlashPopup();
  const lineStart = inputEl.value.lastIndexOf('\n') + 1;
  inputEl.value = inputEl.value.slice(0, lineStart);
  switch (c.kind) {
    case 'action':
      runSlashAction(c);
      break;
    case 'unsupported':
      addNote(
        `/${c.name} is only available in the Hermes TUI — not through the API server. Nothing was sent.`,
        true,
      );
      break;
  }
  inputEl.focus();
}

function runSlashAction(c: SlashCommandDef): void {
  switch (c.handler) {
    case 'new-session':
    case 'clear-session':
      post({ type: 'newSession' });
      break;
    case 'choose-model':
      post({ type: 'chooseModel' });
      break;
    case 'stop':
      post({ type: 'stop' });
      break;
    case 'history':
      post({ type: 'focusHistory' });
      break;
    case 'skills':
      post({ type: 'skills' });
      break;
    case 'fork':
      post({ type: 'forkSession' });
      break;
    case 'set-title':
      // Keep the typed "/title " so the user can enter the session name,
      // then Enter posts setTitle with the args (see keydown handler).
      inputEl.value += '/title ';
      break;
    case 'steer':
      // Same pattern as /title: "/steer " stays in the input so the note
      // can be typed, then Enter posts steer with the args.
      inputEl.value += '/steer ';
      break;
    case 'status':
      post({ type: 'showStatus' });
      break;
    case 'help':
      addNote(
        'VSHermes commands:\n' +
          state.slashCommands.map((x) => `/${x.name} — ${x.summary}`).join('\n'),
      );
      break;
  }
}

// ── send ───────────────────────────────────────────────────────────

async function sendNow(textOverride?: string): Promise<void> {
  const text = textOverride ?? inputEl.value;
  if (!text.trim() && state.chips.length === 0) return;
  if (state.streaming) return;

  // TUI-only commands have no API equivalent — sending them as text just
  // burns a model turn that explains what the TUI command would have done.
  // Block locally and never send anything to the LLM.
  const blocked = blockedSlashCommand(text, effectiveCatalog());
  if (blocked) {
    addNote(
      `/${blocked.name} is only available in the Hermes TUI — not through the API server. Nothing was sent.`,
      true,
    );
    inputEl.value = '';
    resizeInput();
    hideSlashPopup();
    return;
  }

  const parts: MessagePart[] = [];
  if (text.trim()) parts.push({ type: 'text', text: text.trim() });
  for (const url of state.chips) {
    parts.push({ type: 'image_url', image_url: { url } });
  }
  addUserMessage(text.trim(), state.chips);
  inputEl.value = '';
  resizeInput();
  state.chips = [];
  renderChips();
  hideSlashPopup();
  post({ type: 'send', parts });
}

// ── no-session hint ────────────────────────────────────────────────

function ensureNoSessionHint(): void {
  if (document.getElementById('no-session-hint')) return;
  const el = document.createElement('div');
  el.id = 'no-session-hint';
  el.className = 'info-note';
  el.textContent =
    'No session yet — type a message below to start one. Type /help for commands.';
  messagesEl.appendChild(el);
  scrollBottom();
}

function clearNoSessionHint(): void {
  document.getElementById('no-session-hint')?.remove();
}

// ── host messages ──────────────────────────────────────────────────

function onHostMessage(msg: HostMessage): void {
  switch (msg.type) {
    case 'state':
      state.connected = msg.connected;
      state.remote = msg.remote;
      state.baseUrl = msg.baseUrl;
      state.model = msg.model;
      state.provider = msg.provider ?? null;
      updateAttachAffordances();
      if (msg.sessionId !== state.sessionId) {
        // The chat window shows the current session's messages only — any
        // session switch (/new, /clear, delete-current, …) resets the view.
        state.lineage = null;
        renderMessages([], msg.sessionId);
      }
      state.sessionId = msg.sessionId;
      state.syncReport = msg.syncReport;
      state.steerAvailable = msg.steerAvailable;
      state.maxImageBytes = msg.maxImageBytes;
      state.maxImageDimension = msg.maxImageDimension;
      if (msg.slashCommands.length > 0) state.slashCommands = msg.slashCommands;
      renderConn();
      if (msg.connected && !msg.sessionId) {
        ensureNoSessionHint();
      } else {
        clearNoSessionHint();
      }
      renderSyncBanner(msg.syncReport);
      break;
    case 'session':
      // Session metadata — the model display lives in the header badge
      // (renderConn, driven by the state message) and the status bar.
      break;
    case 'messages':
      renderMessages(msg.messages, msg.sessionId);
      state.sessionId = msg.sessionId;
      clearNoSessionHint();
      break;
    case 'sessions':
      // History tree is the canonical surface; nothing to render here.
      break;
    case 'sync':
      state.syncReport = msg.report;
      renderSyncBanner(msg.report);
      break;
    case 'stream':
      onStreamEvent(msg.event);
      break;
    case 'stream:ended':
      state.streaming = false;
      // The stall note is a live status, not a finding: once the stream is
      // over it is stale whatever the outcome, so it is dropped. Writing it
      // into the transcript left "Still working…" on finished runs, which is
      // worse than silence — it reads as a verdict about work that had ended.
      clearStallNote();
      updateRunUi();
      if (msg.error) addNote(`Stream ended with an error: ${msg.error}`, true);
      dismissStaleApproval();
      break;
    case 'stream:stalled':
      showStallNote();
      break;
    case 'action':
      showActionNote(msg);
      break;
    case 'lineage':
      addLineageNote(msg.text);
      break;
    case 'info':
      addNote(msg.text);
      break;
    case 'sessionNote':
      // Neutral persistent note (compaction / history-trim notices). Rides
      // the same machinery as failure notes so it survives the post-run
      // transcript rebuild; anchored to the run's user message when known.
      addPersistentNote(msg.text, false);
      break;
    case 'steerResult':
      // Persistent record of an accepted steer (host sends this only on a
      // 200). Rendered as "✎ steer HH:MM:SS — <note> — accepted", flipping
      // to "delivered" when the run completes, anchored before the run's
      // response (by assistant-message sequence — ids are not stable
      // across the stream/transcript boundary).
      state.steerRecords.push({
        id: ++state.steerSeq,
        note: msg.note,
        ts: Date.now(),
        runId: msg.runId,
        // The run's first message seq if it already started, else the seq
        // the upcoming message will get.
        anchorSeq: state.runAnchorSeq.get(msg.runId) ?? state.assistantSeq + 1,
        status: 'accepted',
      });
      renderSteerRecords();
      break;
    case 'error':
      addNote(msg.message, true);
      break;
    case 'model':
      // Model lock changes: update the header badge and leave a persistent
      // note in the transcript so the switch is visible in the chat itself.
      // The server does not persist model changes as messages, so the note
      // is client-side — it survives transcript rebuilds (re-attached by
      // renderMessages) and is cleared on session switch, same constraint
      // as steer records. Only actual changes get a row; the initial model
      // arriving via the state message renders in the header without one.
      if (msg.model && msg.model !== state.model) {
        const t = new Date();
        const hh = String(t.getHours()).padStart(2, '0');
        const mm = String(t.getMinutes()).padStart(2, '0');
        const ss = String(t.getSeconds()).padStart(2, '0');
        const who = msg.provider ? `${msg.provider} · ` : '';
        addPersistentNote(`⇄ Model → ${who}${msg.model} — ${hh}:${mm}:${ss}`, false);
      }
      state.model = msg.model;
      state.provider = msg.provider ?? state.provider;
      renderConn();
      break;
    case 'fileResults':
      if (msg.query === state.fileQuery) {
        state.fileResults = msg.files;
        if (state.popupMode === 'file') updatePopup();
      }
      break;
    case 'browseResult':
      // OS picker for a plain reference (`@<path>`) — never copied.
      if (msg.path) {
        hideSlashPopup();
        inputEl.value = inputEl.value.slice(0, state.mentionStart) + `@${msg.path}`;
        resizeInput();
        inputEl.focus();
      }
      break;
    case 'insertTokens':
      appendTokens(msg.tokens);
      break;
  }
}

// ── wiring ─────────────────────────────────────────────────────────

window.addEventListener('message', (e: MessageEvent<HostMessage>) => {
  onHostMessage(e.data);
});

inputEl.addEventListener('keydown', (e) => {
  if (popupVisible() && e.key !== 'Escape') {
    const fileMode = state.popupMode === 'file';
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (fileMode) state.fileIndex++;
      else state.slashIndex++;
      updatePopup();
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (fileMode) state.fileIndex = Math.max(0, state.fileIndex - 1);
      else state.slashIndex = Math.max(0, state.slashIndex - 1);
      updatePopup();
      return;
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      if (fileMode) {
        const f = filteredFiles()[state.fileIndex];
        if (f) {
          e.preventDefault();
          selectFile(f.abs);
          return;
        }
      } else {
        const items = filterSlash(state.slashQuery, 8, effectiveCatalog()).filter((c) => c.kind === 'action');
        const c = items[state.slashIndex];
        if (c) {
          e.preventDefault();
          selectSlash(c);
          return;
        }
      }
      // Nothing selectable (e.g. "/compress" — a TUI-only command that was
      // removed from the catalog, so the filtered popup is empty). Fall
      // through so Enter sends the input normally; the sendNow guard turns
      // TUI-only invocations into a local note instead of a model call.
    }
  }
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    const m = matchSlash(inputEl.value.trim(), effectiveCatalog());
    if (m && m.def && m.def.kind === 'action') {
      if (m.def.handler === 'set-title') {
        // "/title My Session" — post the args (empty args → host prompts).
        post({ type: 'setTitle', title: m.args });
        inputEl.value = '';
        return;
      }
      if (m.def.handler === 'steer') {
        // "/steer focus on the failing test" — post the note (empty args
        // → host prompts). Steering targets the active run server-side.
        post({ type: 'steer', note: m.args });
        inputEl.value = '';
        return;
      }
      if (!m.args) {
        // "/new" etc. with no args — run the action instead of sending text.
        if (m.def.handler === 'new-session' || m.def.handler === 'clear-session' || m.def.handler === 'stop' || m.def.handler === 'history' || m.def.handler === 'help') {
          runSlashAction(m.def);
          inputEl.value = '';
          return;
        }
      }
    }
    void sendNow();
    return;
  }
  if (e.key === 'Escape') hideSlashPopup();
  if (e.key === ' ') updatePopup();
});

inputEl.addEventListener('input', () => {
  resizeInput();
  updatePopup();
});

inputEl.addEventListener('paste', (e) => {
  const files: File[] = [];
  for (const item of Array.from(e.clipboardData?.items ?? [])) {
    if (item.kind === 'file' && item.type.startsWith('image/')) {
      const f = item.getAsFile();
      if (f) files.push(f);
    }
  }
  if (files.length > 0) {
    e.preventDefault();
    for (const f of files) void addImageFile(f);
  }
});

inputEl.addEventListener('drop', (e) => {
  const files = Array.from(e.dataTransfer?.files ?? []).filter((f) => f.type.startsWith('image/'));
  if (files.length > 0) {
    e.preventDefault();
    for (const f of files) void addImageFile(f);
  }
});

/** Remote endpoints have no upload channel — file attach is disabled there.
 *  Images still work (sent inline over HTTP). */
function updateAttachAffordances(): void {
  attachBtn.disabled = state.remote;
  attachBtn.title = state.remote
    ? 'Attach disabled on remote endpoints — the gateway can\'t receive files'
    : 'Attach file(s) — copied into the session attachments';
}

// Drag & drop anywhere on the panel: images → chips (existing flow), any
// other file → attach token (`@file <path>`; the host copies it into
// attachments at send time). Two payload shapes:
//   - dataTransfer.files — real OS drops (local VS Code; File.path is set).
//     In remote/devcontainer workspaces VS Code strips local host files
//     from drops into webviews (a Mac path is meaningless in the
//     container), so files arrives empty — surface an honest note instead
//     of silence.
//   - text/uri-list — workbench-internal drags (Explorer tree etc.), i.e.
//     container-reachable file URIs. These become attach tokens directly.
document.addEventListener('dragover', (e) => {
  const types = e.dataTransfer?.types ?? [];
  if (types.includes('Files') || types.includes('text/uri-list')) {
    e.preventDefault();
    inputAreaEl.classList.add('dragover');
  }
});
document.addEventListener('dragleave', () => inputAreaEl.classList.remove('dragover'));
document.addEventListener('drop', (e) => {
  const dt = e.dataTransfer;
  if (!dt) return;
  inputAreaEl.classList.remove('dragover');
  const files = Array.from(dt.files ?? []);
  if (files.length > 0) {
    e.preventDefault();
    for (const f of files) {
      if (f.type.startsWith('image/')) {
        void addImageFile(f);
      } else if (state.remote) {
        addNote(
          'File attach isn\'t available on remote endpoints — the gateway can\'t receive files. Use the Endpoints panel (gear) to switch back to a local endpoint.',
          true,
        );
      } else {
        const p = (f as File & { path?: string }).path;
        if (p) appendTokens([`@file ${p}`]);
        else addNote(`Could not resolve the path for “${f.name}”.`, true);
      }
    }
    return;
  }
  // Workbench-internal drag (Explorer / tree views): file:// URIs.
  let uris = '';
  try {
    uris = dt.getData('text/uri-list') ?? '';
  } catch {
    uris = '';
  }
  const paths = uris
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('file:'))
    .map((l) => {
      try {
        return decodeURI(l.slice('file://'.length)).split('#')[0];
      } catch {
        return '';
      }
    })
    .filter((p) => p.length > 0);
  if (paths.length > 0) {
    e.preventDefault();
    if (state.remote) {
      addNote(
        'File attach isn\'t available on remote endpoints — the gateway can\'t receive files. Use the Endpoints panel (gear) to switch back to a local endpoint.',
        true,
      );
    } else {
      appendTokens(paths.map((p) => `@file ${p}`));
    }
    return;
  }
  // A drop with the Files type but an empty payload is a host-filesystem
  // drop that remote VS Code stripped — the container can never see it.
  if ((dt.types ?? []).includes('Files')) {
    e.preventDefault();
    addNote(
      'Files dragged from the host filesystem can\'t reach the container — use the attach button (paperclip), or drag the file into the Explorer first, then drag it from there.',
      true,
    );
  }
});

attachBtn.addEventListener('click', () => post({ type: 'attachDialog' }));

sendBtn.addEventListener('click', () => {
  if (state.streaming) {
    post({ type: 'stop' });
  } else {
    void sendNow();
  }
});

steerBtn.addEventListener('click', () => {
  const text = inputEl.value.trim();
  if (text) {
    // The typed text IS the steer note — no hidden host prompt. Trace the
    // click so a silent failure can never happen again (host logs diag).
    post({ type: 'diag', level: 'info', message: `steer button: sending input (${text.length} chars)` });
    post({ type: 'steer', note: text });
    inputEl.value = '';
    resizeInput();
    hideSlashPopup();
  } else {
    // Empty input → visible in-panel prompt: "/steer " appears in the chat
    // input, the user types the note, Enter posts it (existing path). If
    // this insertion never appears, the click itself did not fire.
    post({ type: 'diag', level: 'info', message: 'steer button: empty input, inserting /steer' });
    inputEl.value += '/steer ';
    resizeInput();
    inputEl.focus();
    updatePopup();
  }
});

// ── init ───────────────────────────────────────────────────────────

updateRunUi();
updateAttachAffordances();
post({ type: 'ready' });
