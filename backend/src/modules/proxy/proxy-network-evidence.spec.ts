import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync, symlinkSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { currentEvidence, evidenceRouteIdentity, evidenceRuntimeIdentity, parseNetworkEvidenceSettings, readNetworkEvidence, verifyNetworkEvidence } from './proxy-network-evidence';
import type { ProxyNetworkConfig } from '../../engine/network/effective-network-config';

const hash = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const now = 1800000000000;
const deployment = 'a'.repeat(64);
const runtime = 'b'.repeat(64);
const observer = 'd'.repeat(64);
const network: ProxyNetworkConfig = { mode: 'proxy', protocol: 'http', host: '8.8.8.8', port: 8080 };
const route = evidenceRouteIdentity(network)!;
const key = generateKeyPairSync('ed25519'); // Test-only signer. Never a deployment trust root.
const checks = {websocket:true,mediaUpload:true,mediaDownload:true,mediaRetry:true,auxiliaryRequests:true,proxyUnavailable:true,
  authenticationFailure:true,directEgressBlocked:true,directControl:true,reconnect:true,restart:true,reassignment:true,webRtcPolicy:true};
const report = () => ({schemaVersion:3,verifierVersion:'alhakim-network-v3',deploymentSha256:deployment,runtimeSha256:runtime,
  observerSha256:observer, entries:[{routeSha256:route,checkedAtMs:now-100,expiresAtMs:now+100,checks:{...checks},
    get observationsSha256(){return hash(Buffer.from(JSON.stringify(this.observations)));}, observations:{proxyConnections:4,proxiedOriginRequests:8,directOriginRequests:0,
      unexpectedDnsRequests:0,unexpectedIpv6Requests:0,unexpectedUdpRequests:0,droppedPackets:0}}]});
const envelope = (value: unknown, signer = key.privateKey) => {
  const payload=Buffer.from(JSON.stringify(value));
  return Buffer.from(JSON.stringify({payload:payload.toString('base64'),signature:sign(null,payload,signer).toString('base64')}));
};
const settings = (bytes: Buffer, file = '/unused') => parseNetworkEvidenceSettings({
  PROXY_NETWORK_EVIDENCE_FILE:file,PROXY_NETWORK_EVIDENCE_SHA256:hash(bytes),PROXY_NETWORK_DEPLOYMENT_SHA256:deployment,
  PROXY_NETWORK_OBSERVER_SHA256:observer,
  PROXY_NETWORK_EVIDENCE_PUBLIC_KEY:key.publicKey.export({format:'der',type:'spki'}).toString('base64'),
});

describe('signed network evidence (fixture, not engine certification)', () => {
  it('matches only exact endpoint, protocol and auth kind and rejects expiry', () => {
    const bytes=envelope(report()); const snapshot=verifyNetworkEvidence(bytes,settings(bytes),runtime);
    expect(currentEvidence(snapshot,route,now)).toBeDefined();
    expect(currentEvidence(snapshot,route,now+100)).toBeUndefined();
    expect(currentEvidence(snapshot,route,now-101)).toBeUndefined();
    expect(currentEvidence(snapshot,evidenceRouteIdentity({...network,port:8081}),now)).toBeUndefined();
    expect(currentEvidence(snapshot,evidenceRouteIdentity({...network,authentication:{username:'u',password:'p'}}),now)).toBeUndefined();
  });
  it('rejects tampering, wrong signer and a different deployment or runtime', () => {
    const bytes=envelope(report());
    expect(() => verifyNetworkEvidence(bytes,settings(bytes),'c'.repeat(64))).toThrow('PROXY_NETWORK_EVIDENCE_INVALID');
    expect(() => verifyNetworkEvidence(bytes,{...settings(bytes),deploymentSha256:'c'.repeat(64)},runtime)).toThrow();
    expect(() => verifyNetworkEvidence(bytes,{...settings(bytes),observerSha256:'c'.repeat(64)},runtime)).toThrow();
    const wrong=envelope(report(),generateKeyPairSync('ed25519').privateKey);
    expect(() => verifyNetworkEvidence(wrong,settings(wrong),runtime)).toThrow();
    expect(() => verifyNetworkEvidence(wrong,settings(bytes),runtime)).toThrow();
  });
  it('rejects missing canaries and duplicate route entries', () => {
    const missing=report();missing.entries[0].checks.mediaDownload=false;
    const duplicate=report();duplicate.entries.push(duplicate.entries[0]);
    for(const value of [missing,duplicate]) { const bytes=envelope(value);expect(() => verifyNetworkEvidence(bytes,settings(bytes),runtime)).toThrow(); }
  });
  it('requires independent observations with positive proxy traffic and zero unexpected egress', () => {
    for (const change of [{proxyConnections:0},{proxiedOriginRequests:0},{directOriginRequests:1},
      {unexpectedDnsRequests:1},{unexpectedIpv6Requests:1},{unexpectedUdpRequests:1},{droppedPackets:1}]) {
      const value=report();
      Object.assign(value.entries[0].observations, change);
      const bytes=envelope(value);
      expect(() => verifyNetworkEvidence(bytes,settings(bytes),runtime)).toThrow('PROXY_NETWORK_EVIDENCE_INVALID');
    }
    const old=envelope({...report(),schemaVersion:1,verifierVersion:'alhakim-network-v1'});
    expect(() => verifyNetworkEvidence(old,settings(old),runtime)).toThrow('PROXY_NETWORK_EVIDENCE_INVALID');
  });
  it('does not authorize DNS/private endpoints or include credential values in identity', () => {
    for(const host of ['proxy.example','127.0.0.1','169.254.169.254','10.0.0.1','[::1]']) expect(evidenceRouteIdentity({...network,host})).toBeUndefined();
    const auth = (password:string) => evidenceRouteIdentity({...network,authentication:{username:'u',password}});
    expect(auth('one')).toBe(auth('two'));
    expect(auth('one')).not.toBe(route);
    expect(evidenceRouteIdentity({...network,protocol:'socks5'})).toBeUndefined();
    expect(evidenceRuntimeIdentity({engine:'whatsapp-web.js',runtimeKind:'chromium-direct',key:'{}'},deployment)).toBeUndefined();
  });
  (process.platform === 'linux' ? it : it.skip)('rejects removed, writable, symlinked and replaced evidence files', () => {
    const root=mkdtempSync(join(tmpdir(),'proxy-network-evidence-'));
    try {
      const file=join(root,'evidence.json'), bytes=envelope(report());writeFileSync(file,bytes,{mode:0o600});
      expect(readNetworkEvidence(settings(bytes,file),runtime).entries.size).toBe(1);
      chmodSync(file,0o666);expect(() => readNetworkEvidence(settings(bytes,file),runtime)).toThrow();chmodSync(file,0o600);
      const link=join(root,'link');symlinkSync(file,link);expect(() => readNetworkEvidence(settings(bytes,link),runtime)).toThrow();
      writeFileSync(file,envelope({...report(),runtimeSha256:'c'.repeat(64)}));expect(() => readNetworkEvidence(settings(bytes,file),runtime)).toThrow();
      rmSync(file);expect(() => readNetworkEvidence(settings(bytes,file),runtime)).toThrow();
    } finally {rmSync(root,{recursive:true,force:true});}
  });
});
