// Regression tests for Antigravity host-side idle-boundary proactive `/compact` fallback (#7339).

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { ContextBreakdown } from '@shared/context'
import type { AgentId, SlashCommand } from '@shared/thread'
import type { AgentManager } from '../agents'
import {
  AgentRequestError,
  type AgentConnection,
  type PromptBlock,
  type PromptResult,
  type SessionTarget,
} from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager, type SessionEvents } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

interface PromptContext {
  sessionId: string
  text: string
  target: SessionTarget | undefined
}

interface FakeAgentOptions {
  agentId?: AgentId
  version?: string | null
  commands?: SlashCommand[]
  supportsCompact?: boolean
  hasContext?: boolean
  readContext?: (sessionId: string) => Promise<ContextBreakdown | null>
  onPrompt: (ctx: PromptContext) => Promise<PromptResult>
  onCancel?: (sessionId: string) => Promise<void> | void
}

let dir = ''
let repo = ''
const managers: SessionManager[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-agy-proactive-compact-'))
  repo = path.join(dir, 'repo')
  await mkdir(repo, { recursive: true })
})

afterEach(async () => {
  const created = managers.splice(0)
  for (const mgr of created) mgr.shutdown()
  await Promise.all(created.map((mgr) => mgr.flush()))
  await rm(dir, { recursive: true, force: true })
})

function emitUsage(
  target: SessionTarget | undefined,
  used: number,
  size: number,
  pending?: true,
): void {
  target?.apply({
    patches: [
      {
        op: 'session.update',
        changes: {
          usage: {
            used,
            size,
            cost: null,
            tokens: null,
            ...(pending ? { pending: true } : {}),
          },
        },
      },
    ],
    effects: [],
  })
}

function emitReply(target: SessionTarget | undefined, markdown = 'Done.'): void {
  if (!target) return
  target.apply({
    patches: [
      {
        op: 'entry.add',
        entry: {
          kind: 'agent',
          id: target.context().nextId(),
          markdown,
          attachments: [],
          streaming: false,
        },
      },
    ],
    effects: [],
  })
}

function emitCompactionCompleted(target: SessionTarget | undefined, size = 1_000_000): void {
  if (!target) return
  target.apply({
    patches: [
      {
        op: 'entry.add',
        entry: {
          kind: 'compaction',
          id: `c:${target.context().nextId()}`,
          status: 'completed',
          summary: '',
        },
      },
      {
        op: 'session.update',
        changes: {
          context: { key: '', breakdown: null, loading: false, error: null },
          lastRequest: null,
          usage: { used: 0, size, cost: null, tokens: null, pending: true },
        },
      },
    ],
    effects: [],
  })
}

function setupHarness(options: FakeAgentOptions) {
  const agentId: AgentId = options.agentId ?? 'antigravity'
  const targets = new Map<string, SessionTarget>()
  const sentPrompts: string[] = []
  const cancelCalls: string[] = []
  let activePromptCalls = 0
  let maxConcurrentPrompts = 0
  let seq = 0

  const connection = {
    isClosed: false,
    closed: new Promise<void>(() => {}),
    hiddenSessions: false,
    unpromptedSessions: true,
    ...(options.supportsCompact !== undefined ? { supportsCompact: options.supportsCompact } : {}),
    ...(options.readContext ? { readContext: options.readContext } : {}),
    register(sessionId: string, target: SessionTarget) {
      targets.set(sessionId, target)
      if (options.commands) {
        target.apply({
          patches: [{ op: 'session.update', changes: { commands: options.commands } }],
          effects: [],
        })
      }
    },
    unregister(sessionId: string, target?: SessionTarget) {
      if (target && targets.get(sessionId) !== target) return
      targets.delete(sessionId)
    },
    reopen() {},
    rootOf: (id: string) => id,
    async newSession() {
      return {
        sessionId: `acp-${++seq}`,
        config: [
          {
            id: 'model',
            name: 'Model',
            category: 'model' as const,
            type: 'select' as const,
            value: 'gemini-3-pro',
            choices: [{ value: 'gemini-3-pro', name: 'Gemini 3 Pro' }],
          },
        ],
      }
    },
    async resumeSession() {
      return {
        config: [
          {
            id: 'model',
            name: 'Model',
            category: 'model' as const,
            type: 'select' as const,
            value: 'gemini-3-pro',
            choices: [{ value: 'gemini-3-pro', name: 'Gemini 3 Pro' }],
          },
        ],
      }
    },
    async loadSession() {
      return { config: [] }
    },
    async forkSession() {
      return { sessionId: `acp-fork-${++seq}`, config: [] }
    },
    async closeSession() {},
    async deleteSession() {},
    async listSessions() {
      return { sessions: [], nextCursor: null }
    },
    async prompt(sessionId: string, blocks: readonly PromptBlock[]): Promise<PromptResult> {
      const text = blocks.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('')
      sentPrompts.push(text)
      activePromptCalls++
      maxConcurrentPrompts = Math.max(maxConcurrentPrompts, activePromptCalls)
      try {
        return await options.onPrompt({ sessionId, text, target: targets.get(sessionId) })
      } finally {
        activePromptCalls--
      }
    },
    async collect() {
      return []
    },
    async steer() {
      return 'promptRequired' as const
    },
    async injectHistory() {
      return false
    },
    async cancel(sessionId: string) {
      cancelCalls.push(sessionId)
      await options.onCancel?.(sessionId)
    },
    async setMode() {},
    async setConfigOption() {
      return []
    },
    async authenticate() {},
    async logout() {},
    close() {},
  } as unknown as AgentConnection

  const runtime = {
    agentId,
    connection,
    init: {
      name: agentId,
      version: options.version === undefined ? '1.5.16' : options.version,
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
  }

  const completedEvents: string[] = []
  const attentionEvents: { sessionId: string; kind: string; title: string; body: string }[] = []
  const summaryEvents: SessionSummary[] = []
  const botWorkActivities: { sessionId: string; kind: 'activity' | 'state' }[] = []

  const events = new Proxy(
    {
      summary: (summary: SessionSummary) => {
        summaryEvents.push(summary)
      },
      attention: (sessionId: string, kind: string, title: string, body: string) => {
        attentionEvents.push({ sessionId, kind, title, body })
      },
      completed: (sessionId: string) => {
        completedEvents.push(sessionId)
      },
    } as Record<string, unknown>,
    {
      get(target, prop: string) {
        return prop in target ? target[prop] : () => {}
      },
    },
  ) as unknown as SessionEvents

  const log = () => {}
  const agents = {
    has: (id: AgentId) => id === agentId,
    isDisabled: () => false,
    assertEnabled: () => {},
    name: () => agentId,
    status: () => ({
      id: agentId,
      state: 'ready',
      capabilities: runtime.init.capabilities,
      limits: [],
    }),
    runtime: (id: AgentId) => (id === agentId ? runtime : null),
    ensureReady: async () => runtime,
    start: async () => runtime,
    runningConfig: () => ({ folder: dir, chosen: null }),
    environmentConfig: () => dir,
    signedIn: () => {},
    authRequired: () => {},
    sessionsChanged: () => {},
    whileOpening: <T>(_id: AgentId, p: Promise<T>) => p,
    restoreConfig: (_id: AgentId, config: unknown) => config,
    hasContext: () => options.hasContext === true,
    onExit: () => () => {},
    onSignedIn: () => () => {},
    onAccountChanged: () => () => {},
  } as unknown as AgentManager

  const projects = {
    list: () => [],
    resolveDirectory: async (folder: string) => folder,
    add: async () => {},
  } as unknown as Projects

  const scratch = {
    contains: () => false,
    create: async () => repo,
    removeIfEmpty: async () => {},
  } as unknown as ScratchFolders

  const sessions = new SessionManager({
    file: sessionsFile(dir, log),
    returned: returnedFile(dir, log),
    agents,
    projects,
    scratch,
    diagnostics: new Diagnostics(),
    git: () => null,
    events,
    portOpen: () => true,
    threads: null,
    platform: 'darwin',
    reportsDir: path.join(dir, 'reports'),
    onBotWorkActivity: (sessionId, kind) => {
      botWorkActivities.push({ sessionId, kind })
    },
    timings: {
      contextDebounceMs: 10,
      contextRefreshMs: 50,
      cancelFallbackMs: 500,
    },
    settings: () =>
      ({
        startModes: {},
        sessionTitles: false,
        promptSuggestions: false,
        startedSessions: { working: 5, reports: 10, unarchived: null },
      }) as never,
  })
  managers.push(sessions)

  return {
    sessions,
    agentId,
    sentPrompts,
    cancelCalls,
    completedEvents,
    attentionEvents,
    summaryEvents,
    botWorkActivities,
    getMaxConcurrentPrompts: () => maxConcurrentPrompts,
  }
}

describe('Antigravity host-side idle-boundary proactive /compact (#7339)', () => {
  it('triggers /compact once at an idle turn boundary when usage crosses >= 85% without extra turn notifications', async () => {
    const h = setupHarness({
      agentId: 'antigravity~work',
      version: '1.5.16',
      commands: [{ name: 'compact', description: 'Compact conversation history' }],
      onPrompt: async ({ text, target }) => {
        if (text === '/compact') {
          emitCompactionCompleted(target, 1_000_000)
          return { stopReason: 'end_turn', tokens: null, models: [] }
        }
        emitReply(target, 'Turn answer')
        emitUsage(target, 850_000, 1_000_000)
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })

    await h.sessions.load()
    const created = await h.sessions.create({ agentId: h.agentId, projectPath: repo })

    await h.sessions.prompt(created.id, [{ type: 'text', text: 'first turn' }])

    await vi.waitFor(() => {
      expect(h.sentPrompts).toEqual(['first turn', '/compact'])
    })

    // Compaction divider is added and usage resets to pending, while status stays ready.
    await vi.waitFor(async () => {
      const snap = await h.sessions.open(created.id)
      expect(snap.entries.filter((entry) => entry.kind === 'compaction')).toHaveLength(1)
      expect(snap.session.usage?.pending).toBe(true)
      expect(snap.session.status).toBe('ready')
    })

    // Only the user's real turn emitted completion / attention notifications, and status never
    // flapped back to `running` for the internal proactive /compact.
    expect(h.completedEvents).toEqual([created.id])
    expect(h.attentionEvents).toHaveLength(1)
    expect(h.attentionEvents[0]?.kind).toBe('turn-ended')
    const runningTransitions = h.summaryEvents.filter((s) => s.status === 'running')
    expect(runningTransitions).toHaveLength(1)
    expect(h.sessions.summary(created.id).lastTurn?.reason).toBe('end_turn')
    expect(h.getMaxConcurrentPrompts()).toBe(1)
  })

  it('triggers /compact when delayed SQLite breakdown (readContext) crosses >= 85% while still idle', async () => {
    let breakdownReads = 0
    const h = setupHarness({
      version: null,
      commands: [{ name: 'compact', description: 'Compact conversation history' }],
      hasContext: true,
      readContext: async () => {
        breakdownReads++
        return {
          model: 'gemini-3-pro',
          used: 880_000,
          size: 1_000_000,
          categories: [{ name: 'Messages', tokens: 880_000, share: 88 }],
          lists: [],
          observedAt: Date.now(),
        }
      },
      onPrompt: async ({ text, target }) => {
        if (text === '/compact') {
          emitCompactionCompleted(target, 1_000_000)
          return { stopReason: 'end_turn', tokens: null, models: [] }
        }
        emitReply(target, 'Turn without inline usage_update')
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })

    await h.sessions.load()
    const created = await h.sessions.create({ agentId: 'antigravity', projectPath: repo })
    await h.sessions.prompt(created.id, [{ type: 'text', text: 'turn 1' }])

    await vi.waitFor(() => {
      expect(breakdownReads).toBeGreaterThanOrEqual(1)
      expect(h.sentPrompts).toEqual(['turn 1', '/compact'])
    })

    // Wait briefly to confirm it never re-fires on itself.
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(h.sentPrompts).toEqual(['turn 1', '/compact'])
  })

  it('does NOT trigger /compact when usage is below 85%', async () => {
    const h = setupHarness({
      version: '1.5.16',
      commands: [{ name: 'compact', description: 'Compact conversation history' }],
      onPrompt: async ({ target }) => {
        emitReply(target)
        emitUsage(target, 849_999, 1_000_000)
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })

    await h.sessions.load()
    const created = await h.sessions.create({ agentId: 'antigravity', projectPath: repo })
    await h.sessions.prompt(created.id, [{ type: 'text', text: 'below threshold' }])

    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(h.sentPrompts).toEqual(['below threshold'])
  })

  it('does NOT trigger /compact when unsupported (old agy, skill-only compact, supportsCompact=false) or non-Antigravity', async () => {
    // 1. Old agy (< 1.5.9) without native compact command.
    const oldAgy = setupHarness({
      agentId: 'antigravity',
      version: '1.5.8',
      commands: [{ name: 'compact', description: 'Skill compact', kind: 'skill' }],
      onPrompt: async ({ target }) => {
        emitReply(target)
        emitUsage(target, 900_000, 1_000_000)
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })
    await oldAgy.sessions.load()
    const s1 = await oldAgy.sessions.create({ agentId: 'antigravity', projectPath: repo })
    await oldAgy.sessions.prompt(s1.id, [{ type: 'text', text: 'hi' }])
    await vi.waitFor(() => expect(oldAgy.sessions.summary(s1.id).status).toBe('ready'))
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(oldAgy.sentPrompts).toEqual(['hi'])

    // 2. Connection explicitly reports supportsCompact=false.
    const disabledCompact = setupHarness({
      agentId: 'antigravity',
      version: '1.5.20',
      commands: [{ name: 'compact', description: 'Compact' }],
      supportsCompact: false,
      onPrompt: async ({ target }) => {
        emitReply(target)
        emitUsage(target, 920_000, 1_000_000)
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })
    await disabledCompact.sessions.load()
    const s2 = await disabledCompact.sessions.create({ agentId: 'antigravity', projectPath: repo })
    await disabledCompact.sessions.prompt(s2.id, [{ type: 'text', text: 'hi' }])
    await vi.waitFor(() => expect(disabledCompact.sessions.summary(s2.id).status).toBe('ready'))
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(disabledCompact.sentPrompts).toEqual(['hi'])

    // 3. Non-Antigravity harness (claude-code) above 85%.
    const claude = setupHarness({
      agentId: 'claude-code',
      version: '2.0.0',
      commands: [{ name: 'compact', description: 'Compact' }],
      onPrompt: async ({ target }) => {
        emitReply(target)
        emitUsage(target, 950_000, 1_000_000)
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })
    await claude.sessions.load()
    const s3 = await claude.sessions.create({ agentId: 'claude-code', projectPath: repo })
    await claude.sessions.prompt(s3.id, [{ type: 'text', text: 'hi' }])
    await vi.waitFor(() => expect(claude.sessions.summary(s3.id).status).toBe('ready'))
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(claude.sentPrompts).toEqual(['hi'])
  })

  it('does NOT trigger /compact on cancelled, errored, manual-/compact, or queued turns until truly idle', async () => {
    const firstTurn = deferred<PromptResult>()
    let shouldFail = false
    const h = setupHarness({
      version: '1.5.16',
      commands: [{ name: 'compact', description: 'Compact' }],
      onPrompt: async ({ text, target }) => {
        if (text === 'turn-cancelled') {
          emitUsage(target, 900_000, 1_000_000)
          return firstTurn.promise
        }
        if (text === 'turn-errored' && shouldFail) {
          emitUsage(target, 900_000, 1_000_000)
          throw new AgentRequestError('agent_error', 'Transient backend failure')
        }
        if (text === 'turn-with-queued') {
          emitReply(target)
          emitUsage(target, 900_000, 1_000_000)
          return { stopReason: 'end_turn', tokens: null, models: [] }
        }
        if (text === 'queued-followup') {
          emitReply(target)
          emitUsage(target, 910_000, 1_000_000)
          return { stopReason: 'end_turn', tokens: null, models: [] }
        }
        if (text === '/compact') {
          emitCompactionCompleted(target, 1_000_000)
          return { stopReason: 'end_turn', tokens: null, models: [] }
        }
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
      onCancel: () => {
        firstTurn.resolve({ stopReason: 'cancelled', tokens: null, models: [] })
      },
    })

    await h.sessions.load()
    const created = await h.sessions.create({ agentId: 'antigravity', projectPath: repo })

    // 1. Cancelled turn at 90% must NOT trigger /compact.
    await h.sessions.prompt(created.id, [{ type: 'text', text: 'turn-cancelled' }])
    await vi.waitFor(() => expect(h.sentPrompts).toEqual(['turn-cancelled']))
    await h.sessions.cancel(created.id)
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(h.sentPrompts).toEqual(['turn-cancelled'])

    // 2. Errored turn at 90% must NOT trigger /compact.
    shouldFail = true
    await h.sessions.prompt(created.id, [{ type: 'text', text: 'turn-errored' }])
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(h.sentPrompts).toEqual(['turn-cancelled', 'turn-errored'])

    // 3. Manual /compact turn must NOT trigger another /compact.
    await h.sessions.prompt(created.id, [{ type: 'text', text: '/compact' }])
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(h.sentPrompts).toEqual(['turn-cancelled', 'turn-errored', '/compact'])

    // 4. Queued follow-up runs before any idle-boundary /compact; /compact fires once idle after it.
    const gate = deferred<PromptResult>()
    const h2 = setupHarness({
      version: '1.5.16',
      commands: [{ name: 'compact', description: 'Compact' }],
      onPrompt: async ({ text, target }) => {
        if (text === 'turn-1') {
          emitReply(target)
          emitUsage(target, 900_000, 1_000_000)
          return gate.promise
        }
        if (text === 'turn-2') {
          emitReply(target)
          emitUsage(target, 910_000, 1_000_000)
          return { stopReason: 'end_turn', tokens: null, models: [] }
        }
        emitCompactionCompleted(target, 1_000_000)
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })
    await h2.sessions.load()
    const s2 = await h2.sessions.create({ agentId: 'antigravity', projectPath: repo })
    await h2.sessions.queue(s2.id, [{ type: 'text', text: 'turn-1' }])
    await vi.waitFor(() => expect(h2.sentPrompts).toEqual(['turn-1']))
    await h2.sessions.queue(s2.id, [{ type: 'text', text: 'turn-2' }])
    gate.resolve({ stopReason: 'end_turn', tokens: null, models: [] })

    await vi.waitFor(() => {
      expect(h2.sentPrompts).toEqual(['turn-1', 'turn-2', '/compact'])
    })
  })

  it('prevents infinite loops when /compact fails or leaves usage above threshold, and resets once usage drops', async () => {
    // Case A: /compact succeeds without lowering usage -> cools down until >=3 turns & +5% growth,
    // and resets immediately once usage actually drops below 85%.
    const usageByTurn: Record<string, number> = {
      t1: 860_000,
      t2: 880_000,
      t3: 900_000,
      t4: 870_000, // 3 turns since t1, but growth < +50k -> still blocked
      t5: 920_000, // >=3 turns and +60k >= +50k -> retries once
      t6: 250_000, // recovered below 85% -> clears cooldown
      t7: 860_000, // fresh crossing -> triggers again immediately
    }
    const nonReducing = setupHarness({
      version: '1.5.16',
      commands: [{ name: 'compact', description: 'Compact' }],
      onPrompt: async ({ text, target }) => {
        if (text === '/compact') {
          // Deliberately leave usage untouched above threshold to verify anti-loop guard.
          return { stopReason: 'end_turn', tokens: null, models: [] }
        }
        emitReply(target)
        emitUsage(target, usageByTurn[text]!, 1_000_000)
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })

    await nonReducing.sessions.load()
    const s1 = await nonReducing.sessions.create({ agentId: 'antigravity', projectPath: repo })

    const runTurn = async (text: string) => {
      await nonReducing.sessions.prompt(s1.id, [{ type: 'text', text }])
      await vi.waitFor(() => expect(nonReducing.sessions.summary(s1.id).status).toBe('ready'))
      await new Promise((resolve) => setTimeout(resolve, 25))
    }

    await runTurn('t1')
    expect(nonReducing.sentPrompts).toEqual(['t1', '/compact'])
    await runTurn('t2')
    expect(nonReducing.sentPrompts).toEqual(['t1', '/compact', 't2'])
    await runTurn('t3')
    expect(nonReducing.sentPrompts).toEqual(['t1', '/compact', 't2', 't3'])
    await runTurn('t4')
    expect(nonReducing.sentPrompts).toEqual(['t1', '/compact', 't2', 't3', 't4'])
    await runTurn('t5')
    expect(nonReducing.sentPrompts).toEqual(['t1', '/compact', 't2', 't3', 't4', 't5', '/compact'])
    await runTurn('t6')
    expect(nonReducing.sentPrompts).toEqual([
      't1',
      '/compact',
      't2',
      't3',
      't4',
      't5',
      '/compact',
      't6',
    ])
    await runTurn('t7')
    expect(nonReducing.sentPrompts).toEqual([
      't1',
      '/compact',
      't2',
      't3',
      't4',
      't5',
      '/compact',
      't6',
      't7',
      '/compact',
    ])

    // Case B: /compact throws an error -> fails silently with zero error notices/attention and cools down.
    const failing = setupHarness({
      version: '1.5.16',
      commands: [{ name: 'compact', description: 'Compact' }],
      onPrompt: async ({ text, target }) => {
        if (text === '/compact') {
          throw new AgentRequestError('agent_error', 'compact RPC failed')
        }
        emitReply(target)
        emitUsage(target, 870_000, 1_000_000)
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })
    await failing.sessions.load()
    const s2 = await failing.sessions.create({ agentId: 'antigravity', projectPath: repo })

    await failing.sessions.prompt(s2.id, [{ type: 'text', text: 'm1' }])
    await vi.waitFor(() => expect(failing.sentPrompts).toEqual(['m1', '/compact']))
    await new Promise((resolve) => setTimeout(resolve, 35))

    const snapAfterFail = await failing.sessions.open(s2.id)
    expect(snapAfterFail.session.status).toBe('ready')
    expect(snapAfterFail.session.error).toBeNull()
    expect(snapAfterFail.entries.some((entry) => entry.kind === 'notice')).toBe(false)
    expect(failing.attentionEvents.filter((event) => event.kind === 'error')).toHaveLength(0)

    // Subsequent turns at the same high usage do NOT trigger a retry loop.
    await failing.sessions.prompt(s2.id, [{ type: 'text', text: 'm2' }])
    await vi.waitFor(() => expect(failing.sessions.summary(s2.id).status).toBe('ready'))
    await new Promise((resolve) => setTimeout(resolve, 35))
    expect(failing.sentPrompts).toEqual(['m1', '/compact', 'm2'])
  })

  it('cleanly yields and cancels an in-flight proactive /compact when the user sends a message', async () => {
    const compactGate = deferred<PromptResult>()
    let compactStarted = 0
    const h = setupHarness({
      version: '1.5.16',
      commands: [{ name: 'compact', description: 'Compact' }],
      onPrompt: async ({ text, target }) => {
        if (text === '/compact') {
          compactStarted++
          if (compactStarted === 1) return compactGate.promise
          emitCompactionCompleted(target, 1_000_000)
          return { stopReason: 'end_turn', tokens: null, models: [] }
        }
        emitReply(target, `Reply to ${text}`)
        emitUsage(target, 880_000, 1_000_000)
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
      onCancel: () => {
        compactGate.resolve({ stopReason: 'cancelled', tokens: null, models: [] })
      },
    })

    await h.sessions.load()
    const created = await h.sessions.create({ agentId: 'antigravity', projectPath: repo })

    await h.sessions.prompt(created.id, [{ type: 'text', text: 'turn-1' }])
    await vi.waitFor(() => expect(h.sentPrompts).toEqual(['turn-1', '/compact']))

    // User immediately sends a follow-up via queue() while proactive /compact is still in flight.
    const queued = await h.sessions.queue(created.id, [{ type: 'text', text: 'turn-2' }])
    expect(queued.itemId).toBeNull()

    // In-flight /compact is cancelled before turn-2 dispatches (zero prompt overlap), and once
    // turn-2 ends cleanly at idle, proactive /compact is allowed to run cleanly without cooldown.
    await vi.waitFor(() => {
      expect(h.cancelCalls).toHaveLength(1)
      expect(h.sentPrompts).toEqual(['turn-1', '/compact', 'turn-2', '/compact'])
    })
    expect(h.getMaxConcurrentPrompts()).toBe(1)
    expect(h.attentionEvents.filter((event) => event.kind === 'error')).toHaveLength(0)
  })

  it('cleanly cancels an in-flight proactive /compact when the session is closed or archived', async () => {
    const runTeardownCase = async (action: 'close' | 'archive') => {
      const compactGate = deferred<PromptResult>()
      const h = setupHarness({
        version: '1.5.16',
        commands: [{ name: 'compact', description: 'Compact' }],
        onPrompt: async ({ text, target }) => {
          if (text === '/compact') return compactGate.promise
          emitReply(target)
          emitUsage(target, 900_000, 1_000_000)
          return { stopReason: 'end_turn', tokens: null, models: [] }
        },
        onCancel: () => {
          compactGate.resolve({ stopReason: 'cancelled', tokens: null, models: [] })
        },
      })

      await h.sessions.load()
      const created = await h.sessions.create({ agentId: 'antigravity', projectPath: repo })
      await h.sessions.prompt(created.id, [{ type: 'text', text: 'turn-1' }])
      await vi.waitFor(() => expect(h.sentPrompts).toEqual(['turn-1', '/compact']))

      if (action === 'close') await h.sessions.close(created.id)
      else await h.sessions.archive(created.id)

      expect(h.cancelCalls).toHaveLength(1)
      expect(h.attentionEvents).toHaveLength(1)
      expect(h.attentionEvents[0]?.kind).toBe('turn-ended')
      expect(h.completedEvents).toEqual([created.id])
    }

    await runTeardownCase('close')
    await runTeardownCase('archive')
  })

  it('yields cleanly on direct prompt() and cools down when /compact emits a failed compaction entry', async () => {
    const compactGate = deferred<PromptResult>()
    let compactCount = 0
    const h = setupHarness({
      version: '1.5.16',
      commands: [{ name: 'compact', description: 'Compact' }],
      onPrompt: async ({ text, target }) => {
        if (text === '/compact') {
          compactCount++
          if (compactCount === 1) return compactGate.promise
          target?.apply({
            patches: [
              {
                op: 'entry.add',
                entry: {
                  kind: 'compaction',
                  id: `c:${target.context().nextId()}`,
                  status: 'failed',
                  summary: 'Compaction unavailable',
                },
              },
            ],
            effects: [],
          })
          return { stopReason: 'end_turn', tokens: null, models: [] }
        }
        emitReply(target)
        emitUsage(target, 880_000, 1_000_000)
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
      onCancel: () => {
        compactGate.resolve({ stopReason: 'cancelled', tokens: null, models: [] })
      },
    })

    await h.sessions.load()
    const created = await h.sessions.create({ agentId: 'antigravity', projectPath: repo })

    // Turn 1 triggers proactive /compact; direct prompt() cancels and proceeds without busyError.
    await h.sessions.prompt(created.id, [{ type: 'text', text: 'p1' }])
    await vi.waitFor(() => expect(h.sentPrompts).toEqual(['p1', '/compact']))

    await h.sessions.prompt(created.id, [{ type: 'text', text: 'p2' }])
    await vi.waitFor(() => {
      expect(h.sentPrompts).toEqual(['p1', '/compact', 'p2', '/compact'])
    })
    expect(h.cancelCalls).toHaveLength(1)
    expect(h.getMaxConcurrentPrompts()).toBe(1)

    // The second /compact emitted a failed compaction entry -> turn 3 must cool down, not loop.
    await new Promise((resolve) => setTimeout(resolve, 35))
    await h.sessions.prompt(created.id, [{ type: 'text', text: 'p3' }])
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))
    await new Promise((resolve) => setTimeout(resolve, 35))
    expect(h.sentPrompts).toEqual(['p1', '/compact', 'p2', '/compact', 'p3'])
  })

  it('does not trigger parent Bot wakeups or duplicate child reports during proactive /compact', async () => {
    const promptsBySession = new Map<string, string[]>()
    const h = setupHarness({
      version: '1.5.16',
      commands: [{ name: 'compact', description: 'Compact' }],
      onPrompt: async ({ sessionId, text, target }) => {
        const list = promptsBySession.get(sessionId) ?? []
        list.push(text)
        promptsBySession.set(sessionId, list)
        if (text === '/compact') {
          emitCompactionCompleted(target, 1_000_000)
          return { stopReason: 'end_turn', tokens: null, models: [] }
        }
        emitReply(target, 'Work done')
        if (text === 'do work' || text === 'child task') {
          emitUsage(target, 890_000, 1_000_000)
        } else {
          emitUsage(target, 100_000, 1_000_000)
        }
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })

    await h.sessions.load()
    // 1. Bot work session: proactive /compact must not re-enter running or emit bot_work activity.
    const botWork = await h.sessions.create({
      agentId: 'antigravity',
      projectPath: repo,
      bot: { botId: 'bot-1', role: 'work', visibility: 'bot_private' },
    })

    await h.sessions.prompt(botWork.id, [{ type: 'text', text: 'do work' }])
    await vi.waitFor(() => {
      expect(h.sentPrompts).toEqual(['do work', '/compact'])
    })
    await new Promise((resolve) => setTimeout(resolve, 40))

    const botWorkRunningSummaries = h.summaryEvents.filter(
      (s) => s.id === botWork.id && s.status === 'running',
    )
    expect(botWorkRunningSummaries).toHaveLength(1)
    const botWorkActivitiesAfterRealTurn = h.botWorkActivities.length
    expect(botWorkActivitiesAfterRealTurn).toBeGreaterThan(0)

    // 2. Child session with `from` reporting to a parent session: only one report is delivered.
    const parent = await h.sessions.create({ agentId: 'antigravity', projectPath: repo })
    const child = await h.sessions.create({
      agentId: 'antigravity',
      projectPath: repo,
      parentId: parent.id,
    })
    await h.sessions.queue(
      child.id,
      [{ type: 'text', text: 'child task' }],
      undefined,
      undefined,
      undefined,
      {
        from: { sessionId: parent.id, title: 'Parent' },
      },
    )

    await vi.waitFor(() => {
      expect(h.sentPrompts).toContain('child task')
      expect(h.sentPrompts.filter((p) => p === '/compact')).toHaveLength(2)
    })
    // Wait for the single report turn to land on parent and settle.
    await vi.waitFor(() => {
      const parentPrompts = h.sentPrompts.filter((p) => p.includes(child.id))
      expect(parentPrompts).toHaveLength(1)
      expect(h.sessions.summary(parent.id).status).toBe('ready')
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(h.sentPrompts.filter((p) => p.includes(child.id))).toHaveLength(1)
  })
})
