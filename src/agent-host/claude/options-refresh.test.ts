// 验证 Claude Code（含默认账号、自定义 CLAUDE_CONFIG_DIR 与附加配置账号 claude-code~*）在外部
// settings.json / settings.local.json / 项目级 .claude/settings*.json 变更时的自动失效与刷新机制（#4438）。

import { chmod, mkdir, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type AddedAgent, type HostSettings } from '@shared/settings'
import type { AgentId, ConfigOption } from '@shared/thread'
import { AgentOptionsStore, type AgentOptionsFile } from '../agent-options'
import { AgentManager } from '../agents'
import { CLAUDE_CODE } from '../agents/claude-code'
import { configFolders, type Detection } from '../catalog'
import type { AgentConnection } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { HostedDriver } from '../driver'
import { pathKey } from '../paths'
import { settingsTargets } from '../prepared'
import type { Projects } from '../projects'
import { TextRing } from '../ring'
import type { ScratchFolders } from '../scratch'
import { SessionManager, type SessionEvents } from '../sessions'
import { EnvironmentService } from '../shell-env'
import { returnedFile, sessionsFile, type JsonFile } from '../storage'
import { tempFolder } from '../testing/temp'

const PLATFORM =
  process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'

interface ModelChoice {
  value: string
  name: string
}

function modelConfig(models: readonly ModelChoice[]): ConfigOption[] {
  const first = models[0]?.value ?? 'default'
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: first,
      choices: models.map((m) => ({ value: m.value, name: m.name, modelId: m.value })),
    },
  ]
}

async function readModelsFromClaudeSettings(
  configDir: string,
  projectFolder?: string,
): Promise<ModelChoice[]> {
  const files = [
    path.join(configDir, 'settings.json'),
    path.join(configDir, 'settings.local.json'),
    ...(projectFolder
      ? [
          path.join(projectFolder, '.claude', 'settings.json'),
          path.join(projectFolder, '.claude', 'settings.local.json'),
        ]
      : []),
  ]
  const base: ModelChoice[] = [{ value: 'default', name: 'Default' }]
  const seen = new Set<string>(['default'])
  for (const file of files) {
    const raw = await readFile(file, 'utf8').catch(() => null)
    if (raw === null) continue
    const parsed = JSON.parse(raw) as {
      modelPicker?: { options?: Array<string | { id?: string; value?: string; name?: string }> }
      availableModels?: string[]
    }
    for (const entry of parsed.modelPicker?.options ?? []) {
      const value = typeof entry === 'string' ? entry : (entry.value ?? entry.id ?? '')
      if (!value || seen.has(value)) continue
      seen.add(value)
      base.push({ value, name: typeof entry === 'string' ? entry : (entry.name ?? value) })
    }
    for (const model of parsed.availableModels ?? []) {
      if (!model || seen.has(model)) continue
      seen.add(model)
      base.push({ value: model, name: model })
    }
  }
  return base
}

function makeSettings(addedAgents: AddedAgent[] = [], defaultEnabled = true): HostSettings {
  return {
    locale: 'en',
    initialSetupDone: true,
    agents: defaultEnabled ? { 'claude-code': { enabled: true } } : {},
    addedAgents,
    disabledAgents: [],
    proxy: DEFAULT_SETTINGS.proxy,
    git: DEFAULT_SETTINGS.git,
    mcp: DEFAULT_SETTINGS.mcp,
    marketplace: DEFAULT_SETTINGS.marketplace,
    startModes: DEFAULT_SETTINGS.startModes,
    idleSessions: DEFAULT_SETTINGS.idleSessions,
    workflow: DEFAULT_SETTINGS.workflow,
    startedSessions: DEFAULT_SETTINGS.startedSessions,
    usage: { fromComputer: false },
    sessionTitles: true,
    promptSuggestions: true,
    continueAfterLimit: true,
    agentPasswords: false,
    lightModel: { mode: 'small' },
    defaultAgent: null,
    computerUse: DEFAULT_SETTINGS.computerUse,
    downloadService: false,
  }
}

interface FakeClaudeEnv {
  root: string
  home: string
  configDir: string
  agents: AgentManager
  options: AgentOptionsStore
  savedFiles: AgentOptionsFile[]
  setSessions(agentId: AgentId, state: { live: number; active?: number; busy?: number }): void
  counts(agentId?: AgentId): {
    starts: number
    stops: number
    newSessions: number
    removedHidden: number
    droppedPrepared: number
  }
}

const managers: AgentManager[] = []
const sessionManagers: SessionManager[] = []

afterEach(async () => {
  for (const sm of sessionManagers.splice(0)) {
    sm.shutdown()
    await sm.flush()
  }
  for (const mgr of managers.splice(0)) {
    await mgr.stopAll()
  }
})

async function createClaudeEnv(
  input: {
    home?: string
    env?: Record<string, string | undefined>
    addedAgents?: AddedAgent[]
    defaultEnabled?: boolean
    initialOptionsFile?: AgentOptionsFile
    sdkInstalled?: boolean
    /** 自定义按 configDir / folder 加载模型的回调，默认真实解析 settings*.json。 */
    loadModels?: (configDir: string, folder?: string) => Promise<ModelChoice[]>
  } = {},
): Promise<FakeClaudeEnv> {
  const root = await tempFolder('kettu-claude-refresh-')
  const home = input.home ?? path.join(root, 'home')
  const configDir = path.join(home, '.claude')
  const adaptersDir = path.join(root, 'adapters')
  const cliPath = path.join(root, PLATFORM === 'win32' ? 'claude.cmd' : 'claude')
  await mkdir(configDir, { recursive: true })
  await writeFile(cliPath, '#!/bin/sh\nexit 0\n', 'utf8')
  await chmod(cliPath, 0o755)

  const nodeRuntime = { command: process.execPath, env: {} }
  const settings = makeSettings(input.addedAgents ?? [], input.defaultEnabled !== false)
  const savedFiles: AgentOptionsFile[] = []
  const file = {
    load: async (): Promise<AgentOptionsFile> =>
      input.initialOptionsFile
        ? structuredClone(input.initialOptionsFile)
        : { version: 1, agents: {} },
    save: (data: AgentOptionsFile) => savedFiles.push(structuredClone(data)),
    flush: async () => {},
  } as unknown as JsonFile<AgentOptionsFile>
  const options = new AgentOptionsStore({ file, changed: () => {} })
  await options.load()

  const envService = new EnvironmentService({
    platform: PLATFORM,
    nodeRuntime,
    baseEnv: {
      PATH: '',
      HOME: home,
      USERPROFILE: home,
      ...(input.env ?? {}),
    },
    resolve: async ({ baseEnv }) => ({
      env: baseEnv,
      source: 'login-shell',
      shell: '/bin/sh',
      durationMs: 0,
      warning: null,
    }),
    probe: async () => ({
      nodeVersion: '24.0.0',
      npmPath: '/usr/bin/npm',
      nodePath: process.execPath,
    }),
  })
  envService.setConfigFolders(configFolders([CLAUDE_CODE], settings))

  const statsByAgent = new Map<
    AgentId,
    {
      starts: number
      stops: number
      newSessions: number
      removedHidden: number
      droppedPrepared: number
    }
  >()
  const statOf = (agentId: AgentId) => {
    let entry = statsByAgent.get(agentId)
    if (!entry) {
      entry = { starts: 0, stops: 0, newSessions: 0, removedHidden: 0, droppedPrepared: 0 }
      statsByAgent.set(agentId, entry)
    }
    return entry
  }

  const sessionState = new Map<AgentId, { live: number; active: number; busy: number }>()
  const stateOf = (agentId: AgentId) => sessionState.get(agentId) ?? { live: 0, active: 0, busy: 0 }

  let sessionSeq = 0
  const loadModels = input.loadModels ?? readModelsFromClaudeSettings
  const reportsDir = path.join(root, 'reports')

  const agentByConfigDir = new Map<string, AgentId>()
  for (const added of input.addedAgents ?? []) {
    agentByConfigDir.set(pathKey(added.configDir, PLATFORM), added.id)
  }

  const driver: HostedDriver = {
    kind: 'hosted',
    connect: (context) => {
      const effectiveDir = context.env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, '.claude')
      const agentId: AgentId =
        agentByConfigDir.get(pathKey(effectiveDir, PLATFORM)) ?? 'claude-code'
      let resolveClosed!: () => void
      const closed = new Promise<void>((resolve) => {
        resolveClosed = resolve
      })
      let isClosed = false
      const connection = {
        closed,
        get isClosed() {
          return isClosed
        },
        unpromptedSessions: true,
        hiddenSessions: true,
        close: () => {
          if (isClosed) return
          isClosed = true
          statOf(agentId).stops += 1
          resolveClosed()
        },
        initialize: async () => {
          statOf(agentId).starts += 1
          return {
            name: 'Claude Agent SDK',
            version: '0.3.337',
            capabilities: {
              loadSession: true,
              listSessions: true,
              resumeSession: true,
              closeSession: true,
              deleteSession: true,
              forkSession: true,
              forkAtMessage: true,
              ownTitles: 'sent',
              logout: true,
              steering: true,
              additionalDirectories: true,
              mcpHttp: true,
              mcpSse: true,
              mcpStdio: true,
              prompt: { image: true, audio: false, embeddedContext: true },
            },
            authMethods: [],
            raw: null,
          }
        },
        newSession: async (cwd: string) => {
          statOf(agentId).newSessions += 1
          const folder = pathKey(cwd, PLATFORM) === pathKey(reportsDir, PLATFORM) ? undefined : cwd
          const models = await loadModels(effectiveDir, folder)
          return {
            sessionId: `cc-${++sessionSeq}`,
            config: modelConfig(models),
          }
        },
        closeSession: async () => {},
        removeHidden: async () => {
          statOf(agentId).removedHidden += 1
        },
        register: () => {},
        unregister: () => {},
        reopen: () => {},
        rootOf: (id: string) => id,
      } as unknown as AgentConnection
      return connection
    },
  }

  const sdkInstalled = input.sdkInstalled !== false
  const agents = new AgentManager({
    catalog: [CLAUDE_CODE],
    platform: PLATFORM,
    nodeRuntime,
    appVersion: '0.0.0-test',
    homeDir: home,
    env: envService,
    diagnostics: new Diagnostics(),
    launcher: {
      launch: () => {
        throw new Error('hosted driver does not use process launcher')
      },
    },
    settings: () => settings,
    reportsDir,
    adaptersDir,
    drivers: { 'claude-sdk': driver },
    bundled: { registry: new Map(), kettu: new Map(), manifest: null },
    detect: async (): Promise<Detection> => ({
      state: 'available',
      spec: sdkInstalled
        ? {
            command: path.join(adaptersDir, 'claude-code', 'sdk.mjs'),
            args: [],
            env: {},
            shell: false,
            display: {
              command: path.join(adaptersDir, 'claude-code', 'sdk.mjs'),
              args: [],
              env: {},
            },
            cli: cliPath,
          }
        : null,
      adapter: {
        package: '@anthropic-ai/claude-agent-sdk',
        version: '0.3.337',
        installed: sdkInstalled,
        current: null,
        node: process.execPath,
        nodeVersion: '24.0.0',
        npm: '/usr/bin/npm',
        fallback: null,
      },
      cli: { path: cliPath, version: '2.1.337', variable: null, problem: null },
    }),
    runProgram: async () => ({
      code: 0,
      signal: null,
      stdout: JSON.stringify({ loggedIn: true, authMethod: 'oauth_token' }),
      stderr: '',
      timedOut: false,
      aborted: false,
      output: new TextRing(1024),
    }),
    status: () => {},
    processes: () => {},
    authCommands: () => {},
  })

  agents.hooks = {
    ...agents.hooks,
    liveSessions: (id) => stateOf(id).live,
    activeSessions: (id) => stateOf(id).active,
    busySessions: (id) => stateOf(id).busy,
    dropPrepared: async (id) => {
      statOf(id).droppedPrepared += 1
      const cur = stateOf(id)
      // 丢弃未采用的 prepared 草稿，仅保留正式活跃会话
      sessionState.set(id, { live: cur.active, active: cur.active, busy: cur.busy })
    },
    optionsKnown: (id) => options.known(id),
    optionsMeta: (id) => {
      const entry = options.get(id)
      if (!entry) return null
      return {
        observedAt: entry.observedAt,
        configFingerprint: options.configFingerprint(id),
      }
    },
    optionsFingerprintSeen: (id, fp) => {
      options.setConfigFingerprint(id, fp)
    },
    optionsSeen: (id, config, folder) => {
      options.started(id, config, pathKey(folder, PLATFORM))
    },
  }
  managers.push(agents)
  await agents.list()

  return {
    root,
    home,
    configDir,
    agents,
    options,
    savedFiles,
    setSessions: (agentId, state) => {
      sessionState.set(agentId, {
        live: state.live,
        active: state.active ?? state.live,
        busy: state.busy ?? 0,
      })
    },
    counts: (agentId = 'claude-code') => ({ ...statOf(agentId) }),
  }
}

function modelIds(options: AgentOptionsStore, agentId: AgentId = 'claude-code'): string[] {
  const opt = options.get(agentId)?.config.find((item) => item.category === 'model')
  return opt?.choices?.map((choice) => choice.value) ?? []
}

describe('Claude Code 模型缓存自动失效与刷新 (#4438)', () => {
  it('~/.claude/settings.json 变更后自动判定 stale 并刷新模型菜单，无变更时不重复冷启探测', async () => {
    const env = await createClaudeEnv()
    const settingsFile = path.join(env.configDir, 'settings.json')
    await writeFile(
      settingsFile,
      JSON.stringify({ modelPicker: { options: ['sonnet', 'haiku'] } }),
      'utf8',
    )

    // 首次读取模型菜单，落盘缓存与指纹，随后停止连接模拟空闲退出
    await env.agents.readFirstOptions('claude-code')
    expect(modelIds(env.options)).toEqual(['default', 'sonnet', 'haiku'])
    expect(env.savedFiles.at(-1)?.configFingerprints?.['claude-code']).toBeTruthy()
    await env.agents.stop('claude-code')
    expect(env.counts()).toEqual({
      starts: 1,
      stops: 1,
      newSessions: 1,
      removedHidden: 1,
      droppedPrepared: 0,
    })

    // 未变更时：hasStaleConfigOptions 为 false，readOptions / refreshStaleConfigOptions 均不会冷启
    expect(await env.agents.hasStaleConfigOptions('claude-code')).toBe(false)
    await env.agents.readOptions('claude-code')
    await env.agents.refreshStaleConfigOptions()
    expect(env.counts().starts).toBe(1)
    expect(env.counts().newSessions).toBe(1)

    // 外部工具（如 Magpie）更新 ~/.claude/settings.json 的 modelPicker.options
    await writeFile(
      settingsFile,
      JSON.stringify({
        modelPicker: { options: ['CMCC-DS-V4.1-Flash', 'Agnes-3.0-Flash', 'GLM-5.3-Flash'] },
      }),
      'utf8',
    )

    expect(await env.agents.hasStaleConfigOptions('claude-code')).toBe(true)
    await env.agents.refreshStaleConfigOptions()
    await vi.waitFor(() => {
      expect(modelIds(env.options)).toEqual([
        'default',
        'CMCC-DS-V4.1-Flash',
        'Agnes-3.0-Flash',
        'GLM-5.3-Flash',
      ])
    })
    expect(env.counts().starts).toBe(2)
    expect(await env.agents.hasStaleConfigOptions('claude-code')).toBe(false)
  })

  it('原子替换保持完全相同 mtime（含等长内容与不等长内容）仍准确触发刷新', async () => {
    const env = await createClaudeEnv()
    const settingsFile = path.join(env.configDir, 'settings.json')
    const fixedSec = 1_765_100_000
    await writeFile(settingsFile, '{"modelPicker":{"options":["model-a"]}}', 'utf8')
    await utimes(settingsFile, fixedSec, fixedSec)

    await env.agents.readFirstOptions('claude-code')
    await env.agents.stop('claude-code')
    expect(modelIds(env.options)).toEqual(['default', 'model-a'])

    // 1. 原子替换：等长内容 + 复原完全一致 mtime
    const tmp1 = path.join(env.configDir, 'settings.json.tmp1')
    await writeFile(tmp1, '{"modelPicker":{"options":["model-b"]}}', 'utf8')
    await utimes(tmp1, fixedSec, fixedSec)
    await rename(tmp1, settingsFile)

    expect(await env.agents.hasStaleConfigOptions('claude-code')).toBe(true)
    await env.agents.readOptions('claude-code')
    expect(modelIds(env.options)).toEqual(['default', 'model-b'])
    expect(await env.agents.hasStaleConfigOptions('claude-code')).toBe(false)

    // 2. 原子替换：不同大小 + 复原完全一致 mtime
    await env.agents.stop('claude-code')
    const tmp2 = path.join(env.configDir, 'settings.json.tmp2')
    await writeFile(tmp2, '{"modelPicker":{"options":["model-b","model-c"]}}', 'utf8')
    await utimes(tmp2, fixedSec, fixedSec)
    await rename(tmp2, settingsFile)

    expect(await env.agents.hasStaleConfigOptions('claude-code')).toBe(true)
    await env.agents.readFirstOptions('claude-code')
    expect(modelIds(env.options)).toEqual(['default', 'model-b', 'model-c'])
    expect(await env.agents.hasStaleConfigOptions('claude-code')).toBe(false)
  })

  it('settings.local.json 变更也能准确触发失效与刷新', async () => {
    const env = await createClaudeEnv()
    await writeFile(
      path.join(env.configDir, 'settings.json'),
      JSON.stringify({ modelPicker: { options: ['base-1'] } }),
      'utf8',
    )

    await env.agents.readFirstOptions('claude-code')
    await env.agents.stop('claude-code')
    expect(modelIds(env.options)).toEqual(['default', 'base-1'])

    await writeFile(
      path.join(env.configDir, 'settings.local.json'),
      JSON.stringify({ availableModels: ['local-custom-1'] }),
      'utf8',
    )
    expect(await env.agents.hasStaleConfigOptions('claude-code')).toBe(true)
    await env.agents.readOptions('claude-code')
    expect(modelIds(env.options)).toEqual(['default', 'base-1', 'local-custom-1'])
    expect(await env.agents.hasStaleConfigOptions('claude-code')).toBe(false)
  })

  it('支持自定义 CLAUDE_CONFIG_DIR 与附加账号独立 configDir 且互不干扰', async () => {
    const customDefaultDir = await tempFolder('kettu-claude-custom-env-')
    const addedAccountDir = await tempFolder('kettu-claude-added-acct-')
    await writeFile(
      path.join(customDefaultDir, 'settings.json'),
      JSON.stringify({ modelPicker: { options: ['default-v1'] } }),
      'utf8',
    )
    await writeFile(
      path.join(addedAccountDir, 'settings.json'),
      JSON.stringify({ modelPicker: { options: ['work-v1'] } }),
      'utf8',
    )

    const addedId: AgentId = 'claude-code~work'
    const env = await createClaudeEnv({
      env: { CLAUDE_CONFIG_DIR: customDefaultDir },
      addedAgents: [
        { id: addedId, name: 'Claude Work', configDir: addedAccountDir, created: false },
      ],
    })

    // 两个账号分别初始化缓存并停止
    await env.agents.readFirstOptions('claude-code')
    await env.agents.readFirstOptions(addedId)
    expect(modelIds(env.options, 'claude-code')).toEqual(['default', 'default-v1'])
    expect(modelIds(env.options, addedId)).toEqual(['default', 'work-v1'])
    await env.agents.stop('claude-code')
    await env.agents.stop(addedId)

    // 仅修改附加账号目录的 settings.json
    await writeFile(
      path.join(addedAccountDir, 'settings.json'),
      JSON.stringify({ modelPicker: { options: ['work-v1', 'work-v2'] } }),
      'utf8',
    )

    expect(await env.agents.hasStaleConfigOptions('claude-code')).toBe(false)
    expect(await env.agents.hasStaleConfigOptions(addedId)).toBe(true)

    await env.agents.refreshStaleConfigOptions()
    await vi.waitFor(() => {
      expect(modelIds(env.options, addedId)).toEqual(['default', 'work-v1', 'work-v2'])
    })
    // 默认账号未受干扰，未再次冷启
    expect(env.counts('claude-code').starts).toBe(1)
    expect(env.counts(addedId).starts).toBe(2)

    // 再单独修改自定义 CLAUDE_CONFIG_DIR 的 settings.json
    await writeFile(
      path.join(customDefaultDir, 'settings.json'),
      JSON.stringify({ modelPicker: { options: ['default-v1', 'default-v2'] } }),
      'utf8',
    )
    expect(await env.agents.hasStaleConfigOptions('claude-code')).toBe(true)
    expect(await env.agents.hasStaleConfigOptions(addedId)).toBe(false)

    await env.agents.readOptions('claude-code')
    expect(modelIds(env.options, 'claude-code')).toEqual(['default', 'default-v1', 'default-v2'])
    expect(env.counts('claude-code').starts).toBe(2)
    expect(env.counts(addedId).starts).toBe(2)
  })

  it('跨重启检测删除配置与首次升级无指纹（observedAt 兼容）场景，且无变更时不白白冷启', async () => {
    const sharedHome = await tempFolder('kettu-claude-restart-home-')
    const configDir = path.join(sharedHome, '.claude')
    await mkdir(configDir, { recursive: true })
    const settingsFile = path.join(configDir, 'settings.json')
    await writeFile(
      settingsFile,
      JSON.stringify({ modelPicker: { options: ['old-model'] } }),
      'utf8',
    )

    // 第 1 次运行：读取并持久化 configFingerprints
    const run1 = await createClaudeEnv({ home: sharedHome })
    await run1.agents.readFirstOptions('claude-code')
    expect(modelIds(run1.options)).toEqual(['default', 'old-model'])
    const saved = run1.savedFiles.at(-1)!
    expect(saved.configFingerprints?.['claude-code']).toBeTruthy()
    await run1.agents.stopAll()

    // Kettu 关闭期间删除 settings.json（不存在新 mtime，依赖持久化指纹检出）
    await rm(settingsFile)

    // 第 2 次运行：加载带指纹的 agent-options.json，准确检测到文件删除并刷新
    const run2 = await createClaudeEnv({ home: sharedHome, initialOptionsFile: saved })
    expect(await run2.agents.hasStaleConfigOptions('claude-code')).toBe(true)
    await run2.agents.readOptions('claude-code')
    expect(modelIds(run2.options)).toEqual(['default'])
    expect(await run2.agents.hasStaleConfigOptions('claude-code')).toBe(false)
    await run2.agents.stopAll()

    // 第 3 次运行：模拟旧版本升级（agent-options.json 无 configFingerprints，且 settings.json 早于 observedAt）
    const now = Date.now()
    await writeFile(
      settingsFile,
      JSON.stringify({ modelPicker: { options: ['stable-model'] } }),
      'utf8',
    )
    const olderSec = Math.floor((now - 120_000) / 1000)
    await utimes(settingsFile, olderSec, olderSec)

    const legacyUnchanged: AgentOptionsFile = {
      version: 1,
      agents: {
        'claude-code': {
          agentId: 'claude-code',
          config: modelConfig([
            { value: 'default', name: 'Default' },
            { value: 'stable-model', name: 'stable-model' },
          ]),
          levels: {},
          remembered: {},
          observedAt: now,
        },
      },
    }
    const run3 = await createClaudeEnv({ home: sharedHome, initialOptionsFile: legacyUnchanged })
    // 未修改：不触发冷启，同时自动补写指纹基线
    expect(await run3.agents.hasStaleConfigOptions('claude-code')).toBe(false)
    expect(run3.counts().starts).toBe(0)
    expect(run3.savedFiles.at(-1)?.configFingerprints?.['claude-code']).toBeTruthy()
    await run3.agents.stopAll()

    // 第 4 次运行：模拟旧版本升级但 settings.json 晚于 observedAt（即 Issue #4438 复现态）
    await writeFile(
      settingsFile,
      JSON.stringify({ modelPicker: { options: ['fresh-gateway-model'] } }),
      'utf8',
    )
    const newerSec = Math.floor(Date.now() / 1000) + 10
    await utimes(settingsFile, newerSec, newerSec)

    const legacyStale: AgentOptionsFile = {
      version: 1,
      agents: {
        'claude-code': {
          agentId: 'claude-code',
          config: modelConfig([{ value: 'default', name: 'Default' }]),
          levels: {},
          remembered: {},
          observedAt: now - 60_000,
        },
      },
    }
    const run4 = await createClaudeEnv({ home: sharedHome, initialOptionsFile: legacyStale })
    expect(await run4.agents.hasStaleConfigOptions('claude-code')).toBe(true)
    await run4.agents.readOptions('claude-code')
    expect(modelIds(run4.options)).toEqual(['default', 'fresh-gateway-model'])
    expect(run4.counts().starts).toBe(1)
  })

  it('存在忙碌会话时安全延迟后台刷新不打断进程，转空闲后自动补刷；空闲会话保留不杀连接', async () => {
    const env = await createClaudeEnv()
    const settingsFile = path.join(env.configDir, 'settings.json')
    await writeFile(settingsFile, JSON.stringify({ modelPicker: { options: ['v1'] } }), 'utf8')

    await env.agents.readFirstOptions('claude-code')
    expect(modelIds(env.options)).toEqual(['default', 'v1'])
    expect(env.counts().starts).toBe(1)

    // 1. 模拟存在 1 个正在运行的忙碌会话
    env.setSessions('claude-code', { live: 1, active: 1, busy: 1 })
    await writeFile(
      settingsFile,
      JSON.stringify({ modelPicker: { options: ['v1', 'v2-after-busy'] } }),
      'utf8',
    )

    expect(await env.agents.hasStaleConfigOptions('claude-code')).toBe(true)
    await env.agents.readOptions('claude-code')
    // 不停止连接，也不在忙碌期间抢跑后台探测
    expect(env.counts().stops).toBe(0)
    expect(env.counts().newSessions).toBe(1)
    // 忙碌期间对同一指纹不重复触发
    expect(await env.agents.hasStaleConfigOptions('claude-code')).toBe(false)

    // 2. 忙碌回合结束但会话窗口仍打开（active=1, busy=0）：自动触发延迟刷新且不杀用户空闲会话
    env.setSessions('claude-code', { live: 1, active: 1, busy: 0 })
    env.agents.sessionActivityChanged('claude-code')

    await vi.waitFor(
      () => {
        expect(modelIds(env.options)).toEqual(['default', 'v1', 'v2-after-busy'])
      },
      { timeout: 3000 },
    )
    expect(env.counts().stops).toBe(0)
    expect(env.counts().starts).toBe(1)
    expect(env.counts().newSessions).toBe(2)
    expect(await env.agents.hasStaleConfigOptions('claude-code')).toBe(false)

    // 3. 仅有未采用 prepared 草稿（active=0, live=1）时更新配置：清理旧草稿并重启干净连接
    env.setSessions('claude-code', { live: 1, active: 0, busy: 0 })
    await writeFile(
      settingsFile,
      JSON.stringify({ modelPicker: { options: ['v1', 'v2-after-busy', 'v3-clean'] } }),
      'utf8',
    )
    await env.agents.readOptions('claude-code')
    expect(env.counts().droppedPrepared).toBe(1)
    expect(env.counts().stops).toBe(1)
    expect(env.counts().starts).toBe(2)
    expect(modelIds(env.options)).toEqual(['default', 'v1', 'v2-after-busy', 'v3-clean'])
  })

  it('检测项目级 .claude/settings.json 与 .claude/settings.local.json 变更并在该目录下刷新', async () => {
    const env = await createClaudeEnv()
    const repo = await tempFolder('kettu-claude-project-repo-')
    await mkdir(path.join(repo, '.claude'), { recursive: true })
    const projectSettings = path.join(repo, '.claude', 'settings.json')
    await writeFile(
      projectSettings,
      JSON.stringify({ modelPicker: { options: ['repo-m1'] } }),
      'utf8',
    )

    await env.agents.readConfig('claude-code', repo)
    expect(modelIds(env.options)).toEqual(['default', 'repo-m1'])
    expect(await env.agents.hasStaleConfigOptions('claude-code', repo)).toBe(false)

    // 修改项目级 .claude/settings.json（采用相同 mtime 的原子替换）
    const fixedSec = 1_765_200_000
    const tmp = path.join(repo, '.claude', 'settings.json.tmp')
    await writeFile(
      tmp,
      JSON.stringify({ modelPicker: { options: ['repo-m1', 'repo-m2'] } }),
      'utf8',
    )
    await utimes(tmp, fixedSec, fixedSec)
    await rename(tmp, projectSettings)

    // 传入 repo 时判定 stale，不传 repo 时用户级配置未变
    expect(await env.agents.hasStaleConfigOptions('claude-code')).toBe(false)
    expect(await env.agents.hasStaleConfigOptions('claude-code', repo)).toBe(true)

    await env.agents.readOptions('claude-code', repo)
    expect(modelIds(env.options)).toEqual(['default', 'repo-m1', 'repo-m2'])
    expect(await env.agents.hasStaleConfigOptions('claude-code', repo)).toBe(false)
  })

  it('在 SessionManager.prepare 中同步外部配置变更，自动替换旧预备草稿并落盘指纹', async () => {
    const env = await createClaudeEnv()
    const settingsFile = path.join(env.configDir, 'settings.json')
    await writeFile(
      settingsFile,
      JSON.stringify({ modelPicker: { options: ['initial-m1'] } }),
      'utf8',
    )

    const repo = path.join(env.root, 'repo')
    const stateDir = path.join(env.root, 'state')
    await mkdir(repo, { recursive: true })
    await mkdir(stateDir, { recursive: true })

    const projects = {
      list: () => [],
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects
    const scratch = { contains: () => false } as unknown as ScratchFolders
    const events = new Proxy({} as Partial<SessionEvents>, {
      get: () => () => {},
    }) as SessionEvents

    const sessions = new SessionManager({
      platform: PLATFORM,
      agents: env.agents,
      projects,
      scratch,
      file: sessionsFile(stateDir, () => {}),
      returned: returnedFile(stateDir, () => {}),
      portOpen: () => true,
      threads: null,
      reportsDir: path.join(stateDir, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events,
      settings: () => ({ startModes: {} }) as never,
      options: env.options,
      settingsTargets: (id, folder) =>
        settingsTargets(id, folder, () => undefined, env.home, PLATFORM),
    })
    sessionManagers.push(sessions)
    await sessions.load()

    const first = await sessions.prepare({ agentId: 'claude-code', projectPath: repo }, 'win-1')
    expect(
      first.prepared?.config.find((o) => o.category === 'model')?.choices?.map((c) => c.value),
    ).toEqual(['default', 'initial-m1'])

    // 等待 noteOptionsObserved 落盘指纹
    await vi.waitFor(() => {
      expect(env.options.configFingerprint('claude-code')).toBeTruthy()
    })

    // 外部更新 settings.json 后再次 prepare（不传 replace），应自动丢弃旧草稿并加载新模型
    await writeFile(
      settingsFile,
      JSON.stringify({ modelPicker: { options: ['initial-m1', 'prepared-m2'] } }),
      'utf8',
    )

    const second = await sessions.prepare({ agentId: 'claude-code', projectPath: repo }, 'win-1')
    expect(second.id).not.toBe(first.id)
    expect(
      second.prepared?.config.find((o) => o.category === 'model')?.choices?.map((c) => c.value),
    ).toEqual(['default', 'initial-m1', 'prepared-m2'])
    expect(modelIds(env.options)).toEqual(['default', 'initial-m1', 'prepared-m2'])
  })

  it('配置文件暂时损坏导致后台刷新失败时安全降级，修复后可自动恢复刷新', async () => {
    const env = await createClaudeEnv()
    const settingsFile = path.join(env.configDir, 'settings.json')
    await writeFile(settingsFile, JSON.stringify({ modelPicker: { options: ['good-1'] } }), 'utf8')

    await env.agents.readFirstOptions('claude-code')
    await env.agents.stop('claude-code')
    expect(modelIds(env.options)).toEqual(['default', 'good-1'])

    // 模拟用户手工编辑中途保存了非法 JSON
    await writeFile(settingsFile, '{"modelPicker": { broken', 'utf8')
    expect(await env.agents.hasStaleConfigOptions('claude-code')).toBe(true)
    await env.agents.readOptions('claude-code')
    // 原缓存仍保留，槽位未卡死在 failed
    expect(modelIds(env.options)).toEqual(['default', 'good-1'])
    expect(env.agents.status('claude-code').state).not.toBe('failed')

    // 用户保存合法配置后可正常自动刷新
    await writeFile(
      settingsFile,
      JSON.stringify({ modelPicker: { options: ['good-1', 'recovered-2'] } }),
      'utf8',
    )
    expect(await env.agents.hasStaleConfigOptions('claude-code')).toBe(true)
    await env.agents.readOptions('claude-code')
    expect(modelIds(env.options)).toEqual(['default', 'good-1', 'recovered-2'])
    expect(await env.agents.hasStaleConfigOptions('claude-code')).toBe(false)
  })

  it('SDK 未安装或默认槽位已移除时不误触发后台探测，仅保留的附加账号正常刷新', async () => {
    const sharedHome = await tempFolder('kettu-claude-guard-home-')
    await mkdir(path.join(sharedHome, '.claude'), { recursive: true })
    await writeFile(
      path.join(sharedHome, '.claude', 'settings.json'),
      JSON.stringify({ modelPicker: { options: ['new-1'] } }),
      'utf8',
    )

    // 1. SDK 未安装（detection.spec === null）时，即使已有旧缓存也不返回 stale，不误触发安装
    const noSdkEnv = await createClaudeEnv({
      home: sharedHome,
      sdkInstalled: false,
      initialOptionsFile: {
        version: 1,
        agents: {
          'claude-code': {
            agentId: 'claude-code',
            config: modelConfig([{ value: 'default', name: 'Default' }]),
            levels: {},
            remembered: {},
            observedAt: Date.now() - 60_000,
          },
        },
      },
    })
    expect(await noSdkEnv.agents.hasStaleConfigOptions('claude-code')).toBe(false)
    await noSdkEnv.agents.refreshStaleConfigOptions()
    expect(noSdkEnv.counts().starts).toBe(0)

    // 2. 默认 claude-code 已移除、仅保留附加账号时，只刷新附加账号
    const addedDir = await tempFolder('kettu-claude-only-added-')
    await writeFile(
      path.join(addedDir, 'settings.json'),
      JSON.stringify({ modelPicker: { options: ['added-v1'] } }),
      'utf8',
    )
    const addedId: AgentId = 'claude-code~only'
    const onlyAddedEnv = await createClaudeEnv({
      home: sharedHome,
      defaultEnabled: false,
      addedAgents: [{ id: addedId, name: 'Only Added', configDir: addedDir, created: false }],
    })
    await onlyAddedEnv.agents.readFirstOptions(addedId)
    await onlyAddedEnv.agents.stop(addedId)

    await writeFile(
      path.join(addedDir, 'settings.json'),
      JSON.stringify({ modelPicker: { options: ['added-v1', 'added-v2'] } }),
      'utf8',
    )
    expect(await onlyAddedEnv.agents.hasStaleConfigOptions('claude-code')).toBe(false)
    expect(await onlyAddedEnv.agents.hasStaleConfigOptions(addedId)).toBe(true)

    await onlyAddedEnv.agents.refreshStaleConfigOptions()
    await vi.waitFor(() => {
      expect(modelIds(onlyAddedEnv.options, addedId)).toEqual(['default', 'added-v1', 'added-v2'])
    })
    expect(onlyAddedEnv.counts('claude-code').starts).toBe(0)
    expect(onlyAddedEnv.counts(addedId).starts).toBe(2)
  })
})
