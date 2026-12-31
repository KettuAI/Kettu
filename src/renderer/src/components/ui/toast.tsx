import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent,
  type RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import { Alert02Icon, Archive03Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon, type IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { DEFAULT_EVENT_TOAST_DURATION_MS } from '@shared/attention-toast'
import {
  Toaster as AffectToaster,
  toast as affectToast,
  type ToastId,
  type ToastOptions as AffectToastOptions,
  type ToastTitleParts,
} from '@renderer/components/affect/toaster'
import { applyHostTopLayerWrapperStyle } from '@renderer/components/ui/top-layer'
import { createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'
import { ThemedToast, toastSpot } from '@renderer/features/shell/themed-toast'
import { useThemeComponent, useThemeLayout } from '@renderer/features/theme-components/hooks'
import { isComposerMenuOpen, subscribeComposerMenuOpen } from '@renderer/lib/composer-menu-state'
import { deepActiveElement } from '@renderer/lib/affect-popover'
import {
  attachProtectedShadowMirror,
  createProtectedRootElement,
  registerOverlayShadowRoot,
} from '@renderer/lib/protected-surface'
import {
  createToastFloorStore,
  PROTECTED_TOP_LAYER_CLASS,
  resolveToastAnchorLayout,
  resolveToastFloorTop,
  resolveToastTier,
  toastAreaUnder,
  type RectBox,
  type ToastAnchorLayout,
  type ToastFloorCandidate,
} from '@renderer/lib/protected-surface-core'
import {
  activateTopLayer,
  activeTopLayerTiers,
  deactivateTopLayer,
  getActivePageElevatedRects,
  nextTopLayerId,
  subscribeTopLayerChange,
} from '@renderer/lib/top-layer'
import { useOverlayStore } from '@renderer/stores/overlays'
import { prefersReducedMotion } from '@renderer/stores/settings'

/** What a toast reports, which picks its icon and its color. */
export type ToastTone = 'success' | 'warning' | 'info'

export interface ToastOptions {
  tone?: ToastTone
  /** The icon of a toast without a tone, such as an archive box for "Archived". */
  icon?: IconSvgElement
  /** In ms; the default suits a message that is read once. */
  duration?: number
  /** A line under the title, such as what went wrong for each of several items. */
  description?: string
  /** Optional second action button shown beside the primary action. */
  secondaryAction?: ToastActionSpec
}

// The toasts on screen, so the layer can tell the browser pane it is covered.
const open = new Set<ToastId>()
const closeTimers = new Map<ToastId, ReturnType<typeof setTimeout>>()
const listeners = new Set<() => void>()
const changed = () => listeners.forEach((listener) => listener())
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
const anyOpen = () => open.size > 0

// As long as the toaster keeps a closed toast on screen while it fades.
const EXIT_MS = 420

const markOpen = (id: ToastId) => {
  const timer = closeTimers.get(id)
  if (timer !== undefined) {
    clearTimeout(timer)
    closeTimers.delete(id)
  }
  open.add(id)
  changed()
}

// A closed toast still covers the page while it fades, so the page stays a still until it is gone.
const onDismiss = (closed: ToastId) => {
  const existing = closeTimers.get(closed)
  if (existing !== undefined) clearTimeout(existing)
  closeTimers.set(
    closed,
    setTimeout(() => {
      closeTimers.delete(closed)
      open.delete(closed)
      changed()
    }, EXIT_MS),
  )
}

function track(show: (options: AffectToastOptions) => ToastId, options: AffectToastOptions) {
  const id = show({ ...options, onDismiss })
  markOpen(id)
  return id
}

export interface ToastActionSpec {
  label: string
  icon?: IconSvgElement
  onClick: (button: HTMLElement) => void
  /** Keeps the toast open after the action is clicked so the caller controls dismissal. */
  keepOpen?: boolean
}

const actionOf = (action: ToastActionSpec) => ({
  label: action.label,
  ...(action.icon && {
    icon: <HugeiconsIcon icon={action.icon} strokeWidth={1.9} aria-hidden className="size-3.5" />,
  }),
  onClick: (event: MouseEvent<HTMLButtonElement>) => {
    if (action.keepOpen) event.preventDefault()
    action.onClick(event.currentTarget)
  },
})

/** A title around a name: the name stands out, and is what gets cut when they do not fit. */
export interface NamedTitle {
  parts: ToastTitleParts
}

export type ToastTitle = string | NamedTitle

// Stands in for the name while the sentence around it is read, so a name that repeats a word of
// the sentence is not taken for it.
const NAME = '\uE000'

/** The title that `say` makes of `name`, such as “Archived “Fix the login””. */
export function namedTitle(say: (name: string) => string, name: string): NamedTitle {
  const [before = '', after = ''] = say(NAME).split(NAME)
  return { parts: [before, name, after] }
}

const wordsOf = (title: ToastTitle): { title: string; titleParts?: ToastTitleParts } =>
  typeof title === 'string'
    ? { title, titleParts: undefined }
    : { title: title.parts.join(''), titleParts: title.parts }

/** A toast's icon by its tone, or the one it was given; an archive box closes its lid. */
function markOf(tone: ToastTone | undefined, icon: IconSvgElement | undefined) {
  if (tone === 'warning') {
    return (
      <HugeiconsIcon
        icon={Alert02Icon}
        strokeWidth={1.9}
        aria-hidden
        className="size-4 text-toast-warning"
      />
    )
  }
  if (!icon) return undefined
  return (
    <HugeiconsIcon
      icon={icon}
      strokeWidth={1.9}
      aria-hidden
      data-lid={icon === Archive03Icon ? '' : undefined}
      className="size-4 text-toast-muted"
    />
  )
}

/** 显示一条 Toast 并返回其 ID，供调用方按需调用 `dismissToast` 提前关闭。 */
export function showToast(
  title: ToastTitle,
  action?: ToastActionSpec,
  options: ToastOptions = {},
): ToastId {
  const { tone, icon, duration, description, secondaryAction } = options
  const show =
    tone === 'success' ? affectToast.success : tone === 'info' ? affectToast.info : affectToast
  const words = wordsOf(title)
  return track((settings) => show(words.title, settings), {
    titleParts: words.titleParts,
    icon: markOf(tone, icon),
    ...(tone === 'warning' && { tone }),
    ...(description !== undefined && { description }),
    ...(action && { action: actionOf(action) }),
    ...(secondaryAction && { secondaryAction: actionOf(secondaryAction) }),
    ...((duration !== undefined || action || secondaryAction) && { duration: duration ?? 6000 }),
  })
}

/**
 * Confirms a finished action under the top bar, such as a removal whose row is gone. An
 * action, such as Undo, keeps the toast up longer and closes it when chosen.
 */
export function toast(
  title: ToastTitle,
  action?: ToastActionSpec,
  options: ToastOptions = {},
): void {
  void showToast(title, action, options)
}

/**
 * Confirms a reversible removal under the top bar with an undo action and countdown. Passing
 * the same `id` updates the toast in place and restarts its countdown; `onDismiss` runs once the
 * toast closes.
 */
export function undoToast(
  content: { title: ToastTitle; description?: string },
  action: ToastActionSpec,
  options: {
    id?: ToastId
    duration?: number
    tone?: ToastTone
    /** The icon of a toast without a tone, as `toast` takes it. */
    icon?: IconSvgElement
    onDismiss?: () => void
  } = {},
): ToastId {
  const { tone } = options
  const show =
    tone === 'success' ? affectToast.success : tone === 'info' ? affectToast.info : affectToast
  const words = wordsOf(content.title)
  const id = show(words.title, {
    ...(options.id !== undefined && { id: options.id }),
    titleParts: words.titleParts,
    icon: markOf(tone, options.icon),
    tone: tone === 'warning' ? tone : undefined,
    description: content.description,
    action: actionOf(action),
    duration: options.duration ?? 8000,
    onDismiss: (closed) => {
      onDismiss(closed)
      options.onDismiss?.()
    },
  })
  markOpen(id)
  return id
}

/** Closes an active toast by id. */
export function dismissToast(id: ToastId): void {
  affectToast.dismiss(id)
}

/**
 * A toast that stays while work goes on, with an action such as Cancel, which closes it; the
 * caller updates its title and closes it once the work is done.
 */
export function lastingToast(title: string, action: { label: string; onClick: () => void }) {
  const settings = { duration: Infinity, action: actionOf(action), onDismiss }
  const id = track((options) => affectToast.loading(title, options), settings)
  return {
    update: (next: string) => affectToast.loading(next, { ...settings, id }),
    close: () => affectToast.dismiss(id),
  }
}

/**
 * A toast that spins while work goes on and turns into its outcome in place: `done`, with an
 * action on what it made when given, or `failed` with an action such as Retry; `close` takes it
 * away, as when the work was cancelled.
 */
export function progressToast(title: string) {
  const id = track((options) => affectToast.loading(title, options), { duration: Infinity })
  return {
    // Undefined in place of the spinner's Infinity: the toaster's own time on screen.
    done: (next: string, action?: { label: string; onClick: () => void }) =>
      affectToast.success(next, {
        id,
        duration: action ? 6000 : undefined,
        ...(action && { action: actionOf(action) }),
        onDismiss,
      }),
    failed: (next: string, action: { label: string; onClick: () => void }) =>
      affectToast(next, {
        id,
        icon: (
          <HugeiconsIcon
            icon={Alert02Icon}
            strokeWidth={1.9}
            aria-hidden
            className="size-4 text-toast-warning"
          />
        ),
        tone: 'warning',
        action: actionOf(action),
        duration: 6000,
        onDismiss,
      }),
    close: () => affectToast.dismiss(id),
  }
}

/**
 * Says what happened out of view, such as a turn that ended in another session, with an action
 * that goes there. Given the `id` of one still on screen, it changes that one in place and starts
 * its time again; `onClose` runs once it goes.
 */
export function eventToast(
  content: { title: string; description?: string; warning?: boolean },
  action: ToastActionSpec,
  options: {
    id?: ToastId
    duration?: number
    secondaryAction?: ToastActionSpec
    onClose?: () => void
  } = {},
): ToastId {
  const id = affectToast(content.title, {
    ...(options.id !== undefined && { id: options.id }),
    description: content.description,
    icon: content.warning ? (
      <HugeiconsIcon
        icon={Alert02Icon}
        strokeWidth={1.9}
        aria-hidden
        className="size-4 text-toast-warning"
      />
    ) : undefined,
    tone: content.warning ? 'warning' : undefined,
    action: actionOf(action),
    secondaryAction: options.secondaryAction ? actionOf(options.secondaryAction) : undefined,
    duration: options.duration ?? DEFAULT_EVENT_TOAST_DURATION_MS,
    onDismiss: (closed) => {
      onDismiss(closed)
      options.onClose?.()
    },
  })
  markOpen(id)
  return id
}

/**
 * A warning that stays until it is closed or its action is chosen, such as the notice of an
 * unexpected quit; `onClose` runs either way, once.
 */
export function noticeToast(
  title: string,
  action: { label: string; onClick: () => void },
  onClose: () => void,
) {
  const mark = (
    <HugeiconsIcon
      icon={Alert02Icon}
      strokeWidth={1.9}
      aria-hidden
      className="size-4 text-toast-warning"
    />
  )
  const id = affectToast(title, {
    icon: mark,
    tone: 'warning',
    duration: Infinity,
    action: actionOf(action),
    onDismiss: (closed) => {
      onDismiss(closed)
      onClose()
    },
  })
  markOpen(id)
}

// What toasts are centred over: the main area, or its part beside the side panel while one shows.
type ToastSlot = 'main' | 'content'
const areas: Record<ToastSlot, HTMLElement | null> = { main: null, content: null }
const areaListeners = new Set<() => void>()
const subscribeArea = (listener: () => void) => {
  areaListeners.add(listener)
  return () => areaListeners.delete(listener)
}
const currentArea = () => areas.content ?? areas.main

function setArea(slot: ToastSlot, element: HTMLElement | null) {
  if (areas[slot] === element) return
  areas[slot] = element
  areaListeners.forEach((listener) => listener())
}

/** Makes the element's box what toasts are centred over while `enabled`. */
export function useToastArea(
  slot: ToastSlot,
  element: RefObject<HTMLElement | null>,
  enabled = true,
) {
  useLayoutEffect(() => {
    if (!enabled) return
    setArea(slot, element.current)
    return () => setArea(slot, null)
  }, [slot, element, enabled])
}

// What toasts sit above when they fall back to the bottom of the area (an approval card holding
// the top), such as the active composer, its open tray, and the visible scroll-to-bottom pill.
export type ToastFloorSlot = 'composer' | 'tray' | 'scroll-bottom'
const floorStore = createToastFloorStore<ToastFloorSlot, HTMLElement>([
  'composer',
  'tray',
  'scroll-bottom',
])
const subscribeFloor = (listener: () => void) => floorStore.subscribe(listener)
const currentFloors = () => floorStore.snapshot()

/** Keeps bottom toasts above `element` while `enabled`, clear of composer, tray, and jump pill. */
export function useToastFloor(
  slot: ToastFloorSlot,
  element: RefObject<HTMLElement | null>,
  enabled = true,
) {
  useLayoutEffect(() => {
    if (!enabled) return
    const target = element.current
    floorStore.set(slot, target)
    return () => {
      floorStore.release(slot, target)
    }
  }, [slot, element, enabled])
}

// What top toasts step under when they would overlap it side by side, such as the find bar.
export type ToastCeilingSlot = 'find'
const ceilingStore = createToastFloorStore<ToastCeilingSlot, HTMLElement>(['find'])
const subscribeCeiling = (listener: () => void) => ceilingStore.subscribe(listener)
const currentCeilings = () => ceilingStore.snapshot()

/** Keeps top toasts below `element` while `enabled` and the two would overlap side by side. */
export function useToastCeiling(
  slot: ToastCeilingSlot,
  element: RefObject<HTMLElement | null>,
  enabled = true,
) {
  useLayoutEffect(() => {
    if (!enabled) return
    const target = element.current
    ceilingStore.set(slot, target)
    return () => {
      ceilingStore.release(slot, target)
    }
  }, [slot, element, enabled])
}

function measureCeiling(el: HTMLElement): RectBox | null {
  if (!el.isConnected) return null
  const { left, top, right, bottom, width, height } = el.getBoundingClientRect()
  return width > 0 && height > 0 ? { left, top, right, bottom, width, height } : null
}

// The toaster's inline inset from its anchor strip (`--ui-ts-offset` of `.ui-ts[data-inline]`), and
// the one its phone media query sets instead.
const TOAST_INSET = 20
const PHONE_TOAST_INSET = 12
const PHONE_TOASTER = '(max-width: 600px)'
// Between the top bar's lower edge and a top toast.
const TOP_GAP = 8

const centerOf = ({ left, width }: ToastAnchorLayout): number => left + width / 2

function toastInsetNow(): number {
  return window.matchMedia(PHONE_TOASTER).matches ? PHONE_TOAST_INSET : TOAST_INSET
}

// Top toasts hang a gap under the top bar, which a theme may resize.
function topAnchorOffsetOf(area: HTMLElement, toastInset: number): number {
  const bar = Number.parseFloat(window.getComputedStyle(area).getPropertyValue('--head-height'))
  return (Number.isFinite(bar) && bar > 0 ? bar : 52) + TOP_GAP - toastInset
}

function measureToastFloorCandidate(el: HTMLElement): ToastFloorCandidate | null {
  if (!el.isConnected) return null
  const floorRect = el.getBoundingClientRect()
  const height = Math.max(floorRect.height, el.offsetHeight)
  if (!(height > 0)) return null
  let restingTop: number | null = null
  const parent = el.offsetParent
  if (parent instanceof HTMLElement && typeof window !== 'undefined') {
    const style = window.getComputedStyle(el)
    const hasOwnTransform =
      (style.transform !== '' && style.transform !== 'none') ||
      (style.translate !== '' && style.translate !== 'none') ||
      (style.scale !== '' && style.scale !== 'none')
    if (hasOwnTransform) {
      const parentRect = parent.getBoundingClientRect()
      restingTop = parentRect.top + parent.clientTop + el.offsetTop - parent.scrollTop
    }
  }
  return {
    top: floorRect.top,
    height,
    restingTop,
  }
}

interface IsolatedToastHost {
  root: HTMLDivElement
  topLayer: HTMLDivElement
  destroy: () => void
}

interface ToastHostRecord {
  layerId: string
  host: HTMLDivElement
  /** Holds the toaster, and moves between the themed host and the isolated one. */
  mount: HTMLDivElement
  isolated: IsolatedToastHost | null
}

function createToastHostRecord(): ToastHostRecord {
  const layerId = nextTopLayerId('host-toast')
  const host = document.createElement('div')
  host.setAttribute('popover', 'manual')
  host.setAttribute('data-kettu-top-layer', 'toast')
  // Base UI hides everything outside an open dialog from screen readers except [aria-live]
  // elements. Its own value stays off: the live regions inside announce the toasts.
  host.setAttribute('aria-live', 'off')
  host.className = 'kettu-host-top-layer'
  applyHostTopLayerWrapperStyle(host)
  const mount = document.createElement('div')
  mount.style.pointerEvents = 'none'
  host.appendChild(mount)
  // Mount in Light DOM inside document.body so toasts take theme tokens, fonts, and theme.css.
  document.body.appendChild(host)
  return { layerId, host, mount, isolated: null }
}

// A shadow root beside <body> with only the built-in styles, for toasts over a trust surface.
function createIsolatedToastHost(): IsolatedToastHost {
  const host = document.createElement('div')
  host.setAttribute('data-kettu-top-layer', 'toast')
  const shadowRoot = host.attachShadow({ mode: 'open' })
  const topLayer = document.createElement('div')
  topLayer.setAttribute('popover', 'manual')
  topLayer.className = PROTECTED_TOP_LAYER_CLASS
  const root = createProtectedRootElement()
  topLayer.appendChild(root)
  shadowRoot.appendChild(topLayer)
  document.documentElement.appendChild(host)
  const cleanupMirror = attachProtectedShadowMirror(shadowRoot, 'overlay', root)
  const cleanupRegistry = registerOverlayShadowRoot(shadowRoot)
  return {
    root,
    topLayer,
    destroy: () => {
      cleanupRegistry()
      cleanupMirror()
      host.remove()
    },
  }
}

interface AnimationMark {
  animation: Animation
  target: Element | null
  pseudoElement: string | null
  name: string
}

function cssAnimationsIn(mount: HTMLElement): AnimationMark[] {
  if (typeof mount.getAnimations !== 'function') return []
  return mount.getAnimations({ subtree: true }).flatMap((animation) => {
    if (!(animation instanceof CSSAnimation)) return []
    if (!(animation.effect instanceof KeyframeEffect)) return []
    const { target, pseudoElement } = animation.effect
    return [{ animation, target, pseudoElement, name: animation.animationName }]
  })
}

// Moving the toaster restarts its CSS animations, such as the ring that counts a toast's time
// down, and drops the focus, so both carry on from where they were.
function moveToastMount(record: ToastHostRecord, parent: HTMLElement, show: () => void): void {
  const { mount } = record
  const before = cssAnimationsIn(mount).map((mark) => ({
    ...mark,
    time: mark.animation.currentTime,
  }))
  const active = deepActiveElement()
  const focused = active instanceof HTMLElement && mount.contains(active) ? active : null
  parent.appendChild(mount)
  show()
  for (const { animation, target, pseudoElement, name } of cssAnimationsIn(mount)) {
    const old = before.find(
      (mark) =>
        mark.target === target && mark.pseudoElement === pseudoElement && mark.name === name,
    )
    if (old && old.time !== null) animation.currentTime = old.time
  }
  focused?.focus({ preventScroll: true })
}

/** Whether the open dialogs keep the toasts in a layer the theme does not reach. */
const standsApart = () => resolveToastTier(activeTopLayerTiers()) === 'protected-toast'

/** Shows the toasts in the layer the open dialogs call for: always readable, above all of them. */
function showToastLayer(record: ToastHostRecord): void {
  const tier = resolveToastTier(activeTopLayerTiers())
  if (tier === 'protected-toast') {
    const isolated = (record.isolated ??= createIsolatedToastHost())
    const show = () => activateTopLayer({ id: record.layerId, element: isolated.topLayer, tier })
    if (record.mount.parentElement === isolated.root) show()
    else moveToastMount(record, isolated.root, show)
    return
  }
  const show = () => activateTopLayer({ id: record.layerId, element: record.host, tier })
  if (record.mount.parentElement === record.host) show()
  else moveToastMount(record, record.host, show)
  dropIsolatedToastHost(record)
}

function hideToastLayer(record: ToastHostRecord): void {
  deactivateTopLayer(record.layerId)
  if (record.mount.parentElement !== record.host) record.host.appendChild(record.mount)
  dropIsolatedToastHost(record)
}

function dropIsolatedToastHost(record: ToastHostRecord): void {
  const { isolated } = record
  record.isolated = null
  isolated?.destroy()
}

/** The toasts' layer, mounted once at the app's root. */
export function Toaster() {
  const { t } = useTranslation('common')
  const id = useId()
  const shown = useSyncExternalStore(subscribe, anyOpen)
  const area = useSyncExternalStore(subscribeArea, currentArea)
  const floorElements = useSyncExternalStore(subscribeFloor, currentFloors)
  const ceilingElements = useSyncExternalStore(subscribeCeiling, currentCeilings)
  const composerMenuOpen = useSyncExternalStore(subscribeComposerMenuOpen, isComposerMenuOpen)
  const [placement, setPlacement] = useState<'bottom' | 'top'>('top')
  const [portalRoot, setPortalRoot] = useState<HTMLElement | null>(null)
  // Over a trust surface the toasts stand apart from the theme, so Kettu draws them there.
  const isolated = useSyncExternalStore(subscribeTopLayerChange, standsApart)
  const themed = useThemeComponent('window.toast')
  const spot = toastSpot(useThemeLayout('window.toast')?.at)
  const hostRef = useRef<ToastHostRecord | null>(null)
  const frame = useRef<HTMLDivElement>(null)
  const prevLayoutRef = useRef<ToastAnchorLayout | null>(null)
  const prevUnderDialogRef = useRef(false)
  const floorAnimRef = useRef<Animation | null>(null)

  useLayoutEffect(() => {
    if (typeof document === 'undefined' || !document.body) return
    const record = createToastHostRecord()
    hostRef.current = record
    // eslint-disable-next-line react-hooks/set-state-in-effect -- sync Light DOM portal container lifecycle
    setPortalRoot(record.mount)
    return () => {
      floorAnimRef.current?.cancel()
      floorAnimRef.current = null
      prevLayoutRef.current = null
      hideToastLayer(record)
      record.host.remove()
      hostRef.current = null
      setPortalRoot(null)
    }
  }, [])

  // Enter the controlled Top Layer only while at least one toast is active so closed toast hosts
  // keep zero idle Top Layer footprint, and follow the dialogs that open and close meanwhile.
  useLayoutEffect(() => {
    const record = hostRef.current
    if (!record) return
    if (!shown) {
      hideToastLayer(record)
      return
    }
    const show = () => showToastLayer(record)
    show()
    return subscribeTopLayerChange(show)
  }, [shown, portalRoot])

  // A toast can cover the browser pane's native view when it overlaps it, without holding a
  // hover-peeking sidebar open.
  useEffect(() => {
    useOverlayStore.getState().set(id, shown, { passive: true })
    return () => useOverlayStore.getState().set(id, false)
  }, [id, shown])

  // Position the zero-height anchor strip over the active area: top-center under the top bar and
  // below an overlapping find bar, or bottom-center above the composer while an elevated inline
  // approval card occupies the top toast zone. Skip DOM measurements and observer churn while no
  // toast is visible so session switches never force synchronous layout for an empty toaster.
  useLayoutEffect(() => {
    const box = frame.current
    if (!box) return
    if (!shown) {
      floorAnimRef.current?.cancel()
      floorAnimRef.current = null
      prevLayoutRef.current = null
      return
    }
    const fit = () => {
      const elevatedRects = getActivePageElevatedRects()
      const toastInset = toastInsetNow()
      if (!area) {
        const viewportRect = {
          left: 0,
          top: 0,
          right: window.innerWidth,
          bottom: window.innerHeight,
          width: window.innerWidth,
          height: window.innerHeight,
        }
        const resolved = resolveToastAnchorLayout({
          area: viewportRect,
          floorTop: viewportRect.bottom,
          elevatedRects,
          topAnchorOffset: topAnchorOffsetOf(document.documentElement, toastInset),
          toastInset,
          prefer: spot.edge,
          align: spot.side,
        })
        prevLayoutRef.current = null
        floorAnimRef.current?.cancel()
        floorAnimRef.current = null
        setPlacement((prev) => (prev === resolved.placement ? prev : resolved.placement))
        box.style.inset =
          resolved.placement === 'top' ? `${resolved.anchorTop}px 0 auto 0` : 'auto 0 0 0'
        box.style.width = ''
        box.style.height = '0px'
        return
      }
      const rect = area.getBoundingClientRect()
      const tier = resolveToastTier(activeTopLayerTiers())
      const candidates: ToastFloorCandidate[] = []
      for (const el of floorElements) {
        const measured = measureToastFloorCandidate(el)
        if (measured) candidates.push(measured)
      }
      const floorTop = resolveToastFloorTop(rect.bottom, candidates)
      const ceilingRects: RectBox[] = []
      for (const el of ceilingElements) {
        const measured = measureCeiling(el)
        if (measured) ceilingRects.push(measured)
      }
      const resolved = resolveToastAnchorLayout({
        area: toastAreaUnder(
          {
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
            width: rect.width,
            height: rect.height,
          },
          tier,
          spot.side,
          window.innerWidth,
        ),
        floorTop,
        elevatedRects,
        ceilingRects,
        topAnchorOffset: topAnchorOffsetOf(area, toastInset),
        toastInset,
        prefer: spot.edge,
        align: spot.side,
      })
      const prevLayout = prevLayoutRef.current
      prevLayoutRef.current = resolved
      // A dialog that opens or closes moves the center; a resized area moves its toasts with it.
      const underDialog = tier !== 'toast'
      const dialogMoved = prevUnderDialogRef.current !== underDialog
      prevUnderDialogRef.current = underDialog
      setPlacement((prev) => (prev === resolved.placement ? prev : resolved.placement))
      box.style.inset = `${resolved.anchorTop}px auto auto ${resolved.left}px`
      box.style.width = `${resolved.width}px`
      box.style.height = '0px'
      const shouldGlide =
        shown &&
        prevLayout !== null &&
        prevLayout.placement === resolved.placement &&
        (dialogMoved ||
          (prevLayout.left === resolved.left && prevLayout.width === resolved.width)) &&
        (Math.abs(prevLayout.anchorTop - resolved.anchorTop) > 0.5 ||
          Math.abs(centerOf(prevLayout) - centerOf(resolved)) > 0.5) &&
        typeof box.animate === 'function' &&
        !prefersReducedMotion()
      if (shouldGlide) {
        const deltaX = centerOf(prevLayout) - centerOf(resolved)
        const deltaY = prevLayout.anchorTop - resolved.anchorTop
        floorAnimRef.current?.cancel()
        floorAnimRef.current = box.animate(
          [{ transform: `translate(${deltaX}px, ${deltaY}px)` }, { transform: 'translate(0, 0)' }],
          { duration: 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
        )
        // A canceled glide rejects this promise, which nothing waits for.
        floorAnimRef.current.finished?.catch(() => {})
      } else if (
        prevLayout !== null &&
        (prevLayout.placement !== resolved.placement ||
          prevLayout.left !== resolved.left ||
          prevLayout.width !== resolved.width)
      ) {
        floorAnimRef.current?.cancel()
        floorAnimRef.current = null
      }
    }
    fit()
    const resizeDefer = area ? createShellResizeDeferrer(area, fit) : null
    const observer = new ResizeObserver(() => {
      if (resizeDefer?.defer()) return
      fit()
    })
    if (area) observer.observe(area)
    const observedParents = new Set<HTMLElement>()
    const onFloorTransitionEnd = (event: TransitionEvent) => {
      if (event.target === event.currentTarget) fit()
    }
    for (const el of floorElements) {
      observer.observe(el)
      el.addEventListener('transitionend', onFloorTransitionEnd)
      const parent = el.offsetParent
      if (parent instanceof HTMLElement && parent !== area && !observedParents.has(parent)) {
        observedParents.add(parent)
        observer.observe(parent)
      }
    }
    // The find bar slides in a few pixels, which a resize observer does not see.
    const onCeilingAnimationEnd = (event: AnimationEvent) => {
      if (event.target === event.currentTarget) fit()
    }
    for (const el of ceilingElements) {
      observer.observe(el)
      el.addEventListener('animationend', onCeilingAnimationEnd)
    }
    const shell = area?.closest<HTMLElement>('.ui-as-app')
    const onShellTransitionEnd = (event: TransitionEvent) => {
      if (event.target === shell && event.propertyName === 'grid-template-columns') fit()
    }
    shell?.addEventListener('transitionend', onShellTransitionEnd)
    window.addEventListener('resize', fit)
    const unsubscribeTopLayer = subscribeTopLayerChange(fit)
    return () => {
      resizeDefer?.dispose()
      observer.disconnect()
      for (const el of floorElements) {
        el.removeEventListener('transitionend', onFloorTransitionEnd)
      }
      for (const el of ceilingElements) {
        el.removeEventListener('animationend', onCeilingAnimationEnd)
      }
      shell?.removeEventListener('transitionend', onShellTransitionEnd)
      window.removeEventListener('resize', fit)
      unsubscribeTopLayer()
    }
  }, [area, floorElements, ceilingElements, shown, portalRoot, spot.edge, spot.side])

  const hideForComposerMenu = placement === 'bottom' && composerMenuOpen

  if (!portalRoot) return null
  return createPortal(
    <div
      ref={frame}
      data-kettu-slot="toast"
      data-toast-placement={placement}
      className="kettu-toasts fixed z-(--layer-toast)"
      style={{
        pointerEvents: 'none',
        ...(hideForComposerMenu ? { opacity: 0, visibility: 'hidden' } : undefined),
      }}
    >
      <AffectToaster
        inline
        position={`${placement}-${spot.side}`}
        label={t('toasts.region')}
        closeLabel={t('actions.dismiss')}
        gap={12}
        peek={8}
        ring
        overlayLayer={shown}
        draw={
          themed && !isolated ? (toast) => <ThemedToast of={themed} toast={toast} /> : undefined
        }
        className="pointer-events-auto app-region-no-drag"
      />
    </div>,
    portalRoot,
  )
}
