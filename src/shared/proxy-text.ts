// A proxy as a row of Settings holds it: `follow`, `direct` or an address, whose user name and
// password never go to an agent, a plugin or the page.

import type { SettingsFile } from './settings'
import type { SettingId } from './settings-catalog'
import type { AgentId } from './thread'

/** Escapes literal percents while preserving valid UTF-8 escapes in proxy credentials. */
export function normalizeProxyCredential(raw: string): string {
  return raw.replace(/%[\da-f]{2}(?:%[89ab][\da-f])*|%/gi, (s) => {
    const n = [3, 6, 9, 12].find((n) => {
      try {
        return decodeURIComponent(s.slice(0, n)) !== s.slice(0, n)
      } catch {
        return false
      }
    })
    return s.slice(0, n ?? 0) + s.slice(n ?? 0).replaceAll('%', '%25')
  })
}

/** 将智能体传入的内置浏览器代理文本规范化为 `follow` / `direct` 或原始代理 URL。 */
export function normalizeBrowserProxyCatalogValue(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '') return 'follow'
  const lower = trimmed.toLowerCase()
  if (lower === 'follow' || lower === 'direct') return lower
  return trimmed
}

/** Whether a URL carries a user name or password. */
export function hasCredentials(url: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(url.trim())
}

/** Masks inline proxy credentials (both `scheme://user:pass@host` and bare `user:pass@host`). */
export function redactProxyCredentials(url: string): string {
  const trimmed = url.trim()
  // Before a raw hash, even a parseable authority may be part of the credentials.
  if (trimmed.includes('#')) return trimmed.replace(/^([a-z][a-z0-9+.-]*:\/\/)?.*@/is, '$1•••@')
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    const masked = trimmed.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#\\]*@/i, '$1•••@')
    if (masked !== trimmed) return masked
    // Invalid URLs may contain raw `/` or `?` inside a password before `@`.
    return trimmed.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^#\s]*@/i, '$1•••@')
  }
  const withScheme = trimmed.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/?#\\\s]*@/gi, '$1•••@')
  if (withScheme !== trimmed) return withScheme
  return trimmed.replace(/^[^/?#\\]*@/, '•••@')
}

/** Who a proxy's text sends the traffic to: `follow`, `direct` or the address's host alone. */
export function proxyTarget(text: string): string | null {
  const value = normalizeBrowserProxyCatalogValue(text)
  if (value === 'follow' || value === 'direct') return value
  return URL.parse(value)?.host || null
}

/** 判断某条设置当前是否因包含凭据而被锁定（智能体不可直接改写）。 */
export function lockedNow(id: SettingId, file: SettingsFile, item?: string | null): boolean {
  if (id === 'advanced.proxy') {
    return file.proxy.mode === 'custom' && hasCredentials(file.proxy.url)
  }
  if (id === 'browser.proxy') {
    return file.browser.proxy.mode === 'custom' && hasCredentials(file.browser.proxy.url)
  }
  if (id === 'agents.proxy' && item) {
    const proxy = file.agentProxies?.[item as AgentId]
    return proxy?.mode === 'custom' && hasCredentials(proxy.url)
  }
  return false
}
