// Pure menu model for a Bot's open conversations in the sidebar, kept aligned with the Bot
// workbench top chat strip menu.

/** Menu item identifiers for a Bot's sidebar sub-chat row. */
export type BotSubChatMenuItem =
  'closeEmpty' | 'rename' | 'setDefault' | 'copySessionId' | 'archive' | 'delete'

/** Context deciding which groups and disabled states a Bot sub-chat menu shows. */
export interface BotSubChatMenuContext {
  /** Whether no first message has been sent yet (empty chats only offer closing). */
  isEmpty: boolean
  /** Whether the chat can be promoted to the Bot's main conversation. */
  canSetDefault: boolean
  /** Whether an empty chat may be dismissed (true when another open chat exists). */
  canDismiss: boolean
  /** Whether the Bot's home host is currently offline. */
  away: boolean
  /** A conversation of an external Bot, which is only put away here; the main one stays. */
  external?: 'main' | 'other'
}

/**
 * Returns grouped menu items for a Bot sub-chat row. Empty chats omit `copySessionId` because no
 * backing session exists yet; started chats place `copySessionId` between rename/setDefault and
 * archive/delete, matching ordinary session menus.
 */
export function botSubChatMenuGroups(ctx: BotSubChatMenuContext): BotSubChatMenuItem[][] {
  if (ctx.isEmpty) return [['closeEmpty']]
  if (ctx.external) {
    return ctx.external === 'main' ? [['copySessionId']] : [['copySessionId'], ['archive']]
  }
  return [
    ['rename', ...(ctx.canSetDefault ? (['setDefault'] as const) : [])],
    ['copySessionId'],
    ['archive', 'delete'],
  ]
}

/** Whether a single Bot sub-chat menu item is disabled. */
export function isBotSubChatMenuItemDisabled(
  item: BotSubChatMenuItem,
  ctx: Pick<BotSubChatMenuContext, 'away' | 'canDismiss'>,
): boolean {
  // Copying a local session ID needs no host round-trip and stays available while offline.
  if (item === 'copySessionId') return false
  if (ctx.away) return true
  if (item === 'closeEmpty') return !ctx.canDismiss
  return false
}
