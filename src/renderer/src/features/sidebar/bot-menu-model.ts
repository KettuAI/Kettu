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
  | 'openPage'
  | 'newChat'
  | 'pin'
  | 'edit'
  | 'group'
  | 'toggleChats'
  | 'sortChats'
  | 'showInFileManager'
  | 'export'
  | 'togglePause'
  | 'delete'

/** 决定侧边栏 Bot 菜单展示哪些分组与禁用状态的上下文。 */
export interface BotMenuContext {
  /** 是否有可展开的内容：多条开放对话，或进行中的工作会话。 */
  expandable: boolean
  /** The user dragged the Bot's chats into an order of their own. */
  ordered: boolean
  /** 当前客户端是否能直接在系统文件管理器中打开该 Bot 的本地工作区。 */
  revealable: boolean
  /** 该 Bot 所属电脑是否离线。 */
  away: boolean
  /** The Bot stands for an account elsewhere, so it has no files here to show or export. */
  external?: boolean
  /** Its service lets no other program start a conversation. */
  noNewChat?: boolean
}

/**
 * A Bot row's menu in groups: open, start, edit and file, its files, then pause and delete. Expand
 * conversations shows only when the row opens, sorting them by activity only once they were moved,
 * Show workspace only where it can be revealed.
 */
export function botMenuGroups(ctx: BotMenuContext): BotMenuItem[][] {
  return [
    [
      'openPage',
      ...(ctx.noNewChat ? [] : (['newChat'] as const)),
      'pin',
      'edit',
      'group',
      ...(ctx.expandable ? (['toggleChats'] as const) : []),
      ...(ctx.ordered ? (['sortChats'] as const) : []),
    ],
    ...(ctx.external
      ? []
      : [[...(ctx.revealable ? (['showInFileManager'] as const) : []), 'export' as const]]),
    ['togglePause', 'delete'],
  ]
}

/**
 * Whether a Bot menu item is disabled: while its computer is offline only opening its
 * page, Edit and how its chats are listed stay available.
 */
export function isBotMenuItemDisabled(
  item: BotMenuItem,
  ctx: Pick<BotMenuContext, 'away'>,
): boolean {
  switch (item) {
    case 'newChat':
    case 'pin':
    case 'group':
    case 'showInFileManager':
    case 'export':
    case 'togglePause':
    case 'delete':
      return ctx.away
    case 'openPage':
    case 'edit':
    case 'toggleChats':
    case 'sortChats':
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
  /** A conversation of an external Bot, which is only put away here; the main one stays. */
  external?: 'main' | 'other'
}

/**
 * 生成侧边栏 Bot 子对话行的菜单分组，与工作台对话条右键菜单保持一致。
 */
export function botSubChatMenuGroups(ctx: BotSubChatMenuContext): BotSubChatMenuItem[][] {
  if (ctx.isEmpty) return [['closeEmpty']]
  if (ctx.external) return ctx.external === 'main' ? [] : [['archive']]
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
