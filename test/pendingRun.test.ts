import { describe, expect, it } from 'vitest';
import { classifyPendingRun, PENDING_RUN_WINDOW_MS } from '../src/pendingRun';

const now = 1_800_000_000_000;

describe('classifyPendingRun', () => {
  it('reattaches a run that got an id inside the window', () => {
    expect(
      classifyPendingRun({ key: 'k', sessionId: 'api_1', runId: 'run_a', startedAt: now - 5_000 }, now),
    ).toBe('reattach');
  });

  it('replays when the submit never came back with a run id', () => {
    // Reload or crash between POST /v1/runs and its response: the key is the
    // only thing that can recover a run the server may already have admitted.
    expect(
      classifyPendingRun({ key: 'k', sessionId: 'api_1', runId: null, startedAt: now - 5_000 }, now),
    ).toBe('replay');
  });

  it('discards anything past the window', () => {
    expect(
      classifyPendingRun(
        { key: 'k', sessionId: 'api_1', runId: 'run_a', startedAt: now - PENDING_RUN_WINDOW_MS - 1 },
        now,
      ),
    ).toBe('discard');
  });

  it('discards a record with no key', () => {
    expect(classifyPendingRun({ key: '', sessionId: 'api_1', runId: 'run_a', startedAt: now }, now)).toBe(
      'discard',
    );
  });

  it('does not let a backwards clock keep a record alive forever', () => {
    // A record stamped in the future is still fresh …
    expect(
      classifyPendingRun({ key: 'k', sessionId: 'api_1', runId: 'run_a', startedAt: now + 60_000 }, now),
    ).toBe('reattach');
    // … but only inside the window.
    expect(
      classifyPendingRun(
        { key: 'k', sessionId: 'api_1', runId: 'run_a', startedAt: now + PENDING_RUN_WINDOW_MS + 1 },
        now,
      ),
    ).toBe('discard');
  });
});
