import { readInstalledBrowserDrivers } from './browser-driver-plugin';
import { BUILT_IN_BROWSER_IDS } from './registry/built-in-browser.registry';

/** Compatibility export derived from registrations, not a second allowlist. */
export const SUPPORTED_BROWSER_TYPES = BUILT_IN_BROWSER_IDS;
export type BrowserType = string;

/** Boot/standalone validation only. Production selection uses the DI registry.
 * BROWSER_TYPE selects direct drivers; versioned packages require an exact active pin.
 * Do not cache a second mutable global catalog or let a standalone manager publish one.
 */
export function isBrowserType(value: unknown): value is BrowserType {
  return typeof value === 'string' && (BUILT_IN_BROWSER_IDS.includes(value) ||
    readInstalledBrowserDrivers().some(driver => driver.type === value));
}
