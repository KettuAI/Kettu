// The sidebar's Bots, each under the computer it lives on: with one host shown, a Bot group above
// the projects; with several, each host's Bots over its projects. A Bot's row is the folder of its
// work sessions.

import { useMemo, useState } from 'react'
import { Add01Icon, ArrowRight01Icon, MoreHorizontalIcon } from '@hugeicons/core-free-icons'
import { AnimatePresence } from 'motion/react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { BotView } from '@shared/bots'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { toast } from '@renderer/components/ui/toast'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { Glyph } from '@renderer/features/shell/glyph'
import { errorMessage } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'
import { botsOn, useBotsStore } from '@renderer/stores/bots'
import { botWorkTrees, sidebarRows, useSessionsStore } from '@renderer/stores/sessions'
import {
  openBot,
  openBotEditor,
  showAllRows,
  THIS_COMPUTER,
  useViewStore,
} from '@renderer/stores/view'
import { collapsedFolderStatus } from './folder-status'
import { GroupRenameHints } from './rename-hints'
import { RenameScope } from './rename-scope'
import { limitRows, rowInSight, ROWS_SHOWN } from './row-limit'
import { hasSessionIndicator, type RowStatus } from './row-status'
import { RowEnd, SessionIndicator } from './session-indicator'
import { SessionRow } from './session-row'
import { SortableGroup, SortableList } from './sortable-list'

/** The sidebar's fold key of a Bot's row, which no folder's path can take. */
function botGroup(botId: string): string {
  return `bot:${botId}`
}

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
 * A Bot's row: its avatar, name and the most urgent status of its sessions; it opens the Bot, and
 * its arrow folds the work sessions hanging under it, which say nothing of where they run.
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
  const key = botGroup(bot.id)
  const open = useViewStore((s) => !s.collapsedProjects[key])
  const allShown = useViewStore((s) => !!s.allRowsShown[key])
  const current = useViewStore(
    (s) =>
      !s.settings.open &&
      ((s.main.kind === 'bot' && s.main.botId === bot.id) ||
        (s.main.kind === 'bot-edit' && s.main.botId === bot.id)),
  )
  const viewing = useViewStore(
    (s) => !s.settings.open && s.main.kind === 'bot' && s.main.botId === bot.id,
  )
  const shownId = useViewStore((s) => (s.main.kind === 'session' ? s.main.sessionId : null))
  const tree = useSessionsStore(useShallow((s) => botWorkTrees(s.byId).get(bot.id) ?? []))
  const rows = useMemo(() => sidebarRows(tree, [], () => 0), [tree])
  const status = useMemo(() => botStatus(bot, tree, viewing, away), [bot, tree, viewing, away])
  const [moreOpen, setMoreOpen] = useState(false)
  const toggle = () => toggleFold(key)
  const limited = limitRows(rows, allShown, (row) => rowInSight(row, shownId))
  const setPaused = (paused: boolean) =>
    void useBotsStore
      .getState()
      .setPaused(bot.id, paused)
      .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
  const assign = t('bots:sidebar.assign', { name: bot.name })
  return (
    <>
      <div className="ui-as-chat-folder-row" data-has-tools="" data-menu={moreOpen || undefined}>
        <button
          ref={handleRef}
          type="button"
          data-sidebar-row=""
          tabIndex={-1}
          title={bot.name}
          aria-current={current ? 'page' : undefined}
          aria-expanded={rows.length > 0 ? open : undefined}
          onClick={(event) => {
            // A drag that ends on the row clicks it; its list opens the Bot then, if it was a press.
            if (!event.defaultPrevented) openBot(bot.id)
          }}
          onKeyDown={(event) => {
            if (event.defaultPrevented) return
            if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
              event.preventDefault()
              setMoreOpen(true)
            } else if (event.key === 'ArrowRight' && !open) toggle()
            else if (event.key === 'ArrowLeft' && open) toggle()
          }}
          className={cn('ui-as-side__item ui-as-chat-folder', away && 'text-(--faint)!')}
        >
          <BotAvatar
            avatar={bot.avatar}
            name={bot.name}
            botId={bot.id}
            size={16}
            status={bot.status}
            surface="sidebar"
            className={cn(away && 'opacity-50')}
          />
          <span className="ui-as-side__text">{bot.name}</span>
          {rows.length > 0 && (
            <span
              className="ui-as-chat-folder__arrow"
              aria-hidden
              onClick={(event) => {
                // The arrow folds the work sessions; the rest of the row opens the Bot.
                event.preventDefault()
                event.stopPropagation()
                toggle()
              }}
            >
              <Glyph icon={ArrowRight01Icon} size={13} />
            </span>
          )}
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
      {open && rows.length > 0 && (
        <ul className="ui-as-chat-folder__chats">
          <RenameScope value={key}>
            <AnimatePresence initial={false}>
              {limited.rows.map((row) =>
                row.kind === 'session' ? (
                  <SessionRow key={row.id} node={row.node} tabStopId={null} indent />
                ) : null,
              )}
            </AnimatePresence>
          </RenameScope>
          {(limited.hidden > 0 || allShown) && rows.length > ROWS_SHOWN && (
            <li className="flex">
              <button
                type="button"
                data-sidebar-row=""
                tabIndex={-1}
                onClick={() => showAllRows(key, !allShown)}
                className="ui-as-side__item kettu-side-more"
              >
                <span className="ui-as-side__text">
                  {allShown
                    ? t('sidebar:list.showLess')
                    : t('sidebar:list.showMore', { count: limited.hidden })}
                </span>
              </button>
            </li>
          )}
          <GroupRenameHints scope={key} />
        </ul>
      )}
    </>
  )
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
    running: (work?.running ?? false) || bot.status === 'running',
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
