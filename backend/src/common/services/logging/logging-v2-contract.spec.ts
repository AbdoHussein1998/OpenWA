import { createLogger, LoggerService, LogFormat, LogLevel } from '../logger.service';
import { runWithRequestId, setRequestActor } from '../request-context';
import { applicationLogWriter } from './log-writer';
import { ApplicationLogEntry, AppLogLevel, isLevelEnabled } from './log-entry.interface';
import { safeLogError, sanitizeLogMetadata } from './log-sanitizer';
import { getStorageLevel } from './logging-settings';
import { MAX_LOG_ENTRY_BYTES } from './log-entry-budget';

describe('Logging V2 contract', () => {
  let entries: ApplicationLogEntry[];
  let output: jest.SpyInstance;
  let storage: string | undefined;
  let originalLevel: LogLevel;
  beforeEach(() => {
    entries = [];
    storage = process.env.LOG_STORAGE_LEVEL;
    delete process.env.LOG_STORAGE_LEVEL;
    originalLevel = LoggerService.getLogLevel();
    LoggerService.setLogLevel(LogLevel.TRACE);
    LoggerService.setLogFormat(LogFormat.JSON);
    jest.spyOn(applicationLogWriter, 'write').mockImplementation(entry => { entries.push(entry); });
    output = jest.spyOn(console, 'log').mockImplementation();
    jest.spyOn(console, 'error').mockImplementation();
    jest.spyOn(console, 'warn').mockImplementation();
  });
  afterEach(() => {
    if (storage === undefined) delete process.env.LOG_STORAGE_LEVEL;
    else process.env.LOG_STORAGE_LEVEL = storage;
    LoggerService.setLogLevel(originalLevel);
    LoggerService.setLogFormat(null);
    jest.restoreAllMocks();
  });
  it('normalizes V2 identity and rejects conflicting canonical values', () => {
    runWithRequestId('real-request', () => {
      setRequestActor({ apiKeyId: 'real-actor' });
      createLogger('Contract').event(LogLevel.INFO, 'test.started', 'test', 'real', {
        schemaVersion: 99, sequenceNumber: -1, processId: 99, component: 'fake',
        eventId: 'fake', requestId: 'fake', actorId: 'fake', status: 'nonsense',
        elapsedMs: -1, operation: 'fake', metadata: { action: 'fake' }, action: 'probe',
      });
    });
    createLogger('Other').log('second');
    expect(entries[0]).toEqual(expect.objectContaining({ schemaVersion: 2, processId: process.pid,
      component: 'Contract', eventType: 'test.started', operation: 'test', requestId: 'real-request',
      actorId: 'real-actor', metadata: { action: 'probe' }, action: 'probe' }));
    expect(entries[0].status).toBeUndefined();
    expect(entries[0].elapsedMs).toBeUndefined();
    expect(entries[0].eventId).not.toBe('fake');
    expect(entries[1].sequenceNumber).toBeGreaterThan(entries[0].sequenceNumber!);
    expect(entries[1].eventType).toBe('application.log');
  });
  it('validates levels independently and retains INFO capture', () => {
    process.env.LOG_STORAGE_LEVEL = 'info';
    const logger = createLogger('Contract');
    logger.debug('console only');
    logger.log('both');
    expect(output).toHaveBeenCalledTimes(2);
    expect(entries.map(e => e.level)).toEqual(['info']);
    process.env.LOG_STORAGE_LEVEL = 'trace';
    LoggerService.setLogLevel(LogLevel.INFO);
    logger.trace('storage only');
    expect(output).toHaveBeenCalledTimes(2);
    expect(entries.map(e => e.level)).toEqual(['info', 'trace']);
    expect(getStorageLevel({ LOG_STORAGE_LEVEL: 'error' })).toBe('trace');
    expect(isLevelEnabled('invalid' as AppLogLevel, 'trace')).toBe(false);
  });
  it('retains browser metadata while rejecting unsafe values, arrays and getters', () => {
    const data = sanitizeLogMetadata({ providerId: 'chromium', browserVersion: '131.0.1', platform: 'linux',
      signal: 'SIGTERM', password: 'SYNTHETIC_PASSWORD', unknown: ['SYNTHETIC_ARRAY_SECRET'],
      get hostile() { throw new Error('must not run'); } });
    expect(data).toEqual(expect.objectContaining({ providerId: 'chromium', browserVersion: '131.0.1', platform: 'linux', signal: 'SIGTERM', password: '[REDACTED]' }));
    expect(JSON.stringify(data)).not.toContain('SYNTHETIC_');
  });
  it('preserves stack and causal errors and redacts secrets from both transports', () => {
    const inner = Object.assign(new TypeError('token=INNER_SECRET'), { code: 'E_INNER' });
    const outer = Object.assign(new Error('password="OUTER SECRET"'), { cause: inner });
    outer.stack = 'Error: failed\n' + '    at frame (index.ts:1:1)\n'.repeat(150);
    createLogger('Contract').log('failed', { error: outer });
    const event = entries[0];
    expect(event.error?.stack?.length).toBeGreaterThan(1024);
    expect(event.error?.cause).toEqual(expect.objectContaining({ name: 'TypeError', code: 'E_INNER' }));
    expect(JSON.parse(String(output.mock.calls[0][0]))).toEqual(JSON.parse(JSON.stringify(event)));
    expect(JSON.stringify(event)).not.toMatch(/INNER_SECRET|OUTER SECRET/);
  });
  it('keeps the error envelope and bounds both sinks for oversized events', () => {
    const err = new Error('failure');
    err.stack = '\\'.repeat(16000);
    createLogger('Contract').log('large', { error: err, reason: 'x'.repeat(1000),
      data: Array.from({ length: 24 }, () => ({ reason: 'x'.repeat(1000) })) });
    expect(entries[0].error?.name).toBe('Error');
    expect(entries[0].metadata?.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(entries[0])) + 1).toBeLessThanOrEqual(MAX_LOG_ENTRY_BYTES);
    expect(JSON.parse(String(output.mock.calls[0][0]))).toEqual(JSON.parse(JSON.stringify(entries[0])));
  });
  it('bounds cyclical error causes and does not change rejected operation identity', async () => {
    const e = new Error('failure') as Error & { cause?: unknown };
    e.cause = e;
    expect(safeLogError(e).cause?.name).toBe('CircularCause');
    await expect(createLogger('Contract').withOperation('test', async () => { throw e; })).rejects.toBe(e);
    expect(entries[1].error?.cause?.name).toBe('CircularCause');
  });
});
