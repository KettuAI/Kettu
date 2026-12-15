import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentId, ConfigOption, StopReason } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { AgentConnection, PromptResult, SessionOptions } from '../connection'
import { Diagnostics } from '../diagnostics'
import { HostError, invalidParams } from '../errors'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager, type SessionEvents } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'
import type { WorktreeManager } from '../worktrees/manager'

const tempDirs: string[] = []
const managers: SessionManager[] = []

afterEach(async () => {
  for (const mgr of managers.splice(0)) {
    mgr.shutdown()
    await mgr.flush()
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function createWorktreeAndBotRoleHarness(options?: {
  worktreeCreate?: WorktreeManager['create']
  resolveLinkedWorktree?: WorktreeManager['resolveLinkedWorktree']
  roles?: Record<string, { ref: string; title: string; instructions: string }>
}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-start-worktree-'))
  tempDirs.push(dir)
  const repoDir = path.join(dir, 'repo')
  const scratchDir = path.join(dir, 'scratch-1')
  const wtRoot = path.join(dir, 'worktrees')
  await mkdir(repoDir, { recursive: true })
  await mkdir(scratchDir, { recursive: true })
  await mkdir(wtRoot, { recursive: true })

  let acpSeq = 0
  let wtSeq = 0
  const newSessionCalls: { cwd: string; options: SessionOptions | undefined }[] = []
  const worktreeCreateCalls: { projectPath: string; request: Record<string, unknown> }[] = []

  const makeConfig = (): ConfigOption[] => [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'agent',
      choices: [
        { value: 'read-only', name: 'Read only' },
        { value: 'agent', name: 'Agent' },
        { value: 'agent-full-access', name: 'Full access' },
      ],
    },
  ]

  const connection: Partial<AgentConnection> = {
    isClosed: false,
    systemPromptAppend: true,
    newSession: async (cwd, opts) => {
      newSessionCalls.push({ cwd, options: opts })
      return { sessionId: `acp-${++acpSeq}`, config: makeConfig() }
    },
    resumeSession: async (acpSessionId) => ({ sessionId: acpSessionId, config: makeConfig() }),
    setConfigOption: async () => makeConfig(),
    prompt: async (): Promise<PromptResult> => ({
      stopReason: 'end_turn' as StopReason,
      tokens: null,
      models: [],
    }),
    cancel: async () => {},
    register: () => {},
    unregister: () => {},
    reopen: () => {},
    closeSession: async () => {},
  }

  const runtime = {
    init: { capabilities: { resumeSession: true, closeSession: true } },
    connection,
  }

  const worktrees: Partial<WorktreeManager> = {
    settings: () => ({ waitForSetup: false }) as never,
    prepare: async (_project, _record, onState) => {
      onState({ state: 'ready' })
      return { state: 'ready' }
    },
    stop: () => {},
    create:
      options?.worktreeCreate ??
      (async (projectPath, request) => {
        worktreeCreateCalls.push({ projectPath, request: { ...request } })
        const idx = ++wtSeq
        const wtPath = path.join(wtRoot, `wt-${idx}`)
        await mkdir(wtPath, { recursive: true })
        return {
          path: wtPath,
          branch: `kettu/child-${idx}`,
          base: request.base ?? 'HEAD',
          baseOid: 'a'.repeat(40),
        }
      }),
    ...(options?.resolveLinkedWorktree
      ? { resolveLinkedWorktree: options.resolveLinkedWorktree }
      : {}),
  }

  const rolesMap = options?.roles ?? {}

  const sessions = new SessionManager({
    platform: 'darwin',
    agents: {
      has: (id: AgentId) => id === 'codex' || id === 'claude-code',
      name: (id: AgentId) => (id === 'codex' ? 'Codex' : 'Claude Code'),
      isDisabled: () => false,
      assertEnabled: () => {},
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown[]) => config,
      offersFullAccess: () => true,
      status: () => ({ capabilities: {}, signIn: 'signed-in' }),
      whileOpening: (_agentId: string, start: Promise<unknown>) => start,
      runtime: () => runtime,
      ensureReady: async () => runtime,
      authRequired: () => {},
      signedIn: () => {},
    } as unknown as AgentManager,
    projects: {
      list: () => [],
      find: () => null,
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: {
      contains: (folder: string) => folder === scratchDir,
      create: async () => scratchDir,
    } as unknown as ScratchFolders,
    worktrees: worktrees as WorktreeManager,
    roles: {
      resolve: async (ref: string) => {
        const found = rolesMap[ref]
        if (!found) throw invalidParams(`Unknown role ${ref}`)
        return {
          ...found,
          description: found.title,
          suggests: {},
          origin: { kind: 'user' as const },
          needs: { skills: [], mcp: [] },
        }
      },
    } as never,
    file: sessionsFile(dir, () => {}),
    returned: returnedFile(dir, () => {}),
    portOpen: () => true,
    threads: null,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy({}, { get: () => () => {} }) as SessionEvents,
    settings: () => ({ startModes: {} }) as never,
  })
  managers.push(sessions)
  await sessions.load()

  return {
    sessions,
    repoDir,
    wtRoot,
    newSessionCalls,
    worktreeCreateCalls,
  }
}

describe('SessionManager.startFromTool same-project local worktree (#5899)', () => {
  it('creates an isolated git worktree for a same-project local sub-session when worktree: true is passed', async () => {
    const h = await createWorktreeAndBotRoleHarness()
    const parent = await h.sessions.create(
      { agentId: 'codex', projectPath: h.repoDir, title: 'Parent' },
      'win-1',
    )

    const childId = await h.sessions.startFromTool(parent.id, {
      prompt: 'Implement fix in an isolated worktree',
      title: 'Isolated Child',
      options: {},
      worktree: true,
      repositories: ['packages/core'],
      report: true,
    })

    expect(h.worktreeCreateCalls).toHaveLength(1)
    expect(h.worktreeCreateCalls[0]).toMatchObject({
      projectPath: h.repoDir,
      request: { base: 'HEAD', repositories: ['packages/core'] },
    })

    const childSummary = h.sessions.summary(childId)
    expect(childSummary.parentId).toBe(parent.id)
    expect(childSummary.projectPath).toBe(h.repoDir)
    expect(childSummary.worktree?.path).toBe(path.join(h.wtRoot, 'wt-1'))
    expect(childSummary.worktree?.branch).toBe('kettu/child-1')

    await vi.waitFor(() => expect(h.newSessionCalls).toHaveLength(2))
    expect(h.newSessionCalls[1]?.cwd).toBe(path.join(h.wtRoot, 'wt-1'))

    const info = h.sessions.sessionInfo(childId)
    expect(info).toMatchObject({
      id: childId,
      parentId: parent.id,
      worktreePath: path.join(h.wtRoot, 'wt-1'),
      worktreeBranch: 'kettu/child-1',
    })
  })

  it('keeps inheriting the parent worktree when worktree is omitted or false', async () => {
    const h = await createWorktreeAndBotRoleHarness()
    const parent = await h.sessions.create(
      {
        agentId: 'codex',
        projectPath: h.repoDir,
        worktree: { base: 'HEAD' },
        title: 'Parent In Worktree',
      },
      'win-1',
    )
    expect(parent.worktree?.path).toBe(path.join(h.wtRoot, 'wt-1'))

    // Default (worktree omitted): child shares parent's worktree.
    const sharedChildId = await h.sessions.startFromTool(parent.id, {
      prompt: 'Inspect parent worktree',
      options: {},
      report: false,
    })
    expect(h.worktreeCreateCalls).toHaveLength(1)
    expect(h.sessions.summary(sharedChildId).worktree?.path).toBe(path.join(h.wtRoot, 'wt-1'))

    // Explicit worktree: true: child gets its own new worktree distinct from parent's.
    const isolatedChildId = await h.sessions.startFromTool(parent.id, {
      prompt: 'Work on separate branch',
      options: {},
      worktree: true,
      report: false,
    })
    expect(h.worktreeCreateCalls).toHaveLength(2)
    expect(h.sessions.summary(isolatedChildId).worktree?.path).toBe(path.join(h.wtRoot, 'wt-2'))
    expect(h.sessions.summary(isolatedChildId).worktree?.branch).toBe('kettu/child-2')
  })

  it('surfaces a clear error instead of silently ignoring worktree: true on scratch or non-git folders', async () => {
    const h = await createWorktreeAndBotRoleHarness({
      worktreeCreate: async () => {
        throw new HostError('git_error', 'git rev-parse: fatal: not a git repository')
      },
    })
    const parent = await h.sessions.create(
      { agentId: 'codex', projectPath: h.repoDir, title: 'Plain folder' },
      'win-1',
    )

    // Non-git folder surfaces git_error rather than silently running in parent directory.
    await expect(
      h.sessions.startFromTool(parent.id, {
        prompt: 'Needs git worktree',
        options: {},
        worktree: true,
        report: false,
      }),
    ).rejects.toThrow(/not a git repository/i)

    // No-project scratch target with worktree: true surfaces invalid_params error.
    await expect(
      h.sessions.startFromTool(parent.id, {
        prompt: 'Scratch worktree',
        projectPath: null,
        options: {},
        worktree: true,
        report: false,
      }),
    ).rejects.toMatchObject({ code: 'invalid_params' })
  })
})

describe('SessionManager.createBotWorkSession explicit role application (#5967)', () => {
  it('resolves and applies explicit role instructions and role notice on Bot work sessions', async () => {
    const h = await createWorktreeAndBotRoleHarness({
      roles: {
        reviewer: {
          ref: 'reviewer',
          title: 'Code Reviewer',
          instructions: 'Focus on security boundaries and regressions.',
        },
      },
    })

    const created = await h.sessions.createBotWorkSession({
      projectPath: h.repoDir,
      agentId: 'codex',
      model: null,
      prompt: 'Review this pull request',
      title: 'Review PR',
      level: 'read',
      role: 'reviewer',
      bot: {
        botId: 'bot-1',
        role: 'work',
        requestId: 'req-1',
        sourceKind: 'main',
      },
    })

    await vi.waitFor(() => expect(h.newSessionCalls).toHaveLength(1))
    expect(h.newSessionCalls[0]?.options?.systemPromptAppend).toContain('Code Reviewer')
    expect(h.newSessionCalls[0]?.options?.systemPromptAppend).toContain(
      'Focus on security boundaries and regressions.',
    )

    const snap = await h.sessions.snapshot(created.sessionId)
    expect(
      snap.entries.some(
        (entry) => entry.kind === 'notice' && entry.title.includes('Code Reviewer'),
      ),
    ).toBe(true)
  })
})
