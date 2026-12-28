import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Modal } from './Modal';
import { sessionApi, type SessionReview } from '../services/api';

function requestId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  return Array.from(
    bytes,
    (value, i) => ([4, 6, 8, 10].includes(i) ? '-' : '') + value.toString(16).padStart(2, '0'),
  ).join('');
}

export function SessionRecoveryDialog({
  id,
  name,
  refresh,
  visible = true,
  onPair,
  buttonClassName = 'btn-action',
}: {
  visible?: boolean;
  onPair?: (id:string) => void;
  buttonClassName?: string;
  id: string;
  name: string;
  refresh: () => Promise<unknown>;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState<SessionReview>();
  const [error, setError] = useState('');
  const [progress, setProgress] = useState('');
  const active = useRef(0);
  useEffect(() => () => { active.current++; }, [id]);

  const followLaunch = async (ticket: number) => {
    for (let i = 0; i < 45 && active.current === ticket; i++) {
      const check = await sessionApi.runtimeCheck(id);
      if (active.current !== ticket) return;
      if (check.state === 'connected') {
        setProgress(t('sessionRuntime.state.connected'));
        return;
      }
      if (check.engineLoaded && check.storedStatus === 'qr_ready') {
        setProgress(t('sessionRuntime.op.pairing_required'));
        if (onPair) {
          setOpen(false);
          onPair(id);
        }
        return;
      }
      if (check.storedStatus === 'failed' || ['required','remote','unresponsive'].includes(check.state)) {
        setError(t('sessionRuntime.reason.START_FAILED'));
        return;
      }
      setProgress(t('sessionRecovery.pending'));
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
    if (active.current === ticket) setProgress(t('sessionRuntime.reason.START_NOT_READY'));
  };
  const run = async (revision?: string) => {
    if (busy) return;
    const ticket = ++active.current;
    const reconnect = revision && review?.canReconnect ? true : undefined;
    setProgress(reconnect ? t('sessionRuntime.op.starting') : '');
    setOpen(true);
    setBusy(true);
    setError('');
    setReview(undefined);
    try {
      if (revision) {
        await sessionApi.recover(id, revision, requestId(), reconnect);
        if (reconnect) await followLaunch(ticket);
        else setOpen(false);
        await refresh();
      } else setReview(await sessionApi.reviewRecovery(id));
    } catch (e) {
      if (revision) void refresh().catch(() => undefined);
      setError(e instanceof Error ? e.message : t('sessions.toasts.failedDesc'));
    } finally {
      setBusy(false);
    }
  };
  if (!visible && !open) return null;
  const probe = review?.localProbe;
  const blocked = review?.result === 'JOB_FENCED' ? t('sessionRuntime.reason.LIFECYCLE_BUSY')
    : review?.result === 'OWNER_FENCED' ? t('sessionRuntime.reason.OWNED_ELSEWHERE')
    : probe && ['UNKNOWN_UNVERIFIED','LIVE_OWNER_OR_BROWSER','ORPHAN_BROWSER_ALIVE'].includes(probe.verdict)
      ? t(`sessionRecovery.localProbe.verdict.${probe.verdict}`)
      : t('sessionRecovery.blocked');
  return (
    <>
      {visible && <button type="button" className={buttonClassName} disabled={busy} onClick={() => void run()}>
        {t('sessionRecovery.review')}
      </button>}
      <Modal
        open={open}
        onClose={() => {
          active.current++;
          setOpen(false);
        }}
        title={t('sessionRecovery.review')}
      >
        <strong>{name}</strong>
        <div>
          <code dir="ltr">{id}</code>
        </div>
        {review?.runtimeKind && (
          <div>
            <code>{review.runtimeKind}</code>
          </div>
        )}
        {review?.connectedAt && (
          <div>
            {t('sessionRecovery.connected')} {new Date(review.connectedAt).toLocaleString()}
          </div>
        )}
        {review?.leaseExpiresAt && (
          <div>
            {t('sessionRecovery.lease')} {new Date(review.leaseExpiresAt).toLocaleString()}
          </div>
        )}
        {review?.observedAt && (
          <div>
            {t('sessionRecovery.observed')} {new Date(review.observedAt).toLocaleString()}
          </div>
        )}
        {review?.localProbe && (
          <div className="session-recovery-probe">
            {probe?.identity && <strong>{t(`sessionRecovery.identity.${probe.identity}`)}</strong>}
            {review.stopped && <div>{t('sessionRecovery.resume')}</div>}
            {review.canReconnect && <div>{t('sessionRecovery.clear')}</div>}
            <div>
              {t('sessionRecovery.localProbe.profile')}:{' '}
              {review.localProbe.profilePresent
                ? t('sessionRecovery.localProbe.profileFound')
                : t('sessionRecovery.localProbe.profileMissing')}
            </div>
            <div>
              {t('sessionRecovery.localProbe.owner')}:{' '}
              {review.localProbe.ownerAlive === true
                ? t('sessionRecovery.localProbe.ownerAlive')
                : review.localProbe.ownerAlive === false
                  ? t('sessionRecovery.localProbe.ownerDead')
                  : t('sessionRecovery.localProbe.ownerUnknown')}
            </div>
            <div>
              {t('sessionRecovery.localProbe.browser')}:{' '}
              {review.localProbe.browserRunning === true
                ? t('sessionRecovery.localProbe.browserRunning', { count: review.localProbe.browserCount })
                : review.localProbe.browserRunning === false
                  ? t('sessionRecovery.localProbe.browserStopped')
                  : t('sessionRecovery.localProbe.browserUnknown')}
            </div>
          </div>
        )}
        <p role="status">
          {error || progress || (busy ? t('sessionRecovery.waiting')
            : !review?.eligible ? blocked
            : probe && (review.canReconnect || probe.verdict === 'PROFILE_MISSING_OWNER_DEAD')
              ? t(`sessionRecovery.localProbe.verdict.${probe.verdict}`)
              : t('sessionRecovery.confirm'))}
        </p>
        {busy || (progress && !error) ? null : review?.eligible && review.revision ? (
          <button type="button" disabled={busy} onClick={() => void run(review.revision)}>
            {review.canReconnect
              ? t('sessionRecovery.recoverReconnect')
              : review.localProbe?.verdict === 'PROFILE_MISSING_OWNER_DEAD'
                ? t('sessionRecovery.clearForDelete')
                : t('sessionRecovery.recover')}
          </button>
        ) : (
          <button type="button" disabled={busy} onClick={() => void run()}>
            {t('sessionRuntime.reviewAgain')}
          </button>
        )}
      </Modal>
    </>
  );
}
