// Tests for CodeBuddy Code 2.188+ ACP tool call normalization (issue #3427).

import {
  agent,
  methods,
  RequestError,
  type AnyMessage,
  type SessionUpdate,
} from '@agentclientprotocol/sdk/unstable'
import { describe, expect, it, vi } from 'vitest'
import {
  applyPatches,
  threadEntries,
  threadFromSnapshot,
  type AgentId,
  type SessionView,
  type ThreadEntry,
} from '@shared/thread'
import type { MapperContext, MapperEffect, MapperOutput } from '../session-updates'
import { newTurnScope } from '../session-updates'
import {
  AcpConnection,
  inProcessTransport,
  v1ClientCapabilities,
  type AcpTransport,
} from './connection'
import {
  CODEBUDDY_CLIENT_META,
  fromCodebuddy,
  parseCodebuddyContextBreakdown,
  codebuddyCallSpeed,
} from './codebuddy-tools'
import {
  CODEBUDDY_NO_PERSIST_FLAG,
  hiddenRemoval,
  removesHiddenSessions,
  removesHiddenSessionsForVersion,
} from './hidden-sessions'
import { mapSessionUpdate } from './mapper'
import { v2ClientCapabilities } from './v2/connection'

function makeThread(id: string, agentId: AgentId, projectPath: string) {
  const session: SessionView = {
    id,
    agentId,
    projectPath,
    acpSessionId: id,
    status: 'running',
    title: null,
    config: [],
    commands: [],
    usage: null,
    error: null,
    turnStartedAt: 1,
    turnStartUsed: null,
    createdAt: 1,
    updatedAt: 1,
    parentId: null,
    origin: 'user',
    subagent: null,
    routine: null,
    queue: [],
    queuePaused: false,
  }
  return threadFromSnapshot({ session, entries: [], seq: 0 })
}

function runCodebuddyUpdates(updates: readonly SessionUpdate[]) {
  let thread = makeThread('s1', 'codebuddy', '/repo')
  const scope = newTurnScope()
  let next = 1
  const effects: MapperEffect[] = []
  for (const update of updates) {
    const ctx: MapperContext = {
      thread,
      replaying: false,
      cancelling: false,
      scope,
      now: 1_000,
      nextId: () => `e:${next++}`,
      sessionIdFor: () => null,
    }
    const shaped =
      update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update'
        ? fromCodebuddy(update, ctx)
        : update
    const out = mapSessionUpdate(shaped, ctx)
    thread = applyPatches(thread, out.patches)
    effects.push(...out.effects)
  }
  return {
    entries: threadEntries(thread),
    effects,
  }
}

describe('CodeBuddy 2.188+ ACP tool call shaping', () => {
  it('strips streaming JSON argument deltas, keeps in_progress monotonic, and promotes Bash rawOutput', () => {
    const callId = 'call_0cff812567cf4796992a56db'
    const command = 'ls -lt "/c/Users/tester/.codebuddy/projects/" | head -5'
    const bashOutput =
      'Stdout: (empty)\nStderr: ls: cannot access: No such file or directory\n\nExit Code: 0\nSignal: (none)'

    // Step 1: initial tool_call announced as in_progress with empty rawInput.
    const updates: SessionUpdate[] = [
      {
        sessionUpdate: 'tool_call',
        toolCallId: callId,
        title: 'Bash',
        kind: 'other',
        status: 'in_progress',
        rawInput: {},
        _meta: { 'codebuddy.ai/toolName': 'Bash' },
      },
      // Step 2: streaming argument deltas carry raw JSON chunks in `content` alongside `rawInput`.
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: callId,
        rawInput: { command: '' },
        content: [{ type: 'content', content: { type: 'text', text: '":"' } }],
        _meta: { 'codebuddy.ai/toolName': 'Bash' },
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: callId,
        rawInput: { command: 'ls -lt "/c/Users/tester' },
        content: [
          { type: 'content', content: { type: 'text', text: 'ls -lt \\"/c/Users/tester' } },
        ],
        _meta: { 'codebuddy.ai/toolName': 'Bash' },
      },
    ]

    const midStream = runCodebuddyUpdates(updates)
    expect(midStream.entries).toHaveLength(1)
    expect(midStream.entries[0]).toMatchObject({
      kind: 'tool',
      id: `t:${callId}`,
      status: 'in_progress',
      rawInput: 'ls -lt "/c/Users/tester',
      content: [],
    })

    // Step 3: CodeBuddy re-announces the completed tool arguments with status "pending",
    // then finishes with status "completed" and output only in `rawOutput`.
    const full = runCodebuddyUpdates([
      ...updates,
      {
        sessionUpdate: 'tool_call',
        toolCallId: callId,
        status: 'pending',
        kind: 'execute',
        title: `\`${command}\``,
        rawInput: { command, description: 'List latest session files' },
        content: [
          { type: 'content', content: { type: 'text', text: 'List latest session files' } },
        ],
        _meta: {
          'codebuddy.ai/toolName': 'Bash',
          'codebuddy.ai/toolArgumentsComplete': true,
        },
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: callId,
        status: 'completed',
        rawOutput: { type: 'text', text: bashOutput },
        _meta: {
          'codebuddy.ai/toolName': 'Bash',
          'codebuddy.ai/rawResponse': { exitCode: 0, signal: null },
        },
      },
    ])

    expect(full.entries).toEqual<ThreadEntry[]>([
      {
        kind: 'tool',
        id: `t:${callId}`,
        title: `\`${command}\``,
        toolKind: 'execute',
        status: 'completed',
        rawInput: command,
        description: 'List latest session files',
        content: [{ type: 'markdown', markdown: bashOutput }],
        locations: [],
        permission: null,
        permissionResult: null,
      },
    ])

    // Tool lifecycle must emit started once and ended once with the promoted rawOutput text.
    const toolEvents = full.effects.filter((e) => e.kind === 'tool')
    expect(toolEvents).toEqual([
      {
        kind: 'tool',
        phase: 'started',
        toolCallId: callId,
        entryId: `t:${callId}`,
        toolKind: 'other',
        output: '',
      },
      {
        kind: 'tool',
        phase: 'ended',
        toolCallId: callId,
        entryId: `t:${callId}`,
        toolKind: 'execute',
        output: bashOutput,
      },
    ])
  })

  it('promotes { output } and string rawOutput forms when content is absent', () => {
    const { entries } = runCodebuddyUpdates([
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'c-obj',
        title: 'Bash',
        kind: 'execute',
        status: 'in_progress',
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'c-obj',
        status: 'completed',
        rawOutput: { output: 'line 1\r\nline 2' },
      },
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'c-str',
        title: 'Bash',
        kind: 'execute',
        status: 'in_progress',
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'c-str',
        status: 'failed',
        rawOutput: 'command failed',
      },
    ])
    expect(entries).toMatchObject([
      {
        id: 't:c-obj',
        status: 'completed',
        content: [{ type: 'markdown', markdown: 'line 1\nline 2' }],
      },
      {
        id: 't:c-str',
        status: 'failed',
        content: [{ type: 'markdown', markdown: 'command failed' }],
      },
    ])
  })

  it('preserves explicit content when both content and rawOutput are present', () => {
    const { entries } = runCodebuddyUpdates([
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'c-fail',
        title: 'Bash',
        kind: 'execute',
        status: 'in_progress',
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'c-fail',
        status: 'failed',
        content: [
          { type: 'content', content: { type: 'text', text: '```\nformatted error\n```' } },
        ],
        rawOutput: { output: 'raw error' },
      },
    ])
    expect(entries[0]).toMatchObject({
      content: [{ type: 'markdown', markdown: '```\nformatted error\n```' }],
    })
  })

  it('applies CodeBuddy tool shaping through AcpConnection for default and added codebuddy agents', async () => {
    const app = agent()
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
      }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: 'cb-s1' }))
      .onRequest(methods.agent.session.prompt, async (ctx) => {
        const sid = ctx.params.sessionId
        await ctx.client.notify(methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-1',
            title: 'Bash',
            kind: 'other',
            status: 'in_progress',
            rawInput: {},
            _meta: { 'codebuddy.ai/toolName': 'Bash' },
          },
        })
        await ctx.client.notify(methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call-1',
            rawInput: { command: 'echo ok' },
            content: [{ type: 'content', content: { type: 'text', text: '":"' } }],
            _meta: { 'codebuddy.ai/toolName': 'Bash' },
          },
        })
        await ctx.client.notify(methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-1',
            status: 'pending',
            kind: 'execute',
            title: '`echo ok`',
            rawInput: { command: 'echo ok', description: 'Print ok' },
            content: [{ type: 'content', content: { type: 'text', text: 'Print ok' } }],
            _meta: { 'codebuddy.ai/toolName': 'Bash', 'codebuddy.ai/toolArgumentsComplete': true },
          },
        })
        await ctx.client.notify(methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call-1',
            status: 'completed',
            rawOutput: { type: 'text', text: 'Stdout: ok\nStderr: (empty)\n\nExit Code: 0' },
            _meta: { 'codebuddy.ai/toolName': 'Bash' },
          },
        })
        return { stopReason: 'end_turn' as const }
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      agentId: 'codebuddy~work',
      name: 'Codebuddy Work',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    })
    try {
      await connection.initialize('0.1.43')
      const opened = await connection.newSession('/repo')
      let thread = makeThread(opened.sessionId, 'codebuddy~work', '/repo')
      const scope = newTurnScope()
      let next = 1
      const effects: MapperEffect[] = []
      connection.register(opened.sessionId, {
        context: () => ({
          thread,
          replaying: false,
          cancelling: false,
          scope,
          now: 2_000,
          nextId: () => `e:${next++}`,
          sessionIdFor: () => null,
        }),
        apply: (out: MapperOutput) => {
          thread = applyPatches(thread, out.patches)
          effects.push(...out.effects)
        },
        requestPermission: async () => 'cancelled',
        send: () => {},
        startMode: () => null,
      })
      const result = await connection.prompt(opened.sessionId, [{ type: 'text', text: 'run echo' }])
      expect(result.stopReason).toBe('end_turn')
      expect(thread.byId['t:call-1']).toMatchObject({
        kind: 'tool',
        title: '`echo ok`',
        toolKind: 'execute',
        status: 'completed',
        rawInput: 'echo ok',
        description: 'Print ok',
        content: [{ type: 'markdown', markdown: 'Stdout: ok\nStderr: (empty)\n\nExit Code: 0' }],
      })
      expect(effects.filter((e) => e.kind === 'tool').map((e) => e.phase)).toEqual([
        'started',
        'ended',
      ])
    } finally {
      connection.close()
    }
  })

  it('maps CodeBuddy 2.189 context_window option to model_config, merges partial usage updates, and reads 5-category context breakdown (#4321)', async () => {
    let currentModel = 'glm-5.3-flash'
    let currentWindow = '300000'
    const configOptions = () => [
      {
        type: 'select' as const,
        id: 'model',
        name: 'Model',
        category: 'model',
        currentValue: currentModel,
        options: [
          { value: 'glm-5.3-flash', name: 'GLM-5.3 Flash' },
          { value: 'default-model', name: 'Auto' },
        ],
      },
      ...(currentModel === 'glm-5.3-flash'
        ? [
            {
              type: 'select' as const,
              id: 'context_window',
              name: 'Context',
              description: 'Choose context window budget for this session',
              category: 'context_window',
              currentValue: currentWindow,
              options: [
                { value: '300000', name: '300K', description: '300K context budget' },
                { value: '1000000', name: '1M', description: '1M context budget' },
              ],
            },
          ]
        : []),
    ]

    const app = agent()
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
      }))
      .onRequest(methods.agent.session.new, () => ({
        sessionId: 'cb-2189',
        configOptions: configOptions(),
      }))
      .onRequest(methods.agent.session.setConfigOption, (ctx) => {
        if (ctx.params.configId === 'context_window') currentWindow = String(ctx.params.value)
        if (ctx.params.configId === 'model') currentModel = String(ctx.params.value)
        return { configOptions: configOptions() }
      })
      .onRequest(methods.agent.session.prompt, async (ctx) => {
        const sid = ctx.params.sessionId
        // 第 1 帧：常规上下文用量 + 五类分布（不含 cost）。
        await ctx.client.notify(methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: 'usage_update',
            used: 48_000,
            size: Number(currentWindow),
            _meta: {
              'codebuddy.ai/usageByCategory': {
                systemPrompt: 10_000,
                tools: 8_000,
                mcp: 4_000,
                skills: 2_000,
                conversation: 24_000,
              },
            },
          },
        })
        // 第 2 帧：CodeBuddy 2.189 积分结算帧仅携带 cost，省略 used/size，不应清空已有上下文环。
        await ctx.client.notify(methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: 'usage_update',
            cost: { amount: 0.25, currency: 'credits' },
          } as never,
        })
        return { stopReason: 'end_turn' as const }
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      agentId: 'codebuddy',
      name: 'Codebuddy Code',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    })
    try {
      await connection.initialize('0.1.53')
      const opened = await connection.newSession('/repo')
      const cw = opened.config.find((o) => o.id === 'context_window')
      expect(cw).toMatchObject({
        id: 'context_window',
        category: 'model_config',
        type: 'select',
        value: '300000',
      })

      // 切换上下文窗口档位至 1M。
      const updated = await connection.setConfigOption(
        opened.sessionId,
        'context_window',
        '1000000',
      )
      expect(updated.find((o) => o.id === 'context_window')?.value).toBe('1000000')

      let thread = makeThread(opened.sessionId, 'codebuddy', '/repo')
      thread = applyPatches(thread, [{ op: 'session.update', changes: { config: updated } }])
      const scope = newTurnScope()
      let next = 1
      const effects: MapperEffect[] = []
      connection.register(opened.sessionId, {
        context: () => ({
          thread,
          replaying: false,
          cancelling: false,
          scope,
          now: 5_000,
          nextId: () => `e:${next++}`,
          sessionIdFor: () => null,
        }),
        apply: (out: MapperOutput) => {
          thread = applyPatches(thread, out.patches)
          effects.push(...out.effects)
        },
        requestPermission: async () => 'cancelled',
        send: () => {},
        startMode: () => null,
      })

      await connection.prompt(opened.sessionId, [{ type: 'text', text: 'hi' }])
      // 积分结算帧只带 cost 时保留了已有的 used/size。
      expect(thread.session.usage).toMatchObject({
        used: 48_000,
        size: 1_000_000,
        cost: { amount: 0.25, currency: 'credits' },
      })
      expect(effects).toContainEqual({ kind: 'contextRefresh' })

      // `readContext` 返回五类上下文分布与剩余空间。
      const breakdown = await connection.readContext?.(opened.sessionId, '/repo', {})
      expect(breakdown).toEqual({
        model: 'glm-5.3-flash',
        used: 48_000,
        size: 1_000_000,
        categories: [
          { name: 'Messages', tokens: 24_000, share: 2.4 },
          { name: 'System tools', tokens: 8_000, share: 0.8 },
          { name: 'MCP tools', tokens: 4_000, share: 0.4 },
          { name: 'System prompt', tokens: 10_000, share: 1 },
          { name: 'Skills', tokens: 2_000, share: 0.2 },
          { name: 'Free space', tokens: 952_000, share: 95.2 },
        ],
        lists: [],
        observedAt: 5_000,
      })

      // 切到不支持多档上下文的模型时，`context_window` 选项干净移除。
      const single = await connection.setConfigOption(opened.sessionId, 'model', 'default-model')
      expect(single.find((o) => o.id === 'context_window')).toBeUndefined()
    } finally {
      connection.close()
    }
  })

  it('ignores malformed usageByCategory metadata cleanly', () => {
    expect(
      parseCodebuddyContextBreakdown(
        { sessionUpdate: 'usage_update', used: 0, size: 300_000, _meta: {} },
        'glm-5.3-flash',
        1_000,
      ),
    ).toBeNull()
  })
})

describe('CodeBuddy unprompted model probing and hidden removal (#6241)', () => {
  it('enables close-unprompted removal only when closeSession and --no-session-persistence are advertised', () => {
    expect(removesHiddenSessions('codebuddy')).toBe(false)
    expect(removesHiddenSessionsForVersion('codebuddy', '2.191.1')).toBe(false)

    const advertisedMeta = { 'sh.kettu/session-flag': CODEBUDDY_NO_PERSIST_FLAG }
    expect(
      hiddenRemoval(
        'codebuddy',
        { closeSession: true, deleteSession: false },
        null,
        advertisedMeta,
      ),
    ).toBe('close-unprompted')
    expect(
      hiddenRemoval(
        'codebuddy~work',
        { closeSession: true, deleteSession: false },
        '2.191.1',
        advertisedMeta,
      ),
    ).toBe('close-unprompted')

    // Without the router-verified --no-session-persistence flag or closeSession, refuse hidden probes.
    expect(
      hiddenRemoval('codebuddy', { closeSession: true, deleteSession: false }, null),
    ).toBeNull()
    expect(
      hiddenRemoval('codebuddy', { closeSession: true, deleteSession: false }, null, {
        'sh.kettu/session-flag': '--other-flag',
      }),
    ).toBeNull()
    expect(
      hiddenRemoval(
        'codebuddy',
        { closeSession: false, deleteSession: false },
        null,
        advertisedMeta,
      ),
    ).toBeNull()
  })

  it('sends sh.kettu/session-flag on hidden probes, keeps normal sessions persistent, and falls back to response.models when model options are empty', async () => {
    const newSessionMetas: Array<Record<string, unknown> | undefined> = []
    const closedSessions: string[] = []
    let seq = 0

    const app = agent({ name: 'codebuddy-2191' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        // Mirrors CodeBuddy v2.191.1 behind session-router: omits agentInfo while advertising close + flag.
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { close: {} },
        },
        authMethods: [{ id: 'external', name: 'Login with Google/Github' }],
        _meta: { 'sh.kettu/session-flag': CODEBUDDY_NO_PERSIST_FLAG },
      }))
      .onRequest(methods.agent.session.new, (ctx) => {
        newSessionMetas.push(ctx.params._meta as Record<string, unknown> | undefined)
        const id = `cb-probe-${++seq}`
        if (seq === 1) {
          return {
            sessionId: id,
            configOptions: [
              {
                type: 'select' as const,
                id: 'mode',
                name: 'Permission Mode',
                category: 'mode' as const,
                currentValue: 'default',
                options: [{ value: 'default', name: 'Always Ask' }],
              },
              {
                type: 'select' as const,
                id: 'model',
                name: 'Model',
                category: 'model' as const,
                currentValue: 'default-model',
                options: [
                  { value: 'default-model', name: 'Auto' },
                  { value: 'fast-model', name: 'Fast' },
                ],
              },
            ],
          }
        }
        // Second call simulates a response where configOptions has an empty model list while
        // response.models carries the selectable models.
        return {
          sessionId: id,
          configOptions: [
            {
              type: 'select' as const,
              id: 'model',
              name: 'Model',
              category: 'model' as const,
              currentValue: '',
              options: [],
            },
          ],
          models: {
            currentModelId: 'balanced-model',
            availableModels: [
              { modelId: 'balanced-model', name: 'Balanced' },
              { modelId: 'deep-model', name: 'Deep' },
            ],
          },
        }
      })
      .onRequest(methods.agent.session.close, (ctx) => {
        closedSessions.push(ctx.params.sessionId)
        return {}
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      agentId: 'codebuddy',
      name: 'Codebuddy Code',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    })
    try {
      const init = await connection.initialize('0.1.80')
      expect(init.version).toBeNull()
      expect(connection.unpromptedSessions).toBe(true)
      expect(connection.hiddenSessions).toBe(false)

      const hidden = await connection.newSession('/tmp/reports', { hidden: 'options' })
      expect(newSessionMetas[0]).toEqual({ 'sh.kettu/session-flag': true })
      expect(hidden.config.find((o) => o.category === 'model')?.choices).toEqual([
        { value: 'default-model', name: 'Auto' },
        { value: 'fast-model', name: 'Fast' },
      ])
      await expect(
        connection.prompt(hidden.sessionId, [{ type: 'text', text: 'must fail' }]),
      ).rejects.toThrow(/never prompted/i)
      await connection.removeHidden(hidden.sessionId, () => {})
      expect(closedSessions).toEqual([hidden.sessionId])

      const regular = await connection.newSession('/repo')
      expect(newSessionMetas[1]).toBeUndefined()
      expect(regular.config.find((o) => o.category === 'model')?.choices).toEqual([
        { value: 'balanced-model', name: 'Balanced' },
        { value: 'deep-model', name: 'Deep' },
      ])
    } finally {
      connection.close()
    }
  })

  it('keeps unpromptedSessions disabled when session-router does not advertise --no-session-persistence', async () => {
    const app = agent({ name: 'codebuddy-legacy' }).onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { close: {} },
      },
      authMethods: [],
    }))

    const connection = AcpConnection.connect(inProcessTransport(app), {
      agentId: 'codebuddy',
      name: 'Codebuddy Code',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    })
    try {
      await connection.initialize('0.1.80')
      expect(connection.unpromptedSessions).toBe(false)
      expect(connection.hiddenSessions).toBe(false)
    } finally {
      connection.close()
    }
  })

  it('preserves CodeBuddy unpromptedSessions on pending --help timeout and updates via _kettu/router_capabilities (#7855)', async () => {
    let clientCtx: {
      notify: (method: `_` | `_${string}`, params?: unknown) => Promise<void>
    } | null = null
    const newSessionMetas: Array<Record<string, unknown> | undefined> = []

    const app = agent({ name: 'codebuddy-pending' })
      .onRequest(methods.agent.initialize, (ctx) => {
        clientCtx = ctx.client
        return {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: { close: {} },
          },
          authMethods: [],
          _meta: { 'sh.kettu/session-flag-pending': CODEBUDDY_NO_PERSIST_FLAG },
        }
      })
      .onRequest(methods.agent.session.new, (ctx) => {
        newSessionMetas.push(ctx.params._meta as Record<string, unknown> | undefined)
        return { sessionId: 'cb-pending-1', configOptions: [] }
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      agentId: 'codebuddy',
      name: 'Codebuddy Code',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    })
    try {
      await connection.initialize('0.1.85')
      expect(connection.unpromptedSessions).toBe(true)
      await connection.newSession('/tmp/reports', { hidden: 'options' })
      expect(newSessionMetas[0]).toEqual({ 'sh.kettu/session-flag': true })

      await clientCtx!.notify('_kettu/router_capabilities', {
        'sh.kettu/session-flag': null,
        'sh.kettu/session-args': [],
      })
      await vi.waitFor(() => {
        expect(connection.unpromptedSessions).toBe(false)
      })
      await connection.newSession('/tmp/reports', { hidden: 'options' })
      expect(newSessionMetas[1]).toBeUndefined()
    } finally {
      connection.close()
    }
  })
})

function rawJsonRpcTransport(
  onRequest: (method: string, params: Record<string, unknown>) => unknown,
): AcpTransport {
  const toAgent = new TransformStream<AnyMessage, AnyMessage>()
  const toClient = new TransformStream<AnyMessage, AnyMessage>()
  const writer = toClient.writable.getWriter()

  void (async () => {
    const reader = toAgent.readable.getReader()
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        if (!value || typeof value !== 'object' || !('method' in value) || !('id' in value)) {
          continue
        }
        const req = value as {
          id: string | number
          method: string
          params?: Record<string, unknown>
        }
        try {
          const result = await onRequest(req.method, req.params ?? {})
          await writer.write({ jsonrpc: '2.0', id: req.id, result } as AnyMessage)
        } catch (err) {
          const errorObj =
            err && typeof err === 'object' && 'code' in err
              ? (err as { code: number; message: string })
              : { code: -32603, message: err instanceof Error ? err.message : String(err) }
          await writer.write({ jsonrpc: '2.0', id: req.id, error: errorObj } as AnyMessage)
        }
      }
    } finally {
      await writer.close().catch(() => {})
    }
  })()

  return {
    stream: {
      readable: toClient.readable,
      writable: toAgent.writable,
    },
    close: () => {
      void toAgent.writable.abort().catch(() => {})
      void toClient.writable.abort().catch(() => {})
    },
  }
}

describe('CodeBuddy initial runtime model sync (#6629)', () => {
  it('explicitly syncs CodeBuddy reported currentModelId once before prompt on new, load, resume, and fork sessions', async () => {
    const events: string[] = []
    const runtimeModels = new Map<string, string>()
    const resolvedModels: Array<{ sessionId: string; model: string }> = []
    let seq = 0

    const modelConfig = (value: string) => [
      {
        type: 'select' as const,
        id: 'mode',
        name: 'Permission Mode',
        category: 'mode' as const,
        currentValue: 'default',
        options: [
          { value: 'default', name: 'Always Ask' },
          { value: 'acceptEdits', name: 'Accept Edits' },
        ],
      },
      {
        type: 'select' as const,
        id: 'model',
        name: 'Model',
        category: 'model' as const,
        currentValue: value,
        options: [
          { value: 'hy4std', name: 'Hy4' },
          { value: 'glm-5.3-flash', name: 'GLM-5.3 Flash' },
        ],
      },
    ]

    const app = agent({ name: 'codebuddy-hy4' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, fork: {} },
        },
      }))
      .onRequest(methods.agent.session.new, () => {
        const sessionId = `cb-new-${++seq}`
        // Mirror CodeBuddy CLI: reports hy4std while leaving runtime model unset until explicitly set.
        runtimeModels.delete(sessionId)
        return { sessionId, configOptions: modelConfig('hy4std') }
      })
      .onRequest(methods.agent.session.load, (ctx) => {
        runtimeModels.delete(ctx.params.sessionId)
        return { configOptions: modelConfig('hy4std') }
      })
      .onRequest(methods.agent.session.resume, (ctx) => {
        runtimeModels.delete(ctx.params.sessionId)
        return { configOptions: modelConfig('hy4std') }
      })
      .onRequest(methods.agent.session.fork, () => {
        const sessionId = `cb-fork-${++seq}`
        runtimeModels.delete(sessionId)
        return { sessionId, configOptions: modelConfig('hy4std') }
      })
      .onRequest(methods.agent.session.setConfigOption, (ctx) => {
        events.push(
          `set:${ctx.params.sessionId}:${ctx.params.configId}=${String(ctx.params.value)}`,
        )
        if (ctx.params.configId === 'model') {
          runtimeModels.set(ctx.params.sessionId, String(ctx.params.value))
        }
        return { configOptions: modelConfig(runtimeModels.get(ctx.params.sessionId) ?? 'hy4std') }
      })
      .onRequest(methods.agent.session.prompt, (ctx) => {
        const sid = ctx.params.sessionId
        const resolved = runtimeModels.get(sid) ?? 'hy4flash-free'
        events.push(`prompt:${sid}:${resolved}`)
        resolvedModels.push({ sessionId: sid, model: resolved })
        return { stopReason: 'end_turn' as const }
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      agentId: 'codebuddy~work',
      name: 'Codebuddy Code',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    })
    try {
      await connection.initialize('0.1.82')

      // 1. New session with matching default model syncs once on first prompt, never repeats on second.
      const created = await connection.newSession('/repo')
      expect(events).toEqual([])
      await connection.prompt(created.sessionId, [{ type: 'text', text: 'first turn' }])
      await connection.prompt(created.sessionId, [{ type: 'text', text: 'second turn' }])
      expect(events).toEqual([
        `set:${created.sessionId}:model=hy4std`,
        `prompt:${created.sessionId}:hy4std`,
        `prompt:${created.sessionId}:hy4std`,
      ])

      // 2. Existing session reloaded via session/load re-syncs once before its resumed prompt.
      events.length = 0
      await connection.loadSession(created.sessionId, '/repo')
      await connection.prompt(created.sessionId, [{ type: 'text', text: 'after load' }])
      await connection.prompt(created.sessionId, [{ type: 'text', text: 'after load 2' }])
      expect(events).toEqual([
        `set:${created.sessionId}:model=hy4std`,
        `prompt:${created.sessionId}:hy4std`,
        `prompt:${created.sessionId}:hy4std`,
      ])

      // 3. Existing session reattached via session/resume re-syncs once before its resumed prompt.
      events.length = 0
      await connection.resumeSession(created.sessionId, '/repo')
      await connection.prompt(created.sessionId, [{ type: 'text', text: 'after resume' }])
      expect(events).toEqual([
        `set:${created.sessionId}:model=hy4std`,
        `prompt:${created.sessionId}:hy4std`,
      ])

      // 4. Forked session syncs once before its first prompt.
      events.length = 0
      const forked = await connection.forkSession(created.sessionId, '/repo')
      await connection.prompt(forked.sessionId, [{ type: 'text', text: 'after fork' }])
      expect(events).toEqual([
        `set:${forked.sessionId}:model=hy4std`,
        `prompt:${forked.sessionId}:hy4std`,
      ])

      // 5. Explicit model switch before first prompt avoids any redundant initial model sync.
      events.length = 0
      const switched = await connection.newSession('/repo')
      await connection.setConfigOption(switched.sessionId, 'mode', 'acceptEdits')
      await connection.setConfigOption(switched.sessionId, 'model', 'glm-5.3-flash')
      await connection.prompt(switched.sessionId, [{ type: 'text', text: 'after switch' }])
      expect(events).toEqual([
        `set:${switched.sessionId}:mode=acceptEdits`,
        `set:${switched.sessionId}:model=glm-5.3-flash`,
        `prompt:${switched.sessionId}:glm-5.3-flash`,
      ])

      expect(resolvedModels.every((entry) => entry.model !== 'hy4flash-free')).toBe(true)
    } finally {
      connection.close()
    }
  })

  it('pins CodeBuddy initial model before model-dependent options such as context_window', async () => {
    const calls: string[] = []
    let runtimeModel: string | null = null

    const configOptions = (windowSize = '300000') => [
      {
        type: 'select' as const,
        id: 'model',
        name: 'Model',
        category: 'model' as const,
        currentValue: runtimeModel ?? 'hy4std',
        options: [{ value: 'hy4std', name: 'Hy4' }],
      },
      {
        type: 'select' as const,
        id: 'context_window',
        name: 'Context',
        category: 'context_window',
        currentValue: windowSize,
        options: [
          { value: '300000', name: '300K' },
          { value: '1000000', name: '1M' },
        ],
      },
    ]

    const app = agent({ name: 'codebuddy-cw-order' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
      }))
      .onRequest(methods.agent.session.new, () => ({
        sessionId: 'cb-cw-1',
        configOptions: configOptions(),
      }))
      .onRequest(methods.agent.session.setConfigOption, (ctx) => {
        calls.push(`${ctx.params.configId}=${String(ctx.params.value)}`)
        if (ctx.params.configId === 'model') runtimeModel = String(ctx.params.value)
        if (ctx.params.configId === 'context_window') {
          expect(runtimeModel).toBe('hy4std')
          return { configOptions: configOptions(String(ctx.params.value)) }
        }
        return { configOptions: configOptions() }
      })
      .onRequest(methods.agent.session.prompt, () => {
        calls.push(`prompt:${runtimeModel ?? 'hy4flash-free'}`)
        return { stopReason: 'end_turn' as const }
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      agentId: 'codebuddy',
      name: 'Codebuddy Code',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    })
    try {
      await connection.initialize('0.1.82')
      const opened = await connection.newSession('/repo')
      await connection.setConfigOption(opened.sessionId, 'context_window', '1000000')
      await connection.prompt(opened.sessionId, [{ type: 'text', text: 'hello' }])
      expect(calls).toEqual(['model=hy4std', 'context_window=1000000', 'prompt:hy4std'])
    } finally {
      connection.close()
    }
  })

  it('syncs CodeBuddy initial model via legacy session/set_model when models arrive via SessionModelState', async () => {
    const calls: string[] = []
    let runtimeModel: string | null = null

    const transport = rawJsonRpcTransport((method, params) => {
      if (method === 'initialize') {
        return {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true },
        }
      }
      if (method === 'session/new') {
        runtimeModel = null
        return {
          sessionId: 'cb-legacy-1',
          configOptions: [
            {
              type: 'select',
              id: 'model',
              name: 'Model',
              category: 'model',
              currentValue: '',
              options: [],
            },
          ],
          models: {
            currentModelId: 'hy4std',
            availableModels: [
              { modelId: 'hy4std', name: 'Hy4' },
              { modelId: 'hy4flash-free', name: 'Hy4 Flash' },
            ],
          },
        }
      }
      if (method === 'session/load') {
        runtimeModel = null
        return {
          configOptions: [
            {
              type: 'select',
              id: 'model',
              name: 'Model',
              category: 'model',
              currentValue: '',
              options: [],
            },
          ],
          models: {
            currentModelId: 'hy4std',
            availableModels: [{ modelId: 'hy4std', name: 'Hy4' }],
          },
        }
      }
      if (method === 'session/set_model') {
        runtimeModel = String(params.modelId)
        calls.push(`set_model:${String(params.sessionId)}:${runtimeModel}`)
        return { modelId: runtimeModel }
      }
      if (method === 'session/prompt') {
        calls.push(`prompt:${String(params.sessionId)}:${runtimeModel ?? 'hy4flash-free'}`)
        return { stopReason: 'end_turn' }
      }
      throw { code: -32601, message: `Method not found: ${method}` }
    })

    const connection = AcpConnection.connect(transport, {
      agentId: 'codebuddy',
      name: 'Codebuddy Code',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    })
    try {
      await connection.initialize('0.1.82')
      const opened = await connection.newSession('/repo')
      await connection.prompt(opened.sessionId, [{ type: 'text', text: 'first' }])
      await connection.prompt(opened.sessionId, [{ type: 'text', text: 'second' }])
      await connection.loadSession(opened.sessionId, '/repo')
      await connection.prompt(opened.sessionId, [{ type: 'text', text: 'reloaded' }])
      expect(calls).toEqual([
        'set_model:cb-legacy-1:hy4std',
        'prompt:cb-legacy-1:hy4std',
        'prompt:cb-legacy-1:hy4std',
        'set_model:cb-legacy-1:hy4std',
        'prompt:cb-legacy-1:hy4std',
      ])
    } finally {
      connection.close()
    }
  })

  it('aborts prompt before sending session/prompt when cancelled during CodeBuddy model sync and leaves non-CodeBuddy agents untouched', async () => {
    let enteredSync!: () => void
    let releaseSync!: () => void
    const syncStarted = new Promise<void>((resolve) => {
      enteredSync = resolve
    })
    const syncGate = new Promise<void>((resolve) => {
      releaseSync = resolve
    })
    const codebuddyPrompts: string[] = []
    let codebuddyCancels = 0

    const cbApp = agent({ name: 'codebuddy-cancel-sync' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: {},
      }))
      .onRequest(methods.agent.session.new, () => ({
        sessionId: 'cb-cancel-1',
        configOptions: [
          {
            type: 'select' as const,
            id: 'model',
            name: 'Model',
            category: 'model' as const,
            currentValue: 'hy4std',
            options: [{ value: 'hy4std', name: 'Hy4' }],
          },
        ],
      }))
      .onRequest(methods.agent.session.setConfigOption, async () => {
        enteredSync()
        await syncGate
        return { configOptions: [] }
      })
      .onRequest(methods.agent.session.prompt, (ctx) => {
        codebuddyPrompts.push(ctx.params.sessionId)
        return { stopReason: 'end_turn' as const }
      })
      .onNotification(methods.agent.session.cancel, () => {
        codebuddyCancels += 1
      })

    const cbConn = AcpConnection.connect(inProcessTransport(cbApp), {
      agentId: 'codebuddy',
      name: 'Codebuddy Code',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    })
    try {
      await cbConn.initialize('0.1.82')
      const opened = await cbConn.newSession('/repo')
      const prompting = cbConn.prompt(opened.sessionId, [{ type: 'text', text: 'cancel me' }])
      await syncStarted
      await cbConn.cancel(opened.sessionId)
      const outcome = await prompting
      expect(outcome.stopReason).toBe('cancelled')
      expect(codebuddyPrompts).toEqual([])
      expect(codebuddyCancels).toBe(0)
      releaseSync()
    } finally {
      releaseSync()
      cbConn.close()
    }

    // Non-CodeBuddy ACP agents must not receive an unsolicited set_config_option before prompt.
    const otherSetCalls: string[] = []
    const otherApp = agent({ name: 'goose-acp' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: {},
      }))
      .onRequest(methods.agent.session.new, () => ({
        sessionId: 'goose-s1',
        configOptions: [
          {
            type: 'select' as const,
            id: 'model',
            name: 'Model',
            category: 'model' as const,
            currentValue: 'hy4std',
            options: [{ value: 'hy4std', name: 'Hy4' }],
          },
        ],
      }))
      .onRequest(methods.agent.session.setConfigOption, (ctx) => {
        otherSetCalls.push(`${ctx.params.configId}=${String(ctx.params.value)}`)
        return { configOptions: [] }
      })
      .onRequest(methods.agent.session.prompt, () => ({ stopReason: 'end_turn' as const }))

    const otherConn = AcpConnection.connect(inProcessTransport(otherApp), {
      agentId: 'goose',
      name: 'Goose',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    })
    try {
      await otherConn.initialize('0.1.82')
      const opened = await otherConn.newSession('/repo')
      await otherConn.prompt(opened.sessionId, [{ type: 'text', text: 'hello' }])
      expect(otherSetCalls).toEqual([])
    } finally {
      otherConn.close()
    }
  })

  it('retries transient CodeBuddy model sync once, fails prompt with retryable error on persistent RPC error, and proceeds on -32601 (#6970)', async () => {
    const makeConfig = (value: string) => [
      {
        type: 'select' as const,
        id: 'model',
        name: 'Model',
        category: 'model' as const,
        currentValue: value,
        options: [
          { value: 'hy4std', name: 'Hy4' },
          { value: 'hy4flash-free', name: 'Hy4 Flash' },
        ],
      },
    ]

    // 1. Transient failure succeeds on automatic single retry before sending first prompt.
    {
      let setAttempts = 0
      const runtimeModels = new Map<string, string>()
      const prompts: string[] = []
      const app = agent({ name: 'codebuddy-retry-once' })
        .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1, agentCapabilities: {} }))
        .onRequest(methods.agent.session.new, () => ({
          sessionId: 'cb-retry-1',
          configOptions: makeConfig('hy4std'),
        }))
        .onRequest(methods.agent.session.setConfigOption, (ctx) => {
          setAttempts++
          if (setAttempts === 1) {
            throw new RequestError(-32603, 'transient model sync failure')
          }
          runtimeModels.set(ctx.params.sessionId, String(ctx.params.value))
          return { configOptions: makeConfig(String(ctx.params.value)) }
        })
        .onRequest(methods.agent.session.prompt, (ctx) => {
          prompts.push(runtimeModels.get(ctx.params.sessionId) ?? 'hy4flash-free')
          return { stopReason: 'end_turn' as const }
        })

      const conn = AcpConnection.connect(inProcessTransport(app), {
        agentId: 'codebuddy',
        name: 'Codebuddy Code',
        traffic: () => {},
        account: () => {},
        ignored: () => {},
        log: () => {},
      })
      try {
        await conn.initialize('0.1.83')
        const opened = await conn.newSession('/repo')
        const result = await conn.prompt(opened.sessionId, [{ type: 'text', text: 'first' }])
        expect(result.stopReason).toBe('end_turn')
        expect(setAttempts).toBe(2)
        expect(prompts).toEqual(['hy4std'])
      } finally {
        conn.close()
      }
    }

    // 2. Persistent RPC failure blocks first prompt after one retry without calling session/prompt;
    // a subsequent manual retry syncs and sends the prompt with Hy4.
    {
      let setAttempts = 0
      const runtimeModels = new Map<string, string>()
      const prompts: string[] = []
      const app = agent({ name: 'codebuddy-fail-prompt' })
        .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1, agentCapabilities: {} }))
        .onRequest(methods.agent.session.new, () => ({
          sessionId: 'cb-fail-1',
          configOptions: makeConfig('hy4std'),
        }))
        .onRequest(methods.agent.session.setConfigOption, (ctx) => {
          setAttempts++
          if (setAttempts <= 2) {
            throw new RequestError(-32603, 'upstream model sync failed')
          }
          runtimeModels.set(ctx.params.sessionId, String(ctx.params.value))
          return { configOptions: makeConfig(String(ctx.params.value)) }
        })
        .onRequest(methods.agent.session.prompt, (ctx) => {
          prompts.push(runtimeModels.get(ctx.params.sessionId) ?? 'hy4flash-free')
          return { stopReason: 'end_turn' as const }
        })

      const conn = AcpConnection.connect(inProcessTransport(app), {
        agentId: 'codebuddy',
        name: 'Codebuddy Code',
        traffic: () => {},
        account: () => {},
        ignored: () => {},
        log: () => {},
      })
      try {
        await conn.initialize('0.1.83')
        const opened = await conn.newSession('/repo')
        await expect(
          conn.prompt(opened.sessionId, [{ type: 'text', text: 'first' }]),
        ).rejects.toMatchObject({
          kind: 'agent_error',
          message: expect.stringContaining('hy4std'),
        })
        expect(setAttempts).toBe(2)
        expect(prompts).toEqual([])

        // Manual retry now succeeds on attempt 3 and sends prompt with synced model.
        const retried = await conn.prompt(opened.sessionId, [{ type: 'text', text: 'first' }])
        expect(retried.stopReason).toBe('end_turn')
        expect(setAttempts).toBe(3)
        expect(prompts).toEqual(['hy4std'])
      } finally {
        conn.close()
      }
    }

    // 3. Method not found (-32601) is treated as unsupported without retrying and lets prompts proceed.
    {
      const calls: string[] = []
      const transport = rawJsonRpcTransport((method) => {
        calls.push(method)
        if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} }
        if (method === 'session/new') {
          return { sessionId: 'cb-unsupported-1', configOptions: makeConfig('hy4std') }
        }
        if (method === 'session/prompt') return { stopReason: 'end_turn' }
        throw { code: -32601, message: `Method not found: ${method}` }
      })
      const conn = AcpConnection.connect(transport, {
        agentId: 'codebuddy',
        name: 'Codebuddy Code',
        traffic: () => {},
        account: () => {},
        ignored: () => {},
        log: () => {},
      })
      try {
        await conn.initialize('0.1.83')
        const opened = await conn.newSession('/repo')
        calls.length = 0
        await conn.prompt(opened.sessionId, [{ type: 'text', text: 'first' }])
        await conn.prompt(opened.sessionId, [{ type: 'text', text: 'second' }])
        expect(calls).toEqual([
          'session/set_config_option',
          'session/set_model',
          'session/prompt',
          'session/prompt',
        ])
      } finally {
        conn.close()
      }
    }
  })

  it('reads output speed from the model calls CodeBuddy 2.184+ times itself (#9271)', async () => {
    // `usage_update` frames as 2.191.3 builds them: the provider's usage of one request, with its
    // attempts under `model_calls`.
    const frame = (messageId: string, usage: Record<string, unknown>) => ({
      sessionUpdate: 'usage_update' as const,
      used: 20_000,
      size: 200_000,
      _meta: { 'codebuddy.ai/requestId': 'r1', 'codebuddy.ai/messageId': messageId, usage },
    })
    const usage = (output: number, calls?: Record<string, unknown>[]) => ({
      prompt_tokens: 20_000,
      completion_tokens: output,
      total_tokens: 20_000 + output,
      credit: 0.12,
      ...(calls ? { model_calls: calls } : {}),
    })
    const toolStep = frame(
      'm1',
      usage(200, [
        {
          attempt_no: 1,
          duration_ms: 4_000,
          time_to_first_token_ms: 1_000,
          result: 'success',
          finish_reason: 'tool_calls',
          model: 'glm-5.3-flash',
          output_tokens: 200,
        },
      ]),
    )
    const retried = frame(
      'm2',
      usage(300, [
        { attempt_no: 1, duration_ms: 30_000, result: 'failed', model: 'glm-5.3-flash' },
        {
          attempt_no: 2,
          duration_ms: 6_000,
          time_to_first_token_ms: 2_000,
          result: 'success',
          finish_reason: 'stop',
          model: 'glm-5.3-flash',
          output_tokens: 300,
        },
      ]),
    )
    const unreadable = [
      // An older version, or a client that declared nothing.
      frame('m3', usage(400)),
      // Stopped before its usage came.
      frame('m4', usage(0, [{ attempt_no: 1, duration_ms: 5_000, result: 'cancelled' }])),
      // Its tokens or its time unknown.
      frame('m5', usage(400, [{ attempt_no: 1, duration_ms: 5_000, result: 'success' }])),
      frame('m6', usage(400, [{ attempt_no: 1, result: 'success', output_tokens: 400 }])),
    ]
    const turns = [
      [...unreadable, toolStep, toolStep, retried],
      [frame('m7', toolStep._meta.usage)],
      [frame('m8', toolStep._meta.usage)],
    ]

    let declared: unknown
    const app = agent()
      .onRequest(methods.agent.initialize, (ctx) => {
        declared = ctx.params.clientCapabilities?._meta
        return { protocolVersion: 1, agentCapabilities: { loadSession: true } }
      })
      .onRequest(methods.agent.session.new, () => ({ sessionId: 'cb-speed' }))
      .onRequest(methods.agent.session.prompt, async (ctx) => {
        for (const update of turns.shift() ?? []) {
          await ctx.client.notify(methods.client.session.update, {
            sessionId: ctx.params.sessionId,
            update,
          })
        }
        return { stopReason: 'end_turn' as const }
      })
    const connection = AcpConnection.connect(inProcessTransport(app), {
      agentId: 'codebuddy',
      name: 'Codebuddy Code',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    })
    try {
      await connection.initialize('0.1.96')
      expect(declared).toMatchObject(CODEBUDDY_CLIENT_META)
      expect(v2ClientCapabilities('codebuddy')._meta).toMatchObject(CODEBUDDY_CLIENT_META)
      expect(v1ClientCapabilities('codex')._meta).not.toHaveProperty(['codebuddy.ai'])

      const { sessionId } = await connection.newSession('/repo')
      let thread = makeThread(sessionId, 'codebuddy', '/repo')
      let replaying = false
      let cancelling = false
      const scope = newTurnScope()
      connection.register(sessionId, {
        context: () => ({
          thread,
          replaying,
          cancelling,
          scope,
          now: 5_000,
          nextId: () => 'e:1',
          sessionIdFor: () => null,
        }),
        apply: (out: MapperOutput) => {
          thread = applyPatches(thread, out.patches)
        },
        requestPermission: async () => 'cancelled',
        send: () => {},
        startMode: () => null,
      })

      // Two requests of one turn: the repeated report counts once, the failed attempt not at all.
      await connection.prompt(sessionId, [{ type: 'text', text: 'hi' }])
      const speed = thread.session.speed
      expect(speed).toMatchObject({
        last: { tokens: 300, ms: 6_000, firstTokenMs: 2_000 },
        recent: [{ rate: 50 }, { rate: 50 }],
        turn: { tokens: 500, ms: 10_000, requests: 2 },
        firstToken: { ms: 3_000, requests: 2 },
      })
      // Neither shown nor counted, any thinking of these calls is unknown.
      expect(speed?.last.streamedTokens).toBeUndefined()
      const thinking = {
        _meta: { usage: { ...retried._meta.usage, completion_thinking_tokens: 120 } },
      }
      expect(codebuddyCallSpeed(thinking, false)?.streamedTokens).toBe(180)
      expect(codebuddyCallSpeed(thinking, true)?.streamedTokens).toBe(300)

      // Neither a stopped turn nor replayed history adds a reading.
      cancelling = true
      await connection.prompt(sessionId, [{ type: 'text', text: 'stop' }])
      cancelling = false
      replaying = true
      await connection.prompt(sessionId, [{ type: 'text', text: 'replay' }])
      expect(thread.session.speed).toEqual(speed)
    } finally {
      connection.close()
    }
  })
})
