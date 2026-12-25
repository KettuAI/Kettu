// Unified 7-state comment pin, cluster badge, hover peek card, and drag-to-repin interaction
// shared across all artifact surfaces and the right Comments card.

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { CommentPinState, CommentThread } from '@shared/artifact-comments'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { anchorLabel } from './anchors'
import { useCommentSurface } from './comment-surface-context'
import './comment-pin.css'

const PEEK_DELAY_MS = 140
const DRAG_SLOP_PX = 4

function PinFace({ n, state }: { n: number; state: CommentPinState }) {
  return (
    <>
      {state === 'resolved' ? <Icon icon={Tick02Icon} size={12} stroke={2.4} /> : n}
      {state === 'changed' && (
        <span aria-hidden className="k-cpin__ok">
          <Icon icon={Tick02Icon} size={8} stroke={2.8} />
        </span>
      )}
    </>
  )
}

/** Static pin chip for right-card rows, sharing exact visual grammar with surface pins. */
export function CommentPinChip({
  n,
  state,
  held = false,
}: {
  n: number
  state: CommentPinState
  held?: boolean
}) {
  return (
    <span
      aria-hidden
      className="k-cpin k-cpin--chip"
      data-state={state}
      data-held={(state === 'draft' && held) || undefined}
    >
      <PinFace n={n} state={state} />
    </span>
  )
}

/** Gathered cluster pin shown when multiple pins touch; clicking zooms in to separate them. */
export function ClusterPin({
  count,
  style,
  onClick,
}: {
  count: number
  style?: CSSProperties
  onClick: () => void
}) {
  const { t } = useTranslation('artifacts')
  return (
    <button
      type="button"
      data-over=""
      className="k-cpin k-cpin--cluster"
      style={style}
      aria-label={t('comments.clusterLabel', { count })}
      title={t('comments.clusterHint')}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation()
        onClick()
      }}
    >
      {t('comments.clusterCount', { count })}
    </button>
  )
}

/**
 * Interactive comment pin rendered over artifact content. Supports all 7 states, hover peek card
 * (140ms delay when not active), and optional pointer drag-to-repin with 4px movement threshold.
 */
export function CommentPin({
  thread,
  n,
  state,
  held = false,
  active = false,
  hovered = false,
  draggable = false,
  style,
  onOpen,
  onHover,
  onDragMove,
  onDragDrop,
}: {
  thread: CommentThread
  n: number
  state: CommentPinState
  held?: boolean
  active?: boolean
  hovered?: boolean
  /** Enables dragging the pin to a new spot when `onDragDrop` is supplied. */
  draggable?: boolean
  style?: CSSProperties
  onOpen: () => void
  onHover?: (hovering: boolean) => void
  onDragMove?: (clientX: number, clientY: number) => void
  /** Called on pointer release after dragging; return true if repinned, false to bounce back. */
  onDragDrop?: (clientX: number, clientY: number) => Promise<boolean> | boolean
}) {
  const { t } = useTranslation('artifacts')
  const { sendOpen, activeThreadAgents } = useCommentSurface()
  const workingAgent = activeThreadAgents.get(thread.id) ?? null
  const btnRef = useRef<HTMLButtonElement>(null)
  const peekTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [peek, setPeek] = useState<{ left: number; top: number } | null>(null)
  const [dragPos, setDragPos] = useState<{ x: number; y: number } | null>(null)
  const [flipFlag, setFlipFlag] = useState(false)

  useLayoutEffect(() => {
    if (!workingAgent || !btnRef.current) return
    const rect = btnRef.current.getBoundingClientRect()
    setFlipFlag(rect.right + 120 > window.innerWidth)
  }, [workingAgent, style])

  const clearPeek = () => {
    if (peekTimer.current) {
      clearTimeout(peekTimer.current)
      peekTimer.current = null
    }
    setPeek(null)
  }

  useEffect(() => clearPeek, [active, sendOpen])

  const handlePointerEnter = () => {
    onHover?.(true)
    if (active || dragPos || sendOpen) return
    clearPeek()
    peekTimer.current = setTimeout(() => {
      const rect = btnRef.current?.getBoundingClientRect()
      if (!rect) return
      const left = Math.min(window.innerWidth - 260, Math.max(8, rect.right + 8))
      const top = Math.min(window.innerHeight - 108, Math.max(8, rect.top - 6))
      setPeek({ left, top })
    }, PEEK_DELAY_MS)
  }

  const handlePointerLeave = () => {
    onHover?.(false)
    clearPeek()
  }

  const handlePointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    event.stopPropagation()
    if (event.button !== 0) return
    clearPeek()
    const canDrag = draggable && !!onDragDrop && state !== 'resolved'
    const btn = event.currentTarget
    const pointerId = event.pointerId
    if (canDrag) {
      document.documentElement.dataset.pinDragging = ''
      try {
        btn.setPointerCapture(pointerId)
      } catch {
        // Synthetic or detached pointer events may not support capture.
      }
    }
    const startX = event.clientX
    const startY = event.clientY
    const rect = btn.getBoundingClientRect()
    const offsetX = startX - rect.left
    const offsetY = startY - rect.top
    let moved = false

    const release = () => {
      if (canDrag) {
        delete document.documentElement.dataset.pinDragging
        try {
          if (btn.hasPointerCapture(pointerId)) btn.releasePointerCapture(pointerId)
        } catch {
          // Ignore already-released capture.
        }
      }
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
    }

    const onMove = (moveEvent: PointerEvent) => {
      if (!canDrag) return
      const dx = moveEvent.clientX - startX
      const dy = moveEvent.clientY - startY
      if (!moved && Math.hypot(dx, dy) < DRAG_SLOP_PX) return
      moved = true
      setDragPos({ x: moveEvent.clientX - offsetX, y: moveEvent.clientY - offsetY })
      onDragMove?.(moveEvent.clientX, moveEvent.clientY)
    }

    const onUp = (upEvent: PointerEvent) => {
      release()
      if (!moved) {
        onOpen()
        return
      }
      setDragPos(null)
      void onDragDrop?.(upEvent.clientX, upEvent.clientY)
    }

    const onCancel = () => {
      release()
      setDragPos(null)
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
  }

  const first = thread.comments[0]
  const last = thread.comments.length > 1 ? thread.comments.at(-1) : null
  const label = t('comments.pinAria', {
    n,
    text: first?.body ?? '',
  })

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        data-over=""
        data-pin={thread.id}
        data-state={state}
        data-held={(state === 'draft' && held) || undefined}
        data-active={active || undefined}
        data-hovered={hovered || undefined}
        data-dragging={dragPos ? '' : undefined}
        aria-label={label}
        aria-expanded={active}
        className="k-cpin"
        style={style}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
        onPointerDown={handlePointerDown}
        onClick={(event) => {
          event.stopPropagation()
          // Keyboard activation (detail === 0); pointer clicks are handled in pointerup.
          if (event.detail === 0) onOpen()
        }}
      >
        <PinFace n={n} state={state} />
        {workingAgent && !dragPos && (
          <span aria-hidden className="k-cpin__flag" data-flip={flipFlag || undefined}>
            <AgentMark
              agent={workingAgent.agentId}
              size={12}
              hostId={workingAgent.hostId}
              mono
              dot={null}
            />
            <span>{workingAgent.name}</span>
          </span>
        )}
      </button>
      {dragPos &&
        createPortal(
          <span
            aria-hidden
            data-floating=""
            data-state={state}
            className="k-cpin"
            style={{ left: dragPos.x, top: dragPos.y }}
          >
            <PinFace n={n} state={state} />
          </span>,
          document.body,
        )}
      {peek &&
        !active &&
        !dragPos &&
        !sendOpen &&
        createPortal(
          <div className="k-cpeek" style={{ left: peek.left, top: peek.top }}>
            <span className="k-cpeek__where">{anchorLabel(thread.anchor)}</span>
            {first && <span className="k-cpeek__text">{first.body}</span>}
            {last && <span className="k-cpeek__reply">{last.body}</span>}
          </div>,
          document.body,
        )}
    </>
  )
}
