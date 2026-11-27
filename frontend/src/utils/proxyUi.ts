// Explicit legacy-only deployment opt-in. Centralized deployments MUST leave this off;
// the server remains authoritative and rejects raw proxy fields when allocation is enabled.
export const legacyProxyInputEnabled = import.meta.env?.VITE_LEGACY_SESSION_PROXY_INPUT === 'true';
