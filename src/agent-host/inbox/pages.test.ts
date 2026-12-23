import { describe, expect, it } from 'vitest'
import { AGENT_INBOX_LIMITS, type AgentInboxItem } from '@shared/agent-inbox'
import { HostError } from '../errors'
import { fitItems, pageOfItems } from './pages'

function item(id: string, at: number, changes: Partial<AgentInboxItem> = {}): AgentInboxItem {
  return {
    id,
    sessionId: 's1',
    kind: 'hand_off',
    renderKind: 'question',
    title: id,
    taskTitle: 'T',
    createdAt: at,
    updatedAt: at,
    unread: true,
    status: 'open',
    ...changes,
  }
}

const finished = (id: string, at: number) =>
  item(id, 1, { status: 'done', done: { answer: 'archive', at } })
const ids = (items: readonly AgentInboxItem[]) => items.map((entry) => entry.id)

describe('pageOfItems', () => {
  it('goes on after the last item although others came, went or were read meanwhile', () => {
    const first = pageOfItems([item('a', 5), item('b', 5), item('c', 4), item('d', 3)], 2)
    expect(ids(first.items)).toEqual(['b', 'a'])
    // `a` is gone, `new` came first, and reading `c` changed when it was last updated.
    const now = [
      item('new', 9),
      item('b', 5),
      item('c', 4, { updatedAt: 99, unread: false }),
      item('d', 3),
      finished('z', 50),
    ]
    const second = pageOfItems(now, 2, first.nextCursor)
    expect(ids(second.items)).toEqual(['c', 'd'])
    const third = pageOfItems(now, 2, second.nextCursor)
    expect(ids(third.items)).toEqual(['z'])
    expect(third.nextCursor).toBeUndefined()
  })

  it('ends a page early when its items are large, and still moves on past one that is too large', () => {
    const large = 'x'.repeat(AGENT_INBOX_LIMITS.maxPageBytes)
    const items = [item('a', 3), item('b', 2, { context: large }), item('c', 1)]
    const read: string[][] = []
    let cursor: string | undefined
    do {
      const page = pageOfItems(items, 10, cursor)
      read.push(ids(page.items))
      cursor = page.nextCursor
    } while (cursor !== undefined)
    expect(read).toEqual([['a'], ['b'], ['c']])
  })

  it('refuses a cursor it did not write', () => {
    for (const cursor of ['', 'open', 'open:x:a', 'later:1:a', 'open:1:']) {
      expect(() => pageOfItems([item('a', 1)], 1, cursor)).toThrow(HostError)
    }
  })

  it('counts bytes, not characters, against the limit', () => {
    const wide = [item('a', 2, { title: '\u6536'.repeat(100) }), item('b', 1)]
    expect(ids(fitItems(wide, 450))).toEqual(['a'])
    expect(ids(fitItems(wide, 10_000))).toEqual(['a', 'b'])
  })
})
