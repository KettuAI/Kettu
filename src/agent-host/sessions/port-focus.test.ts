import { describe, expect, it } from 'vitest'
import { createPortFocus } from './port-focus'

describe('PortFocus (#14144)', () => {
  it('tracks focus, active sessions, Bot chat scoping, empty-session refocus, and blur revert', () => {
    const remotePorts = new Set(['remote-1', 'remote-2'])
    const botPorts = new Map<string, string[]>()
    const shown = new Map<string, Set<string>>()
    let hasLocal = true

    const focus = createPortFocus(
      {
        portDevice: (portId) => (remotePorts.has(portId) ? { id: portId } : null),
        hasLocalPort: () => hasLocal,
        showingPorts: (sessionId) => botPorts.get(sessionId) ?? [],
      },
      shown,
    )

    // Local port is eligible when focused and ineligible when blurred.
    expect(focus.isFocused('local-1')).toBe(true)
    expect(focus.canReadSession('local-1', 's1')).toBe(true)
    focus.syncSessions('local-1', new Set(['s1']), false, [])
    expect(focus.isFocused('local-1')).toBe(false)
    expect(focus.canReadSession('local-1', 's1')).toBe(false)
    expect(focus.showBot('local-1', true, false, 's1')).toBe(false)

    // Unrelated active session `s-other` on a modern remote port never activates a passive Bot (`chatSessionId` mismatch or null).
    hasLocal = false
    shown.set('remote-1', new Set(['s-other', 'c-bot']))
    focus.syncSessions('remote-1', new Set(['s-other', 'c-bot']), true, ['s-other'])
    expect(
      focus.canReadSession('remote-1', 's-other', {
        direct: true,
        entering: true,
        markActive: true,
      }),
    ).toBe(true)
    expect(
      focus.canReadSession('remote-1', 'c-bot', {
        direct: false,
        entering: true,
        markActive: true,
      }),
    ).toBe(false)
    expect(focus.showBot('remote-1', false, false, 'c-bot')).toBe(false)
    expect(focus.showBot('remote-1', false, false, null)).toBe(false)
    expect(focus.isBotInFront('remote-1')).toBe(false)
    // Passing the actually active chat session `s-other` activates the Bot.
    expect(focus.showBot('remote-1', false, false, 's-other')).toBe(true)
    expect(focus.isBotInFront('remote-1')).toBe(true)

    // Blurring reverts `state.bot` to false so subsequent passive showBot calls stay false.
    focus.syncSessions('remote-1', new Set(['s-other']), false, [])
    expect(focus.isBotInFront('remote-1')).toBe(false)
    focus.syncSessions('remote-1', new Set(['s-other']), true, [])
    focus.syncSessions('remote-1', new Set(), true)
    expect(focus.showBot('remote-1', false, true, null)).toBe(false)

    // Empty-session blur -> refocus (`woke`) grants one-shot read eligibility to a chatless Bot (`open: false`),
    // surviving duplicate empty `syncSessions(..., true)` while clearing on non-empty sessions or blur.
    focus.delete('remote-2')
    focus.syncSessions('remote-2', new Set(), false, [])
    focus.syncSessions('remote-2', new Set(), true, [])
    focus.syncSessions('remote-2', new Set(), true)
    expect(focus.showBot('remote-2', false, true, null)).toBe(true)
    expect(focus.isBotInFront('remote-2')).toBe(true)
    focus.clearBot('remote-2')
    expect(focus.showBot('remote-2', false, false, null)).toBe(false)

    // `activateSession` promotes a focused shown or Bot-shown session, and ignores unfocused/unshown ports.
    botPorts.set('c-bot', ['remote-2'])
    focus.activateSession('remote-2', 'c-bot')
    expect(focus.canReadSession('remote-2', 'c-bot')).toBe(true)
    expect(focus.isBotInFront('remote-2')).toBe(true)
  })
})
