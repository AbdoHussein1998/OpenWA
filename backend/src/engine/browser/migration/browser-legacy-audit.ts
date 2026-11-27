import * as fs from 'node:fs';
import * as path from 'node:path';
import { readInstalledBrowserDrivers } from '../browser-driver-plugin';
import { readSafeBrowserSwitchJournalJson } from '../browser-switch-journal-file';
import { v2SwitchJournalPath } from '../compatibility/browser-v2-switch-journal';
import { BrowserInstalledArtifactService } from '../dependencies/browser-installed-artifact.service';
import { FilesystemBrowserPackageStore } from '../package-store/browser-package-store';
import { resolveBrowserPackageRoot } from '../package-store/browser-package-root';
import { BUILT_IN_BROWSER_IDS } from '../registry/built-in-browser.registry';
import type { BrowserPackageRecord, InstalledBrowserReference } from '../package-store/browser-package-metadata';

/** Offline migration inventory, not a launch/retirement authorization. Run with
 * all backend replicas stopped, from the deployed backend's working directory
 * and with its actual environment. No profiles, metadata or packages are changed. */
export async function auditBrowserLegacyState(cwd = process.cwd(), env = process.env) {
  const findings = new Set<string>();
  const data = path.resolve(cwd, 'data');
  const store = new FilesystemBrowserPackageStore({ root: resolveBrowserPackageRoot(env, cwd) });
  let legacyDrivers: string[] = [];
  let records: readonly BrowserPackageRecord[] = [];
  let active: InstalledBrowserReference | null = null;
  const packages: Array<{ reference: InstalledBrowserReference; state: BrowserPackageRecord['state'];
    format: 'v2' | 'v3' | 'unknown' | 'unpublished' }> = [];
  try {
    const directory = path.join(data, 'browser-drivers');
    store.paths.assertNoSymlink(directory);
    legacyDrivers = readInstalledBrowserDrivers(directory).map(driver => driver.type);
    if (legacyDrivers.length) findings.add('V1_MANIFESTS_REQUIRE_MIGRATION');
  } catch { findings.add('V1_MANIFEST_INVENTORY_UNREADABLE'); }
  if (env.BROWSER_TYPE && !BUILT_IN_BROWSER_IDS.includes(env.BROWSER_TYPE))
    findings.add('NON_BUILT_IN_ENV_SELECTION_REQUIRES_REVIEW');
  try { records = store.listRecords(); }
  catch { findings.add('PACKAGE_CATALOG_UNREADABLE'); }
  try {
    active = await store.getActiveReference();
    if (active) findings.add('ACTIVE_INSTALLED_PACKAGE_REQUIRES_REVIEW');
  } catch { findings.add('ACTIVE_PACKAGE_POINTER_UNREADABLE'); }
  for (const record of records) {
    let format: typeof packages[number]['format'] = 'unpublished';
    if (record.installDirectory !== null) {
      format = 'unknown';
      try {
        // Reuses signature/identity/integrity verification. No executable launch or chmod.
        const verifier = new BrowserInstalledArtifactService(store, { root: store.paths.root });
        const contract = await verifier.getLaunchContract(record.reference);
        format = contract.kind === 'legacy-chromium-v2' ? 'v2' : 'v3';
      } catch { findings.add('INSTALLED_PACKAGE_FORMAT_UNVERIFIED'); }
      if (format === 'v2') findings.add('V2_PACKAGE_REQUIRES_MIGRATION');
    } else if (!['failed', 'quarantined'].includes(record.state)) {
      findings.add('UNPUBLISHED_PACKAGE_REQUIRES_REVIEW');
    }
    packages.push({ reference: record.reference, state: record.state, format });
  }
  for (const [name, file] of [['DIRECT', path.join(data, '.browser-switch.json')],
    ['MANAGED', v2SwitchJournalPath(data)]] as const) {
    try {
      const journal = readSafeBrowserSwitchJournalJson(file);
      if (journal !== null || fs.existsSync(file))
        findings.add(`${name}_SWITCH_JOURNAL_REQUIRES_REVIEW`);
    } catch { findings.add(`${name}_SWITCH_JOURNAL_UNREADABLE`); }
  }
  // Do not use the normal job repository here: even its read operations can
  // create directories. Any retained job file or lock requires offline review.
  for (const directory of ['jobs', 'locks', 'staging', 'job-uploads']) {
    const folder = path.join(store.paths.root, directory);
    try {
      store.paths.assertNoSymlink(folder);
      if (fs.readdirSync(folder).length) findings.add('PACKAGE_WORKSPACE_REQUIRES_REVIEW');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') findings.add('PACKAGE_WORKSPACE_UNREADABLE');
    }
  }
  return { legacyDrivers, packages, active, findings: [...findings].sort(),
    // The source audit cannot inspect persisted plugin overrides, database
    // session intent, running processes, custom historical profile roots, etc.
    manualReviewRequired: true as const,
    retirementAuthorized: false as const };
}

if (require.main === module) {
  void auditBrowserLegacyState().then(result => {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    process.exitCode = result.findings.length ? 2 : 0;
  }, () => {
    process.stderr.write('BROWSER_LEGACY_AUDIT_FAILED\n');
    process.exitCode = 1;
  });
}
