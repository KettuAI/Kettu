import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ConfigOption } from '@shared/thread'
import { AgentRequestError, type AgentConnection, type CollectOptions } from './connection'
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

// Pi's words for a model of OpenAI's that a ChatGPT sign-in does not include.
const refusal = (model: string): AgentRequestError =>
  new AgentRequestError(
    'agent_error',
    `OpenAI API error (400): {"type":"invalid_request_error","code":"model_not_found","message":"The '${model}' model is not supported when using Codex with a ChatGPT account.","subreason":"model_not_in_accessible_catalog"}`,
  )

/** An agent offering `models`, whose hidden sessions answer or fail as `answer` says. */
function agentOffering(
  models: readonly string[],
  answer: (model: string) => Error | null,
  current = models[0]!,
): { connection: AgentConnection; asked: string[]; removed: string[] } {
  const asked: string[] = []
  const removed: string[] = []
  const chosen = new Map<string, string>()
  const connection = {
    hiddenSessions: true,
    newSession: vi.fn(async () => {
      const sessionId = `hidden-${chosen.size}`
      chosen.set(sessionId, current)
      const config: ConfigOption[] = [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: current,
          choices: models.map((value) => ({ value, name: value })),
        },
      ]
      return { sessionId, config }
    }),
    setConfigOption: vi.fn(async (sessionId: string, _option: string, value: string) => {
      chosen.set(sessionId, value)
      return []
    }),
    collect: vi.fn(async (sessionId: string) => {
      const model = chosen.get(sessionId)!
      asked.push(model)
      const error = answer(model)
      if (error) throw error
      return [`by ${model}`]
    }),
    cancel: vi.fn(async () => {}),
    removeHidden: vi.fn(async (sessionId: string) => {
      removed.push(sessionId)
    }),
  } as unknown as AgentConnection
  return { connection, asked, removed }
}

describe('small models the account cannot use (#10353)', () => {
  const small = (model: string | null) => ({ small: true, model })
  const ask = (
    connection: AgentConnection,
    model: ReturnType<typeof small>,
    refused?: Set<string>,
    log: (line: string) => void = () => {},
  ) =>
    askSmallModelWithModel(
      { connection, ...(refused ? { refusedModels: () => refused } : {}) },
      { dir: '/tmp/empty', model, prompt: 'Private words', name: 'the session title', log },
    )

  it('asks the next small model when one is refused, and says so in the log', async () => {
    const agent = agentOffering(['openai/gpt-6', 'openai/gpt-4.1-mini', 'ep/glm-flash'], (model) =>
      model === 'openai/gpt-4.1-mini' ? refusal(model) : null,
    )
    const lines: string[] = []
    const reply = await ask(agent.connection, small('openai/gpt-6'), undefined, (line) =>
      lines.push(line),
    )
    expect(reply.messages).toEqual(['by ep/glm-flash'])
    expect(agent.asked).toEqual(['openai/gpt-4.1-mini', 'ep/glm-flash'])
    expect(agent.removed).toHaveLength(2)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('openai/gpt-4.1-mini')
    expect(lines[0]).toContain('ep/glm-flash')
    expect(lines[0]).toContain('model_not_found')
    expect(lines[0]).not.toContain('Private words')
  })

  it("takes a small model of the session model's provider first", async () => {
    const agent = agentOffering(['openai/gpt-4.1-mini', 'ep/glm-5', 'ep/glm-flash'], () => null)
    await ask(agent.connection, small('ep/glm-5'))
    expect(agent.asked).toEqual(['ep/glm-flash'])
  })

  it("stops after three small models and the session's own, with the last reason", async () => {
    const agent = agentOffering(
      ['a/big', 'a/1-mini', 'a/2-mini', 'a/3-mini', 'a/4-mini'],
      (model) => refusal(model),
    )
    await expect(ask(agent.connection, small('a/big'))).rejects.toThrow("The 'a/big' model")
    expect(agent.asked).toEqual(['a/1-mini', 'a/2-mini', 'a/3-mini', 'a/big'])
  })

  it('asks no model twice when the session runs on a small one', async () => {
    const agent = agentOffering(['a/1-mini', 'a/big'], (model) => refusal(model))
    await expect(ask(agent.connection, small('a/1-mini'))).rejects.toThrow("The 'a/1-mini' model")
    expect(agent.asked).toEqual(['a/1-mini'])
  })

  it.each([
    [
      'an empty quota',
      new AgentRequestError(
        'agent_error',
        '429 {"error":{"type":"insufficient_quota","code":"insufficient_quota","message":"You exceeded your current quota"}}',
        null,
        { status: 429 },
      ),
    ],
    ['a network failure', new AgentRequestError('agent_error', 'connect ECONNREFUSED 127.0.0.1:1')],
    ['a lost sign-in', new AgentRequestError('auth_required', 'Please sign in again')],
  ])('keeps to the first model after %s', async (_name, error) => {
    const agent = agentOffering(['a/big', 'a/1-mini', 'a/2-mini'], () => error)
    const refused = new Set<string>()
    await expect(ask(agent.connection, small('a/big'), refused)).rejects.toBe(error)
    expect(agent.asked).toEqual(['a/1-mini'])
    expect(refused.size).toBe(0)
  })

  it('does not ask a refused model again until it is forgotten', async () => {
    const agent = agentOffering(['a/big', 'a/1-mini', 'a/2-mini'], (model) =>
      model === 'a/1-mini' ? refusal(model) : null,
    )
    const refused = new Set<string>()
    await ask(agent.connection, small('a/big'), refused)
    await ask(agent.connection, small('a/big'), refused)
    expect(agent.asked).toEqual(['a/1-mini', 'a/2-mini', 'a/2-mini'])
    refused.clear()
    await ask(agent.connection, small('a/big'), refused)
    expect(agent.asked.slice(3)).toEqual(['a/1-mini', 'a/2-mini'])
  })

  it("leaves a pinned model and the session's own as they were", async () => {
    const agent = agentOffering(['a/big', 'a/1-mini', 'a/2-mini'], (model) => refusal(model))
    await expect(
      askSmallModelWithModel(
        { connection: agent.connection },
        {
          dir: '/tmp/empty',
          model: { small: false, model: 'a/1-mini', pinned: true },
          prompt: 'x',
          name: 'x',
          log: () => {},
        },
      ),
    ).rejects.toThrow("The 'a/1-mini' model")
    expect(agent.asked).toEqual(['a/1-mini'])
  })
})
