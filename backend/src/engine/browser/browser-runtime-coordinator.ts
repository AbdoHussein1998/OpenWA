import { DIRECT_NETWORK, assertChromiumNetwork, assertDirectOnlyNetwork, proxyServer, NetworkConfigurationError, type EffectiveNetworkConfig } from '../network/effective-network-config';
import { MAX_TIMER_MS } from '../../config/configuration';
import { createBrowserLaunchArgs } from './browser-launch-args';
import { assertLocalBrowserCdpEndpoint } from './browser-cdp-endpoint-policy';
import {
  BrowserPlatformError,
  type BrowserLaunchRequest,
  type BrowserProfileAllocation,
  type BrowserRuntimeProvider,
} from './contracts';
import type { BrowserExecutableOptions } from './interfaces/browser.interface';

/**
 * The Puppeteer launch settings currently consumed by whatsapp-web.js 1.34.8.
 * Direct launches remain owned by whatsapp-web.js; the coordinator NEVER
 * launches or connects a browser, accesses a profile, or releases a lease.
 */
export interface DirectPuppeteerLaunchOptions {
  headless: boolean;
  args: string[];
  handleSIGINT: false;
  handleSIGTERM: false;
  handleSIGHUP: false;
  userDataDir: string;
  executablePath: string;
  protocolTimeout?: number;
  env?: NodeJS.ProcessEnv;
}

/** Input is produced only after the caller has acquired the session profile lease. */
export interface DirectBrowserLaunchContext {
  readonly sessionId: string;
  readonly profilePath: string;
  readonly leaseToken: string;
  readonly headless: boolean;
  readonly configuredArgs: readonly string[];
  readonly network?: EffectiveNetworkConfig;
  readonly protocolTimeoutMs?: number;
  readonly executable?: BrowserExecutableOptions;
}

export interface DirectBrowserLaunchPlan {
  readonly kind: 'chromium-direct';
  readonly executablePath: string;
  readonly puppeteer: DirectPuppeteerLaunchOptions;
}

/**
 * P5 preparation-only bridge between the P1 provider contract and the existing
 * whatsapp-web.js/Puppeteer direct launch. Managed CDP and container CDP MUST
 * remain disabled until a verified compatibility adapter is implemented.
 *
 * The lease/session ownership arguments are constructed here, never by a
 * vendor manifest. The caller retains responsibility for the pre-launch process
 * sweep, Client.initialize(), retry fencing, and verified shutdown.
 */
export class BrowserRuntimeCoordinator {
  constructor(private readonly provider: BrowserRuntimeProvider) {}

  /**
   * I5c: the verified managed-CDP path is a distinct handshake from the
   * existing direct Chromium path. It is NOT invoked by WwebjsLifecycle yet;
   * activating V2 requires a version-pinned registry + safe switch journal.
   * This method rejects an endpoint/handle that does not belong to this exact
   * session, owner token and installed package identity.
   */
  async prepareManagedLaunch(request: BrowserLaunchRequest): Promise<{
    readonly kind: 'managed-cdp';
    readonly puppeteer: { readonly browserWSEndpoint: string };
    readonly stopAndVerify: () => Promise<void>;
    readonly browserPid?: number;
  }> {
    if (request.proxy) throw new NetworkConfigurationError('PROXY_ROUTING_UNSUPPORTED');
    assertDirectOnlyNetwork(request.network ?? DIRECT_NETWORK);
    const descriptor = this.provider.descriptor;
    if (descriptor.reference.origin !== 'installed-package' ||
        descriptor.runtimeKind !== 'managed-cdp' ||
        descriptor.profileKind !== 'isolated-volume' || !request.ownerToken ||
        request.reference.origin !== 'installed-package' ||
        request.reference.providerId !== descriptor.reference.providerId ||
        request.reference.version !== descriptor.reference.version ||
        request.reference.artifactSha256 !== descriptor.reference.artifactSha256 ||
        request.profile.reference.origin !== 'installed-package' ||
        request.profile.reference.providerId !== descriptor.reference.providerId ||
        request.profile.reference.version !== descriptor.reference.version ||
        request.profile.reference.artifactSha256 !== descriptor.reference.artifactSha256 ||
        request.profile.sessionId !== request.sessionId ||
        request.profile.strategyKind !== 'isolated-volume' ||
        request.profile.persistent !== true ||
        !request.profile.storagePath) {
      throw new BrowserPlatformError('RUNTIME_UNSUPPORTED', request.sessionId);
    }
    const prepared = await this.provider.prepare(request);
    if (prepared.kind !== 'managed-cdp') {
      // A malicious/misconfigured provider might already have started a process
      // before returning an unexpected runtime kind. Never accept it as safe.
      if ('handle' in prepared && typeof prepared.handle.stopAndVerify === 'function') {
        try { await prepared.handle.stopAndVerify(); }
        catch (cleanup) { throw new AggregateError([
          new BrowserPlatformError('RUNTIME_UNSUPPORTED', request.sessionId), cleanup,
        ], 'MANAGED_CDP_STOP_UNVERIFIED'); }
      }
      throw new BrowserPlatformError('RUNTIME_UNSUPPORTED', request.sessionId);
    }
    const handle = prepared.handle;
    try {
      if (handle.reference.providerId !== descriptor.reference.providerId ||
          handle.reference.version !== descriptor.reference.version ||
          handle.reference.origin !== descriptor.reference.origin ||
          handle.reference.artifactSha256 !== descriptor.reference.artifactSha256 ||
          handle.ownership.sessionId !== request.sessionId ||
          handle.ownership.ownerToken !== request.ownerToken ||
          handle.runtimeKind !== 'managed-cdp' ||
          handle.connection.mode !== 'cdp' ||
          !handle.ownership.browserPid ||
          typeof handle.stopAndVerify !== 'function') {
        throw new BrowserPlatformError('RUNTIME_UNSUPPORTED', request.sessionId);
      }
      assertLocalBrowserCdpEndpoint(handle.connection.browserWSEndpoint);
      return Object.freeze({ kind: 'managed-cdp',
        puppeteer: Object.freeze({ browserWSEndpoint: handle.connection.browserWSEndpoint }),
        browserPid: handle.ownership.browserPid,
        stopAndVerify: () => handle.stopAndVerify!(),
      });
    } catch (error) {
      // A provider may have already started a native process. Never allow the
      // caller to release its profile lease after rejecting its handle until
      // a trusted verified-stop method proves the process is absent.
      if (typeof handle.stopAndVerify !== 'function') throw error;
      try { await handle.stopAndVerify(); }
      catch (cleanup) { throw new AggregateError([error, cleanup], 'MANAGED_CDP_STOP_UNVERIFIED'); }
      throw error;
    }
  }

  /** Fail before touching a profile if a provider cannot use the legacy path. */
  assertDirectRuntimeSupported(): void {
    // Defence in depth: standalone adapters can bypass BrowserSelectionService.
    // P7 has no trusted V2 report reader, so an installed package must never
    // reach Puppeteer, even if it advertises a direct Chromium transport.
    if (this.provider.descriptor.reference.origin === 'installed-package') {
      throw new BrowserPlatformError('BINARY_UNVERIFIED', this.provider.descriptor.reference.providerId);
    }
    if (this.provider.descriptor.runtimeKind !== 'chromium-direct' ||
        this.provider.descriptor.profileKind !== 'chromium-user-data-dir') {
      throw new BrowserPlatformError('RUNTIME_UNSUPPORTED', this.provider.descriptor.reference.providerId);
    }
  }

  async prepareDirectLaunch(input: DirectBrowserLaunchContext): Promise<DirectBrowserLaunchPlan> {
    this.assertDirectRuntimeSupported();
    const network = input.network ?? DIRECT_NETWORK;
    assertChromiumNetwork(network);
    const reference = this.provider.descriptor.reference;
    if (!input.leaseToken) {
      throw new Error('Browser profile lease missing before browser launch');
    }

    // The selected driver gets an immutable description, not ownership of the
    // filesystem or the ability to alter the existing lock/session contract.
    const profile: BrowserProfileAllocation = {
      sessionId: input.sessionId,
      reference,
      strategyKind: 'chromium-user-data-dir',
      storagePath: input.profilePath,
      persistent: true,
    };
    const request: BrowserLaunchRequest = {
      sessionId: input.sessionId,
      reference,
      ownerToken: input.leaseToken,
      profile,
      headless: input.headless,
      executable: input.executable,
      network,
    };
    const prepared = await this.provider.prepare(request);
    if (prepared.kind !== 'chromium-direct') {
      // A provider must not smuggle an independently managed browser through
      // the direct Puppeteer path (no verified CDP attach path exists yet).
      throw new BrowserPlatformError('RUNTIME_UNSUPPORTED', reference.providerId);
    }

    // Session route is host-owned. A driver may never override it. An explicit
    // network intent also rejects conflicting legacy application flags.
    const routeFlag = /^(?:--?|\/)(?:proxy-server|proxy-pac-url|proxy-auto-detect|no-proxy-server|proxy-bypass-list)(?:=|$)/i;
    // Chromium stops interpreting switches at a standalone `--`. Host route switches
    // are appended after configured args, so reject the terminator for explicit routes.
    // This is argv defense in depth, not a network isolation boundary.
    if (input.network && [...input.configuredArgs, ...prepared.vendorArgs].some(arg => arg === '--'))
      throw new NetworkConfigurationError('PROXY_ROUTING_UNSUPPORTED');
    if (prepared.vendorArgs.some(arg => routeFlag.test(arg)) ||
        (input.network && input.configuredArgs.some(arg => routeFlag.test(arg)))) {
      throw new NetworkConfigurationError('PROXY_ROUTING_UNSUPPORTED');
    }
    // An explicit direct route must not inherit a machine-level system proxy.
    // For proxied sessions, remove Chromium's implicit loopback bypass and
    // disable QUIC. These flags are defense in depth, NOT host egress proof.
    const proxyHardeningFlag = /^(?:--?|\/)(?:enable-quic|disable-quic|force-webrtc-ip-handling-policy|host-resolver-rules|host-rules|enable-background-networking)(?:=|$)/i;
    if (network.mode === 'proxy' && [...input.configuredArgs, ...prepared.vendorArgs].some(arg => proxyHardeningFlag.test(arg)))
      throw new NetworkConfigurationError('PROXY_ROUTING_UNSUPPORTED');
    const configuredArgs = network.mode === 'proxy'
      ? [...input.configuredArgs, `--proxy-server=${proxyServer(network)}`, '--proxy-bypass-list=<-loopback>',
        '--disable-quic', '--disable-background-networking', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp']
      : input.network ? [...input.configuredArgs, '--no-proxy-server'] : input.configuredArgs;
    const args = createBrowserLaunchArgs(
      input.sessionId,
      input.leaseToken,
      configuredArgs,
      prepared.vendorArgs,
    );
    // Preserve existing limits exactly: 0 and overflow must NOT reach the
    // Puppeteer protocol timer, where either value can disable the safety bound.
    const configuredTimeout = input.protocolTimeoutMs;
    const protocolTimeout =
      typeof configuredTimeout === 'number' &&
      configuredTimeout > 0 &&
      configuredTimeout <= MAX_TIMER_MS
        ? configuredTimeout
        : undefined;

    return {
      kind: 'chromium-direct',
      executablePath: prepared.executablePath,
      puppeteer: {
        headless: input.headless,
        args,
        // The application handles graceful process signals. Puppeteer's
        // signal handlers would bypass the WhatsApp drain window.
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
        userDataDir: input.profilePath,
        executablePath: prepared.executablePath,
        ...(input.network && { env: Object.fromEntries(Object.entries(process.env)
          .filter(([name]) => !/^(?:http|https|all|no|ftp)_proxy$/i.test(name))) }),
        ...(protocolTimeout !== undefined ? { protocolTimeout } : {}),
      },
    };
  }
}
