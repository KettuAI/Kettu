// What keeps the side panel's browser to plain web pages: one partition for every session, with
// every permission refused, downloads stopped, and requests to Kettu's own surfaces cancelled.

import type { OnBeforeRequestListenerDetails, Session, WebContents } from 'electron'
import { isLoopbackOrUnspecifiedHost, normalizeHostName } from '@shared/network-host'
import { refuseRequests } from '../request-filter'

function effectivePort(url: URL): string {
  if (url.port !== '') return url.port
  switch (url.protocol) {
    case 'http:':
    case 'ws:':
      return '80'
    case 'https:':
    case 'wss:':
      return '443'
    default:
      return ''
  }
}

/** A request that never leaves the partition: a local file or one of Kettu's own schemes. */
export function isForbiddenRequest(
  url: string,
  servicePort: number | null,
  extraPorts?: readonly number[],
): boolean {
  const lower = url.trimStart().toLowerCase()
  if (lower.startsWith('file:') || lower.startsWith('kettu-')) return true
  const hasExtra = extraPorts !== undefined && extraPorts.length > 0
  if (servicePort === null && !hasExtra) return false
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (!isLocalHost(parsed.hostname)) return false
  const port = effectivePort(parsed)
  if (port === '') return false
  if (servicePort !== null && port === String(servicePort)) return true
  return hasExtra && extraPorts.some((extra) => port === String(extra))
}

/** Whether a top-level navigation may happen: http(s), and an empty document. */
export function isAllowedNavigation(url: string): boolean {
  return url === 'about:blank' || url === 'about:srcdoc' || isHttp(url)
}

/** Whether an address is one the page may load; the pane only ever asks for these. */
export function isHttp(url: string): boolean {
  try {
    const { protocol } = new URL(url)
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

/** Hosts an agent opens without asking: a dev server on this machine. */
export function isLocalHost(hostname: string): boolean {
  if (isLoopbackOrUnspecifiedHost(hostname)) return true
  const host = normalizeHostName(hostname)
  return host.length > 5 && host.endsWith('.test')
}

/** Whether a parsed address is an http(s) page on a local dev host, or the empty document. */
export function isLocalAddress(url: URL): boolean {
  if (url.href === 'about:blank') return true
  return (url.protocol === 'http:' || url.protocol === 'https:') && isLocalHost(url.hostname)
}

const NEVER_OPENED = new Set([
  'file:',
  'javascript:',
  'data:',
  'blob:',
  'chrome:',
  'chrome-extension:',
  'devtools:',
  'view-source:',
])

/** A scheme that never opens at the top level, whether an agent or the user asks. */
export function isNeverOpened(url: URL): boolean {
  return NEVER_OPENED.has(url.protocol) || url.protocol.startsWith('kettu-')
}

/** The user agent of the Chromium Electron ships, without the token that names Electron. */
export function stripElectronUserAgent(userAgent: string): string {
  return userAgent.replace(/\sElectron\/[\d.]+/g, '')
}

/** Cloudflare's challenge platform, which runs Turnstile's checks. */
const CHALLENGE_URLS = ['https://challenges.cloudflare.com/*']

/**
 * A challenge request's headers with Electron's own user agent in place of the stripped one;
 * a user agent a phone or tablet size set stays as it is.
 */
function challengeHeaders(
  headers: Record<string, string>,
  stripped: string,
  full: string,
): Record<string, string> {
  const key = Object.keys(headers).find((name) => name.toLowerCase() === 'user-agent')
  if (!key || headers[key] !== stripped) return headers
  return { ...headers, [key]: full }
}

export interface BrowserPolicyDeps {
  /** A page asked to download; the pane tells the user and points at the system browser. */
  downloadBlocked(contents: WebContents): void
  /** Observes main-frame request metadata before network send (for redirect method tracking). */
  requestObserved?(details: OnBeforeRequestListenerDetails): void
}

/** The partition's rules, set once for every page. */
export class BrowserPolicy {
  private servicePort: number | null = null
  private externalServicePort: number | null = null
  private localApiPort: number | null = null
  private installed = false

  constructor(
    private readonly session: Session,
    private readonly deps: BrowserPolicyDeps,
  ) {}

  install(): void {
    if (this.installed) return
    this.installed = true
    const full = this.session.getUserAgent()
    const stripped = stripElectronUserAgent(full)
    this.session.setUserAgent(stripped)
    // Turnstile fails a page whose fingerprint is Electron's while its requests claim another
    // Chromium (error 600010), so only its own requests say Electron.
    this.session.webRequest.onBeforeSendHeaders({ urls: CHALLENGE_URLS }, (details, callback) => {
      callback({ requestHeaders: challengeHeaders(details.requestHeaders, stripped, full) })
    })
    this.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    this.session.setPermissionCheckHandler(() => false)
    this.session.setDevicePermissionHandler(() => false)
    this.session.on('will-download', (event, _item, contents) => {
      event.preventDefault()
      this.deps.downloadBlocked(contents)
    })
    refuseRequests(this.session, (details) => {
      this.deps.requestObserved?.(details)
      const extraPorts = [this.externalServicePort, this.localApiPort].filter(
        (port): port is number => port !== null,
      )
      return isForbiddenRequest(
        details.url,
        this.servicePort,
        extraPorts.length > 0 ? extraPorts : undefined,
      )
    })
  }

  /** The artifacts service's port (plus optional external MCP and Local Control API ports), which a page must never reach. */
  setServicePort(
    port: number | null,
    externalPort?: number | null,
    localApiPort?: number | null,
  ): void {
    this.servicePort = port
    if (externalPort !== undefined) this.externalServicePort = externalPort
    if (localApiPort !== undefined) this.localApiPort = localApiPort
  }
}

/** Sends a link meant for a new window to the same page, and opens no window at all. */
export function navigateInPlace(contents: WebContents, url: string): void {
  if (!isAllowedNavigation(url) || url === 'about:srcdoc') return
  void contents.loadURL(url)
}
