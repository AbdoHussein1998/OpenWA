import { useCallback, useMemo, useState, type ReactNode } from 'react';
import type { RoleContextType, UserRole } from '../types/role';
import { isUserRole } from '../utils/authLifecycle';
import { getRoleCapabilities } from '../utils/roleAccess';
import { isEmbedMode, safeLocalStorage } from '../utils/safeStorage';
import { RoleContext } from '../hooks/useRole';

const ROLE_STORAGE_KEY = 'openwa_user_role';

export function RoleProvider({ children }: { children: ReactNode }) {
  const [role, setRoleState] = useState<UserRole | null>(() => {
    if (isEmbedMode()) {
      return null;
    }

    const saved = safeLocalStorage.getItem(ROLE_STORAGE_KEY);
    if (!saved) {
      return null;
    }

    if (isUserRole(saved)) {
      return saved;
    }

    /**
     * Do not trust arbitrary/stale values from storage.
     */
    safeLocalStorage.removeItem(ROLE_STORAGE_KEY);
    return null;
  });

  const setRole = useCallback((newRole: UserRole | null) => {
    setRoleState(newRole);

    if (isEmbedMode()) {
      return;
    }

    if (newRole) {
      safeLocalStorage.setItem(ROLE_STORAGE_KEY, newRole);
    } else {
      safeLocalStorage.removeItem(ROLE_STORAGE_KEY);
    }
  }, []);

  const capabilities = getRoleCapabilities(role);

  const value = useMemo<RoleContextType>(
    () => ({
      role,
      setRole,
      isAdmin: role === 'admin',
      isOperator: role === 'operator',
      isViewer: role === 'viewer',
      isTeamLeader: role === 'team_leader',
      isAgent: role === 'agent',
      ...capabilities,
    }),
    [capabilities, role, setRole],
  );

  return <RoleContext.Provider value={value}>{children}</RoleContext.Provider>;
}
