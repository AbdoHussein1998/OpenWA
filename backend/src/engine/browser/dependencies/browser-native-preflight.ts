import * as fs from 'node:fs';
import * as path from 'node:path';
import type { BrowserHostArch, BrowserHostOs } from '../contracts/browser-provider-descriptor';
import type { BrowserPackageManifest } from '../package-install/browser-package-manifest';
import type { BrowserDependencyFinding, BrowserHostFingerprint } from './browser-dependency-contracts';

function finding(code: BrowserDependencyFinding['code'], severity: BrowserDependencyFinding['severity'], remedy: string): BrowserDependencyFinding {
  return { code, severity, remedy };
}
const f = finding;

export interface HostInspectionOptions {
  /** Deterministic injection is for test harnesses; production uses the actual Node host. */
  readonly host?: BrowserHostFingerprint;
  readonly libraryRoots?: readonly string[];
  readonly mountInfo?: string | null;
}

export function currentBrowserHost(): BrowserHostFingerprint {
  const os = process.platform as BrowserHostOs;
  const arch = process.arch as BrowserHostArch;
  if (os === 'win32') return { os, arch, abi: 'msvc' };
  if (os === 'darwin') return { os, arch, abi: 'darwin' };
  if (os !== 'linux') return { os, arch, abi: 'unknown' };
  const snapshot = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined;
  const glibc = snapshot?.header?.glibcVersionRuntime;
  if (typeof glibc === 'string' && /^\d+\.\d+$/.test(glibc)) return { os, arch, abi: 'gnu', glibcVersion: glibc };
  const musl = ['/lib', '/usr/lib'].some(dir => {
    try { return fs.readdirSync(dir).some(n => /^ld-musl-[a-zA-Z0-9_-]+\.so\.1$/.test(n)); }
    catch { return false; }
  });
  return { os, arch, abi: musl ? 'musl' : 'unknown' };
}

/** Check actual executable header; never use `ldd` (which may execute an untrusted ELF). */
export function inspectNativeExecutableHeader(bytes: Buffer, os: BrowserHostOs, arch: BrowserHostArch): boolean {
  if (bytes.length < 64) return false;
  if (os === 'linux') {
    if (!bytes.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) || bytes[5] !== 1) return false;
    const machine = bytes.readUInt16LE(18);
    const expected: Record<string, [number, number]> = { x64: [2, 62], arm64: [2, 183], ia32: [1, 3], arm: [1, 40] };
    return !!expected[arch] && bytes[4] === expected[arch][0] && machine === expected[arch][1];
  }
  if (os === 'win32') {
    if (bytes.toString('ascii', 0, 2) !== 'MZ') return false;
    const peOffset = bytes.readUInt32LE(0x3c);
    if (peOffset < 64 || peOffset + 6 > bytes.length || bytes.toString('ascii', peOffset, peOffset + 4) !== 'PE\0\0') return false;
    return bytes.readUInt16LE(peOffset + 4) === ({ x64: 0x8664, arm64: 0xaa64, ia32: 0x14c, arm: 0x1c0 } as Record<string, number>)[arch];
  }
  if (os === 'darwin') {
    const magic = bytes.readUInt32LE(0);
    if (![0xfeedface, 0xfeedfacf].includes(magic)) return false; // universal/fat binaries require a future audited parser
    const cpu = bytes.readUInt32LE(4);
    return cpu === ({ x64: 0x01000007, arm64: 0x0100000c, ia32: 7, arm: 12 } as Record<string, number>)[arch];
  }
  return false;
}

function parseVersion(value: string | undefined): [number, number] | null {
  if (!value || !/^\d{1,3}\.\d{1,3}$/.test(value)) return null;
  const [major, minor] = value.split('.').map(Number); return [major, minor];
}

function unescapeMountPath(mount: string): string { return mount.replace(/\\(040|011|012|134)/g, (_, n: string) => String.fromCharCode(parseInt(n, 8))); }
/** Determine whether the deepest Linux mount forbids execution; unknown does not imply safe. */
export function mountExecutionStatus(absolutePath: string, mountInfo?: string | null): 'exec' | 'noexec' | 'unknown' {
  if (process.platform !== 'linux' && mountInfo === undefined) return 'unknown';
  let text = mountInfo;
  if (text === undefined) { try { text = fs.readFileSync('/proc/self/mountinfo', 'utf8'); } catch { return 'unknown'; } }
  if (!text) return 'unknown';
  let longest = -1;
  let result: 'exec' | 'noexec' | 'unknown' = 'unknown';
  for (const line of text.split('\n')) {
    const halves = line.split(' - ');
    if (halves.length !== 2) continue;
    const head = halves[0].split(' '), tail = halves[1].split(' ');
    if (head.length < 6 || tail.length < 3) continue;
    const root = unescapeMountPath(head[4]);
    if (!root.startsWith('/') || !(absolutePath === root || absolutePath.startsWith(root.replace(/\/$/, '') + '/'))) continue;
    if (root.length <= longest) continue;
    const options = [...head[5].split(','), ...tail[2].split(',')];
    result = options.includes('noexec') ? 'noexec' : 'exec'; longest = root.length;
  }
  return result;
}

const TRUSTED_LIB_ROOTS: Record<string, readonly string[]> = {
  linux: ['/lib', '/lib64', '/usr/lib', '/usr/lib64', '/usr/local/lib'],
  win32: [], darwin: ['/usr/lib', '/System/Library/Frameworks'],
};

// Debian and Ubuntu place many native libraries in architecture-specific directories.
// Use only fixed, host-architecture roots, never package-supplied search paths.
const LINUX_MULTIARCH: Partial<Record<BrowserHostArch, string>> = {
  x64: 'x86_64-linux-gnu', arm64: 'aarch64-linux-gnu',
  ia32: 'i386-linux-gnu', arm: 'arm-linux-gnueabihf',
};

function nativeLibraryRoots(host: BrowserHostFingerprint): readonly string[] {
  const base = TRUSTED_LIB_ROOTS[host.os] ?? [];
  const multiarch = host.os === 'linux' && host.abi === 'gnu' ? LINUX_MULTIARCH[host.arch] : undefined;
  return multiarch ? [...base, ...base.map(root => path.join(root, multiarch))] : base;
}

export function assessNativeHost(
  manifest: BrowserPackageManifest,
  entrypoint: string,
  header: Buffer,
  options: HostInspectionOptions = {},
): { host: BrowserHostFingerprint; findings: BrowserDependencyFinding[] } {
  const host = options.host ?? currentBrowserHost();
  const findings: BrowserDependencyFinding[] = [];
  if (!manifest.platforms.some(p => p.os === host.os && p.arch === host.arch))
    findings.push(f('HOST_PLATFORM_UNSUPPORTED', 'blocker', 'Install the release built for this operating system and CPU architecture.'));
  const requirements = manifest.hostRequirements;
  if (requirements?.abi && host.abi !== requirements.abi)
    findings.push(f(host.abi === 'unknown' ? 'HOST_ABI_UNKNOWN' : 'HOST_ABI_UNSUPPORTED', 'blocker', 'Use a browser build matching the host C runtime/ABI.'));
  if (requirements?.minGlibc) {
    const detected = parseVersion(host.glibcVersion);
    const required = parseVersion(requirements.minGlibc);
    if (!detected || !required) findings.push(f('GLIBC_VERSION_UNKNOWN', 'blocker',
      required ? `Manifest declares minimum glibc ${required.join('.')}; detected version is unknown. Verify the host C runtime.`
        : 'The declared minimum glibc version is invalid. Verify the signed manifest.'));
    else {
      const [a, b] = detected, [minimumMajor, minimumMinor] = required;
      if (a < minimumMajor || (a === minimumMajor && b < minimumMinor))
        findings.push(f('GLIBC_VERSION_TOO_OLD', 'blocker',
          `Manifest declares minimum glibc ${required.join('.')}; detected ${detected.join('.')}. Use a compatible host/container image.`));
    }
  }
  if (!inspectNativeExecutableHeader(header, host.os, host.arch))
    findings.push(f('EXECUTABLE_ARCH_MISMATCH', 'blocker', 'The entrypoint must be a native executable matching the current host. Scripts and foreign executables are unsupported.'));
  if (host.os !== 'win32') {
    const stat = fs.statSync(entrypoint);
    if ((stat.mode & 0o111) === 0)
      findings.push(f('EXECUTABLE_PERMISSION_DENIED', 'blocker', 'Prepare the signed entrypoint execute permission before probing the runtime.'));
    if (host.os === 'linux') {
      const state = mountExecutionStatus(path.resolve(entrypoint), options.mountInfo);
      if (state === 'noexec') findings.push(f('EXECUTABLE_NOEXEC_MOUNT', 'blocker', 'Use an execution-capable, dedicated artifact volume.'));
      else if (state === 'unknown') findings.push(f('EXECUTABLE_MOUNT_STATUS_UNKNOWN', 'blocker', 'Verify Linux mount options before running the browser.'));
    }
  } else findings.push(f('WINDOWS_ACL_NOT_VERIFIED', 'warning', 'Review the installed binary and directory ACLs for the service account.'));
  // Never follow manifest-provided absolute paths or dynamically run ldd/otool.
  for (const name of requirements?.nativeLibraries ?? []) {
    const roots = options.libraryRoots ?? nativeLibraryRoots(host);
    if (!roots.some(root => {
      if (!path.isAbsolute(root)) return false;
      try { return fs.statSync(path.join(root, name)).isFile(); } catch { return false; }
    })) findings.push(f('NATIVE_LIBRARY_MISSING', 'blocker', 'A signed package prerequisite is missing; install it outside OpenWA with operator approval.'));
  }
  // A private working directory is NOT an OS sandbox. I3 must enforce process/container isolation.
  findings.push(f('HOST_SANDBOX_NOT_VERIFIED', 'warning', 'Host sandboxing and process ownership are assessed by the I3 runtime supervisor.'));
  return { host, findings };
}
