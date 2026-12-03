// Scripted ACP v2 agent for dual-stack development and automated tests.
// Implements the ACP v2 prompt lifecycle (prompt ack -> async state_update), replay_complete,
// structured diffs, agent-owned display terminals, cancellable background work, plans,
// subagents and v2 permission subjects.

import { randomUUID } from 'node:crypto'
import {
  agent,
  ContentBlock,
  methods,
  ReplayFrom,
  RequestError,
  RequestPermissionOutcome,
  SetSessionConfigOptionRequest,
  type AgentApp,
  type AgentContext,
  type SessionConfigOption,
  type SessionUpdate,
} from '@agentclientprotocol/sdk/experimental/v2/unstable'
import type { Env } from './options.ts'
import { sideQuestionReply } from './side-question.ts'

export const FAKE_V2_AGENT_VERSION = '0.1.0'

export interface FakeV2AgentOptions {
  env?: Env
  log?: (line: string) => void
}

interface V2Session {
  id: string
  cwd: string
  title: string | null
  updatedAt: string
  mode: string
  model: string
  fast: boolean
  history: SessionUpdate[]
  /** Maps `idempotencyKey` -> inserted user `messageId`. */
  idempotency: Map<string, string>
  running: AbortController | null
  /** Active background terminal or tool call IDs running beyond the foreground turn. */
  bgTerminals: Map<string, { command: string; cancelled: boolean; stop(): void }>
  bgTools: Map<string, { title: string; cancelled: boolean; stop(): void }>
}

function configOptionsOf(session: V2Session): SessionConfigOption[] {
  return [
    {
      configId: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: session.mode,
      options: [
        { value: 'ask', name: 'Ask' },
        { value: 'code', name: 'Code' },
        { value: 'plan', name: 'Plan' },
      ],
    },
    {
      configId: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: session.model,
      options: [
        { value: 'balanced', name: 'Balanced' },
        { value: 'fast', name: 'Fast' },
      ],
    },
    {
      configId: 'fast',
      name: 'Fast mode',
      category: 'speed',
      type: 'boolean',
      currentValue: session.fast,
    },
  ]
}

const DEFAULT_COMMANDS = [
  {
    type: 'command' as const,
    name: 'compact',
    description: 'Compact conversation history',
    input: { type: 'text' as const, hint: 'Optional summary focus' },
  },
  {
    type: 'skill' as const,
    name: 'review',
    description: 'Review code changes',
  },
]

function promptText(blocks: readonly ContentBlock[]): string {
  return blocks.map((block) => (ContentBlock.isText(block) ? block.text : '')).join('\n')
}

export function createFakeV2Agent(options: FakeV2AgentOptions = {}): AgentApp {
  const env = options.env ?? process.env
  const sessions = new Map<string, V2Session>()
  let signedIn = env.FAKE_AGENT_AUTH !== 'required'
  let counter = 0
  let client: AgentContext | null = null

  const nextId = (prefix: string): string => `${prefix}-${++counter}`

  const requireSession = (sessionId: string): V2Session => {
    const session = sessions.get(sessionId)
    if (!session) throw RequestError.sessionNotFound(sessionId)
    return session
  }

  const requireAuth = (): void => {
    if (!signedIn) throw RequestError.authRequired(undefined, 'Sign in required')
  }

  const backgroundList = (session: V2Session) => [
    ...[...session.bgTerminals.keys()].map((terminalId) => ({
      type: 'terminal' as const,
      terminalId,
    })),
    ...[...session.bgTools.keys()].map((toolCallId) => ({
      type: 'tool_call' as const,
      toolCallId,
    })),
  ]

  const emit = async (session: V2Session, update: SessionUpdate, record = true): Promise<void> => {
    if (record) session.history.push(update)
    await client?.notify(methods.client.session.update, {
      sessionId: session.id,
      update,
    })
  }

  const runTurn = async (
    session: V2Session,
    text: string,
    abort: AbortController,
  ): Promise<void> => {
    const bg = () => backgroundList(session)
    await emit(
      session,
      { sessionUpdate: 'state_update', state: 'running', background: bg() },
      false,
    )

    try {
      const sideReply = sideQuestionReply(text)
      if (sideReply === null && text.includes('[v2:error]')) {
        await emit(
          session,
          {
            sessionUpdate: 'state_update',
            state: 'idle',
            stopReason: 'error',
            error: { code: -32001, message: 'Simulated v2 post-insertion failure' },
            background: bg(),
          },
          false,
        )
        return
      }

      if (sideReply !== null) {
        await emit(session, {
          sessionUpdate: 'agent_message',
          messageId: nextId('msg'),
          content: [{ type: 'text', text: sideReply }],
        })
      } else if (text.includes('[v2:permission-command]')) {
        await emit(
          session,
          { sessionUpdate: 'state_update', state: 'requires_action', background: bg() },
          false,
        )
        const answer = await client!.request(
          methods.client.session.requestPermission,
          {
            sessionId: session.id,
            title: 'Run build command?',
            description: 'Needs permission to execute tests.',
            subject: {
              type: 'command',
              command: 'npm test',
              cwd: session.cwd,
              toolCallId: 'cmd-1',
            },
            options: [
              { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
            ],
          },
          { cancellationSignal: abort.signal },
        )
        await emit(
          session,
          { sessionUpdate: 'state_update', state: 'running', background: bg() },
          false,
        )
        const outcome = RequestPermissionOutcome.isSelected(answer.outcome)
          ? answer.outcome.optionId
          : 'cancelled'
        await emit(session, {
          sessionUpdate: 'agent_message',
          messageId: nextId('msg'),
          content: [{ type: 'text', text: `Permission outcome: ${outcome}` }],
        })
      } else if (text.includes('[v2:terminal]')) {
        const toolCallId = nextId('tool')
        const terminalId = nextId('term')
        await emit(session, {
          sessionUpdate: 'tool_call_update',
          toolCallId,
          title: 'Run tests',
          kind: 'execute',
          status: 'in_progress',
          content: [{ type: 'terminal', terminalId }],
        })
        await emit(session, {
          sessionUpdate: 'terminal_update',
          terminalId,
          command: 'echo hello',
          cwd: session.cwd,
          size: { cols: 80, rows: 24 },
          capabilities: { cancel: {} },
        })
        // Split a 3-byte UTF-8 character across two chunks to test streaming decode.
        const full = Buffer.from('hello 中\n', 'utf8')
        await emit(session, {
          sessionUpdate: 'terminal_output_chunk',
          terminalId,
          data: full.subarray(0, 7).toString('base64'),
        })
        await emit(session, {
          sessionUpdate: 'terminal_output_chunk',
          terminalId,
          data: full.subarray(7).toString('base64'),
        })
        await emit(session, {
          sessionUpdate: 'terminal_update',
          terminalId,
          exitStatus: { exitCode: 0, signal: null },
        })
        await emit(session, {
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: 'completed',
        })
        await emit(session, {
          sessionUpdate: 'agent_message',
          messageId: nextId('msg'),
          content: [{ type: 'text', text: 'Terminal completed.' }],
        })
      } else if (text.includes('[v2:background]')) {
        const terminalId = nextId('bg-term')
        const timer = setTimeout(() => {
          session.bgTerminals.delete(terminalId)
        }, 60_000)
        timer.unref?.()
        session.bgTerminals.set(terminalId, {
          command: 'dev-server',
          cancelled: false,
          stop: () => clearTimeout(timer),
        })
        await emit(session, {
          sessionUpdate: 'terminal_update',
          terminalId,
          command: 'dev-server',
          cwd: session.cwd,
          output: { data: Buffer.from('listening on :3000\n', 'utf8').toString('base64') },
          capabilities: { cancel: {} },
        })
        await emit(session, {
          sessionUpdate: 'agent_message',
          messageId: nextId('msg'),
          content: [{ type: 'text', text: `Started background terminal ${terminalId}` }],
        })
      } else if (text.includes('[v2:diff]')) {
        const toolCallId = nextId('diff')
        await emit(session, {
          sessionUpdate: 'tool_call_update',
          toolCallId,
          title: 'Edit config',
          kind: 'edit',
          status: 'completed',
          content: [
            {
              type: 'diff',
              changes: [
                {
                  operation: 'modify',
                  path: `${session.cwd}/config.json`,
                  fileType: 'text',
                },
              ],
              patch: {
                format: 'git_patch',
                text: `diff --git ${session.cwd}/config.json ${session.cwd}/config.json\n--- ${session.cwd}/config.json\n+++ ${session.cwd}/config.json\n@@ -1 +1 @@\n-{"debug":false}\n+{"debug":true}\n`,
              },
            },
          ],
        })
        await emit(session, {
          sessionUpdate: 'agent_message',
          messageId: nextId('msg'),
          content: [{ type: 'text', text: 'Updated config.' }],
        })
      } else if (text.includes('[v2:plan]')) {
        await emit(session, {
          sessionUpdate: 'plan_update',
          plan: {
            type: 'items',
            planId: 'plan-1',
            entries: [
              { content: 'Analyze code', priority: 'high', status: 'completed' },
              { content: 'Ship ACP v2', priority: 'high', status: 'in_progress' },
            ],
          },
        })
        await emit(session, {
          sessionUpdate: 'agent_message',
          messageId: nextId('msg'),
          content: [{ type: 'text', text: 'Plan updated.' }],
        })
      } else if (text.includes('[v2:slow]')) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 10_000)
          timer.unref?.()
          abort.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer)
              resolve()
            },
            { once: true },
          )
        })
      } else {
        const msgId = nextId('msg')
        await emit(session, {
          sessionUpdate: 'agent_thought_chunk',
          messageId: nextId('thought'),
          content: { type: 'text', text: 'Thinking over ACP v2...' },
        })
        await emit(session, {
          sessionUpdate: 'agent_message_chunk',
          messageId: msgId,
          content: { type: 'text', text: 'Echo v2: ' },
        })
        await emit(session, {
          sessionUpdate: 'agent_message_chunk',
          messageId: msgId,
          content: { type: 'text', text },
        })
      }

      const idleUpdate: SessionUpdate = abort.signal.aborted
        ? {
            sessionUpdate: 'state_update',
            state: 'idle',
            stopReason: 'cancelled',
            usage: { totalTokens: 150, inputTokens: 100, outputTokens: 50 },
            background: bg(),
          }
        : {
            sessionUpdate: 'state_update',
            state: 'idle',
            stopReason: 'end_turn',
            usage: { totalTokens: 150, inputTokens: 100, outputTokens: 50 },
            background: bg(),
          }
      await emit(session, idleUpdate, false)
    } finally {
      if (session.running === abort) session.running = null
    }
  }

  const stateSnapshot = (session: V2Session): SessionUpdate =>
    session.running
      ? {
          sessionUpdate: 'state_update',
          state: 'running',
          background: backgroundList(session),
        }
      : {
          sessionUpdate: 'state_update',
          state: 'idle',
          background: backgroundList(session),
        }

  const app = agent({ name: 'fake-agent-v2' })
    .onConnect((conn) => {
      client = conn.client
    })
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: 2,
      info: { name: 'fake-agent', title: 'Fake Agent (v2)', version: FAKE_V2_AGENT_VERSION },
      capabilities: {
        session: {
          delete: {},
          fork: {},
          additionalDirectories: {},
          systemPrompt: {},
          prompt: { image: {}, embeddedContext: {} },
          mcp: { stdio: {}, http: {} },
        },
        auth: { status: {} },
      },
      authMethods: [
        {
          methodId: 'fake-agent-login',
          type: 'agent' as const,
          name: 'Sign in',
          description: 'Signs in to the fake v2 agent',
        },
        {
          methodId: 'terminal-login',
          type: 'terminal' as const,
          name: 'Log in in terminal',
          args: ['--login'],
          env: [{ name: 'FAKE_V2_LOGIN', value: '1' }],
        },
      ],
    }))
    .onRequest(methods.agent.auth.login, () => {
      signedIn = true
      return {}
    })
    .onRequest(methods.agent.auth.logout, () => {
      signedIn = false
      return {}
    })
    .onRequest(methods.agent.auth.status, () => ({
      state: signedIn ? ('authenticated' as const) : ('unauthenticated' as const),
      accounts: signedIn ? [{ label: 'Fake v2 Pro', email: 'v2@example.com', active: true }] : [],
    }))
    .onRequest(methods.agent.session.new, (ctx) => {
      requireAuth()
      const id = `v2-sess-${randomUUID().slice(0, 8)}`
      const session: V2Session = {
        id,
        cwd: ctx.params.cwd,
        title: null,
        updatedAt: new Date().toISOString(),
        mode: 'ask',
        model: 'balanced',
        fast: false,
        history: [],
        idempotency: new Map(),
        running: null,
        bgTerminals: new Map(),
        bgTools: new Map(),
      }
      sessions.set(id, session)
      return {
        sessionId: id,
        configOptions: configOptionsOf(session),
        availableCommands: DEFAULT_COMMANDS,
      }
    })
    .onRequest(methods.agent.session.resume, async (ctx) => {
      requireAuth()
      const session = requireSession(ctx.params.sessionId)
      if (ctx.params.replayFrom) {
        if (!ReplayFrom.isStart(ctx.params.replayFrom)) {
          throw RequestError.invalidParams(undefined, 'Unsupported replayFrom cursor')
        }
        for (const update of session.history) {
          await ctx.client.notify(methods.client.session.update, {
            sessionId: session.id,
            update,
          })
        }
        await ctx.client.notify(methods.client.session.update, {
          sessionId: session.id,
          update: { sessionUpdate: 'replay_complete' },
        })
      }
      await ctx.client.notify(methods.client.session.update, {
        sessionId: session.id,
        update: stateSnapshot(session),
      })
      return {
        configOptions: configOptionsOf(session),
        availableCommands: DEFAULT_COMMANDS,
      }
    })
    .onRequest(methods.agent.session.list, (ctx) => {
      requireAuth()
      const list = [...sessions.values()]
        .filter((s) => !ctx.params.cwd || s.cwd === ctx.params.cwd)
        .map((s) => ({
          sessionId: s.id,
          cwd: s.cwd,
          ...(s.title ? { title: s.title } : {}),
          updatedAt: s.updatedAt,
        }))
      return { sessions: list }
    })
    .onRequest(methods.agent.session.close, async (ctx) => {
      const session = sessions.get(ctx.params.sessionId)
      if (session) {
        if (session.running) {
          session.running.abort()
          await emit(
            session,
            { sessionUpdate: 'state_update', state: 'idle', stopReason: 'cancelled' },
            false,
          )
        }
        for (const bg of session.bgTerminals.values()) bg.stop()
        session.bgTerminals.clear()
        for (const bg of session.bgTools.values()) bg.stop()
        session.bgTools.clear()
      }
      return {}
    })
    .onRequest(methods.agent.session.delete, (ctx) => {
      const session = sessions.get(ctx.params.sessionId)
      if (session) {
        session.running?.abort()
        for (const bg of session.bgTerminals.values()) bg.stop()
        for (const bg of session.bgTools.values()) bg.stop()
        sessions.delete(ctx.params.sessionId)
      }
      return {}
    })
    .onRequest(methods.agent.session.fork, (ctx) => {
      requireAuth()
      const source = requireSession(ctx.params.sessionId)
      const id = `v2-fork-${randomUUID().slice(0, 8)}`
      const forked: V2Session = {
        ...source,
        id,
        cwd: ctx.params.cwd,
        updatedAt: new Date().toISOString(),
        history: [...source.history],
        idempotency: new Map(),
        running: null,
        bgTerminals: new Map(),
        bgTools: new Map(),
      }
      sessions.set(id, forked)
      return {
        sessionId: id,
        configOptions: configOptionsOf(forked),
        availableCommands: DEFAULT_COMMANDS,
      }
    })
    .onRequest(methods.agent.session.setConfigOption, (ctx) => {
      const session = requireSession(ctx.params.sessionId)
      if (SetSessionConfigOptionRequest.isId(ctx.params)) {
        if (ctx.params.configId === 'mode') session.mode = ctx.params.value
        else if (ctx.params.configId === 'model') session.model = ctx.params.value
      } else if (SetSessionConfigOptionRequest.isBoolean(ctx.params)) {
        if (ctx.params.configId === 'fast') session.fast = ctx.params.value
      }
      return { configOptions: configOptionsOf(session) }
    })
    .onRequest(methods.agent.session.prompt, (ctx) => {
      requireAuth()
      const session = requireSession(ctx.params.sessionId)
      const key = ctx.params.idempotencyKey
      if (key && session.idempotency.has(key)) {
        return { messageId: session.idempotency.get(key)! }
      }
      const messageId = nextId('user')
      if (key) session.idempotency.set(key, messageId)
      session.updatedAt = new Date().toISOString()

      const blocks = ctx.params.prompt
      const text = promptText(blocks)
      session.history.push({
        sessionUpdate: 'user_message',
        messageId,
        content: blocks,
      })

      const abort = new AbortController()
      session.running = abort
      queueMicrotask(() => {
        void emit(
          session,
          { sessionUpdate: 'user_message', messageId, content: blocks },
          false,
        ).then(() => runTurn(session, text, abort))
      })

      return { messageId }
    })
    .onNotification(methods.agent.session.cancel, (ctx) => {
      const session = sessions.get(ctx.params.sessionId)
      session?.running?.abort()
    })
    .onRequest(methods.agent.terminal.cancel, async (ctx) => {
      const session = requireSession(ctx.params.sessionId)
      const bg = session.bgTerminals.get(ctx.params.terminalId)
      if (bg) {
        bg.cancelled = true
        bg.stop()
        session.bgTerminals.delete(ctx.params.terminalId)
        await emit(session, {
          sessionUpdate: 'terminal_update',
          terminalId: ctx.params.terminalId,
          exitStatus: { exitCode: null, signal: 'SIGTERM' },
          capabilities: null,
        })
        await emit(session, stateSnapshot(session), false)
      }
      return {}
    })
    .onRequest(methods.agent.toolCall.cancel, async (ctx) => {
      const session = requireSession(ctx.params.sessionId)
      const bg = session.bgTools.get(ctx.params.toolCallId)
      if (bg) {
        bg.cancelled = true
        bg.stop()
        session.bgTools.delete(ctx.params.toolCallId)
        await emit(session, {
          sessionUpdate: 'tool_call_update',
          toolCallId: ctx.params.toolCallId,
          status: 'cancelled',
          capabilities: null,
        })
        await emit(session, stateSnapshot(session), false)
      }
      return {}
    })

  return app
}
