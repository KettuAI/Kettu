import { useEffect, useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { EditorView } from '@codemirror/view'
import { BubbleChatIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  DragDropProvider,
  DragOverlay,
  PointerSensor,
  type DragEndEvent,
  type DragMoveEvent,
  type DragStartEvent,
} from '@dnd-kit/react'
import { computeLiftedRowTop, SIDEBAR_SORT_SETTLE_DURATION_MS } from '@shared/sidebar-reorder-shift'
import '@renderer/features/board/drag-overlay.css'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { pressesInside } from '@renderer/components/tab-sensors'
import { notifyOverlayGeometryChange } from '@renderer/features/browser/overlay-cover'
import { Glyph } from '@renderer/features/shell/glyph'
import { hostOfSession, sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { prefersReducedMotion } from '@renderer/stores/settings'
import { bringHere } from '@renderer/app/session-window'
import { dropViewAt } from '@renderer/stores/view'
import {
  clearSessionComposerSettling,
  splitSize,
  dragEnded,
  dragMoved,
  dragStarted,
  useSessionDragStore,
  viewOf,
  type SessionComposerSettling,
  type SessionDragData,
} from './session-drag-model'
import {
  finishSidebarLiftedSettle,
  readSidebarDragPointerY,
  resolveSettlingSlotTop,
  subscribeSidebarDragPointerY,
  useSidebarReorderStore,
  type SidebarLiftedRowSnapshot,
  type SidebarSettlingRow,
} from './sidebar-reorder'
import type { Box } from './layout'

const pointerDefaults = PointerSensor.defaults.activationConstraints
const sensors = [
  PointerSensor.configure({
    preventActivation: pressesInside,
    activationConstraints: (event, source) => {
      const constraints =
        typeof pointerDefaults === 'function' ? pointerDefaults(event, source) : pointerDefaults
      // Mouse defaults are [Delay, Distance]; keep only Distance so a hold remains a click.
      return event.pointerType === 'mouse' ? constraints?.slice(1) : constraints
    },
  }),
]

const pointerOf = (event: DragStartEvent | DragMoveEvent | DragEndEvent) => {
  const { x, y } = event.operation.position.current
  return { x, y }
}

const initialPointerOf = (event: DragStartEvent) => {
  const { x, y } = event.operation.position.initial
  return { x, y }
}

/** The drag provider around the sidebar and the main area, with the chip under the pointer. */
export function SplitDragProvider({ children }: { children: React.ReactNode }) {
  const start = (event: DragStartEvent) => {
    const data = event.operation.source?.data as SessionDragData | undefined
    const sourceElement =
      event.operation.source?.element instanceof HTMLElement ? event.operation.source.element : null
    if (data?.sessionId || data?.rowId) {
      dragStarted(data, pointerOf(event), initialPointerOf(event), sourceElement)
    }
  }
  const move = (event: DragMoveEvent) => {
    // The operation's position is still the one before this move; the move's own is `to`.
    dragMoved(event.to ?? pointerOf(event))
  }
  const end = (event: DragEndEvent) => {
    const drop = dragEnded(event.canceled)
    const size = splitSize()
    if (!drop || !size) return
    const view = viewOf(drop.data)
    if (!view) return
    const place = (): void => dropViewAt(view, drop.place, size)
    if (view.kind === 'session') void bringHere(view.sessionId, place)
    else place()
  }
  return (
    <DragDropProvider sensors={sensors} onDragStart={start} onDragMove={move} onDragEnd={end}>
      {children}
      <DragOverlay dropAnimation={null}>
        <SessionChip />
      </DragOverlay>
      <SidebarLiftedRow />
      <SessionComposerDragOverlay />
    </DragDropProvider>
  )
}

const SVG_NS = 'http://www.w3.org/2000/svg'
const SVG_URL_ATTRS = ['fill', 'stroke', 'clip-path', 'mask', 'filter'] as const
const CLONED_STRIP_ATTRS = [
  'tabindex',
  'role',
  'aria-label',
  'aria-expanded',
  'aria-current',
  'aria-pressed',
  'aria-haspopup',
  'data-sidebar-row',
  'data-session-id',
  'data-pick-id',
  'data-row-stop',
  'data-sidebar-group',
  'data-task-id',
  'data-kettu-slot',
  'data-popup-open',
  'data-multi-selected',
  'data-glide-active',
  'data-glide-covered',
] as const

function sanitizeClonedRowElement(root: Element, suffix: string): void {
  const idMap = new Map<string, string>()
  const remapIds = (el: Element) => {
    const id = el.getAttribute('id')
    if (id && el.namespaceURI === SVG_NS) {
      const nextId = `${id}-${suffix}`
      idMap.set(id, nextId)
      el.setAttribute('id', nextId)
    } else if (id) {
      el.removeAttribute('id')
    }
    for (const child of Array.from(el.children)) remapIds(child)
  }
  remapIds(root)

  const stripAttrs = (el: Element) => {
    for (const attr of CLONED_STRIP_ATTRS) el.removeAttribute(attr)
    if (idMap.size > 0 && el.namespaceURI === SVG_NS) {
      for (const attr of SVG_URL_ATTRS) {
        const value = el.getAttribute(attr)
        if (!value || !value.includes('url(#')) continue
        el.setAttribute(
          attr,
          value.replace(/url\(#([^)]+)\)/g, (match, rawId: string) => {
            const mapped = idMap.get(rawId)
            return mapped ? `url(#${mapped})` : match
          }),
        )
      }
    }
    for (const child of Array.from(el.children)) stripAttrs(child)
  }
  stripAttrs(root)
}

function cloneSidebarRowChildren(source: HTMLElement, token: number): DocumentFragment {
  const frag = document.createDocumentFragment()
  const suffix = `lifted-${token}`
  for (const child of Array.from(source.childNodes)) {
    const clone = child.cloneNode(true)
    if (clone instanceof Element) sanitizeClonedRowElement(clone, suffix)
    frag.appendChild(clone)
  }
  return frag
}

function SidebarLiftedRowCard({
  snapshot,
  active,
  settling,
}: {
  snapshot: SidebarLiftedRowSnapshot
  active: boolean
  settling: SidebarSettlingRow | null
}) {
  const cardRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const drawn = snapshot.drawn

  useLayoutEffect(() => {
    const card = cardRef.current
    const content = contentRef.current
    if (!card || !content) return
    const children = cloneSidebarRowChildren(snapshot.sourceElement, snapshot.token)
    if (drawn) {
      // A theme's style hangs on the row itself, so the copy is of the row and not of its content.
      const row = snapshot.sourceElement.cloneNode(false) as HTMLElement
      sanitizeClonedRowElement(row, `lifted-${snapshot.token}`)
      row.append(children)
      content.replaceChildren(row)
      card.style.height = `${snapshot.height}px`
    } else content.replaceChildren(children)
    const initialTop = computeLiftedRowTop(readSidebarDragPointerY(), snapshot.grabOffsetY)
    card.style.width = `${snapshot.width}px`
    card.style.transform = `translate3d(${snapshot.left}px, ${initialTop}px, 0)`
    notifyOverlayGeometryChange()
    return () => notifyOverlayGeometryChange()
  }, [snapshot, drawn])

  useEffect(() => {
    if (!active) return
    const card = cardRef.current
    if (card) delete card.dataset.settling
    const place = (pointerY: number) => {
      const el = cardRef.current
      if (!el) return
      const top = computeLiftedRowTop(pointerY, snapshot.grabOffsetY)
      el.style.transform = `translate3d(${snapshot.left}px, ${top}px, 0)`
    }
    place(readSidebarDragPointerY())
    return subscribeSidebarDragPointerY(place)
  }, [active, snapshot])

  useLayoutEffect(() => {
    if (!settling) return
    const card = cardRef.current
    if (!card || prefersReducedMotion()) {
      finishSidebarLiftedSettle(settling.id)
      return
    }
    const { top: targetTop, found } = resolveSettlingSlotTop(settling)
    if (found && Math.abs(targetTop - settling.fromTop) < 0.5) {
      finishSidebarLiftedSettle(settling.id)
      return
    }

    delete card.dataset.settling
    card.style.transform = `translate3d(${snapshot.left}px, ${settling.fromTop}px, 0)`
    // Commit the release frame before enabling the 250 ms settle transition.
    void card.offsetHeight
    card.dataset.settling = found ? 'slot' : 'fade'
    card.style.transform = `translate3d(${snapshot.left}px, ${targetTop}px, 0)`

    let finished = false
    const complete = () => {
      if (finished) return
      finished = true
      finishSidebarLiftedSettle(settling.id)
    }
    const onTransitionEnd = (event: TransitionEvent) => {
      if (event.target !== card) return
      if (event.propertyName === 'transform' || event.propertyName === 'opacity') {
        complete()
      }
    }
    card.addEventListener('transitionend', onTransitionEnd)
    const fallbackTimer = setTimeout(complete, SIDEBAR_SORT_SETTLE_DURATION_MS + 40)
    return () => {
      card.removeEventListener('transitionend', onTransitionEnd)
      clearTimeout(fallbackTimer)
    }
  }, [settling, snapshot.left])

  return (
    <div
      ref={cardRef}
      aria-hidden
      data-overlay-layer=""
      data-sidebar-lifted-row=""
      className="ui-as kettu-sort-lifted"
    >
      <div
        ref={contentRef}
        className={
          drawn ? 'flex size-full' : 'ui-as-side__item ui-as-chat-row__link kettu-sort-lifted__row'
        }
        style={drawn ? undefined : { paddingLeft: snapshot.paddingLeft }}
      />
    </div>
  )
}

function SidebarLiftedRow() {
  const lifted = useSidebarReorderStore((s) => s.lifted)
  const settling = useSidebarReorderStore((s) => s.settling)
  const snapshot = lifted ?? settling?.snapshot ?? null
  if (!snapshot || typeof document === 'undefined') return null
  return createPortal(
    <SidebarLiftedRowCard
      key={snapshot.token}
      snapshot={snapshot}
      active={lifted !== null}
      settling={settling}
    />,
    document.body,
  )
}

const SESSION_SETTLE_DURATION_MS = 230

function findVisibleComposer(selector: string): HTMLElement | null {
  for (const el of document.querySelectorAll<HTMLElement>(selector)) {
    if (!el.closest('[inert]') && el.checkVisibility?.() !== false) return el
  }
  return null
}

function findComposerElementForSettling(draft: string, paneId: string | null): HTMLElement | null {
  if (paneId) {
    const inPane = findVisibleComposer(`[data-split-pane="${CSS.escape(paneId)}"] [data-composer]`)
    if (inPane) return inPane
  }
  return (
    findVisibleComposer(`[data-composer-session="${CSS.escape(draft)}"]`) ??
    findVisibleComposer('[data-composer]')
  )
}

function findInsertedSessionChip(
  composer: HTMLElement | null,
  beforeChips: Set<Element>,
): HTMLElement | null {
  if (!composer) return null
  const chips = Array.from(composer.querySelectorAll<HTMLElement>('[data-chip]'))
  const added = chips.find((chip) => !beforeChips.has(chip))
  if (!added) return null
  const rect = added.getBoundingClientRect()
  return rect.width > 0 && rect.height > 0 ? added : null
}

function resolveSessionLandingPoint(
  composer: HTMLElement | null,
  fallbackX: number,
  fallbackY: number,
): { x: number; y: number; height: number } {
  if (!composer) return { x: fallbackX, y: fallbackY, height: 24 }
  const editorDom = composer.querySelector<HTMLElement>('.cm-editor')
  const view = editorDom ? EditorView.findFromDOM(editorDom) : null
  if (view) {
    const head = Math.max(0, view.state.selection.main.head - 2)
    const coords = view.coordsAtPos(head) ?? view.coordsAtPos(view.state.selection.main.head)
    if (coords && (coords.bottom > coords.top || coords.left > 0)) {
      const h = Math.max(18, coords.bottom - coords.top)
      return { x: coords.left, y: coords.top + h / 2, height: h }
    }
  }
  const content = composer.querySelector<HTMLElement>('.cm-content') ?? composer
  const rect = content.getBoundingClientRect()
  if (rect.width > 0 && rect.height > 0) {
    return {
      x: rect.left + Math.min(72, rect.width / 2),
      y: rect.top + Math.min(20, rect.height / 2),
      height: 24,
    }
  }
  return { x: fallbackX, y: fallbackY, height: 24 }
}

/**
 * Post-drop settle glide matching `FileDragOverlay`: glides the dragged session pill straight
 * into the newly inserted composer session chip and cross-fades cleanly into place.
 */
function SettlingSessionChipGhost({
  settling,
  onDone,
}: {
  settling: SessionComposerSettling
  onDone: (id: number) => void
}) {
  const ref = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return

    const halfW = (el.offsetWidth || 140) / 2
    const halfH = (el.offsetHeight || 28) / 2
    const pillH = el.offsetHeight || 28

    el.style.opacity = '1'
    el.style.transform = `translate3d(${(settling.fromX - halfW).toFixed(2)}px, ${(settling.fromY - halfH).toFixed(2)}px, 0) rotate(-2deg) scale(0.95)`

    let softTarget: HTMLElement | null = null
    let raf = 0

    const restoreSoftTarget = () => {
      if (softTarget) {
        softTarget.style.opacity = ''
        softTarget.style.transition = ''
        softTarget = null
      }
    }

    const composer = findComposerElementForSettling(settling.draft, settling.paneId)
    const initial = resolveSessionLandingPoint(composer, settling.fromX, settling.fromY)
    let targetX = initial.x
    let targetY = initial.y
    let targetScale = Math.max(0.66, Math.min(0.88, initial.height / pillH || 0.78))
    let chipLocked = false

    const lockChipIfMounted = () => {
      if (chipLocked) return
      const liveComposer = findComposerElementForSettling(settling.draft, settling.paneId)
      const inserted = findInsertedSessionChip(liveComposer, settling.beforeChips)
      if (!inserted) return
      chipLocked = true
      const rect = inserted.getBoundingClientRect()
      targetX = rect.left + rect.width / 2
      targetY = rect.top + rect.height / 2
      targetScale = Math.max(0.66, Math.min(0.88, rect.height / pillH || 0.78))
      softTarget = inserted
      softTarget.style.opacity = '0.18'
      softTarget.style.transition = `opacity ${SESSION_SETTLE_DURATION_MS}ms ease`
      requestAnimationFrame(() => {
        if (softTarget) softTarget.style.opacity = '1'
      })
    }

    lockChipIfMounted()
    const startTime = performance.now()
    const step = (now: number) => {
      if (!chipLocked) lockChipIfMounted()
      const rawT = Math.min(1, (now - startTime) / SESSION_SETTLE_DURATION_MS)
      const eased = 1 - Math.pow(1 - rawT, 3.5)

      const x = settling.fromX + (targetX - settling.fromX) * eased
      const y = settling.fromY + (targetY - settling.fromY) * eased
      const angle = -2 * (1 - eased)
      const scale = 0.95 + (targetScale - 0.95) * eased
      const fade = Math.pow(Math.max(0, 1 - rawT), 1.35)

      el.style.opacity = fade.toFixed(3)
      el.style.transform = `translate3d(${(x - halfW).toFixed(2)}px, ${(y - halfH).toFixed(2)}px, 0) rotate(${angle.toFixed(2)}deg) scale(${scale.toFixed(3)})`

      if (rawT < 1) {
        raf = requestAnimationFrame(step)
      } else {
        restoreSoftTarget()
        onDone(settling.id)
      }
    }

    raf = requestAnimationFrame(step)
    return () => {
      cancelAnimationFrame(raf)
      restoreSoftTarget()
    }
  }, [settling, onDone])

  return (
    <div
      ref={ref}
      data-overlay-layer=""
      className="fixed top-0 left-0 z-90 inline-flex h-7 max-w-60 items-center gap-1.5 rounded-[7px] bg-raised px-2 text-ui font-medium text-primary shadow-menu pointer-events-none"
      aria-hidden
    >
      <Glyph icon={BubbleChatIcon} className="size-3.25 shrink-0 text-control-on" />
      <span className="min-w-0 truncate">{settling.title}</span>
      {settling.count > 1 && (
        <span className="shrink-0 text-caption text-tertiary">+{settling.count - 1}</span>
      )}
    </div>
  )
}

/**
 * Global portal overlay for sidebar session drags into composers: draws dashed rings on every
 * eligible composer as soon as drag starts (solid focus ring + tint on hover), a cursor reason
 * tooltip when hovering over an ineligible composer, and the post-drop settle glide animation.
 */
function SessionComposerDragOverlay() {
  const { t } = useTranslation('files')
  const dragging = useSessionDragStore((s) => s.dragging)
  const eligibleComposers = useSessionDragStore((s) => s.eligibleComposers)
  const composerDrop = useSessionDragStore((s) => s.composerDrop)
  const composerBlocked = useSessionDragStore((s) => s.composerBlocked)
  const dragSessionIds = useSessionDragStore((s) => s.dragSessionIds)
  const dragTitle = useSessionDragStore((s) => s.dragTitle)
  const settling = useSessionDragStore((s) => s.composerSettling)

  const hasRings = Boolean(dragging && !dragging.paneId && eligibleComposers.length > 0)
  const visible = hasRings || Boolean(composerBlocked) || Boolean(settling)

  useLayoutEffect(() => {
    if (!visible) return
    notifyOverlayGeometryChange()
    return () => notifyOverlayGeometryChange()
  }, [visible])

  if (typeof document === 'undefined' || !visible) return null

  const badgeText =
    dragSessionIds.length > 1
      ? t('drag.overlayMany', { count: dragSessionIds.length })
      : t('drag.overlaySingle', { name: dragTitle })

  return createPortal(
    <>
      {hasRings &&
        eligibleComposers.map((ring) => {
          const isOver =
            composerDrop !== null &&
            composerDrop.draft === ring.draft &&
            composerDrop.paneId === ring.paneId
          return (
            <div
              key={`${ring.paneId ?? 'main'}:${ring.draft}`}
              data-overlay-layer=""
              data-session-composer-ring=""
              className="kb-mobile-composer-ring kb-desktop-composer-ring"
              data-over={isOver || undefined}
              style={{
                left: ring.rect.left,
                top: ring.rect.top,
                width: ring.rect.right - ring.rect.left,
                height: ring.rect.bottom - ring.rect.top,
              }}
            >
              <span className="kb-mobile-composer-ring__badge">{badgeText}</span>
            </div>
          )
        })}
      {composerBlocked && (
        <div
          data-overlay-layer=""
          data-session-composer-blocked=""
          role="tooltip"
          style={{
            left: Math.min(composerBlocked.x + 14, window.innerWidth - 260),
            top: Math.min(composerBlocked.y + 16, window.innerHeight - 40),
          }}
          className="pointer-events-none fixed z-95 max-w-64 rounded-lg bg-toast px-2.5 py-1 text-caption font-medium text-toast-foreground shadow-toast"
        >
          {composerBlocked.reason}
        </div>
      )}
      {settling && (
        <SettlingSessionChipGhost
          key={settling.id}
          settling={settling}
          onDone={clearSessionComposerSettling}
        />
      )}
    </>,
    document.body,
  )
}

function SessionChip() {
  const sessionId = useSessionDragStore((s) => (s.overSidebar ? undefined : s.dragging?.sessionId))
  const overComposer = useSessionDragStore((s) => s.composerDrop !== null)
  const blocked = useSessionDragStore((s) => s.composerBlocked !== null)
  const count = useSessionDragStore((s) => s.dragSessionIds.length)
  const summary = useSessionsStore((s) => (sessionId ? s.byId[sessionId] : undefined))
  const visible = Boolean(summary)
  useLayoutEffect(() => {
    if (!visible) return
    notifyOverlayGeometryChange()
    return () => notifyOverlayGeometryChange()
  }, [visible])
  if (!summary || blocked) return null
  if (overComposer) {
    return (
      <div
        data-overlay-layer=""
        className="flex h-7 max-w-60 -rotate-2 items-center gap-1.5 rounded-[7px] bg-raised px-2 text-ui font-medium text-primary shadow-menu"
      >
        <Glyph icon={BubbleChatIcon} className="size-3.25 shrink-0 text-control-on" />
        <span className="min-w-0 truncate">{sessionTitle(summary)}</span>
        {count > 1 && <span className="shrink-0 text-caption text-tertiary">+{count - 1}</span>}
      </div>
    )
  }
  return (
    <div
      data-overlay-layer=""
      className="flex h-8 max-w-60 items-center gap-[9px] rounded-lg bg-surface py-1.5 pr-2.5 pl-2 text-ui text-primary shadow-menu"
    >
      <AgentMark agent={summary.agentId} size={14} hostId={hostOfSession(summary)} />
      <span className="min-w-0 truncate">{sessionTitle(summary)}</span>
      {count > 1 && <span className="shrink-0 text-caption text-tertiary">+{count - 1}</span>}
    </div>
  )
}

/** The room the drop marked, over the panes, in the split's own coordinates. */
export function DropHint() {
  const drop = useSessionDragStore((s) => s.drop)
  const ref = useRef<HTMLDivElement>(null)
  const box: Box | null = drop?.box ?? null
  const visible = box !== null
  useLayoutEffect(() => {
    if (!box) return
    const element = ref.current
    const parent = element?.offsetParent?.getBoundingClientRect()
    if (element && parent) {
      element.style.transform = `translate(${box.left - parent.left}px, ${box.top - parent.top}px)`
      element.style.width = `${box.right - box.left}px`
      element.style.height = `${box.bottom - box.top}px`
    }
    notifyOverlayGeometryChange()
  }, [box])
  useLayoutEffect(() => {
    if (!visible) return
    return () => notifyOverlayGeometryChange()
  }, [visible])
  if (!box) return null
  return (
    <div
      ref={ref}
      aria-hidden
      data-overlay-layer=""
      className="pointer-events-none absolute top-0 left-0 z-20 animate-in rounded-card bg-selection fade-in ring-1 ring-focus animation-duration-(--duration-fast)"
    />
  )
}
