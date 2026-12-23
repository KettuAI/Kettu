import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { closeBotMemoryDoc, setBotRecord } from '@renderer/stores/bot-panel'
import { useBotsStore } from '@renderer/stores/bots'
import { guardNavigation } from '@renderer/stores/unsaved-guard'
import { openBot } from '@renderer/stores/view'

/** 从侧边栏为指定 Bot 创建新对话并直接切入该对话。 */
export function startNewBotChat(botId: string): void {
  guardNavigation(['settings', 'main'], () => {
    closeBotMemoryDoc()
    setBotRecord(botId, false)
    openBot(botId)
    void useBotsStore
      .getState()
      .newChat(botId)
      .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
  })
}

/** 侧边栏 Bot 行的菜单项标识。 */
export type BotMenuItem =
  | 'newChat'
  | 'edit'
  | 'group'
  | 'toggleChats'
  | 'showInFileManager'
  | 'export'
  | 'togglePause'
  | 'delete'

/** 决定侧边栏 Bot 菜单展示哪些分组与禁用状态的上下文。 */
export interface BotMenuContext {
  /** 是否存在多条开放对话（仅多对话时展示展开/收起入口）。 */
  hasMultipleChats: boolean
  /** 当前客户端是否能直接在系统文件管理器中打开该 Bot 的本地工作区。 */
  revealable: boolean
  /** 该 Bot 所属电脑是否离线。 */
  away: boolean
}

/**
 * A Bot row's menu in groups: start, edit and file, its files, then pause and delete. Expand
 * conversations shows only with several chats, Show workspace only where it can be revealed.
 */
export function botMenuGroups(ctx: BotMenuContext): BotMenuItem[][] {
  return [
    ['newChat', 'edit', 'group', ...(ctx.hasMultipleChats ? (['toggleChats'] as const) : [])],
    [...(ctx.revealable ? (['showInFileManager'] as const) : []), 'export'],
    ['togglePause', 'delete'],
  ]
}

/**
 * Whether a Bot menu item is disabled: while its computer is offline only Edit and showing its
 * chats stay available.
 */
export function isBotMenuItemDisabled(
  item: BotMenuItem,
  ctx: Pick<BotMenuContext, 'away'>,
): boolean {
  switch (item) {
    case 'newChat':
    case 'group':
    case 'showInFileManager':
    case 'export':
    case 'togglePause':
    case 'delete':
      return ctx.away
    case 'edit':
    case 'toggleChats':
      return false
  }
}

/** 侧边栏 Bot 展开子对话行的菜单项标识。 */
export type BotSubChatMenuItem = 'closeEmpty' | 'rename' | 'setDefault' | 'archive' | 'delete'

/** 决定侧边栏 Bot 子对话菜单项与禁用状态的上下文。 */
export interface BotSubChatMenuContext {
  /** 该对话是否尚未发送过消息（空对话仅提供关闭）。 */
  isEmpty: boolean
  /** 该对话是否满足设为默认对话的条件（非当前默认且属于可接默认对话的普通对话）。 */
  canSetDefault: boolean
  /** 空对话是否允许关闭（多对话时可关闭，仅剩唯一空对话时不可关闭）。 */
  canDismiss: boolean
  /** 所属主机是否离线。 */
  away: boolean
}

/**
 * 生成侧边栏 Bot 子对话行的菜单分组，与工作台对话条右键菜单保持一致。
 */
export function botSubChatMenuGroups(ctx: BotSubChatMenuContext): BotSubChatMenuItem[][] {
  if (ctx.isEmpty) return [['closeEmpty']]
  return [
    ['rename', ...(ctx.canSetDefault ? (['setDefault'] as const) : [])],
    ['archive', 'delete'],
  ]
}

/** 判断侧边栏 Bot 子对话菜单单项是否置灰禁用。 */
export function isBotSubChatMenuItemDisabled(
  item: BotSubChatMenuItem,
  ctx: Pick<BotSubChatMenuContext, 'away' | 'canDismiss'>,
): boolean {
  if (ctx.away) return true
  if (item === 'closeEmpty') return !ctx.canDismiss
  return false
}
