import type { ChildProcessWithoutNullStreams } from 'node:child_process';

/** Private transport to a trusted host helper. Ownership acknowledgement is NOT
 * process liveness, sandbox certification, or permission to release a profile. */
export class NativeSupervisorControl {
  private state: 'starting' | 'idle' | 'status' | 'stopping' | 'acknowledged' | 'stopped' | 'failed' = 'starting';
  private pid = 0;
  private buffer = '';
  private pending?: { resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };
  private readonly startup: Promise<void>;
  private stopping?: Promise<void>;
  private failure?: Error;

  constructor(private readonly child: ChildProcessWithoutNullStreams, private readonly timeoutMs = 15_000,
    readonly bindingSha256?: string) {
    if (bindingSha256 !== undefined && !/^[a-f0-9]{64}$/.test(bindingSha256))
      throw new Error('SUPERVISOR_CONTROL_BINDING_INVALID');
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000)
      throw new Error('FIXTURE_CONTROL_TIMEOUT_INVALID');
    this.startup = this.wait();
    // A caller may attach later. Retain the rejection without an unhandled rejection.
    void this.startup.catch(() => undefined);
    child.stdout.on('data', (chunk: Buffer) => this.consume(chunk));
    child.stderr.resume();
    for (const stream of [child.stdin, child.stdout, child.stderr])
      stream.on('error', () => this.fail('FIXTURE_CONTROL_RECOVERY_REQUIRED'));
    child.once('error', () => this.fail('FIXTURE_CONTROL_RECOVERY_REQUIRED'));
    child.once('close', (code, signal) => {
      if (this.state === 'failed') return;
      if (this.state !== 'acknowledged' || code !== 0 || signal !== null || this.buffer !== '') {
        this.fail('FIXTURE_CONTROL_RECOVERY_REQUIRED'); return;
      }
      this.state = 'stopped'; this.complete();
    });
  }

  private wait(): Promise<void> {
    if (this.pending) throw new Error('SUPERVISOR_CONTROL_BUSY');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.fail('FIXTURE_CONTROL_RECOVERY_REQUIRED'), this.timeoutMs);
      this.pending = { resolve, reject, timer };
    });
  }
  private complete(): void {
    const p = this.pending; this.pending = undefined;
    if (p) { clearTimeout(p.timer); p.resolve(); }
  }
  private fail(code: string): void {
    if (this.state === 'failed' || this.state === 'stopped') return;
    this.state = 'failed'; this.failure = new Error(code);
    const p = this.pending; this.pending = undefined;
    if (p) { clearTimeout(p.timer); p.reject(this.failure); }
    // Request orderly teardown. Never kill a helper that may own a live cgroup.
    this.child.stdin.end();
  }
  private send(command: 'status' | 'stop'): void {
    try { this.child.stdin.write(command + '\n', error => { if (error) this.fail('FIXTURE_CONTROL_RECOVERY_REQUIRED'); }); }
    catch { this.fail('FIXTURE_CONTROL_RECOVERY_REQUIRED'); }
  }
  private consume(chunk: Buffer): void {
    if (this.state === 'failed') return;
    for (const byte of chunk) {
      if (byte === 10) { const frame = this.buffer; this.buffer = ''; this.frame(frame); }
      else {
        if (byte < 32 || byte > 126 || this.buffer.length >= 256) { this.fail('FIXTURE_CONTROL_PROTOCOL_INVALID'); return; }
        this.buffer += String.fromCharCode(byte);
      }
      if (this.failure) return;
    }
  }
  private frame(line: string): void {
    let event: Record<string, unknown>;
    try { event = JSON.parse(line); }
    catch { this.fail('FIXTURE_CONTROL_PROTOCOL_INVALID'); return; }
    if (!event || typeof event !== 'object' || Array.isArray(event)) { this.fail('FIXTURE_CONTROL_PROTOCOL_INVALID'); return; }
    if (this.bindingSha256 !== undefined) {
      if (event.bindingSha256 !== this.bindingSha256) {
        this.fail('SUPERVISOR_CONTROL_BINDING_MISMATCH'); return;
      }
      delete event.bindingSha256;
    }
    const keys = Object.keys(event).sort().join(',');
    if (this.state === 'starting' && keys === 'pid,state' && event.state === 'started' &&
        typeof event.pid === 'number' && Number.isSafeInteger(event.pid) && event.pid > 0) {
      this.pid = event.pid; this.state = 'idle'; this.complete();
    } else if (this.state === 'status' && keys === 'pid,state' && event.state === 'owned' && event.pid === this.pid) {
      this.state = 'idle'; this.complete();
    } else if (this.state === 'stopping' && keys === 'state' && event.state === 'stopped') {
      this.state = 'acknowledged'; this.child.stdin.end(); // completion requires clean close
    } else this.fail(event.state === 'recovery-required' ? 'FIXTURE_CONTROL_RECOVERY_REQUIRED' : 'FIXTURE_CONTROL_PROTOCOL_INVALID');
  }
  private assertIdle(): void {
    if (this.failure) throw this.failure;
    if (this.state !== 'idle') throw new Error('SUPERVISOR_CONTROL_BUSY_OR_STOPPED');
  }
  /** Close the private control channel on an ambiguous startup. The native
   * owner is expected to tear down on EOF. This is NOT verified termination;
   * the caller must retain its durable recovery fence. */
  abandonUnverified(): void {
    this.fail('SUPERVISOR_CONTROL_RECOVERY_REQUIRED');
  }
  async ready(): Promise<Readonly<{ diagnosticPid: number }>> {
    await this.startup; this.assertIdle();
    return Object.freeze({ diagnosticPid: this.pid });
  }
  async status(): Promise<Readonly<{ diagnosticPid: number }>> {
    await this.startup; this.assertIdle(); this.state = 'status';
    const response = this.wait(); this.send('status'); await response;
    this.assertIdle();
    return Object.freeze({ diagnosticPid: this.pid });
  }
  stopAndVerify(): Promise<void> {
    if (this.stopping) return this.stopping;
    const operation = (async () => {
      await this.startup; this.assertIdle(); this.state = 'stopping';
      const response = this.wait(); this.send('stop'); await response;
    })();
    this.stopping = operation;
    // A concurrent status request may cause a busy rejection before stop starts.
    // Permit retry in that case only; protocol failures remain permanently fenced.
    void operation.catch(() => { if (this.stopping === operation && (this.state === 'idle' || this.state === 'status')) this.stopping = undefined; });
    return operation;
  }
}
