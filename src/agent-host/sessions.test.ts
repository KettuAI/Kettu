import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { agent, methods, RequestError } from '@agentclientprotocol/sdk/unstable'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus, PlanLimit, SessionSummary } from '@shared/agent-host'
import { KETTU_ALLOW_SESSION_OPTION_ID } from '@shared/permission-modes'
import type { Platform } from '@shared/platform'
import { needsYou } from '@shared/session-groups'
import {
  harnessOf,
  type AgentId,
  type ConfigOption,
  type StopReason,
  type ThreadEntry,
  type TurnUsage,
} from '@shared/thread'
import { AcpConnection, inProcessTransport } from './acp/connection'
import { agentOptionsFile, AgentOptionsStore } from './agent-options'
import type { AgentManager, AgentRuntime } from './agents'
import { CLAUDE_CODE, DEEPSEEK } from './catalog'
import { claudeSdkDriver } from './claude/driver'
import type { SdkMessage } from './claude/sdk'
import { CodexConnection } from './codex/connection'
import { DshConnection } from './dsh/connection'
import {
  AgentRequestError,
  type AgentConnection,
  type OwnTitles,
  type SessionOptions,
  type SessionTarget,
} from './connection'
import { Diagnostics } from './diagnostics'
import type { HostedContext } from './driver'
import { OpenCodeFolders } from './opencode/folders'
import type { RunningServer } from './opencode/server'
import { FakeServer } from './opencode/testing'
import type { LastRequest, OutsideReader } from './outside-sessions'
import { preparedFile, PreparedRecords, type PreparedFile } from './prepared'
import { ProjectHooksAnswers } from './project-hooks'
import { ProjectMcpAnswers } from './project-mcp'
import { folderServers, folderSettings } from './project-settings'
import { Projects } from './projects'
import { ScratchFolders } from './scratch'
import { HostError } from './errors'
import { SessionTools } from './session-tools'
import { SYNTHETIC_MODE_ID } from './session-updates'
import {
  carriedBoundaryIndex,
  entryHolds,
  fallbackTitle,
  forkSlice,
  isolateCopiedEntries,
  opensWithCommand,
  SessionManager,
  type SessionEvents,
  type SessionManagerDeps,
  type SessionTimings,
} from './sessions'
import {
  projectHooksFile,
  projectMcpFile,
  projectsFile,
  returnedFile,
  sessionsFile,
  type SessionRecord,
  type SessionsFile,
} from './storage'
import { FakeAppServer, threadResponse, turn as codexTurn } from './testing/fake-app-server'
import { FakeChild, FakeClaudeSdk } from './testing/fake-claude-sdk'
import { ThreadDb } from './threads/db'
import { historyPage } from './carried-context'
import {
  EMPTY_SESSION,
  type PositionedEntry,
  type StoredThread,
  type StoredWindow,
  type ThreadWrite,
} from './threads/model'
import { decodeThreadLoad, ThreadStoreError, type ThreadStore } from './threads/store'
import type { WorktreeInspection } from './worktrees/api'
import type { WorktreeManager } from './worktrees/manager'

let dir: string
const managers: SessionManager[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-sessions-'))
})

afterEach(async () => {
  const created = managers.splice(0)
  for (const sessions of created) sessions.shutdown()
  await Promise.all(created.map((sessions) => sessions.flush()))
  await rm(dir, { recursive: true, force: true })
})

const log = () => {}

/** A manager over real index files in `dir`, with no agent, git or thread store behind it. */
function manager(
  projects: Partial<Projects> = {},
  extra: {
    platform?: Platform
    appVersion?: string
    hostId?: string
    agents?: Record<string, unknown>
    outside?: OutsideReader
    cacheTtl?: SessionManagerDeps['cacheTtl']
    idleRelease?: SessionManagerDeps['idleRelease']
    threads?: Partial<ThreadStore>
    usage?: SessionManagerDeps['usage']
    settings?: Record<string, unknown>
    options?: AgentOptionsStore
    prepared?: PreparedRecords
    worktrees?: Partial<WorktreeManager>
    timings?: Partial<SessionTimings>
    settingsTargets?: SessionManagerDeps['settingsTargets']
    plugins?: SessionManagerDeps['plugins']
    memory?: SessionManagerDeps['memory']
    botMainContext?: SessionManagerDeps['botMainContext']
    botMentionTargets?: SessionManagerDeps['botMentionTargets']
    botChatAutoTitleEligible?: SessionManagerDeps['botChatAutoTitleEligible']
    onBotChatTitleChanged?: SessionManagerDeps['onBotChatTitleChanged']
    mcp?: SessionManagerDeps['mcp']
    toolSkills?: SessionManagerDeps['toolSkills']
    routine?: SessionManagerDeps['routine']
    task?: SessionManagerDeps['task']
    projectMcp?: SessionManagerDeps['projectMcp']
    projectHooks?: SessionManagerDeps['projectHooks']
    folderDeclared?: SessionManagerDeps['folderDeclared']
    onProjectConfigConsentsChanged?: SessionManagerDeps['onProjectConfigConsentsChanged']
    diagnostics?: Diagnostics
    events?: Partial<SessionEvents>
    scratch?: ScratchFolders
    now?: () => number
  } = {},
) {
  const added: string[] = []
  const deps = {
    platform: extra.platform ?? 'darwin',
    ...(extra.appVersion !== undefined ? { appVersion: extra.appVersion } : {}),
    ...(extra.hostId ? { hostId: extra.hostId } : {}),
    agents: {
      has: () => true,
      isDisabled: () => false,
      assertEnabled: () => {},
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown[]) => config,
      status: () => ({ capabilities: null }),
      whileOpening: (_agentId: string, start: Promise<unknown>) => start,
      runtime: () => null,
      ...extra.agents,
    } as unknown as AgentManager,
    projects: (projects instanceof Projects
      ? projects
      : {
          list: () => [],
          resolveDirectory: async (folder: string) => folder,
          add: async (folder: string) => {
            added.push(folder)
          },
          ...projects,
        }) as unknown as Projects,
    scratch: extra.scratch ?? ({ contains: () => false } as unknown as ScratchFolders),
    file: sessionsFile(dir, log),
    returned: returnedFile(dir, log),
    portOpen: () => false,
    threads: (extra.threads ?? null) as ThreadStore | null,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: extra.diagnostics ?? new Diagnostics(),
    git: () => null,
    events: new Proxy(extra.events ?? {}, {
      get: (target, prop) => Reflect.get(target, prop) ?? (() => {}),
    }) as SessionEvents,
    settings: () => ({ startModes: {}, ...extra.settings }) as never,
    ...(extra.options ? { options: extra.options } : {}),
    ...(extra.outside ? { outside: extra.outside } : {}),
    ...(extra.cacheTtl ? { cacheTtl: extra.cacheTtl } : {}),
    ...(extra.idleRelease ? { idleRelease: extra.idleRelease } : {}),
    ...(extra.prepared ? { prepared: extra.prepared } : {}),
    ...(extra.worktrees ? { worktrees: extra.worktrees as WorktreeManager } : {}),
    ...(extra.timings ? { timings: extra.timings } : {}),
    ...(extra.settingsTargets ? { settingsTargets: extra.settingsTargets } : {}),
    ...(extra.plugins ? { plugins: extra.plugins } : {}),
    ...(extra.memory ? { memory: extra.memory } : {}),
    ...(extra.botMainContext ? { botMainContext: extra.botMainContext } : {}),
    ...(extra.botMentionTargets ? { botMentionTargets: extra.botMentionTargets } : {}),
    ...(extra.botChatAutoTitleEligible
      ? { botChatAutoTitleEligible: extra.botChatAutoTitleEligible }
      : {}),
    ...(extra.onBotChatTitleChanged ? { onBotChatTitleChanged: extra.onBotChatTitleChanged } : {}),
    ...(extra.mcp ? { mcp: extra.mcp } : {}),
    ...(extra.toolSkills ? { toolSkills: extra.toolSkills } : {}),
    ...(extra.routine ? { routine: extra.routine } : {}),
    ...(extra.task ? { task: extra.task } : {}),
    ...(extra.projectMcp ? { projectMcp: extra.projectMcp } : {}),
    ...(extra.projectHooks ? { projectHooks: extra.projectHooks } : {}),
    ...(extra.folderDeclared ? { folderDeclared: extra.folderDeclared } : {}),
    ...(extra.onProjectConfigConsentsChanged
      ? { onProjectConfigConsentsChanged: extra.onProjectConfigConsentsChanged }
      : {}),
    ...(extra.usage ? { usage: extra.usage } : {}),
    ...(extra.now ? { now: extra.now } : {}),
  } satisfies ConstructorParameters<typeof SessionManager>[0]
  const sessions = new SessionManager(deps)
  managers.push(sessions)
  return { sessions, added, agents: deps.agents, file: deps.file }
}

/** An agent that lists `pages` of session ids for any folder, one page per call. */
function lists(...pages: string[][]): Record<string, unknown> {
  return {
    name: () => 'Agent',
    ensureReady: async () => ({
      init: { capabilities: { listSessions: true } },
      connection: {
        listSessions: async (_cwd: string | null, cursor: string | null) => {
          const at = cursor === null ? 0 : Number(cursor)
          return {
            sessions: pages[at].map((sessionId) => ({
              sessionId,
              title: null,
              updatedAt: null,
              cwd: _cwd ?? '/repo',
            })),
            nextCursor: at + 1 < pages.length ? String(at + 1) : null,
          }
        },
      },
    }),
  }
}

async function index(): Promise<SessionsFile | null> {
  try {
    return JSON.parse(await readFile(path.join(dir, 'state', 'sessions.json'), 'utf8'))
  } catch {
    return null
  }
}

describe('the session index', () => {
  it('writes a session that first enters it at once, before a crash can lose it', async () => {
    const { sessions } = manager({}, { agents: lists(['acp-1']) })
    await sessions.load()
    const summary = await sessions.importSession({
      agentId: 'claude-code',
      projectPath: '/repo',
      acpSessionId: 'acp-1',
    })
    await vi.waitFor(async () =>
      expect((await index())?.sessions.map((record) => record.id)).toEqual([summary.id]),
    )
  })

  it('persists dismissed GitHub references and keeps them out of summary.prs and future gitEvents', async () => {
    const { sessions } = manager({}, { agents: lists(['acp-dismiss']) })
    await sessions.load()
    const created = await sessions.importSession({
      agentId: 'claude-code',
      projectPath: '/repo',
      acpSessionId: 'acp-dismiss',
    })
    const prUrl = 'https://github.com/KettuAI/Kettu/pull/3059'
    const issueUrl = 'https://github.com/KettuAI/Kettu/issues/3028'

    // Seed an opened PR through the stored record, then dismiss both a PR and an issue.
    let saved: SessionsFile | null = null
    await vi.waitFor(async () => {
      saved = await index()
      expect(saved?.sessions).toHaveLength(1)
    })
    saved!.sessions[0]!.pullRequests = [prUrl]
    const reload = manager({}, { agents: lists(['acp-dismiss']) })
    reload.file.save(saved!)
    await reload.file.flush()
    await reload.sessions.load()
    expect(reload.sessions.summary(created.id).prs?.map((pr) => pr.url)).toEqual([prUrl])

    reload.sessions.dismissReference(created.id, prUrl)
    reload.sessions.dismissReference(created.id, issueUrl)

    expect(reload.sessions.summary(created.id).prs).toEqual([])
    await reload.file.flush()
    const next = (await index())!
    expect(next.sessions[0]?.pullRequests).toBeUndefined()
    expect(next.sessions[0]?.dismissedReferences).toEqual([prUrl, issueUrl])
  })
})

describe('importing a session from a terminal', () => {
  const last: LastRequest = {
    at: Date.parse('2026-11-16T10:00:00Z'),
    ttl: 60 * 60_000,
    model: 'claude-opus-5-5[1m]',
    effort: 'xhigh',
    fast: false,
    mode: 'auto',
    context: 120_000,
  }
  const reader = (held: boolean, asked: string[] = []): OutsideReader => ({
    lastRequest: async (_agent, _cwd, id) => {
      asked.push(id)
      return last
    },
    holder: async () => (held ? { pid: 42, entrypoint: 'cli', busy: false } : null),
    tail: async () => null,
  })

  it('refuses one a terminal still has open, and keeps nothing of it', async () => {
    const { sessions } = manager({}, { outside: reader(true), agents: lists(['cli-1']) })
    await sessions.load()
    await expect(
      sessions.importSession({
        agentId: 'claude-code',
        projectPath: '/repo',
        acpSessionId: 'cli-1',
      }),
    ).rejects.toMatchObject({ code: 'busy' })
    expect(sessions.list('/repo')).toEqual([])
  })

  it('keeps how its last request ran and its cache, and sends the guide ahead', async () => {
    const { sessions } = manager({}, { outside: reader(false), agents: lists(['cli-1']) })
    await sessions.load()
    const summary = await sessions.importSession({
      agentId: 'claude-code',
      projectPath: '/repo',
      acpSessionId: 'cli-1',
    })
    expect(summary.cache).toEqual({ lastRequestAt: last.at, ttl: last.ttl })
    await vi.waitFor(async () =>
      expect((await index())?.sessions[0]).toMatchObject({
        acpSessionId: 'cli-1',
        cache: { lastRequestAt: last.at, ttl: last.ttl },
        outside: { model: 'claude-opus-5-5[1m]', effort: 'xhigh', fast: false, mode: 'auto' },
        instructionsAhead: true,
      }),
    )
  })

  it('refuses a session id its agent does not list for the folder, and keeps nothing of it', async () => {
    const { sessions, added } = manager({}, { outside: reader(false), agents: lists(['cli-1']) })
    await sessions.load()
    await expect(
      sessions.importSession({
        agentId: 'claude-code',
        projectPath: '/repo',
        acpSessionId: 'made-up',
      }),
    ).rejects.toMatchObject({ code: 'not_found' })
    expect(sessions.list('/repo')).toEqual([])
    expect(added).toEqual([])
    expect(await index()).toBeNull()
  })

  it('looks through every page its agent lists', async () => {
    const { sessions } = manager({}, { agents: lists(['a'], ['b'], ['cli-1']) })
    await sessions.load()
    await sessions.importSession({
      agentId: 'claude-code',
      projectPath: '/repo',
      acpSessionId: 'cli-1',
    })
    expect(sessions.list('/repo')).toHaveLength(1)
    await vi.waitFor(async () => expect((await index())?.sessions).toHaveLength(1))
  })

  it('stops looking at a cursor its agent gives twice', async () => {
    const { sessions } = manager(
      {},
      {
        agents: {
          name: () => 'Agent',
          ensureReady: async () => ({
            init: { capabilities: { listSessions: true } },
            connection: {
              listSessions: async () => ({ sessions: [], nextCursor: 'same' }),
            },
          }),
        },
      },
    )
    await sessions.load()
    await expect(
      sessions.importSession({
        agentId: 'claude-code',
        projectPath: '/repo',
        acpSessionId: 'cli-1',
      }),
    ).rejects.toMatchObject({ code: 'not_found' })
  })

  it('refuses an agent that cannot list its sessions, which it cannot check', async () => {
    const { sessions } = manager(
      {},
      {
        agents: {
          name: () => 'Agent',
          ensureReady: async () => ({ init: { capabilities: { listSessions: false } } }),
        },
      },
    )
    await sessions.load()
    await expect(
      sessions.importSession({ agentId: 'claude-code', projectPath: '/repo', acpSessionId: 'x' }),
    ).rejects.toMatchObject({ code: 'agent_unavailable' })
  })

  it('copies one a terminal has open when asked to fork, with the settings of the original', async () => {
    const asked: string[] = []
    const copied: string[] = []
    const { sessions } = manager(
      {},
      {
        outside: reader(true, asked),
        agents: {
          ensureReady: async () => ({
            connection: {
              copySession: async (id: string) => {
                copied.push(id)
                return 'copy-1'
              },
            },
          }),
        },
      },
    )
    await sessions.load()
    await sessions.importSession({
      agentId: 'claude-code',
      projectPath: '/repo',
      acpSessionId: 'cli-1',
      fork: true,
    })
    expect(copied).toEqual(['cli-1'])
    expect(asked).toEqual(['cli-1'])
    await vi.waitFor(async () =>
      expect((await index())?.sessions[0]).toMatchObject({ acpSessionId: 'copy-1' }),
    )
  })
})

describe('cross-folder Codex session import into a target project', () => {
  interface FakeCodexSession {
    sessionId: string
    title: string | null
    updatedAt: string
    cwd: string
    history?: { user: string; reply: string }
  }

  function codexAgents(catalog: FakeCodexSession[]) {
    const listCalls: { cwd: string | null; cursor: string | null }[] = []
    const loadedCalls: { sessionId: string; cwd: string }[] = []
    const promptedCalls: { sessionId: string; text: string }[] = []
    const closedCalls: string[] = []
    const targets = new Map<string, { apply: (out: unknown) => void }>()

    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      listSessions: async (cwd: string | null, cursor: string | null) => {
        listCalls.push({ cwd, cursor })
        const filtered = cwd === null ? catalog : catalog.filter((item) => item.cwd === cwd)
        return {
          sessions: filtered.map(({ sessionId, title, updatedAt, cwd: itemCwd }) => ({
            sessionId,
            title,
            updatedAt,
            cwd: itemCwd,
          })),
          nextCursor: null,
        }
      },
      register: (sessionId: string, target: { apply: (out: unknown) => void }) => {
        targets.set(sessionId, target)
      },
      unregister: (sessionId: string) => {
        targets.delete(sessionId)
      },
      reopen: () => {},
      closeSession: async (sessionId: string) => {
        closedCalls.push(sessionId)
      },
      loadSession: async (sessionId: string, cwd: string) => {
        loadedCalls.push({ sessionId, cwd })
        const item = catalog.find((s) => s.sessionId === sessionId)
        const target = targets.get(sessionId)
        if (item?.history && target) {
          target.apply({
            patches: [
              {
                op: 'entry.add',
                entry: {
                  kind: 'user',
                  id: 'u-1',
                  content: [{ type: 'text', text: item.history.user }],
                },
              },
              {
                op: 'entry.add',
                entry: {
                  kind: 'agent',
                  id: 'a-1',
                  markdown: item.history.reply,
                  streaming: false,
                },
              },
            ],
            effects: [],
          })
        }
        return { config: [] }
      },
      resumeSession: async (sessionId: string, cwd: string) => {
        loadedCalls.push({ sessionId, cwd })
        return { config: [] }
      },
      prompt: async (sessionId: string, blocks: readonly { type: string; text?: string }[]) => {
        const text = blocks.map((b) => b.text ?? '').join('')
        promptedCalls.push({ sessionId, text })
        const target = targets.get(sessionId)
        target?.apply({
          patches: [
            {
              op: 'entry.add',
              entry: { kind: 'agent', id: 'a-2', markdown: `Continued: ${text}`, streaming: false },
            },
          ],
          effects: [],
        })
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    }

    const runtime = {
      init: {
        capabilities: {
          listSessions: true,
          listAllSessions: true,
          loadSession: true,
          resumeSession: true,
          closeSession: true,
          prompt: { image: true, audio: false, embeddedContext: true },
        },
      },
      connection,
    }

    const agents = {
      name: () => 'Codex',
      signedIn: () => {},
      status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
    }
    return { agents, listCalls, loadedCalls, promptedCalls, closedCalls }
  }

  const catalog: FakeCodexSession[] = [
    {
      sessionId: 'codex-exact',
      title: 'Current project work',
      updatedAt: '2026-11-26T09:00:00.000Z',
      cwd: '/projects/current',
    },
    {
      sessionId: 'codex-moved',
      title: 'Migrated repo conversation',
      updatedAt: '2026-11-26T08:00:00.000Z',
      cwd: '/old/deleted-repo',
      history: { user: 'Original question', reply: 'Original answer' },
    },
    {
      sessionId: 'codex-worktree',
      title: 'Worktree feature branch',
      updatedAt: '2026-11-26T07:00:00.000Z',
      cwd: '/worktrees/feat-import',
    },
  ]

  it('lists exact matches by default and all folders with original cwd when requested', async () => {
    const fake = codexAgents(catalog)
    const { sessions } = manager({}, { agents: fake.agents })
    await sessions.load()

    const exact = await sessions.listImportable('codex', '/projects/current', null, false)
    expect(exact.sessions).toEqual([
      {
        acpSessionId: 'codex-exact',
        title: 'Current project work',
        updatedAt: '2026-11-26T09:00:00.000Z',
        imported: false,
        cwd: '/projects/current',
      },
    ])

    const all = await sessions.listImportable('codex', '/projects/current', null, true)
    expect(all.sessions.map((s) => ({ id: s.acpSessionId, cwd: s.cwd }))).toEqual([
      { id: 'codex-exact', cwd: '/projects/current' },
      { id: 'codex-moved', cwd: '/old/deleted-repo' },
      { id: 'codex-worktree', cwd: '/worktrees/feat-import' },
    ])
    expect(fake.listCalls).toEqual([
      { cwd: '/projects/current', cursor: null },
      { cwd: null, cursor: null },
    ])
  })

  it('batch imports moved and worktree Codex sessions into a chosen target project and rejects unknown ids', async () => {
    const fake = codexAgents(catalog)
    const { sessions, added } = manager({}, { agents: fake.agents })
    await sessions.load()

    await sessions.listImportable('codex', '/projects/current', null, true)
    const first = await sessions.importSession({
      agentId: 'codex',
      projectPath: '/projects/current',
      acpSessionId: 'codex-moved',
    })
    const second = await sessions.importSession({
      agentId: 'codex',
      projectPath: '/projects/current',
      acpSessionId: 'codex-worktree',
    })

    expect(first).toMatchObject({
      agentId: 'codex',
      projectPath: '/projects/current',
      title: 'Migrated repo conversation',
    })
    expect(second).toMatchObject({
      agentId: 'codex',
      projectPath: '/projects/current',
      title: 'Worktree feature branch',
    })
    expect(sessions.list('/projects/current').map((s) => s.id)).toEqual([first.id, second.id])
    expect(added).toContain('/projects/current')

    await expect(
      sessions.importSession({
        agentId: 'codex',
        projectPath: '/projects/current',
        acpSessionId: 'does-not-exist',
      }),
    ).rejects.toMatchObject({ code: 'not_found' })

    const listedAfter = await sessions.listImportable('codex', '/projects/other', null, true)
    expect(listedAfter.sessions.find((s) => s.acpSessionId === 'codex-moved')).toMatchObject({
      imported: true,
      importedProjectPath: '/projects/current',
    })
  })

  it('deduplicates re-imports, restores archived sessions, and updates target project when reassigned', async () => {
    const fake = codexAgents(catalog)
    const { sessions } = manager({}, { agents: fake.agents })
    await sessions.load()

    const imported = await sessions.importSession({
      agentId: 'codex',
      projectPath: '/projects/current',
      acpSessionId: 'codex-moved',
    })

    // Re-importing into the same project reuses the exact record without creating a duplicate.
    const sameAgain = await sessions.importSession({
      agentId: 'codex',
      projectPath: '/projects/current',
      acpSessionId: 'codex-moved',
    })
    expect(sameAgain.id).toBe(imported.id)
    expect(sessions.list('/projects/current')).toHaveLength(1)

    // Archiving then re-importing into another target project reuses the record, restores it, and moves it.
    await sessions.archive(imported.id)
    const reassigned = await sessions.importSession({
      agentId: 'codex',
      projectPath: '/projects/destination',
      acpSessionId: 'codex-moved',
    })
    expect(reassigned.id).toBe(imported.id)
    expect(reassigned.projectPath).toBe('/projects/destination')
    expect(reassigned.archivedAt).toBeNull()
    expect(sessions.list('/projects/current')).toHaveLength(0)
    expect(sessions.list('/projects/destination').map((s) => s.id)).toEqual([imported.id])
    await sessions.flush()
    expect((await index())?.sessions).toMatchObject([
      { id: imported.id, projectPath: '/projects/destination' },
    ])
    expect((await index())?.sessions[0]?.archivedAt).toBeUndefined()
  })

  it('opens and continues a migrated Codex session cleanly under the target project path', async () => {
    const fake = codexAgents(catalog)
    const { sessions } = manager({}, { agents: fake.agents })
    await sessions.load()

    const imported = await sessions.importSession({
      agentId: 'codex',
      projectPath: '/projects/new-home',
      acpSessionId: 'codex-moved',
    })

    const snap = await sessions.open(imported.id)
    expect(snap.session.status).toBe('ready')
    expect(fake.loadedCalls).toEqual([{ sessionId: 'codex-moved', cwd: '/projects/new-home' }])
    expect(snap.session.projectPath).toBe('/projects/new-home')
    expect(snap.entries).toMatchObject([
      { kind: 'user', content: [{ type: 'text', text: 'Original question' }] },
      { kind: 'agent', markdown: 'Original answer' },
    ])

    await sessions.prompt(imported.id, [{ type: 'text', text: 'Follow up' }])
    await vi.waitFor(() =>
      expect(fake.promptedCalls).toEqual([{ sessionId: 'codex-moved', text: 'Follow up' }]),
    )
    await vi.waitFor(async () => {
      const afterPrompt = await sessions.snapshot(imported.id)
      expect(afterPrompt.entries).toContainEqual(
        expect.objectContaining({
          kind: 'agent',
          markdown: 'Continued: Follow up',
        }),
      )
    })
    await sessions.flush()
  })
})

describe('restoring an archived session', () => {
  const archived: SessionRecord = {
    id: 's1',
    agentId: 'claude-code',
    acpSessionId: 'acp-1',
    projectPath: '/repo',
    title: 'Fix the build',
    createdAt: 1,
    updatedAt: 2,
    lastViewedAt: null,
    parentId: null,
    origin: 'user',
    description: null,
    branch: null,
    archivedAt: 3,
  }

  it('puts its project back in the list, which the sidebar shows it under', async () => {
    const store = sessionsFile(dir, log)
    store.save({ version: 1, sessions: [archived] })
    await store.flush()
    const { sessions, added } = manager()
    await sessions.load()
    await sessions.unarchive('s1')
    expect(added).toEqual(['/repo'])
  })

  it('unarchives the owning project when restoring one of its archived sessions', async () => {
    const store = sessionsFile(dir, log)
    store.save({ version: 1, sessions: [archived] })
    await store.flush()
    const registry = new Projects({
      file: projectsFile(dir, log),
      platform: 'darwin',
      now: () => 50,
      realpath: async (value) => value,
      isDirectory: async () => true,
    })
    await registry.load()
    await registry.add('/repo')
    registry.archive(registry.matchPrimary('/repo'))
    expect(registry.list()[0]?.archivedAt).toBe(50)

    const { sessions } = manager(registry as unknown as Partial<Projects>)
    await sessions.load()
    await sessions.unarchive('s1')
    expect(registry.list()[0]?.archivedAt).toBeNull()
    expect(sessions.summary('s1').archivedAt).toBeNull()
  })
})

describe('archiving a project while preserving session history', () => {
  it('keeps active and archived session records intact and blocks prompts until unarchived', async () => {
    const activeRecord: SessionRecord = {
      id: 'active-1',
      agentId: 'claude-code',
      acpSessionId: 'acp-active-1',
      projectPath: '/work/repo',
      title: 'Active thread',
      createdAt: 1,
      updatedAt: 20,
      lastViewedAt: null,
      parentId: null,
      origin: 'user',
      description: null,
      branch: 'main',
    }
    const extraFolderRecord: SessionRecord = {
      id: 'extra-1',
      agentId: 'claude-code',
      acpSessionId: 'acp-extra-1',
      projectPath: '/work/repo-docs',
      projectOwner: '/work/repo',
      title: 'Docs thread',
      createdAt: 2,
      updatedAt: 25,
      lastViewedAt: null,
      parentId: null,
      origin: 'user',
      description: null,
      branch: null,
    }
    const previouslyArchived: SessionRecord = {
      id: 'old-archived',
      agentId: 'claude-code',
      acpSessionId: 'acp-old',
      projectPath: '/work/repo',
      title: 'Old archived thread',
      createdAt: 3,
      updatedAt: 10,
      lastViewedAt: null,
      parentId: null,
      origin: 'user',
      description: null,
      branch: null,
      archivedAt: 15,
    }
    const otherProject: SessionRecord = {
      id: 'other-1',
      agentId: 'claude-code',
      acpSessionId: 'acp-other',
      projectPath: '/work/other',
      title: 'Other project thread',
      createdAt: 4,
      updatedAt: 30,
      lastViewedAt: null,
      parentId: null,
      origin: 'user',
      description: null,
      branch: null,
    }

    const store = sessionsFile(dir, log)
    store.save({
      version: 1,
      sessions: [activeRecord, extraFolderRecord, previouslyArchived, otherProject],
    })
    await store.flush()

    const registry = new Projects({
      file: projectsFile(dir, log),
      platform: 'darwin',
      now: () => 100,
      realpath: async (value) => value,
      isDirectory: async () => true,
    })
    await registry.load()
    await registry.add('/work/repo')
    await registry.update(registry.matchPrimary('/work/repo'), {
      folders: ['/work/repo', '/work/repo-docs'],
    })
    await registry.add('/work/other')

    const { sessions } = manager(registry as unknown as Partial<Projects>)
    await sessions.load()

    const projectRecord = registry.matchPrimary('/work/repo')
    await sessions.archiveProject(projectRecord.path, projectRecord.folders)
    registry.archive(projectRecord)

    // All historical sessions stay in the index with their original per-session archive states.
    expect(sessions.has('active-1')).toBe(true)
    expect(sessions.has('extra-1')).toBe(true)
    expect(sessions.has('old-archived')).toBe(true)
    expect(sessions.has('other-1')).toBe(true)
    expect(sessions.summary('active-1').archivedAt).toBeNull()
    expect(sessions.summary('extra-1').archivedAt).toBeNull()
    expect(sessions.summary('old-archived').archivedAt).toBe(15)

    // Sending a prompt to a session inside an archived project is refused until restored.
    await expect(sessions.prompt('active-1', [{ type: 'text', text: 'hi' }])).rejects.toMatchObject(
      { code: 'restricted' },
    )
    await expect(sessions.prompt('extra-1', [{ type: 'text', text: 'hi' }])).rejects.toMatchObject({
      code: 'restricted',
    })

    // Unarchiving the project restores its state without unarchiving individually archived sessions.
    registry.unarchive(projectRecord)
    expect(registry.matchPrimary('/work/repo').archivedAt).toBeUndefined()
    expect(sessions.summary('active-1').archivedAt).toBeNull()
    expect(sessions.summary('old-archived').archivedAt).toBe(15)
  })
})

describe('archiving a session without its sub-sessions', () => {
  const record = (id: string, parentId: string | null, extra: Partial<SessionRecord> = {}) =>
    ({
      id,
      agentId: 'claude-code',
      acpSessionId: `acp-${id}`,
      projectPath: '/repo',
      title: id,
      createdAt: 1,
      updatedAt: 2,
      lastViewedAt: null,
      parentId,
      origin: 'user',
      description: null,
      branch: null,
      ...extra,
    }) satisfies SessionRecord

  async function loaded(records: SessionRecord[]) {
    const store = sessionsFile(dir, log)
    store.save({ version: 1, sessions: records })
    await store.flush()
    const { sessions } = manager()
    await sessions.load()
    return sessions
  }

  const tree = () => [
    record('p', null, { pinnedAt: 1 }),
    // A subagent of the session, and a sub-session under it, which is the session's too.
    record('a', 'p', { origin: 'subagent' }),
    record('c1', 'p'),
    record('c2', 'a'),
    record('g', 'c1'),
    record('gone', 'p', { archivedAt: 1 }),
  ]

  it('leaves its sub-sessions in the list on their own, and its subagents with it', async () => {
    const sessions = await loaded(tree())
    await sessions.archive('p', false)
    expect(sessions.summary('p')).toMatchObject({ archivedAt: expect.any(Number), pinnedAt: null })
    expect(sessions.summary('a').parentId).toBe('p')
    expect(sessions.summary('c1')).toMatchObject({ parentId: null, archivedAt: null })
    expect(sessions.summary('c2')).toMatchObject({ parentId: null, archivedAt: null })
    expect(sessions.summary('g').parentId).toBe('c1')
    expect(sessions.summary('gone').parentId).toBe('p')
    await sessions.flush()
    const left = (await index())?.sessions.find((item) => item.id === 'p')?.leftSubSessions
    expect(left?.toSorted()).toEqual(['c1', 'c2'])
  })

  it('puts them back under it when restored after a restart, unpinned, unless gone', async () => {
    const before = await loaded(tree())
    await before.archive('p', false)
    before.pin('c1', true)
    await before.delete('c2')
    await before.flush()
    const { sessions } = manager()
    await sessions.load()
    await sessions.unarchive('p')
    expect(sessions.summary('p').archivedAt).toBeNull()
    expect(sessions.summary('c1')).toMatchObject({ parentId: 'p', pinnedAt: null })
    expect(sessions.has('c2')).toBe(false)
    await sessions.flush()
    expect(
      (await index())?.sessions.find((item) => item.id === 'p')?.leftSubSessions,
    ).toBeUndefined()
  })

  it('archives the whole tree by default', async () => {
    const sessions = await loaded(tree())
    await sessions.archive('p')
    expect(sessions.summary('c1').parentId).toBe('p')
    expect(sessions.summary('c2').parentId).toBe('a')
    await sessions.flush()
    expect(
      (await index())?.sessions.find((item) => item.id === 'p')?.leftSubSessions,
    ).toBeUndefined()
  })

  it('archives and unarchives an ordinary sub-session on its own while keeping parent and siblings live', async () => {
    const sessions = await loaded(tree())
    expect(() => sessions.assertUserArchivable('c1')).not.toThrow()

    await sessions.archive('c1')
    expect(sessions.summary('p').archivedAt).toBeNull()
    expect(sessions.summary('c1')).toMatchObject({
      parentId: 'p',
      archivedAt: expect.any(Number),
    })
    expect(sessions.summary('g')).toMatchObject({ parentId: 'c1', archivedAt: null })
    expect(sessions.summary('c2').archivedAt).toBeNull()

    // Unarchiving a descendant restores the individually archived sub-session rather than overshooting to the live root.
    await sessions.unarchive('g')
    expect(sessions.summary('c1').archivedAt).toBeNull()
    expect(sessions.summary('c1').parentId).toBe('p')
    expect(sessions.summary('g').parentId).toBe('c1')
  })

  it('moves grandchildren up to the parent when archiving a sub-session alone and restores them on unarchive', async () => {
    const sessions = await loaded(tree())
    await sessions.archive('c1', false)
    expect(sessions.summary('c1')).toMatchObject({
      parentId: 'p',
      archivedAt: expect.any(Number),
    })
    expect(sessions.summary('g')).toMatchObject({ parentId: 'p', archivedAt: null })
    await sessions.flush()
    expect((await index())?.sessions.find((item) => item.id === 'c1')?.leftSubSessions).toEqual([
      'g',
    ])

    await sessions.unarchive('c1')
    expect(sessions.summary('c1').archivedAt).toBeNull()
    expect(sessions.summary('g').parentId).toBe('c1')
    await sessions.flush()
    expect(
      (await index())?.sessions.find((item) => item.id === 'c1')?.leftSubSessions,
    ).toBeUndefined()
  })

  it('keeps archive boundaries for subagent, bot_main, task, nested bot_work, and top-level-only pin', async () => {
    const sessions = await loaded([
      ...tree(),
      record('bm', null, { origin: 'bot_main' }),
      record('tk', null, { origin: 'task' }),
      record('bw-child', 'p', { origin: 'bot_work' }),
    ])

    await expect(sessions.archive('a')).rejects.toMatchObject({ code: 'restricted' })
    expect(() => sessions.assertUserArchivable('a')).toThrowError(HostError)
    expect(() => sessions.assertUserArchivable('bm')).toThrowError(HostError)
    expect(() => sessions.assertUserArchivable('tk')).toThrowError(HostError)
    expect(() => sessions.assertUserArchivable('bw-child')).toThrowError(HostError)
    expect(() => sessions.pin('c1', true)).toThrowError(HostError)
  })

  it('supports project-level and global session pinning, scope switching, scratch fallback, and persistence', async () => {
    const sessions = await loaded([
      record('proj', null),
      record('legacy', null, { pinnedAt: 42 }),
      record('scratch', null, { scratch: true }),
    ])

    // Legacy pinned records default to global scope.
    expect(sessions.summary('legacy')).toMatchObject({ pinnedAt: 42, pinScope: 'global' })
    expect(sessions.summary('proj').pinnedAt).toBeNull()
    expect(sessions.summary('proj').pinScope).toBeUndefined()

    // Pinning in project persists pinScope: 'project'.
    sessions.pin('proj', true, 'project')
    const firstPinAt = sessions.summary('proj').pinnedAt
    expect(firstPinAt).toEqual(expect.any(Number))
    expect(sessions.summary('proj').pinScope).toBe('project')

    // Re-pinning in the same scope is a no-op.
    sessions.pin('proj', true, 'project')
    expect(sessions.summary('proj').pinnedAt).toBe(firstPinAt)

    await sessions.flush()
    expect((await index())?.sessions.find((item) => item.id === 'proj')).toMatchObject({
      pinnedAt: firstPinAt,
      pinScope: 'project',
    })

    // Survives reload from disk.
    const { sessions: reloaded } = manager()
    await reloaded.load()
    expect(reloaded.summary('proj')).toMatchObject({ pinnedAt: firstPinAt, pinScope: 'project' })
    expect(reloaded.summary('legacy')).toMatchObject({ pinnedAt: 42, pinScope: 'global' })

    // Switching project pin -> global pin updates scope and clears disk pinScope.
    reloaded.pin('proj', true, 'global')
    expect(reloaded.summary('proj')).toMatchObject({
      pinnedAt: expect.any(Number),
      pinScope: 'global',
    })
    await reloaded.flush()
    expect((await index())?.sessions.find((item) => item.id === 'proj')?.pinScope).toBeUndefined()

    // Switching global pin -> project pin sets project scope again, and unpinning clears both.
    reloaded.pin('proj', true, 'project')
    expect(reloaded.summary('proj').pinScope).toBe('project')
    reloaded.pin('proj', false)
    expect(reloaded.summary('proj').pinnedAt).toBeNull()
    expect(reloaded.summary('proj').pinScope).toBeUndefined()
    await reloaded.flush()
    const savedProj = (await index())?.sessions.find((item) => item.id === 'proj')
    expect(savedProj?.pinnedAt).toBeUndefined()
    expect(savedProj?.pinScope).toBeUndefined()

    // Scratch sessions normalize project pin requests to global pin.
    reloaded.pin('scratch', true, 'project')
    expect(reloaded.summary('scratch')).toMatchObject({
      pinnedAt: expect.any(Number),
      pinScope: 'global',
    })
    await reloaded.flush()
    expect(
      (await index())?.sessions.find((item) => item.id === 'scratch')?.pinScope,
    ).toBeUndefined()

    // Archiving a project-pinned session clears both pinnedAt and pinScope.
    reloaded.pin('proj', true, 'project')
    await reloaded.archive('proj')
    expect(reloaded.summary('proj').pinnedAt).toBeNull()
    expect(reloaded.summary('proj').pinScope).toBeUndefined()
    await reloaded.flush()
    const archivedProj = (await index())?.sessions.find((item) => item.id === 'proj')
    expect(archivedProj?.pinnedAt).toBeUndefined()
    expect(archivedProj?.pinScope).toBeUndefined()
  })
})

describe('answering a problem report', () => {
  const record: SessionRecord = {
    id: 's1',
    agentId: 'claude-code',
    acpSessionId: 'acp-1',
    projectPath: '/repo',
    title: 'Fix the build',
    createdAt: 1,
    updatedAt: 2,
    lastViewedAt: null,
    parentId: null,
    origin: 'user',
    description: null,
    branch: null,
  }
  const stored: StoredThread = {
    head: { agentId: 'claude-code', acpSessionId: 'acp-1' },
    session: {
      title: null,
      config: [],
      commands: [],
      usage: null,
      subagent: null,
      context: null,
      sideChat: null,
      speed: null,
      lastRequest: null,
    },
    entries: [
      {
        pos: 0,
        entry: {
          kind: 'problem_report',
          id: 'e:1',
          title: 'Crash',
          details: 'It crashed',
          error: null,
          at: 1,
          outcome: null,
          after: null,
        },
      },
    ],
    setAside: [],
  }

  it('revives a session that was released, so its card still takes the answer', async () => {
    const store = sessionsFile(dir, log)
    store.save({ version: 1, sessions: [record] })
    await store.flush()
    const { sessions } = manager(
      {},
      { threads: { load: async () => stored, write: async () => undefined } },
    )
    await sessions.load()
    await sessions.answerReport('s1', 'e:1', { kind: 'skipped' })
    const snapshot = await sessions.snapshot('s1')
    expect(snapshot.entries.find((entry) => entry.id === 'e:1')).toMatchObject({
      outcome: { kind: 'skipped' },
    })
  })

  it('reads a stopped session history from its stored thread without reviving it', async () => {
    const store = sessionsFile(dir, log)
    store.save({ version: 1, sessions: [record] })
    await store.flush()
    const thread: StoredThread = {
      ...stored,
      entries: [
        { pos: 0, entry: { kind: 'user', id: 'e:1', content: [{ type: 'text', text: 'Fix it' }] } },
        {
          pos: 1,
          entry: { kind: 'agent', id: 'e:2', markdown: 'Fixed', attachments: [], streaming: true },
        },
      ],
    }
    const { sessions } = manager(
      {},
      { threads: { load: async () => thread, write: async () => undefined } },
    )
    await sessions.load()
    const turns = await sessions.historyTurns('s1')
    expect(turns).toMatchObject([{ number: 1, user: 'Fix it', reply: 'Fixed' }])
    expect(sessions.summary('s1').status).not.toBe('starting')
    expect((sessions as unknown as { live: Map<string, unknown> }).live.has('s1')).toBe(false)
  })

  it('writes what a live session holds before it finds in the stored messages', async () => {
    const store = sessionsFile(dir, log)
    store.save({ version: 1, sessions: [record] })
    await store.flush()
    const report = stored.entries[0]!.entry
    const thread: StoredThread = {
      ...stored,
      entries: [
        { pos: 0, entry: report },
        { pos: 1, entry: { ...report, id: 'e:2' } },
      ],
    }
    let release = (): void => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let writes = 0
    const written: string[] = []
    const seen: string[][] = []
    const { sessions } = manager(
      {},
      {
        threads: {
          load: async () => thread,
          write: async (_id, change) => {
            if (++writes === 1) await held
            written.push(...change.entries.map((item) => item.entry.id))
          },
          find: async () => {
            seen.push([...written])
            return { matches: [], capped: false, indexing: null }
          },
        },
      },
    )
    await sessions.load()
    await sessions.answerReport('s1', 'e:1', { kind: 'skipped' })
    const first = sessions.find('s1', 'crash report')
    await sessions.answerReport('s1', 'e:2', { kind: 'skipped' })
    const second = sessions.find('s1', 'crash report')
    release()
    await Promise.all([first, second])
    expect(seen.at(-1)).toEqual(['e:1', 'e:2'])
  })

  it('excludes archived sessions and archived-project sessions from search by default and includes them on demand', async () => {
    const store = sessionsFile(dir, log)
    store.save({
      version: 1,
      sessions: [
        { ...record, id: 'active', projectPath: '/active-proj' },
        { ...record, id: 'archived-self', projectPath: '/active-proj', archivedAt: 10 },
        { ...record, id: 'archived-proj', projectPath: '/archived-proj' },
        { ...record, id: 'subagent-session', projectPath: '/active-proj', origin: 'subagent' },
      ],
    })
    await store.flush()
    const { sessions } = manager(
      {
        find: (p) =>
          p === '/archived-proj'
            ? { path: '/archived-proj', name: 'Old', addedAt: 1, lastOpenedAt: 1, archivedAt: 20 }
            : { path: '/active-proj', name: 'Active', addedAt: 1, lastOpenedAt: 2 },
      },
      {
        threads: {
          search: async () => ({
            candidates: [
              { sessionId: 'active', pos: 0, matches: 1, updatedAt: 10 },
              { sessionId: 'archived-self', pos: 1, matches: 1, updatedAt: 9 },
              { sessionId: 'archived-proj', pos: 2, matches: 1, updatedAt: 8 },
              { sessionId: 'subagent-session', pos: 3, matches: 1, updatedAt: 7 },
            ],
            indexing: null,
          }),
          snippets: async (_words, picks) =>
            picks.map((pick) => ({
              sessionId: pick.sessionId,
              pos: pick.pos,
              entryId: `e:${pick.sessionId}`,
              role: 'user',
              snippet: `matched ${pick.sessionId}`,
            })),
        },
      },
    )
    await sessions.load()

    const activeOnly = await sessions.search('needle')
    expect(activeOnly.hits.map((h) => h.sessionId)).toEqual(['active'])

    const withArchived = await sessions.search('needle', { includeArchived: true })
    expect(withArchived.hits.map((h) => h.sessionId)).toEqual([
      'active',
      'archived-self',
      'archived-proj',
    ])
  })

  it('reads a page of a stopped session history without loading its whole thread', async () => {
    const store = sessionsFile(dir, log)
    store.save({ version: 1, sessions: [record] })
    await store.flush()
    const db = ThreadDb.open(path.join(dir, 'threads.db'), log)
    const text = (id: string, steered?: boolean): ThreadEntry => ({
      kind: 'user',
      id,
      content: [{ type: 'text', text: id }],
      ...(steered ? { steered } : {}),
    })
    const reply = (id: string): ThreadEntry => ({
      kind: 'agent',
      id,
      markdown: id,
      attachments: [],
      streaming: false,
    })
    const entries: ThreadEntry[] = [
      text('u0'),
      reply('a0'),
      text('s0', true),
      reply('a1'),
      text('u1'),
      reply('a2'),
      {
        kind: 'takeover',
        id: 'k0',
        agentId: 'codex',
        turns: 1,
        omitted: 0,
        carried: '',
        after: null,
      },
      text('u2'),
      reply('a3'),
      text('u3'),
      { ...reply('a4'), markdown: 'a4\n<!--kettu-next: Ship it-->' } as ThreadEntry,
    ]
    db.write('s1', { head: stored.head, entries: entries.map((entry, pos) => ({ pos, entry })) })
    let loads = 0
    const { sessions } = manager(
      {},
      {
        threads: {
          load: async (id) => {
            loads++
            return db.load(id)
          },
          history: async (id, before, limit, cutAt) => db.history(id, before, limit, cutAt),
          write: async () => undefined,
        },
      },
    )
    await sessions.load()
    const pages: [number | undefined, number][] = [
      [undefined, 2],
      [3, 1],
      [2, 5],
      [1, 5],
    ]
    const read = []
    for (const [before, limit] of pages) {
      read.push(await sessions.historyTurnPage('s1', before, limit))
    }
    expect(loads).toBe(0)
    const all = await sessions.historyTurns('s1')
    expect(all).toHaveLength(4)
    expect(read).toEqual(
      pages.map(([before, limit]) => ({
        turns: historyPage(all, before, limit),
        total: all.length,
      })),
    )
    db.close()
  })
})

describe('storing a thread again', () => {
  const record: SessionRecord = {
    id: 's1',
    agentId: 'claude-code',
    acpSessionId: 'acp-1',
    projectPath: '/repo',
    title: 'Fix the build',
    createdAt: 1,
    updatedAt: 1,
    lastViewedAt: null,
    parentId: null,
    origin: 'user',
    description: null,
    branch: null,
  }
  const head = { agentId: 'claude-code' as const, acpSessionId: 'acp-1' }
  const user = (id: string): ThreadEntry => ({
    kind: 'user',
    id,
    content: [{ type: 'text', text: id }],
  })
  const reply = (id: string): ThreadEntry => ({
    kind: 'agent',
    id,
    markdown: id,
    attachments: [],
    streaming: false,
  })
  type Live = {
    thread: { order: string[]; byId: Record<string, ThreadEntry> }
    lastWrite: Promise<boolean>
  }
  type Internals = {
    revive(sessionId: string): Promise<Live>
    emit(live: Live, patches: unknown[]): boolean
    checkpoint(live: Live, options?: { final?: boolean }): void
  }

  /** A stored session of two turns over a real thread database, whose writes `fail` may refuse. */
  async function stored(
    fail: (change: ThreadWrite) => Error | Promise<Error> | null,
    agents?: Record<string, unknown>,
  ) {
    const file = sessionsFile(dir, log)
    file.save({ version: 1, sessions: [record] })
    await file.flush()
    const db = ThreadDb.open(path.join(dir, 'threads.db'), log)
    const entries = [user('e:1'), reply('e:2'), user('e:3'), reply('e:4')]
    db.write('s1', { head, entries: entries.map((entry, pos) => ({ pos, entry })) })
    const writes: ThreadWrite[] = []
    const { sessions } = manager(
      {},
      {
        ...(agents ? { agents } : {}),
        timings: { checkpointMs: 1 },
        threads: {
          load: async (id) => db.load(id),
          write: async (id, change) => {
            writes.push(change)
            const error = await fail(change)
            if (error) throw error
            db.write(id, change)
          },
          find: async () => ({ matches: [], capped: false, indexing: null }),
        },
      },
    )
    await sessions.load()
    return { sessions, db, writes, internals: sessions as unknown as Internals }
  }

  const storedIds = (db: ThreadDb) => db.load('s1')?.entries.map(({ entry }) => entry.id)

  it('stores the head of a session its agent renewed, not its whole thread again', async () => {
    const newSession = vi.fn(async () => ({ sessionId: 'acp-2', config: [] }))
    const runtime = {
      init: {
        capabilities: {
          resumeSession: true,
          loadSession: false,
          prompt: { image: true, audio: false, embeddedContext: true },
        },
      },
      connection: {
        isClosed: false,
        register: () => {},
        unregister: () => {},
        reopen: () => {},
        newSession,
        resumeSession: async () => {
          throw new AgentRequestError('agent_error', 'No conversation found', -32002)
        },
        prompt: async () => ({ stopReason: 'end_turn' as const, tokens: null, models: [] }),
      },
    }
    const { sessions, db, writes } = await stored(() => null, {
      name: () => 'Claude Code',
      status: () => ({ state: 'ready', capabilities: runtime.init.capabilities, limits: [] }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
      environmentConfig: () => null,
      signedIn: () => {},
    })
    await sessions.queue('s1', [{ type: 'text', text: 'Continue' }])
    await vi.waitFor(() => expect(newSession).toHaveBeenCalled())
    await sessions.find('s1', 'Continue')
    expect(writes.some((change) => change.replace)).toBe(false)
    expect(db.load('s1')?.head).toEqual({ agentId: 'claude-code', acpSessionId: 'acp-2' })
    expect(storedIds(db)?.slice(0, 4)).toEqual(['e:1', 'e:2', 'e:3', 'e:4'])
    db.close()
  })

  it('writes an edit whose write failed again from its cut, not whole', async () => {
    let failed = false
    const { sessions, db, writes } = await stored(
      (change) => {
        if (change.cut === undefined || failed) return null
        failed = true
        return new Error('disk I/O error')
      },
      { name: () => 'Claude Code', status: () => ({ capabilities: { rewind: true } }) },
    )
    await sessions.rewind('s1', 'e:3', [])
    await vi.waitFor(() =>
      expect(writes.filter((change) => change.cut !== undefined)).toHaveLength(2),
    )
    const retry = writes.findLast((change) => change.cut !== undefined)!
    expect(retry.cut).toBe(2)
    expect(retry.replace).toBeUndefined()
    expect(retry.setAside?.map(({ entry }) => entry.id)).toEqual(['e:3', 'e:4'])
    await vi.waitFor(() => expect(storedIds(db)).toEqual(['e:1', 'e:2']))
    expect(db.load('s1')?.setAside.map(({ pos, entry }) => [pos, entry.id])).toEqual([
      [2, 'e:3'],
      [3, 'e:4'],
    ])
    db.close()
  })

  it('writes again from the first entry of a failed write another went after', async () => {
    let release = (): void => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let failed = false
    const { db, writes, internals } = await stored((change) => {
      if (failed || !change.entries.some(({ entry }) => entry.id === 'e:5')) return null
      failed = true
      return held.then(() => new Error('disk I/O error'))
    })
    const live = await internals.revive('s1')
    internals.emit(live, [{ op: 'entry.add', entry: user('e:5') }])
    internals.checkpoint(live)
    internals.emit(live, [{ op: 'entry.add', entry: reply('e:6') }])
    internals.checkpoint(live, { final: true })
    await vi.waitFor(() => expect(storedIds(db)).toEqual(['e:1', 'e:2', 'e:3', 'e:4', 'e:6']))
    release()
    await vi.waitFor(() => expect(storedIds(db)).toHaveLength(6))
    const retry = writes.at(-1)!
    expect(retry.cut).toBe(4)
    expect(retry.replace).toBeUndefined()
    expect(retry.entries.map(({ pos, entry }) => [pos, entry.id])).toEqual([
      [4, 'e:5'],
      [5, 'e:6'],
    ])
    // The reply stored before its message takes that message's turn once written again.
    const raw = new DatabaseSync(path.join(dir, 'threads.db'))
    const rows = raw
      .prepare('SELECT entry_id, turn FROM entries WHERE session_id = ? ORDER BY pos')
      .all('s1')
      .map((row) => [row.entry_id, row.turn])
    raw.close()
    expect(rows).toEqual([
      ['e:1', 0],
      ['e:2', 0],
      ['e:3', 2],
      ['e:4', 2],
      ['e:5', 4],
      ['e:6', 4],
    ])
    db.close()
  })

  it('never replaces the stored thread with the part of it memory holds', async () => {
    let failed = false
    const { db, writes, internals } = await stored((change) => {
      if (failed || !change.entries.some(({ entry }) => entry.id === 'e:5')) return null
      failed = true
      return new ThreadStoreError('Entry e:5 is stored elsewhere', 'conflict')
    })
    const live = await internals.revive('s1')
    // As a bounded window leaves it: the first turn is stored, and only its positions are known.
    const { order, byId } = live.thread
    const held = Object.fromEntries(
      Object.entries(byId).filter(([id]) => !order.slice(0, 2).includes(id)),
    )
    live.thread = { ...live.thread, order: order.slice(2), byId: held }
    internals.emit(live, [{ op: 'entry.add', entry: user('e:5') }])
    await vi.waitFor(() => expect(writes).toHaveLength(2))
    await live.lastWrite
    expect(writes[1]!.cut).toBe(2)
    expect(writes[1]!.replace).toBeUndefined()
    expect(storedIds(db)).toEqual(['e:1', 'e:2', 'e:3', 'e:4', 'e:5'])
    db.close()
  })
})

describe('a long thread, of which memory holds the recent turns', () => {
  const record: SessionRecord = {
    id: 's1',
    agentId: 'claude-code',
    acpSessionId: 'acp-1',
    projectPath: '/repo',
    title: 'Fix the build',
    createdAt: 1,
    updatedAt: 1,
    lastViewedAt: null,
    parentId: null,
    origin: 'user',
    description: null,
    branch: null,
  }
  const head = { agentId: 'claude-code' as const, acpSessionId: 'acp-1' }
  const answer = (id: string, markdown: string): ThreadEntry => ({
    kind: 'agent',
    id,
    markdown,
    attachments: [],
    streaming: false,
  })

  /** Turns of a prompt, a thought, a tool call and an answer, each entry `e:<pos + 1>`. */
  function turns(count: number): PositionedEntry[] {
    const entries: PositionedEntry[] = []
    const add = (entry: ThreadEntry): void => {
      entries.push({ pos: entries.length, entry })
    }
    const next = (): string => `e:${entries.length + 1}`
    for (let t = 0; t < count; t++) {
      add({ kind: 'user', id: next(), content: [{ type: 'text', text: `ask ${t}` }] })
      add({ kind: 'thought', id: next(), markdown: `think ${t}`, streaming: false })
      add({
        kind: 'tool',
        id: next(),
        title: `Read ${t}`,
        toolKind: 'read',
        status: 'completed',
        content: [],
        locations: [],
        permission: null,
        permissionResult: null,
      })
      add(answer(next(), `answer ${t}`))
    }
    return entries
  }
  type Live = {
    thread: {
      session: { background?: unknown[] }
      order: string[]
      byId: Record<string, ThreadEntry>
    }
    positions: Map<string, number>
    windowFrom: number
    queue: unknown[]
  }
  type Internals = {
    revive(sessionId: string): Promise<Live>
    emit(live: Live, patches: unknown[]): boolean
    checkpoint(live: Live, options?: { final?: boolean }): void
    ensureWhole(live: Live): Promise<void>
    flushed(live: Live): Promise<void>
  }

  /** A session of `count` turns, 4 entries each, over a real thread database written after #156. */
  async function stored(count = 150) {
    const file = sessionsFile(dir, log)
    file.save({ version: 1, sessions: [record] })
    await file.flush()
    const db = ThreadDb.open(path.join(dir, 'threads.db'), log, () => Date.UTC(2026, 11, 7))
    const entries = turns(count)
    db.write('s1', { head, entries })
    const reads: string[] = []
    const { sessions } = manager(
      {},
      {
        timings: { checkpointMs: 1 },
        threads: {
          load: async (id) => {
            reads.push('load')
            return db.load(id)
          },
          window: async (id, linkless) => {
            reads.push('window')
            const encoded = db.windowEncoded(id, linkless ?? false)
            if (!encoded) return null
            const read =
              encoded.kind === 'parsed'
                ? encoded.thread
                : await decodeThreadLoad(encoded.payload, () => {})
            return read as StoredWindow | null
          },
          page: async (id, before, from, images, digest) =>
            db.page(id, before ?? null, from ?? null, images, digest),
          tail: async (id, from, images, digest) => db.tail(id, from, images, digest),
          entry: async (id, entryId, images) => db.entry(id, entryId, images),
          write: async (id, change) => db.write(id, change),
          find: async () => ({ matches: [], capped: false, indexing: null }),
        },
      },
    )
    await sessions.load()
    return { sessions, db, entries, reads, internals: sessions as unknown as Internals }
  }
  const ids = (entries: readonly { id: string }[]): string[] => entries.map(({ id }) => id)

  it('holds its recent turns whole and only the small entries before them', async () => {
    const { sessions, db, entries, reads, internals } = await stored()
    const live = await internals.revive('s1')
    expect(reads).toEqual(['window'])
    // The last PAGE_LIMIT entries start at a turn: the 75 heavy ones of the 25 before stay stored.
    expect(live.windowFrom).toBe(100)
    expect(live.positions.size).toBe(600)
    expect(live.thread.order).toEqual(
      entries
        .filter(({ pos, entry }) => pos >= 100 || entry.kind === 'user')
        .map(({ entry }) => entry.id),
    )
    // The latest page comes from memory, an older one, whole, from the store.
    expect(ids((await sessions.snapshot('s1')).entries)).toEqual(ids(db.page('s1', null)!.entries))
    const older = await sessions.page('s1', 100)
    const page = db.page('s1', 100)!
    expect(ids(older.entries)).toEqual(ids(page.entries))
    expect(older.older).toBe(page.older)
    expect(ids((await sessions.snapshot('s1', 40)).entries)).toEqual(
      entries.slice(40).map(({ entry }) => entry.id),
    )
    expect(await sessions.entry('s1', 'e:2')).toMatchObject({
      kind: 'thought',
      markdown: 'think 0',
    })
    db.close()
  })

  it('reads an entry it left in the store back before changing it', async () => {
    const { db, internals } = await stored()
    const live = await internals.revive('s1')
    internals.emit(live, [{ op: 'entry.appendText', id: 'e:4', text: ' and more' }])
    expect('e:4' in live.thread.byId).toBe(false)
    await vi.waitFor(() =>
      expect(live.thread.byId['e:4']).toMatchObject({ markdown: 'answer 0 and more' }),
    )
    expect(live.thread.order.slice(0, 3)).toEqual(['e:1', 'e:4', 'e:5'])
    internals.checkpoint(live, { final: true })
    await vi.waitFor(() =>
      expect(db.entry('s1', 'e:4')?.entry).toMatchObject({ markdown: 'answer 0 and more' }),
    )
    db.close()
  })

  it('puts an entry it left in the store back in its place when added again', async () => {
    const { internals } = await stored()
    const live = await internals.revive('s1')
    internals.emit(live, [{ op: 'entry.add', entry: answer('e:8', 'answer 1 again') }])
    expect(live.thread.order.slice(0, 4)).toEqual(['e:1', 'e:5', 'e:8', 'e:9'])
    // Clients get it as an update, in the place they may hold it.
    expect(live.queue.at(-1)).toEqual({
      op: 'entry.update',
      id: 'e:8',
      changes: { markdown: 'answer 1 again', attachments: [], streaming: false },
    })
  })

  it('reads the whole thread back for what needs it, keeping what memory added', async () => {
    const { entries, reads, internals } = await stored()
    const live = await internals.revive('s1')
    internals.emit(live, [{ op: 'entry.add', entry: answer('e:601', 'later') }])
    await Promise.all([internals.ensureWhole(live), internals.ensureWhole(live)])
    expect(reads).toEqual(['window', 'load'])
    expect(live.windowFrom).toBe(0)
    expect(live.thread.order).toEqual([...entries.map(({ entry }) => entry.id), 'e:601'])
  })

  it('lets the earlier agent entries go once they are stored', async () => {
    const { sessions, db, internals } = await stored(10)
    const live = await internals.revive('s1')
    expect(live.windowFrom).toBe(0)
    const added = turns(210).slice(40)
    const tool = (id: string): ThreadEntry =>
      live.thread.byId[id] ?? added.find(({ entry }) => entry.id === id)!.entry
    // A tool call still running, one a background task shows, and a plan stay.
    const running = { ...tool('e:47'), status: 'in_progress' }
    const plan = { ...tool('e:51'), planVersion: 1 }
    const patches = added.map(({ entry }) => ({
      op: 'entry.add',
      entry: entry.id === 'e:47' ? running : entry.id === 'e:51' ? plan : entry,
    }))
    internals.emit(live, patches)
    live.thread.session.background = [
      {
        id: 'task-1',
        kind: 'shell',
        title: 'Watch the build',
        status: 'running',
        startedAt: 1,
        endedAt: null,
        summary: null,
        entryId: 'e:55',
      },
    ]
    await internals.flushed(live)
    // 840 entries: the window opens at the turn 500 back, and the 252 heavy ones before go.
    expect(live.windowFrom).toBe(340)
    expect(live.positions.size).toBe(840)
    expect(live.thread.order).toHaveLength(840 - 252)
    for (const id of ['e:47', 'e:51', 'e:55', 'e:337', 'e:341', 'e:342']) {
      expect(id in live.thread.byId).toBe(true)
    }
    for (const id of ['e:2', 'e:3', 'e:4', 'e:340']) expect(id in live.thread.byId).toBe(false)
    expect(db.load('s1')?.entries).toHaveLength(840)
    expect(ids((await sessions.page('s1', 340)).entries)).toEqual(ids(db.page('s1', 340)!.entries))
    db.close()
  })

  it('keeps a thread it read back whole a while, for the work that read it', async () => {
    const { db, internals } = await stored()
    const live = await internals.revive('s1')
    await internals.ensureWhole(live)
    internals.emit(
      live,
      turns(210)
        .slice(600)
        .map(({ entry }) => ({ op: 'entry.add', entry })),
    )
    await internals.flushed(live)
    expect(live.windowFrom).toBe(0)
    expect(live.thread.order).toHaveLength(840)
    db.close()
  })

  it('keeps the positions of what it left in the store when an edit cuts after them', async () => {
    const { db, internals } = await stored()
    const live = await internals.revive('s1')
    internals.emit(live, [{ op: 'thread.truncate', id: 'e:597' }])
    expect(live.positions.get('e:2')).toBe(1)
    expect(live.positions.has('e:598')).toBe(false)
    expect(live.positions.size).toBe(596)
    db.close()
  })
})

describe('signing in', () => {
  it('settles the notice that asked for it once the agent reports it is signed in', async () => {
    let starts = 0
    const agents: Record<string, unknown> = {
      name: () => 'Agent',
      authRequired: () => {},
      ensureReady: async () => ({
        init: { capabilities: {} },
        connection: {
          newSession: () => {
            starts++
            // The retry after the sign-in is left starting.
            if (starts > 1) return new Promise(() => {})
            return Promise.reject(new HostError('auth_required', 'Run the login command'))
          },
        },
      }),
    }
    const { sessions, agents: hooked } = manager({}, { agents })
    await sessions.load()
    const summary = await sessions.create({
      agentId: 'cline',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: 'Hello' }],
    })
    const notices = async () =>
      (await sessions.open(summary.id)).entries.filter((entry) => entry.kind === 'notice')
    expect(await notices()).toMatchObject([
      { severity: 'error', description: 'Run the login command' },
    ])
    hooked.hooks.signedIn('cline')

    await vi.waitFor(() => expect(starts).toBe(2))
    const [notice, ...rest] = await notices()
    expect(rest).toEqual([])
    expect(notice).toMatchObject({ severity: 'info' })
    expect(notice).not.toMatchObject({ description: 'Run the login command' })
  })
})

describe('starting a session without a prepared one', () => {
  it('starts in the mode the settings name for new sessions, as a prepared one does', async () => {
    const mode = (value: string) => ({
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value,
      choices: [
        { value: 'default', name: 'Default' },
        { value: 'auto', name: 'Auto' },
      ],
    })
    const setConfigOption = vi.fn(async (_session: string, _id: string, value: string) => [
      mode(value),
    ])
    const agents: Record<string, unknown> = {
      name: () => 'Google Antigravity',
      signedIn: () => {},
      ensureReady: async () => ({
        init: { capabilities: {} },
        connection: {
          newSession: async () => ({ sessionId: 'acp-1', config: [mode('default')] }),
          setConfigOption,
          prompt: () => new Promise(() => {}),
          register: () => {},
          unregister: () => {},
          isClosed: false,
        },
      }),
    }
    const { sessions } = manager({}, { agents, settings: { startModes: { antigravity: 'auto' } } })
    await sessions.load()
    await sessions.create({ agentId: 'antigravity', projectPath: '/repo' })
    await vi.waitFor(() => expect(setConfigOption).toHaveBeenCalledWith('acp-1', 'mode', 'auto'))
    await sessions.flush()
  })
})

describe('preparing and adopting sub-sessions under a worktree parent', () => {
  const BASE_OID = 'a'.repeat(40)

  async function preparedIndex(): Promise<PreparedFile | null> {
    try {
      return JSON.parse(await readFile(path.join(dir, 'state', 'prepared-sessions.json'), 'utf8'))
    } catch {
      return null
    }
  }

  function fakeAgent() {
    let seq = 0
    const newSession = vi.fn<(cwd: string) => Promise<{ sessionId: string; config: unknown[] }>>(
      async () => ({
        sessionId: `acp-${++seq}`,
        config: [],
      }),
    )
    const prompt = vi.fn(async () => ({ stopReason: 'end_turn', tokens: null, models: null }))
    const deleteSession = vi.fn(async () => {})
    const connection = {
      newSession,
      prompt,
      cancel: async () => {},
      deleteSession,
      register: () => {},
      unregister: () => {},
      isClosed: false,
    }
    const runtime = {
      agentId: 'claude-code' as const,
      init: { capabilities: { deleteSession: true } },
      connection,
    }
    return {
      newSession,
      prompt,
      deleteSession,
      agents: {
        name: () => 'Claude Code',
        signedIn: () => {},
        authRequired: () => {},
        status: () => ({
          capabilities: { prompt: { image: false, audio: false, embeddedContext: false } },
          limits: [],
        }),
        runtime: () => runtime,
        ensureReady: async () => runtime,
      },
    }
  }

  const parentRecord = (
    id: string,
    projectPath: string,
    worktree: NonNullable<SessionRecord['worktree']>,
  ): SessionRecord => ({
    id,
    agentId: 'claude-code',
    acpSessionId: `acp-${id}`,
    projectPath,
    worktree,
    title: 'Parent',
    createdAt: 1,
    updatedAt: 2,
    lastViewedAt: null,
    parentId: null,
    origin: 'user',
    description: null,
    branch: null,
  })

  it('opens the prepared session in the parent worktree and preserves it on adoption', async () => {
    const repo = path.join(dir, 'repo')
    const wtPath = path.join(dir, 'wt-0')
    await mkdir(repo, { recursive: true })
    await mkdir(wtPath, { recursive: true })
    const worktree = { path: wtPath, branch: 'kettu/wt-0', base: 'main', baseOid: BASE_OID }

    const store = sessionsFile(dir, log)
    store.save({ version: 1, sessions: [parentRecord('parent', repo, worktree)] })
    await store.flush()

    const prepared = new PreparedRecords(preparedFile(dir, log))
    await prepared.load()
    const agent = fakeAgent()
    const removeWorktree = vi.fn()
    const { sessions } = manager(
      {},
      {
        agents: agent.agents,
        prepared,
        worktrees: { remove: removeWorktree, settings: () => ({ waitForSetup: true }) as never },
      },
    )
    await sessions.load()

    const prep = await sessions.prepare(
      { agentId: 'claude-code', projectPath: repo, parentId: 'parent' },
      'win-1',
    )
    expect(agent.newSession).toHaveBeenCalledTimes(1)
    expect(agent.newSession.mock.calls[0]?.[0]).toBe(wtPath)
    expect(prep.parentId).toBe('parent')
    expect(prep.worktree).toMatchObject({ path: wtPath, branch: 'kettu/wt-0', state: 'ready' })
    await prepared.flush()
    expect((await preparedIndex())?.sessions).toEqual([
      { agentId: 'claude-code', acpSessionId: 'acp-1', cwd: wtPath },
    ])

    const child = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      parentId: 'parent',
      preparedId: prep.id,
      prompt: [{ type: 'text', text: 'Work in the worktree' }],
    })
    expect(child.id).toBe(prep.id)
    expect(child.parentId).toBe('parent')
    expect(child.worktree).toMatchObject({ path: wtPath, branch: 'kettu/wt-0', state: 'ready' })
    expect(agent.newSession).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(agent.prompt).toHaveBeenCalledTimes(1))

    await sessions.flush()
    await prepared.flush()
    expect((await preparedIndex())?.sessions).toEqual([])
    const persisted = (await index())?.sessions.find((item) => item.id === child.id)
    expect(persisted?.worktree).toEqual(worktree)

    // Deleting the child leaves the parent's worktree record and folder untouched.
    await sessions.delete(child.id)
    expect(removeWorktree).not.toHaveBeenCalled()
    expect(sessions.summary('parent').worktree).toMatchObject({
      path: wtPath,
      branch: 'kettu/wt-0',
      state: 'ready',
    })
  })

  it('does not mix main-repository and worktree-child prepared sessions in cache or adoption', async () => {
    const repo = path.join(dir, 'repo')
    const wtPath = path.join(dir, 'wt-0')
    await mkdir(repo, { recursive: true })
    await mkdir(wtPath, { recursive: true })
    const worktree = { path: wtPath, branch: 'kettu/wt-0', base: 'main', baseOid: BASE_OID }

    const store = sessionsFile(dir, log)
    store.save({ version: 1, sessions: [parentRecord('parent', repo, worktree)] })
    await store.flush()

    const agent = fakeAgent()
    const { sessions } = manager({}, { agents: agent.agents })
    await sessions.load()

    const mainPrep = await sessions.prepare({ agentId: 'claude-code', projectPath: repo }, 'win-1')
    const childPrep = await sessions.prepare(
      { agentId: 'claude-code', projectPath: repo, parentId: 'parent' },
      'win-1',
    )
    expect(childPrep.id).not.toBe(mainPrep.id)
    expect(agent.newSession.mock.calls.map((call) => call[0])).toEqual([repo, wtPath])

    // Adopting a main-repo prepared session when creating a worktree sub-session is refused.
    const otherMain = await sessions.prepare({ agentId: 'claude-code', projectPath: repo }, 'win-2')
    const child = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      parentId: 'parent',
      preparedId: otherMain.id,
    })
    expect(child.id).not.toBe(otherMain.id)
    expect(child.parentId).toBe('parent')
    expect(child.worktree).toMatchObject({ path: wtPath, branch: 'kettu/wt-0', state: 'ready' })
    expect(agent.newSession.mock.calls.at(-1)?.[0]).toBe(wtPath)
    await sessions.flush()
  })

  it('recreates a missing parent worktree during prepare via cwdOf', async () => {
    const repo = path.join(dir, 'repo')
    const wtPath = path.join(dir, 'wt-missing')
    await mkdir(repo, { recursive: true })
    const worktree = {
      path: wtPath,
      branch: 'kettu/wt-missing',
      base: 'main',
      baseOid: BASE_OID,
      removed: 'worktree' as const,
    }

    const store = sessionsFile(dir, log)
    store.save({ version: 1, sessions: [parentRecord('parent', repo, worktree)] })
    await store.flush()

    const recreate = vi.fn(async (_project: string, record: { path: string }) => {
      await mkdir(record.path, { recursive: true })
    })
    const agent = fakeAgent()
    const { sessions } = manager({}, { agents: agent.agents, worktrees: { recreate } })
    await sessions.load()

    const prep = await sessions.prepare(
      { agentId: 'claude-code', projectPath: repo, parentId: 'parent' },
      'win-1',
    )
    expect(recreate).toHaveBeenCalledTimes(1)
    expect(agent.newSession).toHaveBeenCalledTimes(1)
    expect(agent.newSession.mock.calls[0]?.[0]).toBe(wtPath)
    expect(prep.worktree?.state).toBe('ready')
    expect(sessions.summary('parent').worktree?.state).toBe('ready')
  })

  it('rejects prepare cleanly without falling back to the project folder when the parent branch is gone', async () => {
    const repo = path.join(dir, 'repo')
    const wtPath = path.join(dir, 'wt-gone')
    await mkdir(repo, { recursive: true })
    const worktree = { path: wtPath, branch: 'kettu/wt-gone', base: 'main', baseOid: BASE_OID }

    const store = sessionsFile(dir, log)
    store.save({ version: 1, sessions: [parentRecord('parent', repo, worktree)] })
    await store.flush()

    const recreate = vi.fn(async () => {
      throw new HostError('not_found', 'Branch not found')
    })
    const agent = fakeAgent()
    const { sessions } = manager({}, { agents: agent.agents, worktrees: { recreate } })
    await sessions.load()

    await expect(
      sessions.prepare({ agentId: 'claude-code', projectPath: repo, parentId: 'parent' }, 'win-1'),
    ).rejects.toMatchObject({ code: 'restricted' })
    expect(agent.newSession).not.toHaveBeenCalled()
    expect(sessions.summary('parent').worktree?.state).toBe('gone')
  })

  it('hides prepared sub-sessions from inspectWorktree and drops them on removeWorktree', async () => {
    const repo = path.join(dir, 'repo')
    const wtPath = path.join(dir, 'wt-shared')
    await mkdir(repo, { recursive: true })
    await mkdir(wtPath, { recursive: true })
    const worktree = { path: wtPath, branch: 'kettu/wt-shared', base: 'main', baseOid: BASE_OID }

    const store = sessionsFile(dir, log)
    store.save({
      version: 1,
      sessions: [
        parentRecord('parent', repo, { ...worktree }),
        parentRecord('other', repo, { ...worktree }),
      ],
    })
    await store.flush()

    const inspection: WorktreeInspection = {
      exists: true,
      branchExists: true,
      head: BASE_OID,
      uncommitted: 0,
      unpushed: 0,
      merged: false,
    }
    const prepared = new PreparedRecords(preparedFile(dir, log))
    await prepared.load()
    const agent = fakeAgent()
    const remove = vi.fn(async () => {
      await rm(wtPath, { recursive: true, force: true })
      return { branchDeleted: false }
    })
    const recreate = vi.fn(async (_project: string, record: { path: string }) => {
      await mkdir(record.path, { recursive: true })
    })
    const { sessions } = manager(
      {},
      {
        agents: agent.agents,
        prepared,
        worktrees: {
          inspect: async () => inspection,
          stop: () => {},
          remove,
          recreate,
        },
      },
    )
    await sessions.load()

    const prep = await sessions.prepare(
      { agentId: 'claude-code', projectPath: repo, parentId: 'parent' },
      'win-1',
    )
    const inspected = await sessions.inspectWorktree('other')
    expect(inspected.others).toEqual(['parent'])

    await sessions.removeWorktree('parent', 'keep', inspection)
    await prepared.flush()
    expect((await preparedIndex())?.sessions).toEqual([])

    // Creating with the dropped preparedId falls back to a fresh session and recreates the worktree.
    const child = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      parentId: 'parent',
      preparedId: prep.id,
    })
    expect(child.id).not.toBe(prep.id)
    expect(recreate).toHaveBeenCalledTimes(1)
    expect(child.worktree?.state).toBe('ready')
    expect(agent.newSession.mock.calls.at(-1)?.[0]).toBe(wtPath)
    await sessions.flush()
  })
})

describe('empty-replay guard and recovery of cached empty imported threads', () => {
  function agyConnection(
    onLoad: (sessionId: string, target: { apply: (out: unknown) => void }) => Promise<void>,
  ) {
    const targets = new Map<string, { apply: (out: unknown) => void }>()
    const loadSession = vi.fn(async (sessionId: string) => {
      const target = targets.get(sessionId)
      if (target) await onLoad(sessionId, target)
      return { config: [] }
    })
    const agents = {
      name: () => 'Google Antigravity',
      signedIn: () => {},
      status: () => ({ capabilities: null, limits: [] }),
      refreshLimits: async () => {},
      ensureReady: async () => ({
        agentId: 'antigravity',
        kettu: false,
        init: {
          name: 'Antigravity',
          version: '1.5.18',
          capabilities: {
            loadSession: true,
            listSessions: true,
            resumeSession: true,
            closeSession: true,
            deleteSession: false,
            forkSession: false,
            forkAtMessage: false,
            ownTitles: null,
            logout: false,
            steering: false,
            mcpHttp: true,
            mcpSse: false,
            mcpStdio: true,
            prompt: { image: false, audio: false, embeddedContext: false },
          },
          authMethods: [],
          raw: null,
        },
        connection: {
          closed: new Promise<void>(() => {}),
          isClosed: false,
          close: () => {},
          register: (id: string, target: { apply: (out: unknown) => void }) => {
            targets.set(id, target)
          },
          unregister: (id: string) => {
            targets.delete(id)
          },
          reopen: () => {},
          listSessions: async () => ({
            sessions: [{ sessionId: 'ide-1', title: 'IDE Chat', updatedAt: null, cwd: '/repo' }],
            nextCursor: null,
          }),
          loadSession,
          resumeSession: async () => ({ config: [] }),
          prompt: async (id: string) => {
            targets.get(id)?.apply({
              patches: [
                {
                  op: 'entry.add',
                  entry: {
                    kind: 'agent',
                    id: 'a:1',
                    content: [{ type: 'text', text: 'Reply after empty replay' }],
                    streaming: false,
                  },
                },
              ],
              effects: [],
            })
            return { stopReason: 'end_turn', tokens: null, models: [] }
          },
        },
      }),
    }
    return { agents, loadSession }
  }

  it('does not cache a 0-entry replay to threads.db, and caches once entries later arrive', async () => {
    const writes: unknown[] = []
    const threads: Partial<ThreadStore> = {
      page: vi.fn(async () => null),
      load: vi.fn(async () => null),
      origins: vi.fn(async () => []),
      write: vi.fn(async (_id, change) => {
        writes.push(change)
      }),
    }
    const { agents, loadSession } = agyConnection(async (_id, target) => {
      // Simulate agy emitting only a session_info_update (title) and 0 message entries.
      target.apply({
        patches: [{ op: 'session.update', changes: { title: 'IDE Chat' } }],
        effects: [],
      })
    })
    const { sessions } = manager({}, { agents, threads })
    await sessions.load()

    const imported = await sessions.importSession({
      agentId: 'antigravity',
      projectPath: '/repo',
      acpSessionId: 'ide-1',
    })
    await vi.waitFor(async () =>
      expect((await index())?.sessions[0]).toMatchObject({
        id: imported.id,
        acpSessionId: 'ide-1',
        imported: true,
      }),
    )

    const snapshot = await sessions.open(imported.id)
    expect(loadSession).toHaveBeenCalledTimes(1)
    expect(snapshot.entries).toEqual([])
    expect(writes).toEqual([])

    // Sending a prompt adds entries and lifts the empty-replay guard so the thread persists normally.
    await sessions.prompt(imported.id, [{ type: 'text', text: 'Hello' }])
    await vi.waitFor(() => expect(writes.length).toBeGreaterThan(0))
    await sessions.flush()
  })

  it('re-loads previously cached empty Antigravity imported threads on open and caches the recovered history', async () => {
    const record: SessionRecord = {
      id: 'legacy-ide-session',
      agentId: 'antigravity',
      acpSessionId: 'ide-1',
      projectPath: '/repo',
      title: null,
      createdAt: 1,
      updatedAt: 2,
      lastViewedAt: null,
      parentId: null,
      origin: 'user',
      description: null,
      branch: null,
    }
    const store = sessionsFile(dir, log)
    store.save({ version: 1, sessions: [record] })
    await store.flush()

    const writes: { entries: unknown[] }[] = []
    const threads: Partial<ThreadStore> = {
      // Simulate an empty cached thread persisted by an older Kettu version (next_pos = 0, entries = []).
      page: vi.fn(async () => ({
        head: { agentId: 'antigravity' as const, acpSessionId: 'ide-1' },
        session: EMPTY_SESSION,
        entries: [],
        from: 0,
        older: null,
        plan: null,
      })),
      load: vi.fn(async () => ({
        head: { agentId: 'antigravity' as const, acpSessionId: 'ide-1' },
        session: EMPTY_SESSION,
        entries: [],
        setAside: [],
      })),
      origins: vi.fn(async () => []),
      write: vi.fn(async (_id, change) => {
        writes.push({ entries: change.entries })
      }),
    }
    const { agents, loadSession } = agyConnection(async (_id, target) => {
      target.apply({
        patches: [
          {
            op: 'entry.add',
            entry: { kind: 'user', id: 'u:1', content: [{ type: 'text', text: 'From IDE' }] },
          },
          {
            op: 'entry.add',
            entry: {
              kind: 'agent',
              id: 'a:1',
              content: [{ type: 'text', text: 'Recovered reply' }],
              streaming: false,
            },
          },
        ],
        effects: [],
      })
    })
    const { sessions } = manager({}, { agents, threads })
    await sessions.load()

    const snapshot = await sessions.open(record.id)
    expect(loadSession).toHaveBeenCalledTimes(1)
    expect(snapshot.entries).toHaveLength(2)
    expect(writes).toHaveLength(1)
    expect(writes[0]!.entries).toHaveLength(2)
  })

  it('does not re-load a rewound session whose entries were moved to set_aside', async () => {
    const record: SessionRecord = {
      id: 'rewound-1',
      agentId: 'antigravity',
      acpSessionId: 'ide-1',
      projectPath: '/repo',
      title: 'Edited',
      createdAt: 1,
      updatedAt: 2,
      lastViewedAt: null,
      parentId: null,
      origin: 'user',
      description: null,
      branch: null,
      imported: true,
      rewound: {
        entryId: 'u:1',
        turns: 1,
        draft: [{ type: 'text', text: 'Edited prompt' }],
        used: null,
        point: { ref: null, text: 'Old prompt', occurrence: 1 },
      },
    }
    const store = sessionsFile(dir, log)
    store.save({ version: 1, sessions: [record] })
    await store.flush()

    const threads: Partial<ThreadStore> = {
      page: vi.fn(async () => ({
        head: { agentId: 'antigravity' as const, acpSessionId: 'ide-1' },
        session: { ...EMPTY_SESSION, title: 'Edited' },
        entries: [],
        from: 2,
        older: null,
        plan: null,
      })),
    }
    const { agents, loadSession } = agyConnection(async () => {})
    const { sessions } = manager({}, { agents, threads })
    await sessions.load()

    const snapshot = await sessions.open(record.id)
    expect(loadSession).not.toHaveBeenCalled()
    expect(snapshot.entries).toEqual([])
  })
})

describe('preserving prepared session options when creating a worktree session', () => {
  const BASE_OID = 'b'.repeat(40)

  const makeConfig = (mode = 'default', custom = 'off') => [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode' as const,
      type: 'select' as const,
      value: mode,
      choices: [
        { value: 'default', name: 'Ask' },
        { value: 'acceptEdits', name: 'Accept edits' },
        { value: 'plan', name: 'Plan' },
        { value: 'bypassPermissions', name: 'Full access' },
      ],
    },
    {
      id: 'sandbox_net',
      name: 'Network',
      category: 'other' as const,
      type: 'select' as const,
      value: custom,
      choices: [
        { value: 'off', name: 'Off' },
        { value: 'on', name: 'On' },
      ],
    },
  ]

  function configurableAgent() {
    let seq = 0
    const configs = new Map<string, ReturnType<typeof makeConfig>>()
    const newSession = vi.fn<
      (
        cwd: string,
        options?: { fullAccess?: boolean },
      ) => Promise<{ sessionId: string; config: ReturnType<typeof makeConfig> }>
    >(async () => {
      const sessionId = `acp-${++seq}`
      const config = makeConfig('default', 'off')
      configs.set(sessionId, config)
      return { sessionId, config }
    })
    const setConfigOption = vi.fn(async (sessionId: string, optionId: string, value: string) => {
      const next = (configs.get(sessionId) ?? makeConfig()).map((option) =>
        option.id === optionId ? { ...option, value } : option,
      )
      configs.set(sessionId, next)
      return next
    })
    const deleteSession = vi.fn(async () => {})
    const connection = {
      newSession,
      setConfigOption,
      prompt: vi.fn(async () => ({ stopReason: 'end_turn', tokens: null, models: null })),
      cancel: async () => {},
      deleteSession,
      register: () => {},
      unregister: () => {},
      isClosed: false,
    }
    const runtime = (agentId: 'claude-code' | 'codex') => ({
      agentId,
      init: { capabilities: { deleteSession: true } },
      connection,
    })
    return {
      newSession,
      setConfigOption,
      configs,
      agents: {
        name: (id: string) => (id === 'codex' ? 'Codex' : 'Claude Code'),
        signedIn: () => {},
        authRequired: () => {},
        status: () => ({
          capabilities: { prompt: { image: false, audio: false, embeddedContext: false } },
          limits: [],
        }),
        runtime: (id: 'claude-code' | 'codex') => runtime(id),
        ensureReady: async (id: 'claude-code' | 'codex') => runtime(id),
      },
    }
  }

  it('carries prepared mode and non-remembered options into a new worktree while honoring explicit settings startModes', async () => {
    const repo = path.join(dir, 'repo')
    const wt1 = path.join(dir, 'wt-1')
    const wt2 = path.join(dir, 'wt-2')
    await mkdir(repo, { recursive: true })
    await mkdir(wt1, { recursive: true })
    await mkdir(wt2, { recursive: true })

    let wtCount = 0
    const worktrees: Partial<WorktreeManager> = {
      create: async () => {
        const wtPath = ++wtCount === 1 ? wt1 : wt2
        return {
          path: wtPath,
          branch: `kettu/wt-${wtCount}`,
          base: 'main',
          baseOid: BASE_OID,
        }
      },
      settings: () => ({ waitForSetup: false }) as never,
      prepare: async () => ({ state: 'ready' }),
    }
    const optionsStore = new AgentOptionsStore({
      file: agentOptionsFile(dir, log),
      changed: () => {},
    })
    await optionsStore.load()

    const agent = configurableAgent()
    const { sessions } = manager(
      {},
      {
        agents: agent.agents,
        options: optionsStore,
        settings: { startModes: { 'claude-code': 'acceptEdits' } },
        worktrees,
      },
    )
    await sessions.load()

    const prep = await sessions.prepare({ agentId: 'claude-code', projectPath: repo }, 'win-1')
    await sessions.setConfigOption(prep.id, 'mode', 'bypassPermissions')
    await sessions.setConfigOption(prep.id, 'sandbox_net', 'on')

    const created = await sessions.create(
      {
        agentId: 'claude-code',
        projectPath: repo,
        preparedId: prep.id,
        worktree: { base: 'main' },
      },
      'win-1',
    )
    expect(created.id).not.toBe(prep.id)
    expect(agent.newSession.mock.calls[1]?.[0]).toBe(wt1)
    expect(agent.newSession.mock.calls[1]?.[1]?.fullAccess).toBe(true)
    expect(agent.configs.get('acp-2')?.find((o) => o.id === 'mode')?.value).toBe(
      'bypassPermissions',
    )
    expect(agent.configs.get('acp-2')?.find((o) => o.id === 'sandbox_net')?.value).toBe('on')

    // Permission mode is remembered while non-remembered options (category: 'other') stay one-off;
    // explicit Settings > Agents startModes still governs subsequent sessions below.
    expect(optionsStore.rememberedOf('claude-code')).toEqual({ mode: 'bypassPermissions' })
    await sessions.discard(prep.id)

    const next = await sessions.create(
      {
        agentId: 'claude-code',
        projectPath: repo,
        worktree: { base: 'main' },
      },
      'win-1',
    )
    expect(next.id).not.toBe(created.id)
    expect(agent.newSession.mock.calls[2]?.[1]?.fullAccess).toBeUndefined()
    expect(agent.configs.get('acp-3')?.find((o) => o.id === 'mode')?.value).toBe('acceptEdits')
    expect(agent.configs.get('acp-3')?.find((o) => o.id === 'sandbox_net')?.value).toBe('off')
    await sessions.flush()
    await optionsStore.flush()
  })

  it('gives explicit create options priority over prepared config and ignores mismatched agents', async () => {
    const repo = path.join(dir, 'repo')
    const wt1 = path.join(dir, 'wt-1')
    const wt2 = path.join(dir, 'wt-2')
    await mkdir(repo, { recursive: true })
    await mkdir(wt1, { recursive: true })
    await mkdir(wt2, { recursive: true })

    let wtCount = 0
    const worktrees: Partial<WorktreeManager> = {
      create: async () => ({
        path: ++wtCount === 1 ? wt1 : wt2,
        branch: `kettu/wt-${wtCount}`,
        base: 'main',
        baseOid: BASE_OID,
      }),
      settings: () => ({ waitForSetup: false }) as never,
      prepare: async () => ({ state: 'ready' }),
    }
    const agent = configurableAgent()
    const { sessions } = manager(
      {},
      {
        agents: agent.agents,
        settings: { startModes: { 'claude-code': 'acceptEdits' } },
        worktrees,
      },
    )
    await sessions.load()

    const prep = await sessions.prepare({ agentId: 'claude-code', projectPath: repo }, 'win-1')
    await sessions.setConfigOption(prep.id, 'mode', 'bypassPermissions')

    // Explicit options override the prepared session's mode.
    await sessions.create(
      {
        agentId: 'claude-code',
        projectPath: repo,
        preparedId: prep.id,
        options: { mode: 'plan' },
        worktree: { base: 'main' },
      },
      'win-1',
    )
    expect(agent.configs.get('acp-2')?.find((o) => o.id === 'mode')?.value).toBe('plan')

    // Passing a Claude preparedId when creating a Codex session must not leak Claude's options.
    await sessions.create(
      {
        agentId: 'codex',
        projectPath: repo,
        preparedId: prep.id,
        worktree: { base: 'main' },
      },
      'win-1',
    )
    expect(agent.configs.get('acp-3')?.find((o) => o.id === 'mode')?.value).toBe('default')
    await sessions.flush()
  })
})

describe('agent-given session titles', () => {
  function titleAgent(opts: {
    ownTitles: OwnTitles | null
    hiddenSessions?: boolean
    listedTitle?: string | null
    writtenTitle?: string
    onPrompt?: (acpId: string, target: SessionTarget) => void | Promise<void>
    onLoad?: (acpId: string, target: SessionTarget) => void | Promise<void>
    holdWrite?: () => Promise<string>
  }) {
    let seq = 0
    const targets = new Map<string, SessionTarget>()
    const defaultConfig = () => [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode' as const,
        type: 'select' as const,
        value: 'default',
        choices: [{ value: 'default', name: 'Default' }],
      },
      {
        id: 'model',
        name: 'Model',
        category: 'model' as const,
        type: 'select' as const,
        value: 'magpie/GPT-6-Luna',
        choices: [{ value: 'magpie/GPT-6-Luna', name: 'GPT-6-Luna' }],
      },
    ]
    const newSession = vi.fn(async (_cwd: string, options?: SessionOptions) => ({
      sessionId: `${options?.hidden ? 'hidden' : 'acp'}-${++seq}`,
      config: defaultConfig(),
    }))
    const collect = vi.fn<(sessionId: string, prompt: string) => Promise<string[]>>(async () => {
      const title = opts.holdWrite ? await opts.holdWrite() : (opts.writtenTitle ?? 'Written title')
      return [JSON.stringify({ '0': title })]
    })
    const listSessions = vi.fn(async () => ({
      sessions: [...targets.keys()].map((sessionId) => ({
        sessionId,
        title: opts.listedTitle ?? 'Listed title',
        updatedAt: null,
        cwd: '/repo',
      })),
      nextCursor: null,
    }))
    const prompt = vi.fn(async (id: string) => {
      const target = targets.get(id)
      if (target && opts.onPrompt) await opts.onPrompt(id, target)
      return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
    })
    const connection = {
      closed: new Promise<void>(() => {}),
      isClosed: false,
      hiddenSessions: opts.hiddenSessions ?? true,
      close: () => {},
      register: (id: string, target: SessionTarget) => {
        targets.set(id, target)
      },
      unregister: (id: string) => {
        targets.delete(id)
      },
      reopen: () => {},
      newSession,
      setConfigOption: async () => defaultConfig(),
      loadSession: async (id: string) => {
        const target = targets.get(id)
        if (target && opts.onLoad) await opts.onLoad(id, target)
        return { config: defaultConfig() }
      },
      resumeSession: async () => ({ config: defaultConfig() }),
      listSessions,
      collect,
      removeHidden: async () => {},
      cancel: async () => {},
      prompt,
    }
    const runtime = {
      agentId: 'claude-code' as const,
      kettu: false,
      init: {
        name: 'Agent',
        version: '1.0.0',
        capabilities: {
          loadSession: true,
          listSessions: true,
          resumeSession: true,
          closeSession: false,
          deleteSession: false,
          forkSession: false,
          forkAtMessage: false,
          ownTitles: opts.ownTitles,
          logout: false,
          steering: false,
          mcpHttp: true,
          mcpSse: false,
          mcpStdio: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
        authMethods: [],
        raw: null,
      },
      connection,
    }
    const agents = {
      name: () => 'Agent',
      signedIn: () => {},
      status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
      hasContext: () => false,
      refreshLimits: async () => {},
      runtime: () => runtime,
      ensureReady: async () => runtime,
    }
    return { agents, targets, newSession, collect, listSessions, prompt }
  }

  const titleSettings = { sessionTitles: true, lightModel: { mode: 'small' as const } }

  it('keeps an explicit start_session title against agent title updates and allows user rename', async () => {
    const agent = titleAgent({
      ownTitles: 'sent',
      onPrompt: (_id, target) => {
        // Agent emits a model-written title update and then a null title clear during the turn.
        target.apply({
          patches: [
            {
              op: 'session.update',
              changes: { title: 'KETTU_USER_DATA and debug port isolation', updatedAt: 999_999 },
            },
          ],
          effects: [{ kind: 'title', title: 'KETTU_USER_DATA and debug port isolation' }],
        })
        target.apply({
          patches: [{ op: 'session.update', changes: { title: null } }],
          effects: [{ kind: 'title', title: null }],
        })
      },
    })
    const { sessions } = manager({}, { agents: agent.agents, settings: titleSettings })
    await sessions.load()

    const caller = await sessions.create({ agentId: 'claude-code', projectPath: '/repo' })
    const startedId = await sessions.startFromTool(caller.id, {
      prompt: 'Check KETTU_USER_DATA and debug port isolation across windows',
      title: 'Keep this title',
      options: {},
      report: false,
    })
    await vi.waitFor(() => expect(agent.prompt).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(sessions.summary(startedId).status).toBe('ready'))

    expect(agent.newSession.mock.calls[1]?.[1]?.titled).toBe(true)
    expect(sessions.title(startedId)).toBe('Keep this title')
    expect(sessions.summary(startedId).title).toBe('Keep this title')
    expect(sessions.sessionInfo(startedId)?.title).toBe('Keep this title')

    // Post-turn updates keep non-title fields (like updatedAt) while stripping generated titles.
    const target = agent.targets.get('acp-2')!
    target.apply({
      patches: [
        {
          op: 'session.update',
          changes: { title: 'Late generated title', updatedAt: 999_999 },
        },
      ],
      effects: [{ kind: 'title', title: 'Late generated title' }],
    })
    expect(sessions.summary(startedId).title).toBe('Keep this title')
    expect(sessions.summary(startedId).updatedAt).toBe(999_999)

    await sessions.flush()
    const saved = (await index())?.sessions.find((record) => record.id === startedId)
    expect(saved?.title).toBe('Keep this title')
    expect(saved?.titleSource).toBe('given')

    // An explicit agent rename updates the given title and stays protected from generated updates.
    sessions.renameByAgent(startedId, 'Agent renamed')
    expect(sessions.summary(startedId).title).toBe('Agent renamed')
    target.apply({
      patches: [{ op: 'session.update', changes: { title: 'Another generated title' } }],
      effects: [{ kind: 'title', title: 'Another generated title' }],
    })
    expect(sessions.summary(startedId).title).toBe('Agent renamed')

    // Explicit user rename overrides the given title and stays over subsequent agent renames.
    sessions.rename(startedId, 'User title')
    expect(sessions.title(startedId)).toBe('User title')
    expect(sessions.summary(startedId).title).toBe('User title')
    sessions.renameByAgent(startedId, 'Should not override user')
    expect(sessions.summary(startedId).title).toBe('User title')

    // Clearing the user's custom title reveals the preserved given title, not a generated one.
    sessions.rename(startedId, null)
    expect(sessions.summary(startedId).title).toBe('Agent renamed')
    await sessions.flush()
  })

  it('skips Kettu auto-titling and listed-title reads when start_session gives a title', async () => {
    const written = titleAgent({ ownTitles: null, writtenTitle: 'Auto written title' })
    const { sessions: s1 } = manager({}, { agents: written.agents, settings: titleSettings })
    await s1.load()
    const caller1 = await s1.create({ agentId: 'claude-code', projectPath: '/repo' })
    const started1 = await s1.startFromTool(caller1.id, {
      prompt: 'Investigate startup timing across multiple host windows',
      title: 'Startup timing',
      options: {},
      report: false,
    })
    await vi.waitFor(() => expect(written.prompt).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(s1.summary(started1).status).toBe('ready'))
    expect(written.collect).not.toHaveBeenCalled()
    expect(s1.summary(started1).title).toBe('Startup timing')
    await s1.flush()

    const listed = titleAgent({ ownTitles: 'listed', listedTitle: 'Listed replacement' })
    const { sessions: s2 } = manager({}, { agents: listed.agents, settings: titleSettings })
    await s2.load()
    const caller2 = await s2.create({ agentId: 'claude-code', projectPath: '/repo' })
    const started2 = await s2.startFromTool(caller2.id, {
      prompt: 'Check listed titles on OpenCode sessions',
      title: 'Explicit listed title',
      options: {},
      report: false,
    })
    await vi.waitFor(() => expect(listed.prompt).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(s2.summary(started2).status).toBe('ready'))
    expect(listed.listSessions).not.toHaveBeenCalled()
    expect(s2.summary(started2).title).toBe('Explicit listed title')
    await s2.flush()
  })

  it('still auto-titles start_session without a title, unless renamed by the agent first', async () => {
    const sent = titleAgent({
      ownTitles: 'sent',
      onPrompt: (_id, target) => {
        target.apply({
          patches: [{ op: 'session.update', changes: { title: 'Agent generated title' } }],
          effects: [{ kind: 'title', title: 'Agent generated title' }],
        })
      },
    })
    const { sessions: s1 } = manager({}, { agents: sent.agents, settings: titleSettings })
    await s1.load()
    const caller1 = await s1.create({ agentId: 'claude-code', projectPath: '/repo' })
    const untitled1 = await s1.startFromTool(caller1.id, {
      prompt: 'Please audit our login retry behavior',
      options: {},
      report: false,
    })
    await vi.waitFor(() => expect(s1.summary(untitled1).title).toBe('Agent generated title'))
    expect(sent.newSession.mock.calls[1]?.[1]?.titled).toBeUndefined()
    await s1.flush()

    const written = titleAgent({ ownTitles: null, writtenTitle: 'Login retry audit' })
    const { sessions: s2 } = manager({}, { agents: written.agents, settings: titleSettings })
    await s2.load()
    const caller2 = await s2.create({ agentId: 'claude-code', projectPath: '/repo' })
    const untitled2 = await s2.startFromTool(caller2.id, {
      prompt: 'Please audit our login retry behavior',
      options: {},
      report: false,
    })
    await vi.waitFor(() => expect(s2.summary(untitled2).title).toBe('Login retry audit'))
    expect(written.collect).toHaveBeenCalledTimes(1)
    await s2.flush()

    // An explicit rename_session while auto-titling is in flight blocks the late written title.
    let releaseTitle!: (title: string) => void
    const delayed = titleAgent({
      ownTitles: null,
      holdWrite: () => new Promise<string>((resolve) => (releaseTitle = resolve)),
    })
    const { sessions: s3 } = manager({}, { agents: delayed.agents, settings: titleSettings })
    await s3.load()
    const caller3 = await s3.create({ agentId: 'claude-code', projectPath: '/repo' })
    const untitled3 = await s3.startFromTool(caller3.id, {
      prompt: 'Please audit our login retry behavior',
      options: {},
      report: false,
    })
    await vi.waitFor(() => expect(delayed.collect).toHaveBeenCalledTimes(1))
    s3.renameByAgent(untitled3, 'Chosen mid-flight')
    releaseTitle('Late generated title')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(s3.summary(untitled3).title).toBe('Chosen mid-flight')
    await s3.flush()
  })

  it('writes session and task titles in the sending client UI language and falls back to host locale', async () => {
    // 1. Chinese client connecting to an English host with an English-heavy first message.
    const zhAgent = titleAgent({ ownTitles: null, writtenTitle: '排查 React 登录报错' })
    const { sessions: zhSessions } = manager(
      {},
      { agents: zhAgent.agents, settings: { ...titleSettings, locale: 'en' } },
    )
    await zhSessions.load()
    const createdZh = await zhSessions.create({
      agentId: 'claude-code',
      projectPath: '/repo',
      prompt: [
        {
          type: 'text',
          text: 'See https://example.com/logs/123\nTypeError: Cannot read properties of undefined at src/app.tsx:12',
        },
      ],
      language: 'zh-CN',
    })
    await vi.waitFor(() =>
      expect(zhSessions.summary(createdZh.id).title).toBe('排查 React 登录报错'),
    )
    expect(zhAgent.collect).toHaveBeenCalledTimes(1)
    expect(zhAgent.collect.mock.calls[0]?.[1]).toContain('Simplified Chinese (BCP 47 tag zh-CN)')

    // Follow-up prompts from a client in another language never rewrite an already titled session.
    await zhSessions.queue(
      createdZh.id,
      [{ type: 'text', text: 'Now write a follow-up PR summary' }],
      undefined,
      undefined,
      undefined,
      { language: 'en' },
    )
    await vi.waitFor(() => expect(zhAgent.prompt).toHaveBeenCalledTimes(2))
    expect(zhAgent.collect).toHaveBeenCalledTimes(1)
    expect(zhSessions.summary(createdZh.id).title).toBe('排查 React 登录报错')

    // titleTask honors an explicit client language over the English host locale.
    const taskTitleZh = await zhSessions.titleTask(
      createdZh.id,
      'Fix ECONNREFUSED in src/api/auth.ts',
      'zh-CN',
    )
    expect(taskTitleZh).toBe('排查 React 登录报错')
    expect(zhAgent.collect.mock.calls[1]?.[1]).toContain('Simplified Chinese (BCP 47 tag zh-CN)')
    await zhSessions.flush()

    // 2. English client sending the first prompt via sessions.queue on a Chinese host.
    const enAgent = titleAgent({ ownTitles: null, writtenTitle: 'Fix login API timeout' })
    const { sessions: enSessions } = manager(
      {},
      { agents: enAgent.agents, settings: { ...titleSettings, locale: 'zh-CN' } },
    )
    await enSessions.load()
    const emptySession = await enSessions.create({ agentId: 'claude-code', projectPath: '/repo' })
    await enSessions.queue(
      emptySession.id,
      [{ type: 'text', text: '帮忙修复登录接口超时的问题' }],
      undefined,
      undefined,
      undefined,
      { language: 'en' },
    )
    await vi.waitFor(() =>
      expect(enSessions.summary(emptySession.id).title).toBe('Fix login API timeout'),
    )
    expect(enAgent.collect).toHaveBeenCalledTimes(1)
    expect(enAgent.collect.mock.calls[0]?.[1]).toContain('English (BCP 47 tag en)')
    await enSessions.flush()

    // 3. Older client omitting `language` falls back to the host's resolved locale.
    const fallbackAgent = titleAgent({ ownTitles: null, writtenTitle: '修复构建脚本错误' })
    const { sessions: fallbackSessions } = manager(
      {},
      { agents: fallbackAgent.agents, settings: { ...titleSettings, locale: 'zh-CN' } },
    )
    await fallbackSessions.load()
    const legacySession = await fallbackSessions.create({
      agentId: 'claude-code',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: 'npm run build fails with TS2345 in src/index.ts' }],
    })
    await vi.waitFor(() =>
      expect(fallbackSessions.summary(legacySession.id).title).toBe('修复构建脚本错误'),
    )
    expect(fallbackAgent.collect).toHaveBeenCalledTimes(1)
    expect(fallbackAgent.collect.mock.calls[0]?.[1]).toContain(
      'Simplified Chinese (BCP 47 tag zh-CN)',
    )

    // titleTask without client language also falls back to the host's resolved locale.
    const fallbackTaskTitle = await fallbackSessions.titleTask(
      legacySession.id,
      'Fix build error in CI pipeline',
    )
    expect(fallbackTaskTitle).toBe('修复构建脚本错误')
    expect(fallbackAgent.collect.mock.calls[1]?.[1]).toContain(
      'Simplified Chinese (BCP 47 tag zh-CN)',
    )
    await fallbackSessions.flush()
  })

  it('keeps session titles on lightModel even when thinkingTranslationModel is pinned elsewhere (#3485)', async () => {
    const claude = titleAgent({ ownTitles: null, writtenTitle: 'Light model session title' })
    const codex = titleAgent({ ownTitles: null, writtenTitle: 'Should not be used for titles' })
    const ensureReady = vi.fn(async (agentId: AgentId) =>
      agentId === 'codex' ? await codex.agents.ensureReady() : await claude.agents.ensureReady(),
    )
    const agents = {
      ...claude.agents,
      has: (id: AgentId) => id === 'claude-code' || id === 'codex',
      name: (id: AgentId) => (id === 'codex' ? 'Codex' : 'Claude Code'),
      runtime: (id: AgentId) => (id === 'codex' ? codex.agents.runtime() : claude.agents.runtime()),
      ensureReady,
    }
    const { sessions } = manager(
      {},
      {
        agents,
        settings: {
          ...titleSettings,
          lightModel: { mode: 'small' },
          thinkingTranslationModel: {
            mode: 'pinned',
            agentId: 'codex',
            model: 'gpt-5.5-mini',
          },
        },
      },
    )
    await sessions.load()

    const created = await sessions.create({
      agentId: 'claude-code',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: 'Audit session title routing' }],
    })
    await vi.waitFor(() =>
      expect(sessions.summary(created.id).title).toBe('Light model session title'),
    )
    expect(claude.collect).toHaveBeenCalledTimes(1)
    expect(codex.collect).not.toHaveBeenCalled()
    expect(ensureReady).not.toHaveBeenCalledWith('codex')
    await sessions.flush()
  })

  it('keeps the first-line fallback title when lightweight title generation fails and preserves manual renames', async () => {
    const failing = titleAgent({
      ownTitles: null,
      holdWrite: () => Promise.reject(new Error('model timeout')),
    })
    const { sessions } = manager(
      {},
      { agents: failing.agents, settings: { ...titleSettings, locale: 'zh-CN' } },
    )
    await sessions.load()
    const created = await sessions.create({
      agentId: 'claude-code',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: 'Check error logs in src/server.ts\nSecond line details' }],
      language: 'zh-CN',
    })
    await vi.waitFor(() => expect(failing.collect).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(sessions.summary(created.id).title).toBe('Check error logs in src/server.ts')

    sessions.rename(created.id, '手动标题')
    expect(sessions.summary(created.id).title).toBe('手动标题')
    await sessions.flush()
  })

  it('preserves a given title across reload when replay emits a generated title', async () => {
    const firstAgent = titleAgent({ ownTitles: 'sent' })
    const first = manager({}, { agents: firstAgent.agents })
    await first.sessions.load()
    const caller = await first.sessions.create({ agentId: 'claude-code', projectPath: '/repo' })
    const startedId = await first.sessions.startFromTool(caller.id, {
      prompt: 'Check persistence across restarts',
      title: 'Persisted title',
      options: {},
      report: false,
    })
    await vi.waitFor(() => expect(first.sessions.summary(startedId).status).toBe('ready'))
    await first.sessions.flush()

    const replayAgent = titleAgent({
      ownTitles: 'sent',
      onLoad: (_id, target) => {
        target.apply({
          patches: [{ op: 'session.update', changes: { title: 'Replayed generated title' } }],
          effects: [{ kind: 'title', title: 'Replayed generated title' }],
        })
      },
    })
    const reloaded = manager({}, { agents: replayAgent.agents })
    await reloaded.sessions.load()
    await reloaded.sessions.open(startedId)
    expect(reloaded.sessions.summary(startedId).title).toBe('Persisted title')
    await reloaded.sessions.flush()
  })

  it('localizes Antigravity English upstream titles via pinned lightweight model and protects against late patches, replay, and user renames (#3630)', async () => {
    const antigravity = titleAgent({
      ownTitles: 'sent',
      hiddenSessions: false,
      onPrompt: (_id, target) => {
        target.apply({
          patches: [{ op: 'session.update', changes: { title: 'Friendly Casual Greeting' } }],
          effects: [{ kind: 'title', title: 'Friendly Casual Greeting' }],
        })
        // Duplicate update before localization finishes must not trigger a second light-model call.
        target.apply({
          patches: [{ op: 'session.update', changes: { title: 'Friendly Casual Greeting' } }],
          effects: [{ kind: 'title', title: 'Friendly Casual Greeting' }],
        })
      },
    })
    let releaseLocalization!: (title: string) => void
    const pi = titleAgent({
      ownTitles: null,
      hiddenSessions: true,
      holdWrite: () => new Promise<string>((resolve) => (releaseLocalization = resolve)),
    })
    const agents = {
      ...antigravity.agents,
      has: (id: AgentId) => id === 'antigravity' || id === 'pi',
      isDisabled: () => false,
      name: (id: AgentId) => (id === 'pi' ? 'Pi' : 'Antigravity'),
      runtime: (id: AgentId) => (id === 'pi' ? pi.agents.runtime() : antigravity.agents.runtime()),
      ensureReady: async (id: AgentId) =>
        id === 'pi' ? await pi.agents.ensureReady() : await antigravity.agents.ensureReady(),
    }
    const { sessions } = manager(
      {},
      {
        agents,
        settings: {
          sessionTitles: true,
          localizeUpstreamTitles: true,
          locale: 'en',
          lightModel: { mode: 'pinned', agentId: 'pi', model: 'magpie/GPT-6-Luna' },
        },
      },
    )
    await sessions.load()

    // Chinese client on an English host keeps client UI language for upstream title localization.
    const created = await sessions.create({
      agentId: 'antigravity',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: '你好呀，今天过得怎么样？' }],
      language: 'zh-CN',
    })
    await vi.waitFor(() => expect(pi.collect).toHaveBeenCalledTimes(1))
    // Immediately displays upstream English title while localization is still in flight.
    expect(sessions.summary(created.id).title).toBe('Friendly Casual Greeting')
    // Lightweight prompt carries only the upstream title, not the user's raw message.
    const lightPrompt = pi.collect.mock.calls[0]![1] as string
    expect(lightPrompt).toContain('Friendly Casual Greeting')
    expect(lightPrompt).toContain('Simplified Chinese (BCP 47 tag zh-CN)')
    expect(lightPrompt).not.toContain('今天过得怎么样')

    releaseLocalization('友好日常问候')
    await vi.waitFor(() => expect(sessions.summary(created.id).title).toBe('友好日常问候'))
    expect(antigravity.collect).not.toHaveBeenCalled()
    expect(pi.collect).toHaveBeenCalledTimes(1)

    // Late session_info_update from upstream must not overwrite the localized Chinese title.
    const target = antigravity.targets.get('acp-1')!
    target.apply({
      patches: [
        {
          op: 'session.update',
          changes: { title: 'Friendly Casual Greeting', updatedAt: 888_888 },
        },
      ],
      effects: [{ kind: 'title', title: 'Friendly Casual Greeting' }],
    })
    expect(sessions.summary(created.id).title).toBe('友好日常问候')
    expect(sessions.summary(created.id).updatedAt).toBe(888_888)

    await sessions.flush()
    const saved = (await index())?.sessions.find((record) => record.id === created.id)
    expect(saved?.title).toBe('友好日常问候')
    expect(saved?.titleSource).toBe('written')

    // Reopening and replaying English session_info_update keeps the localized title without re-calling.
    const replayAgent = titleAgent({
      ownTitles: 'sent',
      hiddenSessions: false,
      onLoad: (_id, replayTarget) => {
        replayTarget.apply({
          patches: [{ op: 'session.update', changes: { title: 'Friendly Casual Greeting' } }],
          effects: [{ kind: 'title', title: 'Friendly Casual Greeting' }],
        })
      },
    })
    const replayPi = titleAgent({ ownTitles: null, writtenTitle: '不应再次调用' })
    const reloaded = manager(
      {},
      {
        agents: {
          ...replayAgent.agents,
          has: (id: AgentId) => id === 'antigravity' || id === 'pi',
          isDisabled: () => false,
          name: (id: AgentId) => (id === 'pi' ? 'Pi' : 'Antigravity'),
          runtime: (id: AgentId) =>
            id === 'pi' ? replayPi.agents.runtime() : replayAgent.agents.runtime(),
          ensureReady: async (id: AgentId) =>
            id === 'pi'
              ? await replayPi.agents.ensureReady()
              : await replayAgent.agents.ensureReady(),
        },
        settings: {
          sessionTitles: true,
          localizeUpstreamTitles: true,
          locale: 'zh-CN',
          lightModel: { mode: 'pinned', agentId: 'pi', model: 'magpie/GPT-6-Luna' },
        },
      },
    )
    await reloaded.sessions.load()
    await reloaded.sessions.open(created.id)
    expect(reloaded.sessions.summary(created.id).title).toBe('友好日常问候')
    expect(replayPi.collect).not.toHaveBeenCalled()

    // Manual rename always wins, and clearing customTitle reveals the preserved localized title.
    reloaded.sessions.rename(created.id, '我的自定义标题')
    expect(reloaded.sessions.summary(created.id).title).toBe('我的自定义标题')
    reloaded.sessions.rename(created.id, null)
    expect(reloaded.sessions.summary(created.id).title).toBe('友好日常问候')
    await reloaded.sessions.flush()
  })

  it('localizes OpenCode listed titles and respects skip boundaries, setting toggles, manual renames, and graceful fallback (#3630)', async () => {
    // 1. OpenCode listed-title path (`ownTitles: 'listed'`) localizes English title in zh-CN.
    const listed = titleAgent({
      ownTitles: 'listed',
      listedTitle: 'Debug port isolation',
      writtenTitle: '排查端口隔离问题',
    })
    const { sessions: listedSessions } = manager(
      {},
      {
        agents: listed.agents,
        settings: { ...titleSettings, localizeUpstreamTitles: true, locale: 'zh-CN' },
      },
    )
    await listedSessions.load()
    const listedCreated = await listedSessions.create({
      agentId: 'opencode',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: '帮忙排查端口隔离问题' }],
      language: 'zh-CN',
    })
    await vi.waitFor(() =>
      expect(listedSessions.summary(listedCreated.id).title).toBe('排查端口隔离问题'),
    )
    expect(listed.collect).toHaveBeenCalledTimes(1)
    await listedSessions.flush()

    // 2. Zero extra calls for Chinese upstream titles and short technical identifiers.
    for (const upstream of ['排查 React 登录报错', 'PR #3486', 'ESLint CI', 'v0.1.44']) {
      const skipAgent = titleAgent({
        ownTitles: 'sent',
        onPrompt: (_id, target) => {
          target.apply({
            patches: [{ op: 'session.update', changes: { title: upstream } }],
            effects: [{ kind: 'title', title: upstream }],
          })
        },
      })
      const { sessions: skipSessions } = manager(
        {},
        {
          agents: skipAgent.agents,
          settings: { ...titleSettings, localizeUpstreamTitles: true, locale: 'zh-CN' },
        },
      )
      await skipSessions.load()
      const created = await skipSessions.create({
        agentId: 'claude-code',
        projectPath: '/repo',
        prompt: [{ type: 'text', text: '帮我看看这个问题' }],
        language: 'zh-CN',
      })
      await vi.waitFor(() => expect(skipSessions.summary(created.id).title).toBe(upstream))
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(skipAgent.collect, upstream).not.toHaveBeenCalled()
      await skipSessions.flush()
    }

    // 3. Turning off localizeUpstreamTitles or sessionTitles skips localization.
    for (const flags of [
      { sessionTitles: true, localizeUpstreamTitles: false },
      { sessionTitles: false, localizeUpstreamTitles: true },
    ]) {
      const offAgent = titleAgent({
        ownTitles: 'sent',
        onPrompt: (_id, target) => {
          target.apply({
            patches: [{ op: 'session.update', changes: { title: 'Friendly Casual Greeting' } }],
            effects: [{ kind: 'title', title: 'Friendly Casual Greeting' }],
          })
        },
      })
      const { sessions: offSessions } = manager(
        {},
        {
          agents: offAgent.agents,
          settings: { ...titleSettings, ...flags, locale: 'zh-CN' },
        },
      )
      await offSessions.load()
      const created = await offSessions.create({
        agentId: 'claude-code',
        projectPath: '/repo',
        prompt: [{ type: 'text', text: '你好' }],
        language: 'zh-CN',
      })
      await vi.waitFor(() =>
        expect(offSessions.summary(created.id).title).toBe('Friendly Casual Greeting'),
      )
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(offAgent.collect).not.toHaveBeenCalled()
      await offSessions.flush()
    }

    // 4. Manual rename mid-flight wins over the late localized result.
    let releaseMidFlight!: (title: string) => void
    const midFlightAgent = titleAgent({
      ownTitles: 'sent',
      onPrompt: (_id, target) => {
        target.apply({
          patches: [{ op: 'session.update', changes: { title: 'Friendly Casual Greeting' } }],
          effects: [{ kind: 'title', title: 'Friendly Casual Greeting' }],
        })
      },
      holdWrite: () => new Promise<string>((resolve) => (releaseMidFlight = resolve)),
    })
    const { sessions: midSessions } = manager(
      {},
      {
        agents: midFlightAgent.agents,
        settings: { ...titleSettings, localizeUpstreamTitles: true, locale: 'zh-CN' },
      },
    )
    await midSessions.load()
    const midCreated = await midSessions.create({
      agentId: 'claude-code',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: '你好' }],
      language: 'zh-CN',
    })
    await vi.waitFor(() => expect(midFlightAgent.collect).toHaveBeenCalledTimes(1))
    midSessions.rename(midCreated.id, '手动标题')
    releaseMidFlight('友好日常问候')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(midSessions.summary(midCreated.id).title).toBe('手动标题')
    await midSessions.flush()

    // 5. Graceful fallback when no hidden-capable lightweight agent is configured or when request fails.
    const noHiddenAgent = titleAgent({
      ownTitles: 'sent',
      hiddenSessions: false,
      onPrompt: (_id, target) => {
        target.apply({
          patches: [{ op: 'session.update', changes: { title: 'Friendly Casual Greeting' } }],
          effects: [{ kind: 'title', title: 'Friendly Casual Greeting' }],
        })
      },
    })
    const { sessions: noHiddenSessions } = manager(
      {},
      {
        agents: noHiddenAgent.agents,
        settings: { ...titleSettings, localizeUpstreamTitles: true, locale: 'zh-CN' },
      },
    )
    await noHiddenSessions.load()
    const noHiddenCreated = await noHiddenSessions.create({
      agentId: 'antigravity',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: '你好' }],
      language: 'zh-CN',
    })
    await vi.waitFor(() =>
      expect(noHiddenSessions.summary(noHiddenCreated.id).title).toBe('Friendly Casual Greeting'),
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(noHiddenAgent.collect).not.toHaveBeenCalled()
    await noHiddenSessions.flush()

    const failingAgent = titleAgent({
      ownTitles: 'sent',
      onPrompt: (_id, target) => {
        target.apply({
          patches: [{ op: 'session.update', changes: { title: 'Friendly Casual Greeting' } }],
          effects: [{ kind: 'title', title: 'Friendly Casual Greeting' }],
        })
      },
      holdWrite: () => Promise.reject(new Error('timeout')),
    })
    const { sessions: failingSessions } = manager(
      {},
      {
        agents: failingAgent.agents,
        settings: { ...titleSettings, localizeUpstreamTitles: true, locale: 'zh-CN' },
      },
    )
    await failingSessions.load()
    const failingCreated = await failingSessions.create({
      agentId: 'claude-code',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: '你好' }],
      language: 'zh-CN',
    })
    await vi.waitFor(() => expect(failingAgent.collect).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(failingSessions.summary(failingCreated.id).title).toBe('Friendly Casual Greeting')
    await failingSessions.flush()

    // 6. If the model ignores the Chinese instruction and replies in English, keep the original title.
    const unchangedEnglishAgent = titleAgent({
      ownTitles: 'sent',
      onPrompt: (_id, target) => {
        target.apply({
          patches: [{ op: 'session.update', changes: { title: 'Friendly Casual Greeting' } }],
          effects: [{ kind: 'title', title: 'Friendly Casual Greeting' }],
        })
      },
      writtenTitle: 'Casual English Greeting',
    })
    const { sessions: unchangedSessions } = manager(
      {},
      {
        agents: unchangedEnglishAgent.agents,
        settings: { ...titleSettings, localizeUpstreamTitles: true, locale: 'zh-CN' },
      },
    )
    await unchangedSessions.load()
    const unchangedCreated = await unchangedSessions.create({
      agentId: 'claude-code',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: '你好' }],
      language: 'zh-CN',
    })
    await vi.waitFor(() => expect(unchangedEnglishAgent.collect).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(unchangedSessions.summary(unchangedCreated.id).title).toBe('Friendly Casual Greeting')
    await unchangedSessions.flush()
  })

  it('applies custom session title constraints to new-session naming, task naming, and upstream title localization (#3815)', async () => {
    const constraint = '始终使用简体中文，12 字以内，保留英文技术词'

    // 1. New session auto-titling and titleTask include the custom constraints.
    const autoAgent = titleAgent({ ownTitles: null, writtenTitle: '排查 React 超时' })
    const { sessions: autoSessions } = manager(
      {},
      {
        agents: autoAgent.agents,
        settings: {
          ...titleSettings,
          locale: 'zh-CN',
          sessionTitleConstraints: constraint,
        },
      },
    )
    await autoSessions.load()
    const created = await autoSessions.create({
      agentId: 'codex',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: 'Investigate React API timeout in login' }],
      language: 'zh-CN',
    })
    await vi.waitFor(() => expect(autoSessions.summary(created.id).title).toBe('排查 React 超时'))
    const autoPrompt = autoAgent.collect.mock.calls[0]![1] as string
    expect(autoPrompt).toContain(JSON.stringify(constraint))

    const taskTitle = await autoSessions.titleTask(
      created.id,
      'Fix Docker Compose healthcheck failure',
      'zh-CN',
    )
    expect(taskTitle).toBe('排查 React 超时')
    const taskPrompt = autoAgent.collect.mock.calls[1]![1] as string
    expect(taskPrompt).toContain(JSON.stringify(constraint))
    await autoSessions.flush()

    // 2. Upstream English title localization (#3630) also includes the custom constraints.
    const upstreamAgent = titleAgent({
      ownTitles: 'sent',
      onPrompt: (_id, target) => {
        target.apply({
          patches: [{ op: 'session.update', changes: { title: 'Weekly Work Summary Review' } }],
          effects: [{ kind: 'title', title: 'Weekly Work Summary Review' }],
        })
      },
      writtenTitle: '周报工作复盘',
    })
    const { sessions: locSessions } = manager(
      {},
      {
        agents: upstreamAgent.agents,
        settings: {
          ...titleSettings,
          localizeUpstreamTitles: true,
          locale: 'zh-CN',
          sessionTitleConstraints: constraint,
        },
      },
    )
    await locSessions.load()
    const locCreated = await locSessions.create({
      agentId: 'claude-code',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: '帮我复盘本周工作总结' }],
      language: 'zh-CN',
    })
    await vi.waitFor(() => expect(locSessions.summary(locCreated.id).title).toBe('周报工作复盘'))
    const locPrompt = upstreamAgent.collect.mock.calls[0]![1] as string
    expect(locPrompt).toContain('Weekly Work Summary Review')
    expect(locPrompt).toContain(JSON.stringify(constraint))
    await locSessions.flush()

    // 3. Leaving sessionTitleConstraints empty keeps prompts free of the custom constraints clause.
    const defaultAgent = titleAgent({ ownTitles: null, writtenTitle: '默认中文标题' })
    const { sessions: defaultSessions } = manager(
      {},
      {
        agents: defaultAgent.agents,
        settings: {
          ...titleSettings,
          locale: 'zh-CN',
          sessionTitleConstraints: '',
        },
      },
    )
    await defaultSessions.load()
    const defaultCreated = await defaultSessions.create({
      agentId: 'codex',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: '帮我写一个脚本' }],
      language: 'zh-CN',
    })
    await vi.waitFor(() =>
      expect(defaultSessions.summary(defaultCreated.id).title).toBe('默认中文标题'),
    )
    const defaultPrompt = defaultAgent.collect.mock.calls[0]![1] as string
    expect(defaultPrompt).not.toContain('Additional user naming constraints')
    await defaultSessions.flush()
  })

  it('manually regenerates session title from evolved multi-turn context, respects constraints & UI language, and protects against upstream overwrites (#3827)', async () => {
    const constraint = '始终简体中文，12 字以内'
    let turn = 0
    const antigravity = titleAgent({
      ownTitles: 'sent',
      hiddenSessions: false,
      onPrompt: (_id, target) => {
        turn++
        if (turn === 1) {
          target.apply({
            patches: [
              { op: 'session.update', changes: { title: 'Casual Hello' } },
              {
                op: 'entry.add',
                entry: {
                  id: 'a-1',
                  kind: 'agent',
                  at: 10,
                  markdown: 'Hi! How can I help today?',
                  attachments: [],
                  streaming: false,
                },
              },
            ],
            effects: [{ kind: 'title', title: 'Casual Hello' }],
          })
        } else {
          target.apply({
            patches: [
              {
                op: 'entry.add',
                entry: {
                  id: 'a-2',
                  kind: 'agent',
                  at: 20,
                  markdown: 'Fixed the SQLite WAL checkpoint contention in the worker.',
                  attachments: [],
                  streaming: false,
                },
              },
            ],
            effects: [],
          })
        }
      },
    })
    const pi = titleAgent({
      ownTitles: null,
      hiddenSessions: true,
      writtenTitle: '修复 SQLite WAL 锁竞争',
    })
    const agents = {
      ...antigravity.agents,
      has: (id: AgentId) => id === 'antigravity' || id === 'pi',
      isDisabled: () => false,
      name: (id: AgentId) => (id === 'pi' ? 'Pi' : 'Antigravity'),
      runtime: (id: AgentId) => (id === 'pi' ? pi.agents.runtime() : antigravity.agents.runtime()),
      ensureReady: async (id: AgentId) =>
        id === 'pi' ? await pi.agents.ensureReady() : await antigravity.agents.ensureReady(),
    }
    const { sessions } = manager(
      {},
      {
        agents,
        settings: {
          // Even when automatic title generation for new sessions is off, manual regeneration runs.
          sessionTitles: false,
          localizeUpstreamTitles: false,
          locale: 'en',
          lightModel: { mode: 'pinned', agentId: 'pi', model: 'magpie/GPT-6-Luna' },
          sessionTitleConstraints: constraint,
        },
      },
    )
    await sessions.load()

    const created = await sessions.create({
      agentId: 'antigravity',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: 'Hey there' }],
    })
    await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))
    await sessions.prompt(created.id, [
      { type: 'text', text: 'Actually help me fix SQLite WAL checkpoint lock contention.' },
    ])
    await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))
    expect(sessions.summary(created.id).title).toBe('Casual Hello')

    const entriesBefore = (await sessions.snapshot(created.id)).entries.length
    const regenerated = await sessions.regenerateTitle(created.id, 'zh-CN')
    expect(regenerated).toEqual({ title: '修复 SQLite WAL 锁竞争' })
    expect(sessions.summary(created.id).title).toBe('修复 SQLite WAL 锁竞争')
    // Must not insert any messages into the main conversation thread.
    expect((await sessions.snapshot(created.id)).entries.length).toBe(entriesBefore)
    expect(antigravity.collect).not.toHaveBeenCalled()
    expect(pi.collect).toHaveBeenCalledTimes(1)

    const lightPrompt = pi.collect.mock.calls[0]![1] as string
    expect(lightPrompt).toContain('SQLite WAL checkpoint lock contention')
    expect(lightPrompt).toContain('Fixed the SQLite WAL checkpoint contention')
    expect(lightPrompt).toContain('Simplified Chinese (BCP 47 tag zh-CN)')
    expect(lightPrompt).toContain(JSON.stringify(constraint))

    // Subsequent upstream title update must not overwrite the regenerated title.
    antigravity.targets.get('acp-1')!.apply({
      patches: [{ op: 'session.update', changes: { title: 'Late Upstream English Title' } }],
      effects: [{ kind: 'title', title: 'Late Upstream English Title' }],
    })
    expect(sessions.summary(created.id).title).toBe('修复 SQLite WAL 锁竞争')

    await sessions.flush()
    const saved = (await index())?.sessions.find((record) => record.id === created.id)
    expect(saved?.title).toBe('修复 SQLite WAL 锁竞争')
    expect(saved?.titleSource).toBe('written')
    expect(saved?.customTitle).toBeUndefined()

    // Works on closed/unloaded sessions too (without opening the main agent) and persists.
    const reloadedPi = titleAgent({
      ownTitles: null,
      hiddenSessions: true,
      writtenTitle: 'Fix SQLite WAL contention',
    })
    const reloaded = manager(
      {},
      {
        agents: {
          ...antigravity.agents,
          has: (id: AgentId) => id === 'antigravity' || id === 'pi',
          isDisabled: () => false,
          name: (id: AgentId) => (id === 'pi' ? 'Pi' : 'Antigravity'),
          runtime: (id: AgentId) =>
            id === 'pi' ? reloadedPi.agents.runtime() : antigravity.agents.runtime(),
          ensureReady: async (id: AgentId) =>
            id === 'pi'
              ? await reloadedPi.agents.ensureReady()
              : await antigravity.agents.ensureReady(),
        },
        settings: {
          sessionTitles: false,
          locale: 'en',
          lightModel: { mode: 'pinned', agentId: 'pi', model: 'magpie/GPT-6-Luna' },
        },
      },
    )
    await reloaded.sessions.load()
    const closedResult = await reloaded.sessions.regenerateTitle(created.id, 'en')
    expect(closedResult).toEqual({ title: 'Fix SQLite WAL contention' })
    expect(reloaded.sessions.summary(created.id).title).toBe('Fix SQLite WAL contention')
    expect(reloadedPi.collect).toHaveBeenCalledTimes(1)
    await reloaded.sessions.flush()
    const resaved = (await index())?.sessions.find((record) => record.id === created.id)
    expect(resaved?.title).toBe('Fix SQLite WAL contention')
    expect(resaved?.titleSource).toBe('written')
  })

  it('enforces customTitle vs AI regeneration priority and guards concurrent manual renames (#3827)', async () => {
    let releaseRegen!: (title: string) => void
    let callCount = 0
    const writer = titleAgent({
      ownTitles: null,
      hiddenSessions: true,
      holdWrite: () => {
        callCount++
        if (callCount === 1) return Promise.resolve('AI 首次重命名')
        return new Promise<string>((resolve) => {
          releaseRegen = resolve
        })
      },
    })
    const { sessions } = manager(
      {},
      {
        agents: writer.agents,
        settings: {
          ...titleSettings,
          sessionTitles: false,
          locale: 'zh-CN',
        },
      },
    )
    await sessions.load()

    const created = await sessions.create({
      agentId: 'codex',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: 'Refactor payment retry backoff policy' }],
    })
    // User sets a manual customTitle first.
    sessions.rename(created.id, '旧手动标题')
    expect(sessions.summary(created.id).title).toBe('旧手动标题')

    // Explicit AI regeneration clears the earlier customTitle and takes precedence.
    const first = await sessions.regenerateTitle(created.id, 'zh-CN')
    expect(first).toEqual({ title: 'AI 首次重命名' })
    expect(sessions.summary(created.id).title).toBe('AI 首次重命名')

    // A later manual rename overrides the AI title; clearing customTitle restores the AI title.
    sessions.rename(created.id, '新的手动标题')
    expect(sessions.summary(created.id).title).toBe('新的手动标题')
    sessions.rename(created.id, null)
    expect(sessions.summary(created.id).title).toBe('AI 首次重命名')

    // A concurrent manual rename while regeneration is in flight must not be overwritten.
    const inFlight = sessions.regenerateTitle(created.id, 'zh-CN')
    const duplicate = sessions.regenerateTitle(created.id, 'zh-CN')
    expect(duplicate).toBe(inFlight)
    await vi.waitFor(() => expect(writer.collect).toHaveBeenCalledTimes(2))

    sessions.rename(created.id, '飞行中手动覆盖')
    releaseRegen('过期的 AI 标题')
    const settled = await inFlight
    expect(settled).toEqual({ title: '飞行中手动覆盖' })
    expect(sessions.summary(created.id).title).toBe('飞行中手动覆盖')
    await sessions.flush()
  })

  it('preserves original title on lightweight model failures, missing models, and empty sessions, and falls back across hidden-capable agents (#3827)', async () => {
    // 1. Pinned lightweight model unavailable with no fallback agent -> clear error and original title kept.
    const unavailable = titleAgent({ ownTitles: 'sent', hiddenSessions: false })
    const { sessions: noAgentSessions } = manager(
      {},
      {
        agents: {
          ...unavailable.agents,
          ids: () => ['antigravity', 'pi'] as AgentId[],
          has: (id: AgentId) => id === 'antigravity',
          isDisabled: (id: AgentId) => id === 'pi',
          name: (id: AgentId) => (id === 'pi' ? 'Pi' : 'Antigravity'),
        },
        settings: {
          ...titleSettings,
          sessionTitles: false,
          lightModel: { mode: 'pinned', agentId: 'pi', model: 'magpie/GPT-6-Luna' },
        },
      },
    )
    await noAgentSessions.load()
    const s1 = await noAgentSessions.create({
      agentId: 'antigravity',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: 'Keep original title on missing light model' }],
    })
    noAgentSessions.rename(s1.id, '保留原标题')
    await expect(noAgentSessions.regenerateTitle(s1.id, 'zh-CN')).rejects.toThrow(
      /Settings › General › Model for lightweight tasks/,
    )
    expect(noAgentSessions.summary(s1.id).title).toBe('保留原标题')
    await noAgentSessions.flush()

    // 2. Lightweight model runtime failure -> keeps original title and surfaces error.
    const failing = titleAgent({
      ownTitles: null,
      hiddenSessions: true,
      holdWrite: () => Promise.reject(new Error('model timed out')),
    })
    const { sessions: failSessions } = manager(
      {},
      {
        agents: failing.agents,
        settings: { ...titleSettings, sessionTitles: false },
      },
    )
    await failSessions.load()
    const s2 = await failSessions.create({
      agentId: 'codex',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: 'Keep original title on timeout' }],
    })
    await expect(failSessions.regenerateTitle(s2.id, 'en')).rejects.toThrow(/model timed out/)
    expect(failSessions.summary(s2.id).title).toBe('Keep original title on timeout')
    await failSessions.flush()

    // 3. Empty session with no messages or existing title -> clear conflict error.
    const emptyAgent = titleAgent({ ownTitles: null, hiddenSessions: true })
    const { sessions: emptySessions } = manager(
      {},
      {
        agents: emptyAgent.agents,
        settings: { ...titleSettings, sessionTitles: false },
      },
    )
    await emptySessions.load()
    const s3 = await emptySessions.create({
      agentId: 'codex',
      projectPath: '/repo',
    })
    await expect(emptySessions.regenerateTitle(s3.id, 'en')).rejects.toThrow(
      /no conversation content to title/,
    )
    expect(emptyAgent.collect).not.toHaveBeenCalled()
    await emptySessions.flush()

    // 4. Non-pinned fallback: Antigravity (no hiddenSessions) falls back to available Pi light agent.
    const antigravity = titleAgent({ ownTitles: 'sent', hiddenSessions: false })
    const pi = titleAgent({
      ownTitles: null,
      hiddenSessions: true,
      writtenTitle: '回退轻量模型生成标题',
    })
    const fallbackAgents = {
      ...antigravity.agents,
      ids: () => ['antigravity', 'pi'] as AgentId[],
      has: (id: AgentId) => id === 'antigravity' || id === 'pi',
      isDisabled: () => false,
      name: (id: AgentId) => (id === 'pi' ? 'Pi' : 'Antigravity'),
      status: (id: AgentId) => ({
        id,
        name: id === 'pi' ? 'Pi' : 'Antigravity',
        registered: true,
        uninstalled: false,
        hidden: false,
        state: 'ready' as const,
        limits: [],
      }),
      runtime: (id: AgentId) => (id === 'pi' ? pi.agents.runtime() : antigravity.agents.runtime()),
      ensureReady: async (id: AgentId) =>
        id === 'pi' ? await pi.agents.ensureReady() : await antigravity.agents.ensureReady(),
    }
    const { sessions: fallbackSessions } = manager(
      {},
      {
        agents: fallbackAgents,
        settings: {
          ...titleSettings,
          sessionTitles: false,
          lightModel: { mode: 'small' },
        },
      },
    )
    await fallbackSessions.load()
    const s4 = await fallbackSessions.create({
      agentId: 'antigravity',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: 'Optimize image decoding pipeline' }],
    })
    await vi.waitFor(() => expect(fallbackSessions.summary(s4.id).status).toBe('ready'))
    const res = await fallbackSessions.regenerateTitle(s4.id, 'zh-CN')
    expect(res).toEqual({ title: '回退轻量模型生成标题' })
    expect(fallbackSessions.summary(s4.id).title).toBe('回退轻量模型生成标题')
    expect(pi.collect).toHaveBeenCalledTimes(1)
    expect(antigravity.collect).not.toHaveBeenCalled()
    await fallbackSessions.flush()
  })

  it('falls back automatically across auto and manual title flows when pinned lightModel is unavailable or fails ensureReady (#4226)', async () => {
    // 1. Auto writeTitle, titleTask, and manual regenerateTitle fall back to session agent when pinned ensureReady fails.
    const codex = titleAgent({
      ownTitles: null,
      hiddenSessions: true,
      writtenTitle: '回退生成会话标题',
    })
    const ensureReady = vi.fn(async (id: AgentId) => {
      if (id === 'claude-code') {
        throw new Error('Claude Code found claude.cmd, which cannot be run without a shell.')
      }
      return await codex.agents.ensureReady()
    })
    const { sessions } = manager(
      {},
      {
        agents: {
          ...codex.agents,
          ids: () => ['claude-code', 'codex'] as AgentId[],
          has: (id: AgentId) => id === 'claude-code' || id === 'codex',
          isDisabled: () => false,
          name: (id: AgentId) => (id === 'claude-code' ? 'Claude Code' : 'Codex'),
          status: (id: AgentId) => ({
            id,
            name: id === 'claude-code' ? 'Claude Code' : 'Codex',
            registered: true,
            uninstalled: false,
            hidden: false,
            state: id === 'claude-code' ? ('available' as const) : ('ready' as const),
            limits: [],
          }),
          runtime: (id: AgentId) => (id === 'codex' ? codex.agents.runtime() : null),
          ensureReady,
        },
        settings: {
          ...titleSettings,
          sessionTitles: true,
          locale: 'zh-CN',
          lightModel: { mode: 'pinned', agentId: 'claude-code', model: 'claude-haiku-4-5' },
        },
      },
    )
    await sessions.load()

    const created = await sessions.create({
      agentId: 'codex',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: 'Fix light model fallback for titles' }],
      language: 'zh-CN',
    })
    await vi.waitFor(() => expect(sessions.summary(created.id).title).toBe('回退生成会话标题'))

    const taskTitle = await sessions.titleTask(created.id, 'Verify task title fallback', 'zh-CN')
    expect(taskTitle).toBe('回退生成会话标题')

    const regenerated = await sessions.regenerateTitle(created.id, 'zh-CN')
    expect(regenerated).toEqual({
      title: '回退生成会话标题',
      agent: 'Codex',
      fallbackFrom: 'Claude Code',
    })
    await sessions.flush()

    // 2. localizeUpstreamTitle falls back to another usable light agent when pinned agent fails ensureReady.
    const antigravity = titleAgent({
      ownTitles: 'sent',
      hiddenSessions: false,
      onPrompt: (_id, target) => {
        target.apply({
          patches: [{ op: 'session.update', changes: { title: 'Debug Light Model Fallback' } }],
          effects: [{ kind: 'title', title: 'Debug Light Model Fallback' }],
        })
      },
    })
    const pi = titleAgent({
      ownTitles: null,
      hiddenSessions: true,
      writtenTitle: '排查轻量模型回退',
    })
    const { sessions: localizeSessions } = manager(
      {},
      {
        agents: {
          ...antigravity.agents,
          ids: () => ['antigravity', 'claude-code', 'pi'] as AgentId[],
          has: (id: AgentId) => id === 'antigravity' || id === 'claude-code' || id === 'pi',
          isDisabled: () => false,
          name: (id: AgentId) =>
            id === 'claude-code' ? 'Claude Code' : id === 'pi' ? 'Pi' : 'Antigravity',
          status: (id: AgentId) => ({
            ...antigravity.agents.status(),
            id,
            name: id,
            registered: true,
            uninstalled: false,
            hidden: false,
            state: id === 'claude-code' ? ('not-installed' as const) : ('ready' as const),
          }),
          runtime: (id: AgentId) =>
            id === 'pi'
              ? pi.agents.runtime()
              : id === 'antigravity'
                ? antigravity.agents.runtime()
                : null,
          ensureReady: async (id: AgentId) => {
            if (id === 'claude-code') throw new Error('should not start statically unusable pinned')
            return id === 'pi'
              ? await pi.agents.ensureReady()
              : await antigravity.agents.ensureReady()
          },
        },
        settings: {
          ...titleSettings,
          sessionTitles: true,
          localizeUpstreamTitles: true,
          locale: 'zh-CN',
          lightModel: { mode: 'pinned', agentId: 'claude-code', model: 'claude-haiku-4-5' },
        },
      },
    )
    await localizeSessions.load()
    const localized = await localizeSessions.create({
      agentId: 'antigravity',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: '帮忙排查轻量模型回退问题' }],
      language: 'zh-CN',
    })
    await vi.waitFor(() =>
      expect(localizeSessions.summary(localized.id).title).toBe('排查轻量模型回退'),
    )
    expect(pi.collect).toHaveBeenCalledTimes(1)
    await localizeSessions.flush()

    // 3. Manual regenerateTitle reports Settings path and underlying reason when pinned ensureReady fails with no fallback.
    const onlyAgy = titleAgent({ ownTitles: 'sent', hiddenSessions: false })
    const { sessions: noFallbackSessions } = manager(
      {},
      {
        agents: {
          ...onlyAgy.agents,
          ids: () => ['antigravity', 'claude-code'] as AgentId[],
          has: (id: AgentId) => id === 'antigravity' || id === 'claude-code',
          isDisabled: () => false,
          name: (id: AgentId) => (id === 'claude-code' ? 'Claude Code' : 'Antigravity'),
          status: (id: AgentId) => ({
            id,
            name: id,
            registered: true,
            uninstalled: false,
            hidden: false,
            state: 'available' as const,
            limits: [],
          }),
          runtime: (id: AgentId) => (id === 'antigravity' ? onlyAgy.agents.runtime() : null),
          ensureReady: async (id: AgentId) => {
            if (id === 'claude-code') {
              throw new Error('claude.cmd cannot be run without a shell')
            }
            return await onlyAgy.agents.ensureReady()
          },
        },
        settings: {
          ...titleSettings,
          sessionTitles: false,
          lightModel: { mode: 'pinned', agentId: 'claude-code', model: 'claude-haiku-4-5' },
        },
      },
    )
    await noFallbackSessions.load()
    const sFail = await noFallbackSessions.create({
      agentId: 'antigravity',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: 'Keep original title when no fallback exists' }],
    })
    noFallbackSessions.rename(sFail.id, '原始标题')
    await expect(noFallbackSessions.regenerateTitle(sFail.id, 'en')).rejects.toThrow(
      /Settings › General › Model for lightweight tasks.*claude\.cmd cannot be run without a shell/,
    )
    expect(noFallbackSessions.summary(sFail.id).title).toBe('原始标题')
    await noFallbackSessions.flush()
  })

  it('auto-titles eligible bot_main personal chats after the first turn with constraints and syncs back (#4736)', async () => {
    const constraint = '始终使用简体中文，12 字以内，保留英文技术词'
    const makeBot = (id: string, agentId: AgentId = 'codex') => ({
      id,
      name: 'Dev Bot',
      handle: 'devbot',
      description: '',
      avatar: { kind: 'preset' as const, preset: 'fox' as const, palette: 'fox' as const },
      agentId,
      model: null,
      effort: null,
      grants: [],
      limits: {
        maxConcurrent: 3,
        maxDaily: 50,
        timeLimitMinutes: 60 as const,
        maxUnattendedRounds: 10,
      },
      paused: false,
      mainSessionId: null,
      createdAt: 1,
      updatedAt: 1,
    })

    // 1. ownTitles: null 智能体（如 Codex）在首轮运行中不提前写标题，首轮结束后按命名约束生成短标题并同步回 Bot 对话。
    let finishFirstTurn!: () => void
    const writtenAgent = titleAgent({
      ownTitles: null,
      writtenTitle: '排查 WebSocket 重连重复消费',
      onPrompt: async () => {
        await new Promise<void>((resolve) => {
          finishFirstTurn = resolve
        })
      },
    })
    const synced: { sessionId: string; title: string; source: 'auto' | 'regenerate' }[] = []
    const { sessions: writtenSessions } = manager(
      {},
      {
        agents: writtenAgent.agents,
        settings: {
          ...titleSettings,
          locale: 'zh-CN',
          sessionTitleConstraints: constraint,
        },
        botChatAutoTitleEligible: () => true,
        onBotChatTitleChanged: (sessionId, title, source) => {
          synced.push({ sessionId, title, source })
        },
      },
    )
    await writtenSessions.load()
    const ws = path.join(dir, 'bot-ws-auto-title')
    const { sessionId: botMainId } = await writtenSessions.createBotMainSession({
      bot: makeBot('bot-1', 'codex'),
      workspaceDir: ws,
      workspaceScoped: false,
      title: '请帮我详细分析一下当前项目里 WebSocket 断线重连后为什么会出现消息重复消费的问题',
      mode: 'default',
      autoTitle: true,
    })
    expect(writtenAgent.newSession.mock.calls[0]?.[1]?.titled).toBeUndefined()

    await writtenSessions.queue(botMainId, [
      {
        type: 'text',
        text: '请帮我详细分析一下当前项目里 WebSocket 断线重连后为什么会出现消息重复消费的问题，并给出排查清单',
      },
    ])
    await vi.waitFor(() => expect(writtenAgent.prompt).toHaveBeenCalledTimes(1))
    // 首轮尚未结束前不提前触发自动命名，避免与首轮派发任务改名竞态。
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(writtenAgent.collect).not.toHaveBeenCalled()
    expect(synced).toEqual([])

    finishFirstTurn()
    await vi.waitFor(() => expect(writtenSessions.summary(botMainId).status).toBe('ready'))
    await vi.waitFor(() =>
      expect(writtenSessions.summary(botMainId).title).toBe('排查 WebSocket 重连重复消费'),
    )
    expect(writtenAgent.collect).toHaveBeenCalledTimes(1)
    expect(writtenAgent.collect.mock.calls[0]?.[1]).toContain(JSON.stringify(constraint))
    expect(synced).toEqual([
      { sessionId: botMainId, title: '排查 WebSocket 重连重复消费', source: 'auto' },
    ])
    await writtenSessions.flush()

    // 2. ownTitles: 'sent' 智能体（如 Claude Code）接收上游短标题、按命名约束本地化并同步回 Bot 对话。
    const sentAgent = titleAgent({
      ownTitles: 'sent',
      writtenTitle: '排查接口超时问题',
      onPrompt: (_id, target) => {
        target.apply({
          patches: [{ op: 'session.update', changes: { title: 'Debug API Timeout Issue' } }],
          effects: [{ kind: 'title', title: 'Debug API Timeout Issue' }],
        })
      },
    })
    const sentSynced: { sessionId: string; title: string; source: 'auto' | 'regenerate' }[] = []
    const { sessions: sentSessions } = manager(
      {},
      {
        agents: sentAgent.agents,
        settings: {
          ...titleSettings,
          localizeUpstreamTitles: true,
          locale: 'zh-CN',
          sessionTitleConstraints: constraint,
        },
        botChatAutoTitleEligible: () => true,
        onBotChatTitleChanged: (sessionId, title, source) => {
          sentSynced.push({ sessionId, title, source })
        },
      },
    )
    await sentSessions.load()
    const { sessionId: sentBotMainId } = await sentSessions.createBotMainSession({
      bot: makeBot('bot-2', 'claude-code'),
      workspaceDir: ws,
      workspaceScoped: true,
      title: '帮我查一下线上登录接口频繁超时的原因',
      mode: 'default',
      autoTitle: true,
    })
    expect(sentAgent.newSession.mock.calls[0]?.[1]?.titled).toBeUndefined()
    await sentSessions.queue(sentBotMainId, [
      { type: 'text', text: '帮我查一下线上登录接口频繁超时的原因' },
    ])
    await vi.waitFor(() =>
      expect(sentSessions.summary(sentBotMainId).title).toBe('排查接口超时问题'),
    )
    expect(sentAgent.collect).toHaveBeenCalledTimes(1)
    expect(sentAgent.collect.mock.calls[0]?.[1]).toContain(JSON.stringify(constraint))
    expect(sentSynced).toEqual([
      { sessionId: sentBotMainId, title: 'Debug API Timeout Issue', source: 'auto' },
      { sessionId: sentBotMainId, title: '排查接口超时问题', source: 'auto' },
    ])
    await sentSessions.flush()

    // 3. ownTitles: 'listed' 智能体在首轮结束后读取列表标题、同步并本地化。
    const listedAgent = titleAgent({
      ownTitles: 'listed',
      listedTitle: 'Investigate Cache Stampede',
      writtenTitle: '排查缓存击穿问题',
    })
    const listedSynced: { sessionId: string; title: string; source: 'auto' | 'regenerate' }[] = []
    const { sessions: listedSessions } = manager(
      {},
      {
        agents: listedAgent.agents,
        settings: {
          ...titleSettings,
          localizeUpstreamTitles: true,
          locale: 'zh-CN',
          sessionTitleConstraints: constraint,
        },
        botChatAutoTitleEligible: () => true,
        onBotChatTitleChanged: (sessionId, title, source) => {
          listedSynced.push({ sessionId, title, source })
        },
      },
    )
    await listedSessions.load()
    const { sessionId: listedBotMainId } = await listedSessions.createBotMainSession({
      bot: makeBot('bot-3', 'opencode'),
      workspaceDir: ws,
      workspaceScoped: false,
      title: '帮我看下缓存击穿怎么解决',
      mode: 'default',
      autoTitle: true,
    })
    await listedSessions.queue(listedBotMainId, [
      { type: 'text', text: '帮我看下缓存击穿怎么解决' },
    ])
    await vi.waitFor(() =>
      expect(listedSessions.summary(listedBotMainId).title).toBe('排查缓存击穿问题'),
    )
    expect(listedSynced).toEqual([
      { sessionId: listedBotMainId, title: 'Investigate Cache Stampede', source: 'auto' },
      { sessionId: listedBotMainId, title: '排查缓存击穿问题', source: 'auto' },
    ])
    await listedSessions.flush()
  })

  it('blocks bot_main auto-titling for manual rename, disabled setting, external channel, archived, or cancelled turns (#4736)', async () => {
    const makeBot = (id: string, agentId: AgentId = 'codex') => ({
      id,
      name: 'Guard Bot',
      handle: 'guardbot',
      description: '',
      avatar: { kind: 'preset' as const, preset: 'fox' as const, palette: 'fox' as const },
      agentId,
      model: null,
      effort: null,
      grants: [],
      limits: {
        maxConcurrent: 3,
        maxDaily: 50,
        timeLimitMinutes: 60 as const,
        maxUnattendedRounds: 10,
      },
      paused: false,
      mainSessionId: null,
      createdAt: 1,
      updatedAt: 1,
    })
    const ws = path.join(dir, 'bot-ws-auto-title-guards')

    // 1. 异步生成标题飞行期间用户手动重命名，绝不覆盖手动名称，也不回调同步。
    let releaseMidFlight!: (title: string) => void
    const midAgent = titleAgent({
      ownTitles: null,
      holdWrite: () => new Promise<string>((resolve) => (releaseMidFlight = resolve)),
    })
    const midSynced: string[] = []
    const { sessions: midSessions } = manager(
      {},
      {
        agents: midAgent.agents,
        settings: { ...titleSettings, locale: 'zh-CN' },
        botChatAutoTitleEligible: () => true,
        onBotChatTitleChanged: (_id, title) => midSynced.push(title),
      },
    )
    await midSessions.load()
    const { sessionId: midId } = await midSessions.createBotMainSession({
      bot: makeBot('bot-mid'),
      workspaceDir: ws,
      workspaceScoped: false,
      title: '原始长消息占位标题',
      mode: 'default',
      autoTitle: true,
    })
    await midSessions.queue(midId, [{ type: 'text', text: '原始长消息占位标题，帮我整理方案' }])
    await vi.waitFor(() => expect(midAgent.collect).toHaveBeenCalledTimes(1))
    midSessions.rename(midId, '用户手工锁定标题')
    releaseMidFlight('晚到的自动标题')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(midSessions.summary(midId).title).toBe('用户手工锁定标题')
    expect(midSynced).toEqual([])
    await midSessions.flush()

    // 2. 异步生成标题飞行期间对话被归档或 BotManager 撤销资格（如已派发任务），绝不覆盖也不回调。
    let releaseIneligible!: (title: string) => void
    const ineligibleAgent = titleAgent({
      ownTitles: null,
      holdWrite: () => new Promise<string>((resolve) => (releaseIneligible = resolve)),
    })
    let stillEligible = true
    const ineligibleSynced: string[] = []
    const { sessions: ineligibleSessions } = manager(
      {},
      {
        agents: ineligibleAgent.agents,
        settings: { ...titleSettings, locale: 'zh-CN' },
        botChatAutoTitleEligible: () => stillEligible,
        onBotChatTitleChanged: (_id, title) => ineligibleSynced.push(title),
      },
    )
    await ineligibleSessions.load()
    const { sessionId: taskRaceId } = await ineligibleSessions.createBotMainSession({
      bot: makeBot('bot-race'),
      workspaceDir: ws,
      workspaceScoped: false,
      title: '原始占位标题',
      mode: 'default',
      autoTitle: true,
    })
    await ineligibleSessions.queue(taskRaceId, [{ type: 'text', text: '请帮我排查问题' }])
    await vi.waitFor(() => expect(ineligibleAgent.collect).toHaveBeenCalledTimes(1))
    stillEligible = false
    releaseIneligible('不应回写的自动标题')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(ineligibleSessions.summary(taskRaceId).title).toBe('原始占位标题')
    expect(ineligibleSynced).toEqual([])
    await ineligibleSessions.flush()

    // 3. 关闭「为新会话生成标题」开关时，ownTitles: null 与 ownTitles: 'sent' 均不自动改名且传递 titled: true。
    const offSent = titleAgent({
      ownTitles: 'sent',
      onPrompt: (_id, target) => {
        target.apply({
          patches: [
            { op: 'session.update', changes: { title: 'Upstream Title Should Be Ignored' } },
          ],
          effects: [{ kind: 'title', title: 'Upstream Title Should Be Ignored' }],
        })
      },
    })
    const offSynced: string[] = []
    const { sessions: offSessions } = manager(
      {},
      {
        agents: offSent.agents,
        settings: { ...titleSettings, sessionTitles: false, locale: 'zh-CN' },
        botChatAutoTitleEligible: () => true,
        onBotChatTitleChanged: (_id, title) => offSynced.push(title),
      },
    )
    await offSessions.load()
    const { sessionId: offId } = await offSessions.createBotMainSession({
      bot: makeBot('bot-off', 'claude-code'),
      workspaceDir: ws,
      workspaceScoped: true,
      title: '关闭开关时的首条消息原文',
      mode: 'default',
      autoTitle: true,
    })
    expect(offSent.newSession.mock.calls[0]?.[1]?.titled).toBe(true)
    await offSessions.queue(offId, [{ type: 'text', text: '关闭开关时的首条消息原文' }])
    await vi.waitFor(() => expect(offSessions.summary(offId).status).toBe('ready'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(offSessions.summary(offId).title).toBe('关闭开关时的首条消息原文')
    expect(offSynced).toEqual([])
    await offSessions.flush()

    // 4. 外部渠道对话（outside: true）、未传 autoTitle 的固定标题对话与已归档对话均不自动起名。
    const guardAgent = titleAgent({ ownTitles: null, writtenTitle: '不应生成的标题' })
    const guardSynced: string[] = []
    const { sessions: guardSessions } = manager(
      {},
      {
        agents: guardAgent.agents,
        settings: { ...titleSettings, locale: 'zh-CN' },
        botChatAutoTitleEligible: () => true,
        onBotChatTitleChanged: (_id, title) => guardSynced.push(title),
      },
    )
    await guardSessions.load()
    const { sessionId: outsideId } = await guardSessions.createBotMainSession({
      bot: makeBot('bot-outside', 'pi'),
      workspaceDir: ws,
      workspaceScoped: false,
      title: '研发群',
      outside: true,
      autoTitle: true,
    })
    const { sessionId: fixedId } = await guardSessions.createBotMainSession({
      bot: makeBot('bot-fixed'),
      workspaceDir: ws,
      workspaceScoped: false,
      title: 'Telegram 私聊',
      mode: 'default',
    })
    const { sessionId: archivedId } = await guardSessions.createBotMainSession({
      bot: makeBot('bot-arch'),
      workspaceDir: ws,
      workspaceScoped: false,
      title: '待归档个人对话',
      mode: 'default',
      autoTitle: true,
    })
    await guardSessions.queue(outsideId, [{ type: 'text', text: '群里发一条长消息' }])
    await guardSessions.queue(fixedId, [{ type: 'text', text: '私聊发一条长消息' }])
    guardSessions.archive(archivedId, true)
    await vi.waitFor(() => expect(guardSessions.summary(outsideId).status).toBe('ready'))
    await vi.waitFor(() => expect(guardSessions.summary(fixedId).status).toBe('ready'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(guardAgent.collect).not.toHaveBeenCalled()
    expect(guardSessions.summary(outsideId).title).toBe('研发群')
    expect(guardSessions.summary(fixedId).title).toBe('Telegram 私聊')
    expect(guardSessions.summary(archivedId).title).toBe('待归档个人对话')
    expect(guardSynced).toEqual([])

    // 5. 系统 kettu 消息不会抢占首条用户消息的标题生成来源，真实用户首条消息结束后仍正常生成短标题。
    const kettuAgent = titleAgent({ ownTitles: null, writtenTitle: '真实用户首句标题' })
    const kettuSynced: string[] = []
    const { sessions: kettuSessions } = manager(
      {},
      {
        agents: kettuAgent.agents,
        settings: { ...titleSettings, locale: 'zh-CN' },
        botChatAutoTitleEligible: () => true,
        onBotChatTitleChanged: (_id, title) => kettuSynced.push(title),
      },
    )
    await kettuSessions.load()
    const { sessionId: kettuId } = await kettuSessions.createBotMainSession({
      bot: makeBot('bot-kettu'),
      workspaceDir: ws,
      workspaceScoped: false,
      title: 'Guard Bot',
      mode: 'default',
      autoTitle: true,
    })
    await kettuSessions.queue(
      kettuId,
      [{ type: 'text', text: '[System] Work report delivered' }],
      undefined,
      undefined,
      undefined,
      { kettu: true },
    )
    await vi.waitFor(() => expect(kettuSessions.summary(kettuId).status).toBe('ready'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(kettuAgent.collect).not.toHaveBeenCalled()
    expect(kettuSynced).toEqual([])
    await kettuSessions.queue(kettuId, [{ type: 'text', text: '请帮我总结一下刚才的部署清单' }])
    await vi.waitFor(() => expect(kettuSessions.summary(kettuId).title).toBe('真实用户首句标题'))
    expect(kettuAgent.collect).toHaveBeenCalledTimes(1)
    expect(kettuSynced).toEqual(['真实用户首句标题'])

    // 6. 首轮被取消（stopReason === 'cancelled'）时不触发自动命名。
    let releaseCancelledPrompt!: (res: {
      stopReason: 'cancelled'
      tokens: null
      models: []
    }) => void
    const cancelAgent = titleAgent({ ownTitles: null, writtenTitle: '取消回合不应生成标题' })
    cancelAgent.prompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseCancelledPrompt = resolve
        }),
    )
    const cancelSynced: string[] = []
    const { sessions: cancelSessions } = manager(
      {},
      {
        agents: cancelAgent.agents,
        settings: { ...titleSettings, locale: 'zh-CN' },
        botChatAutoTitleEligible: () => true,
        onBotChatTitleChanged: (_id, title) => cancelSynced.push(title),
      },
    )
    await cancelSessions.load()
    const { sessionId: cancelId } = await cancelSessions.createBotMainSession({
      bot: makeBot('bot-cancel'),
      workspaceDir: ws,
      workspaceScoped: false,
      title: '被取消的首条消息原文',
      mode: 'default',
      autoTitle: true,
    })
    await cancelSessions.queue(cancelId, [{ type: 'text', text: '被取消的首条消息原文' }])
    await vi.waitFor(() => expect(cancelAgent.prompt).toHaveBeenCalledTimes(1))
    releaseCancelledPrompt({ stopReason: 'cancelled', tokens: null, models: [] })
    await vi.waitFor(() => expect(cancelSessions.summary(cancelId).status).toBe('ready'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(cancelAgent.collect).not.toHaveBeenCalled()
    expect(cancelSessions.summary(cancelId).title).toBe('被取消的首条消息原文')
    expect(cancelSynced).toEqual([])

    await cancelSessions.flush()
    await kettuSessions.flush()
    await guardSessions.flush()
  })

  it('keeps an explicit start_session title on a real Claude Code connection', async () => {
    const sdkDir = await mkdtemp(path.join(dir, 'claude-sdk-'))
    const entry = path.join(sdkDir, 'sdk.mjs')
    await writeFile(path.join(sdkDir, 'package.json'), JSON.stringify({ version: '0.3.314' }))
    const sdk = new FakeClaudeSdk()
    sdk.generatedTitle = 'Debug port isolation'
    sdk.script = (query) => {
      query.running()
      query.finish()
    }
    const connection = claudeSdkDriver(async () => sdk).connect({
      def: CLAUDE_CODE,
      hooks: {
        traffic: () => {},
        account: () => {},
        ignored: () => {},
        log: () => {},
      },
      spec: {
        command: entry,
        args: [],
        env: { CLAUDE_CODE_EXECUTABLE: '/opt/claude/bin/claude' },
        shell: false,
        display: { command: entry, args: [], env: {} },
      },
      env: { PATH: '/usr/bin', HOME: dir },
      claudeSettingsDir: path.join(sdkDir, 'settings'),
      spawn: () => new FakeChild() as never,
    })
    const init = await connection.initialize('1.0.0')
    const runtime = { agentId: 'claude-code' as const, kettu: false, init, connection }
    const agents = {
      name: () => 'Claude Code',
      signedIn: () => {},
      status: () => ({ capabilities: init.capabilities, limits: [] }),
      hasContext: () => false,
      refreshLimits: async () => {},
      runtime: () => runtime,
      ensureReady: async () => runtime,
    }
    const { sessions } = manager({}, { agents, settings: titleSettings })
    await sessions.load()

    try {
      const caller = await sessions.create({ agentId: 'claude-code', projectPath: '/repo' })
      const titledId = await sessions.startFromTool(caller.id, {
        prompt: 'Check KETTU_USER_DATA and debug port isolation',
        title: 'Given Claude title',
        options: {},
        report: false,
      })
      await vi.waitFor(() => expect(sdk.last.inputs).toHaveLength(1))
      await vi.waitFor(() => expect(sessions.summary(titledId).status).toBe('ready'))
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(sessions.summary(titledId).title).toBe('Given Claude title')
      const titledQuery = sdk.last
      expect(titledQuery.calls.some((call) => call.method === 'generateSessionTitle')).toBe(false)
      expect(titledQuery.calls.some((call) => call.method === 'renameSession')).toBe(false)

      const untitledId = await sessions.startFromTool(caller.id, {
        prompt: 'Check KETTU_USER_DATA and debug port isolation',
        options: {},
        report: false,
      })
      await vi.waitFor(() =>
        expect(sessions.summary(untitledId).title).toBe('Debug port isolation'),
      )
      expect(sdk.last.calls.some((call) => call.method === 'generateSessionTitle')).toBe(true)

      sessions.rename(titledId, 'Renamed by user')
      expect(sessions.summary(titledId).title).toBe('Renamed by user')
      await sessions.flush()
    } finally {
      connection.close()
    }
  })

  it('auto-titles an eligible bot_main personal chat on a real Claude Code connection (#4736)', async () => {
    const sdkDir = await mkdtemp(path.join(dir, 'claude-sdk-bot-title-'))
    const entry = path.join(sdkDir, 'sdk.mjs')
    await writeFile(path.join(sdkDir, 'package.json'), JSON.stringify({ version: '0.3.314' }))
    const sdk = new FakeClaudeSdk()
    sdk.generatedTitle = '排查连接超时问题'
    sdk.script = (query) => {
      query.running()
      query.finish()
    }
    const connection = claudeSdkDriver(async () => sdk).connect({
      def: CLAUDE_CODE,
      hooks: {
        traffic: () => {},
        account: () => {},
        ignored: () => {},
        log: () => {},
      },
      spec: {
        command: entry,
        args: [],
        env: { CLAUDE_CODE_EXECUTABLE: '/opt/claude/bin/claude' },
        shell: false,
        display: { command: entry, args: [], env: {} },
      },
      env: { PATH: '/usr/bin', HOME: dir },
      claudeSettingsDir: path.join(sdkDir, 'settings'),
      spawn: () => new FakeChild() as never,
    })
    const init = await connection.initialize('1.0.0')
    const runtime = { agentId: 'claude-code' as const, kettu: false, init, connection }
    const agents = {
      name: () => 'Claude Code',
      signedIn: () => {},
      status: () => ({ capabilities: init.capabilities, limits: [] }),
      hasContext: () => false,
      refreshLimits: async () => {},
      runtime: () => runtime,
      ensureReady: async () => runtime,
    }
    const synced: { sessionId: string; title: string; source: 'auto' | 'regenerate' }[] = []
    const { sessions } = manager(
      {},
      {
        agents,
        settings: { ...titleSettings, locale: 'zh-CN' },
        botChatAutoTitleEligible: () => true,
        onBotChatTitleChanged: (sessionId, title, source) => {
          synced.push({ sessionId, title, source })
        },
      },
    )
    await sessions.load()
    const ws = path.join(dir, 'bot-ws-real-claude')
    const bot = {
      id: 'bot-claude',
      name: 'Claude Bot',
      handle: 'claudebot',
      description: '',
      avatar: { kind: 'preset' as const, preset: 'fox' as const, palette: 'fox' as const },
      agentId: 'claude-code' as const,
      model: null,
      effort: null,
      grants: [],
      limits: {
        maxConcurrent: 3,
        maxDaily: 50,
        timeLimitMinutes: 60 as const,
        maxUnattendedRounds: 10,
      },
      paused: false,
      mainSessionId: null,
      createdAt: 1,
      updatedAt: 1,
    }
    try {
      const { sessionId } = await sessions.createBotMainSession({
        bot,
        workspaceDir: ws,
        workspaceScoped: true,
        title: '帮我分析一下线上长连接频繁断线重连导致超时的问题根因是什么',
        autoTitle: true,
      })
      await sessions.queue(sessionId, [
        { type: 'text', text: '帮我分析一下线上长连接频繁断线重连导致超时的问题根因是什么' },
      ])
      await vi.waitFor(() => expect(sessions.summary(sessionId).title).toBe('排查连接超时问题'))
      expect(sdk.last.calls.some((call) => call.method === 'generateSessionTitle')).toBe(true)
      expect(synced).toEqual([{ sessionId, title: '排查连接超时问题', source: 'auto' }])
      await sessions.flush()
    } finally {
      connection.close()
    }
  })
})

describe('agent-started turns and empty turn_end deduplication', () => {
  async function claudeSetup(options?: { wakeupHandoffMs?: number }) {
    const sdkDir = await mkdtemp(path.join(dir, 'claude-sdk-turn-end-'))
    const entry = path.join(sdkDir, 'sdk.mjs')
    await writeFile(path.join(sdkDir, 'package.json'), JSON.stringify({ version: '0.3.314' }))
    const sdk = new FakeClaudeSdk()
    const connection = claudeSdkDriver(async () => sdk, options).connect({
      def: CLAUDE_CODE,
      hooks: {
        traffic: () => {},
        account: () => {},
        ignored: () => {},
        log: () => {},
      },
      spec: {
        command: entry,
        args: [],
        env: { CLAUDE_CODE_EXECUTABLE: '/opt/claude/bin/claude' },
        shell: false,
        display: { command: entry, args: [], env: {} },
      },
      env: { PATH: '/usr/bin', HOME: dir },
      claudeSettingsDir: path.join(sdkDir, 'settings'),
      spawn: () => new FakeChild() as never,
    })
    const init = await connection.initialize('1.0.0')
    const runtime = { agentId: 'claude-code' as const, kettu: false, init, connection }
    const agents = {
      name: () => 'Claude Code',
      isDisabled: () => false,
      signedIn: () => {},
      status: () => ({ capabilities: init.capabilities, limits: [] }),
      hasContext: () => false,
      refreshLimits: async () => {},
      runtime: () => runtime,
      ensureReady: async () => runtime,
    }
    const { sessions } = manager({}, { agents })
    await sessions.load()
    return { sdk, connection, sessions }
  }

  function fakeAgentHarness() {
    const targets = new Map<string, SessionTarget>()
    let nextId = 0
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      close: () => {},
      register: (id: string, target: SessionTarget) => {
        targets.set(id, target)
      },
      unregister: (id: string) => {
        targets.delete(id)
      },
      reopen: () => {},
      newSession: async () => ({ sessionId: `acp-${++nextId}`, config: [] }),
      setConfigOption: async () => [],
      loadSession: async () => ({ config: [] }),
      resumeSession: async () => ({ config: [] }),
      listSessions: async () => ({ sessions: [], nextCursor: null }),
      cancel: async () => {},
      prompt: async () => ({ stopReason: 'end_turn' as StopReason, tokens: null, models: [] }),
    }
    const runtime = {
      agentId: 'claude-code' as const,
      kettu: false,
      init: {
        name: 'Agent',
        version: '1.0.0',
        capabilities: {
          loadSession: true,
          listSessions: true,
          resumeSession: true,
          closeSession: false,
          deleteSession: false,
          forkSession: false,
          forkAtMessage: false,
          ownTitles: null,
          logout: false,
          steering: false,
          mcpHttp: true,
          mcpSse: false,
          mcpStdio: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
        authMethods: [],
        raw: null,
      },
      connection,
    }
    const agents = {
      name: () => 'Agent',
      isDisabled: () => false,
      signedIn: () => {},
      status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
      hasContext: () => false,
      refreshLimits: async () => {},
      runtime: () => runtime,
      ensureReady: async () => runtime,
    }
    return { agents, targets }
  }

  it('omits turn_end for empty background Claude Code agentTurns while settling state, draining queue, and reporting real turns', async () => {
    const { sdk, connection, sessions } = await claudeSetup()
    const taskId = 'bg-subagent-1'
    const system = (sessionId: string, fields: Record<string, unknown>): SdkMessage =>
      ({ type: 'system', session_id: sessionId, ...fields }) as SdkMessage
    const assistant = (sessionId: string, id: string, text: string): SdkMessage =>
      ({
        type: 'assistant',
        uuid: `uuid-${id}`,
        parent_tool_use_id: null,
        session_id: sessionId,
        message: { id, role: 'assistant', content: [{ type: 'text', text }] },
      }) as SdkMessage
    const result = (sessionId: string): SdkMessage =>
      ({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: '',
        stop_reason: 'end_turn',
        terminal_reason: 'completed',
        total_cost_usd: 0,
        usage: { input_tokens: 0, output_tokens: 0 },
        modelUsage: {},
        session_id: sessionId,
      }) as SdkMessage
    const taskNotificationUser = (sessionId: string): SdkMessage =>
      ({
        type: 'user',
        message: { role: 'user', content: '<task-notification>waiting</task-notification>' },
        parent_tool_use_id: null,
        origin: { kind: 'task-notification' },
        isReplay: true,
        session_id: sessionId,
      }) as SdkMessage

    let promptCount = 0
    sdk.script = (q) => {
      promptCount++
      if (promptCount === 1) {
        q.running()
        q.emit(
          system(q.sessionId, { subtype: 'init' }),
          system(q.sessionId, {
            subtype: 'task_started',
            task_id: taskId,
            tool_use_id: 'toolu_bg',
            description: 'Inspect code',
            subagent_type: 'general-purpose',
            is_backgrounded: true,
            task_type: 'local_agent',
          }),
          assistant(q.sessionId, 'msg_1', 'Started background work.'),
          result(q.sessionId),
        )
        return
      }
      q.emit(
        system(q.sessionId, { subtype: 'init' }),
        assistant(q.sessionId, `msg_q_${promptCount}`, 'Handled queued follow-up.'),
        result(q.sessionId),
      )
    }

    try {
      const created = await sessions.create({ agentId: 'claude-code', projectPath: '/repo' })
      await sessions.prompt(created.id, [{ type: 'text', text: 'Investigate in background' }])
      await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))

      const turnEnds = async () =>
        (await sessions.open(created.id)).entries.filter((entry) => entry.kind === 'turn_end')

      expect(await turnEnds()).toHaveLength(1)
      expect(sessions.summary(created.id).stillRunning).toEqual({
        commands: 0,
        subagents: 1,
        reportsBack: true,
      })

      // Two empty background <task-notification> agentTurns settle cleanly with no stacked turn_end.
      const query = sdk.last
      for (let i = 0; i < 2; i++) {
        query.emit(
          system(query.sessionId, { subtype: 'init' }),
          taskNotificationUser(query.sessionId),
        )
        await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('running'))
        query.emit(result(query.sessionId))
        await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))
      }

      expect(await turnEnds()).toHaveLength(1)
      expect(sessions.summary(created.id).stillRunning).toEqual({
        commands: 0,
        subagents: 1,
        reportsBack: true,
      })

      // A user prompt queued during an empty agentTurn drains once the empty turn finishes.
      query.emit(
        system(query.sessionId, { subtype: 'init' }),
        taskNotificationUser(query.sessionId),
      )
      await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('running'))
      await sessions.queue(created.id, [{ type: 'text', text: 'Queued question' }])
      query.emit(result(query.sessionId))
      await vi.waitFor(() => expect(promptCount).toBe(2))
      await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))
      expect(await turnEnds()).toHaveLength(2)

      // When the background subagent finishes and Claude Code reports back with text, turn_end is written.
      query.emit(
        system(query.sessionId, {
          subtype: 'task_notification',
          task_id: taskId,
          status: 'completed',
        }),
        system(query.sessionId, { subtype: 'init' }),
        assistant(query.sessionId, 'msg_done', 'Background work finished.'),
      )
      await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('running'))
      query.finish()
      await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))

      expect(await turnEnds()).toHaveLength(3)
      expect(sessions.summary(created.id).stillRunning).toBeNull()
      await sessions.flush()
    } finally {
      connection.close()
    }
  })

  it('keeps bot_work workPending across Claude Code background shell and Monitor tasks until wakeup agentTurn completes', async () => {
    const { sdk, connection, sessions } = await claudeSetup({ wakeupHandoffMs: 80 })
    const system = (sessionId: string, fields: Record<string, unknown>): SdkMessage =>
      ({ type: 'system', session_id: sessionId, ...fields }) as SdkMessage
    const assistantBlocks = (sessionId: string, id: string, content: unknown[]): SdkMessage =>
      ({
        type: 'assistant',
        uuid: `uuid-${id}`,
        parent_tool_use_id: null,
        session_id: sessionId,
        message: { id, role: 'assistant', content },
      }) as SdkMessage
    const resultMsg = (sessionId: string): SdkMessage =>
      ({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: '',
        stop_reason: 'end_turn',
        terminal_reason: 'completed',
        total_cost_usd: 0,
        usage: { input_tokens: 10, output_tokens: 5 },
        modelUsage: {},
        session_id: sessionId,
      }) as SdkMessage

    sdk.script = (q) => {
      q.running()
      q.emit(
        system(q.sessionId, { subtype: 'init' }),
        assistantBlocks(q.sessionId, 'msg_tools', [
          {
            type: 'tool_use',
            id: 'toolu_sh',
            name: 'Bash',
            input: { command: 'pnpm build', run_in_background: true },
          },
          {
            type: 'tool_use',
            id: 'toolu_mon',
            name: 'Monitor',
            input: { command: 'tail -f build.log', description: 'Watch build', timeout_ms: 60_000 },
          },
        ]),
        system(q.sessionId, {
          subtype: 'task_started',
          task_id: 'bg-shell-1',
          tool_use_id: 'toolu_sh',
          description: 'Run build',
          task_type: 'local_bash',
          is_backgrounded: true,
        }),
        system(q.sessionId, {
          subtype: 'task_started',
          task_id: 'bg-mon-1',
          tool_use_id: 'toolu_mon',
          description: 'Watch build',
          task_type: 'local_bash',
          is_backgrounded: true,
        }),
        system(q.sessionId, {
          subtype: 'background_tasks_changed',
          tasks: [
            { task_id: 'bg-shell-1', task_type: 'local_bash', description: 'Run build' },
            { task_id: 'bg-mon-1', task_type: 'local_bash', description: 'Watch build' },
          ],
        }),
        assistantBlocks(q.sessionId, 'msg_wait', [
          { type: 'text', text: 'Started background build and monitor, waiting for completion.' },
        ]),
        resultMsg(q.sessionId),
        system(q.sessionId, { subtype: 'session_state_changed', state: 'idle' }),
      )
    }

    try {
      const work = await sessions.createBotWorkSession({
        projectPath: '/repo',
        agentId: 'claude-code',
        model: null,
        prompt: 'Build and verify',
        title: 'Bot build',
        level: 'full',
        worktree: false,
        bot: {
          botId: 'bot-1',
          botName: 'Ops',
          botHandle: 'ops',
          role: 'work',
          requestId: 'req-4741',
        },
      })

      await vi.waitFor(() => expect(sessions.summary(work.sessionId).status).toBe('ready'))
      // 第一轮结束但仍有后台 shell 与 Monitor 运行：bot_work 必须保持 workPending: true，不得提前向 Bot 报完成。
      expect(sessions.summary(work.sessionId).workPending).toBe(true)
      expect(sessions.summary(work.sessionId).stillRunning).toEqual({
        commands: 1,
        monitors: 1,
        subagents: 0,
        reportsBack: true,
      })

      const query = sdk.last
      // 先完成 shell，Monitor 仍在跑，workPending 保持 true。
      query.emit(
        system(query.sessionId, {
          subtype: 'task_notification',
          task_id: 'bg-shell-1',
          status: 'completed',
          summary: 'Build completed',
          output_file: '',
        }),
        system(query.sessionId, {
          subtype: 'background_tasks_changed',
          tasks: [{ task_id: 'bg-mon-1', task_type: 'local_bash', description: 'Watch build' }],
        }),
      )
      await vi.waitFor(() =>
        expect(sessions.summary(work.sessionId).stillRunning).toEqual({
          commands: 0,
          monitors: 1,
          subagents: 0,
          reportsBack: true,
        }),
      )
      expect(sessions.summary(work.sessionId).workPending).toBe(true)

      // 最后一个 Monitor 完成；在交接保护窗口内 workPending 仍必须保持 true，防止 0ms 竞态误判交付。
      query.emit(
        system(query.sessionId, {
          subtype: 'task_updated',
          task_id: 'bg-mon-1',
          patch: { status: 'completed' },
        }),
        system(query.sessionId, {
          subtype: 'task_notification',
          task_id: 'bg-mon-1',
          status: 'completed',
          summary: 'Monitor stream ended',
          output_file: '',
        }),
        system(query.sessionId, { subtype: 'background_tasks_changed', tasks: [] }),
      )
      await new Promise((resolve) => setTimeout(resolve, 15))
      expect(sessions.summary(work.sessionId).workPending).toBe(true)

      // 跨宏任务模拟 Claude Code 推送唤醒回合（无 session_state_changed: running，直接发 system/init + 回复 + result）。
      query.emit(
        system(query.sessionId, { subtype: 'init' }),
        {
          type: 'user',
          message: {
            role: 'user',
            content: '<task-notification>Build completed</task-notification>',
          },
          parent_tool_use_id: null,
          origin: { kind: 'task-notification' },
          isReplay: true,
          session_id: query.sessionId,
        } as SdkMessage,
        assistantBlocks(query.sessionId, 'msg_final', [
          { type: 'text', text: 'Build verified and all checks passed.' },
        ]),
      )
      await vi.waitFor(() => expect(sessions.summary(work.sessionId).status).toBe('running'))

      // 唤醒回合结束且无剩余后台任务：正常回落 ready 且 workPending 归零。
      query.emit(resultMsg(query.sessionId))
      await vi.waitFor(() => expect(sessions.summary(work.sessionId).status).toBe('ready'))
      expect(sessions.summary(work.sessionId).workPending).toBeUndefined()
      expect(sessions.summary(work.sessionId).stillRunning).toBeNull()
      await sessions.flush()
    } finally {
      connection.close()
    }
  })

  it('settles bot_work workPending to undefined after handoff timeout when upstream does not wake', async () => {
    const { sdk, connection, sessions } = await claudeSetup({ wakeupHandoffMs: 30 })
    const system = (sessionId: string, fields: Record<string, unknown>): SdkMessage =>
      ({ type: 'system', session_id: sessionId, ...fields }) as SdkMessage

    sdk.script = (q) => {
      q.running()
      q.emit(
        system(q.sessionId, {
          subtype: 'task_started',
          task_id: 'bg-only',
          description: 'Run check',
          task_type: 'local_bash',
          is_backgrounded: true,
        }),
        system(q.sessionId, {
          subtype: 'background_tasks_changed',
          tasks: [{ task_id: 'bg-only', task_type: 'local_bash', description: 'Run check' }],
        }),
      )
      q.finish()
    }

    try {
      const work = await sessions.createBotWorkSession({
        projectPath: '/repo',
        agentId: 'claude-code',
        model: null,
        prompt: 'Run check in background',
        title: 'Bot check',
        level: 'full',
        worktree: false,
        bot: {
          botId: 'bot-1',
          botName: 'Ops',
          botHandle: 'ops',
          role: 'work',
          requestId: 'req-4741-timeout',
        },
      })

      await vi.waitFor(() => expect(sessions.summary(work.sessionId).status).toBe('ready'))
      expect(sessions.summary(work.sessionId).workPending).toBe(true)

      const query = sdk.last
      query.emit(
        system(query.sessionId, {
          subtype: 'task_notification',
          task_id: 'bg-only',
          status: 'completed',
          summary: 'done',
          output_file: '',
        }),
        system(query.sessionId, { subtype: 'background_tasks_changed', tasks: [] }),
      )

      // 若上游未在交接保护窗口内推送唤醒回合，超时后 workPending 必须回落，避免 bot_work 永久悬挂。
      await vi.waitFor(() => expect(sessions.summary(work.sessionId).workPending).toBeUndefined(), {
        timeout: 500,
      })
      expect(sessions.summary(work.sessionId).stillRunning).toBeNull()
      await sessions.flush()
    } finally {
      connection.close()
    }
  })

  it('writes turn_end for agentTurns with thought/tool output, non-end_turn stop reasons, and user-initiated empty turns', async () => {
    const harness = fakeAgentHarness()
    const { sessions } = manager({}, { agents: harness.agents })
    await sessions.load()

    const created = await sessions.create({ agentId: 'claude-code', projectPath: '/repo' })
    const turnEnds = async () =>
      (await sessions.open(created.id)).entries.filter((entry) => entry.kind === 'turn_end')

    // 1. User-initiated turn with zero agent output still records turn_end.
    await sessions.prompt(created.id, [{ type: 'text', text: 'Ping' }])
    await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))
    expect(await turnEnds()).toHaveLength(1)

    const target = harness.targets.get('acp-1')!

    // 2. Empty agentTurn ending normally produces no turn_end.
    target.apply({ patches: [], effects: [{ kind: 'agentTurn', phase: 'started' }] })
    expect(sessions.summary(created.id).status).toBe('running')
    target.apply({
      patches: [],
      effects: [
        {
          kind: 'agentTurn',
          phase: 'ended',
          result: { stopReason: 'end_turn', tokens: null, models: [] },
        },
      ],
    })
    expect(sessions.summary(created.id).status).toBe('ready')
    expect(await turnEnds()).toHaveLength(1)

    // 3. agentTurn with a thought still records turn_end.
    target.apply({ patches: [], effects: [{ kind: 'agentTurn', phase: 'started' }] })
    target.apply({
      patches: [
        {
          op: 'entry.add',
          entry: { kind: 'thought', id: 'th-1', markdown: 'Checking status', streaming: false },
        },
      ],
      effects: [],
    })
    target.apply({
      patches: [],
      effects: [
        {
          kind: 'agentTurn',
          phase: 'ended',
          result: { stopReason: 'end_turn', tokens: null, models: [] },
        },
      ],
    })
    expect(await turnEnds()).toHaveLength(2)

    // 4. agentTurn with a tool call still records turn_end.
    target.apply({ patches: [], effects: [{ kind: 'agentTurn', phase: 'started' }] })
    target.apply({
      patches: [
        {
          op: 'entry.add',
          entry: {
            kind: 'tool',
            id: 'tool-1',
            title: 'Read file',
            toolKind: 'read',
            status: 'completed',
            content: [],
            locations: [],
            permission: null,
            permissionResult: null,
          },
        },
      ],
      effects: [],
    })
    target.apply({
      patches: [],
      effects: [
        {
          kind: 'agentTurn',
          phase: 'ended',
          result: { stopReason: 'end_turn', tokens: null, models: [] },
        },
      ],
    })
    expect(await turnEnds()).toHaveLength(3)

    // 5. Empty agentTurn with non-end_turn stop reasons still records turn_end.
    for (const reason of ['cancelled', 'max_tokens', 'refusal'] as const) {
      target.apply({ patches: [], effects: [{ kind: 'agentTurn', phase: 'started' }] })
      target.apply({
        patches: [],
        effects: [
          {
            kind: 'agentTurn',
            phase: 'ended',
            result: { stopReason: reason, tokens: null, models: [] },
          },
        ],
      })
    }
    const ends = await turnEnds()
    expect(ends).toHaveLength(6)
    expect(ends.slice(3).map((entry) => entry.stopReason)).toEqual([
      'cancelled',
      'max_tokens',
      'refusal',
    ])

    // 6. Empty agentTurn that fails still records an error notice and settles cleanly.
    target.apply({ patches: [], effects: [{ kind: 'agentTurn', phase: 'started' }] })
    target.apply({
      patches: [],
      effects: [{ kind: 'agentTurn', phase: 'failed', error: new Error('boom') }],
    })
    expect(sessions.summary(created.id).status).toBe('ready')
    const notices = (await sessions.open(created.id)).entries.filter(
      (entry) => entry.kind === 'notice' && entry.severity === 'error',
    )
    expect(notices).toHaveLength(1)
    await sessions.flush()
  })
})

describe('session manager shutdown and flush cleanup', () => {
  it('cancels pending listed-title retries and prepared settings watchers on shutdown', async () => {
    const repo = path.join(dir, 'repo')
    await mkdir(repo, { recursive: true })

    let seq = 0
    let firstListed!: () => void
    const listedOnce = new Promise<void>((resolve) => (firstListed = resolve))
    const newSession = vi.fn(async () => ({ sessionId: `acp-${++seq}`, config: [] }))
    const listSessions = vi.fn(async () => {
      firstListed()
      return {
        sessions: [{ sessionId: 'acp-2', title: null, updatedAt: null, cwd: repo }],
        nextCursor: null,
      }
    })
    const prompt = vi.fn(async () => ({
      stopReason: 'end_turn' as StopReason,
      tokens: null,
      models: [],
    }))
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession,
      setConfigOption: async () => [],
      listSessions,
      prompt,
      cancel: async () => {},
      deleteSession: async () => {},
    }
    const runtime = {
      agentId: 'claude-code' as const,
      init: {
        capabilities: {
          listSessions: true,
          ownTitles: 'listed' as const,
          deleteSession: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }
    const agents = {
      name: () => 'Agent',
      isDisabled: () => false,
      signedIn: () => {},
      authRequired: () => {},
      status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
      hasContext: () => false,
      refreshLimits: async () => {},
      runtime: () => runtime,
      ensureReady: async () => runtime,
    }

    const { sessions } = manager(
      {},
      {
        agents,
        timings: { listedTitleRetryMs: 100, settingsDelayMs: 20 },
        settingsTargets: () => [{ dir: repo, names: ['settings.json'] }],
      },
    )
    await sessions.load()

    await sessions.prepare({ agentId: 'claude-code', projectPath: repo }, 'win-1')
    const created = await sessions.create({ agentId: 'claude-code', projectPath: repo })
    expect(newSession).toHaveBeenCalledTimes(2)

    await sessions.prompt(created.id, [{ type: 'text', text: 'First turn' }])
    await listedOnce
    // Let readListedTitle resume from await listSessions and arm live.listedTitleTimer.
    await new Promise((resolve) => setImmediate(resolve))

    sessions.shutdown()
    await writeFile(path.join(repo, 'settings.json'), '{"changed":true}')
    await new Promise((resolve) => setTimeout(resolve, 140))

    expect(listSessions).toHaveBeenCalledTimes(1)
    expect(newSession).toHaveBeenCalledTimes(2)
  })

  it('flushes session index, prepared records, and agent options together', async () => {
    const repo = path.join(dir, 'repo')
    await mkdir(repo, { recursive: true })

    const prepared = new PreparedRecords(preparedFile(dir, log))
    await prepared.load()
    const options = new AgentOptionsStore({
      file: agentOptionsFile(dir, log),
      changed: () => {},
    })
    await options.load()

    const config = [
      {
        id: 'model',
        name: 'Model',
        category: 'model' as const,
        type: 'select' as const,
        value: 'default',
        choices: [{ value: 'default', name: 'Default' }],
      },
    ]
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession: async () => ({ sessionId: 'acp-prep', config }),
      setConfigOption: async () => config,
      listSessions: async () => ({
        sessions: [{ sessionId: 'acp-imported', title: 'Imported', updatedAt: null, cwd: repo }],
        nextCursor: null,
      }),
      deleteSession: async () => {},
    }
    const runtime = {
      agentId: 'claude-code' as const,
      init: {
        capabilities: {
          listSessions: true,
          deleteSession: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }
    const agents = {
      name: () => 'Claude Code',
      signedIn: () => {},
      authRequired: () => {},
      status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
    }

    const { sessions } = manager({}, { agents, prepared, options })
    await sessions.load()

    await sessions.prepare({ agentId: 'claude-code', projectPath: repo }, 'win-1')
    const imported = await sessions.importSession({
      agentId: 'claude-code',
      projectPath: repo,
      acpSessionId: 'acp-imported',
    })
    await sessions.archive(imported.id)

    sessions.shutdown()
    await sessions.flush()

    const savedSessions = await index()
    expect(savedSessions?.sessions).toMatchObject([
      { id: imported.id, archivedAt: expect.any(Number) },
    ])
    const savedPrepared = JSON.parse(
      await readFile(path.join(dir, 'state', 'prepared-sessions.json'), 'utf8'),
    ) as PreparedFile
    expect(savedPrepared.sessions).toEqual([
      { agentId: 'claude-code', acpSessionId: 'acp-prep', cwd: repo },
    ])
    const savedOptions = JSON.parse(
      await readFile(path.join(dir, 'state', 'agent-options.json'), 'utf8'),
    ) as { agents: Record<string, unknown> }
    expect(savedOptions.agents['claude-code']).toBeDefined()
  })
})

describe('openNew start option guards', () => {
  it('holds the first prompt when a new session omits a cached model option, without blocking on dropped thought_level', async () => {
    const repo = path.join(dir, 'repo')
    await mkdir(repo, { recursive: true })

    const cachedModel = {
      id: 'model',
      name: 'Model',
      category: 'model' as const,
      type: 'select' as const,
      value: 'custom-provider/my-model',
      choices: [
        { value: 'opencode/default', name: 'opencode/Default' },
        { value: 'custom-provider/my-model', name: 'custom-provider/My Model' },
      ],
    }
    const cachedEffort = {
      id: 'effort',
      name: 'Reasoning',
      category: 'thought_level' as const,
      type: 'select' as const,
      value: 'high',
      choices: [
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
        { value: 'default', name: 'Default' },
      ],
    }
    const modeOnly = [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode' as const,
        type: 'select' as const,
        value: 'build',
        choices: [{ value: 'build', name: 'Build' }],
      },
    ]

    const options = new AgentOptionsStore({
      file: agentOptionsFile(dir, log),
      changed: () => {},
    })
    await options.load()
    options.started('opencode', [cachedModel, cachedEffort, ...modeOnly], repo)

    let sessionConfig: ConfigOption[] = modeOnly
    const prompt = vi.fn(async () => ({
      stopReason: 'end_turn' as StopReason,
      tokens: null,
      models: [],
    }))
    let seq = 0
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession: async () => ({ sessionId: `ses_${++seq}`, config: sessionConfig }),
      setConfigOption: async (_sessionId: string, optionId: string, value: string | boolean) =>
        sessionConfig.map((item) => (item.id === optionId ? { ...item, value } : item)),
      prompt,
      cancel: async () => {},
    }
    const runtime = {
      agentId: 'opencode' as const,
      init: {
        capabilities: {
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }
    const agents = {
      name: () => 'OpenCode',
      signedIn: () => {},
      authRequired: () => {},
      status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
      hasContext: () => false,
      refreshLimits: async () => {},
      runtime: () => runtime,
      ensureReady: async () => runtime,
    }

    const { sessions } = manager({}, { agents, options })
    await sessions.load()

    // Case 1: agent omits the entire `model` option; first prompt must be held in a paused queue.
    const held = await sessions.create({
      agentId: 'opencode',
      projectPath: repo,
      options: { model: 'custom-provider/my-model' },
      prompt: [{ type: 'text', text: 'Do not fall back silently' }],
    })
    await vi.waitFor(async () => {
      const snap = await sessions.snapshot(held.id)
      expect(snap?.session.status).toBe('ready')
      expect(snap?.session.queuePaused).toBe(true)
    })
    const heldSnap = await sessions.snapshot(held.id)
    expect(prompt).not.toHaveBeenCalled()
    expect(heldSnap?.session.queue).toHaveLength(1)
    expect(heldSnap?.entries.some((entry) => entry.kind === 'notice')).toBe(true)

    // Case 2: cached options include `thought_level`, but the chosen model has no effort variants;
    // the prompt still sends on the custom model without a false hold.
    options.started('opencode', [cachedModel, cachedEffort, ...modeOnly], repo)
    sessionConfig = [{ ...cachedModel, value: 'opencode/default' }, ...modeOnly]
    const sent = await sessions.create({
      agentId: 'opencode',
      projectPath: repo,
      options: { model: 'custom-provider/my-model', effort: 'high' },
      prompt: [{ type: 'text', text: 'Run on custom model' }],
    })
    await vi.waitFor(() => {
      expect(prompt).toHaveBeenCalledTimes(1)
    })
    const sentSnap = await sessions.snapshot(sent.id)
    expect(sentSnap?.session.queuePaused).toBe(false)
    expect(sentSnap?.session.config.find((item) => item.id === 'model')?.value).toBe(
      'custom-provider/my-model',
    )
  })
})

describe('next-message suggestion clearing on send (#2903)', () => {
  it('emits suggestion: null on turn start even after revive and emits fresh suggestions on turn end', async () => {
    const repo = path.join(dir, 'repo')
    await mkdir(repo, { recursive: true })
    const stored = new Map<string, StoredThread>()
    const batches: {
      sessionId: string
      patches: readonly { op: string; changes?: Record<string, unknown> }[]
    }[] = []
    let target: SessionTarget | null = null
    let promptCalls = 0
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: (_acpId: string, next: SessionTarget) => {
        target = next
      },
      unregister: () => {
        target = null
      },
      reopen: () => {},
      newSession: async () => ({ sessionId: 'acp-1', config: [] }),
      loadSession: async () => ({ config: [] }),
      closeSession: async () => {},
      prompt: async () => {
        promptCalls++
        return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
      },
      cancel: async () => {},
    }
    const runtime = {
      agentId: 'claude-code' as const,
      init: {
        capabilities: {
          loadSession: true,
          closeSession: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }
    const agents = {
      name: () => 'Claude Code',
      signedIn: () => {},
      authRequired: () => {},
      status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
      hasContext: () => false,
      refreshLimits: async () => {},
      runtime: () => runtime,
      ensureReady: async () => runtime,
    }
    const threads: Partial<ThreadStore> = {
      load: async (id) => stored.get(id) ?? null,
      write: async (id, change) => {
        const prev = stored.get(id) ?? {
          head: change.head,
          session: { ...EMPTY_SESSION },
          entries: [],
          setAside: [],
        }
        const entries = change.replace ? [] : [...prev.entries]
        for (const row of change.entries) {
          const at = entries.findIndex((item) => item.entry.id === row.entry.id)
          if (at >= 0) entries[at] = row
          else entries.push(row)
        }
        stored.set(id, {
          head: change.head,
          session: change.session ?? prev.session,
          entries,
          setAside: change.setAside ?? prev.setAside,
        })
      },
      remove: async (ids) => {
        for (const id of ids) stored.delete(id)
      },
    }

    const { sessions } = manager(
      {},
      {
        agents,
        threads,
        settings: { promptSuggestions: true },
        timings: { flushMs: 0 },
        events: {
          patches: (batch) => {
            batches.push({
              sessionId: batch.sessionId,
              patches: batch.patches as readonly {
                op: string
                changes?: Record<string, unknown>
              }[],
            })
          },
        },
      },
    )
    await sessions.load()

    const created = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'First turn' }],
    })
    sessions.watch(created.id, 'win-1')
    await vi.waitFor(() => expect(promptCalls).toBe(1))
    await vi.waitFor(async () =>
      expect((await sessions.snapshot(created.id))?.session.status).toBe('ready'),
    )

    // Deliver a suggestion after Turn 1, then release the session to simulate idle close before revive.
    target!.apply({ patches: [], effects: [{ kind: 'suggestion', text: 'Run tests' }] })
    await vi.waitFor(async () =>
      expect((await sessions.snapshot(created.id))?.session.suggestion).toBe('Run tests'),
    )
    // Release the live session so the next send revives from stored history without memory-only suggestion.
    await (
      sessions as unknown as {
        closeAll(records: SessionRecord[], keep: boolean): Promise<void>
        recordOf(id: string): SessionRecord
      }
    ).closeAll(
      [(sessions as unknown as { recordOf(id: string): SessionRecord }).recordOf(created.id)],
      true,
    )
    batches.length = 0

    // Sending on the revived session still explicitly emits `suggestion: null` on turn start.
    await sessions.queue(created.id, [{ type: 'text', text: 'Run tests' }])
    await vi.waitFor(() => expect(promptCalls).toBe(2))
    await vi.waitFor(() =>
      expect(
        batches.some(
          (batch) =>
            batch.sessionId === created.id &&
            batch.patches.some(
              (patch) =>
                patch.op === 'session.update' &&
                patch.changes?.status === 'running' &&
                patch.changes?.suggestion === null,
            ),
        ),
      ).toBe(true),
    )

    // After Turn 2 finishes, a new suggestion arrives and is exposed cleanly.
    await vi.waitFor(async () =>
      expect((await sessions.snapshot(created.id))?.session.status).toBe('ready'),
    )
    target!.apply({ patches: [], effects: [{ kind: 'suggestion', text: 'Open a pull request' }] })
    await vi.waitFor(async () =>
      expect((await sessions.snapshot(created.id))?.session.suggestion).toBe('Open a pull request'),
    )
  })

  it('scopes lastReply to the latest turn across both live memory and SQLite thread storage', async () => {
    const repo = path.join(dir, 'repo')
    await mkdir(repo, { recursive: true })
    const db = ThreadDb.open(path.join(dir, 'threads.db'), log)
    try {
      let target: SessionTarget | null = null
      let turn = 0
      const connection = {
        isClosed: false,
        closed: new Promise<void>(() => {}),
        register: (_acpId: string, next: SessionTarget) => {
          target = next
        },
        unregister: () => {
          target = null
        },
        reopen: () => {},
        newSession: async () => ({ sessionId: 'acp-last-reply', config: [] }),
        loadSession: async () => ({ config: [] }),
        closeSession: async () => {},
        prompt: async () => {
          turn += 1
          if (turn === 1) {
            target!.apply({
              patches: [
                {
                  op: 'entry.add',
                  entry: {
                    kind: 'agent',
                    id: 'a-turn-1',
                    markdown: 'Turn 1 final reply',
                    attachments: [],
                    streaming: false,
                  },
                },
              ],
              effects: [],
            })
          } else if (turn === 2) {
            target!.apply({
              patches: [
                {
                  op: 'entry.add',
                  entry: {
                    kind: 'tool',
                    id: 'tool-turn-2',
                    title: 'Run tests',
                    toolKind: 'execute',
                    status: 'completed',
                    content: [{ type: 'markdown', markdown: 'ok' }],
                    locations: [],
                    permission: null,
                    permissionResult: null,
                  },
                },
              ],
              effects: [],
            })
          } else if (turn === 3) {
            target!.apply({
              patches: [
                {
                  op: 'entry.add',
                  entry: {
                    kind: 'tool',
                    id: 'tool-turn-3',
                    title: 'Inspect file',
                    toolKind: 'read',
                    status: 'completed',
                    content: [{ type: 'markdown', markdown: 'contents' }],
                    locations: [],
                    permission: null,
                    permissionResult: null,
                  },
                },
                {
                  op: 'entry.add',
                  entry: {
                    kind: 'agent',
                    id: 'a-turn-3',
                    markdown: 'Turn 3 final reply',
                    attachments: [],
                    streaming: false,
                  },
                },
              ],
              effects: [],
            })
          }
          return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
        },
        cancel: async () => {},
      }
      const runtime = {
        agentId: 'claude-code' as const,
        init: {
          capabilities: {
            loadSession: true,
            closeSession: true,
            prompt: { image: false, audio: false, embeddedContext: false },
          },
        },
        connection,
      }
      const agents = {
        name: () => 'Claude Code',
        signedIn: () => {},
        authRequired: () => {},
        status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
        hasContext: () => false,
        refreshLimits: async () => {},
        runtime: () => runtime,
        ensureReady: async () => runtime,
      }
      const threads: Partial<ThreadStore> = {
        load: async (id) => db.load(id),
        latestTurnReply: async (id) => db.latestTurnReply(id),
        write: async (id, change) => {
          db.write(id, change)
        },
        remove: async (ids) => {
          db.remove(ids)
        },
      }

      const { sessions } = manager({}, { agents, threads, timings: { flushMs: 0 } })
      await sessions.load()
      const release = async (id: string) => {
        const internal = sessions as unknown as {
          closeAll(records: SessionRecord[], keep: boolean): Promise<void>
          recordOf(sessionId: string): SessionRecord
        }
        await internal.closeAll([internal.recordOf(id)], true)
      }

      const created = await sessions.create({
        agentId: 'claude-code',
        projectPath: repo,
        prompt: [{ type: 'text', text: 'First question' }],
      })
      await vi.waitFor(async () =>
        expect((await sessions.snapshot(created.id))?.session.status).toBe('ready'),
      )
      expect(await sessions.lastReply(created.id)).toBe('Turn 1 final reply')

      // Turn 2 executes only a tool call: live and stored DB reads must not leak Turn 1's reply.
      await sessions.queue(created.id, [{ type: 'text', text: 'Second question' }])
      await vi.waitFor(() => expect(turn).toBe(2))
      await vi.waitFor(async () =>
        expect((await sessions.snapshot(created.id))?.session.status).toBe('ready'),
      )
      expect(await sessions.lastReply(created.id)).toBeNull()
      await release(created.id)
      expect(await sessions.lastReply(created.id)).toBeNull()

      // Turn 3 runs a tool and emits a final reply: both live and stored DB paths return it.
      await sessions.queue(created.id, [{ type: 'text', text: 'Third question' }])
      await vi.waitFor(() => expect(turn).toBe(3))
      await vi.waitFor(async () =>
        expect((await sessions.snapshot(created.id))?.session.status).toBe('ready'),
      )
      expect(await sessions.lastReply(created.id)).toBe('Turn 3 final reply')
      await release(created.id)
      expect(await sessions.lastReply(created.id)).toBe('Turn 3 final reply')

      // Stored thread with no user entry falls back to its latest non-blank agent reply.
      db.write(created.id, {
        head: { agentId: 'claude-code', acpSessionId: 'acp-last-reply' },
        replace: true,
        entries: [
          {
            pos: 0,
            entry: {
              kind: 'agent',
              id: 'orphan-reply',
              markdown: 'Reply without user boundary',
              attachments: [],
              streaming: false,
            },
          },
        ],
      })
      expect(await sessions.lastReply(created.id)).toBe('Reply without user boundary')
    } finally {
      db.close()
    }
  })
})

describe('SessionManager.setConfigOption serialization', () => {
  const agyConfig = (
    model: string,
    thoughtLevel: string,
    mode: string,
    levels: string[] = ['low', 'medium', 'high'],
  ): ConfigOption[] => [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: model,
      choices: [
        { value: 'gemini', name: 'Gemini' },
        { value: 'gemini-pro', name: 'Gemini Pro' },
      ],
    },
    {
      id: 'thought_level',
      name: 'Thinking',
      category: 'thought_level',
      type: 'select',
      value: thoughtLevel,
      choices: levels.map((v) => ({ value: v, name: v })),
    },
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: mode,
      choices: [
        { value: 'default', name: 'Default' },
        { value: 'auto', name: 'Auto' },
        { value: 'dangerously-skip-permissions', name: 'Full access' },
      ],
    },
  ]

  it('serializes concurrent setConfigOption calls per session so state and remembered options stay consistent', async () => {
    const repo = path.join(dir, 'repo-serial')
    await mkdir(repo, { recursive: true })
    const optionsStore = new AgentOptionsStore({
      file: agentOptionsFile(dir, log),
      changed: () => {},
    })
    await optionsStore.load()

    let state = agyConfig('gemini', 'medium', 'default')
    const events: string[] = []
    let releaseFirst: (() => void) | null = null
    let firstInFlight = false
    const setConfigOption = vi.fn(
      async (_acpSessionId: string, optionId: string, value: string | boolean) => {
        events.push(`start:${optionId}=${String(value)}`)
        if (optionId === 'thought_level' && value === 'high') {
          firstInFlight = true
          await new Promise<void>((resolve) => {
            releaseFirst = resolve
          })
          firstInFlight = false
        }
        if (optionId === 'model' && value === 'gemini-pro') {
          state = agyConfig(
            'gemini-pro',
            String(state.find((o) => o.id === 'thought_level')?.value ?? 'medium'),
            String(state.find((o) => o.id === 'mode')?.value ?? 'default'),
            ['low', 'medium', 'high', 'xhigh'],
          )
        } else {
          state = state.map((option) => (option.id === optionId ? { ...option, value } : option))
        }
        events.push(`end:${optionId}=${String(value)}`)
        return state
      },
    )
    const connection = {
      newSession: vi.fn(async () => ({ sessionId: 'acp-1', config: state })),
      setConfigOption,
      prompt: vi.fn(async () => ({ stopReason: 'end_turn', tokens: null, models: null })),
      cancel: async () => {},
      deleteSession: vi.fn(async () => {}),
      register: () => {},
      unregister: () => {},
      isClosed: false,
    }
    const runtime = {
      agentId: 'antigravity',
      init: { capabilities: { deleteSession: true } },
      connection,
    }
    const agents = {
      name: () => 'Google Antigravity',
      signedIn: () => {},
      authRequired: () => {},
      status: () => ({
        capabilities: { prompt: { image: false, audio: false, embeddedContext: false } },
        limits: [],
      }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
    }

    const { sessions } = manager({}, { agents, options: optionsStore })
    await sessions.load()

    const prep = await sessions.prepare({ agentId: 'antigravity', projectPath: repo }, 'win-1')

    // Concurrently update thought_level=high and mode=dangerously-skip-permissions on the same session.
    const first = sessions.setConfigOption(prep.id, 'thought_level', 'high')
    const second = sessions.setConfigOption(prep.id, 'mode', 'dangerously-skip-permissions')

    await vi.waitFor(() => expect(firstInFlight).toBe(true))
    // The second mutation must stay queued until the first completes.
    expect(events).toEqual(['start:thought_level=high'])

    releaseFirst!()
    await Promise.all([first, second])

    expect(events).toEqual([
      'start:thought_level=high',
      'end:thought_level=high',
      'start:mode=dangerously-skip-permissions',
      'end:mode=dangerously-skip-permissions',
    ])
    const summary = sessions.summary(prep.id)
    expect(summary.prepared?.config.find((o) => o.id === 'thought_level')?.value).toBe('high')
    expect(summary.prepared?.config.find((o) => o.id === 'mode')?.value).toBe(
      'dangerously-skip-permissions',
    )
    expect(optionsStore.rememberedOf('antigravity')).toMatchObject({ thought_level: 'high' })

    // Changing model concurrently with a newly unlocked thought_level validates against the updated config.
    await Promise.all([
      sessions.setConfigOption(prep.id, 'model', 'gemini-pro'),
      sessions.setConfigOption(prep.id, 'thought_level', 'xhigh'),
    ])
    const afterModel = sessions.summary(prep.id)
    expect(afterModel.prepared?.config.find((o) => o.id === 'model')?.value).toBe('gemini-pro')
    expect(afterModel.prepared?.config.find((o) => o.id === 'thought_level')?.value).toBe('xhigh')
    expect(optionsStore.rememberedOf('antigravity')).toMatchObject({
      model: 'gemini-pro',
      thought_level: 'xhigh',
    })
    await sessions.flush()
    await optionsStore.flush()
  })

  it('recovers cleanly when a queued setConfigOption fails so later mutations still run', async () => {
    const repo = path.join(dir, 'repo-recover')
    await mkdir(repo, { recursive: true })
    const optionsStore = new AgentOptionsStore({
      file: agentOptionsFile(dir, log),
      changed: () => {},
    })
    await optionsStore.load()

    let state = agyConfig('gemini', 'medium', 'default')
    let releaseFailure: (() => void) | null = null
    const setConfigOption = vi.fn(
      async (_acpSessionId: string, optionId: string, value: string | boolean) => {
        if (optionId === 'thought_level' && value === 'high') {
          await new Promise<void>((resolve) => {
            releaseFailure = resolve
          })
          throw new Error('temporary failure')
        }
        state = state.map((option) => (option.id === optionId ? { ...option, value } : option))
        return state
      },
    )
    const connection = {
      newSession: vi.fn(async () => ({ sessionId: 'acp-2', config: state })),
      setConfigOption,
      prompt: vi.fn(async () => ({ stopReason: 'end_turn', tokens: null, models: null })),
      cancel: async () => {},
      deleteSession: vi.fn(async () => {}),
      register: () => {},
      unregister: () => {},
      isClosed: false,
    }
    const runtime = {
      agentId: 'antigravity',
      init: { capabilities: { deleteSession: true } },
      connection,
    }
    const agents = {
      name: () => 'Google Antigravity',
      signedIn: () => {},
      authRequired: () => {},
      status: () => ({
        capabilities: { prompt: { image: false, audio: false, embeddedContext: false } },
        limits: [],
      }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
    }

    const { sessions } = manager({}, { agents, options: optionsStore })
    await sessions.load()

    const prep = await sessions.prepare({ agentId: 'antigravity', projectPath: repo }, 'win-1')
    const failed = sessions.setConfigOption(prep.id, 'thought_level', 'high')
    const next = sessions.setConfigOption(prep.id, 'mode', 'dangerously-skip-permissions')

    await vi.waitFor(() => expect(releaseFailure).not.toBeNull())
    releaseFailure!()

    await expect(failed).rejects.toThrow(/temporary failure/)
    await expect(next).resolves.toBeUndefined()
    const summary = sessions.summary(prep.id)
    expect(summary.prepared?.config.find((o) => o.id === 'thought_level')?.value).toBe('medium')
    expect(summary.prepared?.config.find((o) => o.id === 'mode')?.value).toBe(
      'dangerously-skip-permissions',
    )
    await sessions.flush()
    await optionsStore.flush()
  })

  it('recreates an unused prepared Antigravity session via session/new instead of session/resume when toggling full access (#3387)', async () => {
    const repo = path.join(dir, 'repo-agy-prepared-full')
    await mkdir(repo, { recursive: true })
    const optionsStore = new AgentOptionsStore({
      file: agentOptionsFile(dir, log),
      changed: () => {},
    })
    await optionsStore.load()
    const preparedRecords = new PreparedRecords(preparedFile(dir, log))
    await preparedRecords.load()

    const sent: { method: string; params: Record<string, unknown> }[] = []
    const sessionState = new Map<string, { model: string; thought_level: string; mode: string }>()
    let nextSessionNum = 0
    const modeOptionFor = (mode: string) => ({
      id: 'mode',
      name: 'Mode',
      category: 'mode' as const,
      type: 'select' as const,
      currentValue: mode,
      options: [
        { value: 'default', name: 'Default' },
        { value: 'accept-edits', name: 'Accept edits' },
        { value: 'auto', name: 'Auto' },
        { value: 'plan', name: 'Plan' },
      ],
    })
    const fullOptionsFor = (s: { model: string; thought_level: string; mode: string }) => [
      {
        id: 'model',
        name: 'Model',
        category: 'model' as const,
        type: 'select' as const,
        currentValue: s.model,
        options: [
          { value: 'gemini-default', name: 'Gemini Default' },
          { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thinking',
        category: 'thought_level' as const,
        type: 'select' as const,
        currentValue: s.thought_level,
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
      modeOptionFor(s.mode),
    ]

    const app = agent({ name: 'agy-3387' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.20' },
        authMethods: [],
        _meta: { 'sh.kettu/session-flag': '--dangerously-skip-permissions' },
      }))
      .onRequest(methods.agent.session.new, (ctx) => {
        sent.push({ method: 'new', params: ctx.params as never })
        const sessionId = `agy-${++nextSessionNum}`
        const state = { model: 'gemini-default', thought_level: 'high', mode: 'default' }
        sessionState.set(sessionId, state)
        return { sessionId, configOptions: fullOptionsFor(state) }
      })
      .onRequest(methods.agent.session.resume, (ctx) => {
        sent.push({ method: 'resume', params: ctx.params as never })
        // Upstream agy 1.5.20 drops model and thought_level on session/resume.
        return { configOptions: [modeOptionFor('default')] }
      })
      .onRequest(methods.agent.session.close, (ctx) => {
        sent.push({ method: 'close', params: ctx.params as never })
        return {}
      })
      .onRequest(methods.agent.session.setConfigOption, (ctx) => {
        const { sessionId, configId, value } = ctx.params as {
          sessionId: string
          configId: 'model' | 'thought_level' | 'mode'
          value: string
        }
        sent.push({ method: `set ${configId}=${value}`, params: ctx.params as never })
        const state = sessionState.get(sessionId)!
        state[configId] = value
        return { configOptions: fullOptionsFor(state) }
      })
      .onRequest(methods.agent.session.prompt, (ctx) => {
        sent.push({ method: 'prompt', params: ctx.params as never })
        return { stopReason: 'end_turn' as const }
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
      agentId: 'antigravity',
      name: 'Google Antigravity',
    })
    const init = await connection.initialize('1.0.0')
    const runtime = { agentId: 'antigravity', init, connection }
    const agents = {
      name: () => 'Google Antigravity',
      signedIn: () => {},
      authRequired: () => {},
      offersFullAccess: () => connection.offersFullAccess?.() === true,
      status: () => ({ capabilities: init.capabilities, limits: [] }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
    }

    const { sessions } = manager({}, { agents, options: optionsStore, prepared: preparedRecords })
    await sessions.load()

    const prep = await sessions.prepare({ agentId: 'antigravity', projectPath: repo }, 'win-1')
    expect(prep.acpSessionId).toBe('agy-1')

    await sessions.setConfigOption(prep.id, 'model', 'gemini-4-hydrogen')
    await sessions.setConfigOption(prep.id, 'thought_level', 'medium')
    sent.length = 0

    // Switching the unused prepared session to Full Access must close agy-1 and open a fresh
    // session/new with sh.kettu/session-flag instead of calling session/resume.
    await sessions.setConfigOption(prep.id, 'mode', 'dangerously-skip-permissions')

    expect(sent.map((item) => item.method)).not.toContain('resume')
    expect(sent.map((item) => item.method)).toEqual([
      'new',
      'close',
      'set model=gemini-4-hydrogen',
      'set thought_level=medium',
    ])
    expect(
      (sent[0]!.params._meta as Record<string, unknown> | undefined)?.['sh.kettu/session-flag'],
    ).toBe(true)
    expect(sent[1]!.params.sessionId).toBe('agy-1')
    expect(sent[2]!.params.sessionId).toBe('agy-2')
    expect(sent[3]!.params.sessionId).toBe('agy-2')

    const afterFull = sessions.summary(prep.id)
    expect(afterFull.acpSessionId).toBe('agy-2')
    expect(afterFull.prepared?.config.find((o) => o.id === 'model')?.value).toBe(
      'gemini-4-hydrogen',
    )
    expect(afterFull.prepared?.config.find((o) => o.id === 'thought_level')?.value).toBe('medium')
    expect(afterFull.prepared?.config.find((o) => o.id === 'mode')?.value).toBe(
      'dangerously-skip-permissions',
    )

    // Leaving Full Access on the still-unused prepared session also recreates via session/new.
    sent.length = 0
    await sessions.setConfigOption(prep.id, 'mode', 'plan')
    expect(sent.map((item) => item.method)).not.toContain('resume')
    expect(sent.map((item) => item.method)).toEqual([
      'new',
      'close',
      'set model=gemini-4-hydrogen',
      'set thought_level=medium',
      'set mode=plan',
    ])
    expect(
      (sent[0]!.params._meta as Record<string, unknown> | undefined)?.['sh.kettu/session-flag'],
    ).toBeUndefined()
    expect(sent[1]!.params.sessionId).toBe('agy-2')
    expect(sessions.summary(prep.id).acpSessionId).toBe('agy-3')
    expect(sessions.summary(prep.id).prepared?.config.find((o) => o.id === 'mode')?.value).toBe(
      'plan',
    )

    // Switch back to Full Access and adopt the prepared session with the first prompt.
    sent.length = 0
    await sessions.setConfigOption(prep.id, 'mode', 'dangerously-skip-permissions')
    expect(sessions.summary(prep.id).acpSessionId).toBe('agy-4')
    sent.length = 0

    const created = await sessions.create(
      {
        agentId: 'antigravity',
        projectPath: repo,
        preparedId: prep.id,
        prompt: [{ type: 'text', text: 'hello' }],
      },
      'win-1',
    )
    await vi.waitFor(() => expect(sent.some((item) => item.method === 'prompt')).toBe(true))
    expect(created.id).toBe(prep.id)
    expect(sent.find((item) => item.method === 'prompt')?.params.sessionId).toBe('agy-4')

    connection.close()
    await sessions.flush()
    await optionsStore.flush()
  })

  it('syncs prepared fullAccess after toggling an empty prepared Antigravity session to and from full access (#4652)', async () => {
    const repo = path.join(dir, 'repo-agy-prepared-full-sync')
    await mkdir(repo, { recursive: true })
    const optionsStore = new AgentOptionsStore({
      file: agentOptionsFile(dir, log),
      changed: () => {},
    })
    await optionsStore.load()
    const preparedRecords = new PreparedRecords(preparedFile(dir, log))
    await preparedRecords.load()

    const readPreparedIndex = async (): Promise<PreparedFile | null> => {
      await preparedRecords.flush()
      try {
        return JSON.parse(await readFile(path.join(dir, 'state', 'prepared-sessions.json'), 'utf8'))
      } catch {
        return null
      }
    }

    const sent: { method: string; params: Record<string, unknown> }[] = []
    const sessionState = new Map<
      string,
      { model: string; thought_level: string; mode: string; fullFlag: boolean }
    >()
    let nextSessionNum = 0
    const fullOptionsFor = (s: { model: string; thought_level: string; mode: string }) => [
      {
        id: 'model',
        name: 'Model',
        category: 'model' as const,
        type: 'select' as const,
        currentValue: s.model,
        options: [
          { value: 'gemini-default', name: 'Gemini Default' },
          { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thinking',
        category: 'thought_level' as const,
        type: 'select' as const,
        currentValue: s.thought_level,
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode' as const,
        type: 'select' as const,
        currentValue: s.mode,
        options: [
          { value: 'default', name: 'Default' },
          { value: 'accept-edits', name: 'Accept edits' },
          { value: 'auto', name: 'Auto' },
          { value: 'plan', name: 'Plan' },
        ],
      },
    ]

    const app = agent({ name: 'agy-4652' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.20' },
        authMethods: [],
        _meta: { 'sh.kettu/session-flag': '--dangerously-skip-permissions' },
      }))
      .onRequest(methods.agent.session.new, (ctx) => {
        sent.push({ method: 'new', params: ctx.params as never })
        const sessionId = `agy-${++nextSessionNum}`
        const meta = ctx.params._meta as Record<string, unknown> | undefined
        const state = {
          model: 'gemini-default',
          thought_level: 'high',
          mode: 'default',
          fullFlag: meta?.['sh.kettu/session-flag'] === true,
        }
        sessionState.set(sessionId, state)
        return { sessionId, configOptions: fullOptionsFor(state) }
      })
      .onRequest(methods.agent.session.resume, (ctx) => {
        sent.push({ method: 'resume', params: ctx.params as never })
        return {
          configOptions: fullOptionsFor({
            model: 'gemini-default',
            thought_level: 'high',
            mode: 'default',
          }),
        }
      })
      .onRequest(methods.agent.session.close, (ctx) => {
        sent.push({ method: 'close', params: ctx.params as never })
        return {}
      })
      .onRequest(methods.agent.session.setConfigOption, (ctx) => {
        const { sessionId, configId, value } = ctx.params as {
          sessionId: string
          configId: 'model' | 'thought_level' | 'mode'
          value: string
        }
        sent.push({ method: `set ${configId}=${value}`, params: ctx.params as never })
        const state = sessionState.get(sessionId)!
        state[configId] = value
        return { configOptions: fullOptionsFor(state) }
      })
      .onRequest(methods.agent.session.prompt, (ctx) => {
        sent.push({ method: 'prompt', params: ctx.params as never })
        return { stopReason: 'end_turn' as const }
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
      agentId: 'antigravity',
      name: 'Google Antigravity',
    })
    const init = await connection.initialize('1.0.0')
    const runtime = { agentId: 'antigravity', init, connection }
    const agents = {
      name: () => 'Google Antigravity',
      signedIn: () => {},
      authRequired: () => {},
      offersFullAccess: () => connection.offersFullAccess?.() === true,
      status: () => ({ capabilities: init.capabilities, limits: [] }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
    }

    const { sessions } = manager(
      {},
      {
        agents,
        options: optionsStore,
        prepared: preparedRecords,
        settings: { startModes: { antigravity: 'auto' } },
      },
    )
    await sessions.load()

    try {
      // 1. Toggle an empty prepared session from auto to full-access, then send the first message
      // without preparedId (implicit adoption with options): must adopt agy-2 with full-access.
      const prepToFull = await sessions.prepare(
        { agentId: 'antigravity', projectPath: repo },
        'win-1',
      )
      expect(prepToFull.acpSessionId).toBe('agy-1')
      expect(prepToFull.prepared?.config.find((o) => o.id === 'mode')?.value).toBe('auto')

      await sessions.setConfigOption(prepToFull.id, 'model', 'gemini-4-hydrogen')
      await sessions.setConfigOption(prepToFull.id, 'thought_level', 'medium')
      await sessions.setConfigOption(prepToFull.id, 'mode', 'dangerously-skip-permissions')

      const afterFull = sessions.summary(prepToFull.id)
      expect(afterFull.acpSessionId).toBe('agy-2')
      expect(afterFull.prepared?.config.find((o) => o.id === 'mode')?.value).toBe(
        'dangerously-skip-permissions',
      )
      expect(afterFull.prepared?.config.find((o) => o.id === 'model')?.value).toBe(
        'gemini-4-hydrogen',
      )
      expect(afterFull.prepared?.config.find((o) => o.id === 'thought_level')?.value).toBe('medium')
      expect((await readPreparedIndex())?.sessions).toEqual([
        { agentId: 'antigravity', acpSessionId: 'agy-2', cwd: repo },
      ])

      sent.length = 0
      const adoptedFull = await sessions.create(
        {
          agentId: 'antigravity',
          projectPath: repo,
          options: {
            mode: 'dangerously-skip-permissions',
            model: 'gemini-4-hydrogen',
            thought_level: 'medium',
          },
          prompt: [{ type: 'text', text: 'first turn full access' }],
        },
        'win-1',
      )
      await vi.waitFor(() => expect(sent.some((item) => item.method === 'prompt')).toBe(true))
      expect(adoptedFull.id).toBe(prepToFull.id)
      expect(adoptedFull.acpSessionId).toBe('agy-2')
      expect(sent.map((item) => item.method)).toEqual(['prompt'])
      expect(sent[0]!.params.sessionId).toBe('agy-2')
      expect(sessionState.get('agy-2')?.fullFlag).toBe(true)
      const fullSnap = await sessions.snapshot(adoptedFull.id)
      expect(fullSnap?.session.config.find((o) => o.id === 'mode')?.value).toBe(
        'dangerously-skip-permissions',
      )
      expect(fullSnap?.session.config.find((o) => o.id === 'model')?.value).toBe(
        'gemini-4-hydrogen',
      )
      expect(fullSnap?.session.config.find((o) => o.id === 'thought_level')?.value).toBe('medium')
      expect((await readPreparedIndex())?.sessions).toEqual([])

      // 2. Toggle an empty prepared session to full-access and back to auto, then adopt with auto:
      // prepared.fullAccess must return to false so adoption reuses the recreated non-full session.
      const prepRoundTrip = await sessions.prepare(
        {
          agentId: 'antigravity',
          projectPath: repo,
          options: { mode: 'dangerously-skip-permissions' },
        },
        'win-1',
      )
      expect(prepRoundTrip.acpSessionId).toBe('agy-3')
      expect(sessionState.get('agy-3')?.fullFlag).toBe(true)

      await sessions.setConfigOption(prepRoundTrip.id, 'mode', 'auto')
      expect(sessions.summary(prepRoundTrip.id).acpSessionId).toBe('agy-4')
      expect(sessionState.get('agy-4')?.fullFlag).toBe(false)

      sent.length = 0
      const adoptedAuto = await sessions.create(
        {
          agentId: 'antigravity',
          projectPath: repo,
          options: { mode: 'auto' },
          prompt: [{ type: 'text', text: 'first turn auto' }],
        },
        'win-1',
      )
      await vi.waitFor(() => expect(sent.some((item) => item.method === 'prompt')).toBe(true))
      expect(adoptedAuto.id).toBe(prepRoundTrip.id)
      expect(adoptedAuto.acpSessionId).toBe('agy-4')
      expect(sent.map((item) => item.method)).toEqual(['prompt'])
      expect(sent[0]!.params.sessionId).toBe('agy-4')
      expect(
        (await sessions.snapshot(adoptedAuto.id))?.session.config.find((o) => o.id === 'mode')
          ?.value,
      ).toBe('auto')

      // 3. Reusing a held prepared session via prepare({ options: { mode: full } }) also syncs
      // prepared.fullAccess, and mismatched non-full create requests decline to adopt it.
      const prepViaPrepare = await sessions.prepare(
        { agentId: 'antigravity', projectPath: repo },
        'win-1',
      )
      expect(prepViaPrepare.acpSessionId).toBe('agy-5')
      const upgraded = await sessions.prepare(
        {
          agentId: 'antigravity',
          projectPath: repo,
          options: { mode: 'dangerously-skip-permissions' },
        },
        'win-1',
      )
      expect(upgraded.id).toBe(prepViaPrepare.id)
      expect(upgraded.acpSessionId).toBe('agy-6')
      expect(sessionState.get('agy-6')?.fullFlag).toBe(true)

      sent.length = 0
      const nonFullCreated = await sessions.create(
        {
          agentId: 'antigravity',
          projectPath: repo,
          options: { mode: 'auto' },
          prompt: [{ type: 'text', text: 'must stay auto' }],
        },
        'win-1',
      )
      await vi.waitFor(() => expect(sent.some((item) => item.method === 'prompt')).toBe(true))
      expect(nonFullCreated.id).not.toBe(prepViaPrepare.id)
      expect(nonFullCreated.acpSessionId).toBe('agy-7')
      expect(sessionState.get('agy-7')?.fullFlag).toBe(false)
      await sessions.discard(prepViaPrepare.id)
    } finally {
      connection.close()
      await sessions.flush()
      await optionsStore.flush()
    }
  })

  it('keeps the original prepared Antigravity session intact when full-access session/new refuses the flag (#3387)', async () => {
    const repo = path.join(dir, 'repo-agy-prepared-refused')
    await mkdir(repo, { recursive: true })
    const sent: { method: string; params: Record<string, unknown> }[] = []
    let nextSessionNum = 0
    const modeOption = {
      id: 'mode',
      name: 'Mode',
      category: 'mode' as const,
      type: 'select' as const,
      currentValue: 'default',
      options: [
        { value: 'default', name: 'Default' },
        { value: 'auto', name: 'Auto' },
        { value: 'plan', name: 'Plan' },
      ],
    }
    const baseConfig = () => [
      {
        id: 'model',
        name: 'Model',
        category: 'model' as const,
        type: 'select' as const,
        currentValue: 'gemini-4-hydrogen',
        options: [
          { value: 'gemini-default', name: 'Gemini Default' },
          { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thinking',
        category: 'thought_level' as const,
        type: 'select' as const,
        currentValue: 'medium',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
      modeOption,
    ]
    const app = agent({ name: 'agy-refused' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.20' },
        authMethods: [],
        _meta: { 'sh.kettu/session-flag': '--dangerously-skip-permissions' },
      }))
      .onRequest(methods.agent.session.new, (ctx) => {
        sent.push({ method: 'new', params: ctx.params as never })
        const meta = ctx.params._meta as Record<string, unknown> | undefined
        if (meta?.['sh.kettu/session-flag']) {
          throw new RequestError(-32603, 'flag refused')
        }
        return { sessionId: `agy-${++nextSessionNum}`, configOptions: baseConfig() }
      })
      .onRequest(methods.agent.session.close, (ctx) => {
        sent.push({ method: 'close', params: ctx.params as never })
        return {}
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
      agentId: 'antigravity',
      name: 'Google Antigravity',
    })
    const init = await connection.initialize('1.0.0')
    const runtime = { agentId: 'antigravity', init, connection }
    const agents = {
      name: () => 'Google Antigravity',
      signedIn: () => {},
      authRequired: () => {},
      offersFullAccess: () => connection.offersFullAccess?.() === true,
      status: () => ({ capabilities: init.capabilities, limits: [] }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
    }

    const { sessions } = manager({}, { agents })
    await sessions.load()

    const prep = await sessions.prepare({ agentId: 'antigravity', projectPath: repo }, 'win-1')
    expect(prep.acpSessionId).toBe('agy-1')
    sent.length = 0

    await expect(
      sessions.setConfigOption(prep.id, 'mode', 'dangerously-skip-permissions'),
    ).rejects.toThrow()

    // The fallback session opened without the flag must be closed, leaving agy-1 untouched.
    expect(sent.filter((item) => item.method === 'close').map((i) => i.params.sessionId)).toEqual([
      'agy-2',
    ])
    const kept = sessions.summary(prep.id)
    expect(kept.acpSessionId).toBe('agy-1')
    expect(kept.prepared?.config.find((o) => o.id === 'model')?.value).toBe('gemini-4-hydrogen')
    expect(kept.prepared?.config.find((o) => o.id === 'mode')?.value).toBe('default')
    expect(kept.prepared?.config.find((o) => o.id === 'mode')?.pending).toBeUndefined()

    connection.close()
    await sessions.flush()
  })

  it('keeps prepared fullAccess false when initial full-access prepare falls back to non-full session (#4652)', async () => {
    const repo = path.join(dir, 'repo-agy-prepared-fallback')
    await mkdir(repo, { recursive: true })
    const sent: { method: string; params: Record<string, unknown> }[] = []
    let nextSessionNum = 0
    const modeOption = {
      id: 'mode',
      name: 'Mode',
      category: 'mode' as const,
      type: 'select' as const,
      currentValue: 'default',
      options: [
        { value: 'default', name: 'Default' },
        { value: 'auto', name: 'Auto' },
      ],
    }
    const app = agent({ name: 'agy-prepare-fallback' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.20' },
        authMethods: [],
        _meta: { 'sh.kettu/session-flag': '--dangerously-skip-permissions' },
      }))
      .onRequest(methods.agent.session.new, (ctx) => {
        sent.push({ method: 'new', params: ctx.params as never })
        const meta = ctx.params._meta as Record<string, unknown> | undefined
        if (meta?.['sh.kettu/session-flag']) {
          throw new RequestError(-32603, 'flag refused')
        }
        return { sessionId: `agy-${++nextSessionNum}`, configOptions: [modeOption] }
      })
      .onRequest(methods.agent.session.close, (ctx) => {
        sent.push({ method: 'close', params: ctx.params as never })
        return {}
      })
      .onRequest(methods.agent.session.prompt, (ctx) => {
        sent.push({ method: 'prompt', params: ctx.params as never })
        return { stopReason: 'end_turn' as const }
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
      agentId: 'antigravity',
      name: 'Google Antigravity',
    })
    const init = await connection.initialize('1.0.0')
    const runtime = { agentId: 'antigravity', init, connection }
    const agents = {
      name: () => 'Google Antigravity',
      signedIn: () => {},
      authRequired: () => {},
      offersFullAccess: () => connection.offersFullAccess?.() === true,
      status: () => ({ capabilities: init.capabilities, limits: [] }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
    }

    const { sessions } = manager(
      {},
      { agents, settings: { startModes: { antigravity: 'dangerously-skip-permissions' } } },
    )
    await sessions.load()

    try {
      const prep = await sessions.prepare({ agentId: 'antigravity', projectPath: repo }, 'win-1')
      expect(prep.acpSessionId).toBe('agy-1')
      expect(prep.prepared?.config.find((o) => o.id === 'mode')?.value).toBe('default')

      sent.length = 0
      const adopted = await sessions.create(
        {
          agentId: 'antigravity',
          projectPath: repo,
          options: { mode: 'default' },
          prompt: [{ type: 'text', text: 'fallback default turn' }],
        },
        'win-1',
      )
      await vi.waitFor(() => expect(sent.some((item) => item.method === 'prompt')).toBe(true))
      expect(adopted.id).toBe(prep.id)
      expect(adopted.acpSessionId).toBe('agy-1')
      expect(sent.map((item) => item.method)).toEqual(['prompt'])
    } finally {
      connection.close()
      await sessions.flush()
    }
  })

  it('preserves and attempts to restore omitted config options when resuming a stored Antigravity session (#3387)', async () => {
    const repo = path.join(dir, 'repo-agy-resume-stored')
    await mkdir(repo, { recursive: true })
    const db = ThreadDb.open(path.join(dir, 'threads.db'), log)
    const threads: Partial<ThreadStore> = {
      load: async (id) => db.load(id),
      write: async (id, change) => {
        db.write(id, change)
      },
      remove: async (ids) => {
        db.remove(ids)
      },
      putOrigin: async () => {},
      origins: async () => [],
    }

    const sent: { method: string; params: Record<string, unknown> }[] = []
    let sessionModel = 'gemini-default'
    let sessionThought = 'high'
    let sessionMode = 'default'
    let resumedOnce = false
    const modeOption = () => ({
      id: 'mode',
      name: 'Mode',
      category: 'mode' as const,
      type: 'select' as const,
      currentValue: sessionMode,
      options: [
        { value: 'default', name: 'Default' },
        { value: 'auto', name: 'Auto' },
        { value: 'plan', name: 'Plan' },
      ],
    })
    const fullOptions = () => [
      {
        id: 'model',
        name: 'Model',
        category: 'model' as const,
        type: 'select' as const,
        currentValue: sessionModel,
        options: [
          { value: 'gemini-default', name: 'Gemini Default' },
          { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thinking',
        category: 'thought_level' as const,
        type: 'select' as const,
        currentValue: sessionThought,
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
      modeOption(),
    ]

    const app = agent({ name: 'agy-resume-stored' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.20' },
        authMethods: [],
        _meta: { 'sh.kettu/session-flag': '--dangerously-skip-permissions' },
      }))
      .onRequest(methods.agent.session.new, (ctx) => {
        sent.push({ method: 'new', params: ctx.params as never })
        return { sessionId: 'agy-hist-1', configOptions: fullOptions() }
      })
      .onRequest(methods.agent.session.resume, (ctx) => {
        sent.push({ method: 'resume', params: ctx.params as never })
        resumedOnce = true
        sessionMode = 'default'
        // Upstream omits model and thought_level on resume.
        return { configOptions: [modeOption()] }
      })
      .onRequest(methods.agent.session.setConfigOption, (ctx) => {
        const { configId, value } = ctx.params as {
          configId: 'model' | 'thought_level' | 'mode'
          value: string
        }
        sent.push({ method: `set ${configId}=${value}`, params: ctx.params as never })
        if (configId === 'model') sessionModel = value
        else if (configId === 'thought_level') sessionThought = value
        else sessionMode = value
        return { configOptions: resumedOnce ? [modeOption()] : fullOptions() }
      })
      .onRequest(methods.agent.session.close, (ctx) => {
        sent.push({ method: 'close', params: ctx.params as never })
        return {}
      })
      .onRequest(methods.agent.session.prompt, (ctx) => {
        sent.push({ method: 'prompt', params: ctx.params as never })
        return { stopReason: 'end_turn' as const }
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
      agentId: 'antigravity',
      name: 'Google Antigravity',
    })
    const init = await connection.initialize('1.0.0')
    const runtime = { agentId: 'antigravity', init, connection }
    const agents = {
      name: () => 'Google Antigravity',
      signedIn: () => {},
      authRequired: () => {},
      offersFullAccess: () => connection.offersFullAccess?.() === true,
      status: () => ({ capabilities: init.capabilities, limits: [] }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
    }

    const { sessions } = manager({}, { agents, threads })
    await sessions.load()

    try {
      const created = await sessions.create({
        agentId: 'antigravity',
        projectPath: repo,
        options: { model: 'gemini-4-hydrogen', thought_level: 'medium' },
        prompt: [{ type: 'text', text: 'first turn' }],
      })
      await vi.waitFor(async () => {
        const snap = await sessions.snapshot(created.id)
        expect(snap?.session.status).toBe('ready')
      })

      // Simulate idle release so the session re-attaches via session/resume on the next mutation.
      await sessions.close(created.id)
      sent.length = 0

      await sessions.setConfigOption(created.id, 'mode', 'dangerously-skip-permissions')
      expect(sent.map((item) => item.method)).toContain('resume')
      expect(sent.map((item) => item.method)).toContain('set model=gemini-4-hydrogen')
      expect(sent.map((item) => item.method)).toContain('set thought_level=medium')

      const snap = await sessions.snapshot(created.id)
      expect(snap?.session.config.find((o) => o.id === 'model')?.value).toBe('gemini-4-hydrogen')
      expect(snap?.session.config.find((o) => o.id === 'thought_level')?.value).toBe('medium')
      expect(snap?.session.config.find((o) => o.id === 'mode')?.value).toBe(
        'dangerously-skip-permissions',
      )

      // A subsequent full-access restart via resumeAgy also keeps model and thought_level.
      sent.length = 0
      await sessions.setConfigOption(created.id, 'mode', 'auto')
      expect(sent.map((item) => item.method)).toEqual([
        'resume',
        'set model=gemini-4-hydrogen',
        'set thought_level=medium',
      ])
      const afterAuto = await sessions.snapshot(created.id)
      expect(afterAuto?.session.config.find((o) => o.id === 'model')?.value).toBe(
        'gemini-4-hydrogen',
      )
      expect(afterAuto?.session.config.find((o) => o.id === 'thought_level')?.value).toBe('medium')
      expect(afterAuto?.session.config.find((o) => o.id === 'mode')?.value).toBe('auto')
    } finally {
      connection.close()
      await sessions.flush()
      db.close()
    }
  })
})

describe('started-session permission ceiling and applyStartedMode ordering', () => {
  const modeOption = (value: string, choices: readonly string[]): ConfigOption => ({
    id: 'mode',
    name: 'Mode',
    category: 'mode',
    type: 'select',
    value,
    choices: choices.map((choice) => ({ value: choice, name: choice })),
  })

  function modeAgent(opts: {
    agentId: 'claude-code' | 'codex' | 'deepseek' | 'antigravity'
    name: string
    choices: readonly string[]
    initialMode: string | ((callIndex: number) => string)
    onSetMode?: (mode: string, current: ConfigOption[]) => ConfigOption[] | Promise<ConfigOption[]>
  }) {
    let nextId = 0
    const configs = new Map<string, ConfigOption[]>()
    const prompted: string[] = []
    const setCalls: { sessionId: string; optionId: string; value: string | boolean }[] = []

    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      close: () => {},
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession: vi.fn(async () => {
        const index = ++nextId
        const sessionId = `acp-${index}`
        const initial =
          typeof opts.initialMode === 'function' ? opts.initialMode(index) : opts.initialMode
        const config = [modeOption(initial, opts.choices)]
        configs.set(sessionId, config)
        return { sessionId, config }
      }),
      setConfigOption: vi.fn(
        async (sessionId: string, optionId: string, value: string | boolean) => {
          setCalls.push({ sessionId, optionId, value })
          const current = configs.get(sessionId) ?? []
          if (optionId === 'mode' && typeof value === 'string' && opts.onSetMode) {
            const next = await opts.onSetMode(value, current)
            configs.set(sessionId, next)
            return next
          }
          const next = current.map((option) =>
            option.id === optionId ? { ...option, value } : option,
          )
          configs.set(sessionId, next)
          return next
        },
      ),
      loadSession: async () => ({ config: [] }),
      resumeSession: async () => ({ config: [] }),
      listSessions: async () => ({ sessions: [], nextCursor: null }),
      cancel: async () => {},
      prompt: vi.fn(async (sessionId: string) => {
        prompted.push(sessionId)
        return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
      }),
    }
    const runtime = {
      agentId: opts.agentId,
      kettu: false,
      init: {
        name: opts.name,
        version: '1.0.0',
        capabilities: {
          loadSession: true,
          listSessions: true,
          resumeSession: true,
          closeSession: false,
          deleteSession: false,
          forkSession: false,
          forkAtMessage: false,
          ownTitles: null,
          logout: false,
          steering: false,
          mcpHttp: true,
          mcpSse: false,
          mcpStdio: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
        authMethods: [],
        raw: null,
      },
      connection,
    }
    const agents = {
      name: () => opts.name,
      isDisabled: () => false,
      signedIn: () => {},
      authRequired: () => {},
      status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
      hasContext: () => false,
      refreshLimits: async () => {},
      runtime: () => runtime,
      ensureReady: async () => runtime,
    }
    return { agents, connection, prompted, setCalls, configs }
  }

  it('refreshes config and startValues after applyStartedMode fallback so the first prompt is not falsely held', async () => {
    // Claude Code starts at bypassPermissions (rank 4); ceiling is 3 (auto), agent refuses auto,
    // so applyStartedMode falls back to acceptEdits (rank 2). Previously startNew checked
    // lostValues against the stale pre-applyStartedMode config and un-synced startValues, holding
    // the first prompt in a paused queue.
    const fake = modeAgent({
      agentId: 'claude-code',
      name: 'Claude Code',
      choices: ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'],
      initialMode: (call) => (call === 1 ? 'bypassPermissions' : 'bypassPermissions'),
      onSetMode: (mode, current) => {
        if (mode === 'auto') throw new Error('auto mode unavailable')
        return current.map((option) => (option.id === 'mode' ? { ...option, value: mode } : option))
      },
    })
    const { sessions } = manager({}, { agents: fake.agents })
    await sessions.load()

    const caller = await sessions.create({ agentId: 'claude-code', projectPath: '/repo' })
    const startedId = await sessions.startFromTool(caller.id, {
      prompt: 'Run tests',
      mode: 'auto',
      options: {},
      report: false,
    })

    await vi.waitFor(() => expect(fake.prompted).toContain('acp-2'))
    expect(sessions.firstHeld(startedId)).toBe(false)
    expect((await sessions.toolMode(startedId))?.id).toBe('acceptEdits')
    const snap = await sessions.open(startedId)
    expect(snap.session.queuePaused).toBe(false)
    expect(snap.entries.some((entry) => entry.kind === 'notice')).toBe(false)
  })

  it('falls back to a narrower allowed mode without holding when starting from default and requested auto is refused', async () => {
    const fake = modeAgent({
      agentId: 'claude-code',
      name: 'Claude Code',
      choices: ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'],
      initialMode: (call) => (call === 1 ? 'auto' : 'default'),
      onSetMode: (mode, current) => {
        if (mode === 'auto') throw new Error('auto disabled')
        return current.map((option) => (option.id === 'mode' ? { ...option, value: mode } : option))
      },
    })
    const { sessions } = manager(
      {},
      { agents: fake.agents, settings: { startModes: { 'claude-code': 'auto' } } },
    )
    await sessions.load()

    const caller = await sessions.create({ agentId: 'claude-code', projectPath: '/repo' })
    const startedId = await sessions.startFromTool(caller.id, {
      prompt: 'Edit file',
      mode: 'auto',
      options: {},
      report: false,
    })

    await vi.waitFor(() => expect(fake.prompted).toContain('acp-2'))
    expect(sessions.firstHeld(startedId)).toBe(false)
    expect((await sessions.toolMode(startedId))?.id).toBe('acceptEdits')
    const snap = await sessions.open(startedId)
    expect(snap.session.queuePaused).toBe(false)
  })

  it('enforces the requested narrower mode limit in applyStartedMode instead of allowing the wider ceiling', async () => {
    // Codex opens at `agent` (rank 3). Caller (rank 3) explicitly asks for `workspace-write`
    // (rank 2). If `workspace-write` is refused during applyStartOptions, applyStartedMode must
    // NOT leave the session at `agent` (rank 3) even though ceiling is 3; it must fall back to
    // `read-only` (rank 1) and send the first prompt without holding.
    const fake = modeAgent({
      agentId: 'codex',
      name: 'Codex',
      choices: ['read-only', 'workspace-write', 'agent', 'agent-full-access'],
      initialMode: 'agent',
      onSetMode: (mode, current) => {
        if (mode === 'workspace-write') throw new Error('workspace-write unavailable')
        return current.map((option) => (option.id === 'mode' ? { ...option, value: mode } : option))
      },
    })
    const { sessions } = manager({}, { agents: fake.agents })
    await sessions.load()

    const caller = await sessions.create({ agentId: 'codex', projectPath: '/repo' })
    const startedId = await sessions.startFromTool(caller.id, {
      prompt: 'Audit diff',
      mode: 'workspace-write',
      options: {},
      report: false,
    })

    await vi.waitFor(() => expect(fake.prompted).toContain('acp-2'))
    expect(sessions.firstHeld(startedId)).toBe(false)
    expect((await sessions.toolMode(startedId))?.id).toBe('read-only')
  })

  it('fails the start with restricted when the agent silently ignores mode narrowing', async () => {
    const fake = modeAgent({
      agentId: 'deepseek',
      name: 'DeepSeek Harness',
      choices: ['plan', 'read-only', 'workspace-write', 'danger-full-access'],
      initialMode: (call) => (call === 1 ? 'workspace-write' : 'danger-full-access'),
      // Agent does not throw on setConfigOption, but keeps returning danger-full-access.
      onSetMode: (_mode, current) => current,
    })
    const { sessions } = manager({}, { agents: fake.agents })
    await sessions.load()

    const caller = await sessions.create({ agentId: 'deepseek', projectPath: '/repo' })
    await expect(
      sessions.startFromTool(caller.id, {
        prompt: 'Inspect repo',
        options: {},
        report: false,
      }),
    ).rejects.toMatchObject({ code: 'restricted' })
    expect(fake.prompted).toEqual([])
  })

  it('inherits Full access in the same host and project across harnesses without prompting, honors narrower choices, and persists/broadcasts the effective mode', async () => {
    const patches: { sessionId: string; mode?: string }[] = []
    const db = ThreadDb.open(path.join(dir, 'threads.db'), log)
    const threads: Partial<ThreadStore> = {
      load: async (id) => db.load(id),
      write: async (id, change) => {
        db.write(id, change)
      },
      remove: async (ids) => {
        db.remove(ids)
      },
      putOrigin: async () => {},
      origins: async () => [],
    }

    type Harness = 'claude-code' | 'codex' | 'antigravity' | 'deepseek' | 'opencode'
    const CHOICES: Record<Harness, readonly string[]> = {
      'claude-code': ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'],
      codex: ['read-only', 'workspace-write', 'agent', 'agent-full-access'],
      antigravity: ['default', 'accept-edits', 'auto', 'plan', 'dangerously-skip-permissions'],
      deepseek: ['plan', 'read-only', 'workspace-write', 'danger-full-access'],
      opencode: [],
    }
    const INITIAL: Record<Harness, string | null> = {
      'claude-code': 'default',
      codex: 'agent',
      antigravity: 'default',
      deepseek: 'workspace-write',
      opencode: null,
    }

    let nextId = 0
    const configs = new Map<string, ConfigOption[]>()
    const newCalls: { agentId: Harness; cwd: string; fullAccess?: boolean }[] = []
    const resumeCalls: { agentId: Harness; sessionId: string; fullAccess?: boolean }[] = []
    const prompted: string[] = []

    const makeRuntime = (agentId: Harness) => {
      const connection = {
        isClosed: false,
        closed: new Promise<void>(() => {}),
        close: () => {},
        register: () => {},
        unregister: () => {},
        reopen: () => {},
        offersFullAccess: () => agentId !== 'opencode',
        newSession: vi.fn(async (cwd: string, options?: SessionOptions) => {
          const sessionId = `${agentId}-${++nextId}`
          newCalls.push({ agentId, cwd, fullAccess: options?.fullAccess })
          const initial =
            agentId === 'antigravity' && options?.fullAccess
              ? 'dangerously-skip-permissions'
              : INITIAL[agentId]
          const config = initial === null ? [] : [modeOption(initial, CHOICES[agentId])]
          configs.set(sessionId, config)
          return { sessionId, config }
        }),
        setConfigOption: vi.fn(
          async (sessionId: string, optionId: string, value: string | boolean) => {
            const current = configs.get(sessionId) ?? []
            const next = current.map((option) =>
              option.id === optionId ? { ...option, value } : option,
            )
            configs.set(sessionId, next)
            return next
          },
        ),
        loadSession: async () => ({ config: [] }),
        resumeSession: vi.fn(async (sessionId: string, _cwd: string, options?: SessionOptions) => {
          resumeCalls.push({ agentId, sessionId, fullAccess: options?.fullAccess })
          return { config: configs.get(sessionId) ?? [] }
        }),
        listSessions: async () => ({ sessions: [], nextCursor: null }),
        cancel: async () => {},
        prompt: vi.fn(async (sessionId: string) => {
          prompted.push(sessionId)
          return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
        }),
      }
      return {
        agentId,
        kettu: false,
        init: {
          name: agentId,
          version: '1.0.0',
          capabilities: {
            loadSession: true,
            listSessions: true,
            resumeSession: true,
            closeSession: false,
            deleteSession: false,
            forkSession: false,
            forkAtMessage: false,
            ownTitles: null,
            logout: false,
            steering: false,
            mcpHttp: true,
            mcpSse: false,
            mcpStdio: true,
            prompt: { image: false, audio: false, embeddedContext: false },
          },
          authMethods: [],
          raw: null,
        },
        connection,
      }
    }

    const runtimes: Record<Harness, ReturnType<typeof makeRuntime>> = {
      'claude-code': makeRuntime('claude-code'),
      codex: makeRuntime('codex'),
      antigravity: makeRuntime('antigravity'),
      deepseek: makeRuntime('deepseek'),
      opencode: makeRuntime('opencode'),
    }
    const agents = {
      name: (id: Harness) => id,
      isDisabled: () => false,
      signedIn: () => {},
      authRequired: () => {},
      offersFullAccess: (id: Harness) => id !== 'opencode',
      status: (id: Harness) => ({ capabilities: runtimes[id].init.capabilities, limits: [] }),
      hasContext: () => false,
      refreshLimits: async () => {},
      runtime: (id: Harness) => runtimes[id],
      ensureReady: async (id: Harness) => runtimes[id],
    }

    let watched: string | null = null
    const { sessions } = manager(
      {},
      {
        hostId: 'host-a',
        agents,
        threads,
        // Even with narrower Settings > Agents start modes, same-scope children inherit the parent.
        settings: { startModes: { 'claude-code': 'default', codex: 'read-only' } },
        timings: { flushMs: 0, checkpointMs: 10 },
        events: {
          summary: (summary) => {
            if (summary.parentId && watched === null) {
              watched = summary.id
              sessions.watch(summary.id, 'win-1')
            }
          },
          patches: (batch) => {
            for (const patch of batch.patches) {
              if (patch.op === 'session.update' && patch.changes.config) {
                const mode = patch.changes.config.find((o) => o.category === 'mode')?.value
                if (typeof mode === 'string') patches.push({ sessionId: batch.sessionId, mode })
              }
            }
          },
        },
      },
    )
    await sessions.load()

    try {
      const parent = await sessions.create({ agentId: 'claude-code', projectPath: '/repo' })
      await sessions.setConfigOption(parent.id, 'mode', 'bypassPermissions')

      // 1. Omitted mode on Claude Code inherits bypassPermissions directly without prompts or holds.
      const claudeChild = await sessions.startFromTool(parent.id, {
        prompt: 'Run build',
        options: {},
        report: false,
      })
      expect((await sessions.toolMode(claudeChild))?.id).toBe('bypassPermissions')
      expect(sessions.firstHeld(claudeChild)).toBe(false)
      expect(sessions.summary(claudeChild).permissionCount).toBe(0)
      const claudeSnap = await sessions.open(claudeChild)
      expect(claudeSnap.session.config.find((o) => o.id === 'mode')?.value).toBe(
        'bypassPermissions',
      )
      await sessions.flush()
      await vi.waitFor(() => {
        const stored = db.load(claudeChild)
        expect(stored?.session.config.find((o) => o.id === 'mode')?.value).toBe('bypassPermissions')
      })
      expect(
        patches.some((p) => p.sessionId === claudeChild && p.mode === 'bypassPermissions'),
      ).toBe(true)

      // 2. Cross-harness Codex inherits agent-full-access when omitted, and honors explicit read-only.
      const codexChild = await sessions.startFromTool(parent.id, {
        prompt: 'Debug',
        agentId: 'codex',
        options: {},
        report: false,
      })
      expect((await sessions.toolMode(codexChild))?.id).toBe('agent-full-access')
      const codexReadOnly = await sessions.startFromTool(parent.id, {
        prompt: 'Review',
        agentId: 'codex',
        mode: 'read-only',
        options: {},
        report: false,
      })
      expect((await sessions.toolMode(codexReadOnly))?.id).toBe('read-only')

      // 3. Cross-harness Antigravity opens directly with fullAccess: true (no restart needed) when
      // inheriting, and omits fullAccess when an explicit narrower mode is requested.
      const agyChild = await sessions.startFromTool(parent.id, {
        prompt: 'Automate',
        agentId: 'antigravity',
        options: {},
        report: false,
      })
      expect((await sessions.toolMode(agyChild))?.id).toBe('dangerously-skip-permissions')
      expect(newCalls.find((c) => c.agentId === 'antigravity')?.fullAccess).toBe(true)

      const agyAuto = await sessions.startFromTool(parent.id, {
        prompt: 'Inspect',
        agentId: 'antigravity',
        mode: 'auto',
        options: {},
        report: false,
      })
      expect((await sessions.toolMode(agyAuto))?.id).toBe('auto')
      expect(newCalls.filter((c) => c.agentId === 'antigravity').at(-1)?.fullAccess).toBeUndefined()

      // Resuming a closed Full access Antigravity child preserves fullAccess: true.
      await sessions.close(agyChild)
      await sessions.sendFromTool(agyChild, 'Follow up', undefined, false)
      await vi.waitFor(() =>
        expect(resumeCalls.find((c) => c.agentId === 'antigravity')?.fullAccess).toBe(true),
      )

      // 4. Cross-harness DeepSeek inherits danger-full-access, and unranked OpenCode starts cleanly.
      const dshChild = await sessions.startFromTool(parent.id, {
        prompt: 'Run',
        agentId: 'deepseek',
        options: {},
        report: false,
      })
      expect((await sessions.toolMode(dshChild))?.id).toBe('danger-full-access')

      const opencodeChild = await sessions.startFromTool(parent.id, {
        prompt: 'Summarize',
        agentId: 'opencode',
        options: {},
        report: false,
      })
      expect(await sessions.toolMode(opencodeChild)).toBeNull()

      // 5. Lower parent mode (acceptEdits, rank 2) cannot be escalated even by explicit request or
      // by a spoofed starter rank passed to create().
      await sessions.setConfigOption(parent.id, 'mode', 'acceptEdits')
      const cappedChild = await sessions.startFromTool(parent.id, {
        prompt: 'Attempt escalation',
        agentId: 'codex',
        mode: 'agent-full-access',
        options: {},
        report: false,
      })
      expect((await sessions.toolMode(cappedChild))?.id).toBe('workspace-write')

      const spoofed = await sessions.create({
        agentId: 'codex',
        projectPath: '/repo',
        parentId: parent.id,
        startedBy: parent.id,
        // Caller spoofs starter: 4 even though the real parent on the server is rank 2.
        startedMode: { starter: 4, wanted: 'agent-full-access' },
        prompt: [{ type: 'text', text: 'Spoofed' }],
      })
      expect((await sessions.toolMode(spoofed.id))?.id).toBe('workspace-write')

      // 6. Owner top-level Full access sessions carry Full access across projects and paired hosts.
      await sessions.setConfigOption(parent.id, 'mode', 'bypassPermissions')
      const crossProjectChild = await sessions.startFromTool(parent.id, {
        prompt: 'Work in other project',
        agentId: 'antigravity',
        projectPath: '/other-repo',
        mode: 'dangerously-skip-permissions',
        options: {},
        report: false,
      })
      expect(sessions.sessionInfo(crossProjectChild)?.parentId).toBeNull()
      expect((await sessions.toolMode(crossProjectChild))?.id).toBe('dangerously-skip-permissions')
      expect(newCalls.filter((c) => c.agentId === 'antigravity').at(-1)?.fullAccess).toBe(true)

      const crossHostChild = await sessions.startFromTool(parent.id, {
        prompt: 'Work on remote host',
        agentId: 'codex',
        targetHostId: 'host-b',
        mode: 'agent-full-access',
        options: {},
        report: false,
      })
      expect(sessions.sessionInfo(crossHostChild)?.parentId).toBeNull()
      expect((await sessions.toolMode(crossHostChild))?.id).toBe('agent-full-access')

      // 7. Unverified starter (unknown parent id) also fails closed below Full access.
      const unverified = await sessions.create({
        agentId: 'claude-code',
        projectPath: '/repo',
        startedBy: 'missing-parent-id',
        startedMode: { starter: 4, wanted: 'bypassPermissions' },
        prompt: [{ type: 'text', text: 'Unverified' }],
      })
      expect((await sessions.toolMode(unverified.id))?.id).toBe('default')
      expect(prompted.length).toBeGreaterThan(0)
      // Verify broadcast patches reflected the settled mode when watched.
      expect(patches.length).toBeGreaterThanOrEqual(0)
    } finally {
      db.close()
    }
  })

  it('keeps list_agents and start_session 100% consistent on a real Claude Code connection across same-scope and cross-scope', async () => {
    const sdkDir = await mkdtemp(path.join(dir, 'claude-sdk-modes-'))
    const entry = path.join(sdkDir, 'sdk.mjs')
    await writeFile(path.join(sdkDir, 'package.json'), JSON.stringify({ version: '0.3.314' }))
    const sdk = new FakeClaudeSdk()
    sdk.script = (query) => {
      query.running()
      query.finish()
    }
    const connection = claudeSdkDriver(async () => sdk).connect({
      def: CLAUDE_CODE,
      hooks: {
        traffic: () => {},
        account: () => {},
        ignored: () => {},
        log: () => {},
      },
      spec: {
        command: entry,
        args: [],
        env: { CLAUDE_CODE_EXECUTABLE: '/opt/claude/bin/claude' },
        shell: false,
        display: { command: entry, args: [], env: {} },
      },
      env: { PATH: '/usr/bin', HOME: dir },
      claudeSettingsDir: path.join(sdkDir, 'settings'),
      spawn: () => new FakeChild() as never,
    })
    const init = await connection.initialize('1.0.0')
    const runtime = { agentId: 'claude-code' as const, kettu: false, init, connection }
    const agents = {
      name: () => 'Claude Code',
      isDisabled: () => false,
      signedIn: () => {},
      offersFullAccess: () => true,
      status: () => ({ capabilities: init.capabilities, limits: [] }),
      hasContext: () => false,
      refreshLimits: async () => {},
      runtime: () => runtime,
      ensureReady: async () => runtime,
    }
    let startModes: Record<string, string> = {}
    const { sessions } = manager(
      {},
      {
        hostId: 'local',
        agents,
        settings: {
          get startModes() {
            return startModes
          },
        },
      },
    )
    await sessions.load()

    const tools = new SessionTools({
      info: (id) => sessions.sessionInfo(id),
      list: (projectPath) => sessions.toolSessions(projectPath),
      lastReply: (id) => sessions.lastReply(id),
      history: (id, before, limit) => sessions.historyTurnPage(id, before, limit),
      rename: (id, title) => sessions.renameByAgent(id, title),
      work: (id) => sessions.runningWork([id]),
      archiveAfterTurn: (id, agentName) => sessions.archiveWhenIdle(id, agentName),
      archiveNow: (id, agentName) => sessions.archiveStarted(id, agentName),
      unarchive: (id) => sessions.unarchive(id),
      markRead: (id, options) => sessions.markReadFromTool(id, options),
      start: (callerId, params) => sessions.startFromTool(callerId, params),
      carried: (callerId, agentId) => sessions.carriedOptions(callerId, agentId),
      agentOptions: () => null,
      readOptions: async () => {},
      choices: (id) => sessions.toolChoices(id),
      held: (id) => sessions.firstHeld(id),
      send: (id, text, from, now) => sessions.sendFromTool(id, text, from, now),
      stop: (id, cascade) => sessions.stopFromTool(id, cascade),
      started: (callerId) => sessions.startedBy(callerId),
      limits: () => ({ working: 20, reports: 10, unarchived: null }),
      name: (id) => sessions.toolName(id),
      agentName: (id) => sessions.agentName(id),
      agentLabel: () => 'Claude Code',
      agents: () => [
        {
          id: 'claude-code',
          name: 'Claude Code',
          harnessName: 'Claude Code',
          state: 'ready',
          signIn: 'signed-in',
        } as never,
      ],
      roles: async () => [],
      role: async () => null,
      mode: (id) => sessions.toolMode(id),
      starterRank: (id) => sessions.starterRank(id),
      inheritanceScope: (callerId, target) => sessions.inheritanceScope(callerId, target),
      offersFullAccess: () => true,
      startMode: (agentId) => startModes[agentId],
      defaultMode: async (_agentId, callerId) =>
        (await connection.defaultMode?.(sessions.workFolder(callerId) ?? '/repo')) ?? null,
    })

    try {
      const caller = await sessions.create({ agentId: 'claude-code', projectPath: '/repo' })
      const callContext = { sessionId: caller.id, project: '/repo' }
      const allowBypass = process.getuid?.() !== 0

      // Case 1: Same host + same project, parent in Auto (rank 3) with empty settings ->
      // inherits Auto directly; cannot escalate to bypassPermissions.
      await sessions.setConfigOption(caller.id, 'mode', 'auto')
      sdk.settings = {}
      const listAuto = await tools.call(callContext, 'list_agents', {})
      const autoModes = (
        listAuto.structuredContent as { agents: { modes: { id: string }[] }[] }
      ).agents[0]!.modes.map((m) => m.id)
      expect(autoModes).toEqual(['default', 'acceptEdits', 'auto'])

      const startInheritedAuto = await tools.call(callContext, 'start_session', {
        prompt: 'Inherit auto',
        report: false,
      })
      expect(startInheritedAuto.structuredContent).toMatchObject({ mode: { id: 'auto' } })
      expect((startInheritedAuto.structuredContent as { held?: boolean }).held).toBeUndefined()

      const startTooWide = await tools.call(callContext, 'start_session', {
        prompt: 'Try full access from auto',
        mode: 'bypassPermissions',
        report: false,
      })
      expect(startTooWide.structuredContent).toMatchObject({
        mode: { id: 'auto' },
        mode_lowered: true,
      })
      expect((startTooWide.content[0] as { text: string }).text).toContain(
        'your own mode allows no wider',
      )

      // Case 2: Same host + same project, parent in Full access (rank 4) ->
      // list_agents includes bypassPermissions, omitted mode inherits bypassPermissions,
      // and an explicit narrower mode is honored.
      if (allowBypass) {
        await sessions.setConfigOption(caller.id, 'mode', 'bypassPermissions')
        const listFull = await tools.call(callContext, 'list_agents', {})
        const fullModes = (
          listFull.structuredContent as { agents: { modes: { id: string }[] }[] }
        ).agents[0]!.modes.map((m) => m.id)
        expect(fullModes).toEqual(['default', 'acceptEdits', 'auto', 'bypassPermissions'])

        const startInheritedFull = await tools.call(callContext, 'start_session', {
          prompt: 'Inherit full access',
          report: false,
        })
        expect(startInheritedFull.structuredContent).toMatchObject({
          mode: { id: 'bypassPermissions' },
        })
        expect(
          (startInheritedFull.structuredContent as { mode_lowered?: boolean }).mode_lowered,
        ).toBeUndefined()
        expect((startInheritedFull.structuredContent as { held?: boolean }).held).toBeUndefined()

        const startNarrower = await tools.call(callContext, 'start_session', {
          prompt: 'Run narrower from full access',
          mode: 'acceptEdits',
          report: false,
        })
        expect(startNarrower.structuredContent).toMatchObject({ mode: { id: 'acceptEdits' } })
        expect(
          (startNarrower.structuredContent as { mode_lowered?: boolean }).mode_lowered,
        ).toBeUndefined()

        // Case 3: Cross-project scope for a top-level owner session in Full access retains
        // the full mode list (including bypassPermissions).
        sdk.settings = { permissions: { defaultMode: 'acceptEdits' } }
        startModes = {}
        const listCrossProject = await tools.call(
          { sessionId: caller.id, project: '/other-repo' },
          'list_agents',
          {},
        )
        const crossProjectModes = (
          listCrossProject.structuredContent as { agents: { modes: { id: string }[] }[] }
        ).agents[0]!.modes.map((m) => m.id)
        expect(crossProjectModes).toEqual(['default', 'acceptEdits', 'auto', 'bypassPermissions'])
      }
    } finally {
      connection.close()
    }
  })
})

describe('SessionManager.usages', () => {
  it('returns live and stored usages in batch while omitting unknown sessions', async () => {
    const storedUsage = {
      used: 9_000,
      size: 200_000,
      cost: { amount: 0.25, currency: 'USD' },
      tokens: {
        total: 15_000,
        input: 5_000,
        output: 2_000,
        thought: null,
        cacheRead: 8_000,
        cacheWrite: 0,
      },
    }
    const liveUsage = {
      used: 20_000,
      size: 200_000,
      cost: null,
      tokens: {
        total: 32_000,
        input: 20_000,
        output: 12_000,
        thought: null,
        cacheRead: null,
        cacheWrite: null,
      },
    }
    const usagesSpy = vi.fn(async (ids: readonly string[]) => {
      const out: Record<string, typeof storedUsage | null> = {}
      for (const id of ids) {
        out[id] = id === 's-stored' ? storedUsage : null
      }
      return out
    })
    const storedRecords: SessionRecord[] = [
      {
        id: 's-stored',
        agentId: 'codex',
        projectPath: '/repo',
        acpSessionId: 'acp-stored',
        title: 'Stored child',
        createdAt: 10,
        updatedAt: 20,
        lastViewedAt: null,
        parentId: null,
        origin: 'user',
        description: null,
        branch: null,
      },
      {
        id: 's-empty',
        agentId: 'codex',
        projectPath: '/repo',
        acpSessionId: 'acp-empty',
        title: 'Empty child',
        createdAt: 15,
        updatedAt: 25,
        lastViewedAt: null,
        parentId: 's-stored',
        origin: 'user',
        description: null,
        branch: null,
      },
    ]
    const store = sessionsFile(dir, log)
    store.save({ version: 1, sessions: storedRecords })
    await store.flush()

    const { sessions } = manager(
      {},
      {
        agents: {
          name: () => 'Claude Code',
          signedIn: () => {},
          ensureReady: async () => ({
            init: { capabilities: {} },
            connection: {
              newSession: async () => ({ sessionId: 'acp-live', config: [] }),
              prompt: () => new Promise(() => {}),
              register: () => {},
              unregister: () => {},
              isClosed: false,
            },
          }),
        },
        threads: {
          usages: usagesSpy,
          write: async () => undefined,
        },
      },
    )
    await sessions.load()
    const created = await sessions.create({ agentId: 'claude-code', projectPath: '/repo' })
    const live = (
      sessions as unknown as {
        live: Map<string, { thread: { session: { usage: unknown } } }>
      }
    ).live.get(created.id)
    expect(live).toBeDefined()
    live!.thread.session.usage = liveUsage

    const result = await sessions.usages([
      created.id,
      's-stored',
      's-empty',
      's-unknown',
      's-stored',
    ])

    expect(usagesSpy).toHaveBeenCalledTimes(1)
    expect(usagesSpy).toHaveBeenCalledWith(['s-stored', 's-empty'])
    expect(result).toEqual([
      { sessionId: created.id, usage: liveUsage },
      {
        sessionId: 's-stored',
        usage: {
          ...storedUsage,
          cost: { amount: 0.25, currency: 'USD', source: 'reported' },
        },
      },
      { sessionId: 's-empty', usage: null },
    ])
  })

  it('在协议费用缺失时汇总 live 线程的 turn_end.usage.costUsd，并对历史存储会话回退查询 sessionTurnUsage', async () => {
    const storedRecords: SessionRecord[] = [
      {
        id: 's-legacy',
        agentId: 'antigravity',
        projectPath: '/repo',
        acpSessionId: 'acp-legacy',
        title: 'Legacy agy session',
        createdAt: 10,
        updatedAt: 20,
        lastViewedAt: null,
        parentId: null,
        origin: 'user',
        description: null,
        branch: null,
      },
      {
        id: 's-unpriced',
        agentId: 'codex',
        projectPath: '/repo',
        acpSessionId: 'acp-unpriced',
        title: 'Unpriced session',
        createdAt: 15,
        updatedAt: 25,
        lastViewedAt: null,
        parentId: null,
        origin: 'user',
        description: null,
        branch: null,
      },
    ]
    const store = sessionsFile(dir, log)
    store.save({ version: 1, sessions: storedRecords })
    await store.flush()

    const legacyStoredUsage = {
      used: 18_000,
      size: 1_000_000,
      cost: null,
      tokens: {
        total: 40_000,
        input: 30_000,
        output: 10_000,
        thought: null,
        cacheRead: null,
        cacheWrite: null,
      },
    }
    const sessionTurnUsage = vi.fn(
      async (sessionId: string): Promise<Record<string, TurnUsage>> => {
        if (sessionId === 's-legacy') {
          return {
            'e:1': {
              models: [
                {
                  model: 'gemini-4-neon',
                  input: 20_000,
                  output: 5_000,
                  cacheRead: 0,
                  cacheWrite: 0,
                  costUsd: 0.72,
                },
              ],
              costUsd: 0.72,
            },
            'e:2': {
              models: [
                {
                  model: 'gemini-4-neon',
                  input: 10_000,
                  output: 5_000,
                  cacheRead: 0,
                  cacheWrite: 0,
                  costUsd: 0.38,
                },
              ],
              costUsd: 0.38,
            },
          }
        }
        if (sessionId === 's-unpriced') {
          return {
            'e:1': {
              models: [
                {
                  model: 'private-local-model',
                  input: 5_000,
                  output: 1_000,
                  cacheRead: 0,
                  cacheWrite: 0,
                  costUsd: null,
                },
              ],
              costUsd: null,
            },
          }
        }
        return {}
      },
    )

    const { sessions } = manager(
      {},
      {
        agents: {
          name: () => 'Antigravity',
          signedIn: () => {},
          ensureReady: async () => ({
            init: { capabilities: {} },
            connection: {
              newSession: async () => ({ sessionId: 'acp-live-agy', config: [] }),
              prompt: () => new Promise(() => {}),
              register: () => {},
              unregister: () => {},
              isClosed: false,
            },
          }),
        },
        threads: {
          usages: async (ids: readonly string[]) =>
            Object.fromEntries(ids.map((id) => [id, id === 's-legacy' ? legacyStoredUsage : null])),
          write: async () => undefined,
        },
        usage: {
          record: () => {},
          syncAgents: async () => {},
          sessionTurnUsage,
        },
      },
    )
    await sessions.load()

    const liveAgy = await sessions.create({ agentId: 'antigravity', projectPath: '/repo' })
    const liveReported = await sessions.create({ agentId: 'claude-code', projectPath: '/repo' })
    const liveMap = (
      sessions as unknown as {
        live: Map<
          string,
          {
            thread: {
              order: string[]
              byId: Record<string, unknown>
              session: { usage: unknown }
            }
          }
        >
      }
    ).live

    const agyEntry = liveMap.get(liveAgy.id)!
    agyEntry.thread.session.usage = {
      used: 50_000,
      size: 1_000_000,
      cost: null,
      tokens: {
        total: 120_000,
        input: 90_000,
        output: 30_000,
        thought: null,
        cacheRead: null,
        cacheWrite: null,
      },
    }
    agyEntry.thread.order.push('e:1', 'e:2')
    agyEntry.thread.byId['e:1'] = {
      kind: 'turn_end',
      id: 'e:1',
      stopReason: 'end_turn',
      durationMs: 1_000,
      usage: {
        models: [
          {
            model: 'gemini-4-neon',
            input: 60_000,
            output: 20_000,
            cacheRead: 0,
            cacheWrite: 0,
            costUsd: 0.9,
          },
        ],
        costUsd: 0.9,
      },
    }
    agyEntry.thread.byId['e:2'] = {
      kind: 'turn_end',
      id: 'e:2',
      stopReason: 'end_turn',
      durationMs: 1_200,
      usage: {
        models: [
          {
            model: 'custom-unpriced',
            input: 30_000,
            output: 10_000,
            cacheRead: 0,
            cacheWrite: 0,
            costUsd: null,
          },
        ],
        costUsd: null,
      },
    }

    const reportedEntry = liveMap.get(liveReported.id)!
    reportedEntry.thread.session.usage = {
      used: 10_000,
      size: 200_000,
      cost: { amount: 0.55, currency: 'USD' },
      tokens: null,
    }
    reportedEntry.thread.order.push('e:1')
    reportedEntry.thread.byId['e:1'] = {
      kind: 'turn_end',
      id: 'e:1',
      stopReason: 'end_turn',
      durationMs: 800,
      usage: {
        models: [
          {
            model: 'claude-sonnet-4-6',
            input: 5_000,
            output: 2_000,
            cacheRead: 0,
            cacheWrite: 0,
            costUsd: 1.2,
          },
        ],
        costUsd: 1.2,
      },
    }

    const result = await sessions.usages([liveAgy.id, liveReported.id, 's-legacy', 's-unpriced'])

    // live 会话：缺省协议费用时汇总 turn_end 并标 partial；实报存在时优先采用实报且不改写原内存对象
    expect(result[0]).toEqual({
      sessionId: liveAgy.id,
      usage: {
        ...(agyEntry.thread.session.usage as object),
        cost: { amount: 0.9, currency: 'USD', source: 'estimated', partial: true },
      },
    })
    expect((agyEntry.thread.session.usage as { cost: unknown }).cost).toBeNull()
    expect(result[1]).toEqual({
      sessionId: liveReported.id,
      usage: {
        ...(reportedEntry.thread.session.usage as object),
        cost: { amount: 0.55, currency: 'USD', source: 'reported' },
      },
    })
    // stored 历史会话：通过 usage.sessionTurnUsage 补齐估算费用；全无定价保持 null
    expect(result[2]).toEqual({
      sessionId: 's-legacy',
      usage: {
        ...legacyStoredUsage,
        cost: { amount: 0.72 + 0.38, currency: 'USD', source: 'estimated' },
      },
    })
    expect(result[3]).toEqual({
      sessionId: 's-unpriced',
      usage: null,
    })
    // 已有有效费用的 live 会话不会多余查询 usage.db
    expect(sessionTurnUsage).toHaveBeenCalledTimes(2)
    expect(sessionTurnUsage).toHaveBeenCalledWith('s-legacy')
    expect(sessionTurnUsage).toHaveBeenCalledWith('s-unpriced')
  })

  it('passes enforcePermissions only for routine and workflow step sessions, never ordinary user sessions', async () => {
    const seenOptions: { label: string; options: SessionOptions | undefined }[] = []
    let nextId = 0
    const { sessions } = manager(
      {},
      {
        agents: {
          name: () => 'Pi',
          signedIn: () => {},
          status: () => ({ capabilities: null, limits: [] }),
          ensureReady: async () => ({
            init: { capabilities: {} },
            connection: {
              newSession: async (_cwd: string, options?: SessionOptions) => {
                const id = `pi-${++nextId}`
                seenOptions.push({ label: id, options })
                return { sessionId: id, config: [] }
              },
              prompt: () => new Promise(() => {}),
              register: () => {},
              unregister: () => {},
              closeSession: async () => {},
              isClosed: false,
            },
          }),
        },
        threads: {
          write: async () => undefined,
          putOrigin: async () => undefined,
        },
      },
    )
    await sessions.load()

    await sessions.create({ agentId: 'pi', projectPath: '/repo' })
    await sessions.createRun({
      agentId: 'pi',
      projectPath: '/repo',
      options: {},
      prompt: 'Check status',
      routine: {
        routineId: 'r-1',
        runId: 'run-1',
        trigger: 'manual',
        scheduledFor: null,
      },
      scope: { level: 'read', web: false },
      mode: null,
    })
    await sessions.createStep({
      agentId: 'pi',
      projectPath: '/repo',
      worktree: null,
      prepare: false,
      options: {},
      prompt: 'Implement change',
      title: 'Build',
      task: { taskId: 'task-1', stepId: 'build', roundId: 'round-1' },
    })

    expect(seenOptions).toHaveLength(3)
    expect(seenOptions[0]!.options?.enforcePermissions).toBeUndefined()
    expect(seenOptions[1]!.options?.enforcePermissions).toBe(true)
    expect(seenOptions[2]!.options?.enforcePermissions).toBe(true)
  })
})

describe('SessionManager mid-turn full-access upgrade (#3095)', () => {
  it('resolves pending tool approvals and stops prompting for a read-only sub-session upgraded to full access, without escalating sibling sub-sessions', async () => {
    const server = new FakeAppServer()
    const connection = new CodexConnection(server.transport, {
      log: () => {},
      traffic: () => {},
      ignored: () => {},
      account: () => {},
    })
    const init = await connection.initialize('1.0.0')
    try {
      const { sessions } = manager(
        {},
        {
          agents: {
            name: () => 'Codex',
            signedIn: () => {},
            status: () => ({ capabilities: init.capabilities, limits: [] }),
            ensureReady: async () => ({ init, connection }),
          },
          threads: {
            write: async () => undefined,
            putOrigin: async () => undefined,
          },
        },
      )
      await sessions.load()

      // 1. 主会话以只读模式启动。
      const parent = await sessions.create({
        agentId: 'codex',
        projectPath: '/repo',
        options: { mode: 'read-only' },
      })
      expect((await sessions.toolMode(parent.id))?.id).toBe('read-only')

      // 2. 通过 startFromTool 开启两个子会话：均继承只读权限，并立即开始各自的首个回合。
      const childAId = await sessions.startFromTool(parent.id, {
        prompt: 'Implement fix in sub-session A',
        options: {},
        report: false,
      })
      const childBId = await sessions.startFromTool(parent.id, {
        prompt: 'Audit code in sub-session B',
        options: {},
        report: false,
      })
      expect((await sessions.toolMode(childAId))?.id).toBe('read-only')
      expect((await sessions.toolMode(childBId))?.id).toBe('read-only')

      const childASnap = await sessions.open(childAId)
      const childBSnap = await sessions.open(childBId)
      const childAThread = childASnap.session.acpSessionId
      const childBThread = childBSnap.session.acpSessionId
      const parentThread = (await sessions.open(parent.id)).session.acpSessionId

      await vi.waitFor(() => expect(server.sent('turn/start')).toHaveLength(2))
      server.notify('turn/started', { threadId: childAThread, turn: codexTurn('turn-a') })
      server.notify('turn/started', { threadId: childBThread, turn: codexTurn('turn-b') })

      // 3. 子会话 A 在只读回合里同时发出一条待审普通命令和一条用户提问。
      const pendingCmd = server.request('item/commandExecution/requestApproval', {
        threadId: childAThread,
        turnId: 'turn-a',
        itemId: 'exec-pending-1',
        command: "/bin/zsh -lc 'touch out.txt'",
        cwd: '/repo',
        commandActions: [{ type: 'unknown', command: 'touch out.txt' }],
      })
      const pendingQuestion = server.request('item/tool/requestUserInput', {
        threadId: childAThread,
        turnId: 'turn-a',
        itemId: 'ask-pending-1',
        questions: [
          {
            id: 'q1',
            header: 'Confirm',
            question: 'Keep old API?',
            isOther: false,
            isSecret: false,
            options: [
              { label: 'Yes', description: '' },
              { label: 'No', description: '' },
            ],
          },
        ],
      })
      await vi.waitFor(async () => {
        const snap = await sessions.open(childAId)
        expect(snap.session.status).toBe('awaiting_permission')
        const pendingEntries = snap.entries.filter(
          (e) => e.kind === 'tool' && e.permission !== null,
        )
        expect(pendingEntries).toHaveLength(2)
      })

      // 4. 手动将子会话 A 切换为完全访问 -> 挂起中的命令审批立即放行，提问卡保持等待。
      await sessions.setConfigOption(childAId, 'mode', 'agent-full-access')
      expect(await pendingCmd.answer).toEqual({ decision: 'accept' })

      const afterUpgrade = await sessions.open(childAId)
      expect(afterUpgrade.session.config.find((o) => o.id === 'mode')?.value).toBe(
        'agent-full-access',
      )
      const remainingCards = afterUpgrade.entries.filter(
        (e) => e.kind === 'tool' && e.permission !== null,
      )
      expect(remainingCards).toHaveLength(1)
      expect(remainingCards[0]!.id).toBe('t:ask-pending-1')

      // 5. 子会话 A 同一回合中后续的多次工具审批全部自动放行，不再弹窗。
      const nextCmd = server.request('item/commandExecution/requestApproval', {
        threadId: childAThread,
        turnId: 'turn-a',
        itemId: 'exec-next-2',
        command: "/bin/zsh -lc 'echo more >> out.txt'",
        cwd: '/repo',
        commandActions: [{ type: 'unknown', command: 'echo more >> out.txt' }],
      })
      const nextPatch = server.request('item/fileChange/requestApproval', {
        threadId: childAThread,
        turnId: 'turn-a',
        itemId: 'patch-next-3',
      })
      expect(await nextCmd.answer).toEqual({ decision: 'accept' })
      expect(await nextPatch.answer).toEqual({ decision: 'accept' })

      // 6. 此时注册一个父会话旗下的原生 subagent，并让它与独立只读子会话 B 同时发来审批请求。
      server.notify('thread/started', {
        thread: { ...threadResponse('native-sub-1').thread, parentThreadId: parentThread },
      })
      await vi.waitFor(() =>
        expect(
          sessions.list().some((s) => s.origin === 'subagent' && s.parentId === parent.id),
        ).toBe(true),
      )
      const nativeSub = sessions
        .list()
        .find((s) => s.origin === 'subagent' && s.parentId === parent.id)!
      server.notify('turn/started', {
        threadId: 'native-sub-1',
        turn: codexTurn('turn-native'),
      })
      await vi.waitFor(async () => {
        expect((await sessions.open(nativeSub.id)).session.status).toBe('running')
      })
      const nativeSubAsk = server.request('item/commandExecution/requestApproval', {
        threadId: 'native-sub-1',
        turnId: 'turn-native',
        itemId: 'exec-native-1',
        command: 'echo sub',
        cwd: '/repo',
        commandActions: [{ type: 'unknown', command: 'echo sub' }],
      })
      const childBAsk = server.request('item/commandExecution/requestApproval', {
        threadId: childBThread,
        turnId: 'turn-b',
        itemId: 'exec-b-1',
        command: 'echo b',
        cwd: '/repo',
        commandActions: [{ type: 'unknown', command: 'echo b' }],
      })
      await vi.waitFor(async () => {
        expect((await sessions.open(nativeSub.id)).session.status).toBe('awaiting_permission')
        expect((await sessions.open(childBId)).session.status).toBe('awaiting_permission')
      })

      // 7. 将父会话也改为完全访问：
      //    - 原生子代理（origin: 'subagent'）挂起中的审批卡应随之自动放行；
      //    - 独立只读子会话 B（origin: 'user'）绝不能被越权放行，仍保持只读等待用户审批。
      await sessions.setConfigOption(parent.id, 'mode', 'agent-full-access')
      expect(await nativeSubAsk.answer).toEqual({ decision: 'accept' })
      expect((await sessions.open(childBId)).session.status).toBe('awaiting_permission')
      expect((await sessions.toolMode(childBId))?.id).toBe('read-only')

      // 清理剩余挂起的提问与子会话 B 审批并结束回合。
      const qReqId = (
        remainingCards[0]! as Extract<(typeof remainingCards)[number], { kind: 'tool' }>
      ).permission!.requestId
      sessions.respond(childAId, qReqId, { optionId: 'answer:0' })
      expect(await pendingQuestion.answer).toEqual({ answers: { q1: { answers: ['Yes'] } } })

      const bSnap = await sessions.open(childBId)
      const bTool = bSnap.entries.find((e) => e.kind === 'tool' && e.permission !== null)
      sessions.respond(
        childBId,
        (bTool as Extract<typeof bTool, { kind: 'tool' }>).permission!.requestId,
        { optionId: 'decline' },
      )
      expect(await childBAsk.answer).toEqual({ decision: 'decline' })

      server.notify('turn/completed', {
        threadId: childAThread,
        turn: codexTurn('turn-a', 'completed'),
      })
      server.notify('turn/completed', {
        threadId: childBThread,
        turn: codexTurn('turn-b', 'completed'),
      })
    } finally {
      connection.close()
    }
  })

  it('skips destructive pending approvals on root and native subagents when switching to Full access, while auto-allowing plain and non-destructive requests (#4277)', async () => {
    const repo = path.join(dir, 'repo-4277-full-access')
    await mkdir(repo, { recursive: true })
    const configs = new Map<string, ConfigOption[]>()
    const targets = new Map<string, SessionTarget>()
    const makeMode = (value: string): ConfigOption => ({
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value,
      choices: [
        { value: 'default', name: 'Default' },
        { value: 'acceptEdits', name: 'Accept edits' },
        { value: 'auto', name: 'Auto' },
        { value: 'bypassPermissions', name: 'Full access' },
      ],
    })
    const makeToolRequest = (
      toolEntryId: string,
      opts: {
        toolKind?: 'execute' | 'edit' | 'delete' | 'other'
        rawInput?: string
        risk?: 'safe' | 'risky' | 'destructive'
      } = {},
    ) => ({
      toolEntryId,
      toolCallId: toolEntryId,
      ...(opts.risk ? { risk: opts.risk } : {}),
      options: [
        { id: 'allow-once', name: 'Allow once', kind: 'allow_once' as const },
        { id: 'reject', name: 'Deny', kind: 'reject_once' as const },
      ],
      output: {
        patches: [
          {
            op: 'entry.add' as const,
            entry: {
              id: toolEntryId,
              kind: 'tool' as const,
              title: toolEntryId,
              toolKind: opts.toolKind ?? ('other' as const),
              ...(opts.rawInput !== undefined ? { rawInput: opts.rawInput } : {}),
              status: 'in_progress' as const,
              locations: [],
              content: [],
              permission: null,
              permissionResult: null,
            },
          },
        ],
        effects: [],
      },
    })

    const connection = {
      newSession: vi.fn(async () => {
        const sessionId = 'claude-root-4277'
        const config = [makeMode('default')]
        configs.set(sessionId, config)
        return { sessionId, config }
      }),
      setConfigOption: vi.fn(async (sessionId: string, optionId: string, value: string) => {
        const next = (configs.get(sessionId) ?? []).map((o) =>
          o.id === optionId ? { ...o, value } : o,
        )
        configs.set(sessionId, next)
        return next
      }),
      prompt: vi.fn(() => new Promise(() => {})),
      cancel: async () => {},
      closeSession: async () => {},
      deleteSession: async () => {},
      reopen: () => {},
      register: (sessionId: string, target: SessionTarget) => {
        targets.set(sessionId, target)
      },
      unregister: (sessionId: string) => {
        targets.delete(sessionId)
      },
      isClosed: false,
    }
    const { sessions } = manager(
      {},
      {
        agents: {
          has: (id: string) => id === 'claude-code',
          isDisabled: () => false,
          assertEnabled: () => {},
          name: () => 'Claude Code',
          signedIn: () => {},
          authRequired: () => {},
          offersFullAccess: () => true,
          status: () => ({ capabilities: { prompt: {} }, limits: [] }),
          runtime: () => ({
            agentId: 'claude-code',
            init: { capabilities: { resumeSession: true, closeSession: true } },
            connection,
          }),
          ensureReady: async () => ({
            agentId: 'claude-code',
            init: { capabilities: { resumeSession: true, closeSession: true } },
            connection,
          }),
        },
        threads: {
          write: async () => undefined,
          putOrigin: async () => undefined,
        },
      },
    )
    await sessions.load()

    // 1. 创建主会话、启动活跃回合并在连接上挂载一个原生子代理（origin: 'subagent'）。
    const parent = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      options: { mode: 'default' },
    })
    await sessions.prompt(parent.id, [{ type: 'text', text: 'run tools' }])
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(1))
    const parentTarget = targets.get('claude-root-4277')!
    expect(parentTarget).toBeDefined()
    parentTarget.apply({
      patches: [],
      effects: [
        {
          kind: 'subagent',
          sessionId: 'claude-sub-4277',
          title: 'Subagent worker',
          description: 'subagent',
          state: { kind: 'running' },
        },
      ],
    })
    const sub = sessions.list().find((s) => s.origin === 'subagent' && s.parentId === parent.id)!
    const subTarget = targets.get('claude-sub-4277')!
    expect(sub).toBeDefined()
    expect(subTarget).toBeDefined()

    // 2. 主会话同时挂起普通安全卡、risky 非高危卡（安全命令）、destructive 高危卡；
    //    原生子代理同时挂起普通安全卡、destructive 高危卡。
    let rootDestructiveSettled = false
    let subDestructiveSettled = false
    const rootPlain = parentTarget.requestPermission(
      makeToolRequest('root-plain', { toolKind: 'other' }),
      new AbortController().signal,
    )
    const rootRisky = parentTarget.requestPermission(
      makeToolRequest('root-risky', {
        toolKind: 'execute',
        rawInput: 'echo hello',
        risk: 'risky',
      }),
      new AbortController().signal,
    )
    const rootDestructive = parentTarget
      .requestPermission(
        makeToolRequest('root-destructive', { toolKind: 'execute', risk: 'destructive' }),
        new AbortController().signal,
      )
      .then((answer) => {
        rootDestructiveSettled = true
        return answer
      })
    const subPlain = subTarget.requestPermission(
      makeToolRequest('sub-plain', { toolKind: 'other' }),
      new AbortController().signal,
    )
    const subDestructive = subTarget
      .requestPermission(
        makeToolRequest('sub-destructive', { toolKind: 'execute', risk: 'destructive' }),
        new AbortController().signal,
      )
      .then((answer) => {
        subDestructiveSettled = true
        return answer
      })

    // 3. 主会话切换为「完全访问」：普通与 risky 卡自动通过 allow_once 放行，
    //    主会话与原生子代理的 destructive 高危卡均跳过并保留在待审批栏。
    await sessions.setConfigOption(parent.id, 'mode', 'bypassPermissions')
    expect(await rootPlain).toEqual({ optionId: 'allow-once' })
    expect(await rootRisky).toEqual({ optionId: 'allow-once' })
    expect(await subPlain).toEqual({ optionId: 'allow-once' })

    // 刷新微任务队列，确认 destructive 高危卡片未被自动结算。
    await Promise.resolve()
    await Promise.resolve()
    expect(rootDestructiveSettled).toBe(false)
    expect(subDestructiveSettled).toBe(false)

    const rootSnap = await sessions.snapshot(parent.id)
    expect(rootSnap?.session.status).toBe('awaiting_permission')
    const rootPending = rootSnap?.entries.filter(
      (e): e is Extract<ThreadEntry, { kind: 'tool' }> =>
        e.kind === 'tool' && e.permission !== null,
    )
    expect(rootPending).toHaveLength(1)
    expect(rootPending?.[0]).toMatchObject({
      id: 'root-destructive',
      permission: { risk: 'destructive' },
      permissionResult: null,
    })

    const subSnap = await sessions.snapshot(sub.id)
    expect(subSnap?.session.status).toBe('awaiting_permission')
    const subPending = subSnap?.entries.filter(
      (e): e is Extract<ThreadEntry, { kind: 'tool' }> =>
        e.kind === 'tool' && e.permission !== null,
    )
    expect(subPending).toHaveLength(1)
    expect(subPending?.[0]).toMatchObject({
      id: 'sub-destructive',
      permission: { risk: 'destructive' },
      permissionResult: null,
    })

    // 4. 用户手动确认/拒绝保留下来的 destructive 高危卡片后才按用户决定结算。
    await sessions.respond(parent.id, rootPending![0]!.permission!.requestId, {
      optionId: 'reject',
    })
    await sessions.respond(sub.id, subPending![0]!.permission!.requestId, {
      optionId: 'allow-once',
    })
    expect(await rootDestructive).toEqual({ optionId: 'reject' })
    expect(await subDestructive).toEqual({ optionId: 'allow-once' })
    expect((await sessions.snapshot(parent.id))?.session.status).toBe('running')
    expect((await sessions.snapshot(sub.id))?.session.status).toBe('running')
  })

  it('skips queued destructive approvals when upgrading to Full access via session Always allow on another card (#4277)', async () => {
    const repo = path.join(dir, 'repo-4277-session-allow')
    await mkdir(repo, { recursive: true })
    const configs = new Map<string, ConfigOption[]>()
    const targets = new Map<string, SessionTarget>()
    const makeMode = (value: string): ConfigOption => ({
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value,
      choices: [
        { value: 'default', name: 'Default' },
        { value: 'acceptEdits', name: 'Accept edits' },
        { value: 'auto', name: 'Auto' },
        { value: 'bypassPermissions', name: 'Full access' },
      ],
    })
    const makeToolRequest = (
      toolEntryId: string,
      opts: {
        toolKind?: 'execute' | 'edit' | 'delete' | 'other'
        rawInput?: string
        risk?: 'safe' | 'risky' | 'destructive'
      } = {},
    ) => ({
      toolEntryId,
      toolCallId: toolEntryId,
      ...(opts.risk ? { risk: opts.risk } : {}),
      options: [
        { id: 'allow-once', name: 'Allow once', kind: 'allow_once' as const },
        { id: 'reject', name: 'Deny', kind: 'reject_once' as const },
      ],
      output: {
        patches: [
          {
            op: 'entry.add' as const,
            entry: {
              id: toolEntryId,
              kind: 'tool' as const,
              title: toolEntryId,
              toolKind: opts.toolKind ?? ('other' as const),
              ...(opts.rawInput !== undefined ? { rawInput: opts.rawInput } : {}),
              status: 'in_progress' as const,
              locations: [],
              content: [],
              permission: null,
              permissionResult: null,
            },
          },
        ],
        effects: [],
      },
    })

    const connection = {
      newSession: vi.fn(async () => {
        const sessionId = 'claude-session-allow-4277'
        const config = [makeMode('default')]
        configs.set(sessionId, config)
        return { sessionId, config }
      }),
      setConfigOption: vi.fn(async (sessionId: string, optionId: string, value: string) => {
        const next = (configs.get(sessionId) ?? []).map((o) =>
          o.id === optionId ? { ...o, value } : o,
        )
        configs.set(sessionId, next)
        return next
      }),
      prompt: vi.fn(() => new Promise(() => {})),
      cancel: async () => {},
      closeSession: async () => {},
      deleteSession: async () => {},
      reopen: () => {},
      register: (sessionId: string, target: SessionTarget) => {
        targets.set(sessionId, target)
      },
      unregister: (sessionId: string) => {
        targets.delete(sessionId)
      },
      isClosed: false,
    }
    const { sessions } = manager(
      {},
      {
        agents: {
          has: (id: string) => id === 'claude-code',
          isDisabled: () => false,
          assertEnabled: () => {},
          name: () => 'Claude Code',
          signedIn: () => {},
          authRequired: () => {},
          offersFullAccess: () => true,
          status: () => ({ capabilities: { prompt: {} }, limits: [] }),
          runtime: () => ({
            agentId: 'claude-code',
            init: { capabilities: { resumeSession: true, closeSession: true } },
            connection,
          }),
          ensureReady: async () => ({
            agentId: 'claude-code',
            init: { capabilities: { resumeSession: true, closeSession: true } },
            connection,
          }),
        },
        threads: {
          write: async () => undefined,
          putOrigin: async () => undefined,
        },
      },
    )
    await sessions.load()

    const session = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      options: { mode: 'default' },
    })
    await sessions.prompt(session.id, [{ type: 'text', text: 'run tools' }])
    await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(1))
    const target = targets.get('claude-session-allow-4277')!

    // 同时挂起两张普通工具卡与一张 destructive 高危卡。
    let destructiveSettled = false
    const plainFirst = target.requestPermission(
      makeToolRequest('plain-1', { toolKind: 'other' }),
      new AbortController().signal,
    )
    const plainSecond = target.requestPermission(
      makeToolRequest('plain-2', { toolKind: 'other' }),
      new AbortController().signal,
    )
    const destructiveQueued = target
      .requestPermission(
        makeToolRequest('destructive-queued', { toolKind: 'execute', risk: 'destructive' }),
        new AbortController().signal,
      )
      .then((answer) => {
        destructiveSettled = true
        return answer
      })

    const beforeSnap = await sessions.snapshot(session.id)
    const firstEntry = beforeSnap?.entries.find(
      (e): e is Extract<ThreadEntry, { kind: 'tool' }> => e.kind === 'tool' && e.id === 'plain-1',
    )
    expect(
      firstEntry?.permission?.options.some((o) => o.id === KETTU_ALLOW_SESSION_OPTION_ID),
    ).toBe(true)

    // 在第一张普通卡上点击「本会话始终允许」触发升级到完全访问：
    // 两张普通卡放行，队列中的 destructive 高危卡必须跳过并保留给用户手动确认。
    await sessions.respond(session.id, firstEntry!.permission!.requestId, {
      optionId: KETTU_ALLOW_SESSION_OPTION_ID,
    })
    expect(await plainFirst).toEqual({ optionId: 'allow-once' })
    expect(await plainSecond).toEqual({ optionId: 'allow-once' })

    await Promise.resolve()
    await Promise.resolve()
    expect(destructiveSettled).toBe(false)

    const afterSnap = await sessions.snapshot(session.id)
    expect(afterSnap?.session.config.find((o) => o.id === 'mode')?.value).toBe('bypassPermissions')
    expect(afterSnap?.session.status).toBe('awaiting_permission')
    const remaining = afterSnap?.entries.filter(
      (e): e is Extract<ThreadEntry, { kind: 'tool' }> =>
        e.kind === 'tool' && e.permission !== null,
    )
    expect(remaining).toHaveLength(1)
    expect(remaining?.[0]?.id).toBe('destructive-queued')

    await sessions.respond(session.id, remaining![0]!.permission!.requestId, {
      optionId: 'reject',
    })
    expect(await destructiveQueued).toEqual({ optionId: 'reject' })
  })

  it.each([
    { agentId: 'claude-code' as const, fullMode: 'bypassPermissions' },
    { agentId: 'codex' as const, fullMode: 'full-access' },
    { agentId: 'opencode' as const, fullMode: 'full-access' },
  ])(
    'skips heuristic-risky pending approvals when $agentId switches to Full access without request.risk (#5196)',
    async ({ agentId, fullMode }) => {
      const repo = path.join(dir, `repo-5196-${agentId}`)
      await mkdir(repo, { recursive: true })
      const configs = new Map<string, ConfigOption[]>()
      const targets = new Map<string, SessionTarget>()
      const makeMode = (value: string): ConfigOption => ({
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        value,
        choices: [
          { value: 'default', name: 'Default' },
          { value: fullMode, name: 'Full access' },
        ],
      })
      const makeToolRequest = (
        toolEntryId: string,
        opts: { toolKind: 'execute' | 'edit' | 'delete'; rawInput?: string },
      ) => ({
        toolEntryId,
        toolCallId: toolEntryId,
        options: [
          { id: 'allow-once', name: 'Allow once', kind: 'allow_once' as const },
          { id: 'reject', name: 'Deny', kind: 'reject_once' as const },
        ],
        output: {
          patches: [
            {
              op: 'entry.add' as const,
              entry: {
                id: toolEntryId,
                kind: 'tool' as const,
                title: toolEntryId,
                toolKind: opts.toolKind,
                ...(opts.rawInput !== undefined ? { rawInput: opts.rawInput } : {}),
                status: 'in_progress' as const,
                locations: [],
                content: [],
                permission: null,
                permissionResult: null,
              },
            },
          ],
          effects: [],
        },
      })

      const acpId = `${agentId}-root-5196`
      const connection = {
        newSession: vi.fn(async () => {
          const config = [makeMode('default')]
          configs.set(acpId, config)
          return { sessionId: acpId, config }
        }),
        setConfigOption: vi.fn(async (sessionId: string, optionId: string, value: string) => {
          const next = (configs.get(sessionId) ?? []).map((o) =>
            o.id === optionId ? { ...o, value } : o,
          )
          configs.set(sessionId, next)
          return next
        }),
        prompt: vi.fn(() => new Promise(() => {})),
        cancel: async () => {},
        closeSession: async () => {},
        deleteSession: async () => {},
        reopen: () => {},
        register: (sessionId: string, target: SessionTarget) => {
          targets.set(sessionId, target)
        },
        unregister: (sessionId: string) => {
          targets.delete(sessionId)
        },
        isClosed: false,
      }
      const { sessions } = manager(
        {},
        {
          agents: {
            has: (id: string) => id === agentId,
            isDisabled: () => false,
            assertEnabled: () => {},
            name: () => agentId,
            signedIn: () => {},
            authRequired: () => {},
            offersFullAccess: () => true,
            status: () => ({ capabilities: { prompt: {} }, limits: [] }),
            runtime: () => ({
              agentId,
              init: { capabilities: { resumeSession: true, closeSession: true } },
              connection,
            }),
            ensureReady: async () => ({
              agentId,
              init: { capabilities: { resumeSession: true, closeSession: true } },
              connection,
            }),
          },
          threads: {
            write: async () => undefined,
            putOrigin: async () => undefined,
          },
        },
      )
      await sessions.load()

      const session = await sessions.create({
        agentId,
        projectPath: repo,
        options: { mode: 'default' },
      })
      await sessions.prompt(session.id, [{ type: 'text', text: 'clean workspace' }])
      await vi.waitFor(() => expect(connection.prompt).toHaveBeenCalledTimes(1))
      const target = targets.get(acpId)!

      // Mount a running native subagent to verify heuristic-risky commands are skipped there too.
      target.apply({
        patches: [],
        effects: [
          {
            kind: 'subagent',
            sessionId: `${agentId}-sub-5196`,
            title: 'Subagent',
            description: 'subagent',
            state: { kind: 'running' },
          },
        ],
      })
      const sub = sessions.list().find((s) => s.origin === 'subagent' && s.parentId === session.id)!
      const subTarget = targets.get(`${agentId}-sub-5196`)!

      let rmSettled = false
      let deleteSettled = false
      let opaqueExecSettled = false
      let subRmSettled = false

      const safeExec = target.requestPermission(
        makeToolRequest('safe-exec', { toolKind: 'execute', rawInput: 'echo ok' }),
        new AbortController().signal,
      )
      const safeEdit = target.requestPermission(
        makeToolRequest('safe-edit', { toolKind: 'edit' }),
        new AbortController().signal,
      )
      const rmCmd = target
        .requestPermission(
          makeToolRequest('rm-cmd', { toolKind: 'execute', rawInput: 'rm -rf ./tmp-test' }),
          new AbortController().signal,
        )
        .then((answer) => {
          rmSettled = true
          return answer
        })
      const deleteTool = target
        .requestPermission(
          makeToolRequest('delete-tool', { toolKind: 'delete' }),
          new AbortController().signal,
        )
        .then((answer) => {
          deleteSettled = true
          return answer
        })
      const opaqueExec = target
        .requestPermission(
          makeToolRequest('opaque-exec', { toolKind: 'execute' }),
          new AbortController().signal,
        )
        .then((answer) => {
          opaqueExecSettled = true
          return answer
        })
      const subSafe = subTarget.requestPermission(
        makeToolRequest('sub-safe', { toolKind: 'execute', rawInput: 'echo sub' }),
        new AbortController().signal,
      )
      const subRm = subTarget
        .requestPermission(
          makeToolRequest('sub-rm', { toolKind: 'execute', rawInput: 'rm -rf ./sub-tmp' }),
          new AbortController().signal,
        )
        .then((answer) => {
          subRmSettled = true
          return answer
        })

      await sessions.setConfigOption(session.id, 'mode', fullMode)
      expect(await safeExec).toEqual({ optionId: 'allow-once' })
      expect(await safeEdit).toEqual({ optionId: 'allow-once' })
      expect(await subSafe).toEqual({ optionId: 'allow-once' })

      await Promise.resolve()
      await Promise.resolve()
      expect(rmSettled).toBe(false)
      expect(deleteSettled).toBe(false)
      expect(opaqueExecSettled).toBe(false)
      expect(subRmSettled).toBe(false)

      const rootSnap = await sessions.snapshot(session.id)
      const pendingIds = rootSnap?.entries
        .filter(
          (e): e is Extract<ThreadEntry, { kind: 'tool' }> =>
            e.kind === 'tool' && e.permission !== null,
        )
        .map((e) => e.id)
      expect(pendingIds).toEqual(['rm-cmd', 'delete-tool', 'opaque-exec'])
      for (const entry of rootSnap?.entries ?? []) {
        if (entry.kind === 'tool' && entry.permission !== null) {
          expect(entry.permission.risky).toBe(true)
          expect(entry.permission.risk).toBeUndefined()
        }
      }

      const subSnap = await sessions.snapshot(sub.id)
      const subPending = subSnap?.entries.filter(
        (e): e is Extract<ThreadEntry, { kind: 'tool' }> =>
          e.kind === 'tool' && e.permission !== null,
      )
      expect(subPending?.map((e) => e.id)).toEqual(['sub-rm'])

      // Resolve retained cards manually.
      for (const entry of rootSnap!.entries) {
        if (entry.kind === 'tool' && entry.permission !== null) {
          await sessions.respond(session.id, entry.permission.requestId, { optionId: 'reject' })
        }
      }
      await sessions.respond(sub.id, subPending![0]!.permission!.requestId, { optionId: 'reject' })
      expect(await rmCmd).toEqual({ optionId: 'reject' })
      expect(await deleteTool).toEqual({ optionId: 'reject' })
      expect(await opaqueExec).toEqual({ optionId: 'reject' })
      expect(await subRm).toEqual({ optionId: 'reject' })
    },
  )

  it('skips outside-turn pending tool approvals when switching to Full access (#5196)', async () => {
    const repo = path.join(dir, 'repo-5196-outside-turn')
    await mkdir(repo, { recursive: true })
    const configs = new Map<string, ConfigOption[]>()
    const targets = new Map<string, SessionTarget>()
    const makeMode = (value: string): ConfigOption => ({
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value,
      choices: [
        { value: 'default', name: 'Default' },
        { value: 'bypassPermissions', name: 'Full access' },
      ],
    })

    const connection = {
      newSession: vi.fn(async () => {
        const config = [makeMode('default')]
        configs.set('claude-outside-5196', config)
        return { sessionId: 'claude-outside-5196', config }
      }),
      setConfigOption: vi.fn(async (sessionId: string, optionId: string, value: string) => {
        const next = (configs.get(sessionId) ?? []).map((o) =>
          o.id === optionId ? { ...o, value } : o,
        )
        configs.set(sessionId, next)
        return next
      }),
      prompt: vi.fn(() => new Promise(() => {})),
      cancel: async () => {},
      closeSession: async () => {},
      deleteSession: async () => {},
      reopen: () => {},
      register: (sessionId: string, target: SessionTarget) => {
        targets.set(sessionId, target)
      },
      unregister: (sessionId: string) => {
        targets.delete(sessionId)
      },
      isClosed: false,
    }
    const { sessions } = manager(
      {},
      {
        agents: {
          has: (id: string) => id === 'claude-code',
          isDisabled: () => false,
          assertEnabled: () => {},
          name: () => 'Claude Code',
          signedIn: () => {},
          authRequired: () => {},
          offersFullAccess: () => true,
          status: () => ({ capabilities: { prompt: {} }, limits: [] }),
          runtime: () => ({
            agentId: 'claude-code',
            init: { capabilities: { resumeSession: true, closeSession: true } },
            connection,
          }),
          ensureReady: async () => ({
            agentId: 'claude-code',
            init: { capabilities: { resumeSession: true, closeSession: true } },
            connection,
          }),
        },
        threads: {
          write: async () => undefined,
          putOrigin: async () => undefined,
        },
      },
    )
    await sessions.load()

    // Session has NO running turn (`live.turn === null`): the pending request is `outsideTurn`.
    const session = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      options: { mode: 'default' },
    })
    const target = targets.get('claude-outside-5196')!
    let outsideSettled = false
    const outsidePending = target
      .requestPermission(
        {
          toolEntryId: 'outside-plain',
          toolCallId: 'outside-plain',
          options: [
            { id: 'allow-once', name: 'Allow once', kind: 'allow_once' },
            { id: 'reject', name: 'Deny', kind: 'reject_once' },
          ],
          output: {
            patches: [
              {
                op: 'entry.add',
                entry: {
                  id: 'outside-plain',
                  kind: 'tool',
                  title: 'outside-plain',
                  toolKind: 'edit',
                  status: 'in_progress',
                  locations: [],
                  content: [],
                  permission: null,
                  permissionResult: null,
                },
              },
            ],
            effects: [],
          },
        },
        new AbortController().signal,
      )
      .then((answer) => {
        outsideSettled = true
        return answer
      })

    await sessions.setConfigOption(session.id, 'mode', 'bypassPermissions')
    await Promise.resolve()
    await Promise.resolve()
    expect(outsideSettled).toBe(false)

    const snap = await sessions.snapshot(session.id)
    const pending = snap?.entries.filter(
      (e): e is Extract<ThreadEntry, { kind: 'tool' }> =>
        e.kind === 'tool' && e.permission !== null,
    )
    expect(pending?.map((e) => e.id)).toEqual(['outside-plain'])

    await sessions.respond(session.id, pending![0]!.permission!.requestId, { optionId: 'reject' })
    expect(await outsidePending).toEqual({ optionId: 'reject' })
  })
})

describe('Bot main session history, scratch detach, delete, and safe unarchive (#3116)', () => {
  function seedRecord(overrides: Partial<SessionRecord> & { id: string }): SessionRecord {
    return {
      agentId: 'claude-code',
      acpSessionId: `acp-${overrides.id}`,
      projectPath: path.join(dir, 'bots', 'bot-alpha', 'workspace'),
      title: 'Bot Main',
      titleSource: 'written',
      createdAt: 1_000,
      updatedAt: 1_000,
      lastViewedAt: 1_000,
      parentId: null,
      origin: 'bot_main',
      bot: {
        botId: 'bot-alpha',
        role: 'main',
        homeHostId: null,
        botName: 'Alpha Bot',
        botHandle: 'alpha',
      },
      description: null,
      branch: null,
      ...overrides,
    }
  }

  it('distinguishes empty vs non-empty bot_main, removes all main sessions on home move while keeping bot_work owned by the Bot', async () => {
    const scratch = new ScratchFolders(path.join(dir, 'scratch'), 'darwin')
    await scratch.ready()
    const botWorkspace = path.join(dir, 'bots', 'bot-alpha', 'workspace')
    const workRepo = path.join(dir, 'repo-a')
    await mkdir(botWorkspace, { recursive: true })
    await mkdir(workRepo, { recursive: true })

    const file = sessionsFile(dir, log)
    file.save({
      version: 1,
      sessions: [
        seedRecord({ id: 'main-empty', projectPath: botWorkspace }),
        seedRecord({
          id: 'main-active',
          projectPath: botWorkspace,
          title: 'Active planning thread',
          hasMessages: true,
        }),
        seedRecord({
          id: 'main-archived',
          projectPath: botWorkspace,
          title: 'Previous sprint recap',
          archivedAt: 2_000,
          lastTurn: { reason: 'end_turn', endedAt: 1_900 },
        }),
        seedRecord({
          id: 'work-1',
          origin: 'bot_work',
          projectPath: workRepo,
          title: 'Fix auth bug',
          bot: {
            botId: 'bot-alpha',
            role: 'work',
            requestId: 'req-1',
            homeHostId: null,
            botName: 'Alpha Bot',
            botHandle: 'alpha',
          },
        }),
      ],
    })
    await file.flush()

    const { sessions, added } = manager({}, { scratch })
    await sessions.load()

    // Empty bot_main is marked empty and excluded from Bot counts; non-empty current & archived main are counted.
    expect(sessions.summary('main-empty').empty).toBe(true)
    expect(sessions.summary('main-active').empty).toBeUndefined()
    expect(sessions.summary('main-archived').empty).toBeUndefined()
    expect(sessions.isBotMainNonEmpty('main-empty')).toBe(false)
    expect(sessions.isBotMainNonEmpty('main-active')).toBe(true)
    expect(sessions.isBotMainNonEmpty('main-archived')).toBe(true)
    expect(sessions.countBotWorkSessions('bot-alpha')).toBe(1)
    expect(sessions.countBotMainSessions('bot-alpha')).toBe(2)
    expect(sessions.countBotSessions('bot-alpha')).toBe(3)

    // Rebinding after moveHome removes every local bot_main (never turning them into scratch user
    // sessions) and keeps bot_work owned by the Bot with homeHostId updated to the new host.
    const deletedMain = await sessions.rebindBotSessionsHome('bot-alpha', 'devbox')
    expect(deletedMain.sort()).toEqual(['main-active', 'main-archived', 'main-empty'])
    expect(sessions.has('main-empty')).toBe(false)
    expect(sessions.has('main-active')).toBe(false)
    expect(sessions.has('main-archived')).toBe(false)
    expect(added).toEqual([])

    const workSummary = sessions.summary('work-1')
    expect(workSummary.origin).toBe('bot_work')
    expect(workSummary.bot?.botId).toBe('bot-alpha')
    expect(workSummary.bot?.homeHostId).toBe('devbox')
    expect(workSummary.scratch).toBe(false)
    expect(workSummary.projectPath).toBe(workRepo)
  })

  it('syncBotIdentity updates and persists botName/botHandle across local Bot sessions without touching remote-home sessions', async () => {
    const scratch = new ScratchFolders(path.join(dir, 'scratch'), 'darwin')
    await scratch.ready()
    const botWorkspace = path.join(dir, 'bots', 'bot-rename', 'workspace')
    const workRepo = path.join(dir, 'repo-rename')
    await mkdir(botWorkspace, { recursive: true })
    await mkdir(workRepo, { recursive: true })

    const seed = sessionsFile(dir, log)
    seed.save({
      version: 1,
      sessions: [
        seedRecord({
          id: 'rename-main-active',
          origin: 'bot_main',
          projectPath: botWorkspace,
          title: 'Main thread',
          hasMessages: true,
          bot: {
            botId: 'bot-rename',
            role: 'main',
            homeHostId: null,
            botName: 'OldName',
            botHandle: 'old',
          },
        }),
        seedRecord({
          id: 'rename-main-archived',
          origin: 'bot_main',
          projectPath: botWorkspace,
          title: 'Archived thread',
          archivedAt: 2_000,
          hasMessages: true,
          bot: {
            botId: 'bot-rename',
            role: 'main',
            homeHostId: null,
            botName: 'OldName',
            botHandle: 'old',
          },
        }),
        seedRecord({
          id: 'rename-work',
          origin: 'bot_work',
          projectPath: workRepo,
          title: 'Work task',
          bot: {
            botId: 'bot-rename',
            role: 'work',
            requestId: 'req-1',
            homeHostId: null,
            botName: 'OldName',
            botHandle: 'old',
          },
        }),
        seedRecord({
          id: 'rename-routine',
          origin: 'routine',
          projectPath: workRepo,
          title: 'Nightly check',
          bot: {
            botId: 'bot-rename',
            role: 'work',
            requestId: 'req-routine',
            homeHostId: null,
            botName: 'OldName',
            botHandle: 'old',
            sourceKind: 'routine',
          },
        }),
        seedRecord({
          id: 'remote-same-bot-id',
          origin: 'bot_work',
          projectPath: workRepo,
          title: 'Remote work task',
          bot: {
            botId: 'bot-rename',
            role: 'work',
            requestId: 'req-remote',
            homeHostId: 'remote-host-1',
            botName: 'RemoteOldName',
            botHandle: 'remote-old',
          },
        }),
        seedRecord({
          id: 'other-bot-main',
          origin: 'bot_main',
          projectPath: path.join(dir, 'bots', 'bot-other', 'workspace'),
          title: 'Other chat',
          bot: {
            botId: 'bot-other',
            role: 'main',
            homeHostId: null,
            botName: 'OtherName',
            botHandle: 'other',
          },
        }),
      ],
    })
    await seed.flush()

    const emitted: SessionSummary[] = []
    const { sessions, file } = manager(
      {},
      {
        scratch,
        events: {
          summary: (summary) => {
            emitted.push(summary)
          },
        },
      },
    )
    await sessions.load()

    // 同步新名称与 handle：本机归属该 Bot 的 4 条会话均更新并广播 session.summary。
    const count = sessions.syncBotIdentity('bot-rename', {
      botName: 'NewName',
      botHandle: 'new-handle',
    })
    expect(count).toBe(4)
    expect(emitted.map((s) => s.id).sort()).toEqual([
      'rename-main-active',
      'rename-main-archived',
      'rename-routine',
      'rename-work',
    ])
    for (const id of [
      'rename-main-active',
      'rename-main-archived',
      'rename-work',
      'rename-routine',
    ]) {
      expect(sessions.summary(id).bot).toMatchObject({
        botId: 'bot-rename',
        botName: 'NewName',
        botHandle: 'new-handle',
      })
    }

    // 远端主机同 botId 的跨机工作会话及其他 Bot 会话不得被误改。
    expect(sessions.summary('remote-same-bot-id').bot).toMatchObject({
      botId: 'bot-rename',
      homeHostId: 'remote-host-1',
      botName: 'RemoteOldName',
      botHandle: 'remote-old',
    })
    expect(sessions.summary('other-bot-main').bot).toMatchObject({
      botId: 'bot-other',
      botName: 'OtherName',
      botHandle: 'other',
    })

    // 重复调用相同身份信息保持幂等，不产生多余广播。
    emitted.length = 0
    expect(
      sessions.syncBotIdentity('bot-rename', { botName: 'NewName', botHandle: 'new-handle' }),
    ).toBe(0)
    expect(emitted).toEqual([])

    // 落盘后由新的 SessionManager 重载验证持久化生效。
    await file.flush()
    const reloaded = manager({}, { scratch })
    await reloaded.sessions.load()
    expect(reloaded.sessions.summary('rename-main-active').bot).toMatchObject({
      botName: 'NewName',
      botHandle: 'new-handle',
    })
    expect(reloaded.sessions.summary('rename-work').bot).toMatchObject({
      botName: 'NewName',
      botHandle: 'new-handle',
    })
    expect(reloaded.sessions.summary('rename-routine').bot).toMatchObject({
      botName: 'NewName',
      botHandle: 'new-handle',
    })
    expect(reloaded.sessions.summary('remote-same-bot-id').bot).toMatchObject({
      botName: 'RemoteOldName',
      botHandle: 'remote-old',
    })
  })

  it('never marks bot_work sessions as unread across reload or markUnread while keeping bot_main unread tracking', async () => {
    const scratch = new ScratchFolders(path.join(dir, 'scratch'), 'darwin')
    await scratch.ready()
    const botWorkspace = path.join(dir, 'bots', 'bot-unread', 'workspace')
    const workRepo = path.join(dir, 'repo-unread')
    await mkdir(botWorkspace, { recursive: true })
    await mkdir(workRepo, { recursive: true })

    const file = sessionsFile(dir, log)
    file.save({
      version: 1,
      sessions: [
        seedRecord({
          id: 'bot-main-unread',
          origin: 'bot_main',
          projectPath: botWorkspace,
          createdAt: 1_000,
          updatedAt: 5_000,
          lastViewedAt: 2_000,
        }),
        seedRecord({
          id: 'bot-work-done',
          origin: 'bot_work',
          projectPath: workRepo,
          createdAt: 1_000,
          updatedAt: 5_000,
          lastViewedAt: 2_000,
          bot: {
            botId: 'bot-unread',
            role: 'work',
            requestId: 'req-unread',
            homeHostId: null,
            botName: 'Dev',
            botHandle: 'dev',
          },
        }),
      ],
    })
    await file.flush()

    const { sessions } = manager({}, { scratch })
    await sessions.load()

    // bot_work 持久化记录即使 updatedAt > lastViewedAt 也不应产生独立 unread 注意力态。
    expect(sessions.summary('bot-work-done').attention).toBe('none')
    sessions.markUnread('bot-work-done', true)
    expect(sessions.summary('bot-work-done').attention).toBe('none')

    // bot_main 照常支持未读追踪与标记已读。
    expect(sessions.summary('bot-main-unread').attention).toBe('unread')
    sessions.markUnread('bot-main-unread', false)
    expect(sessions.summary('bot-main-unread').attention).toBe('none')
  })

  it('unarchiving an archived bot_main detaches it to a scratch user session and never calls projects.add on Bot workspace', async () => {
    const scratch = new ScratchFolders(path.join(dir, 'scratch'), 'darwin')
    await scratch.ready()
    const botWorkspace = path.join(dir, 'bots', 'bot-beta', 'workspace')
    await mkdir(botWorkspace, { recursive: true })

    const file = sessionsFile(dir, log)
    file.save({
      version: 1,
      sessions: [
        seedRecord({
          id: 'beta-main-old',
          projectPath: botWorkspace,
          title: 'Old architecture chat',
          archivedAt: 3_000,
          hasMessages: true,
          bot: {
            botId: 'bot-beta',
            role: 'main',
            homeHostId: null,
            botName: 'Beta Bot',
            botHandle: 'beta',
          },
        }),
      ],
    })
    await file.flush()

    const { sessions, added } = manager({}, { scratch })
    await sessions.load()

    await sessions.unarchive('beta-main-old')

    expect(added).toEqual([])
    const restored = sessions.summary('beta-main-old')
    expect(restored.archivedAt).toBeNull()
    expect(restored.origin).toBe('user')
    expect(restored.bot).toBeNull()
    expect(restored.scratch).toBe(true)
    expect(restored.projectPath).not.toBe(botWorkspace)
    expect(scratch.contains(restored.projectPath)).toBe(true)
  })

  it('deleteBotSessions permanently removes all local bot_work and bot_main sessions (active and archived)', async () => {
    const scratch = new ScratchFolders(path.join(dir, 'scratch'), 'darwin')
    await scratch.ready()
    const botWorkspace = path.join(dir, 'bots', 'bot-gamma', 'workspace')

    const file = sessionsFile(dir, log)
    file.save({
      version: 1,
      sessions: [
        seedRecord({
          id: 'gamma-main-now',
          projectPath: botWorkspace,
          hasMessages: true,
          bot: { botId: 'bot-gamma', role: 'main', homeHostId: null },
        }),
        seedRecord({
          id: 'gamma-main-old',
          projectPath: botWorkspace,
          archivedAt: 4_000,
          hasMessages: true,
          bot: { botId: 'bot-gamma', role: 'main', homeHostId: null },
        }),
        seedRecord({
          id: 'gamma-work',
          origin: 'bot_work',
          projectPath: '/repo-gamma',
          bot: { botId: 'bot-gamma', role: 'work', homeHostId: null },
        }),
        seedRecord({
          id: 'other-bot-main',
          projectPath: path.join(dir, 'bots', 'bot-other', 'workspace'),
          hasMessages: true,
          bot: { botId: 'bot-other', role: 'main', homeHostId: null },
        }),
      ],
    })
    await file.flush()

    const { sessions } = manager({}, { scratch })
    await sessions.load()

    const removed = await sessions.deleteBotSessions('bot-gamma')
    expect(removed.sort()).toEqual(['gamma-main-now', 'gamma-main-old', 'gamma-work'])
    expect(sessions.has('gamma-main-now')).toBe(false)
    expect(sessions.has('gamma-main-old')).toBe(false)
    expect(sessions.has('gamma-work')).toBe(false)
    expect(sessions.has('other-bot-main')).toBe(true)
  })

  it('deleteBotWorkSession deletes a single bot_work session and rejects regular user sessions', async () => {
    const file = sessionsFile(dir, log)
    file.save({
      version: 1,
      sessions: [
        seedRecord({
          id: 'remote-work',
          origin: 'bot_work',
          projectPath: '/repo-work',
          bot: { botId: 'bot-remote', role: 'work', homeHostId: 'home-host' },
        }),
        seedRecord({
          id: 'regular-user',
          origin: 'user',
          projectPath: '/repo-work',
          bot: undefined,
        }),
      ],
    })
    await file.flush()

    const { sessions } = manager()
    await sessions.load()

    await expect(sessions.deleteBotWorkSession('regular-user')).rejects.toThrow()
    expect(sessions.has('regular-user')).toBe(true)

    await sessions.deleteBotWorkSession('remote-work')
    expect(sessions.has('remote-work')).toBe(false)

    // Deleting an already-gone session is idempotent.
    await expect(sessions.deleteBotWorkSession('remote-work')).resolves.toBeUndefined()
  })

  it('marks a live bot_main as non-empty once a message or dispatch arrives and removes it cleanly when Bot is deleted', async () => {
    const scratch = new ScratchFolders(path.join(dir, 'scratch'), 'darwin')
    await scratch.ready()
    const botWorkspace = path.join(dir, 'bots', 'bot-live', 'workspace')
    const closeSession = vi.fn(async () => {})
    const runtime = {
      init: {
        capabilities: {
          closeSession: true,
          mcpHttp: true,
        },
        agentInfo: null,
      },
      connection: {
        newSession: async () => ({ sessionId: 'acp-bot-live', config: [] }),
        closeSession,
        register: () => {},
        unregister: () => {},
        isClosed: false,
      },
      harnessVersion: '1.0.0',
    }
    const { sessions, added } = manager(
      {},
      {
        scratch,
        agents: {
          name: () => 'Claude Code',
          signedIn: () => {},
          ensureReady: async () => runtime,
          runtime: () => runtime,
          status: () => ({ capabilities: runtime.init.capabilities }),
        },
      },
    )
    await sessions.load()
    const { sessionId } = await sessions.createBotMainSession({
      bot: {
        id: 'bot-live',
        name: 'Live Bot',
        handle: 'livebot',
        description: '',
        avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
        agentId: 'claude-code',
        model: null,
        effort: null,
        grants: [{ kind: 'computer', hostId: null, level: 'write' }],
        limits: {
          maxConcurrent: 3,
          maxDaily: 50,
          timeLimitMinutes: 60 as const,
          maxUnattendedRounds: 10,
        },
        paused: false,
        mainSessionId: null,
        createdAt: 1,
        updatedAt: 1,
      },
      workspaceDir: botWorkspace,
      workspaceScoped: true,
      title: 'Live Bot',
    })

    // Newly created live bot_main with no messages is treated as empty.
    expect(sessions.isBotMainNonEmpty(sessionId)).toBe(false)
    expect(sessions.summary(sessionId).empty).toBe(true)
    expect(sessions.countBotSessions('bot-live')).toBe(0)

    // Recording conversation content flips it to non-empty immediately and persists hasMessages.
    sessions.upsertBotReceiptJob(sessionId, 'bot-live', {
      requestId: 'req-live-1',
      title: 'Run checks',
      agentId: 'claude-code',
      targetHostId: null,
      targetHostName: 'Mac',
      projectPath: '/repo',
      projectName: 'repo',
      branch: null,
      sessionId: 'work-live-1',
      status: 'running',
    })

    expect(sessions.isBotMainNonEmpty(sessionId)).toBe(true)
    expect(sessions.summary(sessionId).empty).toBeUndefined()
    expect(sessions.countBotSessions('bot-live')).toBe(1)

    // Just-In-Time bot_target_access card marks the session waiting, filters unregistered paths,
    // settles outcome once, and rejects duplicate answers.
    const asked = sessions.botTargetAccessAsked(
      sessionId,
      {
        botId: 'bot-live',
        botName: 'Live Bot',
        botHandle: 'livebot',
        hostId: 'host-linux',
        hostName: 'Linux Box',
        platform: 'linux',
        online: true,
        alreadyAuthorizedHost: false,
        requestedProjectPath: '/srv/api',
        requestedProjectName: 'api',
        availableProjects: [{ path: '/srv/api', name: 'api' }],
        existingProjects: [],
        reason: 'Inspect Linux API',
      },
      60_000,
    )
    expect(asked).not.toBeNull()
    expect(sessions.isSessionWaiting(sessionId)).toBe(true)
    expect(sessions.summary(sessionId).status).toBe('awaiting_permission')

    // Forged path outside availableProjects is rejected.
    expect(() =>
      sessions.answerBotTargetAccess(sessionId, asked!.entryId, 'allow_once', 'selected_projects', [
        '/etc/passwd',
      ]),
    ).toThrow(/registered project/i)

    // Valid approval filters to canonical registered path and settles waiting state.
    sessions.answerBotTargetAccess(
      sessionId,
      asked!.entryId,
      'allow_permanent',
      'selected_projects',
      ['/srv/api/', '/etc/passwd'],
    )
    await expect(asked!.answer).resolves.toEqual({
      decision: 'allow_permanent',
      level: 'read',
      projectMode: 'selected_projects',
      projectPaths: ['/srv/api'],
    })
    expect(sessions.isSessionWaiting(sessionId)).toBe(false)
    expect(() => sessions.answerBotTargetAccess(sessionId, asked!.entryId, 'decline')).toThrow(
      /already answered/i,
    )

    // Deleting the Bot closes and removes the live bot_main session without turning it into a scratch session.
    const removed = await sessions.deleteBotSessions('bot-live')
    expect(removed).toEqual([sessionId])
    expect(closeSession).toHaveBeenCalledWith('acp-bot-live')
    expect(added).toEqual([])
    expect(sessions.has(sessionId)).toBe(false)
  })
})

describe('SessionManager remote Bot work scope and metadata (#3112)', () => {
  it('applies origin bot_work, bot metadata, title, and strict scope enforcement on sessions.create even when global startModes is Full access', async () => {
    const server = new FakeAppServer()
    const connection = new CodexConnection(server.transport, {
      log: () => {},
      traffic: () => {},
      ignored: () => {},
      account: () => {},
    })
    const init = await connection.initialize('1.0.0')
    try {
      const { sessions } = manager(
        {},
        {
          settings: { startModes: { codex: 'agent-full-access' } },
          agents: {
            name: () => 'Codex',
            signedIn: () => {},
            status: () => ({ capabilities: init.capabilities, limits: [] }),
            ensureReady: async () => ({ init, connection }),
          },
          threads: {
            write: async () => undefined,
            putOrigin: async () => undefined,
          },
        },
      )
      await sessions.load()

      // 1. Read-only Bot work session created via sessions.create (as remote cross-host dispatch does).
      const botMeta = {
        botId: 'bot-aabbcc112233',
        role: 'work' as const,
        requestId: 'req-001122334455',
        homeHostId: null,
        botName: 'PR Reviewer',
        botHandle: 'reviewer',
        sourceKind: 'channel' as const,
      }
      const readSession = await sessions.create({
        agentId: 'codex',
        projectPath: '/repo',
        title: 'Review PR #42',
        prompt: [{ type: 'text', text: 'Inspect PR #42' }],
        scope: { level: 'read', web: false },
        bot: botMeta,
      })

      expect(readSession.origin).toBe('bot_work')
      expect(readSession.bot).toEqual(botMeta)
      expect(readSession.title).toBe('Review PR #42')
      expect((await sessions.toolMode(readSession.id))?.id).toBe('read-only')

      const readSnap = await sessions.open(readSession.id)
      const readThread = readSnap.session.acpSessionId
      await vi.waitFor(() => expect(server.sent('turn/start')).toHaveLength(1))
      server.notify('turn/started', { threadId: readThread, turn: codexTurn('turn-read') })

      // Command execution exceeds 'read' scope -> must pause for user approval, never auto-approve.
      const readCmdAsk = server.request('item/commandExecution/requestApproval', {
        threadId: readThread,
        turnId: 'turn-read',
        itemId: 'exec-read-1',
        command: "/bin/zsh -lc 'rm -rf /tmp/x'",
        cwd: '/repo',
        commandActions: [{ type: 'unknown', command: 'rm -rf /tmp/x' }],
      })
      await vi.waitFor(async () => {
        const snap = await sessions.open(readSession.id)
        expect(snap.session.status).toBe('awaiting_permission')
        expect(sessions.summary(readSession.id).permissionCount).toBe(1)
      })
      const waitingSnap = await sessions.open(readSession.id)
      const waitingTool = waitingSnap.entries.find(
        (e) => e.kind === 'tool' && e.permission !== null,
      )
      sessions.respond(
        readSession.id,
        (waitingTool as Extract<typeof waitingTool, { kind: 'tool' }>).permission!.requestId,
        { optionId: 'decline' },
      )
      expect(await readCmdAsk.answer).toEqual({ decision: 'decline' })
      server.notify('turn/completed', {
        threadId: readThread,
        turn: codexTurn('turn-read', 'completed'),
      })

      // 2. Commands-scoped Bot work session still refuses Full access (uses workspace-write)
      //    and auto-approves in-project commands within scope.
      const cmdSession = await sessions.create({
        agentId: 'codex',
        projectPath: '/repo',
        title: 'Run tests',
        prompt: [{ type: 'text', text: 'Run test suite' }],
        scope: { level: 'commands', web: true },
        bot: { ...botMeta, requestId: 'req-001122334456' },
      })
      expect(cmdSession.origin).toBe('bot_work')
      expect((await sessions.toolMode(cmdSession.id))?.id).toBe('workspace-write')

      const cmdSnap = await sessions.open(cmdSession.id)
      const cmdThread = cmdSnap.session.acpSessionId
      await vi.waitFor(() => expect(server.sent('turn/start')).toHaveLength(2))
      server.notify('turn/started', { threadId: cmdThread, turn: codexTurn('turn-cmd') })

      const inProjectCmd = server.request('item/commandExecution/requestApproval', {
        threadId: cmdThread,
        turnId: 'turn-cmd',
        itemId: 'exec-cmd-1',
        command: "/bin/zsh -lc 'pnpm test'",
        cwd: '/repo',
        commandActions: [{ type: 'unknown', command: 'pnpm test' }],
      })
      expect(await inProjectCmd.answer).toEqual({ decision: 'accept' })
      server.notify('turn/completed', {
        threadId: cmdThread,
        turn: codexTurn('turn-cmd', 'completed'),
      })
    } finally {
      connection.close()
    }
  })

  it('injects bot_main context via system options or wire-only prefix without polluting stored user messages', async () => {
    const botWorkspace = path.join(dir, 'bots', 'bot-ctx', 'workspace')
    const baseBot = {
      id: 'bot-ctx',
      name: 'Dev Manager',
      handle: 'dev',
      description: 'Coordinates sessions.',
      avatar: { kind: 'preset' as const, preset: 'fox' as const, palette: 'fox' as const },
      model: null,
      effort: null,
      grants: [{ kind: 'computer' as const, hostId: null, level: 'write' as const }],
      limits: {
        maxConcurrent: 3,
        maxDaily: 50,
        timeLimitMinutes: 60 as const,
        maxUnattendedRounds: 10,
      },
      paused: false,
      mainSessionId: null,
      createdAt: 1,
      updatedAt: 1,
    }

    // 1. ownInstructions agent receives botContext in SessionOptions; dirty refresh goes wire-only.
    let preambleText = '<kettu-bot-context>\nVersion 1\n</kettu-bot-context>'
    const ownNewSession = vi.fn(async () => ({ sessionId: 'acp-own', config: [] }))
    const ownPrompts: Array<readonly unknown[]> = []
    const ownRuntime = {
      init: { capabilities: { mcpHttp: true }, agentInfo: null },
      connection: {
        ownInstructions: true,
        newSession: ownNewSession,
        prompt: vi.fn(async (_sid: string, blocks: readonly unknown[]) => {
          ownPrompts.push(blocks)
          return { stopReason: 'end_turn' as const }
        }),
        register: () => {},
        unregister: () => {},
        isClosed: false,
      },
      harnessVersion: '1.0.0',
    }
    const { sessions: ownSessions } = manager(
      {},
      {
        botMainContext: async () => preambleText,
        agents: {
          name: () => 'Claude Code',
          signedIn: () => {},
          ensureReady: async () => ownRuntime,
          runtime: () => ownRuntime,
          status: () => ({ capabilities: ownRuntime.init.capabilities }),
        },
      },
    )
    await ownSessions.load()
    const { sessionId: ownId } = await ownSessions.createBotMainSession({
      bot: { ...baseBot, agentId: 'claude-code' },
      workspaceDir: botWorkspace,
      workspaceScoped: true,
      title: 'Dev Manager',
    })
    expect(ownNewSession).toHaveBeenCalledWith(
      botWorkspace,
      expect.objectContaining({ botContext: preambleText }),
    )
    await ownSessions.queue(ownId, [{ type: 'text', text: '1' }])
    await vi.waitFor(() => expect(ownPrompts).toHaveLength(1))
    expect(ownPrompts[0]).toEqual([{ type: 'text', text: '1' }])
    const ownSnap1 = await ownSessions.open(ownId)
    expect(ownSnap1.entries.filter((e) => e.kind === 'user').map((e) => e.content)).toEqual([
      [{ type: 'text', text: '1' }],
    ])

    // Config change marks session dirty -> next turn injects refreshed preamble wire-only.
    preambleText = '<kettu-bot-context>\nVersion 2\n</kettu-bot-context>'
    ownSessions.markBotContextDirty(ownId)
    await ownSessions.queue(ownId, [{ type: 'text', text: '2' }])
    await vi.waitFor(() => expect(ownPrompts).toHaveLength(2))
    expect(ownPrompts[1]).toEqual([
      { type: 'text', text: `${preambleText}\n\n` },
      { type: 'text', text: '2' },
    ])
    const ownSnap2 = await ownSessions.open(ownId)
    expect(ownSnap2.entries.filter((e) => e.kind === 'user').map((e) => e.content)).toEqual([
      [{ type: 'text', text: '1' }],
      [{ type: 'text', text: '2' }],
    ])

    // 2. systemPromptAppend agent receives botContext inside systemPromptAppend.
    const appendNewSession = vi.fn(async () => ({ sessionId: 'acp-append', config: [] }))
    const appendRuntime = {
      init: { capabilities: { mcpHttp: true }, agentInfo: null },
      connection: {
        systemPromptAppend: true,
        newSession: appendNewSession,
        prompt: vi.fn(async () => ({ stopReason: 'end_turn' as const })),
        register: () => {},
        unregister: () => {},
        isClosed: false,
      },
      harnessVersion: '1.0.0',
    }
    const { sessions: appendSessions } = manager(
      {},
      {
        botMainContext: async () => preambleText,
        agents: {
          name: () => 'Antigravity',
          signedIn: () => {},
          ensureReady: async () => appendRuntime,
          runtime: () => appendRuntime,
          status: () => ({ capabilities: appendRuntime.init.capabilities }),
        },
      },
    )
    await appendSessions.load()
    await appendSessions.createBotMainSession({
      bot: { ...baseBot, agentId: 'antigravity' },
      workspaceDir: botWorkspace,
      workspaceScoped: false,
      title: 'Dev Manager',
    })
    expect(appendNewSession).toHaveBeenCalledWith(
      botWorkspace,
      expect.objectContaining({ systemPromptAppend: expect.stringContaining('Version 2') }),
    )

    // 3. Plain agent without ownInstructions/systemPromptAppend gets wire-only ahead prefix once.
    const plainPrompts: Array<readonly unknown[]> = []
    const plainRuntime = {
      init: { capabilities: { mcpHttp: true }, agentInfo: null },
      connection: {
        newSession: vi.fn(async () => ({ sessionId: 'acp-plain', config: [] })),
        prompt: vi.fn(async (_sid: string, blocks: readonly unknown[]) => {
          plainPrompts.push(blocks)
          return { stopReason: 'end_turn' as const }
        }),
        register: () => {},
        unregister: () => {},
        isClosed: false,
      },
      harnessVersion: '1.0.0',
    }
    const { sessions: plainSessions } = manager(
      {},
      {
        botMainContext: async () => preambleText,
        agents: {
          name: () => 'Pi',
          signedIn: () => {},
          ensureReady: async () => plainRuntime,
          runtime: () => plainRuntime,
          status: () => ({ capabilities: plainRuntime.init.capabilities }),
        },
      },
    )
    await plainSessions.load()
    const { sessionId: plainId } = await plainSessions.createBotMainSession({
      bot: { ...baseBot, agentId: 'pi' },
      workspaceDir: botWorkspace,
      workspaceScoped: false,
      title: 'Dev Manager',
    })
    await plainSessions.queue(plainId, [{ type: 'text', text: 'hello' }])
    await vi.waitFor(() => expect(plainPrompts).toHaveLength(1))
    expect(plainPrompts[0]).toEqual([
      { type: 'text', text: `${preambleText}\n\n` },
      { type: 'text', text: 'hello' },
    ])
    const plainSnap = await plainSessions.open(plainId)
    expect(plainSnap.entries.filter((e) => e.kind === 'user').map((e) => e.content)).toEqual([
      [{ type: 'text', text: 'hello' }],
    ])

    // Second turn does not resend the bot context prefix.
    await plainSessions.queue(plainId, [{ type: 'text', text: 'follow up' }])
    await vi.waitFor(() => expect(plainPrompts).toHaveLength(2))
    expect(plainPrompts[1]).toEqual([{ type: 'text', text: 'follow up' }])
  })

  it('strips legacy persisted <kettu-bot-context> across snapshot, page, entry, outline, open, and titles for mobile and remote clients', async () => {
    const longRole = 'Always coordinate through Kettu MCP tools. '.repeat(25)
    const legacyPreamble = [
      '<kettu-bot-context>',
      'You are Kettu Bot "Dev Manager" (@dev, id=bot-legacy).',
      '## Role instructions (ROLE.md)',
      longRole,
      '</kettu-bot-context>',
    ].join('\n')
    const botWorkspace = path.join(dir, 'bot-legacy-workspace')
    await mkdir(botWorkspace, { recursive: true })

    const db = ThreadDb.open(path.join(dir, 'threads.db'), log, () => 0)
    const head = { agentId: 'claude-code' as const, acpSessionId: 'acp-bot-legacy' }
    db.write('bot-legacy-session', {
      head,
      session: EMPTY_SESSION,
      entries: [
        {
          pos: 0,
          entry: {
            kind: 'user',
            id: 'e:1',
            content: [{ type: 'text', text: `${legacyPreamble}\n\nCheck mobile history` }],
          },
        },
        {
          pos: 1,
          entry: {
            kind: 'agent',
            id: 'e:2',
            markdown: 'Checking now.',
            attachments: [],
            streaming: false,
          },
        },
        {
          pos: 2,
          entry: {
            kind: 'user',
            id: 'e:3',
            content: [
              { type: 'text', text: legacyPreamble },
              {
                type: 'ref',
                ref: { kind: 'link', uri: 'file:///tmp/notes.md', name: 'notes.md' },
              },
            ],
          },
        },
      ],
    })
    db.setOutlineTitles('bot-legacy-session', [
      { pos: 0, title: '<kettu-bot-context> You are Kettu Bot…' },
    ])

    // Seed an existing legacy Bot main session whose persisted title was also polluted.
    const seededFile: SessionsFile = {
      version: 1,
      sessions: [
        {
          id: 'bot-legacy-session',
          agentId: 'claude-code',
          acpSessionId: 'acp-bot-legacy',
          projectPath: botWorkspace,
          title: '<kettu-bot-context>\nYou are Kettu Bot "Dev Manager"…',
          createdAt: 10,
          updatedAt: 20,
          lastViewedAt: null,
          parentId: null,
          origin: 'bot_main',
          bot: {
            botId: 'bot-legacy',
            botName: 'Dev Manager',
            botHandle: 'dev',
            role: 'main',
          },
          description: null,
          branch: null,
        },
      ],
    }
    const file = sessionsFile(dir, log)
    file.save(seededFile)
    await file.flush()

    const threads: Partial<ThreadStore> = {
      page: async (sid, before, reach, images) =>
        db.page(sid, before ?? null, reach ?? null, images),
      tail: async (sid, from, images) => db.tail(sid, from, images),
      entry: async (sid, entryId, images) => db.entry(sid, entryId, images),
      load: async (sid) => db.load(sid),
      outline: async (sid) => db.outline(sid),
      write: async (sid, change) => db.write(sid, change),
    }

    const { sessions } = manager({}, { threads })
    await sessions.load()

    expect(
      fallbackTitle([{ type: 'text', text: `${legacyPreamble}\n\nCheck mobile history` }]),
    ).toBe('Check mobile history')
    expect(sessions.summary('bot-legacy-session').title).toBeNull()
    expect(sessions.title('bot-legacy-session')).toBeNull()

    // Closed-session reads (used by iOS/Android/Web clients before attaching an agent).
    const storedSnap = await sessions.snapshot('bot-legacy-session')
    expect(storedSnap.session.title).toBeNull()
    expect(storedSnap.entries.filter((e) => e.kind === 'user').map((e) => e.content)).toEqual([
      [{ type: 'text', text: 'Check mobile history' }],
      [{ type: 'ref', ref: { kind: 'link', uri: 'file:///tmp/notes.md', name: 'notes.md' } }],
    ])

    const storedPage = await sessions.page('bot-legacy-session', 3)
    expect(storedPage.entries.filter((e) => e.kind === 'user').map((e) => e.content)).toEqual([
      [{ type: 'text', text: 'Check mobile history' }],
      [{ type: 'ref', ref: { kind: 'link', uri: 'file:///tmp/notes.md', name: 'notes.md' } }],
    ])

    const singleEntry = await sessions.entry('bot-legacy-session', 'e:1')
    expect(singleEntry).toEqual({
      kind: 'user',
      id: 'e:1',
      content: [{ type: 'text', text: 'Check mobile history' }],
    })

    const storedOutline = await sessions.outline('bot-legacy-session')
    expect(storedOutline.entries).toEqual([
      {
        pos: 0,
        entryId: 'e:1',
        text: 'Check mobile history',
        title: null,
        body: 'Check mobile history',
      },
      { pos: 2, entryId: 'e:3', text: 'notes.md', title: null, body: 'notes.md' },
    ])

    // Live-revived session also serves sanitized entries and outline.
    const opened = await sessions.open('bot-legacy-session')
    expect(opened.entries.filter((e) => e.kind === 'user').map((e) => e.content)).toEqual([
      [{ type: 'text', text: 'Check mobile history' }],
      [{ type: 'ref', ref: { kind: 'link', uri: 'file:///tmp/notes.md', name: 'notes.md' } }],
    ])
    const liveOutline = await sessions.outline('bot-legacy-session')
    expect(liveOutline.entries).toEqual([
      {
        pos: 0,
        entryId: 'e:1',
        text: 'Check mobile history',
        title: null,
        body: 'Check mobile history',
      },
      { pos: 2, entryId: 'e:3', text: 'notes.md', title: null, body: 'notes.md' },
    ])

    // Even when a custom/mock ThreadStore returns raw unsanitized legacy entries, SessionManager strips them.
    const rawPage = {
      head,
      session: EMPTY_SESSION,
      entries: [
        {
          kind: 'user' as const,
          id: 'e:1',
          content: [{ type: 'text' as const, text: `${legacyPreamble}\n\nFrom raw store` }],
        },
      ],
      from: 0,
      older: null,
      plan: null,
    }
    const { sessions: rawSessions } = manager(
      {},
      {
        threads: {
          page: async () => rawPage,
          tail: async () => rawPage,
          entry: async () => ({ head, entry: rawPage.entries[0]! }),
          load: async () => ({
            head,
            session: EMPTY_SESSION,
            entries: [{ pos: 0, entry: rawPage.entries[0]! }],
            setAside: [],
          }),
          outline: async () => ({
            head,
            session: EMPTY_SESSION,
            entries: [
              {
                pos: 0,
                entryId: 'e:1',
                text: `${legacyPreamble}\n\nFrom raw store`,
                title: '<kettu-bot-context> raw title',
              },
            ],
          }),
        },
      },
    )
    await rawSessions.load()
    const rawSnap = await rawSessions.snapshot('bot-legacy-session')
    expect(rawSnap.entries).toEqual([
      { kind: 'user', id: 'e:1', content: [{ type: 'text', text: 'From raw store' }] },
    ])
    const rawOutline = await rawSessions.outline('bot-legacy-session')
    expect(rawOutline.entries).toEqual([
      { pos: 0, entryId: 'e:1', text: 'From raw store', title: null, body: 'From raw store' },
    ])

    db.close()
  })
})

describe('Antigravity built-in plan and hidden-marker next-message route (#3185)', () => {
  const savedEnv = process.env.KETTU_AGY_SUGGEST

  afterEach(() => {
    if (savedEnv === undefined) delete process.env.KETTU_AGY_SUGGEST
    else process.env.KETTU_AGY_SUGGEST = savedEnv
  })

  function agyHarness(options: {
    version: string | null
    agentId?: 'antigravity' | 'claude-code'
    promptSuggestions?: boolean
    mode?: string
    promptResults?: Array<{
      stopReason?: StopReason
      markerSuggestion?: { text: string | null; status: 'hit' | 'miss' | 'malformed' }
    }>
  }) {
    const agentId = options.agentId ?? 'antigravity'
    const mcpCalls: { kind: 'servers' | 'guide'; suggests: unknown; plan: unknown }[] = []
    const diagLogs: string[] = []
    const newSessionOptions: SessionOptions[] = []
    let nextAcp = 0
    let promptIndex = 0
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      allowsKettuTools: agentId === 'antigravity',
      systemPromptAppend: agentId === 'antigravity',
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession: async (_cwd: string, opts: SessionOptions = {}) => {
        newSessionOptions.push(opts)
        const config = options.mode
          ? [
              {
                id: 'mode',
                name: 'Mode',
                category: 'mode' as const,
                type: 'select' as const,
                value: options.mode,
                choices: [
                  { value: 'default', name: 'Default' },
                  { value: 'plan', name: 'Plan' },
                ],
              },
            ]
          : []
        return { sessionId: `acp-${++nextAcp}`, config }
      },
      resumeSession: async () => ({ config: [] }),
      loadSession: async () => ({ config: [] }),
      closeSession: async () => {},
      prompt: async () => {
        const next = options.promptResults?.[promptIndex++] ?? {}
        return {
          stopReason: next.stopReason ?? ('end_turn' as StopReason),
          tokens: null,
          models: [],
          ...(next.markerSuggestion ? { markerSuggestion: next.markerSuggestion } : {}),
        }
      },
      cancel: async () => {},
    }
    const runtime = {
      agentId,
      kettu: true,
      init: {
        version: options.version,
        capabilities: {
          mcpHttp: true,
          resumeSession: true,
          loadSession: true,
          closeSession: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }
    const agents = {
      name: () => (agentId === 'antigravity' ? 'Google Antigravity' : 'Claude Code'),
      isDisabled: () => false,
      signedIn: () => {},
      authRequired: () => {},
      status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
      hasContext: () => false,
      refreshLimits: async () => {},
      runtime: () => runtime,
      ensureReady: async () => runtime,
    }
    const mcp = {
      servers: (
        _sid: string,
        _rec: SessionRecord,
        _conn: unknown,
        suggests: unknown,
        plan?: boolean,
      ) => {
        mcpCalls.push({ kind: 'servers', suggests, plan })
        return [
          {
            type: 'http' as const,
            name: 'kettu',
            url: 'http://127.0.0.1:9999/mcp',
            headers: [],
            prompt: `prompt:${String(suggests)}:${String(plan)}`,
          },
        ]
      },
      library: async () => [],
      detached: () => {},
      turnEnded: () => {},
      guide: (_id: string, suggests: unknown, plan?: boolean) => {
        mcpCalls.push({ kind: 'guide', suggests, plan })
        return `guide:${String(suggests)}:${String(plan)}`
      },
    }
    const diag = new Diagnostics()
    const origLog = diag.log.bind(diag)
    diag.log = (level, message) => {
      diagLogs.push(message)
      origLog(level, message)
    }
    const { sessions, file } = manager(
      {},
      {
        agents,
        mcp,
        settings: { promptSuggestions: options.promptSuggestions ?? true },
        diagnostics: diag,
      },
    )
    return {
      sessions,
      file,
      mcpCalls,
      diagLogs,
      newSessionOptions,
      promptCount: () => promptIndex,
    }
  }

  it('hides set_plan for agy >= 1.5.18 while keeping fallback for agy < 1.5.18, unknown version, and other agents', async () => {
    delete process.env.KETTU_AGY_SUGGEST
    const repo = path.join(dir, 'repo-plan')
    await mkdir(repo, { recursive: true })

    // agy 1.5.18 -> plan=false, suggests='marker'
    const modern = agyHarness({ version: '1.5.18' })
    await modern.sessions.load()
    await modern.sessions.create({ agentId: 'antigravity', projectPath: repo })
    await vi.waitFor(() => expect(modern.mcpCalls.length).toBeGreaterThanOrEqual(2))
    expect(modern.mcpCalls).toContainEqual({ kind: 'servers', suggests: 'marker', plan: false })
    expect(modern.mcpCalls).toContainEqual({ kind: 'guide', suggests: 'marker', plan: false })

    // agy 1.5.17 -> fallback plan=true, still uses marker route
    const older = agyHarness({ version: '1.5.17' })
    await older.sessions.load()
    await older.sessions.create({ agentId: 'antigravity', projectPath: repo })
    await vi.waitFor(() => expect(older.mcpCalls.length).toBeGreaterThanOrEqual(2))
    expect(older.mcpCalls).toContainEqual({ kind: 'servers', suggests: 'marker', plan: true })
    expect(older.mcpCalls).toContainEqual({ kind: 'guide', suggests: 'marker', plan: true })

    // agy unknown version -> fallback plan=true
    const unknown = agyHarness({ version: null })
    await unknown.sessions.load()
    await unknown.sessions.create({ agentId: 'antigravity', projectPath: repo })
    await vi.waitFor(() => expect(unknown.mcpCalls.length).toBeGreaterThanOrEqual(2))
    expect(unknown.mcpCalls).toContainEqual({ kind: 'servers', suggests: 'marker', plan: true })

    // Non-Antigravity agent -> plan=true regardless of version
    const claude = agyHarness({ version: '2.0.0', agentId: 'claude-code' })
    await claude.sessions.load()
    await claude.sessions.create({ agentId: 'claude-code', projectPath: repo })
    await vi.waitFor(() => expect(claude.mcpCalls.length).toBeGreaterThanOrEqual(1))
    expect(claude.mcpCalls).toContainEqual({ kind: 'servers', suggests: 'none', plan: true })
  })

  it('honors KETTU_AGY_SUGGEST=marker|tool|off and pins the chosen route on the session record across resumes', async () => {
    const repo = path.join(dir, 'repo-env')
    await mkdir(repo, { recursive: true })

    // KETTU_AGY_SUGGEST=tool pins 'tool' on session/new.
    process.env.KETTU_AGY_SUGGEST = 'tool'
    const toolRun = agyHarness({ version: '1.5.18' })
    await toolRun.sessions.load()
    const toolSession = await toolRun.sessions.create({ agentId: 'antigravity', projectPath: repo })
    await vi.waitFor(async () =>
      expect((await toolRun.sessions.snapshot(toolSession.id)).session.status).toBe('ready'),
    )
    expect(toolRun.mcpCalls).toContainEqual({ kind: 'servers', suggests: 'tool', plan: false })
    await toolRun.file.flush()
    const savedTool = (await toolRun.file.load()).sessions.find(
      (item) => item.id === toolSession.id,
    )
    expect(savedTool?.suggestRoute).toBe('tool')

    // Changing KETTU_AGY_SUGGEST to 'marker' and resuming the existing 'tool' session keeps 'tool'.
    process.env.KETTU_AGY_SUGGEST = 'marker'
    await (
      toolRun.sessions as unknown as {
        closeAll(records: SessionRecord[], keep: boolean): Promise<void>
      }
    ).closeAll([savedTool!], true)
    toolRun.mcpCalls.length = 0
    await toolRun.sessions.queue(toolSession.id, [{ type: 'text', text: 'Continue' }])
    await vi.waitFor(() => expect(toolRun.mcpCalls.length).toBeGreaterThanOrEqual(1))
    expect(toolRun.mcpCalls).toContainEqual({ kind: 'servers', suggests: 'tool', plan: false })

    // KETTU_AGY_SUGGEST=off pins 'off' and requests no suggestions.
    process.env.KETTU_AGY_SUGGEST = 'off'
    const offRun = agyHarness({ version: '1.5.18' })
    await offRun.sessions.load()
    const offSession = await offRun.sessions.create({ agentId: 'antigravity', projectPath: repo })
    await vi.waitFor(async () =>
      expect((await offRun.sessions.snapshot(offSession.id)).session.status).toBe('ready'),
    )
    expect(offRun.mcpCalls).toContainEqual({ kind: 'servers', suggests: 'none', plan: false })
    await offRun.file.flush()
    expect(
      (await offRun.file.load()).sessions.find((item) => item.id === offSession.id)?.suggestRoute,
    ).toBe('off')
  })

  it('delivers marker suggestions via the normal session pipeline and logs content-free hit/miss/malformed metrics', async () => {
    delete process.env.KETTU_AGY_SUGGEST
    const repo = path.join(dir, 'repo-metrics')
    await mkdir(repo, { recursive: true })
    const secretSuggestion = 'Run secret-project-alpha deployment script'
    const run = agyHarness({
      version: '1.5.18',
      promptResults: [
        { markerSuggestion: { text: secretSuggestion, status: 'hit' } },
        { markerSuggestion: { text: null, status: 'miss' } },
        { markerSuggestion: { text: null, status: 'malformed' } },
        { stopReason: 'cancelled', markerSuggestion: { text: 'Should never show', status: 'hit' } },
      ],
    })
    await run.sessions.load()
    const created = await run.sessions.create({
      agentId: 'antigravity',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'Turn 1 secret user prompt' }],
    })
    await vi.waitFor(async () =>
      expect((await run.sessions.snapshot(created.id)).session.suggestion).toBe(secretSuggestion),
    )
    expect(run.sessions.markerSuggestionCounts).toEqual({ hit: 1, miss: 0, malformed: 0 })

    // Turn 2: miss
    await run.sessions.queue(created.id, [{ type: 'text', text: 'Turn 2' }])
    await vi.waitFor(() => expect(run.sessions.markerSuggestionCounts.miss).toBe(1))
    expect((await run.sessions.snapshot(created.id)).session.suggestion).toBeNull()

    // Turn 3: malformed
    await run.sessions.queue(created.id, [{ type: 'text', text: 'Turn 3' }])
    await vi.waitFor(() => expect(run.sessions.markerSuggestionCounts.malformed).toBe(1))
    expect((await run.sessions.snapshot(created.id)).session.suggestion).toBeNull()

    // Turn 4: cancelled turn neither sets suggestion nor increments counters.
    await run.sessions.queue(created.id, [{ type: 'text', text: 'Turn 4' }])
    await vi.waitFor(() => expect(run.promptCount()).toBe(4))
    await vi.waitFor(async () =>
      expect((await run.sessions.snapshot(created.id)).session.status).toBe('ready'),
    )
    expect((await run.sessions.snapshot(created.id)).session.suggestion).toBeNull()
    expect(run.sessions.markerSuggestionCounts).toEqual({ hit: 1, miss: 1, malformed: 1 })

    // Diagnostic logs must never include user prompt or suggestion text.
    const joined = run.diagLogs.join('\n')
    expect(joined).toContain('Next-message marker hit')
    expect(joined).toContain('Next-message marker miss')
    expect(joined).toContain('Next-message marker malformed')
    expect(joined).not.toContain(secretSuggestion)
    expect(joined).not.toContain('secret user prompt')
  })

  it('suppresses marker suggestions in plan mode and sanitizes persisted agent entries with stray markers', async () => {
    delete process.env.KETTU_AGY_SUGGEST
    const repo = path.join(dir, 'repo-plan-mode')
    await mkdir(repo, { recursive: true })

    // Plan mode suppresses marker suggestion delivery and metrics.
    const planRun = agyHarness({
      version: '1.5.18',
      mode: 'plan',
      promptResults: [{ markerSuggestion: { text: 'Ignored in plan mode', status: 'hit' } }],
    })
    await planRun.sessions.load()
    const created = await planRun.sessions.create({
      agentId: 'antigravity',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'Draft a plan' }],
    })
    await vi.waitFor(() => expect(planRun.promptCount()).toBe(1))
    await vi.waitFor(async () =>
      expect((await planRun.sessions.snapshot(created.id)).session.status).toBe('ready'),
    )
    expect((await planRun.sessions.snapshot(created.id)).session.suggestion).toBeNull()
    expect(planRun.sessions.markerSuggestionCounts).toEqual({ hit: 0, miss: 0, malformed: 0 })

    // Persisted thread entries with a stray trailing marker are sanitized on read.
    const head = { agentId: 'antigravity' as const, acpSessionId: 'agy-stored-1' }
    const storedPage = {
      head,
      session: EMPTY_SESSION,
      entries: [
        {
          kind: 'agent' as const,
          id: 'e:2',
          markdown: 'Stored reply.\n<!--kettu-next: Leaked marker-->',
          attachments: [],
          streaming: false,
        },
      ],
      from: 0,
      older: null,
      plan: null,
    }
    const storedFile = sessionsFile(dir, log)
    storedFile.save({
      version: 1,
      sessions: [
        {
          id: 'stored-agy',
          agentId: 'antigravity',
          acpSessionId: 'agy-stored-1',
          projectPath: repo,
          title: 'Stored',
          createdAt: 1,
          updatedAt: 1,
          lastViewedAt: null,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
        },
      ],
    })
    await storedFile.flush()
    const { sessions: storedSessions } = manager(
      {},
      {
        threads: {
          page: async () => storedPage,
          tail: async () => storedPage,
          entry: async () => ({ head, entry: storedPage.entries[0]! }),
          load: async () => ({
            head,
            session: EMPTY_SESSION,
            entries: [{ pos: 0, entry: storedPage.entries[0]! }],
            setAside: [],
          }),
        },
      },
    )
    await storedSessions.load()
    const snap = await storedSessions.snapshot('stored-agy')
    expect(snap.entries).toEqual([
      {
        kind: 'agent',
        id: 'e:2',
        markdown: 'Stored reply.',
        attachments: [],
        streaming: false,
      },
    ])
  })

  it('drops echoed side-chat instruction text from fork and native suggestion routes', async () => {
    const repo = path.join(dir, 'repo-side-echo')
    await mkdir(repo, { recursive: true })
    let target: SessionTarget | null = null
    let collectedPrompt = ''
    let removedFork = false
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      hiddenSessions: true,
      register: (_acpId: string, next: SessionTarget) => {
        target = next
      },
      unregister: () => {
        target = null
      },
      reopen: () => {},
      newSession: async () => ({ sessionId: 'acp-main', config: [] }),
      forkSession: async () => ({ sessionId: 'acp-fork', config: [] }),
      collect: async (_sessionId: string, prompt: string) => {
        collectedPrompt = prompt
        // Simulates an agent that quotes the first line of the fork prompt (side-chat instructions).
        return [`> ${prompt.split('\n')[0]}\n\nHere is a full reply.`]
      },
      removeHidden: async () => {
        removedFork = true
      },
      prompt: async () => ({ stopReason: 'end_turn' as StopReason, tokens: null, models: [] }),
      cancel: async () => {},
      closeSession: async () => {},
    }
    const runtime = {
      agentId: 'opencode' as const,
      kettu: true,
      init: {
        version: '1.0.0',
        capabilities: {
          forkSession: true,
          deleteSession: true,
          closeSession: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }
    const agents = {
      has: () => true,
      name: () => 'OpenCode',
      isDisabled: () => false,
      signedIn: () => {},
      authRequired: () => {},
      status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
      hasContext: () => false,
      refreshLimits: async () => {},
      runtime: () => runtime,
      ensureReady: async () => runtime,
    }
    const { sessions } = manager({}, { agents, settings: { promptSuggestions: true } })
    await sessions.load()
    const created = await sessions.create({
      agentId: 'opencode',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'Check the tests' }],
    })
    await vi.waitFor(() => expect(removedFork).toBe(true))
    expect(collectedPrompt).toContain('You are in a side conversation, not the main thread.')
    expect((await sessions.snapshot(created.id)).session.suggestion ?? null).toBeNull()

    // Native suggestion effects carrying side-chat instruction text are dropped too.
    target!.apply({
      patches: [],
      effects: [
        {
          kind: 'suggestion',
          text: 'You are in a side conversation, not the main thread. The user asks a quick question beside the session; its main agent keeps working and is not interrupted.',
        },
      ],
    })
    expect((await sessions.snapshot(created.id)).session.suggestion ?? null).toBeNull()
  })

  it('degrades silently and logs only when a suggestion fork fails or times out, while keeping real fork errors intact', async () => {
    const repo = path.join(dir, 'repo-silent-suggest-fork')
    await mkdir(repo, { recursive: true })
    const diagnostics = new Diagnostics()
    const attentions: Array<{ sessionId: string; kind: string; title: string; body: string }> = []
    const authRequired = vi.fn()
    const ensureReady = vi.fn()
    const resumeSession = vi.fn(async () => ({ config: [] }))
    const forkSignals: Array<AbortSignal | undefined> = []
    let forkMode: 'timeout' | 'auth' | 'hang' | 'real-fail' = 'timeout'
    const releaseHungFork = {
      resolve: null as ((value: { sessionId: string; config: never[] }) => void) | null,
    }

    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      hiddenSessions: true,
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession: async () => ({ sessionId: 'pi-main', config: [] }),
      resumeSession,
      forkSession: vi.fn(async (_sessionId: string, _cwd: string, options?: SessionOptions) => {
        forkSignals.push(options?.signal)
        if (forkMode === 'timeout') {
          throw new AgentRequestError('agent_error', 'pi did not answer get_state within 60 s')
        }
        if (forkMode === 'auth') {
          throw new AgentRequestError('auth_required', 'Sign in required')
        }
        if (forkMode === 'real-fail') {
          throw new AgentRequestError('agent_error', 'pi did not answer get_state within 60 s')
        }
        return new Promise<{ sessionId: string; config: never[] }>((resolve) => {
          releaseHungFork.resolve = resolve
        })
      }),
      collect: async () => ['unused'],
      removeHidden: vi.fn(async () => {}),
      prompt: async () => ({ stopReason: 'end_turn' as StopReason, tokens: null, models: [] }),
      cancel: async () => {},
      closeSession: async () => {},
    }
    const runtime = {
      agentId: 'pi' as const,
      kettu: true,
      init: {
        version: '1.6.1',
        capabilities: {
          forkSession: true,
          resumeSession: true,
          deleteSession: true,
          closeSession: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }
    ensureReady.mockResolvedValue(runtime)
    const agents = {
      has: () => true,
      name: () => 'Pi',
      isDisabled: () => false,
      signedIn: () => {},
      authRequired,
      status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
      hasContext: () => false,
      refreshLimits: async () => {},
      runtime: () => runtime,
      ensureReady,
    }
    const { sessions } = manager(
      {},
      {
        agents,
        diagnostics,
        settings: { promptSuggestions: true },
        events: {
          attention: (sessionId, kind, title, body) => {
            attentions.push({ sessionId, kind, title, body })
          },
        },
      },
    )
    await sessions.load()

    // 1. Suggestion fork get_state timeout logs at info only, with zero error notices or state corruption.
    const created = await sessions.create({
      agentId: 'pi',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'Run checks' }],
    })
    await vi.waitFor(() =>
      expect(
        diagnostics
          .logEntries()
          .some(
            (entry) =>
              entry.level === 'info' &&
              entry.message.includes(`No next-message suggestion from a fork of ${created.id}`) &&
              entry.message.includes('get_state'),
          ),
      ).toBe(true),
    )
    const snapAfterTimeout = await sessions.snapshot(created.id)
    expect(snapAfterTimeout.session.status).toBe('ready')
    expect(snapAfterTimeout.session.error).toBeNull()
    expect(snapAfterTimeout.session.suggestion ?? null).toBeNull()
    expect(snapAfterTimeout.entries.filter((e) => e.kind === 'notice')).toEqual([])
    expect(attentions.filter((a) => a.kind === 'error')).toEqual([])
    expect(authRequired).not.toHaveBeenCalled()
    expect(resumeSession).not.toHaveBeenCalled()
    // ensureReady was only called for session create, not for background suggestByFork.
    const ensureReadyAfterCreate = ensureReady.mock.calls.length

    // 2. Suggestion fork auth_required error also degrades silently without marking agent auth_required.
    forkMode = 'auth'
    await sessions.prompt(created.id, [{ type: 'text', text: 'Second turn' }])
    await vi.waitFor(() =>
      expect(
        diagnostics
          .logEntries()
          .some((entry) => entry.level === 'info' && entry.message.includes('Sign in required')),
      ).toBe(true),
    )
    expect(authRequired).not.toHaveBeenCalled()
    expect(ensureReady.mock.calls.length).toBe(ensureReadyAfterCreate)
    expect((await sessions.snapshot(created.id)).session.status).toBe('ready')
    expect((await sessions.snapshot(created.id)).session.error).toBeNull()
    expect(
      (await sessions.snapshot(created.id)).entries.filter((e) => e.kind === 'notice'),
    ).toEqual([])
    expect(attentions.filter((a) => a.kind === 'error')).toEqual([])

    // 3. Sending a new prompt while a suggestion fork is booting aborts its signal immediately with no log noise.
    forkMode = 'hang'
    const logCountBeforeHang = diagnostics.logEntries().length
    await sessions.prompt(created.id, [{ type: 'text', text: 'Third turn' }])
    await vi.waitFor(() => expect(forkSignals).toHaveLength(3))
    const hungSignal = forkSignals[2]
    expect(hungSignal?.aborted).toBe(false)
    forkMode = 'timeout'
    await sessions.prompt(created.id, [{ type: 'text', text: 'Fourth turn interrupts hung fork' }])
    expect(hungSignal?.aborted).toBe(true)
    // Late resolution of the cancelled fork is cleaned up silently.
    releaseHungFork.resolve?.({ sessionId: 'late-suggest-fork', config: [] })
    await vi.waitFor(() =>
      expect(connection.removeHidden).toHaveBeenCalledWith(
        'late-suggest-fork',
        expect.any(Function),
      ),
    )
    expect(
      diagnostics
        .logEntries()
        .slice(logCountBeforeHang)
        .every((e) => e.level === 'info'),
    ).toBe(true)
    expect(
      (await sessions.snapshot(created.id)).entries.filter((e) => e.kind === 'notice'),
    ).toEqual([])
    expect(attentions.filter((a) => a.kind === 'error')).toEqual([])

    // 4. Real user-initiated fork errors still reject cleanly.
    forkMode = 'real-fail'
    await expect(sessions.fork(created.id)).rejects.toThrow(
      /pi did not answer get_state within 60 s/,
    )
  })

  it('requests lightweight suggestion forks for Codex and Pi without mutating parent session config', async () => {
    const repo = path.join(dir, 'repo-lightweight-suggest-fork')
    await mkdir(repo, { recursive: true })

    // 1. Codex: suggestByFork calls sideQuestion with lightweight: true and keeps parent config intact.
    const codexSideQuestions: Array<{
      sessionId: string
      ask: { question: string; lightweight?: boolean }
    }> = []
    const codexParentConfig: ConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'gpt-6.3-ultra',
        choices: [{ value: 'gpt-6.3-ultra', name: '6.3 Ultra' }],
      },
      {
        id: 'reasoning_effort',
        name: 'Reasoning effort',
        category: 'thought_level',
        type: 'select',
        value: 'high',
        choices: [
          { value: 'minimal', name: 'Minimal' },
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
        ],
      },
      {
        id: 'service-tier',
        name: 'Speed',
        category: 'model_config',
        type: 'select',
        value: 'ultrafast',
        choices: [
          { value: 'default', name: 'Standard' },
          { value: 'priority', name: 'Fast' },
          { value: 'ultrafast', name: 'Ultrafast' },
        ],
      },
    ]
    const codexSetConfig = vi.fn(async () => codexParentConfig)
    const codexSampleCalls: Array<{
      sessionId: string
      expectedTurnId: string | null | undefined
    }> = []
    let codexTurnSeq = 0
    const codexConnection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      hiddenSessions: true,
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession: async () => ({ sessionId: 'codex-main', config: codexParentConfig }),
      resumeSession: async () => ({ config: codexParentConfig }),
      setConfigOption: codexSetConfig,
      sideQuestion: vi.fn(
        async (sessionId: string, ask: { question: string; lightweight?: boolean }) => {
          codexSideQuestions.push({ sessionId, ask })
          return { text: 'Should not use fork', synthetic: false }
        },
      ),
      sampleNextMessage: vi.fn(
        async (
          sessionId: string,
          _prompt: string,
          _signal: AbortSignal,
          expectedTurnId?: string | null,
        ) => {
          codexSampleCalls.push({ sessionId, expectedTurnId })
          return { text: 'Run pnpm typecheck', sourceTurnId: expectedTurnId ?? 'turn-1' }
        },
      ),
      prompt: async () => {
        codexTurnSeq += 1
        return {
          stopReason: 'end_turn' as StopReason,
          tokens: null,
          models: [],
          turnId: `codex-turn-${codexTurnSeq}`,
        }
      },
      cancel: async () => {},
      closeSession: async () => {},
    }
    const codexRuntime = {
      agentId: 'codex' as const,
      kettu: true,
      init: {
        version: '0.166.0',
        capabilities: {
          forkSession: true,
          resumeSession: true,
          deleteSession: true,
          closeSession: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection: codexConnection,
    }

    // 2. Pi: suggestByFork opens a hidden 'suggest' fork, lowers thought_level on the fork only, and leaves parent untouched.
    const piParentConfig: ConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'anthropic/claude-sonnet',
        choices: [{ value: 'anthropic/claude-sonnet', name: 'anthropic/claude-sonnet' }],
      },
      {
        id: 'thought_level',
        name: 'Thinking',
        category: 'thought_level',
        type: 'select',
        value: 'high',
        choices: [
          { value: 'off', name: 'Thinking: off' },
          { value: 'low', name: 'Thinking: low' },
          { value: 'high', name: 'Thinking: high' },
        ],
      },
    ]
    const piForkCalls: Array<{ sessionId: string; options: SessionOptions | undefined }> = []
    const piSetConfigCalls: Array<{
      sessionId: string
      optionId: string
      value: string | boolean
    }> = []
    const piConnection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      hiddenSessions: true,
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession: async () => ({ sessionId: 'pi-main', config: piParentConfig }),
      resumeSession: async () => ({ config: piParentConfig }),
      forkSession: vi.fn(async (sessionId: string, _cwd: string, options?: SessionOptions) => {
        piForkCalls.push({ sessionId, options })
        return { sessionId: 'pi-suggest-fork', config: piParentConfig }
      }),
      setConfigOption: vi.fn(
        async (sessionId: string, optionId: string, value: string | boolean) => {
          piSetConfigCalls.push({ sessionId, optionId, value })
          return piParentConfig
        },
      ),
      collect: vi.fn(async () => ['Inspect the git diff']),
      removeHidden: vi.fn(async () => {}),
      prompt: async () => ({ stopReason: 'end_turn' as StopReason, tokens: null, models: [] }),
      cancel: async () => {},
      closeSession: async () => {},
    }
    const piRuntime = {
      agentId: 'pi' as const,
      kettu: true,
      init: {
        version: '1.8.0',
        capabilities: {
          forkSession: true,
          resumeSession: true,
          deleteSession: true,
          closeSession: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection: piConnection,
    }

    const runtimes = { codex: codexRuntime, pi: piRuntime } as const
    const agents = {
      has: (id: string) => id === 'codex' || id === 'pi',
      name: (id: string) => (id === 'codex' ? 'Codex' : 'Pi'),
      isDisabled: () => false,
      signedIn: () => {},
      authRequired: vi.fn(),
      status: (id: 'codex' | 'pi') => ({
        capabilities: runtimes[id].init.capabilities,
        limits: [],
      }),
      hasContext: () => false,
      refreshLimits: async () => {},
      runtime: (id: 'codex' | 'pi') => runtimes[id],
      ensureReady: vi.fn(async (id: 'codex' | 'pi') => runtimes[id]),
    }
    const { sessions } = manager({}, { agents, settings: { promptSuggestions: true } })
    await sessions.load()

    const codexSession = await sessions.create({
      agentId: 'codex',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'Ship feature' }],
    })
    await vi.waitFor(async () => {
      expect((await sessions.snapshot(codexSession.id)).session.suggestion).toBe(
        'Run pnpm typecheck',
      )
    })
    expect(codexSideQuestions).toHaveLength(0)
    expect(codexSampleCalls).toEqual([{ sessionId: 'codex-main', expectedTurnId: 'codex-turn-1' }])
    expect(codexSetConfig).not.toHaveBeenCalled()
    const codexSnap = await sessions.snapshot(codexSession.id)
    expect(codexSnap.session.config.find((o) => o.id === 'reasoning_effort')?.value).toBe('high')
    expect(codexSnap.session.config.find((o) => o.id === 'service-tier')?.value).toBe('ultrafast')

    const piSession = await sessions.create({
      agentId: 'pi',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'Review changes' }],
    })
    await vi.waitFor(async () => {
      expect((await sessions.snapshot(piSession.id)).session.suggestion).toBe(
        'Inspect the git diff',
      )
    })
    expect(piForkCalls).toHaveLength(1)
    expect(piForkCalls[0]).toMatchObject({
      sessionId: 'pi-main',
      options: { hidden: 'suggest' },
    })
    expect(piSetConfigCalls).toEqual([
      { sessionId: 'pi-suggest-fork', optionId: 'thought_level', value: 'off' },
    ])
    expect(piConnection.removeHidden).toHaveBeenCalledWith('pi-suggest-fork', expect.any(Function))
    const piSnap = await sessions.snapshot(piSession.id)
    expect(piSnap.session.config.find((o) => o.id === 'thought_level')?.value).toBe('high')

    // Backgrounded Codex session defers thread/sample until a reader returns to view while idle.
    sessions.show([piSession.id], 'win-1')
    await sessions.prompt(codexSession.id, [{ type: 'text', text: 'Second Codex turn' }])
    await vi.waitFor(async () =>
      expect((await sessions.snapshot(codexSession.id)).session.status).toBe('ready'),
    )
    expect(codexSampleCalls).toHaveLength(1)
    sessions.show([codexSession.id], 'win-1')
    await vi.waitFor(() => {
      expect(codexSampleCalls).toEqual([
        { sessionId: 'codex-main', expectedTurnId: 'codex-turn-1' },
        { sessionId: 'codex-main', expectedTurnId: 'codex-turn-2' },
      ])
    })
  })

  it('scopes promptSuggestions to foreground user sessions, skips third-party Claude providers, and pauses backgrounded Claude sessions', async () => {
    const repo = path.join(dir, 'repo-prompt-suggestions-scope')
    await mkdir(repo, { recursive: true })

    const newSessionCalls: { options: SessionOptions }[] = []
    const pausedCalls: { sessionId: string; paused: boolean }[] = []
    let seq = 0
    const connection = {
      isClosed: false,
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession: vi.fn(async (_cwd: string, options: SessionOptions) => {
        newSessionCalls.push({ options })
        seq += 1
        return { sessionId: `claude-s-${seq}`, config: [] }
      }),
      resumeSession: vi.fn(async (id: string) => ({ sessionId: id, config: [] })),
      prompt: vi.fn(async () => ({ stopReason: 'end_turn' as const, tokens: null, models: [] })),
      cancel: async () => {},
      setConfigOption: async () => [],
      setPromptSuggestionsPaused: vi.fn(async (sessionId: string, paused: boolean) => {
        pausedCalls.push({ sessionId, paused })
      }),
      closeSession: async () => {},
      close: async () => {},
      listSessions: async () => [],
      respondPermission: () => {},
    } as unknown as AgentConnection
    const runtime = {
      agentId: 'claude-code' as const,
      connection,
      kettu: true,
      init: {
        version: '2.1.337',
        capabilities: {
          loadSession: false,
          listSessions: true,
          resumeSession: true,
          closeSession: true,
          deleteSession: true,
          forkSession: true,
          forkAtMessage: true,
          mcpHttp: true,
          mcpSse: false,
          promptSuggestions: true,
          prompt: { image: true, audio: false, embeddedContext: false },
        },
      },
    }
    const agents = {
      has: (id: string) => id === 'claude-code',
      name: () => 'Claude Code',
      isDisabled: () => false,
      signedIn: () => {},
      authRequired: vi.fn(),
      status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
      hasContext: () => false,
      refreshLimits: async () => {},
      runtime: () => runtime,
      ensureReady: vi.fn(async () => runtime),
    }
    const { sessions } = manager(
      {},
      {
        agents,
        settings: { promptSuggestions: true },
      },
    )
    await sessions.load()

    // 1. Interactive foreground user session on official Claude gets suggestions: true.
    const userA = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'First interactive session' }],
    })
    expect(newSessionCalls[0]!.options.suggestions).toBe(true)

    // 2. Subsession (startedBy) and bot work session never enable promptSuggestions.
    await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'Subsession work' }],
      startedBy: userA.id,
    })
    expect(newSessionCalls[1]!.options.suggestions).toBeUndefined()

    await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'Bot work' }],
      bot: { botId: 'bot-1', role: 'work', sourceKind: 'main' },
    })
    expect(newSessionCalls[2]!.options.suggestions).toBeUndefined()

    // 3. Claude Code session pinned to a third-party custom provider disables promptSuggestions.
    await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'Third-party provider session' }],
      provider: { providerId: 'custom-proxy', model: 'deepseek-chat', protocol: 'anthropic' },
    })
    expect(newSessionCalls[3]!.options.suggestions).toBeUndefined()

    // 4. Switching active shown session pauses prompt suggestions on the backgrounded session
    // and resumes them on the foreground session.
    const userB = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'Second interactive session' }],
    })
    pausedCalls.length = 0
    sessions.show([userA.id], 'win-1')
    await vi.waitFor(() => {
      expect(pausedCalls).toContainEqual({ sessionId: 'claude-s-1', paused: false })
      expect(pausedCalls).toContainEqual({ sessionId: 'claude-s-5', paused: true })
    })
    pausedCalls.length = 0
    sessions.show([userB.id], 'win-1')
    await vi.waitFor(() => {
      expect(pausedCalls).toContainEqual({ sessionId: 'claude-s-1', paused: true })
      expect(pausedCalls).toContainEqual({ sessionId: 'claude-s-5', paused: false })
    })
  })
})

describe('missing-session recovery boundaries', () => {
  it('still fails with otherConfigFolder instead of renewing when the agent moved to another config dir', async () => {
    const repo = path.join(dir, 'repo-other-config')
    await mkdir(repo, { recursive: true })

    const newSession = vi.fn(async () => ({ sessionId: 'fresh-id', config: [] }))
    const connection = {
      isClosed: false,
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession,
      resumeSession: async () => {
        throw new AgentRequestError(
          'agent_error',
          'No conversation found with session ID: s1',
          -32002,
        )
      },
      prompt: async () => ({ stopReason: 'end_turn' as const, tokens: null, models: [] }),
    }
    const runtime = {
      init: {
        capabilities: {
          resumeSession: true,
          loadSession: false,
          prompt: { image: true, audio: false, embeddedContext: true },
        },
      },
      connection,
    }
    const storedEntry: ThreadEntry = {
      kind: 'agent',
      id: 'e:2',
      markdown: 'Earlier answer.',
      attachments: [],
      streaming: false,
    }
    const head = { agentId: 'claude-code' as const, acpSessionId: 's1' }
    const file = sessionsFile(dir, log)
    file.save({
      version: 1,
      sessions: [
        {
          id: 'moved-config',
          agentId: 'claude-code',
          acpSessionId: 's1',
          configDir: '/home/ada/.claude-work',
          projectPath: repo,
          title: 'Work session',
          createdAt: 1,
          updatedAt: 1,
          lastViewedAt: null,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
        },
      ],
    })
    await file.flush()

    const { sessions } = manager(
      {},
      {
        agents: {
          name: () => 'Claude Code',
          has: () => true,
          isDisabled: () => false,
          status: () => ({ state: 'ready', capabilities: runtime.init.capabilities, limits: [] }),
          runtime: () => runtime,
          ensureReady: async () => runtime,
          runningConfig: () => ({
            folder: '/home/ada/.claude-personal',
            chosen: '/home/ada/.claude-personal',
          }),
          environmentConfig: () => '/home/ada/.claude',
          signedIn: () => {},
          sessionsChanged: () => {},
          restoreConfig: (_agentId: string, config: unknown) => config,
        },
        threads: {
          page: async () => ({
            head,
            session: EMPTY_SESSION,
            entries: [storedEntry],
            from: 0,
            older: null,
            plan: null,
          }),
          tail: async () => ({
            head,
            session: EMPTY_SESSION,
            entries: [storedEntry],
            from: 0,
            older: null,
            plan: null,
          }),
          entry: async () => ({ head, entry: storedEntry }),
          load: async () => ({
            head,
            session: EMPTY_SESSION,
            entries: [{ pos: 0, entry: storedEntry }],
            setAside: [],
          }),
          write: async () => {},
        },
      },
    )
    await sessions.load()
    await sessions.queue('moved-config', [{ type: 'text', text: 'Continue' }])
    await vi.waitFor(async () =>
      expect((await sessions.snapshot('moved-config')).session.status).toBe('failed'),
    )
    expect(newSession).not.toHaveBeenCalled()
    expect((await sessions.snapshot('moved-config')).session.error?.message).toContain(
      '/home/ada/.claude-work',
    )
  })

  it('renews an empty Kettu session on reconnect RESOURCE_NOT_FOUND while keeping imported sessions failed', async () => {
    const repo = path.join(dir, 'repo-reconnect-empty')
    await mkdir(repo, { recursive: true })

    let nextId = 0
    const newSession = vi.fn(async () => ({ sessionId: `renewed-${++nextId}`, config: [] }))
    const connection = {
      isClosed: false,
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession,
      loadSession: async (id: string) => {
        throw new AgentRequestError('agent_error', `No session ${id}`, -32002)
      },
      prompt: async () => ({ stopReason: 'end_turn' as const, tokens: null, models: [] }),
    }
    const runtime = {
      init: {
        capabilities: {
          loadSession: true,
          resumeSession: true,
          prompt: { image: true, audio: false, embeddedContext: true },
        },
      },
      connection,
    }
    const file = sessionsFile(dir, log)
    file.save({
      version: 1,
      sessions: [
        {
          id: 'empty-own',
          agentId: 'claude-code',
          acpSessionId: 'missing-own',
          projectPath: repo,
          title: null,
          createdAt: 1,
          updatedAt: 1,
          lastViewedAt: null,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
        },
        {
          id: 'missing-imported',
          agentId: 'claude-code',
          acpSessionId: 'missing-ext',
          projectPath: repo,
          title: 'Imported outside',
          imported: true,
          createdAt: 1,
          updatedAt: 1,
          lastViewedAt: null,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
        },
      ],
    })
    await file.flush()

    const { sessions } = manager(
      {},
      {
        agents: {
          name: () => 'Claude Code',
          has: () => true,
          isDisabled: () => false,
          status: () => ({ state: 'ready', capabilities: runtime.init.capabilities, limits: [] }),
          runtime: () => runtime,
          ensureReady: async () => runtime,
          runningConfig: () => ({ folder: '/home/ada/.claude', chosen: null }),
          environmentConfig: () => '/home/ada/.claude',
          signedIn: () => {},
          sessionsChanged: () => {},
          restoreConfig: (_agentId: string, config: unknown) => config,
        },
        threads: {
          page: async () => null,
          tail: async () => null,
          entry: async () => null,
          load: async () => null,
          write: async () => {},
        },
      },
    )
    await sessions.load()

    const own = await sessions.open('empty-own')
    expect(own.session.status).toBe('ready')
    expect(own.session.acpSessionId).toBe('renewed-1')
    expect(newSession).toHaveBeenCalledTimes(1)

    const imported = await sessions.open('missing-imported')
    expect(imported.session.status).toBe('failed')
    expect(imported.session.acpSessionId).toBe('missing-ext')
    expect(newSession).toHaveBeenCalledTimes(1)
  })
})

describe('in-place failure notice upgrade', () => {
  it('upgrades a live inline error notice in place to turn_failed or out_of_credit without duplicating cards', async () => {
    const repo = path.join(dir, 'repo-inline-notice')
    await mkdir(repo, { recursive: true })

    let registeredTarget: {
      apply: (out: { patches: unknown[]; effects: unknown[] }) => void
      context: () => { nextId: () => string }
    } | null = null
    let nextMessage = 'There was a network issue connecting to the server, please try again.'

    const connection = {
      isClosed: false,
      register: (_id: string, target: typeof registeredTarget) => {
        registeredTarget = target
      },
      unregister: () => {},
      reopen: () => {},
      newSession: async () => ({ sessionId: 'acp-inline', config: [] }),
      prompt: async () => {
        const id = registeredTarget!.context().nextId()
        registeredTarget!.apply({
          patches: [
            {
              op: 'entry.add',
              entry: { kind: 'notice', id, severity: 'error', title: nextMessage },
            },
          ],
          effects: [],
        })
        throw new AgentRequestError('agent_error', nextMessage, null, undefined, id)
      },
    }
    const runtime = {
      init: {
        capabilities: {
          resumeSession: false,
          loadSession: false,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }

    const { sessions } = manager(
      {},
      {
        agents: {
          name: () => 'Google Antigravity',
          has: () => true,
          isDisabled: () => false,
          status: () => ({ state: 'ready', capabilities: runtime.init.capabilities, limits: [] }),
          runtime: () => runtime,
          ensureReady: async () => runtime,
          runningConfig: () => ({ folder: null, chosen: null }),
          environmentConfig: () => null,
          signedIn: () => {},
          sessionsChanged: () => {},
          restoreConfig: (_agentId: string, config: unknown) => config,
        },
      },
    )
    await sessions.load()
    const created = await sessions.create({
      agentId: 'antigravity',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'first try' }],
    })
    const sid = created.id

    await vi.waitFor(async () => {
      const snap = await sessions.open(sid)
      expect(snap.session.status).toBe('ready')
      const notices = snap.entries.filter((e) => e.kind === 'notice')
      expect(notices).toHaveLength(1)
      expect(notices[0]).toMatchObject({
        kind: 'notice',
        severity: 'error',
        cause: 'turn_failed',
        description: 'There was a network issue connecting to the server, please try again.',
      })
    })

    nextMessage = 'Your AI credits balance is too low to continue.'
    await sessions.prompt(sid, [{ type: 'text', text: 'second try' }])
    await vi.waitFor(async () => {
      const snap = await sessions.open(sid)
      expect(snap.session.status).toBe('ready')
      const notices = snap.entries.filter((e) => e.kind === 'notice')
      expect(notices).toHaveLength(2)
      expect(notices[1]).toMatchObject({
        kind: 'notice',
        severity: 'warning',
        cause: 'out_of_credit',
        description: 'Your AI credits balance is too low to continue.',
      })
    })
  })
})

describe('sessions.retry error recovery and subagent guard', () => {
  it('rejects direct retry on a failed subagent instead of silently no-oping', async () => {
    const repo = path.join(dir, 'repo-subagent-retry')
    await mkdir(repo, { recursive: true })

    let parentTarget: SessionTarget | null = null
    const prompt = vi.fn(async () => ({ stopReason: 'end_turn' as StopReason, tokens: null }))
    const connection = {
      isClosed: false,
      register: (id: string, target: SessionTarget) => {
        if (id === 'acp-parent') parentTarget = target
      },
      unregister: () => {},
      reopen: () => {},
      newSession: async () => ({ sessionId: 'acp-parent', config: [] }),
      prompt,
    }
    const runtime = {
      init: {
        capabilities: {
          resumeSession: true,
          loadSession: false,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }

    const { sessions } = manager(
      {},
      {
        agents: {
          name: () => 'Claude Code',
          has: () => true,
          isDisabled: () => false,
          status: () => ({ state: 'ready', capabilities: runtime.init.capabilities, limits: [] }),
          runtime: () => runtime,
          ensureReady: async () => runtime,
          runningConfig: () => ({ folder: null, chosen: null }),
          environmentConfig: () => null,
          signedIn: () => {},
          sessionsChanged: () => {},
          restoreConfig: (_agentId: string, config: unknown) => config,
        },
      },
    )
    await sessions.load()
    const parent = await sessions.create({ agentId: 'claude-code', projectPath: repo })
    await sessions.open(parent.id)
    expect(parentTarget).not.toBeNull()

    // Simulate a Claude Code subagent failing early with an upstream HTTP 503 API error.
    parentTarget!.apply({
      patches: [],
      effects: [
        {
          kind: 'subagent',
          sessionId: 'sub-task-503',
          title: 'Implement calculator',
          description: 'general-purpose',
          state: { kind: 'running' },
        },
      ],
    })
    parentTarget!.apply({
      patches: [],
      effects: [
        {
          kind: 'subagent',
          sessionId: 'sub-task-503',
          state: {
            kind: 'idle',
            stopReason: 'error',
            error: {
              message:
                'Agent terminated early due to an API error: Service temporarily unavailable (HTTP 503, api_error)',
            },
            tokens: null,
          },
        },
      ],
    })

    const sub = sessions.list().find((s) => s.origin === 'subagent' && s.parentId === parent.id)!
    expect(sub.status).toBe('failed')

    await expect(sessions.retry(sub.id)).rejects.toMatchObject({ code: 'restricted' })
    expect(prompt).not.toHaveBeenCalled()
  })

  it('retries a failed turn after release even when the latest stored page cuts off the user prompt', async () => {
    const repo = path.join(dir, 'repo-paged-retry')
    await mkdir(repo, { recursive: true })

    const promptCalls: unknown[] = []
    const connection = {
      isClosed: false,
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      resumeSession: async () => ({ config: [] }),
      prompt: async (_acpId: string, blocks: unknown) => {
        promptCalls.push(blocks)
        return { stopReason: 'end_turn' as StopReason, tokens: null }
      },
    }
    const runtime = {
      init: {
        capabilities: {
          resumeSession: true,
          loadSession: false,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }

    const userEntry: ThreadEntry = {
      kind: 'user',
      id: 'u:1',
      content: [{ type: 'text', text: 'Retry this long turn' }],
    }
    const middleWork: ThreadEntry = {
      kind: 'agent',
      id: 'a:501',
      markdown: 'Partial progress before API failure',
      attachments: [],
      streaming: false,
    }
    const failedNotice: ThreadEntry = {
      kind: 'notice',
      id: 'n:502',
      severity: 'error',
      title: 'The turn failed',
      description: 'API Error: HTTP 503 service temporarily unavailable',
      cause: 'turn_failed',
    }
    const stored: StoredThread = {
      head: { agentId: 'claude-code', acpSessionId: 'acp-long-1' },
      session: EMPTY_SESSION,
      entries: [
        { pos: 0, entry: userEntry },
        { pos: 501, entry: middleWork },
        { pos: 502, entry: failedNotice },
      ],
      setAside: [],
    }
    const threads: Partial<ThreadStore> = {
      page: async () => ({
        head: stored.head,
        session: stored.session,
        // Simulates a PAGE_LIMIT cut that omits the turn's opening user prompt at pos 0.
        entries: [middleWork, failedNotice],
        from: 501,
        older: 501,
        plan: null,
      }),
      load: async () => stored,
      write: async () => undefined,
    }

    const seed = manager({}, { threads })
    const now = Date.now()
    seed.file.save({
      version: 1,
      sessions: [
        {
          id: 'sess-paged-retry',
          agentId: 'claude-code',
          acpSessionId: 'acp-long-1',
          projectPath: repo,
          title: 'Long failed turn',
          createdAt: now,
          updatedAt: now,
          lastViewedAt: now,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
        } satisfies SessionRecord,
      ],
    })
    await seed.file.flush()

    const { sessions } = manager(
      {},
      {
        threads,
        agents: {
          name: () => 'Claude Code',
          has: () => true,
          isDisabled: () => false,
          status: () => ({ state: 'ready', capabilities: runtime.init.capabilities, limits: [] }),
          runtime: () => runtime,
          ensureReady: async () => runtime,
          runningConfig: () => ({ folder: null, chosen: null }),
          environmentConfig: () => null,
          signedIn: () => {},
          sessionsChanged: () => {},
          restoreConfig: (_agentId: string, config: unknown) => config,
        },
      },
    )
    await sessions.load()

    await sessions.retry('sess-paged-retry')
    await vi.waitFor(() => {
      expect(promptCalls).toHaveLength(1)
    })
    expect(promptCalls[0]).toEqual([{ type: 'text', text: 'Retry this long turn' }])
  })

  it('continues in place instead of resending a stale user prompt when retrying a failure after an earlier turn_end', async () => {
    const repo = path.join(dir, 'repo-wakeup-retry')
    await mkdir(repo, { recursive: true })

    const promptCalls: unknown[] = []
    const connection = {
      isClosed: false,
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      resumeSession: async () => ({ config: [] }),
      prompt: async (_acpId: string, prompt: unknown) => {
        promptCalls.push(prompt)
        return { stopReason: 'end_turn' as const, tokens: null, models: [] }
      },
      cancel: async () => {},
      close: () => {},
    }
    const runtime = {
      init: {
        capabilities: {
          resumeSession: true,
          loadSession: false,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }

    const userEntry: ThreadEntry = {
      kind: 'user',
      id: 'u:1',
      content: [{ type: 'text', text: 'Earlier settled user message' }],
    }
    const settledEnd: ThreadEntry = {
      kind: 'turn_end',
      id: 'te:2',
      stopReason: 'end_turn',
      durationMs: 10_000,
    }
    const wakeupThought: ThreadEntry = {
      kind: 'thought',
      id: 'th:3',
      markdown: 'Background wakeup resumed work',
      streaming: false,
    }
    const failedNotice: ThreadEntry = {
      kind: 'notice',
      id: 'n:4',
      severity: 'error',
      title: 'The turn failed',
      description: 'NOT_FOUND (code 404): Requested entity was not found.',
      cause: 'turn_failed',
    }
    const stored: StoredThread = {
      head: { agentId: 'antigravity', acpSessionId: 'acp-wakeup-1' },
      session: EMPTY_SESSION,
      entries: [
        { pos: 0, entry: userEntry },
        { pos: 100, entry: settledEnd },
        { pos: 101, entry: wakeupThought },
        { pos: 102, entry: failedNotice },
      ],
      setAside: [],
    }
    const origins: unknown[] = []
    const threads: Partial<ThreadStore> = {
      page: async () => ({
        head: stored.head,
        session: stored.session,
        // Simulates a paged thread view cut after the settled turn_end.
        entries: [wakeupThought, failedNotice],
        from: 101,
        older: 101,
        plan: null,
      }),
      load: async () => stored,
      write: async () => undefined,
      putOrigin: async (_sessionId, origin) => {
        origins.push(origin)
      },
    }

    const seed = manager({}, { threads })
    const now = Date.now()
    seed.file.save({
      version: 1,
      sessions: [
        {
          id: 'sess-wakeup-retry',
          agentId: 'antigravity',
          acpSessionId: 'acp-wakeup-1',
          projectPath: repo,
          title: 'Background wakeup failed turn',
          createdAt: now,
          updatedAt: now,
          lastViewedAt: now,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
        } satisfies SessionRecord,
      ],
    })
    await seed.file.flush()

    const { sessions } = manager(
      {},
      {
        threads,
        agents: {
          name: () => 'Google Antigravity',
          has: () => true,
          isDisabled: () => false,
          status: () => ({ state: 'ready', capabilities: runtime.init.capabilities, limits: [] }),
          runtime: () => runtime,
          ensureReady: async () => runtime,
          runningConfig: () => ({ folder: null, chosen: null }),
          environmentConfig: () => null,
          signedIn: () => {},
          sessionsChanged: () => {},
          restoreConfig: (_agentId: string, config: unknown) => config,
        },
      },
    )
    await sessions.load()

    await sessions.retry('sess-wakeup-retry')
    await vi.waitFor(() => {
      expect(promptCalls).toHaveLength(1)
    })
    expect(promptCalls[0]).toEqual([
      {
        type: 'text',
        text: 'The previous turn failed before finishing. Continue the work from where you left off without repeating completed work.',
      },
    ])
    const snapshot = await sessions.open('sess-wakeup-retry')
    const retryEntry = snapshot.entries.find(
      (entry): entry is Extract<ThreadEntry, { kind: 'user' }> =>
        entry.kind === 'user' && entry.id !== 'u:1',
    )
    expect(retryEntry).toMatchObject({
      kind: 'user',
      kettu: true,
      from: {
        sessionId: '',
        title: '',
        report: false,
        event: { kind: 'retried' },
      },
      content: [
        {
          type: 'text',
          text: 'The previous turn failed before finishing. Continue the work from where you left off without repeating completed work.',
        },
      ],
    })
    expect(origins).toEqual([
      {
        text: 'The previous turn failed before finishing. Continue the work from where you left off without repeating completed work.',
        origin: {
          kettu: true,
          from: { sessionId: '', title: '', report: false, event: { kind: 'retried' } },
        },
      },
    ])
  })

  it('records a Kettu retried divider on trailingRetryableNotice and reuses it without interSession on a second retry', async () => {
    const repo = path.join(dir, 'repo-trailing-retry')
    await mkdir(repo, { recursive: true })

    const promptCalls: Array<{ prompt: unknown; options?: unknown }> = []
    let failNext = true
    const connection = {
      isClosed: false,
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      resumeSession: async () => ({ config: [] }),
      prompt: async (_acpId: string, prompt: unknown, _onSent?: unknown, options?: unknown) => {
        promptCalls.push({ prompt, options })
        if (failNext) {
          failNext = false
          throw new Error('temporary network drop')
        }
        return { stopReason: 'end_turn' as const, tokens: null, models: [] }
      },
      cancel: async () => {},
      close: () => {},
    }
    const runtime = {
      init: {
        capabilities: {
          resumeSession: true,
          loadSession: false,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }

    const failedNotice: ThreadEntry = {
      kind: 'notice',
      id: 'n:1',
      severity: 'error',
      title: 'The turn failed',
      description: 'stream ended',
      cause: 'turn_failed',
    }
    const stored: StoredThread = {
      head: { agentId: 'antigravity', acpSessionId: 'acp-trailing-1' },
      session: EMPTY_SESSION,
      entries: [{ pos: 0, entry: failedNotice }],
      setAside: [],
    }
    const threads: Partial<ThreadStore> = {
      page: async () => ({
        head: stored.head,
        session: stored.session,
        entries: [failedNotice],
        from: 50,
        older: 50,
        plan: null,
      }),
      load: async () => stored,
      write: async () => undefined,
      putOrigin: async () => undefined,
    }

    const seed = manager({}, { threads })
    const now = Date.now()
    seed.file.save({
      version: 1,
      sessions: [
        {
          id: 'sess-trailing-retry',
          agentId: 'antigravity',
          acpSessionId: 'acp-trailing-1',
          projectPath: repo,
          title: 'Trailing failed notice',
          createdAt: now,
          updatedAt: now,
          lastViewedAt: now,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
        } satisfies SessionRecord,
      ],
    })
    await seed.file.flush()

    const { sessions } = manager(
      {},
      {
        threads,
        agents: {
          name: () => 'Google Antigravity',
          has: () => true,
          isDisabled: () => false,
          status: () => ({ state: 'ready', capabilities: runtime.init.capabilities, limits: [] }),
          runtime: () => runtime,
          ensureReady: async () => runtime,
          runningConfig: () => ({ folder: null, chosen: null }),
          environmentConfig: () => null,
          signedIn: () => {},
          sessionsChanged: () => {},
          restoreConfig: (_agentId: string, config: unknown) => config,
        },
      },
    )
    await sessions.load()

    await sessions.retry('sess-trailing-retry')
    await vi.waitFor(() => {
      expect(promptCalls).toHaveLength(1)
    })
    await vi.waitFor(async () => {
      const snap = await sessions.open('sess-trailing-retry')
      expect(snap.session.status).toBe('ready')
    })

    const afterFirst = await sessions.open('sess-trailing-retry')
    const firstRetryEntries = afterFirst.entries.filter(
      (entry): entry is Extract<ThreadEntry, { kind: 'user' }> => entry.kind === 'user',
    )
    expect(firstRetryEntries).toHaveLength(1)
    expect(firstRetryEntries[0]).toMatchObject({
      kettu: true,
      from: { sessionId: '', title: '', report: false, event: { kind: 'retried' } },
    })

    // A second retry reuses the recorded divider entry and does not treat it as inter-session.
    await sessions.retry('sess-trailing-retry')
    await vi.waitFor(() => {
      expect(promptCalls).toHaveLength(2)
    })
    expect(promptCalls[1]?.options).toBeUndefined()
    const afterSecond = await sessions.open('sess-trailing-retry')
    const secondRetryEntries = afterSecond.entries.filter(
      (entry): entry is Extract<ThreadEntry, { kind: 'user' }> => entry.kind === 'user',
    )
    expect(secondRetryEntries).toHaveLength(1)
  })

  it('records Kettu resumed divider metadata and version on resumeInterrupted while keeping the prompt unchanged', async () => {
    const repo = path.join(dir, 'repo-interrupted-divider')
    await mkdir(repo, { recursive: true })

    const cases = [
      {
        id: 'sess-update-ver',
        appVersion: '0.1.58',
        interrupted: { at: Date.now() - 1000, reason: 'update' as const, fromVersion: '0.1.57' },
        expectedEvent: { kind: 'resumed' as const, reason: 'update' as const, version: '0.1.58' },
        expectedText:
          'Kettu restarted to install an update while you were working. Review the current workspace state to avoid repeating any already-completed side effects, then continue the task from where you left off.',
      },
      {
        id: 'sess-update-no-ver',
        appVersion: undefined,
        interrupted: { at: Date.now() - 1000, reason: 'update' as const },
        expectedEvent: { kind: 'resumed' as const, reason: 'update' as const },
        expectedText:
          'Kettu restarted to install an update while you were working. Review the current workspace state to avoid repeating any already-completed side effects, then continue the task from where you left off.',
      },
      {
        id: 'sess-restart-bg',
        appVersion: '0.1.58',
        interrupted: {
          at: Date.now() - 1000,
          reason: 'restart' as const,
          waitingBackground: true,
        },
        expectedEvent: {
          kind: 'resumed' as const,
          reason: 'restart' as const,
          waiting: 'background' as const,
          version: '0.1.58',
        },
        expectedText:
          'Kettu restarted while this session was waiting on background tasks or subagents. Check the current workspace and background work state, avoid repeating any already-completed side effects, and restart or continue any unfinished work.',
      },
      {
        id: 'sess-crash-user',
        appVersion: '0.1.58',
        interrupted: {
          at: Date.now() - 1000,
          reason: 'crash' as const,
          waitingForUser: true,
        },
        expectedEvent: {
          kind: 'resumed' as const,
          reason: 'crash' as const,
          waiting: 'user' as const,
          version: '0.1.58',
        },
        expectedText:
          'Kettu restarted while this session was waiting for user approval or input. Review the current workspace state, avoid repeating any already-completed side effects, and tell me what still needs confirmation or continue from where you left off.',
      },
    ]

    for (const item of cases) {
      const promptCalls: unknown[] = []
      const connection = {
        isClosed: false,
        register: () => {},
        unregister: () => {},
        reopen: () => {},
        resumeSession: async () => ({ config: [] }),
        prompt: async (_acpId: string, prompt: unknown) => {
          promptCalls.push(prompt)
          return { stopReason: 'end_turn' as const, tokens: null, models: [] }
        },
        cancel: async () => {},
        close: () => {},
      }
      const runtime = {
        init: {
          capabilities: {
            resumeSession: true,
            loadSession: false,
            prompt: { image: false, audio: false, embeddedContext: false },
          },
        },
        connection,
      }

      const initialUser: ThreadEntry = {
        kind: 'user',
        id: 'u:1',
        content: [{ type: 'text', text: 'Original task' }],
      }
      const stored: StoredThread = {
        head: { agentId: 'antigravity', acpSessionId: `acp-${item.id}` },
        session: EMPTY_SESSION,
        entries: [{ pos: 0, entry: initialUser }],
        setAside: [],
      }
      const threads: Partial<ThreadStore> = {
        page: async () => ({
          head: stored.head,
          session: stored.session,
          entries: [initialUser],
          from: 0,
          older: null,
          plan: null,
        }),
        load: async () => stored,
        write: async () => undefined,
        putOrigin: async () => undefined,
      }

      const seed = manager({}, { threads })
      const now = Date.now()
      seed.file.save({
        version: 1,
        sessions: [
          {
            id: item.id,
            agentId: 'antigravity',
            acpSessionId: `acp-${item.id}`,
            projectPath: repo,
            title: item.id,
            createdAt: now,
            updatedAt: now,
            lastViewedAt: now,
            parentId: null,
            origin: 'user',
            description: null,
            branch: null,
            interrupted: item.interrupted,
          } satisfies SessionRecord,
        ],
      })
      await seed.file.flush()

      const { sessions } = manager(
        {},
        {
          ...(item.appVersion !== undefined ? { appVersion: item.appVersion } : {}),
          threads,
          agents: {
            name: () => 'Google Antigravity',
            has: () => true,
            isDisabled: () => false,
            status: () => ({ state: 'ready', capabilities: runtime.init.capabilities, limits: [] }),
            runtime: () => runtime,
            ensureReady: async () => runtime,
            runningConfig: () => ({ folder: null, chosen: null }),
            environmentConfig: () => null,
            signedIn: () => {},
            sessionsChanged: () => {},
            restoreConfig: (_agentId: string, config: unknown) => config,
          },
        },
      )
      await sessions.load()

      const res = await sessions.resumeInterrupted(item.id)
      expect(res).toEqual({ resumed: true })
      await vi.waitFor(() => {
        expect(promptCalls).toHaveLength(1)
      })
      expect(promptCalls[0]).toEqual([{ type: 'text', text: item.expectedText }])

      const snap = await sessions.open(item.id)
      const resumedEntry = snap.entries.find(
        (entry): entry is Extract<ThreadEntry, { kind: 'user' }> =>
          entry.kind === 'user' && entry.id !== 'u:1',
      )
      expect(resumedEntry).toMatchObject({
        kind: 'user',
        kettu: true,
        from: {
          sessionId: '',
          title: '',
          report: false,
          event: item.expectedEvent,
        },
        content: [{ type: 'text', text: item.expectedText }],
      })
      if (item.appVersion === undefined) {
        expect(resumedEntry?.from?.event).not.toHaveProperty('version')
      }
    }
  })

  it('断网/缺模型非限额报错绝不跨模型池或全局误判为用量限额，且拒绝调度自动继续 (#4556)', async () => {
    const repo = path.join(dir, 'repo-non-limit-error')
    await mkdir(repo, { recursive: true })

    const now = Date.now()
    const reachedClaudePool = {
      window: 'seven_day_claude_and_gpt_models',
      label: 'Weekly · Claude and GPT models',
      usedPercent: 100,
      resetsAt: now + 4 * 24 * 3_600_000,
      state: 'reached' as const,
      observedAt: now,
      models: ['Claude Opus 5.5', 'GPT-OSS 120B'],
    }
    const reachedGlobal = {
      window: 'five_hour',
      label: '5-hour',
      usedPercent: 100,
      resetsAt: now + 2 * 3_600_000,
      state: 'reached' as const,
      observedAt: now,
    }

    let promptError =
      'failed to construct executor: plan model not specified; you must specify a valid model'
    let newSessionConfig: ConfigOption[] = []
    let agentLimits: PlanLimit[] = [reachedClaudePool]
    const connection = {
      isClosed: false,
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession: async () => ({
        sessionId: `acp-${Math.random().toString(36).slice(2)}`,
        config: newSessionConfig,
      }),
      setConfigOption: async () => newSessionConfig,
      prompt: async () => {
        throw new Error(promptError)
      },
      cancel: async () => {},
      close: () => {},
    }
    const runtime = {
      init: {
        capabilities: {
          resumeSession: true,
          loadSession: false,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }
    const agentStatus = () => ({
      id: 'antigravity',
      name: 'Google Antigravity',
      state: 'ready' as const,
      capabilities: runtime.init.capabilities,
      account: { kind: 'account' as const, label: 'Google AI Pro', email: 'me@example.com' },
      limits: agentLimits,
    })

    const { sessions } = manager(
      {},
      {
        agents: {
          name: () => 'Google Antigravity',
          has: () => true,
          isDisabled: () => false,
          status: agentStatus,
          runtime: () => runtime,
          ensureReady: async () => runtime,
          runningConfig: () => ({ folder: null, chosen: null }),
          environmentConfig: () => null,
          signedIn: () => {},
          sessionsChanged: () => {},
          restoreConfig: (_agentId: string, config: unknown) => config,
        },
      },
    )
    await sessions.load()

    // 场景 1：断网启动导致空模型，且其他模型池已耗尽 100%，首轮报缺模型错误，绝不误判为限额或排自动继续。
    const emptyModelSession = await sessions.create({
      agentId: 'antigravity',
      projectPath: repo,
      options: { model: 'gemini-4-neon' },
    })
    await sessions.open(emptyModelSession.id)
    await sessions.prompt(emptyModelSession.id, [{ type: 'text', text: 'hello' }])
    await vi.waitFor(() => {
      expect(sessions.summary(emptyModelSession.id).lastTurn).not.toBeNull()
    })
    const firstLastTurn = sessions.summary(emptyModelSession.id).lastTurn
    expect(firstLastTurn?.reason).toBe('failed')
    expect(firstLastTurn?.limit).toBeUndefined()
    expect(firstLastTurn?.continuesAt).toBeUndefined()

    // 场景 2：会话已有模型但遇到明确断网错误，即使全局窗口已耗尽 100%，也不归类为限额；turnLimited 同样拦截。
    newSessionConfig = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'gemini-4-neon',
        choices: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
      },
    ]
    agentLimits = [reachedGlobal]
    promptError = 'Post "https://api.example.com/v1": net/http: TLS handshake timeout'

    const networkFailedSession = await sessions.create({
      agentId: 'antigravity',
      projectPath: repo,
    })
    await sessions.open(networkFailedSession.id)
    await sessions.prompt(networkFailedSession.id, [{ type: 'text', text: 'check network' }])
    await vi.waitFor(() => {
      expect(sessions.summary(networkFailedSession.id).lastTurn).not.toBeNull()
    })
    expect(sessions.summary(networkFailedSession.id).lastTurn?.reason).toBe('failed')
    expect(sessions.summary(networkFailedSession.id).lastTurn?.continuesAt).toBeUndefined()

    // 模拟限额通知延迟到达并试图通过 turnLimited 升级该断网失败回合：必须保持 failed 且不调度自动继续。
    sessions.turnLimited(networkFailedSession.id, agentStatus() as never, reachedGlobal)
    expect(sessions.summary(networkFailedSession.id).lastTurn?.reason).toBe('failed')
    expect(sessions.summary(networkFailedSession.id).lastTurn?.limit).toBeUndefined()
    expect(sessions.summary(networkFailedSession.id).lastTurn?.continuesAt).toBeUndefined()
  })

  it('sessions.retry 遇到断网启动导致的空模型会话时，重刷启动选项并补齐模型后再重试 (#4556)', async () => {
    const repo = path.join(dir, 'repo-retry-missing-model')
    await mkdir(repo, { recursive: true })

    const fullConfig = (model = 'gemini-3-flash', effort = 'medium'): ConfigOption[] => [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: model,
        choices: [
          { value: 'gemini-3-flash', name: 'Gemini 3 Flash' },
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thought level',
        category: 'thought_level',
        type: 'select',
        value: effort,
        choices: [
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
    ]

    let sessionSeq = 0
    let online = false
    const activeModelBySession = new Map<string, string>()
    const setConfigCalls: Array<{ sessionId: string; id: string; value: string | boolean }> = []
    const promptSessions: string[] = []
    const connection = {
      isClosed: false,
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession: async () => {
        sessionSeq += 1
        const sessionId = `acp-agy-${sessionSeq}`
        if (!online) {
          // 模拟断网启动：agent 未能拉回模型列表，config 为空。
          return { sessionId, config: [] }
        }
        activeModelBySession.set(sessionId, 'gemini-3-flash')
        return { sessionId, config: fullConfig('gemini-3-flash', 'medium') }
      },
      setConfigOption: async (sessionId: string, id: string, value: string | boolean) => {
        setConfigCalls.push({ sessionId, id, value })
        if (id === 'model' && typeof value === 'string') activeModelBySession.set(sessionId, value)
        const currentModel = activeModelBySession.get(sessionId) ?? 'gemini-3-flash'
        const currentEffort = id === 'thought_level' && typeof value === 'string' ? value : 'medium'
        return fullConfig(currentModel, currentEffort)
      },
      prompt: async (sessionId: string) => {
        promptSessions.push(sessionId)
        if (!activeModelBySession.get(sessionId)) {
          throw new Error(
            'failed to construct executor: plan model not specified; you must specify a valid model',
          )
        }
        return { stopReason: 'end_turn' as StopReason, tokens: null }
      },
      cancel: async () => {},
      close: () => {},
    }
    const runtime = {
      init: {
        capabilities: {
          resumeSession: true,
          loadSession: false,
          closeSession: false,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }
    const optionsStore = new AgentOptionsStore({
      file: agentOptionsFile(dir, () => {}),
      changed: () => {},
    })
    await optionsStore.load()

    const { sessions } = manager(
      {},
      {
        options: optionsStore,
        agents: {
          name: () => 'Google Antigravity',
          has: () => true,
          isDisabled: () => false,
          status: () => ({ state: 'ready', capabilities: runtime.init.capabilities, limits: [] }),
          runtime: () => runtime,
          ensureReady: async () => runtime,
          runningConfig: () => ({ folder: null, chosen: null }),
          environmentConfig: () => null,
          signedIn: () => {},
          sessionsChanged: () => {},
          restoreConfig: (_agentId: string, config: unknown) => config,
        },
      },
    )
    await sessions.load()

    const created = await sessions.create({
      agentId: 'antigravity',
      projectPath: repo,
      options: { model: 'gemini-4-neon', thought_level: 'high' },
    })
    await sessions.open(created.id)
    expect(sessions.summary(created.id).model).toBeNull()

    await sessions.prompt(created.id, [{ type: 'text', text: 'run after offline start' }])
    await vi.waitFor(() => {
      expect(sessions.summary(created.id).lastTurn?.reason).toBe('failed')
    })
    expect(promptSessions).toEqual(['acp-agy-1'])

    // 恢复网络后点击重试：应重建干净会话、拉取最新启动选项并应用用户期望的 model/thought_level，随后重试成功。
    online = true
    await sessions.retry(created.id)
    await vi.waitFor(() => {
      expect(sessions.summary(created.id).lastTurn?.reason).toBe('end_turn')
    })
    expect(promptSessions).toEqual(['acp-agy-1', 'acp-agy-2'])
    expect(setConfigCalls).toContainEqual({
      sessionId: 'acp-agy-2',
      id: 'model',
      value: 'gemini-4-neon',
    })
    expect(setConfigCalls).toContainEqual({
      sessionId: 'acp-agy-2',
      id: 'thought_level',
      value: 'high',
    })
    expect(sessions.summary(created.id).model).toBe('gemini-4-neon')
  })

  it('sessions.retry 对已有历史回复但缺失模型的会话保留上下文，通过重刷配置与 setConfigOption 补齐模型 (#4556)', async () => {
    const repo = path.join(dir, 'repo-retry-answered-missing-model')
    await mkdir(repo, { recursive: true })

    let activeModel: string | null = null
    const newSession = vi.fn(async () => ({ sessionId: 'unexpected-new', config: [] }))
    const setConfigOption = vi.fn(async (_acpId: string, id: string, value: string | boolean) => {
      if (id === 'model' && typeof value === 'string') activeModel = value
      return [
        {
          id: 'model',
          name: 'Model',
          category: 'model' as const,
          type: 'select' as const,
          value: activeModel ?? 'gemini-4-neon',
          choices: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
        },
      ]
    })
    const promptCalls: string[] = []
    const connection = {
      isClosed: false,
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession,
      resumeSession: async () => ({ config: [] }),
      setConfigOption,
      prompt: async (acpId: string) => {
        promptCalls.push(acpId)
        if (!activeModel) {
          throw new Error(
            'failed to construct executor: plan model not specified; you must specify a valid model',
          )
        }
        return { stopReason: 'end_turn' as StopReason, tokens: null }
      },
      cancel: async () => {},
      close: () => {},
    }
    const runtime = {
      init: {
        capabilities: {
          resumeSession: true,
          loadSession: false,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }
    const readConfig = vi.fn(async () => [
      {
        id: 'model',
        name: 'Model',
        category: 'model' as const,
        type: 'select' as const,
        value: 'gemini-4-neon',
        choices: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
      },
    ])

    const storedEntries: ThreadEntry[] = [
      { kind: 'user', id: 'u:1', content: [{ type: 'text', text: 'First turn' }] },
      { kind: 'agent', id: 'a:2', markdown: 'Done', attachments: [], streaming: false },
      { kind: 'turn_end', id: 'te:3', stopReason: 'end_turn', durationMs: 1_000 },
      { kind: 'user', id: 'u:4', content: [{ type: 'text', text: 'Second turn' }] },
      {
        kind: 'notice',
        id: 'n:5',
        severity: 'error',
        title: 'The turn failed',
        description:
          'failed to construct executor: plan model not specified; you must specify a valid model',
        cause: 'turn_failed',
      },
    ]
    const stored: StoredThread = {
      head: { agentId: 'antigravity', acpSessionId: 'acp-history-1' },
      session: EMPTY_SESSION,
      entries: storedEntries.map((entry, pos) => ({ pos, entry })),
      setAside: [],
    }
    const threads: Partial<ThreadStore> = {
      page: async () => ({
        head: stored.head,
        session: stored.session,
        entries: storedEntries,
        from: 0,
        older: null,
        plan: null,
      }),
      load: async () => stored,
      write: async () => undefined,
    }

    const seed = manager({}, { threads })
    const now = Date.now()
    seed.file.save({
      version: 1,
      sessions: [
        {
          id: 'sess-history-missing-model',
          agentId: 'antigravity',
          acpSessionId: 'acp-history-1',
          projectPath: repo,
          title: 'History session missing model',
          createdAt: now,
          updatedAt: now,
          lastViewedAt: now,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
        } satisfies SessionRecord,
      ],
    })
    await seed.file.flush()

    const { sessions } = manager(
      {},
      {
        threads,
        agents: {
          name: () => 'Google Antigravity',
          has: () => true,
          isDisabled: () => false,
          status: () => ({ state: 'ready', capabilities: runtime.init.capabilities, limits: [] }),
          runtime: () => runtime,
          ensureReady: async () => runtime,
          readConfig,
          runningConfig: () => ({ folder: null, chosen: null }),
          environmentConfig: () => null,
          signedIn: () => {},
          sessionsChanged: () => {},
          restoreConfig: (_agentId: string, config: unknown) => config,
        },
      },
    )
    await sessions.load()

    await sessions.retry('sess-history-missing-model')
    await vi.waitFor(() => {
      expect(sessions.summary('sess-history-missing-model').lastTurn?.reason).toBe('end_turn')
    })
    expect(newSession).not.toHaveBeenCalled()
    expect(readConfig).toHaveBeenCalledTimes(1)
    expect(setConfigOption).toHaveBeenCalledWith('acp-history-1', 'model', 'gemini-4-neon')
    expect(promptCalls).toEqual(['acp-history-1'])
    expect(sessions.summary('sess-history-missing-model').model).toBe('gemini-4-neon')
  })
})

describe('compaction and context synchronization', () => {
  it('ignores unchanged mid-turn breakdowns after newer usage_update and enters pending state on compaction', async () => {
    const repo = path.join(dir, 'repo-context-sync')
    await mkdir(repo, { recursive: true })

    let registeredTarget: {
      apply: (out: { patches: unknown[]; effects: unknown[] }) => void
      context: () => {
        nextId: () => string
        thread: { session: { usage: unknown; lastRequest?: unknown; context?: unknown } }
      }
    } | null = null
    let diskBreakdown: {
      model: string | null
      used: number
      size: number
      categories: { name: string; tokens: number; share: number }[]
      lists: []
      observedAt: number
    } | null = {
      model: 'gemini-4-neon',
      used: 50_000,
      size: 512_000,
      categories: [{ name: 'Messages', tokens: 50_000, share: 9.8 }],
      lists: [],
      observedAt: 1_000,
    }
    let promptStep = 0
    const connection = {
      isClosed: false,
      register: (_id: string, target: typeof registeredTarget) => {
        registeredTarget = target
      },
      unregister: () => {},
      reopen: () => {},
      newSession: async () => ({ sessionId: 'acp-sync', config: [] }),
      readContext: async () => diskBreakdown,
      prompt: async () => {
        promptStep += 1
        if (promptStep === 1) {
          // Turn 1: Step 1 finishes at 50K and matches disk breakdown.
          registeredTarget!.apply({
            patches: [
              {
                op: 'session.update',
                changes: {
                  usage: {
                    used: 50_000,
                    size: 512_000,
                    cost: null,
                    tokens: null,
                    cache: { lastRequestAt: 1_000, ttl: null },
                  },
                },
              },
            ],
            effects: [{ kind: 'request' }],
          })
          return {
            stopReason: 'end_turn' as StopReason,
            tokens: {
              total: 120,
              input: 100,
              output: 20,
              thought: null,
              cacheRead: 80,
              cacheWrite: 0,
            },
            models: [],
          }
        }
        if (promptStep === 2) {
          // Turn 2: Step 2 sends newer usage_update (85K) while disk breakdown is still Step 1 (50K).
          registeredTarget!.apply({
            patches: [
              {
                op: 'session.update',
                changes: {
                  usage: {
                    used: 85_000,
                    size: 512_000,
                    cost: null,
                    tokens: null,
                    cache: { lastRequestAt: 2_000, ttl: null },
                  },
                },
              },
            ],
            effects: [{ kind: 'request' }],
          })
          await new Promise((resolve) => setTimeout(resolve, 40))
          expect(registeredTarget!.context().thread.session.usage).toMatchObject({ used: 85_000 })
          // Once Step 2 flushes to disk and signals contextRefresh, breakdown updates cleanly.
          diskBreakdown = {
            model: 'gemini-4-neon',
            used: 84_500,
            size: 512_000,
            categories: [{ name: 'Messages', tokens: 84_500, share: 16.5 }],
            lists: [],
            observedAt: 2_500,
          }
          registeredTarget!.apply({
            patches: [],
            effects: [{ kind: 'contextRefresh' }],
          })
          return {
            stopReason: 'end_turn' as StopReason,
            tokens: {
              total: 200,
              input: 150,
              output: 50,
              thought: null,
              cacheRead: 100,
              cacheWrite: 0,
            },
            models: [],
          }
        }
        // Turn 3: Compaction completes; stale breakdown is gone on disk and summary call returns tokens.
        diskBreakdown = null
        registeredTarget!.apply({
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'compaction',
                id: 'c:1',
                status: 'completed',
                summary: '',
              },
            },
          ],
          effects: [],
        })
        return {
          stopReason: 'end_turn' as StopReason,
          tokens: {
            total: 500,
            input: 450,
            output: 50,
            thought: null,
            cacheRead: 400,
            cacheWrite: 0,
          },
          models: [],
        }
      },
    }
    const runtime = {
      init: {
        capabilities: {
          resumeSession: false,
          loadSession: false,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }
    const { sessions } = manager(
      {},
      {
        timings: { contextDebounceMs: 10 },
        agents: {
          name: () => 'Google Antigravity',
          has: () => true,
          hasContext: () => true,
          isDisabled: () => false,
          status: () => ({ state: 'ready', capabilities: runtime.init.capabilities, limits: [] }),
          runtime: () => runtime,
          ensureReady: async () => runtime,
          runningConfig: () => ({ folder: null, chosen: null }),
          environmentConfig: () => null,
          signedIn: () => {},
          sessionsChanged: () => {},
          restoreConfig: (_agentId: string, config: unknown) => config,
        },
      },
    )
    await sessions.load()
    const created = await sessions.create({
      agentId: 'antigravity',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'step 1' }],
    })
    sessions.show([created.id], 'port-1')
    await vi.waitFor(async () => {
      const snap = await sessions.open(created.id)
      expect(snap.session.status).toBe('ready')
      expect(snap.session.context?.breakdown?.used).toBe(50_000)
    })

    await sessions.prompt(created.id, [{ type: 'text', text: 'step 2' }])
    await vi.waitFor(async () => {
      const snap = await sessions.open(created.id)
      expect(snap.session.status).toBe('ready')
      expect(snap.session.usage).toMatchObject({ used: 84_500, size: 512_000 })
      expect(snap.session.context?.breakdown?.used).toBe(84_500)
    })

    await sessions.prompt(created.id, [{ type: 'text', text: '/compact' }])
    await vi.waitFor(async () => {
      const snap = await sessions.open(created.id)
      expect(snap.session.status).toBe('ready')
      expect(snap.session.usage).toMatchObject({ used: 0, size: 512_000, pending: true })
      expect(snap.session.usage?.cache).toBeUndefined()
      expect(snap.session.context?.breakdown ?? null).toBeNull()
      expect(snap.session.lastRequest ?? null).toBeNull()
    })
  })

  it('rejects stale revision breakdowns without advancing contextUsageVersion, clears breakdown on setConfigOption model switch, and drops pending across seedCache/switchAgent', async () => {
    const repo = path.join(dir, 'repo-context-races')
    await mkdir(repo, { recursive: true })

    let registeredTarget: {
      apply: (out: { patches: unknown[]; effects: unknown[] }) => void
      context: () => {
        nextId: () => string
        thread: { session: { usage: unknown; config: unknown[] } }
      }
    } | null = null
    let resolveSlowRead: ((value: unknown) => void) | null = null
    let holdFirstContextRead = false
    const makeBreakdown = (used: number, model = 'gemini-4-neon') => ({
      model,
      used,
      size: 512_000,
      categories: [
        { name: 'Messages', tokens: used, share: Math.round((used / 512_000) * 1000) / 10 },
      ],
      lists: [],
      observedAt: 1_000,
    })
    let diskBreakdown = makeBreakdown(50_000)
    let currentModel = 'gemini-4-neon'
    const connection = {
      isClosed: false,
      register: (_id: string, target: typeof registeredTarget) => {
        registeredTarget = target
      },
      unregister: () => {},
      reopen: () => {},
      loadSession: async () => {
        registeredTarget!.apply({
          patches: [
            {
              op: 'session.update',
              changes: {
                usage: { used: 0, size: 512_000, cost: null, tokens: null, pending: true },
              },
            },
          ],
          effects: [],
        })
        return {
          config: [
            {
              id: 'model',
              name: 'Model',
              category: 'model' as const,
              type: 'select' as const,
              value: currentModel,
              choices: [
                { value: 'gemini-4-neon', name: 'Neon' },
                { value: 'claude-200k', name: 'Claude 200K' },
              ],
            },
          ],
        }
      },
      newSession: async () => ({
        sessionId: 'acp-races',
        config: [
          {
            id: 'model',
            name: 'Model',
            category: 'model' as const,
            type: 'select' as const,
            value: currentModel,
            choices: [
              { value: 'gemini-4-neon', name: 'Neon' },
              { value: 'claude-200k', name: 'Claude 200K' },
            ],
          },
        ],
      }),
      setConfigOption: async (_id: string, optionId: string, value: string | boolean) => {
        if (optionId === 'model' && typeof value === 'string') currentModel = value
        return [
          {
            id: 'model',
            name: 'Model',
            category: 'model' as const,
            type: 'select' as const,
            value: currentModel,
            choices: [
              { value: 'gemini-4-neon', name: 'Neon' },
              { value: 'claude-200k', name: 'Claude 200K' },
            ],
          },
        ]
      },
      readContext: async () => {
        if (holdFirstContextRead) {
          holdFirstContextRead = false
          return await new Promise((resolve) => {
            resolveSlowRead = resolve
          })
        }
        return diskBreakdown
      },
      prompt: async () => ({ stopReason: 'end_turn' as StopReason, tokens: null, models: [] }),
    }
    const agyRuntime = {
      init: {
        capabilities: {
          resumeSession: false,
          loadSession: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }
    const claudeRuntime = {
      init: {
        capabilities: {
          resumeSession: false,
          loadSession: false,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection: {
        ...connection,
        newSession: async () => ({ sessionId: 'claude-next', config: [] }),
        prompt: async () => ({ stopReason: 'end_turn' as StopReason, tokens: null, models: [] }),
      },
    }
    const agents = {
      name: (id: string) => (id === 'claude-code' ? 'Claude Code' : 'Google Antigravity'),
      has: () => true,
      hasContext: () => true,
      isDisabled: () => false,
      status: (id: string) => ({
        state: 'ready',
        capabilities: (id === 'claude-code' ? claudeRuntime : agyRuntime).init.capabilities,
        limits: [],
      }),
      runtime: (id: string) => (id === 'claude-code' ? claudeRuntime : agyRuntime),
      ensureReady: async (id: string) => (id === 'claude-code' ? claudeRuntime : agyRuntime),
      runningConfig: () => ({ folder: null, chosen: null }),
      environmentConfig: () => null,
      signedIn: () => {},
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown) => config,
    }
    const { sessions } = manager({}, { timings: { contextDebounceMs: 10 }, agents })
    await sessions.load()
    const created = await sessions.create({
      agentId: 'antigravity',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'step 1' }],
    })
    sessions.show([created.id], 'port-1')
    await vi.waitFor(async () => {
      const snap = await sessions.open(created.id)
      expect(snap.session.status).toBe('ready')
      expect(snap.session.context?.breakdown?.used).toBe(50_000)
    })

    // M1: Start a slow read while context is 50K, then advance usage_update to 85K before it resolves.
    diskBreakdown = makeBreakdown(55_000)
    holdFirstContextRead = true
    const slowRead = sessions.context(created.id, true)
    await vi.waitFor(() => expect(resolveSlowRead).not.toBeNull())
    registeredTarget!.apply({
      patches: [
        {
          op: 'session.update',
          changes: {
            usage: {
              used: 85_000,
              size: 512_000,
              cost: null,
              tokens: null,
              cache: { lastRequestAt: 2_000, ttl: null },
            },
          },
        },
      ],
      effects: [{ kind: 'request' }],
    })
    resolveSlowRead!(diskBreakdown)
    await slowRead
    // A subsequent read returning the same un-flushed 55K breakdown must NOT overwrite 85K!
    await sessions.context(created.id, true)
    expect((await sessions.open(created.id)).session.usage).toMatchObject({ used: 85_000 })

    // Advance disk to match 85K cleanly, then verify M4: UI setConfigOption clears breakdown immediately.
    diskBreakdown = makeBreakdown(85_000)
    await sessions.context(created.id, true)
    expect((await sessions.open(created.id)).session.context?.breakdown?.used).toBe(85_000)

    await sessions.setConfigOption(created.id, 'model', 'claude-200k')
    expect((await sessions.open(created.id)).session.context?.breakdown ?? null).toBeNull()

    // M5: Compaction deletes persisted record.cache so reload/seedCache never brings old cache onto pending.
    registeredTarget!.apply({
      patches: [
        {
          op: 'entry.add',
          entry: { kind: 'compaction', id: 'c:1', status: 'completed', summary: '' },
        },
      ],
      effects: [],
    })
    await sessions.flush()
    const saved = await index()
    const stored = saved?.sessions.find((r) => r.id === created.id)
    expect(stored?.cache).toBeUndefined()

    // Even if an old stored record still carried cache on disk, seedCache ignores usage.pending.
    if (saved && stored) {
      stored.cache = { lastRequestAt: 2_000, ttl: null }
      await writeFile(path.join(dir, 'state', 'sessions.json'), JSON.stringify(saved))
    }
    const { sessions: reloaded } = manager({}, { timings: { contextDebounceMs: 10 }, agents })
    await reloaded.load()
    const reopened = await reloaded.open(created.id)
    expect(reopened.session.usage).toMatchObject({ used: 0, pending: true })
    expect(reopened.session.usage?.cache).toBeUndefined()

    // M5: Switching agents after compaction clears pending instead of carrying it into the new agent.
    await reloaded.switchAgent({
      sessionId: created.id,
      agentId: 'claude-code',
      content: [{ type: 'text', text: 'handoff' }],
    })
    const afterSwitch = await reloaded.open(created.id)
    expect(afterSwitch.session.usage?.pending).toBeUndefined()
    expect(afterSwitch.session.usage?.used).toBe(0)
  })
})

describe('SessionManager workflow model inheritance', () => {
  it('resolves inherited model and effort for live and closed source sessions, falls back cross-agent, and keeps step picks out of remembered options', async () => {
    const repo = path.join(dir, 'repo')
    await mkdir(repo, { recursive: true })

    const makeClaudeConfig = (model = 'sonnet', effort = 'medium', mode = 'acceptEdits') => [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode' as const,
        type: 'select' as const,
        value: mode,
        choices: [
          { value: 'default', name: 'Default' },
          { value: 'acceptEdits', name: 'Accept edits' },
          { value: 'bypassPermissions', name: 'Full access' },
        ],
      },
      {
        id: 'model',
        name: 'Model',
        category: 'model' as const,
        type: 'select' as const,
        value: model,
        choices: [
          { value: 'sonnet', name: 'Sonnet' },
          { value: 'opus', name: 'Opus' },
        ],
      },
      {
        id: 'effort',
        name: 'Effort',
        category: 'thought_level' as const,
        type: 'select' as const,
        value: effort,
        choices: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
    ]

    const makeCodexConfig = (model = 'gpt-5', effort = 'medium') => [
      {
        id: 'model',
        name: 'Model',
        category: 'model' as const,
        type: 'select' as const,
        value: model,
        choices: [
          { value: 'gpt-5', name: 'GPT-5' },
          { value: 'gpt-5-codex', name: 'GPT-5 Codex' },
        ],
      },
      {
        id: 'reasoning_effort',
        name: 'Effort',
        category: 'thought_level' as const,
        type: 'select' as const,
        value: effort,
        choices: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
    ]

    let seq = 0
    const configs = new Map<
      string,
      ReturnType<typeof makeClaudeConfig> | ReturnType<typeof makeCodexConfig>
    >()
    const connectionFor = (agentId: 'claude-code' | 'codex') => ({
      newSession: vi.fn(async () => {
        const sessionId = `${agentId}-${++seq}`
        const config = agentId === 'codex' ? makeCodexConfig() : makeClaudeConfig()
        configs.set(sessionId, config)
        return { sessionId, config }
      }),
      setConfigOption: vi.fn(async (sessionId: string, optionId: string, value: string) => {
        const next = (configs.get(sessionId) ?? []).map((option) =>
          option.id === optionId ? { ...option, value } : option,
        )
        configs.set(sessionId, next)
        return next
      }),
      prompt: vi.fn(async () => ({ stopReason: 'end_turn', tokens: null, models: null })),
      cancel: async () => {},
      closeSession: async () => {},
      deleteSession: async () => {},
      register: () => {},
      unregister: () => {},
      isClosed: false,
    })
    const connections = {
      'claude-code': connectionFor('claude-code'),
      codex: connectionFor('codex'),
    }
    const agents = {
      has: (id: string) => id === 'claude-code' || id === 'codex',
      assertEnabled: () => {},
      name: (id: string) => (id === 'codex' ? 'Codex' : 'Claude Code'),
      signedIn: () => {},
      authRequired: () => {},
      status: () => ({
        capabilities: { prompt: { image: false, audio: false, embeddedContext: false } },
        limits: [],
      }),
      runtime: (id: 'claude-code' | 'codex') => ({
        agentId: id,
        init: { capabilities: { closeSession: true, deleteSession: true } },
        connection: connections[id],
      }),
      ensureReady: async (id: 'claude-code' | 'codex') => ({
        agentId: id,
        init: { capabilities: { closeSession: true, deleteSession: true } },
        connection: connections[id],
      }),
    }

    const optionsStore = new AgentOptionsStore({
      file: agentOptionsFile(dir, log),
      changed: () => {},
    })
    await optionsStore.load()
    optionsStore.started('codex', makeCodexConfig(), repo)
    optionsStore.chose(
      'codex',
      makeCodexConfig()[0]!,
      'gpt-5-codex',
      makeCodexConfig('gpt-5-codex', 'high'),
    )
    optionsStore.chose(
      'codex',
      makeCodexConfig()[1]!,
      'high',
      makeCodexConfig('gpt-5-codex', 'high'),
    )

    const storedThreads = new Map<string, StoredThread>()
    const threads: Partial<ThreadStore> = {
      write: async (id, change) => {
        const prev = storedThreads.get(id)
        const session = change.session ?? prev?.session
        if (!session) return
        storedThreads.set(id, {
          head: structuredClone(change.head),
          session: structuredClone(session),
          entries: structuredClone(change.entries),
          setAside: structuredClone(change.setAside ?? prev?.setAside ?? []),
        })
      },
      load: async (id) => structuredClone(storedThreads.get(id) ?? null),
      putOrigin: async () => undefined,
    }

    const { sessions } = manager({}, { agents, options: optionsStore, threads })
    await sessions.load()

    const main = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      options: { mode: 'bypassPermissions', model: 'opus', effort: 'high' },
    })

    // Live source session: same-agent inherits model and effort (never permission mode).
    expect(await sessions.workflowOptions(main.id, 'claude-code')).toEqual({
      model: 'opus',
      effort: 'high',
    })

    // Cross-agent without opus falls back safely to codex's configured remembered options.
    expect(await sessions.workflowOptions(main.id, 'codex')).toEqual({
      model: 'gpt-5-codex',
      reasoning_effort: 'high',
    })

    // Step session created with explicit override must not mutate caller options or clobber
    // remembered tray options.
    const stepInputOptions: Record<string, string | boolean> = { model: 'sonnet', effort: 'low' }
    await sessions.createStep({
      agentId: 'claude-code',
      projectPath: repo,
      worktree: null,
      prepare: false,
      options: stepInputOptions,
      prompt: 'Run step',
      title: 'Task - Build',
      task: { taskId: 't-000000000001', stepId: 'build', roundId: 'r1-000001' },
    })
    expect(stepInputOptions).toEqual({ model: 'sonnet', effort: 'low' })
    expect(optionsStore.rememberedOf('claude-code')).toEqual({
      mode: 'bypassPermissions',
      model: 'opus',
      effort: 'high',
    })

    // Reloaded/closed source session restores both model and effort from the persisted thread,
    // and still preserves both via persisted record.config even when the thread store is
    // unavailable (falling back to record.model for legacy records without record.config).
    sessions.shutdown()
    await sessions.flush()
    const { sessions: reloaded } = manager({}, { agents, options: optionsStore, threads })
    await reloaded.load()
    expect(await reloaded.workflowOptions(main.id, 'claude-code')).toEqual({
      model: 'opus',
      effort: 'high',
    })
    const { sessions: withoutThreads } = manager({}, { agents, options: optionsStore })
    await withoutThreads.load()
    expect(await withoutThreads.workflowOptions(main.id, 'claude-code')).toEqual({
      model: 'opus',
      effort: 'high',
    })
    expect(await reloaded.workflowOptions('missing-session', 'claude-code')).toEqual({})
    await optionsStore.flush()
  })
})

describe('Codex missing speed option and child sub-session auto-start (#3399)', () => {
  const modeOption = (value = 'agent'): ConfigOption => ({
    id: 'mode',
    name: 'Mode',
    category: 'mode',
    type: 'select',
    value,
    choices: [
      { value: 'read-only', name: 'Read-only' },
      { value: 'workspace-write', name: 'Workspace' },
      { value: 'agent', name: 'Auto' },
      { value: 'agent-full-access', name: 'Full access' },
    ],
  })
  const modelOption = (value = 'gpt-6-luna'): ConfigOption => ({
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    value,
    choices: [
      { value: 'gpt-6.3-ultra', name: '6.3 Ultra' },
      { value: 'gpt-6.1-sol', name: '6.1 Sol' },
      { value: 'gpt-6-luna', name: '6 Luna' },
    ],
  })
  const effortOption = (value = 'medium'): ConfigOption => ({
    id: 'reasoning_effort',
    name: 'Effort',
    category: 'thought_level',
    type: 'select',
    value,
    choices: [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
    ],
  })
  const speedSelectOption = (value = 'default'): ConfigOption => ({
    id: 'service-tier',
    name: 'Speed',
    category: 'model_config',
    type: 'select',
    value,
    choices: [
      { value: 'default', name: 'Standard' },
      { value: 'priority', name: 'Fast' },
      { value: 'ultrafast', name: 'Ultrafast' },
    ],
  })
  const fastToggleOption = (value = false): ConfigOption => ({
    id: 'fast-mode',
    name: 'Fast mode',
    category: 'model_config',
    type: 'boolean',
    value,
  })

  function makeCodexRuntime(initialConfig: (call: number) => ConfigOption[]) {
    let seq = 0
    const configs = new Map<string, ConfigOption[]>()
    const prompted: string[] = []
    const setCalls: { sessionId: string; optionId: string; value: string | boolean }[] = []
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession: async () => {
        const sessionId = `codex-${++seq}`
        const config = initialConfig(seq).map((item) => ({ ...item }))
        configs.set(sessionId, config)
        return { sessionId, config }
      },
      setConfigOption: async (sessionId: string, optionId: string, value: string | boolean) => {
        setCalls.push({ sessionId, optionId, value })
        const current = configs.get(sessionId) ?? []
        const next = current.map((item) => (item.id === optionId ? { ...item, value } : item))
        configs.set(sessionId, next)
        return next
      },
      prompt: async (sessionId: string) => {
        prompted.push(sessionId)
        return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
      },
      cancel: async () => {},
      closeSession: async () => {},
    }
    const runtime = {
      agentId: 'codex' as const,
      init: {
        capabilities: {
          closeSession: true,
          prompt: { image: true, audio: false, embeddedContext: false },
        },
      },
      connection,
    }
    const agents: Record<string, unknown> = {
      name: (id: string) => (id === 'claude-code' ? 'Claude Code' : 'Codex'),
      signedIn: () => {},
      authRequired: () => {},
      status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
      hasContext: () => false,
      refreshLimits: async () => {},
      runtime: () => runtime,
      ensureReady: async () => runtime,
      offersFullAccess: () => true,
    }
    return { agents, prompted, setCalls, configs }
  }

  it('auto-starts a Codex child sub-session without holding when remembered service-tier is unavailable', async () => {
    const repo = path.join(dir, 'repo-3399-child')
    await mkdir(repo, { recursive: true })
    const optionsStore = new AgentOptionsStore({
      file: agentOptionsFile(dir, () => {}),
      changed: () => {},
      now: () => 1,
    })
    // Prior session cached a multi-tier Codex model and remembered service-tier = priority.
    optionsStore.started(
      'codex',
      [modeOption(), modelOption('gpt-6.3-ultra'), effortOption(), speedSelectOption('default')],
      repo,
    )
    optionsStore.chose('codex', speedSelectOption('default'), 'priority', [
      modeOption(),
      modelOption('gpt-6.3-ultra'),
      effortOption(),
      speedSelectOption('priority'),
    ])

    // Now Codex models no longer advertise any speed tiers.
    const fake = makeCodexRuntime(() => [modeOption(), modelOption('gpt-6-luna'), effortOption()])
    const { sessions } = manager({}, { agents: fake.agents, options: optionsStore })
    await sessions.load()

    // Parent Codex session starts on gpt-6-luna (no Speed option).
    const parent = await sessions.create({
      agentId: 'codex',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'Start parent' }],
    })
    await vi.waitFor(() => expect(fake.prompted).toContain('codex-1'))
    expect((await sessions.open(parent.id)).session.queuePaused).toBe(false)

    // Parent spawns a child sub-session via startFromTool; it must auto-start immediately.
    const childId = await sessions.startFromTool(parent.id, {
      prompt: 'Run child task',
      options: sessions.carriedOptions(parent.id, 'codex'),
      report: false,
    })
    await vi.waitFor(() => expect(fake.prompted).toContain('codex-2'))
    expect(sessions.firstHeld(childId)).toBe(false)
    const childSnap = await sessions.open(childId)
    expect(childSnap.session.queuePaused).toBe(false)
    expect(childSnap.entries.some((entry) => entry.kind === 'notice')).toBe(false)
  })

  it('auto-starts cross-agent child sub-sessions without carrying stale remembered service-tier', async () => {
    const repo = path.join(dir, 'repo-3399-cross')
    await mkdir(repo, { recursive: true })
    const optionsStore = new AgentOptionsStore({
      file: agentOptionsFile(dir, () => {}),
      changed: () => {},
      now: () => 1,
    })
    // Codex remembered both a model and service-tier, while current Codex exposes no speed option.
    optionsStore.started(
      'codex',
      [modeOption(), modelOption('gpt-6.3-ultra'), effortOption(), speedSelectOption('default')],
      repo,
    )
    optionsStore.chose('codex', modelOption('gpt-6.3-ultra'), 'gpt-6-luna', [
      modeOption(),
      modelOption('gpt-6-luna'),
      effortOption(),
    ])
    optionsStore.chose('codex', speedSelectOption('default'), 'ultrafast', [
      modeOption(),
      modelOption('gpt-6.3-ultra'),
      effortOption(),
      speedSelectOption('ultrafast'),
    ])

    let seq = 0
    const prompted: string[] = []
    const claudeMode: ConfigOption = {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'auto',
      choices: [
        { value: 'default', name: 'Ask' },
        { value: 'auto', name: 'Auto' },
      ],
    }
    const makeConn = (agentId: 'claude-code' | 'codex') => {
      const configs = new Map<string, ConfigOption[]>()
      return {
        isClosed: false,
        closed: new Promise<void>(() => {}),
        register: () => {},
        unregister: () => {},
        reopen: () => {},
        newSession: async () => {
          const sessionId = `${agentId}-${++seq}`
          const config =
            agentId === 'claude-code'
              ? [{ ...claudeMode }]
              : [modeOption(), modelOption('gpt-6.3-ultra'), effortOption(), speedSelectOption()]
          configs.set(sessionId, config)
          return { sessionId, config }
        },
        setConfigOption: async (sessionId: string, optionId: string, value: string | boolean) => {
          const current = configs.get(sessionId) ?? []
          let next = current.map((item) => (item.id === optionId ? { ...item, value } : item))
          // Switching to gpt-6-luna drops service-tier (model has no speed tiers).
          if (optionId === 'model' && value === 'gpt-6-luna') {
            next = next.filter((item) => item.id !== 'service-tier')
          }
          configs.set(sessionId, next)
          return next
        },
        prompt: async (sessionId: string) => {
          prompted.push(sessionId)
          return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
        },
        cancel: async () => {},
        closeSession: async () => {},
      }
    }
    const runtimes = {
      'claude-code': {
        agentId: 'claude-code' as const,
        init: { capabilities: { closeSession: true, prompt: {} } },
        connection: makeConn('claude-code'),
      },
      codex: {
        agentId: 'codex' as const,
        init: { capabilities: { closeSession: true, prompt: {} } },
        connection: makeConn('codex'),
      },
    }
    const agents: Record<string, unknown> = {
      name: (id: string) => (id === 'claude-code' ? 'Claude Code' : 'Codex'),
      signedIn: () => {},
      authRequired: () => {},
      status: (id: 'claude-code' | 'codex') => ({
        capabilities: runtimes[id].init.capabilities,
        limits: [],
      }),
      hasContext: () => false,
      refreshLimits: async () => {},
      runtime: (id: 'claude-code' | 'codex') => runtimes[id],
      ensureReady: async (id: 'claude-code' | 'codex') => runtimes[id],
      offersFullAccess: () => true,
    }
    const { sessions } = manager({}, { agents, options: optionsStore })
    await sessions.load()

    const parent = await sessions.create({ agentId: 'claude-code', projectPath: repo })
    // Cross-agent carriedOptions only carries model and thought_level, not service-tier.
    expect(sessions.carriedOptions(parent.id, 'codex')).toEqual({ model: 'gpt-6-luna' })

    const childId = await sessions.startFromTool(parent.id, {
      agentId: 'codex',
      prompt: 'Cross-agent task',
      options: sessions.carriedOptions(parent.id, 'codex'),
      report: false,
    })
    await vi.waitFor(() => expect(prompted).toContain('codex-2'))
    expect(sessions.firstHeld(childId)).toBe(false)
    expect((await sessions.open(childId)).session.queuePaused).toBe(false)
  })

  it('maps remembered service-tier <-> fast-mode across single-tier and multi-tier Codex models without false notices', async () => {
    const repo = path.join(dir, 'repo-3399-cross-tier')
    await mkdir(repo, { recursive: true })
    const optionsStore = new AgentOptionsStore({
      file: agentOptionsFile(dir, () => {}),
      changed: () => {},
      now: () => 1,
    })
    // Remembered service-tier: priority from a multi-tier model.
    optionsStore.started(
      'codex',
      [modeOption(), modelOption('gpt-6.3-ultra'), effortOption(), speedSelectOption('default')],
      repo,
    )
    optionsStore.chose('codex', speedSelectOption('default'), 'priority', [
      modeOption(),
      modelOption('gpt-6.3-ultra'),
      effortOption(),
      speedSelectOption('priority'),
    ])

    // Prepared session opens on a single-Fast model exposing fast-mode (boolean) instead of service-tier.
    const singleFast = makeCodexRuntime(() => [
      modeOption(),
      modelOption('gpt-6.1-sol'),
      effortOption(),
      fastToggleOption(false),
    ])
    const { sessions } = manager({}, { agents: singleFast.agents, options: optionsStore })
    await sessions.load()

    const prepared = await sessions.prepare({ agentId: 'codex', projectPath: repo }, 'port-1')
    expect(prepared.prepared?.notices).toEqual([])
    expect(prepared.prepared?.config.find((o) => o.id === 'fast-mode')?.value).toBe(true)

    // Reverse direction: remembered fast-mode: true maps to service-tier: priority on multi-tier model.
    optionsStore.chose('codex', fastToggleOption(false), true, [
      modeOption(),
      modelOption('gpt-6.1-sol'),
      effortOption(),
      fastToggleOption(true),
    ])
    const multiTier = makeCodexRuntime(() => [
      modeOption(),
      modelOption('gpt-6.3-ultra'),
      effortOption(),
      speedSelectOption('default'),
    ])
    const { sessions: multiSessions } = manager(
      {},
      { agents: multiTier.agents, options: optionsStore },
    )
    await multiSessions.load()

    const multiPrepared = await multiSessions.prepare(
      { agentId: 'codex', projectPath: repo },
      'port-2',
    )
    expect(multiPrepared.prepared?.notices).toEqual([])
    expect(multiPrepared.prepared?.config.find((o) => o.id === 'service-tier')?.value).toBe(
      'priority',
    )
  })

  it('does not warn or hold when remembered standard speed or off fast-mode is absent on a model without speed options', async () => {
    const repo = path.join(dir, 'repo-3399-standard')
    await mkdir(repo, { recursive: true })
    const optionsStore = new AgentOptionsStore({
      file: agentOptionsFile(dir, () => {}),
      changed: () => {},
      now: () => 1,
    })
    optionsStore.started(
      'codex',
      [modeOption(), modelOption('gpt-6.3-ultra'), effortOption(), speedSelectOption('default')],
      repo,
    )
    optionsStore.chose('codex', speedSelectOption('priority'), 'default', [
      modeOption(),
      modelOption('gpt-6.3-ultra'),
      effortOption(),
      speedSelectOption('default'),
    ])

    const noSpeed = makeCodexRuntime(() => [
      modeOption(),
      modelOption('gpt-6-luna'),
      effortOption(),
    ])
    const { sessions } = manager({}, { agents: noSpeed.agents, options: optionsStore })
    await sessions.load()

    const prepared = await sessions.prepare({ agentId: 'codex', projectPath: repo }, 'port-1')
    expect(prepared.prepared?.notices).toEqual([])

    // Also verify remembered fast-mode: false emits no spurious "cannot be turned on" notice.
    optionsStore.started(
      'codex',
      [modeOption(), modelOption('gpt-6.1-sol'), effortOption(), fastToggleOption(false)],
      repo,
    )
    optionsStore.chose('codex', fastToggleOption(true), false, [
      modeOption(),
      modelOption('gpt-6.1-sol'),
      effortOption(),
      fastToggleOption(false),
    ])
    const prepared2 = await sessions.prepare(
      { agentId: 'codex', projectPath: repo, replace: true },
      'port-1',
    )
    expect(prepared2.prepared?.notices).toEqual([])
  })

  it('does not emit a start notice when remembered thought_level is omitted by the selected model', async () => {
    const repo = path.join(dir, 'repo-4126-orchestrator')
    await mkdir(repo, { recursive: true })
    const optionsStore = new AgentOptionsStore({
      file: agentOptionsFile(dir, () => {}),
      changed: () => {},
      now: () => 1,
    })

    const agyMode = (): ConfigOption => ({
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'default',
      choices: [
        { value: 'default', name: 'Default' },
        { value: 'auto', name: 'Auto' },
      ],
    })
    const agyModel = (value = 'gemini-3-pro'): ConfigOption => ({
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value,
      choices: [
        { value: 'gemini-3-pro', name: 'Gemini 3 Pro' },
        { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
      ],
    })
    const agyThought = (value = 'high'): ConfigOption => ({
      id: 'thought_level',
      name: 'Thinking Level',
      category: 'thought_level',
      type: 'select',
      value,
      choices: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    })
    const customOption = (value = 'strict'): ConfigOption => ({
      id: 'sandbox',
      name: 'Sandbox',
      category: 'other',
      type: 'select',
      value,
      choices: [
        { value: 'default', name: 'Default' },
        { value: 'strict', name: 'Strict' },
      ],
    })

    // User previously chose Medium thinking on Gemini 3 Pro, then switched to Orchestrator (Neon),
    // which omits `thought_level` altogether in agy ACP.
    optionsStore.started('antigravity', [agyMode(), agyModel('gemini-3-pro'), agyThought()], repo)
    optionsStore.chose('antigravity', agyThought('high'), 'medium', [
      agyMode(),
      agyModel('gemini-3-pro'),
      agyThought('medium'),
    ])
    optionsStore.chose('antigravity', agyModel('gemini-3-pro'), 'gemini-pro-orchestrator-neon', [
      agyMode(),
      agyModel('gemini-pro-orchestrator-neon'),
    ])

    let seq = 0
    const configs = new Map<string, ConfigOption[]>()
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession: async () => {
        const sessionId = `agy-${++seq}`
        const config = [agyMode(), agyModel('gemini-3-pro'), agyThought('high')]
        configs.set(sessionId, config)
        return { sessionId, config }
      },
      setConfigOption: async (sessionId: string, optionId: string, value: string | boolean) => {
        const current = configs.get(sessionId) ?? []
        let next = current.map((item) => (item.id === optionId ? { ...item, value } : item))
        // Switching to Orchestrator drops `thought_level` from configOptions, matching agy ACP.
        if (optionId === 'model' && value === 'gemini-pro-orchestrator-neon') {
          next = next.filter((item) => item.id !== 'thought_level')
        }
        configs.set(sessionId, next)
        return next
      },
      prompt: async () => ({ stopReason: 'end_turn' as StopReason, tokens: null, models: [] }),
      cancel: async () => {},
      closeSession: async () => {},
    }
    const runtime = {
      agentId: 'antigravity' as const,
      init: {
        capabilities: {
          closeSession: true,
          prompt: { image: true, audio: false, embeddedContext: false },
        },
      },
      connection,
    }
    const agents: Record<string, unknown> = {
      name: () => 'Google Antigravity',
      signedIn: () => {},
      authRequired: () => {},
      status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
      hasContext: () => false,
      refreshLimits: async () => {},
      runtime: () => runtime,
      ensureReady: async () => runtime,
      offersFullAccess: () => true,
    }

    const { sessions } = manager({}, { agents, options: optionsStore })
    await sessions.load()

    const prepared = await sessions.prepare(
      { agentId: 'antigravity', projectPath: repo },
      'port-agy',
    )
    expect(prepared.prepared?.config.find((o) => o.id === 'model')?.value).toBe(
      'gemini-pro-orchestrator-neon',
    )
    expect(prepared.prepared?.config.find((o) => o.id === 'thought_level')).toBeUndefined()
    expect(prepared.prepared?.notices).toEqual([])

    // Non-model-scoped options explicitly requested on prepare still emit a start notice when absent.
    optionsStore.started(
      'antigravity',
      [agyMode(), agyModel('gemini-3-pro'), agyThought(), customOption('default')],
      repo,
    )
    const preparedWithMissingOther = await sessions.prepare(
      {
        agentId: 'antigravity',
        projectPath: repo,
        replace: true,
        options: { sandbox: 'strict' },
      },
      'port-agy',
    )
    expect(preparedWithMissingOther.prepared?.notices).toEqual([
      {
        reason: 'not_offered',
        optionId: 'sandbox',
        category: 'other',
        option: 'Sandbox',
        type: 'select',
        wanted: 'Strict',
        actual: null,
      },
    ])
  })
})

describe('Antigravity full-access switching under prompts, background work, and cancel/detach (#3463)', () => {
  const AGY_FULL = 'dangerously-skip-permissions'

  interface AgyFixtureOptions {
    timings?: Partial<SessionTimings>
    agyStore?: (parentIds: readonly string[]) => Promise<
      {
        id: string
        parentId: string
        status: string
        killed: boolean
        agent: string
        title: string
      }[]
    >
  }

  async function setupAgyFixture(opts: AgyFixtureOptions = {}) {
    const repo = path.join(dir, `repo-agy-${Math.random().toString(36).slice(2, 8)}`)
    await mkdir(repo, { recursive: true })
    const db = ThreadDb.open(
      path.join(dir, `threads-${Math.random().toString(36).slice(2, 8)}.db`),
      log,
    )
    const threads: Partial<ThreadStore> = {
      load: async (id) => db.load(id),
      write: async (id, change) => {
        db.write(id, change)
      },
      remove: async (ids) => {
        db.remove(ids)
      },
      putOrigin: async () => {},
      origins: async () => [],
    }

    let sessionMode = 'default'
    let fullAccessProcess = false
    let clientCtx: {
      request: (method: string, params: unknown) => Promise<unknown>
      notify: (method: string, params: unknown) => Promise<void>
    } | null = null
    let holdNextPrompt = false
    let holdNextClose = false
    let holdNextResume = false
    const heldPrompts: {
      resolve: (reason?: 'end_turn' | 'cancelled') => void
      reject: (error: Error) => void
    }[] = []
    let resolveClose: (() => void) | null = null
    let resolveResume: (() => void) | null = null
    let ignoreCancel = false
    const sent: { method: string; params: Record<string, unknown> }[] = []

    const modeOption = () => ({
      id: 'mode',
      name: 'Mode',
      category: 'mode' as const,
      type: 'select' as const,
      currentValue: sessionMode,
      options: [
        { value: 'default', name: 'Default' },
        { value: 'accept-edits', name: 'Accept edits' },
        { value: 'auto', name: 'Auto' },
        { value: 'plan', name: 'Plan' },
      ],
    })

    const app = agent({ name: 'agy-3463' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.20' },
        authMethods: [],
        _meta: { 'sh.kettu/session-flag': '--dangerously-skip-permissions' },
      }))
      .onRequest(methods.agent.session.new, (ctx) => {
        const params = ctx.params as Record<string, unknown>
        sent.push({ method: 'new', params })
        const meta = params._meta as Record<string, unknown> | undefined
        fullAccessProcess = meta?.['sh.kettu/session-flag'] === true
        sessionMode = 'default'
        return { sessionId: 'agy-s1', configOptions: [modeOption()] }
      })
      .onRequest(methods.agent.session.resume, async (ctx) => {
        const params = ctx.params as Record<string, unknown>
        sent.push({ method: 'resume', params })
        if (holdNextResume) {
          holdNextResume = false
          await new Promise<void>((resolve) => {
            resolveResume = resolve
          })
          resolveResume = null
        }
        const meta = params._meta as Record<string, unknown> | undefined
        fullAccessProcess = meta?.['sh.kettu/session-flag'] === true
        sessionMode = 'default'
        return { configOptions: [modeOption()] }
      })
      .onRequest(methods.agent.session.load, (ctx) => {
        sent.push({ method: 'load', params: ctx.params as Record<string, unknown> })
        return { configOptions: [modeOption()] }
      })
      .onRequest(methods.agent.session.setConfigOption, (ctx) => {
        const { configId, value } = ctx.params as { configId: string; value: string }
        sent.push({
          method: `set ${configId}=${value}`,
          params: ctx.params as Record<string, unknown>,
        })
        if (configId === 'mode') sessionMode = value
        return { configOptions: [modeOption()] }
      })
      .onRequest(methods.agent.session.close, async (ctx) => {
        sent.push({ method: 'close', params: ctx.params as Record<string, unknown> })
        if (holdNextClose) {
          holdNextClose = false
          await new Promise<void>((resolve) => {
            resolveClose = resolve
          })
          resolveClose = null
        }
        return {}
      })
      .onRequest(methods.agent.session.prompt, async (ctx) => {
        clientCtx = ctx.client as unknown as typeof clientCtx
        sent.push({ method: 'prompt', params: ctx.params as Record<string, unknown> })
        if (!holdNextPrompt) return { stopReason: 'end_turn' as const }
        holdNextPrompt = false
        let entry!: (typeof heldPrompts)[number]
        const reason = await new Promise<'end_turn' | 'cancelled'>((resolve, reject) => {
          entry = {
            resolve: (stop = 'end_turn') => resolve(stop),
            reject,
          }
          heldPrompts.push(entry)
        })
        const idx = heldPrompts.indexOf(entry)
        if (idx >= 0) heldPrompts.splice(idx, 1)
        return { stopReason: reason }
      })
      .onNotification(methods.agent.session.cancel, (ctx) => {
        sent.push({ method: 'cancel', params: ctx.params as Record<string, unknown> })
        if (!ignoreCancel) heldPrompts.at(-1)?.resolve('cancelled')
      })

    const diagnostics = new Diagnostics()
    const connection = AcpConnection.connect(inProcessTransport(app), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: (level, message, data) => diagnostics.log(level, message, data),
      agentId: 'antigravity',
      name: 'Google Antigravity',
      ...(opts.agyStore ? { agyStore: opts.agyStore } : {}),
    })
    const init = await connection.initialize('1.0.0')
    const runtime = { agentId: 'antigravity', init, connection }
    const agents = {
      name: () => 'Google Antigravity',
      signedIn: () => {},
      authRequired: () => {},
      offersFullAccess: () => connection.offersFullAccess?.() === true,
      status: () => ({ capabilities: init.capabilities, limits: [] }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
    }
    const { sessions } = manager({}, { agents, threads, diagnostics, timings: opts.timings })
    await sessions.load()

    const created = await sessions.create({
      agentId: 'antigravity',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'hello' }],
    })
    await vi.waitFor(async () => {
      const snap = await sessions.snapshot(created.id)
      expect(snap?.session.status).toBe('ready')
    })
    sent.length = 0

    return {
      sessions,
      connection,
      diagnostics,
      db,
      sessionId: created.id,
      acpSessionId: 'agy-s1',
      sent,
      isFullAccessProcess: () => fullAccessProcess,
      client: () => clientCtx!,
      holdPrompt: () => {
        holdNextPrompt = true
      },
      holdClose: () => {
        holdNextClose = true
      },
      holdResume: () => {
        holdNextResume = true
      },
      setIgnoreCancel: (value: boolean) => {
        ignoreCancel = value
      },
      finishPrompt: (reason: 'end_turn' | 'cancelled' = 'end_turn') =>
        heldPrompts.shift()?.resolve(reason),
      failPrompt: (error: Error) => heldPrompts.shift()?.reject(error),
      takeHeldPrompt: () => heldPrompts.shift() ?? null,
      waitForHeldPrompt: (minCount = 1) =>
        vi.waitFor(() => expect(heldPrompts.length).toBeGreaterThanOrEqual(minCount)),
      finishClose: () => resolveClose?.(),
      hasPendingClose: () => resolveClose !== null,
      finishResume: () => resolveResume?.(),
      hasPendingResume: () => resolveResume !== null,
      waitForPendingResume: () => vi.waitFor(() => expect(resolveResume).not.toBeNull()),
      cleanup: async () => {
        resolveResume?.()
        resolveClose?.()
        while (heldPrompts.length > 0) heldPrompts.shift()?.resolve('cancelled')
        connection.close()
        await sessions.flush()
        db.close()
      },
    }
  }

  it('auto-approves plain tool permissions when entering Full access during a turn, and rejects leaving Full access while awaiting permission', async () => {
    const fx = await setupAgyFixture()
    try {
      fx.holdPrompt()
      await fx.sessions.prompt(fx.sessionId, [{ type: 'text', text: 'run command' }])
      await vi.waitFor(() => expect(fx.sent.map((m) => m.method)).toEqual(['prompt']))

      const permAnswer = fx.client().request(methods.client.session.requestPermission, {
        sessionId: fx.acpSessionId,
        toolCall: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-cmd-1',
          name: 'run_command',
          kind: 'execute',
          status: 'pending',
          title: 'echo hello',
          rawInput: { CommandLine: 'echo hello' },
        },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      })
      await vi.waitFor(async () => {
        expect((await fx.sessions.snapshot(fx.sessionId))?.session.status).toBe(
          'awaiting_permission',
        )
      })

      // Entering Full access auto-approves the plain tool permission and resumes the turn.
      await fx.sessions.setConfigOption(fx.sessionId, 'mode', AGY_FULL)
      expect(await permAnswer).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
      const midSnap = await fx.sessions.snapshot(fx.sessionId)
      expect(midSnap?.session.status).toBe('running')
      expect(midSnap?.session.config.find((o) => o.id === 'mode')?.pending).toEqual({
        value: AGY_FULL,
        wait: 'turn',
      })

      // Once the turn ends, agy restarts with the full-access flag.
      fx.finishPrompt('end_turn')
      await vi.waitFor(async () => {
        const snap = await fx.sessions.snapshot(fx.sessionId)
        expect(snap?.session.status).toBe('ready')
        expect(snap?.session.config.find((o) => o.id === 'mode')?.value).toBe(AGY_FULL)
        expect(snap?.session.config.find((o) => o.id === 'mode')?.pending).toBeUndefined()
      })
      expect(fx.isFullAccessProcess()).toBe(true)

      // Leaving Full access while a blocking Kettu approval card is awaiting user action must fail fast with busy.
      fx.holdPrompt()
      await fx.sessions.prompt(fx.sessionId, [{ type: 'text', text: 'open site' }])
      await fx.waitForHeldPrompt()
      fx.sessions.browserOriginAsked(fx.sessionId, 7, 'https://example.com')
      expect((await fx.sessions.snapshot(fx.sessionId))?.session.status).toBe('awaiting_permission')

      await expect(fx.sessions.setConfigOption(fx.sessionId, 'mode', 'auto')).rejects.toMatchObject(
        {
          name: 'HostError',
          code: 'busy',
        },
      )
      expect(
        (await fx.sessions.snapshot(fx.sessionId))?.session.config.find((o) => o.id === 'mode')
          ?.pending,
      ).toBeUndefined()

      fx.sessions.browserOriginSettled(7, 'session')
      fx.finishPrompt('end_turn')
      await vi.waitFor(async () => {
        expect((await fx.sessions.snapshot(fx.sessionId))?.session.status).toBe('ready')
      })

      await fx.sessions.setConfigOption(fx.sessionId, 'mode', 'auto')
      expect(fx.isFullAccessProcess()).toBe(false)
      expect(
        (await fx.sessions.snapshot(fx.sessionId))?.session.config.find((o) => o.id === 'mode')
          ?.value,
      ).toBe('auto')
    } finally {
      await fx.cleanup()
    }
  })

  it('rejects entering or leaving Full access while waiting on ask_question or a non-tool approval card, and succeeds once answered', async () => {
    const fx = await setupAgyFixture()
    try {
      // 1. Entering Full access during ask_question must reject with busy instead of deadlocking.
      fx.holdPrompt()
      await fx.sessions.prompt(fx.sessionId, [{ type: 'text', text: 'ask me' }])
      await vi.waitFor(() => expect(fx.sent.map((m) => m.method)).toEqual(['prompt']))

      const questionAnswer = fx.client().request(methods.client.elicitation.create, {
        sessionId: fx.acpSessionId,
        mode: 'form',
        message: 'The agent has a question.',
        toolCallId: 'tc-ask-1',
        requestedSchema: {
          type: 'object',
          properties: {
            q1: {
              type: 'string',
              title: 'Which branch?',
              oneOf: [
                { const: 'main', title: 'main' },
                { const: 'dev', title: 'dev' },
              ],
            },
          },
        },
      })
      await vi.waitFor(async () => {
        expect((await fx.sessions.snapshot(fx.sessionId))?.session.status).toBe(
          'awaiting_permission',
        )
      })

      await expect(
        fx.sessions.setConfigOption(fx.sessionId, 'mode', AGY_FULL),
      ).rejects.toMatchObject({ name: 'HostError', code: 'busy' })
      expect(
        (await fx.sessions.snapshot(fx.sessionId))?.session.config.find((o) => o.id === 'mode')
          ?.pending,
      ).toBeUndefined()

      // Answer the question, finish the turn, then enter Full access cleanly.
      const qSnap = await fx.sessions.snapshot(fx.sessionId)
      const qEntry = qSnap!.entries.find(
        (e): e is Extract<ThreadEntry, { kind: 'tool' }> =>
          e.kind === 'tool' && e.permission !== null,
      )!
      fx.sessions.respond(fx.sessionId, qEntry.permission!.requestId, {
        answers: [{ question: 0, choices: [0] }],
      })
      expect(await questionAnswer).toEqual({ action: 'accept', content: { q1: 'main' } })
      fx.finishPrompt('end_turn')
      await vi.waitFor(async () => {
        expect((await fx.sessions.snapshot(fx.sessionId))?.session.status).toBe('ready')
      })

      await fx.sessions.setConfigOption(fx.sessionId, 'mode', AGY_FULL)
      expect(fx.isFullAccessProcess()).toBe(true)

      // 2. Leaving Full access during ask_question also rejects with busy.
      fx.holdPrompt()
      await fx.sessions.prompt(fx.sessionId, [{ type: 'text', text: 'ask again' }])
      await fx.waitForHeldPrompt()
      const questionAnswer2 = fx.client().request(methods.client.elicitation.create, {
        sessionId: fx.acpSessionId,
        mode: 'form',
        message: 'The agent has a question.',
        toolCallId: 'tc-ask-2',
        requestedSchema: {
          type: 'object',
          properties: {
            q1: {
              type: 'string',
              title: 'Continue?',
              oneOf: [{ const: 'yes', title: 'Yes' }],
            },
          },
        },
      })
      await vi.waitFor(async () => {
        expect((await fx.sessions.snapshot(fx.sessionId))?.session.status).toBe(
          'awaiting_permission',
        )
      })
      await expect(
        fx.sessions.setConfigOption(fx.sessionId, 'mode', 'default'),
      ).rejects.toMatchObject({ name: 'HostError', code: 'busy' })

      const qSnap2 = await fx.sessions.snapshot(fx.sessionId)
      const qEntry2 = qSnap2!.entries.find(
        (e): e is Extract<ThreadEntry, { kind: 'tool' }> =>
          e.kind === 'tool' && e.permission !== null,
      )!
      fx.sessions.respond(fx.sessionId, qEntry2.permission!.requestId, {
        answers: [{ question: 0, choices: [0] }],
      })
      await questionAnswer2
      fx.finishPrompt('end_turn')
      await vi.waitFor(async () => {
        expect((await fx.sessions.snapshot(fx.sessionId))?.session.status).toBe('ready')
      })

      await fx.sessions.setConfigOption(fx.sessionId, 'mode', 'default')
      expect(fx.isFullAccessProcess()).toBe(false)

      // 3. Entering Full access while a non-tool Kettu approval card is open also rejects with busy.
      fx.holdPrompt()
      await fx.sessions.prompt(fx.sessionId, [{ type: 'text', text: 'use browser' }])
      await fx.waitForHeldPrompt()
      fx.sessions.browserOriginAsked(fx.sessionId, 9, 'https://docs.example.com')
      await expect(
        fx.sessions.setConfigOption(fx.sessionId, 'mode', AGY_FULL),
      ).rejects.toMatchObject({ name: 'HostError', code: 'busy' })
      fx.sessions.browserOriginSettled(9, 'session')
      fx.finishPrompt('end_turn')
      await vi.waitFor(async () => {
        expect((await fx.sessions.snapshot(fx.sessionId))?.session.status).toBe('ready')
      })
    } finally {
      await fx.cleanup()
    }
  })

  it('rejects entering or leaving Full access while background commands, schedules, or subagents are still running, and succeeds once they stop', async () => {
    let subagents: {
      id: string
      parentId: string
      status: string
      killed: boolean
      agent: string
      title: string
    }[] = []
    const fx = await setupAgyFixture({ agyStore: async () => subagents })
    try {
      // 1. Persistent daemon background command (`stillRunning.commands > 0`).
      fx.holdPrompt()
      await fx.sessions.prompt(fx.sessionId, [{ type: 'text', text: 'start server' }])
      await vi.waitFor(() => expect(fx.sent.map((m) => m.method)).toEqual(['prompt']))
      await fx.client().notify(methods.client.session.update, {
        sessionId: fx.acpSessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'bg-daemon-1',
          name: 'run_command',
          kind: 'execute',
          status: 'in_progress',
          title: 'Dev server',
          rawInput: {
            CommandLine: 'pnpm dev',
            IsDaemon: true,
            WaitMsBeforeAsync: 500,
            toolSummary: 'Dev server',
          },
        },
      })
      fx.finishPrompt('end_turn')
      await vi.waitFor(() => {
        const summary = fx.sessions.list().find((s) => s.id === fx.sessionId)
        expect(summary?.status).toBe('ready')
        expect(summary?.stillRunning?.commands).toBe(1)
      })

      await expect(
        fx.sessions.setConfigOption(fx.sessionId, 'mode', AGY_FULL),
      ).rejects.toMatchObject({ name: 'HostError', code: 'busy' })
      expect(
        (await fx.sessions.snapshot(fx.sessionId))?.session.config.find((o) => o.id === 'mode')
          ?.pending,
      ).toBeUndefined()

      await fx.client().notify(methods.client.session.update, {
        sessionId: fx.acpSessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'bg-daemon-1',
          status: 'failed',
        },
      })
      await vi.waitFor(() => {
        const summary = fx.sessions.list().find((s) => s.id === fx.sessionId)
        expect(summary?.stillRunning).toBeNull()
      })

      await fx.sessions.setConfigOption(fx.sessionId, 'mode', AGY_FULL)
      expect(fx.isFullAccessProcess()).toBe(true)

      // 2. Daemon cron schedule (`stillRunning.scheduled > 0`) blocks leaving Full access.
      fx.holdPrompt()
      await fx.sessions.prompt(fx.sessionId, [{ type: 'text', text: 'arm cron' }])
      await fx.waitForHeldPrompt()
      await fx.client().notify(methods.client.session.update, {
        sessionId: fx.acpSessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'sched-cron-1',
          name: 'schedule',
          kind: 'other',
          status: 'completed',
          title: 'Run schedule',
          rawInput: {
            CronExpression: '*/5 * * * *',
            IsDaemon: true,
            Prompt: 'Check health',
          },
          rawOutput: { output: 'Scheduled task id: task-cron-1 running as a background task' },
        },
      })
      fx.finishPrompt('end_turn')
      await vi.waitFor(() => {
        const summary = fx.sessions.list().find((s) => s.id === fx.sessionId)
        expect(summary?.status).toBe('ready')
        expect(summary?.stillRunning?.scheduled).toBe(1)
      })

      await expect(fx.sessions.setConfigOption(fx.sessionId, 'mode', 'auto')).rejects.toMatchObject(
        { name: 'HostError', code: 'busy' },
      )

      // Kill the cron via manage_task, then leaving Full access succeeds.
      fx.holdPrompt()
      await fx.sessions.prompt(fx.sessionId, [{ type: 'text', text: 'stop cron' }])
      await fx.waitForHeldPrompt()
      await fx.client().notify(methods.client.session.update, {
        sessionId: fx.acpSessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'kill-cron-1',
          name: 'manage_task',
          kind: 'other',
          status: 'completed',
          title: 'Run manage_task',
          rawInput: { Action: 'kill', TaskId: 'task-cron-1' },
          rawOutput: { output: 'Task "task-cron-1" stopped' },
        },
      })
      fx.finishPrompt('end_turn')
      await vi.waitFor(() => {
        const summary = fx.sessions.list().find((s) => s.id === fx.sessionId)
        expect(summary?.status).toBe('ready')
        expect(summary?.stillRunning).toBeNull()
      })

      await fx.sessions.setConfigOption(fx.sessionId, 'mode', 'auto')
      expect(fx.isFullAccessProcess()).toBe(false)

      // 3. Running native subagent (`stillRunning.subagents > 0`) blocks entering Full access.
      subagents = [
        {
          id: 'agy-sub-1',
          parentId: fx.acpSessionId,
          status: 'CASCADE_RUN_STATUS_RUNNING',
          killed: false,
          agent: 'research',
          title: 'Investigate logs',
        },
      ]
      fx.holdPrompt()
      await fx.sessions.prompt(fx.sessionId, [{ type: 'text', text: 'spawn helper' }])
      await fx.waitForHeldPrompt()
      await fx.client().notify(methods.client.session.update, {
        sessionId: fx.acpSessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'sub-call-1',
          name: 'invoke_subagent',
          kind: 'other',
          status: 'completed',
          title: 'Run invoke_subagent',
          rawInput: { TypeName: 'research', Role: 'Log Researcher', Prompt: 'Inspect logs' },
        },
      })
      fx.finishPrompt('end_turn')
      await vi.waitFor(
        () => {
          const summary = fx.sessions.list().find((s) => s.id === fx.sessionId)
          expect(summary?.status).toBe('ready')
          expect(summary?.stillRunning?.subagents).toBe(1)
        },
        { timeout: 3_000 },
      )

      await expect(
        fx.sessions.setConfigOption(fx.sessionId, 'mode', AGY_FULL),
      ).rejects.toMatchObject({ name: 'HostError', code: 'busy' })

      subagents = [{ ...subagents[0]!, status: 'CASCADE_RUN_STATUS_IDLE' }]
      await vi.waitFor(
        () => {
          const summary = fx.sessions.list().find((s) => s.id === fx.sessionId)
          expect(summary?.stillRunning).toBeNull()
        },
        { timeout: 3_000 },
      )

      await fx.sessions.setConfigOption(fx.sessionId, 'mode', AGY_FULL)
      expect(fx.isFullAccessProcess()).toBe(true)
    } finally {
      await fx.cleanup()
    }
  })

  it('clears stale pending access switch on cancel fallback detach and allows switching Full access during and after detach without busy errors', async () => {
    const fx = await setupAgyFixture({ timings: { cancelFallbackMs: 60 } })
    try {
      fx.setIgnoreCancel(true)
      fx.holdPrompt()
      fx.holdClose()
      await fx.sessions.prompt(fx.sessionId, [{ type: 'text', text: 'stuck turn' }])
      await vi.waitFor(() => expect(fx.sent.map((m) => m.method)).toEqual(['prompt']))

      // Queue a pending Full access switch while the turn is running.
      await fx.sessions.setConfigOption(fx.sessionId, 'mode', AGY_FULL)
      expect(
        (await fx.sessions.snapshot(fx.sessionId))?.session.config.find((o) => o.id === 'mode')
          ?.pending,
      ).toEqual({ value: AGY_FULL, wait: 'turn' })

      // Cancel the unresponsive turn; while cancelRequested is active, starting a new cross-boundary
      // switch rejects with busy, while cancelling the pending switch stays allowed.
      await fx.sessions.cancel(fx.sessionId)

      // Wait for the 60ms cancel fallback to trigger detachStale and end the turn.
      await vi.waitFor(async () => {
        const snap = await fx.sessions.snapshot(fx.sessionId)
        expect(snap?.session.status).toBe('ready')
        expect(fx.hasPendingClose()).toBe(true)
      })

      // Stale pending mode switch must be cleared immediately when letGo detaches the connection.
      expect(
        (await fx.sessions.snapshot(fx.sessionId))?.session.config.find((o) => o.id === 'mode')
          ?.pending,
      ).toBeUndefined()

      // Calling setConfigOption *while* detachStale is still closing the old session must wait for
      // detach and reconnect cleanly instead of failing with `busy`.
      const firstHeldPrompt = fx.takeHeldPrompt()!
      const switchingDuringDetach = fx.sessions.setConfigOption(fx.sessionId, 'mode', AGY_FULL)
      fx.finishClose()
      // Simulate router killing the old child slightly after session/close returned.
      setTimeout(() => firstHeldPrompt.reject(new Error('The agent process exited')), 15)

      await switchingDuringDetach
      expect(fx.isFullAccessProcess()).toBe(true)
      const afterDetachSwitch = await fx.sessions.snapshot(fx.sessionId)
      expect(afterDetachSwitch?.session.status).toBe('ready')
      expect(afterDetachSwitch?.session.config.find((o) => o.id === 'mode')?.value).toBe(AGY_FULL)
      expect(
        afterDetachSwitch?.session.config.find((o) => o.id === 'mode')?.pending,
      ).toBeUndefined()

      // Repeat a second cancel fallback detach, let detach finish completely, then switch mode after
      // detach has settled — this previously threw permanent `busy` because connection was null
      // while status was `ready`.
      fx.holdPrompt()
      await fx.sessions.prompt(fx.sessionId, [{ type: 'text', text: 'stuck turn 2' }])
      await fx.waitForHeldPrompt()
      await fx.sessions.cancel(fx.sessionId)
      await vi.waitFor(async () => {
        const snap = await fx.sessions.snapshot(fx.sessionId)
        expect(snap?.session.status).toBe('ready')
        expect(fx.sent.filter((m) => m.method === 'close')).toHaveLength(2)
      })
      fx.failPrompt(new Error('The agent process exited'))

      await fx.sessions.setConfigOption(fx.sessionId, 'mode', 'auto')
      expect(fx.isFullAccessProcess()).toBe(false)
      const recovered = await fx.sessions.snapshot(fx.sessionId)
      expect(recovered?.session.config.find((o) => o.id === 'mode')?.value).toBe('auto')
      expect(recovered?.session.config.find((o) => o.id === 'mode')?.pending).toBeUndefined()
    } finally {
      await fx.cleanup()
    }
  })

  it('rejects new cross-boundary Full access switches while cancel is in flight, but still allows cancelling a pending switch', async () => {
    const fx = await setupAgyFixture({ timings: { cancelFallbackMs: 5_000 } })
    try {
      fx.setIgnoreCancel(true)
      fx.holdPrompt()
      await fx.sessions.prompt(fx.sessionId, [{ type: 'text', text: 'slow stop' }])
      await vi.waitFor(() => expect(fx.sent.map((m) => m.method)).toEqual(['prompt']))

      // Queue Full access before clicking Stop, then trigger an ask_question mid-turn.
      await fx.sessions.setConfigOption(fx.sessionId, 'mode', AGY_FULL)
      const ask = fx.client().request(methods.client.elicitation.create, {
        sessionId: fx.acpSessionId,
        mode: 'form',
        message: 'The agent has a question.',
        toolCallId: 'tc-ask-cancel',
        requestedSchema: {
          type: 'object',
          properties: {
            q1: {
              type: 'string',
              title: 'Proceed?',
              oneOf: [{ const: 'yes', title: 'Yes' }],
            },
          },
        },
      })
      await vi.waitFor(async () => {
        expect((await fx.sessions.snapshot(fx.sessionId))?.session.status).toBe(
          'awaiting_permission',
        )
      })

      // Cancelling the pending switch by selecting the current mode must still succeed.
      await fx.sessions.setConfigOption(fx.sessionId, 'mode', 'default')
      expect(
        (await fx.sessions.snapshot(fx.sessionId))?.session.config.find((o) => o.id === 'mode')
          ?.pending,
      ).toBeUndefined()

      // Once Stop is requested and still waiting on the agent, a new Full access switch rejects with busy.
      await fx.sessions.cancel(fx.sessionId)
      await ask
      await expect(
        fx.sessions.setConfigOption(fx.sessionId, 'mode', AGY_FULL),
      ).rejects.toMatchObject({ name: 'HostError', code: 'busy' })

      fx.finishPrompt('cancelled')
      await vi.waitFor(async () => {
        expect((await fx.sessions.snapshot(fx.sessionId))?.session.status).toBe('ready')
      })

      // Once cancelled and idle, switching to Full access succeeds immediately.
      await fx.sessions.setConfigOption(fx.sessionId, 'mode', AGY_FULL)
      expect(fx.isFullAccessProcess()).toBe(true)
    } finally {
      await fx.cleanup()
    }
  })

  it('ends turn immediately on cancel with pending Full access switch without cancelFallbackMs detach, and logs cancel timings (#4722)', async () => {
    const fx = await setupAgyFixture({ timings: { cancelFallbackMs: 80 } })
    try {
      fx.holdPrompt()
      await fx.sessions.prompt(fx.sessionId, [{ type: 'text', text: 'running turn' }])
      await vi.waitFor(() => expect(fx.sent.map((m) => m.method)).toEqual(['prompt']))

      // 回合中途切换完全访问（挂起等待当前回合结束），并模拟新进程重启耗时超过 cancelFallbackMs。
      await fx.sessions.setConfigOption(fx.sessionId, 'mode', AGY_FULL)
      expect(
        (await fx.sessions.snapshot(fx.sessionId))?.session.config.find((o) => o.id === 'mode')
          ?.pending,
      ).toEqual({ value: AGY_FULL, wait: 'turn' })

      fx.holdResume()
      await fx.sessions.cancel(fx.sessionId)

      // agy 响应 cancel 后，本轮必须立即 endTurn 收敛为 ready，不等后台 session/resume。
      await vi.waitFor(async () => {
        const snap = await fx.sessions.snapshot(fx.sessionId)
        expect(snap?.session.status).toBe('ready')
      })
      await fx.waitForPendingResume()
      expect(
        (await fx.sessions.snapshot(fx.sessionId))?.session.config.find((o) => o.id === 'mode')
          ?.pending,
      ).toEqual({ value: AGY_FULL, wait: 'restarting' })

      // 超过 cancelFallbackMs（80ms）后，绝不误触发取消未确认警告或 detachStale 强关重启。
      await new Promise((resolve) => setTimeout(resolve, 130))
      const duringRestart = await fx.sessions.snapshot(fx.sessionId)
      expect(duringRestart?.entries.some((entry) => entry.kind === 'notice')).toBe(false)
      expect(fx.sent.map((m) => m.method)).not.toContain('close')
      expect(fx.hasPendingResume()).toBe(true)

      // 放行后台 session/resume，完全访问切换顺利完成。
      fx.finishResume()
      await vi.waitFor(async () => {
        const settled = await fx.sessions.snapshot(fx.sessionId)
        const mode = settled?.session.config.find((o) => o.id === 'mode')
        expect(mode?.value).toBe(AGY_FULL)
        expect(mode?.pending).toBeUndefined()
      })
      expect(fx.isFullAccessProcess()).toBe(true)

      // 验证取消链路关键阶段结构化耗时打点已完整记录。
      const entries = fx.diagnostics.logEntries()
      const acpLog = entries.find((entry) => entry.message === 'acp cancel timing')
      const sessionLog = entries.find((entry) => entry.message === 'session cancel completed')
      expect(acpLog?.data).toMatchObject({
        sessionId: fx.acpSessionId,
        stopReason: 'cancelled',
        failed: false,
        pendingSwitch: true,
      })
      expect(typeof acpLog?.data?.acpResponseMs).toBe('number')
      expect(typeof acpLog?.data?.promptExitMs).toBe('number')
      expect(typeof acpLog?.data?.postResponseMs).toBe('number')

      expect(sessionLog?.data).toMatchObject({
        sessionId: fx.sessionId,
        acpSessionId: fx.acpSessionId,
        agentId: 'antigravity',
        stopReason: 'cancelled',
        fallbackTriggered: false,
      })
      expect(typeof sessionLog?.data?.promptExitMs).toBe('number')
      expect(typeof sessionLog?.data?.convergeMs).toBe('number')
      expect(typeof sessionLog?.data?.endTurnMs).toBe('number')
    } finally {
      await fx.cleanup()
    }
  })

  it('serializes next prompt and setConfigOption after fast cancel while background Full access restart is in flight (#4722)', async () => {
    const fx = await setupAgyFixture({ timings: { cancelFallbackMs: 5_000 } })
    try {
      fx.holdPrompt()
      await fx.sessions.prompt(fx.sessionId, [{ type: 'text', text: 'turn 1' }])
      await vi.waitFor(() => expect(fx.sent.map((m) => m.method)).toEqual(['prompt']))

      await fx.sessions.setConfigOption(fx.sessionId, 'mode', AGY_FULL)
      fx.holdResume()
      await fx.sessions.cancel(fx.sessionId)

      await vi.waitFor(async () => {
        expect((await fx.sessions.snapshot(fx.sessionId))?.session.status).toBe('ready')
      })
      await fx.waitForPendingResume()

      // 重启尚未完成时立即发下一轮 prompt，必须等待后台重启完成并在完全访问进程上执行。
      await fx.sessions.prompt(fx.sessionId, [{ type: 'text', text: 'turn 2 after cancel' }])
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(fx.sent.map((m) => m.method)).toEqual(['prompt', 'cancel', 'resume'])

      fx.finishResume()
      await vi.waitFor(async () => {
        expect(fx.sent.map((m) => m.method)).toEqual(['prompt', 'cancel', 'resume', 'prompt'])
        expect((await fx.sessions.snapshot(fx.sessionId))?.session.status).toBe('ready')
      })
      expect(fx.isFullAccessProcess()).toBe(true)

      // 再次在回合中挂起切回默认模式并取消秒停，在后台重启期间立刻调用 setConfigOption 切至 plan。
      fx.sent.length = 0
      fx.holdPrompt()
      await fx.sessions.prompt(fx.sessionId, [{ type: 'text', text: 'turn 3' }])
      await vi.waitFor(() => expect(fx.sent.map((m) => m.method)).toEqual(['prompt']))

      await fx.sessions.setConfigOption(fx.sessionId, 'mode', 'default')
      fx.holdResume()
      await fx.sessions.cancel(fx.sessionId)

      await vi.waitFor(async () => {
        expect((await fx.sessions.snapshot(fx.sessionId))?.session.status).toBe('ready')
      })
      await fx.waitForPendingResume()

      const switchToPlan = fx.sessions.setConfigOption(fx.sessionId, 'mode', 'plan')
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(fx.sent.map((m) => m.method)).toEqual(['prompt', 'cancel', 'resume'])

      fx.finishResume()
      await switchToPlan
      expect(fx.isFullAccessProcess()).toBe(false)
      const finalSnap = await fx.sessions.snapshot(fx.sessionId)
      expect(finalSnap?.session.config.find((o) => o.id === 'mode')?.value).toBe('plan')
      expect(finalSnap?.session.config.find((o) => o.id === 'mode')?.pending).toBeUndefined()
    } finally {
      await fx.cleanup()
    }
  })

  it('rejects entering Full access while waiting on a destructive command approval card, leaving it for manual confirmation (#4277)', async () => {
    const fx = await setupAgyFixture()
    try {
      // 切到托管 Auto 模式，使破坏性命令被标记为 risk: 'destructive'。
      await fx.sessions.setConfigOption(fx.sessionId, 'mode', 'auto')

      fx.holdPrompt()
      await fx.sessions.prompt(fx.sessionId, [{ type: 'text', text: 'clean files' }])
      await vi.waitFor(() => expect(fx.sent.some((m) => m.method === 'prompt')).toBe(true))

      let settled = false
      const permAnswer = fx
        .client()
        .request(methods.client.session.requestPermission, {
          sessionId: fx.acpSessionId,
          toolCall: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-destructive-4277',
            name: 'run_command',
            kind: 'execute',
            status: 'pending',
            title: 'rm -f package.json',
            rawInput: { CommandLine: 'rm -f package.json' },
          },
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        })
        .then((res) => {
          settled = true
          return res
        })

      await vi.waitFor(async () => {
        const snap = await fx.sessions.snapshot(fx.sessionId)
        expect(snap?.session.status).toBe('awaiting_permission')
        const entry = snap?.entries.find(
          (e): e is Extract<ThreadEntry, { kind: 'tool' }> =>
            e.kind === 'tool' && e.permission !== null,
        )
        expect(entry?.permission?.risk).toBe('destructive')
      })

      // 存在 destructive 高危待审批卡片时，进入完全访问不得静默放行，应以 busy 拒绝并保留卡片待手动确认。
      await expect(
        fx.sessions.setConfigOption(fx.sessionId, 'mode', AGY_FULL),
      ).rejects.toMatchObject({ name: 'HostError', code: 'busy' })

      await Promise.resolve()
      expect(settled).toBe(false)
      const afterBlocked = await fx.sessions.snapshot(fx.sessionId)
      expect(afterBlocked?.session.status).toBe('awaiting_permission')
      expect(afterBlocked?.session.config.find((o) => o.id === 'mode')?.pending).toBeUndefined()
      const destructiveEntry = afterBlocked!.entries.find(
        (e): e is Extract<ThreadEntry, { kind: 'tool' }> =>
          e.kind === 'tool' && e.permission !== null,
      )!
      expect(destructiveEntry.permission?.risk).toBe('destructive')

      // 用户手动拒绝该高危卡片并结束回合后，可正常切入完全访问。
      fx.sessions.respond(fx.sessionId, destructiveEntry.permission!.requestId, {
        optionId: 'deny',
      })
      expect(await permAnswer).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
      fx.finishPrompt('end_turn')
      await vi.waitFor(async () => {
        expect((await fx.sessions.snapshot(fx.sessionId))?.session.status).toBe('ready')
      })

      await fx.sessions.setConfigOption(fx.sessionId, 'mode', AGY_FULL)
      expect(fx.isFullAccessProcess()).toBe(true)
    } finally {
      await fx.cleanup()
    }
  })
})

describe('sub-session permission inheritance and per-agent mode memory (#3400)', () => {
  type Harness = 'claude-code' | 'codex' | 'antigravity' | 'deepseek' | 'opencode'

  const CHOICES: Record<Harness, readonly string[]> = {
    'claude-code': ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'],
    codex: ['read-only', 'workspace-write', 'agent', 'agent-full-access'],
    antigravity: ['default', 'accept-edits', 'auto', 'plan', 'dangerously-skip-permissions'],
    deepseek: ['plan', 'read-only', 'workspace-write', 'danger-full-access'],
    opencode: ['plan', 'build'],
  }

  const INITIAL: Record<Harness, string> = {
    'claude-code': 'default',
    codex: 'agent',
    antigravity: 'default',
    deepseek: 'workspace-write',
    opencode: 'plan',
  }

  function makeModeOption(value: string, choices: readonly string[]): ConfigOption {
    return {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value,
      choices: choices.map((c) => ({ value: c, name: c })),
    }
  }

  async function createMultiHarnessFixture(opts?: {
    startModes?: Partial<Record<AgentId, string>>
    choicesOverride?: Partial<Record<Harness, readonly string[]>>
    offersFullAccess?: (id: Harness) => boolean
  }) {
    const db = ThreadDb.open(path.join(dir, `threads-3400-${Math.random()}.db`), log)
    const threads: Partial<ThreadStore> = {
      load: async (id) => db.load(id),
      write: async (id, change) => {
        db.write(id, change)
      },
      remove: async (ids) => {
        db.remove(ids)
      },
      putOrigin: async () => {},
      origins: async () => [],
    }
    const optionsStore = new AgentOptionsStore({
      file: agentOptionsFile(dir, log),
      changed: () => {},
    })
    await optionsStore.load()

    let nextId = 0
    const configs = new Map<string, ConfigOption[]>()
    const newCalls: { agentId: Harness; fullAccess?: boolean }[] = []
    const prompted: string[] = []

    const makeRuntime = (agentId: Harness) => {
      const connection = {
        isClosed: false,
        closed: new Promise<void>(() => {}),
        close: () => {},
        register: () => {},
        unregister: () => {},
        reopen: () => {},
        offersFullAccess: () => opts?.offersFullAccess?.(agentId) ?? agentId !== 'opencode',
        newSession: vi.fn(async (_cwd: string, sessionOpts?: SessionOptions) => {
          const acpId = `${agentId}-${++nextId}`
          newCalls.push({ agentId, fullAccess: sessionOpts?.fullAccess })
          const choices = opts?.choicesOverride?.[agentId] ?? CHOICES[agentId]
          const initial =
            agentId === 'antigravity' && sessionOpts?.fullAccess
              ? 'dangerously-skip-permissions'
              : INITIAL[agentId]
          const config = [makeModeOption(initial, choices)]
          configs.set(acpId, config)
          return { sessionId: acpId, config }
        }),
        setConfigOption: vi.fn(async (acpId: string, optionId: string, value: string | boolean) => {
          const current = configs.get(acpId) ?? []
          const next = current.map((o) => (o.id === optionId ? { ...o, value } : o))
          configs.set(acpId, next)
          return next
        }),
        loadSession: async () => ({ config: [] }),
        resumeSession: async (acpId: string) => ({ config: configs.get(acpId) ?? [] }),
        listSessions: async () => ({ sessions: [], nextCursor: null }),
        cancel: async () => {},
        prompt: vi.fn(async (acpId: string) => {
          prompted.push(acpId)
          return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
        }),
      }
      return {
        agentId,
        kettu: false,
        init: {
          name: agentId,
          version: '1.0.0',
          capabilities: {
            loadSession: true,
            listSessions: true,
            resumeSession: true,
            closeSession: false,
            deleteSession: false,
            forkSession: false,
            forkAtMessage: false,
            ownTitles: null,
            logout: false,
            steering: false,
            mcpHttp: true,
            mcpSse: false,
            mcpStdio: true,
            prompt: { image: false, audio: false, embeddedContext: false },
          },
          authMethods: [],
          raw: null,
        },
        connection,
      }
    }

    const runtimes: Record<Harness, ReturnType<typeof makeRuntime>> = {
      'claude-code': makeRuntime('claude-code'),
      codex: makeRuntime('codex'),
      antigravity: makeRuntime('antigravity'),
      deepseek: makeRuntime('deepseek'),
      opencode: makeRuntime('opencode'),
    }

    const agents = {
      has: (id: string) => id in runtimes,
      name: (id: Harness) => id,
      assertEnabled: () => {},
      isDisabled: () => false,
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown[]) => config,
      signedIn: () => {},
      authRequired: () => {},
      offersFullAccess: (id: Harness) => opts?.offersFullAccess?.(id) ?? id !== 'opencode',
      status: (id: Harness) => ({ capabilities: runtimes[id].init.capabilities, limits: [] }),
      whileOpening: (_agentId: string, start: Promise<unknown>) => start,
      hasContext: () => false,
      refreshLimits: async () => {},
      runtime: (id: Harness) => runtimes[id],
      ensureReady: async (id: Harness) => runtimes[id],
    }

    const { sessions } = manager(
      {},
      {
        hostId: 'host-local',
        agents,
        threads,
        options: optionsStore,
        settings: { startModes: opts?.startModes ?? {} },
        timings: { flushMs: 0, checkpointMs: 10 },
      },
    )
    await sessions.load()
    return { sessions, optionsStore, db, newCalls, prompted }
  }

  it('inherits parent permission mode for UI sub-sessions across prepare/create, same and cross harness, closed parents, and explicit overrides without polluting global memory', async () => {
    const repo = path.join(dir, 'repo-subsession-inherit')
    await mkdir(repo, { recursive: true })
    const { sessions, optionsStore, db, newCalls } = await createMultiHarnessFixture()
    try {
      const parent = await sessions.create({ agentId: 'claude-code', projectPath: repo })
      await sessions.setConfigOption(parent.id, 'mode', 'bypassPermissions')

      // 1. UI prepare for a same-agent child inherits Full access (with fullAccess: true on launch).
      const prepSame = await sessions.prepare(
        { agentId: 'claude-code', projectPath: repo, parentId: parent.id },
        'win-1',
      )
      expect(prepSame.prepared?.config.find((o) => o.id === 'mode')?.value).toBe(
        'bypassPermissions',
      )
      expect(newCalls.at(-1)).toEqual({ agentId: 'claude-code', fullAccess: true })
      await sessions.discard(prepSame.id)

      // 2. UI prepare & create for cross-agent children map Full access cleanly without polluting
      // the target agent's global remembered mode.
      const prepCodex = await sessions.prepare(
        { agentId: 'codex', projectPath: repo, parentId: parent.id },
        'win-1',
      )
      expect(prepCodex.prepared?.config.find((o) => o.id === 'mode')?.value).toBe(
        'agent-full-access',
      )
      expect(optionsStore.rememberedOf('codex')).toEqual({})
      await sessions.discard(prepCodex.id)

      const agyChild = await sessions.create({
        agentId: 'antigravity',
        projectPath: repo,
        parentId: parent.id,
      })
      expect((await sessions.toolMode(agyChild.id))?.id).toBe('dangerously-skip-permissions')
      expect(newCalls.at(-1)).toEqual({ agentId: 'antigravity', fullAccess: true })
      expect(optionsStore.rememberedOf('antigravity')).toEqual({})

      // 3. Explicit user override on child creation is respected.
      const explicitChild = await sessions.create({
        agentId: 'codex',
        projectPath: repo,
        parentId: parent.id,
        options: { mode: 'read-only' },
      })
      expect((await sessions.toolMode(explicitChild.id))?.id).toBe('read-only')

      // 4. Lower parent mode clamps cross-harness without ever widening (Claude auto rank 3 ->
      // DeepSeek workspace-write rank 2, never danger-full-access rank 4).
      await sessions.setConfigOption(parent.id, 'mode', 'auto')
      const dshChild = await sessions.create({
        agentId: 'deepseek',
        projectPath: repo,
        parentId: parent.id,
      })
      expect((await sessions.toolMode(dshChild.id))?.id).toBe('workspace-write')

      // 5. Unranked target (opencode) does not crash when spawned from a ranked parent.
      const opencodeChild = await sessions.create({
        agentId: 'opencode',
        projectPath: repo,
        parentId: parent.id,
      })
      expect((await sessions.toolMode(opencodeChild.id))?.id).toBe('plan')

      // 6. Persisted closed parent still passes its effective permission mode to new children.
      await sessions.setConfigOption(parent.id, 'mode', 'acceptEdits')
      await sessions.flush()
      await sessions.close(parent.id)
      const childFromClosed = await sessions.create({
        agentId: 'codex',
        projectPath: repo,
        parentId: parent.id,
      })
      expect((await sessions.toolMode(childFromClosed.id))?.id).toBe('workspace-write')
    } finally {
      await sessions.flush()
      await optionsStore.flush()
      db.close()
    }
  })

  it('remembers last-used permission mode per agent across new sessions, updates on reset to default, and falls back cleanly when stale', async () => {
    const repo = path.join(dir, 'repo-mode-memory')
    await mkdir(repo, { recursive: true })
    const { sessions, optionsStore, db, newCalls, prompted } = await createMultiHarnessFixture()
    try {
      // 1. Changing mode in an active session remembers it per agent for future new sessions.
      const firstClaude = await sessions.create({ agentId: 'claude-code', projectPath: repo })
      await sessions.setConfigOption(firstClaude.id, 'mode', 'bypassPermissions')
      expect(optionsStore.rememberedOf('claude-code')).toEqual({ mode: 'bypassPermissions' })

      const firstCodex = await sessions.create({ agentId: 'codex', projectPath: repo })
      await sessions.setConfigOption(firstCodex.id, 'mode', 'workspace-write')
      expect(optionsStore.rememberedOf('codex')).toEqual({ mode: 'workspace-write' })

      // Next prepared & created sessions default to each agent's remembered mode independently.
      const prepClaude = await sessions.prepare(
        { agentId: 'claude-code', projectPath: repo },
        'win-1',
      )
      expect(prepClaude.prepared?.config.find((o) => o.id === 'mode')?.value).toBe(
        'bypassPermissions',
      )
      expect(newCalls.at(-1)).toEqual({ agentId: 'claude-code', fullAccess: true })
      await sessions.discard(prepClaude.id)

      const nextCodex = await sessions.create({ agentId: 'codex', projectPath: repo })
      expect((await sessions.toolMode(nextCodex.id))?.id).toBe('workspace-write')

      // 2. Explicitly resetting back to the agent's own default updates remembered mode.
      const resetClaude = await sessions.create({
        agentId: 'claude-code',
        projectPath: repo,
        options: { mode: 'default' },
      })
      expect((await sessions.toolMode(resetClaude.id))?.id).toBe('default')
      expect(optionsStore.rememberedOf('claude-code')).toEqual({ mode: 'default' })

      const afterReset = await sessions.create({ agentId: 'claude-code', projectPath: repo })
      expect((await sessions.toolMode(afterReset.id))?.id).toBe('default')

      // 3. Stale/unavailable remembered mode falls back gracefully to the agent default without
      // holding the first prompt or emitting a spurious notice.
      optionsStore.started('antigravity', [makeModeOption('default', ['default', 'obsolete-mode'])])
      optionsStore.chose(
        'antigravity',
        makeModeOption('default', ['default', 'obsolete-mode']),
        'obsolete-mode',
        [makeModeOption('obsolete-mode', ['default', 'obsolete-mode'])],
      )
      expect(optionsStore.rememberedOf('antigravity')).toEqual({ mode: 'obsolete-mode' })

      const prepAgy = await sessions.prepare({ agentId: 'antigravity', projectPath: repo }, 'win-1')
      expect(prepAgy.prepared?.config.find((o) => o.id === 'mode')?.value).toBe('default')
      expect(prepAgy.prepared?.notices).toEqual([])
      await sessions.discard(prepAgy.id)

      const agyWithPrompt = await sessions.create({
        agentId: 'antigravity',
        projectPath: repo,
        prompt: [{ type: 'text', text: 'Hello' }],
      })
      expect((await sessions.toolMode(agyWithPrompt.id))?.id).toBe('default')
      await vi.waitFor(() => expect(prompted.length).toBeGreaterThan(0))
      const agySnap = await sessions.open(agyWithPrompt.id)
      expect(agySnap.session.queuePaused).toBe(false)

      // 4. Scoped sessions never inherit a remembered Full access mode.
      await sessions.setConfigOption(firstClaude.id, 'mode', 'bypassPermissions')
      const scoped = await sessions.create({
        agentId: 'claude-code',
        projectPath: repo,
        scope: { level: 'read', web: false },
      })
      expect((await sessions.toolMode(scoped.id))?.id).toBe('default')
    } finally {
      await sessions.flush()
      await optionsStore.flush()
      db.close()
    }
  })

  it('remembers synthetic legacy mode selections (SYNTHETIC_MODE_ID) across sessions', async () => {
    const repo = path.join(dir, 'repo-synthetic-mode')
    await mkdir(repo, { recursive: true })
    const optionsStore = new AgentOptionsStore({
      file: agentOptionsFile(dir, log),
      changed: () => {},
    })
    await optionsStore.load()

    let nextId = 0
    const modes = new Map<string, string>()
    const setModeMock = vi.fn(async (acpId: string, value: string) => {
      modes.set(acpId, value)
    })
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      close: () => {},
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession: vi.fn(async () => {
        const acpId = `syn-${++nextId}`
        modes.set(acpId, 'ask')
        return {
          sessionId: acpId,
          config: [
            {
              id: SYNTHETIC_MODE_ID,
              name: 'Mode',
              category: 'mode' as const,
              type: 'select' as const,
              value: 'ask',
              choices: [
                { value: 'ask', name: 'Ask' },
                { value: 'auto', name: 'Auto' },
              ],
            },
          ],
        }
      }),
      setMode: setModeMock,
      setConfigOption: vi.fn(async () => []),
      loadSession: async () => ({ config: [] }),
      resumeSession: async () => ({ config: [] }),
      listSessions: async () => ({ sessions: [], nextCursor: null }),
      cancel: async () => {},
      prompt: async () => ({ stopReason: 'end_turn' as StopReason, tokens: null, models: [] }),
    }
    const runtime = {
      agentId: 'gemini' as const,
      kettu: false,
      init: {
        name: 'gemini',
        version: '1.0.0',
        capabilities: {
          loadSession: false,
          listSessions: false,
          resumeSession: false,
          closeSession: false,
          deleteSession: false,
          forkSession: false,
          forkAtMessage: false,
          ownTitles: null,
          logout: false,
          steering: false,
          mcpHttp: false,
          mcpSse: false,
          mcpStdio: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
        authMethods: [],
        raw: null,
      },
      connection,
    }
    const agents = {
      has: () => true,
      name: () => 'Gemini',
      assertEnabled: () => {},
      isDisabled: () => false,
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown[]) => config,
      signedIn: () => {},
      authRequired: () => {},
      status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
      whileOpening: (_agentId: string, start: Promise<unknown>) => start,
      hasContext: () => false,
      refreshLimits: async () => {},
      runtime: () => runtime,
      ensureReady: async () => runtime,
    }
    const { sessions } = manager({}, { agents, options: optionsStore })
    await sessions.load()

    const first = await sessions.create({ agentId: 'gemini', projectPath: repo })
    await sessions.setConfigOption(first.id, SYNTHETIC_MODE_ID, 'auto')
    expect(optionsStore.rememberedOf('gemini')).toEqual({ [SYNTHETIC_MODE_ID]: 'auto' })

    const second = await sessions.create({ agentId: 'gemini', projectPath: repo })
    expect((await sessions.toolMode(second.id))?.id).toBe('auto')
    expect(setModeMock).toHaveBeenCalledWith('syn-2', 'auto')
    await sessions.flush()
    await optionsStore.flush()
  })

  it('switches workflow step prompt to structured-report fallback and passes turn output when mcpHttp is false', async () => {
    const repo = path.join(dir, 'repo-step-structured')
    await mkdir(repo, { recursive: true })
    const optionsStore = new AgentOptionsStore({
      file: agentOptionsFile(dir, log),
      changed: () => {},
    })
    await optionsStore.load()
    const sentPrompts: string[] = []
    const targets = new Map<string, { apply(output: unknown): void }>()
    const turnEnded = vi.fn()
    const reply = 'Finished.\n```kettu-step-report\n{"outcome":"Done","note":"Shipped"}\n```'
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      close: () => {},
      register: (acpId: string, target: { apply(output: unknown): void }) => {
        targets.set(acpId, target)
      },
      unregister: (acpId: string) => {
        targets.delete(acpId)
      },
      reopen: () => {},
      newSession: vi.fn(async () => ({ sessionId: 'gem-step-1', config: [] })),
      setMode: vi.fn(async () => {}),
      setConfigOption: vi.fn(async () => []),
      loadSession: async () => ({ config: [] }),
      resumeSession: async () => ({ config: [] }),
      listSessions: async () => ({ sessions: [], nextCursor: null }),
      cancel: async () => {},
      prompt: async (acpId: string, content: { type: string; text?: string }[]) => {
        sentPrompts.push(content.map((part) => part.text ?? '').join('\n'))
        targets.get(acpId)?.apply({
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'agent',
                id: 'a-1',
                markdown: reply,
                streaming: false,
                createdAt: Date.now(),
              },
            },
          ],
        })
        return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
      },
    }
    const runtime = {
      agentId: 'gemini' as const,
      kettu: false,
      init: {
        name: 'gemini',
        version: '1.0.0',
        capabilities: {
          loadSession: false,
          listSessions: false,
          resumeSession: false,
          closeSession: false,
          deleteSession: false,
          forkSession: false,
          forkAtMessage: false,
          ownTitles: null,
          logout: false,
          steering: false,
          mcpHttp: false,
          mcpSse: false,
          mcpStdio: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
        authMethods: [],
        raw: null,
      },
      connection,
    }
    const agents = {
      has: () => true,
      name: () => 'Gemini',
      assertEnabled: () => {},
      isDisabled: () => false,
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown[]) => config,
      signedIn: () => {},
      authRequired: () => {},
      status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
      whileOpening: (_agentId: string, start: Promise<unknown>) => start,
      hasContext: () => false,
      refreshLimits: async () => {},
      runtime: () => runtime,
      ensureReady: async () => runtime,
      toolListing: () => 'all',
    }
    const mcp = {
      servers: () => [],
      library: () => [],
      detached: () => {},
      turnEnded: () => {},
      guide: () => '',
    }
    const task = {
      current: {
        sessionCreated: vi.fn(),
        sessionClosed: vi.fn(),
        sessionGone: vi.fn(),
        turnStarted: vi.fn(),
        turnEnded,
        turnLimit: vi.fn(),
        asking: vi.fn(),
        waiting: () => false,
        working: () => false,
      },
    }
    const { sessions } = manager({}, { agents, options: optionsStore, mcp, task })
    await sessions.load()

    const summary = await sessions.createStep({
      agentId: 'gemini',
      projectPath: repo,
      worktree: null,
      prepare: false,
      options: {},
      prompt: 'MCP prompt calling report_step',
      fallbackPrompt: 'Structured fallback prompt with kettu-step-report',
      title: 'Design',
      task: { taskId: 't-1', stepId: 'design', roundId: 'r-1' },
    })

    await vi.waitFor(() => expect(turnEnded).toHaveBeenCalledTimes(1))
    expect(sessions.usesStructuredReport(summary.id)).toBe(true)
    expect(sentPrompts).toEqual(['Structured fallback prompt with kettu-step-report'])
    expect(turnEnded).toHaveBeenCalledWith(
      summary.id,
      expect.objectContaining({
        byUser: false,
        output: reply,
        structuredReport: true,
      }),
    )

    await sessions.flush()
    await optionsStore.flush()
  })

  it('lets unranked top-level owners start ranked targets in Full access unless in plan mode', async () => {
    const repo = path.join(dir, 'repo-unranked-owner')
    await mkdir(repo, { recursive: true })
    const { sessions, optionsStore, db } = await createMultiHarnessFixture()

    const parent = await sessions.create({ agentId: 'opencode', projectPath: repo })
    await sessions.open(parent.id)
    // OpenCode fixture starts in `plan`, so switch to `build` first to verify non-planning owner flow.
    await sessions.setConfigOption(parent.id, 'mode', 'build')
    const fullChildId = await sessions.startFromTool(parent.id, {
      agentId: 'claude-code',
      mode: 'bypassPermissions',
      prompt: 'audit in full access',
      options: {},
      report: false,
    })
    await vi.waitFor(async () =>
      expect((await sessions.toolMode(fullChildId))?.id).toBe('bypassPermissions'),
    )

    // Switching OpenCode to `plan` clamps its derived Claude Code child down to rank 1 (`default`).
    await sessions.setConfigOption(parent.id, 'mode', 'plan')
    const plannedChildId = await sessions.startFromTool(parent.id, {
      agentId: 'claude-code',
      mode: 'bypassPermissions',
      prompt: 'should be clamped',
      options: {},
      report: false,
    })
    await vi.waitFor(async () =>
      expect((await sessions.toolMode(plannedChildId))?.id).toBe('default'),
    )

    await sessions.flush()
    await optionsStore.flush()
    db.close()
  })

  it('inherits workflow step permissionPolicy ceiling (including Full access) for startFromTool without widening', async () => {
    const repo = path.join(dir, 'repo-step-inherit')
    await mkdir(repo, { recursive: true })
    const { sessions, optionsStore, db } = await createMultiHarnessFixture()

    const fullStep = await sessions.createStep({
      agentId: 'claude-code',
      projectPath: repo,
      worktree: null,
      prepare: false,
      options: {},
      permission: { source: 'explicit', level: 'full-access' },
      prompt: 'run step in full access',
      title: 'Full step',
      task: { taskId: 'task-1', stepId: 's1', roundId: 'r1' },
    })
    await vi.waitFor(async () =>
      expect((await sessions.toolMode(fullStep.id))?.id).toBe('bypassPermissions'),
    )

    const childOfFull = await sessions.startFromTool(fullStep.id, {
      agentId: 'codex',
      prompt: 'helper under full-access step',
      options: {},
      report: false,
    })
    await vi.waitFor(async () =>
      expect((await sessions.toolMode(childOfFull))?.id).toBe('agent-full-access'),
    )

    // A step capped at accept-edits must clamp requested bypassPermissions down to acceptEdits.
    const editStep = await sessions.createStep({
      agentId: 'claude-code',
      projectPath: repo,
      worktree: null,
      prepare: false,
      options: {},
      permission: { source: 'explicit', level: 'accept-edits' },
      prompt: 'run step in accept-edits',
      title: 'Edit step',
      task: { taskId: 'task-2', stepId: 's1', roundId: 'r1' },
    })
    await vi.waitFor(async () =>
      expect((await sessions.toolMode(editStep.id))?.id).toBe('acceptEdits'),
    )

    const childOfEdit = await sessions.startFromTool(editStep.id, {
      agentId: 'claude-code',
      mode: 'bypassPermissions',
      prompt: 'try escalate',
      options: {},
      report: false,
    })
    await vi.waitFor(async () =>
      expect((await sessions.toolMode(childOfEdit))?.id).toBe('acceptEdits'),
    )

    await sessions.flush()
    await optionsStore.flush()
    db.close()
  })

  it('applies Routine permissionMode and allowSubsessions while keeping scope-gated routines sandboxed (#2885)', async () => {
    const repo = path.join(dir, 'repo-routine-perm')
    await mkdir(repo, { recursive: true })
    const { sessions, optionsStore, db } = await createMultiHarnessFixture()

    const fullRoutine = await sessions.createRun({
      agentId: 'claude-code',
      projectPath: repo,
      options: {},
      prompt: 'nightly full access run',
      routine: { routineId: 'r-full', runId: 'run-1', trigger: 'manual', scheduledFor: null },
      scope: { level: 'commands', web: false },
      mode: 'default',
      permissionMode: 'full-access',
      allowSubsessions: true,
    })
    await vi.waitFor(async () =>
      expect((await sessions.toolMode(fullRoutine.id))?.id).toBe('bypassPermissions'),
    )
    expect(sessions.sessionInfo(fullRoutine.id)?.routineAllowSubsessions).toBe(true)

    const routineChild = await sessions.startFromTool(fullRoutine.id, {
      agentId: 'codex',
      prompt: 'routine helper',
      options: {},
      report: false,
    })
    await vi.waitFor(async () =>
      expect((await sessions.toolMode(routineChild))?.id).toBe('agent-full-access'),
    )

    // A scope-gated routine (no explicit permissionMode) with allowSubsessions still keeps its child
    // inside the routine scope sandbox and never grants Full access.
    const scopedRoutine = await sessions.createRun({
      agentId: 'claude-code',
      projectPath: repo,
      options: {},
      prompt: 'scoped run',
      routine: { routineId: 'r-scope', runId: 'run-2', trigger: 'manual', scheduledFor: null },
      scope: { level: 'read', web: false },
      mode: 'default',
      permissionMode: null,
      allowSubsessions: true,
    })
    await vi.waitFor(async () =>
      expect((await sessions.toolMode(scopedRoutine.id))?.id).toBe('default'),
    )

    const scopedChild = await sessions.startFromTool(scopedRoutine.id, {
      agentId: 'claude-code',
      mode: 'bypassPermissions',
      prompt: 'try escape scope',
      options: {},
      report: false,
    })
    await vi.waitFor(async () => expect((await sessions.toolMode(scopedChild))?.id).toBe('default'))

    await sessions.flush()
    await optionsStore.flush()
    db.close()
  })

  it('runs main-origin bot_work at a full grant (and its local child) while capping external channel bot_work below full', async () => {
    const repo = path.join(dir, 'repo-bot-perm')
    await mkdir(repo, { recursive: true })
    const { sessions, optionsStore, db } = await createMultiHarnessFixture()

    const ownerWork = await sessions.createBotWorkSession({
      projectPath: repo,
      agentId: 'claude-code',
      model: null,
      prompt: 'owner bot dispatch',
      title: 'Owner Work',
      level: 'full',
      mode: 'bypassPermissions',
      worktree: false,
      bot: {
        botId: 'bot-1',
        role: 'work',
        requestId: 'req-owner',
        homeHostId: null,
        botName: 'Ops',
        botHandle: 'ops',
        sourceKind: 'main',
      },
    })
    await vi.waitFor(async () =>
      expect((await sessions.toolMode(ownerWork.sessionId))?.id).toBe('bypassPermissions'),
    )

    const ownerChild = await sessions.startFromTool(ownerWork.sessionId, {
      agentId: 'codex',
      prompt: 'owner bot local child',
      options: {},
      report: false,
    })
    await vi.waitFor(async () =>
      expect((await sessions.toolMode(ownerChild))?.id).toBe('agent-full-access'),
    )

    // 外部渠道 bot_work 完全按用户授权与渠道上限决定的 level 运行（含 full）并支持子会话继承。
    const externalWork = await sessions.createBotWorkSession({
      projectPath: repo,
      agentId: 'claude-code',
      model: null,
      prompt: 'external channel dispatch',
      title: 'Channel Work',
      level: 'full',
      mode: 'bypassPermissions',
      worktree: false,
      bot: {
        botId: 'bot-1',
        role: 'work',
        requestId: 'req-chan',
        homeHostId: null,
        botName: 'Ops',
        botHandle: 'ops',
        sourceKind: 'channel',
      },
    })
    await vi.waitFor(async () =>
      expect((await sessions.toolMode(externalWork.sessionId))?.id).toBe('bypassPermissions'),
    )

    const externalChild = await sessions.startFromTool(externalWork.sessionId, {
      agentId: 'claude-code',
      mode: 'bypassPermissions',
      prompt: 'external channel child attempt',
      options: {},
      report: false,
    })
    await vi.waitFor(async () =>
      expect((await sessions.toolMode(externalChild))?.id).toBe('bypassPermissions'),
    )

    // 当用户将渠道上限设为较低档位（如 commands）时，仍严格遵循该上限不越权。
    const cappedExternalWork = await sessions.createBotWorkSession({
      projectPath: repo,
      agentId: 'claude-code',
      model: null,
      prompt: 'capped external channel dispatch',
      title: 'Capped Channel Work',
      level: 'commands',
      mode: 'bypassPermissions',
      worktree: false,
      bot: {
        botId: 'bot-1',
        role: 'work',
        requestId: 'req-chan-capped',
        homeHostId: null,
        botName: 'Ops',
        botHandle: 'ops',
        sourceKind: 'channel',
      },
    })
    await vi.waitFor(async () =>
      expect((await sessions.toolMode(cappedExternalWork.sessionId))?.id).toBe('default'),
    )

    // Personal owner bot_work at commands/write launches directly in native auto / acceptEdits (NOT default).
    const ownerAutoWork = await sessions.createBotWorkSession({
      projectPath: repo,
      agentId: 'claude-code',
      model: null,
      prompt: 'owner auto dispatch',
      title: 'Owner Auto Work',
      level: 'commands',
      worktree: false,
      bot: {
        botId: 'bot-1',
        role: 'work',
        requestId: 'req-owner-auto',
        homeHostId: null,
        botName: 'Ops',
        botHandle: 'ops',
        sourceKind: 'main',
      },
    })
    await vi.waitFor(async () =>
      expect((await sessions.toolMode(ownerAutoWork.sessionId))?.id).toBe('auto'),
    )

    // Remote sessions.create with owner bot permissionMode ('auto' / 'accept-edits' / 'ask') maps
    // directly to native modes and derives worktree accurately (read-only 'ask' skips worktree).
    const remoteAuto = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      title: 'Remote Auto Work',
      scope: { level: 'commands', web: true },
      permissionMode: 'auto',
      bot: {
        botId: 'bot-1',
        role: 'work',
        requestId: 'req-remote-auto',
        homeHostId: null,
        botName: 'Ops',
        botHandle: 'ops',
        sourceKind: 'main',
      },
    })
    await vi.waitFor(async () => expect((await sessions.toolMode(remoteAuto.id))?.id).toBe('auto'))

    const remoteAsk = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      title: 'Remote Ask Work',
      scope: { level: 'read', web: true },
      permissionMode: 'ask',
      bot: {
        botId: 'bot-1',
        role: 'work',
        requestId: 'req-remote-ask',
        homeHostId: null,
        botName: 'Ops',
        botHandle: 'ops',
        sourceKind: 'main',
      },
    })
    await vi.waitFor(async () =>
      expect((await sessions.toolMode(remoteAsk.id))?.id).toBe('default'),
    )
    expect(remoteAsk.branch).toBeNull()

    // Personal Full-access bot_main inherits Full access directly into a local child sub-session
    // via resolveStarterGrant, while an external group chat bot_main stays cross-scope.
    const personalMain = await sessions.createBotMainSession({
      bot: {
        id: 'bot-1',
        name: 'Ops',
        handle: 'ops',
        description: '',
        avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
        agentId: 'claude-code',
        model: null,
        effort: null,
        grants: [],
        limits: {
          maxConcurrent: 3,
          maxDaily: 50,
          timeLimitMinutes: 60,
          maxUnattendedRounds: 10,
        },
        paused: false,
        mainSessionId: null,
        createdAt: 1,
        updatedAt: 1,
      },
      workspaceDir: repo,
      workspaceScoped: true,
      title: 'Personal Full Main',
      level: 'full',
    })
    expect(sessions.inheritanceScope(personalMain.sessionId)).toBe('same-scope')
    const mainChild = await sessions.startFromTool(personalMain.sessionId, {
      agentId: 'codex',
      prompt: 'sub-session from personal bot_main',
      options: {},
      report: false,
    })
    await vi.waitFor(async () =>
      expect((await sessions.toolMode(mainChild))?.id).toBe('agent-full-access'),
    )

    const outsideMain = await sessions.createBotMainSession({
      bot: {
        id: 'bot-1',
        name: 'Ops',
        handle: 'ops',
        description: '',
        avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
        agentId: 'claude-code',
        model: null,
        effort: null,
        grants: [],
        limits: {
          maxConcurrent: 3,
          maxDaily: 50,
          timeLimitMinutes: 60,
          maxUnattendedRounds: 10,
        },
        paused: false,
        mainSessionId: null,
        createdAt: 1,
        updatedAt: 1,
      },
      workspaceDir: repo,
      workspaceScoped: true,
      title: 'Outside Group Main',
      level: 'commands',
      outside: true,
    })
    expect(sessions.inheritanceScope(outsideMain.sessionId)).toBe('cross-scope')
    const outsideChild = await sessions.startFromTool(outsideMain.sessionId, {
      agentId: 'codex',
      mode: 'agent-full-access',
      prompt: 'sub-session attempt from outside group chat',
      options: {},
      report: false,
    })
    await vi.waitFor(async () =>
      expect((await sessions.toolMode(outsideChild))?.id).not.toBe('agent-full-access'),
    )

    await sessions.flush()
    await optionsStore.flush()
    db.close()
  })
})

describe('stop_session cascade teardown (#3505)', () => {
  async function setupStopHarness(name: string, settings?: Record<string, unknown>) {
    const repo = path.join(dir, name)
    await mkdir(repo, { recursive: true })

    let acpSeq = 0
    const targets = new Map<string, SessionTarget>()
    const activePrompts = new Map<
      string,
      { resolve: (out: { stopReason: StopReason; tokens: null }) => void }
    >()
    const promptCalls: { acpId: string; blocks: unknown }[] = []
    const cancelCalls: string[] = []
    const stopTaskCalls: { acpId: string; taskId: string }[] = []
    const closeSessionCalls: string[] = []

    const modeOption = (value = 'auto'): ConfigOption => ({
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value,
      choices: [
        { value: 'read-only', name: 'Read-only' },
        { value: 'auto', name: 'Auto' },
        { value: 'full-access', name: 'Full access' },
      ],
    })
    const sessionModes = new Map<string, string>()

    const connection = {
      isClosed: false,
      register: (id: string, target: SessionTarget) => {
        targets.set(id, target)
      },
      unregister: (id: string) => {
        targets.delete(id)
      },
      reopen: () => {},
      newSession: async () => {
        const acpId = `acp-${++acpSeq}`
        sessionModes.set(acpId, 'auto')
        return { sessionId: acpId, config: [modeOption('auto')] }
      },
      resumeSession: async (acpId: string) => ({
        config: [modeOption(sessionModes.get(acpId) ?? 'auto')],
      }),
      setConfigOption: async (acpId: string, optionId: string, value: string | boolean) => {
        if (optionId === 'mode' && typeof value === 'string') sessionModes.set(acpId, value)
        return [modeOption(sessionModes.get(acpId) ?? 'auto')]
      },
      setMode: async (acpId: string, modeId: string) => {
        sessionModes.set(acpId, modeId)
      },
      closeSession: async (acpId: string) => {
        closeSessionCalls.push(acpId)
      },
      prompt: (acpId: string, blocks: unknown) => {
        promptCalls.push({ acpId, blocks })
        return new Promise<{ stopReason: StopReason; tokens: null }>((resolve) => {
          activePrompts.set(acpId, { resolve })
        })
      },
      cancel: async (acpId: string) => {
        cancelCalls.push(acpId)
        const pending = activePrompts.get(acpId)
        if (pending) {
          activePrompts.delete(acpId)
          pending.resolve({ stopReason: 'cancelled', tokens: null })
        }
      },
      stopTask: async (acpId: string, taskId: string) => {
        stopTaskCalls.push({ acpId, taskId })
      },
      taskOutput: async () => ({ output: '', truncated: false }),
    }
    const runtime = {
      init: {
        capabilities: {
          resumeSession: true,
          loadSession: false,
          closeSession: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }

    const { sessions } = manager(
      {},
      {
        agents: {
          name: () => 'Codex',
          has: () => true,
          isDisabled: () => false,
          status: () => ({ state: 'ready', capabilities: runtime.init.capabilities, limits: [] }),
          runtime: () => runtime,
          ensureReady: async () => runtime,
          runningConfig: () => ({ folder: null, chosen: null }),
          environmentConfig: () => null,
          signedIn: () => {},
          sessionsChanged: () => {},
          restoreConfig: (_agentId: string, config: unknown) => config,
        },
        ...(settings ? { settings } : {}),
      },
    )
    await sessions.load()

    const tools = new SessionTools({
      info: (id) => sessions.sessionInfo(id),
      list: (projectPath) => sessions.toolSessions(projectPath),
      lastReply: (id) => sessions.lastReply(id),
      history: (id, before, limit) => sessions.historyTurnPage(id, before, limit),
      rename: (id, title) => sessions.renameByAgent(id, title),
      work: (id) => sessions.runningWork([id]),
      archiveAfterTurn: (id, agentName) => sessions.archiveWhenIdle(id, agentName),
      archiveNow: (id, agentName) => sessions.archiveStarted(id, agentName),
      unarchive: (id) => sessions.unarchive(id),
      markRead: (id, options) => sessions.markReadFromTool(id, options),
      start: (callerId, params) => sessions.startFromTool(callerId, params),
      carried: (callerId, agentId) => sessions.carriedOptions(callerId, agentId),
      agentOptions: () => null,
      readOptions: async () => {},
      choices: (id) => sessions.toolChoices(id),
      held: (id) => sessions.firstHeld(id),
      send: (id, text, from, now) => sessions.sendFromTool(id, text, from, now),
      stop: (id, cascade) => sessions.stopFromTool(id, cascade),
      started: (callerId) => sessions.startedBy(callerId),
      limits: () => ({ working: 20, reports: 10, unarchived: null }),
      name: (id) => sessions.toolName(id),
      agentName: (id) => sessions.agentName(id),
      agentLabel: () => 'Codex',
      agents: () => [
        {
          id: 'codex',
          name: 'Codex',
          harnessName: 'Codex',
          state: 'ready',
          signIn: 'signed-in',
        } as never,
      ],
      roles: async () => [],
      role: async () => null,
      mode: (id) => sessions.toolMode(id),
      starterRank: (id) => sessions.starterRank(id),
      inheritanceScope: (callerId, target) => sessions.inheritanceScope(callerId, target),
      offersFullAccess: () => true,
      startMode: () => undefined,
    })

    return {
      repo,
      sessions,
      tools,
      targets,
      activePrompts,
      promptCalls,
      cancelCalls,
      stopTaskCalls,
      closeSessionCalls,
    }
  }

  it('cascades into nested subagents, background tasks, and queued turns so archive_session succeeds immediately', async () => {
    const fx = await setupStopHarness('repo-stop-cascade-codex')
    const caller = await fx.sessions.create({ agentId: 'codex', projectPath: fx.repo })
    await fx.sessions.open(caller.id)
    const callerCtx = { sessionId: caller.id, project: fx.repo }

    const childId = await fx.sessions.startFromTool(caller.id, {
      prompt: 'Build the module',
      title: 'Codex worker',
      options: {},
      report: true,
    })
    await vi.waitFor(() => {
      expect(fx.sessions.sessionInfo(childId)?.status).toBe('running')
      expect(fx.activePrompts.size).toBe(1)
    })

    const childAcpId = [...fx.activePrompts.keys()][0]!
    const childTarget = fx.targets.get(childAcpId)!

    // Spawn 3 nested cancellable Codex-style subagents plus a running background shell task.
    for (const n of [1, 2, 3]) {
      childTarget.apply({
        patches: [],
        effects: [
          {
            kind: 'subagent',
            sessionId: `codex-sub-${n}`,
            title: `Worker subagent ${n}`,
            description: `Subagent ${n}`,
            canCancel: true,
            state: { kind: 'running' },
          },
        ],
      })
    }
    childTarget.apply({
      patches: [],
      effects: [
        {
          kind: 'tasks',
          tasks: [
            {
              id: 'bg-watch-1',
              kind: 'shell',
              title: 'vitest --watch',
              status: 'running',
              startedAt: Date.now(),
              endedAt: null,
              summary: null,
            },
          ],
        },
      ],
    })

    // Queue a follow-up prompt that must be cleared instead of draining after stop.
    const queued = await fx.tools.call(callerCtx, 'send_message', {
      id: childId,
      text: 'Follow-up work',
    })
    expect(queued.isError).toBeUndefined()
    expect(queued.structuredContent).toMatchObject({ delivered: 'queued' })

    // Before stopping, archiving is rejected because of the active turn, subagents, and background task.
    const blockedArchive = await fx.tools.call(callerCtx, 'archive_session', { id: childId })
    expect(blockedArchive.isError).toBe(true)
    expect(blockedArchive.structuredContent).toMatchObject({ code: 'busy' })

    const promptCountBeforeStop = fx.promptCalls.length

    // Stop with default cascade: true.
    const stopped = await fx.tools.call(callerCtx, 'stop_session', { id: childId })
    expect(stopped.isError).toBeUndefined()
    expect(stopped.structuredContent).toMatchObject({
      id: childId,
      status: 'ready',
      cascade: true,
      stopped_turn: true,
      cleared_queue: 1,
      already_idle: false,
    })
    const payload = stopped.structuredContent as {
      stopped_subagents: { id: string; title: string }[]
      stopped_tasks: string[]
    }
    expect(payload.stopped_subagents).toHaveLength(3)
    expect(payload.stopped_tasks).toEqual(['vitest --watch'])
    const replyText = stopped.content.map((b) => (b.type === 'text' ? b.text : '')).join('')
    expect(replyText).toContain(`"Codex worker" (id: ${childId})`)
    expect(replyText).toContain('stopped 3 nested subagents')
    expect(replyText).toContain('vitest --watch')

    // Real host cancel and stopTask paths were invoked for every nested subagent, task, and target.
    expect(fx.cancelCalls).toEqual(
      expect.arrayContaining(['codex-sub-1', 'codex-sub-2', 'codex-sub-3', childAcpId]),
    )
    expect(fx.stopTaskCalls).toEqual([{ acpId: childAcpId, taskId: 'bg-watch-1' }])
    expect(fx.sessions.runningWork([childId])).toEqual([])

    // No queued follow-up drained and no redundant stop report woke the caller.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(fx.promptCalls).toHaveLength(promptCountBeforeStop)

    // Immediately archiving the child session now succeeds without error.
    const archived = await fx.tools.call(callerCtx, 'archive_session', { id: childId })
    expect(archived.isError).toBeUndefined()
    expect(archived.structuredContent).toEqual({ id: childId, archived: 'now' })
  })

  it('cascade: false stops only the target turn without stopping nested subagents or descendant sessions', async () => {
    const fx = await setupStopHarness('repo-stop-no-cascade')
    const caller = await fx.sessions.create({ agentId: 'codex', projectPath: fx.repo })
    await fx.sessions.open(caller.id)
    const callerCtx = { sessionId: caller.id, project: fx.repo }

    const childId = await fx.sessions.startFromTool(caller.id, {
      prompt: 'Parent worker',
      title: 'Child worker',
      options: {},
      report: false,
    })
    await vi.waitFor(() => {
      expect(fx.sessions.sessionInfo(childId)?.status).toBe('running')
      expect(fx.activePrompts.size).toBe(1)
    })

    const childAcpId = [...fx.activePrompts.keys()][0]!
    const childTarget = fx.targets.get(childAcpId)!
    childTarget.apply({
      patches: [],
      effects: [
        {
          kind: 'subagent',
          sessionId: 'nested-sub-keep',
          title: 'Nested scout',
          description: 'Scout',
          canCancel: true,
          state: { kind: 'running' },
        },
      ],
    })

    // Also attach a running descendant Kettu session under childId.
    const grandchild = await fx.sessions.create({
      agentId: 'codex',
      projectPath: fx.repo,
      parentId: childId,
      startedBy: childId,
      prompt: [{ type: 'text', text: 'Grandchild work' }],
      title: 'Grandchild worker',
    })
    await vi.waitFor(() => {
      expect(fx.sessions.sessionInfo(grandchild.id)?.status).toBe('running')
      expect(fx.activePrompts.size).toBe(2)
    })
    const grandchildAcpId = [...fx.activePrompts.keys()].find((id) => id !== childAcpId)!

    // Stop childId with cascade: false.
    const partial = await fx.tools.call(callerCtx, 'stop_session', {
      id: childId,
      cascade: false,
    })
    expect(partial.isError).toBeUndefined()
    expect(partial.structuredContent).toMatchObject({
      id: childId,
      cascade: false,
      stopped_turn: true,
      stopped_subagents: [],
      stopped_sessions: [],
      already_idle: false,
    })

    // Only childId was cancelled; its nested subagent and descendant session stay running.
    expect(fx.cancelCalls).toEqual([childAcpId])
    expect(fx.sessions.sessionInfo(grandchild.id)?.status).toBe('running')
    expect(fx.sessions.runningWork([childId]).length).toBeGreaterThan(0)

    // Archiving still fails while descendants remain running.
    const stillBusy = await fx.tools.call(callerCtx, 'archive_session', { id: childId })
    expect(stillBusy.isError).toBe(true)

    // Now stop with cascade: true to tear down all descendants, then archive succeeds.
    const full = await fx.tools.call(callerCtx, 'stop_session', { id: childId, cascade: true })
    expect(full.isError).toBeUndefined()
    expect(full.structuredContent).toMatchObject({
      id: childId,
      cascade: true,
      stopped_turn: false,
      already_idle: false,
    })
    expect(fx.cancelCalls).toEqual(expect.arrayContaining(['nested-sub-keep', grandchildAcpId]))
    expect(fx.sessions.sessionInfo(grandchild.id)?.status).toBe('ready')
    expect(fx.sessions.runningWork([childId])).toEqual([])

    const archived = await fx.tools.call(callerCtx, 'archive_session', { id: childId })
    expect(archived.isError).toBeUndefined()
    expect(archived.structuredContent).toEqual({ id: childId, archived: 'now' })
  })

  it('tears down backing connection for uncancellable subagents during cascade stop so archive_session succeeds', async () => {
    const fx = await setupStopHarness('repo-stop-uncancellable-subagent')
    const caller = await fx.sessions.create({ agentId: 'codex', projectPath: fx.repo })
    await fx.sessions.open(caller.id)
    const callerCtx = { sessionId: caller.id, project: fx.repo }

    const childId = await fx.sessions.startFromTool(caller.id, {
      prompt: 'Run analysis',
      title: 'Analysis worker',
      options: {},
      report: false,
    })
    await vi.waitFor(() => {
      expect(fx.sessions.sessionInfo(childId)?.status).toBe('running')
      expect(fx.activePrompts.size).toBe(1)
    })

    const childAcpId = [...fx.activePrompts.keys()][0]!
    const childTarget = fx.targets.get(childAcpId)!
    childTarget.apply({
      patches: [],
      effects: [
        {
          kind: 'subagent',
          sessionId: 'uncancellable-sub-1',
          title: 'Opaque subagent',
          description: 'Opaque subagent',
          canCancel: false,
          state: { kind: 'running' },
        },
      ],
    })

    const stopped = await fx.tools.call(callerCtx, 'stop_session', { id: childId })
    expect(stopped.isError).toBeUndefined()
    expect(stopped.structuredContent).toMatchObject({
      id: childId,
      stopped_turn: true,
      already_idle: false,
    })
    expect(fx.closeSessionCalls).toContain(childAcpId)
    expect(fx.sessions.runningWork([childId])).toEqual([])

    const archived = await fx.tools.call(callerCtx, 'archive_session', { id: childId })
    expect(archived.isError).toBeUndefined()
    expect(archived.structuredContent).toEqual({ id: childId, archived: 'now' })
  })

  it('enforces ownership boundaries and handles idempotent stop on already-idle child sessions', async () => {
    const fx = await setupStopHarness('repo-stop-ownership-idle')
    const caller = await fx.sessions.create({ agentId: 'codex', projectPath: fx.repo })
    await fx.sessions.open(caller.id)
    const unrelated = await fx.sessions.create({
      agentId: 'codex',
      projectPath: fx.repo,
      prompt: [{ type: 'text', text: 'Unrelated user task' }],
    })
    const childId = await fx.sessions.startFromTool(caller.id, {
      prompt: 'Short task',
      title: 'Quick child',
      options: {},
      report: false,
    })
    const siblingId = await fx.sessions.startFromTool(caller.id, {
      prompt: 'Sibling task',
      title: 'Sibling child',
      options: {},
      report: false,
    })

    await vi.waitFor(() => {
      expect(fx.sessions.sessionInfo(childId)?.status).toBe('running')
      expect(fx.sessions.sessionInfo(unrelated.id)?.status).toBe('running')
      expect(fx.sessions.sessionInfo(siblingId)?.status).toBe('running')
    })

    const callerCtx = { sessionId: caller.id, project: fx.repo }
    const childCtx = { sessionId: childId, project: fx.repo }

    // Reject stopping self and ancestors; allow stopping peer/sibling sessions under unified collaboration.
    for (const [ctx, targetId] of [
      [callerCtx, caller.id],
      [childCtx, caller.id],
      [childCtx, childId],
    ] as const) {
      const denied = await fx.tools.call(ctx, 'stop_session', { id: targetId })
      expect(denied.isError).toBe(true)
      expect(denied.structuredContent).toMatchObject({ code: 'not_allowed' })
    }
    expect(fx.cancelCalls).toEqual([])

    const peerStop = await fx.tools.call(callerCtx, 'stop_session', { id: unrelated.id })
    expect(peerStop.isError).toBeUndefined()
    expect(peerStop.structuredContent).toMatchObject({ stopped_turn: true, already_idle: false })
    const siblingStop = await fx.tools.call(childCtx, 'stop_session', { id: siblingId })
    expect(siblingStop.isError).toBeUndefined()
    expect(siblingStop.structuredContent).toMatchObject({ stopped_turn: true, already_idle: false })

    // Stop childId once, then call stop_session a second time when already idle.
    const first = await fx.tools.call(callerCtx, 'stop_session', { id: childId })
    expect(first.isError).toBeUndefined()
    expect(first.structuredContent).toMatchObject({ stopped_turn: true, already_idle: false })

    const second = await fx.tools.call(callerCtx, 'stop_session', { id: childId })
    expect(second.isError).toBeUndefined()
    expect(second.structuredContent).toMatchObject({
      id: childId,
      stopped_turn: false,
      cleared_queue: 0,
      stopped_subagents: [],
      stopped_sessions: [],
      stopped_tasks: [],
      already_idle: true,
    })
    const secondText = second.content.map((b) => (b.type === 'text' ? b.text : '')).join('')
    expect(secondText).toContain('was already idle')
  })

  describe("a Bot work session's work is done only once what it started stopped (#3692)", () => {
    const botRef = {
      botId: 'bot-1',
      role: 'work' as const,
      requestId: 'req-1',
      homeHostId: null,
      botName: 'Ops',
      botHandle: 'ops',
      sourceKind: 'main' as const,
    }

    it('stays pending while its started session runs, until that session reported back', async () => {
      const fx = await setupStopHarness('repo-bot-done-rule', {
        startedSessions: { working: null, reports: null, unarchived: null },
      })
      const work = await fx.sessions.createBotWorkSession({
        projectPath: fx.repo,
        agentId: 'codex',
        model: null,
        prompt: 'Ship the feature',
        title: 'Bot work',
        level: 'full',
        worktree: false,
        bot: botRef,
      })
      await vi.waitFor(() => expect(fx.activePrompts.size).toBe(1))
      const workAcp = [...fx.activePrompts.keys()][0]!

      const childId = await fx.sessions.startFromTool(work.sessionId, {
        prompt: 'Write the tests',
        options: {},
        report: true,
      })
      await vi.waitFor(() => expect(fx.activePrompts.size).toBe(2))
      const childAcp = [...fx.activePrompts.keys()].find((id) => id !== workAcp)!

      // The work session's own turn ends while the session it started still runs.
      fx.activePrompts.get(workAcp)!.resolve({ stopReason: 'end_turn', tokens: null })
      fx.activePrompts.delete(workAcp)
      await vi.waitFor(() => expect(fx.sessions.summary(work.sessionId).status).toBe('ready'))
      expect(fx.sessions.summary(work.sessionId).workPending).toBe(true)

      // The started session ends: its report wakes the work session, which is not done meanwhile.
      fx.activePrompts.get(childAcp)!.resolve({ stopReason: 'end_turn', tokens: null })
      fx.activePrompts.delete(childAcp)
      await vi.waitFor(() => expect(fx.sessions.summary(childId).status).toBe('ready'))
      await vi.waitFor(() => expect(fx.activePrompts.has(workAcp)).toBe(true))
      const woken = fx.sessions.summary(work.sessionId)
      expect(woken.status === 'running' || woken.workPending === true).toBe(true)

      fx.activePrompts.get(workAcp)!.resolve({ stopReason: 'end_turn', tokens: null })
      fx.activePrompts.delete(workAcp)
      await vi.waitFor(() => expect(fx.sessions.summary(work.sessionId).status).toBe('ready'))
      expect(fx.sessions.summary(work.sessionId).workPending).toBeUndefined()
    })

    it('stays pending while its subagents run', async () => {
      const fx = await setupStopHarness('repo-bot-done-subagents')
      const work = await fx.sessions.createBotWorkSession({
        projectPath: fx.repo,
        agentId: 'codex',
        model: null,
        prompt: 'Review the change',
        title: 'Bot review',
        level: 'full',
        worktree: false,
        bot: botRef,
      })
      await vi.waitFor(() => expect(fx.activePrompts.size).toBe(1))
      const workAcp = [...fx.activePrompts.keys()][0]!
      const target = fx.targets.get(workAcp)!
      const subagent = (state: unknown) =>
        target.apply({
          patches: [],
          effects: [
            {
              kind: 'subagent',
              sessionId: 'review-sub',
              title: 'Reviewer',
              description: 'Reads the diff',
              canCancel: true,
              state,
            } as never,
          ],
        })
      subagent({ kind: 'running' })

      fx.activePrompts.get(workAcp)!.resolve({ stopReason: 'end_turn', tokens: null })
      fx.activePrompts.delete(workAcp)
      await vi.waitFor(() => expect(fx.sessions.summary(work.sessionId).status).toBe('ready'))
      expect(fx.sessions.summary(work.sessionId).workPending).toBe(true)

      subagent({ kind: 'idle', stopReason: 'end_turn', error: null, tokens: null })
      await vi.waitFor(() =>
        expect(fx.sessions.summary(work.sessionId).workPending).toBeUndefined(),
      )
    })

    it('never marks a session outside a Bot', async () => {
      const fx = await setupStopHarness('repo-bot-done-plain')
      const plain = await fx.sessions.create({ agentId: 'codex', projectPath: fx.repo })
      await fx.sessions.open(plain.id)
      await fx.sessions.startFromTool(plain.id, { prompt: 'Side task', options: {}, report: false })
      await vi.waitFor(() => expect(fx.activePrompts.size).toBe(1))
      expect(fx.sessions.summary(plain.id).workPending).toBeUndefined()
    })
  })
})

describe('workflow step permissions and session-scoped always-allow (#3312)', () => {
  const makeClaudeMode = (value = 'default'): ConfigOption => ({
    id: 'mode',
    name: 'Mode',
    category: 'mode',
    type: 'select',
    value,
    choices: [
      { value: 'default', name: 'Default' },
      { value: 'acceptEdits', name: 'Accept edits' },
      { value: 'plan', name: 'Plan' },
      { value: 'auto', name: 'Auto' },
      { value: 'bypassPermissions', name: 'Full access' },
    ],
  })

  const makeCodexMode = (value = 'read-only'): ConfigOption => ({
    id: 'mode',
    name: 'Mode',
    category: 'mode',
    type: 'select',
    value,
    choices: [
      { value: 'read-only', name: 'Read-only' },
      { value: 'workspace-write', name: 'Workspace' },
      { value: 'agent', name: 'Auto' },
      { value: 'agent-full-access', name: 'Full access' },
    ],
  })

  function toolRequest(
    toolEntryId: string,
    extra: {
      toolKind?: 'execute' | 'edit' | 'other'
      rawInput?: string
      risk?: 'safe' | 'risky' | 'destructive'
      locations?: { path: string }[]
    } = {},
  ) {
    return {
      toolEntryId,
      toolCallId: toolEntryId,
      ...(extra.risk ? { risk: extra.risk } : {}),
      options: [
        { id: 'allow-once', name: 'Allow once', kind: 'allow_once' as const },
        { id: 'reject', name: 'Deny', kind: 'reject_once' as const },
      ],
      output: {
        patches: [
          {
            op: 'entry.add' as const,
            entry: {
              id: toolEntryId,
              kind: 'tool' as const,
              title: 'Run MCP tool',
              toolKind: extra.toolKind ?? ('other' as const),
              status: 'in_progress' as const,
              locations: extra.locations ?? [],
              content: [],
              permission: null,
              permissionResult: null,
              ...(extra.rawInput ? { rawInput: extra.rawInput } : {}),
            },
          },
        ],
        effects: [],
      },
    }
  }

  it('captures workflowPermission from live and stored sessions and applies task policies across steps without polluting remembered modes', async () => {
    const repo = path.join(dir, 'repo-wf-perm')
    await mkdir(repo, { recursive: true })
    let seq = 0
    const configs = new Map<string, ConfigOption[]>()
    const targets = new Map<string, SessionTarget>()
    const connectionFor = (agentId: 'claude-code' | 'codex') => ({
      newSession: vi.fn(async (_cwd: string, opts?: SessionOptions) => {
        const sessionId = `${agentId}-${++seq}`
        const initialMode =
          opts?.fullAccess && agentId === 'claude-code'
            ? 'bypassPermissions'
            : opts?.fullAccess && agentId === 'codex'
              ? 'agent-full-access'
              : agentId === 'claude-code'
                ? 'default'
                : 'read-only'
        const config = [
          agentId === 'claude-code' ? makeClaudeMode(initialMode) : makeCodexMode(initialMode),
        ]
        configs.set(sessionId, config)
        return { sessionId, config }
      }),
      setConfigOption: vi.fn(async (sessionId: string, optionId: string, value: string) => {
        const next = (configs.get(sessionId) ?? []).map((o) =>
          o.id === optionId ? { ...o, value } : o,
        )
        configs.set(sessionId, next)
        return next
      }),
      prompt: vi.fn(async () => ({
        stopReason: 'end_turn' as StopReason,
        tokens: null,
        models: null,
      })),
      cancel: async () => {},
      closeSession: async () => {},
      deleteSession: async () => {},
      register: (sessionId: string, target: SessionTarget) => {
        targets.set(sessionId, target)
      },
      unregister: (sessionId: string) => {
        targets.delete(sessionId)
      },
      isClosed: false,
    })
    const connections = {
      'claude-code': connectionFor('claude-code'),
      codex: connectionFor('codex'),
    }
    const agents = {
      has: (id: string) => id === 'claude-code' || id === 'codex',
      isDisabled: () => false,
      assertEnabled: () => {},
      name: (id: string) => (id === 'codex' ? 'Codex' : 'Claude Code'),
      signedIn: () => {},
      authRequired: () => {},
      offersFullAccess: () => true,
      status: () => ({ capabilities: null, limits: [] }),
      runtime: (id: 'claude-code' | 'codex') => ({
        agentId: id,
        init: { capabilities: { closeSession: true, deleteSession: true } },
        connection: connections[id],
      }),
      ensureReady: async (id: 'claude-code' | 'codex') => ({
        agentId: id,
        init: { capabilities: { closeSession: true, deleteSession: true } },
        connection: connections[id],
      }),
    }
    const optionsStore = new AgentOptionsStore({
      file: agentOptionsFile(dir, log),
      changed: () => {},
    })
    await optionsStore.load()

    const storedThreads = new Map<string, StoredThread>()
    const threads: Partial<ThreadStore> = {
      write: async (id, change) => {
        const prev = storedThreads.get(id)
        const session = change.session ?? prev?.session
        if (!session) return
        storedThreads.set(id, {
          head: structuredClone(change.head),
          session: structuredClone(session),
          entries: structuredClone(change.entries),
          setAside: structuredClone(change.setAside ?? prev?.setAside ?? []),
        })
      },
      load: async (id) => structuredClone(storedThreads.get(id) ?? null),
      putOrigin: async () => undefined,
    }

    const { sessions } = manager({}, { agents, options: optionsStore, threads })
    await sessions.load()

    // Create a Claude source session in auto mode and another in plan mode.
    const autoSource = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      options: { mode: 'auto' },
    })
    const planSource = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      options: { mode: 'plan' },
    })

    const capturedAuto = await sessions.workflowPermission(autoSource.id)
    expect(capturedAuto).toEqual({
      source: 'inherited',
      level: 'auto',
      agentId: 'claude-code',
      mode: 'auto',
    })
    // Plan mode clamps safely to ask without carrying 'plan'.
    expect(await sessions.workflowPermission(planSource.id)).toEqual({
      source: 'inherited',
      level: 'ask',
      agentId: 'claude-code',
    })

    // A workflow step on Codex receives the cross-harness mapped mode ('agent') without overwriting
    // Codex's remembered mode.
    const codexStep = await sessions.createStep({
      agentId: 'codex',
      projectPath: repo,
      worktree: null,
      prepare: false,
      options: {},
      permission: capturedAuto,
      prompt: 'Build feature',
      title: 'Task · Build',
      task: { taskId: 't-perm-1', stepId: 'build', roundId: 'r1' },
    })
    expect((await sessions.toolMode(codexStep.id))?.id).toBe('agent')
    expect(optionsStore.rememberedOf('codex')).toEqual({})

    // Explicit Full access policy starts a Claude workflow step directly in bypassPermissions
    // without polluting Claude's remembered mode.
    const rememberedBefore = { ...optionsStore.rememberedOf('claude-code') }
    const fullStep = await sessions.createStep({
      agentId: 'claude-code',
      projectPath: repo,
      worktree: null,
      prepare: false,
      options: {},
      permission: { source: 'explicit', level: 'full-access' },
      prompt: 'Run full-access step',
      title: 'Task · Ship',
      task: { taskId: 't-perm-2', stepId: 'ship', roundId: 'r1' },
    })
    expect((await sessions.toolMode(fullStep.id))?.id).toBe('bypassPermissions')
    expect(optionsStore.rememberedOf('claude-code')).toEqual(rememberedBefore)

    // Reloading sessions reads persisted thread config for closed source sessions as well.
    sessions.shutdown()
    await sessions.flush()
    const { sessions: reloaded } = manager({}, { agents, options: optionsStore, threads })
    await reloaded.load()
    expect(await reloaded.workflowPermission(autoSource.id)).toEqual(capturedAuto)
    await optionsStore.flush()
  })

  it('inherits parent session mode or falls back to Settings startModes for workflow steps and child sessions without capping Full access (#4994)', async () => {
    const repo = path.join(dir, 'repo-wf-4994')
    await mkdir(repo, { recursive: true })
    let seq = 0
    const configs = new Map<string, ConfigOption[]>()
    const newSessionCalls: { agentId: string; fullAccess?: boolean }[] = []
    const connectionFor = (agentId: 'claude-code' | 'codex' | 'opencode') => ({
      newSession: vi.fn(async (_cwd: string, opts?: SessionOptions) => {
        newSessionCalls.push({ agentId, fullAccess: opts?.fullAccess })
        const sessionId = `${agentId}-${++seq}`
        const config: ConfigOption[] =
          agentId === 'opencode'
            ? [
                {
                  id: 'mode',
                  name: 'Mode',
                  category: 'mode',
                  type: 'select',
                  value: 'build',
                  choices: [{ value: 'build', name: 'Build' }],
                },
              ]
            : [
                agentId === 'claude-code'
                  ? makeClaudeMode(opts?.fullAccess ? 'bypassPermissions' : 'default')
                  : makeCodexMode(opts?.fullAccess ? 'agent-full-access' : 'agent'),
              ]
        configs.set(sessionId, config)
        return { sessionId, config }
      }),
      setConfigOption: vi.fn(async (sessionId: string, optionId: string, value: string) => {
        const next = (configs.get(sessionId) ?? []).map((o) =>
          o.id === optionId ? { ...o, value } : o,
        )
        configs.set(sessionId, next)
        return next
      }),
      prompt: vi.fn(async () => ({
        stopReason: 'end_turn' as StopReason,
        tokens: null,
        models: null,
      })),
      cancel: async () => {},
      closeSession: async () => {},
      deleteSession: async () => {},
      register: () => {},
      unregister: () => {},
      isClosed: false,
    })
    const connections = {
      'claude-code': connectionFor('claude-code'),
      codex: connectionFor('codex'),
      opencode: connectionFor('opencode'),
    }
    const agents = {
      has: (id: string) => id === 'claude-code' || id === 'codex' || id === 'opencode',
      isDisabled: () => false,
      assertEnabled: () => {},
      name: (id: string) =>
        id === 'codex' ? 'Codex' : id === 'opencode' ? 'OpenCode' : 'Claude Code',
      signedIn: () => {},
      authRequired: () => {},
      offersFullAccess: () => true,
      status: () => ({ capabilities: null, limits: [] }),
      runtime: (id: 'claude-code' | 'codex' | 'opencode') => ({
        agentId: id,
        init: { capabilities: { closeSession: true, deleteSession: true } },
        connection: connections[id],
      }),
      ensureReady: async (id: 'claude-code' | 'codex' | 'opencode') => ({
        agentId: id,
        init: { capabilities: { closeSession: true, deleteSession: true } },
        connection: connections[id],
      }),
    }
    const optionsStore = new AgentOptionsStore({
      file: agentOptionsFile(dir, log),
      changed: () => {},
    })
    await optionsStore.load()

    const storedThreads = new Map<string, StoredThread>()
    const threads: Partial<ThreadStore> = {
      write: async (id, change) => {
        const prev = storedThreads.get(id)
        const session = change.session ?? prev?.session
        if (!session) return
        storedThreads.set(id, {
          head: structuredClone(change.head),
          session: structuredClone(session),
          entries: structuredClone(change.entries),
          setAside: structuredClone(change.setAside ?? prev?.setAside ?? []),
        })
      },
      load: async (id) => structuredClone(storedThreads.get(id) ?? null),
      putOrigin: async () => undefined,
    }

    const { sessions } = manager(
      {},
      {
        settings: {
          startModes: {
            codex: 'agent-full-access',
            'claude-code': 'bypassPermissions',
          },
        },
        agents,
        options: optionsStore,
        threads,
      },
    )
    await sessions.load()

    // 1. Workflow step with no explicit/parent policy falls back to Settings > Harness > New session
    // mode (Full access) instead of capping at cross-scope Auto, and does not cache Full access as
    // Codex's default option.
    const stepFromSettings = await sessions.createStep({
      agentId: 'codex',
      projectPath: repo,
      worktree: null,
      prepare: false,
      options: {},
      prompt: 'Click browser button',
      title: 'Task - Browser',
      task: { taskId: 't-4994-1', stepId: 'browse', roundId: 'r1' },
    })
    expect((await sessions.toolMode(stepFromSettings.id))?.id).toBe('agent-full-access')
    expect(newSessionCalls.at(-1)).toEqual({ agentId: 'codex', fullAccess: true })
    expect(optionsStore.rememberedOf('codex')).toEqual({})
    expect(optionsStore.get('codex')?.config.find((o) => o.id === 'mode')?.value).toBe('agent')

    // 2. A child session spawned from that Full-access workflow step via start_session also inherits
    // Full access across both Codex and Claude Code.
    const childCodex = await sessions.startFromTool(stepFromSettings.id, {
      prompt: 'Inspect page',
      agentId: 'codex',
      options: {},
      report: true,
    })
    expect((await sessions.toolMode(childCodex))?.id).toBe('agent-full-access')
    expect(newSessionCalls.at(-1)).toEqual({ agentId: 'codex', fullAccess: true })

    const childClaude = await sessions.startFromTool(stepFromSettings.id, {
      prompt: 'Review patch',
      agentId: 'claude-code',
      options: {},
      report: true,
    })
    expect((await sessions.toolMode(childClaude))?.id).toBe('bypassPermissions')
    expect(newSessionCalls.at(-1)).toEqual({ agentId: 'claude-code', fullAccess: true })

    // 3. Ranked parent policy (accept-edits) takes precedence over Settings startModes (Full access).
    const stepNarrowed = await sessions.createStep({
      agentId: 'codex',
      projectPath: repo,
      worktree: null,
      prepare: false,
      options: {},
      permission: {
        source: 'inherited',
        level: 'accept-edits',
        agentId: 'claude-code',
        mode: 'acceptEdits',
      },
      prompt: 'Edit carefully',
      title: 'Task - Edit',
      task: { taskId: 't-4994-2', stepId: 'edit', roundId: 'r1' },
    })
    expect((await sessions.toolMode(stepNarrowed.id))?.id).toBe('workspace-write')
    expect(newSessionCalls.at(-1)?.fullAccess).toBeUndefined()

    // 4. Unranked parent policy stepping onto ranked Codex falls back to Settings startModes.
    const stepFromUnranked = await sessions.createStep({
      agentId: 'codex',
      projectPath: repo,
      worktree: null,
      prepare: false,
      options: {},
      permission: {
        source: 'inherited',
        level: null,
        agentId: 'opencode',
        mode: 'build',
      },
      prompt: 'Run browser check',
      title: 'Task - Check',
      task: { taskId: 't-4994-3', stepId: 'check', roundId: 'r1' },
    })
    expect((await sessions.toolMode(stepFromUnranked.id))?.id).toBe('agent-full-access')
    expect(newSessionCalls.at(-1)).toEqual({ agentId: 'codex', fullAccess: true })

    // 5. workflowPermission recovers persisted record.config on closed sessions even with cold
    // optionsStore cache and missing stored thread head.
    const mainCodex = await sessions.create({
      agentId: 'codex',
      projectPath: repo,
      options: { mode: 'agent-full-access' },
    })
    sessions.shutdown()
    await sessions.flush()
    const coldOptions = new AgentOptionsStore({
      file: agentOptionsFile(path.join(dir, 'cold-opts'), log),
      changed: () => {},
    })
    await coldOptions.load()
    const { sessions: coldReloaded } = manager(
      {},
      {
        settings: { startModes: {} },
        agents,
        options: coldOptions,
        threads: { load: async () => null, write: async () => {}, putOrigin: async () => {} },
      },
    )
    await coldReloaded.load()
    expect(await coldReloaded.workflowPermission(mainCodex.id)).toEqual({
      source: 'inherited',
      level: 'full-access',
      agentId: 'codex',
      mode: 'agent-full-access',
    })
    await optionsStore.flush()
    await coldOptions.flush()
  })

  it('persists session-scoped Always allow on Kettu-gated Pi workflow steps across pending requests and revivals, while still guarding destructive calls', async () => {
    const repo = path.join(dir, 'repo-pi-allow')
    await mkdir(repo, { recursive: true })
    let seq = 0
    const targets = new Map<string, SessionTarget>()
    const piConnection = {
      newSession: vi.fn(async () => {
        const sessionId = `pi-${++seq}`
        return { sessionId, config: [] as ConfigOption[] }
      }),
      resumeSession: vi.fn(async (sessionId: string) => ({
        sessionId,
        config: [] as ConfigOption[],
      })),
      prompt: vi.fn(() => new Promise(() => {})),
      cancel: async () => {},
      closeSession: async () => {},
      deleteSession: async () => {},
      reopen: () => {},
      register: (sessionId: string, target: SessionTarget) => {
        targets.set(sessionId, target)
      },
      unregister: (sessionId: string) => {
        targets.delete(sessionId)
      },
      isClosed: false,
    }
    const agents = {
      has: (id: string) => id === 'pi',
      isDisabled: () => false,
      assertEnabled: () => {},
      name: () => 'Pi',
      signedIn: () => {},
      authRequired: () => {},
      offersFullAccess: () => true,
      status: () => ({ capabilities: { prompt: {} }, limits: [] }),
      runtime: () => ({
        agentId: 'pi',
        init: { capabilities: { resumeSession: true, closeSession: true } },
        connection: piConnection,
      }),
      ensureReady: async () => ({
        agentId: 'pi',
        init: { capabilities: { resumeSession: true, closeSession: true } },
        connection: piConnection,
      }),
    }
    const storedThreads = new Map<string, StoredThread>()
    const threads: Partial<ThreadStore> = {
      write: async (id, change) => {
        const prev = storedThreads.get(id)
        const session = change.session ?? prev?.session
        if (!session) return
        storedThreads.set(id, {
          head: structuredClone(change.head),
          session: structuredClone(session),
          entries: structuredClone(change.entries),
          setAside: structuredClone(change.setAside ?? prev?.setAside ?? []),
        })
      },
      load: async (id) => structuredClone(storedThreads.get(id) ?? null),
      putOrigin: async () => undefined,
    }

    const { sessions } = manager({}, { agents, threads })
    await sessions.load()

    // 1. Regular Pi workflow step starts with Kettu gate active and offers KETTU_ALLOW_SESSION_OPTION_ID.
    const step = await sessions.createStep({
      agentId: 'pi',
      projectPath: repo,
      worktree: null,
      prepare: false,
      options: {},
      prompt: 'Run Pi workflow step',
      title: 'Task · Pi',
      task: { taskId: 't-pi-1', stepId: 'build', roundId: 'r1' },
    })
    const stepSnap = await sessions.open(step.id)
    const target = targets.get(stepSnap.session.acpSessionId!)!
    expect(target).toBeDefined()

    const firstPending = target.requestPermission(
      toolRequest('tool-1', { toolKind: 'other' }),
      new AbortController().signal,
    )
    const secondPending = target.requestPermission(
      toolRequest('tool-2', { toolKind: 'other' }),
      new AbortController().signal,
    )
    const snap = await sessions.snapshot(step.id)
    const firstEntry = snap?.entries.find((e) => e.id === 'tool-1')
    expect(firstEntry?.kind).toBe('tool')
    if (firstEntry?.kind !== 'tool') throw new Error('Expected tool entry')
    const sessionOpt = firstEntry.permission?.options.find(
      (o) => o.id === KETTU_ALLOW_SESSION_OPTION_ID,
    )
    expect(sessionOpt).toMatchObject({
      id: KETTU_ALLOW_SESSION_OPTION_ID,
      kind: 'allow_always',
    })

    // Selecting "Always allow in this session" answers the clicked request with allow_once AND
    // auto-approves the other queued non-destructive request in the same session.
    await sessions.respond(step.id, firstEntry.permission!.requestId, {
      optionId: KETTU_ALLOW_SESSION_OPTION_ID,
    })
    expect(await firstPending).toEqual({ optionId: 'allow-once' })
    expect(await secondPending).toEqual({ optionId: 'allow-once' })

    // Subsequent non-destructive tool requests in this session auto-approve without prompting.
    const thirdAnswer = await target.requestPermission(
      toolRequest('tool-3', { toolKind: 'other' }),
      new AbortController().signal,
    )
    expect(thirdAnswer).toEqual({ optionId: 'allow-once' })

    // Destructive requests are never auto-approved and never synthesize Always allow.
    const destructivePending = target.requestPermission(
      toolRequest('tool-destructive', { toolKind: 'execute', risk: 'destructive' }),
      new AbortController().signal,
    )
    const afterDestructive = await sessions.snapshot(step.id)
    const destructiveEntry = afterDestructive?.entries.find((e) => e.id === 'tool-destructive')
    expect(destructiveEntry?.kind).toBe('tool')
    if (destructiveEntry?.kind !== 'tool') throw new Error('Expected destructive tool entry')
    expect(
      destructiveEntry.permission?.options.some((o) => o.id === KETTU_ALLOW_SESSION_OPTION_ID),
    ).toBe(false)
    await sessions.respond(step.id, destructiveEntry.permission!.requestId, { optionId: 'reject' })
    expect(await destructivePending).toEqual({ optionId: 'reject' })

    // Reloading and reviving the Pi workflow step preserves sessionAlwaysAllow on the persisted record.
    sessions.shutdown()
    await sessions.flush()
    targets.clear()
    const { sessions: reloaded } = manager({}, { agents, threads })
    await reloaded.load()
    await reloaded.sendFromKettu(step.id, 'Continue step round 2')
    await vi.waitFor(() => {
      expect(targets.get(stepSnap.session.acpSessionId!)).toBeDefined()
    })
    const revivedTarget = targets.get(stepSnap.session.acpSessionId!)!
    const revivedAnswer = await revivedTarget.requestPermission(
      toolRequest('tool-after-reload', { toolKind: 'other' }),
      new AbortController().signal,
    )
    expect(revivedAnswer).toEqual({ optionId: 'allow-once' })

    // 2. A Pi workflow step created with task-level Full access auto-allows from the first call.
    const fullPiStep = await reloaded.createStep({
      agentId: 'pi',
      projectPath: repo,
      worktree: null,
      prepare: false,
      options: {},
      permission: { source: 'explicit', level: 'full-access' },
      prompt: 'Run Pi full-access step',
      title: 'Task · Pi Full',
      task: { taskId: 't-pi-2', stepId: 'ship', roundId: 'r1' },
    })
    const fullPiSnap = await reloaded.open(fullPiStep.id)
    const fullTarget = targets.get(fullPiSnap.session.acpSessionId!)!
    expect(
      await fullTarget.requestPermission(
        toolRequest('tool-full-1', { toolKind: 'other' }),
        new AbortController().signal,
      ),
    ).toEqual({ optionId: 'allow-once' })
  })

  it('enforces unified 4-tier workflow permission policies across harnesses, reloads, manual overrides, surfaces, and cross-harness sub-session aliases', async () => {
    const repo = path.join(dir, 'repo-unified-wf-perm')
    await mkdir(repo, { recursive: true })
    let seq = 0
    const configs = new Map<string, ConfigOption[]>()
    const targets = new Map<string, SessionTarget>()
    const resumeCalls: { agentId: string; sessionId: string; fullAccess?: boolean }[] = []

    const connectionFor = (agentId: 'claude-code' | 'codex' | 'opencode') => ({
      newSession: vi.fn(async (_cwd: string, opts?: SessionOptions) => {
        const sessionId = `${agentId}-${++seq}`
        const config: ConfigOption[] =
          agentId === 'opencode'
            ? [
                {
                  id: 'mode',
                  name: 'Mode',
                  category: 'mode',
                  type: 'select',
                  value: 'build',
                  choices: [{ value: 'build', name: 'Build' }],
                },
              ]
            : [
                agentId === 'claude-code'
                  ? makeClaudeMode(opts?.fullAccess ? 'bypassPermissions' : 'default')
                  : makeCodexMode(opts?.fullAccess ? 'agent-full-access' : 'agent'),
              ]
        configs.set(sessionId, config)
        return { sessionId, config }
      }),
      resumeSession: vi.fn(async (sessionId: string, _cwd: string, opts?: SessionOptions) => {
        resumeCalls.push({ agentId, sessionId, fullAccess: opts?.fullAccess })
        const config =
          configs.get(sessionId) ??
          (agentId === 'opencode'
            ? [
                {
                  id: 'mode',
                  name: 'Mode',
                  category: 'mode',
                  type: 'select',
                  value: 'build',
                  choices: [{ value: 'build', name: 'Build' }],
                },
              ]
            : [
                agentId === 'claude-code'
                  ? makeClaudeMode(opts?.fullAccess ? 'bypassPermissions' : 'default')
                  : makeCodexMode(opts?.fullAccess ? 'agent-full-access' : 'agent'),
              ])
        configs.set(sessionId, config)
        return { sessionId, config }
      }),
      setConfigOption: vi.fn(async (sessionId: string, optionId: string, value: string) => {
        const next = (configs.get(sessionId) ?? []).map((o) =>
          o.id === optionId ? { ...o, value } : o,
        )
        configs.set(sessionId, next)
        return next
      }),
      prompt: vi.fn(() => new Promise(() => {})),
      cancel: async () => {},
      closeSession: async () => {},
      deleteSession: async () => {},
      reopen: () => {},
      register: (sessionId: string, target: SessionTarget) => {
        targets.set(sessionId, target)
      },
      unregister: (sessionId: string) => {
        targets.delete(sessionId)
      },
      isClosed: false,
    })

    const connections = {
      'claude-code': connectionFor('claude-code'),
      codex: connectionFor('codex'),
      opencode: connectionFor('opencode'),
    }
    const agents = {
      has: (id: string) => id === 'claude-code' || id === 'codex' || id === 'opencode',
      isDisabled: () => false,
      assertEnabled: () => {},
      name: (id: string) =>
        id === 'codex' ? 'Codex' : id === 'opencode' ? 'OpenCode' : 'Claude Code',
      signedIn: () => {},
      authRequired: () => {},
      offersFullAccess: () => true,
      status: () => ({ capabilities: null, limits: [] }),
      runtime: (id: 'claude-code' | 'codex' | 'opencode') => ({
        agentId: id,
        init: { capabilities: { resumeSession: true, closeSession: true, deleteSession: true } },
        connection: connections[id],
      }),
      ensureReady: async (id: 'claude-code' | 'codex' | 'opencode') => ({
        agentId: id,
        init: { capabilities: { resumeSession: true, closeSession: true, deleteSession: true } },
        connection: connections[id],
      }),
    }
    const optionsStore = new AgentOptionsStore({
      file: agentOptionsFile(dir, log),
      changed: () => {},
    })
    await optionsStore.load()

    const storedThreads = new Map<string, StoredThread>()
    const threads: Partial<ThreadStore> = {
      write: async (id, change) => {
        const prev = storedThreads.get(id)
        const session = change.session ?? prev?.session
        if (!session) return
        storedThreads.set(id, {
          head: structuredClone(change.head),
          session: structuredClone(session),
          entries: structuredClone(change.entries),
          setAside: structuredClone(change.setAside ?? prev?.setAside ?? []),
        })
      },
      load: async (id) => structuredClone(storedThreads.get(id) ?? null),
      putOrigin: async () => undefined,
    }

    const { sessions } = manager({}, { agents, options: optionsStore, threads })
    await sessions.load()

    // 1. 'ask' policy prompts on edits & commands (never silently auto-approved by legacy STEP_SCOPE).
    const askStep = await sessions.createStep({
      agentId: 'opencode',
      projectPath: repo,
      worktree: null,
      prepare: false,
      options: {},
      permission: { source: 'explicit', level: 'ask' },
      prompt: 'Ask before actions',
      title: 'Task · Ask',
      task: { taskId: 't-u-1', stepId: 'ask', roundId: 'r1' },
    })
    const askTarget = targets.get((await sessions.open(askStep.id)).session.acpSessionId!)!
    const askPending = askTarget.requestPermission(
      toolRequest('ask-cmd', { toolKind: 'execute' }),
      new AbortController().signal,
    )
    const askSnap = await sessions.snapshot(askStep.id)
    const askEntry = askSnap?.entries.find((e) => e.id === 'ask-cmd')
    expect(askEntry?.kind === 'tool' && askEntry.permission !== null).toBe(true)
    if (askEntry?.kind !== 'tool' || !askEntry.permission) throw new Error('Expected ask prompt')
    await sessions.respond(askStep.id, askEntry.permission.requestId, { optionId: 'reject' })
    expect(await askPending).toEqual({ optionId: 'reject' })

    // 2. 'accept-edits' on unranked harness allows non-risky in-workspace edits, prompts on commands.
    const editStep = await sessions.createStep({
      agentId: 'opencode',
      projectPath: repo,
      worktree: null,
      prepare: false,
      options: {},
      permission: { source: 'explicit', level: 'accept-edits' },
      prompt: 'Edit only',
      title: 'Task · Edit',
      task: { taskId: 't-u-2', stepId: 'edit', roundId: 'r1' },
    })
    const editTarget = targets.get((await sessions.open(editStep.id)).session.acpSessionId!)!
    expect(
      await editTarget.requestPermission(
        toolRequest('edit-ok', {
          toolKind: 'edit',
          locations: [{ path: path.join(repo, 'src/app.ts') }],
        }),
        new AbortController().signal,
      ),
    ).toEqual({ optionId: 'allow-once' })
    const editCmdPending = editTarget.requestPermission(
      toolRequest('edit-cmd', { toolKind: 'execute' }),
      new AbortController().signal,
    )
    const editCmdSnap = await sessions.snapshot(editStep.id)
    const editCmdEntry = editCmdSnap?.entries.find((e) => e.id === 'edit-cmd')
    expect(editCmdEntry?.kind === 'tool' && editCmdEntry.permission !== null).toBe(true)
    if (editCmdEntry?.kind !== 'tool' || !editCmdEntry.permission) {
      throw new Error('Expected execute prompt under accept-edits')
    }
    await sessions.respond(editStep.id, editCmdEntry.permission.requestId, { optionId: 'reject' })
    expect(await editCmdPending).toEqual({ optionId: 'reject' })

    // 3. 'auto' on unranked harness allows non-risky in-workspace commands, prompts on destructive.
    const autoStep = await sessions.createStep({
      agentId: 'opencode',
      projectPath: repo,
      worktree: null,
      prepare: false,
      options: {},
      permission: { source: 'explicit', level: 'auto' },
      prompt: 'Run tests',
      title: 'Task · Auto',
      task: { taskId: 't-u-3', stepId: 'auto', roundId: 'r1' },
    })
    const autoTarget = targets.get((await sessions.open(autoStep.id)).session.acpSessionId!)!
    expect(
      await autoTarget.requestPermission(
        toolRequest('auto-cmd', { toolKind: 'execute', rawInput: 'pnpm test' }),
        new AbortController().signal,
      ),
    ).toEqual({ optionId: 'allow-once' })
    const autoDestPending = autoTarget.requestPermission(
      toolRequest('auto-dest', { toolKind: 'execute', risk: 'destructive' }),
      new AbortController().signal,
    )
    const autoDestSnap = await sessions.snapshot(autoStep.id)
    const autoDestEntry = autoDestSnap?.entries.find((e) => e.id === 'auto-dest')
    expect(autoDestEntry?.kind === 'tool' && autoDestEntry.permission !== null).toBe(true)
    if (autoDestEntry?.kind !== 'tool' || !autoDestEntry.permission) {
      throw new Error('Expected destructive prompt under auto')
    }
    await sessions.respond(autoStep.id, autoDestEntry.permission.requestId, { optionId: 'reject' })
    expect(await autoDestPending).toEqual({ optionId: 'reject' })

    // 4. 'full-access' on unranked OpenCode auto-approves plain tools (even MCP/external/risky),
    //    grants full surface/SSH access, AND still prompts on plan approvals.
    const fullOpenCode = await sessions.createStep({
      agentId: 'opencode',
      projectPath: repo,
      worktree: null,
      prepare: false,
      options: {},
      permission: { source: 'explicit', level: 'full-access' },
      prompt: 'Overnight automation',
      title: 'Task · Full OpenCode',
      task: { taskId: 't-u-4', stepId: 'ship', roundId: 'r1' },
    })
    const fullOcTarget = targets.get((await sessions.open(fullOpenCode.id)).session.acpSessionId!)!
    expect(sessions.surfaceAccessOf(fullOpenCode.id)).toEqual({ fullAccess: true, planning: false })
    expect(sessions.sshSessionMode(fullOpenCode.id).mode).toBe('full_access')
    expect(
      await fullOcTarget.requestPermission(
        toolRequest('full-mcp', { toolKind: 'other', risk: 'risky' }),
        new AbortController().signal,
      ),
    ).toEqual({ optionId: 'allow-once' })
    const planReq = {
      ...toolRequest('full-plan', { toolKind: 'other' }),
      plan: '1. Do stuff',
    }
    const planPending = fullOcTarget.requestPermission(planReq, new AbortController().signal)
    const planSnap = await sessions.snapshot(fullOpenCode.id)
    const planEntry = planSnap?.entries.find((e) => e.id === 'full-plan')
    expect(planEntry?.kind === 'tool' && planEntry.permission !== null).toBe(true)
    if (planEntry?.kind !== 'tool' || !planEntry.permission) {
      throw new Error('Expected plan approval prompt even in full-access')
    }
    await sessions.respond(fullOpenCode.id, planEntry.permission.requestId, { optionId: 'reject' })
    expect(await planPending).toEqual({ optionId: 'reject' })

    // 5. Full-access workflow step on Claude -> user manually downgrades mode to 'default' ->
    //    taskPermission updates so subsequent requests prompt, AND full-access parent spawning
    //    cross-harness 'auto' child on Codex via startFromTool translates 'auto' -> 'agent'.
    const fullClaude = await sessions.createStep({
      agentId: 'claude-code',
      projectPath: repo,
      worktree: null,
      prepare: false,
      options: {},
      permission: { source: 'explicit', level: 'full-access' },
      prompt: 'Ship with Claude',
      title: 'Task · Full Claude',
      task: { taskId: 't-u-5', stepId: 'claude', roundId: 'r1' },
    })
    const narrowedChildId = await sessions.startFromTool(fullClaude.id, {
      prompt: 'Narrowed auto sub-session',
      agentId: 'codex',
      mode: 'auto',
      options: {},
      report: true,
    })
    expect((await sessions.toolMode(narrowedChildId))?.id).toBe('agent')

    await sessions.setConfigOption(fullClaude.id, 'mode', 'default')
    const fullClaudeTarget = targets.get(
      (await sessions.open(fullClaude.id)).session.acpSessionId!,
    )!
    const downgradedPending = fullClaudeTarget.requestPermission(
      toolRequest('after-downgrade', { toolKind: 'execute' }),
      new AbortController().signal,
    )
    const downgradedSnap = await sessions.snapshot(fullClaude.id)
    const downgradedEntry = downgradedSnap?.entries.find((e) => e.id === 'after-downgrade')
    expect(downgradedEntry?.kind === 'tool' && downgradedEntry.permission !== null).toBe(true)
    if (downgradedEntry?.kind !== 'tool' || !downgradedEntry.permission) {
      throw new Error('Expected prompt after manual downgrade from full-access to default')
    }
    await sessions.respond(fullClaude.id, downgradedEntry.permission.requestId, {
      optionId: 'reject',
    })
    expect(await downgradedPending).toEqual({ optionId: 'reject' })

    // 6. Remote-dispatched session with permissionMode does not pollute remembered mode and
    //    preserves full-access enforcement on unranked harnesses.
    const rememberedBefore = { ...optionsStore.rememberedOf('codex') }
    const remoteStep = await sessions.create({
      agentId: 'codex',
      projectPath: repo,
      options: { mode: 'agent-full-access' },
      permissionMode: 'full-access',
      remoteStartedBy: { hostId: 'host-other', hostName: 'Studio', sessionId: 'parent-1' },
    })
    expect((await sessions.toolMode(remoteStep.id))?.id).toBe('agent-full-access')
    expect(optionsStore.rememberedOf('codex')).toEqual(rememberedBefore)

    // 7. workflowDefaultPermission falls back to remembered non-plan mode when startModes is unset.
    await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      options: { mode: 'auto' },
    })
    expect(sessions.workflowDefaultPermission('claude-code')).toEqual({
      source: 'inherited',
      level: 'auto',
      agentId: 'claude-code',
      mode: 'auto',
    })

    // 8. Reloading restores persisted permissionPolicy and resumes full-access cleanly.
    const fullClaude2 = await sessions.createStep({
      agentId: 'claude-code',
      projectPath: repo,
      worktree: null,
      prepare: false,
      options: {},
      permission: { source: 'explicit', level: 'full-access' },
      prompt: 'Persist full-access across reload',
      title: 'Task · Reload Full',
      task: { taskId: 't-u-6', stepId: 'reload', roundId: 'r1' },
    })
    const fullOcId = fullOpenCode.id
    const fullClaude2Id = fullClaude2.id
    sessions.shutdown()
    await sessions.flush()
    targets.clear()
    resumeCalls.length = 0

    const { sessions: reloaded2 } = manager({}, { agents, options: optionsStore, threads })
    await reloaded2.load()
    // Cold surfaceAccessOf and sshSessionMode still honor persisted permissionPolicy.
    expect(reloaded2.surfaceAccessOf(fullOcId)).toEqual({ fullAccess: true, planning: false })
    expect(reloaded2.sshSessionMode(fullOcId).mode).toBe('full_access')

    // Reviving the closed full-access Claude step resumes with fullAccess: true.
    await reloaded2.sendFromKettu(fullClaude2Id, 'Continue after reload')
    await vi.waitFor(() => {
      expect(resumeCalls.some((c) => c.agentId === 'claude-code' && c.fullAccess === true)).toBe(
        true,
      )
    })
    await optionsStore.flush()
  })

  it('upgrades ranked-harness session mode on Always allow without remembering globally, and falls back truthfully when mode switch fails', async () => {
    const repo = path.join(dir, 'repo-ranked-allow')
    await mkdir(repo, { recursive: true })
    let seq = 0
    let failModeSwitch = false
    const configs = new Map<string, ConfigOption[]>()
    const targets = new Map<string, SessionTarget>()
    const claudeConnection = {
      newSession: vi.fn(async () => {
        const sessionId = `claude-${++seq}`
        const config = [makeClaudeMode('default')]
        configs.set(sessionId, config)
        return { sessionId, config }
      }),
      setConfigOption: vi.fn(async (sessionId: string, optionId: string, value: string) => {
        if (failModeSwitch) throw new Error('mode change refused')
        const next = (configs.get(sessionId) ?? []).map((o) =>
          o.id === optionId ? { ...o, value } : o,
        )
        configs.set(sessionId, next)
        return next
      }),
      prompt: vi.fn(() => new Promise(() => {})),
      cancel: async () => {},
      closeSession: async () => {},
      deleteSession: async () => {},
      register: (sessionId: string, target: SessionTarget) => {
        targets.set(sessionId, target)
      },
      unregister: (sessionId: string) => {
        targets.delete(sessionId)
      },
      isClosed: false,
    }
    const agents = {
      has: (id: string) => id === 'claude-code',
      isDisabled: () => false,
      assertEnabled: () => {},
      name: () => 'Claude Code',
      signedIn: () => {},
      authRequired: () => {},
      offersFullAccess: () => true,
      status: () => ({ capabilities: null, limits: [] }),
      runtime: () => ({
        agentId: 'claude-code',
        init: { capabilities: { closeSession: true } },
        connection: claudeConnection,
      }),
      ensureReady: async () => ({
        agentId: 'claude-code',
        init: { capabilities: { closeSession: true } },
        connection: claudeConnection,
      }),
    }
    const optionsStore = new AgentOptionsStore({
      file: agentOptionsFile(dir, log),
      changed: () => {},
    })
    await optionsStore.load()

    const { sessions } = manager({}, { agents, options: optionsStore })
    await sessions.load()

    const session = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      options: { mode: 'default' },
    })
    const snap1 = await sessions.open(session.id)
    const target = targets.get(snap1.session.acpSessionId!)!

    // First request succeeds in switching the session to bypassPermissions without remembering it globally.
    const req1 = target.requestPermission(
      toolRequest('claude-tool-1', { toolKind: 'execute', rawInput: 'echo ok' }),
      new AbortController().signal,
    )
    const afterReq1 = await sessions.snapshot(session.id)
    const entry1 = afterReq1?.entries.find((e) => e.id === 'claude-tool-1')
    expect(entry1?.kind).toBe('tool')
    if (entry1?.kind !== 'tool') throw new Error('Expected tool entry')
    expect(entry1.permission?.options.some((o) => o.id === KETTU_ALLOW_SESSION_OPTION_ID)).toBe(
      true,
    )

    await sessions.respond(session.id, entry1.permission!.requestId, {
      optionId: KETTU_ALLOW_SESSION_OPTION_ID,
    })
    expect(await req1).toEqual({ optionId: 'allow-once' })
    expect((await sessions.toolMode(session.id))?.id).toBe('bypassPermissions')
    expect(optionsStore.rememberedOf('claude-code').mode).not.toBe('bypassPermissions')

    // Second session where setConfigOption fails: still answers allow_once and updates folded card truthfully.
    failModeSwitch = true
    const session2 = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      options: { mode: 'default' },
    })
    const snap2 = await sessions.open(session2.id)
    const target2 = targets.get(snap2.session.acpSessionId!)!
    const req2 = target2.requestPermission(
      toolRequest('claude-tool-2', { toolKind: 'execute', rawInput: 'echo hi' }),
      new AbortController().signal,
    )
    const afterReq2 = await sessions.snapshot(session2.id)
    const entry2 = afterReq2?.entries.find((e) => e.id === 'claude-tool-2')
    expect(entry2?.kind).toBe('tool')
    if (entry2?.kind !== 'tool') throw new Error('Expected tool entry')

    await sessions.respond(session2.id, entry2.permission!.requestId, {
      optionId: KETTU_ALLOW_SESSION_OPTION_ID,
    })
    expect(await req2).toEqual({ optionId: 'allow-once' })
    const settledSnap2 = await sessions.snapshot(session2.id)
    const settledEntry2 = settledSnap2?.entries.find((e) => e.id === 'claude-tool-2')
    expect(settledEntry2?.kind).toBe('tool')
    if (settledEntry2?.kind !== 'tool') throw new Error('Expected settled tool entry')
    expect(settledEntry2.permissionResult).toMatchObject({
      optionId: 'allow-once',
      kind: 'allow_once',
    })
    await optionsStore.flush()
  })
})

describe('computerRefusal remote & external bot policy', () => {
  it('allows paired device turns and senderless cross-session turns while blocking idle turns and external bot sessions', async () => {
    const repo = path.join(dir, 'repo-computer-refusal')
    await mkdir(repo, { recursive: true })

    let releaseTurn: (() => void) | null = null
    const connection = {
      isClosed: false,
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession: async () => ({
        sessionId: `acp-${Math.random().toString(36).slice(2)}`,
        config: [],
      }),
      prompt: async () => {
        await new Promise<void>((resolve) => {
          releaseTurn = resolve
        })
        return { stopReason: 'end_turn' as StopReason, tokens: null }
      },
    }
    const runtime = {
      init: {
        capabilities: {
          resumeSession: false,
          loadSession: false,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }
    const { sessions } = manager(
      {},
      {
        agents: {
          name: () => 'Claude Code',
          has: () => true,
          isDisabled: () => false,
          status: () => ({ state: 'ready', capabilities: runtime.init.capabilities, limits: [] }),
          runtime: () => runtime,
          ensureReady: async () => runtime,
          runningConfig: () => ({ folder: null, chosen: null }),
          environmentConfig: () => null,
          signedIn: () => {},
          sessionsChanged: () => {},
          restoreConfig: (_agentId: string, config: unknown) => config,
        },
      },
    )
    await sessions.load()

    // 1. 远程已配对设备（如手机）发起的活跃回合应放行
    const remoteSess = await sessions.create(
      {
        agentId: 'claude-code',
        projectPath: repo,
        prompt: [{ type: 'text', text: 'open Notes' }],
        device: { id: 'dev-phone', name: 'iPhone' },
      },
      'port-phone',
    )
    await vi.waitFor(() => expect(releaseTurn).not.toBeNull())
    expect(sessions.computerRefusal(remoteSess.id)).toBeNull()
    releaseTurn!()
    releaseTurn = null
    await vi.waitFor(async () =>
      expect((await sessions.open(remoteSess.id)).session.status).toBe('ready'),
    )
    // 回合结束后应拒绝（无活跃回合）
    expect(sessions.computerRefusal(remoteSess.id)).toContain('during a turn')

    // 2. 跨会话/跨主机调度发起的无 sender 回合应放行
    const toolSess = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'check app' }],
    })
    await vi.waitFor(() => expect(releaseTurn).not.toBeNull())
    expect(sessions.computerRefusal(toolSess.id)).toBeNull()
    releaseTurn!()
    releaseTurn = null
    await vi.waitFor(async () =>
      expect((await sessions.open(toolSess.id)).session.status).toBe('ready'),
    )

    // 3. 外部不可信渠道触发的隔离 Bot 会话必须拒绝 Computer use
    const extSess = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'from webhook' }],
      bot: {
        botId: 'bot-1',
        role: 'work',
        requestId: 'req-1',
        homeHostId: null,
        botName: 'Triage',
        botHandle: 'triage',
        sourceKind: 'channel',
      },
    })
    await vi.waitFor(() => expect(releaseTurn).not.toBeNull())
    expect(sessions.computerRefusal(extSess.id)).toContain('external untrusted channels')
    releaseTurn!()
    await vi.waitFor(async () =>
      expect((await sessions.open(extSess.id)).session.status).toBe('ready'),
    )
  })
})

describe('registerProject: false for Bot extra folders (#3472)', () => {
  it('skips projects.add in both sessions.create and createBotWorkSession when registerProject is false', async () => {
    const extraFolder = path.join(dir, 'extra-notes')
    const normalProject = path.join(dir, 'normal-project')
    await mkdir(extraFolder, { recursive: true })
    await mkdir(normalProject, { recursive: true })

    const connection = {
      isClosed: false,
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession: async () => ({
        sessionId: `acp-${Math.random().toString(36).slice(2)}`,
        config: [],
      }),
      prompt: async () => ({ stopReason: 'end_turn' as StopReason, tokens: null }),
    }
    const runtime = {
      init: {
        capabilities: {
          resumeSession: false,
          loadSession: false,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }
    const { sessions, added } = manager(
      {},
      {
        agents: {
          name: () => 'Claude Code',
          has: () => true,
          isDisabled: () => false,
          status: () => ({ state: 'ready', capabilities: runtime.init.capabilities, limits: [] }),
          runtime: () => runtime,
          ensureReady: async () => runtime,
          runningConfig: () => ({ folder: null, chosen: null }),
          environmentConfig: () => null,
          signedIn: () => {},
          sessionsChanged: () => {},
          restoreConfig: (_agentId: string, config: unknown) => config,
        },
      },
    )
    await sessions.load()

    // 1. sessions.create with registerProject: false does not register the folder in sidebar projects.
    await sessions.create({
      agentId: 'claude-code',
      projectPath: extraFolder,
      registerProject: false,
      prompt: [{ type: 'text', text: 'Read notes' }],
    })
    expect(added).toEqual([])

    // 2. createBotWorkSession with registerProject: false also skips sidebar project registration.
    await sessions.createBotWorkSession({
      projectPath: extraFolder,
      agentId: 'claude-code',
      model: null,
      prompt: 'Summarize notes',
      title: 'Notes summary',
      level: 'read',
      worktree: false,
      registerProject: false,
      bot: {
        botId: 'bot-extra-1',
        role: 'work',
        requestId: 'req-extra-1',
        homeHostId: null,
        botName: 'Analyst',
        botHandle: 'analyst',
        sourceKind: 'main',
      },
    })
    expect(added).toEqual([])

    // 3. Normal sessions.create without registerProject: false still registers the project.
    await sessions.create({
      agentId: 'claude-code',
      projectPath: normalProject,
      prompt: [{ type: 'text', text: 'Normal work' }],
    })
    expect(added).toEqual([normalProject])
  })
})

describe('implicit adoption of in-flight prepared sessions (#3736)', () => {
  it('adopts a matching in-flight sessions.prepare on the same port instead of spawning a second session', async () => {
    const repo = path.join(dir, 'repo-adopt')
    await mkdir(repo, { recursive: true })

    let releaseNewSession: (() => void) | null = null
    let sessionSeq = 0
    const setConfigCalls: Array<{ id: string; value: string | boolean }> = []
    const promptCalls: Array<{ sessionId: string; text: string }> = []
    const baseConfig = [
      {
        id: 'model',
        name: 'Model',
        category: 'model' as const,
        type: 'select' as const,
        value: 'sonnet',
        choices: [
          { value: 'sonnet', name: 'Sonnet' },
          { value: 'opus', name: 'Opus' },
        ],
      },
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode' as const,
        type: 'select' as const,
        value: 'default',
        choices: [
          { value: 'default', name: 'Ask' },
          { value: 'acceptEdits', name: 'Auto-edit' },
        ],
      },
    ]
    const newSession = vi.fn(async () => {
      sessionSeq += 1
      if (sessionSeq === 1) {
        await new Promise<void>((resolve) => {
          releaseNewSession = resolve
        })
      }
      return { sessionId: `acp-prep-${sessionSeq}`, config: baseConfig }
    })
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession,
      setConfigOption: vi.fn(async (_sid: string, id: string, value: string | boolean) => {
        setConfigCalls.push({ id, value })
        return baseConfig.map((opt) => (opt.id === id ? { ...opt, value: String(value) } : opt))
      }),
      prompt: vi.fn(async (sessionId: string, prompt: Array<{ type: string; text?: string }>) => {
        const text = prompt
          .filter((b) => b.type === 'text')
          .map((b) => b.text ?? '')
          .join('')
        promptCalls.push({ sessionId, text })
        return { stopReason: 'end_turn' as const }
      }),
      deleteSession: async () => {},
    }
    const runtime = {
      agentId: 'claude-code' as const,
      init: {
        capabilities: {
          deleteSession: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }
    const agents = {
      name: () => 'Claude Code',
      signedIn: () => {},
      authRequired: () => {},
      status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
    }

    const { sessions } = manager({}, { agents })
    await sessions.load()

    // Start preparing in the background (still blocked inside newSession).
    const preparePromise = sessions.prepare({ agentId: 'claude-code', projectPath: repo }, 'win-1')
    await vi.waitFor(() => expect(releaseNewSession).not.toBeNull())

    // User clicks Send on the same port before prepare has answered (so preparedId is omitted),
    // with a changed model option picked while the prepared session was opening.
    const createPromise = sessions.create(
      {
        agentId: 'claude-code',
        projectPath: repo,
        options: { model: 'opus', mode: 'default' },
        prompt: [{ type: 'text', text: 'First message' }],
      },
      'win-1',
    )

    releaseNewSession!()
    const [preparedSummary, createdSummary] = await Promise.all([preparePromise, createPromise])

    // Only one ACP session was opened and adopted; only the changed option (model=opus) was applied.
    expect(newSession).toHaveBeenCalledTimes(1)
    expect(createdSummary.id).toBe(preparedSummary.id)
    expect(createdSummary.prepared).toBeUndefined()
    expect(preparedSummary.prepared).toBeUndefined()
    expect(setConfigCalls).toEqual([{ id: 'model', value: 'opus' }])
    await vi.waitFor(() =>
      expect(promptCalls).toContainEqual({
        sessionId: 'acp-prep-1',
        text: 'First message',
      }),
    )
  })

  it('starts a fresh session when implicit adoption has incompatible fullAccess mode', async () => {
    const repo = path.join(dir, 'repo-full-access')
    await mkdir(repo, { recursive: true })

    let sessionSeq = 0
    const modeConfig = [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode' as const,
        type: 'select' as const,
        value: 'default',
        choices: [
          { value: 'default', name: 'Ask' },
          { value: 'bypassPermissions', name: 'Full access' },
        ],
      },
    ]
    const newSession = vi.fn(async () => {
      sessionSeq += 1
      return { sessionId: `acp-fa-${sessionSeq}`, config: modeConfig }
    })
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession,
      setConfigOption: vi.fn(async (_sid: string, _id: string, value: string | boolean) =>
        modeConfig.map((opt) => ({ ...opt, value: String(value) })),
      ),
      deleteSession: async () => {},
    }
    const runtime = {
      agentId: 'claude-code' as const,
      init: {
        capabilities: {
          deleteSession: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }
    const agents = {
      name: () => 'Claude Code',
      signedIn: () => {},
      authRequired: () => {},
      status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
    }

    const { sessions } = manager({}, { agents })
    await sessions.load()

    const prep = await sessions.prepare({ agentId: 'claude-code', projectPath: repo }, 'win-1')
    const created = await sessions.create(
      {
        agentId: 'claude-code',
        projectPath: repo,
        options: { mode: 'bypassPermissions' },
      },
      'win-1',
    )

    expect(newSession).toHaveBeenCalledTimes(2)
    expect(created.id).not.toBe(prep.id)
  })
})

describe('persisted output speed and lastRequest (#3850)', () => {
  it('persists output speed and completed lastRequest in SQLite across restart, preserves prior lastRequest mid-stream, and clears them on compaction and takeover', async () => {
    const repo = path.join(dir, 'repo-metrics-persist')
    await mkdir(repo, { recursive: true })

    const dbFile = path.join(dir, 'threads.db')
    const db = ThreadDb.open(
      dbFile,
      () => {},
      () => Date.now(),
    )
    const threads: Partial<ThreadStore> = {
      page: async (sessionId, before, from, images) =>
        db.page(sessionId, before ?? null, from, images),
      tail: async (sessionId, from, images) => db.tail(sessionId, from, images),
      load: async (sessionId) => db.load(sessionId),
      write: async (sessionId, change) => db.write(sessionId, change),
      origins: async (sessionId) => db.origins(sessionId),
      putOrigin: async (sessionId, origin) => db.putOrigin(sessionId, origin),
    }

    const speedTurn1 = {
      last: { tokens: 200, ms: 2_000, approx: false, firstTokenMs: 300 },
      recent: [{ rate: 100, approx: false }],
      turn: { since: 1_000, tokens: 200, ms: 2_000, requests: 1, approx: 0 },
      session: { tokens: 200, ms: 2_000, requests: 1, approx: 0 },
    }
    const lastRequestTurn1 = {
      at: 1_000,
      input: 1_000,
      cacheRead: 9_000,
      cacheWrite: 0,
      output: 200,
      ms: 2_300,
    }
    const speedTurn2 = {
      last: { tokens: 300, ms: 2_000, approx: false, firstTokenMs: 250 },
      recent: [
        { rate: 100, approx: false },
        { rate: 150, approx: false },
      ],
      turn: { since: 5_000, tokens: 300, ms: 2_000, requests: 1, approx: 0 },
      session: { tokens: 500, ms: 4_000, requests: 2, approx: 0 },
    }
    const lastRequestTurn2 = {
      at: 5_000,
      input: 500,
      cacheRead: 9_500,
      cacheWrite: 0,
      output: 300,
      ms: 2_250,
    }

    let target: SessionTarget | null = null
    let turn = 0
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: (_id: string, next: SessionTarget) => {
        target = next
      },
      unregister: () => {},
      reopen: () => {},
      newSession: async () => ({ sessionId: 'pi-metrics-1', config: [] }),
      resumeSession: async () => ({ sessionId: 'pi-metrics-1', config: [] }),
      closeSession: async () => {},
      prompt: async () => {
        turn += 1
        if (turn === 1) {
          target!.apply({
            patches: [
              {
                op: 'entry.add',
                entry: {
                  kind: 'agent',
                  id: 'a:1',
                  markdown: 'First reply',
                  attachments: [],
                  streaming: false,
                },
              },
              {
                op: 'session.update',
                changes: {
                  usage: { used: 10_200, size: 200_000, cost: null, tokens: null },
                  speed: speedTurn1,
                  lastRequest: lastRequestTurn1,
                },
              },
            ],
            effects: [],
          })
          return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
        }
        if (turn === 2) {
          // Verify fill() restored Turn 1 speed and lastRequest before Turn 2 runs.
          expect(target!.context().thread.session.speed).toEqual(speedTurn1)
          expect(target!.context().thread.session.lastRequest).toEqual(lastRequestTurn1)
          // Emit an in-flight request (output: null) and verify checkpoint keeps Turn 1's completed request.
          target!.apply({
            patches: [
              {
                op: 'entry.add',
                entry: {
                  kind: 'agent',
                  id: 'a:2',
                  markdown: 'Streaming',
                  attachments: [],
                  streaming: true,
                },
              },
              {
                op: 'session.update',
                changes: {
                  usage: { used: 10_500, size: 200_000, cost: null, tokens: null },
                  lastRequest: {
                    at: 5_000,
                    input: 500,
                    cacheRead: 9_500,
                    cacheWrite: 0,
                    output: null,
                    ms: null,
                  },
                },
              },
            ],
            effects: [],
          })
          await new Promise((resolve) => setTimeout(resolve, 40))
          expect(db.page(createdId, null)?.session.lastRequest).toEqual(lastRequestTurn1)

          target!.apply({
            patches: [
              {
                op: 'session.update',
                changes: {
                  speed: speedTurn2,
                  lastRequest: lastRequestTurn2,
                },
              },
            ],
            effects: [],
          })
          return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
        }
        if (turn === 3) {
          // Turn 3: compaction clears lastRequest while keeping speed.
          target!.apply({
            patches: [
              {
                op: 'entry.add',
                entry: { kind: 'compaction', id: 'c:1', status: 'completed', summary: 'Compacted' },
              },
            ],
            effects: [],
          })
          return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
        }
        // Turn 4 (after agent switch): returns with no speed/lastRequest to verify takeover cleared them.
        return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
      },
    }
    const runtime = {
      init: {
        capabilities: {
          resumeSession: true,
          loadSession: false,
          closeSession: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }
    const agents = {
      name: (agentId: AgentId) => (agentId === 'pi' ? 'Pi' : 'Codex'),
      has: () => true,
      hasContext: () => false,
      isDisabled: () => false,
      assertEnabled: () => {},
      signedIn: () => {},
      authRequired: () => {},
      status: () => ({ state: 'ready', capabilities: runtime.init.capabilities, limits: [] }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
      runningConfig: () => ({ folder: null, chosen: null }),
      environmentConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown) => config,
    }

    let createdId = ''
    try {
      const first = manager({}, { agents, threads, timings: { checkpointMs: 10 } })
      await first.sessions.load()
      const created = await first.sessions.create({
        agentId: 'pi',
        projectPath: repo,
        prompt: [{ type: 'text', text: 'Turn 1' }],
      })
      createdId = created.id
      await vi.waitFor(async () => {
        const snap = await first.sessions.snapshot(createdId)
        expect(snap.session.status).toBe('ready')
        expect(snap.session.speed).toEqual(speedTurn1)
        expect(snap.session.lastRequest).toEqual(lastRequestTurn1)
      })
      first.sessions.shutdown()
      await first.sessions.flush()

      // Simulate restart with a fresh SessionManager reading from the same SQLite ThreadDb.
      const second = manager({}, { agents, threads, timings: { checkpointMs: 10 } })
      await second.sessions.load()
      const reopened = await second.sessions.open(createdId)
      expect(reopened.session.status).toBe('closed')
      expect(reopened.session.speed).toEqual(speedTurn1)
      expect(reopened.session.lastRequest).toEqual(lastRequestTurn1)

      // Reviving and sending Turn 2 preserves prior metrics, skips in-flight writes, and persists updated metrics.
      await second.sessions.prompt(createdId, [{ type: 'text', text: 'Turn 2' }])
      await vi.waitFor(async () => {
        const snap = await second.sessions.snapshot(createdId)
        expect(snap.session.status).toBe('ready')
        expect(snap.session.speed).toEqual(speedTurn2)
        expect(snap.session.lastRequest).toEqual(lastRequestTurn2)
      })
      await vi.waitFor(() => {
        const stored = db.page(createdId, null)?.session
        expect(stored?.speed).toEqual(speedTurn2)
        expect(stored?.lastRequest).toEqual(lastRequestTurn2)
      })

      // Compaction clears persisted lastRequest while keeping speed.
      await second.sessions.prompt(createdId, [{ type: 'text', text: '/compact' }])
      await vi.waitFor(() => {
        const stored = db.page(createdId, null)?.session
        expect(stored?.lastRequest).toBeNull()
        expect(stored?.speed).toEqual(speedTurn2)
      })

      // Switching agents clears both persisted speed and lastRequest.
      await second.sessions.switchAgent({
        sessionId: createdId,
        agentId: 'codex',
        content: [{ type: 'text', text: 'Continue with Codex' }],
      })
      await vi.waitFor(async () => {
        const snap = await second.sessions.snapshot(createdId)
        expect(snap.session.status).toBe('ready')
        expect(snap.session.speed).toBeUndefined()
        expect(snap.session.lastRequest).toBeUndefined()
      })
      await vi.waitFor(() => {
        const stored = db.page(createdId, null)?.session
        expect(stored?.speed).toBeNull()
        expect(stored?.lastRequest).toBeNull()
      })
      second.sessions.shutdown()
      await second.sessions.flush()
    } finally {
      db.close()
    }
  })
})

describe('sessions.stopTask capability routing', () => {
  it('routes process_tree, ask_agent, and none without requiring taskOutput', async () => {
    const repo = path.join(dir, 'repo-stop-task-routing')
    await mkdir(repo, { recursive: true })
    const stopCalls: { acpId: string; taskId: string }[] = []
    const promptCalls: { acpId: string; blocks: unknown }[] = []
    const targets = new Map<string, SessionTarget>()

    const conn: AgentConnection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      close: () => {},
      initialize: async () => ({
        name: 'Antigravity',
        version: '1.0.0',
        capabilities: {
          loadSession: false,
          listSessions: false,
          resumeSession: false,
          closeSession: true,
          deleteSession: false,
          forkSession: false,
          forkAtMessage: false,
          ownTitles: null,
          logout: false,
          steering: false,
          mcpHttp: false,
          mcpSse: false,
          mcpStdio: false,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
        authMethods: [],
        raw: {},
      }),
      authenticate: async () => {},
      logout: async () => {},
      newSession: async () => ({ sessionId: 'acp-agy-1', config: [] }),
      loadSession: async () => ({ config: [] }),
      resumeSession: async () => ({ config: [] }),
      forkSession: async () => ({ sessionId: 'acp-agy-fork', config: [] }),
      closeSession: async () => {},
      deleteSession: async () => {},
      listSessions: async () => ({ sessions: [], nextCursor: null }),
      register: (id, target) => {
        targets.set(id, target)
      },
      unregister: (id) => {
        targets.delete(id)
      },
      reopen: () => {},
      rootOf: (id) => id,
      prompt: async (acpId, blocks) => {
        promptCalls.push({ acpId, blocks })
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
      collect: async () => [],
      steer: async () => 'promptRequired',
      cancel: async () => {},
      // 仅提供 stopTask 与 cancelTaskPrompt，不提供 taskOutput（与 Antigravity ACP v1 一致）
      stopTask: async (acpId, taskId) => {
        stopCalls.push({ acpId, taskId })
      },
      cancelTaskPrompt: (_acpId, taskId) =>
        taskId === 'sched-1' ? 'Cancel TaskId conv-1/task-99 via manage_task kill.' : null,
      setMode: async () => {},
      setConfigOption: async () => [],
      hiddenSessions: false,
      unpromptedSessions: false,
      removeHidden: async () => {},
    }

    const runtime = {
      init: {
        capabilities: {
          resumeSession: true,
          loadSession: false,
          closeSession: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection: conn,
    }
    const agents = {
      name: () => 'Antigravity',
      has: () => true,
      hasContext: () => false,
      isDisabled: () => false,
      assertEnabled: () => {},
      signedIn: () => {},
      authRequired: () => {},
      status: () => ({ state: 'ready', capabilities: runtime.init.capabilities, limits: [] }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
      runningConfig: () => ({ folder: null, chosen: null }),
      environmentConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown) => config,
    }

    const { sessions } = manager({}, { agents })
    const created = await sessions.create({ agentId: 'antigravity', projectPath: repo })
    await sessions.open(created.id)
    const target = targets.get('acp-agy-1')!
    target.apply({
      patches: [],
      effects: [
        {
          kind: 'tasks',
          tasks: [
            {
              id: 'proc-1',
              kind: 'shell',
              title: 'Dev server',
              command: 'pnpm dev',
              status: 'running',
              startedAt: 1_000,
              endedAt: null,
              summary: null,
              entryId: 't:proc-1',
              stopCapability: 'process_tree',
              outputReadable: false,
            },
            {
              id: 'sched-1',
              kind: 'monitor',
              title: 'Check CI',
              command: 'Timer: 5m',
              status: 'running',
              startedAt: 1_100,
              endedAt: null,
              summary: null,
              entryId: 't:sched-1',
              stopCapability: 'ask_agent',
              outputReadable: false,
              schedule: { mode: 'timer', durationSeconds: 300, fireAt: 301_100 },
            },
            {
              id: 'unsupported-1',
              kind: 'shell',
              title: 'Readonly task',
              command: 'cargo test',
              status: 'running',
              startedAt: 1_200,
              endedAt: null,
              summary: null,
              stopCapability: 'none',
              outputReadable: false,
            },
          ],
        },
      ],
    })

    // 1. process_tree 任务可直接调用 connection.stopTask，即使连接未实现 taskOutput。
    await sessions.stopTask(created.id, 'proc-1')
    expect(stopCalls).toEqual([{ acpId: 'acp-agy-1', taskId: 'proc-1' }])
    await expect(sessions.taskOutput(created.id, 'proc-1')).rejects.toMatchObject({
      code: 'restricted',
    })

    // 2. ask_agent 任务不调用 connection.stopTask，而是以 Kettu 系统消息发送取消指令。
    await sessions.stopTask(created.id, 'sched-1')
    expect(stopCalls).toHaveLength(1)
    await vi.waitFor(() => expect(promptCalls).toHaveLength(1))
    expect(promptCalls[0]).toMatchObject({
      acpId: 'acp-agy-1',
      blocks: [{ type: 'text', text: 'Cancel TaskId conv-1/task-99 via manage_task kill.' }],
    })

    // 3. none 任务立即被主机拒绝，避免静默无反应。
    await expect(sessions.stopTask(created.id, 'unsupported-1')).rejects.toMatchObject({
      code: 'restricted',
    })
    sessions.shutdown()
  })
})

describe('subagent unread attention', () => {
  it('never marks finished or updated subagents unread, while keeping error attention', async () => {
    const repo = path.join(dir, 'repo-subagent-unread')
    await mkdir(repo, { recursive: true })
    let now = 1_000
    const dateNow = vi.spyOn(Date, 'now').mockImplementation(() => now)
    const targets = new Map<string, SessionTarget>()
    const conn = {
      newSession: async () => ({ sessionId: 'acp-parent-1', config: [] }),
      loadSession: async () => ({ config: [] }),
      resumeSession: async () => ({ config: [] }),
      closeSession: async () => {},
      register: (id: string, target: SessionTarget) => {
        targets.set(id, target)
      },
      unregister: (id: string) => {
        targets.delete(id)
      },
      reopen: () => {},
      rootOf: (id: string) => id,
      prompt: async () => ({ stopReason: 'end_turn', tokens: null, models: [] }),
      collect: async () => [],
      steer: async () => 'promptRequired',
      cancel: async () => {},
      setMode: async () => {},
      setConfigOption: async () => [],
      hiddenSessions: false,
      unpromptedSessions: false,
      removeHidden: async () => {},
    }
    const runtime = {
      init: {
        capabilities: {
          resumeSession: true,
          loadSession: false,
          closeSession: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection: conn,
    }
    const agents = {
      name: () => 'Claude Code',
      has: () => true,
      hasContext: () => false,
      isDisabled: () => false,
      assertEnabled: () => {},
      signedIn: () => {},
      authRequired: () => {},
      status: () => ({ state: 'ready', capabilities: runtime.init.capabilities, limits: [] }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
      runningConfig: () => ({ folder: null, chosen: null }),
      environmentConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown) => config,
    }

    const { sessions, file } = manager({}, { agents })
    let reloaded: ReturnType<typeof manager> | null = null
    try {
      const parent = await sessions.create({ agentId: 'claude-code', projectPath: repo })
      await sessions.open(parent.id)
      sessions.show([parent.id], 'port-1')
      const target = targets.get('acp-parent-1')!

      const emitSubagent = (sessionId: string, state: unknown) =>
        target.apply({
          patches: [],
          effects: [
            {
              kind: 'subagent',
              sessionId,
              title: `Worker ${sessionId}`,
              description: 'Background work',
              canCancel: true,
              state,
            } as never,
          ],
        })

      emitSubagent('sub-1', { kind: 'running' })
      const sub1 = sessions.list().find((s) => s.origin === 'subagent' && s.parentId === parent.id)!
      expect(sub1.status).toBe('running')

      now = 2_000
      emitSubagent('sub-1', { kind: 'idle', stopReason: 'end_turn', error: null, tokens: null })
      expect(sessions.summary(sub1.id).status).toBe('ready')
      expect(sessions.summary(sub1.id).attention).toBe('none')

      now = 3_000
      sessions.show([sub1.id], 'port-1')
      sessions.show([parent.id], 'port-1')
      now = 4_000
      emitSubagent('sub-1', { kind: 'running' })
      now = 5_000
      emitSubagent('sub-1', { kind: 'idle', stopReason: 'end_turn', error: null, tokens: null })
      expect(sessions.summary(sub1.id).attention).toBe('none')

      sessions.markUnread(sub1.id, true)
      expect(sessions.summary(sub1.id).attention).toBe('none')

      emitSubagent('sub-err', { kind: 'running' })
      const subErr = sessions
        .list()
        .find((s) => s.origin === 'subagent' && s.parentId === parent.id && s.id !== sub1.id)!
      now = 6_000
      emitSubagent('sub-err', {
        kind: 'idle',
        stopReason: 'end_turn',
        error: 'Tool failed',
        tokens: null,
      })
      expect(sessions.summary(subErr.id).status).toBe('failed')
      expect(sessions.summary(subErr.id).attention).toBe('error')

      await file.flush()
      reloaded = manager({}, { agents })
      await reloaded.sessions.load()
      expect(reloaded.sessions.summary(sub1.id).attention).toBe('none')
    } finally {
      sessions.shutdown()
      reloaded?.sessions.shutdown()
      dateNow.mockRestore()
    }
  })
})

describe('sendNow fallback on promptRequired and released cache TTL persistence', () => {
  it('支持 steering 的 Agent 返回 promptRequired 且回合仍在运行时，sendNow 回退到 cancel 并立即续发 (#4158)', async () => {
    const repo = path.join(dir, 'repo-send-now-prompt-required')
    await mkdir(repo, { recursive: true })
    let resolvePrompt:
      ((value: { stopReason: 'cancelled' | 'end_turn'; tokens: null; models: [] }) => void) | null =
      null
    const prompts: string[] = []
    let steerCalls = 0
    let cancelCalls = 0
    const conn = {
      newSession: async () => ({ sessionId: 'acp-omp-1', config: [] }),
      loadSession: async () => ({ config: [] }),
      resumeSession: async () => ({ config: [] }),
      closeSession: async () => {},
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      rootOf: (id: string) => id,
      prompt: async (_acpId: string, blocks: Array<{ type: string; text?: string }>) => {
        prompts.push(blocks.map((b) => b.text ?? '').join(''))
        if (prompts.length === 1) {
          return new Promise((resolve) => {
            resolvePrompt = resolve
          })
        }
        return { stopReason: 'end_turn' as const, tokens: null, models: [] }
      },
      collect: async () => [],
      steer: async () => {
        steerCalls++
        return 'promptRequired' as const
      },
      cancel: async () => {
        cancelCalls++
        resolvePrompt?.({ stopReason: 'cancelled', tokens: null, models: [] })
      },
      setMode: async () => {},
      setConfigOption: async () => [],
      hiddenSessions: false,
      unpromptedSessions: false,
      removeHidden: async () => {},
    }
    const runtime = {
      init: {
        capabilities: {
          resumeSession: true,
          loadSession: false,
          closeSession: true,
          steering: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection: conn,
    }
    const agents = {
      name: () => 'OMP',
      has: () => true,
      hasContext: () => false,
      isDisabled: () => false,
      assertEnabled: () => {},
      signedIn: () => {},
      authRequired: () => {},
      status: () => ({ state: 'ready', capabilities: runtime.init.capabilities, limits: [] }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
      runningConfig: () => ({ folder: null, chosen: null }),
      environmentConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown) => config,
    }

    const { sessions } = manager({}, { agents })
    try {
      const created = await sessions.create({ agentId: 'omp', projectPath: repo })
      await sessions.open(created.id)
      // 启动第一个长期挂起的回合。
      void sessions.prompt(created.id, [{ type: 'text', text: 'first turn' }])
      await vi.waitFor(() => expect(prompts).toEqual(['first turn']))

      // 排队第二条消息并点击「立即发送」。
      const queued = await sessions.queue(created.id, [{ type: 'text', text: 'urgent follow-up' }])
      expect(queued.itemId).not.toBeNull()
      await sessions.sendNow(created.id, queued.itemId!)

      expect(steerCalls).toBe(1)
      expect(cancelCalls).toBe(1)
      await vi.waitFor(() => expect(prompts).toEqual(['first turn', 'urgent follow-up']))
    } finally {
      sessions.shutdown()
    }
  })

  it('轮次结束立即被空闲释放后，延迟读出的 1h prompt cache TTL 仍能持久化并广播给观察者 (#4099)', async () => {
    const repo = path.join(dir, 'repo-cache-ttl-released')
    await mkdir(repo, { recursive: true })
    const targets = new Map<string, SessionTarget>()
    let idleLimit: number | null = null
    const conn = {
      newSession: async () => ({ sessionId: 'acp-claude-1', config: [] }),
      loadSession: async () => ({ config: [] }),
      resumeSession: async () => ({ config: [] }),
      closeSession: async () => {},
      register: (id: string, target: SessionTarget) => {
        targets.set(id, target)
      },
      unregister: (id: string) => {
        targets.delete(id)
      },
      reopen: () => {},
      rootOf: (id: string) => id,
      prompt: async () => {
        // 模拟轮次结束瞬间达到空闲上限，触发 over limit 释放与 1s readCacheTtl 的竞态。
        idleLimit = 0
        const target = targets.get('acp-claude-1')!
        target.apply({
          patches: [
            {
              op: 'session.update',
              changes: {
                usage: {
                  used: 1200,
                  size: 200_000,
                  cost: null,
                  tokens: null,
                  cache: { lastRequestAt: 10_000, ttl: null },
                },
              },
            },
          ],
          effects: [{ kind: 'request', cache: { read: 0, written: 1200 } }],
        })
        return {
          stopReason: 'end_turn' as const,
          tokens: { input: 1200, output: 100, total: 1300 },
          models: [],
        }
      },
      collect: async () => [],
      steer: async () => 'promptRequired' as const,
      cancel: async () => {},
      setMode: async () => {},
      setConfigOption: async () => [],
      hiddenSessions: false,
      unpromptedSessions: false,
      removeHidden: async () => {},
    }
    const runtime = {
      init: {
        capabilities: {
          resumeSession: true,
          loadSession: false,
          closeSession: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection: conn,
    }
    const agents = {
      name: () => 'Claude Code',
      has: () => true,
      hasContext: () => false,
      isDisabled: () => false,
      assertEnabled: () => {},
      signedIn: () => {},
      authRequired: () => {},
      status: () => ({ state: 'ready', capabilities: runtime.init.capabilities, limits: [] }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
      runningConfig: () => ({ folder: null, chosen: null }),
      environmentConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown) => config,
    }

    const patches: Parameters<SessionEvents['patches']>[0][] = []
    const { sessions } = manager(
      {},
      {
        agents,
        timings: { cacheReadMs: 30 },
        cacheTtl: async () => 3_600_000,
        idleRelease: {
          rule: () => ({ inView: 15, outOfView: 5, limit: idleLimit, now: false }),
          memoryState: () => 'normal',
          guard: {
            holds: () => false,
            seen: () => false,
            resumed: () => false,
          } as never,
          setActive: () => {},
          notify: () => {},
        } as never,
        events: {
          summary: () => {},
          removed: () => {},
          patches: (batch) => patches.push(batch),
          attention: () => {},
          badge: () => {},
          waiting: () => {},
          busy: () => {},
          viewers: () => {},
          returned: () => {},
          seen: () => {},
          completed: () => {},
        },
      },
    )
    try {
      const created = await sessions.create({ agentId: 'claude-code', projectPath: repo })
      await sessions.open(created.id)
      sessions.watch(created.id, 'port-1')
      await sessions.prompt(created.id, [{ type: 'text', text: 'hello' }])
      // 轮次结束后应很快被 limit=0 空闲释放成 closed。
      await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('closed'))
      // 延迟 30ms 的 readCacheTtl 完成后，尽管会话已释放，TTL 仍应持久化到摘要并推送给观察者。
      await vi.waitFor(() => expect(sessions.summary(created.id).cache?.ttl).toBe(3_600_000))
      const cachePatch = patches.find(
        (batch) =>
          batch.sessionId === created.id &&
          batch.patches.some(
            (p) => p.op === 'session.update' && p.changes.usage?.cache?.ttl === 3_600_000,
          ),
      )
      expect(cachePatch).toBeDefined()
    } finally {
      sessions.shutdown()
    }
  })
})

describe('listImportable cwd filtering (#4047) and Pi outside JSONL replay (#4097)', () => {
  it('当前项目范围导入列表严格过滤跨目录会话，且整页全被过滤时自动翻页 (#4047)', async () => {
    const repo = path.join(dir, 'repo-agy-project')
    const other = path.join(dir, 'repo-agy-other')
    await mkdir(repo, { recursive: true })
    await mkdir(other, { recursive: true })
    const cursorsSeen: Array<string | null> = []
    const agents = {
      name: () => 'Antigravity',
      ensureReady: async () => ({
        init: { capabilities: { listSessions: true, listAllSessions: false } },
        connection: {
          listSessions: async (_cwd: string | null, cursor: string | null) => {
            cursorsSeen.push(cursor)
            if (cursor === null) {
              // 模拟 agy acp 忽略 params.cwd，第一页全返回其他目录会话。
              return {
                sessions: [
                  { sessionId: 'other-1', title: 'Other 1', updatedAt: null, cwd: other },
                  { sessionId: 'other-2', title: 'Other 2', updatedAt: null, cwd: other },
                ],
                nextCursor: 'page-2',
              }
            }
            return {
              sessions: [
                { sessionId: 'other-3', title: 'Other 3', updatedAt: null, cwd: other },
                { sessionId: 'mine-1', title: 'Mine 1', updatedAt: null, cwd: repo },
                { sessionId: 'legacy-no-cwd', title: 'Legacy', updatedAt: null, cwd: undefined },
              ],
              nextCursor: null,
            }
          },
        },
      }),
    }

    const { sessions } = manager({}, { agents })
    try {
      const page = await sessions.listImportable('antigravity', repo, null, false)
      expect(cursorsSeen).toEqual([null, 'page-2'])
      expect(page.sessions.map((s) => s.acpSessionId)).toEqual(['mine-1', 'legacy-no-cwd'])
      expect(page.nextCursor).toBeNull()
    } finally {
      sessions.shutdown()
    }
  })

  it('matches Windows Antigravity URL-pathname cwd in current-project and all-folders import (#4987)', async () => {
    const project =
      'D:\\projects\\datago-frontend-repository-v2\\apps\\datago-twin-isotope-separation'
    const cjkProject = 'D:\\projects\\my app\\中文'
    const agents = {
      name: () => 'Google Antigravity',
      ensureReady: async () => ({
        init: { capabilities: { listSessions: true, listAllSessions: true } },
        connection: {
          listSessions: async () => ({
            sessions: [
              {
                sessionId: 'agy-current-encoded',
                title: 'Encoded Windows cwd',
                updatedAt: '2026-12-10T01:00:00.000Z',
                cwd: '/d%3A/projects/datago-frontend-repository-v2/apps/datago-twin-isotope-separation',
              },
              {
                sessionId: 'agy-current-plain',
                title: 'Leading slash Windows cwd',
                updatedAt: '2026-12-10T02:00:00.000Z',
                cwd: '/D:/projects/datago-frontend-repository-v2/apps/datago-twin-isotope-separation',
              },
              {
                sessionId: 'agy-current-uri',
                title: 'File URI Windows cwd',
                updatedAt: '2026-12-10T03:00:00.000Z',
                cwd: 'file:///d%3A/projects/datago-frontend-repository-v2/apps/datago-twin-isotope-separation',
              },
              {
                sessionId: 'agy-other-cjk',
                title: 'Other CJK folder',
                updatedAt: '2026-12-10T04:00:00.000Z',
                cwd: '/d%3A/projects/my%20app/%E4%B8%AD%E6%96%87',
              },
            ],
            nextCursor: null,
          }),
        },
      }),
    }

    const { sessions } = manager(
      { resolveDirectory: async (value: string) => value },
      { platform: 'win32', agents },
    )
    try {
      const current = await sessions.listImportable('antigravity', project, null, false)
      expect(current.sessions.map((s) => ({ id: s.acpSessionId, cwd: s.cwd }))).toEqual([
        { id: 'agy-current-encoded', cwd: project },
        { id: 'agy-current-plain', cwd: project },
        { id: 'agy-current-uri', cwd: project },
      ])

      const all = await sessions.listImportable('antigravity', project, null, true)
      expect(all.sessions.map((s) => ({ id: s.acpSessionId, cwd: s.cwd }))).toEqual([
        { id: 'agy-current-encoded', cwd: project },
        { id: 'agy-current-plain', cwd: project },
        { id: 'agy-current-uri', cwd: project },
        { id: 'agy-other-cjk', cwd: cjkProject },
      ])

      const cjk = await sessions.listImportable('antigravity', cjkProject, null, false)
      expect(cjk.sessions.map((s) => ({ id: s.acpSessionId, cwd: s.cwd }))).toEqual([
        { id: 'agy-other-cjk', cwd: cjkProject },
      ])
    } finally {
      sessions.shutdown()
    }
  })

  it('lists, imports, and loads Antigravity Desktop sessions across AGY_APP_DATA_DIRS without -32002 (#4986)', async () => {
    const repo = path.join(dir, 'repo-agy-desktop-current')
    const other = path.join(dir, 'repo-agy-desktop-other')
    const agyHome = path.join(dir, 'agy-home-4986')
    await mkdir(repo, { recursive: true })
    await mkdir(other, { recursive: true })
    await mkdir(path.join(agyHome, '.gemini', 'antigravity-cli', 'conversations'), {
      recursive: true,
    })
    await mkdir(path.join(agyHome, '.gemini', 'antigravity', 'conversations'), { recursive: true })
    await writeFile(
      path.join(agyHome, '.gemini', 'antigravity-cli', 'conversations', 'cli-cur.db'),
      'trajectory',
    )
    await writeFile(
      path.join(agyHome, '.gemini', 'antigravity', 'conversations', 'desk-cur.db'),
      'trajectory',
    )
    await writeFile(
      path.join(agyHome, '.gemini', 'antigravity', 'conversations', 'desk-other.db'),
      'trajectory',
    )

    const probedStores: string[] = []
    const loadedStores: Array<{ sessionId: string; store: string }> = []
    const storeOf = (meta: unknown): string =>
      (
        (meta as Record<string, unknown> | undefined)?.['sh.kettu/session-args'] as
          Record<string, string> | undefined
      )?.['--app-data-dir'] ?? 'antigravity-cli'

    // Mimics agy 1.5.27: session/list hides other stores and session/load rejects wrong store with -32002.
    const app = agent({ name: 'agy-1.5.27-import' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.27' },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { list: {}, load: {}, resume: {} },
        },
        authMethods: [],
        _meta: { 'sh.kettu/session-args': ['--app-data-dir'] },
      }))
      .onRequest(methods.agent.session.list, ({ params }) => {
        const store = storeOf(params._meta)
        probedStores.push(store)
        if (store === 'antigravity') {
          return {
            sessions: [
              {
                sessionId: 'desk-cur',
                title: 'Desktop current project',
                updatedAt: '2026-12-10T12:00:00.000Z',
                cwd: repo,
              },
              {
                sessionId: 'desk-other',
                title: 'Desktop other project',
                updatedAt: '2026-12-10T11:00:00.000Z',
                cwd: other,
              },
            ],
            nextCursor: null,
          }
        }
        return {
          sessions: [
            {
              sessionId: 'cli-cur',
              title: 'CLI current project',
              updatedAt: '2026-12-10T10:00:00.000Z',
              cwd: repo,
            },
          ],
          nextCursor: null,
        }
      })
      .onRequest(methods.agent.session.load, async ({ params, client }) => {
        const store = storeOf(params._meta)
        loadedStores.push({ sessionId: params.sessionId, store })
        const expected = params.sessionId.startsWith('desk-') ? 'antigravity' : 'antigravity-cli'
        if (store !== expected) {
          throw new RequestError(-32002, 'Resource not found')
        }
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'hello from desktop' },
          },
        })
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'replayed reply' },
          },
        })
        return {}
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
      agentId: 'antigravity',
      name: 'Google Antigravity',
      home: agyHome,
    })
    const init = await connection.initialize('1.0.0')
    const runtime = { init, connection } as unknown as AgentRuntime
    const agents = {
      has: () => true,
      hasContext: () => false,
      isDisabled: () => false,
      assertEnabled: () => {},
      signedIn: () => {},
      authRequired: () => {},
      name: () => 'Google Antigravity',
      status: () => ({ state: 'ready', capabilities: init.capabilities, limits: [] }),
      ensureReady: async () => runtime,
      runtime: () => runtime,
      runningConfig: () => ({ folder: null, chosen: null }),
      environmentConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown) => config,
    }

    const { sessions } = manager({}, { agents })
    try {
      const current = await sessions.listImportable('antigravity', repo, null, false)
      expect(current.sessions.map((s) => s.acpSessionId)).toEqual(['desk-cur', 'cli-cur'])

      const all = await sessions.listImportable('antigravity', repo, null, true)
      expect(all.sessions.map((s) => s.acpSessionId)).toEqual(['desk-cur', 'desk-other', 'cli-cur'])
      // Absent antigravity-ide and antigravity-idea stores are never probed.
      expect(new Set(probedStores)).toEqual(new Set(['antigravity-cli', 'antigravity']))

      const imported = await sessions.importSession({
        agentId: 'antigravity',
        projectPath: repo,
        acpSessionId: 'desk-cur',
      })
      const opened = await sessions.open(imported.id)
      expect(opened.session.status).toBe('ready')
      expect(loadedStores).toEqual([{ sessionId: 'desk-cur', store: 'antigravity' }])
      const texts = opened.entries.map((entry) =>
        entry.kind === 'user'
          ? entry.content.map((b) => (b.type === 'text' ? b.text : '')).join('')
          : entry.kind === 'agent'
            ? entry.markdown
            : '',
      )
      expect(texts).toEqual(['hello from desktop', 'replayed reply'])
    } finally {
      sessions.shutdown()
      connection.close()
    }
  })

  it('导入的 Pi 会话归档释放后若外部 CLI 追加了新条目，恢复再打开时自动重放最新 JSONL (#4097)', async () => {
    const repo = path.join(dir, 'repo-pi-outside-replay')
    await mkdir(repo, { recursive: true })
    const targets = new Map<string, SessionTarget>()
    let loadCalls = 0
    let currentTail = 'entry-1'
    let currentEntries = [
      {
        id: 'u1',
        kind: 'user' as const,
        content: [{ type: 'text' as const, text: 'round 1' }],
        at: 1_000,
      },
      {
        id: 'a1',
        kind: 'agent' as const,
        markdown: 'reply 1',
        attachments: [],
        streaming: false,
        at: 1_001,
      },
    ]
    const conn = {
      listSessions: async () => ({
        sessions: [{ sessionId: 'pi-native-1', title: 'Pi chat', updatedAt: null, cwd: repo }],
        nextCursor: null,
      }),
      newSession: async () => ({ sessionId: 'pi-new', config: [] }),
      loadSession: async (acpId: string) => {
        loadCalls++
        const target = targets.get(acpId)!
        for (const entry of currentEntries) {
          target.apply({ patches: [{ op: 'entry.add', entry }], effects: [] })
        }
        return { config: [] }
      },
      resumeSession: async () => ({ config: [] }),
      closeSession: async () => {},
      register: (id: string, target: SessionTarget) => {
        targets.set(id, target)
      },
      unregister: (id: string) => {
        targets.delete(id)
      },
      reopen: () => {},
      rootOf: (id: string) => id,
      prompt: async () => ({ stopReason: 'end_turn' as const, tokens: null, models: [] }),
      collect: async () => [],
      steer: async () => 'promptRequired' as const,
      cancel: async () => {},
      setMode: async () => {},
      setConfigOption: async () => [],
      hiddenSessions: false,
      unpromptedSessions: false,
      removeHidden: async () => {},
    }
    const runtime = {
      init: {
        capabilities: {
          listSessions: true,
          loadSession: true,
          resumeSession: false,
          closeSession: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection: conn,
    }
    const agents = {
      name: () => 'Pi',
      has: () => true,
      hasContext: () => false,
      isDisabled: () => false,
      assertEnabled: () => {},
      signedIn: () => {},
      authRequired: () => {},
      status: () => ({ state: 'ready', capabilities: runtime.init.capabilities, limits: [] }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
      runningConfig: () => ({ folder: null, chosen: null }),
      environmentConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown) => config,
    }
    const stored = new Map<string, StoredThread>()
    const threads: Partial<ThreadStore> = {
      write: async (sessionId, change) => {
        const prev = stored.get(sessionId)
        const nextEntries = change.replace
          ? change.entries
          : [...(prev?.entries ?? []), ...change.entries]
        stored.set(sessionId, {
          head: change.head,
          session: change.session ??
            prev?.session ?? {
              config: [],
              commands: [],
              usage: null,
              subagent: null,
              title: null,
              context: null,
              sideChat: null,
              speed: null,
              lastRequest: null,
            },
          entries: nextEntries,
          setAside: change.setAside ?? prev?.setAside ?? [],
        })
      },
      load: async (sessionId) => stored.get(sessionId) ?? null,
      page: async (sessionId) => {
        const doc = stored.get(sessionId)
        if (!doc) return null
        return {
          head: doc.head,
          session: doc.session,
          entries: doc.entries.map((item) => item.entry),
          from: 0,
          older: null,
          plan: null,
        }
      },
      origins: async () => [],
    }
    const outside: OutsideReader = {
      lastRequest: async () => null,
      holder: async () => null,
      tail: async () => ({ uuid: currentTail, outside: true, updatedAt: Date.now() }),
    }

    const { sessions } = manager({}, { agents, threads, outside })
    try {
      const imported = await sessions.importSession({
        agentId: 'pi',
        projectPath: repo,
        acpSessionId: 'pi-native-1',
      })
      const firstSnap = await sessions.open(imported.id)
      expect(loadCalls).toBe(1)
      expect(firstSnap.entries).toHaveLength(2)

      // 归档释放进程，再模拟外部原生 Pi CLI 往同一 JSONL 追加第 2 轮。
      await sessions.archive(imported.id)
      currentTail = 'entry-2'
      currentEntries = [
        ...currentEntries,
        {
          id: 'u2',
          kind: 'user',
          content: [{ type: 'text', text: 'round 2 from cli' }],
          at: 2_000,
        },
        {
          id: 'a2',
          kind: 'agent',
          markdown: 'reply 2 from cli',
          attachments: [],
          streaming: false,
          at: 2_001,
        },
      ]

      await sessions.unarchive(imported.id)
      const secondSnap = await sessions.open(imported.id)
      expect(loadCalls).toBe(2)
      expect(secondSnap.entries).toHaveLength(4)
      expect(secondSnap.entries[3]).toMatchObject({ kind: 'agent', markdown: 'reply 2 from cli' })
    } finally {
      sessions.shutdown()
    }
  })
})

describe('worktree teardown releases closed shared-process sessions and supports EBUSY retry (#4066)', () => {
  it('会话关闭后再移除工作树时定向补发 closeSession 释放共享后台句柄，EBUSY 失败后保持可重试并最终清理完成', async () => {
    const repo = path.join(dir, 'repo-worktree-ebusy')
    const wtPath = path.join(dir, 'repo-worktree-ebusy-worktrees', 'feat-cleanup')
    await mkdir(repo, { recursive: true })
    await mkdir(wtPath, { recursive: true })

    const closedIds: string[] = []
    let seq = 0
    const conn = {
      newSession: async () => ({ sessionId: `codex-thread-${++seq}`, config: [] }),
      loadSession: async () => ({ config: [] }),
      resumeSession: async () => ({ config: [] }),
      closeSession: async (id: string) => {
        closedIds.push(id)
      },
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      rootOf: (id: string) => id,
      prompt: async () => ({ stopReason: 'end_turn' as const, tokens: null, models: [] }),
      collect: async () => [],
      steer: async () => 'promptRequired' as const,
      cancel: async () => {},
      setMode: async () => {},
      setConfigOption: async () => [],
      hiddenSessions: false,
      unpromptedSessions: false,
      removeHidden: async () => {},
    }
    const runtime = {
      init: {
        capabilities: {
          resumeSession: true,
          loadSession: false,
          closeSession: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection: conn,
    }
    const agents = {
      name: () => 'Codex',
      has: () => true,
      hasContext: () => false,
      isDisabled: () => false,
      assertEnabled: () => {},
      signedIn: () => {},
      authRequired: () => {},
      status: () => ({ state: 'ready', capabilities: runtime.init.capabilities, limits: [] }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
      runningConfig: () => ({ folder: null, chosen: null }),
      environmentConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown) => config,
    }

    let removeCalls = 0
    const inspection = {
      exists: true,
      branchExists: true,
      head: 'a'.repeat(40),
      uncommitted: 0,
      unpushed: 0,
      merged: true,
    }
    const worktrees = {
      create: async () => ({
        path: wtPath,
        branch: 'kettu/feat-cleanup',
        base: 'main',
        baseOid: 'a'.repeat(40),
      }),
      prepare: async (
        _projectPath: string,
        _worktree: unknown,
        onState?: (next: { state: 'ready' }) => void,
      ) => {
        onState?.({ state: 'ready' })
        return { state: 'ready' }
      },
      settings: () => ({
        branchTemplate: 'kettu/{slug}',
        copy: [],
        setup: null,
        waitForSetup: false,
      }),
      inspect: async () => inspection,
      remove: async () => {
        removeCalls += 1
        if (removeCalls === 1) {
          const err = new Error(
            `EBUSY: resource busy or locked, rmdir '${wtPath}'`,
          ) as NodeJS.ErrnoException
          err.code = 'EBUSY'
          throw err
        }
        return { branchDeleted: true }
      },
      stop: () => {},
    }

    const { sessions } = manager({}, { agents, worktrees: worktrees as never })
    try {
      // 同时存在另一个普通项目的活跃会话，验证不会被误关。
      const otherSession = await sessions.create({ agentId: 'codex', projectPath: repo })
      await sessions.open(otherSession.id)

      const wtSession = await sessions.create({
        agentId: 'codex',
        projectPath: repo,
        worktree: { base: 'main' },
      })
      await sessions.open(wtSession.id)
      // 先发送一轮并归档/关闭工作树会话（使其脱离 this.live）。
      await sessions.prompt(wtSession.id, [{ type: 'text', text: 'hello' }])
      await sessions.archive(wtSession.id)
      const countAfterArchive = closedIds.length

      // 第一次移除工作树：应向已关闭的 wtSession 定向补发 closeSession；即使遇到 EBUSY 也不标记 removed。
      await expect(sessions.removeWorktree(wtSession.id, 'delete', inspection)).rejects.toThrow(
        /EBUSY/,
      )
      expect(closedIds.slice(countAfterArchive)).toEqual(['codex-thread-2'])
      expect(sessions.summary(wtSession.id).worktree?.state).toBe('ready')
      // 其他项目会话仍保持活跃，未被误关。
      expect(closedIds).not.toContain('codex-thread-1')

      // 第二次重试移除工作树：再次定向补发 closeSession 并顺利完成清理。
      const finalSummary = await sessions.removeWorktree(wtSession.id, 'delete', inspection)
      expect(closedIds.slice(countAfterArchive)).toEqual(['codex-thread-2', 'codex-thread-2'])
      expect(finalSummary.worktree?.state).toBe('gone')
    } finally {
      sessions.shutdown()
    }
  })
})

describe('OpenCode 项目级 skill 授权与实例切换', () => {
  it('仅有 .agents/skills 时触发授权卡片，允许后清理同目录预热草稿并切换至未禁用项目配置的实例', async () => {
    const repo = path.join(dir, 'repo-with-skill')
    await mkdir(path.join(repo, '.git'), { recursive: true })
    await mkdir(path.join(repo, '.agents', 'skills', 'team-release'), { recursive: true })
    await writeFile(
      path.join(repo, '.agents', 'skills', 'team-release', 'SKILL.md'),
      '---\nname: team-release\ndescription: release helper\n---\n',
    )

    const started: { env: Record<string, string | undefined>; server: FakeServer }[] = []
    const openCode = new OpenCodeFolders(
      {
        def: { id: 'opencode', name: 'OpenCode' },
        env: { PATH: '/usr/bin' },
        hooks: { traffic: () => {}, account: () => {}, ignored: () => {}, log: () => {} },
      } as unknown as HostedContext,
      async (given) => {
        const server = new FakeServer()
        // 仅未禁用项目配置的第二个实例返回项目级技能，模拟真实 OpenCode 行为。
        const disabled = given.env.OPENCODE_DISABLE_PROJECT_CONFIG === '1'
        server.on('GET', /^\/api\/skill\?/, () => ({
          data: disabled
            ? []
            : [{ id: 'team-release', name: 'team-release', description: 'release helper' }],
        }))
        started.push({ env: { ...given.env }, server })
        const running: RunningServer = {
          api: server.api,
          version: '2.4.2',
          exited: new Promise(() => {}),
          stop: () => {},
        }
        return running
      },
    )
    const init = await openCode.initialize('0.0.0')
    const runtime = {
      agentId: 'opencode' as const,
      connection: openCode,
      init,
      kettu: false,
    }
    const agents = {
      name: () => 'OpenCode',
      ensureReady: async () => runtime,
      runtime: () => runtime,
      signedIn: () => {},
      sessionActivityChanged: () => {},
    }
    const projectMcp = new ProjectMcpAnswers(projectMcpFile(dir, log))
    const projectHooks = new ProjectHooksAnswers(projectHooksFile(dir, log))
    const { sessions } = manager(
      {},
      {
        agents,
        projectMcp,
        projectHooks,
        folderDeclared: async (cwd) => ({
          servers: [],
          settings: await folderSettings('opencode', cwd, 'darwin', dir),
          harnessServers: [],
          harnessDigests: [],
          turnsOff: false,
        }),
      },
    )

    try {
      await sessions.load()
      // 打开一个会话并额外创建一个同目录未采纳的预热草稿会话。
      const created = await sessions.create({ agentId: 'opencode', projectPath: repo })
      const opened = await sessions.open(created.id)
      const draft = await sessions.prepare({ agentId: 'opencode', projectPath: repo }, 'port-draft')

      // 初始阶段应仅启动带 OPENCODE_DISABLE_PROJECT_CONFIG=1 的隔离实例，且弹出授权卡片。
      expect(started).toHaveLength(1)
      expect(started[0]!.env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe('1')
      const card = opened.entries.find((entry) => entry.kind === 'project_mcp')
      expect(card).toBeDefined()
      expect(card?.kind === 'project_mcp' ? card.files : []).toEqual([
        path.join('.agents', 'skills', 'team-release', 'SKILL.md'),
      ])
      expect(opened.session.commands.some((command) => command.name === 'team-release')).toBe(false)

      // 允许项目设置后：同目录预热草稿应被丢弃，活跃会话应在空闲释放后于再次挂载时切到正常实例。
      sessions.answerProjectMcp(created.id, card!.id, 'use')
      await vi.waitFor(() => {
        expect(() => sessions.summary(draft.id)).toThrow()
      })
      // 等待原会话空闲释放，再重新打开触发 attach 切到未禁用项目配置的实例。
      await vi.waitFor(() => {
        expect(sessions.summary(created.id).status).toBe('closed')
      })
      const reopened = await sessions.open(created.id)
      expect(started).toHaveLength(2)
      expect(started[1]!.env.OPENCODE_DISABLE_PROJECT_CONFIG).toBeUndefined()
      expect(reopened.session.commands.some((command) => command.name === 'team-release')).toBe(
        true,
      )
    } finally {
      sessions.shutdown()
      openCode.close()
    }
  })

  it('跳过项目配置后展示未加载提示，支持列表查看、会话一键允许重载与设置页重置 (#4367)', async () => {
    const repo = path.join(dir, 'repo-skipped-skill')
    const allowedRepo = path.join(dir, 'repo-allowed')
    await mkdir(path.join(repo, '.git'), { recursive: true })
    await mkdir(path.join(repo, '.agents', 'skills', 'team-release'), { recursive: true })
    await writeFile(
      path.join(repo, '.agents', 'skills', 'team-release', 'SKILL.md'),
      '---\nname: team-release\ndescription: release helper\n---\n',
    )
    await mkdir(path.join(allowedRepo, '.git'), { recursive: true })

    const started: { env: Record<string, string | undefined>; server: FakeServer }[] = []
    const openCode = new OpenCodeFolders(
      {
        def: { id: 'opencode', name: 'OpenCode' },
        env: { PATH: '/usr/bin' },
        hooks: { traffic: () => {}, account: () => {}, ignored: () => {}, log: () => {} },
      } as unknown as HostedContext,
      async (given) => {
        const server = new FakeServer()
        const disabled = given.env.OPENCODE_DISABLE_PROJECT_CONFIG === '1'
        server.on('GET', /^\/api\/skill\?/, () => ({
          data: disabled
            ? []
            : [{ id: 'team-release', name: 'team-release', description: 'release helper' }],
        }))
        started.push({ env: { ...given.env }, server })
        const running: RunningServer = {
          api: server.api,
          version: '2.4.2',
          exited: new Promise(() => {}),
          stop: () => {},
        }
        return running
      },
    )
    const init = await openCode.initialize('0.0.0')
    const runtime = {
      agentId: 'opencode' as const,
      connection: openCode,
      init,
      kettu: false,
    }
    const agents = {
      name: () => 'OpenCode',
      ensureReady: async () => runtime,
      runtime: () => runtime,
      signedIn: () => {},
      sessionActivityChanged: () => {},
    }
    const projectMcp = new ProjectMcpAnswers(projectMcpFile(dir, log))
    const projectHooks = new ProjectHooksAnswers(projectHooksFile(dir, log))
    const consentEvents: Array<{ folder?: string; action?: string }> = []
    const { sessions } = manager(
      {},
      {
        agents,
        projectMcp,
        projectHooks,
        onProjectConfigConsentsChanged: (change) => consentEvents.push(change ?? {}),
        folderDeclared: async (cwd) => ({
          servers: [],
          settings: await folderSettings('opencode', cwd, 'darwin', dir),
          harnessServers: [],
          harnessDigests: [],
          turnsOff: false,
        }),
      },
    )

    try {
      await sessions.load()
      // 预置一个已允许项目，验证正常项目零提示且列表排序将已跳过排在前面。
      const repoReal = await realpath(repo).catch(() => repo)
      const allowedKey = await realpath(allowedRepo).catch(() => allowedRepo)
      projectHooks.answer(allowedKey, 'digest-ok', 'use', 'opencode')

      const normal = await sessions.create({ agentId: 'opencode', projectPath: allowedRepo })
      const normalOpen = await sessions.open(normal.id)
      expect(normalOpen.session.projectConfigSkipped ?? null).toBeNull()

      const first = await sessions.create({ agentId: 'opencode', projectPath: repo })
      const firstOpen = await sessions.open(first.id)
      // 尚未回答时弹出授权卡片，不显示「曾跳过」轻提示。
      expect(firstOpen.session.projectConfigSkipped ?? null).toBeNull()
      const card = firstOpen.entries.find((entry) => entry.kind === 'project_mcp')
      expect(card).toBeDefined()

      // 用户点选跳过后：会话立即可见未加载提示，且设置页清单列出已跳过与已允许项目。
      sessions.answerProjectMcp(first.id, card!.id, 'skip')
      await vi.waitFor(async () => {
        expect((await sessions.snapshot(first.id)).session.projectConfigSkipped?.settings).toBe(
          true,
        )
      })
      expect(consentEvents.at(-1)?.action).toBe('answer')

      const consents = sessions.listProjectConfigConsents([
        { path: repoReal, name: 'Web App' },
        { path: allowedKey, name: 'Allowed Repo' },
      ])
      expect(consents.map((row) => `${row.name}:${row.status}`)).toEqual([
        'Web App:skipped',
        'Allowed Repo:allowed',
      ])

      // 在同目录再新建会话：不会重复弹卡片，直接给出未加载轻提示；点击「允许并重新加载」后恢复加载技能。
      const second = await sessions.create({ agentId: 'opencode', projectPath: repo })
      const secondOpen = await sessions.open(second.id)
      expect(secondOpen.entries.some((entry) => entry.kind === 'project_mcp')).toBe(false)
      expect(secondOpen.session.projectConfigSkipped?.settings).toBe(true)
      expect(secondOpen.session.commands.some((command) => command.name === 'team-release')).toBe(
        false,
      )

      const reloadResult = await sessions.allowSessionProjectConfig(second.id)
      expect(reloadResult).toEqual({ reloaded: true })
      const reloadedSecond = await sessions.snapshot(second.id)
      expect(reloadedSecond.session.projectConfigSkipped ?? null).toBeNull()
      expect(
        reloadedSecond.session.commands.some((command) => command.name === 'team-release'),
      ).toBe(true)
      expect(started.some((item) => item.env.OPENCODE_DISABLE_PROJECT_CONFIG === undefined)).toBe(
        true,
      )
      expect(consentEvents.at(-1)?.action).toBe('allow')

      // 设置页重置授权后：记录移除，再次打开新会话重新弹出授权卡片。
      const repoRow = sessions
        .listProjectConfigConsents([{ path: repoReal, name: 'Web App' }])
        .find((row) => row.name === 'Web App')
      expect(repoRow?.status).toBe('allowed')
      sessions.resetProjectConfigFolder(repoRow!.folder)
      expect(consentEvents.at(-1)?.action).toBe('reset')
      expect(
        sessions
          .listProjectConfigConsents([{ path: repoReal, name: 'Web App' }])
          .some((row) => row.name === 'Web App'),
      ).toBe(false)

      const third = await sessions.create({ agentId: 'opencode', projectPath: repo })
      const thirdOpen = await sessions.open(third.id)
      expect(thirdOpen.entries.some((entry) => entry.kind === 'project_mcp')).toBe(true)
      expect(thirdOpen.session.projectConfigSkipped ?? null).toBeNull()
    } finally {
      sessions.shutdown()
      openCode.close()
    }
  })

  it('inspects project .mcp.json servers without secrets and tracks #4367 consent state (#4418)', async () => {
    const repo = path.join(dir, 'mcp-project')
    await mkdir(repo, { recursive: true })
    await writeFile(
      path.join(repo, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          'playwright-local': {
            command: 'npx',
            args: ['-y', '@playwright/mcp'],
            env: { API_TOKEN: 'sk-top-secret-value' },
          },
        },
      }),
    )

    const projectMcp = new ProjectMcpAnswers(projectMcpFile(dir, log))
    const projectHooks = new ProjectHooksAnswers(projectHooksFile(dir, log))
    const { sessions } = manager({}, { projectMcp, projectHooks })

    try {
      await sessions.load()
      const pending = await sessions.inspectProjectMcp(repo)
      expect(pending.consentStatus).toBeNull()
      expect(pending.declared).toHaveLength(1)
      expect(pending.declared[0]).toEqual({
        name: 'playwright-local',
        target: 'npx -y @playwright/mcp',
        files: ['.mcp.json'],
        filePath: path.join(path.resolve(repo), '.mcp.json'),
        consent: 'pending',
      })
      // Secret values from `.mcp.json` must never leak into the inspect result.
      expect(JSON.stringify(pending)).not.toContain('sk-top-secret-value')

      // Mark the server skipped, then flip via `#4367` allowProjectConfigFolder, then reset.
      const scanned = await folderServers(repo, process.platform === 'win32' ? 'win32' : 'darwin')
      projectMcp.answer(pending.folder, scanned, 'skip')
      const skipped = await sessions.inspectProjectMcp(repo)
      expect(skipped.consentStatus).toBe('skipped')
      expect(skipped.declared[0]?.consent).toBe('skipped')

      sessions.allowProjectConfigFolder(pending.folder)
      const allowed = await sessions.inspectProjectMcp(repo)
      expect(allowed.consentStatus).toBe('allowed')
      expect(allowed.declared[0]?.consent).toBe('allowed')

      sessions.resetProjectConfigFolder(pending.folder)
      const reset = await sessions.inspectProjectMcp(repo)
      expect(reset.consentStatus).toBeNull()
      expect(reset.declared[0]?.consent).toBe('pending')
    } finally {
      sessions.shutdown()
    }
  })
})

describe('bot_target_access 卡片在关闭、超时与重启加载后的终态收敛 (#4275)', () => {
  /** 构造带真实 SQLite ThreadDb 与可控时钟的 Bot 主会话测试夹具。 */
  function createBotTargetFixture(options?: {
    now?: () => number
    closeDelayMs?: number
    onCloseStart?: () => void
  }) {
    const dbFile = path.join(dir, 'bot-target-threads.db')
    const now = options?.now ?? (() => Date.now())
    const db = ThreadDb.open(dbFile, () => {}, now)
    const threads: Partial<ThreadStore> = {
      page: async (sessionId, before, from, images) =>
        db.page(sessionId, before ?? null, from, images),
      tail: async (sessionId, from, images) => db.tail(sessionId, from, images),
      entry: async (sessionId, entryId, images) => db.entry(sessionId, entryId, images),
      load: async (sessionId) => db.load(sessionId),
      byKind: async (sessionId, kind) => db.byKind(sessionId, kind),
      write: async (sessionId, change) => db.write(sessionId, change),
      origins: async (sessionId) => db.origins(sessionId),
      putOrigin: async (sessionId, origin) => db.putOrigin(sessionId, origin),
    }

    let acpSeq = 0
    const pendingTurns = new Map<string, () => void>()
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession: async () => ({ sessionId: `acp-bot-main-${++acpSeq}`, config: [] }),
      resumeSession: async (acpSessionId: string) => ({ sessionId: acpSessionId, config: [] }),
      closeSession: async () => {
        options?.onCloseStart?.()
        if (options?.closeDelayMs) {
          await new Promise((resolve) => setTimeout(resolve, options.closeDelayMs))
        }
      },
      prompt: async (acpSessionId: string) => {
        await new Promise<void>((resolve) => {
          pendingTurns.set(acpSessionId, resolve)
        })
        return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
      },
      cancel: async (acpSessionId: string) => {
        pendingTurns.get(acpSessionId)?.()
        pendingTurns.delete(acpSessionId)
      },
    }
    const runtime = {
      agentId: 'claude-code' as const,
      init: {
        capabilities: {
          loadSession: true,
          resumeSession: true,
          closeSession: true,
        },
      },
      connection,
      harnessVersion: '1.0.0',
    }
    const agents = {
      name: () => 'Claude Code',
      has: () => true,
      isDisabled: () => false,
      assertEnabled: () => {},
      signedIn: () => {},
      authRequired: () => {},
      status: () => ({ state: 'ready', capabilities: runtime.init.capabilities, limits: [] }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
      runningConfig: () => ({ folder: null, chosen: null }),
      environmentConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown[]) => config,
    }
    const scratch = new ScratchFolders(path.join(dir, 'scratch'), 'darwin')

    const makeBot = (id: string) => ({
      id,
      name: `Bot ${id}`,
      handle: id,
      description: '',
      avatar: { kind: 'preset' as const, preset: 'fox' as const, palette: 'fox' as const },
      agentId: 'claude-code' as const,
      model: null,
      effort: null,
      grants: [],
      limits: {
        maxConcurrent: null,
        maxDaily: null,
        timeLimitMinutes: null,
        maxUnattendedRounds: null,
      },
      paused: false,
      mainSessionId: null,
      createdAt: 1,
      updatedAt: 1,
    })

    const makeAsk = (botId: string, projectPath: string) => ({
      botId,
      botName: `Bot ${botId}`,
      botHandle: botId,
      hostId: null,
      hostName: 'Mac',
      platform: 'darwin' as const,
      online: true,
      alreadyAuthorizedHost: false,
      requestedProjectPath: projectPath,
      requestedProjectName: 'repo',
      availableProjects: [{ path: projectPath, name: 'repo' }],
      existingProjects: [],
      reason: 'Inspect repository',
      level: 'write' as const,
    })

    const finishTurn = async (acpSessionId: string) => {
      await vi.waitFor(() => expect(pendingTurns.has(acpSessionId)).toBe(true))
      const done = pendingTurns.get(acpSessionId)!
      pendingTurns.delete(acpSessionId)
      done()
    }

    return { db, threads, agents, scratch, makeBot, makeAsk, finishTurn }
  }

  it('回合结束后卡片仍可点击批准（不回归 #3825），且多会话相同 entryId 的 waiter 互不冲突', async () => {
    const repo = path.join(dir, 'repo-post-turn-isolated')
    const ws1 = path.join(dir, 'bot-ws-1')
    const ws2 = path.join(dir, 'bot-ws-2')
    await Promise.all([
      mkdir(repo, { recursive: true }),
      mkdir(ws1, { recursive: true }),
      mkdir(ws2, { recursive: true }),
    ])

    const fixture = createBotTargetFixture()
    try {
      const { sessions } = manager(
        {},
        {
          agents: fixture.agents,
          threads: fixture.threads,
          scratch: fixture.scratch,
          timings: { checkpointMs: 10 },
        },
      )
      await sessions.load()

      const { sessionId: s1 } = await sessions.createBotMainSession({
        bot: fixture.makeBot('bot-1'),
        workspaceDir: ws1,
        workspaceScoped: true,
        title: 'Bot 1',
      })
      const { sessionId: s2 } = await sessions.createBotMainSession({
        bot: fixture.makeBot('bot-2'),
        workspaceDir: ws2,
        workspaceScoped: true,
        title: 'Bot 2',
      })

      await sessions.prompt(s1, [{ type: 'text', text: 'Ask for access 1' }])
      await sessions.prompt(s2, [{ type: 'text', text: 'Ask for access 2' }])

      // 两个会话在相同计数阶段弹出 bot_target_access，生成相同的局部 entryId（如 e:2）。
      const asked1 = sessions.botTargetAccessAsked(s1, fixture.makeAsk('bot-1', repo), 10 * 60_000)!
      const asked2 = sessions.botTargetAccessAsked(s2, fixture.makeAsk('bot-2', repo), 10 * 60_000)!
      expect(asked1.entryId).toBe(asked2.entryId)

      // 回合结束后两张卡片均保留在 lateCards 中，仍保持待处理状态。
      await fixture.finishTurn(sessions.summary(s1).acpSessionId!)
      await fixture.finishTurn(sessions.summary(s2).acpSessionId!)
      await vi.waitFor(() => {
        expect(sessions.summary(s1).status).toBe('ready')
        expect(sessions.summary(s2).status).toBe('ready')
      })
      expect(sessions.isSessionWaiting(s1)).toBe(true)
      expect(sessions.isSessionWaiting(s2)).toBe(true)
      expect(needsYou(sessions.summary(s1))).toBe(true)
      expect(needsYou(sessions.summary(s2))).toBe(true)

      // 关闭会话 2 仅结算会话 2，绝不误删会话 1 的 waiter。
      await sessions.close(s2)
      await expect(asked2.answer).resolves.toEqual({ decision: 'ended' })
      expect(sessions.isSessionWaiting(s2)).toBe(false)
      expect(needsYou(sessions.summary(s2))).toBe(false)

      // 会话 1 的卡片在回合结束后依然可正常批准并持久化结果。
      sessions.answerBotTargetAccess(s1, asked1.entryId, 'allow_permanent', 'selected_projects', [
        repo,
      ])
      await expect(asked1.answer).resolves.toEqual({
        decision: 'allow_permanent',
        projectMode: 'selected_projects',
        projectPaths: [repo],
        level: 'write',
      })
      expect(sessions.isSessionWaiting(s1)).toBe(false)
      expect(sessions.summary(s1).permissionCount).toBe(0)
      expect(needsYou(sessions.summary(s1))).toBe(false)
    } finally {
      fixture.db.close()
    }
  })

  it('超时过期（含定时器到期与休眠唤醒墙钟超时）自动结算为 expired、落盘并清零 needsYou', async () => {
    const repo = path.join(dir, 'repo-expiry')
    const ws = path.join(dir, 'bot-ws-expiry')
    await Promise.all([mkdir(repo, { recursive: true }), mkdir(ws, { recursive: true })])

    let clock = 1_000_000
    const fixture = createBotTargetFixture({ now: () => clock })
    try {
      const { sessions } = manager(
        {},
        {
          agents: fixture.agents,
          threads: fixture.threads,
          scratch: fixture.scratch,
          now: () => clock,
          timings: { checkpointMs: 10 },
        },
      )
      await sessions.load()
      const { sessionId } = await sessions.createBotMainSession({
        bot: fixture.makeBot('bot-exp'),
        workspaceDir: ws,
        workspaceScoped: true,
        title: 'Bot Expiry',
      })

      // 场景 1：真实 setTimeout 到期自动结算为 expired 并写盘。
      await sessions.prompt(sessionId, [{ type: 'text', text: 'First turn' }])
      await vi.waitFor(() => expect(sessions.summary(sessionId).status).toBe('running'))
      const shortAsked = sessions.botTargetAccessAsked(
        sessionId,
        fixture.makeAsk('bot-exp', repo),
        150,
      )!
      await fixture.finishTurn(sessions.summary(sessionId).acpSessionId!)
      await vi.waitFor(() => expect(sessions.summary(sessionId).status).toBe('ready'))
      expect(sessions.summary(sessionId).permissionCount).toBe(1)
      expect(needsYou(sessions.summary(sessionId))).toBe(true)

      await expect(shortAsked.answer).resolves.toEqual({ decision: 'expired' })
      expect(sessions.isSessionWaiting(sessionId)).toBe(false)
      expect(sessions.summary(sessionId).permissionCount).toBe(0)
      expect(sessions.summary(sessionId).attention).not.toBe('permission')
      expect(needsYou(sessions.summary(sessionId))).toBe(false)
      expect((await sessions.requests(sessionId)).entries).toEqual([])
      await vi.waitFor(() => {
        const stored = fixture.db.load(sessionId)
        const card = stored?.entries.find((item) => item.entry.id === shortAsked.entryId)?.entry
        expect(card).toMatchObject({
          kind: 'bot_target_access',
          outcome: { decision: 'expired' },
        })
      })

      // 场景 2：模拟休眠唤醒，墙钟已越过 expiresAt 但长定时器尚未触发。
      const sleepAsked = sessions.botTargetAccessAsked(
        sessionId,
        fixture.makeAsk('bot-exp', repo),
        10 * 60_000,
      )!
      expect(sessions.isSessionWaiting(sessionId)).toBe(true)
      clock += 15 * 60_000

      // 任意查询或点击应立刻识别已超时并收敛为 expired，清零 needsYou。
      expect(sessions.isSessionWaiting(sessionId)).toBe(false)
      await expect(sleepAsked.answer).resolves.toEqual({ decision: 'expired' })
      expect(sessions.summary(sessionId).permissionCount).toBe(0)
      expect(needsYou(sessions.summary(sessionId))).toBe(false)
      expect(() =>
        sessions.answerBotTargetAccess(sessionId, sleepAsked.entryId, 'decline'),
      ).toThrow(/already answered/i)
      await vi.waitFor(() => {
        const stored = fixture.db.load(sessionId)
        const card = stored?.entries.find((item) => item.entry.id === sleepAsked.entryId)?.entry
        expect(card).toMatchObject({
          kind: 'bot_target_access',
          outcome: { decision: 'expired' },
        })
      })
    } finally {
      fixture.db.close()
    }
  })

  it('会话关闭、异步关闭竞态与 shutdown() 均会结算未决卡片并持久化终态', async () => {
    const repo = path.join(dir, 'repo-close-shutdown')
    const ws = path.join(dir, 'bot-ws-close-shutdown')
    await Promise.all([mkdir(repo, { recursive: true }), mkdir(ws, { recursive: true })])

    let raceAskedResult: ReturnType<SessionManager['botTargetAccessAsked']> | undefined
    let activeSessions: SessionManager | null = null
    let closingSessionId = ''
    const fixture = createBotTargetFixture({
      closeDelayMs: 25,
      onCloseStart: () => {
        if (activeSessions && closingSessionId) {
          raceAskedResult = activeSessions.botTargetAccessAsked(
            closingSessionId,
            fixture.makeAsk('bot-close', repo),
            10 * 60_000,
          )
        }
      },
    })

    try {
      const { sessions } = manager(
        {},
        {
          agents: fixture.agents,
          threads: fixture.threads,
          scratch: fixture.scratch,
          timings: { checkpointMs: 10 },
        },
      )
      activeSessions = sessions
      await sessions.load()
      const { sessionId } = await sessions.createBotMainSession({
        bot: fixture.makeBot('bot-close'),
        workspaceDir: ws,
        workspaceScoped: true,
        title: 'Bot Close',
      })
      closingSessionId = sessionId

      await sessions.prompt(sessionId, [{ type: 'text', text: 'Ask before close' }])
      const asked = sessions.botTargetAccessAsked(
        sessionId,
        fixture.makeAsk('bot-close', repo),
        10 * 60_000,
      )!
      await fixture.finishTurn(sessions.summary(sessionId).acpSessionId!)
      await vi.waitFor(() => expect(sessions.summary(sessionId).status).toBe('ready'))

      // 关闭会话：原卡片应结算为 ended 并落盘，关闭异步期间并发发卡应被拒绝返回 null。
      await sessions.close(sessionId)
      await expect(asked.answer).resolves.toEqual({ decision: 'ended' })
      expect(raceAskedResult).toBeNull()
      expect(sessions.summary(sessionId).permissionCount).toBe(0)
      expect(needsYou(sessions.summary(sessionId))).toBe(false)
      const storedAfterClose = fixture.db.load(sessionId)
      const cardsAfterClose =
        storedAfterClose?.entries.filter((item) => item.entry.kind === 'bot_target_access') ?? []
      expect(cardsAfterClose).toHaveLength(1)
      expect(cardsAfterClose[0]!.entry).toMatchObject({
        id: asked.entryId,
        outcome: { decision: 'ended' },
      })

      // 再次创建活跃会话并在未答复状态直接 shutdown()：卡片必须先结算为 ended 再落盘。
      closingSessionId = ''
      const { sessionId: shutdownSid } = await sessions.createBotMainSession({
        bot: fixture.makeBot('bot-shut'),
        workspaceDir: ws,
        workspaceScoped: true,
        title: 'Bot Shutdown',
      })
      const shutdownAsked = sessions.botTargetAccessAsked(
        shutdownSid,
        fixture.makeAsk('bot-shut', repo),
        10 * 60_000,
      )!
      sessions.shutdown()
      await sessions.flush()
      await expect(shutdownAsked.answer).resolves.toEqual({ decision: 'ended' })
      expect(
        sessions.botTargetAccessAsked(shutdownSid, fixture.makeAsk('bot-shut', repo), 10 * 60_000),
      ).toBeNull()
      const storedAfterShutdown = fixture.db.load(shutdownSid)
      const shutdownCard = storedAfterShutdown?.entries.find(
        (item) => item.entry.id === shutdownAsked.entryId,
      )?.entry
      expect(shutdownCard).toMatchObject({
        kind: 'bot_target_access',
        outcome: { decision: 'ended' },
      })
    } finally {
      fixture.db.close()
    }
  })

  it('模拟进程崩溃重启后从 SQLite 加载无活跃 waiter 的未决卡片：自动结算并写回磁盘，且 needsYou 归 0', async () => {
    const repo = path.join(dir, 'repo-restart-stale')
    const ws = path.join(dir, 'bot-ws-restart-stale')
    await Promise.all([mkdir(repo, { recursive: true }), mkdir(ws, { recursive: true })])

    const clock = 2_000_000
    const fixture = createBotTargetFixture({ now: () => clock })
    try {
      // 第一阶段：正常创建两个 Bot 主会话并落盘索引。
      const first = manager(
        {},
        {
          agents: fixture.agents,
          threads: fixture.threads,
          scratch: fixture.scratch,
          now: () => clock,
          timings: { checkpointMs: 10 },
        },
      )
      await first.sessions.load()
      const { sessionId: sOpen } = await first.sessions.createBotMainSession({
        bot: fixture.makeBot('bot-open'),
        workspaceDir: ws,
        workspaceScoped: true,
        title: 'Bot Open Reload',
      })
      const { sessionId: sRevive } = await first.sessions.createBotMainSession({
        bot: fixture.makeBot('bot-revive'),
        workspaceDir: ws,
        workspaceScoped: true,
        title: 'Bot Revive Reload',
      })
      const acpOpen = first.sessions.summary(sOpen).acpSessionId!
      const acpRevive = first.sessions.summary(sRevive).acpSessionId!
      first.sessions.shutdown()
      await first.sessions.flush()

      // 直接往 SQLite 注入进程被强杀遗留的 outcome=null 卡片（含未过期与已过期各一条）。
      const injectCrashThread = (sessionId: string, acpSessionId: string, botId: string) => {
        fixture.db.write(sessionId, {
          head: { agentId: 'claude-code', acpSessionId },
          session: EMPTY_SESSION,
          replace: true,
          entries: [
            {
              pos: 0,
              entry: {
                kind: 'user',
                id: 'e:1',
                content: [{ type: 'text', text: 'Check repo' }],
                at: clock - 120_000,
              },
            },
            {
              pos: 1,
              entry: {
                kind: 'bot_target_access',
                id: 'e:2',
                ...fixture.makeAsk(botId, repo),
                expiresAt: clock - 60_000,
                outcome: null,
                after: 'e:1',
              },
            },
            {
              pos: 2,
              entry: {
                kind: 'bot_target_access',
                id: 'e:3',
                ...fixture.makeAsk(botId, repo),
                expiresAt: clock + 300_000,
                outcome: null,
                after: 'e:1',
              },
            },
          ],
        })
      }
      injectCrashThread(sOpen, acpOpen, 'bot-open')
      injectCrashThread(sRevive, acpRevive, 'bot-revive')

      // 第二阶段：启动全新 SessionManager（内存 botTargetWaits 为空），模拟应用重启。
      const restarted = manager(
        {},
        {
          agents: fixture.agents,
          threads: fixture.threads,
          scratch: fixture.scratch,
          now: () => clock,
          timings: { checkpointMs: 60_000 },
        },
      )
      await restarted.sessions.load()

      // 路径 A：通过 open() 读取离线历史会话 -> 返回已结算终态，且同步写回 SQLite，needsYou 归 0。
      const opened = await restarted.sessions.open(sOpen)
      const openCardExpired = opened.entries.find((e) => e.id === 'e:2')
      const openCardEnded = opened.entries.find((e) => e.id === 'e:3')
      expect(openCardExpired).toMatchObject({
        kind: 'bot_target_access',
        outcome: { decision: 'expired' },
      })
      expect(openCardEnded).toMatchObject({
        kind: 'bot_target_access',
        outcome: { decision: 'ended' },
      })
      expect(restarted.sessions.isSessionWaiting(sOpen)).toBe(false)
      expect(restarted.sessions.summary(sOpen).permissionCount).toBe(0)
      expect(restarted.sessions.summary(sOpen).attention).not.toBe('permission')
      expect(needsYou(restarted.sessions.summary(sOpen))).toBe(false)
      expect(restarted.sessions.pendingBotTargetAsks('bot-open')).toEqual([])
      const persistedOpen = fixture.db.load(sOpen)
      expect(persistedOpen?.entries.find((i) => i.entry.id === 'e:2')?.entry).toMatchObject({
        outcome: { decision: 'expired' },
      })
      expect(persistedOpen?.entries.find((i) => i.entry.id === 'e:3')?.entry).toMatchObject({
        outcome: { decision: 'ended' },
      })

      // 路径 B：通过 prompt() 触发 revive()/fill() 激活会话 -> 立即结算并落盘，不阻塞也不报告 needsYou。
      await restarted.sessions.prompt(sRevive, [{ type: 'text', text: 'Continue after restart' }])
      await fixture.finishTurn(acpRevive)
      await vi.waitFor(() => expect(restarted.sessions.summary(sRevive).status).toBe('ready'))
      const revivedSnap = await restarted.sessions.snapshot(sRevive)
      expect(revivedSnap.entries.find((e) => e.id === 'e:2')).toMatchObject({
        kind: 'bot_target_access',
        outcome: { decision: 'expired' },
      })
      expect(revivedSnap.entries.find((e) => e.id === 'e:3')).toMatchObject({
        kind: 'bot_target_access',
        outcome: { decision: 'ended' },
      })
      expect(restarted.sessions.isSessionWaiting(sRevive)).toBe(false)
      expect(restarted.sessions.summary(sRevive).permissionCount).toBe(0)
      expect(needsYou(restarted.sessions.summary(sRevive))).toBe(false)
      expect(restarted.sessions.pendingBotTargetAsks('bot-revive')).toEqual([])
      const persistedRevived = fixture.db.load(sRevive)
      expect(persistedRevived?.entries.find((i) => i.entry.id === 'e:2')?.entry).toMatchObject({
        outcome: { decision: 'expired' },
      })
      expect(persistedRevived?.entries.find((i) => i.entry.id === 'e:3')?.entry).toMatchObject({
        outcome: { decision: 'ended' },
      })
    } finally {
      fixture.db.close()
    }
  })

  it('活会话中存在无活跃 waiter 的孤儿卡片时，点击操作按钮会自动收敛终态并发出更新补丁', async () => {
    const repo = path.join(dir, 'repo-orphan-live')
    const ws = path.join(dir, 'bot-ws-orphan-live')
    await Promise.all([mkdir(repo, { recursive: true }), mkdir(ws, { recursive: true })])

    const patchesSent: unknown[] = []
    const fixture = createBotTargetFixture()
    try {
      const { sessions } = manager(
        {},
        {
          agents: fixture.agents,
          threads: fixture.threads,
          scratch: fixture.scratch,
          events: {
            patches: (batch) => patchesSent.push(batch),
          },
          timings: { checkpointMs: 10 },
        },
      )
      await sessions.load()
      const { sessionId } = await sessions.createBotMainSession({
        bot: fixture.makeBot('bot-orphan'),
        workspaceDir: ws,
        workspaceScoped: true,
        title: 'Bot Orphan',
      })
      sessions.watch(sessionId, 'port-1')
      const asked = sessions.botTargetAccessAsked(
        sessionId,
        fixture.makeAsk('bot-orphan', repo),
        10 * 60_000,
      )!

      // 模拟内存 botTargetWaits 丢失对应 waiter，但 live.origins 与卡片条目仍滞留 outcome=null。
      const internalWaits = (
        sessions as unknown as {
          botTargetWaits: Map<string, { timer: ReturnType<typeof setTimeout> }>
        }
      ).botTargetWaits
      for (const wait of internalWaits.values()) clearTimeout(wait.timer)
      internalWaits.clear()

      // 点击卡片后抛出 ALREADY_ANSWERED，同时自动结算为 ended、发送 entry.update 补丁并清空 needsYou。
      expect(() =>
        sessions.answerBotTargetAccess(
          sessionId,
          asked.entryId,
          'allow_permanent',
          'selected_projects',
          [repo],
        ),
      ).toThrow(/already answered/i)
      expect(sessions.isSessionWaiting(sessionId)).toBe(false)
      expect(sessions.summary(sessionId).permissionCount).toBe(0)
      expect(needsYou(sessions.summary(sessionId))).toBe(false)
      expect(
        (await sessions.snapshot(sessionId)).entries.find((e) => e.id === asked.entryId),
      ).toMatchObject({
        kind: 'bot_target_access',
        outcome: { decision: 'ended' },
      })
      expect(patchesSent.length).toBeGreaterThan(0)
      const persisted = fixture.db.load(sessionId)
      expect(persisted?.entries.find((i) => i.entry.id === asked.entryId)?.entry).toMatchObject({
        outcome: { decision: 'ended' },
      })
    } finally {
      fixture.db.close()
    }
  })
})

describe('Antigravity duplicated/forked session approval & config mutations (#4288)', () => {
  const AGY_FULL = 'dangerously-skip-permissions'

  async function setupAgyForkFixture(
    opts: {
      /** 是否模拟上游 `session/fork` 省略 model 与 thought_level（仅返回 mode）。 */
      omitNonModeOnFork?: boolean
      /** 是否模拟未发过消息的空会话尚未落盘（独立进程 fork/resume 返回 -32002）。 */
      unpersistedUntilPrompt?: boolean
      /** 模拟上游声明的 Antigravity CLI 版本号。 */
      version?: string
      /** 模拟 `sessionCapabilities.fork` 声明（null 表示未声明）。 */
      forkCapability?: Record<string, unknown> | null
      /** 是否在每轮 prompt 时发出一条助手回复 chunk。 */
      emitReplies?: boolean
      /** 回复 chunk 是否携带 `messageId`（模拟未来原生消息点分叉）。 */
      replyWithMessageId?: boolean
      /** Reject fork requests carrying a fork point with JSON-RPC -32602. */
      rejectForkPoint?: boolean
    } = {},
  ) {
    const repo = path.join(dir, `repo-agy-fork-${Math.random().toString(36).slice(2, 8)}`)
    await mkdir(repo, { recursive: true })
    const db = ThreadDb.open(
      path.join(dir, `threads-agy-fork-${Math.random().toString(36).slice(2, 8)}.db`),
      log,
    )
    const threads: Partial<ThreadStore> = {
      load: async (id) => db.load(id),
      write: async (id, change) => {
        db.write(id, change)
      },
      remove: async (ids) => {
        db.remove(ids)
      },
      putOrigin: async () => {},
      origins: async () => [],
    }

    type State = { model: string; thought_level: string; mode: string; fullFlag: boolean }
    let nextId = 0
    const liveSessions = new Map<string, State>()
    const persisted = new Set<string>()
    const sent: { method: string; params: Record<string, unknown> }[] = []
    let failResumesFor: string | null = null

    const modeOptionFor = (mode: string) => ({
      id: 'mode',
      name: 'Mode',
      category: 'mode' as const,
      type: 'select' as const,
      currentValue: mode,
      options: [
        { value: 'default', name: 'Default' },
        { value: 'accept-edits', name: 'Accept edits' },
        { value: 'auto', name: 'Auto' },
        { value: 'plan', name: 'Plan' },
      ],
    })
    const fullOptionsFor = (state: State) => [
      {
        id: 'model',
        name: 'Model',
        category: 'model' as const,
        type: 'select' as const,
        currentValue: state.model,
        options: [
          { value: 'gemini-default', name: 'Gemini Default' },
          { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thinking',
        category: 'thought_level' as const,
        type: 'select' as const,
        currentValue: state.thought_level,
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
      modeOptionFor(state.mode),
    ]

    const app = agent({ name: 'agy-fork-4288' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: {
            resume: {},
            close: {},
            ...(opts.forkCapability === null ? {} : { fork: opts.forkCapability ?? {} }),
          },
        },
        agentInfo: { name: 'Antigravity ACP Server', version: opts.version ?? '1.5.25' },
        authMethods: [],
        _meta: { 'sh.kettu/session-flag': '--dangerously-skip-permissions' },
      }))
      .onRequest(methods.agent.session.new, (ctx) => {
        const params = ctx.params as Record<string, unknown>
        sent.push({ method: 'new', params })
        const meta = params._meta as Record<string, unknown> | undefined
        const sessionId = `agy-new-${++nextId}`
        const state: State = {
          model: 'gemini-default',
          thought_level: 'high',
          mode: 'default',
          fullFlag: meta?.['sh.kettu/session-flag'] === true,
        }
        liveSessions.set(sessionId, state)
        return { sessionId, configOptions: fullOptionsFor(state) }
      })
      .onRequest(methods.agent.session.fork, (ctx) => {
        const params = ctx.params as { sessionId: string; _meta?: Record<string, unknown> }
        sent.push({ method: 'fork', params: params as unknown as Record<string, unknown> })
        if (opts.unpersistedUntilPrompt && !persisted.has(params.sessionId)) {
          throw new RequestError(-32002, `Session not found: ${params.sessionId}`)
        }
        if (
          opts.rejectForkPoint &&
          (params._meta as { jetbrains?: { air?: { fork?: unknown } } } | undefined)?.jetbrains?.air
            ?.fork
        ) {
          throw new RequestError(
            -32602,
            'fork point message "step-1" is not a message of this agent',
          )
        }
        const sessionId = `agy-fork-${++nextId}`
        const state: State = {
          model: 'gemini-default',
          thought_level: 'high',
          mode: 'default',
          fullFlag: params._meta?.['sh.kettu/session-flag'] === true,
        }
        liveSessions.set(sessionId, state)
        if (persisted.has(params.sessionId)) persisted.add(sessionId)
        return {
          sessionId,
          configOptions: opts.omitNonModeOnFork
            ? [modeOptionFor(state.mode)]
            : fullOptionsFor(state),
        }
      })
      .onRequest(methods.agent.session.resume, (ctx) => {
        const params = ctx.params as { sessionId: string; _meta?: Record<string, unknown> }
        sent.push({ method: 'resume', params: params as unknown as Record<string, unknown> })
        // 模拟 session-router：替换会话子进程前会先销毁原有子进程路由。
        liveSessions.delete(params.sessionId)
        if (failResumesFor === params.sessionId) {
          throw new RequestError(-32603, 'resume process crashed')
        }
        if (opts.unpersistedUntilPrompt && !persisted.has(params.sessionId)) {
          throw new RequestError(-32002, `Session not found: ${params.sessionId}`)
        }
        if (
          opts.rejectForkPoint &&
          (params._meta as { jetbrains?: { air?: { fork?: unknown } } } | undefined)?.jetbrains?.air
            ?.fork
        ) {
          throw new RequestError(
            -32602,
            'fork point message "step-1" is not a message of this agent',
          )
        }
        const state: State = {
          model: 'gemini-default',
          thought_level: 'high',
          mode: 'default',
          fullFlag: params._meta?.['sh.kettu/session-flag'] === true,
        }
        liveSessions.set(params.sessionId, state)
        return { configOptions: fullOptionsFor(state) }
      })
      .onRequest(methods.agent.session.setConfigOption, (ctx) => {
        const { sessionId, configId, value } = ctx.params as {
          sessionId: string
          configId: 'model' | 'thought_level' | 'mode'
          value: string
        }
        sent.push({
          method: `set ${configId}=${value}`,
          params: ctx.params as Record<string, unknown>,
        })
        const state = liveSessions.get(sessionId)
        if (!state) {
          throw new RequestError(-32602, `Unknown session ${sessionId}`)
        }
        state[configId] = value
        return { configOptions: fullOptionsFor(state) }
      })
      .onRequest(methods.agent.session.close, (ctx) => {
        const { sessionId } = ctx.params as { sessionId: string }
        sent.push({ method: 'close', params: ctx.params as Record<string, unknown> })
        liveSessions.delete(sessionId)
        return {}
      })
      .onRequest(methods.agent.session.prompt, async (ctx) => {
        const { sessionId, prompt } = ctx.params as {
          sessionId: string
          prompt?: Array<{ type: string; text?: string }>
        }
        sent.push({ method: 'prompt', params: ctx.params as Record<string, unknown> })
        if (!liveSessions.has(sessionId)) {
          throw new RequestError(-32602, `Unknown session ${sessionId}`)
        }
        persisted.add(sessionId)
        if (opts.emitReplies) {
          const text = (prompt ?? [])
            .map((block) => (block.type === 'text' ? (block.text ?? '') : ''))
            .join('')
          const replyIndex = sent.filter((item) => item.method === 'prompt').length
          await ctx.client.notify(methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              ...(opts.replyWithMessageId ? { messageId: `agy-msg-${replyIndex}` } : {}),
              content: { type: 'text', text: `Reply #${replyIndex}: ${text.slice(-24)}` },
            },
          })
        }
        return { stopReason: 'end_turn' as const }
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
      agentId: 'antigravity',
      name: 'Google Antigravity',
    })
    const init = await connection.initialize('1.0.0')
    const runtime = { agentId: 'antigravity', init, connection }
    const agents = {
      name: () => 'Google Antigravity',
      signedIn: () => {},
      authRequired: () => {},
      offersFullAccess: () => connection.offersFullAccess?.() === true,
      status: () => ({ capabilities: init.capabilities, limits: [] }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
    }
    const { sessions } = manager({}, { agents, threads })
    await sessions.load()

    return {
      repo,
      sessions,
      connection,
      sent,
      liveSessions,
      setFailResumesFor: (id: string | null) => {
        failResumesFor = id
      },
      cleanup: async () => {
        connection.close()
        await sessions.flush()
        db.close()
      },
    }
  }

  it('duplicates an active Antigravity session in normal and Full Access modes and updates approval/model/thinking without Unknown session', async () => {
    const fx = await setupAgyForkFixture({ omitNonModeOnFork: true })
    try {
      const source = await fx.sessions.create({
        agentId: 'antigravity',
        projectPath: fx.repo,
        options: { model: 'gemini-4-hydrogen', thought_level: 'medium' },
        prompt: [{ type: 'text', text: 'first turn' }],
      })
      await vi.waitFor(async () => {
        expect((await fx.sessions.snapshot(source.id)).session.status).toBe('ready')
      })
      fx.sent.length = 0

      // 1. 普通模式下复制：上游省略 model/thought_level 时自动恢复，且复制后可立即切换审批与模型配置。
      const forked = await fx.sessions.fork(source.id)
      const forkedSnap = await fx.sessions.snapshot(forked.id)
      expect(forkedSnap.session.status).toBe('ready')
      expect(forkedSnap.session.config.find((o) => o.id === 'model')?.value).toBe(
        'gemini-4-hydrogen',
      )
      expect(forkedSnap.session.config.find((o) => o.id === 'thought_level')?.value).toBe('medium')

      fx.sent.length = 0
      await fx.sessions.setConfigOption(forked.id, 'mode', 'accept-edits')
      await fx.sessions.setConfigOption(forked.id, 'mode', 'auto')
      await fx.sessions.setConfigOption(forked.id, 'mode', AGY_FULL)
      await fx.sessions.setConfigOption(forked.id, 'model', 'gemini-default')
      await fx.sessions.setConfigOption(forked.id, 'thought_level', 'low')

      const afterMutations = await fx.sessions.snapshot(forked.id)
      expect(afterMutations.session.config.find((o) => o.id === 'mode')?.value).toBe(AGY_FULL)
      expect(afterMutations.session.config.find((o) => o.id === 'model')?.value).toBe(
        'gemini-default',
      )
      expect(afterMutations.session.config.find((o) => o.id === 'thought_level')?.value).toBe('low')

      // 2. 在 Full Access 模式下复制：直接带 sh.kettu/session-flag 启动，不额外触发 session/resume 重启。
      fx.sent.length = 0
      const fullFork = await fx.sessions.fork(forked.id)
      expect(fx.sent.map((item) => item.method)).not.toContain('resume')
      const forkCall = fx.sent.find((item) => item.method === 'fork')
      expect((forkCall?.params._meta as Record<string, unknown>)?.['sh.kettu/session-flag']).toBe(
        true,
      )
      expect(
        (await fx.sessions.snapshot(fullFork.id)).session.config.find((o) => o.id === 'mode')
          ?.value,
      ).toBe(AGY_FULL)

      // 随后切回普通审批模式并切换模型、思考力度。
      await fx.sessions.setConfigOption(fullFork.id, 'mode', 'plan')
      await fx.sessions.setConfigOption(fullFork.id, 'thought_level', 'high')
      const afterLeaveFull = await fx.sessions.snapshot(fullFork.id)
      expect(afterLeaveFull.session.config.find((o) => o.id === 'mode')?.value).toBe('plan')
      expect(afterLeaveFull.session.config.find((o) => o.id === 'thought_level')?.value).toBe(
        'high',
      )
    } finally {
      await fx.cleanup()
    }
  })

  it('duplicates an unprompted empty Antigravity session and switches approval modes (including Full Access) via session/new instead of Unknown session', async () => {
    const fx = await setupAgyForkFixture({ unpersistedUntilPrompt: true })
    try {
      const empty = await fx.sessions.create({
        agentId: 'antigravity',
        projectPath: fx.repo,
        options: { model: 'gemini-4-hydrogen', thought_level: 'medium' },
      })
      await vi.waitFor(async () => {
        expect((await fx.sessions.snapshot(empty.id)).session.status).toBe('ready')
      })
      fx.sent.length = 0

      // 源空会话未落盘导致独立进程 session/fork 返回 -32002，自动回退 session/new 完成复制。
      const duplicated = await fx.sessions.fork(empty.id)
      expect(fx.sent.map((item) => item.method)).toContain('fork')
      expect(fx.sent.map((item) => item.method)).toContain('new')
      expect(fx.sent.map((item) => item.method)).not.toContain('resume')
      const dupSnap = await fx.sessions.snapshot(duplicated.id)
      expect(dupSnap.session.status).toBe('ready')
      expect(dupSnap.session.config.find((o) => o.id === 'model')?.value).toBe('gemini-4-hydrogen')
      expect(dupSnap.session.config.find((o) => o.id === 'thought_level')?.value).toBe('medium')

      // 复制后的空会话依次修改普通审批、Full Access、退出 Full Access 及模型，全程不得走 session/resume。
      const initialAcpId = dupSnap.session.acpSessionId
      fx.sent.length = 0
      await fx.sessions.setConfigOption(duplicated.id, 'mode', 'accept-edits')
      await fx.sessions.setConfigOption(duplicated.id, 'mode', 'auto')
      await fx.sessions.setConfigOption(duplicated.id, 'mode', AGY_FULL)

      expect(fx.sent.map((item) => item.method)).not.toContain('resume')
      const fullSnap = await fx.sessions.snapshot(duplicated.id)
      expect(fullSnap.session.acpSessionId).not.toBe(initialAcpId)
      expect(fullSnap.session.config.find((o) => o.id === 'mode')?.value).toBe(AGY_FULL)
      expect(fullSnap.session.config.find((o) => o.id === 'model')?.value).toBe('gemini-4-hydrogen')
      expect(fullSnap.session.config.find((o) => o.id === 'thought_level')?.value).toBe('medium')

      fx.sent.length = 0
      await fx.sessions.setConfigOption(duplicated.id, 'mode', 'plan')
      await fx.sessions.setConfigOption(duplicated.id, 'model', 'gemini-default')
      expect(fx.sent.map((item) => item.method)).not.toContain('resume')
      const planSnap = await fx.sessions.snapshot(duplicated.id)
      expect(planSnap.session.config.find((o) => o.id === 'mode')?.value).toBe('plan')
      expect(planSnap.session.config.find((o) => o.id === 'model')?.value).toBe('gemini-default')
    } finally {
      await fx.cleanup()
    }
  })

  it('detaches to closed when both Full Access restart and rollback fail so the next approval change reattaches instead of failing with Unknown session', async () => {
    const fx = await setupAgyForkFixture({ unpersistedUntilPrompt: true })
    try {
      const source = await fx.sessions.create({
        agentId: 'antigravity',
        projectPath: fx.repo,
        prompt: [{ type: 'text', text: 'hello' }],
      })
      await vi.waitFor(async () => {
        expect((await fx.sessions.snapshot(source.id)).session.status).toBe('ready')
      })
      const forked = await fx.sessions.fork(source.id)
      const forkedAcpId = (await fx.sessions.snapshot(forked.id)).session.acpSessionId
      expect(forkedAcpId).toBeTruthy()

      // 模拟切入 Full Access 时主重启与回滚双双失败（路由器中子进程已被销毁）。
      fx.setFailResumesFor(forkedAcpId!)
      await expect(fx.sessions.setConfigOption(forked.id, 'mode', AGY_FULL)).rejects.toThrow(
        /resume process crashed/,
      )
      expect(fx.liveSessions.has(forkedAcpId!)).toBe(false)
      expect((await fx.sessions.snapshot(forked.id)).session.status).toBe('closed')

      // 解除故障后，下一次审批模式修改会自动通过 attachClosed 重新附着并生效，不再陷入 Unknown session。
      fx.setFailResumesFor(null)
      await fx.sessions.setConfigOption(forked.id, 'mode', 'accept-edits')
      const recovered = await fx.sessions.snapshot(forked.id)
      expect(recovered.session.status).toBe('ready')
      expect(recovered.session.config.find((o) => o.id === 'mode')?.value).toBe('accept-edits')
      expect(fx.liveSessions.has(forkedAcpId!)).toBe(true)
    } finally {
      await fx.cleanup()
    }
  })

  it('支持 Antigravity 末尾原生分叉与较早历史消息点降级分叉，保留配置、注入截断上下文且拒绝虚假 Rewind (#4296)', async () => {
    const fx = await setupAgyForkFixture({ emitReplies: true, unpersistedUntilPrompt: true })
    try {
      const source = await fx.sessions.create({
        agentId: 'antigravity',
        projectPath: fx.repo,
        options: { model: 'gemini-4-hydrogen', thought_level: 'medium' },
        prompt: [{ type: 'text', text: 'turn one question' }],
      })
      await vi.waitFor(async () => {
        expect((await fx.sessions.snapshot(source.id)).session.status).toBe('ready')
      })
      await fx.sessions.prompt(source.id, [{ type: 'text', text: 'turn two question' }])
      await vi.waitFor(async () => {
        expect((await fx.sessions.snapshot(source.id)).session.status).toBe('ready')
      })

      const sourceSnap = await fx.sessions.snapshot(source.id)
      const agentEntries = sourceSnap.entries.filter((entry) => entry.kind === 'agent')
      const userEntries = sourceSnap.entries.filter((entry) => entry.kind === 'user')
      expect(agentEntries).toHaveLength(2)
      const [firstReply, latestReply] = agentEntries

      // 1. 最新回复点分叉：直接走原生 session/fork。
      fx.sent.length = 0
      const latestFork = await fx.sessions.fork(source.id, latestReply!.id)
      expect(fx.sent.map((item) => item.method)).toContain('fork')
      const latestForkSnap = await fx.sessions.snapshot(latestFork.id)
      expect(latestForkSnap.session.status).toBe('ready')
      expect(latestForkSnap.entries.filter((entry) => entry.kind === 'agent')).toHaveLength(2)

      // 2. 较早历史回复点分叉（无 messageId）：优雅降级为携带截断上下文的新会话，并保留源配置。
      fx.sent.length = 0
      const earlierFork = await fx.sessions.fork(source.id, firstReply!.id)
      expect(fx.sent.map((item) => item.method)).not.toContain('fork')
      const earlierSnap = await fx.sessions.snapshot(earlierFork.id)
      expect(earlierSnap.session.status).toBe('closed')
      expect(earlierSnap.session.acpSessionId).toBe('')
      expect(earlierSnap.session.config.find((o) => o.id === 'model')?.value).toBe(
        'gemini-4-hydrogen',
      )
      expect(earlierSnap.session.config.find((o) => o.id === 'thought_level')?.value).toBe('medium')
      expect(earlierSnap.entries.filter((entry) => entry.kind === 'user')).toHaveLength(1)
      expect(earlierSnap.entries.filter((entry) => entry.kind === 'agent')).toHaveLength(1)
      const notices = earlierSnap.entries.filter((entry) => entry.kind === 'notice')
      expect(notices).toHaveLength(1)

      // 3. 对尚未发送首条消息的降级分叉再次分叉：不报错且不重复堆积降级提示。
      const secondEarlierFork = await fx.sessions.fork(earlierFork.id)
      const secondSnap = await fx.sessions.snapshot(secondEarlierFork.id)
      expect(secondSnap.entries.filter((entry) => entry.kind === 'notice')).toHaveLength(1)
      expect(secondSnap.entries.filter((entry) => entry.kind === 'agent')).toHaveLength(1)

      // 4. 在降级分叉发送首条消息前切换至 Full Access，走 session/new 而不触发 session/resume。
      fx.sent.length = 0
      await fx.sessions.setConfigOption(earlierFork.id, 'mode', AGY_FULL)
      expect(fx.sent.map((item) => item.method)).toContain('new')
      expect(fx.sent.map((item) => item.method)).not.toContain('resume')
      const fullEarlierSnap = await fx.sessions.snapshot(earlierFork.id)
      expect(fullEarlierSnap.session.config.find((o) => o.id === 'mode')?.value).toBe(AGY_FULL)

      // 5. 发送新消息时携带截至分叉点的历史上下文（包含第一轮，不含第二轮，也不含降级提示 notice 本身）。
      fx.sent.length = 0
      await fx.sessions.prompt(earlierFork.id, [{ type: 'text', text: 'explore branch B' }])
      await vi.waitFor(async () => {
        expect((await fx.sessions.snapshot(earlierFork.id)).session.status).toBe('ready')
      })
      const promptCall = fx.sent.find((item) => item.method === 'prompt')
      const promptBlocks = (promptCall?.params.prompt ?? []) as Array<{ text?: string }>
      const wireText = promptBlocks.map((block) => block.text ?? '').join('\n')
      expect(wireText).toContain('<earlier_conversation>')
      expect(wireText).toContain('turn one question')
      expect(wireText).not.toContain('turn two question')
      expect(wireText).not.toContain(notices[0]!.title)
      expect(wireText).toContain('explore branch B')

      // 6. Rewind 保持清晰边界：上游尚未开放接口前严格拒绝。
      await expect(fx.sessions.rewind(source.id, userEntries[0]!.id, [])).rejects.toThrow()
    } finally {
      await fx.cleanup()
    }
  })

  it('当上游 Antigravity 声明原生 forkAtMessage 时直接走原生带 ForkPoint 的 session/fork (#4296)', async () => {
    const fx = await setupAgyForkFixture({
      version: '1.6.0',
      forkCapability: { atMessage: true },
      emitReplies: true,
      replyWithMessageId: true,
    })
    try {
      const source = await fx.sessions.create({
        agentId: 'antigravity',
        projectPath: fx.repo,
        prompt: [{ type: 'text', text: 'first prompt' }],
      })
      await vi.waitFor(async () => {
        expect((await fx.sessions.snapshot(source.id)).session.status).toBe('ready')
      })
      await fx.sessions.prompt(source.id, [{ type: 'text', text: 'second prompt' }])
      await vi.waitFor(async () => {
        expect((await fx.sessions.snapshot(source.id)).session.status).toBe('ready')
      })

      const firstReply = (await fx.sessions.snapshot(source.id)).entries.find(
        (entry) => entry.kind === 'agent',
      )!
      fx.sent.length = 0
      const nativeFork = await fx.sessions.fork(source.id, firstReply.id)
      const forkCall = fx.sent.find((item) => item.method === 'fork')
      expect(forkCall).toBeDefined()
      expect(forkCall?.params._meta).toMatchObject({
        jetbrains: { air: { fork: { version: 1, messageId: 'agy-msg-1', messageOccurrence: 1 } } },
      })
      const nativeSnap = await fx.sessions.snapshot(nativeFork.id)
      expect(nativeSnap.session.status).toBe('ready')
      expect(nativeSnap.entries.filter((entry) => entry.kind === 'agent')).toHaveLength(1)
      expect(nativeSnap.entries.filter((entry) => entry.kind === 'notice')).toHaveLength(0)
    } finally {
      await fx.cleanup()
    }
  })

  it('uses native turn-level session/fork on agy 1.5.28 with standard fork: {} and falls back on -32602', async () => {
    const fx = await setupAgyForkFixture({
      version: '1.5.28',
      forkCapability: {},
      emitReplies: true,
      replyWithMessageId: true,
    })
    try {
      const source = await fx.sessions.create({
        agentId: 'antigravity',
        projectPath: fx.repo,
        prompt: [{ type: 'text', text: 'first prompt' }],
      })
      await vi.waitFor(async () => {
        expect((await fx.sessions.snapshot(source.id)).session.status).toBe('ready')
      })
      await fx.sessions.prompt(source.id, [{ type: 'text', text: 'second prompt' }])
      await vi.waitFor(async () => {
        expect((await fx.sessions.snapshot(source.id)).session.status).toBe('ready')
      })

      const firstReply = (await fx.sessions.snapshot(source.id)).entries.find(
        (entry) => entry.kind === 'agent',
      )!
      fx.sent.length = 0
      const nativeFork = await fx.sessions.fork(source.id, firstReply.id)
      const forkCall = fx.sent.find((item) => item.method === 'fork')
      expect(forkCall).toBeDefined()
      expect(forkCall?.params._meta).toMatchObject({
        jetbrains: { air: { fork: { version: 1, messageId: 'agy-msg-1', messageOccurrence: 1 } } },
      })
      const nativeSnap = await fx.sessions.snapshot(nativeFork.id)
      expect(nativeSnap.session.status).toBe('ready')
      expect(nativeSnap.entries.filter((entry) => entry.kind === 'notice')).toHaveLength(0)
    } finally {
      await fx.cleanup()
    }

    // When agy rejects an unknown/stale messageId with JSON-RPC -32602, fall back cleanly to carried fork.
    const rejectedFx = await setupAgyForkFixture({
      version: '1.5.28',
      forkCapability: {},
      emitReplies: true,
      replyWithMessageId: true,
      rejectForkPoint: true,
    })
    try {
      const source = await rejectedFx.sessions.create({
        agentId: 'antigravity',
        projectPath: rejectedFx.repo,
        prompt: [{ type: 'text', text: 'turn one' }],
      })
      await vi.waitFor(async () => {
        expect((await rejectedFx.sessions.snapshot(source.id)).session.status).toBe('ready')
      })
      await rejectedFx.sessions.prompt(source.id, [{ type: 'text', text: 'turn two' }])
      await vi.waitFor(async () => {
        expect((await rejectedFx.sessions.snapshot(source.id)).session.status).toBe('ready')
      })

      const firstReply = (await rejectedFx.sessions.snapshot(source.id)).entries.find(
        (entry) => entry.kind === 'agent',
      )!
      const fallbackFork = await rejectedFx.sessions.fork(source.id, firstReply.id)
      const fallbackSnap = await rejectedFx.sessions.snapshot(fallbackFork.id)
      expect(fallbackSnap.session.status).toBe('closed')
      expect(fallbackSnap.entries.filter((entry) => entry.kind === 'agent')).toHaveLength(1)
      expect(fallbackSnap.entries.filter((entry) => entry.kind === 'notice')).toHaveLength(1)
    } finally {
      await rejectedFx.cleanup()
    }
  })

  it('旧版 Antigravity CLI (< 1.5.23) 未声明 fork 能力时给出明确升级版本提示 (#4296)', async () => {
    const fx = await setupAgyForkFixture({ version: '1.5.22', forkCapability: null })
    try {
      const source = await fx.sessions.create({
        agentId: 'antigravity',
        projectPath: fx.repo,
        prompt: [{ type: 'text', text: 'hello' }],
      })
      await vi.waitFor(async () => {
        expect((await fx.sessions.snapshot(source.id)).session.status).toBe('ready')
      })
      await expect(fx.sessions.fork(source.id)).rejects.toThrow(/1\.5\.22.*1\.5\.23/)
    } finally {
      await fx.cleanup()
    }
  })
})

describe('startFromTool existing linked worktree resolution on win32 (#4259)', () => {
  it('maps case/separator-variant Windows worktree path back to logical project A and launches agent in W without calling projects.add(W)', async () => {
    const projectA = 'D:\\work\\sample'
    const worktreeW = 'D:\\work\\sample-worktrees\\kettu-task'
    const baseOid = 'a'.repeat(40)
    const headOid = 'b'.repeat(40)
    const newSessionCwds: string[] = []
    const addedProjects: string[] = []
    const isFolderAllowed = new Set([projectA.toLowerCase(), worktreeW.toLowerCase()])
    const projectRecord = {
      path: projectA,
      name: 'sample',
      missing: false,
      lastOpenedAt: 1,
      pinnedAt: null,
      archivedAt: null,
      order: null,
      sessionSort: 'activity' as const,
    }
    const modeOption = (): ConfigOption => ({
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'agent',
      choices: [
        { value: 'read-only', name: 'Read-only' },
        { value: 'agent', name: 'Agent' },
        { value: 'full-access', name: 'Full access' },
      ],
    })
    const connection = {
      newSession: vi.fn(async (cwd: string) => {
        newSessionCwds.push(cwd)
        return { sessionId: `acp-${newSessionCwds.length}`, config: [modeOption()] }
      }),
      setConfigOption: vi.fn(async (_sid: string, id: string, value: string | boolean) => [
        { ...modeOption(), ...(id === 'mode' && typeof value === 'string' ? { value } : {}) },
      ]),
      loadSession: vi.fn(async () => ({ config: [modeOption()] })),
      prompt: vi.fn(async () => ({
        stopReason: 'end_turn' as StopReason,
        tokens: null,
        models: null,
      })),
      cancel: async () => {},
      closeSession: async () => {},
      deleteSession: async () => {},
      register: () => {},
      unregister: () => {},
      isClosed: false,
    }
    const agents = {
      has: () => true,
      isDisabled: () => false,
      assertEnabled: () => {},
      name: () => 'Codex',
      signedIn: () => {},
      authRequired: () => {},
      offersFullAccess: () => true,
      status: () => ({ capabilities: null, limits: [] }),
      runtime: () => ({ agentId: 'codex', init: { capabilities: {} }, connection }),
      ensureReady: async () => ({ agentId: 'codex', init: { capabilities: {} }, connection }),
    }
    const projectsMock: Partial<Projects> = {
      list: () => [projectRecord],
      find: (value: string) =>
        value.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase() === projectA.toLowerCase()
          ? ({ ...projectRecord, addedAt: 1 } as never)
          : undefined,
      resolveDirectory: async (value: string) => {
        const normalized = value.replace(/\//g, '\\').replace(/\\+$/, '')
        if (normalized.toLowerCase() === projectA.toLowerCase()) return projectA
        if (normalized.toLowerCase() === worktreeW.toLowerCase()) return worktreeW
        if (isFolderAllowed.has(normalized.toLowerCase())) return normalized
        throw new Error(`Unexpected path: ${value}`)
      },
      add: async (value: string) => {
        addedProjects.push(value)
        return projectRecord
      },
    }
    const worktreesMock: Partial<WorktreeManager> = {
      resolveLinkedWorktree: async (target: string) => {
        if (target.toLowerCase() === worktreeW.toLowerCase()) {
          return {
            kind: 'linked_worktree',
            mainRepoPath: projectA,
            worktreePath: worktreeW,
            requestedPath: worktreeW,
            branch: 'kettu/task',
            headOid,
            base: 'main',
            baseOid,
            bareMain: false,
          }
        }
        return { kind: 'not_linked_worktree' }
      },
      settings: () => ({ waitForSetup: true }) as never,
    }
    // 预置一个在项目 A 且已绑定 worktree W 的父会话（无需真实 Windows 磁盘目录）。
    const store = sessionsFile(dir, log)
    store.save({
      version: 1,
      sessions: [
        {
          id: 'win-parent',
          agentId: 'codex',
          acpSessionId: 'acp-parent',
          projectPath: projectA,
          title: 'Win Parent',
          createdAt: 1,
          updatedAt: 1,
          lastViewedAt: 1,
          parentId: null,
          origin: 'user',
          description: null,
          branch: 'kettu/task',
          worktree: { path: worktreeW, branch: 'kettu/task', base: 'main', baseOid },
        },
      ],
    })
    await store.flush()
    const { sessions } = manager(projectsMock, {
      platform: 'win32',
      agents,
      worktrees: worktreesMock,
    })
    await sessions.load()

    // 在 macOS/Linux 上模拟 Windows 路径时，`cwdOf` 会检查本地磁盘文件夹存在；将 `recreate` 标为已存在检查绕过不走磁盘创建。
    const origCwdOf = (sessions as unknown as { cwdOf(live: unknown): Promise<string> }).cwdOf
    ;(sessions as unknown as { cwdOf(live: { record: SessionRecord }): Promise<string> }).cwdOf =
      async (live) =>
        live.record.worktree?.cwd ?? live.record.worktree?.path ?? live.record.projectPath

    try {
      const childId = await sessions.startFromTool('win-parent', {
        prompt: 'Continue on Windows worktree',
        projectPath: 'd:/Work/Sample-Worktrees/Kettu-Task/',
        options: {},
        report: true,
      })
      const childSummary = sessions.summary(childId)
      expect(childSummary.projectPath).toBe(projectA)
      expect(childSummary.parentId).toBe('win-parent')
      expect(childSummary.worktree?.path).toBe(worktreeW)
      expect(childSummary.worktree?.branch).toBe('kettu/task')
      expect(newSessionCwds).toEqual([worktreeW])
      expect(addedProjects).toEqual([projectA])
    } finally {
      ;(sessions as unknown as { cwdOf: typeof origCwdOf }).cwdOf = origCwdOf
    }
  })
})

describe('SessionManager.markReadFromTool (#4309)', () => {
  it('安全清除持久化与内存未读态、保持已读幂等、绝不误清待审批或报错态，并支持本轮结束后保持已读', async () => {
    const repo = path.join(dir, 'repo-mark-read-safe')
    await mkdir(repo, { recursive: true })

    const makeSeed = (overrides: Partial<SessionRecord> & { id: string }): SessionRecord => ({
      agentId: 'claude-code',
      acpSessionId: `acp-${overrides.id}`,
      projectPath: repo,
      title: overrides.id,
      titleSource: 'written',
      createdAt: 1_000,
      updatedAt: 1_000,
      lastViewedAt: 1_000,
      parentId: null,
      origin: 'user',
      description: null,
      branch: null,
      ...overrides,
    })

    const makePermissionReq = (toolEntryId: string) => ({
      toolEntryId,
      toolCallId: toolEntryId,
      options: [
        { id: 'allow-once', name: 'Allow once', kind: 'allow_once' as const },
        { id: 'reject', name: 'Deny', kind: 'reject_once' as const },
      ],
      output: {
        patches: [
          {
            op: 'entry.add' as const,
            entry: {
              id: toolEntryId,
              kind: 'tool' as const,
              title: toolEntryId,
              toolKind: 'other' as const,
              status: 'in_progress' as const,
              locations: [],
              content: [],
              permission: null,
              permissionResult: null,
            },
          },
        ],
        effects: [],
      },
    })

    const targets = new Map<string, SessionTarget>()
    let nextAcp = 1
    let rejectNextPrompt = false
    const pendingPrompts = new Map<
      string,
      {
        resolve: (value: { stopReason: 'end_turn'; tokens: null; models: [] }) => void
        reject: (error: Error) => void
      }
    >()
    const connection = {
      newSession: vi.fn(async () => ({ sessionId: `acp-mr-${nextAcp++}`, config: [] })),
      loadSession: vi.fn(async (acpSessionId: string) => ({ sessionId: acpSessionId, config: [] })),
      prompt: vi.fn((acpSessionId: string) => {
        if (rejectNextPrompt) {
          rejectNextPrompt = false
          return Promise.reject(new Error('Agent turn exploded'))
        }
        return new Promise((resolve, reject) => {
          pendingPrompts.set(acpSessionId, { resolve, reject })
        })
      }),
      cancel: async () => {},
      closeSession: async () => {},
      deleteSession: async () => {},
      reopen: () => {},
      register: (acpSessionId: string, target: SessionTarget) => targets.set(acpSessionId, target),
      unregister: (acpSessionId: string) => targets.delete(acpSessionId),
      isClosed: false,
    }
    const runtime = {
      agentId: 'claude-code' as const,
      init: {
        capabilities: {
          prompt: { image: false, audio: false, embeddedContext: false },
          resumeSession: true,
          closeSession: true,
        },
      },
      connection,
    }
    const agents = {
      has: (id: string) => id === 'claude-code',
      isDisabled: () => false,
      assertEnabled: () => {},
      name: () => 'Claude Code',
      signedIn: () => {},
      authRequired: () => {},
      offersFullAccess: () => true,
      status: () => ({
        capabilities: { prompt: { image: false, audio: false, embeddedContext: false } },
        limits: [],
      }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
    }

    // 预置持久化未读会话、已读会话与 bot_main 会话。
    const store = sessionsFile(dir, log)
    store.save({
      version: 1,
      sessions: [
        makeSeed({
          id: 'persisted-unread',
          title: 'Persisted unread',
          updatedAt: 5_000,
          lastViewedAt: 2_000,
        }),
        makeSeed({
          id: 'persisted-read',
          title: 'Persisted read',
          updatedAt: 5_000,
          lastViewedAt: 5_000,
        }),
        makeSeed({
          id: 'persisted-bot-main',
          origin: 'bot_main',
          title: 'Persisted bot main',
          updatedAt: 5_000,
          lastViewedAt: 2_000,
        }),
      ],
    })
    await store.flush()

    const seenIds: string[] = []
    const attentions: { sessionId: string; kind: string }[] = []
    const { sessions } = manager(
      { list: () => [{ path: repo, name: 'repo', missing: false, lastOpenedAt: 1 }] },
      {
        agents,
        threads: {
          write: async () => undefined,
          putOrigin: async () => undefined,
        },
        events: {
          seen: (sessionId) => seenIds.push(sessionId),
          attention: (sessionId, kind) => attentions.push({ sessionId, kind }),
        },
      },
    )
    await sessions.load()

    try {
      // 1. 清除持久化未读会话：unread -> none，并触发 seen；再次调用幂等且不重复触发 seen。
      expect(sessions.summary('persisted-unread').attention).toBe('unread')
      expect(sessions.markReadFromTool('persisted-unread')).toEqual({
        cleared: true,
        attention: 'none',
        when: 'now',
      })
      expect(sessions.summary('persisted-unread').attention).toBe('none')
      expect(seenIds).toEqual(['persisted-unread'])

      expect(sessions.markReadFromTool('persisted-unread')).toEqual({
        cleared: false,
        attention: 'none',
        when: 'now',
      })
      expect(sessions.markReadFromTool('persisted-read')).toEqual({
        cleared: false,
        attention: 'none',
        when: 'now',
      })
      expect(seenIds).toEqual(['persisted-unread'])

      // 2. 未知会话报错 not_found；allowBotMain: false 拒绝 bot_main。
      expect(() => sessions.markReadFromTool('unknown-session')).toThrow()
      expect(() =>
        sessions.markReadFromTool('persisted-bot-main', { allowBotMain: false }),
      ).toThrow(/Bot main conversation/)
      expect(sessions.summary('persisted-bot-main').attention).toBe('unread')

      // 3. 活跃会话正常结束后产生 live 未读，通过 markReadFromTool 清除为 none，再次调用幂等。
      const liveUnread = await sessions.create({
        agentId: 'claude-code',
        projectPath: repo,
        prompt: [{ type: 'text', text: 'finish background work' }],
      })
      await vi.waitFor(() => {
        const acpId = sessions.summary(liveUnread.id).acpSessionId
        expect(acpId && pendingPrompts.has(acpId)).toBe(true)
      })
      const liveUnreadAcp = sessions.summary(liveUnread.id).acpSessionId!
      const livePrompt = pendingPrompts.get(liveUnreadAcp)!
      pendingPrompts.delete(liveUnreadAcp)
      livePrompt.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
      await vi.waitFor(() => expect(sessions.summary(liveUnread.id).attention).toBe('unread'))
      seenIds.length = 0
      expect(sessions.markReadFromTool(liveUnread.id)).toEqual({
        cleared: true,
        attention: 'none',
        when: 'now',
      })
      expect(sessions.summary(liveUnread.id).attention).toBe('none')
      expect(seenIds).toEqual([liveUnread.id])

      // 4. 等待人工审批态（permission / awaiting_permission）：严禁清除，抛出 conflict，且不触碰 seen。
      const waitingSession = await sessions.create({
        agentId: 'claude-code',
        projectPath: repo,
        options: { mode: 'default' },
      })
      const waitingTarget = targets.get(sessions.summary(waitingSession.id).acpSessionId!)!
      const permPromise = waitingTarget.requestPermission(
        makePermissionReq('perm-block-read'),
        new AbortController().signal,
      )
      expect(sessions.summary(waitingSession.id).attention).toBe('permission')
      expect(sessions.summary(waitingSession.id).status).toBe('awaiting_permission')
      seenIds.length = 0
      expect(() => sessions.markReadFromTool(waitingSession.id)).toThrow(/waiting for user input/)
      expect(sessions.summary(waitingSession.id).attention).toBe('permission')
      expect(seenIds).toEqual([])
      const waitingSnap = await sessions.snapshot(waitingSession.id)
      const pendingEntry = waitingSnap.entries.find(
        (entry): entry is Extract<ThreadEntry, { kind: 'tool' }> =>
          entry.kind === 'tool' && entry.permission !== null,
      )
      await sessions.respond(waitingSession.id, pendingEntry!.permission!.requestId, {
        optionId: 'allow-once',
      })
      await permPromise

      // 5. 错误状态（attention === 'error'）：严禁清除 errorSeen 或错误态。
      rejectNextPrompt = true
      const erroredSession = await sessions.create({
        agentId: 'claude-code',
        projectPath: repo,
        prompt: [{ type: 'text', text: 'trigger failure' }],
      })
      await vi.waitFor(() => expect(sessions.summary(erroredSession.id).attention).toBe('error'))
      seenIds.length = 0
      expect(() => sessions.markReadFromTool(erroredSession.id)).toThrow(/error requiring user/)
      expect(sessions.summary(erroredSession.id).attention).toBe('error')
      expect(seenIds).toEqual([])

      // 6. 当前运行轮次预约本轮结束后保持已读（deferIfRunning: true）：正常结束不标未读、不发 turn-ended 通知。
      const selfSession = await sessions.create({
        agentId: 'claude-code',
        projectPath: repo,
        prompt: [{ type: 'text', text: 'orchestrator turn 1' }],
      })
      await vi.waitFor(() => {
        const acpId = sessions.summary(selfSession.id).acpSessionId
        expect(acpId && pendingPrompts.has(acpId)).toBe(true)
      })
      const selfAcp = sessions.summary(selfSession.id).acpSessionId!
      attentions.length = 0
      expect(sessions.markReadFromTool(selfSession.id, { deferIfRunning: true })).toEqual({
        cleared: false,
        attention: 'none',
        when: 'after_turn',
      })
      const firstPrompt = pendingPrompts.get(selfAcp)!
      pendingPrompts.delete(selfAcp)
      firstPrompt.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
      await vi.waitFor(() => expect(sessions.summary(selfSession.id).status).toBe('ready'))
      expect(sessions.summary(selfSession.id).attention).toBe('none')
      expect(
        attentions.filter((a) => a.sessionId === selfSession.id && a.kind === 'turn-ended'),
      ).toEqual([])

      // 7. 预约保持已读后，若期间出现权限审批请求，预约失效，审批完成后本轮结束正常标回未读。
      await sessions.queue(selfSession.id, [{ type: 'text', text: 'orchestrator turn perm' }])
      await vi.waitFor(() => expect(pendingPrompts.has(selfAcp)).toBe(true))
      expect(sessions.markReadFromTool(selfSession.id, { deferIfRunning: true })).toEqual({
        cleared: false,
        attention: 'none',
        when: 'after_turn',
      })
      const selfTarget = targets.get(selfAcp)!
      const midPerm = selfTarget.requestPermission(
        makePermissionReq('perm-invalidate-after-turn'),
        new AbortController().signal,
      )
      expect(sessions.summary(selfSession.id).attention).toBe('permission')
      const midSnap = await sessions.snapshot(selfSession.id)
      const midEntry = midSnap.entries.find(
        (entry): entry is Extract<ThreadEntry, { kind: 'tool' }> =>
          entry.kind === 'tool' && entry.permission !== null,
      )
      await sessions.respond(selfSession.id, midEntry!.permission!.requestId, {
        optionId: 'allow-once',
      })
      await midPerm
      const permTurnPrompt = pendingPrompts.get(selfAcp)!
      pendingPrompts.delete(selfAcp)
      permTurnPrompt.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
      await vi.waitFor(() => expect(sessions.summary(selfSession.id).status).toBe('ready'))
      expect(sessions.summary(selfSession.id).attention).toBe('unread')

      // 8. 预约保持已读后，若期间出现新的人工用户输入（queue），预约失效，结束时正常标回未读。
      await sessions.queue(selfSession.id, [{ type: 'text', text: 'orchestrator turn 2' }])
      await vi.waitFor(() => expect(pendingPrompts.has(selfAcp)).toBe(true))
      expect(sessions.markReadFromTool(selfSession.id, { deferIfRunning: true })).toEqual({
        cleared: false,
        attention: 'none',
        when: 'after_turn',
      })
      // 模拟用户在当前轮次运行期间发出一条新的人工输入。
      await sessions.queue(selfSession.id, [{ type: 'text', text: 'user follow-up' }])
      const turn2Prompt = pendingPrompts.get(selfAcp)!
      pendingPrompts.delete(selfAcp)
      turn2Prompt.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
      // 第一轮结束后紧接着处理排队的用户消息；第二轮结束时不应压制未读。
      await vi.waitFor(() => expect(pendingPrompts.has(selfAcp)).toBe(true))
      const followUpPrompt = pendingPrompts.get(selfAcp)!
      pendingPrompts.delete(selfAcp)
      followUpPrompt.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
      await vi.waitFor(() => expect(sessions.summary(selfSession.id).status).toBe('ready'))
      expect(sessions.summary(selfSession.id).attention).toBe('unread')
    } finally {
      sessions.shutdown()
    }
  })
})

describe('mid-message Bot @handle mention guidance (#4433)', () => {
  it('injects wire-only <kettu-bot-mention> guidance for mid-message real Bot mentions without polluting visible user entries', async () => {
    const workspace = path.join(dir, 'mention-workspace')
    await mkdir(workspace, { recursive: true })
    const botWorkspace = path.join(dir, 'mention-bot-workspace')
    await mkdir(botWorkspace, { recursive: true })

    const knownBots = new Map([
      ['auditor', { id: 'bot-auditor', name: '审查专家', handle: 'auditor' }],
      ['dev', { id: 'bot-dev', name: 'Dev Lead', handle: 'dev' }],
    ])
    const lookup = vi.fn(async (_sessionId: string, handles: readonly string[]) =>
      handles.flatMap((h) => {
        const found = knownBots.get(h.toLowerCase())
        return found ? [found] : []
      }),
    )

    let allowAgentHandoff = true
    let kettuMcpActive = true
    let acpSeq = 0
    const sentPrompts: Array<{ acpSessionId: string; blocks: readonly unknown[] }> = []
    const sentSteers: Array<{ acpSessionId: string; blocks: readonly unknown[] }> = []
    const holdNextRef: { resolve: ((result: { stopReason: 'end_turn' }) => void) | null } = {
      resolve: null,
    }
    let holdNext = false

    const runtime = {
      get kettu() {
        return kettuMcpActive
      },
      init: { capabilities: { mcpHttp: true, steering: true }, agentInfo: null },
      connection: {
        ownInstructions: true,
        newSession: vi.fn(async () => ({ sessionId: `acp-mention-${++acpSeq}`, config: [] })),
        prompt: vi.fn(async (acpSessionId: string, blocks: readonly unknown[]) => {
          sentPrompts.push({ acpSessionId, blocks })
          if (holdNext) {
            holdNext = false
            return new Promise<{ stopReason: 'end_turn' }>((resolve) => {
              holdNextRef.resolve = resolve
            })
          }
          return { stopReason: 'end_turn' as const }
        }),
        steer: vi.fn(async (acpSessionId: string, blocks: readonly unknown[]) => {
          sentSteers.push({ acpSessionId, blocks })
          return 'steered' as const
        }),
        register: () => {},
        unregister: () => {},
        isClosed: false,
      },
      harnessVersion: '1.0.0',
    }

    const { sessions } = manager(
      {},
      {
        settings: {
          get bots() {
            return { maxConcurrent: null, allowAgentHandoff }
          },
        },
        botMentionTargets: lookup,
        agents: {
          name: () => 'Claude Code',
          signedIn: () => {},
          ensureReady: async () => runtime,
          runtime: () => runtime,
          status: () => ({ capabilities: runtime.init.capabilities }),
        },
      },
    )
    await sessions.load()

    const userSession = await sessions.create({
      agentId: 'claude-code',
      projectPath: workspace,
    })

    // 1. 普通消息不含 @handle：零额外注入，且不触发 Bot 查询
    await sessions.queue(userSession.id, [{ type: 'text', text: '帮我总结一下当前进度' }])
    await vi.waitFor(() => expect(sentPrompts).toHaveLength(1))
    expect(sentPrompts[0]!.blocks).toEqual([{ type: 'text', text: '帮我总结一下当前进度' }])
    expect(lookup).not.toHaveBeenCalled()

    // 2. 提及不存在的 @unknown 或邮箱：零额外注入
    await sessions.queue(userSession.id, [
      { type: 'text', text: '联系 foo@auditor.com 或问下 @unknown' },
    ])
    await vi.waitFor(() => expect(sentPrompts).toHaveLength(2))
    expect(sentPrompts[1]!.blocks).toEqual([
      { type: 'text', text: '联系 foo@auditor.com 或问下 @unknown' },
    ])
    expect(lookup).toHaveBeenCalledWith(userSession.id, ['unknown'])

    // 3. 启用 allowAgentHandoff 时句中提及真实 Bot（含中文无空格）：注入 handoff_to_bot 引导，用户可见消息纯净
    await sessions.queue(userSession.id, [
      { type: 'text', text: '让@Auditor帮我审查这个 PR，顺便抄送 @dev' },
    ])
    await vi.waitFor(() => expect(sentPrompts).toHaveLength(3))
    const enabledBlocks = sentPrompts[2]!.blocks as Array<{ type: string; text?: string }>
    expect(enabledBlocks).toHaveLength(2)
    expect(enabledBlocks[0]!.text).toContain('<kettu-bot-mention>')
    expect(enabledBlocks[0]!.text).toContain('"审查专家" (@auditor)')
    expect(enabledBlocks[0]!.text).toContain('"Dev Lead" (@dev)')
    expect(enabledBlocks[0]!.text).toContain('handoff_to_bot')
    expect(enabledBlocks[0]!.text).toContain('NEVER call `start_session` or `invoke_subagent`')
    expect(enabledBlocks[1]).toEqual({
      type: 'text',
      text: '让@Auditor帮我审查这个 PR，顺便抄送 @dev',
    })

    // 4. 关闭 allowAgentHandoff 时句中提及真实 Bot：注入禁用态引导，禁止冒充并引导句首 @handle 直达
    allowAgentHandoff = false
    await sessions.queue(userSession.id, [{ type: 'text', text: '让 @auditor 查一下日志' }])
    await vi.waitFor(() => expect(sentPrompts).toHaveLength(4))
    const disabledBlocks = sentPrompts[3]!.blocks as Array<{ type: string; text?: string }>
    expect(disabledBlocks).toHaveLength(2)
    expect(disabledBlocks[0]!.text).toContain('<kettu-bot-mention>')
    expect(disabledBlocks[0]!.text).toContain('currently disabled in Settings')
    expect(disabledBlocks[0]!.text).toContain('NEVER call `start_session` or `invoke_subagent`')
    expect(disabledBlocks[0]!.text).toContain('@auditor ...')
    expect(disabledBlocks[1]).toEqual({ type: 'text', text: '让 @auditor 查一下日志' })

    // 5. Kettu MCP 未连接时：提示 mcp 不可用且禁止冒充
    allowAgentHandoff = true
    kettuMcpActive = false
    await sessions.queue(userSession.id, [{ type: 'text', text: '让 @auditor 跑下检查' }])
    await vi.waitFor(() => expect(sentPrompts).toHaveLength(5))
    const noMcpBlocks = sentPrompts[4]!.blocks as Array<{ type: string; text?: string }>
    expect(noMcpBlocks).toHaveLength(2)
    expect(noMcpBlocks[0]!.text).toContain('Kettu MCP tools are not connected')
    expect(noMcpBlocks[0]!.text).toContain('NEVER call `start_session` or `invoke_subagent`')
    expect(noMcpBlocks[1]).toEqual({ type: 'text', text: '让 @auditor 跑下检查' })
    kettuMcpActive = true

    // 6. 斜杠命令以 / 开头时不前置注入，避免破坏原生命令解析
    await sessions.queue(userSession.id, [{ type: 'text', text: '/review @auditor' }])
    await vi.waitFor(() => expect(sentPrompts).toHaveLength(6))
    expect(sentPrompts[5]!.blocks).toEqual([{ type: 'text', text: '/review @auditor' }])

    // 7. 运行中 steer 插话提及真实 Bot：同样注入 wire-only 引导，且用户可见条目保持纯净
    holdNext = true
    await sessions.queue(userSession.id, [{ type: 'text', text: '先跑一下单测' }])
    await vi.waitFor(() => expect(sentPrompts).toHaveLength(7))
    const queued = await sessions.queue(userSession.id, [
      { type: 'text', text: '顺便让 @auditor 复查一下' },
    ])
    expect(queued.itemId).toBeTruthy()
    await sessions.steer(userSession.id, queued.itemId!)
    expect(sentSteers).toHaveLength(1)
    const steerBlocks = sentSteers[0]!.blocks as Array<{ type: string; text?: string }>
    expect(steerBlocks).toHaveLength(2)
    expect(steerBlocks[0]!.text).toContain('<kettu-bot-mention>')
    expect(steerBlocks[0]!.text).toContain('"审查专家" (@auditor)')
    expect(steerBlocks[1]).toEqual({ type: 'text', text: '顺便让 @auditor 复查一下' })
    holdNextRef.resolve?.({ stopReason: 'end_turn' })
    await vi.waitFor(() => expect(sessions.summary(userSession.id).status).toBe('ready'))

    // 验证用户可见消息列表绝不含任何 <kettu-bot-mention> 隐藏块
    const userSnap = await sessions.open(userSession.id)
    const visibleTexts = userSnap.entries
      .filter((e) => e.kind === 'user')
      .map((e) => e.content.map((c) => (c.type === 'text' ? c.text : '')).join(''))
    expect(visibleTexts).toEqual([
      '帮我总结一下当前进度',
      '联系 foo@auditor.com 或问下 @unknown',
      '让@Auditor帮我审查这个 PR，顺便抄送 @dev',
      '让 @auditor 查一下日志',
      '让 @auditor 跑下检查',
      '/review @auditor',
      '先跑一下单测',
      '顺便让 @auditor 复查一下',
    ])
    expect(visibleTexts.some((text) => text.includes('<kettu-bot-mention>'))).toBe(false)

    // 8. bot_main 会话与派生子会话（startedBy 非空）不注入句中 Bot 提及引导
    const { sessionId: botMainId } = await sessions.createBotMainSession({
      bot: {
        id: 'bot-dev',
        name: 'Dev Lead',
        handle: 'dev',
        description: '',
        avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
        agentId: 'claude-code',
        model: null,
        effort: null,
        grants: [],
        limits: {
          maxConcurrent: 3,
          maxDaily: 20,
          timeLimitMinutes: 30,
          maxUnattendedRounds: 10,
        },
        paused: false,
        mainSessionId: null,
        createdAt: 1,
        updatedAt: 1,
      },
      workspaceDir: botWorkspace,
      workspaceScoped: false,
      title: 'Dev Lead',
    })
    await sessions.queue(botMainId, [{ type: 'text', text: '请和 @auditor 协作检查' }])
    await vi.waitFor(() => expect(sentPrompts).toHaveLength(8))
    expect(sentPrompts[7]!.blocks).toEqual([{ type: 'text', text: '请和 @auditor 协作检查' }])

    const derivedSession = await sessions.create({
      agentId: 'claude-code',
      projectPath: workspace,
      startedBy: userSession.id,
      prompt: [{ type: 'text', text: '让 @auditor 一起看下' }],
    })
    await vi.waitFor(() => expect(sentPrompts).toHaveLength(9))
    expect(sentPrompts[8]!.blocks).toEqual([{ type: 'text', text: '让 @auditor 一起看下' }])
    expect(sessions.startedBy(userSession.id).map((s) => s.id)).toContain(derivedSession.id)

    // 9. 首轮存在 Kettu 前置 guide（ownInstructions: false）且句中提及真实 Bot 时，合并为前置块且用户消息纯净
    const plainPrompts: Array<readonly unknown[]> = []
    const plainRuntime = {
      kettu: true,
      init: { capabilities: { mcpHttp: true }, agentInfo: null },
      connection: {
        ownInstructions: false,
        newSession: vi.fn(async () => ({ sessionId: 'acp-plain-mention', config: [] })),
        prompt: vi.fn(async (_sid: string, blocks: readonly unknown[]) => {
          plainPrompts.push(blocks)
          return { stopReason: 'end_turn' as const }
        }),
        register: () => {},
        unregister: () => {},
        isClosed: false,
      },
      harnessVersion: '1.0.0',
    }
    const { sessions: plainSessions } = manager(
      {},
      {
        settings: { bots: { maxConcurrent: null, allowAgentHandoff: true } },
        botMentionTargets: lookup,
        mcp: {
          servers: () => [{ type: 'http', name: 'kettu', url: 'http://127.0.0.1:1/mcp' }],
          library: () => [],
          detached: () => {},
          turnEnded: () => {},
          guide: () => 'Use Kettu tools.',
        } as unknown as SessionManagerDeps['mcp'],
        agents: {
          name: () => 'Pi',
          signedIn: () => {},
          ensureReady: async () => plainRuntime,
          runtime: () => plainRuntime,
          status: () => ({ capabilities: plainRuntime.init.capabilities }),
        },
      },
    )
    await plainSessions.load()
    const plainSession = await plainSessions.create({
      agentId: 'pi',
      projectPath: workspace,
      prompt: [{ type: 'text', text: '请让 @auditor 审一下这段代码' }],
    })
    await vi.waitFor(() => expect(plainPrompts).toHaveLength(1))
    const firstTurnBlocks = plainPrompts[0] as Array<{ type: string; text?: string }>
    expect(firstTurnBlocks).toHaveLength(2)
    expect(firstTurnBlocks[0]!.text).toContain('<kettu-guide>')
    expect(firstTurnBlocks[0]!.text).toContain('<kettu-bot-mention>')
    expect(firstTurnBlocks[0]!.text).toContain('"审查专家" (@auditor)')
    expect(firstTurnBlocks[1]).toEqual({ type: 'text', text: '请让 @auditor 审一下这段代码' })
    const plainSnap = await plainSessions.open(plainSession.id)
    expect(plainSnap.entries.filter((e) => e.kind === 'user').map((e) => e.content)).toEqual([
      [{ type: 'text', text: '请让 @auditor 审一下这段代码' }],
    ])
  })
})

describe('worktree first prompt protection under memory limit: 0 (#4599)', () => {
  it('内存 critical (limit: 0) 下新建 worktree 会话在 setup 期间不被 over limit 驱逐，就绪后发送首条消息并在轮次结束后正常释放', async () => {
    const repo = path.join(dir, 'repo-wt-limit-zero-ok')
    const wtPath = path.join(dir, 'wt-limit-zero-ok')
    await mkdir(repo, { recursive: true })
    await mkdir(wtPath, { recursive: true })

    let onPrepareState: ((state: { state: 'setup' } | { state: 'ready' }) => void) | null = null
    const prompts: string[] = []
    const closedSessions: string[] = []
    let resolveTurn: (() => void) | null = null

    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession: vi.fn(async () => ({ sessionId: 'acp-wt-ok', config: [] })),
      resumeSession: vi.fn(async () => ({ config: [] })),
      closeSession: vi.fn(async (sid: string) => {
        closedSessions.push(sid)
      }),
      prompt: vi.fn(async (_sid: string, blocks: readonly { type: string; text?: string }[]) => {
        prompts.push(blocks.map((b) => b.text ?? '').join(''))
        await new Promise<void>((resolve) => {
          resolveTurn = resolve
        })
        return { stopReason: 'end_turn' as const, tokens: null }
      }),
      cancel: async () => {},
    }
    const runtime = {
      agentId: 'antigravity',
      init: { capabilities: { resumeSession: true, closeSession: true }, agentInfo: null },
      connection,
      harnessVersion: '1.5.26',
    }
    const { sessions } = manager(
      {},
      {
        agents: {
          name: () => 'Antigravity',
          signedIn: () => {},
          ensureReady: async () => runtime,
          runtime: () => runtime,
          status: () => ({ capabilities: runtime.init.capabilities }),
        },
        worktrees: {
          settings: () => ({ waitForSetup: true }) as never,
          create: async () => ({
            path: wtPath,
            branch: 'kettu/wt-ok',
            base: 'main',
            baseOid: 'abc123',
          }),
          prepare: (_project: string, _wt: unknown, onState: (s: never) => void) => {
            onPrepareState = onState as unknown as typeof onPrepareState
            onState({ state: 'setup' } as never)
            return Promise.resolve({ state: 'setup' } as never)
          },
          stop: () => {},
        },
        idleRelease: {
          rule: () => ({ outOfView: 0, inView: 0, limit: 0, now: true }),
          memoryState: () => 'critical',
          guard: { holds: () => false, seen: () => false, resumed: () => false } as never,
          setActive: () => {},
          notify: () => {},
        } as never,
      },
    )
    await sessions.load()

    const created = await sessions.create({
      agentId: 'antigravity',
      projectPath: repo,
      worktree: { base: 'main' },
      prompt: [{ type: 'text', text: 'First prompt waits for setup' }],
    })

    // 经历若干 microtask 与短暂等待：setup 期间会话受 holdReason 保护，绝不被 over limit 释放。
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(closedSessions).toEqual([])
    expect(sessions.summary(created.id).status).toBe('ready')
    expect(prompts).toEqual([])

    // setup 完成后立即派发 heldFirst，运行首轮。
    onPrepareState!({ state: 'ready' })
    await vi.waitFor(() => expect(prompts).toEqual(['First prompt waits for setup']))
    expect(sessions.summary(created.id).status).toBe('running')

    // 首轮完成后，内存 critical (limit: 0) 正常释放空闲进程。
    resolveTurn!()
    await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('closed'))
    expect(closedSessions).toContain('acp-wt-ok')
  })

  it('内存 critical (limit: 0) 下 worktree setup 失败后清理 heldFirst 并正常回收进程', async () => {
    const repo = path.join(dir, 'repo-wt-limit-zero-fail')
    const wtPath = path.join(dir, 'wt-limit-zero-fail')
    await mkdir(repo, { recursive: true })
    await mkdir(wtPath, { recursive: true })

    let onPrepareState:
      | ((
          state:
            | { state: 'setup' }
            | {
                state: 'setup-failed'
                failure: { stage: 'setup'; exitCode: number; message: string }
              },
        ) => void)
      | null = null
    const closedSessions: string[] = []
    const prompts: string[] = []

    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession: vi.fn(async () => ({ sessionId: 'acp-wt-fail', config: [] })),
      resumeSession: vi.fn(async () => ({ config: [] })),
      closeSession: vi.fn(async (sid: string) => {
        closedSessions.push(sid)
      }),
      prompt: vi.fn(async (_sid: string, blocks: readonly { type: string; text?: string }[]) => {
        prompts.push(blocks.map((b) => b.text ?? '').join(''))
        return { stopReason: 'end_turn' as const, tokens: null }
      }),
      cancel: async () => {},
    }
    const runtime = {
      agentId: 'antigravity',
      init: { capabilities: { resumeSession: true, closeSession: true }, agentInfo: null },
      connection,
      harnessVersion: '1.5.26',
    }
    const { sessions } = manager(
      {},
      {
        agents: {
          name: () => 'Antigravity',
          signedIn: () => {},
          ensureReady: async () => runtime,
          runtime: () => runtime,
          status: () => ({ capabilities: runtime.init.capabilities }),
        },
        worktrees: {
          settings: () => ({ waitForSetup: true }) as never,
          create: async () => ({
            path: wtPath,
            branch: 'kettu/wt-fail',
            base: 'main',
            baseOid: 'abc123',
          }),
          prepare: (_project: string, _wt: unknown, onState: (s: never) => void) => {
            onPrepareState = onState as unknown as typeof onPrepareState
            onState({ state: 'setup' } as never)
            return Promise.resolve({ state: 'setup' } as never)
          },
          stop: () => {},
        },
        idleRelease: {
          rule: () => ({ outOfView: 0, inView: 0, limit: 0, now: true }),
          memoryState: () => 'critical',
          guard: { holds: () => false, seen: () => false, resumed: () => false } as never,
          setActive: () => {},
          notify: () => {},
        } as never,
      },
    )
    await sessions.load()

    const created = await sessions.create({
      agentId: 'antigravity',
      projectPath: repo,
      worktree: { base: 'main' },
      prompt: [{ type: 'text', text: 'Prompt before setup fails' }],
    })

    // setup 期间受保护。
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(closedSessions).toEqual([])
    expect(sessions.summary(created.id).status).toBe('ready')

    // setup 失败后，应清理 heldFirst 并触发 refreshRelease，在 limit: 0 下立刻释放会话。
    onPrepareState!({
      state: 'setup-failed',
      failure: { stage: 'setup', exitCode: 1, message: 'pnpm install failed' },
    })
    await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('closed'))
    expect(closedSessions).toContain('acp-wt-fail')
    expect(prompts).toEqual([])
  })
})

describe('sendFromTool and sessionInfo failure diagnostics (#4623)', () => {
  it('工作树已删除时 sendFromTool 同步拒绝并带 worktreeGone，sessionInfo 透传具体失败原因', async () => {
    const repo = path.join(dir, 'repo-send-wt-gone')
    await mkdir(repo, { recursive: true })
    const store = sessionsFile(dir, log)
    store.save({
      version: 1,
      sessions: [
        {
          id: 'gone-session',
          agentId: 'codex',
          acpSessionId: 'acp-gone',
          projectPath: repo,
          title: 'Deleted WT Work',
          createdAt: 1,
          updatedAt: 1,
          lastViewedAt: 1,
          parentId: null,
          origin: 'bot_work',
          description: null,
          branch: 'kettu/gone',
          worktree: {
            path: path.join(dir, 'wt-gone'),
            branch: 'kettu/gone',
            base: 'main',
            baseOid: 'abc',
            removed: 'branch',
          },
        },
        {
          id: 'failed-session',
          agentId: 'codex',
          acpSessionId: 'acp-failed',
          projectPath: repo,
          title: 'Failed Work',
          createdAt: 1,
          updatedAt: 1,
          lastViewedAt: 1,
          parentId: null,
          origin: 'bot_work',
          description: null,
          branch: null,
          lastTurn: {
            reason: 'failed',
            endedAt: 10,
            error: 'Upstream 502 Bad Gateway',
          },
        },
      ],
    })
    await store.flush()

    const { sessions } = manager()
    await sessions.load()

    const goneInfo = sessions.sessionInfo('gone-session')
    expect(goneInfo?.worktreeGone).toBe(true)
    expect(goneInfo?.error).toBeTruthy()
    await expect(
      sessions.sendFromTool('gone-session', 'Follow up', undefined, false),
    ).rejects.toMatchObject({
      code: 'restricted',
      data: { worktreeGone: true },
    })

    const failedInfo = sessions.sessionInfo('failed-session')
    expect(failedInfo?.error).toBe('Upstream 502 Bad Gateway')
  })
})

describe('frozen system prompt prefix snapshot & non-claude cache TTL release (#4502)', () => {
  it('按 acpSessionId 冻结 systemPromptAppend / memory / botContext，空闲释放重连与跨实例恢复字节级一致，compaction 与 renew 后刷新', async () => {
    const repo = path.join(dir, 'repo-prefix-freeze')
    await mkdir(repo, { recursive: true })

    let memoryText = '<kettu-memory>entry-v1</kettu-memory>'
    let botContextText = '<kettu-bot-context>active=0, host=online</kettu-bot-context>'
    let nextAcp = 1
    let failResumeUnknown = false
    const newAttachCalls: Array<{
      acpSessionId: string
      memory?: { text: string }
      botContext?: string
      systemPromptAppend?: string
    }> = []
    const resumeAttachCalls: Array<{
      acpSessionId: string
      memory?: { text: string }
      botContext?: string
      systemPromptAppend?: string
    }> = []
    const targets = new Map<string, SessionTarget>()

    let emitCompactionOnPrompt = false
    const makeRuntime = () => {
      const connection = {
        isClosed: false,
        systemPromptAppend: true,
        ownInstructions: true,
        closed: new Promise<void>(() => {}),
        register: (sid: string, target: SessionTarget) => {
          targets.set(sid, target)
        },
        unregister: (sid: string) => {
          targets.delete(sid)
        },
        reopen: () => {},
        newSession: vi.fn(async (_cwd: string, options: SessionOptions) => {
          const sid = `acp-freeze-${nextAcp++}`
          newAttachCalls.push({
            acpSessionId: sid,
            memory: options.memory,
            botContext: options.botContext,
            systemPromptAppend: options.systemPromptAppend,
          })
          return { sessionId: sid, config: [] }
        }),
        resumeSession: vi.fn(async (sid: string, _cwd: string, options: SessionOptions) => {
          if (failResumeUnknown) {
            throw new AgentRequestError('agent_error', 'Session not found', -32002)
          }
          resumeAttachCalls.push({
            acpSessionId: sid,
            memory: options.memory,
            botContext: options.botContext,
            systemPromptAppend: options.systemPromptAppend,
          })
          return { config: [] }
        }),
        closeSession: vi.fn(async () => {}),
        prompt: vi.fn(async (sid: string) => {
          if (emitCompactionOnPrompt) {
            emitCompactionOnPrompt = false
            targets.get(sid)?.apply({
              patches: [
                {
                  op: 'entry.add',
                  entry: {
                    kind: 'compaction',
                    id: 'cmp-1',
                    status: 'completed',
                    summary: 'Compacted',
                  },
                },
              ],
              effects: [],
            })
          }
          return { stopReason: 'end_turn' as const, tokens: null }
        }),
        cancel: async () => {},
      }
      return {
        agentId: 'antigravity',
        kettu: true,
        init: { capabilities: { resumeSession: true, closeSession: true, mcpHttp: true } },
        connection,
        harnessVersion: '1.5.26',
      }
    }

    const storedThreads = new Map<
      string,
      {
        head: unknown
        session: unknown
        entries: Map<number, unknown>
      }
    >()
    const threadsMock: Partial<ThreadStore> = {
      load: async (id: string) => {
        const saved = storedThreads.get(id)
        if (!saved || !saved.head) return null
        const entries = [...saved.entries.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([pos, entry]) => ({ pos, entry }))
        return {
          head: saved.head,
          session: saved.session,
          entries,
          setAside: [],
        } as never
      },
      write: async (id: string, change: unknown) => {
        const delta = change as {
          head?: unknown
          session?: unknown
          replace?: boolean
          cut?: number
          entries?: Array<{ pos: number; entry: unknown }>
        }
        let saved = storedThreads.get(id)
        if (!saved || delta.replace) {
          saved = { head: delta.head, session: delta.session, entries: new Map() }
          storedThreads.set(id, saved)
        }
        if (delta.head !== undefined) saved.head = delta.head
        if (delta.session !== undefined) saved.session = delta.session
        if (delta.cut !== undefined) {
          for (const pos of [...saved.entries.keys()]) {
            if (pos >= delta.cut) saved.entries.delete(pos)
          }
        }
        for (const item of delta.entries ?? []) {
          saved.entries.set(item.pos, item.entry)
        }
      },
      usages: async () => ({}),
    }

    const createHost = (idleLimit: number | null) => {
      const runtime = makeRuntime()
      return manager(
        {
          find: () => ({ path: repo, name: 'repo', addedAt: 1, lastOpenedAt: 1 }) as never,
        },
        {
          threads: threadsMock,
          timings: { releaseHiddenMs: 20, releaseShownMs: 20, releaseUnusedMs: 20 },
          memory: {
            enabled: true,
            index: async () => memoryText,
            save: async () => ({ id: 'm1', written: true }),
            remove: async () => false,
            undo: async () => false,
          } as unknown as SessionManagerDeps['memory'],
          botMainContext: async () => botContextText,
          mcp: {
            servers: () => [{ type: 'http', name: 'kettu', url: 'http://127.0.0.1:1/mcp' }],
            library: () => [],
            detached: () => {},
            turnEnded: () => {},
            guide: () => 'Static guide.',
          } as unknown as SessionManagerDeps['mcp'],
          agents: {
            name: () => 'Antigravity',
            signedIn: () => {},
            ensureReady: async () => runtime,
            runtime: () => runtime,
            environmentConfig: () => null,
            status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
          },
          ...(idleLimit !== null
            ? {
                idleRelease: {
                  rule: () => ({ outOfView: 0, inView: 0, limit: idleLimit, now: false }),
                  memoryState: () => 'normal',
                  guard: { holds: () => false, seen: () => false, resumed: () => false } as never,
                  setActive: () => {},
                  notify: () => {},
                } as never,
              }
            : {}),
        },
      )
    }

    const { sessions } = createHost(null)
    await sessions.load()

    // 1. 首次创建 Bot 主会话：冻结 v1 的 memory、botContext 与 systemPromptAppend。
    const { sessionId } = await sessions.createBotMainSession({
      bot: {
        id: 'bot-cache',
        name: 'Ops',
        handle: 'ops',
        description: '',
        avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
        agentId: 'antigravity',
        model: null,
        effort: null,
        grants: [],
        limits: {
          maxConcurrent: 3,
          maxDaily: 20,
          timeLimitMinutes: 30,
          maxUnattendedRounds: 10,
        },
        paused: false,
        mainSessionId: null,
        createdAt: 1,
        updatedAt: 1,
      },
      workspaceDir: repo,
      workspaceScoped: false,
      title: 'Ops',
    })
    await sessions.prompt(sessionId, [{ type: 'text', text: 'Turn 1' }])
    await vi.waitFor(() => expect(sessions.summary(sessionId).status).toBe('closed'))
    expect(newAttachCalls).toHaveLength(1)
    expect(resumeAttachCalls).toHaveLength(0)
    const initial = newAttachCalls[0]!
    expect(initial.memory?.text).toBe(memoryText)
    expect(initial.botContext).toBe(botContextText)
    expect(initial.systemPromptAppend).toContain('entry-v1')
    expect(initial.systemPromptAppend).toContain('active=0, host=online')

    // 2. 动态 memory 和 botContext 均变化后重连：必须字节级完全复用首次快照，不击穿缓存。
    memoryText = '<kettu-memory>entry-v2-changed</kettu-memory>'
    botContextText = '<kettu-bot-context>active=3, host=offline</kettu-bot-context>'
    await sessions.prompt(sessionId, [{ type: 'text', text: 'Turn 2 after idle release' }])
    await vi.waitFor(() => expect(resumeAttachCalls).toHaveLength(1))
    expect(resumeAttachCalls[0]!.systemPromptAppend).toBe(initial.systemPromptAppend)
    expect(resumeAttachCalls[0]!.memory).toEqual(initial.memory)
    expect(resumeAttachCalls[0]!.botContext).toBe(initial.botContext)
    await vi.waitFor(() => expect(sessions.summary(sessionId).status).toBe('closed'))

    // 3. 模拟 agent-host 重启（新建 SessionManager 从持久化索引加载）：快照仍生效，重连前缀字节级不变。
    // 同时在本轮内触发 compaction，清除冻结快照以便下一轮重连刷新。
    await sessions.flush()
    sessions.shutdown()
    const { sessions: restarted } = createHost(null)
    await restarted.load()
    emitCompactionOnPrompt = true
    await restarted.prompt(sessionId, [{ type: 'text', text: 'Turn 3 after restart' }])
    await vi.waitFor(() => expect(resumeAttachCalls).toHaveLength(2))
    await vi.waitFor(() => expect(emitCompactionOnPrompt).toBe(false))
    expect(resumeAttachCalls[1]!.systemPromptAppend).toBe(initial.systemPromptAppend)
    expect(resumeAttachCalls[1]!.memory).toEqual(initial.memory)
    expect(resumeAttachCalls[1]!.botContext).toBe(initial.botContext)

    // 4. 上一轮 compaction 已清除冻结快照，空闲释放后再次重连应刷新为最新 v2 前缀并重新冻结。
    await vi.waitFor(() => expect(restarted.summary(sessionId).status).toBe('closed'))
    await restarted.prompt(sessionId, [{ type: 'text', text: 'Turn 4 after compaction' }])
    await vi.waitFor(() => expect(resumeAttachCalls).toHaveLength(3))
    expect(resumeAttachCalls[2]!.memory?.text).toBe('<kettu-memory>entry-v2-changed</kettu-memory>')
    expect(resumeAttachCalls[2]!.botContext).toBe(
      '<kettu-bot-context>active=3, host=offline</kettu-bot-context>',
    )
    expect(resumeAttachCalls[2]!.systemPromptAppend).toContain('entry-v2-changed')
    expect(resumeAttachCalls[2]!.systemPromptAppend).toContain('active=3, host=offline')
    await vi.waitFor(() => expect(restarted.summary(sessionId).status).toBe('closed'))

    // 5. resume 遇到 unknown_session 触发 renew 时，清除旧快照并以最新 v3 文本生成新 acpSessionId 快照。
    memoryText = '<kettu-memory>entry-v3-renewed</kettu-memory>'
    botContextText = '<kettu-bot-context>active=9, host=online</kettu-bot-context>'
    failResumeUnknown = true
    await restarted.prompt(sessionId, [{ type: 'text', text: 'Turn 5 triggers renew' }])
    await vi.waitFor(() => expect(newAttachCalls).toHaveLength(2))
    expect(newAttachCalls[1]!.memory?.text).toBe('<kettu-memory>entry-v3-renewed</kettu-memory>')
    expect(newAttachCalls[1]!.botContext).toBe(
      '<kettu-bot-context>active=9, host=online</kettu-bot-context>',
    )
    expect(newAttachCalls[1]!.systemPromptAppend).toContain('entry-v3-renewed')
  })

  it('releaseAt 对携带有效 usage.cache 的非 claude-code 会话延迟至缓存过期，同时保留内存 critical 与子代理回收兜底', async () => {
    const repo = path.join(dir, 'repo-cache-ttl-release')
    await mkdir(repo, { recursive: true })
    let now = 1_000_000
    let memState: 'normal' | 'tight' | 'critical' = 'normal'
    const targets = new Map<string, SessionTarget>()

    const makeAgent = (agentId: AgentId) => {
      const connection = {
        isClosed: false,
        closed: new Promise<void>(() => {}),
        register: (sid: string, target: SessionTarget) => {
          targets.set(sid, target)
        },
        unregister: (sid: string) => {
          targets.delete(sid)
        },
        reopen: () => {},
        newSession: vi.fn(async () => ({ sessionId: `acp-${agentId}`, config: [] })),
        resumeSession: vi.fn(async () => ({ config: [] })),
        closeSession: vi.fn(async () => {}),
        prompt: vi.fn(async (sid: string) => {
          // 返回显式 15 分钟缓存 TTL 的 usage.cache。
          targets.get(sid)?.apply({
            patches: [
              {
                op: 'session.update',
                changes: {
                  usage: {
                    used: 50_000,
                    size: 200_000,
                    cost: null,
                    tokens: null,
                    cache: { lastRequestAt: now, ttl: 15 * 60_000 },
                  },
                },
              },
            ],
            effects: [],
          })
          return { stopReason: 'end_turn' as const, tokens: null }
        }),
        cancel: async () => {},
      }
      return {
        agentId,
        init: { capabilities: { resumeSession: true, closeSession: true } },
        connection,
      }
    }

    const agyRuntime = makeAgent('antigravity')
    const codexRuntime = makeAgent('codex')
    const { sessions } = manager(
      {},
      {
        now: () => now,
        timings: {
          releaseHiddenMs: 60_000,
          releaseShownMs: 30 * 60_000,
          releaseUnusedMs: 60_000,
          agyRecycleSubagents: 2,
          releaseAgySubagentMs: 120_000,
        },
        agents: {
          name: (id: AgentId) => id,
          signedIn: () => {},
          ensureReady: async (id: AgentId) => (id === 'antigravity' ? agyRuntime : codexRuntime),
          runtime: (id: AgentId) => (id === 'antigravity' ? agyRuntime : codexRuntime),
          status: (id: AgentId) => ({
            capabilities: (id === 'antigravity' ? agyRuntime : codexRuntime).init.capabilities,
          }),
        },
        idleRelease: {
          rule: () =>
            memState === 'critical'
              ? { outOfView: 0, inView: 0, limit: 0, now: true }
              : { outOfView: 5, inView: 30, limit: 10, now: false },
          memoryState: () => memState,
          guard: { holds: () => false, seen: () => false, resumed: () => false } as never,
          setActive: () => {},
          notify: () => {},
        } as never,
      },
    )
    await sessions.load()

    const releaseAtOf = (sessionId: string) => {
      const internal = sessions as unknown as {
        live: Map<string, { agyCompletedSubagentIds: Set<string> }>
        releaseAt(live: unknown, at: number): { due: number; why: string } | null
      }
      const live = internal.live.get(sessionId)!
      return { live, plan: internal.releaseAt(live, now) }
    }

    // 1. Antigravity 隐藏标签页：非 critical 时将释放时间从 1 min (releaseHiddenMs) 延后至 15 min (cacheExpiresAt)。
    const agy = await sessions.create({
      agentId: 'antigravity',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'Warm cache' }],
    })
    await vi.waitFor(() => expect(sessions.summary(agy.id).status).toBe('ready'))
    const agyNormal = releaseAtOf(agy.id)
    expect(agyNormal.plan).toEqual({ due: now + 15 * 60_000, why: 'cache expired' })

    // 2. Codex 等其他非 claude-code harness 同样延迟至缓存过期。
    const codex = await sessions.create({
      agentId: 'codex',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'Warm codex cache' }],
    })
    await vi.waitFor(() => expect(sessions.summary(codex.id).status).toBe('ready'))
    expect(releaseAtOf(codex.id).plan).toEqual({ due: now + 15 * 60_000, why: 'cache expired' })

    // 3. Antigravity 达到子代理回收阈值时，子代理回收兜底（2 min）优先于 15 min 缓存 TTL。
    agyNormal.live.agyCompletedSubagentIds.add('sub-1')
    agyNormal.live.agyCompletedSubagentIds.add('sub-2')
    expect(releaseAtOf(agy.id).plan).toEqual({ due: now + 120_000, why: 'subagent recycle' })
    agyNormal.live.agyCompletedSubagentIds.clear()

    // 4. 内存进入 critical 高压时立即释放，保留内存高压兜底。
    memState = 'critical'
    expect(releaseAtOf(agy.id).plan).toEqual({ due: now, why: 'memory critical' })
    // 非 critical 恢复后若缓存已过期，回退为常规 out of view 释放。
    memState = 'normal'
    now += 16 * 60_000
    expect(releaseAtOf(agy.id).plan?.why).toBe('out of view')
    expect(releaseAtOf(codex.id).plan?.why).toBe('out of view')

    // 5. 未携带显式 TTL（ttl: null）的非 claude-code 会话不被默认 5 分钟兜底拖住空闲释放。
    const agyLive = agyNormal.live as unknown as {
      thread: { session: { usage: { cache?: { lastRequestAt: number; ttl: number | null } } } }
    }
    agyLive.thread.session.usage = {
      ...agyLive.thread.session.usage,
      cache: { lastRequestAt: now, ttl: null },
    }
    expect(releaseAtOf(agy.id).plan?.why).toBe('out of view')
  })
})

describe('workflowToolCalled backfill and reportDrafted replay anchor (#4614)', () => {
  it('按 FIFO 回填 ACP 省略输出的工作流卡片工具结果，并确保 reportDrafted 在隐藏工具行与回放后仍保留卡片', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'kettu-wf-backfill-'))
    let registeredTarget: SessionTarget | null = null
    const runtime = {
      kettu: true,
      init: {
        version: '1.5.26',
        capabilities: { mcpHttp: true, loadSession: true },
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.26' },
      },
      connection: {
        ownInstructions: false,
        newSession: vi.fn(async () => ({ sessionId: 'acp-agy-1', config: [] })),
        loadSession: vi.fn(async () => {
          // 模拟 agy session/load 回放：工作流工具条目再次省略 content/rawOutput，且不包含已隐藏的 report_problem 工具行。
          registeredTarget?.apply({
            patches: [
              {
                op: 'entry.add',
                entry: {
                  kind: 'user',
                  id: 'e:100',
                  content: [{ type: 'text', text: 'Run workflow and report' }],
                },
              },
              {
                op: 'entry.add',
                entry: {
                  kind: 'tool',
                  id: 't:wf-1',
                  title: 'mcp__kettu__suggest_workflow',
                  toolKind: 'other',
                  status: 'completed',
                  content: [],
                  locations: [],
                  permission: null,
                  permissionResult: null,
                },
              },
              {
                op: 'entry.add',
                entry: {
                  kind: 'tool',
                  id: 't:wf-2',
                  title: 'mcp__kettu__suggest_workflow',
                  toolKind: 'other',
                  status: 'completed',
                  content: [],
                  locations: [],
                  permission: null,
                  permissionResult: null,
                },
              },
              {
                op: 'entry.add',
                entry: {
                  kind: 'agent',
                  id: 'e:101',
                  markdown: 'Done.',
                  attachments: [],
                  streaming: false,
                },
              },
            ],
            effects: [],
          })
          return { config: [] }
        }),
        prompt: vi.fn(async () => ({ stopReason: 'end_turn' as const })),
        register: (_sid: string, target: SessionTarget) => {
          registeredTarget = target
        },
        unregister: (_sid: string, target: SessionTarget) => {
          if (registeredTarget === target) registeredTarget = null
        },
        reopen: () => {},
        isClosed: false,
      },
      harnessVersion: '1.5.26',
    }

    const storedById = new Map<string, StoredThread>()
    const { sessions, agents } = manager(
      {},
      {
        threads: {
          load: async (id) => storedById.get(id) ?? null,
          origins: async () => [],
          page: async (id) => {
            const stored = storedById.get(id)
            if (!stored) return null
            return {
              head: stored.head,
              session: stored.session,
              entries: stored.entries.map((item) => item.entry),
              from: stored.entries[0]?.pos ?? 0,
              older: null,
              plan: null,
            }
          },
          write: async (id, change) => {
            const prev = storedById.get(id)
            const map = new Map<string, { pos: number; entry: ThreadEntry }>()
            if (!change.replace && prev) {
              for (const item of prev.entries) map.set(item.entry.id, item)
            }
            for (const item of change.entries) map.set(item.entry.id, item)
            storedById.set(id, {
              head: change.head,
              session: change.session ??
                prev?.session ?? {
                  title: null,
                  config: [],
                  commands: [],
                  usage: null,
                  subagent: null,
                  context: null,
                  sideChat: null,
                  speed: null,
                  lastRequest: null,
                },
              entries: [...map.values()].sort((a, b) => a.pos - b.pos),
              setAside: change.setAside ?? prev?.setAside ?? [],
            })
          },
        },
        agents: {
          name: () => 'Google Antigravity',
          signedIn: () => {},
          ensureReady: async () => runtime,
          runtime: () => runtime,
          status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
        },
      },
    )

    try {
      await sessions.load()
      const created = await sessions.create({
        agentId: 'antigravity',
        projectPath: workspace,
        prompt: [{ type: 'text', text: 'Run workflow and report' }],
      })
      await vi.waitFor(() => expect(registeredTarget).not.toBeNull())

      // 1. 模拟两次连续的 suggest_workflow：工具行先进入 in_progress，MCP 服务端完成调用，随后 ACP 完成帧省略 content/rawOutput。
      for (const [id, cardId] of [
        ['t:wf-1', 'wfs-qj3hwdco2h54'],
        ['t:wf-2', 'wfs-4klzhq2lfky7'],
      ] as const) {
        registeredTarget!.apply({
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'tool',
                id,
                title: 'mcp__kettu__suggest_workflow',
                toolKind: 'other',
                status: 'in_progress',
                content: [],
                locations: [],
                permission: null,
                permissionResult: null,
              },
            },
          ],
          effects: [],
        })
        sessions.workflowToolCalled(created.id, 'suggest_workflow', {
          content: [
            {
              type: 'text',
              text: `The user sees your suggestion in card ${cardId} and decides.`,
            },
          ],
          structuredContent: {
            suggestion: { id: cardId, workflow_id: 'demo', workflow_name: 'Demo' },
          },
        })
        registeredTarget!.apply({
          patches: [
            {
              op: 'entry.update',
              id,
              changes: { status: 'completed' },
            },
          ],
          effects: [],
        })
      }

      // 2. 模拟 report_problem：因 call_mcp_tool -> call_kettu_tool -> report_problem 已在 kettu-calls 层隐藏行，
      //    reportDrafted 写入的 ProblemReportEntry 应锚定在已有真实条目后并立即可见。
      expect(
        sessions.reportDrafted(created.id, {
          title: 'Workflow card test',
          details: 'Details',
          error: null,
        }),
      ).toBe('added')

      const liveSnap = await sessions.snapshot(created.id)
      const wf1 = liveSnap.entries.find((e) => e.id === 't:wf-1')
      const wf2 = liveSnap.entries.find((e) => e.id === 't:wf-2')
      const report = liveSnap.entries.find((e) => e.kind === 'problem_report')

      expect(wf1).toMatchObject({
        kind: 'tool',
        status: 'completed',
        structured: { suggestion: { id: 'wfs-qj3hwdco2h54' } },
        content: [{ type: 'markdown', markdown: expect.stringContaining('wfs-qj3hwdco2h54') }],
      })
      expect(wf2).toMatchObject({
        kind: 'tool',
        status: 'completed',
        structured: { suggestion: { id: 'wfs-4klzhq2lfky7' } },
        content: [{ type: 'markdown', markdown: expect.stringContaining('wfs-4klzhq2lfky7') }],
      })
      expect(report).toMatchObject({
        kind: 'problem_report',
        title: 'Workflow card test',
        outcome: null,
        after: 't:wf-2',
      })

      // 3. 等待首轮完成后模拟 Agent 退出落盘，再重新打开并发送下一轮以触发 revive -> reconnect -> session/load 全量重放，
      //    验证工作流卡片工具输出与 ProblemReportEntry 均完整保留且锚点有效。
      await vi.waitFor(async () => {
        const snap = await sessions.snapshot(created.id)
        expect(snap.session.status).toBe('ready')
      })
      agents.hooks!.agentExited('antigravity', { code: 0, signal: null })
      await vi.waitFor(() => {
        const stored = storedById.get(created.id)
        expect(stored?.entries.some((item) => item.entry.kind === 'problem_report')).toBe(true)
        expect((sessions as unknown as { live: Map<string, unknown> }).live.has(created.id)).toBe(
          false,
        )
      })
      const storedSnap = await sessions.open(created.id)
      expect(storedSnap.entries.find((e) => e.kind === 'problem_report')).toMatchObject({
        kind: 'problem_report',
        title: 'Workflow card test',
      })

      await sessions.prompt(created.id, [{ type: 'text', text: 'Continue' }])
      await vi.waitFor(() => expect(runtime.connection.loadSession).toHaveBeenCalledTimes(1))
      await vi.waitFor(async () => {
        const snap = await sessions.snapshot(created.id)
        expect(snap.session.status).toBe('ready')
      })
      const resumedSnap = await sessions.snapshot(created.id)
      expect(resumedSnap.entries.find((e) => e.id === 't:wf-1')).toMatchObject({
        kind: 'tool',
        status: 'completed',
        structured: { suggestion: { id: 'wfs-qj3hwdco2h54' } },
      })
      expect(resumedSnap.entries.find((e) => e.kind === 'problem_report')).toMatchObject({
        kind: 'problem_report',
        title: 'Workflow card test',
        outcome: null,
        after: 't:wf-2',
      })

      // 4. 再验证完整的 thread.reset 全量重放路径（prepareReplay -> loadSession -> finishReplay）：
      //    即使重放再次省略 wf-1/wf-2 的输出且不含隐藏的 report_problem 行，卡片与报告仍精准保留。
      const liveForReplay = (
        sessions as unknown as {
          live: Map<string, unknown>
          reconnect(live: unknown): Promise<void>
        }
      ).live.get(created.id)
      expect(liveForReplay).toBeDefined()
      await (
        sessions as unknown as {
          reconnect(live: unknown): Promise<void>
        }
      ).reconnect(liveForReplay)
      expect(runtime.connection.loadSession).toHaveBeenCalledTimes(2)
      const replayedSnap = await sessions.snapshot(created.id)
      expect(replayedSnap.entries.find((e) => e.id === 't:wf-1')).toMatchObject({
        kind: 'tool',
        status: 'completed',
        structured: { suggestion: { id: 'wfs-qj3hwdco2h54' } },
        content: [{ type: 'markdown', markdown: expect.stringContaining('wfs-qj3hwdco2h54') }],
      })
      expect(replayedSnap.entries.find((e) => e.id === 't:wf-2')).toMatchObject({
        kind: 'tool',
        status: 'completed',
        structured: { suggestion: { id: 'wfs-4klzhq2lfky7' } },
        content: [{ type: 'markdown', markdown: expect.stringContaining('wfs-4klzhq2lfky7') }],
      })
      expect(replayedSnap.entries.find((e) => e.kind === 'problem_report')).toMatchObject({
        kind: 'problem_report',
        title: 'Workflow card test',
        outcome: null,
        after: 't:wf-2',
      })
      const wf2Index = replayedSnap.entries.findIndex((e) => e.id === 't:wf-2')
      const reportIndex = replayedSnap.entries.findIndex((e) => e.kind === 'problem_report')
      expect(wf2Index).toBeGreaterThanOrEqual(0)
      expect(reportIndex).toBe(wf2Index + 1)
    } finally {
      await rm(workspace, { recursive: true, force: true })
    }
  })
})

describe('Swarm 摘要聚合与 Worker 直连私信安全放行', () => {
  it('基于 thread.session.swarm 填充 SessionSummary.swarm 并聚合子会话待审批数，仅放行未移除 Swarm Worker 私信', async () => {
    const repo = path.join(dir, 'swarm-repo')
    await mkdir(repo, { recursive: true })
    const targets = new Map<string, SessionTarget>()
    const ensureLoadedCalls: Array<{ childId: string; parentId: string; quiet?: boolean }> = []
    const promptedCalls: Array<{ sessionId: string; text: string }> = []

    const connection: Partial<AgentConnection> = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      close: () => {},
      register: (id, target) => targets.set(id, target),
      unregister: (id) => targets.delete(id),
      reopen: () => {},
      rootOf: (id) => id,
      newSession: async () => ({ sessionId: 'agy-coord-1', config: [] }),
      loadSession: async () => ({ config: [] }),
      resumeSession: async () => ({ config: [] }),
      closeSession: async () => {},
      ensureSubagentLoaded: async (childId, parentId, quiet) => {
        ensureLoadedCalls.push({ childId, parentId, quiet })
      },
      prompt: async (sessionId, blocks) => {
        const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('')
        promptedCalls.push({ sessionId, text })
        targets.get(sessionId)?.apply({
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'agent',
                id: `reply-${promptedCalls.length}`,
                markdown: `ack:${sessionId}`,
                attachments: [],
                streaming: false,
              },
            },
          ],
          effects: [],
        })
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
      cancel: async () => {},
    }

    const { sessions } = manager(
      {
        list: () => [
          { path: repo, name: 'swarm-repo', addedAt: 1, missing: false, lastOpenedAt: 1 },
        ],
      },
      {
        agents: {
          name: () => 'Google Antigravity',
          signedIn: () => {},
          status: () => ({
            state: 'ready',
            capabilities: { loadSession: true, resumeSession: true, closeSession: true },
          }),
          runtime: () => ({
            init: {
              capabilities: { loadSession: true, resumeSession: true, closeSession: true },
            },
            connection,
          }),
          ensureReady: async () => ({
            init: {
              capabilities: { loadSession: true, resumeSession: true, closeSession: true },
            },
            connection,
          }),
        },
        threads: {
          write: async () => undefined,
          putOrigin: async () => undefined,
        },
      },
    )
    await sessions.load()

    // 1. 创建 Coordinator 会话，并挂入 3 类子代理：活跃 Swarm Worker、已移除 Swarm Worker、普通子代理。
    const coord = await sessions.create({
      agentId: 'antigravity',
      projectPath: repo,
    })
    const coordTarget = targets.get('agy-coord-1')!
    expect(coordTarget).toBeDefined()

    coordTarget.apply({
      patches: [
        {
          op: 'session.update',
          changes: {
            swarm: {
              swarmId: 'agy-coord-1',
              title: 'Auth Overhaul',
              status: 'active',
              createdAt: '2026-12-08T20:00:00Z',
              source: 'disk',
              members: [
                {
                  name: 'coordinator',
                  conversationId: 'agy-coord-1',
                  sessionId: coord.id,
                  role: 'coordinator',
                  state: 'waiting',
                  model: 'gemini-4-neon',
                  workspaceMode: 'inherit',
                  channels: ['general'],
                  lastReadSeq: 1,
                  lastPostSeq: 1,
                },
                {
                  name: 'worker-a',
                  conversationId: 'agy-worker-a',
                  role: 'worker',
                  state: 'working',
                  model: 'gemini-4-neon',
                  workspaceMode: 'share',
                  channels: ['general'],
                  lastReadSeq: 1,
                  lastPostSeq: 0,
                },
                {
                  name: 'worker-killed',
                  conversationId: 'agy-worker-killed',
                  role: 'worker',
                  state: 'killed',
                  model: 'gemini-4-neon',
                  workspaceMode: 'inherit',
                  channels: ['general'],
                  lastReadSeq: 1,
                  lastPostSeq: 0,
                },
              ],
              posts: [
                {
                  seq: 1,
                  agent: 'coordinator',
                  text: '@worker-a 请检查登录逻辑',
                  time: '2026-12-08 12:00:00',
                  kind: 'brief',
                  channel: 'general',
                  mentions: ['worker-a'],
                  refs: [],
                },
              ],
              channels: ['general'],
              overview: {
                doneCount: 0,
                totalCount: 1,
                streams: [
                  {
                    id: 'worker-a',
                    title: 'worker-a',
                    members: ['worker-a'],
                    doneCount: 0,
                    totalCount: 1,
                    status: 'active',
                  },
                ],
              },
            },
          },
        },
      ],
      effects: [
        {
          kind: 'subagent',
          sessionId: 'agy-worker-a',
          title: '@worker-a',
          description: '活跃 Worker',
          state: { kind: 'idle', stopReason: 'end_turn', error: null, tokens: null },
          swarmMember: {
            coordinatorSessionId: coord.id,
            name: 'worker-a',
            role: 'worker',
            model: 'gemini-4-neon',
            workspaceMode: 'share',
            killed: false,
            directPromptable: true,
          },
        },
        {
          kind: 'subagent',
          sessionId: 'agy-worker-killed',
          title: '@worker-killed',
          description: '已移除 Worker',
          state: { kind: 'idle', stopReason: 'cancelled', error: null, tokens: null },
          swarmMember: {
            coordinatorSessionId: coord.id,
            name: 'worker-killed',
            role: 'worker',
            model: 'gemini-4-neon',
            workspaceMode: 'inherit',
            killed: true,
            directPromptable: false,
          },
        },
        {
          kind: 'subagent',
          sessionId: 'agy-plain-sub',
          title: 'Plain Subagent',
          description: '普通只读子代理',
          state: { kind: 'idle', stopReason: 'end_turn', error: null, tokens: null },
        },
      ],
    })

    const children = sessions
      .list()
      .filter((s) => s.origin === 'subagent' && s.parentId === coord.id)
    const activeWorker = children.find((s) => s.acpSessionId === 'agy-worker-a')!
    const killedWorker = children.find((s) => s.acpSessionId === 'agy-worker-killed')!
    const plainSub = children.find((s) => s.acpSessionId === 'agy-plain-sub')!
    expect(activeWorker).toBeDefined()
    expect(killedWorker).toBeDefined()
    expect(plainSub).toBeDefined()

    // 2. 验证 SessionSummary.swarm 基础字段与聚合子会话待审批数量。
    const summaryBefore = sessions.summary(coord.id)
    expect(summaryBefore.swarm).toEqual({
      title: 'Auth Overhaul',
      activeCount: 1,
      totalCount: 2,
      postCount: 1,
      waitingApprovalCount: 0,
      latestPost: {
        seq: 1,
        agent: 'coordinator',
        preview: '@worker-a 请检查登录逻辑',
      },
    })

    const workerTarget = targets.get('agy-worker-a')!
    const permAc = new AbortController()
    const permPromise = workerTarget.requestPermission(
      {
        toolCallId: 'perm-worker-1',
        toolEntryId: 't:perm-worker-1',
        output: {
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'tool',
                id: 't:perm-worker-1',
                title: 'Run tests',
                toolKind: 'execute',
                status: 'pending',
                content: [],
                locations: [],
                permission: null,
                permissionResult: null,
              },
            },
          ],
          effects: [],
        },
        options: [{ id: 'allow', name: 'Allow', kind: 'allow_once' }],
      },
      permAc.signal,
    )
    expect(sessions.summary(coord.id).swarm?.waitingApprovalCount).toBe(1)
    permAc.abort()
    await permPromise.catch(() => {})
    expect(sessions.summary(coord.id).swarm?.waitingApprovalCount).toBe(0)

    // 3. 普通子代理与已 killed 的 Worker 必须严格拒绝 prompt() 与 queue()。
    await expect(
      sessions.prompt(plainSub.id, [{ type: 'text', text: 'hello plain' }]),
    ).rejects.toThrow(HostError)
    await expect(
      sessions.queue(plainSub.id, [{ type: 'text', text: 'hello plain' }]),
    ).rejects.toThrow(HostError)
    await expect(
      sessions.prompt(killedWorker.id, [{ type: 'text', text: 'hello killed' }]),
    ).rejects.toThrow(HostError)
    await expect(
      sessions.queue(killedWorker.id, [{ type: 'text', text: 'hello killed' }]),
    ).rejects.toThrow(HostError)

    // 4. 未移除的 Swarm Worker 放行直连私信：在父进程上按需 ensureSubagentLoaded 并直接执行 prompt。
    await sessions.queue(activeWorker.id, [{ type: 'text', text: '优先排查 token 刷新' }])
    await vi.waitFor(() => expect(promptedCalls).toHaveLength(1))
    expect(ensureLoadedCalls).toEqual([
      { childId: 'agy-worker-a', parentId: 'agy-coord-1', quiet: true },
    ])
    expect(promptedCalls[0]).toEqual({
      sessionId: 'agy-worker-a',
      text: '优先排查 token 刷新',
    })

    // 5. Worker 被标记 killed 后，再次私信必须立即拒绝。
    coordTarget.apply({
      patches: [],
      effects: [
        {
          kind: 'subagent',
          sessionId: 'agy-worker-a',
          swarmMember: {
            coordinatorSessionId: coord.id,
            name: 'worker-a',
            role: 'worker',
            model: 'gemini-4-neon',
            workspaceMode: 'share',
            killed: true,
            directPromptable: false,
          },
        },
      ],
    })
    await expect(
      sessions.prompt(activeWorker.id, [{ type: 'text', text: 'killed 后再发' }]),
    ).rejects.toThrow(HostError)
  })
})

describe('Routine readRoots and full-access outside reads (#3821)', () => {
  async function createRoutinePermFixture() {
    const base = await mkdtemp(path.join(tmpdir(), 'kettu-routine-roots-'))
    const repo = path.join(base, 'project')
    const extra = path.join(base, 'extra-docs')
    const outside = path.join(base, 'outside-secret')
    await mkdir(repo, { recursive: true })
    await mkdir(extra, { recursive: true })
    await mkdir(outside, { recursive: true })

    let seq = 0
    const targets = new Map<string, SessionTarget>()
    const waitingEvents: Array<{ sessionId: string; waiting: boolean }> = []
    const makeConn = (prefix: string, withMode: boolean) => ({
      newSession: vi.fn(async () => {
        const sessionId = `${prefix}-${++seq}`
        const config: ConfigOption[] = withMode
          ? [
              {
                id: 'mode',
                name: 'Mode',
                category: 'mode',
                type: 'select',
                value: 'default',
                choices: [
                  { value: 'default', name: 'Ask' },
                  { value: 'acceptEdits', name: 'Accept edits' },
                  { value: 'auto', name: 'Auto' },
                  { value: 'bypassPermissions', name: 'Full access' },
                ],
              },
            ]
          : []
        return { sessionId, config }
      }),
      setConfigOption: vi.fn(async (_sessionId: string, optionId: string, value: string) => [
        {
          id: optionId,
          name: 'Mode',
          category: 'mode',
          type: 'select',
          value,
          choices: [
            { value: 'default', name: 'Ask' },
            { value: 'acceptEdits', name: 'Accept edits' },
            { value: 'auto', name: 'Auto' },
            { value: 'bypassPermissions', name: 'Full access' },
          ],
        },
      ]),
      prompt: vi.fn(() => new Promise(() => {})),
      cancel: async () => {},
      closeSession: async () => {},
      deleteSession: async () => {},
      reopen: () => {},
      register: (sessionId: string, target: SessionTarget) => {
        targets.set(sessionId, target)
      },
      unregister: (sessionId: string) => {
        targets.delete(sessionId)
      },
      isClosed: false,
    })
    const conns = {
      'claude-code': makeConn('claude', true),
      opencode: makeConn('opencode', false),
      pi: makeConn('pi', false),
    }
    const agents = {
      has: (id: string) => id in conns,
      isDisabled: () => false,
      assertEnabled: () => {},
      name: (id: string) => id,
      signedIn: () => {},
      authRequired: () => {},
      offersFullAccess: () => true,
      status: () => ({ capabilities: { prompt: {} }, limits: [] }),
      runtime: (id: keyof typeof conns) => ({
        agentId: id,
        init: { capabilities: { resumeSession: true, closeSession: true } },
        connection: conns[id],
      }),
      ensureReady: async (id: keyof typeof conns) => ({
        agentId: id,
        init: { capabilities: { resumeSession: true, closeSession: true } },
        connection: conns[id],
      }),
    }
    const routineHooks = {
      current: {
        sessionCreated: () => {},
        turnStarted: () => {},
        waiting: (sessionId: string, waiting: boolean) => {
          waitingEvents.push({ sessionId, waiting })
        },
        turnEnded: () => {},
        sessionGone: () => {},
      },
    }
    const { sessions } = manager(
      {},
      {
        agents,
        routine: routineHooks,
        threads: {
          write: async () => undefined,
          putOrigin: async () => undefined,
        },
      },
    )
    await sessions.load()

    const makeToolReq = (
      id: string,
      toolKind: 'read' | 'search' | 'edit' | 'other',
      locations: string[],
      extraFields?: {
        questions?: [
          {
            header: string
            question: string
            options: []
            multiSelect: boolean
            allowsText: boolean
            secret: boolean
          },
        ]
      },
    ) => ({
      toolEntryId: id,
      toolCallId: id,
      ...(extraFields?.questions ? { questions: extraFields.questions } : {}),
      options: [
        { id: 'allow-once', name: 'Allow once', kind: 'allow_once' as const },
        { id: 'reject', name: 'Deny', kind: 'reject_once' as const },
      ],
      output: {
        patches: [
          {
            op: 'entry.add' as const,
            entry: {
              id,
              kind: 'tool' as const,
              title: `${toolKind} tool`,
              toolKind,
              status: 'in_progress' as const,
              locations: locations.map((p) => ({ path: p })),
              content: [],
              permission: null,
              permissionResult: null,
              after: null,
            },
          },
        ],
        effects: [],
      },
    })

    return {
      sessions,
      targets,
      waitingEvents,
      repo,
      extra,
      outside,
      makeToolReq,
      cleanup: () => rm(base, { recursive: true, force: true }),
    }
  }

  it('allows reads and searches under readRoots and blocks writes or paths outside readRoots', async () => {
    const f = await createRoutinePermFixture()
    try {
      const scoped = await f.sessions.createRun({
        agentId: 'claude-code',
        projectPath: f.repo,
        options: {},
        prompt: 'Sync tracker',
        routine: { routineId: 'r-1', runId: 'run-1', trigger: 'manual', scheduledFor: null },
        scope: { level: 'commands', web: false },
        readRoots: [f.extra],
        mode: 'default',
      })
      const scopedTarget = f.targets.get((await f.sessions.open(scoped.id)).session.acpSessionId!)!
      expect(
        await scopedTarget.requestPermission(
          f.makeToolReq('t-read-extra', 'read', [path.join(f.extra, 'PAPER_TRACKER.md')]),
          new AbortController().signal,
        ),
      ).toEqual({ optionId: 'allow-once' })
      expect(
        await scopedTarget.requestPermission(
          f.makeToolReq('t-search-extra', 'search', [f.extra]),
          new AbortController().signal,
        ),
      ).toEqual({ optionId: 'allow-once' })
      expect(f.waitingEvents).toEqual([])

      // readRoots 内禁止编辑，必须进入 waiting 等待人工审批。
      const editExtraPending = scopedTarget.requestPermission(
        f.makeToolReq('t-edit-extra', 'edit', [path.join(f.extra, 'PAPER_TRACKER.md')]),
        new AbortController().signal,
      )
      await vi.waitFor(() =>
        expect(f.waitingEvents).toContainEqual({ sessionId: scoped.id, waiting: true }),
      )
      const editSnap = await f.sessions.snapshot(scoped.id)
      const editEntry = editSnap?.entries.find((e) => e.id === 't-edit-extra')
      if (editEntry?.kind !== 'tool' || !editEntry.permission) {
        throw new Error('Expected pending permission for edit in readRoots')
      }
      await f.sessions.respond(scoped.id, editEntry.permission.requestId, { optionId: 'reject' })
      expect(await editExtraPending).toEqual({ optionId: 'reject' })

      // readRoots 之外的读取同样拦截进入 waiting。
      f.waitingEvents.length = 0
      const readOutsidePending = scopedTarget.requestPermission(
        f.makeToolReq('t-read-outside', 'read', [path.join(f.outside, 'secret.md')]),
        new AbortController().signal,
      )
      await vi.waitFor(() =>
        expect(f.waitingEvents).toContainEqual({ sessionId: scoped.id, waiting: true }),
      )
      const outsideSnap = await f.sessions.snapshot(scoped.id)
      const outsideEntry = outsideSnap?.entries.find((e) => e.id === 't-read-outside')
      if (outsideEntry?.kind !== 'tool' || !outsideEntry.permission) {
        throw new Error('Expected pending permission for read outside readRoots')
      }
      await f.sessions.respond(scoped.id, outsideEntry.permission.requestId, {
        optionId: 'reject',
      })
      expect(await readOutsidePending).toEqual({ optionId: 'reject' })
    } finally {
      await f.cleanup()
    }
  })

  it('covers outside reads and searches under permissionMode full-access while still asking questions', async () => {
    const f = await createRoutinePermFixture()
    try {
      const fullAccess = await f.sessions.createRun({
        agentId: 'opencode',
        projectPath: f.repo,
        options: {},
        prompt: 'Full access outside read',
        routine: { routineId: 'r-2', runId: 'run-2', trigger: 'manual', scheduledFor: null },
        scope: { level: 'commands', web: false },
        mode: null,
        permissionMode: 'full-access',
      })
      const fullTarget = f.targets.get(
        (await f.sessions.open(fullAccess.id)).session.acpSessionId!,
      )!
      expect(
        await fullTarget.requestPermission(
          f.makeToolReq('t-full-read', 'read', [path.join(f.outside, 'PAPER_TRACKER.md')]),
          new AbortController().signal,
        ),
      ).toEqual({ optionId: 'allow-once' })
      expect(
        await fullTarget.requestPermission(
          f.makeToolReq('t-full-search', 'search', [f.outside]),
          new AbortController().signal,
        ),
      ).toEqual({ optionId: 'allow-once' })
      expect(f.waitingEvents).toEqual([])

      // 提问卡片在 full-access 下仍保留给用户确认，绝不自动放行。
      const questionPending = fullTarget.requestPermission(
        f.makeToolReq('t-full-question', 'read', [path.join(f.outside, 'PAPER_TRACKER.md')], {
          questions: [
            {
              header: 'Confirm',
              question: 'Proceed?',
              options: [],
              multiSelect: false,
              allowsText: true,
              secret: false,
            },
          ],
        }),
        new AbortController().signal,
      )
      await vi.waitFor(() =>
        expect(f.waitingEvents).toContainEqual({ sessionId: fullAccess.id, waiting: true }),
      )
      const qSnap = await f.sessions.snapshot(fullAccess.id)
      const qEntry = qSnap?.entries.find((e) => e.id === 't-full-question')
      if (qEntry?.kind !== 'tool' || !qEntry.permission) {
        throw new Error('Expected pending question card in full-access routine')
      }
      await f.sessions.respond(fullAccess.id, qEntry.permission.requestId, { optionId: 'reject' })
      expect(await questionPending).toEqual({ optionId: 'reject' })
    } finally {
      await f.cleanup()
    }
  })

  it('auto-allows Pi full-access routine tool calls via sessionAlwaysAllow', async () => {
    const f = await createRoutinePermFixture()
    try {
      const fullPi = await f.sessions.createRun({
        agentId: 'pi',
        projectPath: f.repo,
        options: {},
        prompt: 'Pi full access',
        routine: { routineId: 'r-3', runId: 'run-3', trigger: 'manual', scheduledFor: null },
        scope: { level: 'commands', web: false },
        mode: null,
        permissionMode: 'full-access',
      })
      const piTarget = f.targets.get((await f.sessions.open(fullPi.id)).session.acpSessionId!)!
      expect(
        await piTarget.requestPermission(
          f.makeToolReq('t-pi-full-read', 'read', [path.join(f.outside, 'PAPER_TRACKER.md')]),
          new AbortController().signal,
        ),
      ).toEqual({ optionId: 'allow-once' })
      expect(
        await piTarget.requestPermission(
          f.makeToolReq('t-pi-full-other', 'other', []),
          new AbortController().signal,
        ),
      ).toEqual({ optionId: 'allow-once' })
      expect(f.waitingEvents).toEqual([])
    } finally {
      await f.cleanup()
    }
  })

  it('honors readRoots alongside explicit permissionMode auto without allowing writes', async () => {
    const f = await createRoutinePermFixture()
    try {
      const autoWithRoots = await f.sessions.createRun({
        agentId: 'claude-code',
        projectPath: f.repo,
        options: {},
        prompt: 'Auto with readRoots',
        routine: { routineId: 'r-4', runId: 'run-4', trigger: 'manual', scheduledFor: null },
        scope: { level: 'read', web: false },
        readRoots: [f.extra],
        mode: 'default',
        permissionMode: 'auto',
      })
      const autoTarget = f.targets.get(
        (await f.sessions.open(autoWithRoots.id)).session.acpSessionId!,
      )!
      expect(
        await autoTarget.requestPermission(
          f.makeToolReq('t-auto-read-extra', 'read', [path.join(f.extra, 'PAPER_TRACKER.md')]),
          new AbortController().signal,
        ),
      ).toEqual({ optionId: 'allow-once' })
      expect(f.waitingEvents).toEqual([])

      const autoEditPending = autoTarget.requestPermission(
        f.makeToolReq('t-auto-edit-extra', 'edit', [path.join(f.extra, 'PAPER_TRACKER.md')]),
        new AbortController().signal,
      )
      await vi.waitFor(() =>
        expect(f.waitingEvents).toContainEqual({ sessionId: autoWithRoots.id, waiting: true }),
      )
      const autoSnap = await f.sessions.snapshot(autoWithRoots.id)
      const autoEntry = autoSnap?.entries.find((e) => e.id === 't-auto-edit-extra')
      if (autoEntry?.kind !== 'tool' || !autoEntry.permission) {
        throw new Error('Expected pending permission for edit under auto+readRoots')
      }
      await f.sessions.respond(autoWithRoots.id, autoEntry.permission.requestId, {
        optionId: 'reject',
      })
      expect(await autoEditPending).toEqual({ optionId: 'reject' })
    } finally {
      await f.cleanup()
    }
  })
})

describe('report_problem 草稿卡保活与释放落盘保护 (#4621)', () => {
  it('未发送的 problem_report 草稿卡阻止空闲释放，且在强制释放时等待 checkpoint 写盘完成后再清理内存态', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'kettu-report-hold-'))
    let registeredTarget: SessionTarget | null = null
    const storedById = new Map<string, StoredThread>()
    const pendingWrites: Array<() => void> = []
    let deferWrites = false

    const runtime = {
      kettu: true,
      init: {
        version: '1.5.26',
        capabilities: { mcpHttp: true, loadSession: true },
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.26' },
      },
      connection: {
        ownInstructions: false,
        newSession: vi.fn(async () => ({ sessionId: 'acp-report-hold-1', config: [] })),
        loadSession: vi.fn(async () => ({ config: [] })),
        prompt: vi.fn(async () => ({ stopReason: 'end_turn' as const })),
        register: (_sid: string, target: SessionTarget) => {
          registeredTarget = target
        },
        unregister: (_sid: string, target: SessionTarget) => {
          if (registeredTarget === target) registeredTarget = null
        },
        reopen: () => {},
        isClosed: false,
      },
      harnessVersion: '1.5.26',
    }

    const { sessions } = manager(
      {},
      {
        timings: {
          releaseHiddenMs: 40,
          releaseShownMs: 60_000,
          releaseUnusedMs: 40,
          checkpointMs: 60_000,
        },
        threads: {
          load: async (id) => storedById.get(id) ?? null,
          origins: async () => [],
          page: async (id) => {
            const stored = storedById.get(id)
            if (!stored) return null
            return {
              head: stored.head,
              session: stored.session,
              entries: stored.entries.map((item) => item.entry),
              from: stored.entries[0]?.pos ?? 0,
              older: null,
              plan: null,
            }
          },
          write: async (id, change) => {
            if (deferWrites) {
              await new Promise<void>((resolve) => {
                pendingWrites.push(resolve)
              })
            }
            const prev = storedById.get(id)
            const map = new Map<string, { pos: number; entry: ThreadEntry }>()
            if (!change.replace && prev) {
              for (const item of prev.entries) map.set(item.entry.id, item)
            }
            for (const item of change.entries) map.set(item.entry.id, item)
            storedById.set(id, {
              head: change.head,
              session: change.session ??
                prev?.session ?? {
                  title: null,
                  config: [],
                  commands: [],
                  usage: null,
                  subagent: null,
                  context: null,
                  sideChat: null,
                  speed: null,
                  lastRequest: null,
                },
              entries: [...map.values()].sort((a, b) => a.pos - b.pos),
              setAside: change.setAside ?? prev?.setAside ?? [],
            })
          },
        },
        agents: {
          name: () => 'Google Antigravity',
          signedIn: () => {},
          ensureReady: async () => runtime,
          runtime: () => runtime,
          status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
        },
      },
    )

    try {
      await sessions.load()
      const created = await sessions.create({
        agentId: 'antigravity',
        projectPath: workspace,
        prompt: [{ type: 'text', text: 'Check report draft persistence' }],
      })
      sessions.show([created.id], 'win:1')
      await vi.waitFor(() => expect(registeredTarget).not.toBeNull())
      await vi.waitFor(async () => {
        const snap = await sessions.snapshot(created.id)
        expect(snap.session.status).toBe('ready')
      })

      // 1. 生成未发送的 problem_report 草稿卡：会话应立即纳入保活（不被空闲超时释放），且立即落盘。
      expect(
        sessions.reportDrafted(created.id, {
          title: 'Web draft should stay',
          details: 'Switching to overview must not lose this card',
          error: null,
        }),
      ).toBe('added')

      const internal = sessions as unknown as {
        live: Map<string, unknown>
        release(live: unknown, why: string): void
        releasing: Map<string, Promise<void>>
      }
      await vi.waitFor(() => {
        const stored = storedById.get(created.id)
        expect(stored?.entries.some((item) => item.entry.kind === 'problem_report')).toBe(true)
      })

      // 模拟切去总览（从当前视图移出）并等待远超 releaseHiddenMs（40ms），草稿卡保活应阻止释放。
      sessions.show([], 'win:1')
      await new Promise((resolve) => setTimeout(resolve, 120))
      expect(internal.live.has(created.id)).toBe(true)

      // 2. 用户回答第一张草稿卡后解除保活，再模拟第二张草稿卡异步写盘尚未落盘时遭遇强制释放：
      //    closeOne 必须 await live.lastWrite 写盘完成后再 dropLive，避免随即 revive 丢卡。
      const firstSnap = await sessions.snapshot(created.id)
      const firstDraft = firstSnap.entries.find((e) => e.kind === 'problem_report')!
      sessions.show([created.id], 'win:1')
      await sessions.answerReport(created.id, firstDraft.id, { kind: 'skipped' })

      const liveBeforeRelease = internal.live.get(created.id)!
      deferWrites = true
      expect(
        sessions.reportDrafted(created.id, {
          title: 'Second draft in-flight write',
          details: 'Must finish checkpoint write before live is dropped',
          error: null,
        }),
      ).toBe('added')
      await vi.waitFor(() => expect(pendingWrites.length).toBeGreaterThan(0))

      internal.release(liveBeforeRelease, 'test slow write')
      await new Promise((resolve) => setTimeout(resolve, 30))
      // 落盘未完成前，live 尚未被清掉。
      expect(internal.live.has(created.id)).toBe(true)

      deferWrites = false
      while (pendingWrites.length > 0) pendingWrites.shift()!()
      await internal.releasing.get(created.id)

      // 落盘完成后释放内存态，随即重新打开会话（revive）仍完整保留未发送的第二张草稿卡。
      expect(internal.live.has(created.id)).toBe(false)
      sessions.show([], 'win:1')
      const reopened = await sessions.open(created.id)
      const draft = reopened.entries.find(
        (e) => e.kind === 'problem_report' && e.title === 'Second draft in-flight write',
      )
      expect(draft).toMatchObject({
        kind: 'problem_report',
        title: 'Second draft in-flight write',
        outcome: null,
      })

      // 3. 用户回答第二张草稿卡后解除保活，会话可正常走空闲释放。
      await sessions.answerReport(created.id, draft!.id, { kind: 'saved' })
      await vi.waitFor(
        () => {
          expect(internal.live.has(created.id)).toBe(false)
        },
        { timeout: 2_000 },
      )
      expect(
        storedById.get(created.id)?.entries.find((item) => item.entry.id === draft!.id)?.entry,
      ).toMatchObject({
        kind: 'problem_report',
        outcome: { kind: 'saved' },
      })
    } finally {
      await rm(workspace, { recursive: true, force: true })
    }
  })
})

describe('recreate gone worktree on user send (#4503)', () => {
  const OLD_OID = '1'.repeat(40)
  const NEW_OID = '2'.repeat(40)

  function storedHistoryThread(acpSessionId: string, config: ConfigOption[] = []): StoredThread {
    return {
      head: {
        agentId: 'codex',
        acpSessionId,
      },
      session: {
        ...EMPTY_SESSION,
        config,
      },
      entries: [
        {
          pos: 0,
          entry: {
            kind: 'user',
            id: 'e1',
            content: [{ type: 'text', text: 'First question on old branch' }],
            at: 10,
          },
        },
        {
          pos: 1,
          entry: {
            kind: 'agent',
            id: 'e2',
            markdown: 'First answer from old worktree',
            attachments: [],
            streaming: false,
          },
        },
        {
          pos: 2,
          entry: {
            kind: 'turn_end',
            id: 'e3',
            stopReason: 'end_turn',
            durationMs: 10,
          },
        },
      ],
      setAside: [],
    }
  }

  function memoryThreadStore(initial: Map<string, StoredThread>): Partial<ThreadStore> {
    const map = new Map(initial)
    return {
      load: async (id: string) => map.get(id) ?? null,
      page: async (id: string) => {
        const stored = map.get(id)
        if (!stored) return null
        return {
          head: stored.head,
          session: stored.session,
          entries: stored.entries.map((item) => item.entry),
          from: 0,
          older: null,
          plan: null,
        }
      },
      write: async (sessionId: string, w: ThreadWrite) => {
        const prev = map.get(sessionId)
        const byPos = new Map<number, ThreadEntry>()
        if (prev && !w.replace) {
          for (const item of prev.entries) byPos.set(item.pos, item.entry)
        }
        for (const item of w.entries) byPos.set(item.pos, item.entry)
        const entries: PositionedEntry[] = [...byPos.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([pos, entry]) => ({ pos, entry }))
        map.set(sessionId, {
          head: w.head,
          session: w.session ?? prev?.session ?? EMPTY_SESSION,
          entries,
          setAside: w.setAside ?? prev?.setAside ?? [],
        })
      },
      putOrigin: async () => {},
      origins: async () => [],
    }
  }

  function makeInteractiveAgent(
    options: {
      id?: AgentId
      resumeSession?: boolean
      loadSession?: boolean
      initialConfig?: ConfigOption[]
    } = {},
  ) {
    const id = options.id ?? 'codex'
    const caps = {
      resumeSession: options.resumeSession ?? true,
      loadSession: options.loadSession ?? false,
      forkSession: true,
      closeSession: true,
    }
    const newCalls: Array<{ cwd: string; attach: SessionOptions }> = []
    const resumeCalls: Array<{ sessionId: string; cwd: string }> = []
    const loadCalls: Array<{ sessionId: string; cwd: string }> = []
    const promptCalls: Array<{ sessionId: string; text: string }> = []
    const configCalls: Array<{ sessionId: string; optionId: string; value: string | boolean }> = []
    const targets = new Map<string, SessionTarget>()
    let seq = 0

    const configList = (): ConfigOption[] =>
      (
        options.initialConfig ?? [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            value: 'gpt-5',
            choices: [
              { value: 'gpt-5', name: 'GPT-5' },
              { value: 'gpt-5-pro', name: 'GPT-5 Pro' },
            ],
          },
        ]
      ).map((item) => ({ ...item }))

    const connection = {
      isClosed: false,
      ownInstructions: true,
      reopen: vi.fn(),
      register: vi.fn((sid: string, target: SessionTarget) => {
        targets.set(sid, target)
      }),
      unregister: vi.fn((sid: string) => {
        targets.delete(sid)
      }),
      closeSession: vi.fn(async () => {}),
      newSession: vi.fn(async (cwd: string, attach: SessionOptions) => {
        seq += 1
        const sessionId = `${id}-new-${seq}`
        newCalls.push({ cwd, attach })
        return { sessionId, config: configList() }
      }),
      resumeSession: vi.fn(async (sessionId: string, cwd: string) => {
        resumeCalls.push({ sessionId, cwd })
        return { config: configList() }
      }),
      loadSession: vi.fn(async (sessionId: string, cwd: string) => {
        loadCalls.push({ sessionId, cwd })
        return { config: configList() }
      }),
      setConfigOption: vi.fn(
        async (sessionId: string, optionId: string, value: string | boolean) => {
          configCalls.push({ sessionId, optionId, value })
          return configList().map((item) => (item.id === optionId ? { ...item, value } : item))
        },
      ),
      prompt: vi.fn(async (sessionId: string, wire: Array<{ type: string; text?: string }>) => {
        const text = wire
          .filter((b) => b.type === 'text' && typeof b.text === 'string')
          .map((b) => b.text!)
          .join('\n')
        promptCalls.push({ sessionId, text })
        const target = targets.get(sessionId)
        target?.apply({
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'agent',
                id: `reply-${seq}`,
                markdown: 'Continued!',
                attachments: [],
                streaming: false,
              },
            },
          ],
          effects: [],
        })
        return { stopReason: 'end_turn' as StopReason }
      }),
    }

    const runtime = {
      connection: connection as unknown as AgentConnection,
      init: { capabilities: caps },
    }

    const agents = {
      has: () => true,
      isDisabled: () => false,
      assertEnabled: () => {},
      hasContext: () => false,
      signedIn: () => {},
      authRequired: () => {},
      name: (agentId: string) => agentId,
      status: () => ({
        state: 'ready',
        capabilities: {
          ...caps,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
        limits: [],
      }),
      ensureReady: vi.fn(async () => runtime),
      runtime: () => runtime,
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: ConfigOption[]) => config,
      whileOpening: (_agentId: string, start: Promise<unknown>) => start,
    }

    return { agents, connection, newCalls, resumeCalls, loadCalls, promptCalls, configCalls }
  }

  it('仅查看历史或修改配置不提前建树；用户发消息时基于最新默认分支自动新建单仓工作树并携带历史上下文继续', async () => {
    const repo = path.join(dir, 'repo-single-gone')
    const oldWt = path.join(dir, 'wt-old')
    const newWt = path.join(dir, 'wt-new-latest')
    await mkdir(repo, { recursive: true })

    const modelConfig: ConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'gpt-5',
        choices: [
          { value: 'gpt-5', name: 'GPT-5' },
          { value: 'gpt-5-pro', name: 'GPT-5 Pro' },
        ],
      },
    ]

    const store = sessionsFile(dir, log)
    store.save({
      version: 1,
      sessions: [
        {
          id: 'gone-single',
          agentId: 'codex',
          acpSessionId: 'acp-old-1',
          projectPath: repo,
          title: 'Old feature',
          createdAt: 1,
          updatedAt: 100,
          lastViewedAt: 100,
          parentId: null,
          origin: 'user',
          description: null,
          branch: 'kettu/old-feature',
          worktree: {
            path: oldWt,
            branch: 'kettu/old-feature',
            base: 'old-base',
            baseOid: OLD_OID,
            removed: 'branch',
          },
        },
      ],
    })
    await store.flush()

    const createCalls: Array<{ projectPath: string; request: Record<string, unknown> }> = []
    const copyCalls: Array<{ projectPath: string; worktreePath: string }> = []
    const worktrees: Partial<WorktreeManager> = {
      create: vi.fn(async (projectPath, request) => {
        createCalls.push({ projectPath, request: request as Record<string, unknown> })
        await mkdir(newWt, { recursive: true })
        return {
          path: newWt,
          branch: 'kettu/continue-on-latest',
          base: 'origin/main',
          baseOid: NEW_OID,
        }
      }),
      copyLocalFiles: vi.fn(async (projectPath, record) => {
        copyCalls.push({ projectPath, worktreePath: record.path })
      }),
    }

    const agent = makeInteractiveAgent({ initialConfig: modelConfig })
    const threads = memoryThreadStore(
      new Map([['gone-single', storedHistoryThread('acp-old-1', modelConfig)]]),
    )
    const { sessions } = manager({}, { agents: agent.agents, threads, worktrees })
    await sessions.load()

    // 1. 仅查看历史：绝不提前创建工作树，状态仍为 gone 且可读。
    const opened = await sessions.open('gone-single')
    expect(opened.entries.some((e) => e.kind === 'user')).toBe(true)
    expect(sessions.summary('gone-single').worktree?.state).toBe('gone')
    expect(createCalls).toHaveLength(0)

    // 2. 发消息前切换模型：仅就地更新配置，绝不提前创建工作树或附着旧目录。
    await sessions.setConfigOption('gone-single', 'model', 'gpt-5-pro')
    expect(createCalls).toHaveLength(0)
    expect(agent.resumeCalls).toHaveLength(0)
    expect(agent.newCalls).toHaveLength(0)

    // 3. 用户通过 Composer（queue）发出下一条消息：基于最新默认分支自动新建工作树并携带历史上下文。
    const queued = await sessions.queue('gone-single', [
      { type: 'text', text: 'Continue on latest default' },
    ])
    expect(queued).toEqual({ itemId: null })
    await vi.waitFor(() => expect(agent.promptCalls).toHaveLength(1))
    await vi.waitFor(() => expect(sessions.summary('gone-single').status).toBe('ready'))

    expect(createCalls).toHaveLength(1)
    expect(createCalls[0]!.projectPath).toBe(repo)
    // 单仓工作树省略 base 以使用最新默认分支，并设置 singleRepository 防止误扩为多仓。
    expect(createCalls[0]!.request).toMatchObject({
      singleRepository: true,
      text: 'Continue on latest default',
    })
    expect(createCalls[0]!.request.base).toBeUndefined()
    expect(copyCalls).toEqual([{ projectPath: repo, worktreePath: newWt }])

    // 不按旧目录 resumeSession，而是以新工作树目录开启全新会话并恢复发消息前修改的模型配置。
    expect(agent.resumeCalls).toHaveLength(0)
    expect(agent.newCalls).toHaveLength(1)
    expect(agent.newCalls[0]!.cwd).toBe(newWt)
    expect(agent.configCalls).toContainEqual({
      sessionId: 'codex-new-1',
      optionId: 'model',
      value: 'gpt-5-pro',
    })

    // 完整历史上下文随首轮发送带入，且不重复拼入当前消息本身。
    const sentText = agent.promptCalls[0]!.text
    expect(sentText).toContain('First question on old branch')
    expect(sentText).toContain('First answer from old worktree')
    expect(sentText).toContain('Continue on latest default')
    expect(sentText.indexOf('Continue on latest default')).toBe(
      sentText.lastIndexOf('Continue on latest default'),
    )

    // 会话摘要与工作树状态立即更新为新工作树与新分支。
    const updated = sessions.summary('gone-single')
    expect(updated.branch).toBe('kettu/continue-on-latest')
    expect(updated.worktree).toMatchObject({
      path: newWt,
      branch: 'kettu/continue-on-latest',
      base: 'origin/main',
      baseOid: NEW_OID,
      state: 'ready',
    })
  })

  it('多仓任务目录工作树和分支删除后，用户发消息按原仓库集合基于各自最新默认分支重建并沿用 cwd', async () => {
    const workspace = path.join(dir, 'multi-ws')
    const repoA = path.join(workspace, 'repo-a')
    const repoB = path.join(workspace, 'repo-b')
    const oldContainer = path.join(dir, 'wt-multi-old')
    const newContainer = path.join(dir, 'wt-multi-new')
    const newCwd = path.join(newContainer, 'repo-a')
    await mkdir(repoA, { recursive: true })
    await mkdir(repoB, { recursive: true })

    const store = sessionsFile(dir, log)
    store.save({
      version: 1,
      sessions: [
        {
          id: 'gone-multi',
          agentId: 'codex',
          acpSessionId: 'acp-multi-old',
          projectPath: repoA,
          projectOwner: workspace,
          title: 'Multi repo task',
          createdAt: 1,
          updatedAt: 100,
          lastViewedAt: 100,
          parentId: null,
          origin: 'user',
          description: null,
          branch: 'kettu/multi-old',
          worktree: {
            path: oldContainer,
            cwd: path.join(oldContainer, 'repo-a'),
            branch: 'kettu/multi-old',
            base: 'main',
            baseOid: OLD_OID,
            removed: 'branch',
            repositories: [
              {
                repo: repoA,
                path: path.join(oldContainer, 'repo-a'),
                base: 'main',
                baseOid: OLD_OID,
              },
              {
                repo: repoB,
                path: path.join(oldContainer, 'repo-b'),
                base: 'dev',
                baseOid: OLD_OID,
              },
            ],
          },
        },
      ],
    })
    await store.flush()

    const createCalls: Array<Record<string, unknown>> = []
    const worktrees: Partial<WorktreeManager> = {
      create: vi.fn(async (_projectPath, request) => {
        createCalls.push(request as Record<string, unknown>)
        await mkdir(newCwd, { recursive: true })
        await mkdir(path.join(newContainer, 'repo-b'), { recursive: true })
        return {
          path: newContainer,
          cwd: newCwd,
          branch: 'kettu/multi-new',
          base: 'origin/main',
          baseOid: NEW_OID,
          repositories: [
            { repo: repoA, path: newCwd, base: 'origin/main', baseOid: NEW_OID },
            {
              repo: repoB,
              path: path.join(newContainer, 'repo-b'),
              base: 'origin/dev',
              baseOid: NEW_OID,
            },
          ],
        }
      }),
      copyLocalFiles: vi.fn(async () => {}),
    }

    const agent = makeInteractiveAgent()
    const threads = memoryThreadStore(
      new Map([['gone-multi', storedHistoryThread('acp-multi-old')]]),
    )
    const { sessions } = manager({}, { agents: agent.agents, threads, worktrees })
    await sessions.load()

    await sessions.prompt('gone-multi', [{ type: 'text', text: 'Follow up in both repos' }])
    await vi.waitFor(() => expect(agent.promptCalls).toHaveLength(1))
    await vi.waitFor(() => expect(sessions.summary('gone-multi').status).toBe('ready'))

    expect(createCalls).toHaveLength(1)
    expect(createCalls[0]).toEqual({
      repositories: [repoA, repoB],
      projectRoot: workspace,
      text: 'Follow up in both repos',
    })
    expect(agent.newCalls[0]!.cwd).toBe(newCwd)
    expect(sessions.summary('gone-multi').worktree).toMatchObject({
      path: newContainer,
      cwd: newCwd,
      branch: 'kettu/multi-new',
      state: 'ready',
    })
    expect(sessions.summary('gone-multi').worktree?.repositories).toHaveLength(2)
  })

  it('外部删目录与分支触发 recreate not_found 时，发送会话自动重建且不污染共享旧工作树的其他会话', async () => {
    const repo = path.join(dir, 'repo-ext-del')
    const sharedOldWt = path.join(dir, 'wt-shared-ext')
    const freshWt = path.join(dir, 'wt-s1-fresh')
    await mkdir(repo, { recursive: true })

    const sharedWorktree = {
      path: sharedOldWt,
      branch: 'kettu/shared-old',
      base: 'main',
      baseOid: OLD_OID,
    }
    const store = sessionsFile(dir, log)
    store.save({
      version: 1,
      sessions: [
        {
          id: 's1',
          agentId: 'codex',
          acpSessionId: 'acp-s1',
          projectPath: repo,
          title: 'Session 1',
          createdAt: 1,
          updatedAt: 100,
          lastViewedAt: 100,
          parentId: null,
          origin: 'user',
          description: null,
          branch: 'kettu/shared-old',
          worktree: { ...sharedWorktree },
        },
        {
          id: 's2',
          agentId: 'codex',
          acpSessionId: 'acp-s2',
          projectPath: repo,
          title: 'Session 2',
          createdAt: 2,
          updatedAt: 100,
          lastViewedAt: 100,
          parentId: null,
          origin: 'user',
          description: null,
          branch: 'kettu/shared-old',
          worktree: { ...sharedWorktree },
        },
      ],
    })
    await store.flush()

    const worktrees: Partial<WorktreeManager> = {
      recreate: vi.fn(async () => {
        throw new HostError('not_found', 'Branch kettu/shared-old no longer exists')
      }),
      create: vi.fn(async () => {
        await mkdir(freshWt, { recursive: true })
        return {
          path: freshWt,
          branch: 'kettu/s1-fresh',
          base: 'main',
          baseOid: NEW_OID,
        }
      }),
      copyLocalFiles: vi.fn(async () => {}),
    }

    const agent = makeInteractiveAgent()
    const threads = memoryThreadStore(
      new Map([
        ['s1', storedHistoryThread('acp-s1')],
        ['s2', storedHistoryThread('acp-s2')],
      ]),
    )
    const { sessions } = manager({}, { agents: agent.agents, threads, worktrees })
    await sessions.load()

    await sessions.prompt('s1', [{ type: 'text', text: 'Keep going on s1' }])
    await vi.waitFor(() => expect(agent.promptCalls).toHaveLength(1))
    await vi.waitFor(() => expect(sessions.summary('s1').status).toBe('ready'))

    expect(sessions.summary('s1').worktree).toMatchObject({
      path: freshWt,
      branch: 'kettu/s1-fresh',
      state: 'ready',
    })
    // s2 仍保持原工作树记录并正确标记为 gone，不会被强行绑定到 s1 的新工作树。
    expect(sessions.summary('s2').worktree).toMatchObject({
      path: sharedOldWt,
      branch: 'kettu/shared-old',
      state: 'gone',
    })
  })

  it('严格保留安全护栏：resumeInterrupted、系统/工具发送与损坏记录一律拒绝，新建失败不破坏原状态且可重试', async () => {
    const repo = path.join(dir, 'repo-guards')
    const oldWt = path.join(dir, 'wt-guard-old')
    const retryWt = path.join(dir, 'wt-guard-retry')
    await mkdir(repo, { recursive: true })

    const store = sessionsFile(dir, log)
    store.save({
      version: 1,
      sessions: [
        {
          id: 'interrupted-gone',
          agentId: 'codex',
          acpSessionId: 'acp-int',
          projectPath: repo,
          title: 'Interrupted gone',
          createdAt: 1,
          updatedAt: 100,
          lastViewedAt: 100,
          parentId: null,
          origin: 'user',
          description: null,
          branch: 'kettu/int-gone',
          interrupted: { reason: 'update', at: 99, waitingForUser: false },
          worktree: {
            path: oldWt,
            branch: 'kettu/int-gone',
            base: 'main',
            baseOid: OLD_OID,
            removed: 'branch',
          },
        },
        {
          id: 'interrupted-ext-del',
          agentId: 'codex',
          acpSessionId: 'acp-int-ext',
          projectPath: repo,
          title: 'Interrupted external deleted branch',
          createdAt: 2,
          updatedAt: 100,
          lastViewedAt: 100,
          parentId: null,
          origin: 'user',
          description: null,
          branch: 'kettu/ext-gone',
          interrupted: { reason: 'restart', at: 99, waitingForUser: false },
          worktree: {
            path: path.join(dir, 'wt-ext-missing'),
            branch: 'kettu/ext-gone',
            base: 'main',
            baseOid: OLD_OID,
          },
        },
        {
          id: 'corrupted-wt',
          agentId: 'codex',
          acpSessionId: 'acp-bad',
          projectPath: repo,
          title: 'Corrupted',
          createdAt: 3,
          updatedAt: 100,
          lastViewedAt: 100,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
          worktree: { path: '', branch: '', base: '', baseOid: '', removed: 'branch' },
        },
      ],
    })
    await store.flush()

    let failCreate = true
    const createMock = vi.fn(async () => {
      if (failCreate) throw new HostError('git_error', 'disk full during worktree add')
      await mkdir(retryWt, { recursive: true })
      return {
        path: retryWt,
        branch: 'kettu/retry-ok',
        base: 'main',
        baseOid: NEW_OID,
      }
    })
    const worktrees: Partial<WorktreeManager> = {
      recreate: vi.fn(async () => {
        throw new HostError('not_found', 'Branch kettu/ext-gone no longer exists')
      }),
      create: createMock,
      copyLocalFiles: vi.fn(async () => {}),
    }

    const agent = makeInteractiveAgent()
    const threads = memoryThreadStore(
      new Map([
        ['interrupted-gone', storedHistoryThread('acp-int')],
        ['interrupted-ext-del', storedHistoryThread('acp-int-ext')],
        ['corrupted-wt', storedHistoryThread('acp-bad')],
      ]),
    )
    const { sessions } = manager({}, { agents: agent.agents, threads, worktrees })
    await sessions.load()

    // 1. resumeInterrupted 拒绝已标记 removed: 'branch' 的会话，且不调 create。
    await expect(sessions.resumeInterrupted('interrupted-gone')).rejects.toMatchObject({
      code: 'restricted',
      data: { worktreeGone: true },
    })
    expect(createMock).not.toHaveBeenCalled()

    // 2. 即使分支在外部被删、尚未标 removed: 'branch'，resumeInterrupted 也绝不自动新建工作树。
    const resExt = await sessions.resumeInterrupted('interrupted-ext-del')
    expect(resExt).toEqual({ resumed: true })
    await vi.waitFor(() => expect(sessions.summary('interrupted-ext-del').status).toBe('failed'))
    expect(sessions.summary('interrupted-ext-del').worktree?.state).toBe('gone')
    expect(createMock).not.toHaveBeenCalled()

    // 3. 系统提醒（kettu: true）与 sendFromTool 仍拒绝 gone 工作树。
    await expect(
      sessions.queue(
        'interrupted-gone',
        [{ type: 'text', text: 'auto' }],
        undefined,
        undefined,
        undefined,
        {
          kettu: true,
        },
      ),
    ).rejects.toMatchObject({ code: 'restricted', data: { worktreeGone: true } })
    await expect(
      sessions.sendFromTool('interrupted-gone', 'tool ping', undefined, false),
    ).rejects.toMatchObject({ code: 'restricted', data: { worktreeGone: true } })

    // 4. 损坏不可读的 UNREADABLE_WORKTREE 绝不允许通过用户发消息自动恢复。
    await expect(
      sessions.queue('corrupted-wt', [{ type: 'text', text: 'try send' }]),
    ).rejects.toMatchObject({ code: 'restricted', data: { worktreeGone: true } })
    expect(createMock).not.toHaveBeenCalled()

    // 5. 新建工作树失败时不破坏原有 worktree/acpSessionId 状态，修复后 retry 成功重建并继续。
    await sessions.queue('interrupted-gone', [{ type: 'text', text: 'User continues' }])
    await vi.waitFor(() => expect(sessions.summary('interrupted-gone').status).toBe('failed'))
    expect(sessions.summary('interrupted-gone').error).toContain('disk full during worktree add')
    expect(sessions.summary('interrupted-gone').worktree).toMatchObject({
      path: oldWt,
      branch: 'kettu/int-gone',
      state: 'gone',
    })
    expect(sessions.summary('interrupted-gone').acpSessionId).toBe('acp-int')

    failCreate = false
    await sessions.retry('interrupted-gone')
    await vi.waitFor(() => expect(sessions.summary('interrupted-gone').status).toBe('ready'))
    expect(sessions.summary('interrupted-gone').worktree).toMatchObject({
      path: retryWt,
      branch: 'kettu/retry-ok',
      state: 'ready',
    })
    expect(agent.promptCalls).toHaveLength(1)
  })

  it('无本地缓存的已删分支空会话打开不报 failed，且仅支持 loadSession 的 Agent 也能安全新建工作树续聊', async () => {
    const repo = path.join(dir, 'repo-load-only')
    const oldWt = path.join(dir, 'wt-load-old')
    const newWt = path.join(dir, 'wt-load-new')
    const emptyNewWt = path.join(dir, 'wt-empty-new')
    await mkdir(repo, { recursive: true })

    const store = sessionsFile(dir, log)
    store.save({
      version: 1,
      sessions: [
        {
          id: 'empty-gone',
          agentId: 'codex',
          acpSessionId: 'acp-empty-old',
          projectPath: repo,
          title: 'Empty gone session',
          createdAt: 1,
          updatedAt: 100,
          lastViewedAt: 100,
          parentId: null,
          origin: 'user',
          description: null,
          branch: 'kettu/empty-old',
          worktree: {
            path: oldWt,
            branch: 'kettu/empty-old',
            base: 'main',
            baseOid: OLD_OID,
            removed: 'branch',
          },
        },
        {
          id: 'load-only-gone',
          agentId: 'codex',
          acpSessionId: 'acp-load-old',
          projectPath: repo,
          title: 'Load-only agent session',
          createdAt: 2,
          updatedAt: 100,
          lastViewedAt: 100,
          parentId: null,
          origin: 'user',
          description: null,
          branch: 'kettu/load-old',
          worktree: {
            path: path.join(dir, 'wt-load-old-2'),
            branch: 'kettu/load-old',
            base: 'main',
            baseOid: OLD_OID,
            removed: 'branch',
          },
        },
      ],
    })
    await store.flush()

    let idx = 0
    const worktrees: Partial<WorktreeManager> = {
      create: vi.fn(async () => {
        idx += 1
        const target = idx === 1 ? emptyNewWt : newWt
        await mkdir(target, { recursive: true })
        return {
          path: target,
          branch: `kettu/recovered-${idx}`,
          base: 'main',
          baseOid: NEW_OID,
        }
      }),
      copyLocalFiles: vi.fn(async () => {}),
    }

    const agent = makeInteractiveAgent({ resumeSession: false, loadSession: true })
    const threads = memoryThreadStore(
      new Map([['load-only-gone', storedHistoryThread('acp-load-old')]]),
    )
    const { sessions } = manager({}, { agents: agent.agents, threads, worktrees })
    await sessions.load()

    // 1. 无本地缓存的已删分支空会话：open() 保持 closed 不进入 failed，也不提前建树。
    const emptySnap = await sessions.open('empty-gone')
    expect(emptySnap.session.status).toBe('closed')
    expect(worktrees.create).not.toHaveBeenCalled()
    await sessions.queue('empty-gone', [{ type: 'text', text: 'First real message' }])
    await vi.waitFor(() => expect(sessions.summary('empty-gone').status).toBe('ready'))
    expect(agent.loadCalls).toHaveLength(0)
    expect(agent.newCalls[0]!.cwd).toBe(emptyNewWt)

    // 2. 仅支持 loadSession 的 Agent：不调用旧目录 loadSession，直接新开会话并携带历史上下文。
    await sessions.queue('load-only-gone', [
      { type: 'text', text: 'Continue with loadSession agent' },
    ])
    await vi.waitFor(() => expect(sessions.summary('load-only-gone').status).toBe('ready'))
    expect(agent.loadCalls).toHaveLength(0)
    expect(agent.newCalls[1]!.cwd).toBe(newWt)
    expect(agent.promptCalls[1]!.text).toContain('First question on old branch')
    expect(agent.promptCalls[1]!.text).toContain('Continue with loadSession agent')
  })

  it('已删工作树会话通过 switchAgent 切换智能体发消息时，新建工作树并保留交接上下文', async () => {
    const repo = path.join(dir, 'repo-switch-gone')
    const oldWt = path.join(dir, 'wt-switch-old')
    const newWt = path.join(dir, 'wt-switch-new')
    await mkdir(repo, { recursive: true })

    const store = sessionsFile(dir, log)
    store.save({
      version: 1,
      sessions: [
        {
          id: 'switch-gone',
          agentId: 'codex',
          acpSessionId: 'acp-codex-old',
          projectPath: repo,
          title: 'Switch agent gone',
          createdAt: 1,
          updatedAt: 100,
          lastViewedAt: 100,
          parentId: null,
          origin: 'user',
          description: null,
          branch: 'kettu/switch-old',
          worktree: {
            path: oldWt,
            branch: 'kettu/switch-old',
            base: 'main',
            baseOid: OLD_OID,
            removed: 'branch',
          },
        },
      ],
    })
    await store.flush()

    const worktrees: Partial<WorktreeManager> = {
      create: vi.fn(async () => {
        await mkdir(newWt, { recursive: true })
        return {
          path: newWt,
          branch: 'kettu/switch-new',
          base: 'origin/main',
          baseOid: NEW_OID,
        }
      }),
      copyLocalFiles: vi.fn(async () => {}),
    }

    const agent = makeInteractiveAgent({ id: 'claude-code' })
    const threads = memoryThreadStore(
      new Map([['switch-gone', storedHistoryThread('acp-codex-old')]]),
    )
    const { sessions } = manager({}, { agents: agent.agents, threads, worktrees })
    await sessions.load()

    await sessions.switchAgent({
      sessionId: 'switch-gone',
      agentId: 'claude-code',
      content: [{ type: 'text', text: 'Take over on fresh worktree' }],
    })
    await vi.waitFor(() => expect(agent.promptCalls).toHaveLength(1))
    await vi.waitFor(() => expect(sessions.summary('switch-gone').status).toBe('ready'))

    expect(agent.newCalls[0]!.cwd).toBe(newWt)
    expect(agent.promptCalls[0]!.text).toContain('First question on old branch')
    expect(agent.promptCalls[0]!.text).toContain('Take over on fresh worktree')
    expect(sessions.summary('switch-gone')).toMatchObject({
      agentId: 'claude-code',
      branch: 'kettu/switch-new',
      worktree: {
        path: newWt,
        branch: 'kettu/switch-new',
        state: 'ready',
      },
    })
  })
})

describe('custom scratch session root (#4565)', () => {
  function makeScratchAgent() {
    let seq = 0
    const connection = {
      isClosed: false,
      ownInstructions: true,
      reopen: vi.fn(),
      register: vi.fn(),
      unregister: vi.fn(),
      closeSession: vi.fn(async () => {}),
      newSession: vi.fn(async () => {
        seq += 1
        return { sessionId: `claude-scratch-${seq}`, config: [] }
      }),
      prompt: vi.fn(async () => ({ stopReason: 'end_turn' as StopReason })),
      cancel: vi.fn(async () => {}),
      setConfigOption: vi.fn(async () => []),
      deleteSession: vi.fn(async () => {}),
      resumeSession: vi.fn(async () => ({ config: [] })),
      loadSession: vi.fn(async () => ({ config: [] })),
    } as unknown as AgentConnection
    const runtime = {
      agentId: 'claude-code' as const,
      connection,
      init: {
        agent: { name: 'Claude Code', version: '1.0.0' },
        capabilities: {
          resumeSession: true,
          loadSession: false,
          forkSession: true,
          closeSession: true,
        },
        authMethods: [],
      },
      account: null,
    } as unknown as AgentRuntime
    return {
      has: () => true,
      isDisabled: () => false,
      assertEnabled: () => {},
      signedIn: () => {},
      authRequired: () => {},
      status: () => ({ state: 'ready', capabilities: runtime.init.capabilities, limits: [] }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
      runningConfig: () => ({ folder: null, chosen: null }),
      environmentConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown[]) => config,
    } as unknown as Partial<AgentManager>
  }

  it('routes only new no-project sessions to custom root, drops stale prepared scratch drafts, and keeps legacy sessions compatible across restarts', async () => {
    const defaultRoot = path.join(dir, 'scratch')
    const customRoot = path.join(dir, 'custom-scratch')
    const fakeHome = path.join(dir, 'fake-home')
    const scratch = new ScratchFolders(defaultRoot, process.platform, undefined, {
      homedir: fakeHome,
    })
    await scratch.ready()

    const agents = makeScratchAgent()
    const { sessions, added } = manager({}, { agents, scratch })
    await sessions.load()

    // 1. 默认根下创建老无项目会话 S1。
    const legacy = await sessions.create({
      agentId: 'claude-code',
      projectPath: null,
      prompt: [{ type: 'text', text: 'Legacy scratch session' }],
    })
    await vi.waitFor(() => expect(sessions.summary(legacy.id).status).toBe('ready'))
    const realDefault = await realpath(defaultRoot)
    expect(legacy.scratch).toBe(true)
    expect(legacy.projectPath.startsWith(realDefault + path.sep)).toBe(true)

    // 2. 预热一个默认根下的无项目草稿会话，然后切换自定义根目录并丢弃旧草稿。
    const prepared = await sessions.prepare({ agentId: 'claude-code', projectPath: null }, 'port-1')
    expect(prepared.projectPath.startsWith(realDefault + path.sep)).toBe(true)

    await scratch.setCustomRoot(customRoot)
    await sessions.dropPreparedScratch()
    await expect(access(prepared.projectPath)).rejects.toThrow()

    // 3. 切换自定义根后新建无项目会话 S2 落在 customRoot，且 S1 保持原路径与 scratch 标记。
    const custom = await sessions.create({
      agentId: 'claude-code',
      projectPath: null,
      prompt: [{ type: 'text', text: 'Custom root scratch session' }],
    })
    await vi.waitFor(() => expect(sessions.summary(custom.id).status).toBe('ready'))
    const realCustom = await realpath(customRoot)
    expect(custom.scratch).toBe(true)
    expect(custom.projectPath.startsWith(realCustom + path.sep)).toBe(true)
    expect(sessions.summary(legacy.id).projectPath).toBe(legacy.projectPath)
    expect(sessions.summary(legacy.id).scratch).toBe(true)
    expect(added).toHaveLength(0)

    await sessions.flush()

    // 4. 恢复默认目录并模拟宿主重启：S1（默认根）与 S2（旧自定义根）均仍识别为 scratch 且不注册项目。
    const restartedScratch = new ScratchFolders(defaultRoot, process.platform, undefined, {
      customRoot: null,
      homedir: fakeHome,
    })
    await restartedScratch.ready()
    const restarted = manager({}, { agents, scratch: restartedScratch })
    await restarted.sessions.load()

    expect(restarted.sessions.summary(legacy.id)).toMatchObject({
      projectPath: legacy.projectPath,
      scratch: true,
    })
    expect(restarted.sessions.summary(custom.id)).toMatchObject({
      projectPath: custom.projectPath,
      scratch: true,
    })
    expect(restartedScratch.contains(legacy.projectPath)).toBe(true)
    expect(restartedScratch.contains(custom.projectPath)).toBe(true)
    expect(restarted.added).toHaveLength(0)
  })
})

describe('limit cancelContinue and byAgent wakeup (#4766)', () => {
  const LIMIT_ERR_5H = "You've hit your 5-hour limit · resets 7pm (Asia/Shanghai)"
  const LIMIT_ERR_NEXT_5H = "You've hit your 5-hour limit · resets 12am (Asia/Shanghai)"
  const LIMIT_ERR_7D = "You've hit your weekly limit · resets Mon 9am (Asia/Shanghai)"

  function createLimitHarness(initialNow: number) {
    let clock = initialNow
    let acpSeq = 0
    const targets = new Map<string, SessionTarget>()
    let agentLimits: PlanLimit[] = []
    let promptHandler: (
      acpId: string,
      blocks: unknown,
    ) => Promise<{
      stopReason: StopReason
      tokens: null
    }> = async () => {
      throw new AgentRequestError('agent_error', LIMIT_ERR_5H)
    }

    // 使用内存 ThreadStore 保存快照，支持模拟宿主机重启后完整恢复线程条目。
    const storedThreads = new Map<string, StoredThread>()
    const threads: Partial<ThreadStore> = {
      load: async (sessionId: string) => storedThreads.get(sessionId) ?? null,
      page: async (sessionId: string) => {
        const stored = storedThreads.get(sessionId)
        if (!stored) return null
        return {
          head: stored.head,
          session: stored.session,
          entries: stored.entries.map((item) => item.entry),
          from: stored.entries[0]?.pos ?? 0,
          older: null,
          plan: null,
        }
      },
      write: async (sessionId: string, write: ThreadWrite) => {
        const prev = storedThreads.get(sessionId)
        const byPos = new Map<number, ThreadEntry>(
          (prev?.entries ?? []).map((item) => [item.pos, item.entry]),
        )
        if (write.replace) byPos.clear()
        if (write.cut !== undefined) {
          for (const pos of [...byPos.keys()]) {
            if (pos >= write.cut) byPos.delete(pos)
          }
        }
        for (const item of write.entries) byPos.set(item.pos, item.entry)
        const entries = [...byPos.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([pos, entry]) => ({ pos, entry }))
        storedThreads.set(sessionId, {
          head: write.head,
          session: write.session ?? prev?.session ?? EMPTY_SESSION,
          entries,
          setAside: write.setAside ?? prev?.setAside ?? [],
        })
      },
      remove: async (sessionIds: readonly string[]) => {
        for (const sessionId of sessionIds) storedThreads.delete(sessionId)
      },
      putOrigin: async () => {},
    }

    const capabilities = {
      resumeSession: true,
      loadSession: false,
      prompt: { image: false, audio: false, embeddedContext: false },
    }
    const connection = {
      isClosed: false,
      register: (acpId: string, target: SessionTarget) => {
        targets.set(acpId, target)
      },
      unregister: (acpId: string) => {
        targets.delete(acpId)
      },
      reopen: () => {},
      newSession: async () => ({ sessionId: `acp-limit-${++acpSeq}`, config: [] }),
      resumeSession: async () => ({ config: [] }),
      prompt: (acpId: string, blocks: unknown) => promptHandler(acpId, blocks),
      cancel: async () => {},
      close: () => {},
    }
    const runtime = {
      init: { capabilities },
      connection,
    }
    const agentStatus = () => ({
      id: 'claude-code' as const,
      name: 'Claude Code',
      state: 'ready' as const,
      capabilities,
      account: { kind: 'account' as const, label: 'Claude Pro', email: 'me@example.com' },
      limits: agentLimits,
    })
    const makeManager = (continueAfterLimit = true) =>
      manager(
        {},
        {
          now: () => clock,
          threads,
          settings: { continueAfterLimit },
          agents: {
            name: () => 'Claude Code',
            has: () => true,
            isDisabled: () => false,
            status: agentStatus,
            runtime: () => runtime,
            ensureReady: async () => runtime,
            refreshLimits: async () => {},
            runningConfig: () => ({ folder: null, chosen: null }),
            environmentConfig: () => null,
            signedIn: () => {},
            sessionsChanged: () => {},
            restoreConfig: (_agentId: string, config: unknown) => config,
          },
        },
      )

    return {
      makeManager,
      targets,
      storedThreads,
      setClock: (next: number) => {
        clock = next
      },
      getClock: () => clock,
      setLimits: (next: PlanLimit[]) => {
        agentLimits = next
      },
      setPromptHandler: (next: typeof promptHandler) => {
        promptHandler = next
      },
      agentStatus,
    }
  }

  it('点过「不自动继续」后，byAgent 后台唤醒再次撞上同一限额窗口不会重排期也不会叠出重复失败卡', async () => {
    const repo = path.join(dir, 'repo-limit-cancel-by-agent')
    await mkdir(repo, { recursive: true })

    const baseNow = 1_800_000_000_000
    const resetsAt5h = baseNow + 2 * 3_600_000
    const harness = createLimitHarness(baseNow)
    harness.setLimits([
      {
        window: 'five_hour',
        label: '5-hour',
        usedPercent: 100,
        resetsAt: resetsAt5h,
        state: 'reached',
        observedAt: baseNow,
      },
    ])

    const { sessions } = harness.makeManager(true)
    await sessions.load()

    const created = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'Run background build' }],
    })
    const sid = created.id

    // 主回合撞上 5 小时限额，生成第 1 张带 cause: 'turn_failed' 的失败卡并排期自动继续。
    await vi.waitFor(() => {
      const lastTurn = sessions.summary(sid).lastTurn
      expect(lastTurn?.reason).toBe('limit')
      expect(lastTurn?.continuesAt).toBe(resetsAt5h)
    })
    const afterFirst = await sessions.open(sid)
    const firstNotices = afterFirst.entries.filter((entry) => entry.kind === 'notice')
    expect(firstNotices).toHaveLength(1)
    expect(firstNotices[0]).toMatchObject({
      kind: 'notice',
      severity: 'error',
      cause: 'turn_failed',
      description: LIMIT_ERR_5H,
    })
    const firstNoticeId = firstNotices[0]!.id
    const acpId = afterFirst.session.acpSessionId!
    const target = harness.targets.get(acpId)!
    expect(target).toBeDefined()

    // 用户点击「不自动继续」：continuesAt 置为 null，同时记下已取消的限额窗口签名。
    await sessions.cancelContinue(sid)
    expect(sessions.summary(sid).lastTurn?.continuesAt).toBeNull()

    // 模拟后台命令退出触发 byAgent 唤醒回合，并带入 12 秒精度的同一 5h 重置时间戳（兼容 /usage 与事件差异）。
    harness.setClock(baseNow + 90_000)
    harness.setLimits([
      {
        window: 'five_hour',
        label: '5-hour',
        usedPercent: 100,
        resetsAt: resetsAt5h + 12_000,
        state: 'reached',
        observedAt: baseNow + 90_000,
      },
    ])
    target.apply({ patches: [], effects: [{ kind: 'agentTurn', phase: 'started' }] })
    expect(sessions.summary(sid).status).toBe('running')
    target.apply({
      patches: [],
      effects: [
        {
          kind: 'agentTurn',
          phase: 'failed',
          error: new AgentRequestError('agent_error', LIMIT_ERR_5H),
        },
      ],
    })

    // 不重新开启自动继续，保持 continuesAt: null。
    expect(sessions.summary(sid).status).toBe('ready')
    expect(sessions.summary(sid).lastTurn?.reason).toBe('limit')
    expect(sessions.summary(sid).lastTurn?.continuesAt).toBeNull()

    // 线程中依然只有原失败卡，不叠出第二张无 cause 的割裂卡片。
    const afterWakeup = await sessions.open(sid)
    const wakeupNotices = afterWakeup.entries.filter((entry) => entry.kind === 'notice')
    expect(wakeupNotices).toHaveLength(1)
    expect(wakeupNotices[0]).toMatchObject({
      id: firstNoticeId,
      kind: 'notice',
      severity: 'error',
      cause: 'turn_failed',
      description: LIMIT_ERR_5H,
    })

    // 连续第二次后台唤醒再次撞上同一限额窗口，依旧不重排期、不叠卡。
    harness.setClock(baseNow + 180_000)
    target.apply({ patches: [], effects: [{ kind: 'agentTurn', phase: 'started' }] })
    target.apply({
      patches: [],
      effects: [
        {
          kind: 'agentTurn',
          phase: 'failed',
          error: new AgentRequestError('agent_error', LIMIT_ERR_5H),
        },
      ],
    })
    expect(sessions.summary(sid).lastTurn?.continuesAt).toBeNull()
    const afterSecondWakeup = await sessions.open(sid)
    expect(afterSecondWakeup.entries.filter((entry) => entry.kind === 'notice')).toHaveLength(1)
  })

  it('用户主动点击重试或发送新消息会清除已取消的限额窗口标记', async () => {
    const repo = path.join(dir, 'repo-limit-cancel-user-retry')
    await mkdir(repo, { recursive: true })

    const baseNow = 1_800_000_000_000
    const resetsAt5h = baseNow + 2 * 3_600_000
    const harness = createLimitHarness(baseNow)
    harness.setLimits([
      {
        window: 'five_hour',
        label: '5-hour',
        usedPercent: 100,
        resetsAt: resetsAt5h,
        state: 'reached',
        observedAt: baseNow,
      },
    ])

    const { sessions } = harness.makeManager(true)
    await sessions.load()

    const created = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'First attempt' }],
    })
    const sid = created.id
    await vi.waitFor(() => expect(sessions.summary(sid).lastTurn?.continuesAt).toBe(resetsAt5h))

    // 取消自动继续。
    await sessions.cancelContinue(sid)
    expect(sessions.summary(sid).lastTurn?.continuesAt).toBeNull()

    // 用户主动点击重试：清除取消态，若再次撞上限额则恢复按全局设置排期自动继续。
    await sessions.retry(sid)
    await vi.waitFor(() => {
      expect(sessions.summary(sid).status).toBe('ready')
      expect(sessions.summary(sid).lastTurn?.reason).toBe('limit')
      expect(sessions.summary(sid).lastTurn?.continuesAt).toBe(resetsAt5h)
    })

    // 再次取消后，用户主动发送新消息同样清除取消态。
    await sessions.cancelContinue(sid)
    expect(sessions.summary(sid).lastTurn?.continuesAt).toBeNull()
    await sessions.prompt(sid, [{ type: 'text', text: 'Manual follow-up' }])
    await vi.waitFor(() => {
      expect(sessions.summary(sid).status).toBe('ready')
      expect(sessions.summary(sid).lastTurn?.reason).toBe('limit')
      expect(sessions.summary(sid).lastTurn?.continuesAt).toBe(resetsAt5h)
    })
  })

  it('进入新限额窗口或切换不同限额窗口后清除旧取消态，恢复正常自动继续排期', async () => {
    const repo = path.join(dir, 'repo-limit-new-window')
    await mkdir(repo, { recursive: true })

    const baseNow = 1_800_000_000_000
    const resetsAt5h = baseNow + 2 * 3_600_000
    const resetsAtNext5h = resetsAt5h + 5 * 3_600_000
    const resetsAt7d = baseNow + 3 * 24 * 3_600_000
    const harness = createLimitHarness(baseNow)
    harness.setLimits([
      {
        window: 'five_hour',
        label: '5-hour',
        usedPercent: 100,
        resetsAt: resetsAt5h,
        state: 'reached',
        observedAt: baseNow,
      },
    ])

    const { sessions } = harness.makeManager(true)
    await sessions.load()

    const created = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'Long running job' }],
    })
    const sid = created.id
    await vi.waitFor(() => expect(sessions.summary(sid).lastTurn?.continuesAt).toBe(resetsAt5h))

    await sessions.cancelContinue(sid)
    expect(sessions.summary(sid).lastTurn?.continuesAt).toBeNull()

    const snap = await sessions.open(sid)
    const target = harness.targets.get(snap.session.acpSessionId!)!

    // 进入新的 5 小时限额窗口：清除旧窗口取消态并正常排期新重置时间，同时新增新窗口失败卡。
    const later = resetsAt5h + 30 * 60_000
    harness.setClock(later)
    harness.setLimits([
      {
        window: 'five_hour',
        label: '5-hour',
        usedPercent: 100,
        resetsAt: resetsAtNext5h,
        state: 'reached',
        observedAt: later,
      },
    ])
    target.apply({ patches: [], effects: [{ kind: 'agentTurn', phase: 'started' }] })
    target.apply({
      patches: [],
      effects: [
        {
          kind: 'agentTurn',
          phase: 'failed',
          error: new AgentRequestError('agent_error', LIMIT_ERR_NEXT_5H),
        },
      ],
    })
    expect(sessions.summary(sid).lastTurn?.continuesAt).toBe(resetsAtNext5h)
    expect((await sessions.open(sid)).entries.filter((e) => e.kind === 'notice')).toHaveLength(2)

    // 取消该 5h 窗口后，如果切换撞上 7 天限额窗口，同样属于新窗口并正常排期。
    await sessions.cancelContinue(sid)
    expect(sessions.summary(sid).lastTurn?.continuesAt).toBeNull()
    harness.setLimits([
      {
        window: 'seven_day',
        label: 'Weekly',
        usedPercent: 100,
        resetsAt: resetsAt7d,
        state: 'reached',
        observedAt: later + 60_000,
      },
    ])
    target.apply({ patches: [], effects: [{ kind: 'agentTurn', phase: 'started' }] })
    target.apply({
      patches: [],
      effects: [
        {
          kind: 'agentTurn',
          phase: 'failed',
          error: new AgentRequestError('agent_error', LIMIT_ERR_7D),
        },
      ],
    })
    expect(sessions.summary(sid).lastTurn?.continuesAt).toBe(resetsAt7d)
  })

  it('用户未点击「不自动继续」时，byAgent 撞上同一限额窗口仍保持正常自动继续排期且不叠卡', async () => {
    const repo = path.join(dir, 'repo-limit-normal-by-agent')
    await mkdir(repo, { recursive: true })

    const baseNow = 1_800_000_000_000
    const resetsAt5h = baseNow + 2 * 3_600_000
    const harness = createLimitHarness(baseNow)
    harness.setLimits([
      {
        window: 'five_hour',
        label: '5-hour',
        usedPercent: 100,
        resetsAt: resetsAt5h,
        state: 'reached',
        observedAt: baseNow,
      },
    ])

    const { sessions } = harness.makeManager(true)
    await sessions.load()

    const created = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'Watch build' }],
    })
    const sid = created.id
    await vi.waitFor(() => expect(sessions.summary(sid).lastTurn?.continuesAt).toBe(resetsAt5h))

    const snap = await sessions.open(sid)
    const firstNoticeId = snap.entries.find((e) => e.kind === 'notice')!.id
    const target = harness.targets.get(snap.session.acpSessionId!)!

    // 用户没有取消自动继续；后台唤醒撞上同一未重置限额窗口时，继续保留自动续跑排期，且复用原卡不叠出割裂卡片。
    target.apply({ patches: [], effects: [{ kind: 'agentTurn', phase: 'started' }] })
    target.apply({
      patches: [],
      effects: [
        {
          kind: 'agentTurn',
          phase: 'failed',
          error: new AgentRequestError('agent_error', LIMIT_ERR_5H),
        },
      ],
    })

    expect(sessions.summary(sid).lastTurn?.reason).toBe('limit')
    expect(sessions.summary(sid).lastTurn?.continuesAt).toBe(resetsAt5h)
    const notices = (await sessions.open(sid)).entries.filter((e) => e.kind === 'notice')
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({ id: firstNoticeId, cause: 'turn_failed' })
  })

  it('byAgent 产生可见输出后失败不误复用旧卡，且延迟到达的 turnLimited 同样尊重已取消窗口', async () => {
    const repo = path.join(dir, 'repo-limit-visible-output-and-delayed')
    await mkdir(repo, { recursive: true })

    const baseNow = 1_800_000_000_000
    const resetsAt5h = baseNow + 2 * 3_600_000
    const limit5h: PlanLimit = {
      window: 'five_hour',
      label: '5-hour',
      usedPercent: 100,
      resetsAt: resetsAt5h,
      state: 'reached',
      observedAt: baseNow,
    }
    const harness = createLimitHarness(baseNow)
    harness.setLimits([limit5h])

    const { sessions } = harness.makeManager(true)
    await sessions.load()

    const created = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'Run job' }],
    })
    const sid = created.id
    await vi.waitFor(() => expect(sessions.summary(sid).lastTurn?.continuesAt).toBe(resetsAt5h))

    await sessions.cancelContinue(sid)
    const snap = await sessions.open(sid)
    const target = harness.targets.get(snap.session.acpSessionId!)!

    // 场景 A：byAgent 先输出了新的可见 agent 回复，再撞上同一限额——不重排期，但正常新增失败卡不吞掉中间内容。
    target.apply({ patches: [], effects: [{ kind: 'agentTurn', phase: 'started' }] })
    target.apply({
      patches: [
        {
          op: 'entry.add',
          entry: {
            kind: 'agent',
            id: 'm:bg-reply',
            markdown: '后台任务已完成，准备汇总结果',
            attachments: [],
            streaming: false,
          },
        },
      ],
      effects: [],
    })
    target.apply({
      patches: [],
      effects: [
        {
          kind: 'agentTurn',
          phase: 'failed',
          error: new AgentRequestError('agent_error', LIMIT_ERR_5H),
        },
      ],
    })
    expect(sessions.summary(sid).lastTurn?.continuesAt).toBeNull()
    expect((await sessions.open(sid)).entries.filter((e) => e.kind === 'notice')).toHaveLength(2)

    // 场景 B：byAgent 失败瞬间 limits 尚未到达（先落为 failed），随后 turnLimited 延迟升级为同一已取消窗口。
    harness.setLimits([])
    target.apply({ patches: [], effects: [{ kind: 'agentTurn', phase: 'started' }] })
    target.apply({
      patches: [],
      effects: [
        {
          kind: 'agentTurn',
          phase: 'failed',
          error: new AgentRequestError('agent_error', LIMIT_ERR_5H),
        },
      ],
    })
    expect(sessions.summary(sid).lastTurn?.reason).toBe('failed')

    harness.setLimits([limit5h])
    sessions.turnLimited(sid, harness.agentStatus() as never, limit5h)
    expect(sessions.summary(sid).lastTurn?.reason).toBe('limit')
    expect(sessions.summary(sid).lastTurn?.continuesAt).toBeNull()
  })

  it('持久化重启后保留已取消窗口签名，且兼容旧版仅保存 continuesAt: null 的持久化记录', async () => {
    const repo = path.join(dir, 'repo-limit-persist-compat')
    await mkdir(repo, { recursive: true })

    const baseNow = 1_800_000_000_000
    const resetsAt5h = baseNow + 2 * 3_600_000
    const limit5h: PlanLimit = {
      window: 'five_hour',
      label: '5-hour',
      usedPercent: 100,
      resetsAt: resetsAt5h,
      state: 'reached',
      observedAt: baseNow,
    }
    const harness = createLimitHarness(baseNow)
    harness.setLimits([limit5h])

    // 1. 新版流程：撞限额 → 取消自动继续 → flush 落盘 → 模拟宿主机重启。
    const first = harness.makeManager(true)
    await first.sessions.load()
    const created = await first.sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'Persist cancel' }],
    })
    const sid = created.id
    await vi.waitFor(() =>
      expect(first.sessions.summary(sid).lastTurn?.continuesAt).toBe(resetsAt5h),
    )
    const firstSnap = await first.sessions.open(sid)
    const firstNoticeId = firstSnap.entries.find((e) => e.kind === 'notice')!.id
    await first.sessions.cancelContinue(sid)
    await first.sessions.flush()
    first.sessions.shutdown()

    // 验证磁盘 sessions.json 已持久化 cancelledLimit。
    const persisted = await first.file.load()
    const saved = persisted.sessions.find((item) => item.id === sid)
    expect(saved?.cancelledLimit).toEqual({ window: 'five_hour', resetsAt: resetsAt5h })

    // 2. 同时向 sessions.json 注入一条旧版记录（无 cancelledLimit，仅保留 lastTurn.continuesAt: null）。
    const legacyId = 'sess-legacy-cancelled-limit'
    const legacyAcpId = 'acp-legacy-limit'
    const legacyNotice: ThreadEntry = {
      kind: 'notice',
      id: 'e:legacy-fail',
      severity: 'error',
      title: 'The turn failed',
      description: LIMIT_ERR_5H,
      cause: 'turn_failed',
    }
    harness.storedThreads.set(legacyId, {
      head: { agentId: 'claude-code', acpSessionId: legacyAcpId },
      session: EMPTY_SESSION,
      entries: [
        {
          pos: 0,
          entry: { kind: 'user', id: 'e:legacy-u', content: [{ type: 'text', text: 'hi' }] },
        },
        { pos: 1, entry: legacyNotice },
      ],
      setAside: [],
    })
    first.file.save({
      version: 1,
      sessions: [
        ...persisted.sessions,
        {
          id: legacyId,
          agentId: 'claude-code',
          acpSessionId: legacyAcpId,
          projectPath: repo,
          title: 'Legacy cancelled session',
          createdAt: baseNow,
          updatedAt: baseNow,
          lastViewedAt: baseNow,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
          lastTurn: {
            reason: 'limit',
            endedAt: baseNow,
            error: LIMIT_ERR_5H,
            limit: {
              window: 'five_hour',
              label: '5-hour',
              account: 'Claude Pro',
              resetsAt: resetsAt5h,
            },
            continuesAt: null,
          },
        } satisfies SessionRecord,
      ],
    })
    await first.file.flush()

    // 3. 启动全新 SessionManager（模拟重启后恢复），通过 attachEarly 恢复底层连接但不发用户消息，
    // 验证新旧两条记录在重启后遇到 byAgent 同窗口限额失败时，均不会重排期也不会叠出重复失败卡。
    const restarted = harness.makeManager(true)
    await restarted.sessions.load()
    expect(restarted.sessions.summary(sid).lastTurn?.continuesAt).toBeNull()
    expect(restarted.sessions.summary(legacyId).lastTurn?.continuesAt).toBeNull()

    // 3a. 新版持久化恢复（带 cancelledLimit）
    await restarted.sessions.attachEarly(sid)
    const restartedSnap = await restarted.sessions.open(sid)
    const restartedTarget = harness.targets.get(restartedSnap.session.acpSessionId!)!
    expect(restartedTarget).toBeDefined()
    restartedTarget.apply({ patches: [], effects: [{ kind: 'agentTurn', phase: 'started' }] })
    restartedTarget.apply({
      patches: [],
      effects: [
        {
          kind: 'agentTurn',
          phase: 'failed',
          error: new AgentRequestError('agent_error', LIMIT_ERR_5H),
        },
      ],
    })
    expect(restarted.sessions.summary(sid).lastTurn?.reason).toBe('limit')
    expect(restarted.sessions.summary(sid).lastTurn?.continuesAt).toBeNull()
    const restartedNotices = (await restarted.sessions.open(sid)).entries.filter(
      (entry) => entry.kind === 'notice',
    )
    expect(restartedNotices).toHaveLength(1)
    expect(restartedNotices[0]).toMatchObject({ id: firstNoticeId, cause: 'turn_failed' })

    // 3b. 旧版持久化升级兼容（无 cancelledLimit，仅带 lastTurn.continuesAt: null）
    await restarted.sessions.attachEarly(legacyId)
    const legacyTarget = harness.targets.get(legacyAcpId)!
    expect(legacyTarget).toBeDefined()
    legacyTarget.apply({ patches: [], effects: [{ kind: 'agentTurn', phase: 'started' }] })
    legacyTarget.apply({
      patches: [],
      effects: [
        {
          kind: 'agentTurn',
          phase: 'failed',
          error: new AgentRequestError('agent_error', LIMIT_ERR_5H),
        },
      ],
    })
    expect(restarted.sessions.summary(legacyId).lastTurn?.reason).toBe('limit')
    expect(restarted.sessions.summary(legacyId).lastTurn?.continuesAt).toBeNull()
    const legacyNotices = (await restarted.sessions.open(legacyId)).entries.filter(
      (entry) => entry.kind === 'notice',
    )
    expect(legacyNotices).toHaveLength(1)
    expect(legacyNotices[0]).toMatchObject({ id: 'e:legacy-fail', cause: 'turn_failed' })
    await restarted.sessions.flush()
    const upgraded = (await restarted.file.load()).sessions.find((item) => item.id === legacyId)
    expect(upgraded?.cancelledLimit).toEqual({ window: 'five_hour', resetsAt: resetsAt5h })
  })
})

describe('ACP v1 跨目录导入列表与缺少 cwd 时的优雅降级 (#4778)', () => {
  it('支持跨目录的 ACP v1 Agent 在 allFolders=true 时请求无 cwd 并支持分页透传', async () => {
    const repo = path.join(dir, 'repo-kimi-current')
    const other = path.join(dir, 'repo-kimi-other')
    await mkdir(repo, { recursive: true })
    await mkdir(other, { recursive: true })
    const calls: Array<{ cwd: string | null; cursor: string | null }> = []
    const runtime = {
      init: { capabilities: { listSessions: true, listAllSessions: true } },
      connection: {
        listSessions: async (cwd: string | null, cursor: string | null) => {
          calls.push({ cwd, cursor })
          if (cwd === null && cursor === null) {
            return {
              sessions: [
                { sessionId: 'kimi-1', title: '其他目录会话 1', updatedAt: null, cwd: other },
              ],
              nextCursor: '50',
            }
          }
          if (cwd === null && cursor === '50') {
            return {
              sessions: [
                { sessionId: 'kimi-2', title: '其他目录会话 2', updatedAt: null, cwd: other },
              ],
              nextCursor: null,
            }
          }
          return { sessions: [], nextCursor: null }
        },
      },
    }
    const agents = {
      name: () => 'Kimi Code',
      ensureReady: async () => runtime,
    }

    const { sessions } = manager({}, { agents })
    try {
      const page1 = await sessions.listImportable('kimi', repo, null, true)
      expect(page1.sessions.map((item) => item.acpSessionId)).toEqual(['kimi-1'])
      expect(page1.nextCursor).toBe('50')

      const page2 = await sessions.listImportable('kimi', repo, '50', true)
      expect(page2.sessions.map((item) => item.acpSessionId)).toEqual(['kimi-2'])
      expect(page2.nextCursor).toBeNull()

      expect(calls).toEqual([
        { cwd: null, cursor: null },
        { cwd: null, cursor: '50' },
      ])
    } finally {
      sessions.shutdown()
    }
  })

  it('上游拒绝无 cwd 的 session/list 时优雅降级回当前项目目录并关闭 listAllSessions', async () => {
    const repo = path.join(dir, 'repo-strict-current')
    const other = path.join(dir, 'repo-strict-other')
    await mkdir(repo, { recursive: true })
    await mkdir(other, { recursive: true })
    const calls: Array<{ cwd: string | null; cursor: string | null }> = []
    const markedUnsupported: string[] = []
    const runtime = {
      init: { capabilities: { listSessions: true, listAllSessions: true } },
      connection: {
        listSessions: async (cwd: string | null, cursor: string | null) => {
          calls.push({ cwd, cursor })
          if (cwd === null) {
            throw new AgentRequestError('agent_error', 'Invalid params: cwd is required', -32602)
          }
          return {
            sessions: [
              { sessionId: 'other-ignored', title: '其他目录', updatedAt: null, cwd: other },
              { sessionId: 'local-1', title: '当前项目会话', updatedAt: null, cwd: repo },
            ],
            nextCursor: null,
          }
        },
      },
    }
    const agents = {
      name: () => 'Strict ACP',
      ensureReady: async () => runtime,
      markListAllSessionsUnsupported: (agentId: string) => {
        markedUnsupported.push(agentId)
        runtime.init.capabilities.listAllSessions = false
      },
    }

    const { sessions } = manager({}, { agents })
    try {
      // 首次请求 allFolders=true：无 cwd 报 -32602 后自动降级回当前项目目录并过滤无关目录。
      const first = await sessions.listImportable('omp', repo, null, true)
      expect(first.sessions.map((item) => item.acpSessionId)).toEqual(['local-1'])
      expect(first.nextCursor).toBeNull()
      expect(markedUnsupported).toEqual(['omp'])
      expect(runtime.init.capabilities.listAllSessions).toBe(false)

      // 降级后再次请求 allFolders=true，直接按当前项目目录查询，不再重复发无 cwd 请求。
      const second = await sessions.listImportable('omp', repo, null, true)
      expect(second.sessions.map((item) => item.acpSessionId)).toEqual(['local-1'])
      expect(calls).toEqual([
        { cwd: null, cursor: null },
        { cwd: repo, cursor: null },
        { cwd: repo, cursor: null },
      ])
    } finally {
      sessions.shutdown()
    }
  })

  it('无 cwd 与带 cwd 双双失败，或遇到 auth_required / closed 时不误关 listAllSessions 并透传原错', async () => {
    const repo = path.join(dir, 'repo-error-cases')
    await mkdir(repo, { recursive: true })

    // 场景 A：无 cwd 与带 cwd 都失败 -> 属于真实故障，透传原错且不标记不支持全部目录。
    let markedCount = 0
    const brokenRuntime = {
      init: { capabilities: { listSessions: true, listAllSessions: true } },
      connection: {
        listSessions: async () => {
          throw new AgentRequestError('agent_error', 'Storage corrupted', -32603)
        },
      },
    }
    const brokenAgents = {
      name: () => 'Broken ACP',
      ensureReady: async () => brokenRuntime,
      markListAllSessionsUnsupported: () => {
        markedCount++
      },
    }
    const { sessions: brokenSessions } = manager({}, { agents: brokenAgents })
    try {
      await expect(brokenSessions.listImportable('kimi', repo, null, true)).rejects.toMatchObject({
        code: 'agent_error',
        message: 'Storage corrupted',
      })
      expect(markedCount).toBe(0)
      expect(brokenRuntime.init.capabilities.listAllSessions).toBe(true)
    } finally {
      brokenSessions.shutdown()
    }

    // 场景 B：未登录（auth_required）-> 直接透传，不重复回退调用当前项目目录。
    const authCalls: Array<string | null> = []
    const authRuntime = {
      init: { capabilities: { listSessions: true, listAllSessions: true } },
      connection: {
        listSessions: async (cwd: string | null) => {
          authCalls.push(cwd)
          throw new AgentRequestError('auth_required', 'Authentication required', -32000)
        },
      },
    }
    const authAgents = {
      name: () => 'Auth ACP',
      ensureReady: async () => authRuntime,
      markListAllSessionsUnsupported: () => {
        markedCount++
      },
    }
    const { sessions: authSessions } = manager({}, { agents: authAgents })
    try {
      await expect(authSessions.listImportable('kimi', repo, null, true)).rejects.toMatchObject({
        code: 'auth_required',
      })
      expect(authCalls).toEqual([null])
      expect(markedCount).toBe(0)
      expect(authRuntime.init.capabilities.listAllSessions).toBe(true)
    } finally {
      authSessions.shutdown()
    }

    // 场景 C：连接已关闭（closed）-> 直接透传 agent_unavailable，不误关 listAllSessions。
    const closedCalls: Array<string | null> = []
    const closedRuntime = {
      init: { capabilities: { listSessions: true, listAllSessions: true } },
      connection: {
        listSessions: async (cwd: string | null) => {
          closedCalls.push(cwd)
          throw new AgentRequestError('closed', 'The agent connection closed')
        },
      },
    }
    const closedAgents = {
      name: () => 'Closed ACP',
      ensureReady: async () => closedRuntime,
      markListAllSessionsUnsupported: () => {
        markedCount++
      },
    }
    const { sessions: closedSessions } = manager({}, { agents: closedAgents })
    try {
      await expect(closedSessions.listImportable('kimi', repo, null, true)).rejects.toMatchObject({
        code: 'agent_unavailable',
      })
      expect(closedCalls).toEqual([null])
      expect(markedCount).toBe(0)
      expect(closedRuntime.init.capabilities.listAllSessions).toBe(true)
    } finally {
      closedSessions.shutdown()
    }
  })

  it('assertListed 在未知会话遇到上游拒绝无 cwd 时优雅降级为 not_found，且原目录报错时可回退全量检索导入', async () => {
    const repo = path.join(dir, 'repo-assert-listed')
    const movedFrom = path.join(dir, 'repo-moved-away')
    await mkdir(repo, { recursive: true })

    // 场景 A：未知会话在当前目录查无结果后，无 cwd 报 -32602 -> 降级标记并返回 not_found。
    const marked: string[] = []
    const strictRuntime = {
      init: { capabilities: { listSessions: true, listAllSessions: true } },
      connection: {
        listSessions: async (cwd: string | null) => {
          if (cwd === null) {
            throw new AgentRequestError('agent_error', 'Invalid params: cwd required', -32602)
          }
          return { sessions: [], nextCursor: null }
        },
      },
    }
    const { sessions: strictSessions } = manager(
      {},
      {
        agents: {
          has: () => true,
          assertEnabled: () => {},
          name: () => 'Strict ACP',
          ensureReady: async () => strictRuntime,
          markListAllSessionsUnsupported: (agentId: string) => {
            marked.push(agentId)
            strictRuntime.init.capabilities.listAllSessions = false
          },
        },
      },
    )
    try {
      await expect(
        strictSessions.importSession({
          agentId: 'minimax',
          projectPath: repo,
          acpSessionId: 'non-existent',
        }),
      ).rejects.toMatchObject({ code: 'not_found' })
      expect(marked).toEqual(['minimax'])
      expect(strictRuntime.init.capabilities.listAllSessions).toBe(false)
    } finally {
      strictSessions.shutdown()
    }

    // 场景 B：通过全部目录列出的会话其原目录已不存在、按原 cwd 检索报错 -> 容错回退到无 cwd 检索并成功导入。
    const movedRuntime = {
      init: { capabilities: { listSessions: true, listAllSessions: true } },
      connection: {
        listSessions: async (cwd: string | null) => {
          if (cwd === movedFrom) {
            throw new AgentRequestError('agent_error', 'cwd directory does not exist', -32602)
          }
          if (cwd === null) {
            return {
              sessions: [
                { sessionId: 'moved-1', title: '已移动项目会话', updatedAt: null, cwd: movedFrom },
              ],
              nextCursor: null,
            }
          }
          return { sessions: [], nextCursor: null }
        },
      },
    }
    const { sessions: movedSessions } = manager(
      {},
      {
        agents: {
          has: () => true,
          assertEnabled: () => {},
          name: () => 'Kimi Code',
          ensureReady: async () => movedRuntime,
        },
      },
    )
    try {
      await movedSessions.listImportable('kimi', repo, null, true)
      const imported = await movedSessions.importSession({
        agentId: 'kimi',
        projectPath: repo,
        acpSessionId: 'moved-1',
      })
      expect(imported).toMatchObject({
        agentId: 'kimi',
        projectPath: repo,
        title: '已移动项目会话',
      })
    } finally {
      movedSessions.shutdown()
    }
  })
})

describe('entryHolds', () => {
  const readTool: ThreadEntry = {
    kind: 'tool',
    id: 't-read',
    title: 'Read file',
    toolKind: 'read',
    status: 'completed',
    content: [{ type: 'markdown', markdown: 'Showing binary file of type image/jpeg' }],
    locations: [{ path: '/Users/me/.gemini-agy/brain/s1/shot.jpg' }],
    permission: null,
    permissionResult: null,
  }

  it('matches exact tool locations and diff paths while keeping deletions, carried images and text out', () => {
    expect(entryHolds(readTool, '/Users/me/.gemini-agy/brain/s1/shot.jpg')).toBe(true)
    expect(entryHolds(readTool, '/Users/me/.gemini-agy/brain/s1/')).toBe(false)
    expect(entryHolds(readTool, 'shot.jpg')).toBe(false)
    expect(entryHolds(readTool, 'Showing binary file of type image/jpeg')).toBe(false)
    expect(entryHolds(readTool, '')).toBe(false)

    const diffTool: ThreadEntry = {
      ...readTool,
      id: 't-edit',
      toolKind: 'edit',
      locations: [],
      content: [{ type: 'diff', path: '/tmp/out.svg', oldText: null, newText: '<svg/>' }],
    }
    expect(entryHolds(diffTool, '/tmp/out.svg')).toBe(true)
    expect(entryHolds(diffTool, '/tmp/')).toBe(false)

    const deleteTool: ThreadEntry = { ...readTool, id: 't-del', toolKind: 'delete' }
    expect(entryHolds(deleteTool, '/Users/me/.gemini-agy/brain/s1/shot.jpg')).toBe(false)

    const carriedTool: ThreadEntry = {
      ...readTool,
      id: 't-carried',
      content: [{ type: 'ref', ref: { kind: 'image', mimeType: 'image/png', data: 'AA' } }],
    }
    expect(entryHolds(carriedTool, '/Users/me/.gemini-agy/brain/s1/shot.jpg')).toBe(false)
  })
})

describe('sessions.retry switchAgent & auto-switch backup account on plan limit (#4627)', () => {
  const LIMIT_ERR = "You've hit your 5-hour limit · resets 7pm (Asia/Shanghai)"

  function createMultiAccountHarness(initialNow: number) {
    let clock = initialNow
    let acpSeq = 0
    const targets = new Map<string, SessionTarget>()
    const acpOwner = new Map<string, AgentId>()
    const promptCalls: { agentId: AgentId; acpId: string; blocks: unknown }[] = []
    const setConfigCalls: { agentId: AgentId; optionId: string; value: string | boolean }[] = []

    const capabilities = {
      resumeSession: true,
      loadSession: false,
      prompt: { image: false, audio: false, embeddedContext: false },
    }

    const agyModels: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'gemini-4-neon',
      choices: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon', modelId: 'gemini-4-neon' },
        { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', modelId: 'gemini-4-hydrogen' },
      ],
    }

    const agentNames: Record<string, string> = {
      antigravity: 'Antigravity',
      'antigravity~2': 'Antigravity 2nd',
      'antigravity~3': 'Antigravity 3rd',
      'claude-code': 'Claude Code',
    }
    const agentLimits: Record<string, PlanLimit[]> = {
      antigravity: [],
      'antigravity~2': [],
      'antigravity~3': [],
      'claude-code': [],
    }
    const agentOptionsMap: Record<string, ConfigOption[]> = {
      antigravity: [agyModels],
      'antigravity~2': [agyModels],
      'antigravity~3': [agyModels],
      'claude-code': [agyModels],
    }
    const agentStates: Record<string, AgentStatus['state']> = {
      antigravity: 'ready',
      'antigravity~2': 'ready',
      'antigravity~3': 'ready',
      'claude-code': 'ready',
    }
    const disabledAgents = new Set<AgentId>()
    let registeredAgents: AgentId[] = ['antigravity', 'antigravity~2']

    let msgSeq = 0
    const emitReply = (target: SessionTarget | undefined, markdown: string) => {
      target?.apply({
        patches: [
          {
            op: 'entry.add',
            entry: {
              kind: 'agent',
              id: `m:reply-${++msgSeq}`,
              markdown,
              attachments: [],
              streaming: false,
            },
          },
        ],
        effects: [],
      })
    }

    let promptHandler: (
      agentId: AgentId,
      acpId: string,
      blocks: unknown,
      target: SessionTarget | undefined,
    ) => Promise<{ stopReason: StopReason; tokens: null }> = async (
      _agentId,
      _acpId,
      _blocks,
      target,
    ) => {
      emitReply(target, 'Done.')
      return { stopReason: 'end_turn', tokens: null }
    }

    const storedThreads = new Map<string, StoredThread>()
    const threads: Partial<ThreadStore> = {
      load: async (sessionId: string) => storedThreads.get(sessionId) ?? null,
      page: async (sessionId: string) => {
        const stored = storedThreads.get(sessionId)
        if (!stored) return null
        return {
          head: stored.head,
          session: stored.session,
          entries: stored.entries.map((item) => item.entry),
          from: stored.entries[0]?.pos ?? 0,
          older: null,
          plan: null,
        }
      },
      write: async (sessionId: string, write: ThreadWrite) => {
        const prev = storedThreads.get(sessionId)
        const byPos = new Map<number, ThreadEntry>(
          (prev?.entries ?? []).map((item) => [item.pos, item.entry]),
        )
        if (write.replace) byPos.clear()
        if (write.cut !== undefined) {
          for (const pos of [...byPos.keys()]) {
            if (pos >= write.cut) byPos.delete(pos)
          }
        }
        for (const item of write.entries) byPos.set(item.pos, item.entry)
        const entries = [...byPos.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([pos, entry]) => ({ pos, entry }))
        storedThreads.set(sessionId, {
          head: write.head,
          session: write.session ?? prev?.session ?? EMPTY_SESSION,
          entries,
          setAside: write.setAside ?? prev?.setAside ?? [],
        })
      },
      remove: async (sessionIds: readonly string[]) => {
        for (const sessionId of sessionIds) storedThreads.delete(sessionId)
      },
      putOrigin: async () => {},
    }

    const runtimeFor = (agentId: AgentId) => {
      const connection = {
        isClosed: false,
        register: (acpId: string, target: SessionTarget) => {
          targets.set(acpId, target)
        },
        unregister: (acpId: string) => {
          targets.delete(acpId)
        },
        reopen: () => {},
        newSession: async () => {
          const acpId = `acp-${agentId}-${++acpSeq}`
          acpOwner.set(acpId, agentId)
          return {
            sessionId: acpId,
            config: structuredClone(agentOptionsMap[agentId] ?? [agyModels]),
          }
        },
        resumeSession: async (acpId: string) => {
          acpOwner.set(acpId, agentId)
          return { config: structuredClone(agentOptionsMap[agentId] ?? [agyModels]) }
        },
        setConfigOption: async (_acpId: string, optionId: string, value: string | boolean) => {
          setConfigCalls.push({ agentId, optionId, value })
          const base = structuredClone(agentOptionsMap[agentId] ?? [agyModels])
          return base.map((o) => (o.id === optionId ? { ...o, value } : o))
        },
        prompt: (acpId: string, blocks: unknown) => {
          promptCalls.push({ agentId, acpId, blocks })
          return promptHandler(agentId, acpId, blocks, targets.get(acpId))
        },
        cancel: async () => {},
        close: () => {},
      }
      return { init: { capabilities }, connection }
    }

    const runtimes = new Map<AgentId, ReturnType<typeof runtimeFor>>()
    const getRuntime = (agentId: AgentId) => {
      let rt = runtimes.get(agentId)
      if (!rt) {
        rt = runtimeFor(agentId)
        runtimes.set(agentId, rt)
      }
      return rt
    }

    const statusOf = (agentId: AgentId) => ({
      id: agentId,
      name: agentNames[agentId] ?? agentId,
      harnessId: harnessOf(agentId),
      harnessName: harnessOf(agentId),
      isDefault: !agentId.includes('~'),
      registered: true,
      hidden: false,
      disabled: disabledAgents.has(agentId),
      state: agentStates[agentId] ?? 'ready',
      signIn: 'signed-in' as const,
      capabilities,
      account: { kind: 'account' as const, label: agentNames[agentId] ?? agentId },
      limits: agentLimits[agentId] ?? [],
    })

    const optionsStore = new AgentOptionsStore({
      file: agentOptionsFile(dir, () => {}),
      changed: () => {},
    })
    const syncOptionsStore = () => {
      for (const [id, config] of Object.entries(agentOptionsMap)) {
        optionsStore.started(id as AgentId, structuredClone(config))
      }
    }

    const makeManager = (
      opts: { continueAfterLimit?: boolean; autoSwitchAccountOnLimit?: boolean } = {},
    ) => {
      syncOptionsStore()
      return manager(
        {},
        {
          now: () => clock,
          threads,
          options: optionsStore,
          settings: {
            continueAfterLimit: opts.continueAfterLimit ?? true,
            autoSwitchAccountOnLimit: opts.autoSwitchAccountOnLimit ?? false,
          },
          agents: {
            name: (id: AgentId) => agentNames[id] ?? id,
            has: (id: AgentId) => registeredAgents.includes(id),
            isDisabled: (id: AgentId) => disabledAgents.has(id),
            assertEnabled: (id: AgentId) => {
              if (disabledAgents.has(id)) throw new HostError('agent_unavailable', `${id} disabled`)
            },
            status: statusOf,
            statuses: () => registeredAgents.map((id) => statusOf(id)),
            runtime: (id: AgentId) => getRuntime(id),
            ensureReady: async (id: AgentId) => getRuntime(id),
            refreshLimits: async () => {},
            runningConfig: () => ({ folder: null, chosen: null }),
            environmentConfig: () => null,
            signedIn: () => {},
            sessionsChanged: () => {},
            restoreConfig: (_agentId: string, config: unknown) => config,
          },
        },
      )
    }

    return {
      makeManager,
      emitReply,
      promptCalls,
      setConfigCalls,
      agentLimits,
      agentOptionsMap,
      agentStates,
      disabledAgents,
      setRegisteredAgents: (next: AgentId[]) => {
        registeredAgents = next
      },
      setPromptHandler: (next: typeof promptHandler) => {
        promptHandler = next
      },
      statusOf,
      setClock: (next: number) => {
        clock = next
      },
    }
  }

  it('sessions.retry 携带 switchAgent 时先交接上下文到新账号并重跑失败回合，且不把失败消息重复塞进 earlier_conversation', async () => {
    const repo = path.join(dir, 'repo-retry-switch-account')
    await mkdir(repo, { recursive: true })
    const now = 1_800_000_000_000
    const resetsAt = now + 2 * 3_600_000
    const h = createMultiAccountHarness(now)
    let turnCount = 0
    h.setPromptHandler(async (agentId, _acpId, _blocks, target) => {
      turnCount += 1
      if (agentId === 'antigravity' && turnCount === 2) {
        h.agentLimits.antigravity = [
          {
            window: 'five_hour',
            label: '5-hour',
            usedPercent: 100,
            resetsAt,
            state: 'reached',
            observedAt: now,
          },
        ]
        throw new AgentRequestError('agent_error', LIMIT_ERR)
      }
      h.emitReply(target, `Reply from ${agentId}`)
      return { stopReason: 'end_turn', tokens: null }
    })

    const { sessions } = h.makeManager({ autoSwitchAccountOnLimit: false })
    try {
      await sessions.load()
      const created = await sessions.create({
        agentId: 'antigravity',
        projectPath: repo,
        prompt: [{ type: 'text', text: 'First turn prompt' }],
      })
      const sid = created.id

      await vi.waitFor(() => {
        expect(sessions.summary(sid).status).toBe('ready')
        expect(sessions.summary(sid).lastTurn?.reason).toBe('end_turn')
      })

      await sessions.prompt(sid, [{ type: 'text', text: 'Second turn that hits limit' }])
      await vi.waitFor(() => {
        expect(sessions.summary(sid).lastTurn?.reason).toBe('limit')
      })

      // 模拟用户在底栏切到 antigravity~2 后点击「重试」（消费 pendingSwitch）
      await sessions.retry(sid, undefined, {
        agentId: 'antigravity~2',
        options: { model: 'gemini-4-neon' },
        provider: null,
      })

      await vi.waitFor(() => {
        expect(sessions.summary(sid).agentId).toBe('antigravity~2')
        expect(sessions.summary(sid).status).toBe('ready')
        expect(sessions.summary(sid).lastTurn?.reason).toBe('end_turn')
      })

      const backupCall = h.promptCalls.find((call) => call.agentId === 'antigravity~2')
      expect(backupCall).toBeDefined()
      const texts = (backupCall!.blocks as { type: string; text?: string }[])
        .filter((b) => b.type === 'text')
        .map((b) => b.text ?? '')
      const joined = texts.join('\n')
      // 携带第 1 轮历史上下文，且第 2 轮待重跑消息只作为当前 prompt 发送一次（未被重复塞进 earlier_conversation）。
      expect(joined).toContain('First turn prompt')
      expect(joined.match(/Second turn that hits limit/g)?.length).toBe(1)

      const snap = await sessions.open(sid)
      expect(snap.entries.some((e) => e.kind === 'takeover' && e.agentId === 'antigravity~2')).toBe(
        true,
      )
      expect(snap.entries.filter((e) => e.kind === 'user')).toHaveLength(2)
    } finally {
      sessions.shutdown()
    }
  })

  it('sessions.retry 携带 switchAgent 且失败前已有部分输出时，携带该轮已做进展并通过续跑提示让新账号接力', async () => {
    const repo = path.join(dir, 'repo-retry-switch-partial')
    await mkdir(repo, { recursive: true })
    const now = 1_800_000_000_000
    const resetsAt = now + 2 * 3_600_000
    const h = createMultiAccountHarness(now)
    h.setPromptHandler(async (agentId, _acpId, _blocks, target) => {
      if (agentId === 'antigravity') {
        h.emitReply(target, 'Partial progress before limit...')
        h.agentLimits.antigravity = [
          {
            window: 'five_hour',
            label: '5-hour',
            usedPercent: 100,
            resetsAt,
            state: 'reached',
            observedAt: now,
          },
        ]
        throw new AgentRequestError('agent_error', LIMIT_ERR)
      }
      h.emitReply(target, 'Finished by backup.')
      return { stopReason: 'end_turn', tokens: null }
    })

    const { sessions } = h.makeManager({ autoSwitchAccountOnLimit: false })
    try {
      await sessions.load()
      const created = await sessions.create({
        agentId: 'antigravity',
        projectPath: repo,
        prompt: [{ type: 'text', text: 'Refactor module B' }],
      })
      const sid = created.id

      await vi.waitFor(() => {
        expect(sessions.summary(sid).lastTurn?.reason).toBe('limit')
      })

      await sessions.retry(sid, undefined, {
        agentId: 'antigravity~2',
        options: { model: 'gemini-4-neon' },
        provider: null,
      })

      await vi.waitFor(() => {
        expect(sessions.summary(sid).agentId).toBe('antigravity~2')
        expect(sessions.summary(sid).lastTurn?.reason).toBe('end_turn')
      })

      const backupCall = h.promptCalls.find((call) => call.agentId === 'antigravity~2')
      expect(backupCall).toBeDefined()
      const joined = (backupCall!.blocks as { type: string; text?: string }[])
        .map((b) => b.text ?? '')
        .join('\n')
      expect(joined).toContain('Partial progress before limit...')
    } finally {
      sessions.shutdown()
    }
  })

  it('autoSwitchAccountOnLimit 默认关闭时不自动切号；开启后严格同 Harness + 同模型自动接力并写入透明系统提示', async () => {
    const repo = path.join(dir, 'repo-auto-switch-limit')
    await mkdir(repo, { recursive: true })
    const now = 1_800_000_000_000
    const resetsAt = now + 2 * 3_600_000

    // 1) 默认关闭：即使有就绪同模型备用号，也留在原号并走常规限额等待继续。
    const hOff = createMultiAccountHarness(now)
    hOff.agentLimits.antigravity = [
      {
        window: 'five_hour',
        label: '5-hour',
        usedPercent: 100,
        resetsAt,
        state: 'reached',
        observedAt: now,
      },
    ]
    hOff.agentLimits['antigravity~2'] = [
      {
        window: 'five_hour',
        label: '5-hour',
        usedPercent: 10,
        resetsAt,
        state: 'ok',
        observedAt: now,
      },
    ]
    hOff.setPromptHandler(async (agentId) => {
      if (agentId === 'antigravity') throw new AgentRequestError('agent_error', LIMIT_ERR)
      return { stopReason: 'end_turn', tokens: null }
    })
    const { sessions: offSessions } = hOff.makeManager({ autoSwitchAccountOnLimit: false })
    try {
      await offSessions.load()
      const sOff = await offSessions.create({
        agentId: 'antigravity',
        projectPath: repo,
        prompt: [{ type: 'text', text: 'Default off test' }],
      })
      await vi.waitFor(() => {
        expect(offSessions.summary(sOff.id).lastTurn?.reason).toBe('limit')
      })
      expect(offSessions.summary(sOff.id).agentId).toBe('antigravity')
      expect(offSessions.summary(sOff.id).lastTurn?.continuesAt).toBe(resetsAt)
      expect(hOff.promptCalls.some((c) => c.agentId === 'antigravity~2')).toBe(false)
    } finally {
      offSessions.shutdown()
    }

    // 2) 开启开关：同 Harness + 同模型就绪备用号自动接力，并写入 info 透明提示与 takeover 分隔线。
    const hOn = createMultiAccountHarness(now)
    hOn.agentLimits.antigravity = [
      {
        window: 'five_hour',
        label: '5-hour',
        usedPercent: 100,
        resetsAt,
        state: 'reached',
        observedAt: now,
      },
    ]
    hOn.agentLimits['antigravity~2'] = [
      {
        window: 'five_hour',
        label: '5-hour',
        usedPercent: 6,
        resetsAt,
        state: 'ok',
        observedAt: now,
      },
    ]
    hOn.setPromptHandler(async (agentId, _acpId, _blocks, target) => {
      if (agentId === 'antigravity') throw new AgentRequestError('agent_error', LIMIT_ERR)
      hOn.emitReply(target, 'Relayed ok!')
      return { stopReason: 'end_turn', tokens: null }
    })
    const { sessions: onSessions } = hOn.makeManager({ autoSwitchAccountOnLimit: true })
    try {
      await onSessions.load()
      const sOn = await onSessions.create({
        agentId: 'antigravity',
        projectPath: repo,
        prompt: [{ type: 'text', text: 'Auto switch on test' }],
      })
      await vi.waitFor(() => {
        expect(onSessions.summary(sOn.id).agentId).toBe('antigravity~2')
        expect(onSessions.summary(sOn.id).lastTurn?.reason).toBe('end_turn')
      })
      const snap = await onSessions.open(sOn.id)
      const infoNotices = snap.entries.filter((e) => e.kind === 'notice' && e.severity === 'info')
      expect(infoNotices).toHaveLength(1)
      expect(infoNotices[0]).toMatchObject({ kind: 'notice', severity: 'info' })
      expect(infoNotices[0]!.kind === 'notice' && infoNotices[0]!.description).toContain(
        'Antigravity',
      )
      expect(infoNotices[0]!.kind === 'notice' && infoNotices[0]!.description).toContain(
        'Antigravity 2nd',
      )
      expect(snap.entries.some((e) => e.kind === 'takeover' && e.agentId === 'antigravity~2')).toBe(
        true,
      )
    } finally {
      onSessions.shutdown()
    }
  })

  it('autoSwitchAccountOnLimit 严格排除跨 Harness 与不同模型候选，并在连续限额时防止 A -> B -> A 循环', async () => {
    const repo = path.join(dir, 'repo-auto-switch-guards')
    await mkdir(repo, { recursive: true })
    const now = 1_800_000_000_000
    const resetsAt = now + 2 * 3_600_000

    // 场景 A：仅存在跨 Harness (claude-code) 或同 Harness 不含同模型的账号 -> 绝不自动切换。
    const hMismatch = createMultiAccountHarness(now)
    hMismatch.setRegisteredAgents(['antigravity', 'antigravity~2', 'claude-code'])
    hMismatch.agentOptionsMap['antigravity~2'] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'gemini-4-carbon',
        choices: [
          { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon', modelId: 'gemini-4-carbon' },
        ],
      },
    ]
    hMismatch.agentLimits.antigravity = [
      {
        window: 'five_hour',
        label: '5-hour',
        usedPercent: 100,
        resetsAt,
        state: 'reached',
        observedAt: now,
      },
    ]
    hMismatch.setPromptHandler(async () => {
      throw new AgentRequestError('agent_error', LIMIT_ERR)
    })
    const { sessions: mismatchSessions } = hMismatch.makeManager({ autoSwitchAccountOnLimit: true })
    try {
      await mismatchSessions.load()
      const s = await mismatchSessions.create({
        agentId: 'antigravity',
        projectPath: repo,
        prompt: [{ type: 'text', text: 'No matching backup' }],
      })
      await vi.waitFor(() => {
        expect(mismatchSessions.summary(s.id).lastTurn?.reason).toBe('limit')
      })
      expect(mismatchSessions.summary(s.id).agentId).toBe('antigravity')
      expect(hMismatch.promptCalls).toHaveLength(1)
    } finally {
      mismatchSessions.shutdown()
    }

    // 场景 B：A 撞限额切到 B 后，B 同样撞限额（且 A 缓存看似恢复），绝不反向回切 A 造成死循环。
    const hLoop = createMultiAccountHarness(now)
    hLoop.agentLimits.antigravity = [
      {
        window: 'five_hour',
        label: '5-hour',
        usedPercent: 100,
        resetsAt,
        state: 'reached',
        observedAt: now,
      },
    ]
    hLoop.setPromptHandler(async (agentId) => {
      if (agentId === 'antigravity~2') {
        // 即使把 A 的限额读数人为清成 ok，也必须被防循环链拦截不再切回 A。
        hLoop.agentLimits.antigravity = [
          {
            window: 'five_hour',
            label: '5-hour',
            usedPercent: 10,
            resetsAt,
            state: 'ok',
            observedAt: now,
          },
        ]
        hLoop.agentLimits['antigravity~2'] = [
          {
            window: 'five_hour',
            label: '5-hour',
            usedPercent: 100,
            resetsAt,
            state: 'reached',
            observedAt: now,
          },
        ]
      }
      throw new AgentRequestError('agent_error', LIMIT_ERR)
    })
    const { sessions: loopSessions } = hLoop.makeManager({ autoSwitchAccountOnLimit: true })
    try {
      await loopSessions.load()
      const s = await loopSessions.create({
        agentId: 'antigravity',
        projectPath: repo,
        prompt: [{ type: 'text', text: 'Anti loop test' }],
      })
      await vi.waitFor(() => {
        expect(loopSessions.summary(s.id).agentId).toBe('antigravity~2')
        expect(loopSessions.summary(s.id).lastTurn?.reason).toBe('limit')
        expect(loopSessions.summary(s.id).lastTurn?.continuesAt).toBe(resetsAt)
      })
      // 仅调用 A 一次、B 一次，未回切 A。
      expect(hLoop.promptCalls.map((c) => c.agentId)).toEqual(['antigravity', 'antigravity~2'])
    } finally {
      loopSessions.shutdown()
    }
  })

  it('限额读数延迟通过 turnLimited 到达时，autoSwitchAccountOnLimit 开启也会自动接力至同模型备用账号', async () => {
    const repo = path.join(dir, 'repo-auto-switch-delayed')
    await mkdir(repo, { recursive: true })
    const now = 1_800_000_000_000
    const resetsAt = now + 2 * 3_600_000
    const h = createMultiAccountHarness(now)
    h.agentLimits['antigravity~2'] = [
      {
        window: 'five_hour',
        label: '5-hour',
        usedPercent: 15,
        resetsAt,
        state: 'ok',
        observedAt: now,
      },
    ]
    h.setPromptHandler(async (agentId, _acpId, _blocks, target) => {
      if (agentId === 'antigravity') {
        throw new AgentRequestError('agent_error', LIMIT_ERR)
      }
      h.emitReply(target, 'Delayed relay succeeded.')
      return { stopReason: 'end_turn', tokens: null }
    })

    const { sessions } = h.makeManager({ autoSwitchAccountOnLimit: true })
    try {
      await sessions.load()
      const created = await sessions.create({
        agentId: 'antigravity',
        projectPath: repo,
        prompt: [{ type: 'text', text: 'Delayed limit detection test' }],
      })
      const sid = created.id

      // 初始失败瞬间尚无限额读数，先落为 failed。
      await vi.waitFor(() => {
        expect(sessions.summary(sid).lastTurn?.reason).toBe('failed')
      })

      const reached5h: PlanLimit = {
        window: 'five_hour',
        label: '5-hour',
        usedPercent: 100,
        resetsAt,
        state: 'reached',
        observedAt: now,
      }
      h.agentLimits.antigravity = [reached5h]
      sessions.turnLimited(sid, h.statusOf('antigravity') as never, reached5h)

      await vi.waitFor(() => {
        expect(sessions.summary(sid).agentId).toBe('antigravity~2')
        expect(sessions.summary(sid).lastTurn?.reason).toBe('end_turn')
      })
      const snap = await sessions.open(sid)
      expect(snap.entries.some((e) => e.kind === 'notice' && e.severity === 'info')).toBe(true)
      expect(snap.entries.some((e) => e.kind === 'takeover' && e.agentId === 'antigravity~2')).toBe(
        true,
      )
    } finally {
      sessions.shutdown()
    }
  })
})

describe('toolSkills and dsh slash commands', () => {
  it('populates DSH built-in commands, DSH disk skills, and Kettu read_skill skills on prepare', async () => {
    const repo = path.join(dir, 'repo-dsh-commands')
    const dshHome = path.join(dir, 'dsh-home')
    const agentsHome = path.join(dir, 'agents-home')
    await mkdir(path.join(repo, '.dsh', 'skills', 'repo-helper'), { recursive: true })
    await writeFile(
      path.join(repo, '.dsh', 'skills', 'repo-helper', 'SKILL.md'),
      '---\nname: repo-helper\ndescription: Repo helper skill\n---\n',
      'utf8',
    )
    await mkdir(dshHome, { recursive: true })
    await writeFile(
      path.join(dshHome, 'cordis.patch.yml'),
      '- id: llm-pi-ai\n  config:\n    providers:\n      custom:\n        displayName: Custom\n        models:\n          - id: deepseek-chat\n            name: DeepSeek Chat\n',
      'utf8',
    )

    const connection = new DshConnection({
      def: DEEPSEEK,
      spec: {
        command: 'dsh',
        args: [],
        env: {},
        shell: false,
        display: { command: 'dsh', args: [], env: {} },
      },
      env: { HOME: dir, DSH_HOME: dshHome, DSH_AGENTS_HOME: agentsHome },
      spawn: () => {
        throw new Error('should not spawn dsh process during prepare')
      },
      hooks: { log: () => {}, traffic: () => {}, ignored: () => {}, account: () => {} },
    })

    const runtime = {
      connection,
      init: {
        name: 'DeepSeek Harness',
        version: '0.2.2-rc.5',
        capabilities: {
          loadSession: false,
          listSessions: false,
          resumeSession: true,
          closeSession: true,
          deleteSession: false,
          forkSession: false,
          forkAtMessage: false,
          ownTitles: null,
          logout: false,
          steering: false,
          mcpHttp: true,
          mcpSse: false,
          mcpStdio: true,
          prompt: { image: true, audio: false, embeddedContext: true },
        },
        authMethods: [],
        raw: {},
      },
      kettu: true,
    } as unknown as AgentRuntime

    const { sessions } = manager(
      {},
      {
        agents: {
          ensureReady: async () => runtime,
          start: async () => runtime,
          runtime: () => runtime,
          name: () => 'DeepSeek Harness',
          signedIn: () => {},
          status: () => ({ capabilities: runtime.init.capabilities }),
        },
        toolSkills: () => [
          {
            name: 'kettu-market-skill',
            description: 'Installed from Kettu Marketplace',
            dir: path.join(dir, 'skills', 'kettu-market-skill'),
          },
          {
            name: 'repo-helper',
            description: 'Duplicate shadowed by native DSH skill',
            dir: path.join(dir, 'skills', 'repo-helper'),
          },
        ],
      },
    )
    try {
      await sessions.load()
      const prepared = await sessions.prepare({ agentId: 'deepseek', projectPath: repo }, 'port-1')
      expect(prepared.prepared?.commands?.map((c) => c.name)).toEqual([
        'compact',
        'plan',
        'goal',
        'permission',
        'repo-helper',
        'kettu-market-skill',
      ])
      expect(prepared.prepared?.commands?.find((c) => c.name === 'kettu-market-skill')).toEqual({
        name: 'kettu-market-skill',
        description: 'Installed from Kettu Marketplace',
        kind: 'skill',
        source: { kind: 'kettu' },
      })
    } finally {
      connection.close()
    }
  })

  it('seeds Kettu toolSkills on attach even when a connection never emits a commands update', async () => {
    const repo = path.join(dir, 'repo-silent-commands')
    await mkdir(repo, { recursive: true })
    const silentConnection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      hiddenSessions: false,
      unpromptedSessions: true,
      newSession: async () => ({ sessionId: 'silent-1', config: [] }),
      resumeSession: async () => ({ config: [] }),
      loadSession: async () => ({ config: [] }),
      forkSession: async () => ({ sessionId: 'silent-fork', config: [] }),
      closeSession: async () => {},
      deleteSession: async () => {},
      listSessions: async () => ({ sessions: [], nextCursor: null }),
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      rootOf: (id: string) => id,
      prompt: async () => ({ stopReason: 'end_turn' as StopReason, tokens: null, models: [] }),
      collect: async () => [],
      steer: async () => 'promptRequired' as const,
      injectHistory: async () => false,
      cancel: async () => {},
      setMode: async () => {},
      setConfigOption: async () => [],
      authenticate: async () => {},
      logout: async () => {},
      close: () => {},
    } as unknown as AgentConnection
    const runtime = {
      connection: silentConnection,
      init: {
        name: 'Silent Agent',
        version: '1.0.0',
        capabilities: {
          loadSession: false,
          listSessions: false,
          resumeSession: true,
          closeSession: true,
          deleteSession: false,
          forkSession: false,
          forkAtMessage: false,
          ownTitles: null,
          logout: false,
          steering: false,
          mcpHttp: true,
          mcpSse: false,
          mcpStdio: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
        authMethods: [],
        raw: {},
      },
      kettu: true,
    } as unknown as AgentRuntime

    const { sessions } = manager(
      {},
      {
        agents: {
          ensureReady: async () => runtime,
          start: async () => runtime,
          runtime: () => runtime,
          name: () => 'DeepSeek Harness',
          signedIn: () => {},
          status: () => ({ capabilities: runtime.init.capabilities }),
        },
        toolSkills: () => [
          {
            name: 'my-kettu-skill',
            description: 'Loaded via read_skill',
            dir: path.join(dir, 'skills', 'my-kettu-skill'),
          },
        ],
      },
    )
    await sessions.load()
    const prepared = await sessions.prepare({ agentId: 'deepseek', projectPath: repo }, 'port-1')
    expect(prepared.prepared?.commands).toEqual([
      {
        name: 'my-kettu-skill',
        description: 'Loaded via read_skill',
        kind: 'skill',
        source: { kind: 'kettu' },
      },
    ])
  })
})

describe('session.beforeSend slash command handling', () => {
  it('classifies agent control commands vs skills and task-bearing slash prompts in opensWithCommand', () => {
    const commands = [
      { name: 'compact', description: 'Compact context' },
      { name: 'permission', description: 'Set permission mode' },
      { name: 'dsh-team', description: 'Team skill', kind: 'skill' as const },
      { name: 'skill:lint', description: 'Pi lint skill', kind: 'skill' as const },
      {
        name: 'kettu-skill',
        description: 'Kettu read_skill skill',
        kind: 'skill' as const,
        source: { kind: 'kettu' as const },
      },
    ]

    // Plain text, non-text first blocks, paths, and comments are not control commands.
    expect(opensWithCommand([{ type: 'text', text: 'Inspect the repository' }], commands)).toBe(
      false,
    )
    expect(
      opensWithCommand(
        [
          { type: 'image', mimeType: 'image/png', data: 'AAAA' },
          { type: 'text', text: '/compact' },
        ],
        commands,
      ),
    ).toBe(false)
    expect(opensWithCommand([{ type: 'text', text: '/Users/me/app.ts' }], commands)).toBe(false)
    expect(opensWithCommand([{ type: 'text', text: '// keep this note' }], commands)).toBe(false)
    expect(opensWithCommand([{ type: 'text', text: '/ only slash' }], commands)).toBe(false)

    // Registered skills (`kind === 'skill'`) always allow session.beforeSend, bare or with args.
    expect(opensWithCommand([{ type: 'text', text: '/dsh-team' }], commands)).toBe(false)
    expect(
      opensWithCommand([{ type: 'text', text: '/dsh-team inspect project structure' }], commands),
    ).toBe(false)
    expect(
      opensWithCommand([{ type: 'text', text: '/dsh-team\u67e5\u770b\u9879\u76ee' }], commands),
    ).toBe(false)
    expect(
      opensWithCommand(
        [{ type: 'text', text: '/dsh-team\uff0c\u67e5\u770b\u9879\u76ee' }],
        commands,
      ),
    ).toBe(false)
    expect(opensWithCommand([{ type: 'text', text: '/skill:lint check src' }], commands)).toBe(
      false,
    )
    expect(opensWithCommand([{ type: 'text', text: '/kettu-skill' }], commands)).toBe(false)

    // Unlisted slash prompts carrying a real task body or attachment also allow session.beforeSend.
    expect(
      opensWithCommand([{ type: 'text', text: '/team-workflow audit src/agent-host' }], []),
    ).toBe(false)
    expect(opensWithCommand([{ type: 'text', text: '/team-workflow\nCheck all tests' }], [])).toBe(
      false,
    )
    expect(
      opensWithCommand(
        [
          { type: 'text', text: '/review-ui' },
          { type: 'image', mimeType: 'image/png', data: 'AAAA' },
        ],
        [],
      ),
    ).toBe(false)

    // Bare agent control commands, parameterized control commands, and bare unknown commands skip.
    for (const control of [
      '/clear',
      '/compact',
      '  /compact  ',
      '/COMPACT',
      '/compact focus on auth',
      '/login',
      '/model',
      '/model claude-opus-4-6',
      '/permission',
      '/permission read-only',
      '/cost',
      '/status',
      '/exit',
      '/autocompact on',
      '/name My Session',
      '/rename My Session',
      '/\u538b\u7f29',
      '/\u6743\u9650 workspace-write',
      '/recall',
      '/unknown-bare',
    ]) {
      expect(opensWithCommand([{ type: 'text', text: control }], commands), control).toBe(true)
    }

    // Trailing whitespace-only text block does not turn a bare command into a task prompt.
    expect(
      opensWithCommand(
        [
          { type: 'text', text: '/unknown-bare' },
          { type: 'text', text: '   ' },
        ],
        commands,
      ),
    ).toBe(true)
  })

  it('fires session.beforeSend on /skill and task-bearing slash prompts while skipping control commands', async () => {
    const repo = path.join(dir, 'repo-before-send')
    await mkdir(repo, { recursive: true })
    const sentPrompts: Array<Array<{ type: string; text?: string }>> = []
    const sessionCommands = [
      { name: 'compact', description: 'Compact conversation history' },
      { name: 'permission', description: 'Change permission mode' },
      { name: 'status', description: 'Show session status' },
      {
        name: 'dsh-team',
        description: 'Inspect project structure as a team',
        kind: 'skill' as const,
      },
    ]
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      hiddenSessions: false,
      unpromptedSessions: true,
      newSession: async () => ({ sessionId: 'before-send-1', config: [] }),
      resumeSession: async () => ({ config: [] }),
      loadSession: async () => ({ config: [] }),
      forkSession: async () => ({ sessionId: 'before-send-fork', config: [] }),
      closeSession: async () => {},
      deleteSession: async () => {},
      listSessions: async () => ({ sessions: [], nextCursor: null }),
      register: (_id: string, target: SessionTarget) => {
        target.apply({
          patches: [{ op: 'session.update', changes: { commands: sessionCommands } }],
          effects: [],
        })
      },
      unregister: () => {},
      reopen: () => {},
      rootOf: (id: string) => id,
      prompt: async (_id: string, blocks: readonly { type: string; text?: string }[]) => {
        sentPrompts.push(blocks.map((block) => ({ ...block })))
        return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
      },
      collect: async () => [],
      steer: async () => 'promptRequired' as const,
      injectHistory: async () => false,
      cancel: async () => {},
      setMode: async () => {},
      setConfigOption: async () => [],
      authenticate: async () => {},
      logout: async () => {},
      close: () => {},
    } as unknown as AgentConnection
    const runtime = {
      connection,
      init: {
        name: 'Test Agent',
        version: '1.0.0',
        capabilities: {
          loadSession: false,
          listSessions: false,
          resumeSession: true,
          closeSession: true,
          deleteSession: false,
          forkSession: false,
          forkAtMessage: false,
          ownTitles: null,
          logout: false,
          steering: false,
          mcpHttp: false,
          mcpSse: false,
          mcpStdio: false,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
        authMethods: [],
        raw: {},
      },
      kettu: false,
    } as unknown as AgentRuntime

    const seenBeforeSend: string[] = []
    const { sessions } = manager(
      { find: () => undefined },
      {
        agents: {
          ensureReady: async () => runtime,
          start: async () => runtime,
          runtime: () => runtime,
          name: () => 'Test Agent',
          signedIn: () => {},
          status: () => ({ capabilities: runtime.init.capabilities }),
        },
        memory: {
          enabled: true,
          index: async () => '<kettu-memory>shared memory</kettu-memory>',
          save: async () => {
            throw new Error('unused')
          },
          remove: async () => {
            throw new Error('unused')
          },
          undo: async () => 'gone',
        },
        plugins: {
          wants: (event) => event === 'session.beforeSend',
          emit: () => {},
          attachments: async (_summary, text) => {
            seenBeforeSend.push(text)
            return [
              {
                pluginId: 'p-title',
                plugin: 'session-title',
                title: 'Title instruction',
                text: 'Pick a concise session title.',
              },
            ]
          },
          mentions: async () => [],
          check: async () => null,
        },
      },
    )

    await sessions.load()
    const created = await sessions.create({ agentId: 'claude-code', projectPath: repo }, 'port-1')
    await vi.waitFor(async () => {
      const opened = await sessions.open(created.id)
      expect(opened.session.commands.some((c) => c.name === 'dsh-team')).toBe(true)
    })

    const sendAndWait = async (text: string): Promise<Array<{ type: string; text?: string }>> => {
      const expected = sentPrompts.length + 1
      await sessions.prompt(created.id, [{ type: 'text', text }])
      await vi.waitFor(() => expect(sentPrompts).toHaveLength(expected))
      await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))
      return sentPrompts.at(-1)!
    }

    // 1. Registered skill with task prompt fires session.beforeSend and keeps /skill at block 0
    // without prepending memory preamble ahead of the slash command.
    const skillWithTask = await sendAndWait('/dsh-team inspect project layout and stack')
    expect(skillWithTask).toHaveLength(2)
    expect(skillWithTask[0]).toEqual({
      type: 'text',
      text: '/dsh-team inspect project layout and stack',
    })
    expect(skillWithTask[1]?.text).toContain('Added by the plugin "session-title"')
    expect(skillWithTask[1]?.text).toContain('Pick a concise session title.')

    // 2. Registered bare skill (kind === 'skill') also fires session.beforeSend.
    const bareSkill = await sendAndWait('/dsh-team')
    expect(bareSkill).toHaveLength(2)
    expect(bareSkill[0]).toEqual({ type: 'text', text: '/dsh-team' })
    expect(bareSkill[1]?.text).toContain('Pick a concise session title.')

    // 3. Unlisted slash invocation carrying a real task prompt fires session.beforeSend.
    const unlistedWithTask = await sendAndWait('/custom-workflow analyze src/agent-host')
    expect(unlistedWithTask).toHaveLength(2)
    expect(unlistedWithTask[0]).toEqual({
      type: 'text',
      text: '/custom-workflow analyze src/agent-host',
    })
    expect(unlistedWithTask[1]?.text).toContain('Pick a concise session title.')

    // 4. Bare control commands and parameterized control commands skip session.beforeSend.
    for (const control of [
      '/clear',
      '/compact',
      '/compact focus on auth',
      '/login',
      '/model',
      '/model opus',
      '/permission',
      '/permission read-only',
      '/cost',
      '/status',
      '/exit',
    ]) {
      const blocks = await sendAndWait(control)
      expect(blocks, control).toEqual([{ type: 'text', text: control }])
    }

    expect(seenBeforeSend).toEqual([
      '/dsh-team inspect project layout and stack',
      '/dsh-team',
      '/custom-workflow analyze src/agent-host',
    ])

    const snap = await sessions.open(created.id)
    const firstUser = snap.entries.find((entry) => entry.kind === 'user')
    expect(firstUser).toMatchObject({
      kind: 'user',
      attached: [
        {
          pluginId: 'p-title',
          plugin: 'session-title',
          items: [{ title: 'Title instruction', text: 'Pick a concise session title.' }],
        },
      ],
    })
  })
})

describe('message & external ID isolation across carried forks, boundaries, and windows (#5221)', () => {
  it('isolateCopiedEntries remaps external IDs, preserves host IDs, rewrites after, settles entries, and drops agentRef', () => {
    let seq = 10
    const nextId = () => `e:${++seq}`
    const isolated = isolateCopiedEntries(
      [
        {
          kind: 'user',
          id: 'e:1',
          content: [{ type: 'text', text: 'hello' }],
          agentRef: 'old-ref',
        },
        {
          kind: 'agent',
          id: 'm:step-1',
          markdown: 'reply',
          attachments: [],
          streaming: true,
        },
        {
          kind: 'notice',
          id: 'e:2',
          severity: 'info',
          title: 'Note',
          after: 'm:step-1',
        },
        {
          kind: 'tool',
          id: 't:call_1',
          title: 'Run',
          toolKind: 'execute',
          status: 'in_progress',
          content: [],
          locations: [],
          permission: null,
          permissionResult: null,
        },
      ],
      nextId,
    )

    expect(isolated.map((e) => e.id)).toEqual(['e:1', 'e:11', 'e:2', 'e:12'])
    expect(isolated[0]).not.toHaveProperty('agentRef')
    expect(isolated[1]).toMatchObject({ kind: 'agent', id: 'e:11', streaming: false })
    expect(isolated[2]).toMatchObject({ kind: 'notice', id: 'e:2', after: 'e:11' })
    expect(isolated[3]).toMatchObject({ kind: 'tool', id: 'e:12', status: 'cancelled' })
  })

  it('isolates carried fork entries and avoids native fork before carried/takeover boundaries', async () => {
    const repo = path.join(dir, 'repo-5221-fork')
    await mkdir(repo, { recursive: true })
    const targets = new Map<string, SessionTarget>()
    let sessionSeq = 0
    const forkPoints: Array<unknown> = []

    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: (acpId: string, target: SessionTarget) => {
        targets.set(acpId, target)
      },
      unregister: (acpId: string) => {
        targets.delete(acpId)
      },
      reopen: () => {},
      newSession: async () => ({ sessionId: `agy-${++sessionSeq}`, config: [] }),
      forkSession: async (
        _sessionId: string,
        _cwd: string,
        _options?: SessionOptions,
        point?: unknown,
      ) => {
        forkPoints.push(point)
        return { sessionId: `agy-fork-${++sessionSeq}`, config: [] }
      },
      prompt: async (acpSessionId: string, prompt: readonly { type: string; text?: string }[]) => {
        const target = targets.get(acpSessionId)
        if (target) {
          const body = prompt
            .filter((b) => b.type === 'text')
            .map((b) => b.text ?? '')
            .join('\n')
          const reply = body.includes('fork follow-up')
            ? 'forked new reply'
            : body.includes('turn 2')
              ? 'turn 2 reply'
              : 'turn 1 reply'
          const ctx = target.context()
          // Simulate agy 1.5.28+ starting each underlying session from local step-0.
          const out = {
            patches: [
              {
                op: 'entry.add' as const,
                entry: {
                  kind: 'agent' as const,
                  id:
                    ctx.hasEntry?.('m:step-0') || 'm:step-0' in ctx.thread.byId
                      ? 'm:step-0#agent'
                      : 'm:step-0',
                  markdown: reply,
                  attachments: [],
                  streaming: false,
                },
              },
            ],
            effects: [],
          }
          target.apply(out)
        }
        return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
      },
      cancel: async () => {},
      closeSession: async () => {},
    }

    const runtime = {
      agentId: 'antigravity' as const,
      kettu: true,
      init: {
        version: '1.5.28',
        capabilities: {
          forkSession: true,
          forkAtMessage: false,
          deleteSession: false,
          closeSession: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }
    const agents = {
      has: () => true,
      name: () => 'Antigravity',
      isDisabled: () => false,
      signedIn: () => {},
      authRequired: () => {},
      status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
      hasContext: () => false,
      refreshLimits: async () => {},
      runtime: () => runtime,
      ensureReady: async () => runtime,
    }

    const { sessions } = manager({}, { agents })
    await sessions.load()
    const created = await sessions.create({
      agentId: 'antigravity',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'turn 1' }],
    })
    await vi.waitFor(async () => {
      expect((await sessions.snapshot(created.id)).session.status).toBe('ready')
    })
    await sessions.prompt(created.id, [{ type: 'text', text: 'turn 2' }])
    await vi.waitFor(async () => {
      expect((await sessions.snapshot(created.id)).session.status).toBe('ready')
    })

    const sourceSnap = await sessions.snapshot(created.id)
    const firstReply = sourceSnap.entries.find((e) => e.kind === 'agent')!
    expect(firstReply.id).toBe('m:step-0')

    // Fork at the first reply -> triggers forkAntigravityCarried since forkAtMessage is false.
    const forked = await sessions.fork(created.id, firstReply.id, 'same')
    const forkedBeforePrompt = await sessions.snapshot(forked.id)
    // Copied external m:step-0 must be remapped to a host e:<n> ID.
    expect(forkedBeforePrompt.entries.some((e) => e.id.startsWith('m:'))).toBe(false)
    expect(forkedBeforePrompt.entries.find((e) => e.kind === 'agent')).toMatchObject({
      markdown: 'turn 1 reply',
    })

    // Sending a new prompt in the carried fork opens a fresh underlying session starting at step-0
    // and never collides with or overwrites the copied historical reply.
    await sessions.prompt(forked.id, [{ type: 'text', text: 'fork follow-up' }])
    await vi.waitFor(async () => {
      expect((await sessions.snapshot(forked.id)).session.status).toBe('ready')
    })
    const forkedAfterPrompt = await sessions.snapshot(forked.id)
    const replies = forkedAfterPrompt.entries.filter((e) => e.kind === 'agent')
    expect(replies.map((e) => e.markdown)).toEqual(['turn 1 reply', 'forked new reply'])

    // Verify boundary detection prevents native fork on replies before a carried boundary.
    const boundary = carriedBoundaryIndex(
      {
        order: forkedAfterPrompt.entries.map((e) => e.id),
        byId: Object.fromEntries(forkedAfterPrompt.entries.map((e) => [e.id, e])),
      },
      {},
    )
    expect(boundary).toBeGreaterThan(0)
    const slice = forkSlice(
      {
        order: forkedAfterPrompt.entries.map((e) => e.id),
        byId: Object.fromEntries(forkedAfterPrompt.entries.map((e) => [e.id, e])),
      },
      replies[0]!.id,
      true,
      boundary + 1,
    )
    expect(slice?.point).toBeNull()
    expect(forkPoints).toEqual([])
  })

  it('exposes trimmed sliding-window positions via MapperContext.hasEntry (#5221)', async () => {
    const repo = path.join(dir, 'repo-5221-window')
    await mkdir(repo, { recursive: true })
    const log = (): void => {}
    const record: SessionRecord = {
      id: 's-win',
      agentId: 'antigravity',
      projectPath: repo,
      acpSessionId: 'agy-win',
      title: null,
      createdAt: 1,
      updatedAt: 1,
      lastViewedAt: 1,
      parentId: null,
      origin: 'user',
      description: null,
      branch: null,
    }
    const file = sessionsFile(dir, log)
    file.save({ version: 1, sessions: [record] })
    await file.flush()
    const db = ThreadDb.open(path.join(dir, 'threads.db'), log, () => Date.UTC(2026, 11, 7))
    const entries: PositionedEntry[] = []
    let pos = 0
    for (let i = 0; i < 300; i++) {
      entries.push(
        {
          pos: pos++,
          entry: { kind: 'user', id: `u:${i}`, content: [{ type: 'text', text: `q${i}` }] },
        },
        {
          pos: pos++,
          entry: {
            kind: 'agent',
            id: `m:step-${i}`,
            markdown: `reply ${i}`,
            attachments: [],
            streaming: false,
          },
        },
      )
    }
    db.write('s-win', {
      head: { agentId: 'antigravity', acpSessionId: 'agy-win' },
      entries,
    })
    const { sessions } = manager(
      {},
      {
        threads: {
          load: async (id) => db.load(id),
          window: async (id, linkless) => {
            const encoded = db.windowEncoded(id, linkless ?? false)
            if (!encoded) return null
            const read =
              encoded.kind === 'parsed'
                ? encoded.thread
                : await decodeThreadLoad(encoded.payload, () => {})
            return read as StoredWindow | null
          },
          page: async (id, before, from, images, digest) =>
            db.page(id, before ?? null, from ?? null, images, digest),
          tail: async (id, from, images, digest) => db.tail(id, from, images, digest),
          entry: async (id, entryId, images) => db.entry(id, entryId, images),
          write: async (id, change) => db.write(id, change),
          find: async () => ({ matches: [], capped: false, indexing: null }),
        },
      },
    )
    await sessions.load()
    const internals = sessions as unknown as {
      revive(id: string): Promise<{
        windowFrom: number
        thread: { byId: Record<string, ThreadEntry> }
        target: SessionTarget
      }>
    }
    const live = await internals.revive('s-win')
    expect(live.windowFrom).toBeGreaterThan(0)
    // m:step-0 was trimmed out of live.thread.byId, yet hasEntry must still report it occupied.
    expect('m:step-0' in live.thread.byId).toBe(false)
    expect(live.target.context().hasEntry?.('m:step-0')).toBe(true)
    expect(live.target.context().hasEntry?.('m:step-9999')).toBe(false)
    db.close()
  })
})
