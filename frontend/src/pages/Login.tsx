import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, Eye, EyeOff, Languages } from 'lucide-react';
import { GithubIcon } from '../components/GithubIcon';
import { CustomSelect } from '../components/CustomSelect';
import { useAppVersion } from '../hooks/useAppVersion';
import { languageOptions, resolveSupportedLanguage, type SupportedLanguage } from '../i18n';
import { API_BASE_URL } from '../services/api';
import './Login.css';

interface LoginProps {
  onLogin: (apiKey: string, role?: string, rememberMe?: boolean) => void;
  embedMode?: boolean;
  sessionExpired?: boolean;
}

type ErrorKind = 'none' | 'required' | 'invalid' | 'offline' | 'expired';

export function Login({ onLogin, embedMode = false, sessionExpired = false }: LoginProps) {
  const { t, i18n } = useTranslation();
  const version = useAppVersion();
  const [apiKey, setApiKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [rememberMe, setRememberMe] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState('');
  const [errorKind, setErrorKind] = useState<ErrorKind>(sessionExpired ? 'expired' : 'none');
  const currentLang = resolveSupportedLanguage(i18n.resolvedLanguage || i18n.language);

  const changeLanguage = (language: SupportedLanguage) => {
    void i18n.changeLanguage(language);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!apiKey.trim()) {
      setErrorKind('required');
      setError(t('login.apiKeyRequired'));
      return;
    }
    setIsLoading(true);
    setError('');
    setErrorKind('none');

    try {
      const response = await fetch(`${API_BASE_URL}/auth/validate`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-Key': apiKey,
        },
      });

      if (response.ok) {
        const data: { role?: string } = await response.json().catch(() => ({}));
        onLogin(apiKey, data.role, embedMode ? false : rememberMe);
      } else {
        const errorData = await response.json().catch(() => ({}));
        setErrorKind('invalid');
        setError(errorData.message || t('login.invalidKey'));
      }
    } catch {
      setErrorKind('offline');
      setError(t('login.connectionError'));
    } finally {
      setIsLoading(false);
    }
  };

  const statusMessage =
    error ||
    (errorKind === 'expired'
      ? t('login.sessionExpired', {
          defaultValue: 'Your session expired or was revoked. Enter your API key to sign in again.',
        })
      : '');

  return (
    <div className={`login-container${embedMode ? ' login-container--embed' : ''}`}>
      <div className="login-card">
        <div className="login-logo">
          <img src="/openwa_logo.webp" alt="OpenWA" className="logo-icon" />
          <h1 className="login-title">
            {t('login.heading', { defaultValue: 'Sign in to {{app}}', app: t('common.appName') })}
          </h1>
          {!embedMode && (
            <span className="version-info">
              {t('login.version', {
                version,
                date: new Date(__BUILD_TIME__).toISOString().slice(0, 10).replace(/-/g, ''),
              })}
            </span>
          )}
        </div>

        <div className="login-language">
          <Languages size={18} aria-hidden="true" />
          <CustomSelect
            value={currentLang}
            onChange={value => changeLanguage(value as SupportedLanguage)}
            options={languageOptions.map(opt => ({ value: opt.value, label: opt.label }))}
            ariaLabel={t('common.language')}
          />
        </div>

        {errorKind === 'expired' && !error && (
          <div className="login-notice" role="status">
            <AlertCircle size={16} aria-hidden="true" />
            <span>{statusMessage}</span>
          </div>
        )}

        <form onSubmit={handleSubmit} className="login-form">
          <div className="input-group">
            <label htmlFor="apiKey">{t('login.apiKey')}</label>
            <div className="input-wrapper">
              <input
                id="apiKey"
                type={showKey ? 'text' : 'password'}
                value={apiKey}
                onChange={e => setApiKey(e.target.value)}
                placeholder={t('login.apiKeyPlaceholder')}
                autoComplete="off"
                aria-invalid={error ? 'true' : undefined}
                aria-describedby={error ? 'login-error' : undefined}
                className={error ? 'error' : ''}
              />
              <button
                type="button"
                className="toggle-visibility"
                onClick={() => setShowKey(!showKey)}
                aria-label={showKey ? t('common.hideApiKey') : t('common.showApiKey')}
              >
                {showKey ? <EyeOff size={20} /> : <Eye size={20} />}
              </button>
            </div>
            {error && (
              <span id="login-error" className="error-message" role="alert">
                {error}
                {errorKind === 'offline' ? (
                  <small className="error-hint">
                    {' '}
                    {t('login.offlineHint', {
                      defaultValue: 'Check your network connection and gateway availability, then retry.',
                    })}
                  </small>
                ) : null}
              </span>
            )}
          </div>

          {embedMode ? (
            <p className="login-persistence-note">
              {t('login.embedSessionNote', {
                defaultValue: 'Embedded sessions stay in memory only and clear when this frame closes or reloads.',
              })}
            </p>
          ) : (
            <div className="remember-group">
              <label className="remember-label">
                <input
                  type="checkbox"
                  checked={rememberMe}
                  onChange={e => setRememberMe(e.target.checked)}
                />
                <span>{t('login.rememberMe', { defaultValue: 'Remember me on this device' })}</span>
              </label>
              <small className="remember-hint">
                {t('login.rememberHint', {
                  defaultValue: 'Leave unchecked on shared computers so the key clears when you close this tab.',
                })}
              </small>
            </div>
          )}

          <button type="submit" className="connect-btn" disabled={isLoading}>
            {isLoading ? t('login.connecting') : t('login.connect')}
          </button>
        </form>
      </div>

      {!embedMode && (
        <footer className="login-footer">
          <span>{t('login.footer')}</span>
          <a
            href="https://github.com/AbdoHussein1998"
            target="_blank"
            rel="noopener noreferrer"
            className="github-link"
            aria-label="GitHub"
          >
            <GithubIcon size={18} />
          </a>
        </footer>
      )}
    </div>
  );
}
