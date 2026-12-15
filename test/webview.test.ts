/**
 * Webview smoke test — runs the SHIPPED bundle (dist/media/chat.js) inside
 * jsdom with a stub acquireVsCodeApi, replicating the chatProvider markup.
 * This proves the input UX logic (Enter=send, Shift+Enter=newline, button,
 * slash picker, host state rendering) works in a DOM — separating "webview
 * code is broken" from "webview didn't load in the real editor".
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JSDOM, type DOMWindow } from 'jsdom';
import { describe, expect, it } from 'vitest';

const BUNDLE = join(__dirname, '..', 'dist', 'media', 'chat.js');

const WEBVIEW_HTML = `<!DOCTYPE html><html><body>
  <div id="sync-banner"></div>
  <div id="header">
    <span id="conn"></span>
    <span class="spacer"></span>
  </div>
  <div id="messages"></div>
  <div id="input-area">
    <div id="slash-popup"></div>
    <div id="approval"><div class="cmd" id="approval-cmd"></div>
      <button data-d="once"></button><button data-d="session"></button>
      <button data-d="always"></button><button data-d="deny"></button>
    </div>
    <div id="chips"></div>
    <textarea id="input"></textarea>
    <button id="attach-btn"></button>
    <button id="steer-btn"></button>
    <button id="send-btn"></button>
  </div>
</body></html>`;

interface HostMsg {
  type: string;
  [k: string]: unknown;
}

function bootWebview(): { dom: JSDOM; sent: HostMsg[]; post: (msg: HostMsg) => void; input: HTMLTextAreaElement; sendBtn: HTMLButtonElement } {
  const sent: HostMsg[] = [];
  const dom = new JSDOM(WEBVIEW_HTML, {
    runScripts: 'dangerously',
    url: 'https://vscode-webview.test',
    beforeParse(window) {
      (window as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({
        postMessage: (m: HostMsg) => sent.push(m),
        getState: () => undefined,
        setState: () => undefined,
      });
    },
  });
  const script = dom.window.document.createElement('script');
  script.textContent = readFileSync(BUNDLE, 'utf8');
  dom.window.document.body.appendChild(script);
  const input = dom.window.document.getElementById('input') as HTMLTextAreaElement;
  const sendBtn = dom.window.document.getElementById('send-btn') as HTMLButtonElement;
  return {
    dom,
    sent,
    post: (m) => dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: m })),
    input,
    sendBtn,
  };
}

function keydown(win: DOMWindow, key: string, shift = false): void {
  const input = win.document.getElementById('input') as HTMLTextAreaElement;
  input.dispatchEvent(
    new win.KeyboardEvent('keydown', { key, shiftKey: shift, bubbles: true, cancelable: true }),
  );
}

describe('webview bundle (dist/media/chat.js)', () => {
  it('boots and posts ready', () => {
    const { sent } = bootWebview();
    expect(sent.some((m) => m.type === 'ready')).toBe(true);
  });

  it('Enter sends a text message', () => {
    const { dom, sent, input } = bootWebview();
    input.value = 'hello hermes';
    keydown(dom.window, 'Enter');
    const send = sent.find((m) => m.type === 'send');
    expect(send).toBeDefined();
    expect(send!.parts).toEqual([{ type: 'text', text: 'hello hermes' }]);
  });

  it('Shift+Enter does NOT send (newline)', () => {
    const { dom, sent, input } = bootWebview();
    input.value = 'line one';
    keydown(dom.window, 'Enter', true);
    expect(sent.some((m) => m.type === 'send')).toBe(false);
  });

  it('/title with args posts setTitle on Enter (not sent as text)', () => {
    const { dom, sent, input } = bootWebview();
    input.value = '/title My Session';
    keydown(dom.window, 'Enter');
    const m = sent.find((x) => x.type === 'setTitle');
    expect(m).toBeDefined();
    expect((m as unknown as { title: string }).title).toBe('My Session');
    expect(sent.some((x) => x.type === 'send')).toBe(false);
  });

  it('/title without args still posts setTitle (host prompts)', () => {
    const { dom, sent, input } = bootWebview();
    input.value = '/title';
    keydown(dom.window, 'Enter');
    const m = sent.find((x) => x.type === 'setTitle');
    expect(m).toBeDefined();
    expect((m as unknown as { title: string }).title).toBe('');
  });

  it('send button transmits the message', () => {
    const { dom, sent, input, sendBtn } = bootWebview();
    input.value = 'via button';
    sendBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    const send = sent.find((m) => m.type === 'send');
    expect(send).toBeDefined();
    expect((send!.parts as Array<{ text?: string }>)[0].text).toBe('via button');
  });

  it('renders host state and shows a start hint when there is no session', () => {
    const { dom, post } = bootWebview();
    post({
      type: 'state',
      connected: true,
      baseUrl: 'http://127.0.0.1:8642',
      syncReport: null,
      sessionId: null,
      model: 'hermes-agent',
      sessions: [],
      slashCommands: [],
      maxImageBytes: 8388608,
      maxImageDimension: 4096,
    });
    const conn = dom.window.document.getElementById('conn')!;
    expect(conn.textContent).toContain('Hermes');
    expect(dom.window.document.getElementById('no-session-hint')).not.toBeNull();
  });

  it('shows the connected server (host:port) in the header badge', () => {
    const { dom, post } = bootWebview();
    post({
      type: 'state',
      connected: true,
      baseUrl: 'http://10.0.0.5:8642',
      syncReport: null,
      sessionId: null,
      model: 'hermes-agent',
      sessions: [],
      slashCommands: [],
      maxImageBytes: 8388608,
      maxImageDimension: 4096,
    });
    const conn = dom.window.document.getElementById('conn')!;
    expect(conn.textContent).toContain('10.0.0.5:8642');
  });

  it('renders provider · model in the header badge from state', () => {
    const { dom, post } = bootWebview();
    post({
      type: 'state',
      connected: true,
      baseUrl: 'http://10.0.0.5:8642',
      syncReport: null,
      sessionId: 's1',
      model: 'deepseek-v4-flash',
      provider: 'deepseek',
      sessions: [],
      slashCommands: [],
      steerAvailable: true,
      maxImageBytes: 8388608,
      maxImageDimension: 4096,
    });
    const conn = dom.window.document.getElementById('conn')!;
    expect(conn.textContent).toContain('● Hermes (10.0.0.5:8642) · deepseek · deepseek-v4-flash');
  });

  it('renders model-only in the header when no provider is known', () => {
    const { dom, post } = bootWebview();
    post({
      type: 'state',
      connected: true,
      baseUrl: 'http://10.0.0.5:8642',
      syncReport: null,
      sessionId: 's1',
      model: 'deepseek-v4-flash',
      sessions: [],
      slashCommands: [],
      steerAvailable: true,
      maxImageBytes: 8388608,
      maxImageDimension: 4096,
    });
    const conn = dom.window.document.getElementById('conn')!;
    expect(conn.textContent).toContain('● Hermes (10.0.0.5:8642) · deepseek-v4-flash');
    expect(conn.textContent).not.toContain('· ·');
  });

  it('appends a persistent model-change note and updates the header on a model lock', () => {
    const { dom, post } = bootWebview();
    post({
      type: 'state',
      connected: true,
      baseUrl: 'http://127.0.0.1:8642',
      syncReport: null,
      sessionId: 's1',
      model: 'deepseek-v4-flash',
      provider: 'deepseek',
      sessions: [],
      slashCommands: [],
      steerAvailable: true,
      maxImageBytes: 8388608,
      maxImageDimension: 4096,
    });
    post({ type: 'model', model: 'qwen3.6:27b', provider: 'ollama' });
    const conn = dom.window.document.getElementById('conn')!;
    expect(conn.textContent).toContain('ollama · qwen3.6:27b');
    const text = dom.window.document.getElementById('messages')!.textContent;
    expect(text).toContain('⇄ Model → ollama · qwen3.6:27b');
  });

  it('does not duplicate the note when the model message repeats the current model', () => {
    const { dom, post } = bootWebview();
    post({
      type: 'state',
      connected: true,
      baseUrl: 'http://127.0.0.1:8642',
      syncReport: null,
      sessionId: 's1',
      model: 'deepseek-v4-flash',
      provider: 'deepseek',
      sessions: [],
      slashCommands: [],
      steerAvailable: true,
      maxImageBytes: 8388608,
      maxImageDimension: 4096,
    });
    post({ type: 'model', model: 'qwen3.6:27b', provider: 'ollama' });
    post({ type: 'model', model: 'qwen3.6:27b', provider: 'ollama' });
    const text = dom.window.document.getElementById('messages')!.textContent;
    expect(text.match(/⇄ Model →/g) ?? []).toHaveLength(1);
  });

  it('keeps the model-change note across the post-run transcript rebuild', () => {
    const { dom, post } = bootWebview();
    post({
      type: 'state',
      connected: true,
      baseUrl: 'http://127.0.0.1:8642',
      syncReport: null,
      sessionId: 's1',
      model: 'deepseek-v4-flash',
      provider: 'deepseek',
      sessions: [],
      slashCommands: [],
      steerAvailable: true,
      maxImageBytes: 8388608,
      maxImageDimension: 4096,
    });
    post({ type: 'model', model: 'qwen3.6:27b', provider: 'ollama' });
    // Host re-posts the full transcript after the run — the note must survive.
    post({
      type: 'messages',
      sessionId: 's1',
      messages: [
        { id: 1, role: 'user', content: 'hello' },
        { id: 2, role: 'assistant', content: 'hi' },
      ],
    });
    const text = dom.window.document.getElementById('messages')!.textContent;
    expect(text).toContain('⇄ Model → ollama · qwen3.6:27b');
    expect(text).toContain('hello');
  });

  it('removes the start hint once a session is active', () => {
    const { dom, post } = bootWebview();
    post({
      type: 'state',
      connected: true,
      baseUrl: 'http://127.0.0.1:8642',
      syncReport: null,
      sessionId: null,
      model: 'hermes-agent',
      sessions: [],
      slashCommands: [],
      maxImageBytes: 8388608,
      maxImageDimension: 4096,
    });
    expect(dom.window.document.getElementById('no-session-hint')).not.toBeNull();
    post({
      type: 'state',
      connected: true,
      baseUrl: 'http://127.0.0.1:8642',
      syncReport: null,
      sessionId: 'api_1',
      model: 'hermes-agent',
      sessions: [],
      slashCommands: [],
      maxImageBytes: 8388608,
      maxImageDimension: 4096,
    });
    expect(dom.window.document.getElementById('no-session-hint')).toBeNull();
  });

  it('/new (state with a different sessionId) clears the message list', () => {
    const { dom, post } = bootWebview();
    const base = {
      type: 'state',
      connected: true,
      baseUrl: 'http://127.0.0.1:8642',
      syncReport: null,
      sessions: [],
      slashCommands: [],
      maxImageBytes: 8388608,
      maxImageDimension: 4096,
    };
    post({ ...base, sessionId: 's1', model: 'm1' } as unknown as HostMsg);
    post({
      type: 'messages',
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello old session' }],
    } as unknown as HostMsg);
    const messages = dom.window.document.getElementById('messages')!;
    expect(messages.textContent).toContain('hello old session');
    // /new → host creates a new session and posts state with the new id
    post({ ...base, sessionId: 's2', model: 'm1' } as unknown as HostMsg);
    expect(messages.textContent).not.toContain('hello old session');
  });

  it('keeps the message list when state repeats the same sessionId', () => {
    const { dom, post } = bootWebview();
    const base = {
      type: 'state',
      connected: true,
      baseUrl: 'http://127.0.0.1:8642',
      syncReport: null,
      sessions: [],
      slashCommands: [],
      maxImageBytes: 8388608,
      maxImageDimension: 4096,
    };
    post({ ...base, sessionId: 's1', model: 'm1' } as unknown as HostMsg);
    post({
      type: 'messages',
      sessionId: 's1',
      messages: [{ role: 'user', content: 'stays put' }],
    } as unknown as HostMsg);
    // e.g. a sync re-check posts state again for the same session
    post({ ...base, sessionId: 's1', model: 'm1' } as unknown as HostMsg);
    expect(dom.window.document.getElementById('messages')!.textContent).toContain('stays put');
  });

  it('renders a per-turn usage line from run.completed.usage', () => {
    const { dom, post } = bootWebview();
    const base = {
      type: 'state',
      connected: true,
      baseUrl: 'http://127.0.0.1:8642',
      syncReport: null,
      sessionId: 's1',
      model: 'm1',
      sessions: [],
      slashCommands: [],
      maxImageBytes: 8388608,
      maxImageDimension: 4096,
    };
    post(base as unknown as HostMsg);
    post({
      type: 'messages',
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }],
    } as unknown as HostMsg);
    // streaming turn → run.completed with usage
    post({
      type: 'stream',
      event: { type: 'run.started', session_id: 's1' },
    } as unknown as HostMsg);
    post({
      type: 'stream',
      event: { type: 'message.started', session_id: 's1', message: { id: 'm1', role: 'assistant' } },
    } as unknown as HostMsg);
    post({
      type: 'stream',
      event: { type: 'assistant.delta', session_id: 's1', message_id: 'm1', delta: 'hi there' },
    } as unknown as HostMsg);
    post({
      type: 'stream',
      event: {
        type: 'run.completed',
        session_id: 's1',
        message_id: 'm1',
        completed: true,
        messages: [],
        usage: { input_tokens: 1234, output_tokens: 56, total_tokens: 1290 },
      },
    } as unknown as HostMsg);
    const messages = dom.window.document.getElementById('messages')!;
    expect(messages.textContent).toContain('1.2k in');
    expect(messages.textContent).toContain('56 out');
    expect(messages.textContent).toContain('1.3k total');
    expect(messages.querySelector('.usage-line')).not.toBeNull();
  });

  it('keeps the usage line after the post-run transcript re-render (host re-posts messages)', () => {
    const { dom, post } = bootWebview();
    const base = {
      type: 'state',
      connected: true,
      baseUrl: 'http://127.0.0.1:8642',
      syncReport: null,
      sessionId: 's1',
      model: 'm1',
      sessions: [],
      slashCommands: [],
      maxImageBytes: 8388608,
      maxImageDimension: 4096,
    };
    post(base as unknown as HostMsg);
    post({
      type: 'messages',
      sessionId: 's1',
      messages: [{ id: 1, role: 'user', content: 'hello' }],
    } as unknown as HostMsg);
    // streaming turn → run.completed with usage
    post({
      type: 'stream',
      event: { type: 'run.started', session_id: 's1' },
    } as unknown as HostMsg);
    post({
      type: 'stream',
      event: { type: 'message.started', session_id: 's1', message: { id: 'm1', role: 'assistant' } },
    } as unknown as HostMsg);
    post({
      type: 'stream',
      event: { type: 'assistant.delta', session_id: 's1', message_id: 'm1', delta: 'hi there' },
    } as unknown as HostMsg);
    post({
      type: 'stream',
      event: {
        type: 'run.completed',
        session_id: 's1',
        message_id: 'm1',
        completed: true,
        messages: [],
        usage: { input_tokens: 1234, output_tokens: 56, total_tokens: 1290 },
      },
    } as unknown as HostMsg);
    const messages = dom.window.document.getElementById('messages')!;
    expect(messages.querySelector('.usage-line')).not.toBeNull();
    // refreshSessionAfterRun re-posts the stored transcript after the run —
    // the webview rebuilds from these messages and must re-attach the line.
    post({
      type: 'messages',
      sessionId: 's1',
      messages: [
        { id: 1, role: 'user', content: 'hello' },
        { id: 2, role: 'assistant', content: 'hi there' },
      ],
    } as unknown as HostMsg);
    expect(messages.querySelector('.usage-line')).not.toBeNull();
    expect(messages.textContent).toContain('1.2k in');
    expect(messages.textContent).toContain('56 out');
    expect(messages.textContent).toContain('1.3k total');
  });

  it('pins a lineage notice above the transcript and clears it on session switch', () => {
    const { dom, post } = bootWebview();
    const base = {
      type: 'state',
      connected: true,
      baseUrl: 'http://127.0.0.1:8642',
      syncReport: null,
      sessions: [],
      slashCommands: [],
      maxImageBytes: 8388608,
      maxImageDimension: 4096,
    };
    post({ ...base, sessionId: 's1', model: 'm1' } as unknown as HostMsg);
    post({
      type: 'messages',
      sessionId: 's1',
      messages: [{ role: 'user', content: 'parent transcript' }],
    } as unknown as HostMsg);
    post({ type: 'lineage', text: 'This session continues after context compression' } as unknown as HostMsg);
    const messages = dom.window.document.getElementById('messages')!;
    expect(messages.querySelector('.lineage-note')?.textContent).toContain('context compression');
    // transcript sits BELOW the notice
    const note = messages.querySelector('.lineage-note')!;
    const transcriptMsg = Array.from(messages.children).find((c) => c.textContent?.includes('parent transcript'))!;
    expect(note.compareDocumentPosition(transcriptMsg) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // switching sessions clears the stale notice
    post({ ...base, sessionId: 's2', model: 'm1' } as unknown as HostMsg);
    expect(messages.querySelector('.lineage-note')).toBeNull();
  });

  it('clears the list and shows the start hint when the current session is deleted', () => {
    const { dom, post } = bootWebview();
    const base = {
      type: 'state',
      connected: true,
      baseUrl: 'http://127.0.0.1:8642',
      syncReport: null,
      sessions: [],
      slashCommands: [],
      maxImageBytes: 8388608,
      maxImageDimension: 4096,
    };
    post({ ...base, sessionId: 's1', model: 'm1' } as unknown as HostMsg);
    post({
      type: 'messages',
      sessionId: 's1',
      messages: [{ role: 'user', content: 'bye bye' }],
    } as unknown as HostMsg);
    expect(dom.window.document.getElementById('messages')!.textContent).toContain('bye bye');
    // deleteSession on the current session → state with sessionId null
    post({ ...base, sessionId: null, model: null } as unknown as HostMsg);
    expect(dom.window.document.getElementById('messages')!.textContent).not.toContain('bye bye');
    expect(dom.window.document.getElementById('no-session-hint')).not.toBeNull();
  });

  it('send button stays clickable while streaming and clicks post stop', () => {
    const { dom, sent, post, sendBtn } = bootWebview();
    post({ type: 'stream', event: { type: 'run.started' } } as unknown as HostMsg);
    expect(sendBtn.disabled).toBe(false);
    expect(sendBtn.textContent).toContain('■');
    sendBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    expect(sent.some((m) => m.type === 'stop')).toBe(true);
    expect(sent.some((m) => m.type === 'send')).toBe(false);
  });

  it('shows the steer button only while streaming on a run_steer server', () => {
    const { dom, post } = bootWebview();
    const steerBtn = dom.window.document.getElementById('steer-btn') as HTMLButtonElement;
    const base = {
      type: 'state',
      connected: true,
      baseUrl: 'http://127.0.0.1:8642',
      syncReport: null,
      sessionId: 's1',
      model: 'm1',
      sessions: [],
      slashCommands: [],
      steerAvailable: true,
      maxImageBytes: 8388608,
      maxImageDimension: 4096,
    };
    post(base as unknown as HostMsg);
    // idle → hidden
    expect(steerBtn.style.display).toBe('none');
    // streaming + steer available → visible
    post({ type: 'stream', event: { type: 'run.started' } } as unknown as HostMsg);
    expect(steerBtn.style.display).not.toBe('none');
    // run over → hidden again (real sequence: run.completed then done)
    post({
      type: 'stream',
      event: { type: 'run.completed', completed: true, messages: [] },
    } as unknown as HostMsg);
    post({ type: 'stream', event: { type: 'done' } } as unknown as HostMsg);
    expect(steerBtn.style.display).toBe('none');
  });

  it('keeps the steer button hidden when the server lacks run_steer', () => {
    const { dom, post } = bootWebview();
    const steerBtn = dom.window.document.getElementById('steer-btn') as HTMLButtonElement;
    const base = {
      type: 'state',
      connected: true,
      baseUrl: 'http://127.0.0.1:8642',
      syncReport: null,
      sessionId: 's1',
      model: 'm1',
      sessions: [],
      slashCommands: [],
      steerAvailable: false,
      maxImageBytes: 8388608,
      maxImageDimension: 4096,
    };
    post(base as unknown as HostMsg);
    post({ type: 'stream', event: { type: 'run.started' } } as unknown as HostMsg);
    expect(steerBtn.style.display).toBe('none');
  });

  it('steer button click sends the typed input as the note and clears it', () => {
    const { dom, sent, post, input } = bootWebview();
    const steerBtn = dom.window.document.getElementById('steer-btn') as HTMLButtonElement;
    post({
      type: 'state',
      connected: true,
      baseUrl: 'http://127.0.0.1:8642',
      syncReport: null,
      sessionId: 's1',
      model: 'm1',
      sessions: [],
      slashCommands: [],
      steerAvailable: true,
      maxImageBytes: 8388608,
      maxImageDimension: 4096,
    } as unknown as HostMsg);
    post({ type: 'stream', event: { type: 'run.started' } } as unknown as HostMsg);
    input.value = 'focus on the failing test';
    steerBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    expect(sent.some((m) => m.type === 'steer' && m.note === 'focus on the failing test')).toBe(true);
    expect(input.value).toBe('');
  });

  it('steer button click with empty input inserts "/steer " instead of posting', () => {
    const { dom, sent, post, input } = bootWebview();
    const steerBtn = dom.window.document.getElementById('steer-btn') as HTMLButtonElement;
    post({
      type: 'state',
      connected: true,
      baseUrl: 'http://127.0.0.1:8642',
      syncReport: null,
      sessionId: 's1',
      model: 'm1',
      sessions: [],
      slashCommands: [],
      steerAvailable: true,
      maxImageBytes: 8388608,
      maxImageDimension: 4096,
    } as unknown as HostMsg);
    post({ type: 'stream', event: { type: 'run.started' } } as unknown as HostMsg);
    steerBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    // No steer message yet — the note comes from the input after /steer is
    // inserted (visible feedback that the click fired).
    expect(sent.some((m) => m.type === 'steer')).toBe(false);
    expect(input.value).toBe('/steer ');
  });

  it('Enter on "/steer <note>" posts steer with the args instead of sending text', () => {
    const { dom, sent, input } = bootWebview();
    input.value = '/steer focus on the failing test';
    keydown(dom.window, 'Enter');
    expect(sent.some((m) => m.type === 'steer' && m.note === 'focus on the failing test')).toBe(true);
    expect(sent.some((m) => m.type === 'send')).toBe(false);
    expect(input.value).toBe('');
  });

  it('blocks a typed /steer as TUI-only when the host catalog demotes it', () => {
    const { dom, sent, post, input } = bootWebview();
    const gated = [
      { name: 'steer', summary: 'x', kind: 'unsupported' as const },
      { name: 'new', summary: 'y', kind: 'action' as const, handler: 'new-session' as const },
    ];
    post({
      type: 'state',
      connected: true,
      baseUrl: 'http://127.0.0.1:8642',
      syncReport: null,
      sessionId: 's1',
      model: 'm1',
      sessions: [],
      slashCommands: gated,
      steerAvailable: false,
      maxImageBytes: 8388608,
      maxImageDimension: 4096,
    } as unknown as HostMsg);
    input.value = '/steer hi';
    keydown(dom.window, 'Enter');
    expect(sent.some((m) => m.type === 'send')).toBe(false);
    expect(sent.some((m) => m.type === 'steer')).toBe(false);
    // The TUI-only block note is rendered in the transcript.
    expect(dom.window.document.getElementById('messages')!.textContent).toContain('TUI');
  });

  it('renders an accepted steer as a persistent "✎ steer:" row', () => {
    const { dom, post } = bootWebview();
    post({
      type: 'state',
      connected: true,
      baseUrl: 'http://127.0.0.1:8642',
      syncReport: null,
      sessionId: 's1',
      model: 'm1',
      sessions: [],
      slashCommands: [],
      steerAvailable: true,
      maxImageBytes: 8388608,
      maxImageDimension: 4096,
    } as unknown as HostMsg);
    post({ type: 'steerResult', note: 'focus on the failing test', runId: 'run_1' } as unknown as HostMsg);
    const text = dom.window.document.getElementById('messages')!.textContent;
    expect(text).toContain('✎ steer');
    expect(text).toContain('focus on the failing test — accepted');
  });

  it('flips steer records to delivered when the run completes', () => {
    const { dom, post } = bootWebview();
    post({
      type: 'state',
      connected: true,
      baseUrl: 'http://127.0.0.1:8642',
      syncReport: null,
      sessionId: 's1',
      model: 'm1',
      sessions: [],
      slashCommands: [],
      steerAvailable: true,
      maxImageBytes: 8388608,
      maxImageDimension: 4096,
    } as unknown as HostMsg);
    post({ type: 'steerResult', note: 'say hello too', runId: 'run_1' } as unknown as HostMsg);
    post({ type: 'stream', event: { type: 'run.started', run_id: 'run_1' } } as unknown as HostMsg);
    post({ type: 'stream', event: { type: 'done', run_id: 'run_1' } } as unknown as HostMsg);
    const text = dom.window.document.getElementById('messages')!.textContent;
    expect(text).toContain('say hello too — delivered');
    expect(text).not.toContain('— accepted');
  });

  it('renders session notes as persistent info notes that survive the rebuild', () => {
    // Compaction / history-trim notices ride the persistent-note machinery:
    // they appear immediately AND survive the post-run transcript rebuild
    // (which would wipe a transient addNote).
    const { dom, post } = bootWebview();
    post({
      type: 'state',
      connected: true,
      baseUrl: 'http://127.0.0.1:8642',
      syncReport: null,
      sessionId: 's1',
      model: 'm1',
      sessions: [],
      slashCommands: [],
      steerAvailable: true,
      maxImageBytes: 8388608,
      maxImageDimension: 4096,
    } as unknown as HostMsg);
    post({ type: 'sessionNote', text: 'Session compacted by the server — transcript reloaded.' } as unknown as HostMsg);
    let text = dom.window.document.getElementById('messages')!.textContent;
    expect(text).toContain('Session compacted by the server — transcript reloaded.');
    // Post-run rebuild must keep the note.
    post({
      type: 'messages',
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }],
    } as unknown as HostMsg);
    text = dom.window.document.getElementById('messages')!.textContent;
    expect(text).toContain('hello');
    expect(text).toContain('Session compacted by the server — transcript reloaded.');
  });

  it('keeps steer records across the post-run transcript rebuild', () => {
    // The host re-posts the full transcript after every run and the webview
    // rebuilds the DOM — the steer record must survive that rebuild (this
    // is the "the messages disappeared" regression).
    const { dom, post } = bootWebview();
    post({
      type: 'state',
      connected: true,
      baseUrl: 'http://127.0.0.1:8642',
      syncReport: null,
      sessionId: 's1',
      model: 'm1',
      sessions: [],
      slashCommands: [],
      steerAvailable: true,
      maxImageBytes: 8388608,
      maxImageDimension: 4096,
    } as unknown as HostMsg);
    post({ type: 'steerResult', note: 'focus on the failing test', runId: 'run_1' } as unknown as HostMsg);
    post({
      type: 'messages',
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }],
    } as unknown as HostMsg);
    const text = dom.window.document.getElementById('messages')!.textContent;
    expect(text).toContain('hello');
    expect(text).toContain('focus on the failing test — accepted');
  });

  it('anchors the steer row before the response it preceded, after rebuild', () => {
    // The timeline claim: the steer happened BEFORE the run's response.
    // After the post-run transcript rebuild the row must sit above the
    // response message, not below it. Anchoring is by assistant-message
    // SEQUENCE: the stream's message ids (msg_*) differ from the stored
    // transcript ids (numeric) — verified live — so ids must never be used.
    const { dom, post } = bootWebview();
    post({
      type: 'state',
      connected: true,
      baseUrl: 'http://127.0.0.1:8642',
      syncReport: null,
      sessionId: 's1',
      model: 'm1',
      sessions: [],
      slashCommands: [],
      steerAvailable: true,
      maxImageBytes: 8388608,
      maxImageDimension: 4096,
    } as unknown as HostMsg);
    // run streamed: message (seq 1) belongs to run_1; two steers accepted.
    post({
      type: 'stream',
      event: { type: 'run.started', session_id: 's1', run_id: 'run_1' },
    } as unknown as HostMsg);
    post({
      type: 'stream',
      event: { type: 'message.started', session_id: 's1', run_id: 'run_1', message: { id: 'msg_live_1', role: 'assistant' } },
    } as unknown as HostMsg);
    post({ type: 'steerResult', note: 'first note', runId: 'run_1' } as unknown as HostMsg);
    post({ type: 'steerResult', note: 'second note', runId: 'run_1' } as unknown as HostMsg);
    post({ type: 'stream', event: { type: 'done', run_id: 'run_1' } } as unknown as HostMsg);
    // Transcript rebuild — the stored response has a DIFFERENT id (numeric
    // in the real server) but the same ordinal (first assistant message).
    post({
      type: 'messages',
      sessionId: 's1',
      messages: [{ id: 31790, role: 'assistant', content: 'the response' }],
    } as unknown as HostMsg);
    const messages = dom.window.document.getElementById('messages')!;
    const steerRows = Array.from(messages.querySelectorAll('.steer-note')) as HTMLElement[];
    const response = messages.querySelector('[data-msg-seq="1"]') as HTMLElement;
    expect(steerRows.length).toBe(2);
    expect(response).not.toBeNull();
    const respIdx = Array.from(messages.children).indexOf(response);
    // Both rows above the response, in accept order.
    expect(Array.from(messages.children).indexOf(steerRows[0])).toBeLessThan(respIdx);
    expect(Array.from(messages.children).indexOf(steerRows[1])).toBeLessThan(respIdx);
    expect(Array.from(messages.children).indexOf(steerRows[0])).toBeLessThan(
      Array.from(messages.children).indexOf(steerRows[1]),
    );
    expect(steerRows[0].textContent).toContain('first note — delivered');
    expect(steerRows[1].textContent).toContain('second note — delivered');
  });

  it('adds hover copy buttons to user and assistant message bubbles', () => {
    const { dom, post } = bootWebview();
    post({
      type: 'messages',
      sessionId: 's1',
      messages: [
        { role: 'user', content: 'my question' },
        { role: 'assistant', content: 'an answer' },
      ],
    } as unknown as HostMsg);
    const msgs = dom.window.document.querySelectorAll('#messages .msg');
    expect(msgs.length).toBe(2);
    msgs.forEach((m) => {
      // Copy button lives beside the bubble in a flex row, not at row level.
      expect(m.querySelector('.bubble-row')).not.toBeNull();
      expect(m.querySelector('.bubble-row .msg-copy')).not.toBeNull();
    });
    // Clicking must not throw even without a real clipboard (jsdom).
    const btn = msgs[0].querySelector('.msg-copy') as HTMLButtonElement;
    btn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  });

  it('renders file-mode image thumbnails from enriched markdown tokens', async () => {
    const { dom, post } = bootWebview();
    let copied = '';
    (dom.window.navigator as unknown as { clipboard?: { writeText: (t: string) => Promise<void> } }).clipboard = {
      writeText: (t: string) => {
        copied = t;
        return Promise.resolve();
      },
    };
    post({
      type: 'messages',
      sessionId: 's1',
      messages: [
        {
          role: 'user',
          content:
            "![Image](https://file+.vscode-resource.vscode-cdn.net/workspace/.hermes/attachments/1786786907340-0.png)\n\nI'd like you to make some changes.",
        },
      ],
    } as unknown as HostMsg);
    const user = dom.window.document.querySelector('.msg.user')!;
    const img = user.querySelector('.images img') as HTMLImageElement;
    expect(img).not.toBeNull();
    expect(img.src).toContain('file+.vscode-resource.vscode-cdn.net');
    const bubble = user.querySelector('.bubble') as HTMLElement;
    expect(bubble.textContent).toBe("I'd like you to make some changes.");
    expect(bubble.textContent).not.toContain('![Image]');
    // Copy copies the cleaned text, never the markdown token.
    (user.querySelector('.msg-copy') as HTMLButtonElement).dispatchEvent(
      new dom.window.MouseEvent('click', { bubbles: true }),
    );
    await Promise.resolve();
    expect(copied).toBe("I'd like you to make some changes.");
  });

  it('renders an image-only user message as a thumbnail with no empty bubble', () => {
    const { dom, post } = bootWebview();
    post({
      type: 'messages',
      sessionId: 's1',
      messages: [
        { role: 'user', content: '![Image](https://file+.vscode-resource.vscode-cdn.net/x.png)' },
      ],
    } as unknown as HostMsg);
    const user = dom.window.document.querySelector('.msg.user')!;
    expect(user.querySelector('.images img')).not.toBeNull();
    expect(user.querySelector('.bubble')).toBeNull();
  });

  it('double-clicking a pasted-image thumbnail opens the lightbox', () => {
    const { dom, post } = bootWebview();
    post({
      type: 'messages',
      sessionId: 's1',
      messages: [
        { role: 'user', content: '![Image](https://file+.vscode-resource.vscode-cdn.net/x.png)' },
      ],
    } as unknown as HostMsg);
    const img = dom.window.document.querySelector('.msg.user .images img') as HTMLImageElement;
    expect(img).not.toBeNull();
    img.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true }));
    const lb = dom.window.document.getElementById('lightbox') as HTMLElement;
    expect(lb).not.toBeNull();
    expect(lb.classList.contains('show')).toBe(true);
    const lbImg = lb.querySelector('img') as HTMLImageElement;
    expect(lbImg.src).toContain('file+.vscode-resource.vscode-cdn.net');
  });

  it('closes the lightbox on Esc, the ✕ button, and a backdrop click', () => {
    const { dom, post } = bootWebview();
    post({
      type: 'messages',
      sessionId: 's1',
      messages: [
        { role: 'user', content: '![Image](https://file+.vscode-resource.vscode-cdn.net/x.png)' },
      ],
    } as unknown as HostMsg);
    const img = dom.window.document.querySelector('.msg.user .images img') as HTMLImageElement;
    const lb = dom.window.document.getElementById('lightbox') as HTMLElement;
    const lbImg = lb.querySelector('img') as HTMLImageElement;

    // Esc closes.
    img.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true }));
    expect(lb.classList.contains('show')).toBe(true);
    dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape' }));
    expect(lb.classList.contains('show')).toBe(false);
    expect(lbImg.getAttribute('src')).toBeNull();

    // ✕ button closes.
    img.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true }));
    expect(lb.classList.contains('show')).toBe(true);
    (lb.querySelector('.lb-close') as HTMLButtonElement).dispatchEvent(
      new dom.window.MouseEvent('click', { bubbles: true }),
    );
    expect(lb.classList.contains('show')).toBe(false);

    // Backdrop click closes (target is the overlay itself, not the image).
    img.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true }));
    expect(lb.classList.contains('show')).toBe(true);
    lb.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    expect(lb.classList.contains('show')).toBe(false);

    // A click on the enlarged image itself does NOT close it.
    img.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true }));
    expect(lb.classList.contains('show')).toBe(true);
    lbImg.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    expect(lb.classList.contains('show')).toBe(true);
    lb.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    expect(lb.classList.contains('show')).toBe(false);
  });

  it('double-clicking a base64 data-URL image also opens the lightbox', () => {
    const { dom, post } = bootWebview();
    const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    post({
      type: 'messages',
      sessionId: 's1',
      messages: [{ role: 'user', content: dataUrl }],
    } as unknown as HostMsg);
    const img = dom.window.document.querySelector('.msg.user .images img') as HTMLImageElement;
    expect(img).not.toBeNull();
    img.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true }));
    const lb = dom.window.document.getElementById('lightbox') as HTMLElement;
    expect(lb.classList.contains('show')).toBe(true);
    expect((lb.querySelector('img') as HTMLImageElement).src).toBe(dataUrl);
  });

  it('strips base64 data URLs from user bubble text but keeps the thumbnail', () => {
    const { dom, post } = bootWebview();
    const dataUrl = 'data:image/png;base64,' + 'A'.repeat(200);
    post({
      type: 'messages',
      sessionId: 's1',
      messages: [{ role: 'user', content: `${dataUrl}\n\nwhat do you see?` }],
    } as unknown as HostMsg);
    const user = dom.window.document.querySelector('.msg.user')!;
    expect((user.querySelector('.images img') as HTMLImageElement).src).toBe(dataUrl);
    expect((user.querySelector('.bubble') as HTMLElement).textContent).toBe('what do you see?');
  });

  it('opens the approval dialog on approval.request', () => {
    const { dom, post } = bootWebview();
    post({
      type: 'stream',
      event: { type: 'approval.request', command: 'rm -rf /tmp/x', description: 'destructive' },
    } as unknown as HostMsg);
    const approval = dom.window.document.getElementById('approval')!;
    expect(approval.classList.contains('show')).toBe(true);
    expect(dom.window.document.getElementById('approval-cmd')!.textContent).toContain('rm -rf /tmp/x');
  });

  it('does not open the approval dialog on approval.responded', () => {
    const { dom, post } = bootWebview();
    post({ type: 'stream', event: { type: 'approval.responded' } } as unknown as HostMsg);
    expect(dom.window.document.getElementById('approval')!.classList.contains('show')).toBe(false);
  });

  it('closes a stale approval dialog when the run completes', () => {
    const { dom, post } = bootWebview();
    post({
      type: 'stream',
      event: { type: 'approval.request', command: 'rm -rf /tmp/x' },
    } as unknown as HostMsg);
    expect(dom.window.document.getElementById('approval')!.classList.contains('show')).toBe(true);
    post({ type: 'stream', event: { type: 'run.completed' } } as unknown as HostMsg);
    expect(dom.window.document.getElementById('approval')!.classList.contains('show')).toBe(false);
    expect(dom.window.document.querySelector('.info-note')!.textContent).toContain('approval');
  });

  it('closes a stale approval dialog when the stream ends', () => {
    const { dom, post } = bootWebview();
    post({
      type: 'stream',
      event: { type: 'approval.request', command: 'rm -rf /tmp/x' },
    } as unknown as HostMsg);
    post({ type: 'stream:ended', sessionId: 's1' } as unknown as HostMsg);
    expect(dom.window.document.getElementById('approval')!.classList.contains('show')).toBe(false);
  });

  it('adds a copy button to tool card output', () => {
    const { dom, post } = bootWebview();
    post({
      type: 'messages',
      sessionId: 's1',
      messages: [
        {
          role: 'assistant',
          content: 'done',
          tool_calls: [{ function: { name: 'patch', arguments: '{"file":"a.txt"}' } }],
        },
      ],
    } as unknown as HostMsg);
    const card = dom.window.document.querySelector('.tool-card');
    expect(card).not.toBeNull();
    expect(card!.querySelector('.tool-copy')).not.toBeNull();
  });

  it('keeps the tool copy button across streaming progress updates', () => {
    const { dom, post } = bootWebview();
    post({ type: 'stream', event: { type: 'run.started' } } as unknown as HostMsg);
    post({ type: 'stream', event: { type: 'message.started' } } as unknown as HostMsg);
    post({
      type: 'stream',
      event: { type: 'tool.started', tool_name: 'terminal', preview: 'first line' },
    } as unknown as HostMsg);
    post({
      type: 'stream',
      event: { type: 'tool.progress', tool_name: 'terminal', delta: '\nmore output' },
    } as unknown as HostMsg);
    const card = dom.window.document.querySelector('.tool-card');
    expect(card).not.toBeNull();
    expect(card!.querySelector('.tool-copy')).not.toBeNull();
  });

  it('@ opens the file picker and inserts a plain reference on selection', async () => {
    const { dom, sent, post, input } = bootWebview();
    input.value = '@';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    expect(dom.window.document.getElementById('slash-popup')!.classList.contains('show')).toBe(true);
    // The host query is debounced 250ms.
    await new Promise((r) => setTimeout(r, 300));
    const q = sent.find((m) => m.type === 'fileQuery');
    expect(q).toBeDefined();
    expect((q as unknown as { query: string }).query).toBe('');
    post({
      type: 'fileResults',
      query: '',
      files: [
        { rel: 'src/foo.ts', abs: '/ws/src/foo.ts' },
        { rel: 'src/bar.ts', abs: '/ws/src/bar.ts' },
      ],
    } as unknown as HostMsg);
    const items = dom.window.document.querySelectorAll('#slash-popup .slash-item');
    expect(items.length).toBe(3); // 2 files + Browse… row
    expect(items[0].textContent).toContain('src/foo.ts');
    expect(items[0].textContent).toContain('@src/foo.ts'); // reference form label
    expect(items[2].textContent).toContain('Browse');
    // Enter selects the highlighted file (absolute path) and closes the popup.
    input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(input.value).toBe('@/ws/src/foo.ts');
    expect(dom.window.document.getElementById('slash-popup')!.classList.contains('show')).toBe(false);
  });

  it('@file prefix selects the attach form (inserts @file <abs>)', async () => {
    const { dom, sent, post, input } = bootWebview();
    input.value = '@file ';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    expect(dom.window.document.getElementById('slash-popup')!.classList.contains('show')).toBe(true);
    await new Promise((r) => setTimeout(r, 300));
    post({
      type: 'fileResults',
      query: '',
      files: [{ rel: 'data/report.pdf', abs: '/ws/data/report.pdf' }],
    } as unknown as HostMsg);
    const items = dom.window.document.querySelectorAll('#slash-popup .slash-item');
    expect(items[0].textContent).toContain('@file data/report.pdf'); // attach form label
    input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(input.value).toBe('@file /ws/data/report.pdf');
    expect(sent.some((m) => m.type === 'fileQuery')).toBe(true);
  });

  it('@ works mid-line and replaces only the mention token', async () => {
    const { dom, sent, post, input } = bootWebview();
    input.value = 'please check @CHAN';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    expect(dom.window.document.getElementById('slash-popup')!.classList.contains('show')).toBe(true);
    await new Promise((r) => setTimeout(r, 300));
    const q = sent.find((m) => m.type === 'fileQuery');
    expect((q as unknown as { query: string }).query).toBe('CHAN');
    post({
      type: 'fileResults',
      query: 'CHAN',
      files: [{ rel: 'CHANGELOG.md', abs: '/ws/CHANGELOG.md' }],
    } as unknown as HostMsg);
    input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(input.value).toBe('please check @/ws/CHANGELOG.md');
  });

  it('Browse… row posts browse; browseResult inserts a @<path> reference', async () => {
    const { dom, sent, post, input } = bootWebview();
    input.value = 'look at @';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 300));
    post({ type: 'fileResults', query: '', files: [] } as unknown as HostMsg);
    const items = dom.window.document.querySelectorAll('#slash-popup .slash-item');
    const browse = Array.from(items).find((el) => el.textContent?.includes('Browse'));
    expect(browse).toBeDefined();
    (browse as HTMLElement).click();
    expect(sent.some((m) => m.type === 'browse')).toBe(true);
    post({ type: 'browseResult', path: '/opt/data/archive' } as unknown as HostMsg);
    expect(input.value).toBe('look at @/opt/data/archive');
  });

  it('insertTokens appends @file tokens on their own lines', () => {
    const { dom, post, input } = bootWebview();
    input.value = 'check this';
    post({ type: 'insertTokens', tokens: ['@file /tmp/a.zip', '@file /tmp/b.pdf'] } as unknown as HostMsg);
    expect(input.value).toBe('check this\n@file /tmp/a.zip\n@file /tmp/b.pdf');
    post({ type: 'insertTokens', tokens: ['@file /tmp/c.csv'] } as unknown as HostMsg);
    expect(input.value).toBe('check this\n@file /tmp/a.zip\n@file /tmp/b.pdf\n@file /tmp/c.csv');
  });

  it('dropping a non-image file appends an @file attach token', () => {
    const { dom, input } = bootWebview();
    const file = { name: 'bundle.zip', type: 'application/zip', path: '/tmp/bundle.zip' };
    const ev = new dom.window.Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'dataTransfer', { value: { files: [file], types: ['Files'] } });
    dom.window.document.dispatchEvent(ev);
    expect(input.value).toBe('@file /tmp/bundle.zip');
  });

  it('dropping a file from the Explorer (text/uri-list) appends attach tokens', () => {
    const { dom, input } = bootWebview();
    const uris = 'file:///workspace/src/extension.ts\r\nfile:///workspace/README.md\r\n';
    const ev = new dom.window.Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'dataTransfer', {
      value: { files: [], types: ['text/uri-list'], getData: (t: string) => (t === 'text/uri-list' ? uris : '') },
    });
    dom.window.document.dispatchEvent(ev);
    expect(input.value).toBe('@file /workspace/src/extension.ts\n@file /workspace/README.md');
  });

  it('decodes and strips fragments from uri-list entries', () => {
    const { dom, input } = bootWebview();
    const uris = 'file:///workspace/my%20file.txt#L3,5\r\n';
    const ev = new dom.window.Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'dataTransfer', {
      value: { files: [], types: ['text/uri-list'], getData: (t: string) => (t === 'text/uri-list' ? uris : '') },
    });
    dom.window.document.dispatchEvent(ev);
    expect(input.value).toBe('@file /workspace/my file.txt');
  });

  it('a host-filesystem drop stripped by remote VS Code shows a note, not silence', () => {
    const { dom, input } = bootWebview();
    const ev = new dom.window.Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'dataTransfer', {
      value: { files: [], types: ['Files'], getData: () => '' },
    });
    dom.window.document.dispatchEvent(ev);
    expect(input.value).toBe('');
    const messages = dom.window.document.getElementById('messages')!;
    expect(messages.textContent).toContain('host filesystem');
    expect(messages.textContent).toContain('paperclip');
  });

  it('dropping an image file does not insert an attach token (chips flow)', () => {
    const { dom, input } = bootWebview();
    const file = { name: 'pixel.png', type: 'image/png', path: '/tmp/pixel.png' };
    const ev = new dom.window.Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'dataTransfer', { value: { files: [file] } });
    dom.window.document.dispatchEvent(ev);
    expect(input.value).toBe('');
  });

  it('attach button posts attachDialog', () => {
    const { dom, sent } = bootWebview();
    const btn = dom.window.document.getElementById('attach-btn') as HTMLButtonElement;
    btn.click();
    expect(sent.some((m) => m.type === 'attachDialog')).toBe(true);
  });

  it('remote endpoint: attach button is disabled with an explanatory tooltip', () => {
    const { dom, post } = bootWebview();
    post({ type: 'state', remote: true, baseUrl: 'http://10.0.0.5:8642' } as unknown as HostMsg);
    const btn = dom.window.document.getElementById('attach-btn') as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.title).toContain('remote');
  });

  it('remote endpoint: dropping a non-image file shows a note, no token', () => {
    const { dom, post, input } = bootWebview();
    post({ type: 'state', remote: true, baseUrl: 'http://10.0.0.5:8642' } as unknown as HostMsg);
    const file = { name: 'bundle.zip', type: 'application/zip', path: '/tmp/bundle.zip' };
    const ev = new dom.window.Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'dataTransfer', { value: { files: [file], types: ['Files'] } });
    dom.window.document.dispatchEvent(ev);
    expect(input.value).toBe('');
    expect(dom.window.document.getElementById('messages')!.textContent).toContain('remote endpoints');
  });

  it('remote endpoint: Explorer drag (uri-list) is blocked with a note', () => {
    const { dom, post, input } = bootWebview();
    post({ type: 'state', remote: true, baseUrl: 'http://10.0.0.5:8642' } as unknown as HostMsg);
    const uris = 'file:///workspace/src/extension.ts\r\n';
    const ev = new dom.window.Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'dataTransfer', {
      value: { files: [], types: ['text/uri-list'], getData: (t: string) => (t === 'text/uri-list' ? uris : '') },
    });
    dom.window.document.dispatchEvent(ev);
    expect(input.value).toBe('');
    expect(dom.window.document.getElementById('messages')!.textContent).toContain('remote endpoints');
  });

  it('remote endpoint: dropped images still flow to chips (inline mode)', () => {
    const { dom, post, input } = bootWebview();
    post({ type: 'state', remote: true, baseUrl: 'http://10.0.0.5:8642' } as unknown as HostMsg);
    const file = { name: 'pixel.png', type: 'image/png', path: '/tmp/pixel.png' };
    const ev = new dom.window.Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'dataTransfer', { value: { files: [file], types: ['Files'] } });
    dom.window.document.dispatchEvent(ev);
    expect(input.value).toBe('');
    expect(dom.window.document.getElementById('messages')!.textContent).not.toContain('remote endpoints');
  });

  it('adds a copy button to the thinking block', () => {
    const { dom, post } = bootWebview();
    post({
      type: 'messages',
      sessionId: 's1',
      messages: [{ role: 'assistant', content: 'answer', reasoning_content: 'hidden chain of thought' }],
    } as unknown as HostMsg);
    const t = dom.window.document.querySelector('.thinking');
    expect(t).not.toBeNull();
    expect(t!.querySelector('.thinking-copy')).not.toBeNull();
  });

  it('adds a copy button to rendered code blocks', () => {
    const { dom, post } = bootWebview();
    post({
      type: 'messages',
      sessionId: 's1',
      messages: [{ role: 'assistant', content: '```js\nconst x = 1;\n```' }],
    } as unknown as HostMsg);
    const pre = dom.window.document.querySelector('#messages pre');
    expect(pre).not.toBeNull();
    expect(pre!.querySelector('.copy-btn')).not.toBeNull();
  });

  it('stream:ended without error does not surface an error note', () => {
    const { dom, post } = bootWebview();
    post({ type: 'stream', event: { type: 'run.started' } } as unknown as HostMsg);
    post({ type: 'stream:ended', sessionId: 's1' } as unknown as HostMsg);
    const messages = dom.window.document.getElementById('messages')!;
    expect(messages.textContent.toLowerCase()).not.toContain('error');
    expect(messages.textContent.toLowerCase()).not.toContain('aborted');
  });

  it('renders the sync banner for an outdated report', () => {
    const { dom, post } = bootWebview();
    post({
      type: 'sync',
      report: {
        status: 'outdated',
        checkedAt: Date.now(),
        hermesVersion: '0.18.0',
        pluginVersion: '0.1.0',
        pluginMinVersion: '0.20.0',
        versionCompare: -1,
        missingRequiredFeatures: ['session_chat_streaming'],
        missingRequiredEndpoints: [],
        unknownFeatures: [],
        presentOptionalFeatures: [],
        messages: ['Hermes 0.18.0 — 1 of 15 features VSHermes needs are unavailable: session_chat_streaming. Upgrade Hermes to 0.20.0+.'],
      },
    });
    const banner = dom.window.document.getElementById('sync-banner')!;
    expect(banner.classList.contains('show')).toBe(true);
    expect(banner.textContent).toContain('Upgrade Hermes to');
  });

  it('renders the sync banner for an OK report (visible confirmation)', () => {
    const { dom, post } = bootWebview();
    post({
      type: 'sync',
      report: {
        status: 'ok',
        checkedAt: Date.now(),
        hermesVersion: '0.20.0',
        pluginVersion: '0.1.0',
        pluginMinVersion: '0.20.0',
        versionCompare: 0,
        missingRequiredFeatures: [],
        missingRequiredEndpoints: [],
        unknownFeatures: [],
        presentOptionalFeatures: [],
        messages: ['Aligned with Hermes 0.20.0.'],
      },
    });
    const banner = dom.window.document.getElementById('sync-banner')!;
    expect(banner.classList.contains('show')).toBe(true);
    expect(banner.classList.contains('ok')).toBe(true);
    expect(banner.textContent).toContain('VSHermes 0.1.0 · Hermes 0.20.0');
    expect(banner.textContent).not.toContain('all features available');
  });

  it('renders the sync banner green for an untested report (version below minimum, nothing missing)', () => {
    const { dom, post } = bootWebview();
    post({
      type: 'sync',
      report: {
        status: 'untested',
        checkedAt: Date.now(),
        hermesVersion: '0.18.0',
        pluginVersion: '0.1.0',
        pluginMinVersion: '0.20.0',
        versionCompare: -1,
        missingRequiredFeatures: [],
        missingRequiredEndpoints: [],
        unknownFeatures: [],
        presentOptionalFeatures: [],
        messages: ['Hermes 0.18.0 is older than the version VSHermes 0.1.0 was verified against (0.20.0)'],
      },
    });
    const banner = dom.window.document.getElementById('sync-banner')!;
    expect(banner.classList.contains('show')).toBe(true);
    expect(banner.classList.contains('ok')).toBe(true);
    expect(banner.textContent).toContain('below the verified minimum');
  });

  it('open slash picker on / and select an action', () => {
    const { dom, sent, input } = bootWebview();
    input.value = '/new';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    const popup = dom.window.document.getElementById('slash-popup')!;
    expect(popup.classList.contains('show')).toBe(true);
    // select the first item (Enter on the popup)
    keydown(dom.window, 'Enter');
    expect(sent.some((m) => m.type === 'newSession')).toBe(true);
  });

  it('blocks a typed TUI-only command with a note and never sends it', () => {
    const { dom, sent, input } = bootWebview();
    input.value = '/compress';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    // The popup is open but empty (compress is not in the catalog) — Enter
    // must fall through to the send path, where the guard blocks it.
    keydown(dom.window, 'Enter');
    expect(sent.some((m) => m.type === 'send')).toBe(false);
    const note = dom.window.document.getElementById('messages')!.querySelector('.error-note');
    expect(note?.textContent).toContain('only available in the Hermes TUI');
    expect(input.value).toBe('');
  });

  it('surfaces a server-side run failure (error event) as a red note', () => {
    const { dom, post } = bootWebview();
    post({ type: 'stream', event: { type: 'run.started' } } as unknown as HostMsg);
    post({ type: 'stream', event: { type: 'error', message: 'upstream timeout after 60s' } } as unknown as HostMsg);
    const messages = dom.window.document.getElementById('messages')!;
    const note = messages.querySelector('.error-note');
    expect(note).not.toBeNull();
    expect(note!.textContent).toContain('upstream timeout after 60s');
  });

  it('surfaces a run.failed event as a red note', () => {
    const { dom, post } = bootWebview();
    post({ type: 'stream', event: { type: 'run.started' } } as unknown as HostMsg);
    post({ type: 'stream', event: { type: 'run.failed', error: 'agent run failed: provider 401' } } as unknown as HostMsg);
    const messages = dom.window.document.getElementById('messages')!;
    const note = messages.querySelector('.error-note');
    expect(note).not.toBeNull();
    expect(note!.textContent).toContain('provider 401');
  });

  it('surfaces a failed-before-delivery turn (assistant.completed with no deltas) as a red note', () => {
    const { dom, post } = bootWebview();
    post({ type: 'state', sessionId: 's1', connected: true, baseUrl: 'http://127.0.0.1:8642', slashCommands: [] } as unknown as HostMsg);
    post({ type: 'stream', event: { type: 'run.started' } } as unknown as HostMsg);
    post({ type: 'stream', event: { type: 'message.started', message_id: 'm1' } } as unknown as HostMsg);
    post({
      type: 'stream',
      event: {
        type: 'assistant.completed',
        message_id: 'm1',
        content:
          'Error code: 400 - The supported API model names are deepseek-v4-pro, deepseek-v4-flash, and deepseek-v4-flash-vision-exp, but you passed poolside/laguna-xs-2.1:free.',
        completed: true,
        partial: false,
        interrupted: false,
      },
    } as unknown as HostMsg);
    const messages = dom.window.document.getElementById('messages')!;
    const note = messages.querySelector('.error-note');
    expect(note).not.toBeNull();
    expect(note!.textContent).toContain('poolside/laguna-xs-2.1:free');
    // The empty bubble message.started created is dropped — no ghost reply.
    expect(messages.querySelector('.msg.assistant')).toBeNull();
  });

  it('does not flag a normally streamed turn as a failure', () => {
    const { dom, post } = bootWebview();
    post({ type: 'state', sessionId: 's1', connected: true, baseUrl: 'http://127.0.0.1:8642', slashCommands: [] } as unknown as HostMsg);
    post({ type: 'stream', event: { type: 'run.started' } } as unknown as HostMsg);
    post({ type: 'stream', event: { type: 'message.started', message_id: 'm1' } } as unknown as HostMsg);
    post({ type: 'stream', event: { type: 'assistant.delta', message_id: 'm1', delta: 'hello' } } as unknown as HostMsg);
    post({
      type: 'stream',
      event: {
        type: 'assistant.completed',
        message_id: 'm1',
        content: 'hello',
        completed: true,
        partial: false,
        interrupted: false,
      },
    } as unknown as HostMsg);
    const messages = dom.window.document.getElementById('messages')!;
    expect(messages.querySelector('.error-note')).toBeNull();
    expect(messages.textContent).toContain('hello');
  });

  it('keeps the failure note across the post-run transcript rebuild', () => {
    const { dom, post } = bootWebview();
    post({ type: 'state', sessionId: 's1', connected: true, baseUrl: 'http://127.0.0.1:8642', slashCommands: [] } as unknown as HostMsg);
    post({ type: 'stream', event: { type: 'run.started' } } as unknown as HostMsg);
    post({ type: 'stream', event: { type: 'message.started', message_id: 'm1' } } as unknown as HostMsg);
    post({
      type: 'stream',
      event: {
        type: 'assistant.completed',
        message_id: 'm1',
        content: 'Error code: 400 - invalid model poolside/laguna-xs-2.1:free',
        completed: true,
        partial: false,
        interrupted: false,
      },
    } as unknown as HostMsg);
    // The host re-posts the transcript after every run
    // (refreshSessionAfterRun); the failed turn was never persisted
    // server-side, so the list contains only the user message.
    post({
      type: 'messages',
      sessionId: 's1',
      messages: [{ id: '1', role: 'user', content: 'Does this model work?' }],
    } as unknown as HostMsg);
    const messages = dom.window.document.getElementById('messages')!;
    const note = messages.querySelector('.error-note');
    expect(note).not.toBeNull();
    expect(note!.textContent).toContain('invalid model');
  });

  it('anchors the failure note directly under the user message that failed', () => {
    const { dom, post } = bootWebview();
    post({ type: 'state', sessionId: 's1', connected: true, baseUrl: 'http://127.0.0.1:8642', slashCommands: [] } as unknown as HostMsg);
    // Send a message, then a second one — the failure must attach to the
    // message that caused it, not the transcript bottom.
    post({
      type: 'messages',
      sessionId: 's1',
      messages: [
        { id: '1', role: 'user', content: 'first message' },
        { id: '2', role: 'user', content: 'second message' },
      ],
    } as unknown as HostMsg);
    post({ type: 'stream', event: { type: 'run.started' } } as unknown as HostMsg);
    post({ type: 'stream', event: { type: 'message.started', message_id: 'm2' } } as unknown as HostMsg);
    post({
      type: 'stream',
      event: {
        type: 'assistant.completed',
        message_id: 'm2',
        content: 'API call failed after 3 retries: Connection error.',
        completed: true,
        partial: false,
        interrupted: false,
      },
    } as unknown as HostMsg);
    const messages = dom.window.document.getElementById('messages')!;
    const users = Array.from(messages.querySelectorAll('.msg.user .bubble'));
    expect(users.map((u) => u.textContent)).toEqual(['first message', 'second message']);
    // The error note must sit between the second user message and any
    // later content — i.e. after "second message", not after "first".
    const second = users[1]!.parentElement!.parentElement!; // .msg.user wrapper
    const note = second.nextElementSibling;
    expect(note?.classList.contains('error-note')).toBe(true);
    expect(note!.textContent).toContain('Connection error');
  });

  it('clears failure notes when switching to a different session', () => {
    const { dom, post } = bootWebview();
    post({ type: 'state', sessionId: 's1', connected: true, baseUrl: 'http://127.0.0.1:8642', slashCommands: [] } as unknown as HostMsg);
    post({ type: 'stream', event: { type: 'run.started' } } as unknown as HostMsg);
    post({ type: 'stream', event: { type: 'message.started', message_id: 'm1' } } as unknown as HostMsg);
    post({
      type: 'stream',
      event: {
        type: 'assistant.completed',
        message_id: 'm1',
        content: 'Error code: 400 - invalid model',
        completed: true,
        partial: false,
        interrupted: false,
      },
    } as unknown as HostMsg);
    expect(dom.window.document.getElementById('messages')!.querySelector('.error-note')).not.toBeNull();
    // /new → the host posts state for a fresh session; the old session's
    // failure notes must not follow.
    post({ type: 'state', sessionId: 's2', connected: true, baseUrl: 'http://127.0.0.1:8642', slashCommands: [] } as unknown as HostMsg);
    expect(dom.window.document.getElementById('messages')!.querySelector('.error-note')).toBeNull();
  });

  it('clears the streaming state when the run errors (send button reverts to Send)', () => {
    const { dom, post, sendBtn } = bootWebview();
    post({ type: 'stream', event: { type: 'run.started' } } as unknown as HostMsg);
    expect(sendBtn.textContent).toBe('■');
    post({ type: 'stream', event: { type: 'error', message: 'boom' } } as unknown as HostMsg);
    expect(sendBtn.textContent).toBe('➤');
  });

  it('treats run.interrupted as the end of the turn, not as a hang', () => {
    const { dom, post, sendBtn } = bootWebview();
    post({ type: 'stream', event: { type: 'run.started' } } as unknown as HostMsg);
    // While streaming the button is the Stop control (title carries the verb).
    expect(sendBtn.title).toBe('Stop');
    post({ type: 'stream', event: { type: 'run.interrupted', message: 'gateway shutdown' } } as unknown as HostMsg);
    const messages = dom.window.document.getElementById('messages')!;
    // Back to Send, and no red verdict invented from a restart.
    expect(sendBtn.title).toBe('Send');
    expect(messages.querySelector('.error-note')).toBeNull();
  });

  it('notes a cancelled run without an error style', () => {
    const { dom, post } = bootWebview();
    post({ type: 'stream', event: { type: 'run.started' } } as unknown as HostMsg);
    post({ type: 'stream', event: { type: 'run.cancelled' } } as unknown as HostMsg);
    const messages = dom.window.document.getElementById('messages')!;
    expect(messages.querySelector('.error-note')).toBeNull();
    expect(messages.querySelector('.info-note')?.textContent).toContain('cancelled');
  });

  it('shows a "still working" info note when the stream stalls', () => {
    const { dom, post } = bootWebview();
    post({ type: 'stream', event: { type: 'run.started' } } as unknown as HostMsg);
    post({ type: 'stream:stalled' } as unknown as HostMsg);
    const messages = dom.window.document.getElementById('messages')!;
    const note = messages.querySelector('.info-note');
    expect(note).not.toBeNull();
    expect(note!.textContent).toContain('Still working');
    // Not a verdict — no error styling.
    expect(messages.querySelector('.error-note')).toBeNull();
  });

  it('keeps a single stall note and clears it on real progress', () => {
    const { dom, post } = bootWebview();
    post({ type: 'stream', event: { type: 'run.started' } } as unknown as HostMsg);
    post({ type: 'stream:stalled' } as unknown as HostMsg);
    const messages = dom.window.document.getElementById('messages')!;
    expect(messages.querySelectorAll('.info-note')).toHaveLength(1);
    // Re-posted stalls replace (not stack) the note; no verdict styling.
    post({ type: 'stream:stalled' } as unknown as HostMsg);
    expect(messages.querySelectorAll('.info-note')).toHaveLength(1);
    expect(messages.querySelectorAll('.error-note')).toHaveLength(0);
    expect(messages.querySelector('.info-note')!.textContent).toContain('Still working');
    // A real delta means progress — the stall note disappears.
    post({ type: 'stream', event: { type: 'assistant.delta', delta: 'hi' } } as unknown as HostMsg);
    expect(messages.querySelector('.error-note')).toBeNull();
    expect(messages.querySelector('.info-note')).toBeNull();
  });

  it('offers one button for a lost outcome, and sends one acknowledgement', () => {
    const { dom, post, sent } = bootWebview();
    post({
      type: 'action',
      id: 'resolve-unknown:run_x',
      label: 'Acknowledge',
      text: 'This turn was interrupted when the gateway restarted.',
    } as unknown as HostMsg);
    const messages = dom.window.document.getElementById('messages')!;
    const note = messages.querySelector('.action-note');
    expect(note).not.toBeNull();
    expect(note!.textContent).toContain('interrupted when the gateway restarted');
    const btn = note!.querySelector('button') as HTMLButtonElement;
    expect(btn.textContent).toBe('Acknowledge');

    btn.click();
    btn.click(); // a double-click must not send two acknowledgements
    const clicks = sent.filter((m) => (m as { type: string }).type === 'actionClick');
    expect(clicks).toHaveLength(1);
    expect((clicks[0] as unknown as { id: string }).id).toBe('resolve-unknown:run_x');
  });

  it('replaces a previous action card instead of stacking them', () => {
    const { dom, post } = bootWebview();
    post({ type: 'action', id: 'a1', label: 'Acknowledge', text: 'first' } as unknown as HostMsg);
    post({ type: 'action', id: 'a2', label: 'Acknowledge', text: 'second' } as unknown as HostMsg);
    const messages = dom.window.document.getElementById('messages')!;
    expect(messages.querySelectorAll('.action-note')).toHaveLength(1);
    expect(messages.querySelector('.action-note')!.textContent).toContain('second');
  });

  it('drops the stall note when the run finishes — a finished run is not still working', () => {
    const { dom, post } = bootWebview();
    const base = {
      type: 'state',
      connected: true,
      baseUrl: 'http://127.0.0.1:8642',
      remote: false,
      syncReport: null,
      sessionId: 's1',
      model: 'm1',
      sessions: [],
      slashCommands: [],
      steerAvailable: false,
      maxImageBytes: 8388608,
      maxImageDimension: 4096,
    };
    post({ ...base, sessionId: 's1' } as unknown as HostMsg);
    post({
      type: 'messages',
      sessionId: 's1',
      messages: [{ role: 'user', content: 'first message' }],
    } as unknown as HostMsg);
    post({ type: 'stream', event: { type: 'run.started' } } as unknown as HostMsg);
    post({ type: 'stream:stalled' } as unknown as HostMsg);
    const messages = dom.window.document.getElementById('messages')!;
    expect(messages.querySelector('.info-note')?.textContent).toContain('Still working');

    // The run ends while the note is up: it must go, not be written down.
    post({ type: 'stream', event: { type: 'done' } } as unknown as HostMsg);
    expect(messages.querySelector('.info-note')).toBeNull();

    post({ type: 'stream:ended', sessionId: 's1' } as unknown as HostMsg);
    expect(messages.querySelector('.info-note')).toBeNull();
    expect(messages.querySelector('.error-note')).toBeNull();

    // And it must not reappear through the post-run transcript rebuild.
    post({
      type: 'messages',
      sessionId: 's1',
      messages: [{ role: 'user', content: 'first message' }],
    } as unknown as HostMsg);
    expect(messages.querySelector('.info-note')).toBeNull();
    const text = messages.textContent ?? '';
    expect(text).not.toContain('Still working');
    expect(text).toContain('first message');
  });

  it('keeps a stall note off the transcript when the stream drops mid-run', () => {
    const { dom, post } = bootWebview();
    post({ type: 'stream', event: { type: 'run.started' } } as unknown as HostMsg);
    post({ type: 'stream:stalled' } as unknown as HostMsg);
    post({ type: 'stream:ended', sessionId: 's1', error: 'connection lost' } as unknown as HostMsg);
    const messages = dom.window.document.getElementById('messages')!;
    // The error note explains what happened; a stale "Still working" next to it
    // would contradict it.
    expect(messages.querySelector('.error-note')?.textContent).toContain('connection lost');
    expect(messages.textContent ?? '').not.toContain('Still working');
  });
});
