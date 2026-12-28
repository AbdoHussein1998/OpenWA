/**
 * Safe browser storage and embed-mode helpers.
 *
 * Cross-origin and privacy-restricted iframes can throw SecurityError when
 * accessing `localStorage` or `sessionStorage`. These helpers fall back to
 * in-memory Maps so the workspace never crashes to a blank screen.
 */

const memoryLocal = new Map<string, string>();
const memorySession = new Map<string, string>();

export type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function safeGet(storage: () => Storage, fallback: Map<string, string>, key: string): string | null {
  try {
    return storage().getItem(key);
  } catch {
    return fallback.get(key) ?? null;
  }
}

function safeSet(storage: () => Storage, fallback: Map<string, string>, key: string, value: string): void {
  try {
    storage().setItem(key, value);
    fallback.delete(key);
  } catch {
    fallback.set(key, value);
  }
}

function safeRemove(storage: () => Storage, fallback: Map<string, string>, key: string): void {
  fallback.delete(key);
  try {
    storage().removeItem(key);
  } catch {
    /* ignore blocked storage */
  }
}

export const safeLocalStorage: StorageLike = {
  getItem: key => (typeof window === 'undefined' ? (memoryLocal.get(key) ?? null) : safeGet(() => window.localStorage, memoryLocal, key)),
  setItem: (key, value) => {
    if (typeof window === 'undefined') {
      memoryLocal.set(key, value);
      return;
    }
    safeSet(() => window.localStorage, memoryLocal, key, value);
  },
  removeItem: key => {
    if (typeof window === 'undefined') {
      memoryLocal.delete(key);
      return;
    }
    safeRemove(() => window.localStorage, memoryLocal, key);
  },
};

export const safeSessionStorage: StorageLike = {
  getItem: key =>
    typeof window === 'undefined' ? (memorySession.get(key) ?? null) : safeGet(() => window.sessionStorage, memorySession, key),
  setItem: (key, value) => {
    if (typeof window === 'undefined') {
      memorySession.set(key, value);
      return;
    }
    safeSet(() => window.sessionStorage, memorySession, key, value);
  },
  removeItem: key => {
    if (typeof window === 'undefined') {
      memorySession.delete(key);
      return;
    }
    safeRemove(() => window.sessionStorage, memorySession, key);
  },
};

let cachedEmbedMode: boolean | null = null;

/**
 * Detect whether the workspace was opened in embedded compact presentation mode (`?embed=1`).
 * Once entered in a tab/frame instance, stays active across internal SPA navigation.
 * Presentation only — never affects authorization, role, tenant, or session scoping.
 */
export function isEmbedMode(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    if (new URLSearchParams(window.location.search).get('embed') === '1') {
      cachedEmbedMode = true;
      return true;
    }
  } catch {
    /* ignore malformed URL */
  }
  return cachedEmbedMode === true;
}

/** Reset cached embed mode (for tests). */
export function resetEmbedModeCache(): void {
  cachedEmbedMode = null;
}

export type EmbedDensity = 'comfortable' | 'compact';

export interface EmbedPreferences {
  theme?: 'light' | 'dark' | 'system';
  lang?: string;
  density?: EmbedDensity;
}

/** Validate presentation preferences received from URL query params or an approved parent message. */
export function validateEmbedPreferences(raw: unknown): EmbedPreferences {
  if (!raw || typeof raw !== 'object') return {};
  const obj = raw as Record<string, unknown>;
  const out: EmbedPreferences = {};
  if (obj.theme === 'light' || obj.theme === 'dark' || obj.theme === 'system') {
    out.theme = obj.theme;
  }
  if (typeof obj.lang === 'string' && /^[a-z]{2,3}(?:-[A-Za-z]{2,4})?$/.test(obj.lang)) {
    out.lang = obj.lang;
  }
  if (obj.density === 'compact' || obj.density === 'comfortable') {
    out.density = obj.density;
  }
  return out;
}

export function getEmbedPreferencesFromUrl(): EmbedPreferences {
  if (typeof window === 'undefined') return {};
  try {
    const params = new URLSearchParams(window.location.search);
    return validateEmbedPreferences({
      theme: params.get('theme') ?? undefined,
      lang: params.get('lang') ?? undefined,
      density: params.get('density') ?? undefined,
    });
  } catch {
    return {};
  }
}

export function getStandaloneUrl(): string {
  if (typeof window === 'undefined') return '/';
  try {
    const url = new URL(window.location.href);
    url.searchParams.delete('embed');
    url.searchParams.delete('density');
    return url.toString();
  } catch {
    return '/';
  }
}
