// End-to-end host regression tests for Bot main conversation visibility (`bots.show` /
// `sessions.show` -> `SessionManager.showing` -> `open_settings`) covering #7064 and #3825.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { FakeAppServer, turn } from '../testing/fake-app-server'
import { startTestHost, type TestHost } from '../testing/harness'

vi.setConfig({ testTimeout: 60_000 })

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

interface SettingsToolsHandle {
  call(
    caller: { sessionId: string; project: string },
    name: string,
    input: unknown,
  ): Promise<{
    content: Array<{ type: string; text?: string }>
    structuredContent?: Record<string, unknown>
    isError?: boolean
  }>
}

function getSettingsTools(host: TestHost): SettingsToolsHandle {
  return (host.host as unknown as { settingsTools: SettingsToolsHandle }).settingsTools
}

async function startBotHost() {
  const server = new FakeAppServer()
  server.on('turn/start', (_params, self) => {
    const turnId = self.nextTurnId()
    return { turn: turn(turnId) }
  })
  const host = await startTestHost({ fakeAppServer: server })
  hosts.push(host)
  const window = host.connect()
  await window.request('projects.add', { path: host.project })
  const bot = await window.request('bots.create', {
    name: 'Roles Steward',
    handle: 'roles-steward',
    agentId: 'codex',
    grants: [],
  })
  return { host, window, bot }
}

describe('Bot main chat open_settings desktop window matching (#7064)', () => {
  it('opens settings when a desktop window shows the Bot main chat and fails cleanly when none does', async () => {
    const { host, window, bot } = await startBotHost()
    const settingsTools = getSettingsTools(host)
    const { sessionId } = await window.request('bots.sendMain', {
      botId: bot.id,
      text: 'Open custom roles settings',
    })

    // Without bots.show or sessions.show, open_settings reports no desktop window.
    expect(host.host.sessions.showing(sessionId)).toEqual([])
    const noWindow = await settingsTools.call(
      { sessionId, project: host.project },
      'open_settings',
      { id: 'agents.user-roles' },
    )
    expect(noWindow.isError).toBeUndefined()
    expect(noWindow.structuredContent?.opened).toBe(false)
    expect(noWindow.content[0]?.text).toContain('No Kettu desktop window shows this session now')

    // Local desktop window showing the Bot via bots.show opens Settings > Roles > Custom roles.
    await window.request('bots.show', { botId: bot.id, chatSessionId: sessionId })
    expect(host.host.sessions.showing(sessionId)).toHaveLength(1)

    const openedLocal = await settingsTools.call(
      { sessionId, project: host.project },
      'open_settings',
      { id: 'agents.user-roles' },
    )
    expect(openedLocal.structuredContent?.opened).toBe(true)
    expect(
      window.events.some(
        (event) =>
          event.type === 'settings.open' &&
          event.section === 'roles' &&
          event.item === null &&
          event.row === 'roles-custom',
      ),
    ).toBe(true)

    // Resetting the main topic clears stale shownChats on the moved-out session so the new
    // main session immediately matches the foreground window while the retired one does not.
    await window.request('bots.resetMain', { botId: bot.id })
    expect(host.host.sessions.showing(sessionId)).toEqual([])

    const nextMain = await window.request('bots.sendMain', {
      botId: bot.id,
      text: 'Open custom roles in new topic',
    })
    const openedNext = await settingsTools.call(
      { sessionId: nextMain.sessionId, project: host.project },
      'open_settings',
      { id: 'agents.user-roles' },
    )
    expect(openedNext.structuredContent?.opened).toBe(true)

    // Opening a new sibling chat and sending its first message from the showing window binds the
    // new chat session before any follow-up bots.show / sessions.show round-trip arrives.
    const { chatId } = await window.request('bots.newChat', { botId: bot.id })
    await window.request('bots.show', { botId: bot.id })
    const sibling = await window.request('bots.sendChat', {
      botId: bot.id,
      chatId,
      text: 'Open custom roles in sibling chat',
    })
    const openedSibling = await settingsTools.call(
      { sessionId: sibling.sessionId, project: host.project },
      'open_settings',
      { id: 'agents.user-roles' },
    )
    expect(openedSibling.structuredContent?.opened).toBe(true)

    // Leaving the Bot workbench stops matching that desktop window.
    await window.request('bots.show', { botId: null })
    const afterLeave = await settingsTools.call(
      { sessionId: sibling.sessionId, project: host.project },
      'open_settings',
      { id: 'agents.user-roles' },
    )
    expect(afterLeave.structuredContent?.opened).toBe(false)

    // A mobile device (browser absent) viewing the Bot is not a desktop window.
    const phone = host.connect({ id: 'phone-1', name: 'Phone' })
    await phone.request('bots.show', { botId: bot.id, chatSessionId: sibling.sessionId })
    const phoneOnly = await settingsTools.call(
      { sessionId: sibling.sessionId, project: host.project },
      'open_settings',
      { id: 'agents.user-roles' },
    )
    expect(phoneOnly.structuredContent?.opened).toBe(false)

    // A paired remote desktop (browser: true) viewing the Bot receives host-scoped settings.open.
    const remoteDesktop = host.connect({ id: 'desktop-2', name: 'Workstation', browser: true })
    await remoteDesktop.request('bots.show', { botId: bot.id, chatSessionId: sibling.sessionId })
    const openedRemote = await settingsTools.call(
      { sessionId: sibling.sessionId, project: host.project },
      'open_settings',
      { id: 'agents.user-roles' },
    )
    expect(openedRemote.structuredContent?.opened).toBe(true)
    expect(
      remoteDesktop.events.some(
        (event) =>
          event.type === 'settings.open' &&
          event.section === 'roles' &&
          event.row === 'roles-custom',
      ),
    ).toBe(true)

    remoteDesktop.disconnect()
    phone.disconnect()
    const afterDisconnect = await settingsTools.call(
      { sessionId: sibling.sessionId, project: host.project },
      'open_settings',
      { id: 'agents.user-roles' },
    )
    expect(afterDisconnect.structuredContent?.opened).toBe(false)
  })
})
