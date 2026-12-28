import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Modal } from './Modal';
import {
  sessionApi,
  type ApiRequestError,
  type RestartReceipt,
  type RuntimeCheck,
  type Session,
} from '../services/api';

function newRequestId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  return Array.from(
    bytes,
    (value, i) => ([4, 6, 8, 10].includes(i) ? '-' : '') + value.toString(16).padStart(2, '0'),
  ).join('');
}

const KNOWN_REASONS = new Set([
  'OWNED_ELSEWHERE',
  'RECOVERY_REQUIRED',
  'LIFECYCLE_PENDING',
  'ENGINE_CHANGED',
  'NOT_LOADED',
  'PROBE_FAILED',
  'PROBE_UNSUPPORTED',
  'PROXY_RETIREMENT_PENDING',
  'RESTART_STATE_CHANGED',
  'RETIREMENT_UNVERIFIED',
  'RETIREMENT_FAILED',
  'START_FAILED',
  'START_NOT_READY',
  'REPLACEMENT_MISSING',
  'SESSION_DRAINING',
  'LIFECYCLE_BUSY',
  'PROXY_STOP_INTENT',
  'INTERRUPTED_RECONCILED',
]);

function storageKey(id: string): string {
  return `openwa:restart:${id}`;
}

function readStoredOperationId(id: string): string | undefined {
  try {
    const raw = window.sessionStorage.getItem(storageKey(id));
    return raw && /^[0-9a-f-]{36}$/i.test(raw) ? raw : undefined;
  } catch {
    return undefined;
  }
}

function writeStoredOperationId(id: string, operationId?: string): void {
  try {
    if (operationId) window.sessionStorage.setItem(storageKey(id), operationId);
    else window.sessionStorage.removeItem(storageKey(id));
  } catch {
    /* sessionStorage may be unavailable in restricted contexts */
  }
}

export function SessionRuntimeControls({
  id,
  name,
  runtimeState,
  canRestart = false,
  canPair = false,
  onOpenQr,
  refresh,
  onStatusChecked,
}: {
  id: string;
  name?: string;
  runtimeState?: Session['runtimeState'];
  canRestart?: boolean;
  canPair?: boolean;
  onOpenQr?: (sessionId: string) => void;
  refresh: () => Promise<Session[] | unknown>;
  onStatusChecked?: (sessionId: string, check: RuntimeCheck) => void;
}) {
  const { t } = useTranslation();
  const [check, setCheck] = useState<RuntimeCheck>();
  const [checking, setChecking] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [operation, setOperation] = useState<RestartReceipt>();
  const [fallbackAt, setFallbackAt] = useState<string>();
  const [error, setError] = useState('');
  const [now, setNow] = useState(() => Date.now());
  const mountedRef = useRef(true);
  const handledTerminalRef = useRef<Set<string>>(new Set());

  const retryAt = operation?.retryAt ?? 0;
  const cooldownSeconds = retryAt > now ? Math.ceil((retryAt - now) / 1000) : 0;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Drop stale live-probe readouts (e.g. "Connected" / Restart) when the session moves to a recovery state.
  useEffect(() => {
    if (!runtimeState) return;
    setCheck(prev => (prev && prev.state !== runtimeState ? undefined : prev));
  }, [runtimeState]);

  // Tick cooldown display once per second while active.
  useEffect(() => {
    if (retryAt <= Date.now()) return;
    const timer = window.setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= retryAt) window.clearInterval(timer);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [retryAt]);

  // Resume polling an active restart after reload.
  useEffect(() => {
    const stored = canRestart ? readStoredOperationId(id) : undefined;
    if (!stored || operation?.operationId === stored) return;
    let cancelled = false;
    void sessionApi
      .restartStatus(id, stored)
      .then(receipt => {
        if (cancelled) return;
        setOperation(receipt);
        if (!receipt.active) writeStoredOperationId(id);
      })
      .catch(() => {
        if (!cancelled) writeStoredOperationId(id);
      });
    return () => {
      cancelled = true;
    };
  }, [id, canRestart, operation?.operationId]);

  // Poll active restart operations until terminal.
  useEffect(() => {
    if (!canRestart || !operation?.active) return;
    let cancelled = false;
    const opId = operation.operationId;
    const timer = window.setTimeout(() => {
      void sessionApi
        .restartStatus(id, opId)
        .then(async receipt => {
          if (cancelled) return;
          setOperation(receipt);
          setNow(Date.now());
          if (!receipt.active) {
            writeStoredOperationId(id);
            if (!handledTerminalRef.current.has(opId)) {
              handledTerminalRef.current.add(opId);
              const refreshed = await refresh();
              if (!cancelled && receipt.state === 'pairing_required' && canPair && onOpenQr) {
                const list = Array.isArray(refreshed) ? (refreshed as Session[]) : [];
                const fresh = list.find(item => item.id === id);
                if (
                  fresh &&
                  ['initializing', 'qr_ready', 'authenticating'].includes(fresh.status)
                ) {
                  onOpenQr(id);
                }
              }
            }
          }
        })
        .catch(() => {
          if (!cancelled) setError(t('sessions.toasts.failedDesc'));
        });
    }, 1000);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [id, canRestart, canPair, onOpenQr, operation, refresh, t]);

  const reasonLabel = (code?: string) =>
    code && KNOWN_REASONS.has(code) ? t(`sessionRuntime.reason.${code}`) : undefined;

  const inspect = async () => {
    setChecking(true);
    setFallbackAt(undefined);
    setError('');
    try {
      const result = await sessionApi.runtimeCheck(id);
      if (!mountedRef.current) return;
      setCheck(result);
      onStatusChecked?.(id, result);
      if (result.operation) {
        setOperation(result.operation);
        setNow(Date.now());
        if (result.operation.active) writeStoredOperationId(id, result.operation.operationId);
        else writeStoredOperationId(id);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      const status = (err as ApiRequestError)?.status;
      if (status === 404 || status === 501) {
        await refresh();
        if (mountedRef.current) setFallbackAt(new Date().toISOString());
      } else {
        setError(t('sessions.toasts.failedDesc'));
      }
    } finally {
      if (mountedRef.current) setChecking(false);
    }
  };

  const visibleCheck =
    runtimeState && check && check.state !== runtimeState ? undefined : check;

  const canOfferRestart =
    canRestart &&
    !operation?.active &&
    cooldownSeconds === 0 &&
    !!visibleCheck?.revision &&
    (visibleCheck.supportedActions
      ? visibleCheck.supportedActions.includes('restart')
      : visibleCheck.state === 'connected' || visibleCheck.state === 'unresponsive');

  const submitRestart = async () => {
    if (!check?.revision || submitting) return;
    setSubmitting(true);
    setError('');
    const requestId = newRequestId();
    try {
      const receipt = await sessionApi.restart(id, check.revision, requestId);
      if (!mountedRef.current) return;
      setConfirmOpen(false);
      setOperation(receipt);
      setNow(Date.now());
      if (receipt.active) writeStoredOperationId(id, receipt.operationId);
      else writeStoredOperationId(id);
    } catch (err) {
      if (!mountedRef.current) return;
      const apiErr = err as ApiRequestError;
      setConfirmOpen(false);
      if (apiErr.status === 429) {
        const seconds = apiErr.retryAfterSeconds ?? 60;
        const nextRetryAt = Date.now() + seconds * 1000;
        setOperation(old =>
          old
            ? { ...old, retryAt: nextRetryAt }
            : { operationId: requestId, state: 'blocked', active: false, retryAt: nextRetryAt },
        );
        setNow(Date.now());
        setError(t('sessionRuntime.cooldown', { seconds }));
      } else if (apiErr.status === 409) {
        setError(t('sessionRuntime.reason.RESTART_STATE_CHANGED'));
        void inspect();
      } else {
        setError(apiErr.message || t('sessions.toasts.failedDesc'));
      }
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  };

  const checkReason = reasonLabel(visibleCheck?.reason);
  const opReason = reasonLabel(operation?.reason);

  return (
    <div className="session-runtime-controls">
      <button
        type="button"
        className="btn-action"
        disabled={checking || !!operation?.active}
        onClick={() => void inspect()}
      >
        {t('sessionRecovery.refresh')}
      </button>
      {canOfferRestart && (
        <button
          type="button"
          className="btn-action"
          disabled={submitting}
          onClick={() => setConfirmOpen(true)}
        >
          {t('sessionRuntime.restart')}
        </button>
      )}
      <span className="session-runtime-status" role="status">
        {checking ? (
          t('sessionRuntime.checking')
        ) : operation?.active ? (
          t(`sessionRuntime.op.${operation.state}`)
        ) : error ? (
          error
        ) : fallbackAt ? (
          <>
            {t('sessionRuntime.fallback')}{' '}
            <time dateTime={fallbackAt}>{new Date(fallbackAt).toLocaleTimeString()}</time>
          </>
        ) : visibleCheck ? (
          <>
            {t(`sessionRuntime.state.${visibleCheck.state}`)}{' '}
            <time dateTime={visibleCheck.checkedAt}>{new Date(visibleCheck.checkedAt).toLocaleTimeString()}</time>
            {checkReason ? <span className="session-runtime-reason"> · {checkReason}</span> : null}
          </>
        ) : null}
        {!checking && !operation?.active && operation && (
          <span className="session-runtime-reason">
            {' '}
            · {t(`sessionRuntime.op.${operation.state}`)}
            {opReason ? ` (${opReason})` : ''}
          </span>
        )}
        {!checking && cooldownSeconds > 0 && (
          <span className="session-runtime-reason">
            {' '}
            · {t('sessionRuntime.cooldown', { seconds: cooldownSeconds })}
          </span>
        )}
      </span>
      <Modal
        open={confirmOpen}
        onClose={() => {
          if (!submitting) setConfirmOpen(false);
        }}
        title={t('sessionRuntime.restartConfirmTitle')}
      >
        <p>{t('sessionRuntime.restartConfirmBody')}</p>
        {name ? (
          <p>
            <strong>{name}</strong>
          </p>
        ) : null}
        <div className="modal-actions">
          <button
            type="button"
            className="btn-action"
            disabled={submitting}
            onClick={() => setConfirmOpen(false)}
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="btn-primary"
            disabled={submitting}
            onClick={() => void submitRestart()}
          >
            {t('sessionRuntime.restartConfirmAction')}
          </button>
        </div>
      </Modal>
    </div>
  );
}
