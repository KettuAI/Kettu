import { memo, useEffect, useRef, useState, type PointerEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { FlashIcon } from '@hugeicons/core-free-icons'
import { isAutoFixEligible } from '@shared/autofix'
import { STATUS_PRIORITY_TIER } from '@shared/board'
import { ReferenceHoverCard } from '@renderer/features/git/gh-reference'
import { sessionLinkProps } from '@renderer/features/session/open-link'
import { usePhoneWindow } from '@renderer/features/shell/narrow'
import { PaneIcon } from '@renderer/features/shell/panel-button'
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
  useBoardStore,
} from '@renderer/stores/board'
import { BOARD_STALE_MS, loadReference, watchReference } from '@renderer/stores/git'
import { useSessionsStore } from '@renderer/stores/sessions'
import { closeSidePanel } from '@renderer/stores/view'
import { Ago } from './row-parts'
import type { BoardStatusEntry } from './status-model'
import { BranchPair, StatusRow } from './status-row'

const LONG_PRESS_MS = 320
const LONG_PRESS_MOVE_PX = 8
const DESKTOP_DRAG_PX = 6

function formatRefNumber(entry: BoardStatusEntry): string {
  return entry.reference.kind === 'stack'
    ? `Stack #${entry.reference.number}`
    : `#${entry.reference.number}`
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
  const settled = entry.priorityTier === STATUS_PRIORITY_TIER.SETTLED
  const [hoverOpen, setHoverOpen] = useState(false)
  const dragging = useBoardStore(
    (s) => s.desktopDrag?.url === reference.url && s.desktopDrag?.sessionId === sessionId,
  )
  const anyDragging = useBoardStore((s) => s.desktopDrag !== null || s.mobileDrag !== null)
  const projectPath = useSessionsStore((s) => s.byId[sessionId]?.projectPath ?? '')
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

  useEffect(() => {
    loadReference(reference, !settled, hostId, BOARD_STALE_MS)
    // 按原始 URL 与类型作为依赖，避免 status-model 重建 reference 对象引发重复请求。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reference.url, reference.kind, settled, hostId])

  useEffect(
    () => (!settled ? watchReference(reference.url, hostId, 'board') : undefined),
    [settled, reference.url, hostId],
  )

  useEffect(
    () => () => {
      if (pressTimer.current) clearTimeout(pressTimer.current)
      desktopArmCleanup.current?.()
      desktopArmCleanup.current = null
    },
    [],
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

  const subtitle = pr ? (
    <>
      <BranchPair head={pr.head} base={pr.base} />
      {entry.updatedAt > 0 && (
        <>
          <span className="kb-sub-dot" aria-hidden>
            ·
          </span>
          <time className="kb-sub-time">
            <Ago at={entry.updatedAt} />
          </time>
        </>
      )}
    </>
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
      {entry.updatedAt > 0 && (
        <>
          {(issue.closedBy || issue.labels.length > 0 || issue.comments > 0) && (
            <span className="kb-sub-dot" aria-hidden>
              ·
            </span>
          )}
          <time className="kb-sub-time">
            <Ago at={entry.updatedAt} />
          </time>
        </>
      )}
    </>
  ) : stack ? (
    <>
      {stack.base && (
        <code className="kb-sub-code" title={`→ ${stack.base}`}>
          {`→ ${stack.base}`}
        </code>
      )}
      {entry.updatedAt > 0 && (
        <>
          {stack.base && (
            <span className="kb-sub-dot" aria-hidden>
              ·
            </span>
          )}
          <time className="kb-sub-time">
            <Ago at={entry.updatedAt} />
          </time>
        </>
      )}
    </>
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
      className="kb-item kb-status-item"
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
            aria-label={t('status.openExternal', { ref: `${refNum} ${title}` })}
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
            spin={classified.spin ? 'kb-icon-spin' : undefined}
          />
        }
        iconTone={markTone}
        badgeDot={classified.badgeDot}
        title={title}
        subinfo={refNum}
        metric={metric}
        label={statusLabel}
        labelTone={classified.tone}
        subtitle={subtitle}
        trailing={autoFixTrailing}
        trailingOnHover={activePhase === null}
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
      onOpenChange={(next) => {
        if (dragging || anyDragging) {
          setHoverOpen(false)
          return
        }
        setHoverOpen(next)
      }}
      trigger={rowElement}
    />
  )
})
