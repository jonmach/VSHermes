/**
 * A `vscode` module for the reload harness.
 *
 * It is bundled in place of the real module (esbuild alias), so the extension's
 * real code runs unmodified: the controller, the chat view provider, the API
 * client, the globalState writes. Only the VS Code edges are faked, and the
 * fakes record what the extension did — posts to the webview, log lines,
 * commands, configuration.
 *
 * Deliberately NOT a catch-all Proxy: a missing export must fail loudly at
 * bundle time, because a silently missing API is how a harness lies.
 */

export interface Recorded<T = unknown> {
  dispose(): void;
  fire?: (data: T) => void;
}

/** Everything the harness reads afterwards. */
export const __harness = {
  outputChannels: new Map<string, { lines: string[] }>(),
  webviewProviders: new Map<string, { resolveWebviewView(view: unknown): void }>(),
  treeViews: new Map<string, unknown>(),
  commands: new Map<string, (...args: unknown[]) => unknown>(),
  messages: [] as { level: string; text: string }[],
  config: {} as Record<string, unknown>,
  clipboard: '',
};

export class Disposable {
  constructor(private readonly fn: () => void) {}
  dispose(): void {
    this.fn();
  }
  static from(...items: { dispose(): void }[]): Disposable {
    return new Disposable(() => items.forEach((i) => i.dispose()));
  }
}

export class EventEmitter<T> {
  private listeners: ((e: T) => void)[] = [];
  readonly event = (listener: (e: T) => void): Disposable => {
    this.listeners.push(listener);
    return new Disposable(() => {
      this.listeners = this.listeners.filter((l) => l !== listener);
    });
  };
  fire(data: T): void {
    for (const l of [...this.listeners]) l(data);
  }
  dispose(): void {
    this.listeners = [];
  }
}

export class Uri {
  constructor(
    readonly scheme: string,
    readonly path: string,
  ) {}
  get fsPath(): string {
    return this.path;
  }
  toString(): string {
    return `${this.scheme}://${this.path}`;
  }
  static file(p: string): Uri {
    return new Uri('file', p);
  }
  static parse(s: string): Uri {
    const m = /^([a-z+]+):\/\/(.*)$/i.exec(s);
    return m ? new Uri(m[1], m[2]) : new Uri('file', s);
  }
  static joinPath(base: Uri, ...parts: string[]): Uri {
    const joined = [base.path.replace(/\/+$/, ''), ...parts].join('/');
    return new Uri(base.scheme, joined);
  }
}

export class TreeItem {
  label?: string;
  description?: string;
  tooltip?: string;
  contextValue?: string;
  iconPath?: unknown;
  collapsibleState?: number;
  command?: unknown;
  id?: string;
  resourceUri?: unknown;
  constructor(label?: string, collapsibleState?: number) {
    this.label = label;
    this.collapsibleState = collapsibleState;
  }
}

export class ThemeIcon {
  constructor(
    readonly id: string,
    readonly color?: ThemeColor,
  ) {}
}

export class ThemeColor {
  constructor(readonly id: string) {}
}

export class RelativePattern {
  constructor(
    readonly base: unknown,
    readonly pattern: string,
  ) {}
}

export class CancellationTokenSource {
  readonly token = { isCancellationRequested: false, onCancellationRequested: () => new Disposable(() => undefined) };
  cancel(): void {
    // no-op in the harness
  }
  dispose(): void {
    // no-op
  }
}

export const StatusBarAlignment = { Left: 1, Right: 2 };
export const ConfigurationTarget = { Global: 1, Workspace: 2, WorkspaceFolder: 3 };
export const TreeItemCollapsibleState = { None: 0, Collapsed: 1, Expanded: 2 };
export const ViewColumn = { Active: -1, Beside: -2, One: 1, Two: 2 };

function record(level: string, text: string): void {
  __harness.messages.push({ level, text });
}

export const window = {
  createOutputChannel(name: string) {
    const channel = { lines: [] as string[] };
    __harness.outputChannels.set(name, channel);
    return {
      name,
      appendLine: (s: string) => channel.lines.push(s),
      append: (s: string) => channel.lines.push(s),
      replace: (s: string) => channel.lines.push(s),
      clear: () => (channel.lines.length = 0),
      show: () => undefined,
      hide: () => undefined,
      dispose: () => undefined,
    };
  },
  registerWebviewViewProvider(id: string, provider: { resolveWebviewView(view: unknown): void }) {
    __harness.webviewProviders.set(id, provider);
    return new Disposable(() => __harness.webviewProviders.delete(id));
  },
  createTreeView(id: string, opts: unknown) {
    const view = { id, opts, dispose: () => undefined };
    __harness.treeViews.set(id, view);
    return view;
  },
  createStatusBarItem() {
    return { text: '', tooltip: '', command: undefined, show: () => undefined, hide: () => undefined, dispose: () => undefined };
  },
  showInformationMessage: (msg: string) => {
    record('info', msg);
    return Promise.resolve(undefined);
  },
  showWarningMessage: (msg: string) => {
    record('warn', msg);
    return Promise.resolve(undefined);
  },
  showErrorMessage: (msg: string) => {
    record('error', msg);
    return Promise.resolve(undefined);
  },
  showQuickPick: () => Promise.resolve(undefined),
  showInputBox: () => Promise.resolve(undefined),
  showOpenDialog: () => Promise.resolve(undefined),
  showSaveDialog: () => Promise.resolve(undefined),
  showTextDocument: () => Promise.resolve(undefined),
  withProgress: (_opts: unknown, task: (p: unknown) => unknown) =>
    Promise.resolve(task({ report: () => undefined })),
  get activeTextEditor() {
    return undefined;
  },
  onDidChangeTextEditorSelection: () => new Disposable(() => undefined),
};

export const workspace = {
  getConfiguration(_section?: string) {
    return {
      get<T>(key: string, fallback?: T): T | undefined {
        const v = __harness.config[key];
        return (v === undefined ? fallback : v) as T | undefined;
      },
      has: (key: string) => key in __harness.config,
      inspect: () => undefined,
      update: (key: string, value: unknown) => {
        __harness.config[key] = value;
        return Promise.resolve();
      },
    };
  },
  get workspaceFolders() {
    return [{ uri: Uri.file('/workspace'), name: 'workspace', index: 0 }];
  },
  onDidChangeConfiguration: () => new Disposable(() => undefined),
  onDidSaveTextDocument: () => new Disposable(() => undefined),
  findFiles: () => Promise.resolve([]),
  getWorkspaceFolder: () => ({ uri: Uri.file('/workspace'), name: 'workspace', index: 0 }),
  asRelativePath: (p: string) => p,
  fs: {
    readFile: () => Promise.resolve(new Uint8Array()),
    writeFile: () => Promise.resolve(),
    stat: () => Promise.resolve({ size: 0, mtime: 0 }),
  },
};

export const commands = {
  registerCommand(id: string, fn: (...args: unknown[]) => unknown) {
    __harness.commands.set(id, fn);
    return new Disposable(() => __harness.commands.delete(id));
  },
  executeCommand(id: string, ...args: unknown[]) {
    const fn = __harness.commands.get(id);
    return Promise.resolve(fn ? fn(...args) : undefined);
  },
  getCommands: () => Promise.resolve([...__harness.commands.keys()]),
};

export const env = {
  appName: 'VS Code (harness)',
  language: 'en',
  machineId: 'harness',
  clipboard: {
    readText: () => Promise.resolve(__harness.clipboard),
    writeText: (t: string) => {
      __harness.clipboard = t;
      return Promise.resolve();
    },
  },
  openExternal: () => Promise.resolve(true),
};

export const version = '1.85.0';

/** `vscode.extensions.getExtension(...).packageJSON` — the plugin reads its version. */
export const extensions = {
  getExtension(id: string) {
    if (!id.includes('vsh-hermes')) return undefined;
    const pkg = JSON.parse(
      require('node:fs').readFileSync(require('node:path').join(__dirname, '..', '..', 'package.json'), 'utf8'),
    ) as { version: string; name: string };
    return { id, isActive: true, packageJSON: pkg, extensionPath: '', activate: () => Promise.resolve() };
  },
  all: [] as unknown[],
};

export default {
  Disposable,
  EventEmitter,
  Uri,
  TreeItem,
  ThemeIcon,
  ThemeColor,
  RelativePattern,
  CancellationTokenSource,
  StatusBarAlignment,
  ConfigurationTarget,
  TreeItemCollapsibleState,
  ViewColumn,
  window,
  workspace,
  commands,
  env,
  extensions,
  version,
};
