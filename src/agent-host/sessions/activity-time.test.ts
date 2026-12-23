// The time an imported session keeps as its history comes in: the real session manager against a
// scripted connection.

import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentId, ConfigOption, Patch, ThreadEntry } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { AgentConnection, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { DISK_DISCOVERY_HARNESSES } from '../session-import/config-dirs'
import type { MapperEffect } from '../session-updates'
import { SessionManager } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'
import type { SessionEvents } from './deps'

const NATIVE = 'native-1'
const CHILD = 'child-1'
const LAST_MESSAGE = Date.parse('2026-12-01T10:00:00.000Z')

let dir = ''
const managers: SessionManager[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-import-times-'))
})

afterEach(async () => {
  for (const manager of managers.splice(0)) {
    manager.shutdown()
    await manager.flush()
  }
  await rm(dir, { recursive: true, force: true })
})

const adds = (...entries: ThreadEntry[]): Patch[] =>
  entries.map((entry) => ({ op: 'entry.add', entry }))
const history = (): Patch[] =>
  adds(
    { kind: 'user', id: 'u1', content: [{ type: 'text', text: 'Question' }] },
    { kind: 'agent', id: 'm1', markdown: 'Answer', attachments: [], streaming: false },
  )

/** What every mapper makes of a title and of the context's size that come without a time. */
const news = (title: string, used: number): { patches: Patch[]; effects: MapperEffect[] } => {
  const now = Date.now()
  return {
    patches: [
      { op: 'session.update', changes: { title, updatedAt: now } },
      {
        op: 'session.update',
        changes: {
          usage: {
            used,
            size: 200_000,
            cost: null,
            tokens: null,
            cache: { lastRequestAt: now, ttl: null },
          },
        },
      },
    ],
    effects: [{ kind: 'title', title }, { kind: 'request' }],
  }
}

async function setup(agentId: AgentId) {
  const targets = new Map<string, SessionTarget>()
  const script = { load: () => {} }
  const connection = {
    isClosed: false,
    closed: new Promise<void>(() => {}),
    close: () => {},
    reopen: () => {},
    register: (id: string, target: SessionTarget) => void targets.set(id, target),
    unregister: (id: string) => void targets.delete(id),
    loadSession: async () => {
      script.load()
      return { config: [] }
    },
    closeSession: async () => {},
    listSessions: async () => ({
      sessions: [
        {
          sessionId: NATIVE,
          cwd: dir,
          title: 'Old work',
          updatedAt: new Date(LAST_MESSAGE).toISOString(),
        },
      ],
      nextCursor: null,
    }),
    cancel: async () => {},
    collect: async () => [],
    prompt: async () => ({ stopReason: 'end_turn', tokens: null, models: [] }),
  } as unknown as AgentConnection
  const capabilities = {
    loadSession: true,
    resumeSession: false,
    closeSession: true,
    listSessions: true,
    ownTitles: null,
    prompt: { image: false, audio: false, embeddedContext: false },
  }
  const runtime = { agentId, connection, init: { capabilities } }
  const agents = {
    has: () => true,
    isDisabled: () => false,
    assertEnabled: () => {},
    name: () => 'Agent',
    status: () => ({ id: agentId, state: 'ready', capabilities, limits: [] }),
    runtime: () => runtime,
    ensureReady: async () => runtime,
    runningConfig: () => null,
    environmentConfig: () => dir,
    signedIn: () => {},
    authRequired: () => {},
    sessionsChanged: () => {},
    whileOpening: <T>(_id: AgentId, opening: Promise<T>) => opening,
    restoreConfig: (_id: AgentId, config: ConfigOption[]) => config,
    hasContext: () => false,
    refreshLimits: async () => {},
    onExit: () => () => {},
    onSignedIn: () => () => {},
    onAccountChanged: () => () => {},
  } as unknown as AgentManager
  const attention = vi.fn()
  const events = new Proxy({ attention } as Record<string, unknown>, {
    get: (of, key) => of[key as string] ?? (() => {}),
  }) as unknown as SessionEvents
  const sessions = new SessionManager({
    file: sessionsFile(dir, () => {}),
    returned: returnedFile(dir, () => {}),
    threads: null,
    agents,
    projects: {
      list: () => [],
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: {
      contains: () => false,
      create: async () => dir,
      removeIfEmpty: async () => {},
    } as unknown as ScratchFolders,
    diagnostics: new Diagnostics(),
    git: () => null,
    events,
    platform: 'darwin',
    reportsDir: path.join(dir, 'reports'),
    settings: () =>
      ({
        startModes: {},
        sessionTitles: false,
        promptSuggestions: false,
        startedSessions: { working: 5, reports: 10, unarchived: null },
      }) as ReturnType<ConstructorParameters<typeof SessionManager>[0]['settings']>,
    portOpen: () => true,
  } as ConstructorParameters<typeof SessionManager>[0])
  managers.push(sessions)
  await sessions.load()
  // Without a list read first, as when a session is imported by its id.
  await sessions.listImportable(agentId, dir, null)
  const { id } = await sessions.importSession({ agentId, projectPath: dir, acpSessionId: NATIVE })
  const apply = (to: string, patches: Patch[], effects: MapperEffect[] = []): void =>
    targets.get(to)!.apply({ patches, effects })
  return { sessions, id, script, apply, attention }
}

describe('the first load of an imported session', () => {
  it.each(DISK_DISCOVERY_HARNESSES)('is no activity for %s', async (agentId) => {
    const h = await setup(agentId)
    const imported = h.sessions.summary(h.id)
    expect(imported).toMatchObject({ updatedAt: LAST_MESSAGE, cache: null })
    h.script.load = () => {
      const { patches, effects } = news('During', 1_000)
      h.apply(NATIVE, [...history(), ...patches], effects)
    }
    await h.sessions.open(h.id)
    const { patches, effects } = news('After', 2_000)
    h.apply(NATIVE, patches, effects)

    expect(h.sessions.summary(h.id)).toMatchObject({
      title: 'After',
      updatedAt: LAST_MESSAGE,
      cache: null,
      attention: 'none',
    })
    expect(h.attention).not.toHaveBeenCalled()
  })

  it('leaves its subagents at its own time, and with them the project', async () => {
    const h = await setup('antigravity')
    h.script.load = () =>
      h.apply(NATIVE, history(), [
        {
          kind: 'subagent',
          sessionId: CHILD,
          title: 'Helper',
          state: { kind: 'idle', stopReason: 'end_turn', error: null, tokens: null },
        },
      ])
    await h.sessions.open(h.id)
    const child = h.sessions.list().find((item) => item.parentId === h.id)
    expect(child).toMatchObject({ createdAt: LAST_MESSAGE, updatedAt: LAST_MESSAGE })
  })

  it('does not hide a turn the agent begins while its history comes in', async () => {
    const h = await setup('antigravity')
    h.script.load = () => h.apply(NATIVE, history(), [{ kind: 'agentTurn', phase: 'started' }])
    const before = Date.now()
    await h.sessions.open(h.id)
    expect(h.sessions.summary(h.id).updatedAt).toBeGreaterThanOrEqual(before)
  })

  it('is over with the first message', async () => {
    const h = await setup('antigravity')
    h.script.load = () => h.apply(NATIVE, history())
    await h.sessions.open(h.id)
    const before = Date.now()
    await h.sessions.prompt(h.id, [{ type: 'text', text: 'Go on' }])
    expect(h.sessions.summary(h.id).updatedAt).toBeGreaterThanOrEqual(before)
  })
})
