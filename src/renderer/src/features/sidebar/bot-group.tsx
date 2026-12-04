// The sidebar's Bots, each under the computer it lives on: with one host shown, a Bot group above
// the projects; with several, each host's Bots over its projects.

import { useMemo, useState, type ReactNode } from 'react'
import {
  Add01Icon,
  ArrowRight01Icon,
  MoreHorizontalIcon,
  SquareLock01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { isBotPrivate, type BotView } from '@shared/bots'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { toast } from '@renderer/components/ui/toast'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { defaultUses, modelLists } from '@renderer/features/session/composer/model-list'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { Glyph } from '@renderer/features/shell/glyph'
import { errorMessage } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { botsOn, requestsOfBot, useBotsStore } from '@renderer/stores/bots'
import { useOtherHost } from '@renderer/stores/hosts'
import { botWorkTrees, useSessionsStore } from '@renderer/stores/sessions'
import { openBot, openBotEditor, THIS_COMPUTER, useViewStore } from '@renderer/stores/view'
import { botRowLine, type BotLine, type BotLineHost } from './bot-row-line'
import { collapsedFolderStatus } from './folder-status'
import { hasSessionIndicator, type RowStatus } from './row-status'
import { RowEnd, SessionIndicator } from './session-indicator'
import { SortableGroup, SortableList } from './sortable-list'

/** The fold key of the Bot group shown over one host's projects. */
function botsGroup(hostId: string | null): string {
  return `bots:${hostId ?? THIS_COMPUTER}`
}

/** The host's Bots in the order the user dragged them into, the ones never dragged last by age. */
function useHostBots(hostId: string | null): BotView[] {
  const bots = useBotsStore(useShallow((s) => botsOn(s.byId, s.homes, hostId)))
  const order = useViewStore((s) => s.botOrder[hostId ?? THIS_COMPUTER])
  return useMemo(() => {
    const place = (id: string) => {
      const at = order?.indexOf(id) ?? -1
      return at < 0 ? Number.MAX_SAFE_INTEGER : at
    }
    return [...bots].sort((a, b) => place(a.id) - place(b.id) || a.createdAt - b.createdAt)
  }, [bots, order])
}

/** `bots` with the one at `from` moved to `to`, kept as this device's order for the host. */
function moveBot(hostId: string | null, bots: readonly BotView[], from: number, to: number): void {
  const order = bots.map((bot) => bot.id)
  const [moved] = order.splice(from, 1)
  order.splice(to, 0, moved!)
  useViewStore.setState((s) => ({
    botOrder: { ...s.botOrder, [hostId ?? THIS_COMPUTER]: order },
  }))
}

/**
 * The Bot group over the projects while one host is shown: the Bots living there, under a title
 * that folds them and whose + makes a new Bot there.
 */
export function BotsGroup({
  hostId = null,
  away = false,
}: {
  hostId?: string | null
  away?: boolean
}) {
  const { t } = useTranslation('bots')
  const loaded = useBotsStore((s) => s.loaded)
  const key = botsGroup(hostId)
  const open = useViewStore((s) => !s.collapsedProjects[key])
  if (!loaded) return null
  const toggle = () => toggleFold(key)
  return (
    <section aria-label={t('sidebar.section')} className="ui-as-side__group">
      <div className="kettu-host-head">
        <button
          type="button"
          data-sidebar-row=""
          tabIndex={-1}
          aria-expanded={open}
          onClick={toggle}
          onKeyDown={(event) => {
            if (event.key === 'ArrowRight' && !open) toggle()
            else if (event.key === 'ArrowLeft' && open) toggle()
          }}
          className="ui-as-side__label kettu-host-label kettu-side-label"
        >
          <span className="kettu-host-label__name">{t('sidebar.section')}</span>
          <span className="kettu-side-label__arrow" aria-hidden>
            <Glyph icon={ArrowRight01Icon} size={12} />
          </span>
        </button>
        {!away && (
          <button
            type="button"
            tabIndex={-1}
            aria-label={t('sidebar.add')}
            title={t('sidebar.add')}
            onClick={() => openBotEditor(null, { hostId })}
            className="ui-as-chat-row__tool kettu-add-project"
          >
            <Glyph icon={Add01Icon} size={14} />
          </button>
        )}
      </div>
      {open && <BotList hostId={hostId} away={away} />}
    </section>
  )
}

/**
 * A host's Bots at the top of its section while every host is shown, a gap after them before its
 * projects; nothing when the host has none.
 */
export function HostBots({ hostId, away }: { hostId: string | null; away: boolean }) {
  const has = useBotsStore((s) => botsOn(s.byId, s.homes, hostId).length > 0)
  if (!has) return null
  return (
    <>
      <BotList hostId={hostId} away={away} />
      <div aria-hidden className="kettu-bots-split" />
    </>
  )
}

/** The host's Bots, which drag into another order within the host. */
function BotList({ hostId, away }: { hostId: string | null; away: boolean }) {
  const bots = useHostBots(hostId)
  const movable = !away && bots.length > 1
  return (
    <SortableList
      onMove={(from, to) => moveBot(hostId, bots, from, to)}
      onPress={(id) => openBot(id)}
    >
      {bots.map((bot, index) => (
        <SortableGroup key={bot.id} id={bot.id} index={index} disabled={!movable}>
          {(handleRef) => <BotRow bot={bot} away={away} handleRef={handleRef} />}
        </SortableGroup>
      ))}
    </SortableList>
  )
}

/**
 * A Bot's row: its avatar, its name and, under it, what it is doing now or the agent and model it
 * runs; it opens the Bot. Its work sessions are the Bot's to run and never hang under it.
 */
function BotRow({
  bot,
  away,
  handleRef,
}: {
  bot: BotView
  away: boolean
  handleRef: (element: Element | null) => void
}) {
  const { t } = useTranslation(['bots', 'sidebar'])
  const activeSessionId = useViewStore((s) =>
    !s.settings.open && s.main.kind === 'session' ? s.main.sessionId : null,
  )
  const viewingOwnWork = useSessionsStore((s) => {
    if (!activeSessionId) return false
    const active = s.byId[activeSessionId]
    return active?.origin === 'bot_work' && active.bot?.botId === bot.id
  })
  const current =
    useViewStore(
      (s) =>
        !s.settings.open &&
        ((s.main.kind === 'bot' && s.main.botId === bot.id) ||
          (s.main.kind === 'bot-edit' && s.main.botId === bot.id)),
    ) || viewingOwnWork
  const viewing = useViewStore(
    (s) => !s.settings.open && s.main.kind === 'bot' && s.main.botId === bot.id,
  )
  const tree = useSessionsStore(useShallow((s) => botWorkTrees(s.byId).get(bot.id) ?? []))
  const requestsById = useBotsStore((s) => s.requestsById)
  const line = useMemo(
    () => botRowLine(bot, requestsOfBot(requestsById, bot.id)),
    [bot, requestsById],
  )
  const status = useMemo(() => botStatus(bot, tree, viewing, away), [bot, tree, viewing, away])
  const [moreOpen, setMoreOpen] = useState(false)
  const setPaused = (paused: boolean) =>
    void useBotsStore
      .getState()
      .setPaused(bot.id, paused)
      .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
  const assign = t('bots:sidebar.assign', { name: bot.name })
  return (
    <div
      className="ui-as-chat-folder-row kettu-bot-row"
      data-has-tools=""
      data-menu={moreOpen || undefined}
      data-away={away || undefined}
    >
      <button
        ref={handleRef}
        type="button"
        data-sidebar-row=""
        tabIndex={-1}
        title={bot.name}
        aria-current={current ? 'page' : undefined}
        onClick={(event) => {
          // A drag that ends on the row clicks it; its list opens the Bot then, if it was a press.
          if (!event.defaultPrevented) openBot(bot.id)
        }}
        onKeyDown={(event) => {
          if (event.defaultPrevented) return
          if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
            event.preventDefault()
            setMoreOpen(true)
          }
        }}
        className="ui-as-side__item ui-as-chat-folder kettu-bot-row__item"
      >
        <BotAvatar
          avatar={bot.avatar}
          name={bot.name}
          botId={bot.id}
          size={28}
          status={bot.status}
          surface="sidebar"
          // A paused Bot's avatar fades itself.
          className={cn(away && !bot.paused && 'kettu-bot-row__avatar--dim')}
        />
        <span className="kettu-bot-row__text">
          <span className="kettu-bot-row__head">
            <span className="ui-as-side__text kettu-bot-row__name">{bot.name}</span>
            {isBotPrivate(bot) && (
              <span className="kettu-bot-row__lock" title={t('collab.privateMark')}>
                <Glyph icon={SquareLock01Icon} size={12} />
              </span>
            )}
          </span>
          <BotRowSub bot={bot} line={line} away={away} />
        </span>
        <RowEnd empty={!hasSessionIndicator(status, null)}>
          <SessionIndicator status={status} expiring={null} />
        </RowEnd>
      </button>
      <span className="ui-as-chat-row__tools">
        <DropdownMenu open={moreOpen} onOpenChange={setMoreOpen}>
          <DropdownMenuTrigger
            render={
              <button
                type="button"
                tabIndex={-1}
                aria-label={t('sidebar:row.moreFor', { title: bot.name })}
                title={t('sidebar:row.more')}
                className="ui-as-chat-row__tool"
              />
            }
          >
            <Glyph icon={MoreHorizontalIcon} size={15} />
          </DropdownMenuTrigger>
          {moreOpen && (
            <DropdownMenuContent align="start">
              <DropdownMenuItem onClick={() => openBotEditor(bot.id)}>
                {t('bots:editBot')}
              </DropdownMenuItem>
              <DropdownMenuItem disabled={away} onClick={() => setPaused(!bot.paused)}>
                {bot.paused ? t('bots:resume') : t('bots:pause')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          )}
        </DropdownMenu>
        {!away && (
          <button
            type="button"
            tabIndex={-1}
            aria-label={assign}
            title={assign}
            onClick={() => openBot(bot.id)}
            className="ui-as-chat-row__tool"
          >
            <Glyph icon={Add01Icon} size={14} />
          </button>
        )}
      </span>
    </div>
  )
}

/** The row's second line, its parts joined by dots; only the title of a piece of work shrinks. */
function BotRowSub({ bot, line, away }: { bot: BotView; line: BotLine; away: boolean }) {
  const { t } = useTranslation('bots')
  const home = useBotsStore((s) => s.homes[bot.id] ?? null)
  const homeName = useOtherHost(home)?.name
  const model = useBotModelName(bot, home)
  const parts: ReactNode[] = []
  const word = (text: string, tone?: 'attention' | 'danger') => (
    <span key={`w${parts.length}`} className="kettu-bot-row__part" data-tone={tone}>
      {text}
    </span>
  )
  const title = (text: string) => (
    <span key={`t${parts.length}`} className="kettu-bot-row__part kettu-bot-row__part--title">
      {text}
    </span>
  )
  const withMark = (mark: ReactNode, text: string) => (
    <span key={`m${parts.length}`} className="kettu-bot-row__part kettu-bot-row__marked">
      <span className="kettu-bot-row__mark">{mark}</span>
      {text}
    </span>
  )
  const hostMark = (host: BotLineHost) => <HostIcon platform={host.platform} className="size-3" />
  // Seen from another computer, an offline home says only that: what it does there is unknown here.
  if (away && homeName) {
    parts.push(word(t('sidebar.line.offline', { host: homeName }), 'attention'))
  } else {
    switch (line.kind) {
      case 'needs':
        parts.push(word(t('sidebar.line.needsYou'), 'attention'))
        if (line.title) parts.push(title(line.title))
        break
      case 'failed':
        parts.push(word(t('sidebar.line.failed'), 'danger'), title(line.title))
        break
      case 'working':
        if (line.title) parts.push(word(t('sidebar.line.working')), title(line.title))
        else if (line.working === 0 && line.queued === 0)
          parts.push(word(t('sidebar.line.working')))
        else {
          if (line.working > 0)
            parts.push(word(t('sidebar.line.workingCount', { count: line.working })))
          if (line.queued > 0)
            parts.push(word(t('sidebar.line.queuedCount', { count: line.queued })))
        }
        if (line.host) parts.push(withMark(hostMark(line.host), line.host.name))
        break
      case 'waiting-host':
        parts.push(
          withMark(hostMark(line.host), t('sidebar.line.waitingFor', { host: line.host.name })),
        )
        break
      case 'done':
        parts.push(word(t('sidebar.line.done')), title(line.title))
        break
      case 'paused':
        parts.push(word(t('sidebar.line.paused')))
        if (line.finishing > 0) {
          parts.push(title(t('sidebar.line.finishing', { count: line.finishing })))
        }
        break
      case 'idle':
        if (isBotPrivate(bot)) parts.push(word(t('sidebar.line.private')))
        else parts.push(withMark(<AgentMark agent={bot.agentId} hostId={home} size={12} />, model))
        break
    }
  }
  return (
    <span className="kettu-bot-row__sub">
      {parts.flatMap((part, i) =>
        i === 0
          ? [part]
          : [
              <span key={`s${i}`} aria-hidden className="kettu-bot-row__sep">
                ·
              </span>,
              part,
            ],
      )}
    </span>
  )
}

/**
 * The name of the model the Bot's main chat runs, as its agent's model menu calls it, with the
 * agent's Default named by the model it stands for; the agent's own name while the options are
 * not read or the model is not among them.
 */
function useBotModelName(bot: BotView, home: string | null): string {
  const option = useAgentOptionsStore((s) =>
    optionsOn(s, home)[bot.agentId]?.config?.find((o) => o.category === 'model'),
  )
  const agentName = useAgentsStore((s) => agentsOn(s, home).byId[bot.agentId]?.name)
  return useMemo(() => {
    const wanted = bot.model ?? (typeof option?.value === 'string' ? option.value : undefined)
    const lists = modelLists(option?.choices ?? [], wanted)
    const chosen =
      lists.chosen ?? lists.all.find((read) => wanted && read.choice.modelId === wanted) ?? null
    if (!chosen) return agentName ?? bot.agentId
    return (chosen.isDefault ? defaultUses(chosen, lists.all) : null) ?? chosen.name
  }, [option, bot.model, bot.agentId, agentName])
}

/**
 * The Bot row's one status: the loudest of its work sessions' and of its own main conversation,
 * whose unread mark clears while the Bot is shown. An offline home shows none, as a host's rows do.
 */
function botStatus(
  bot: BotView,
  tree: Parameters<typeof collapsedFolderStatus>[0],
  viewing: boolean,
  away: boolean,
): RowStatus {
  const work = collapsedFolderStatus(tree, { collapsed: true, away })?.row
  if (away) {
    return {
      waiting: 0,
      failed: false,
      running: false,
      interrupted: false,
      background: null,
      starting: false,
      unread: false,
    }
  }
  return {
    waiting: Math.max(work?.waiting ?? 0, bot.needsYouCount),
    failed: work?.failed ?? false,
    // A paused Bot's row says what it finishes; its avatar shows the pause.
    running: !bot.paused && ((work?.running ?? false) || bot.status === 'running'),
    interrupted: work?.interrupted ?? false,
    background: null,
    starting: work?.starting ?? false,
    unread: (work?.unread ?? false) || (bot.unread && !viewing),
  }
}

function toggleFold(key: string): void {
  useViewStore.setState((s) => {
    const collapsedProjects = { ...s.collapsedProjects }
    if (collapsedProjects[key]) delete collapsedProjects[key]
    else collapsedProjects[key] = true
    return { collapsedProjects }
  })
}
