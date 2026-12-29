// The agent host's one way out to the internet. Which proxy a request takes is decided here: an
// agent's own setting, the custom proxy from Settings › Advanced, the proxy variables of the
// environment, and then the system's proxy. The programs the host starts get the same decision in
// their variables, from EnvironmentService with system-proxy-env.ts. In tools/lint
// `kettu/one-way-out` refuses host code that opens a connection past this file, and
// `kettu/child-env` a program started without that environment.

import type http from 'node:http'
import type { MarketServer } from '@shared/marketplace'
import type { Platform } from '@shared/platform'
import type { ProviderEndpoints } from '@shared/providers'
import type { AgentId } from '@shared/thread'
import type { Env } from './find-command'
import type { HostOptions } from './host/options'
import { isLoopback, proxyFetch, type Fetch, type ProxyFetchOptions } from './proxy-fetch'
import {
  createProxyAgent,
  readOsProxyBypass,
  readOsProxyIsPac,
  resolveProxyForUrl,
  type ResolvedProxy,
  type SystemProxyResolver,
} from './proxy-resolve'
import type { EnvironmentService } from './shell-env'
import { SystemProxyEnv, type SystemBypassReader } from './system-proxy-env'

export type { Fetch } from './proxy-fetch'

export interface HostNetworkDeps {
  env: Pick<
    EnvironmentService,
    'ownEnv' | 'toolEnv' | 'ready' | 'followsSystemProxy' | 'followSystem'
  >
  platform: Platform
  /** Asks for the system's proxy for an address; absent where none can be asked. */
  resolveSystemProxy?: SystemProxyResolver
  /** What the system's proxy goes around, for the programs the host starts. */
  systemBypass?: SystemBypassReader
  /** Whether the OS system proxy uses PAC/WPAD, so child CLIs are not given a flattened global proxy. */
  systemIsPac?: () => Promise<boolean>
  /** Addresses of the services agents are handed; the local ones are reached without a proxy. */
  services?: () => readonly string[]
}

/** What a transport of its own, such as a plugin's, needs to take the same way out. */
export interface NetworkRoute {
  env: () => Env
  platform: Platform
  resolveSystemProxy: SystemProxyResolver
}

export class HostNetwork {
  /** Requests of the host itself. */
  readonly fetch: Fetch

  constructor(private readonly deps: HostNetworkDeps) {
    this.fetch = this.fetchFor()
    const { env, platform, resolveSystemProxy, systemBypass, systemIsPac, services } = deps
    if (!resolveSystemProxy) return
    env.followSystem(
      new SystemProxyEnv({
        platform,
        resolve: resolveSystemProxy,
        env: () => env.ownEnv(),
        ...(systemBypass ? { bypass: systemBypass } : {}),
        ...(systemIsPac ? { isPac: systemIsPac } : {}),
        ...(services ? { services } : {}),
      }),
    )
  }

  /** The way out as it is at each request; an agent's own proxy applies when it is named. */
  route(agentId?: AgentId): NetworkRoute {
    const { env, platform } = this.deps
    return {
      env: () => env.ownEnv(agentId),
      platform,
      resolveSystemProxy: (url) => this.systemProxy(url, agentId),
    }
  }

  fetchFor(agentId?: AgentId): Fetch {
    const { env, platform, resolveSystemProxy } = this.route(agentId)
    return proxyFetch(env, platform, { resolveSystemProxy })
  }

  proxyFor(url: URL, agentId?: AgentId): Promise<ResolvedProxy> {
    const { env, platform, resolveSystemProxy } = this.route(agentId)
    return resolveProxyForUrl(url, env(), platform, resolveSystemProxy)
  }

  /** The agent a WebSocket goes through, for the caller to destroy; null for a direct one. */
  async socketAgent(url: URL): Promise<http.Agent | null> {
    const proxy = await this.proxyFor(new URL(url.href.replace(/^ws/i, 'http')))
    return proxy.url ? createProxyAgent(proxy.url, url.protocol === 'wss:') : null
  }

  /** The environment of a program that installs or updates an agent. */
  async toolEnv(agentId?: AgentId): Promise<Env> {
    await this.deps.env.ready()
    return this.deps.env.toolEnv(agentId)
  }

  /** The system's proxy, unless the setting names another or none at all. */
  async systemProxy(url: string, agentId?: AgentId): Promise<string | null> {
    if (!this.deps.resolveSystemProxy || !this.deps.env.followsSystemProxy(agentId)) return null
    return this.deps.resolveSystemProxy(url)
  }
}

/**
 * What a host's programs go around the system's proxy for: the system's own list, read here since
 * it is this computer's, and the services this host hands to its agents.
 */
export function systemProxySources(
  options: Pick<
    HostOptions,
    'platform' | 'canResolveSystemProxy' | 'systemProxyBypass' | 'systemProxyIsPac'
  >,
  providers: () => readonly { endpoints: ProviderEndpoints }[],
  servers: () => readonly MarketServer[],
): Pick<HostNetworkDeps, 'systemBypass' | 'systemIsPac' | 'services'> {
  const systemBypass =
    options.systemProxyBypass ??
    (options.canResolveSystemProxy ? () => readOsProxyBypass(options.platform) : undefined)
  const systemIsPac =
    options.systemProxyIsPac ??
    (options.canResolveSystemProxy &&
    (options.platform === 'darwin' || options.platform === 'win32')
      ? () => readOsProxyIsPac(options.platform)
      : undefined)
  return {
    ...(systemBypass ? { systemBypass } : {}),
    ...(systemIsPac ? { systemIsPac } : {}),
    services: () => [
      ...providers().flatMap(({ endpoints }) => Object.values(endpoints)),
      ...servers().flatMap(({ spec }) => (spec.type === 'http' ? [spec.url] : [])),
    ],
  }
}

/** The running host's; a process runs one. */
let installed: HostNetwork | null = null

/** Makes a host's network the one `hostFetch` and `fetchThrough` use, until the answer is called. */
export function installNetwork(network: HostNetwork): () => void {
  installed = network
  return () => {
    if (installed === network) installed = null
  }
}

/**
 * A fetch for code that holds an environment and no `HostNetwork`: through the proxy that
 * environment names, else the system's as the running host's settings have it.
 */
export function fetchThrough(
  env: () => Env | undefined,
  platform?: Platform,
  options: ProxyFetchOptions = {},
): Fetch {
  return proxyFetch(env, platform, {
    resolveSystemProxy: async (url) => installed?.systemProxy(url) ?? null,
    ...options,
  })
}

/** What a request goes through when its caller was handed no fetch. */
export const hostFetch: Fetch = ((input: Parameters<Fetch>[0], init?: RequestInit) =>
  (installed?.fetch ?? globalThis.fetch)(input, init)) as Fetch

/** A request to a server on this computer, which no proxy is asked for. */
export const loopbackFetch: Fetch = (async (input: Parameters<Fetch>[0], init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  if (!isLoopback(url.hostname)) throw new TypeError(`${url.host} is not on this computer`)
  return globalThis.fetch(input, init)
}) as Fetch
