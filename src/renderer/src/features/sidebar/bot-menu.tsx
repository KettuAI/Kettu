// 侧边栏 Bot 行、Bots 分区标题栏与展开子对话行的统一菜单组件，视觉与交互规范完全对齐 ProjectMenuItems。

import { useState } from 'react'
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
import {
  botDefaultChat,
  isBotDefaultCandidate,
  isBotDefaultChat,
  type BotChat,
  type BotView,
} from '@shared/bots'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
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
import { Input } from '@renderer/components/ui/input'
import { toast } from '@renderer/components/ui/toast'
import { CONFIRM } from '@renderer/features/settings/controls'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import { errorMessage } from '@renderer/lib/host'
import { fileManagerName, isWeb } from '@renderer/lib/platform'
import { useBotsStore } from '@renderer/stores/bots'
import { sessionTitle } from '@renderer/stores/sessions'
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
  // 仅桌面端且属于本机的 Bot 可在系统文件管理器中直接打开工作区目录。
  const revealable = !isWeb && home === null
  const groups = botMenuGroups({ hasMultipleChats, revealable, away })

  const handleTogglePause = () => {
    void useBotsStore
      .getState()
      .setPaused(bot.id, !bot.paused)
      .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
  }

  const handleRevealWorkspace = () => {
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
  const [draft, setDraft] = useState('')
  const [trackedRenameId, setTrackedRenameId] = useState<string | null>(null)
  const [renaming, setRenaming] = useState(false)
  const [deleting, setDeleting] = useState(false)

  const titleOf = (target: BotChat) => {
    const summary = target.sessionId ? chatSummaries[target.sessionId] : undefined
    return target.title || (summary ? sessionTitle(summary) : t('chats.untitled'))
  }

  // 当打开新的重命名目标时同步初始标题，避免使用额外 effect。
  const renameId = renameTarget?.id ?? null
  if (renameId !== trackedRenameId) {
    setTrackedRenameId(renameId)
    if (renameTarget) setDraft(titleOf(renameTarget))
  }

  const submitRename = async () => {
    if (!renameTarget || renaming) return
    const nextTitle = draft.trim()
    if (!nextTitle) return
    setRenaming(true)
    try {
      await renameChat(bot.id, renameTarget.id, nextTitle)
      onCloseRename()
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setRenaming(false)
    }
  }

  const confirmDelete = async () => {
    if (!deleteTarget || deleting) return
    const target = deleteTarget
    const wasDefault = !target.archived && isBotDefaultChat(bot, target)
    const title = titleOf(target)
    setDeleting(true)
    try {
      const updated = await deleteChat(bot.id, target.id)
      onCloseDelete()
      const nextDefault = wasDefault ? botDefaultChat(updated) : null
      const message =
        wasDefault && nextDefault && nextDefault.sessionId !== null
          ? t('chats.deletedDefaultToast', { title, next: titleOf(nextDefault) })
          : t('chats.deletedToast', { title })
      toast(message)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setDeleting(false)
    }
  }

  return (
    <>
      <Dialog
        open={renameTarget !== null}
        onOpenChange={(open) => {
          if (!open && !renaming) onCloseRename()
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('chats.renameTitle')}</DialogTitle>
          </DialogHeader>
          <form
            className="flex flex-col gap-3"
            onSubmit={(event) => {
              event.preventDefault()
              void submitRename()
            }}
          >
            <Input
              autoFocus
              value={draft}
              placeholder={t('chats.renamePlaceholder')}
              maxLength={120}
              disabled={renaming}
              onChange={(event) => setDraft(event.target.value)}
            />
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                size="dialog"
                disabled={renaming}
                onClick={onCloseRename}
              >
                {t('chats.cancel')}
              </Button>
              <Button type="submit" size="dialog" disabled={renaming || draft.trim().length === 0}>
                {t('chats.renameSave')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !deleting) onCloseDelete()
        }}
      >
        <AlertDialogContent className={CONFIRM}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {deleteTarget ? t('chats.deleteTitle', { title: titleOf(deleteTarget) }) : ''}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('chats.deleteBody', { name: bot.name })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>{t('chats.cancel')}</AlertDialogCancel>
            {deleteTarget && !deleteTarget.archived && (
              <Button
                type="button"
                variant="outline"
                size="dialog"
                disabled={deleting}
                onClick={() => {
                  const target = deleteTarget
                  onCloseDelete()
                  void onArchive(target)
                }}
              >
                {t('chats.deleteInsteadArchive')}
              </Button>
            )}
            <AlertDialogAction
              variant="destructive"
              disabled={deleting}
              onClick={(event) => {
                event.preventDefault()
                void confirmDelete()
              }}
            >
              {t('chats.deleteConfirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
