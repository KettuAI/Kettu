import { afterEach, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { TerminalCall, TerminalCallAnswer } from '@shared/terminal-agent'
import { startTestHost, type TestHost } from '../testing/harness'

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

type KettuSettings = HostSettings['mcp']['kettu']

const SETTINGS: HostSettings = {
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
  localizeUpstreamTitles: true,
  sessionTitleConstraints: '',
  thinkingTranslationModel: { mode: 'follow' },
  initialSetupDone: true,
  defaultAgent: null,
  computerUse: DEFAULT_SETTINGS.computerUse,
  downloadService: false,
  botWorkNotifications: false,
}

function withKettu(kettu: Partial<KettuSettings>): HostSettings {
  return { ...SETTINGS, mcp: { ...SETTINGS.mcp, kettu: { ...SETTINGS.mcp.kettu, ...kettu } } }
}

const SWITCHED_OFF: [string, Partial<KettuSettings>][] = [
  ['the terminal group is off', { disabledGroups: ['terminal'] }],
  ['terminal_wait is off', { disabledTools: ['terminal_wait'] }],
  ['terminal_read is off', { disabledTools: ['terminal_read'] }],
]

async function replyRuns(settings = SETTINGS) {
  const calls: TerminalCall[] = []
  const host = await startTestHost({
    settings,
    onTerminalCall: (call): TerminalCallAnswer => {
      calls.push(call)
      return {
        result: { kind: 'terminal', terminal: { id: `t${calls.length}` } },
      } as TerminalCallAnswer
    },
  })
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')
  return {
    host,
    calls,
    follows: async () =>
      (await window.request('agents.list', undefined)).find((agent) => agent.id === 'fake-agent')
        ?.followsTerminals,
    run: () =>
      window.request('sessions.runCommand', { sessionId: id, command: 'ls', notify: true }),
    notices: () =>
      window
        .entries(id)
        .filter((entry) => entry.kind === 'user' && JSON.stringify(entry).includes('I ran this'))
        .length,
    settled: () => window.untilStatus(id, 'ready'),
  }
}

it.each(SWITCHED_OFF)('runs a reply without telling the agent while %s', async (_, off) => {
  const { host, calls, follows, run, notices } = await replyRuns()
  expect(await follows()).toBe(true)

  await host.host.updateSettings(withKettu(off))
  expect(await follows()).toBe(false)
  expect(await run()).toEqual({ terminalId: 't1', notified: false })
  expect(calls.map((call) => call.kind)).toEqual(['reply'])
  expect(notices()).toBe(0)

  await host.host.updateSettings(SETTINGS)
  expect(await follows()).toBe(true)
})

it('tells an agent that can follow, whatever unrelated tools are off', async () => {
  const { host, follows, run, notices, settled } = await replyRuns()
  await host.host.updateSettings(
    withKettu({ off: ['codex'], disabledGroups: ['browser'], disabledTools: ['terminal_input'] }),
  )
  expect(await follows()).toBe(true)
  expect(await run()).toEqual({ terminalId: 't1', notified: true })
  await settled()
  expect(notices()).toBe(1)
})

it('follows what the running process started with, not the setting for its next start', async () => {
  const without = withKettu({ off: ['fake-agent'] })

  const started = await replyRuns()
  await started.host.host.updateSettings(without)
  expect(await started.follows()).toBe(true)
  expect(await started.run()).toEqual({ terminalId: 't1', notified: true })
  await started.settled()
  expect(started.notices()).toBe(1)

  const bare = await replyRuns(without)
  expect(await bare.follows()).toBe(false)
  await bare.host.host.updateSettings(SETTINGS)
  expect(await bare.follows()).toBe(false)
  expect(await bare.run()).toEqual({ terminalId: 't1', notified: false })
  expect(bare.notices()).toBe(0)
})
