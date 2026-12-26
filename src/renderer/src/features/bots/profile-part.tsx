import type { ReactNode, Ref } from 'react'
import { Clock01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { resolveBotPanelStatus } from '@shared/bot-sidebar-state'
import type { BotStatus, BotView } from '@shared/bots'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { Glyph } from '@renderer/features/shell/glyph'
import { known } from '@renderer/features/theme-components/data'
import { ThemePart } from '@renderer/features/theme-components/theme-part'
import { formatBotModelDisplay } from '@renderer/lib/bot-ui-state'
import { agentName } from '@renderer/stores/agents'
import { BotAvatar, type BotAvatarSize } from './bot-avatar'

const WORD = {
  offline: 'profile.offline',
  paused: 'profile.paused',
  working_on: 'profile.workingOn',
  replying: 'profile.replying',
  waiting: 'profile.waitingForYou',
  scheduled: 'profile.scheduled',
  idle: 'profile.idle',
} as const

/** Profile status indicator shared between full identity header and scrolled compact bar. */
export function BotProfileStatus({
  status,
  workingTotal,
  scheduledCount,
}: {
  status: ReturnType<typeof resolveBotPanelStatus>
  workingTotal: number
  scheduledCount: number
}) {
  const { t } = useTranslation('bots')
  switch (status) {
    case 'offline':
      return (
        <>
          <span className="kbp-status-dot kbp-status-dot--muted" aria-hidden />
          <span>{t('profile.offline')}</span>
        </>
      )
    case 'paused':
      return (
        <>
          <span className="kbp-status-dot kbp-status-dot--muted" aria-hidden />
          <span>{t('profile.paused')}</span>
        </>
      )
    case 'working_on':
      return (
        <>
          <TurnDots phase="working" className="text-(--thread-fox)" />
          <span>{t('profile.workingOn', { count: workingTotal })}</span>
        </>
      )
    case 'replying':
      return (
        <>
          <TurnDots phase="working" className="text-(--thread-fox)" />
          <span>{t('profile.replying')}</span>
        </>
      )
    case 'waiting':
      return (
        <>
          <span className="kbp-fdot" aria-hidden />
          <span>{t('profile.waitingForYou')}</span>
        </>
      )
    case 'scheduled':
      return (
        <>
          <Glyph icon={Clock01Icon} size={13} className="text-secondary" />
          <span>{t('profile.scheduled', { count: scheduledCount })}</span>
        </>
      )
    case 'idle':
      return (
        <>
          <span className="kbp-idle-dot" aria-hidden />
          <span>{t('profile.idle')}</span>
        </>
      )
  }
}

/** The top of a Bot's column, as Kettu draws it (`children`) or as the theme does. */
export function ProfilePart({
  bot,
  state,
  face,
  working,
  waiting,
  scheduled = 0,
  today,
  role,
  hostId,
  hostName,
  ref,
  onSettings,
  children,
}: {
  bot: BotView
  state: ReturnType<typeof resolveBotPanelStatus>
  /** The state its picture shows. */
  face: BotStatus
  working: number
  waiting: number
  scheduled?: number
  today?: number
  role: string | null | undefined
  hostId: string | null
  hostName: string
  ref: Ref<HTMLDivElement>
  onSettings: () => void
  children: ReactNode
}) {
  const { t } = useTranslation('bots')
  return (
    <ThemePart
      id="bots.profile"
      draw={() => ({
        data: {
          name: bot.name,
          state: state === 'working_on' ? 'working' : state,
          status: t(WORD[state], { count: state === 'scheduled' ? scheduled : working }),
          ...known({ role, model: formatBotModelDisplay(bot.model, []) }),
          agent: bot.agentId,
          agentName: agentName(bot.agentId, hostId),
          host: hostName,
          running: working,
          waiting,
          today: today ?? bot.todayCount,
        },
        actions: { settings: onSettings },
        parts: {
          picture: (size) => (
            <BotAvatar
              avatar={bot.avatar}
              name={bot.name}
              botId={bot.id}
              // It is drawn to measure, so the theme's own size works like the listed ones.
              size={(size ?? 64) as BotAvatarSize}
              status={face}
            />
          ),
          agent: (size) => <AgentMark agent={bot.agentId} size={size ?? 14} hostId={hostId} />,
        },
        root: { render: <div ref={ref} /> },
      })}
    >
      {children}
    </ThemePart>
  )
}
