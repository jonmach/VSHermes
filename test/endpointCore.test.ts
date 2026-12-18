/**
 * Endpoint core tests — run against the tsc-emitted module
 * (dist/src/endpointCore.js, same source esbuild bundles into
 * dist/extension.js), same discipline as the attach engine tests.
 */

import { describe, expect, it } from 'vitest';
// @ts-expect-error — dist/src/endpointCore.js exists after `npm run compile`
import { canonicalUrl, DEFAULT_CONTEXT_LENGTH, endpointLabel, historyBudgetTokens, hostLabel, isRemoteUrl, LOCAL_ENDPOINT_ID, makeEndpointId, modelContextKey, normalizeUrl, parseContextLengthInput, resolveContextLength } from '../dist/src/endpointCore';

describe('endpoint core (dist/src/endpointCore.js)', () => {
  it('treats loopback hosts as local', () => {
    expect(isRemoteUrl('http://127.0.0.1:8642')).toBe(false);
    expect(isRemoteUrl('http://localhost:8642')).toBe(false);
    expect(isRemoteUrl('http://[::1]:8642')).toBe(false);
    expect(isRemoteUrl('http://LOCALHOST:8642')).toBe(false);
  });

  it('treats anything else as remote', () => {
    expect(isRemoteUrl('http://192.168.1.20:8642')).toBe(true);
    expect(isRemoteUrl('https://hermes.example.com')).toBe(true);
    expect(isRemoteUrl('http://10.0.0.5:8642')).toBe(true);
  });

  it('is lenient on unparseable URLs (no restriction layered on top)', () => {
    expect(isRemoteUrl('not a url')).toBe(false);
    expect(isRemoteUrl('')).toBe(false);
  });

  it('normalizes URLs (trim + trailing slashes)', () => {
    expect(normalizeUrl('  http://host:8642/  ')).toBe('http://host:8642');
    expect(normalizeUrl('http://host:8642////')).toBe('http://host:8642');
    expect(normalizeUrl('   ')).toBeNull();
  });

  it('generates stable-ish unique ids', () => {
    const a = makeEndpointId('Home Server');
    const b = makeEndpointId('Home Server');
    expect(a).toMatch(/^home-server-/);
    expect(a).not.toBe(b); // timestamp suffix
    expect(makeEndpointId('!!!')).toMatch(/^endpoint-/);
  });

  it('canonicalizes server URLs (case + trailing slash collapse)', () => {
    expect(canonicalUrl('http://192.168.1.44:8642')).toBe('http://192.168.1.44:8642');
    expect(canonicalUrl('http://192.168.1.44:8642/')).toBe('http://192.168.1.44:8642');
    expect(canonicalUrl('HTTP://192.168.1.44:8642////')).toBe('http://192.168.1.44:8642');
    expect(canonicalUrl('http://localhost:8642')).toBe('http://localhost:8642');
    expect(canonicalUrl('not a url')).toBe('not a url');
    // Two profiles on the same server share one canonical key.
    expect(canonicalUrl('http://10.0.0.5:8642/')).toBe(canonicalUrl('http://10.0.0.5:8642'));
  });

  it('labels endpoints for the history tree and panel', () => {
    const endpoints = [{ id: 'e1', name: 'Home server', url: 'http://10.0.0.5:8642' }];
    expect(endpointLabel(null, endpoints)).toBe('Local');
    expect(endpointLabel(LOCAL_ENDPOINT_ID, endpoints)).toBe('Local');
    expect(endpointLabel('e1', endpoints)).toBe('Home server');
    expect(endpointLabel('missing', endpoints)).toBe('missing');
  });

  it('derives a compact host label for the chat tab title', () => {
    expect(hostLabel('http://10.0.0.5:8642')).toBe('10.0.0.5');
    expect(hostLabel('https://hermes.example.com')).toBe('hermes.example.com');
    expect(hostLabel('http://127.0.0.1:8642')).toBe('127.0.0.1');
    expect(hostLabel('HTTP://DOCKER-HOST:8642')).toBe('docker-host');
    expect(hostLabel('not a url')).toBe('');
    expect(hostLabel('')).toBe('');
  });

  it('keys per-model context lengths by canonical URL + provider + model', () => {
    expect(modelContextKey('http://10.0.0.5:8642/', 'lmstudio', 'qwen3-8b')).toBe(
      'http://10.0.0.5:8642|lmstudio|qwen3-8b',
    );
    // Trailing slash / host case collapse through canonicalUrl.
    expect(modelContextKey('HTTP://10.0.0.5:8642//', 'lmstudio', 'qwen3-8b')).toBe(
      modelContextKey('http://10.0.0.5:8642', 'lmstudio', 'qwen3-8b'),
    );
    // Same model name on a different provider or server is a distinct entry.
    expect(modelContextKey('http://10.0.0.5:8642', 'ollama', 'qwen3-8b')).not.toBe(
      modelContextKey('http://10.0.0.5:8642', 'lmstudio', 'qwen3-8b'),
    );
  });

  it('resolves the context window: per-model → endpoint → explicit setting → default', () => {
    const key = modelContextKey('http://127.0.0.1:8642', 'lmstudio', 'qwen3-8b');
    const stored = { [key]: 32_768 };

    expect(resolveContextLength({ modelKey: key, modelLengths: stored })).toEqual({
      tokens: 32_768,
      source: 'model',
    });
    // Per-model beats both the endpoint profile and the legacy setting.
    expect(
      resolveContextLength({
        modelKey: key,
        modelLengths: stored,
        endpointLength: 1_048_576,
        settingLength: 65_536,
      }),
    ).toEqual({ tokens: 32_768, source: 'model' });

    // Model not in the map falls back to the endpoint profile.
    expect(
      resolveContextLength({
        modelKey: modelContextKey('http://127.0.0.1:8642', 'deepseek', 'deepseek-v4-flash'),
        modelLengths: stored,
        endpointLength: 1_048_576,
        settingLength: 65_536,
      }),
    ).toEqual({ tokens: 1_048_576, source: 'endpoint' });

    // No endpoint profile length → explicit legacy setting.
    expect(
      resolveContextLength({ modelKey: key, modelLengths: {}, settingLength: 65_536 }),
    ).toEqual({ tokens: 65_536, source: 'setting' });

    // Nothing configured → 128K default, flagged as assumed.
    expect(resolveContextLength({})).toEqual({
      tokens: DEFAULT_CONTEXT_LENGTH,
      source: 'default',
    });
    expect(resolveContextLength({ modelKey: key, modelLengths: { [key]: 0 } })).toEqual({
      tokens: DEFAULT_CONTEXT_LENGTH,
      source: 'default',
    });
  });

  it('budgets history under the compaction trigger minus the reserve', () => {
    expect(historyBudgetTokens(128_000)).toBe(65_600); // 0.7 × 128K − 24K
    // 0.7 × 32K is below the 24K reserve — clamped at 0, never negative.
    expect(historyBudgetTokens(32_768)).toBe(0);
    expect(historyBudgetTokens(1_048_576)).toBe(447_859); // 0.45 × 1M − 24K, floored
  });

  it('parses the context-window input from the prompt', () => {
    expect(parseContextLengthInput('')).toEqual({ tokens: null, error: null });
    expect(parseContextLengthInput('   ')).toEqual({ tokens: null, error: null });
    expect(parseContextLengthInput('32768')).toEqual({ tokens: 32_768, error: null });
    expect(parseContextLengthInput(' 131,072 ')).toEqual({ tokens: 131_072, error: null });
    expect(parseContextLengthInput('1_048_576')).toEqual({ tokens: 1_048_576, error: null });
    expect(parseContextLengthInput('32k').tokens).toBeNull();
    expect(parseContextLengthInput('32k').error).toMatch(/digits only/);
    expect(parseContextLengthInput('-1').error).toMatch(/digits only/);
    expect(parseContextLengthInput('512').error).toMatch(/at least 1024/);
    expect(parseContextLengthInput('999999999999').error).toMatch(/at most 10,000,000/);
  });
});
