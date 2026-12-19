import { useEffect, useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import {
  DragDropProvider,
  DragOverlay,
  PointerSensor,
  type DragEndEvent,
  type DragMoveEvent,
  type DragStartEvent,
} from '@dnd-kit/react'
import { computeLiftedRowTop, SIDEBAR_SORT_SETTLE_DURATION_MS } from '@shared/sidebar-reorder-shift'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { notifyOverlayGeometryChange } from '@renderer/features/browser/overlay-cover'
import { SUBAGENT_ICON } from '@renderer/features/session/subagent/icon'
import { Glyph } from '@renderer/features/shell/glyph'
import { hostOfSession, sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { prefersReducedMotion } from '@renderer/stores/settings'
import { dropViewAt } from '@renderer/stores/view'
import {
  splitSize,
  dragEnded,
  dragMoved,
  dragStarted,
  useSessionDragStore,
  viewOf,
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
    if (view) dropViewAt(view, drop.place, size)
  }
  return (
    <DragDropProvider sensors={sensors} onDragStart={start} onDragMove={move} onDragEnd={end}>
      {children}
      <DragOverlay dropAnimation={null}>
        <SessionChip />
      </DragOverlay>
      <SidebarLiftedRow />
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

  useLayoutEffect(() => {
    const card = cardRef.current
    const content = contentRef.current
    if (!card || !content) return
    content.replaceChildren(cloneSidebarRowChildren(snapshot.sourceElement, snapshot.token))
    const initialTop = computeLiftedRowTop(readSidebarDragPointerY(), snapshot.grabOffsetY)
    card.style.width = `${snapshot.width}px`
    card.style.transform = `translate3d(${snapshot.left}px, ${initialTop}px, 0)`
    notifyOverlayGeometryChange()
    return () => notifyOverlayGeometryChange()
  }, [snapshot])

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
        className="ui-as-side__item ui-as-chat-row__link kettu-sort-lifted__row"
        style={{ paddingLeft: snapshot.paddingLeft }}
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

function SessionChip() {
  const sessionId = useSessionDragStore((s) => (s.overSidebar ? undefined : s.dragging?.sessionId))
  const summary = useSessionsStore((s) => (sessionId ? s.byId[sessionId] : undefined))
  const visible = Boolean(summary)
  useLayoutEffect(() => {
    if (!visible) return
    notifyOverlayGeometryChange()
    return () => notifyOverlayGeometryChange()
  }, [visible])
  if (!summary) return null
  return (
    <div
      data-overlay-layer=""
      className="flex h-8 max-w-60 items-center gap-[9px] rounded-lg bg-surface py-1.5 pr-2.5 pl-2 text-ui text-primary shadow-menu"
    >
      {summary.origin === 'subagent' ? (
        <Glyph icon={SUBAGENT_ICON} size={14} className="shrink-0 text-secondary" />
      ) : (
        <AgentMark agent={summary.agentId} size={14} hostId={hostOfSession(summary)} />
      )}
      <span className="min-w-0 truncate">{sessionTitle(summary)}</span>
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
