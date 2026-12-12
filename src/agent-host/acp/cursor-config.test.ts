// Cursor ACP 参数化模型选择器与思考强度适配测试：
// 覆盖 v1/v2 客户端能力声明（含多 profile `cursor~*`）、布尔类字符串下拉规范化、
// 多 `thought_level` 去重防冲突、线上下发值还原、`DualAcpConnection` 与 `AcpV2Connection` 全链路协议交互。

import {
  agent as v1Agent,
  methods as v1Methods,
  type AgentContext as V1AgentContext,
  type SessionUpdate as V1SessionUpdate,
} from '@agentclientprotocol/sdk/unstable'
import {
  agent as v2Agent,
  methods as v2Methods,
  PROTOCOL_VERSION as V2_PROTOCOL_VERSION,
  type AgentContext as V2AgentContext,
  type SessionConfigOption as V2SessionConfigOption,
} from '@agentclientprotocol/sdk/experimental/v2/unstable'
import { describe, expect, it } from 'vitest'
import {
  applyPatches,
  threadFromSnapshot,
  type AgentId,
  type ConfigOption,
  type ThreadState,
} from '@shared/thread'
import type { SessionTarget } from '../connection'
import { newTurnScope } from '../session-updates'
import {
  AcpConnection,
  inProcessTransport,
  v1ClientCapabilities,
  type AcpHooks,
} from './connection'
import {
  CURSOR_PARAMETERIZED_MODEL_PICKER_META,
  cursorModelsConfigOption,
  encodeCursorConfigValue,
  normalizeCursorConfig,
  parseCursorModelList,
  type CursorBooleanSelectEncoding,
} from './cursor-config'
import { DualAcpConnection } from './negotiate'
import { AcpV2Connection, v2ClientCapabilities } from './v2/connection'

function makeHooks(agentId: AgentId = 'cursor'): AcpHooks {
  return {
    agentId,
    name: 'Cursor',
    account: () => {},
    traffic: () => {},
    ignored: () => {},
    log: () => {},
  }
}

function makeTarget(initialConfig: ConfigOption[] = []) {
  let thread: ThreadState = threadFromSnapshot({
    session: {
      id: 'kettu-cursor-1',
      agentId: 'cursor',
      projectPath: '/repo',
      acpSessionId: 'cursor-s-1',
      status: 'ready',
      title: null,
      config: initialConfig,
      commands: [],
      usage: null,
      error: null,
      turnStartedAt: null,
      turnStartUsed: null,
      createdAt: 1,
      updatedAt: 1,
      parentId: null,
      origin: 'user',
      routine: null,
      subagent: null,
      queue: [],
      queuePaused: false,
    },
    entries: [],
    seq: 0,
  })
  const scope = newTurnScope()
  const target: SessionTarget = {
    context: () => ({
      thread,
      scope,
      nextId: () => 'id-1',
      now: 1,
      replaying: false,
      cancelling: false,
      sessionIdFor: () => null,
    }),
    apply: (output) => {
      if (output.patches.length > 0) {
        thread = applyPatches(thread, output.patches)
      }
    },
    requestPermission: async () => ({ optionId: 'allow' }),
    startMode: () => null,
    send: () => {},
  }
  return { target, thread: () => thread }
}

/** 模拟真实 Cursor CLI 在 `parameterizedModelPicker: true` 下返回的 `configOptions`。 */
function mockCursorV1Server() {
  let seenCapabilities: unknown = null
  let agentCtx: V1AgentContext | null = null
  const setConfigCalls: Array<{
    sessionId: string
    configId: string
    value: unknown
    type?: unknown
  }> = []

  const state: {
    mode: string
    model: string
    effort: string
    context: string
    fast: string
    thinking: string
  } = {
    mode: 'agent',
    model: 'claude-fable-5-2',
    effort: 'medium',
    context: '300k',
    fast: 'false',
    thinking: 'true',
  }

  const parameterizedMode = () =>
    (seenCapabilities as { _meta?: Record<string, unknown> } | null)?._meta?.[
      CURSOR_PARAMETERIZED_MODEL_PICKER_META
    ] === true

  const buildConfigOptions = () => {
    const modeOpt = {
      id: 'mode',
      name: 'Mode',
      category: 'mode' as const,
      type: 'select' as const,
      currentValue: state.mode,
      options: [
        { value: 'agent', name: 'Agent' },
        { value: 'plan', name: 'Plan' },
        { value: 'ask', name: 'Ask' },
      ],
    }
    if (!parameterizedMode()) {
      return [
        modeOpt,
        {
          id: 'model',
          name: 'Model',
          category: 'model' as const,
          type: 'select' as const,
          currentValue: 'claude-opus-5-5',
          options: [
            { value: 'claude-opus-5-5', name: 'claude-opus-5-5' },
            { value: 'claude-opus-5-5-thinking-high', name: 'claude-opus-5-5-thinking-high' },
          ],
        },
      ]
    }
    const modelOpt = {
      id: 'model',
      name: 'Model',
      category: 'model' as const,
      type: 'select' as const,
      currentValue: state.model,
      options: [
        { value: 'claude-fable-5-2', name: 'Claude Fable 5.2' },
        { value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
        { value: 'composer-2.5', name: 'Composer 2.5' },
      ],
    }
    if (state.model === 'claude-sonnet-4-6') {
      // 同时暴露布尔 thinking 与多档 effort，且均被 Cursor 标成 thought_level。
      return [
        modeOpt,
        modelOpt,
        {
          id: 'thinking',
          name: 'Thinking',
          category: 'thought_level' as const,
          type: 'select' as const,
          currentValue: state.thinking,
          options: [
            { value: 'false', name: 'Off' },
            { value: 'true', name: 'On' },
          ],
        },
        {
          id: 'effort',
          name: 'Effort',
          category: 'thought_level' as const,
          type: 'select' as const,
          currentValue: state.effort,
          options: [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
          ],
        },
      ]
    }
    if (state.model === 'composer-2.5') {
      return [
        modeOpt,
        modelOpt,
        {
          id: 'fast',
          name: 'Fast',
          category: 'model_config' as const,
          type: 'select' as const,
          currentValue: state.fast,
          options: [
            { value: 'false', name: 'Off' },
            { value: 'true', name: 'On' },
          ],
        },
      ]
    }
    return [
      modeOpt,
      modelOpt,
      {
        id: 'context',
        name: 'Context',
        category: 'model_config' as const,
        type: 'select' as const,
        currentValue: state.context,
        options: [
          { value: '300k', name: '300K' },
          { value: '1m', name: '1M' },
        ],
      },
      {
        id: 'effort',
        name: 'Effort',
        category: 'thought_level' as const,
        type: 'select' as const,
        currentValue: state.effort,
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
          { value: 'xhigh', name: 'Extra High' },
          { value: 'max', name: 'Max' },
        ],
      },
      {
        id: 'fast',
        name: 'Fast',
        category: 'model_config' as const,
        type: 'select' as const,
        currentValue: state.fast,
        options: [
          { value: 'false', name: 'Off' },
          { value: 'true', name: 'On' },
        ],
      },
    ]
  }

  const app = v1Agent({ name: 'cursor-test' })
    .onRequest(v1Methods.agent.initialize, (ctx) => {
      agentCtx = ctx.client
      seenCapabilities = ctx.params.clientCapabilities
      return {
        protocolVersion: 1,
        agentInfo: { name: 'cursor-agent', version: '2026.12.04' },
        agentCapabilities: { loadSession: true },
      }
    })
    .onRequest(v1Methods.agent.session.new, (ctx) => {
      agentCtx = ctx.client
      return {
        sessionId: 'cursor-s-1',
        configOptions: buildConfigOptions(),
      }
    })
    .onRequest(v1Methods.agent.session.setConfigOption, (ctx) => {
      const raw = ctx.params as {
        sessionId: string
        configId: string
        value: unknown
        type?: unknown
      }
      setConfigCalls.push({
        sessionId: raw.sessionId,
        configId: raw.configId,
        value: raw.value,
        type: raw.type,
      })
      // 模拟 Cursor v1 SDK Zod 校验：value 必须为字符串。
      if (typeof raw.value !== 'string') {
        throw new Error(`Invalid value type for ${raw.configId}: ${typeof raw.value}`)
      }
      if (raw.configId === 'model') state.model = raw.value
      else if (raw.configId === 'effort') state.effort = raw.value
      else if (raw.configId === 'context') state.context = raw.value
      else if (raw.configId === 'fast') state.fast = raw.value
      else if (raw.configId === 'thinking') state.thinking = raw.value
      else if (raw.configId === 'mode') state.mode = raw.value
      return { configOptions: buildConfigOptions() }
    })

  return {
    app,
    state,
    setConfigCalls,
    seenCapabilities: () => seenCapabilities,
    emitConfigUpdate: async (sessionId: string) => {
      const update: V1SessionUpdate = {
        sessionUpdate: 'config_option_update',
        configOptions: buildConfigOptions(),
      }
      await agentCtx?.notify(v1Methods.client.session.update, { sessionId, update })
    },
  }
}

describe('cursor clientCapabilities', () => {
  it('advertises parameterizedModelPicker for cursor and cursor profiles only', () => {
    for (const id of ['cursor', 'cursor~work'] as AgentId[]) {
      expect(v1ClientCapabilities(id)).toMatchObject({
        _meta: { [CURSOR_PARAMETERIZED_MODEL_PICKER_META]: true },
      })
      expect(v2ClientCapabilities(id)).toMatchObject({
        _meta: { [CURSOR_PARAMETERIZED_MODEL_PICKER_META]: true },
      })
    }
    for (const id of [undefined, 'codex', 'claude-code', 'goose', 'antigravity'] as const) {
      const v1Meta = v1ClientCapabilities(id)._meta as Record<string, unknown> | undefined
      const v2Meta = v2ClientCapabilities(id)._meta as Record<string, unknown> | undefined
      expect(v1Meta?.[CURSOR_PARAMETERIZED_MODEL_PICKER_META]).toBeUndefined()
      expect(v2Meta?.[CURSOR_PARAMETERIZED_MODEL_PICKER_META]).toBeUndefined()
    }
  })
})

describe('normalizeCursorConfig & encodeCursorConfigValue', () => {
  it('converts model_config false/true selects to booleans while leaving non-boolean selects intact', () => {
    const encodings = new Map<string, CursorBooleanSelectEncoding>()
    const normalized = normalizeCursorConfig(
      [
        {
          id: 'context',
          name: 'Context',
          category: 'model_config',
          type: 'select',
          value: '300k',
          choices: [
            { value: '300k', name: '300K' },
            { value: '1m', name: '1M' },
          ],
        },
        {
          id: 'fast',
          name: 'Fast',
          category: 'model_config',
          type: 'select',
          value: 'true',
          choices: [
            { value: 'false', name: 'Off' },
            { value: 'true', name: 'On' },
          ],
        },
      ],
      encodings,
    )

    expect(normalized).toEqual([
      {
        id: 'context',
        name: 'Context',
        category: 'model_config',
        type: 'select',
        value: '300k',
        choices: [
          { value: '300k', name: '300K' },
          { value: '1m', name: '1M' },
        ],
      },
      {
        id: 'fast',
        name: 'Fast',
        category: 'model_config',
        type: 'boolean',
        value: true,
      },
    ])
    expect(encodings.get('fast')).toEqual({ trueValue: 'true', falseValue: 'false' })
    expect(encodeCursorConfigValue('fast', true, encodings)).toBe('true')
    expect(encodeCursorConfigValue('fast', false, encodings)).toBe('false')
    expect(encodeCursorConfigValue('fast', 'true', encodings)).toBe('true')
  })

  it('keeps multi-level effort as sole thought_level and demotes boolean thinking regardless of order', () => {
    const thinking: ConfigOption = {
      id: 'thinking',
      name: 'Thinking',
      category: 'thought_level',
      type: 'select',
      value: 'true',
      choices: [
        { value: 'false', name: 'Off' },
        { value: 'true', name: 'On' },
      ],
    }
    const effort: ConfigOption = {
      id: 'effort',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      value: 'medium',
      choices: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    }

    for (const input of [
      [thinking, effort],
      [effort, thinking],
    ]) {
      const encodings = new Map<string, CursorBooleanSelectEncoding>()
      const out = normalizeCursorConfig(input, encodings)
      expect(out.filter((o) => o.category === 'thought_level')).toEqual([effort])
      expect(out.find((o) => o.id === 'thinking')).toEqual({
        id: 'thinking',
        name: 'Thinking',
        category: 'model_config',
        type: 'boolean',
        value: true,
      })
      expect(encodings.has('thinking')).toBe(true)
    }
  })

  it('preserves a sole boolean thinking option as thought_level when no effort ladder exists', () => {
    const thinking: ConfigOption = {
      id: 'thinking',
      name: 'Thinking',
      category: 'thought_level',
      type: 'select',
      value: 'false',
      choices: [
        { value: 'false', name: 'Off' },
        { value: 'true', name: 'On' },
      ],
    }
    const encodings = new Map<string, CursorBooleanSelectEncoding>()
    expect(normalizeCursorConfig([thinking], encodings)).toEqual([thinking])
    expect(encodings.size).toBe(0)
  })

  it('falls back to string encoding for v1 boolean values even before option cache populates', () => {
    expect(encodeCursorConfigValue('fast', true, new Map(), { fallbackString: true })).toBe('true')
    expect(encodeCursorConfigValue('fast', false, new Map(), { fallbackString: true })).toBe(
      'false',
    )
    expect(encodeCursorConfigValue('fast', true, new Map(), { fallbackString: false })).toBe(true)
  })
})

describe('Cursor ACP v1 / DualAcpConnection end-to-end', () => {
  it('negotiates parameterized mode, exposes effort/context/fast, and encodes boolean toggles as strings', async () => {
    const server = mockCursorV1Server()
    const conn = DualAcpConnection.connect(inProcessTransport(server.app), makeHooks('cursor~work'))
    const init = await conn.initialize('0.1.60')
    expect(init.protocolVersion).toBe(1)
    expect(server.seenCapabilities()).toMatchObject({
      _meta: { [CURSOR_PARAMETERIZED_MODEL_PICKER_META]: true },
    })

    const opened = await conn.newSession('/repo')
    expect(opened.config.find((o) => o.id === 'model')).toMatchObject({
      category: 'model',
      type: 'select',
      value: 'claude-fable-5-2',
    })
    expect(opened.config.find((o) => o.id === 'effort')).toMatchObject({
      category: 'thought_level',
      type: 'select',
      value: 'medium',
    })
    expect(opened.config.find((o) => o.id === 'context')).toMatchObject({
      category: 'model_config',
      type: 'select',
      value: '300k',
    })
    expect(opened.config.find((o) => o.id === 'fast')).toEqual({
      id: 'fast',
      name: 'Fast',
      category: 'model_config',
      type: 'boolean',
      value: false,
    })

    // 切换思考强度、上下文窗口与 Fast 开关。
    const afterEffort = await conn.setConfigOption(opened.sessionId, 'effort', 'xhigh')
    expect(afterEffort.find((o) => o.id === 'effort')?.value).toBe('xhigh')

    const afterContext = await conn.setConfigOption(opened.sessionId, 'context', '1m')
    expect(afterContext.find((o) => o.id === 'context')?.value).toBe('1m')

    const afterFast = await conn.setConfigOption(opened.sessionId, 'fast', true)
    expect(afterFast.find((o) => o.id === 'fast')).toEqual({
      id: 'fast',
      name: 'Fast',
      category: 'model_config',
      type: 'boolean',
      value: true,
    })
    expect(server.setConfigCalls.at(-1)).toEqual({
      sessionId: opened.sessionId,
      configId: 'fast',
      value: 'true',
      type: undefined,
    })

    // 切到同时带有 thinking（布尔）与 effort（多档）的模型：保留 effort 为唯一 thought_level，thinking 转为布尔开关。
    const sonnetConfig = await conn.setConfigOption(opened.sessionId, 'model', 'claude-sonnet-4-6')
    expect(sonnetConfig.filter((o) => o.category === 'thought_level').map((o) => o.id)).toEqual([
      'effort',
    ])
    expect(sonnetConfig.find((o) => o.id === 'thinking')).toEqual({
      id: 'thinking',
      name: 'Thinking',
      category: 'model_config',
      type: 'boolean',
      value: true,
    })

    const afterThinkingOff = await conn.setConfigOption(opened.sessionId, 'thinking', false)
    expect(afterThinkingOff.find((o) => o.id === 'thinking')?.value).toBe(false)
    expect(server.setConfigCalls.at(-1)).toMatchObject({
      configId: 'thinking',
      value: 'false',
    })

    // 切到无 thought_level 的模型时清空 thought_level。
    const composerConfig = await conn.setConfigOption(opened.sessionId, 'model', 'composer-2.5')
    expect(composerConfig.find((o) => o.category === 'thought_level')).toBeUndefined()
    expect(composerConfig.find((o) => o.id === 'fast')).toMatchObject({
      type: 'boolean',
      value: true,
    })

    // 服务端主动推送 config_option_update 时同样应用 Cursor 规范化。
    const state = makeTarget(composerConfig)
    conn.register(opened.sessionId, state.target)
    server.state.model = 'claude-sonnet-4-6'
    server.state.thinking = 'true'
    await server.emitConfigUpdate(opened.sessionId)
    await new Promise((r) => setTimeout(r, 20))
    const pushedConfig = state.thread().session.config
    expect(pushedConfig.filter((o) => o.category === 'thought_level').map((o) => o.id)).toEqual([
      'effort',
    ])
    expect(pushedConfig.find((o) => o.id === 'thinking')).toEqual({
      id: 'thinking',
      name: 'Thinking',
      category: 'model_config',
      type: 'boolean',
      value: true,
    })

    conn.close()
  })

  it('also advertises parameterizedModelPicker when using AcpConnection directly', async () => {
    const server = mockCursorV1Server()
    const conn = AcpConnection.connect(inProcessTransport(server.app), makeHooks('cursor'))
    await conn.initialize('0.1.60')
    expect(server.seenCapabilities()).toMatchObject({
      _meta: { [CURSOR_PARAMETERIZED_MODEL_PICKER_META]: true },
    })
    const opened = await conn.newSession('/repo')
    expect(opened.config.find((o) => o.category === 'thought_level')?.id).toBe('effort')
    conn.close()
  })
})

describe('parseCursorModelList & cursorModelsConfigOption', () => {
  it('parses ANSI-colored output, spinner rewrites, headers, tips, and current/default markers', () => {
    const raw = [
      '\u001b[2KLoading models...\rAvailable models',
      '',
      '\u001b[32mauto\u001b[0m - Auto (default)',
      'composer-2-fast - Composer 2 Fast (current)',
      'claude-4.5-opus-high-thinking - Claude 4.5 Opus (Thinking) (High)',
      'gpt-5.3-codex - GPT-5.3 Codex (current, default)',
      'composer-2-fast - Composer 2 Fast',
      '',
      'Tip: use --model <id> to select a model.',
    ].join('\r\n')

    const parsed = parseCursorModelList(raw)
    expect(parsed).toEqual([
      { id: 'auto', name: 'Auto', current: false, default: true },
      { id: 'composer-2-fast', name: 'Composer 2 Fast', current: true, default: false },
      {
        id: 'claude-4.5-opus-high-thinking',
        name: 'Claude 4.5 Opus (Thinking) (High)',
        current: false,
        default: false,
      },
      { id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex', current: true, default: true },
    ])

    const option = cursorModelsConfigOption(parsed)
    expect(option).toEqual({
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'composer-2-fast',
      choices: [
        { value: 'auto', name: 'Auto' },
        { value: 'composer-2-fast', name: 'Composer 2 Fast' },
        { value: 'claude-4.5-opus-high-thinking', name: 'Claude 4.5 Opus (Thinking) (High)' },
        { value: 'gpt-5.3-codex', name: 'GPT-5.3 Codex' },
      ],
    })
  })

  it('prefers default when no current marker is present and returns null on empty output', () => {
    const parsed = parseCursorModelList(
      'claude-4.5-sonnet - Claude 4.5 Sonnet\nauto - Auto (default)\n',
    )
    expect(cursorModelsConfigOption(parsed)?.value).toBe('auto')
    expect(parseCursorModelList('Available models\nTip: sign in first')).toEqual([])
    expect(cursorModelsConfigOption([])).toBeNull()
  })
})

describe('Cursor ACP v2 end-to-end', () => {
  it('advertises parameterizedModelPicker, normalizes options, and restores tracked boolean select values as id', async () => {
    let seenCapabilities: unknown = null
    const ctxHolder: { client: V2AgentContext | null } = { client: null }
    const setCalls: unknown[] = []
    let fastValue = 'false'

    const options = (): V2SessionConfigOption[] => [
      {
        configId: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'claude-fable-5-2',
        options: [{ value: 'claude-fable-5-2', name: 'Claude Fable 5.2' }],
      },
      {
        configId: 'effort',
        name: 'Effort',
        category: 'thought_level',
        type: 'select',
        currentValue: 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
        ],
      },
      {
        configId: 'fast',
        name: 'Fast',
        category: 'model_config',
        type: 'select',
        currentValue: fastValue,
        options: [
          { value: 'false', name: 'Off' },
          { value: 'true', name: 'On' },
        ],
      },
    ]

    const app = v2Agent({ name: 'cursor-v2-test' })
      .onRequest(v2Methods.agent.initialize, (ctx) => {
        ctxHolder.client = ctx.client
        seenCapabilities = ctx.params.capabilities
        return {
          protocolVersion: V2_PROTOCOL_VERSION,
          info: { name: 'cursor-v2', version: '2026.12.04' },
          capabilities: { session: {} },
        }
      })
      .onRequest(v2Methods.agent.session.new, (ctx) => {
        ctxHolder.client = ctx.client
        return { sessionId: 'v2-cursor-1', configOptions: options() }
      })
      .onRequest(v2Methods.agent.session.setConfigOption, (ctx) => {
        setCalls.push(ctx.params)
        if (
          ctx.params.configId === 'fast' &&
          ctx.params.type === 'id' &&
          typeof ctx.params.value === 'string'
        ) {
          fastValue = ctx.params.value
        }
        return { configOptions: options() }
      })

    const conn = AcpV2Connection.connect(inProcessTransport(app), makeHooks('cursor'))
    await conn.initialize('0.1.60')
    expect(seenCapabilities).toMatchObject({
      _meta: { [CURSOR_PARAMETERIZED_MODEL_PICKER_META]: true },
    })

    const opened = await conn.newSession('/repo')
    expect(opened.config.find((o) => o.id === 'fast')).toEqual({
      id: 'fast',
      name: 'Fast',
      category: 'model_config',
      type: 'boolean',
      value: false,
    })

    const updated = await conn.setConfigOption(opened.sessionId, 'fast', true)
    expect(updated.find((o) => o.id === 'fast')?.value).toBe(true)
    expect(setCalls[0]).toEqual({
      sessionId: opened.sessionId,
      configId: 'fast',
      type: 'id',
      value: 'true',
    })

    const state = makeTarget(updated)
    conn.register(opened.sessionId, state.target)
    fastValue = 'false'
    await ctxHolder.client?.notify(v2Methods.client.session.update, {
      sessionId: opened.sessionId,
      update: {
        sessionUpdate: 'config_option_update',
        configOptions: options(),
      },
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(state.thread().session.config.find((o) => o.id === 'fast')).toEqual({
      id: 'fast',
      name: 'Fast',
      category: 'model_config',
      type: 'boolean',
      value: false,
    })

    conn.close()
  })
})

describe('parseCursorModelList & cursorModelsConfigOption', () => {
  it('parses ANSI-colored output, spinner rewrites, headers, tips, and current/default markers', () => {
    const raw = [
      '\u001b[2KLoading models...\rAvailable models',
      '',
      '\u001b[32mauto\u001b[0m - Auto (default)',
      'composer-2-fast - Composer 2 Fast (current)',
      'claude-4.5-opus-high-thinking - Claude 4.5 Opus (Thinking) (High)',
      'gpt-5.3-codex - GPT-5.3 Codex (current, default)',
      'composer-2-fast - Composer 2 Fast',
      '',
      'Tip: use --model <id> to select a model.',
    ].join('\r\n')

    const parsed = parseCursorModelList(raw)
    expect(parsed).toEqual([
      { id: 'auto', name: 'Auto', current: false, default: true },
      { id: 'composer-2-fast', name: 'Composer 2 Fast', current: true, default: false },
      {
        id: 'claude-4.5-opus-high-thinking',
        name: 'Claude 4.5 Opus (Thinking) (High)',
        current: false,
        default: false,
      },
      { id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex', current: true, default: true },
    ])

    const option = cursorModelsConfigOption(parsed)
    expect(option).toEqual({
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'composer-2-fast',
      choices: [
        { value: 'auto', name: 'Auto' },
        { value: 'composer-2-fast', name: 'Composer 2 Fast' },
        { value: 'claude-4.5-opus-high-thinking', name: 'Claude 4.5 Opus (Thinking) (High)' },
        { value: 'gpt-5.3-codex', name: 'GPT-5.3 Codex' },
      ],
    })
  })

  it('prefers default when no current marker is present and returns null on empty output', () => {
    const parsed = parseCursorModelList(
      'claude-4.5-sonnet - Claude 4.5 Sonnet\nauto - Auto (default)\n',
    )
    expect(cursorModelsConfigOption(parsed)?.value).toBe('auto')
    expect(parseCursorModelList('Available models\nTip: sign in first')).toEqual([])
    expect(cursorModelsConfigOption([])).toBeNull()
  })
})
