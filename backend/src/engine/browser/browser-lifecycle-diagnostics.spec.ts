import {
  BrowserFailureCode,
  BrowserLifecycleError,
  browserFailureReason,
  elapsedBrowserMs,
} from './browser-lifecycle-diagnostics';

describe('Phase 3: browser-neutral lifecycle diagnostics', () => {
  it('preserves the exact legacy reason-code values', () => {
    expect(Object.values(BrowserFailureCode)).toEqual([
      'PROFILE_LOCKED', 'PROFILE_RECOVERY_UNSAFE', 'BROWSER_TERMINATION_FAILED',
      'BROWSER_TEARDOWN_INCOMPLETE', 'BROWSER_LAUNCH_FAILED', 'BROWSER_PROCESS_ERROR',
    ]);
  });

  it('classifies typed errors through the neutral classifier', () => {
    const current = new BrowserLifecycleError(BrowserFailureCode.PROFILE_LOCKED, 'busy');
    const termination = new BrowserLifecycleError(BrowserFailureCode.BROWSER_TERMINATION_FAILED, 'unsafe');
    expect(browserFailureReason(current, BrowserFailureCode.BROWSER_LAUNCH_FAILED)).toBe('PROFILE_LOCKED');
    expect(browserFailureReason(termination, BrowserFailureCode.BROWSER_LAUNCH_FAILED)).toBe('BROWSER_TERMINATION_FAILED');
    expect(termination.name).toBe('BrowserLifecycleError');
    expect(termination).toBeInstanceOf(BrowserLifecycleError);
  });

  it('recognizes legacy orphan failure text and redacts unknown errors', () => {
    expect(browserFailureReason(new Error('BROWSER_ORPHAN_RECOVERY_UNSAFE: no owner'),
      BrowserFailureCode.BROWSER_LAUNCH_FAILED)).toBe('PROFILE_RECOVERY_UNSAFE');
    expect(browserFailureReason(new Error('SECRET=must-not-be-logged'),
      BrowserFailureCode.BROWSER_PROCESS_ERROR)).toBe('BROWSER_PROCESS_ERROR');
  });

  it('retains nonnegative elapsed milliseconds', () => {
    expect(elapsedBrowserMs(Date.now() + 1_000)).toBe(0);
  });
});
