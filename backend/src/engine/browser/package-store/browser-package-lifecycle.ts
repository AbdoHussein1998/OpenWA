import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { BrowserSwitchGate } from '../browser-switch-gate';
import { resolveBrowserProfileNamespace } from '../browser-profile-namespace';
import { managedBrowserProfileRoot } from '../runtime/browser-isolated-volume-allocator';
import { LocalBrowserVerificationLeases, BrowserVerificationLeaseError } from '../compatibility/browser-verification-lease';
import { BrowserPackageStorageMaintenance } from '../dependencies/browser-storage-maintenance';
import type { BrowserInstalledArtifactService } from '../dependencies/browser-installed-artifact.service';
import { BrowserPackagePaths } from './browser-package-paths';
import { assertPackageIdentity, assertSha256, BrowserPackageStoreError, type InstalledBrowserReference } from './browser-package-metadata';
import type { BrowserPackageStore } from './browser-package-store';
import { isTerminalBrowserInstallState } from './browser-install-job';
import type { BrowserPackageInstallJobs } from '../package-install/browser-install-job.coordinator';

/** Local administrative lifecycle. Never deletes installed bytes or credentials. */
export class BrowserPackageLifecycle {
  private readonly paths: BrowserPackagePaths;
  constructor(private readonly store: BrowserPackageStore,
    private readonly jobs: Pick<BrowserPackageInstallJobs, 'repository' | 'installationLeases'>,
    private readonly gate: BrowserSwitchGate,
    private readonly artifactVerifier?: Pick<BrowserInstalledArtifactService, 'inspectDisabledForEnable'>) {
    this.paths = new BrowserPackagePaths(path.dirname(jobs.repository.directory));
  }

  async execute(reference: InstalledBrowserReference, operation: 'disable' | 'enable' | 'remove' | 'cleanup') {
    reference = Object.freeze({ ...reference });
    assertPackageIdentity(reference.providerId, reference.version);
    assertSha256(reference.artifactSha256);
    if (reference.origin !== 'installed-package') throw new BrowserPackageStoreError('INVALID_PACKAGE', 'Installed reference required');
    if (process.env.BROWSER_PACKAGE_CLUSTER_MODE === 'true' || this.jobs.installationLeases.scope !== 'single-host')
      throw new BrowserPackageStoreError('LOCK_SCOPE_UNSUPPORTED', 'Lifecycle requires single-host maintenance');
    if (operation === 'cleanup' && process.platform !== 'linux')
      throw new BrowserPackageStoreError('STORAGE_UNSAFE', 'Staging cleanup is not certified on this platform');
    const endMaintenance = this.gate.reserveMaintenance();
    const operationId = randomUUID();
    try {
      this.gate.begin(operationId);
      const verification = await new LocalBrowserVerificationLeases(this.paths.root).acquire(reference, operationId)
        .catch(error => {
          if (error instanceof BrowserVerificationLeaseError)
            throw new BrowserPackageStoreError('PACKAGE_IN_USE', 'Verification ownership is unresolved');
          throw error;
        });
      try {
        const check = async () => {
          const record = await this.store.get(reference.providerId, reference.version);
          if (!record) throw new BrowserPackageStoreError('PACKAGE_NOT_FOUND', 'Package not found');
          if (record.reference.artifactSha256 !== reference.artifactSha256)
            throw new BrowserPackageStoreError('INVALID_PACKAGE', 'Package artifact hash mismatch');
          if (this.jobs.repository.list().some(job => job.package.providerId === reference.providerId &&
              job.package.version === reference.version && (!isTerminalBrowserInstallState(job.state) || job.state === 'recovery-required')))
            throw new BrowserPackageStoreError('PACKAGE_IN_USE', 'Installation or recovery is unresolved');
          if (operation === 'cleanup') {
            const stage = this.paths.stage(reference.providerId, reference.version);
            for (const value of [process.env.BROWSER_PROFILE_BASE_PATH, process.env.BRAVE_PROFILE_PATH ?? './data/brave-profiles',
              process.env.SESSION_DATA_PATH ?? './data/sessions', process.env.BAILEYS_AUTH_DIR ?? './data/baileys']) {
              if (!value) continue;
              const root = path.resolve(value);
              if (root === stage || root.startsWith(stage + path.sep) || stage.startsWith(root + path.sep))
                throw new BrowserPackageStoreError('STORAGE_UNSAFE', 'Staging overlaps credential storage');
            }
          }
          // Provider-major leases can cover another version of the same provider.
          // Conservatively refuse all mutations while a known namespace is owned.
          for (const root of new Set([managedBrowserProfileRoot(), managedBrowserProfileRoot(undefined, true)])) {
            if (operation === 'cleanup') {
              const stage = this.paths.stage(reference.providerId, reference.version);
              if (root === stage || root.startsWith(stage + path.sep) || stage.startsWith(root + path.sep))
                throw new BrowserPackageStoreError('STORAGE_UNSAFE', 'Staging overlaps a profile root');
            }
            const namespace = resolveBrowserProfileNamespace(root, reference);
            const leases = path.join(namespace.root, '.openwa-v2-profile-leases');
            this.paths.assertNoSymlink(leases);
            try {
              if (fs.readdirSync(leases).length)
                throw new BrowserPackageStoreError('PACKAGE_IN_USE', 'Managed profile ownership is unresolved');
            } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
          }
          await verification.assertCurrent();
          return record;
        };
        if (operation === 'cleanup') {
          const record = await check();
          if (!['failed', 'quarantined', 'disabled', 'removal-pending'].includes(record.state))
            throw new BrowserPackageStoreError('INVALID_STATE', 'Staging cleanup requires inactive package state');
          const stagingRemoved = await new BrowserPackageStorageMaintenance(this.store, {
            root: this.paths.root, leases: this.jobs.installationLeases,
          }).removeFailedStaging(reference, undefined, async () => { await check(); });
          return { record, stagingRemoved };
        }
        const install = await this.jobs.installationLeases.acquire(`${reference.providerId}/${reference.version}`, operationId);
        try {
          const before = await check();
          await install.assertOwned();
          if (operation === 'enable') {
            if (!this.artifactVerifier || before.state !== 'disabled' || !before.installDirectory || !before.manifestSha256 || before.failureCode)
              throw new BrowserPackageStoreError('INVALID_STATE', 'Only verified disabled V3 artifacts can be enabled');
            const receipt = await this.artifactVerifier.inspectDisabledForEnable(reference);
            if (receipt.manifestSchemaVersion !== 3 || !receipt.runnableOnHost ||
                receipt.reference.providerId !== reference.providerId || receipt.reference.version !== reference.version ||
                receipt.reference.artifactSha256 !== reference.artifactSha256 || receipt.reference.origin !== reference.origin ||
                receipt.manifestSha256 !== before.manifestSha256)
              throw new BrowserPackageStoreError('INVALID_STATE', 'Artifact is not eligible for re-enable');
            const latest = await check();
            if (latest.revision !== before.revision)
              throw new BrowserPackageStoreError('INVALID_STATE', 'Package changed during re-enable');
            await install.assertOwned();
            const record = await this.store.enableVersion(reference, before.revision);
            return { record, stagingRemoved: false };
          }
          const record = operation === 'disable' ? await this.store.disableVersion(reference) : await this.store.requestRemoval(reference);
          return { record, stagingRemoved: false };
        } finally { await install.release(); }
      } finally { await verification.release(); }
    } finally { this.gate.end(operationId); endMaintenance(); }
  }
}
