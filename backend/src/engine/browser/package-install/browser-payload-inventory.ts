import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { BrowserPackageInstallError } from './browser-package-v2.schema';
import type { BrowserPackageV3Manifest } from './browser-package-v3.schema';

function bad(code: string): never { throw new BrowserPackageInstallError(code); }
export function assertMaterializationActive(signal?: AbortSignal): void {
  if (signal?.aborted) bad('JOB_CANCELLED');
}

/** The caller must provide an exclusively owned, backend-controlled parent.
 * These checks reject existing links and unsafe ownership, not concurrent same-UID attackers. */
export function assertPrivateMaterializationDirectory(root: string): void {
  if (!path.isAbsolute(root) || path.resolve(root) !== root) bad('MATERIALIZATION_DIRECTORY_UNSAFE');
  for (let current = root; ; current = path.dirname(current)) {
    const stat = fs.lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) bad('MATERIALIZATION_DIRECTORY_UNSAFE');
    if (current === root && process.platform !== 'win32' &&
        ((stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())))
      bad('MATERIALIZATION_DIRECTORY_UNSAFE');
    if (path.dirname(current) === current) break;
  }
}

async function verifyFile(location: string, size: number, digest: string, signal?: AbortSignal): Promise<void> {
  assertMaterializationActive(signal);
  const beforePath = fs.lstatSync(location);
  if (!beforePath.isFile() || beforePath.nlink !== 1 || beforePath.isSymbolicLink()) bad('ARTIFACT_FILE_UNSAFE');
  const fd = await fs.promises.open(location, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const before = await fd.stat();
    if (!before.isFile() || before.nlink !== 1 || before.dev !== beforePath.dev || before.ino !== beforePath.ino ||
        (process.platform !== 'win32' && (before.mode & 0o7177) !== 0)) bad('ARTIFACT_FILE_UNSAFE');
    if (before.size !== size) bad('ARTIFACT_HASH_MISMATCH');
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(128 * 1024);
    let offset = 0;
    while (offset < size) {
      assertMaterializationActive(signal);
      const { bytesRead } = await fd.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
      if (!bytesRead) bad('ARTIFACT_HASH_MISMATCH');
      hash.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    const after = await fd.stat();
    const afterPath = fs.lstatSync(location);
    if (afterPath.dev !== before.dev || afterPath.ino !== before.ino || afterPath.isSymbolicLink() ||
        after.size !== size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs ||
        after.nlink !== 1 || hash.digest('hex') !== digest) bad('ARTIFACT_HASH_MISMATCH');
  } finally { await fd.close(); }
}

/** Verify exact staged layout, including the original authenticated metadata bytes.
 * The manifest is already structurally validated by the materializer. */
export async function verifyMaterializedBrowserPayload(root: string, manifest: BrowserPackageV3Manifest,
    manifestBytes: Buffer, signature: Buffer, signal?: AbortSignal): Promise<void> {
  assertPrivateMaterializationDirectory(root);
  const expected = new Map(manifest.files.map(file => [file.path, { size: file.size, sha256: file.sha256 }]));
  for (const [name, bytes] of [['manifest.json', manifestBytes], ['manifest.sig', signature]] as const)
    expected.set(name, { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
  const directories = new Set<string>();
  for (const name of expected.keys()) {
    for (let dir = path.posix.dirname(name); dir !== '.'; dir = path.posix.dirname(dir)) directories.add(dir);
  }
  const seen = new Set<string>();
  const walk = async (dir: string, relative: string): Promise<void> => {
    assertMaterializationActive(signal);
    // opendir is incremental; stop immediately on an undeclared entry.
    const handle = await fs.promises.opendir(dir);
    for await (const entry of handle) {
      assertMaterializationActive(signal);
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      const location = path.join(dir, entry.name);
      if (entry.isDirectory() && directories.has(name)) {
        assertPrivateMaterializationDirectory(location);
        await walk(location, name);
      } else if (entry.isFile() && expected.has(name)) {
        const record = expected.get(name)!;
        await verifyFile(location, record.size, record.sha256, signal);
        seen.add(name);
      } else bad('ARTIFACT_UNEXPECTED_FILE');
    }
    // Flush directory entries bottom-up before handing a complete stage to Phase 4.
    if (process.platform !== 'win32') {
      const fd = await fs.promises.open(dir, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) |
        (fs.constants.O_NOFOLLOW ?? 0));
      try { await fd.sync(); } finally { await fd.close(); }
    }
  };
  await walk(root, '');
  if (seen.size !== expected.size) bad('ARTIFACT_FILE_MISSING');
  assertMaterializationActive(signal);
}
