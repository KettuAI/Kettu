import { describe, expect, it } from 'vitest'
import { toTrayHostAgent } from './tray-host-agents'

describe('toTrayHostAgent', () => {
  it('strips stale limits and keeps officialDisabled when official sign-in is disabled (#6702)', () => {
    const parsed = toTrayHostAgent({
      id: 'codex',
      harnessId: 'codex',
      officialDisabled: true,
      account: { kind: 'account', label: 'ChatGPT Plus', email: 'dev@example.com' },
      limits: [
        {
          window: 'seven_day',
          label: 'Weekly',
          usedPercent: 95,
          resetsAt: 1_770_600_000_000,
          state: 'warning',
          observedAt: 1_770_000_000_000,
        },
      ],
    })

    expect(parsed).toEqual({
      id: 'codex',
      harnessId: 'codex',
      officialDisabled: true,
      account: { kind: 'account', label: 'ChatGPT Plus', email: 'dev@example.com' },
      limits: [],
    })
  })

  it('keeps parsed limits when officialDisabled is not set', () => {
    const limit = {
      window: 'seven_day',
      label: 'Weekly',
      usedPercent: 42,
      resetsAt: 1_770_600_000_000,
      state: 'ok' as const,
      observedAt: 1_770_000_000_000,
    }
    const parsed = toTrayHostAgent({
      id: 'codex',
      harnessId: 'codex',
      account: { kind: 'account', label: 'ChatGPT Plus', email: 'dev@example.com' },
      limits: [limit],
    })

    expect(parsed).toEqual({
      id: 'codex',
      harnessId: 'codex',
      account: { kind: 'account', label: 'ChatGPT Plus', email: 'dev@example.com' },
      limits: [limit],
    })
  })
})
