import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import { EXTERNAL_MCP_STARTER } from '@shared/external-mcp'
import type { HostBridgeTarget } from '@shared/host-dispatch'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { AgentId, ConfigOption, StopReason } from '@shared/thread'
import type { AgentManager } from '../agents'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import type { SessionDispatcher } from '../session-dispatcher'
import { SessionTools } from '../session-tools'
import type { SessionToolsDeps } from '../session-tools/types'
import { SessionManager } from '../sessions'
import type { SessionEvents } from './deps'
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
    { value: 'workspace-write', name: 'Workspace write' },
    { value: 'agent', name: 'Agent' },
    { value: 'agent-full-access', name: 'Full access' },
  ],
}

const AGY_MODES: ConfigOption = {
  id: 'mode',
  name: 'Mode',
  category: 'mode',
  type: 'select',
  value: 'auto',
  choices: [
    { value: 'plan', name: 'Plan' },
    { value: 'default', name: 'Default' },
    { value: 'accept-edits', name: 'Accept edits' },
    { value: 'auto', name: 'Auto' },
    { value: 'dangerously-skip-permissions', name: 'Full access' },
  ],
}

const OPENCODE_MODES: ConfigOption = {
  id: 'mode',
  name: 'Mode',
  category: 'mode',
  type: 'select',
  value: 'build',
  choices: [
    { value: 'default', name: 'Default' },
    { value: 'plan', name: 'Plan' },
    { value: 'build', name: 'Build' },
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

  it('tracks isDirectUserSessionTurn strictly per active human turn and creates detached top-level sessions with no parent/report chain (#7787)', async () => {
    let promptGate: { sessionId: string; release: () => void } | null = null
    const promptLog: Array<{ acpSessionId: string; text: string }> = []
    const acpToKettu = new Map<string, string>()

    let nextAcp = 0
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
        prompt: async (acpSessionId: string, blocks: Array<{ type: string; text?: string }>) => {
          const text = blocks.map((b) => b.text ?? '').join('')
          promptLog.push({ acpSessionId, text })
          const kettuId = acpToKettu.get(acpSessionId)
          if (promptGate && kettuId === promptGate.sessionId) {
            await new Promise<void>((resolve) => {
              const prev = promptGate!.release
              promptGate = {
                sessionId: kettuId,
                release: () => {
                  prev()
                  resolve()
                },
              }
            })
          }
          return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
        },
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
        find: () => undefined,
        findPrimary: () => undefined,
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
    await sessions.load()

    const root = await sessions.create({
      agentId: 'claude-code',
      projectPath: projectDir,
    })
    await sessions.setConfigOption(root.id, 'mode', 'bypassPermissions')
    const rootInfo = sessions.sessionInfo(root.id)
    expect(rootInfo?.acpSessionId).toBeTruthy()
    acpToKettu.set(rootInfo!.acpSessionId!, root.id)

    // 1. Idle top-level session has isDirectUserSessionTurn = false; active human prompt sets it true.
    expect(sessions.isDirectUserSessionTurn(root.id)).toBe(false)
    promptGate = {
      sessionId: root.id,
      release: () => {},
    }
    const rootPromptCount = promptLog.length
    await sessions.prompt(root.id, [{ type: 'text', text: 'Start an independent topic' }])
    await vi.waitFor(() => expect(promptLog.length).toBeGreaterThan(rootPromptCount))
    expect(sessions.isDirectUserSessionTurn(root.id)).toBe(true)

    // 2. Top-level session calls startFromTool with detach: true (even with report: true passed):
    //    produces an independent top-level session with parentId: null, startedBy: null, and NO report wakeup.
    const detachedFromTopId = await sessions.startFromTool(root.id, {
      prompt: 'Standalone topic from top-level',
      title: 'Standalone Top',
      options: {},
      report: true,
      detach: true,
    })
    const detachedFromTop = sessions.sessionInfo(detachedFromTopId)
    expect(detachedFromTop?.origin).toBe('user')
    expect(detachedFromTop?.parentId).toBeNull()
    expect(detachedFromTop?.startedBy).toBeNull()
    expect(sessions.startedBy(root.id).map((s) => s.id)).not.toContain(detachedFromTopId)
    // Detached session created by a Full-access top-level user preserves top-level inheritance ceiling.
    expect((await sessions.toolMode(detachedFromTopId))?.id).toBe('bypassPermissions')

    // Finish root's human turn and wait for detached session's opening turn to complete.
    promptGate.release()
    promptGate = null
    await vi.waitFor(async () => {
      expect((await sessions.snapshot(root.id)).session.status).toBe('ready')
      expect((await sessions.snapshot(detachedFromTopId)).session.status).toBe('ready')
    })
    expect(sessions.isDirectUserSessionTurn(root.id)).toBe(false)

    // Detached opening turn NEVER woke or reported back to root.
    const rootEntriesAfterDetached = (await sessions.snapshot(root.id)).entries
    expect(
      rootEntriesAfterDetached.some(
        (entry) => entry.kind === 'user' && entry.from?.sessionId === detachedFromTopId,
      ),
    ).toBe(false)

    // 3. Derived child session: opening delegated turn is NOT a direct user turn, inter-session
    //    follow-up is NOT a direct user turn, and a human follow-up IS a direct user turn.
    const childId = await sessions.startFromTool(root.id, {
      prompt: 'Delegated child task',
      options: {},
      report: false,
    })
    await vi.waitFor(async () => {
      expect((await sessions.snapshot(childId)).session.status).toBe('ready')
    })
    const childInfo = sessions.sessionInfo(childId)
    expect(childInfo?.startedBy).toBe(root.id)
    expect(childInfo?.parentId).toBe(root.id)
    acpToKettu.set(childInfo!.acpSessionId!, childId)

    // 3a. Inter-session prompt from parent keeps isDirectUserSessionTurn = false and cross-scope.
    promptGate = { sessionId: childId, release: () => {} }
    const beforeInterSession = promptLog.length
    await sessions.sendFromTool(
      childId,
      'Parent follow-up',
      { sessionId: root.id, title: 'Root', report: false },
      false,
    )
    await vi.waitFor(() => expect(promptLog.length).toBeGreaterThan(beforeInterSession))
    expect(sessions.isDirectUserSessionTurn(childId)).toBe(false)
    expect(sessions.inheritanceScope(childId)).toBe('cross-scope')
    promptGate.release()
    promptGate = null
    await vi.waitFor(async () => {
      expect((await sessions.snapshot(childId)).session.status).toBe('ready')
    })

    // 3b. Human takes over Full-access child session: isDirectUserSessionTurn becomes true,
    //     inheritanceScope upgrades to same-scope, and startFromTool(detach: true) omitting mode
    //     inherits Full access (#8100).
    promptGate = { sessionId: childId, release: () => {} }
    const beforeHumanChild = promptLog.length
    await sessions.prompt(childId, [{ type: 'text', text: 'Split off a new top-level session' }])
    await vi.waitFor(() => expect(promptLog.length).toBeGreaterThan(beforeHumanChild))
    expect(sessions.isDirectUserSessionTurn(childId)).toBe(true)
    expect(sessions.inheritanceScope(childId)).toBe('same-scope')

    const detachedFromChildId = await sessions.startFromTool(childId, {
      prompt: 'Standalone topic from taken-over child',
      title: 'Standalone From Child',
      options: {},
      report: true,
      detach: true,
    })
    const detachedFromChild = sessions.sessionInfo(detachedFromChildId)
    expect(detachedFromChild?.origin).toBe('user')
    expect(detachedFromChild?.parentId).toBeNull()
    expect(detachedFromChild?.startedBy).toBeNull()
    expect(sessions.startedBy(childId).map((s) => s.id)).not.toContain(detachedFromChildId)
    // Adopted Full-access child in a direct user turn inherits Full access without downgrading.
    expect((await sessions.toolMode(detachedFromChildId))?.id).toBe('bypassPermissions')

    // Opening agent-authored turn of the newly detached session is NOT a direct user turn (blocks loops).
    const detachedChildInfo = sessions.sessionInfo(detachedFromChildId)
    expect(detachedChildInfo?.acpSessionId).toBeTruthy()
    acpToKettu.set(detachedChildInfo!.acpSessionId!, detachedFromChildId)
    expect(sessions.isDirectUserSessionTurn(detachedFromChildId)).toBe(false)

    promptGate.release()
    promptGate = null
    await vi.waitFor(async () => {
      expect((await sessions.snapshot(childId)).session.status).toBe('ready')
      expect((await sessions.snapshot(detachedFromChildId)).session.status).toBe('ready')
    })

    // Detached session from child never reported back or woke child.
    const childEntriesAfterDetached = (await sessions.snapshot(childId)).entries
    expect(
      childEntriesAfterDetached.some(
        (entry) => entry.kind === 'user' && entry.from?.sessionId === detachedFromChildId,
      ),
    ).toBe(false)

    // 3c. Lower-rank derived child in a direct user turn still never escalates above its live rank.
    await sessions.setConfigOption(childId, 'mode', 'acceptEdits')
    promptGate = { sessionId: childId, release: () => {} }
    const beforeLowerChild = promptLog.length
    await sessions.prompt(childId, [{ type: 'text', text: 'Split off while at Accept edits' }])
    await vi.waitFor(() => expect(promptLog.length).toBeGreaterThan(beforeLowerChild))
    expect(sessions.isDirectUserSessionTurn(childId)).toBe(true)
    expect(sessions.inheritanceScope(childId)).toBe('same-scope')
    expect(sessions.starterRank(childId)).toBe(2)

    const detachedFromLowerChildId = await sessions.startFromTool(childId, {
      prompt: 'Attempt Full access from lower-rank child',
      mode: 'bypassPermissions',
      options: {},
      report: false,
      detach: true,
    })
    expect((await sessions.toolMode(detachedFromLowerChildId))?.id).toBe('acceptEdits')
    promptGate.release()
    promptGate = null
    await vi.waitFor(async () => {
      expect((await sessions.snapshot(childId)).session.status).toBe('ready')
      expect((await sessions.snapshot(detachedFromLowerChildId)).session.status).toBe('ready')
    })

    // 4. Subsequent human prompt in the newly detached top-level session activates isDirectUserSessionTurn.
    promptGate = { sessionId: detachedFromChildId, release: () => {} }
    const beforeHumanDetached = promptLog.length
    await sessions.prompt(detachedFromChildId, [{ type: 'text', text: 'Continue here' }])
    await vi.waitFor(() => expect(promptLog.length).toBeGreaterThan(beforeHumanDetached))
    expect(sessions.isDirectUserSessionTurn(detachedFromChildId)).toBe(true)
    promptGate.release()
    promptGate = null
    await vi.waitFor(async () => {
      expect((await sessions.snapshot(detachedFromChildId)).session.status).toBe('ready')
    })
    expect(sessions.isDirectUserSessionTurn(detachedFromChildId)).toBe(false)

    // 5. External starter calling startFromTool with detach: true fails fast.
    await expect(
      sessions.startFromTool(EXTERNAL_MCP_STARTER, {
        agentId: 'claude-code',
        projectPath: projectDir,
        prompt: 'External detach',
        options: {},
        report: false,
        detach: true,
      }),
    ).rejects.toMatchObject({ name: 'HostError', code: 'invalid_params' })
  })

  it('honors direct user turns on derived Full-access sessions in list_agents (local + remote) and start_session(detach: true) while keeping non-direct turns cross-scope (#8100)', async () => {
    let promptGate: { sessionId: string; release: () => void } | null = null
    const promptLog: Array<{ acpSessionId: string; text: string }> = []
    const acpToKettu = new Map<string, string>()

    let nextAcp = 0
    const modesFor = (agentId: AgentId): ConfigOption =>
      agentId === 'codex'
        ? CODEX_MODES
        : agentId === 'antigravity'
          ? AGY_MODES
          : agentId === 'opencode'
            ? OPENCODE_MODES
            : CLAUDE_MODES

    const makeRuntime = (agentId: AgentId) => {
      const modes = modesFor(agentId)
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
        prompt: async (acpSessionId: string, blocks: Array<{ type: string; text?: string }>) => {
          const text = blocks.map((b) => b.text ?? '').join('')
          promptLog.push({ acpSessionId, text })
          const kettuId = acpToKettu.get(acpSessionId)
          if (promptGate && kettuId === promptGate.sessionId) {
            await new Promise<void>((resolve) => {
              const prev = promptGate!.release
              promptGate = {
                sessionId: kettuId,
                release: () => {
                  prev()
                  resolve()
                },
              }
            })
          }
          return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
        },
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
        offersFullAccess: () => true,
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
        name: (agentId: AgentId) =>
          agentId === 'codex'
            ? 'Codex'
            : agentId === 'antigravity'
              ? 'Antigravity'
              : agentId === 'opencode'
                ? 'OpenCode'
                : 'Claude Code',
        signedIn: () => {},
        authRequired: () => {},
        hasContext: () => false,
        refreshLimits: async () => {},
      } as unknown as AgentManager,
      projects: {
        list: () => [],
        find: () => undefined,
        findPrimary: () => undefined,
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
    await sessions.load()

    const remoteHost: HostBridgeTarget = {
      hostId: 'host-remote',
      name: 'Remote Mac',
      platform: 'darwin',
      online: true,
      self: false,
      projects: [{ path: '/remote/repo', name: 'repo' }],
      agents: [],
      load: null,
    }
    const startRemoteFromTool = vi.fn(
      async (params: {
        originSessionId: string
        targetHost: HostBridgeTarget
        targetProjectPath: string | null
        agentId: AgentId
        options?: Record<string, string | boolean>
        permissionMode?: string
        detach?: boolean
        report: boolean
      }) => ({
        delegationId: '',
        summary: {
          id: `remote-${params.agentId}-${Math.random().toString(36).slice(2, 6)}`,
          title: 'Remote detached',
          agentId: params.agentId,
          projectPath: params.targetProjectPath ?? '/remote/scratch',
          scratch: params.targetProjectPath === null,
          status: 'running' as const,
          createdAt: 1,
          updatedAt: 2,
          parentId: null,
          origin: 'user' as const,
        },
      }),
    )
    const findRemote = async (ref: string) => {
      if (ref === remoteHost.hostId || ref === remoteHost.name) return remoteHost
      throw new Error(`Unknown host ${ref}`)
    }
    const dispatcher = {
      listTargets: async () => [
        {
          hostId: null,
          name: 'This Mac',
          platform: 'darwin',
          online: true,
          self: true,
          projects: [{ path: projectDir, name: 'project-a' }],
          agents: [],
          load: null,
        },
        remoteHost,
      ],
      resolveHost: findRemote,
      resolveTarget: findRemote,
      resolveProject: (_host: HostBridgeTarget, target: string | null | undefined) => ({
        path: target === undefined ? projectDir : target,
        name: target ? 'repo' : null,
      }),
      listRemoteAgents: async () => ({
        agents: [
          {
            id: 'codex' as const,
            name: 'Codex',
            harnessId: 'codex' as const,
            harnessName: 'Codex',
            status: 'ready' as const,
            offersFullAccess: true,
            models: null,
            efforts: null,
          },
          {
            id: 'antigravity' as const,
            name: 'Antigravity',
            harnessId: 'antigravity' as const,
            harnessName: 'Antigravity',
            status: 'ready' as const,
            offersFullAccess: true,
            models: null,
            efforts: null,
          },
          {
            id: 'claude-code' as const,
            name: 'Claude Code',
            harnessId: 'claude-code' as const,
            harnessName: 'Claude Code',
            status: 'ready' as const,
            offersFullAccess: true,
            models: null,
            efforts: null,
          },
        ],
        roles: [],
      }),
      startRemoteFromTool,
    } as unknown as SessionDispatcher

    const localAgentStatuses = [
      makeStatus('claude-code', 'Claude Code', 'claude-code'),
      makeStatus('codex', 'Codex', 'codex'),
      {
        ...makeStatus('codex', 'Antigravity', 'codex'),
        id: 'antigravity',
        name: 'Antigravity',
        harnessId: 'antigravity',
        harnessName: 'Antigravity',
      } as unknown as AgentStatus,
    ]
    const toolsDeps: SessionToolsDeps = {
      info: (id) => sessions.sessionInfo(id),
      list: (projectPath) => sessions.toolSessions(projectPath),
      lastReply: async () => null,
      history: async () => ({ turns: [], total: 0 }),
      rename: () => {},
      work: () => [],
      archiveAfterTurn: () => {},
      archiveNow: async () => {},
      unarchive: async () => {},
      markRead: () => ({ cleared: false, attention: 'none', when: 'now' }),
      start: (callerId, params) => sessions.startFromTool(callerId, params),
      carried: (callerId, agentId) => sessions.carriedOptions(callerId, agentId),
      agentOptions: () => null,
      readOptions: async () => {},
      choices: async () => ({ model: null, effort: null }),
      held: (id) => sessions.firstHeld(id),
      send: (id, text, from, now) => sessions.sendFromTool(id, text, from, now),
      stop: (id, cascade) => sessions.stopFromTool(id, cascade),
      started: (id) => sessions.startedBy(id),
      limits: () => ({ working: null, reports: null, unarchived: null }),
      name: (id) => sessions.toolName(id),
      agentName: (id) => sessions.agentName(id),
      agentLabel: (agentId) => agentId,
      agents: () => localAgentStatuses,
      roles: async () => [],
      role: async () => null,
      mode: (id) => sessions.toolMode(id),
      starterRank: (id) => (sessions.has(id) ? sessions.starterRank(id) : null),
      inheritanceScope: (callerId, target) => sessions.inheritanceScope(callerId, target),
      offersFullAccess: () => true,
      startMode: () => undefined,
      isDirectUserTurn: (id) => sessions.isDirectUserSessionTurn(id),
      dispatcher,
    }
    const tools = new SessionTools(toolsDeps)

    const listedModeIds = (
      res: Awaited<ReturnType<SessionTools['call']>>,
      agentId: string,
    ): string[] => {
      const agents = (
        res.structuredContent as { agents: Array<{ id: string; modes: Array<{ id: string }> }> }
      ).agents
      return agents.find((item) => item.id === agentId)?.modes.map((m) => m.id) ?? []
    }

    // Create a top-level Full-access session and derive a Full-access depth-1 child session C.
    const root = await sessions.create({ agentId: 'antigravity', projectPath: projectDir })
    await sessions.setConfigOption(root.id, 'mode', 'dangerously-skip-permissions')
    const childId = await sessions.startFromTool(root.id, {
      agentId: 'antigravity',
      prompt: 'Delegated Full-access work',
      options: {},
      report: false,
    })
    await vi.waitFor(async () => {
      expect((await sessions.snapshot(childId)).session.status).toBe('ready')
    })
    const childInfo = sessions.sessionInfo(childId)
    expect(childInfo?.startedBy).toBe(root.id)
    expect((await sessions.toolMode(childId))?.id).toBe('dangerously-skip-permissions')
    acpToKettu.set(childInfo!.acpSessionId!, childId)

    // 1. Negative / security case: during an inter-session turn (non-direct), C stays cross-scope
    //    capped at STARTED_MAX (3) on both local and paired remote hosts.
    promptGate = { sessionId: childId, release: () => {} }
    const beforeInter = promptLog.length
    await sessions.sendFromTool(
      childId,
      'Parent inter-session wake',
      { sessionId: root.id, title: 'Root', report: false },
      false,
    )
    await vi.waitFor(() => expect(promptLog.length).toBeGreaterThan(beforeInter))
    expect(sessions.isDirectUserSessionTurn(childId)).toBe(false)
    expect(sessions.inheritanceScope(childId)).toBe('cross-scope')
    expect(sessions.inheritanceScope(childId, { hostId: remoteHost.hostId })).toBe('cross-scope')

    const localDuringInter = await tools.call(
      { sessionId: childId, project: projectDir },
      'list_agents',
      {},
    )
    expect(listedModeIds(localDuringInter, 'codex')).not.toContain('agent-full-access')
    expect(listedModeIds(localDuringInter, 'antigravity')).not.toContain(
      'dangerously-skip-permissions',
    )
    expect(listedModeIds(localDuringInter, 'claude-code')).not.toContain('bypassPermissions')

    const remoteDuringInter = await tools.call(
      { sessionId: childId, project: projectDir },
      'list_agents',
      { host: remoteHost.hostId },
    )
    expect(listedModeIds(remoteDuringInter, 'codex')).not.toContain('agent-full-access')
    expect(listedModeIds(remoteDuringInter, 'antigravity')).not.toContain(
      'dangerously-skip-permissions',
    )
    expect(listedModeIds(remoteDuringInter, 'claude-code')).not.toContain('bypassPermissions')

    // Even direct SessionManager.startFromTool(detach: true) outside a direct user turn stays
    // capped at STARTED_MAX (auto) and never grants Full access.
    const interDetachedId = await sessions.startFromTool(childId, {
      agentId: 'antigravity',
      prompt: 'Unattended detached attempt',
      options: {},
      report: false,
      detach: true,
    })
    expect((await sessions.toolMode(interDetachedId))?.id).toBe('auto')
    promptGate.release()
    promptGate = null
    await vi.waitFor(async () => {
      expect((await sessions.snapshot(childId)).session.status).toBe('ready')
      expect((await sessions.snapshot(interDetachedId)).session.status).toBe('ready')
    })

    // 2. Direct user interactive turn on adopted Full-access derived session C:
    //    local + remote list_agents expose Full access, and start_session(detach: true)
    //    omitting mode inherits Full access locally and remotely.
    promptGate = { sessionId: childId, release: () => {} }
    const beforeDirect = promptLog.length
    await sessions.prompt(childId, [{ type: 'text', text: 'Run an independent task' }])
    await vi.waitFor(() => expect(promptLog.length).toBeGreaterThan(beforeDirect))
    expect(sessions.isDirectUserSessionTurn(childId)).toBe(true)
    expect(sessions.inheritanceScope(childId)).toBe('same-scope')
    expect(sessions.inheritanceScope(childId, { hostId: remoteHost.hostId })).toBe('same-scope')

    const localDuringDirect = await tools.call(
      { sessionId: childId, project: projectDir },
      'list_agents',
      {},
    )
    expect(listedModeIds(localDuringDirect, 'codex')).toContain('agent-full-access')
    expect(listedModeIds(localDuringDirect, 'antigravity')).toContain(
      'dangerously-skip-permissions',
    )
    expect(listedModeIds(localDuringDirect, 'claude-code')).toContain('bypassPermissions')

    const remoteDuringDirect = await tools.call(
      { sessionId: childId, project: projectDir },
      'list_agents',
      { host: remoteHost.hostId },
    )
    expect(listedModeIds(remoteDuringDirect, 'codex')).toContain('agent-full-access')
    expect(listedModeIds(remoteDuringDirect, 'antigravity')).toContain(
      'dangerously-skip-permissions',
    )
    expect(listedModeIds(remoteDuringDirect, 'claude-code')).toContain('bypassPermissions')

    const localDetachedAgy = await tools.call(
      { sessionId: childId, project: projectDir },
      'start_session',
      { prompt: 'Detached local AGY without explicit mode', detach: true },
    )
    expect(localDetachedAgy.isError).toBeUndefined()
    const localDetachedAgyId = (localDetachedAgy.structuredContent as { id: string }).id
    expect((await sessions.toolMode(localDetachedAgyId))?.id).toBe('dangerously-skip-permissions')

    const localDetachedCodex = await tools.call(
      { sessionId: childId, project: projectDir },
      'start_session',
      { agent: 'codex', prompt: 'Detached local Codex without explicit mode', detach: true },
    )
    expect(localDetachedCodex.isError).toBeUndefined()
    const localDetachedCodexId = (localDetachedCodex.structuredContent as { id: string }).id
    expect((await sessions.toolMode(localDetachedCodexId))?.id).toBe('agent-full-access')

    const remoteDetachedCodex = await tools.call(
      { sessionId: childId, project: projectDir },
      'start_session',
      {
        host: remoteHost.hostId,
        project: '/remote/repo',
        agent: 'codex',
        prompt: 'Detached remote Codex without explicit mode',
        detach: true,
      },
    )
    expect(remoteDetachedCodex.isError).toBeUndefined()
    expect(startRemoteFromTool).toHaveBeenLastCalledWith(
      expect.objectContaining({
        agentId: 'codex',
        detach: true,
        options: expect.objectContaining({ mode: 'agent-full-access' }),
        permissionMode: 'full-access',
      }),
    )

    promptGate.release()
    promptGate = null
    await vi.waitFor(async () => {
      expect((await sessions.snapshot(childId)).session.status).toBe('ready')
      expect((await sessions.snapshot(localDetachedAgyId)).session.status).toBe('ready')
      expect((await sessions.snapshot(localDetachedCodexId)).session.status).toBe('ready')
    })

    // 3. Lower-rank derived session (Auto / rank 3) in a direct user turn never escalates above
    //    its live starterRank (no Full access in local/remote list_agents or detached start).
    await sessions.setConfigOption(childId, 'mode', 'auto')
    promptGate = { sessionId: childId, release: () => {} }
    const beforeAuto = promptLog.length
    await sessions.prompt(childId, [{ type: 'text', text: 'Check modes at Auto' }])
    await vi.waitFor(() => expect(promptLog.length).toBeGreaterThan(beforeAuto))
    expect(sessions.starterRank(childId)).toBe(3)
    expect(sessions.inheritanceScope(childId)).toBe('same-scope')

    const localAutoList = await tools.call(
      { sessionId: childId, project: projectDir },
      'list_agents',
      {},
    )
    expect(listedModeIds(localAutoList, 'codex')).not.toContain('agent-full-access')
    expect(listedModeIds(localAutoList, 'antigravity')).not.toContain(
      'dangerously-skip-permissions',
    )

    const remoteAutoList = await tools.call(
      { sessionId: childId, project: projectDir },
      'list_agents',
      { host: remoteHost.hostId },
    )
    expect(listedModeIds(remoteAutoList, 'codex')).not.toContain('agent-full-access')
    expect(listedModeIds(remoteAutoList, 'antigravity')).not.toContain(
      'dangerously-skip-permissions',
    )

    const localAutoDetached = await tools.call(
      { sessionId: childId, project: projectDir },
      'start_session',
      {
        agent: 'antigravity',
        mode: 'dangerously-skip-permissions',
        prompt: 'Must stay capped at Auto',
        detach: true,
      },
    )
    const localAutoDetachedId = (localAutoDetached.structuredContent as { id: string }).id
    expect((await sessions.toolMode(localAutoDetachedId))?.id).toBe('auto')

    promptGate.release()
    promptGate = null
    await vi.waitFor(async () => {
      expect((await sessions.snapshot(childId)).session.status).toBe('ready')
      expect((await sessions.snapshot(localAutoDetachedId)).session.status).toBe('ready')
    })

    // 4. Remote-started derived Full-access session follows the exact same direct-turn rule.
    const remoteDerived = await sessions.create({
      agentId: 'antigravity',
      projectPath: projectDir,
      options: { mode: 'dangerously-skip-permissions' },
      permissionMode: 'full-access',
      remoteStartedBy: { hostId: 'host-origin', sessionId: 'origin-1' },
      from: { sessionId: 'origin-1', title: 'Origin', hostId: 'host-origin', report: false },
    })
    const remoteDerivedInfo = sessions.sessionInfo(remoteDerived.id)
    acpToKettu.set(remoteDerivedInfo!.acpSessionId!, remoteDerived.id)
    expect(sessions.inheritanceScope(remoteDerived.id)).toBe('cross-scope')

    promptGate = { sessionId: remoteDerived.id, release: () => {} }
    const beforeRemoteDerived = promptLog.length
    await sessions.prompt(remoteDerived.id, [
      { type: 'text', text: 'User takes over remote child' },
    ])
    await vi.waitFor(() => expect(promptLog.length).toBeGreaterThan(beforeRemoteDerived))
    expect(sessions.isDirectUserSessionTurn(remoteDerived.id)).toBe(true)
    expect(sessions.inheritanceScope(remoteDerived.id)).toBe('same-scope')
    promptGate.release()
    promptGate = null
    await vi.waitFor(async () => {
      expect((await sessions.snapshot(remoteDerived.id)).session.status).toBe('ready')
    })
    expect(sessions.inheritanceScope(remoteDerived.id)).toBe('cross-scope')

    // 5. Policy-restricted unranked derived user session (opencode with inherited 'ask' policy)
    //    never escalates above rank 1 during a direct user turn.
    const askRoot = await sessions.create({ agentId: 'claude-code', projectPath: projectDir })
    await sessions.setConfigOption(askRoot.id, 'mode', 'default')
    const unrankedChildId = await sessions.startFromTool(askRoot.id, {
      agentId: 'opencode',
      prompt: 'Restricted unranked child',
      options: {},
      report: false,
    })
    await vi.waitFor(async () => {
      expect((await sessions.snapshot(unrankedChildId)).session.status).toBe('ready')
    })
    const unrankedChildInfo = sessions.sessionInfo(unrankedChildId)
    acpToKettu.set(unrankedChildInfo!.acpSessionId!, unrankedChildId)
    promptGate = { sessionId: unrankedChildId, release: () => {} }
    const beforeUnranked = promptLog.length
    await sessions.prompt(unrankedChildId, [{ type: 'text', text: 'Direct turn on ask opencode' }])
    await vi.waitFor(() => expect(promptLog.length).toBeGreaterThan(beforeUnranked))
    expect(sessions.starterRank(unrankedChildId)).toBe(1)
    const detachedFromUnrankedId = await sessions.startFromTool(unrankedChildId, {
      agentId: 'claude-code',
      prompt: 'Must stay capped at default (rank 1)',
      mode: 'bypassPermissions',
      options: {},
      report: false,
      detach: true,
    })
    expect((await sessions.toolMode(detachedFromUnrankedId))?.id).toBe('default')
    promptGate.release()
    promptGate = null
    await vi.waitFor(async () => {
      expect((await sessions.snapshot(unrankedChildId)).session.status).toBe('ready')
      expect((await sessions.snapshot(detachedFromUnrankedId)).session.status).toBe('ready')
    })
  })
})
