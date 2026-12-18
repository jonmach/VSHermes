/**
 * Endpoint profile core — pure helpers with no `vscode` import, so the
 * config layer, the Endpoints panel and the tests share one definition.
 *
 * An endpoint is a named Hermes API Server base URL. The active endpoint
 * drives getBaseUrl()/getApiKey(); non-loopback endpoints are "remote",
 * which disables file attach (no upload channel to the gateway).
 */

export interface EndpointProfile {
  /** Stable id — persisted in settings and used to scope SecretStorage keys. */
  id: string;
  /** Human-friendly name shown in the panel. */
  name: string;
  /** Hermes API Server base URL (e.g. http://192.168.1.20:8642). */
  url: string;
  /** Optional model context window (tokens) used to budget the history the
   *  plugin sends with every /v1/runs call. The API server exposes no
   *  context numbers (verified 0.20.5 — /api/model/info 404s, /api/model/
   *  options carries none), so this is per-endpoint config: set 1048576 for
   *  deepseek 1M-class models, or the model's num_ctx for local models.
   *  Falls back to the legacy vsh.hermes.contextLength setting, then 128K. */
  contextLength?: number;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** True when the URL points at a non-loopback host (a different machine). */
export function isRemoteUrl(url: string): boolean {
  try {
    return !LOOPBACK_HOSTS.has(new URL(url).hostname.toLowerCase());
  } catch {
    // Unparseable → the connection will fail visibly on its own; don't
    // layer a restriction on top.
    return false;
  }
}

/** Trim + strip trailing slashes; empty input → null. */
export function normalizeUrl(url: string): string | null {
  const t = url.trim().replace(/\/+$/, '');
  return t.length > 0 ? t : null;
}

/** Sentinel endpoint id for the built-in "Local connection" (no profile). */
export const LOCAL_ENDPOINT_ID = 'local';

/** Canonical server key — collapses URL case/trailing-slash differences so
 *  two profiles pointing at the same server share one identity. */
export function canonicalUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}`;
  } catch {
    return url;
  }
}

/** Stable-ish id from a name (slug + timestamp + random suffix — two
 *  profiles created in the same millisecond must not collide, ids scope
 *  SecretStorage keys). */
export function makeEndpointId(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const rand = Math.random().toString(36).slice(2, 6);
  return `${slug || 'endpoint'}-${Date.now().toString(36)}${rand}`;
}

/** Display label for an endpoint id (used by the history tree + panel). */
export function endpointLabel(id: string | null, endpoints: EndpointProfile[]): string {
  if (id === null || id === LOCAL_ENDPOINT_ID) return 'Local';
  return endpoints.find((e) => e.id === id)?.name ?? id;
}

/** Hostname of a URL (lowercased, no protocol/port) — the compact server
 *  identity used in the chat tab title; '' when unparseable. */
export function hostLabel(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

// ── context window budgeting ───────────────────────────────────────

/** Fallback context window when nothing is configured anywhere. */
export const DEFAULT_CONTEXT_LENGTH = 128_000;

/** Tokens reserved for the system prompt, the new message and the output. */
export const CONTEXT_RESERVE_TOKENS = 24_000;

/** Key for a per-model context length: canonical server URL + provider slug
 *  + model id, so two endpoints or two providers never share an entry. */
export function modelContextKey(baseUrl: string, provider: string, model: string): string {
  return `${canonicalUrl(baseUrl)}|${provider}|${model}`;
}

export interface ContextLengthInput {
  /** Per-model key from modelContextKey(); omit when the model is unknown. */
  modelKey?: string | null;
  /** Stored per-model map (vsh.hermes.modelContextLengths). */
  modelLengths?: Record<string, number> | null;
  /** Active endpoint profile's contextLength. */
  endpointLength?: number | null;
  /** Legacy vsh.hermes.contextLength setting, only when explicitly set. */
  settingLength?: number | null;
}

export type ContextSource = 'model' | 'endpoint' | 'setting' | 'default';

export interface ContextLengthResolution {
  tokens: number;
  source: ContextSource;
}

/** Resolve the context window: per-model map → endpoint profile → explicit
 *  setting → 128K default. The source tells callers whether the value was
 *  configured ('model'/'endpoint'/'setting') or is only assumed ('default'). */
export function resolveContextLength(input: ContextLengthInput): ContextLengthResolution {
  const { modelKey, modelLengths, endpointLength, settingLength } = input;
  const valid = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;
  if (modelKey && modelLengths && valid(modelLengths[modelKey])) {
    return { tokens: modelLengths[modelKey], source: 'model' };
  }
  if (valid(endpointLength)) return { tokens: endpointLength, source: 'endpoint' };
  if (valid(settingLength)) return { tokens: settingLength, source: 'setting' };
  return { tokens: DEFAULT_CONTEXT_LENGTH, source: 'default' };
}

/** History token budget for a context window. Stays under the server's
 *  compaction trigger (0.75 × ctx below 512K, else 0.5 × ctx — raise-only
 *  floor; verified in logs) with margin, minus the reserve. */
export function historyBudgetTokens(ctx: number): number {
  const trigger = ctx < 512_000 ? 0.7 * ctx : 0.45 * ctx;
  return Math.max(0, Math.floor(trigger) - CONTEXT_RESERVE_TOKENS);
}

export interface ParsedContextLength {
  /** Parsed tokens, or null when the input was left empty. */
  tokens: number | null;
  /** Validation message for showInputBox.validateInput, or null when valid. */
  error: string | null;
}

/** Parse what the user typed for a model's context window. Empty input means
 *  "keep the assumption" (tokens null, no error). Accepts plain digits with
 *  optional commas, underscores or spaces as thousands separators. */
export function parseContextLengthInput(text: string): ParsedContextLength {
  const cleaned = text.trim().replace(/[,_\s]/g, '');
  if (cleaned.length === 0) return { tokens: null, error: null };
  if (!/^\d+$/.test(cleaned)) {
    return { tokens: null, error: 'Enter the context window in tokens (digits only), e.g. 32768' };
  }
  const n = Number(cleaned);
  if (!Number.isSafeInteger(n) || n < 1024) {
    return { tokens: null, error: 'Context window must be at least 1024 tokens' };
  }
  if (n > 10_000_000) {
    return { tokens: null, error: 'Context window must be at most 10,000,000 tokens' };
  }
  return { tokens: n, error: null };
}
