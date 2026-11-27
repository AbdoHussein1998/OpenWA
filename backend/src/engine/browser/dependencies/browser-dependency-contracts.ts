import type { BrowserHostArch, BrowserHostOs, BrowserRuntimeKind } from '../contracts/browser-provider-descriptor';
import type { InstalledBrowserReference } from '../package-store/browser-package-metadata';

/** Browser capabilities are assessed by I4, not by dependency preflight. */
export type BrowserDependencyCode =
  | 'HOST_PLATFORM_UNSUPPORTED' | 'HOST_ABI_UNSUPPORTED' | 'HOST_ABI_UNKNOWN'
  | 'GLIBC_VERSION_TOO_OLD' | 'GLIBC_VERSION_UNKNOWN' | 'NATIVE_LIBRARY_MISSING'
  | 'EXECUTABLE_ARCH_MISMATCH' | 'EXECUTABLE_FORMAT_INVALID' | 'EXECUTABLE_PERMISSION_DENIED'
  | 'EXECUTABLE_NOEXEC_MOUNT' | 'EXECUTABLE_MOUNT_STATUS_UNKNOWN'
  | 'CONTAINER_RUNTIME_NOT_CONFIGURED' | 'OCI_IMAGE_NOT_PINNED'
  | 'WINDOWS_ACL_NOT_VERIFIED' | 'HOST_SANDBOX_NOT_VERIFIED'
  | 'SIGNED_HELPER_ARCH_MISMATCH' | 'SIGNED_HELPER_PERMISSION_DENIED';

export interface BrowserDependencyFinding {
  readonly code: BrowserDependencyCode;
  readonly severity: 'blocker' | 'warning';
  /** Safe operational description. No paths, package secrets, or arbitrary plugin text. */
  readonly remedy: string;
}

export interface BrowserHostFingerprint {
  readonly os: BrowserHostOs;
  readonly arch: BrowserHostArch;
  readonly abi: 'gnu' | 'musl' | 'msvc' | 'darwin' | 'unknown';
  readonly glibcVersion?: string;
}

/** A file receipt is an observation, never proof of WhatsApp compatibility or permission to activate. */
export interface InstalledArtifactReceipt {
  readonly schemaVersion: 1;
  /** Observed signed package format; old stored receipts omit it. */
  readonly manifestSchemaVersion?: 2 | 3;
  readonly reference: InstalledBrowserReference;
  readonly manifestSha256: string;
  readonly runtimeKind: BrowserRuntimeKind;
  readonly host: BrowserHostFingerprint;
  readonly entrypointSha256: string;
  readonly testedAt: string;
  readonly runnableOnHost: boolean;
  readonly findings: readonly BrowserDependencyFinding[];
  /** Local-only: never expose this value in an administrative JSON projection. */
  readonly entrypointPath: string | null;
  readonly ociImage: string | null;
}

export class BrowserDependencyError extends Error {
  constructor(readonly code: string) { super(code); this.name = 'BrowserDependencyError'; }
}
