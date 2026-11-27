import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { ProxyAuthentication } from '../../engine/network/effective-network-config';
import { ProxyPolicyError } from './proxy-configuration.policy';

export interface ProxyKeyring { active: string; keys: ReadonlyMap<string, Buffer>; }
export function parseProxyKeyring(active: unknown, raw: unknown): ProxyKeyring {
  try {
    if (typeof active !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(active) || typeof raw !== 'string' || raw.length > 8192) throw new Error();
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    const keys = new Map<string, Buffer>();
    for (const [id, value] of Object.entries(parsed)) {
      if (!/^[A-Za-z0-9_-]{1,32}$/.test(id) || typeof value !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(value)) throw new Error();
      const key = Buffer.from(value,'base64');
      if (key.length !== 32 || key.toString('base64') !== value) throw new Error();
      keys.set(id,key);
    }
    if (!keys.has(active)) throw new Error();
    return { active, keys };
  } catch { throw new ProxyPolicyError('PROXY_SECRET_UNAVAILABLE'); }
}
const aad = (id: string, kid: string) => Buffer.from(`alhakim:proxy:v1:${id}:${kid}`);
export function encryptProxySecret(ring: ProxyKeyring, id: string, auth: ProxyAuthentication): string {
  try {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm',ring.keys.get(ring.active)!,nonce);
    cipher.setAAD(aad(id,ring.active));
    const payload = Buffer.from(JSON.stringify({ username: auth.username, password: auth.password }));
    try {
      const ciphertext = Buffer.concat([cipher.update(payload),cipher.final()]);
      return ['v1',ring.active,nonce.toString('base64url'),cipher.getAuthTag().toString('base64url'),ciphertext.toString('base64url')].join('.');
    } finally { payload.fill(0); }
  } catch { throw new ProxyPolicyError('PROXY_SECRET_UNAVAILABLE'); }
}
export function decryptProxySecret(ring: ProxyKeyring, id: string, envelope: string): ProxyAuthentication {
  try {
    if (typeof envelope !== 'string' || envelope.length > 16384) throw new Error();
    const parts = envelope.split('.');
    if (parts.length !== 5 || parts[0] !== 'v1') throw new Error();
    const [,kid,n,t,c] = parts;
    const key = ring.keys.get(kid);
    const decode = (v: string) => { const b = Buffer.from(v,'base64url'); if (b.toString('base64url') !== v) throw new Error(); return b; };
    const nonce = decode(n), tag = decode(t), ciphertext = decode(c);
    if (!key || nonce.length !== 12 || tag.length !== 16 || !ciphertext.length) throw new Error();
    const decipher = createDecipheriv('aes-256-gcm',key,nonce); decipher.setAAD(aad(id,kid)); decipher.setAuthTag(tag);
    const chunk = decipher.update(ciphertext); let last: Buffer | undefined; let payload: Buffer | undefined;
    try {
      last = decipher.final(); payload = Buffer.concat([chunk,last]);
      const auth = JSON.parse(payload.toString('utf8')) as ProxyAuthentication;
      if (!auth || typeof auth.username !== 'string' || typeof auth.password !== 'string') throw new Error();
      return Object.freeze({ username: auth.username, password: auth.password });
    } finally { chunk.fill(0); last?.fill(0); payload?.fill(0); }
  } catch { throw new ProxyPolicyError('PROXY_SECRET_UNAVAILABLE'); }
}
@Injectable()
export class ProxySecretService {
  constructor(private readonly config: ConfigService) {}
  private ring(): ProxyKeyring { return parseProxyKeyring(this.config.get('PROXY_SECRET_ACTIVE_KEY_ID'),this.config.get('PROXY_SECRET_KEYS_JSON')); }
  encrypt(id: string, auth: ProxyAuthentication): string { return encryptProxySecret(this.ring(),id,auth); }
  decrypt(id: string, envelope: string): ProxyAuthentication { return decryptProxySecret(this.ring(),id,envelope); }
  /** Caller must CAS the old envelope under the shared lock. No route version change. */
  reencrypt(id: string, envelope: string): string { const ring = this.ring(); return encryptProxySecret(ring,id,decryptProxySecret(ring,id,envelope)); }
}
