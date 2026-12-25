import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LOCK_RECHECK_MS, ScreenLockNotices, type ScreenLockViewer } from './screen-lock-notices'

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

/** Notices over a made-up system that answers `state.answer`; an error in its place is thrown. */
function setup(answer: boolean | null) {
  const viewers: ScreenLockViewer[] = []
  const said: string[] = []
  const state: { answer: boolean | null | Error } = { answer }
  const ask = vi.fn(async () => {
    if (state.answer instanceof Error) throw state.answer
    return state.answer
  })
  const notices = new ScreenLockNotices<ScreenLockViewer>({
    isScreenLocked: ask,
    viewers: () => viewers,
    notice: (viewer, code) => said.push(`${viewer.viewerId} ${code}`),
    rejectFrameWaiters: () => {},
  })
  const connect = async (viewerId: string): Promise<void> => {
    const viewer = { viewerId, closing: false }
    viewers.push(viewer)
    await notices.connected(viewer)
  }
  /** The first viewer leaves. */
  const leave = (): void => {
    viewers.shift()!.closing = true
    notices.left()
  }
  const recheck = () => vi.advanceTimersByTimeAsync(LOCK_RECHECK_MS)
  return { notices, state, ask, said, connect, leave, recheck }
}

it('tells of an unlock the system sent no event for, once (#10775)', async () => {
  const h = setup(false)
  await h.connect('a')
  h.state.answer = true
  h.notices.changed(true)
  await h.recheck()
  expect(h.said).toEqual(['a screen_locked'])

  h.state.answer = false
  await h.recheck()
  expect(h.said).toEqual(['a screen_locked', 'a screen_unlocked'])
  const asks = h.ask.mock.calls.length
  await h.recheck()
  expect(h.ask).toHaveBeenCalledTimes(asks)

  // The system's event comes after all.
  h.notices.changed(false)
  expect(h.said).toHaveLength(2)
})

it("tells once when the system's event comes first, also while it is asked", async () => {
  const h = setup(true)
  await h.connect('a')
  h.state.answer = false
  h.notices.changed(false)
  const asksAfterEvent = h.ask.mock.calls.length
  await h.recheck()
  expect(h.ask).toHaveBeenCalledTimes(asksAfterEvent)
  expect(h.said).toEqual(['a screen_locked', 'a screen_unlocked'])

  h.state.answer = true
  h.notices.changed(true)
  h.ask.mockImplementationOnce(async () => {
    h.notices.changed(false)
    return false
  })
  await h.recheck()
  expect(h.said.slice(2)).toEqual(['a screen_locked', 'a screen_unlocked'])
  const asksAfterRace = h.ask.mock.calls.length
  await h.recheck()
  expect(h.ask).toHaveBeenCalledTimes(asksAfterRace)
})

it('clears what a screen saver passed for at the start, when it ends', async () => {
  const h = setup(true)
  await h.connect('a')
  expect(h.said).toEqual(['a screen_locked'])
  h.state.answer = false
  await h.recheck()
  expect(h.said).toEqual(['a screen_locked', 'a screen_unlocked'])
})

it('says nothing more while the computer stays locked', async () => {
  const h = setup(true)
  await h.connect('a')
  await vi.advanceTimersByTimeAsync(LOCK_RECHECK_MS * 100)
  expect(h.said).toEqual(['a screen_locked'])
  expect(h.ask).toHaveBeenCalledTimes(101)

  // Locked again while the system was asked, so its answer is old.
  h.ask.mockImplementationOnce(async () => {
    h.notices.changed(true)
    return false
  })
  await h.recheck()
  expect(h.said).not.toContain('a screen_unlocked')
  const asks = h.ask.mock.calls.length
  await h.recheck()
  expect(h.ask).toHaveBeenCalledTimes(asks + 1)
})

it('takes no answer for no unlock, and asks again', async () => {
  const h = setup(true)
  await h.connect('a')
  for (const failure of [new Error('no answer'), null]) {
    const asks = h.ask.mock.calls.length
    h.state.answer = failure
    await h.recheck()
    expect(h.ask).toHaveBeenCalledTimes(asks + 1)
    expect(h.said).toEqual(['a screen_locked'])
  }
  const asksBeforeUnlock = h.ask.mock.calls.length
  h.state.answer = false
  await h.recheck()
  expect(h.ask).toHaveBeenCalledTimes(asksBeforeUnlock + 1)
  expect(h.said).toEqual(['a screen_locked', 'a screen_unlocked'])
})

it('asks only while a viewer that was told of a lock is there', async () => {
  const h = setup(false)
  await h.connect('a')
  await h.connect('b')
  const asksWhileUnlocked = h.ask.mock.calls.length
  await h.recheck()
  expect(h.ask).toHaveBeenCalledTimes(asksWhileUnlocked)

  h.state.answer = true
  h.notices.changed(true)
  h.leave()
  const asksWithOneLeft = h.ask.mock.calls.length
  await h.recheck()
  expect(h.ask).toHaveBeenCalledTimes(asksWithOneLeft + 1)
  h.leave()
  const asksAfterAllLeft = h.ask.mock.calls.length
  await h.recheck()
  expect(h.ask).toHaveBeenCalledTimes(asksAfterAllLeft)

  // One that leaves while the system is asked: at the start, and in a recheck.
  let answer: (locked: boolean) => void = () => {}
  const late = (): void => {
    h.ask.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
  }
  late()
  const connecting = h.connect('c')
  h.leave()
  answer(true)
  await connecting
  expect(h.said).not.toContain('c screen_locked')
  const asksAfterEarlyLeave = h.ask.mock.calls.length
  await h.recheck()
  expect(h.ask).toHaveBeenCalledTimes(asksAfterEarlyLeave)

  await h.connect('d')
  late()
  await h.recheck()
  h.leave()
  answer(true)
  await vi.advanceTimersByTimeAsync(0)
  const asksAfterMidRecheckLeave = h.ask.mock.calls.length
  await h.recheck()
  expect(h.ask).toHaveBeenCalledTimes(asksAfterMidRecheckLeave)
})

it('tells everyone who heard of the lock, those who came later too', async () => {
  const h = setup(true)
  await h.connect('a')
  await h.connect('b')
  await h.recheck()
  await h.connect('late')
  // Multiple locked viewers still share a single recheck per LOCK_RECHECK_MS.
  const asksWithThree = h.ask.mock.calls.length
  await h.recheck()
  expect(h.ask).toHaveBeenCalledTimes(asksWithThree + 1)
  h.state.answer = false
  await h.connect('after')
  await h.recheck()
  expect(h.said).toEqual([
    'a screen_locked',
    'b screen_locked',
    'late screen_locked',
    'a screen_unlocked',
    'b screen_unlocked',
    'late screen_unlocked',
  ])
  const asksAfterUnlock = h.ask.mock.calls.length
  await h.recheck()
  expect(h.ask).toHaveBeenCalledTimes(asksAfterUnlock)
})
