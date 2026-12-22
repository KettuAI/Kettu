import { describe, expect, it } from 'vitest'
import { AFTER_ANSWER_MS, CLICK_MS, UserActions } from './user-actions'

function clicks() {
  const clock = { now: 1_000 }
  return { clock, actions: new UserActions(() => clock.now) }
}

/** A click whose listener answers when told to. */
function open(actions: UserActions, plugin = 'a', port = 'window') {
  let answer!: () => void
  const waits = new Promise<void>((resolve) => (answer = resolve))
  const answered = actions.during(plugin, port, () => waits)
  return async () => {
    answer()
    await answered
  }
}

describe('what counts as the answer to a click', () => {
  it('is nothing without one', () => {
    const { actions } = clicks()
    expect(actions.take('a')).toBeNull()
    expect(actions.latest('a')).toBeNull()
  })

  it('is one jump, in the window that was clicked in, by the plugin that was clicked', async () => {
    const { actions } = clicks()
    const answer = open(actions)
    expect(actions.take('other')).toBeNull()
    expect(actions.latest('a')).toBe('window')
    expect(actions.take('a')).toBe('window')
    expect(actions.take('a')).toBeNull()
    await answer()
    expect(actions.take('a')).toBeNull()
  })

  it('lasts a few seconds past the answer, and not longer', async () => {
    const { clock, actions } = clicks()
    await open(actions)()
    clock.now += AFTER_ANSWER_MS - 1
    expect(actions.latest('a')).toBe('window')
    clock.now += 1
    expect(actions.take('a')).toBeNull()
  })

  it('never lasts longer than its limit, however long the listener takes', async () => {
    const { clock, actions } = clicks()
    const answer = open(actions)
    clock.now += CLICK_MS
    expect(actions.take('a')).toBeNull()
    await answer()
    expect(actions.take('a')).toBeNull()
  })

  it('ends for a listener that fails as for one that answers', async () => {
    const { clock, actions } = clicks()
    const failed = actions.during('a', 'window', () => Promise.reject(new Error('no')))
    await expect(failed).rejects.toThrow('no')
    clock.now += AFTER_ANSWER_MS
    expect(actions.take('a')).toBeNull()
  })

  it('is in the window of the latest click, and uses up the ones before it', () => {
    const { actions } = clicks()
    void open(actions, 'a', 'one')
    void open(actions, 'a', 'two')
    expect([actions.take('a'), actions.take('a')]).toEqual(['two', null])
  })
})
