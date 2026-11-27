import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { auditBrowserLegacyState } from './browser-legacy-audit';

async function withRoot(run: (root: string) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-legacy-audit-'));
  try { await run(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

describe('Phase 11 offline legacy inventory', () => {
  it('does not create directories on an empty deployment and never authorizes retirement', () => withRoot(async root => {
    const result = await auditBrowserLegacyState(root, {});
    assert.deepEqual(result.findings, []);
    assert.deepEqual(fs.readdirSync(root), []);
    assert.equal(result.retirementAuthorized, false);
    assert.equal(result.manualReviewRequired, true);
  }));
  it('reports V1 manifests, non-built-in selection and retained switch journals without mutation', () => withRoot(async root => {
    const data = path.join(root, 'data');
    const directory = path.join(data, 'browser-drivers');
    fs.mkdirSync(directory, { recursive: true });
    const file = path.join(directory, 'custom-browser.json');
    const bytes = JSON.stringify({ schemaVersion: 1, type: 'custom-browser', displayName: 'Custom Browser', engine: 'chromium', executableNames: ['custom-browser'] });
    fs.writeFileSync(file, bytes);
    fs.writeFileSync(path.join(data, '.browser-switch.json'), '{}');
    const result = await auditBrowserLegacyState(root, { BROWSER_TYPE: 'custom-browser' });
    assert.deepEqual(result.legacyDrivers, ['custom-browser']);
    assert.ok(result.findings.includes('V1_MANIFESTS_REQUIRE_MIGRATION'));
    assert.ok(result.findings.includes('DIRECT_SWITCH_JOURNAL_REQUIRES_REVIEW'));
    assert.ok(result.findings.includes('NON_BUILT_IN_ENV_SELECTION_REQUIRES_REVIEW'));
    assert.equal(fs.readFileSync(file, 'utf8'), bytes);
  }));
  it('reports malformed metadata and workspace state rather than assuming a clean deployment', () => withRoot(async root => {
    const store = path.join(root, 'store');
    fs.mkdirSync(path.join(store, 'jobs'), { recursive: true });
    fs.writeFileSync(path.join(store, 'jobs', 'pending.json'), '{}');
    fs.writeFileSync(path.join(store, 'active.json'), 'invalid');
    const result = await auditBrowserLegacyState(root, { BROWSER_PLUGIN_STORE_ROOT: store });
    assert.ok(result.findings.includes('ACTIVE_PACKAGE_POINTER_UNREADABLE'));
    assert.ok(result.findings.includes('PACKAGE_WORKSPACE_REQUIRES_REVIEW'));
    assert.equal(result.retirementAuthorized, false);
  }));
});
