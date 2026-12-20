import { describe, expect, it } from 'vitest'
import {
  isSubagentNotification,
  shouldWrapSubagentNotification,
  unwrapSubagentNotification,
  wrapSubagentNotification,
} from './subagent-notification'

describe('codex subagent notification helpers', () => {
  it('wraps only passive inter-session notifications and never human prompts or directive follow-ups', () => {
    expect(shouldWrapSubagentNotification()).toBe(false)
    expect(shouldWrapSubagentNotification({})).toBe(false)
    expect(shouldWrapSubagentNotification({ interSession: false })).toBe(false)
    expect(
      shouldWrapSubagentNotification({ interSession: false, interSessionKind: 'notification' }),
    ).toBe(false)
    expect(shouldWrapSubagentNotification({ interSessionKind: 'directive' })).toBe(false)

    // Backward-compatible legacy `interSession: true` and explicit `'notification'` both wrap.
    expect(shouldWrapSubagentNotification({ interSession: true })).toBe(true)
    expect(
      shouldWrapSubagentNotification({ interSession: true, interSessionKind: 'notification' }),
    ).toBe(true)

    // Active follow-up task instructions (e.g. `send_message`) stay unwrapped as user turn boundaries.
    expect(
      shouldWrapSubagentNotification({ interSession: true, interSessionKind: 'directive' }),
    ).toBe(false)
  })

  it('round-trips wrapped notifications cleanly across nested tags, case variants, and empty text', () => {
    const nested = '<subagent_notification>inner payload</subagent_notification>'
    const wrapped = wrapSubagentNotification(nested)
    expect(isSubagentNotification(wrapped)).toBe(true)
    expect(unwrapSubagentNotification(wrapped)).toBe(nested)

    expect(
      unwrapSubagentNotification('<SUBAGENT_NOTIFICATION>\r\nUPPER\r\n</SUBAGENT_NOTIFICATION>'),
    ).toBe('UPPER')
    expect(isSubagentNotification('<subagent_notification>   ')).toBe(false)
    expect(unwrapSubagentNotification('plain user text')).toBe('plain user text')
    expect(wrapSubagentNotification('')).toBe('')
  })
})
