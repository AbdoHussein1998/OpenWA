/**
 * Optional versioned parent-frame messaging bridge for embedded mode (`?embed=1`).
 *
 * Security invariants:
 * - Inactive unless explicit origins are supplied in `VITE_EMBED_ALLOWED_ORIGINS` (comma-separated).
 * - Never uses wildcard `*` targetOrigin.
 * - Checks both `event.origin` (allowlist) and `event.source === window.parent`.
 * - Ignores messages from nested plugin editors (which use `config:*` types).
 * - Validates a closed schema and route allowlist; never trusts parent-supplied roles,
 *   tenants, credentials, URLs, or arbitrary HTML/CSS.
 * - Outbound messages carry safe route names/codes only — never query strings, keys,
 *   customer records, message bodies, QR data, or raw error text.
 */

import { validateEmbedPreferences, type EmbedPreferences } from './safeStorage';

export const EMBED_BRIDGE_VERSION = 1;
const BRIDGE_CHANNEL = 'openwa.embed';

const ALLOWED_ROUTE_IDS = new Set([
  '/',
  '/sessions',
  '/chats',
  '/agent',
  '/team-leader',
  '/admin/team-leaders',
  '/admin/agents',
  '/admin/proxies',
  '/templates',
  '/message-tester',
  '/api-keys',
  '/webhooks',
  '/logs',
  '/infrastructure',
  '/plugins',
]);

export type EmbedHostMessage =
  | { channel: typeof BRIDGE_CHANNEL; version: 1; type: 'init'; requestId?: string; preferences?: EmbedPreferences }
  | { channel: typeof BRIDGE_CHANNEL; version: 1; type: 'setPreferences'; requestId?: string; preferences: EmbedPreferences }
  | { channel: typeof BRIDGE_CHANNEL; version: 1; type: 'navigate'; requestId?: string; route: string }
  | { channel: typeof BRIDGE_CHANNEL; version: 1; type: 'logout'; requestId?: string };

export type EmbedChildMessageType = 'ready' | 'routeChanged' | 'authRequired' | 'signedOut' | 'error';

export function parseAllowedParentOrigins(raw?: string): Set<string> {
  const result = new Set<string>();
  if (!raw) return result;
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed || trimmed === '*') continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'))) {
        result.add(parsed.origin);
      }
    } catch {
      /* ignore invalid origin entries */
    }
  }
  return result;
}

export function getConfiguredParentOrigins(): Set<string> {
  const envVal = (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_EMBED_ALLOWED_ORIGINS;
  return parseAllowedParentOrigins(envVal);
}

export interface EmbedBridgeHandlers {
  onInit?: (preferences: EmbedPreferences, requestId?: string) => void;
  onPreferences?: (preferences: EmbedPreferences, requestId?: string) => void;
  onNavigate?: (route: string, requestId?: string) => void;
  onLogout?: (requestId?: string) => void;
}

export function createEmbedBridge(handlers: EmbedBridgeHandlers, allowedOrigins = getConfiguredParentOrigins()) {
  let activeParentOrigin: string | null = null;

  const isFramed = typeof window !== 'undefined' && window.parent !== window;

  const post = (type: EmbedChildMessageType, payload: { route?: string; code?: string; requestId?: string } = {}) => {
    if (!isFramed || !activeParentOrigin || !allowedOrigins.has(activeParentOrigin)) return;
    const safePayload: Record<string, unknown> = {
      channel: BRIDGE_CHANNEL,
      version: EMBED_BRIDGE_VERSION,
      type,
    };
    if (payload.requestId) safePayload.requestId = payload.requestId;
    if (payload.route && ALLOWED_ROUTE_IDS.has(payload.route)) safePayload.route = payload.route;
    if (payload.code && /^[A-Z0-9_]{1,48}$/.test(payload.code)) safePayload.code = payload.code;
    window.parent.postMessage(safePayload, activeParentOrigin);
  };

  const listener = (event: MessageEvent) => {
    if (!isFramed || event.source !== window.parent) return;
    if (!allowedOrigins.has(event.origin)) return;
    const data = event.data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return;
    const msg = data as Record<string, unknown>;
    if (msg.channel !== BRIDGE_CHANNEL || msg.version !== EMBED_BRIDGE_VERSION) return;

    const requestId = typeof msg.requestId === 'string' && msg.requestId.length <= 64 ? msg.requestId : undefined;
    switch (msg.type) {
      case 'init': {
        activeParentOrigin = event.origin;
        const prefs = validateEmbedPreferences(msg.preferences);
        handlers.onInit?.(prefs, requestId);
        post('ready', { requestId });
        break;
      }
      case 'setPreferences': {
        if (activeParentOrigin && activeParentOrigin !== event.origin) return;
        activeParentOrigin = event.origin;
        handlers.onPreferences?.(validateEmbedPreferences(msg.preferences), requestId);
        break;
      }
      case 'navigate': {
        if (activeParentOrigin && activeParentOrigin !== event.origin) return;
        if (typeof msg.route === 'string' && ALLOWED_ROUTE_IDS.has(msg.route)) {
          handlers.onNavigate?.(msg.route, requestId);
        } else {
          post('error', { code: 'INVALID_ROUTE', requestId });
        }
        break;
      }
      case 'logout': {
        if (activeParentOrigin && activeParentOrigin !== event.origin) return;
        handlers.onLogout?.(requestId);
        break;
      }
      default:
        break;
    }
  };

  const start = () => {
    if (!isFramed || allowedOrigins.size === 0 || typeof window === 'undefined') return () => {};
    window.addEventListener('message', listener);
    return () => {
      window.removeEventListener('message', listener);
    };
  };

  return {
    start,
    emitRouteChanged: (pathname: string) => {
      const normalized = pathname === '/' ? '/' : pathname.replace(/\/+$/, '');
      if (ALLOWED_ROUTE_IDS.has(normalized)) {
        post('routeChanged', { route: normalized });
      }
    },
    emitAuthRequired: (code: 'AUTH_REQUIRED' | 'SESSION_EXPIRED' = 'AUTH_REQUIRED') => {
      post('authRequired', { code });
    },
    emitSignedOut: () => {
      post('signedOut');
    },
  };
}
