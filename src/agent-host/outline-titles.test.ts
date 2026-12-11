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
})
