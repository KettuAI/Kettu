// Regression tests for Antigravity host-side idle-boundary proactive `/compact` fallback (#7339).

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { ContextBreakdown } from '@shared/context'
import type { AgentId, PatchBatch, SlashCommand } from '@shared/thread'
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
import { SessionManager } from '../sessions'
import type { SessionEvents } from './deps'
import { returnedFile, sessionsFile, type SessionRecord } from '../storage'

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
  promptSuggestions?: boolean
  allowsKettuTools?: boolean
  mode?: string
  agents?: Record<string, unknown>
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
  const forkCalls: string[] = []
  let activePromptCalls = 0
  let maxConcurrentPrompts = 0
  let seq = 0

  const defaultConfig = () => [
    {
      id: 'model',
      name: 'Model',
      category: 'model' as const,
      type: 'select' as const,
      value: 'gemini-3-pro',
      choices: [{ value: 'gemini-3-pro', name: 'Gemini 3 Pro' }],
    },
    ...(options.mode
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
      : []),
  ]

  const connection = {
    isClosed: false,
    closed: new Promise<void>(() => {}),
    hiddenSessions: false,
    unpromptedSessions: true,
    ...(options.allowsKettuTools ? { allowsKettuTools: true } : {}),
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
        config: defaultConfig(),
      }
    },
    async resumeSession() {
      return {
        config: defaultConfig(),
      }
    },
    async loadSession() {
      return { config: [] }
    },
    async forkSession(sessionId: string) {
      forkCalls.push(sessionId)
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
  const patchBatches: PatchBatch[] = []
  const botWorkActivities: { sessionId: string; kind: 'activity' | 'state' }[] = []

  const events = new Proxy(
    {
      summary: (summary: SessionSummary) => {
        summaryEvents.push(summary)
      },
      patches: (batch: PatchBatch) => {
        patchBatches.push(batch)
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

  const file = sessionsFile(dir, log)
  const sessions = new SessionManager({
    file,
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
        agents:
          options.agents === undefined
            ? { antigravity: { autoCompactThreshold: 85 } }
            : options.agents,
        startModes: {},
        sessionTitles: false,
        promptSuggestions: options.promptSuggestions === true,
        startedSessions: { working: 5, reports: 10, unarchived: null },
      }) as never,
  })
  managers.push(sessions)

  return {
    file,
    sessions,
    agentId,
    sentPrompts,
    cancelCalls,
    forkCalls,
    completedEvents,
    attentionEvents,
    summaryEvents,
    patchBatches,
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
    // 1. Bot work someone went on in: proactive /compact must not re-enter running or emit
    // bot_work activity.
    const botWork = await h.sessions.create({
      agentId: 'antigravity',
      projectPath: repo,
      bot: { botId: 'bot-1', role: 'work', visibility: 'bot_private' },
    })

    await h.sessions.prompt(botWork.id, [{ type: 'text', text: 'start work' }])
    await vi.waitFor(() => expect(h.sessions.summary(botWork.id).status).toBe('ready'))
    const runningBefore = h.summaryEvents.filter(
      (s) => s.id === botWork.id && s.status === 'running',
    ).length
    await h.sessions.prompt(botWork.id, [{ type: 'text', text: 'do work' }])
    await vi.waitFor(() => {
      expect(h.sentPrompts).toEqual(['start work', 'do work', '/compact'])
    })
    await new Promise((resolve) => setTimeout(resolve, 40))

    const botWorkRunningSummaries = h.summaryEvents.filter(
      (s) => s.id === botWork.id && s.status === 'running',
    )
    expect(botWorkRunningSummaries).toHaveLength(runningBefore + 1)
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

  it('preserves turn marker suggestion while proactive /compact runs and after it completes (#8549)', async () => {
    const compactGate = deferred<PromptResult>()
    let compactTarget: SessionTarget | undefined
    const suggestion = 'Review the rollout checklist next?'

    const h = setupHarness({
      agentId: 'antigravity~work',
      version: '1.5.18',
      commands: [{ name: 'compact', description: 'Compact conversation history' }],
      promptSuggestions: true,
      onPrompt: async ({ text, target }) => {
        if (text === '/compact') {
          compactTarget = target
          return compactGate.promise
        }
        if (text === 'second turn') {
          emitReply(target, 'Second answer')
          emitUsage(target, 200_000, 1_000_000)
          return {
            stopReason: 'end_turn',
            tokens: null,
            models: [],
            markerSuggestion: { text: null, status: 'miss' },
          }
        }
        emitReply(target, 'First answer')
        emitUsage(target, 902_000, 1_000_000)
        return {
          stopReason: 'end_turn',
          tokens: null,
          models: [],
          markerSuggestion: { text: suggestion, status: 'hit' },
        }
      },
    })

    await h.sessions.load()
    const created = await h.sessions.create({ agentId: h.agentId, projectPath: repo })
    h.sessions.watch(created.id, 'port-1')

    await h.sessions.prompt(created.id, [{ type: 'text', text: 'first turn' }])

    // Proactive /compact has started and is still in flight: suggestion must already be live.
    await vi.waitFor(() => {
      expect(h.sentPrompts).toEqual(['first turn', '/compact'])
    })
    await vi.waitFor(async () => {
      expect((await h.sessions.snapshot(created.id)).session.suggestion).toBe(suggestion)
    })
    await vi.waitFor(() => {
      const suggestionPatches = h.patchBatches
        .filter((batch) => batch.sessionId === created.id)
        .flatMap((batch) => batch.patches)
        .filter((patch) => patch.op === 'session.update' && 'suggestion' in patch.changes)
      expect(suggestionPatches.at(-1)).toMatchObject({
        op: 'session.update',
        changes: { suggestion },
      })
    })
    expect(h.sessions.markerSuggestionCounts).toEqual({ hit: 1, miss: 0, malformed: 0 })
    expect(h.forkCalls).toEqual([])
    expect(h.getMaxConcurrentPrompts()).toBe(1)

    // Complete proactive /compact: compaction divider lands, suggestion stays intact and never wipes.
    const patchesBeforeComplete = h.patchBatches.length
    emitCompactionCompleted(compactTarget, 1_000_000)
    compactGate.resolve({ stopReason: 'end_turn', tokens: null, models: [] })

    await vi.waitFor(async () => {
      const snap = await h.sessions.open(created.id)
      expect(snap.entries.filter((entry) => entry.kind === 'compaction')).toHaveLength(1)
      expect(snap.session.usage?.pending).toBe(true)
      expect(snap.session.status).toBe('ready')
      expect(snap.session.suggestion).toBe(suggestion)
    })
    await new Promise((resolve) => setTimeout(resolve, 40))

    const clearedDuringCompact = h.patchBatches
      .slice(patchesBeforeComplete)
      .filter((batch) => batch.sessionId === created.id)
      .flatMap((batch) => batch.patches)
      .some((patch) => patch.op === 'session.update' && patch.changes.suggestion === null)
    expect(clearedDuringCompact).toBe(false)
    expect(h.sessions.markerSuggestionCounts).toEqual({ hit: 1, miss: 0, malformed: 0 })
    expect(h.forkCalls).toEqual([])

    // Sending a follow-up turn clears the previous suggestion normally.
    await h.sessions.prompt(created.id, [{ type: 'text', text: 'second turn' }])
    await vi.waitFor(async () => {
      expect(h.sessions.markerSuggestionCounts).toEqual({ hit: 1, miss: 1, malformed: 0 })
      expect((await h.sessions.snapshot(created.id)).session.suggestion).toBeNull()
    })
  })

  it('preserves tool-route turn suggestion during proactive /compact, including legacy sessions (#8549)', async () => {
    // Case A: explicitly pinned tool route (`suggestRoute: 'tool'`), /compact stays in flight.
    const compactGate = deferred<PromptResult>()
    let compactTarget: SessionTarget | undefined
    const pinnedSuggestion = 'Run the full regression suite'
    let pinnedSessionId = ''

    const pinned = setupHarness({
      agentId: 'antigravity',
      version: '1.5.18',
      commands: [{ name: 'compact', description: 'Compact conversation history' }],
      promptSuggestions: true,
      allowsKettuTools: true,
      onPrompt: async ({ text, target }) => {
        if (text === '/compact') {
          compactTarget = target
          return compactGate.promise
        }
        expect(pinned.sessions.noteSuggestion(pinnedSessionId, pinnedSuggestion)).toBe(true)
        emitReply(target, 'Tool-route answer')
        emitUsage(target, 860_000, 1_000_000)
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })

    const seededPinned: SessionRecord = {
      id: 'agy-tool-pinned',
      agentId: 'antigravity',
      acpSessionId: 'acp-pinned-tool',
      projectPath: repo,
      title: 'Pinned tool route',
      createdAt: 1,
      updatedAt: 1,
      lastViewedAt: 1,
      parentId: null,
      origin: 'user',
      description: null,
      branch: null,
      suggestRoute: 'tool',
    }
    pinnedSessionId = seededPinned.id
    pinned.file.save({ version: 1, sessions: [seededPinned] })
    await pinned.file.flush()
    await pinned.sessions.load()
    pinned.sessions.watch(pinnedSessionId, 'port-tool')

    await pinned.sessions.prompt(pinnedSessionId, [{ type: 'text', text: 'pinned turn' }])
    await vi.waitFor(() => {
      expect(pinned.sentPrompts).toEqual(['pinned turn', '/compact'])
    })
    await vi.waitFor(async () => {
      expect((await pinned.sessions.snapshot(pinnedSessionId)).session.suggestion).toBe(
        pinnedSuggestion,
      )
    })

    emitCompactionCompleted(compactTarget, 1_000_000)
    compactGate.resolve({ stopReason: 'end_turn', tokens: null, models: [] })

    await vi.waitFor(async () => {
      const snap = await pinned.sessions.open(pinnedSessionId)
      expect(snap.entries.filter((entry) => entry.kind === 'compaction')).toHaveLength(1)
      expect(snap.session.suggestion).toBe(pinnedSuggestion)
    })

    // Case B: legacy Antigravity session without `suggestRoute` whose tool route comes from
    // `memorySentTo === acpSessionId`, even when `/compact` synchronously completes and clears it.
    const legacySuggestion = 'Check deployment logs next'
    let legacySessionId = ''
    const legacy = setupHarness({
      agentId: 'antigravity',
      version: '1.5.18',
      commands: [{ name: 'compact', description: 'Compact conversation history' }],
      promptSuggestions: true,
      allowsKettuTools: true,
      onPrompt: async ({ text, target }) => {
        if (text === '/compact') {
          emitCompactionCompleted(target, 1_000_000)
          return { stopReason: 'end_turn', tokens: null, models: [] }
        }
        expect(legacy.sessions.noteSuggestion(legacySessionId, legacySuggestion)).toBe(true)
        emitReply(target, 'Legacy tool-route answer')
        emitUsage(target, 870_000, 1_000_000)
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })

    const seededLegacy: SessionRecord = {
      id: 'agy-tool-legacy',
      agentId: 'antigravity',
      acpSessionId: 'acp-legacy-tool',
      projectPath: repo,
      title: 'Legacy tool route',
      createdAt: 1,
      updatedAt: 1,
      lastViewedAt: 1,
      parentId: null,
      origin: 'user',
      description: null,
      branch: null,
      memorySentTo: 'acp-legacy-tool',
    }
    legacySessionId = seededLegacy.id
    legacy.file.save({ version: 1, sessions: [seededLegacy] })
    await legacy.file.flush()
    await legacy.sessions.load()

    await legacy.sessions.prompt(legacySessionId, [{ type: 'text', text: 'legacy turn' }])
    await vi.waitFor(async () => {
      const snap = await legacy.sessions.open(legacySessionId)
      expect(snap.entries.filter((entry) => entry.kind === 'compaction')).toHaveLength(1)
      expect(snap.session.suggestion).toBe(legacySuggestion)
    })
  })

  it('records marker metrics, respects plan mode, and preserves personal Bot chat suggestions across proactive /compact (#8549)', async () => {
    // 1. Marker miss & malformed still increment counters when proactive /compact triggers.
    const metrics = setupHarness({
      agentId: 'antigravity',
      version: '1.5.18',
      commands: [{ name: 'compact', description: 'Compact' }],
      promptSuggestions: true,
      onPrompt: async ({ text, target }) => {
        if (text === '/compact') {
          emitCompactionCompleted(target, 1_000_000)
          return { stopReason: 'end_turn', tokens: null, models: [] }
        }
        emitReply(target)
        emitUsage(target, 880_000, 1_000_000)
        return {
          stopReason: 'end_turn',
          tokens: null,
          models: [],
          markerSuggestion:
            text === 'miss turn'
              ? { text: null, status: 'miss' }
              : { text: null, status: 'malformed' },
        }
      },
    })
    await metrics.sessions.load()
    const sMiss = await metrics.sessions.create({ agentId: 'antigravity', projectPath: repo })
    await metrics.sessions.prompt(sMiss.id, [{ type: 'text', text: 'miss turn' }])
    await vi.waitFor(() => expect(metrics.sentPrompts).toEqual(['miss turn', '/compact']))
    expect(metrics.sessions.markerSuggestionCounts).toEqual({ hit: 0, miss: 1, malformed: 0 })
    expect((await metrics.sessions.snapshot(sMiss.id)).session.suggestion).toBeNull()

    const sBad = await metrics.sessions.create({ agentId: 'antigravity', projectPath: repo })
    await metrics.sessions.prompt(sBad.id, [{ type: 'text', text: 'malformed turn' }])
    await vi.waitFor(() =>
      expect(metrics.sentPrompts).toEqual(['miss turn', '/compact', 'malformed turn', '/compact']),
    )
    expect(metrics.sessions.markerSuggestionCounts).toEqual({ hit: 0, miss: 1, malformed: 1 })
    expect((await metrics.sessions.snapshot(sBad.id)).session.suggestion).toBeNull()

    // 2. Plan mode suppresses suggestion delivery and marker metrics even at >= 85%.
    const plan = setupHarness({
      agentId: 'antigravity',
      version: '1.5.18',
      commands: [{ name: 'compact', description: 'Compact' }],
      promptSuggestions: true,
      mode: 'plan',
      onPrompt: async ({ text, target }) => {
        if (text === '/compact') {
          emitCompactionCompleted(target, 1_000_000)
          return { stopReason: 'end_turn', tokens: null, models: [] }
        }
        emitReply(target, 'Plan draft')
        emitUsage(target, 900_000, 1_000_000)
        return {
          stopReason: 'end_turn',
          tokens: null,
          models: [],
          markerSuggestion: { text: 'Ignored in plan mode', status: 'hit' },
        }
      },
    })
    await plan.sessions.load()
    const sPlan = await plan.sessions.create({ agentId: 'antigravity', projectPath: repo })
    await plan.sessions.prompt(sPlan.id, [{ type: 'text', text: 'draft plan' }])
    await vi.waitFor(() => expect(plan.sentPrompts).toEqual(['draft plan', '/compact']))
    expect(plan.sessions.markerSuggestionCounts).toEqual({ hit: 0, miss: 0, malformed: 0 })
    expect((await plan.sessions.snapshot(sPlan.id)).session.suggestion).toBeNull()

    // 3. Personal Bot main chat preserves its marker suggestion across proactive /compact.
    const botCompactGate = deferred<PromptResult>()
    let botCompactTarget: SessionTarget | undefined
    const botSuggestion = 'Check the next release milestone?'
    const bot = setupHarness({
      agentId: 'antigravity',
      version: '1.5.18',
      commands: [{ name: 'compact', description: 'Compact' }],
      promptSuggestions: true,
      onPrompt: async ({ text, target }) => {
        if (text === '/compact') {
          botCompactTarget = target
          return botCompactGate.promise
        }
        emitReply(target, 'Bot reply')
        emitUsage(target, 905_000, 1_000_000)
        return {
          stopReason: 'end_turn',
          tokens: null,
          models: [],
          markerSuggestion: { text: botSuggestion, status: 'hit' },
        }
      },
    })
    const seededBotMain: SessionRecord = {
      id: 'agy-bot-main-1',
      agentId: 'antigravity',
      acpSessionId: 'acp-bot-main-1',
      projectPath: repo,
      title: 'Personal Bot chat',
      createdAt: 1,
      updatedAt: 1,
      lastViewedAt: 1,
      parentId: null,
      origin: 'bot_main',
      bot: { botId: 'bot-1', role: 'main' },
      description: null,
      branch: null,
    }
    bot.file.save({ version: 1, sessions: [seededBotMain] })
    await bot.file.flush()
    await bot.sessions.load()
    await bot.sessions.prompt(seededBotMain.id, [{ type: 'text', text: 'bot turn' }])
    await vi.waitFor(() => expect(bot.sentPrompts).toEqual(['bot turn', '/compact']))
    await vi.waitFor(async () => {
      expect((await bot.sessions.snapshot(seededBotMain.id)).session.suggestion).toBe(botSuggestion)
    })

    emitCompactionCompleted(botCompactTarget, 1_000_000)
    botCompactGate.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
    await vi.waitFor(async () => {
      const snap = await bot.sessions.open(seededBotMain.id)
      expect(snap.entries.filter((entry) => entry.kind === 'compaction')).toHaveLength(1)
      expect(snap.session.suggestion).toBe(botSuggestion)
    })
  })

  it('preserves turn marker suggestion across delayed readContext proactive /compact and compact failures (#8549)', async () => {
    // 1. Delayed readContext crosses >= 85% after endTurn() already published the marker suggestion.
    const delayedSuggestion = 'Inspect the benchmark breakdown next'
    const delayed = setupHarness({
      agentId: 'antigravity',
      version: null,
      commands: [{ name: 'compact', description: 'Compact' }],
      promptSuggestions: true,
      hasContext: true,
      readContext: async () => ({
        model: 'gemini-3-pro',
        used: 880_000,
        size: 1_000_000,
        categories: [{ name: 'Messages', tokens: 880_000, share: 88 }],
        lists: [],
        observedAt: Date.now(),
      }),
      onPrompt: async ({ text, target }) => {
        if (text === '/compact') {
          emitCompactionCompleted(target, 1_000_000)
          return { stopReason: 'end_turn', tokens: null, models: [] }
        }
        emitReply(target, 'Turn without inline usage')
        return {
          stopReason: 'end_turn',
          tokens: null,
          models: [],
          markerSuggestion: { text: delayedSuggestion, status: 'hit' },
        }
      },
    })
    await delayed.sessions.load()
    const sDelayed = await delayed.sessions.create({ agentId: 'antigravity', projectPath: repo })
    await delayed.sessions.prompt(sDelayed.id, [{ type: 'text', text: 'delayed turn' }])
    await vi.waitFor(async () => {
      expect(delayed.sentPrompts).toEqual(['delayed turn', '/compact'])
      const snap = await delayed.sessions.open(sDelayed.id)
      expect(snap.entries.filter((entry) => entry.kind === 'compaction')).toHaveLength(1)
      expect(snap.session.suggestion).toBe(delayedSuggestion)
    })

    // 2. Proactive /compact throws an error: the published marker suggestion still survives.
    const failSuggestion = 'Retry after checking quota'
    const failing = setupHarness({
      agentId: 'antigravity',
      version: '1.5.18',
      commands: [{ name: 'compact', description: 'Compact' }],
      promptSuggestions: true,
      onPrompt: async ({ text, target }) => {
        if (text === '/compact') {
          throw new AgentRequestError('agent_error', 'compact RPC failed')
        }
        emitReply(target, 'Answer before failing compact')
        emitUsage(target, 890_000, 1_000_000)
        return {
          stopReason: 'end_turn',
          tokens: null,
          models: [],
          markerSuggestion: { text: failSuggestion, status: 'hit' },
        }
      },
    })
    await failing.sessions.load()
    const sFail = await failing.sessions.create({ agentId: 'antigravity', projectPath: repo })
    await failing.sessions.prompt(sFail.id, [{ type: 'text', text: 'fail compact turn' }])
    await vi.waitFor(() => expect(failing.sentPrompts).toEqual(['fail compact turn', '/compact']))
    await new Promise((resolve) => setTimeout(resolve, 40))

    const snap = await failing.sessions.open(sFail.id)
    expect(snap.session.status).toBe('ready')
    expect(snap.session.error).toBeNull()
    expect(snap.session.suggestion).toBe(failSuggestion)
  })
})

describe('one-off work sessions and what set a compaction off (#8550)', () => {
  const FULL = 900_000
  const SIZE = 1_000_000
  const say = (text: string) => [{ type: 'text' as const, text }]

  /** An agent whose every turn leaves the context at 90%, and that compacts when told to. */
  function fullHarness() {
    return setupHarness({
      version: '1.5.16',
      mode: 'default',
      commands: [{ name: 'compact', description: 'Compact' }],
      onPrompt: async ({ text, target }) => {
        if (text.startsWith('/compact')) emitCompactionCompleted(target, SIZE)
        else {
          emitReply(target)
          emitUsage(target, FULL, SIZE)
        }
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })
  }
  type Harness = ReturnType<typeof fullHarness>

  const starts: Record<string, (h: Harness) => Promise<string>> = {
    'Bot work': async (h) =>
      (
        await h.sessions.createBotWorkSession({
          agentId: 'antigravity',
          projectPath: repo,
          model: null,
          title: 'Work',
          prompt: 'the work',
          level: 'read',
          bot: { botId: 'bot-1', role: 'work', visibility: 'project' },
          from: { sessionId: 'bot-chat', title: 'Bot' },
        })
      ).sessionId,
    'a routine run': async (h) =>
      (
        await h.sessions.createRun({
          agentId: 'antigravity',
          projectPath: repo,
          options: {},
          prompt: 'the work',
          routine: {
            routineId: 'r-000000000001',
            runId: 'run-1',
            trigger: 'manual',
            scheduledFor: null,
          },
          scope: { level: 'read', web: false },
          mode: null,
        })
      ).id,
    'a workflow step': async (h) =>
      (
        await h.sessions.createStep({
          agentId: 'antigravity',
          projectPath: repo,
          worktree: null,
          prepare: false,
          title: 'Step',
          prompt: 'the work',
          options: {},
          task: { taskId: 'task-1', stepId: 'step-1', roundId: 'round-1' },
        })
      ).id,
  }

  const settled = async (h: Harness, id: string, turns: number) => {
    await vi.waitFor(() => {
      expect(h.sentPrompts.filter((text) => text !== '/compact')).toHaveLength(turns)
      expect(h.sessions.summary(id).status).toBe('ready')
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  const compacts = (h: Harness) => h.sentPrompts.filter((text) => text === '/compact').length

  for (const [name, start] of Object.entries(starts)) {
    it(`leaves ${name} alone until someone goes on in it, also after a restart`, async () => {
      const h = fullHarness()
      await h.sessions.load()
      const id = await start(h)
      await settled(h, id, 1)
      expect(compacts(h)).toBe(0)

      // Kettu's own reminder is nobody going on in it.
      await h.sessions.sendFromKettu(id, 'reminder')
      await settled(h, id, 2)
      expect(compacts(h)).toBe(0)
      h.sessions.shutdown()
      await h.sessions.flush()

      const restarted = fullHarness()
      await restarted.sessions.load()
      await restarted.sessions.sendFromKettu(id, 'another reminder')
      await settled(restarted, id, 1)
      expect(compacts(restarted)).toBe(0)
      await restarted.sessions.prompt(id, say('one more thing'))
      await vi.waitFor(() => expect(compacts(restarted)).toBe(1))
      await vi.waitFor(() => expect(restarted.sessions.summary(id).status).toBe('ready'))
      await new Promise((resolve) => setTimeout(resolve, 50))
      restarted.sessions.shutdown()
      await restarted.sessions.flush()

      // That someone went on in it outlives a restart too.
      const again = fullHarness()
      await again.sessions.load()
      await again.sessions.sendFromKettu(id, 'last reminder')
      await vi.waitFor(() => expect(compacts(again)).toBe(1))
    })
  }

  it('counts a message of the session that started it, and not a report it gets', async () => {
    const h = fullHarness()
    await h.sessions.load()
    const id = await starts['Bot work']!(h)
    await settled(h, id, 1)

    await h.sessions.queue(id, say('a child is done'), undefined, undefined, undefined, {
      kettu: true,
      from: {
        sessionId: 'child',
        title: 'Child',
        ended: { agent: 'Antigravity', stopReason: 'end_turn' },
      },
    })
    await settled(h, id, 2)
    expect(compacts(h)).toBe(0)

    await h.sessions.sendFromTool(id, 'go on', { sessionId: 'bot-chat', title: 'Bot' }, false)
    await vi.waitFor(() => expect(compacts(h)).toBe(1))
  })

  it('tells a threshold compaction from one the user asked for', async () => {
    const h = fullHarness()
    await h.sessions.load()
    const { id } = await h.sessions.create({ agentId: 'antigravity', projectPath: repo })
    const triggers = async () =>
      (await h.sessions.open(id)).entries.flatMap((entry) =>
        entry.kind === 'compaction' ? [entry.trigger] : [],
      )
    await h.sessions.prompt(id, say('a long turn'))
    await vi.waitFor(async () => expect(await triggers()).toEqual(['threshold']))
    await vi.waitFor(() => expect(h.sessions.summary(id).status).toBe('ready'))

    await h.sessions.prompt(id, say('/compact keep the plan'))
    await vi.waitFor(async () => expect(await triggers()).toEqual(['threshold', 'user']))
    await settled(h, id, 2)

    // Another session's agent asked for this one, so it is neither.
    await h.sessions.sendFromTool(id, '/compact', { sessionId: 'other', title: 'Other' }, false)
    await vi.waitFor(async () => expect(await triggers()).toEqual(['threshold', 'user', undefined]))
  })
})

describe('a session whose agent has no breakdown yet (#10819)', () => {
  it('marks the empty answer with the count it was read for, and asks again only after a pause', async () => {
    const readContext = vi.fn(async (): Promise<ContextBreakdown | null> => null)
    const h = setupHarness({
      hasContext: true,
      readContext,
      onPrompt: async ({ target }) => {
        emitReply(target)
        emitUsage(target, 63_000, 256_000)
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })
    await h.sessions.load()
    const { id } = await h.sessions.create({ agentId: 'antigravity', projectPath: repo })
    await h.sessions.prompt(id, [{ type: 'text', text: 'hello' }])
    const context = async () => (await h.sessions.open(id)).session.context
    await vi.waitFor(async () =>
      expect(await context()).toEqual({
        key: '63000/256000',
        breakdown: null,
        loading: false,
        error: null,
      }),
    )

    // Past the pause it is read again; every other viewer who asks within the next one is not.
    await new Promise((resolve) => setTimeout(resolve, 80))
    readContext.mockClear()
    expect(await h.sessions.context(id)).toBeNull()
    expect(await h.sessions.context(id)).toBeNull()
    expect(await h.sessions.context(id)).toBeNull()
    expect(readContext).toHaveBeenCalledTimes(1)
    await new Promise((resolve) => setTimeout(resolve, 80))
    await h.sessions.context(id)
    expect(readContext).toHaveBeenCalledTimes(2)
  })
})

describe('Antigravity configurable idle auto-compact threshold (#10199)', () => {
  it('triggers at a lowered custom threshold (70%) and ignores usage below it', async () => {
    let usage = 699_999
    const h = setupHarness({
      version: '1.5.16',
      commands: [{ name: 'compact', description: 'Compact' }],
      agents: { antigravity: { autoCompactThreshold: 70 } },
      onPrompt: async ({ text, target }) => {
        if (text === '/compact') {
          emitCompactionCompleted(target, 1_000_000)
          return { stopReason: 'end_turn', tokens: null, models: [] }
        }
        emitReply(target)
        emitUsage(target, usage, 1_000_000)
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })

    await h.sessions.load()
    const created = await h.sessions.create({ agentId: 'antigravity', projectPath: repo })

    await h.sessions.prompt(created.id, [{ type: 'text', text: 'below-70' }])
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(h.sentPrompts).toEqual(['below-70'])

    usage = 700_000
    await h.sessions.prompt(created.id, [{ type: 'text', text: 'at-70' }])
    await vi.waitFor(() => {
      expect(h.sentPrompts).toEqual(['below-70', 'at-70', '/compact'])
    })
  })

  it('triggers at a raised custom threshold (95%) and does not trigger at the default 85%', async () => {
    let usage = 900_000
    const h = setupHarness({
      version: '1.5.16',
      commands: [{ name: 'compact', description: 'Compact' }],
      agents: { antigravity: { autoCompactThreshold: 95 } },
      onPrompt: async ({ text, target }) => {
        if (text === '/compact') {
          emitCompactionCompleted(target, 1_000_000)
          return { stopReason: 'end_turn', tokens: null, models: [] }
        }
        emitReply(target)
        emitUsage(target, usage, 1_000_000)
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })

    await h.sessions.load()
    const created = await h.sessions.create({ agentId: 'antigravity', projectPath: repo })

    await h.sessions.prompt(created.id, [{ type: 'text', text: 'at-90' }])
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(h.sentPrompts).toEqual(['at-90'])

    usage = 950_000
    await h.sessions.prompt(created.id, [{ type: 'text', text: 'at-95' }])
    await vi.waitFor(() => {
      expect(h.sentPrompts).toEqual(['at-90', 'at-95', '/compact'])
    })
  })

  it('does not trigger proactive /compact by default when autoCompactThreshold is omitted, even at 99% usage', async () => {
    const h = setupHarness({
      version: '1.5.16',
      commands: [{ name: 'compact', description: 'Compact' }],
      agents: {},
      onPrompt: async ({ target }) => {
        emitReply(target)
        emitUsage(target, 990_000, 1_000_000)
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })

    await h.sessions.load()
    const created = await h.sessions.create({ agentId: 'antigravity', projectPath: repo })

    await h.sessions.prompt(created.id, [{ type: 'text', text: 'at-99-default-off' }])
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(h.sentPrompts).toEqual(['at-99-default-off'])
  })

  it('does not trigger proactive /compact when turned off (false), even at 99% usage', async () => {
    const h = setupHarness({
      version: '1.5.16',
      commands: [{ name: 'compact', description: 'Compact' }],
      agents: { antigravity: { autoCompactThreshold: false } },
      onPrompt: async ({ target }) => {
        emitReply(target)
        emitUsage(target, 990_000, 1_000_000)
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })

    await h.sessions.load()
    const created = await h.sessions.create({ agentId: 'antigravity', projectPath: repo })

    await h.sessions.prompt(created.id, [{ type: 'text', text: 'at-99-off' }])
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(h.sentPrompts).toEqual(['at-99-off'])
  })

  it('uses post-compact usage after a successful proactive /compact and does not lock out after compacting at 100%', async () => {
    // 1. Compact succeeds at 100% and reports lower post-compact usage (250k) -> next crossing triggers immediately.
    const dropUsageByTurn: Record<string, number> = {
      t1: 1_000_000,
      t2: 860_000,
    }
    const dropped = setupHarness({
      version: '1.5.16',
      commands: [{ name: 'compact', description: 'Compact' }],
      onPrompt: async ({ text, target }) => {
        if (text === '/compact') {
          emitUsage(target, 250_000, 1_000_000)
          return { stopReason: 'end_turn', tokens: null, models: [] }
        }
        emitReply(target)
        emitUsage(target, dropUsageByTurn[text]!, 1_000_000)
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })
    await dropped.sessions.load()
    const s1 = await dropped.sessions.create({ agentId: 'antigravity', projectPath: repo })
    await dropped.sessions.prompt(s1.id, [{ type: 'text', text: 't1' }])
    await vi.waitFor(() => expect(dropped.sentPrompts).toEqual(['t1', '/compact']))
    await new Promise((resolve) => setTimeout(resolve, 30))
    await dropped.sessions.prompt(s1.id, [{ type: 'text', text: 't2' }])
    await vi.waitFor(() =>
      expect(dropped.sentPrompts).toEqual(['t1', '/compact', 't2', '/compact']),
    )

    // 2. Compact succeeds at 100% with pending usage (showCompaction) and Turn 2 lands at 880k:
    //    does NOT compact back-to-back, uses actual 880k baseline, and triggers again at 930k.
    const pendingUsageByTurn: Record<string, number> = {
      p1: 1_000_000,
      p2: 880_000,
      p3: 900_000,
      p4: 930_000,
    }
    const pending = setupHarness({
      version: '1.5.16',
      commands: [{ name: 'compact', description: 'Compact' }],
      onPrompt: async ({ text, target }) => {
        if (text === '/compact') {
          emitCompactionCompleted(target, 1_000_000)
          return { stopReason: 'end_turn', tokens: null, models: [] }
        }
        emitReply(target)
        emitUsage(target, pendingUsageByTurn[text]!, 1_000_000)
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })
    await pending.sessions.load()
    const s2 = await pending.sessions.create({ agentId: 'antigravity', projectPath: repo })
    const runPending = async (text: string) => {
      await pending.sessions.prompt(s2.id, [{ type: 'text', text }])
      await vi.waitFor(() => expect(pending.sessions.summary(s2.id).status).toBe('ready'))
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    await runPending('p1')
    expect(pending.sentPrompts).toEqual(['p1', '/compact'])
    await runPending('p2')
    expect(pending.sentPrompts).toEqual(['p1', '/compact', 'p2'])
    await runPending('p3')
    expect(pending.sentPrompts).toEqual(['p1', '/compact', 'p2', 'p3'])
    await runPending('p4')
    expect(pending.sentPrompts).toEqual(['p1', '/compact', 'p2', 'p3', 'p4', '/compact'])

    // 3. Compact succeeds at 100% and drops only to 900k (still above 85%): cools down from 900k, then triggers at 950k.
    const partialUsageByTurn: Record<string, number> = {
      m1: 1_000_000,
      m2: 910_000,
      m3: 920_000,
      m4: 949_999,
      m5: 950_000,
    }
    const partial = setupHarness({
      version: '1.5.16',
      commands: [{ name: 'compact', description: 'Compact' }],
      onPrompt: async ({ text, target }) => {
        if (text === '/compact') {
          emitUsage(target, 900_000, 1_000_000)
          return { stopReason: 'end_turn', tokens: null, models: [] }
        }
        emitReply(target)
        emitUsage(target, partialUsageByTurn[text]!, 1_000_000)
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })
    await partial.sessions.load()
    const s3 = await partial.sessions.create({ agentId: 'antigravity', projectPath: repo })
    const runPartial = async (text: string) => {
      await partial.sessions.prompt(s3.id, [{ type: 'text', text }])
      await vi.waitFor(() => expect(partial.sessions.summary(s3.id).status).toBe('ready'))
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    await runPartial('m1')
    expect(partial.sentPrompts).toEqual(['m1', '/compact'])
    await runPartial('m2')
    expect(partial.sentPrompts).toEqual(['m1', '/compact', 'm2'])
    await runPartial('m3')
    expect(partial.sentPrompts).toEqual(['m1', '/compact', 'm2', 'm3'])
    await runPartial('m4')
    expect(partial.sentPrompts).toEqual(['m1', '/compact', 'm2', 'm3', 'm4'])
    await runPartial('m5')
    expect(partial.sentPrompts).toEqual(['m1', '/compact', 'm2', 'm3', 'm4', 'm5', '/compact'])

    // 4. Compact FAILS at 100%: still treated as non-reducing and never loops proactively at 100%.
    const failedAtFull = setupHarness({
      version: '1.5.16',
      commands: [{ name: 'compact', description: 'Compact' }],
      onPrompt: async ({ text, target }) => {
        if (text === '/compact') {
          throw new AgentRequestError('agent_error', 'compact failed at 100%')
        }
        emitReply(target)
        emitUsage(target, 1_000_000, 1_000_000)
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })
    await failedAtFull.sessions.load()
    const s4 = await failedAtFull.sessions.create({ agentId: 'antigravity', projectPath: repo })
    for (const label of ['f1', 'f2', 'f3', 'f4', 'f5']) {
      await failedAtFull.sessions.prompt(s4.id, [{ type: 'text', text: label }])
      await vi.waitFor(() => expect(failedAtFull.sessions.summary(s4.id).status).toBe('ready'))
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(failedAtFull.sentPrompts).toEqual(['f1', '/compact', 'f2', 'f3', 'f4', 'f5'])
  })

  it('marks only its own threshold divider failed/cancelled and blocks overlapping background compacts after abort timeout', async () => {
    let releaseFirstCompact!: (result: PromptResult) => void
    let compactCalls = 0
    const h = setupHarness({
      version: '1.5.16',
      commands: [{ name: 'compact', description: 'Compact' }],
      onPrompt: async ({ text, target }) => {
        if (text === '/compact') {
          compactCalls++
          const entryId = `compact-run-${compactCalls}`
          target?.apply({
            patches: [
              {
                op: 'entry.add',
                entry: { kind: 'compaction', id: entryId, status: 'in_progress', summary: '' },
              },
            ],
            effects: [],
          })
          return await new Promise<PromptResult>((resolve) => {
            releaseFirstCompact = resolve
          })
        }
        emitReply(target)
        emitUsage(target, 900_000, 1_000_000)
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })
    await h.sessions.load()
    const { id } = await h.sessions.create({ agentId: 'antigravity', projectPath: repo })
    await h.sessions.prompt(id, [{ type: 'text', text: 'first' }])
    await vi.waitFor(() => expect(compactCalls).toBe(1))

    // Cancel the in-flight compaction via a user prompt while the first /compact refuses to settle
    // until after abortProactiveCompact falls back.
    const nextTurn = h.sessions.prompt(id, [{ type: 'text', text: 'second' }])
    await nextTurn
    await vi.waitFor(() => expect(h.sessions.summary(id).status).toBe('ready'))
    // While the first /compact promise has not settled yet, a second background /compact must not start.
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(compactCalls).toBe(1)

    // Its own divider is cancelled by the time the message goes out, and stays so once it settles.
    const dividers = async () =>
      (await h.sessions.open(id)).entries.filter((entry) => entry.kind === 'compaction')
    const cancelled = { id: 'compact-run-1', status: 'cancelled', trigger: 'threshold' }
    expect(await dividers()).toEqual([expect.objectContaining(cancelled)])
    // Agy finished it after all, which the policy hears as it shows: given up on.
    releaseFirstCompact({ stopReason: 'end_turn', tokens: null, models: [] })
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(await dividers()).toEqual([expect.objectContaining(cancelled)])
    const { live } = h.sessions as unknown as {
      live: Map<string, { agyAutoCompact: { lastAttempt: { outcome: string } | null } }>
    }
    expect(live.get(id)!.agyAutoCompact.lastAttempt).toMatchObject({ outcome: 'aborted' })
  })
})
