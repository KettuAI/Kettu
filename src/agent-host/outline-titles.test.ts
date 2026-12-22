import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ConfigOption } from '@shared/thread'
import type { AgentConnection, CollectOptions } from './connection'
import { LocalizedError } from './localized-error'
import { askSmallModelWithModel } from './outline-titles'

afterEach(() => {
  vi.useRealTimers()
})

describe('askSmallModelWithModel', () => {
  it('lowers thought_level before collecting lightweight utility replies', async () => {
    const initialConfig: ConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'claude-opus-4-6',
        choices: [
          { value: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
          { value: 'claude-haiku-4-5', name: 'Claude Haiku 4.5' },
        ],
      },
      {
        id: 'effort',
        name: 'Effort',
        category: 'thought_level',
        type: 'select',
        value: 'high',
        choices: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
    ]
    const setConfigOption = vi.fn(async (_id: string, optionId: string, value: string) =>
      initialConfig.map((option) => (option.id === optionId ? { ...option, value } : option)),
    )
    const removeHidden = vi.fn(async () => {})
    const connection = {
      hiddenSessions: true,
      newSession: vi.fn(async () => ({ sessionId: 'hidden-1', config: initialConfig })),
      setConfigOption,
      collect: vi.fn(async () => ['{"0":"Title"}']),
      cancel: vi.fn(async () => {}),
      removeHidden,
    } as unknown as AgentConnection

    const result = await askSmallModelWithModel(
      { connection },
      {
        dir: '/tmp/empty',
        model: { small: true, model: null },
        prompt: 'Summarize',
        name: 'the outline titles',
        log: () => {},
      },
    )

    expect(result).toEqual({ messages: ['{"0":"Title"}'], model: 'Claude Haiku 4.5' })
    expect(setConfigOption).toHaveBeenNthCalledWith(1, 'hidden-1', 'model', 'claude-haiku-4-5')
    expect(setConfigOption).toHaveBeenNthCalledWith(2, 'hidden-1', 'effort', 'low')
    expect(removeHidden).toHaveBeenCalledWith('hidden-1', expect.any(Function))
  })

  it('hands what the answer used to the one who counts it', async () => {
    const tokens = { total: 12, input: 10, output: 2, thought: null, cacheRead: 0, cacheWrite: 0 }
    const collect = vi.fn(async () => ['unused'])
    const connection = {
      hiddenSessions: true,
      newSession: vi.fn(async () => ({ sessionId: 'hidden-2', config: [] })),
      collect,
      collectWithUsage: vi.fn(async () => ({
        texts: ['Title'],
        tokens,
        model: 'claude-haiku-4-5',
        durationMs: 5,
      })),
      cancel: vi.fn(async () => {}),
      removeHidden: vi.fn(async () => {}),
    } as unknown as AgentConnection
    const used = vi.fn()

    const result = await askSmallModelWithModel(
      { connection, used },
      {
        dir: '/tmp/empty',
        model: { small: true, model: null },
        prompt: 'Summarize',
        name: 'the outline titles',
        log: () => {},
      },
    )

    expect(result?.messages).toEqual(['Title'])
    expect(collect).not.toHaveBeenCalled()
    expect(used).toHaveBeenCalledTimes(1)
    expect(used).toHaveBeenCalledWith(
      expect.objectContaining({ tokens, model: 'claude-haiku-4-5' }),
      'hidden-2',
    )
  })

  it('attaches providerLaunch on newSession, keeps provider model, and releases bridgeLease', async () => {
    const providerConfig: ConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'custom-model',
        choices: [
          { value: 'custom-model', name: 'Custom Model' },
          // Even if an official small model appears in the catalog, providerLaunch owns the model.
          { value: 'gpt-5-mini', name: 'GPT-5 Mini' },
        ],
      },
      {
        id: 'reasoning_effort',
        name: 'Reasoning effort',
        category: 'thought_level',
        type: 'select',
        value: 'high',
        choices: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
        ],
      },
    ]
    const newSession = vi.fn(async () => ({ sessionId: 'hidden-2', config: providerConfig }))
    const setConfigOption = vi.fn(async (_id: string, optionId: string, value: string) =>
      providerConfig.map((option) => (option.id === optionId ? { ...option, value } : option)),
    )
    const removeHidden = vi.fn(async () => {})
    const release = vi.fn()
    const connection = {
      hiddenSessions: true,
      newSession,
      setConfigOption,
      collect: vi.fn(async () => ['{"0":"Custom Title"}']),
      cancel: vi.fn(async () => {}),
      removeHidden,
    } as unknown as AgentConnection

    const providerLaunch = {
      env: {},
      codexThreadConfig: {
        modelProvider: 'kettu_custom',
        model: 'custom-model',
        config: {
          model_provider: 'kettu_custom',
          model: 'custom-model',
        },
      },
      bridgeLease: {
        token: 'lease-1',
        upstreamProtocol: 'chat' as const,
        release,
      },
    }

    const result = await askSmallModelWithModel(
      { connection },
      {
        dir: '/tmp/empty',
        model: { small: true, model: null },
        prompt: 'Summarize',
        name: 'the session title',
        log: () => {},
        providerLaunch,
      },
    )

    expect(newSession).toHaveBeenCalledWith('/tmp/empty', {
      hidden: 'titles',
      providerLaunch,
    })
    expect(result).toEqual({ messages: ['{"0":"Custom Title"}'], model: 'Custom Model' })
    // Must not switch to official gpt-5-mini; only lowers reasoning effort.
    expect(setConfigOption).toHaveBeenCalledTimes(1)
    expect(setConfigOption).toHaveBeenCalledWith('hidden-2', 'reasoning_effort', 'low')
    expect(removeHidden).toHaveBeenCalledWith('hidden-2', expect.any(Function))
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('releases bridgeLease when hiddenSessions is unsupported', async () => {
    const release = vi.fn()
    const connection = {
      hiddenSessions: false,
      newSession: vi.fn(),
    } as unknown as AgentConnection

    await expect(
      askSmallModelWithModel(
        { connection },
        {
          dir: '/tmp/empty',
          model: { small: true, model: null },
          prompt: 'Summarize',
          name: 'the problem report draft',
          log: () => {},
          providerLaunch: {
            env: {},
            bridgeLease: {
              token: 'lease-2',
              upstreamProtocol: 'chat',
              release,
            },
          },
        },
      ),
    ).rejects.toThrow()
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('extends the inactivity timeout when collect reports streaming activity (#6605)', async () => {
    vi.useFakeTimers()
    let finishCollect!: (messages: string[]) => void
    let triggerActivity: (() => void) | undefined
    const cancel = vi.fn(async () => {})
    const removeHidden = vi.fn(async () => {})
    const connection = {
      hiddenSessions: true,
      newSession: vi.fn(async () => ({ sessionId: 'hidden-stream', config: [] })),
      setConfigOption: vi.fn(async () => []),
      collect: vi.fn(
        (_id: string, _prompt: string, options?: CollectOptions) =>
          new Promise<string[]>((resolve) => {
            triggerActivity = options?.onActivity
            finishCollect = resolve
          }),
      ),
      cancel,
      removeHidden,
    } as unknown as AgentConnection

    const pending = askSmallModelWithModel(
      { connection },
      {
        dir: '/tmp/empty',
        model: { small: true, model: null },
        prompt: 'Refine workflow',
        name: 'the workflow plan',
        log: () => {},
        timeoutMs: 10_000,
        maxTimeoutMs: 40_000,
      },
    )

    await vi.advanceTimersByTimeAsync(6_000)
    triggerActivity?.()
    await vi.advanceTimersByTimeAsync(6_000)
    triggerActivity?.()
    await vi.advanceTimersByTimeAsync(6_000)
    // Total elapsed is 18 s (> 10 s idle timeout), still alive because activity kept arriving.
    expect(cancel).not.toHaveBeenCalled()
    finishCollect(['done'])

    await expect(pending).resolves.toEqual({ messages: ['done'], model: null })
    expect(cancel).not.toHaveBeenCalled()
    expect(removeHidden).toHaveBeenCalledWith('hidden-stream', expect.any(Function))
  })

  it('distinguishes no initial answer, mid-generation stall, total limit, and cancellation (#6605)', async () => {
    vi.useFakeTimers()

    const makeHanging = () => {
      let triggerActivity: (() => void) | undefined
      const cancel = vi.fn(async () => {})
      const removeHidden = vi.fn(async () => {})
      const connection = {
        hiddenSessions: true,
        newSession: vi.fn(async () => ({ sessionId: 'hidden-hang', config: [] })),
        setConfigOption: vi.fn(async () => []),
        collect: vi.fn(
          (_id: string, _prompt: string, options?: CollectOptions) =>
            new Promise<string[]>(() => {
              triggerActivity = options?.onActivity
            }),
        ),
        cancel,
        removeHidden,
      } as unknown as AgentConnection
      return { connection, cancel, removeHidden, pulse: () => triggerActivity?.() }
    }

    // 1. Never emits activity -> light.noAnswer
    const noAnswer = makeHanging()
    const p1 = askSmallModelWithModel(
      { connection: noAnswer.connection },
      {
        dir: '/tmp/empty',
        model: { small: true, model: null },
        prompt: 'Plan',
        name: 'the workflow plan',
        log: () => {},
        timeoutMs: 10_000,
        maxTimeoutMs: 30_000,
      },
    )
    const p1Err = p1.catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(10_000)
    const err1 = await p1Err
    expect(err1).toBeInstanceOf(LocalizedError)
    expect((err1 as LocalizedError).key).toBe('light.noAnswer')
    expect(noAnswer.cancel).toHaveBeenCalledWith('hidden-hang')

    // 2. Starts emitting then goes silent -> light.stalled
    const stalled = makeHanging()
    const p2 = askSmallModelWithModel(
      { connection: stalled.connection },
      {
        dir: '/tmp/empty',
        model: { small: true, model: null },
        prompt: 'Plan',
        name: 'the workflow plan',
        log: () => {},
        timeoutMs: 10_000,
        maxTimeoutMs: 30_000,
      },
    )
    const p2Err = p2.catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(4_000)
    stalled.pulse()
    await vi.advanceTimersByTimeAsync(10_000)
    const err2 = await p2Err
    expect(err2).toBeInstanceOf(LocalizedError)
    expect((err2 as LocalizedError).key).toBe('light.stalled')
    expect(stalled.cancel).toHaveBeenCalledWith('hidden-hang')

    // 3. Keeps emitting past maxTimeoutMs -> light.timedOut
    const total = makeHanging()
    const p3 = askSmallModelWithModel(
      { connection: total.connection },
      {
        dir: '/tmp/empty',
        model: { small: true, model: null },
        prompt: 'Plan',
        name: 'the workflow plan',
        log: () => {},
        timeoutMs: 10_000,
        maxTimeoutMs: 25_000,
      },
    )
    const p3Err = p3.catch((error: unknown) => error)
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(5_000)
      total.pulse()
    }
    const err3 = await p3Err
    expect(err3).toBeInstanceOf(LocalizedError)
    expect((err3 as LocalizedError).key).toBe('light.timedOut')
    expect(total.cancel).toHaveBeenCalledWith('hidden-hang')

    // 4. External AbortSignal -> light.cancelled
    const cancelled = makeHanging()
    const ac = new AbortController()
    const p4 = askSmallModelWithModel(
      { connection: cancelled.connection },
      {
        dir: '/tmp/empty',
        model: { small: true, model: null },
        prompt: 'Plan',
        name: 'the workflow plan',
        log: () => {},
        timeoutMs: 10_000,
        maxTimeoutMs: 30_000,
        signal: ac.signal,
      },
    )
    const p4Err = p4.catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(2_000)
    ac.abort()
    const err4 = await p4Err
    expect(err4).toBeInstanceOf(LocalizedError)
    expect((err4 as LocalizedError).key).toBe('light.cancelled')
    expect(cancelled.cancel).toHaveBeenCalledWith('hidden-hang')
  })
})
