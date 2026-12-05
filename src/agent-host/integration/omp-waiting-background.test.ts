// End-to-end host tests for OMP (`omp acp`) sessions that keep `session/prompt` open while
// waiting for background async jobs (`bash` / `eval` / `task`) to complete and deliver
// `async-result`:
// 1. After the main reply finishes and OMP emits end-of-turn updates while async jobs remain
//    running, Kettu settles into `waiting_background`, stops the streaming cursor, records
//    `turn_end`, and surfaces the running background jobs in `session.background` and
//    `summary.stillRunning`.
// 2. Background progress frames keep `waitingBackground` intact; job completion + wakeup reply
//    exits `waitingBackground` cleanly into a fresh streaming reply and settles to `ready`.
// 3. Silent turn completion, multi-job waits, steering (`promptRequired` and `injected`),
//    permission cards, and normal turns without background jobs all behave cleanly.

import {
  agent,
  methods,
  type AgentContext,
  type SessionUpdate,
} from '@agentclientprotocol/sdk/unstable'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ThreadEntry } from '@shared/thread'
import { inProcessTransport } from '../acp/connection'
import type { ExitInfo } from '../agent-process'
import type { AgentLauncher } from '../agents'
import { startTestHost, type TestHost } from '../testing/harness'

vi.setConfig({ testTimeout: 30_000 })

const USAGE = { inputTokens: 10, outputTokens: 2, totalTokens: 12 }

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

interface ScriptedPrompt {
  text: string
  client: AgentContext
  sessionId: string
  resolve: (reason: 'end_turn' | 'cancelled') => void
}

/** In-process scripted `omp acp` server with controllable background waits and `_session/steering`. */
function createScriptedOmp(options: { steerOutcome?: 'promptRequired' | 'injected' } = {}) {
  const prompts: ScriptedPrompt[] = []
  const steers: string[] = []
  let active: ScriptedPrompt | null = null
  let steerOutcome: 'promptRequired' | 'injected' = options.steerOutcome ?? 'promptRequired'
  let used = 2_000
  let msgSeq = 0

  const notify = (sessionId: string, client: AgentContext, value: object) =>
    client.notify(methods.client.session.update, {
      sessionId,
      update: value as SessionUpdate,
    })

  const app = agent({ name: 'omp-bg-test' })
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
      agentInfo: { name: 'omp', title: 'OMP', version: '19.4.0' },
      authMethods: [],
      _meta: { steering: { supported: true } },
    }))
    .onRequest(methods.agent.session.new, () => ({ sessionId: 'omp-s-1' }))
    .onRequest(methods.agent.session.close, () => ({}))
    .onRequest(methods.agent.session.prompt, async (ctx) => {
      const text = ctx.params.prompt
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join('\n')
      const stopReason = await new Promise<'end_turn' | 'cancelled'>((resolve) => {
        const entry: ScriptedPrompt = {
          text,
          client: ctx.client,
          sessionId: ctx.params.sessionId,
          resolve,
        }
        active = entry
        prompts.push(entry)
      })
      return { stopReason, usage: USAGE }
    })
    .onRequest(
      '_session/steering',
      (params: unknown) =>
        params as { sessionId?: string; prompt?: Array<{ type?: string; text?: string }> },
      (ctx) => {
        const text = (ctx.params.prompt ?? [])
          .map((block) => (block.type === 'text' ? (block.text ?? '') : ''))
          .join('\n')
        steers.push(text)
        return { outcome: steerOutcome, queue: 'steering' }
      },
    )
    .onNotification(methods.agent.session.cancel, () => {
      active?.resolve('cancelled')
      active = null
    })

  const launcher: AgentLauncher = {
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

  return {
    launcher,
    prompts,
    steers,
    setSteerOutcome(outcome: 'promptRequired' | 'injected') {
      steerOutcome = outcome
    },
    async sendText(text: string, messageId = `omp-msg-${++msgSeq}`) {
      const cur = active!
      await notify(cur.sessionId, cur.client, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text },
        messageId,
      })
    },
    async sendToolStart(
      toolCallId: string,
      name: string,
      title: string,
      rawInput: Record<string, unknown>,
      extra: { kind?: string; intent?: string } = {},
    ) {
      const cur = active!
      await notify(cur.sessionId, cur.client, {
        sessionUpdate: 'tool_call',
        toolCallId,
        name,
        title,
        kind: extra.kind ?? (name === 'bash' || name === 'eval' ? 'execute' : 'other'),
        status: 'pending',
        rawInput,
        ...(extra.intent ? { _meta: { intent: extra.intent } } : {}),
      })
    },
    async sendAsyncUpdate(
      toolCallId: string,
      status: 'in_progress' | 'completed' | 'failed',
      asyncState: 'running' | 'completed' | 'failed' | 'cancelled',
      opts: { jobId?: string; type?: string; text?: string } = {},
    ) {
      const cur = active!
      const text = opts.text ?? `Job ${opts.jobId ?? 'bg_1'}: ${asyncState}`
      await notify(cur.sessionId, cur.client, {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status,
        content: [{ type: 'content', content: { type: 'text', text } }],
        rawOutput: {
          content: [{ type: 'text', text }],
          details: {
            async: {
              state: asyncState,
              jobId: opts.jobId ?? 'bg_1',
              type: opts.type ?? 'bash',
            },
          },
        },
      })
    },
    async sendToolEnd(toolCallId: string, status: 'completed' | 'failed' = 'completed') {
      const cur = active!
      await notify(cur.sessionId, cur.client, {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status,
      })
    },
    async sendEndOfTurnUpdates(opts: { omitUsage?: boolean; title?: string } = {}) {
      const cur = active!
      if (!opts.omitUsage) {
        await notify(cur.sessionId, cur.client, {
          sessionUpdate: 'usage_update',
          used: (used += 500),
          size: 200_000,
        })
      }
      await notify(cur.sessionId, cur.client, {
        sessionUpdate: 'session_info_update',
        title: opts.title ?? 'OMP session',
        updatedAt: new Date().toISOString(),
      })
    },
    async requestPermission(toolCallId: string) {
      const cur = active!
      await notify(cur.sessionId, cur.client, {
        sessionUpdate: 'tool_call',
        toolCallId,
        name: 'bash',
        kind: 'execute',
        title: '$ rm -rf /tmp/demo',
        rawInput: { command: 'rm -rf /tmp/demo' },
        status: 'pending',
      })
      return await cur.client.request(methods.client.session.requestPermission, {
        sessionId: cur.sessionId,
        toolCall: {
          toolCallId,
          name: 'bash',
          kind: 'execute',
          title: '$ rm -rf /tmp/demo',
          rawInput: { command: 'rm -rf /tmp/demo' },
          status: 'pending',
        } as never,
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      })
    },
    finish(reason: 'end_turn' | 'cancelled' = 'end_turn') {
      active?.resolve(reason)
      active = null
    },
  }
}

async function openOmpSession(options: { steerOutcome?: 'promptRequired' | 'injected' } = {}) {
  const omp = createScriptedOmp(options)
  const host = await startTestHost({
    fakeAs: ['omp'],
    launcher: omp.launcher,
  })
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'omp',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')
  return { omp, host, window, id }
}

const agentReplies = (entries: ThreadEntry[]) =>
  entries.filter(
    (entry): entry is Extract<ThreadEntry, { kind: 'agent' }> => entry.kind === 'agent',
  )

describe('OMP (`omp acp`) waiting on background async tasks', () => {
  it('transitions into waitingBackground after reply finishes, ignores background progress, and wakes cleanly on async-result', async () => {
    const { omp, window, id } = await openOmpSession()

    await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'Run a long build in the background.' }],
    })
    await vi.waitFor(() => expect(omp.prompts).toHaveLength(1))

    // Step 1: OMP starts an async bash command and returns tool_execution_end with details.async.state = running.
    await omp.sendToolStart(
      'tc-bash-1',
      'bash',
      '$ sleep 60 && echo DONE',
      { command: 'sleep 60 && echo DONE', async: true },
      { intent: 'Run background build' },
    )
    await omp.sendAsyncUpdate('tc-bash-1', 'completed', 'running', {
      jobId: 'bg_1',
      type: 'bash',
      text: 'Running in background as job bg_1',
    })

    // Step 2: Model finishes its main reply while OMP keeps session/prompt open waiting on bg_1.
    await omp.sendText('I started the build in the background.')
    await window.until(() => agentReplies(window.entries(id)).some((entry) => entry.streaming))
    expect(window.summary(id)?.phase).toBe('writing')

    await omp.sendEndOfTurnUpdates()

    // Enters waitingBackground: stops streaming cursor, closes reply with turn_end, surfaces background task.
    await window.until(() => window.thread(id).session.waitingBackground === true)
    expect(agentReplies(window.entries(id))).toEqual([
      expect.objectContaining({
        markdown: 'I started the build in the background.',
        streaming: false,
      }),
    ])
    expect(window.summary(id)).toMatchObject({
      status: 'running',
      phase: 'waiting_background',
      turnStartedAt: null,
      activity: null,
      stillRunning: { commands: 1, subagents: 0, reportsBack: true },
    })
    expect(window.thread(id).session.background).toMatchObject([
      {
        id: 'tc-bash-1',
        kind: 'shell',
        title: 'Run background build',
        command: 'sleep 60 && echo DONE',
        status: 'running',
        entryId: 't:tc-bash-1',
      },
    ])
    expect(window.entries(id).filter((entry) => entry.kind === 'turn_end')).toHaveLength(1)

    // Streaming progress from the background job keeps the session in waitingBackground.
    await omp.sendAsyncUpdate('tc-bash-1', 'in_progress', 'running', {
      jobId: 'bg_1',
      type: 'bash',
      text: 'Still building (50%)...',
    })
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(window.thread(id).session.waitingBackground).toBe(true)
    expect(window.summary(id)?.phase).toBe('waiting_background')

    // Background job completes and OMP delivers async-result to wake the model up.
    await omp.sendAsyncUpdate('tc-bash-1', 'completed', 'completed', {
      jobId: 'bg_1',
      type: 'bash',
      text: 'DONE',
    })
    await window.until(() => window.thread(id).session.background?.[0]?.status === 'completed')

    await omp.sendText('The background build succeeded with DONE.')
    await window.until(() => window.thread(id).session.waitingBackground === false)
    await window.until(() => agentReplies(window.entries(id)).length === 2)
    expect(agentReplies(window.entries(id)).map((e) => [e.markdown, e.streaming])).toEqual([
      ['I started the build in the background.', false],
      ['The background build succeeded with DONE.', true],
    ])
    expect(window.summary(id)?.phase).toBe('writing')

    // Wakeup reply finishes with no remaining background jobs -> resolves cleanly to ready.
    await omp.sendEndOfTurnUpdates()
    omp.finish('end_turn')
    await window.untilStatus(id, 'ready')
    expect(window.thread(id).session.waitingBackground).toBe(false)
    expect(window.summary(id)?.stillRunning).toBeNull()
    expect(window.thread(id).session.background).toEqual([])
    expect(window.entries(id).filter((entry) => entry.kind === 'turn_end')).toHaveLength(2)
    expect(agentReplies(window.entries(id)).every((entry) => !entry.streaming)).toBe(true)
  })

  it('settles silently without duplicate turn_end when prompt finishes after waiting with no wakeup text', async () => {
    const { omp, window, id } = await openOmpSession()

    await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'Run async eval.' }],
    })
    await vi.waitFor(() => expect(omp.prompts).toHaveLength(1))

    await omp.sendToolStart('tc-eval', 'eval', '[python] Run script', {})
    await omp.sendAsyncUpdate('tc-eval', 'completed', 'running', {
      jobId: 'bg_eval',
      type: 'eval',
    })
    await omp.sendText('Eval is running in the background.')
    await omp.sendEndOfTurnUpdates({ omitUsage: true })

    await window.until(() => window.thread(id).session.waitingBackground === true)
    expect(window.entries(id).filter((entry) => entry.kind === 'turn_end')).toHaveLength(1)

    // Job finishes and prompt resolves without emitting another assistant reply.
    await omp.sendAsyncUpdate('tc-eval', 'completed', 'completed', {
      jobId: 'bg_eval',
      type: 'eval',
    })
    omp.finish('end_turn')
    await window.untilStatus(id, 'ready')

    expect(window.thread(id).session.waitingBackground).toBe(false)
    expect(window.summary(id)?.stillRunning).toBeNull()
    expect(window.thread(id).session.background).toEqual([])
    expect(window.entries(id).filter((entry) => entry.kind === 'turn_end')).toHaveLength(1)
  })

  it('queues follow-ups cleanly when OMP refuses steering during background wait, and steers directly when OMP admits it', async () => {
    // Case A: OMP 19.4.0 returns promptRequired during background wait -> follow-up queues cleanly and runs after prompt ends.
    const first = await openOmpSession({ steerOutcome: 'promptRequired' })
    await first.window.request('sessions.queue', {
      sessionId: first.id,
      content: [{ type: 'text', text: 'Start task' }],
    })
    await vi.waitFor(() => expect(first.omp.prompts).toHaveLength(1))
    await first.omp.sendToolStart('tc-1', 'task', 'Explore repo', {}, { kind: 'other' })
    await first.omp.sendAsyncUpdate('tc-1', 'completed', 'running', {
      jobId: 'bg_task',
      type: 'task',
    })
    await first.omp.sendText('Explore task started.')
    await first.omp.sendEndOfTurnUpdates()
    await first.window.until(() => first.window.thread(first.id).session.waitingBackground === true)

    const queued = await first.window.request('sessions.queue', {
      sessionId: first.id,
      content: [{ type: 'text', text: 'Next question after task' }],
    })
    expect(queued.itemId).not.toBeNull()
    expect(first.omp.steers).toEqual(['Next question after task'])
    await first.window.until(() => first.window.thread(first.id).session.queue.length === 1)

    first.omp.finish('end_turn')
    await vi.waitFor(() => expect(first.omp.prompts).toHaveLength(2))
    expect(first.omp.prompts[1]!.text).toContain('Next question after task')
    first.omp.finish('end_turn')
    await first.window.untilStatus(first.id, 'ready')

    // Case B: Future OMP admits steering during background wait -> message steers straight into the open prompt.
    const second = await openOmpSession({ steerOutcome: 'injected' })
    await second.window.request('sessions.queue', {
      sessionId: second.id,
      content: [{ type: 'text', text: 'Start long bash' }],
    })
    await vi.waitFor(() => expect(second.omp.prompts).toHaveLength(1))
    await second.omp.sendToolStart('tc-2', 'bash', '$ sleep 120', {
      command: 'sleep 120',
      async: true,
    })
    await second.omp.sendAsyncUpdate('tc-2', 'completed', 'running', {
      jobId: 'bg_2',
      type: 'bash',
    })
    await second.omp.sendText('Started sleep 120.')
    await second.omp.sendEndOfTurnUpdates()
    await second.window.until(
      () => second.window.thread(second.id).session.waitingBackground === true,
    )

    const steered = await second.window.request('sessions.queue', {
      sessionId: second.id,
      content: [{ type: 'text', text: 'Quick question while waiting' }],
    })
    expect(steered.itemId).toBeNull()
    await second.window.until(
      () => second.window.thread(second.id).session.waitingBackground === false,
    )
    expect(second.window.thread(second.id).session.queue).toEqual([])

    // Steered reply finishes while bg_2 is still running -> settles back into waitingBackground.
    await second.omp.sendText('Quick answer.')
    await second.omp.sendEndOfTurnUpdates()
    await second.window.until(
      () => second.window.thread(second.id).session.waitingBackground === true,
    )

    second.omp.finish('end_turn')
    await second.window.untilStatus(second.id, 'ready')
  })

  it('does not enter waitingBackground for normal turns or while a permission card awaits user approval', async () => {
    const { omp, window, id } = await openOmpSession()

    await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'Check git status' }],
    })
    await vi.waitFor(() => expect(omp.prompts).toHaveLength(1))

    // Normal turn without background jobs never enters waitingBackground.
    await omp.sendToolStart('tc-sync', 'bash', '$ git status', { command: 'git status' })
    await omp.sendToolEnd('tc-sync', 'completed')
    await omp.sendText('Working tree is clean.')
    await omp.sendEndOfTurnUpdates()
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(window.thread(id).session.waitingBackground).not.toBe(true)

    // Start a background job, then ask permission: permission card blocks waitingBackground.
    await omp.sendToolStart('tc-bg', 'bash', '$ sleep 30', { command: 'sleep 30', async: true })
    await omp.sendAsyncUpdate('tc-bg', 'completed', 'running', { jobId: 'bg_perm', type: 'bash' })
    const permPromise = omp.requestPermission('tc-rm')
    await window.untilStatus(id, 'awaiting_permission')
    await omp.sendEndOfTurnUpdates()
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(window.thread(id).session.waitingBackground).not.toBe(true)

    const tool = window.entries(id).find((entry) => entry.id === 't:tc-rm')
    const requestId = tool?.kind === 'tool' ? tool.permission!.requestId : ''
    await window.request('permissions.respond', {
      sessionId: id,
      requestId,
      optionId: 'deny',
    })
    await permPromise
    omp.finish('end_turn')
    await window.untilStatus(id, 'ready')
  })

  it('tracks multi-job waits across wakeup cycles and cleans up when cancelled during waitingBackground', async () => {
    const { omp, window, id } = await openOmpSession()

    await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'Run two background jobs' }],
    })
    await vi.waitFor(() => expect(omp.prompts).toHaveLength(1))

    await omp.sendToolStart('tc-a', 'bash', '$ sleep 20', { command: 'sleep 20', async: true })
    await omp.sendAsyncUpdate('tc-a', 'completed', 'running', { jobId: 'bg_a', type: 'bash' })
    await omp.sendToolStart('tc-b', 'bash', '$ sleep 40', { command: 'sleep 40', async: true })
    await omp.sendAsyncUpdate('tc-b', 'completed', 'running', { jobId: 'bg_b', type: 'bash' })
    await omp.sendText('Started both jobs.')
    await omp.sendEndOfTurnUpdates()

    await window.until(() => window.thread(id).session.waitingBackground === true)
    expect(window.summary(id)?.stillRunning).toEqual({
      commands: 2,
      subagents: 0,
      reportsBack: true,
    })

    // First job finishes and wakes the model while the second job keeps running.
    await omp.sendAsyncUpdate('tc-a', 'completed', 'completed', { jobId: 'bg_a', type: 'bash' })
    await window.until(() => window.summary(id)?.stillRunning?.commands === 1)

    await omp.sendText('Job A finished; still waiting on job B.')
    await window.until(() => window.thread(id).session.waitingBackground === false)
    await omp.sendEndOfTurnUpdates()

    // Re-enters waitingBackground with only job B still running.
    await window.until(() => window.thread(id).session.waitingBackground === true)
    expect(window.summary(id)?.stillRunning).toEqual({
      commands: 1,
      subagents: 0,
      reportsBack: true,
    })

    // Cancelling while waiting cleans up waitingBackground, background tasks, and stillRunning.
    await window.request('sessions.cancel', { sessionId: id })
    await window.untilStatus(id, 'ready')
    expect(window.thread(id).session.waitingBackground).toBe(false)
    expect(window.thread(id).session.background).toEqual([])
    expect(window.summary(id)?.stillRunning).toBeNull()
  })
})
