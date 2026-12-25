// Pure draft state machine and status notice calculation for per-agent proxy settings.

import {
  checkCustomProxyUrl,
  DEFAULT_AGENT_PROXY,
  normalizeCustomProxyUrl,
  type AgentProxyMode,
  type AgentProxySettings,
  type CustomProxyUrlIssue,
  type ProxySettings,
} from '@shared/settings'
import { redactProxyCredentials } from '@shared/proxy-text'

export interface AgentProxyDraft {
  /** Current custom proxy URL input (retained across mode switches so accidental toggles keep text). */
  url: string
  /** Current NO_PROXY bypass list input. */
  noProxy: string
  /** Whether the user selected Custom and is entering an unsaved draft URL. */
  choosing: boolean
  /** Latest explicit validation failure or live SOCKS credentials error. */
  urlIssue: CustomProxyUrlIssue | null
}

export interface AgentProxyTransition {
  draft: AgentProxyDraft
  /** Next setting to persist, or null when only local draft state changed. */
  nextSetting: AgentProxySettings | null
  /** Whether to focus the URL input (when switching to Custom with an empty URL). */
  focusUrl?: boolean
}

/** Initializes the per-agent proxy draft from a persisted setting. */
export function createAgentProxyDraft(
  proxy: AgentProxySettings = DEFAULT_AGENT_PROXY,
): AgentProxyDraft {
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

/** Synchronizes the local draft when settings change externally (e.g. another window or tool). */
export function syncAgentProxyDraft(
  draft: AgentProxyDraft,
  nextProxy: AgentProxySettings,
): AgentProxyDraft {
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

/** Returns the active segmented mode shown in the control. */
export function displayedAgentProxyMode(
  proxy: AgentProxySettings,
  draft: AgentProxyDraft,
): AgentProxyMode {
  return draft.choosing ? 'custom' : proxy.mode
}

/** Returns the live validation issue for Custom mode, flagging SOCKS credentials immediately. */
export function liveAgentProxyIssue(
  proxy: AgentProxySettings,
  draft: AgentProxyDraft,
): CustomProxyUrlIssue | null {
  const showingCustom = displayedAgentProxyMode(proxy, draft) === 'custom'
  if (!showingCustom) return null
  const immediate = checkCustomProxyUrl(draft.url)
  return (
    draft.urlIssue ??
    (immediate === 'socks-credentials' || immediate === 'path-query-fragment' ? immediate : null)
  )
}

/** Updates the URL draft, immediately surfacing SOCKS-credentials and path/query/fragment issues. */
export function updateAgentProxyUrl(draft: AgentProxyDraft, nextUrl: string): AgentProxyDraft {
  const issue = checkCustomProxyUrl(nextUrl)
  if (issue === 'socks-credentials' || issue === 'path-query-fragment') {
    return { ...draft, url: nextUrl, urlIssue: issue }
  }
  return { ...draft, url: nextUrl, urlIssue: null }
}

/** Updates the NO_PROXY draft input. */
export function updateAgentProxyNoProxy(
  draft: AgentProxyDraft,
  nextNoProxy: string,
): AgentProxyDraft {
  return { ...draft, noProxy: nextNoProxy }
}

/** Validates and prepares a custom proxy save; returns null nextSetting when invalid or unchanged. */
export function saveAgentProxyDraft(
  draft: AgentProxyDraft,
  current: AgentProxySettings,
): AgentProxyTransition {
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
  const cleanDraft: AgentProxyDraft = {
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

/** Handles selecting one of the three per-agent proxy modes. */
export function chooseAgentProxyMode(
  draft: AgentProxyDraft,
  current: AgentProxySettings,
  mode: AgentProxyMode,
): AgentProxyTransition {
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
    const saved = saveAgentProxyDraft(draft, current)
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

/** Status notice displayed beneath the per-agent proxy control. */
export type AgentProxyStatusNotice =
  | { kind: 'follow-global-custom'; redactedUrl: string }
  | { kind: 'follow-environment' }
  | { kind: 'direct' }
  | { kind: 'custom-socks-credentials' }
  | { kind: 'custom-path-query-fragment' }
  | { kind: 'custom-invalid' }
  | { kind: 'custom-draft' }
  | { kind: 'custom-active' }

/** Computes the status notice for Settings > Agents > <Agent> > Proxy. */
export function agentProxyStatusNotice(
  globalProxy: ProxySettings,
  agentProxy: AgentProxySettings,
  draft: AgentProxyDraft,
): AgentProxyStatusNotice {
  const shown = displayedAgentProxyMode(agentProxy, draft)
  if (shown === 'follow') {
    if (globalProxy.mode === 'custom') {
      return {
        kind: 'follow-global-custom',
        redactedUrl: redactProxyCredentials(globalProxy.url),
      }
    }
    return { kind: 'follow-environment' }
  }
  if (shown === 'direct') return { kind: 'direct' }
  const issue = liveAgentProxyIssue(agentProxy, draft)
  if (issue === 'socks-credentials') return { kind: 'custom-socks-credentials' }
  if (issue === 'path-query-fragment') return { kind: 'custom-path-query-fragment' }
  if (issue === 'invalid') return { kind: 'custom-invalid' }
  if (agentProxy.mode !== 'custom') return { kind: 'custom-draft' }
  return { kind: 'custom-active' }
}
