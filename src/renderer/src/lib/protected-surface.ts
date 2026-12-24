import tokensCss from '@renderer/styles/tokens.css?raw'
import themeCss from '@renderer/styles/theme.css?raw'
import { APP_SCHEME } from '@shared/app-scheme'
import {
  BASE_UI_ARIA_HIDDEN_SELECTOR,
  buildBuiltinRootFallbackCss,
  HARD_SUPPRESSION_SELECTOR,
  HOST_RESET_INLINE_CSS,
  HOST_RESET_OVERLAY_CSS,
  HOST_RESET_SLOT_CSS,
  IN_DOM_MODAL_SELECTOR,
  isTrustedBuiltinStylesheet,
  PROTECTED_MIRRORED_ATTRS,
  PROTECTED_ROOT_CLASS,
  PROTECTED_SUPPRESSED_ATTR,
  PROTECTED_SURFACE_BASE_CSS,
  type ProtectedSurfaceKind,
  type RectBox,
  rewriteBuiltinCssForShadow,
  shouldSuppressElevatedPlaceholder,
  type StylesheetDescriptor,
} from './protected-surface-core'
import { hasActiveModalTopLayer } from './top-layer'

export type ProtectedHostMode = 'overlay' | 'inline' | 'slot'

export interface RegisteredProtectedSurface {
  shadowRoot: ShadowRoot
  rootElement: HTMLElement | null
  placeholder: HTMLElement | null
  kind: ProtectedSurfaceKind
  mode: ProtectedHostMode
}

interface MirrorEntry {
  shadowRoot: ShadowRoot
  mode: ProtectedHostMode
  rootElement: HTMLElement | null
  linkClones: HTMLLinkElement[]
}

const mirrors = new Set<MirrorEntry>()
const registeredSurfaces = new Set<RegisteredProtectedSurface>()
const overlayShadowRoots = new Set<ShadowRoot>()
const overlayListeners = new Set<() => void>()

let headObserver: MutationObserver | null = null
let attrObserver: MutationObserver | null = null
let mediaQuery: MediaQueryList | null = null
let mediaListener: (() => void) | null = null
let syncScheduled = false

let cachedBuiltinSheets: CSSStyleSheet[] = []
let cachedFallbackLinkHrefs: string[] = []
let builtinRootFallbackSheet: CSSStyleSheet | null = null

const hostResetSheets: Partial<Record<ProtectedHostMode, CSSStyleSheet>> = {}
let surfaceBaseSheet: CSSStyleSheet | null = null

// Cache compiled CSSStyleSheet per source text to avoid reparsing unchanged sheets.
const sheetCache = new Map<string, CSSStyleSheet>()

function makeSheet(css: string): CSSStyleSheet {
  const sheet = new CSSStyleSheet()
  sheet.replaceSync(css)
  return sheet
}

function getHostResetSheet(mode: ProtectedHostMode): CSSStyleSheet {
  const existing = hostResetSheets[mode]
  if (existing) return existing
  const css =
    mode === 'overlay'
      ? HOST_RESET_OVERLAY_CSS
      : mode === 'slot'
        ? HOST_RESET_SLOT_CSS
        : HOST_RESET_INLINE_CSS
  const created = makeSheet(css)
  hostResetSheets[mode] = created
  return created
}

function getSurfaceBaseSheet(): CSSStyleSheet {
  if (!surfaceBaseSheet) surfaceBaseSheet = makeSheet(PROTECTED_SURFACE_BASE_CSS)
  return surfaceBaseSheet
}

function getBuiltinRootFallbackSheet(): CSSStyleSheet {
  if (!builtinRootFallbackSheet) {
    builtinRootFallbackSheet = makeSheet(buildBuiltinRootFallbackCss(tokensCss, themeCss))
  }
  return builtinRootFallbackSheet
}

function descriptorOf(element: Element): StylesheetDescriptor {
  return {
    tagName: element.tagName,
    rel: element.getAttribute('rel'),
    href: element instanceof HTMLLinkElement ? element.href : element.getAttribute('href'),
    dataViteDevId: element.getAttribute('data-vite-dev-id'),
    dataKettuSheet: element.getAttribute('data-kettu-sheet'),
    dataPrecedence: element.getAttribute('data-precedence'),
    dataHref: element.getAttribute('data-href'),
    dataThemeStyle:
      element.hasAttribute('data-kettu-theme-style') || element.hasAttribute('data-theme-style'),
  }
}

/** The rules of a linked sheet, or null for one to clone: the built app's, read again as a file. */
function readLinkCssText(link: HTMLLinkElement): string | null {
  if (link.href.startsWith(`${APP_SCHEME}:`)) return null
  try {
    const sheet = link.sheet
    if (!sheet) return null
    const rules = sheet.cssRules
    const parts: string[] = []
    for (let i = 0; i < rules.length; i++) {
      parts.push(rules[i]!.cssText)
    }
    return parts.join('\n')
  } catch {
    return null
  }
}

function getOrCompileSheet(rawCss: string): CSSStyleSheet | null {
  if (!rawCss.trim()) return null
  const cached = sheetCache.get(rawCss)
  if (cached) return cached
  try {
    const compiled = makeSheet(rewriteBuiltinCssForShadow(rawCss))
    sheetCache.set(rawCss, compiled)
    return compiled
  } catch {
    return null
  }
}

function rebuildBuiltinStylesheets(): boolean {
  if (typeof document === 'undefined' || !document.head) return false
  const pageHref = typeof window !== 'undefined' ? window.location.href : 'http://localhost/'
  const nextSheets: CSSStyleSheet[] = []
  const nextFallbackLinks: string[] = []
  const activeRawKeys = new Set<string>()

  for (const child of document.head.children) {
    if (child.tagName !== 'STYLE' && child.tagName !== 'LINK') continue
    if (!isTrustedBuiltinStylesheet(descriptorOf(child), pageHref)) continue

    if (child.tagName === 'STYLE') {
      const text = child.textContent ?? ''
      if (!text.trim()) continue
      activeRawKeys.add(text)
      const compiled = getOrCompileSheet(text)
      if (compiled) nextSheets.push(compiled)
      continue
    }

    const link = child as HTMLLinkElement
    const cssText = readLinkCssText(link)
    if (cssText !== null) {
      if (cssText.trim()) {
        activeRawKeys.add(cssText)
        const compiled = getOrCompileSheet(cssText)
        if (compiled) nextSheets.push(compiled)
      }
    } else if (link.href) {
      nextFallbackLinks.push(link.href)
      if (!link.dataset.kettuProtectedLoadHooked) {
        link.dataset.kettuProtectedLoadHooked = '1'
        link.addEventListener('load', scheduleSync, { once: true })
      }
    }
  }

  for (const key of sheetCache.keys()) {
    if (!activeRawKeys.has(key)) sheetCache.delete(key)
  }

  const sheetsChanged =
    nextSheets.length !== cachedBuiltinSheets.length ||
    nextSheets.some((sheet, i) => sheet !== cachedBuiltinSheets[i])
  const linksChanged =
    nextFallbackLinks.length !== cachedFallbackLinkHrefs.length ||
    nextFallbackLinks.some((href, i) => href !== cachedFallbackLinkHrefs[i])

  if (!sheetsChanged && !linksChanged) return false
  cachedBuiltinSheets = nextSheets
  cachedFallbackLinkHrefs = nextFallbackLinks
  return true
}

function applyStylesToMirror(entry: MirrorEntry): void {
  const { shadowRoot, mode } = entry
  if (mode === 'slot') {
    shadowRoot.adoptedStyleSheets = [getHostResetSheet('slot')]
    return
  }

  // `<link>` clones are only made of the sheets `readLinkCssText` answers null for.
  const wantFallback = cachedFallbackLinkHrefs.length > 0
  if (
    entry.linkClones.length !== cachedFallbackLinkHrefs.length ||
    entry.linkClones.some((el, i) => el.href !== cachedFallbackLinkHrefs[i])
  ) {
    for (const old of entry.linkClones) old.remove()
    entry.linkClones = []
    for (const href of cachedFallbackLinkHrefs) {
      const clone = document.createElement('link')
      clone.rel = 'stylesheet'
      clone.href = href
      shadowRoot.insertBefore(clone, shadowRoot.firstChild)
      entry.linkClones.push(clone)
    }
  }

  const sheets: CSSStyleSheet[] = [getHostResetSheet(mode)]
  if (wantFallback) sheets.push(getBuiltinRootFallbackSheet())
  sheets.push(...cachedBuiltinSheets)
  sheets.push(getSurfaceBaseSheet())
  shadowRoot.adoptedStyleSheets = sheets
}

export function resolveActiveColorMode(): 'light' | 'dark' {
  if (typeof document === 'undefined') return 'light'
  const explicit = document.documentElement.getAttribute('data-theme')
  if (explicit === 'dark' || explicit === 'light') return explicit
  if (
    typeof window !== 'undefined' &&
    window.matchMedia?.('(prefers-color-scheme: dark)').matches
  ) {
    return 'dark'
  }
  return 'light'
}

export function syncProtectedRootAttributes(target: HTMLElement): void {
  if (typeof document === 'undefined') return
  const html = document.documentElement
  const colorMode = resolveActiveColorMode()
  if (target.getAttribute('data-theme') !== colorMode) {
    target.setAttribute('data-theme', colorMode)
  }
  for (const attr of PROTECTED_MIRRORED_ATTRS) {
    if (attr === 'data-theme') continue
    const value = html.getAttribute(attr)
    if (value === null) {
      if (target.hasAttribute(attr)) target.removeAttribute(attr)
    } else if (target.getAttribute(attr) !== value) {
      target.setAttribute(attr, value)
    }
  }
  for (const prop of [
    '--ui-px',
    '--prose-size',
    '--code-size-offset',
    '--code-line-height-offset',
  ]) {
    const value = html.style.getPropertyValue(prop)
    if (value) {
      if (target.style.getPropertyValue(prop) !== value) target.style.setProperty(prop, value)
    } else if (target.style.getPropertyValue(prop)) {
      target.style.removeProperty(prop)
    }
  }
}

function syncAllMirrors(): void {
  syncScheduled = false
  if (rebuildBuiltinStylesheets()) {
    for (const entry of mirrors) applyStylesToMirror(entry)
  }
}

function scheduleSync(): void {
  if (syncScheduled) return
  syncScheduled = true
  queueMicrotask(syncAllMirrors)
}

function syncAllAttributes(): void {
  for (const entry of mirrors) {
    if (entry.rootElement) syncProtectedRootAttributes(entry.rootElement)
  }
}

function startObservers(): void {
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
  if (!headObserver && document.head) {
    headObserver = new MutationObserver((mutations) => {
      const pageHref = typeof window !== 'undefined' ? window.location.href : 'http://localhost/'
      for (const mutation of mutations) {
        if (mutation.type === 'characterData') {
          const parent = mutation.target.parentElement
          if (parent && isTrustedBuiltinStylesheet(descriptorOf(parent), pageHref)) {
            scheduleSync()
            return
          }
          continue
        }
        const targetEl = mutation.target instanceof Element ? mutation.target : null
        if (
          targetEl &&
          targetEl !== document.head &&
          isTrustedBuiltinStylesheet(descriptorOf(targetEl), pageHref)
        ) {
          scheduleSync()
          return
        }
        for (const node of mutation.addedNodes) {
          if (node instanceof Element && isTrustedBuiltinStylesheet(descriptorOf(node), pageHref)) {
            scheduleSync()
            return
          }
        }
        for (const node of mutation.removedNodes) {
          if (node instanceof Element && isTrustedBuiltinStylesheet(descriptorOf(node), pageHref)) {
            scheduleSync()
            return
          }
        }
      }
    })
    headObserver.observe(document.head, {
      childList: true,
      subtree: true,
      characterData: true,
    })
  }
  if (!attrObserver) {
    attrObserver = new MutationObserver(syncAllAttributes)
    attrObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: [...PROTECTED_MIRRORED_ATTRS],
    })
  }
  if (!mediaQuery && typeof window !== 'undefined' && window.matchMedia) {
    mediaQuery = window.matchMedia('(prefers-color-scheme: dark)')
    mediaListener = () => syncAllAttributes()
    mediaQuery.addEventListener('change', mediaListener)
  }
}

function stopObserversIfIdle(): void {
  if (mirrors.size > 0) return
  headObserver?.disconnect()
  headObserver = null
  attrObserver?.disconnect()
  attrObserver = null
  if (mediaQuery && mediaListener) {
    mediaQuery.removeEventListener('change', mediaListener)
    mediaQuery = null
    mediaListener = null
  }
}

export function attachProtectedShadowMirror(
  shadowRoot: ShadowRoot,
  mode: ProtectedHostMode,
  rootElement: HTMLElement | null,
): () => void {
  const first = mirrors.size === 0
  const entry: MirrorEntry = { shadowRoot, mode, rootElement, linkClones: [] }
  mirrors.add(entry)
  if (first || cachedBuiltinSheets.length === 0) {
    rebuildBuiltinStylesheets()
    startObservers()
  }
  applyStylesToMirror(entry)
  if (rootElement) syncProtectedRootAttributes(rootElement)
  return () => {
    for (const clone of entry.linkClones) clone.remove()
    entry.linkClones = []
    mirrors.delete(entry)
    stopObserversIfIdle()
  }
}

export function createProtectedRootElement(): HTMLDivElement {
  const root = document.createElement('div')
  root.className = PROTECTED_ROOT_CLASS
  syncProtectedRootAttributes(root)
  return root
}

export function showTopLayer(element: HTMLElement): void {
  if (!element.isConnected) return
  try {
    if (typeof element.showPopover === 'function' && !element.matches(':popover-open')) {
      element.showPopover()
    }
  } catch {
    // Ignore when already open or in environments without the Popover API.
  }
}

export function hideTopLayer(element: HTMLElement): void {
  try {
    if (typeof element.hidePopover === 'function' && element.matches(':popover-open')) {
      element.hidePopover()
    }
  } catch {
    // Ignore when already closed or detached.
  }
}

// Tracks active protected shadow roots so shortcuts and browser overlay cover can pierce them.
export function registerProtectedSurface(entry: RegisteredProtectedSurface): () => void {
  registeredSurfaces.add(entry)
  notifyOverlayListeners()
  return () => {
    registeredSurfaces.delete(entry)
    notifyOverlayListeners()
  }
}

function notifyOverlayListeners(): void {
  for (const listener of [...overlayListeners]) listener()
}

export function onProtectedOverlayChange(listener: () => void): () => void {
  overlayListeners.add(listener)
  return () => overlayListeners.delete(listener)
}

// Finds a matching entry control across protected shadow roots, skipping inert subtrees.
export function queryProtectedEntryControl(
  entryId: string,
  controlSelector: string,
): HTMLElement | null {
  const escaped = CSS.escape(entryId)
  const entrySelector = `[data-entry-id="${escaped}"]`
  for (const surface of registeredSurfaces) {
    const anchor = surface.placeholder
    if (anchor) {
      if (anchor.closest(`[inert], [data-base-ui-inert], [${PROTECTED_SUPPRESSED_ATTR}]`)) continue
      const matchesEntry =
        anchor.matches(entrySelector) ||
        anchor.closest(entrySelector) !== null ||
        surface.shadowRoot.querySelector(entrySelector) !== null
      if (!matchesEntry) continue
    } else if (surface.shadowRoot.querySelector(entrySelector) === null) {
      continue
    }
    const found = surface.shadowRoot.querySelector<HTMLElement>(controlSelector)
    if (found && !found.closest('[inert]')) return found
  }
  return null
}

/** The thread entry an element belongs to, also from inside its protected surface. */
export function entryIdAt(target: Element): string | null {
  const root = target.getRootNode()
  const inPage =
    root instanceof ShadowRoot
      ? [...registeredSurfaces].find((surface) => surface.shadowRoot === root)?.placeholder
      : target
  return (
    (target.closest('[data-entry-id]') ?? inPage?.closest('[data-entry-id]'))?.getAttribute(
      'data-entry-id',
    ) ?? null
  )
}

/** Sets a state attribute on the protected surfaces that stand in `container`. */
export function markProtectedSurfaces(container: HTMLElement, attr: string, on: boolean): void {
  for (const { placeholder, rootElement } of registeredSurfaces) {
    if (placeholder && container.contains(placeholder)) rootElement?.toggleAttribute(attr, on)
  }
}

// Tracks isolated overlays that are no trust surface, such as toasts over a protected dialog, so
// browser overlay cover checks pierce them too.
export function registerOverlayShadowRoot(shadowRoot: ShadowRoot): () => void {
  overlayShadowRoots.add(shadowRoot)
  notifyOverlayListeners()
  return () => {
    overlayShadowRoots.delete(shadowRoot)
    notifyOverlayListeners()
  }
}

export function queryProtectedOverlayLayers(selector: string): Element[] {
  const result: Element[] = []
  for (const surface of registeredSurfaces) {
    for (const el of surface.shadowRoot.querySelectorAll(selector)) {
      result.push(el)
    }
  }
  for (const shadowRoot of overlayShadowRoots) {
    result.push(...shadowRoot.querySelectorAll(selector))
  }
  return result
}

export function getProtectedOverlayRoots(): ParentNode[] {
  const roots: ParentNode[] = []
  const seen = new Set<ParentNode>()
  for (const surface of registeredSurfaces) {
    const root: ParentNode = surface.rootElement ?? surface.shadowRoot
    if (!seen.has(root)) {
      seen.add(root)
      roots.push(root)
    }
  }
  roots.push(...overlayShadowRoots)
  return roots
}

export function containsActiveElement(container: HTMLElement | null): boolean {
  if (!container) return false
  const root = container.getRootNode()
  const active =
    root instanceof ShadowRoot || root instanceof Document
      ? root.activeElement
      : document.activeElement
  if (active !== null && container.contains(active)) return true
  for (const surface of registeredSurfaces) {
    if (
      surface.placeholder &&
      container.contains(surface.placeholder) &&
      surface.shadowRoot.activeElement !== null
    ) {
      return true
    }
  }
  return false
}

function isDomNode(value: unknown): value is Node {
  if (!value || typeof value !== 'object') return false
  if (typeof Node !== 'undefined') return value instanceof Node
  return 'nodeType' in value
}

function isSurfaceOwnedByContainers(
  surface: RegisteredProtectedSurface,
  containers: readonly Element[],
): boolean {
  const placeholder = surface.placeholder
  if (!placeholder) return false
  return containers.some((container) => container.contains(placeholder))
}

// Returns true when `node` belongs to any `container` directly or lies inside an open protected
// shadow tree (or its retargeted shadow host) whose flow placeholder sits inside a `container`.
export function isNodeInsideProtectedContainers(
  node: Node | null,
  containers: readonly Element[],
): boolean {
  if (!isDomNode(node) || containers.length === 0) return false
  let current: Node | null = node
  const visited = new Set<Node>()
  while (current && !visited.has(current)) {
    visited.add(current)
    if (containers.some((container) => container.contains(current))) return true
    const root: Node | null =
      typeof current.getRootNode === 'function' ? current.getRootNode() : null
    for (const surface of registeredSurfaces) {
      if (!isSurfaceOwnedByContainers(surface, containers)) continue
      if (
        current === surface.shadowRoot ||
        current === surface.shadowRoot.host ||
        (root !== null && root === surface.shadowRoot)
      ) {
        return true
      }
    }
    const host: Element | null =
      root && root !== current && 'host' in root ? (root as ShadowRoot).host : null
    if (host) {
      current = host
      continue
    }
    break
  }
  return false
}

// Checks whether a DOM event originated inside any `container` or a protected shadow surface
// anchored within those containers, piercing open shadow roots via composedPath().
export function isEventInsideProtectedContainers(
  event: Event,
  containers: readonly Element[],
): boolean {
  if (containers.length === 0) return false
  const path = typeof event.composedPath === 'function' ? event.composedPath() : []
  if (path.length > 0) {
    for (const entry of path) {
      if (isDomNode(entry) && isNodeInsideProtectedContainers(entry, containers)) return true
    }
    return false
  }
  return isDomNode(event.target) ? isNodeInsideProtectedContainers(event.target, containers) : false
}

const CLIPPING_OVERFLOW = new Set(['hidden', 'clip', 'auto', 'scroll'])

export function collectAncestorClipRects(element: HTMLElement): RectBox[] {
  const clips: RectBox[] = []
  let current = element.parentElement
  while (current && current !== document.body && current !== document.documentElement) {
    const style = getComputedStyle(current)
    if (
      CLIPPING_OVERFLOW.has(style.overflowX) ||
      CLIPPING_OVERFLOW.has(style.overflowY) ||
      style.contain.includes('paint')
    ) {
      const rect = current.getBoundingClientRect()
      clips.push({
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
      })
    }
    current = current.parentElement
  }
  return clips
}

// Returns bounding rects of overlapping sibling panels (such as a hover-peeking sidebar) that
// paint above `element`'s pane so elevated cards clip cleanly behind them.
export function collectSiblingOcclusionRects(element: HTMLElement): RectBox[] {
  const main = element.closest('.ui-as-app[data-peek] > .ui-as-main')
  if (!main) return []
  const app = main.parentElement
  if (!app) return []
  const side = app.querySelector<HTMLElement>(':scope > .ui-as-side')
  if (!side) return []
  const rect = side.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return []
  return [
    {
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height,
    },
  ]
}

export function findScrollableAncestor(element: HTMLElement | null): HTMLElement | null {
  let current = element?.parentElement ?? null
  while (current && current !== document.documentElement) {
    const style = getComputedStyle(current)
    if (
      (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
      current.scrollHeight > current.clientHeight
    ) {
      return current
    }
    current = current.parentElement
  }
  return null
}

function hasActiveInDomModal(): boolean {
  if (typeof document === 'undefined') return false
  return document.querySelector(IN_DOM_MODAL_SELECTOR) !== null
}

export function isPlaceholderSuppressed(
  element: HTMLElement,
  ownerModalId?: string | null,
): boolean {
  const connected = element.isConnected
  const hardSuppressed = connected && element.closest(HARD_SUPPRESSION_SELECTOR) !== null
  const baseUiAriaHidden =
    connected && !hardSuppressed && element.closest(BASE_UI_ARIA_HIDDEN_SELECTOR) !== null
  const hasActiveExternalModal =
    baseUiAriaHidden && (hasActiveModalTopLayer(ownerModalId) || hasActiveInDomModal())
  return shouldSuppressElevatedPlaceholder({
    connected,
    hardSuppressed,
    baseUiAriaHidden,
    hasActiveExternalModal,
  })
}
