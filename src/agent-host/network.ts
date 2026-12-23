// The agent host's one way out to the internet. Which proxy a request takes is decided here: an
// agent's own setting, the custom proxy from Settings › Advanced, the proxy variables of the
// environment, and then the system's proxy. The programs that install and update command line
// tools get the same decision in their variables. `kettu/one-way-out` in tools/lint refuses host
// code that opens a connection past it.

import { readFile } from 'node:fs/promises'
import type http from 'node:http'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { AgentId } from '@shared/thread'
import { getEnv, type Env } from './find-command'
import { isLoopback, proxyFetch, type Fetch, type ProxyFetchOptions } from './proxy-fetch'
import {
  createProxyAgent,
  resolveProxyForUrl,
  type ResolvedProxy,
  type SystemProxyResolver,
} from './proxy-resolve'
import { mergeLoopbackNoProxy, type EnvironmentService } from './shell-env'

export type { Fetch } from './proxy-fetch'

export interface HostNetworkDeps {
  env: Pick<EnvironmentService, 'agentEnv' | 'toolEnv' | 'followsSystemProxy'>
  platform: Platform
  /** Asks for the system's proxy for an address; absent where none can be asked. */
  resolveSystemProxy?: SystemProxyResolver
}

/** What a transport of its own, such as a plugin's, needs to take the same way out. */
export interface NetworkRoute {
  env: () => Env
  platform: Platform
  resolveSystemProxy: SystemProxyResolver
}

/** Where the installers of command line tools download from, to ask the system's proxy about. */
const TOOL_HOSTS = [
  'https://registry.npmjs.org/',
  'https://github.com/',
  'https://chatgpt.com/',
  'https://claude.ai/',
]
const PLAIN_HOST = 'http://example.com/'

export class HostNetwork {
  /** Requests of the host itself. */
  readonly fetch: Fetch

  constructor(private readonly deps: HostNetworkDeps) {
    this.fetch = this.fetchFor()
  }

  /** The way out as it is at each request; an agent's own proxy applies when it is named. */
  route(agentId?: AgentId): NetworkRoute {
    const { env, platform } = this.deps
    return {
      env: () => env.agentEnv(agentId),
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

  /**
   * The environment of a program that installs or updates an agent. Such programs read only the
   * proxy variables, so the system's proxy is put into the ones nothing else set, and the hosts it
   * is not used for, such as a company's own registry, go into NO_PROXY.
   */
  async toolEnv(agentId?: AgentId): Promise<Env> {
    const { platform } = this.deps
    const env = this.deps.env.toolEnv(agentId)
    if (!this.deps.resolveSystemProxy || !this.deps.env.followsSystemProxy(agentId)) return env
    const ask = async (address: string): Promise<{ host: string; proxy: ResolvedProxy }> => {
      const url = new URL(address)
      const proxy = await resolveProxyForUrl(url, env, platform, (href) =>
        this.systemProxy(href, agentId),
      )
      return { host: url.hostname.replace(/^\[|\]$/g, ''), proxy }
    }
    const [plain, ...secure] = await Promise.all(
      [PLAIN_HOST, ...(await registries(env, platform)), ...TOOL_HOSTS].map(ask),
    )
    const system = secure.find(({ proxy }) => proxy.source === 'system')?.proxy.url
    const found: [string, string][] = []
    if (plain!.proxy.source === 'system') found.push(['HTTP_PROXY', plain!.proxy.url!])
    if (system) found.push(['HTTPS_PROXY', system])
    if (found.length === 0) return env
    if (/^socks/i.test(system ?? '')) found.push(['ALL_PROXY', system!])
    const direct = secure.filter(({ proxy }) => !proxy.url).map(({ host }) => host)
    const kept = ['NO_PROXY', 'no_proxy'].map((name) => getEnv(env, name, platform) ?? '')
    found.push(['NO_PROXY', mergeLoopbackNoProxy(kept, direct)])
    const out = { ...env }
    for (const [name, value] of found) {
      out[name] = value
      if (platform !== 'win32') out[name.toLowerCase()] = value
    }
    return out
  }

  /** The system's proxy, unless the setting names another or none at all. */
  async systemProxy(url: string, agentId?: AgentId): Promise<string | null> {
    if (!this.deps.resolveSystemProxy || !this.deps.env.followsSystemProxy(agentId)) return null
    return this.deps.resolveSystemProxy(url)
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

/** The https registries npm is told to use, by its variable or the user's own .npmrc. */
async function registries(env: Env, platform: Platform): Promise<string[]> {
  const home = getEnv(env, platform === 'win32' ? 'USERPROFILE' : 'HOME', platform)
  const file = home ? await readFile(path.join(home, '.npmrc'), 'utf8').catch(() => '') : ''
  const named = [...file.matchAll(/^\s*(?:@[^:\s]+:)?registry\s*=\s*["']?([^\s"']+)/gm)]
  const values = [getEnv(env, 'npm_config_registry', platform), ...named.map((match) => match[1])]
  const urls = values.map((value) => (value ? URL.parse(value) : null))
  return urls.flatMap((url) =>
    url?.protocol === 'https:' && !isLoopback(url.hostname) ? [`${url.origin}/`] : [],
  )
}
