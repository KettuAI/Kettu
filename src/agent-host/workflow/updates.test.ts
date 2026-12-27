import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskView } from '@shared/workflow'
import { TaskUpdates, UPDATE_GAP_MS } from './updates'

const view = (id: string, updatedAt: number): TaskView => ({ id, updatedAt }) as TaskView

describe('TaskUpdates', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('sends the first change at once and a burst after it as its last state', () => {
    const sent: [string, number][] = []
    const updates = new TaskUpdates((task) => sent.push([task.id, task.updatedAt]))
    for (let at = 1; at <= 5; at++) updates.changed(view('a', at))
    updates.changed(view('b', 1))
    expect(sent).toEqual([
      ['a', 1],
      ['b', 1],
    ])
    vi.advanceTimersByTime(UPDATE_GAP_MS)
    expect(sent.slice(2)).toEqual([['a', 5]])
    // The gap holds after that one too, and a quiet task sends nothing more.
    updates.changed(view('a', 6))
    expect(sent).toHaveLength(3)
    vi.advanceTimersByTime(UPDATE_GAP_MS * 4)
    expect(sent.slice(3)).toEqual([['a', 6]])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('sends nothing of a task after its removal', () => {
    const send = vi.fn()
    const updates = new TaskUpdates(send)
    updates.changed(view('a', 1))
    updates.changed(view('a', 2))
    updates.removed('a')
    vi.advanceTimersByTime(UPDATE_GAP_MS * 4)
    expect(send).toHaveBeenCalledTimes(1)
  })
})
