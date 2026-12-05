// Regression tests for KettuAI/Kettu#3489: opening and inspecting historical sessions whose added
// multi-account agent profile (e.g. `antigravity~1`, `claude-code~work`) was later removed.

import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { AgentId } from '@shared/thread'
import { AgentManager } from '../agents'
import { CLAUDE_CODE } from '../agents/claude-code'
import { Diagnostics } from '../diagnostics'
import { EnvironmentService } from '../shell-env'
import { startTestHost, type TestHost } from '../testing/harness'
import { tempFolder } from '../testing/temp'

const REMOVED_PROFILE: AgentId = 'antigravity~1'

const hosts: TestHost[] = []

afterEach(async () => {
  while (hosts.length > 0) await hosts.pop()!.stop()
})

function makeSettings(
  addedAgents: HostSettings['addedAgents'],
  agents: HostSettings['agents'] = {
    antigravity: { enabled: true },
    'fake-agent': { enabled: true },
  },
): HostSettings {
  return {
    locale: 'en',
    initialSetupDone: true,
    agents,
    addedAgents,
    disabledAgents: [],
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
    defaultAgent: null,
    computerUse: DEFAULT_SETTINGS.computerUse,
    downloadService: false,
  }
}

describe('opening sessions after removing an added agent profile (#3489)', () => {
  it('opens stored transcripts, inspects outputs/outline/agentFolder, blocks sends cleanly, and allows switching agents after removal and restart', async () => {
    const userDataPath = await tempFolder('kettu-removed-profile-data-')
    const projectDir = await tempFolder('kettu-removed-profile-proj-')
    const profileDir = path.join(userDataPath, 'profiles', 'antigravity-1')
    await mkdir(profileDir, { recursive: true })

    const withProfile = makeSettings([
      { id: REMOVED_PROFILE, name: 'Account 1', configDir: profileDir, created: true },
    ])
    const withoutProfile = makeSettings([])

    const host1 = await startTestHost({
      userDataPath,
      projectDir,
      fakeAs: ['antigravity'],
      agentEnv: { FAKE_AGENT_VERSION: '1.5.20' },
      settings: withProfile,
      sessionTimings: { flushMs: 5 },
    })
    hosts.push(host1)
    const win1 = host1.connect()

    const created = await win1.request('sessions.create', {
      agentId: REMOVED_PROFILE,
      projectPath: host1.project,
    })
    await win1.open(created.id)
    await win1.untilStatus(created.id, 'ready')

    await win1.request('sessions.prompt', {
      sessionId: created.id,
      content: [{ type: 'text', text: 'Remember this transcript' }],
    })
    await win1.untilEntry(created.id, (entry) => entry.kind === 'turn_end')
    await win1.untilStatus(created.id, 'ready')

    // Remove the added agent profile live via settings update.
    await host1.host.updateSettings(withoutProfile)

    // Opening the stored session immediately after removal must succeed without Unknown agent.
    const liveReopened = await win1.request('sessions.open', { sessionId: created.id })
    expect(liveReopened.session.agentId).toBe(REMOVED_PROFILE)
    expect(liveReopened.session.status).toBe('closed')
    expect(liveReopened.session.sideChat?.route).toBe('none')
    expect(liveReopened.entries.some((entry) => entry.kind === 'user')).toBe(true)
    expect(liveReopened.entries.some((entry) => entry.kind === 'agent')).toBe(true)

    await host1.stop()

    // Restart the host without the removed added agent configured at all.
    const host2 = await startTestHost({
      userDataPath,
      projectDir,
      fakeAs: ['antigravity'],
      agentEnv: { FAKE_AGENT_VERSION: '1.5.20' },
      settings: withoutProfile,
      sessionTimings: { flushMs: 5 },
    })
    hosts.push(host2)
    const win2 = host2.connect()

    const reopened = await win2.request('sessions.open', { sessionId: created.id })
    expect(reopened.session.id).toBe(created.id)
    expect(reopened.session.agentId).toBe(REMOVED_PROFILE)
    expect(reopened.session.status).toBe('closed')
    expect(reopened.session.error).toBeNull()
    expect(reopened.entries.some((entry) => entry.kind === 'user')).toBe(true)
    expect(reopened.entries.some((entry) => entry.kind === 'agent')).toBe(true)

    // Sibling inspection endpoints must also succeed cleanly.
    const snap = await win2.request('sessions.snapshot', { sessionId: created.id })
    expect(snap.entries.length).toBe(reopened.entries.length)
    const outputs = await win2.request('sessions.outputs', { sessionId: created.id })
    expect(outputs).toBeDefined()
    const outline = await win2.request('sessions.outline', { sessionId: created.id })
    expect(outline.entries.length).toBeGreaterThan(0)
    await expect(
      win2.request('sessions.show', { sessionIds: [created.id] }),
    ).resolves.toBeUndefined()
    const folder = await win2.request('files.agentFolder', { sessionId: created.id })
    expect(typeof folder === 'string' || folder === null).toBe(true)

    // Trying to send, queue, or retry on the removed agent must fail cleanly as agent_unavailable.
    await expect(
      win2.request('sessions.prompt', {
        sessionId: created.id,
        content: [{ type: 'text', text: 'Cannot continue on removed profile' }],
      }),
    ).rejects.toMatchObject({ code: 'agent_unavailable' })
    await expect(
      win2.request('sessions.queue', {
        sessionId: created.id,
        content: [{ type: 'text', text: 'Cannot queue on removed profile' }],
      }),
    ).rejects.toMatchObject({ code: 'agent_unavailable' })
    await expect(win2.request('sessions.retry', { sessionId: created.id })).rejects.toMatchObject({
      code: 'agent_unavailable',
    })

    // Switching to another configured agent still hands over the preserved transcript cleanly.
    await win2.open(created.id)
    const turnsBeforeSwitch = win2
      .entries(created.id)
      .filter((entry) => entry.kind === 'turn_end').length
    await win2.request('sessions.switchAgent', {
      sessionId: created.id,
      agentId: 'fake-agent',
      content: [{ type: 'text', text: 'Continue with another agent' }],
    })
    await win2.until(
      () =>
        win2.entries(created.id).filter((entry) => entry.kind === 'turn_end').length >
        turnsBeforeSwitch,
    )
    await win2.untilStatus(created.id, 'ready')
    const afterSwitch = await win2.request('sessions.snapshot', { sessionId: created.id })
    expect(afterSwitch.session.agentId).toBe('fake-agent')
    expect(afterSwitch.entries.some((entry) => entry.kind === 'takeover')).toBe(true)
  })

  it('opens an archived or uncached session of a removed added agent in closed state without entering a failed Retry loop', async () => {
    const userDataPath = await tempFolder('kettu-removed-empty-data-')
    const projectDir = await tempFolder('kettu-removed-empty-proj-')
    const profileDir = path.join(userDataPath, 'profiles', 'antigravity-1')
    await mkdir(profileDir, { recursive: true })

    const withProfile = makeSettings([
      { id: REMOVED_PROFILE, name: 'Account 1', configDir: profileDir, created: true },
    ])
    const withoutProfile = makeSettings([])

    const host1 = await startTestHost({
      userDataPath,
      projectDir,
      fakeAs: ['antigravity'],
      agentEnv: { FAKE_AGENT_VERSION: '1.5.20' },
      settings: withProfile,
      sessionTimings: { flushMs: 5 },
    })
    hosts.push(host1)
    const win1 = host1.connect()

    // Session 1: archived after a real turn.
    const archivedSession = await win1.request('sessions.create', {
      agentId: REMOVED_PROFILE,
      projectPath: host1.project,
    })
    await win1.open(archivedSession.id)
    await win1.untilStatus(archivedSession.id, 'ready')
    await win1.request('sessions.prompt', {
      sessionId: archivedSession.id,
      content: [{ type: 'text', text: 'Archived message' }],
    })
    await win1.untilEntry(archivedSession.id, (entry) => entry.kind === 'turn_end')
    await win1.untilStatus(archivedSession.id, 'ready')
    await win1.request('sessions.archive', { sessionId: archivedSession.id })

    // Session 2: created without any messages stored in the thread table.
    const emptySession = await win1.request('sessions.create', {
      agentId: REMOVED_PROFILE,
      projectPath: host1.project,
    })
    await win1.open(emptySession.id)
    await win1.untilStatus(emptySession.id, 'ready')

    await host1.stop()

    const host2 = await startTestHost({
      userDataPath,
      projectDir,
      fakeAs: ['antigravity'],
      agentEnv: { FAKE_AGENT_VERSION: '1.5.20' },
      settings: withoutProfile,
      sessionTimings: { flushMs: 5 },
    })
    hosts.push(host2)
    const win2 = host2.connect()

    const openedArchived = await win2.request('sessions.open', { sessionId: archivedSession.id })
    expect(openedArchived.session.status).toBe('closed')
    expect(openedArchived.session.error).toBeNull()
    expect(openedArchived.entries.some((entry) => entry.kind === 'user')).toBe(true)

    const openedEmpty = await win2.request('sessions.open', { sessionId: emptySession.id })
    expect(openedEmpty.session.status).toBe('closed')
    expect(openedEmpty.session.error).toBeNull()
    expect(openedEmpty.entries).toEqual([])

    // Even an uncached removed-agent session can be handed over to another configured agent.
    await win2.open(emptySession.id)
    await win2.request('sessions.switchAgent', {
      sessionId: emptySession.id,
      agentId: 'fake-agent',
      content: [{ type: 'text', text: 'Take over uncached session' }],
    })
    await win2.untilEntry(emptySession.id, (entry) => entry.kind === 'turn_end')
    await win2.untilStatus(emptySession.id, 'ready')
    const afterEmptySwitch = await win2.request('sessions.snapshot', { sessionId: emptySession.id })
    expect(afterEmptySwitch.session.agentId).toBe('fake-agent')
  })

  it('sets sideChat.route to none and rejects own-agent sideAsk cleanly for a removed claude-code profile', async () => {
    const userDataPath = await tempFolder('kettu-removed-claude-data-')
    const projectDir = await tempFolder('kettu-removed-claude-proj-')
    const profileDir = path.join(userDataPath, 'profiles', 'claude-work')
    await mkdir(profileDir, { recursive: true })

    const removedClaude: AgentId = 'claude-code~work'
    const withProfile = makeSettings(
      [{ id: removedClaude, name: 'Work Claude', configDir: profileDir, created: true }],
      { 'claude-code': { enabled: true }, 'fake-agent': { enabled: true } },
    )
    const withoutProfile = makeSettings([], {
      'claude-code': { enabled: true },
      'fake-agent': { enabled: true },
    })

    const host1 = await startTestHost({
      userDataPath,
      projectDir,
      fakeAs: ['claude-code'],
      settings: withProfile,
      sessionTimings: { flushMs: 5 },
    })
    hosts.push(host1)
    const win1 = host1.connect()

    const created = await win1.request('sessions.create', {
      agentId: removedClaude,
      projectPath: host1.project,
    })
    await win1.open(created.id)
    await win1.untilStatus(created.id, 'ready')
    await win1.request('sessions.prompt', {
      sessionId: created.id,
      content: [{ type: 'text', text: 'Saved Claude turn' }],
    })
    await win1.untilEntry(created.id, (entry) => entry.kind === 'turn_end')
    await win1.untilStatus(created.id, 'ready')
    await host1.stop()

    const host2 = await startTestHost({
      userDataPath,
      projectDir,
      fakeAs: ['claude-code'],
      settings: withoutProfile,
      sessionTimings: { flushMs: 5 },
    })
    hosts.push(host2)
    const win2 = host2.connect()

    const opened = await win2.request('sessions.open', { sessionId: created.id })
    expect(opened.session.status).toBe('closed')
    expect(opened.session.sideChat?.route).toBe('none')
    expect(opened.entries.some((entry) => entry.kind === 'user')).toBe(true)

    await expect(
      win2.request('sessions.sideAsk', { sessionId: created.id, question: 'What happened?' }),
    ).rejects.toMatchObject({ code: 'agent_unavailable' })
  })

  it('falls back to the harness driver in AgentManager.restoreConfig when an added agent was removed', async () => {
    const root = await tempFolder('kettu-restore-config-')
    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const nodeRuntime = { command: process.execPath, env: {} }
    const settings = makeSettings([], { 'claude-code': { enabled: true } })

    const agents = new AgentManager({
      catalog: [CLAUDE_CODE],
      platform,
      nodeRuntime,
      appVersion: '0.0.0-test',
      env: new EnvironmentService({
        platform,
        nodeRuntime,
        baseEnv: { PATH: '', HOME: root },
        resolve: async ({ baseEnv }) => ({
          env: baseEnv,
          source: 'inherited',
          shell: null,
          durationMs: 0,
          warning: null,
        }),
        probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
      }),
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          throw new Error('not expected to launch')
        },
      },
      settings: () => settings,
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    // `claude-code~work` is not in addedAgents, so it has no slot of its own; restoreConfig
    // should use Claude Code's harness driver instead of throwing Unknown agent.
    const restored = agents.restoreConfig('claude-code~work', [], { ultracode: true })
    expect(restored.some((option) => option.id === '__ultracode' && option.value === true)).toBe(
      true,
    )

    // Unknown harness not present in the catalog falls back to returning a shallow copy cleanly.
    expect(agents.restoreConfig('antigravity~1', [])).toEqual([])
    expect(await agents.readConfig('antigravity~1', root)).toBeNull()
  })
})
