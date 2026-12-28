// Pure grouping and featured-item selection rules for Inbox v2:
// - Four groups: todo (hand_off, failed, multi-item, due reminder, pending Bot delivery),
//   news (unread non-todo, plus the currently viewed message while the user stays on it),
//   later (snoozed items), and seen (everything else).
// - When a sender has multiple unhandled items, its row stays in `todo` showing the newest
//   unhandled one; finishing it naturally surfaces the next unhandled one from the same sender.

import {
  isAgentInboxActionRequired,
  type AgentInboxItem,
  type AgentInboxSenderKind,
} from './agent-inbox'
import { isAgentInboxDeferred } from './home-inbox'

export type InboxGroupId = 'todo' | 'news' | 'later' | 'seen'

export type InboxVisualKind = 'items' | 'fail' | 'hand' | 'chosen' | 'report' | 'bot' | 'reminder'

export interface SenderDisplayInput {
  senderKind: AgentInboxSenderKind
  /** All visible items for this sender, sorted newest `createdAt` first. */
  items: readonly AgentInboxItem[]
  hasDueReminder: boolean
  dueReminderAt: number
  hasPendingDelivery: boolean
  isMuted: boolean
  botUnread: boolean
  now: number
}

export interface SenderDisplayState {
  /** Base group before applying the currently-viewed `news` hold. */
  baseGroup: InboxGroupId
  /** Featured message shown on the row and in the reading view. */
  primary: AgentInboxItem | null
  /** Remaining messages from this sender (excluding `primary`), newest first. */
  earlier: AgentInboxItem[]
  /** Unhandled non-snoozed todo items for this sender, newest first. */
  activeTodos: AgentInboxItem[]
  /** Snoozed open items for this sender, earliest `laterAt` first. */
  snoozed: AgentInboxItem[]
  /** Earliest active snooze timestamp when in `later`, else null. */
  laterAt: number | null
  /** Whether the sender has any active unhandled todo (drives `todo` group and badge). */
  hasTodo: boolean
  /** Whether the sender has unread non-muted news. */
  isUnread: boolean
  /** Visual row icon kind. */
  visualKind: InboxVisualKind
  /** True when the row represents a completed todo now sitting in `seen`. */
  isSettledTodo: boolean
}

export function isTodoInboxItem(
  item: Pick<AgentInboxItem, 'status' | 'kind' | 'items' | 'laterAt'>,
  now: number,
): boolean {
  return isAgentInboxActionRequired(item) && !isAgentInboxDeferred(item, now)
}

export function isSnoozedInboxItem(
  item: Pick<AgentInboxItem, 'status' | 'laterAt'>,
  now: number,
): boolean {
  return item.status === 'open' && isAgentInboxDeferred(item, now)
}

export function visualKindOfInboxItem(
  item: Pick<AgentInboxItem, 'kind' | 'items'> | null,
  senderKind: AgentInboxSenderKind,
  hasDueReminder: boolean,
): InboxVisualKind {
  if (senderKind === 'bot') return 'bot'
  if (item) {
    if (item.items && item.items.length > 0) return 'items'
    if (item.kind === 'failed') return 'fail'
    if (item.kind === 'hand_off') return 'hand'
    if (item.kind === 'default_chosen') return 'chosen'
    return 'report'
  }
  return hasDueReminder ? 'reminder' : 'report'
}

/**
 * Resolves the featured item, remaining earlier items, visual kind, and base group for one sender.
 * When a sender has unhandled todo items, the newest unhandled item always leads so handling one
 * advances directly to the next unhandled item from the same sender.
 */
export function resolveSenderDisplayState(input: SenderDisplayInput): SenderDisplayState {
  const {
    senderKind,
    items,
    hasDueReminder,
    dueReminderAt,
    hasPendingDelivery,
    isMuted,
    botUnread,
    now,
  } = input

  const activeTodos = items.filter((item) => isTodoInboxItem(item, now))
  const snoozed = items
    .filter((item) => isSnoozedInboxItem(item, now))
    .sort((a, b) => (a.laterAt ?? 0) - (b.laterAt ?? 0) || b.createdAt - a.createdAt)
  const nonSnoozedUnread = items.filter((item) => item.unread && !isSnoozedInboxItem(item, now))

  const hasTodo = activeTodos.length > 0 || hasDueReminder || hasPendingDelivery
  const isUnread = !isMuted && (nonSnoozedUnread.length > 0 || (senderKind === 'bot' && botUnread))

  let baseGroup: InboxGroupId
  let primary: AgentInboxItem | null
  if (hasTodo) {
    baseGroup = 'todo'
    primary = activeTodos[0] ?? items[0] ?? null
  } else if (isUnread) {
    baseGroup = 'news'
    primary = nonSnoozedUnread[0] ?? items[0] ?? null
  } else if (snoozed.length > 0) {
    baseGroup = 'later'
    primary = snoozed[0]!
  } else {
    baseGroup = 'seen'
    primary = items[0] ?? null
  }

  const earlier = primary ? items.filter((item) => item.id !== primary.id) : [...items]

  const laterAt = baseGroup === 'later' ? (snoozed[0]?.laterAt ?? null) : null
  const reminderLeads =
    hasDueReminder &&
    activeTodos.length === 0 &&
    (primary === null || primary.status === 'done' || dueReminderAt > primary.createdAt)

  const visualKind = reminderLeads
    ? senderKind === 'bot'
      ? 'bot'
      : 'reminder'
    : visualKindOfInboxItem(primary, senderKind, hasDueReminder)

  const isSettledTodo =
    baseGroup === 'seen' &&
    primary !== null &&
    primary.status === 'done' &&
    (primary.kind === 'hand_off' ||
      primary.kind === 'failed' ||
      Boolean(primary.items && primary.items.length > 0))

  return {
    baseGroup,
    primary,
    earlier,
    activeTodos,
    snoozed,
    laterAt,
    hasTodo,
    isUnread,
    visualKind,
    isSettledTodo,
  }
}

export interface GroupableSender {
  key: string
  baseGroup: InboxGroupId
  latestAt: number
  laterAt: number | null
}

export interface GroupedInboxSenders<T extends GroupableSender> {
  todo: T[]
  news: T[]
  later: T[]
  seen: T[]
  /** Flat display order matching the four groups top to bottom (omitting collapsed `seen` if requested). */
  ordered: T[]
}

/**
 * Splits senders into the four Inbox groups.
 * A sender whose key is in `heldNewsKey` (currently open after being clicked in `news`) stays in
 * `news` until the user navigates away, preventing the clicked row from jumping out from under them.
 */
export function partitionInboxSenders<T extends GroupableSender>(
  senders: readonly T[],
  options: { heldNewsKey?: string | null; seenCollapsed?: boolean } = {},
): GroupedInboxSenders<T> {
  const { heldNewsKey = null, seenCollapsed = false } = options
  const todo: T[] = []
  const news: T[] = []
  const later: T[] = []
  const seen: T[] = []

  for (const sender of senders) {
    let group = sender.baseGroup
    if (group === 'seen' && heldNewsKey !== null && sender.key === heldNewsKey) {
      group = 'news'
    }
    if (group === 'todo') todo.push(sender)
    else if (group === 'news') news.push(sender)
    else if (group === 'later') later.push(sender)
    else seen.push(sender)
  }

  const byNewest = (a: T, b: T) => b.latestAt - a.latestAt || a.key.localeCompare(b.key)
  todo.sort(byNewest)
  news.sort(byNewest)
  later.sort((a, b) => (a.laterAt ?? 0) - (b.laterAt ?? 0) || byNewest(a, b))
  seen.sort(byNewest)

  const ordered = seenCollapsed
    ? [...todo, ...news, ...later]
    : [...todo, ...news, ...later, ...seen]
  return { todo, news, later, seen, ordered }
}
