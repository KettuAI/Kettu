import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProjectFolderChange, ProjectMoveWait } from '@shared/project-move'
import { FolderChange, type FolderChangeDeps } from './controller'

const session: ProjectMoveWait = { kind: 'session', id: 's', title: 'Fix the login' }

function setup(over: Partial<FolderChangeDeps> = {}) {
  let running: ProjectMoveWait[] = [session]
  const held: boolean[] = []
  const states: ProjectFolderChange[] = []
  const restarts: unknown[] = []
  const change = new FolderChange({
    waiting: async () => running,
    hold: (value) => void held.push(value),
    restart: async (request) => void restarts.push(request),
    changed: (state) => void states.push(state),
    log: () => {},
    ...over,
  })
  return { change, held, states, restarts, run: (next: ProjectMoveWait[]) => (running = next) }
}

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

describe('waiting to change a project folder', () => {
  it('names what runs, holds new runs, and restarts once all of it ended', async () => {
    const { change, held, restarts, run } = setup()
    const state = await change.start('1', '/a', '/b')
    expect(state.current).toMatchObject({ phase: 'waiting', waitingFor: [session] })
    expect(change.held).toBe(true)
    await vi.advanceTimersByTimeAsync(5000)
    expect(restarts).toEqual([])
    run([])
    await vi.advanceTimersByTimeAsync(2000)
    expect(restarts).toEqual([{ id: '1', from: '/a', to: '/b' }])
    expect(change.state().current?.phase).toBe('moving')
    expect(change.cancel()).toBe(false)
    expect(held).toEqual([true])
  })

  it('lets runs start again when cancelled, and never restarts', async () => {
    const { change, held, restarts, run } = setup()
    await change.start('1', '/a', '/b')
    await expect(change.start('2', '/c', '/d')).rejects.toMatchObject({ code: 'busy' })
    expect(change.cancel()).toBe(true)
    run([])
    await vi.advanceTimersByTimeAsync(5000)
    expect(restarts).toEqual([])
    expect(held).toEqual([true, false])
    expect(change.state()).toEqual({ current: null, last: null })
  })

  it('keeps waiting while it cannot tell what runs', async () => {
    let fail = true
    const { change, restarts } = setup({
      waiting: async () => {
        if (fail) throw new Error('no answer')
        return []
      },
    })
    await change.start('1', '/a', '/b')
    await vi.advanceTimersByTimeAsync(3000)
    expect(restarts).toEqual([])
    fail = false
    await vi.advanceTimersByTimeAsync(2000)
    expect(restarts).toHaveLength(1)
  })

  it('goes back to work and says why when the restart cannot begin', async () => {
    const { change, held, run } = setup({
      restart: async () => {
        throw new Error('disk full')
      },
    })
    run([])
    await change.start('1', '/a', '/b')
    await vi.advanceTimersByTimeAsync(1000)
    expect(held).toEqual([true, false])
    expect(change.state()).toEqual({
      current: null,
      last: { id: '1', path: '/a', to: '/b', ok: false, error: 'disk full' },
    })
  })

  it('answers before it restarts when nothing runs', async () => {
    const { change, restarts, run } = setup()
    run([])
    const state = await change.start('1', '/a', '/b')
    expect(state.current).toMatchObject({ id: '1', phase: 'moving', waitingFor: [] })
    expect(restarts).toEqual([])
    expect(change.cancel()).toBe(false)
    await vi.advanceTimersByTimeAsync(1000)
    expect(restarts).toEqual([{ id: '1', from: '/a', to: '/b' }])
  })
})
