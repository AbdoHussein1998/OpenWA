import * as fs from 'node:fs';
import * as path from 'node:path';
import { BrowserPackageStoreError } from './browser-package-metadata';
import type { BrowserPackagePaths } from './browser-package-paths';

function unsafe(): never {
  throw new BrowserPackageStoreError('STORAGE_UNSAFE', 'Unsafe artifact removal tree');
}
function within(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
}
/** Linux only, under exclusive maintenance in a trusted private store. No hostile concurrent writers. */
export function assertSafeArtifactRemoval(paths: BrowserPackagePaths, artifact: string, protectedRoots: readonly string[]): boolean {
  if (process.platform !== 'linux' || artifact === paths.artifactsRoot || !within(artifact, paths.artifactsRoot)) unsafe();
  paths.assertNoSymlink(artifact);
  for (const value of protectedRoots) {
    const root = path.resolve(value);
    paths.assertNoSymlink(root);
    if (within(root, artifact) || within(artifact, root)) unsafe();
  }
  let top: fs.Stats;
  try { top = fs.lstatSync(artifact); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
  if (!top.isDirectory()) unsafe();
  // Device comparison alone misses same-device bind mounts. Reject mountpoints inside the tree.
  const mounts = fs.readFileSync('/proc/self/mountinfo', 'utf8');
  if (!mounts.trim()) unsafe();
  for (const line of mounts.trim().split('\n')) {
    const fields = line.split(' ');
    if (fields.length < 10 || !fields.includes('-') || !fields[4].startsWith('/')) unsafe();
    const mount = fields[4].replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
    if (within(mount, artifact)) unsafe();
  }
  let count = 0;
  function walk(location: string, depth: number): void {
    if (++count > 30000 || depth > 20) unsafe();
    const stat = fs.lstatSync(location);
    if (stat.dev !== top.dev || stat.isSymbolicLink()) unsafe();
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(location)) walk(path.join(location, name), depth + 1);
    } else if (!stat.isFile() || stat.nlink !== 1) unsafe();
  }
  walk(artifact, 0);
  return true;
}
export function syncRemovalDirectory(directory: string): void {
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
