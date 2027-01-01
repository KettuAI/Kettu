// Core security boundary logic for theme-isolated trust surfaces.

import { APP_SCHEME } from '@shared/app-scheme'

export type ProtectedSurfaceKind =
  | 'permission'
  | 'command-approval'
  | 'install'
  | 'publish'
  | 'plugin-consent'
  | 'confirm'
  | 'sign-in'
  | 'secret-entry'
  | 'update'
  | 'theme-recovery'

export type ProtectedSurfaceScope = 'plain' | 'thread' | 'settings' | 'device'

export const PROTECTED_ROOT_CLASS = 'kettu-protected-root'
export const PROTECTED_TOP_LAYER_CLASS = 'kettu-protected-top-layer'
export const PROTECTED_SLOT_FRAME_CLASS = 'kettu-protected-slot-frame'
// Marks an elevated surface's frame while it renders in its flow slot instead of the Top Layer.
export const PROTECTED_DOCKED_ATTR = 'data-docked'

// Only color mode and non-theme accessibility/layout flags cross into protected surfaces.
export const PROTECTED_MIRRORED_ATTRS = [
  'data-theme',
  'data-client',
  'data-platform',
  'data-reduce-motion',
  'data-ui-size',
  'data-text-size',
  'data-code-size',
] as const

export interface StylesheetDescriptor {
  tagName: string
  rel?: string | null
  href?: string | null
  dataViteDevId?: string | null
  dataKettuSheet?: string | null
  dataPrecedence?: string | null
  dataHref?: string | null
  dataThemeStyle?: boolean
}

export interface RectBox {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

export interface ClippedSlotGeometry {
  left: number
  top: number
  width: number
  height: number
  clipPath: string
  visible: boolean
}

export interface ElevatedSlotSyncInput {
  slotRect: RectBox
  measuredHeight: number
  lastSpacerHeight: string
  /** Applies the updated CSS height to the flow spacer and returns the refreshed slot rect. */
  applySpacerHeight: (heightPx: string) => RectBox
  clips: readonly RectBox[]
  viewport: { width: number; height: number }
  occlusions?: readonly RectBox[]
}

export interface ElevatedSlotSyncResult {
  spacerHeight: string
  visibleRect: RectBox | null
  geometry: ClippedSlotGeometry
}

function normalizedDirPrefix(pathname: string): string {
  const slash = pathname.lastIndexOf('/')
  return slash >= 0 ? pathname.slice(0, slash + 1) : '/'
}

// Strict allowlist for stylesheets mirrored into protected shadow roots.
export function isTrustedBuiltinStylesheet(
  descriptor: StylesheetDescriptor,
  pageHref: string,
): boolean {
  if (descriptor.dataThemeStyle) return false
  const tag = descriptor.tagName.toUpperCase()
  if (tag === 'STYLE') {
    if (descriptor.dataKettuSheet) return true
    if (descriptor.dataViteDevId) return true
    if (descriptor.dataPrecedence && descriptor.dataHref) return true
    return false
  }
  if (tag === 'LINK') {
    if (descriptor.rel?.toLowerCase() !== 'stylesheet') return false
    const rawHref = descriptor.href?.trim()
    if (!rawHref) return false
    let pageUrl: URL
    let targetUrl: URL
    try {
      pageUrl = new URL(pageHref)
      targetUrl = new URL(rawHref, pageUrl)
    } catch {
      return false
    }
    if (targetUrl.protocol === 'http:' || targetUrl.protocol === 'https:') {
      return targetUrl.origin === pageUrl.origin
    }
    if (targetUrl.protocol === `${APP_SCHEME}:`) {
      return pageUrl.protocol === targetUrl.protocol && targetUrl.host === pageUrl.host
    }
    if (targetUrl.protocol === 'file:' && pageUrl.protocol === 'file:') {
      if (targetUrl.pathname.includes('/..')) return false
      return targetUrl.pathname.startsWith(normalizedDirPrefix(pageUrl.pathname))
    }
    return false
  }
  return false
}

// Rewrites :root to .kettu-protected-root so built-in tokens resolve on the inner shadow root.
export function rewriteBuiltinCssForShadow(css: string): string {
  let out = ''
  let i = 0
  const len = css.length
  while (i < len) {
    const ch = css[i]
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2)
      const sliceEnd = end === -1 ? len : end + 2
      out += css.slice(i, sliceEnd)
      i = sliceEnd
      continue
    }
    if (ch === '\\' && i + 1 < len) {
      out += ch + css[i + 1]
      i += 2
      continue
    }
    if (ch === '"' || ch === "'") {
      const quote = ch
      out += ch
      i += 1
      while (i < len) {
        const c = css[i]
        if (c === '\\' && i + 1 < len) {
          out += c + css[i + 1]
          i += 2
          continue
        }
        out += c
        i += 1
        if (c === quote || c === '\n' || c === '\r' || c === '\f') break
      }
      continue
    }
    if (ch === ':' && css.startsWith(':root', i)) {
      const next = css[i + 5]
      if (!next || !/[\w-]/.test(next)) {
        out += `.${PROTECTED_ROOT_CLASS}`
        i += 5
        continue
      }
    }
    out += ch
    i += 1
  }
  return out
}

// Strips Tailwind-only directives for the built app, which clones its <link> sheets.
export function buildBuiltinRootFallbackCss(tokensCss: string, themeCss: string): string {
  const stripTailwindAtRules = (source: string): string => {
    let out = ''
    let i = 0
    const len = source.length
    while (i < len) {
      if (source[i] === '/' && source[i + 1] === '*') {
        const end = source.indexOf('*/', i + 2)
        const sliceEnd = end === -1 ? len : end + 2
        out += source.slice(i, sliceEnd)
        i = sliceEnd
        continue
      }
      if (
        source[i] === '@' &&
        (source.startsWith('@custom-variant', i) ||
          source.startsWith('@theme', i) ||
          source.startsWith('@utility', i))
      ) {
        const brace = source.indexOf('{', i)
        const semi = source.indexOf(';', i)
        if (semi !== -1 && (brace === -1 || semi < brace)) {
          i = semi + 1
          continue
        }
        if (brace !== -1) {
          let depth = 1
          let j = brace + 1
          while (j < len && depth > 0) {
            if (source[j] === '{') depth++
            else if (source[j] === '}') depth--
            j++
          }
          i = j
          continue
        }
      }
      out += source[i]
      i += 1
    }
    return out
  }
  return rewriteBuiltinCssForShadow(`${tokensCss}\n${stripTailwindAtRules(themeCss)}`)
}

// Shadow `:host` `!important` beats outer document `!important` per CSS Cascade Level 4.
export const HOST_RESET_OVERLAY_CSS = `
:host {
  all: initial !important;
  display: block !important;
  position: fixed !important;
  inset: 0 !important;
  width: 0 !important;
  height: 0 !important;
  margin: 0 !important;
  padding: 0 !important;
  border: 0 !important;
  background: transparent !important;
  opacity: 1 !important;
  visibility: visible !important;
  pointer-events: none !important;
  overflow: visible !important;
  transform: none !important;
  filter: none !important;
  backdrop-filter: none !important;
  clip-path: none !important;
  mask: none !important;
  -webkit-mask: none !important;
  mix-blend-mode: normal !important;
  isolation: isolate !important;
  z-index: 2147483647 !important;
  -webkit-text-fill-color: initial !important;
}
:host::before,
:host::after {
  content: none !important;
  display: none !important;
}
`

export const HOST_RESET_INLINE_CSS = `
:host {
  all: initial !important;
  display: block !important;
  position: relative !important;
  width: 100% !important;
  height: auto !important;
  min-width: 0 !important;
  min-height: 0 !important;
  max-height: none !important;
  box-sizing: border-box !important;
  opacity: 1 !important;
  visibility: visible !important;
  pointer-events: auto !important;
  transform: none !important;
  filter: none !important;
  backdrop-filter: none !important;
  clip-path: none !important;
  mask: none !important;
  -webkit-mask: none !important;
  mix-blend-mode: normal !important;
  isolation: isolate !important;
  -webkit-text-fill-color: initial !important;
}
:host::before,
:host::after {
  content: none !important;
  display: none !important;
}
`

export const HOST_RESET_SLOT_CSS = `
:host {
  all: initial !important;
  display: block !important;
  position: relative !important;
  width: 100% !important;
  height: auto !important;
  min-width: 0 !important;
  min-height: 0 !important;
  max-height: none !important;
  box-sizing: border-box !important;
  opacity: 1 !important;
  visibility: visible !important;
  pointer-events: none !important;
  transform: none !important;
  filter: none !important;
  backdrop-filter: none !important;
  clip-path: none !important;
  mask: none !important;
  -webkit-mask: none !important;
}
:host::before,
:host::after {
  content: none !important;
  display: none !important;
}
`

// Reasserts built-in font stacks, typography, and top-layer popover geometry inside the shadow tree.
export const PROTECTED_SURFACE_BASE_CSS = `
.${PROTECTED_ROOT_CLASS} {
  --user-ui-face: initial;
  --user-prose-face: initial;
  --user-code-face: initial;
  --theme-ui-face: var(--face-system);
  --theme-ui-latin: var(--face-system-latin);
  --theme-prose-face: var(--face-system);
  --theme-prose-latin: var(--face-system-latin);
  --theme-code-face: 'JetBrains Mono Variable', var(--face-system-mono);
  --theme-code-latin: 'JetBrains Mono Variable', var(--face-system-mono-latin);
  --ui-face: var(--theme-ui-face);
  --prose-face: var(--theme-prose-face);
  --code-face: var(--theme-code-face);
  --theme-heading-face: var(--ui-face);
  --display-face: var(--ui-face);
  --font-sans: var(--ui-face);
  --font-mono: var(--code-face);
  --ui-features: normal;
  --prose-features: normal;
  --prose-scale: 1;
  color: var(--text-primary);
  font-family: var(--font-sans);
  font-size: var(--ui-size);
  line-height: 1.4;
  font-weight: var(--weight-normal);
  font-feature-settings: var(--ui-features);
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
  user-select: none;
  -webkit-user-select: none;
  box-sizing: border-box;
  min-width: 0;
}

.${PROTECTED_ROOT_CLASS}[data-theme='light'] {
  color-scheme: light;
}

.${PROTECTED_ROOT_CLASS}[data-theme='dark'] {
  color-scheme: dark;
}

.${PROTECTED_TOP_LAYER_CLASS},
.${PROTECTED_TOP_LAYER_CLASS}:popover-open {
  position: fixed;
  inset: 0;
  width: 100vw;
  height: 100vh;
  max-width: none;
  max-height: none;
  margin: 0;
  padding: 0;
  border: 0;
  background: transparent;
  overflow: visible;
  pointer-events: none;
  box-sizing: border-box;
}

.${PROTECTED_TOP_LAYER_CLASS} > .${PROTECTED_ROOT_CLASS} {
  pointer-events: none;
}

.${PROTECTED_TOP_LAYER_CLASS} > .${PROTECTED_ROOT_CLASS} > * {
  pointer-events: auto;
}

.${PROTECTED_SLOT_FRAME_CLASS} {
  position: fixed;
  top: 0;
  left: 0;
  margin: 0;
  padding: 0;
  box-sizing: border-box;
  pointer-events: auto;
  will-change: transform;
}

.${PROTECTED_SLOT_FRAME_CLASS}[${PROTECTED_DOCKED_ATTR}] {
  position: relative;
  will-change: auto;
}

.${PROTECTED_SLOT_FRAME_CLASS} .k-notice {
  background-color: var(--bg-surface);
  background-image: linear-gradient(var(--frame), var(--frame));
}

.${PROTECTED_SLOT_FRAME_CLASS} .k-notice[data-tone='success'] {
  background-image: linear-gradient(var(--success-tint), var(--success-tint));
}

.${PROTECTED_SLOT_FRAME_CLASS} .k-notice[data-tone='warning'] {
  background-image: linear-gradient(var(--warning-tint), var(--warning-tint));
}

.${PROTECTED_SLOT_FRAME_CLASS} .k-notice[data-tone='error'] {
  background-image: linear-gradient(var(--danger-tint), var(--danger-tint));
}

.${PROTECTED_SLOT_FRAME_CLASS} .ui-sg-row {
  background: var(--bg-surface);
  border-radius: 10px;
}

@layer base {
  .kettu-host-top-layer,
  .kettu-host-top-layer:popover-open {
    position: fixed;
    inset: 0;
    width: 100vw;
    height: 100vh;
    max-width: none;
    max-height: none;
    margin: 0;
    padding: 0;
    border: 0;
    background: transparent;
    color: inherit;
    overflow: visible;
    pointer-events: none;
    box-sizing: border-box;
  }
  .kettu-host-top-layer > * {
    pointer-events: auto;
  }
  .kettu-host-top-layer > [data-base-ui-portal] {
    pointer-events: none;
  }
  .kettu-host-top-layer > [data-base-ui-portal] > * {
    pointer-events: auto;
  }
}
`

// Resolves the visible intersection rect of `target` within `viewport`, clipping ancestors, and
// sibling occlusion boxes (such as a peeking sidebar covering a main-pane elevated card).
export function resolveClippedVisibleRect(
  target: RectBox,
  clips: readonly RectBox[],
  viewport: { width: number; height: number },
  occlusions: readonly RectBox[] = [],
): RectBox | null {
  if (target.width <= 0 || target.height <= 0 || viewport.width <= 0 || viewport.height <= 0) {
    return null
  }
  let visLeft = 0
  let visTop = 0
  let visRight = viewport.width
  let visBottom = viewport.height
  for (const clip of clips) {
    visLeft = Math.max(visLeft, clip.left)
    visTop = Math.max(visTop, clip.top)
    visRight = Math.min(visRight, clip.right)
    visBottom = Math.min(visBottom, clip.bottom)
  }
  const interTop = Math.max(target.top, visTop)
  const interBottom = Math.min(target.bottom, visBottom)
  if (interBottom <= interTop) return null

  for (const occ of occlusions) {
    if (occ.width <= 0 || occ.height <= 0) continue
    if (occ.bottom <= interTop || occ.top >= interBottom) continue
    const curLeft = Math.max(target.left, visLeft)
    const curRight = Math.min(target.right, visRight)
    if (curRight <= curLeft) return null
    if (occ.left <= curLeft && occ.right > curLeft) {
      visLeft = Math.max(visLeft, occ.right)
    } else if (occ.right >= curRight && occ.left < curRight) {
      visRight = Math.min(visRight, occ.left)
    }
  }

  const interLeft = Math.max(target.left, visLeft)
  const interRight = Math.min(target.right, visRight)
  if (interRight <= interLeft) return null
  return {
    left: interLeft,
    top: interTop,
    right: interRight,
    bottom: interBottom,
    width: interRight - interLeft,
    height: interBottom - interTop,
  }
}

// Computes viewport coordinates and clip-path insets so an elevated slot stays inside scrollable
// ancestors and behind overlapping sibling panels.
export function computeClippedViewportRect(
  target: RectBox,
  clips: readonly RectBox[],
  viewport: { width: number; height: number },
  occlusions: readonly RectBox[] = [],
): ClippedSlotGeometry {
  const visibleBox = resolveClippedVisibleRect(target, clips, viewport, occlusions)
  if (!visibleBox) {
    return {
      left: target.left,
      top: target.top,
      width: target.width,
      height: target.height,
      clipPath: 'inset(100%)',
      visible: false,
    }
  }
  // Allow subtle card shadows (up to 16 px) to paint past the box when the ancestor does not clip.
  const pad = 16
  const insetTop = visibleBox.top > target.top ? visibleBox.top - target.top : -pad
  const insetRight = visibleBox.right < target.right ? target.right - visibleBox.right : -pad
  const insetBottom = visibleBox.bottom < target.bottom ? target.bottom - visibleBox.bottom : -pad
  const insetLeft = visibleBox.left > target.left ? visibleBox.left - target.left : -pad
  const needsClip = insetTop > 0 || insetRight > 0 || insetBottom > 0 || insetLeft > 0
  return {
    left: target.left,
    top: target.top,
    width: target.width,
    height: target.height,
    clipPath: needsClip
      ? `inset(${insetTop}px ${insetRight}px ${insetBottom}px ${insetLeft}px)`
      : 'none',
    visible: true,
  }
}

/**
 * Reconciles an elevated inline surface's flow spacer and clipped viewport geometry.
 * Always writes measured spacer height changes before checking visibility and re-reads the slot
 * rect afterward so shrinking a tall card while scrolled to the bottom clamps the scroller and
 * brings the slot back into view instead of deadlocking on a stale off-screen rect with an
 * oversized blank spacer.
 */
export function reconcileElevatedSlotGeometry({
  slotRect,
  measuredHeight,
  lastSpacerHeight,
  applySpacerHeight,
  clips,
  viewport,
  occlusions = [],
}: ElevatedSlotSyncInput): ElevatedSlotSyncResult {
  let effectiveRect = slotRect
  let spacerHeight = lastSpacerHeight
  if (measuredHeight > 0) {
    const nextSpacerHeight = `${measuredHeight}px`
    if (lastSpacerHeight !== nextSpacerHeight) {
      spacerHeight = nextSpacerHeight
      effectiveRect = applySpacerHeight(nextSpacerHeight)
    }
  }
  if (effectiveRect.width <= 0) {
    return {
      spacerHeight,
      visibleRect: null,
      geometry: {
        left: effectiveRect.left,
        top: effectiveRect.top,
        width: effectiveRect.width,
        height: effectiveRect.height,
        clipPath: 'inset(100%)',
        visible: false,
      },
    }
  }
  const height = measuredHeight > 0 ? measuredHeight : effectiveRect.height
  const nextRect: RectBox =
    height !== effectiveRect.height
      ? {
          left: effectiveRect.left,
          top: effectiveRect.top,
          right: effectiveRect.right,
          bottom: effectiveRect.top + height,
          width: effectiveRect.width,
          height,
        }
      : effectiveRect
  const visibleRect = resolveClippedVisibleRect(nextRect, clips, viewport, occlusions)
  const geometry = computeClippedViewportRect(nextRect, clips, viewport, occlusions)
  return { spacerHeight, visibleRect, geometry }
}

// Controlled Top Layer tiers enforce: Protected Modal > Modal > Popover/Menu > ElevatedInlineSurface > Toaster.
// The quit-hint shares the toast tier or follows an ordinary modal below its trust surfaces.
// The toaster leaves the bottom only while a dialog is open, for one of the two tiers above dialogs
// (resolveToastTier). A themed toast never ranks above a protected modal.
export type TopLayerTier =
  | 'toast'
  | 'quit-hint'
  | 'elevated-inline'
  | 'popover'
  | 'modal'
  | 'modal-toast'
  | 'protected-modal'
  | 'protected-toast'

export const TOP_LAYER_TIER_RANK: Readonly<Record<TopLayerTier, number>> = {
  toast: 10,
  'quit-hint': 10,
  'elevated-inline': 20,
  popover: 30,
  modal: 40,
  'modal-toast': 45,
  'protected-modal': 50,
  'protected-toast': 60,
}

export type ToastTier = Extract<TopLayerTier, 'toast' | 'modal-toast' | 'protected-toast'>

/**
 * The toaster's tier among the active ones. Toasts stay readable over every dialog, and take the
 * built-in look (`protected-toast`) over one that carries a trust surface, so themed toast CSS can
 * never cover it. An elevated inline card is active under a dialog only when it is inside it.
 */
export function resolveToastTier(active: ReadonlySet<TopLayerTier>): ToastTier {
  if (active.has('protected-modal')) return 'protected-toast'
  if (!active.has('modal')) return 'toast'
  return active.has('elevated-inline') ? 'protected-toast' : 'modal-toast'
}

export interface TopLayerEntrySpec<T = unknown> {
  id: string
  handle: T
  tier: TopLayerTier
  /** Owning modal for an inline surface, popover or quit hint. */
  ownerId?: string | null
  /** Moves an already-active entry to the front of its tier (e.g. reopen or replacement request). */
  bringToFront?: boolean
}

export function shouldBringModalToFront(
  open: boolean,
  wasOpen: boolean,
  activationKey: string | number | null | undefined,
  prevActivationKey: string | number | null | undefined,
): boolean {
  if (!open) return false
  if (!wasOpen) return true
  return activationKey != null && activationKey !== prevActivationKey
}

interface ActiveTopLayerEntry<T> {
  id: string
  handle: T
  tier: TopLayerTier
  ownerId: string | null
  order: number
}

export interface TopLayerAdapter<T> {
  isConnected(handle: T): boolean
  isOpen(handle: T): boolean
  show(handle: T): void
  hide(handle: T): void
  repromote?(handle: T): void
}

export interface TopLayerCoordinator<T> {
  activate(entry: TopLayerEntrySpec<T>): void
  deactivate(id: string): void
  reconcile(): void
  orderedIds(): string[]
  isActive(id: string): boolean
  subscribe(listener: () => void): () => void
}

function subTierRank(tier: TopLayerTier): number {
  if (tier === 'quit-hint') return 1
  if (tier === 'elevated-inline') return 2
  if (tier === 'popover') return 3
  return 0
}

function resolveModalAnchor<T>(
  entry: ActiveTopLayerEntry<T>,
  entries: ReadonlyMap<string, ActiveTopLayerEntry<T>>,
): ActiveTopLayerEntry<T> | null {
  if (!entry.ownerId) return null
  if (entry.tier === 'quit-hint') {
    const owner = entries.get(entry.ownerId)
    return owner?.tier === 'modal' ? owner : null
  }
  if (entry.tier !== 'elevated-inline' && entry.tier !== 'popover') return null
  const seen = new Set<string>([entry.id])
  let current = entries.get(entry.ownerId) ?? null
  while (current && !seen.has(current.id)) {
    seen.add(current.id)
    if (current.tier === 'modal' || current.tier === 'protected-modal') return current
    current = current.ownerId ? (entries.get(current.ownerId) ?? null) : null
  }
  return null
}

// Resolves a 4-tuple sort key so modal-owned inline trust surfaces and popovers stay above their
// owning modal without jumping over newer sibling modals or protected modals.
export function resolveTopLayerSortKey<T>(
  entry: ActiveTopLayerEntry<T>,
  entries: ReadonlyMap<string, ActiveTopLayerEntry<T>>,
): readonly [number, number, number, number] {
  const modal = resolveModalAnchor(entry, entries)
  if (modal) {
    return [TOP_LAYER_TIER_RANK[modal.tier], modal.order, subTierRank(entry.tier), entry.order]
  }
  return [TOP_LAYER_TIER_RANK[entry.tier], entry.order, 0, entry.order]
}

export function compareTopLayerEntries<T>(
  a: ActiveTopLayerEntry<T>,
  b: ActiveTopLayerEntry<T>,
  entries: ReadonlyMap<string, ActiveTopLayerEntry<T>>,
): number {
  const ka = resolveTopLayerSortKey(a, entries)
  const kb = resolveTopLayerSortKey(b, entries)
  for (let i = 0; i < 4; i++) {
    if (ka[i] !== kb[i]) return ka[i]! - kb[i]!
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

// Reconciles native Top Layer stack order with minimal re-promotions so lower layers never paint
// over higher tiers and higher layers are only re-promoted when overtaken.
export function createTopLayerCoordinator<T>(adapter: TopLayerAdapter<T>): TopLayerCoordinator<T> {
  const entries = new Map<string, ActiveTopLayerEntry<T>>()
  const listeners = new Set<() => void>()
  let actualStack: string[] = []
  let nextOrder = 1

  const notify = (): void => {
    for (const listener of [...listeners]) listener()
  }

  const computeDesired = (): ActiveTopLayerEntry<T>[] => {
    const list: ActiveTopLayerEntry<T>[] = []
    for (const entry of entries.values()) {
      if (adapter.isConnected(entry.handle)) list.push(entry)
    }
    list.sort((a, b) => compareTopLayerEntries(a, b, entries))
    return list
  }

  const reconcile = (): void => {
    const desired = computeDesired()
    const desiredIds = new Set(desired.map((entry) => entry.id))

    // Drop stale ids or elements closed outside the coordinator.
    const surviving: string[] = []
    for (const id of actualStack) {
      const entry = entries.get(id)
      if (!entry || !desiredIds.has(id)) {
        if (entry && adapter.isOpen(entry.handle)) adapter.hide(entry.handle)
        continue
      }
      if (adapter.isOpen(entry.handle)) surviving.push(id)
    }

    let prefix = 0
    while (
      prefix < surviving.length &&
      prefix < desired.length &&
      surviving[prefix] === desired[prefix]!.id
    ) {
      prefix++
    }

    if (prefix === desired.length && surviving.length === desired.length) {
      actualStack = surviving
      return
    }

    const openSet = new Set(surviving)
    for (let i = prefix; i < desired.length; i++) {
      const entry = desired[i]!
      if (openSet.has(entry.id)) {
        if (adapter.repromote) {
          adapter.repromote(entry.handle)
        } else {
          adapter.hide(entry.handle)
          adapter.show(entry.handle)
        }
      } else {
        adapter.show(entry.handle)
      }
    }

    actualStack = desired.filter((entry) => adapter.isOpen(entry.handle)).map((entry) => entry.id)
  }

  return {
    activate(spec) {
      const existing = entries.get(spec.id)
      const ownerId = spec.ownerId ?? null
      if (existing) {
        const changed =
          existing.handle !== spec.handle ||
          existing.tier !== spec.tier ||
          existing.ownerId !== ownerId
        const promoted = Boolean(spec.bringToFront) && existing.order !== nextOrder - 1
        if (changed || promoted) {
          if (existing.handle !== spec.handle && adapter.isOpen(existing.handle)) {
            adapter.hide(existing.handle)
          }
          existing.handle = spec.handle
          existing.tier = spec.tier
          existing.ownerId = ownerId
          existing.order = nextOrder++
        }
        reconcile()
        if (changed || promoted) notify()
        return
      }
      entries.set(spec.id, {
        id: spec.id,
        handle: spec.handle,
        tier: spec.tier,
        ownerId,
        order: nextOrder++,
      })
      reconcile()
      notify()
    },

    deactivate(id) {
      const existing = entries.get(id)
      if (!existing) return
      entries.delete(id)
      if (adapter.isOpen(existing.handle)) adapter.hide(existing.handle)
      actualStack = actualStack.filter((item) => item !== id)
      reconcile()
      notify()
    },

    reconcile,

    orderedIds() {
      return computeDesired().map((entry) => entry.id)
    },

    isActive(id) {
      return entries.has(id)
    },

    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

export interface ToastFloorCandidate {
  /** Current viewport top edge of the floor element. */
  top: number
  /** Active element height; zero or negative values are ignored. */
  height: number
  /**
   * Untransformed resting viewport top when the floor element enters via CSS transforms (such as
   * the scroll-to-bottom pill sliding in from translate-y-full), so toasts clear its resting
   * bounds immediately without waiting for the enter transition to complete.
   */
  restingTop?: number | null
}

export interface ToastFloorStore<Slot extends string, T> {
  set(slot: Slot, value: T | null): void
  release(slot: Slot, expected: T | null): void
  snapshot(): readonly T[]
  subscribe(listener: () => void): () => void
}

// Tracks active bottom floor elements per slot with reference-stable snapshots for React
// external-store subscriptions and owner-checked cleanup across split-pane focus switches.
export function createToastFloorStore<Slot extends string, T>(
  slots: readonly Slot[],
): ToastFloorStore<Slot, T> {
  const entries = new Map<Slot, T | null>(slots.map((slot) => [slot, null]))
  const listeners = new Set<() => void>()
  let current: readonly T[] = []

  const rebuild = () => {
    const next: T[] = []
    for (const value of entries.values()) {
      if (value !== null) next.push(value)
    }
    current = next
    for (const listener of [...listeners]) listener()
  }

  return {
    set(slot, value) {
      if (entries.get(slot) === value) return
      entries.set(slot, value)
      rebuild()
    },
    release(slot, expected) {
      if (entries.get(slot) !== expected || expected === null) return
      entries.set(slot, null)
      rebuild()
    },
    snapshot() {
      return current
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

// Resolves the highest (smallest Y) bottom floor boundary across all active floor elements
// (composer, open tray, visible scroll-to-bottom button) within the active content area, which
// bottom toasts sit above when they fall back to the bottom.
export function resolveToastFloorTop(
  areaBottom: number,
  candidates: readonly ToastFloorCandidate[],
): number {
  let floorTop = areaBottom
  for (const candidate of candidates) {
    if (!(candidate.height > 0)) continue
    const effectiveTop =
      candidate.restingTop !== null &&
      candidate.restingTop !== undefined &&
      Number.isFinite(candidate.restingTop)
        ? Math.min(candidate.top, candidate.restingTop)
        : candidate.top
    if (Number.isFinite(effectiveTop) && effectiveTop < floorTop) {
      floorTop = effectiveTop
    }
  }
  return floorTop
}

/**
 * The box toasts are centered over. A dialog is centered in the window, so while one is open they
 * are too; their height stays the area's, so they only move sideways. A theme that puts them at a
 * side keeps them at that side of the area.
 */
export function toastAreaUnder(
  area: RectBox,
  tier: ToastTier,
  align: 'left' | 'center' | 'right',
  windowWidth: number,
): RectBox {
  if (tier === 'toast' || align !== 'center') return area
  return { ...area, left: 0, right: windowWidth, width: windowWidth }
}

export interface ToastAnchorInput {
  area: RectBox
  floorTop: number
  elevatedRects: readonly RectBox[]
  /**
   * Boxes hanging below the top bar that top toasts step under when they would overlap side by
   * side, such as the find bar.
   */
  ceilingRects?: readonly RectBox[]
  /** Offset from `area.top` to the top-center anchor strip: the top bar and a gap, less the inset. */
  topAnchorOffset?: number
  /** The toaster's own inset from its anchor strip, the inline `--ui-ts-offset`. */
  toastInset?: number
  /** Gap kept between a ceiling box and the toast under it. */
  ceilingGap?: number
  /** Approximate vertical band reserved for the toast stack and close-button safety margin. */
  bottomReserve?: number
  /** Approximate horizontal footprint of the toast stack plus safety padding. */
  toastWidth?: number
  /** Extra horizontal safety margin so close `x` buttons never sit beside approval buttons. */
  safetyGap?: number
  /** The edge a theme puts toasts at, which an elevated trust card there still turns round. */
  prefer?: 'top' | 'bottom'
  /** The side of the area a theme puts them at. */
  align?: 'left' | 'center' | 'right'
}

export interface ToastAnchorLayout {
  placement: 'bottom' | 'top'
  anchorTop: number
  left: number
  width: number
}

function boxesOverlap(a: RectBox, b: RectBox): boolean {
  if (a.width <= 0 || a.height <= 0 || b.width <= 0 || b.height <= 0) return false
  return !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom)
}

function expandBox(box: RectBox, padX: number, padY: number): RectBox {
  const left = box.left - padX
  const top = box.top - padY
  const right = box.right + padX
  const bottom = box.bottom + padY
  return {
    left,
    top,
    right,
    bottom,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  }
}

// Places toasts top-center under the top bar by default, so the composer, its tray and the
// jump-to-latest button own the bottom of the area and never move them. A toast steps under a
// ceiling such as the find bar it would overlap, and falls back to bottom-center above the floor
// only while an elevated inline trust card occupies the top toast zone and the bottom one is clear.
// A theme may prefer the bottom, which then falls back to the top in the same way.
export function resolveToastAnchorLayout({
  area,
  floorTop,
  elevatedRects,
  ceilingRects = [],
  topAnchorOffset = 40,
  toastInset = 20,
  ceilingGap = 8,
  bottomReserve = 128,
  toastWidth = 400,
  safetyGap = 24,
  prefer = 'top',
  align = 'center',
}: ToastAnchorInput): ToastAnchorLayout {
  const clearance = Math.max(0, area.bottom - floorTop)
  const minHeight = Math.min(area.height, 160)
  const boxHeight = Math.max(minHeight, area.height - clearance)
  const bottomAnchorTop = area.top + boxHeight

  const effectiveWidth = Math.max(0, Math.min(toastWidth, area.width - 24))
  const spare = area.width - effectiveWidth
  const toastLeft =
    area.left +
    (align === 'left'
      ? Math.min(toastInset, spare)
      : align === 'right'
        ? Math.max(0, spare - toastInset)
        : spare / 2)
  const toastRight = toastLeft + effectiveWidth

  const lowestTop = area.top + Math.max(0, area.height - 64)
  let topAnchorTop = area.top + Math.min(topAnchorOffset, Math.max(0, area.height - 64))
  for (const ceiling of ceilingRects) {
    if (!(ceiling.width > 0 && ceiling.height > 0) || !Number.isFinite(ceiling.bottom)) continue
    if (ceiling.right <= toastLeft - ceilingGap || ceiling.left >= toastRight + ceilingGap) continue
    topAnchorTop = Math.max(topAnchorTop, ceiling.bottom + ceilingGap - toastInset)
  }
  topAnchorTop = Math.min(topAnchorTop, lowestTop)

  const bottomZone: RectBox = {
    left: toastLeft,
    right: toastRight,
    top: Math.max(area.top, bottomAnchorTop - bottomReserve),
    bottom: bottomAnchorTop,
    width: effectiveWidth,
    height: Math.max(0, bottomAnchorTop - Math.max(area.top, bottomAnchorTop - bottomReserve)),
  }
  const topZone: RectBox = {
    left: toastLeft,
    right: toastRight,
    top: topAnchorTop,
    bottom: Math.min(area.bottom, topAnchorTop + bottomReserve),
    width: effectiveWidth,
    height: Math.max(0, Math.min(area.bottom, topAnchorTop + bottomReserve) - topAnchorTop),
  }

  const guardedBottom = expandBox(bottomZone, safetyGap, safetyGap)
  const guardedTop = expandBox(topZone, safetyGap, safetyGap)

  let bottomBlocked = false
  let topBlocked = false
  for (const rect of elevatedRects) {
    if (!boxesOverlap(rect, area)) continue
    if (boxesOverlap(rect, guardedBottom)) bottomBlocked = true
    if (boxesOverlap(rect, guardedTop)) topBlocked = true
  }

  if (prefer === 'bottom' ? !bottomBlocked || topBlocked : topBlocked && !bottomBlocked) {
    return {
      placement: 'bottom',
      anchorTop: bottomAnchorTop,
      left: area.left,
      width: area.width,
    }
  }

  return {
    placement: 'top',
    anchorTop: topAnchorTop,
    left: area.left,
    width: area.width,
  }
}

export const PROTECTED_SUPPRESSED_ATTR = 'data-protected-suppressed'

// Ancestor markers that unconditionally suppress an elevated surface: native `inert`,
// closing `[data-closed]`, explicit `aria-hidden="true"` outside any Base UI inert subtree,
// or `[data-protected-suppressed]` (e.g. launch cover).
export const HARD_SUPPRESSION_SELECTOR = `[inert], [data-closed], [aria-hidden="true"]:not([data-base-ui-inert], [data-base-ui-inert] *), [${PROTECTED_SUPPRESSED_ATTR}]`

// Base UI's FloatingFocusManager marks siblings outside its portal with `data-base-ui-inert` and,
// for modal dialogs, context menus, and external-input comboboxes, sets `aria-hidden="true"` on
// either that same ancestor or an inner descendant (when `[aria-live]` or the trigger stays open).
export const BASE_UI_ARIA_HIDDEN_SELECTOR =
  '[aria-hidden="true"][data-base-ui-inert], [data-base-ui-inert] [aria-hidden="true"]'

// Fallback for in-DOM modal dialogs (such as panel-scoped AlertDialogs) that do not register in
// the coordinated Top Layer.
export const IN_DOM_MODAL_SELECTOR =
  '[role="alertdialog"]:not([hidden]):not([data-closed]), [role="dialog"][aria-modal="true"]:not([hidden]):not([data-closed])'

// Exclude `data-base-ui-inert` so non-modal Popover / Menu / Select toggles do not trigger
// elevated surface geometry sync or settle loops.
export const SUPPRESSION_OBSERVED_ATTRS = [
  'inert',
  'data-closed',
  'aria-hidden',
  PROTECTED_SUPPRESSED_ATTR,
  'data-peek',
] as const

export interface PlaceholderSuppressionSignals {
  /** False when the flow placeholder is detached from the document. */
  connected: boolean
  /**
   * True when an ancestor carries native `inert`, `[data-closed]`, an explicit non-Base-UI
   * `aria-hidden="true"`, or `[data-protected-suppressed]`.
   */
  hardSuppressed: boolean
  /**
   * True when Base UI's FloatingFocusManager applied `aria-hidden="true"` within a
   * `[data-base-ui-inert]` subtree (modal dialogs, context menus, or external-input comboboxes).
   */
  baseUiAriaHidden: boolean
  /**
   * True when an external modal dialog (other than this surface's owning modal) is currently open
   * in the coordinated Top Layer or in the DOM.
   */
  hasActiveExternalModal: boolean
}

/**
 * Decides whether an ElevatedInlineSurface should suppress (hide) its Top Layer.
 * Hard suppression signals (detached placeholder, native `inert`, `[data-closed]`, explicit
 * non-Base-UI `aria-hidden="true"`, or `[data-protected-suppressed]`) always hide the surface.
 * Non-modal Base UI overlays (Popover, DropdownMenu, Select, Combobox, ContextMenu) stack above
 * `elevated-inline` in the coordinated Top Layer and keep background elevated cards visible;
 * Base UI's `aria-hidden` suppresses only while an external modal dialog is active.
 */
export function shouldSuppressElevatedPlaceholder(signals: PlaceholderSuppressionSignals): boolean {
  if (!signals.connected) return true
  if (signals.hardSuppressed) return true
  if (signals.baseUiAriaHidden) return signals.hasActiveExternalModal
  return false
}
