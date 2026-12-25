// Tests for copying Bot work sessions in a Bot workspace as scratch ("No project") sessions (#11805).

import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Platform } from '@shared/platform'
import type { ConfigOption, StopReason } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { AgentConnection, SessionSetup, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from './deps'
import { returnedFile, sessionsFile } from '../storage'

const PLATFORM = (process.platform === 'win32' ? 'win32' : process.platform) as Platform

function defaultConfig(): ConfigOption[] {
  return [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'default',
      choices: [{ value: 'default', name: 'Default' }],
    },
  ]
}

let userDataDir = ''
let botWorkspace = ''
let projectDir = ''
const managers: SessionManager[] = []

beforeEach(async () => {
  userDataDir = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-bot-copy-scratch-')))
  botWorkspace = path.join(userDataDir, 'bots', 'bot-1', 'workspace')
  projectDir = path.join(userDataDir, 'projects', 'real-project')
  await mkdir(botWorkspace, { recursive: true })
  await mkdir(projectDir, { recursive: true })
})

afterEach(async () => {
  const created = managers.splice(0)
  for (const mgr of created) mgr.shutdown()
  await Promise.all(created.map((mgr) => mgr.flush()))
  await rm(userDataDir, { recursive: true, force: true })
})

async function createHarness(options: {
  forkSession?: boolean
  registeredProjects?: { path: string; name: string }[]
}) {
  let seq = 0
  const targets = new Map<string, SessionTarget>()
  const forkCwds: string[] = []
  const addedProjects: string[] = []
  const registered = [
    ...(options.registeredProjects ?? [{ path: projectDir, name: 'real-project' }]),
  ]

  const connection = {
    isClosed: false,
    register(sessionId: string, target: SessionTarget) {
      targets.set(sessionId, target)
    },
    unregister(sessionId: string, target?: SessionTarget) {
      if (target && targets.get(sessionId) !== target) return
      targets.delete(sessionId)
    },
    reopen() {},
    rootOf: (id: string) => id,
    async newSession() {
      seq += 1
      return { sessionId: `acp-${seq}`, config: defaultConfig() }
    },
    async resumeSession(): Promise<SessionSetup> {
      return { config: defaultConfig() }
    },
    async forkSession(_sessionId: string, cwd: string) {
      seq += 1
      forkCwds.push(cwd)
      return { sessionId: `acp-fork-${seq}`, config: defaultConfig() }
    },
    async prompt(sessionId: string): Promise<{ stopReason: StopReason }> {
      const target = targets.get(sessionId)
      target?.apply({
        patches: [
          {
            op: 'entry.add',
            entry: {
              kind: 'agent',
              id: target.context().nextId(),
              markdown: 'Bot work reply.',
              attachments: [],
              streaming: false,
            },
          },
        ],
        effects: [],
      })
      return { stopReason: 'end_turn' }
    },
    async steer() {
      return 'promptRequired' as const
    },
    async cancel() {},
    async setConfigOption() {
      return defaultConfig()
    },
  } as unknown as AgentConnection

  const capabilities = {
    steering: false,
    stepSteering: false,
    listSessions: false,
    loadSession: false,
    resumeSession: true,
    forkSession: options.forkSession ?? false,
  }
  const runtime = {
    agentId: 'claude-code' as const,
    kettu: false,
    init: { capabilities },
    connection,
  }
  const agents = {
    has: () => true,
    isDisabled: () => false,
    assertEnabled: () => {},
    name: () => 'Claude Code',
    runningConfig: () => null,
    sessionsChanged: () => {},
    restoreConfig: (_agentId: string, config: unknown[]) => config,
    status: () => ({ id: 'claude-code', name: 'Claude Code', capabilities, limits: [] }),
    whileOpening: (_agentId: string, start: Promise<unknown>) => start,
    runtime: () => runtime,
    ensureReady: async () => runtime,
    signedIn: () => {},
    authRequired: () => {},
    offersFullAccess: () => true,
    hasContext: () => false,
    refreshLimits: async () => {},
  } as unknown as AgentManager

  const scratch = new ScratchFolders(path.join(userDataDir, 'scratch'), PLATFORM)
  await scratch.ready()

  const projects = {
    list: () => registered,
    find: (folder: string) => registered.find((p) => p.path === folder),
    findPrimary: (folder: string) => registered.find((p) => p.path === folder),
    resolveDirectory: async (folder: string) => folder,
    add: async (folder: string) => {
      addedProjects.push(folder)
      registered.push({ path: folder, name: path.basename(folder) })
    },
  } as unknown as Projects

  const events = new Proxy(
    {},
    {
      get() {
        return () => {}
      },
    },
  ) as unknown as SessionEvents

  const sessions = new SessionManager({
    platform: PLATFORM,
    userDataPath: userDataDir,
    agents,
    projects,
    scratch,
    file: sessionsFile(userDataDir, () => {}),
    returned: returnedFile(userDataDir, () => {}),
    portOpen: () => false,
    threads: null,
    reportsDir: path.join(userDataDir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events,
    settings: () =>
      ({
        startModes: {},
        startedSessions: { working: null, reports: null, unarchived: null },
      }) as never,
  })
  managers.push(sessions)

  return { sessions, scratch, forkCwds, addedProjects }
}

describe('copyBotWorkSession in a Bot workspace (#11805)', () => {
  it('marks copied session as scratch while keeping the Bot workspace folder in both native fork and carried paths', async () => {
    for (const forkSession of [true, false]) {
      const h = await createHarness({ forkSession })
      await h.sessions.load()

      const { sessionId: workId } = await h.sessions.createBotWorkSession({
        projectPath: botWorkspace,
        registerProject: false,
        agentId: 'claude-code',
        model: null,
        prompt: 'Check Bot notes',
        title: 'Bot notes',
        level: 'full',
        worktree: false,
        bot: {
          botId: 'bot-1',
          role: 'work',
          botName: 'Ops',
          botHandle: 'ops',
          sourceKind: 'main',
        },
      })
      await vi.waitFor(() => expect(h.sessions.summary(workId).status).toBe('ready'))

      const copied = await h.sessions.copyBotWorkSession(workId)
      expect(copied.origin).toBe('user')
      expect(copied.scratch).toBe(true)
      expect(copied.projectPath).toBe(botWorkspace)
      if (forkSession) {
        expect(h.forkCwds).toEqual([botWorkspace])
      }
      expect(h.scratch.contains(botWorkspace)).toBe(false)
      expect(h.addedProjects).toEqual([])
    }
  })

  it('keeps copied session in the registered project (not scratch) when bot_work ran in a real project', async () => {
    for (const forkSession of [true, false]) {
      const h = await createHarness({ forkSession })
      await h.sessions.load()

      const { sessionId: workId } = await h.sessions.createBotWorkSession({
        projectPath: projectDir,
        agentId: 'claude-code',
        model: null,
        prompt: 'Audit repo',
        title: 'Repo audit',
        level: 'full',
        worktree: false,
        bot: {
          botId: 'bot-1',
          role: 'work',
          botName: 'Ops',
          botHandle: 'ops',
          sourceKind: 'main',
        },
      })
      await vi.waitFor(() => expect(h.sessions.summary(workId).status).toBe('ready'))

      const copied = await h.sessions.copyBotWorkSession(workId)
      expect(copied.origin).toBe('user')
      expect(copied.scratch).toBe(false)
      expect(copied.projectPath).toBe(projectDir)
    }
  })

  it('never removes or clears the Bot workspace on archive, unarchive, reload, or delete, and never registers it as a project', async () => {
    const markerFile = path.join(botWorkspace, 'keep-me.txt')
    await writeFile(markerFile, 'bot workspace data')

    const h1 = await createHarness({ forkSession: true })
    await h1.sessions.load()
    const { sessionId: workId } = await h1.sessions.createBotWorkSession({
      projectPath: botWorkspace,
      registerProject: false,
      agentId: 'claude-code',
      model: null,
      prompt: 'Inspect workspace',
      title: 'Workspace task',
      level: 'full',
      worktree: false,
      bot: {
        botId: 'bot-1',
        role: 'work',
        botName: 'Ops',
        botHandle: 'ops',
        sourceKind: 'main',
      },
    })
    await vi.waitFor(() => expect(h1.sessions.summary(workId).status).toBe('ready'))

    const copied = await h1.sessions.copyBotWorkSession(workId)
    expect(copied.scratch).toBe(true)
    expect(copied.projectPath).toBe(botWorkspace)
    await h1.sessions.flush()

    // Reload from disk: scratch.contains(botWorkspace) must stay false so Bot workspace is never
    // treated as a Kettu-managed scratch folder.
    h1.sessions.shutdown()
    await h1.sessions.flush()
    const h2 = await createHarness({ forkSession: true })
    await h2.sessions.load()
    expect(h2.sessions.summary(copied.id).scratch).toBe(true)
    expect(h2.scratch.contains(botWorkspace)).toBe(false)

    // Archive and unarchive: Bot workspace stays intact and is never registered as a project.
    await h2.sessions.archive(copied.id, true)
    expect(h2.sessions.summary(copied.id).archivedAt).not.toBeNull()
    expect(await readFile(markerFile, 'utf8')).toBe('bot workspace data')

    await h2.sessions.unarchive(copied.id)
    expect(h2.sessions.summary(copied.id).archivedAt).toBeNull()
    expect(h2.sessions.summary(copied.id).scratch).toBe(true)
    expect(h2.addedProjects).toEqual([])
    expect(await readFile(markerFile, 'utf8')).toBe('bot workspace data')

    // Delete the copied scratch session: Bot workspace and its files must remain intact.
    await h2.sessions.delete(copied.id)
    expect((await stat(botWorkspace)).isDirectory()).toBe(true)
    expect(await readFile(markerFile, 'utf8')).toBe('bot workspace data')
  })

  it('shows previously copied legacy user sessions in an unregistered Bot workspace under No project without affecting bot_work children', async () => {
    const sf = sessionsFile(userDataDir, () => {})
    sf.save({
      version: 1,
      sessions: [
        {
          id: 'legacy-copy',
          agentId: 'claude-code',
          acpSessionId: '',
          projectPath: botWorkspace,
          parentId: null,
          origin: 'user',
          title: 'Legacy copied session',
          description: null,
          createdAt: 1_000,
          updatedAt: 2_000,
          lastViewedAt: 2_000,
          branch: null,
          hasMessages: true,
        },
        {
          id: 'bot-work-parent',
          agentId: 'claude-code',
          acpSessionId: '',
          projectPath: botWorkspace,
          parentId: null,
          origin: 'bot_work',
          bot: { botId: 'bot-1', role: 'work', homeHostId: null },
          title: 'Bot work',
          description: null,
          createdAt: 1_000,
          updatedAt: 2_000,
          lastViewedAt: 2_000,
          branch: null,
          hasMessages: true,
        },
        {
          id: 'bot-work-child',
          agentId: 'claude-code',
          acpSessionId: '',
          projectPath: botWorkspace,
          parentId: 'bot-work-parent',
          startedBy: 'bot-work-parent',
          origin: 'user',
          title: 'Child of bot_work',
          description: null,
          createdAt: 1_500,
          updatedAt: 2_000,
          lastViewedAt: 2_000,
          branch: null,
          hasMessages: true,
        },
      ],
    })
    await sf.flush()

    const h = await createHarness({ forkSession: false })
    await h.sessions.load()

    expect(h.sessions.summary('legacy-copy').scratch).toBe(true)
    expect(h.sessions.summary('bot-work-parent').scratch).toBe(false)
    expect(h.sessions.summary('bot-work-child').scratch).toBe(false)

    // If the Bot workspace IS explicitly registered as a project, the legacy user session stays in that project.
    const hRegistered = await createHarness({
      forkSession: false,
      registeredProjects: [{ path: botWorkspace, name: 'Bot Workspace' }],
    })
    await hRegistered.sessions.load()
    expect(hRegistered.sessions.summary('legacy-copy').scratch).toBe(false)
  })
})
