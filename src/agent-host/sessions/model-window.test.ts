import { describe, expect, it } from 'vitest'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import { contextAfterSwitch } from './model-window'

const depsWith = (windows: Record<string, number>) =>
  ({
    agentProviders: {
      contextWindowOf: (_agent: string, view: { model: string }) => windows[view.model] ?? null,
    },
  }) as unknown as SessionManagerDeps

const liveOn = (model: string | null) =>
  ({
    record: {
      agentId: 'claude-code',
      ...(model ? { provider: { providerId: 'p', model } } : {}),
    },
    thread: {
      session: {
        usage: {
          used: 299_000,
          size: 4_194_304,
          autoCompactWindow: 272_000,
          cost: null,
          tokens: null,
        },
      },
    },
  }) as unknown as Live

describe('contextAfterSwitch', () => {
  it("takes the new model's window at once when Kettu knows it (#10939)", () => {
    const { usage } = contextAfterSwitch(depsWith({ next: 1_000_000 }), liveOn('next'))
    expect(usage).toEqual({ used: 299_000, size: 1_000_000, cost: null, tokens: null })
  })

  it('keeps no window of the model before when nobody knows the new one', () => {
    expect(contextAfterSwitch(depsWith({}), liveOn('next')).usage?.size).toBe(0)
    expect(contextAfterSwitch(depsWith({}), liveOn(null)).usage?.size).toBe(0)
  })
})
