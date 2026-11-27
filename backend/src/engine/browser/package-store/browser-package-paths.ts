import * as fs from 'fs';
import * as path from 'path';
import { assertPackageIdentity, BrowserPackageStoreError } from './browser-package-metadata';

/** No package code, archives or profiles are written into backend src/. */
export class BrowserPackagePaths {
  readonly root: string;
  constructor(root = path.resolve(process.cwd(), 'data', 'browser-packages', 'v2')) {
    this.root = path.resolve(root);
    const sourceRoot = path.resolve(process.cwd(), 'src');
    if (this.root === sourceRoot || this.root.startsWith(sourceRoot + path.sep)) {
      throw new BrowserPackageStoreError('STORAGE_UNSAFE', 'Browser package data must not be stored in backend src/');
    }
  }

  get metadataRoot(): string { return path.join(this.root, 'records'); }
  get artifactsRoot(): string { return path.join(this.root, 'artifacts'); }
  get stagingRoot(): string { return path.join(this.root, 'staging'); }
  get locksRoot(): string { return path.join(this.root, 'locks'); }
  get activePointer(): string { return path.join(this.root, 'active.json'); }

  record(providerId: string, version: string): string {
    assertPackageIdentity(providerId, version);
    return path.join(this.metadataRoot, providerId, `${version}.json`);
  }
  artifact(providerId: string, version: string): string {
    assertPackageIdentity(providerId, version);
    return path.join(this.artifactsRoot, providerId, version);
  }
  stage(providerId: string, version: string): string {
    assertPackageIdentity(providerId, version);
    return path.join(this.stagingRoot, providerId, version);
  }

  /** Guard existing ancestors, including the persistent data root, against symlinks. */
  assertNoSymlink(target: string): void {
    let current = path.resolve(target);
    while (true) {
      try {
        const stat = fs.lstatSync(current);
        if (stat.isSymbolicLink()) throw new BrowserPackageStoreError('STORAGE_UNSAFE', 'Browser package path contains a symlink');
        if (current !== path.resolve(target) && !stat.isDirectory())
          throw new BrowserPackageStoreError('STORAGE_UNSAFE', 'Browser package path ancestor is not a directory');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }

  ensurePrivateDirectory(directory: string): void {
    const absolute = path.resolve(directory);
    if (absolute !== this.root && !absolute.startsWith(this.root + path.sep))
      throw new BrowserPackageStoreError('STORAGE_UNSAFE', 'Package directory escaped the private data root');
    this.assertNoSymlink(absolute);
    fs.mkdirSync(absolute, { recursive: true, mode: 0o700 });
    this.assertNoSymlink(absolute);
    if (!fs.statSync(absolute).isDirectory())
      throw new BrowserPackageStoreError('STORAGE_UNSAFE', 'Package directory is not a directory');
  }
}
