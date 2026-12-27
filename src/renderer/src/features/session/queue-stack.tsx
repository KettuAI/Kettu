import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  ArrowUp01Icon,
  ArrowUpRight01Icon,
  Cancel01Icon,
  Undo03Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { splitSessionMentionsPrompt } from '@shared/bot-session-mentions'
import {
  findHostMentionTokens,
  formatHostMentionInlineMarker,
  splitHostMentionsPrompt,
} from '@shared/host-mentions'
import {
  findModelMentionTokens,
  formatModelMentionInlineMarker,
  splitModelMentionsPrompt,
} from '@shared/model-mentions'
import {
  kettuEventFrom,
  sessionReportFrom,
  type FromKettuEvent,
  type FromSession,
  type FromSessionEnded,
  type QueuedPrompt,
  type SessionView,
} from '@shared/thread'
import { editQueuedMessage } from '@renderer/app/actions'
import { emitAppEvent } from '@renderer/app/events'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Glyph } from '@renderer/features/shell/glyph'
import { usePhoneWindow } from '@renderer/features/shell/narrow'
import { useThemeComponent } from '@renderer/features/theme-components/hooks'
import { eventOriginTarget } from '@renderer/lib/affect-popover'
import { errorMessage, host } from '@renderer/lib/host'
import { formatShortcut } from '@renderer/lib/platform'
import { useClock } from '@renderer/lib/use-now'
import { uiScale, useUiScale } from '@renderer/lib/ui-scale'
import { agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { hostOfSession } from '@renderer/stores/sessions'
import { prefersReducedMotion } from '@renderer/stores/settings'
import { composerRunState } from './composer/composer-state'
import { openSessionReport, sessionReportDisplay, useSender } from './entries/session-report'
import { canSendQueuedPromptNow, firstSendableQueuedPrompt, runQueuedSendNow } from './queue-send'
import { settleQueuedRequest } from './queue-request'
import { tightenQueueScroll } from './queue-stack-state'
import { queuedAttachments, removeQueuedWithUndo } from './queue-undo'
import { ThemedQueueCard } from './themed-queue-card'

function promptText(item: QueuedPrompt): string {
  const raw = item.content
    .map((c) => (c.type === 'text' ? c.text : c.ref.kind === 'link' ? c.ref.uri : ''))
    .join(' ')
    .trim()
  const afterSessions = splitSessionMentionsPrompt(raw)?.text ?? raw
  const parsedHosts = splitHostMentionsPrompt(afterSessions)
  let text = parsedHosts ? parsedHosts.text : afterSessions
  const parsedModels = splitModelMentionsPrompt(text)
  if (parsedModels) text = parsedModels.text
  if (parsedHosts && parsedHosts.hosts.length > 0) {
    const byId = new Map(parsedHosts.hosts.map((h) => [h.id, h]))
    for (const token of findHostMentionTokens(text, (id) => byId.get(id) ?? null).reverse()) {
      text =
        text.slice(0, token.from) + formatHostMentionInlineMarker(token.host) + text.slice(token.to)
    }
  }
  if (parsedModels && parsedModels.models.length > 0) {
    const byId = new Map(parsedModels.models.map((m) => [m.id, m]))
    for (const token of findModelMentionTokens(text, (id) => byId.get(id) ?? null).reverse()) {
      text =
        text.slice(0, token.from) +
        formatModelMentionInlineMarker(token.model) +
        text.slice(token.to)
    }
  }
  return text
}

type Translate = ReturnType<typeof useTranslation<'session'>>['t']

function decisionEventText(event: FromKettuEvent | undefined, t: Translate): string | null {
  if (!event) return null
  if (event.kind === 'decision_answer') {
    if (event.answer === 'pick') {
      return event.note
        ? t('kettuEvent.decisionAnswer.pickWithNote', {
            label: event.optionLabel ?? event.optionId ?? '',
            note: event.note,
          })
        : t('kettuEvent.decisionAnswer.pick', {
            label: event.optionLabel ?? event.optionId ?? '',
          })
    }
    if (event.answer === 'revise') {
      return event.note
        ? t('kettuEvent.decisionAnswer.revise', { note: event.note })
        : t('kettuEvent.decisionAnswer.reviseBare')
    }
    return event.note
      ? t('kettuEvent.decisionAnswer.noneWithNote', { note: event.note })
      : t('kettuEvent.decisionAnswer.none')
  }
  if (event.kind === 'decision_undo') {
    return t('kettuEvent.decisionUndo')
  }
  if (event.kind === 'work_stall') {
    return t('kettuEvent.workStall', { count: event.minutes })
  }
  if (event.kind === 'work_asks') {
    if (event.ask === 'plan') return t('kettuEvent.workAsks.plan')
    return event.label
      ? t(`kettuEvent.workAsks.${event.ask}`, { label: event.label })
      : t(`kettuEvent.workAsks.${event.ask}Bare`)
  }
  if (event.kind === 'file_access_allowed') {
    return t('kettuEvent.fileAccessAllowed', { label: event.label })
  }
  if (event.kind === 'file_access_reopened') return t('kettuEvent.fileAccessReopened')
  if (event.kind === 'inbox_answer') {
    if (event.label) {
      return event.note
        ? t('kettuEvent.inboxAnswer.withLabelAndNote', { label: event.label, note: event.note })
        : t('kettuEvent.inboxAnswer.withLabel', { label: event.label })
    }
    return event.note
      ? t('kettuEvent.inboxAnswer.withNote', { note: event.note })
      : t('kettuEvent.inboxAnswer.bare')
  }
  return null
}

const BASE_TAB = 32 // Card height as the tab, over the TUCK of it behind the composer tray
const BASE_STEP = 34 // Visible height of an open row above the one in front of it
const ROW_LAP = 12 // How much of an open row lies behind the one in front of it
const PEEK = 6 // Visible edge of a folded card above the one in front of it
const INSET = 12 // Horizontal narrowing per layer back on each side
const TUCK = 26 // Overlap tucked behind the tray top edge (.kettu-queue bottom margin)
const SHOWN = 3 // Max rows in view while fanned open
const FADE = [1, 0.74, 0.54] // Text opacity of rows in view, front to back
const TRAVEL = 44 // Trackpad travel in px that advances one row
const EASE = 70 // Exponential settle constant in ms

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))
const lerp = (a: number, b: number, t: number) => a + (b - a) * t

function queueStackFoldedRise(count: number): number {
  if (count <= 1) return 0
  return Math.min(count - 1, 2) * PEEK
}

function queueStackOpenRise(count: number): number {
  if (count <= 1) return 0
  const shown = Math.min(count, SHOWN)
  const foldedAbove = Math.min(Math.max(0, count - SHOWN), 3)
  return (shown - 1) * BASE_STEP * uiScale() + foldedAbove * PEEK
}

/**
 * The queued messages waiting for the running turn, hanging as a tab above the composer tray with
 * its lower 26 px tucked behind the tray top edge. Pointing at or focusing the tab fans up to three
 * rows upward as layers over the thread bottom without shifting layout or covering the tray. Past
 * three, the wheel or trackpad steps through the list like a periscope.
 */
export function QueueStack({
  session,
  error,
  onError,
  onBeforeOpen,
  closeRef,
}: {
  session: SessionView
  /** The latest action's error, shown above the cards until the next action or queue change. */
  error: string | null
  /** Sets the latest action's error, or clears it once another starts or the queue empties. */
  onError: (message: string | null) => void
  /** Called before fanning open so an open composer tray panel closes first. */
  onBeforeOpen?: () => void
  /** Imperative close handle so opening a composer tray panel closes the fan immediately. */
  closeRef?: RefObject<(() => void) | null>
}) {
  const { t } = useTranslation('session')
  const cardTheme = useThemeComponent('composer.queue')
  const hostId = hostOfSession(session)
  const steering = useAgentsStore(
    (s) => !!agentsOn(s, hostId).byId[session.agentId]?.capabilities.steering,
  )
  const phone = usePhoneWindow()
  const { queue, queuePaused, status } = session
  const running = status === 'running' || status === 'awaiting_permission'
  const canInterruptOrSteer = session.origin !== 'subagent' || session.turnStartedAt !== null
  const runState = composerRunState({
    status,
    waitingBackground: session.waitingBackground,
    heldOutside: session.heldOutside === true,
  })
  const firstSendable = firstSendableQueuedPrompt(queue)
  const canHintShortcut =
    !phone &&
    !session.heldOutside &&
    canInterruptOrSteer &&
    runState.activeRunning &&
    !runState.awaiting
  const sessionId = session.id
  const n = queue.length
  const scale = useUiScale()
  const step = BASE_STEP * scale
  const tab = BASE_TAB * scale + TUCK
  const root = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [offset, setOffset] = useState(0)
  const [scrolling, setScrolling] = useState(false)
  const leave = useRef(0)
  const anim = useRef({ target: 0, current: 0, raf: 0, last: 0, settle: 0 })
  const max = Math.max(0, n - SHOWN)

  const stop = useCallback(() => {
    const a = anim.current
    cancelAnimationFrame(a.raf)
    clearTimeout(a.settle)
    a.raf = 0
  }, [])

  const close = useCallback(() => {
    clearTimeout(leave.current)
    stop()
    anim.current.target = anim.current.current = 0
    setScrolling(false)
    setOpen(false)
    setOffset(0)
  }, [stop])

  const run = useCallback(() => {
    const a = anim.current
    if (prefersReducedMotion()) {
      a.current = a.target
      a.raf = 0
      setOffset(a.current)
      setScrolling(false)
      return
    }
    if (a.raf) return
    setScrolling(true)
    a.last = performance.now()
    const tick = (now: number) => {
      const k = 1 - Math.exp(-(now - a.last) / EASE)
      a.last = now
      a.current += (a.target - a.current) * k
      if (Math.abs(a.target - a.current) < 0.002) {
        a.current = a.target
        a.raf = 0
        setOffset(a.current)
        setScrolling(false)
        return
      }
      setOffset(a.current)
      a.raf = requestAnimationFrame(tick)
    }
    a.raf = requestAnimationFrame(tick)
  }, [])

  useLayoutEffect(() => {
    if (!closeRef) return
    closeRef.current = close
    return () => {
      if (closeRef.current === close) closeRef.current = null
    }
  }, [closeRef, close])

  // Leaving with focus inside, as when the last message goes, hands it to the composer.
  useLayoutEffect(
    () => () => {
      if (root.current?.contains(document.activeElement)) {
        emitAppEvent({ kind: 'focus-composer' })
      }
      onError(null)
    },
    [onError],
  )

  useEffect(
    () => () => {
      clearTimeout(leave.current)
      stop()
    },
    [stop],
  )

  useEffect(() => {
    const el = root.current
    if (!el || !open) return
    const onWheel = (e: WheelEvent) => {
      if (!max) return
      e.preventDefault()
      const a = anim.current
      if (Math.abs(e.deltaY) >= 50) {
        // Mouse wheel notch steps one whole row.
        a.target = clamp(Math.round(a.target) + (e.deltaY < 0 ? 1 : -1), 0, max)
      } else {
        // Trackpad drags smoothly with slight resistance past either end.
        const delta = -e.deltaY / TRAVEL
        const next = a.target + delta
        a.target = next < 0 || next > max ? clamp(a.target + delta * 0.3, -0.3, max + 0.3) : next
      }
      clearTimeout(a.settle)
      a.settle = window.setTimeout(() => {
        a.target = clamp(Math.round(a.target), 0, max)
        run()
      }, 140)
      run()
    }
    const onPointerDown = (e: PointerEvent) => {
      const origin = eventOriginTarget(e)
      const target = origin instanceof Element ? origin : (e.target as Element | null)
      if (target && root.current?.contains(target)) return
      close()
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      el.removeEventListener('wheel', onWheel)
      document.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [open, max, run, close])

  // Clamp scrolled offset when items leave the queue.
  useEffect(() => {
    if (tightenQueueScroll(anim.current, max)) setOffset(max)
  }, [max])

  if (n === 0) return null

  const show = () => {
    clearTimeout(leave.current)
    if (!open) {
      onBeforeOpen?.()
      setOpen(true)
    }
  }
  const hide = () => {
    clearTimeout(leave.current)
    leave.current = window.setTimeout(close, 160)
  }

  const act = (request: Promise<unknown>) => {
    onError(null)
    request.catch((e: unknown) => onError(errorMessage(e)))
  }
  const sendNow = (item: QueuedPrompt) => {
    const request = runQueuedSendNow(sessionId, item.id, () =>
      settleQueuedRequest(
        sessionId,
        item.id,
        host('sessions.sendNow', { sessionId, itemId: item.id }),
      ),
    )
    if (request) act(request)
  }
  const edit = (item: QueuedPrompt) =>
    act(
      editQueuedMessage(sessionId, item, hostId).then((overflow) => {
        if (overflow > 0) onError(t('attachments.limit', { ns: 'composer' }))
      }),
    )
  const remove = (item: QueuedPrompt) => {
    if (item.commentBatch) {
      act(
        settleQueuedRequest(
          sessionId,
          item.id,
          host('sessions.unqueue', { sessionId, itemId: item.id, holdForUndo: false }),
        ),
      )
      return
    }
    act(removeQueuedWithUndo(sessionId, item, hostId))
  }
  const resume = () => act(host('sessions.resumeQueue', { sessionId }))

  // Continuous geometry in card position so fanning and wheeling never jump.
  const place = (i: number) => {
    if (!open) {
      const k = Math.min(i, 2)
      return {
        y: -k * PEEK,
        depth: k,
        shape: 0,
        content: i === 0 ? 1 : 0,
        front: i === 0 ? 1 : 0,
        alpha: i > 2 ? 0 : 1,
        z: 50 - i,
      }
    }
    const pos = i - offset
    const z = 100 - Math.round(pos * 10)
    const front = clamp(1 - Math.abs(pos), 0, 1)
    if (pos < 0) {
      // Scrolled past: slides down behind the composer tray.
      const d = -pos
      return {
        y: d * step,
        depth: 0,
        shape: 0,
        content: clamp(1 - d * 1.4, 0, 1),
        front,
        alpha: clamp(1 - d, 0, 1),
        z,
      }
    }
    const last = SHOWN - 1
    if (pos <= last) {
      const lo = Math.floor(pos)
      const content = lerp(FADE[lo]!, FADE[Math.min(lo + 1, last)]!, pos - lo)
      return { y: -pos * step, depth: pos, shape: Math.min(pos, 1), content, front, alpha: 1, z }
    }
    // Above the view: folds into up to three 6 px edges.
    const d = pos - last
    return {
      y: -last * step - Math.min(d, 3) * PEEK,
      depth: last + Math.min(d, 3),
      shape: 1,
      content: FADE[last]! * clamp(1 - d, 0, 1),
      front: 0,
      alpha: clamp(3 - d, 0, 1),
      z,
    }
  }

  const foldedRise = queueStackFoldedRise(n)
  const openRise = queueStackOpenRise(n)

  return (
    <>
      {error !== null && (
        <p
          role="alert"
          className="kettu-queue-error"
          data-selectable=""
          style={{ transform: `translateY(${open ? foldedRise - openRise : 0}px)` }}
        >
          {error}
        </p>
      )}
      <div
        ref={root}
        role="region"
        className="kettu-queue"
        data-open={open || undefined}
        data-single={n === 1 || undefined}
        data-scrolling={scrolling || undefined}
        style={
          {
            '--shown': Math.min(n, SHOWN),
            '--folded-rise': `${foldedRise}px`,
            '--open-rise': `${openRise}px`,
          } as CSSProperties
        }
        aria-label={t('queue.label', { count: n })}
        onPointerEnter={(event) => {
          if (event.pointerType !== 'touch') show()
        }}
        onPointerLeave={(event) => {
          if (event.pointerType !== 'touch') hide()
        }}
        onClick={(event) => {
          if (n > 1 && !open && !(event.target as Element).closest('button, a')) show()
        }}
        onFocus={show}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) hide()
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || !open) return
          event.preventDefault()
          event.stopPropagation()
          close()
          emitAppEvent({ kind: 'focus-composer' })
        }}
      >
        {queue.map((item, i) => {
          const p = place(i)
          const report = sessionReportFrom(item)
          const decisionText = decisionEventText(kettuEventFrom(item), t)
          const decisionEvent =
            item.from?.event?.kind === 'decision_answer' ||
            item.from?.event?.kind === 'decision_undo'
          const text = report
            ? ''
            : (decisionText ??
              (item.commentBatch
                ? t('queue.artifactComments', {
                    count: item.commentBatch.items.length,
                    title: item.commentBatch.title,
                  })
                : item.comments
                  ? t('queue.comments', { count: item.comments.count, text: item.comments.text })
                  : promptText(item)))
          const attachments = queuedAttachments(item).length
          const canSend = running && canInterruptOrSteer && canSendQueuedPromptNow(item)
          const canEdit = !report && !item.kettu && !item.approval && !item.commentBatch
          const sendTip = t(steering ? 'queue.steer' : 'queue.stopAndSend')
          const sendKeys =
            canHintShortcut && firstSendable?.id === item.id ? 'Mod+Enter' : undefined
          const sender = item.from && (item.from.job ?? item.from.bot)?.name
          const fromTitle = sender || item.from?.title
          const from = [
            item.device && t('queue.from', { device: item.device.name }),
            // Kettu's notice about a session names that session alone, as the thread does.
            !report &&
              !decisionEvent &&
              (fromTitle
                ? t('queue.fromSession', { title: fromTitle })
                : item.kettu && t('queue.fromKettu')),
          ]
            .filter(Boolean)
            .join(' · ')
          const card = (
            <div
              key={item.id}
              className="kettu-queue__card"
              data-back={p.depth > 0 ? '' : undefined}
              data-row={(open && p.shape > 0.5 && p.content > 0) || undefined}
              style={
                {
                  transform: `translateY(${p.y}px)`,
                  left: p.depth * INSET,
                  right: p.depth * INSET,
                  height: lerp(tab, step + ROW_LAP, p.shape),
                  paddingBottom: lerp(TUCK, ROW_LAP, p.shape),
                  borderRadius: `${14 - 2 * p.shape}px ${14 - 2 * p.shape}px ${12 * p.shape}px ${12 * p.shape}px`,
                  opacity: p.alpha,
                  zIndex: p.z,
                  '--c': p.content,
                  '--front': p.front,
                  '--count': clamp(p.front * 2 - 1, 0, 1),
                  '--mix': `${Math.min(p.depth, 3) * 20}%`,
                } as CSSProperties
              }
              tabIndex={p.content > 0.3 ? 0 : -1}
            >
              <span className="kettu-queue__n" aria-hidden>
                {i + 1}
              </span>
              {report ? (
                <QueueReportRow from={report} ended={report.ended} />
              ) : (
                <span className="kettu-queue__text">
                  {text || (attachments === 0 && t('queue.attachment'))}
                  {attachments > 0 && (
                    <span className="kettu-queue__dim">
                      {text && ' · '}
                      {t('queue.attachments', { count: attachments })}
                    </span>
                  )}
                </span>
              )}
              {from && (
                <span className="kettu-queue__from" title={from}>
                  {from}
                </span>
              )}
              {i === 0 && queuePaused && (
                <span className="kettu-queue__paused">
                  {t('queue.paused')}
                  <button type="button" className="kettu-queue__resume" onClick={resume}>
                    {t('queue.resume')}
                  </button>
                </span>
              )}
              <span className="kettu-queue__end">
                <span className="kettu-queue__count">
                  {t('queue.count', { count: n })}
                  <Glyph icon={ArrowUp01Icon} size={12} />
                </span>
                <span className="kettu-queue__actions">
                  {canSend && (
                    <QueueAction
                      label={t('queue.sendNow')}
                      tip={sendTip}
                      shortcut={sendKeys}
                      onClick={() => sendNow(item)}
                    >
                      <ReturnGlyph />
                    </QueueAction>
                  )}
                  {canEdit && (
                    <QueueAction label={t('queue.edit')} onClick={() => edit(item)}>
                      <Glyph icon={Undo03Icon} size={14} />
                    </QueueAction>
                  )}
                  <QueueAction label={t('queue.remove')} onClick={() => remove(item)}>
                    <Glyph icon={Cancel01Icon} size={14} />
                  </QueueAction>
                </span>
              </span>
            </div>
          )
          if (!cardTheme) return card
          const paused = i === 0 && queuePaused
          return (
            <ThemedQueueCard
              key={item.id}
              of={cardTheme}
              card={card}
              data={{
                number: i + 1,
                count: n,
                text: text || (attachments === 0 && !report ? t('queue.attachment') : ''),
                ...(from ? { from } : {}),
                paused,
                front: p.front > 0.5,
                shown: p.content,
                open,
                canSend,
                canEdit,
                words: {
                  attachments:
                    attachments > 0 ? t('queue.attachments', { count: attachments }) : '',
                  count: t('queue.count', { count: n }),
                  paused: t('queue.paused'),
                  resume: t('queue.resume'),
                },
              }}
              report={report && <QueueReportRow from={report} ended={report.ended} />}
              send={
                canSend
                  ? {
                      label: t('queue.sendNow'),
                      tip: [sendTip, sendKeys && formatShortcut(sendKeys)]
                        .filter(Boolean)
                        .join(' '),
                      onPress: () => sendNow(item),
                    }
                  : null
              }
              edit={
                canEdit
                  ? { label: t('queue.edit'), tip: t('queue.edit'), onPress: () => edit(item) }
                  : null
              }
              remove={{
                label: t('queue.remove'),
                tip: t('queue.remove'),
                onPress: () => remove(item),
              }}
              resume={paused ? { label: t('queue.resume'), onPress: resume } : null}
            />
          )
        })}
      </div>
    </>
  )
}

const queueDayStart = (now: number): number => new Date(now).setHours(0, 0, 0, 0)

/**
 * Draws a queued child-session completion report with the same sentence, round label, completion
 * time, and direct-jump link as `ReportLine` in the thread history.
 */
export function QueueReportRow({ from, ended }: { from: FromSession; ended: FromSessionEnded }) {
  useTranslation('session')
  const sender = useSender(from.sessionId)
  const today = useClock(queueDayStart)
  const title = sender?.title ?? from.title
  const displayTitle = from.hostName ? `${from.hostName} · ${title}` : title
  const display = sessionReportDisplay(ended, displayTitle, today)
  return (
    <span className="kettu-queue__report">
      <span
        className="kettu-queue__report-sentence"
        title={display.retryTime?.title ?? display.sentence}
      >
        {display.sentence}
      </span>
      {sender ? (
        <button
          type="button"
          className="kettu-queue__report-link"
          aria-label={display.openLabel}
          title={display.openLabel}
          onClick={(event) => {
            event.stopPropagation()
            openSessionReport(sender, ended)
          }}
        >
          <span className="truncate">{displayTitle}</span>
          {display.roundLabel && (
            <span className="kettu-queue__report-round">· {display.roundLabel}</span>
          )}
          <Glyph icon={ArrowUpRight01Icon} size={12} className="kettu-queue__report-arrow" />
        </button>
      ) : displayTitle ? (
        <span className="kettu-queue__report-static">
          <span className="truncate">{displayTitle}</span>
          {display.roundLabel && (
            <span className="kettu-queue__report-round">· {display.roundLabel}</span>
          )}
        </span>
      ) : null}
      {display.time && (
        <time
          dateTime={display.time.iso}
          title={display.time.title}
          className="kettu-queue__report-time"
        >
          {display.time.label}
        </time>
      )}
    </span>
  )
}

function QueueAction({
  label,
  tip = label,
  shortcut,
  onClick,
  children,
}: {
  label: string
  tip?: string
  shortcut?: string
  onClick: () => void
  children: ReactNode
}) {
  return (
    <Tooltip>
      <TooltipTrigger render={<button type="button" aria-label={label} onClick={onClick} />}>
        {children}
      </TooltipTrigger>
      <TooltipContent>
        {tip}
        {shortcut && <span className="opacity-60">{formatShortcut(shortcut)}</span>}
      </TooltipContent>
    </Tooltip>
  )
}

/** The return key glyph, at the shell's stroke: the icon set only has curved turn arrows. */
function ReturnGlyph() {
  return (
    <svg
      width={14}
      height={14}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M20 5v6a4 4 0 0 1-4 4H4" />
      <path d="m9 10-5 5 5 5" />
    </svg>
  )
}
