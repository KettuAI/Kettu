// End-to-end host tests for context-window overflow (>= 100% usage or provider overflow errors)
// with queued messages across Antigravity (agy) and generic ACP harnesses.

import {
  agent,
  methods,
  RequestError,
  type AgentContext,
  type SessionUpdate,
} from '@agentclientprotocol/sdk/unstable'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentId, ThreadEntry } from '@shared/thread'
import { inProcessTransport } from '../acp/connection'
import type { ExitInfo } from '../agent-process'
import type { AgentLauncher } from '../agents'
import { startTestHost, type TestHost } from '../testing/harness'

vi.setConfig({ testTimeout: 30_000 })

const WINDOW_SIZE = 1_048_576
const OVERFLOW_USED = 1_062_312
const USAGE = { inputTokens: 10, outputTokens: 2, totalTokens: 12 }

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

interface ScriptedPrompt {
  text: string
  client: AgentContext
  sessionId: string
  resolve: (reason: 'end_turn' | 'max_tokens' | 'cancelled') => void
  reject: (error: Error) => void
}

function makeLauncher(app: ReturnType<typeof agent>): AgentLauncher {
  return {
    launch: () => {
      const transport = inProcessTransport(app)
      let resolveExit!: (info: ExitInfo) => void
      const exited = new Promise<ExitInfo>((resolve) => (resolveExit = resolve))
      let done = false
      const finish = (info: ExitInfo) => {
        if (done) return
        done = true
        transport.close()
        resolveExit(info)
      }
      return {
        pid: null,
        startedAt: Date.now(),
        transport,
        exited,
        get hasExited() {
          return done
        },
        stop: async () => {
          finish({ code: 0, signal: null })
          return exited
        },
        kill: async () => finish({ code: null, signal: 'SIGKILL' }),
      }
    },
  }
}

function createScriptedAgy(options?: { onPrompt?: (text: string, index: number) => Error | null }) {
  const prompts: ScriptedPrompt[] = []
  let active: ScriptedPrompt | null = null
  let cancelled = 0

  const notify = (sessionId: string, client: AgentContext, value: object) =>
    client.notify(methods.client.session.update, {
      sessionId,
      update: value as SessionUpdate,
    })

  const app = agent({ name: 'agy-overflow-test' })
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
      agentInfo: { name: 'Antigravity ACP Server', version: '1.5.18' },
      authMethods: [],
    }))
    .onRequest(methods.agent.session.new, () => ({ sessionId: 'agy-ovf-1' }))
    .onRequest(methods.agent.session.close, () => ({}))
    .onRequest(methods.agent.session.prompt, async (ctx) => {
      const text = ctx.params.prompt
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join('\n')
      const immediateError = options?.onPrompt?.(text, prompts.length)
      if (immediateError) throw immediateError
      active?.resolve('end_turn')
      const stopReason = await new Promise<'end_turn' | 'max_tokens' | 'cancelled'>(
        (resolve, reject) => {
          const entry: ScriptedPrompt = {
            text,
            client: ctx.client,
            sessionId: ctx.params.sessionId,
            resolve,
            reject,
          }
          active = entry
          prompts.push(entry)
        },
      )
      return { stopReason, usage: USAGE }
    })
    .onNotification(methods.agent.session.cancel, () => {
      cancelled++
      active?.resolve('cancelled')
      active = null
    })

  return {
    launcher: makeLauncher(app),
    prompts,
    get cancelled() {
      return cancelled
    },
    async sendText(text: string) {
      const cur = active!
      await notify(cur.sessionId, cur.client, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text },
      })
    },
    async sendTool(toolCallId: string, name: string, status: 'in_progress' | 'completed') {
      const cur = active!
      await notify(cur.sessionId, cur.client, {
        sessionUpdate: status === 'in_progress' ? 'tool_call' : 'tool_call_update',
        toolCallId,
        name,
        kind: 'other',
        title: `Run ${name}`,
        rawInput: { DurationSeconds: 60, Prompt: 'Wait' },
        status,
      })
    },
    async sendUsage(used: number, size = WINDOW_SIZE) {
      const cur = active!
      await notify(cur.sessionId, cur.client, {
        sessionUpdate: 'usage_update',
        used,
        size,
      })
    },
    finish(reason: 'end_turn' | 'max_tokens' | 'cancelled' = 'end_turn') {
      const cur = active
      active = null
      cur?.resolve(reason)
    },
    fail(error: Error) {
      const cur = active
      active = null
      cur?.reject(error)
    },
  }
}

function createScriptedAcpAgent(options: {
  name: string
  advertisesCompact: boolean
  handler: (
    text: string,
    index: number,
    client: AgentContext,
    sessionId: string,
  ) => Promise<'end_turn' | 'max_tokens' | 'cancelled'>
}) {
  const prompts: string[] = []
  const app = agent({ name: options.name })
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentCapabilities: { loadSession: true },
      agentInfo: { name: options.name, version: '1.0.0' },
      authMethods: [],
    }))
    .onRequest(methods.agent.session.new, async (ctx) => {
      const sessionId = `${options.name}-s-1`
      if (options.advertisesCompact) {
        queueMicrotask(() => {
          void ctx.client.notify(methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'available_commands_update',
              availableCommands: [{ name: 'compact', description: 'Compact conversation context' }],
            } as unknown as SessionUpdate,
          })
        })
      }
      return { sessionId }
    })
    .onRequest(methods.agent.session.close, () => ({}))
    .onRequest(methods.agent.session.prompt, async (ctx) => {
      const text = ctx.params.prompt
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join('\n')
      const index = prompts.length
      prompts.push(text)
      const stopReason = await options.handler(text, index, ctx.client, ctx.params.sessionId)
      return { stopReason, usage: USAGE }
    })

  return { launcher: makeLauncher(app), prompts }
}

async function openSession(agentId: AgentId, launcher: AgentLauncher) {
  const host = await startTestHost({
    fakeAs: [agentId],
    launcher,
  })
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId,
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')
  return { host, window, id }
}

const notices = (entries: ThreadEntry[]) =>
  entries.filter(
    (entry): entry is Extract<ThreadEntry, { kind: 'notice' }> => entry.kind === 'notice',
  )

const users = (entries: ThreadEntry[]) =>
  entries.filter((entry): entry is Extract<ThreadEntry, { kind: 'user' }> => entry.kind === 'user')

describe('context-window overflow recovery and queue handling', () => {
  it('auto-compacts once on Antigravity when context exceeds 100% and drains a queued message cleanly', async () => {
    const agy = createScriptedAgy()
    const { window, id } = await openSession('antigravity', agy.launcher)

    // Turn 1 starts streaming and pushes reported usage past 100%.
    await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'Analyze the entire repository' }],
    })
    await vi.waitFor(() => expect(agy.prompts).toHaveLength(1))
    await agy.sendText('Working through all modules...')
    await agy.sendUsage(OVERFLOW_USED, WINDOW_SIZE)

    // User queues a follow-up message while Turn 1 is actively running.
    const queued = await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'Now summarize the top 3 issues' }],
    })
    expect(queued.itemId).not.toBeNull()
    await window.until(() => window.thread(id).session.queue.length === 1)

    // Turn 1 finishes at >100% context -> host runs /compact before draining the queued follow-up.
    agy.finish('end_turn')
    await vi.waitFor(() => expect(agy.prompts).toHaveLength(2))
    expect(agy.prompts[1]!.text).toBe('/compact')
    expect(window.thread(id).session.queue).toHaveLength(1)

    // /compact completes -> compaction divider appears and queued follow-up drains automatically.
    await agy.sendUsage(42_000, WINDOW_SIZE)
    agy.finish('end_turn')

    await vi.waitFor(() => expect(agy.prompts).toHaveLength(3))
    expect(agy.prompts[2]!.text).toContain('Now summarize the top 3 issues')
    await window.until(() => window.thread(id).session.queue.length === 0)
    expect(window.entries(id).filter((entry) => entry.kind === 'compaction')).toHaveLength(1)

    await agy.sendText('Here are the top 3 issues.')
    await agy.sendUsage(55_000, WINDOW_SIZE)
    agy.finish('end_turn')
    await window.untilStatus(id, 'ready')

    expect(window.thread(id).session.queuePaused).toBe(false)
    expect(notices(window.entries(id))).toEqual([])
  })

  it('steers /compact before a queued follow-up when Antigravity is waiting on background work at >= 100% context', async () => {
    const agy = createScriptedAgy()
    const { window, id } = await openSession('antigravity', agy.launcher)

    await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'Start background monitor' }],
    })
    await vi.waitFor(() => expect(agy.prompts).toHaveLength(1))

    await agy.sendTool('call-sched', 'schedule', 'in_progress')
    await agy.sendTool('call-sched', 'schedule', 'completed')
    await agy.sendUsage(800_000, WINDOW_SIZE)
    await agy.sendText('Monitor started.')
    await agy.sendUsage(OVERFLOW_USED, WINDOW_SIZE)
    await window.until(() => window.thread(id).session.waitingBackground === true)

    // Follow-up sent via default queue while waitingBackground at >100% -> stays queued while
    // Kettu steers /compact into the open prompt chain first.
    const followUp = await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'Check current status' }],
    })
    expect(followUp.itemId).not.toBeNull()
    await vi.waitFor(() => expect(agy.prompts).toHaveLength(2))
    expect(agy.prompts[1]!.text).toBe('/compact')
    expect(window.thread(id).session.queue).toHaveLength(1)

    // /compact settles back into waitingBackground -> emits compaction divider & delivers follow-up.
    await agy.sendUsage(31_366, WINDOW_SIZE)
    await vi.waitFor(() => expect(agy.prompts).toHaveLength(3))
    expect(agy.prompts[2]!.text).toContain('Check current status')
    await window.until(() => window.thread(id).session.queue.length === 0)
    expect(window.entries(id).filter((entry) => entry.kind === 'compaction')).toHaveLength(1)

    await agy.sendText('Monitor is healthy.')
    await agy.sendUsage(35_000, WINDOW_SIZE)
    agy.finish('end_turn')
    await window.untilStatus(id, 'ready')
    expect(window.thread(id).session.waitingBackground).toBe(false)
  })

  it('unblocks a waitingBackground Antigravity session cleanly if steering and auto-compact both fail with context overflow', async () => {
    const overflowError = () =>
      new RequestError(
        -32603,
        'INVALID_ARGUMENT: The input token count (1062312) exceeds the maximum number of tokens allowed (1048576).',
      )
    let rejectedFollowUps = 0
    let rejectedCompacts = 0
    const agy = createScriptedAgy({
      onPrompt: (text, index) => {
        if (index === 0) return null
        if (text === '/compact') {
          rejectedCompacts++
          return overflowError()
        }
        rejectedFollowUps++
        return overflowError()
      },
    })
    const { window, id } = await openSession('antigravity', agy.launcher)

    await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'Run task' }],
    })
    await vi.waitFor(() => expect(agy.prompts).toHaveLength(1))

    // Usage is reported below 100% locally, so tryAutoSteer attempts steering the follow-up first,
    // then encounters the provider's overflow rejection, tries /compact once, and settles cleanly.
    await agy.sendText('Waiting on background work.')
    await agy.sendUsage(900_000, WINDOW_SIZE)
    await window.until(() => window.thread(id).session.waitingBackground === true)

    const queued = await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'Continue with the next step' }],
    })
    expect(queued.itemId).not.toBeNull()

    // Session must never stay wedged in `running` / `waitingBackground`: it cancels the held
    // prompt, settles to `ready`, preserves the queued message paused, and surfaces a clear notice.
    await window.untilStatus(id, 'ready')
    await vi.waitFor(() => expect(agy.cancelled).toBeGreaterThanOrEqual(1))
    await window.until(
      () =>
        window.thread(id).session.queuePaused === true &&
        notices(window.entries(id)).some((entry) => entry.severity === 'error'),
    )
    expect(rejectedFollowUps).toBe(1)
    expect(rejectedCompacts).toBe(1)
    expect(window.thread(id).session.waitingBackground).toBe(false)
    expect(window.thread(id).session.queue).toHaveLength(1)
    expect(window.thread(id).session.queue[0]!.content).toEqual([
      { type: 'text', text: 'Continue with the next step' },
    ])
    expect(window.thread(id).session.queuePaused).toBe(true)
    const errorNotices = notices(window.entries(id)).filter((entry) => entry.severity === 'error')
    expect(errorNotices).toHaveLength(1)
    expect(errorNotices[0]!.title).toBe('Context window is full')
    expect(errorNotices[0]!.description).toContain('automatic compaction did not free enough room')
    // Must not expose a Retry button for the already-completed prior turn.
    expect(errorNotices[0]!.cause).toBeUndefined()
  })

  it('pauses queued messages cleanly with an actionable notice when the agent does not support /compact', async () => {
    let releaseFirst!: () => void
    const firstTurnDone = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const acp = createScriptedAcpAgent({
      name: 'NoCompact Agent',
      advertisesCompact: false,
      handler: async (_text, index, client, sessionId) => {
        if (index === 0) {
          await client.notify(methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Finished initial pass.' },
            } as SessionUpdate,
          })
          await client.notify(methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'usage_update',
              used: 210_000,
              size: 200_000,
            } as SessionUpdate,
          })
          await firstTurnDone
        }
        return 'end_turn'
      },
    })
    const { window, id } = await openSession('opencode', acp.launcher)

    await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'First prompt' }],
    })
    await vi.waitFor(() => expect(acp.prompts).toHaveLength(1))

    // Queue a second prompt while the first turn is still running.
    const queued = await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'Second prompt that must not loop' }],
    })
    expect(queued.itemId).not.toBeNull()

    releaseFirst()
    await window.untilStatus(id, 'ready')
    await window.until(
      () =>
        window.thread(id).session.queuePaused === true &&
        notices(window.entries(id)).some((entry) => entry.severity === 'error'),
    )

    // Second prompt was never sent into the full context window; it is preserved paused.
    expect(acp.prompts).toHaveLength(1)
    expect(window.thread(id).session.queue).toHaveLength(1)
    expect(window.thread(id).session.queuePaused).toBe(true)
    const errorNotices = notices(window.entries(id)).filter((entry) => entry.severity === 'error')
    expect(errorNotices).toHaveLength(1)
    expect(errorNotices[0]!.title).toBe('Context window is full')
    expect(errorNotices[0]!.description).toContain('cannot compact it automatically')
  })

  it('auto-compacts once and replays a zero-output prompt after a provider context-overflow error without duplicating user entries', async () => {
    let followUpAttempts = 0
    const acp = createScriptedAcpAgent({
      name: 'Compactable Agent',
      advertisesCompact: true,
      handler: async (text, _index, client, sessionId) => {
        if (text === '/compact') {
          await client.notify(methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'usage_update',
              used: 25_000,
              size: 200_000,
            } as SessionUpdate,
          })
          return 'end_turn'
        }
        if (text.includes('Build the feature')) {
          followUpAttempts++
          if (followUpAttempts === 1) {
            throw new RequestError(-32603, 'Prompt is too long', {
              codexErrorInfo: 'contextWindowExceeded',
            })
          }
          await client.notify(methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Feature built after compaction.' },
            } as SessionUpdate,
          })
          await client.notify(methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'usage_update',
              used: 45_000,
              size: 200_000,
            } as SessionUpdate,
          })
          return 'end_turn'
        }
        await client.notify(methods.client.session.update, {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Initial reply.' },
          } as SessionUpdate,
        })
        return 'end_turn'
      },
    })
    const { window, id } = await openSession('opencode', acp.launcher)
    await window.until(() =>
      window.thread(id).session.commands.some((command) => command.name === 'compact'),
    )

    await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'Warm up session' }],
    })
    await window.untilStatus(id, 'ready')

    // Turn 2 fails with contextWindowExceeded -> auto-compacts once -> replays Turn 2 cleanly.
    await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'Build the feature' }],
    })
    await vi.waitFor(() => expect(acp.prompts).toHaveLength(4))
    await window.untilStatus(id, 'ready')

    expect(acp.prompts[1]).toContain('Build the feature')
    expect(acp.prompts[2]).toBe('/compact')
    expect(acp.prompts[3]).toContain('Build the feature')
    // User entry must NOT be duplicated on replay.
    expect(users(window.entries(id))).toHaveLength(2)
    expect(window.thread(id).session.error).toBeNull()
    expect(notices(window.entries(id))).toEqual([])
  })

  it('stops after one auto-compact attempt when compaction still leaves context >= 100% or fails on max_tokens', async () => {
    let releaseFirst!: () => void
    const firstTurnDone = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const acp = createScriptedAcpAgent({
      name: 'Stubborn Overflow Agent',
      advertisesCompact: true,
      handler: async (text, index, client, sessionId) => {
        if (index === 0) {
          await client.notify(methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Truncated output...' },
            } as SessionUpdate,
          })
          await client.notify(methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'usage_update',
              used: 205_000,
              size: 200_000,
            } as SessionUpdate,
          })
          await firstTurnDone
          return 'max_tokens'
        }
        if (text === '/compact') {
          // Compaction finishes but context stays >= 100%.
          await client.notify(methods.client.session.update, {
            sessionId,
            update: {
              sessionUpdate: 'usage_update',
              used: 201_000,
              size: 200_000,
            } as SessionUpdate,
          })
          return 'end_turn'
        }
        return 'end_turn'
      },
    })
    const { window, id } = await openSession('opencode', acp.launcher)
    await window.until(() =>
      window.thread(id).session.commands.some((command) => command.name === 'compact'),
    )

    await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'Generate massive report' }],
    })
    await vi.waitFor(() => expect(acp.prompts).toHaveLength(1))

    const queued = await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'Queued follow-up' }],
    })
    expect(queued.itemId).not.toBeNull()

    releaseFirst()
    await vi.waitFor(() => expect(acp.prompts).toHaveLength(2))
    await window.untilStatus(id, 'ready')

    // Tried /compact exactly once, detected it did not free room, paused queue, and surfaced notice.
    expect(acp.prompts[1]).toBe('/compact')
    expect(acp.prompts).toHaveLength(2)
    expect(window.thread(id).session.queue).toHaveLength(1)
    expect(window.thread(id).session.queuePaused).toBe(true)
    const errorNotices = notices(window.entries(id)).filter((entry) => entry.severity === 'error')
    expect(errorNotices).toHaveLength(1)
    expect(errorNotices[0]!.title).toBe('Context window is full')
    expect(errorNotices[0]!.description).toContain('automatic compaction did not free enough room')
  })
})
