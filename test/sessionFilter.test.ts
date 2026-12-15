import { describe, expect, it } from 'vitest';
import { filterSessions, isDrivableSource, sourceLabel } from '../src/sessionFilter';
import type { SessionSummary } from '../src/api/types';

const mk = (id: string, over: Partial<SessionSummary> = {}): SessionSummary =>
  ({ id, title: null, preview: null, model: null, source: null, last_active: 0, ...over }) as unknown as SessionSummary;

describe('filterSessions', () => {
  it('returns everything for an empty query', () => {
    const s = [mk('a'), mk('b')];
    expect(filterSessions(s, '')).toHaveLength(2);
    expect(filterSessions(s, '   ')).toHaveLength(2);
  });

  it('matches title case-insensitively', () => {
    const s = [mk('a', { title: 'My Session' }), mk('b', { title: 'Other' })];
    expect(filterSessions(s, 'my session').map((x) => x.id)).toEqual(['a']);
  });

  it('matches id, model and source label', () => {
    const s = [mk('api_123', { model: 'deepseek-v4-flash' }), mk('api_456', { source: 'cli' })];
    expect(filterSessions(s, 'api_123').map((x) => x.id)).toEqual(['api_123']);
    expect(filterSessions(s, 'deepseek').map((x) => x.id)).toEqual(['api_123']);
    expect(filterSessions(s, 'terminal').map((x) => x.id)).toEqual(['api_456']);
  });

  it('matches preview text', () => {
    const s = [mk('a', { preview: 'checking the gateway logs' })];
    expect(filterSessions(s, 'gateway logs').map((x) => x.id)).toEqual(['a']);
  });

  it('labels a terminal-owned session from either source spelling', () => {
    // A live gateway reports `local` for CLI sessions; older builds said `cli`.
    expect(sourceLabel('local')).toBe('terminal');
    expect(sourceLabel('cli')).toBe('terminal');
    expect(sourceLabel('api_server')).toBe('vsh-hermes');
    expect(sourceLabel(undefined)).toBe('unknown');
  });

  it('finds a terminal session by its label', () => {
    const s = [mk('local-abc', { source: 'local' }), mk('api_1', { source: 'api_server' })];
    expect(filterSessions(s, 'terminal').map((x) => x.id)).toEqual(['local-abc']);
  });
});

describe('isDrivableSource', () => {
  it('accepts only sessions the API door owns', () => {
    // gateway/session_api_turn.py refuses a run into any stored source outside
    // api_server/bot_room with 409 permission_denied — this is that rule,
    // client-side, so the plugin can answer before spending a request.
    expect(isDrivableSource('api_server')).toBe(true);
    expect(isDrivableSource('bot_room')).toBe(true);
    expect(isDrivableSource('local')).toBe(false);
    expect(isDrivableSource('cli')).toBe(false);
    expect(isDrivableSource('cron')).toBe(false);
    expect(isDrivableSource('telegram')).toBe(false);
  });

  it('does not block a session whose source is unreported', () => {
    // Older servers omit `source`; unknown is not proof of a foreign owner, so
    // the server stays the authority rather than the plugin guessing.
    expect(isDrivableSource(null)).toBe(true);
    expect(isDrivableSource(undefined)).toBe(true);
  });
});
