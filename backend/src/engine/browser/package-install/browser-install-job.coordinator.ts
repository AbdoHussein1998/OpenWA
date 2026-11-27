import { createLogger } from '../../../common/services/logger.service';
import { installationStage } from '../../../common/services/logging/log-observability';
import { runWithLogRoot, getOperationalLogContext } from '../../../common/services/logging/log-context';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { BrowserPackagePaths } from '../package-store/browser-package-paths';
import { FilesystemBrowserPackageLock } from '../package-store/browser-package-lock';
import type { BrowserInstallationLeaseProvider } from '../package-store/browser-package-lock';
import type { BrowserPackageStore } from '../package-store/browser-package-store';
import { isTerminalBrowserInstallState } from '../package-store/browser-install-job';
import { BrowserInstalledArtifactService } from '../dependencies/browser-installed-artifact.service';
import { BrowserDependencyError } from '../dependencies/browser-dependency-contracts';
import { BrowserInstallReadinessChecks, type InstallRegistry } from './browser-install-readiness';
import type { BrowserInstallReadiness, BrowserInstallJob, BrowserInstallJobCoordinator, BrowserInstallJobProgressEvent, BrowserInstallDownloadProgress } from '../package-store/browser-install-job';
import type { BrowserPackageReservation, InstalledBrowserReference } from '../package-store/browser-package-metadata';
import { BrowserPackageSignatureVerifier, BrowserPublisherTrustStore, type PublisherKey } from './browser-package-signature.service';
import { BrowserPackageInstallError, reservationForManifest } from './browser-package-v2.schema';
import { parseInstallableBrowserPluginManifest } from './browser-plugin-install-policy';
import { BrowserPluginSettings } from './browser-plugin-settings';
import { BrowserFileBundle } from './browser-file-bundle';
import { V3_MAX_COMPRESSED_BYTES } from './browser-package-v3.schema';
import { BrowserInstallJobRepository } from './browser-install-job.repository';
import { LocalBrowserInstallationLeases } from './browser-installation-lease';
import { BrowserPackageStorageMaintenance } from '../dependencies/browser-storage-maintenance';
import { BrowserPayloadMaterializer } from './browser-payload-materializer';
import { BrowserArtifactFetcher, type BrowserApprovedCatalogRelease } from './browser-artifact-fetch.service';

function sameReservation(a: BrowserPackageReservation, b: BrowserPackageReservation): boolean {
  return !!a && !!b && a.providerId === b.providerId && a.version === b.version &&
    a.artifactSha256 === b.artifactSha256 && a.runtimeKind === b.runtimeKind && a.profileKind === b.profileKind;
}
function configuredQuotaBytes(): number {
  const text = process.env.BROWSER_PLUGIN_TOTAL_DISK_QUOTA_BYTES ?? String(2 * 1024 * 1024 * 1024);
  if (!/^[1-9][0-9]{0,13}$/.test(text) || !Number.isSafeInteger(Number(text)) ||
      Number(text) < 256 * 1024 * 1024 || Number(text) > 10 * 1024 * 1024 * 1024 * 1024)
    throw new BrowserPackageInstallError('QUOTA_CONFIGURATION_INVALID');
  return Number(text);
}
function codeOf(error: unknown): string {
  if ((error instanceof BrowserPackageInstallError || error instanceof BrowserDependencyError) && /^[A-Z][A-Z0-9_]{2,63}$/.test(error.code)) return error.code;
  if (error && typeof error === 'object' && 'code' in error &&
      ['QUOTA_INVALID', 'PACKAGE_QUOTA_EXCEEDED', 'ARTIFACT_UNSAFE_NODE', 'ARTIFACT_USAGE_LIMIT'].includes(String(error.code)))
    return String(error.code);
  if (error && typeof error === 'object' && 'code' in error &&
      ['PACKAGE_EXISTS', 'LOCK_BUSY', 'INVALID_STATE', 'STORAGE_UNSAFE'].includes(String(error.code)))
    return String(error.code);
  return 'INSTALL_FAILED';
}

/**
 * Installs signed bytes, prepares permissions and checks static host/registry readiness.
 * No native invocation or activation is authorized by installation.
 * A local process crash requires explicit reconciliation, not an unsafe stale-lease takeover.
 */
export class BrowserPackageInstallJobs implements BrowserInstallJobCoordinator {
  private readonly logger = createLogger('BrowserInstallJobs');
  readonly installationLeases: BrowserInstallationLeaseProvider;
  readonly repository: BrowserInstallJobRepository;
  private readonly paths: BrowserPackagePaths;
  private readonly settings: BrowserPluginSettings;
  private readonly intakeLock: FilesystemBrowserPackageLock;
  private readonly readinessChecks: BrowserInstallReadinessChecks;
  private readonly running = new Map<string, AbortController>();
  private readonly observers = new Set<(event: BrowserInstallJobProgressEvent) => void>();

  constructor(private readonly packages: BrowserPackageStore, options: {
    readonly root?: string;
    readonly trustedPublishers?: Readonly<Record<string, string>>;
    readonly catalog?: readonly BrowserApprovedCatalogRelease[];
    readonly leases?: BrowserInstallationLeaseProvider;
    readonly clusterMode?: boolean;
    readonly registry?: InstallRegistry;
  } = {}) {
    this.paths = new BrowserPackagePaths(options.root);
    this.repository = new BrowserInstallJobRepository(this.paths);
    this.settings = new BrowserPluginSettings(this.paths.root);
    this.intakeLock = new FilesystemBrowserPackageLock(this.paths);
    this.installationLeases = options.leases ?? new LocalBrowserInstallationLeases(this.paths);
    this.signer = new BrowserPackageSignatureVerifier(options.trustedPublishers, this.paths.root);
    // Explicitly supplied registries remain strict and cannot be modified by an upload.
    this.autoEnrollPublishers = options.trustedPublishers === undefined;
    this.fetcher = new BrowserArtifactFetcher(options.catalog);
    this.readinessChecks = new BrowserInstallReadinessChecks(new BrowserInstalledArtifactService(packages, {
      root: this.paths.root, trustedPublishers: options.trustedPublishers,
    }), options.registry);
    if (options.clusterMode || process.env.BROWSER_PACKAGE_CLUSTER_MODE === 'true') throw new BrowserPackageInstallError('CLUSTER_INSTALL_UNSUPPORTED');
  }
  private readonly signer: BrowserPackageSignatureVerifier;
  private readonly autoEnrollPublishers: boolean;
  private readonly fetcher: BrowserArtifactFetcher;

  private async inspectFileV3(filename: string, expectedSha256: string) {
    const bundle = await BrowserFileBundle.open(filename);
    const manifestBytes = await bundle.metadata('manifest.json', 128 * 1024);
    let json: unknown;
    try { json = JSON.parse(manifestBytes.toString('utf8')); }
    catch { throw new BrowserPackageInstallError('MANIFEST_JSON_INVALID'); }
    const manifest = parseInstallableBrowserPluginManifest(json);
    const signature = await bundle.metadata('manifest.sig', 64);
    this.signer.verify(manifest.publisherId, manifestBytes, signature);
    const actualSha256 = await bundle.digestSha256();
    if (actualSha256 !== expectedSha256) throw new BrowserPackageInstallError('JOB_BUNDLE_HASH_MISMATCH');
    await bundle.verifyBundledFiles(manifest);
    return { bundle, manifest, manifestBytes, signature, reservation: reservationForManifest(manifest, actualSha256) };
  }

  /** Persist an approved catalog job before any DNS lookup or network side-effect. */
  async enqueueApprovedCatalog(catalogId: string, idempotencyKey?: string): Promise<BrowserInstallJob> {
    this.settings.assertEnabled();
    if (idempotencyKey !== undefined && !/^[a-zA-Z0-9._:-]{8,128}$/.test(idempotencyKey))
      throw new BrowserPackageInstallError('IDEMPOTENCY_KEY_INVALID');
    const entry = this.fetcher.get(catalogId);
    if (entry.schemaVersion !== 3) throw new BrowserPackageInstallError('LEGACY_PLUGIN_FORMAT_UNSUPPORTED');
    const job = await this.intakeLock.runExclusive('global-browser-plugin-install-intake-lock', async () => {
      this.settings.assertEnabled();
      if (idempotencyKey) {
        const previous = this.repository.list().find(j => j.idempotencyKey === idempotencyKey);
        if (previous) {
          if (!sameReservation(previous.package, entry.package))
            throw new BrowserPackageInstallError('IDEMPOTENCY_CONFLICT');
          return previous;
        }
      }
      if (this.repository.list().filter(j => !isTerminalBrowserInstallState(j.state)).length >= 2)
        throw new BrowserPackageInstallError('INSTALL_QUEUE_FULL');
      const now = new Date().toISOString();
      const next: BrowserInstallJob = { id: randomUUID(), package: entry.package, state: 'queued',
        progressPercent: 0, revision: 0, createdAt: now, updatedAt: now,
        source: 'catalog-v3', catalogId, ...(idempotencyKey ? { idempotencyKey } : {}) };
      this.repository.persist(next, true);
      installationStage(this.logger, next);
      return next;
    });
    if (job.state === 'queued') {
      const parent = getOperationalLogContext();
      void Promise.resolve().then(() => runWithLogRoot({ correlationId: parent?.correlationId, parentOperationId: parent?.operationId, operationId: randomUUID(), installationId: job.id, detached: true },
        () => this.processJob(job.id))).catch(() => undefined);
    }
    return job;
  }

  /** File-backed V3 intake; manifest and all payload bytes are independently checked. */
  async enqueueSignedFile(uploadPath: string, idempotencyKey?: string): Promise<BrowserInstallJob> {
    this.settings.assertEnabled();
    if (idempotencyKey !== undefined && !/^[a-zA-Z0-9._:-]{8,128}$/.test(idempotencyKey))
      throw new BrowserPackageInstallError('IDEMPOTENCY_KEY_INVALID');
    const bundle = await BrowserFileBundle.open(uploadPath, { inspectManifestOnly: true });
    const manifestBytes = await bundle.metadata('manifest.json', 128 * 1024);
    let raw: unknown;
    try { raw = JSON.parse(manifestBytes.toString('utf8')); }
    catch { throw new BrowserPackageInstallError('MANIFEST_JSON_INVALID'); }
    const manifest = parseInstallableBrowserPluginManifest(raw);
    const signature = await bundle.metadata('manifest.sig', 64);
    // Only administrator-authorized local file intake can enroll a first-use key.
    // Worker, catalog, preflight and runtime verification continue using persisted keys.
    let proposedKey: PublisherKey | undefined;
    try { this.signer.verify(manifest.publisherId, manifestBytes, signature); }
    catch (error) {
      if (!this.autoEnrollPublishers || !(error instanceof BrowserPackageInstallError) ||
          error.code !== 'PUBLISHER_UNTRUSTED') throw error;
      proposedKey = await bundle.embeddedPublisher(manifest.publisherId);
      if (!proposedKey) throw error;
      new BrowserPackageSignatureVerifier({ [manifest.publisherId]: { keys: [proposedKey] } })
        .verify(manifest.publisherId, manifestBytes, signature);
    }
    await bundle.verifyBundledFiles(manifest);
    const reservation = reservationForManifest(manifest, await bundle.digestSha256());
    const job = await this.intakeLock.runExclusive('global-browser-plugin-install-intake-lock', async () => {
      this.settings.assertEnabled();
      if (idempotencyKey) {
        const previous = this.repository.list().find(j => j.idempotencyKey === idempotencyKey);
        if (previous) {
          if (!sameReservation(previous.package, reservation))
            throw new BrowserPackageInstallError('IDEMPOTENCY_CONFLICT');
          return previous;
        }
      }
      if (this.repository.list().filter(j => !isTerminalBrowserInstallState(j.state)).length >= 2)
        throw new BrowserPackageInstallError('INSTALL_QUEUE_FULL');
      const now = new Date().toISOString();
      const next: BrowserInstallJob = { id: randomUUID(), package: reservation, source: 'file-v3', state: 'queued',
        progressPercent: 0, revision: 0, createdAt: now, updatedAt: now,
        ...(idempotencyKey ? { idempotencyKey } : {}) };
      this.assertSpace(fs.statSync(uploadPath).size);
      // Pin the verified key before the durable job can be claimed. Concurrent explicit
      // enrollment is never overwritten; it must verify the very same signed bytes.
      if (proposedKey) {
        try {
          await new BrowserPublisherTrustStore(this.paths.root).enroll({
            [manifest.publisherId]: { keys: [proposedKey] },
          }, true);
          this.logger.warn('Browser publisher automatically enrolled on first upload', {
            publisherId: manifest.publisherId, keyId: proposedKey.id,
            reasonCode: 'PUBLISHER_AUTO_ENROLLED',
          });
        } catch (error) {
          if (!(error instanceof BrowserPackageInstallError) || error.code !== 'PUBLISHER_ALREADY_ENROLLED') throw error;
        }
      }
      this.signer.verify(manifest.publisherId, manifestBytes, signature);
      this.repository.persist(next, true);
      installationStage(this.logger, next);
      try { await this.repository.saveUploadFile(next.id, uploadPath, V3_MAX_COMPRESSED_BYTES, reservation.artifactSha256); }
      catch (error) {
        const current = this.repository.get(next.id)!;
        const code = codeOf(error);
        const uncertain = code === 'JOB_UPLOAD_CLEANUP_FAILED' || code === 'JOB_UPLOAD_CONFLICT';
        this.change(current, uncertain ? 'recovery-required' : current.state === 'cancel-requested' ? 'cancelled' : 'failed',
          0, code === 'INSTALL_FAILED' ? 'UPLOAD_PERSIST_FAILED' : code);
        throw error;
      }
      return next;
    });
    if (job.state === 'queued') {
      const parent = getOperationalLogContext();
      void Promise.resolve().then(() => runWithLogRoot({ correlationId: parent?.correlationId, parentOperationId: parent?.operationId, operationId: randomUUID(), installationId: job.id, detached: true },
        () => this.processJob(job.id))).catch(() => undefined);
    }
    return job;
  }

  private change(previous: BrowserInstallJob, state: BrowserInstallJob['state'], progressPercent: number,
    failureCode?: string, download?: BrowserInstallDownloadProgress, workspaceBytes?: number,
    evidence?: Pick<BrowserInstallJob, 'artifactPublished' | 'readiness'>): BrowserInstallJob {
    let changedState = false;
    const next = this.repository.update(previous.id, current => {
      if (isTerminalBrowserInstallState(current.state)) return current;
      if (current.state === 'cancel-requested' && !['cancelled', 'recovery-required'].includes(state))
        throw new BrowserPackageInstallError('JOB_CANCELLED');
      if (current.revision !== previous.revision) throw new BrowserPackageInstallError('JOB_STATE_CHANGED');
      changedState = current.state !== state;
      return { ...current, state, progressPercent: Math.max(current.progressPercent, progressPercent),
        revision: current.revision + 1, updatedAt: new Date().toISOString(),
        ...(failureCode ? { failureCode } : {}), ...(download ? { download } : {}),
        ...(workspaceBytes !== undefined ? { workspaceBytes } : {}),
        ...(state === 'acquiring-lease' ? { workerClaimed: true } : {}), ...evidence };
    });
    if (changedState) installationStage(this.logger, next, previous.state);
    const event: BrowserInstallJobProgressEvent = { jobId: next.id, revision: next.revision,
      state: next.state, progressPercent: next.progressPercent, timestamp: next.updatedAt,
      ...(next.download ? { download: next.download } : {}), ...(failureCode ? { code: failureCode } : {}),
      ...(next.artifactPublished ? { artifactPublished: true } : {}) };
    for (const cb of this.observers) { try { cb(event); } catch { /* Observers cannot break installer */ } }
    return next;
  }
  private assertSpace(additionalBytes: number, excludingJob?: string): void {
    // Intentionally conservative: bytes already written by another active worker can be
    // counted twice. Never discount a live reservation based on a racy filesystem scan.
    additionalBytes += this.repository.list().filter(j => j.id !== excludingJob && !isTerminalBrowserInstallState(j.state))
      .reduce((sum, j) => sum + (j.workspaceBytes ?? 0), 0);
    new BrowserPackageStorageMaintenance(this.packages, { root: this.paths.root })
      .assertWithinQuota(additionalBytes, configuredQuotaBytes());
    const stat = fs.statfsSync(this.paths.root);
    const free = Number(stat.bavail) * Number(stat.bsize);
    if (!Number.isSafeInteger(free) || free < additionalBytes)
      throw new BrowserPackageInstallError('INSTALL_SPACE_INSUFFICIENT');
  }
  private async reserveWorkspace(id: string, bytes: number, signal: AbortSignal): Promise<void> {
    const deadline = Date.now() + 60_000;
    for (;;) {
      this.active(id, signal);
      let entered = false;
      try {
        await this.intakeLock.runExclusive('global-browser-plugin-install-intake-lock', async () => {
          entered = true;
          this.assertSpace(bytes, id);
          const current = this.active(id, signal);
          this.change(current, current.state, current.progressPercent, undefined, undefined, bytes);
        });
        return;
      } catch (e) {
        if (entered || (e as { code?: string }).code !== 'LOCK_BUSY' || Date.now() >= deadline) throw e;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
  }
  catalogReleases() { return this.fetcher.list(); }
  async getJob(jobId: string): Promise<BrowserInstallJob | null> { return this.repository.get(jobId); }
  subscribe(cb: (e: BrowserInstallJobProgressEvent) => void): () => void {
    this.observers.add(cb); return () => { this.observers.delete(cb); };
  }
  async getPinnedReference(jobId: string): Promise<InstalledBrowserReference | null> {
    const job = await this.getJob(jobId);
    if (!job) return null;
    const record = await this.packages.get(job.package.providerId, job.package.version);
    if (!record || record.reference.artifactSha256 !== job.package.artifactSha256) return null;
    return record.reference;
  }

  async requestCancellation(jobId: string): Promise<BrowserInstallJob> {
    const current = this.repository.get(jobId);
    if (!current) throw new BrowserPackageInstallError('JOB_NOT_FOUND');
    if (isTerminalBrowserInstallState(current.state) || current.state === 'cancel-requested') return current;
    if (current.state === 'publishing') throw new BrowserPackageInstallError('PUBLICATION_ALREADY_STARTED');
    const next = this.change(current, 'cancel-requested', current.progressPercent);
    this.running.get(jobId)?.abort();
    return next;
  }
  private active(id: string, signal: AbortSignal): BrowserInstallJob {
    const latest = this.repository.get(id);
    if (signal.aborted || latest?.state === 'cancel-requested') throw new BrowserPackageInstallError('JOB_CANCELLED');
    if (!latest || isTerminalBrowserInstallState(latest.state)) throw new BrowserPackageInstallError('JOB_STATE_CHANGED');
    return latest;
  }

  private async processJob(id: string): Promise<void> {
    let job = this.repository.get(id);
    if (!job || !['queued', 'cancel-requested'].includes(job.state) || this.running.has(id)) return;
    if (job.source !== 'file-v3' && job.source !== 'catalog-v3') {
      this.change(job, 'recovery-required', job.progressPercent, 'LEGACY_PLUGIN_FORMAT_UNSUPPORTED');
      return;
    }
    // Claim the queued journal before asynchronous work. The API deployment is single-host;
    // the workspace lock serializes materialization across processes sharing this root.
    const controller = new AbortController();
    if (job.state === 'cancel-requested') {
      if (job.workerClaimed) return;
      this.repository.deleteUpload(id);
      this.change(job, 'cancelled', job.progressPercent);
      return;
    }
    try { job = this.change(job, 'acquiring-lease', 5); }
    catch (e) {
      if (this.repository.get(id)?.state === 'cancel-requested' && !this.repository.get(id)?.workerClaimed) {
        this.repository.deleteUpload(id);
        this.change(this.repository.get(id)!, 'cancelled', 0);
      }
      return;
    }
    this.running.set(id, controller);
    const signal = controller.signal;
    const poll = setInterval(() => {
      try {
        const state = this.repository.get(id)?.state;
        if (!state || state === 'cancel-requested' || state === 'recovery-required') controller.abort();
      } catch { controller.abort(); }
    }, 200);
    poll.unref();
    let lease: Awaited<ReturnType<BrowserInstallationLeaseProvider['acquire']>> | undefined;
    let reference: InstalledBrowserReference | undefined;
    let stageOwned: string | undefined;
    let renamed = false;
    let committed = false;
    let readiness: BrowserInstallReadiness | undefined;
    let lastProgress = 0;
    let lastArtifact = '';
    let lastAttempt = 0;
    const progress = (artifactId: string, data: Omit<BrowserInstallDownloadProgress, 'artifactId'>) => {
      const current = this.active(id, signal);
      const now = Date.now();
      if (artifactId === lastArtifact && data.attempt === lastAttempt && now - lastProgress < 250 &&
          data.bytesReceived !== data.totalBytes) return;
      this.change(current, current.state, current.progressPercent, undefined, { artifactId, ...data });
      lastProgress = now; lastArtifact = artifactId; lastAttempt = data.attempt;
    };
    const work = async () => {
      job = this.change(this.active(id, signal), 'fetching', 10);
      if (job.source === 'catalog-v3') {
        // Catalog descriptors lack an exact size, so reserve the bounded maximum before network IO.
        await this.reserveWorkspace(id, V3_MAX_COMPRESSED_BYTES, signal);
        await this.fetcher.fetchToFile(job.catalogId!, job.package.artifactSha256, this.repository.uploadPath(id),
          { signal, onProgress: data => progress('catalog-zip', data) });
      }
      this.active(id, signal);
      const inspected = await this.inspectFileV3(this.repository.uploadPath(id), job.package.artifactSha256);
      if (!sameReservation(inspected.reservation, job.package))
        throw new BrowserPackageInstallError('JOB_PACKAGE_MISMATCH');
      await lease!.renew();
      job = this.change(this.active(id, signal), 'verifying', 30);
      const existing = await this.packages.get(job.package.providerId, job.package.version);
      if (existing) {
        // Never reinstall over an existing version, including disabled/failed records.
        // A new request for identical bytes only revalidates the committed artifact.
        if (!sameReservation({ ...existing.reference, runtimeKind: existing.runtimeKind, profileKind: existing.profileKind }, job.package))
          throw new BrowserPackageInstallError('PACKAGE_EXISTS');
        if (!existing.installDirectory || !['installed', 'available', 'compatible'].includes(existing.state))
          throw new BrowserPackageInstallError('INVALID_STATE');
        const pin = existing.reference;
        await lease!.assertOwned();
        const receipt = await this.readinessChecks.inspectExisting(pin);
        const assessment = await this.readinessChecks.assess(pin, receipt);
        await lease!.assertOwned();
        this.settings.assertEnabled();
        this.signer.verify(inspected.manifest.publisherId, inspected.manifestBytes, inspected.signature);
        this.active(id, signal);
        committed = true;
        job = this.change(this.active(id, signal), 'artifact-published', 88, undefined, undefined, undefined, { artifactPublished: true });
        readiness = this.readinessChecks.publish(pin, assessment);
        job = this.change(this.active(id, signal), readiness.registryGeneration === undefined ? 'checking-compatibility' : 'registry-published', 98, undefined, undefined, undefined, { readiness });
        return;
      }
      // The current descriptor copy is already counted by storage maintenance. Sequential
      // extraction needs at most the largest compressed artifact in addition to final files.
      const extracted = inspected.manifest.files.reduce((sum, f) => sum + f.size, 0);
      const scratchBytes = inspected.manifest.installation?.mode === 'download'
        ? Math.max(...inspected.manifest.installation.artifacts.map(a => a.size)) : 0;
      await this.reserveWorkspace(id, extracted + inspected.manifestBytes.length + inspected.signature.length + scratchBytes, signal);
      const reserved = await this.packages.reserveInstall(job.package);
      reference = reserved.reference;
      await this.packages.advanceInstall(reference, 'validated');
      job = this.change(this.active(id, signal), 'staging', 50);
      await lease!.assertOwned();
      const stage = this.paths.stage(reference.providerId, reference.version);
      this.paths.assertNoSymlink(stage);
      this.paths.ensurePrivateDirectory(path.dirname(stage));
      if (fs.existsSync(stage)) throw new BrowserPackageInstallError('STAGING_CONFLICT');
      await new BrowserPayloadMaterializer(this.fetcher).materialize({ bundle: inspected.bundle,
        manifestBytes: inspected.manifestBytes, signature: inspected.signature, stage, jobId: id,
        signal, onProgress: progress });
      stageOwned = stage;
      if (await inspected.bundle.digestSha256() !== reference.artifactSha256)
        throw new BrowserPackageInstallError('JOB_BUNDLE_CHANGED_DURING_STAGING');
      // Re-check current trust and installation policy before the publication boundary.
      this.signer.verify(inspected.manifest.publisherId, inspected.manifestBytes, inspected.signature);
      this.settings.assertEnabled();
      await this.packages.advanceInstall(reference, 'staged');
      await lease!.renew();
      await lease!.assertOwned();
      const final = this.paths.artifact(reference.providerId, reference.version);
      this.paths.ensurePrivateDirectory(path.dirname(final));
      this.paths.assertNoSymlink(final);
      if (fs.existsSync(final)) throw new BrowserPackageInstallError('VERSION_ALREADY_PUBLISHED');
      this.signer.verify(inspected.manifest.publisherId, inspected.manifestBytes, inspected.signature);
      this.settings.assertEnabled();
      job = this.change(this.active(id, signal), 'publishing', 85);
      fs.renameSync(stage, final);
      renamed = true;
      stageOwned = undefined;
      if (process.platform !== 'win32') {
        for (const dir of [path.dirname(stage), path.dirname(final)]) {
          const fd = fs.openSync(dir, 'r');
          try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        }
      }
      await this.packages.commitInstalled(reference, { verifiedArtifactSha256: reference.artifactSha256,
        installDirectory: final, manifestSha256: createHash('sha256').update(inspected.manifestBytes).digest('hex') });
      committed = true;
      job = this.change(this.active(id, signal), 'artifact-published', 88, undefined, undefined, undefined,
        { artifactPublished: true });
      await lease!.renew();
      this.settings.assertEnabled();
      job = this.change(this.active(id, signal), 'preparing', 90);
      const receipt = await this.readinessChecks.prepare(reference);
      await lease!.assertOwned();
      job = this.change(this.active(id, signal), 'checking-compatibility', 95);
      readiness = await this.readinessChecks.assess(reference, receipt);
      await lease!.assertOwned();
      this.active(id, signal);
      readiness = this.readinessChecks.publish(reference, readiness);
      // A missing registry is a blocked outcome, not a publication milestone.
      if (readiness.registryGeneration !== undefined)
        job = this.change(this.active(id, signal), 'registry-published', 98, undefined, undefined, undefined, { readiness });
      else job = this.change(this.active(id, signal), 'checking-compatibility', 98, undefined, undefined, undefined, { readiness });
    };
    let failure: unknown;
    try {
      lease = await this.installationLeases.acquire(`${job.package.providerId}/${job.package.version}`, id);
      await lease.assertOwned();
      // Global serialization deliberately trades parallel materialization for bounded disk accounting.
      // Never steal a stale filesystem lock. A bounded wait remains cancellable.
      const deadline = Date.now() + 10 * 60_000;
      for (;;) {
        this.active(id, signal);
        let entered = false;
        try {
          await this.intakeLock.runExclusive('global-browser-plugin-install-workspace-lock', async () => { entered = true; await work(); });
          break;
        } catch (e) {
          if (entered || (e as { code?: string }).code !== 'LOCK_BUSY') throw e;
          if (Date.now() >= deadline) throw new BrowserPackageInstallError('INSTALL_WORKSPACE_BUSY');
          await new Promise(resolve => setTimeout(resolve, 100));
        }
      }
    } catch (error) { failure = error; }
    finally {
      clearInterval(poll);
      // If publication was attempted, preserve bytes and journal for explicit reconciliation.
      const cancelled = this.repository.get(id)?.state === 'cancel-requested' || codeOf(failure) === 'JOB_CANCELLED';
      // After commit, cancellation preserves the published package. Any other
      // post-publication error is reconciliation-required, not a failed extraction.
      let uncertain = renamed && (!committed || (failure !== undefined && codeOf(failure) !== 'JOB_CANCELLED'));
      if (codeOf(failure) === 'MATERIALIZATION_CLEANUP_FAILED' || codeOf(failure) === 'DOWNLOAD_CLEANUP_FAILED' ||
          codeOf(failure) === 'CATALOG_CLEANUP_FAILED') uncertain = true;
      if (!renamed && stageOwned) {
        try { await lease!.assertOwned(); this.paths.assertNoSymlink(stageOwned); fs.rmSync(stageOwned, { recursive: true }); }
        catch { uncertain = true; }
      }
      if (reference && !renamed && !uncertain && (failure !== undefined || cancelled)) {
        try { await lease!.assertOwned(); await this.packages.markFailed(reference, cancelled ? 'INSTALL_CANCELLED' : 'INSTALL_FAILED'); }
        catch { uncertain = true; }
      }
      if (lease && !uncertain) {
        try { await lease.release(); } catch { uncertain = true; }
      }
      if (!uncertain) {
        try { this.repository.deleteUpload(id); } catch { uncertain = true; }
      }
      // A metadata write can succeed before its caller throws (for example,
      // lock cleanup). Preserve exact publication evidence even in that case;
      // uncertainty remains and the job is not automatically resumed.
      let observedPublication = committed;
      if (renamed && !observedPublication && reference) {
        try {
          const record = await this.packages.get(reference.providerId, reference.version);
          observedPublication = !!record?.installDirectory && record.reference.artifactSha256 === reference.artifactSha256;
        } catch { /* Publication remains unknown. */ }
      }
      try {
        const current = this.repository.get(id)!;
        if (!isTerminalBrowserInstallState(current.state)) {
          const evidence = observedPublication ? { artifactPublished: true, ...(readiness ? { readiness } : {}) } : undefined;
          if (uncertain) this.change(current, 'recovery-required', current.progressPercent, 'INSTALL_RECONCILIATION_REQUIRED', undefined, undefined, evidence);
          else if (cancelled || current.state === 'cancel-requested') this.change(current, 'cancelled', current.progressPercent, undefined, undefined, undefined, evidence);
          else if (committed && readiness) this.change(current, 'blocked', 100, undefined, undefined, undefined, evidence);
          else if (committed) this.change(current, 'recovery-required', current.progressPercent, 'INSTALL_READINESS_NOT_RECORDED', undefined, undefined, evidence);
          else this.change(current, 'failed', current.progressPercent, codeOf(failure));
        }
      } finally { this.running.delete(id); }
    }
  }

  async recoverInterruptedJobs(): Promise<readonly BrowserInstallJob[]> {
    const recovered: BrowserInstallJob[] = [];
    for (const job of this.repository.list()) {
      if (isTerminalBrowserInstallState(job.state) || this.running.has(job.id)) continue;
      // Reconcile the crash window between metadata commit and the next journal
      // update using the exact durable reference, never a directory alone.
      let artifactPublished = job.artifactPublished === true;
      try {
        const record = await this.packages.get(job.package.providerId, job.package.version);
        if (['publishing', 'artifact-published', 'preparing', 'checking-compatibility', 'registry-published'].includes(job.state) &&
            record && record.installDirectory && record.reference.artifactSha256 === job.package.artifactSha256 &&
            record.runtimeKind === job.package.runtimeKind && record.profileKind === job.package.profileKind)
          artifactPublished = true;
      } catch { /* Unknown storage state stays recovery-required. */ }
      const current = this.change(job, 'recovery-required', job.progressPercent, 'INTERRUPTED_INSTALL', undefined, undefined,
        artifactPublished ? { artifactPublished: true } : undefined);
      recovered.push(current);
      // Do not delete staging, installed bytes or lease: an interrupted rename/commit is ambiguous.
    }
    return recovered;
  }
}
