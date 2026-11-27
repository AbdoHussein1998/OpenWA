import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { FilesystemBrowserPackageStore } from './browser-package-store';
import { resolveBrowserProfileNamespace } from '../browser-profile-namespace';

describe('backend-fenced signed package removal', () => {
  it('refuses active profile leases and preserves durable authentication profiles', async () => {
    if (process.platform !== 'linux') return; // Physical GC requires certified Linux maintenance.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-remove-'));
    const profileRoot = path.join(root, 'profiles');
    try {
      const store = new FilesystemBrowserPackageStore({root: path.join(root, 'packages')});
      const ref = (await store.reserveInstall({ providerId:'removed-browser',version:'1.0.0',
        artifactSha256:'a'.repeat(64),runtimeKind:'managed-cdp',profileKind:'isolated-volume' })).reference;
      await store.advanceInstall(ref, 'validated');
      await store.advanceInstall(ref, 'staged');
      const artifact = store.paths.artifact(ref.providerId, ref.version);
      fs.mkdirSync(artifact, { recursive: true });
      fs.writeFileSync(path.join(artifact, 'sample'), 'binary');
      await store.commitInstalled(ref, {verifiedArtifactSha256:ref.artifactSha256,installDirectory:artifact});
      await store.disableVersion(ref);
      await store.requestRemoval(ref);
      const ns = resolveBrowserProfileNamespace(profileRoot,ref);
      const leaseRoot = path.join(ns.root,'.openwa-v2-profile-leases');
      fs.mkdirSync(path.join(leaseRoot,'unfinished'), {recursive:true});
      let checked = false;
      await assert.rejects(store.finalizeRemoval(ref, async () => { checked = true; }, profileRoot),
        (error: any) => error.code === 'PACKAGE_IN_USE');
      assert.equal(checked,false);
      assert.ok(fs.existsSync(artifact));
      fs.rmdirSync(path.join(leaseRoot,'unfinished'));
      fs.writeFileSync(path.join(ns.root,'retained-profile-note'), 'persist');
      await assert.rejects(store.finalizeRemoval(ref, async () => { throw new Error('process absence not proven'); }, profileRoot), /process absence not proven/);
      assert.ok(fs.existsSync(artifact));
      // A lease appearing while the process proof is awaited must block deletion.
      await assert.rejects(store.finalizeRemoval(ref, async () => {
        fs.mkdirSync(path.join(leaseRoot, 'late'));
      }, profileRoot), (error: any) => error.code === 'PACKAGE_IN_USE');
      fs.rmdirSync(path.join(leaseRoot, 'late'));
      const hardlink = path.join(artifact, 'hardlink');
      fs.linkSync(path.join(ns.root,'retained-profile-note'), hardlink);
      await assert.rejects(store.finalizeRemoval(ref, async () => {}, profileRoot), (error: any) => error.code === 'STORAGE_UNSAFE');
      fs.unlinkSync(hardlink);
      const link = path.join(artifact, 'symlink');
      fs.symlinkSync(ns.root, link, 'dir');
      await assert.rejects(store.finalizeRemoval(ref, async () => {}, profileRoot), (error: any) => error.code === 'STORAGE_UNSAFE');
      fs.unlinkSync(link);
      await assert.rejects(store.finalizeRemoval(ref, async () => {}, artifact), (error: any) => error.code === 'STORAGE_UNSAFE');
      assert.equal((await store.get(ref.providerId,ref.version))?.state, 'removal-pending');
      await store.finalizeRemoval(ref, async () => { checked = true; }, profileRoot);
      assert.equal(checked,true);
      assert.equal(await store.get(ref.providerId,ref.version),null);
      assert.equal(fs.existsSync(artifact),false);
      assert.equal(fs.readFileSync(path.join(ns.root,'retained-profile-note'),'utf8'),'persist');
      // Simulate a crash after byte removal but before metadata removal. An
      // explicit retry still requires fresh process evidence and removes metadata only.
      const retryRef = (await store.reserveInstall({ providerId:'removed-browser',version:'1.1.0',
        artifactSha256:'b'.repeat(64),runtimeKind:'managed-cdp',profileKind:'isolated-volume' })).reference;
      await store.markFailed(retryRef, 'INSTALL_FAILED');
      await store.requestRemoval(retryRef);
      let proofCalls = 0;
      await store.finalizeRemoval(retryRef, async () => { proofCalls++; }, profileRoot);
      assert.equal(proofCalls, 1);
      assert.equal(await store.get(retryRef.providerId,retryRef.version),null);

    } finally { fs.rmSync(root,{recursive:true,force:true}); }
  });
});
