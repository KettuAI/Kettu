// Tracks main-frame POST form submissions and body-preserving 307/308 redirects across origin
// approval prompts so an approved request is never silently downgraded to a bodyless GET, and
// forwards popup `postBody` data when Electron hands it to `setWindowOpenHandler`.

import type { LoadURLOptions, PostBody } from 'electron'

const FORM_POST_TTL_MS = 5_000
const REQUEST_TTL_MS = 30_000

export type OriginNavSource = 'will-navigate' | 'will-redirect'

export interface PendingOriginNav {
  url: string
  source: OriginNavSource
  resubmitRequired: boolean
  decidedByRedirectStatus: boolean
}

interface TabNavState {
  mainFrameId: string | null
  lastFormPost: { url: string; at: number } | null
  lastMainRequest: { url: string; method: string | null; hasBody: boolean; at: number } | null
  lastMainRedirect: {
    url: string
    statusCode: number
    method: string | null
    preservesBody: boolean
    at: number
  } | null
  pending: PendingOriginNav | null
}

function normalizeMethod(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim().toUpperCase()
  return trimmed.length > 0 ? trimmed : null
}

function stripHash(url: string): string {
  const hash = url.indexOf('#')
  return hash >= 0 ? url.slice(0, hash) : url
}

function sameNavigationUrl(a: string, b: string): boolean {
  if (a === b) return true
  const left = stripHash(a)
  const right = stripHash(b)
  if (left === right) return true
  try {
    return stripHash(new URL(left).href) === stripHash(new URL(right).href)
  } catch {
    return false
  }
}

function stripHeaderCrLf(value: string): string {
  return value.replace(/[\r\n]+/g, '').trim()
}

/**
 * Determines whether an Electron navigation/redirect event targets the main frame.
 * Defaults to `true` (fail-closed) when `isMainFrame` is omitted so unapproved origins can never
 * slip past main-frame origin checks.
 */
export function isMainFrameEvent(event: unknown, isMainFrameArg?: unknown): boolean {
  if (typeof isMainFrameArg === 'boolean') return isMainFrameArg
  if (event && typeof event === 'object') {
    const candidate = (event as { isMainFrame?: unknown }).isMainFrame
    if (typeof candidate === 'boolean') return candidate
  }
  return true
}

/** Builds `webContents.loadURL` options preserving a popup's `postBody` and Content-Type header. */
export function loadOptionsForPostBody(postBody?: PostBody): LoadURLOptions | undefined {
  if (!postBody || !Array.isArray(postBody.data) || postBody.data.length === 0) return undefined
  const baseType = stripHeaderCrLf(postBody.contentType ?? '')
  const boundary = postBody.boundary ? stripHeaderCrLf(postBody.boundary) : ''
  let contentType = baseType
  if (contentType && boundary && !/;\s*boundary=/i.test(contentType)) {
    contentType = `${contentType}; boundary=${boundary}`
  }
  return {
    postData: postBody.data,
    ...(contentType ? { extraHeaders: `Content-Type: ${contentType}` } : {}),
  }
}

/** Message reported to the agent when an origin was approved for a non-replayable POST/307/308. */
export function formResubmitMessage(origin: string): string {
  return `Allowed ${origin}, but the blocked request was a form submission (or body-preserving redirect) whose body cannot be replayed automatically. Submit the form again now that ${origin} is allowed.`
}

/** Error message when an origin request is denied or unanswered. */
export function originRefusalMessage(origin: string, decision: 'deny' | 'timeout'): string {
  return decision === 'deny'
    ? `The user did not allow ${origin}.`
    : `${origin} was not opened: the user did not answer in time.`
}

/**
 * Classifies a `will-navigate` / `will-redirect` event against scheme rules, subframe exemption
 * (#11133), and strict-origin gating so `BrowserViews.wire` stays concise.
 */
export function classifyNavigationGuard(params: {
  url: string
  source: OriginNavSource
  isMainFrame: boolean
  isAllowedScheme: (url: string) => boolean
  needsAsking: () => boolean
  agentDrives: () => boolean
}): 'block-scheme' | 'ask-origin' | 'allow' {
  if (!params.isAllowedScheme(params.url)) return 'block-scheme'
  if (params.source === 'will-redirect' && !params.isMainFrame) return 'allow'
  if (!params.needsAsking() || !params.agentDrives()) return 'allow'
  return 'ask-origin'
}

/** Tracks per-tab main-frame POST/redirect state so origin approval knows when replay is unsafe. */
export class NavigationReplayTracker {
  private readonly tabs = new Map<string, TabNavState>()

  private stateOf(tabId: string): TabNavState {
    let state = this.tabs.get(tabId)
    if (!state) {
      state = {
        mainFrameId: null,
        lastFormPost: null,
        lastMainRequest: null,
        lastMainRedirect: null,
        pending: null,
      }
      this.tabs.set(tabId, state)
    }
    return state
  }

  /** Observes CDP Page events to detect main-frame form POST submissions before or during prompts. */
  observeCdp(
    tabId: string,
    method: string,
    params: Record<string, unknown>,
    now = Date.now(),
  ): void {
    if (method === 'Page.frameNavigated') {
      const frame = (params.frame ?? {}) as Record<string, unknown>
      if (frame.parentId === undefined && typeof frame.id === 'string' && frame.id.length > 0) {
        this.stateOf(tabId).mainFrameId = frame.id
      }
      return
    }
    if (method !== 'Page.frameRequestedNavigation') return
    const state = this.stateOf(tabId)
    const frameId = typeof params.frameId === 'string' ? params.frameId : null
    const disposition = typeof params.disposition === 'string' ? params.disposition : ''
    const isMain =
      state.mainFrameId !== null
        ? frameId === null || frameId === state.mainFrameId
        : disposition === '' || disposition === 'currentTab'
    if (!isMain) return
    const reason = typeof params.reason === 'string' ? params.reason : ''
    const url = typeof params.url === 'string' ? params.url : ''
    if (reason === 'formSubmissionPost' && url.length > 0) {
      state.lastFormPost = { url, at: now }
      if (
        state.pending &&
        state.pending.source === 'will-navigate' &&
        sameNavigationUrl(state.pending.url, url)
      ) {
        state.pending.resubmitRequired = true
      }
      return
    }
    if (reason.length > 0) {
      state.lastFormPost = null
    }
  }

  /** Records main-frame request method/body from `webRequest.onBeforeRequest`. */
  observeBeforeRequest(
    tabId: string,
    details: { url: string; method?: string; resourceType?: string; uploadData?: unknown[] },
    now = Date.now(),
  ): void {
    if (details.resourceType !== 'mainFrame') return
    const state = this.stateOf(tabId)
    state.lastMainRequest = {
      url: details.url,
      method: normalizeMethod(details.method),
      hasBody: Array.isArray(details.uploadData) && details.uploadData.length > 0,
      at: now,
    }
  }

  /**
   * Records main-frame redirects from `webRequest.onBeforeRedirect`.
   * For 307/308, preserves body unless the method is known to be GET or HEAD; when the redirect's
   * method is missing, falls back to the tab's recent `onBeforeRequest` method and fails safe
   * (requires resubmit) if neither proves GET/HEAD.
   */
  observeBeforeRedirect(
    tabId: string,
    details: {
      url?: string
      redirectURL?: string
      method?: string
      statusCode?: number
      resourceType?: string
    },
    now = Date.now(),
  ): void {
    if (details.resourceType !== 'mainFrame') return
    const redirectURL = typeof details.redirectURL === 'string' ? details.redirectURL : ''
    if (!redirectURL) return
    const state = this.stateOf(tabId)
    const statusCode = typeof details.statusCode === 'number' ? details.statusCode : 0
    const method = normalizeMethod(details.method)
    let preservesBody = false
    if (statusCode === 307 || statusCode === 308) {
      if (method === 'GET' || method === 'HEAD') {
        preservesBody = false
      } else if (method !== null) {
        preservesBody = true
      } else {
        const req = state.lastMainRequest
        const freshGetOrHead =
          req !== null &&
          now - req.at <= REQUEST_TTL_MS &&
          (req.method === 'GET' || req.method === 'HEAD') &&
          !req.hasBody
        preservesBody = !freshGetOrHead
      }
    }
    state.lastMainRedirect = {
      url: redirectURL,
      statusCode,
      method,
      preservesBody,
      at: now,
    }
    if (
      state.pending &&
      state.pending.source === 'will-redirect' &&
      sameNavigationUrl(state.pending.url, redirectURL)
    ) {
      if (preservesBody) {
        state.pending.resubmitRequired = true
        state.pending.decidedByRedirectStatus = true
      } else if (
        statusCode === 301 ||
        statusCode === 302 ||
        statusCode === 303 ||
        statusCode === 307 ||
        statusCode === 308
      ) {
        state.pending.resubmitRequired = false
        state.pending.decidedByRedirectStatus = true
      }
    }
  }

  /** Captures whether an origin-gated navigation requires resubmit; stays live for late events. */
  beginOriginPrompt(
    tabId: string,
    source: OriginNavSource,
    url: string,
    now = Date.now(),
  ): PendingOriginNav {
    const state = this.stateOf(tabId)
    let resubmitRequired = false
    let decidedByRedirectStatus = false
    if (source === 'will-navigate') {
      const post = state.lastFormPost
      if (post && now - post.at <= FORM_POST_TTL_MS && sameNavigationUrl(post.url, url)) {
        resubmitRequired = true
      }
    } else {
      const redirect = state.lastMainRedirect
      if (redirect && now - redirect.at <= REQUEST_TTL_MS && sameNavigationUrl(redirect.url, url)) {
        resubmitRequired = redirect.preservesBody
        decidedByRedirectStatus = true
      } else {
        const req = state.lastMainRequest
        if (
          req &&
          now - req.at <= REQUEST_TTL_MS &&
          ((req.method !== null && req.method !== 'GET' && req.method !== 'HEAD') || req.hasBody)
        ) {
          resubmitRequired = true
        }
      }
    }
    const handle: PendingOriginNav = { url, source, resubmitRequired, decidedByRedirectStatus }
    state.pending = handle
    return handle
  }

  endOriginPrompt(tabId: string, handle: PendingOriginNav): void {
    const state = this.tabs.get(tabId)
    if (state && state.pending === handle) state.pending = null
  }

  clearNavigation(tabId: string): void {
    const state = this.tabs.get(tabId)
    if (!state) return
    state.lastFormPost = null
    state.lastMainRequest = null
    state.lastMainRedirect = null
  }

  forget(tabId: string): void {
    this.tabs.delete(tabId)
  }
}
