/**
 * Pure session filtering for the History tree — no vscode imports,
 * unit-testable.
 */
import type { SessionSummary } from './api/types';

/** Friendlier labels for the `source` field (the surface that owns a session). */
const SOURCE_LABELS: Record<string, string> = {
  local: 'terminal',
  cli: 'terminal',
  api_server: 'vsh-hermes',
  bot_room: 'room',
  cron: 'scheduler',
  gateway: 'gateway',
};

/** Display label for a session's owning surface. */
export function sourceLabel(source: string | null | undefined): string {
  if (!source) return 'unknown';
  return SOURCE_LABELS[source] ?? source;
}

/**
 * Can an /v1/runs submit continue this session?
 *
 * A run submitted through the API server is accepted only into a session whose
 * stored source is `api_server` (or a bot room). gateway/session_api_turn.py
 * refuses everything else with 409 permission_denied before it commits an
 * admission — a terminal (`local`/`cli`) or `cron` session is read-only from
 * here, by stock server design. A session with no reported source is an older
 * server: allow it rather than block something we cannot classify (the server
 * stays the authority).
 */
export function isDrivableSource(source: string | null | undefined): boolean {
  return source == null || source === 'api_server' || source === 'bot_room';
}

export function filterSessions(sessions: SessionSummary[], query: string): SessionSummary[] {
  const q = query.trim().toLowerCase();
  if (!q) return sessions;
  return sessions.filter((s) =>
    [s.title, s.preview, s.id, s.model, sourceLabel(s.source)]
      .filter((v): v is string => typeof v === 'string' && v.length > 0)
      .some((v) => v.toLowerCase().includes(q)),
  );
}
