// Picking a model for a session that was let go under memory pressure (#10157), and what a change
// of model provider or agent does to the provider (#9781).

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentId, ConfigOption } from '@shared/thread'
import type { AgentManager } from '../agents'
import { AgentRequestError, type SessionTarget } from '../connection'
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
    failResumeSession?: () => Error | null
    newSessionPrefix?: string
    replayEntries?: readonly { id: string; text: string }[]
    onPrompt?: (
      acpId: string,
      content: readonly { type: string; text?: string }[],
      target: SessionTarget | undefined,
    ) => Promise<void> | void
    wrapThreads?: (store: ThreadStore) => ThreadStore
    timings?: { checkpointMs?: number }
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
  const attentions: { sessionId: string; kind: string; title: string; message: string }[] = []
  const resumes = vi.fn()
  const targets = new Map<string, SessionTarget>()
  const connection = {
    isClosed: false,
    closed: new Promise<void>(() => {}),
    register: (id: string, target: SessionTarget) => {
      targets.set(id, target)
    },
    unregister: (id: string) => {
      targets.delete(id)
    },
    reopen: () => {},
    newSession: async () => {
      if (options?.failNewSession?.()) throw new Error('The agent is not signed in')
      return {
        sessionId: `${options?.newSessionPrefix ?? 'acp'}-${prompts.length}`,
        config: config(),
        commands: [],
      }
    },
    resumeSession: async () => {
      resumes()
      const err = options?.failResumeSession?.()
      if (err) throw err
      model = 'small'
      effort = 'low'
      return { config: config(), commands: [] }
    },
    loadSession: async (acpId: string) => {
      const err = options?.failResumeSession?.()
      if (err) throw err
      const target = targets.get(acpId)
      if (target && options?.replayEntries?.length) {
        target.apply({
          patches: options.replayEntries.map((item) => ({
            op: 'entry.add',
            entry: {
              kind: 'user',
              id: item.id,
              content: [{ type: 'text', text: item.text }],
            },
          })),
          effects: [],
        })
      }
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
    prompt: async (acpId: string, content: readonly { type: string; text?: string }[]) => {
      prompts.push(`${model}/${effort}`)
      promptTexts.push(
        content
          .flatMap((block) => (block.type === 'text' && block.text ? [block.text] : []))
          .join('\n'),
      )
      await options?.onPrompt?.(acpId, content, targets.get(acpId))
      return { stopReason: 'end_turn', tokens: null, models: [] }
    },
  }
  const runtime = {
    agentId,
    init: {
      capabilities: {
        ...(options?.replayEntries ? { loadSession: true } : { resumeSession: true }),
        closeSession: true,
      },
      agentInfo: null,
    },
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
  const rawThreads = new ThreadStore({
    file: path.join(dir, 'threads.db'),
    createWorker: (data) => inThreadWorker(data),
    log,
  })
  const threads = options?.wrapThreads ? options.wrapThreads(rawThreads) : rawThreads
  const project = { path: dir, name: 'repo', addedAt: 1, lastOpenedAt: 1 }
  const usable: Record<string, readonly string[]> = { codex: ['deepseek'] }
  /** What the provider lists models under that the agent knows by another id. */
  const listedAs: Record<string, string> = {}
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
      listedModelSync: ({ model }: { model: string }) => listedAs[model] ?? model,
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
    events: new Proxy({} as SessionEvents, {
      get: (_target, prop) => {
        if (prop === 'attention') {
          return (sessionId: string, kind: string, title: string, message: string) => {
            attentions.push({ sessionId, kind, title, message })
          }
        }
        return () => {}
      },
    }),
    ...(options?.timings ? { timings: options.timings } : {}),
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
    await rawThreads.close()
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
    listedAs,
    threads: rawThreads,
    prompts,
    promptTexts,
    attentions,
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

  it('has the new id of its model, whatever the running agent still calls it', async () => {
    const { sessions, listedAs, finished } = await launch('claude-code')
    const id = await finished()
    await sessions.setProvider(id, provider, true)
    const shown = async () => (await sessions.open(id)).session.provider
    expect(await shown()).toMatchObject(provider)

    listedAs.large = 'grand'
    sessions.moveProvider({ fromId: 'deepseek', toId: 'deepseek', models: listedAs })
    expect(await shown()).toMatchObject({ providerId: 'deepseek', model: 'grand' })

    await sessions.setConfigOption(id, 'model', 'small')
    expect(await shown()).toMatchObject({ providerId: 'deepseek', model: 'small' })
    await sessions.setConfigOption(id, 'model', 'large')
    expect(await shown()).toMatchObject({ providerId: 'deepseek', model: 'grand' })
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

  it('recovers stored history on head mismatch for a resume-only agent and saves new messages', async () => {
    const first = await launch('claude-code')
    const id = await first.finished()
    await stops.pop()!()

    // Simulate a record whose head mismatches the stored thread so readPage/readThread return null.
    const second = await launch('claude-code', undefined, {
      idleRule: { now: false, inView: 60, outOfView: 60, limit: 4 },
    })
    const inner = second.sessions as unknown as {
      records: Map<string, { acpSessionId: string }>
    }
    inner.records.get(id)!.acpSessionId = 'acp-mismatched'

    // Opening recovers the stored conversation without emitting a history-unavailable notice.
    const opened = await second.sessions.open(id)
    expect(userTexts(opened.entries).some((text) => text.includes('first'))).toBe(true)
    expect(
      opened.entries.some(
        (entry) => entry.kind === 'notice' && entry.title.includes('Earlier history'),
      ),
    ).toBe(false)

    // Sending appends cleanly after the recovered conversation and persists both after restart.
    await second.send(id, 'after-mismatch')
    await second.drop(id)
    await stops.pop()!()

    const third = await launch('claude-code')
    const reopened = await third.sessions.open(id)
    const texts = userTexts(reopened.entries)
    expect(texts.some((text) => text.includes('first'))).toBe(true)
    expect(texts.some((text) => text.includes('after-mismatch'))).toBe(true)
  })

  it('recovers stored history on head mismatch when the native session is gone and renewed', async () => {
    const first = await launch('claude-code')
    const id = await first.finished()
    await stops.pop()!()

    let failedOnce = false
    const second = await launch('claude-code', undefined, {
      newSessionPrefix: 'acp-renewed',
      idleRule: { now: false, inView: 60, outOfView: 60, limit: 4 },
      failResumeSession: () => {
        if (failedOnce) return null
        failedOnce = true
        return new AgentRequestError(
          'agent_error',
          'No conversation found with session ID: acp-gone',
          -32002,
        )
      },
    })
    const inner = second.sessions as unknown as {
      records: Map<string, { acpSessionId: string }>
    }
    inner.records.get(id)!.acpSessionId = 'acp-gone'

    const opened = await second.sessions.open(id)
    expect(opened.session.acpSessionId).toBe('acp-renewed-0')
    expect(userTexts(opened.entries).some((text) => text.includes('first'))).toBe(true)

    await second.send(id, 'after-renew')
    expect(second.promptTexts.at(-1)).toContain('first')
    expect(second.promptTexts.at(-1)).toContain('after-renew')
    await second.drop(id)
    await stops.pop()!()

    const third = await launch('claude-code')
    const reopened = await third.sessions.open(id)
    const texts = userTexts(reopened.entries)
    expect(texts.some((text) => text.includes('first'))).toBe(true)
    expect(texts.some((text) => text.includes('after-renew'))).toBe(true)
  })

  it('keeps the agent replay on head mismatch when a replay-capable agent returns history', async () => {
    const first = await launch('claude-code')
    const id = await first.finished()
    await stops.pop()!()

    const second = await launch('claude-code', undefined, {
      idleRule: { now: false, inView: 60, outOfView: 60, limit: 4 },
      replayEntries: [{ id: 'r:1', text: 'from-agent-replay' }],
    })
    const inner = second.sessions as unknown as {
      records: Map<string, { acpSessionId: string }>
    }
    inner.records.get(id)!.acpSessionId = 'acp-replayed'

    const opened = await second.sessions.open(id)
    expect(userTexts(opened.entries).some((text) => text.includes('from-agent-replay'))).toBe(true)
    expect(userTexts(opened.entries).some((text) => text.includes('first'))).toBe(false)
    await second.drop(id)
    await stops.pop()!()

    const third = await launch('claude-code')
    const reopened = await third.sessions.open(id)
    expect(userTexts(reopened.entries).some((text) => text.includes('from-agent-replay'))).toBe(
      true,
    )
    expect(userTexts(reopened.entries).some((text) => text.includes('first'))).toBe(false)
  })

  it('recovers and merges old and new messages after transient read errors', async () => {
    const first = await launch('claude-code')
    const id = await first.finished()
    await stops.pop()!()

    // Case 1: initial page read fails once, second read during reconnect succeeds.
    let failInitialPage = true
    const second = await launch('claude-code', undefined, {
      idleRule: { now: false, inView: 60, outOfView: 60, limit: 4 },
      wrapThreads: (store) =>
        new Proxy(store, {
          get(target, prop, receiver) {
            if (prop === 'page') {
              return (...args: Parameters<ThreadStore['page']>) => {
                if (failInitialPage) {
                  failInitialPage = false
                  return Promise.reject(new Error('transient read error'))
                }
                return target.page(...args)
              }
            }
            const value = Reflect.get(target, prop, receiver)
            return typeof value === 'function' ? value.bind(target) : value
          },
        }),
    })
    const opened = await second.sessions.open(id)
    expect(userTexts(opened.entries).some((text) => text.includes('first'))).toBe(true)
    await second.send(id, 'after-transient-error')
    await second.drop(id)
    await stops.pop()!()

    // Case 2: read fails across open and send, surfaces notice, then succeeds on periodic retry.
    let failReads = true
    const third = await launch('claude-code', undefined, {
      idleRule: { now: false, inView: 60, outOfView: 60, limit: 4 },
      timings: { checkpointMs: 25 },
      wrapThreads: (store) =>
        new Proxy(store, {
          get(target, prop, receiver) {
            if (prop === 'page' || prop === 'load' || prop === 'window') {
              return (...args: unknown[]) => {
                if (failReads) return Promise.reject(new Error('temporary sqlite busy'))
                return (target[prop] as (...a: unknown[]) => unknown)(...args)
              }
            }
            const value = Reflect.get(target, prop, receiver)
            return typeof value === 'function' ? value.bind(target) : value
          },
        }),
    })
    const blockedOpen = await third.sessions.open(id)
    expect(
      blockedOpen.entries.some((entry) => entry.kind === 'notice' && entry.severity === 'error'),
    ).toBe(true)
    await third.send(id, 'sent-while-unreadable')
    failReads = false
    await expect
      .poll(async () => {
        const stored = await third.threads.load(id)
        const texts = (stored?.entries ?? []).flatMap((item) =>
          item.entry.kind === 'user' ? [JSON.stringify(item.entry.content)] : [],
        )
        return (
          texts.some((text) => text.includes('first')) &&
          texts.some((text) => text.includes('after-transient-error')) &&
          texts.some((text) => text.includes('sent-while-unreadable'))
        )
      })
      .toBe(true)
    await third.drop(id)
    await stops.pop()!()

    const fourth = await launch('claude-code')
    const finalOpen = await fourth.sessions.open(id)
    const texts = userTexts(finalOpen.entries)
    expect(texts.some((text) => text.includes('first'))).toBe(true)
    expect(texts.some((text) => text.includes('after-transient-error'))).toBe(true)
    expect(texts.some((text) => text.includes('sent-while-unreadable'))).toBe(true)
  })

  it('never overwrites stored history and warns the user when reads keep failing', async () => {
    const first = await launch('claude-code')
    const id = await first.finished()
    await stops.pop()!()

    const second = await launch('claude-code', undefined, {
      idleRule: { now: false, inView: 60, outOfView: 60, limit: 4 },
      timings: { checkpointMs: 30 },
      wrapThreads: (store) =>
        new Proxy(store, {
          get(target, prop, receiver) {
            if (prop === 'page' || prop === 'load' || prop === 'window') {
              return () => Promise.reject(new Error('persistent read error'))
            }
            const value = Reflect.get(target, prop, receiver)
            return typeof value === 'function' ? value.bind(target) : value
          },
        }),
    })

    const opened = await second.sessions.open(id)
    expect(
      opened.entries.some(
        (entry) =>
          entry.kind === 'notice' &&
          entry.severity === 'error' &&
          entry.title.toLowerCase().includes("can't save"),
      ),
    ).toBe(true)
    expect(
      second.attentions.some((alert) => alert.sessionId === id && alert.kind === 'error'),
    ).toBe(true)

    await second.send(id, 'unsaved-while-failing')
    await second.drop(id)

    // Underlying stored thread on disk must still hold the original conversation untouched.
    const stored = await second.threads.load(id)
    expect(stored).not.toBeNull()
    expect(
      stored!.entries.some(
        (item) =>
          item.entry.kind === 'user' && JSON.stringify(item.entry.content).includes('first'),
      ),
    ).toBe(true)
    expect(
      stored!.entries.some(
        (item) =>
          item.entry.kind === 'user' &&
          JSON.stringify(item.entry.content).includes('unsaved-while-failing'),
      ),
    ).toBe(false)
  })

  it('saves tail entries on shutdown while the first expectEmpty write is still in flight', async () => {
    const first = await launch('claude-code')
    const id = await first.finished()
    // Clear the stored thread row so the session genuinely starts empty on reopen (`unloadedStored`).
    await first.threads.remove([id])
    await stops.pop()!()

    let releaseFirstWrite: (() => void) | null = null
    const firstWriteStarted = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve
    })
    let allowFirstWrite!: () => void
    const firstWriteGate = new Promise<void>((resolve) => {
      allowFirstWrite = resolve
    })
    const seenExpectEmpty: boolean[] = []

    const second = await launch('claude-code', undefined, {
      idleRule: { now: false, inView: 60, outOfView: 60, limit: 4 },
      timings: { checkpointMs: 10 },
      wrapThreads: (store) =>
        new Proxy(store, {
          get(target, prop, receiver) {
            if (prop === 'write') {
              return async (sessionId: string, change: Parameters<ThreadStore['write']>[1]) => {
                seenExpectEmpty.push(change.expectEmpty === true)
                if (seenExpectEmpty.length === 1) {
                  releaseFirstWrite?.()
                  await firstWriteGate
                }
                return target.write(sessionId, change)
              }
            }
            const value = Reflect.get(target, prop, receiver)
            return typeof value === 'function' ? value.bind(target) : value
          },
        }),
    })

    await second.sessions.open(id)
    // First checkpoint (carrying `expectEmpty: true`) is now in flight on the gate.
    await firstWriteStarted

    // Append a new user message while the first `expectEmpty` write has not settled yet, then quit.
    await second.send(id, 'tail-before-shutdown')
    second.sessions.shutdown()
    // Only the first write may have been dispatched while it is still in flight.
    expect(seenExpectEmpty).toEqual([true])

    allowFirstWrite()
    await second.sessions.flush()
    await second.threads.close()
    stops.pop()

    expect(seenExpectEmpty).toEqual([true, false])

    const third = await launch('claude-code')
    const reopened = await third.sessions.open(id)
    expect(userTexts(reopened.entries).some((text) => text.includes('tail-before-shutdown'))).toBe(
      true,
    )
  })

  it('waits until a streaming turn finishes before merging recovered history', async () => {
    const first = await launch('claude-code', undefined, {
      onPrompt: (_acpId, _content, target) => {
        if (!target) return
        const toolId = target.context().nextId()
        const replyId = target.context().nextId()
        target.apply({
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'tool',
                id: toolId,
                title: 'Old tool',
                toolKind: 'read',
                status: 'completed',
                content: [{ type: 'markdown', markdown: 'old-tool-output' }],
                locations: [],
                permission: null,
                permissionResult: null,
              },
            },
            {
              op: 'entry.add',
              entry: {
                kind: 'agent',
                id: replyId,
                markdown: 'old-reply',
                attachments: [],
                streaming: false,
              },
            },
          ],
          effects: [],
        })
      },
    })
    const id = await first.finished()
    await stops.pop()!()

    let failReads = true
    const second = await launch('claude-code', undefined, {
      idleRule: { now: false, inView: 60, outOfView: 60, limit: 4 },
      timings: { checkpointMs: 25 },
      onPrompt: async (_acpId, _content, target) => {
        if (!target) return
        const replyId = target.context().nextId()
        target.apply({
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'agent',
                id: replyId,
                markdown: 'part-1 ',
                attachments: [],
                streaming: true,
              },
            },
          ],
          effects: [],
        })
        // Storage recovers while this turn is mid-stream; give periodic retry timers time to fire.
        failReads = false
        await new Promise((resolve) => setTimeout(resolve, 120))
        const toolId = target.context().nextId()
        target.apply({
          patches: [
            { op: 'entry.appendText', id: replyId, text: 'part-2' },
            { op: 'entry.update', id: replyId, changes: { streaming: false } },
            {
              op: 'entry.add',
              entry: {
                kind: 'tool',
                id: toolId,
                title: 'New tool',
                toolKind: 'read',
                status: 'in_progress',
                content: [],
                locations: [],
                permission: null,
                permissionResult: null,
              },
            },
            {
              op: 'entry.update',
              id: toolId,
              changes: {
                status: 'completed',
                content: [{ type: 'markdown', markdown: 'new-tool-output' }],
              },
            },
          ],
          effects: [],
        })
      },
      wrapThreads: (store) =>
        new Proxy(store, {
          get(target, prop, receiver) {
            if (prop === 'page' || prop === 'load' || prop === 'window') {
              return (...args: unknown[]) => {
                if (failReads) return Promise.reject(new Error('temporary read failure'))
                return (target[prop] as (...a: unknown[]) => unknown)(...args)
              }
            }
            const value = Reflect.get(target, prop, receiver)
            return typeof value === 'function' ? value.bind(target) : value
          },
        }),
    })

    await second.sessions.open(id)
    await second.send(id, 'second-turn')
    await expect
      .poll(async () => {
        const stored = await second.threads.load(id)
        return (stored?.entries ?? []).some(
          (item) => item.entry.kind === 'agent' && item.entry.markdown === 'part-1 part-2',
        )
      })
      .toBe(true)

    const liveSnap = await second.sessions.open(id)
    const liveAgents = liveSnap.entries.filter((entry) => entry.kind === 'agent')
    expect(liveAgents.map((entry) => entry.markdown)).toEqual(['old-reply', 'part-1 part-2'])
    const liveTools = liveSnap.entries.filter((entry) => entry.kind === 'tool')
    expect(liveTools.map((entry) => entry.title)).toEqual(['Old tool', 'New tool'])
    expect(liveTools[1]?.content).toEqual([{ type: 'markdown', markdown: 'new-tool-output' }])

    await second.drop(id)
    await stops.pop()!()

    const third = await launch('claude-code')
    const reopened = await third.sessions.open(id)
    const agents = reopened.entries.filter((entry) => entry.kind === 'agent')
    expect(agents.map((entry) => entry.markdown)).toEqual(['old-reply', 'part-1 part-2'])
    const tools = reopened.entries.filter((entry) => entry.kind === 'tool')
    expect(tools.map((entry) => entry.title)).toEqual(['Old tool', 'New tool'])
    expect(tools[1]?.content).toEqual([{ type: 'markdown', markdown: 'new-tool-output' }])
  })

  it('waits while awaiting user permission and lands approval on the right tool entry', async () => {
    const first = await launch('claude-code', undefined, {
      onPrompt: (_acpId, _content, target) => {
        if (!target) return
        const toolId = target.context().nextId()
        const replyId = target.context().nextId()
        target.apply({
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'tool',
                id: toolId,
                title: 'Old tool',
                toolKind: 'read',
                status: 'completed',
                content: [{ type: 'markdown', markdown: 'old-tool-output' }],
                locations: [],
                permission: null,
                permissionResult: null,
              },
            },
            {
              op: 'entry.add',
              entry: {
                kind: 'agent',
                id: replyId,
                markdown: 'old-reply',
                attachments: [],
                streaming: false,
              },
            },
          ],
          effects: [],
        })
      },
    })
    const id = await first.finished()
    await stops.pop()!()

    let failReads = true
    const second = await launch('claude-code', undefined, {
      idleRule: { now: false, inView: 60, outOfView: 60, limit: 4 },
      timings: { checkpointMs: 25 },
      onPrompt: async (_acpId, _content, target) => {
        if (!target) return
        const toolId = target.context().nextId()
        const answer = await target.requestPermission(
          {
            toolCallId: 'call-perm-1',
            toolEntryId: toolId,
            options: [
              { id: 'allow', name: 'Allow', kind: 'allow_once' },
              { id: 'deny', name: 'Deny', kind: 'reject_once' },
            ],
            output: {
              patches: [
                {
                  op: 'entry.add',
                  entry: {
                    kind: 'tool',
                    id: toolId,
                    title: 'Needs approval',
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
          },
          new AbortController().signal,
        )
        const chosen = typeof answer === 'object' && 'optionId' in answer ? answer.optionId : ''
        const replyId = target.context().nextId()
        target.apply({
          patches: [
            {
              op: 'entry.update',
              id: toolId,
              changes: {
                status: chosen === 'allow' ? 'completed' : 'failed',
                content: [{ type: 'markdown', markdown: `approved:${chosen}` }],
              },
            },
            {
              op: 'entry.add',
              entry: {
                kind: 'agent',
                id: replyId,
                markdown: 'after-approval',
                attachments: [],
                streaming: false,
              },
            },
          ],
          effects: [],
        })
      },
      wrapThreads: (store) =>
        new Proxy(store, {
          get(target, prop, receiver) {
            if (prop === 'page' || prop === 'load' || prop === 'window') {
              return (...args: unknown[]) => {
                if (failReads) return Promise.reject(new Error('temporary read failure'))
                return (target[prop] as (...a: unknown[]) => unknown)(...args)
              }
            }
            const value = Reflect.get(target, prop, receiver)
            return typeof value === 'function' ? value.bind(target) : value
          },
        }),
    })

    await second.sessions.open(id)
    const promptDone = second.sessions.prompt(id, [{ type: 'text', text: 'run-with-approval' }])
    await expect.poll(() => second.sessions.summary(id).permissionCount).toBe(1)

    // Storage recovers while waiting for user approval; merge must wait until idle.
    failReads = false
    await new Promise((resolve) => setTimeout(resolve, 120))

    const waitingSnap = await second.sessions.open(id)
    const waitingTool = waitingSnap.entries.find(
      (entry) => entry.kind === 'tool' && entry.permission !== null,
    )
    expect(waitingTool?.kind).toBe('tool')
    const reqId = waitingTool?.kind === 'tool' ? waitingTool.permission!.requestId : ''
    second.sessions.respond(id, reqId, { optionId: 'allow' })
    await promptDone

    await expect
      .poll(async () => {
        const stored = await second.threads.load(id)
        return (stored?.entries ?? []).some(
          (item) => item.entry.kind === 'agent' && item.entry.markdown === 'after-approval',
        )
      })
      .toBe(true)

    await second.drop(id)
    await stops.pop()!()

    const third = await launch('claude-code')
    const reopened = await third.sessions.open(id)
    const agents = reopened.entries.filter((entry) => entry.kind === 'agent')
    expect(agents.map((entry) => entry.markdown)).toEqual(['old-reply', 'after-approval'])
    const tools = reopened.entries.filter((entry) => entry.kind === 'tool')
    expect(tools.map((entry) => entry.title)).toEqual(['Old tool', 'Needs approval'])
    expect(tools[0]?.content).toEqual([{ type: 'markdown', markdown: 'old-tool-output' }])
    expect(tools[0]?.permissionResult).toBeNull()
    expect(tools[1]?.content).toEqual([{ type: 'markdown', markdown: 'approved:allow' }])
    expect(tools[1]?.status).toBe('completed')
    expect(tools[1]?.permissionResult).toMatchObject({ optionId: 'allow', kind: 'allow_once' })
  })

  it('holds unreadable sessions from idle release and saves on close once readable', async () => {
    const first = await launch('claude-code')
    const id = await first.finished()
    await stops.pop()!()

    let failReads = true
    const second = await launch('claude-code', undefined, {
      // Aggressive idle release (limit: 0) plus long checkpoint interval so only closeOne retries.
      timings: { checkpointMs: 60_000 },
      wrapThreads: (store) =>
        new Proxy(store, {
          get(target, prop, receiver) {
            if (prop === 'page' || prop === 'load' || prop === 'window') {
              return (...args: unknown[]) => {
                if (failReads) return Promise.reject(new Error('read failed until close'))
                return (target[prop] as (...a: unknown[]) => unknown)(...args)
              }
            }
            const value = Reflect.get(target, prop, receiver)
            return typeof value === 'function' ? value.bind(target) : value
          },
        }),
    })

    await second.sessions.open(id)
    await second.send(id, 'sent-before-close')
    // Wait a moment under aggressive idle release; the session must stay live while unsaved.
    await new Promise((resolve) => setTimeout(resolve, 80))
    const inner = second.sessions as unknown as { live: Map<string, object> }
    expect(inner.live.has(id)).toBe(true)

    // Storage recovers right before normal close; closeOne must merge and save the messages.
    failReads = false
    await second.drop(id)
    await stops.pop()!()

    const third = await launch('claude-code')
    const reopened = await third.sessions.open(id)
    const texts = userTexts(reopened.entries)
    expect(texts.some((text) => text.includes('first'))).toBe(true)
    expect(texts.some((text) => text.includes('sent-before-close'))).toBe(true)
  })
})
