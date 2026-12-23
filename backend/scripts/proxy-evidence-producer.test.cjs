// Run after npm run build. No deployment keys, sessions or network access.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, generateKeyPairSync } = require('node:crypto');
const { chmodSync, mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { produce } = require('./proxy-evidence-producer.cjs');
const { evidenceRuntimeIdentity, currentEvidence, verifyNetworkEvidence } = require('../dist/modules/proxy/proxy-network-evidence');
const deploymentSha256 = 'a'.repeat(64);
const observerSha256 = 'b'.repeat(64);
const routeSha256 = 'c'.repeat(64);
const now = Date.now();
const { publicKey, privateKey } = generateKeyPairSync('ed25519');

function roundTrip(runtimeSha256) {
  assert.ok(runtimeSha256);
  const entry = {
    routeSha256, checkedAtMs: now - 1000, expiresAtMs: now + 60000,
    checks: {
      websocket:true, mediaUpload:true, mediaDownload:true, mediaRetry:true, auxiliaryRequests:true,
      proxyUnavailable:true, authenticationFailure:true, directEgressBlocked:true, directControl:true,
      reconnect:true, restart:true, reassignment:true, webRtcPolicy:true,
    },
    observations: {
      proxyConnections:4, proxiedOriginRequests:8, directOriginRequests:0, unexpectedDnsRequests:0,
      unexpectedIpv6Requests:0, unexpectedUdpRequests:0, droppedPackets:0,
    },
  };
  const input = { runtimeSha256, deploymentSha256, observerSha256, entries:[entry] };
  const bytes = produce(input, privateKey, now);
  const settings = { deploymentSha256, observerSha256, publicKey,
    fileSha256:createHash('sha256').update(bytes).digest('hex') };
  const snapshot = verifyNetworkEvidence(bytes, settings, runtimeSha256);
  assert.ok(currentEvidence(snapshot, routeSha256, now));
  assert.equal(currentEvidence(snapshot, routeSha256, entry.expiresAtMs), undefined);
  assert.throws(() => produce(input, privateKey, entry.expiresAtMs));
  assert.throws(() => verifyNetworkEvidence(bytes, {...settings,fileSha256:'0'.repeat(64)}, runtimeSha256));
  entry.checks.webRtcPolicy = false;
  assert.throws(() => produce(input, privateKey, now));
  entry.checks.webRtcPolicy = true;
  entry.observations.unexpectedUdpRequests++;
  assert.throws(() => produce(input, privateKey, now));
}

test('Baileys offline evidence issuance and refusal', () => {
  roundTrip(evidenceRuntimeIdentity({engine:'baileys',runtimeKind:null,
    key:JSON.stringify({name:'@whiskeysockets/baileys',version:'7.0.0-rc.14'})}, deploymentSha256));
});

test('browser evidence binds executable, platform, provider and launch settings', () => {
  const dir = mkdtempSync(join(tmpdir(),'browser-evidence-'));
  const path = join(dir,'fixture');
  try {
    // Synthetic header, never executed.
    writeFileSync(path,Buffer.from([127,69,76,70,1]),{mode:0o700});
    const identity = (provider, args = [], kind = 'chromium-direct', platform = process.platform) =>
      evidenceRuntimeIdentity({engine:'whatsapp-web.js',runtimeKind:kind,
        key:JSON.stringify(['built-in',provider,'1',null,1,
          {type:provider,strictExecutablePath:true,executablePath:path},null,platform,process.arch,
          {headless:true,args}])},deploymentSha256);
    const brave = identity('brave');
    const chromium = identity('chromium');
    roundTrip(brave);
    roundTrip(chromium);
    assert.notEqual(brave,chromium);
    assert.notEqual(identity('brave',['--some-option']),brave);
    assert.equal(identity('brave',[],'managed-cdp'),undefined);
    assert.equal(identity('brave',[],'chromium-direct','win32'),undefined);
    assert.equal(identity('other'),undefined);
    writeFileSync(path,Buffer.from([127,69,76,70,2]));
    assert.notEqual(identity('brave'),brave);
    chmodSync(path,0o777);
    assert.equal(identity('brave'),undefined);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
