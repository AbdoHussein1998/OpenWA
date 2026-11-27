import { useTranslation } from 'react-i18next';
import type { SessionProxy } from '../types/proxy';
import { proxyBadgeState } from '../utils/proxyPolicy';
import './ProxyBadge.css';
export function ProxyBadge({proxy}: {proxy?:SessionProxy}) {
  const {t}=useTranslation();
  const state=proxyBadgeState(proxy);
  return <span className={`session-proxy-badge session-proxy-badge--${state}`} title={t('proxies.badgeHint')}>{t(`proxies.badge.${state}`)}</span>;
}
