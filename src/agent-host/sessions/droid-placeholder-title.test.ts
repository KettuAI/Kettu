import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentId, ConfigOption } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { AgentConnection, PromptResult, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { sendsFile } from '../sends'
import { SessionManager } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'
import type { SessionEvents } from './deps'
import { isIgnoredDroidTitle, isIgnoredUpstreamTitle } from './titles'

const tempDirs: string[] = []
const managers: SessionManager[] = []

afterEach(async () => {
  for (const mgr of managers.splice(0)) {
    mgr.shutdown()
    await mgr.flush()
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function createDroidHarness(options?: {
  listedTitle?: string | null
  sessionTitles?: boolean
}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-droid-title-'))
  tempDirs.push(dir)
  const repoDir = path.join(dir, 'repo')
  await mkdir(repoDir, { recursive: true })

  let seq = 0
  const targets = new Map<string, SessionTarget>()
  const makeConfig = (): ConfigOption[] => [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'default',
      choices: [{ value: 'default', name: 'Default' }],
    },
  ]

  const connection: Partial<AgentConnection> = {
    isClosed: false,
    newSession: async () => ({ sessionId: `droid-acp-${++seq}`, config: makeConfig() }),
    resumeSession: async () => ({ config: makeConfig() }),
    closeSession: async () => {},
    listSessions: async () => ({
      sessions: [
        {
          sessionId: 'droid-imported-1',
          title: options?.listedTitle ?? 'Start new chat',
          updatedAt: new Date(10_000).toISOString(),
          cwd: repoDir,
        },
      ],
      nextCursor: null,
    }),
    prompt: async () =>
      ({ stopReason: 'end_turn', tokens: null, models: [] }) satisfies PromptResult,
    cancel: async () => {},
    register: (acpId, target) => targets.set(acpId, target),
    unregister: (acpId) => targets.delete(acpId),
    reopen: () => {},
  }

  const runtime = {
    agentId: 'droid' as AgentId,
    init: {
      capabilities: {
        loadSession: false,
        resumeSession: true,
        closeSession: true,
        deleteSession: false,
        forkSession: false,
        listSessions: true,
        listAllSessions: false,
        prompt: { image: false },
      },
    },
    connection: connection as AgentConnection,
  }

  const agents = {
    has: (id: AgentId) => id === 'droid' || id === 'droid~work',
    name: () => 'Factory Droid',
    isDisabled: () => false,
    assertEnabled: () => {},
    offersFullAccess: () => false,
    runtime: (id: AgentId) => (id === 'droid' || id === 'droid~work' ? runtime : null),
    ensureReady: async () => runtime,
    whileOpening: (_id: AgentId, p: Promise<unknown>) => p,
    runningConfig: () => null,
    restoreConfig: (_id: AgentId, config: ConfigOption[]) => config,
    sessionsChanged: () => {},
    sessionActivityChanged: () => {},
    signedIn: () => {},
    authRequired: () => {},
    status: () => ({ state: 'ready', capabilities: runtime.init.capabilities, limits: [] }),
    statuses: () => [],
  } as unknown as AgentManager

  const projects = {
    resolveDirectory: async (p: string) => p,
    resolve: () => repoDir,
    add: async () => {},
    touch: async () => {},
    find: () => null,
    contains: () => true,
    has: () => true,
    list: () => [],
    isArchived: () => false,
  } as unknown as Projects

  const scratch = {
    has: () => false,
    contains: () => false,
    create: async () => dir,
    remove: async () => {},
    pathOf: () => path.join(dir, 'scratch'),
  } as unknown as ScratchFolders

  const events = new Proxy(
    {
      frontDevices: () => [],
      hostFront: () => false,
    },
    {
      get(target, prop) {
        if (prop in target) return target[prop as keyof typeof target]
        return () => {}
      },
    },
  ) as unknown as SessionEvents

  const sessions = new SessionManager({
    agents,
    projects,
    scratch,
    file: sessionsFile(dir, () => {}),
    returned: returnedFile(dir, () => {}),
    sends: sendsFile(dir, () => {}),
    portOpen: () => true,
    reportsDir: path.join(dir, 'reports'),
    git: () => null,
    threads: null,
    diagnostics: new Diagnostics(),
    events,
    platform: 'darwin',
    settings: () =>
      ({
        startModes: {},
        sessionTitles: options?.sessionTitles ?? false,
        promptSuggestions: false,
        startedSessions: { working: null, reports: null, unarchived: null },
      }) as never,
  })
  managers.push(sessions)
  await sessions.load()
  return { dir, repoDir, sessions, targets }
}

describe('Factory Droid "Start new chat" placeholder title filtering (#12896)', () => {
  it('detects trimmed Droid placeholder titles while respecting byUser and other harnesses', () => {
    expect(isIgnoredDroidTitle('droid', 'Start new chat')).toBe(true)
    expect(isIgnoredDroidTitle('droid~work', '  Start new chat \n ')).toBe(true)
    expect(isIgnoredDroidTitle('droid', 'Start new chat', { byUser: true })).toBe(false)
    expect(isIgnoredDroidTitle('droid', 'Real Droid title')).toBe(false)
    expect(isIgnoredDroidTitle('claude-code', 'Start new chat')).toBe(false)

    expect(isIgnoredUpstreamTitle('droid', ' Start new chat ')).toBe(true)
    expect(isIgnoredUpstreamTitle('droid', 'Start new chat', { byUser: true })).toBe(false)
    expect(isIgnoredUpstreamTitle('codex', '/root')).toBe(true)
  })

  it('ignores placeholder title before, after, and across repeated pushes while preserving auto-titling and explicit user renames', async () => {
    const h = await createDroidHarness()
    const created = await h.sessions.create({
      agentId: 'droid',
      projectPath: h.repoDir,
      prompt: [{ type: 'text', text: 'Investigate payment timeout' }],
    })
    const opened = await h.sessions.open(created.id)
    const target = h.targets.get(opened.session.acpSessionId!)!

    const internal = h.sessions as unknown as {
      live: Map<
        string,
        {
          record: { titleSource?: string; title: string | null }
          titlePrompt: unknown
          thread: { session: { title: string | null } }
        }
      >
      titles: { applyWrittenTitle(live: unknown, title: string, startSeq: number): void }
    }
    const live = internal.live.get(created.id)!
    live.titlePrompt = [{ type: 'text', text: 'Investigate payment timeout' }]

    // 1. Placeholder arrives BEFORE Kettu auto-titling (including surrounding whitespace and repeats).
    for (const raw of ['Start new chat', '  Start new chat  ', 'Start new chat']) {
      target.apply({
        patches: [{ op: 'session.update', changes: { title: raw, updatedAt: Date.now() } }],
        effects: [{ kind: 'title', title: raw }],
      })
    }
    expect(live.thread.session.title).toBe('Investigate payment timeout')
    expect(live.record.titleSource).toBeUndefined()
    expect(live.titlePrompt).not.toBeNull()

    // 2. Kettu's auto-generated title still applies because titleSource stayed unset.
    internal.titles.applyWrittenTitle(live, '排查支付超时问题', 0)
    expect(h.sessions.summary(created.id).title).toBe('排查支付超时问题')
    expect(live.record.titleSource).toBe('written')

    // 3. Placeholder arriving AFTER auto-titling does not overwrite the generated title.
    target.apply({
      patches: [{ op: 'session.update', changes: { title: 'Start new chat' } }],
      effects: [{ kind: 'title', title: 'Start new chat' }],
    })
    expect(h.sessions.summary(created.id).title).toBe('排查支付超时问题')

    // 4. Explicit user rename to the exact same text "Start new chat" is NOT blocked.
    h.sessions.rename(created.id, 'Start new chat')
    expect(h.sessions.summary(created.id).title).toBe('Start new chat')
  })

  it('applies real upstream Droid titles and upstream byUser titles normally', async () => {
    const h = await createDroidHarness()
    const created = await h.sessions.create({
      agentId: 'droid',
      projectPath: h.repoDir,
      prompt: [{ type: 'text', text: 'Check build script' }],
    })
    const opened = await h.sessions.open(created.id)
    const target = h.targets.get(opened.session.acpSessionId!)!

    // Upstream byUser: true allows even "Start new chat".
    target.apply({
      patches: [{ op: 'session.update', changes: { title: 'Start new chat' } }],
      effects: [{ kind: 'title', title: 'Start new chat', byUser: true }],
    })
    expect(h.sessions.summary(created.id).title).toBe('Start new chat')

    // Real upstream title applies cleanly on a fresh session.
    const second = await h.sessions.create({
      agentId: 'droid',
      projectPath: h.repoDir,
      prompt: [{ type: 'text', text: 'Optimize SQL query' }],
    })
    const secondOpened = await h.sessions.open(second.id)
    const secondTarget = h.targets.get(secondOpened.session.acpSessionId!)!
    secondTarget.apply({
      patches: [{ op: 'session.update', changes: { title: 'SQL query optimization' } }],
      effects: [{ kind: 'title', title: 'SQL query optimization' }],
    })
    expect(h.sessions.summary(second.id).title).toBe('SQL query optimization')
  })

  it('strips "Start new chat" across Droid import listing and import paths', async () => {
    const h = await createDroidHarness({ listedTitle: '  Start new chat  ' })
    const listed = await h.sessions.listImportable('droid', h.repoDir, null)
    expect(listed.sessions).toHaveLength(1)
    expect(listed.sessions[0]?.title).toBeNull()

    const imported = await h.sessions.importSession({
      agentId: 'droid',
      projectPath: h.repoDir,
      acpSessionId: 'droid-imported-1',
    })
    expect(imported.title).toBeNull()
  })
})
