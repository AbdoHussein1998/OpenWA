import { sameBrowserReference, type BrowserPackageReference } from '../../engine/browser/contracts/browser-package-reference';

export interface AutomaticVerificationJournal {
  phase: string;
  operationId?: string | null;
  automaticVerification?: true;
  targetProvider?: { reference: BrowserPackageReference } | null;
  previousProvider?: { reference: BrowserPackageReference } | null;
}
export interface AutomaticVerificationStatus {
  strategy: 'chromium-direct' | 'managed-cdp' | null;
  direct: AutomaticVerificationJournal;
  managed: AutomaticVerificationJournal & {
    currentRuntime: { initialized: boolean; ready: boolean; reference: BrowserPackageReference | null };
  };
}
export interface AutomaticVerificationTask {
  strategy: 'chromium-direct' | 'managed-cdp';
  operationId: string;
  rollback: boolean;
}

/** The durable opt-in and exact runtime generation are required. Old/manual
 * journals are not silently promoted to automatically verified transactions. */
export function automaticVerificationTask(status: AutomaticVerificationStatus): AutomaticVerificationTask | null {
  const { strategy } = status;
  if (!strategy) return null;
  const journal = strategy === 'managed-cdp' ? status.managed : status.direct;
  if (!journal.automaticVerification || !journal.operationId) return null;
  const rollback = journal.phase === 'rollback-restarting';
  if (!rollback && journal.phase !== 'awaiting-verification' &&
      !(strategy === 'managed-cdp' && journal.phase === 'restarting')) return null;
  if (strategy === 'managed-cdp') {
    const wanted = (rollback ? journal.previousProvider : journal.targetProvider)?.reference;
    const runtime = status.managed.currentRuntime;
    if (!wanted || !runtime.initialized || !runtime.ready) return null;
    if (wanted.origin === 'installed-package') {
      if (!runtime.reference || !sameBrowserReference(wanted, runtime.reference)) return null;
    } else if (runtime.reference !== null) return null;
  }
  return { strategy, operationId: journal.operationId, rollback };
}

/** Only known, non-sensitive reason codes are exposed. A conflict is not proof
 * of technical failure (a session may still be scanning its QR code). */
export function automaticVerificationFailure(error: unknown): string {
  try {
    const response = typeof error === 'object' && error !== null && 'getResponse' in error &&
      typeof error.getResponse === 'function' ? error.getResponse() : undefined;
    const code = response && typeof response === 'object' && 'code' in response ? response.code : undefined;
    return typeof code === 'string' && [
      'WHATSAPP_SESSIONS_NOT_RECOVERED', 'BROWSER_CAPTURED_SESSIONS_NOT_RESTORED',
      'LIVE_WHATSAPP_READY_PROOF_REQUIRED', 'RESTARTED_RUNTIME_PIN_NOT_VERIFIED',
      'TARGET_VERSION_CHANGED', 'VERSIONED_PACKAGE_NOT_READY', 'TRUSTED_SECURITY_EVIDENCE_REQUIRED',
      'VERSIONED_HOST_PREREQUISITES_FAILED', 'VERSIONED_SWITCH_BUSY', 'VERSIONED_ACTIVATION_DISABLED',
      'WRONG_WHATSAPP_ENGINE',
    ].includes(code) ? code : 'BROWSER_AUTOMATIC_VERIFICATION_PENDING';
  } catch { return 'BROWSER_AUTOMATIC_VERIFICATION_PENDING'; }
}
