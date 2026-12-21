// 侧边栏 Bot 行、Bots 分区标题栏与展开子对话行的统一菜单组件，视觉与交互规范完全对齐 ProjectMenuItems。

import {
  Archive01Icon,
  BubbleChatIcon,
  Cancel01Icon,
  Delete02Icon,
  Download04Icon,
  FolderOpenIcon,
  Home01Icon,
  PauseIcon,
  PencilEdit01Icon,
  PencilEdit02Icon,
  PlayIcon,
  Settings02Icon,
  UnfoldMoreIcon,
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
import { SIDEBAR_BOTS_MODES, type SidebarBotsMode } from '@shared/settings'
import { mapWslPathToWindows } from '@shared/wsl-path'
import {
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { toast } from '@renderer/components/ui/toast'
import { BotChatDeleteDialog, BotChatRenameDialog } from '@renderer/features/bots/bot-chat-dialogs'
import { useLocalWslDistroForHost } from '@renderer/features/files/wsl-local'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import { errorMessage } from '@renderer/lib/host'
import { fileManagerName, isWeb } from '@renderer/lib/platform'
import { useBotsStore } from '@renderer/stores/bots'
import { sessionTitle } from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import {
  openBotEditor,
  setBotDensity,
  toggleBotExpanded,
  type BotSidebarDensity,
} from '@renderer/stores/view'
import {
  BOT_SIDEBAR_DENSITIES,
  botMenuGroups,
  botSubChatMenuGroups,
  isBotMenuItemDisabled,
  isBotSubChatMenuItemDisabled,
  startNewBotChat,
  type BotMenuItem,
  type BotSubChatMenuItem,
} from './bot-menu-model'

/**
 * Bot 行的统一菜单项：基于 Base UI Menu 原语，可同时挂载于右键 ContextMenu 与右侧 `...` DropdownMenu。
 */
export function BotMenuItems({
  bot,
  home,
  away,
  hasMultipleChats,
  expanded,
  density,
  onRequestDelete,
}: {
  bot: BotView
  home: string | null
  away: boolean
  hasMultipleChats: boolean
  expanded: boolean
  density: BotSidebarDensity
  onRequestDelete: () => void
}) {
  const { t } = useTranslation('bots')
  const wslDistro = useLocalWslDistroForHost(home)
  // Local (and same-machine WSL 2 on Windows) Bots can reveal their workspace in the file manager.
  const revealable = !isWeb && (home === null || wslDistro !== null)
  const groups = botMenuGroups({ hasMultipleChats, revealable, away })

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
      case 'newChat':
        return (
          <DropdownMenuItem key={item} disabled={disabled} onClick={() => startNewBotChat(bot.id)}>
            <MenuGlyph icon={PencilEdit02Icon} />
            {t('newChat')}
          </DropdownMenuItem>
        )
      case 'edit':
        return (
          <DropdownMenuItem key={item} disabled={disabled} onClick={() => openBotEditor(bot.id)}>
            <MenuGlyph icon={Settings02Icon} />
            {t('sidebar.menu.edit')}
          </DropdownMenuItem>
        )
      case 'toggleChats':
        return (
          <DropdownMenuItem
            key={item}
            disabled={disabled}
            onClick={() => toggleBotExpanded(bot.id)}
          >
            <MenuGlyph icon={BubbleChatIcon} />
            {expanded ? t('sidebar.collapseChats') : t('sidebar.expandChats')}
          </DropdownMenuItem>
        )
      case 'rowSize':
        return (
          <BotSizeSubMenu key={item} value={density} disabled={disabled} onChange={setBotDensity} />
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
            {t('sidebar.menu.delete')}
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

/** 侧边栏 Bot 行菜单内的「行尺寸」二级单选子菜单，对齐 Project 菜单的「排序方式」子菜单。 */
function BotSizeSubMenu({
  value,
  disabled,
  onChange,
}: {
  value: BotSidebarDensity
  disabled: boolean
  onChange: (next: BotSidebarDensity) => void
}) {
  const { t } = useTranslation('bots')
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger disabled={disabled}>
        <MenuGlyph icon={UnfoldMoreIcon} />
        {t('sidebar.menu.rowSize')}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent>
        <DropdownMenuRadioGroup
          value={value}
          onValueChange={(next) => onChange(next as BotSidebarDensity)}
        >
          {BOT_SIDEBAR_DENSITIES.map((mode) => (
            <DropdownMenuRadioItem key={mode} value={mode}>
              {t(`sidebar.density.${mode}`)}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  )
}

/** Bots 分区标题栏的单级尺寸选择菜单，对齐 Pinned 标题栏的 PinnedSortMenuItems。 */
export function BotSizeMenuItems({
  value,
  onChange,
}: {
  value: BotSidebarDensity
  onChange: (next: BotSidebarDensity) => void
}) {
  const { t } = useTranslation('bots')
  return (
    <DropdownMenuGroup>
      <DropdownMenuLabel>{t('sidebar.menu.rowSize')}</DropdownMenuLabel>
      <DropdownMenuRadioGroup
        value={value}
        onValueChange={(next) => onChange(next as BotSidebarDensity)}
      >
        {BOT_SIDEBAR_DENSITIES.map((mode) => (
          <DropdownMenuRadioItem key={mode} value={mode}>
            {t(`sidebar.density.${mode}`)}
          </DropdownMenuRadioItem>
        ))}
      </DropdownMenuRadioGroup>
    </DropdownMenuGroup>
  )
}

/** Direct single-level radio menu for choosing where multi-computer Bots appear. */
export function SidebarBotsMenuItems({
  value,
  onChange,
}: {
  value: SidebarBotsMode
  onChange: (next: SidebarBotsMode) => void
}) {
  const { t } = useTranslation('bots')
  return (
    <DropdownMenuGroup>
      <DropdownMenuLabel>{t('sidebar.placementLabel')}</DropdownMenuLabel>
      <DropdownMenuRadioGroup
        value={value}
        onValueChange={(next) => onChange(next as SidebarBotsMode)}
      >
        {SIDEBAR_BOTS_MODES.map((mode) => (
          <DropdownMenuRadioItem key={mode} value={mode} closeOnClick>
            {t(`sidebar.placement.${mode}`)}
          </DropdownMenuRadioItem>
        ))}
      </DropdownMenuRadioGroup>
    </DropdownMenuGroup>
  )
}

/** Where multi-computer Bots appear, from the Bot group header or host header menu. */
export function SidebarBotsMenu() {
  const value = useSettingsStore((s) => s.settings.appearance.sidebarBots)
  return (
    <SidebarBotsMenuItems
      value={value}
      onChange={(next) => {
        useSettingsStore
          .getState()
          .update({ appearance: { sidebarBots: next } })
          .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
      }}
    />
  )
}

/** 侧边栏 Bot 展开子对话行的统一菜单项（同时服务于右键 ContextMenu 与悬浮 `...` 按钮）。 */
export function BotSubChatMenuItems({
  chat,
  isDefault,
  openChatCount,
  away,
  onRename,
  onSetDefault,
  onArchive,
  onRequestDelete,
}: {
  chat: BotChat
  isDefault: boolean
  openChatCount: number
  away: boolean
  onRename: () => void
  onSetDefault: () => void
  onArchive: () => void
  onRequestDelete: () => void
}) {
  const { t } = useTranslation('bots')
  const isEmpty = chat.sessionId === null
  const canDismiss = !isEmpty || openChatCount > 1
  const canSetDefault = !isDefault && isBotDefaultCandidate(chat)
  const groups = botSubChatMenuGroups({ isEmpty, canSetDefault, canDismiss, away })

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
      case 'archive':
        return (
          <DropdownMenuItem key={item} disabled={disabled} onClick={onArchive}>
            <MenuGlyph icon={Archive01Icon} />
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
    return target.title || (summary ? sessionTitle(summary) : t('chats.untitled'))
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
