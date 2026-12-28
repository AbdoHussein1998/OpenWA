import { useEffect, useRef, useState } from 'react';
import { NavLink, Outlet } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  ChevronLeft,
  ChevronRight,
  ClipboardList,
  ExternalLink,
  FileText,
  Key,
  Languages,
  LayoutDashboard,
  LogOut,
  Menu,
  MessageSquare,
  Monitor,
  Moon,
  Puzzle,
  Send,
  Server,
  Smartphone,
  Sun,
  Users,
  Webhook,
  X,
  type LucideIcon,
} from 'lucide-react';

import { useTheme } from '../hooks/useTheme';
import type { UserRole } from '../types/role';
import { canAccessRoute } from '../utils/roleAccess';
import { getStandaloneUrl } from '../utils/safeStorage';
import {
  languageOptions,
  resolveSupportedLanguage,
  rtlLanguages,
  type SupportedLanguage,
} from '../i18n';
import { useAppVersion } from '../hooks/useAppVersion';
import './Layout.css';

interface LayoutProps {
  onLogout: () => void;
  userRole: UserRole | null;
  embedMode?: boolean;
}

interface NavItem {
  to: string;
  icon: LucideIcon;
  key:
    | 'dashboard'
    | 'sessions'
    | 'chats'
    | 'teamLeader'
    | 'agent'
    | 'adminTeamLeaders'
    | 'adminAgents'
    | 'webhooks'
    | 'templates'
    | 'apiKeys'
    | 'messageTester'
    | 'infrastructure'
    | 'proxies'
    | 'plugins'
    | 'logs';
  fallbackLabel: string;
}

const allNavItems: readonly NavItem[] = [
  { to: '/', icon: LayoutDashboard, key: 'dashboard', fallbackLabel: 'Dashboard' },
  { to: '/team-leader', icon: Users, key: 'teamLeader', fallbackLabel: 'Team Leader' },
  { to: '/agent', icon: Users, key: 'agent', fallbackLabel: 'Agent' },
  { to: '/admin/team-leaders', icon: Users, key: 'adminTeamLeaders', fallbackLabel: 'Team Leaders' },
  { to: '/admin/agents', icon: Users, key: 'adminAgents', fallbackLabel: 'Agents' },
  { to: '/sessions', icon: Smartphone, key: 'sessions', fallbackLabel: 'Sessions' },
  { to: '/chats', icon: MessageSquare, key: 'chats', fallbackLabel: 'Chats' },
  { to: '/webhooks', icon: Webhook, key: 'webhooks', fallbackLabel: 'Webhooks' },
  { to: '/templates', icon: ClipboardList, key: 'templates', fallbackLabel: 'Templates' },
  { to: '/api-keys', icon: Key, key: 'apiKeys', fallbackLabel: 'API Keys' },
  { to: '/message-tester', icon: Send, key: 'messageTester', fallbackLabel: 'Message Tester' },
  { to: '/admin/proxies', icon: Server, key: 'proxies', fallbackLabel: 'Proxies' },
  { to: '/infrastructure', icon: Server, key: 'infrastructure', fallbackLabel: 'Infrastructure' },
  { to: '/plugins', icon: Puzzle, key: 'plugins', fallbackLabel: 'Plugins' },
  { to: '/logs', icon: FileText, key: 'logs', fallbackLabel: 'Logs' },
];

const themeIcons = {
  light: Sun,
  dark: Moon,
  system: Monitor,
};

const DRAWER_FOCUSABLE =
  'a[href], button:not([disabled]), select:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function Layout({ onLogout, userRole, embedMode = false }: LayoutProps) {
  const { t, i18n } = useTranslation();
  const { theme, setTheme, resolvedTheme } = useTheme();
  const ThemeIcon = themeIcons[theme];
  const themeLabel = t(`theme.${theme}`);

  const navItems = allNavItems.filter(
    item => userRole !== null && canAccessRoute(userRole, item.to),
  );

  const [isCollapsed, setIsCollapsed] = useState(false);
  const [isMobileOpen, setIsMobileOpen] = useState(false);
  const [isMobile, setIsMobile] = useState(window.innerWidth < 768);
  const version = useAppVersion();
  const [isLanguageMenuOpen, setIsLanguageMenuOpen] = useState(false);

  const languageMenuRef = useRef<HTMLDivElement>(null);
  const sidebarRef = useRef<HTMLElement>(null);
  const mobileMenuBtnRef = useRef<HTMLButtonElement>(null);
  const wasMobileOpenRef = useRef(false);

  // Keep closed mobile drawer genuinely inert in DOM (works even where JSX boolean prop typing varies).
  useEffect(() => {
    const el = sidebarRef.current;
    if (!el) return;
    if (isMobile && !isMobileOpen) {
      el.setAttribute('inert', '');
    } else {
      el.removeAttribute('inert');
    }
  }, [isMobile, isMobileOpen]);

  useEffect(() => {
    const handleResize = () => {
      const mobile = window.innerWidth < 768;
      setIsMobile(mobile);
      if (!mobile) {
        setIsMobileOpen(false);
      }
    };

    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  const handleNavClick = () => {
    if (isMobile) {
      setIsMobileOpen(false);
    }
  };

  useEffect(() => {
    document.body.style.overflow = isMobileOpen ? 'hidden' : '';
    return () => {
      document.body.style.overflow = '';
    };
  }, [isMobileOpen]);

  // Modal drawer keyboard behavior: initial focus, Tab trap, Escape close, focus restore to opener.
  useEffect(() => {
    if (isMobile && isMobileOpen) {
      wasMobileOpenRef.current = true;
      const drawer = sidebarRef.current;
      const focusables = drawer
        ? Array.from(drawer.querySelectorAll<HTMLElement>(DRAWER_FOCUSABLE))
        : [];
      focusables[0]?.focus();

      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          setIsMobileOpen(false);
          return;
        }
        if (event.key === 'Tab' && drawer) {
          const items = Array.from(drawer.querySelectorAll<HTMLElement>(DRAWER_FOCUSABLE)).filter(
            el => el.offsetParent !== null,
          );
          if (items.length === 0) return;
          const first = items[0];
          const last = items[items.length - 1];
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last.focus();
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
          }
        }
      };

      document.addEventListener('keydown', onKeyDown);
      return () => document.removeEventListener('keydown', onKeyDown);
    }

    if (wasMobileOpenRef.current) {
      wasMobileOpenRef.current = false;
      mobileMenuBtnRef.current?.focus();
    }
    return undefined;
  }, [isMobile, isMobileOpen]);

  useEffect(() => {
    if (!isLanguageMenuOpen) return;

    const closeOnOutsideClick = (event: MouseEvent) => {
      if (!languageMenuRef.current?.contains(event.target as Node)) {
        setIsLanguageMenuOpen(false);
      }
    };

    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsLanguageMenuOpen(false);
      }
    };

    document.addEventListener('mousedown', closeOnOutsideClick);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('mousedown', closeOnOutsideClick);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [isLanguageMenuOpen]);

  const toggleCollapse = () => setIsCollapsed(value => !value);
  const toggleMobile = () => setIsMobileOpen(value => !value);

  const currentLang = resolveSupportedLanguage(i18n.resolvedLanguage || i18n.language);
  const languageLabel =
    languageOptions.find(option => option.value === currentLang)?.compactLabel ?? 'EN';

  const changeLanguage = (language: SupportedLanguage) => {
    setIsLanguageMenuOpen(false);
    void i18n.changeLanguage(language);
  };

  const isRtl = rtlLanguages.includes(currentLang);
  const closedMobile = isMobile && !isMobileOpen;

  return (
    <div className={`layout${embedMode ? ' layout--embed' : ''}`}>
      <a href="#main-content" className="skip-link">
        {t('common.skipToContent', { defaultValue: 'Skip to main content' })}
      </a>

      {isMobile && (
        <header className="mobile-header">
          <button
            ref={mobileMenuBtnRef}
            type="button"
            className="mobile-menu-btn"
            onClick={toggleMobile}
            aria-expanded={isMobileOpen}
            aria-controls="app-sidebar"
            aria-label={
              isMobileOpen
                ? t('common.closeMenu', { defaultValue: 'Close navigation menu' })
                : t('common.openMenu', { defaultValue: 'Open navigation menu' })
            }
          >
            {isMobileOpen ? <X size={24} /> : <Menu size={24} />}
          </button>

          <div className="mobile-brand">
            <img src="/openwa_logo.webp" alt="OpenWA" className="sidebar-logo" />
            <span className="brand-name">{t('common.appName')}</span>
          </div>

          {embedMode ? (
            <a
              href={getStandaloneUrl()}
              target="_blank"
              rel="noopener noreferrer"
              className="mobile-menu-btn"
              aria-label={t('common.openStandalone', { defaultValue: 'Open in new tab' })}
              title={t('common.openStandalone', { defaultValue: 'Open in new tab' })}
            >
              <ExternalLink size={18} />
            </a>
          ) : (
            <div style={{ width: 40 }} aria-hidden="true" />
          )}
        </header>
      )}

      {isMobile && isMobileOpen && (
        <div
          className="sidebar-overlay"
          aria-hidden="true"
          onClick={() => setIsMobileOpen(false)}
        />
      )}

      <aside
        id="app-sidebar"
        ref={sidebarRef}
        aria-hidden={closedMobile ? true : undefined}
        className={`sidebar ${isCollapsed && !isMobile ? 'collapsed' : ''} ${
          isMobile ? 'mobile' : ''
        } ${isMobileOpen ? 'open' : ''}`}
      >
        <div className="sidebar-header">
          <img src="/openwa_logo.webp" alt="OpenWA" className="sidebar-logo" />
          {(!isCollapsed || isMobile) && (
            <div className="sidebar-brand">
              <span className="brand-name">{t('common.appName')}</span>
              {!embedMode && <span className="brand-version">v{version}</span>}
            </div>
          )}
          {isMobile && (
            <button
              type="button"
              className="mobile-drawer-close"
              onClick={() => setIsMobileOpen(false)}
              aria-label={t('common.closeMenu', { defaultValue: 'Close navigation menu' })}
            >
              <X size={20} />
            </button>
          )}
        </div>

        {!isMobile && (
          <button
            type="button"
            className="collapse-toggle"
            onClick={toggleCollapse}
            title={isCollapsed ? t('common.expand') : t('common.collapse')}
            aria-label={isCollapsed ? t('common.expand') : t('common.collapse')}
          >
            {isCollapsed ? (
              isRtl ? <ChevronLeft size={16} /> : <ChevronRight size={16} />
            ) : isRtl ? (
              <ChevronRight size={16} />
            ) : (
              <ChevronLeft size={16} />
            )}
          </button>
        )}

        <nav className="sidebar-nav" aria-label={t('common.navigation', { defaultValue: 'Primary navigation' })}>
          {navItems.map(({ to, icon: Icon, key, fallbackLabel }) => {
            const label = t(`nav.${key}`, { defaultValue: fallbackLabel });
            return (
              <NavLink
                key={to}
                to={to}
                className={({ isActive }) => `nav-item ${isActive ? 'active' : ''}`}
                end={to === '/'}
                onClick={handleNavClick}
                title={isCollapsed && !isMobile ? label : undefined}
              >
                <Icon size={20} aria-hidden="true" />
                {(!isCollapsed || isMobile) && <span>{label}</span>}
              </NavLink>
            );
          })}
        </nav>

        <div className="sidebar-footer">
          {embedMode && (
            <a
              href={getStandaloneUrl()}
              target="_blank"
              rel="noopener noreferrer"
              className="theme-toggle-btn embed-open-link"
              title={t('common.openStandalone', { defaultValue: 'Open in new tab' })}
            >
              <ExternalLink size={18} aria-hidden="true" />
              {(!isCollapsed || isMobile) && (
                <span>{t('common.openStandalone', { defaultValue: 'Open in new tab' })}</span>
              )}
            </a>
          )}

          <div className="language-menu" ref={languageMenuRef}>
            <button
              type="button"
              className="theme-toggle-btn"
              onClick={() => setIsLanguageMenuOpen(open => !open)}
              title={t('common.language')}
              aria-label={t('common.language')}
              aria-haspopup="menu"
              aria-expanded={isLanguageMenuOpen}
            >
              <Languages size={18} aria-hidden="true" />
              {(!isCollapsed || isMobile) && <span>{languageLabel}</span>}
            </button>

            {isLanguageMenuOpen && (
              <div className="language-menu-list" role="menu" aria-label={t('common.language')}>
                {languageOptions.map(option => (
                  <button
                    key={option.value}
                    type="button"
                    className={`language-menu-item ${option.value === currentLang ? 'active' : ''}`}
                    onClick={() => changeLanguage(option.value)}
                    role="menuitemradio"
                    aria-checked={option.value === currentLang}
                  >
                    <span>{option.label}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="appearance-menu">
            <button
              type="button"
              className="theme-toggle-btn"
              onClick={() => setTheme(resolvedTheme === 'dark' ? 'light' : 'dark')}
              title={t('theme.toggleTo', {
                value: t(resolvedTheme === 'dark' ? 'theme.light' : 'theme.dark'),
              })}
              aria-label={t('theme.toggleTo', {
                value: t(resolvedTheme === 'dark' ? 'theme.light' : 'theme.dark'),
              })}
            >
              <span className="appearance-button-cue" aria-hidden="true">
                <ThemeIcon size={16} />
              </span>
              {(!isCollapsed || isMobile) && <span>{themeLabel}</span>}
            </button>
          </div>

          <button
            type="button"
            className="logout-btn"
            onClick={onLogout}
            title={isCollapsed && !isMobile ? t('common.logout') : undefined}
          >
            <LogOut size={20} aria-hidden="true" />
            {(!isCollapsed || isMobile) && <span>{t('common.logout')}</span>}
          </button>
        </div>
      </aside>

      <main
        id="main-content"
        tabIndex={-1}
        className={`main-content ${isCollapsed && !isMobile ? 'expanded' : ''} ${
          isMobile ? 'mobile' : ''
        }`}
      >
        <Outlet />
      </main>
    </div>
  );
}
