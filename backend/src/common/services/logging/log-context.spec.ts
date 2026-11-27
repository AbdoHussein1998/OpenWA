import { getOperationalLogContext, runWithLogOperation, runWithLogRoot, bindOperationalCallback,
  captureQueuedLogContext, runWithJobLogContext } from './log-context';
import { getRequestActor, runWithRequestId, setRequestActor } from '../request-context';

describe('Operational logging context', () => {
  it('isolates async sessions and restores the parent context', async () => {
    await Promise.all(['first', 'second'].map(sessionId => runWithRequestId('same-request-id', () => {
      setRequestActor({ apiKeyId: sessionId });
      return runWithLogOperation({ sessionId }, async () => {
        const parent = getOperationalLogContext()!;
        await runWithLogOperation({}, async () => {
          await Promise.resolve();
          const child = getOperationalLogContext()!;
          expect(child.sessionId).toBe(sessionId);
          expect(child.parentOperationId).toBe(parent.operationId);
          expect(child.correlationId).toBe(parent.correlationId);
          expect(child.operationId).not.toBe(parent.operationId);
          expect(getRequestActor()?.apiKeyId).toBe(sessionId);
        });
        expect(getOperationalLogContext()).toBe(parent);
      });
    })));
    expect(getOperationalLogContext()).toBeUndefined();
  });
  it('returns original promise objects and preserves stale callback identity', async () => {
    const original = Promise.resolve('done');
    const callback = runWithLogRoot({ sessionId: 's1', engineGenerationId: 'e1', browserInstanceId: 'b1' }, () =>
      bindOperationalCallback(() => {
        expect(getOperationalLogContext()).toMatchObject({ sessionId: 's1', engineGenerationId: 'e1', browserInstanceId: 'b1', detached: true });
        return original;
      }));
    const result = runWithLogOperation({ sessionId: 's2', engineGenerationId: 'e2', browserInstanceId: 'b2' }, callback);
    expect(result).toBe(original);
    await expect(result).resolves.toBe('done');
  });
  it('keeps only safe causal identifiers in queued carriers and generates a new operation per attempt', () => {
    const carrier = runWithLogOperation({ sessionId: 's1', engineGenerationId: 'e1' }, captureQueuedLogContext)!;
    expect(Object.keys(carrier).sort()).toEqual(['correlationId', 'parentOperationId']);
    const attempt = () => runWithJobLogContext('ingress', 'job-1', 's1', { ...carrier, sessionId: 'wrong' }, getOperationalLogContext)!;
    const first = attempt(), second = attempt();
    expect(first.correlationId).toBe(carrier.correlationId);
    expect(first.sessionId).toBe('s1');
    expect(first.engineGenerationId).toBeUndefined();
    expect(first.operationId).not.toBe(second.operationId);
  });
});
