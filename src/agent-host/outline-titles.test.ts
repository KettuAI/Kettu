import { describe, expect, it, vi } from 'vitest'
import type { ConfigOption } from '@shared/thread'
import type { AgentConnection } from './connection'
import { askSmallModelWithModel } from './outline-titles'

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
})
