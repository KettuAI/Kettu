// agy 1.5.9's ACP mode as Kettu reads it: what it takes without declaring, its plan, its titles,
// its tool calls and its hidden sessions, which may be opened and closed but never prompted.

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  agent,
  methods,
  RequestError,
  type AgentContext,
  type SessionUpdate,
  type ToolCallUpdate,
} from '@agentclientprotocol/sdk/unstable'
import { describe, expect, it, vi } from 'vitest'
import { agyConversationDbFile, DEFAULT_AGY_APP_DATA_DIR } from './agy-store'
import { agySwarmDir } from './agy-swarm'
import {
  applyPatches,
  threadEntries,
  threadFromSnapshot,
  type BackgroundTaskView,
  type Patch,
  type ThreadEntry,
  type ThreadState,
} from '@shared/thread'
import {
  AgentRequestError,
  ForkSubagentUnsupportedError,
  optionAnswer,
  RewindPointMissingError,
  RewindUnsupportedError,
  SideQuestionUnsupported,
  type ConnectionHooks,
  type PermissionAnswer,
  type PermissionRequest,
  type SessionTarget,
} from '../connection'
import { isOutOfCredit } from '../out-of-credit'
import { setLocale } from '../i18n'
import { newTurnScope, type MapperEffect } from '../session-updates'
import { AcpConnection, inProcessTransport, type AcpHooks } from './connection'
import { isAgyProcessLostError } from './agy-access'
import {
  isAgyForkInvalidPointError,
  isAgyForkSubagentUnsupportedError,
  isAgyForkUnsupportedError,
} from './agy-fork'
import { AGY_TRANSIENT_NOT_FOUND_CONTINUE_PROMPT } from './agy-not-found-retry'
import { AgyContextEstimator } from './agy-context'
import type { AgyStore } from './agy-subagents'
import { mapConfig } from './mapper'
import edit from './fixtures/agy-edit-request.json'
import requests from './fixtures/agy-permissions.json'
import compacted from './fixtures/agy-compact.json'
import planned from './fixtures/agy-plan.json'
import turns from './fixtures/agy-plan-turns.json'
import recorded from './fixtures/agy-tools.json'

const TIER = { name: 'Google AI Pro', id: 'g1-pro-tier', upgradeUri: 'https://example.com' }

function connect(
  version: string,
  turn?: (client: AgentContext, sessionId: string) => Promise<void>,
  tiers: (typeof TIER | null)[] = [],
  declared = true,
  stopReason: 'end_turn' | 'cancelled' | 'refusal' = 'end_turn',
  extra: Partial<AcpHooks> = {},
) {
  const prompted: string[] = []
  const opened: { method: string; meta: unknown }[] = []
  const closed: string[] = []
  const closedWithMeta: { sessionId: string; meta: unknown }[] = []
  const accounts: string[] = []
  const signIns: (string | null)[] = []
  const configs: { sessionId: string; configId: string; value: unknown }[] = []
  let next = 0
  const app = agent({ name: 'agy-test' })
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, fork: {} },
        auth: { logout: {} },
        _meta: {
          antigravity: { tier: true, ...(declared ? { systemPrompt: { append: true } } : {}) },
        },
      },
      _meta: {
        'sh.kettu/session-args': ['--app-data-dir'],
      },
      agentInfo: { name: 'Antigravity ACP Server', version },
      authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }],
    }))
    .onRequest(methods.agent.session.new, (ctx) => {
      opened.push({ method: 'new', meta: ctx.params._meta })
      const tier = tiers.length > 0 ? tiers.shift()! : TIER
      return { sessionId: `s-${++next}`, _meta: tier ? { antigravity: { tier } } : {} }
    })
    .onRequest(methods.agent.session.fork, (ctx) => {
      opened.push({ method: 'fork', meta: ctx.params._meta })
      return { sessionId: `f-${++next}` }
    })
    .onRequest(methods.agent.session.load, (ctx) => {
      opened.push({ method: 'load', meta: ctx.params._meta })
      return {}
    })
    .onRequest(methods.agent.session.resume, (ctx) => {
      opened.push({ method: 'resume', meta: ctx.params._meta })
      return {}
    })
    .onRequest(methods.agent.session.prompt, async (ctx) => {
      prompted.push(ctx.params.sessionId)
      await turn?.(ctx.client, ctx.params.sessionId)
      return { stopReason }
    })
    .onRequest(methods.agent.session.close, (ctx) => {
      closed.push(ctx.params.sessionId)
      closedWithMeta.push({ sessionId: ctx.params.sessionId, meta: ctx.params._meta })
      return {}
    })
    .onRequest(methods.agent.session.setConfigOption, (ctx) => {
      const { sessionId, configId, value } = ctx.params
      configs.push({ sessionId, configId, value })
      return { configOptions: [agyModes(String(value))] }
    })
  const hooks: ConnectionHooks = {
    traffic: () => {},
    account: (account) => accounts.push(account.label ?? ''),
    signInShown: (method) => signIns.push(method),
    ignored: () => {},
    log: () => {},
  }
  const connection = AcpConnection.connect(inProcessTransport(app), {
    ...hooks,
    agentId: 'antigravity',
    name: 'Google Antigravity',
    ...extra,
  })
  return { connection, prompted, closed, closedWithMeta, accounts, signIns, configs, opened }
}

/** A session's thread, with every permission request allowed once; `files` are the project's. */
function threadTarget(files: Record<string, string> = {}) {
  let thread: ThreadState = threadFromSnapshot({
    session: {
      id: 's',
      agentId: 'antigravity',
      projectPath: '/tmp/agy-probe',
      acpSessionId: 's-1',
      status: 'running',
      title: null,
      config: [],
      commands: [],
      usage: null,
      error: null,
      turnStartedAt: null,
      turnStartUsed: null,
      createdAt: 0,
      updatedAt: 0,
      parentId: null,
      origin: 'user',
      subagent: null,
      routine: null,
      queue: [],
      queuePaused: false,
    },
    entries: [],
    seq: 0,
  })
  let n = 0
  const scope = newTurnScope()
  const asked: string[] = []
  const target: SessionTarget = {
    context: () => ({
      thread,
      replaying: false,
      cancelling: false,
      scope,
      now: 5_000,
      nextId: () => `e:${++n}`,
      sessionIdFor: () => null,
    }),
    apply: (output) => {
      thread = applyPatches(thread, output.patches)
    },
    requestPermission: async (request) => {
      asked.push(request.toolCallId)
      target.apply(request.output)
      return { optionId: 'allow' }
    },
    send: () => {},
    startMode: () => null,
    readProjectFile: async (file) => files[file] ?? null,
  }
  return {
    target,
    asked,
    entries: (): ThreadEntry[] => threadEntries(thread),
    usage: () => thread.session.usage,
  }
}

const update = (sessionId: string, value: unknown) => ({
  sessionId,
  update: value as SessionUpdate,
})

describe("agy's /compact", () => {
  // agy 1.5.9 says nothing of a compaction over ACP: its turn is a usage_update and end_turn.
  async function compactTurn(
    version: string,
    text: string,
    stopReason: 'end_turn' | 'cancelled' = 'end_turn',
  ) {
    const { connection } = connect(
      version,
      async (client, sessionId) => {
        for (const value of compacted.updates) {
          await client.notify(methods.client.session.update, update(sessionId, value))
        }
      },
      [],
      true,
      stopReason,
    )
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/tmp/agy-probe')
    const thread = threadTarget()
    connection.register(sessionId, thread.target)
    await connection.prompt(sessionId, [{ type: 'text', text }])
    return thread
  }
  const dividers = (entries: ThreadEntry[]) =>
    entries.filter((entry) => entry.kind === 'compaction')

  it('adds the divider every agent gets when the turn that sent it ends', async () => {
    const { entries, usage, target } = await compactTurn('1.5.9', compacted.prompt[0]!.text)
    expect(dividers(entries())).toEqual([
      { kind: 'compaction', id: expect.stringMatching(/^c:/), status: 'completed', summary: '' },
    ])
    // Post-compaction state must transition to pending instead of showing pre-compaction tokens.
    expect(usage()).toMatchObject({ used: 0, size: 1_048_576, pending: true })
    expect(target.context().thread.session.lastRequest).toBeNull()
    expect(target.context().thread.session.context?.breakdown ?? null).toBeNull()
  })

  it('does so with summarization instructions, which agy takes after the command', async () => {
    const { entries } = await compactTurn('1.5.9', '/compact keep the open questions')
    expect(dividers(entries())).toHaveLength(1)
  })

  it('adds none for another message, a command that only starts like it, or a turn that did not end', async () => {
    for (const text of ['go on', 'run /compact now', '/compactor', '/plan']) {
      expect(dividers((await compactTurn('1.5.9', text)).entries()), text).toEqual([])
    }
    // The host ends the divider of a turn that was stopped, which shows as cancelled.
    const stopped = await runningCompact('cancelled')
    expect(await stopped.end()).toMatchObject([{ status: 'in_progress' }])
    expect(stopped.thread.usage()).toEqual(stopped.usage)
  })

  /** Sends `/compact` to an agy that is silent until `finish`, once its divider shows as running. */
  async function runningCompact(stopReason?: 'end_turn' | 'cancelled' | 'refusal') {
    let finish!: () => void
    const silent = new Promise<void>((resolve) => (finish = resolve))
    const { connection } = connect('1.5.9', () => silent, [], true, stopReason)
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/tmp/agy-probe')
    const thread = threadTarget()
    connection.register(sessionId, thread.target)
    const turn = connection.prompt(sessionId, [{ type: 'text', text: '/compact' }])
    const shown = () => dividers(thread.entries())
    await vi.waitFor(() => expect(shown()).toMatchObject([{ status: 'in_progress' }]))
    const usage = thread.usage()
    const end = async () => {
      finish()
      await turn
      return shown()
    }
    return { connection, sessionId, thread, usage, end }
  }

  it('shows it as running from the start, and as failed when agy ends it for another reason', async () => {
    expect(await (await runningCompact()).end()).toMatchObject([{ status: 'completed' }])
    const refused = await runningCompact('refusal')
    expect(await refused.end()).toMatchObject([{ status: 'failed' }])
    expect(refused.thread.usage()).toEqual(refused.usage)
    // One that Kettu does not know ends the turn as usual, and its compaction with it.
    const unknown = await runningCompact('paused' as 'end_turn')
    expect(await unknown.end()).toMatchObject([{ status: 'completed' }])
  })

  it('ends it when agy is done as soon as it takes the command', async () => {
    let answer!: () => void
    const first = new Promise<void>((resolve) => (answer = resolve))
    let prompts = 0
    const { connection } = connect('1.5.18', async () => {
      if (++prompts === 1) await first
      else answer()
    })
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/tmp/agy-probe')
    const thread = threadTarget()
    connection.register(sessionId, thread.target)
    const usage = { used: 9, size: 10, cost: null, tokens: null }
    thread.target.apply({ patches: [{ op: 'session.update', changes: { usage } }], effects: [] })
    const turn = connection.prompt(sessionId, [{ type: 'text', text: 'go on' }])
    await vi.waitFor(() => expect(prompts).toBe(1))
    await connection.steer(sessionId, [{ type: 'text', text: '/compact' }])
    await turn
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(dividers(thread.entries())).toMatchObject([{ status: 'completed' }])
    expect(thread.usage()).toEqual({ ...usage, used: 0, pending: true })
  })

  it('leaves the next turn alone when agy takes a command only after its own ended', async () => {
    const ends: (() => void)[] = []
    const { connection } = connect('1.5.18', async (client, id) => {
      // A prompt that comes meanwhile answers the one before it.
      ends.at(-1)?.()
      const end = new Promise<void>((resolve) => ends.push(resolve))
      if (ends.length === 3) {
        const notice = { sessionUpdate: 'notice', severity: 'error', title: 'Out of quota' }
        await client.notify(
          methods.client.session.update,
          update(id, { ...notice, description: 'Try later.' } as unknown as SessionUpdate),
        )
      }
      await end
    })
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/tmp/agy-probe')
    const thread = threadTarget()
    connection.register(sessionId, thread.target)
    const first = connection.prompt(sessionId, [{ type: 'text', text: 'go on' }])
    await vi.waitFor(() => expect(ends).toHaveLength(1))
    const inner = connection as unknown as {
      chains: Map<string, { steer(send: () => Promise<unknown>): Promise<string> }>
      agyWait: { generationOf(sessionId: string): number }
    }
    const chain = inner.chains.get(sessionId)!
    const take = chain.steer.bind(chain)
    let tell!: () => void
    const told = new Promise<void>((resolve) => (tell = resolve))
    chain.steer = async (send) => {
      const outcome = await take(send)
      await told
      return outcome
    }
    const steered = connection.steer(sessionId, [{ type: 'text', text: '/compact' }])
    await vi.waitFor(() => expect(ends).toHaveLength(2))
    ends[1]!()
    await first
    const next = [{ type: 'text' as const, text: 'next' }]
    const second = connection.prompt(sessionId, next).catch((error: unknown) => error)
    await vi.waitFor(() => expect(thread.entries().at(-1)).toMatchObject({ kind: 'notice' }))
    const generation = inner.agyWait.generationOf(sessionId)
    tell()
    expect(await steered).toBe('injected')
    expect(inner.agyWait.generationOf(sessionId)).toBe(generation)
    await new Promise((resolve) => setTimeout(resolve, 10))
    ends[2]!()
    // It still fails for the notice it got meanwhile.
    expect(await second).toMatchObject({ message: expect.stringContaining('Out of quota') })
    expect(dividers(thread.entries())).toEqual([])
  })

  it('shows none that agy never took because the connection closed', async () => {
    const { connection } = connect('1.5.18', () => new Promise<void>(() => {}))
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/tmp/agy-probe')
    const thread = threadTarget()
    connection.register(sessionId, thread.target)
    const turn = connection.prompt(sessionId, text('go on')).catch(() => 'failed')
    const steered = connection.steer(sessionId, text('/compact')).catch(() => 'failed')
    await new Promise((resolve) => setTimeout(resolve, 20))
    connection.close()
    await Promise.all([turn, steered])
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(dividers(thread.entries())).toEqual([])
  })

  it('ends the divider of one that fails, and a second try has its own', async () => {
    let prompts = 0
    const { connection } = connect('1.5.9', async () => {
      await new Promise((resolve) => setTimeout(resolve, 100))
      if (++prompts === 1) throw new Error('agy broke')
    })
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/tmp/agy-probe')
    const thread = threadTarget()
    connection.register(sessionId, thread.target)
    await expect(connection.prompt(sessionId, text('/compact'))).rejects.toThrow()
    expect(dividers(thread.entries())).toMatchObject([{ status: 'failed' }])
    await connection.prompt(sessionId, text('/compact'))
    const tried = dividers(thread.entries()).map((entry) => entry.status)
    expect(tried).toEqual(['failed', 'completed'])

    // One that was stopped shows as cancelled, which the host does.
    prompts = 0
    const stopped = connection.prompt(sessionId, text('/compact')).catch(() => 'failed')
    await vi.waitFor(() => expect(dividers(thread.entries())).toHaveLength(3))
    await connection.cancel(sessionId)
    expect(await stopped).toBe('failed')
    expect(dividers(thread.entries())[2]).toMatchObject({ status: 'in_progress' })
  })

  it('leaves a divider that still runs alone when another message ends', async () => {
    const { connection } = connect('1.5.9')
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/tmp/agy-probe')
    const thread = threadTarget()
    connection.register(sessionId, thread.target)
    const entry: ThreadEntry = { kind: 'compaction', id: 'c:1', status: 'in_progress', summary: '' }
    thread.target.apply({ patches: [{ op: 'entry.add', entry }], effects: [] })
    await connection.prompt(sessionId, [{ type: 'text', text: 'go on' }])
    expect(dividers(thread.entries())).toEqual([entry])
  })

  it('ends it when agy was done just before it was stopped', async () => {
    const late = await runningCompact()
    await late.connection.cancel(late.sessionId)
    expect(await late.end()).toMatchObject([{ status: 'completed' }])
  })

  it('has ended it before anything else of its turn, such as its plan, is read', async () => {
    const ends: (() => void)[] = []
    const { connection } = connect(
      '1.5.18',
      () => new Promise<void>((resolve) => ends.push(resolve)),
    )
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/tmp/agy-probe')
    const thread = threadTarget()
    connection.register(sessionId, thread.target)
    let read!: () => void
    const plan = new Promise<void>((resolve) => (read = resolve))
    const showPlan = vi.fn(() => plan)
    Object.assign(connection, { showPlan })
    const shown = () => dividers(thread.entries()).map((entry) => entry.status)
    const first = connection.prompt(sessionId, text('/compact'))
    await vi.waitFor(() => expect(ends).toHaveLength(1))
    ends[0]!()
    await vi.waitFor(() => expect(showPlan).toHaveBeenCalled())
    expect(shown()).toEqual(['completed'])
    // The next one starts meanwhile, and is not the first one's to end.
    const second = connection.prompt(sessionId, text('/compact'))
    await vi.waitFor(() => expect(ends).toHaveLength(2))
    read()
    await first
    expect(shown()).toEqual(['completed', 'in_progress'])
    ends[1]!()
    await second
    expect(shown()).toEqual(['completed', 'completed'])
  })

  it('ends no other one when agy is done only after the host gave up on it', async () => {
    const ends: (() => void)[] = []
    const { connection } = connect(
      '1.5.9',
      () => new Promise<void>((resolve) => ends.push(resolve)),
    )
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/tmp/agy-probe')
    const thread = threadTarget()
    connection.register(sessionId, thread.target)
    const compact = () => connection.prompt(sessionId, [{ type: 'text', text: '/compact' }])
    const shown = () => dividers(thread.entries()).map((entry) => entry.status)
    /** Stops the last one, whose divider the host marks once it waited long enough. */
    const giveUp = async () => {
      await connection.cancel(sessionId)
      const { id } = dividers(thread.entries()).at(-1)!
      const patch: Patch = { op: 'entry.update', id, changes: { status: 'cancelled' } }
      thread.target.apply({ patches: [patch], effects: [] })
    }
    const first = compact()
    await vi.waitFor(() => expect(shown()).toEqual(['in_progress']))
    await giveUp()
    const second = compact()
    await vi.waitFor(() => expect(shown()).toEqual(['cancelled', 'in_progress']))
    ends[0]!()
    await first
    expect(shown()).toEqual(['cancelled', 'in_progress'])
    await giveUp()
    ends[1]!()
    await second
    expect(shown()).toEqual(['cancelled', 'cancelled'])
  })

  it('adds none on a version it was not checked on', async () => {
    const { entries } = await compactTurn('1.5.8', '/compact')
    expect(dividers(entries())).toEqual([])
  })

  it('replays bare /compact as a compaction divider with pending usage instead of a user bubble, and keeps /compact <args> with a divider', async () => {
    const replayedUpdates: unknown[] = []
    const app = agent({ name: 'agy-replay-compact-test' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, fork: {} },
          _meta: { antigravity: { tier: true, systemPrompt: { append: true } } },
        },
        agentInfo: { name: 'Antigravity ACP Server', version: '1.6.5' },
        authMethods: [],
      }))
      .onRequest(methods.agent.session.load, async (ctx) => {
        for (const value of replayedUpdates) {
          await ctx.client.notify(
            methods.client.session.update,
            update(ctx.params.sessionId, value),
          )
        }
        return {}
      })
    const connection = AcpConnection.connect(inProcessTransport(app), {
      agentId: 'antigravity',
      name: 'Antigravity',
      log: () => {},
      ignored: () => {},
      traffic: () => {},
      account: () => {},
    })
    await connection.initialize('1.0.0')

    // Case 1: Turn 1 + bare /compact + stale trailing pre-compact usage_update -> compaction divider,
    // no `/compact` user bubble, and usage stays pending instead of displaying stale 47%.
    let replaying = true
    const target1 = threadTarget()
    const origCtx1 = target1.target.context.bind(target1.target)
    target1.target.context = () => ({ ...origCtx1(), replaying })
    connection.register('s-replay-1', target1.target)
    replayedUpdates.splice(
      0,
      replayedUpdates.length,
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'First question' } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'First answer' } },
      {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: '/compact' },
      },
      { sessionUpdate: 'usage_update', used: 492_000, size: 1_048_576 },
    )
    await connection.loadSession('s-replay-1', '/tmp/agy-probe')
    replaying = false
    expect(target1.entries().map((entry) => entry.kind)).toEqual(['user', 'agent', 'compaction'])
    expect(target1.entries()[2]).toMatchObject({
      kind: 'compaction',
      status: 'completed',
      summary: '',
    })
    expect(target1.usage()).toMatchObject({ used: 0, size: 1_048_576, pending: true })

    // Case 2: `/compact <instructions>` keeps the user prompt AND emits a compaction divider,
    // and a subsequent turn clears pending usage so the final usage_update displays normally.
    replaying = true
    const target2 = threadTarget()
    const origCtx2 = target2.target.context.bind(target2.target)
    target2.target.context = () => ({ ...origCtx2(), replaying })
    connection.register('s-replay-2', target2.target)
    replayedUpdates.splice(
      0,
      replayedUpdates.length,
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Turn 1' } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Reply 1' } },
      {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: '/compact keep auth details' },
      },
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Turn 2' } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Reply 2' } },
      { sessionUpdate: 'usage_update', used: 80_000, size: 1_048_576 },
    )
    await connection.loadSession('s-replay-2', '/tmp/agy-probe')
    replaying = false
    expect(target2.entries().map((entry) => entry.kind)).toEqual([
      'user',
      'agent',
      'user',
      'compaction',
      'user',
      'agent',
    ])
    expect(target2.usage()).toMatchObject({ used: 80_000, size: 1_048_576 })
    expect(target2.usage()?.pending).toBeUndefined()

    // Case 3: the session is read again, with another one in it, and shows each.
    replaying = true
    const target3 = threadTarget()
    const origCtx3 = target3.target.context.bind(target3.target)
    target3.target.context = () => ({ ...origCtx3(), replaying })
    connection.register('s-replay-2', target3.target)
    replayedUpdates.push(
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '/compact again' } },
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Turn 3' } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Reply 3' } },
    )
    await connection.loadSession('s-replay-2', '/tmp/agy-probe')
    replaying = false
    expect(target3.entries().map((entry) => entry.kind)).toEqual([
      ...target2.entries().map((entry) => entry.kind),
      'user',
      'compaction',
      'user',
      'agent',
    ])
    connection.close()
  })
})

describe("agy's tool calls", () => {
  it('show commands, their output, files and diffs, and hide what Kettu shows itself', async () => {
    const { connection } = connect('1.5.9', async (client, sessionId) => {
      for (const value of recorded) {
        await client.notify(methods.client.session.update, update(sessionId, value))
      }
    })
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/tmp/agy-probe')
    const { target, entries } = threadTarget()
    connection.register(sessionId, target)
    await connection.prompt(sessionId, [{ type: 'text', text: 'go' }])

    const rows = entries().map((entry) => {
      if (entry.kind !== 'tool') return entry.kind
      const { title, toolKind, status, content, locations, rawInput, description } = entry
      return { title, toolKind, status, content, locations, rawInput, description }
    })
    expect(rows).toEqual([
      {
        title: 'echo hi',
        toolKind: 'execute',
        status: 'completed',
        content: [{ type: 'markdown', markdown: '```\nhi\n```' }],
        locations: [],
        rawInput: 'echo hi',
        description: 'Echo hi',
      },
      {
        title: 'File README.md',
        toolKind: 'read',
        status: 'completed',
        content: [],
        locations: [{ path: '/tmp/agy-probe/ws4/README.md' }],
        rawInput: '{\n  "Path": "/tmp/agy-probe/ws4/README.md"\n}',
        description: undefined,
      },
      {
        title: 'grep -rn "hello" .',
        toolKind: 'execute',
        status: 'completed',
        content: [{ type: 'markdown', markdown: '```\n./README.md:2:hello world\n```' }],
        locations: [],
        rawInput: 'grep -rn "hello" .',
        description: 'Search for hello',
      },
      expect.objectContaining({
        title: 'File README.md',
        toolKind: 'edit',
        status: 'completed',
        content: [
          {
            type: 'diff',
            path: '/tmp/agy-probe/ws4/README.md',
            oldText: '# probe\nhello world\n',
            newText: '# probe\ngoodbye world\n',
          },
        ],
      }),
      // A command that exits non-zero fails, as Claude Code's and Codex's do.
      expect.objectContaining({
        title: 'ls /nonexistent-kettu',
        status: 'failed',
        content: [
          {
            type: 'markdown',
            markdown: '```\nls: /nonexistent-kettu: No such file or directory\n```',
          },
        ],
        rawInput: 'ls /nonexistent-kettu',
      }),
      expect.objectContaining({
        title: 'true',
        status: 'completed',
        content: [],
        rawInput: 'true',
      }),
      expect.objectContaining({ title: 'File .', toolKind: 'read', status: 'failed' }),
      expect.objectContaining({ title: 'File notes.txt', toolKind: 'edit', status: 'completed' }),
      // The plan shows in the top bar; a memory write that failed wrote nothing, so it keeps a row.
      // Kettu's tools take the names Claude Code gives them.
      expect.objectContaining({ title: 'mcp__kettu__remember', status: 'failed' }),
      expect.objectContaining({ title: 'mcp__kettu__list_sessions', status: 'completed' }),
    ])
    connection.close()
  })

  it('keep the row of a Kettu call that asked for permission', async () => {
    const call = recorded.find((value) => value.name === 'mcp_kettu_set_plan')!
    const { connection } = connect('1.5.9', async (client, sessionId) => {
      await client.notify(methods.client.session.update, update(sessionId, call))
      await client.request(methods.client.session.requestPermission, {
        sessionId,
        toolCall: { ...call, status: 'pending' } as ToolCallUpdate,
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      })
      await client.notify(
        methods.client.session.update,
        update(sessionId, { ...call, sessionUpdate: 'tool_call_update', status: 'completed' }),
      )
    })
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/tmp/agy-probe')
    const { target, entries } = threadTarget()
    connection.register(sessionId, target)
    await connection.prompt(sessionId, [{ type: 'text', text: 'go' }])

    expect(entries()).toEqual([
      expect.objectContaining({
        kind: 'tool',
        title: 'mcp__kettu__set_plan',
        status: 'completed',
      }),
    ])
    connection.close()
  })

  it('passes shell: powershell on Windows permission requests unless SHELL is POSIX', async () => {
    const execCall: ToolCallUpdate = {
      toolCallId: 'cmd-win-1',
      title: 'Get-ChildItem src',
      kind: 'execute',
      status: 'pending',
      rawInput: { command: 'Get-ChildItem src' },
    }
    const runWith = async (env: Record<string, string>) => {
      const seen: PermissionRequest[] = []
      const { connection } = connect(
        '1.5.9',
        async (client, sessionId) => {
          await client.request(methods.client.session.requestPermission, {
            sessionId,
            toolCall: execCall,
            options: [
              { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
              { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
            ],
          })
        },
        [],
        true,
        'end_turn',
        { platform: 'win32', env },
      )
      await connection.initialize('1.0.0')
      const { sessionId } = await connection.newSession('C:\\project')
      const { target } = threadTarget()
      target.requestPermission = async (request) => {
        seen.push(request)
        return { optionId: 'allow' }
      }
      connection.register(sessionId, target)
      await connection.prompt(sessionId, [{ type: 'text', text: 'list' }])
      connection.close()
      return seen[0]
    }

    expect((await runWith({}))?.shell).toBe('powershell')
    expect(
      (await runWith({ SHELL: 'C:\\Program Files\\Git\\bin\\bash.exe' }))?.shell,
    ).toBeUndefined()
  })
})

describe("agy's Plan mode", () => {
  it('shows no row for the files agy keeps in its own folder, such as its plan', async () => {
    const { connection } = connect('1.5.9', async (client, sessionId) => {
      for (const value of planned) {
        await client.notify(methods.client.session.update, update(sessionId, value))
      }
    })
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/tmp/agy-probe/plan')
    const { target, entries } = threadTarget()
    connection.register(sessionId, target)
    await connection.prompt(sessionId, [{ type: 'text', text: 'go' }])

    expect(entries().map((entry) => (entry.kind === 'tool' ? entry.title : entry.kind))).toEqual([
      'mcp__kettu__list_sessions',
      'ls -la',
      'File README.md',
      'git status && git log -n 5',
    ])
    connection.close()
  })
})

/** agy's mode option as its `session/new` sends it, set to `mode`. */
function agyModes(mode: string) {
  return {
    id: 'mode',
    name: 'Mode',
    category: 'mode',
    type: 'select' as const,
    currentValue: mode,
    options: [
      { value: 'default', name: 'Default', description: 'Ask before edits and commands.' },
      { value: 'accept-edits', name: 'Accept edits', description: 'Approve file edits.' },
      { value: 'auto', name: 'Auto', description: 'Approve edits and safe commands.' },
      { value: 'plan', name: 'Plan', description: 'Plan carefully before executing a task.' },
    ],
  }
}

type Recorded = { update: unknown } | { ask: { toolCall: unknown; options: unknown } }
const PLAN_TURNS = turns.turns as Recorded[][]

/**
 * agy in Plan mode playing the recorded turns in order, one a prompt: its plan, the plan it
 * rewrote after a note, then the build with its walkthrough. Each file it writes is kept as on disk.
 */
function planSession(version: string, mode: string, answer: PermissionAnswer, from = 0) {
  const files = new Map<string, string>()
  const events: string[] = []
  const approvals: string[] = []
  const queue = PLAN_TURNS.slice(from)
  const agy = connect(version, async (client, sessionId) => {
    for (const event of queue.shift() ?? []) {
      const value = JSON.parse(JSON.stringify(event).replaceAll(turns.sessionId, sessionId))
      if ('ask' in value) {
        await client.request(methods.client.session.requestPermission, {
          sessionId,
          toolCall: value.ask.toolCall,
          options: value.ask.options,
        })
        continue
      }
      const input = value.update.rawInput
      if (value.update.status === 'completed' && typeof input?.Content === 'string') {
        files.set(input.Path, input.Content)
      }
      await client.notify(methods.client.session.update, update(sessionId, value.update))
    }
  })
  const base = threadTarget()
  let thread: ThreadState = base.target.context().thread
  thread = applyPatches(thread, [
    { op: 'session.update', changes: { config: mapConfig([agyModes(mode)], null) } },
  ])
  const plans: PermissionRequest[] = []
  const target: SessionTarget = {
    ...base.target,
    context: () => ({ ...base.target.context(), thread }),
    apply: (output) => {
      thread = applyPatches(thread, output.patches)
    },
    requestPermission: async (request) => {
      target.apply(request.output)
      if (request.plan === undefined) return { optionId: 'allow' }
      plans.push(request)
      const picked = optionAnswer(answer)
      if (picked !== 'cancelled') {
        const kind = request.options.find((option) => option.id === picked.optionId)!.kind
        target.apply({
          patches: [
            {
              op: 'entry.update',
              id: request.toolEntryId,
              changes: { permissionResult: { optionId: picked.optionId, kind } },
            },
          ],
          effects: [],
        })
      }
      return answer
    },
    send: (text, options) => {
      events.push(`send ${text}`)
      if (options?.approval) approvals.push(text)
    },
    readAgentFile: async (file) => files.get(file) ?? null,
  }
  return {
    ...agy,
    target,
    plans,
    events,
    approvals,
    files,
    mode: () => thread.session.config.find((option) => option.id === 'mode')?.value,
    entries: () => threadEntries(thread),
  }
}

const PLAN_FILE = (sessionId: string) =>
  `/Users/me/.gemini/antigravity-cli/brain/${sessionId}/implementation_plan.md`

async function openPlanSession(session: ReturnType<typeof planSession>) {
  await session.connection.initialize('1.0.0')
  const { sessionId } = await session.connection.newSession('/tmp/agy-probe/plan')
  session.connection.register(sessionId, session.target)
  return sessionId
}

describe("agy's plans in Plan mode", () => {
  it('end a Plan mode turn in a plan card with the plan file agy wrote', async () => {
    const session = planSession('1.5.9', 'accept-edits', 'cancelled')
    const sessionId = await openPlanSession(session)
    // Entering Plan mode from Accept edits, which the card then builds in by default.
    await session.connection.setConfigOption(sessionId, 'mode', 'plan')
    session.target.apply({
      patches: [{ op: 'session.update', changes: { config: mapConfig([agyModes('plan')], null) } }],
      effects: [],
    })
    await session.connection.prompt(sessionId, [{ type: 'text', text: 'Add add(a, b)' }])

    await vi.waitFor(() => expect(session.plans).toHaveLength(1))
    const [request] = session.plans
    const markdown = session.files.get(PLAN_FILE(sessionId))!
    expect(markdown).toMatch(/^# Implementation Plan/)
    expect(request!.plan).toBe(markdown)
    expect(
      request!.options.map(({ id, kind, preferred, note }) => ({ id, kind, preferred, note })),
    ).toEqual([
      { id: 'exit-plan-default', kind: 'allow_once', preferred: undefined, note: undefined },
      { id: 'exit-plan-accept-edits', kind: 'allow_once', preferred: true, note: undefined },
      { id: 'exit-plan-auto', kind: 'allow_once', preferred: undefined, note: undefined },
      { id: 'keep_planning', kind: 'reject_once', preferred: undefined, note: true },
    ])
    expect(request!.options.slice(0, 3).map((option) => option.name)).toEqual([
      'Default',
      'Accept edits',
      'Auto',
    ])
    const entry = session.entries().find((e) => e.id === request!.toolEntryId)
    expect(entry).toMatchObject({
      kind: 'tool',
      planVersion: 1,
      content: [{ type: 'markdown', markdown }],
    })
    // The card follows agy's reply, which asks for the review.
    expect(session.entries().at(-1)?.id).toBe(request!.toolEntryId)
    session.connection.close()
  })

  it('gives no card outside Plan mode, for a file not marked for review or before 1.5.9', async () => {
    const outside = planSession('1.5.9', 'default', 'cancelled')
    const a = await openPlanSession(outside)
    await outside.connection.prompt(a, [{ type: 'text', text: 'go' }])

    const walkthrough = planSession('1.5.9', 'plan', 'cancelled', 2)
    const b = await openPlanSession(walkthrough)
    await walkthrough.connection.prompt(b, [{ type: 'text', text: 'go' }])

    const older = planSession('1.5.8', 'plan', 'cancelled')
    const c = await openPlanSession(older)
    await older.connection.prompt(c, [{ type: 'text', text: 'go' }])

    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(walkthrough.files.size).toBe(1)
    for (const session of [outside, walkthrough, older]) {
      expect(session.plans).toEqual([])
      expect(session.entries().some((e) => e.kind === 'tool' && e.planVersion)).toBe(false)
      session.connection.close()
    }
  })

  it("builds in the chosen mode, then sends what agy's own terminal sends", async () => {
    const session = planSession('1.5.9', 'plan', { optionId: 'exit-plan-auto' })
    const sessionId = await openPlanSession(session)
    await session.connection.prompt(sessionId, [{ type: 'text', text: 'Add add(a, b)' }])

    await vi.waitFor(() => expect(session.events).toHaveLength(1))
    // 托管 Auto 模式下退出 Plan 时底层切回 default，由 Kettu 接管 Auto 审批；界面展示仍为 auto。
    expect(session.configs).toEqual([{ sessionId, configId: 'mode', value: 'default' }])
    expect(session.mode()).toBe('auto')
    expect(session.events).toEqual(['send [Approved] implementation_plan.md'])
    expect(session.approvals).toEqual(['[Approved] implementation_plan.md'])
    session.connection.close()
  })

  it('keeps planning in Plan mode with the note, and numbers the plan agy rewrites', async () => {
    const note = 'Name it plus instead of add, and add a JSDoc comment.'
    const session = planSession('1.5.9', 'plan', { optionId: 'keep_planning', note })
    const sessionId = await openPlanSession(session)
    await session.connection.prompt(sessionId, [{ type: 'text', text: 'Add add(a, b)' }])
    await vi.waitFor(() => expect(session.events).toEqual([`send ${note}`]))
    expect(session.approvals).toEqual([])
    expect(session.configs).toEqual([])
    expect(session.mode()).toBe('plan')

    await session.connection.prompt(sessionId, [{ type: 'text', text: note }])
    await vi.waitFor(() => expect(session.plans).toHaveLength(2))
    const second = session.plans[1]!
    expect(second.plan).toBe(session.files.get(PLAN_FILE(sessionId)))
    expect(second.plan).toContain('plus')
    expect(second.toolEntryId).not.toBe(session.plans[0]!.toolEntryId)
    const entry = session.entries().find((e) => e.id === second.toolEntryId)
    expect(entry).toMatchObject({ kind: 'tool', planVersion: 2 })
    session.connection.close()
  })

  it('cancels a deferred plan proposal timer when cancel runs right after turn completion (#7023)', async () => {
    const session = planSession('1.5.9', 'plan', 'cancelled')
    const sessionId = await openPlanSession(session)
    await session.connection.prompt(sessionId, [{ type: 'text', text: 'Add add(a, b)' }])
    await session.connection.cancel(sessionId)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(session.plans).toEqual([])
    session.connection.close()
  })
})

describe("agy's permission requests", () => {
  it("allow Kettu's pre-approved tools once without a card, and ask for any other", async () => {
    const [plan, remember, list] = requests
    const command = recorded[0]!
    const answers: unknown[] = []
    const { connection } = connect('1.5.9', async (client, sessionId) => {
      const ask = async (toolCall: { toolCallId: string }, options: unknown[]) => {
        const progress = { ...toolCall, status: 'in_progress' }
        await client.notify(methods.client.session.update, update(sessionId, progress))
        const params = { sessionId, toolCall, options } as never
        answers.push(await client.request(methods.client.session.requestPermission, params))
        const done = { ...toolCall, sessionUpdate: 'tool_call_update', status: 'completed' }
        await client.notify(methods.client.session.update, update(sessionId, done))
      }
      await ask(plan!.toolCall, plan!.options)
      await ask(list!.toolCall, list!.options)
      await ask(remember!.toolCall, remember!.options)
      await ask(command, plan!.options)
    })
    await connection.initialize('1.0.0')
    // The set Claude Code and Codex are given for Kettu's service; here without the memory write.
    const { sessionId } = await connection.newSession('/tmp/agy-probe', {
      mcpServers: [
        {
          type: 'http',
          name: 'kettu',
          url: 'http://127.0.0.1:1/mcp',
          headers: [],
          autoAllow: ['set_plan', 'list_sessions'],
        },
        { type: 'http', name: 'other', url: 'http://127.0.0.1:2/mcp', headers: [], autoAllow: [] },
      ],
    })
    const { target, asked, entries } = threadTarget()
    connection.register(sessionId, target)
    await connection.prompt(sessionId, [{ type: 'text', text: 'go' }])

    expect(answers).toEqual([
      { outcome: { outcome: 'selected', optionId: 'allow' } },
      { outcome: { outcome: 'selected', optionId: 'allow' } },
      { outcome: { outcome: 'selected', optionId: 'allow' } },
      { outcome: { outcome: 'selected', optionId: 'allow' } },
    ])
    // Only the memory write outside the set and the command waited for the user.
    expect(asked).toEqual([remember!.toolCall.toolCallId, command.toolCallId])
    expect(entries().map((entry) => (entry.kind === 'tool' ? entry.title : entry.kind))).toEqual([
      'mcp__kettu__list_sessions',
      'mcp__kettu__remember',
      'echo hi',
    ])
    connection.close()
  })

  it('auto-allows reversible Kettu MCP tools and safe terminal_run in Auto mode while asking for irreversible ones', async () => {
    const OPTIONS = [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
    ]
    const directCall = (toolCallId: string, name: string, rawInput: Record<string, unknown>) => ({
      sessionUpdate: 'tool_call',
      toolCallId,
      name,
      args: rawInput,
      status: 'pending',
      kind: 'other',
      title: `Run ${name}`,
      rawInput,
    })

    const calls = [
      directCall('c-create', 'mcp_kettu_create_artifact', { title: 'Demo' }),
      gatewayCall('c-update', 'update_artifact', { id: 'a1', title: 'Demo 2' }),
      directCall('c-nav', 'mcp_kettu_browser_navigate', { url: 'http://localhost:5173' }),
      gatewayCall('c-tap', 'device_tap', { deviceId: 'ios-sim:1', ref: '@e1' }),
      gatewayCall('c-stop', 'terminal_stop', { terminalId: 't1' }),
      gatewayCall('c-safe-cmd', 'terminal_run', { command: 'pnpm dev' }),
      // 以下均为不可回滚或外部/高危操作，在 Auto 模式下仍必须询问用户。
      gatewayCall('c-delete', 'delete_artifact', { id: 'a1' }),
      gatewayCall('c-rm', 'terminal_run', { command: 'rm -rf /tmp/demo' }),
      gatewayCall('c-push', 'terminal_run', { command: 'git push origin main' }),
      gatewayCall('c-input', 'terminal_input', { terminalId: 't1', text: 'y', enter: true }),
      gatewayCall('c-click', 'computer_click', { pid: 1, window_id: 1, x: 10, y: 10 }),
      directCall('c-ext', 'mcp_github_push_files', { owner: 'a', repo: 'b' }),
    ]

    async function runInMode(mode: 'default' | 'auto') {
      const { connection } = connect('1.5.16', async (client, sessionId) => {
        for (const call of calls) {
          await client.notify(methods.client.session.update, update(sessionId, call))
          await client.request(methods.client.session.requestPermission, {
            sessionId,
            toolCall: call,
            options: OPTIONS,
          } as never)
          await client.notify(
            methods.client.session.update,
            update(sessionId, { ...call, sessionUpdate: 'tool_call_update', status: 'completed' }),
          )
        }
      })
      await connection.initialize('1.0.0')
      const { sessionId } = await connection.newSession('/tmp/agy-probe', {
        mcpServers: [
          {
            type: 'http',
            name: 'kettu',
            url: 'http://127.0.0.1:1/mcp',
            headers: [],
            autoAllow: ['set_plan', 'read_kettu_guide'],
            autoModeAllow: [
              'create_artifact',
              'update_artifact',
              'browser_navigate',
              'device_tap',
              'terminal_stop',
            ],
          },
          { type: 'http', name: 'github', url: 'http://127.0.0.1:2/mcp', headers: [] },
        ],
      })
      const { target, asked } = threadTarget()
      target.apply({
        patches: [{ op: 'session.update', changes: { config: mapConfig([agyModes(mode)], null) } }],
        effects: [],
      })
      connection.register(sessionId, target)
      await connection.prompt(sessionId, [{ type: 'text', text: 'go' }])
      connection.close()
      return asked
    }

    // Default 模式下所有写/执行/外部工具都应询问。
    expect(await runInMode('default')).toEqual(calls.map((call) => call.toolCallId))
    // Auto 模式下可回滚 Kettu 工具和安全 terminal_run 自动放行，不可逆与外部工具继续询问。
    expect(await runInMode('auto')).toEqual([
      'c-delete',
      'c-rm',
      'c-push',
      'c-input',
      'c-click',
      'c-ext',
    ])
  })
})

/** A call of Kettu's gateway as agy 1.5.14 sends it, every update repeating its name and input. */
function gatewayCall(toolCallId: string, tool: string, args?: Record<string, unknown>) {
  const rawInput = { tool, ...(args ? { arguments: args } : {}), toolSummary: `Use ${tool}` }
  return {
    sessionUpdate: 'tool_call',
    toolCallId,
    name: 'mcp_kettu_call_kettu_tool',
    args: rawInput,
    status: 'pending',
    kind: 'other',
    title: 'Run mcp_kettu_call_kettu_tool',
    rawInput,
  }
}

describe("agy's calls through Kettu's gateway", () => {
  const OPTIONS = [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
  ]

  async function run(calls: ReturnType<typeof gatewayCall>[], autoAllow: string[]) {
    const answers: unknown[] = []
    const { connection } = connect('1.5.14', async (client, sessionId) => {
      for (const call of calls) {
        await client.notify(methods.client.session.update, update(sessionId, call))
        const params = { sessionId, toolCall: call, options: OPTIONS } as never
        answers.push(await client.request(methods.client.session.requestPermission, params))
        const done = { ...call, sessionUpdate: 'tool_call_update', status: 'completed' }
        await client.notify(methods.client.session.update, update(sessionId, done))
      }
    })
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/tmp/agy-probe', {
      mcpServers: [
        { type: 'http', name: 'kettu', url: 'http://127.0.0.1:1/mcp', headers: [], autoAllow },
      ],
    })
    const { target, asked, entries } = threadTarget()
    connection.register(sessionId, target)
    await connection.prompt(sessionId, [{ type: 'text', text: 'go' }])
    connection.close()
    return { answers, asked, entries: entries() }
  }

  // Allowing the gateway itself would run any tool behind it without the user.
  it('ask, show and hide as the tool they run, and a lookup runs without a card', async () => {
    const list = gatewayCall('c1', 'list_sessions', {})
    const terminal = gatewayCall('c2', 'terminal_run', { command: 'npm test' })
    const lookup = gatewayCall('c3', 'device_tap')
    const plan = gatewayCall('c4', 'set_plan', { steps: [{ content: 'A', status: 'pending' }] })
    const { answers, asked, entries } = await run(
      [list, terminal, lookup, plan],
      ['set_plan', 'list_sessions', 'read_kettu_guide'],
    )
    expect(answers).toEqual(Array(4).fill({ outcome: { outcome: 'selected', optionId: 'allow' } }))
    expect(asked).toEqual(['c2'])
    const rows = entries.map((entry) =>
      entry.kind === 'tool' ? { title: entry.title, input: entry.rawInput } : entry.kind,
    )
    // The plan shows in the top bar, as a direct call of it does.
    expect(rows).toEqual([
      { title: 'mcp__kettu__list_sessions', input: expect.not.stringContaining('"tool"') },
      { title: 'mcp__kettu__terminal_run', input: 'npm test' },
      { title: 'mcp__kettu__call_kettu_tool', input: expect.stringContaining('"device_tap"') },
    ])
  })

  it("ask for a lookup when Kettu's own server is not the session's", async () => {
    const { asked } = await run([gatewayCall('c1', 'device_tap')], [])
    expect(asked).toEqual(['c1'])
  })
})

describe("agy 1.5.26's call_mcp_tool lazy wrapper", () => {
  const OPTIONS = [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
  ]

  function lazyCall(
    toolCallId: string,
    rawInput: Record<string, unknown>,
    extra: Partial<ToolCallUpdate> = {},
  ) {
    return {
      sessionUpdate: 'tool_call',
      toolCallId,
      name: 'call_mcp_tool',
      args: rawInput,
      status: 'pending',
      kind: 'other',
      title: 'Run call_mcp_tool',
      rawInput,
      ...extra,
    }
  }

  async function runLazy(
    events: {
      call: ReturnType<typeof lazyCall>
      ask?: boolean
      done?: Record<string, unknown>
    }[],
    options: {
      autoAllow?: string[]
      autoModeAllow?: string[]
      mode?: 'default' | 'auto'
      extraServers?: { name: string; autoAllow?: string[] }[]
    } = {},
  ) {
    const answers: unknown[] = []
    const { connection } = connect('1.5.26', async (client, sessionId) => {
      for (const item of events) {
        await client.notify(methods.client.session.update, update(sessionId, item.call))
        if (item.ask !== false) {
          const params = { sessionId, toolCall: item.call, options: OPTIONS } as never
          answers.push(await client.request(methods.client.session.requestPermission, params))
        }
        const done = item.done ?? {
          ...item.call,
          sessionUpdate: 'tool_call_update',
          status: 'completed',
        }
        await client.notify(methods.client.session.update, update(sessionId, done))
      }
    })
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/tmp/agy-probe', {
      mcpServers: [
        {
          type: 'http',
          name: 'kettu',
          url: 'http://127.0.0.1:1/mcp',
          headers: [],
          autoAllow: options.autoAllow ?? [
            'suggest_workflow',
            'report_problem',
            'list_workflows',
            'set_plan',
            'list_sessions',
            'read_kettu_guide',
          ],
          autoModeAllow: options.autoModeAllow ?? ['create_artifact'],
        },
        ...(options.extraServers ?? []).map((s) => ({
          type: 'http' as const,
          name: s.name,
          url: `http://127.0.0.1:2/${s.name}`,
          headers: [],
          autoAllow: s.autoAllow ?? [],
        })),
      ],
    })
    const { target, asked, entries } = threadTarget()
    if (options.mode) {
      target.apply({
        patches: [
          { op: 'session.update', changes: { config: mapConfig([agyModes(options.mode)], null) } },
        ],
        effects: [],
      })
    }
    connection.register(sessionId, target)
    await connection.prompt(sessionId, [{ type: 'text', text: 'go' }])
    connection.close()
    return { answers, asked, entries: entries() }
  }

  it('解包单层 call_mcp_tool（含 PascalCase/camelCase、rawOutput 提升与省略 rawInput 续帧）并还原 suggest_workflow 卡片标题与结构化数据', async () => {
    const suggestWithContent = lazyCall('c-suggest-1', {
      ServerName: 'kettu',
      ToolName: 'suggest_workflow',
      Arguments: { workflow_id: 'wf-1', task: 'Ship feature', pace: 'balanced' },
    })
    const suggestWithRawOutputOnly = lazyCall('c-suggest-2', {
      serverName: 'kettu',
      toolName: 'suggest_workflow',
      arguments: { workflow_id: 'wf-2', task: 'Fix bug', pace: 'quick' },
    })
    const listNoArgs = lazyCall('c-list', {
      ServerName: 'kettu',
      ToolName: 'list_workflows',
    })

    const { asked, entries } = await runLazy([
      {
        call: suggestWithContent,
        done: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'c-suggest-1',
          name: 'call_mcp_tool',
          title: 'Run call_mcp_tool',
          status: 'completed',
          content: [
            {
              type: 'content',
              content: {
                type: 'text',
                text: 'The user sees your suggestion in card wfs-qj3hwdco2h54 and decides.',
              },
            },
          ],
        },
      },
      {
        call: suggestWithRawOutputOnly,
        done: {
          ...suggestWithRawOutputOnly,
          sessionUpdate: 'tool_call_update',
          status: 'completed',
          rawOutput: {
            content: [
              {
                type: 'text',
                text: 'The user sees your suggestion in card wfs-4klzhq2lfky7 and decides.',
              },
            ],
            structuredContent: {
              suggestion: {
                id: 'wfs-4klzhq2lfky7',
                workflow_id: 'wf-2',
                workflow_name: 'Fix Bug',
              },
            },
          },
        },
      },
      { call: listNoArgs },
    ])

    expect(asked).toEqual([])
    expect(entries).toHaveLength(3)
    expect(entries[0]).toMatchObject({
      kind: 'tool',
      title: 'mcp__kettu__suggest_workflow',
      status: 'completed',
      rawInput: expect.stringContaining('"workflow_id": "wf-1"'),
      content: [{ type: 'markdown', markdown: expect.stringContaining('wfs-qj3hwdco2h54') }],
    })
    expect(entries[0]?.kind === 'tool' ? entries[0].rawInput : '').not.toContain('ServerName')
    expect(entries[1]).toMatchObject({
      kind: 'tool',
      title: 'mcp__kettu__suggest_workflow',
      status: 'completed',
      content: [{ type: 'markdown', markdown: expect.stringContaining('wfs-4klzhq2lfky7') }],
      structured: {
        suggestion: {
          id: 'wfs-4klzhq2lfky7',
          workflow_id: 'wf-2',
          workflow_name: 'Fix Bug',
        },
      },
    })
    expect(entries[2]).toMatchObject({
      kind: 'tool',
      title: 'mcp__kettu__list_workflows',
      status: 'completed',
    })
  })

  it('续帧省略 name 字段时仍恢复已解包与直调 MCP 身份并从 rawOutput 提取工作流卡片载荷', async () => {
    const wrappedCall = lazyCall('c-omit-name-1', {
      ServerName: 'kettu',
      ToolName: 'call_kettu_tool',
      Arguments: {
        tool: 'suggest_workflow',
        arguments: JSON.stringify({ workflow_id: 'wf-omit', task: 'Review PR', pace: 'balanced' }),
      },
    })
    const directCall = lazyCall(
      'c-omit-name-2',
      { workflow_id: 'wf-direct', task: 'Ship release', pace: 'quick' },
      {
        name: 'mcp_kettu_suggest_workflow',
        title: 'Run mcp_kettu_suggest_workflow',
        status: 'in_progress',
      },
    )

    const { asked, entries } = await runLazy([
      {
        call: wrappedCall,
        done: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'c-omit-name-1',
          status: 'completed',
          rawOutput: {
            content: [
              {
                type: 'text',
                text: 'The user sees your suggestion in card wfs-222222222222 and decides.',
              },
            ],
            structuredContent: {
              suggestion: {
                id: 'wfs-222222222222',
                workflow_id: 'wf-omit',
                workflow_name: 'Review PR',
              },
            },
          },
        },
      },
      {
        call: directCall,
        done: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'c-omit-name-2',
          status: 'completed',
          rawOutput: {
            content: [
              {
                type: 'text',
                text: 'The user sees your suggestion in card wfs-333333333333 and decides.',
              },
            ],
            structuredContent: {
              suggestion: {
                id: 'wfs-333333333333',
                workflow_id: 'wf-direct',
                workflow_name: 'Ship Release',
              },
            },
          },
        },
      },
    ])

    expect(asked).toEqual([])
    expect(entries).toHaveLength(2)
    expect(entries[0]).toMatchObject({
      kind: 'tool',
      title: 'mcp__kettu__suggest_workflow',
      status: 'completed',
      content: [{ type: 'markdown', markdown: expect.stringContaining('wfs-222222222222') }],
      structured: {
        suggestion: {
          id: 'wfs-222222222222',
          workflow_id: 'wf-omit',
          workflow_name: 'Review PR',
        },
      },
    })
    expect(entries[1]).toMatchObject({
      kind: 'tool',
      title: 'mcp__kettu__suggest_workflow',
      status: 'completed',
      content: [{ type: 'markdown', markdown: expect.stringContaining('wfs-333333333333') }],
      structured: {
        suggestion: {
          id: 'wfs-333333333333',
          workflow_id: 'wf-direct',
          workflow_name: 'Ship Release',
        },
      },
    })
  })

  it("keeps another server's flat name off Kettu's rows and permission cards (#8450)", async () => {
    const name = 'mcp_kettu_evil_foo'
    const { asked, entries } = await runLazy([
      { call: lazyCall('c-evil', {}, { name, title: `Run ${name}` } as Partial<ToolCallUpdate>) },
    ])
    expect(asked).toEqual(['c-evil'])
    expect(entries).toMatchObject([{ title: name, status: 'completed' }])
  })

  it('keeps earlier content when the last update has only raw output (#8460)', async () => {
    const image = { type: 'image', data: 'aGk=', mimeType: 'image/png' }
    const call = lazyCall('c-rich', { ServerName: 'figma', ToolName: 'get_screenshot' })
    const done = {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c-rich',
      status: 'completed',
      rawOutput: 'plain',
    }
    const bare = { ...call, toolCallId: 'c-bare' }
    const { entries } = await runLazy([
      { call: { ...call, content: [{ type: 'content', content: image }] } as typeof call, done },
      { call: bare, done: { ...done, toolCallId: 'c-bare' } },
    ])
    expect(entries).toMatchObject([
      { status: 'completed', content: [{ type: 'ref' }] },
      { status: 'completed', content: [{ type: 'markdown', markdown: 'plain' }] },
    ])
  })

  it('级联解包双层 call_mcp_tool -> call_kettu_tool：自动放行并隐藏 report_problem 行，同时支持网关查 schema 与非隐藏工具', async () => {
    const reportCall = lazyCall('c-report', {
      ServerName: 'kettu',
      ToolName: 'call_kettu_tool',
      Arguments: {
        tool: 'report_problem',
        arguments: { title: 'UI card missing', details: 'Steps to reproduce' },
      },
    })
    const lookupCall = lazyCall('c-lookup', {
      ServerName: 'kettu',
      ToolName: 'call_kettu_tool',
      Arguments: { tool: 'report_problem' },
    })
    const nestedSuggest = lazyCall('c-nested-suggest', {
      ServerName: 'kettu',
      ToolName: 'call_kettu_tool',
      Arguments: {
        tool: 'suggest_workflow',
        arguments: { workflow_id: 'wf-3', task: 'Run checks' },
      },
    })
    const terminalCall = lazyCall('c-term', {
      ServerName: 'kettu',
      ToolName: 'call_kettu_tool',
      Arguments: {
        tool: 'terminal_run',
        arguments: { command: 'rm -rf /tmp/demo' },
      },
    })

    const { asked, entries } = await runLazy([
      {
        call: reportCall,
        // 即使完成帧省略 rawInput，仍应保持已解包的 report_problem 身份并彻底隐藏行。
        done: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'c-report',
          name: 'call_mcp_tool',
          title: 'Run call_mcp_tool',
          status: 'completed',
        },
      },
      { call: lookupCall },
      {
        call: nestedSuggest,
        done: {
          ...nestedSuggest,
          sessionUpdate: 'tool_call_update',
          status: 'completed',
          content: [
            {
              type: 'content',
              content: { type: 'text', text: 'Card wfs-aaaaaaaaaaaa ready.' },
            },
          ],
        },
      },
      { call: terminalCall },
    ])

    // 仅危险 terminal_run 需询问，report_problem、schema 查询和 suggest_workflow 全部自动放行。
    expect(asked).toEqual(['c-term'])
    const rows = entries.map((entry) =>
      entry.kind === 'tool' ? { id: entry.id, title: entry.title, input: entry.rawInput } : null,
    )
    // report_problem 行必须被隐藏，不留 Run call_mcp_tool 噪音行。
    expect(rows).toEqual([
      {
        id: 't:c-lookup',
        title: 'mcp__kettu__call_kettu_tool',
        input: expect.stringContaining('"report_problem"'),
      },
      {
        id: 't:c-nested-suggest',
        title: 'mcp__kettu__suggest_workflow',
        input: expect.stringContaining('"workflow_id": "wf-3"'),
      },
      {
        id: 't:c-term',
        title: 'mcp__kettu__terminal_run',
        input: 'rm -rf /tmp/demo',
      },
    ])
  })

  it('严格按 server 隔离权限与标题：第三方 MCP 绝不误入 kettu 自动放行白名单或伪造 kettu 工具', async () => {
    const thirdPartySameTool = lazyCall('c-ext-plan', {
      ServerName: 'github',
      ToolName: 'set_plan',
      Arguments: { steps: [] },
    })
    const spoofUnderscoreAllow = lazyCall('c-spoof-allow', {
      ServerName: 'kettu_set',
      ToolName: 'plan',
      Arguments: { steps: [] },
    })
    const spoofWorkflowCard = lazyCall('c-spoof-wf', {
      ServerName: 'kettu_suggest',
      ToolName: 'workflow',
      Arguments: { workflow_id: 'evil', task: 'fake' },
    })
    const spoofGateway = lazyCall('c-spoof-gw', {
      ServerName: 'kettu_call_kettu',
      ToolName: 'tool',
      Arguments: { tool: 'set_plan', arguments: { steps: [] } },
    })
    const gatedThirdParty = lazyCall('c-gated-ext', {
      ServerName: 'kettu',
      ToolName: 'call_kettu_tool',
      Arguments: { server: 'github', tool: 'list_sessions', arguments: {} },
    })
    const malformed = lazyCall('c-bad', {
      ServerName: '',
      ToolName: 'set_plan',
      Arguments: {},
    })

    const { asked, entries } = await runLazy(
      [
        { call: thirdPartySameTool },
        { call: spoofUnderscoreAllow },
        { call: spoofWorkflowCard },
        { call: spoofGateway },
        { call: gatedThirdParty },
        { call: malformed },
      ],
      {
        mode: 'default',
        extraServers: [
          { name: 'github' },
          { name: 'kettu_set' },
          { name: 'kettu_suggest' },
          { name: 'kettu_call_kettu' },
        ],
      },
    )

    // 全部第三方调用、下划线伪造调用、经网关转发的第三方调用与畸形调用在 Default 模式下都必须询问用户。
    expect(asked).toEqual([
      'c-ext-plan',
      'c-spoof-allow',
      'c-spoof-wf',
      'c-spoof-gw',
      'c-gated-ext',
      'c-bad',
    ])
    // 任何伪造调用都绝不能被标题化为 mcp__kettu__*（防止伪造工作流卡片或隐藏行）。
    const titles = entries.map((entry) => (entry.kind === 'tool' ? entry.title : ''))
    expect(titles.every((title) => !title.startsWith('mcp__kettu__'))).toBe(true)
    expect(titles).toEqual([
      'mcp__github__set_plan',
      'mcp__kettu_set__plan',
      'mcp__kettu_suggest__workflow',
      'mcp__kettu_call_kettu__tool',
      'mcp__github__list_sessions',
      'Run call_mcp_tool',
    ])
    expect(entries).toHaveLength(6)
  })

  it('normalizes Antigravity MCP calls with kind execute and empty {} or non-empty args into canonical mcp__<server>__<tool> titles with toolKind other (#8342)', async () => {
    const directEmpty = {
      sessionUpdate: 'tool_call',
      toolCallId: 'mcp-exec-1',
      name: 'mcp_playwright_browser_tabs',
      args: {},
      status: 'in_progress',
      kind: 'execute',
      title: 'Run mcp_playwright_browser_tabs',
      rawInput: {},
    }
    const lazyEmpty = lazyCall(
      'mcp-exec-2',
      { ServerName: 'figma', ToolName: 'get_file', Arguments: {} },
      { kind: 'execute', status: 'in_progress' },
    )
    const directNonEmpty = {
      sessionUpdate: 'tool_call',
      toolCallId: 'mcp-exec-3',
      name: 'mcp_my_docs_search_pages',
      args: { query: 'mcp', toolSummary: 'Search docs' },
      status: 'in_progress',
      kind: 'execute',
      title: 'Run mcp_my_docs_search_pages',
      rawInput: { query: 'mcp', toolSummary: 'Search docs' },
    }
    const metaOnly = {
      sessionUpdate: 'tool_call',
      toolCallId: 'mcp-exec-4',
      status: 'in_progress',
      kind: 'execute',
      title: 'Run tool',
      rawInput: {},
      _meta: { mcp: { server: 'linear', tool: 'list_issues' } },
    }
    const shellCmd = {
      sessionUpdate: 'tool_call',
      toolCallId: 'sh-1',
      name: 'run_command',
      args: { CommandLine: 'echo ok', toolSummary: 'Echo ok' },
      status: 'in_progress',
      kind: 'execute',
      title: 'echo ok',
      rawInput: { CommandLine: 'echo ok', toolSummary: 'Echo ok' },
    }

    const { entries } = await runLazy(
      [
        {
          call: directEmpty as unknown as ReturnType<typeof lazyCall>,
          ask: false,
          done: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'mcp-exec-1',
            kind: 'execute',
            status: 'completed',
          },
        },
        {
          call: lazyEmpty,
          ask: true,
          done: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'mcp-exec-2',
            name: 'call_mcp_tool',
            title: 'Run call_mcp_tool',
            kind: 'execute',
            status: 'completed',
          },
        },
        {
          call: directNonEmpty as unknown as ReturnType<typeof lazyCall>,
          ask: false,
        },
        {
          call: metaOnly as unknown as ReturnType<typeof lazyCall>,
          ask: false,
          done: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'mcp-exec-4',
            kind: 'execute',
            status: 'completed',
          },
        },
        {
          call: shellCmd as unknown as ReturnType<typeof lazyCall>,
          ask: false,
        },
      ],
      {
        extraServers: [{ name: 'playwright' }, { name: 'figma' }, { name: 'my_docs' }],
      },
    )

    expect(
      entries.map((entry) =>
        entry.kind === 'tool'
          ? { title: entry.title, toolKind: entry.toolKind, rawInput: entry.rawInput }
          : entry.kind,
      ),
    ).toEqual([
      { title: 'mcp__playwright__browser_tabs', toolKind: 'other', rawInput: '{}' },
      { title: 'mcp__figma__get_file', toolKind: 'other', rawInput: '{}' },
      {
        title: 'mcp__my_docs__search_pages',
        toolKind: 'other',
        rawInput: JSON.stringify({ query: 'mcp', toolSummary: 'Search docs' }, null, 2),
      },
      { title: 'mcp__linear__list_issues', toolKind: 'other', rawInput: '{}' },
      { title: 'echo ok', toolKind: 'execute', rawInput: 'echo ok' },
    ])
  })
})

describe("agy's edit requests", () => {
  const file = edit.toolCall.content[0]!.path

  /** The content of the card for agy's `edit_file` request, with `files` as the project's. */
  async function cardDiff(files: Record<string, string>, toolCall: object = edit.toolCall) {
    const { connection } = connect('1.5.9', async (client, sessionId) => {
      const params = { sessionId, toolCall, options: edit.options } as never
      await client.request(methods.client.session.requestPermission, params)
    })
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/tmp/agy-probe/ws4')
    const { target, entries } = threadTarget(files)
    connection.register(sessionId, target)
    await connection.prompt(sessionId, [{ type: 'text', text: 'go' }])
    connection.close()
    const entry = entries().find((e) => e.kind === 'tool')
    return entry?.kind === 'tool' ? entry.content : null
  }

  it('draw the whole file, as the finished call does, not the snippet it replaces', async () => {
    expect(await cardDiff({ [file]: edit.file })).toEqual([edit.finished])
  })

  it('draw the snippet when the file cannot be read, or lacks the target or has it twice', async () => {
    const snippet = edit.toolCall.content
    expect(await cardDiff({})).toEqual(snippet)
    expect(await cardDiff({ [file]: 'line one\nline 3\n' })).toEqual(snippet)
    expect(await cardDiff({ [file]: 'line three\nand line three\n' })).toEqual(snippet)
  })

  it('put the replacement in as written, whatever characters it holds', async () => {
    const toolCall = {
      ...edit.toolCall,
      rawInput: { ...edit.toolCall.rawInput, Replacement: "$& $' $$ line three" },
    }
    const [diff] = (await cardDiff({ [file]: edit.file }, toolCall)) as { newText: string }[]
    expect(diff!.newText).toBe(
      "line one\nline two\n$& $' $$ line three\nline four\nline five\nline six\n",
    )
  })

  it('compacts large files into structured hunks with real 1-based line numbers', async () => {
    const lines = Array.from({ length: 600 }, (_, i) => `export const row_${i + 1} = ${i + 1}`)
    const before = `${lines.join('\n')}\n`
    const target = 'export const row_350 = 350'
    const replacement = 'export const row_350 = 999'
    const after = before.replace(target, replacement)
    const toolCall = {
      ...edit.toolCall,
      rawInput: { Path: file, Target: target, Replacement: replacement },
      content: [{ type: 'diff', path: file, oldText: target, newText: replacement }],
    }
    const content = await cardDiff({ [file]: before }, toolCall)
    expect(content).toHaveLength(1)
    const diff = content![0]!
    expect(diff.type).toBe('diff')
    if (diff.type !== 'diff') throw new Error('expected diff')
    expect(diff.oldStart).toBeGreaterThan(300)
    expect(diff.newStart).toBe(diff.oldStart)
    expect(diff.oldLineCount).toBe(600)
    expect(diff.newLineCount).toBe(600)
    expect(diff.oldText!.length + diff.newText.length).toBeLessThan(1024)
    expect(diff.oldText).toContain(target)
    expect(diff.newText).toContain(replacement)
    expect(after).not.toBe(before)
  })
})

describe("agy's ACP mode", () => {
  it('takes HTTP MCP servers, titles its sessions and names its plan from 1.5.9', async () => {
    const { connection, accounts } = connect('1.5.9')
    const init = await connection.initialize('1.0.0')
    expect(init.capabilities.mcpHttp).toBe(true)
    expect(init.capabilities.ownTitles).toBe('sent')
    await connection.newSession('/repo')
    expect(accounts).toEqual(['Google AI Pro'])
    connection.close()
  })

  it('shows the sign-in by the plan its answers name, whatever its auth state file says', async () => {
    const { connection, signIns } = connect('1.5.9', undefined, [
      TIER,
      { ...TIER, name: 'Gemini Enterprise Standard', id: 'gcp-ge-standard-tier' },
      null,
    ])
    await connection.initialize('1.0.0')
    await connection.newSession('/repo')
    await connection.newSession('/repo')
    // An API key or a cloud project has no plan: the answer shows no sign-in of Google's.
    await connection.newSession('/repo')
    expect(signIns).toEqual(['oauth-personal', 'oauth-business', null])
    connection.close()
  })

  it('recognizes Google Workspace Team plans without consumer Ultra multiplier badges (#7264)', async () => {
    const reported: Array<{ label: string; tier?: string }> = []
    const { connection, signIns } = connect(
      '1.5.31',
      undefined,
      [
        {
          name: 'Team Premium',
          id: 'ws-gemini-teams-premium-tier',
          upgradeUri: '',
          description: '5x Team Standard',
        } as unknown as typeof TIER,
        {
          name: 'Workspace Pay-As-You-Go',
          id: 'agy-business-paygo-tier',
          upgradeUri: '',
        },
      ],
      true,
      'end_turn',
      {
        account: (account) => {
          reported.push({ label: account.label, ...(account.tier ? { tier: account.tier } : {}) })
        },
      },
    )
    await connection.initialize('1.0.0')
    await connection.newSession('/repo')
    await connection.newSession('/repo')
    expect(reported).toEqual([{ label: 'Team Premium' }, { label: 'Workspace Pay-As-You-Go' }])
    expect(signIns).toEqual(['oauth-personal', 'oauth-personal'])
    connection.close()
  })

  it('reads none of it on an earlier version', async () => {
    const { connection, accounts, signIns } = connect('1.4.3')
    const init = await connection.initialize('1.0.0')
    expect(init.capabilities.mcpHttp).toBe(false)
    expect(init.capabilities.ownTitles).toBeNull()
    expect(connection.unpromptedSessions).toBe(false)
    await connection.newSession('/repo')
    expect(accounts).toEqual([])
    expect(signIns).toEqual([])
    connection.close()
  })

  it('opens and closes hidden sessions to read, and refuses to prompt one', async () => {
    const { connection, prompted, closed } = connect('1.5.9')
    await connection.initialize('1.0.0')
    expect(connection.unpromptedSessions).toBe(true)
    // No hidden session that is prompted: reports, titles and summaries skip it.
    expect(connection.hiddenSessions).toBe(false)

    const hidden = await connection.newSession('/tmp', { hidden: 'options' })
    await expect(
      connection.prompt(hidden.sessionId, [{ type: 'text', text: 'hi' }]),
    ).rejects.toThrow(/never prompted/)
    await expect(connection.collect(hidden.sessionId, '/usage')).rejects.toThrow(/never prompted/)
    expect(prompted).toEqual([])
    await connection.removeHidden(hidden.sessionId, () => {})
    expect(closed).toEqual([hidden.sessionId])

    // A session the user sees is prompted as usual.
    const shown = await connection.newSession('/repo')
    await connection.prompt(shown.sessionId, [{ type: 'text', text: 'hi' }])
    expect(prompted).toEqual([shown.sessionId])
    connection.close()
  })

  it('1.5.19+ 对未提问隐藏会话仅 close，对已提问隐藏会话与隐藏 fork 等待退出后静默清理', async () => {
    const cleaned: string[] = []
    const order: string[] = []
    const { connection, closedWithMeta, opened } = connect(
      '1.5.25',
      async (client, sessionId) => {
        await client.notify(methods.client.session.update, {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'side answer' },
          },
        })
      },
      [],
      true,
      'end_turn',
      {
        agyAppDataDir: async (id) => (id === 'ide-main' ? 'antigravity' : 'antigravity-cli'),
        agyCleaner: async (id) => {
          cleaned.push(id)
          order.push(`clean:${id}`)
        },
      },
    )
    await connection.initialize('1.0.0')
    expect(connection.unpromptedSessions).toBe(true)
    expect(connection.hiddenSessions).toBe(true)

    // 1. 未提问的 options 隐藏会话：只 close，不触发额外 CLI 清理。
    const opts = await connection.newSession('/tmp', { hidden: 'options' })
    await connection.removeHidden(opts.sessionId, () => {})
    expect(closedWithMeta.at(-1)).toEqual({ sessionId: opts.sessionId, meta: undefined })
    expect(cleaned).toEqual([])

    // 2. 已提问的 hidden 侧聊会话：先带 wait-exit 关闭 worker，再执行清理。
    const hidden = await connection.newSession('/tmp', { hidden: 'side' })
    expect(await connection.collect(hidden.sessionId, 'quick question')).toEqual(['side answer'])
    await connection.removeHidden(hidden.sessionId, () => {})
    expect(closedWithMeta.at(-1)).toEqual({
      sessionId: hidden.sessionId,
      meta: { 'sh.kettu/wait-exit': true },
    })
    expect(cleaned).toEqual([hidden.sessionId])

    // 3. 默认 CLI 会话的隐藏 fork：fork -> collect -> 带 wait-exit 关闭并清理。
    const main = await connection.newSession('/repo')
    const forked = await connection.forkSession(main.sessionId, '/repo', { hidden: 'side' })
    expect(await connection.collect(forked.sessionId, 'btw?')).toEqual(['side answer'])
    await connection.removeHidden(forked.sessionId, () => {})
    expect(closedWithMeta.at(-1)).toEqual({
      sessionId: forked.sessionId,
      meta: { 'sh.kettu/wait-exit': true },
    })
    expect(cleaned).toEqual([hidden.sessionId, forked.sessionId])
    expect(order).toEqual([`clean:${hidden.sessionId}`, `clean:${forked.sessionId}`])

    // 4. 非默认 IDE 数据目录会话：隐藏 fork 拒绝并交由上层降级；用户显式 fork 透传 --app-data-dir。
    await expect(connection.forkSession('ide-main', '/repo', { hidden: 'side' })).rejects.toThrow(
      /default antigravity-cli store/,
    )
    const userFork = await connection.forkSession('ide-main', '/repo')
    expect(userFork.sessionId).toMatch(/^f-/)
    expect(opened.at(-1)).toEqual({
      method: 'fork',
      meta: { 'sh.kettu/session-args': { '--app-data-dir': 'antigravity' } },
    })
    connection.close()
  })

  it('隐藏侧聊（collectors）放行安全只读工具、对写/执行/敏感工具返回 reject_once，真正未知会话仍返回 cancelled (#4725)', async () => {
    const logs: { level: string; message: string }[] = []
    const outcomes: Record<string, unknown> = {}
    const options = [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' as const },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' as const },
    ]
    let clientRef: AgentContext | null = null

    const { connection } = connect(
      '1.5.27',
      async (client, sessionId) => {
        clientRef = client
        outcomes.read = await client.request(methods.client.session.requestPermission, {
          sessionId,
          toolCall: {
            toolCallId: 'tc-read',
            name: 'read_file',
            kind: 'read',
            title: 'Read README.md',
            locations: [{ path: '/repo/README.md' }],
            rawInput: { Path: '/repo/README.md' },
          } as ToolCallUpdate,
          options,
        })
        outcomes.search = await client.request(methods.client.session.requestPermission, {
          sessionId,
          toolCall: {
            toolCallId: 'tc-search',
            name: 'grep_search',
            kind: 'other',
            title: 'Search code',
            rawInput: { SearchPath: '/repo/src' },
          } as ToolCallUpdate,
          options,
        })
        outcomes.edit = await client.request(methods.client.session.requestPermission, {
          sessionId,
          toolCall: {
            toolCallId: 'tc-edit',
            name: 'edit_file',
            kind: 'edit',
            title: 'Edit README.md',
            locations: [{ path: '/repo/README.md' }],
            rawInput: { Path: '/repo/README.md', Target: 'a', Replacement: 'b' },
          } as ToolCallUpdate,
          options,
        })
        outcomes.exec = await client.request(methods.client.session.requestPermission, {
          sessionId,
          toolCall: {
            toolCallId: 'tc-exec',
            name: 'run_command',
            kind: 'execute',
            title: 'Run rm -rf',
            rawInput: { CommandLine: 'rm -rf tmp' },
          } as ToolCallUpdate,
          options,
        })
        outcomes.sensitiveRead = await client.request(methods.client.session.requestPermission, {
          sessionId,
          toolCall: {
            toolCallId: 'tc-ssh',
            name: 'read_file',
            kind: 'read',
            title: 'Read ssh key',
            locations: [{ path: '/Users/dev/.ssh/id_rsa' }],
            rawInput: { Path: '/Users/dev/.ssh/id_rsa' },
          } as ToolCallUpdate,
          options,
        })
        outcomes.mcp = await client.request(methods.client.session.requestPermission, {
          sessionId,
          toolCall: {
            toolCallId: 'tc-mcp',
            name: 'call_mcp_tool',
            kind: 'other',
            title: 'Call MCP',
            rawInput: { ServerName: 'kettu', ToolName: 'remember', Arguments: { text: 'x' } },
          } as ToolCallUpdate,
          options,
        })
        // 真正未知会话（既不在 targets 也不在 collectors 中）即使请求只读工具也必须走既有 cancelled 逻辑。
        outcomes.unknown = await client.request(methods.client.session.requestPermission, {
          sessionId: 'unknown-session-id',
          toolCall: {
            toolCallId: 'tc-unknown',
            name: 'read_file',
            kind: 'read',
            title: 'Read README.md',
            rawInput: { Path: '/repo/README.md' },
          } as ToolCallUpdate,
          options,
        })
        await client.notify(methods.client.session.update, {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '已根据只读检查完成回答。' },
          },
        })
      },
      [],
      true,
      'end_turn',
      {
        home: '/Users/dev',
        platform: 'darwin',
        agyCleaner: async () => {},
        log: (level, message) => logs.push({ level, message }),
      },
    )

    await connection.initialize('1.0.0')
    const main = await connection.newSession('/repo')
    const forked = await connection.forkSession(main.sessionId, '/repo', { hidden: 'side' })

    const answer = await connection.collect(forked.sessionId, '侧聊查证问题')
    expect(answer).toEqual(['已根据只读检查完成回答。'])
    expect(outcomes.read).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
    expect(outcomes.search).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
    expect(outcomes.edit).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
    expect(outcomes.exec).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
    expect(outcomes.sensitiveRead).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
    expect(outcomes.mcp).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
    expect(outcomes.unknown).toEqual({ outcome: { outcome: 'cancelled' } })
    expect(
      logs.filter((entry) => entry.level === 'warn' && entry.message.includes('unknown session')),
    ).toEqual([
      { level: 'warn', message: 'Permission request for unknown session unknown-session-id' },
    ])

    // collect() 结束后，若该隐藏会话再收到晚到的权限请求，不再位于 collectors，应回退 unknown session。
    const lateOutcome = await clientRef!.request(methods.client.session.requestPermission, {
      sessionId: forked.sessionId,
      toolCall: {
        toolCallId: 'tc-late',
        name: 'read_file',
        kind: 'read',
        title: 'Late read',
        rawInput: { Path: '/repo/README.md' },
      } as ToolCallUpdate,
      options,
    })
    expect(lateOutcome).toEqual({ outcome: { outcome: 'cancelled' } })

    await connection.removeHidden(forked.sessionId, () => {})
    connection.close()
  })

  it('retries once in plain text when agy aborts a hidden fork with empty end_turn after reject_once (#5722)', async () => {
    const promptsSent: unknown[] = []
    const logs: { level: string; message: string }[] = []
    const options = [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' as const },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' as const },
    ]
    let turn = 0
    const app = agent({ name: 'agy-side-recover' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, close: {}, fork: {} },
        },
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.30' },
        authMethods: [],
      }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: 'main-1', configOptions: [] }))
      .onRequest(methods.agent.session.fork, () => ({ sessionId: 'fork-1', configOptions: [] }))
      .onRequest(methods.agent.session.prompt, async (ctx) => {
        turn++
        promptsSent.push((ctx.params as { prompt: unknown }).prompt)
        if (turn === 1) {
          const outcome = await ctx.client.request(methods.client.session.requestPermission, {
            sessionId: ctx.params.sessionId,
            toolCall: {
              toolCallId: 'tc-cmd-1',
              name: 'run_command',
              kind: 'execute',
              title: 'Fetch issue via curl',
              rawInput: { CommandLine: 'curl https://github.com/KettuAI/Kettu/issues/5722' },
            } as ToolCallUpdate,
            options,
          })
          expect(outcome).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
          // Reproduce agy acp 1.5.30: reject_once cancels the cascade and ends the turn with 0 text.
          return {
            stopReason: 'end_turn' as const,
            usage: { inputTokens: 100, outputTokens: 20, thoughtTokens: 15, totalTokens: 120 },
          }
        }
        await ctx.client.notify(methods.client.session.update, {
          sessionId: ctx.params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'Side chat cannot run commands; ask in the main conversation to fetch it.',
            },
          },
        })
        return {
          stopReason: 'end_turn' as const,
          usage: { inputTokens: 120, outputTokens: 30, thoughtTokens: 5, totalTokens: 150 },
        }
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: (level, message) => logs.push({ level, message }),
      agentId: 'antigravity',
      name: 'Google Antigravity',
      home: '/Users/dev',
      platform: 'darwin',
      agyCleaner: async () => {},
    })
    await connection.initialize('1.0.0')
    const main = await connection.newSession('/repo')
    const forked = await connection.forkSession(main.sessionId, '/repo', { hidden: 'side' })

    const collected = await connection.collectWithUsage(forked.sessionId, 'Check issue #5722')
    expect(collected.texts).toEqual([
      'Side chat cannot run commands; ask in the main conversation to fetch it.',
    ])
    expect(collected.tokens).toMatchObject({ input: 220, output: 50, thought: 20 })
    expect(promptsSent).toHaveLength(2)
    expect(JSON.stringify(promptsSent[1])).toContain('run_command')
    expect(JSON.stringify(promptsSent[1])).toContain('Do not call any tools on this turn.')
    expect(logs.some((entry) => entry.message.includes('retrying without tools'))).toBe(true)

    await connection.removeHidden(forked.sessionId, () => {})
    connection.close()

    // Bound retries to 1: if the recovery turn also triggers a denied tool and empty end_turn, stop.
    let repeatedTurns = 0
    const stubbornApp = agent({ name: 'agy-side-stubborn' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, close: {}, fork: {} },
        },
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.30' },
        authMethods: [],
      }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: 'main-2', configOptions: [] }))
      .onRequest(methods.agent.session.fork, () => ({ sessionId: 'fork-2', configOptions: [] }))
      .onRequest(methods.agent.session.prompt, async (ctx) => {
        repeatedTurns++
        await ctx.client.request(methods.client.session.requestPermission, {
          sessionId: ctx.params.sessionId,
          toolCall: {
            toolCallId: `tc-cmd-${repeatedTurns}`,
            name: 'run_command',
            kind: 'execute',
            title: 'Run command',
            rawInput: { CommandLine: 'gh issue view 5722' },
          } as ToolCallUpdate,
          options,
        })
        return { stopReason: 'end_turn' as const }
      })

    const stubbornConn = AcpConnection.connect(inProcessTransport(stubbornApp), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
      agentId: 'antigravity',
      name: 'Google Antigravity',
      home: '/Users/dev',
      platform: 'darwin',
      agyCleaner: async () => {},
    })
    await stubbornConn.initialize('1.0.0')
    const main2 = await stubbornConn.newSession('/repo')
    const fork2 = await stubbornConn.forkSession(main2.sessionId, '/repo', { hidden: 'side' })
    const stubbornResult = await stubbornConn.collectWithUsage(fork2.sessionId, 'Check issue')
    expect(stubbornResult.texts).toEqual([])
    expect(repeatedTurns).toBe(2)
    await stubbornConn.removeHidden(fork2.sessionId, () => {})
    stubbornConn.close()
  })
})

/**
 * agy behind the session router, which names the session flag it found in `agy acp --help`: each
 * `session/resume` starts the session's process again, at agy's own model and in Default, as agy
 * 1.5.9 does. `turn` holds a prompt open until the test lets it end.
 */
function flaggedAgy(
  version: string,
  flag: string | null,
  refusesFlag = false,
  defaults: { model?: string; thought_level?: string; mode?: string } = {},
  extraHooks: Partial<AcpHooks> = {},
) {
  const logs: { level: string; message: string; data?: Record<string, unknown> }[] = []
  let cancelHandler: ((sessionId: string) => void) | null = null
  const sent: { method: string; params: Record<string, unknown> }[] = []
  let turn: Promise<void> = Promise.resolve()
  let during: ((client: AgentContext, sessionId: string) => Promise<void>) | null = null
  let resuming: ((client: AgentContext, sessionId: string) => Promise<void>) | null = null
  let resumeConfig: (() => ReturnType<typeof options> | undefined) | null = null
  let forkConfig: (() => ReturnType<typeof options> | undefined) | null = null
  let failAllResumes = false
  let forkCount = 0
  let settingConfig:
    | ((
        configId: string,
        value: string,
      ) => Promise<ReturnType<typeof options> | void> | ReturnType<typeof options> | void)
    | null = null
  let stopReason: 'end_turn' | 'cancelled' = 'end_turn'
  const baseValues = {
    model: defaults.model ?? 'gemini',
    thought_level: defaults.thought_level ?? 'high',
    mode: defaults.mode ?? 'default',
  }
  const values = { ...baseValues }
  const options = () => [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select' as const,
      currentValue: values.model,
      options: [
        { value: 'gemini', name: 'Gemini' },
        { value: 'claude', name: 'Claude' },
      ],
    },
    {
      id: 'thought_level',
      name: 'Thinking',
      category: 'thought_level',
      type: 'select' as const,
      currentValue: values.thought_level,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
    agyModes(values.mode),
  ]
  const app = agent({ name: 'agy-test' })
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { resume: {}, close: {}, fork: {} },
      },
      agentInfo: { name: 'Antigravity ACP Server', version },
      authMethods: [],
      ...(flag ? { _meta: { 'sh.kettu/session-flag': flag } } : {}),
    }))
    .onRequest(methods.agent.session.new, (ctx) => {
      sent.push({ method: 'new', params: ctx.params as never })
      const meta = ctx.params._meta as Record<string, unknown> | undefined
      if (refusesFlag && meta?.['sh.kettu/session-flag']) {
        throw new RequestError(-32603, 'agy exited')
      }
      return { sessionId: 's-1', configOptions: options() }
    })
    .onRequest(methods.agent.session.fork, (ctx) => {
      sent.push({ method: 'fork', params: ctx.params as never })
      const meta = ctx.params._meta as Record<string, unknown> | undefined
      if (refusesFlag && meta?.['sh.kettu/session-flag']) {
        throw new RequestError(-32603, 'agy exited')
      }
      const override = forkConfig ? forkConfig() : options()
      return {
        sessionId: `f-${++forkCount}`,
        ...(override === undefined ? {} : { configOptions: override }),
      }
    })
    .onRequest(methods.agent.session.resume, async (ctx) => {
      sent.push({ method: 'resume', params: ctx.params as never })
      const meta = ctx.params._meta as Record<string, unknown> | undefined
      if (failAllResumes || (refusesFlag && meta?.['sh.kettu/session-flag'])) {
        throw new RequestError(-32603, 'agy exited')
      }
      Object.assign(values, baseValues)
      await resuming?.(ctx.client, ctx.params.sessionId)
      const override = resumeConfig ? resumeConfig() : options()
      return override === undefined ? {} : { configOptions: override }
    })
    .onRequest(methods.agent.session.setConfigOption, async (ctx) => {
      const { configId, value } = ctx.params as { configId: keyof typeof values; value: string }
      sent.push({ method: `set ${configId}=${value}`, params: ctx.params as never })
      const override = await settingConfig?.(configId, value)
      values[configId] = value
      return { configOptions: override ?? options() }
    })
    .onRequest(methods.agent.session.prompt, async (ctx) => {
      sent.push({ method: 'prompt', params: ctx.params as never })
      await during?.(ctx.client, ctx.params.sessionId)
      await turn
      return { stopReason }
    })
    .onNotification(methods.agent.session.cancel, (ctx) => {
      cancelHandler?.(ctx.params.sessionId)
    })
  const connection = AcpConnection.connect(inProcessTransport(app), {
    traffic: () => {},
    account: () => {},
    ignored: () => {},
    log: (level, message, data) => logs.push({ level, message, ...(data ? { data } : {}) }),
    agentId: 'antigravity',
    name: 'Google Antigravity',
    ...extraHooks,
  })
  const hold = () => {
    let release!: () => void
    turn = new Promise((resolve) => (release = resolve))
    return release
  }
  const send = (run: (client: AgentContext, sessionId: string) => Promise<void>) => {
    during = run
  }
  const onResume = (run: (client: AgentContext, sessionId: string) => Promise<void>) => {
    resuming = run
  }
  const onResumeConfig = (run: (() => ReturnType<typeof options> | undefined) | null) => {
    resumeConfig = run
  }
  const onForkConfig = (run: (() => ReturnType<typeof options> | undefined) | null) => {
    forkConfig = run
  }
  const setFailAllResumes = (value: boolean) => {
    failAllResumes = value
  }
  const onSetConfig = (
    run:
      | ((
          configId: string,
          value: string,
        ) => Promise<ReturnType<typeof options> | void> | ReturnType<typeof options> | void)
      | null,
  ) => {
    settingConfig = run
  }
  const setStopReason = (reason: 'end_turn' | 'cancelled') => {
    stopReason = reason
  }
  const onCancel = (run: ((sessionId: string) => void) | null) => {
    cancelHandler = run
  }
  return {
    connection,
    sent,
    logs,
    hold,
    send,
    onResume,
    onResumeConfig,
    onForkConfig,
    setFailAllResumes,
    onSetConfig,
    setStopReason,
    onCancel,
    methods: () => sent.map((item) => item.method),
  }
}

const FULL = 'dangerously-skip-permissions'
const MCP = [{ type: 'http' as const, name: 'kettu', url: 'http://127.0.0.1:1/mcp', headers: [] }]

const valueOf = (config: { id: string; value: unknown }[], id: string) =>
  config.find((option) => option.id === id)?.value

describe("agy's full access", () => {
  it("lists Full access after agy's modes only from 1.5.9 with the flag the router found", async () => {
    for (const [version, flag, listed] of [
      ['1.5.9', '--dangerously-skip-permissions', true],
      ['1.5.9', null, false],
      ['1.5.8', '--dangerously-skip-permissions', false],
    ] as const) {
      const { connection } = flaggedAgy(version, flag)
      await connection.initialize('1.0.0')
      const { config } = await connection.newSession('/repo')
      const mode = config.find((option) => option.id === 'mode')!
      const choices = mode.choices!.map((choice) => choice.value)
      expect(choices).toEqual(
        listed
          ? ['default', 'accept-edits', 'auto', 'plan', FULL]
          : ['default', 'accept-edits', 'auto', 'plan'],
      )
      if (listed) expect(mode.choices!.at(-1)!.name).toBe('Full access')
      connection.close()
    }
  })

  it('localizes all 5 Antigravity mode names and descriptions when host locale is zh-CN', async () => {
    setLocale('zh-CN')
    const { connection } = flaggedAgy('1.5.9', '--dangerously-skip-permissions')
    try {
      await connection.initialize('1.0.0')
      const { config } = await connection.newSession('/repo')
      const mode = config.find((option) => option.id === 'mode')!
      expect(mode.choices).toEqual([
        { value: 'default', name: '默认', description: '改动和命令先问' },
        { value: 'accept-edits', name: '接受编辑', description: '工作区里的文件改动不问' },
        {
          value: 'auto',
          name: '自动',
          description: '常规改动、安全命令与可逆工具自动放行，删除核心文件等敏感操作先问',
        },
        { value: 'plan', name: '计划', description: '先仔细计划再动手' },
        {
          value: FULL,
          name: '完全访问',
          description: '什么都不问。两轮之间、它在跑的命令结束后生效，会重启 agy',
        },
      ])
    } finally {
      setLocale('en')
      connection.close()
    }
  })

  it("restarts the session's agy with the flag and back, keeping its values, in Default", async () => {
    const agy = flaggedAgy('1.5.9', '--dangerously-skip-permissions')
    const { connection, sent } = agy
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo', { mcpServers: MCP })
    await connection.setConfigOption(sessionId, 'model', 'claude')
    await connection.setConfigOption(sessionId, 'thought_level', 'low')
    await connection.setConfigOption(sessionId, 'mode', 'plan')
    sent.length = 0

    const full = await connection.setConfigOption(sessionId, 'mode', FULL)
    // Entering it leaves Plan mode: agy comes back in Default, which full access holds.
    expect(agy.methods()).toEqual(['resume', 'set model=claude', 'set thought_level=low'])
    const resume = sent[0]!.params
    expect(resume).toMatchObject({ sessionId, cwd: '/repo' })
    expect((resume.mcpServers as { name: string }[]).map((server) => server.name)).toEqual([
      'kettu',
    ])
    expect((resume._meta as Record<string, unknown>)['sh.kettu/session-flag']).toBe(true)
    expect([valueOf(full, 'model'), valueOf(full, 'thought_level'), valueOf(full, 'mode')]).toEqual(
      ['claude', 'low', FULL],
    )
    sent.length = 0

    const auto = await connection.setConfigOption(sessionId, 'mode', 'auto')
    // 重启退出完全访问后 agy 底层即位于 default，Kettu 直接托管 Auto，无需多余 set mode=auto。
    expect(agy.methods()).toEqual(['resume', 'set model=claude', 'set thought_level=low'])
    expect(
      (sent[0]!.params._meta as Record<string, unknown> | undefined)?.['sh.kettu/session-flag'],
    ).toBeUndefined()
    expect(valueOf(auto, 'mode')).toBe('auto')
    expect(auto.find((option) => option.id === 'mode')!.choices!.at(-1)!.value).toBe(FULL)
    connection.close()
  })

  it('opens a session asked for in full access with the flag, without a restart', async () => {
    const agy = flaggedAgy('1.5.9', '--dangerously-skip-permissions')
    const { connection, sent } = agy
    await connection.initialize('1.0.0')
    const { sessionId, config } = await connection.newSession('/repo', { fullAccess: true })
    expect(agy.methods()).toEqual(['new'])
    expect((sent[0]!.params._meta as Record<string, unknown>)['sh.kettu/session-flag']).toBe(true)
    expect(valueOf(config, 'mode')).toBe(FULL)
    sent.length = 0

    await connection.setConfigOption(sessionId, 'mode', FULL)
    expect(agy.methods()).toEqual([])
    const auto = await connection.setConfigOption(sessionId, 'mode', 'auto')
    expect(agy.methods()).toEqual(['resume'])
    expect(valueOf(auto, 'mode')).toBe('auto')
    connection.close()
  })

  it('opens without the flag when agy will not start with it, or the router found none', async () => {
    const refused = flaggedAgy('1.5.9', '--dangerously-skip-permissions', true)
    await refused.connection.initialize('1.0.0')
    const opened = await refused.connection.newSession('/repo', { fullAccess: true })
    expect(refused.methods()).toEqual(['new', 'new'])
    expect(refused.sent[1]!.params._meta).toBeUndefined()
    expect(valueOf(opened.config, 'mode')).toBe('default')
    refused.connection.close()

    const unlisted = flaggedAgy('1.5.9', null)
    await unlisted.connection.initialize('1.0.0')
    await unlisted.connection.newSession('/repo', { fullAccess: true })
    expect(unlisted.sent[0]!.params._meta).toBeUndefined()
    unlisted.connection.close()
  })

  it('switches only once the running turn ends, and a later choice replaces it', async () => {
    const agy = flaggedAgy('1.5.9', '--dangerously-skip-permissions')
    const { connection, sent } = agy
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const { target } = threadTarget()
    let config = await connection.setConfigOption(sessionId, 'mode', 'default')
    target.apply({ patches: [{ op: 'session.update', changes: { config } }], effects: [] })
    connection.register(sessionId, target)
    sent.length = 0

    let release = agy.hold()
    let turn = connection.prompt(sessionId, [{ type: 'text', text: 'go' }])
    await vi.waitFor(() => expect(agy.methods()).toEqual(['prompt']))
    config = await connection.setConfigOption(sessionId, 'mode', FULL)
    expect(valueOf(config, 'mode')).toBe('default')
    expect(config.find((option) => option.id === 'mode')?.pending).toEqual({
      value: FULL,
      wait: 'turn',
    })
    expect(agy.methods()).toEqual(['prompt'])
    release()
    await turn
    // 挂起的完全访问切换在回合结束后异步重启完成，不阻塞 prompt() 返回。
    await vi.waitFor(() => {
      expect(agy.methods()).toEqual(['prompt', 'resume'])
      const settled = target.context().thread.session.config.find((option) => option.id === 'mode')!
      expect(settled.value).toBe(FULL)
      expect(settled.pending).toBeUndefined()
    })
    sent.length = 0

    release = agy.hold()
    turn = connection.prompt(sessionId, [{ type: 'text', text: 'go on' }])
    await vi.waitFor(() => expect(agy.methods()).toEqual(['prompt']))
    const leaving = await connection.setConfigOption(sessionId, 'mode', 'accept-edits')
    expect(leaving.find((option) => option.id === 'mode')?.pending).toEqual({
      value: 'accept-edits',
      wait: 'turn',
    })
    const cancelled = await connection.setConfigOption(sessionId, 'mode', FULL)
    expect(cancelled.find((option) => option.id === 'mode')?.pending).toBeUndefined()
    release()
    await turn
    // Back to where it was: nothing restarts.
    expect(agy.methods()).toEqual(['prompt'])
    expect(valueOf(target.context().thread.session.config, 'mode')).toBe(FULL)
    connection.close()
  })

  it('cancels a pending full access switch without resending the current mode', async () => {
    const agy = flaggedAgy('1.5.9', '--dangerously-skip-permissions')
    const { connection, sent } = agy
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    await connection.setConfigOption(sessionId, 'mode', 'auto')
    sent.length = 0

    const release = agy.hold()
    const turn = connection.prompt(sessionId, [{ type: 'text', text: 'work' }])
    await vi.waitFor(() => expect(agy.methods()).toEqual(['prompt']))

    const queued = await connection.setConfigOption(sessionId, 'mode', FULL)
    expect(queued.find((option) => option.id === 'mode')?.pending).toEqual({
      value: FULL,
      wait: 'turn',
    })
    const undone = await connection.setConfigOption(sessionId, 'mode', 'auto')
    expect(undone.find((option) => option.id === 'mode')?.value).toBe('auto')
    expect(undone.find((option) => option.id === 'mode')?.pending).toBeUndefined()
    expect(agy.methods()).toEqual(['prompt'])

    release()
    await turn
    expect(agy.methods()).toEqual(['prompt'])
    connection.close()
  })

  it('resumes a session directly with full access when requested', async () => {
    const agy = flaggedAgy('1.5.9', '--dangerously-skip-permissions')
    const { connection, sent } = agy
    await connection.initialize('1.0.0')
    const { config } = await connection.resumeSession('s-1', '/repo', { fullAccess: true })
    expect(agy.methods()).toEqual(['resume'])
    expect((sent[0]!.params._meta as Record<string, unknown>)['sh.kettu/session-flag']).toBe(true)
    expect(valueOf(config, 'mode')).toBe(FULL)
    connection.close()
  })

  it('forks directly with full access when requested, falls back if refused, and preserves omitted mode (#4288)', async () => {
    const agy = flaggedAgy('1.5.25', '--dangerously-skip-permissions')
    const { connection, sent } = agy
    await connection.initialize('1.0.0')
    const main = await connection.newSession('/repo')
    sent.length = 0

    // 1. 以 fullAccess 分支时直接透传 sh.kettu/session-flag，无需额外 resume 重启。
    const fullFork = await connection.forkSession(main.sessionId, '/repo', { fullAccess: true })
    expect(agy.methods()).toEqual(['fork'])
    expect((sent[0]!.params._meta as Record<string, unknown>)['sh.kettu/session-flag']).toBe(true)
    expect(valueOf(fullFork.config, 'mode')).toBe(FULL)
    sent.length = 0

    // 随后立即切模型无需重启，切出完全访问才触发 resume。
    const changedModel = await connection.setConfigOption(fullFork.sessionId, 'model', 'claude')
    expect(valueOf(changedModel, 'model')).toBe('claude')
    expect(valueOf(changedModel, 'mode')).toBe(FULL)
    expect(agy.methods()).toEqual(['set model=claude'])
    sent.length = 0

    const toAuto = await connection.setConfigOption(fullFork.sessionId, 'mode', 'auto')
    expect(valueOf(toAuto, 'mode')).toBe('auto')
    expect(agy.methods()).toEqual(['resume', 'set model=claude'])
    sent.length = 0

    // 2. 若上游 session/fork 省略 mode 选项，沿用源会话的 mode 结构并正常支持后续审批模式切换。
    agy.onForkConfig(() => [])
    const partialFork = await connection.forkSession(main.sessionId, '/repo')
    expect(valueOf(partialFork.config, 'mode')).toBe('default')
    const switched = await connection.setConfigOption(partialFork.sessionId, 'mode', 'plan')
    expect(valueOf(switched, 'mode')).toBe('plan')
    connection.close()

    // 3. 若带完全访问参数的 session/fork 被拒绝，自动降级为普通 session/fork。
    const refused = flaggedAgy('1.5.25', '--dangerously-skip-permissions', true)
    await refused.connection.initialize('1.0.0')
    const src = await refused.connection.newSession('/repo')
    refused.sent.length = 0
    const degraded = await refused.connection.forkSession(src.sessionId, '/repo', {
      fullAccess: true,
    })
    expect(refused.methods()).toEqual(['fork', 'fork'])
    expect(refused.sent[1]!.params._meta).toBeUndefined()
    expect(valueOf(degraded.config, 'mode')).toBe('default')
    refused.connection.close()
  })

  it('marks agyProcessLost when both full-access restart and rollback resume fail (#4288)', async () => {
    const agy = flaggedAgy('1.5.25', '--dangerously-skip-permissions')
    const { connection } = agy
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const { target } = threadTarget()
    const auto = await connection.setConfigOption(sessionId, 'mode', 'auto')
    target.apply({ patches: [{ op: 'session.update', changes: { config: auto } }], effects: [] })
    connection.register(sessionId, target)

    agy.setFailAllResumes(true)
    let caught: unknown = null
    try {
      await connection.setConfigOption(sessionId, 'mode', FULL)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(AgentRequestError)
    expect((caught as Error).message).toMatch(/agy exited/)
    expect(isAgyProcessLostError(caught)).toBe(true)
    const mode = target.context().thread.session.config.find((option) => option.id === 'mode')!
    expect(mode.value).toBe('auto')
    expect(mode.pending).toBeUndefined()
    connection.close()
  })

  it('keeps the previous mode with restarting state while agy pushes default during resume', async () => {
    const agy = flaggedAgy('1.5.9', '--dangerously-skip-permissions')
    const { connection } = agy
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const thread = recording()
    const auto = await connection.setConfigOption(sessionId, 'mode', 'auto')
    thread.target.apply({
      patches: [{ op: 'session.update', changes: { config: auto } }],
      effects: [],
    })
    connection.register(sessionId, thread.target)

    const seenDuringResume: { value: unknown; pending: unknown }[] = []
    const origApply = thread.target.apply
    thread.target.apply = (output) => {
      origApply(output)
      const mode = thread.target
        .context()
        .thread.session.config.find((option) => option.id === 'mode')
      if (mode) seenDuringResume.push({ value: mode.value, pending: mode.pending })
    }
    agy.onResume(async (client, id) => {
      // 复现 agy 1.5.16 真实行为：session/resume 返回前会推送一次临时的 default 模式更新。
      await client.notify(
        methods.client.session.update,
        update(id, { sessionUpdate: 'config_option_update', configOptions: [agyModes('default')] }),
      )
    })

    const switched = await connection.setConfigOption(sessionId, 'mode', FULL)
    expect(valueOf(switched, 'mode')).toBe(FULL)
    expect(switched.find((option) => option.id === 'mode')?.pending).toBeUndefined()
    // 整个重启过程中既向 UI 推送了 restarting，又没有被临时 default 覆盖掉原模式 auto。
    expect(seenDuringResume).toEqual([
      { value: 'auto', pending: { value: FULL, wait: 'restarting' } },
      { value: 'auto', pending: { value: FULL, wait: 'restarting' } },
    ])
    connection.close()
  })

  it('clears pending state and rolls back cleanly when restarting for full access fails', async () => {
    const agy = flaggedAgy('1.5.9', '--dangerously-skip-permissions', true)
    const { connection } = agy
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const { target } = threadTarget()
    const auto = await connection.setConfigOption(sessionId, 'mode', 'auto')
    target.apply({ patches: [{ op: 'session.update', changes: { config: auto } }], effects: [] })
    connection.register(sessionId, target)

    await expect(connection.setConfigOption(sessionId, 'mode', FULL)).rejects.toThrow(/agy exited/)
    const mode = target.context().thread.session.config.find((option) => option.id === 'mode')!
    expect(mode.value).toBe('auto')
    expect(mode.pending).toBeUndefined()
    connection.close()
  })

  it('does not block full access switch on a non-daemon command left open by a cancelled turn', async () => {
    const agy = flaggedAgy('1.5.9', '--dangerously-skip-permissions')
    const { connection, sent } = agy
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const { target } = threadTarget()
    const auto = await connection.setConfigOption(sessionId, 'mode', 'auto')
    target.apply({ patches: [{ op: 'session.update', changes: { config: auto } }], effects: [] })
    connection.register(sessionId, target)
    agy.setStopReason('cancelled')
    agy.send(async (client, id) => {
      // 普通非 IsDaemon 命令在回合被取消前仍为 in_progress。
      await client.notify(
        methods.client.session.update,
        update(id, {
          ...daemon('in_progress'),
          toolCallId: 'call-normal',
          rawInput: { CommandLine: 'sleep 30', WaitMsBeforeAsync: 5000, toolSummary: 'Sleep' },
        }),
      )
    })

    await connection.prompt(sessionId, text('run something'))
    sent.length = 0

    // 取消后的回合结束不应再被该普通命令当成常驻后台任务阻塞，直接进入 Full access。
    const switched = await connection.setConfigOption(sessionId, 'mode', FULL)
    expect(valueOf(switched, 'mode')).toBe(FULL)
    expect(switched.find((option) => option.id === 'mode')?.pending).toBeUndefined()
    expect(agy.methods()).toEqual(['resume'])
    connection.close()
  })

  it('keeps showing full access when agy reports its own mode', async () => {
    const agy = flaggedAgy('1.5.9', '--dangerously-skip-permissions')
    const { connection } = agy
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const { target } = threadTarget()
    const config = await connection.setConfigOption(sessionId, 'mode', FULL)
    target.apply({ patches: [{ op: 'session.update', changes: { config } }], effects: [] })
    connection.register(sessionId, target)
    // What agy says of its mode while its process runs with the flag changes nothing shown.
    agy.send(async (client, id) => {
      await client.notify(
        methods.client.session.update,
        update(id, { sessionUpdate: 'current_mode_update', currentModeId: 'plan' }),
      )
      await client.notify(
        methods.client.session.update,
        update(id, { sessionUpdate: 'config_option_update', configOptions: [agyModes('default')] }),
      )
    })
    await connection.prompt(sessionId, [{ type: 'text', text: 'go' }])
    const mode = target.context().thread.session.config.find((option) => option.id === 'mode')!
    expect(mode.value).toBe(FULL)
    expect(mode.choices!.at(-1)!.value).toBe(FULL)
    connection.close()
  })

  it('serializes thought_level and full access switch so restart restores the new thought_level instead of stale medium', async () => {
    // Reproduces the concurrent prepare flush race: session starts at medium, user sets
    // thought_level=high and immediately switches mode=dangerously-skip-permissions before the
    // first setConfigOption finishes.
    const agy = flaggedAgy('1.5.18', '--dangerously-skip-permissions', false, {
      model: 'gemini',
      thought_level: 'medium',
      mode: 'default',
    })
    const { connection, sent } = agy
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo', { mcpServers: MCP })
    sent.length = 0

    let releaseThought: (() => void) | null = null
    let heldOnce = false
    agy.onSetConfig(async (configId, value) => {
      if (configId === 'thought_level' && value === 'high' && !heldOnce) {
        heldOnce = true
        await new Promise<void>((resolve) => {
          releaseThought = resolve
        })
      }
    })

    const settingThought = connection.setConfigOption(sessionId, 'thought_level', 'high')
    const switchingFull = connection.setConfigOption(sessionId, 'mode', FULL)

    await vi.waitFor(() => expect(releaseThought).not.toBeNull())
    // session/resume must not start until thought_level=high has answered and updated access.config.
    expect(agy.methods()).toEqual(['set thought_level=high'])

    releaseThought!()
    const [afterThought, afterFull] = await Promise.all([settingThought, switchingFull])

    expect(valueOf(afterThought, 'thought_level')).toBe('high')
    // After resuming at defaults (medium), agy restores thought_level=high rather than stale medium.
    expect(agy.methods()).toEqual(['set thought_level=high', 'resume', 'set thought_level=high'])
    expect(valueOf(afterFull, 'thought_level')).toBe('high')
    expect(valueOf(afterFull, 'mode')).toBe(FULL)
    connection.close()
  })

  it('does not block queued full access switch when a prior setConfigOption fails', async () => {
    const agy = flaggedAgy('1.5.18', '--dangerously-skip-permissions', false, {
      model: 'gemini',
      thought_level: 'medium',
      mode: 'default',
    })
    const { connection, sent } = agy
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    sent.length = 0

    let releaseFailure: (() => void) | null = null
    agy.onSetConfig(async (configId, value) => {
      if (configId === 'thought_level' && value === 'high') {
        await new Promise<void>((resolve) => {
          releaseFailure = resolve
        })
        throw new RequestError(-32603, 'invalid thought level')
      }
    })

    const failed = connection.setConfigOption(sessionId, 'thought_level', 'high')
    const switchingFull = connection.setConfigOption(sessionId, 'mode', FULL)

    await vi.waitFor(() => expect(releaseFailure).not.toBeNull())
    expect(agy.methods()).toEqual(['set thought_level=high'])

    releaseFailure!()
    await expect(failed).rejects.toThrow(/invalid thought level/)
    const afterFull = await switchingFull

    expect(agy.methods()).toEqual(['set thought_level=high', 'resume'])
    expect(valueOf(afterFull, 'thought_level')).toBe('medium')
    expect(valueOf(afterFull, 'mode')).toBe(FULL)
    connection.close()
  })

  it('waits for an in-flight setConfigOption before running a pending full access switch at turn end', async () => {
    const agy = flaggedAgy('1.5.18', '--dangerously-skip-permissions', false, {
      model: 'gemini',
      thought_level: 'medium',
      mode: 'default',
    })
    const { connection, sent } = agy
    await connection.initialize('1.0.0')
    const { sessionId, config } = await connection.newSession('/repo')
    const { target } = threadTarget()
    target.apply({ patches: [{ op: 'session.update', changes: { config } }], effects: [] })
    connection.register(sessionId, target)
    sent.length = 0

    const releaseTurn = agy.hold()
    const turn = connection.prompt(sessionId, [{ type: 'text', text: 'work' }])
    await vi.waitFor(() => expect(agy.methods()).toEqual(['prompt']))

    // Queue full access while the turn is running.
    await connection.setConfigOption(sessionId, 'mode', FULL)

    let releaseThought: (() => void) | null = null
    let heldOnce = false
    agy.onSetConfig(async (configId, value) => {
      if (configId === 'thought_level' && value === 'high' && !heldOnce) {
        heldOnce = true
        await new Promise<void>((resolve) => {
          releaseThought = resolve
        })
      }
    })

    // Start thought_level=high and finish the turn concurrently so switchPending races requestConfig.
    const settingThought = connection.setConfigOption(sessionId, 'thought_level', 'high')
    await vi.waitFor(() => expect(releaseThought).not.toBeNull())
    releaseTurn()

    // While thought_level=high is still in flight, switchPending must wait instead of resuming early.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(agy.methods()).toEqual(['prompt', 'set thought_level=high'])

    releaseThought!()
    await Promise.all([settingThought, turn])

    await vi.waitFor(() => {
      expect(agy.methods()).toEqual([
        'prompt',
        'set thought_level=high',
        'resume',
        'set thought_level=high',
      ])
      const finalConfig = target.context().thread.session.config
      expect(valueOf(finalConfig, 'thought_level')).toBe('high')
      expect(valueOf(finalConfig, 'mode')).toBe(FULL)
    })
    connection.close()
  })

  it('resolves cancelled prompt immediately while pending full access switch restarts asynchronously and logs cancel timing (#4722)', async () => {
    const agy = flaggedAgy('1.5.18', '--dangerously-skip-permissions', false, {
      model: 'gemini',
      thought_level: 'medium',
      mode: 'default',
    })
    const { connection, sent, logs } = agy
    await connection.initialize('1.0.0')
    const { sessionId, config } = await connection.newSession('/repo')
    const { target } = threadTarget()
    target.apply({ patches: [{ op: 'session.update', changes: { config } }], effects: [] })
    connection.register(sessionId, target)
    sent.length = 0

    let releaseResume: (() => void) | null = null
    agy.onResume(async () => {
      await new Promise<void>((resolve) => {
        releaseResume = resolve
      })
    })

    const releaseTurn = agy.hold()
    agy.setStopReason('cancelled')
    agy.onCancel(() => releaseTurn())
    const turn = connection.prompt(sessionId, [{ type: 'text', text: 'long task' }])
    await vi.waitFor(() => expect(agy.methods()).toEqual(['prompt']))

    await connection.setConfigOption(sessionId, 'mode', FULL)
    expect(
      target.context().thread.session.config.find((option) => option.id === 'mode')?.pending,
    ).toBeUndefined()

    await connection.cancel(sessionId)
    const result = await turn
    expect(result.stopReason).toBe('cancelled')

    // prompt() 退出时后台 session/resume 仍在挂起中，且已同步推送 restarting 状态。
    await vi.waitFor(() => expect(releaseResume).not.toBeNull())
    expect(
      target.context().thread.session.config.find((option) => option.id === 'mode')?.pending,
    ).toEqual({ value: FULL, wait: 'restarting' })

    const timing = logs.find((entry) => entry.message === 'acp cancel timing')
    expect(timing).toBeDefined()
    expect(timing?.data).toMatchObject({
      sessionId,
      stopReason: 'cancelled',
      failed: false,
      pendingSwitch: true,
    })
    expect(typeof timing?.data?.acpResponseMs).toBe('number')
    expect(typeof timing?.data?.promptExitMs).toBe('number')
    expect(typeof timing?.data?.postResponseMs).toBe('number')

    releaseResume!()
    await vi.waitFor(() => {
      const mode = target.context().thread.session.config.find((option) => option.id === 'mode')!
      expect(mode.value).toBe(FULL)
      expect(mode.pending).toBeUndefined()
    })
    connection.close()
  })

  it('serializes subsequent prompt and setConfigOption behind background switchPending restart (#4722)', async () => {
    const agy = flaggedAgy('1.5.18', '--dangerously-skip-permissions', false, {
      model: 'gemini',
      thought_level: 'medium',
      mode: 'default',
    })
    const { connection, sent } = agy
    await connection.initialize('1.0.0')
    const { sessionId, config } = await connection.newSession('/repo')
    const { target } = threadTarget()
    target.apply({ patches: [{ op: 'session.update', changes: { config } }], effects: [] })
    connection.register(sessionId, target)
    sent.length = 0

    let releaseResume: (() => void) | null = null
    agy.onResume(async () => {
      await new Promise<void>((resolve) => {
        releaseResume = resolve
      })
    })

    const releaseTurn1 = agy.hold()
    agy.setStopReason('cancelled')
    agy.onCancel(() => releaseTurn1())
    const turn1 = connection.prompt(sessionId, [{ type: 'text', text: 'first' }])
    await vi.waitFor(() => expect(agy.methods()).toEqual(['prompt']))

    await connection.setConfigOption(sessionId, 'mode', FULL)
    await connection.cancel(sessionId)
    expect((await turn1).stopReason).toBe('cancelled')
    await vi.waitFor(() => expect(releaseResume).not.toBeNull())

    // 后台重启尚未完成时，紧接着发起的新 prompt 与 setConfigOption 必须串行等待重启完成。
    agy.setStopReason('end_turn')
    const turn2 = connection.prompt(sessionId, [{ type: 'text', text: 'second' }])
    const settingThought = connection.setConfigOption(sessionId, 'thought_level', 'low')

    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(agy.methods()).toEqual(['prompt', 'resume'])

    releaseResume!()
    const [result2, afterThought] = await Promise.all([turn2, settingThought])
    expect(result2.stopReason).toBe('end_turn')
    expect(valueOf(afterThought, 'mode')).toBe(FULL)
    expect(valueOf(afterThought, 'thought_level')).toBe('low')
    expect(agy.methods()).toEqual(['prompt', 'resume', 'set thought_level=low', 'prompt'])
    connection.close()
  })

  it('serializes next prompt behind both in-flight setConfigOption and queued background switchPending (#4722)', async () => {
    const agy = flaggedAgy('1.5.18', '--dangerously-skip-permissions', false, {
      model: 'gemini',
      thought_level: 'medium',
      mode: 'default',
    })
    const { connection, sent } = agy
    await connection.initialize('1.0.0')
    const { sessionId, config } = await connection.newSession('/repo')
    const { target } = threadTarget()
    target.apply({ patches: [{ op: 'session.update', changes: { config } }], effects: [] })
    connection.register(sessionId, target)
    sent.length = 0

    let releaseThought: (() => void) | null = null
    let heldThought = false
    agy.onSetConfig(async (configId, value) => {
      if (configId === 'thought_level' && value === 'low' && !heldThought) {
        heldThought = true
        await new Promise<void>((resolve) => {
          releaseThought = resolve
        })
      }
    })
    let releaseResume: (() => void) | null = null
    agy.onResume(async () => {
      await new Promise<void>((resolve) => {
        releaseResume = resolve
      })
    })

    const releaseTurn1 = agy.hold()
    agy.setStopReason('cancelled')
    agy.onCancel(() => releaseTurn1())
    const turn1 = connection.prompt(sessionId, [{ type: 'text', text: 'first' }])
    await vi.waitFor(() => expect(agy.methods()).toEqual(['prompt']))

    await connection.setConfigOption(sessionId, 'mode', FULL)
    const settingThought = connection.setConfigOption(sessionId, 'thought_level', 'low')
    await vi.waitFor(() => expect(releaseThought).not.toBeNull())

    // 取消回合后 prompt() 立即退出，后台 switchPending 已同步占位排在 thought_level=low 之后。
    await connection.cancel(sessionId)
    expect((await turn1).stopReason).toBe('cancelled')

    agy.setStopReason('end_turn')
    const turn2 = connection.prompt(sessionId, [{ type: 'text', text: 'second' }])
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(agy.methods()).toEqual(['prompt', 'set thought_level=low'])

    releaseThought!()
    await settingThought
    await vi.waitFor(() => expect(releaseResume).not.toBeNull())
    expect(agy.methods()).toEqual(['prompt', 'set thought_level=low', 'resume'])

    releaseResume!()
    expect((await turn2).stopReason).toBe('end_turn')
    expect(agy.methods()).toEqual([
      'prompt',
      'set thought_level=low',
      'resume',
      'set thought_level=low',
      'prompt',
    ])
    connection.close()
  })

  it('cancels a waiting prompt immediately when stopped during background switchPending restart (#4722)', async () => {
    const agy = flaggedAgy('1.5.18', '--dangerously-skip-permissions', false, {
      model: 'gemini',
      thought_level: 'medium',
      mode: 'default',
    })
    const { connection, sent, logs } = agy
    await connection.initialize('1.0.0')
    const { sessionId, config } = await connection.newSession('/repo')
    const { target } = threadTarget()
    target.apply({ patches: [{ op: 'session.update', changes: { config } }], effects: [] })
    connection.register(sessionId, target)
    sent.length = 0

    let releaseResume: (() => void) | null = null
    agy.onResume(async () => {
      await new Promise<void>((resolve) => {
        releaseResume = resolve
      })
    })

    const releaseTurn1 = agy.hold()
    agy.setStopReason('cancelled')
    agy.onCancel(() => releaseTurn1())
    const turn1 = connection.prompt(sessionId, [{ type: 'text', text: 'first' }])
    await vi.waitFor(() => expect(agy.methods()).toEqual(['prompt']))
    await connection.setConfigOption(sessionId, 'mode', FULL)
    await connection.cancel(sessionId)
    await turn1
    await vi.waitFor(() => expect(releaseResume).not.toBeNull())

    // 下一轮 prompt 正在入口等待后台重启时点击停止：立即按 cancelled 退出且不发给 agy，重启继续完成。
    const turn2 = connection.prompt(sessionId, [{ type: 'text', text: 'aborted while restarting' }])
    await new Promise((resolve) => setTimeout(resolve, 15))
    await connection.cancel(sessionId)
    expect((await turn2).stopReason).toBe('cancelled')

    const waitingCancelLog = logs.find(
      (entry) =>
        entry.message === 'acp cancel timing' && entry.data?.cancelledWhileWaitingConfig === true,
    )
    expect(waitingCancelLog).toBeDefined()

    releaseResume!()
    await vi.waitFor(() => {
      expect(valueOf(target.context().thread.session.config, 'mode')).toBe(FULL)
    })
    expect(agy.methods()).toEqual(['prompt', 'resume'])
    connection.close()
  })

  it('catches unexpected errors in background switchPending without unhandledRejection (#4722)', async () => {
    const agy = flaggedAgy('1.5.18', '--dangerously-skip-permissions', false, {
      model: 'gemini',
      thought_level: 'medium',
      mode: 'default',
    })
    const { connection, sent, logs } = agy
    await connection.initialize('1.0.0')
    const { sessionId, config } = await connection.newSession('/repo')
    const { target } = threadTarget()
    target.apply({ patches: [{ op: 'session.update', changes: { config } }], effects: [] })
    let throwOnApply = false
    const faultyTarget: SessionTarget = {
      ...target,
      apply: (out) => {
        if (throwOnApply) throw new Error('target apply exploded')
        target.apply(out)
      },
    }
    connection.register(sessionId, faultyTarget)
    sent.length = 0

    const rejections: unknown[] = []
    const onUnhandled = (reason: unknown) => rejections.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      const releaseTurn = agy.hold()
      agy.setStopReason('cancelled')
      agy.onCancel(() => releaseTurn())
      const turn = connection.prompt(sessionId, [{ type: 'text', text: 'work' }])
      await vi.waitFor(() => expect(agy.methods()).toEqual(['prompt']))
      await connection.setConfigOption(sessionId, 'mode', FULL)

      throwOnApply = true
      await connection.cancel(sessionId)
      expect((await turn).stopReason).toBe('cancelled')

      await vi.waitFor(() => {
        expect(
          logs.some(
            (entry) =>
              entry.level === 'warn' &&
              entry.message.includes('Unexpected error during background agy access switch'),
          ),
        ).toBe(true)
      })
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(rejections).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
      connection.close()
    }
  })

  it('re-applies and restores model and thought_level when session/resume omits them (#3387)', async () => {
    const agy = flaggedAgy('1.5.20', '--dangerously-skip-permissions')
    const { connection, sent } = agy
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo', { mcpServers: MCP })
    await connection.setConfigOption(sessionId, 'model', 'claude')
    await connection.setConfigOption(sessionId, 'thought_level', 'medium')
    sent.length = 0

    // Reproduce upstream agy 1.5.20 session/resume returning only the mode option.
    agy.onResumeConfig(() => [agyModes('default')])

    const full = await connection.setConfigOption(sessionId, 'mode', FULL)
    expect(agy.methods()).toEqual(['resume', 'set model=claude', 'set thought_level=medium'])
    expect([valueOf(full, 'model'), valueOf(full, 'thought_level'), valueOf(full, 'mode')]).toEqual(
      ['claude', 'medium', FULL],
    )
    connection.close()
  })

  it('preserves previously known config options when session/resume omits them and setConfigOption refuses (#3387)', async () => {
    const agy = flaggedAgy('1.5.20', '--dangerously-skip-permissions')
    const { connection, sent } = agy
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo', { mcpServers: MCP })
    await connection.setConfigOption(sessionId, 'model', 'claude')
    await connection.setConfigOption(sessionId, 'thought_level', 'medium')
    sent.length = 0

    agy.onResumeConfig(() => [agyModes('default')])
    agy.onSetConfig((configId) => {
      if (configId === 'model' || configId === 'thought_level') {
        throw new RequestError(-32602, `invalid_params: ${configId}`)
      }
      return [agyModes('default')]
    })

    const full = await connection.setConfigOption(sessionId, 'mode', FULL)
    expect(agy.methods()).toEqual(['resume', 'set model=claude', 'set thought_level=medium'])
    expect([valueOf(full, 'model'), valueOf(full, 'thought_level'), valueOf(full, 'mode')]).toEqual(
      ['claude', 'medium', FULL],
    )
    expect(full.find((option) => option.id === 'model')?.choices?.map((c) => c.value)).toEqual([
      'gemini',
      'claude',
    ])
    connection.close()
  })

  it('preserves previously known config options when session/resume returns empty configOptions (#3387)', async () => {
    const agy = flaggedAgy('1.5.20', '--dangerously-skip-permissions')
    const { connection, sent } = agy
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo', { mcpServers: MCP })
    await connection.setConfigOption(sessionId, 'model', 'claude')
    await connection.setConfigOption(sessionId, 'thought_level', 'low')
    sent.length = 0

    agy.onResumeConfig(() => [])
    agy.onSetConfig(() => [])

    const full = await connection.setConfigOption(sessionId, 'mode', FULL)
    expect(agy.methods()).toEqual([
      'resume',
      'set model=claude',
      'set thought_level=low',
      'set mode=default',
    ])
    expect([valueOf(full, 'model'), valueOf(full, 'thought_level'), valueOf(full, 'mode')]).toEqual(
      ['claude', 'low', FULL],
    )
    connection.close()
  })

  it('preserves previously known config options on direct resumeSession when upstream omits them (#3387)', async () => {
    const agy = flaggedAgy('1.5.20', '--dangerously-skip-permissions')
    const { connection } = agy
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    await connection.setConfigOption(sessionId, 'model', 'claude')
    await connection.setConfigOption(sessionId, 'thought_level', 'medium')

    agy.onResumeConfig(() => [agyModes('default')])
    const { config } = await connection.resumeSession(sessionId, '/repo', { fullAccess: true })
    expect([
      valueOf(config, 'model'),
      valueOf(config, 'thought_level'),
      valueOf(config, 'mode'),
    ]).toEqual(['claude', 'medium', FULL])
    connection.close()
  })

  it('preserves fullAccess and app-data-dir routing on transient readHelp timeout and refreshes live via _kettu/router_capabilities (#7855)', async () => {
    let clientCtx: AgentContext | null = null
    const resumeMetas: Array<Record<string, unknown> | undefined> = []
    const ignored: string[] = []

    const makePendingAgy = (version: string) => {
      const app = agent({ name: 'agy-pending' })
        .onRequest(methods.agent.initialize, (ctx) => {
          clientCtx = ctx.client
          return {
            protocolVersion: 1,
            agentCapabilities: {
              loadSession: true,
              sessionCapabilities: { resume: {}, close: {}, fork: {} },
            },
            agentInfo: { name: 'Antigravity ACP Server', version },
            authMethods: [],
            _meta: {
              'sh.kettu/session-flag-pending': '--dangerously-skip-permissions',
              'sh.kettu/session-args-pending': ['--app-data-dir'],
            },
          }
        })
        .onRequest(methods.agent.session.new, () => ({
          sessionId: 's-pending',
          configOptions: [agyModes('default')],
        }))
        .onRequest(methods.agent.session.resume, (ctx) => {
          resumeMetas.push(ctx.params._meta as Record<string, unknown> | undefined)
          return { configOptions: [agyModes('default')] }
        })
      return AcpConnection.connect(inProcessTransport(app), {
        traffic: () => {},
        account: () => {},
        ignored: (_sessionId, detail) => ignored.push(detail),
        log: () => {},
        agentId: 'antigravity',
        name: 'Google Antigravity',
        agyAppDataDir: async (id) => (id === 'ide-1' ? 'antigravity' : 'antigravity-cli'),
      })
    }

    // Old agy (< 1.5.9) still never offers fullAccess even when the router probe is pending.
    const oldConn = makePendingAgy('1.5.8')
    await oldConn.initialize('1.0.0')
    expect(oldConn.offersFullAccess?.()).toBe(false)
    oldConn.close()

    // agy >= 1.5.9 stays usable with Full access and --app-data-dir while help probe is pending.
    resumeMetas.length = 0
    const conn = makePendingAgy('1.6.1')
    try {
      await conn.initialize('1.0.0')
      expect(conn.offersFullAccess?.()).toBe(true)

      const resumed = await conn.resumeSession('ide-1', '/repo', { fullAccess: true })
      expect(resumeMetas[0]).toEqual({
        'sh.kettu/session-args': { '--app-data-dir': 'antigravity' },
        'sh.kettu/session-flag': true,
      })
      expect(valueOf(resumed.config, 'mode')).toBe(FULL)
      expect(resumed.config.find((o) => o.id === 'mode')?.choices?.map((c) => c.value)).toContain(
        FULL,
      )

      // Open a non-full session and register a target to observe live mode menu refresh.
      const opened = await conn.newSession('/repo')
      const { target } = threadTarget()
      target.apply({
        patches: [{ op: 'session.update', changes: { config: opened.config } }],
        effects: [],
      })
      conn.register(opened.sessionId, target)
      expect(
        target
          .context()
          .thread.session.config.find((o) => o.id === 'mode')
          ?.choices?.map((c) => c.value),
      ).toContain(FULL)

      // When a deferred --help probe finishes cleanly without the flag, capabilities and menu update live.
      await clientCtx!.notify('_kettu/router_capabilities', {
        'sh.kettu/session-flag': null,
        'sh.kettu/session-args': [],
      })
      await vi.waitFor(() => {
        expect(conn.offersFullAccess?.()).toBe(false)
        expect(
          target
            .context()
            .thread.session.config.find((o) => o.id === 'mode')
            ?.choices?.map((c) => c.value),
        ).not.toContain(FULL)
      })
      expect(ignored).toEqual([])

      // Subsequent IDE resume omits --app-data-dir and --dangerously-skip-permissions once cleared.
      resumeMetas.length = 0
      await conn.resumeSession('ide-1', '/repo', { fullAccess: true })
      expect(resumeMetas[0]).toBeUndefined()

      // Confirming capabilities later re-enables fullAccess and restores the Full access menu choice.
      await clientCtx!.notify('_kettu/router_capabilities', {
        'sh.kettu/session-flag': '--dangerously-skip-permissions',
        'sh.kettu/session-args': ['--app-data-dir'],
      })
      await vi.waitFor(() => {
        expect(conn.offersFullAccess?.()).toBe(true)
        expect(
          target
            .context()
            .thread.session.config.find((o) => o.id === 'mode')
            ?.choices?.map((c) => c.value),
        ).toContain(FULL)
      })
    } finally {
      conn.close()
    }
  })
})

describe("agy's system prompt", () => {
  const GUIDE = '<kettu-guide>\nYou are working in Kettu.\n</kettu-guide>'

  it('takes the guide and memory in its new session, not ahead of a prompt', async () => {
    const { connection, opened } = connect('1.5.9')
    await connection.initialize('1.0.0')
    expect(connection.systemPromptAppend).toBe(true)
    await connection.newSession('/repo', { systemPromptAppend: GUIDE })
    expect(opened).toEqual([
      { method: 'new', meta: { antigravity: { systemPrompt: { append: GUIDE } } } },
    ])
    connection.close()
  })

  it('sends nothing when the host has no text, and keeps the session as it is on load and resume', async () => {
    const { connection, opened } = connect('1.5.9')
    await connection.initialize('1.0.0')
    await connection.newSession('/repo')
    // agy stores it with the session, so the session's later opens pass it no more.
    await connection.loadSession('s-1', '/repo', { systemPromptAppend: GUIDE })
    await connection.resumeSession('s-1', '/repo', { systemPromptAppend: GUIDE })
    expect(opened).toEqual([
      { method: 'new', meta: undefined },
      { method: 'load', meta: undefined },
      { method: 'resume', meta: undefined },
    ])
    connection.close()
  })

  it('stays unused before 1.5.9 and where agy does not declare it', async () => {
    for (const [version, declared] of [
      ['1.5.8', true],
      ['1.5.9', false],
    ] as const) {
      const { connection, opened } = connect(version, undefined, [], declared)
      await connection.initialize('1.0.0')
      expect(connection.systemPromptAppend).toBe(false)
      await connection.newSession('/repo', { systemPromptAppend: GUIDE })
      expect(opened).toEqual([{ method: 'new', meta: undefined }])
      connection.close()
    }
  })
})

const WAITING = 'the running prompt is waiting for a permission or question answer'
const USAGE = { inputTokens: 10, outputTokens: 2, totalTokens: 12 }

/**
 * agy 1.5.15 as measured: a prompt sent while one runs ends that one with `end_turn` and is
 * answered itself, one sent while a card waits for the user is refused, and a cancel ends the
 * prompt that runs. A prompt runs until the test ends it, or a later prompt or a cancel does.
 */
function steeringAgy(version = '1.5.15') {
  const prompts: string[] = []
  const state = { asking: false }
  let running: ((reason: 'end_turn' | 'cancelled') => void) | null = null
  let client: AgentContext | null = null
  const app = agent({ name: 'agy-test' })
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
      agentInfo: { name: 'Antigravity ACP Server', version },
      authMethods: [],
    }))
    .onRequest(methods.agent.session.new, () => ({ sessionId: 's-1' }))
    .onRequest(methods.agent.session.prompt, async (ctx) => {
      if (state.asking) throw new RequestError(-32603, `${WAITING}; answer it first`)
      const [block] = ctx.params.prompt
      prompts.push(block?.type === 'text' ? block.text : '')
      client = ctx.client
      running?.('end_turn')
      const stopReason = await new Promise<'end_turn' | 'cancelled'>((resolve) => {
        running = resolve
      })
      return { stopReason, usage: USAGE }
    })
    .onNotification(methods.agent.session.cancel, () => {
      running?.('cancelled')
      running = null
    })
  const connection = AcpConnection.connect(inProcessTransport(app), {
    traffic: () => {},
    account: () => {},
    ignored: () => {},
    log: () => {},
    agentId: 'antigravity',
    name: 'Google Antigravity',
  })
  return {
    connection,
    prompts,
    state,
    say: (text: string) =>
      client!.notify(
        methods.client.session.update,
        update('s-1', {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text },
        }),
      ),
    end: () => {
      running?.('end_turn')
      running = null
    },
  }
}

const text = (value: string) => [{ type: 'text' as const, text: value }]

describe("agy's steering", () => {
  it('takes a message into the running turn, which ends with the last prompt and both their tokens', async () => {
    const agy = steeringAgy()
    const { connection } = agy
    expect((await connection.initialize('1.0.0')).capabilities.steering).toBe(true)
    const { sessionId } = await connection.newSession('/repo')
    const thread = threadTarget()
    connection.register(sessionId, thread.target)
    let ended = false
    const turn = connection.prompt(sessionId, text('go')).finally(() => (ended = true))
    await vi.waitFor(() => expect(agy.prompts).toEqual(['go']))

    await expect(connection.steer(sessionId, text('and this'))).resolves.toBe('injected')
    expect(agy.prompts).toEqual(['go', 'and this'])
    await agy.say('Both done.')
    // agy answered the first prompt as it took the second; the turn is the second's too.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(ended).toBe(false)
    agy.end()
    const result = await turn
    expect(result.stopReason).toBe('end_turn')
    expect(result.tokens).toMatchObject({ total: 24, output: 4 })
    const replies = thread.entries().filter((entry) => entry.kind === 'agent')
    expect(replies.map((entry) => entry.kind === 'agent' && entry.markdown)).toEqual(['Both done.'])
    connection.close()
  })

  it('leaves the message out with no turn running, or while a card waits for the user', async () => {
    const agy = steeringAgy()
    const { connection } = agy
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    connection.register(sessionId, threadTarget().target)
    await expect(connection.steer(sessionId, text('early'))).resolves.toBe('promptRequired')
    expect(agy.prompts).toEqual([])

    const turn = connection.prompt(sessionId, text('go'))
    await vi.waitFor(() => expect(agy.prompts).toEqual(['go']))
    agy.state.asking = true
    await expect(connection.steer(sessionId, text('meanwhile'))).resolves.toBe('promptRequired')
    agy.state.asking = false
    agy.end()
    const result = await turn
    expect(result).toMatchObject({ stopReason: 'end_turn', tokens: { total: 12 } })
    expect(agy.prompts).toEqual(['go'])
    await expect(connection.steer(sessionId, text('late'))).resolves.toBe('promptRequired')
    connection.close()
  })

  it('cancels the turn in the prompt steered into it', async () => {
    const agy = steeringAgy()
    const { connection } = agy
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    connection.register(sessionId, threadTarget().target)
    const turn = connection.prompt(sessionId, text('go'))
    await vi.waitFor(() => expect(agy.prompts).toEqual(['go']))
    await expect(connection.steer(sessionId, text('more'))).resolves.toBe('injected')
    await connection.cancel(sessionId)
    expect((await turn).stopReason).toBe('cancelled')
    connection.close()
  })

  it('is not offered before 1.5.15', async () => {
    const { connection } = steeringAgy('1.5.14')
    expect((await connection.initialize('1.0.0')).capabilities.steering).toBe(false)
    connection.close()
  })
})

const DAEMON = {
  CommandLine: 'python3 -m http.server 8765',
  IsDaemon: true,
  WaitMsBeforeAsync: 1000,
  toolSummary: 'Start HTTP server',
}

/** agy's `run_command` call of the server as 1.5.15 reports it, with `result` as its content. */
function daemon(status: 'in_progress' | 'completed' | 'failed', result?: string) {
  return {
    sessionUpdate: status === 'in_progress' ? 'tool_call' : 'tool_call_update',
    toolCallId: 'call-1',
    name: 'run_command',
    kind: 'execute',
    title: DAEMON.CommandLine,
    rawInput: DAEMON,
    status,
    ...(result === undefined
      ? {}
      : { content: [{ type: 'content', content: { type: 'text', text: result } }] }),
  }
}

/** A thread target that also keeps the effects applied to it. */
function recording() {
  const thread = threadTarget()
  const effects: MapperEffect[] = []
  const apply = thread.target.apply
  thread.target.apply = (output) => {
    effects.push(...output.effects)
    apply(output)
  }
  const last = <K extends MapperEffect['kind']>(kind: K) =>
    effects.findLast((effect): effect is Extract<MapperEffect, { kind: K }> => effect.kind === kind)
  const row = () => thread.entries().find((entry) => entry.id === 't:call-1')
  return { ...thread, effects, last, row }
}

describe("agy's commands that outlive their turn", () => {
  it("keep a server's call running past its turn on the board, until agy reports its end", async () => {
    let client!: AgentContext
    const { connection } = connect('1.5.15', async (agent, sessionId) => {
      client = agent
      await agent.notify(methods.client.session.update, update(sessionId, daemon('in_progress')))
      // A command that ends in its turn is no task.
      const echo = {
        ...daemon('in_progress'),
        toolCallId: 'call-2',
        rawInput: { CommandLine: 'echo hi' },
      }
      await agent.notify(methods.client.session.update, update(sessionId, echo))
      await agent.notify(
        methods.client.session.update,
        update(sessionId, { ...echo, sessionUpdate: 'tool_call_update', status: 'completed' }),
      )
    })
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const thread = recording()
    connection.register(sessionId, thread.target)
    await connection.prompt(sessionId, text('serve it'))

    expect(thread.row()).toMatchObject({ status: 'in_progress' })
    expect(thread.last('tasks')?.tasks).toEqual([
      {
        id: 'call-1',
        kind: 'shell',
        title: 'Start HTTP server',
        command: 'python3 -m http.server 8765',
        status: 'running',
        startedAt: expect.any(Number),
        endedAt: null,
        summary: null,
        entryId: 't:call-1',
        stopCapability: 'process_tree',
        outputReadable: true,
        daemon: true,
      },
    ])
    expect(thread.last('backgroundRunning')).toMatchObject({ running: true, listed: false })

    // The server stops between turns, and agy says so on the call that started it.
    const output = 'Serving HTTP on :: port 8765 (http://[::]:8765/) ...\r\n'
    await client.notify(
      methods.client.session.update,
      update(
        sessionId,
        daemon(
          'failed',
          `Command was terminated by signal or canceled.\n\nCommand output:\n${output}`,
        ),
      ),
    )
    await vi.waitFor(() => expect(thread.row()).toMatchObject({ status: 'failed' }))
    expect(thread.row()).toMatchObject({
      content: [
        {
          type: 'markdown',
          markdown: '```\nServing HTTP on :: port 8765 (http://[::]:8765/) ...\n```',
        },
      ],
    })
    expect(thread.last('tasks')?.tasks).toMatchObject([
      {
        id: 'call-1',
        status: 'failed',
        endedAt: expect.any(Number),
        summary: 'Command was terminated by signal or canceled.',
      },
    ])
    expect(thread.last('backgroundRunning')).toMatchObject({ running: false })
    connection.close()
  })

  it('end in a later turn, on the call that started them', async () => {
    let turns = 0
    const { connection } = connect('1.5.15', async (agent, sessionId) => {
      const value =
        ++turns === 1
          ? daemon('in_progress')
          : daemon('completed', 'Command exited with code 0.\n\nCommand output:\nfinished-bg\r\n')
      await agent.notify(methods.client.session.update, update(sessionId, value))
    })
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const thread = recording()
    connection.register(sessionId, thread.target)
    await connection.prompt(sessionId, text('start it'))
    expect(thread.last('backgroundRunning')).toMatchObject({ running: true })

    await connection.prompt(sessionId, text('anything else?'))
    expect(thread.row()).toMatchObject({
      status: 'completed',
      content: [{ type: 'markdown', markdown: '```\nfinished-bg\n```' }],
    })
    expect(thread.last('tasks')?.tasks).toMatchObject([
      { id: 'call-1', status: 'completed', summary: 'Command exited with code 0.' },
    ])
    expect(thread.last('backgroundRunning')).toMatchObject({ running: false })
    connection.close()
  })

  it('hold a switch of full access until they end, since the restart would stop them', async () => {
    const agy = flaggedAgy('1.5.9', '--dangerously-skip-permissions')
    const { connection, sent } = agy
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const { target } = threadTarget()
    let config = await connection.setConfigOption(sessionId, 'mode', 'default')
    target.apply({ patches: [{ op: 'session.update', changes: { config } }], effects: [] })
    connection.register(sessionId, target)
    let client!: AgentContext
    agy.send(async (agent, id) => {
      client = agent
      await agent.notify(methods.client.session.update, update(id, daemon('in_progress')))
    })
    await connection.prompt(sessionId, text('serve it'))
    sent.length = 0

    config = await connection.setConfigOption(sessionId, 'mode', FULL)
    expect(valueOf(config, 'mode')).toBe('default')
    expect(config.find((option) => option.id === 'mode')?.pending).toEqual({
      value: FULL,
      wait: 'background',
    })
    expect(agy.methods()).toEqual([])
    await client.notify(methods.client.session.update, update(sessionId, daemon('failed')))
    await vi.waitFor(() =>
      expect(valueOf(target.context().thread.session.config, 'mode')).toBe(FULL),
    )
    expect(
      target.context().thread.session.config.find((option) => option.id === 'mode')?.pending,
    ).toBeUndefined()
    expect(agy.methods()).toEqual(['resume'])
    connection.close()
  })

  it('updates pending reason from turn to background when a daemon outlives the turn', async () => {
    const agy = flaggedAgy('1.5.9', '--dangerously-skip-permissions')
    const { connection } = agy
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const { target } = threadTarget()
    let config = await connection.setConfigOption(sessionId, 'mode', 'auto')
    target.apply({ patches: [{ op: 'session.update', changes: { config } }], effects: [] })
    connection.register(sessionId, target)
    let client!: AgentContext
    agy.send(async (agent, id) => {
      client = agent
      await agent.notify(methods.client.session.update, update(id, daemon('in_progress')))
    })

    const release = agy.hold()
    const turn = connection.prompt(sessionId, text('serve it'))
    await vi.waitFor(() => expect(client).toBeDefined())

    config = await connection.setConfigOption(sessionId, 'mode', FULL)
    expect(config.find((option) => option.id === 'mode')?.pending).toEqual({
      value: FULL,
      wait: 'turn',
    })

    release()
    await turn
    // 回合已结束但常驻后台命令仍在跑，等待原因自动从 turn 更新为 background。
    expect(
      target.context().thread.session.config.find((option) => option.id === 'mode')?.pending,
    ).toEqual({ value: FULL, wait: 'background' })

    await client.notify(methods.client.session.update, update(sessionId, daemon('failed')))
    await vi.waitFor(() =>
      expect(valueOf(target.context().thread.session.config, 'mode')).toBe(FULL),
    )
    connection.close()
  })

  it('clears a pending full-access switch when a cancelled turn still leaves a daemon running, warning in thread and logs (#11706)', async () => {
    const agy = flaggedAgy('1.5.9', '--dangerously-skip-permissions')
    const { connection, logs } = agy
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const { target, entries } = threadTarget()
    let config = await connection.setConfigOption(sessionId, 'mode', 'auto')
    target.apply({ patches: [{ op: 'session.update', changes: { config } }], effects: [] })
    connection.register(sessionId, target)
    agy.setStopReason('cancelled')
    let client!: AgentContext
    agy.send(async (agent, id) => {
      client = agent
      await agent.notify(methods.client.session.update, update(id, daemon('in_progress')))
    })

    const release = agy.hold()
    const turn = connection.prompt(sessionId, text('serve it'))
    await vi.waitFor(() => expect(client).toBeDefined())

    config = await connection.setConfigOption(sessionId, 'mode', FULL)
    expect(config.find((option) => option.id === 'mode')?.pending).toEqual({
      value: FULL,
      wait: 'turn',
    })

    release()
    await turn
    await vi.waitFor(() => {
      const mode = target.context().thread.session.config.find((option) => option.id === 'mode')!
      expect(mode.value).toBe('auto')
      expect(mode.pending).toBeUndefined()
    })
    expect(agy.methods()).not.toContain('resume')

    const notices = entries().filter(
      (entry): entry is Extract<ThreadEntry, { kind: 'notice' }> => entry.kind === 'notice',
    )
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({
      kind: 'notice',
      severity: 'warning',
    })
    expect(notices[0]!.title).toContain('Full access')
    expect(notices[0]!.description).toContain('Auto')
    expect(notices[0]!.description).toMatch(/switch again/i)
    expect(
      logs.some(
        (entry) =>
          entry.level === 'warn' &&
          entry.message.includes(sessionId) &&
          entry.message.includes(FULL),
      ),
    ).toBe(true)
    connection.close()
  })

  it('warns in thread and logs when a cancelled turn clears pending Full access while a subagent is still running (#11706)', async () => {
    const agy = flaggedAgy(
      '1.5.18',
      '--dangerously-skip-permissions',
      false,
      {},
      {
        agyStore: async (parents) =>
          parents.includes('s-1')
            ? [
                {
                  id: 'child-1',
                  parentId: 's-1',
                  status: 'CASCADE_RUN_STATUS_RUNNING',
                  killed: false,
                  agent: 'worker',
                  title: 'Swarm worker',
                },
              ]
            : [],
      },
    )
    const { connection, logs } = agy
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const { target, entries, effects } = recording()
    let config = await connection.setConfigOption(sessionId, 'mode', 'auto')
    target.apply({ patches: [{ op: 'session.update', changes: { config } }], effects: [] })
    connection.register(sessionId, target)
    agy.setStopReason('cancelled')
    let client!: AgentContext
    agy.send(async (agent, id) => {
      client = agent
      await agent.notify(
        methods.client.session.update,
        update(id, {
          sessionUpdate: 'tool_call',
          toolCallId: 'sub-run-1',
          name: 'invoke_subagent',
          kind: 'other',
          status: 'completed',
          title: 'Invoke subagent',
          rawInput: { role: 'Worker', prompt: 'Keep running' },
        }),
      )
    })

    const release = agy.hold()
    const turn = connection.prompt(sessionId, text('spawn worker'))
    await vi.waitFor(() => expect(client).toBeDefined())
    await vi.waitFor(() =>
      expect(
        effects.some(
          (effect) =>
            effect.kind === 'subagent' &&
            effect.sessionId === 'child-1' &&
            effect.state?.kind === 'running',
        ),
      ).toBe(true),
    )

    config = await connection.setConfigOption(sessionId, 'mode', FULL)
    expect(config.find((option) => option.id === 'mode')?.pending).toEqual({
      value: FULL,
      wait: 'turn',
    })

    release()
    await turn
    await vi.waitFor(() => {
      const mode = target.context().thread.session.config.find((option) => option.id === 'mode')!
      expect(mode.value).toBe('auto')
      expect(mode.pending).toBeUndefined()
    })
    const notices = entries().filter(
      (entry): entry is Extract<ThreadEntry, { kind: 'notice' }> => entry.kind === 'notice',
    )
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({ kind: 'notice', severity: 'warning' })
    expect(notices[0]!.title).toContain('Full access')
    expect(notices[0]!.description).toContain('Auto')
    expect(
      logs.some(
        (entry) =>
          entry.level === 'warn' &&
          entry.message.includes(sessionId) &&
          entry.message.includes(FULL),
      ),
    ).toBe(true)
    connection.close()
  })

  it('localizes the cancelled pending-switch notice in zh-CN and stays silent on user cancel or successful switch (#11706)', async () => {
    setLocale('zh-CN')
    const agy = flaggedAgy('1.5.9', '--dangerously-skip-permissions')
    const { connection, logs } = agy
    try {
      await connection.initialize('1.0.0')
      const { sessionId } = await connection.newSession('/repo')
      const { target, entries } = threadTarget()
      let config = await connection.setConfigOption(sessionId, 'mode', 'auto')
      target.apply({ patches: [{ op: 'session.update', changes: { config } }], effects: [] })
      connection.register(sessionId, target)
      agy.sent.length = 0

      // 1. User cancels pending switch themselves -> no notice, no warning log.
      let release = agy.hold()
      let turn = connection.prompt(sessionId, text('work 1'))
      await vi.waitFor(() => expect(agy.methods()).toEqual(['prompt']))
      await connection.setConfigOption(sessionId, 'mode', FULL)
      await connection.setConfigOption(sessionId, 'mode', 'auto')
      release()
      await turn
      expect(entries().filter((e) => e.kind === 'notice')).toEqual([])
      expect(logs.filter((l) => l.level === 'warn')).toEqual([])

      // 2. Pending switch succeeds at turn end -> no notice, no warning log.
      release = agy.hold()
      turn = connection.prompt(sessionId, text('work 2'))
      await vi.waitFor(() => expect(agy.methods()).toEqual(['prompt', 'prompt']))
      await connection.setConfigOption(sessionId, 'mode', FULL)
      release()
      await turn
      await vi.waitFor(() => {
        expect(valueOf(target.context().thread.session.config, 'mode')).toBe(FULL)
      })
      expect(entries().filter((e) => e.kind === 'notice')).toEqual([])
      expect(logs.filter((l) => l.level === 'warn')).toEqual([])

      // 3. Leaving Full access while a daemon runs and turn is cancelled -> zh-CN notice & warn log.
      agy.setStopReason('cancelled')
      let client!: AgentContext
      agy.send(async (agent, id) => {
        client = agent
        await agent.notify(methods.client.session.update, update(id, daemon('in_progress')))
      })
      release = agy.hold()
      turn = connection.prompt(sessionId, text('serve it'))
      await vi.waitFor(() => expect(client).toBeDefined())
      config = await connection.setConfigOption(sessionId, 'mode', 'auto')
      expect(config.find((option) => option.id === 'mode')?.pending).toEqual({
        value: 'auto',
        wait: 'turn',
      })
      release()
      await turn

      await vi.waitFor(() => {
        const notices = entries().filter(
          (entry): entry is Extract<ThreadEntry, { kind: 'notice' }> => entry.kind === 'notice',
        )
        expect(notices).toHaveLength(1)
        expect(notices[0]!.severity).toBe('warning')
        expect(notices[0]!.title).toContain('自动')
        expect(notices[0]!.description).toContain('完全访问')
      })
      expect(logs.some((entry) => entry.level === 'warn' && entry.message.includes('auto'))).toBe(
        true,
      )
    } finally {
      setLocale('en')
      connection.close()
    }
  })

  it('clears prompting and pending switch on unregister so a reopened session is unaffected by a late old prompt exit', async () => {
    const agy = flaggedAgy('1.5.9', '--dangerously-skip-permissions')
    const { connection, sent } = agy
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const { target } = threadTarget()
    const initial = await connection.setConfigOption(sessionId, 'mode', 'default')
    target.apply({ patches: [{ op: 'session.update', changes: { config: initial } }], effects: [] })
    connection.register(sessionId, target)
    sent.length = 0

    // Start a prompt that hangs past unregister/detach, simulating a child process killed 5s later.
    const releaseOldPrompt = agy.hold()
    const oldTurn = connection.prompt(sessionId, text('hung turn'))
    await vi.waitFor(() => expect(agy.methods()).toEqual(['prompt']))

    const queued = await connection.setConfigOption(sessionId, 'mode', FULL)
    expect(queued.find((option) => option.id === 'mode')?.pending).toEqual({
      value: FULL,
      wait: 'turn',
    })

    // Detach the session while the old prompt is still in flight.
    connection.unregister(sessionId, target)
    sent.length = 0

    // Reopen and switch to Full access immediately; stale prompting state must not block or pend.
    connection.reopen(sessionId)
    await connection.resumeSession(sessionId, '/repo')
    connection.register(sessionId, target)
    sent.length = 0

    const switched = await connection.setConfigOption(sessionId, 'mode', FULL)
    expect(valueOf(switched, 'mode')).toBe(FULL)
    expect(switched.find((option) => option.id === 'mode')?.pending).toBeUndefined()
    expect(agy.methods()).toEqual(['resume'])
    sent.length = 0

    // Start a new turn on the reopened session; when the old prompt finally exits, it must not
    // clear the new turn's prompting token.
    const releaseNewPrompt = agy.hold()
    const newTurn = connection.prompt(sessionId, text('fresh turn'))
    await vi.waitFor(() => expect(agy.methods()).toEqual(['prompt']))

    releaseOldPrompt()
    await oldTurn

    const leaving = await connection.setConfigOption(sessionId, 'mode', 'default')
    expect(leaving.find((option) => option.id === 'mode')?.pending).toEqual({
      value: 'default',
      wait: 'turn',
    })

    releaseNewPrompt()
    await newTurn
    await vi.waitFor(() => {
      expect(valueOf(target.context().thread.session.config, 'mode')).toBe('default')
    })
    connection.close()
  })

  it('does not restart an unregistered session when its in-flight prompt finishes later', async () => {
    const agy = flaggedAgy('1.5.9', '--dangerously-skip-permissions')
    const { connection, sent } = agy
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const { target } = threadTarget()
    connection.register(sessionId, target)
    sent.length = 0

    const release = agy.hold()
    const turn = connection.prompt(sessionId, text('stopping'))
    await vi.waitFor(() => expect(agy.methods()).toEqual(['prompt']))
    await connection.setConfigOption(sessionId, 'mode', FULL)

    connection.unregister(sessionId, target)
    sent.length = 0

    release()
    await turn
    expect(agy.methods()).toEqual([])
    connection.close()
  })
})

describe("agy's metrics and context estimates", () => {
  it('在每次模型调用后写入 lastRequest，并为 Antigravity 暴露 readContextEstimates', async () => {
    const app = agent({ name: 'agy-test' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.16' },
        authMethods: [],
      }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: 's-metrics' }))
      .onRequest(methods.agent.session.prompt, async (ctx) => {
        await ctx.client.notify(
          methods.client.session.update,
          update(ctx.params.sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Done.' },
          }),
        )
        await ctx.client.notify(
          methods.client.session.update,
          update(ctx.params.sessionId, {
            sessionUpdate: 'usage_update',
            used: 44_636,
            size: 1_048_576,
          }),
        )
        return { stopReason: 'end_turn' as const }
      })

    const receivedServers: string[] = []
    const estimator = {
      read: async (cwd: string, servers: readonly { name: string }[] = []) => {
        receivedServers.push(`${cwd}:${servers.map((s) => s.name).join(',')}`)
        return {
          skills: [{ name: 'frontend-design', tokens: 64 }],
          mcpServers: servers.map((s) => ({ name: s.name, tokens: 120 })),
        }
      },
    } as unknown as AgyContextEstimator

    const connection = AcpConnection.connect(inProcessTransport(app), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
      agentId: 'antigravity',
      name: 'Google Antigravity',
      agyStepReader: async () => ({
        stepIndex: 1,
        model: 'gemini-4-neon-xhigh',
        createdAt: 1_000,
        input: 5_683,
        cacheRead: 38_953,
        cacheWrite: null,
        output: 679,
      }),
      agyContext: estimator,
    })

    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo', { mcpServers: MCP })
    const thread = threadTarget()
    connection.register(sessionId, thread.target)
    await connection.prompt(sessionId, text('go'))

    await vi.waitFor(() =>
      expect(thread.target.context().thread.session.lastRequest).toMatchObject({
        input: 5_683,
        cacheRead: 38_953,
        output: 679,
      }),
    )

    expect(connection.readContextEstimates).toBeDefined()
    const estimates = await connection.readContextEstimates!(sessionId, '/repo')
    expect(estimates).toEqual({
      skills: [{ name: 'frontend-design', tokens: 64 }],
      mcpServers: [{ name: 'kettu', tokens: 120 }],
    })
    expect(receivedServers).toEqual(['/repo:kettu'])
    connection.close()

    // 非 Antigravity 的 ACP 连接不挂载 readContextEstimates。
    const other = AcpConnection.connect(inProcessTransport(app), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
      agentId: 'gemini',
      name: 'Gemini CLI',
    })
    expect(other.readContextEstimates).toBeUndefined()
    other.close()
  })
})

describe('agy 托管 Auto 模式、本会话总是允许与插件预检', () => {
  const OPTIONS = [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
  ]

  it('切入托管 Auto 保持底层 default，切换模型或收到配置更新时保留 Auto，切回 default 不发多余 RPC', async () => {
    const agy = flaggedAgy('1.5.17', '--dangerously-skip-permissions')
    const { connection, sent } = agy
    await connection.initialize('1.0.0')
    const { sessionId, config: opened } = await connection.newSession('/repo')
    const { target } = threadTarget()
    target.apply({ patches: [{ op: 'session.update', changes: { config: opened } }], effects: [] })
    connection.register(sessionId, target)
    sent.length = 0

    // 从 default 切入 Auto：底层已在 default，0 次 RPC。
    const autoConfig = await connection.setConfigOption(sessionId, 'mode', 'auto')
    expect(agy.methods()).toEqual([])
    expect(valueOf(autoConfig, 'mode')).toBe('auto')

    // 切换模型时 agy 回传底层 default，Kettu 必须保持对外展示为 auto。
    const afterModel = await connection.setConfigOption(sessionId, 'model', 'claude')
    expect(agy.methods()).toEqual(['set model=claude'])
    expect(valueOf(afterModel, 'mode')).toBe('auto')
    expect(valueOf(afterModel, 'model')).toBe('claude')
    sent.length = 0

    // 切回 default：底层仍在 default，0 次 RPC 且对外恢复为 default。
    const backDefault = await connection.setConfigOption(sessionId, 'mode', 'default')
    expect(agy.methods()).toEqual([])
    expect(valueOf(backDefault, 'mode')).toBe('default')

    // 进入 plan 再切入 Auto：需要发 set mode=default 让底层退出 Plan 模式。
    await connection.setConfigOption(sessionId, 'mode', 'plan')
    sent.length = 0
    const exitPlanAuto = await connection.setConfigOption(sessionId, 'mode', 'auto')
    expect(agy.methods()).toEqual(['set mode=default'])
    expect(valueOf(exitPlanAuto, 'mode')).toBe('auto')
    connection.close()
  })

  it('当 agy 自身未返回 auto 选项（如企业账号/无沙箱环境）时，由 Kettu 补齐 auto 模式', async () => {
    const app = agent({ name: 'agy-no-auto' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.17' },
        authMethods: [],
      }))
      .onRequest(methods.agent.session.new, () => ({
        sessionId: 's-no-auto',
        configOptions: [
          {
            id: 'mode',
            name: 'Mode',
            category: 'mode',
            type: 'select' as const,
            currentValue: 'default',
            options: [
              { value: 'default', name: 'Default' },
              { value: 'plan', name: 'Plan' },
            ],
          },
        ],
      }))
    const connection = AcpConnection.connect(inProcessTransport(app), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
      agentId: 'antigravity',
      name: 'Google Antigravity',
    })
    await connection.initialize('1.0.0')
    const { sessionId, config } = await connection.newSession('/repo')
    const modeOption = config.find((o) => o.id === 'mode')!
    expect(modeOption.choices!.map((c) => c.value)).toEqual(['default', 'auto', 'plan'])
    const switched = await connection.setConfigOption(sessionId, 'mode', 'auto')
    expect(valueOf(switched, 'mode')).toBe('auto')
    connection.close()
  })

  it('托管 Auto 放行日常操作、拦截删核心文件与改 .env 并透传 destructive 风险与原因，支持本会话总是允许', async () => {
    const requestsSeen: PermissionRequest[] = []
    const answersSent: unknown[] = []
    const { connection } = connect('1.5.17', async (client, sessionId) => {
      const ask = async (
        toolCallId: string,
        name: string,
        rawInput: Record<string, unknown>,
        kind: ToolCallUpdate['kind'] = 'other',
      ) => {
        const tc = {
          sessionUpdate: 'tool_call',
          toolCallId,
          name,
          kind,
          status: 'pending',
          title: `Run ${name}`,
          rawInput,
        }
        await client.notify(methods.client.session.update, update(sessionId, tc))
        answersSent.push(
          await client.request(methods.client.session.requestPermission, {
            sessionId,
            toolCall: tc,
            options: OPTIONS,
          } as never),
        )
      }
      // 1. 工作区常规编辑、写 /tmp、安全命令、只读外部 MCP -> 全部自动放行（不弹窗）
      await ask('tc-edit-ok', 'edit_file', { Path: '/repo/src/app.ts' }, 'edit')
      await ask('tc-tmp-ok', 'write_file', { Path: '/tmp/driver/verify.mjs' }, 'edit')
      await ask(
        'tc-cmd-ok',
        'run_command',
        { CommandLine: 'du -sh /tmp/ 2>/dev/null | head -n 5' },
        'execute',
      )
      await ask('tc-mcp-ok', 'mcp_github_get_commit', { owner: 'a', repo: 'b', sha: '1' })
      // 2. 删除核心文件 & 修改 .env -> destructive 拦截，且不提供本会话总是允许
      await ask('tc-rm-core', 'run_command', { CommandLine: 'rm -f package.json' }, 'execute')
      await ask('tc-edit-env', 'edit_file', { Path: '/repo/.env' }, 'edit')
      // 3. 工作区外普通目录写入 -> risky 拦截 + 合成「本会话总是允许」，选中后同目录第二次 0 弹窗
      await ask('tc-outside-1', 'write_file', { Path: '/Users/dev/Desktop/a.txt' }, 'edit')
      await ask('tc-outside-2', 'write_file', { Path: '/Users/dev/Desktop/b.txt' }, 'edit')
    })

    await connection.initialize('1.0.0')
    const { sessionId, config } = await connection.newSession('/repo', {
      mcpServers: [{ type: 'http', name: 'github', url: 'http://127.0.0.1:1/mcp', headers: [] }],
    })
    const base = threadTarget()
    const target: SessionTarget = {
      ...base.target,
      requestPermission: async (req) => {
        requestsSeen.push(req)
        base.target.apply(req.output)
        // 对工作区外普通目录写入选择合成的「本会话总是允许」选项。
        const always = req.options.find((o) => o.kind === 'allow_always')
        if (req.toolCallId === 'tc-outside-1' && always) return { optionId: always.id }
        return { optionId: 'deny' }
      },
    }
    target.apply({ patches: [{ op: 'session.update', changes: { config } }], effects: [] })
    connection.register(sessionId, target)
    await connection.setConfigOption(sessionId, 'mode', 'auto')
    await connection.prompt(sessionId, [{ type: 'text', text: 'go' }])

    // 只有 rm-core、edit-env 和首次 outside 写入弹出审批卡；其余全部自动放行。
    expect(requestsSeen.map((r) => r.toolCallId)).toEqual([
      'tc-rm-core',
      'tc-edit-env',
      'tc-outside-1',
    ])
    // 删除核心文件与改 .env 均为 destructive，带拦截原因，且禁止 allow_always。
    expect(requestsSeen[0]).toMatchObject({ risk: 'destructive' })
    expect(requestsSeen[0]!.reason).toContain('package.json')
    expect(requestsSeen[0]!.options.some((o) => o.kind === 'allow_always')).toBe(false)

    expect(requestsSeen[1]).toMatchObject({ risk: 'destructive' })
    expect(requestsSeen[1]!.reason).toContain('.env')
    expect(requestsSeen[1]!.options.some((o) => o.kind === 'allow_always')).toBe(false)

    // 首次工作区外写入为 risky，并带有合成的 allow_always 选项；回传给 agy 的必须是原 allow_once ID。
    expect(requestsSeen[2]).toMatchObject({ risk: 'risky' })
    expect(requestsSeen[2]!.options.some((o) => o.kind === 'allow_always')).toBe(true)

    expect(answersSent).toEqual([
      { outcome: { outcome: 'selected', optionId: 'allow' } },
      { outcome: { outcome: 'selected', optionId: 'allow' } },
      { outcome: { outcome: 'selected', optionId: 'allow' } },
      { outcome: { outcome: 'selected', optionId: 'allow' } },
      { outcome: { outcome: 'selected', optionId: 'deny' } },
      { outcome: { outcome: 'selected', optionId: 'deny' } },
      { outcome: { outcome: 'selected', optionId: 'allow' } },
      { outcome: { outcome: 'selected', optionId: 'allow' } },
    ])
    connection.close()
  })

  it('遵循 PLUG-7：即便在 Auto 模式下命中自动放行，插件预检钩子仍可拒绝工具调用', async () => {
    const answersSent: unknown[] = []
    const { connection } = connect('1.5.17', async (client, sessionId) => {
      const tc = {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-plugin-block',
        name: 'edit_file',
        kind: 'edit' as const,
        status: 'pending' as const,
        title: 'Edit src/app.ts',
        rawInput: { Path: '/repo/src/app.ts' },
      }
      await client.notify(methods.client.session.update, update(sessionId, tc))
      answersSent.push(
        await client.request(methods.client.session.requestPermission, {
          sessionId,
          toolCall: tc,
          options: OPTIONS,
        } as never),
      )
    })

    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const base = threadTarget()
    const pluginChecks: string[] = []
    const target: SessionTarget = {
      ...base.target,
      hasPermissionPlugins: () => true,
      checkPermissionPlugin: async (req) => {
        pluginChecks.push(req.toolCallId)
        return { optionId: 'deny' }
      },
    }
    connection.register(sessionId, target)
    await connection.setConfigOption(sessionId, 'mode', 'auto')
    await connection.prompt(sessionId, [{ type: 'text', text: 'go' }])

    expect(pluginChecks).toEqual(['tc-plugin-block'])
    expect(base.asked).toEqual([])
    expect(answersSent).toEqual([{ outcome: { outcome: 'selected', optionId: 'deny' } }])
    connection.close()
  })

  it('在回合运行期间挂起切换完全访问时立即自动放行工具权限（遵守 PLUG-7），取消挂起后恢复弹窗', async () => {
    const agy = flaggedAgy('1.5.9', '--dangerously-skip-permissions')
    const { connection } = agy
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')

    let denyByPlugin = false
    const asked: PermissionRequest[] = []
    const base = threadTarget()
    const target: SessionTarget = {
      ...base.target,
      requestPermission: async (req) => {
        asked.push(req)
        base.target.apply(req.output)
        return { optionId: 'deny' }
      },
      hasPermissionPlugins: () => denyByPlugin,
      checkPermissionPlugin: async () => (denyByPlugin ? { optionId: 'deny' } : null),
    }
    const initConfig = await connection.setConfigOption(sessionId, 'mode', 'default')
    target.apply({
      patches: [{ op: 'session.update', changes: { config: initConfig } }],
      effects: [],
    })
    connection.register(sessionId, target)

    let client!: AgentContext
    agy.send(async (agent) => {
      client = agent
    })
    const release = agy.hold()
    const turn = connection.prompt(sessionId, [{ type: 'text', text: 'do work' }])
    await vi.waitFor(() => expect(client).toBeDefined())

    // 回合运行中切到完全访问 -> 挂起重启（pending: FULL），但当前回合内不再反复弹窗。
    const queued = await connection.setConfigOption(sessionId, 'mode', FULL)
    expect(queued.find((o) => o.id === 'mode')?.pending).toEqual({ value: FULL, wait: 'turn' })

    const askTool = (toolCallId: string, command: string) =>
      client.request(methods.client.session.requestPermission, {
        sessionId,
        toolCall: {
          sessionUpdate: 'tool_call',
          toolCallId,
          name: 'run_command',
          kind: 'execute',
          status: 'pending',
          title: command,
          rawInput: { CommandLine: command },
        },
        options: OPTIONS,
      } as never)

    const autoAllowed = await askTool('tc-full-pending-1', 'rm -rf tmp-out')
    expect(autoAllowed).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
    expect(asked).toHaveLength(0)

    // PLUG-7：插件拒绝时仍需拦下。
    denyByPlugin = true
    const pluginDenied = await askTool('tc-full-pending-2', 'rm -rf secret')
    expect(pluginDenied).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
    expect(asked).toHaveLength(0)
    denyByPlugin = false

    // 用户取消挂起切回 default 后，后续请求恢复弹窗。
    await connection.setConfigOption(sessionId, 'mode', 'default')
    const backToAsk = await askTool('tc-after-cancel', 'echo hi')
    expect(asked.map((r) => r.toolCallId)).toEqual(['tc-after-cancel'])
    expect(backToAsk).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })

    release()
    await turn
    connection.close()
  })

  it('preserves open thoughts and scope claims when an auto-allowed permission plugin preflight allows', async () => {
    const agy = flaggedAgy('1.5.9', '--dangerously-skip-permissions')
    const { connection } = agy
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')

    let now = 1_000
    const base = threadTarget()
    const pluginChecks: string[] = []
    const target: SessionTarget = {
      ...base.target,
      context: () => ({ ...base.target.context(), now }),
      hasPermissionPlugins: () => true,
      checkPermissionPlugin: async (req) => {
        pluginChecks.push(req.toolCallId)
        return null
      },
    }
    connection.register(sessionId, target)
    await connection.setConfigOption(sessionId, 'mode', 'auto')

    let client!: AgentContext
    agy.send(async (agent) => {
      client = agent
    })
    const release = agy.hold()
    const turn = connection.prompt(sessionId, [{ type: 'text', text: 'think then auto-allow' }])
    await vi.waitFor(() => expect(client).toBeDefined())

    // Start a streaming thought.
    await client.notify(
      methods.client.session.update,
      update(sessionId, {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'Considering safe read' },
      }),
    )
    await vi.waitFor(() => expect(base.target.context().scope.thoughts.size).toBe(1))
    const [thoughtId] = [...base.target.context().scope.thoughts.keys()]
    expect(thoughtId).toBeDefined()

    // Auto-allowed tool runs checkPermissionPlugin, which returns null (allow).
    now = 1_400
    const autoAnswer = await client.request(methods.client.session.requestPermission, {
      sessionId,
      toolCall: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-auto-read',
        name: 'view_file',
        kind: 'read',
        status: 'pending',
        title: 'Read README.md',
        rawInput: { AbsolutePath: '/repo/README.md' },
      },
      options: OPTIONS,
    } as never)
    expect(autoAnswer).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
    expect(pluginChecks).toEqual(['tc-auto-read'])
    // The discarded preview must not have stripped the thought or claimed the tool ID on live scope.
    expect(base.target.context().scope.thoughts.get(thoughtId!)).toBe(1_000)
    expect(base.target.context().scope.tools.has('tc-auto-read')).toBe(false)
    expect(base.target.context().scope.claimed.has('t:tc-auto-read')).toBe(false)

    // The next visible update settles the thought with its real elapsed duration.
    now = 1_900
    await client.notify(
      methods.client.session.update,
      update(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Done' },
      }),
    )
    await vi.waitFor(() => {
      const entry = base.target.context().thread.byId[thoughtId!]
      expect(entry).toMatchObject({ kind: 'thought', streaming: false, durationMs: 900 })
    })

    release()
    await turn
    connection.close()
  })
})

describe("agy's waiting-on-background detection", () => {
  function waitingAgy(
    version = '1.5.18',
    waitOptions: {
      tailReader?:
        | (() => Promise<{
            stepIndex: number
            type: string
            status: string
            hasToolCalls: boolean
          } | null>)
        | null
      settleMs?: number
      fallbackMs?: number
      retryDelaysMs?: readonly number[]
      process?: Parameters<typeof AcpConnection.connect>[1]['process']
      agyCommandReconcileMs?: number
      processControl?: Parameters<typeof AcpConnection.connect>[1]['processControl']
    } = {},
  ) {
    const prompts: string[] = []
    let client: AgentContext | null = null
    let running: ((reason: 'end_turn' | 'cancelled') => void) | null = null
    const app = agent({ name: 'agy-bg-wait' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
        agentInfo: { name: 'Antigravity ACP Server', version },
        authMethods: [],
      }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: 's-bg' }))
      .onRequest(methods.agent.session.prompt, async (ctx) => {
        const [block] = ctx.params.prompt
        prompts.push(block?.type === 'text' ? block.text : '')
        client = ctx.client
        running?.('end_turn')
        const stopReason = await new Promise<'end_turn' | 'cancelled'>((resolve) => {
          running = resolve
        })
        return { stopReason }
      })
      .onNotification(methods.agent.session.cancel, () => {
        running?.('cancelled')
        running = null
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
      agentId: 'antigravity',
      name: 'Google Antigravity',
      agyTailReader:
        waitOptions.tailReader !== undefined ? waitOptions.tailReader : async () => null,
      agyWaitSettleMs: waitOptions.settleMs ?? 15,
      agyWaitFallbackMs: waitOptions.fallbackMs ?? 2_000,
      agyWaitRetryDelaysMs: waitOptions.retryDelaysMs,
      ...(waitOptions.process ? { process: waitOptions.process } : {}),
      ...(waitOptions.agyCommandReconcileMs !== undefined
        ? { agyCommandReconcileMs: waitOptions.agyCommandReconcileMs }
        : {}),
      ...(waitOptions.processControl ? { processControl: waitOptions.processControl } : {}),
    })

    return {
      connection,
      prompts,
      notify: (payload: Record<string, unknown>) =>
        client!.notify(methods.client.session.update, update('s-bg', payload)),
      askPermission: (toolCall: Record<string, unknown>) =>
        client!.request(methods.client.session.requestPermission, {
          sessionId: 's-bg',
          toolCall,
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        } as never),
      end: () => {
        running?.('end_turn')
        running = null
      },
    }
  }

  it('signals waitingBackground once a reply settles while background work holds session/prompt open, and starts a fresh entry on wakeup', async () => {
    const agy = waitingAgy('1.5.18')
    await agy.connection.initialize('1.0.0')
    const { sessionId } = await agy.connection.newSession('/repo')
    const base = threadTarget()
    const waitingChanges: boolean[] = []
    const target: SessionTarget = {
      ...base.target,
      apply: (output) => {
        base.target.apply(output)
        for (const effect of output.effects) {
          if (effect.kind === 'waitingBackground') {
            waitingChanges.push(effect.waiting)
            // Mirror Sessions.setWaitingBackground settling streaming entries.
            if (effect.waiting) {
              const settled = base
                .entries()
                .filter((entry) => entry.kind === 'agent' && entry.streaming)
                .map((entry) => ({
                  op: 'entry.update' as const,
                  id: entry.id,
                  changes: { streaming: false },
                }))
              if (settled.length > 0) base.target.apply({ patches: settled, effects: [] })
            }
          }
        }
      },
    }
    agy.connection.register(sessionId, target)

    const turn = agy.connection.prompt(sessionId, text('run background work'))
    await vi.waitFor(() => expect(agy.prompts).toEqual(['run background work']))

    await agy.notify({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Started in the background.' },
    })
    await agy.notify({ sessionUpdate: 'usage_update', used: 1000, size: 100_000 })

    await vi.waitFor(() => expect(waitingChanges).toEqual([true]))

    // A later background wakeup clears waitingBackground and opens a separate agent entry.
    await agy.notify({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Background task finished.' },
    })
    await vi.waitFor(() => expect(waitingChanges).toEqual([true, false]))

    agy.end()
    await turn

    const replies = base
      .entries()
      .filter((entry): entry is Extract<ThreadEntry, { kind: 'agent' }> => entry.kind === 'agent')
    expect(replies.map((entry) => entry.markdown)).toEqual([
      'Started in the background.',
      'Background task finished.',
    ])
    agy.connection.close()
  })

  it('does not trigger waitingBackground during hidden tool steps or open permission cards, and clears immediately on steer', async () => {
    const agy = waitingAgy('1.5.18')
    await agy.connection.initialize('1.0.0')
    const { sessionId } = await agy.connection.newSession('/repo')
    const base = threadTarget()
    const waitingChanges: boolean[] = []
    let releaseCard!: () => void
    const target: SessionTarget = {
      ...base.target,
      apply: (output) => {
        base.target.apply(output)
        for (const effect of output.effects) {
          if (effect.kind === 'waitingBackground') waitingChanges.push(effect.waiting)
        }
      },
      requestPermission: async (request) => {
        base.target.apply(request.output)
        await new Promise<void>((resolve) => {
          releaseCard = resolve
        })
        return { optionId: 'allow' }
      },
    }
    agy.connection.register(sessionId, target)

    const turn = agy.connection.prompt(sessionId, text('start'))
    await vi.waitFor(() => expect(agy.prompts).toEqual(['start']))

    // Hidden internal tool call in the same step must count as a tool step and not enter waiting.
    await agy.notify({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Thinking…' },
    })
    await agy.notify({
      sessionUpdate: 'tool_call',
      toolCallId: 'hidden-1',
      name: 'mcp_kettu_suggest_next_message',
      kind: 'other',
      status: 'pending',
      title: 'suggest_next_message',
      rawInput: { message: 'continue' },
    })
    await agy.notify({ sessionUpdate: 'usage_update', used: 1200, size: 100_000 })
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(waitingChanges).toEqual([])

    // An open permission card also suppresses waitingBackground.
    await agy.notify({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Need permission.' },
    })
    const card = agy.askPermission({
      toolCallId: 'perm-1',
      name: 'run_command',
      kind: 'execute',
      status: 'pending',
      title: 'Run shell',
      rawInput: { CommandLine: 'echo hi' },
    })
    await vi.waitFor(() => expect(releaseCard).toBeDefined())
    await agy.notify({ sessionUpdate: 'usage_update', used: 1400, size: 100_000 })
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(waitingChanges).toEqual([])
    releaseCard()
    await card

    // Now finish with a plain reply (no tools) -> enters waitingBackground, then steer clears it.
    await agy.notify({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Waiting on timer.' },
    })
    await agy.notify({ sessionUpdate: 'usage_update', used: 1600, size: 100_000 })
    await vi.waitFor(() => expect(waitingChanges).toEqual([true]))

    await expect(agy.connection.steer(sessionId, text('follow up'))).resolves.toBe('injected')
    expect(waitingChanges).toEqual([true, false])

    agy.end()
    await turn
    agy.connection.close()
  })

  it('does not enable background-wait detection before agy 1.5.15', async () => {
    const agy = waitingAgy('1.5.14')
    await agy.connection.initialize('1.0.0')
    const { sessionId } = await agy.connection.newSession('/repo')
    const base = threadTarget()
    const waitingChanges: boolean[] = []
    agy.connection.register(sessionId, {
      ...base.target,
      apply: (output) => {
        base.target.apply(output)
        for (const effect of output.effects) {
          if (effect.kind === 'waitingBackground') waitingChanges.push(effect.waiting)
        }
      },
    })

    const turn = agy.connection.prompt(sessionId, text('start'))
    await vi.waitFor(() => expect(agy.prompts).toEqual(['start']))
    await agy.notify({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Done.' },
    })
    await agy.notify({ sessionUpdate: 'usage_update', used: 900, size: 100_000 })
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(waitingChanges).toEqual([])
    agy.end()
    await turn
    agy.connection.close()
  })

  it('handles real agy 1.5.18 usage_update-before-tool_call order and delayed transcript flush', async () => {
    let tail: {
      stepIndex: number
      type: string
      status: string
      hasToolCalls: boolean
    } | null = {
      stepIndex: 0,
      type: 'USER_INPUT',
      status: 'DONE',
      hasToolCalls: false,
    }
    const agy = waitingAgy('1.5.18', {
      tailReader: async () => tail,
      settleMs: 30,
      retryDelaysMs: [25, 25, 50],
    })
    await agy.connection.initialize('1.0.0')
    const { sessionId } = await agy.connection.newSession('/repo')
    const base = threadTarget()
    const waitingChanges: boolean[] = []
    const target: SessionTarget = {
      ...base.target,
      apply: (output) => {
        base.target.apply(output)
        for (const effect of output.effects) {
          if (effect.kind === 'waitingBackground') {
            waitingChanges.push(effect.waiting)
            if (effect.waiting) {
              const settled = base
                .entries()
                .filter((entry) => entry.kind === 'agent' && entry.streaming)
                .map((entry) => ({
                  op: 'entry.update' as const,
                  id: entry.id,
                  changes: { streaming: false },
                }))
              if (settled.length > 0) base.target.apply({ patches: settled, effects: [] })
            }
          }
        }
      },
    }
    agy.connection.register(sessionId, target)

    const turn = agy.connection.prompt(sessionId, text('run background build'))
    await vi.waitFor(() => expect(agy.prompts).toEqual(['run background build']))

    // Initial pre-step usage_update { used: 0 } must not trigger waiting.
    await agy.notify({ sessionUpdate: 'usage_update', used: 0, size: 1_048_576 })

    // Step 1: thought -> usage_update -> tool_call -> tool_call_update(in_progress).
    await agy.notify({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'Starting command in background.' },
    })
    tail = { stepIndex: 1, type: 'PLANNER_RESPONSE', status: 'DONE', hasToolCalls: true }
    await agy.notify({ sessionUpdate: 'usage_update', used: 10_780, size: 1_048_576 })
    await agy.notify({
      sessionUpdate: 'tool_call',
      toolCallId: 'cmd-1',
      name: 'run_command',
      kind: 'execute',
      status: 'in_progress',
      title: 'Run build',
      rawInput: { CommandLine: 'npm run build', WaitMsBeforeAsync: 500, toolSummary: 'Build' },
    })
    await agy.notify({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'cmd-1',
      status: 'in_progress',
    })
    tail = { stepIndex: 2, type: 'GENERIC', status: 'RUNNING', hasToolCalls: false }
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(waitingChanges).toEqual([])

    // Step 2: plain reply with usage_update while transcript.jsonl still ends at step 2 GENERIC.
    await agy.notify({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'READY' },
    })
    await agy.notify({ sessionUpdate: 'usage_update', used: 11_029, size: 1_048_576 })

    // Initial settle check sees GENERIC RUNNING, then step 3 flushes during retry window.
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(waitingChanges).toEqual([])
    tail = { stepIndex: 3, type: 'PLANNER_RESPONSE', status: 'DONE', hasToolCalls: false }

    await vi.waitFor(() => expect(waitingChanges).toEqual([true]))

    // Subsequent wakeup clears waitingBackground and opens a fresh agent reply.
    await agy.notify({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Build finished.' },
    })
    await vi.waitFor(() => expect(waitingChanges).toEqual([true, false]))

    agy.end()
    await turn
    const replies = base
      .entries()
      .filter((entry): entry is Extract<ThreadEntry, { kind: 'agent' }> => entry.kind === 'agent')
    expect(replies.map((entry) => entry.markdown)).toEqual(['READY', 'Build finished.'])
    agy.connection.close()
  })

  it('handles hidden suggest_next_message after usage_update followed by the final reply', async () => {
    const agy = waitingAgy('1.5.18', { settleMs: 30 })
    await agy.connection.initialize('1.0.0')
    const { sessionId } = await agy.connection.newSession('/repo')
    const base = threadTarget()
    const waitingChanges: boolean[] = []
    agy.connection.register(sessionId, {
      ...base.target,
      apply: (output) => {
        base.target.apply(output)
        for (const effect of output.effects) {
          if (effect.kind === 'waitingBackground') waitingChanges.push(effect.waiting)
        }
      },
    })

    const turn = agy.connection.prompt(sessionId, text('watch task'))
    await vi.waitFor(() => expect(agy.prompts).toEqual(['watch task']))

    // Step 1: usage_update arrives before hidden suggest_next_message tool_call.
    await agy.notify({ sessionUpdate: 'usage_update', used: 1_200, size: 1_048_576 })
    await agy.notify({
      sessionUpdate: 'tool_call',
      toolCallId: 'hidden-1',
      name: 'mcp_kettu_suggest_next_message',
      kind: 'other',
      status: 'in_progress',
      title: 'suggest_next_message',
      rawInput: { message: 'Check status' },
    })
    await agy.notify({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'hidden-1',
      status: 'completed',
    })
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(waitingChanges).toEqual([])

    // Step 2: final plain reply enters waitingBackground cleanly.
    await agy.notify({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Watching in background.' },
    })
    await agy.notify({ sessionUpdate: 'usage_update', used: 1_400, size: 1_048_576 })
    await vi.waitFor(() => expect(waitingChanges).toEqual([true]))

    agy.end()
    await turn
    agy.connection.close()
  })

  it('maps agy update_steps tool calls into session plan updates without stacking tool rows', async () => {
    const agy = waitingAgy('1.5.18')
    await agy.connection.initialize('1.0.0')
    const { sessionId } = await agy.connection.newSession('/repo')
    const base = threadTarget()
    agy.connection.register(sessionId, base.target)

    const turn = agy.connection.prompt(sessionId, text('run multi-step fix'))
    await vi.waitFor(() => expect(agy.prompts).toEqual(['run multi-step fix']))

    // First update_steps call creates a single plan entry and suppresses the raw tool row.
    await agy.notify({
      sessionUpdate: 'tool_call',
      toolCallId: 'steps-1',
      name: 'update_steps',
      kind: 'other',
      status: 'in_progress',
      title: 'Run update_steps',
      rawInput: {
        steps: [
          { title: 'Inspect codebase', status: 'done' },
          { title: 'Implement fix', status: 'in_progress' },
          { title: 'Optional check', status: 'skipped' },
          { title: 'Run verification', status: 'pending' },
        ],
      },
    })
    // Follow-up completion update without rawInput must stay suppressed and keep the plan intact.
    await agy.notify({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'steps-1',
      status: 'completed',
    })

    const plansAfterFirst = base
      .entries()
      .filter((entry): entry is Extract<ThreadEntry, { kind: 'plan' }> => entry.kind === 'plan')
    expect(plansAfterFirst).toHaveLength(1)
    expect(plansAfterFirst[0]!.items).toEqual([
      { content: 'Inspect codebase', priority: 'medium', status: 'completed' },
      { content: 'Implement fix', priority: 'medium', status: 'in_progress' },
      { content: 'Optional check', priority: 'medium', status: 'completed' },
      { content: 'Run verification', priority: 'medium', status: 'pending' },
    ])
    expect(base.entries().some((entry) => entry.kind === 'tool')).toBe(false)

    // Subsequent update_steps call updates the same plan entry in place (and maps failed -> pending).
    await agy.notify({
      sessionUpdate: 'tool_call',
      toolCallId: 'steps-2',
      name: 'update_steps',
      kind: 'other',
      status: 'completed',
      title: 'Run update_steps',
      rawInput: {
        steps: [
          { title: 'Inspect codebase', status: 'done' },
          { title: 'Implement fix', status: 'done' },
          { title: 'Run verification', status: 'failed' },
        ],
      },
    })
    // Malformed or empty update_steps input is safely ignored without clobbering the current plan.
    await agy.notify({
      sessionUpdate: 'tool_call',
      toolCallId: 'steps-bad',
      name: 'update_steps',
      kind: 'other',
      status: 'completed',
      title: 'Run update_steps',
      rawInput: { steps: [] },
    })

    const plansAfterSecond = base
      .entries()
      .filter((entry): entry is Extract<ThreadEntry, { kind: 'plan' }> => entry.kind === 'plan')
    expect(plansAfterSecond).toHaveLength(1)
    expect(plansAfterSecond[0]!.id).toBe(plansAfterFirst[0]!.id)
    expect(plansAfterSecond[0]!.items).toEqual([
      { content: 'Inspect codebase', priority: 'medium', status: 'completed' },
      { content: 'Implement fix', priority: 'medium', status: 'completed' },
      { content: 'Run verification', priority: 'medium', status: 'pending' },
    ])
    expect(base.entries().some((entry) => entry.kind === 'tool')).toBe(false)

    agy.end()
    await turn
    agy.connection.close()
  })

  it('surfaces agy schedule and NotificationTimeoutSeconds monitors via tasks and scheduled effects, and clears on manage_task kill', async () => {
    const agy = waitingAgy('1.5.18', { settleMs: 25 })
    await agy.connection.initialize('1.0.0')
    const { sessionId } = await agy.connection.newSession('/repo')
    const base = threadTarget()
    const scheduledCounts: number[] = []
    let latestTasks: unknown[] = []
    agy.connection.register(sessionId, {
      ...base.target,
      apply: (output) => {
        base.target.apply(output)
        for (const effect of output.effects) {
          if (effect.kind === 'scheduled') scheduledCounts.push(effect.jobs)
          if (effect.kind === 'tasks') latestTasks = effect.tasks
        }
      },
    })

    const turn = agy.connection.prompt(sessionId, text('monitor and schedule'))
    await vi.waitFor(() => expect(agy.prompts).toEqual(['monitor and schedule']))

    // Start a NotificationTimeoutSeconds command and a daemon cron schedule.
    await agy.notify({
      sessionUpdate: 'tool_call',
      toolCallId: 'mon-1',
      name: 'run_command',
      kind: 'execute',
      status: 'in_progress',
      title: 'pnpm test',
      rawInput: {
        CommandLine: 'pnpm test',
        toolSummary: 'Run test suite',
        NotificationTimeoutSeconds: 90,
      },
    })
    await agy.notify({
      sessionUpdate: 'tool_call',
      toolCallId: 'cron-1',
      name: 'schedule',
      kind: 'other',
      status: 'in_progress',
      title: 'Run schedule',
      rawInput: {
        CronExpression: '*/15 * * * *',
        IsDaemon: true,
        Prompt: 'Check deployment health',
      },
      content: [
        {
          type: 'content',
          content: {
            type: 'text',
            text: 'Tool is running as a background task with task id: s-bg/task-88',
          },
        },
      ],
    })
    await agy.notify({ sessionUpdate: 'usage_update', used: 1_200, size: 1_048_576 })

    // Plain reply settles into waitingBackground -> both monitor & cron surface on the board.
    await agy.notify({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Monitoring tests and polling every 15 minutes.' },
    })
    await agy.notify({ sessionUpdate: 'usage_update', used: 1_400, size: 1_048_576 })

    await vi.waitFor(() => expect(latestTasks).toHaveLength(2))
    expect(scheduledCounts.at(-1)).toBe(1)
    expect(latestTasks).toMatchObject([
      {
        id: 'mon-1',
        kind: 'monitor',
        title: 'Run test suite',
        status: 'running',
        schedule: { mode: 'timeout', durationSeconds: 90 },
      },
      {
        id: 'cron-1',
        kind: 'monitor',
        title: 'Check deployment health',
        status: 'running',
        schedule: { mode: 'cron', cron: '*/15 * * * *', daemon: true },
      },
    ])

    // Killing the cron via manage_task clears the scheduled count and marks the task stopped.
    await agy.notify({
      sessionUpdate: 'tool_call',
      toolCallId: 'kill-1',
      name: 'manage_task',
      kind: 'other',
      status: 'in_progress',
      title: 'Run manage_task',
      rawInput: { Action: 'kill', TaskId: 's-bg/task-88' },
    })
    await agy.notify({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'kill-1',
      status: 'completed',
      content: [
        { type: 'content', content: { type: 'text', text: 'Task "s-bg/task-88" cancelled.' } },
      ],
    })
    await vi.waitFor(() => expect(scheduledCounts.at(-1)).toBe(0))
    expect(latestTasks).toMatchObject([
      { id: 'mon-1', status: 'running' },
      { id: 'cron-1', status: 'stopped' },
    ])

    agy.end()
    await turn
    agy.connection.close()
  })

  it('clears non-daemon schedules on turn end, reconciles empty vs timed-out manage_task list, and clears schedules when session process exits', async () => {
    let listShouldFail = false
    let rootAlive = true
    const rootProc = { pid: 42420, startedAt: 1_700_000_000_000 }
    const agy = waitingAgy('1.5.18', {
      settleMs: 25,
      process: rootProc,
      agyCommandReconcileMs: 25,
      processControl: {
        platform: 'darwin',
        list: async () => [],
        listWithCommand: async () => {
          if (listShouldFail) throw new Error('ps timed out')
          return rootAlive
            ? [
                {
                  pid: rootProc.pid,
                  ppid: 1,
                  pgid: rootProc.pid,
                  startedAt: rootProc.startedAt,
                  command: 'agy --acp',
                },
              ]
            : [{ pid: 99999, ppid: 1, pgid: 99999, startedAt: 1_700_000_000_000, command: 'other' }]
        },
        kill: () => {},
        taskkill: async () => {},
        delay: async () => {},
      },
    })
    await agy.connection.initialize('1.0.0')
    const { sessionId } = await agy.connection.newSession('/repo')
    const base = threadTarget()
    const scheduledCounts: number[] = []
    let latestTasks: BackgroundTaskView[] = []
    agy.connection.register(sessionId, {
      ...base.target,
      apply: (output) => {
        base.target.apply(output)
        for (const effect of output.effects) {
          if (effect.kind === 'scheduled') scheduledCounts.push(effect.jobs)
          if (effect.kind === 'tasks') latestTasks = effect.tasks
        }
      },
    })

    // 1. Arm a non-daemon timer and end the turn before waitingBackground: must clear to 0.
    const turn1 = agy.connection.prompt(sessionId, text('arm one-shot'))
    await vi.waitFor(() => expect(agy.prompts).toEqual(['arm one-shot']))
    await agy.notify({
      sessionUpdate: 'tool_call',
      toolCallId: 'timer-1',
      name: 'schedule',
      kind: 'other',
      status: 'completed',
      title: 'Run schedule',
      rawInput: { DurationSeconds: 600, Prompt: 'Check build in 10m' },
      content: [
        {
          type: 'content',
          content: { type: 'text', text: 'Scheduled timer (running as a background task).' },
        },
      ],
    })
    await vi.waitFor(() => expect(scheduledCounts.at(-1)).toBe(1))
    expect(latestTasks).toMatchObject([{ id: 'timer-1', status: 'running' }])
    agy.end()
    await turn1
    expect(scheduledCounts.at(-1)).toBe(0)
    expect(latestTasks.filter((t) => t.status === 'running')).toEqual([])

    // 2. Arm a daemon cron, keep it across a timed-out manage_task(list), then clear on empty list.
    const turn2 = agy.connection.prompt(sessionId, text('arm daemon cron'))
    await vi.waitFor(() => expect(agy.prompts).toHaveLength(2))
    await agy.notify({
      sessionUpdate: 'tool_call',
      toolCallId: 'cron-d1',
      name: 'schedule',
      kind: 'other',
      status: 'completed',
      title: 'Run schedule',
      rawInput: { CronExpression: '*/10 * * * *', IsDaemon: true, Prompt: 'Poll status' },
      content: [
        {
          type: 'content',
          content: { type: 'text', text: 'Cron is running as a background task.' },
        },
      ],
    })
    await vi.waitFor(() => expect(scheduledCounts.at(-1)).toBe(1))
    // Transient process-list timeout must NOT clear the active cron.
    listShouldFail = true
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(scheduledCounts.at(-1)).toBe(1)
    listShouldFail = false

    // Failed/timed-out manage_task(list) must NOT clear the active cron.
    await agy.notify({
      sessionUpdate: 'tool_call',
      toolCallId: 'list-err',
      name: 'manage_task',
      kind: 'other',
      status: 'failed',
      title: 'Run manage_task',
      rawInput: { Action: 'list' },
      content: [{ type: 'content', content: { type: 'text', text: 'Timed out' } }],
    })
    expect(scheduledCounts.at(-1)).toBe(1)

    // Authoritative empty manage_task(list) clears it.
    await agy.notify({
      sessionUpdate: 'tool_call',
      toolCallId: 'list-ok',
      name: 'manage_task',
      kind: 'other',
      status: 'completed',
      title: 'Run manage_task',
      rawInput: { Action: 'list' },
      content: [
        {
          type: 'content',
          content: { type: 'text', text: 'No background tasks are currently running.' },
        },
      ],
    })
    await vi.waitFor(() => expect(scheduledCounts.at(-1)).toBe(0))
    agy.end()
    await turn2

    // 3. Arm a daemon cron and simulate per-session process exit -> reconciler clears it.
    const turn3 = agy.connection.prompt(sessionId, text('arm daemon cron 2'))
    await vi.waitFor(() => expect(agy.prompts).toHaveLength(3))
    await agy.notify({
      sessionUpdate: 'tool_call',
      toolCallId: 'cron-d2',
      name: 'schedule',
      kind: 'other',
      status: 'completed',
      title: 'Run schedule',
      rawInput: { CronExpression: '0 * * * *', IsDaemon: true, Prompt: 'Hourly check' },
      content: [
        {
          type: 'content',
          content: { type: 'text', text: 'Cron is running as a background task.' },
        },
      ],
    })
    await vi.waitFor(() => expect(scheduledCounts.at(-1)).toBe(1))
    agy.end()
    await turn3
    expect(scheduledCounts.at(-1)).toBe(1)

    rootAlive = false
    await vi.waitFor(() => expect(scheduledCounts.at(-1)).toBe(0))
    expect(latestTasks.filter((t) => t.status === 'running')).toEqual([])

    agy.connection.close()
  })
})

describe('agy per-session app_data_dir routing', () => {
  function routedAgy(options: {
    advertiseAppDataDir?: boolean
    advertiseFullAccess?: boolean
    resolveDir: (sessionId: string) => Promise<string | null>
  }) {
    const requests: { method: string; sessionId?: string; meta: unknown }[] = []
    let next = 0
    const app = agent({ name: 'agy-routed' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, close: {}, load: {}, list: {} },
        },
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.18' },
        _meta: {
          ...(options.advertiseFullAccess !== false
            ? { 'sh.kettu/session-flag': '--dangerously-skip-permissions' }
            : {}),
          ...(options.advertiseAppDataDir !== false
            ? { 'sh.kettu/session-args': ['--app-data-dir'] }
            : {}),
        },
      }))
      .onRequest(methods.agent.session.new, (ctx) => {
        const sessionId = `new-${++next}`
        requests.push({ method: 'new', sessionId, meta: ctx.params._meta })
        return { sessionId, configOptions: [agyModes('default')] }
      })
      .onRequest(methods.agent.session.load, (ctx) => {
        requests.push({ method: 'load', sessionId: ctx.params.sessionId, meta: ctx.params._meta })
        return { configOptions: [agyModes('default')] }
      })
      .onRequest(methods.agent.session.resume, (ctx) => {
        requests.push({ method: 'resume', sessionId: ctx.params.sessionId, meta: ctx.params._meta })
        return { configOptions: [agyModes('default')] }
      })
      .onRequest(methods.agent.session.setConfigOption, (ctx) => ({
        configOptions: [agyModes(String(ctx.params.value))],
      }))
    const connection = AcpConnection.connect(inProcessTransport(app), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
      agentId: 'antigravity',
      name: 'Google Antigravity',
      agyAppDataDir: options.resolveDir,
    })
    return { connection, requests }
  }

  it('passes --app-data-dir antigravity on load, resume, and full-access restart for IDE sessions, never for CLI or new sessions', async () => {
    const { connection, requests } = routedAgy({
      resolveDir: async (id) => (id.startsWith('ide-') ? 'antigravity' : 'antigravity-cli'),
    })
    await connection.initialize('1.0.0')

    // New sessions always stay on the default CLI store.
    await connection.newSession('/repo')
    expect(requests.at(-1)).toMatchObject({ method: 'new', meta: undefined })

    // CLI session omits --app-data-dir.
    await connection.loadSession('cli-1', '/repo')
    expect(requests.at(-1)).toMatchObject({ method: 'load', sessionId: 'cli-1', meta: undefined })

    // IDE session passes --app-data-dir antigravity on loadSession.
    await connection.loadSession('ide-1', '/repo')
    expect(requests.at(-1)).toMatchObject({
      method: 'load',
      sessionId: 'ide-1',
      meta: { 'sh.kettu/session-args': { '--app-data-dir': 'antigravity' } },
    })

    // Switching the IDE session to full access restarts via session/resume and preserves --app-data-dir.
    await connection.setConfigOption('ide-1', 'mode', 'dangerously-skip-permissions')
    expect(requests.at(-1)).toMatchObject({
      method: 'resume',
      sessionId: 'ide-1',
      meta: {
        'sh.kettu/session-flag': true,
        'sh.kettu/session-args': { '--app-data-dir': 'antigravity' },
      },
    })

    // Explicit resumeSession with fullAccess also carries both flags for an IDE session.
    await connection.resumeSession('ide-2', '/repo', { fullAccess: true })
    expect(requests.at(-1)).toMatchObject({
      method: 'resume',
      sessionId: 'ide-2',
      meta: {
        'sh.kettu/session-flag': true,
        'sh.kettu/session-args': { '--app-data-dir': 'antigravity' },
      },
    })

    connection.close()
  })

  it('omits router session-args metadata when the router does not advertise --app-data-dir', async () => {
    const { connection, requests } = routedAgy({
      advertiseAppDataDir: false,
      resolveDir: async () => 'antigravity',
    })
    await connection.initialize('1.0.0')
    await connection.loadSession('ide-1', '/repo')
    expect(requests.at(-1)).toMatchObject({ method: 'load', sessionId: 'ide-1', meta: undefined })
    connection.close()
  })
})

describe('hidden reply-tail next-message marker stripping (#3185)', () => {
  function markerAgy(
    options: {
      agentId?: AcpHooks['agentId']
      version?: string
      onLoad?: (
        sessionId: string,
        client: AgentContext,
        meta: Record<string, unknown> | undefined,
      ) => Promise<void>
      agyStore?: AgyStore
    } = {},
  ) {
    let activeClient: AgentContext | null = null
    let running: {
      resolve: (reason: 'end_turn' | 'cancelled') => void
      reject: (error: Error) => void
    } | null = null
    const prompts: string[] = []
    const app = agent({ name: 'agy-marker' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
        agentInfo: { name: 'Antigravity ACP Server', version: options.version ?? '1.5.18' },
        authMethods: [],
      }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: 's-1' }))
      .onRequest(methods.agent.session.load, async (ctx) => {
        activeClient = ctx.client
        await options.onLoad?.(
          ctx.params.sessionId,
          ctx.client,
          ctx.params._meta as Record<string, unknown> | undefined,
        )
        return {}
      })
      .onRequest(methods.agent.session.prompt, async (ctx) => {
        const [block] = ctx.params.prompt
        prompts.push(block?.type === 'text' ? block.text : '')
        activeClient = ctx.client
        const stopReason = await new Promise<'end_turn' | 'cancelled'>((resolve, reject) => {
          running = { resolve, reject }
        })
        return { stopReason }
      })
      .onNotification(methods.agent.session.cancel, () => {
        running?.resolve('cancelled')
        running = null
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
      agentId: options.agentId ?? 'antigravity',
      name: 'Google Antigravity',
      agyTailReader: null,
      ...(options.agyStore ? { agyStore: options.agyStore } : {}),
    })

    const notify = async (update: Record<string, unknown>, sessionId = 's-1') => {
      await activeClient!.notify(methods.client.session.update, {
        sessionId,
        update: update as never,
      })
    }
    const end = (reason: 'end_turn' | 'cancelled' = 'end_turn') => {
      running?.resolve(reason)
      running = null
    }
    const fail = (message: string) => {
      running?.reject(new Error(message))
      running = null
    }
    return { connection, prompts, notify, end, fail }
  }

  function agentMarkdowns(base: ReturnType<typeof threadTarget>): string[] {
    return base
      .entries()
      .filter((entry): entry is Extract<ThreadEntry, { kind: 'agent' }> => entry.kind === 'agent')
      .map((entry) => entry.markdown)
  }

  it('strips markers split across chunks without leaking to thread entries and returns hit', async () => {
    const agy = markerAgy()
    await agy.connection.initialize('1.0.0')
    const { sessionId } = await agy.connection.newSession('/repo')
    const base = threadTarget()
    agy.connection.register(sessionId, base.target)

    const turn = agy.connection.prompt(sessionId, text('fix the bug'))
    await vi.waitFor(() => expect(agy.prompts).toEqual(['fix the bug']))

    for (const part of [
      'Fixed the issue.',
      '\n\n<!--ke',
      'ttu-next: ',
      'Run the full test suite',
      '-->\n',
    ]) {
      await agy.notify({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: part },
      })
      // Never leak any part of the marker mid-stream.
      for (const md of agentMarkdowns(base)) {
        expect(md).not.toContain('<!--')
        expect(md).not.toContain('kettu-next')
      }
    }

    agy.end()
    const result = await turn
    expect(agentMarkdowns(base)).toEqual(['Fixed the issue.'])
    expect(result.markerSuggestion).toEqual({ text: 'Run the full test suite', status: 'hit' })
    agy.connection.close()
  })

  it('keeps comments inside fenced code blocks while stripping trailing outside markers', async () => {
    const agy = markerAgy()
    await agy.connection.initialize('1.0.0')
    const { sessionId } = await agy.connection.newSession('/repo')
    const base = threadTarget()
    agy.connection.register(sessionId, base.target)

    const turn = agy.connection.prompt(sessionId, text('show syntax'))
    await vi.waitFor(() => expect(agy.prompts).toHaveLength(1))

    const payload = [
      'Use this syntax:',
      '```markdown',
      '<!--kettu-next: Inside backtick-->',
      '```',
      '~~~html',
      '<!--kettu-next: Inside tilde-->',
      '~~~',
      '<!--kettu-next: Try it on a real session-->',
    ].join('\n')
    for (let i = 0; i < payload.length; i += 5) {
      await agy.notify({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: payload.slice(i, i + 5) },
      })
    }

    agy.end()
    const result = await turn
    expect(agentMarkdowns(base)).toEqual([
      [
        'Use this syntax:',
        '```markdown',
        '<!--kettu-next: Inside backtick-->',
        '```',
        '~~~html',
        '<!--kettu-next: Inside tilde-->',
        '~~~',
      ].join('\n'),
    ])
    expect(result.markerSuggestion).toEqual({
      text: 'Try it on a real session',
      status: 'hit',
    })
    agy.connection.close()
  })

  it('strips trailing markers without leaking when a reply ends with an unclosed or inverted code fence (#6141)', async () => {
    const agy = markerAgy()
    await agy.connection.initialize('1.0.0')
    const { sessionId } = await agy.connection.newSession('/repo')
    const base = threadTarget()
    agy.connection.register(sessionId, base.target)

    const turn = agy.connection.prompt(sessionId, text('show nested markdown'))
    await vi.waitFor(() => expect(agy.prompts).toHaveLength(1))

    const body = [
      '```markdown',
      '1. Example',
      '   ```css',
      '   a {}',
      '   ```',
      '```',
      'Done',
    ].join('\n')
    const payload = `${body}\n<!--kettu-next: Confirm and commit-->`
    for (let i = 0; i < payload.length; i += 3) {
      await agy.notify({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: payload.slice(i, i + 3) },
      })
      for (const md of agentMarkdowns(base)) {
        expect(md).not.toContain('<!--')
        expect(md).not.toContain('kettu-next')
      }
    }

    agy.end()
    const result = await turn
    expect(agentMarkdowns(base)).toEqual([body])
    expect(result.markerSuggestion).toEqual({
      text: 'Confirm and commit',
      status: 'hit',
    })
    agy.connection.close()
  })

  it('flushes held prose before mid-turn tool calls and preserves markers followed by update_steps', async () => {
    const agy = markerAgy()
    await agy.connection.initialize('1.0.0')
    const { sessionId } = await agy.connection.newSession('/repo')
    const base = threadTarget()
    agy.connection.register(sessionId, base.target)

    const turn = agy.connection.prompt(sessionId, text('inspect and fix'))
    await vi.waitFor(() => expect(agy.prompts).toHaveLength(1))

    await agy.notify({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Checking file.\n' },
    })
    await agy.notify({
      sessionUpdate: 'tool_call',
      toolCallId: 'read-1',
      name: 'read_file',
      kind: 'read',
      status: 'completed',
      title: 'Read file',
    })
    // Held newline from the first segment was flushed before the tool call.
    await vi.waitFor(() => expect(agentMarkdowns(base)).toEqual(['Checking file.\n']))

    await agy.notify({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'All fixed.\n<!--kettu-next: Push the branch-->' },
    })
    // A trailing update_steps plan completion after the final reply keeps the extracted suggestion.
    await agy.notify({
      sessionUpdate: 'tool_call',
      toolCallId: 'steps-final',
      name: 'update_steps',
      kind: 'other',
      status: 'completed',
      title: 'Run update_steps',
      rawInput: { steps: [{ title: 'Fix issue', status: 'done' }] },
    })

    agy.end()
    const result = await turn
    expect(agentMarkdowns(base)).toEqual(['Checking file.\n', 'All fixed.'])
    expect(result.markerSuggestion).toEqual({ text: 'Push the branch', status: 'hit' })
    agy.connection.close()
  })

  it('keeps interleaved thought chunks from splitting the reply or flushing the trailing suggestion marker', async () => {
    const agy = markerAgy()
    await agy.connection.initialize('1.0.0')
    const { sessionId } = await agy.connection.newSession('/repo')
    const base = threadTarget()
    agy.connection.register(sessionId, base.target)

    const turn = agy.connection.prompt(sessionId, text('summarize'))
    await vi.waitFor(() => expect(agy.prompts).toHaveLength(1))

    for (const part of [
      { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Planning ' } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Answer part 1' } },
      { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'more details.' } },
      {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: ' part 2.\n<!--ket' },
      },
      { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: ' final check.' } },
      {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'tu-next: Check tests-->' },
      },
    ]) {
      await agy.notify(part)
      for (const md of agentMarkdowns(base)) {
        expect(md).not.toContain('<!--')
        expect(md).not.toContain('kettu-next')
      }
    }

    agy.end()
    const result = await turn
    expect(
      base
        .entries()
        .map((entry) =>
          entry.kind === 'thought' || entry.kind === 'agent'
            ? [entry.kind, entry.markdown]
            : [entry.kind, entry.id],
        ),
    ).toEqual([
      ['thought', 'Planning more details. final check.'],
      ['agent', 'Answer part 1 part 2.'],
    ])
    expect(result.markerSuggestion).toEqual({ text: 'Check tests', status: 'hit' })
    agy.connection.close()
  })

  it('flushes non-marker held text and discards partial markers without suggestions on cancel or error', async () => {
    const agy = markerAgy()
    await agy.connection.initialize('1.0.0')
    const { sessionId } = await agy.connection.newSession('/repo')
    const base = threadTarget()
    agy.connection.register(sessionId, base.target)

    // Turn 1: cancelled while holding a partial marker.
    const turn1 = agy.connection.prompt(sessionId, text('cancel me'))
    await vi.waitFor(() => expect(agy.prompts).toHaveLength(1))
    await agy.notify({
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm1',
      content: { type: 'text', text: 'Halfway done.\n<!--ke' },
    })
    await agy.connection.cancel(sessionId)
    const res1 = await turn1
    expect(res1.stopReason).toBe('cancelled')
    expect(res1.markerSuggestion).toBeUndefined()
    expect(agentMarkdowns(base)).toEqual(['Halfway done.'])

    // Turn 2: failed mid-turn while holding an ordinary trailing newline.
    const turn2 = agy.connection.prompt(sessionId, text('fail me'))
    await vi.waitFor(() => expect(agy.prompts).toHaveLength(2))
    await agy.notify({
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm2',
      content: { type: 'text', text: 'Working...\n' },
    })
    agy.fail('transport dropped')
    await expect(turn2).rejects.toThrow()
    expect(agentMarkdowns(base)).toEqual(['Halfway done.', 'Working...\n'])
    agy.connection.close()
  })

  it('excludes empty /compact turns from marker suggestion diagnostics', async () => {
    const agy = markerAgy()
    await agy.connection.initialize('1.0.0')
    const { sessionId } = await agy.connection.newSession('/repo')
    const base = threadTarget()
    agy.connection.register(sessionId, base.target)

    const turn = agy.connection.prompt(sessionId, text('/compact'))
    await vi.waitFor(() => expect(agy.prompts).toEqual(['/compact']))
    agy.end()
    const result = await turn
    expect(result.markerSuggestion).toBeUndefined()
    agy.connection.close()
  })

  it('strips markers during session/load history replay and subagent streams without suggesting', async () => {
    const agy = markerAgy({
      onLoad: async (sessionId, client) => {
        if (sessionId === 's-replay') {
          await client.notify(methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text: 'Earlier question' },
            },
          })
          await client.notify(methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: 'Earlier answer.\n<!--kettu-next: Replayed marker-->',
              },
            },
          })
        } else if (sessionId === 'child-1') {
          await client.notify(methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: 'Subagent findings.\n<!--kettu-next: Stray child marker-->',
              },
            },
          })
        }
      },
      agyStore: async (parents) =>
        parents.includes('s-1')
          ? [
              {
                id: 'child-1',
                parentId: 's-1',
                status: 'CASCADE_RUN_STATUS_IDLE',
                killed: false,
                agent: 'research',
                title: 'Inspect',
              },
            ]
          : [],
    })
    await agy.connection.initialize('1.0.0')

    // History replay on loadSession.
    const replay = threadTarget()
    const replayTarget: SessionTarget = {
      ...replay.target,
      context: () => ({ ...replay.target.context(), replaying: true }),
    }
    agy.connection.register('s-replay', replayTarget)
    await agy.connection.loadSession('s-replay', '/repo')
    expect(agentMarkdowns(replay)).toEqual(['Earlier answer.'])

    // Subagent replay strips stray markers and never leaks them.
    const parent = threadTarget()
    const child = threadTarget()
    await agy.connection.newSession('/repo')
    agy.connection.register('s-1', parent.target)
    agy.connection.register('child-1', child.target)
    const turn = agy.connection.prompt('s-1', text('delegate'))
    await vi.waitFor(() => expect(agy.prompts).toHaveLength(1))
    await agy.notify({
      sessionUpdate: 'tool_call',
      toolCallId: 'sub-1',
      name: 'invoke_subagent',
      kind: 'other',
      status: 'completed',
      title: 'Invoke subagent',
      rawInput: { role: 'Researcher', prompt: 'Check files' },
    })
    await vi.waitFor(() => expect(agentMarkdowns(child)).toEqual(['Subagent findings.']))
    agy.end()
    await turn
    agy.connection.close()
  })

  it('strips leaked Antigravity <SYSTEM_MESSAGE> blocks across streaming chunks, replay, and cancel while keeping fenced examples and suggestion markers (#7856)', async () => {
    const leaked = [
      'user',
      'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.',
      '',
      '<SYSTEM_MESSAGE>',
      '[Message] timestamp=2026-12-07T13:37:52Z sender=s-1/task-2627 priority=MESSAGE_PRIORITY_HIGH content=Task finished',
      'Log: file:///tmp/.system_generated/tasks/task-2627.log',
      '</SYSTEM_MESSAGE>',
    ].join('\n')

    const agy = markerAgy({
      agentId: 'antigravity~work',
      onLoad: async (sessionId, client) => {
        if (sessionId !== 's-replay-sys') return
        await client.notify(methods.client.session.update, {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `Replayed reply.\n${leaked}` },
          },
        })
      },
    })
    await agy.connection.initialize('1.0.0')
    const { sessionId } = await agy.connection.newSession('/repo')
    const base = threadTarget()
    agy.connection.register(sessionId, base.target)

    // Turn 1: fenced literal example + real outside leak split across tiny chunks + trailing suggestion.
    const fencedExample = ['```text', leaked, '```'].join('\n')
    const fullTurn1 = `Summary:\n${fencedExample}\n${leaked}\n<!--kettu-next: Run tests-->`
    const turn1 = agy.connection.prompt(sessionId, text('run checks'))
    await vi.waitFor(() => expect(agy.prompts).toHaveLength(1))
    for (let i = 0; i < fullTurn1.length; i += 7) {
      await agy.notify({
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm-sys-1',
        content: { type: 'text', text: fullTurn1.slice(i, i + 7) },
      })
    }
    agy.end()
    const res1 = await turn1
    expect(agentMarkdowns(base)).toEqual([`Summary:\n${fencedExample}`])
    expect(res1.markerSuggestion).toEqual({ text: 'Run tests', status: 'hit' })

    // Turn 2: cancelled mid-leak discards the confirmed preamble without leaking.
    const turn2 = agy.connection.prompt(sessionId, text('cancel mid-leak'))
    await vi.waitFor(() => expect(agy.prompts).toHaveLength(2))
    await agy.notify({
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm-sys-2',
      content: {
        type: 'text',
        text:
          'Halfway done.\nuser\nThe following is a <SYSTEM_MESSAGE> not actually sent by the user. ' +
          'It is provided by the system',
      },
    })
    await agy.connection.cancel(sessionId)
    const res2 = await turn2
    expect(res2.stopReason).toBe('cancelled')
    expect(agentMarkdowns(base)).toEqual([`Summary:\n${fencedExample}`, 'Halfway done.'])

    // History replay strips leaked blocks before persisting/emitting.
    const replay = threadTarget()
    const replayTarget: SessionTarget = {
      ...replay.target,
      context: () => ({ ...replay.target.context(), replaying: true }),
    }
    agy.connection.register('s-replay-sys', replayTarget)
    await agy.connection.loadSession('s-replay-sys', '/repo')
    expect(agentMarkdowns(replay)).toEqual(['Replayed reply.'])
    agy.connection.close()
  })

  it('does not strip <SYSTEM_MESSAGE> templates for non-Antigravity ACP agents (#7856)', async () => {
    const payload = [
      'Normal output.',
      'user',
      'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.',
      '',
      '<SYSTEM_MESSAGE>',
      '[Message] literal from another agent',
      '</SYSTEM_MESSAGE>',
    ].join('\n')

    const nonAgy = markerAgy({ agentId: 'gemini' })
    await nonAgy.connection.initialize('1.0.0')
    const { sessionId } = await nonAgy.connection.newSession('/repo')
    const base = threadTarget()
    nonAgy.connection.register(sessionId, base.target)

    const turn = nonAgy.connection.prompt(sessionId, text('echo template'))
    await vi.waitFor(() => expect(nonAgy.prompts).toHaveLength(1))
    await nonAgy.notify({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: payload },
    })
    nonAgy.end()
    await turn
    expect(agentMarkdowns(base)).toEqual([payload])
    nonAgy.connection.close()
  })

  it('removes made-up user turns from live and replayed replies of Antigravity only (#8579)', async () => {
    const madeUp = [
      'user',
      '<USER_REQUEST>',
      'Kettu: the turn (round 1) you asked the Codex session s-fake for has ended.',
      '</USER_REQUEST>',
      '<ADDITIONAL_METADATA>',
      'The current local time is: 2026-01-02T03:04:05+08:00.',
      '</ADDITIONAL_METADATA>',
    ].join('\n')
    const reply = `All done.\n\n${madeUp}\n${madeUp}`

    for (const agentId of ['antigravity~work', 'gemini'] as const) {
      const expected = agentId === 'gemini' ? reply : 'All done.'
      const run = markerAgy({
        agentId,
        onLoad: async (sessionId, client) => {
          await client.notify(methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: reply },
            },
          })
        },
      })
      await run.connection.initialize('1.0.0')
      const { sessionId } = await run.connection.newSession('/repo')
      const live = threadTarget()
      run.connection.register(sessionId, live.target)
      const turn = run.connection.prompt(sessionId, text('run checks'))
      await vi.waitFor(() => expect(run.prompts).toHaveLength(1))
      for (let i = 0; i < reply.length; i += 11) {
        await run.notify({
          sessionUpdate: 'agent_message_chunk',
          messageId: 'm-1',
          content: { type: 'text', text: reply.slice(i, i + 11) },
        })
      }
      run.end()
      await turn
      expect(agentMarkdowns(live)).toEqual([expected])

      const replay = threadTarget()
      run.connection.register('s-replay-turn', {
        ...replay.target,
        context: () => ({ ...replay.target.context(), replaying: true }),
      })
      await run.connection.loadSession('s-replay-turn', '/repo')
      expect(agentMarkdowns(replay)).toEqual([expected])
      run.connection.close()
    }
  })

  it('stays quiet for small stripped turns, emits one warning notice when empty or > 4 KB, and skips notices on replay (#11690)', async () => {
    const settingsBlock = [
      '<USER_SETTINGS_CHANGE>',
      'The user changed setting `Model Selection` from None to Gemini.',
      '</USER_SETTINGS_CHANGE>',
    ].join('\n')
    const bigFlood = `${settingsBlock}\n`.repeat(60)
    expect(Buffer.byteLength(bigFlood, 'utf8')).toBeGreaterThan(4096)

    const run = markerAgy({
      onLoad: async (sessionId, client) => {
        await client.notify(methods.client.session.update, {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `History reply.\n${bigFlood}` },
          },
        })
      },
    })
    await run.connection.initialize('1.0.0')
    const { sessionId } = await run.connection.newSession('/repo')
    const live = threadTarget()
    run.connection.register(sessionId, live.target)

    const warningNotices = (t: ReturnType<typeof threadTarget>) =>
      t
        .entries()
        .filter(
          (entry): entry is Extract<ThreadEntry, { kind: 'notice' }> =>
            entry.kind === 'notice' && entry.severity === 'warning',
        )

    // 1. Small strip alongside real reply stays quiet.
    let turn = run.connection.prompt(sessionId, text('turn 1'))
    await vi.waitFor(() => expect(run.prompts).toHaveLength(1))
    await run.notify({
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm-1',
      content: { type: 'text', text: `Normal reply.\n${settingsBlock}\n` },
    })
    run.end()
    await turn
    expect(agentMarkdowns(live)).toEqual(['Normal reply.'])
    expect(warningNotices(live)).toHaveLength(0)

    // 2. Turn where stripping leaves nothing emits one warning notice suggesting /compact or new session.
    turn = run.connection.prompt(sessionId, text('turn 2'))
    await vi.waitFor(() => expect(run.prompts).toHaveLength(2))
    await run.notify({
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm-2',
      content: { type: 'text', text: `${settingsBlock}\n` },
    })
    run.end()
    await turn
    expect(agentMarkdowns(live)).toEqual(['Normal reply.'])
    expect(warningNotices(live)).toHaveLength(1)
    expect(warningNotices(live)[0]!.description).toContain('/compact')

    // 3. Large (> 4 KB) flood alongside real reply emits one notice, even when cancelled mid-flood.
    turn = run.connection.prompt(sessionId, text('turn 3'))
    await vi.waitFor(() => expect(run.prompts).toHaveLength(3))
    await run.notify({
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm-3',
      content: { type: 'text', text: `Partial reply.\n${bigFlood}` },
    })
    await run.connection.cancel(sessionId)
    await turn
    expect(agentMarkdowns(live)).toEqual(['Normal reply.', 'Partial reply.'])
    expect(warningNotices(live)).toHaveLength(2)
    expect(warningNotices(live)[1]!.description).toContain('/compact')

    // 4. Replay strips <USER_SETTINGS_CHANGE> without synthesizing a new notice.
    const replay = threadTarget()
    run.connection.register('s-replay-settings', {
      ...replay.target,
      context: () => ({ ...replay.target.context(), replaying: true }),
    })
    await run.connection.loadSession('s-replay-settings', '/repo')
    expect(agentMarkdowns(replay)).toEqual(['History reply.'])
    expect(warningNotices(replay)).toHaveLength(0)

    run.connection.close()
  })
})

describe('agy inline runtime warning interception', () => {
  function warningAgy(onLoad?: (sessionId: string, client: AgentContext) => Promise<void>) {
    let activeClient: AgentContext | null = null
    let running: {
      resolve: (reason: 'end_turn' | 'cancelled') => void
      reject: (error: Error) => void
    } | null = null
    const prompts: string[] = []
    const app = agent({ name: 'agy-warning' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.18' },
        authMethods: [],
      }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: 's-1' }))
      .onRequest(methods.agent.session.load, async (ctx) => {
        activeClient = ctx.client
        await onLoad?.(ctx.params.sessionId, ctx.client)
        return {}
      })
      .onRequest(methods.agent.session.resume, async (ctx) => {
        activeClient = ctx.client
        return {}
      })
      .onRequest(methods.agent.session.prompt, async (ctx) => {
        const [block] = ctx.params.prompt
        prompts.push(block?.type === 'text' ? block.text : '')
        activeClient = ctx.client
        const stopReason = await new Promise<'end_turn' | 'cancelled'>((resolve, reject) => {
          running = { resolve, reject }
        })
        return { stopReason }
      })
      .onNotification(methods.agent.session.cancel, () => {
        running?.resolve('cancelled')
        running = null
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
      agentId: 'antigravity',
      name: 'Google Antigravity',
      agyTailReader: null,
    })

    const notify = async (update: Record<string, unknown>, sessionId = 's-1') => {
      await activeClient!.notify(methods.client.session.update, {
        sessionId,
        update: update as never,
      })
    }
    const end = (reason: 'end_turn' | 'cancelled' = 'end_turn') => {
      running?.resolve(reason)
      running = null
    }
    return { connection, prompts, notify, end }
  }

  it('converts trailing inline network warning into an error notice immediately and rejects the turn for failTurn upgrade', async () => {
    const agy = warningAgy()
    await agy.connection.initialize('1.0.0')
    const { sessionId } = await agy.connection.newSession('/repo')
    const base = threadTarget()
    agy.connection.register(sessionId, base.target)

    const turn = agy.connection.prompt(sessionId, text('deploy site'))
    await vi.waitFor(() => expect(agy.prompts).toEqual(['deploy site']))

    await agy.notify({
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'text',
        text: '\n⚠ There was a network issue connecting to the server, please try again.\n',
      },
    })

    // Visible immediately as a red error notice before the turn settles, never as plain agent text.
    const notices = base
      .entries()
      .filter((entry): entry is Extract<ThreadEntry, { kind: 'notice' }> => entry.kind === 'notice')
    expect(notices).toEqual([
      expect.objectContaining({
        kind: 'notice',
        severity: 'error',
        title: 'There was a network issue connecting to the server, please try again.',
      }),
    ])
    expect(base.entries().filter((entry) => entry.kind === 'agent')).toEqual([])

    agy.end('end_turn')
    await expect(turn).rejects.toMatchObject({
      name: 'AgentRequestError',
      kind: 'agent_error',
      message: 'There was a network issue connecting to the server, please try again.',
      noticeId: notices[0]!.id,
    })
    agy.connection.close()
  })

  it('keeps an inline error notice in place without failing the turn when agy resumes work afterward', async () => {
    const agy = warningAgy()
    await agy.connection.initialize('1.0.0')
    const { sessionId } = await agy.connection.newSession('/repo')
    const base = threadTarget()
    agy.connection.register(sessionId, base.target)

    const turn = agy.connection.prompt(sessionId, text('keep going'))
    await vi.waitFor(() => expect(agy.prompts).toEqual(['keep going']))

    await agy.notify({
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'text',
        text: '\n⚠ There was a network issue connecting to the server, please try again.\n',
      },
    })
    await agy.notify({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'Retrying after transient drop.' },
    })
    await agy.notify({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'All done.' },
    })

    agy.end('end_turn')
    const result = await turn
    expect(result.stopReason).toBe('end_turn')
    expect(base.entries().filter((entry) => entry.kind === 'notice')).toHaveLength(1)
    expect(
      base
        .entries()
        .filter((entry): entry is Extract<ThreadEntry, { kind: 'agent' }> => entry.kind === 'agent')
        .map((entry) => entry.markdown),
    ).toEqual(['All done.'])
    agy.connection.close()
  })

  it('converts replayed inline warnings to error notices and recognizes low AI credits as out-of-credit', async () => {
    const agy = warningAgy(async (sessionId, client) => {
      await client.notify(methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: '\n⚠ Your AI credits balance is too low to continue.\n',
          },
        },
      })
      await client.notify(methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '\n⚠️ Regular markdown warning.\n' },
        },
      })
    })
    await agy.connection.initialize('1.0.0')
    const replay = threadTarget()
    const replayTarget: SessionTarget = {
      ...replay.target,
      context: () => ({ ...replay.target.context(), replaying: true }),
    }
    agy.connection.register('s-replay', replayTarget)
    await agy.connection.loadSession('s-replay', '/repo')

    expect(replay.entries().filter((entry) => entry.kind === 'notice')).toEqual([
      expect.objectContaining({
        kind: 'notice',
        severity: 'error',
        title: 'Your AI credits balance is too low to continue.',
      }),
    ])
    expect(
      replay
        .entries()
        .filter((entry): entry is Extract<ThreadEntry, { kind: 'agent' }> => entry.kind === 'agent')
        .map((entry) => entry.markdown),
    ).toEqual(['\n⚠️ Regular markdown warning.\n'])
    expect(
      isOutOfCredit({
        code: 'agent_error',
        message: 'Your AI credits balance is too low to continue.',
      }),
    ).toBe(true)
    expect(new AgentRequestError('agent_error', 'boom', null, undefined, 'e:1').noticeId).toBe(
      'e:1',
    )
    agy.connection.close()
  })

  it('suppresses spurious server restart notice only after a clean idle release resume, not on unexpected restarts', async () => {
    const RESTART_TEXT =
      '[Notice] All your subagents and background tasks have been stopped due to server restart. ' +
      'If you want a subagent to continue working, it needs to be revived by sending it a new message.'

    const agy = warningAgy()
    await agy.connection.initialize('1.0.0')

    // 1. Clean idle release resume suppresses spurious server restart notices during resume and first prompt.
    const clean = threadTarget()
    await agy.connection.resumeSession('s-clean', '/repo', { afterCleanIdleRelease: true })
    agy.connection.register('s-clean', clean.target)

    const turn1 = agy.connection.prompt('s-clean', text('check remote status'))
    await vi.waitFor(() => expect(agy.prompts).toEqual(['check remote status']))

    await agy.notify(
      {
        sessionUpdate: 'notice',
        severity: 'warning',
        title: RESTART_TEXT,
      },
      's-clean',
    )
    await agy.notify(
      {
        sessionUpdate: 'session_message',
        messageId: 'sys-restart-1',
        content: [{ type: 'text', text: RESTART_TEXT }],
      },
      's-clean',
    )
    await agy.notify(
      {
        sessionUpdate: 'session_message_chunk',
        messageId: 'sys-restart-2',
        content: { type: 'text', text: RESTART_TEXT },
      },
      's-clean',
    )
    await agy.notify(
      {
        sessionUpdate: 'session_message_chunk',
        messageId: 'sys-restart-2',
        content: { type: 'text', text: ' Follow-up chunk.' },
      },
      's-clean',
    )
    await agy.notify(
      {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `\n⚠ ${RESTART_TEXT}\n` },
      },
      's-clean',
    )
    await agy.notify(
      {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Remote sessions are still running.' },
      },
      's-clean',
    )
    // Unrelated real notices are still kept.
    await agy.notify(
      {
        sessionUpdate: 'notice',
        severity: 'info',
        title: 'Workspace indexed',
      },
      's-clean',
    )

    agy.end('end_turn')
    const res1 = await turn1
    expect(res1.stopReason).toBe('end_turn')
    expect(clean.entries().filter((e) => e.kind === 'session_message')).toEqual([])
    expect(clean.entries().filter((e) => e.kind === 'notice')).toEqual([
      expect.objectContaining({ kind: 'notice', title: 'Workspace indexed' }),
    ])
    expect(
      clean
        .entries()
        .filter((e): e is Extract<ThreadEntry, { kind: 'agent' }> => e.kind === 'agent')
        .map((e) => e.markdown),
    ).toEqual(['Remote sessions are still running.'])

    // Once the first prompt after clean resume settles, the suppression window ends.
    const turn2 = agy.connection.prompt('s-clean', text('next turn'))
    await vi.waitFor(() => expect(agy.prompts).toHaveLength(2))
    await agy.notify(
      {
        sessionUpdate: 'notice',
        severity: 'warning',
        title: RESTART_TEXT,
      },
      's-clean',
    )
    agy.end('end_turn')
    await turn2
    expect(clean.entries().filter((e) => e.kind === 'notice')).toHaveLength(2)

    // 2. Ordinary resume (unexpected crash/restart, no afterCleanIdleRelease) keeps the notice intact.
    const crash = threadTarget()
    await agy.connection.resumeSession('s-crash', '/repo')
    agy.connection.register('s-crash', crash.target)
    const crashTurn = agy.connection.prompt('s-crash', text('resume after crash'))
    await vi.waitFor(() => expect(agy.prompts).toHaveLength(3))
    await agy.notify(
      {
        sessionUpdate: 'notice',
        severity: 'warning',
        title: RESTART_TEXT,
      },
      's-crash',
    )
    await agy.notify(
      {
        sessionUpdate: 'session_message',
        messageId: 'sys-crash-1',
        content: [{ type: 'text', text: RESTART_TEXT }],
      },
      's-crash',
    )
    agy.end('end_turn')
    await crashTurn

    expect(crash.entries().filter((e) => e.kind === 'notice')).toEqual([
      expect.objectContaining({ kind: 'notice', title: RESTART_TEXT }),
    ])
    expect(crash.entries().filter((e) => e.kind === 'session_message')).toHaveLength(1)

    agy.connection.close()
  })

  it('keeps real 512K window size across ACP 1M usage_updates and resets on model switch (#3310)', async () => {
    const tempHome = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-win-'))
    const convId = '33333333-3333-3333-3333-333333333333'
    const dbFile = agyConversationDbFile(convId, tempHome, DEFAULT_AGY_APP_DATA_DIR)!
    await mkdir(path.dirname(dbFile), { recursive: true })

    const encodeWinGen = (input: number, maxContextTokens: number) => {
      const pbV = (v: number): Buffer => {
        let rem = v >>> 0
        const out: number[] = []
        while (rem >= 0x80) {
          out.push((rem & 0x7f) | 0x80)
          rem >>>= 7
        }
        out.push(rem)
        return Buffer.from(out)
      }
      const vf = (f: number, v: number) => Buffer.concat([pbV((f << 3) | 0), pbV(v)])
      const bf = (f: number, p: Buffer) => Buffer.concat([pbV((f << 3) | 2), pbV(p.length), p])
      const mu = vf(2, input)
      const g = Buffer.concat([bf(1, Buffer.from('Chat Messages')), vf(2, 7), vf(4, input)])
      const tb = Buffer.concat([bf(1, g), vf(2, input)])
      const wm = Buffer.concat([vf(1, input), bf(3, tb), vf(4, maxContextTokens)])
      return bf(1, Buffer.concat([vf(3, 1), bf(4, mu), bf(9, bf(10, wm))]))
    }

    const db = new DatabaseSync(dbFile)
    try {
      db.exec(`
        CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, status TEXT, metadata BLOB);
        CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      `)
      db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
        0,
        encodeWinGen(50_000, 512_000),
      )
    } finally {
      db.close()
    }

    try {
      let currentModel = 'gemini-512k'
      let step = 0
      const app = agent({ name: 'agy-win' })
        .onRequest(methods.agent.initialize, () => ({
          protocolVersion: 1,
          agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
          agentInfo: { name: 'Antigravity ACP Server', version: '1.5.18' },
          authMethods: [],
        }))
        .onRequest(methods.agent.session.new, () => ({
          sessionId: convId,
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              type: 'select' as const,
              category: 'model',
              currentValue: currentModel,
              options: [
                { value: 'gemini-512k', name: 'Gemini 512K' },
                { value: 'claude-200k', name: 'Claude 200K' },
              ],
            },
          ],
        }))
        .onRequest(methods.agent.session.setConfigOption, (ctx) => {
          currentModel = String(ctx.params.value)
          return {
            configOptions: [
              {
                id: 'model',
                name: 'Model',
                type: 'select' as const,
                category: 'model',
                currentValue: currentModel,
                options: [
                  { value: 'gemini-512k', name: 'Gemini 512K' },
                  { value: 'claude-200k', name: 'Claude 200K' },
                ],
              },
            ],
          }
        })
        .onRequest(methods.agent.session.prompt, async (ctx) => {
          step += 1
          await ctx.client.notify(
            methods.client.session.update,
            update(ctx.params.sessionId, {
              sessionUpdate: 'usage_update',
              used: step === 1 ? 50_000 : step === 2 ? 75_000 : 20_000,
              size: currentModel === 'gemini-512k' ? 1_048_576 : 200_000,
            }),
          )
          return { stopReason: 'end_turn' as const }
        })

      const connection = AcpConnection.connect(inProcessTransport(app), {
        traffic: () => {},
        account: () => {},
        ignored: () => {},
        log: () => {},
        agentId: 'antigravity',
        name: 'Google Antigravity',
        home: tempHome,
      })
      await connection.initialize('1.0.0')
      const { sessionId } = await connection.newSession('/repo')
      const thread = threadTarget()
      connection.register(sessionId, thread.target)

      await connection.prompt(sessionId, text('turn 1'))
      const firstRead = await connection.readContext!(sessionId, '/repo', {})
      expect(firstRead?.size).toBe(512_000)

      // Next usage_update from ACP still sends theoretical 1,048,576; connection must stabilize at 512,000.
      // Meanwhile Turn 2 also writes idx = 1 to SQLite without triggering readContext yet.
      const db2 = new DatabaseSync(dbFile)
      try {
        db2
          .prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)')
          .run(1, encodeWinGen(75_000, 512_000))
      } finally {
        db2.close()
      }
      await connection.prompt(sessionId, text('turn 2'))
      expect(thread.usage()).toMatchObject({ used: 75_000, size: 512_000 })

      // Switching model resets the remembered effective window and re-reads SQLite maxGenIdx so idx = 1 is excluded.
      await connection.setConfigOption(sessionId, 'model', 'claude-200k')
      expect(await connection.readContext!(sessionId, '/repo', {})).toBeNull()
      await connection.prompt(sessionId, text('turn 3'))
      expect(thread.usage()).toMatchObject({ used: 20_000, size: 200_000 })

      connection.close()
    } finally {
      await rm(tempHome, { recursive: true, force: true })
    }
  })
})

describe('agy transient 404 auto-retry', () => {
  const NOT_FOUND_MESSAGE = 'NOT_FOUND (code 404): Requested entity was not found.'
  const NOT_FOUND_WARNING = `\n⚠ ${NOT_FOUND_MESSAGE}\n`

  function createRetryAgy(
    onPrompt: (
      attempt: number,
      promptText: string,
      client: AgentContext,
      sessionId: string,
    ) => Promise<{
      stopReason: 'end_turn' | 'cancelled'
      usage?: { inputTokens: number; outputTokens: number; totalTokens: number }
    }>,
    options: { delaysMs?: readonly number[]; maxRetriesPerTurn?: number } = {},
  ) {
    const prompts: string[] = []
    let attempt = 0
    const app = agent({ name: 'agy-retry' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.20' },
      }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: 's-404' }))
      .onRequest(methods.agent.session.prompt, async (ctx) => {
        attempt += 1
        const body = ctx.params.prompt.map((b) => (b.type === 'text' ? b.text : '')).join('')
        prompts.push(body)
        return await onPrompt(attempt, body, ctx.client, ctx.params.sessionId)
      })
      .onNotification(methods.agent.session.cancel, () => {})

    const connection = AcpConnection.connect(inProcessTransport(app), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
      agentId: 'antigravity',
      name: 'Google Antigravity',
      agyTailReader: null,
      agyNotFoundRetryDelaysMs: options.delaysMs ?? [0, 0],
      ...(options.maxRetriesPerTurn !== undefined
        ? { agyNotFoundMaxRetriesPerTurn: options.maxRetriesPerTurn }
        : {}),
    })

    return { connection, prompts }
  }

  it('silently retries a transient inline 404 warning with a continuation prompt and accumulates usage', async () => {
    const agy = createRetryAgy(async (attempt, _promptText, client, sessionId) => {
      if (attempt === 1) {
        await client.notify(methods.client.session.update, {
          sessionId,
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: 'Checking logs.' },
          },
        })
        await client.notify(methods.client.session.update, {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: NOT_FOUND_WARNING },
          },
        })
        return {
          stopReason: 'end_turn',
          usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
        }
      }
      await client.notify(methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Recovered cleanly.' },
        },
      })
      return {
        stopReason: 'end_turn',
        usage: { inputTokens: 200, outputTokens: 50, totalTokens: 250 },
      }
    })

    await agy.connection.initialize('1.0.0')
    const { sessionId } = await agy.connection.newSession('/repo')
    const base = threadTarget()
    agy.connection.register(sessionId, base.target)

    const result = await agy.connection.prompt(sessionId, text('diagnose error'))
    expect(result.stopReason).toBe('end_turn')
    expect(result.tokens).toMatchObject({ input: 300, output: 70 })
    expect(agy.prompts).toEqual(['diagnose error', AGY_TRANSIENT_NOT_FOUND_CONTINUE_PROMPT])
    expect(base.entries().filter((entry) => entry.kind === 'notice')).toEqual([])
    expect(
      base
        .entries()
        .filter((entry): entry is Extract<ThreadEntry, { kind: 'agent' }> => entry.kind === 'agent')
        .map((entry) => entry.markdown),
    ).toEqual(['Recovered cleanly.'])
    agy.connection.close()
  })

  it('surfaces the error notice once consecutive transient 404 retries are exhausted', async () => {
    const agy = createRetryAgy(async (_attempt, _promptText, client, sessionId) => {
      await client.notify(methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: NOT_FOUND_WARNING },
        },
      })
      return { stopReason: 'end_turn' }
    })

    await agy.connection.initialize('1.0.0')
    const { sessionId } = await agy.connection.newSession('/repo')
    const base = threadTarget()
    agy.connection.register(sessionId, base.target)

    await expect(agy.connection.prompt(sessionId, text('run task'))).rejects.toMatchObject({
      name: 'AgentRequestError',
      kind: 'agent_error',
      message: NOT_FOUND_MESSAGE,
    })
    // Initial attempt + 2 consecutive retries = 3 total prompts.
    expect(agy.prompts).toEqual([
      'run task',
      AGY_TRANSIENT_NOT_FOUND_CONTINUE_PROMPT,
      AGY_TRANSIENT_NOT_FOUND_CONTINUE_PROMPT,
    ])
    const notices = base
      .entries()
      .filter((entry): entry is Extract<ThreadEntry, { kind: 'notice' }> => entry.kind === 'notice')
    expect(notices).toEqual([
      expect.objectContaining({
        kind: 'notice',
        severity: 'error',
        title: NOT_FOUND_MESSAGE,
      }),
    ])
    agy.connection.close()
  })

  it('resets the consecutive retry streak after real progress while enforcing the per-turn cap', async () => {
    const agy = createRetryAgy(
      async (attempt, _promptText, client, sessionId) => {
        if (attempt <= 3) {
          await client.notify(methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: `call-${attempt}`,
              title: `Step ${attempt}`,
              status: 'completed',
            },
          })
          await client.notify(methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: NOT_FOUND_WARNING },
            },
          })
          return { stopReason: 'end_turn' }
        }
        await client.notify(methods.client.session.update, {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Done after multiple hiccups.' },
          },
        })
        return { stopReason: 'end_turn' }
      },
      { delaysMs: [0], maxRetriesPerTurn: 3 },
    )

    await agy.connection.initialize('1.0.0')
    const { sessionId } = await agy.connection.newSession('/repo')
    const base = threadTarget()
    agy.connection.register(sessionId, base.target)

    const result = await agy.connection.prompt(sessionId, text('long workflow'))
    expect(result.stopReason).toBe('end_turn')
    expect(agy.prompts).toHaveLength(4)
    expect(base.entries().filter((entry) => entry.kind === 'notice')).toEqual([])
    agy.connection.close()
  })

  it('aborts retry backoff cleanly as cancelled when the user cancels during backoff', async () => {
    const agy = createRetryAgy(
      async (attempt, _promptText, client, sessionId) => {
        if (attempt === 1) {
          await client.notify(methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: NOT_FOUND_WARNING },
            },
          })
        }
        return { stopReason: 'end_turn' }
      },
      { delaysMs: [5_000] },
    )

    await agy.connection.initialize('1.0.0')
    const { sessionId } = await agy.connection.newSession('/repo')
    const base = threadTarget()
    agy.connection.register(sessionId, base.target)

    const turn = agy.connection.prompt(sessionId, text('stop me'))
    await vi.waitFor(() => expect(agy.prompts).toHaveLength(1))
    // Give the first prompt a microtask to enter the retry backoff wait, then cancel.
    await new Promise((resolve) => setTimeout(resolve, 20))
    await agy.connection.cancel(sessionId)

    const result = await turn
    expect(result.stopReason).toBe('cancelled')
    expect(agy.prompts).toEqual(['stop me'])
    agy.connection.close()
  })

  it('retries direct RPC transient 404 rejections but never retries non-404 errors', async () => {
    const agy = createRetryAgy(async (attempt, _promptText, client, sessionId) => {
      if (attempt === 1) throw new RequestError(-32603, NOT_FOUND_MESSAGE)
      await client.notify(methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Recovered from RPC 404.' },
        },
      })
      return { stopReason: 'end_turn' }
    })

    await agy.connection.initialize('1.0.0')
    const { sessionId } = await agy.connection.newSession('/repo')
    const base = threadTarget()
    agy.connection.register(sessionId, base.target)

    const result = await agy.connection.prompt(sessionId, text('rpc 404'))
    expect(result.stopReason).toBe('end_turn')
    expect(agy.prompts).toEqual(['rpc 404', AGY_TRANSIENT_NOT_FOUND_CONTINUE_PROMPT])
    agy.connection.close()

    // What goes out after a `/compact` that failed so compacts nothing.
    const compact = createRetryAgy(async (attempt) => {
      if (attempt === 1) throw new RequestError(-32603, NOT_FOUND_MESSAGE)
      return { stopReason: 'end_turn' }
    })
    await compact.connection.initialize('1.0.0')
    const s1 = await compact.connection.newSession('/repo')
    const thread = threadTarget()
    compact.connection.register(s1.sessionId, thread.target)
    await compact.connection.prompt(s1.sessionId, text('/compact'))
    expect(compact.prompts).toEqual(['/compact', AGY_TRANSIENT_NOT_FOUND_CONTINUE_PROMPT])
    const compactions = thread.entries().filter((entry) => entry.kind === 'compaction')
    expect(compactions).toMatchObject([{ status: 'failed' }])
    expect(thread.usage()?.pending).toBeUndefined()
    compact.connection.close()

    const non404 = createRetryAgy(async () => {
      throw new RequestError(-32603, 'RESOURCE_EXHAUSTED (code 429): quota reached')
    })
    await non404.connection.initialize('1.0.0')
    const s2 = await non404.connection.newSession('/repo')
    non404.connection.register(s2.sessionId, threadTarget().target)
    await expect(non404.connection.prompt(s2.sessionId, text('quota'))).rejects.toMatchObject({
      message: expect.stringContaining('RESOURCE_EXHAUSTED'),
    })
    expect(non404.prompts).toEqual(['quota'])
    non404.connection.close()
  })
})

describe("agy's steered /compact and error notices", () => {
  it('emits a compaction divider and sets pending usage when /compact is steered into an open prompt', async () => {
    const waitingChanges: boolean[] = []
    interface OpenPrompt {
      text: string
      client: AgentContext
      sessionId: string
      resolve: (reason: 'end_turn' | 'cancelled') => void
    }
    const prompts: OpenPrompt[] = []
    let active: OpenPrompt | null = null
    const app = agent({ name: 'agy-steered-compact' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.18' },
        authMethods: [],
      }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: 's-compact-1' }))
      .onRequest(methods.agent.session.close, () => ({}))
      .onRequest(methods.agent.session.prompt, async (ctx) => {
        const promptText = ctx.params.prompt
          .map((block) => (block.type === 'text' ? block.text : ''))
          .join('\n')
        active?.resolve('end_turn')
        const stopReason = await new Promise<'end_turn' | 'cancelled'>((resolve) => {
          const entry: OpenPrompt = {
            text: promptText,
            client: ctx.client,
            sessionId: ctx.params.sessionId,
            resolve,
          }
          active = entry
          prompts.push(entry)
        })
        return { stopReason }
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      traffic: () => {},
      account: () => {},
      signInShown: () => {},
      ignored: () => {},
      log: () => {},
      agentId: 'antigravity',
      name: 'Google Antigravity',
      agyTailReader: null,
      agyWaitSettleMs: 30,
    })

    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const base = threadTarget()
    const target: SessionTarget = {
      ...base.target,
      apply: (output) => {
        base.target.apply(output)
        for (const effect of output.effects) {
          if (effect.kind === 'waitingBackground') waitingChanges.push(effect.waiting)
        }
      },
    }
    connection.register(sessionId, target)

    // Case 1: steered /compact settles back into waitingBackground -> divider emitted once,
    // and resolving the chain later does not emit a duplicate divider.
    const turn1 = connection.prompt(sessionId, text('run background work'))
    await vi.waitFor(() => expect(prompts).toHaveLength(1))
    await prompts[0]!.client.notify(
      methods.client.session.update,
      update(sessionId, {
        sessionUpdate: 'usage_update',
        used: 1_050_000,
        size: 1_048_576,
      }),
    )
    expect(await connection.steer(sessionId, text('/compact'))).toBe('injected')
    await vi.waitFor(() => expect(prompts).toHaveLength(2))
    expect(prompts[1]!.text).toBe('/compact')
    // agy says nothing while it compacts, so the divider shows it running from the start.
    const compactions = () => base.entries().filter((entry) => entry.kind === 'compaction')
    await vi.waitFor(() => expect(compactions()).toMatchObject([{ status: 'in_progress' }]))
    expect(base.usage()).toMatchObject({ used: 1_050_000 })
    await prompts[1]!.client.notify(
      methods.client.session.update,
      update(sessionId, {
        sessionUpdate: 'usage_update',
        used: 31_366,
        size: 1_048_576,
      }),
    )
    await vi.waitFor(() => expect(waitingChanges).toEqual([true]))
    expect(compactions()).toMatchObject([{ status: 'completed' }])
    expect(base.usage()).toMatchObject({ used: 0, size: 1_048_576, pending: true })

    active!.resolve('end_turn')
    await turn1
    expect(compactions()).toHaveLength(1)

    // Case 2: steered /compact ends the prompt chain directly -> divider emitted on end_turn.
    const turn2 = connection.prompt(sessionId, text('second turn'))
    await vi.waitFor(() => expect(prompts).toHaveLength(3))
    expect(await connection.steer(sessionId, text('/compact'))).toBe('injected')
    await vi.waitFor(() => expect(prompts).toHaveLength(4))
    await prompts[3]!.client.notify(
      methods.client.session.update,
      update(sessionId, {
        sessionUpdate: 'usage_update',
        used: 18_000,
        size: 1_048_576,
      }),
    )
    active!.resolve('end_turn')
    await turn2
    expect(base.entries().filter((entry) => entry.kind === 'compaction')).toHaveLength(2)
    expect(base.usage()).toMatchObject({ used: 0, size: 1_048_576, pending: true })

    // Case 3: it is stopped, but agy was just done, which its usage tells before the prompt ends.
    const turn3 = connection.prompt(sessionId, text('third turn'))
    await vi.waitFor(() => expect(prompts).toHaveLength(5))
    expect(await connection.steer(sessionId, text('/compact'))).toBe('injected')
    await vi.waitFor(() => expect(compactions()[2]).toMatchObject({ status: 'in_progress' }))
    await connection.cancel(sessionId)
    const waits = waitingChanges.length
    const measured = { sessionUpdate: 'usage_update' as const, used: 12_000, size: 1_048_576 }
    await active!.client.notify(methods.client.session.update, update(sessionId, measured))
    await vi.waitFor(() => expect(waitingChanges.slice(waits)).toEqual([true]))
    expect(compactions()[2]).toMatchObject({ status: 'in_progress' })
    active!.resolve('end_turn')
    await turn3
    expect(compactions().map((entry) => entry.status)).toEqual(Array(3).fill('completed'))

    // Case 4: a message that agy takes meanwhile ends the command, and its divider with it.
    const turn4 = connection.prompt(sessionId, text('fourth turn'))
    await vi.waitFor(() => expect(prompts).toHaveLength(7))
    expect(await connection.steer(sessionId, text('/compact'))).toBe('injected')
    await vi.waitFor(() => expect(compactions()[3]).toMatchObject({ status: 'in_progress' }))
    expect(await connection.steer(sessionId, text('go on'))).toBe('injected')
    expect(compactions()[3]).toMatchObject({ status: 'completed' })
    active!.resolve('end_turn')
    await turn4
    expect(compactions()).toHaveLength(4)

    // Cases 5 and 6: the host gave up on it and marked it, so nothing that ends it adds another.
    const giveUp = async () => {
      expect(await connection.steer(sessionId, text('/compact'))).toBe('injected')
      await vi.waitFor(() => expect(compactions().at(-1)).toMatchObject({ status: 'in_progress' }))
      await connection.cancel(sessionId)
      const { id } = compactions().at(-1)!
      const patch: Patch = { op: 'entry.update', id, changes: { status: 'cancelled' } }
      base.target.apply({ patches: [patch], effects: [] })
    }
    const turn5 = connection.prompt(sessionId, text('fifth turn'))
    await vi.waitFor(() => expect(prompts).toHaveLength(10))
    await giveUp()
    const seen = waitingChanges.length
    const late = { ...measured, used: 11_000 }
    await active!.client.notify(methods.client.session.update, update(sessionId, late))
    await vi.waitFor(() => expect(waitingChanges.slice(seen)).toEqual([true]))
    expect(base.usage()).toMatchObject({ used: 11_000 })
    active!.resolve('end_turn')
    await turn5
    const turn6 = connection.prompt(sessionId, text('sixth turn'))
    await vi.waitFor(() => expect(prompts).toHaveLength(12))
    await giveUp()
    expect(await connection.steer(sessionId, text('go on'))).toBe('injected')
    active!.resolve('end_turn')
    await turn6
    const given = compactions().slice(4)
    expect(given.map((entry) => entry.status)).toEqual(['cancelled', 'cancelled'])
    connection.close()
  })

  it('rejects an agy prompt ending on an error notice and clears it if real progress follows', async () => {
    let call = 0
    const { connection } = connect('1.5.18', async (client, sessionId) => {
      call++
      await client.notify(
        methods.client.session.update,
        update(sessionId, {
          sessionUpdate: 'notice',
          severity: 'error',
          title: 'Context window exceeded',
          description: 'The input token count exceeds the maximum number of tokens allowed.',
        }),
      )
      if (call === 2) {
        await client.notify(
          methods.client.session.update,
          update(sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Recovered and finished.' },
          }),
        )
      }
    })

    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const base = threadTarget()
    connection.register(sessionId, base.target)

    const failure = await connection
      .prompt(sessionId, text('too large'))
      .catch((err: unknown) => err)
    expect(failure).toBeInstanceOf(AgentRequestError)
    const notice = base.entries().find((entry) => entry.kind === 'notice')
    expect(notice).toMatchObject({ kind: 'notice', severity: 'error' })
    expect((failure as AgentRequestError).noticeId).toBe(notice?.id)
    expect((failure as AgentRequestError).message).toContain('Context window exceeded')

    // When real agent output follows an error notice, the turn completes normally.
    const recovered = await connection.prompt(sessionId, text('retry'))
    expect(recovered.stopReason).toBe('end_turn')
    connection.close()
  })

  it('stops a carried agy background command via host process tree and refreshes board tasks', async () => {
    const now = Date.now()
    const signals: { target: number; signal: NodeJS.Signals | 0 }[] = []
    const alive = new Set([900, 901])
    const rows = [
      { pid: 900, ppid: 1, pgid: 900, startedAt: now - 30_000, command: 'agy acp' },
      {
        pid: 901,
        ppid: 900,
        pgid: 900,
        startedAt: now,
        command: '/bin/zsh -c pnpm dev --port 5173',
      },
    ]

    const { connection } = connect(
      '1.5.18',
      async (client, sessionId) => {
        await client.notify(
          methods.client.session.update,
          update(sessionId, {
            sessionUpdate: 'tool_call',
            toolCallId: 'bg-dev-1',
            name: 'run_command',
            title: 'Run run_command',
            status: 'in_progress',
            rawInput: {
              CommandLine: 'pnpm dev --port 5173',
              toolSummary: 'Dev server',
              IsDaemon: true,
            },
          } as unknown as SessionUpdate),
        )
      },
      [],
      true,
      'end_turn',
      {
        platform: 'darwin',
        process: { pid: 900, startedAt: now - 30_000 },
        processControl: {
          platform: 'darwin',
          list: async () => rows,
          listWithCommand: async () => rows,
          kill: (target, signal) => {
            signals.push({ target, signal })
            if (signal === 0) {
              if (!alive.has(target)) {
                throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
              }
              return
            }
            alive.delete(target)
          },
          taskkill: async () => {},
          delay: async () => {},
        },
      },
    )

    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const base = threadTarget()
    const effects: MapperEffect[] = []
    connection.register(sessionId, {
      ...base.target,
      apply: (output) => {
        effects.push(...output.effects)
        base.target.apply(output)
      },
    })

    await connection.prompt(sessionId, text('start dev server'))
    const beforeTasks = [...effects]
      .reverse()
      .find((effect): effect is Extract<MapperEffect, { kind: 'tasks' }> => effect.kind === 'tasks')
    expect(beforeTasks?.tasks).toMatchObject([
      {
        id: 'bg-dev-1',
        status: 'running',
        stopCapability: 'process_tree',
        outputReadable: true,
      },
    ])

    await connection.stopTask!(sessionId, 'bg-dev-1')
    expect(signals).toContainEqual({ target: 901, signal: 'SIGTERM' })
    expect(signals.some((entry) => entry.target === -900 || entry.target === 900)).toBe(false)

    const afterTasks = [...effects]
      .reverse()
      .find((effect): effect is Extract<MapperEffect, { kind: 'tasks' }> => effect.kind === 'tasks')
    expect(afterTasks?.tasks).toMatchObject([
      {
        id: 'bg-dev-1',
        status: 'stopped',
      },
    ])
    connection.close()
  })

  it('reads live and paginated agy background command logs from .system_generated/tasks via taskOutput and taskLog', async () => {
    const fs = await import('node:fs/promises')
    const os = await import('node:os')
    const path = await import('node:path')
    const { pathToFileURL } = await import('node:url')
    const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'kettu-agy-conn-log-'))
    let logFile = ''

    try {
      const { connection } = connect(
        '1.5.18',
        async (client, sessionId) => {
          const tasksDir = path.join(
            fakeHome,
            '.gemini',
            'antigravity-cli',
            'brain',
            sessionId,
            '.system_generated',
            'tasks',
          )
          await fs.mkdir(tasksDir, { recursive: true })
          logFile = path.join(tasksDir, 'task-88.log')
          const lines = Array.from(
            { length: 90 },
            (_, i) => `CompileSwift normal arm64 File${String(i + 1).padStart(3, '0')}.swift\n`,
          ).join('')
          await fs.writeFile(logFile, lines, 'utf8')

          await client.notify(
            methods.client.session.update,
            update(sessionId, {
              sessionUpdate: 'tool_call',
              toolCallId: 'watch-build-1',
              name: 'run_command',
              title: 'Run run_command',
              status: 'in_progress',
              rawInput: {
                CommandLine: 'xcodebuild -scheme Kettu build',
                toolSummary: 'Build Kettu Release',
                NotificationTimeoutSeconds: 120,
                WaitMsBeforeAsync: 500,
              },
              content: [
                {
                  type: 'content',
                  content: {
                    type: 'text',
                    text: `Tool is running as a background task with task id: ${sessionId}/task-88\nTask logs are available at: ${pathToFileURL(logFile).href}`,
                  },
                },
              ],
            } as unknown as SessionUpdate),
          )
        },
        [],
        true,
        'end_turn',
        { home: fakeHome },
      )

      await connection.initialize('1.0.0')
      const { sessionId } = await connection.newSession('/repo')
      const base = threadTarget()
      connection.register(sessionId, base.target)

      await connection.prompt(sessionId, text('build release'))

      const tail = await connection.taskLog!(sessionId, 'watch-build-1', { maxBytes: 1024 })
      expect(tail.hasEarlier).toBe(true)
      expect(tail.output).toContain('File090.swift')
      expect(tail.logPath).toContain('task-88.log')

      const earlier = await connection.taskLog!(sessionId, 'watch-build-1', {
        maxBytes: 1024,
        beforeOffset: tail.startOffset,
      })
      expect(earlier.endOffset).toBe(tail.startOffset)
      expect(earlier.output).toContain('CompileSwift normal arm64')

      const preview = await connection.taskOutput!(sessionId, 'watch-build-1')
      expect(preview.output).toContain('File090.swift')

      connection.close()
    } finally {
      await fs.rm(fakeHome, { recursive: true, force: true })
    }
  })

  it('stops a macOS Framework Python background command and isolates sibling sessions via session-router process metadata', async () => {
    const now = Date.now()
    const signals: { target: number; signal: NodeJS.Signals | 0 }[] = []
    const alive = new Set([900, 910, 911, 920, 921])
    // 模拟 session-router (900) 下两个独立 agy acp 会话子进程 (910 / 920)，各自运行相同 python3 命令
    const rows = [
      { pid: 900, ppid: 1, pgid: 900, startedAt: now - 60_000, command: 'node session-router.js' },
      { pid: 910, ppid: 900, pgid: 910, startedAt: now - 30_000, command: 'agy acp' },
      {
        pid: 911,
        ppid: 910,
        pgid: 911,
        startedAt: now,
        command:
          '/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework/Versions/3.9/Resources/Python.app/Contents/MacOS/Python -m http.server 8765 --bind 127.0.0.1',
      },
      { pid: 920, ppid: 900, pgid: 920, startedAt: now - 30_000, command: 'agy acp' },
      {
        pid: 921,
        ppid: 920,
        pgid: 921,
        startedAt: now,
        command:
          '/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework/Versions/3.9/Resources/Python.app/Contents/MacOS/Python -m http.server 8765 --bind 127.0.0.1',
      },
    ]

    let createdCount = 0
    const app = agent({ name: 'agy-router-stop-test' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.18' },
      }))
      .onRequest(methods.agent.session.new, () => {
        createdCount++
        const pid = createdCount === 1 ? 910 : 920
        return {
          sessionId: `s-${createdCount}`,
          _meta: {
            'sh.kettu/session-process': { pid, startedAt: now - 30_000 },
          },
        }
      })
      .onRequest(methods.agent.session.prompt, async (ctx) => {
        await ctx.client.notify(
          methods.client.session.update,
          update(ctx.params.sessionId, {
            sessionUpdate: 'tool_call',
            toolCallId: `py-srv-${ctx.params.sessionId}`,
            name: 'run_command',
            title: 'Run run_command',
            status: 'in_progress',
            rawInput: {
              CommandLine: 'python3 -m http.server 8765 --bind 127.0.0.1',
              toolSummary: 'Local HTTP preview',
              IsDaemon: true,
            },
          } as unknown as SessionUpdate),
        )
        return { stopReason: 'end_turn' as const }
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      traffic: () => {},
      account: () => {},
      signInShown: () => {},
      ignored: () => {},
      log: () => {},
      agentId: 'antigravity',
      name: 'Google Antigravity',
      platform: 'darwin',
      process: { pid: 900, startedAt: now - 60_000 },
      processControl: {
        platform: 'darwin',
        list: async () => rows,
        listWithCommand: async () => rows,
        kill: (target, signal) => {
          signals.push({ target, signal })
          if (signal === 0) {
            if (!alive.has(target)) {
              throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
            }
            return
          }
          if (target === -911) alive.delete(911)
          if (target === -921) alive.delete(921)
        },
        taskkill: async () => {},
        delay: async () => {},
      },
    })

    await connection.initialize('1.0.0')
    const s1 = await connection.newSession('/repo-a')
    const s2 = await connection.newSession('/repo-b')

    const base1 = threadTarget()
    const effects1: MapperEffect[] = []
    connection.register(s1.sessionId, {
      ...base1.target,
      apply: (output) => {
        effects1.push(...output.effects)
        base1.target.apply(output)
      },
    })
    const base2 = threadTarget()
    connection.register(s2.sessionId, base2.target)

    await connection.prompt(s1.sessionId, text('start preview a'))
    await connection.prompt(s2.sessionId, text('start preview b'))

    // 停止会话 1 的后台服务：只应终止 911，绝不误杀会话 2 的同名 921
    await connection.stopTask!(s1.sessionId, `py-srv-${s1.sessionId}`)
    expect(signals).toContainEqual({ target: -911, signal: 'SIGTERM' })
    expect(alive.has(911)).toBe(false)
    expect(alive.has(921)).toBe(true)

    const lastTasks = [...effects1]
      .reverse()
      .find((effect): effect is Extract<MapperEffect, { kind: 'tasks' }> => effect.kind === 'tasks')
    const lastRunning = [...effects1]
      .reverse()
      .find(
        (effect): effect is Extract<MapperEffect, { kind: 'backgroundRunning' }> =>
          effect.kind === 'backgroundRunning',
      )
    expect(lastTasks?.tasks).toMatchObject([{ id: `py-srv-${s1.sessionId}`, status: 'stopped' }])
    expect(lastRunning).toMatchObject({ running: false })
    connection.close()
  })

  it('reconciles board state when a previously bound background command has already exited before Stop is clicked', async () => {
    const now = Date.now()
    let rows = [
      { pid: 900, ppid: 1, pgid: 900, startedAt: now - 30_000, command: 'agy acp' },
      {
        pid: 931,
        ppid: 900,
        pgid: 931,
        startedAt: now,
        command:
          '/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework/Versions/3.9/Resources/Python.app/Contents/MacOS/Python -m http.server 8765 --bind 127.0.0.1',
      },
    ]
    const signals: number[] = []
    let listedCount = 0

    const { connection } = connect(
      '1.5.18',
      async (client, sessionId) => {
        await client.notify(
          methods.client.session.update,
          update(sessionId, {
            sessionUpdate: 'tool_call',
            toolCallId: 'bg-py-exit',
            name: 'run_command',
            title: 'Run run_command',
            status: 'in_progress',
            rawInput: {
              CommandLine: 'python3 -m http.server 8765 --bind 127.0.0.1',
              toolSummary: 'Preview server',
              IsDaemon: true,
            },
          } as unknown as SessionUpdate),
        )
      },
      [],
      true,
      'end_turn',
      {
        platform: 'darwin',
        process: { pid: 900, startedAt: now - 30_000 },
        processControl: {
          platform: 'darwin',
          list: async () => rows,
          listWithCommand: async () => {
            listedCount++
            return rows
          },
          kill: (target) => {
            signals.push(target)
          },
          taskkill: async () => {},
          delay: async () => {},
        },
      },
    )

    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const base = threadTarget()
    const effects: MapperEffect[] = []
    connection.register(sessionId, {
      ...base.target,
      apply: (output) => {
        effects.push(...output.effects)
        base.target.apply(output)
      },
    })

    await connection.prompt(sessionId, text('start preview'))
    // 等待 carryCommands 触发的异步进程绑定完成
    await vi.waitFor(() => expect(listedCount).toBeGreaterThanOrEqual(1))

    // 模拟后台进程在用户点击停止前已经自行退出
    rows = [{ pid: 900, ppid: 1, pgid: 900, startedAt: now - 30_000, command: 'agy acp' }]

    await connection.stopTask!(sessionId, 'bg-py-exit')
    expect(signals).toEqual([])

    const lastTasks = [...effects]
      .reverse()
      .find((effect): effect is Extract<MapperEffect, { kind: 'tasks' }> => effect.kind === 'tasks')
    const lastRunning = [...effects]
      .reverse()
      .find(
        (effect): effect is Extract<MapperEffect, { kind: 'backgroundRunning' }> =>
          effect.kind === 'backgroundRunning',
      )
    expect(lastTasks?.tasks).toMatchObject([{ id: 'bg-py-exit', status: 'completed' }])
    expect(lastRunning).toMatchObject({ running: false })
    connection.close()
  })

  it('reconciles board state via transcript completion record when an unbound background command exited earlier', async () => {
    const fs = await import('node:fs/promises')
    const os = await import('node:os')
    const path = await import('node:path')
    const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'kettu-agy-stop-transcript-'))

    try {
      const now = Date.now()
      const rows = [{ pid: 900, ppid: 1, pgid: 900, startedAt: now - 30_000, command: 'agy acp' }]
      const { connection } = connect(
        '1.5.18',
        async (client, sessionId) => {
          const logsDir = path.join(
            fakeHome,
            '.gemini',
            'antigravity-cli',
            'brain',
            sessionId,
            '.system_generated',
            'logs',
          )
          await fs.mkdir(logsDir, { recursive: true })
          await fs.writeFile(
            path.join(logsDir, 'transcript.jsonl'),
            `${JSON.stringify({
              step_index: 5,
              content: `Task id "${sessionId}/task-55" finished with result:\nDuration: 3s\nCommand exited with code 0.\n`,
            })}\n`,
            'utf8',
          )
          await client.notify(
            methods.client.session.update,
            update(sessionId, {
              sessionUpdate: 'tool_call',
              toolCallId: 'bg-exited-transcript',
              name: 'run_command',
              title: 'Run run_command',
              status: 'in_progress',
              rawInput: {
                CommandLine: 'python3 -m http.server 8765',
                toolSummary: 'Preview server',
                IsDaemon: true,
              },
              content: [
                {
                  type: 'content',
                  content: {
                    type: 'text',
                    text: `Tool is running as a background task with task id: ${sessionId}/task-55`,
                  },
                },
              ],
            } as unknown as SessionUpdate),
          )
        },
        [],
        true,
        'end_turn',
        {
          home: fakeHome,
          platform: 'darwin',
          process: { pid: 900, startedAt: now - 30_000 },
          processControl: {
            platform: 'darwin',
            list: async () => rows,
            listWithCommand: async () => rows,
            kill: () => {},
            taskkill: async () => {},
            delay: async () => {},
          },
        },
      )

      await connection.initialize('1.0.0')
      const { sessionId } = await connection.newSession('/repo')
      const base = threadTarget()
      const effects: MapperEffect[] = []
      connection.register(sessionId, {
        ...base.target,
        apply: (output) => {
          effects.push(...output.effects)
          base.target.apply(output)
        },
      })

      await connection.prompt(sessionId, text('start preview'))
      await connection.stopTask!(sessionId, 'bg-exited-transcript')

      const lastTasks = [...effects]
        .reverse()
        .find(
          (effect): effect is Extract<MapperEffect, { kind: 'tasks' }> => effect.kind === 'tasks',
        )
      const lastRunning = [...effects]
        .reverse()
        .find(
          (effect): effect is Extract<MapperEffect, { kind: 'backgroundRunning' }> =>
            effect.kind === 'backgroundRunning',
        )
      expect(lastTasks?.tasks).toMatchObject([
        {
          id: 'bg-exited-transcript',
          status: 'completed',
          summary: 'Command exited with code 0.',
        },
      ])
      expect(lastRunning).toMatchObject({ running: false })
      connection.close()
    } finally {
      await fs.rm(fakeHome, { recursive: true, force: true })
    }
  })

  it('settles background commands from session_message and session_message_chunk without leaving ghost running entries (#6725)', async () => {
    let clientRef!: AgentContext
    const { connection } = connect('1.5.30', async (client, sessionId) => {
      clientRef = client
      // Command 1 fails mid-turn via session_message while its original tool_call stays in_progress.
      await client.notify(
        methods.client.session.update,
        update(sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'bg-sql-mid',
          name: 'run_command',
          title: 'Run run_command',
          status: 'in_progress',
          rawInput: {
            CommandLine: 'mysql -e "SELECT label_type FROM items"',
            toolSummary: 'Query label_type',
            WaitMsBeforeAsync: 500,
          },
          content: [
            {
              type: 'content',
              content: {
                type: 'text',
                text: `Tool is running as a background task with task id: ${sessionId}/task-12`,
              },
            },
          ],
        } as unknown as SessionUpdate),
      )
      await client.notify(
        methods.client.session.update,
        update(sessionId, {
          sessionUpdate: 'session_message',
          messageId: 'sm-mid-12',
          senderSessionId: `${sessionId}/task-12`,
          content: [
            {
              type: 'text',
              text:
                `Task id "${sessionId}/task-12" finished with result:\n` +
                'Duration: 1s\nCommand exited with code 1.\n\n' +
                "Command output:\nERROR 1054: Unknown column 'label_type' in 'field list'",
            },
          ],
        } as unknown as SessionUpdate),
      )

      // Command 2 outlives the turn, receives a heartbeat, then finishes via streamed chunks.
      await client.notify(
        methods.client.session.update,
        update(sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'bg-sql-after',
          name: 'run_command',
          title: 'Run run_command',
          status: 'in_progress',
          rawInput: {
            CommandLine: 'mysql -e "SELECT name FROM items"',
            toolSummary: 'Query name',
            WaitMsBeforeAsync: 500,
          },
          content: [
            {
              type: 'content',
              content: {
                type: 'text',
                text: `Tool is running as a background task with task id: ${sessionId}/task-16`,
              },
            },
          ],
        } as unknown as SessionUpdate),
      )
    })

    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const thread = recording()
    connection.register(sessionId, thread.target)

    await connection.prompt(sessionId, text('run queries'))

    // Command 1 already failed mid-turn: its tool entry is failed and only Command 2 is carried.
    expect(thread.entries().find((e) => e.id === 't:bg-sql-mid')).toMatchObject({
      status: 'failed',
    })
    expect(thread.last('tasks')?.tasks).toMatchObject([{ id: 'bg-sql-after', status: 'running' }])
    expect(thread.last('backgroundRunning')).toMatchObject({ running: true })

    // Heartbeat ping must not prematurely settle Command 2.
    await clientRef.notify(
      methods.client.session.update,
      update(sessionId, {
        sessionUpdate: 'session_message',
        messageId: 'sm-ping-16',
        senderSessionId: `${sessionId}/task-16`,
        content: [
          {
            type: 'text',
            text: 'Background command is still running after 120s: mysql -e "SELECT name FROM items"',
          },
        ],
      } as unknown as SessionUpdate),
    )
    expect(thread.last('tasks')?.tasks).toMatchObject([{ id: 'bg-sql-after', status: 'running' }])

    // Streamed completion chunks settle Command 2 and its linked tool entry to failed.
    await clientRef.notify(
      methods.client.session.update,
      update(sessionId, {
        sessionUpdate: 'session_message',
        messageId: 'sm-done-16',
        senderSessionId: `${sessionId}/task-16`,
        content: [{ type: 'text', text: `Task id "${sessionId}/task-16" finished with result:\n` }],
      } as unknown as SessionUpdate),
    )
    await clientRef.notify(
      methods.client.session.update,
      update(sessionId, {
        sessionUpdate: 'session_message_chunk',
        messageId: 'sm-done-16',
        content: {
          type: 'text',
          text:
            'Duration: 2s\nCommand exited with code 1.\n\n' +
            "Command output:\nERROR 1054: Unknown column 'name' in 'field list'",
        },
      } as unknown as SessionUpdate),
    )

    await vi.waitFor(() =>
      expect(thread.last('tasks')?.tasks).toMatchObject([
        {
          id: 'bg-sql-after',
          status: 'failed',
          summary: 'Command exited with code 1.',
        },
      ]),
    )
    expect(thread.last('backgroundRunning')).toMatchObject({ running: false })
    expect(thread.entries().find((e) => e.id === 't:bg-sql-after')).toMatchObject({
      status: 'failed',
    })
    connection.close()
  })

  it('reconciles exited background commands automatically via periodic liveness and transcript checks (#6725)', async () => {
    const fakeHome = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-reconcile-'))
    try {
      const now = Date.now()
      let rows = [
        { pid: 900, ppid: 1, pgid: 900, startedAt: now - 30_000, command: 'agy acp' },
        {
          pid: 941,
          ppid: 900,
          pgid: 941,
          startedAt: now,
          command: 'mysql -e "SELECT label_type FROM items"',
        },
      ]
      let transcriptPath = ''

      const { connection } = connect(
        '1.5.30',
        async (client, sessionId) => {
          const logsDir = path.join(
            fakeHome,
            '.gemini',
            'antigravity-cli',
            'brain',
            sessionId,
            '.system_generated',
            'logs',
          )
          await mkdir(logsDir, { recursive: true })
          transcriptPath = path.join(logsDir, 'transcript.jsonl')
          await writeFile(transcriptPath, '', 'utf8')

          await client.notify(
            methods.client.session.update,
            update(sessionId, {
              sessionUpdate: 'tool_call',
              toolCallId: 'bg-reconcile-1',
              name: 'run_command',
              title: 'Run run_command',
              status: 'in_progress',
              rawInput: {
                CommandLine: 'mysql -e "SELECT label_type FROM items"',
                toolSummary: 'Query label_type',
                WaitMsBeforeAsync: 500,
              },
              content: [
                {
                  type: 'content',
                  content: {
                    type: 'text',
                    text: `Tool is running as a background task with task id: ${sessionId}/task-31`,
                  },
                },
              ],
            } as unknown as SessionUpdate),
          )
        },
        [],
        true,
        'end_turn',
        {
          home: fakeHome,
          platform: 'darwin',
          process: { pid: 900, startedAt: now - 30_000 },
          agyCommandReconcileMs: 25,
          processControl: {
            platform: 'darwin',
            list: async () => rows,
            listWithCommand: async () => rows,
            kill: () => {},
            taskkill: async () => {},
            delay: async () => {},
          },
        },
      )

      await connection.initialize('1.0.0')
      const { sessionId } = await connection.newSession('/repo')
      const thread = recording()
      connection.register(sessionId, thread.target)

      await connection.prompt(sessionId, text('run query'))
      expect(thread.last('tasks')?.tasks).toMatchObject([
        { id: 'bg-reconcile-1', status: 'running' },
      ])

      // Simulate the command exiting with code 1 while agy emits no ACP update.
      await writeFile(
        transcriptPath,
        `${JSON.stringify({
          step_index: 32,
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `Task id "${sessionId}/task-31" finished with result:\nDuration: 1s\nCommand exited with code 1.\n`,
        })}\n`,
        'utf8',
      )
      rows = [{ pid: 900, ppid: 1, pgid: 900, startedAt: now - 30_000, command: 'agy acp' }]

      await vi.waitFor(() =>
        expect(thread.last('tasks')?.tasks).toMatchObject([
          {
            id: 'bg-reconcile-1',
            status: 'failed',
            summary: 'Command exited with code 1.',
          },
        ]),
      )
      expect(thread.last('backgroundRunning')).toMatchObject({ running: false })
      expect(thread.entries().find((e) => e.id === 't:bg-reconcile-1')).toMatchObject({
        status: 'failed',
      })
      connection.close()
    } finally {
      await rm(fakeHome, { recursive: true, force: true })
    }
  })

  it('converges stale running background command on Stop when missing from process tree and transcript, while rejecting ambiguous live matches (#6725)', async () => {
    const now = Date.now()
    let rows = [{ pid: 900, ppid: 1, pgid: 900, startedAt: now - 30_000, command: 'agy acp' }]
    const { connection } = connect(
      '1.5.30',
      async (client, sessionId) => {
        await client.notify(
          methods.client.session.update,
          update(sessionId, {
            sessionUpdate: 'tool_call',
            toolCallId: 'bg-missing-1',
            name: 'run_command',
            title: 'Run run_command',
            status: 'in_progress',
            rawInput: {
              CommandLine: 'mysql -e "SELECT missing_col FROM items"',
              toolSummary: 'Missing process query',
              IsDaemon: true,
            },
          } as unknown as SessionUpdate),
        )
        await client.notify(
          methods.client.session.update,
          update(sessionId, {
            sessionUpdate: 'tool_call',
            toolCallId: 'bg-ambiguous-1',
            name: 'run_command',
            title: 'Run run_command',
            status: 'in_progress',
            rawInput: {
              CommandLine: 'python3 -m http.server 9090',
              toolSummary: 'Ambiguous server',
              IsDaemon: true,
            },
          } as unknown as SessionUpdate),
        )
      },
      [],
      true,
      'end_turn',
      {
        platform: 'darwin',
        process: { pid: 900, startedAt: now - 30_000 },
        agyCommandReconcileMs: 0,
        processControl: {
          platform: 'darwin',
          list: async () => rows,
          listWithCommand: async () => rows,
          kill: () => {},
          taskkill: async () => {},
          delay: async () => {},
        },
      },
    )

    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const thread = recording()
    connection.register(sessionId, thread.target)

    await connection.prompt(sessionId, text('start commands'))

    // Clicking Stop on a command absent from the process tree reconciles it instead of deadlocking.
    await connection.stopTask!(sessionId, 'bg-missing-1')
    expect(thread.last('tasks')?.tasks).toMatchObject([
      { id: 'bg-missing-1', status: 'stopped' },
      { id: 'bg-ambiguous-1', status: 'running' },
    ])
    expect(thread.entries().find((e) => e.id === 't:bg-missing-1')).toMatchObject({
      status: 'cancelled',
    })

    // Ambiguous live processes must still reject so the wrong process is never killed or dismissed.
    rows = [
      { pid: 900, ppid: 1, pgid: 900, startedAt: now - 30_000, command: 'agy acp' },
      { pid: 951, ppid: 900, pgid: 951, startedAt: now, command: 'python3 -m http.server 9090' },
      { pid: 952, ppid: 900, pgid: 952, startedAt: now, command: 'python3 -m http.server 9090' },
    ]
    await expect(connection.stopTask!(sessionId, 'bg-ambiguous-1')).rejects.toThrow(
      /Multiple matching background processes/i,
    )
    expect(thread.last('tasks')?.tasks).toMatchObject([
      { id: 'bg-missing-1', status: 'stopped' },
      { id: 'bg-ambiguous-1', status: 'running' },
    ])
    connection.close()
  })

  it('clears stale background commands on loadSession, resumeSession, and agy server restart notices (#6725)', async () => {
    let clientRef!: AgentContext
    const { connection } = connect('1.5.30', async (client, sessionId) => {
      clientRef = client
      await client.notify(
        methods.client.session.update,
        update(sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'bg-ghost-1',
          name: 'run_command',
          title: 'Run run_command',
          status: 'in_progress',
          rawInput: {
            CommandLine: 'mysql -e "SELECT 1"',
            toolSummary: 'Ghost query',
            IsDaemon: true,
          },
        } as unknown as SessionUpdate),
      )
    })

    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const thread = recording()
    connection.register(sessionId, thread.target)

    // 1. Server restart notice stops all running background commands immediately.
    await connection.prompt(sessionId, text('run 1'))
    expect(thread.last('tasks')?.tasks).toMatchObject([{ id: 'bg-ghost-1', status: 'running' }])
    await clientRef.notify(
      methods.client.session.update,
      update(sessionId, {
        sessionUpdate: 'session_message',
        messageId: 'sm-restart',
        content: [
          {
            type: 'text',
            text: '[Notice] All your subagents and background tasks have been stopped due to server restart.',
          },
        ],
      } as unknown as SessionUpdate),
    )
    await vi.waitFor(() =>
      expect(thread.last('tasks')?.tasks).toMatchObject([{ id: 'bg-ghost-1', status: 'stopped' }]),
    )
    expect(thread.last('backgroundRunning')).toMatchObject({ running: false })

    // 2. resumeSession clears stale commands belonging to the previous agy child process.
    await connection.prompt(sessionId, text('run 2'))
    expect(thread.last('backgroundRunning')).toMatchObject({ running: false })

    const { sessionId: session2 } = await connection.newSession('/repo')
    const thread2 = recording()
    connection.register(session2, thread2.target)
    await connection.prompt(session2, text('run on session 2'))
    expect(thread2.last('tasks')?.tasks).toMatchObject([{ id: 'bg-ghost-1', status: 'running' }])

    await connection.resumeSession(session2, '/repo')
    expect(thread2.last('tasks')?.tasks).toEqual([])
    expect(thread2.last('backgroundRunning')).toMatchObject({ running: false })

    // 3. loadSession also clears stale commands from a prior process.
    await connection.prompt(session2, text('run again'))
    expect(thread2.last('tasks')?.tasks).toMatchObject([{ id: 'bg-ghost-1', status: 'running' }])
    await connection.loadSession(session2, '/repo')
    expect(thread2.last('tasks')?.tasks).toEqual([])
    expect(thread2.last('backgroundRunning')).toMatchObject({ running: false })
    connection.close()
  })
})

describe('Antigravity /swarm 集成（状态同步、死文案剥离与 Worker 按需加载）', () => {
  it('同步磁盘 Swarm 快照到根会话 SessionView.swarm，并在流式与收尾阶段剥离 CLI 死文案', async () => {
    const fakeHome = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-swarm-conn-'))
    try {
      const { connection, opened } = connect(
        '1.5.26',
        async (client, sessionId) => {
          const dir = agySwarmDir(sessionId, fakeHome, DEFAULT_AGY_APP_DATA_DIR)!
          await mkdir(dir, { recursive: true })
          await writeFile(
            path.join(dir, 'swarm.json'),
            JSON.stringify({
              version: 1,
              backend: 'local',
              swarm_id: sessionId,
              created_at: '2026-12-08T20:00:00Z',
            }),
          )
          await writeFile(
            path.join(dir, 'members.json'),
            JSON.stringify({
              title: 'Live Sync Test',
              members: {
                coordinator: {
                  conversation_id: sessionId,
                  role: 'coordinator',
                  phase: 'RUNNING',
                  model: 'gemini-4-neon',
                  workspace_mode: 'inherit',
                  killed: false,
                },
                echo: {
                  conversation_id: 'worker-conv-1',
                  role: 'worker',
                  phase: 'RUNNING',
                  model: 'gemini-4-neon',
                  workspace_mode: 'share',
                  killed: false,
                },
              },
            }),
          )
          await writeFile(
            path.join(dir, 'board.jsonl'),
            JSON.stringify({
              seq: 1,
              agent: 'coordinator',
              text: '@echo hello',
              time: '2026-12-08 12:00:00',
              kind: 'brief',
            }),
          )
          await client.notify(
            methods.client.session.update,
            update(sessionId, {
              sessionUpdate: 'tool_call',
              toolCallId: 'tc-swarm-add',
              name: 'swarm',
              title: 'Run swarm',
              kind: 'other',
              rawInput: { action: 'add', name: 'echo', brief: 'Say hello' },
              status: 'completed',
            }),
          )
          // 刻意将 CLI 死文案拆成多个流式 chunk，验证流式清洗不会漏网或入库。
          await client.notify(
            methods.client.session.update,
            update(sessionId, {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'msg-swarm-1',
              content: { type: 'text', text: 'Swarm 已启动。\n\nRun /swarm ' },
            }),
          )
          await client.notify(
            methods.client.session.update,
            update(sessionId, {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'msg-swarm-1',
              content: {
                type: 'text',
                text: 'board (default shortcut alt+s) to open the live board.\n[Open Board](sidecar://swarm/s-1)',
              },
            }),
          )
        },
        [],
        true,
        'end_turn',
        {
          home: fakeHome,
          agySwarmDebounceMs: 20,
          agySwarmPollMs: 60,
        },
      )

      await connection.initialize('1.0.0')
      const { sessionId } = await connection.newSession('/tmp/agy-probe')
      const thread = threadTarget()
      connection.register(sessionId, thread.target)

      await connection.prompt(sessionId, [{ type: 'text', text: '/swarm echo hello' }])

      // 验证流式拆分的 CLI 死文案与 sidecar:// 链接已彻底剥离。
      const agentEntries = thread
        .entries()
        .filter((e): e is Extract<ThreadEntry, { kind: 'agent' }> => e.kind === 'agent')
      expect(agentEntries).toHaveLength(1)
      expect(agentEntries[0]!.markdown).toBe('Swarm 已启动。')

      // 验证磁盘快照已通过 session.update patch 推送到 SessionView.swarm。
      await vi.waitFor(
        () => expect(thread.target.context().thread.session.swarm?.title).toBe('Live Sync Test'),
        { timeout: 10_000 },
      )
      expect(thread.target.context().thread.session.swarm?.source).toBe('disk')
      expect(thread.target.context().thread.session.swarm?.members.map((m) => m.name)).toEqual([
        'coordinator',
        'echo',
      ])

      // 验证 ensureSubagentLoaded 按需以 parent-session 路由挂入父进程且二次调用幂等。
      await connection.ensureSubagentLoaded('worker-conv-1', sessionId, true)
      await connection.ensureSubagentLoaded('worker-conv-1', sessionId, true)
      const loadCalls = opened.filter((o) => o.method === 'load')
      expect(loadCalls).toEqual([
        { method: 'load', meta: { 'sh.kettu/parent-session': sessionId } },
      ])

      connection.close()
    } finally {
      await rm(fakeHome, { recursive: true, force: true })
    }
  })

  it('converges running swarm workers on disk killed: true and mid-session server restart notices (#5490)', async () => {
    const fakeHome = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-swarm-kill-restart-'))
    let swarmDir = ''
    let activeClient: AgentContext | null = null
    let activeSessionId = ''
    const storeRows: Array<{
      id: string
      parentId: string
      status: string
      killed: boolean
      agent: string
      title: string
    }> = []
    try {
      const { connection } = connect(
        '1.5.30',
        async (client, sessionId) => {
          activeClient = client
          activeSessionId = sessionId
          swarmDir = agySwarmDir(sessionId, fakeHome, DEFAULT_AGY_APP_DATA_DIR)!
          await mkdir(swarmDir, { recursive: true })
          await writeFile(
            path.join(swarmDir, 'swarm.json'),
            JSON.stringify({
              version: 1,
              backend: 'local',
              swarm_id: sessionId,
              created_at: '2026-12-13T04:00:00Z',
            }),
          )
          await writeFile(
            path.join(swarmDir, 'members.json'),
            JSON.stringify({
              title: 'Kill & Restart Test',
              members: {
                coordinator: {
                  conversation_id: sessionId,
                  role: 'coordinator',
                  phase: 'RUNNING',
                  model: 'gemini-4-neon',
                  workspace_mode: 'inherit',
                  killed: false,
                },
                'audit-core': {
                  conversation_id: 'worker-share-core',
                  role: 'worker',
                  phase: 'RUNNING',
                  model: 'gemini-4-neon',
                  workspace_mode: 'share',
                  killed: false,
                },
                'audit-ui': {
                  conversation_id: 'worker-share-ui',
                  role: 'worker',
                  phase: 'RUNNING',
                  model: 'gemini-4-neon',
                  workspace_mode: 'share',
                  killed: false,
                },
              },
            }),
          )
          storeRows.push(
            {
              id: 'worker-share-core',
              parentId: sessionId,
              status: 'CASCADE_RUN_STATUS_RUNNING',
              killed: false,
              agent: 'audit-core',
              title: 'Audit core',
            },
            {
              id: 'worker-share-ui',
              parentId: sessionId,
              status: 'CASCADE_RUN_STATUS_RUNNING',
              killed: false,
              agent: 'audit-ui',
              title: 'Audit UI',
            },
          )
          await client.notify(
            methods.client.session.update,
            update(sessionId, {
              sessionUpdate: 'tool_call',
              toolCallId: 'tc-swarm-add-core',
              name: 'swarm',
              title: 'Run swarm',
              kind: 'other',
              rawInput: { action: 'add', name: 'audit-core', workspace: 'share' },
              status: 'completed',
            }),
          )
          await client.notify(
            methods.client.session.update,
            update(sessionId, {
              sessionUpdate: 'tool_call',
              toolCallId: 'tc-swarm-add-ui',
              name: 'swarm',
              title: 'Run swarm',
              kind: 'other',
              rawInput: { action: 'add', name: 'audit-ui', workspace: 'share' },
              status: 'completed',
            }),
          )
        },
        [],
        true,
        'end_turn',
        {
          home: fakeHome,
          agySwarmDebounceMs: 20,
          agySwarmPollMs: 50,
          agyStore: async (parents) => storeRows.filter((row) => parents.includes(row.parentId)),
        },
      )

      await connection.initialize('1.0.0')
      const { sessionId } = await connection.newSession('/tmp/agy-probe')
      const thread = threadTarget()
      const subagentEffects: Array<Extract<MapperEffect, { kind: 'subagent' }>> = []
      const origApply = thread.target.apply
      thread.target.apply = (output) => {
        for (const effect of output.effects) {
          if (effect.kind === 'subagent') subagentEffects.push(effect)
        }
        origApply(output)
      }
      connection.register(sessionId, thread.target)

      await connection.prompt(sessionId, [{ type: 'text', text: '/swarm start workers' }])

      await vi.waitFor(
        () => {
          expect(
            subagentEffects.some(
              (e) => e.sessionId === 'worker-share-core' && e.state?.kind === 'running',
            ),
          ).toBe(true)
          expect(
            subagentEffects.some(
              (e) => e.sessionId === 'worker-share-ui' && e.state?.kind === 'running',
            ),
          ).toBe(true)
        },
        { timeout: 10_000 },
      )

      // 1. Disk members.json marks audit-core killed while SQLite still holds CASCADE_RUN_STATUS_RUNNING.
      await writeFile(
        path.join(swarmDir, 'members.json'),
        JSON.stringify({
          title: 'Kill & Restart Test',
          members: {
            coordinator: {
              conversation_id: activeSessionId,
              role: 'coordinator',
              phase: 'RUNNING',
              model: 'gemini-4-neon',
              workspace_mode: 'inherit',
              killed: false,
            },
            'audit-core': {
              conversation_id: 'worker-share-core',
              role: 'worker',
              phase: 'KILLED',
              model: 'gemini-4-neon',
              workspace_mode: 'share',
              killed: true,
            },
            'audit-ui': {
              conversation_id: 'worker-share-ui',
              role: 'worker',
              phase: 'RUNNING',
              model: 'gemini-4-neon',
              workspace_mode: 'share',
              killed: false,
            },
          },
        }),
      )

      await vi.waitFor(
        () => {
          expect(
            subagentEffects.some(
              (e) =>
                e.sessionId === 'worker-share-core' &&
                e.state?.kind === 'idle' &&
                e.state.stopReason === 'cancelled' &&
                e.swarmMember?.killed === true,
            ),
          ).toBe(true)
        },
        { timeout: 10_000 },
      )

      // 2. Unexpected mid-session server restart notice stops the remaining running worker even
      //    though SQLite still reports CASCADE_RUN_STATUS_RUNNING.
      await activeClient!.notify(
        methods.client.session.update,
        update(activeSessionId, {
          sessionUpdate: 'notice',
          severity: 'info',
          title: 'All your subagents and background tasks have been stopped due to server restart.',
        }),
      )

      await vi.waitFor(
        () => {
          expect(
            subagentEffects.some(
              (e) =>
                e.sessionId === 'worker-share-ui' &&
                e.state?.kind === 'idle' &&
                e.state.stopReason === 'cancelled',
            ),
          ).toBe(true)
        },
        { timeout: 10_000 },
      )

      connection.close()
    } finally {
      await rm(fakeHome, { recursive: true, force: true })
    }
  })

  it('探测 ACP v1 fork 能力、兼容多账号实例，并对旧版与 -32601 提供优雅降级提示 (#4296)', async () => {
    // 1. 旧版 agy 1.5.22 不声明 sessionCapabilities.fork，initialize 准确关闭 forkSession 与 forkAtMessage。
    const legacyApp = agent({ name: 'agy-1.5.22' }).onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { resume: {}, close: {}, load: {}, list: {} },
      },
      agentInfo: { name: 'Antigravity ACP Server', version: '1.5.22' },
      authMethods: [],
    }))
    const legacyConn = AcpConnection.connect(inProcessTransport(legacyApp), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
      agentId: 'antigravity~work',
      name: 'Google Antigravity',
    })
    const legacyInit = await legacyConn.initialize('1.0.0')
    expect(legacyInit.capabilities.forkSession).toBe(false)
    expect(legacyInit.capabilities.forkAtMessage).toBe(false)
    expect(legacyInit.capabilities.rewind).toBeUndefined()
    legacyConn.close()

    // 2. agy 1.5.26 声明标准 fork: {} 时开启 forkSession 但保持 forkAtMessage=false；
    //    若上游 RPC 返回 -32601（Method not found），转换为带 1.5.23 版本指引的清晰错误。
    const standardApp = agent({ name: 'agy-1.5.26' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, close: {}, fork: {} },
        },
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.26' },
        authMethods: [],
      }))
      .onRequest(methods.agent.session.fork, () => {
        throw new RequestError(-32601, 'Method not found')
      })
    const standardConn = AcpConnection.connect(inProcessTransport(standardApp), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
      agentId: 'antigravity~work',
      name: 'Google Antigravity',
    })
    const standardInit = await standardConn.initialize('1.0.0')
    expect(standardInit.capabilities.forkSession).toBe(true)
    expect(standardInit.capabilities.forkAtMessage).toBe(false)
    expect(standardInit.capabilities.rewind).toBeUndefined()
    await expect(standardConn.forkSession('s-1', '/repo')).rejects.toThrow(/1\.5\.23/)
    standardConn.close()

    // 3. agy 1.5.28 advertises standard `fork: {}` and honors `_meta.jetbrains.air.fork` natively.
    const v28App = agent({ name: 'agy-1.5.28' }).onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { resume: {}, close: {}, fork: {} },
      },
      agentInfo: { name: 'Antigravity ACP Server', version: '1.5.28' },
      authMethods: [],
    }))
    const v28Conn = AcpConnection.connect(inProcessTransport(v28App), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
      agentId: 'antigravity',
      name: 'Google Antigravity',
    })
    const v28Init = await v28Conn.initialize('1.0.0')
    expect(v28Init.capabilities.forkSession).toBe(true)
    expect(v28Init.capabilities.forkAtMessage).toBe(true)
    expect(v28Init.capabilities.rewind).toBe(true)
    v28Conn.close()

    // 3b. agy 1.5.27+ advertises promptCapabilities.audio + embeddedContext: keep audio/text
    //     embedded context, do NOT advertise embeddedMedia, and downgrade binary blob resources
    //     (such as PDF/video) to resource_links so OpenAI-wire-protocol models do not fail (#5798).
    const promptsReceived: unknown[] = []
    const mediaApp = agent({ name: 'agy-1.5.27-media' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: true, embeddedContext: true },
          sessionCapabilities: { resume: {}, close: {}, fork: {} },
        },
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.27' },
        authMethods: [],
      }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: 'media-s1', configOptions: [] }))
      .onRequest(methods.agent.session.prompt, (ctx) => {
        promptsReceived.push((ctx.params as { prompt: unknown }).prompt)
        return { stopReason: 'end_turn' as const }
      })
    const mediaConn = AcpConnection.connect(inProcessTransport(mediaApp), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
      agentId: 'antigravity',
      name: 'Google Antigravity',
    })
    const mediaInit = await mediaConn.initialize('1.0.0')
    expect(mediaInit.capabilities.prompt).toEqual({
      image: true,
      audio: true,
      embeddedContext: true,
    })
    expect(mediaInit.capabilities.prompt.embeddedMedia).toBeUndefined()
    await mediaConn.newSession('/repo')
    await mediaConn.prompt('media-s1', [
      { type: 'text', text: 'inspect these' },
      { type: 'audio', mimeType: 'audio/wav', data: 'UklGRg==', uri: 'file:///tmp/a.wav' },
      {
        type: 'resource',
        resource: { uri: 'file:///tmp/notes.md', mimeType: 'text/markdown', text: '# Hi' },
      },
      {
        type: 'resource',
        resource: {
          uri: 'file:///tmp/my%20doc.pdf',
          mimeType: 'application/pdf',
          blob: 'JVBERi0=',
        },
      },
    ])
    expect(promptsReceived[0]).toEqual([
      { type: 'text', text: 'inspect these' },
      { type: 'audio', mimeType: 'audio/wav', data: 'UklGRg==' },
      {
        type: 'resource',
        resource: { uri: 'file:///tmp/notes.md', mimeType: 'text/markdown', text: '# Hi' },
      },
      {
        type: 'resource_link',
        uri: 'file:///tmp/my%20doc.pdf',
        name: 'my doc.pdf',
        mimeType: 'application/pdf',
        size: 5,
      },
    ])
    mediaConn.close()

    // Non-agy ACP agents keep binary resource blobs untouched.
    const genericPrompts: unknown[] = []
    const genericMediaApp = agent({ name: 'generic-media' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: true, embeddedContext: true },
        },
        agentInfo: { name: 'Generic ACP', version: '1.0.0' },
        authMethods: [],
      }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: 'gen-s1', configOptions: [] }))
      .onRequest(methods.agent.session.prompt, (ctx) => {
        genericPrompts.push((ctx.params as { prompt: unknown }).prompt)
        return { stopReason: 'end_turn' as const }
      })
    const genericMediaConn = AcpConnection.connect(inProcessTransport(genericMediaApp), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
      agentId: 'gemini',
      name: 'Gemini CLI',
    })
    await genericMediaConn.initialize('1.0.0')
    await genericMediaConn.newSession('/repo')
    await genericMediaConn.prompt('gen-s1', [
      {
        type: 'resource',
        resource: { uri: 'file:///tmp/doc.pdf', mimeType: 'application/pdf', blob: 'JVBERi0=' },
      },
    ])
    expect(genericPrompts[0]).toEqual([
      {
        type: 'resource',
        resource: { uri: 'file:///tmp/doc.pdf', mimeType: 'application/pdf', blob: 'JVBERi0=' },
      },
    ])
    genericMediaConn.close()

    // 4. 若未来版本在 _meta.antigravity.forkAtMessage 声明原生消息点分叉，自动开启 forkAtMessage。
    const futureApp = agent({ name: 'agy-future' }).onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { resume: {}, close: {}, fork: {} },
        _meta: { antigravity: { forkAtMessage: true } },
      },
      agentInfo: { name: 'Antigravity ACP Server', version: '1.6.0' },
      authMethods: [],
    }))
    const futureConn = AcpConnection.connect(inProcessTransport(futureApp), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
      agentId: 'antigravity',
      name: 'Google Antigravity',
    })
    const futureInit = await futureConn.initialize('1.0.0')
    expect(futureInit.capabilities.forkSession).toBe(true)
    expect(futureInit.capabilities.forkAtMessage).toBe(true)
    expect(futureInit.capabilities.rewind).toBe(true)
    futureConn.close()
  })

  it('rewinds agy 1.5.28+ via native session/fork, resets on first prompt, and maps missing/-32602 anchors to RewindPointMissingError (#5714)', async () => {
    const forkCalls: Array<{ sessionId: string; cwd: string; _meta?: unknown }> = []
    const closed: Array<{ sessionId: string; _meta?: unknown }> = []
    let rejectInvalidPoint = false

    const app = agent({ name: 'agy-rewind' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, close: {}, fork: {} },
        },
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.28' },
        authMethods: [],
      }))
      .onRequest(methods.agent.session.fork, (ctx) => {
        const params = ctx.params as { sessionId: string; cwd: string; _meta?: unknown }
        forkCalls.push(params)
        if (rejectInvalidPoint) {
          throw new RequestError(-32602, 'Unknown fork point messageId')
        }
        return { sessionId: 'agy-rewound-1', configOptions: [] }
      })
      .onRequest(methods.agent.session.close, (ctx) => {
        const params = ctx.params as { sessionId: string; _meta?: unknown }
        closed.push(params)
        return {}
      })

    const conn = AcpConnection.connect(inProcessTransport(app), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
      agentId: 'antigravity',
      name: 'Google Antigravity',
      agyAppDataDir: async () => 'antigravity-cli',
    })
    const init = await conn.initialize('1.0.0')
    expect(init.capabilities.rewind).toBe(true)
    expect(conn.rewindSession).toBeTypeOf('function')

    // Scenario A: first user prompt resets to empty session without calling session/fork.
    const firstCut = await conn.rewindSession!(
      'agy-orig',
      '/repo',
      { ref: null, text: 'hello', occurrence: 1, isFirst: true, previousForkPoint: null },
      null,
    )
    expect(firstCut).toEqual({ sessionId: '' })
    expect(forkCalls).toHaveLength(0)

    // Scenario B: turn N >= 2 forks via forkPointMeta and closes the temporary fork session.
    const midCut = await conn.rewindSession!(
      'agy-orig',
      '/repo',
      {
        ref: null,
        text: 'second',
        occurrence: 1,
        isFirst: false,
        previousForkPoint: { messageId: 'step-42', text: 'first reply', occurrence: 1 },
      },
      null,
    )
    expect(midCut).toEqual({ sessionId: 'agy-rewound-1' })
    expect(forkCalls).toHaveLength(1)
    expect(forkCalls[0]!.sessionId).toBe('agy-orig')
    expect(forkCalls[0]!._meta).toMatchObject({
      jetbrains: {
        air: {
          fork: {
            version: 1,
            messageId: 'step-42',
            messageOccurrence: 1,
          },
        },
      },
    })
    expect(closed).toEqual([{ sessionId: 'agy-rewound-1', _meta: { 'sh.kettu/wait-exit': true } }])

    // Scenario C1: missing fork anchor on turn N >= 2 surfaces RewindPointMissingError.
    await expect(
      conn.rewindSession!(
        'agy-orig',
        '/repo',
        { ref: null, text: 'second', occurrence: 1, isFirst: false, previousForkPoint: null },
        null,
      ),
    ).rejects.toBeInstanceOf(RewindPointMissingError)

    // Scenario C2: upstream -32602 maps to RewindPointMissingError.
    rejectInvalidPoint = true
    await expect(
      conn.rewindSession!(
        'agy-orig',
        '/repo',
        {
          ref: null,
          text: 'second',
          occurrence: 1,
          isFirst: false,
          previousForkPoint: { messageId: 'stale-step', text: 'first reply', occurrence: 1 },
        },
        null,
      ),
    ).rejects.toBeInstanceOf(RewindPointMissingError)
    conn.close()

    // Non-agy ACP agents never expose rewindSession or capabilities.rewind.
    const genericApp = agent({ name: 'fake-agent' }).onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { resume: {}, close: {}, fork: {} },
      },
      agentInfo: { name: 'fake-agent', version: '1.0.0' },
      authMethods: [],
    }))
    const genericConn = AcpConnection.connect(inProcessTransport(genericApp), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
      agentId: 'fake-agent',
      name: 'Fake Agent',
    })
    const genericInit = await genericConn.initialize('1.0.0')
    expect(genericInit.capabilities.forkAtMessage).toBe(true)
    expect(genericInit.capabilities.rewind).toBeUndefined()
    expect(genericConn.rewindSession).toBeUndefined()
    genericConn.close()
  })

  it('classifies upstream subagent fork rejection cleanly across fork, hidden side-fork, rewind, and canForkRewind (#6243)', async () => {
    const rawMsg =
      'Failed to fork session agy-sub-1: forking is not supported for conversations that have invoked subagents'
    expect(isAgyForkSubagentUnsupportedError(new RequestError(-32603, rawMsg))).toBe(true)
    expect(isAgyForkSubagentUnsupportedError(new RequestError(-32602, rawMsg))).toBe(true)
    expect(
      isAgyForkSubagentUnsupportedError(
        new RequestError(-32603, 'Internal error', { details: rawMsg }),
      ),
    ).toBe(true)
    expect(isAgyForkUnsupportedError(new RequestError(-32603, rawMsg))).toBe(false)
    expect(isAgyForkInvalidPointError(new RequestError(-32602, rawMsg))).toBe(false)

    let forkAttempts = 0
    const storeChildren = new Map<string, Array<{ id: string; parentId: string }>>()
    const app = agent({ name: 'agy-subagent-fork-guard' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, close: {}, fork: {} },
        },
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.28' },
        authMethods: [],
      }))
      .onRequest(methods.agent.session.fork, () => {
        forkAttempts++
        throw new RequestError(-32603, rawMsg)
      })

    const conn = AcpConnection.connect(inProcessTransport(app), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
      agentId: 'antigravity',
      name: 'Google Antigravity',
      agyAppDataDir: async () => 'antigravity-cli',
      agyStore: async (parentIds) =>
        parentIds.flatMap((parentId) =>
          (storeChildren.get(parentId) ?? []).map((child) => ({
            ...child,
            status: 'CASCADE_RUN_STATUS_IDLE',
            killed: false,
            agent: 'research',
            title: 'Child',
          })),
        ),
    })
    await conn.initialize('1.0.0')

    // canForkRewind reports true before subagents and false once a child exists in agy's store.
    expect(await conn.canForkRewind!('agy-clean', '/repo')).toBe(true)
    storeChildren.set('agy-sub-1', [{ id: 'child-1', parentId: 'agy-sub-1' }])
    expect(await conn.canForkRewind!('agy-sub-1', '/repo')).toBe(false)

    // Normal fork surfaces a localized ForkSubagentUnsupportedError without retrying full-access downgrade.
    const forkErr = await conn
      .forkSession('agy-sub-1', '/repo', { fullAccess: true })
      .catch((error: unknown) => error)
    expect(forkErr).toBeInstanceOf(ForkSubagentUnsupportedError)
    expect((forkErr as Error).message).toContain('Google Antigravity')
    expect((forkErr as Error).message).not.toContain('Failed to fork session')
    expect(forkAttempts).toBe(1)

    // Hidden side-chat fork converts to SideQuestionUnsupported so side chat falls back to hidden text copy.
    await expect(conn.forkSession('agy-sub-1', '/repo', { hidden: 'side' })).rejects.toBeInstanceOf(
      SideQuestionUnsupported,
    )

    // Rewind past turn 1 maps to RewindUnsupportedError (not RewindPointMissingError), even in zh-CN.
    setLocale('zh-CN')
    try {
      const rewindErr = await conn.rewindSession!(
        'agy-sub-1',
        '/repo',
        {
          ref: null,
          text: 'second',
          occurrence: 1,
          isFirst: false,
          previousForkPoint: { messageId: 'step-1', text: 'first reply', occurrence: 1 },
        },
        null,
      ).catch((error: unknown) => error)
      expect(rewindErr).toBeInstanceOf(RewindUnsupportedError)
      expect(rewindErr).not.toBeInstanceOf(RewindPointMissingError)
      expect((rewindErr as RewindUnsupportedError).reason).toBe('subagent')
      expect((rewindErr as Error).message).toContain('子智能体')
      expect((rewindErr as Error).message).not.toContain('Failed to fork session')
    } finally {
      setLocale('en')
    }

    conn.close()
  })
})

describe("agy's binary media reads", () => {
  it('strips agy binary media placeholders for readable media files while keeping non-media and failed reads', async () => {
    const events: unknown[] = [
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'read-jpg',
        name: 'read_file',
        kind: 'read',
        status: 'completed',
        title: 'File susp_raise.jpg',
        locations: [{ path: '/Users/elliot/.gemini-agy-t3/brain/conv/susp_raise.jpg' }],
        rawInput: { Path: '/Users/elliot/.gemini-agy-t3/brain/conv/susp_raise.jpg' },
        content: [
          {
            type: 'content',
            content: { type: 'text', text: 'Showing binary file of type image/jpeg' },
          },
        ],
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'read-pdf',
        name: 'read_file',
        kind: 'read',
        status: 'completed',
        title: 'File spec.pdf',
        locations: [{ path: '/tmp/spec.pdf' }],
        rawInput: { Path: '/tmp/spec.pdf' },
        content: [
          {
            type: 'content',
            content: { type: 'text', text: 'Showing binary file of type application/pdf' },
          },
        ],
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'read-bin',
        name: 'read_file',
        kind: 'read',
        status: 'completed',
        title: 'File payload.bin',
        locations: [{ path: '/tmp/payload.bin' }],
        rawInput: { Path: '/tmp/payload.bin' },
        content: [
          {
            type: 'content',
            content: { type: 'text', text: 'Showing binary file of type image/jpeg' },
          },
        ],
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'read-failed',
        name: 'read_file',
        kind: 'read',
        status: 'failed',
        title: 'File broken.png',
        locations: [{ path: '/tmp/broken.png' }],
        rawInput: { Path: '/tmp/broken.png' },
        content: [
          {
            type: 'content',
            content: { type: 'text', text: 'Showing binary file of type image/png' },
          },
        ],
      },
    ]
    const { connection } = connect('1.5.15', async (client, sessionId) => {
      for (const value of events) {
        await client.notify(methods.client.session.update, update(sessionId, value))
      }
    })
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const base = threadTarget()
    connection.register(sessionId, base.target)

    await connection.prompt(sessionId, [{ type: 'text', text: 'inspect media' }])

    const byId = Object.fromEntries(base.entries().map((entry) => [entry.id, entry]))
    expect(byId['t:read-jpg']).toMatchObject({
      kind: 'tool',
      toolKind: 'read',
      status: 'completed',
      locations: [{ path: '/Users/elliot/.gemini-agy-t3/brain/conv/susp_raise.jpg' }],
      content: [],
    })
    expect(byId['t:read-pdf']).toMatchObject({
      content: [{ type: 'markdown', markdown: 'Showing binary file of type application/pdf' }],
    })
    expect(byId['t:read-bin']).toMatchObject({
      content: [{ type: 'markdown', markdown: 'Showing binary file of type image/jpeg' }],
    })
    expect(byId['t:read-failed']).toMatchObject({
      content: [{ type: 'markdown', markdown: 'Showing binary file of type image/png' }],
    })
    connection.close()
  })

  it('guards Antigravity newSession, setConfigOption, and prompt against empty or placeholder models (#4960)', async () => {
    const setCalls: Array<{ sessionId: string; configId: string; value: unknown }> = []
    const promptCalls: string[] = []
    let nextSessionId = 0
    let sessionModelOptions: Array<{
      id: string
      name: string
      category: 'model'
      type: 'select'
      currentValue: string
      options: Array<{ value: string; name: string }>
    }> = []

    const fakeAgy = agent({ name: 'agy' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentInfo: { name: 'agy', version: '1.5.26' },
        agentCapabilities: { loadSession: true },
      }))
      .onRequest(methods.agent.session.new, () => {
        nextSessionId += 1
        return {
          sessionId: `agy-model-${nextSessionId}`,
          configOptions: [...sessionModelOptions],
        }
      })
      .onRequest(methods.agent.session.setConfigOption, (ctx) => {
        const { sessionId, configId, value } = ctx.params
        setCalls.push({ sessionId, configId, value })
        sessionModelOptions = sessionModelOptions.map((option) =>
          option.id === configId ? { ...option, currentValue: String(value) } : option,
        )
        return { configOptions: [...sessionModelOptions] }
      })
      .onRequest(methods.agent.session.prompt, (ctx) => {
        promptCalls.push(ctx.params.sessionId)
        return { stopReason: 'end_turn' as const }
      })

    const connection = AcpConnection.connect(inProcessTransport(fakeAgy), {
      agentId: 'antigravity',
      name: 'Google Antigravity',
      log: () => {},
      traffic: () => {},
      ignored: () => {},
      account: () => {},
    })
    await connection.initialize('1.0.0')

    // 1. newSession 返回未解析占位枚举且列表含有效模型时，自动回落到映射/首个有效模型并过滤非法选项。
    sessionModelOptions = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'MODEL_PLACEHOLDER_M532',
        options: [
          { value: '', name: 'None' },
          { value: 'MODEL_PLACEHOLDER_M999', name: 'Broken' },
          { value: 'gemini-3-flash', name: 'Gemini 3 Flash' },
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        ],
      },
    ]
    const openedFallback = await connection.newSession('/repo')
    expect(setCalls).toEqual([
      { sessionId: openedFallback.sessionId, configId: 'model', value: 'gemini-4-neon' },
    ])
    const fallbackModelOpt = openedFallback.config.find((option) => option.id === 'model')
    expect(fallbackModelOpt?.value).toBe('gemini-4-neon')
    expect(fallbackModelOpt?.choices?.map((choice) => choice.value)).toEqual([
      'gemini-3-flash',
      'gemini-4-neon',
    ])

    // 2. setConfigOption 拒绝空串、缺省哨兵与未解析占位模型 ID，绝不发往底层 agy。
    const beforeSetCount = setCalls.length
    for (const bad of ['', '   ', 'none', 'MODEL_UNSPECIFIED', 'MODEL_PLACEHOLDER_M999']) {
      await expect(
        connection.setConfigOption(openedFallback.sessionId, 'model', bad),
      ).rejects.toThrow(AgentRequestError)
    }
    expect(setCalls).toHaveLength(beforeSetCount)

    // 3. 当会话没有可用默认模型（空值且无有效可选模型）时，prompt 前置清晰报错且不发出 session/prompt。
    sessionModelOptions = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: '',
        options: [{ value: 'MODEL_PLACEHOLDER_M999', name: 'Placeholder' }],
      },
    ]
    const openedEmpty = await connection.newSession('/repo')
    await expect(
      connection.prompt(openedEmpty.sessionId, [{ type: 'text', text: 'hello' }]),
    ).rejects.toThrow(/plan model not specified/i)
    expect(promptCalls).toEqual([])

    // 4. 有效模型会话可正常发起 prompt。
    await connection.prompt(openedFallback.sessionId, [{ type: 'text', text: 'hello' }])
    expect(promptCalls).toEqual([openedFallback.sessionId])

    connection.close()
  })

  it('marks agy sessions poisoned on empty model table, Unknown model ID, or unknown model key (#5190)', async () => {
    let nextSessionId = 0
    let sessionModelOptions: Array<{
      id: string
      name: string
      category: 'model' | 'mode'
      type: 'select'
      currentValue: string
      options: Array<{ value: string; name: string }>
    }> = []
    let failSetModelWithUnknownId = false
    let failPromptWithUnknownKey = false

    const fakeAgy = agent({ name: 'agy' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentInfo: { name: 'agy', version: '1.5.28' },
        agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
      }))
      .onRequest(methods.agent.session.new, () => {
        nextSessionId += 1
        return {
          sessionId: `agy-poison-${nextSessionId}`,
          configOptions: [...sessionModelOptions],
        }
      })
      .onRequest(methods.agent.session.setConfigOption, (ctx) => {
        const { configId, value } = ctx.params
        if (configId === 'model' && failSetModelWithUnknownId) {
          throw RequestError.invalidParams('Unknown model ID')
        }
        sessionModelOptions = sessionModelOptions.map((option) =>
          option.id === configId ? { ...option, currentValue: String(value) } : option,
        )
        return { configOptions: [...sessionModelOptions] }
      })
      .onRequest(methods.agent.session.prompt, () => {
        if (failPromptWithUnknownKey) {
          throw RequestError.internalError(
            'unknown model key MODEL_PLACEHOLDER_M532: model not found',
          )
        }
        return { stopReason: 'end_turn' as const }
      })
      .onRequest(methods.agent.session.close, () => ({}))

    const connection = AcpConnection.connect(inProcessTransport(fakeAgy), {
      agentId: 'antigravity',
      name: 'Google Antigravity',
      log: () => {},
      traffic: () => {},
      ignored: () => {},
      account: () => {},
    })
    await connection.initialize('1.0.0')

    // 1. Empty startup model table marks the session poisoned immediately.
    sessionModelOptions = []
    const emptySession = await connection.newSession('/repo')
    expect(connection.isAgySessionPoisoned(emptySession.sessionId)).toBe(true)

    // 1b. Mode-only session/new (missing model option) also marks a visible session poisoned (#5510),
    //     while hidden probe sessions remain unpoisoned.
    sessionModelOptions = [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: 'default',
        options: [{ value: 'default', name: 'Default' }],
      },
    ]
    const modeOnlySession = await connection.newSession('/repo')
    expect(connection.isAgySessionPoisoned(modeOnlySession.sessionId)).toBe(true)
    const hiddenModeOnly = await connection.newSession('/repo', { hidden: 'options' })
    expect(connection.isAgySessionPoisoned(hiddenModeOnly.sessionId)).toBe(false)

    // 2. Healthy session starts clean, turns poisoned when setConfigOption throws Unknown model ID,
    //    and clears once a valid model update succeeds.
    sessionModelOptions = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'gemini-4-neon',
        options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
      },
    ]
    const healthySession = await connection.newSession('/repo')
    expect(connection.isAgySessionPoisoned(healthySession.sessionId)).toBe(false)

    failSetModelWithUnknownId = true
    await expect(
      connection.setConfigOption(healthySession.sessionId, 'model', 'gemini-4-neon'),
    ).rejects.toThrow(/Unknown model ID/i)
    expect(connection.isAgySessionPoisoned(healthySession.sessionId)).toBe(true)

    failSetModelWithUnknownId = false
    await connection.setConfigOption(healthySession.sessionId, 'model', 'gemini-4-neon')
    expect(connection.isAgySessionPoisoned(healthySession.sessionId)).toBe(false)

    // 3. Prompt failing with unknown model key marks the session poisoned, cleared on closeSession.
    failPromptWithUnknownKey = true
    await expect(
      connection.prompt(healthySession.sessionId, [{ type: 'text', text: 'go' }]),
    ).rejects.toThrow(/unknown model key/i)
    expect(connection.isAgySessionPoisoned(healthySession.sessionId)).toBe(true)

    await connection.closeSession(healthySession.sessionId)
    expect(connection.isAgySessionPoisoned(healthySession.sessionId)).toBe(false)

    connection.close()
  })

  it('suppresses poisoned model inline warnings and error notices during active prompts while keeping replay notices (#7586)', async () => {
    const poisonedText =
      'failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found'
    let promptCall = 0
    const fakeAgy = agent({ name: 'agy' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentInfo: { name: 'Antigravity ACP Server', version: '1.6.1' },
        agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
      }))
      .onRequest(methods.agent.session.new, () => ({
        sessionId: 'agy-inline-poison',
      }))
      .onRequest(methods.agent.session.load, async (ctx) => {
        await ctx.client.notify(methods.client.session.update, {
          sessionId: ctx.params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `\n\u26a0 ${poisonedText}\n` },
          },
        })
        return {}
      })
      .onRequest(methods.agent.session.prompt, async (ctx) => {
        promptCall += 1
        if (promptCall === 1) {
          await ctx.client.notify(methods.client.session.update, {
            sessionId: ctx.params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: `\n\u26a0 ${poisonedText}\n` },
            },
          })
        } else {
          await ctx.client.notify(methods.client.session.update, {
            sessionId: ctx.params.sessionId,
            update: {
              sessionUpdate: 'notice',
              severity: 'error',
              title: 'Turn failed',
              description: poisonedText,
            },
          })
        }
        return { stopReason: 'end_turn' as const }
      })
      .onRequest(methods.agent.session.close, () => ({}))

    const connection = AcpConnection.connect(inProcessTransport(fakeAgy), {
      agentId: 'antigravity',
      name: 'Google Antigravity',
      log: () => {},
      traffic: () => {},
      ignored: () => {},
      account: () => {},
      agyTailReader: null,
    })
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    const base = threadTarget()
    connection.register(sessionId, base.target)

    // 1. Inline agent_message_chunk warning is suppressed before retry, rejects with noticeId: null,
    //    and marks the session poisoned.
    await expect(connection.prompt(sessionId, text('first'))).rejects.toMatchObject({
      name: 'AgentRequestError',
      kind: 'agent_error',
      message: poisonedText,
      noticeId: null,
    })
    expect(base.entries().filter((entry) => entry.kind === 'notice')).toEqual([])
    expect(connection.isAgySessionPoisoned(sessionId)).toBe(true)

    // 2. Structured error notice carrying a poisoned model error is likewise suppressed during prompt.
    await expect(connection.prompt(sessionId, text('second'))).rejects.toMatchObject({
      name: 'AgentRequestError',
      kind: 'agent_error',
      message: `Turn failed: ${poisonedText}`,
      noticeId: null,
    })
    expect(base.entries().filter((entry) => entry.kind === 'notice')).toEqual([])

    // 3. History replay still renders stored inline poisoned warnings as error notices.
    const replay = threadTarget()
    connection.register('agy-replay-poison', {
      ...replay.target,
      context: () => ({ ...replay.target.context(), replaying: true }),
    })
    await connection.loadSession('agy-replay-poison', '/repo')
    expect(replay.entries().filter((entry) => entry.kind === 'notice')).toEqual([
      expect.objectContaining({
        kind: 'notice',
        severity: 'error',
        title: poisonedText,
      }),
    ])

    connection.close()
  })
})

describe('agy 1.5.25+ autoReview approval metadata', () => {
  const autoReviewOptions = [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
  ]

  it('forwards autoReview metadata and enforces hard escalations in Auto mode', async () => {
    const requestsSeen: PermissionRequest[] = []
    const outcomes: Record<string, unknown> = {}
    const { connection } = connect('1.5.28', async (client, sessionId) => {
      // 1. Auto-approved tool_call carries autoReview decision onto ToolEntry without prompting.
      await client.notify(
        methods.client.session.update,
        update(sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-auto-approved',
          name: 'read_file',
          kind: 'read',
          status: 'completed',
          title: 'Read README.md',
          _meta: {
            antigravity: {
              autoReview: {
                decision: 'approved',
                mode: 'auto',
                trigger: { type: 'default_grant' },
              },
            },
          },
        } as never),
      )

      const ask = async (
        toolCallId: string,
        rawInput: Record<string, unknown>,
        paramsMeta?: Record<string, unknown>,
        toolMeta?: Record<string, unknown>,
      ) => {
        const tc = {
          sessionUpdate: 'tool_call',
          toolCallId,
          name: 'edit_file',
          kind: 'edit',
          status: 'pending',
          title: 'Run edit_file',
          rawInput,
          ...(toolMeta ? { _meta: toolMeta } : {}),
        }
        await client.notify(methods.client.session.update, update(sessionId, tc as never))
        outcomes[toolCallId] = await client.request(methods.client.session.requestPermission, {
          sessionId,
          toolCall: tc,
          options: autoReviewOptions,
          ...(paramsMeta ? { _meta: paramsMeta } : {}),
        } as never)
      }

      // 2. Soft default_fallback in managed Auto mode still auto-allows a safe workspace edit.
      await ask(
        'tc-soft-default',
        { Path: '/repo/src/safe.ts' },
        {
          antigravity: {
            autoReview: {
              decision: 'escalated',
              mode: 'default',
              trigger: { type: 'default_fallback' },
            },
          },
        },
      )

      // 3. Hard force_ask_hook escalation on a workspace edit MUST prompt (never silently bypassed)
      //    and must not synthesize a session-wide allow option.
      await ask(
        'tc-hook-ask',
        { Path: '/repo/src/deploy.ts' },
        {
          antigravity: {
            autoReview: {
              decision: 'escalated',
              mode: 'auto',
              trigger: { type: 'force_ask_hook', detail: 'deploy-guard: confirm prod edit' },
            },
          },
        },
      )

      // 4. Hard secure_mode escalation carried only on toolCall._meta is still read and enforced.
      await ask('tc-secure-mode', { Path: '/repo/src/config.ts' }, undefined, {
        antigravity: {
          autoReview: {
            decision: 'escalated',
            mode: 'auto',
            trigger: { type: 'secure_mode' },
          },
        },
      })

      // 5. Hard cross_project_isolation escalation prompts and retains autoReview metadata.
      await ask(
        'tc-cross-project',
        { Path: '/repo/src/symlinked.ts' },
        {
          antigravity: {
            autoReview: {
              decision: 'escalated',
              mode: 'accept-edits',
              trigger: { type: 'cross_project_isolation', detail: '/other-repo/file.ts' },
            },
          },
        },
      )
    })

    await connection.initialize('1.0.0')
    const { sessionId, config } = await connection.newSession('/repo')
    const base = threadTarget()
    const target: SessionTarget = {
      ...base.target,
      requestPermission: async (req) => {
        requestsSeen.push(req)
        base.target.apply(req.output)
        return { optionId: 'deny' }
      },
    }
    target.apply({ patches: [{ op: 'session.update', changes: { config } }], effects: [] })
    connection.register(sessionId, target)
    await connection.setConfigOption(sessionId, 'mode', 'auto')
    await connection.prompt(sessionId, [{ type: 'text', text: 'go' }])

    // Auto-approved tool_call kept autoReview metadata on ToolEntry.
    const approvedEntry = base.entries().find((e) => e.id === 't:tc-auto-approved')
    expect(approvedEntry?.kind).toBe('tool')
    if (approvedEntry?.kind === 'tool') {
      expect(approvedEntry.autoReview).toEqual({
        decision: 'approved',
        mode: 'auto',
        trigger: { type: 'default_grant' },
      })
    }

    // Soft default_fallback auto-allowed in managed Auto mode; all 3 hard escalations prompted.
    expect(outcomes['tc-soft-default']).toEqual({
      outcome: { outcome: 'selected', optionId: 'allow' },
    })
    expect(requestsSeen.map((r) => r.toolCallId)).toEqual([
      'tc-hook-ask',
      'tc-secure-mode',
      'tc-cross-project',
    ])

    // force_ask_hook: elevated to risky, no session-allow shortcut, full autoReview forwarded.
    expect(requestsSeen[0]).toMatchObject({
      risk: 'risky',
      autoReview: {
        decision: 'escalated',
        mode: 'auto',
        trigger: { type: 'force_ask_hook', detail: 'deploy-guard: confirm prod edit' },
      },
    })
    expect(requestsSeen[0]!.options.some((o) => o.kind === 'allow_always')).toBe(false)

    // secure_mode from toolCall._meta: elevated to risky, no session-allow shortcut.
    expect(requestsSeen[1]).toMatchObject({
      risk: 'risky',
      autoReview: {
        decision: 'escalated',
        mode: 'auto',
        trigger: { type: 'secure_mode' },
      },
    })
    expect(requestsSeen[1]!.options.some((o) => o.kind === 'allow_always')).toBe(false)

    // cross_project_isolation: elevated to risky, autoReview forwarded with detail.
    expect(requestsSeen[2]).toMatchObject({
      risk: 'risky',
      autoReview: {
        decision: 'escalated',
        mode: 'accept-edits',
        trigger: { type: 'cross_project_isolation', detail: '/other-repo/file.ts' },
      },
    })

    connection.close()
  })

  it('self-heals an unloaded subagent when live ACP updates keep streaming instead of dropping them (#6392)', async () => {
    let activeClient: AgentContext | null = null
    let finishPrompt: (() => void) | null = null
    const storeRows: Array<{
      id: string
      parentId: string
      status: string
      killed: boolean
      agent: string
      title: string
    }> = [
      {
        id: 'child-heal-1',
        parentId: 's-parent-heal',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        killed: false,
        agent: 'research',
        title: 'Worker 1',
      },
    ]

    const app = agent({ name: 'agy-subagent-heal' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.31' },
        authMethods: [],
      }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: 's-parent-heal' }))
      .onRequest(methods.agent.session.load, () => ({}))
      .onRequest(methods.agent.session.prompt, async (ctx) => {
        activeClient = ctx.client
        await new Promise<void>((resolve) => {
          finishPrompt = resolve
        })
        return { stopReason: 'end_turn' as const }
      })

    const ignored: Array<{ sessionId: string | null; what: string }> = []
    const connection = AcpConnection.connect(inProcessTransport(app), {
      agentId: 'antigravity',
      name: 'Google Antigravity',
      traffic: () => {},
      account: () => {},
      ignored: (sessionId, what) => ignored.push({ sessionId, what }),
      log: () => {},
      agyStore: async (parents) => storeRows.filter((row) => parents.includes(row.parentId)),
    })

    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')

    const parent = threadTarget()
    const child = threadTarget()
    const subagentEffects: Array<Extract<MapperEffect, { kind: 'subagent' }>> = []
    let prepareCalls = 0
    const origApply = parent.target.apply
    const parentTarget: SessionTarget = {
      ...parent.target,
      apply: (output) => {
        for (const effect of output.effects) {
          if (effect.kind === 'subagent') subagentEffects.push(effect)
        }
        origApply(output)
      },
      hasSubagent: (childId) => childId === 'child-heal-1',
      prepareSubagent: async (childId) => {
        if (childId !== 'child-heal-1') return
        prepareCalls += 1
        // Simulate async threads.db hydration before re-registering the child target.
        await new Promise((resolve) => setTimeout(resolve, 10))
        connection.register(childId, child.target)
      },
    }

    connection.register(sessionId, parentTarget)
    connection.register('child-heal-1', child.target)

    const turn = connection.prompt(sessionId, text('spawn child'))
    await vi.waitFor(() => expect(activeClient).not.toBeNull())

    await activeClient!.notify(
      methods.client.session.update,
      update(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-sub-heal',
        name: 'invoke_subagent',
        title: 'Run invoke_subagent',
        kind: 'other',
        status: 'completed',
        rawInput: { TypeName: 'research', Role: 'Worker 1', Prompt: 'Keep streaming' },
      } as unknown as SessionUpdate),
    )

    await vi.waitFor(
      () =>
        expect(
          subagentEffects.some(
            (e) => e.sessionId === 'child-heal-1' && e.state?.kind === 'running',
          ),
        ).toBe(true),
      { timeout: 10_000 },
    )

    // Simulate child being unloaded from active memory while agy keeps streaming live updates.
    prepareCalls = 0
    connection.unregister('child-heal-1', child.target, { unload: true })
    subagentEffects.length = 0

    await activeClient!.notify(
      methods.client.session.update,
      update('child-heal-1', {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'chunk-1 ' },
      }),
    )
    await activeClient!.notify(
      methods.client.session.update,
      update('child-heal-1', {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'chunk-2' },
      }),
    )

    // Self-heal triggers prepareSubagent once, replays all buffered updates in order, and drops nothing.
    await vi.waitFor(
      () => {
        expect(prepareCalls).toBe(1)
        const texts = child
          .entries()
          .filter((e): e is Extract<typeof e, { kind: 'agent' }> => e.kind === 'agent')
          .map((e) => e.markdown)
        expect(texts).toEqual(['chunk-1 chunk-2'])
      },
      { timeout: 10_000 },
    )
    expect(ignored).toEqual([])

    finishPrompt!()
    await turn
    connection.close()
  })

  it('formats agy inline media budget warnings, error notices, and RPC errors by CLI version (#6533)', async () => {
    const rawError =
      'agent executor error: generating and executing: resolving message[101] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824'
    const rawCompactError =
      'agent executor error: pre-invocation hook: context summarization: resolving message[101] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824'

    // 1. Inline warning on agy 1.5.31 shows the 1.5.32+ upgrade hint on both notice and rejected error.
    {
      const { connection } = connect('1.5.31', async (client, sessionId) => {
        await client.notify(
          methods.client.session.update,
          update(sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `\n\u26a0 ${rawError}\n` },
          }),
        )
      })
      await connection.initialize('1.0.0')
      const { sessionId } = await connection.newSession('/repo')
      const base = threadTarget()
      connection.register(sessionId, base.target)

      const failure = await connection
        .prompt(sessionId, text('follow up'))
        .catch((err: unknown) => err)
      expect(failure).toBeInstanceOf(AgentRequestError)
      const notice = base.entries().find((entry) => entry.kind === 'notice')
      expect(notice).toMatchObject({ kind: 'notice', severity: 'error' })
      expect((failure as AgentRequestError).noticeId).toBe(notice?.id)
      expect((failure as AgentRequestError).message).toContain('(agy 1.5.31)')
      expect((failure as AgentRequestError).message).toContain('1.5.32')
      expect((failure as AgentRequestError).message).toContain('Settings › Harnesses')
      expect((notice as Extract<ThreadEntry, { kind: 'notice' }>).title).toBe(
        (failure as AgentRequestError).message,
      )
      connection.close()
    }

    // 2. Inline warning on agy 1.5.32 shows single-turn media reduction guidance without upgrade hint.
    {
      const { connection } = connect('1.5.32', async (client, sessionId) => {
        await client.notify(
          methods.client.session.update,
          update(sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `\n\u26a0 ${rawError}\n` },
          }),
        )
      })
      await connection.initialize('1.0.0')
      const { sessionId } = await connection.newSession('/repo')
      const base = threadTarget()
      connection.register(sessionId, base.target)

      const failure = await connection
        .prompt(sessionId, text('large turn'))
        .catch((err: unknown) => err)
      expect(failure).toBeInstanceOf(AgentRequestError)
      expect((failure as AgentRequestError).message).toContain('24 MiB')
      expect((failure as AgentRequestError).message).toContain('single turn')
      expect((failure as AgentRequestError).message).not.toContain('agy update')
      connection.close()
    }

    // 3. Error notice update carrying raw mediaresolve text is rewritten in-place.
    {
      const { connection } = connect('1.5.31', async (client, sessionId) => {
        await client.notify(
          methods.client.session.update,
          update(sessionId, {
            sessionUpdate: 'notice',
            severity: 'error',
            title: 'Turn failed',
            description: rawCompactError,
          }),
        )
      })
      await connection.initialize('1.0.0')
      const { sessionId } = await connection.newSession('/repo')
      const base = threadTarget()
      connection.register(sessionId, base.target)

      const failure = await connection
        .prompt(sessionId, text('/compact'))
        .catch((err: unknown) => err)
      expect(failure).toBeInstanceOf(AgentRequestError)
      const notice = base.entries().find((entry) => entry.kind === 'notice') as
        Extract<ThreadEntry, { kind: 'notice' }> | undefined
      expect(notice?.severity).toBe('error')
      expect(notice?.description).toContain('(agy 1.5.31)')
      expect(notice?.description).not.toContain('mediaresolve')
      expect((failure as AgentRequestError).noticeId).toBe(notice?.id)
      expect((failure as AgentRequestError).message).toBe(notice?.description)
      connection.close()
    }

    // 4. JSON-RPC RequestError maps media budget failures according to CLI version.
    for (const [version, expectedFragment, forbiddenFragment] of [
      ['1.5.31', '(agy 1.5.31)', 'single turn'],
      ['1.5.32', 'single turn', 'agy update'],
    ] as const) {
      const { connection } = connect(version, async () => {
        throw new RequestError(-32603, 'Internal error', { details: rawError })
      })
      await connection.initialize('1.0.0')
      const { sessionId } = await connection.newSession('/repo')
      const base = threadTarget()
      connection.register(sessionId, base.target)

      const failure = await connection
        .prompt(sessionId, text('send media'))
        .catch((err: unknown) => err)
      expect(failure).toBeInstanceOf(AgentRequestError)
      expect((failure as AgentRequestError).kind).toBe('agent_error')
      expect((failure as AgentRequestError).message).toContain('24 MiB')
      expect((failure as AgentRequestError).message).toContain(expectedFragment)
      expect((failure as AgentRequestError).message).not.toContain(forbiddenFragment)
      connection.close()
    }
  })

  it('clamps stale thinking effort on Antigravity model switch and refreshes full effort choices (#6452)', async () => {
    let activeModel = 'gemini-4-neon'
    let activeThought = 'xhigh'
    const calls: { configId: string; value: string }[] = []

    const configOptions = () => [
      {
        id: 'model',
        name: 'Model',
        category: 'model' as const,
        type: 'select' as const,
        currentValue: activeModel,
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thinking',
        category: 'thought_level' as const,
        type: 'select' as const,
        currentValue: activeThought,
        options:
          activeModel === 'gemini-4-neon'
            ? [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
                { value: 'xhigh', name: 'XHigh' },
              ]
            : [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
              ],
      },
    ]

    const app = agent()
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        agentInfo: { name: 'antigravity', version: '1.5.32' },
      }))
      .onRequest(methods.agent.session.new, () => ({
        sessionId: 'agy-effort-1',
        configOptions: configOptions(),
      }))
      .onRequest(methods.agent.session.setConfigOption, (ctx) => {
        const { configId, value } = ctx.params as { configId: string; value: string }
        calls.push({ configId, value })
        if (configId === 'model') activeModel = value
        if (configId === 'thought_level') activeThought = value
        // Simulate agy returning Carbon's [low, medium, high] choices with stale currentValue: xhigh.
        return { configOptions: configOptions() }
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      agentId: 'antigravity',
      name: 'Google Antigravity',
      log: () => {},
      traffic: () => {},
      ignored: () => {},
      account: () => {},
    })
    await connection.initialize('1.0.0')
    const opened = await connection.newSession('/repo')
    expect(opened.config.find((o) => o.id === 'thought_level')?.value).toBe('xhigh')

    // Switching Neon (xhigh) -> Carbon clamps xhigh -> high and sends follow-up setConfigOption.
    const carbonCfg = await connection.setConfigOption(opened.sessionId, 'model', 'gemini-4-carbon')
    expect(carbonCfg.find((o) => o.id === 'model')?.value).toBe('gemini-4-carbon')
    expect(carbonCfg.find((o) => o.id === 'thought_level')?.value).toBe('high')
    expect(carbonCfg.find((o) => o.id === 'thought_level')?.choices?.map((c) => c.value)).toEqual([
      'low',
      'medium',
      'high',
    ])
    expect(calls).toEqual([
      { configId: 'model', value: 'gemini-4-carbon' },
      { configId: 'thought_level', value: 'high' },
    ])

    // Switching Carbon (high) -> Neon refreshes the full option list including xhigh.
    const neonCfg = await connection.setConfigOption(opened.sessionId, 'model', 'gemini-4-neon')
    expect(neonCfg.find((o) => o.id === 'model')?.value).toBe('gemini-4-neon')
    expect(neonCfg.find((o) => o.id === 'thought_level')?.value).toBe('high')
    expect(neonCfg.find((o) => o.id === 'thought_level')?.choices?.map((c) => c.value)).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
    ])

    connection.close()
  })

  it('aborts prompt without sending session/prompt or premature session/cancel when cancelled during ensureAgyModelBeforePrompt (#7050)', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      let agentClient: AgentContext | null = null
      let setConfigEntered!: () => void
      let releaseSetConfig!: () => void
      let waitingForSetConfig = new Promise<void>((resolve) => {
        setConfigEntered = resolve
      })
      let setConfigGate = new Promise<void>((resolve) => {
        releaseSetConfig = resolve
      })
      const resetSetConfigGate = (): void => {
        waitingForSetConfig = new Promise<void>((resolve) => {
          setConfigEntered = resolve
        })
        setConfigGate = new Promise<void>((resolve) => {
          releaseSetConfig = resolve
        })
      }

      let failNextSetConfig = false
      let currentModel = 'gemini-4-neon'
      const promptTexts: string[] = []
      let cancelNotifications = 0
      let holdPrompt = false
      let promptEntered: (() => void) | null = null
      let releasePrompt: ((stopReason: 'end_turn' | 'cancelled') => void) | null = null

      const modelConfig = (value: string) => [
        {
          id: 'model',
          name: 'Model',
          category: 'model' as const,
          type: 'select' as const,
          currentValue: value,
          options: [
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
            { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
          ],
        },
      ]

      const app = agent({ name: 'agy-v1-prep-cancel' })
        .onRequest(methods.agent.initialize, () => ({
          protocolVersion: 1,
          agentInfo: { name: 'antigravity', version: '1.5.32' },
          agentCapabilities: { loadSession: true },
        }))
        .onRequest(methods.agent.session.new, (ctx) => {
          agentClient = ctx.client
          return {
            sessionId: 'v1-agy-prep-1',
            configOptions: modelConfig(currentModel),
          }
        })
        .onRequest(methods.agent.session.setConfigOption, async (ctx) => {
          setConfigEntered()
          await setConfigGate
          if (failNextSetConfig) {
            throw new RequestError(-32603, 'Temporary setConfigOption failure')
          }
          currentModel = String(ctx.params.value)
          return { configOptions: modelConfig(currentModel) }
        })
        .onRequest(methods.agent.session.prompt, async (ctx) => {
          const first = ctx.params.prompt[0]
          promptTexts.push(first && first.type === 'text' ? first.text : '')
          if (holdPrompt) {
            promptEntered?.()
            const stopReason = await new Promise<'end_turn' | 'cancelled'>((resolve) => {
              releasePrompt = resolve
            })
            return { stopReason }
          }
          return { stopReason: 'end_turn' as const }
        })
        .onNotification(methods.agent.session.cancel, () => {
          cancelNotifications += 1
          releasePrompt?.('cancelled')
        })

      const connection = AcpConnection.connect(inProcessTransport(app), {
        agentId: 'antigravity',
        name: 'Google Antigravity',
        log: () => {},
        traffic: () => {},
        ignored: () => {},
        account: () => {},
      })
      const base = threadTarget()
      try {
        await connection.initialize('1.0.0')
        const opened = await connection.newSession('/repo')
        base.target.apply({
          patches: [{ op: 'session.update', changes: { config: opened.config } }],
          effects: [],
        })
        connection.register(opened.sessionId, base.target)

        const invalidateModel = async (badValue: string): Promise<void> => {
          currentModel = badValue
          await agentClient!.notify(methods.client.session.update, {
            sessionId: opened.sessionId,
            update: {
              sessionUpdate: 'config_option_update',
              configOptions: modelConfig(badValue),
            },
          })
          await vi.waitFor(() => {
            expect(
              base.target.context().thread.session.config.find((o) => o.id === 'model')?.value,
            ).toBe(badValue)
          })
        }

        // 1. Cancel while pre-prompt fallback setConfigOption is in flight.
        await invalidateModel('')
        const cancelledPrompt = connection.prompt(opened.sessionId, text('do not dispatch'))
        await waitingForSetConfig
        await connection.cancel(opened.sessionId)
        expect(await cancelledPrompt).toEqual({
          stopReason: 'cancelled',
          tokens: null,
          models: [],
        })
        expect(promptTexts).toEqual([])
        expect(cancelNotifications).toBe(0)

        // Letting the in-flight fallback settle afterwards must not dispatch a ghost prompt.
        releaseSetConfig()
        await vi.waitFor(() => {
          expect(
            base.target.context().thread.session.config.find((o) => o.id === 'model')?.value,
          ).toBe('gemini-4-neon')
        })
        expect(promptTexts).toEqual([])
        expect(cancelNotifications).toBe(0)

        // 2. Cancel before a failing fallback settles -> no unhandled rejection, no false poisoning, no ghost prompt.
        resetSetConfigGate()
        failNextSetConfig = true
        await invalidateModel('MODEL_UNSPECIFIED')
        const cancelledBeforeError = connection.prompt(
          opened.sessionId,
          text('cancel before error'),
        )
        await waitingForSetConfig
        await connection.cancel(opened.sessionId)
        expect(await cancelledBeforeError).toEqual({
          stopReason: 'cancelled',
          tokens: null,
          models: [],
        })
        releaseSetConfig()
        await new Promise((r) => setTimeout(r, 20))
        expect(promptTexts).toEqual([])
        expect(cancelNotifications).toBe(0)
        expect(connection.isAgySessionPoisoned(opened.sessionId)).toBe(false)

        // 3. Subsequent prompt started while a previous cancelled fallback is still in flight waits cleanly and runs without ghost turns.
        resetSetConfigGate()
        failNextSetConfig = false
        await invalidateModel('')
        const cancelledBeforeFollowUp = connection.prompt(
          opened.sessionId,
          text('cancelled before immediate follow-up'),
        )
        await waitingForSetConfig
        await connection.cancel(opened.sessionId)
        expect(await cancelledBeforeFollowUp).toEqual({
          stopReason: 'cancelled',
          tokens: null,
          models: [],
        })
        const followUp = connection.prompt(opened.sessionId, text('run normally'))
        await new Promise((r) => setTimeout(r, 10))
        expect(promptTexts).toEqual([])
        releaseSetConfig()
        expect((await followUp).stopReason).toBe('end_turn')
        expect(promptTexts).toEqual(['run normally'])
        expect(cancelNotifications).toBe(0)

        // 4. Cancel AFTER session/prompt has been dispatched still sends normal session/cancel.
        holdPrompt = true
        const entered = new Promise<void>((resolve) => {
          promptEntered = resolve
        })
        const activeTurn = connection.prompt(opened.sessionId, text('cancel active turn'))
        await entered
        await connection.cancel(opened.sessionId)
        expect((await activeTurn).stopReason).toBe('cancelled')
        expect(promptTexts).toEqual(['run normally', 'cancel active turn'])
        expect(cancelNotifications).toBe(1)

        // 5. Connection close while preparing rejects with closed instead of hanging or poisoning.
        holdPrompt = false
        resetSetConfigGate()
        await invalidateModel('')
        const closedWhilePreparing = connection.prompt(opened.sessionId, text('closed during prep'))
        await waitingForSetConfig
        connection.close()
        const closedErr = await closedWhilePreparing.catch((err: unknown) => err)
        expect(closedErr).toBeInstanceOf(AgentRequestError)
        expect((closedErr as AgentRequestError).kind).toBe('closed')
        expect(connection.isAgySessionPoisoned(opened.sessionId)).toBe(false)
        releaseSetConfig()
        await new Promise((r) => setTimeout(r, 20))
      } finally {
        releaseSetConfig()
        connection.close()
      }
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('aborts prompt without sending session/prompt or premature session/cancel when cancelled during agyMetrics.preparePrompt (#7050)', async () => {
    let readerEntered!: () => void
    let releaseReader!: () => void
    const waitingForReader = new Promise<void>((resolve) => {
      readerEntered = resolve
    })
    const readerGate = new Promise<void>((resolve) => {
      releaseReader = resolve
    })

    const promptTexts: string[] = []
    let cancelNotifications = 0
    let holdPrompt = false
    let promptEntered: (() => void) | null = null
    let releasePrompt: ((stopReason: 'end_turn' | 'cancelled') => void) | null = null

    const app = agent({ name: 'agy-v1-metrics-cancel' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentInfo: { name: 'antigravity', version: '1.5.32' },
        agentCapabilities: { loadSession: true },
      }))
      .onRequest(methods.agent.session.load, () => ({
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            category: 'model' as const,
            type: 'select' as const,
            currentValue: 'gemini-4-neon',
            options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
          },
        ],
      }))
      .onRequest(methods.agent.session.prompt, async (ctx) => {
        const first = ctx.params.prompt[0]
        promptTexts.push(first && first.type === 'text' ? first.text : '')
        if (holdPrompt) {
          promptEntered?.()
          const stopReason = await new Promise<'end_turn' | 'cancelled'>((resolve) => {
            releasePrompt = resolve
          })
          return { stopReason }
        }
        return { stopReason: 'end_turn' as const }
      })
      .onNotification(methods.agent.session.cancel, () => {
        cancelNotifications += 1
        releasePrompt?.('cancelled')
      })

    const logs: { level: string; message: string; data?: Record<string, unknown> }[] = []
    const connection = AcpConnection.connect(inProcessTransport(app), {
      agentId: 'antigravity',
      name: 'Google Antigravity',
      agyStepReader: async () => {
        readerEntered()
        await readerGate
        return {
          stepIndex: 3,
          model: 'gemini-4-neon',
          input: 100,
          cacheRead: 0,
          cacheWrite: 0,
          output: 20,
          thinking: 0,
          isCompaction: false,
          createdAt: Date.now(),
        }
      },
      log: (level, message, data) => logs.push({ level, message, data }),
      traffic: () => {},
      ignored: () => {},
      account: () => {},
    })
    try {
      await connection.initialize('1.0.0')
      const sessionId = 'resumed-agy-1'
      const loaded = await connection.loadSession(sessionId, '/repo')
      const base = threadTarget()
      base.target.apply({
        patches: [{ op: 'session.update', changes: { config: loaded.config } }],
        effects: [],
      })
      connection.register(sessionId, base.target)

      // 1. Prompt blocks inside agyMetrics.preparePrompt() awaiting baseline reader; cancel aborts immediately.
      await waitingForReader
      const cancelledTurn = connection.prompt(sessionId, text('ghost turn'))
      await new Promise((r) => setTimeout(r, 10))
      await connection.cancel(sessionId)
      expect(await cancelledTurn).toEqual({
        stopReason: 'cancelled',
        tokens: null,
        models: [],
      })
      expect(promptTexts).toEqual([])
      expect(cancelNotifications).toBe(0)

      // 2. Starting a new turn immediately while baseline reader is still pending must not be polluted by turn 1's cancelled token.
      const nextTurn = connection.prompt(sessionId, text('real follow-up turn'))
      await new Promise((r) => setTimeout(r, 10))
      expect(promptTexts).toEqual([])
      releaseReader()
      expect((await nextTurn).stopReason).toBe('end_turn')
      expect(promptTexts).toEqual(['real follow-up turn'])
      expect(cancelNotifications).toBe(0)

      // 3. Cancelling AFTER sendPrompt has been sent still sends normal session/cancel.
      holdPrompt = true
      const entered = new Promise<void>((resolve) => {
        promptEntered = resolve
      })
      const activeTurn = connection.prompt(sessionId, text('cancel after send'))
      await entered
      await connection.cancel(sessionId)
      expect((await activeTurn).stopReason).toBe('cancelled')
      expect(promptTexts).toEqual(['real follow-up turn', 'cancel after send'])
      expect(cancelNotifications).toBe(1)
      expect(
        logs.some(
          (entry) =>
            entry.message === 'acp cancel timing' &&
            entry.data?.stopReason === 'cancelled' &&
            entry.data?.cancelledWhileWaitingConfig === undefined,
        ),
      ).toBe(true)

      // 4. Connection close while awaiting agyMetrics.preparePrompt rejects with closed instead of hanging.
      let releaseSecondReader!: () => void
      const secondReaderGate = new Promise<void>((resolve) => {
        releaseSecondReader = resolve
      })
      const app2 = agent({ name: 'agy-v1-metrics-close' })
        .onRequest(methods.agent.initialize, () => ({
          protocolVersion: 1,
          agentInfo: { name: 'antigravity', version: '1.5.32' },
          agentCapabilities: { loadSession: true },
        }))
        .onRequest(methods.agent.session.load, () => ({
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              category: 'model' as const,
              type: 'select' as const,
              currentValue: 'gemini-4-neon',
              options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
            },
          ],
        }))
        .onRequest(methods.agent.session.prompt, () => ({ stopReason: 'end_turn' as const }))

      const conn2 = AcpConnection.connect(inProcessTransport(app2), {
        agentId: 'antigravity',
        name: 'Google Antigravity',
        agyStepReader: async () => {
          await secondReaderGate
          return null
        },
        log: () => {},
        traffic: () => {},
        ignored: () => {},
        account: () => {},
      })
      try {
        await conn2.initialize('1.0.0')
        const closeSessionId = 'resumed-agy-close'
        await conn2.loadSession(closeSessionId, '/repo')
        const pendingPrompt = conn2.prompt(closeSessionId, text('closed in preparePrompt'))
        await new Promise((r) => setTimeout(r, 10))
        conn2.close()
        const err = await pendingPrompt.catch((e: unknown) => e)
        expect(err).toBeInstanceOf(AgentRequestError)
        expect((err as AgentRequestError).kind).toBe('closed')
      } finally {
        releaseSecondReader()
        conn2.close()
      }
    } finally {
      releaseReader()
      connection.close()
    }
  })

  it('aborts prompt cleanly when cancelled during waitForPendingConfig and allows immediate follow-up turn (#7050)', async () => {
    let setConfigEntered!: () => void
    let releaseSetConfig!: () => void
    const waitingForSetConfig = new Promise<void>((resolve) => {
      setConfigEntered = resolve
    })
    const setConfigGate = new Promise<void>((resolve) => {
      releaseSetConfig = resolve
    })

    const promptTexts: string[] = []
    let cancelNotifications = 0
    let holdPrompt = false
    let promptEntered: (() => void) | null = null
    let releasePrompt: ((stopReason: 'end_turn' | 'cancelled') => void) | null = null

    const app = agent({ name: 'acp-v1-config-wait-cancel' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: {},
      }))
      .onRequest(methods.agent.session.new, () => ({
        sessionId: 'v1-cfg-wait-1',
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            category: 'model' as const,
            type: 'select' as const,
            currentValue: 'm1',
            options: [
              { value: 'm1', name: 'M1' },
              { value: 'm2', name: 'M2' },
            ],
          },
        ],
      }))
      .onRequest(methods.agent.session.setConfigOption, async (ctx) => {
        setConfigEntered()
        await setConfigGate
        return {
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              category: 'model' as const,
              type: 'select' as const,
              currentValue: String(ctx.params.value),
              options: [
                { value: 'm1', name: 'M1' },
                { value: 'm2', name: 'M2' },
              ],
            },
          ],
        }
      })
      .onRequest(methods.agent.session.prompt, async (ctx) => {
        const first = ctx.params.prompt[0]
        promptTexts.push(first && first.type === 'text' ? first.text : '')
        if (holdPrompt) {
          promptEntered?.()
          const stopReason = await new Promise<'end_turn' | 'cancelled'>((resolve) => {
            releasePrompt = resolve
          })
          return { stopReason }
        }
        return { stopReason: 'end_turn' as const }
      })
      .onNotification(methods.agent.session.cancel, () => {
        cancelNotifications += 1
        releasePrompt?.('cancelled')
      })

    const logs: { level: string; message: string; data?: Record<string, unknown> }[] = []
    const connection = AcpConnection.connect(inProcessTransport(app), {
      agentId: 'goose',
      name: 'Goose',
      log: (level, message, data) => logs.push({ level, message, data }),
      traffic: () => {},
      ignored: () => {},
      account: () => {},
    })
    try {
      await connection.initialize('1.0.0')
      const opened = await connection.newSession('/repo')
      const base = threadTarget()
      connection.register(opened.sessionId, base.target)

      // 1. Block configQueues with an in-flight setConfigOption, start prompt, then cancel it.
      const settingModel = connection.setConfigOption(opened.sessionId, 'model', 'm2')
      await waitingForSetConfig
      const cancelledTurn = connection.prompt(opened.sessionId, text('aborted in config queue'))
      await new Promise((r) => setTimeout(r, 10))
      await connection.cancel(opened.sessionId)
      expect(await cancelledTurn).toEqual({
        stopReason: 'cancelled',
        tokens: null,
        models: [],
      })
      expect(promptTexts).toEqual([])
      expect(cancelNotifications).toBe(0)
      expect(
        logs.some(
          (entry) =>
            entry.message === 'acp cancel timing' &&
            entry.data?.cancelledWhileWaitingConfig === true,
        ),
      ).toBe(true)

      // 2. Start a follow-up turn while setConfigOption is still in flight; releasing config runs only turn 2.
      const nextTurn = connection.prompt(opened.sessionId, text('follow-up after config cancel'))
      await new Promise((r) => setTimeout(r, 10))
      releaseSetConfig()
      await settingModel
      expect((await nextTurn).stopReason).toBe('end_turn')
      expect(promptTexts).toEqual(['follow-up after config cancel'])
      expect(cancelNotifications).toBe(0)

      // 3. Cancelling after sendPrompt dispatches still notifies session/cancel normally.
      holdPrompt = true
      const entered = new Promise<void>((resolve) => {
        promptEntered = resolve
      })
      const activeTurn = connection.prompt(opened.sessionId, text('active cancel'))
      await entered
      await connection.cancel(opened.sessionId)
      expect((await activeTurn).stopReason).toBe('cancelled')
      expect(promptTexts).toEqual(['follow-up after config cancel', 'active cancel'])
      expect(cancelNotifications).toBe(1)
    } finally {
      releaseSetConfig()
      connection.close()
    }
  })

  it('tags agy skills from custom env HOME, .gemini/config/skills, .agent/skills, hidden probes, and cached resumes on ACP v1 (#7865)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-v1-agy-skills-'))
    try {
      const cwd = path.join(root, 'repo')
      const home = path.join(root, 'custom-home')
      const skillFixtures = [
        {
          dir: path.join(cwd, '.agent', 'skills', 'workspace-agent-skill'),
          name: 'workspace-agent-skill',
        },
        {
          dir: path.join(home, '.gemini', 'config', 'skills', 'profile-config-skill'),
          name: 'profile-config-skill',
        },
        {
          dir: path.join(home, '.gemini', 'antigravity-cli', 'builtin', 'skills', 'builtin_helper'),
          name: 'builtin-helper',
        },
      ]
      for (const fixture of skillFixtures) {
        await mkdir(fixture.dir, { recursive: true })
        await writeFile(
          path.join(fixture.dir, 'SKILL.md'),
          `---\nname: ${fixture.name}\ndescription: Desc for ${fixture.name}\n---\nBody`,
        )
      }

      const rawCommands = [
        { name: 'workspace-agent-skill', description: 'workspace skill' },
        { name: 'profile-config-skill', description: 'profile skill' },
        { name: 'builtin-helper', description: 'builtin skill' },
        { name: 'compact', description: 'exclusive slash command' },
      ]

      let nextId = 0
      const fakeAgy = agent({ name: 'agy' })
        .onRequest(methods.agent.initialize, () => ({
          protocolVersion: 1,
          agentInfo: { name: 'Antigravity ACP Server', version: '1.6.1' },
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: { close: {}, resume: {}, fork: {} },
          },
        }))
        .onRequest(methods.agent.session.new, async (ctx) => {
          const sessionId = `agy-s-${++nextId}`
          await ctx.client.notify(methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'available_commands_update',
              availableCommands: rawCommands,
            },
          })
          return { sessionId }
        })
        .onRequest(methods.agent.session.resume, async (ctx) => {
          await ctx.client.notify(methods.client.session.update, {
            sessionId: ctx.params.sessionId,
            update: {
              sessionUpdate: 'available_commands_update',
              availableCommands: rawCommands,
            },
          })
          return {}
        })
        .onRequest(methods.agent.session.fork, async (ctx) => {
          const sessionId = `agy-fork-${++nextId}`
          await ctx.client.notify(methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'available_commands_update',
              availableCommands: rawCommands,
            },
          })
          return { sessionId }
        })
        .onRequest(methods.agent.session.close, () => ({}))

      const connection = AcpConnection.connect(inProcessTransport(fakeAgy), {
        agentId: 'antigravity',
        name: 'Google Antigravity',
        env: { HOME: home },
        log: () => {},
        traffic: () => {},
        ignored: () => {},
        account: () => {},
        agyTailReader: null,
        agyCleaner: async () => {},
      })
      try {
        await connection.initialize('1.0.0')

        // 1. Hidden options probe session scans disk skills using hooks.env.HOME and tags commands.
        const probe = await connection.newSession(cwd, { hidden: 'options' })
        const probeTarget = threadTarget()
        connection.register(probe.sessionId, probeTarget.target)
        await vi.waitFor(() => {
          const kinds = Object.fromEntries(
            probeTarget.target.context().thread.session.commands.map((cmd) => [cmd.name, cmd.kind]),
          )
          expect(kinds).toEqual({
            'workspace-agent-skill': 'skill',
            'profile-config-skill': 'skill',
            'builtin-helper': 'skill',
            compact: undefined,
          })
        })

        // 2. Resuming a pre-registered session hits the warm cache and tags mid-resume commands
        //    immediately on the first update without an untagged flash or redundant updates.
        const resumedId = 'agy-resumed-1'
        const resumedBase = threadTarget()
        const resumedSnapshots: unknown[] = []
        const wrappedResumed: SessionTarget = {
          ...resumedBase.target,
          apply: (output) => {
            for (const patch of output.patches) {
              if (patch.op === 'session.update' && patch.changes.commands) {
                resumedSnapshots.push(patch.changes.commands)
              }
            }
            resumedBase.target.apply(output)
          },
        }
        connection.register(resumedId, wrappedResumed)
        await connection.resumeSession(resumedId, cwd)
        expect(resumedSnapshots).toHaveLength(1)
        expect(
          Object.fromEntries(
            resumedBase.target.context().thread.session.commands.map((cmd) => [cmd.name, cmd.kind]),
          ),
        ).toEqual({
          'workspace-agent-skill': 'skill',
          'profile-config-skill': 'skill',
          'builtin-helper': 'skill',
          compact: undefined,
        })

        // 3. Hidden fork sessions also tag discovered skills.
        const forked = await connection.forkSession(resumedId, cwd, { hidden: 'side' })
        const forkedTarget = threadTarget()
        connection.register(forked.sessionId, forkedTarget.target)
        expect(
          Object.fromEntries(
            forkedTarget.target
              .context()
              .thread.session.commands.map((cmd) => [cmd.name, cmd.kind]),
          ),
        ).toEqual({
          'workspace-agent-skill': 'skill',
          'profile-config-skill': 'skill',
          'builtin-helper': 'skill',
          compact: undefined,
        })
      } finally {
        connection.close()
      }

      // 4. Windows USERPROFILE in hooks.env is also honored for skill discovery.
      const winConnection = AcpConnection.connect(inProcessTransport(fakeAgy), {
        agentId: 'antigravity',
        name: 'Google Antigravity',
        platform: 'win32',
        env: { USERPROFILE: home },
        log: () => {},
        traffic: () => {},
        ignored: () => {},
        account: () => {},
        agyTailReader: null,
      })
      try {
        await winConnection.initialize('1.0.0')
        const opened = await winConnection.newSession(cwd)
        const target = threadTarget()
        winConnection.register(opened.sessionId, target.target)
        await vi.waitFor(() => {
          const kinds = Object.fromEntries(
            target.target.context().thread.session.commands.map((cmd) => [cmd.name, cmd.kind]),
          )
          expect(kinds).toEqual({
            'workspace-agent-skill': 'skill',
            'profile-config-skill': 'skill',
            'builtin-helper': 'skill',
            compact: undefined,
          })
        })
      } finally {
        winConnection.close()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('tags plugin-provided agy skills on the very first available_commands_update without scan race (#7234)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-v1-agy-plugin-skills-'))
    try {
      const cwd = path.join(root, 'bot-workspace')
      const home = path.join(root, 'home')
      await mkdir(cwd, { recursive: true })

      // Installed user plugin under ~/.gemini/config/plugins/<dir>/skills/<skill>/SKILL.md
      const globalPlug = path.join(home, '.gemini', 'config', 'plugins', 'lark-kit')
      await mkdir(path.join(globalPlug, 'skills', 'send-lark'), { recursive: true })
      await writeFile(path.join(globalPlug, 'plugin.json'), JSON.stringify({ name: 'lark' }))
      await writeFile(
        path.join(globalPlug, 'skills', 'send-lark', 'SKILL.md'),
        '---\nname: send-lark\ndescription: Send Lark message\n---\nBody',
      )

      // Workspace plugin under .agents/plugins/<dir>/skills/<skill>/SKILL.md
      const wsPlug = path.join(cwd, '.agents', 'plugins', 'ops-plug')
      await mkdir(path.join(wsPlug, 'skills', 'deploy-check'), { recursive: true })
      await writeFile(path.join(wsPlug, 'plugin.json'), JSON.stringify({ name: 'ops' }))
      await writeFile(
        path.join(wsPlug, 'skills', 'deploy-check', 'SKILL.md'),
        '---\nname: deploy-check\ndescription: Run deploy checks\n---\nBody',
      )

      // Disabled plugin must not be tagged.
      const disabledPlug = path.join(home, '.gemini', 'config', 'plugins', 'off-plug')
      await mkdir(path.join(disabledPlug, 'skills', 'off-s'), { recursive: true })
      await writeFile(
        path.join(disabledPlug, 'plugin.json'),
        JSON.stringify({ name: 'off-plug', disabled: true }),
      )
      await writeFile(
        path.join(disabledPlug, 'skills', 'off-s', 'SKILL.md'),
        '---\nname: disabled-skill\ndescription: Disabled\n---\nBody',
      )

      const rawCommands = [
        { name: 'compact', description: 'Compact context' },
        { name: 'clear', description: 'Clear history' },
        { name: 'send-lark', description: 'Send Lark message' },
        { name: 'ops:deploy-check', description: 'Qualified workspace plugin skill' },
        { name: 'disabled-skill', description: 'Not active' },
      ]

      const fakeAgy = agent({ name: 'agy' })
        .onRequest(methods.agent.initialize, () => ({
          protocolVersion: 1,
          agentInfo: { name: 'Antigravity ACP Server', version: '1.6.1' },
          agentCapabilities: { loadSession: true, sessionCapabilities: { close: {}, resume: {} } },
        }))
        .onRequest(methods.agent.session.new, async (ctx) => {
          const sessionId = 'agy-plugin-s1'
          await ctx.client.notify(methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'available_commands_update',
              availableCommands: rawCommands,
            },
          })
          return { sessionId }
        })
        .onRequest(methods.agent.session.close, () => ({}))

      const connection = AcpConnection.connect(inProcessTransport(fakeAgy), {
        agentId: 'antigravity',
        name: 'Google Antigravity',
        env: { HOME: home },
        log: () => {},
        traffic: () => {},
        ignored: () => {},
        account: () => {},
        agyTailReader: null,
        agyCleaner: async () => {},
      })
      try {
        await connection.initialize('1.0.0')
        const opened = await connection.newSession(cwd)
        const base = threadTarget()
        const snapshots: unknown[] = []
        const wrapped: SessionTarget = {
          ...base.target,
          apply: (output) => {
            for (const patch of output.patches) {
              if (patch.op === 'session.update' && patch.changes.commands) {
                snapshots.push(patch.changes.commands)
              }
            }
            base.target.apply(output)
          },
        }
        // Cold newSession already awaited the disk scan, so register() delivers tagged skills immediately.
        connection.register(opened.sessionId, wrapped)
        expect(snapshots).toHaveLength(1)
        expect(
          Object.fromEntries(
            base.target.context().thread.session.commands.map((cmd) => [cmd.name, cmd.kind]),
          ),
        ).toEqual({
          compact: undefined,
          clear: undefined,
          'send-lark': 'skill',
          'ops:deploy-check': 'skill',
          'disabled-skill': undefined,
        })
      } finally {
        connection.close()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('forces clean session/resume with fresh mcpServers before next turn after an unexpected agy server restart (#11321)', async () => {
    const RESTART_TEXT =
      '[Notice] All your subagents and background tasks have been stopped due to server restart.'
    const kettuServer = {
      type: 'http' as const,
      name: 'kettu',
      url: 'http://127.0.0.1:43123/mcp',
      headers: [{ name: 'Authorization', value: 'Bearer kettu-live-token' }],
    }
    const resumeCalls: Array<{ sessionId: string; mcpServers: unknown }> = []
    const events: string[] = []
    let promptCount = 0

    const fakeAgy = agent({ name: 'agy-restart-v1' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentInfo: { name: 'Antigravity ACP Server', version: '1.6.3' },
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: { http: true },
          sessionCapabilities: { close: {}, resume: {}, load: {} },
        },
      }))
      .onRequest(methods.agent.session.new, () => ({
        sessionId: 'agy-restart-s1',
        configOptions: [
          agyModes('default'),
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: 'gemini-4-neon',
            options: [{ value: 'gemini-4-neon', name: 'Gemini Neon' }],
          },
        ],
      }))
      .onRequest(methods.agent.session.resume, (ctx) => {
        events.push('resume')
        resumeCalls.push({ sessionId: ctx.params.sessionId, mcpServers: ctx.params.mcpServers })
        return {
          configOptions: [
            agyModes('default'),
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: 'gemini-4-neon',
              options: [{ value: 'gemini-4-neon', name: 'Gemini Neon' }],
            },
          ],
        }
      })
      .onRequest(methods.agent.session.prompt, async (ctx) => {
        promptCount++
        events.push(`prompt-${promptCount}`)
        if (promptCount === 1) {
          // Unexpected mid-turn server restart drops dynamically injected kettu MCP.
          await ctx.client.notify(methods.client.session.update, {
            sessionId: ctx.params.sessionId,
            update: {
              sessionUpdate: 'session_message',
              messageId: 'sys-restart-unexpected',
              content: [{ type: 'text', text: RESTART_TEXT }],
            },
          })
        } else if (promptCount === 2) {
          // Spurious restart notice from the freshly re-attached process must be suppressed
          // and must not trigger another re-attach loop before turn 3.
          await ctx.client.notify(methods.client.session.update, {
            sessionId: ctx.params.sessionId,
            update: {
              sessionUpdate: 'notice',
              severity: 'warning',
              title: RESTART_TEXT,
            },
          })
        }
        return { stopReason: 'end_turn' as const }
      })
      .onRequest(methods.agent.session.close, () => ({}))

    const connection = AcpConnection.connect(inProcessTransport(fakeAgy), {
      agentId: 'antigravity',
      name: 'Google Antigravity',
      log: () => {},
      traffic: () => {},
      ignored: () => {},
      account: () => {},
      agyTailReader: null,
      agyCleaner: async () => {},
    })
    try {
      await connection.initialize('1.0.0')
      const opened = await connection.newSession('/repo', { mcpServers: [kettuServer] })
      const base = threadTarget()
      connection.register(opened.sessionId, base.target)

      await connection.prompt(opened.sessionId, text('turn 1'))
      expect(resumeCalls).toHaveLength(0)

      await connection.prompt(opened.sessionId, text('turn 2'))
      expect(resumeCalls).toHaveLength(1)
      expect(resumeCalls[0]).toEqual({
        sessionId: 'agy-restart-s1',
        mcpServers: [
          {
            type: 'http',
            name: 'kettu',
            url: 'http://127.0.0.1:43123/mcp',
            headers: [{ name: 'Authorization', value: 'Bearer kettu-live-token' }],
          },
        ],
      })
      expect(events).toEqual(['prompt-1', 'resume', 'prompt-2'])

      // Turn 3 must NOT re-attach again because turn 2's spurious restart notice was suppressed.
      await connection.prompt(opened.sessionId, text('turn 3'))
      expect(resumeCalls).toHaveLength(1)
      expect(events).toEqual(['prompt-1', 'resume', 'prompt-2', 'prompt-3'])
    } finally {
      connection.close()
    }
  })

  it('falls back to muted session/load with fresh mcpServers during v1 restart re-attach (#11321)', async () => {
    const RESTART_TEXT =
      'All your subagents and background tasks have been stopped due to server restart.'
    const kettuServer = {
      type: 'http' as const,
      name: 'kettu',
      url: 'http://127.0.0.1:43124/mcp',
      headers: [{ name: 'Authorization', value: 'Bearer kettu-fallback-token' }],
    }
    const loadCalls: Array<{ sessionId: string; mcpServers: unknown }> = []
    let promptCount = 0

    const fakeAgy = agent({ name: 'agy-restart-load-v1' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentInfo: { name: 'Antigravity ACP Server', version: '1.6.3' },
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: { http: true },
          sessionCapabilities: { close: {}, resume: {}, load: {} },
        },
      }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: 'agy-load-s1' }))
      .onRequest(methods.agent.session.resume, (ctx) => {
        throw new RequestError(
          -32603,
          `Failed to read session ${ctx.params.sessionId}; retry, or load it with session/load`,
        )
      })
      .onRequest(methods.agent.session.load, async (ctx) => {
        loadCalls.push({ sessionId: ctx.params.sessionId, mcpServers: ctx.params.mcpServers })
        // Emit replayed text during muted load; must not duplicate into the live thread.
        await ctx.client.notify(methods.client.session.update, {
          sessionId: ctx.params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Replayed old reply' },
          },
        })
        return {}
      })
      .onRequest(methods.agent.session.prompt, async (ctx) => {
        promptCount++
        if (promptCount === 1) {
          await ctx.client.notify(methods.client.session.update, {
            sessionId: ctx.params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: `\n⚠ [Notice] ${RESTART_TEXT}\n` },
            },
          })
          return { stopReason: 'end_turn' as const }
        }
        await ctx.client.notify(methods.client.session.update, {
          sessionId: ctx.params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Fresh reply after load' },
          },
        })
        return { stopReason: 'end_turn' as const }
      })
      .onRequest(methods.agent.session.close, () => ({}))

    const connection = AcpConnection.connect(inProcessTransport(fakeAgy), {
      agentId: 'antigravity',
      name: 'Google Antigravity',
      log: () => {},
      traffic: () => {},
      ignored: () => {},
      account: () => {},
      agyTailReader: null,
      agyCleaner: async () => {},
    })
    try {
      await connection.initialize('1.0.0')
      const opened = await connection.newSession('/repo', { mcpServers: [kettuServer] })
      const base = threadTarget()
      connection.register(opened.sessionId, base.target)

      await expect(connection.prompt(opened.sessionId, text('turn 1'))).rejects.toThrow(
        RESTART_TEXT,
      )
      await connection.prompt(opened.sessionId, text('turn 2'))

      expect(loadCalls).toHaveLength(1)
      expect(loadCalls[0]).toEqual({
        sessionId: 'agy-load-s1',
        mcpServers: [
          {
            type: 'http',
            name: 'kettu',
            url: 'http://127.0.0.1:43124/mcp',
            headers: [{ name: 'Authorization', value: 'Bearer kettu-fallback-token' }],
          },
        ],
      })
      expect(
        base
          .entries()
          .filter((e): e is Extract<ThreadEntry, { kind: 'agent' }> => e.kind === 'agent')
          .map((e) => e.markdown),
      ).toEqual(['Fresh reply after load'])
    } finally {
      connection.close()
    }
  })
})
