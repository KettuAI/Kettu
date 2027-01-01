import { Cancel01Icon, CheckmarkCircle02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { localStartOfDay } from '@shared/bot-today-tasks'
import type { BotHandoffView, BotView } from '@shared/bots'
import { Button } from '@renderer/components/ui/button'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { Glyph } from '@renderer/features/shell/glyph'
import { clockTime, monthDay } from '@renderer/lib/format'
import { useNow } from '@renderer/lib/use-now'
import { useBotsStore } from '@renderer/stores/bots'
import { openBot } from '@renderer/stores/view'
import { BotAvatar } from './bot-avatar'
import { TaskPart } from './bot-task-part'

function useHandoffDisplay(bot: BotView, handoff: BotHandoffView, now: number) {
  const { t } = useTranslation('bots')
  const to = useBotsStore((s) => s.byId[handoff.toBotId])
  const from = useBotsStore((s) => (handoff.fromBotId ? s.byId[handoff.fromBotId] : undefined))
  const toName = to?.name ?? t('collab.goneBot')
  const endedAt = handoff.endedAt ?? handoff.createdAt
  const timeText = endedAt >= localStartOfDay(now) ? clockTime(endedAt) : monthDay(endedAt)
  const desc =
    handoff.fromBotId === bot.id
      ? t('collab.handedTo', { name: toName })
      : t('collab.passedOn', {
          from: from?.name ?? t('collab.goneBot'),
          to: toName,
        })
  return { t, to, toName, desc, timeText, open: () => openBot(handoff.toBotId) }
}

/** A job handed to another Bot, listed in the Tasks section; opens the receiving Bot. */
export function HandoffTaskRow({ bot, handoff }: { bot: BotView; handoff: BotHandoffView }) {
  const now = useNow()
  const { t, to, toName, desc, timeText, open } = useHandoffDisplay(bot, handoff, now)
  const running = handoff.status === 'running'
  const until = running ? now : (handoff.endedAt ?? now)
  const minutes = Math.max(1, Math.round((until - handoff.createdAt) / 60_000))
  const took =
    minutes < 60
      ? t('tasks.minutes', { count: minutes })
      : t('tasks.hours', { count: Math.floor(minutes / 60) })

  const tile = running ? (
    <BotAvatar
      avatar={to?.avatar ?? { kind: 'monogram', text: '?', palette: 'slate' }}
      name={toName}
      botId={handoff.toBotId}
      size={16}
    />
  ) : handoff.status === 'completed' ? (
    <Glyph icon={CheckmarkCircle02Icon} size={16} />
  ) : (
    <Glyph icon={Cancel01Icon} size={16} />
  )

  const outcome = running
    ? t('profile.workingTime', { time: took })
    : handoff.status === 'completed'
      ? t('handoff.back')
      : t('handoff.backFailed')

  return (
    <TaskPart
      kind="handoff"
      state={running ? 'running' : handoff.status === 'completed' ? 'done' : 'ended'}
      title={handoff.title}
      detail={desc}
      status={outcome}
      working={running}
      time={running ? null : timeText}
      mark={tile}
      actions={null}
      onOpen={open}
    >
      <div
        role="button"
        tabIndex={0}
        className="kbp-it"
        data-clickable=""
        onClick={open}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            open()
          }
        }}
      >
        <span
          className="kbp-it__tile"
          data-tone={!running && handoff.status === 'completed' ? 'done' : undefined}
        >
          {tile}
        </span>
        <span className="kbp-it__main">
          <span className="kbp-it__t" title={handoff.title}>
            {handoff.title}
          </span>
          <span className="kbp-it__d">{desc}</span>
          <span className="kbp-it__m">
            {running ? (
              <>
                <TurnDots phase="working" className="text-(--thread-fox)" />
                <span>{outcome}</span>
              </>
            ) : (
              <>
                <span>{outcome}</span>
                <span className="kbp-sep-dot">·</span>
                <span>{timeText}</span>
              </>
            )}
          </span>
        </span>
      </div>
    </TaskPart>
  )
}

/** Single-item "Not done" dock entry for a failed outgoing handoff. */
export function NotDoneSingleHandoff({
  bot,
  handoff,
  now,
  busy,
  onDismiss,
}: {
  bot: BotView
  handoff: BotHandoffView
  now: number
  busy: boolean
  onDismiss?: () => void
}) {
  const { t, desc, timeText, open } = useHandoffDisplay(bot, handoff, now)
  const sub = `${t('tasks.groups.notDone')} · ${desc}`

  return (
    <div className="kbp-dock" data-single="true">
      <div
        role="button"
        tabIndex={0}
        className="kbp-dock__single"
        onClick={open}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            open()
          }
        }}
      >
        <span className="kbp-sdot kbp-sdot--bad" aria-hidden="true" />
        <span className="kbp-dock__single-copy">
          <span className="kbp-dock__single-title" title={handoff.title}>
            {handoff.title}
          </span>
          <span className="kbp-dock__single-sub" title={sub}>
            {sub}
          </span>
        </span>
        <span className="kbp-row__end pr-1">{timeText}</span>
        {onDismiss && (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            disabled={busy}
            aria-label={t('tasks.dismiss')}
            title={t('tasks.dismiss')}
            onClick={(event) => {
              event.stopPropagation()
              onDismiss()
            }}
          >
            <Glyph icon={Cancel01Icon} size={13} />
          </Button>
        )}
      </div>
    </div>
  )
}

/** Multi-item "Not done" sheet row for a failed outgoing handoff; clicking opens the target Bot. */
export function NotDoneHandoffRow({
  bot,
  handoff,
  now,
  onOpen,
}: {
  bot: BotView
  handoff: BotHandoffView
  now: number
  onOpen: () => void
}) {
  const { t, desc, timeText, open } = useHandoffDisplay(bot, handoff, now)
  const metaText = `${desc} · ${t('handoff.backFailed')}`
  const openTarget = () => {
    onOpen()
    open()
  }

  return (
    <div
      role="button"
      tabIndex={0}
      className="kbp-row"
      onClick={openTarget}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          openTarget()
        }
      }}
    >
      <span className="kbp-row__mk">
        <span className="kbp-sdot kbp-sdot--bad" aria-hidden="true" />
      </span>
      <span className="kbp-row__main">
        <span className="kbp-row__top">
          <span className="kbp-row__title" title={handoff.title}>
            {handoff.title}
          </span>
          <span className="kbp-row__end">{timeText}</span>
        </span>
        <span className="kbp-row__meta">
          <span className="kbp-shrink" title={metaText}>
            {metaText}
          </span>
        </span>
      </span>
    </div>
  )
}
