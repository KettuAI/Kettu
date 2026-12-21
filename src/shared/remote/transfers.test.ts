import { describe, expect, it } from 'vitest'
import {
  MAX_TRANSFER_ITEMS,
  pruneTransferItems,
  upsertTransferItem,
  type RemoteTransferItem,
  type RemoteTransferState,
} from './transfers'

function makeTransfer(
  id: string,
  state: RemoteTransferState = 'running',
  overrides: Partial<RemoteTransferItem> = {},
): RemoteTransferItem {
  return {
    id,
    hostId: 'host-1',
    direction: 'upload',
    kind: 'file',
    name: `${id}.bin`,
    bytesDone: state === 'done' ? 1024 : 0,
    bytesTotal: 1024,
    state,
    startedAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  }
}

describe('remote transfer list pruning and retention (#7224)', () => {
  it('retains all 21+ running transfers instead of evicting the oldest active task', () => {
    let items: RemoteTransferItem[] = []
    const first = makeTransfer('tx-large-1', 'running', { bytesDone: 0, bytesTotal: null })
    items = upsertTransferItem(items, first).items

    for (let i = 2; i <= MAX_TRANSFER_ITEMS + 1; i++) {
      const next = upsertTransferItem(items, makeTransfer(`tx-small-${i}`, 'running'))
      expect(next.isNew).toBe(true)
      items = next.items
    }

    expect(items).toHaveLength(MAX_TRANSFER_ITEMS + 1)
    expect(items.filter((item) => item.state === 'running')).toHaveLength(MAX_TRANSFER_ITEMS + 1)
    expect(items.at(-1)?.id).toBe('tx-large-1')
    expect(items[0]?.id).toBe(`tx-small-${MAX_TRANSFER_ITEMS + 1}`)

    // Even when all 20 newer tasks complete, the older silent running task remains intact.
    for (let i = 2; i <= MAX_TRANSFER_ITEMS + 1; i++) {
      const updated = upsertTransferItem(items, makeTransfer(`tx-small-${i}`, 'done'))
      expect(updated.isNew).toBe(false)
      items = updated.items
    }

    expect(items).toHaveLength(MAX_TRANSFER_ITEMS)
    expect(items.some((item) => item.id === 'tx-large-1' && item.state === 'running')).toBe(true)
    expect(items.filter((item) => item.state === 'running').map((item) => item.id)).toEqual([
      'tx-large-1',
    ])
  })

  it('evicts the oldest completed/error/cancelled entries before any running entry', () => {
    let items: RemoteTransferItem[] = [makeTransfer('tx-old-running', 'running')]
    const finishedStates: RemoteTransferState[] = ['done', 'error', 'cancelled']
    for (let i = 1; i < MAX_TRANSFER_ITEMS; i++) {
      items = upsertTransferItem(
        items,
        makeTransfer(`tx-finished-${i}`, finishedStates[(i - 1) % finishedStates.length]!),
      ).items
    }
    expect(items).toHaveLength(MAX_TRANSFER_ITEMS)

    // Adding a 21st transfer evicts the oldest finished item (tx-finished-1), not tx-old-running.
    items = upsertTransferItem(items, makeTransfer('tx-new-running', 'running')).items
    expect(items).toHaveLength(MAX_TRANSFER_ITEMS)
    expect(items.map((item) => item.id)).toContain('tx-old-running')
    expect(items.map((item) => item.id)).toContain('tx-new-running')
    expect(items.map((item) => item.id)).not.toContain('tx-finished-1')
    expect(items.at(-1)?.id).toBe('tx-old-running')
    expect(items[0]?.id).toBe('tx-new-running')

    // Adding another finished item evicts tx-finished-2 and keeps both running entries.
    items = upsertTransferItem(items, makeTransfer('tx-finished-20', 'done')).items
    expect(items).toHaveLength(MAX_TRANSFER_ITEMS)
    expect(items.map((item) => item.id)).toContain('tx-old-running')
    expect(items.map((item) => item.id)).toContain('tx-new-running')
    expect(items.map((item) => item.id)).not.toContain('tx-finished-2')
  })

  it('caps finished history at MAX_TRANSFER_ITEMS once a large burst of running transfers completes', () => {
    let items: RemoteTransferItem[] = []
    for (let i = 1; i <= 25; i++) {
      items = upsertTransferItem(items, makeTransfer(`tx-${i}`, 'running')).items
    }
    expect(items).toHaveLength(25)

    // Complete all 25 transfers: history trims cleanly back down to MAX_TRANSFER_ITEMS.
    for (let i = 1; i <= 25; i++) {
      items = upsertTransferItem(items, makeTransfer(`tx-${i}`, 'done')).items
    }
    expect(items).toHaveLength(MAX_TRANSFER_ITEMS)
    expect(items.every((item) => item.state === 'done')).toBe(true)
    expect(items[0]?.id).toBe('tx-25')
    expect(items.at(-1)?.id).toBe('tx-6')
  })

  it('preserves relative ordering when pruning mixed lists directly', () => {
    const input = [
      makeTransfer('r-new', 'running'),
      makeTransfer('d-2', 'done'),
      makeTransfer('r-mid', 'running'),
      makeTransfer('e-1', 'error'),
      makeTransfer('r-old', 'running'),
    ]
    const pruned = pruneTransferItems(input, 4)
    expect(pruned.map((item) => item.id)).toEqual(['r-new', 'd-2', 'r-mid', 'r-old'])
  })
})
