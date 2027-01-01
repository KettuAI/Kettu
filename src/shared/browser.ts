import type { ActiveControl, SurfaceControl } from './control'
import { cutText } from './whole-text'

/** The partition every page in the side panel's browser uses, shared by all sessions. */
export const BROWSER_PARTITION = 'persist:kettu-browser'

/** Prefix identifying a New session draft browser context before the first message creates a session. */
export const DRAFT_BROWSER_PREFIX = 'new-session:'

/** Maximum character length for a draft browser context key (`new-session:<projectPath>`). */
export const DRAFT_BROWSER_SESSION_MAX_CHARS = 4_096

/** Whether `id` names a draft New session browser context rather than a persisted session. */
export function isDraftBrowserSession(id: string): boolean {
  return id.startsWith(DRAFT_BROWSER_PREFIX) && id.length > DRAFT_BROWSER_PREFIX.length
}

/**
 * Reconciles active draft browser context keys against previously tracked ones, returning the
 * sorted active list and any stale draft keys that left draft mode and must be closed/reclaimed.
 */
export function reconcileDraftBrowserSessions(
  trackedDrafts: Iterable<string>,
  nextActiveDrafts: Iterable<string>,
): { active: string[]; stale: string[] } {
  const activeSet = new Set<string>()
  for (const id of nextActiveDrafts) {
    if (isDraftBrowserSession(id)) activeSet.add(id)
  }
  const staleSet = new Set<string>()
  for (const id of trackedDrafts) {
    if (isDraftBrowserSession(id) && !activeSet.has(id)) staleSet.add(id)
  }
  return {
    active: [...activeSet].sort(),
    stale: [...staleSet].sort(),
  }
}

/** Where the page sits in the window, in device-independent pixels. */
export interface BrowserBounds {
  x: number
  y: number
  width: number
  height: number
  /** The radius of the page's corners, as the pane's frame for it draws them. */
  radius: number
}

/** The size a page lays out at, in its own CSS pixels. */
export interface BrowserViewport {
  width: number
  height: number
}

/** The sizes a page can be given by name, by an agent's `browser_resize`. */
export const PAGE_SIZE_NAMES = ['desktop', 'tablet', 'phone'] as const
export type PageSizeName = (typeof PAGE_SIZE_NAMES)[number]

/** The size modes the pane's menu offers: native pane fill, or a named device size. */
export const PANE_PAGE_SIZE_MODES = ['fit', ...PAGE_SIZE_NAMES] as const
export type PanePageSizeMode = (typeof PANE_PAGE_SIZE_MODES)[number]

/** A size a page keeps, and whether it lays out there as a phone or a tablet does. */
export interface PageSize extends BrowserViewport {
  /** Which named size it is; custom for a width and height an agent gave. */
  name: PageSizeName | 'custom'
  /** Touch, a mobile browser's user agent and the page's own viewport tag. */
  mobile: boolean
}

export const PAGE_SIZES: Record<PageSizeName, PageSize> = {
  desktop: { name: 'desktop', width: 1280, height: 800, mobile: false },
  tablet: { name: 'tablet', width: 768, height: 1024, mobile: true },
  phone: { name: 'phone', width: 390, height: 844, mobile: true },
}

/**
 * The size the pages an agent uses lay out at until it or the user picks another. It never follows
 * the pane, so the page an agent reads and clicks stays as it is while the user resizes around it.
 */
export const AGENT_VIEWPORT: PageSize = PAGE_SIZES.desktop

/** The sides of a size an agent gives itself, in CSS pixels. */
export const MIN_PAGE_SIDE = 320
export const MAX_PAGE_SIDE = 2560

/** The size `browser_resize`'s arguments ask for, or what is wrong with them. */
export function pageSizeOf(args: Record<string, unknown>): PageSize | { error: string } {
  const size = args.size === null ? undefined : args.size
  const width = args.width === null ? undefined : args.width
  const height = args.height === null ? undefined : args.height
  if (size !== undefined) {
    if (width !== undefined || height !== undefined) {
      return { error: 'Give size, or width and height, not both.' }
    }
    if (!(PAGE_SIZE_NAMES as readonly unknown[]).includes(size)) {
      return { error: 'size must be desktop, tablet or phone.' }
    }
    return PAGE_SIZES[size as PageSizeName]
  }
  const side = (value: unknown): value is number =>
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_PAGE_SIDE &&
    value <= MAX_PAGE_SIDE
  if (width === undefined && height === undefined) {
    return { error: 'Give size (desktop, tablet or phone), or width and height.' }
  }
  if (!side(width) || !side(height)) {
    return {
      error: `width and height must both be whole numbers from ${MIN_PAGE_SIDE} to ${MAX_PAGE_SIDE}.`,
    }
  }
  return { name: 'custom', width, height, mobile: false }
}

/** Whether two sizes lay a page out the same. */
export function samePageSize(a: PageSize | null, b: PageSize | null): boolean {
  if (a === null || b === null) return a === b
  return a.name === b.name && a.width === b.width && a.height === b.height && a.mobile === b.mobile
}

/**
 * Whether a viewport keeps a fixed aspect frame with a caption underneath rather than adapting its
 * height to fill the pane. Only mobile device presets (`tablet`, `phone`) keep fixed aspect frames;
 * desktop and non-mobile custom viewports fill the pane height with no bottom letterbox strip.
 */
export function isFixedFrameViewport(viewport: PageSize | null): viewport is PageSize {
  return viewport !== null && viewport.mobile
}

/**
 * Minimum reported pane side (in window pixels) considered a settled browser frame rather than a
 * transient mount or collapse layout strip.
 */
export const MIN_BROWSER_FRAME_SIDE = 120

/** Minimum docked DevTools slot side (in window pixels) before placing the native DevTools view. */
export const MIN_DEVTOOLS_FRAME_SIDE = 40

/** Default minimum CSS pixel height of the docked DevTools split panel. */
export const MIN_DEVTOOLS_PANEL_HEIGHT = 140

/**
 * Maximum desktop logical viewport height for narrow panes (4:1 relative to 1280px desktop width),
 * preventing extreme aspect ratios from collapsing the scaled page into a sliver.
 */
export const MAX_DESKTOP_VIEWPORT_HEIGHT = PAGE_SIZES.desktop.width * 4

/** Whether `frame` is large enough to represent a settled browser pane rather than a transient strip. */
export function isUsableBrowserFrame(frame: Pick<BrowserBounds, 'width' | 'height'>): boolean {
  return (
    Number.isFinite(frame.width) &&
    Number.isFinite(frame.height) &&
    frame.width >= MIN_BROWSER_FRAME_SIDE &&
    frame.height >= MIN_BROWSER_FRAME_SIDE
  )
}

/** Whether `frame` is large enough to display the docked DevTools native view. */
export function isUsableDevToolsFrame(frame: Pick<BrowserBounds, 'width' | 'height'>): boolean {
  return (
    Number.isFinite(frame.width) &&
    Number.isFinite(frame.height) &&
    frame.width >= MIN_DEVTOOLS_FRAME_SIDE &&
    frame.height >= MIN_DEVTOOLS_FRAME_SIDE
  )
}

/**
 * Minimum CSS pixel height for a browser split pane so its native view keeps at least
 * `minContentSide` window pixels after accounting for renderer zoom and sibling chrome
 * (such as the in-page find bar or DevTools header and expanded console error list).
 */
export function browserSplitMinHeight(
  minContentSide: number,
  chromeHeight: number,
  zoom = 1,
  floorHeight = 0,
): number {
  const safeZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1
  const safeChrome = Number.isFinite(chromeHeight) && chromeHeight > 0 ? Math.ceil(chromeHeight) : 0
  const safeFloor = Number.isFinite(floorHeight) && floorHeight > 0 ? Math.ceil(floorHeight) : 0
  return Math.max(safeFloor, Math.ceil(minContentSide / safeZoom) + safeChrome)
}

/**
 * Maximum logical viewport height allowed for an adaptive-height viewport of `logicalWidth` so
 * extreme narrow aspect ratios never collapse the scaled page into a sliver.
 */
export function maxAdaptiveViewportHeight(logicalWidth: number): number {
  return Math.max(MAX_DESKTOP_VIEWPORT_HEIGHT, Math.round(logicalWidth) * 4)
}

/**
 * The logical desktop viewport that fills `frame` with zero empty space: native `frame` dimensions
 * when the pane is at least `minWidth` (default 1280px) wide, otherwise `minWidth` scaled to fit
 * `frame.width` with its height expanded to cover `frame.height`. Degenerate frames fall back to
 * the default desktop viewport and extreme aspect ratios are clamped so the page never collapses
 * into a narrow strip.
 */
export function desktopViewportFor(
  frame: BrowserBounds,
  minWidth = PAGE_SIZES.desktop.width,
): PageSize {
  const floorWidth = Math.max(
    PAGE_SIZES.desktop.width,
    Number.isFinite(minWidth) ? Math.round(minWidth) : PAGE_SIZES.desktop.width,
  )
  if (!isUsableBrowserFrame(frame)) {
    return { ...PAGE_SIZES.desktop, width: floorWidth }
  }
  const width = Math.round(frame.width)
  const height = Math.round(frame.height)
  if (width >= floorWidth) {
    return {
      name: 'desktop',
      width,
      height: Math.min(height, maxAdaptiveViewportHeight(width)),
      mobile: false,
    }
  }
  const scale = width / floorWidth
  return {
    name: 'desktop',
    width: floorWidth,
    height: Math.min(
      maxAdaptiveViewportHeight(floorWidth),
      Math.max(1, Math.round(height / scale)),
    ),
    mobile: false,
  }
}

/**
 * Resolves a non-mobile custom `browser_resize` request to fill `frame`'s full height without
 * bottom empty space while preserving the requested logical width for desktop breakpoint layout.
 */
export function customViewportFor(
  frame: BrowserBounds,
  requested: Pick<BrowserViewport, 'width' | 'height'>,
): PageSize {
  const logicalWidth = Math.max(MIN_PAGE_SIDE, Math.min(MAX_PAGE_SIDE, Math.round(requested.width)))
  const fallbackHeight = Math.max(
    MIN_PAGE_SIDE,
    Math.min(MAX_PAGE_SIDE, Math.round(requested.height)),
  )
  if (!isUsableBrowserFrame(frame)) {
    return {
      name: 'custom',
      width: logicalWidth,
      height: fallbackHeight,
      mobile: false,
    }
  }
  const frameWidth = Math.round(frame.width)
  const frameHeight = Math.round(frame.height)
  const scale = Math.min(1, frameWidth / logicalWidth)
  return {
    name: 'custom',
    width: logicalWidth,
    height: Math.min(
      maxAdaptiveViewportHeight(logicalWidth),
      Math.max(1, Math.round(frameHeight / scale)),
    ),
    mobile: false,
  }
}

/** The room kept under a page of a fixed size for the line with its size, in CSS pixels. */
export const SIZE_LINE_ROOM = 36

/**
 * Where a page of a fixed size shows in the pane's frame: whole, scaled down to fit and never
 * enlarged, at the top and centred, with `below` of the frame's height kept free under it. `scale`
 * is exact for the box's width, so the page's picture ends where the box does.
 */
export function fitViewport(
  frame: BrowserBounds,
  viewport: BrowserViewport,
  below = 0,
): { bounds: BrowserBounds; scale: number } {
  const room = Math.max(1, frame.height - below)
  // Avoid shrinking width by 1px when a viewport's rounded height already matches `room` at the
  // width-derived scale (e.g. a desktop viewport computed by `desktopViewportFor`).
  const widthScale = Math.min(1, frame.width / viewport.width)
  if (Math.round(viewport.height * widthScale) <= room) {
    const width = Math.max(1, Math.min(frame.width, Math.round(viewport.width * widthScale)))
    const scale = width / viewport.width
    const height = Math.max(1, Math.min(room, Math.round(viewport.height * scale)))
    return {
      bounds: {
        x: frame.x + Math.floor((frame.width - width) / 2),
        y: frame.y,
        width,
        height,
        radius: frame.radius,
      },
      scale,
    }
  }
  const fit = Math.min(1, frame.width / viewport.width, room / viewport.height)
  const width = Math.max(1, Math.floor(viewport.width * fit))
  const scale = width / viewport.width
  const height = Math.max(1, Math.min(room, Math.round(viewport.height * scale)))
  return {
    bounds: {
      x: frame.x + Math.floor((frame.width - width) / 2),
      y: frame.y,
      width,
      height,
      radius: frame.radius,
    },
    scale,
  }
}

/**
 * Fits `viewport` inside `frame`: desktop pages fill the full frame with no bottom caption strip,
 * while fixed-aspect presets (tablet, phone, custom) reserve `sizeLineRoom` below for their size
 * caption.
 */
export function fitPageViewport(
  frame: BrowserBounds,
  viewport: PageSize | null,
  sizeLineRoom = SIZE_LINE_ROOM,
): { bounds: BrowserBounds; scale: number; showSizeLine: boolean } {
  if (!viewport) return { bounds: frame, scale: 1, showSizeLine: false }
  const fixed = isFixedFrameViewport(viewport)
  const { bounds, scale } = fitViewport(frame, viewport, fixed ? sizeLineRoom : 0)
  return { bounds, scale, showSizeLine: fixed }
}

/** Character limits for untrusted certificate metadata forwarded to the renderer. */
export const BROWSER_CERT_LIMITS = {
  url: 2_048,
  name: 256,
  error: 128,
} as const

/** Pending TLS certificate error observed on a built-in browser tab's main-frame load. */
export interface BrowserCertError {
  /** Monotonic positive id identifying this error event so stale clicks are ignored. */
  id: number
  /** URL whose TLS verification failed. */
  url: string
  /** Canonical `https://host[:port]` origin of the failed load. */
  origin: string
  /** Chromium TLS error code without `net::` prefix, e.g. `ERR_CERT_AUTHORITY_INVALID`. */
  error: string
  /** Certificate subject / issued-to summary, empty when unavailable. */
  subject: string
  /** Certificate issuer summary, empty when unavailable. */
  issuer: string
  /** Certificate validity start in Unix milliseconds, or null when unavailable. */
  validStart: number | null
  /** Certificate validity expiry in Unix milliseconds, or null when unavailable. */
  validExpiry: number | null
  /** Canonical uppercase colon-separated SHA-256 fingerprint of the leaf certificate. */
  fingerprint: string
}

/** Active in-memory TLS certificate exception currently granted for an origin in this app run. */
export interface BrowserCertException {
  origin: string
  fingerprint: string
  subject: string
  issuer: string
  validStart: number | null
  validExpiry: number | null
  error: string
}

/**
 * Something the pane says under its header: a download it refused, a page that did not load, a
 * TLS certificate error requiring explicit confirmation, or one whose renderer crashed or stopped
 * responding.
 */
export type BrowserNotice =
  | { kind: 'download-blocked' }
  | { kind: 'form-resubmit'; origin: string }
  | { kind: 'load-failed'; description: string; httpFallbackUrl?: string }
  | { kind: 'media-range-unsupported'; url: string }
  | { kind: 'cert-error'; error: BrowserCertError }
  | { kind: 'crashed' }
  | { kind: 'unresponsive' }

/** What the user answered a request to open a new origin. */
export type BrowserOriginDecision = 'session' | 'project' | 'deny'

export function isOriginDecision(value: unknown): value is BrowserOriginDecision {
  return value === 'session' || value === 'project' || value === 'deny'
}

/** The answer to a request to open a new origin; `timeout` when the user did not answer. */
export type BrowserOriginAnswer = BrowserOriginDecision | 'timeout'

/** How long a call waits for the user to answer a new origin before it fails. */
export const ORIGIN_WAIT_MS = 120_000

/** An origin an agent's page wanted to open, waiting for the user or answered. */
export interface BrowserOriginRequest {
  id: number
  origin: string
  /** null while it waits. */
  decision: BrowserOriginAnswer | null
}

/** The site a page shows, as a step asked for there names it: an http(s) address's host. */
export function siteOf(url: unknown): string | null {
  if (typeof url !== 'string') return null
  const parsed = URL.parse(url)
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return null
  return parsed.host || null
}

/**
 * Canonical form of an http(s) URL for matching an already-open session browser tab:
 * lowercases scheme and host and strips default ports via `URL`, trims redundant trailing slashes
 * on non-root paths, and drops an empty trailing `#` while preserving query strings and non-empty
 * fragments so hash-routed pages and distinct anchors remain separate.
 */
export function canonicalBrowserUrl(url: string | null | undefined): string | null {
  if (!url) return null
  const parsed = URL.parse(url)
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return null
  const pathname =
    parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, '') || '/' : parsed.pathname
  const auth =
    parsed.username || parsed.password
      ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ''}@`
      : ''
  return `${parsed.protocol}//${auth}${parsed.host}${pathname}${parsed.search}${parsed.hash}`
}

/** Whether two http(s) URLs match the same session browser tab destination. */
export function sameBrowserUrl(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const left = canonicalBrowserUrl(a)
  if (left === null) return false
  return left === canonicalBrowserUrl(b)
}

/** An origin without its scheme, as the pane and the thread name it to the user. */
export function originLabel(origin: string): string {
  return origin.replace(/^[a-z]+:\/\//, '') || origin
}

/** A tab in a session's browser, as the strip draws it. */
export interface BrowserTab {
  id: string
  url: string | null
  title: string | null
  loading: boolean
  /** Released to stay within the live limit: it loads again when shown. */
  released: boolean
  /** The tab whose page opened this one as a popup, while that tab is open. */
  opener: string | null
  /** Who opened it, and for the user's, whether they allowed the session's agent to use it. */
  by: 'agent' | 'user'
  allowed: boolean
}

/** The most tabs one session's browser holds. */
export const MAX_SESSION_TABS = 50

/** Character limits for a session browser tab reported to the agent host. */
export const SESSION_BROWSER_TAB_LIMITS = {
  id: 64,
  url: 2_048,
  title: 512,
} as const

/** A session's browser tab reported to the agent host so any client can list and reference it. */
export interface SessionBrowserTab {
  id: string
  url: string | null
  title: string | null
  /** Whether this tab is currently selected in the desktop browser pane. */
  active: boolean
  /** Who opened the tab: the agent or the user. */
  by: 'agent' | 'user'
  /** For a user-opened tab, whether the session's agent is allowed to use it. */
  allowed: boolean
}

function normalizeSessionTabUrl(url: unknown): string | null {
  if (url === null || url === undefined) return null
  if (typeof url !== 'string' || url.length === 0 || url.length > SESSION_BROWSER_TAB_LIMITS.url) {
    return null
  }
  const parsed = URL.parse(url)
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return null
  return url
}

/** Projects desktop `BrowserState` to the concise tab list reported to the agent host. */
export function sessionBrowserTabsOf(
  state: Pick<BrowserState, 'tabs' | 'selected'>,
): SessionBrowserTab[] {
  return state.tabs.slice(0, MAX_SESSION_TABS).map((tab) => ({
    id: tab.id.slice(0, SESSION_BROWSER_TAB_LIMITS.id),
    url: normalizeSessionTabUrl(tab.url),
    title:
      typeof tab.title === 'string' && tab.title.length > 0
        ? cutText(tab.title, SESSION_BROWSER_TAB_LIMITS.title)
        : null,
    active: tab.id === state.selected,
    by: tab.by === 'agent' ? 'agent' : 'user',
    allowed: tab.allowed === true,
  }))
}

/** Whether two reported browser tab lists are identical in order and content. */
export function sameSessionBrowserTabs(
  a: readonly SessionBrowserTab[],
  b: readonly SessionBrowserTab[],
): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!
    const right = b[i]!
    if (
      left.id !== right.id ||
      left.url !== right.url ||
      left.title !== right.title ||
      left.active !== right.active ||
      left.by !== right.by ||
      left.allowed !== right.allowed
    ) {
      return false
    }
  }
  return true
}

/** Validates one reported browser tab from IPC or a remote desktop app; null when malformed. */
export function parseSessionBrowserTab(value: unknown): SessionBrowserTab | null {
  if (!isRecord(value)) return null
  const { id, url, title, active, by, allowed } = value
  if (typeof id !== 'string' || id.length === 0 || id.length > SESSION_BROWSER_TAB_LIMITS.id) {
    return null
  }
  if (url !== null) {
    if (
      typeof url !== 'string' ||
      url.length === 0 ||
      url.length > SESSION_BROWSER_TAB_LIMITS.url
    ) {
      return null
    }
    const parsed = URL.parse(url)
    if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return null
  }
  if (
    title !== null &&
    (typeof title !== 'string' || title.length > SESSION_BROWSER_TAB_LIMITS.title)
  ) {
    return null
  }
  if (typeof active !== 'boolean') return null
  if (by !== 'agent' && by !== 'user') return null
  if (typeof allowed !== 'boolean') return null
  return {
    id,
    url,
    title: title && title.length > 0 ? title : null,
    active,
    by,
    allowed,
  }
}

/** Validates a list of reported browser tabs; null when malformed or exceeding the tab limit. */
export function parseSessionBrowserTabs(value: unknown): SessionBrowserTab[] | null {
  if (!Array.isArray(value) || value.length > MAX_SESSION_TABS) return null
  const out: SessionBrowserTab[] = []
  const seen = new Set<string>()
  for (const item of value) {
    const tab = parseSessionBrowserTab(item)
    if (!tab || seen.has(tab.id)) return null
    seen.add(tab.id)
    out.push(tab)
  }
  return out
}

/**
 * What the pane draws for one session's browser: its tabs, and the selected tab's page in the
 * fields after them.
 */
export interface BrowserState {
  sessionId: string
  tabs: BrowserTab[]
  /** The tab the pane shows; null when the browser has none. */
  selected: string | null
  /** The tab the agent works in; null until it uses one. */
  agentTab: string | null
  url: string | null
  /** Whether the selected tab has a page, which main shows even before it has an address. */
  page: boolean
  /** Whether the selected tab has a loaded, responsive page ready for capture or annotation. */
  pageReady?: boolean
  /** The size the selected tab's page keeps; null when it fills the pane's frame. */
  viewport: PageSize | null
  /** An agent used the selected tab, so at the desktop's size it keeps one rather than filling. */
  agentUsed: boolean
  title: string | null
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
  notice: BrowserNotice | null
  /** Active in-memory TLS certificate exception for the selected tab's current origin, if any. */
  certException: BrowserCertException | null
  /** Who uses the agent's tab in the turn that runs. */
  control: SurfaceControl
  /** A new site that waits for the user, or the answer just given, for the pane's bar. */
  originRequest: BrowserOriginRequest | null
  /** A pending JavaScript dialog on the selected tab while the user browses manually. */
  dialog: BrowserJavaScriptDialog | null
  /** Whether annotation mode is active on the selected tab. */
  annotating: boolean
  /** The active mode captures a dragged region rather than picking an element. */
  annotatingRegion?: true
  /** Display mode of the selected tab's DevTools panel. */
  devtoolsMode: BrowserDevToolsMode
  /** Number of captured console errors on the selected tab. */
  consoleErrorCount: number
}

/** Types of JavaScript dialogs Chromium reports over CDP `Page.javascriptDialogOpening`. */
export const BROWSER_DIALOG_TYPES = ['alert', 'confirm', 'prompt', 'beforeunload'] as const
export type BrowserDialogType = (typeof BROWSER_DIALOG_TYPES)[number]

export function isBrowserDialogType(value: unknown): value is BrowserDialogType {
  return (BROWSER_DIALOG_TYPES as readonly unknown[]).includes(value)
}

/** Character limits for untrusted webpage strings carried through JavaScript dialog IPC. */
export const BROWSER_DIALOG_LIMITS = {
  message: 2_000,
  defaultPrompt: 2_000,
  promptText: 10_000,
  url: 2_048,
} as const

/** Pending JavaScript dialog on a built-in browser tab waiting for manual user response. */
export interface BrowserJavaScriptDialog {
  /** Monotonic positive id identifying this dialog instance so stale answers are ignored. */
  id: number
  /** Tab that triggered the dialog. */
  tabId: string
  type: BrowserDialogType
  /** Plain-text message from the page, clamped to `BROWSER_DIALOG_LIMITS.message`. */
  message: string
  /** Default input value for `prompt` dialogs, clamped to `BROWSER_DIALOG_LIMITS.defaultPrompt`. */
  defaultPrompt: string
  /** Page URL reported with the dialog, used to display the originating site. */
  url: string | null
}

/** Display mode of the built-in browser's DevTools for a tab. */
export const BROWSER_DEVTOOLS_MODES = ['closed', 'docked', 'detached'] as const
export type BrowserDevToolsMode = (typeof BROWSER_DEVTOOLS_MODES)[number]

export function isBrowserDevToolsMode(value: unknown): value is BrowserDevToolsMode {
  return value === 'closed' || value === 'docked' || value === 'detached'
}

/** Snapshot returned when main freezes a browser view behind a renderer overlay. */
export interface BrowserFreezeResult {
  still: string | null
}

/** Snapshot returned when main freezes a docked DevTools view behind a renderer overlay. */
export interface BrowserDevToolsFreezeResult {
  still: string | null
}

/** Options passed to Electron's in-page find on a browser tab. */
export interface BrowserFindOptions {
  forward?: boolean
  /** Electron's `findNext`: true begins a new finding session, false steps within the active one. */
  findNext?: boolean
  matchCase?: boolean
}

/** Builds Electron `findInPage` options: `start` begins a new session (`findNext: true`), `step` continues it (`findNext: false`). */
export function browserFindRequestOptions(
  mode: 'start' | 'step',
  options?: { forward?: boolean; matchCase?: boolean },
): Required<BrowserFindOptions> {
  return {
    forward: mode === 'start' ? true : (options?.forward ?? true),
    findNext: mode === 'start',
    matchCase: Boolean(options?.matchCase),
  }
}

/** Match summary displayed in the built-in browser find bar. */
export interface BrowserFindSummary {
  active: number
  total: number
  settled: boolean
}

export const EMPTY_BROWSER_FIND_SUMMARY: BrowserFindSummary = {
  active: 0,
  total: 0,
  settled: false,
}

const MAX_PENDING_FIND_RESULTS = 16

/**
 * Tracks active and out-of-order `found-in-page` updates for one find bar instance, rejecting
 * stale events from superseded queries while buffering results that arrive before `find()` resolves.
 */
export interface BrowserFindTracker {
  activeRequestId: number | null
  floorRequestId: number
  pendingResults: Map<number, BrowserFindSummary>
}

export function createBrowserFindTracker(): BrowserFindTracker {
  return {
    activeRequestId: null,
    floorRequestId: 0,
    pendingResults: new Map(),
  }
}

/** Invalidates any active search before starting a new query or stopping find. */
export function invalidateBrowserFindTracker(
  tracker: BrowserFindTracker,
  resetFloor = false,
): void {
  if (resetFloor) {
    tracker.floorRequestId = 0
  } else if (tracker.activeRequestId !== null) {
    tracker.floorRequestId = Math.max(tracker.floorRequestId, tracker.activeRequestId)
  }
  tracker.activeRequestId = null
  tracker.pendingResults.clear()
}

/** Discards a late IPC request id whose query or step has already been superseded. */
export function discardBrowserFindRequest(tracker: BrowserFindTracker, requestId: number): void {
  if (requestId > 0) {
    tracker.floorRequestId = Math.max(tracker.floorRequestId, requestId)
    tracker.pendingResults.delete(requestId)
  }
}

/**
 * Binds `requestId` returned by `find()` as the active request and returns the immediate summary
 * update if a matching result was buffered early (or an empty settled summary when `requestId <= 0`).
 */
export function acceptBrowserFindRequest(
  tracker: BrowserFindTracker,
  requestId: number,
): BrowserFindSummary | null {
  if (requestId <= 0) {
    invalidateBrowserFindTracker(tracker)
    return { active: 0, total: 0, settled: true }
  }
  tracker.activeRequestId = requestId
  tracker.floorRequestId = requestId
  const buffered = tracker.pendingResults.get(requestId) ?? null
  for (const id of tracker.pendingResults.keys()) {
    if (id <= requestId) tracker.pendingResults.delete(id)
  }
  return buffered
}

/**
 * Applies a `found-in-page` event to `tracker`. Returns the updated summary when it belongs to
 * the active request, `{ closed: true }` when main closed find, or `null` when buffered or stale.
 */
export function applyBrowserFindResult(
  tracker: BrowserFindTracker,
  result: Pick<
    BrowserFindResult,
    'requestId' | 'activeMatchOrdinal' | 'matches' | 'finalUpdate' | 'closed'
  >,
):
  | { closed: true; summary: BrowserFindSummary }
  | { closed: false; summary: BrowserFindSummary }
  | null {
  if (result.closed) {
    invalidateBrowserFindTracker(tracker, true)
    return { closed: true, summary: EMPTY_BROWSER_FIND_SUMMARY }
  }
  const next: BrowserFindSummary = {
    active: result.activeMatchOrdinal,
    total: result.matches,
    settled: result.finalUpdate,
  }
  if (tracker.activeRequestId !== null && result.requestId === tracker.activeRequestId) {
    return { closed: false, summary: next }
  }
  const floor = Math.max(tracker.floorRequestId, tracker.activeRequestId ?? 0)
  if (result.requestId > floor) {
    tracker.pendingResults.set(result.requestId, next)
    if (tracker.pendingResults.size > MAX_PENDING_FIND_RESULTS) {
      const oldest = tracker.pendingResults.keys().next().value
      if (oldest !== undefined) tracker.pendingResults.delete(oldest)
    }
  }
  return null
}

/** Longest query string accepted by in-page find IPC. */
export const BROWSER_FIND_TEXT_MAX_CHARS = 1_000

/** In-page find result reported by main for a session's selected tab. */
export interface BrowserFindResult {
  sessionId: string
  tabId: string
  requestId: number
  activeMatchOrdinal: number
  matches: number
  finalUpdate: boolean
  /** True when main cleared find (e.g. Escape in page or navigation) so the bar should close. */
  closed?: boolean
}

/** Maximum console error entries kept per browser tab. */
export const MAX_BROWSER_CONSOLE_ERRORS = 50

/** Character limits for console error entries captured from external web pages. */
export const BROWSER_CONSOLE_ERROR_LIMITS = {
  text: 1_000,
  url: 512,
  stack: 1_500,
  maxFrames: 8,
} as const

/** Structured console error or uncaught exception captured from a browser tab via CDP. */
export interface BrowserConsoleError {
  id: string
  tabId: string
  level: 'error' | 'warn'
  text: string
  url: string
  line: number
  column: number
  stack: string | null
  timestamp: number
  count: number
}

/** Console error snapshot sent from main for a session's selected tab. */
export interface BrowserConsoleErrorsEvent {
  sessionId: string
  tabId: string | null
  errors: BrowserConsoleError[]
}

/** Bounding box of an annotated page element in page viewport CSS pixels. */
export interface BrowserElementRect {
  x: number
  y: number
  width: number
  height: number
}

/** Page viewport size in CSS pixels when an element was annotated. */
export interface BrowserElementViewport {
  width: number
  height: number
}

/** Visible, non-sensitive attributes extracted from an annotated page element. */
export interface BrowserElementAttributes {
  href?: string
  alt?: string
  placeholder?: string
  title?: string
  type?: string
  value?: string
}

/**
 * Structured reference to an element picked from the built-in browser in annotation mode.
 * Carried over IPC, stored with a composer draft, previewed on hover, and serialized into prompts.
 */
export interface BrowserElementAnnotation {
  id: string
  url: string
  pageTitle: string | null
  selector: string
  tag: string
  domId: string | null
  role: string | null
  accessibleName: string | null
  text: string | null
  attributes: BrowserElementAttributes
  rect: BrowserElementRect
  viewport: BrowserElementViewport
  tabId?: string
  note?: string
}

/** Event sent from main when the user picks an element in a session's browser annotation mode. */
export interface BrowserElementAnnotatedEvent {
  sessionId: string
  tabId: string
  annotation: BrowserElementAnnotation
}

/** A cropped image originating from the visible page of the active browser tab. */
export interface BrowserRegionAnnotatedEvent {
  sessionId: string
  tabId: string
  url: string
  bytes: Uint8Array
}

export type BrowserAnnotatedEvent = BrowserElementAnnotatedEvent | BrowserRegionAnnotatedEvent

/** Maximum browser element references attached to a single composer message. */
export const MAX_BROWSER_ANNOTATIONS = 10
export const MAX_BROWSER_NOTE_CHARS = 2_000

export function isBrowserNote(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_BROWSER_NOTE_CHARS &&
    !value.includes('\0')
  )
}

/** Character limits for fields extracted from external web pages. */
export const BROWSER_ANNOTATION_LIMITS = {
  url: 2_048,
  pageTitle: 200,
  selector: 320,
  tag: 64,
  domId: 120,
  role: 64,
  accessibleName: 160,
  text: 240,
  attribute: 200,
  value: 120,
} as const

/** Whether a URL points to an annotatable http(s) web page (excludes about:blank and internal URLs). */
export function isAnnotatableBrowserUrl(url: string | null | undefined): boolean {
  if (!url) return false
  const parsed = URL.parse(url)
  return parsed !== null && (parsed.protocol === 'http:' || parsed.protocol === 'https:')
}

/** Stable deduplication key for a picked element: canonical page URL plus CSS selector. */
export function browserAnnotationKey(
  annotation: Pick<BrowserElementAnnotation, 'url' | 'selector'>,
): string {
  const normalizedUrl = canonicalBrowserUrl(annotation.url) ?? annotation.url.trim()
  return `${normalizedUrl}\0${annotation.selector.trim()}`
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

const isNullableString = (value: unknown): value is string | null =>
  value === null || typeof value === 'string'

const isOptionalString = (value: unknown): value is string | undefined =>
  value === undefined || typeof value === 'string'

/** Runtime type guard for persisted or IPC-transferred browser element annotations. */
export function isBrowserElementAnnotation(value: unknown): value is BrowserElementAnnotation {
  if (!isRecord(value)) return false
  if (
    typeof value.id !== 'string' ||
    value.id.length === 0 ||
    typeof value.url !== 'string' ||
    !isAnnotatableBrowserUrl(value.url) ||
    !isNullableString(value.pageTitle) ||
    typeof value.selector !== 'string' ||
    value.selector.trim().length === 0 ||
    typeof value.tag !== 'string' ||
    value.tag.trim().length === 0 ||
    !isNullableString(value.domId) ||
    !isNullableString(value.role) ||
    !isNullableString(value.accessibleName) ||
    !isNullableString(value.text) ||
    !isOptionalString(value.tabId) ||
    (value.note !== undefined && !isBrowserNote(value.note))
  ) {
    return false
  }
  const { attributes, rect, viewport } = value
  if (!isRecord(attributes) || !isRecord(rect) || !isRecord(viewport)) return false
  if (
    !isOptionalString(attributes.href) ||
    !isOptionalString(attributes.alt) ||
    !isOptionalString(attributes.placeholder) ||
    !isOptionalString(attributes.title) ||
    !isOptionalString(attributes.type) ||
    !isOptionalString(attributes.value)
  ) {
    return false
  }
  return (
    isFiniteNumber(rect.x) &&
    isFiniteNumber(rect.y) &&
    isFiniteNumber(rect.width) &&
    isFiniteNumber(rect.height) &&
    isFiniteNumber(viewport.width) &&
    isFiniteNumber(viewport.height)
  )
}

/**
 * 判断当前选中的浏览器标签页是否正由 Agent 独占控制（回合进行中且选中页即为 `agentTab`），
 * 此时工具栏中的标注与页面尺寸等用户操作均需禁用等待接管或完成。
 */
export function isAgentOwnedBrowserTab(
  state: Pick<BrowserState, 'control' | 'selected' | 'agentTab'> | undefined,
): boolean {
  return (
    state !== undefined &&
    state.control.kind === 'agent' &&
    state.selected !== null &&
    state.selected === state.agentTab
  )
}

/**
 * The active browser control for UI surfaces (label, turn status). Returns null when idle or when
 * takeover/ask control no longer has a live agent tab (all tabs closed or the agent tab is gone).
 */
export function activeBrowserControl(state: BrowserState | undefined): ActiveControl | null {
  const control = state?.control
  if (!control || control.kind === 'idle') return null
  if (
    (control.kind === 'you' || control.kind === 'asks') &&
    (state.tabs.length === 0 || state.agentTab === null)
  ) {
    return null
  }
  return control
}

/** The browser tools the `kettu` MCP server offers, which main runs on the page. */
export const BROWSER_TOOL_NAMES = [
  'browser_targets',
  'browser_select_target',
  'browser_navigate',
  'browser_navigate_back',
  'browser_reload',
  'browser_snapshot',
  'browser_click',
  'browser_type',
  'browser_press_key',
  'browser_scroll',
  'browser_select_option',
  'browser_upload_file',
  'browser_take_screenshot',
  'browser_wait_for',
  'browser_console_messages',
  'browser_network_requests',
  'browser_evaluate',
  'browser_ask_user',
  'browser_tabs',
  'browser_resize',
] as const

/** What `browser_tabs` does. */
export const BROWSER_TAB_ACTIONS = ['list', 'new', 'select', 'close'] as const
export type BrowserTabAction = (typeof BROWSER_TAB_ACTIONS)[number]

export type BrowserToolName = (typeof BROWSER_TOOL_NAMES)[number]

export type BrowserToolErrorCode =
  | 'user_has_control'
  // The turn ended, or the user stopped it, while the call waited on them.
  | 'stopped'
  | 'not_allowed'
  // The call would act on a tab the user opened, which the agent may use once they allow it.
  | 'needs_allow'
  | 'stale_ref'
  | 'timeout'
  | 'navigation_failed'
  | 'no_page'
  | 'invalid'
  // Nobody on a desktop app sent the turn, so no browser can open for it.
  | 'unavailable'

/** What an agent is told when the turn did not come from a desktop app, which has the browser. */
export const BROWSER_UNAVAILABLE =
  'The browser is unavailable: it opens in the Kettu desktop app of whoever sent this turn, and ' +
  'this turn did not come from one. Ask the user to check the page themselves, or to send their ' +
  'next message from the desktop app.'

/** What an agent is told when Kettu has no open desktop window to host the built-in browser. */
export const BROWSER_NO_WINDOW =
  'The built-in browser is unavailable because Kettu has no open desktop window right now ' +
  '(for example, during a background Routine run or while all desktop windows are closed). ' +
  'Continue without the browser, or ask the user to open a Kettu desktop window and check the page.'

/** 单次 `browser_upload_file` 允许上传的最大本地文件数。 */
export const MAX_UPLOAD_FILES = 20

/** 单个本地上传文件路径的最大字符数。 */
export const MAX_UPLOAD_PATH_CHARS = 4_096

/** `browser_upload_file` CSS 选择器的最大字符数。 */
export const MAX_UPLOAD_SELECTOR_CHARS = 500

/** 经本机校验后的单个待上传文件元数据，用于安全审批卡展示与结构化返回。 */
export interface BrowserUploadFileInfo {
  /** 规范化后的本机绝对路径（已解析符号链接真实目标）。 */
  path: string
  /** 文件名（basename）。 */
  name: string
  /** 文件大小（字节）。 */
  size: number
}

/** 待用户确认的浏览器本地文件上传审批载荷。 */
export interface BrowserUploadApprovalRequest {
  /** 单次上传审批唯一标识（单次有效，不跨调用复用）。 */
  id: string
  /** 目标页面站点域名（如 `gemini.google.com` 或 `localhost:3000`）。 */
  site: string
  /** 目标页面完整 URL。 */
  url: string
  /** 经本机存在性、非目录、可读性与路径安全校验后的文件清单。 */
  files: BrowserUploadFileInfo[]
}

/** A refused browser call, whose message says what to do next. */
export interface BrowserToolError {
  code: BrowserToolErrorCode
  message: string
  /** With `needs_allow`, the user's tab the call would act on. */
  tab?: { id: string; title: string }
  /** 携带 `needs_allow` 时，待用户确认切换的外部浏览器目标（Profile）信息。 */
  target?: { id: string; name: string }
  /** 携带 `needs_allow` 时，待用户确认上传的本机文件与目标站点清单。 */
  upload?: BrowserUploadApprovalRequest
}

/** Supported MIME types for `browser_take_screenshot` image payloads. */
export type BrowserScreenshotMimeType = 'image/jpeg' | 'image/png'

export function isBrowserScreenshotMimeType(value: unknown): value is BrowserScreenshotMimeType {
  return value === 'image/jpeg' || value === 'image/png'
}

/** What main answers for a browser call: the tool's result, or its error. */
export interface BrowserCallResult {
  /** One line of text saying what happened. */
  text: string
  /** The tool's structured value, as its output schema says. */
  value: Record<string, unknown>
  /** Base64-encoded screenshot image (JPEG by default, PNG for older hosts), for browser_take_screenshot. */
  image?: string
  /** MIME type of `image` when known; omitted by older hosts. */
  imageMimeType?: BrowserScreenshotMimeType
}

export type BrowserCallAnswer = { result: BrowserCallResult } | { error: BrowserToolError }

/** A tool call forwarded from the agent host to main, answered by its id. */
export interface BrowserCallRequest {
  callId: number
  sessionId: string
  tool: BrowserToolName
  args: Record<string, unknown>
  /** The calling session's project, whose always-allowed sites the page reads. */
  projectPath: string
  /** A tab of the user's they just allowed the agent, which the call may then act on. */
  allowTab?: string
  /** 用户刚刚批准本会话切换到的外部浏览器目标 ID（扩展 instanceId 或 'autoconnect'）。 */
  allowTarget?: string
  /** 用户刚刚批准的单次本地文件上传审批令牌（仅匹配同一审批请求，不跨调用复用）。 */
  allowUpload?: string
  /** 是否为隔离 Bot 工作会话（强制锁定内置浏览器，禁止切换或操控外部桌面浏览器）。 */
  isolated?: boolean
  /** Whether external `http(s)` origins require per-site confirmation cards for this session. */
  strictOrigins?: boolean
}

/** A dev server on the agent's own host, which another computer's page reaches through a forward. */
export interface BrowserForward {
  /** What the host connects to; `localhost` tries both of its loopback addresses. */
  host: 'localhost' | '127.0.0.1' | '::1'
  port: number
}

/** The lowest port a client forward tries to bind directly on loopback; privileged ports stay ephemeral. */
export const MIN_PREFERRED_FORWARD_PORT = 1024

/** The most companion dev server ports one `browser_navigate` call may request alongside its page. */
export const MAX_COMPANION_FORWARDS = 8

/** Whether a value is a valid TCP port number for a dev server forward. */
export function isBrowserForwardPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value < 65_536
}

/**
 * A call for the desktop app that sent the turn, on another host than the agent's: a navigation to
 * a dev server there names the forward it needs, which the host grants that app's session.
 */
export interface BrowserDeviceCall extends BrowserCallRequest {
  forward?: BrowserForward
  /** Additional local dev server ports on the host explicitly requested alongside `forward`. */
  forwards?: BrowserForward[]
}

/** The forward an address needs to reach a dev server on the agent's host; null for others. */
export function loopbackForward(url: string): BrowserForward | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  const name = parsed.hostname.toLowerCase()
  const host =
    name === '127.0.0.1'
      ? '127.0.0.1'
      : name === '[::1]'
        ? '::1'
        : name === 'localhost' || name.endsWith('.localhost')
          ? 'localhost'
          : null
  if (!host) return null
  const port = parsed.port === '' ? (parsed.protocol === 'https:' ? 443 : 80) : Number(parsed.port)
  return { host, port }
}

/** Whether a value is a forward a host may grant. */
export function isBrowserForward(value: unknown): value is BrowserForward {
  if (typeof value !== 'object' || value === null) return false
  const { host, port } = value as Record<string, unknown>
  return (
    (host === 'localhost' || host === '127.0.0.1' || host === '::1') && isBrowserForwardPort(port)
  )
}

/** Browser automation backends supported by Kettu. */
export const BROWSER_ENGINE_MODES = ['builtin', 'autoconnect', 'extension'] as const
export type BrowserEngineMode = (typeof BROWSER_ENGINE_MODES)[number]

/** Active session-level engine choices executable in desktop main. */
export const SESSION_BROWSER_ENGINES = ['builtin', 'extension', 'autoconnect'] as const
export type SessionBrowserEngine = (typeof SESSION_BROWSER_ENGINES)[number]

/** Synthetic side-panel tab id representing an externally controlled desktop browser. */
export const EXTERNAL_BROWSER_TAB_ID = '__external__'

/** Effective browser engine shown by a session's browser panel (read-only sessions stay built-in). */
export function effectiveBrowserPanelEngine(
  external: Pick<ExternalBrowserSessionState, 'engine'> | undefined,
  readOnly = false,
): SessionBrowserEngine {
  if (readOnly || !external) return 'builtin'
  return external.engine
}

export type BrowserSurfaceStripMode = 'builtin' | 'external-tab' | 'none'

/**
 * Decides what the side-panel tab strip displays for the browser surface:
 * - `'builtin'`: built-in browser tabs.
 * - `'external-tab'`: the synthetic external browser tab, kept visible and selectable while open
 *   even when the external engine is disconnected or another side-panel tab is active.
 * - `'none'`: external engine is active, another side-panel tab is shown, and the user closed the
 *   external browser tab.
 */
export function resolveBrowserSurfaceStripMode(input: {
  engine: SessionBrowserEngine
  shown: string | undefined
  externalTabOpen: boolean
}): BrowserSurfaceStripMode {
  if (input.engine === 'builtin') return 'builtin'
  return input.shown === 'browser' || input.externalTabOpen ? 'external-tab' : 'none'
}

export interface BrowserSurfaceFoldSnapshot {
  panel: string
  engine: SessionBrowserEngine
  builtinPages: number
}

/**
 * Whether the side panel should fold away from `'browser'` after a tab-count update.
 * Folds only when the same panel stays on the `'builtin'` engine and loses its last built-in tab;
 * switching to or from an external engine (connected or disconnected) or changing panels never folds.
 */
export function shouldFoldBrowserSurface(
  prev: BrowserSurfaceFoldSnapshot,
  next: BrowserSurfaceFoldSnapshot & { shown: string | undefined },
): boolean {
  if (next.shown !== 'browser') return false
  if (prev.panel !== next.panel) return false
  if (prev.engine !== 'builtin' || next.engine !== 'builtin') return false
  return prev.builtinPages > 0 && next.builtinPages === 0
}

/** Whether the session currently holds an open browser tab in its side-panel strip. */
export function hasOpenBrowserSurfaceTab(input: {
  builtinTabCount: number
  external: Pick<ExternalBrowserSessionState, 'engine'> | undefined
  externalTabOpen: boolean
  readOnly?: boolean
}): boolean {
  if (effectiveBrowserPanelEngine(input.external, input.readOnly) !== 'builtin') {
    return input.externalTabOpen
  }
  return input.builtinTabCount > 0
}

/** When external browser CDP debugging detaches after a turn goes idle. */
export const BROWSER_IDLE_DETACH_MODES = ['immediate', '60s', '5m', 'manual'] as const
export type BrowserIdleDetachMode = (typeof BROWSER_IDLE_DETACH_MODES)[number]

/** Resolves an idle-detach setting to milliseconds, or null when manual-only. */
export function idleDetachMs(mode: BrowserIdleDetachMode): number | null {
  if (mode === 'immediate') return 0
  if (mode === '60s') return 60_000
  if (mode === '5m') return 300_000
  return null
}

export type ExternalDesktopBrowserId =
  | 'chrome'
  | 'chrome-beta'
  | 'chrome-canary'
  | 'edge'
  | 'brave'
  | 'arc'
  | 'dia'
  | 'vivaldi'
  | 'chromium'

/** 宿主进程或浏览器扩展可上报的已知规范化外部浏览器标识集合。 */
export const KNOWN_EXTERNAL_EXTENSION_BROWSER_IDS = [
  'chrome',
  'chrome-beta',
  'chrome-canary',
  'chrome-dev',
  'edge',
  'brave',
  'arc',
  'dia',
  'vivaldi',
  'chromium',
  'opera',
] as const

export type KnownExternalExtensionBrowserId = (typeof KNOWN_EXTERNAL_EXTENSION_BROWSER_IDS)[number]

/** 规范化外部浏览器标识；`'unknown'` 表示宿主已检查父进程并确认不属于已知品牌。 */
export type ExternalExtensionBrowserId = KnownExternalExtensionBrowserId | 'unknown'

const KNOWN_EXTENSION_BROWSER_ID_SET = new Set<string>(KNOWN_EXTERNAL_EXTENSION_BROWSER_IDS)

/** 规范化外部浏览器标识对应的标准显示名。 */
export const EXTERNAL_EXTENSION_BROWSER_NAMES: Record<KnownExternalExtensionBrowserId, string> = {
  chrome: 'Google Chrome',
  'chrome-beta': 'Google Chrome Beta',
  'chrome-canary': 'Google Chrome Canary',
  'chrome-dev': 'Google Chrome Dev',
  edge: 'Microsoft Edge',
  brave: 'Brave',
  arc: 'Arc',
  dia: 'Dia',
  vivaldi: 'Vivaldi',
  chromium: 'Chromium',
  opera: 'Opera',
}

/** 仅接受白名单内的规范化浏览器标识（防脏字符串或路径混入）；无效值返回 null。 */
export function normalizeExternalExtensionBrowserId(
  value: unknown,
): ExternalExtensionBrowserId | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  if (normalized === 'unknown') return 'unknown'
  if (KNOWN_EXTENSION_BROWSER_ID_SET.has(normalized)) {
    return normalized as KnownExternalExtensionBrowserId
  }
  return null
}

/** 返回已知外部浏览器标识对应的规范显示名。 */
export function canonicalExternalBrowserName(id: KnownExternalExtensionBrowserId): string {
  return EXTERNAL_EXTENSION_BROWSER_NAMES[id]
}

/** 从浏览器显示名称推断规范标识（用于旧版宿主回退匹配）。 */
export function inferExternalBrowserIdFromName(
  name: string | null | undefined,
): KnownExternalExtensionBrowserId | null {
  if (!name) return null
  const lower = name.trim().toLowerCase()
  if (!lower) return null
  if (lower.includes('vivaldi')) return 'vivaldi'
  if (lower.includes('edge')) return 'edge'
  if (lower.includes('brave')) return 'brave'
  if (/\barc\b/.test(lower)) return 'arc'
  if (/\bdia\b/.test(lower)) return 'dia'
  if (lower.includes('opera')) return 'opera'
  if (lower.includes('chromium')) return 'chromium'
  if (lower.includes('chrome')) {
    if (lower.includes('canary')) return 'chrome-canary'
    if (lower.includes('beta')) return 'chrome-beta'
    if (/\bdev\b/.test(lower)) return 'chrome-dev'
    return 'chrome'
  }
  return null
}

/** 判断扩展自报的浏览器名是否属于泛化回落的 Chrome 名称（如 Vivaldi/Arc 隐藏 UA 品牌时的误报）。 */
export function isGenericChromeBrowserName(name: string | null | undefined): boolean {
  if (!name) return true
  const lower = name.trim().toLowerCase()
  return lower.length === 0 || lower === 'google chrome' || lower === 'chrome'
}

/**
 * 综合宿主进程识别结果（`hostBrowserId`）与扩展握手自报信息，解析最终的规范浏览器标识与显示名。
 *
 * 优先级：
 * 1. 宿主识别的已知 `hostBrowserId`（即使运行旧版扩展也能准确校正 Vivaldi / Arc / Beta 等）；
 * 2. 宿主明确确认非已知品牌（`hostBrowserId === 'unknown'`）时，保留扩展自报的非泛化品牌，
 *    拒绝把泛化回落的 `Google Chrome` 强行标成 Google Chrome；
 * 3. 无 `hostBrowserId`（向后兼容旧版 `kettu-browser-host`）时，优先采信扩展自报的 `reportedBrowserId`，
 *    否则回退至原有的 `reportedBrowserName` 识别逻辑。
 */
export function resolveExtensionBrowserIdentity(input: {
  hostBrowserId?: unknown
  reportedBrowserId?: unknown
  reportedBrowserName?: unknown
}): { browserId: ExternalExtensionBrowserId | null; browserName: string } {
  const hostId = normalizeExternalExtensionBrowserId(input.hostBrowserId)
  const reportedId = normalizeExternalExtensionBrowserId(input.reportedBrowserId)
  const rawName =
    typeof input.reportedBrowserName === 'string' ? input.reportedBrowserName.trim() : ''
  const inferredFromName = inferExternalBrowserIdFromName(rawName)

  if (hostId && hostId !== 'unknown') {
    return {
      browserId: hostId,
      browserName: canonicalExternalBrowserName(hostId),
    }
  }

  if (hostId === 'unknown') {
    if (
      reportedId &&
      reportedId !== 'unknown' &&
      reportedId !== 'chrome' &&
      reportedId !== 'chromium'
    ) {
      return {
        browserId: reportedId,
        browserName: canonicalExternalBrowserName(reportedId),
      }
    }
    if (rawName && !isGenericChromeBrowserName(rawName)) {
      const nonGenericInferred =
        inferredFromName && inferredFromName !== 'chrome' && inferredFromName !== 'chromium'
          ? inferredFromName
          : 'unknown'
      return {
        browserId: nonGenericInferred,
        browserName: rawName,
      }
    }
    return {
      browserId: 'unknown',
      browserName: 'Chromium',
    }
  }

  if (reportedId && reportedId !== 'unknown') {
    return {
      browserId: reportedId,
      browserName: canonicalExternalBrowserName(reportedId),
    }
  }
  if (rawName) {
    return {
      browserId: inferredFromName,
      browserName: rawName,
    }
  }
  return {
    browserId: null,
    browserName: 'Chromium',
  }
}

export interface DetectedDesktopBrowser {
  id: ExternalDesktopBrowserId
  name: string
  installed: boolean
  userDataDir: string | null
  devToolsActivePortFound: boolean
  supportsAutoConnect: boolean
}

export interface ExternalExtensionInstance {
  instanceId: string
  profileName: string
  /** 宿主或扩展规范化识别出的浏览器标识；旧版协议未提供时可为 undefined/null。 */
  browserId?: ExternalExtensionBrowserId | null
  browserName: string
  browserVersion: string
  extensionVersion: string
  extensionId: string
  activeTabs: number
  isDefault: boolean
}

/** 当前会话实际绑定的浏览器目标摘要（供 `browser_targets` 与 `browser_select_target` 返回）。 */
export interface BrowserCurrentTarget {
  id: string | null
  engine: SessionBrowserEngine
  name: string
  profileName: string | null
  browserId: ExternalExtensionBrowserId | null
  browserName: string | null
  mode: SessionBrowserEngine
  online: boolean
}

/** 单个已连接（或已发现直连端口）的外部浏览器目标 / Profile 运行态信息。 */
export interface ExternalBrowserTargetInfo {
  id: string
  name: string
  profileName: string | null
  browserId: ExternalExtensionBrowserId | null
  browserName: string
  browserVersion: string | null
  mode: 'extension' | 'autoconnect'
  extensionVersion: string | null
  online: boolean
  isDefault: boolean
  activeTabs: number
  current: boolean
}

/** 判断活跃扩展实例是否对应指定已安装浏览器：优先用结构化 `browserId`，缺失时回退名称推断。 */
export function extensionInstanceMatchesBrowser(
  inst: Pick<ExternalExtensionInstance, 'browserId' | 'browserName'>,
  browserId: ExternalDesktopBrowserId,
): boolean {
  const structuredId = normalizeExternalExtensionBrowserId(inst.browserId)
  if (structuredId !== null) {
    return structuredId === browserId
  }
  return inferExternalBrowserIdFromName(inst.browserName) === browserId
}

/** 过滤尚未被活跃扩展实例代表的已安装浏览器列表（同浏览器的多个已连接 Profile 各自保留独立行）。 */
export function filterRemainingInstalledBrowsers(
  detectedBrowsers: readonly DetectedDesktopBrowser[],
  extensionInstances: readonly Pick<ExternalExtensionInstance, 'browserId' | 'browserName'>[],
  dedupeWithExtensions: boolean,
): DetectedDesktopBrowser[] {
  return detectedBrowsers.filter((browser) => {
    if (!browser.installed) return false
    if (
      dedupeWithExtensions &&
      extensionInstances.some((inst) => extensionInstanceMatchesBrowser(inst, browser.id))
    ) {
      return false
    }
    return true
  })
}

export interface ExternalExtensionPingResult {
  ok: boolean
  latencyMs?: number
  error?: string
}

export interface ExternalBrowserStatus {
  connected: boolean
  browserName: string | null
  browserVersion: string | null
  port: number | null
  portPath: string | null
  error: string | null
  detectedBrowsers: DetectedDesktopBrowser[]
  extensionConnected: boolean
  extensionInstances: ExternalExtensionInstance[]
  nativeHostRegistered: boolean
  nativeHostBrowsers: string[]
  nativeHostPath: string | null
  ipcPath: string | null
}

/** Known Chrome direct-connection error categories mapped to localized UI copy. */
export const EXTERNAL_CHROME_ERROR_CODES = [
  'notConnected',
  'authTimeout',
  'connectionClosed',
  'connectFailed',
  'timeout',
  'protocolError',
] as const

export type ExternalChromeErrorCode = (typeof EXTERNAL_CHROME_ERROR_CODES)[number]

/**
 * Classifies a raw Chrome direct-connection error string from main/CDP into a stable localization
 * key, or null when the message does not match a known category.
 */
export function classifyExternalChromeError(
  rawError: string | null | undefined,
): ExternalChromeErrorCode | null {
  if (typeof rawError !== 'string') return null
  const msg = rawError.trim()
  if (!msg) return null
  const lower = msg.toLowerCase()

  if (lower.includes('external chrome is not connected') || lower.includes('devtoolsactiveport')) {
    return 'notConnected'
  }
  if (
    lower.includes('timed out waiting for chrome remote debugging authorization') ||
    (lower.includes('authorization') && lower.includes('timed out'))
  ) {
    return 'authTimeout'
  }
  if (
    lower.includes('chrome closed the remote debugging connection') ||
    lower.includes('external chrome connection closed') ||
    /unexpected server response:\s*40[13]\b/.test(lower) ||
    lower.includes('remote debugging authorization denied')
  ) {
    return 'connectionClosed'
  }
  if (
    lower.includes('could not connect to chrome remote debugging') ||
    /\b(?:econnrefused|econnreset|ehostunreach|eaddrnotavail)\b/.test(lower)
  ) {
    return 'connectFailed'
  }
  if (lower.includes('timed out') || /\betimedout\b/.test(lower)) {
    return 'timeout'
  }
  if (lower.startsWith('cdp error') || lower.includes('protocol error')) {
    return 'protocolError'
  }
  return null
}

/** A user Chrome tab listed strictly for the user's own "share tab" picker UI (never for agents). */
export interface ExternalChromeTabChoice {
  targetId: string
  title: string
  url: string
  alreadyShared: boolean
  ownedByKettu: boolean
  inKettuGroup?: boolean
}

export interface ExternalBrowserTabInfo {
  id: string
  title: string
  url: string
  owner: 'agent' | 'user'
  shared: boolean
  attached: boolean
  inKettuGroup?: boolean
}

export interface ExternalBrowserSessionState {
  sessionId: string
  engine: SessionBrowserEngine
  connected: boolean
  browserName: string | null
  browserVersion: string | null
  profileName: string | null
  instanceId: string | null
  control: SurfaceControl
  agentTab: string | null
  tabs: ExternalBrowserTabInfo[]
  /** Count of other open desktop browser tabs hidden from agents under tab isolation. */
  privateTabCount: number
  error: string | null
}

/** Where `browser:open-link` opened a session link so the renderer knows whether to reveal the built-in pane. */
export type BrowserOpenLinkResult = 'builtin' | 'external' | 'system' | 'ignored'

/** 渲染进程当前聚焦的会话摘要，用于桌面浏览器扩展定位默认共享目标并展示会话标题。 */
export interface ExternalActiveSession {
  sessionId: string
  title: string | null
  agentName: string | null
  readOnly: boolean
}

/** 桌面端回传给浏览器扩展的操作反馈（用于在扩展弹窗中即时提示成功或拒绝原因）。 */
export interface ExternalActionFeedback {
  seq: number
  kind: 'ok' | 'error'
  code: string
  message: string
}

/** 浏览器扩展触发共享、暂存、收回或被拒绝后，推送给桌面端用于展示轻提示的通知事件。 */
export interface ExternalBrowserNotice {
  kind: 'shared' | 'pending-shared' | 'revoked' | 'rejected'
  sessionId: string | null
  tabTitle: string
  reason?: 'bot-isolated' | 'protected-page' | 'tab-gone'
}

/** 官方浏览器扩展下载页地址（英文 / 简体中文）。 */
export const BROWSER_EXTENSION_DOWNLOAD_URL = 'https://www.kettu.sh/download/#extension'
export const BROWSER_EXTENSION_DOWNLOAD_URL_ZH = 'https://www.kettu.sh/zh-CN/download/#extension'

/** 官方浏览器扩展安装与使用指南地址（英文 / 简体中文）。 */
export const BROWSER_EXTENSION_DOCS_URL = 'https://www.kettu.sh/docs/workbench/browser-extension/'
export const BROWSER_EXTENSION_DOCS_URL_ZH =
  'https://www.kettu.sh/zh-CN/docs/workbench/browser-extension/'

/** 按当前界面语言返回对应的官网浏览器扩展下载页地址。 */
export function browserExtensionDownloadUrl(language: string): string {
  return language.toLowerCase().startsWith('zh')
    ? BROWSER_EXTENSION_DOWNLOAD_URL_ZH
    : BROWSER_EXTENSION_DOWNLOAD_URL
}

/** 按当前界面语言返回对应的官网浏览器扩展安装指南地址。 */
export function browserExtensionDocsUrl(language: string): string {
  return language.toLowerCase().startsWith('zh')
    ? BROWSER_EXTENSION_DOCS_URL_ZH
    : BROWSER_EXTENSION_DOCS_URL
}

/** Arranges present surface tab keys according to a remembered order, appending new keys at the end. */
export function arrangeSurfaceTabKeys(
  order: readonly string[] | undefined,
  keys: readonly string[],
): string[] {
  const present = new Set(keys)
  const kept = (order ?? []).filter((key) => present.has(key))
  const known = new Set(kept)
  return [...kept, ...keys.filter((key) => !known.has(key))]
}

/** Merges visible surface tab keys with awaited placeholders so tabs being restored keep their slots. */
export function mergeSurfaceTabOrder(
  before: readonly string[],
  keys: readonly string[],
  awaited: ReadonlySet<string> | undefined,
): string[] {
  if (!awaited?.size) return [...keys]
  const present = new Set(keys)
  const kept = before.filter((key) => present.has(key) || awaited.has(key))
  const keptSet = new Set(kept)
  return [...kept, ...keys.filter((key) => !keptSet.has(key))]
}

/**
 * Stages saved surface keys into a disjoint temporary namespace before restoring tabs after a
 * restart so newly allocated tab ids (e.g. `t1`, `t2`) can never collide with or evict another
 * pending saved tab's slot in `order`.
 */
export function stageSurfaceRestoreKeys(
  order: readonly string[] | undefined,
  oldKeys: readonly string[],
): { order: string[] | undefined; stagedKeys: string[] } {
  const used = new Set<string>(order ?? [])
  for (const key of oldKeys) used.add(key)

  const mapping = new Map<string, string>()
  const stagedKeys: string[] = []
  for (let index = 0; index < oldKeys.length; index++) {
    const oldKey = oldKeys[index]!
    const existing = mapping.get(oldKey)
    if (existing !== undefined) {
      stagedKeys.push(existing)
      continue
    }
    const colon = oldKey.indexOf(':')
    const prefix = colon >= 0 ? oldKey.slice(0, colon + 1) : ''
    const rest = colon >= 0 ? oldKey.slice(colon + 1) : oldKey
    let candidate = `${prefix}__restore__:${index}:${rest}`
    let salt = 0
    while (used.has(candidate)) {
      salt += 1
      candidate = `${prefix}__restore__:${index}:${salt}:${rest}`
    }
    used.add(candidate)
    mapping.set(oldKey, candidate)
    stagedKeys.push(candidate)
  }

  if (!order) return { order, stagedKeys }
  let changed = false
  const next = order.map((key) => {
    const staged = mapping.get(key)
    if (staged === undefined) return key
    changed = true
    return staged
  })
  return { order: changed ? next : [...order], stagedKeys }
}

/** Replaces a single surface tab key in place, removing any duplicate entry already present for `to`. */
export function replaceSurfaceKeyInOrder(
  order: readonly string[] | undefined,
  from: string,
  to: string,
): string[] | undefined {
  if (!order || from === to || !order.includes(from)) return undefined
  return order.filter((key) => key !== to).map((key) => (key === from ? to : key))
}

/** Removes any unfulfilled temporary restore placeholders left in `order` after restore ends. */
export function cleanupSurfaceRestoreKeys(
  order: readonly string[] | undefined,
  stagedKeys: ReadonlySet<string>,
): string[] | undefined {
  if (!order || stagedKeys.size === 0) return undefined
  const next = order.filter((key) => !stagedKeys.has(key))
  return next.length === order.length ? undefined : next
}
