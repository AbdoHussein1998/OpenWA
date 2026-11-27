import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { browserPluginsApi } from '../../services/api';
import { queryKeys } from '../../hooks/queries';

export function BrowserPublisherTrustSection({ enrollmentEnabled, mutationLocked = false }: { enrollmentEnabled: boolean; mutationLocked?: boolean }) {
  const { t } = useTranslation();
  const prefix = 'infrastructure.browserPlugins.';
  const client = useQueryClient();
  const queryKey = queryKeys.browserPluginPublishers;
  const [text, setText] = useState('');
  const [approved, setApproved] = useState(false);
  const [error, setError] = useState('');
  const [rotationPublisher, setRotationPublisher] = useState('');
  const publishers = useQuery({ queryKey, queryFn: browserPluginsApi.publishers, retry: false });
  const updateTrust = (result: NonNullable<typeof publishers.data>) => {
    client.setQueryData(queryKey, result);
    // Publisher changes can invalidate previously displayed readiness and activation previews.
    void client.invalidateQueries({ queryKey: queryKeys.browserPlugins });
    void client.invalidateQueries({ queryKey: queryKeys.browserRegistry });
    void client.invalidateQueries({ queryKey: queryKeys.browserActivation });
  };
  const enroll = useMutation({ mutationFn: browserPluginsApi.enrollPublisher,
    onSuccess: result => { updateTrust(result); setText(''); setApproved(false); setRotationPublisher(''); } });
  const revoke = useMutation({ mutationFn: browserPluginsApi.revokePublisher,
    onSuccess: updateTrust });
  const addKey = useMutation({ mutationFn: ({ publisherId, key }: { publisherId: string; key: { id: string; spki: string; status: 'active' } }) =>
    browserPluginsApi.addPublisherKey(publisherId, key),
    onSuccess: result => { updateTrust(result); setText(''); setApproved(false); setRotationPublisher(''); } });
  const changeKey = useMutation({ mutationFn: ({ publisherId, keyId, status }: { publisherId: string; keyId: string; status: 'deprecated' | 'revoked' }) =>
    browserPluginsApi.updatePublisherKey(publisherId, keyId, status), onSuccess: updateTrust });
  const busy = mutationLocked || enroll.isPending || revoke.isPending || addKey.isPending || changeKey.isPending;
  const submit = () => {
    setError('');
    if (!approved || !text || text.length > 16384) return;
    try {
      const registry = JSON.parse(text);
      if (!rotationPublisher) { enroll.mutate(registry); return; }
      const value = registry?.[rotationPublisher];
      if (!value || Object.keys(registry).length !== 1 || Object.keys(value).length !== 1 || !Array.isArray(value.keys) || value.keys.length !== 1 || value.keys[0]?.status !== 'active')
        throw new Error('Invalid rotation key');
      addKey.mutate({ publisherId: rotationPublisher, key: value.keys[0] });
    }
    catch { setError(t(prefix + 'trustInvalid')); }
  };
  return <details className="browser-plugin-manager-card">
    <summary>{t(prefix + 'trustTitle')}</summary>
    <p className="muted-hint">{t(prefix + 'trustDescription')}</p>
    <label htmlFor="publisher-rotation-mode">{t(prefix + 'trustMode')}</label>
    <select id="publisher-rotation-mode" value={rotationPublisher} disabled={busy} onChange={e => { setRotationPublisher(e.target.value); setApproved(false); }}>
      <option value="">{t(prefix + 'trustNewPublisher')}</option>
      {publishers.data?.filter(p => p.managed && p.keys.some(k => k.status === 'active')).map(p => <option key={p.publisherId} value={p.publisherId}>{t(prefix + 'trustAddKey', { publisher: p.publisherId })}</option>)}
    </select>
    <label htmlFor="publisher-key-file">{t(prefix + 'trustFile')}</label>
    <input id="publisher-key-file" type="file" accept=".json,application/json" disabled={busy} onChange={async e => {
      const file = e.currentTarget.files?.[0]; e.currentTarget.value = ''; setApproved(false); setError('');
      if (!file) return;
      if (file.size > 16384) { setError(t(prefix + 'trustInvalid')); return; }
      try { setText(await file.text()); setApproved(false); } catch { setError(t(prefix + 'trustInvalid')); }
    }} />
    <textarea aria-label={t(prefix + 'trustFile')} rows={5} value={text} maxLength={16384} disabled={busy}
      onChange={e => { setText(e.target.value); setApproved(false); }} />
    <label><input type="checkbox" checked={approved} disabled={busy} onChange={e => setApproved(e.target.checked)} /> {t(prefix + 'trustConfirm')}</label>
    <button type="button" className="btn-secondary btn-sm" disabled={!enrollmentEnabled || !approved || !text || busy} onClick={submit}>{t(prefix + (rotationPublisher ? 'trustApproveKey' : 'trustApprove'))}</button>
    {(error || enroll.error || revoke.error || addKey.error || changeKey.error || publishers.error) && <p role="alert">{error || String(enroll.error || revoke.error || addKey.error || changeKey.error || publishers.error)}</p>}
    {publishers.data?.map(p => <div key={p.publisherId}>
      <strong>{p.publisherId}</strong> {!p.managed && <small>{t(prefix + 'trustDeploymentManaged')}</small>}
      {p.keys.map(k => <div key={k.id}>
        <span>{k.id}: {k.status}</span>
        {k.fingerprintSha256 && <small style={{ display: 'block', overflowWrap: 'anywhere' }}>SHA-256: {k.fingerprintSha256}</small>}
        {p.managed && k.status === 'active' && p.keys.some(other => other.id !== k.id && other.status === 'active') &&
          <button type="button" className="btn-secondary btn-sm" disabled={busy} onClick={() => {
            if (window.confirm(t(prefix + 'trustDeprecateConfirm', { key: k.id }))) changeKey.mutate({ publisherId: p.publisherId, keyId: k.id, status: 'deprecated' });
          }}>{t(prefix + 'trustDeprecateKey')}</button>}
        {p.managed && k.status !== 'revoked' && <button type="button" className="btn-secondary btn-sm" disabled={busy} onClick={() => {
          if (window.confirm(t(prefix + 'trustRevokeKeyConfirm', { key: k.id }))) changeKey.mutate({ publisherId: p.publisherId, keyId: k.id, status: 'revoked' });
        }}>{t(prefix + 'trustRevokeKey')}</button>}
      </div>)}
      {p.managed && p.keys.some(k => k.status !== 'revoked') && <button type="button" className="btn-secondary btn-sm" disabled={busy}
        onClick={() => { if (window.confirm(t(prefix + 'trustRevokeConfirm', { publisher: p.publisherId }))) revoke.mutate(p.publisherId); }}>{t(prefix + 'trustRevoke')}</button>}
    </div>)}
  </details>;
}
