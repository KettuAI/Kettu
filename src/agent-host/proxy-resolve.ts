// Unified proxy resolution and HTTP/HTTPS/SOCKS5 agent factory for the agent host and plugins.
// Resolves proxies in order: explicit environment / Settings › Advanced overrides (honoring
// HTTP_PROXY, HTTPS_PROXY, ALL_PROXY, and NO_PROXY), then the OS system proxy when configured
// (via Electron's session.resolveProxy in the desktop app, or native OS queries in the daemon).

import { isUtf8 } from 'node:buffer'
import { execFile } from 'node:child_process'
import http from 'node:http'
import https from 'node:https'
import net, { BlockList, isIP } from 'node:net'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import tls from 'node:tls'
import type { Platform } from '@shared/platform'
import {
  addressGroups,
  bypassEntries,
  isBypassRange,
  parseBypassSubnet,
  subnetHolds,
} from '@shared/proxy-bypass'
import { hasProxyUrlPathQueryOrFragment } from '@shared/settings'
import { getEnv, type Env } from './find-command'

export type SystemProxyResolver = (url: string) => Promise<string | null>

export interface ResolvedProxy {
  /** Normalized proxy URL (`http:`, `https:`, or `socks5:`), or null for a direct connection. */
  url: string | null
  /** Where the proxy decision came from, used for diagnostics and actionable error messages. */
  source: 'env' | 'system' | 'direct'
}

export interface ProxyAgentOptions {
  /** Extra CA certificates for TLS verification (primarily used in tests). */
  ca?: string | Buffer | Array<string | Buffer>
  /** Handshake timeout in milliseconds for SOCKS5 tunnels. */
  handshakeTimeoutMs?: number
}

const SUPPORTED_PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks:', 'socks5:', 'socks5h:'])
const OS_PROXY_CACHE_TTL_MS = 5_000
const OS_PROXY_QUERY_TIMEOUT_MS = 2_000
const DEFAULT_SOCKS5_HANDSHAKE_TIMEOUT_MS = 15_000

const LOOPBACK = new BlockList()
LOOPBACK.addSubnet('127.0.0.0', 8, 'ipv4')
LOOPBACK.addAddress('0.0.0.0', 'ipv4')
LOOPBACK.addAddress('::1', 'ipv6')
LOOPBACK.addAddress('::', 'ipv6')

/** Whether a URL's host is this computer, which a request never reaches through a proxy. */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  const family = isIP(host)
  return family !== 0 && LOOPBACK.check(host, family === 4 ? 'ipv4' : 'ipv6')
}

function readEnvVar(env: Env | undefined, name: string, platform: Platform): string | undefined {
  if (!env) return undefined
  const value = getEnv(env, name, platform)?.trim() || getEnv(env, name.toLowerCase(), platform)
  return value?.trim() || undefined
}

/**
 * Normalizes a raw proxy setting into a URL with an explicit supported scheme.
 * Bare `host:port` values (common in Windows settings and env vars) default to `http://`.
 * `socks:` and `socks5h:` normalize to `socks5:` (which always uses remote DNS resolution).
 */
export function normalizeProxyUrl(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed || /\s/.test(trimmed)) return null
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`
  const parsed = URL.parse(candidate)
  if (!parsed || !parsed.hostname || parsed.port === '0') return null
  if (!SUPPORTED_PROXY_PROTOCOLS.has(parsed.protocol)) return null
  if (hasProxyUrlPathQueryOrFragment(candidate, parsed)) return null
  if (parsed.protocol === 'socks:' || parsed.protocol === 'socks5h:') {
    parsed.protocol = 'socks5:'
  } else if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    for (const key of ['username', 'password'] as const) {
      // Keep one valid UTF-8 character and escape stray bytes before Node decodes the URL.
      parsed[key] = parsed[key].replace(/%[\da-f]{2}(?:%[89ab][\da-f])*|%/gi, (part) => {
        const bytes = Buffer.from(part.replaceAll('%', ''), 'hex')
        const n = [1, 2, 3, 4].find((i) => i <= bytes.length && isUtf8(bytes.subarray(0, i))) ?? 0
        return part.slice(0, n * 3) + part.slice(n * 3).replaceAll('%', '%25')
      })
    }
  }
  // Strip trailing slash from bare origin proxy URLs for cleaner agent/log formatting.
  if (parsed.pathname === '/' && !parsed.search && !parsed.hash) {
    return parsed.href.replace(/\/$/, '')
  }
  return parsed.href
}

/** Strips any embedded username/password before surfacing a proxy URL in errors or logs. */
export function redactProxyUrl(proxyUrl: string): string {
  const parsed = URL.parse(proxyUrl)
  if (!parsed) return redactCredentialsInText(proxyUrl)
  return `${parsed.protocol}//${parsed.host}`
}

/** Removes any `user:pass@` credentials embedded in arbitrary network error text. */
export function redactCredentialsInText(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/?#\s]+@/gi, '$1')
}

/** Whether a normalized proxy URL uses SOCKS5 rather than HTTP/HTTPS CONNECT. */
export function isSocks5Proxy(proxyUrl: string): boolean {
  const parsed = URL.parse(proxyUrl)
  return parsed?.protocol === 'socks5:'
}

function defaultPortForProtocol(protocol: string): string {
  if (protocol === 'https:' || protocol === 'wss:') return '443'
  if (protocol === 'http:' || protocol === 'ws:') return '80'
  return ''
}

function wildcardToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
  return new RegExp(`^${escaped}$`, 'i')
}

/**
 * Checks whether `url` matches a `NO_PROXY` or Windows `ProxyOverride` list.
 * Supports comma or semicolon separators, `*`, `.domain`, `domain`, `*.domain`, `host:port`,
 * IPv6 bracketed hosts, Windows `<local>` (hostnames without dots), and address ranges.
 */
export function matchesNoProxy(url: URL, noProxy: string | undefined): boolean {
  if (!noProxy) return false
  const hostname = url.hostname
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .toLowerCase()
  const targetPort = url.port || defaultPortForProtocol(url.protocol)
  const address = addressGroups(hostname)

  for (const rawEntry of bypassEntries(noProxy)) {
    const entry = rawEntry.toLowerCase()
    if (entry === '*') return true
    if (entry === '<local>') {
      if (!hostname.includes('.') && !address) return true
      continue
    }
    if (isBypassRange(entry)) {
      const subnet = address && parseBypassSubnet(entry)
      if (!subnet || (subnet.port !== null && subnet.port !== targetPort)) continue
      if (subnetHolds(subnet, address)) return true
      continue
    }

    // Separate optional `:port` while preserving IPv6 literals such as `[::1]:8080`.
    let patternHost = entry
    let patternPort: string | null = null
    if (entry.startsWith('[')) {
      const closing = entry.indexOf(']')
      if (closing > 0) {
        patternHost = entry.slice(1, closing)
        const rest = entry.slice(closing + 1)
        if (rest.startsWith(':')) patternPort = rest.slice(1)
      }
    } else {
      const firstColon = entry.indexOf(':')
      const lastColon = entry.lastIndexOf(':')
      if (firstColon > 0 && firstColon === lastColon) {
        patternHost = entry.slice(0, firstColon)
        patternPort = entry.slice(firstColon + 1)
      }
    }

    if (patternPort && patternPort !== targetPort) continue
    patternHost = patternHost.replace(/\.$/, '')
    if (!patternHost) continue

    if (patternHost.includes('*')) {
      if (wildcardToRegExp(patternHost).test(hostname)) return true
      continue
    }
    if (patternHost.startsWith('.')) {
      const bare = patternHost.slice(1)
      if (hostname === bare || hostname.endsWith(patternHost)) return true
      continue
    }
    if (hostname === patternHost || hostname.endsWith(`.${patternHost}`)) return true
  }
  return false
}

/**
 * Parses a PAC proxy string (such as Electron `session.resolveProxy(url)` output) into the first
 * usable normalized proxy URL, or null for `DIRECT` / no supported entry.
 *
 * Examples:
 * - `"DIRECT"` -> `null`
 * - `"PROXY 127.0.0.1:7890; DIRECT"` -> `"http://127.0.0.1:7890"`
 * - `"HTTPS proxy.corp:443"` -> `"https://proxy.corp:443"`
 * - `"SOCKS5 127.0.0.1:10808; DIRECT"` -> `"socks5://127.0.0.1:10808"`
 * - `"SOCKS 127.0.0.1:1080"` -> `"socks5://127.0.0.1:1080"`
 */
export function parsePacProxyResult(pac: string | null | undefined): string | null {
  if (!pac) return null
  const trimmed = pac.trim()
  if (!trimmed) return null

  // Also accept an already-normalized URL returned directly by custom/OS resolvers.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) && !trimmed.includes(';')) {
    return normalizeProxyUrl(trimmed)
  }

  for (const part of trimmed.split(';')) {
    const token = part.trim()
    if (!token) continue
    const space = token.search(/\s/)
    const directive = (space < 0 ? token : token.slice(0, space)).toUpperCase()
    if (directive === 'DIRECT') return null
    if (space < 0) continue
    const endpoint = token.slice(space + 1).trim()
    if (!endpoint) continue

    let candidate: string | null = null
    if (directive === 'PROXY' || directive === 'HTTP') {
      candidate = normalizeProxyUrl(endpoint.includes('://') ? endpoint : `http://${endpoint}`)
    } else if (directive === 'HTTPS') {
      candidate = normalizeProxyUrl(endpoint.includes('://') ? endpoint : `https://${endpoint}`)
    } else if (directive === 'SOCKS5' || directive === 'SOCKS') {
      candidate = normalizeProxyUrl(endpoint.includes('://') ? endpoint : `socks5://${endpoint}`)
    }
    if (candidate) return candidate
  }
  return null
}

/**
 * Synchronous environment-only proxy lookup (covering Settings › Advanced custom overrides,
 * `HTTPS_PROXY`/`HTTP_PROXY`, `ALL_PROXY`, and `NO_PROXY`).
 * Returns `hasEnvProxy: true` when an env proxy was configured even if `NO_PROXY` bypassed it,
 * so callers do not fall back to the OS system proxy when an explicit bypass matched.
 */
export function resolveProxyFromEnv(
  url: URL,
  env: Env | undefined,
  platform: Platform,
): { resolved: ResolvedProxy; bypassedByNoProxy: boolean } {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { resolved: { url: null, source: 'direct' }, bypassedByNoProxy: false }
  }
  if (isLoopbackHost(url.hostname)) {
    return { resolved: { url: null, source: 'direct' }, bypassedByNoProxy: false }
  }
  if (!env) {
    return { resolved: { url: null, source: 'direct' }, bypassedByNoProxy: false }
  }

  const noProxy = readEnvVar(env, 'NO_PROXY', platform)
  const schemeVar = url.protocol === 'https:' ? 'HTTPS_PROXY' : 'HTTP_PROXY'
  const rawProxy = readEnvVar(env, schemeVar, platform) ?? readEnvVar(env, 'ALL_PROXY', platform)
  if (!rawProxy) {
    const bypassed = matchesNoProxy(url, noProxy)
    return { resolved: { url: null, source: 'direct' }, bypassedByNoProxy: bypassed }
  }

  if (matchesNoProxy(url, noProxy)) {
    return { resolved: { url: null, source: 'direct' }, bypassedByNoProxy: true }
  }

  const normalized = normalizeProxyUrl(rawProxy)
  if (!normalized) {
    return { resolved: { url: null, source: 'direct' }, bypassedByNoProxy: false }
  }
  return { resolved: { url: normalized, source: 'env' }, bypassedByNoProxy: false }
}

/**
 * Resolves the effective proxy for `url`:
 * 1. Loopback hosts always go direct.
 * 2. Environment variables (`HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY`, which also carry Settings ›
 *    Advanced custom proxy overrides) win and strictly honor `NO_PROXY`.
 * 3. When no environment proxy is configured (and `NO_PROXY` did not exclude the host), queries
 *    the optional `resolveSystemProxy` callback (Electron's Chromium proxy stack or OS query).
 */
export async function resolveProxyForUrl(
  url: URL,
  env: Env | undefined,
  platform: Platform,
  resolveSystemProxy?: SystemProxyResolver,
): Promise<ResolvedProxy> {
  const { resolved, bypassedByNoProxy } = resolveProxyFromEnv(url, env, platform)
  if (resolved.url !== null || bypassedByNoProxy) return resolved
  if (!resolveSystemProxy) return resolved
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return resolved
  if (isLoopbackHost(url.hostname)) return resolved

  try {
    const pac = await resolveSystemProxy(url.href)
    const systemProxy = parsePacProxyResult(pac)
    if (systemProxy) return { url: systemProxy, source: 'system' }
  } catch {
    // Fall back to direct connection if the system proxy lookup itself fails.
  }
  return { url: null, source: 'direct' }
}

// ---------------------------------------------------------------------------
// Native OS system proxy readers (fallback for headless daemon outside Electron)
// ---------------------------------------------------------------------------

export interface WindowsInternetSettings {
  proxyEnable: number
  proxyServer: string
  proxyOverride: string
  /** Whether a PAC file is named, which goes before the rest. */
  autoConfig?: boolean
  /** Whether WPAD automatic proxy detection (`AutoDetect = 1`) is enabled. */
  autoDetect?: boolean
}

/** Parses Windows `HKCU\...\Internet Settings` registry values for a target URL. */
export function parseWindowsInternetSettings(
  settings: WindowsInternetSettings,
  url: URL,
): string | null {
  if (settings.proxyEnable !== 1) return null
  if (isLoopbackHost(url.hostname)) return null
  if (matchesNoProxy(url, settings.proxyOverride)) return null

  const server = settings.proxyServer.trim()
  if (!server) return null

  // Single proxy for all protocols (e.g. "127.0.0.1:7890" or "http://127.0.0.1:7890").
  if (!server.includes('=')) {
    return normalizeProxyUrl(server)
  }

  // Per-protocol map (e.g. "http=127.0.0.1:7890;https=127.0.0.1:7890;socks=127.0.0.1:7891").
  const byScheme = new Map<string, string>()
  for (const entry of server.split(';')) {
    const eq = entry.indexOf('=')
    if (eq <= 0) continue
    const key = entry.slice(0, eq).trim().toLowerCase()
    const val = entry.slice(eq + 1).trim()
    if (key && val) byScheme.set(key, val)
  }

  const wanted = url.protocol === 'https:' ? 'https' : 'http'
  const directMatch =
    byScheme.get(wanted) ?? (wanted === 'https' ? byScheme.get('http') : undefined)
  if (directMatch) return normalizeProxyUrl(directMatch)

  const socks = byScheme.get('socks') ?? byScheme.get('socks5')
  if (socks) {
    return normalizeProxyUrl(socks.includes('://') ? socks : `socks5://${socks}`)
  }
  return null
}

/** Parses `reg.exe query "HKCU\...\Internet Settings"` output into structured fields. */
export function parseWindowsRegQueryOutput(output: string): WindowsInternetSettings {
  let proxyEnable = 0
  let proxyServer = ''
  let proxyOverride = ''
  let autoConfig = false
  let autoDetect = false
  for (const line of output.split(/\r?\n/)) {
    if (/^\s*AutoConfigURL\s+REG_(?:EXPAND_)?SZ\s+\S/i.test(line)) autoConfig = true
    const autoDetectMatch = /^\s*AutoDetect\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)/i.exec(line)
    if (autoDetectMatch) {
      const raw = autoDetectMatch[1]!
      const parsed = raw.toLowerCase().startsWith('0x') ? Number.parseInt(raw, 16) : Number(raw)
      if (parsed !== 0) autoDetect = true
      continue
    }
    const enableMatch = /^\s*ProxyEnable\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)/i.exec(line)
    if (enableMatch) {
      const raw = enableMatch[1]!
      proxyEnable = raw.toLowerCase().startsWith('0x') ? Number.parseInt(raw, 16) : Number(raw)
      continue
    }
    const serverMatch = /^\s*ProxyServer\s+REG_(?:EXPAND_)?SZ\s+(.*)$/i.exec(line)
    if (serverMatch) {
      proxyServer = serverMatch[1]!.trim()
      continue
    }
    const overrideMatch = /^\s*ProxyOverride\s+REG_(?:EXPAND_)?SZ\s+(.*)$/i.exec(line)
    if (overrideMatch) {
      proxyOverride = overrideMatch[1]!.trim()
    }
  }
  return {
    proxyEnable,
    proxyServer,
    proxyOverride,
    ...(autoConfig ? { autoConfig } : {}),
    ...(autoDetect ? { autoDetect } : {}),
  }
}

/** Parses macOS `scutil --proxy` stdout for a target URL. */
export function parseMacScutilProxy(output: string, url: URL): string | null {
  if (isLoopbackHost(url.hostname)) return null
  const fields = new Map<string, string>()
  const exceptions: string[] = []
  let inExceptions = false

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (inExceptions) {
      if (line === '}') {
        inExceptions = false
        continue
      }
      const itemMatch = /^\d+\s*:\s*(.+)$/.exec(line)
      if (itemMatch) exceptions.push(itemMatch[1]!.trim())
      continue
    }
    if (/^ExceptionsList\s*:\s*<array>\s*\{/.test(line)) {
      inExceptions = true
      continue
    }
    const kv = /^([A-Za-z0-9_]+)\s*:\s*(.+)$/.exec(line)
    if (kv) fields.set(kv[1]!, kv[2]!.trim())
  }

  // macOS leaves out an IPv4 range's last zeros, as in its own `169.254/16`.
  const whole = exceptions.map((entry) =>
    entry.replace(/^(\d+(?:\.\d+){0,2})(?=\/)/, (start) =>
      [...start.split('.'), '0', '0', '0'].slice(0, 4).join('.'),
    ),
  )
  if (whole.length > 0 && matchesNoProxy(url, whole.join(','))) return null

  const formatHostPort = (host: string, port: string): string =>
    host.includes(':') && !host.startsWith('[') ? `[${host}]:${port}` : `${host}:${port}`

  if (url.protocol === 'https:' && fields.get('HTTPSEnable') === '1') {
    const host = fields.get('HTTPSProxy')
    const port = fields.get('HTTPSPort')
    if (host && port) return normalizeProxyUrl(`http://${formatHostPort(host, port)}`)
  }
  if (url.protocol === 'http:' && fields.get('HTTPEnable') === '1') {
    const host = fields.get('HTTPProxy')
    const port = fields.get('HTTPPort')
    if (host && port) return normalizeProxyUrl(`http://${formatHostPort(host, port)}`)
  }
  if (fields.get('SOCKSEnable') === '1') {
    const host = fields.get('SOCKSProxy')
    const port = fields.get('SOCKSPort')
    if (host && port) return normalizeProxyUrl(`socks5://${formatHostPort(host, port)}`)
  }
  return null
}

function execText(command: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { timeout: timeoutMs, windowsHide: true, encoding: 'utf8', maxBuffer: 256 * 1024 },
      (error, stdout) => {
        if (error) reject(error)
        else resolve(stdout)
      },
    )
  })
}

let cachedOsProxy: {
  platform: Platform
  expiresAt: number
  data: WindowsInternetSettings | string | null
} | null = null

/** Clears the cached OS proxy snapshot so the next lookup re-reads live OS proxy settings. */
export function clearOsProxyCache(): void {
  cachedOsProxy = null
}

/** The system's proxy settings as its own tool prints them, kept briefly. */
async function osProxySettings(
  platform: Platform,
): Promise<WindowsInternetSettings | string | null> {
  const now = Date.now()
  if (!cachedOsProxy || cachedOsProxy.platform !== platform || cachedOsProxy.expiresAt <= now) {
    let data: WindowsInternetSettings | string | null = null
    try {
      if (platform === 'win32') {
        const root = process.env.SystemRoot
        const regExe = root ? path.win32.join(root, 'System32', 'reg.exe') : 'reg.exe'
        const stdout = await execText(
          regExe,
          ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
          OS_PROXY_QUERY_TIMEOUT_MS,
        )
        data = parseWindowsRegQueryOutput(stdout)
      } else if (platform === 'darwin') {
        data = await execText('/usr/sbin/scutil', ['--proxy'], OS_PROXY_QUERY_TIMEOUT_MS)
      }
    } catch {
      data = null
    }
    cachedOsProxy = { platform, expiresAt: now + OS_PROXY_CACHE_TTL_MS, data }
  }
  return cachedOsProxy.data
}

/**
 * Reads the host OS proxy configuration directly without Electron (used by the headless daemon).
 * Cached briefly to avoid spawning OS tools on every single HTTP request.
 */
export async function readOsSystemProxy(
  targetUrl: string,
  platform: Platform = process.platform as Platform,
): Promise<string | null> {
  const url = URL.parse(targetUrl)
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) return null
  if (isLoopbackHost(url.hostname)) return null

  const data = await osProxySettings(platform)
  if (!data) return null
  if (platform === 'win32' && typeof data === 'object') {
    return parseWindowsInternetSettings(data, url)
  }
  if (platform === 'darwin' && typeof data === 'string') return parseMacScutilProxy(data, url)
  return null
}

/**
 * What the system's proxy settings go around, as they are written there. None while a PAC file
 * decides, since the system does not use the list then.
 */
export async function readOsProxyBypass(platform: Platform): Promise<string[]> {
  if (platform === 'linux') {
    const args = ['get', 'org.gnome.system.proxy', 'ignore-hosts']
    const listed = await execText('gsettings', args, OS_PROXY_QUERY_TIMEOUT_MS).catch(() => '')
    return [...listed.matchAll(/'([^']*)'/g)].map((match) => match[1]!)
  }
  return proxyBypassOf(await osProxySettings(platform))
}

/** The list in what `osProxySettings` read. */
export function proxyBypassOf(data: WindowsInternetSettings | string | null): string[] {
  if (!data) return []
  if (typeof data === 'object') return data.autoConfig ? [] : bypassEntries(data.proxyOverride)
  if (/^\s*ProxyAutoConfigEnable\s*:\s*1\s*$/m.test(data)) return []
  const list = /ExceptionsList\s*:\s*<array>\s*\{([^}]*)\}/.exec(data)?.[1] ?? ''
  return [...list.matchAll(/^\s*\d+\s*:\s*(.+?)\s*$/gm)].map((match) => match[1]!)
}

/**
 * Whether macOS `scutil --proxy` output indicates an automatic PAC/WPAD system proxy rather than
 * static manual HTTP/HTTPS/SOCKS settings. `ProxyAutoDiscoveryEnable : 1` (WPAD) only counts as
 * PAC when no static manual proxy is enabled, so an idle Auto Proxy Discovery toggle beside a
 * manual proxy (such as Clash) does not suppress it.
 */
export function isMacScutilPacProxy(data: string | null | undefined): boolean {
  if (!data) return false
  if (/^\s*ProxyAutoConfigEnable\s*:\s*1\s*$/m.test(data)) return true
  if (/^\s*ProxyAutoDiscoveryEnable\s*:\s*1\s*$/m.test(data)) {
    const hasManual =
      /^\s*HTTPEnable\s*:\s*1\s*$/m.test(data) ||
      /^\s*HTTPSEnable\s*:\s*1\s*$/m.test(data) ||
      /^\s*SOCKSEnable\s*:\s*1\s*$/m.test(data)
    return !hasManual
  }
  return false
}

/**
 * Whether Windows `Internet Settings` registry values indicate a PAC/WPAD system proxy rather than
 * static manual proxy settings. `AutoDetect` (WPAD) only counts as PAC when no static manual proxy
 * (`ProxyEnable = 1`) is enabled, so an idle WPAD toggle beside a manual proxy does not suppress it.
 */
export function isWindowsPacProxy(data: WindowsInternetSettings | null | undefined): boolean {
  if (!data) return false
  if (data.autoConfig) return true
  return data.autoDetect === true && data.proxyEnable !== 1
}

/** Whether the OS system proxy configuration is PAC-based on this platform. */
export async function readOsProxyIsPac(platform: Platform): Promise<boolean> {
  if (platform !== 'darwin' && platform !== 'win32') return false
  const data = await osProxySettings(platform)
  if (platform === 'darwin') return typeof data === 'string' && isMacScutilPacProxy(data)
  return typeof data === 'object' && data !== null && isWindowsPacProxy(data)
}

// ---------------------------------------------------------------------------
// SOCKS5 (RFC 1928 / RFC 1929) and HTTP/HTTPS proxy Agent factory
// ---------------------------------------------------------------------------

const SOCKS5_REPLY_MESSAGES: Record<number, string> = {
  0x01: 'general SOCKS server failure',
  0x02: 'connection not allowed by ruleset',
  0x03: 'network unreachable',
  0x04: 'host unreachable',
  0x05: 'connection refused',
  0x06: 'TTL expired',
  0x07: 'command not supported',
  0x08: 'address type not supported',
}

function encodeSocks5Target(host: string, port: number): Buffer {
  const bare = host.replace(/^\[|\]$/g, '')
  const family = isIP(bare)
  const portBuf = Buffer.allocUnsafe(2)
  portBuf.writeUInt16BE(port, 0)

  if (family === 4) {
    const octets = bare.split('.').map((n) => Number(n))
    return Buffer.concat([Buffer.from([0x01, ...octets]), portBuf])
  }
  if (family === 6) {
    const bytes = ipv6ToBytes(bare)
    return Buffer.concat([Buffer.from([0x04]), bytes, portBuf])
  }
  const domain = Buffer.from(bare, 'utf8')
  if (domain.length === 0 || domain.length > 255) {
    throw new Error(`Invalid SOCKS5 target host "${bare.slice(0, 64)}"`)
  }
  return Buffer.concat([Buffer.from([0x03, domain.length]), domain, portBuf])
}

function ipv6ToBytes(address: string): Buffer {
  // Expand compressed IPv6 (`::`) and optional embedded IPv4 tail into 16 raw bytes.
  let normalized = address.split('%', 1)[0]!
  const lastColon = normalized.lastIndexOf(':')
  if (lastColon >= 0 && normalized.slice(lastColon + 1).includes('.')) {
    const ipv4Parts = normalized
      .slice(lastColon + 1)
      .split('.')
      .map((n) => Number(n))
    const hi = ((ipv4Parts[0]! << 8) | ipv4Parts[1]!).toString(16)
    const lo = ((ipv4Parts[2]! << 8) | ipv4Parts[3]!).toString(16)
    normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`
  }
  const halves = normalized.split('::')
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : []
  const right = halves.length > 1 && halves[1] ? halves[1].split(':').filter(Boolean) : []
  const missing = Math.max(0, 8 - left.length - right.length)
  const groups = [...left, ...Array<string>(missing).fill('0'), ...right]
  const out = Buffer.alloc(16)
  for (let i = 0; i < 8; i++) {
    out.writeUInt16BE(Number.parseInt(groups[i] ?? '0', 16), i * 2)
  }
  return out
}

interface Socks5ConnectOptions {
  proxyUrl: URL
  targetHost: string
  targetPort: number
  timeoutMs: number
  trackSocket?: (socket: net.Socket) => void
  untrackSocket?: (socket: net.Socket) => void
}

function decodeSocksCredential(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    // Environment proxy URLs can contain a literal percent sign.
    return raw
  }
}

function establishSocks5Tunnel(options: Socks5ConnectOptions): Promise<net.Socket> {
  const { proxyUrl, targetHost, targetPort, timeoutMs } = options
  const proxyHost = proxyUrl.hostname.replace(/^\[|\]$/g, '')
  const proxyPort = proxyUrl.port ? Number(proxyUrl.port) : 1080
  const hasAuth = proxyUrl.username !== '' || proxyUrl.password !== ''
  const username = hasAuth ? Buffer.from(decodeSocksCredential(proxyUrl.username), 'utf8') : null
  const password = hasAuth ? Buffer.from(decodeSocksCredential(proxyUrl.password), 'utf8') : null
  if ((username && username.length > 255) || (password && password.length > 255)) {
    return Promise.reject(new Error('SOCKS5 proxy credentials exceed 255 bytes'))
  }

  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: proxyHost, port: proxyPort })
    options.trackSocket?.(socket)

    let settled = false
    let stage: 'greeting' | 'auth' | 'connect' = 'greeting'
    let buffer: Buffer = Buffer.alloc(0)

    const timer = setTimeout(() => {
      fail(
        Object.assign(
          new Error(`SOCKS5 handshake timed out via ${redactProxyUrl(proxyUrl.href)}`),
          { code: 'ETIMEDOUT' },
        ),
      )
    }, timeoutMs)
    timer.unref?.()

    const cleanupListeners = (): void => {
      clearTimeout(timer)
      socket.removeListener('connect', onConnect)
      socket.removeListener('data', onData)
      socket.removeListener('error', onError)
      socket.removeListener('close', onClose)
      options.untrackSocket?.(socket)
    }

    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      cleanupListeners()
      socket.destroy()
      reject(error)
    }

    const succeed = (extra: Buffer): void => {
      if (settled) return
      settled = true
      cleanupListeners()
      if (extra.length > 0) socket.unshift(extra)
      resolve(socket)
    }

    const sendConnect = (): void => {
      try {
        const target = encodeSocks5Target(targetHost, targetPort)
        stage = 'connect'
        socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), target]))
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)))
      }
    }

    const onConnect = (): void => {
      // Offer NO AUTH (0x00), plus USERNAME/PASSWORD (0x02) when credentials are present.
      const greeting = hasAuth
        ? Buffer.from([0x05, 0x02, 0x00, 0x02])
        : Buffer.from([0x05, 0x01, 0x00])
      socket.write(greeting)
    }

    const onData = (chunk: Buffer): void => {
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])
      while (!settled) {
        if (stage === 'greeting') {
          if (buffer.length < 2) return
          const ver = buffer[0]!
          const method = buffer[1]!
          buffer = buffer.subarray(2)
          if (ver !== 0x05) {
            return fail(new Error(`Unexpected SOCKS version 0x${ver.toString(16)} from proxy`))
          }
          if (method === 0x00) {
            sendConnect()
            continue
          }
          if (method === 0x02 && username && password) {
            stage = 'auth'
            socket.write(
              Buffer.concat([
                Buffer.from([0x01, username.length]),
                username,
                Buffer.from([password.length]),
                password,
              ]),
            )
            continue
          }
          return fail(
            new Error(`SOCKS5 proxy rejected authentication method (0x${method.toString(16)})`),
          )
        }

        if (stage === 'auth') {
          if (buffer.length < 2) return
          const authVer = buffer[0]!
          const status = buffer[1]!
          buffer = buffer.subarray(2)
          if (authVer !== 0x01 || status !== 0x00) {
            return fail(new Error('SOCKS5 proxy authentication failed'))
          }
          sendConnect()
          continue
        }

        // stage === 'connect'
        if (buffer.length < 4) return
        const ver = buffer[0]!
        const rep = buffer[1]!
        const atyp = buffer[3]!
        if (ver !== 0x05) {
          return fail(new Error(`Unexpected SOCKS5 reply version 0x${ver.toString(16)}`))
        }
        let headerLen: number
        if (atyp === 0x01) {
          headerLen = 4 + 4 + 2
        } else if (atyp === 0x04) {
          headerLen = 4 + 16 + 2
        } else if (atyp === 0x03) {
          if (buffer.length < 5) return
          headerLen = 4 + 1 + buffer[4]! + 2
        } else {
          return fail(
            new Error(`SOCKS5 proxy returned unsupported address type 0x${atyp.toString(16)}`),
          )
        }
        if (buffer.length < headerLen) return
        const extra = buffer.subarray(headerLen)
        buffer = Buffer.alloc(0)
        if (rep !== 0x00) {
          const reason = SOCKS5_REPLY_MESSAGES[rep] ?? `code 0x${rep.toString(16)}`
          return fail(new Error(`SOCKS5 tunnel to ${targetHost}:${targetPort} failed: ${reason}`))
        }
        succeed(extra)
        return
      }
    }

    const onError = (error: Error): void => fail(error)
    const onClose = (): void => {
      fail(
        new Error(
          `SOCKS5 proxy ${redactProxyUrl(proxyUrl.href)} closed connection during handshake`,
        ),
      )
    }

    socket.on('connect', onConnect)
    socket.on('data', onData)
    socket.on('error', onError)
    socket.on('close', onClose)
  })
}

/** `https.Agent` that tunnels TLS connections over a SOCKS5 proxy using remote DNS resolution. */
class Socks5HttpsAgent extends https.Agent {
  private readonly pendingSockets = new Set<net.Socket>()
  private readonly proxyUrl: URL
  private readonly ca?: string | Buffer | Array<string | Buffer>
  private readonly handshakeTimeoutMs: number
  private isDestroyed = false

  constructor(proxyUrl: URL, options: ProxyAgentOptions = {}) {
    super({ keepAlive: false })
    this.proxyUrl = proxyUrl
    this.ca = options.ca
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_SOCKS5_HANDSHAKE_TIMEOUT_MS
  }

  override createConnection(
    options: https.RequestOptions,
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    const fail = (error: Error): void => {
      ;(callback as ((err: Error | null, stream?: Duplex) => void) | undefined)?.(error)
    }
    if (this.isDestroyed) {
      fail(new Error('SOCKS5 agent was destroyed'))
      return undefined
    }
    const targetHost = String(options.host ?? options.hostname ?? '')
    const targetPort = Number(options.port ?? 443)
    const servername =
      typeof options.servername === 'string' && options.servername
        ? options.servername
        : isIP(targetHost.replace(/^\[|\]$/g, '')) === 0
          ? targetHost
          : undefined

    establishSocks5Tunnel({
      proxyUrl: this.proxyUrl,
      targetHost,
      targetPort,
      timeoutMs: this.handshakeTimeoutMs,
      trackSocket: (s) => this.pendingSockets.add(s),
      untrackSocket: (s) => this.pendingSockets.delete(s),
    }).then(
      (rawSocket) => {
        if (this.isDestroyed) {
          rawSocket.destroy()
          fail(new Error('SOCKS5 agent was destroyed'))
          return
        }
        const tlsOptions: tls.ConnectionOptions = {
          socket: rawSocket,
          ...(servername ? { servername } : {}),
          ...(this.ca !== undefined ? { ca: this.ca } : {}),
          ...(options.ca !== undefined ? { ca: options.ca } : {}),
          ...(options.rejectUnauthorized !== undefined
            ? { rejectUnauthorized: options.rejectUnauthorized }
            : {}),
        }
        const tlsSocket = tls.connect(tlsOptions)
        callback?.(null, tlsSocket)
      },
      (error: unknown) => {
        fail(error instanceof Error ? error : new Error(String(error)))
      },
    )
    // Node's Agent supports async connection creation via the callback when returning undefined.
    return undefined
  }

  override destroy(): void {
    this.isDestroyed = true
    for (const socket of this.pendingSockets) socket.destroy()
    this.pendingSockets.clear()
    super.destroy()
  }
}

/** `http.Agent` that tunnels plain HTTP/WS connections over a SOCKS5 proxy. */
class Socks5HttpAgent extends http.Agent {
  private readonly pendingSockets = new Set<net.Socket>()
  private readonly proxyUrl: URL
  private readonly handshakeTimeoutMs: number
  private isDestroyed = false

  constructor(proxyUrl: URL, options: ProxyAgentOptions = {}) {
    super({ keepAlive: false })
    this.proxyUrl = proxyUrl
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_SOCKS5_HANDSHAKE_TIMEOUT_MS
  }

  override createConnection(
    options: http.ClientRequestArgs,
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    const fail = (error: Error): void => {
      ;(callback as ((err: Error | null, stream?: Duplex) => void) | undefined)?.(error)
    }
    if (this.isDestroyed) {
      fail(new Error('SOCKS5 agent was destroyed'))
      return undefined
    }
    const targetHost = String(options.host ?? options.hostname ?? '')
    const targetPort = Number(options.port ?? 80)

    establishSocks5Tunnel({
      proxyUrl: this.proxyUrl,
      targetHost,
      targetPort,
      timeoutMs: this.handshakeTimeoutMs,
      trackSocket: (s) => this.pendingSockets.add(s),
      untrackSocket: (s) => this.pendingSockets.delete(s),
    }).then(
      (rawSocket) => {
        if (this.isDestroyed) {
          rawSocket.destroy()
          fail(new Error('SOCKS5 agent was destroyed'))
          return
        }
        callback?.(null, rawSocket)
      },
      (error: unknown) => fail(error instanceof Error ? error : new Error(String(error))),
    )
    return undefined
  }

  override destroy(): void {
    this.isDestroyed = true
    for (const socket of this.pendingSockets) socket.destroy()
    this.pendingSockets.clear()
    super.destroy()
  }
}

/**
 * Creates a one-shot Node HTTP or HTTPS Agent configured for `proxyUrl` (HTTP, HTTPS, or SOCKS5).
 * Callers must call `agent.destroy()` once the request completes.
 */
export function createProxyAgent(
  proxyUrl: string,
  isHttps: boolean,
  options: ProxyAgentOptions = {},
): http.Agent | https.Agent {
  const parsed = URL.parse(proxyUrl)
  if (!parsed) throw new Error(`Invalid proxy URL: ${redactProxyUrl(proxyUrl)}`)
  if (parsed.protocol === 'socks5:') {
    return isHttps ? new Socks5HttpsAgent(parsed, options) : new Socks5HttpAgent(parsed, options)
  }
  proxyUrl = normalizeProxyUrl(proxyUrl) ?? ''
  if (!proxyUrl) throw new Error(`Invalid proxy URL: ${parsed.origin}`)
  const proxyEnv = isHttps ? { HTTPS_PROXY: proxyUrl } : { HTTP_PROXY: proxyUrl }
  const agent = isHttps
    ? new https.Agent({ proxyEnv, keepAlive: false })
    : new http.Agent({ proxyEnv, keepAlive: false })
  if (!isHttps || (!parsed.username && !parsed.password)) return agent
  const connect = agent.createConnection.bind(agent)
  agent.createConnection = (opts, done) =>
    connect(opts, (err, socket) => {
      if (err) err.message = redactCredentialsInText(err.message)
      if (err?.stack) err.stack = redactCredentialsInText(err.stack)
      done?.(err, socket)
    })
  return agent
}
