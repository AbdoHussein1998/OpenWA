import { assertLocalBrowserCdpEndpoint } from '../browser-cdp-endpoint-policy';
import { BrowserProbeCdpClient, type BrowserProbeConnection } from './browser-probe-cdp-client';
import { BrowserNativeOwnershipError } from './browser-linux-process-inspector';

/** Internal CDP protocol smoke probe. It must not receive user-managed URLs. */
export interface BrowserCdpProbeReport {
  readonly browserVersion: string;
  readonly targetCreated: boolean;
  readonly pageEvaluation: boolean;
  readonly navigation: boolean;
  readonly targetClosed: boolean;
}

/** Uses a bounded probe-only client. The trusted caller must independently
 * establish native scope/transport ownership. Until the client is constructed,
 * the caller owns cleanup; afterwards this probe consumes/closes the transport.
 * Protocol success is not sandbox, network or WhatsApp readiness evidence. */
export async function probeOwnedCdpProtocol(
  endpoint: BrowserProbeConnection, timeoutMs = 8_000, assertOwned?: () => Promise<void>,
): Promise<BrowserCdpProbeReport> {
  if (typeof endpoint === 'string') assertLocalBrowserCdpEndpoint(endpoint);
  else if (!assertOwned) throw new BrowserNativeOwnershipError('CDP_PROBE_OWNERSHIP_CHECK_REQUIRED');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 500 || timeoutMs > 20_000)
    throw new BrowserNativeOwnershipError('CDP_PROBE_TIMEOUT_INVALID');
  await assertOwned?.();
  const client = new BrowserProbeCdpClient(endpoint, timeoutMs);
  try {
    await client.connect();
    await assertOwned?.();
    const version = await client.execute('Browser.getVersion');
    const target = await client.execute('Target.createTarget', { url: 'about:blank' });
    if (typeof target.targetId !== 'string' || !target.targetId)
      throw new BrowserNativeOwnershipError('CDP_TARGET_CREATE_FAILED');
    let targetClosed = false;
    try {
      const attached = await client.execute('Target.attachToTarget', { targetId: target.targetId, flatten: true });
      if (typeof attached.sessionId !== 'string' || !attached.sessionId)
        throw new BrowserNativeOwnershipError('CDP_ATTACH_FAILED');
      const answer = await client.execute('Runtime.evaluate', { expression: '1 + 1', returnByValue: true }, attached.sessionId);
      if ((answer.result as Record<string, unknown> | undefined)?.value !== 2 || answer.exceptionDetails)
        throw new BrowserNativeOwnershipError('CDP_EVALUATE_FAILED');
      const navigated = await client.execute('Page.navigate', { url: 'about:blank' }, attached.sessionId);
      if (navigated.errorText) throw new BrowserNativeOwnershipError('CDP_NAVIGATION_FAILED');
    } finally {
      const closed = await client.execute('Target.closeTarget', { targetId: target.targetId });
      targetClosed = closed.success === true;
    }
    if (!targetClosed) throw new BrowserNativeOwnershipError('CDP_TARGET_CLOSE_FAILED');
    await assertOwned?.();
    return { browserVersion: typeof version.product === 'string' ? version.product.slice(0, 120) : 'unknown',
      targetCreated: true, pageEvaluation: true, navigation: true, targetClosed };
  } finally { client.close(); }
}
