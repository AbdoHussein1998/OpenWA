import { useState, useEffect, useCallback } from 'react';
import { getEmbedPreferencesFromUrl, isEmbedMode, safeLocalStorage } from '../utils/safeStorage';

export type Theme = 'light' | 'dark' | 'system';

const THEME_KEY = 'openwa_theme';
const LEGACY_PALETTE_KEY = 'openwa_palette';

let inMemoryEmbedTheme: Theme | null = null;

function isTheme(value: string | null | undefined): value is Theme {
  return value === 'light' || value === 'dark' || value === 'system';
}

function readInitialTheme(): Theme {
  if (isEmbedMode()) {
    if (inMemoryEmbedTheme) return inMemoryEmbedTheme;
    const fromUrl = getEmbedPreferencesFromUrl().theme;
    if (isTheme(fromUrl)) {
      inMemoryEmbedTheme = fromUrl;
      return fromUrl;
    }
    return 'system';
  }
  const saved = safeLocalStorage.getItem(THEME_KEY);
  return isTheme(saved) ? saved : 'system';
}

export function useTheme() {
  const [theme, setThemeState] = useState<Theme>(readInitialTheme);

  const applyTheme = useCallback((newTheme: Theme) => {
    const root = document.documentElement;
    if (newTheme === 'system') {
      root.removeAttribute('data-theme');
    } else {
      root.setAttribute('data-theme', newTheme);
    }
  }, []);

  useEffect(() => {
    applyTheme(theme);
    if (isEmbedMode()) {
      inMemoryEmbedTheme = theme;
    } else {
      safeLocalStorage.setItem(THEME_KEY, theme);
    }
  }, [theme, applyTheme]);

  // One-time cleanup of the removed palette picker's storage + document attribute in standalone mode.
  useEffect(() => {
    if (!isEmbedMode()) {
      safeLocalStorage.removeItem(LEGACY_PALETTE_KEY);
    }
    document.documentElement.removeAttribute('data-palette');
  }, []);

  const setTheme = useCallback((newTheme: Theme) => {
    setThemeState(newTheme);
  }, []);

  const toggleTheme = useCallback(() => {
    setThemeState(prev => {
      if (prev === 'light') return 'dark';
      if (prev === 'dark') return 'system';
      return 'light';
    });
  }, []);

  const prefersDark =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
      : false;
  const resolvedTheme = theme === 'system' ? (prefersDark ? 'dark' : 'light') : theme;

  return { theme, setTheme, toggleTheme, resolvedTheme };
}
