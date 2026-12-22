import { Cancel01Icon, CheckmarkCircle02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { BotHandoffView, BotView } from '@shared/bots'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { Glyph } from '@renderer/features/shell/glyph'
import { clockTime, monthDay } from '@renderer/lib/format'
import { useNow } from '@renderer/lib/use-now'
import { useBotsStore } from '@renderer/stores/bots'
import { openBot } from '@renderer/stores/view'
import { BotAvatar } from './bot-avatar'
import { TaskPart } from './bot-task-part'

/** A job handed to another Bot, listed in the Tasks section; opens the receiving Bot. */
export function HandoffTaskRow({ bot, handoff }: { bot: BotView; handoff: BotHandoffView }) {
  const { t } = useTranslation('bots')
  const now = useNow()
  const to = useBotsStore((s) => s.byId[handoff.toBotId])
  const from = useBotsStore((s) => (handoff.fromBotId ? s.byId[handoff.fromBotId] : undefined))
  const toName = to?.name ?? t('collab.goneBot')
  const running = handoff.status === 'running'
  const until = running ? now : (handoff.endedAt ?? now)
  const minutes = Math.max(1, Math.round((until - handoff.createdAt) / 60_000))
  const took =
    minutes < 60
      ? t('tasks.minutes', { count: minutes })
      : t('tasks.hours', { count: Math.floor(minutes / 60) })
  const day = new Date(now)
  day.setHours(0, 0, 0, 0)
  const endedAt = handoff.endedAt ?? handoff.createdAt
  const timeText = endedAt >= day.getTime() ? clockTime(endedAt) : monthDay(endedAt)
  const open = () => openBot(handoff.toBotId)

  const desc =
    handoff.fromBotId === bot.id
      ? t('collab.handedTo', { name: toName })
      : t('collab.passedOn', {
          from: from?.name ?? t('collab.goneBot'),
          to: toName,
        })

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
