/**
 * Host for the reload harness.
 *
 * Runs the REAL extension code (src/extension.ts, its providers, its API
 * client) against a REAL Hermes gateway, with only the VS Code edges faked.
 * An "activation" is one window; dropping it and activating again with the
 * same state store is a window reload — which is the thing that kept breaking
 * and that nobody had ever executed headlessly.
 */
import { build } from 'esbuild';
import * as fs from 'node:fs';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';

const ROOT = path.resolve(__dirname, '../..');

interface HostMessage {
  type: string;
  [key: string]: unknown;
}

class Memento {
  constructor(private readonly store: Map<string, unknown>) {}
  get<T>(key: string, fallback?: T): T | undefined {
    return (this.store.has(key) ? this.store.get(key) : fallback) as T | undefined;
  }
  update(key: string, value: unknown): Promise<void> {
    if (value === undefined) this.store.delete(key);
    else this.store.set(key, value);
    return Promise.resolve();
  }
  keys(): readonly string[] {
    return [...this.store.keys()];
  }
  setKeysForSync(): void {
    // no-op
  }
}

export interface FakeWebview {
  /** Everything the extension posted to the webview, in order. */
  posts: HostMessage[];
  /** Send a message to the extension, as the webview script would. */
  send(msg: HostMessage): void;
  /** Simulate the webview/window going away. */
  destroy(): void;
  html(): string;
}

export class Activation {
  private msgCb: ((m: HostMessage) => void) | null = null;
  private disposeCbs: (() => void)[] = [];
  private htmlSource = '';
  private disposed = false;

  constructor(
    readonly instance: { currentSessionId: string | null; isConnected: boolean },
    readonly webview: FakeWebview,
    /** The SAME array the fake webview writes to — not a copy. */
    readonly posts: HostMessage[],
  ) {}

  /** Run the activation lifecycle the way VS Code does: resolve, then 'ready'. */
  async start(): Promise<void> {
    this.webview.send({ type: 'ready' });
    await this.waitFor(() => this.instance.isConnected, 20_000, 'gateway connection');
  }

  send(msg: HostMessage): void {
    this.msgCb?.(msg);
  }

  /** How the harness registers the webview's message sink. */
  bindSend(cb: (m: HostMessage) => void): void {
    this.msgCb = cb;
  }

  onDestroy(cb: () => void): void {
    this.disposeCbs.push(cb);
  }

  async waitFor(pred: () => boolean, timeoutMs = 30_000, what = 'condition'): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (pred()) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`timed out waiting for ${what}`);
  }

  streamEvents(): HostMessage[] {
    return this.posts.filter((p) => p.type === 'stream').map((p) => p.event as HostMessage);
  }

  notes(): string[] {
    return this.posts.filter((p) => p.type === 'sessionNote').map((p) => String(p.text));
  }

  infos(): string[] {
    return this.posts.filter((p) => p.type === 'info').map((p) => String(p.text));
  }

  errors(): string[] {
    return this.posts.filter((p) => p.type === 'error').map((p) => String(p.message));
  }

  /** One window going away: streams abort, timers stop, webview disposes. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const inst = this.instance as unknown as { stream?: { abort(): void } | null };
    inst.stream?.abort();
    for (const cb of this.disposeCbs) cb();
    for (const sub of this.subscriptions) sub.dispose();
  }

  subscriptions: { dispose(): void }[] = [];
}

export interface HarnessBundle {
  activate(ctx: unknown): Activation['instance'] & { dispose?: () => void };
  deactivate(): void;
  __harness: {
    config: Record<string, unknown>;
    clipboard: string;
    outputChannels: Map<string, { lines: string[] }>;
    webviewProviders: Map<string, { resolveWebviewView(view: unknown): void }>;
    commands: Map<string, (...args: unknown[]) => unknown>;
    messages: { level: string; text: string }[];
  };
}

let cached: HarnessBundle | null = null;

/** Build (once) and load the extension with the fake vscode module. */
export async function loadBundle(): Promise<HarnessBundle> {
  if (cached) return cached;
  const outDir = path.join(ROOT, 'dist', 'harness');
  fs.mkdirSync(outDir, { recursive: true });
  const outfile = path.join(outDir, 'extension.harness.cjs');
  await build({
    entryPoints: [path.join(ROOT, 'test/harness/bundleEntry.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    outfile,
    logLevel: 'error',
    plugins: [
      {
        name: 'vscode-stub',
        setup(b) {
          b.onResolve({ filter: /^vscode$/ }, () => ({ path: path.join(ROOT, 'test/harness/vscode.ts') }));
        },
      },
    ],
  });
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  cached = require(outfile) as HarnessBundle;
  return cached;
}

export interface HostOptions {
  /** Shared across activations: models the VS Code server holding the state. */
  store: Map<string, unknown>;
  secrets: Map<string, string>;
  /** Where globalStorageUri points. Defaults to dist/harness/storage. */
  storageDir?: string;
}

/** One window. Call .activate() to open it. */
export class Host {
  readonly store: Map<string, unknown>;
  readonly secrets: Map<string, string>;
  readonly storageDir: string;

  constructor(private readonly bundle: HarnessBundle, opts: HostOptions) {
    this.store = opts.store;
    this.secrets = opts.secrets;
    this.storageDir = opts.storageDir ?? path.join(ROOT, 'dist', 'harness', 'storage');
  }

  async activate(): Promise<Activation> {
    const posts: HostMessage[] = [];
    let msgCb: ((m: HostMessage) => void) | null = null;
    const disposeCbs: (() => void)[] = [];
    let htmlSource = '';

    const webview = {
      options: {},
      cspSource: 'vscode-resource:',
      asWebviewUri: (u: unknown) => u,
      postMessage: (m: HostMessage) => {
        posts.push(m);
        return Promise.resolve(true);
      },
      onDidReceiveMessage: (cb: (m: HostMessage) => void) => {
        msgCb = cb;
        return { dispose: () => undefined };
      },
      get html() {
        return htmlSource;
      },
      set html(v: string) {
        htmlSource = v;
      },
    };

    const view = {
      webview,
      visible: true,
      show: () => undefined,
      badge: undefined,
      title: '',
      description: undefined,
      onDidDispose: (cb: () => void) => {
        disposeCbs.push(cb);
        return { dispose: () => undefined };
      },
      onDidChangeVisibility: () => ({ dispose: () => undefined }),
    };

    const subscriptions: { dispose(): void }[] = [];
    const extensionUri = { scheme: 'file', path: ROOT, fsPath: ROOT, toString: () => `file://${ROOT}` };
    const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { version: string; name: string };
    const ctx = {
      subscriptions,
      extensionUri,
      extensionPath: ROOT,
      // The controller reads its own version from here.
      extension: {
        id: 'synapticity.vsh-hermes',
        extensionUri,
        extensionPath: ROOT,
        packageJSON: pkg,
        isActive: true,
        exports: undefined,
        activate: () => Promise.resolve(),
      },
      globalState: new Memento(this.store),
      workspaceState: new Memento(new Map<string, unknown>()),
      secrets: {
        get: (k: string) => Promise.resolve(this.secrets.get(k)),
        store: (k: string, v: string) => {
          this.secrets.set(k, v);
          return Promise.resolve();
        },
        delete: (k: string) => {
          this.secrets.delete(k);
          return Promise.resolve();
        },
        onDidChange: () => ({ dispose: () => undefined }),
      },
      globalStorageUri: { scheme: 'file', path: this.storageDir, fsPath: this.storageDir },
      asAbsolutePath: (p: string) => path.join(ROOT, p),
      extensionMode: 3,
    };

    const instance = this.bundle.activate(ctx);

    // Resolve the chat view the way VS Code does when the panel becomes visible.
    const provider = this.bundle.__harness.webviewProviders.get('vsh.hermes.chat');
    if (!provider) throw new Error('the extension did not register the chat webview');
    provider.resolveWebviewView(view);

    const fake: FakeWebview = {
      posts,
      send: (m) => msgCb?.(m),
      destroy: () => disposeCbs.forEach((cb) => cb()),
      html: () => htmlSource,
    };
    const activation = new Activation(instance as unknown as Activation['instance'], fake, posts);
    activation.bindSend((m) => msgCb?.(m));
    activation.subscriptions = subscriptions;
    activation.onDestroy(() => disposeCbs.forEach((cb) => cb()));
    return activation;
  }
}

/** The extension's own log lines, for assertions that name the step taken. */
export function logLines(bundle: HarnessBundle): string[] {
  return bundle.__harness.outputChannels.get('VSHermes')?.lines ?? [];
}
