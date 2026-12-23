import { memo, useMemo, useState } from 'react'
import {
  Archive03Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  ArrowUp01Icon,
  LockIcon,
  MoreHorizontalIcon,
  ViewIcon,
} from '@hugeicons/core-free-icons'
import { AnimatePresence } from 'motion/react'
import { useTranslation } from 'react-i18next'
import { isActiveBotRequest, type BotAvatar as BotAvatarSpec } from '@shared/bots'
import { collectCandidateTreeIds, collectFinishedArchivableIds } from '@shared/session-auto-archive'
import { shouldShowSessionRowTime } from '@shared/sidebar-activity-time'
import { nodeHasDraft } from '@shared/sidebar-drafts'
import { INDENT_PAD } from '@shared/sidebar-tree'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { toast } from '@renderer/components/ui/toast'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { useDraftedSelector } from '@renderer/features/session/composer/drafts'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import { findBotWorkRequest } from '@renderer/lib/bot-ui-state'
import { errorMessage, host } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'
import { useSameList } from '@renderer/lib/use-same-list'
import { useBotsStore } from '@renderer/stores/bots'
import { isAway, useOtherHost } from '@renderer/stores/hosts'
import { hostOfSession, type SessionNode } from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { isRunningTerminal, useTerminalsStore } from '@renderer/stores/terminals'
import { openBot, useViewStore } from '@renderer/stores/view'
import { archiveFinishedSessions } from './archive-finished'
import {
  botWorkGroupSessionIds,
  botWorkGroupStatus,
  setBotWorkGroupOpen,
} from './bot-work-group-model'
import { hasSessionIndicator } from './row-status'
import { RowBody, RowEnd, SessionIndicator } from './session-indicator'
import { SessionRow, SessionRowTime } from './session-row'
import { SidebarFold } from './sidebar-fold'

/** Stands in for a Bot the list has not loaded, or one that is gone: its name's first letter. */
const UNKNOWN_BOT_AVATAR: BotAvatarSpec = { kind: 'monogram', text: '', palette: 'slate' }

/**
 * One Bot's work sessions in a project, folded into a row of the Bot: its avatar, its name, how
 * many sessions it holds and, folded, the one status of them all, or when the last was active. It
 * opens to show the sessions as the sub-sessions of a session show, under the avatar. Whether it
 * is open is remembered for the project and the Bot, and a folded one stands for the session in
 * front.
 */
export const BotWorkGroupRow = memo(function BotWorkGroupRow({
  groupKey,
  botId,
  nodes,
}: {
  /** The row's id, which is also its entry in `expandedParents`. */
  groupKey: string
  botId: string
  /** The Bot's work sessions in the project, the latest first. */
  nodes: readonly SessionNode[]
}) {
  const { t } = useTranslation(['sidebar', 'bots'])
  const bot = useBotsStore((s) => s.byId[botId])
  const name =
    bot?.name?.trim() || nodes[0]?.summary.bot?.botName?.trim() || t('sidebar:row.botBadgeFallback')
  const open = useViewStore((s) => s.expandedParents[groupKey] === true)
  const otherHost = useOtherHost(nodes[0] ? hostOfSession(nodes[0].summary) : null)
  // What an offline host's sessions last said is not known to hold, so the row shows no state.
  const away = isAway(otherHost?.connection ?? null)
  const sessionIds = useMemo(() => botWorkGroupSessionIds(nodes), [nodes])
  // Folded, the row stands for the session in front.
  const current = useViewStore(
    (s) =>
      !open && !s.settings.open && s.main.kind === 'session' && sessionIds.has(s.main.sessionId),
  )
  const status = useMemo(() => botWorkGroupStatus(nodes), [nodes])
  const newest = useMemo(
    () => nodes.reduce((latest, node) => Math.max(latest, node.summary.updatedAt), 0),
    [nodes],
  )
  const hasDraft = useDraftedSelector(
    (ids) => !open && nodes.some((node) => nodeHasDraft(node, ids)),
    false,
  )
  const showSidebarActivityTime = useSettingsStore((s) => s.settings.appearance.sidebarActivityTime)
  const hasIndicator = !open && !away && hasSessionIndicator(status, null)
  const showTime =
    !open &&
    shouldShowSessionRowTime({
      enabled: showSidebarActivityTime,
      away,
      hasIndicator,
      updatedAt: newest,
    })
  const hasEndContent = !open && (hasDraft || hasIndicator || showTime)

  const [menuOpen, setMenuOpen] = useState(false)
  const [menuMounted, setMenuMounted] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const [moreMounted, setMoreMounted] = useState(false)

  const count = nodes.length
  const title = t('sidebar:botWork.groupTitle', { bot: name, count })
  const toggle = () => setBotWorkGroupOpen(groupKey, !open)

  const menuItems =
    menuMounted || moreMounted ? (
      <BotWorkGroupMenuItems
        botId={botId}
        name={name}
        nodes={nodes}
        open={open}
        onToggle={toggle}
      />
    ) : null

  const rowButton = (
    <button
      type="button"
      data-kettu-slot="sidebar-item"
      data-sidebar-row=""
      data-bot-work-group={groupKey}
      tabIndex={-1}
      title={title}
      aria-expanded={open}
      aria-current={current ? 'page' : undefined}
      className={cn('ui-as-side__item ui-as-chat-row__link select-none', away && 'text-(--faint)!')}
      onClick={toggle}
      onKeyDown={(event) => {
        // The context menu key opens the More menu, the row's menu for the keyboard.
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
          event.preventDefault()
          setMoreMounted(true)
          setMoreOpen(true)
        } else if (event.key === 'ArrowRight' && !open) {
          event.preventDefault()
          setBotWorkGroupOpen(groupKey, true)
        } else if (event.key === 'ArrowLeft' && open) {
          event.preventDefault()
          setBotWorkGroupOpen(groupKey, false)
        }
      }}
      style={{ paddingLeft: INDENT_PAD, WebkitTouchCallout: 'none' }}
    >
      <RowBody>
        <span className="ui-as-chat-row__logo ui-as-chat-row__logo--bot relative">
          <BotAvatar
            avatar={bot?.avatar ?? UNKNOWN_BOT_AVATAR}
            name={name}
            botId={botId}
            size={18}
            surface="sidebar"
          />
        </span>
        <span className="ui-as-side__text" dir="auto">
          {name}
        </span>
        <span className="kettu-row-fold-toggle inline-flex shrink-0 items-center gap-0.5 rounded px-1 text-[calc(11.5px*var(--ui-scale))] font-normal text-(--faint) tabular-nums">
          <span>{count}</span>
          <Glyph icon={open ? ArrowDown01Icon : ArrowRight01Icon} size={11} />
        </span>
        <RowEnd empty={!hasEndContent}>
          {!open && hasDraft && (
            <span
              data-kettu-slot="row-badge"
              data-session-draft-tag=""
              data-surface={current ? '' : undefined}
              title={t('sidebar:row.draftTooltip')}
              className="kettu-draft-tag"
            >
              {t('sidebar:row.draft')}
            </span>
          )}
          {hasIndicator ? (
            <SessionIndicator status={status} expiring={null} collapseEmpty />
          ) : showTime ? (
            <SessionRowTime updatedAt={newest} />
          ) : null}
        </RowEnd>
      </RowBody>
    </button>
  )

  return (
    <li className="relative flex shrink-0 flex-col">
      <div
        data-kettu-slot="session-row"
        className="ui-as-chat-row"
        data-indent=""
        data-menu={menuOpen || moreOpen || undefined}
        data-has-tools="1"
        data-has-badges=""
        data-reserve-end=""
      >
        <ContextMenu
          onOpenChange={(next) => {
            setMenuOpen(next)
            if (next) setMenuMounted(true)
          }}
          onOpenChangeComplete={(next) => {
            if (!next) setMenuMounted(false)
          }}
        >
          <ContextMenuTrigger render={rowButton} />
          {menuMounted && <ContextMenuContent>{menuItems}</ContextMenuContent>}
        </ContextMenu>
        <span className="ui-as-chat-row__tools">
          <DropdownMenu
            open={moreOpen}
            onOpenChange={(next) => {
              setMoreOpen(next)
              if (next) setMoreMounted(true)
            }}
            onOpenChangeComplete={(next) => {
              if (!next) setMoreMounted(false)
            }}
          >
            <DropdownMenuTrigger
              render={
                <button
                  type="button"
                  tabIndex={-1}
                  aria-label={t('sidebar:row.moreFor', { title: name })}
                  title={t('sidebar:row.more')}
                  className="ui-as-chat-row__tool"
                />
              }
            >
              <Glyph icon={MoreHorizontalIcon} size={15} />
            </DropdownMenuTrigger>
            {moreMounted && <DropdownMenuContent align="start">{menuItems}</DropdownMenuContent>}
          </DropdownMenu>
        </span>
      </div>
      <SidebarFold open={open}>
        <ul className="flex flex-col">
          <AnimatePresence initial={false}>
            {nodes.map((node, index) => (
              <SessionRow
                key={node.summary.id}
                node={node}
                indent
                depth={1}
                branch={index === nodes.length - 1 ? 'last' : 'middle'}
              />
            ))}
          </AnimatePresence>
        </ul>
      </SidebarFold>
    </li>
  )
})

/** The Bot row's menu, for the hover More button and the context menu alike. */
function BotWorkGroupMenuItems({
  botId,
  name,
  nodes,
  open,
  onToggle,
}: {
  botId: string
  name: string
  nodes: readonly SessionNode[]
  open: boolean
  onToggle: () => void
}) {
  const { t } = useTranslation('sidebar')
  // Work with a request still active is not finished, whatever its session shows.
  const activeIds = useBotsStore(
    useSameList((s) =>
      nodes
        .filter((node) => isActiveBotRequest(findBotWorkRequest(s.requestsById, node.summary)))
        .map((node) => node.summary.id),
    ),
  )
  const nodeSessionIds = useMemo(() => collectCandidateTreeIds(nodes), [nodes])
  const busyTerminalSessionIds = useTerminalsStore(
    useSameList((s) => {
      if (nodeSessionIds.size === 0) return []
      const ids: string[] = []
      const seen = new Set<string>()
      for (const terminal of Object.values(s.byId)) {
        if (!isRunningTerminal(terminal)) continue
        const sid = terminal.sessionId ?? terminal.owner?.sessionId ?? null
        if (!sid || seen.has(sid) || !nodeSessionIds.has(sid)) continue
        seen.add(sid)
        ids.push(sid)
      }
      return ids
    }),
  )
  const finishedIds = useMemo(() => {
    if (activeIds.length === 0 && busyTerminalSessionIds.length === 0) {
      return collectFinishedArchivableIds(nodes)
    }
    const active = activeIds.length > 0 ? new Set(activeIds) : null
    const busy = busyTerminalSessionIds.length > 0 ? new Set(busyTerminalSessionIds) : null
    return collectFinishedArchivableIds(nodes, {
      ...(active ? { isActiveBotWork: (id) => active.has(id) } : {}),
      ...(busy ? { hasRunningWork: (id) => busy.has(id) } : {}),
    })
  }, [nodes, activeIds, busyTerminalSessionIds])

  const moveAllPrivate = () => {
    const targets = nodes.map((node) => node.summary.id)
    void Promise.allSettled(
      targets.map((sessionId) =>
        host('sessions.setBotWorkVisibility', { sessionId, visibility: 'bot_private' }),
      ),
    ).then((results) => {
      const moved = results.filter((result) => result.status === 'fulfilled').length
      const failed = results.find(
        (result): result is PromiseRejectedResult => result.status === 'rejected',
      )
      if (!failed) {
        toast(t('botWork.movedAllPrivate', { count: moved }))
      } else if (moved === 0) {
        toast(errorMessage(failed.reason), undefined, { tone: 'warning' })
      } else {
        toast(
          t('botWork.movedSomePrivate', {
            done: moved,
            total: targets.length,
            error: errorMessage(failed.reason),
          }),
          undefined,
          { tone: 'warning' },
        )
      }
    })
  }

  return (
    <>
      <DropdownMenuGroup>
        <DropdownMenuItem onClick={() => openBot(botId)}>
          <MenuGlyph icon={ViewIcon} />
          {t('botWork.open', { bot: name })}
        </DropdownMenuItem>
        <DropdownMenuItem onClick={onToggle}>
          <MenuGlyph icon={open ? ArrowUp01Icon : ArrowDown01Icon} />
          {open ? t('botWork.collapse') : t('botWork.expand', { count: nodes.length })}
        </DropdownMenuItem>
        {finishedIds.length > 0 && (
          <DropdownMenuItem onClick={() => archiveFinishedSessions(finishedIds, t)}>
            <MenuGlyph icon={Archive03Icon} />
            {t('botWork.archiveFinished', { count: finishedIds.length })}
          </DropdownMenuItem>
        )}
      </DropdownMenuGroup>
      <DropdownMenuSeparator />
      <DropdownMenuGroup>
        <DropdownMenuItem onClick={moveAllPrivate}>
          <MenuGlyph icon={LockIcon} />
          {t('botWork.moveAllPrivate')}
        </DropdownMenuItem>
      </DropdownMenuGroup>
    </>
  )
}
