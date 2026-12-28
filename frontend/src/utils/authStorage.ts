/**
 * Shared credential storage for dashboard startup, HTTP, and WebSocket authentication.
 *
 * In embedded mode (`?embed=1`), credentials default to in-memory storage only and
 * never silently read or write standalone `localStorage` entries. Storage access is
 * guarded against SecurityError in restricted or partitioned iframe contexts.
 */
import { isEmbedMode, safeLocalStorage, safeSessionStorage } from './safeStorage';

const API_KEY_STORAGE_KEY = 'openwa_api_key';

let inMemoryApiKey: string | null = null;
const authExpiredHandlers = new Set<() => void>();

export function getStoredApiKey(): string | null {
  if (inMemoryApiKey) {
    return inMemoryApiKey;
  }
  const fromSession = safeSessionStorage.getItem(API_KEY_STORAGE_KEY);
  if (fromSession) {
    return fromSession;
  }
  if (isEmbedMode()) {
    return null;
  }
  return safeLocalStorage.getItem(API_KEY_STORAGE_KEY);
}

export function saveApiKey(apiKey: string, rememberMe: boolean, options?: { inMemoryOnly?: boolean }): void {
  const embed = isEmbedMode();
  if (options?.inMemoryOnly || embed) {
    inMemoryApiKey = apiKey;
    // Clear persistent copies only for standalone; in embed never overwrite standalone localStorage.
    if (!embed) {
      safeSessionStorage.removeItem(API_KEY_STORAGE_KEY);
      safeLocalStorage.removeItem(API_KEY_STORAGE_KEY);
    }
    return;
  }

  inMemoryApiKey = null;
  if (rememberMe) {
    safeLocalStorage.setItem(API_KEY_STORAGE_KEY, apiKey);
    safeSessionStorage.removeItem(API_KEY_STORAGE_KEY);
  } else {
    safeSessionStorage.setItem(API_KEY_STORAGE_KEY, apiKey);
    safeLocalStorage.removeItem(API_KEY_STORAGE_KEY);
  }
}

export function clearStoredApiKey(): void {
  inMemoryApiKey = null;
  if (isEmbedMode()) {
    return;
  }
  safeSessionStorage.removeItem(API_KEY_STORAGE_KEY);
  safeLocalStorage.removeItem(API_KEY_STORAGE_KEY);
}

export function registerAuthExpiredHandler(handler: () => void): () => void {
  authExpiredHandlers.add(handler);
  return () => {
    authExpiredHandlers.delete(handler);
  };
}

export function notifyAuthExpired(): boolean {
  if (authExpiredHandlers.size === 0) return false;
  for (const handler of authExpiredHandlers) {
    handler();
  }
  return true;
}
