// Grok ACP 权限模式托管测试：覆盖四档模式合成、按会话隔离的 `_x.ai/yolo_mode_changed`
// 通知、Plan 模式协同、模型切换保留模式、旧版 Full access 请求兜底（含 PLUG-7）与原生兼容。

import {
  agent,
  methods,
  RequestError,
  type AgentContext,
  type SessionUpdate,
} from '@agentclientprotocol/sdk/unstable'
import { describe, expect, it, vi } from 'vitest'
import {
  applyPatches,
  threadFromSnapshot,
  type ConfigOption,
  type ThreadState,
} from '@shared/thread'
import {
  type ConnectionHooks,
  type PermissionAnswer,
  type PermissionRequest,
  type SessionTarget,
} from '../connection'
import { newTurnScope } from '../session-updates'
import { AcpConnection, inProcessTransport } from './connection'
import {
  GROK_AUTO_MODE,
  GROK_DEFAULT_MODE,
  GROK_DEFAULT_YOLO_META,
  GROK_FULL_ACCESS_MODE,
  GROK_MODE_OPTION,
  GROK_PLAN_MODE,
  GROK_YOLO_NOTIFY_METHOD,
  grokYoloNotification,
  hasNativeGrokFullMode,
  withGrokMode,
} from './grok-access'

/** 模拟真实 Grok CLI 返回的配置项（仅含 model 与 reasoning_effort，无 mode）。 */
function grokRawConfigOptions(model = 'grok-4.6', effort = 'high') {
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model' as const,
      type: 'select' as const,
      currentValue: model,
      options: [
        { value: 'grok-4.6', name: 'Grok 4.6' },
        { value: 'grok-4.7', name: 'Grok 4.7' },
      ],
    },
    {
      id: 'reasoning_effort',
      name: 'Reasoning Effort',
      category: 'thought_level' as const,
      type: 'select' as const,
      currentValue: effort,
      options: [
        { value: 'high', name: 'High' },
        { value: 'low', name: 'Low' },
      ],
    },
  ]
}

interface MockGrokOptions {
  /** 是否模拟未来新版 Grok 原生返回含 Full access 的 mode 配置项。 */
  nativeFullMode?: boolean
  /** 模拟 `session/set_mode` 报错。 */
  failSetMode?: boolean
  /** 模拟 `session/set_mode` 成功前同步推送 `current_mode_update`。 */
  emitModeUpdateOnSetMode?: boolean
}

function connectGrok(opts: MockGrokOptions = {}) {
  const yoloNotifications: unknown[] = []
  const setModes: { sessionId: string; modeId: string }[] = []
  const setConfigs: { sessionId: string; configId: string; value: unknown }[] = []
  const openedMeta: { method: string; meta: unknown }[] = []
  let agentCtx: AgentContext | null = null
  let next = 0

  const baseOptions = (model = 'grok-4.6') => {
    const list = grokRawConfigOptions(model)
    if (!opts.nativeFullMode) return list
    return [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode' as const,
        type: 'select' as const,
        currentValue: 'default',
        options: [
          { value: 'default', name: 'Default' },
          { value: 'bypassPermissions', name: 'Full access' },
        ],
      },
      ...list,
    ]
  }

  const app = agent({ name: 'grok-test' })
    .onRequest(methods.agent.initialize, (ctx) => {
      agentCtx = ctx.client
      return {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, close: {}, fork: {} },
        },
        _meta: { agentVersion: '1.0.98' },
      }
    })
    .onRequest(methods.agent.session.new, (ctx) => {
      agentCtx = ctx.client
      openedMeta.push({ method: 'new', meta: ctx.params._meta })
      return {
        sessionId: `grok-s-${++next}`,
        configOptions: baseOptions(),
      }
    })
    .onRequest(methods.agent.session.load, (ctx) => {
      agentCtx = ctx.client
      openedMeta.push({ method: 'load', meta: ctx.params._meta })
      return {
        configOptions: baseOptions(),
      }
    })
    .onRequest(methods.agent.session.resume, (ctx) => {
      agentCtx = ctx.client
      openedMeta.push({ method: 'resume', meta: ctx.params._meta })
      return {
        configOptions: baseOptions(),
      }
    })
    .onRequest(methods.agent.session.fork, (ctx) => {
      agentCtx = ctx.client
      openedMeta.push({ method: 'fork', meta: ctx.params._meta })
      return {
        sessionId: `grok-s-${++next}`,
        configOptions: baseOptions(),
      }
    })
    .onRequest(methods.agent.session.setMode, async (ctx) => {
      setModes.push({ sessionId: ctx.params.sessionId, modeId: ctx.params.modeId })
      if (opts.failSetMode) {
        throw RequestError.invalidParams('mode unsupported')
      }
      if (opts.emitModeUpdateOnSetMode) {
        await ctx.client.notify(methods.client.session.update, {
          sessionId: ctx.params.sessionId,
          update: {
            sessionUpdate: 'current_mode_update',
            currentModeId: ctx.params.modeId,
          },
        })
      }
      return {}
    })
    .onRequest(methods.agent.session.setConfigOption, (ctx) => {
      setConfigs.push({
        sessionId: ctx.params.sessionId,
        configId: ctx.params.configId,
        value: ctx.params.value,
      })
      const model = ctx.params.configId === 'model' ? String(ctx.params.value) : 'grok-4.6'
      return { configOptions: baseOptions(model) }
    })
    .onNotification(
      GROK_YOLO_NOTIFY_METHOD,
      (params: unknown) => params,
      (ctx) => {
        yoloNotifications.push(ctx.params)
      },
    )

  const hooks: ConnectionHooks = {
    traffic: () => {},
    account: () => {},
    ignored: () => {},
    log: () => {},
  }
  const connection = AcpConnection.connect(inProcessTransport(app), {
    ...hooks,
    agentId: 'grok',
    name: 'Grok',
  })

  return {
    connection,
    yoloNotifications,
    setModes,
    setConfigs,
    openedMeta,
    emitUpdate: async (sessionId: string, update: SessionUpdate) => {
      await agentCtx!.notify(methods.client.session.update, { sessionId, update })
    },
    requestPermission: async (sessionId: string) =>
      agentCtx!.request(methods.client.session.requestPermission, {
        sessionId,
        toolCall: {
          toolCallId: 'tc-1',
          kind: 'execute',
          title: 'Execute `echo hi`',
        },
        options: [
          { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
        ],
      }),
  }
}

/** 构造用于接收补丁与权限请求的轻量 SessionTarget。 */
function makeTarget(
  initialConfig: ConfigOption[],
  options?: {
    onPermission?: (req: PermissionRequest) => Promise<PermissionAnswer>
    onPluginCheck?: (req: PermissionRequest) => Promise<PermissionAnswer | null>
  },
) {
  let thread: ThreadState = threadFromSnapshot({
    session: {
      id: 'kettu-s-1',
      agentId: 'grok',
      acpSessionId: 'grok-s-1',
      projectPath: '/repo',
      title: null,
      status: 'running',
      createdAt: 0,
      updatedAt: 0,
      config: initialConfig,
      commands: [],
      usage: null,
      error: null,
      turnStartedAt: null,
      turnStartUsed: null,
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
  const asked: PermissionRequest[] = []
  let seq = 0
  const target: SessionTarget = {
    context: () => ({
      thread,
      replaying: false,
      cancelling: false,
      scope: newTurnScope(),
      nextId: () => `e-${++seq}`,
      now: 1,
      sessionIdFor: (id) => id,
    }),
    apply: (out) => {
      if (out.patches.length > 0) {
        thread = applyPatches(thread, out.patches)
      }
    },
    requestPermission: async (req) => {
      asked.push(req)
      if (options?.onPermission) return options.onPermission(req)
      return { optionId: 'allow' }
    },
    ...(options?.onPluginCheck
      ? {
          hasPermissionPlugins: () => true,
          checkPermissionPlugin: options.onPluginCheck,
        }
      : {}),
    startMode: () => null,
    send: () => {},
  }
  return {
    target,
    asked,
    config: () => thread.session.config,
    setConfig: (config: ConfigOption[]) => {
      thread = applyPatches(thread, [{ op: 'session.update', changes: { config } }])
    },
  }
}

function modeValue(config: readonly ConfigOption[]): string | boolean | undefined {
  return config.find((o) => o.id === GROK_MODE_OPTION)?.value
}

describe('grok-access 纯函数', () => {
  it('构造各权限模式对应的 _x.ai/yolo_mode_changed 载荷', () => {
    expect(grokYoloNotification('s-1', GROK_DEFAULT_MODE)).toEqual({
      sessionId: 's-1',
      yolo_mode: false,
      auto_mode: false,
    })
    expect(grokYoloNotification('s-1', GROK_AUTO_MODE)).toEqual({
      sessionId: 's-1',
      yolo_mode: false,
      auto_mode: true,
    })
    expect(grokYoloNotification('s-1', GROK_PLAN_MODE)).toEqual({
      sessionId: 's-1',
      yolo_mode: false,
      auto_mode: false,
    })
    expect(grokYoloNotification('s-1', GROK_FULL_ACCESS_MODE)).toEqual({
      sessionId: 's-1',
      yolo_mode: true,
      auto_mode: false,
    })
  })

  it('在缺少 mode 选项时补齐四档模式，已有原生完全访问选项时直接透传', () => {
    const base: ConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'grok-4.6',
        choices: [{ value: 'grok-4.6', name: 'Grok 4.6' }],
      },
    ]
    const merged = withGrokMode(base, GROK_FULL_ACCESS_MODE)
    expect(merged[0]?.id).toBe(GROK_MODE_OPTION)
    expect(merged[0]?.category).toBe('mode')
    expect(merged[0]?.value).toBe(GROK_FULL_ACCESS_MODE)
    expect(merged[0]?.choices?.map((c) => c.value)).toEqual([
      'default',
      'auto',
      'plan',
      'bypassPermissions',
    ])
    expect(merged[1]?.id).toBe('model')

    const native: ConfigOption[] = [
      {
        id: 'mode',
        name: 'Upstream Mode',
        category: 'mode',
        type: 'select',
        value: 'default',
        choices: [
          { value: 'default', name: 'Default' },
          { value: 'bypassPermissions', name: 'Bypass' },
        ],
      },
    ]
    expect(hasNativeGrokFullMode(native)).toBe(true)
    expect(hasNativeGrokFullMode(base)).toBe(false)
    // 对已含托管模式的列表再次调用 withGrokMode 时必须能更新当前值。
    const switched = withGrokMode(merged, GROK_AUTO_MODE)
    expect(switched[0]?.value).toBe(GROK_AUTO_MODE)
  })
})

describe('AcpConnection 对 Grok 权限模式的托管', () => {
  it('新建会话默认暴露四档模式并同步初始状态，隐藏会话不发送通知', async () => {
    const mock = connectGrok()
    await mock.connection.initialize('0.1.54')

    const opened = await mock.connection.newSession('/repo')
    expect(modeValue(opened.config)).toBe(GROK_DEFAULT_MODE)
    expect(
      opened.config.find((o) => o.id === GROK_MODE_OPTION)?.choices?.map((c) => c.value),
    ).toEqual(['default', 'auto', 'plan', 'bypassPermissions'])
    expect(mock.yoloNotifications).toEqual([
      { sessionId: opened.sessionId, yolo_mode: false, auto_mode: false },
    ])

    const hidden = await mock.connection.newSession('/repo', { hidden: 'limits', fullAccess: true })
    expect(modeValue(hidden.config)).toBe(GROK_DEFAULT_MODE)
    expect(mock.yoloNotifications).toHaveLength(1)
    mock.connection.close()
  })

  it('以 fullAccess 打开/加载/恢复会话时直入完全访问并发送隔离通知与 _meta', async () => {
    const mock = connectGrok()
    await mock.connection.initialize('0.1.54')

    const created = await mock.connection.newSession('/repo', { fullAccess: true })
    expect(modeValue(created.config)).toBe(GROK_FULL_ACCESS_MODE)
    expect(mock.openedMeta.at(-1)).toEqual({
      method: 'new',
      meta: { [GROK_DEFAULT_YOLO_META]: true },
    })
    expect(mock.yoloNotifications.at(-1)).toEqual({
      sessionId: created.sessionId,
      yolo_mode: true,
      auto_mode: false,
    })

    const loaded = await mock.connection.loadSession(created.sessionId, '/repo', {
      fullAccess: true,
    })
    expect(modeValue(loaded.config)).toBe(GROK_FULL_ACCESS_MODE)
    expect(mock.openedMeta.at(-1)).toEqual({
      method: 'load',
      meta: { [GROK_DEFAULT_YOLO_META]: true },
    })
    expect(mock.yoloNotifications.at(-1)).toEqual({
      sessionId: created.sessionId,
      yolo_mode: true,
      auto_mode: false,
    })

    const resumed = await mock.connection.resumeSession(created.sessionId, '/repo', {
      fullAccess: true,
    })
    expect(modeValue(resumed.config)).toBe(GROK_FULL_ACCESS_MODE)
    expect(mock.openedMeta.at(-1)).toEqual({
      method: 'resume',
      meta: { [GROK_DEFAULT_YOLO_META]: true },
    })
    expect(mock.yoloNotifications.at(-1)).toEqual({
      sessionId: created.sessionId,
      yolo_mode: true,
      auto_mode: false,
    })

    mock.connection.close()
  })

  it('实时切换 default / auto / bypassPermissions 仅发单会话通知，切换模型与服务端更新均保留模式', async () => {
    const mock = connectGrok()
    await mock.connection.initialize('0.1.54')

    const s1 = await mock.connection.newSession('/repo')
    const s2 = await mock.connection.newSession('/repo')
    const t1 = makeTarget(s1.config)
    const t2 = makeTarget(s2.config)
    mock.connection.register(s1.sessionId, t1.target)
    mock.connection.register(s2.sessionId, t2.target)
    mock.yoloNotifications.length = 0

    // 仅 s1 切换到 Auto 与完全访问，s2 保持默认互不干扰。
    const autoCfg = await mock.connection.setConfigOption(s1.sessionId, 'mode', GROK_AUTO_MODE)
    t1.setConfig(autoCfg)
    expect(modeValue(autoCfg)).toBe(GROK_AUTO_MODE)
    expect(mock.setConfigs).toEqual([])
    expect(mock.yoloNotifications.at(-1)).toEqual({
      sessionId: s1.sessionId,
      yolo_mode: false,
      auto_mode: true,
    })

    const fullCfg = await mock.connection.setConfigOption(
      s1.sessionId,
      'mode',
      GROK_FULL_ACCESS_MODE,
    )
    t1.setConfig(fullCfg)
    expect(modeValue(fullCfg)).toBe(GROK_FULL_ACCESS_MODE)
    expect(modeValue(t2.config())).toBe(GROK_DEFAULT_MODE)
    expect(mock.yoloNotifications.at(-1)).toEqual({
      sessionId: s1.sessionId,
      yolo_mode: true,
      auto_mode: false,
    })

    // 切换模型时 Grok 响应只带 model 与 reasoning_effort，Kettu 须继续保留 bypassPermissions。
    const modelCfg = await mock.connection.setConfigOption(s1.sessionId, 'model', 'grok-4.7')
    t1.setConfig(modelCfg)
    expect(mock.setConfigs).toEqual([
      { sessionId: s1.sessionId, configId: 'model', value: 'grok-4.7' },
    ])
    expect(modeValue(modelCfg)).toBe(GROK_FULL_ACCESS_MODE)
    expect(modelCfg.find((o) => o.id === 'model')?.value).toBe('grok-4.7')

    // 服务端推送仅含模型与推理强度的 config_option_update 时也不得冲掉托管模式。
    await mock.emitUpdate(s1.sessionId, {
      sessionUpdate: 'config_option_update',
      configOptions: grokRawConfigOptions('grok-4.7', 'low'),
    })
    await vi.waitFor(() => {
      expect(t1.config().find((o) => o.id === 'reasoning_effort')?.value).toBe('low')
    })
    expect(modeValue(t1.config())).toBe(GROK_FULL_ACCESS_MODE)

    mock.connection.close()
  })

  it('进出 Plan 模式正确联动 session/set_mode 与扩展通知，且屏蔽中间态 current_mode_update 抖动', async () => {
    const mock = connectGrok({ emitModeUpdateOnSetMode: true })
    await mock.connection.initialize('0.1.54')

    const opened = await mock.connection.newSession('/repo', { fullAccess: true })
    const target = makeTarget(opened.config)
    mock.connection.register(opened.sessionId, target.target)
    mock.yoloNotifications.length = 0

    // 从完全访问进入 Plan：先关闭 yolo，再调用 session/set_mode("plan")。
    const planCfg = await mock.connection.setConfigOption(opened.sessionId, 'mode', GROK_PLAN_MODE)
    target.setConfig(planCfg)
    expect(modeValue(planCfg)).toBe(GROK_PLAN_MODE)
    expect(mock.setModes).toEqual([{ sessionId: opened.sessionId, modeId: 'plan' }])
    expect(mock.yoloNotifications).toEqual([
      { sessionId: opened.sessionId, yolo_mode: false, auto_mode: false },
    ])

    // 从 Plan 切回完全访问：先退出 Plan（set_mode("default")），即便服务端同步推送
    // current_mode_update: "default" 也不应将目标态刷回 default，随后重新打开 yolo。
    mock.yoloNotifications.length = 0
    const backFull = await mock.connection.setConfigOption(
      opened.sessionId,
      'mode',
      GROK_FULL_ACCESS_MODE,
    )
    target.setConfig(backFull)
    expect(modeValue(backFull)).toBe(GROK_FULL_ACCESS_MODE)
    expect(modeValue(target.config())).toBe(GROK_FULL_ACCESS_MODE)
    expect(mock.setModes.at(-1)).toEqual({ sessionId: opened.sessionId, modeId: 'default' })
    expect(mock.yoloNotifications).toEqual([
      { sessionId: opened.sessionId, yolo_mode: true, auto_mode: false },
    ])

    mock.connection.close()
  })

  it('进入 Plan 模式失败时自动回滚原有完全访问通知并向上抛错', async () => {
    const mock = connectGrok({ failSetMode: true })
    await mock.connection.initialize('0.1.54')

    const opened = await mock.connection.newSession('/repo', { fullAccess: true })
    const target = makeTarget(opened.config)
    mock.connection.register(opened.sessionId, target.target)
    mock.yoloNotifications.length = 0

    await expect(
      mock.connection.setConfigOption(opened.sessionId, 'mode', GROK_PLAN_MODE),
    ).rejects.toThrow(/Invalid params/)

    // 失败后应补发一次还原通知，恢复 yolo_mode: true。
    expect(mock.yoloNotifications).toEqual([
      { sessionId: opened.sessionId, yolo_mode: false, auto_mode: false },
      { sessionId: opened.sessionId, yolo_mode: true, auto_mode: false },
    ])

    mock.connection.close()
  })

  it('模型自主进出 Plan 模式时自动记录并在退出后还原先前权限模式', async () => {
    const mock = connectGrok()
    await mock.connection.initialize('0.1.54')

    const opened = await mock.connection.newSession('/repo', { fullAccess: true })
    const target = makeTarget(opened.config)
    mock.connection.register(opened.sessionId, target.target)
    mock.yoloNotifications.length = 0

    // 模型主动进入 Plan 模式。
    await mock.emitUpdate(opened.sessionId, {
      sessionUpdate: 'current_mode_update',
      currentModeId: 'plan',
    })
    await vi.waitFor(() => {
      expect(modeValue(target.config())).toBe(GROK_PLAN_MODE)
    })

    // 模型主动退出 Plan 模式（服务端发回 agent / default），自动还原进入前的 bypassPermissions。
    await mock.emitUpdate(opened.sessionId, {
      sessionUpdate: 'current_mode_update',
      currentModeId: 'agent',
    })
    await vi.waitFor(() => {
      expect(modeValue(target.config())).toBe(GROK_FULL_ACCESS_MODE)
      expect(mock.yoloNotifications.at(-1)).toEqual({
        sessionId: opened.sessionId,
        yolo_mode: true,
        auto_mode: false,
      })
    })

    mock.connection.close()
  })

  it('完全访问兜底自动放行旧版 CLI 残留的权限请求，同时严格遵守 PLUG-7 插件拒绝', async () => {
    const mock = connectGrok()
    await mock.connection.initialize('0.1.54')

    // 1. 默认模式下正常弹窗询问用户。
    const sDefault = await mock.connection.newSession('/repo')
    const tDefault = makeTarget(sDefault.config)
    mock.connection.register(sDefault.sessionId, tDefault.target)
    const defaultResp = await mock.requestPermission(sDefault.sessionId)
    expect(defaultResp).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
    expect(tDefault.asked).toHaveLength(1)

    // 2. 完全访问模式下无插件拦截时直接放行，不向用户弹窗。
    const sFull = await mock.connection.newSession('/repo', { fullAccess: true })
    const tFull = makeTarget(sFull.config)
    mock.connection.register(sFull.sessionId, tFull.target)
    const fullResp = await mock.requestPermission(sFull.sessionId)
    expect(fullResp).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
    expect(tFull.asked).toHaveLength(0)

    // 3. 完全访问模式下若权限插件拒绝（PLUG-7），必须尊重插件拒绝决定。
    const sGuarded = await mock.connection.newSession('/repo', { fullAccess: true })
    const tGuarded = makeTarget(sGuarded.config, {
      onPluginCheck: async () => ({ optionId: 'reject' }),
    })
    mock.connection.register(sGuarded.sessionId, tGuarded.target)
    const guardedResp = await mock.requestPermission(sGuarded.sessionId)
    expect(guardedResp).toEqual({ outcome: { outcome: 'selected', optionId: 'reject' } })
    expect(tGuarded.asked).toHaveLength(0)

    mock.connection.close()
  })

  it('若未来新版 Grok 原生提供含完全访问的 mode 选项，直接透传上游不再接管', async () => {
    const mock = connectGrok({ nativeFullMode: true })
    await mock.connection.initialize('0.1.54')

    const opened = await mock.connection.newSession('/repo')
    expect(modeValue(opened.config)).toBe('default')
    expect(mock.yoloNotifications).toEqual([])

    await mock.connection.setConfigOption(opened.sessionId, 'mode', 'bypassPermissions')
    expect(mock.setConfigs).toEqual([
      { sessionId: opened.sessionId, configId: 'mode', value: 'bypassPermissions' },
    ])
    expect(mock.yoloNotifications).toEqual([])

    mock.connection.close()
  })
})
