// 侧边栏 Bot 行、Bots 分区标题栏与展开子对话行的统一菜单组件，视觉与交互规范完全对齐 ProjectMenuItems。

import {
  Archive03Icon,
  BubbleChatIcon,
  Cancel01Icon,
  Clock01Icon,
  Copy01Icon,
  Delete02Icon,
  Download04Icon,
  FolderOpenIcon,
  Home01Icon,
  PauseIcon,
  PencilEdit01Icon,
  PencilEdit02Icon,
  PlayIcon,
  RoboticIcon,
  Settings02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import { saveBotChatRename } from '@shared/bot-chat-rename'
import {
  botDefaultChat,
  isBotDefaultCandidate,
  isBotDefaultChat,
  type BotChat,
  type BotView,
} from '@shared/bots'
import { canStartChat } from '@shared/external-bots'
import { hostPinScope } from '@shared/session-pin'
import { planPinMenu } from '@shared/sidebar-pin-model'
import { mapWslPathToWindows } from '@shared/wsl-path'
import {
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@renderer/components/ui/dropdown-menu'
import { toast } from '@renderer/components/ui/toast'
import { chatTitleText } from '@renderer/features/bots/chat-titles'
import { BotChatDeleteDialog, BotChatRenameDialog } from '@renderer/features/bots/bot-chat-dialogs'
import { useLocalWslDistroForHost } from '@renderer/features/files/wsl-local'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import { copySessionId } from '@renderer/lib/clipboard'
import { errorMessage } from '@renderer/lib/host'
import { fileManagerName, isWeb } from '@renderer/lib/platform'
import { sortBotChatsByActivity, useBotChatListStore } from '@renderer/stores/bot-chat-list'
import { botPinOf, useBotGroupsStore } from '@renderer/stores/bot-groups'
import { useBotsStore } from '@renderer/stores/bots'
import { hostSupportsSidebarPins, useProjectsStore } from '@renderer/stores/projects'
import { openBot, openBotEditor, toggleBotExpanded } from '@renderer/stores/view'
import {
  botMenuGroups,
  botSubChatMenuGroups,
  isBotMenuItemDisabled,
  isBotSubChatMenuItemDisabled,
  startNewBotChat,
  type BotMenuItem,
  type BotSubChatMenuItem,
} from './bot-menu-model'
import { BotGroupSubMenu } from './bot-group-menu'
import { useHostLabel } from './host-label'
import { runPinBot, useHasHostLayer } from './pin-actions'
import { PinMenuEntry } from './pin-menu'
import { MenuWhat } from './sidebar-menu-parts'

/**
 * A Bot row's menu, the same from its context menu and its More button: first a faint line naming
 * the Bot and its computer.
 */
export function BotMenuItems({
  bot,
  home,
  away,
  expandable,
  expanded,
  showsWorkOnly = false,
  onRequestDelete,
}: {
  bot: BotView
  home: string | null
  away: boolean
  expandable: boolean
  expanded: boolean
  /** True when the Bot has only its main chat and the toggle pill counts unlisted active work. */
  showsWorkOnly?: boolean
  onRequestDelete: () => void
}) {
  const { t } = useTranslation('bots')
  const wslDistro = useLocalWslDistroForHost(home)
  // Local (and same-machine WSL 2 on Windows) Bots can reveal their workspace in the file manager.
  const revealable = !isWeb && (home === null || wslDistro !== null)
  const ordered = useBotChatListStore((s) => bot.id in s.order)
  const hasHostLayer = useHasHostLayer()
  const hostName = useHostLabel(home)
  const supportsSidebarPins = useProjectsStore((s) => hostSupportsSidebarPins(s.noProjects, home))
  const botPin = useBotGroupsStore((s) => botPinOf(s.byHost, home, bot.id))
  const pinPlan = planPinMenu({
    kind: 'bot',
    scope: botPin ? hostPinScope(botPin) : null,
    hasHostLayer,
    hostSupportsSidebarPins: supportsSidebarPins,
    away,
  })
  const groups = botMenuGroups({
    expandable,
    ordered,
    revealable,
    away,
    external: bot.external !== undefined,
    noNewChat: !canStartChat(bot),
  })

  const handleTogglePause = () => {
    void useBotsStore
      .getState()
      .setPaused(bot.id, !bot.paused)
      .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
  }

  const handleRevealWorkspace = () => {
    if (home !== null && wslDistro) {
      void (async () => {
        const list = await useBotsStore.getState().listSpace(bot.id)
        const mapped = list.displayPath ? mapWslPathToWindows(list.displayPath, wslDistro) : null
        if (!mapped) {
          toast(t('space.revealFailed'), undefined, { tone: 'warning' })
          return
        }
        await window.kettu.shell.showItem(mapped, mapped)
      })().catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
      return
    }
    void useBotsStore
      .getState()
      .revealWorkspace(bot.id)
      .then((res) => {
        if (!res.ok) toast(t('space.revealFailed'), undefined, { tone: 'warning' })
      })
      .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
  }

  const handleExport = () => {
    void useBotsStore
      .getState()
      .exportBot(bot.id)
      .then((saved) => {
        if (saved) toast(t('sidebar.menu.exportedToast', { name: bot.name }))
      })
      .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
  }

  const renderItem = (item: BotMenuItem) => {
    const disabled = isBotMenuItemDisabled(item, { away })
    switch (item) {
      case 'openPage':
        return (
          <DropdownMenuItem key={item} disabled={disabled} onClick={() => openBot(bot.id)}>
            <MenuGlyph icon={RoboticIcon} />
            {t('sidebar.menu.openBotPage')}
          </DropdownMenuItem>
        )
      case 'newChat':
        return (
          <DropdownMenuItem key={item} disabled={disabled} onClick={() => startNewBotChat(bot.id)}>
            <MenuGlyph icon={PencilEdit02Icon} />
            {t('newChat')}
          </DropdownMenuItem>
        )
      case 'pin':
        return (
          <PinMenuEntry
            key={item}
            plan={pinPlan}
            hostName={hostName}
            onChoose={(place) => void runPinBot(bot, home, place, hasHostLayer)}
          />
        )
      case 'edit':
        return (
          <DropdownMenuItem key={item} disabled={disabled} onClick={() => openBotEditor(bot.id)}>
            <MenuGlyph icon={Settings02Icon} />
            {t('sidebar.menu.edit')}
          </DropdownMenuItem>
        )
      case 'group':
        return <BotGroupSubMenu key={item} bot={bot} hostId={home} away={disabled} />
      case 'toggleChats':
        return (
          <DropdownMenuItem
            key={item}
            disabled={disabled}
            onClick={() => toggleBotExpanded(bot.id)}
          >
            <MenuGlyph icon={BubbleChatIcon} />
            {showsWorkOnly
              ? expanded
                ? t('sidebar.collapseWork')
                : t('sidebar.expandWork')
              : expanded
                ? t('sidebar.collapseChats')
                : t('sidebar.expandChats')}
          </DropdownMenuItem>
        )
      case 'sortChats':
        return (
          <DropdownMenuItem
            key={item}
            disabled={disabled}
            onClick={() => sortBotChatsByActivity(bot.id)}
          >
            <MenuGlyph icon={Clock01Icon} />
            {t('sidebar.menu.sortChatsByActivity')}
          </DropdownMenuItem>
        )
      case 'showInFileManager':
        return (
          <DropdownMenuItem key={item} disabled={disabled} onClick={handleRevealWorkspace}>
            <MenuGlyph icon={FolderOpenIcon} />
            {t('sidebar.menu.showIn', { name: fileManagerName() })}
          </DropdownMenuItem>
        )
      case 'export':
        return (
          <DropdownMenuItem key={item} disabled={disabled} onClick={handleExport}>
            <MenuGlyph icon={Download04Icon} />
            {t('sidebar.menu.export')}
          </DropdownMenuItem>
        )
      case 'togglePause':
        return (
          <DropdownMenuItem key={item} disabled={disabled} onClick={handleTogglePause}>
            <MenuGlyph icon={bot.paused ? PlayIcon : PauseIcon} />
            {bot.paused ? t('resume') : t('pause')}
          </DropdownMenuItem>
        )
      case 'delete':
        return (
          <DropdownMenuItem
            key={item}
            variant="destructive"
            disabled={disabled}
            onClick={onRequestDelete}
          >
            <Glyph icon={Delete02Icon} size={15} />
            {t(bot.external ? 'external.disconnect.menu' : 'sidebar.menu.delete')}
          </DropdownMenuItem>
        )
    }
  }

  return (
    <>
      <MenuWhat name={bot.name} hostId={home} />
      {groups.map((group, index) => (
        <DropdownMenuGroup key={group[0]}>
          {index > 0 && <DropdownMenuSeparator />}
          {group.map(renderItem)}
        </DropdownMenuGroup>
      ))}
    </>
  )
}

/** 侧边栏 Bot 展开子对话行的统一菜单项（同时服务于右键 ContextMenu 与悬浮 `...` 按钮）。 */
export function BotSubChatMenuItems({
  chat,
  isDefault,
  openChatCount,
  away,
  external,
  onRename,
  onSetDefault,
  onArchive,
  onRequestDelete,
}: {
  chat: BotChat
  isDefault: boolean
  openChatCount: number
  away: boolean
  external?: 'main' | 'other'
  onRename: () => void
  onSetDefault: () => void
  onArchive: () => void
  onRequestDelete: () => void
}) {
  const { t } = useTranslation(['bots', 'sidebar'])
  const isEmpty = chat.sessionId === null
  const canDismiss = !isEmpty || openChatCount > 1
  const canSetDefault = !isDefault && isBotDefaultCandidate(chat)
  const groups = botSubChatMenuGroups({ isEmpty, canSetDefault, canDismiss, away, external })

  const renderItem = (item: BotSubChatMenuItem) => {
    const disabled = isBotSubChatMenuItemDisabled(item, { away, canDismiss })
    switch (item) {
      case 'closeEmpty':
        return (
          <DropdownMenuItem key={item} disabled={disabled} onClick={onArchive}>
            <MenuGlyph icon={Cancel01Icon} />
            {t('chats.closeEmpty')}
          </DropdownMenuItem>
        )
      case 'rename':
        return (
          <DropdownMenuItem key={item} disabled={disabled} onClick={onRename}>
            <MenuGlyph icon={PencilEdit01Icon} />
            {t('chats.rename')}
          </DropdownMenuItem>
        )
      case 'setDefault':
        return (
          <DropdownMenuItem key={item} disabled={disabled} onClick={onSetDefault}>
            <MenuGlyph icon={Home01Icon} />
            {t('chats.setDefault')}
          </DropdownMenuItem>
        )
      case 'copySessionId':
        return (
          <DropdownMenuItem key={item} disabled={disabled} onClick={() => copySessionId(chat)}>
            <MenuGlyph icon={Copy01Icon} />
            {t('sidebar:row.copySessionId')}
          </DropdownMenuItem>
        )
      case 'archive':
        return (
          <DropdownMenuItem key={item} disabled={disabled} onClick={onArchive}>
            <MenuGlyph icon={Archive03Icon} />
            {t('chats.archiveThis')}
          </DropdownMenuItem>
        )
      case 'delete':
        return (
          <DropdownMenuItem
            key={item}
            variant="destructive"
            disabled={disabled}
            onClick={onRequestDelete}
          >
            <Glyph icon={Delete02Icon} size={15} />
            {t('chats.deleteMenu')}
          </DropdownMenuItem>
        )
    }
  }

  return (
    <>
      {groups.map((group, index) => (
        <DropdownMenuGroup key={group[0]}>
          {index > 0 && <DropdownMenuSeparator />}
          {group.map(renderItem)}
        </DropdownMenuGroup>
      ))}
    </>
  )
}

/** 供侧边栏子对话行使用的重命名与永久删除确认弹窗，与工作台对话条交互保持一致。 */
export function BotSubChatDialogs({
  bot,
  chatSummaries,
  renameTarget,
  deleteTarget,
  onCloseRename,
  onCloseDelete,
  onArchive,
}: {
  bot: BotView
  chatSummaries: Record<string, SessionSummary>
  renameTarget: BotChat | null
  deleteTarget: BotChat | null
  onCloseRename: () => void
  onCloseDelete: () => void
  onArchive: (chat: BotChat) => Promise<void>
}) {
  const { t } = useTranslation('bots')
  const renameChat = useBotsStore((s) => s.renameChat)
  const deleteChat = useBotsStore((s) => s.deleteChat)

  const titleOf = (target: BotChat) => {
    const summary = target.sessionId ? chatSummaries[target.sessionId] : undefined
    return chatTitleText(target, summary, t)
  }

  const submitRename = (target: BotChat, nextTitle: string): Promise<boolean> =>
    saveBotChatRename({
      botId: bot.id,
      chatId: target.id,
      nextTitle,
      renameChat,
      onError: (error) => toast(errorMessage(error), undefined, { tone: 'warning' }),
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
      toast(errorMessage(error), undefined, { tone: 'warning' })
    }
  }

  return (
    <>
      <BotChatRenameDialog
        target={renameTarget}
        initialTitle={renameTarget ? titleOf(renameTarget) : ''}
        onClose={onCloseRename}
        onSave={submitRename}
      />

      <BotChatDeleteDialog
        botName={bot.name}
        target={deleteTarget}
        title={deleteTarget ? titleOf(deleteTarget) : ''}
        onClose={onCloseDelete}
        onArchive={(target) => void onArchive(target)}
        onDelete={(target) => void confirmDelete(target)}
      />
    </>
  )
}
