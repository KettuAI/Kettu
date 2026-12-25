// 内置浏览器独立代理的表单草稿状态机与全局代理联动状态计算（纯逻辑，便于独立单测）。

import {
  appliesCustomProxyToBrowser,
  checkCustomProxyUrl,
  DEFAULT_BROWSER_PROXY,
  normalizeCustomProxyUrl,
  type BrowserProxyMode,
  type BrowserProxySettings,
  type CustomProxyUrlIssue,
  type ProxySettings,
} from '@shared/settings'
import { redactProxyCredentials } from '@shared/proxy-text'

export interface BrowserProxyDraft {
  /** 输入框中的自定义代理 URL（保留最近一次输入，便于误切后切回无需重填）。 */
  url: string
  /** 输入框中的「不使用代理的地址」绕过列表。 */
  noProxy: string
  /** 是否正在输入尚未保存的自定义代理草稿。 */
  choosing: boolean
  /** 最近一次显式校验或实时 SOCKS 账密校验失败原因。 */
  urlIssue: CustomProxyUrlIssue | null
}

export interface BrowserProxyTransition {
  draft: BrowserProxyDraft
  /** 需要落盘同步的新配置；为 null 表示仅更新草稿态而不写盘。 */
  nextSetting: BrowserProxySettings | null
  /** 是否需要聚焦 URL 输入框（例如切到自定义且尚无 URL）。 */
  focusUrl?: boolean
}

/** 根据已保存的浏览器代理配置初始化表单草稿状态。 */
export function createBrowserProxyDraft(
  proxy: BrowserProxySettings = DEFAULT_BROWSER_PROXY,
): BrowserProxyDraft {
  if (proxy.mode === 'custom') {
    return {
      url: proxy.url,
      noProxy: proxy.noProxy,
      choosing: false,
      urlIssue: checkCustomProxyUrl(proxy.url),
    }
  }
  return {
    url: '',
    noProxy: '',
    choosing: false,
    urlIssue: null,
  }
}

/** 外部设置变化（如智能体通过 change_settings 修改或另一窗口更新）时同步草稿。 */
export function syncBrowserProxyDraft(
  draft: BrowserProxyDraft,
  nextProxy: BrowserProxySettings,
): BrowserProxyDraft {
  if (nextProxy.mode === 'custom') {
    return {
      url: nextProxy.url,
      noProxy: nextProxy.noProxy,
      choosing: false,
      urlIssue: checkCustomProxyUrl(nextProxy.url),
    }
  }
  return {
    ...draft,
    choosing: false,
    urlIssue: null,
  }
}

/** 计算当前分段控件展示的选中模式（草稿态时高亮 `custom`）。 */
export function displayedBrowserProxyMode(
  proxy: BrowserProxySettings,
  draft: BrowserProxyDraft,
): BrowserProxyMode {
  return draft.choosing ? 'custom' : proxy.mode
}

/** 实时计算表单展示的错误态（带账密 SOCKS5 输入时立即红字拦截）。 */
export function liveBrowserProxyIssue(
  proxy: BrowserProxySettings,
  draft: BrowserProxyDraft,
): CustomProxyUrlIssue | null {
  const showingCustom = displayedBrowserProxyMode(proxy, draft) === 'custom'
  if (!showingCustom) return null
  const immediate = checkCustomProxyUrl(draft.url)
  return (
    draft.urlIssue ??
    (immediate === 'socks-credentials' || immediate === 'path-query-fragment' ? immediate : null)
  )
}

/** Updates the URL input draft, immediately surfacing SOCKS-credentials and path/query/fragment issues. */
export function updateBrowserProxyUrl(
  draft: BrowserProxyDraft,
  nextUrl: string,
): BrowserProxyDraft {
  const issue = checkCustomProxyUrl(nextUrl)
  if (issue === 'socks-credentials' || issue === 'path-query-fragment') {
    return { ...draft, url: nextUrl, urlIssue: issue }
  }
  return { ...draft, url: nextUrl, urlIssue: null }
}

/** 更新「不使用代理的地址」绕过列表草稿。 */
export function updateBrowserProxyNoProxy(
  draft: BrowserProxyDraft,
  nextNoProxy: string,
): BrowserProxyDraft {
  return { ...draft, noProxy: nextNoProxy }
}

/** 校验并尝试保存自定义代理草稿；无实质变化或格式非法时不重复下发 patch。 */
export function saveBrowserProxyDraft(
  draft: BrowserProxyDraft,
  current: BrowserProxySettings,
): BrowserProxyTransition {
  const trimmedUrl = draft.url.trim()
  const issue = checkCustomProxyUrl(trimmedUrl)
  if (issue) {
    return {
      draft: { ...draft, urlIssue: issue },
      nextSetting: null,
    }
  }
  const normalizedUrl = normalizeCustomProxyUrl(trimmedUrl)
  const trimmedNoProxy = draft.noProxy.trim()
  const cleanDraft: BrowserProxyDraft = {
    url: normalizedUrl,
    noProxy: trimmedNoProxy,
    choosing: false,
    urlIssue: null,
  }
  if (
    current.mode === 'custom' &&
    current.url === normalizedUrl &&
    current.noProxy === trimmedNoProxy
  ) {
    return { draft: cleanDraft, nextSetting: null }
  }
  return {
    draft: cleanDraft,
    nextSetting: {
      mode: 'custom',
      url: normalizedUrl,
      noProxy: trimmedNoProxy,
    },
  }
}

/** 切换内置浏览器代理三态分段选项。 */
export function chooseBrowserProxyMode(
  draft: BrowserProxyDraft,
  current: BrowserProxySettings,
  mode: BrowserProxyMode,
): BrowserProxyTransition {
  if (mode === 'follow') {
    return {
      draft: { ...draft, choosing: false, urlIssue: null },
      nextSetting: current.mode === 'follow' ? null : { mode: 'follow' },
    }
  }
  if (mode === 'direct') {
    return {
      draft: { ...draft, choosing: false, urlIssue: null },
      nextSetting: current.mode === 'direct' ? null : { mode: 'direct' },
    }
  }
  if (draft.url.trim()) {
    const saved = saveBrowserProxyDraft(draft, current)
    if (saved.draft.urlIssue) {
      return {
        draft: { ...saved.draft, choosing: true },
        nextSetting: null,
      }
    }
    return saved
  }
  return {
    draft: { ...draft, choosing: true, urlIssue: null },
    nextSetting: null,
    focusUrl: true,
  }
}

/** 「设置 › 高级 › 内置浏览器代理」在不同模式下的说明状态。 */
export type BrowserProxyStatusNotice =
  | { kind: 'follow-global-custom'; redactedUrl: string }
  | { kind: 'follow-system' }
  | { kind: 'direct' }
  | { kind: 'custom-socks-credentials' }
  | { kind: 'custom-path-query-fragment' }
  | { kind: 'custom-invalid' }
  | { kind: 'custom-draft' }
  | { kind: 'custom-active' }

/** 计算「设置 › 高级 › 内置浏览器代理」当前应当展示的状态说明。 */
export function browserProxyStatusNotice(
  globalProxy: ProxySettings,
  browserProxy: BrowserProxySettings,
  draft: BrowserProxyDraft,
): BrowserProxyStatusNotice {
  const shown = displayedBrowserProxyMode(browserProxy, draft)
  if (shown === 'follow') {
    if (appliesCustomProxyToBrowser(globalProxy)) {
      return {
        kind: 'follow-global-custom',
        redactedUrl: redactProxyCredentials(globalProxy.url),
      }
    }
    return { kind: 'follow-system' }
  }
  if (shown === 'direct') return { kind: 'direct' }
  const issue = liveBrowserProxyIssue(browserProxy, draft)
  if (issue === 'socks-credentials') return { kind: 'custom-socks-credentials' }
  if (issue === 'path-query-fragment') return { kind: 'custom-path-query-fragment' }
  if (issue === 'invalid') return { kind: 'custom-invalid' }
  if (browserProxy.mode !== 'custom') return { kind: 'custom-draft' }
  return { kind: 'custom-active' }
}

/** 「设置 › 高级 › 代理」展示的内置浏览器代理联动状态。 */
export type AdvancedProxyBrowserLinkage =
  | { kind: 'follow' }
  | { kind: 'overridden-direct' }
  | { kind: 'overridden-custom'; redactedUrl: string }

/** 计算「设置 › 高级 › 代理」应显示的浏览器独立代理联动状态（URL 均已脱敏）。 */
export function advancedProxyBrowserLinkage(
  browserProxy: BrowserProxySettings = DEFAULT_BROWSER_PROXY,
): AdvancedProxyBrowserLinkage {
  if (browserProxy.mode === 'direct') return { kind: 'overridden-direct' }
  if (browserProxy.mode === 'custom') {
    return {
      kind: 'overridden-custom',
      redactedUrl: redactProxyCredentials(browserProxy.url),
    }
  }
  return { kind: 'follow' }
}
