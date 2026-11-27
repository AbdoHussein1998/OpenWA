import { LoggerService, LogFormat, LogLevel, createLogger } from '../logger.service';
import { runWithRequestId, setRequestActor } from '../request-context';
import { applicationLogWriter } from './log-writer';
import { ApplicationLogEntry, LOG_LEVEL_ORDER, isLevelEnabled } from './log-entry.interface';
import { getRetentionDays, setRetentionDays } from './logging-settings';

// Phase 1 characterizes supported behavior without writing actual files or changing production code.
describe('Logging V1 compatibility contract', () => {
  let entries: ApplicationLogEntry[];
  let consoleLog: jest.SpyInstance;
  let originalLevel: LogLevel;
  let originalStorageLevel: string | undefined;
  beforeEach(() => {
    entries = [];
    originalStorageLevel = process.env.LOG_STORAGE_LEVEL;
    delete process.env.LOG_STORAGE_LEVEL;
    originalLevel = LoggerService.getLogLevel();
    LoggerService.setLogLevel(LogLevel.INFO);
    LoggerService.setLogFormat(LogFormat.JSON);
    jest.spyOn(applicationLogWriter, 'write').mockImplementation(entry => { entries.push(entry); });
    consoleLog = jest.spyOn(console, 'log').mockImplementation();
    jest.spyOn(console, 'warn').mockImplementation();
    jest.spyOn(console, 'error').mockImplementation();
  });
  afterEach(() => {
    jest.restoreAllMocks();
    if (originalStorageLevel === undefined) delete process.env.LOG_STORAGE_LEVEL;
    else process.env.LOG_STORAGE_LEVEL = originalStorageLevel;
    LoggerService.setLogFormat(null);
    LoggerService.setLogLevel(originalLevel);
  });
  it('preserves legacy fields and writes the same sanitized event to both sinks', () => {
    createLogger('Contract').log('Test message', { sessionId: 'session-a', action: 'probe', password: 'SYNTHETIC_SECRET' });
    expect(entries).toHaveLength(1);
    const event = entries[0];
    expect(event).toEqual(expect.objectContaining({ context: 'Contract', level: 'info', sessionId: 'session-a', action: 'probe', password: '[REDACTED]' }));
    expect(event.metadata).toEqual(expect.objectContaining({ action: 'probe', password: '[REDACTED]' }));
    expect(JSON.parse(String(consoleLog.mock.calls[0][0]))).toEqual(JSON.parse(JSON.stringify(event)));
    expect(JSON.stringify(event)).not.toContain('SYNTHETIC_SECRET');
    expect(event.eventId).toBeTruthy();
    expect(event.bootId).toBe(applicationLogWriter.bootId);
    expect(event.instanceId).toBe(applicationLogWriter.instanceId);
    expect(new Date(event.timestamp).toISOString()).toBe(event.timestamp);
  });
  it('does not apply the console threshold to archival events', () => {
    const logger = createLogger('Contract');
    logger.debug('debug sample');
    logger.trace('trace sample');
    expect(consoleLog).not.toHaveBeenCalled();
    expect(entries.map(e => e.level)).toEqual(['debug', 'trace']);
    expect(entries[0].eventId).not.toBe(entries[1].eventId);
  });
  it('preserves trusted identity over conflicting legacy metadata', () => {
    runWithRequestId('request-real', () => {
      setRequestActor({ apiKeyId: 'actor-real' });
      createLogger('Contract').log('real message', { eventId: 'fake', level: 'fatal', requestId: 'request-fake', actorId: 'actor-fake', message: 'fake' });
    });
    expect(entries[0]).toEqual(expect.objectContaining({ level: 'info', message: 'real message', requestId: 'request-real', actorType: 'api_key', actorId: 'actor-real' }));
    expect(entries[0].eventId).not.toBe('fake');
  });
  it('isolates concurrent request actors through awaited continuations', async () => {
    const logger = createLogger('Contract');
    await Promise.all(['a', 'b'].map(id => runWithRequestId(`request-${id}`, async () => {
      setRequestActor({ apiKeyId: `actor-${id}` });
      await new Promise<void>(resolve => setImmediate(resolve));
      logger.log('request test', { sessionId: `session-${id}` });
    })));
    for (const id of ['a', 'b']) expect(entries.find(e => e.sessionId === `session-${id}`)).toEqual(expect.objectContaining({ requestId: `request-${id}`, actorId: `actor-${id}` }));
    logger.log('outside request');
    expect(entries[2].requestId).toBeUndefined();
    expect(entries[2].actorId).toBeUndefined();
  });
  it('retains operation result and original rejection identity', async () => {
    const logger = createLogger('Contract');
    const result = { value: 42 };
    const failure = new Error('synthetic failure');
    await expect(logger.withOperation('success', async () => result)).resolves.toBe(result);
    await expect(logger.withOperation('failure', async () => { throw failure; })).rejects.toBe(failure);
    expect(entries.map(e => e.eventType)).toEqual(['operation.started', 'operation.succeeded', 'operation.started', 'operation.failed']);
    expect(entries[3]).toEqual(expect.objectContaining({ status: 'failed', level: 'error', error: expect.objectContaining({ name: 'Error', message: 'synthetic failure' }) }));
  });
  it('retains the defined severity order and retention bounds', () => {
    for (const [i, level] of LOG_LEVEL_ORDER.entries()) for (const [j, threshold] of LOG_LEVEL_ORDER.entries()) expect(isLevelEnabled(level, threshold)).toBe(i <= j);
    const original = getRetentionDays();
    try {
      setRetentionDays(1); expect(getRetentionDays()).toBe(1);
      setRetentionDays(365); expect(getRetentionDays()).toBe(365);
      for (const invalid of [0, 366, 1.5, NaN]) expect(() => setRetentionDays(invalid)).toThrow('invalid_log_retention_days');
    } finally { setRetentionDays(original); }
  });
});
