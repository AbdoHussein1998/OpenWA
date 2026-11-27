import { Trans, useTranslation } from 'react-i18next';
import { AlertTriangle, CheckCircle, Download, Loader2 } from 'lucide-react';
import { Modal } from '../components/Modal';
import type { useRestartFlow } from '../hooks/useRestartFlow';
import type { useDataBackup } from '../hooks/useDataBackup';

interface RestartDialogProps {
  restartFlow: ReturnType<typeof useRestartFlow>;
  dataBackup: ReturnType<typeof useDataBackup>;
  browserRestartUnsafe: boolean;
}

export function InfrastructureRestartDialog({ restartFlow, dataBackup, browserRestartUnsafe }: RestartDialogProps) {
  const { t } = useTranslation();
  if (!restartFlow.showRestartModal) return null;
  return (
    <Modal
      open
      onClose={restartFlow.close}
      title={
        <>
          {restartFlow.restartStatus === 'idle' && t('infrastructure.restart.idleTitle')}
          {restartFlow.restartStatus === 'restarting' && t('infrastructure.restart.restartingTitle')}
          {restartFlow.restartStatus === 'waiting' && t('infrastructure.restart.waitingTitle')}
          {restartFlow.restartStatus === 'success' && t('infrastructure.restart.successTitle')}
          {restartFlow.restartStatus === 'error' && t('infrastructure.restart.errorTitle')}
        </>
      }
      className="restart-modal infra-restart-modal"
      closeLabel={t('common.close')}
      hideCloseButton
    >
      {restartFlow.restartStatus === 'idle' && (
        <>
          <p className="restart-idle-desc">
            <Trans i18nKey="infrastructure.restart.idleDesc" components={{ code: <code />, br: <br /> }} />
          </p>
          {(restartFlow.dbSwitch || restartFlow.storageSwitch) && (
            <div className="migration-warning">
              <AlertTriangle size={18} />
              <div>
                <strong>{t('infrastructure.migration.title')}</strong>
                {restartFlow.dbSwitch && <p>{t('infrastructure.migration.dbWarning')}</p>}
                {restartFlow.storageSwitch && <p>{t('infrastructure.migration.storageWarning')}</p>}
                {restartFlow.dbSwitch && (
                  <button
                    className="btn-secondary btn-sm"
                    onClick={dataBackup.exportBackup}
                    disabled={dataBackup.migrating}
                  >
                    {dataBackup.migrating ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
                    {t('infrastructure.migration.downloadBackup')}
                  </button>
                )}
              </div>
            </div>
          )}
          {(browserRestartUnsafe) && (
            <p role="alert" className="browser-runtime-alert browser-runtime-error">
              <AlertTriangle size={18} aria-hidden="true" />
              {t('infrastructure.browser.restartBlocked')}
            </p>
          )}
          <div className="restart-actions">
            <button className="btn-secondary" onClick={restartFlow.close}>
              {t('infrastructure.restart.later')}
            </button>
            {!(browserRestartUnsafe) && (
              <button className="btn-primary" onClick={restartFlow.start}>
                {t('infrastructure.restart.now')}
              </button>
            )}
          </div>
        </>
      )}

      {(restartFlow.restartStatus === 'restarting' || restartFlow.restartStatus === 'waiting') && (
        <>
          <div className="restart-countdown">
            <Loader2 className="animate-spin restart-status-icon" size={48} />
            <p className="restart-countdown-msg">
              {restartFlow.restartCountdown > 0
                ? t('infrastructure.restart.restartingMsg', { count: restartFlow.restartCountdown })
                : t('infrastructure.restart.checking')}
            </p>
          </div>
          <div className="restart-progress-track">
            <div
              className="restart-progress-fill"
              style={{
                width:
                  restartFlow.restartCountdown > 0
                    ? `${Math.max(0, Math.min(100, ((30 - restartFlow.restartCountdown) / 30) * 100))}%`
                    : '100%',
              }}
            />
          </div>
          <p className="restart-dont-close">{t('infrastructure.restart.dontClose')}</p>
        </>
      )}

      {restartFlow.restartStatus === 'success' && (
        <>
          <CheckCircle size={48} className="restart-status-icon" />
          <p className="restart-success-msg">{t('infrastructure.restart.successMsg')}</p>
        </>
      )}

      {restartFlow.restartStatus === 'error' && (
        <>
          <p className="restart-error-msg">{t('infrastructure.restart.errorMsg')}</p>
          <button className="btn-primary" onClick={() => window.location.reload()}>
            {t('infrastructure.restart.reload')}
          </button>
        </>
      )}
    </Modal>
  );
}
