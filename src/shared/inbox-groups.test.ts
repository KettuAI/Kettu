import { describe, expect, it } from 'vitest'
import type { AgentInboxItem } from './agent-inbox'
import {
  isSnoozedInboxItem,
  isTodoInboxItem,
  partitionInboxSenders,
  resolveSenderDisplayState,
  visualKindOfInboxItem,
} from './inbox-groups'

function makeItem(overrides: Partial<AgentInboxItem> = {}): AgentInboxItem {
  return {
    id: overrides.id ?? 'ibx-1',
    sessionId: overrides.sessionId ?? 's1',
    kind: overrides.kind ?? 'report',
    renderKind: overrides.renderKind ?? 'report',
    title: overrides.title ?? 'Title',
    taskTitle: overrides.taskTitle ?? 'Task',
    createdAt: overrides.createdAt ?? 1_000,
    updatedAt: overrides.updatedAt ?? 1_000,
    unread: overrides.unread ?? false,
    status: overrides.status ?? 'open',
    ...overrides,
  }
}

describe('inbox-groups', () => {
  const now = 10_000

  it('classifies todo, snoozed, and visual kinds accurately', () => {
    const hand = makeItem({ kind: 'hand_off' })
    const fail = makeItem({ kind: 'failed' })
    const multi = makeItem({
      kind: 'report',
      items: [{ id: 'a', title: 'Q1', choices: [{ id: 'y', title: 'Yes' }] }],
    })
    const snoozed = makeItem({ kind: 'hand_off', laterAt: now + 60_000 })
    const dueLater = makeItem({ kind: 'hand_off', laterAt: now - 1 })
    const doneHand = makeItem({ kind: 'hand_off', status: 'done' })
    const chosen = makeItem({ kind: 'default_chosen' })
    const report = makeItem({ kind: 'report' })

    expect(isTodoInboxItem(hand, now)).toBe(true)
    expect(isTodoInboxItem(fail, now)).toBe(true)
    expect(isTodoInboxItem(multi, now)).toBe(true)
    expect(isTodoInboxItem(snoozed, now)).toBe(false)
    expect(isSnoozedInboxItem(snoozed, now)).toBe(true)
    expect(isTodoInboxItem(dueLater, now)).toBe(true)
    expect(isTodoInboxItem(doneHand, now)).toBe(false)
    expect(isTodoInboxItem(chosen, now)).toBe(false)
    expect(isTodoInboxItem(report, now)).toBe(false)

    expect(visualKindOfInboxItem(multi, 'session', false)).toBe('items')
    expect(visualKindOfInboxItem(fail, 'routine', false)).toBe('fail')
    expect(visualKindOfInboxItem(hand, 'routine', false)).toBe('hand')
    expect(visualKindOfInboxItem(chosen, 'session', false)).toBe('chosen')
    expect(visualKindOfInboxItem(report, 'session', false)).toBe('report')
    expect(visualKindOfInboxItem(report, 'bot', false)).toBe('bot')
    expect(visualKindOfInboxItem(null, 'session', true)).toBe('reminder')
  })

  it('keeps a sender in todo with its newest unhandled item, advancing to the next unhandled item after completion', () => {
    const olderTodo = makeItem({
      id: 'todo-1',
      kind: 'hand_off',
      title: 'Rotate token',
      createdAt: 2_000,
    })
    const newerTodo = makeItem({
      id: 'todo-2',
      kind: 'failed',
      title: 'Login expired',
      createdAt: 4_000,
    })
    const newestReport = makeItem({
      id: 'rep-3',
      kind: 'report',
      title: 'Weekly digest',
      createdAt: 5_000,
      unread: true,
    })

    // Unhandled todo beats a newer report and features the newest unhandled todo.
    const first = resolveSenderDisplayState({
      senderKind: 'routine',
      items: [newestReport, newerTodo, olderTodo],
      hasDueReminder: false,
      dueReminderAt: 0,
      hasPendingDelivery: false,
      isMuted: false,
      botUnread: false,
      now,
    })
    expect(first.baseGroup).toBe('todo')
    expect(first.primary?.id).toBe('todo-2')
    expect(first.activeTodos.map((i) => i.id)).toEqual(['todo-2', 'todo-1'])
    expect(first.earlier.map((i) => i.id)).toEqual(['rep-3', 'todo-1'])

    // Once todo-2 is marked done, the sender stays in todo and surfaces todo-1 next.
    const second = resolveSenderDisplayState({
      senderKind: 'routine',
      items: [newestReport, { ...newerTodo, status: 'done' }, olderTodo],
      hasDueReminder: false,
      dueReminderAt: 0,
      hasPendingDelivery: false,
      isMuted: false,
      botUnread: false,
      now,
    })
    expect(second.baseGroup).toBe('todo')
    expect(second.primary?.id).toBe('todo-1')
    expect(second.activeTodos.map((i) => i.id)).toEqual(['todo-1'])

    // Once both todos are done, the unread report moves the sender to news.
    const third = resolveSenderDisplayState({
      senderKind: 'routine',
      items: [newestReport, { ...newerTodo, status: 'done' }, { ...olderTodo, status: 'done' }],
      hasDueReminder: false,
      dueReminderAt: 0,
      hasPendingDelivery: false,
      isMuted: false,
      botUnread: false,
      now,
    })
    expect(third.baseGroup).toBe('news')
    expect(third.primary?.id).toBe('rep-3')
  })

  it('assigns snoozed items to later, settled todos to seen with isSettledTodo, and partitions with heldNewsKey & seenCollapsed', () => {
    const snoozed = resolveSenderDisplayState({
      senderKind: 'routine',
      items: [makeItem({ id: 'snoozed-1', kind: 'hand_off', laterAt: now + 3_600_000 })],
      hasDueReminder: false,
      dueReminderAt: 0,
      hasPendingDelivery: false,
      isMuted: false,
      botUnread: false,
      now,
    })
    expect(snoozed.baseGroup).toBe('later')
    expect(snoozed.laterAt).toBe(now + 3_600_000)

    const settled = resolveSenderDisplayState({
      senderKind: 'routine',
      items: [makeItem({ id: 'done-1', kind: 'hand_off', status: 'done', unread: false })],
      hasDueReminder: false,
      dueReminderAt: 0,
      hasPendingDelivery: false,
      isMuted: false,
      botUnread: false,
      now,
    })
    expect(settled.baseGroup).toBe('seen')
    expect(settled.isSettledTodo).toBe(true)

    const rows = [
      { key: 'seen-held', baseGroup: 'seen' as const, latestAt: 500, laterAt: null },
      { key: 'seen-old', baseGroup: 'seen' as const, latestAt: 300, laterAt: null },
      { key: 'news-1', baseGroup: 'news' as const, latestAt: 400, laterAt: null },
      { key: 'later-late', baseGroup: 'later' as const, latestAt: 100, laterAt: now + 7_200_000 },
      { key: 'later-soon', baseGroup: 'later' as const, latestAt: 100, laterAt: now + 1_800_000 },
      { key: 'todo-1', baseGroup: 'todo' as const, latestAt: 200, laterAt: null },
    ]

    // Currently viewed news item marked read (`baseGroup: 'seen'`) stays in `news` while held.
    const withHold = partitionInboxSenders(rows, {
      heldNewsKey: 'seen-held',
      seenCollapsed: false,
    })
    expect(withHold.todo.map((r) => r.key)).toEqual(['todo-1'])
    expect(withHold.news.map((r) => r.key)).toEqual(['seen-held', 'news-1'])
    expect(withHold.later.map((r) => r.key)).toEqual(['later-soon', 'later-late'])
    expect(withHold.seen.map((r) => r.key)).toEqual(['seen-old'])
    expect(withHold.ordered.map((r) => r.key)).toEqual([
      'todo-1',
      'seen-held',
      'news-1',
      'later-soon',
      'later-late',
      'seen-old',
    ])

    // Leaving clears hold and collapsing seen omits seen rows from `ordered`.
    const collapsed = partitionInboxSenders(rows, {
      heldNewsKey: null,
      seenCollapsed: true,
    })
    expect(collapsed.news.map((r) => r.key)).toEqual(['news-1'])
    expect(collapsed.seen.map((r) => r.key)).toEqual(['seen-held', 'seen-old'])
    expect(collapsed.ordered.map((r) => r.key)).toEqual([
      'todo-1',
      'news-1',
      'later-soon',
      'later-late',
    ])
  })
})
