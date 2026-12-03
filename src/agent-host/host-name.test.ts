// Tests AgentHost local hostName propagation from HostSettings, fallback to os.hostname(),
// and live rename updates without restarting the host.

import os from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_BOT_LIMITS } from '@shared/bots'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { BotManager } from './bots/manager'
import type { SessionDispatcher } from './session-dispatcher'
import { startTestHost, type TestHost } from './testing/harness'

vi.setConfig({ testTimeout: 60_000 })

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

function makeHostSettings(overrides: Partial<HostSettings> = {}): HostSettings {
  return {
    locale: 'en',
    agents: { 'fake-agent': { enabled: true } },
    addedAgents: DEFAULT_SETTINGS.addedAgents,
    disabledAgents: DEFAULT_SETTINGS.disabledAgents,
    proxy: DEFAULT_SETTINGS.proxy,
    git: DEFAULT_SETTINGS.git,
    mcp: DEFAULT_SETTINGS.mcp,
    marketplace: DEFAULT_SETTINGS.marketplace,
    startModes: DEFAULT_SETTINGS.startModes,
    idleSessions: DEFAULT_SETTINGS.idleSessions,
    workflow: DEFAULT_SETTINGS.workflow,
    startedSessions: DEFAULT_SETTINGS.startedSessions,
    usage: { fromComputer: false },
    sessionTitles: true,
    promptSuggestions: true,
    continueAfterLimit: true,
    agentPasswords: false,
    lightModel: { mode: 'small' },
    thinkingTranslationModel: { mode: 'follow' },
    initialSetupDone: true,
    defaultAgent: null,
    computerUse: DEFAULT_SETTINGS.computerUse,
    downloadService: false,
    ...overrides,
  }
}

function internalsOf(host: TestHost) {
  return host.host as unknown as {
    settings: HostSettings
    dispatcher: SessionDispatcher
    bots: BotManager
    sessions: { markBotContextDirty(sessionId: string): void }
  }
}

describe('AgentHost custom hostName via HostSettings', () => {
  it('uses trimmed HostSettings.hostName on startup and falls back to os.hostname() when unset or blank', async () => {
    const customHost = await startTestHost({
      settings: makeHostSettings({ hostName: '  My-PC  ' }),
    })
    hosts.push(customHost)
    const customPort = customHost.connect()

    const customBotTargets = await customPort.request('bots.listTargets', undefined)
    expect(customBotTargets.targets.find((t) => t.hostId === null)?.name).toBe('My-PC')

    const customDispatcherTargets = await internalsOf(customHost).dispatcher.listTargets()
    expect(customDispatcherTargets.find((t) => t.hostId === null)?.name).toBe('My-PC')

    const blankHost = await startTestHost({
      settings: makeHostSettings({ hostName: '   ' }),
    })
    hosts.push(blankHost)
    const blankPort = blankHost.connect()

    const blankBotTargets = await blankPort.request('bots.listTargets', undefined)
    expect(blankBotTargets.targets.find((t) => t.hostId === null)?.name).toBe(os.hostname())

    const blankDispatcherTargets = await internalsOf(blankHost).dispatcher.listTargets()
    expect(blankDispatcherTargets.find((t) => t.hostId === null)?.name).toBe(os.hostname())
  })

  it('propagates live hostName renames and resets without restart, refreshes Bot context, and emits bot.targetsChanged', async () => {
    const testHost = await startTestHost({
      settings: makeHostSettings({ hostName: null }),
    })
    hosts.push(testHost)
    const port = testHost.connect()

    const initialTargets = await port.request('bots.listTargets', undefined)
    expect(initialTargets.targets.find((t) => t.hostId === null)?.name).toBe(os.hostname())

    const bot = await port.request('bots.create', {
      name: 'Ops Bot',
      handle: 'ops',
      description: 'Checks host names',
      avatar: { kind: 'preset', preset: 'architect', palette: 'fox' },
      agentId: 'fake-agent',
      model: null,
      grants: [{ kind: 'computer', hostId: null, level: 'read' }],
      limits: { ...DEFAULT_BOT_LIMITS },
      roleMarkdown: '',
    })

    const { sessionId: mainSessionId } = await port.request('bots.sendMain', {
      botId: bot.id,
      text: 'Hello',
    })
    const markDirtySpy = vi.spyOn(internalsOf(testHost).sessions, 'markBotContextDirty')

    const countTargetEvents = (): number =>
      port.events.filter((e) => e.type === 'bot.targetsChanged').length

    // Live rename from OS hostname to custom name.
    const current = internalsOf(testHost).settings
    await testHost.host.updateSettings({ ...current, hostName: 'Workstation-01' })

    expect(countTargetEvents()).toBe(1)
    expect(markDirtySpy).toHaveBeenCalledWith(mainSessionId)

    const renamedBotTargets = await port.request('bots.listTargets', undefined)
    expect(renamedBotTargets.targets.find((t) => t.hostId === null)?.name).toBe('Workstation-01')

    const renamedDispatcherTargets = await internalsOf(testHost).dispatcher.listTargets()
    expect(renamedDispatcherTargets.find((t) => t.hostId === null)?.name).toBe('Workstation-01')

    const preamble = await internalsOf(testHost).bots.mainContextPreamble(bot.id)
    expect(preamble).toContain('- Workstation-01 [Home Host (local),')

    // Unrelated setting update with identical effective hostName must not emit a duplicate event.
    await testHost.host.updateSettings({
      ...internalsOf(testHost).settings,
      hostName: '  Workstation-01  ',
      sessionTitles: false,
    })
    expect(countTargetEvents()).toBe(1)

    // Clearing custom hostName back to null falls back immediately to os.hostname().
    await testHost.host.updateSettings({
      ...internalsOf(testHost).settings,
      hostName: null,
    })
    expect(countTargetEvents()).toBe(2)

    const resetBotTargets = await port.request('bots.listTargets', undefined)
    expect(resetBotTargets.targets.find((t) => t.hostId === null)?.name).toBe(os.hostname())

    const resetPreamble = await internalsOf(testHost).bots.mainContextPreamble(bot.id)
    expect(resetPreamble).toContain(`- ${os.hostname()} [Home Host (local),`)
  })
})
