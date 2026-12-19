import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentId, ConfigOption, StopReason } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { AgentConnection, PromptResult, SessionOptions } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager, type SessionEvents } from '../sessions'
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
    recreate: async () => {},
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

  const sessions = new SessionManager({
    platform: 'darwin',
    agents: {
      has: (id: AgentId) => id === 'claude-code',
      name: () => 'Claude Code',
      isDisabled: () => false,
      assertEnabled: () => {},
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
