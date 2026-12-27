// The row of a Bot's chats under its top bar, and the menu that lists all of them.

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import {
  Archive03Icon,
  ArrowDown01Icon,
  Cancel01Icon,
  Clock01Icon,
  Copy01Icon,
  Delete02Icon,
  Home01Icon,
  PencilEdit01Icon,
  Undo02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { orderBotChats } from '@shared/bot-chat-order'
import { botChatCount, botHasMoreChats } from '@shared/bot-paging'
import {
  BOT_WORKING_STATUSES,
  botChats,
  botDefaultChat,
  botRequestChatSession,
  isBotDefaultCandidate,
  isBotDefaultChat,
  isBotRequestWaitingLimit,
  type BotChat,
  type BotView,
} from '@shared/bots'
import { saveBotChatRename } from '@shared/bot-chat-rename'
import { copyableSessionId } from '@shared/copy-session-id'
import { Button } from '@renderer/components/ui/button'
import { EXTERNAL_ABILITIES, externalPlace } from '@shared/external-bots'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { toast } from '@renderer/components/ui/toast'
import { BotChatDeleteDialog, BotChatRenameDialog } from './bot-chat-dialogs'
import { LoadOlder } from './load-older'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import { copySessionId } from '@renderer/lib/clipboard'
import { fullTime, mediumAgo } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { planBotChatStrip, resolveBotChatChipFlex } from '@renderer/lib/bot-chat-strip'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { useBotChatListStore } from '@renderer/stores/bot-chat-list'
import { useBotsStore } from '@renderer/stores/bots'
import { loadAllBotChats, loadOlderBotChats } from '@renderer/stores/bot-pages'
import { useSessionsStore } from '@renderer/stores/sessions'
import { closeBotManage } from '@renderer/stores/view'
import { ChannelChatMark, ChatLead, ChatMenuTitle } from './bot-chat-parts'
import { useChannelChatHint } from './channel-roles'
import { chatTitleText, isIdleChat, useChatTitle, type ChatState } from './chat-titles'
import { ExternalChatsMenu } from './external/chats-menu'
import './bot-pages.css'

/** 缓存最近一次测得的对话条容器宽度，避免切换对话重挂载时首帧闪回默认数量。 */
let lastMeasuredChatStripWidth: number | null = null

function useChatStates(bot: BotView, chats: readonly BotChat[]): Record<string, ChatState> {
  const { t } = useTranslation('bots')
  const sessionIds = chats.map((chat) => chat.sessionId ?? '')
  const summaries = useSessionsStore(
    useShallow((s) => sessionIds.map((id) => (id ? s.byId[id] : undefined))),
  )
  const requests = useBotsStore(
    useShallow((s) =>
      Object.values(s.requestsById).filter(
        (request) => request.botId === bot.id && request.archivedAt === null,
      ),
    ),
  )
  return useMemo(() => {
    const states: Record<string, ChatState> = {}
    chats.forEach((chat, index) => {
      const summary = summaries[index]
      states[chat.id] = {
        title: chatTitleText(chat, summary, t),
        running:
          summary?.status === 'running' ||
          summary?.status === 'starting' ||
          summary?.status === 'awaiting_permission',
        waiting: summary?.status === 'awaiting_permission' || (summary?.permissionCount ?? 0) > 0,
        unread: summary?.attention === 'unread',
        waitingTitle: null,
        working: 0,
        queued: 0,
        at: Math.max(chat.updatedAt, summary?.updatedAt ?? 0),
      }
    })
    for (const reply of bot.channelReplies ?? []) {
      const state = states[reply.chatId]
      if (state) state.waiting = true
    }
    for (const request of requests) {
      if (request.archivedAt !== null) continue
      const sessionId =
        request.status === 'waiting_user'
          ? (request.escalatedSessionId ?? botRequestChatSession(bot, request))
          : botRequestChatSession(bot, request)
      const chat = chats.find((item) => item.sessionId !== null && item.sessionId === sessionId)
      const state = chat ? states[chat.id] : undefined
      if (!state) continue
      if (request.status === 'waiting_user') {
        state.waiting = true
        state.waitingTitle ??= request.waitingTitle ?? request.title
      } else if (
        request.status === 'queued' ||
        request.status === 'waiting_host' ||
        isBotRequestWaitingLimit(request)
      ) {
        state.queued++
      } else if (BOT_WORKING_STATUSES.has(request.status)) {
        state.working++
      }
    }
    return states
  }, [bot, chats, summaries, requests, t])
}

/** 单对话隐藏对话条，仅在存在已归档对话时于顶栏提供低调历史恢复入口。 */
export function TopBarHistoryMenu({
  bot,
  openChats,
  shown,
}: {
  bot: BotView
  openChats: readonly BotChat[]
  shown: BotChat
}) {
  const { t } = useTranslation('bots')
  const archiveChat = useBotsStore((s) => s.archiveChat)
  const deleteChat = useBotsStore((s) => s.deleteChat)
  const restoreChat = useBotsStore((s) => s.restoreChat)
  const states = useChatStates(bot, openChats)
  const [deleteTarget, setDeleteTarget] = useState<BotChat | null>(null)
  const defaultChat = botDefaultChat(bot)
  const fail = (error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' })
  const titleOf = (target: BotChat): string => {
    const summary = target.sessionId
      ? useSessionsStore.getState().byId[target.sessionId]
      : undefined
    return chatTitleText(target, summary, t)
  }
  const handleArchive = async (target: BotChat) => {
    const title = titleOf(target)
    try {
      await archiveChat(bot.id, target.id)
      if (target.sessionId === null) return
      toast(
        t('chats.archivedToast', { title }),
        {
          label: t('chats.archivedUndo'),
          icon: Undo02Icon,
          onClick: () => void restoreChat(bot.id, target.id).catch(fail),
        },
        { icon: Archive03Icon },
      )
    } catch (error) {
      fail(error)
    }
  }
  const confirmDelete = async (target: BotChat) => {
    const title = titleOf(target)
    try {
      await deleteChat(bot.id, target.id)
      toast(t('chats.deletedToast', { title }))
    } catch (error) {
      fail(error)
    }
  }

  return (
    <>
      <AllChatsMenu
        bot={bot}
        chats={openChats}
        shown={shown}
        states={states}
        defaultChatId={defaultChat?.id ?? null}
        compact
        onArchive={(target) => void handleArchive(target)}
        onRequestDelete={(target) => setDeleteTarget(target)}
      />
      <BotChatDeleteDialog
        botName={bot.name}
        target={deleteTarget}
        title={deleteTarget ? titleOf(deleteTarget) : ''}
        onClose={() => setDeleteTarget(null)}
        onArchive={(target) => void handleArchive(target)}
        onDelete={(target) => void confirmDelete(target)}
      />
    </>
  )
}

/**
 * 极简多对话条：仅当存在 ≥2 个开放对话时显示，单对话时彻底隐藏以消除多余噪音；
 * 且移除重复的第二个「+」按钮，新建统一收口于顶栏。
 */
export function ChatStrip(props: { bot: BotView; chats: readonly BotChat[]; shown: BotChat }) {
  const { external } = props.bot
  // An account's other conversations are found here even while only one of them is open.
  if (external ? !EXTERNAL_ABILITIES[external.provider].conversations : props.chats.length < 2) {
    return null
  }
  return <ChatStripRow bot={props.bot} chats={props.chats} shown={props.shown} />
}

function ChatStripRow({
  bot,
  chats,
  shown,
}: {
  bot: BotView
  chats: readonly BotChat[]
  shown: BotChat
}) {
  const { t } = useTranslation('bots')
  const showChat = useBotsStore((s) => s.showChat)
  const archiveChat = useBotsStore((s) => s.archiveChat)
  const restoreChat = useBotsStore((s) => s.restoreChat)
  const deleteChat = useBotsStore((s) => s.deleteChat)
  const renameChat = useBotsStore((s) => s.renameChat)
  const setDefaultChat = useBotsStore((s) => s.setDefaultChat)
  const states = useChatStates(bot, chats)

  const [renameTarget, setRenameTarget] = useState<BotChat | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<BotChat | null>(null)
  const stripRef = useRef<HTMLDivElement>(null)
  const [stripWidth, setStripWidth] = useState<number | null>(() => lastMeasuredChatStripWidth)

  // 通过 ResizeObserver 实时感知对话条可用宽度：首次回调立即同步避免首帧闪烁，
  // 后续拖拽窗口或侧栏时通过 rAF 合并并忽略 < 2px 亚像素波动，防止临界宽度频繁抖动。
  useEffect(() => {
    const el = stripRef.current
    if (!el || typeof ResizeObserver === 'undefined') return

    let frameId: number | null = null
    let initialized = false
    const commitWidth = (rawWidth: number) => {
      const nextWidth = Math.floor(rawWidth)
      if (nextWidth <= 0) return
      lastMeasuredChatStripWidth = nextWidth
      setStripWidth((prev) => (prev !== null && Math.abs(prev - nextWidth) < 2 ? prev : nextWidth))
    }

    const observer = new ResizeObserver(([entry]) => {
      const measured = entry?.borderBoxSize?.[0]?.inlineSize ?? el.clientWidth
      if (!initialized) {
        initialized = true
        commitWidth(measured)
        return
      }
      if (frameId !== null) cancelAnimationFrame(frameId)
      frameId = requestAnimationFrame(() => {
        frameId = null
        commitWidth(measured)
      })
    })
    observer.observe(el)
    return () => {
      if (frameId !== null) cancelAnimationFrame(frameId)
      observer.disconnect()
    }
  }, [])

  const fail = (error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' })
  const titleOf = (target: BotChat): string => {
    const summary = target.sessionId
      ? useSessionsStore.getState().byId[target.sessionId]
      : undefined
    return chatTitleText(target, summary, t)
  }

  const handleArchive = async (target: BotChat) => {
    const wasDefault = isBotDefaultChat(bot, target)
    const isEmpty = target.sessionId === null
    const title = titleOf(target)
    try {
      const updated = await archiveChat(bot.id, target.id)
      // 空对话直接静默关闭，避免多余弹窗干扰。
      if (isEmpty) return
      const nextDefault = wasDefault ? botDefaultChat(updated) : null
      const message =
        wasDefault && nextDefault && nextDefault.sessionId !== null
          ? t('chats.archivedDefaultToast', { title, next: titleOf(nextDefault) })
          : t('chats.archivedToast', { title })
      toast(
        message,
        {
          label: t('chats.archivedUndo'),
          icon: Undo02Icon,
          onClick: () => void restoreChat(bot.id, target.id).catch(fail),
        },
        { icon: Archive03Icon },
      )
    } catch (error) {
      fail(error)
    }
  }

  const handleSetDefault = async (target: BotChat) => {
    const title = titleOf(target)
    try {
      await setDefaultChat(bot.id, target.id)
      toast(t('chats.setDefaultDone', { title }), undefined, { icon: Home01Icon })
    } catch (error) {
      fail(error)
    }
  }

  const handleArchiveOthers = async (keep: BotChat) => {
    let archivedCount = 0
    try {
      await loadAllBotChats(bot.id, 'open')
      const all = botChats(useBotsStore.getState().byId[bot.id] ?? bot)
      const targets = all.filter(
        (item) => !item.archived && item.id !== keep.id && isIdleChat(states[item.id]),
      )
      for (const item of targets) {
        await archiveChat(bot.id, item.id)
        archivedCount++
      }
      if (archivedCount > 0) {
        toast(t('chats.archivedOthersToast', { count: archivedCount }), undefined, {
          icon: Archive03Icon,
        })
      }
    } catch (error) {
      fail(error)
    }
  }

  const openRename = (target: BotChat) => {
    setRenameTarget(target)
  }

  const submitRename = (target: BotChat, nextTitle: string): Promise<boolean> =>
    saveBotChatRename({
      botId: bot.id,
      chatId: target.id,
      nextTitle,
      renameChat,
      onError: fail,
    })

  const confirmDelete = async (target: BotChat) => {
    const wasDefault = !target.archived && isBotDefaultChat(bot, target)
    const title = titleOf(target)
    try {
      const updated = await deleteChat(bot.id, target.id)
      const nextDefault = wasDefault ? botDefaultChat(updated) : null
      const message =
        wasDefault && nextDefault && nextDefault.sessionId !== null
          ? t('chats.deletedDefaultToast', { title, next: titleOf(nextDefault) })
          : t('chats.deletedToast', { title })
      toast(message)
    } catch (error) {
      fail(error)
    }
  }

  const defaultChat = botDefaultChat(bot)
  const defaultChatId = defaultChat?.id ?? null
  const untitled = t('chats.untitled')
  const stripItems = useMemo(
    () =>
      chats.map((chat) => ({
        id: chat.id,
        chat,
        title: states[chat.id]?.title ?? chat.title ?? untitled,
        activityAt: states[chat.id]?.at ?? chat.updatedAt,
        hasLeadIcon: defaultChatId === chat.id || Boolean(chat.channel),
      })),
    [chats, states, defaultChatId, untitled],
  )
  const chatOrder = useBotChatListStore((s) => s.order[bot.id])
  const stripPlan = useMemo(
    () =>
      planBotChatStrip({
        chats: stripItems,
        defaultChatId,
        shownChatId: shown.id,
        order: chatOrder,
        containerWidth: stripWidth,
      }),
    [stripItems, defaultChatId, shown.id, chatOrder, stripWidth],
  )

  return (
    <>
      <div
        ref={stripRef}
        className="kbw-chats"
        data-compact-end={stripPlan.compactEnd ? '' : undefined}
      >
        <div className="kbw-chats__tabs" role="tablist" aria-label={t('chats.strip')}>
          {stripPlan.visible.map(({ chat }) => {
            // The chats not loaded are idle: a view carries every one that is not.
            const otherIdleCount =
              chats.filter((item) => item.id !== chat.id && isIdleChat(states[item.id])).length +
              (botChatCount(bot, 'open') - chats.length)
            return (
              <ChatChip
                key={chat.id}
                chat={chat}
                bot={bot}
                state={states[chat.id]}
                selected={chat.id === shown.id}
                isDefault={defaultChatId === chat.id}
                canDismiss={
                  externalPlace(bot, chat) !== 'main' &&
                  (chat.sessionId !== null || chats.length > 1)
                }
                otherIdleCount={otherIdleCount}
                onSelect={() => {
                  closeBotManage()
                  showChat(bot.id, chat.id)
                }}
                onArchive={() => void handleArchive(chat)}
                onRename={() => openRename(chat)}
                onSetDefault={() => void handleSetDefault(chat)}
                onRequestDelete={() => setDeleteTarget(chat)}
                onArchiveOthers={() => void handleArchiveOthers(chat)}
              />
            )
          })}
        </div>
        {bot.external ? (
          <ExternalChatsMenu
            bot={bot}
            provider={bot.external.provider}
            chats={chats}
            shown={shown}
            states={states}
            onArchive={(target) => void handleArchive(target)}
          />
        ) : (
          <AllChatsMenu
            bot={bot}
            chats={chats}
            shown={shown}
            states={states}
            defaultChatId={defaultChatId}
            hiddenCount={stripPlan.hiddenCount + botChatCount(bot, 'open') - chats.length}
            onArchive={(target) => void handleArchive(target)}
            onRequestDelete={(target) => setDeleteTarget(target)}
          />
        )}
      </div>

      <BotChatRenameDialog
        target={renameTarget}
        initialTitle={renameTarget ? titleOf(renameTarget) : ''}
        onClose={() => setRenameTarget(null)}
        onSave={submitRename}
      />

      <BotChatDeleteDialog
        botName={bot.name}
        target={deleteTarget}
        title={deleteTarget ? titleOf(deleteTarget) : ''}
        onClose={() => setDeleteTarget(null)}
        onArchive={(target) => void handleArchive(target)}
        onDelete={(target) => void confirmDelete(target)}
      />
    </>
  )
}

function ChatChip({
  chat,
  bot,
  state,
  selected,
  isDefault,
  canDismiss,
  otherIdleCount,
  onSelect,
  onArchive,
  onRename,
  onSetDefault,
  onRequestDelete,
  onArchiveOthers,
}: {
  chat: BotChat
  bot: BotView
  state: ChatState | undefined
  selected: boolean
  isDefault: boolean
  canDismiss: boolean
  otherIdleCount: number
  onSelect: () => void
  onArchive: () => void
  onRename: () => void
  onSetDefault: () => void
  onRequestDelete: () => void
  onArchiveOthers: () => void
}) {
  const { t } = useTranslation(['bots', 'sidebar'])
  const title = useChatTitle(chat)
  const isEmpty = chat.sessionId === null
  const canCopyId = copyableSessionId(chat) !== null
  // Of an external Bot's chats the title and the main one are the account's.
  const own = !bot.external
  const canSetDefault = own && !isDefault && isBotDefaultCandidate(chat)
  const actionLabel = isEmpty ? t('chats.closeEmpty') : t('chats.archiveThis')
  const chipFlex = resolveBotChatChipFlex({
    title,
    hasLeadIcon: isDefault || Boolean(chat.channel),
  })
  const chipStyle =
    chipFlex.tier === 'long'
      ? ({ '--kbw-chat-max': `${chipFlex.maxWidth}px` } as CSSProperties)
      : undefined

  return (
    <ContextMenu>
      <ContextMenuTrigger
        render={
          <div
            className="kbw-chat"
            data-selected={selected ? '' : undefined}
            data-default={isDefault ? '' : undefined}
            data-dismissable={canDismiss ? '' : undefined}
            data-flex-tier={chipFlex.tier}
            style={chipStyle}
          />
        }
      >
        <button
          type="button"
          role="tab"
          aria-selected={selected}
          className="kbw-chat__btn"
          title={
            !isDefault
              ? title
              : own
                ? `${title} · ${t('chats.defaultTooltip', { handle: bot.handle })}`
                : `${title} · ${t('external.chats.mainHint', { handle: bot.handle })}`
          }
          onClick={onSelect}
        >
          <ChatLead
            chat={chat}
            isDefault={isDefault}
            state={state}
            selected={selected}
            mark={
              chat.channel && (
                <ChannelChatMark botId={bot.id} channelKey={chat.channel.channelKey} />
              )
            }
          />
          <span className="kbw-chat__t">{title}</span>
        </button>
        {canDismiss && (
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  className="kbw-chat__action"
                  aria-label={actionLabel}
                  onClick={(event) => {
                    event.stopPropagation()
                    onArchive()
                  }}
                />
              }
            >
              <Glyph icon={isEmpty ? Cancel01Icon : Archive03Icon} size={12} />
            </TooltipTrigger>
            <TooltipContent>{actionLabel}</TooltipContent>
          </Tooltip>
        )}
      </ContextMenuTrigger>
      <ContextMenuContent
        side="bottom"
        align="start"
        sideOffset={4}
        className="min-w-[calc(208px*var(--ui-scale))] max-w-[calc(280px*var(--ui-scale))]"
      >
        <ContextMenuGroup>
          <ContextMenuLabel className="flex h-auto flex-col items-start gap-0.5 py-1.5">
            <span className="max-w-full truncate text-small font-medium text-primary">{title}</span>
            {isDefault && (
              <span className="text-caption font-normal text-tertiary">
                {own
                  ? t('chats.defaultSubtitle', { handle: bot.handle })
                  : t('external.chats.mainHint', { handle: bot.handle })}
              </span>
            )}
          </ContextMenuLabel>
        </ContextMenuGroup>
        <ContextMenuSeparator />
        {isEmpty ? (
          <ContextMenuItem disabled={!canDismiss} onClick={onArchive}>
            <MenuGlyph icon={Cancel01Icon} />
            <span>{t('chats.closeEmpty')}</span>
          </ContextMenuItem>
        ) : (
          <>
            {own && (
              <ContextMenuItem onClick={onRename}>
                <MenuGlyph icon={PencilEdit01Icon} />
                <span>{t('chats.rename')}</span>
              </ContextMenuItem>
            )}
            {canSetDefault && (
              <ContextMenuItem onClick={onSetDefault}>
                <MenuGlyph icon={Home01Icon} />
                <span>{t('chats.setDefault')}</span>
              </ContextMenuItem>
            )}
            {own && <ContextMenuSeparator />}
            {canCopyId && (
              <>
                <ContextMenuItem onClick={() => copySessionId(chat)}>
                  <MenuGlyph icon={Copy01Icon} />
                  <span>{t('sidebar:row.copySessionId')}</span>
                </ContextMenuItem>
                <ContextMenuSeparator />
              </>
            )}
            <ContextMenuItem disabled={!canDismiss} onClick={onArchive}>
              <MenuGlyph icon={Archive03Icon} />
              <span>{t('chats.archiveThis')}</span>
            </ContextMenuItem>
            {own && (
              <ContextMenuItem variant="destructive" onClick={onRequestDelete}>
                <Glyph icon={Delete02Icon} size={15} />
                <span>{t('chats.deleteMenu')}</span>
              </ContextMenuItem>
            )}
          </>
        )}
        {own && otherIdleCount > 0 && (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem onClick={onArchiveOthers}>
              <MenuGlyph icon={Archive03Icon} />
              <span>{t('chats.archiveOthers', { count: otherIdleCount })}</span>
            </ContextMenuItem>
          </>
        )}
      </ContextMenuContent>
    </ContextMenu>
  )
}

/** Every chat with a line on what it is doing, then the archived ones, under All on the strip. */
function AllChatsMenu({
  bot,
  chats,
  shown,
  states,
  defaultChatId,
  compact = false,
  hiddenCount = 0,
  onArchive,
  onRequestDelete,
}: {
  bot: BotView
  chats: readonly BotChat[]
  shown: BotChat
  states: Record<string, ChatState>
  defaultChatId: string | null
  compact?: boolean
  /** 当前因容器宽度限制而收进溢出菜单的开放对话数量。 */
  hiddenCount?: number
  onArchive: (chat: BotChat) => void
  onRequestDelete: (chat: BotChat) => void
}) {
  const { t } = useTranslation(['bots', 'sidebar'])
  const channelHint = useChannelChatHint(bot)
  const showChat = useBotsStore((s) => s.showChat)
  const restoreChat = useBotsStore((s) => s.restoreChat)
  const archived = useMemo(
    () =>
      botChats(bot)
        .filter((chat) => chat.archived)
        .sort((a, b) => b.updatedAt - a.updatedAt),
    [bot],
  )
  const loadOpen = useCallback(() => loadOlderBotChats(bot.id, 'open'), [bot.id])
  const loadArchived = useCallback(() => loadOlderBotChats(bot.id, 'archived'), [bot.id])
  const openCount = botChatCount(bot, 'open')
  const now = useNow()
  const lead = chats.find((chat) => chat.id === defaultChatId) ?? chats[0]!
  const chatOrder = useBotChatListStore((s) => s.order[bot.id])
  const ordered = orderBotChats(chats, lead.id, chatOrder, (chat) => states[chat.id]?.at ?? 0)
  const fail = (error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' })
  const describe = (chat: BotChat): string => {
    const state = states[chat.id]
    const busy = state && (state.waiting || state.running || state.working > 0 || state.queued > 0)
    if (chat.id === defaultChatId && !busy) {
      return t('chats.mainHint', { handle: bot.handle })
    }
    if (chat.channel && !busy) {
      return chat.channel.direct ? t('chats.channelDirectHint') : channelHint(chat.channel)
    }
    if (!state) return t('chats.idle')
    if (state.waitingTitle) return t('chats.waiting', { title: state.waitingTitle })
    if (state.waiting) return t('chats.waitingAny')
    if (state.running || state.working > 0) {
      return state.queued > 0
        ? t('chats.workingQueued', { count: state.queued })
        : t('chats.working')
    }
    if (state.queued > 0) return t('chats.queued', { count: state.queued })
    return t('chats.idle')
  }
  const shownCanDismiss = shown.sessionId !== null || chats.length > 1
  const hasOverflow = hiddenCount > 0
  const allLabel = t('chats.all', { count: openCount })
  const overflowLabel = hasOverflow
    ? t('chats.allOverflowLabel', { hidden: hiddenCount, total: openCount })
    : allLabel

  return (
    <DropdownMenu>
      {compact ? (
        <DropdownMenuTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t('chats.archived')}
              title={t('chats.archived')}
            />
          }
        >
          <Glyph icon={Clock01Icon} size={15} />
        </DropdownMenuTrigger>
      ) : (
        <DropdownMenuTrigger
          render={
            <button
              type="button"
              className="kbw-chats__end"
              data-overflow={hasOverflow ? '' : undefined}
              aria-label={overflowLabel}
              title={hasOverflow ? overflowLabel : undefined}
            />
          }
        >
          {hasOverflow ? (
            <>
              <span className="kbw-chats__more">+{hiddenCount}</span>
              <span aria-hidden className="kbw-chats__sep">
                ·
              </span>
              <span className="kbw-chats__all">{allLabel}</span>
            </>
          ) : (
            <>
              <Glyph icon={Clock01Icon} size={13} />
              <span className="kbw-chats__all">{allLabel}</span>
            </>
          )}
          <Glyph icon={ArrowDown01Icon} size={12} />
        </DropdownMenuTrigger>
      )}
      <DropdownMenuContent
        align="end"
        sideOffset={6}
        className="min-w-[calc(280px*var(--ui-scale))] max-w-[min(360px*var(--ui-scale),calc(100vw-16px))]"
      >
        <DropdownMenuGroup>
          <DropdownMenuLabel className="flex items-center gap-1.5">
            <span>{t('chats.menuTitle', { name: bot.name })}</span>
            <span className="ml-auto font-normal">{t('chats.sharedMemory')}</span>
          </DropdownMenuLabel>
          <div
            data-chat-list=""
            className="max-h-[min(calc(440px*var(--ui-scale)),60vh)] overflow-y-auto"
          >
            {ordered.map((chat) => {
              const isEmpty = chat.sessionId === null
              const canDismiss = !isEmpty || chats.length > 1
              const rowActionLabel = isEmpty ? t('chats.closeEmpty') : t('chats.archiveThis')
              return (
                <DropdownMenuItem
                  key={chat.id}
                  className={cn('group/chat-row', chat.id === shown.id && 'bg-(--bg-selected)')}
                  onClick={() => {
                    closeBotManage()
                    showChat(bot.id, chat.id)
                  }}
                >
                  <span className="grid w-4 shrink-0 place-items-center text-tertiary">
                    {chat.channel ? (
                      <ChannelChatMark botId={bot.id} channelKey={chat.channel.channelKey} />
                    ) : (
                      <ChatLead
                        chat={chat}
                        isDefault={chat.id === defaultChatId}
                        selected={chat.id === shown.id}
                        state={states[chat.id]}
                      />
                    )}
                  </span>
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <ChatMenuTitle chat={chat} />
                    <span className="truncate text-caption text-tertiary">{describe(chat)}</span>
                  </div>
                  <span
                    className={cn(
                      'shrink-0 text-caption text-tertiary tabular-nums',
                      canDismiss &&
                        'group-hover/chat-row:hidden group-focus-within/chat-row:hidden',
                    )}
                    title={fullTime(states[chat.id]?.at ?? chat.updatedAt)}
                  >
                    {mediumAgo(states[chat.id]?.at ?? chat.updatedAt, now)}
                  </span>
                  {canDismiss && (
                    <button
                      type="button"
                      aria-label={rowActionLabel}
                      title={rowActionLabel}
                      className="hidden size-6 shrink-0 place-items-center rounded-md text-tertiary transition-colors hover:bg-(--bg-hover) hover:text-primary group-hover/chat-row:grid group-focus-within/chat-row:grid"
                      onPointerDown={(event) => event.stopPropagation()}
                      onClick={(event) => {
                        event.preventDefault()
                        event.stopPropagation()
                        onArchive(chat)
                      }}
                    >
                      <Glyph icon={isEmpty ? Cancel01Icon : Archive03Icon} size={13} />
                    </button>
                  )}
                </DropdownMenuItem>
              )
            })}
            {botHasMoreChats(bot, 'open') && (
              <LoadOlder load={loadOpen} scroller="[data-chat-list]" />
            )}
          </div>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        {copyableSessionId(shown) !== null && (
          <DropdownMenuItem onClick={() => copySessionId(shown)}>
            <MenuGlyph icon={Copy01Icon} />
            <span className="min-w-0 flex-1 truncate">{t('sidebar:row.copySessionId')}</span>
          </DropdownMenuItem>
        )}
        {shownCanDismiss && (
          <DropdownMenuItem onClick={() => onArchive(shown)}>
            <MenuGlyph icon={shown.sessionId === null ? Cancel01Icon : Archive03Icon} />
            <span className="min-w-0 flex-1 truncate">
              {shown.sessionId === null ? t('chats.closeEmpty') : t('chats.archiveThis')}
            </span>
          </DropdownMenuItem>
        )}
        {shown.sessionId !== null && (
          <DropdownMenuItem variant="destructive" onClick={() => onRequestDelete(shown)}>
            <Glyph icon={Delete02Icon} size={15} />
            <span className="min-w-0 flex-1 truncate">{t('chats.deleteMenu')}</span>
          </DropdownMenuItem>
        )}
        <DropdownMenuSub>
          <DropdownMenuSubTrigger disabled={archived.length === 0}>
            <MenuGlyph icon={Archive03Icon} />
            <span className="min-w-0 flex-1 truncate">{t('chats.archived')}</span>
            <span className="text-caption text-tertiary tabular-nums">
              {botChatCount(bot, 'archived')}
            </span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="min-w-[calc(240px*var(--ui-scale))] max-w-[min(320px*var(--ui-scale),calc(100vw-16px))]">
            {archived.map((chat) => (
              <DropdownMenuItem
                key={chat.id}
                className="group/archived-row"
                onClick={() => {
                  closeBotManage()
                  void restoreChat(bot.id, chat.id).catch(fail)
                }}
              >
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <ChatMenuTitle chat={chat} />
                  <span className="truncate text-caption text-tertiary">{t('chats.restore')}</span>
                </div>
                <span
                  className="shrink-0 text-caption text-tertiary tabular-nums group-hover/archived-row:hidden group-focus-within/archived-row:hidden"
                  title={fullTime(chat.updatedAt)}
                >
                  {mediumAgo(chat.updatedAt, now)}
                </span>
                <button
                  type="button"
                  aria-label={t('chats.deleteAction')}
                  title={t('chats.deleteAction')}
                  className="hidden size-6 shrink-0 place-items-center rounded-md text-tertiary transition-colors hover:bg-(--bg-hover) hover:text-destructive group-hover/archived-row:grid group-focus-within/archived-row:grid"
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.preventDefault()
                    event.stopPropagation()
                    onRequestDelete(chat)
                  }}
                >
                  <Glyph icon={Delete02Icon} size={13} />
                </button>
              </DropdownMenuItem>
            ))}
            {botHasMoreChats(bot, 'archived') && (
              <LoadOlder load={loadArchived} scroller='[data-slot="dropdown-menu-sub-content"]' />
            )}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <p className="px-2 pt-1.5 pb-1 text-caption leading-4 text-tertiary">
          {t('chats.archiveNote')}
        </p>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
