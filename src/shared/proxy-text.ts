// A proxy as a row of Settings holds it: `follow`, `direct` or an address, whose user name and
// password never go to an agent, a plugin or the page.

import type { SettingsFile } from './settings'
import type { SettingId } from './settings-catalog'
import type { AgentId } from './thread'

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
  // A malformed single proxy value may hide credentials past a raw hash, even after an `@`.
  // Keep valid fragments and delimited URL lists on the existing paths below.
  const address = trimmed.replace(/^([a-z][a-z0-9+.-]*:\/\/)?[^#]*@/i, '$1')
  if (
    trimmed.includes('#') &&
    !/\s|[,;][a-z][a-z0-9+.-]*:\/\//i.test(trimmed) &&
    !URL.parse(address.replace(/^([a-z][a-z0-9+.-]*:\/\/)?/i, 'http://'))
  ) {
    return trimmed.replace(/^([a-z][a-z0-9+.-]*:\/\/)?.*@/i, '$1•••@')
  }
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
