import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentId, ConfigOption, StopReason } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { AgentConnection, PromptResult, SessionOptions, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import { HostError } from '../errors'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from './deps'
import { returnedFile, sessionsFile, type SessionRecord, type WorktreeRecord } from '../storage'
import type { WorktreeGit, WorktreeRequest } from '../worktrees/api'
import { WorktreeManager } from '../worktrees/manager'

const tempDirs: string[] = []
const managers: SessionManager[] = []

afterEach(async () => {
  for (const mgr of managers.splice(0)) {
    mgr.shutdown()
    await mgr.flush()
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

const BASE_OID = 'a'.repeat(40)
const FORK_OID = 'b'.repeat(40)

function makeFakeWorktreeGit(create: WorktreeGit['create']): WorktreeGit {
  return {
    rootFor: async (_project, root) => root ?? '',
    defaultBase: async () => 'main',
    resolveLinkedWorktree: async () => ({ kind: 'not_linked_worktree' }),
    create,
    renameBranch: async () => null,
    copyLocalFiles: async () => ({ copied: [], skipped: [] }),
    runSetup: async () => ({ exitCode: 0, timedOut: false, tail: '' }),
    inspect: async () => ({
      exists: true,
      branchExists: true,
      head: FORK_OID,
      uncommitted: 0,
      unpushed: 0,
      merged: false,
    }),
    remove: async () => ({ branchDeleted: true }),
    addRepository: async () => {
      throw new Error('Unexpected addRepository call')
    },
    recreate: async () => [],
    prune: async () => {},
    isIntact: async () => true,
  }
}

function makeModeConfig(): ConfigOption[] {
  return [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'agent',
      choices: [
        { value: 'agent', name: 'Agent' },
        { value: 'agent-full-access', name: 'Full access' },
      ],
    },
  ]
}

interface HarnessOptions {
  dir?: string
  forkSupported?: boolean
  forkSessionError?: Error
  disabledAgents?: ReadonlySet<AgentId>
  worktrees?: WorktreeManager
  seedRecords?: SessionRecord[]
  guideForRecord?: (record: SessionRecord | undefined) => string
}

async function createForkWorktreeHarness(options: HarnessOptions = {}) {
  const dir = options.dir ?? (await mkdtemp(path.join(os.tmpdir(), 'kettu-fork-worktree-')))
  if (!options.dir) tempDirs.push(dir)

  let acpSeq = 0
  const newCalls: Array<{ cwd: string; options?: SessionOptions }> = []
  const forkCalls: Array<{ sessionId: string; cwd: string; options?: SessionOptions }> = []
  const loadCalls: Array<{ sessionId: string; cwd: string; options?: SessionOptions }> = []
  const resumeCalls: Array<{ sessionId: string; cwd: string; options?: SessionOptions }> = []
  const folderDeclaredCalls: string[] = []
  const worktreeCreateCalls: Array<{
    projectPath: string
    request: Parameters<WorktreeManager['create']>[1]
  }> = []

  const connection: Partial<AgentConnection> = {
    isClosed: false,
    systemPromptAppend: true,
    newSession: async (cwd, opts) => {
      newCalls.push({ cwd, options: opts })
      return { sessionId: `acp-new-${++acpSeq}`, config: makeModeConfig() }
    },
    forkSession: async (sessionId, cwd, opts) => {
      forkCalls.push({ sessionId, cwd, options: opts })
      if (options.forkSessionError) throw options.forkSessionError
      return { sessionId: `acp-fork-${++acpSeq}`, config: makeModeConfig() }
    },
    loadSession: async (sessionId, cwd, opts) => {
      loadCalls.push({ sessionId, cwd, options: opts })
      return { config: makeModeConfig() }
    },
    resumeSession: async (sessionId, cwd, opts) => {
      resumeCalls.push({ sessionId, cwd, options: opts })
      return { config: makeModeConfig() }
    },
    setConfigOption: async () => makeModeConfig(),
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
    agentId: 'claude-code' as AgentId,
    kettu: true,
    init: {
      name: 'Claude Code',
      version: '1.0.0',
      capabilities: {
        loadSession: true,
        resumeSession: true,
        closeSession: true,
        forkSession: options.forkSupported ?? true,
        forkAtMessage: true,
        mcpHttp: true,
        additionalDirectories: true,
      },
    },
    connection,
  }

  const defaultWorktrees = {
    settings: () => ({ waitForSetup: false }) as never,
    prepare: async (_project: string, _record: WorktreeRecord, onState: (s: unknown) => void) => {
      onState({ state: 'ready' })
      return { state: 'ready' }
    },
    stop: () => {},
    inspect: async () => ({
      path: '',
      branch: '',
      head: FORK_OID,
      uncommitted: 0,
      ahead: 0,
      behind: 0,
    }),
    remove: async () => ({ branchDeleted: true }),
    create: vi.fn(
      async (projectPath: string, request: Parameters<WorktreeManager['create']>[1]) => {
        worktreeCreateCalls.push({ projectPath, request: { ...request } })
        throw new Error('worktrees.create mock must be provided for this test')
      },
    ),
  } as unknown as WorktreeManager

  const store = sessionsFile(dir, () => {})
  if (options.seedRecords) {
    store.save({ version: 1, sessions: options.seedRecords })
    await store.flush()
  }

  const disabledAgents = options.disabledAgents ?? new Set<AgentId>()
  const sessions = new SessionManager({
    platform: 'darwin',
    agents: {
      has: (id: AgentId) => id === 'claude-code',
      name: () => 'Claude Code',
      isDisabled: (id: AgentId) => disabledAgents.has(id),
      assertEnabled: (id: AgentId) => {
        if (disabledAgents.has(id)) throw new HostError('agent_unavailable', `${id} is disabled`)
      },
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown[]) => config,
      offersFullAccess: () => true,
      status: () => ({ capabilities: runtime.init.capabilities, signIn: 'signed-in' }),
      whileOpening: (_agentId: string, start: Promise<unknown>) => start,
      runtime: () => runtime,
      ensureReady: async () => runtime,
      authRequired: () => {},
      signedIn: () => {},
    } as unknown as AgentManager,
    projects: {
      list: () => [],
      find: () => null,
      findPrimary: () => null,
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: {
      contains: () => false,
      create: async () => path.join(dir, 'scratch'),
    } as unknown as ScratchFolders,
    worktrees: options.worktrees ?? defaultWorktrees,
    mcp: {
      servers: () => [
        { type: 'http' as const, name: 'kettu', url: 'http://127.0.0.1:1/mcp', headers: [] },
      ],
      library: async () => [],
      detached: () => {},
      turnEnded: () => {},
      guide: (_agentId, _suggests, _plan, record) =>
        options.guideForRecord
          ? options.guideForRecord(record)
          : record?.origin === 'bot_work'
            ? '<kettu-bot-work>bot-only-guide</kettu-bot-work>'
            : '<kettu-guide>user-guide</kettu-guide>',
    },
    folderDeclared: async (cwd) => {
      folderDeclaredCalls.push(cwd)
      return {
        servers: [],
        harnessServers: [],
        harnessDigests: [],
        turnsOff: false,
        settings: null,
        notice: null,
      }
    },
    projectMcp: {
      load: async () => {},
      flush: async () => {},
      allowed: () => true,
    } as never,
    file: store,
    returned: returnedFile(dir, () => {}),
    portOpen: () => true,
    threads: null,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy({}, { get: () => () => {} }) as SessionEvents,
    settings: () => ({ startModes: {}, promptSuggestions: false }) as never,
  })
  managers.push(sessions)
  await sessions.load()

  return {
    dir,
    sessions,
    newCalls,
    forkCalls,
    loadCalls,
    resumeCalls,
    folderDeclaredCalls,
    worktreeCreateCalls,
  }
}

describe('worktree fork and copyBotWorkSession cwd and context (#7593)', () => {
  it('uses own.cwd, rebuilds workspace attach context and systemPromptAppend, and reloads cleanly after restart for multi-repo task-folder fork', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-fork-task-folder-'))
    tempDirs.push(dir)

    const workspace = path.join(dir, 'workspace')
    const repoA = path.join(workspace, 'repo-a')
    const repoB = path.join(workspace, 'repo-b')
    const srcContainer = path.join(dir, 'wt-src')
    const srcRepoA = path.join(srcContainer, 'repo-a')
    const srcRepoB = path.join(srcContainer, 'repo-b')
    const newContainer = path.join(dir, 'wt-new')
    const newRepoA = path.join(newContainer, 'repo-a')
    const newRepoB = path.join(newContainer, 'repo-b')
    await Promise.all([
      mkdir(repoA, { recursive: true }),
      mkdir(repoB, { recursive: true }),
      mkdir(srcRepoA, { recursive: true }),
      mkdir(srcRepoB, { recursive: true }),
      mkdir(newRepoA, { recursive: true }),
      mkdir(newRepoB, { recursive: true }),
    ])

    const sourceWorktree: WorktreeRecord = {
      path: srcContainer,
      cwd: srcRepoA,
      branch: 'kettu/source-multi',
      base: 'main',
      baseOid: BASE_OID,
      repositories: [
        { repo: repoA, path: srcRepoA, base: 'main', baseOid: BASE_OID },
        { repo: repoB, path: srcRepoB, base: 'dev', baseOid: BASE_OID },
      ],
    }
    const forkedWorktree: WorktreeRecord = {
      path: newContainer,
      cwd: newRepoA,
      branch: 'kettu/fork-multi',
      base: 'refs/heads/kettu/source-multi',
      baseOid: FORK_OID,
      repositories: [
        { repo: repoA, path: newRepoA, base: 'refs/heads/kettu/source-multi', baseOid: FORK_OID },
        { repo: repoB, path: newRepoB, base: 'refs/heads/kettu/source-multi', baseOid: FORK_OID },
      ],
    }

    const createCalls: Array<{
      projectPath: string
      request: Parameters<WorktreeManager['create']>[1]
    }> = []
    const worktrees = {
      settings: () => ({ waitForSetup: false }) as never,
      prepare: async (_p: string, _r: WorktreeRecord, onState: (s: unknown) => void) => {
        onState({ state: 'ready' })
        return { state: 'ready' }
      },
      stop: () => {},
      inspect: async () => ({
        path: newContainer,
        branch: forkedWorktree.branch,
        head: FORK_OID,
        uncommitted: 0,
        ahead: 0,
        behind: 0,
      }),
      remove: async () => ({ branchDeleted: true }),
      create: vi.fn(
        async (projectPath: string, request: Parameters<WorktreeManager['create']>[1]) => {
          createCalls.push({ projectPath, request: { ...request } })
          return forkedWorktree
        },
      ),
    } as unknown as WorktreeManager

    const seed: SessionRecord = {
      id: 'src-multi',
      agentId: 'claude-code',
      acpSessionId: 'acp-src-multi',
      projectPath: repoA,
      projectOwner: workspace,
      title: 'Multi repo task',
      createdAt: 1,
      updatedAt: 100,
      lastViewedAt: 100,
      parentId: null,
      origin: 'user',
      description: null,
      branch: sourceWorktree.branch,
      worktree: sourceWorktree,
      promptPrefixSnapshot: {
        acpSessionId: 'acp-src-multi',
        memory: null,
        botContext: null,
        systemPromptAppend: `<kettu-guide>user-guide</kettu-guide>\n\n<kettu-workspace>\n- repo-a (primary cwd): ${srcRepoA}\n- repo-b (additional directory): ${srcRepoB}\n</kettu-workspace>`,
      },
    }

    const h = await createForkWorktreeHarness({ dir, worktrees, seedRecords: [seed] })

    const forked = await h.sessions.fork('src-multi', undefined, 'new')
    await h.sessions.flush()

    expect(createCalls).toHaveLength(1)
    expect(createCalls[0]!.projectPath).toBe(repoA)
    expect(createCalls[0]!.request).toEqual({
      base: 'refs/heads/kettu/source-multi',
      repositories: [repoA, repoB],
      projectRoot: workspace,
      text: 'Multi repo task',
    })

    // Forked session launches in own.cwd (not outer container own.path).
    expect(h.forkCalls).toHaveLength(1)
    const forkCall = h.forkCalls[0]!
    expect(forkCall.cwd).toBe(newRepoA)
    expect(forkCall.cwd).not.toBe(newContainer)

    // Attach context (additionalDirectories, workspace, systemPromptAppend, projectState)
    // must reference the new worktree and never leak the source worktree.
    expect(forkCall.options?.additionalDirectories).toEqual([newRepoB])
    expect(forkCall.options?.workspace).toContain(newRepoA)
    expect(forkCall.options?.workspace).toContain(newRepoB)
    expect(forkCall.options?.workspace).not.toContain(srcContainer)
    expect(forkCall.options?.systemPromptAppend).toContain(newRepoA)
    expect(forkCall.options?.systemPromptAppend).toContain(newRepoB)
    expect(forkCall.options?.systemPromptAppend).not.toContain(srcContainer)
    expect(h.folderDeclaredCalls[h.folderDeclaredCalls.length - 1]).toBe(newRepoA)

    // Simulate process restart and verify load/resume uses the exact same cwd and new workspace.
    h.sessions.shutdown()
    await h.sessions.flush()
    const restarted = await createForkWorktreeHarness({ dir, worktrees })
    expect(restarted.sessions.sessionFolder(forked.id)).toBe(newRepoA)
    await restarted.sessions.prompt(forked.id, [{ type: 'text', text: 'Continue after restart' }])
    await vi.waitFor(() =>
      expect(restarted.resumeCalls.length + restarted.loadCalls.length).toBeGreaterThan(0),
    )
    await vi.waitFor(async () => {
      expect((await restarted.sessions.snapshot(forked.id)).session.status).toBe('ready')
    })
    const attachCall = restarted.resumeCalls[0] ?? restarted.loadCalls[0]!
    expect(attachCall.cwd).toBe(newRepoA)
    expect(attachCall.options?.additionalDirectories).toEqual([newRepoB])
    expect(attachCall.options?.systemPromptAppend).toContain(newRepoA)
    expect(attachCall.options?.systemPromptAppend).toContain(newRepoB)
    expect(attachCall.options?.systemPromptAppend).not.toContain(srcContainer)
  })

  it('passes singleRepository: true for single-repo subdirectory worktrees in multi-repo projects and uses own.cwd', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-fork-single-subdir-'))
    tempDirs.push(dir)

    const workspace = path.join(dir, 'multi-workspace')
    const targetRepo = path.join(workspace, 'repo-0')
    const subDir = path.join(targetRepo, 'packages', 'app')
    const srcWtRoot = path.join(dir, 'wt-single-src')
    const srcWtCwd = path.join(srcWtRoot, 'packages', 'app')
    const newWtRoot = path.join(dir, 'wt-single-new')
    const newWtCwd = path.join(newWtRoot, 'packages', 'app')
    await Promise.all([
      mkdir(subDir, { recursive: true }),
      mkdir(srcWtCwd, { recursive: true }),
      mkdir(newWtCwd, { recursive: true }),
    ])

    // Real WorktreeManager wired to a 10-repo workspace: forgetting singleRepository: true
    // would invoke projectRepositories() and expand into a multi-repo task folder (>8 repos error).
    const projectReposSpy = vi.fn(async () => ({
      projectRoot: workspace,
      repositories: Array.from({ length: 10 }, (_, idx) => path.join(workspace, `repo-${idx}`)),
    }))
    const gitCreateRequests: WorktreeRequest[] = []
    const fakeGit = makeFakeWorktreeGit(async (request) => {
      gitCreateRequests.push(request)
      if (request.projectRepositories || request.repositories) {
        throw new Error('Unexpected multi-repo expansion when forking single-repo worktree')
      }
      return {
        path: newWtRoot,
        cwd: newWtCwd,
        branch: 'kettu/single-fork',
        base: request.base ?? 'HEAD',
        baseOid: FORK_OID,
      }
    })
    const realManager = new WorktreeManager({
      git: fakeGit,
      platform: 'darwin',
      settings: () => ({
        branchTemplate: 'kettu/{slug}',
        setup: '',
        waitForSetup: false,
        copy: [],
      }),
      root: () => dir,
      projectRepositories: projectReposSpy,
      env: async () => ({}),
      log: () => {},
    })

    const seed: SessionRecord = {
      id: 'src-single-sub',
      agentId: 'claude-code',
      acpSessionId: 'acp-single-sub',
      projectPath: subDir,
      projectOwner: workspace,
      title: 'Subdir single repo work',
      createdAt: 1,
      updatedAt: 100,
      lastViewedAt: 100,
      parentId: null,
      origin: 'user',
      description: null,
      branch: 'kettu/single-src',
      worktree: {
        path: srcWtRoot,
        cwd: srcWtCwd,
        branch: 'kettu/single-src',
        base: 'main',
        baseOid: BASE_OID,
      },
    }

    const h = await createForkWorktreeHarness({ dir, worktrees: realManager, seedRecords: [seed] })

    const forked = await h.sessions.fork('src-single-sub', undefined, 'new')
    await h.sessions.flush()

    expect(projectReposSpy).not.toHaveBeenCalled()
    expect(gitCreateRequests).toHaveLength(1)
    expect(gitCreateRequests[0]!.projectPath).toBe(subDir)
    expect(gitCreateRequests[0]!.base).toBe('refs/heads/kettu/single-src')
    expect(gitCreateRequests[0]!.projectRepositories).toBeUndefined()
    expect(gitCreateRequests[0]!.repositories).toBeUndefined()

    expect(h.forkCalls).toHaveLength(1)
    expect(h.forkCalls[0]!.cwd).toBe(newWtCwd)
    expect(h.forkCalls[0]!.cwd).not.toBe(newWtRoot)
    expect(h.forkCalls[0]!.options?.additionalDirectories).toBeUndefined()
    expect(h.forkCalls[0]!.options?.workspace).toBeUndefined()
    expect(h.folderDeclaredCalls[h.folderDeclaredCalls.length - 1]).toBe(newWtCwd)

    // Restart recovery uses matching own.cwd.
    h.sessions.shutdown()
    await h.sessions.flush()
    const restarted = await createForkWorktreeHarness({ dir, worktrees: realManager })
    expect(restarted.sessions.sessionFolder(forked.id)).toBe(newWtCwd)
    await restarted.sessions.prompt(forked.id, [{ type: 'text', text: 'Resume subdir fork' }])
    await vi.waitFor(() =>
      expect(restarted.resumeCalls.length + restarted.loadCalls.length).toBeGreaterThan(0),
    )
    await vi.waitFor(async () => {
      expect((await restarted.sessions.snapshot(forked.id)).session.status).toBe('ready')
    })
    const attachCall = restarted.resumeCalls[0] ?? restarted.loadCalls[0]!
    expect(attachCall.cwd).toBe(newWtCwd)
  })

  it('uses own.cwd, rebuilds workspace and user prompt context, and recovers on restart for copyBotWorkSession native fork', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-copy-bot-multi-'))
    tempDirs.push(dir)

    const workspace = path.join(dir, 'workspace')
    const repoA = path.join(workspace, 'repo-a')
    const repoB = path.join(workspace, 'repo-b')
    const srcContainer = path.join(dir, 'wt-bot-src')
    const srcRepoA = path.join(srcContainer, 'repo-a')
    const srcRepoB = path.join(srcContainer, 'repo-b')
    const copyContainer = path.join(dir, 'wt-bot-copy')
    const copyRepoA = path.join(copyContainer, 'repo-a')
    const copyRepoB = path.join(copyContainer, 'repo-b')
    await Promise.all([
      mkdir(repoA, { recursive: true }),
      mkdir(repoB, { recursive: true }),
      mkdir(srcRepoA, { recursive: true }),
      mkdir(srcRepoB, { recursive: true }),
      mkdir(copyRepoA, { recursive: true }),
      mkdir(copyRepoB, { recursive: true }),
    ])

    const sourceWorktree: WorktreeRecord = {
      path: srcContainer,
      cwd: srcRepoA,
      branch: 'kettu/bot-src',
      base: 'main',
      baseOid: BASE_OID,
      repositories: [
        { repo: repoA, path: srcRepoA, base: 'main', baseOid: BASE_OID },
        { repo: repoB, path: srcRepoB, base: 'dev', baseOid: BASE_OID },
      ],
    }
    const copiedWorktree: WorktreeRecord = {
      path: copyContainer,
      cwd: copyRepoA,
      branch: 'kettu/bot-copy',
      base: 'refs/heads/kettu/bot-src',
      baseOid: FORK_OID,
      repositories: [
        { repo: repoA, path: copyRepoA, base: 'refs/heads/kettu/bot-src', baseOid: FORK_OID },
        { repo: repoB, path: copyRepoB, base: 'refs/heads/kettu/bot-src', baseOid: FORK_OID },
      ],
    }

    const createCalls: Array<{
      projectPath: string
      request: Parameters<WorktreeManager['create']>[1]
    }> = []
    const worktrees = {
      settings: () => ({ waitForSetup: false }) as never,
      prepare: async (_p: string, _r: WorktreeRecord, onState: (s: unknown) => void) => {
        onState({ state: 'ready' })
        return { state: 'ready' }
      },
      stop: () => {},
      inspect: async () => ({
        path: copyContainer,
        branch: copiedWorktree.branch,
        head: FORK_OID,
        uncommitted: 0,
        ahead: 0,
        behind: 0,
      }),
      remove: async () => ({ branchDeleted: true }),
      create: vi.fn(
        async (projectPath: string, request: Parameters<WorktreeManager['create']>[1]) => {
          createCalls.push({ projectPath, request: { ...request } })
          return copiedWorktree
        },
      ),
    } as unknown as WorktreeManager

    const seed: SessionRecord = {
      id: 'bot-work-multi',
      agentId: 'claude-code',
      acpSessionId: 'acp-bot-work-multi',
      projectPath: repoA,
      projectOwner: workspace,
      title: 'Bot multi-repo fix',
      createdAt: 1,
      updatedAt: 100,
      lastViewedAt: 100,
      parentId: 'bot-main-1',
      origin: 'bot_work',
      bot: {
        botId: 'bot-1',
        role: 'work',
        botName: 'Issue Bot',
        botHandle: 'issue-bot',
        sourceKind: 'main',
      },
      description: null,
      branch: sourceWorktree.branch,
      worktree: sourceWorktree,
      promptPrefixSnapshot: {
        acpSessionId: 'acp-bot-work-multi',
        memory: null,
        botContext: '<kettu-bot-work>source-bot-context</kettu-bot-work>',
        systemPromptAppend: `<kettu-bot-work>bot-only-guide</kettu-bot-work>\n\n<kettu-workspace>\n- repo-a (primary cwd): ${srcRepoA}\n- repo-b (additional directory): ${srcRepoB}\n</kettu-workspace>`,
      },
    }

    const h = await createForkWorktreeHarness({ dir, worktrees, seedRecords: [seed] })

    const copied = await h.sessions.copyBotWorkSession('bot-work-multi')
    await h.sessions.flush()

    expect(copied.origin).toBe('user')
    expect(copied.bot).toBeNull()
    expect(createCalls).toHaveLength(1)
    expect(createCalls[0]!.request).toEqual({
      base: 'refs/heads/kettu/bot-src',
      repositories: [repoA, repoB],
      projectRoot: workspace,
      text: 'Bot multi-repo fix',
    })

    expect(h.forkCalls).toHaveLength(1)
    const forkCall = h.forkCalls[0]!
    expect(forkCall.cwd).toBe(copyRepoA)
    expect(forkCall.cwd).not.toBe(copyContainer)
    expect(forkCall.options?.additionalDirectories).toEqual([copyRepoB])
    expect(forkCall.options?.workspace).toContain(copyRepoA)
    expect(forkCall.options?.workspace).toContain(copyRepoB)
    expect(forkCall.options?.workspace).not.toContain(srcContainer)
    expect(forkCall.options?.systemPromptAppend).toContain(copyRepoA)
    expect(forkCall.options?.systemPromptAppend).toContain(copyRepoB)
    expect(forkCall.options?.systemPromptAppend).toContain('user-guide')
    expect(forkCall.options?.systemPromptAppend).not.toContain(srcContainer)
    expect(forkCall.options?.systemPromptAppend).not.toContain('bot-only-guide')
    expect(forkCall.options?.botContext).toBeUndefined()
    expect(h.folderDeclaredCalls[h.folderDeclaredCalls.length - 1]).toBe(copyRepoA)

    // Restart recovery uses own.cwd and the copied worktree context.
    h.sessions.shutdown()
    await h.sessions.flush()
    const restarted = await createForkWorktreeHarness({ dir, worktrees })
    expect(restarted.sessions.sessionFolder(copied.id)).toBe(copyRepoA)
    await restarted.sessions.prompt(copied.id, [{ type: 'text', text: 'Resume copied work' }])
    await vi.waitFor(() =>
      expect(restarted.resumeCalls.length + restarted.loadCalls.length).toBeGreaterThan(0),
    )
    await vi.waitFor(async () => {
      expect((await restarted.sessions.snapshot(copied.id)).session.status).toBe('ready')
    })
    const attachCall = restarted.resumeCalls[0] ?? restarted.loadCalls[0]!
    expect(attachCall.cwd).toBe(copyRepoA)
    expect(attachCall.options?.additionalDirectories).toEqual([copyRepoB])
    expect(attachCall.options?.systemPromptAppend).toContain(copyRepoA)
    expect(attachCall.options?.systemPromptAppend).not.toContain(srcContainer)
    expect(attachCall.options?.systemPromptAppend).not.toContain('bot-only-guide')
  })

  it('passes singleRepository: true for copyBotWorkSession on a single-repo subdirectory worktree in both native and carried paths', async () => {
    for (const forkSupported of [true, false]) {
      const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-copy-bot-single-'))
      tempDirs.push(dir)

      const workspace = path.join(dir, 'multi-workspace')
      const subDir = path.join(workspace, 'repo-0', 'apps', 'web')
      const srcWtRoot = path.join(dir, 'wt-bot-single-src')
      const srcWtCwd = path.join(srcWtRoot, 'apps', 'web')
      const copyWtRoot = path.join(dir, 'wt-bot-single-copy')
      const copyWtCwd = path.join(copyWtRoot, 'apps', 'web')
      await Promise.all([
        mkdir(subDir, { recursive: true }),
        mkdir(srcWtCwd, { recursive: true }),
        mkdir(copyWtCwd, { recursive: true }),
      ])

      const projectReposSpy = vi.fn(async () => ({
        projectRoot: workspace,
        repositories: Array.from({ length: 10 }, (_, idx) => path.join(workspace, `repo-${idx}`)),
      }))
      const gitCreateRequests: WorktreeRequest[] = []
      const fakeGit = makeFakeWorktreeGit(async (request) => {
        gitCreateRequests.push(request)
        return {
          path: copyWtRoot,
          cwd: copyWtCwd,
          branch: 'kettu/bot-single-copy',
          base: request.base ?? 'HEAD',
          baseOid: FORK_OID,
        }
      })
      const realManager = new WorktreeManager({
        git: fakeGit,
        platform: 'darwin',
        settings: () => ({
          branchTemplate: 'kettu/{slug}',
          setup: '',
          waitForSetup: false,
          copy: [],
        }),
        root: () => dir,
        projectRepositories: projectReposSpy,
        env: async () => ({}),
        log: () => {},
      })

      const seed: SessionRecord = {
        id: 'bot-single-sub',
        agentId: 'claude-code',
        acpSessionId: 'acp-bot-single-sub',
        projectPath: subDir,
        projectOwner: workspace,
        title: 'Bot subdir fix',
        createdAt: 1,
        updatedAt: 100,
        lastViewedAt: 100,
        parentId: 'bot-main-1',
        origin: 'bot_work',
        bot: {
          botId: 'bot-1',
          role: 'work',
          botName: 'Issue Bot',
          botHandle: 'issue-bot',
          sourceKind: 'main',
        },
        description: null,
        branch: 'kettu/bot-single-src',
        worktree: {
          path: srcWtRoot,
          cwd: srcWtCwd,
          branch: 'kettu/bot-single-src',
          base: 'main',
          baseOid: BASE_OID,
        },
      }

      const h = await createForkWorktreeHarness({
        dir,
        forkSupported,
        worktrees: realManager,
        seedRecords: [seed],
      })

      const copied = await h.sessions.copyBotWorkSession('bot-single-sub')
      await h.sessions.flush()

      expect(projectReposSpy).not.toHaveBeenCalled()
      expect(gitCreateRequests).toHaveLength(1)
      expect(gitCreateRequests[0]!.base).toBe('refs/heads/kettu/bot-single-src')
      expect(gitCreateRequests[0]!.projectRepositories).toBeUndefined()
      expect(gitCreateRequests[0]!.repositories).toBeUndefined()
      expect(h.sessions.sessionFolder(copied.id)).toBe(copyWtCwd)

      if (forkSupported) {
        expect(h.forkCalls).toHaveLength(1)
        expect(h.forkCalls[0]!.cwd).toBe(copyWtCwd)
        expect(h.forkCalls[0]!.cwd).not.toBe(copyWtRoot)
      }
    }
  })

  it('keeps shared worktree cwd and frozen prompt prefix when forking with worktree="same"', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-fork-same-wt-'))
    tempDirs.push(dir)

    const workspace = path.join(dir, 'workspace')
    const repoA = path.join(workspace, 'repo-a')
    const repoB = path.join(workspace, 'repo-b')
    const srcContainer = path.join(dir, 'wt-same')
    const srcRepoA = path.join(srcContainer, 'repo-a')
    const srcRepoB = path.join(srcContainer, 'repo-b')
    await Promise.all([
      mkdir(repoA, { recursive: true }),
      mkdir(repoB, { recursive: true }),
      mkdir(srcRepoA, { recursive: true }),
      mkdir(srcRepoB, { recursive: true }),
    ])

    const frozenAppend = `<kettu-guide>frozen-user-guide</kettu-guide>\n\n<kettu-workspace>\n- repo-a (primary cwd): ${srcRepoA}\n- repo-b (additional directory): ${srcRepoB}\n</kettu-workspace>`
    const seed: SessionRecord = {
      id: 'src-same',
      agentId: 'claude-code',
      acpSessionId: 'acp-src-same',
      projectPath: repoA,
      projectOwner: workspace,
      title: 'Shared worktree fork',
      createdAt: 1,
      updatedAt: 100,
      lastViewedAt: 100,
      parentId: null,
      origin: 'user',
      description: null,
      branch: 'kettu/shared',
      worktree: {
        path: srcContainer,
        cwd: srcRepoA,
        branch: 'kettu/shared',
        base: 'main',
        baseOid: BASE_OID,
        repositories: [
          { repo: repoA, path: srcRepoA, base: 'main', baseOid: BASE_OID },
          { repo: repoB, path: srcRepoB, base: 'dev', baseOid: BASE_OID },
        ],
      },
      promptPrefixSnapshot: {
        acpSessionId: 'acp-src-same',
        memory: null,
        botContext: null,
        systemPromptAppend: frozenAppend,
      },
    }

    const h = await createForkWorktreeHarness({ dir, seedRecords: [seed] })

    await h.sessions.fork('src-same', undefined, 'same')
    await h.sessions.flush()

    expect(h.worktreeCreateCalls).toHaveLength(0)
    expect(h.forkCalls).toHaveLength(1)
    expect(h.forkCalls[0]!.cwd).toBe(srcRepoA)
    expect(h.forkCalls[0]!.options?.additionalDirectories).toEqual([srcRepoB])
    expect(h.forkCalls[0]!.options?.systemPromptAppend).toBe(frozenAppend)
  })
})

describe('pre-takeover reply fork worktree handling (#7214)', () => {
  async function createMultiAgentWorktreeHarness(options?: {
    createWorktree?: (
      projectPath: string,
      request: Parameters<WorktreeManager['create']>[1],
      seq: number,
    ) => Promise<WorktreeRecord>
    removeWorktree?: WorktreeManager['remove']
    disabledAgents?: ReadonlySet<AgentId>
  }) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-fork-takeover-wt-'))
    tempDirs.push(dir)

    const projectDir = path.join(dir, 'repo')
    const sourceWtPath = path.join(dir, 'wt-source')
    await Promise.all([
      mkdir(projectDir, { recursive: true }),
      mkdir(sourceWtPath, { recursive: true }),
    ])

    let acpSeq = 0
    let msgSeq = 0
    let createSeq = 0
    const targets = new Map<string, SessionTarget>()
    const newCalls: Array<{ agentId: AgentId; cwd: string }> = []
    const forkCalls: Array<{ agentId: AgentId; sessionId: string; cwd: string }> = []
    const createCalls: Array<{
      projectPath: string
      request: Parameters<WorktreeManager['create']>[1]
    }> = []
    const prepareCalls: WorktreeRecord[] = []
    const removeCalls: WorktreeRecord[] = []

    const makeRuntime = (agentId: AgentId, name: string) => {
      const connection: Partial<AgentConnection> = {
        isClosed: false,
        systemPromptAppend: true,
        newSession: async (cwd) => {
          newCalls.push({ agentId, cwd })
          return { sessionId: `acp-${agentId}-${++acpSeq}`, config: makeModeConfig() }
        },
        forkSession: async (sessionId, cwd) => {
          forkCalls.push({ agentId, sessionId, cwd })
          return { sessionId: `acp-${agentId}-fork-${++acpSeq}`, config: makeModeConfig() }
        },
        loadSession: async () => ({ config: makeModeConfig() }),
        resumeSession: async () => ({ config: makeModeConfig() }),
        setConfigOption: async () => makeModeConfig(),
        prompt: async (acpId): Promise<PromptResult> => {
          const seq = ++msgSeq
          targets.get(acpId)?.apply({
            patches: [
              {
                op: 'entry.add',
                entry: {
                  kind: 'agent',
                  id: `m:reply-${seq}`,
                  markdown: `Reply ${seq} from ${agentId}`,
                  attachments: [],
                  streaming: false,
                },
              },
            ],
            effects: [],
          })
          return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
        },
        cancel: async () => {},
        register: (acpId, target) => {
          targets.set(acpId, target)
        },
        unregister: (acpId) => {
          targets.delete(acpId)
        },
        reopen: () => {},
        closeSession: async () => {},
      }
      return {
        agentId,
        kettu: true,
        init: {
          name,
          version: '1.0.0',
          capabilities: {
            loadSession: true,
            resumeSession: true,
            closeSession: true,
            forkSession: true,
            forkAtMessage: true,
            mcpHttp: true,
            additionalDirectories: true,
          },
        },
        connection,
      }
    }

    const runtimes = new Map<AgentId, ReturnType<typeof makeRuntime>>([
      ['claude-code', makeRuntime('claude-code', 'Claude Code')],
      ['codex', makeRuntime('codex', 'Codex')],
    ])

    const worktrees = {
      settings: () => ({ waitForSetup: false }) as never,
      prepare: vi.fn(
        async (_project: string, record: WorktreeRecord, onState: (s: unknown) => void) => {
          prepareCalls.push(record)
          onState({ state: 'ready' })
          return { state: 'ready' }
        },
      ),
      stop: () => {},
      inspect: vi.fn(async (_project: string, record: WorktreeRecord) => ({
        exists: true,
        branchExists: true,
        head: record.baseOid,
        uncommitted: 0,
        unpushed: 0,
        merged: false,
      })),
      remove: vi.fn(async (projectPath: string, record: WorktreeRecord, opts: never) => {
        removeCalls.push(record)
        if (options?.removeWorktree) return options.removeWorktree(projectPath, record, opts)
        return { branchDeleted: true }
      }),
      create: vi.fn(
        async (projectPath: string, request: Parameters<WorktreeManager['create']>[1]) => {
          const seq = ++createSeq
          createCalls.push({ projectPath, request: { ...request } })
          if (options?.createWorktree) {
            return options.createWorktree(projectPath, request, seq)
          }
          const wtPath = seq === 1 ? sourceWtPath : path.join(dir, `wt-fork-${seq}`)
          await mkdir(wtPath, { recursive: true })
          return {
            path: wtPath,
            branch: seq === 1 ? 'kettu/source' : `kettu/fork-${seq}`,
            base: request.base ?? 'main',
            baseOid: seq === 1 ? BASE_OID : FORK_OID,
          }
        },
      ),
    } as unknown as WorktreeManager

    const store = sessionsFile(dir, () => {})
    const disabled = options?.disabledAgents ?? new Set<AgentId>()
    const sessions = new SessionManager({
      platform: 'darwin',
      agents: {
        has: (id: AgentId) => runtimes.has(id),
        name: (id: AgentId) => runtimes.get(id)?.init.name ?? id,
        isDisabled: (id: AgentId) => disabled.has(id),
        assertEnabled: (id: AgentId) => {
          if (disabled.has(id)) throw new HostError('agent_unavailable', `${id} is disabled`)
        },
        runningConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_agentId: string, config: unknown[]) => config,
        offersFullAccess: () => true,
        status: (id: AgentId) => ({
          capabilities: runtimes.get(id)!.init.capabilities,
          signIn: 'signed-in',
        }),
        whileOpening: (_agentId: string, start: Promise<unknown>) => start,
        runtime: (id: AgentId) => runtimes.get(id) ?? null,
        ensureReady: async (id: AgentId) => runtimes.get(id)!,
        authRequired: () => {},
        signedIn: () => {},
      } as unknown as AgentManager,
      projects: {
        list: () => [],
        find: () => null,
        findPrimary: () => null,
        resolveDirectory: async (folder: string) => folder,
        add: async () => {},
      } as unknown as Projects,
      scratch: {
        contains: () => false,
        create: async () => path.join(dir, 'scratch'),
      } as unknown as ScratchFolders,
      worktrees,
      mcp: {
        servers: () => [],
        library: async () => [],
        detached: () => {},
        turnEnded: () => {},
        guide: () => '<kettu-guide>user-guide</kettu-guide>',
      },
      folderDeclared: async () => ({
        servers: [],
        harnessServers: [],
        harnessDigests: [],
        turnsOff: false,
        settings: null,
        notice: null,
      }),
      projectMcp: {
        load: async () => {},
        flush: async () => {},
        allowed: () => true,
      } as never,
      file: store,
      returned: returnedFile(dir, () => {}),
      portOpen: () => true,
      threads: null,
      reportsDir: path.join(dir, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events: new Proxy({}, { get: () => () => {} }) as SessionEvents,
      settings: () => ({ startModes: {}, promptSuggestions: false }) as never,
    })
    managers.push(sessions)
    await sessions.load()

    const source = await sessions.create({
      agentId: 'claude-code',
      projectPath: projectDir,
      prompt: [{ type: 'text', text: 'Turn 1' }],
      worktree: { base: 'main' },
    })
    await vi.waitFor(async () => {
      expect((await sessions.snapshot(source.id)).session.status).toBe('ready')
    })

    await sessions.switchAgent({
      sessionId: source.id,
      agentId: 'codex',
      content: [{ type: 'text', text: 'Turn 2' }],
    })
    await vi.waitFor(async () => {
      expect((await sessions.snapshot(source.id)).session.status).toBe('ready')
    })
    await sessions.prompt(source.id, [{ type: 'text', text: 'Turn 3' }])
    await vi.waitFor(async () => {
      expect((await sessions.snapshot(source.id)).session.status).toBe('ready')
    })

    const snap = await sessions.snapshot(source.id)
    const agentReplies = snap.entries.filter((entry) => entry.kind === 'agent')
    expect(agentReplies).toHaveLength(3)
    const [replyA, replyB, replyC] = agentReplies

    // Reset creation/prepare logs so assertions only observe fork operations.
    createCalls.length = 0
    prepareCalls.length = 0
    newCalls.length = 0
    forkCalls.length = 0

    return {
      dir,
      projectDir,
      sourceWtPath,
      sessions,
      source,
      replyA: replyA!,
      replyB: replyB!,
      replyC: replyC!,
      createCalls,
      prepareCalls,
      removeCalls,
      newCalls,
      forkCalls,
      worktrees,
    }
  }

  it('creates a new worktree by default and for explicit "new", and shares only for "same", across pre- and post-takeover replies', async () => {
    const h = await createMultiAgentWorktreeHarness()

    // 1. Reply A (pre-takeover Claude Code): default worktree mode creates a new worktree.
    const forkADefault = await h.sessions.fork(h.source.id, h.replyA.id)
    expect(forkADefault.agentId).toBe('claude-code')
    expect(h.createCalls).toHaveLength(1)
    expect(h.createCalls[0]!.request.base).toBe('refs/heads/kettu/source')
    expect(forkADefault.worktree?.path).toBeTruthy()
    expect(forkADefault.worktree?.path).not.toBe(h.sourceWtPath)
    expect(h.sessions.sessionFolder(forkADefault.id)).toBe(forkADefault.worktree?.path)
    expect(h.prepareCalls).toHaveLength(1)
    expect(h.prepareCalls[0]!.path).toBe(forkADefault.worktree?.path)

    // Sending a prompt in the pre-takeover fork launches the earlier agent in the new worktree.
    await h.sessions.prompt(forkADefault.id, [{ type: 'text', text: 'Continue in new worktree' }])
    await vi.waitFor(async () => {
      expect((await h.sessions.snapshot(forkADefault.id)).session.status).toBe('ready')
    })
    expect(h.newCalls).toHaveLength(1)
    expect(h.newCalls[0]).toEqual({ agentId: 'claude-code', cwd: forkADefault.worktree!.path })

    // 2. Reply A with explicit worktree: 'new' also creates an independent worktree.
    h.createCalls.length = 0
    h.prepareCalls.length = 0
    const forkANew = await h.sessions.fork(h.source.id, h.replyA.id, 'new')
    expect(h.createCalls).toHaveLength(1)
    expect(forkANew.worktree?.path).toBeTruthy()
    expect(forkANew.worktree?.path).not.toBe(h.sourceWtPath)
    expect(forkANew.worktree?.path).not.toBe(forkADefault.worktree?.path)
    expect(h.sessions.sessionFolder(forkANew.id)).toBe(forkANew.worktree?.path)
    expect(h.prepareCalls).toHaveLength(1)

    // 3. Reply A with explicit worktree: 'same' shares the source worktree without creating one.
    h.createCalls.length = 0
    h.prepareCalls.length = 0
    const forkASame = await h.sessions.fork(h.source.id, h.replyA.id, 'same')
    expect(h.createCalls).toHaveLength(0)
    expect(h.prepareCalls).toHaveLength(0)
    expect(forkASame.worktree?.path).toBe(h.sourceWtPath)
    expect(h.sessions.sessionFolder(forkASame.id)).toBe(h.sourceWtPath)

    // 4. Control checks for post-takeover replies B and C.
    for (const reply of [h.replyB, h.replyC]) {
      h.createCalls.length = 0
      const forkedDefault = await h.sessions.fork(h.source.id, reply.id)
      expect(h.createCalls).toHaveLength(1)
      expect(forkedDefault.worktree?.path).not.toBe(h.sourceWtPath)

      h.createCalls.length = 0
      const forkedNew = await h.sessions.fork(h.source.id, reply.id, 'new')
      expect(h.createCalls).toHaveLength(1)
      expect(forkedNew.worktree?.path).not.toBe(h.sourceWtPath)

      h.createCalls.length = 0
      const forkedSame = await h.sessions.fork(h.source.id, reply.id, 'same')
      expect(h.createCalls).toHaveLength(0)
      expect(forkedSame.worktree?.path).toBe(h.sourceWtPath)
    }
  })

  it('creates a new worktree when forking a same-agent reply written before a takeover boundary', async () => {
    const h = await createMultiAgentWorktreeHarness()

    // Switch back to Claude Code so replyA has writer === source.record.agentId but beforeBoundary.
    await h.sessions.switchAgent({
      sessionId: h.source.id,
      agentId: 'claude-code',
      content: [{ type: 'text', text: 'Turn 4 back on Claude' }],
    })
    await vi.waitFor(async () => {
      expect((await h.sessions.snapshot(h.source.id)).session.status).toBe('ready')
    })

    h.createCalls.length = 0
    const forked = await h.sessions.fork(h.source.id, h.replyA.id)
    expect(h.createCalls).toHaveLength(1)
    expect(forked.worktree?.path).toBeTruthy()
    expect(forked.worktree?.path).not.toBe(h.sourceWtPath)
    expect(h.sessions.sessionFolder(forked.id)).toBe(forked.worktree?.path)
  })

  it('rejects instead of silently sharing source worktree when pre-takeover worktree creation fails', async () => {
    let failForkCreate = false
    const h = await createMultiAgentWorktreeHarness({
      createWorktree: async (projectPath, request, seq) => {
        if (failForkCreate) {
          throw new HostError('git_error', 'git worktree add failed: branch conflict')
        }
        const wtPath = path.join(path.dirname(projectPath), `wt-src-${seq}`)
        await mkdir(wtPath, { recursive: true })
        return {
          path: wtPath,
          branch: 'kettu/source',
          base: request.base ?? 'main',
          baseOid: BASE_OID,
        }
      },
    })

    const countBefore = h.sessions.list().length
    failForkCreate = true
    await expect(h.sessions.fork(h.source.id, h.replyA.id)).rejects.toThrow(/branch conflict/)
    await expect(h.sessions.fork(h.source.id, h.replyA.id, 'new')).rejects.toThrow(
      /branch conflict/,
    )
    expect(h.sessions.list()).toHaveLength(countBefore)
  })

  it('discards the created worktree if source becomes unstable while pre-takeover fork creates it', async () => {
    let releaseCreate!: () => void
    const createBlocked = new Promise<void>((resolve) => {
      releaseCreate = resolve
    })
    let createdForkWtPath = ''
    let blockNextCreate = false
    const h = await createMultiAgentWorktreeHarness({
      createWorktree: async (projectPath, request, seq) => {
        const wtPath = path.join(path.dirname(projectPath), `wt-race-${seq}`)
        await mkdir(wtPath, { recursive: true })
        if (blockNextCreate) {
          createdForkWtPath = wtPath
          await createBlocked
        }
        return {
          path: wtPath,
          branch: seq === 1 ? 'kettu/source' : `kettu/fork-${seq}`,
          base: request.base ?? 'main',
          baseOid: seq === 1 ? BASE_OID : FORK_OID,
        }
      },
    })

    blockNextCreate = true
    const forking = h.sessions.fork(h.source.id, h.replyA.id)
    await vi.waitFor(() => expect(createdForkWtPath).not.toBe(''))

    // Mutate source (switch agent) while fork worktree creation is in flight.
    await h.sessions.switchAgent({
      sessionId: h.source.id,
      agentId: 'claude-code',
      content: [{ type: 'text', text: 'Switch during fork' }],
    })
    releaseCreate()

    await expect(forking).rejects.toThrow()
    await vi.waitFor(() => {
      expect(h.removeCalls.some((wt) => wt.path === createdForkWtPath)).toBe(true)
    })
    // Wait for the turn started by switchAgent to finish so shutdown/flush drains all state writes.
    await vi.waitFor(async () => {
      expect((await h.sessions.snapshot(h.source.id)).session.status).toBe('ready')
    })
  })
})

describe('copyBotWorkSession worktree failure handling (#11109)', () => {
  function makeBotWorkSeed(
    id: string,
    projectDir: string,
    worktree: WorktreeRecord,
  ): SessionRecord {
    return {
      id,
      agentId: 'claude-code',
      acpSessionId: `acp-${id}`,
      projectPath: projectDir,
      title: 'Bot worktree task',
      createdAt: 1,
      updatedAt: 100,
      lastViewedAt: 100,
      parentId: 'bot-main-1',
      origin: 'bot_work',
      bot: {
        botId: 'bot-1',
        role: 'work',
        botName: 'Issue Bot',
        botHandle: 'issue-bot',
        sourceKind: 'main',
      },
      description: null,
      branch: worktree.branch,
      worktree,
    }
  }

  it('rejects without creating a session when worktree creation fails in both native and carried paths', async () => {
    for (const forkSupported of [true, false]) {
      const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-copy-bot-wt-fail-'))
      tempDirs.push(dir)

      const projectDir = path.join(dir, 'repo')
      const srcWtPath = path.join(dir, 'wt-src')
      await Promise.all([
        mkdir(projectDir, { recursive: true }),
        mkdir(srcWtPath, { recursive: true }),
      ])

      const createSpy = vi.fn(async () => {
        throw new HostError('git_error', 'git worktree add failed: no space left on device')
      })
      const worktrees = {
        settings: () => ({ waitForSetup: false }) as never,
        prepare: vi.fn(async (_p: string, _r: WorktreeRecord, onState: (s: unknown) => void) => {
          onState({ state: 'ready' })
          return { state: 'ready' }
        }),
        stop: () => {},
        inspect: vi.fn(async () => ({
          exists: true,
          branchExists: true,
          head: BASE_OID,
          uncommitted: 0,
          unpushed: 0,
          merged: false,
        })),
        remove: vi.fn(async () => ({ branchDeleted: true })),
        create: createSpy,
      } as unknown as WorktreeManager

      const seed = makeBotWorkSeed('bot-wt-fail', projectDir, {
        path: srcWtPath,
        branch: 'kettu/bot-src',
        base: 'main',
        baseOid: BASE_OID,
      })
      const h = await createForkWorktreeHarness({
        dir,
        forkSupported,
        worktrees,
        seedRecords: [seed],
      })

      const countBefore = h.sessions.list().length
      await expect(h.sessions.copyBotWorkSession('bot-wt-fail')).rejects.toThrow(
        /no space left on device/,
      )
      expect(h.sessions.list()).toHaveLength(countBefore)
      expect(h.forkCalls).toHaveLength(0)
      expect(createSpy).toHaveBeenCalledTimes(1)
    }
  })

  it('rejects without creating a session when the source worktree branch was already removed', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-copy-bot-wt-gone-'))
    tempDirs.push(dir)

    const projectDir = path.join(dir, 'repo')
    const srcWtPath = path.join(dir, 'wt-gone')
    await mkdir(projectDir, { recursive: true })

    const createSpy = vi.fn(async () => {
      throw new Error('worktrees.create should not run for a removed branch')
    })
    const worktrees = {
      settings: () => ({ waitForSetup: false }) as never,
      prepare: vi.fn(),
      stop: () => {},
      inspect: vi.fn(),
      remove: vi.fn(async () => ({ branchDeleted: true })),
      create: createSpy,
    } as unknown as WorktreeManager

    const seed = makeBotWorkSeed('bot-wt-gone', projectDir, {
      path: srcWtPath,
      branch: 'kettu/bot-gone',
      base: 'main',
      baseOid: BASE_OID,
      removed: 'branch',
    })
    const h = await createForkWorktreeHarness({
      dir,
      forkSupported: true,
      worktrees,
      seedRecords: [seed],
    })

    const countBefore = h.sessions.list().length
    await expect(h.sessions.copyBotWorkSession('bot-wt-gone')).rejects.toThrow(HostError)
    expect(h.sessions.list()).toHaveLength(countBefore)
    expect(createSpy).not.toHaveBeenCalled()
  })

  it('reuses the created worktree when native fork fails and falls back to carried copy', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-copy-bot-wt-fallback-'))
    tempDirs.push(dir)

    const projectDir = path.join(dir, 'repo')
    const srcWtPath = path.join(dir, 'wt-src')
    const copyWtPath = path.join(dir, 'wt-copy')
    await Promise.all([
      mkdir(projectDir, { recursive: true }),
      mkdir(srcWtPath, { recursive: true }),
      mkdir(copyWtPath, { recursive: true }),
    ])

    const copiedWorktree: WorktreeRecord = {
      path: copyWtPath,
      branch: 'kettu/bot-copy',
      base: 'refs/heads/kettu/bot-src',
      baseOid: FORK_OID,
    }
    const createSpy = vi.fn(async () => copiedWorktree)
    const removeSpy = vi.fn(async () => ({ branchDeleted: true }))
    const worktrees = {
      settings: () => ({ waitForSetup: false }) as never,
      prepare: vi.fn(async (_p: string, _r: WorktreeRecord, onState: (s: unknown) => void) => {
        onState({ state: 'ready' })
        return { state: 'ready' }
      }),
      stop: () => {},
      inspect: vi.fn(async () => ({
        exists: true,
        branchExists: true,
        head: FORK_OID,
        uncommitted: 0,
        unpushed: 0,
        merged: false,
      })),
      remove: removeSpy,
      create: createSpy,
    } as unknown as WorktreeManager

    const seed = makeBotWorkSeed('bot-wt-fallback', projectDir, {
      path: srcWtPath,
      branch: 'kettu/bot-src',
      base: 'main',
      baseOid: BASE_OID,
    })
    const h = await createForkWorktreeHarness({
      dir,
      forkSupported: true,
      forkSessionError: new Error('upstream native fork rejected'),
      worktrees,
      seedRecords: [seed],
    })

    const copied = await h.sessions.copyBotWorkSession('bot-wt-fallback')
    await h.sessions.flush()

    expect(createSpy).toHaveBeenCalledTimes(1)
    expect(removeSpy).not.toHaveBeenCalled()
    expect(copied.worktree?.path).toBe(copyWtPath)
    expect(h.sessions.sessionFolder(copied.id)).toBe(copyWtPath)
    expect(h.sessions.sessionFolder(copied.id)).not.toBe(projectDir)
  })

  it('discards the created worktree when copying fails after worktree creation', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-copy-bot-wt-discard-'))
    tempDirs.push(dir)

    const projectDir = path.join(dir, 'repo')
    const srcWtPath = path.join(dir, 'wt-src')
    const copyWtPath = path.join(dir, 'wt-discard')
    await Promise.all([
      mkdir(projectDir, { recursive: true }),
      mkdir(srcWtPath, { recursive: true }),
      mkdir(copyWtPath, { recursive: true }),
    ])

    const copiedWorktree: WorktreeRecord = {
      path: copyWtPath,
      branch: 'kettu/bot-discard',
      base: 'refs/heads/kettu/bot-src',
      baseOid: FORK_OID,
    }
    const removeSpy = vi.fn(async () => ({ branchDeleted: true }))
    const worktrees = {
      settings: () => ({ waitForSetup: false }) as never,
      prepare: vi.fn(),
      stop: () => {},
      inspect: vi.fn(async () => ({
        exists: true,
        branchExists: true,
        head: FORK_OID,
        uncommitted: 0,
        unpushed: 0,
        merged: false,
      })),
      remove: removeSpy,
      create: vi.fn(async () => copiedWorktree),
    } as unknown as WorktreeManager

    const seed = makeBotWorkSeed('bot-wt-discard', projectDir, {
      path: srcWtPath,
      branch: 'kettu/bot-src',
      base: 'main',
      baseOid: BASE_OID,
    })
    const h = await createForkWorktreeHarness({
      dir,
      forkSupported: false,
      disabledAgents: new Set<AgentId>(['claude-code']),
      worktrees,
      seedRecords: [seed],
    })

    const countBefore = h.sessions.list().length
    await expect(h.sessions.copyBotWorkSession('bot-wt-discard')).rejects.toThrow(/disabled/)
    expect(h.sessions.list()).toHaveLength(countBefore)
    await vi.waitFor(() => {
      expect(removeSpy).toHaveBeenCalledTimes(1)
    })
  })
})
