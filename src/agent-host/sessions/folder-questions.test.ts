// A card about a folder that nobody answered (#10180): who shows it, that it outlives its session's
// time in memory and the app, and that nothing but the user's own answer trusts the folder.

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProjectMcpEntry } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { BotWorkRequestState } from '../bots/work-session-requests'
import type { SessionOptions, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import { ProjectHooksAnswers } from '../project-hooks'
import { ProjectMcpAnswers } from '../project-mcp'
import type { FolderDeclared } from '../project-settings'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import {
  projectHooksFile,
  projectMcpFile,
  returnedFile,
  sessionsFile,
  type SessionRecord,
} from '../storage'
import { inThreadWorker } from '../testing/thread-worker'
import { ThreadStore } from '../threads/store'
import type { SessionEvents, SessionManagerDeps } from './deps'
import type { ProjectAsk } from './live'
import { SessionWorktrees, type SessionWorktreesHost } from './session-worktrees'
import {
  FolderQuestions,
  folderQuestionsFile,
  parseFolderQuestionsFile,
  type FolderQuestion,
} from './folder-questions'

let dir = ''
/** Declares nothing; the sessions that start others work here. */
let home = ''
let repo = ''
let digest = 'd-1'
/** Whether the repository asks for the harness's trust in it, declaring nothing itself. */
let asksTrust = false
let acpIds = 0
let replies = 0
const stops: (() => Promise<void>)[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-folder-questions-'))
  repo = path.join(dir, 'repo')
  home = path.join(dir, 'home')
  await mkdir(repo)
  await mkdir(home)
  digest = 'd-1'
  asksTrust = false
  acpIds = 0
})

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop()
  await rm(dir, { recursive: true, force: true })
})

/** The app on the test's data folder; `stop` ends it as a quit does. */
async function launch(options?: {
  botWorkRequestState?: (sessionId: string) => BotWorkRequestState
  promptGate?: () => Promise<void> | undefined
  worktrees?: SessionManagerDeps['worktrees']
}) {
  /** Every summary and removal; a summary with the windows it went to, undefined for all. */
  const told: {
    kind: 'summary' | 'removed'
    id: string
    ports?: readonly string[]
    prepared?: boolean
  }[] = []
  const targets = new Map<string, SessionTarget>()
  /** Whether each start in the repository was told that the folder is trusted. */
  const trusted: boolean[] = []
  const started = (cwd: string, options: SessionOptions) => {
    if (cwd === repo) trusted.push(options.projectTrusted === true)
  }
  const connection = {
    isClosed: false,
    closed: new Promise<void>(() => {}),
    register: (id: string, target: SessionTarget) => targets.set(id, target),
    unregister: (id: string) => targets.delete(id),
    newSession: async (cwd: string, options: SessionOptions) => {
      started(cwd, options)
      return { sessionId: `acp-${++acpIds}`, config: [], commands: [] }
    },
    resumeSession: async (_id: string, cwd: string, options: SessionOptions) => {
      started(cwd, options)
      return { config: [], commands: [] }
    },
    reopen: () => {},
    closeSession: async () => {},
    cancel: async () => {},
    prompt: async (id: string) => {
      await options?.promptGate?.()
      const entry = {
        kind: 'agent' as const,
        id: `m:${++replies}`,
        markdown: 'Done.',
        attachments: [],
        streaming: false,
      }
      targets.get(id)?.apply({ patches: [{ op: 'entry.add', entry }], effects: [] })
      return { stopReason: 'end_turn', tokens: null, models: [] }
    },
  }
  const runtime = {
    agentId: 'codex',
    init: { capabilities: { resumeSession: true, closeSession: true }, agentInfo: null },
    connection,
  }
  const agents = {
    has: () => true,
    name: () => 'Codex',
    isDisabled: () => false,
    assertEnabled: () => {},
    signedIn: () => {},
    status: () => ({ state: 'ready', capabilities: runtime.init.capabilities, limits: [] }),
    runtime: () => runtime,
    ensureReady: async () => runtime,
    whileOpening: (_id: string, start: Promise<unknown>) => start,
    runningConfig: () => null,
    environmentConfig: () => null,
    sessionsChanged: () => {},
    sessionActivityChanged: () => {},
    restoreConfig: (_id: string, config: unknown) => config,
    context: () => false,
    contextEstimates: () => false,
    usesRouter: () => false,
    onExit: () => () => {},
    onSignedIn: () => () => {},
    onAccountChanged: () => () => {},
  } as unknown as AgentManager
  const log = () => {}
  const projectHooks = new ProjectHooksAnswers(projectHooksFile(dir, log))
  const threads = new ThreadStore({
    file: path.join(dir, 'threads.db'),
    createWorker: (data) => inThreadWorker(data),
    log,
  })
  const listed = [home, repo].map((folder) => ({
    path: folder,
    name: path.basename(folder),
    addedAt: 1,
    lastOpenedAt: 1,
  }))
  const sessions = new SessionManager({
    platform: 'darwin',
    agents,
    projects: {
      list: () => listed,
      find: (folder: string) => listed.find((item) => item.path === folder),
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: { contains: () => false } as unknown as ScratchFolders,
    file: sessionsFile(dir, log),
    returned: returnedFile(dir, log),
    portOpen: () => false,
    threads,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy(
      {
        summary: ({ id }, ports) => told.push({ kind: 'summary', id, ports }),
        removed: (id, _rev, prepared) => told.push({ kind: 'removed', id, prepared }),
      } as Partial<SessionEvents> as SessionEvents,
      { get: (own, name) => Reflect.get(own, name) ?? (() => {}) },
    ),
    settings: () =>
      ({
        startModes: {},
        startedSessions: { working: null, reports: null, unarchived: null },
      }) as never,
    projectHooks,
    projectMcp: new ProjectMcpAnswers(projectMcpFile(dir, log)),
    ...(options?.botWorkRequestState ? { botWorkRequestState: options.botWorkRequestState } : {}),
    ...(options?.worktrees ? { worktrees: options.worktrees } : {}),
    folderDeclared: async (cwd): Promise<FolderDeclared> => ({
      servers: [],
      settings:
        cwd === repo
          ? {
              harness: 'codex',
              digest,
              ...(asksTrust
                ? { items: [], files: [], folderTrust: true }
                : {
                    items: [{ kind: 'setting', target: 'AGENTS.md' }],
                    files: ['AGENTS.md'],
                    instructionsOnly: true,
                  }),
            }
          : null,
      harnessServers: [],
      harnessDigests: [],
      turnsOff: false,
    }),
  })
  await sessions.load()
  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
    sessions.shutdown()
    await sessions.flush()
    await threads.close()
  }
  stops.push(stop)

  /** A session with one finished turn, started by the agent of `startedBy` when given. */
  const start = async (startedBy?: string, projectPath = repo): Promise<string> => {
    const { id } = await sessions.create({
      agentId: 'codex',
      projectPath,
      ...(startedBy ? { startedBy } : {}),
    })
    await sessions.prompt(id, [{ type: 'text', text: 'Go' }])
    await expect.poll(() => sessions.summary(id).status).toBe('ready')
    return id
  }
  const cards = async (id: string): Promise<ProjectMcpEntry[]> =>
    (await sessions.open(id)).entries.filter((entry) => entry.kind === 'project_mcp')
  const asks = (...ids: string[]): boolean[] =>
    ids.map((id) => sessions.summary(id).folderAsk !== undefined)
  const exit = () => agents.hooks?.agentExited('codex', { code: 1, signal: null })
  return { sessions, threads, told, projectHooks, trusted, stop, start, cards, asks, exit }
}

async function withStarter() {
  const app = await launch()
  return { ...app, starter: await app.start(undefined, home) }
}

describe('a prepared session whose folder has a card nobody answered', () => {
  const prepare = (app: Awaited<ReturnType<typeof launch>>, replace = false) =>
    app.sessions.prepare({ agentId: 'codex', projectPath: repo, replace }, 'win-1')

  it('is listed for no client when it is discarded, and every client hears it went', async () => {
    const app = await launch()
    const { id } = await prepare(app)
    await app.sessions.discard(id)
    const all = app.told.filter((event) => event.id === id && event.ports === undefined)
    expect(all).toEqual([{ kind: 'removed', id, prepared: true }])
    expect(app.sessions.list()).toEqual([])
    await expect(app.sessions.open(id)).rejects.toMatchObject({ code: 'not_found' })
  })

  it('is listed for no client when another one takes its place', async () => {
    const app = await launch()
    const first = await prepare(app)
    const second = await prepare(app, true)
    expect(second.id).not.toBe(first.id)
    await expect.poll(() => app.sessions.has(first.id)).toBe(false)
    const all = app.told.filter((event) => event.ports === undefined)
    expect(all).toEqual([{ kind: 'removed', id: first.id, prepared: true }])
    expect(app.sessions.list()).toEqual([])
  })
})

describe('a card about a folder that waits for an answer', () => {
  it('shows on its session and on those above it, and holds nothing up', async () => {
    const { sessions, starter, start, cards, asks } = await withStarter()
    expect(asks(starter)).toEqual([false])
    const middle = await start(starter, home)
    const child = await start(middle)

    expect(await cards(child)).toMatchObject([{ decision: null, instructions: true }])
    expect(asks(child, middle, starter)).toEqual([true, true, true])
    expect(sessions.summary(child)).toMatchObject({ status: 'ready', permissionCount: 0 })
    sessions.markUnread(child, false)
    expect(sessions.summary(child)).toMatchObject({ attention: 'permission', permissionCount: 0 })
    expect((await sessions.requests(child)).entries).toMatchObject([{ kind: 'project_mcp' }])
    expect([child, middle, starter].map((id) => sessions.summary(id).folderAsk)).toEqual([
      'here',
      'below',
      'below',
    ])
  })

  it('waits on when the session is stopped or its agent exits', async () => {
    const { sessions, projectHooks, starter, start, cards, asks, exit } = await withStarter()
    const child = await start(starter)
    await sessions.cancel(child)
    expect(asks(child, starter)).toEqual([true, true])
    exit()
    await expect.poll(() => sessions.summary(child).status).toBe('closed')
    expect(asks(child, starter)).toEqual([true, true])
    expect((await sessions.requests(child)).entries).toMatchObject([{ kind: 'project_mcp' }])
    expect(await cards(child)).toMatchObject([{ decision: null }])
    expect(projectHooks.snapshot()).toEqual({})
  })

  it('clears a terminal Bot work ask but keeps an active request protected', async () => {
    let state: BotWorkRequestState = 'unknown'
    const records = new Map<string, SessionRecord>()
    const touched: string[] = []
    const makeQuestions = () =>
      new FolderQuestions(
        {
          live: new Map(),
          records,
          botWorkRequestState: () => state,
          touch: (sessionId) => touched.push(sessionId),
        },
        folderQuestionsFile(path.join(dir, 'state'), () => {}),
      )
    const questions = makeQuestions()
    const question: FolderQuestion = {
      entryId: 'entry:synthetic',
      folder: repo,
      cwd: repo,
      servers: [],
      settings: { harness: 'codex', digest: 'd-1' },
    }
    const record = (id: string, origin: SessionRecord['origin']): SessionRecord =>
      ({ id, projectPath: repo, origin }) as SessionRecord

    records.set('bot-work', record('bot-work', 'bot_work'))
    questions.set('bot-work', question)
    records.set('ordinary', record('ordinary', 'user'))
    questions.set('ordinary', { ...question, entryId: 'entry:ordinary' })
    state = 'active'
    expect(questions.asks('bot-work')).toBe('here')
    await questions.flush()

    state = 'terminal'
    const terminalReload = makeQuestions()
    touched.length = 0
    await terminalReload.load(() => false)
    expect(terminalReload.asks('bot-work')).toBeUndefined()
    expect(touched).toEqual([])
    expect(terminalReload.asks('ordinary')).toBe('here')
    await terminalReload.flush()

    state = 'unknown'
    terminalReload.set('bot-work', question)
    await terminalReload.flush()
    const unknownReload = makeQuestions()
    await unknownReload.load(() => false)
    expect(unknownReload.asks('bot-work')).toBe('here')
    state = 'terminal'
    unknownReload.pruneStale()
    expect(unknownReload.asks('bot-work')).toBeUndefined()

    records.set('removed-work', {
      ...record('removed-work', 'bot_work'),
      worktree: {
        path: repo,
        branch: 'synthetic',
        base: 'dev',
        baseOid: '0'.repeat(40),
        removed: 'branch',
      },
    })
    unknownReload.set('removed-work', { ...question, entryId: 'entry:removed' })
    state = 'active'
    unknownReload.pruneStale()
    expect(unknownReload.asks('removed-work')).toBe('here')
    state = 'unknown'
    unknownReload.pruneStale()
    expect(unknownReload.asks('removed-work')).toBeUndefined()

    await unknownReload.flush()
    const stored = JSON.parse(
      await readFile(path.join(dir, 'state', 'folder-questions.json'), 'utf8'),
    )
    expect(Object.keys(stored.sessions)).toEqual(['ordinary'])
    expect(touched).toContain('bot-work')
  })

  it('settles a live card to timeout when a Bot work turn ends', async () => {
    let state: BotWorkRequestState = 'active'
    let release: (() => void) | null = null
    let gate: Promise<void> | null = null
    const { sessions, cards, asks, stop } = await launch({
      botWorkRequestState: () => state,
      promptGate: () => gate ?? undefined,
    })
    const { sessionId } = await sessions.createBotWorkSession({
      projectPath: repo,
      agentId: 'codex',
      model: null,
      prompt: 'Go',
      title: 'Bot work',
      level: 'read',
      bot: { botId: 'bot-1', role: 'work', botName: 'Bot' },
    })
    await expect.poll(() => sessions.summary(sessionId).status).toBe('ready')
    expect(await cards(sessionId)).toMatchObject([{ decision: null }])
    expect(asks(sessionId)).toEqual([true])
    expect(sessions.pendingBotWorkFolderQuestionIds()).toEqual([sessionId])

    gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const turn = sessions.prompt(sessionId, [{ type: 'text', text: 'Again' }])
    await expect.poll(() => sessions.summary(sessionId).status).toBe('running')
    state = 'terminal'
    expect(asks(sessionId)).toEqual([true])
    expect(await cards(sessionId)).toMatchObject([{ decision: null }])

    release!()
    gate = null
    await turn
    await expect.poll(() => sessions.summary(sessionId).status).toBe('ready')
    expect(asks(sessionId)).toEqual([false])
    expect(await cards(sessionId)).toMatchObject([{ decision: 'timeout' }])
    expect(sessions.pendingBotWorkFolderQuestionIds()).toEqual([])
    await stop()
    const restarted = await launch({ botWorkRequestState: () => 'unknown' })
    expect(restarted.asks(sessionId)).toEqual([false])
    expect(restarted.sessions.pendingBotWorkFolderQuestionIds()).toEqual([])
  })

  it('does not recheck or notify after shutdown', async () => {
    let state: BotWorkRequestState = 'active'
    const app = await launch({ botWorkRequestState: () => state })
    const { sessionId } = await app.sessions.createBotWorkSession({
      projectPath: repo,
      agentId: 'codex',
      model: null,
      prompt: 'Go',
      title: 'Bot work',
      level: 'read',
      bot: { botId: 'bot-shutdown', role: 'work', botName: 'Bot' },
    })
    await expect.poll(() => app.sessions.summary(sessionId).status).toBe('ready')
    state = 'terminal'
    app.told.length = 0

    app.sessions.shutdown()

    expect(app.sessions.recheckFolderQuestions()).toEqual([])
    expect(app.told).toEqual([])
  })

  it('keeps a fresh card while a finished Bot work session is continued', async () => {
    let release: (() => void) | null = null
    let gate: Promise<void> | null = null
    const { sessions, cards, asks } = await launch({
      botWorkRequestState: () => 'terminal',
      promptGate: () => gate ?? undefined,
    })
    const { sessionId } = await sessions.createBotWorkSession({
      projectPath: repo,
      agentId: 'codex',
      model: null,
      prompt: 'Go',
      title: 'Bot work',
      level: 'read',
      bot: { botId: 'bot-1', role: 'work', botName: 'Bot' },
    })
    await expect.poll(() => sessions.summary(sessionId).status).toBe('ready')
    await expect.poll(async () => (await cards(sessionId))[0]?.decision).toBe('timeout')
    const [oldCard] = await cards(sessionId)
    await sessions.close(sessionId)

    gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const continued = sessions.prompt(sessionId, [{ type: 'text', text: 'Again' }])
    await expect
      .poll(async () => (await cards(sessionId)).some((card) => card.decision === null))
      .toBe(true)
    const duringTurn = await cards(sessionId)
    expect(duringTurn[0]).toMatchObject({ id: oldCard!.id, decision: 'timeout' })
    const latestCard = duringTurn.at(-1)!
    expect(latestCard.id).not.toBe(oldCard!.id)
    expect(latestCard).toMatchObject({ decision: null })
    expect(asks(sessionId)).toEqual([true])

    release!()
    gate = null
    await continued
    await expect.poll(() => sessions.summary(sessionId).status).toBe('ready')
    await expect.poll(async () => (await cards(sessionId)).at(-1)?.decision).toBe('timeout')
    expect(asks(sessionId)).toEqual([false])
  })

  it('settles a persisted Bot work card to timeout and keeps an answered card', async () => {
    const before = await launch({ botWorkRequestState: () => 'active' })
    const { sessionId } = await before.sessions.createBotWorkSession({
      projectPath: repo,
      agentId: 'codex',
      model: null,
      prompt: 'Go',
      title: 'Bot work',
      level: 'read',
      bot: { botId: 'bot-1', role: 'work', botName: 'Bot' },
    })
    await expect.poll(() => before.sessions.summary(sessionId).status).toBe('ready')
    const [card] = await before.cards(sessionId)
    expect(card).toMatchObject({ decision: null })
    await expect
      .poll(async () => {
        const stored = await before.threads.entry(sessionId, card!.id)
        return stored?.entry.kind === 'project_mcp' ? stored.entry.decision : undefined
      })
      .toBe(null)
    await before.sessions.answerProjectMcp(sessionId, card!.id, 'use')
    await before.stop()

    const questionsFile = path.join(dir, 'state', 'folder-questions.json')
    await writeFile(
      questionsFile,
      JSON.stringify({
        version: 1,
        sessions: {
          [sessionId]: {
            entryId: card!.id,
            folder: repo,
            cwd: repo,
            servers: [],
            settings: { harness: 'codex', digest },
          },
        },
      }),
    )
    const answered = await launch({ botWorkRequestState: () => 'terminal' })
    expect(
      (answered.sessions as unknown as { live: Map<string, unknown> }).live.has(sessionId),
    ).toBe(false)
    await expect
      .poll(async () => (await answered.cards(sessionId)).some((item) => item.id === card!.id))
      .toBe(true)
    expect(await answered.cards(sessionId)).toMatchObject([{ id: card!.id, decision: 'use' }])
    expect(answered.asks(sessionId)).toEqual([false])
    await answered.stop()

    // A new digest asks again: the folder's earlier answer was for the previous settings.
    digest = 'd-2'
    const unanswered = await launch({ botWorkRequestState: () => 'active' })
    const next = await unanswered.sessions.createBotWorkSession({
      projectPath: repo,
      agentId: 'codex',
      model: null,
      prompt: 'Go',
      title: 'Bot work 2',
      level: 'read',
      bot: { botId: 'bot-2', role: 'work', botName: 'Bot' },
    })
    await expect.poll(() => unanswered.sessions.summary(next.sessionId).status).toBe('ready')
    const [nextCard] = await unanswered.cards(next.sessionId)
    expect(nextCard).toMatchObject({ decision: null })
    await expect
      .poll(async () => {
        const stored = await unanswered.threads.entry(next.sessionId, nextCard!.id)
        return stored?.entry.kind === 'project_mcp' ? stored.entry.decision : undefined
      })
      .toBe(null)
    await unanswered.stop()
    const restarted = await launch({ botWorkRequestState: () => 'terminal' })
    expect(
      (restarted.sessions as unknown as { live: Map<string, unknown> }).live.has(next.sessionId),
    ).toBe(false)
    await expect
      .poll(async () => (await restarted.cards(next.sessionId)).at(-1)?.decision)
      .toBe('timeout')
    await (restarted.sessions as unknown as { revive(id: string): Promise<unknown> }).revive(
      next.sessionId,
    )
    await restarted.sessions.flush()
    expect(restarted.asks(next.sessionId)).toEqual([false])
    await expect(
      restarted.sessions.answerProjectMcp(next.sessionId, nextCard!.id, 'use'),
    ).rejects.toThrow()
    await restarted.stop()
    const restartedAgain = await launch({ botWorkRequestState: () => 'terminal' })
    expect(
      (restartedAgain.sessions as unknown as { live: Map<string, unknown> }).live.has(
        next.sessionId,
      ),
    ).toBe(false)
    const persisted = await restartedAgain.threads.entry(next.sessionId, nextCard!.id)
    expect(persisted?.entry.kind).toBe('project_mcp')
    if (persisted?.entry.kind === 'project_mcp') {
      expect(persisted.entry.decision).toBe('timeout')
    }
    await expect
      .poll(async () => (await restartedAgain.cards(next.sessionId)).at(-1)?.decision)
      .toBe('timeout')
    expect(restartedAgain.asks(next.sessionId)).toEqual([false])
  })

  it('rechecks bot work before every refresh early return and after dropLive removes it', async () => {
    const app = await launch({ botWorkRequestState: () => 'terminal' })
    const sessionId = await app.sessions
      .createBotWorkSession({
        projectPath: repo,
        agentId: 'codex',
        model: null,
        prompt: 'Go',
        title: 'Bot work',
        level: 'read',
        bot: { botId: 'bot-early', role: 'work', botName: 'Bot' },
      })
      .then((result) => result.sessionId)
    await expect.poll(() => app.sessions.summary(sessionId).status).toBe('ready')
    const manager = app.sessions as unknown as {
      live: Map<
        string,
        {
          record: { origin: string }
          closing: boolean
          saved: boolean
          thread: { session: { status: string } }
        }
      >
      refreshRelease(live: unknown): void
      dropLive(live: unknown): void
    }
    const live = manager.live.get(sessionId)!
    const recheck = vi.spyOn(app.sessions, 'recheckFolderQuestions')
    live.saved = false
    manager.refreshRelease(live)
    live.saved = true
    live.thread.session.status = 'failed'
    manager.refreshRelease(live)
    expect((live as typeof live & { held: string | null }).held).toBe('failed')
    live.closing = true
    manager.refreshRelease(live)
    expect(recheck).toHaveBeenCalledTimes(2)
    manager.dropLive(live)
    expect(recheck).toHaveBeenCalledTimes(3)
  })

  it('prunes folder questions for every session a worktree update changed', () => {
    const records = new Map<string, SessionRecord>()
    const touched: string[] = []
    const pruned: string[][] = []
    const host = {
      deps: { platform: 'darwin' },
      records,
      live: new Map(),
      preparing: new Map(),
      missingWorktrees: new Set(),
      worktreeRemovals: new Map(),
      partlyRemovedWorktrees: new Set(),
      keptWorktrees: new Map(),
      savedCommits: new Map(),
      allRecords: () => records.values(),
      persist: () => {},
      saveIndex: () => {},
      touch: (id: string) => touched.push(id),
      recheckFolderQuestions: (ids: readonly string[]) => {
        pruned.push([...ids])
        return ['one']
      },
    } as unknown as SessionWorktreesHost
    const worktrees = new SessionWorktrees(host)
    const shared = path.join(repo, 'wt')
    for (const id of ['one', 'two']) {
      records.set(id, {
        id,
        projectPath: repo,
        worktree: { path: shared, branch: 'b', base: 'main', baseOid: '0'.repeat(40) },
      } as SessionRecord)
    }
    records.set('other', {
      id: 'other',
      projectPath: repo,
      worktree: {
        path: path.join(repo, 'other'),
        branch: 'c',
        base: 'main',
        baseOid: '0'.repeat(40),
      },
    } as SessionRecord)
    worktrees.markWorktree(shared, (worktree) => {
      worktree.removed = 'branch'
    })
    expect(pruned).toEqual([['one', 'two']])
    expect(touched).toEqual(['two'])
  })

  it('prunes a Bot work question when its worktree was removed outside Kettu', async () => {
    const sessionId = 'bot-work-gone'
    await mkdir(path.join(dir, 'state'), { recursive: true })
    await writeFile(
      path.join(dir, 'state', 'sessions.json'),
      JSON.stringify({
        version: 1,
        sessions: [
          {
            id: sessionId,
            agentId: 'codex',
            acpSessionId: 'acp-bot-gone',
            projectPath: repo,
            title: 'Bot work',
            createdAt: 1,
            updatedAt: 1,
            lastViewedAt: null,
            parentId: null,
            origin: 'bot_work',
            description: null,
            branch: null,
            worktree: {
              path: path.join(dir, 'removed-worktree'),
              branch: 'b',
              base: 'main',
              baseOid: '0'.repeat(40),
            },
          },
        ],
      }),
    )
    await writeFile(
      path.join(dir, 'state', 'folder-questions.json'),
      JSON.stringify({
        version: 1,
        sessions: {
          [sessionId]: {
            entryId: 'entry:gone',
            folder: repo,
            cwd: path.join(dir, 'removed-worktree'),
            servers: [],
            settings: { harness: 'codex', digest },
          },
        },
      }),
    )
    const worktrees = {
      inspect: async () => ({
        exists: false,
        branchExists: false,
        head: null,
        uncommitted: 0,
        unpushed: 0,
        merged: true,
      }),
    } as unknown as SessionManagerDeps['worktrees']
    const app = await launch({ botWorkRequestState: () => 'unknown', worktrees })
    expect(app.sessions.pendingBotWorkFolderQuestionIds()).toEqual([sessionId])
    await expect(app.sessions.recheckExternallyRemovedBotWorktree(sessionId)).resolves.toBe('gone')
    expect(app.sessions.pendingBotWorkFolderQuestionIds()).toEqual([])
    await vi.waitFor(async () => {
      const stored = JSON.parse(
        await readFile(path.join(dir, 'state', 'folder-questions.json'), 'utf8'),
      )
      expect(Object.keys(stored.sessions)).toEqual([])
    })
  })

  it('keeps a Bot work question while its session is active and drops it once idle', async () => {
    let active = true
    const records = new Map<string, SessionRecord>()
    const touched: string[] = []
    const questions = new FolderQuestions(
      {
        live: new Map(),
        records,
        botWorkRequestState: () => 'terminal',
        botWorkSessionActive: () => active,
        touch: (sessionId) => touched.push(sessionId),
      },
      folderQuestionsFile(path.join(dir, 'state'), () => {}),
    )
    const question: FolderQuestion = {
      entryId: 'entry:active',
      folder: repo,
      cwd: repo,
      servers: [],
      settings: { harness: 'codex', digest: 'd-1' },
    }
    records.set('bot-work', {
      id: 'bot-work',
      projectPath: repo,
      origin: 'bot_work',
    } as SessionRecord)
    questions.set('bot-work', question)
    questions.pruneStale()
    expect(questions.asks('bot-work')).toBe('here')
    active = false
    questions.pruneStale()
    expect(questions.asks('bot-work')).toBeUndefined()
    expect(touched).toContain('bot-work')
    await questions.flush()
  })

  it('prunes stale Bot work questions in one batch and touches each affected session once', async () => {
    const records = new Map<string, SessionRecord>()
    const touched: string[] = []
    const settled: Array<[string, string, { deferTouch?: boolean } | undefined]> = []
    const questions = new FolderQuestions(
      {
        live: new Map(),
        records,
        botWorkRequestState: () => 'terminal',
        settleStaleCard: (sessionId, entryId, options) => {
          settled.push([sessionId, entryId, options])
        },
        touch: (sessionId) => touched.push(sessionId),
      },
      folderQuestionsFile(path.join(dir, 'state'), () => {}),
    )
    const question = (entryId: string): FolderQuestion => ({
      entryId,
      folder: repo,
      cwd: repo,
      servers: [],
      settings: { harness: 'codex', digest: 'd-1' },
    })
    records.set('starter', {
      id: 'starter',
      projectPath: repo,
      origin: 'user',
      parentId: null,
    } as SessionRecord)
    for (const id of ['stale-1', 'stale-2']) {
      records.set(id, {
        id,
        projectPath: repo,
        origin: 'bot_work',
        parentId: 'starter',
      } as SessionRecord)
      questions.set(id, question(`entry:${id}`))
    }
    touched.length = 0
    questions.pruneStale()
    expect(questions.get('stale-1')).toBeUndefined()
    expect(questions.get('stale-2')).toBeUndefined()
    expect(settled).toEqual([
      ['stale-1', 'entry:stale-1', { deferTouch: true }],
      ['stale-2', 'entry:stale-2', { deferTouch: true }],
    ])
    expect(touched).toEqual(['stale-1', 'starter', 'stale-2'])
    await questions.flush()
  })

  it('drains nested local and full prune requests without losing a later local request', async () => {
    const records = new Map<string, SessionRecord>()
    const touched: string[] = []
    let nested = false
    const host = {
      live: new Map(),
      records,
      botWorkRequestState: () => 'terminal' as const,
      settleStaleCard: (sessionId: string) => {
        if (!nested) {
          nested = true
          questions.pruneStale(['stale-2'])
          questions.pruneStale()
          questions.pruneStale(['stale-3'])
        }
        touched.push(`settle:${sessionId}`)
      },
      touch: (sessionId: string) => touched.push(`touch:${sessionId}`),
    }
    const questions: FolderQuestions = new FolderQuestions(
      host,
      folderQuestionsFile(path.join(dir, 'state'), () => {}),
    )
    for (const id of ['stale-1', 'stale-2', 'stale-3']) {
      records.set(id, { id, projectPath: repo, origin: 'bot_work' } as SessionRecord)
      questions.set(id, {
        entryId: `entry:${id}`,
        folder: repo,
        cwd: repo,
        servers: [],
        settings: { harness: 'codex', digest: 'd-1' },
      })
    }
    touched.length = 0
    questions.pruneStale(['stale-1'])
    expect(questions.get('stale-1')).toBeUndefined()
    expect(questions.get('stale-2')).toBeUndefined()
    expect(questions.get('stale-3')).toBeUndefined()
    expect(touched.filter((id) => id.startsWith('settle:'))).toEqual([
      'settle:stale-1',
      'settle:stale-2',
      'settle:stale-3',
    ])
    await questions.flush()
  })

  it('does not let concurrent Bot work sessions share one folder question', async () => {
    const records = new Map<string, SessionRecord>()
    const questions = new FolderQuestions(
      {
        live: new Map(),
        records,
        botWorkRequestState: () => 'active',
        touch: () => {},
      },
      folderQuestionsFile(path.join(dir, 'state'), () => {}),
    )
    for (const id of ['first', 'second']) {
      records.set(id, { id, projectPath: repo, origin: 'bot_work' } as SessionRecord)
    }
    questions.set('first', {
      entryId: 'entry:first',
      folder: repo,
      cwd: repo,
      servers: [],
      settings: { harness: 'codex', digest: 'd-1' },
    })
    const ask = {
      servers: [],
      settings: { harness: 'codex', digest: 'd-1' },
      files: [],
    } as unknown as ProjectAsk
    expect(questions.covered('second', repo, ask)).toBe(false)
    await questions.flush()
  })

  it('is answered after its session left memory, for the next session of the folder', async () => {
    const { sessions, projectHooks, starter, start, cards, asks, trusted } = await withStarter()
    const child = await start(starter)
    await sessions.close(child)
    expect(sessions.summary(child).status).toBe('closed')
    expect(asks(child, starter)).toEqual([true, true])
    expect((await sessions.requests(child)).entries).toMatchObject([{ kind: 'project_mcp' }])
    const [card] = await cards(child)
    expect(card).toMatchObject({ decision: null })
    expect(projectHooks.snapshot()).toEqual({})

    await sessions.answerProjectMcp(child, card!.id, 'use')
    expect(asks(child, starter)).toEqual([false, false])
    expect(await cards(child)).toMatchObject([{ id: card!.id, decision: 'use' }])
    await expect(sessions.answerProjectMcp(child, card!.id, 'skip')).rejects.toThrow()

    const next = await start()
    expect(await cards(next)).toEqual([])
    expect(trusted).toEqual([false, true])
  })

  it('waits on after a restart, with the folder still untrusted', async () => {
    const before = await withStarter()
    const child = await before.start(before.starter)
    await before.stop()

    const { sessions, projectHooks, cards, asks, start, trusted } = await launch()
    expect(asks(child, before.starter)).toEqual([true, true])
    expect(projectHooks.snapshot()).toEqual({})
    const [card] = await cards(child)
    expect(card).toMatchObject({ decision: null })
    // Using the session again starts its agent untrusted, with the same card.
    await sessions.prompt(child, [{ type: 'text', text: 'Again' }])
    await expect.poll(() => sessions.summary(child).status).toBe('ready')
    expect(trusted).toEqual([false])
    expect(await cards(child)).toMatchObject([{ id: card!.id, decision: null }])

    await sessions.answerProjectMcp(child, card!.id, 'skip')
    expect(asks(child, before.starter)).toEqual([false, false])
    // No is an answer too: the folder stays untrusted and is not asked about again.
    const next = await start(before.starter)
    expect(await cards(next)).toEqual([])
    expect(asks(next, before.starter)).toEqual([false, false])
    expect(trusted.includes(true)).toBe(false)
  })

  it('no longer waits after a restart in an import that was never used', async () => {
    const before = await launch()
    const { id } = await before.sessions.create({ agentId: 'codex', projectPath: repo })
    await before.sessions.prompt(id, [{ type: 'text', text: 'Go' }])
    expect(before.sessions.summary(id).folderAsk).toBe('here')
    await before.stop()
    const file = path.join(dir, 'state', 'sessions.json')
    const restart = async (change: (record: Record<string, unknown>) => void) => {
      const index = JSON.parse(await readFile(file, 'utf8'))
      change(index.sessions[0])
      await writeFile(file, JSON.stringify(index))
      const { sessions, stop } = await launch()
      const { folderAsk, attention, updatedAt } = sessions.summary(id)
      await stop()
      return { folderAsk, attention, updatedAt, kept: index.sessions[0].updatedAt }
    }
    const used = await restart((record) => (record.imported = true))
    expect(used.folderAsk).toBe('here')
    const unused = await restart((record) => {
      delete record.lastTurn
      delete record.turnOrigin
    })
    expect(unused.folderAsk).toBeUndefined()
    expect(unused.attention).not.toBe('permission')
    expect(unused.updatedAt).toBe(unused.kept)
  })

  it('asks once for the sessions started in a folder, and in each one the user opens', async () => {
    const { sessions, starter, start, cards, asks } = await withStarter()
    const first = await start(starter)
    const second = await start(starter)
    const third = await start(second)
    expect(await cards(second)).toEqual([])
    expect(await cards(third)).toEqual([])
    expect(asks(first, second, third, starter)).toEqual([true, false, false, true])

    const own = await start()
    const [card] = await cards(own)
    expect(card).toMatchObject({ decision: null })
    await sessions.close(first)
    await sessions.answerProjectMcp(own, card!.id, 'skip')
    expect(asks(first, own, starter)).toEqual([false, false, false])
    await expect.poll(() => cards(first)).toMatchObject([{ decision: 'skip' }])
  })

  it('asks again for content that changed since the card', async () => {
    const { sessions, starter, start, cards, trusted } = await withStarter()
    const child = await start(starter)
    await sessions.close(child)
    const [card] = await cards(child)
    digest = 'd-2'
    await sessions.answerProjectMcp(child, card!.id, 'use')
    const next = await start(starter)
    expect(await cards(next)).toMatchObject([{ decision: null }])
    expect(trusted.includes(true)).toBe(false)
  })

  it.each(['archive', 'delete'] as const)(
    'ends unanswered on %s, trusting nothing',
    async (how) => {
      const { sessions, projectHooks, starter, start, cards, asks, trusted } = await withStarter()
      const child = await start(starter)
      const [card] = await cards(child)
      await sessions[how](child)
      expect(asks(starter)).toEqual([false])
      await expect(sessions.answerProjectMcp(child, card!.id, 'use')).rejects.toThrow()
      expect(projectHooks.snapshot()).toEqual({})

      const next = await start(starter)
      expect(await cards(next)).toMatchObject([{ decision: null }])
      expect(asks(next, starter)).toEqual([true, true])
      expect(trusted.includes(true)).toBe(false)
    },
  )

  it('stays on the session once the one that started it is archived alone', async () => {
    const { sessions, starter, start, asks } = await withStarter()
    const child = await start(starter)
    await sessions.archive(starter, false)
    expect(asks(child, starter)).toEqual([true, false])
    expect(sessions.summary(starter).attention).not.toBe('permission')
  })
})

it('drops a stored question it cannot read whole', () => {
  const question = {
    entryId: 'e:1',
    folder: '/repo',
    cwd: '/repo',
    servers: [],
    settings: { harness: 'codex', digest: 'd-1' },
  }
  expect(
    parseFolderQuestionsFile({
      sessions: {
        kept: question,
        nothingAsked: { ...question, settings: null },
        noDigest: { ...question, settings: { harness: 'codex' } },
        badServer: { ...question, servers: [{ name: 'a' }] },
        noFolder: { ...question, folder: '' },
      },
    }),
  ).toEqual({ version: 1, sessions: { kept: question } })
})

describe("the harness's trust in a folder that declares nothing", () => {
  beforeEach(() => {
    asksTrust = true
  })

  it('waits for the user in every mode, untrusted until then', async () => {
    const { sessions, projectHooks, start, cards, trusted } = await launch()
    vi.spyOn(sessions, 'gate').mockReturnValue('allow')
    const id = await start()
    expect(await cards(id)).toMatchObject([
      { decision: null, folderTrust: true, servers: [], items: [], files: [] },
    ])
    expect(projectHooks.snapshot()).toEqual({})
    expect(trusted).toEqual([false])
  })

  it('holds once given, until the folder changes or it is taken back', async () => {
    const { sessions, start, cards, trusted } = await launch()
    const first = await start()
    const [card] = await cards(first)
    // A client that does not know the card may offer to use all, later ones too.
    await sessions.answerProjectMcp(first, card!.id, 'all')
    expect(await cards(first)).toMatchObject([{ decision: 'use' }])
    expect(await cards(await start())).toEqual([])
    expect(trusted.at(-1)).toBe(true)

    digest = 'd-2'
    const changed = await start()
    const [again] = await cards(changed)
    expect(again).toMatchObject({ decision: null, folderTrust: true })
    expect(trusted.at(-1)).toBe(false)
    await sessions.answerProjectMcp(changed, again!.id, 'use')

    const [row] = sessions.listProjectConfigConsents([])
    sessions.resetProjectConfigFolder(row!.folder)
    expect(await cards(await start())).toMatchObject([{ decision: null }])
    expect(trusted.at(-1)).toBe(false)
  })

  it('stays out after a no, which the session says and the user can take back', async () => {
    const { sessions, start, cards, trusted } = await launch()
    const id = await start()
    const [card] = await cards(id)
    await sessions.answerProjectMcp(id, card!.id, 'skip')
    await expect
      .poll(async () => (await sessions.snapshot(id)).session.projectConfigSkipped)
      .toMatchObject({ folderTrust: true })
    expect(await cards(await start())).toEqual([])
    expect(trusted.includes(true)).toBe(false)
    await sessions.allowSessionProjectConfig(id)
    await start()
    expect(trusted.at(-1)).toBe(true)
  })
})
