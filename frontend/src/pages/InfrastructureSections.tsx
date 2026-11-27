import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Database, Server, HardDrive, ExternalLink, Loader2, CheckCircle, Cpu, Download, Upload } from 'lucide-react';
import { API_BASE_URL } from '../services/api';
import type { Engine, InfraStatus } from '../services/api';
import { copyToClipboard } from '../utils/clipboard';
import { useToast } from '../hooks/useToast';
import type { useInfraConfigForm } from '../hooks/useInfraConfigForm';
import type { useDataBackup } from '../hooks/useDataBackup';
import sqliteIcon from '../assets/icons/sqlite.svg';
import postgresIcon from '../assets/icons/postgresql.svg';
import folderIcon from '../assets/icons/folder.svg';
import s3Icon from '../assets/icons/s3.svg';

interface SectionProps {
  configForm: ReturnType<typeof useInfraConfigForm>;
  infraStatus: InfraStatus;
  note: ReactNode;
}

function CardHeader({ id, icon, title, children }: { id: string; icon: ReactNode; title: string; children: ReactNode }) {
  return (
    <div className="card-header">
      <div className="header-left">
        <span className="infra-header-icon">{icon}</span>
        <h2 id={id}>{title}</h2>
      </div>
      {children}
    </div>
  );
}

export function DatabaseSection({ configForm, infraStatus, note, dataBackup }: SectionProps & { dataBackup: ReturnType<typeof useDataBackup> }) {
  const { t } = useTranslation();
  return (
    <section className="infra-card infra-card--database" aria-labelledby="infra-database-heading" id="infra-database">
      <CardHeader id="infra-database-heading" icon={<Database size={20} aria-hidden="true" />} title={t('infrastructure.database.title')}>
        <span className={`status-indicator ${infraStatus.database.connected ? 'connected' : 'disconnected'}`}>
          {infraStatus.database.type === 'postgres' ? 'PostgreSQL' : 'SQLite'} · {t(infraStatus.database.connected ? 'infrastructure.statusLabels.connected' : 'infrastructure.statusLabels.disconnected')}
        </span>
      </CardHeader>
      {note}

      <div className="radio-group">
        <label className={`radio-option ${configForm.dbConfig.type === 'sqlite' ? 'selected' : ''}`}>
          <input
            type="radio"
            name="dbType"
            checked={configForm.dbConfig.type === 'sqlite'}
            onChange={() => configForm.updateDbConfig('type', 'sqlite')}
          />
          <img src={sqliteIcon} alt="" className="watermark-icon" />
          <span>{t('infrastructure.database.sqlite')}</span>
          <small>{t('infrastructure.database.sqliteDesc')}</small>
        </label>
        <label className={`radio-option ${configForm.dbConfig.type === 'postgres' ? 'selected' : ''}`}>
          <input
            type="radio"
            name="dbType"
            checked={configForm.dbConfig.type === 'postgres'}
            onChange={() => configForm.updateDbConfig('type', 'postgres')}
          />
          <img src={postgresIcon} alt="" className="watermark-icon" />
          <span>{t('infrastructure.database.postgres')}</span>
          <small>{t('infrastructure.database.postgresDesc')}</small>
        </label>
      </div>

      {configForm.dbConfig.type === 'postgres' && (
        <>
          <div className="toggle-row toggle-row-spaced">
            <div className="toggle-info">
              <span id="toggle-db-builtin">{t('infrastructure.database.useBuiltIn')}</span>
              <small>{t('infrastructure.database.builtInDesc')}</small>
            </div>
            <label className="toggle-switch">
              <input
                type="checkbox"
                aria-labelledby="toggle-db-builtin"
                checked={configForm.dbConfig.builtIn}
                onChange={e => configForm.updateDbConfig('builtIn', e.target.checked)}
              />
              <span className="toggle-slider"></span>
            </label>
          </div>

          {!configForm.dbConfig.builtIn && (
            <div className="config-form">
              <div className="form-row">
                <div className="form-group">
                  <label htmlFor="infra-1">{t('common.host')}</label>
                  <input
                    id="infra-1"
                    type="text"
                    value={configForm.dbConfig.host}
                    onChange={e => configForm.updateDbConfig('host', e.target.value)}
                  />
                </div>
                <div className="form-group small">
                  <label htmlFor="infra-2">{t('common.port')}</label>
                  <input
                    id="infra-2"
                    type="text"
                    value={configForm.dbConfig.port}
                    onChange={e => configForm.updateDbConfig('port', e.target.value)}
                  />
                </div>
              </div>
              <div className="form-row">
                <div className="form-group">
                  <label htmlFor="infra-3">{t('common.username')}</label>
                  <input
                    id="infra-3"
                    type="text"
                    value={configForm.dbConfig.username}
                    onChange={e => configForm.updateDbConfig('username', e.target.value)}
                  />
                </div>
                <div className="form-group">
                  <label htmlFor="infra-4">{t('common.password')}</label>
                  <input
                    id="infra-4"
                    type="password"
                    value={configForm.dbConfig.password}
                    onChange={e => configForm.updateDbConfig('password', e.target.value)}
                  />
                </div>
              </div>
              <div className="form-row">
                <div className="form-group">
                  <label htmlFor="infra-5">{t('infrastructure.database.dbName')}</label>
                  <input
                    id="infra-5"
                    type="text"
                    value={configForm.dbConfig.database}
                    onChange={e => configForm.updateDbConfig('database', e.target.value)}
                  />
                </div>
                <div className="form-group small">
                  <label htmlFor="infra-6">{t('infrastructure.database.poolSize')}</label>
                  <input
                    id="infra-6"
                    type="number"
                    min="1"
                    max="50"
                    value={configForm.dbConfig.poolSize}
                    onChange={e => configForm.updateDbConfig('poolSize', parseInt(e.target.value))}
                  />
                </div>
              </div>
              <div className="form-row">
                <div className="form-group">
                  <label htmlFor="infra-7">{t('infrastructure.database.schema')}</label>
                  <input
                    id="infra-7"
                    type="text"
                    value={configForm.dbConfig.schema}
                    onChange={e => configForm.updateDbConfig('schema', e.target.value)}
                    placeholder="public"
                  />
                  <small>{t('infrastructure.database.schemaDesc')}</small>
                </div>
              </div>
              <div className="toggle-row">
                <div className="toggle-info">
                  <span id="toggle-db-ssl">{t('infrastructure.database.ssl')}</span>
                  <small>{t('infrastructure.database.sslDesc')}</small>
                </div>
                <label className="toggle-switch">
                  <input
                    type="checkbox"
                    aria-labelledby="toggle-db-ssl"
                    checked={configForm.dbConfig.sslEnabled}
                    onChange={e => configForm.updateDbConfig('sslEnabled', e.target.checked)}
                  />
                  <span className="toggle-slider"></span>
                </label>
              </div>
              {configForm.dbConfig.sslEnabled && (
                <div className="toggle-row">
                  <div className="toggle-info">
                    <span id="toggle-db-ssl-reject">{t('infrastructure.database.sslRejectUnauthorized')}</span>
                    <small>{t('infrastructure.database.sslRejectUnauthorizedDesc')}</small>
                  </div>
                  <label className="toggle-switch">
                    <input
                      type="checkbox"
                      aria-labelledby="toggle-db-ssl-reject"
                      checked={configForm.dbConfig.sslRejectUnauthorized}
                      onChange={e => configForm.updateDbConfig('sslRejectUnauthorized', e.target.checked)}
                    />
                    <span className="toggle-slider"></span>
                  </label>
                </div>
              )}
            </div>
          )}
        </>
      )}

      <div className="empty-state-card">
        <Database size={32} className="empty-state-icon success" />
        <p className="empty-state-title">{t('infrastructure.database.migrationsTitle')}</p>
        <p className="migrations-status">
          <CheckCircle size={16} />
          {t('infrastructure.database.migrationsStatus')}
        </p>
        <p className="muted-hint">{t('infrastructure.database.migrationsHint')}</p>
      </div>

      {/* Data backup / restore — used to carry data across a database switch (#488). */}
      <div className="data-migration-row">
        <div>
          <strong>{t('infrastructure.migration.backupTitle')}</strong>
          <small>{t('infrastructure.migration.backupHint')}</small>
        </div>
        <div className="data-migration-actions">
          <button
            className="btn-secondary btn-sm"
            onClick={dataBackup.exportBackup}
            disabled={dataBackup.migrating}
          >
            {dataBackup.migrating ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
            {t('infrastructure.migration.export')}
          </button>
          <label className={`btn-secondary btn-sm backup-import${dataBackup.migrating ? ' is-disabled' : ''}`}>
            <Upload size={14} />
            {t('infrastructure.migration.import')}
            <input
              type="file"
              accept="application/json,.json"
              className="hidden-file-input"
              disabled={dataBackup.migrating}
              onChange={e => {
                const file = e.target.files?.[0];
                if (file) void dataBackup.importBackup(file);
                e.target.value = '';
              }}
            />
          </label>
        </div>
      </div>
    </section>
  );
}

export function StorageSection({ configForm, infraStatus, note }: SectionProps) {
  const { t } = useTranslation();
  return (
    <section className="infra-card infra-card--storage" aria-labelledby="infra-storage-heading" id="infra-storage">
      <CardHeader id="infra-storage-heading" icon={<HardDrive size={20} aria-hidden="true" />} title={t('infrastructure.storage.title')}>
        <span className={`status-indicator ${infraStatus.storage.type !== 's3' ? 'neutral' : infraStatus.storage.s3Available === false ? 'disconnected' : infraStatus.storage.s3Available === true ? 'connected' : 'neutral'}`}>
          {infraStatus.storage.type === 's3'
            ? infraStatus.storage.s3Available === false ? t('infrastructure.storage.s3Unreachable') : 'S3'
            : 'Local'}
        </span>
      </CardHeader>
      {note}

      <div className="radio-group">
        <label className={`radio-option ${configForm.storageConfig.type === 'local' ? 'selected' : ''}`}>
          <input
            type="radio"
            name="storageType"
            checked={configForm.storageConfig.type === 'local'}
            onChange={() => configForm.updateStorageConfig('type', 'local')}
          />
          <img src={folderIcon} alt="" className="watermark-icon" />
          <span>{t('infrastructure.storage.local')}</span>
          <small>{t('infrastructure.storage.localDesc')}</small>
        </label>
        <label className={`radio-option ${configForm.storageConfig.type === 's3' ? 'selected' : ''}`}>
          <input
            type="radio"
            name="storageType"
            checked={configForm.storageConfig.type === 's3'}
            onChange={() => configForm.updateStorageConfig('type', 's3')}
          />
          <img src={s3Icon} alt="" className="watermark-icon" />
          <span>{t('infrastructure.storage.s3')}</span>
          <small>{t('infrastructure.storage.s3Desc')}</small>
        </label>
      </div>

      <div className="config-form">
        {configForm.storageConfig.type === 'local' && (
          <div className="form-group">
            <label htmlFor="infra-13">{t('infrastructure.storage.storagePath')}</label>
            <input
              id="infra-13"
              type="text"
              value={configForm.storageConfig.localPath}
              onChange={e => configForm.updateStorageConfig('localPath', e.target.value)}
            />
          </div>
        )}

        {configForm.storageConfig.type === 's3' && (
          <>
            <div className="toggle-row toggle-row-spaced">
              <div className="toggle-info">
                <span id="toggle-storage-builtin">{t('infrastructure.storage.useBuiltIn')}</span>
                <small>{t('infrastructure.storage.builtInDesc')}</small>
              </div>
              <label className="toggle-switch">
                <input
                  type="checkbox"
                  aria-labelledby="toggle-storage-builtin"
                  checked={configForm.storageConfig.builtIn}
                  onChange={e => configForm.updateStorageConfig('builtIn', e.target.checked)}
                />
                <span className="toggle-slider"></span>
              </label>
            </div>

            {!configForm.storageConfig.builtIn && (
              <>
                <div className="form-row">
                  <div className="form-group">
                    <label htmlFor="infra-14">{t('infrastructure.storage.bucket')}</label>
                    <input
                      id="infra-14"
                      type="text"
                      value={configForm.storageConfig.s3Bucket}
                      onChange={e => configForm.updateStorageConfig('s3Bucket', e.target.value)}
                    />
                  </div>
                  <div className="form-group">
                    <label htmlFor="infra-15">{t('infrastructure.storage.region')}</label>
                    <input
                      id="infra-15"
                      type="text"
                      value={configForm.storageConfig.s3Region}
                      onChange={e => configForm.updateStorageConfig('s3Region', e.target.value)}
                    />
                  </div>
                </div>
                <div className="form-row">
                  <div className="form-group">
                    <label htmlFor="infra-16">{t('infrastructure.storage.accessKey')}</label>
                    <input
                      id="infra-16"
                      type="text"
                      value={configForm.storageConfig.s3AccessKey}
                      onChange={e => configForm.updateStorageConfig('s3AccessKey', e.target.value)}
                    />
                  </div>
                  <div className="form-group">
                    <label htmlFor="infra-17">{t('infrastructure.storage.secretKey')}</label>
                    <input
                      id="infra-17"
                      type="password"
                      value={configForm.storageConfig.s3SecretKey}
                      onChange={e => configForm.updateStorageConfig('s3SecretKey', e.target.value)}
                    />
                  </div>
                </div>
                <div className="form-group">
                  <label htmlFor="infra-18">{t('infrastructure.storage.endpoint')}</label>
                  <input
                    id="infra-18"
                    type="text"
                    value={configForm.storageConfig.s3Endpoint}
                    onChange={e => configForm.updateStorageConfig('s3Endpoint', e.target.value)}
                    placeholder={t('infrastructure.storage.endpointHint')}
                  />
                </div>
              </>
            )}
          </>
        )}
      </div>
    </section>
  );
}

export function RedisSection({ configForm, infraStatus, note }: SectionProps) {
  const { t } = useTranslation();
  const toast = useToast();
  return (
    <section className="infra-card infra-card--redis" aria-labelledby="infra-redis-heading" id="infra-redis">
      <CardHeader id="infra-redis-heading" icon={<Server size={20} aria-hidden="true" />} title={t('infrastructure.redis.title')}>
        <span className={`status-indicator ${!infraStatus.redis.enabled ? 'neutral' : infraStatus.redis.connected ? 'connected' : 'disconnected'}`}>
          {t(!infraStatus.redis.enabled ? 'infrastructure.statusLabels.disabled' : infraStatus.redis.connected ? 'infrastructure.statusLabels.connected' : 'infrastructure.statusLabels.disconnected')}
        </span>
      </CardHeader>
      {note}

      <div className={`toggle-row${configForm.redisEnabled ? ' toggle-row-divider' : ''}`}>
        <div className="toggle-info">
          <span id="toggle-redis-enable">{t('infrastructure.redis.enable')}</span>
          <small>{t('infrastructure.redis.enableDesc')}</small>
        </div>
        <label className="toggle-switch">
          <input
            type="checkbox"
            aria-labelledby="toggle-redis-enable"
            checked={configForm.redisEnabled}
            onChange={e => configForm.setRedisEnabled(e.target.checked)}
          />
          <span className="toggle-slider"></span>
        </label>
      </div>

      {configForm.redisEnabled ? (
        <>
          <div className="toggle-row toggle-row-spaced-bottom">
            <div className="toggle-info">
              <span id="toggle-redis-builtin">{t('infrastructure.redis.useBuiltIn')}</span>
              <small>{t('infrastructure.redis.builtInDesc')}</small>
            </div>
            <label className="toggle-switch">
              <input
                type="checkbox"
                aria-labelledby="toggle-redis-builtin"
                checked={configForm.redisConfig.builtIn}
                onChange={e => configForm.updateRedisConfig('builtIn', e.target.checked)}
              />
              <span className="toggle-slider"></span>
            </label>
          </div>

          {!configForm.redisConfig.builtIn && (
            <div className="config-form">
              <div className="form-row">
                <div className="form-group">
                  <label htmlFor="infra-10">{t('common.host')}</label>
                  <input
                    id="infra-10"
                    type="text"
                    value={configForm.redisConfig.host}
                    onChange={e => configForm.updateRedisConfig('host', e.target.value)}
                  />
                </div>
                <div className="form-group small">
                  <label htmlFor="infra-11">{t('common.port')}</label>
                  <input
                    id="infra-11"
                    type="text"
                    value={configForm.redisConfig.port}
                    onChange={e => configForm.updateRedisConfig('port', e.target.value)}
                  />
                </div>
                <div className="form-group">
                  <label htmlFor="infra-12">{t('common.password')}</label>
                  <input
                    id="infra-12"
                    type="password"
                    value={configForm.redisConfig.password}
                    onChange={e => configForm.updateRedisConfig('password', e.target.value)}
                    placeholder={t('infrastructure.redis.passwordOptional')}
                  />
                </div>
              </div>
            </div>
          )}

          <div className="toggle-row queue-toggle-row">
            <div className="toggle-info">
              <span id="toggle-queue-enable">{t('infrastructure.redis.queueTitle')}</span>
              <small>{t('infrastructure.redis.queueDesc')}</small>
            </div>
            <label className="toggle-switch">
              <input
                type="checkbox"
                aria-labelledby="toggle-queue-enable"
                checked={configForm.queueEnabled}
                onChange={e => configForm.setQueueEnabled(e.target.checked)}
              />
              <span className="toggle-slider"></span>
            </label>
          </div>

          {configForm.queueEnabled && (
            <div className="queue-stats">
              <h3>{t('infrastructure.redis.statsTitle')}</h3>
              <div className="stats-row">
                <div className="queue-stat-card">
                  <h4>{t('infrastructure.redis.webhookQueue')}</h4>
                  <div className="stat-values">
                    <div className="stat-item pending">
                      <span className="value">{infraStatus.queue.webhooks.pending}</span>
                      <span className="label">{t('infrastructure.redis.pending')}</span>
                    </div>
                    <div className="stat-item completed">
                      <span className="value">{infraStatus.queue.webhooks.completed.toLocaleString()}</span>
                      <span className="label">{t('infrastructure.redis.completed')}</span>
                    </div>
                    <div className="stat-item failed">
                      <span className="value">{infraStatus.queue.webhooks.failed}</span>
                      <span className="label">{t('infrastructure.redis.failed')}</span>
                    </div>
                  </div>
                </div>
              </div>
              <div className="queue-actions">
                <button
                  className="btn-outline"
                  onClick={() => {
                    // The BullBoard route requires an ADMIN API key in the X-API-Key header — a plain
                    // browser tab can't send one, so copy the URL for use with an authenticated client
                    // / reverse proxy instead of opening a tab that 401s.
                    const base = API_BASE_URL.startsWith('http')
                      ? API_BASE_URL
                      : `${window.location.origin}${API_BASE_URL}`;
                    void copyToClipboard(`${base}/admin/queues`).then(ok => {
                      if (ok) {
                        toast.success(
                          t('infrastructure.redis.bullMqUrlCopied'),
                          t('infrastructure.redis.bullMqUrlHint'),
                        );
                      }
                    });
                  }}
                >
                  <ExternalLink size={16} />
                  {t('infrastructure.redis.viewBullMq')}
                </button>
              </div>
            </div>
          )}
        </>
      ) : (
        <div className="empty-state-card">
          <Server size={32} className="empty-state-icon muted" />
          <p className="empty-state-title">{t('infrastructure.redis.disabledTitle')}</p>
          <p className="muted-hint">{t('infrastructure.redis.disabledDesc')}</p>
        </div>
      )}
    </section>
  );
}

export function EngineSection({ configForm, infraStatus, note, engines, currentEngine, browserRuntime }: SectionProps & { engines: readonly Engine[]; currentEngine: string; browserRuntime: ReactNode }) {
  const { t } = useTranslation();
  return (
    <section className="infra-card infra-card--engine" aria-labelledby="infra-engine-heading" id="infra-engine">
      <CardHeader id="infra-engine-heading" icon={<Cpu size={20} aria-hidden="true" />} title={t('infrastructure.engine.title')}>
        <span className="status-indicator neutral">{currentEngine || infraStatus.engine.type}</span>
      </CardHeader>
      {note}

      <div className="radio-group">
        {engines.map(engine => (
          <label
            key={engine.id}
            className={`radio-option ${configForm.engineConfig.type === engine.id ? 'selected' : ''}`}
          >
            <input
              type="radio"
              name="engineType"
              checked={configForm.engineConfig.type === engine.id}
              onChange={() => configForm.updateEngineConfig('type', engine.id)}
            />
            <Cpu className="watermark-icon" aria-hidden="true" />
            <span>{engine.name}</span>
            <small>
              {engine.library
                ? `${engine.library.name} ${engine.library.version}`
                : t('infrastructure.engine.builtIn')}
            </small>
          </label>
        ))}
      </div>

      {/* The actual WhatsApp Web build in use — distinct from the library version above (#488). */}
      {infraStatus?.engine.webVersion !== undefined && (
        <p className="engine-web-version">
          {t('infrastructure.engine.webVersion')}:{' '}
          <code>{infraStatus.engine.webVersion ?? t('infrastructure.engine.webVersionNative')}</code>
          {infraStatus.engine.webVersionSource && (
            <span className="muted">
              {' '}
              ({t(`infrastructure.engine.webVersionSource.${infraStatus.engine.webVersionSource}`)})
            </span>
          )}
        </p>
      )}

      {configForm.engineConfig.type === 'whatsapp-web.js' ? (
        <div className="config-form engine-config-form">
          <div className="toggle-row">
            <div className="toggle-info">
              <span id="toggle-engine-headless">{t('infrastructure.engine.headless')}</span>
              <small>{t('infrastructure.engine.headlessDesc')}</small>
            </div>
            <label className="toggle-switch">
              <input
                type="checkbox"
                aria-labelledby="toggle-engine-headless"
                checked={configForm.engineConfig.headless}
                onChange={e => configForm.updateEngineConfig('headless', e.target.checked)}
              />
              <span className="toggle-slider"></span>
            </label>
          </div>
          <div className="form-group">
            <label htmlFor="infra-8">{t('infrastructure.engine.sessionDataPath')}</label>
            <input
              id="infra-8"
              type="text"
              value={configForm.engineConfig.sessionDataPath}
              onChange={e => configForm.updateEngineConfig('sessionDataPath', e.target.value)}
            />
          </div>
          <div className="form-group">
            <label htmlFor="infra-9">{t('infrastructure.engine.browserArgs')}</label>
            <input
              id="infra-9"
              type="text"
              value={configForm.engineConfig.browserArgs}
              onChange={e => configForm.updateEngineConfig('browserArgs', e.target.value)}
              placeholder="--no-sandbox --disable-gpu"
            />
          </div>
          {browserRuntime}

        </div>
      ) : (
        <p className="muted-hint">{t('infrastructure.engine.noBrowser')}</p>
      )}

      <p className="engine-restart-note">{t('infrastructure.engine.restartNote')}</p>
    </section>
  );
}
