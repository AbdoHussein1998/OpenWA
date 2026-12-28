import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { getEmbedPreferencesFromUrl, isEmbedMode, safeLocalStorage } from './utils/safeStorage';
import { i18nReady } from './i18n';
import './index.css';
import App from './App.tsx';

// Apply the stored or embed-requested theme BEFORE first paint, safely falling back if storage is blocked.
const embed = isEmbedMode();
const embedPrefs = embed ? getEmbedPreferencesFromUrl() : {};
if (embed) {
  document.documentElement.setAttribute('data-embed', 'true');
  document.documentElement.setAttribute('data-density', embedPrefs.density ?? 'compact');
}
const storedTheme = embed ? embedPrefs.theme : safeLocalStorage.getItem('openwa_theme');
if (storedTheme === 'light' || storedTheme === 'dark') {
  document.documentElement.setAttribute('data-theme', storedTheme);
}

const render = () =>
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );

void i18nReady.then(render, render);
