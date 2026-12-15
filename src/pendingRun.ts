/**
 * The identity of a turn that has been submitted but not yet finished.
 * Persisted per session (globalState) so a window reload can find it again.
 *
 * Pure module: no vscode import, so the decision below is unit-testable.
 */

export interface PendingRun {
  /** Idempotency key sent with POST /v1/runs — survives a lost response. */
  key: string;
  sessionId: string;
  /** null when the submit response never arrived. */
  runId: string | null;
  /** Date.now() at submit. */
  startedAt: number;
}

/**
 * How long a record stays actionable. Hermes keeps a run's event buffer for
 * about five minutes after the last subscriber leaves and the idempotency
 * ledger for 24 h; past this window a record is not worth a network call —
 * refreshing the transcript shows what actually happened.
 */
export const PENDING_RUN_WINDOW_MS = 30 * 60_000;

export type PendingRunAction = 'reattach' | 'replay' | 'discard';

/**
 * What to do with a record left behind by a previous window:
 *   reattach — the run has an id: ask the gateway whether it is still live.
 *   replay   — the submit never came back: the key can recover the run the
 *              server may already have admitted, without starting a new turn.
 *   discard  — too old (or no key): not worth a request.
 *
 * The window is measured from the submit time, in both directions, so a clock
 * that moved backwards cannot keep a record alive forever.
 */
export function classifyPendingRun(rec: PendingRun, now: number): PendingRunAction {
  if (!rec.key) return 'discard';
  if (Math.abs(now - rec.startedAt) > PENDING_RUN_WINDOW_MS) return 'discard';
  return rec.runId ? 'reattach' : 'replay';
}
