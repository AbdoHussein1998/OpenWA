import { BraveBrowser } from '../implementations/brave.browser';
import { ChromiumBrowser } from '../implementations/chromium.browser';
import type { ChromiumBrowserDriver } from '../interfaces/browser.interface';
import { DEFAULT_BROWSER_ID } from '../browser-defaults';

/** The only source registration list. Constructors are trusted backend code. */
export const BUILT_IN_BROWSERS: readonly (new () => ChromiumBrowserDriver)[] = Object.freeze([
  BraveBrowser,
  ChromiumBrowser,
]);

export const BUILT_IN_DRIVERS = Object.freeze(BUILT_IN_BROWSERS.map(Driver => {
  const driver = new Driver();
  if (!/^[a-z][a-z0-9-]{2,39}$/.test(driver.type) || !driver.displayName.trim()) {
    throw new Error('Invalid built-in browser registration');
  }
  return Object.freeze({ driver, displayName: driver.displayName });
}));
export const BUILT_IN_BROWSER_IDS: readonly string[] = Object.freeze(BUILT_IN_DRIVERS.map(item => item.driver.type));
if (new Set(BUILT_IN_BROWSER_IDS).size !== BUILT_IN_BROWSER_IDS.length) {
  throw new Error('Duplicate built-in browser registration');
}
if (!BUILT_IN_BROWSER_IDS.includes(DEFAULT_BROWSER_ID)) {
  throw new Error('Default browser is not a registered built-in driver');
}
