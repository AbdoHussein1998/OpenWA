// Offline only. No API endpoint, live credentials, private key output or default pass values.
const { createHash, createPrivateKey, createPublicKey, sign } = require('node:crypto');
const { readFileSync, writeFileSync } = require('node:fs');
const { VERIFIER, currentEvidence, verifyNetworkEvidence } = require('../dist/modules/proxy/proxy-network-evidence');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

function produce(input, privateKey, now = Date.now()) {
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('Expected Ed25519');
  const { deploymentSha256, observerSha256, runtimeSha256, entries } = input;
  const report = {
    schemaVersion: 3, verifierVersion: VERIFIER, deploymentSha256, observerSha256, runtimeSha256,
    entries: entries.map(({ routeSha256, checkedAtMs, expiresAtMs, checks, observations }) => ({
      routeSha256, checkedAtMs, expiresAtMs, checks, observations,
      observationsSha256: sha(JSON.stringify(observations)),
    })),
  };
  const payload = Buffer.from(JSON.stringify(report));
  const bytes = Buffer.from(JSON.stringify({
    payload: payload.toString('base64'), signature: sign(null, payload, privateKey).toString('base64'),
  }));
  const settings = { publicKey: createPublicKey(privateKey), deploymentSha256, observerSha256, fileSha256: sha(bytes) };
  if (![deploymentSha256, observerSha256].every(v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)))
    throw new Error('Invalid pins');
  const verified = verifyNetworkEvidence(bytes, settings, runtimeSha256);
  for (const route of verified.entries.keys())
    if (!currentEvidence(verified, route, now)) throw new Error('Inactive report');
  return bytes;
}

module.exports = { produce };
if (require.main === module) {
  try {
    const [source, key, output] = process.argv.slice(2);
    const bytes = produce(JSON.parse(readFileSync(source, 'utf8')), createPrivateKey(readFileSync(key)));
    writeFileSync(output, bytes, { flag: 'wx', mode: 0o600 });
    console.log('PROXY_NETWORK_EVIDENCE_SHA256=' + sha(bytes));
  } catch {
    console.error('No evidence issued. Check observer input, validity, signing key and output path.');
    process.exitCode = 1;
  }
}
