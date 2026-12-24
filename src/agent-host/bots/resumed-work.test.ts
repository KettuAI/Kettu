// The user sends ended Bot work on: it runs and reports again, and no cleanup, late or not, takes a
// worktree that holds work kept nowhere else. Runs real git, worktrees, sessions and Bots together.

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { BotRemoteCall, BotRequest } from '@shared/bots'
import type { Platform } from '@shared/platform'
import { DEFAULT_SETTINGS } from '@shared/settings'
import type { AgentId, ConfigOption, StopReason } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { AgentConnection, PromptResult } from '../connection'
import { Diagnostics } from '../diagnostics'
import { createExec, type Exec } from '../git/exec'
import { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from '../sessions/deps'
import { projectsFile, returnedFile, sessionsFile } from '../storage'
import { createWorktreeGit } from '../worktrees/git'
import { WorktreeManager } from '../worktrees/manager'
import { oldGit } from '../worktrees/old-git-fixture'
import { BotManager } from './manager'
import type { BotManagerDeps, BotSessionBridge } from './manager-deps'
import { DELIVERY_WATCH_MS, HELD_CLEANUP_CHECK_MS, HELD_CLEANUP_MAX_MS } from './manager-timings'
import { BotWorkUserSends } from './user-send'
import { signWebhookBody } from './webhooks'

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

async function makeRepo(): Promise<{ dir: string; repo: string }> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-resumed-work-')))
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  const repo = path.join(dir, 'app')
  await mkdir(repo)
  await writeFile(path.join(repo, 'notes.txt'), 'committed\n')
  git(repo, 'init', '-b', 'trunk')
  git(repo, 'add', '.')
  git(repo, 'commit', '-m', 'first')
  return { dir, repo }
}

/** Git commands and worktree cleanups that run now, in every host of the test. */
let underWay = 0

async function counted<T>(run: () => Promise<T>): Promise<T> {
  underWay += 1
  try {
    return await run()
  } finally {
    underWay -= 1
  }
}

/** One run of the host on `dir`; a second one on the same folder is a restart. */
async function startHost(dir: string, repo: string, wrap: (exec: Exec) => Exec = (exec) => exec) {
  const projects = new Projects({
    file: projectsFile(dir, () => {}),
    platform: PLATFORM,
    now: () => Date.now(),
  } as ConstructorParameters<typeof Projects>[0])
  await projects.load()
  await projects.add(repo)

  const exec = wrap(createExec(() => GIT_ENV).exec)
  let beforeRemoval: (() => Promise<void>) | null = null
  const worktrees = new WorktreeManager({
    git: createWorktreeGit({
      exec: async (file, args, options) => {
        if (args.includes('worktree') && args.includes('remove')) await beforeRemoval?.()
        return counted(() => exec(file, args, options))
      },
      platform: PLATFORM,
      homeDir: dir,
    }),
    platform: PLATFORM,
    root: () => path.join(dir, 'worktrees'),
    settings: (folder) => projects.worktreeSettings(folder),
    env: async () => GIT_ENV,
    log: () => {},
  })

  const modes = ['read-only', 'agent', 'agent-full-access']
  let mode = 'agent'
  const config = (): ConfigOption[] => [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: mode,
      choices: modes.map((value) => ({ value, name: value })),
    },
  ]
  const turns: ((stopReason: StopReason) => void)[] = []
  let refuse: Error | null = null
  let acp = 0
  const connection: Partial<AgentConnection> = {
    isClosed: false,
    systemPromptAppend: true,
    newSession: async () => ({ sessionId: `acp-${++acp}`, config: config() }),
    resumeSession: async (id) => ({ sessionId: id, config: config() }),
    setConfigOption: async (_session, id, value) => {
      if (id === 'mode') mode = String(value)
      return config()
    },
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
  const stateOf = (summary: SessionSummary) => ({
    status: summary.status,
    permissionCount: summary.permissionCount,
    error: summary.error ?? null,
    lastTurnEndedAt: summary.lastTurn?.endedAt ?? null,
    lastTurnReason: summary.lastTurn?.reason ?? null,
    workPending: summary.workPending === true,
    interrupted: summary.interrupted ?? null,
    agentId: summary.agentId,
    ...(summary.botOutsideOnly ? { outsideOnly: true as const } : {}),
    ...(summary.archivedAt !== null ? { archivedAt: summary.archivedAt } : {}),
  })
  const sessions: SessionManager = new SessionManager({
    platform: PLATFORM,
    agents: {
      has: (id: AgentId) => id === 'codex',
      name: () => 'Codex',
      isDisabled: () => false,
      assertEnabled: () => {
        if (refuse) throw refuse
      },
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
    events: new Proxy(events, {
      get: (target, key) => target[key as keyof typeof target] ?? (() => {}),
    }) as unknown as SessionEvents,
    settings: () => ({ startModes: {} }) as never,
    botWorkHasActiveRequest: (sessionId) => bots.hasActiveRequestForWorkSession(sessionId),
  } as ConstructorParameters<typeof SessionManager>[0])

  const reports: string[] = []
  const secrets = new Map<string, string>()
  const remoteCalls: BotRemoteCall[] = []
  const bridge = {
    createMainSession: async () => ({ sessionId: 'main-1' }),
    createWorkSession: (params) => sessions.createBotWorkSession(params),
    sendMessage: async (id, content, options) => {
      if (sessions.has(id)) {
        await sessions.queue(id, content, undefined, undefined, undefined, { from: options?.from })
      } else reports.push(JSON.stringify(content))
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
    workState: (id) => (sessions.has(id) ? stateOf(sessions.summary(id)) : null),
    upsertReceiptJob: () => {},
    addHandoffEntry: () => null,
    updateHandoffEntry: () => {},
    worktreeState: (id) => sessions.worktreeState(id),
    isBotWorktreeMerged: (id) => sessions.isBotWorktreeMerged(id),
    removeBotWorktree: (id, why, options) =>
      counted(() => sessions.removeBotWorktree(id, why, options)),
  } as BotSessionBridge
  const bots: BotManager = new BotManager({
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
    reportDebounceMs: 1,
    webhooks: {
      secret: (id: string) => secrets.get(id) ?? null,
      setSecret: async (id: string, secret: string | null) => {
        if (secret !== null) secrets.set(id, secret)
      },
      baseUrl: () => 'https://hooks.example.test/',
      changed: () => {},
      fetch: () => Promise.reject(new Error('No network in tests')),
    },
    remote: async (call: BotRemoteCall) => {
      remoteCalls.push(call)
      if (call.kind === 'list_targets') {
        const project = { path: '/srv/api', name: 'api' }
        const far = { hostId: 'far', name: 'Far', platform: 'linux', online: true, self: false }
        return { ok: true, data: [{ ...far, projects: [project], agents: [], load: null }] }
      }
      if (call.kind === 'dispatch_session') {
        return { ok: true, data: { sessionId: 'far-1', branch: 'kettu/far', worktree: true } }
      }
      if (call.kind === 'work_delivery') return { ok: true, data: { result: 'kept' } }
      return { ok: true, data: null }
    },
  } as BotManagerDeps)
  await sessions.load()
  await bots.load()
  const sends = new BotWorkUserSends(sessions, bots)

  let stopped = false
  const stop = async (): Promise<void> => {
    if (stopped) return
    stopped = true
    const saved = bots.dispose()
    sessions.shutdown()
    await saved
    await sessions.flush()
    await projects.flush()
    projects.dispose()
  }
  cleanups.push(stop)

  const notices = async (sessionId: string, about: string): Promise<number> =>
    (await sessions.open(sessionId)).entries.filter(
      (entry) => entry.kind === 'notice' && entry.description?.includes(about),
    ).length
  const request = async (botId: string, id: string): Promise<BotRequest> =>
    (await bots.workOf(botId)).find((item) => item.id === id)!
  const running = () => vi.waitFor(() => expect(turns.length).toBeGreaterThan(0), 10_000)
  const say = (sessionId: string, text = 'continue') =>
    sends.run(sessionId, () => sessions.queue(sessionId, [{ type: 'text', text }], 'port'))
  let calls = 0
  const call = (hookId: string, body: object) => {
    // Two alike within a second have one signature, which counts as one call sent twice.
    const raw = Buffer.from(JSON.stringify({ ...body, n: ++calls }))
    const at = Math.floor(Date.now() / 1000)
    return bots.handleWebhookCall({
      deliveryId: `wh_${calls}`,
      entryId: hookId,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-kettu-timestamp': String(at),
        'x-kettu-signature': signWebhookBody(secrets.get(hookId)!, at, raw),
      },
      body: raw,
      receivedAt: Date.now(),
    })
  }
  const folder = (sessionId: string): string => sessions.summary(sessionId).worktree!.path
  return {
    worktrees,
    sessions,
    bots,
    sends,
    reports,
    notices,
    remoteCalls,
    request,
    running,
    say,
    call,
    folder,
    stop,
    end: (stopReason: StopReason = 'end_turn') => turns.shift()!(stopReason),
    refuse: (error: Error | null) => {
      refuse = error
    },
    /** Runs `hook` once git is about to delete a worktree, after the last check. */
    beforeRemoval: (hook: () => Promise<void>) => {
      beforeRemoval = hook
    },
  }
}

type Host = Awaited<ReturnType<typeof startHost>>

async function startWork(h: Host, repo: string, hostId: string | null = null) {
  const bot = await h.bots.create({
    name: 'Worker',
    handle: 'worker',
    agentId: 'codex',
    grants: [
      { kind: 'project', hostId: null, path: repo, level: 'commands' },
      { kind: 'project', hostId: 'far', path: '/srv/api', level: 'commands' },
    ],
  })
  await h.bots.ensureMainSession(bot.id)
  const work = await h.bots.dispatch({
    botId: bot.id,
    targetHostId: hostId,
    projectPath: hostId === null ? repo : '/srv/api',
    title: 'Fix',
    prompt: 'Fix',
  })
  if (hostId === null) await h.running()
  return { botId: bot.id, id: work.id, sessionId: work.sessionId! }
}

/** Work the user cancelled, whose untouched worktree is cleaned up. */
async function cancelledWork(h: Host, repo: string) {
  const work = await startWork(h, repo)
  const first = h.folder(work.sessionId)
  await h.sessions.cancel(work.sessionId)
  await vi.waitFor(() => expect(h.sessions.worktreeState(work.sessionId)).toBe('removed'), 10_000)
  expect((await h.request(work.botId, work.id)).status).toBe('cancelled')
  expect(existsSync(first)).toBe(false)
  return work
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 600))
/** Waits until the session holds one notice about `about`, however busy the computer is. */
const noticed = (
  h: { notices(sessionId: string, about: string): Promise<number> },
  sessionId: string,
  about: string,
) => vi.waitFor(async () => expect(await h.notices(sessionId, about)).toBe(1), 10_000)

describe('ended Bot work the user sends on (#9456)', { timeout: 30_000 }, () => {
  it('keeps uncommitted files, reports to the Bot and settles as delivered', async () => {
    const { dir, repo } = await makeRepo()
    const h = await startHost(dir, repo)
    const work = await cancelledWork(h, repo)
    await h.say(work.sessionId)
    await h.running()
    expect((await h.request(work.botId, work.id)).status).toBe('running')
    const file = path.join(h.folder(work.sessionId), 'new.txt')
    await writeFile(file, 'work\n')
    h.end()
    await vi.waitFor(() => expect(h.reports).toHaveLength(1), 10_000)
    await noticed(h, work.sessionId, 'uncommitted')
    await settle()
    expect((await h.request(work.botId, work.id)).status).toBe('delivered')
    expect(existsSync(file)).toBe(true)
    expect(h.sessions.worktreeState(work.sessionId)).toBe('active')
    expect(await h.notices(work.sessionId, 'uncommitted')).toBe(1)
  })

  it('keeps commits that are not pushed', async () => {
    const { dir, repo } = await makeRepo()
    const h = await startHost(dir, repo)
    const work = await cancelledWork(h, repo)
    await h.say(work.sessionId)
    await h.running()
    const folder = h.folder(work.sessionId)
    await writeFile(path.join(folder, 'new.txt'), 'work\n')
    git(folder, 'add', '.')
    git(folder, 'commit', '-m', 'work')
    h.end()
    await vi.waitFor(() => expect(h.reports).toHaveLength(1), 10_000)
    await noticed(h, work.sessionId, 'neither pushed')
    await settle()
    expect((await h.request(work.botId, work.id)).status).toBe('delivered')
    expect(existsSync(path.join(folder, 'new.txt'))).toBe(true)
    expect(await h.notices(work.sessionId, 'neither pushed')).toBe(1)
  })

  it('is discarded with work in it only as the user was shown it', async () => {
    const { dir, repo } = await makeRepo()
    const h = await startHost(dir, repo)
    const work = await cancelledWork(h, repo)
    await h.say(work.sessionId)
    await h.running()
    const folder = h.folder(work.sessionId)
    git(folder, 'checkout', '-q', '--detach')
    await writeFile(path.join(folder, 'new.txt'), 'work\n')
    git(folder, 'add', 'new.txt')
    git(folder, 'commit', '-q', '-m', 'work')
    const commit = git(folder, 'rev-parse', 'HEAD').trim()
    h.end()
    await vi.waitFor(() => expect(h.reports).toHaveLength(1), 10_000)
    await settle()

    // A client that does not show what is lost sends no state.
    expect(await h.sessions.removeBotWorktree(work.sessionId, 'discarded')).toBe('kept')
    expect(existsSync(folder)).toBe(true)

    const shown = await h.sessions.inspectWorktree(work.sessionId)
    expect(shown.unsaved?.commits.map((entry) => entry.oid)).toEqual([commit])
    const unseen = { ...shown }
    delete unseen.unsavedHead
    await expect(
      h.sessions.removeBotWorktree(work.sessionId, 'discarded', { expected: unseen }),
    ).rejects.toMatchObject({ code: 'conflict' })
    expect(
      await h.sessions.removeBotWorktree(work.sessionId, 'discarded', { expected: shown }),
    ).toBe('removed')
    expect(existsSync(folder)).toBe(false)
    const refs = git(repo, 'for-each-ref', '--format=%(objectname)', 'refs/kettu/removed')
    expect(refs.trim()).toBe(commit)
  })

  it('does the same after a restart', async () => {
    const { dir, repo } = await makeRepo()
    const before = await startHost(dir, repo)
    const work = await cancelledWork(before, repo)
    await before.stop()
    const h = await startHost(dir, repo)
    await h.say(work.sessionId)
    await h.running()
    const file = path.join(h.folder(work.sessionId), 'new.txt')
    await writeFile(file, 'work\n')
    h.end()
    await vi.waitFor(() => expect(h.reports).toHaveLength(1), 10_000)
    await settle()
    expect((await h.request(work.botId, work.id)).status).toBe('delivered')
    expect(existsSync(file)).toBe(true)
  })

  it('goes back to cancelled when the message cannot be sent', async () => {
    const { dir, repo } = await makeRepo()
    const h = await startHost(dir, repo)
    const work = await cancelledWork(h, repo)
    h.refuse(new Error('off'))
    const first = h.say(work.sessionId)
    const second = h.say(work.sessionId, 'again')
    await expect(first).rejects.toThrow('off')
    await expect(second).rejects.toThrow('off')
    expect((await h.request(work.botId, work.id)).status).toBe('cancelled')
    await h.sends.run(work.sessionId, () => undefined)
    expect((await h.request(work.botId, work.id)).status).toBe('cancelled')
  })

  it('goes on through a restart that stops it with a message waiting', async () => {
    const { dir, repo } = await makeRepo()
    const h = await startHost(dir, repo)
    const work = await startWork(h, repo)
    await h.say(work.sessionId)
    const folder = h.folder(work.sessionId)
    await h.sessions.restart(work.sessionId, 'now')
    await h.running()
    await settle()
    expect((await h.request(work.botId, work.id)).status).toBe('running')
    expect(existsSync(folder)).toBe(true)
    h.end()
    await vi.waitFor(() => expect(h.reports).toHaveLength(1), 10_000)
    expect((await h.request(work.botId, work.id)).status).toBe('delivered')
  })

  it('stays cancelled through a restart until the user sends', async () => {
    const { dir, repo } = await makeRepo()
    const h = await startHost(dir, repo)
    const work = await cancelledWork(h, repo)
    await h.sessions.restart(work.sessionId, 'now')
    await vi.waitFor(
      () => expect(h.sessions.summary(work.sessionId).restart).toBeUndefined(),
      10_000,
    )
    expect((await h.request(work.botId, work.id)).status).toBe('cancelled')
    await h.say(work.sessionId)
    await h.running()
    expect((await h.request(work.botId, work.id)).status).toBe('running')
    expect(existsSync(h.folder(work.sessionId))).toBe(true)
  })

  it('starts again with a message sent while it restarts', async () => {
    const { dir, repo } = await makeRepo()
    const h = await startHost(dir, repo)
    const work = await cancelledWork(h, repo)
    await h.sessions.restart(work.sessionId, 'now')
    await h.say(work.sessionId)
    await h.running()
    await settle()
    expect((await h.request(work.botId, work.id)).status).toBe('running')
  })

  it('starts again work on a paired computer that was sent on over there', async () => {
    const { dir, repo } = await makeRepo()
    const h = await startHost(dir, repo)
    const work = await startWork(h, repo, 'far')
    await h.bots.cancelRequest(work.id)
    const update = {
      kind: 'session_update' as const,
      hostId: 'far',
      sessionId: work.sessionId,
      permissionCount: 0,
      branch: 'kettu/again',
    }
    const ended = { status: 'ready', lastTurnReason: 'end_turn' as const }
    await h.bots.onRemoteEvent({ ...update, ...ended, lastTurnEndedAt: 500 })
    expect((await h.request(work.botId, work.id)).status).toBe('cancelled')
    // Seen only once its turn was over, as after this computer was away.
    await h.bots.onRemoteEvent({ ...update, ...ended, lastTurnEndedAt: 900, resumedAt: 700 })
    expect(await h.request(work.botId, work.id)).toMatchObject({
      status: 'delivered',
      remoteResumedAt: 700,
    })
    const cleans = h.remoteCalls.filter((call) => call.kind === 'work_delivery')
    expect(cleans.at(-1)).toMatchObject({ op: 'clean', turnEndedAt: 900 })
  })
})

describe('cleaning up a Bot work worktree (#9456)', { timeout: 30_000 }, () => {
  it('leaves uncommitted work alone when the task is cleared from the list', async () => {
    const { dir, repo } = await makeRepo()
    const h = await startHost(dir, repo)
    const work = await startWork(h, repo)
    const file = path.join(h.folder(work.sessionId), 'new.txt')
    await writeFile(file, 'work\n')
    await h.bots.cleanupRequests([work.id])
    expect(h.sessions.summary(work.sessionId).archivedAt).not.toBeNull()
    expect(existsSync(file)).toBe(true)
  })

  it('looks at the commit checked out, not only at the branch it made', async () => {
    const { dir, repo } = await makeRepo()
    const h = await startHost(dir, repo)
    const work = await startWork(h, repo)
    const folder = h.folder(work.sessionId)
    git(folder, 'checkout', '-b', 'fix/other')
    await writeFile(path.join(folder, 'new.txt'), 'work\n')
    git(folder, 'add', '.')
    git(folder, 'commit', '-m', 'work')
    git(folder, 'checkout', '--detach')
    h.end()
    await vi.waitFor(() => expect(h.reports).toHaveLength(1), 10_000)
    await settle()
    expect(existsSync(folder)).toBe(true)

    // Squash-merged, the same worktree goes.
    git(repo, 'merge', '--squash', 'fix/other')
    git(repo, 'commit', '-m', 'work (#1)')
    expect(await h.sessions.removeBotWorktree(work.sessionId, 'merged')).toBe('removed')
    expect(existsSync(folder)).toBe(false)
  })

  it('keeps a folder it cannot check', async () => {
    const { dir, repo } = await makeRepo()
    const h = await startHost(dir, repo)
    const work = await startWork(h, repo)
    const folder = h.folder(work.sessionId)
    await writeFile(path.join(folder, 'new.txt'), 'work\n')
    await rm(path.join(folder, '.git'))
    git(repo, 'worktree', 'prune')
    h.end()
    await vi.waitFor(() => expect(h.reports).toHaveLength(1), 10_000)
    await noticed(h, work.sessionId, 'could not check')
    await settle()
    expect(existsSync(path.join(folder, 'new.txt'))).toBe(true)
    expect(await h.notices(work.sessionId, 'could not check')).toBe(1)
  })

  it('keeps cancelled webhook work through the next call and once its key moves on', async () => {
    const { dir, repo } = await makeRepo()
    const h = await startHost(dir, repo)
    const bot = await h.bots.create({
      name: 'Worker',
      handle: 'worker',
      agentId: 'codex',
      grants: [{ kind: 'project', hostId: null, path: repo, level: 'full' }],
    })
    await h.bots.ensureMainSession(bot.id)
    const { webhookId } = await h.bots.createWebhook(bot.id, {
      name: 'Shop',
      instruction: 'Answer.',
      maxLevel: 'full',
      project: { hostId: null, path: repo, name: 'app' },
    })
    await h.call(webhookId, { sessionKey: 'c1' })
    await h.running()
    const [work] = await h.bots.workOf(bot.id)
    const sessionId = work!.sessionId!
    const file = path.join(h.folder(sessionId), 'new.txt')
    await writeFile(file, 'work\n')
    await h.bots.cancelRequest(work!.id)
    await settle()
    expect(existsSync(file)).toBe(true)

    await h.call(webhookId, { sessionKey: 'c1' })
    await h.running()
    expect(await h.request(bot.id, work!.id)).toMatchObject({ status: 'running', sessionId })
    h.end()
    await vi.waitFor(async () => {
      expect((await h.request(bot.id, work!.id)).status).toBe('delivered')
    }, 10_000)
    await settle()
    expect(existsSync(file)).toBe(true)

    // A new session takes the key over, which puts the old one away.
    const told = vi.spyOn(h.sessions, 'addBotNotice')
    await h.call(webhookId, { sessionKey: 'c1', sessionReset: true })
    await vi.waitFor(() => {
      expect(h.sessions.summary(sessionId).archivedAt).not.toBeNull()
    }, 10_000)
    await settle()
    expect(existsSync(file)).toBe(true)
    // This host stores no threads, so the archived one is not read back.
    expect(told).toHaveBeenCalledExactlyOnceWith(
      sessionId,
      expect.objectContaining({ description: expect.stringContaining('uncommitted') }),
      { once: true },
    )
  })

  it('stops when a turn starts while it looks, and has one that comes later wait', async () => {
    const { dir, repo } = await makeRepo()
    const h = await startHost(dir, repo)
    const work = await startWork(h, repo)
    const folder = h.folder(work.sessionId)

    const inspect = h.worktrees.inspect.bind(h.worktrees)
    const looked = vi.spyOn(h.worktrees, 'inspect').mockImplementationOnce(async (...args) => {
      const state = await inspect(...args)
      await h.say(work.sessionId)
      return state
    })
    h.end()
    await vi.waitFor(() => expect(looked).toHaveBeenCalled(), 10_000)
    await h.running()
    await settle()
    expect(existsSync(folder)).toBe(true)
    expect((await h.request(work.botId, work.id)).status).toBe('running')

    // Sent while the removal waits for its turn: nothing is deleted yet, so the work goes on there.
    const remove = h.worktrees.remove.bind(h.worktrees)
    let sent: Promise<unknown> | undefined
    const waited = vi.spyOn(h.worktrees, 'remove').mockImplementationOnce(async (...args) => {
      sent = h.say(work.sessionId)
      await new Promise((resolve) => setTimeout(resolve, 100))
      return remove(...args)
    })
    h.end()
    await vi.waitFor(() => expect(waited).toHaveBeenCalled(), 10_000)
    await sent
    await h.running()
    expect(h.folder(work.sessionId)).toBe(folder)
    expect(existsSync(folder)).toBe(true)

    // Sent once the deletion runs: it waits, then goes on in a new worktree.
    let deleting = false
    h.beforeRemoval(async () => {
      if (deleting) return
      deleting = true
      sent = h.say(work.sessionId)
      await new Promise((resolve) => setTimeout(resolve, 100))
    })
    h.end()
    await vi.waitFor(() => expect(deleting).toBe(true), 10_000)
    await sent
    await h.running()
    const next = h.folder(work.sessionId)
    expect(next).not.toBe(folder)
    expect(existsSync(next)).toBe(true)
    expect(existsSync(folder)).toBe(false)
  }, 30_000)
})

describe('cleaning up once a worktree is no longer held (#9927)', { timeout: 30_000 }, () => {
  beforeEach(() => {
    vi.useFakeTimers({
      shouldAdvanceTime: true,
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    })
    cleanups.push(async () => {
      vi.restoreAllMocks()
      vi.useRealTimers()
    })
  })

  /** Has the session's context being read until the returned function is called. */
  const readContext = (h: Host, sessionId: string): (() => void) => {
    const { contextRuns } = h.sessions as unknown as { contextRuns: Map<string, Promise<null>> }
    contextRuns.set(sessionId, new Promise(() => {}))
    return () => contextRuns.delete(sessionId)
  }

  const realTimeout = globalThis.setTimeout

  /** Waits in real time until no cleanup runs, so its next try, if any, is set. */
  const idle = async () => {
    while (underWay > 0) await new Promise((resolve) => realTimeout(resolve, 5))
  }

  /**
   * Moves the clock on one check at a time, each only once the try before it ended: git's own
   * timeout is on this clock too, so a jump while git runs would end it and give the cleanup up.
   */
  const pass = async (ms = HELD_CLEANUP_CHECK_MS * 2) => {
    await idle()
    for (let left = ms; left > 0; left -= HELD_CLEANUP_CHECK_MS) {
      await vi.advanceTimersByTimeAsync(Math.min(left, HELD_CLEANUP_CHECK_MS))
      await idle()
    }
    await settle()
    await idle()
  }

  const delivered = (h: Host, work: { botId: string; id: string }) =>
    vi.waitFor(async () => {
      expect((await h.request(work.botId, work.id)).status).toBe('delivered')
    }, 10_000)

  const removed = (h: Host, sessionId: string) =>
    vi.waitFor(() => expect(h.sessions.worktreeState(sessionId)).toBe('removed'), 10_000)

  /** Work that ended without a change while its context was read. */
  async function heldWork(h: Host, repo: string) {
    const work = await startWork(h, repo)
    const release = readContext(h, work.sessionId)
    const folder = h.folder(work.sessionId)
    h.end()
    await delivered(h, work)
    expect(h.sessions.sessionHoldReason(work.sessionId)).toBe('context')
    await pass()
    expect(existsSync(folder)).toBe(true)
    return { ...work, folder, release }
  }

  it('removes an unchanged one when the reading of its context ends', async () => {
    const { dir, repo } = await makeRepo()
    const h = await startHost(dir, repo)
    const { sessionId, folder, release } = await heldWork(h, repo)
    release()
    await pass()
    await removed(h, sessionId)
    expect(existsSync(folder)).toBe(false)
  })

  it.each(['inspect', 'remove'] as const)(
    'tries again when the hold only comes up at %s',
    async (step) => {
      const { dir, repo } = await makeRepo()
      const h = await startHost(dir, repo)
      const work = await startWork(h, repo)
      const folder = h.folder(work.sessionId)
      let release: (() => void) | undefined
      const { inspect, remove } = h.worktrees
      if (step === 'inspect') {
        vi.spyOn(h.worktrees, 'inspect').mockImplementationOnce(async (...args) => {
          const state = await inspect.apply(h.worktrees, args)
          release = readContext(h, work.sessionId)
          return state
        })
      } else {
        vi.spyOn(h.worktrees, 'remove').mockImplementationOnce((...args) => {
          // Its agent has let go by now, so another session in the folder is what is read.
          const sessions = h.sessions as unknown as { worktreeActiveHold: () => object | null }
          const hold = vi.spyOn(sessions, 'worktreeActiveHold')
          hold.mockReturnValue({ sessionId: work.sessionId, reason: 'context' })
          release = () => hold.mockRestore()
          return remove.apply(h.worktrees, args)
        })
      }
      h.end()
      await vi.waitFor(() => expect(release).toBeDefined(), 10_000)
      await pass()
      expect(existsSync(folder)).toBe(true)
      expect(await h.notices(work.sessionId, folder)).toBe(0)
      release!()
      await pass(HELD_CLEANUP_MAX_MS)
      await removed(h, work.sessionId)
      expect(existsSync(folder)).toBe(false)
    },
  )

  it.each(['file', 'commit', 'turn'] as const)(
    'keeps one that got a new %s in the meantime',
    async (what) => {
      const { dir, repo } = await makeRepo()
      const h = await startHost(dir, repo)
      const { sessionId, folder, release } = await heldWork(h, repo)
      if (what === 'turn') {
        await h.say(sessionId)
        await h.running()
      } else {
        await writeFile(path.join(folder, 'new.txt'), 'work\n')
      }
      if (what === 'commit') {
        git(folder, 'add', '.')
        git(folder, 'commit', '-m', 'work')
      }
      release()
      await pass()
      await pass(HELD_CLEANUP_MAX_MS)
      expect(h.sessions.worktreeState(sessionId)).toBe('active')
      expect(existsSync(what === 'turn' ? folder : path.join(folder, 'new.txt'))).toBe(true)
    },
  )

  it('never removes one whose hold does not end, and gives up after a week', async () => {
    const { dir, repo } = await makeRepo()
    const h = await startHost(dir, repo)
    const { sessionId, folder, release } = await heldWork(h, repo)
    const tried = vi.spyOn(h.sessions, 'removeBotWorktree')
    vi.setSystemTime(Date.now() + DELIVERY_WATCH_MS - 60 * 60_000)
    await pass()
    expect(existsSync(folder)).toBe(true)
    vi.setSystemTime(Date.now() + 2 * 60 * 60_000)
    await pass()
    release()
    await pass(HELD_CLEANUP_MAX_MS)
    expect(tried).not.toHaveBeenCalled()
    expect(h.sessions.worktreeState(sessionId)).toBe('active')
    expect(existsSync(folder)).toBe(true)
  })

  it('goes on after a restart, which ends the hold', async () => {
    const { dir, repo } = await makeRepo()
    const before = await startHost(dir, repo)
    const { sessionId, folder } = await heldWork(before, repo)
    await before.stop()
    expect(existsSync(folder)).toBe(true)
    const h = await startHost(dir, repo)
    await pass()
    await removed(h, sessionId)
    expect(existsSync(folder)).toBe(false)
  })

  it('leaves changes and work a restart cut off alone after it', async () => {
    const { dir, repo } = await makeRepo()
    const before = await startHost(dir, repo)
    const { sessionId, folder } = await heldWork(before, repo)
    await before.stop()

    const cut = await startHost(dir, repo)
    const { summary } = cut.sessions
    const looked = vi.spyOn(cut.sessions, 'summary').mockImplementation((id) => ({
      ...summary.call(cut.sessions, id),
      interrupted: { at: Date.now(), reason: 'restart' },
    }))
    await pass()
    expect(existsSync(folder)).toBe(true)
    looked.mockRestore()
    await cut.stop()

    const file = path.join(folder, 'new.txt')
    await writeFile(file, 'work\n')
    const h = await startHost(dir, repo)
    await pass()
    await pass(HELD_CLEANUP_MAX_MS)
    expect(existsSync(file)).toBe(true)
    expect(h.sessions.worktreeState(sessionId)).toBe('active')
  })
})

describe('a base without an upstream, with a git that ends with 128 (#10248)', () => {
  const LONG = 30_000

  /** Work that is over and reported a delivery its project has no rule for. */
  async function deliveredWork(h: Host, repo: string) {
    const work = await startWork(h, repo)
    const folder = h.folder(work.sessionId)
    await writeFile(path.join(folder, 'new.txt'), 'work\n')
    git(folder, 'add', '.')
    git(folder, 'commit', '-q', '-m', 'work')
    await h.bots.reportDelivery(work.sessionId, {
      summary: 'Done',
      checks: [],
      checksMs: null,
      rule: null,
      steps: [],
    })
    h.end()
    await vi.waitFor(() => expect(h.reports).toHaveLength(1), 10_000)
    await settle()
    return { ...work, folder }
  }
  const sweep = (h: Host): Promise<void> =>
    (
      h.bots as unknown as { deliveryActions: { sweepDeliveries(): Promise<void> } }
    ).deliveryActions.sweepDeliveries()
  const cleaned = async (h: Host, work: { botId: string; id: string }): Promise<boolean> =>
    (await h.request(work.botId, work.id)).delivery?.cleanedAt !== undefined

  it(
    'cleans up work that ended with nothing to keep',
    async () => {
      const { dir, repo } = await makeRepo()
      await cancelledWork(await startHost(dir, repo, oldGit), repo)
    },
    LONG,
  )

  it(
    'cleans up a delivered change once it is merged, not before',
    async () => {
      const { dir, repo } = await makeRepo()
      const h = await startHost(dir, repo, oldGit)
      const work = await deliveredWork(h, repo)
      await sweep(h)
      expect(existsSync(path.join(work.folder, 'new.txt'))).toBe(true)
      expect(await cleaned(h, work)).toBe(false)

      git(repo, 'merge', '-q', h.sessions.summary(work.sessionId).branch!)
      await sweep(h)
      expect(existsSync(work.folder)).toBe(false)
      expect(await cleaned(h, work)).toBe(true)
    },
    LONG,
  )

  it(
    'removes the worktree of a change the user discards',
    async () => {
      const { dir, repo } = await makeRepo()
      const h = await startHost(dir, repo, oldGit)
      const work = await deliveredWork(h, repo)
      const shown = await h.sessions.inspectWorktree(work.sessionId)
      expect(shown.commits).toHaveLength(1)
      await h.bots.deliveryAction(work.id, 'discard', shown)
      expect(existsSync(work.folder)).toBe(false)
      expect(await cleaned(h, work)).toBe(true)
    },
    LONG,
  )

  it(
    'cleans up what an earlier discard left, only when nothing in it would be lost',
    async () => {
      const { dir, repo } = await makeRepo()
      let failing = false
      const h = await startHost(dir, repo, (exec) => async (file, args, options) => {
        const result = await exec(file, args, options)
        return failing && args[0] === 'for-each-ref' ? { ...result, code: 128 } : result
      })
      const work = await deliveredWork(h, repo)
      failing = true
      await h.bots.deliveryAction(work.id, 'discard')
      failing = false
      expect(await h.request(work.botId, work.id)).toMatchObject({
        delivery: { choice: 'discard' },
      })
      expect(await cleaned(h, work)).toBe(false)

      await sweep(h)
      expect(existsSync(path.join(work.folder, 'new.txt'))).toBe(true)
      expect(await cleaned(h, work)).toBe(false)

      git(repo, 'merge', '-q', h.sessions.summary(work.sessionId).branch!)
      await writeFile(path.join(work.folder, 'more.txt'), 'more\n')
      await sweep(h)
      expect(existsSync(path.join(work.folder, 'more.txt'))).toBe(true)

      await rm(path.join(work.folder, 'more.txt'))
      await sweep(h)
      expect(existsSync(work.folder)).toBe(false)
      expect(await cleaned(h, work)).toBe(true)
      expect((await h.request(work.botId, work.id)).delivery?.choice).toBe('discard')
    },
    LONG,
  )
})

describe('discarding a delivery whose session goes on (#10555)', { timeout: 30_000 }, () => {
  async function delivered(h: Host, repo: string) {
    const work = await startWork(h, repo)
    const folder = h.folder(work.sessionId)
    const file = path.join(folder, 'new.txt')
    await writeFile(file, 'work\n')
    git(folder, 'add', '.')
    git(folder, 'commit', '-q', '-m', 'work')
    await h.bots.reportDelivery(work.sessionId, {
      summary: 'Done',
      checks: [],
      checksMs: null,
      rule: null,
      steps: [],
    })
    h.end()
    await vi.waitFor(() => expect(h.reports).toHaveLength(1), 10_000)
    await settle()
    const shown = await h.sessions.inspectWorktree(work.sessionId)
    const branch = h.sessions.summary(work.sessionId).branch!
    const untouched = async () => {
      expect(existsSync(file)).toBe(true)
      expect(git(repo, 'branch', '--list', branch)).not.toBe('')
      expect((await h.request(work.botId, work.id)).delivery?.choice).toBeUndefined()
    }
    return { ...work, shown, untouched }
  }

  it('refuses while the rework runs and after it, and stops nothing', async () => {
    const { dir, repo } = await makeRepo()
    const h = await startHost(dir, repo)
    const work = await delivered(h, repo)
    await h.say(work.sessionId)
    await h.running()
    for (const shown of [work.shown, undefined]) {
      await expect(h.bots.deliveryAction(work.id, 'discard', shown)).rejects.toMatchObject({
        code: 'restricted',
      })
    }
    expect(h.sessions.isSessionWorking(work.sessionId)).toBe(true)
    expect((await h.request(work.botId, work.id)).status).toBe('running')
    await work.untouched()

    h.end()
    await vi.waitFor(async () =>
      expect((await h.request(work.botId, work.id)).status).toBe('delivered'),
    )
    for (const action of ['discard', 'push_pr', 'merge'] as const) {
      await expect(h.bots.deliveryAction(work.id, action, work.shown)).rejects.toMatchObject({
        why: 'reworked',
      })
    }
    await work.untouched()
  })

  it('is refused by the computer the session is on, whatever its home knows', async () => {
    const { dir, repo } = await makeRepo()
    const h = await startHost(dir, repo)
    const work = await delivered(h, repo)
    const { record } = (
      h.sessions as unknown as {
        live: Map<string, { record: { bot: { homeHostId?: string }; botDelivery?: unknown } }>
      }
    ).live.get(work.sessionId)!
    record.bot.homeHostId = 'home'
    const discard = () =>
      h.sessions.botWorkDelivery(
        work.sessionId,
        { op: 'clean', why: 'discarded', expected: work.shown },
        'home',
      )
    record.botDelivery = { ...(await h.request(work.botId, work.id)).delivery, passedAt: 1 }
    expect(await discard()).toEqual({ result: 'kept', refused: 'reworked' })
    delete record.botDelivery

    await h.sessions.queue(work.sessionId, [{ type: 'text', text: 'continue' }], 'port')
    await h.running()
    expect(await discard()).toEqual({ result: 'kept', refused: 'running' })
    expect(h.sessions.isSessionWorking(work.sessionId)).toBe(true)
    await work.untouched()

    h.end()
    await vi.waitFor(() => expect(h.sessions.isSessionWorking(work.sessionId)).toBe(false))
    await vi.waitFor(async () => expect(await discard()).toEqual({ result: 'removed' }), 10_000)
  })
})
