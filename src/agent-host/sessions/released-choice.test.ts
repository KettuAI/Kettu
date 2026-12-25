// Picking a model for a session that was let go under memory pressure (#10157), and what a change
// of model provider or agent does to the provider (#9781).

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentId, ConfigOption } from '@shared/thread'
import type { AgentManager } from '../agents'
import { Diagnostics } from '../diagnostics'
import type { IdleRelease } from '../idle-release'
import type { Projects } from '../projects'
import type { AgentProviderManager } from '../providers/manager'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import { isStoredHeadCurrent } from './stored-entries'
import type { SessionRecord } from '../storage'
import { returnedFile, sessionsFile } from '../storage'
import { inThreadWorker } from '../testing/thread-worker'
import { ThreadStore } from '../threads/store'
import type { SessionEvents } from './deps'

let dir = ''
const stops: (() => Promise<void>)[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-released-choice-'))
})

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop()
  await rm(dir, { recursive: true, force: true })
})

/** The app with one kind of agent, on a computer so short of memory that idle sessions go at once. */
async function launch(
  agentId: AgentId,
  refuses?: string,
  options?: {
    failNewSession?: () => boolean
    idleRule?: { now: boolean; inView: number; outOfView: number; limit: number }
  },
) {
  // The agent forgets the model of a session it closed, so only Kettu knows the choice.
  let model = 'small'
  let effort = 'low'
  const config = (): ConfigOption[] => [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: model,
      choices: ['small', 'large'].map((value) => ({ value, name: value })),
    },
    {
      id: 'effort',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      value: effort,
      choices: ['low', 'high'].map((value) => ({ value, name: value })),
    },
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'default',
      choices: ['default', 'plan'].map((value) => ({ value, name: value })),
    },
  ]
  const prompts: string[] = []
  const promptTexts: string[] = []
  const resumes = vi.fn()
  const connection = {
    isClosed: false,
    closed: new Promise<void>(() => {}),
    register: () => {},
    unregister: () => {},
    reopen: () => {},
    newSession: async () => {
      if (options?.failNewSession?.()) throw new Error('The agent is not signed in')
      return {
        sessionId: `acp-${prompts.length}`,
        config: config(),
        commands: [],
      }
    },
    resumeSession: async () => {
      resumes()
      model = 'small'
      effort = 'low'
      return { config: config(), commands: [] }
    },
    setConfigOption: async (_id: string, option: string, value: string) => {
      await new Promise((resolve) => setTimeout(resolve, 20))
      if (value === refuses) throw new Error('No access to it.')
      if (option === 'model') model = value
      if (option === 'effort') effort = value
      return config()
    },
    closeSession: async () => {},
    cancel: async () => {},
    prompt: async (_id: string, content: readonly { type: string; text?: string }[]) => {
      prompts.push(`${model}/${effort}`)
      promptTexts.push(
        content
          .flatMap((block) => (block.type === 'text' && block.text ? [block.text] : []))
          .join('\n'),
      )
      return { stopReason: 'end_turn', tokens: null, models: [] }
    },
  }
  const runtime = {
    agentId,
    init: { capabilities: { resumeSession: true, closeSession: true }, agentInfo: null },
    connection,
  }
  const agents = {
    has: () => true,
    name: (id: AgentId) => id,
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
    restoreConfig: (_id: string, stored: unknown) => stored,
    context: () => false,
    contextEstimates: () => false,
    usesRouter: () => false,
    onSignedIn: () => () => {},
    onAccountChanged: () => () => {},
  } as unknown as AgentManager
  const log = () => {}
  const threads = new ThreadStore({
    file: path.join(dir, 'threads.db'),
    createWorker: (data) => inThreadWorker(data),
    log,
  })
  const project = { path: dir, name: 'repo', addedAt: 1, lastOpenedAt: 1 }
  const usable: Record<string, readonly string[]> = { codex: ['deepseek'] }
  const sessions = new SessionManager({
    platform: 'darwin',
    agents,
    agentProviders: {
      getConfig: () => ({ bindings: [] }),
      isProviderClearedSync: () => false,
      library: { getProviderSync: (id: string) => ({ id, name: id.toUpperCase() }) },
      getProvider: async (id: string) => ({ id, name: id.toUpperCase(), models: [] }),
      resolveBoundProviderForModelSync: (id: AgentId, wanted: string, providerId: string) =>
        usable[id]?.includes(providerId) ? { providerId, model: wanted } : null,
      canPassThroughBareModelSync: () => false,
      sessionLaunch: async () => undefined,
    } as unknown as AgentProviderManager,
    projects: {
      list: () => [project],
      find: () => project,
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
    events: new Proxy({} as SessionEvents, { get: () => () => {} }),
    settings: () =>
      ({
        startModes: {},
        startedSessions: { working: null, reports: null, unarchived: null },
      }) as never,
    idleRelease: {
      rule: () => options?.idleRule ?? { now: true, inView: 0, outOfView: 0, limit: 0 },
      memoryState: () => (options?.idleRule ? 'normal' : 'critical'),
      setActive: () => {},
      notify: () => {},
      guard: { holds: () => false, seen: () => false, noteRead: () => {}, resumed: () => false },
    } as unknown as IdleRelease,
  })
  await sessions.load()
  stops.push(async () => {
    sessions.shutdown()
    await sessions.flush()
    await threads.close()
  })
  const { live } = sessions as unknown as { live: Map<string, object> }
  const send = async (id: string, text: string) => {
    const before = prompts.length
    await sessions.prompt(id, [{ type: 'text', text }])
    await expect.poll(() => prompts.length).toBe(before + 1)
  }
  const letGo = (id: string) => expect.poll(() => live.has(id)).toBe(false)
  /** Drops a session without an agent, which otherwise stays a while. */
  const drop = async (id: string) => {
    const inner = sessions as unknown as { release(live: object, why: string): void }
    inner.release(live.get(id)!, 'test')
    await letGo(id)
  }
  const finished = async () => {
    const { id } = await sessions.create({ agentId, projectPath: dir })
    await send(id, 'first')
    await letGo(id)
    return id
  }
  const notices = async (id: string) =>
    (await sessions.open(id)).entries.filter((entry) => entry.kind === 'notice')
  return {
    sessions,
    threads,
    prompts,
    promptTexts,
    resumes,
    send,
    drop,
    letGo,
    finished,
    notices,
  }
}

const AGENTS: AgentId[] = ['claude-code', 'codex', 'deepseek', 'opencode', 'pi', 'gemini']

describe('a choice for a session that was let go', () => {
  it.each(AGENTS)('is kept and used by the next message of %s', async (agentId) => {
    const { sessions, prompts, resumes, send, drop, finished, notices } = await launch(agentId)
    const id = await finished()
    expect(prompts).toEqual(['small/low'])
    resumes.mockClear()
    await sessions.setConfigOption(id, 'model', 'large')
    await sessions.setConfigOption(id, 'effort', 'high')
    expect(resumes).not.toHaveBeenCalled()
    await drop(id)
    const shown = (await sessions.open(id)).session.config
    expect(shown.slice(0, 2).map((option) => option.value)).toEqual(['large', 'high'])
    await send(id, 'second')
    expect(prompts.at(-1)).toBe('large/high')
    expect(await notices(id)).toEqual([])
  })

  it('says why when the agent does not take it', async () => {
    const { sessions, prompts, send, finished, notices } = await launch('deepseek', 'large')
    const id = await finished()
    await sessions.setConfigOption(id, 'model', 'large')
    await send(id, 'second')
    expect(prompts.at(-1)).toBe('small/low')
    const [notice, ...more] = await notices(id)
    expect(more).toEqual([])
    expect(notice).toMatchObject({ severity: 'error' })
    expect(JSON.stringify(notice)).toContain('No access to it.')
  })

  it('opens the session for a mode, and keeps it open until the agent has it', async () => {
    const { sessions, resumes, finished } = await launch('deepseek')
    const id = await finished()
    resumes.mockClear()
    await sessions.setConfigOption(id, 'mode', 'plan')
    expect(resumes).toHaveBeenCalledTimes(1)
  })
})

describe('the model provider of a session', () => {
  const provider = { providerId: 'deepseek', model: 'large' }

  it('is said in the thread where it changes, in one line until the next message', async () => {
    const { sessions, finished, notices } = await launch('claude-code')
    const id = await finished()
    await sessions.setProvider(id, provider, true)
    await sessions.setProvider(id, { providerId: 'glm', model: 'large' }, true)
    expect(await notices(id)).toMatchObject([
      { title: 'Now runs on GLM', runsOn: { providerId: 'glm' } },
    ])
  })

  it.each([
    ['codex', 'deepseek'],
    ['gemini', undefined],
  ] as const)('goes along to %s only when it can use it', async (to, expected) => {
    const { sessions, prompts, finished } = await launch('claude-code')
    const id = await finished()
    await sessions.setProvider(id, provider, true)
    const before = prompts.length
    await sessions
      .switchAgent({ sessionId: id, agentId: to, content: [{ type: 'text', text: 'go on' }] })
      .catch(() => {})
    await expect.poll(() => prompts.length).toBeGreaterThanOrEqual(before)
    const { session, entries } = await sessions.open(id)
    expect(session.agentId).toBe(to)
    expect(session.provider?.providerId).toBe(expected)
    const takeover = entries.find((entry) => entry.kind === 'takeover')
    expect(takeover).toMatchObject({ provider: expected ? 'DEEPSEEK' : null })
  })
})

describe('agent switch before the new agent runs its first turn', () => {
  const userTexts = (entries: readonly { kind: string; content?: unknown }[]): string[] =>
    entries.filter((entry) => entry.kind === 'user').map((entry) => JSON.stringify(entry.content))

  it('keeps the conversation when tool-switched without a prompt and released while idle', async () => {
    const { sessions, promptTexts, send, drop, letGo, finished } = await launch('claude-code')
    const id = await finished()

    await sessions.switchAgentFromTool(id, { agentId: 'codex' })
    await drop(id)

    const reopened = await sessions.open(id)
    expect(reopened.session.agentId).toBe('codex')
    expect(reopened.entries.some((entry) => entry.kind === 'takeover')).toBe(true)
    expect(userTexts(reopened.entries).some((text) => text.includes('first'))).toBe(true)

    await send(id, 'second')
    // The new agent receives carried conversation context on its first turn.
    expect(promptTexts.at(-1)).toContain('first')
    expect(promptTexts.at(-1)).toContain('second')
    await letGo(id)

    const later = await sessions.open(id)
    const texts = userTexts(later.entries)
    expect(texts.some((text) => text.includes('first'))).toBe(true)
    expect(texts.some((text) => text.includes('second'))).toBe(true)
  })

  it('keeps the conversation when switching to an agent that fails to start and restarting', async () => {
    let failNew = false
    const first = await launch('claude-code', undefined, { failNewSession: () => failNew })
    const id = await first.finished()

    failNew = true
    await first.sessions
      .switchAgent({
        sessionId: id,
        agentId: 'codex',
        content: [{ type: 'text', text: 'go on' }],
      })
      .catch(() => {})
    await expect.poll(async () => (await first.sessions.open(id)).session.status).toBe('failed')
    await stops.pop()!()

    failNew = false
    const second = await launch('claude-code')
    const reopened = await second.sessions.open(id)
    expect(reopened.session.agentId).toBe('codex')
    expect(reopened.entries.some((entry) => entry.kind === 'takeover')).toBe(true)
    expect(userTexts(reopened.entries).some((text) => text.includes('first'))).toBe(true)

    await second.send(id, 'third')
    expect(second.promptTexts.at(-1)).toContain('first')
    expect(second.promptTexts.at(-1)).toContain('third')
    await second.letGo(id)

    const later = await second.sessions.open(id)
    const texts = userTexts(later.entries)
    expect(texts.some((text) => text.includes('first'))).toBe(true)
    expect(texts.some((text) => text.includes('third'))).toBe(true)
  })

  it('keeps the conversation across chained switches before any new agent runs a turn', async () => {
    const { sessions, finished, send, drop, promptTexts } = await launch('claude-code')
    const id = await finished()

    await sessions.switchAgentFromTool(id, { agentId: 'codex' })
    await drop(id)

    await sessions.switchAgentFromTool(id, { agentId: 'gemini' })
    await drop(id)

    const reopened = await sessions.open(id)
    expect(reopened.session.agentId).toBe('gemini')
    expect(reopened.entries.some((entry) => entry.kind === 'takeover')).toBe(true)
    expect(userTexts(reopened.entries).some((text) => text.includes('first'))).toBe(true)

    await send(id, 'after-two-switches')
    expect(promptTexts.at(-1)).toContain('first')
    expect(promptTexts.at(-1)).toContain('after-two-switches')
  })

  it('recognizes parked and earlier thread heads while a takeover carry is pending', () => {
    const base = {
      id: 's1',
      agentId: 'codex',
      acpSessionId: '',
      carry: { entryId: 'e:3', fromTurn: 1 },
      earlier: [{ agentId: 'claude-code', acpSessionId: 'acp-1', endedAt: 'e:3' }],
    } as unknown as SessionRecord

    expect(isStoredHeadCurrent(base, { agentId: 'codex', acpSessionId: '' })).toBe(true)
    expect(isStoredHeadCurrent(base, { agentId: 'claude-code', acpSessionId: 'acp-1' })).toBe(true)
    expect(isStoredHeadCurrent(base, { agentId: 'gemini', acpSessionId: '' })).toBe(true)
    expect(isStoredHeadCurrent(base, { agentId: 'claude-code', acpSessionId: 'acp-other' })).toBe(
      false,
    )

    // Role handoffs clear earlier acpSessionIds to ''; pre-checkpoint heads for that agent stay valid.
    const roleHandoff = {
      ...base,
      earlier: [{ agentId: 'claude-code', acpSessionId: '', endedAt: 'e:3' }],
    } as unknown as SessionRecord
    expect(
      isStoredHeadCurrent(roleHandoff, { agentId: 'claude-code', acpSessionId: 'acp-1' }),
    ).toBe(true)

    // Without a pending carry, a mismatched head is not current.
    const settled = {
      ...base,
      acpSessionId: 'acp-2',
      carry: undefined,
    } as unknown as SessionRecord
    expect(isStoredHeadCurrent(settled, { agentId: 'claude-code', acpSessionId: 'acp-1' })).toBe(
      false,
    )
  })

  it('never overwrites an existing non-empty stored thread from a live session revived empty', async () => {
    const first = await launch('claude-code')
    const id = await first.finished()
    const beforeStored = await first.threads.load(id)
    expect(beforeStored?.entries.some((item) => item.entry.kind === 'user')).toBe(true)
    await stops.pop()!()

    // Simulate a record whose head mismatches the stored thread so readPage/readThread return null.
    const second = await launch('claude-code', undefined, {
      idleRule: { now: false, inView: 60_000, outOfView: 60_000, limit: 4 },
    })
    const inner = second.sessions as unknown as {
      records: Map<string, { acpSessionId: string }>
    }
    inner.records.get(id)!.acpSessionId = 'acp-mismatched'

    // Opening falls back to an empty live session and must never overwrite the stored rows.
    await second.sessions.open(id)
    await second.drop(id)
    const afterOpen = await second.threads.load(id)
    expect(
      afterOpen?.entries.some(
        (item) =>
          item.entry.kind === 'user' && JSON.stringify(item.entry.content).includes('first'),
      ),
    ).toBe(true)

    // Sending directly via runRevive also starts empty and must still preserve the stored rows.
    await second.send(id, 'after-mismatch')
    await second.drop(id)

    const afterSend = await second.threads.load(id)
    expect(afterSend).not.toBeNull()
    expect(
      afterSend!.entries.some(
        (item) =>
          item.entry.kind === 'user' && JSON.stringify(item.entry.content).includes('first'),
      ),
    ).toBe(true)
  })
})
