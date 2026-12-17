// Tests for CodeBuddy Code 2.188+ ACP tool call normalization (issue #3427).

import { agent, methods, type SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import { describe, expect, it } from 'vitest'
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
import { AcpConnection, inProcessTransport } from './connection'
import { fromCodebuddy, parseCodebuddyContextBreakdown } from './codebuddy-tools'
import {
  CODEBUDDY_NO_PERSIST_FLAG,
  hiddenRemoval,
  removesHiddenSessions,
  removesHiddenSessionsForVersion,
} from './hidden-sessions'
import { mapSessionUpdate } from './mapper'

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
})
