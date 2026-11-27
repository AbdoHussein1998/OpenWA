import type { PluginStorageService } from '../../core/plugins/plugin-storage.service';

/**
 * The built-in WhatsApp Web.js plugin merges persisted plugin configuration over
 * ConfigService on registration. Browser-related persisted keys can therefore
 * outrank the Infrastructure browser selection even after restarting.
 * Check only the relevant keys; unrelated plugin preferences are permitted.
 */
export function hasPersistedWwebjsBrowserOverride(
  pluginStorage?: Pick<PluginStorageService, 'getPluginConfig'>,
): boolean {
  if (!pluginStorage) return false;
  const config = pluginStorage.getPluginConfig('whatsapp-web.js');
  if (!config) return false;
  const has = (section: string, fields: readonly string[]): boolean => {
    const value = config[section];
    return Boolean(value && typeof value === 'object' && !Array.isArray(value) &&
      fields.some(field => Object.prototype.hasOwnProperty.call(value, field)));
  };
  return has('browser', ['type', 'executablePath', 'profileBasePath']) ||
    has('brave', ['executablePath', 'profileBasePath']) ||
    has('puppeteer', ['executablePath']);
}
