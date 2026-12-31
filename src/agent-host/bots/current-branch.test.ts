// Bot work on a project's current branch: only where the project's own setting allows it, and never
// at the cost of the user's folder. Runs real git, projects, worktrees and sessions together.

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentId, ConfigOption, StopReason } from '@shared/thread'
import type { HostEvent } from '@shared/agent-host'
import { normalizeBotProjectPath, type BotGrantLevel, type BotRemoteCall } from '@shared/bots'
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
    lowerBotWork: (...args) => sessions.lowerBotWork(...args),
    hasRepository: (folder) => worktrees.hasRepository(folder),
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
  /** Read-only work, and what raising it to full access comes to. */
  const readOnly = async () => {
    const mainId = await bots.ensureMainSession(bot.id)
    const order = await bots.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: repo,
      title: 'Look',
      prompt: 'Look',
      mode: 'read-only',
      source: { kind: 'main', sessionId: mainId, hostId: null },
    })
    const raise = () =>
      bots.elevateWorkPermission({
        callerSessionId: mainId,
        targetHostId: null,
        sessionId: order.sessionId!,
        agentId: 'codex',
        mode: 'agent-full-access',
      })
    const now = async () => (await bots.workOf(bot.id)).find((item) => item.id === order.id)!
    return { raise, now }
  }
  return { dir, repo, projects, allow, sessions, bots, dispatch, readOnly }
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

  it('does not raise read-only work onto the branch, whatever the setting (#13887)', async () => {
    const h = await setup({ grant: 'full' })
    const work = await h.readOnly()
    for (const allowed of [false, true]) {
      h.allow(allowed)
      await expect(work.raise()).rejects.toMatchObject({
        code: 'restricted',
        message: expect.stringContaining('no worktree of its own'),
      })
      const now = await work.now()
      expect(now).toMatchObject({ level: 'read', worktree: false })
      expect(now.inPlace).toBeUndefined()
    }
    // New work that asks for the branch still gets it.
    expect(await h.dispatch('Direct', true)).toMatchObject({ status: 'running', inPlace: true })
  })

  it('raises read-only work in a project without a repository in place (#13887)', async () => {
    const h = await setup({ grant: 'full', plainFolder: true })
    const work = await h.readOnly()
    expect(await work.raise()).toBe(true)
    const now = await work.now()
    expect(now).toMatchObject({ level: 'full', worktree: false, inPlace: true })
    expect(now.currentBranch).toBeUndefined()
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

  it('propagates botsOnCurrentBranch across shallow/empty repo scans, Windows paths, and cache invalidation (#12668)', async () => {
    // 1. Windows path matching: case, separators, extended prefixes, and mapped drive paths.
    expect(normalizeBotProjectPath('c:/Work/App/', 'win32')).toBe(
      normalizeBotProjectPath('C:\\Work\\App', 'win32'),
    )
    expect(normalizeBotProjectPath('//?/C:/Work/App/', 'win32')).toBe('c:\\work\\app')
    expect(normalizeBotProjectPath('\\\\?\\unc\\SERVER\\Share\\App\\', 'win32')).toBe(
      '\\\\server\\share\\app',
    )

    const winDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-win-branch-')))
    cleanups.push(() => rm(winDir, { recursive: true, force: true, maxRetries: 5 }))
    const winProjects = new Projects({
      file: projectsFile(winDir, () => {}),
      platform: 'win32',
      now: () => 1_000,
      realpath: async (value) =>
        value.toLowerCase().startsWith('z:\\') ? `\\\\Server\\Share\\${value.slice(3)}` : value,
      isDirectory: async () => true,
    } as ConstructorParameters<typeof Projects>[0])
    await winProjects.load()
    cleanups.push(async () => {
      await winProjects.flush()
      winProjects.dispose()
    })
    await winProjects.add('C:\\Users\\Alice\\MyApp')
    await winProjects.add('Z:\\SharedRepo')
    winProjects.updateWorktreeSettings('c:/users/alice/myapp/', { botsOnCurrentBranch: true })
    expect(winProjects.worktreeSettings('C:\\Users\\Alice\\MyApp').botsOnCurrentBranch).toBe(true)
    expect(winProjects.worktreeSettings('c:/users/alice/myapp').botsOnCurrentBranch).toBe(true)
    expect(winProjects.worktreeSettings('//?/C:/Users/Alice/MyApp').botsOnCurrentBranch).toBe(true)
    winProjects.updateWorktreeSettings('z:/sharedrepo/', { botsOnCurrentBranch: true })
    expect(winProjects.worktreeSettings('Z:\\SharedRepo').botsOnCurrentBranch).toBe(true)
    expect(winProjects.worktreeSettings('\\\\server\\share\\SharedRepo').botsOnCurrentBranch).toBe(
      true,
    )

    // 2. Local + remote BotTargets cache invalidation and propagation without repo-scan gating.
    const events: HostEvent[] = []
    const dirtySessions: string[] = []
    let nowMs = 10_000
    let localAllowed = false
    let remoteAllowed = false
    let remoteListCalls = 0
    const remoteDispatches: Extract<BotRemoteCall, { kind: 'dispatch_session' }>[] = []
    const localCreates: Array<{ projectPath: string; worktree: boolean; currentBranch?: true }> = []

    const botDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-cache-branch-')))
    cleanups.push(() => rm(botDir, { recursive: true, force: true, maxRetries: 5 }))
    const makeLocalProject = (lastActivityAt = 1) => ({
      path: 'C:\\Work\\WinRepo',
      name: 'WinRepo',
      missing: false,
      lastOpenedAt: 1,
      lastActivityAt,
      // Simulate a stale/non-git shallow scan result while the project actually enables the toggle.
      repositories: [
        { path: 'C:\\Work\\WinRepo', name: 'WinRepo', source: 'root' as const, git: false },
      ],
      ...(localAllowed ? { botsOnCurrentBranch: true as const } : {}),
    })
    const mgr = new BotManager({
      userDataPath: botDir,
      platform: 'win32',
      homeDir: 'C:\\Users\\Alice',
      hostName: () => 'WinPC',
      now: () => nowMs,
      settings: () => ({ ...DEFAULT_SETTINGS, bots: { maxConcurrent: 6 } }) as never,
      projects: () => [makeLocalProject()],
      projectsScanned: async () => [makeLocalProject()],
      agents: () => [],
      sessions: {
        createMainSession: async () => ({ sessionId: 'main-win-1' }),
        createWorkSession: async (params: Parameters<BotSessionBridge['createWorkSession']>[0]) => {
          localCreates.push({
            projectPath: params.projectPath,
            worktree: params.worktree,
            ...(params.currentBranch ? { currentBranch: true as const } : {}),
          })
          return {
            sessionId: `local-${localCreates.length}`,
            branch: params.worktree ? 'kettu/isolated' : 'main',
            worktree: params.worktree,
          }
        },
        sendMessage: async () => {},
        deliverReport: async () => true,
        addNotice: () => {},
        readLatestReply: async () => 'Done.',
        archiveSession: () => {},
        deleteSession: async () => {},
        countBotWorkSessions: () => 0,
        isBotMainNonEmpty: () => false,
        hasActiveMainSession: () => true,
        isSessionRunning: () => false,
        upsertReceiptJob: () => {},
        addHandoffEntry: () => null,
        updateHandoffEntry: () => {},
        markBotContextDirty: (id: string) => dirtySessions.push(id),
      } as unknown as BotSessionBridge,
      remote: (async (call: BotRemoteCall) => {
        if (call.kind === 'list_targets') {
          remoteListCalls += 1
          return {
            ok: true,
            data: [
              {
                hostId: 'win-remote',
                name: 'Win Remote',
                platform: 'win32',
                online: true,
                self: false,
                projects: [
                  {
                    path: 'D:\\Repos\\App',
                    name: 'App',
                    ...(remoteAllowed ? { botsOnCurrentBranch: true } : {}),
                  },
                ],
                agents: [],
                load: null,
              },
            ],
          }
        }
        if (call.kind === 'dispatch_session') {
          remoteDispatches.push(call)
          return {
            ok: true,
            data: {
              sessionId: `rem-${remoteDispatches.length}`,
              branch: call.currentBranch ? 'main' : 'kettu/rem',
              worktree: !call.currentBranch,
            },
          }
        }
        return { ok: false, code: 'failed', message: 'unexpected' }
      }) as BotManagerDeps['remote'],
      emit: (event) => events.push(event),
      log: () => {},
    } as BotManagerDeps)
    cleanups.push(() => mgr.dispose())

    const bot = await mgr.create({
      name: 'WinWorker',
      handle: 'winworker',
      agentId: 'codex',
      grants: [
        { kind: 'project', hostId: null, path: 'c:/work/winrepo/', level: 'full' },
        { kind: 'project', hostId: 'win-remote', path: 'd:/repos/app/', level: 'full' },
      ],
    })
    await mgr.ensureMainSession(bot.id, 'Hi')

    // Warm targets cache and local project signature.
    const beforePreamble = await mgr.mainContextPreamble(bot.id)
    expect(beforePreamble).not.toContain('worktree: false allowed')
    expect(remoteListCalls).toBe(1)

    // Activity-only local project updates must NOT emit bot.targetsChanged or dirty chats.
    events.length = 0
    dirtySessions.length = 0
    mgr.onLocalProjectsChanged([makeLocalProject(999)])
    expect(events).toEqual([])
    expect(dirtySessions).toEqual([])

    // Toggling local botsOnCurrentBranch notifies BotTargets, dirties open chat, and honors worktree:false
    // even when passing a Windows path variant with mixed case & forward slashes and non-git shallow scan.
    localAllowed = true
    mgr.onLocalProjectsChanged([makeLocalProject(1000)])
    expect(events).toContainEqual({ type: 'bot.targetsChanged' })
    expect(dirtySessions).toContain('main-win-1')
    const afterLocalPreamble = await mgr.mainContextPreamble(bot.id)
    expect(afterLocalPreamble).toContain('worktree: false allowed')

    const localReq = await mgr.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: 'c:/work/winrepo/',
      title: 'Merge local',
      prompt: 'Merge locally',
      currentBranch: true,
    })
    expect(localReq).toMatchObject({ status: 'running', worktree: false, inPlace: true })
    expect(localCreates.at(-1)).toMatchObject({
      projectPath: 'C:\\Work\\WinRepo',
      worktree: false,
      currentBranch: true,
    })

    // Activity-only remote projects_changed with identical metadata must NOT invalidate cache.
    events.length = 0
    dirtySessions.length = 0
    const callsBeforeNoOp = remoteListCalls
    nowMs += 2_000
    await mgr.onRemoteEvent({
      kind: 'projects_changed',
      hostId: 'win-remote',
      projects: [{ path: 'D:\\Repos\\App', name: 'App' }],
    })
    expect(events).toEqual([])
    expect(dirtySessions).toEqual([])
    await mgr.mainContextPreamble(bot.id)
    expect(remoteListCalls).toBe(callsBeforeNoOp)

    // Toggling remote botsOnCurrentBranch invalidates warm cache within TTL and updates preamble + dispatch.
    remoteAllowed = true
    await mgr.onRemoteEvent({
      kind: 'projects_changed',
      hostId: 'win-remote',
      projects: [{ path: 'D:\\Repos\\App', name: 'App', botsOnCurrentBranch: true }],
    })
    expect(events).toContainEqual({ type: 'bot.targetsChanged' })
    expect(dirtySessions).toContain('main-win-1')

    const afterRemotePreamble = await mgr.mainContextPreamble(bot.id)
    expect(remoteListCalls).toBe(callsBeforeNoOp + 1)
    expect(afterRemotePreamble).toContain('D:\\Repos\\App, worktree: false allowed')

    const remoteReq = await mgr.dispatch({
      botId: bot.id,
      targetHostId: 'win-remote',
      projectPath: 'd:/repos/app',
      title: 'Merge remote',
      prompt: 'Merge remotely',
      currentBranch: true,
    })
    expect(remoteReq).toMatchObject({ status: 'running', worktree: false, inPlace: true })
    expect(remoteDispatches.at(-1)).toMatchObject({
      projectPath: 'D:\\Repos\\App',
      currentBranch: true,
    })
  })
})
