// The system's proxy as variables. The programs the host starts read nothing else, so what the
// system would use is put into the ones the user's environment leaves open, and what it goes
// around into NO_PROXY, in words all of them read: Claude Code, Codex and curl take an address
// range, npm and many Node.js programs only a whole address, and none `<local>` or `*.name`.

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { classifyHost } from '@shared/network-host'
import type { Platform } from '@shared/platform'
import { bypassEntries, isBypassRange, parseBypassSubnet } from '@shared/proxy-bypass'
import { getEnv, type Env } from './find-command'
import {
  clearOsProxyCache,
  isLoopbackHost,
  matchesNoProxy,
  parsePacProxyResult,
  type SystemProxyResolver,
} from './proxy-resolve'

/** How long a start waits for the system's proxy; it goes on without one after that. */
export const SYSTEM_PROXY_WAIT_MS = 300
/** An answer this young is used again, since one start asks for the environment several times. */
const FRESH_MS = 1_000

/** The addresses the system's proxy is asked about; a PAC file may answer each differently. */
const SECURE_HOSTS = [
  'https://api.anthropic.com/',
  'https://api.openai.com/',
  'https://registry.npmjs.org/',
  'https://github.com/',
  'https://chatgpt.com/',
  'https://claude.ai/',
]
const PLAIN_HOST = 'http://example.com/'

// Omit IPv6 CIDRs and bracketed IPv6; they break httpx 0.28+ (`localHosts()` adds concrete hosts).
const LOCAL_NO_PROXY = [
  '127.0.0.0/8',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '169.254.0.0/16',
  '.local',
]

/** Reads the entries the system's proxy settings go around. */
export type SystemBypassReader = () => Promise<readonly string[]>

export interface SystemProxyDeps {
  platform: Platform
  resolve: SystemProxyResolver
  /** Read only when there is a proxy. */
  bypass?: SystemBypassReader
  /** Whether the OS system proxy uses a PAC/WPAD script (cannot be flattened into global env vars). */
  isPac?: () => Promise<boolean>
  /** The environment without the system's proxy, for the registries npm is told to use. */
  env: () => Env
  /** Addresses of services Kettu hands to agents, of which the local ones are named one by one. */
  services?: () => readonly string[]
  waitMs?: number
  now?: () => number
}

interface SystemProxy {
  http: string | null
  https: string | null
  direct: readonly string[]
}

const isSocks = (url: string | null): boolean => url !== null && /^socks/i.test(url)

/** An entry of the system's list as NO_PROXY has it, or null for one no program could read. */
export function noProxyEntry(entry: string): string | string[] | null {
  const plain = entry
    .trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
    .replace(/\/+$/, '')
    .toLowerCase()
  if (plain === '' || plain === '*' || plain === '<local>' || plain === '<-loopback>') return null
  // `192.168.*` and macOS's `169.254/16` are ranges with their last zeros left out.
  const short = /^(\d{1,3}(?:\.\d{1,3}){0,3})(?:(\.\*)+|(\/\d{1,2}))$/.exec(plain)
  if (short) {
    const parts = short[1]!.split('.')
    const address = [...parts, '0', '0', '0'].slice(0, 4).join('.')
    return `${address}${short[3] ?? `/${parts.length * 8}`}`
  }
  const name = plain.replace(/^\*+/, '')
  if (name === '' || name === '.' || name.includes('*')) return null
  // Bracketed IPv6 and IPv6 CIDRs break standard NO_PROXY parsers such as Python httpx.
  if (isBypassRange(name))
    return parseBypassSubnet(name)?.address.includes(':') === false ? name : null
  const { bracketed, family, canonicalIp } = classifyHost(name)
  // httpx matches the mapped IPv6 literal and its embedded IPv4 address separately.
  if (bracketed && family === 4 && canonicalIp) return [name.slice(1, -1), canonicalIp]
  if (bracketed) return canonicalIp
  return /[[\]]/.test(name) ? null : name
}

const LOCAL_KINDS = new Set(['loopback', 'private-lan', 'link-local', 'cgnat', 'private-hostname'])

/** The hosts among `addresses` that are on this computer or the network around it. */
function localHosts(addresses: Iterable<string | undefined>): string[] {
  const hosts = new Set<string>()
  for (const address of addresses) {
    if (!address || !/^(?:https?|wss?):\/\//i.test(address)) continue
    const host = URL.parse(address)?.hostname.replace(/\.$/, '')
    if (host && LOCAL_KINDS.has(classifyHost(host).kind)) {
      hosts.add(host.replace(/^\[|\]$/g, ''))
    }
  }
  return [...hosts]
}

/** What the system has now, read again when a program starts and kept for the calls beside it. */
export class SystemProxyEnv {
  private current: SystemProxy | null = null
  private readAt = -Infinity
  private reading: Promise<boolean> | null = null
  private wait: Promise<boolean> | null = null
  private slow = false
  private listeners = new Set<() => void>()

  constructor(private readonly deps: SystemProxyDeps) {}

  /**
   * Reads the system's proxy unless it was just read. Never takes longer than the limit: past it
   * there is no proxy until the read ends. While reads are that slow, such as with a PAC file
   * that is far away, nobody waits for the next ones either and the last answer stays.
   * Returns `true` when this refresh observed a change in the effective system proxy.
   */
  refresh(options?: { force?: boolean }): Promise<boolean> {
    const force = options?.force === true
    if (force) {
      clearOsProxyCache()
      this.readAt = -Infinity
      if (this.reading) {
        return this.reading.then(() => this.refresh({ force: true }))
      }
    }
    const now = this.deps.now ?? Date.now
    if (!this.reading) {
      if (!force && now() - this.readAt < FRESH_MS) return Promise.resolve(false)
      this.reading = this.read()
        .catch(() => null)
        .then((found) => {
          this.reading = null
          this.readAt = now()
          return this.set(found)
        })
      const { reading } = this
      const known = this.slow && !force
      const inTime = new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          this.slow = true
          const changed = !known ? this.set(null) : false
          resolve(changed)
        }, this.deps.waitMs ?? SYSTEM_PROXY_WAIT_MS)
        void reading.then((changed) => {
          clearTimeout(timer)
          resolve(changed)
        })
      })
      const started = now()
      void reading.then(() => {
        this.slow = now() - started > (this.deps.waitMs ?? SYSTEM_PROXY_WAIT_MS)
      })
      this.wait = known ? Promise.resolve(false) : inTime
    }
    return this.wait ?? Promise.resolve(false)
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /**
   * `env` with the system's proxy in the variables it leaves open. Without `socks`, for a program
   * that ends at a SOCKS address instead of ignoring it, such a proxy is left out.
   */
  apply(env: Env, options: { socks: boolean }): Env {
    const { current } = this
    const { platform } = this.deps
    if (!current) return env
    const read = (name: string): string =>
      (getEnv(env, name, platform) || getEnv(env, name.toLowerCase(), platform) || '').trim()
    const kept = [read('NO_PROXY'), platform === 'win32' ? '' : (env.no_proxy ?? '')]
    if (read('ALL_PROXY') || kept.some((list) => bypassEntries(list).includes('*'))) return env
    const usable = (url: string | null): string | null =>
      options.socks || !isSocks(url) ? url : null
    const http = read('HTTP_PROXY') ? null : usable(current.http)
    const https = read('HTTPS_PROXY') ? null : usable(current.https)
    const found: [string, string][] = []
    if (http) found.push(['HTTP_PROXY', http])
    if (https) found.push(['HTTPS_PROXY', https])
    if (found.length === 0) return env
    if (https && isSocks(https) && !read('HTTP_PROXY')) found.push(['ALL_PROXY', https])
    const services = localHosts([...Object.values(env), ...(this.deps.services?.() ?? [])])
    const list = [
      ...kept.flatMap(bypassEntries),
      'localhost',
      '127.0.0.1',
      '::1',
      ...LOCAL_NO_PROXY,
      ...current.direct,
      ...services,
    ]
    found.push(['NO_PROXY', [...new Set(list)].join(',')])
    const out = { ...env }
    for (const [name, value] of found) {
      out[name] = value
      if (platform !== 'win32') out[name.toLowerCase()] = value
    }
    return out
  }

  private set(next: SystemProxy | null): boolean {
    if (JSON.stringify(next) === JSON.stringify(this.current)) return false
    this.current = next
    for (const listener of this.listeners) listener()
    return true
  }

  private async read(): Promise<SystemProxy | null> {
    const { platform, resolve } = this.deps
    const guardsPac = platform === 'darwin' || platform === 'win32'
    // On macOS and Windows, a PAC/WPAD system proxy (such as OpenVPN/corporate PAC) decides per
    // domain; flattening one probe's answer into global HTTP_PROXY/HTTPS_PROXY breaks domain
    // routing for CLI agents compared to native/terminal runs.
    if (guardsPac && (await this.deps.isPac?.().catch(() => false))) {
      return null
    }
    const env = this.deps.env()
    const ask = async (address: string): Promise<{ host: string; proxy: string | null }> => ({
      host: new URL(address).hostname.replace(/^\[|\]$/g, ''),
      proxy: parsePacProxyResult(await resolve(address).catch(() => null)),
    })
    const named = await registries(env, platform)
    const asked = named.filter((address) => address.startsWith('https:'))
    const [plain, ...secure] = await Promise.all([PLAIN_HOST, ...asked, ...SECURE_HOSTS].map(ask))
    const http = plain!.proxy
    const https = secure.find(({ proxy }) => proxy)?.proxy ?? null
    if (!http && !https) return null
    const bypass = await (this.deps.bypass?.().catch(() => []) ?? [])
    const around = bypass.flatMap((entry) => noProxyEntry(entry) ?? [])
    if (guardsPac) {
      // Even when OS PAC metadata is unavailable, refuse to flatten split-horizon probe results
      // (multiple proxies across hosts, or DIRECT hosts not in the static bypass list).
      const coreSecure = secure.slice(asked.length)
      const distinctHttps = new Set(coreSecure.map(({ proxy }) => proxy).filter((p) => p !== null))
      if (distinctHttps.size > 1) return null
      const bypassList = [...bypass, ...around].join(',')
      const hasUnlistedDirect =
        https !== null &&
        coreSecure.some(
          ({ host, proxy }) =>
            proxy === null && !matchesNoProxy(new URL(`https://${host}/`), bypassList),
        )
      if (hasUnlistedDirect) return null
    }
    const direct = https ? secure.filter(({ proxy }) => !proxy).map(({ host }) => host) : []
    return { http, https, direct: [...direct, ...around, ...localHosts(named)] }
  }
}

/** The registries npm is told to use, by its variable or the user's own .npmrc. */
async function registries(env: Env, platform: Platform): Promise<string[]> {
  const home = getEnv(env, platform === 'win32' ? 'USERPROFILE' : 'HOME', platform)
  const file = home ? await readFile(path.join(home, '.npmrc'), 'utf8').catch(() => '') : ''
  const named = [...file.matchAll(/^\s*(?:@[^:\s]+:)?registry\s*=\s*["']?([^\s"']+)/gm)]
  const values = [getEnv(env, 'npm_config_registry', platform), ...named.map((match) => match[1])]
  const urls = values.map((value) => (value ? URL.parse(value) : null))
  return urls.flatMap((url) =>
    url && /^https?:$/.test(url.protocol) && !isLoopbackHost(url.hostname)
      ? [`${url.origin}/`]
      : [],
  )
}
