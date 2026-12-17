import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { AgentId, ConfigOption, StopReason } from '@shared/thread'
import type { AgentManager } from '../agents'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager, type SessionEvents } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'

const CLAUDE_MODES: ConfigOption = {
  id: 'mode',
  name: 'Mode',
  category: 'mode',
  type: 'select',
  value: 'default',
  choices: [
    { value: 'plan', name: 'Plan' },
    { value: 'default', name: 'Default' },
    { value: 'acceptEdits', name: 'Accept edits' },
    { value: 'bypassPermissions', name: 'Full access' },
  ],
}

const CODEX_MODES: ConfigOption = {
  id: 'mode',
  name: 'Mode',
  category: 'mode',
  type: 'select',
  value: 'auto',
  choices: [
    { value: 'read-only', name: 'Read-only' },
    { value: 'auto', name: 'Auto' },
    { value: 'agent-full-access', name: 'Full access' },
  ],
}

function makeStatus(id: AgentId, name: string, harnessId: 'claude-code' | 'codex'): AgentStatus {
  return {
    id,
    name,
    harnessId,
    harnessName: harnessId === 'codex' ? 'Codex' : 'Claude Code',
    isDefault: id === harnessId,
    hidden: false,
    apiKey: null,
    state: 'ready',
    version: '1.0.0',
    package: { name: harnessId, version: '1.0.0', installed: true },
    capabilities: {
      loadSession: true,
      closeSession: true,
      prompt: { image: false, audio: false, embeddedContext: false },
    },
    limits: [],
    error: null,
  } as unknown as AgentStatus
}

describe('unified child session and delegation nesting rules (#6826)', () => {
  let tmpDir: string
  let projectDir: string
  let otherProjectDir: string
  const managers: SessionManager[] = []

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-delegate-nesting-'))
    projectDir = path.join(tmpDir, 'project-a')
    otherProjectDir = path.join(tmpDir, 'project-b')
    await mkdir(projectDir, { recursive: true })
    await mkdir(otherProjectDir, { recursive: true })
  })

  afterEach(async () => {
    for (const m of managers.splice(0)) {
      m.shutdown()
      await m.flush()
    }
    await rm(tmpDir, { recursive: true, force: true })
  })

  function createHarness() {
    let nextAcp = 0
    const archivedProjects = new Set<string>()

    const makeRuntime = (agentId: AgentId) => {
      const modes = agentId === 'codex' ? CODEX_MODES : CLAUDE_MODES
      const connection = {
        isClosed: false,
        closed: new Promise<void>(() => {}),
        register: () => {},
        unregister: () => {},
        newSession: async () => ({
          sessionId: `acp-${agentId}-${++nextAcp}`,
          config: [modes],
          commands: [],
        }),
        loadSession: async () => ({ config: [modes], commands: [] }),
        setConfigOption: async (_sessionId: string, _optionId: string, value: string) => [
          { ...modes, value },
        ],
        prompt: async () => ({ stopReason: 'end_turn' as StopReason, tokens: null, models: [] }),
        cancel: async () => {},
        closeSession: async () => {},
      }
      return {
        agentId,
        init: {
          capabilities: {
            loadSession: true,
            closeSession: true,
            prompt: { image: false, audio: false, embeddedContext: false },
          },
        },
        connection,
      }
    }

    const runtimes = new Map<AgentId, ReturnType<typeof makeRuntime>>()
    const runtimeOf = (agentId: AgentId) => {
      let rt = runtimes.get(agentId)
      if (!rt) {
        rt = makeRuntime(agentId)
        runtimes.set(agentId, rt)
      }
      return rt
    }

    const sessions = new SessionManager({
      platform: 'darwin',
      agents: {
        has: () => true,
        isDisabled: () => false,
        assertEnabled: () => {},
        runningConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_agentId: string, config: unknown[]) => config,
        status: (agentId: AgentId) => ({
          capabilities: runtimeOf(agentId).init.capabilities,
          limits: [],
        }),
        whileOpening: (_agentId: string, start: Promise<unknown>) => start,
        runtime: (agentId: AgentId) => runtimeOf(agentId),
        ensureReady: async (agentId: AgentId) => runtimeOf(agentId),
        name: (agentId: AgentId) => (agentId === 'codex' ? 'Codex' : 'Claude Code'),
        signedIn: () => {},
        authRequired: () => {},
        hasContext: () => false,
        refreshLimits: async () => {},
      } as unknown as AgentManager,
      projects: {
        list: () => [],
        find: (folder: string) =>
          archivedProjects.has(folder) ? { path: folder, archivedAt: 1700000000 } : undefined,
        findPrimary: (folder: string) =>
          archivedProjects.has(folder) ? { path: folder, archivedAt: 1700000000 } : undefined,
        resolveDirectory: async (folder: string) => folder,
        add: async () => {},
      } as unknown as Projects,
      scratch: { contains: () => false } as unknown as ScratchFolders,
      file: sessionsFile(tmpDir, () => {}),
      returned: returnedFile(tmpDir, () => {}),
      portOpen: () => false,
      threads: null,
      reportsDir: path.join(tmpDir, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events: new Proxy({} as SessionEvents, { get: () => () => {} }),
      settings: () => DEFAULT_SETTINGS as unknown as HostSettings,
    })
    managers.push(sessions)

    const statuses: AgentStatus[] = [
      makeStatus('claude-code', 'Claude Code', 'claude-code'),
      makeStatus('codex', 'Codex', 'codex'),
    ]

    return {
      sessions,
      statuses,
      archiveProject: (folder: string) => archivedProjects.add(folder),
    }
  }

  it('allows top-level user sessions with startedBy provenance to delegate and create child sessions', async () => {
    const { sessions, statuses } = createHarness()
    await sessions.load()

    const caller = await sessions.create({
      agentId: 'claude-code',
      projectPath: projectDir,
    })
    // Cross-project start_session creates a top-level user session (`parentId: null`) with `startedBy`.
    const launchedId = await sessions.startFromTool(caller.id, {
      projectPath: otherProjectDir,
      prompt: 'Work on project B',
      options: {},
      report: false,
    })
    const launchedInfo = sessions.sessionInfo(launchedId)
    expect(launchedInfo?.origin).toBe('user')
    expect(launchedInfo?.parentId).toBeNull()
    expect(launchedInfo?.startedBy).toBe(caller.id)

    const delegateList = await sessions.delegateAgents(launchedId, statuses)
    expect(delegateList.canDelegate).toBe(true)
    expect(delegateList.reason).toBeUndefined()
    expect(delegateList.agents.map((a) => a.id)).toEqual(['claude-code', 'codex'])

    const delegatedChild = await sessions.delegate(
      {
        sessionId: launchedId,
        agentId: 'codex',
        content: [{ type: 'text', text: 'Run tests' }],
      },
      statuses,
    )
    expect(delegatedChild.parentId).toBe(launchedId)

    const preparedChild = await sessions.prepare(
      { agentId: 'claude-code', projectPath: otherProjectDir, parentId: launchedId },
      'win-1',
    )
    expect(preparedChild.parentId).toBe(launchedId)

    const sidebarChild = await sessions.create({
      agentId: 'claude-code',
      projectPath: otherProjectDir,
      parentId: launchedId,
      preparedId: preparedChild.id,
    })
    expect(sidebarChild.parentId).toBe(launchedId)
  })

  it('blocks child sessions (parentId !== null) from both delegation and nested child creation', async () => {
    const { sessions, statuses } = createHarness()
    await sessions.load()

    const root = await sessions.create({
      agentId: 'claude-code',
      projectPath: projectDir,
    })
    const manualChild = await sessions.create({
      agentId: 'claude-code',
      projectPath: projectDir,
      parentId: root.id,
    })
    const delegatedChild = await sessions.delegate(
      {
        sessionId: root.id,
        agentId: 'codex',
        content: [{ type: 'text', text: 'Inspect module' }],
      },
      statuses,
    )

    for (const child of [manualChild, delegatedChild]) {
      const list = await sessions.delegateAgents(child.id, statuses)
      expect(list).toEqual({ canDelegate: false, reason: 'nested_session', agents: [] })

      await expect(
        sessions.delegate(
          {
            sessionId: child.id,
            agentId: 'codex',
            content: [{ type: 'text', text: 'Nested delegate' }],
          },
          statuses,
        ),
      ).rejects.toMatchObject({ name: 'HostError', code: 'restricted' })

      await expect(
        sessions.prepare({ agentId: 'codex', projectPath: projectDir, parentId: child.id }, 'win'),
      ).rejects.toMatchObject({ name: 'HostError', code: 'restricted' })

      await expect(
        sessions.create({
          agentId: 'codex',
          projectPath: projectDir,
          parentId: child.id,
        }),
      ).rejects.toMatchObject({ name: 'HostError', code: 'restricted' })

      // Even internal tool starts cannot attach a grandchild under a child session.
      await expect(
        sessions.create({
          agentId: 'codex',
          projectPath: projectDir,
          parentId: child.id,
          startedBy: child.id,
        }),
      ).rejects.toMatchObject({ name: 'HostError', code: 'restricted' })
    }
  })

  it('enforces not_user_session, archived, and project_archived consistently across delegate and child creation', async () => {
    const { sessions, statuses, archiveProject } = createHarness()
    await sessions.load()

    // 1. Non-user origin (`bot_work`): rejected by delegateAgents/delegate and manual create/prepare,
    //    while top-level bot_work can still spawn a same-project tool child via startFromTool.
    const botWork = await sessions.create({
      agentId: 'claude-code',
      projectPath: projectDir,
      bot: {
        botId: 'bot-1',
        role: 'work',
        requestId: 'req-1',
        homeHostId: null,
        botName: 'Helper',
        botHandle: 'helper',
        sourceKind: 'main',
      },
    })
    expect(await sessions.delegateAgents(botWork.id, statuses)).toEqual({
      canDelegate: false,
      reason: 'not_user_session',
      agents: [],
    })
    await expect(
      sessions.prepare({ agentId: 'codex', projectPath: projectDir, parentId: botWork.id }, 'win'),
    ).rejects.toMatchObject({ name: 'HostError', code: 'restricted' })
    await expect(
      sessions.create({ agentId: 'codex', projectPath: projectDir, parentId: botWork.id }),
    ).rejects.toMatchObject({ name: 'HostError', code: 'restricted' })

    const botToolChildId = await sessions.startFromTool(botWork.id, {
      prompt: 'Bot sub-task',
      options: {},
      report: false,
    })
    expect(sessions.sessionInfo(botToolChildId)?.parentId).toBe(botWork.id)

    // 2. Archived session: rejected across delegateAgents, delegate, prepare, and create (even with a stale preparedId).
    const toArchive = await sessions.create({
      agentId: 'claude-code',
      projectPath: projectDir,
    })
    const stalePrepared = await sessions.prepare(
      { agentId: 'codex', projectPath: projectDir, parentId: toArchive.id },
      'win-archive',
    )
    await sessions.archive(toArchive.id)

    expect(await sessions.delegateAgents(toArchive.id, statuses)).toEqual({
      canDelegate: false,
      reason: 'archived',
      agents: [],
    })
    await expect(
      sessions.prepare(
        { agentId: 'codex', projectPath: projectDir, parentId: toArchive.id },
        'win-archive',
      ),
    ).rejects.toMatchObject({ name: 'HostError', code: 'restricted' })
    await expect(
      sessions.create({
        agentId: 'codex',
        projectPath: projectDir,
        parentId: toArchive.id,
        preparedId: stalePrepared.id,
      }),
    ).rejects.toMatchObject({ name: 'HostError', code: 'restricted' })

    // 3. Archived project: rejected across delegateAgents, delegate, prepare, and create.
    const inArchivedProj = await sessions.create({
      agentId: 'claude-code',
      projectPath: otherProjectDir,
    })
    archiveProject(otherProjectDir)

    expect(await sessions.delegateAgents(inArchivedProj.id, statuses)).toEqual({
      canDelegate: false,
      reason: 'project_archived',
      agents: [],
    })
    await expect(
      sessions.delegate(
        {
          sessionId: inArchivedProj.id,
          agentId: 'codex',
          content: [{ type: 'text', text: 'Work' }],
        },
        statuses,
      ),
    ).rejects.toMatchObject({ name: 'HostError', code: 'restricted' })
    await expect(
      sessions.prepare(
        { agentId: 'codex', projectPath: otherProjectDir, parentId: inArchivedProj.id },
        'win-proj',
      ),
    ).rejects.toMatchObject({ name: 'HostError', code: 'restricted' })
    await expect(
      sessions.create({
        agentId: 'codex',
        projectPath: otherProjectDir,
        parentId: inArchivedProj.id,
      }),
    ).rejects.toMatchObject({ name: 'HostError', code: 'restricted' })
  })
})
