// Detects local HTTP media playback failures caused by servers lacking HTTP Range (206 Partial
// Content) support, keeping the built-in browser completely proxy-free.

import type { BrowserCertError, BrowserNotice } from '@shared/browser'
import {
  httpFallbackUrlForSslError,
  isCertErrorDescription,
  isLocalBrowserHost,
  isPrivateOrLocalIpHost,
} from '@shared/browser-address'
import { httpsOriginOf } from './cert-exceptions'
import { isHttp } from './policy'

type RequestKinds = NonNullable<Electron.WebRequestFilter['types']>

/** What media is loaded as: part of a page, or the page itself. */
const MEDIA_KINDS: RequestKinds = ['mainFrame', 'media']

/** What can upload. A kind missing here must not count as one, since its end is not reported. */
const UPLOAD_KINDS: RequestKinds = ['mainFrame', 'subFrame', 'object', 'xhr']

const MEDIA_EXTENSION_RE = /\.(?:mp4|m4v|webm|mov|ogv|mkv|mp3|m4a|wav|ogg|oga|flac|aac|opus)$/i

const RANGE_FAILURE_ERRORS = new Set([
  'ERR_FAILED',
  'ERR_CONTENT_LENGTH_MISMATCH',
  'ERR_REQUEST_RANGE_NOT_SATISFIABLE',
  'ERR_INVALID_RESPONSE',
])

const MAX_TRACKED_RANGE_REQUESTS = 256

/** Chromium net error code for `ERR_FAILED`. */
export const ERR_FAILED_CODE = -2

/** Error string returned to navigation callers when a local server lacks HTTP Range (206) support. */
export const MEDIA_RANGE_UNSUPPORTED_ERROR =
  'This local HTTP server does not support HTTP Range (206) requests required for media playback in the built-in browser.'

/** Whether `url` targets a plain HTTP server on loopback, `.test`, or a private/LAN IP. */
export function isLocalHttpUrl(url: string | null | undefined): url is string {
  if (!url) return false
  const parsed = URL.parse(url)
  if (!parsed || parsed.protocol !== 'http:' || !parsed.hostname) return false
  return isLocalBrowserHost(parsed.hostname) || isPrivateOrLocalIpHost(parsed.hostname)
}

/** Whether `url`'s path ends with a browser-playable audio or video extension. */
export function isMediaUrl(url: string | null | undefined): boolean {
  if (!url) return false
  const parsed = URL.parse(url)
  return parsed !== null && MEDIA_EXTENSION_RE.test(parsed.pathname)
}

function headerValue(
  headers: Record<string, string | string[]> | undefined,
  name: string,
): string | null {
  if (!headers) return null
  const target = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) continue
    if (Array.isArray(value)) return value.join(', ')
    if (typeof value === 'string') return value
  }
  return null
}

function hasRequestHeader(headers: Record<string, string> | undefined, name: string): boolean {
  if (!headers) return false
  const target = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target && typeof value === 'string' && value.trim().length > 0) {
      return true
    }
  }
  return false
}

function isMediaContentType(contentType: string | null): boolean {
  if (!contentType) return false
  const mime = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  return mime.startsWith('video/') || mime.startsWith('audio/')
}

function acceptsByteRanges(headers: Record<string, string | string[]> | undefined): boolean {
  const acceptRanges = headerValue(headers, 'accept-ranges')
  if (!acceptRanges) return false
  return acceptRanges.split(',').some((token) => token.trim().toLowerCase() === 'bytes')
}

/** Whether a response explicitly indicates HTTP byte-range (`206`) support. */
export function supportsHttpRange(
  statusCode: number,
  headers: Record<string, string | string[]> | undefined,
): boolean {
  if (statusCode === 206) return true
  if (headerValue(headers, 'content-range') !== null) return true
  return acceptsByteRanges(headers)
}

/** Whether a `200 OK` response gives no sign of HTTP Range (`206`) support. */
export function lacksHttpRangeSupport(
  statusCode: number,
  headers: Record<string, string | string[]> | undefined,
): boolean {
  return statusCode === 200 && !supportsHttpRange(statusCode, headers)
}

function isRangeFailureError(description: string | undefined, errorCode?: number): boolean {
  if (errorCode === ERR_FAILED_CODE) return true
  if (!description) return false
  const normalized = description.trim().replace(/^net::/i, '')
  return RANGE_FAILURE_ERRORS.has(normalized)
}

/** Electron drops the other kinds before it calls into JavaScript. */
function only(types: RequestKinds): Electron.WebRequestFilter {
  return { urls: ['<all_urls>'], types }
}

/** Whether a request sends a body, which keeps its page alive until the request ends. */
export function isUploadRequest(details: Electron.OnBeforeRequestListenerDetails): boolean {
  if (!UPLOAD_KINDS.some((kind) => kind === details.resourceType)) return false
  const method = details.method?.toUpperCase()
  if (!isHttp(details.url) || method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return false
  }
  return (
    Array.isArray(details.uploadData) &&
    details.uploadData.some((part) => Boolean(part?.file || part?.blobUUID || part?.bytes?.length))
  )
}

interface TabMediaRangeState {
  missingRange: {
    url: string
    rangeRequested: boolean
    resourceType: string
  } | null
  rangeSupportedUrls: Set<string>
}

export interface MediaRangeContents {
  getURL: () => string
  isDestroyed: () => boolean
  executeJavaScript?: (code: string, userGesture?: boolean) => Promise<unknown>
}

export interface MediaRangeTab {
  id: string
  notice: BrowserNotice | null
  pendingCertError: BrowserCertError | null
  loading: boolean
  lastUrl: string | null
  view: { webContents: MediaRangeContents } | null
}

/**
 * Passive per-tab observer for local HTTP media responses so `BrowserViews` can turn silent blank
 * players or generic `ERR_FAILED` errors into an actionable missing-Range (206) notice.
 */
export class LocalMediaRangeTracker {
  private readonly tabs = new Map<string, TabMediaRangeState>()
  private readonly rangeRequests = new Map<number, { tabId: string; url: string }>()
  private notifyUnsupported: ((tabId: string, url: string) => void) | null = null

  private stateOf(tabId: string): TabMediaRangeState {
    let state = this.tabs.get(tabId)
    if (!state) {
      state = { missingRange: null, rangeSupportedUrls: new Set() }
      this.tabs.set(tabId, state)
    }
    return state
  }

  observeSendHeaders(
    tabId: string,
    details: {
      id: number
      url: string
      resourceType?: string
      requestHeaders?: Record<string, string>
    },
  ): void {
    if (details.resourceType !== 'mainFrame' && details.resourceType !== 'media') return
    if (!isLocalHttpUrl(details.url)) return
    if (!hasRequestHeader(details.requestHeaders, 'range')) return
    this.rangeRequests.set(details.id, { tabId, url: details.url })
    if (this.rangeRequests.size > MAX_TRACKED_RANGE_REQUESTS) {
      const oldest = this.rangeRequests.keys().next().value
      if (oldest !== undefined) this.rangeRequests.delete(oldest)
    }
  }

  observeResponseStarted(
    tabId: string,
    details: {
      id: number
      url: string
      resourceType?: string
      statusCode: number
      responseHeaders?: Record<string, string[]>
    },
  ): void {
    if (details.resourceType !== 'mainFrame' && details.resourceType !== 'media') return
    if (!isLocalHttpUrl(details.url)) return
    const contentType = headerValue(details.responseHeaders, 'content-type')
    const isMedia =
      details.resourceType === 'media' || isMediaContentType(contentType) || isMediaUrl(details.url)
    if (!isMedia) return
    const state = this.stateOf(tabId)
    if (supportsHttpRange(details.statusCode, details.responseHeaders)) {
      state.rangeSupportedUrls.add(details.url)
      if (state.missingRange?.url === details.url) state.missingRange = null
      return
    }
    if (lacksHttpRangeSupport(details.statusCode, details.responseHeaders)) {
      state.missingRange = {
        url: details.url,
        rangeRequested: this.rangeRequests.has(details.id),
        resourceType: details.resourceType ?? 'media',
      }
    }
  }

  observeCompleted(requestId: number): void {
    this.rangeRequests.delete(requestId)
  }

  /**
   * Returns the local HTTP media URL when a failed network request matches a previously observed
   * `200 OK` non-Range response (catching blank/grey `MediaDocument` failures without `did-fail-load`).
   */
  observeErrorOccurred(
    tabId: string,
    details: { id: number; url: string; resourceType?: string; error?: string },
  ): string | null {
    const trackedRange = this.rangeRequests.get(details.id)
    this.rangeRequests.delete(details.id)
    if (details.resourceType !== 'media' && details.resourceType !== 'mainFrame') return null
    if (!isLocalHttpUrl(details.url)) return null
    if (!isRangeFailureError(details.error)) return null
    const state = this.tabs.get(tabId)
    if (!state || state.rangeSupportedUrls.has(details.url)) return null
    if (state.missingRange?.url === details.url) return details.url
    if (trackedRange && trackedRange.url === details.url && state.missingRange) return details.url
    return null
  }

  /**
   * Returns `failedUrl` when a main-frame load failure (`ERR_FAILED (-2)` etc.) corresponds to a
   * local HTTP media response lacking HTTP Range (`206`) support.
   */
  matchMainFrameLoadFailure(
    tabId: string,
    failedUrl: string | null,
    description: string,
    errorCode: number,
  ): string | null {
    if (!isLocalHttpUrl(failedUrl)) return null
    if (!isRangeFailureError(description, errorCode)) return null
    const state = this.tabs.get(tabId)
    if (state?.rangeSupportedUrls.has(failedUrl)) return null
    if (state?.missingRange && state.missingRange.url === failedUrl) return failedUrl
    if (state?.missingRange && state.missingRange.resourceType === 'mainFrame') return failedUrl
    return null
  }

  /**
   * Returns `committedUrl` when a finished standalone local HTTP media document previously
   * responded without HTTP Range (`206`) support so `BrowserViews` can inspect `video/audio.error`.
   */
  pendingStandaloneMediaUrl(tabId: string, committedUrl: string | null): string | null {
    if (!isLocalHttpUrl(committedUrl)) return null
    const state = this.tabs.get(tabId)
    if (!state || state.rangeSupportedUrls.has(committedUrl)) return null
    if (state.missingRange?.url !== committedUrl) return null
    return committedUrl
  }

  clearTab(tabId: string): void {
    this.tabs.delete(tabId)
    for (const [id, entry] of this.rangeRequests) {
      if (entry.tabId === tabId) this.rangeRequests.delete(id)
    }
  }

  /** Wires passive Electron `webRequest` hooks without overriding `BrowserPolicy`'s hooks. */
  installWebRequest(
    wr: {
      onBeforeRedirect?: (
        filter: Electron.WebRequestFilter,
        listener: (details: Electron.OnBeforeRedirectListenerDetails) => void,
      ) => void
      onSendHeaders?: (
        filter: Electron.WebRequestFilter,
        listener: (details: {
          id: number
          url: string
          resourceType?: string
          requestHeaders?: Record<string, string>
          webContentsId?: number
        }) => void,
      ) => void
      onResponseStarted?: (
        filter: Electron.WebRequestFilter,
        listener: (details: {
          id: number
          url: string
          resourceType?: string
          statusCode: number
          responseHeaders?: Record<string, string[]>
          webContentsId?: number
        }) => void,
      ) => void
      onCompleted?: (
        filter: Electron.WebRequestFilter,
        listener: (details: { id: number }) => void,
      ) => void
      onErrorOccurred?: (
        filter: Electron.WebRequestFilter,
        listener: (details: {
          id: number
          url: string
          resourceType?: string
          error?: string
          webContentsId?: number
        }) => void,
      ) => void
    },
    hooks: {
      tabIdOf: (contentsId: number | undefined) => string | null
      onBeforeRedirect?: (tabId: string, details: Electron.OnBeforeRedirectListenerDetails) => void
      endUpload: (requestId: number) => void
      onUnsupported: (tabId: string, url: string) => void
    },
  ): void {
    this.notifyUnsupported = hooks.onUnsupported
    if (typeof wr.onBeforeRedirect === 'function' && hooks.onBeforeRedirect) {
      const forwardRedirect = hooks.onBeforeRedirect
      wr.onBeforeRedirect(only(['mainFrame']), (d) => {
        const tabId = hooks.tabIdOf(d.webContentsId)
        if (tabId) forwardRedirect(tabId, d)
      })
    }
    if (typeof wr.onSendHeaders === 'function') {
      wr.onSendHeaders(only(MEDIA_KINDS), (d) => {
        const tabId = hooks.tabIdOf(d.webContentsId)
        if (tabId) this.observeSendHeaders(tabId, d)
      })
    }
    if (typeof wr.onResponseStarted === 'function') {
      wr.onResponseStarted(only(MEDIA_KINDS), (d) => {
        const tabId = hooks.tabIdOf(d.webContentsId)
        if (tabId) this.observeResponseStarted(tabId, d)
      })
    }
    if (typeof wr.onCompleted === 'function') {
      wr.onCompleted(only([...MEDIA_KINDS, ...UPLOAD_KINDS]), (d) => {
        this.observeCompleted(d.id)
        hooks.endUpload(d.id)
      })
    }
    if (typeof wr.onErrorOccurred === 'function') {
      wr.onErrorOccurred(only([...MEDIA_KINDS, ...UPLOAD_KINDS]), (d) => {
        hooks.endUpload(d.id)
        const tabId = hooks.tabIdOf(d.webContentsId)
        if (!tabId) return
        const failedMediaUrl = this.observeErrorOccurred(tabId, d)
        if (failedMediaUrl) hooks.onUnsupported(tabId, failedMediaUrl)
      })
    }
  }

  /** Applies a `media-range-unsupported` notice to `tab` unless superseded by a cert error. */
  applyUnsupported(
    tab: MediaRangeTab | undefined,
    url: string,
    disableAnnotate: () => void,
    emit: () => void,
  ): void {
    if (!tab || tab.notice?.kind === 'cert-error') return
    if (tab.notice?.kind === 'media-range-unsupported' && tab.notice.url === url) return
    disableAnnotate()
    tab.notice = { kind: 'media-range-unsupported', url }
    tab.loading = false
    emit()
  }

  /**
   * Checks whether a finished standalone local HTTP media document ended with a player error after
   * a non-Range `200 OK` response, avoiding a silent blank/grey Chromium player.
   */
  checkStandaloneError(tab: MediaRangeTab, contents: MediaRangeContents): void {
    if (tab.notice !== null || typeof contents.executeJavaScript !== 'function') return
    const mediaUrl = this.pendingStandaloneMediaUrl(tab.id, contents.getURL())
    if (!mediaUrl) return
    void contents
      .executeJavaScript('Boolean(document.querySelector("video, audio")?.error)', true)
      .then((hasError) => {
        if (!hasError || tab.view?.webContents !== contents || contents.isDestroyed()) return
        if (contents.getURL() !== mediaUrl) return
        this.notifyUnsupported?.(tab.id, mediaUrl)
      })
      .catch(() => {})
  }

  /** Resolves a main-frame load failure onto `tab` and returns the navigation error text. */
  applyMainFrameLoadFailure(
    tab: MediaRangeTab,
    validatedURL: string,
    description: string,
    code: number,
  ): string {
    const resolved = resolveMainFrameLoadFailure(
      this,
      tab.id,
      tab.pendingCertError,
      validatedURL || tab.lastUrl,
      description,
      code,
    )
    if (resolved.clearPendingCert) tab.pendingCertError = null
    tab.notice = resolved.notice
    return resolved.error
  }

  /** Chooses the best `http(s)` URL to open externally, preferring a media-range notice URL. */
  externalUrlOf(
    tab: Pick<MediaRangeTab, 'notice' | 'view' | 'lastUrl'> | null | undefined,
    isHttpUrl: (url: string) => boolean,
  ): string | null {
    return resolveExternalBrowserUrl(
      tab?.notice,
      tab?.view?.webContents.getURL(),
      tab?.lastUrl,
      isHttpUrl,
    )
  }
}

/** Chooses the best `http(s)` URL to open externally, preferring a media-range notice URL. */
export function resolveExternalBrowserUrl(
  notice: BrowserNotice | null | undefined,
  liveUrl: string | undefined,
  lastUrl: string | null | undefined,
  isHttpUrl: (url: string) => boolean,
): string | null {
  const noticeUrl = notice?.kind === 'media-range-unsupported' ? notice.url : null
  if (noticeUrl && isHttpUrl(noticeUrl)) return noticeUrl
  if (liveUrl && isHttpUrl(liveUrl)) return liveUrl
  if (lastUrl && isHttpUrl(lastUrl)) return lastUrl
  return null
}

/** Whether a tab notice blocks interactive page actions such as element annotation. */
export function isBlockingBrowserNotice(notice: BrowserNotice | null | undefined): boolean {
  return (
    notice?.kind === 'load-failed' ||
    notice?.kind === 'media-range-unsupported' ||
    notice?.kind === 'cert-error' ||
    notice?.kind === 'crashed' ||
    notice?.kind === 'unresponsive'
  )
}

/** Maps a main-frame load failure to a cert, missing-Range media, or generic load-failed notice. */
export function resolveMainFrameLoadFailure(
  tracker: LocalMediaRangeTracker,
  tabId: string,
  pendingCert: BrowserCertError | null,
  failedUrl: string | null,
  description: string,
  code: number,
): { notice: BrowserNotice; error: string; clearPendingCert: boolean } {
  if (
    pendingCert &&
    (isCertErrorDescription(description, code) ||
      (failedUrl !== null && httpsOriginOf(failedUrl) === pendingCert.origin))
  ) {
    return {
      notice: { kind: 'cert-error', error: pendingCert },
      error: description,
      clearPendingCert: false,
    }
  }
  const mediaRangeUrl = tracker.matchMainFrameLoadFailure(tabId, failedUrl, description, code)
  if (mediaRangeUrl) {
    return {
      notice: { kind: 'media-range-unsupported', url: mediaRangeUrl },
      error: MEDIA_RANGE_UNSUPPORTED_ERROR,
      clearPendingCert: true,
    }
  }
  const httpFallbackUrl = httpFallbackUrlForSslError(failedUrl, description, code)
  return {
    notice: {
      kind: 'load-failed',
      description,
      ...(httpFallbackUrl ? { httpFallbackUrl } : {}),
    },
    error: description,
    clearPendingCert: true,
  }
}
