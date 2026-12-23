// Isolated per-frame protocol and guards for Tier-2 GenUI HTML micro-apps and the own pages of
// plugins, which differ only in their policy and size. Each rendered HTML document gets a one-off `kettu-genui://<random-host>/` URL bound strictly to the
// requesting `webContents`, served with an offline CSP + `sandbox allow-scripts` response header so
// it neither triggers the subframe guard's `about:srcdoc` revocation nor inherits the packaged
// window's `script-src 'self'` CSP.

import { randomBytes } from 'node:crypto'
import type {
  CustomScheme,
  OnBeforeRequestListenerDetails,
  Session,
  WebContents,
  WebFrameMain,
} from 'electron'
import { ARTIFACT_PERMISSIONS_POLICY } from '@shared/artifact-policy'
import { GENUI_FRAME_MAX_HTML_BYTES, GENUI_SANDBOX_CSP } from '@shared/genui'
import {
  NO_CONNECTIONS,
  PLUGIN_FRAME_DOCUMENT_BYTES,
  PLUGIN_FRAME_HEADER_CSP,
} from '@shared/plugin-frame/policy'
import { onPageGone } from '../page-cleanup'
import { refuseRequests } from '../request-filter'

export const GENUI_SCHEME = 'kettu-genui'

const GENUI_HOST = /^[0-9a-f]{32}$/
const MAX_URL_CHARS = 2_048
/** Upper bound of live registered GenUI frames per window to cap memory use. */
export const MAX_GENUI_FRAMES_PER_WINDOW = 128

/** Standard, secure custom scheme giving each GenUI card its own isolated origin. */
export const genUiScheme: CustomScheme = {
  scheme: GENUI_SCHEME,
  privileges: {
    standard: true,
    secure: true,
  },
}

/**
 * Response Content-Security-Policy for isolated GenUI frames: enforces an opaque sandbox origin
 * (`allow-scripts` only, no `allow-same-origin`, forms, popups, modals, or downloads) and strict
 * offline execution independent of the host window's CSP.
 */
export const GENUI_FRAME_CSP = `sandbox allow-scripts; ${GENUI_SANDBOX_CSP}`

/** What a frame shows: a card of an agent's reply, or a plugin's own page. */
export type GenUiFrameKind = 'card' | 'plugin'

const MAX_BYTES: Readonly<Record<GenUiFrameKind, number>> = {
  card: GENUI_FRAME_MAX_HTML_BYTES,
  plugin: PLUGIN_FRAME_DOCUMENT_BYTES,
}

/** Security headers returned on every `kettu-genui://` response. */
export function genUiHeaders(
  contentType = 'text/html; charset=utf-8',
  kind: GenUiFrameKind = 'card',
): Record<string, string> {
  return {
    'Content-Type': contentType,
    'Content-Security-Policy': kind === 'plugin' ? PLUGIN_FRAME_HEADER_CSP : GENUI_FRAME_CSP,
    ...(kind === 'plugin' ? NO_CONNECTIONS : {}),
    'Permissions-Policy': ARTIFACT_PERMISSIONS_POLICY,
    'Cross-Origin-Resource-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
  }
}

/** The 32-hex host of a `kettu-genui://` URL or origin, or null for anything else. */
export function genUiHost(url: string | undefined | null): string | null {
  const parsed = url ? URL.parse(url) : null
  if (!parsed || parsed.protocol !== `${GENUI_SCHEME}:`) return null
  return GENUI_HOST.test(parsed.host) ? parsed.host : null
}

/**
 * The 32-hex host only when `url` is the exact document root `kettu-genui://<host>/` with no
 * subpath, query, or fragment.
 */
export function genUiExactUrlHost(url: string | undefined | null): string | null {
  const parsed = url ? URL.parse(url) : null
  if (!parsed || parsed.protocol !== `${GENUI_SCHEME}:`) return null
  if (!GENUI_HOST.test(parsed.host)) return null
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') return null
  return parsed.host
}

interface GenUiFrameEntry {
  owner: WebContents
  html: string
  kind: GenUiFrameKind
}

/**
 * Registry of in-memory isolated GenUI HTML documents, each bound to a single `WebContents` and
 * freed on explicit close, main-frame reload/navigation, or window destruction.
 */
export class GenUiFrames {
  private readonly entries = new Map<string, GenUiFrameEntry>()
  private readonly byOwner = new WeakMap<WebContents, Set<string>>()
  private readonly watched = new WeakSet<WebContents>()

  constructor(private readonly maxPerWindow = MAX_GENUI_FRAMES_PER_WINDOW) {}

  get size(): number {
    return this.entries.size
  }

  /** Registers an HTML document for `contents` and returns its unique `kettu-genui://<host>/` URL. */
  open(contents: WebContents, html: unknown, kind: GenUiFrameKind = 'card'): string {
    if (contents.isDestroyed()) throw new Error('Window is no longer available')
    if (typeof html !== 'string' || html.length === 0) {
      throw new Error('GenUI frame HTML must be a non-empty string')
    }
    if (Buffer.byteLength(html, 'utf8') > MAX_BYTES[kind]) {
      throw new Error(`GenUI frame HTML exceeds ${MAX_BYTES[kind]} bytes`)
    }
    this.watch(contents)

    let host = randomBytes(16).toString('hex')
    while (this.entries.has(host)) host = randomBytes(16).toString('hex')

    let owned = this.byOwner.get(contents)
    if (!owned) {
      owned = new Set()
      this.byOwner.set(contents, owned)
    }
    while (owned.size >= this.maxPerWindow) {
      const oldest = owned.values().next().value
      if (oldest === undefined) break
      owned.delete(oldest)
      this.entries.delete(oldest)
    }

    this.entries.set(host, { owner: contents, html, kind })
    owned.add(host)
    return `${GENUI_SCHEME}://${host}/`
  }

  /** Frees and revokes a GenUI frame URL owned by `contents`; ignores URLs owned by other windows. */
  close(contents: WebContents, url: unknown): void {
    if (typeof url !== 'string' || url.length > MAX_URL_CHARS) {
      throw new Error('Not a GenUI frame URL')
    }
    const host = genUiHost(url)
    if (!host) return
    const entry = this.entries.get(host)
    if (!entry || entry.owner !== contents) return
    this.entries.delete(host)
    this.byOwner.get(contents)?.delete(host)
  }

  /** Revokes and frees every GenUI frame registered for `contents`. */
  clear(contents: WebContents): void {
    const owned = this.byOwner.get(contents)
    if (!owned) return
    for (const host of owned) this.entries.delete(host)
    owned.clear()
    this.byOwner.delete(contents)
  }

  /** Ensures `contents` releases all its registered GenUI frames on reload or destruction. */
  watch(contents: WebContents): void {
    if (this.watched.has(contents)) return
    this.watched.add(contents)
    contents.on('did-navigate', () => this.clear(contents))
    onPageGone(contents, () => this.clear(contents))
  }

  /** Whether `url` is an active isolated GenUI frame root URL registered for `contents`. */
  isOpenedIn(contents: WebContents, url: string): boolean {
    if (contents.isDestroyed()) return false
    const host = genUiExactUrlHost(url)
    return host !== null && this.entries.get(host)?.owner === contents
  }

  /** Returns the stored HTML for `host` while its owning window is still alive. */
  htmlOf(host: string): string | undefined {
    const entry = this.entries.get(host)
    if (!entry || entry.owner.isDestroyed()) return undefined
    return entry.html
  }

  kindOf(host: string): GenUiFrameKind | undefined {
    return this.entries.get(host)?.kind
  }

  /** Whether `frame` is a plugin's own page, or a frame inside one. */
  isPluginFrame(frame: WebFrameMain | null | undefined): boolean {
    const host = frameGenUi(frame)
    return host !== null && this.kindOf(host) === 'plugin'
  }

  /** Whether app shortcuts typed in `frame` go to the app: in a card and in a plugin's page. */
  passesKeys(frame: WebFrameMain | null | undefined): boolean {
    const host = frameGenUi(frame)
    return host !== null && this.kindOf(host) !== undefined
  }
}

function answerStatus(status: number): Response {
  return new Response(status === 404 ? 'Not found' : null, {
    status,
    headers: genUiHeaders('text/plain; charset=utf-8'),
  })
}

/** Answers one request on the `kettu-genui` protocol with strict method, path, and CSP checks. */
export function respondGenUi(
  request: Request,
  frames: Pick<GenUiFrames, 'htmlOf' | 'kindOf'>,
): Response {
  if (request.method !== 'GET') return answerStatus(405)
  const host = genUiExactUrlHost(request.url)
  if (!host) return answerStatus(404)
  const html = frames.htmlOf(host)
  if (html === undefined) return answerStatus(404)
  return new Response(html, {
    status: 200,
    headers: genUiHeaders(undefined, frames.kindOf(host)),
  })
}

/** The GenUI frame host a frame belongs to, walking ancestors by URL and origin. */
export function frameGenUi(frame: WebFrameMain | null | undefined): string | null {
  try {
    for (let at = frame ?? null; at; at = at.parent) {
      const host = genUiHost(at.url) ?? genUiHost(at.origin)
      if (host) return host
    }
  } catch {
    // A frame whose document went away mid-walk.
  }
  return null
}

export interface GenUiRequestSource {
  initiatorOrigin?: string
  frame?: WebFrameMain | null
}

/** The GenUI frame host a request originates from, or null for non-GenUI requests. */
export function requestingGenUi(source: GenUiRequestSource): string | null {
  return genUiHost(source.initiatorOrigin) ?? frameGenUi(source.frame)
}

/** Whether a loaded GenUI frame may issue a subresource request to `url` (offline: data/blob only). */
export function mayGenUiRequest(url: string): boolean {
  const parsed = URL.parse(url)
  if (!parsed) return false
  return parsed.protocol === 'data:' || parsed.protocol === 'blob:'
}

/**
 * Whether a request to a `kettu-genui://` URL may proceed: only an initial direct subframe load
 * (`GET`, `subFrame`, direct child of `mainFrame`) inside the exact window that registered it.
 */
export function mayLoadGenUiUrl(
  details: Pick<
    OnBeforeRequestListenerDetails,
    'url' | 'method' | 'resourceType' | 'webContents' | 'frame'
  >,
  frames: Pick<GenUiFrames, 'isOpenedIn'>,
): boolean {
  if (details.method !== 'GET' || details.resourceType !== 'subFrame') return false
  const contents = details.webContents
  if (!contents || !frames.isOpenedIn(contents, details.url)) return false
  try {
    const frame = details.frame
    if (!frame || frame.parent !== contents.mainFrame) return false
    return frameGenUi(frame) === null
  } catch {
    return false
  }
}

/**
 * Enforces network isolation for GenUI frames: blocks all non-data/blob outbound requests from any
 * GenUI frame, and blocks cross-window or non-subframe loads of `kettu-genui://` URLs.
 */
export function filterGenUiRequests(
  session: Session,
  frames: Pick<GenUiFrames, 'isOpenedIn'>,
): void {
  refuseRequests(session, (details) => {
    if (requestingGenUi(details) !== null) {
      return !mayGenUiRequest(details.url)
    }
    if (details.url.startsWith(`${GENUI_SCHEME}:`)) {
      return !mayLoadGenUiUrl(details, frames)
    }
    return false
  })
}

/** Prevents a committed GenUI frame from navigating away to any other document or origin. */
export function guardGenUiFrames(contents: WebContents): void {
  contents.on('will-frame-navigate', (details) => {
    const frame = details.frame
    if (details.isMainFrame || details.isSameDocument || !frame) return
    if (frameGenUi(frame) !== null) details.preventDefault()
  })
}

/** Installs the `kettu-genui` protocol handler and request filter on `session`. */
export function serveGenUiFrames(session: Session, frames: GenUiFrames): void {
  session.protocol.handle(GENUI_SCHEME, (request) => respondGenUi(request, frames))
  filterGenUiRequests(session, frames)
}
