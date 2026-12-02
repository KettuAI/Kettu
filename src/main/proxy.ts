import type { ProxyConfig } from 'electron'
import { appliesCustomProxyToBrowser, type ProxySettings } from '@shared/settings'

/**
 * Local dev-server and loopback hosts that Kettu's built-in browser always reaches directly so
 * local previews and remote loopback forwards keep working when a custom proxy is enabled.
 */
export const BROWSER_LOOPBACK_BYPASS_RULES = [
  'localhost',
  '*.localhost',
  '127.0.0.1',
  '[::1]',
  '*.test',
] as const

const LOOPBACK_SUBTRACT_HOSTS = new Set([
  'localhost',
  '*.localhost',
  '.localhost',
  '127.0.0.1',
  '[::1]',
  '::1',
  '*.test',
  '.test',
])

/**
 * Whether a Chromium proxy bypass token tries to disable loopback/local-dev bypass protection
 * (such as `<-loopback>` or subtract rules targeting local dev hosts).
 */
function isLoopbackSubtractRule(rule: string): boolean {
  const lower = rule.toLowerCase()
  if (lower === '<-loopback>') return true
  if (!lower.startsWith('-')) return false
  let target = lower.slice(1).trim()
  target = target.replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
  if (target.startsWith('[')) {
    const closing = target.indexOf(']')
    if (closing > 0) target = target.slice(0, closing + 1)
  } else {
    const firstColon = target.indexOf(':')
    const lastColon = target.lastIndexOf(':')
    if (firstColon > 0 && firstColon === lastColon) {
      target = target.slice(0, firstColon)
    }
  }
  target = target.replace(/\.$/, '')
  return (
    LOOPBACK_SUBTRACT_HOSTS.has(target) ||
    target.endsWith('.localhost') ||
    target.endsWith('.test') ||
    target.startsWith('127.')
  )
}

/**
 * Normalizes a user's `No proxy for` list for Chromium's `proxyBypassRules` and guarantees that
 * local dev-server and loopback hosts remain bypassed.
 */
export function browserProxyBypassRules(noProxy: string): string {
  const rules: string[] = []
  const seen = new Set<string>()
  const add = (entry: string): void => {
    const key = entry.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    rules.push(entry)
  }

  for (const rawEntry of noProxy.split(/[,;\r\n]+/)) {
    const entry = rawEntry.trim()
    if (!entry || isLoopbackSubtractRule(entry)) continue
    add(entry === '::1' ? '[::1]' : entry)
  }

  for (const loopbackRule of BROWSER_LOOPBACK_BYPASS_RULES) {
    add(loopbackRule)
  }

  return rules.join(',')
}

/** The proxy setting for a session of main's own: the system's, or the one given. */
export function sessionProxy(proxy: ProxySettings): ProxyConfig {
  if (proxy.mode !== 'custom') return { mode: 'system' }
  // Chromium wants scheme://host:port, without a path or credentials.
  const url = URL.parse(proxy.url.trim())
  if (!url || !url.hostname) return { mode: 'system' }
  return { proxyRules: `${url.protocol}//${url.host}`, proxyBypassRules: proxy.noProxy }
}

/**
 * The proxy setting for Kettu's built-in browser partition: follows the OS system proxy by default
 * and applies the custom proxy plus loopback-protected bypass rules only when opted in.
 */
export function browserSessionProxy(proxy: ProxySettings): ProxyConfig {
  if (!appliesCustomProxyToBrowser(proxy)) return { mode: 'system' }
  // Chromium wants scheme://host:port, without a path or credentials.
  const url = URL.parse(proxy.url.trim())
  if (!url || !url.hostname) return { mode: 'system' }
  return {
    mode: 'fixed_servers',
    proxyRules: `${url.protocol}//${url.host}`,
    proxyBypassRules: browserProxyBypassRules(proxy.noProxy),
  }
}

/** Minimal Electron session surface needed to apply proxy settings. */
export interface ProxySession {
  setProxy(config: ProxyConfig): Promise<void>
}

export interface BrowserProxySyncOptions {
  /** Called if `session.setProxy` fails so callers can log without unhandled rejections. */
  onError?: (error: unknown, config: ProxyConfig) => void
}

/**
 * Serializes dynamic `setProxy` updates for the built-in browser partition.
 * Leaves the session untouched while the opt-in toggle remains off, deduplicates unchanged
 * configs, coalesces rapid updates, and restores `{ mode: 'system' }` when turned off.
 */
export class BrowserProxySync {
  private appliedCustom = false
  private lastKey: string | null = null
  private pending: ProxyConfig | null = null
  private queue: Promise<void> = Promise.resolve()

  constructor(
    private readonly session: ProxySession,
    private readonly options: BrowserProxySyncOptions = {},
  ) {}

  sync(proxy: ProxySettings): Promise<void> {
    const config = browserSessionProxy(proxy)
    // Preserve native default behavior until the user opts into a custom browser proxy.
    if (config.mode === 'system' && !this.appliedCustom) return this.queue

    const key = JSON.stringify(config)
    if (key === this.lastKey) return this.queue

    this.lastKey = key
    if (config.mode === 'fixed_servers') this.appliedCustom = true
    this.pending = config
    this.queue = this.queue.then(async () => {
      const next = this.pending
      if (!next) return
      this.pending = null
      try {
        await this.session.setProxy(next)
      } catch (error) {
        // Allow the same config to be retried if no newer update superseded it.
        if (this.pending === null) this.lastKey = null
        this.options.onError?.(error, next)
      }
    })
    return this.queue
  }

  /** Resolves once all currently queued `setProxy` updates have settled. */
  ready(): Promise<void> {
    return this.queue
  }
}
