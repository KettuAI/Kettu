import { afterEach, describe, expect, it, vi } from 'vitest'
import { ControlWait, SurfaceControls, type ControlOutcome, type SurfaceControl } from './control'

afterEach(() => {
  vi.useRealTimers()
})

describe('SurfaceControls ask settlement (#6421)', () => {
  it('resolves an in-flight ask waiter without invoking askAnswered', async () => {
    const states: SurfaceControl[] = []
    const answered: Array<{ key: string; outcome: ControlOutcome }> = []
    const controls = new SurfaceControls({
      changed: (_key, state) => states.push(state),
      askAnswered: (key, outcome) => answered.push({ key, outcome }),
    })

    const waiting = controls.ask(
      's1',
      { step: 'sign_in', target: 'example.com', reason: 'Sign in to continue' },
      { deadline: Date.now() + 20_000 },
    )
    expect(controls.state('s1')).toMatchObject({ kind: 'asks' })

    expect(controls.answer('s1', 'done')).toBe(true)
    await expect(waiting).resolves.toBe('done')
    expect(controls.state('s1')).toEqual({ kind: 'agent', acting: false })
    expect(answered).toEqual([])
    expect(states.at(-1)).toEqual({ kind: 'agent', acting: false })
  })

  it('notifies askAnswered when answered after a wait slice timed out with no waiter in flight', async () => {
    vi.useFakeTimers()
    const answered: Array<{ key: string; outcome: ControlOutcome }> = []
    const controls = new SurfaceControls({
      changed: () => {},
      askAnswered: (key, outcome) => answered.push({ key, outcome }),
      now: () => Date.now(),
    })

    const first = controls.ask(
      's1',
      { step: 'sign_in', target: 'example.com', reason: 'Sign in' },
      { deadline: Date.now() + 20_000 },
    )
    const firstErr = first.catch((err) => err)
    await vi.advanceTimersByTimeAsync(20_000)
    const caught = await firstErr
    expect(caught).toBeInstanceOf(ControlWait)
    expect((caught as ControlWait).reason).toBe('asking')
    expect(controls.state('s1')).toMatchObject({ kind: 'asks' })

    // No ask() waiter is in flight: answer() must notify askAnswered and cache the outcome.
    expect(controls.answer('s1', 'done')).toBe(true)
    expect(answered).toEqual([{ key: 's1', outcome: 'done' }])
    expect(controls.state('s1')).toEqual({ kind: 'agent', acting: false })
    // A second answer after leaving `asks` returns false without duplicate callbacks.
    expect(controls.answer('s1', 'skipped')).toBe(false)
    expect(answered).toHaveLength(1)

    // A retried ask() consumes the cached outcome immediately without re-entering `asks`.
    await expect(
      controls.ask(
        's1',
        { step: 'sign_in', target: 'example.com', reason: 'Sign in' },
        { deadline: Date.now() + 20_000 },
      ),
    ).resolves.toBe('done')
    expect(controls.state('s1')).toEqual({ kind: 'agent', acting: false })
  })

  it('clears the cached idle-gap answer when the agent moves on with begin()', async () => {
    vi.useFakeTimers()
    const answered: Array<{ key: string; outcome: ControlOutcome }> = []
    const controls = new SurfaceControls({
      changed: () => {},
      askAnswered: (key, outcome) => answered.push({ key, outcome }),
      now: () => Date.now(),
    })

    const first = controls.ask(
      's1',
      { step: 'sign_in', target: 'example.com', reason: 'Sign in' },
      { deadline: Date.now() + 1_000 },
    )
    const firstErr = first.catch((err) => err)
    await vi.advanceTimersByTimeAsync(1_000)
    await firstErr

    expect(controls.answer('s1', 'skipped')).toBe(true)
    expect(answered).toEqual([{ key: 's1', outcome: 'skipped' }])

    // Another tool call starts on the surface, clearing the cached answer.
    const end = await controls.begin('s1', { deadline: Date.now() + 5_000 })
    end()

    // A subsequent ask() starts a fresh ask instead of returning the cleared cached answer.
    const second = controls.ask(
      's1',
      { step: 'code', target: 'example.com', reason: 'Enter 2FA code' },
      { deadline: Date.now() + 20_000 },
    )
    expect(controls.state('s1')).toMatchObject({
      kind: 'asks',
      ask: { step: 'code', reason: 'Enter 2FA code' },
    })
    expect(controls.answer('s1', 'done')).toBe(true)
    await expect(second).resolves.toBe('done')
  })
})
