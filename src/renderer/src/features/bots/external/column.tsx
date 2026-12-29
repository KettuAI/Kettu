// The column of an external Bot's page: how its account does, whether what it sends on its own
// arrives, the way to the service's own app, and the jobs handed to it.

import { type ReactNode } from 'react'
import {
  ArrowUpRight01Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Settings02Icon,
  SidebarRightIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { botChats, type BotHandoffView, type BotView } from '@shared/bots'
import { EXTERNAL_LINKS, type ExternalProvider } from '@shared/external-bots'
import { Button } from '@renderer/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { Glyph } from '@renderer/features/shell/glyph'
import { clockTime, daysBefore, monthDay } from '@renderer/lib/format'
import { pageGlide } from '@renderer/lib/row-glide'
import { cn } from '@renderer/lib/utils'
import { closeBotMemoryDoc, setBotRecord } from '@renderer/stores/bot-panel'
import { useBotsStore } from '@renderer/stores/bots'
import { useSessionsStore } from '@renderer/stores/sessions'
import { guardMainNavigation } from '@renderer/stores/unsaved-guard'
import { openBotManage } from '@renderer/stores/view'
import { BotAvatar } from '../bot-avatar'
import { useBotAvatarStatus } from '../bot-avatar-status'
import { TaskPart } from '../bot-task-part'
import { useExternalStatus, useReceives, type Tone } from './account'

const glideJobs = pageGlide('.kbp-trow')

export function ExternalColumn({
  bot,
  provider,
  hostName,
  offline,
  floating,
  onClose,
}: {
  bot: BotView
  provider: ExternalProvider
  hostName: string
  offline: boolean
  floating: boolean
  onClose: () => void
}) {
  const { t } = useTranslation('bots')
  const avatarStatus = useBotAvatarStatus(bot, [], offline)
  const { tone, label } = useExternalStatus(bot, offline)
  const jobs = (bot.handoffs ?? []).filter((one) => one.toBotId === bot.id)
  const today = jobs.filter((one) => daysBefore(one.createdAt) === 0).length
  const running = jobs.filter((one) => one.status === 'running').length

  const openSettings = () => {
    guardMainNavigation(() => {
      closeBotMemoryDoc()
      setBotRecord(bot.id, false)
      openBotManage(bot.id, 'role')
    })
  }

  return (
    <aside className={cn('kbp-side', floating && 'kbp-side--float')} aria-label={bot.name}>
      {!floating && (
        <div
          aria-hidden="true"
          data-kettu-region="topbar"
          className="kbp-drag-bar app-region-drag"
        />
      )}
      <div className="kbp-tools app-region-no-drag">
        <ToolButton label={t('page.settings')} onClick={openSettings}>
          <Glyph icon={Settings02Icon} size={15} />
        </ToolButton>
        <ToolButton label={t('panel.close')} pressed onClick={onClose}>
          <Glyph icon={SidebarRightIcon} size={15} />
        </ToolButton>
      </div>
      <div className="kbp-body">
        <div className="kbp-main-area">
          <div className="kbp-scroll-main">
            <div className="kbp-id">
              <BotAvatar
                avatar={bot.avatar}
                name={bot.name}
                botId={bot.id}
                size={64}
                status={avatarStatus}
              />
              <div className="kbp-id__name">{bot.name}</div>
              <div className="kbp-id__st">
                <StatusDot tone={tone} />
                <span>{label}</span>
                <i>·</i>
                <span className="truncate">{hostName}</span>
              </div>
              <div className="kbp-id__role">
                {bot.description || t(`external.account.${provider}`)}
              </div>
            </div>
            <div ref={glideJobs} className="kbp-body-inner">
              <div className="kxb-side">
                <ReceiveRow bot={bot} disabled={offline} />
                <a
                  className="kxb-side__row"
                  href={EXTERNAL_LINKS[provider]}
                  target="_blank"
                  rel="noreferrer"
                >
                  <span className="kxb-side__text">
                    {t(`external.panel.open.${provider}`)}
                    <small>{t(`external.panel.openNote.${provider}`)}</small>
                  </span>
                  <Glyph icon={ArrowUpRight01Icon} size={15} />
                </a>
              </div>
              <section className="kbp-grp-v">
                <h3 className="kbp-grp-v__h">
                  {t('external.panel.jobs')}
                  {jobs.length > 0 && <em>{jobs.length}</em>}
                </h3>
                {jobs.length === 0 ? (
                  <p className="kxb-none">{t('external.panel.noJobs')}</p>
                ) : (
                  jobs.map((job) => <JobRow key={job.id} bot={bot} job={job} />)
                )}
              </section>
            </div>
          </div>
        </div>
        {!offline && (
          <div className="kbp-foot-v">
            <span className="truncate">
              <span>{t('profile.footToday', { count: today })}</span>
              <span className="kbp-sep-dot mx-1">·</span>
              <span>
                {running > 0
                  ? t('profile.footWorking', { count: running })
                  : t('profile.footNothingRunning')}
              </span>
            </span>
          </div>
        )}
      </div>
    </aside>
  )
}

function StatusDot({ tone }: { tone: Tone }) {
  if (tone === 'busy') return <TurnDots phase="working" className="text-(--thread-fox)" />
  if (tone === 'you') return <span className="kbp-fdot" aria-hidden />
  if (tone === 'on') return <span className="kbp-idle-dot" aria-hidden />
  return <span className="kbp-status-dot kbp-status-dot--muted" aria-hidden />
}

function ToolButton({
  label,
  pressed,
  onClick,
  children,
}: {
  label: string
  pressed?: boolean
  onClick: () => void
  children: ReactNode
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={label}
            aria-pressed={pressed}
            className={pressed ? 'text-foreground' : undefined}
            onClick={onClick}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

function ReceiveRow({ bot, disabled }: { bot: BotView; disabled: boolean }) {
  const { t } = useTranslation('bots')
  const [receives, change] = useReceives(bot)
  return (
    <div className="kxb-side__row">
      <span className="kxb-side__text">
        {t('external.panel.receive')}
        <small>{t('external.panel.receiveNote')}</small>
      </span>
      <SettingSwitch
        label={t('external.panel.receive')}
        checked={receives}
        disabled={disabled}
        onChange={change}
      />
    </div>
  )
}

/** A job another Bot or a session handed over; opens the conversation it was sent in. */
function JobRow({ bot, job }: { bot: BotView; job: BotHandoffView }) {
  const { t } = useTranslation('bots')
  const showChat = useBotsStore((s) => s.showChat)
  const from = useBotsStore((s) => (job.fromBotId ? s.byId[job.fromBotId]?.name : undefined))
  const chat = botChats(bot).find((one) => one.id === job.chatId)
  const sessionId = chat?.sessionId ?? null
  const asks = useSessionsStore(
    (s) => sessionId !== null && s.byId[sessionId]?.status === 'awaiting_permission',
  )
  const running = job.status === 'running'
  const waits = running && asks
  const at = job.endedAt ?? job.createdAt
  const days = daysBefore(at)
  const time =
    days === 0 ? clockTime(at) : days === 1 ? t('external.panel.yesterday') : monthDay(at)
  const giver = job.fromBotId
    ? t('external.panel.from', { name: from ?? t('collab.goneBot') })
    : t('external.panel.fromSession')
  const outcome = waits
    ? t('external.status.asks')
    : running
      ? t('external.panel.working')
      : job.status === 'completed'
        ? t('external.panel.back')
        : t('handoff.backFailed')
  const open = (): void => {
    if (chat && !chat.archived) showChat(bot.id, chat.id)
  }
  const mark = running ? (
    <TurnDots phase="working" className="text-(--thread-fox)" />
  ) : (
    <Glyph icon={job.status === 'completed' ? CheckmarkCircle02Icon : Cancel01Icon} size={16} />
  )
  return (
    <TaskPart
      kind="handoff"
      state={
        waits ? 'needs_you' : running ? 'running' : job.status === 'completed' ? 'done' : 'ended'
      }
      title={job.title}
      detail={giver}
      status={outcome}
      working={running}
      time={time}
      mark={mark}
      actions={null}
      onOpen={open}
    >
      <button type="button" className="kbp-trow" onClick={open}>
        <span
          className="kbp-trow__tile"
          data-tone={job.status === 'completed' ? 'done' : undefined}
        >
          {mark}
        </span>
        <span className="kbp-trow__main">
          <span className="kbp-trow__top">
            <span className="kbp-trow__title" title={job.title}>
              {job.title}
            </span>
            <span className="kbp-trow__end">{time}</span>
          </span>
          <span className="kbp-trow__slot">
            <span className="kbp-trow__meta">
              <span className="kbp-trow__lead">{giver}</span>
              <span className="kbp-sep-dot">·</span>
              <span className={waits ? 'text-(--attention)' : undefined}>{outcome}</span>
            </span>
          </span>
        </span>
      </button>
    </TaskPart>
  )
}
