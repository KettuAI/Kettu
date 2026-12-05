import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StopReason } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { AgentConnection } from '../connection'
import { Diagnostics } from '../diagnostics'
import { Projects } from '../projects'
import { SessionManager, type SessionEvents } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'
import type { ScratchFolders } from '../scratch'

function createFakeConnection() {
  let seq = 0
  const prompts: { acpSessionId: string; done: (r: { stopReason: StopReason }) => void }[] = []
  const config = [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'agent',
      choices: ['read-only', 'workspace-write', 'agent', 'agent-full-access'].map((value) => ({
        value,
        name: value,
      })),
    },
  ]
  const connection = {
    register() {},
    unregister() {},
    async newSession() {
      seq += 1
      return { sessionId: `acp-${seq}`, config }
    },
    async resumeSession(acpSessionId: string) {
      return { sessionId: acpSessionId, config }
    },
    prompt(acpSessionId: string) {
      return new Promise<{ stopReason: StopReason }>((resolve) => {
        prompts.push({ acpSessionId, done: resolve })
      })
    },
    async steer() {
      return 'promptRequired'
    },
    async cancel() {},
    async setConfigOption() {
      return []
    },
  } as unknown as AgentConnection
  return {
    connection,
    prompts,
    capabilities: { steering: false, listSessions: false, loadSession: false, resumeSession: true },
  }
}

let dir = ''
const managers: SessionManager[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-user-message-turn-'))
})

afterEach(async () => {
  for (const mgr of managers.splice(0)) mgr.shutdown()
  await rm(dir, { recursive: true, force: true })
})

function setup() {
  const fake = createFakeConnection()
  const runtime = {
    agentId: 'codex' as const,
    kettu: false,
    init: { capabilities: fake.capabilities },
    connection: fake.connection,
  }
  const agents = {
    has: () => true,
    isDisabled: () => false,
    assertEnabled: () => {},
    name: () => 'Codex',
    runningConfig: () => null,
    sessionsChanged: () => {},
    restoreConfig: (_agentId: string, config: unknown[]) => config,
    status: () => ({ capabilities: fake.capabilities, limits: [] }),
    whileOpening: (_agentId: string, start: Promise<unknown>) => start,
    runtime: () => runtime,
    ensureReady: async () => runtime,
    signedIn: () => {},
    offersFullAccess: () => true,
    hasContext: () => false,
    refreshLimits: async () => {},
  } as unknown as AgentManager
  const userPrompts: string[] = []
  const sessions = new SessionManager({
    platform: 'darwin',
    agents,
    projects: {
      list: () => [],
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: { contains: () => false } as unknown as ScratchFolders,
    file: sessionsFile(dir, () => {}),
    returned: returnedFile(dir, () => {}),
    portOpen: () => false,
    threads: null,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy({}, { get: () => () => {} }) as SessionEvents,
    settings: () =>
      ({
        startModes: {},
        startedSessions: { working: 10, daily: 100, reports: 20 },
      }) as never,
    onUserPrompt: (sessionId) => userPrompts.push(sessionId),
  })
  managers.push(sessions)
  return { sessions, fake, userPrompts }
}

describe('a new session first message', () => {
  it('counts as the user own message turn, like a later send', async () => {
    const { sessions, fake, userPrompts } = setup()
    await sessions.load()

    const created = await sessions.create({
      agentId: 'codex',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: 'Make me a Bot' }],
    })
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(1))

    expect(sessions.isUserMessageTurn(created.id)).toBe(true)
    expect(userPrompts).toEqual([created.id])
    fake.prompts[0]!.done({ stopReason: 'end_turn' })
  })

  it('counts as the user own message turn when it takes over a prepared session', async () => {
    const { sessions, fake, userPrompts } = setup()
    await sessions.load()

    const prepared = await sessions.prepare({ agentId: 'codex', projectPath: '/repo' }, 'win-1')
    const created = await sessions.create(
      {
        agentId: 'codex',
        projectPath: '/repo',
        preparedId: prepared.id,
        prompt: [{ type: 'text', text: 'Make me a Bot' }],
      },
      'win-1',
    )
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(1))

    expect(created.id).toBe(prepared.id)
    expect(sessions.isUserMessageTurn(created.id)).toBe(true)
    expect(userPrompts).toEqual([created.id])
    fake.prompts[0]!.done({ stopReason: 'end_turn' })
  })

  it('counts the first message the user types in a Bot main chat', async () => {
    const { sessions, fake, userPrompts } = setup()
    await sessions.load()

    const { sessionId } = await sessions.createBotMainSession({
      bot: {
        id: 'bot-1',
        agentId: 'codex',
        name: 'Dev',
        handle: 'dev',
        model: null,
        effort: null,
      } as never,
      workspaceDir: path.join(dir, 'bot-1'),
      workspaceScoped: true,
      title: 'Dev',
    })
    await sessions.prompt(sessionId, [{ type: 'text', text: 'Make me a Bot' }])
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(1))

    expect(sessions.isUserMessageTurn(sessionId)).toBe(true)
    expect(userPrompts).toEqual([sessionId])
    fake.prompts[0]!.done({ stopReason: 'end_turn' })
  })

  it('is no user turn when another session sends it', async () => {
    const { sessions, fake, userPrompts } = setup()
    await sessions.load()

    const caller = await sessions.create({ agentId: 'codex', projectPath: '/repo' })
    const created = await sessions.create({
      agentId: 'codex',
      projectPath: '/repo',
      prompt: [{ type: 'text', text: 'Make me a Bot' }],
      from: { sessionId: caller.id, title: 'Caller' },
    })
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(1))

    expect(sessions.isUserMessageTurn(created.id)).toBe(false)
    expect(userPrompts).toEqual([])
    fake.prompts[0]!.done({ stopReason: 'end_turn' })
  })

  it('is no user turn when a plugin starts the session', async () => {
    const { sessions, fake, userPrompts } = setup()
    await sessions.load()

    const id = await sessions.startFromPlugin('example', {
      agentId: 'codex',
      projectPath: '/repo',
      prompt: 'Make me a Bot',
    })
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(1))

    expect(sessions.isUserMessageTurn(id)).toBe(false)
    expect(userPrompts).toEqual([])
    fake.prompts[0]!.done({ stopReason: 'end_turn' })
  })
})
