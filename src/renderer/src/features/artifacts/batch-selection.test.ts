import { describe, expect, it, vi } from 'vitest'
import enArtifacts from '@shared/locales/en/artifacts.json'
import zhArtifacts from '@shared/locales/zh-CN/artifacts.json'
import {
  groupSelectionState,
  invertSelectionInView,
  pruneArtifactSelection,
  runBatchArtifactOp,
  selectAllInView,
  toggleArtifactSelection,
  toggleGroupSelection,
} from './batch-selection'

describe('artifact multi-select helpers', () => {
  const ordered = ['art_1', 'art_2', 'art_3', 'art_4', 'art_5']

  it('toggles single items and tracks anchor id', () => {
    const first = toggleArtifactSelection(new Set(), ordered, 'art_2', null, false)
    expect([...first.selected]).toEqual(['art_2'])
    expect(first.anchorId).toBe('art_2')

    const second = toggleArtifactSelection(first.selected, ordered, 'art_4', first.anchorId, false)
    expect([...second.selected]).toEqual(['art_2', 'art_4'])
    expect(second.anchorId).toBe('art_4')

    const deselected = toggleArtifactSelection(
      second.selected,
      ordered,
      'art_2',
      second.anchorId,
      false,
    )
    expect([...deselected.selected]).toEqual(['art_4'])
    expect(deselected.anchorId).toBe('art_2')
  })

  it('selects and deselects contiguous ranges on Shift+click forward and backward', () => {
    const start = toggleArtifactSelection(new Set(), ordered, 'art_2', null, false)
    const forward = toggleArtifactSelection(start.selected, ordered, 'art_4', start.anchorId, true)
    expect([...forward.selected]).toEqual(['art_2', 'art_3', 'art_4'])
    expect(forward.anchorId).toBe('art_2')

    const backward = toggleArtifactSelection(new Set(['art_4']), ordered, 'art_2', 'art_4', true)
    expect([...backward.selected].sort()).toEqual(['art_2', 'art_3', 'art_4'])

    // Shift+clicking an already selected item deselects the whole range back to anchor.
    const deselectRange = toggleArtifactSelection(
      new Set(['art_1', 'art_2', 'art_3', 'art_4', 'art_5']),
      ordered,
      'art_4',
      'art_2',
      true,
    )
    expect([...deselectRange.selected]).toEqual(['art_1', 'art_5'])
  })

  it('falls back to single toggle on Shift+click when anchor is missing or filtered out', () => {
    const res = toggleArtifactSelection(new Set(['art_1']), ordered, 'art_3', 'art_hidden', true)
    expect([...res.selected]).toEqual(['art_1', 'art_3'])
    expect(res.anchorId).toBe('art_3')
  })

  it('computes group checkbox states and toggles whole groups without disturbing others', () => {
    const groupA = ['art_1', 'art_2', 'art_3']
    const groupB = ['art_4', 'art_5']

    expect(groupSelectionState(groupA, new Set())).toEqual({
      state: 'off',
      selectedCount: 0,
      total: 3,
    })

    // Partial selection shows mixed state.
    const partial = new Set(['art_2', 'art_5'])
    expect(groupSelectionState(groupA, partial)).toEqual({
      state: 'mixed',
      selectedCount: 1,
      total: 3,
    })

    // Toggling mixed group selects every item in that group while keeping groupB intact.
    const allA = toggleGroupSelection(partial, groupA)
    expect([...allA].sort()).toEqual(['art_1', 'art_2', 'art_3', 'art_5'])
    expect(groupSelectionState(groupA, allA)).toEqual({
      state: 'on',
      selectedCount: 3,
      total: 3,
    })
    expect(groupSelectionState(groupB, allA)).toEqual({
      state: 'mixed',
      selectedCount: 1,
      total: 2,
    })

    // Toggling a fully selected group clears only that group.
    const clearedA = toggleGroupSelection(allA, groupA)
    expect([...clearedA]).toEqual(['art_5'])
    expect(groupSelectionState(groupA, clearedA)).toEqual({
      state: 'off',
      selectedCount: 0,
      total: 3,
    })
  })

  it('selects all and inverts strictly within visible filtered ids', () => {
    const visible = ['art_2', 'art_4']
    expect([...selectAllInView(visible)]).toEqual(['art_2', 'art_4'])

    // Even if a stale hidden id were passed in, invert only outputs visible ids.
    const inverted = invertSelectionInView(visible, new Set(['art_1', 'art_2']))
    expect([...inverted]).toEqual(['art_4'])

    const invertedFull = invertSelectionInView(visible, new Set(['art_2', 'art_4']))
    expect([...invertedFull]).toEqual([])
  })

  it('prunes selected ids hidden by search or filters', () => {
    const selected = new Set(['art_1', 'art_2', 'art_5'])
    expect([...pruneArtifactSelection(selected, ['art_2', 'art_3'])]).toEqual(['art_2'])
    expect([...pruneArtifactSelection(selected, [])]).toEqual([])
  })
})

describe('runBatchArtifactOp', () => {
  it('runs sequentially, deduplicates ids, skips preflight-blocked items, and continues past errors', async () => {
    const order: string[] = []
    const items = [
      { id: 'art_1', hostOnline: true },
      { id: 'art_2', hostOnline: false },
      { id: 'art_1', hostOnline: true },
      { id: 'art_3', hostOnline: true },
      { id: 'art_4', hostOnline: true },
    ]

    const op = vi.fn(async (item: { id: string; hostOnline: boolean }) => {
      order.push(`start:${item.id}`)
      await Promise.resolve()
      if (item.id === 'art_3') throw new Error('read-only host')
      order.push(`end:${item.id}`)
    })

    const result = await runBatchArtifactOp(items, op, {
      preflight: (item) => (item.hostOnline ? null : 'Remote host is offline'),
    })

    expect(order).toEqual(['start:art_1', 'end:art_1', 'start:art_3', 'start:art_4', 'end:art_4'])
    expect(result).toEqual({
      succeededIds: ['art_1', 'art_4'],
      failedIds: ['art_2', 'art_3'],
      firstError: 'Remote host is offline',
    })
  })

  it('returns empty results for an empty batch', async () => {
    const op = vi.fn(async () => {})
    const result = await runBatchArtifactOp([], op)
    expect(op).not.toHaveBeenCalled()
    expect(result).toEqual({ succeededIds: [], failedIds: [], firstError: null })
  })
})

describe('artifacts locale parity for batch and multi-select copy', () => {
  function flattenBaseKeys(obj: Record<string, unknown>, prefix = ''): string[] {
    const keys = new Set<string>()
    for (const [key, value] of Object.entries(obj)) {
      const full = prefix ? `${prefix}.${key}` : key
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        for (const nested of flattenBaseKeys(value as Record<string, unknown>, full)) {
          keys.add(nested)
        }
      } else {
        keys.add(full.replace(/_(zero|one|two|few|many|other)$/, ''))
      }
    }
    return [...keys].sort()
  }

  it('keeps en and zh-CN artifacts base keys synchronized', () => {
    expect(flattenBaseKeys(zhArtifacts)).toEqual(flattenBaseKeys(enArtifacts))
  })
})
