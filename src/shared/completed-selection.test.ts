import { describe, expect, it } from 'vitest'
import {
  activityVisibleOrder,
  completedKey,
  invertCompleted,
  NO_COMPLETED_SELECTION,
  pickCompletedRange,
  splitCompletedKeys,
  syncCompletedOrder,
  toggleAllCompleted,
  toggleCompleted,
} from './completed-selection'

const A = completedKey('session', 'a')
const B = completedKey('task', 'b')
const C = completedKey('session', 'c')
const D = completedKey('session', 'd')
const listed = syncCompletedOrder(NO_COMPLETED_SELECTION, [C, B, A, D])

describe('completed selection', () => {
  it('starts selecting with the first row and takes tasks with sessions', () => {
    const one = toggleCompleted(listed, B)
    expect(one).toMatchObject({ active: true, picked: [B] })
    const two = toggleCompleted(one, C)
    expect(splitCompletedKeys(two.picked)).toEqual({ sessionIds: ['c'], taskIds: ['b'] })
    expect(toggleCompleted(two, B).picked).toEqual([C])
  })

  it('picks a Shift range in the order the section lists, both ways', () => {
    expect(pickCompletedRange(toggleCompleted(listed, C), A, null).picked).toEqual([C, B, A])
    expect(pickCompletedRange(toggleCompleted(listed, A), C, null).picked).toEqual([C, B, A])
    expect(pickCompletedRange(listed, A, B).picked).toEqual([B, A])
    expect(pickCompletedRange(listed, A, 'session:elsewhere').picked).toEqual([A])
  })

  it('keeps rows picked before a range', () => {
    const state = toggleCompleted(toggleCompleted(listed, C), A)
    expect(pickCompletedRange(state, D, null).picked).toEqual([C, A, D])
  })

  it('leaves out a row that cannot be archived', () => {
    const bot = completedKey('session', 'bot-main')
    expect(toggleCompleted(listed, bot)).toBe(listed)
    expect(pickCompletedRange(listed, bot, C)).toBe(listed)
    expect(toggleAllCompleted(listed).picked).not.toContain(bot)
    expect(invertCompleted(listed).picked).not.toContain(bot)
  })

  it('inverts to every other row, and all rows toggle', () => {
    const inverted = invertCompleted(toggleCompleted(listed, B))
    expect(inverted.picked).toEqual([C, A, D])
    expect(invertCompleted(inverted).picked).toEqual([B])
    const all = toggleAllCompleted(inverted)
    expect(all.picked).toEqual([C, B, A, D])
    expect(toggleAllCompleted(all).picked).toEqual([])
  })

  it('drops a row that left Completed, and does not pick it again when it returns', () => {
    const state = toggleCompleted(toggleCompleted(listed, A), B)
    const left = syncCompletedOrder(state, [C, A, D])
    expect(left).toMatchObject({ active: true, picked: [A], anchor: null })
    expect(syncCompletedOrder(left, [C, B, A, D]).picked).toEqual([A])
    expect(syncCompletedOrder(left, [])).toBe(NO_COMPLETED_SELECTION)
  })
})

describe('activityVisibleOrder', () => {
  it('lists each row before the ones shown under it', () => {
    const order = activityVisibleOrder([
      { id: 'late', children: [{ id: 'child', children: [] }] },
      { id: 'early', children: [] },
    ])
    expect(order).toEqual(['late', 'child', 'early'])
  })
})
