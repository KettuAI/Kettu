import { describe, expect, it } from 'vitest'
import {
  isPersistentReasoningEffort,
  shouldDisableDefaultModeRequestUserInput,
} from './default-mode-questions'

describe('shouldDisableDefaultModeRequestUserInput (#11226)', () => {
  it('disables default_mode_request_user_input specifically in persistent effort mode while keeping other interactive modes enabled', () => {
    expect(isPersistentReasoningEffort('persistent')).toBe(true)
    expect(isPersistentReasoningEffort(' PERSISTENT ')).toBe(true)
    expect(isPersistentReasoningEffort('high')).toBe(false)
    expect(isPersistentReasoningEffort(undefined)).toBe(false)

    // Interactive user sessions in persistent effort disable default_mode_request_user_input.
    expect(shouldDisableDefaultModeRequestUserInput({ origin: 'user', effort: 'persistent' })).toBe(
      true,
    )
    expect(
      shouldDisableDefaultModeRequestUserInput({
        origin: 'user',
        config: { reasoning_effort: 'persistent' },
      }),
    ).toBe(true)

    // Explicit confirmed non-persistent effort overrides a stale config value.
    expect(
      shouldDisableDefaultModeRequestUserInput({
        origin: 'user',
        effort: 'high',
        config: { reasoning_effort: 'persistent' },
      }),
    ).toBe(false)

    // Normal interactive sessions stay enabled.
    for (const effort of [undefined, 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']) {
      expect(shouldDisableDefaultModeRequestUserInput({ origin: 'user', effort })).toBe(false)
    }

    // Delegated / automated sessions remain disabled regardless of effort.
    expect(
      shouldDisableDefaultModeRequestUserInput({
        origin: 'user',
        startedBy: 'parent-1',
        effort: 'high',
      }),
    ).toBe(true)
    expect(shouldDisableDefaultModeRequestUserInput({ origin: 'subagent', effort: 'medium' })).toBe(
      true,
    )
    expect(shouldDisableDefaultModeRequestUserInput({ origin: 'routine', effort: 'high' })).toBe(
      true,
    )
  })
})
