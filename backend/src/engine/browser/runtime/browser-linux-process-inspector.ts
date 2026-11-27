import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  BrowserInspectedProcess, BrowserProcessBirthIdentity, BrowserProcessInventory,
} from '../contracts/browser-owned-process';

export class BrowserNativeOwnershipError extends Error {
  constructor(readonly code: string) { super(code); this.name = 'BrowserNativeOwnershipError'; }
}
function denied(code: string): never { throw new BrowserNativeOwnershipError(code); }

/**
 * Linux-only process identity includes boot, PID namespace, and start ticks
 * from /proc/PID/stat (field 22), alongside the observed command line.
 */
export class BrowserLinuxProcessInspector {
  private namespaceIdentity?: string;

  private requireLinux(): void {
    if (process.platform !== 'linux') denied('RUNTIME_OS_INSPECTION_UNSUPPORTED');
  }

  inspect(pid: number): BrowserInspectedProcess | null {
    this.requireLinux();
    if (!Number.isSafeInteger(pid) || pid < 1) denied('PROCESS_IDENTITY_INVALID');
    let stat: string;
    let cmd: Buffer;
    let after: string;
    try {
      stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      cmd = fs.readFileSync(`/proc/${pid}/cmdline`);
      after = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      denied('PROCESS_INVENTORY_UNAVAILABLE');
    }
    const end = stat!.lastIndexOf(')');
    if (end < 1 || !stat!.startsWith(`${pid} (`)) denied('PROCESS_INVENTORY_UNAVAILABLE');
    const fields = stat!.slice(end + 2).trim().split(/\s+/);
    if (fields.length < 20 || !/^\d+$/.test(fields[19]) || !/^\d+$/.test(fields[1]))
      denied('PROCESS_INVENTORY_UNAVAILABLE');
    const afterEnd = after!.lastIndexOf(')');
    if (afterEnd < 1 || !after!.startsWith(`${pid} (`)) denied('PROCESS_INVENTORY_UNAVAILABLE');
    const afterFields = after!.slice(afterEnd + 2).trim().split(/\s+/);
    if (afterFields.length < 20 || afterFields[19] !== fields[19] || afterFields[1] !== fields[1])
      denied('PROCESS_IDENTITY_CHANGED');
    if (['Z', 'X'].includes(fields[0]) || ['Z', 'X'].includes(afterFields[0])) return null;
    if (cmd!.length > 256 * 1024 || cmd!.length < 1) denied('PROCESS_INVENTORY_UNAVAILABLE');
    const commandLine = cmd!.toString('utf8').split('\0').filter(Boolean).join(' ');
    if (!commandLine) denied('PROCESS_INVENTORY_UNAVAILABLE');
    if (!this.namespaceIdentity) {
      try {
        const bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
        const pidNamespace = fs.readlinkSync('/proc/self/ns/pid');
        if (!/^[\da-f-]{36}$/.test(bootId) || !/^pid:\[\d+\]$/.test(pidNamespace))
          denied('PROCESS_INVENTORY_UNAVAILABLE');
        this.namespaceIdentity = `${bootId}:${pidNamespace}`;
      } catch { denied('PROCESS_INVENTORY_UNAVAILABLE'); }
    }
    return { pid, parentPid: Number(fields[1]), birthId: `${this.namespaceIdentity}:${fields[19]}`, commandLine };
  }

  inventory(): BrowserProcessInventory {
    this.requireLinux();
    let entries: string[];
    try { entries = fs.readdirSync('/proc').filter(name => /^\d+$/.test(name)); }
    catch { return { complete: false, records: [] }; }
    const records: BrowserInspectedProcess[] = [];
    let complete = true;
    for (const value of entries) {
      try {
        const item = this.inspect(Number(value));
        if (item) records.push(item);
      } catch { complete = false; }
    }
    return { complete, records };
  }

  assertBirth(expected: Pick<BrowserProcessBirthIdentity, 'pid' | 'birthId'>): BrowserInspectedProcess | null {
    const current = this.inspect(expected.pid);
    if (current && current.birthId !== expected.birthId) denied('PROCESS_IDENTITY_CHANGED');
    return current;
  }

  assertIdentical(expected: BrowserProcessBirthIdentity): BrowserInspectedProcess | null {
    const current = this.inspect(expected.pid);
    if (current && (current.birthId !== expected.birthId || current.commandLine !== expected.commandLine))
      denied('PROCESS_IDENTITY_CHANGED');
    return current;
  }


  /** A dedicated setsid() process group survives launcher death and lets the
   * probe detect still-running orphan workers before releasing scratch. */
  inspectGroup(processGroupId: number): BrowserInspectedProcess[] {
    return this.inspectProcessMembership(processGroupId, 2);
  }

  /** Observe workers moved to another process group within the original OS
   * session. This is an extra stop fence, with no authority to signal them. */
  inspectSession(sessionId: number): BrowserInspectedProcess[] {
    return this.inspectProcessMembership(sessionId, 3);
  }

  private inspectProcessMembership(id: number, field: 2 | 3): BrowserInspectedProcess[] {
    this.requireLinux();
    if (!Number.isSafeInteger(id) || id < 1)
      denied('PROCESS_GROUP_INVALID');
    let entries: string[];
    try { entries = fs.readdirSync('/proc').filter(name => /^\d+$/.test(name)); }
    catch { denied('PROCESS_INVENTORY_UNAVAILABLE'); }
    const members: BrowserInspectedProcess[] = [];
    for (const pidString of entries!) {
      const pid = Number(pidString);
      let stat: string;
      try { stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        denied('PROCESS_INVENTORY_UNAVAILABLE');
      }
      const end = stat!.lastIndexOf(')');
      if (end < 1) denied('PROCESS_INVENTORY_UNAVAILABLE');
      const fields = stat!.slice(end + 2).trim().split(/\s+/);
      if (fields.length < 20 || !/^\d+$/.test(fields[field])) denied('PROCESS_INVENTORY_UNAVAILABLE');
      if (Number(fields[field]) === id && fields[0] !== 'Z' && fields[0] !== 'X') {
        const info = this.inspect(pid);
        if (info) members.push(info);
      }
    }
    return members;
  }

  /**
   * Linux socket-inode proof: CDP listener MUST be owned by the browser process
   * or a currently descended process. A port number /devtools file is not proof.
   */
  assertLoopbackListenerOwned(root: BrowserProcessBirthIdentity, port: number): void {
    if (!Number.isInteger(port) || port < 1 || port > 65535) denied('CDP_PORT_INVALID');
    if (!this.assertBirth(root)) denied('BROWSER_PROCESS_NOT_RUNNING');
    const inv = this.inventory();
    if (!inv.complete) denied('PROCESS_INVENTORY_UNAVAILABLE');
    const current = inv.records.find(r => r.pid === root.pid);
    if (!current || current.birthId !== root.birthId) denied('BROWSER_PROCESS_NOT_RUNNING');
    const owned = new Map<number, BrowserInspectedProcess>([[root.pid, current!]]);
    for (let iteration = 0; iteration < inv.records.length; iteration++) {
      let added = false;
      for (const candidate of inv.records) {
        if (!owned.has(candidate.pid) && owned.has(candidate.parentPid)) {
          owned.set(candidate.pid, candidate); added = true;
        }
      }
      if (!added) break;
    }
    const targetPort = port.toString(16).toUpperCase().padStart(4, '0');
    const readListener = (): string => {
      const inodes: string[] = [];
      for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
        let raw: string;
        try { raw = fs.readFileSync(file, 'utf8'); }
        catch { return denied('CDP_SOCKET_INSPECTION_UNAVAILABLE'); }
        for (const line of raw.split('\n').slice(1)) {
          if (!line.trim()) continue;
          const fields = line.trim().split(/\s+/);
          if (fields.length < 10) denied('CDP_SOCKET_INSPECTION_UNAVAILABLE');
          const [address, localPort] = fields[1].split(':');
          if (localPort !== targetPort || fields[3] !== '0A') continue;
          // This legacy launcher supports precisely one IPv4 loopback listener.
          // Reject wildcard, IPv6 and competing listeners on the same port.
          if (file !== '/proc/net/tcp' || address !== '0100007F' || !/^[1-9]\d*$/.test(fields[9]))
            denied('CDP_LISTENER_ADDRESS_UNSAFE');
          inodes.push(fields[9]);
        }
      }
      if (!inodes.length) denied('CDP_LOOPBACK_LISTENER_NOT_FOUND');
      if (inodes.length !== 1) denied('CDP_LISTENER_AMBIGUOUS');
      return inodes[0];
    };
    const inode = readListener();
    for (const [pid, expected] of owned) {
      if (!this.assertBirth(expected)) continue;
      let descriptors: string[];
      try { descriptors = fs.readdirSync(`/proc/${pid}/fd`); }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
        denied('CDP_SOCKET_INSPECTION_UNAVAILABLE');
      }
      for (const fd of descriptors) {
        let link: string;
        try { link = fs.readlinkSync(path.join('/proc', String(pid), 'fd', fd)); }
        catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
          return denied('CDP_SOCKET_INSPECTION_UNAVAILABLE');
        }
        if (link === `socket:[${inode}]`) {
          const owner = this.assertBirth(expected);
          if (!owner || owner.parentPid !== expected.parentPid || !this.assertBirth(root) || readListener() !== inode)
            denied('CDP_LISTENER_OWNERSHIP_CHANGED');
          return;
        }
      }
    }
    denied('CDP_LISTENER_NOT_OWNED');
  }
}
