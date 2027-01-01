import { describe, expect, it } from 'vitest'
import { createPortFocus } from './port-focus'

describe('PortFocus (#14144)', () => {
  it('tracks focus, active sessions, Bot chat scoping, Bot-scoped wakeup, and blur revert', () => {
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

    // Read-only and cleanup calls on unknown ports do not allocate or poison state.
    focus.clearBot('never-seen-port')
    expect(focus.canReadSession('remote-1', 's1')).toBe(false)
    expect(focus.isBotInFront('remote-1')).toBe(false)

    // Local port is eligible when focused and ineligible when blurred.
    expect(focus.isFocused('local-1')).toBe(true)
    expect(focus.canReadSession('local-1', 's1')).toBe(true)
    focus.syncSessions('local-1', new Set(['s1']), false, [])
    expect(focus.isFocused('local-1')).toBe(false)
    expect(focus.canReadSession('local-1', 's1')).toBe(false)
    expect(focus.showBot('local-1', true, false, 's1', 'bot-1')).toBe(false)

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
    expect(focus.showBot('remote-1', false, false, 'c-bot', 'bot-1')).toBe(false)
    expect(focus.showBot('remote-1', false, false, null, 'bot-1')).toBe(false)
    expect(focus.isBotInFront('remote-1')).toBe(false)
    // Passing the actually active chat session `s-other` activates the Bot.
    expect(focus.showBot('remote-1', false, false, 's-other', 'bot-1')).toBe(true)
    expect(focus.isBotInFront('remote-1')).toBe(true)

    // Blurring while viewing Bot `bot-1` with active chat `c-bot` reverts `state.bot` to false,
    // and refocusing on `c-bot` (`markActive: true` while `isInShownBot` holds) restores `state.bot = true`
    // so starting a blank chat (`chatSessionId: null, open: false, sameBot: true`) stays active.
    botPorts.set('c-bot', ['remote-1'])
    focus.syncSessions('remote-1', new Set(['c-bot']), false, [])
    expect(focus.isBotInFront('remote-1')).toBe(false)
    expect(focus.syncSessions('remote-1', new Set(['c-bot']), true, [])).toBe(true)
    expect(
      focus.canReadSession('remote-1', 'c-bot', {
        direct: true,
        entering: false,
        markActive: true,
      }),
    ).toBe(true)
    expect(focus.isBotInFront('remote-1')).toBe(true)
    // Even if the last chat is archived/removed (`syncSessions` with empty set), `state.bot` stays true.
    focus.syncSessions('remote-1', new Set(), true, [])
    expect(focus.showBot('remote-1', false, true, null, 'bot-1')).toBe(true)
    expect(focus.isBotInFront('remote-1')).toBe(true)
    botPorts.delete('c-bot')

    // Blurring on a regular non-Bot session (`clearBot` while focused) does NOT arm `wokeBotId` on empty refocus.
    focus.clearBot('remote-1')
    focus.syncSessions('remote-1', new Set(['s-other']), false, [])
    focus.syncSessions('remote-1', new Set(), true, [])
    expect(focus.showBot('remote-1', false, false, null, 'bot-1')).toBe(false)

    // Empty-session blur -> refocus while actively viewing chatless `bot-1` arms one-shot `wokeBotId`
    // for `bot-1` only (even if `remote-host` called `clearBot` while blurred), clears on `clearBot`
    // once refocused, and rejects a passive `showBot` for a different `bot-2`.
    focus.delete('remote-2')
    focus.syncSessions('remote-2', new Set(), true, [])
    expect(focus.showBot('remote-2', true, false, null, 'bot-1')).toBe(true)
    focus.syncSessions('remote-2', new Set(), false, [])
    focus.clearBot('remote-2')
    focus.syncSessions('remote-2', new Set(), true, [])
    focus.syncSessions('remote-2', new Set(), true)
    expect(focus.showBot('remote-2', false, true, null, 'bot-1')).toBe(true)
    expect(focus.isBotInFront('remote-2')).toBe(true)

    // Refocus followed by `clearBot` while focused clears `wokeBotId`, and mismatched `bot-2` does not match `bot-1`.
    focus.syncSessions('remote-2', new Set(), false, [])
    focus.syncSessions('remote-2', new Set(), true, [])
    focus.clearBot('remote-2')
    expect(focus.showBot('remote-2', false, false, null, 'bot-1')).toBe(false)

    expect(focus.showBot('remote-2', true, false, null, 'bot-1')).toBe(true)
    focus.syncSessions('remote-2', new Set(), false, [])
    focus.syncSessions('remote-2', new Set(), true, [])
    expect(focus.showBot('remote-2', false, false, null, 'bot-2')).toBe(false)

    // `activateSession` promotes a focused shown or Bot-shown session, and ignores unfocused/unshown ports.
    botPorts.set('c-bot', ['remote-2'])
    const botEpoch = focus.activateSession('remote-2', 'c-bot')
    expect(typeof botEpoch).toBe('number')
    expect(focus.canReadSession('remote-2', 'c-bot')).toBe(true)
    expect(focus.isBotInFront('remote-2')).toBe(true)
    // Unbroken visibility accepts delayed activation with the matching epoch.
    expect(focus.activateSession('remote-2', 'c-bot', botEpoch)).toBe(botEpoch)

    // Clearing the Bot and passively restoring it invalidates the earlier epoch (and cleans Bot-only active chat entries).
    botPorts.delete('c-bot')
    focus.clearBot('remote-2')
    botPorts.set('c-bot', ['remote-2'])
    expect(focus.showBot('remote-2', false, false, 'c-bot', 'bot-1')).toBe(false)
    expect(focus.activateSession('remote-2', 'c-bot', botEpoch)).toBeUndefined()
    expect(focus.canReadSession('remote-2', 'c-bot')).toBe(false)
    expect(focus.isBotInFront('remote-2')).toBe(false)
    botPorts.delete('c-bot')
    focus.clearBot('remote-2')

    // Session hide + passive restore (`opened: []`) and port delete + passive restore both reject delayed epochs,
    // while a fresh immediate user action (`expectedEpoch` omitted) promotes with a strictly newer epoch.
    shown.set('remote-2', new Set(['s-steer']))
    focus.syncSessions('remote-2', new Set(['s-steer']), true, [])
    const steerEpoch1 = focus.activateSession('remote-2', 's-steer')
    expect(typeof steerEpoch1).toBe('number')
    expect(focus.canReadSession('remote-2', 's-steer')).toBe(true)
    shown.set('remote-2', new Set())
    focus.syncSessions('remote-2', new Set(), true, [])
    shown.set('remote-2', new Set(['s-steer']))
    focus.syncSessions('remote-2', new Set(['s-steer']), true, [])
    expect(focus.canReadSession('remote-2', 's-steer')).toBe(false)
    expect(focus.activateSession('remote-2', 's-steer', steerEpoch1)).toBeUndefined()
    expect(focus.canReadSession('remote-2', 's-steer')).toBe(false)

    const steerEpoch2 = focus.activateSession('remote-2', 's-steer')
    expect(steerEpoch2).toBeGreaterThan(steerEpoch1!)
    expect(focus.canReadSession('remote-2', 's-steer')).toBe(true)
    focus.delete('remote-2')
    focus.syncSessions('remote-2', new Set(['s-steer']), true, [])
    expect(focus.activateSession('remote-2', 's-steer', steerEpoch2)).toBeUndefined()
    expect(focus.canReadSession('remote-2', 's-steer')).toBe(false)

    // `captureEpoch` stamps an epoch without prematurely activating `state.on`, returns sentinel `0`
    // when unshown or unfocused, and invalidates if the session hides before `activateSession` runs.
    expect(focus.captureEpoch('remote-2', 'unshown-session')).toBe(0)
    expect(focus.activateSession('remote-2', 's-steer', 0)).toBeUndefined()
    const capturedEpoch = focus.captureEpoch('remote-2', 's-steer')
    expect(capturedEpoch).toBeGreaterThan(0)
    expect(focus.canReadSession('remote-2', 's-steer')).toBe(false)
    focus.syncSessions('remote-2', new Set(), true, [])
    focus.syncSessions('remote-2', new Set(['s-steer']), true, [])
    expect(focus.activateSession('remote-2', 's-steer', capturedEpoch)).toBeUndefined()
    const capturedEpoch2 = focus.captureEpoch('remote-2', 's-steer')
    expect(focus.activateSession('remote-2', 's-steer', capturedEpoch2)).toBe(capturedEpoch2)
    expect(focus.canReadSession('remote-2', 's-steer')).toBe(true)

    // Legacy `0.2.1` remote client that passively restored or blurred a chat-backed Bot (`modern = true`,
    // `bot = false`) can still switch to a different unread chatless Bot (`sessions.show([])` without
    // `focused`/`opened` + `bots.show({ botId: 'bot-2', opened: false })`), while `sameBot: true`
    // retains the `state.bot === false` guard against late loads after blur.
    remotePorts.add('legacy-021')
    hasLocal = false
    focus.delete('legacy-021')
    shown.set('legacy-021', new Set(['c-1']))
    focus.syncSessions('legacy-021', new Set(['c-1']), true, [])
    expect(focus.showBot('legacy-021', false, false, 'c-1', 'bot-1')).toBe(false)
    expect(focus.isBotInFront('legacy-021')).toBe(false)
    shown.set('legacy-021', new Set())
    focus.syncSessions('legacy-021', new Set())
    expect(focus.showBot('legacy-021', false, true, null, 'bot-1')).toBe(false)
    expect(focus.showBot('legacy-021', false, false, null, 'bot-2')).toBe(true)
    expect(focus.isBotInFront('legacy-021')).toBe(true)
  })
})
