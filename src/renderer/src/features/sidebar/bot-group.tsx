// Sidebar Bots section mounted above Pinned and Projects.
// Persistent Bots carry a larger two-line presence card (32px avatar, 46px row height)
// so they read as always-on coordinators rather than ephemeral 30px session rows.

import { useMemo, useState } from 'react'
import {
  Add01Icon,
  ArrowRight01Icon,
  ComputerIcon,
  LaptopIcon,
  WifiDisconnected01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { BotChannelView, BotRequest, BotRequestSourceKind, BotView } from '@shared/bots'
import { BOT_TERMINAL_STATUSES } from '@shared/bots'
import { Button } from '@renderer/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { Glyph } from '@renderer/features/shell/glyph'
import { onHost } from '@renderer/lib/host-paths'
import { cn } from '@renderer/lib/utils'
import { sortedBots, useBotsStore, type BotChannelGraceMap } from '@renderer/stores/bots'
import { openBot, openBotEditor, openSession, useViewStore } from '@renderer/stores/view'
import { botSidebarIndicator, botSidebarSubtitle, connectedChannelLabels } from './bot-group-model'

/** Compact provenance badge for Bot work sessions triggered by a channel plugin or Routine. */
export function SourceKindBadge({ kind, label }: { kind?: BotRequestSourceKind; label?: string }) {
  const { t } = useTranslation('bots')
  if (!kind || kind === 'main' || kind === 'mention' || kind === 'handoff') return null
  const tone =
    kind === 'routine'
      ? 'bg-(--bot-avatar-amber-bg) text-(--bot-avatar-amber-fg)'
      : 'bg-(--bot-avatar-indigo-bg) text-(--bot-avatar-indigo-fg)'
  const text =
    kind === 'channel' ? label?.trim() || t('sourceShort.channel') : t(`sourceShort.${kind}`)
  return (
    <span
      className={cn(
        'inline-flex h-[17px] shrink-0 items-center rounded px-1 text-[10px] leading-none font-semibold tracking-tight',
        tone,
      )}
    >
      {text}
    </span>
  )
}

/** Persistent sidebar Bots section showing the create button and all Home Host Bots. */
export function BotsGroup() {
  const { t } = useTranslation('bots')
  const byId = useBotsStore((s) => s.byId)
  const requestsById = useBotsStore((s) => s.requestsById)
  const channels = useBotsStore((s) => s.channels)
  const channelGrace = useBotsStore((s) => s.channelGrace)
  const loaded = useBotsStore((s) => s.loaded)
  const main = useViewStore((s) => s.main)
  const settingsOpen = useViewStore((s) => s.settings.open)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})

  const bots = useMemo(() => sortedBots(byId), [byId])
  const workByBot = useMemo(() => {
    const map = new Map<string, BotRequest[]>()
    for (const req of Object.values(requestsById)) {
      if (req.archivedAt !== null) continue
      const list = map.get(req.botId) ?? []
      list.push(req)
      map.set(req.botId, list)
    }
    for (const [id, list] of map.entries()) {
      list.sort((a, b) => b.updatedAt - a.updatedAt)
      map.set(id, list.slice(0, 6))
    }
    return map
  }, [requestsById])

  if (!loaded) return null

  const toggle = (botId: string) =>
    setExpanded((prev) => ({ ...prev, [botId]: !(prev[botId] ?? true) }))

  return (
    <section aria-label={t('sidebar.section')} className="ui-as-side__group kettu-bots-group">
      <div className="ui-as-side__label kettu-projects-label">
        <span className="inline-flex items-center gap-1.5">
          <span>{t('sidebar.section')}</span>
          {bots.length > 0 && <span className="tabular-nums text-tertiary">{bots.length}</span>}
        </span>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t('sidebar.add')}
                onClick={() => openBotEditor(null)}
                className="kettu-bot-add size-5 rounded-md text-tertiary hover:text-primary"
              />
            }
          >
            <Glyph icon={Add01Icon} size={13} />
          </TooltipTrigger>
          <TooltipContent side="right">{t('sidebar.add')}</TooltipContent>
        </Tooltip>
      </div>

      {bots.length === 0 ? (
        <button
          type="button"
          onClick={() => openBotEditor(null)}
          aria-current={main.kind === 'bot-edit' && main.botId === null ? 'page' : undefined}
          className="ui-as-side__item kettu-bot-empty flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-[13px] transition-colors"
        >
          <Glyph icon={Add01Icon} size={14} className="shrink-0 text-tertiary" />
          <span className="ui-as-side__text truncate">{t('sidebar.add')}</span>
        </button>
      ) : (
        <ul className="flex flex-col gap-0.5">
          {bots.map((bot) => {
            const active =
              (main.kind === 'bot' && main.botId === bot.id) ||
              (main.kind === 'bot-edit' && main.botId === bot.id)
            const viewing = main.kind === 'bot' && main.botId === bot.id && !settingsOpen
            const items = workByBot.get(bot.id) ?? []
            const isOpen =
              expanded[bot.id] ?? items.some((r) => !BOT_TERMINAL_STATUSES.has(r.status))
            return (
              <BotSidebarRow
                key={bot.id}
                bot={bot}
                channels={channels}
                channelGrace={channelGrace}
                active={active}
                viewing={viewing}
                items={items}
                open={isOpen}
                onToggle={() => toggle(bot.id)}
              />
            )
          })}
        </ul>
      )}
    </section>
  )
}

function BotSidebarRow({
  bot,
  channels,
  channelGrace,
  active,
  viewing,
  items,
  open,
  onToggle,
}: {
  bot: BotView
  channels: BotChannelView[]
  channelGrace: BotChannelGraceMap
  active: boolean
  viewing: boolean
  items: BotRequest[]
  open: boolean
  onToggle: () => void
}) {
  const { t } = useTranslation('bots')
  const activeItems = items.filter(
    (r) => !BOT_TERMINAL_STATUSES.has(r.status) || r.status === 'failed',
  )
  const hasChildren = activeItems.length > 0

  const connectedChannels = useMemo(
    () => connectedChannelLabels(bot, channels, channelGrace),
    [bot, channels, channelGrace],
  )
  const subtitle = botSidebarSubtitle(bot, connectedChannels, t)
  const indicator = botSidebarIndicator(bot, { active: viewing })
  const unreadEmphasized = indicator.kind === 'unread'

  return (
    <li className="flex flex-col">
      <div
        aria-current={active ? 'page' : undefined}
        data-bot-unread={unreadEmphasized ? '' : undefined}
        className={cn(
          'kettu-bot-row group flex min-h-[46px] items-center gap-1 rounded-[10px] px-2 py-[7px] transition-colors',
          active ? 'bg-(--bg-selected) text-primary' : 'hover:bg-(--bg-hover) hover:text-primary',
        )}
      >
        <button
          type="button"
          title={bot.name}
          onClick={() => openBot(bot.id)}
          className="kettu-bot-row__main flex min-w-0 flex-1 items-center gap-2.5 text-left outline-none"
        >
          <BotAvatar
            avatar={bot.avatar}
            name={bot.name}
            botId={bot.id}
            size={32}
            status={bot.status}
            surface="sidebar"
          />
          <span className="kettu-bot-row__body flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="flex min-w-0 items-center gap-1.5">
              <span
                className={cn(
                  'min-w-0 flex-1 truncate text-[13.5px] leading-[17px] text-primary',
                  active || unreadEmphasized ? 'font-semibold' : 'font-medium',
                )}
              >
                {bot.name}
              </span>
              {indicator.kind === 'needs_you' ? (
                <span className="inline-flex h-[17px] min-w-[17px] shrink-0 items-center justify-center rounded bg-(--attention-dot)/15 px-1.5 text-[10.5px] font-semibold text-(--attention) tabular-nums">
                  {indicator.count}
                </span>
              ) : indicator.kind === 'running' ? (
                <span className="grid size-4 shrink-0 place-items-center">
                  <span
                    role="img"
                    aria-label={
                      indicator.activeCount > 0
                        ? t('sidebar.subWorking', { count: indicator.activeCount })
                        : t('status.running')
                    }
                    className="grid"
                  >
                    <TurnDots phase="working" />
                  </span>
                </span>
              ) : indicator.kind === 'unread' ? (
                <span className="grid size-4 shrink-0 place-items-center">
                  <span
                    role="img"
                    aria-label={t('sidebar.unread')}
                    className="size-1.5 rounded-full bg-(--accent)"
                  />
                </span>
              ) : indicator.kind === 'pending_host' ? (
                <span
                  title={t('sidebar.pendingHost', { count: indicator.count })}
                  className="inline-flex h-[17px] shrink-0 items-center gap-0.5 rounded bg-(--warning-tint) px-1.5 text-[10.5px] font-medium text-(--warning) tabular-nums"
                >
                  <Glyph icon={WifiDisconnected01Icon} size={10} />
                  {indicator.count}
                </span>
              ) : null}
            </span>
            <span
              className={cn(
                'truncate text-[11.5px] leading-[15px]',
                subtitle.tone === 'attention'
                  ? 'font-medium text-(--attention)'
                  : subtitle.tone === 'warning'
                    ? 'text-(--warning)'
                    : 'text-tertiary',
              )}
            >
              {subtitle.text}
            </span>
          </span>
        </button>

        {hasChildren && (
          <button
            type="button"
            aria-label={bot.name}
            aria-expanded={open}
            onClick={onToggle}
            className={cn(
              'kettu-bot-row__toggle grid size-[18px] shrink-0 place-items-center rounded-[5px] text-tertiary transition-transform hover:bg-(--bg-hover) hover:text-primary',
              open && 'rotate-90',
            )}
          >
            <Glyph icon={ArrowRight01Icon} size={11} />
          </button>
        )}
      </div>

      {hasChildren && open && (
        <ul className="kettu-bot-children mt-0.5 ml-[23px] flex flex-col gap-0.5 border-l border-(--border-subtle) pl-2">
          {activeItems.map((req) => (
            <li key={req.id}>
              <button
                type="button"
                onClick={() => {
                  if (req.sessionId) {
                    openSession(req.sessionId, onHost(req.targetHostId, req.projectPath))
                  } else {
                    openBot(bot.id)
                  }
                }}
                className="flex h-[26px] w-full items-center gap-1.5 rounded-md px-1.5 text-left text-caption text-secondary transition-colors hover:bg-(--bg-hover) hover:text-primary"
              >
                <SourceKindBadge kind={req.source.kind} label={req.source.channelShortLabel} />
                {req.targetHostId === null ? (
                  <Glyph
                    icon={req.targetPlatform === 'darwin' ? LaptopIcon : ComputerIcon}
                    size={12}
                    className="shrink-0 text-tertiary"
                  />
                ) : (
                  <HostIcon
                    platform={req.targetPlatform}
                    className="size-3 shrink-0 text-tertiary"
                  />
                )}
                <span className="shrink-0 font-medium text-tertiary">{req.projectName}</span>
                <span className="min-w-0 flex-1 truncate">{req.title}</span>
                <RequestDot status={req.status} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </li>
  )
}

function RequestDot({ status }: { status: BotRequest['status'] }) {
  if (status === 'waiting_user') {
    return <span className="size-1.5 shrink-0 rounded-full bg-(--attention-dot)" />
  }
  if (status === 'running') {
    return <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-(--thread-fox)" />
  }
  if (status === 'waiting_host') {
    return <span className="size-1.5 shrink-0 rounded-full bg-(--warning)" />
  }
  if (status === 'failed') {
    return <span className="size-1.5 shrink-0 rounded-full bg-(--danger)" />
  }
  return <span className="size-1.5 shrink-0 rounded-full bg-(--border-strong)" />
}
