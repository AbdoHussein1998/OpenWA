import { assertChromiumNetwork, assertDirectOnlyNetwork, normalizeLegacyNetwork } from '../../network/effective-network-config';

/** Conservative preflight: every persisted session may later be started on the main browser.
 * Return safe identifiers only; never expose proxy URLs or credentials. */
export function incompatibleBrowserSessions(rows: readonly { id: string; proxyUrl?: string | null; assignedProxyId?: string | null; legacyProxySecretRequired?: boolean }[],
  runtime: 'chromium-direct' | 'managed-cdp'): string[] {
  return rows.filter(row => {
    try {
      // No exact-target trusted managed routing evidence reader exists in this release.
      // An assigned or redacted route must never be mistaken for direct.
      if (row.assignedProxyId != null || row.legacyProxySecretRequired === true) return true;
      const network = normalizeLegacyNetwork(row);
      if (runtime === 'managed-cdp') assertDirectOnlyNetwork(network);
      else assertChromiumNetwork(network);
      return false;
    } catch { return true; }
  }).map(row => row.id);
}
