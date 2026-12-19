import {
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react'
import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  ArrowUpRight01Icon,
  Attachment01Icon,
  Cancel01Icon,
  Comment01Icon,
  LeftToRightListNumberIcon,
  LinkSquare02Icon,
  PencilEdit02Icon,
  PlayIcon,
  SmartPhone01Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import {
  sessionReportFrom,
  type FromKettuEvent,
  type FromSession,
  type FromSessionEnded,
  type QueuedPrompt,
  type SessionView,
} from '@shared/thread'
import { emitAppEvent } from '@renderer/app/events'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { errorMessage, host, hostAt } from '@renderer/lib/host'
import { formatShortcut } from '@renderer/lib/platform'
import { useClock } from '@renderer/lib/use-now'
import { usePhoneWindow } from '@renderer/features/shell/narrow'
import { agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { prefersReducedMotion } from '@renderer/stores/settings'
import { hostOfSession } from '@renderer/stores/sessions'
import { restoreAttachments } from './composer/attachments'
import { composerRunState } from './composer/composer-state'
import { Glyph } from '@renderer/features/shell/glyph'
import { openSessionReport, sessionReportDisplay, useSender } from './entries/session-report'
import { canSendQueuedPromptNow, firstSendableQueuedPrompt, runQueuedSendNow } from './queue-send'
import { commitPendingQueueUndo, queuedAttachments, removeQueuedWithUndo } from './queue-undo'

function promptText(item: QueuedPrompt): string {
  return item.content
    .map((c) => (c.type === 'text' ? c.text : c.ref.kind === 'link' ? c.ref.uri : ''))
    .join(' ')
    .trim()
}

/** Up to this many queued messages, each row takes up to two lines; past it, one line each. */
const ROOMY_MAX = 5
/** A one-line row's height. */
const COMPACT_ROW = 32
/** The most one-line rows in view at once. */
const COMPACT_SHOWN = 8

interface QueueTag {
  key: string
  icon?: IconSvgElement
  label: string
  /** What a one-line row shows beside the icon. */
  short?: string
}

/**
 * The messages waiting for the running turn, as the composer tray's bottom row. At rest a white
 * card with the next one, the cards behind it peeking below and "N more"; open, the whole queue in
 * the order it goes out, one line each past five, scrolling inside its card. Send now while a turn
 * runs, Edit in the composer and Remove act on one message; Remove all asks first.
 */
export function QueueStack({
  session,
  open,
  onOpenChange,
  error,
  onError,
  maxListHeight = null,
}: {
  session: SessionView
  /** Whether the tray shows the queue opened; the tray opens one kind at a time. */
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The latest action's error, shown in the queue's row. */
  error: string | null
  /** Sets the latest action's error, or clears it once another starts or the queue empties. */
  onError: (message: string | null) => void
  /** The most room the open list may take so the tray stays within half the session area. */
  maxListHeight?: number | null
}) {
  const { t } = useTranslation('session')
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
  const root = useRef<HTMLDivElement>(null)
  const [confirming, setConfirming] = useState(false)
  if (confirming && (!open || n < 2)) setConfirming(false)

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

  if (n === 0) return null

  const act = (request: Promise<unknown>) => {
    onError(null)
    request.catch((e: unknown) => onError(errorMessage(e)))
  }
  const sendNow = (item: QueuedPrompt) => {
    const request = runQueuedSendNow(sessionId, item.id, () =>
      host('sessions.sendNow', { sessionId, itemId: item.id }),
    )
    if (request) act(request)
  }
  const edit = (item: QueuedPrompt) =>
    act(
      host('sessions.unqueue', { sessionId, itemId: item.id }).then(() => {
        if (restoreAttachments(sessionId, item.content, hostId) > 0) {
          onError(t('attachments.limit', { ns: 'composer' }))
        }
        const text = promptText(item)
        emitAppEvent(
          text ? { kind: 'insert-into-composer', sessionId, text } : { kind: 'focus-composer' },
        )
      }),
    )
  const discard = async (item: QueuedPrompt) => {
    await host('sessions.unqueue', { sessionId, itemId: item.id })
    await Promise.all(
      queuedAttachments(item).map((attachment) =>
        hostId === null
          ? host('attachments.remove', { id: attachment.id })
          : hostAt(hostId, 'attachments.remove', { id: attachment.id }),
      ),
    )
  }
  const remove = (item: QueuedPrompt) => act(removeQueuedWithUndo(sessionId, item, hostId))
  const removeAll = () => {
    const items = [...queue]
    setConfirming(false)
    commitPendingQueueUndo(sessionId)
    act(
      (async () => {
        for (const item of items) await discard(item)
      })(),
    )
  }
  const resume = () => act(host('sessions.resumeQueue', { sessionId }))

  const actions = (item: QueuedPrompt) => {
    const report = sessionReportFrom(item)
    return (
      <span className="ks-acts">
        {running && canInterruptOrSteer && canSendQueuedPromptNow(item) && (
          <QueueAction
            label={t('queue.sendNow')}
            tip={t(steering ? 'queue.steer' : 'queue.stopAndSend')}
            shortcut={canHintShortcut && firstSendable?.id === item.id ? 'Mod+Enter' : undefined}
            onClick={() => sendNow(item)}
          >
            <ReturnGlyph />
          </QueueAction>
        )}
        {!report && !item.kettu && !item.approval && (
          <QueueAction label={t('queue.edit')} onClick={() => edit(item)}>
            <Glyph icon={PencilEdit02Icon} size={14} />
          </QueueAction>
        )}
        <QueueAction label={t('queue.remove')} onClick={() => remove(item)}>
          <Glyph icon={Cancel01Icon} size={14} />
        </QueueAction>
      </span>
    )
  }
  const resumeButton = (
    <button type="button" className="ks-tray-btn ks-tray-btn--quiet" onClick={resume}>
      <Glyph icon={PlayIcon} size={13} />
      {t('queue.resume')}
    </button>
  )

  if (!open) {
    const first = queue[0]!
    const depth = Math.min(n - 1, 2)
    const openFromCard = (event: MouseEvent) => {
      if ((event.target as Element).closest('button, a')) return
      onOpenChange(true)
    }
    return (
      <div
        ref={root}
        className="ks-tray__section"
        data-section="queue"
        role="region"
        aria-label={t('queue.label', { count: n })}
      >
        <div className="ks-q" data-depth={n > 1 ? depth : undefined}>
          <div
            className="ks-row ks-q__card"
            tabIndex={n > 1 ? 0 : undefined}
            onClick={n > 1 ? openFromCard : undefined}
            onKeyDown={(event) => {
              if (n < 2 || event.target !== event.currentTarget) return
              if (event.key !== 'Enter' && event.key !== ' ') return
              event.preventDefault()
              onOpenChange(true)
            }}
          >
            <span className="ks-qi__n" data-next="" aria-hidden>
              1
            </span>
            {error ? (
              <span role="alert" className="ks-row__text ks-row__error" title={error}>
                {error}
              </span>
            ) : (
              <span className="ks-row__text" title={itemTitle(first, t)}>
                <QueueLine item={first} />
              </span>
            )}
            <div className="ks-row__end">
              {actions(first)}
              {queuePaused && (
                <>
                  <span className="ks-tray-chip">{t('queue.paused')}</span>
                  {resumeButton}
                </>
              )}
              {n > 1 && (
                <button
                  type="button"
                  className="ks-more ks-q__more"
                  aria-expanded={false}
                  onClick={() => onOpenChange(true)}
                >
                  {t('queue.more', { count: n - 1 })}
                  <Glyph icon={ArrowUp01Icon} size={12} />
                </button>
              )}
            </div>
          </div>
          {depth >= 1 && <span className="ks-q__edge" data-edge="1" aria-hidden />}
          {depth >= 2 && <span className="ks-q__edge" data-edge="2" aria-hidden />}
        </div>
      </div>
    )
  }

  return (
    <div
      ref={root}
      className="ks-tray__section"
      data-section="queue"
      role="region"
      aria-label={t('queue.label', { count: n })}
    >
      <div className="ks-row ks-row--head">
        {confirming ? (
          <>
            <span className="ks-row__mark ks-row__mark--danger" aria-hidden>
              <Glyph icon={Cancel01Icon} size={15} />
            </span>
            <span className="ks-row__text" role="alert">
              <b>{t('queue.removeAllAsk', { count: n })}</b>
              <span className="ks-row__sub ks-row__note">{t('queue.removeAllNote')}</span>
            </span>
            <div className="ks-row__end">
              <button
                type="button"
                className="ks-tray-btn ks-tray-btn--ghost"
                data-tray-collapse=""
                onClick={() => setConfirming(false)}
              >
                {t('actions.cancel', { ns: 'common' })}
              </button>
              <button type="button" className="ks-tray-btn ks-tray-btn--danger" onClick={removeAll}>
                {t('queue.removeAll')}
              </button>
            </div>
          </>
        ) : (
          <>
            <span className="ks-row__mark" aria-hidden>
              <Glyph icon={LeftToRightListNumberIcon} size={15} />
            </span>
            <span className="ks-row__text">
              <b>{t('queue.header', { count: n })}</b>
              <i aria-hidden>·</i>
              {error ? (
                <span role="alert" className="ks-row__error">
                  {error}
                </span>
              ) : (
                <span className="ks-row__sub">
                  {t(queuePaused ? 'queue.headerPaused' : 'queue.headerNote')}
                </span>
              )}
            </span>
            <div className="ks-row__end">
              {queuePaused && resumeButton}
              {n > 1 && (
                <button type="button" className="ks-more" onClick={() => setConfirming(true)}>
                  {t('queue.removeAll')}
                </button>
              )}
              <button
                type="button"
                className="ks-more"
                aria-expanded
                data-tray-collapse=""
                onClick={() => onOpenChange(false)}
              >
                {t('queue.hide')}
                <Glyph icon={ArrowDown01Icon} size={12} />
              </button>
            </div>
          </>
        )}
      </div>
      <QueueList queue={queue} maxHeight={maxListHeight} actions={actions} />
    </div>
  )
}

/**
 * The open queue's card. Past five the rows are one line each and at most eight show, fewer when
 * the window is short; the rest scroll, with pills saying how many lie above and below.
 */
function QueueList({
  queue,
  maxHeight,
  actions,
}: {
  queue: QueuedPrompt[]
  maxHeight: number | null
  actions: (item: QueuedPrompt) => ReactNode
}) {
  const { t } = useTranslation('session')
  const scroller = useRef<HTMLDivElement>(null)
  const [active, setActive] = useState(0)
  const [hidden, setHidden] = useState({ above: 0, below: 0 })
  const n = queue.length
  const compact = n > ROOMY_MAX
  const limit = compact
    ? Math.max(2, Math.min(COMPACT_SHOWN, Math.floor((maxHeight ?? Infinity) / COMPACT_ROW))) *
      COMPACT_ROW
    : maxHeight === null
      ? undefined
      : Math.max(3 * COMPACT_ROW, maxHeight)
  const focused = Math.min(active, n - 1)

  const measure = () => {
    const el = scroller.current
    if (!el) return
    const row = compact ? COMPACT_ROW : 48
    // Zero where there is no layout to read, as before the list is laid out.
    const above = Math.max(0, Math.round(el.scrollTop / row) || 0)
    const below = Math.max(
      0,
      Math.round((el.scrollHeight - el.clientHeight - el.scrollTop) / row) || 0,
    )
    setHidden((prev) => (prev.above === above && prev.below === below ? prev : { above, below }))
  }
  useLayoutEffect(measure)

  const rows = () => Array.from(scroller.current?.querySelectorAll<HTMLElement>('.ks-qi') ?? [])
  const moveTo = (index: number) => {
    const next = Math.max(0, Math.min(n - 1, index))
    setActive(next)
    const el = rows()[next]
    el?.focus({ preventScroll: true })
    el?.scrollIntoView({ block: 'nearest' })
  }
  const page = Math.max(1, Math.floor((limit ?? n * COMPACT_ROW) / COMPACT_ROW) - 1)
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>('.ks-qi')
    if (!row || row !== event.target) return
    const at = rows().indexOf(row)
    const to =
      event.key === 'ArrowDown'
        ? at + 1
        : event.key === 'ArrowUp'
          ? at - 1
          : event.key === 'PageDown'
            ? at + page
            : event.key === 'PageUp'
              ? at - page
              : event.key === 'Home'
                ? 0
                : event.key === 'End'
                  ? n - 1
                  : null
    if (to === null) return
    event.preventDefault()
    moveTo(to)
  }
  const scrollToEnd = (end: 'top' | 'bottom') => {
    const el = scroller.current
    if (!el) return
    el.scrollTo({
      top: end === 'top' ? 0 : el.scrollHeight,
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
    })
  }
  const fade =
    hidden.above > 0 && hidden.below > 0
      ? 'both'
      : hidden.above > 0
        ? 'top'
        : hidden.below > 0
          ? 'bottom'
          : undefined

  return (
    <div className="ks-qlist" data-compact={compact ? '' : undefined}>
      <div
        ref={scroller}
        className="ks-qlist__in"
        role="list"
        data-fade={fade}
        style={limit === undefined ? undefined : { maxHeight: limit }}
        onScroll={measure}
        onKeyDown={onKeyDown}
      >
        {queue.map((item, i) => (
          <QueueItem
            key={item.id}
            item={item}
            index={i}
            compact={compact}
            tabbable={i === focused}
            onFocus={() => setActive(i)}
            actions={actions(item)}
          />
        ))}
      </div>
      {hidden.above > 0 && (
        <button
          type="button"
          className="ks-qpill"
          data-at="top"
          tabIndex={-1}
          onClick={() => scrollToEnd('top')}
        >
          <Glyph icon={ArrowUp01Icon} size={12} />
          {t('queue.above', { count: hidden.above })}
        </button>
      )}
      {hidden.below > 0 && (
        <button
          type="button"
          className="ks-qpill"
          data-at="bottom"
          tabIndex={-1}
          onClick={() => scrollToEnd('bottom')}
        >
          {t('queue.below', { count: hidden.below })}
          <Glyph icon={ArrowDown01Icon} size={12} />
        </button>
      )}
    </div>
  )
}

function QueueItem({
  item,
  index,
  compact,
  tabbable,
  onFocus,
  actions,
}: {
  item: QueuedPrompt
  index: number
  compact: boolean
  tabbable: boolean
  onFocus: () => void
  actions: ReactNode
}) {
  const { t } = useTranslation('session')
  const report = sessionReportFrom(item)
  const decisionText = decisionEventText(item.from?.event, t)
  const tags = itemTags(item, t)
  const text = decisionText ?? (item.comments ? item.comments.text : promptText(item))
  return (
    <div
      className="ks-qi"
      role="listitem"
      tabIndex={tabbable ? 0 : -1}
      onFocus={onFocus}
      data-queue-index={index}
    >
      <span className="ks-qi__n" data-next={index === 0 ? '' : undefined} aria-hidden>
        {index + 1}
      </span>
      <div className="ks-qi__body">
        <div className="ks-qi__text" title={compact ? itemTitle(item, t) : undefined}>
          {report ? (
            <QueueReportRow from={report} ended={report.ended} />
          ) : (
            text || <span className="ks-row__sub">{t('queue.attachment')}</span>
          )}
        </div>
        {!compact && tags.length > 0 && (
          <div className="ks-qi__meta">
            {tags.map((tag) => (
              <span key={tag.key} className="ks-qtag">
                {tag.icon && <Glyph icon={tag.icon} size={12} />}
                {tag.label}
              </span>
            ))}
          </div>
        )}
      </div>
      {compact && tags.length > 0 && (
        <span className="ks-qi__icons">
          {tags.map((tag) => (
            <span key={tag.key} className="ks-qi__icon" title={tag.label}>
              {tag.icon && <Glyph icon={tag.icon} size={13} />}
              {tag.short}
            </span>
          ))}
        </span>
      )}
      <span className="ks-qi__end">
        {index === 0 && <span className="ks-qnext">{t('queue.next')}</span>}
        {actions}
      </span>
    </div>
  )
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

/** Attachments, comments and where the message came from, as the tags under it. */
function itemTags(item: QueuedPrompt, t: Translate): QueueTag[] {
  const tags: QueueTag[] = []
  const attachments = queuedAttachments(item).length
  if (attachments > 0) {
    tags.push({
      key: 'attachments',
      icon: Attachment01Icon,
      label: t('queue.attachments', { count: attachments }),
      short: String(attachments),
    })
  }
  if (item.comments) {
    tags.push({
      key: 'comments',
      icon: Comment01Icon,
      label: t('queue.commentsTag', { count: item.comments.count }),
      short: String(item.comments.count),
    })
  }
  if (item.device) {
    tags.push({
      key: 'device',
      icon: SmartPhone01Icon,
      label: t('queue.from', { device: item.device.name }),
    })
  }
  const report = sessionReportFrom(item)
  const decisionEvent =
    item.from?.event?.kind === 'decision_answer' || item.from?.event?.kind === 'decision_undo'
  if (item.from && !report && !decisionEvent && (item.from.bot?.name || item.from.title)) {
    tags.push({
      key: 'session',
      icon: LinkSquare02Icon,
      label: t('queue.fromSession', { title: item.from.bot?.name ?? item.from.title }),
    })
  }
  if (item.kettu && !report && !decisionEvent) {
    tags.push({ key: 'kettu', label: t('queue.fromKettu'), short: 'Kettu' })
  }
  return tags
}

/** The whole of a queued message for its tooltip. */
function itemTitle(item: QueuedPrompt, t: Translate): string | undefined {
  if (sessionReportFrom(item)) return undefined
  const decisionText = decisionEventText(item.from?.event, t)
  const text = decisionText ?? (item.comments ? item.comments.text : promptText(item))
  const tags = itemTags(item, t).map((tag) => tag.label)
  return [text, ...tags].filter(Boolean).join(' · ') || undefined
}

/** The next message on one line, as the queue's card at rest shows it. */
function QueueLine({ item }: { item: QueuedPrompt }) {
  const { t } = useTranslation('session')
  const report = sessionReportFrom(item)
  if (report) return <QueueReportRow from={report} ended={report.ended} />
  const decisionText = decisionEventText(item.from?.event, t)
  if (decisionText) return <>{decisionText}</>
  const attachments = queuedAttachments(item).length
  const text = item.comments
    ? t('queue.comments', { count: item.comments.count, text: item.comments.text })
    : promptText(item)
  const from = item.device
    ? t('queue.from', { device: item.device.name })
    : item.from
      ? t('queue.fromSession', { title: item.from.bot?.name ?? item.from.title })
      : item.kettu
        ? t('queue.fromKettu')
        : null
  return (
    <>
      {text || (attachments === 0 && t('queue.attachment'))}
      {attachments > 0 && (
        <span className="ks-row__sub">
          {text && ' · '}
          {t('queue.attachments', { count: attachments })}
        </span>
      )}
      {from && <span className="ks-q__from">{from}</span>}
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
    <span className="ks-report">
      <span className="ks-report__sentence">{display.sentence}</span>
      {sender ? (
        <button
          type="button"
          className="ks-report__link"
          aria-label={display.openLabel}
          title={display.openLabel}
          onClick={(event) => {
            event.stopPropagation()
            openSessionReport(sender, ended)
          }}
        >
          <span className="truncate">{displayTitle}</span>
          {display.roundLabel && <span className="ks-report__round">· {display.roundLabel}</span>}
          <Glyph icon={ArrowUpRight01Icon} size={12} />
        </button>
      ) : displayTitle ? (
        <span className="ks-report__link">
          <span className="truncate">{displayTitle}</span>
          {display.roundLabel && <span className="ks-report__round">· {display.roundLabel}</span>}
        </span>
      ) : null}
      {display.time && (
        <time dateTime={display.time.iso} title={display.time.title} className="ks-report__time">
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
      <TooltipTrigger
        render={<button type="button" className="ks-ibtn" aria-label={label} onClick={onClick} />}
      >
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
