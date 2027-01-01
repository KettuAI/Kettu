import { memo, useEffect, useRef, useState, type PointerEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { FlashIcon, Link01Icon, Unlink01Icon } from '@hugeicons/core-free-icons'
import { isAutoFixEligible } from '@shared/autofix'
import { toast } from '@renderer/components/ui/toast'
import { REFERENCE_CARD_DELAY_MS, ReferenceHoverCard } from '@renderer/features/git/gh-reference'
import { sessionLinkProps } from '@renderer/features/session/open-link'
import { usePhoneWindow } from '@renderer/features/shell/narrow'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { errorMessage } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'
import {
  autoFixHostKey,
  autoFixPendingKey,
  retryAutoFix,
  toggleAutoFix,
  useAutoFixStore,
} from '@renderer/stores/autofix'
import {
  clearBoardClickSuppression,
  isBoardClickSuppressed,
  setBoardDesktopDrag,
  setBoardDragPointer,
  setBoardMobileDrag,
  setSessionReferenceLink,
  useBoardStore,
} from '@renderer/stores/board'
import { useSessionsStore } from '@renderer/stores/sessions'
import { closeSidePanel } from '@renderer/stores/view'
import { useCanLinkReferences } from './can-link'
import {
  holdReferencePreviews,
  onReferencePreviewsReleased,
  referencePreviewsHeld,
  releaseReferencePreviews,
} from './reference-hover-gate'
import { Ago } from './row-parts'
import type { BoardStatusEntry } from './status-model'
import { BranchPair, StatusRow } from './status-row'
import './reference-row.css'

const LONG_PRESS_MS = 320
const LONG_PRESS_MOVE_PX = 8
const DESKTOP_DRAG_PX = 6

function formatRefNumber(entry: BoardStatusEntry): string {
  if (entry.reference.kind === 'stack') return `Stack #${entry.reference.number}`
  // A transferred issue has another number where it lives now.
  return `#${entry.issue?.number ?? entry.reference.number}`
}

/**
 * Where the keyboard's focus goes when a row it was on may go away: the next row, the one
 * before it, or else the section's link button. Returns what focuses it, if the focus was lost.
 */
function nextFocus(row: HTMLElement | null): (() => void) | null {
  if (!row) return null
  const list = row.parentElement
  const siblings = list ? [...list.querySelectorAll<HTMLElement>(':scope > .kb-ref-item')] : []
  const at = siblings.indexOf(row)
  const others = [...siblings.slice(at + 1), ...siblings.slice(0, Math.max(at, 0)).reverse()]
  const header = row.closest('[data-section]')?.querySelector<HTMLElement>('.kb-sec-header-action')
  return () => {
    if (row.isConnected && row.contains(document.activeElement)) return
    const next = others.find((item) => item.isConnected)?.querySelector<HTMLElement>('.kb-hit')
    ;(next ?? header)?.focus()
  }
}

/**
 * A single GitHub PR / Issue / Stack status item rendered with the unified `StatusRow` grammar:
 * - Click opens the reference externally (no inline accordion).
 * - Hover reuses `ReferenceHoverCard` anchored to the left so it never obscures the board.
 * - Desktop drag inserts inline at the composer caret or detaches on the external Trash zone.
 * - Mobile long-press locks swipe, closes the full-screen board and enters the 3-zone drag overlay.
 */
export const BoardStatusRow = memo(function BoardStatusRow({
  sessionId,
  hostId,
  entry,
}: {
  sessionId: string
  hostId: string | null
  entry: BoardStatusEntry
}) {
  const { t } = useTranslation('board')
  const phone = usePhoneWindow()
  const { reference, pr, issue, stack, classified } = entry
  const [hoverOpen, setHoverOpen] = useState(false)
  const dragging = useBoardStore(
    (s) => s.desktopDrag?.url === reference.url && s.desktopDrag?.sessionId === sessionId,
  )
  const anyDragging = useBoardStore((s) => s.desktopDrag !== null || s.mobileDrag !== null)
  const projectPath = useSessionsStore((s) => s.byId[sessionId]?.projectPath ?? '')
  const canLinkSession = useCanLinkReferences(sessionId)
  const [linking, setLinking] = useState(false)
  const watch = useAutoFixStore((s) => s.byHost[autoFixHostKey(hostId)]?.[reference.url] ?? null)
  const isAutoFixPending = useAutoFixStore((s) =>
    Boolean(s.pending[autoFixPendingKey(hostId, reference.url)]),
  )
  const activePhase = watch && watch.phase !== 'idle' ? watch.phase : null
  const showAutoFix =
    reference.kind === 'pull' &&
    pr !== null &&
    (isAutoFixEligible(pr) || (pr.state === 'open' && activePhase !== null))
  const pressTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pressOrigin = useRef<{ x: number; y: number } | null>(null)
  const desktopArmCleanup = useRef<(() => void) | null>(null)
  const suppressClick = useRef(false)
  const rowRef = useRef<HTMLDivElement>(null)
  const wakeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(
    () => () => {
      if (pressTimer.current) clearTimeout(pressTimer.current)
      if (wakeTimer.current) clearTimeout(wakeTimer.current)
      desktopArmCleanup.current?.()
      desktopArmCleanup.current = null
    },
    [],
  )

  // When a link or unlink held the previews shut, the row the pointer then rests on starts its
  // own delay, since the card's trigger saw the pointer arrive while they were held.
  useEffect(
    () =>
      onReferencePreviewsReleased(sessionId, (row) => {
        if (row !== rowRef.current) return
        if (wakeTimer.current) clearTimeout(wakeTimer.current)
        wakeTimer.current = setTimeout(() => {
          wakeTimer.current = null
          const here = rowRef.current
          const board = useBoardStore.getState()
          if (
            here?.matches(':hover') &&
            // Resting on the row's buttons never opens the card over them.
            !here.querySelector('.kb-ref-slot__actions:hover, .kb-st-trailing:hover') &&
            board.desktopDrag === null &&
            board.mobileDrag === null &&
            !referencePreviewsHeld(sessionId)
          ) {
            setHoverOpen(true)
          }
        }, REFERENCE_CARD_DELAY_MS)
      }),
    [sessionId],
  )

  const refNum = formatRefNumber(entry)
  const title =
    pr?.title || issue?.title || stack?.title || `${reference.owner}/${reference.repo} ${refNum}`

  const statusLabel =
    classified.kind === 'pull'
      ? t(`status.pr.${classified.stateKey}`)
      : classified.kind === 'issue'
        ? t(`status.issue.${classified.stateKey}`)
        : t(`status.stack.${classified.stateKey}`)

  const metric =
    pr && (pr.additions > 0 || pr.deletions > 0) ? (
      <>
        <span className="kb-diff-add">+{pr.additions}</span>
        <span className="kb-diff-del">-{pr.deletions}</span>
      </>
    ) : undefined

  // The time has a cell of its own at the row's end, which the row's buttons take on hover.
  const time =
    entry.updatedAt > 0 ? (
      <time className="kb-sub-time">
        <Ago at={entry.updatedAt} />
      </time>
    ) : null

  const subtitle = pr ? (
    <BranchPair head={pr.head} base={pr.base} />
  ) : issue ? (
    <>
      {issue.closedBy ? (
        <span className="kb-sub-seg kb-sub-seg--flex">
          {t('status.closedBy', { number: issue.closedBy.number })}
        </span>
      ) : (
        issue.labels.slice(0, 2).map((label) => (
          <span key={label.name} className="kb-sub-tag" title={label.name}>
            <span className="kb-sub-tag__text">{label.name}</span>
          </span>
        ))
      )}
      {issue.labels.length === 0 && !issue.closedBy && issue.comments > 0 && (
        <span className="kb-sub-seg">{t('status.comments', { count: issue.comments })}</span>
      )}
    </>
  ) : stack ? (
    stack.base ? (
      <code className="kb-sub-code" title={`→ ${stack.base}`}>
        {`→ ${stack.base}`}
      </code>
    ) : null
  ) : (
    <span className="kb-sub-seg kb-sub-seg--flex">{`${reference.owner}/${reference.repo}`}</span>
  )

  const linkProps = sessionLinkProps(reference.url, sessionId)

  const markTone = classified.markTone ?? classified.tone

  const clearLongPress = () => {
    if (pressTimer.current) {
      clearTimeout(pressTimer.current)
      pressTimer.current = null
    }
    pressOrigin.current = null
  }

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    suppressClick.current = false
    clearBoardClickSuppression()

    // Desktop mouse pointer-based drag: avoids HTML5 native drag snapback lag and fallback browser icons.
    if (!phone && event.pointerType === 'mouse' && event.button === 0) {
      desktopArmCleanup.current?.()
      const startX = event.clientX
      const startY = event.clientY
      const pointerId = event.pointerId

      const cleanupArm = () => {
        window.removeEventListener('pointermove', onArmMove)
        window.removeEventListener('pointerup', onArmEnd)
        window.removeEventListener('pointercancel', onArmEnd)
        window.removeEventListener('blur', onArmEnd)
        if (desktopArmCleanup.current === cleanupArm) {
          desktopArmCleanup.current = null
        }
      }

      const onArmMove = (moveEvent: globalThis.PointerEvent) => {
        if (moveEvent.pointerId !== pointerId) return
        if ((moveEvent.buttons & 1) === 0) {
          cleanupArm()
          return
        }
        if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < DESKTOP_DRAG_PX) {
          return
        }
        cleanupArm()
        suppressClick.current = true
        window.getSelection()?.removeAllRanges()
        setHoverOpen(false)
        setBoardDragPointer(moveEvent.clientX, moveEvent.clientY)
        setBoardDesktopDrag({
          sessionId,
          url: reference.url,
          label: refNum,
          title,
          kind: reference.kind,
          icon: classified.icon,
          markTone,
          statusLabel,
          labelTone: classified.tone,
          x: moveEvent.clientX,
          y: moveEvent.clientY,
        })
      }

      const onArmEnd = () => cleanupArm()

      desktopArmCleanup.current = cleanupArm
      window.addEventListener('pointermove', onArmMove)
      window.addEventListener('pointerup', onArmEnd)
      window.addEventListener('pointercancel', onArmEnd)
      window.addEventListener('blur', onArmEnd)
      return
    }

    if (!phone || event.pointerType === 'mouse') return
    clearLongPress()
    const x = event.clientX
    const y = event.clientY
    pressOrigin.current = { x, y }
    pressTimer.current = setTimeout(() => {
      pressTimer.current = null
      suppressClick.current = true
      setBoardDragPointer(x, y)
      setBoardMobileDrag({
        sessionId,
        url: reference.url,
        label: refNum,
        title,
        kind: reference.kind,
        icon: classified.icon,
        markTone,
        statusLabel,
        labelTone: classified.tone,
        x,
        y,
      })
      closeSidePanel(sessionId)
    }, LONG_PRESS_MS)
  }

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const origin = pressOrigin.current
    if (!origin || !pressTimer.current) return
    if (Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > LONG_PRESS_MOVE_PX) {
      clearLongPress()
    }
  }

  const autoFixTitle =
    activePhase === 'halted'
      ? t('status.autofix.retry')
      : activePhase !== null
        ? t('status.autofix.toggleOff')
        : t('status.autofix.enable')

  const canLink = canLinkSession && reference.kind !== 'stack'
  const linkTitle = entry.linked ? t('status.unlink') : t('status.link')
  const linkTrailing = canLink ? (
    <button
      type="button"
      className={cn('kb-trail-btn', entry.linked && 'kb-trail-btn--danger')}
      aria-label={linkTitle}
      title={linkTitle}
      aria-busy={linking || undefined}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation()
        if (linking) return
        setLinking(true)
        // The rows move, so no preview opens under a pointer that stays where it clicked.
        const byKeyboard = event.detail === 0
        holdReferencePreviews(sessionId, byKeyboard ? null : { x: event.clientX, y: event.clientY })
        setHoverOpen(false)
        const refocus = byKeyboard ? nextFocus(rowRef.current) : null
        setSessionReferenceLink(sessionId, reference.url, !entry.linked)
          .catch((error: unknown) => {
            releaseReferencePreviews(sessionId)
            toast(t(entry.linked ? 'status.unlinkFailed' : 'status.linkFailed'), undefined, {
              tone: 'warning',
              description: errorMessage(error),
            })
          })
          .finally(() => setLinking(false))
        if (refocus) requestAnimationFrame(() => refocus())
      }}
    >
      <PaneIcon icon={entry.linked ? Unlink01Icon : Link01Icon} size={11} />
    </button>
  ) : null

  const autoFixTrailing = showAutoFix ? (
    <button
      type="button"
      className={cn('kb-trail-btn kb-trail-btn--autofix', activePhase && `is-${activePhase}`)}
      aria-label={autoFixTitle}
      aria-pressed={activePhase !== null}
      title={autoFixTitle}
      disabled={isAutoFixPending}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation()
        if (!pr || isAutoFixPending) return
        if (activePhase === 'halted') {
          void retryAutoFix(hostId, pr.url)
        } else if (projectPath) {
          void toggleAutoFix(hostId, projectPath, pr, activePhase === null)
        }
      }}
    >
      <PaneIcon icon={FlashIcon} size={11} />
      {activePhase === 'halted' && <span className="kb-af-dot" aria-hidden />}
    </button>
  ) : undefined

  const autoFixSubother =
    activePhase === 'fixing' || activePhase === 'pushed' || activePhase === 'halted' ? (
      <span className={cn('kb-st-af-note', `is-${activePhase}`)}>
        {watch?.summary ?? t(`status.autofix.phase.${activePhase}`)}
      </span>
    ) : undefined

  const rowElement = (
    <div
      ref={rowRef}
      className="kb-item kb-status-item kb-ref-item"
      data-rank={entry.priorityTier}
      data-dragging={dragging || undefined}
      draggable={false}
      title={t('status.dragHint')}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={clearLongPress}
      onPointerCancel={clearLongPress}
    >
      <StatusRow
        hitTarget={
          <a
            {...linkProps}
            draggable={false}
            className="kb-hit"
            aria-label={t('status.openExternal', {
              ref: [refNum, title, pr && metric ? `+${pr.additions} -${pr.deletions}` : '']
                .filter(Boolean)
                .join(' '),
            })}
            onClick={(event) => {
              if (suppressClick.current || isBoardClickSuppressed()) {
                suppressClick.current = false
                clearBoardClickSuppression()
                event.preventDefault()
                event.stopPropagation()
                return
              }
              linkProps.onClick(event)
            }}
          />
        }
        icon={
          <PaneIcon
            icon={classified.icon}
            size={13}
            spin={classified.spin ? 'animate-spin' : undefined}
          />
        }
        iconTone={markTone}
        badgeDot={classified.badgeDot}
        title={title}
        subinfo={
          entry.linked ? (
            <span className="kb-st-linked" title={t('status.linked')}>
              <PaneIcon icon={Link01Icon} size={10} />
              {refNum}
            </span>
          ) : (
            refNum
          )
        }
        metric={metric}
        label={statusLabel}
        labelTone={classified.tone}
        subtitle={subtitle}
        timeSlot={time}
        narrowSubinfo={refNum}
        // An AutoFix at work always shows; otherwise it waits for the hover with the link button.
        trailing={
          linkTrailing || (activePhase === null && autoFixTrailing) ? (
            <>
              {linkTrailing}
              {activePhase === null && autoFixTrailing}
            </>
          ) : undefined
        }
        pinnedTrailing={activePhase !== null ? autoFixTrailing : undefined}
        subother={entry.extension?.subother ?? autoFixSubother}
      />
    </div>
  )

  if (phone) return rowElement

  return (
    <ReferenceHoverCard
      reference={reference}
      sessionId={sessionId}
      hostId={hostId}
      side="left"
      align="start"
      sideOffset={10}
      open={dragging || anyDragging ? false : hoverOpen}
      onOpenChange={(next, reason) => {
        if (dragging || anyDragging) {
          setHoverOpen(false)
          return
        }
        // The keyboard's focus still opens a preview; only a pointer that did not move is held.
        if (next && reason !== 'trigger-focus' && referencePreviewsHeld(sessionId)) return
        setHoverOpen(next)
      }}
      trigger={rowElement}
    />
  )
})
