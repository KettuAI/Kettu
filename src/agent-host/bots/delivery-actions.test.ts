// Re-checking externally removed worktrees for finished Bot work without report_delivery (#11545).
// Uses ONLY temporary fake Git repositories under os.tmpdir().

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { BotRequest } from '@shared/bots'
import type { WorktreeInspection } from '@shared/git'
import type { Platform } from '@shared/platform'
import { DEFAULT_SETTINGS } from '@shared/settings'
import type { AgentId, ConfigOption, StopReason } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { AgentConnection, PromptResult } from '../connection'
import type { Caller } from '../artifacts/tools'
import { Diagnostics } from '../diagnostics'
import { createExec } from '../git/exec'
import { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionTools } from '../session-tools'
import type { SessionToolsDeps, ToolSession } from '../session-tools/types'
import { SessionManager } from '../sessions'
import type { SessionEvents } from '../sessions/deps'
import { projectsFile, returnedFile, sessionsFile } from '../storage'
import { createWorktreeGit } from '../worktrees/git'
import { isWorktreeExternallyGone } from '../worktrees/held-work'
import { WorktreeManager } from '../worktrees/manager'
import { BotManager } from './manager'
import type { BotSessionBridge } from './manager-deps'

const PLATFORM = process.platform as Platform
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_GLOBAL: os.devNull,
  GIT_CONFIG_NOSYSTEM: '1',
}

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim()
}

async function makeTempRepo(): Promise<{ dir: string; repo: string }> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-undelivered-recheck-')))
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  const repo = path.join(dir, 'repo')
  await mkdir(repo)
  await writeFile(path.join(repo, 'README.md'), 'base\n')
  git(repo, 'init', '-b', 'dev')
  git(repo, 'add', '.')
  git(repo, 'commit', '-m', 'init')
  return { dir, repo }
}

async function startHost(
  dir: string,
  repo: string,
  options: {
    autoArchiveFinishedBotWork?: boolean
    fetchProject?: (projectPath: string) => Promise<void>
    gitFetch?: (projectPath: string) => Promise<void>
  } = {},
) {
  const projects = new Projects({
    file: projectsFile(dir, () => {}),
    platform: PLATFORM,
    now: () => Date.now(),
  } as ConstructorParameters<typeof Projects>[0])
  await projects.load()
  await projects.add(repo)

  const exec = createExec(() => GIT_ENV).exec
  const worktrees = new WorktreeManager({
    git: createWorktreeGit({
      exec,
      platform: PLATFORM,
      homeDir: dir,
    }),
    platform: PLATFORM,
    root: () => path.join(dir, 'worktrees'),
    settings: (folder) => projects.worktreeSettings(folder),
    env: async () => GIT_ENV,
    log: () => {},
  })
  const inspectSpy = vi.spyOn(worktrees, 'inspect')

  const config = (mode = 'agent'): ConfigOption[] => [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: mode,
      choices: [
        { value: 'agent', name: 'agent' },
        { value: 'read-only', name: 'read-only' },
      ],
    },
  ]
  const turns: ((stopReason: StopReason) => void)[] = []
  let gitFetchEnabled = false
  let acp = 0
  const connection: Partial<AgentConnection> = {
    isClosed: false,
    systemPromptAppend: true,
    newSession: async () => ({ sessionId: `acp-${++acp}`, config: config() }),
    resumeSession: async (id) => ({ sessionId: id, config: config() }),
    setConfigOption: async (_id, optionId, value) =>
      config(optionId === 'mode' && typeof value === 'string' ? value : 'agent'),
    prompt: () =>
      new Promise<PromptResult>((resolve) => {
        turns.push((stopReason) => resolve({ stopReason, tokens: null, models: [] }))
      }),
    cancel: async () => turns.shift()?.('cancelled'),
    register: () => {},
    unregister: () => {},
    reopen: () => {},
    closeSession: async () => {},
  }
  const runtime = {
    init: { capabilities: { resumeSession: true, closeSession: true } },
    connection,
  }
  const stateOf = (summary: SessionSummary) => ({
    status: summary.status,
    permissionCount: summary.permissionCount,
    error: summary.error ?? null,
    lastTurnEndedAt: summary.lastTurn?.endedAt ?? null,
    lastTurnReason: summary.lastTurn?.reason ?? null,
    workPending: summary.workPending === true,
    interrupted: summary.interrupted ?? null,
    agentId: summary.agentId,
    ...(summary.archivedAt !== null ? { archivedAt: summary.archivedAt } : {}),
  })
  const events = {
    summary: (summary: SessionSummary) => {
      void bots.onLocalSessionUpdate({
        sessionId: summary.id,
        ...stateOf(summary),
        branch: summary.branch,
        archivedAt: summary.archivedAt,
        origin: summary.origin,
      })
    },
  }

  const scratchRoot = path.join(dir, 'scratch')
  let scratchSeq = 0
  const sessions: SessionManager = new SessionManager({
    platform: PLATFORM,
    userDataPath: dir,
    agents: {
      has: (id: AgentId) => id === 'codex',
      name: () => 'Codex',
      isDisabled: () => false,
      assertEnabled: () => {},
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_id: string, value: unknown[]) => value,
      offersFullAccess: () => true,
      status: () => ({ capabilities: {}, signIn: 'signed-in' }),
      whileOpening: (_id: string, start: Promise<unknown>) => start,
      runtime: () => runtime,
      ensureReady: async () => runtime,
      authRequired: () => {},
      signedIn: () => {},
    } as unknown as AgentManager,
    projects,
    scratch: {
      contains: (folder: string) =>
        folder === scratchRoot || folder.startsWith(`${scratchRoot}${path.sep}`),
      create: async () => {
        const folder = path.join(scratchRoot, `s-${++scratchSeq}`)
        await mkdir(folder, { recursive: true })
        return folder
      },
    } as unknown as ScratchFolders,
    worktrees,
    file: sessionsFile(dir, () => {}),
    returned: returnedFile(dir, () => {}),
    portOpen: () => true,
    threads: null,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () =>
      gitFetchEnabled && options.gitFetch
        ? ({
            fetch: (projectPath: string) => options.gitFetch!(projectPath),
            branchPullRequests: () => new Map(),
          } as never)
        : null,
    events: new Proxy(events, {
      get: (target, key) => target[key as keyof typeof target] ?? (() => {}),
    }) as unknown as SessionEvents,
    settings: () =>
      ({
        startModes: {},
        autoArchiveFinishedBotWork: options.autoArchiveFinishedBotWork ?? true,
      }) as never,
    botWorkHasActiveRequest: (sessionId) => bots.hasActiveRequestForWorkSession(sessionId),
    botWorkArchiveBlocked: (sessionId) => bots.isWorkArchiveBlocked(null, sessionId),
    botDefaultWorkVisibility: (botId, sessionId) => bots.defaultWorkVisibility(botId, sessionId),
    onBotWorkVisibilityChanged: (sessionId, visibility) => {
      bots.onWorkVisibilityChanged(sessionId, visibility)
    },
  } as ConstructorParameters<typeof SessionManager>[0])

  const reports: string[] = []
  const removeCompleted = new Set<string>()
  const bridge = {
    createMainSession: async () => ({ sessionId: 'main-1' }),
    createWorkSession: (params) => sessions.createBotWorkSession(params),
    sendMessage: async (id, content, opts) => {
      if (sessions.has(id)) {
        await sessions.queue(id, content, undefined, undefined, undefined, { from: opts?.from })
      } else {
        reports.push(JSON.stringify(content))
      }
    },
    addNotice: () => {},
    readLatestReply: async () => 'Done.',
    archiveSession: (id) => sessions.archive(id),
    stopSession: (id) => sessions.cancel(id),
    deleteSession: async () => {},
    countBotWorkSessions: () => 0,
    isBotMainNonEmpty: () => false,
    hasActiveMainSession: () => true,
    isSessionRunning: (id) => sessions.isSessionWorking(id),
    sessionHoldReason: (id) => sessions.sessionHoldReason(id),
    hasRunningWork: (id) => sessions.runningWork([id]).length > 0,
    botRefOf: (id) => sessions.botRefOf(id),
    botWorkVisibility: (id) => {
      if (!sessions.has(id)) return null
      const summary = sessions.summary(id)
      return summary.origin === 'bot_work' ? sessions.botWorkVisibilityOf(summary) : null
    },
    workState: (id) => (sessions.has(id) ? stateOf(sessions.summary(id)) : null),
    upsertReceiptJob: () => {},
    addHandoffEntry: () => null,
    updateHandoffEntry: () => {},
    worktreeState: (id) => sessions.worktreeState(id),
    isBotWorktreeMerged: (id) => sessions.isBotWorktreeMerged(id),
    recheckExternallyRemovedBotWorktree: (id, opts) =>
      sessions.recheckExternallyRemovedBotWorktree(id, opts),
    removeBotWorktree: async (id, why, opts) => {
      try {
        return await sessions.removeBotWorktree(id, why, opts)
      } finally {
        removeCompleted.add(id)
      }
    },
  } as BotSessionBridge

  const bots = new BotManager({
    userDataPath: dir,
    platform: PLATFORM,
    homeDir: dir,
    hostName: () => 'Test',
    settings: () =>
      ({
        ...DEFAULT_SETTINGS,
        autoArchiveFinishedBotWork: options.autoArchiveFinishedBotWork ?? true,
        bots: { maxConcurrent: 6 },
      }) as never,
    projects: () => projects.list(),
    projectsScanned: () => projects.listScanned(),
    agents: () => [],
    sessions: bridge,
    ...(options.fetchProject ? { fetchProject: options.fetchProject } : {}),
    emit: () => {},
    log: () => {},
    reportDebounceMs: 1,
  })
  await sessions.load()
  await bots.load()

  cleanups.push(async () => {
    bots.dispose()
    await sessions.shutdown()
    await sessions.flush()
    await projects.flush()
    projects.dispose()
  })

  const bot = await bots.create({
    name: 'Worker',
    handle: 'worker',
    agentId: 'codex',
    grants: [{ kind: 'project', hostId: null, path: repo, level: 'commands' }],
  })
  const mainSessionId = await bots.ensureMainSession(bot.id)

  async function finishCommittedWork(title: string) {
    const req = await bots.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: repo,
      title,
      prompt: 'Make a commit without calling report_delivery',
      worktree: true,
      source: { kind: 'main', sessionId: mainSessionId },
    })
    const sessionId = req.sessionId!
    await vi.waitFor(() => expect(turns.length).toBeGreaterThan(0), { timeout: 10_000 })
    const wtPath = sessions.workFolder(sessionId)!
    const branch = sessions.summary(sessionId).branch!
    await writeFile(path.join(wtPath, `${title.replace(/\s+/g, '-')}.txt`), `${title}\n`)
    git(wtPath, 'add', '.')
    git(wtPath, 'commit', '-m', title)
    turns.shift()!('end_turn')
    // Wait until the Bot request reaches delivered and the report flush has run.
    await vi.waitFor(
      async () => {
        const list = await bots.workOf(bot.id)
        expect(list.find((item) => item.id === req.id)?.status).toBe('delivered')
        expect(reports.some((r) => r.includes(title))).toBe(true)
      },
      { timeout: 10_000 },
    )
    // Wait deterministically for initial cleanUpUndelivered and sibling recheck to settle
    // (keeps because commit is unpushed/unmerged) before simulating external worktree deletion.
    const internal = bots as unknown as {
      deliveryCleaning: Set<string>
      deliveryRechecks: Map<string, boolean>
    }
    await vi.waitFor(
      () => {
        expect(removeCompleted.has(sessionId)).toBe(true)
        expect(internal.deliveryCleaning.has(req.id)).toBe(false)
        expect(internal.deliveryRechecks.size).toBe(0)
      },
      { timeout: 10_000 },
    )
    return { requestId: req.id, sessionId, wtPath, branch }
  }

  const recheckProject = (projectPath: string) =>
    (
      bots as unknown as {
        recheckProjectDeliveries: (
          projectPath: string,
          targetHostId: string | null,
        ) => Promise<void>
      }
    ).recheckProjectDeliveries(projectPath, null)

  const sweepDeliveries = () =>
    (
      bots as unknown as {
        deliveryActions: { sweepDeliveries: () => Promise<void> }
      }
    ).deliveryActions.sweepDeliveries()

  return {
    bots,
    sessions,
    bot,
    mainSessionId,
    turns,
    reports,
    removeCompleted,
    inspectSpy,
    enableGitFetch: () => {
      gitFetchEnabled = true
    },
    finishCommittedWork,
    recheckProject,
    sweepDeliveries,
  }
}

describe(
  'autoArchiveFinishedBotWork re-checking externally removed undelivered worktrees (#11545)',
  { timeout: 30_000 },
  () => {
    it('detects externally deleted worktree + deleted branch on recheck and sweep, marks removed, and auto-archives', async () => {
      const { dir, repo } = await makeTempRepo()
      const h = await startHost(dir, repo, { autoArchiveFinishedBotWork: true })

      // 1. Re-checked via recheckProjectDeliveries.
      const w1 = await h.finishCommittedWork('Undelivered PR one')
      expect(h.sessions.worktreeState(w1.sessionId)).toBe('active')
      expect(h.sessions.summary(w1.sessionId).archivedAt).toBeNull()

      // External merge workflow merges branch into dev, removes worktree, and deletes branch.
      git(repo, 'merge', '--no-ff', w1.branch, '-m', 'merge one')
      git(repo, 'worktree', 'remove', w1.wtPath)
      git(repo, 'branch', '-d', w1.branch)
      expect(existsSync(w1.wtPath)).toBe(false)

      await h.recheckProject(repo)

      expect(h.sessions.worktreeState(w1.sessionId)).toBe('removed')
      expect(h.sessions.summary(w1.sessionId).archivedAt).not.toBeNull()
      expect(
        (await h.bots.workOf(h.bot.id)).find((item) => item.id === w1.requestId)?.archivedAt,
      ).not.toBeNull()

      // 2. Re-checked via periodic sweepDeliveries (even when branch remains after merge).
      const w2 = await h.finishCommittedWork('Undelivered PR two')
      expect(h.sessions.worktreeState(w2.sessionId)).toBe('active')
      expect(h.sessions.summary(w2.sessionId).archivedAt).toBeNull()

      git(repo, 'merge', '--no-ff', w2.branch, '-m', 'merge two')
      git(repo, 'worktree', 'remove', w2.wtPath)
      expect(existsSync(w2.wtPath)).toBe(false)

      await h.sweepDeliveries()

      expect(h.sessions.worktreeState(w2.sessionId)).toBe('removed')
      expect(h.sessions.summary(w2.sessionId).archivedAt).not.toBeNull()
      // Non-destructive: merged branch ref on disk was NOT deleted by the recheck.
      expect(git(repo, 'branch', '--list', w2.branch)).toContain(w2.branch)
    })

    it('never marks gone or auto-archives when worktree dir was deleted externally but branch still has unmerged commits', async () => {
      const { dir, repo } = await makeTempRepo()
      const h = await startHost(dir, repo, { autoArchiveFinishedBotWork: true })

      const w = await h.finishCommittedWork('Unmerged missing dir')
      // Remove only the worktree folder externally WITHOUT merging or deleting the branch.
      await rm(w.wtPath, { recursive: true, force: true })
      expect(existsSync(w.wtPath)).toBe(false)

      await h.recheckProject(repo)
      await h.sweepDeliveries()

      expect(h.sessions.worktreeState(w.sessionId)).toBe('active')
      expect(h.sessions.summary(w.sessionId).archivedAt).toBeNull()
    })

    it('never treats an unmounted/unreachable disk or missing repo as deleted', async () => {
      const { dir, repo } = await makeTempRepo()
      const h = await startHost(dir, repo, { autoArchiveFinishedBotWork: true })

      const w = await h.finishCommittedWork('Unmounted disk work')
      const worktreesRoot = path.join(dir, 'worktrees')
      const movedRepo = path.join(dir, 'repo-unmounted')
      const movedWt = path.join(dir, 'worktrees-unmounted')

      // Simulate external disk unmount: both repo and worktree parent directory disappear.
      await rename(repo, movedRepo)
      await rename(worktreesRoot, movedWt)
      try {
        await h.recheckProject(repo)
        await h.sweepDeliveries()

        expect(h.sessions.worktreeState(w.sessionId)).toBe('active')
        expect(h.sessions.summary(w.sessionId).archivedAt).toBeNull()
      } finally {
        await rename(movedWt, worktreesRoot)
        await rename(movedRepo, repo)
      }
    })

    it('keeps existing worktrees untouched (whether uncommitted, unpushed, or merged) and does not loosen deletion', async () => {
      const { dir, repo } = await makeTempRepo()
      const h = await startHost(dir, repo, { autoArchiveFinishedBotWork: true })

      const w = await h.finishCommittedWork('Existing worktree stays')
      await writeFile(path.join(w.wtPath, 'dirty.txt'), 'uncommitted\n')

      await h.recheckProject(repo)
      await h.sweepDeliveries()

      expect(existsSync(w.wtPath)).toBe(true)
      expect(h.sessions.worktreeState(w.sessionId)).toBe('active')
      expect(h.sessions.summary(w.sessionId).archivedAt).toBeNull()

      // Even after committing and merging, if the worktree folder still exists on disk, recheck does NOT delete it.
      git(w.wtPath, 'add', '.')
      git(w.wtPath, 'commit', '-m', 'commit dirty')
      git(repo, 'merge', '--no-ff', w.branch, '-m', 'merge existing')

      await h.recheckProject(repo)
      await h.sweepDeliveries()

      expect(existsSync(w.wtPath)).toBe(true)
      expect(h.sessions.worktreeState(w.sessionId)).toBe('active')
      expect(h.sessions.summary(w.sessionId).archivedAt).toBeNull()
    })

    it('still records worktree.removed when autoArchiveFinishedBotWork is disabled, without archiving', async () => {
      const { dir, repo } = await makeTempRepo()
      const h = await startHost(dir, repo, { autoArchiveFinishedBotWork: false })

      const w = await h.finishCommittedWork('Manual archive mode')
      git(repo, 'merge', '--no-ff', w.branch, '-m', 'merge manual')
      git(repo, 'worktree', 'remove', w.wtPath)
      git(repo, 'branch', '-d', w.branch)

      await h.recheckProject(repo)

      expect(h.sessions.worktreeState(w.sessionId)).toBe('removed')
      expect(h.sessions.summary(w.sessionId).archivedAt).toBeNull()
    })

    it('skips inspectWorktree and fetch when the worktree folder still exists on disk (local and remote)', async () => {
      const { dir, repo } = await makeTempRepo()
      const fetchProject = vi.fn(async () => {})
      const gitFetch = vi.fn(async () => {})
      const h = await startHost(dir, repo, {
        autoArchiveFinishedBotWork: true,
        fetchProject,
        gitFetch,
      })

      const w = await h.finishCommittedWork('Still on disk')
      expect(existsSync(w.wtPath)).toBe(true)

      // Clear calls from the initial cleanUpUndelivered on turn end.
      h.inspectSpy.mockClear()
      fetchProject.mockClear()
      gitFetch.mockClear()

      // Local recheck and sweep must short-circuit on folder existence before git inspect or fetch.
      await h.recheckProject(repo)
      await h.sweepDeliveries()
      expect(h.inspectSpy).not.toHaveBeenCalled()
      expect(fetchProject).not.toHaveBeenCalled()
      expect(h.sessions.worktreeState(w.sessionId)).toBe('active')

      // Remote op: 'recheck_gone' must also short-circuit before git().fetch and inspectWorktree.
      h.enableGitFetch()
      const record = (
        h.sessions as unknown as {
          records: Map<string, { bot?: { homeHostId?: string } }>
        }
      ).records.get(w.sessionId)!
      record.bot = { ...record.bot, homeHostId: 'home-host' }
      const remoteOutcome = await h.sessions.botWorkDelivery(
        w.sessionId,
        { op: 'recheck_gone' },
        'home-host',
      )
      expect(remoteOutcome).toEqual({ result: 'kept' })
      expect(gitFetch).not.toHaveBeenCalled()
      expect(h.inspectSpy).not.toHaveBeenCalled()

      // Once the folder is actually deleted externally, remote op: 'recheck_gone' fetches and inspects.
      git(repo, 'merge', '--no-ff', w.branch, '-m', 'merge remote check')
      git(repo, 'worktree', 'remove', w.wtPath)
      const remoteGone = await h.sessions.botWorkDelivery(
        w.sessionId,
        { op: 'recheck_gone' },
        'home-host',
      )
      expect(remoteGone).toEqual({ result: 'gone' })
      expect(gitFetch).toHaveBeenCalledTimes(1)
      expect(h.inspectSpy).toHaveBeenCalledTimes(1)
      expect(h.sessions.worktreeState(w.sessionId)).toBe('removed')
    })

    it('fetches local project once per sweep for gone worktrees to detect remote merges and tolerates fetch errors', async () => {
      const { dir, repo } = await makeTempRepo()
      const originBare = path.join(dir, 'origin.git')
      const peerClone = path.join(dir, 'peer')
      git(dir, 'init', '--bare', originBare)
      git(repo, 'remote', 'add', 'origin', originBare)
      git(repo, 'push', '-u', 'origin', 'dev')
      git(dir, 'clone', originBare, peerClone)
      git(peerClone, 'checkout', 'dev')

      let shouldFailFetch = true
      const fetchProject = vi.fn(async (projectPath: string) => {
        if (shouldFailFetch) throw new Error('network offline')
        git(projectPath, 'fetch', 'origin')
      })

      const h = await startHost(dir, repo, {
        autoArchiveFinishedBotWork: true,
        fetchProject,
      })

      const w1 = await h.finishCommittedWork('Remote merged one')
      const w2 = await h.finishCommittedWork('Remote merged two')

      // Push both branches to bare origin and merge them onto origin/dev from a separate clone,
      // without fetching back into the local repo yet; remove local worktree dirs but keep branches.
      git(repo, 'push', 'origin', w1.branch, w2.branch)
      git(peerClone, 'fetch', 'origin')
      git(peerClone, 'merge', '--no-ff', `origin/${w1.branch}`, '-m', 'merge one on remote')
      git(peerClone, 'merge', '--no-ff', `origin/${w2.branch}`, '-m', 'merge two on remote')
      git(peerClone, 'push', 'origin', 'dev')

      git(repo, 'worktree', 'remove', w1.wtPath)
      git(repo, 'worktree', 'remove', w2.wtPath)
      expect(existsSync(w1.wtPath)).toBe(false)
      expect(existsSync(w2.wtPath)).toBe(false)

      // 1. When fetch fails, remote merge is not seen and both stay active/unarchived.
      fetchProject.mockClear()
      await h.sweepDeliveries()
      expect(fetchProject).toHaveBeenCalledTimes(1)
      expect(h.sessions.worktreeState(w1.sessionId)).toBe('active')
      expect(h.sessions.worktreeState(w2.sessionId)).toBe('active')
      expect(h.sessions.summary(w1.sessionId).archivedAt).toBeNull()
      expect(h.sessions.summary(w2.sessionId).archivedAt).toBeNull()

      // 2. Once fetch succeeds, one sweep fetches the project at most once and settles both worktrees.
      shouldFailFetch = false
      fetchProject.mockClear()
      await h.sweepDeliveries()
      expect(fetchProject).toHaveBeenCalledTimes(1)
      expect(h.sessions.worktreeState(w1.sessionId)).toBe('removed')
      expect(h.sessions.worktreeState(w2.sessionId)).toBe('removed')
      expect(h.sessions.summary(w1.sessionId).archivedAt).not.toBeNull()
      expect(h.sessions.summary(w2.sessionId).archivedAt).not.toBeNull()
    })

    it('delivers the user note with bots.deliveryAction into a read-only bot_private work session without weakening assertUserWritable (#12188)', async () => {
      const { dir, repo } = await makeTempRepo()
      const h = await startHost(dir, repo, { autoArchiveFinishedBotWork: false })
      const w = await h.finishCommittedWork('deliver-with-note')

      await h.bots.reportDelivery(w.sessionId, {
        summary: 'Ready to deliver',
        checks: [{ name: 'typecheck', ok: true }],
        checksMs: 500,
        rule: null,
        steps: [],
      })

      expect(h.sessions.isBotWorkReadOnly(w.sessionId)).toBe(true)
      expect(() => h.sessions.assertUserWritable(w.sessionId)).toThrow()

      await h.bots.deliveryAction(w.requestId, 'push_pr', undefined, 'mark PR as draft')

      const snap = await h.sessions.snapshot(w.sessionId)
      const delivered = snap.entries.some(
        (e) =>
          e.kind === 'user' &&
          e.content.some(
            (c) =>
              c.type === 'text' &&
              c.text.includes('open a pull request') &&
              c.text.includes('User note: mark PR as draft'),
          ),
      )
      const queued = snap.session.queue.some((q) =>
        q.content.some(
          (c) =>
            c.type === 'text' &&
            c.text.includes('open a pull request') &&
            c.text.includes('User note: mark PR as draft'),
        ),
      )
      expect(delivered || queued).toBe(true)
      expect(() => h.sessions.assertUserWritable(w.sessionId)).toThrow()
    })

    it('skips auto-archiving a local work session switched to project visibility via setBotWorkVisibility (#13808)', async () => {
      const { dir, repo } = await makeTempRepo()
      const h = await startHost(dir, repo, { autoArchiveFinishedBotWork: true })

      const req = await h.bots.dispatch({
        botId: h.bot.id,
        targetHostId: null,
        projectPath: repo,
        title: 'Switch to project while running',
        prompt: 'Inspect repo without changing files',
        worktree: true,
        source: { kind: 'main', sessionId: h.mainSessionId },
      })
      const sessionId = req.sessionId!
      await vi.waitFor(() => expect(h.turns.length).toBeGreaterThan(0), { timeout: 10_000 })

      h.sessions.setBotWorkVisibility(sessionId, 'project')
      expect(h.sessions.botWorkVisibilityOf(h.sessions.summary(sessionId))).toBe('project')

      h.turns.shift()!('end_turn')
      await vi.waitFor(
        async () => {
          const list = await h.bots.workOf(h.bot.id)
          expect(list.find((item) => item.id === req.id)?.status).toBe('delivered')
          expect(h.reports.some((r) => r.includes('Switch to project while running'))).toBe(true)
          expect(h.removeCompleted.has(sessionId)).toBe(true)
        },
        { timeout: 10_000 },
      )
      const internal = h.bots as unknown as {
        deliveryCleaning: Set<string>
        flushingReports: Map<string, number>
      }
      await vi.waitFor(
        () => {
          expect(internal.deliveryCleaning.has(req.id)).toBe(false)
          expect(internal.flushingReports.size).toBe(0)
        },
        { timeout: 10_000 },
      )

      expect(h.sessions.worktreeState(sessionId)).toBe('removed')
      await h.recheckProject(repo)
      await h.sweepDeliveries()
      expect(h.sessions.summary(sessionId).archivedAt).toBeNull()
      expect(
        (await h.bots.workOf(h.bot.id)).find((item) => item.id === req.id)?.archivedAt,
      ).toBeNull()

      // Switching back to bot_private after finish must not archive immediately on the toggle,
      // and the subsequent sweep archives it once eligible again.
      h.sessions.setBotWorkVisibility(sessionId, 'bot_private')
      await Promise.resolve()
      expect(h.sessions.summary(sessionId).archivedAt).toBeNull()
      await h.sweepDeliveries()
      expect(h.sessions.summary(sessionId).archivedAt).not.toBeNull()
      expect(
        (await h.bots.workOf(h.bot.id)).find((item) => item.id === req.id)?.archivedAt,
      ).not.toBeNull()
    })

    it('keeps legacy workspace sessions without explicit visibility bot_private even when showWorkInProjects is true (#13808)', async () => {
      const { dir, repo } = await makeTempRepo()
      const h = await startHost(dir, repo, { autoArchiveFinishedBotWork: true })
      await h.bots.update(h.bot.id, { showWorkInProjects: true })

      // 1. Legacy workspace session inside <userDataPath>/bots/<botId>/workspace with no bot.visibility.
      const wsDir = path.join(dir, 'bots', h.bot.id, 'workspace')
      await mkdir(wsDir, { recursive: true })
      const wsCreated = await h.sessions.createBotWorkSession({
        projectPath: wsDir,
        agentId: 'codex',
        model: null,
        prompt: 'Workspace check',
        title: 'Legacy workspace check',
        level: 'full',
        registerProject: false,
        bot: {
          botId: h.bot.id,
          role: 'work',
          botName: h.bot.name,
          botHandle: h.bot.handle,
          sourceKind: 'main',
        },
      })
      await vi.waitFor(() => expect(h.turns.length).toBeGreaterThan(0), { timeout: 10_000 })
      h.turns.shift()!('end_turn')
      await vi.waitFor(() => expect(h.sessions.summary(wsCreated.sessionId).status).toBe('ready'), {
        timeout: 10_000,
      })
      const wsSummary = h.sessions.summary(wsCreated.sessionId)
      expect(wsSummary.bot?.visibility).toBeUndefined()
      expect(h.sessions.botWorkVisibilityOf(wsSummary)).toBe('bot_private')
      expect(h.sessions.isBotWorkReadOnly(wsCreated.sessionId)).toBe(true)
      const wsReq = {
        id: 'req-legacy-ws',
        botId: h.bot.id,
        title: 'Legacy workspace check',
        prompt: 'Workspace check',
        summary: 'Done.',
        error: null,
        branch: null,
        targetHostId: null,
        targetHostName: 'Test',
        projectPath: wsDir,
        projectName: '',
        workspace: undefined,
        sessionId: wsCreated.sessionId,
        status: 'delivered',
        source: { kind: 'main' },
        archivedAt: null,
        worktree: false,
        visibility: undefined,
      } as unknown as BotRequest
      const internal = h.bots as unknown as {
        requests: Map<string, BotRequest>
        deliveryActions: {
          maybeAutoArchiveFinishedWork: (request: BotRequest) => Promise<boolean>
        }
      }
      internal.requests.set('req-legacy-ws', wsReq)
      await expect(internal.deliveryActions.maybeAutoArchiveFinishedWork(wsReq)).resolves.toBe(true)
      expect(h.sessions.summary(wsCreated.sessionId).archivedAt).not.toBeNull()

      // 2. Legacy project session in registered repo with no bot.visibility inherits 'project' and skips auto-archive.
      const projCreated = await h.sessions.createBotWorkSession({
        projectPath: repo,
        agentId: 'codex',
        model: null,
        prompt: 'Project check',
        title: 'Legacy project check',
        level: 'full',
        bot: {
          botId: h.bot.id,
          role: 'work',
          botName: h.bot.name,
          botHandle: h.bot.handle,
          sourceKind: 'main',
        },
      })
      await vi.waitFor(() => expect(h.turns.length).toBeGreaterThan(0), { timeout: 10_000 })
      h.turns.shift()!('end_turn')
      await vi.waitFor(
        () => expect(h.sessions.summary(projCreated.sessionId).status).toBe('ready'),
        { timeout: 10_000 },
      )
      const projSummary = h.sessions.summary(projCreated.sessionId)
      expect(projSummary.bot?.visibility).toBeUndefined()
      expect(h.sessions.botWorkVisibilityOf(projSummary)).toBe('project')
      expect(h.sessions.isBotWorkReadOnly(projCreated.sessionId)).toBe(false)
      const projReq = {
        id: 'req-legacy-proj',
        botId: h.bot.id,
        title: 'Legacy project check',
        prompt: 'Project check',
        summary: 'Done.',
        error: null,
        branch: null,
        targetHostId: null,
        targetHostName: 'Test',
        projectPath: repo,
        projectName: 'repo',
        workspace: undefined,
        sessionId: projCreated.sessionId,
        status: 'delivered',
        source: { kind: 'main' },
        archivedAt: null,
        worktree: false,
        visibility: undefined,
      } as unknown as BotRequest
      internal.requests.set('req-legacy-proj', projReq)
      await expect(internal.deliveryActions.maybeAutoArchiveFinishedWork(projReq)).resolves.toBe(
        false,
      )
      expect(h.sessions.summary(projCreated.sessionId).archivedAt).toBeNull()

      // 3. Unregistered extra folder with no bot.visibility falls back to 'bot_private' and auto-archives.
      const extraDir = path.join(dir, 'extra-notes')
      await mkdir(extraDir, { recursive: true })
      const extraCreated = await h.sessions.createBotWorkSession({
        projectPath: extraDir,
        agentId: 'codex',
        model: null,
        prompt: 'Extra folder check',
        title: 'Extra folder check',
        level: 'full',
        registerProject: false,
        bot: {
          botId: h.bot.id,
          role: 'work',
          botName: h.bot.name,
          botHandle: h.bot.handle,
          sourceKind: 'main',
        },
      })
      await vi.waitFor(() => expect(h.turns.length).toBeGreaterThan(0), { timeout: 10_000 })
      h.turns.shift()!('end_turn')
      await vi.waitFor(
        () => expect(h.sessions.summary(extraCreated.sessionId).status).toBe('ready'),
        { timeout: 10_000 },
      )
      const extraSummary = h.sessions.summary(extraCreated.sessionId)
      expect(extraSummary.bot?.visibility).toBeUndefined()
      expect(h.sessions.botWorkVisibilityOf(extraSummary)).toBe('bot_private')
      expect(h.sessions.isBotWorkReadOnly(extraCreated.sessionId)).toBe(true)
      const extraReq = {
        id: 'req-legacy-extra',
        botId: h.bot.id,
        title: 'Extra folder check',
        prompt: 'Extra folder check',
        summary: 'Done.',
        error: null,
        branch: null,
        targetHostId: null,
        targetHostName: 'Test',
        projectPath: extraDir,
        projectName: 'extra-notes',
        workspace: undefined,
        extraFolder: true,
        sessionId: extraCreated.sessionId,
        status: 'delivered',
        source: { kind: 'main' },
        archivedAt: null,
        worktree: false,
        visibility: undefined,
      } as unknown as BotRequest
      internal.requests.set('req-legacy-extra', extraReq)
      await expect(internal.deliveryActions.maybeAutoArchiveFinishedWork(extraReq)).resolves.toBe(
        true,
      )
      expect(h.sessions.summary(extraCreated.sessionId).archivedAt).not.toBeNull()
    })

    it('keeps background auto-archive off while reporting active, limit-waiting, and pending-delivery work as archive-blocked', async () => {
      const { dir, repo } = await makeTempRepo()
      const h = await startHost(dir, repo, { autoArchiveFinishedBotWork: false })
      const internal = h.bots as unknown as {
        requests: Map<string, BotRequest>
        deliveryActions: {
          maybeAutoArchiveFinishedWork(req: BotRequest): Promise<boolean>
        }
      }
      const mkReq = (overrides: Partial<BotRequest>): BotRequest =>
        ({
          id: `req-${Math.random().toString(36).slice(2)}`,
          botId: h.bot.id,
          title: 'Check work',
          prompt: 'Check work',
          summary: 'Done.',
          error: null,
          branch: null,
          targetHostId: null,
          targetHostName: 'Test',
          projectPath: repo,
          projectName: 'repo',
          sessionId: 'sess-work',
          status: 'delivered',
          source: { kind: 'main' },
          archivedAt: null,
          worktree: false,
          visibility: 'bot_private',
          ...overrides,
        }) as unknown as BotRequest

      const clean = mkReq({ id: 'req-clean', sessionId: 'sess-clean' })
      internal.requests.set(clean.id, clean)
      await expect(internal.deliveryActions.maybeAutoArchiveFinishedWork(clean)).resolves.toBe(
        false,
      )
      expect(h.bots.isWorkArchiveBlocked(null, 'sess-clean')).toBe(false)

      const running = mkReq({ id: 'req-run', sessionId: 'sess-run', status: 'running' })
      internal.requests.set(running.id, running)
      expect(h.bots.isWorkArchiveBlocked(null, 'sess-run')).toBe(true)

      const waitingLimit = mkReq({
        id: 'req-limit',
        sessionId: 'sess-limit',
        status: 'running',
        continuesAt: Date.now() + 60_000,
      })
      internal.requests.set(waitingLimit.id, waitingLimit)
      expect(h.bots.isWorkArchiveBlocked(null, 'sess-limit')).toBe(true)

      const pendingDelivery = mkReq({
        id: 'req-delivery',
        sessionId: 'sess-delivery',
        status: 'delivered',
        delivery: {
          summary: 'Ready',
          checks: [],
          checksMs: null,
          rule: null,
          steps: [],
          base: 'main',
          added: 3,
          removed: 0,
          files: 1,
          reportedAt: 1000,
        },
      })
      internal.requests.set(pendingDelivery.id, pendingDelivery)
      expect(h.bots.isWorkArchiveBlocked(null, 'sess-delivery')).toBe(true)

      const settledDelivery = mkReq({
        id: 'req-settled',
        sessionId: 'sess-settled',
        status: 'delivered',
        worktree: true,
        delivery: {
          summary: 'Merged',
          checks: [],
          checksMs: null,
          rule: null,
          steps: [{ kind: 'merge', state: 'done' }],
          base: 'main',
          added: 3,
          removed: 0,
          files: 1,
          reportedAt: 1000,
          cleanedAt: 2000,
        },
      })
      internal.requests.set(settledDelivery.id, settledDelivery)
      expect(h.bots.isWorkArchiveBlocked(null, 'sess-settled')).toBe(false)

      const uncleanedDelivery = mkReq({
        id: 'req-uncleaned-delivery',
        sessionId: 'sess-uncleaned-delivery',
        status: 'delivered',
        worktree: true,
        delivery: {
          summary: 'Kept worktree after discard',
          checks: [],
          checksMs: null,
          rule: null,
          steps: [],
          base: 'main',
          added: 2,
          removed: 0,
          files: 1,
          choice: 'discard',
          reportedAt: 1000,
        },
      })
      internal.requests.set(uncleanedDelivery.id, uncleanedDelivery)
      expect(h.bots.isWorkArchiveBlocked(null, 'sess-uncleaned-delivery')).toBe(true)

      const remoteUncleaned = mkReq({
        id: 'req-remote-wt',
        sessionId: 'sess-remote-wt',
        targetHostId: 'peer-1',
        status: 'delivered',
        worktree: true,
      })
      internal.requests.set(remoteUncleaned.id, remoteUncleaned)
      expect(h.bots.isWorkArchiveBlocked('peer-1', 'sess-remote-wt')).toBe(true)
      const cleanedSet = (h.bots as unknown as { cleanedUndeliveredWorktrees: Set<string> })
        .cleanedUndeliveredWorktrees
      cleanedSet.add(remoteUncleaned.id)
      expect(h.bots.isWorkArchiveBlocked('peer-1', 'sess-remote-wt')).toBe(false)
    })

    it('blocks explicit archive_session and remote toolArchive for finished bot_private work with an unmerged worktree when autoArchiveFinishedBotWork is off, and allows archive once removed or without a worktree', async () => {
      const { dir, repo } = await makeTempRepo()
      const h = await startHost(dir, repo, { autoArchiveFinishedBotWork: false })
      const mainToolSession: ToolSession = {
        id: h.mainSessionId,
        title: 'Main',
        agentId: 'codex',
        status: 'running',
        updatedAt: 0,
        createdAt: 0,
        parentId: null,
        startedBy: null,
        archived: false,
        projectPath: '',
        origin: 'bot_main',
        botId: h.bot.id,
      }
      const tools = new SessionTools({
        info: (sid: string) =>
          h.sessions.has(sid)
            ? h.sessions.sessionInfo(sid)
            : sid === h.mainSessionId
              ? mainToolSession
              : null,
        list: (projectPath: string) => h.sessions.toolSessions(projectPath),
        listAll: () => h.sessions.allToolSessions(),
        agentName: () => 'Codex',
        work: (sid: string) => h.sessions.runningWork([sid]),
        archiveAfterTurn: (sid: string, byAgent: string) =>
          h.sessions.archiveWhenIdle(sid, byAgent),
        archiveNow: (sid: string, byAgent: string) => h.sessions.archiveStarted(sid, byAgent),
        unarchive: (sid: string) => h.sessions.unarchive(sid),
        autoArchiveSettings: () => ({ finishedSessions: true, finishedBotWork: false }),
        botIdOfSession: (sid: string) =>
          h.bots.botIdOfMainSession(sid) ?? h.sessions.botIdOfSession(sid),
        botDefaultWorkVisibility: (botId: string, sid?: string) =>
          h.bots.defaultWorkVisibility(botId, sid),
        isOwnerDirectBot: () => true,
        limits: () => DEFAULT_SETTINGS.startedSessions,
      } as unknown as SessionToolsDeps)
      const caller: Caller = { sessionId: h.mainSessionId, project: '' }

      // 1. Finished bot_private worktree session with 1 unmerged commit and NO report_delivery:
      // both local archive_session and remote toolArchive receiver must refuse.
      const w1 = await h.finishCommittedWork('Unmerged private work one')
      expect(h.sessions.worktreeState(w1.sessionId)).toBe('active')
      expect(h.bots.isWorkArchiveBlocked(null, w1.sessionId)).toBe(true)
      expect(h.sessions.summary(w1.sessionId).archivedAt).toBeNull()

      const localRefused = await tools.call(caller, 'archive_session', { id: w1.sessionId })
      expect(localRefused.isError).toBe(true)
      expect(h.sessions.summary(w1.sessionId).archivedAt).toBeNull()

      await expect(
        h.sessions.archiveFromTool(w1.sessionId, true, { callerBotId: h.bot.id }),
      ).rejects.toMatchObject({ code: 'conflict' })
      expect(h.sessions.summary(w1.sessionId).archivedAt).toBeNull()

      // Simulate a paired remote receiver without the home host's BotManager:
      // archiveFromTool must still refuse based on the session's active worktree record.
      const sessionDeps = (
        h.sessions as unknown as { deps: { botWorkArchiveBlocked?: (id: string) => boolean } }
      ).deps
      const prevBlocked = sessionDeps.botWorkArchiveBlocked
      sessionDeps.botWorkArchiveBlocked = undefined
      try {
        await expect(
          h.sessions.archiveFromTool(w1.sessionId, true, { callerBotId: h.bot.id }),
        ).rejects.toMatchObject({ code: 'conflict' })
      } finally {
        sessionDeps.botWorkArchiveBlocked = prevBlocked
      }
      expect(h.sessions.summary(w1.sessionId).archivedAt).toBeNull()

      // 2. Once the branch is merged and the worktree is removed, background auto-archive stays
      // off, while explicit local archive_session succeeds.
      git(repo, 'merge', '--no-ff', w1.branch, '-m', 'merge private work one')
      git(repo, 'worktree', 'remove', w1.wtPath)
      git(repo, 'branch', '-d', w1.branch)
      await h.recheckProject(repo)

      expect(h.sessions.worktreeState(w1.sessionId)).toBe('removed')
      expect(h.bots.isWorkArchiveBlocked(null, w1.sessionId)).toBe(false)
      expect(h.sessions.summary(w1.sessionId).archivedAt).toBeNull()

      const localArchived = await tools.call(caller, 'archive_session', { id: w1.sessionId })
      expect(localArchived.isError).not.toBe(true)
      expect(h.sessions.summary(w1.sessionId).archivedAt).not.toBeNull()

      // 3. Second merged+removed worktree session succeeds via remote toolArchive receiver
      // (archiveFromTool) even without Home Host's botWorkArchiveBlocked.
      const w2 = await h.finishCommittedWork('Unmerged private work two')
      git(repo, 'merge', '--no-ff', w2.branch, '-m', 'merge private work two')
      git(repo, 'worktree', 'remove', w2.wtPath)
      git(repo, 'branch', '-d', w2.branch)
      await h.recheckProject(repo)
      expect(h.sessions.worktreeState(w2.sessionId)).toBe('removed')

      sessionDeps.botWorkArchiveBlocked = undefined
      try {
        await h.sessions.archiveFromTool(w2.sessionId, true, { callerBotId: h.bot.id })
      } finally {
        sessionDeps.botWorkArchiveBlocked = prevBlocked
      }
      expect(h.sessions.summary(w2.sessionId).archivedAt).not.toBeNull()

      // 4. Finished bot_private work with worktree: false archives cleanly via archive_session.
      const noWtReq = await h.bots.dispatch({
        botId: h.bot.id,
        targetHostId: null,
        projectPath: repo,
        title: 'No-worktree private work',
        prompt: 'Inspect without worktree',
        level: 'read',
        worktree: false,
        source: { kind: 'main', sessionId: h.mainSessionId },
      })
      const noWtSessionId = noWtReq.sessionId!
      await vi.waitFor(() => expect(h.turns.length).toBeGreaterThan(0), { timeout: 10_000 })
      h.turns.shift()!('end_turn')
      await vi.waitFor(
        async () => {
          const list = await h.bots.workOf(h.bot.id)
          expect(list.find((item) => item.id === noWtReq.id)?.status).toBe('delivered')
        },
        { timeout: 10_000 },
      )
      expect(h.sessions.worktreeState(noWtSessionId)).toBe('none')
      expect(h.bots.isWorkArchiveBlocked(null, noWtSessionId)).toBe(false)

      const noWtArchived = await tools.call(caller, 'archive_session', { id: noWtSessionId })
      expect(noWtArchived.isError).not.toBe(true)
      expect(h.sessions.summary(noWtSessionId).archivedAt).not.toBeNull()

      // 5. Finished bot_private work with project: null (scratch) archives cleanly via both local
      // archive_session and remote toolArchive receiver.
      const scratchLocal = await h.sessions.create(
        {
          agentId: 'codex',
          projectPath: null,
          title: 'Scratch private local',
          bot: {
            botId: h.bot.id,
            botName: h.bot.name,
            botHandle: h.bot.handle,
            role: 'work',
            visibility: 'bot_private',
          },
        },
        'win-1',
      )
      expect(h.sessions.worktreeState(scratchLocal.id)).toBe('none')
      const scratchLocalArchived = await tools.call(caller, 'archive_session', {
        id: scratchLocal.id,
      })
      expect(scratchLocalArchived.isError).not.toBe(true)
      expect(h.sessions.summary(scratchLocal.id).archivedAt).not.toBeNull()

      const scratchRemote = await h.sessions.create(
        {
          agentId: 'codex',
          projectPath: null,
          title: 'Scratch private remote',
          bot: {
            botId: h.bot.id,
            botName: h.bot.name,
            botHandle: h.bot.handle,
            role: 'work',
            visibility: 'bot_private',
          },
        },
        'win-1',
      )
      expect(h.sessions.worktreeState(scratchRemote.id)).toBe('none')
      await h.sessions.archiveFromTool(scratchRemote.id, true, { callerBotId: h.bot.id })
      expect(h.sessions.summary(scratchRemote.id).archivedAt).not.toBeNull()
    })
  },
)

describe('isWorktreeExternallyGone safety matrix', () => {
  it('enforces strict gone + settled criteria across single-repo and multi-repo inspections', () => {
    const gone = isWorktreeExternallyGone

    const base: WorktreeInspection = {
      exists: false,
      branchExists: false,
      head: null,
      uncommitted: 0,
      unpushed: 0,
      merged: false,
    }
    expect(gone(base)).toBe(true)
    expect(gone({ ...base, branchExists: true, head: 'abc', merged: true })).toBe(true)
    expect(gone({ ...base, branchExists: true, head: 'abc', merged: false })).toBe(false)
    expect(gone({ ...base, exists: true })).toBe(false)
    expect(gone({ ...base, unreachable: true })).toBe(false)
    expect(gone({ ...base, unlisted: true })).toBe(false)
    expect(gone({ ...base, unsavedHead: true })).toBe(false)
    expect(gone({ ...base, uncommitted: 1 })).toBe(false)

    // Multi-repo: all repos must be gone and settled (branch deleted or merged).
    expect(
      gone({
        ...base,
        repositories: [
          { repo: '/r1', path: '/wt/r1', ...base },
          { repo: '/r2', path: '/wt/r2', ...base, branchExists: true, head: 'abc', merged: true },
        ],
      }),
    ).toBe(true)
    expect(
      gone({
        ...base,
        repositories: [
          { repo: '/r1', path: '/wt/r1', ...base },
          { repo: '/r2', path: '/wt/r2', ...base, branchExists: true, head: 'abc', merged: false },
        ],
      }),
    ).toBe(false)
    expect(
      gone({
        ...base,
        repositories: [
          { repo: '/r1', path: '/wt/r1', ...base },
          { repo: '/r2', path: '/wt/r2', ...base, unreachable: true },
        ],
      }),
    ).toBe(false)
  })
})
