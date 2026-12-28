import {
  Suspense,
  useCallback,
  useEffect,
  useState,
  type ReactNode,
} from 'react';
import {
  BrowserRouter,
  Navigate,
  Route,
  Routes,
  useLocation,
  useNavigate,
} from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { lazyWithRetry as lazy } from './utils/lazyWithRetry';
import { Layout } from './components/Layout';
import { ToastProvider } from './components/Toast';
import { ErrorBoundary } from './components/ErrorBoundary';
import { RoleProvider } from './components/RoleProvider';
import { useRole } from './hooks/useRole';
import { useTheme } from './hooks/useTheme';
import { API_BASE_URL } from './services/api';
import {
  clearStoredApiKey,
  getStoredApiKey,
  registerAuthExpiredHandler,
  saveApiKey,
} from './utils/authStorage';
import { clearActorState, isUserRole, resolveStartupValidation } from './utils/authLifecycle';
import { canAccessRoute, getRoleHome } from './utils/roleAccess';
import { isEmbedMode } from './utils/safeStorage';
import { createEmbedBridge } from './utils/embedBridge';
import type { UserRole } from './types/role';

import './App.css';

const Login = lazy(() => import('./pages/Login').then(m => ({ default: m.Login })));
const Dashboard = lazy(() => import('./pages/Dashboard').then(m => ({ default: m.Dashboard })));
const Sessions = lazy(() => import('./pages/Sessions').then(m => ({ default: m.Sessions })));
const Chats = lazy(() => import('./pages/Chats').then(m => ({ default: m.Chats })));
const Webhooks = lazy(() => import('./pages/Webhooks').then(m => ({ default: m.Webhooks })));
const Templates = lazy(() => import('./pages/Templates').then(m => ({ default: m.Templates })));
const Logs = lazy(() => import('./pages/Logs').then(m => ({ default: m.Logs })));
const ApiKeys = lazy(() => import('./pages/ApiKeys').then(m => ({ default: m.ApiKeys })));
const AdminTeamLeaders = lazy(() =>
  import('./pages/AdminTeamLeaders').then(m => ({ default: m.AdminTeamLeaders })),
);
const AdminAgents = lazy(() => import('./pages/AdminAgents').then(m => ({ default: m.AdminAgents })));
const MessageTester = lazy(() =>
  import('./pages/MessageTester').then(m => ({ default: m.MessageTester })),
);
const Proxies = lazy(() => import('./pages/Proxies').then(m => ({ default: m.Proxies })));
const Infrastructure = lazy(() =>
  import('./pages/Infrastructure').then(m => ({ default: m.Infrastructure })),
);
const Plugins = lazy(() => import('./pages/Plugins'));
const TeamLeader = lazy(() => import('./pages/TeamLeader').then(m => ({ default: m.TeamLeader })));
const Agent = lazy(() => import('./pages/Agent').then(m => ({ default: m.Agent })));

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      retry: 1,
      refetchOnWindowFocus: true,
    },
  },
});

function RoleRoute({
  role,
  path,
  children,
}: {
  role: UserRole;
  path: string;
  children: ReactNode;
}) {
  if (!canAccessRoute(role, path)) {
    return <Navigate to={getRoleHome(role)} replace />;
  }
  return <>{children}</>;
}

/** Optional hardened postMessage bridge listener wired only in embedded mode. */
function EmbedBridgeSync({
  embedMode,
  userRole,
  onLogout,
}: {
  embedMode: boolean;
  userRole: UserRole;
  onLogout: () => void;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const { i18n } = useTranslation();
  const { setTheme } = useTheme();
  const [bridge] = useState(() =>
    createEmbedBridge({
      onInit: prefs => {
        if (prefs.theme) setTheme(prefs.theme);
        if (prefs.lang) void i18n.changeLanguage(prefs.lang);
        if (prefs.density) {
          document.documentElement.setAttribute('data-density', prefs.density);
        }
      },
      onPreferences: prefs => {
        if (prefs.theme) setTheme(prefs.theme);
        if (prefs.lang) void i18n.changeLanguage(prefs.lang);
        if (prefs.density) {
          document.documentElement.setAttribute('data-density', prefs.density);
        }
      },
      onNavigate: route => {
        if (canAccessRoute(userRole, route)) {
          navigate(route);
        }
      },
      onLogout: () => {
        onLogout();
      },
    }),
  );

  useEffect(() => {
    if (!embedMode) return undefined;
    return bridge.start();
  }, [bridge, embedMode]);

  useEffect(() => {
    if (!embedMode) return;
    bridge.emitRouteChanged(location.pathname);
  }, [bridge, embedMode, location.pathname]);

  return null;
}

function AppContent() {
  const embedMode = isEmbedMode();
  const [savedKey] = useState(getStoredApiKey);
  const [isAuthenticated, setIsAuthenticated] = useState(!!savedKey);
  const [startupRoleResolved, setStartupRoleResolved] = useState(!savedKey);
  const [sessionExpired, setSessionExpired] = useState(false);

  const { setRole, role } = useRole();
  const effectiveRole: UserRole = role ?? 'viewer';

  const handleLogin = (key: string, validatedRole?: string, rememberMe = false) => {
    saveApiKey(key, embedMode ? false : rememberMe, { inMemoryOnly: embedMode });
    setRole(isUserRole(validatedRole) ? validatedRole : 'viewer');
    setSessionExpired(false);
    setStartupRoleResolved(true);
    setIsAuthenticated(true);
  };

  const handleLogout = useCallback(
    (expired = false) => {
      setStartupRoleResolved(true);
      setIsAuthenticated(false);
      setSessionExpired(expired);
      setRole(null);
      clearStoredApiKey();
      void queryClient.cancelQueries();
      clearActorState(queryClient);
    },
    [setRole],
  );

  useEffect(() => {
    return registerAuthExpiredHandler(() => {
      handleLogout(true);
    });
  }, [handleLogout]);

  useEffect(() => {
    if (!savedKey) {
      setStartupRoleResolved(true);
      return;
    }

    fetch(`${API_BASE_URL}/auth/validate`, {
      method: 'POST',
      headers: {
        'X-API-Key': savedKey,
      },
    })
      .then(async response => {
        const decision = resolveStartupValidation(
          response.status,
          await response.json().catch(() => null),
        );

        if (decision.action === 'logout') {
          handleLogout(true);
        } else if (decision.action === 'role') {
          setRole(decision.role);
        }
      })
      .catch(() => {
        // Network failure does not prove the key is invalid.
      })
      .finally(() => {
        setStartupRoleResolved(true);
      });
  }, [savedKey, setRole, handleLogout]);

  const loadingFallback = (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        minHeight: '100%',
        height: '100dvh',
      }}
      role="status"
      aria-busy="true"
    >
      <Loader2 className="animate-spin" size={32} />
    </div>
  );

  if (isAuthenticated && savedKey && !startupRoleResolved) {
    return loadingFallback;
  }

  if (!isAuthenticated) {
    return (
      <Suspense fallback={loadingFallback}>
        <Login
          onLogin={handleLogin}
          embedMode={embedMode}
          sessionExpired={sessionExpired}
        />
      </Suspense>
    );
  }

  return (
    <ToastProvider>
      <BrowserRouter>
        <EmbedBridgeSync
          embedMode={embedMode}
          userRole={effectiveRole}
          onLogout={() => handleLogout(false)}
        />
        <Suspense fallback={loadingFallback}>
          <Routes>
            <Route
              path="/"
              element={
                <Layout
                  onLogout={() => handleLogout(false)}
                  userRole={effectiveRole}
                  embedMode={embedMode}
                />
              }
            >
              <Route
                index
                element={
                  <RoleRoute role={effectiveRole} path="/">
                    <Dashboard />
                  </RoleRoute>
                }
              />
              <Route
                path="sessions"
                element={
                  <RoleRoute role={effectiveRole} path="/sessions">
                    <Sessions />
                  </RoleRoute>
                }
              />
              <Route
                path="chats"
                element={
                  <RoleRoute role={effectiveRole} path="/chats">
                    <Chats />
                  </RoleRoute>
                }
              />
              <Route
                path="webhooks"
                element={
                  <RoleRoute role={effectiveRole} path="/webhooks">
                    <Webhooks />
                  </RoleRoute>
                }
              />
              <Route
                path="templates"
                element={
                  <RoleRoute role={effectiveRole} path="/templates">
                    <Templates />
                  </RoleRoute>
                }
              />
              <Route
                path="api-keys"
                element={
                  <RoleRoute role={effectiveRole} path="/api-keys">
                    <ApiKeys />
                  </RoleRoute>
                }
              />
              <Route
                path="admin/team-leaders"
                element={
                  <RoleRoute role={effectiveRole} path="/admin/team-leaders">
                    <AdminTeamLeaders />
                  </RoleRoute>
                }
              />
              <Route
                path="admin/agents"
                element={
                  <RoleRoute role={effectiveRole} path="/admin/agents">
                    <AdminAgents />
                  </RoleRoute>
                }
              />
              <Route
                path="logs"
                element={
                  <RoleRoute role={effectiveRole} path="/logs">
                    <Logs />
                  </RoleRoute>
                }
              />
              <Route
                path="message-tester"
                element={
                  <RoleRoute role={effectiveRole} path="/message-tester">
                    <MessageTester />
                  </RoleRoute>
                }
              />
              <Route
                path="admin/proxies"
                element={
                  <RoleRoute role={effectiveRole} path="/admin/proxies">
                    <Proxies />
                  </RoleRoute>
                }
              />
              <Route
                path="infrastructure"
                element={
                  <RoleRoute role={effectiveRole} path="/infrastructure">
                    <Infrastructure />
                  </RoleRoute>
                }
              />
              <Route
                path="plugins"
                element={
                  <RoleRoute role={effectiveRole} path="/plugins">
                    <Plugins />
                  </RoleRoute>
                }
              />
              <Route
                path="team-leader"
                element={
                  <RoleRoute role={effectiveRole} path="/team-leader">
                    <TeamLeader />
                  </RoleRoute>
                }
              />
              <Route
                path="agent"
                element={
                  <RoleRoute role={effectiveRole} path="/agent">
                    <Agent />
                  </RoleRoute>
                }
              />
              <Route
                path="spg-agents"
                element={
                  <RoleRoute role={effectiveRole} path="/spg-agents">
                    <Navigate to="/agent" replace />
                  </RoleRoute>
                }
              />
              <Route
                path="*"
                element={<Navigate to={getRoleHome(effectiveRole)} replace />}
              />
            </Route>
          </Routes>
        </Suspense>
      </BrowserRouter>
    </ToastProvider>
  );
}

function App() {
  return (
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <RoleProvider>
          <AppContent />
        </RoleProvider>
      </QueryClientProvider>
    </ErrorBoundary>
  );
}

export default App;
