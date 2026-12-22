// Bot work on a project's current branch: only where the project's own setting allows it, and never
// at the cost of the user's folder. Runs real git, projects, worktrees and sessions together.

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentId, ConfigOption, StopReason } from '@shared/thread'
import type { BotGrantLevel, BotRemoteCall } from '@shared/bots'
import { DEFAULT_WORKTREE_SETTINGS } from '@shared/git'
import { toHostTargetProject } from '@shared/host-dispatch'
import type { Platform } from '@shared/platform'
import { DEFAULT_SETTINGS } from '@shared/settings'
import type { AgentManager } from '../agents'
import type { AgentConnection, PromptResult } from '../connection'
import { Diagnostics } from '../diagnostics'
import { createExec } from '../git/exec'
import { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from '../sessions/deps'
import { projectsFile, returnedFile, sessionsFile } from '../storage'
import { createWorktreeGit } from '../worktrees/git'
import { WorktreeManager } from '../worktrees/manager'
import { BotManager } from './manager'
import type { BotManagerDeps, BotSessionBridge } from './manager-deps'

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

async function setup(options?: {
  plainFolder?: boolean
  grant?: BotGrantLevel
  remote?: BotManagerDeps['remote']
}) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-current-branch-')))
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  const repo = path.join(dir, 'app')
  await mkdir(repo)
  await writeFile(path.join(repo, 'notes.txt'), 'committed\n')
  if (!options?.plainFolder) {
    git(repo, 'init', '-b', 'trunk')
    git(repo, 'add', '.')
    git(repo, 'commit', '-m', 'first')
  }

  const projects = new Projects({
    file: projectsFile(dir, () => {}),
    platform: PLATFORM,
    now: () => Date.now(),
  } as ConstructorParameters<typeof Projects>[0])
  await projects.load()
  await projects.add(repo)
  cleanups.push(async () => {
    await projects.flush()
    projects.dispose()
  })
  const allow = (on: boolean) =>
    projects.setWorktreeSettings(repo, { ...DEFAULT_WORKTREE_SETTINGS, botsOnCurrentBranch: on })

  const worktrees = new WorktreeManager({
    git: createWorktreeGit({
      exec: createExec(() => GIT_ENV).exec,
      platform: PLATFORM,
      homeDir: dir,
    }),
    platform: PLATFORM,
    root: () => path.join(dir, 'worktrees'),
    settings: (folder) => projects.worktreeSettings(folder),
    env: async () => GIT_ENV,
    log: () => {},
  })

  const config: ConfigOption[] = [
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
  let acp = 0
  const connection: Partial<AgentConnection> = {
    isClosed: false,
    systemPromptAppend: true,
    newSession: async () => ({ sessionId: `acp-${++acp}`, config }),
    resumeSession: async (id) => ({ sessionId: id, config }),
    setConfigOption: async () => config,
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
  const sessions = new SessionManager({
    platform: PLATFORM,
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
    scratch: { contains: () => false } as unknown as ScratchFolders,
    worktrees,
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
  await sessions.load()
  cleanups.push(async () => {
    sessions.shutdown()
    await sessions.flush()
  })

  let mainSeq = 0
  const bridge = {
    createMainSession: async () => ({ sessionId: `main-${++mainSeq}` }),
    createWorkSession: (params) => sessions.createBotWorkSession(params),
    sendMessage: async () => {},
    deliverReport: async () => true,
    addNotice: () => {},
    readLatestReply: async () => 'Done.',
    archiveSession: (id) => sessions.archive(id),
    deleteSession: async () => {},
    countBotWorkSessions: () => 0,
    isBotMainNonEmpty: () => false,
    hasActiveMainSession: () => true,
    isSessionRunning: () => false,
    upsertReceiptJob: () => {},
    addHandoffEntry: () => null,
    updateHandoffEntry: () => {},
    worktreeState: (id) => sessions.worktreeState(id),
    removeBotWorktree: (id, why) => sessions.removeBotWorktree(id, why),
  } as BotSessionBridge
  const bots = new BotManager({
    userDataPath: dir,
    platform: PLATFORM,
    homeDir: dir,
    hostName: () => 'Test',
    settings: () => ({ ...DEFAULT_SETTINGS, bots: { maxConcurrent: 6 } }) as never,
    projects: () => projects.list(),
    projectsScanned: () => projects.listScanned(),
    agents: () => [],
    sessions: bridge,
    emit: () => {},
    log: () => {},
    ...(options?.remote ? { remote: options.remote } : {}),
  } as BotManagerDeps)
  cleanups.push(() => bots.dispose())
  const level = options?.grant ?? 'commands'
  const bot = await bots.create({
    name: 'Worker',
    handle: 'worker',
    agentId: 'codex',
    grants: [
      { kind: 'project', hostId: null, path: repo, level },
      { kind: 'project', hostId: 'far', path: '/srv/api', level },
    ],
  })
  const dispatch = (title: string, currentBranch: boolean, targetHostId: string | null = null) =>
    bots.dispatch({
      botId: bot.id,
      targetHostId,
      projectPath: targetHostId === null ? repo : '/srv/api',
      title,
      prompt: title,
      ...(currentBranch ? { currentBranch: true as const } : {}),
    })
  return { dir, repo, projects, allow, sessions, bots, dispatch }
}

describe('Bot work on the current branch (#8476)', () => {
  it('isolates the work while the setting is off, also when the Bot asked for no worktree', async () => {
    const h = await setup()
    const work = await h.dispatch('Fix', true)
    expect(work).toMatchObject({ status: 'running', worktree: true })
    expect(work.currentBranch).toBeUndefined()
    expect(work.inPlace).toBeUndefined()
    expect(h.sessions.worktreeState(work.sessionId!)).toBe('active')
  })

  it('keeps isolating by default when on, and only work on the branch itself waits its turn', async () => {
    const h = await setup()
    h.allow(true)
    const direct = await h.dispatch('Direct', true)
    expect(direct).toMatchObject({ status: 'running', worktree: false, inPlace: true })
    expect(h.sessions.worktreeState(direct.sessionId!)).toBe('none')
    expect(h.sessions.summary(direct.sessionId!).projectPath).toBe(h.repo)

    const isolated = await h.dispatch('Isolated', false)
    expect(isolated).toMatchObject({ status: 'running', worktree: true })
    const second = await h.dispatch('Direct again', true)
    expect(second).toMatchObject({ status: 'queued', waitsFor: direct.id })
  })

  it('leaves the project folder, its branch and uncommitted changes alone on cleanup', async () => {
    const h = await setup()
    h.allow(true)
    const work = await h.dispatch('Direct', true)
    await writeFile(path.join(h.repo, 'notes.txt'), 'not committed\n')
    await writeFile(path.join(h.repo, 'new.txt'), 'untracked\n')
    const head = git(h.repo, 'rev-parse', 'HEAD')

    expect(await h.sessions.removeBotWorktree(work.sessionId!, 'discarded')).toBe('gone')
    await h.bots.cleanupRequests([work.id])
    expect(h.sessions.summary(work.sessionId!).archivedAt).not.toBeNull()

    expect(await readFile(path.join(h.repo, 'notes.txt'), 'utf8')).toBe('not committed\n')
    expect(existsSync(path.join(h.repo, 'new.txt'))).toBe(true)
    expect(git(h.repo, 'branch', '--show-current')).toBe('trunk')
    expect(git(h.repo, 'rev-parse', 'HEAD')).toBe(head)
  })

  it('changes nothing for read-only work or a folder without a repository', async () => {
    const readOnly = await setup({ grant: 'read' })
    readOnly.allow(true)
    const looked = await readOnly.dispatch('Look', true)
    expect(looked).toMatchObject({ level: 'read', worktree: false })
    expect(looked.inPlace).toBeUndefined()
    expect(looked.currentBranch).toBeUndefined()

    const plain = await setup({ plainFolder: true })
    plain.allow(true)
    const first = await plain.dispatch('First', true)
    expect(first).toMatchObject({ status: 'running', worktree: false, inPlace: true })
    expect(first.currentBranch).toBeUndefined()
    expect(await plain.dispatch('Second', false)).toMatchObject({
      status: 'queued',
      waitsFor: first.id,
    })
  })

  it('asks a paired computer only when its project allows it, and lets that computer decide', async () => {
    const calls: Extract<BotRemoteCall, { kind: 'dispatch_session' }>[] = []
    let allowed = false
    let isolates = false
    const h = await setup({
      remote: (async (call: BotRemoteCall) => {
        if (call.kind === 'list_targets') {
          return {
            ok: true,
            data: [
              {
                hostId: 'far',
                name: 'Far',
                platform: 'linux',
                online: true,
                self: false,
                projects: [
                  {
                    path: '/srv/api',
                    name: 'api',
                    ...(allowed ? { botsOnCurrentBranch: true } : {}),
                  },
                ],
                agents: [],
                load: null,
              },
            ],
          }
        }
        if (call.kind !== 'dispatch_session') return { ok: false, code: 'failed', message: 'no' }
        calls.push(call)
        return {
          ok: true,
          data: {
            sessionId: `far-${calls.length}`,
            branch: isolates ? 'kettu/x' : 'trunk',
            worktree: isolates,
          },
        }
      }) as BotManagerDeps['remote'],
    })

    isolates = true
    const old = await h.dispatch('Old host', true, 'far')
    expect(calls.at(-1)?.currentBranch).toBeUndefined()
    expect(old.worktree).toBe(true)

    allowed = true
    const late = await h.dispatch('Turned off meanwhile', true, 'far')
    expect(calls.at(-1)?.currentBranch).toBe(true)
    expect(late.worktree).toBe(true)
    expect(late.currentBranch).toBeUndefined()
    expect(late.inPlace).toBeUndefined()

    isolates = false
    const direct = await h.dispatch('Direct', true, 'far')
    expect(direct).toMatchObject({ status: 'running', worktree: false, inPlace: true })
  })

  it('has the computer that runs remote work check its own setting', async () => {
    const h = await setup()
    const create = () =>
      h.sessions.create(
        {
          agentId: 'codex',
          projectPath: h.repo,
          prompt: [{ type: 'text', text: 'Fix' }],
          scope: { level: 'commands', web: true },
          permissionMode: 'full-access',
          worktree: { base: 'HEAD' },
          currentBranch: true,
          bot: { botId: 'bot-1', role: 'work', requestId: 'req-1', sourceKind: 'main' },
        },
        'remote-port',
      )
    expect((await create()).worktree?.path).toBeTruthy()
    h.allow(true)
    expect((await create()).worktree).toBeUndefined()
  })

  it('stores the setting with the project and keeps it when an older client saves', async () => {
    const h = await setup()
    expect(h.projects.worktreeSettings(h.repo).botsOnCurrentBranch).toBe(false)
    h.allow(true)
    h.projects.setWorktreeSettings(h.repo, { ...DEFAULT_WORKTREE_SETTINGS, setup: 'make' })
    await h.projects.flush()
    const stored = await projectsFile(h.dir, () => {}).load()
    expect(stored.projects[0]?.worktree).toEqual({ setup: 'make', botsOnCurrentBranch: true })
    const [listed] = await h.projects.listScanned()
    expect(toHostTargetProject(listed!, PLATFORM).botsOnCurrentBranch).toBe(true)
    h.allow(false)
    expect(h.projects.list()[0]?.botsOnCurrentBranch).toBeUndefined()
  })
})
