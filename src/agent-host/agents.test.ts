// AgentManager 能力缓存防闪烁与跨目录会话列表降级持久化单元测试（KettuAI/Kettu#4778）。

import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { chmod, mkdir, realpath, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import type { AgentAccount, AgentStatus, PlanLimit, ProviderBalance } from '@shared/agent-host'
import { skippedAgentVersion } from '@shared/agent-update-offer'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { AgentId, ConfigOption } from '@shared/thread'
import { AgentOptionsStore, hasModelOption, type AgentOptionsFile } from './agent-options'
import { AgentManager } from './agents'
import { agentError } from './agent-manager/errors'
import { processLauncher, type AgentLauncher, type AgentManagerDeps } from './agent-manager/deps'
import { signInCommandsIn, Slot } from './agent-manager/slot'
import * as agentProcess from './agent-process'
import type { ExitInfo, SpawnedAgent, SpawnImpl } from './agent-process'
import { sleepWithAbort } from './spawn-retry'
import {
  AgentRequestError,
  type AgentConnection,
  type AgentInit,
  type ConnectionHooks,
  type SessionOptions,
} from './connection'
import type { Env } from './find-command'
import { formatCommand } from './quote'
import { TextRing } from './ring'
import { setLocale } from './i18n'
import { ANTIGRAVITY } from './agents/antigravity'
import { CLAUDE_CODE } from './agents/claude-code'
import { CLINE } from './agents/cline'
import { CODEBUDDY } from './agents/codebuddy'
import { CODEX } from './agents/codex'
import { CROW_CLI } from './agents/crow-cli'
import { CURSOR } from './agents/cursor'
import { DEVIN } from './agents/devin'
import { GEMINI } from './agents/gemini'
import { GROK } from './agents/grok'
import { HERMES } from './agents/hermes'
import { KIMI } from './agents/kimi'
import { MINIMAX } from './agents/minimax'
import { OMP } from './agents/omp'
import { OPENCODE } from './agents/opencode'
import { PI } from './agents/pi'
import { QODER_CN } from './agents/qoder-cn'
import { ZCODE } from './agents/zcode'
import {
  buildCatalog,
  detectAgent,
  type AgentDefinition,
  type DetectContext,
  type Detection,
} from './catalog'
import type { AgentDriver, HostedContext } from './driver'
import { OpenCodeFolders } from './opencode/folders'
import * as openCodeServer from './opencode/server'
import { FakeServer } from './opencode/testing'
import { preferredProtocol, type DriverOverrides } from './drivers'
import { hostSettings, mergeSettings, withAgentBinary } from '../main/settings-schema'
import { BUNDLED } from './harness-versions'
import { Diagnostics } from './diagnostics'
import { CliVersions, type CliVersion } from './installed-cli'
import { EnvironmentService } from './shell-env'
import type { AgentsFile, JsonFile } from './storage'
import type { VendorUsage } from './vendor-usage/common'
import { cursorTurnOutcome, parseCursorUsage } from './vendor-usage/cursor'
import type { WindowsNvmProxyFs } from './windows-nvm-proxy'
import { tempFolder } from './testing/temp'

/** A registry that lists nothing, so an update check leaves this computer alone. */
const emptyRegistry = async () => new Map<string, unknown>()

/** 构造测试用 HostSettings，按需覆盖 agents 配置或禁用列表。 */
function makeSettings(overrides: Partial<HostSettings> = {}): HostSettings {
  return {
    locale: 'zh-CN',
    initialSetupDone: true,
    agents: {},
    addedAgents: [],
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
    ...overrides,
  }
}

/** 构造指向真实临时可执行文件的 binary 可用探测结果。 */
function availableBinaryDetection(program: string, args: string[] = ['acp']): Detection {
  return {
    state: 'available',
    spec: {
      command: program,
      args,
      env: {},
      shell: false,
      display: { command: program, args, env: {} },
    },
    adapter: null,
  }
}

/** 创建轻量化 AgentManager 测试夹具，不启动真实外部进程。 */
async function createManager(options: {
  catalog: readonly AgentDefinition[]
  settings: () => HostSettings
  runProgram?: AgentManagerDeps['runProgram']
  detect: (def: AgentDefinition, ctx: DetectContext) => Promise<Detection>
  probeCli?: (
    program: string,
    env: Record<string, string | undefined>,
    words?: readonly string[],
  ) => Promise<CliVersion>
  isOfficialDisabled?: (agentId: AgentId) => boolean
  hasUsableBoundProvider?: (agentId: AgentId) => boolean
  authCommands?: (commands: string[]) => void
}) {
  const root = await tempFolder('kettu-agents-remembered-')
  const program = path.join(root, process.platform === 'win32' ? 'agent.cmd' : 'agent')
  await writeFile(program, '')
  await chmod(program, 0o755)
  const platform = process.platform === 'win32' ? 'win32' : process.platform
  const nodeRuntime = { command: process.execPath, env: {} }
  const emitted: AgentStatus[] = []
  const rememberedSnapshots: AgentsFile[] = []
  const agents = new AgentManager({
    catalog: options.catalog,
    platform,
    nodeRuntime,
    appVersion: '0.0.0-test',
    env: new EnvironmentService({
      platform,
      nodeRuntime,
      baseEnv: { PATH: '', HOME: root },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
    }),
    diagnostics: new Diagnostics(),
    launcher: {
      launch: () => {
        throw new Error('本单测不应拉起真实子进程')
      },
    },
    settings: options.settings,
    runProgram: options.runProgram,
    reportsDir: path.join(root, 'reports'),
    adaptersDir: root,
    detect: async (def, ctx) => options.detect(def, ctx),
    probeCli: options.probeCli
      ? async (prog, env, words) => options.probeCli!(prog, env, words)
      : undefined,
    remember: (file) => rememberedSnapshots.push(file),
    status: (status) => emitted.push(status),
    processes: () => {},
    authCommands: options.authCommands ?? (() => {}),
    ...(options.isOfficialDisabled ? { isOfficialDisabled: options.isOfficialDisabled } : {}),
    ...(options.hasUsableBoundProvider
      ? { hasUsableBoundProvider: options.hasUsableBoundProvider }
      : {}),
  })
  return { agents, program, emitted, rememberedSnapshots }
}

it.each([false, true])(
  'owns one automatic harness installation across overlapping checks (failure: %s)',
  async (fails) => {
    const { agents } = await createManager({
      catalog: [CODEX],
      settings: () => makeSettings(),
      detect: async () => {
        throw new Error('unexpected detection')
      },
    })
    const harness = agents['harnesses'].get('codex')!
    const manager = agents as unknown as Pick<AgentManager, 'has'> & {
      automatic(): boolean
      ownVersion(): string
      target(): { version: string }
      cliFits(): boolean
      hasInstall(): Promise<boolean>
      installTarget(): Promise<void>
      detect(): Promise<void>
      emit(): void
    }
    vi.spyOn(manager, 'automatic').mockReturnValue(true)
    vi.spyOn(manager, 'has').mockReturnValue(true)
    vi.spyOn(manager, 'ownVersion').mockReturnValue('1.0.0')
    vi.spyOn(manager, 'target').mockReturnValue({ version: '2.0.0' })
    vi.spyOn(manager, 'cliFits').mockReturnValue(true)
    const checked = Promise.withResolvers<boolean>()
    vi.spyOn(manager, 'hasInstall').mockReturnValue(checked.promise)
    const installed = Promise.withResolvers<void>()
    const install = vi.spyOn(manager, 'installTarget').mockReturnValue(installed.promise)
    vi.spyOn(manager, 'detect').mockResolvedValue(undefined)
    vi.spyOn(manager, 'emit').mockImplementation(() => {})
    const runs = [agents['autoUpdate'](harness), agents['autoUpdate'](harness)]
    checked.resolve(false)
    await Promise.resolve()
    expect(install).toHaveBeenCalledTimes(1)
    expect(agents.harnessInstalling()).toBe(true)
    if (fails) installed.reject(new Error('fixture install failed'))
    else installed.resolve()
    await Promise.all(runs)
    expect(agents.harnessInstalling()).toBe(false)
    install.mockResolvedValue(undefined)
    await agents['autoUpdate'](harness)
    expect(install).toHaveBeenCalledTimes(2)
    expect(agents.harnessInstalling()).toBe(false)
  },
)

it('rejects a second manual target update after the asynchronous install lookup', async () => {
  const { agents } = await createManager({
    catalog: [CODEX],
    settings: () => makeSettings(),
    detect: async () => {
      throw new Error('unexpected detection')
    },
  })
  const manager = agents as unknown as {
    targeted(): boolean
    target(): { kind: string; version: string }
    updateOf(): unknown
    hasInstall(): Promise<boolean>
    installTarget(): Promise<void>
    detect(): Promise<void>
    targetCommand(): string
    emit(): void
  }
  vi.spyOn(agents, 'detectAll').mockResolvedValue(undefined)
  vi.spyOn(manager, 'targeted').mockReturnValue(true)
  vi.spyOn(manager, 'target').mockReturnValue({ kind: 'package', version: '2.0.0' })
  vi.spyOn(manager, 'targetCommand').mockReturnValue('fixture install')
  vi.spyOn(manager, 'updateOf').mockReturnValue({ adapterVersion: '2.0.0', cliVersion: null })
  const checked = Promise.withResolvers<boolean>()
  const lookup = vi.spyOn(manager, 'hasInstall').mockReturnValue(checked.promise)
  const installed = Promise.withResolvers<void>()
  const install = vi.spyOn(manager, 'installTarget').mockReturnValue(installed.promise)
  vi.spyOn(manager, 'emit').mockImplementation(() => {})
  vi.spyOn(manager, 'detect').mockResolvedValue(undefined)
  const first = agents.update('codex')
  const second = agents.update('codex').catch((error) => error)
  await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(2))
  checked.resolve(false)
  await Promise.resolve()
  try {
    expect(install).toHaveBeenCalledTimes(1)
    expect(agents.harnessInstalling()).toBe(true)
  } finally {
    installed.resolve()
  }
  await first
  expect(await second).toMatchObject({ code: 'busy' })
  expect(agents.harnessInstalling()).toBe(false)
})

/** The fake that stands in for ACP also stands in for the ACP driver that wraps it. */
function acpFake(driver: AgentDriver): NonNullable<DriverOverrides['drivers']> {
  return { acp: driver, 'acp-providers': driver }
}

describe('AgentManager 能力缓存防闪烁与跨目录降级持久化 (#4778)', () => {
  it('binary Agent 在检测前、版本探测挂起及版本探测超时期间持续沿用历史 initRecord 能力且不闪烁', async () => {
    let resolveProbe!: (answer: CliVersion) => void
    const probePending = new Promise<CliVersion>((resolve) => {
      resolveProbe = resolve
    })
    let currentSettings = makeSettings({
      agents: {
        omp: { enabled: true },
        minimax: { enabled: true },
      },
    })
    let probeMode: 'pending' | 'error' = 'pending'
    const { agents, program, emitted } = await createManager({
      catalog: [OMP, MINIMAX],
      settings: () => currentSettings,
      detect: async () => availableBinaryDetection(program),
      probeCli: async () =>
        probeMode === 'pending' ? probePending : { error: 'ETIMEDOUT: --version timed out' },
    })

    try {
      // 1. 重启恢复阶段（h.detection 仍为 null）：应立即沿用历史 initRecord 能力。
      agents.restore({
        version: 1,
        agents: {
          omp: {
            account: null,
            limits: [],
            init: {
              version: '19.4.3',
              capabilities: { listSessions: true, listAllSessions: true, loadSession: true },
            },
          },
          minimax: {
            account: null,
            limits: [],
            init: {
              version: '0.8.5',
              capabilities: { listSessions: true, loadSession: true },
            },
          },
        },
      })
      expect(agents.status('omp').capabilities.listSessions).toBe(true)
      expect(agents.status('omp').capabilities.listAllSessions).toBe(true)
      expect(agents.status('minimax').capabilities.listSessions).toBe(true)
      // 升级兼容：旧缓存仅有 listSessions: true 的 ACP Agent 自动推导 listAllSessions: true。
      expect(agents.status('minimax').capabilities.listAllSessions).toBe(true)

      // 2. detectAll 完成但后台 --version 尚未返回时（binaryVersion 为 null），仍保持沿用不闪烁。
      await agents.detectAll()
      expect(agents.status('omp').capabilities.listSessions).toBe(true)
      expect(agents.status('minimax').capabilities.listSessions).toBe(true)

      // 3. 后台 --version 返回等价版本号（带前导 v 前缀）后，仍保持沿用。
      resolveProbe({ version: 'v19.4.3' })
      // 等待微任务让后台 askBinaryVersion 完成状态广播。
      await Promise.resolve()
      await Promise.resolve()
      expect(agents.status('omp').capabilities.listSessions).toBe(true)

      // 4. 后续刷新时 --version 超时报错（binaryVersion 回到 null），依然回退沿用历史缓存。
      probeMode = 'error'
      await agents.check('omp')
      expect(agents.status('omp').capabilities.listSessions).toBe(true)

      // 整个检测/探测过程中广播出的 OMP 状态从未把 listSessions 覆写为 false。
      const ompStatuses = emitted.filter((status) => status.id === 'omp')
      expect(ompStatuses.length).toBeGreaterThan(0)
      expect(ompStatuses.every((status) => status.capabilities.listSessions === true)).toBe(true)

      // 保持引用以便按需检查 settings 更新。
      currentSettings = makeSettings({ agents: { omp: { enabled: true } } })
    } finally {
      await agents.stopAll()
    }
  })

  it('明确探测到不同的新版本号或 Agent 不可用/禁用/卸载时使旧 initRecord 能力缓存失效', async () => {
    let currentSettings = makeSettings({
      agents: {
        omp: { enabled: true },
        minimax: { enabled: true },
      },
    })
    let ompDetection: Detection | null = null
    let ompVersion: CliVersion = { version: '19.4.3' }
    let minimaxDetection: Detection | null = null
    const { agents, program } = await createManager({
      catalog: [OMP, MINIMAX],
      settings: () => currentSettings,
      detect: async (def) => {
        if (def.id === 'omp') return ompDetection ?? availableBinaryDetection(program)
        return minimaxDetection ?? availableBinaryDetection(`${program}-minimax`)
      },
      probeCli: async (prog) => (prog.endsWith('-minimax') ? { version: '0.8.5' } : ompVersion),
    })

    try {
      agents.restore({
        version: 1,
        agents: {
          omp: {
            account: null,
            limits: [],
            init: {
              version: '19.4.3',
              capabilities: { listSessions: true, listAllSessions: true },
            },
          },
          minimax: {
            account: null,
            limits: [],
            init: { version: '0.8.5', capabilities: { listSessions: true, listAllSessions: true } },
          },
        },
      })

      await agents.check()
      expect(agents.status('omp').capabilities.listSessions).toBe(true)
      expect(agents.status('minimax').capabilities.listSessions).toBe(true)

      // 1. 明确探测到不同的新版本号 -> 旧缓存失效。
      ompVersion = { version: '20.0.0' }
      await agents.check('omp')
      expect(agents.status('omp').capabilities.listSessions).toBe(false)
      expect(agents.status('omp').capabilities.listAllSessions).toBeUndefined()

      // 版本回退回原版本后，同版本缓存可再次命中。
      ompVersion = { version: '19.4.3' }
      await agents.check('omp')
      expect(agents.status('omp').capabilities.listSessions).toBe(true)

      // 2. 明确探测到 Agent 未安装 -> 旧缓存失效。
      ompDetection = {
        state: 'not-installed',
        detail: 'omp not found',
        reason: { kind: 'not-installed' },
      }
      await agents.check('omp')
      expect(agents.status('omp').capabilities.listSessions).toBe(false)

      // 3. 明确探测到 Node 缺失 / 过旧 -> 旧缓存失效。
      minimaxDetection = {
        state: 'node-outdated',
        detail: 'node outdated',
        reason: { kind: 'needs-node', minimum: '22.0.0', installed: '18.0.0' },
      }
      await agents.check('minimax')
      expect(agents.status('minimax').capabilities.listSessions).toBe(false)

      // 4. 恢复可用后若禁用或卸载 Agent -> 旧缓存失效。
      minimaxDetection = availableBinaryDetection(`${program}-minimax`)
      await agents.check('minimax')
      expect(agents.status('minimax').capabilities.listSessions).toBe(true)

      currentSettings = makeSettings({
        agents: { omp: { enabled: true }, minimax: { enabled: true } },
        disabledAgents: ['minimax'],
      })
      expect(agents.status('minimax').capabilities.listSessions).toBe(false)

      currentSettings = makeSettings({
        agents: { omp: { enabled: true }, minimax: { enabled: true, uninstalled: true } },
      })
      expect(agents.status('minimax').capabilities.listSessions).toBe(false)
    } finally {
      await agents.stopAll()
    }
  })

  it('ACP 旧缓存自动推导 listAllSessions、非 ACP 优选协议不误推导，且降级标记后持久化生效', async () => {
    const currentSettings = makeSettings({
      agents: {
        kimi: { enabled: true },
        opencode: { enabled: true },
      },
    })
    const { agents, program, rememberedSnapshots } = await createManager({
      catalog: [KIMI, OPENCODE],
      settings: () => currentSettings,
      detect: async (def) =>
        def.id === 'opencode'
          ? {
              ...availableBinaryDetection(program),
              cli: { path: program, version: '2.4.0', variable: null, problem: null },
            }
          : {
              ...availableBinaryDetection(program),
              cli: { path: program, version: '2.9.1', variable: null, problem: null },
            },
      probeCli: async () => ({ version: '2.9.1' }),
    })

    try {
      agents.restore({
        version: 1,
        agents: {
          kimi: {
            account: null,
            limits: [],
            // 模拟升级前旧版 agents.json：只存了 listSessions: true，尚未写入 listAllSessions。
            init: { version: '2.9.1', capabilities: { listSessions: true } },
          },
          opencode: {
            account: null,
            limits: [],
            // OpenCode >= 2.3.2 走 opencode-server 优选协议，不应按 ACP 误推导 listAllSessions。
            init: { version: '2.4.0', capabilities: { listSessions: true } },
          },
        },
      })
      await agents.detectAll()

      expect(agents.status('kimi').capabilities.listAllSessions).toBe(true)
      expect(agents.status('opencode').capabilities.listAllSessions).toBeUndefined()

      // 运行时降级标记不支持跨目录列表：应立即关闭状态中的 listAllSessions 并落盘持久化。
      agents.markListAllSessionsUnsupported('kimi')
      expect(agents.status('kimi').capabilities.listAllSessions).toBeUndefined()
      const persisted = rememberedSnapshots.at(-1)
      expect(persisted?.agents.kimi?.init?.capabilities.listAllSessions).toBe(false)

      // 重启恢复同一份持久化数据后，保持 listAllSessions 关闭，不被旧缓存推导逻辑重新打开。
      const restarted = await createManager({
        catalog: [KIMI],
        settings: () => currentSettings,
        detect: async () => ({
          ...availableBinaryDetection(program),
          cli: { path: program, version: '2.9.1', variable: null, problem: null },
        }),
      })
      try {
        restarted.agents.restore(persisted!)
        await restarted.agents.detectAll()
        expect(restarted.agents.status('kimi').capabilities.listSessions).toBe(true)
        expect(restarted.agents.status('kimi').capabilities.listAllSessions).toBeUndefined()
      } finally {
        await restarted.agents.stopAll()
      }
    } finally {
      await agents.stopAll()
    }
  })

  it('通过 AgentManager.restoreConfig 在不启动 omp 进程时按当前语言升级旧版 2 项英文权限模式 (#4917)', async () => {
    const { agents, program } = await createManager({
      catalog: [OMP, MINIMAX],
      settings: () => makeSettings({ agents: { omp: { enabled: true } } }),
      detect: async () => availableBinaryDetection(program),
    })

    const legacyOmpConfig: ConfigOption[] = [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        value: 'default',
        choices: [
          { value: 'default', name: 'Default', description: 'Standard ACP headless mode' },
          { value: 'plan', name: 'Plan', description: 'Read-only planning mode' },
        ],
      },
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'anthropic/claude-sonnet-4-5',
        choices: [{ value: 'anthropic/claude-sonnet-4-5', name: 'Claude Sonnet 4.5' }],
      },
    ]

    try {
      setLocale('zh-CN')
      const zhRestored = agents.restoreConfig('omp', legacyOmpConfig)
      expect(zhRestored[0]).toMatchObject({
        id: 'mode',
        name: '权限模式',
        value: 'default',
        choices: [
          { value: 'default', name: '默认' },
          { value: 'auto', name: '自动' },
          { value: 'plan', name: '计划' },
          { value: 'full-access', name: '完全访问' },
        ],
      })
      expect(zhRestored[1]).toEqual(legacyOmpConfig[1])

      setLocale('en')
      const enRestored = agents.restoreConfig('omp', zhRestored)
      expect(enRestored[0]).toMatchObject({
        id: 'mode',
        name: 'Permission mode',
        value: 'default',
        choices: [
          { value: 'default', name: 'Default' },
          { value: 'auto', name: 'Auto' },
          { value: 'plan', name: 'Plan' },
          { value: 'full-access', name: 'Full access' },
        ],
      })

      // 非 OMP 的 ACP 智能体配置保持原样不被覆盖。
      expect(agents.restoreConfig('minimax', legacyOmpConfig)).toEqual(legacyOmpConfig)
    } finally {
      setLocale('en')
      await agents.stopAll()
    }
  })

  it('strips stored Pi permission mode on interactive sessions while opt-in toggle is off, and restores it when enabled', async () => {
    let piModes = false
    const { agents, program } = await createManager({
      catalog: [PI],
      settings: () =>
        makeSettings({
          agents: piModes
            ? { pi: { enabled: true, permissionModes: true } }
            : { pi: { enabled: true } },
        }),
      detect: async () => availableBinaryDetection(program),
    })

    const storedPiConfig: ConfigOption[] = [
      {
        id: 'mode',
        name: 'Permission mode',
        category: 'mode',
        type: 'select',
        value: 'auto',
        choices: [
          { value: 'default', name: 'Default' },
          { value: 'auto', name: 'Auto' },
        ],
      },
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'anthropic/claude-sonnet-4-5',
        choices: [{ value: 'anthropic/claude-sonnet-4-5', name: 'Claude Sonnet 4.5' }],
      },
    ]

    try {
      // Off by default: interactive Pi sessions drop stored mode, enforced sessions keep it.
      expect(agents.restoreConfig('pi', storedPiConfig, { origin: 'user' })).toEqual([
        storedPiConfig[1],
      ])
      expect(agents.restoreConfig('pi', storedPiConfig, { origin: 'routine' })).toEqual(
        storedPiConfig,
      )
      expect(agents.restoreConfig('pi', storedPiConfig, { origin: 'task' })).toEqual(storedPiConfig)
      expect(await agents.defaultMode('pi', path.dirname(program))).toBeNull()

      // Opted in: interactive Pi sessions retain mode and defaultMode resolves to auto.
      piModes = true
      expect(agents.restoreConfig('pi', storedPiConfig, { origin: 'user' })).toEqual(storedPiConfig)
      expect(await agents.defaultMode('pi', path.dirname(program))).toBe('auto')
    } finally {
      await agents.stopAll()
    }
  })
})

describe('sending the state of every agent', () => {
  const accounts = (['claude-code~a', 'claude-code~b', 'claude-code~c'] as const).map((id) => ({
    id,
    name: id,
    configDir: path.join(os.tmpdir(), 'kettu-no-such-folder', id),
    created: true,
  }))
  const detect = async (def: AgentDefinition): Promise<Detection> => ({
    state: 'available',
    spec: null,
    adapter: null,
    cli: { path: `/tools/${def.id}`, version: '2.1.347', variable: null, problem: null },
  })

  it('works each status out once for a change of settings', async () => {
    let settings = makeSettings({ addedAgents: accounts })
    const { agents } = await createManager({
      catalog: [CLAUDE_CODE, OMP],
      settings: () => settings,
      detect,
    })
    try {
      await agents.list()
      const previous = settings
      settings = { ...settings, sessionTitles: false }
      const status = vi.spyOn(agents, 'status')
      await agents.settingsChanged(previous, settings)
      const asked = status.mock.calls.map(([id]) => id)
      expect(asked.toSorted()).toEqual(agents.ids(true).toSorted())
    } finally {
      await agents.stopAll()
    }
  })

  it('keeps the sign-in commands of all agents as accounts come and go', async () => {
    let settings = makeSettings({ addedAgents: accounts.slice(0, 1) })
    const sent: string[][] = []
    const { agents } = await createManager({
      catalog: [CLAUDE_CODE, OMP],
      settings: () => settings,
      detect,
      authCommands: (commands) => sent.push(commands),
    })
    const expected = () => [...new Set(agents.statuses().flatMap(signInCommandsIn))]
    const change = async (addedAgents: HostSettings['addedAgents']) => {
      const previous = settings
      settings = { ...settings, addedAgents }
      await agents.settingsChanged(previous, settings)
    }
    try {
      await agents.list()
      expect(expected().length).toBeGreaterThan(0)
      expect(sent.at(-1)).toEqual(expected())
      await change(accounts)
      expect(sent.at(-1)).toEqual(expected())
      await change([])
      expect(sent.at(-1)).toEqual(expected())
    } finally {
      await agents.stopAll()
    }
  })
})

describe('AgentManager per-agent proxy lifecycle (#3108)', () => {
  it('launches agents with per-agent proxy env, recycles idle processes, and defers busy ones', async () => {
    const root = await tempFolder('kettu-agents-proxy-')
    const program = path.join(root, process.platform === 'win32' ? 'agent.cmd' : 'agent')
    await writeFile(program, '')
    await chmod(program, 0o755)
    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const nodeRuntime = { command: process.execPath, env: {} }

    const env = new EnvironmentService({
      platform,
      nodeRuntime,
      baseEnv: {
        PATH: '',
        HOME: root,
        HTTP_PROXY: 'http://shell-proxy:8080',
        HTTPS_PROXY: 'http://shell-proxy:8080',
      },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
    })

    let currentSettings = makeSettings({
      agents: {
        omp: { enabled: true },
        minimax: { enabled: true },
      },
      proxy: { mode: 'custom', url: 'http://global:7890', noProxy: '.global' },
      agentProxies: {
        omp: { mode: 'custom', url: 'http://omp-proxy:9001', noProxy: '.omp' },
        minimax: { mode: 'direct' },
      },
    })
    env.setProxy(currentSettings.proxy)
    env.setAgentProxies(currentSettings.agentProxies ?? {})

    const launches: Array<{ agentId: AgentId; env: Env; stopped: boolean }> = []
    const agents = new AgentManager({
      catalog: [OMP, MINIMAX],
      platform,
      nodeRuntime,
      appVersion: '0.0.0-test',
      env,
      diagnostics: new Diagnostics(),
      launcher: {
        launch: (def, _spec, launchEnv) => {
          let resolveExit!: (info: ExitInfo) => void
          const exited = new Promise<ExitInfo>((resolve) => {
            resolveExit = resolve
          })
          const record = { agentId: def.id, env: launchEnv, stopped: false }
          launches.push(record)
          const spawned: SpawnedAgent = {
            pid: 1000 + launches.length,
            startedAt: Date.now(),
            exited,
            get hasExited() {
              return record.stopped
            },
            stop: async () => {
              record.stopped = true
              const info: ExitInfo = { code: 0, signal: null }
              resolveExit(info)
              return info
            },
            kill: async () => {
              record.stopped = true
              resolveExit({ code: 0, signal: 'SIGKILL' })
            },
            transport: {
              kind: 'stdio',
              stdin: new PassThrough(),
              stdout: new PassThrough(),
            },
            child: {} as SpawnedAgent['child'],
          }
          return spawned
        },
      },
      drivers: acpFake({
        kind: 'process',
        connect: () =>
          ({
            initialize: async (): Promise<AgentInit> => ({
              name: 'fake',
              version: '1.0.0',
              authMethods: [],
              raw: {},
              capabilities: {
                loadSession: true,
                listSessions: false,
                resumeSession: true,
                closeSession: false,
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
            }),
            close: () => {},
          }) as unknown as AgentConnection,
      }),
      settings: () => currentSettings,
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      detect: async () => availableBinaryDetection(program),
      probeCli: async () => ({ version: '1.0.0' }),
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    let liveCounts: Partial<Record<AgentId, number>> = {}
    let busyCounts: Partial<Record<AgentId, number>> = {}
    agents.hooks = {
      liveSessions: (id) => liveCounts[id] ?? 0,
      busySessions: (id) => busyCounts[id] ?? 0,
      agentExited: () => {},
      signedIn: () => {},
      accountChanged: (id) => {
        if ((busyCounts[id] ?? 0) === 0) liveCounts[id] = 0
      },
      optionsKnown: () => true,
      optionsSeen: () => {},
      configChanged: () => {},
    }

    try {
      await agents.detectAll()

      // 1. Both agents launch with their own per-agent proxy env, isolated from global proxy.
      await agents.ensureReady('omp')
      await agents.ensureReady('minimax')
      expect(launches).toHaveLength(2)
      expect(launches[0]!.env.HTTPS_PROXY).toBe('http://omp-proxy:9001')
      expect(launches[0]!.env.NO_PROXY).toBe('.omp,localhost,127.0.0.1,::1')
      expect(launches[1]!.env.HTTPS_PROXY).toBeUndefined()
      expect(launches[1]!.env.HTTP_PROXY).toBeUndefined()
      expect(launches[1]!.env.NO_PROXY).toBeUndefined()

      // 2. Changing omp's proxy while omp is idle stops omp's process immediately, leaving minimax running.
      const prev1 = currentSettings
      currentSettings = {
        ...currentSettings,
        agentProxies: {
          ...currentSettings.agentProxies,
          omp: { mode: 'custom', url: 'socks5://127.0.0.1:1080', noProxy: '' },
        },
      }
      env.setAgentProxies(currentSettings.agentProxies ?? {})
      await agents.settingsChanged(prev1, currentSettings)
      expect(launches[0]!.stopped).toBe(true)
      expect(launches[1]!.stopped).toBe(false)

      // Next start of omp picks up the new SOCKS5 proxy.
      await agents.ensureReady('omp')
      expect(launches).toHaveLength(3)
      expect(launches[2]!.env.ALL_PROXY).toBe('socks5://127.0.0.1:1080')
      expect(launches[2]!.env.NO_PROXY).toBe('localhost,127.0.0.1,::1')

      // 3. Changing minimax's proxy while minimax has a busy turn defers stop until idle.
      liveCounts = { minimax: 1 }
      busyCounts = { minimax: 1 }
      const prev2 = currentSettings
      currentSettings = {
        ...currentSettings,
        agentProxies: {
          ...currentSettings.agentProxies,
          minimax: { mode: 'follow' },
        },
      }
      env.setAgentProxies(currentSettings.agentProxies ?? {})
      await agents.settingsChanged(prev2, currentSettings)
      // Must NOT interrupt the running turn.
      expect(launches[1]!.stopped).toBe(false)

      // Once the turn finishes (busy drops to 0), sessionActivityChanged flushes the pending restart.
      busyCounts = { minimax: 0 }
      agents.sessionActivityChanged('minimax')
      // Wait a microtask/tick for the async pending flush to finish stopping.
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(launches[1]!.stopped).toBe(true)
      // Unaffected omp stays running.
      expect(launches[2]!.stopped).toBe(false)

      // Next start of minimax inherits the global custom proxy.
      await agents.ensureReady('minimax')
      expect(launches).toHaveLength(4)
      expect(launches[3]!.env.HTTPS_PROXY).toBe('http://global:7890')
      expect(launches[3]!.env.NO_PROXY).toBe('.global,localhost,127.0.0.1,::1')
    } finally {
      await agents.stopAll()
    }
  })

  it('routes deferred agents to all and non-deferred or gateway agents to core tool listing', async () => {
    const { agents } = await createManager({
      catalog: [CLAUDE_CODE, CODEX, PI, ANTIGRAVITY, OPENCODE, CLINE, KIMI],
      settings: () => makeSettings(),
      detect: async () => availableBinaryDetection('/bin/true'),
    })
    try {
      expect(agents.toolListing('claude-code')).toBe('all')
      expect(agents.toolListing('codex')).toBe('all')
      expect(agents.toolListing('pi')).toBe('all')
      expect(agents.toolListing('antigravity')).toBe('core')
      expect(agents.toolGateway('antigravity')).toBe(true)
      expect(agents.toolListing('antigravity', '1.5.25')).toBe('core')
      expect(agents.toolGateway('antigravity', '1.5.25')).toBe(true)
      expect(agents.toolListing('antigravity', '1.5.26')).toBe('all')
      expect(agents.toolGateway('antigravity', '1.5.26')).toBe(false)
      expect(agents.defersMcpTools('antigravity', '1.6.4')).toBe(true)
      expect(agents.toolListing('opencode')).toBe('core')
      expect(agents.toolListing('cline')).toBe('core')
      expect(agents.toolListing('kimi')).toBe('core')
    } finally {
      await agents.stopAll()
    }
  })

  it('uses detected Antigravity >= 1.5.26 version to bypass toolGateway and list all MCP tools', async () => {
    const { agents } = await createManager({
      catalog: [ANTIGRAVITY],
      settings: () => makeSettings(),
      detect: async () => ({
        state: 'available',
        spec: {
          command: '/bin/true',
          args: ['acp'],
          env: {},
          shell: false,
          display: { command: '/bin/true', args: ['acp'], env: {} },
        },
        adapter: null,
        cli: { path: '/bin/true', version: '1.6.4', variable: null, problem: null },
      }),
    })
    try {
      await agents.detectAll()
      expect(agents.defersMcpTools('antigravity')).toBe(true)
      expect(agents.toolGateway('antigravity')).toBe(false)
      expect(agents.toolListing('antigravity')).toBe('all')
    } finally {
      await agents.stopAll()
    }
  })
})

describe('Antigravity CLI update prefers agy update over manifest download', () => {
  async function createAgyUpdateHarness(options: {
    relPath: string
    def?: AgentDefinition
    installedVersion?: string
    latestVersion?: string
  }) {
    const rawRoot = await tempFolder('kettu-agy-update-')
    const root = await realpath(rawRoot)
    const home = path.join(root, 'home')
    const agyPath = path.join(root, options.relPath)
    await mkdir(home, { recursive: true })
    await mkdir(path.dirname(agyPath), { recursive: true })
    await writeFile(agyPath, '')
    await chmod(agyPath, 0o755)
    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(home)
    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const nodeRuntime = { command: process.execPath, env: {} }
    let currentVersion = options.installedVersion ?? '1.5.26'
    const latestVersion = options.latestVersion ?? '1.5.29'
    const ranPrograms: Array<{ program: string; args: readonly string[] }> = []
    const manifestCalls: Array<{ targetPath: string }> = []
    const def = options.def ?? ANTIGRAVITY

    const agents = new AgentManager({
      catalog: [def],
      platform,
      nodeRuntime,
      appVersion: '0.0.0-test',
      env: new EnvironmentService({
        platform,
        nodeRuntime,
        baseEnv: { PATH: '', HOME: home },
        resolve: async ({ baseEnv }) => ({
          env: baseEnv,
          source: 'inherited',
          shell: null,
          durationMs: 0,
          warning: null,
        }),
        probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
      }),
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          throw new Error('本单测不应拉起真实子进程')
        },
      },
      settings: () => makeSettings({ agents: { [def.id]: { enabled: true } } }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      detect: async () => availableBinaryDetection(agyPath),
      probeCli: async () => ({ version: currentVersion }),
      fetchProgramLatest: async () => latestVersion,
      runProgram: async (run) => {
        ranPrograms.push({ program: run.program, args: run.args })
        currentVersion = latestVersion
        const output = new TextRing(4096)
        output.push('✓ Update successful!\n')
        return {
          code: 0,
          signal: null,
          output,
          stdout: '✓ Update successful!\n',
          timedOut: false,
          aborted: false,
        }
      },
      installManifestBinary: async (manifest) => {
        manifestCalls.push({ targetPath: manifest.targetPath })
        currentVersion = latestVersion
        return {
          version: latestVersion,
          path: manifest.targetPath,
          url: 'https://storage.googleapis.com/antigravity-public/agy.tar.gz',
          sha512: '0'.repeat(128),
        }
      },
      fetchRegistry: emptyRegistry,
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    return {
      agents,
      agyPath,
      ranPrograms,
      manifestCalls,
      cleanup: async () => {
        homedirSpy.mockRestore()
        await agents.stopAll()
      },
    }
  }

  it('offers and executes agy update for standard default and ~/.gemini/bin installs', async () => {
    const exe = process.platform === 'win32' ? 'agy.exe' : 'agy'
    const defaultRel =
      process.platform === 'win32'
        ? path.join('home', 'AppData', 'Local', 'agy', 'bin', exe)
        : path.join('home', '.local', 'bin', exe)
    for (const relPath of [defaultRel, path.join('home', '.gemini', 'bin', exe)]) {
      const h = await createAgyUpdateHarness({ relPath })
      try {
        await h.agents.list()
        await h.agents.checkUpdates()
        await vi.waitFor(() => {
          expect(h.agents.status('antigravity').cli?.update).toEqual({
            version: '1.5.29',
            command: `${exe} update`,
          })
        })

        await h.agents.updateCli('antigravity')
        expect(h.ranPrograms).toEqual([{ program: h.agyPath, args: ['update'] }])
        expect(h.manifestCalls).toEqual([])
        expect(h.agents.status('antigravity').cli?.update).toBeNull()
      } finally {
        await h.cleanup()
      }
    }
  })

  it('offers and executes <customPath> update for custom binary paths instead of manifest download', async () => {
    const exe = process.platform === 'win32' ? 'agy.exe' : 'agy'
    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const h = await createAgyUpdateHarness({ relPath: path.join('custom', 'bin', exe) })
    try {
      await h.agents.list()
      await h.agents.checkUpdates()
      await vi.waitFor(() => {
        expect(h.agents.status('antigravity').cli?.update).toEqual({
          version: '1.5.29',
          command: formatCommand({ command: h.agyPath, args: ['update'] }, platform),
        })
      })

      await h.agents.updateCli('antigravity')
      expect(h.ranPrograms).toEqual([{ program: h.agyPath, args: ['update'] }])
      expect(h.manifestCalls).toEqual([])
      expect(h.agents.status('antigravity').cli?.update).toBeNull()
    } finally {
      await h.cleanup()
    }
  })

  it('still falls back to manifestUpdate when a standalone binary defines no selfUpdate command', async () => {
    const exe = process.platform === 'win32' ? 'agy.exe' : 'agy'
    const noSelfUpdate: AgentDefinition = {
      ...ANTIGRAVITY,
      installs: {
        ...ANTIGRAVITY.installs!,
        selfUpdate: undefined,
      },
    }
    const h = await createAgyUpdateHarness({
      relPath: path.join('custom', 'bin', exe),
      def: noSelfUpdate,
    })
    try {
      await h.agents.list()
      await h.agents.checkUpdates()
      await vi.waitFor(() => {
        expect(h.agents.status('antigravity').cli?.update?.command).toContain(
          'antigravity-cli-auto-updater',
        )
      })

      await h.agents.updateCli('antigravity')
      expect(h.ranPrograms).toEqual([])
      expect(h.manifestCalls).toEqual([{ targetPath: h.agyPath }])
    } finally {
      await h.cleanup()
    }
  })
})

describe('Legacy ~/.claude/local npm wrapper & no-version-change convergence (#5189) + Codex/Pi selfUpdate (#5191)', () => {
  it('classifies ~/.claude/local npm wrapper as npm channel, avoids native binary check, and converges on unchanged version', async () => {
    if (process.platform === 'win32') return
    const rawRoot = await tempFolder('kettu-claude-local-')
    const root = await realpath(rawRoot)
    const home = path.join(root, 'home')
    const localDir = path.join(home, '.claude', 'local')
    const claudePath = path.join(localDir, 'claude')
    await mkdir(path.join(localDir, 'node_modules', '@anthropic-ai', 'claude-code'), {
      recursive: true,
    })
    await writeFile(
      path.join(localDir, 'package.json'),
      JSON.stringify({ dependencies: { '@anthropic-ai/claude-code': '^2.1.341' } }),
    )
    await writeFile(
      path.join(localDir, 'node_modules', '@anthropic-ai', 'claude-code', 'package.json'),
      JSON.stringify({ name: '@anthropic-ai/claude-code', version: '2.1.341' }),
    )
    await writeFile(claudePath, '#!/bin/bash\nexec "$0"\n')
    await chmod(claudePath, 0o755)

    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(home)
    const platform = process.platform
    const nodeRuntime = { command: process.execPath, env: {} }
    let httpCheckCalled = false
    let npmLatest = '2.1.341'
    const ranPrograms: Array<{ program: string; args: readonly string[] }> = []

    const agents = new AgentManager({
      catalog: [CLAUDE_CODE],
      platform,
      nodeRuntime,
      appVersion: '0.0.0-test',
      env: new EnvironmentService({
        platform,
        nodeRuntime,
        baseEnv: { PATH: '', HOME: home },
        resolve: async ({ baseEnv }) => ({
          env: baseEnv,
          source: 'inherited',
          shell: null,
          durationMs: 0,
          warning: null,
        }),
        probe: async () => ({
          nodeVersion: '22.0.0',
          npmPath: '/usr/local/bin/npm',
          nodePath: process.execPath,
        }),
      }),
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          throw new Error('should not launch real agent')
        },
      },
      settings: () => makeSettings({ agents: { 'claude-code': { enabled: true } } }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      detect: async () => ({
        ...availableBinaryDetection(claudePath, []),
        cli: {
          path: claudePath,
          version: '2.1.341',
          variable: null,
          problem: null,
        },
      }),
      fetchLatest: async (req) => {
        if (req.package === '@anthropic-ai/claude-code') {
          return { adapterVersion: npmLatest, cliVersion: null }
        }
        return { adapterVersion: '0.3.314', cliVersion: null }
      },
      fetchProgramLatest: async () => {
        httpCheckCalled = true
        return '2.1.345'
      },
      runProgram: async (run) => {
        ranPrograms.push({ program: run.program, args: run.args })
        const output = new TextRing(4096)
        output.push('Claude Code is up to date (2.1.341)\n')
        return {
          code: 0,
          signal: null,
          output,
          stdout: 'Claude Code is up to date (2.1.341)\n',
          timedOut: false,
          aborted: false,
        }
      },
      fetchRegistry: emptyRegistry,
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    try {
      await agents.list()
      expect(agents.status('claude-code').cli?.method).toBe('npm')

      // Native release endpoint is 2.1.345, but npm latest is 2.1.341 -> must NOT use HTTP endpoint.
      await agents.checkUpdates()
      expect(httpCheckCalled).toBe(false)
      expect(agents.status('claude-code').cli?.update).toBeNull()

      // When npm reports a newer version, `claude update` is offered; if it exits 0 without
      // advancing the version, updateSkipped converges to true so the popup stops looping.
      npmLatest = '2.1.345'
      await agents.checkUpdates()
      await vi.waitFor(() => {
        expect(agents.status('claude-code').cli?.update).toEqual({
          version: '2.1.345',
          command: 'claude update',
        })
      })
      expect(agents.status('claude-code').updateSkipped).toBe(false)

      await agents.updateCli('claude-code')
      expect(ranPrograms).toEqual([{ program: claudePath, args: ['update'] }])
      expect(agents.status('claude-code').updateSkipped).toBe(true)
    } finally {
      homedirSpy.mockRestore()
      await agents.stopAll()
    }
  })

  it('offers and executes codex update for standalone and custom-path Codex installs', async () => {
    if (process.platform === 'win32') return
    const rawRoot = await tempFolder('kettu-codex-update-')
    const root = await realpath(rawRoot)
    const home = path.join(root, 'home')
    await mkdir(home, { recursive: true })
    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(home)
    const platform = process.platform
    const nodeRuntime = { command: process.execPath, env: {} }

    const cases = [
      {
        rel: path.join('home', '.codex', 'packages', 'standalone', 'codex'),
        expectedMethod: 'script' as const,
        expectedCommand: 'codex update',
      },
      {
        rel: path.join('custom', 'bin', 'codex'),
        expectedMethod: null,
        expectedCommand: null as string | null,
      },
    ]

    try {
      for (const tc of cases) {
        const codexPath = path.join(root, tc.rel)
        await mkdir(path.dirname(codexPath), { recursive: true })
        await writeFile(codexPath, '')
        await chmod(codexPath, 0o755)

        let currentVersion = '0.176.0'
        const ranPrograms: Array<{ program: string; args: readonly string[] }> = []
        const agents = new AgentManager({
          catalog: [CODEX],
          platform,
          nodeRuntime,
          appVersion: '0.0.0-test',
          env: new EnvironmentService({
            platform,
            nodeRuntime,
            baseEnv: { PATH: '', HOME: home },
            resolve: async ({ baseEnv }) => ({
              env: baseEnv,
              source: 'inherited',
              shell: null,
              durationMs: 0,
              warning: null,
            }),
            probe: async () => ({
              nodeVersion: '22.0.0',
              npmPath: '/usr/local/bin/npm',
              nodePath: process.execPath,
            }),
          }),
          diagnostics: new Diagnostics(),
          launcher: {
            launch: () => {
              throw new Error('should not launch real agent')
            },
          },
          settings: () => makeSettings({ agents: { codex: { enabled: true } } }),
          reportsDir: path.join(root, 'reports'),
          adaptersDir: root,
          detect: async () => ({
            ...availableBinaryDetection(codexPath, ['app-server']),
            cli: { path: codexPath, version: currentVersion, variable: null, problem: null },
          }),
          fetchLatest: async () => ({ adapterVersion: '0.177.0', cliVersion: null }),
          fetchProgramLatest: async () => '0.177.0',
          runProgram: async (run) => {
            ranPrograms.push({ program: run.program, args: run.args })
            currentVersion = '0.177.0'
            return {
              code: 0,
              signal: null,
              output: new TextRing(4096),
              stdout: 'Updated to 0.177.0\n',
              timedOut: false,
              aborted: false,
            }
          },
          fetchRegistry: emptyRegistry,
          status: () => {},
          processes: () => {},
          authCommands: () => {},
        })

        try {
          await agents.list()
          expect(agents.status('codex').cli?.method).toBe(tc.expectedMethod)
          await agents.checkUpdates()
          const expectedCmd =
            tc.expectedCommand ?? formatCommand({ command: codexPath, args: ['update'] }, platform)
          await vi.waitFor(() => {
            expect(agents.status('codex').cli?.update).toEqual({
              version: '0.177.0',
              command: expectedCmd,
            })
          })
          await agents.updateCli('codex')
          expect(ranPrograms).toEqual([{ program: codexPath, args: ['update'] }])
          expect(agents.status('codex').cli?.update).toBeNull()
        } finally {
          await agents.stopAll()
        }
      }
    } finally {
      homedirSpy.mockRestore()
    }
  })

  it('detects and runs codex update for standalone Codex without npm (#6423)', async () => {
    if (process.platform === 'win32') return
    const rawRoot = await tempFolder('kettu-codex-no-npm-')
    const root = await realpath(rawRoot)
    const home = path.join(root, 'home')
    const codexReal = path.join(home, '.codex', 'packages', 'standalone', 'current', 'bin', 'codex')
    const codexLink = path.join(home, '.local', 'bin', 'codex')
    await mkdir(path.dirname(codexReal), { recursive: true })
    await mkdir(path.dirname(codexLink), { recursive: true })
    await writeFile(codexReal, '')
    await chmod(codexReal, 0o755)
    await symlink(codexReal, codexLink)

    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(home)
    const platform = process.platform
    const nodeRuntime = { command: process.execPath, env: {} }

    let currentVersion = '0.166.0'
    const checkedUrls: string[][] = []
    const ranPrograms: Array<{ program: string; args: readonly string[] }> = []

    const agents = new AgentManager({
      catalog: [CODEX],
      platform,
      nodeRuntime,
      appVersion: '0.0.0-test',
      env: new EnvironmentService({
        platform,
        nodeRuntime,
        baseEnv: { PATH: '', HOME: home },
        resolve: async ({ baseEnv }) => ({
          env: baseEnv,
          source: 'inherited',
          shell: null,
          durationMs: 0,
          warning: null,
        }),
        probe: async () => ({
          nodeVersion: null,
          npmPath: null,
          nodePath: null,
        }),
      }),
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          throw new Error('should not launch real agent')
        },
      },
      settings: () => makeSettings({ agents: { codex: { enabled: true } } }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      detect: async () => ({
        ...availableBinaryDetection(codexLink, ['app-server']),
        cli: { path: codexLink, version: currentVersion, variable: null, problem: null },
      }),
      fetchLatest: async () => {
        throw new Error('npm fetchLatest must not be called when npm is absent')
      },
      fetchProgramLatest: async ({ urls, parse }) => {
        checkedUrls.push([...urls])
        return parse('{"tag_name":"rust-v0.178.0","assets":[]}') ?? ''
      },
      runProgram: async (run) => {
        ranPrograms.push({ program: run.program, args: run.args })
        currentVersion = '0.178.0'
        return {
          code: 0,
          signal: null,
          output: new TextRing(4096),
          stdout: 'Updated to 0.178.0\n',
          timedOut: false,
          aborted: false,
        }
      },
      fetchRegistry: emptyRegistry,
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    try {
      await agents.list()
      expect(agents.status('codex').cli?.method).toBe('script')
      await agents.checkUpdates()
      expect(checkedUrls).toEqual([
        [
          'https://releases.openai.com/codex/channels/latest',
          'https://registry.npmjs.org/@openai/codex/latest',
        ],
      ])
      await vi.waitFor(() => {
        expect(agents.status('codex').cli?.update).toEqual({
          version: '0.178.0',
          command: 'codex update',
        })
      })
      await agents.updateCli('codex')
      expect(ranPrograms).toEqual([{ program: codexLink, args: ['update'] }])
      expect(agents.status('codex').cli?.update).toBeNull()
    } finally {
      homedirSpy.mockRestore()
      await agents.stopAll()
    }
  })

  it('detects Pi managed symlink (~/.local/bin/pi -> ~/.pi/agent/bin/pi) and runs pi update --self', async () => {
    if (process.platform === 'win32') return
    const rawRoot = await tempFolder('kettu-pi-update-')
    const root = await realpath(rawRoot)
    const home = path.join(root, 'home')
    const piReal = path.join(home, '.pi', 'agent', 'bin', 'pi')
    const piLink = path.join(home, '.local', 'bin', 'pi')
    await mkdir(path.dirname(piReal), { recursive: true })
    await mkdir(path.dirname(piLink), { recursive: true })
    await writeFile(piReal, '#!/bin/sh\necho pi\n')
    await chmod(piReal, 0o755)
    await symlink(piReal, piLink)

    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(home)
    const platform = process.platform
    const nodeRuntime = { command: process.execPath, env: {} }
    let currentVersion = '1.9.0'
    const ranPrograms: Array<{ program: string; args: readonly string[] }> = []

    const agents = new AgentManager({
      catalog: [PI],
      platform,
      nodeRuntime,
      appVersion: '0.0.0-test',
      env: new EnvironmentService({
        platform,
        nodeRuntime,
        baseEnv: { PATH: '', HOME: home },
        resolve: async ({ baseEnv }) => ({
          env: baseEnv,
          source: 'inherited',
          shell: null,
          durationMs: 0,
          warning: null,
        }),
        probe: async () => ({
          nodeVersion: '22.0.0',
          npmPath: '/usr/local/bin/npm',
          nodePath: process.execPath,
        }),
      }),
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          throw new Error('should not launch real agent')
        },
      },
      settings: () => makeSettings({ agents: { pi: { enabled: true } } }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      detect: async () => ({
        ...availableBinaryDetection(piLink, ['--mode', 'rpc']),
        cli: { path: piLink, version: currentVersion, variable: null, problem: null },
      }),
      fetchLatest: async () => ({ adapterVersion: '1.9.1', cliVersion: null }),
      runProgram: async (run) => {
        ranPrograms.push({ program: run.program, args: run.args })
        currentVersion = '1.9.1'
        return {
          code: 0,
          signal: null,
          output: new TextRing(4096),
          stdout: 'Updated pi to 1.9.1\n',
          timedOut: false,
          aborted: false,
        }
      },
      fetchRegistry: emptyRegistry,
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    try {
      await agents.list()
      expect(agents.status('pi').cli?.method).toBe('script')
      await agents.checkUpdates()
      await vi.waitFor(() => {
        expect(agents.status('pi').cli?.update).toEqual({
          version: '1.9.1',
          command: 'pi update --self',
        })
      })
      await agents.updateCli('pi')
      expect(ranPrograms).toEqual([{ program: piLink, args: ['update', '--self'] }])
      expect(agents.status('pi').cli?.update).toBeNull()
    } finally {
      homedirSpy.mockRestore()
      await agents.stopAll()
    }
  })
})

describe('Cursor CLI --list-models empty-cache discovery', () => {
  async function createCursorHarness(
    runProgram: NonNullable<ConstructorParameters<typeof AgentManager>[0]['runProgram']>,
    initialKnown = false,
  ) {
    const root = await tempFolder('kettu-cursor-models-')
    const program = path.join(
      root,
      process.platform === 'win32' ? 'cursor-agent.cmd' : 'cursor-agent',
    )
    await writeFile(program, '#!/bin/sh\nexit 0\n', 'utf8')
    if (process.platform !== 'win32') await chmod(program, 0o755)
    let known = initialKnown
    const seen: ConfigOption[][] = []
    let launchCount = 0
    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const nodeRuntime = { command: process.execPath, env: {} }
    const env = new EnvironmentService({
      platform,
      nodeRuntime,
      baseEnv: { PATH: '', HOME: root },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
    })
    const agents = new AgentManager({
      catalog: [CURSOR],
      platform,
      nodeRuntime,
      appVersion: '0.1.0',
      env,
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          launchCount++
          throw new Error('ACP launch should not be needed for cursor-agent --list-models')
        },
      },
      settings: () => makeSettings({ agents: { cursor: { enabled: true } } }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      detect: async () => availableBinaryDetection(program),
      probeCli: async () => ({ version: '1.0.0' }),
      runProgram,
      timings: { optionsMs: 5_000 },
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })
    agents.hooks = {
      liveSessions: () => 0,
      agentExited: () => {},
      signedIn: () => {},
      accountChanged: () => {},
      optionsKnown: () => known,
      optionsSeen: (_id, config) => {
        known = true
        seen.push(config)
      },
      configChanged: () => {},
    }
    return {
      agents,
      program,
      seen,
      launchCount: () => launchCount,
      cleanup: async () => {
        await agents.stopAll()
      },
    }
  }

  it('populates Cursor models via cursor-agent --list-models without launching ACP when cache is empty', async () => {
    const calls: { program: string; args: string[] }[] = []
    const h = await createCursorHarness(async (opts) => {
      calls.push({ program: opts.program, args: [...opts.args] })
      return {
        code: 0,
        signal: null,
        timedOut: false,
        aborted: false,
        output: new TextRing(1024),
        stdout: [
          'Available models',
          'auto - Auto (default)',
          'composer-2-fast - Composer 2 Fast (current)',
          'claude-4.5-opus-high-thinking - Claude 4.5 Opus (Thinking)',
        ].join('\n'),
      }
    })
    try {
      await h.agents.readFirstOptions('cursor')
      expect(calls).toEqual([{ program: h.program, args: ['--list-models'] }])
      expect(h.launchCount()).toBe(0)
      expect(h.seen).toEqual([
        [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            value: 'composer-2-fast',
            choices: [
              { value: 'auto', name: 'Auto' },
              { value: 'composer-2-fast', name: 'Composer 2 Fast' },
              { value: 'claude-4.5-opus-high-thinking', name: 'Claude 4.5 Opus (Thinking)' },
            ],
          },
        ],
      ])
      expect(h.agents.status('cursor').signIn).toBe('signed-in')

      // Once options are known, subsequent calls do not overwrite richer ACP options via CLI.
      await h.agents.readFirstOptions('cursor')
      await h.agents.readOptions('cursor')
      expect(calls).toHaveLength(1)
    } finally {
      await h.cleanup()
    }
  })

  it('refreshes a list the CLI gave, never the fuller options of a session', async () => {
    const h = await createCursorHarness(async () => ({
      code: 0,
      signal: null,
      timedOut: false,
      aborted: false,
      output: new TextRing(1024),
      stdout: 'auto - Auto (default)\ncomposer-3 - Composer 3',
    }))
    const model: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'auto',
      choices: [{ value: 'auto', name: 'Auto' }],
    }
    const effort: ConfigOption = {
      id: 'effort',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      value: 'high',
      choices: [{ value: 'high', name: 'High' }],
    }
    let kept: readonly ConfigOption[] = [model, effort]
    let observedAt = 1
    const { optionsSeen } = h.agents.hooks
    h.agents.hooks = {
      ...h.agents.hooks,
      optionsKnown: () => true,
      optionsMeta: () => ({ observedAt, configFingerprint: null, config: kept }),
      optionsSeen: (id, config, folder) => {
        observedAt += 1
        optionsSeen(id, config, folder)
      },
    }
    try {
      const named: string[][] = []
      h.agents.hooks.modelsNamed = (_id, ids) => void named.push([...ids])
      expect(await h.agents.refreshOptions('cursor')).toBe('read')
      expect(h.seen).toEqual([])
      expect(named).toEqual([['auto', 'composer-3']])
      expect(h.launchCount()).toBe(0)
      kept = [model]
      expect(await h.agents.refreshOptions('cursor')).toBe('read')
      expect(h.seen[0]?.[0]?.choices?.map((choice) => choice.value)).toEqual(['auto', 'composer-3'])
    } finally {
      await h.cleanup()
    }
  })

  it('asks the CLI again after six hours and when the program changed, and opens no session', async () => {
    let asked = 0
    const h = await createCursorHarness(async () => {
      asked++
      return {
        code: 0,
        signal: null,
        timedOut: false,
        aborted: false,
        output: new TextRing(1024),
        stdout: 'auto - Auto (default)\ncomposer-3 - Composer 3',
      }
    })
    const model: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'auto',
      choices: [{ value: 'auto', name: 'Auto' }],
    }
    const effort: ConfigOption = { ...model, id: 'effort', category: 'thought_level' }
    const hours = (count: number) => Date.now() - count * 60 * 60_000
    let config: ConfigOption[] = [model]
    let observedAt = hours(1)
    let program: string | null = null
    let known = false
    let named = 0
    const { optionsSeen } = h.agents.hooks
    h.agents.hooks = {
      ...h.agents.hooks,
      optionsKnown: () => known,
      optionsMeta: () => ({ observedAt, configFingerprint: null, config, program }),
      optionsProgramSeen: (_id, mark) => {
        program = mark
      },
      optionsSeen: (id, next, folder) => {
        observedAt = Date.now()
        optionsSeen(id, next, folder)
      },
      modelsNamed: () => {
        named++
      },
    }
    try {
      // Keep the cache unknown until `noteOptionsObserved` records `program`, so `detectAll()`'s
      // background version probe does not treat the unseeded `program: null` as a legacy stale
      // cache and race a background `readOptions('cursor')` against test setup.
      await h.agents.detectAll()
      await h.agents.noteOptionsObserved('cursor')
      expect(program).not.toBeNull()
      known = true
      await h.agents.readOptions('cursor')
      expect(asked).toBe(0)

      observedAt = hours(7)
      await h.agents.readOptions('cursor')
      expect([asked, h.seen.length]).toEqual([1, 1])
      await h.agents.readOptions('cursor')
      expect(asked).toBe(1)

      program = 'runtime:0.9.0|bin:/old/cursor-agent'
      await h.agents.readOptions('cursor')
      expect([asked, h.seen.length]).toEqual([2, 2])

      // A session's options are only held against the list, and not again right after.
      config = [model, effort]
      observedAt = hours(7)
      await h.agents.readOptions('cursor')
      await h.agents.readOptions('cursor')
      expect([asked, h.seen.length, named]).toEqual([3, 2, 1])
      expect(h.launchCount()).toBe(0)
    } finally {
      await h.cleanup()
    }
  })

  it('marks Cursor as signIn required instead of throwing when --list-models reports auth required', async () => {
    const h = await createCursorHarness(async () => {
      const output = new TextRing(1024)
      output.push('Authentication required. Please log in with `cursor-agent login`.\n')
      return {
        code: 1,
        signal: null,
        timedOut: false,
        aborted: false,
        output,
        stdout: '',
      }
    })
    try {
      await h.agents.readFirstOptions('cursor')
      expect(h.seen).toEqual([])
      expect(h.agents.status('cursor').signIn).toBe('required')
    } finally {
      await h.cleanup()
    }
  })

  it('throws agent_unavailable from readFirstOptions on timeout and degrades cleanly in readOptions', async () => {
    const h = await createCursorHarness(async () => ({
      code: null,
      signal: 'SIGKILL',
      timedOut: true,
      aborted: false,
      output: new TextRing(1024),
      stdout: '',
    }))
    try {
      await expect(h.agents.readFirstOptions('cursor')).rejects.toMatchObject({
        code: 'agent_unavailable',
      })
      await expect(h.agents.readOptions('cursor')).resolves.toBeUndefined()
      expect(h.seen).toEqual([])
    } finally {
      await h.cleanup()
    }
  })
})

describe('AgentManager Hermes model discovery from config.yaml (#5219)', () => {
  async function createHermesHarness(
    options: {
      baseEnv?: Env
      initiallyKnown?: boolean
      kept?: { observedAt: number; config: ConfigOption[] }
    } = {},
  ) {
    const root = await tempFolder('kettu-agents-hermes-models-')
    const program = path.join(root, process.platform === 'win32' ? 'hermes.cmd' : 'hermes')
    await writeFile(program, '')
    await chmod(program, 0o755)
    const seen: ConfigOption[][] = []
    let known = options.initiallyKnown ?? false
    let fingerprint: string | null = null
    let launchCount = 0
    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const nodeRuntime = { command: process.execPath, env: {} }
    const env = new EnvironmentService({
      platform,
      nodeRuntime,
      baseEnv: { PATH: '', HOME: root, ...(options.baseEnv ?? {}) },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
    })
    const agents = new AgentManager({
      catalog: [HERMES],
      platform,
      nodeRuntime,
      appVersion: '0.1.0',
      env,
      diagnostics: new Diagnostics(),
      homeDir: root,
      launcher: {
        launch: () => {
          launchCount++
          throw new Error('ACP launch should not be needed to discover Hermes config.yaml models')
        },
      },
      settings: () => makeSettings({ agents: { hermes: { enabled: true } } }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      detect: async () => availableBinaryDetection(program),
      probeCli: async () => ({ version: '0.2.0' }),
      timings: { optionsMs: 5_000 },
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })
    agents.hooks = {
      liveSessions: () => 0,
      agentExited: () => {},
      signedIn: () => {},
      accountChanged: () => {},
      optionsKnown: () => known,
      optionsMeta: () =>
        known ? { observedAt: Date.now(), configFingerprint: fingerprint, ...options.kept } : null,
      optionsFingerprintSeen: (_id, fp) => {
        fingerprint = fp
      },
      optionsSeen: (_id, config) => {
        known = true
        seen.push(config)
      },
      configChanged: () => {},
    }
    return {
      root,
      agents,
      seen,
      launchCount: () => launchCount,
      setKnown: (value: boolean) => {
        known = value
      },
      cleanup: async () => {
        await agents.stopAll()
      },
    }
  }

  it('populates Hermes models from HERMES_HOME config.yaml without launching hermes acp', async () => {
    const customRoot = await tempFolder('kettu-hermes-nonascii-')
    const hermesHome = path.join(customRoot, '编程AI', 'hermes-config')
    await mkdir(hermesHome, { recursive: true })
    await writeFile(
      path.join(hermesHome, 'config.yaml'),
      [
        'model:',
        '  default: SenseNova-V6-Pro',
        '  provider: 商汤',
        'custom_providers:',
        '  - name: 商汤',
        '    api_key: sk-secret-never-expose',
        '    models:',
        '      - id: SenseNova-V6-Pro',
        '        name: SenseNova V6 Pro',
        '      - SenseChat-5',
        '  - name: OpenRouter',
        '    models:',
        '      - anthropic/claude-sonnet-4',
      ].join('\n'),
      'utf8',
    )

    const h = await createHermesHarness({ baseEnv: { HERMES_HOME: hermesHome } })
    try {
      await h.agents.readFirstOptions('hermes')
      expect(h.launchCount()).toBe(0)
      expect(h.seen).toEqual([
        [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            value: 'SenseNova-V6-Pro',
            choices: [
              { value: 'SenseNova-V6-Pro', name: 'SenseNova V6 Pro', group: '商汤' },
              { value: 'SenseChat-5', name: 'SenseChat-5', group: '商汤' },
              {
                value: 'anthropic/claude-sonnet-4',
                name: 'anthropic/claude-sonnet-4',
                group: 'OpenRouter',
              },
            ],
          },
        ],
      ])
      expect(JSON.stringify(h.seen)).not.toContain('sk-secret')

      // Unchanged config.yaml does not overwrite cached options on subsequent calls.
      await h.agents.readFirstOptions('hermes')
      await h.agents.readOptions('hermes')
      expect(h.seen).toHaveLength(1)
      expect(await h.agents.hasStaleConfigOptions('hermes')).toBe(false)

      // Editing config.yaml marks Hermes options stale and refreshes them via readOptions().
      await writeFile(
        path.join(hermesHome, 'config.yaml'),
        [
          'model:',
          '  default: deepseek-r1',
          'custom_providers:',
          '  - name: api.hcnsec.cn',
          '    models:',
          '      - deepseek-r1',
          '      - deepseek-v3',
          '      - deepseek-chat',
        ].join('\n'),
        'utf8',
      )
      expect(await h.agents.hasStaleConfigOptions('hermes')).toBe(true)
      await h.agents.readOptions('hermes')
      expect(h.seen).toHaveLength(2)
      expect(h.seen[1]?.[0]?.value).toBe('deepseek-r1')
      expect(h.seen[1]?.[0]?.choices?.map((c) => c.value)).toEqual([
        'deepseek-r1',
        'deepseek-v3',
        'deepseek-chat',
      ])
      expect(h.launchCount()).toBe(0)
    } finally {
      await h.cleanup()
    }
  })

  it('degrades cleanly without throwing when Hermes config.yaml is missing or malformed', async () => {
    const h = await createHermesHarness()
    try {
      await expect(h.agents.readFirstOptions('hermes')).resolves.toBeUndefined()
      await expect(h.agents.readOptions('hermes')).resolves.toBeUndefined()
      expect(h.seen).toEqual([])
      expect(h.launchCount()).toBe(0)

      await mkdir(path.join(h.root, '.hermes'), { recursive: true })
      await writeFile(path.join(h.root, '.hermes', 'config.yaml'), ':\n  - [bad yaml', 'utf8')
      await expect(h.agents.readFirstOptions('hermes')).resolves.toBeUndefined()
      await expect(h.agents.readOptions('hermes')).resolves.toBeUndefined()
      expect(h.seen).toEqual([])
      expect(h.launchCount()).toBe(0)
    } finally {
      await h.cleanup()
    }
  })

  it('preserves richer ACP-supplied Hermes options when config.yaml has not changed', async () => {
    const h = await createHermesHarness({ initiallyKnown: true })
    try {
      await mkdir(path.join(h.root, '.hermes'), { recursive: true })
      await writeFile(path.join(h.root, '.hermes', 'config.yaml'), 'model: fallback-only\n', 'utf8')
      await h.agents.readFirstOptions('hermes')
      await h.agents.readOptions('hermes')
      // By hand the file is looked at again, and what is kept is of the file as it is.
      expect(await h.agents.refreshOptions('hermes')).toBe('read')
      expect(h.seen).toEqual([])
      expect(h.launchCount()).toBe(0)
    } finally {
      await h.cleanup()
    }
  })

  it('reads a config.yaml newer than options kept without its fingerprint (#9980)', async () => {
    const mode: ConfigOption = {
      id: 'edit_approval_policy',
      name: 'Edits',
      category: 'mode',
      type: 'select',
      value: 'ask',
      choices: [{ value: 'ask', name: 'Ask' }],
    }
    const model: ConfigOption = { ...mode, id: 'model', category: 'model', value: 'gone' }
    const h = await createHermesHarness({
      initiallyKnown: true,
      kept: { observedAt: Date.now() - 86_400_000, config: [mode, model] },
    })
    try {
      await mkdir(path.join(h.root, '.hermes'), { recursive: true })
      await writeFile(path.join(h.root, '.hermes', 'config.yaml'), 'model: brand-new\n', 'utf8')
      expect(await h.agents.hasStaleConfigOptions('hermes')).toBe(true)
      await h.agents.readOptions('hermes')
      expect(h.seen).toHaveLength(1)
      expect(h.seen[0]?.find(({ id }) => id === 'model')?.value).toBe('brand-new')
      expect(h.seen[0]).toContainEqual(mode)
      expect(await h.agents.hasStaleConfigOptions('hermes')).toBe(false)
    } finally {
      await h.cleanup()
    }
  })
})

describe('AgentManager poisoned Antigravity process recycling (#5190)', () => {
  it('recycles a single-process Antigravity runtime immediately when idle or once busy turns end', async () => {
    const root = await tempFolder('kettu-agents-agy-poison-')
    const program = path.join(root, process.platform === 'win32' ? 'agy.cmd' : 'agy')
    await writeFile(program, '')
    await chmod(program, 0o755)
    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const nodeRuntime = { command: process.execPath, env: {} }
    const env = new EnvironmentService({
      platform,
      nodeRuntime,
      baseEnv: { PATH: '', HOME: root },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
    })

    const launches: Array<{ stopped: boolean; onStderr?: (text: string) => void }> = []
    const agents = new AgentManager({
      catalog: [ANTIGRAVITY],
      platform,
      nodeRuntime,
      appVersion: '0.0.0-test',
      env,
      diagnostics: new Diagnostics(),
      launcher: {
        launch: (_def, _spec, _launchEnv, output) => {
          let resolveExit!: (info: ExitInfo) => void
          const exited = new Promise<ExitInfo>((resolve) => {
            resolveExit = resolve
          })
          const record = { stopped: false, onStderr: output?.stderr }
          launches.push(record)
          return {
            pid: 2000 + launches.length,
            startedAt: Date.now(),
            exited,
            get hasExited() {
              return record.stopped
            },
            stop: async () => {
              record.stopped = true
              const info: ExitInfo = { code: 0, signal: null }
              resolveExit(info)
              return info
            },
            kill: async () => {
              record.stopped = true
              resolveExit({ code: 0, signal: 'SIGKILL' })
            },
            transport: {
              kind: 'stdio',
              stdin: new PassThrough(),
              stdout: new PassThrough(),
            },
            child: {} as SpawnedAgent['child'],
          }
        },
      },
      drivers: {
        'acp-providers': {
          kind: 'process',
          connect: () =>
            ({
              initialize: async (): Promise<AgentInit> => ({
                name: 'agy',
                version: '1.5.28',
                authMethods: [],
                raw: {},
                capabilities: {
                  loadSession: true,
                  listSessions: false,
                  resumeSession: true,
                  closeSession: false,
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
              }),
              close: () => {},
            }) as unknown as AgentConnection,
        },
      },
      settings: () => makeSettings({ agents: { antigravity: { enabled: true } } }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      detect: async () => availableBinaryDetection(program),
      probeCli: async () => ({ version: '1.5.28' }),
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    let liveCount = 0
    let busyCount = 0
    agents.hooks = {
      liveSessions: () => liveCount,
      busySessions: () => busyCount,
      agentExited: () => {},
      signedIn: () => {},
      accountChanged: () => {},
      optionsKnown: () => true,
      optionsSeen: () => {},
      configChanged: () => {},
    }

    try {
      await agents.detectAll()
      await agents.ensureReady('antigravity')
      expect(launches).toHaveLength(1)

      // 1. Idle runtime recycles immediately when recycleUnhealthy is invoked.
      await agents.recycleUnhealthy('antigravity', 'empty model table')
      expect(launches[0]!.stopped).toBe(true)

      // 2. Restarted runtime with a busy session defers recycle on poisoned stderr until idle.
      await agents.ensureReady('antigravity')
      expect(launches).toHaveLength(2)
      liveCount = 1
      busyCount = 1
      launches[1]!.onStderr?.('FetchAvailableModels failed: context deadline exceeded\n')
      expect(launches[1]!.stopped).toBe(false)

      liveCount = 0
      busyCount = 0
      agents.sessionsChanged('antigravity')
      await vi.waitFor(() => {
        expect(launches[1]!.stopped).toBe(true)
      })
    } finally {
      await agents.stopAll()
    }
  })
})

describe('AgentManager automatic model-options refresh on plan upgrade (#5362)', () => {
  async function createCodexPlanHarness(options: {
    initialAccount: AgentAccount
    modelsForPlan: (label: string) => ConfigOption[]
    onNewSession?: (planLabel: string) => Promise<void>
  }) {
    const root = await tempFolder('kettu-agents-codex-plan-')
    const program = path.join(root, process.platform === 'win32' ? 'codex.cmd' : 'codex')
    await writeFile(program, '')
    await chmod(program, 0o755)
    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const nodeRuntime = { command: process.execPath, env: {} }
    const env = new EnvironmentService({
      platform,
      nodeRuntime,
      baseEnv: { PATH: '', HOME: root, CODEX_HOME: path.join(root, '.codex') },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
    })

    let currentAccount = options.initialAccount
    let connHooks: ConnectionHooks | null = null
    let hiddenSessionReads = 0
    const seenOptions: ConfigOption[][] = []

    const agents = new AgentManager({
      catalog: [CODEX],
      platform,
      nodeRuntime,
      appVersion: '0.0.0-test',
      env,
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          let resolveExit!: (info: ExitInfo) => void
          const exited = new Promise<ExitInfo>((resolve) => {
            resolveExit = resolve
          })
          let stopped = false
          return {
            pid: 3001,
            startedAt: Date.now(),
            exited,
            get hasExited() {
              return stopped
            },
            stop: async () => {
              stopped = true
              const info: ExitInfo = { code: 0, signal: null }
              resolveExit(info)
              return info
            },
            kill: async () => {
              stopped = true
              resolveExit({ code: 0, signal: 'SIGKILL' })
            },
            transport: {
              kind: 'stdio',
              stdin: new PassThrough(),
              stdout: new PassThrough(),
            },
            child: {} as SpawnedAgent['child'],
          }
        },
      },
      drivers: {
        'codex-app-server': {
          kind: 'process',
          reads: { limits: true },
          connect: (_transport, context) => {
            const { hooks } = context
            connHooks = hooks
            return {
              unpromptedSessions: true,
              initialize: async (): Promise<AgentInit> => ({
                name: 'codex',
                version: '0.177.0',
                authMethods: [],
                raw: {},
                capabilities: {
                  authStatus: true,
                  loadSession: true,
                  listSessions: true,
                  listAllSessions: true,
                  resumeSession: true,
                  closeSession: true,
                  deleteSession: true,
                  forkSession: true,
                  forkAtMessage: false,
                  ownTitles: null,
                  logout: true,
                  steering: true,
                  mcpHttp: true,
                  mcpSse: false,
                  mcpStdio: true,
                  prompt: { image: true, audio: false, embeddedContext: true },
                },
              }),
              readAuthStatus: async () => {
                hooks.account(currentAccount)
              },
              readLimits: async () => {
                hooks.account(currentAccount)
                return [
                  {
                    window: '5h',
                    usedPercent: 10,
                    resetsAt: Date.now() + 3_600_000,
                    observedAt: Date.now(),
                    pool: 'codex',
                  },
                ]
              },
              newSession: async (_cwd: string, sessionOpts?: SessionOptions) => {
                if (sessionOpts?.hidden === 'options') {
                  hiddenSessionReads++
                  const planAtStart = currentAccount.label
                  await options.onNewSession?.(planAtStart)
                  return {
                    sessionId: `hidden-${hiddenSessionReads}`,
                    config: options.modelsForPlan(planAtStart),
                    commands: [],
                    modelLevels: {},
                  }
                }
                return {
                  sessionId: 'session-1',
                  config: options.modelsForPlan(currentAccount.label),
                  commands: [],
                  modelLevels: {},
                }
              },
              removeHidden: async () => {},
              close: () => {},
            } as unknown as AgentConnection
          },
        },
      },
      settings: () => makeSettings({ agents: { codex: { enabled: true } } }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      detect: async () => availableBinaryDetection(program),
      probeCli: async () => ({ version: '0.177.0' }),
      timings: { optionsMs: 5_000, limitsMs: 0 },
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    agents.hooks = {
      liveSessions: () => 0,
      agentExited: () => {},
      signedIn: () => {},
      accountChanged: () => {},
      optionsKnown: () => seenOptions.length > 0,
      optionsSeen: (_id, config) => {
        seenOptions.push(config)
      },
      configChanged: () => {},
    }

    return {
      agents,
      seenOptions,
      hiddenSessionReads: () => hiddenSessionReads,
      setAccountOnServer: (next: AgentAccount) => {
        currentAccount = next
      },
      emitAccount: (next: AgentAccount) => {
        currentAccount = next
        connHooks?.account(next)
      },
      cleanup: async () => {
        await agents.stopAll()
      },
    }
  }

  function modelConfig(values: string[]): ConfigOption[] {
    return [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: values[0]!,
        choices: values.map((value) => ({ value, name: value })),
      },
    ]
  }

  it('refreshes cached Codex model options automatically when ChatGPT plan upgrades from Free to Plus without looping', async () => {
    const h = await createCodexPlanHarness({
      initialAccount: { kind: 'account', label: 'ChatGPT Free', email: 'user@example.com' },
      modelsForPlan: (label) =>
        label === 'ChatGPT Free'
          ? modelConfig(['gpt-5.3-mini'])
          : modelConfig(['gpt-5.3-mini', 'gpt-5.4-pro']),
    })
    try {
      await h.agents.detectAll()
      await h.agents.ensureReady('codex')
      // Initial discovery does not trigger an extra background options refresh.
      expect(h.hiddenSessionReads()).toBe(0)

      await h.agents.readOptions('codex')
      expect(h.hiddenSessionReads()).toBe(1)
      expect(h.seenOptions.at(-1)?.[0]?.choices?.map((c) => c.value)).toEqual(['gpt-5.3-mini'])

      // Upgrade account from Free to Plus and trigger refreshLimits().
      h.setAccountOnServer({ kind: 'account', label: 'ChatGPT Plus', email: 'user@example.com' })
      await h.agents.refreshLimits('codex', { force: true })

      await vi.waitFor(() => {
        expect(h.seenOptions.at(-1)?.[0]?.choices?.map((c) => c.value)).toEqual([
          'gpt-5.3-mini',
          'gpt-5.4-pro',
        ])
      })
      expect(h.hiddenSessionReads()).toBe(2)
      expect(h.agents.status('codex').account?.label).toBe('ChatGPT Plus')

      // Repeated limits refresh with unchanged ChatGPT Plus plan does not trigger redundant reads.
      await h.agents.refreshLimits('codex', { force: true })
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(h.hiddenSessionReads()).toBe(2)
    } finally {
      await h.cleanup()
    }
  })

  it('runs one fresh follow-up options read when a plan upgrade arrives mid-flight during readOptions', async () => {
    let releaseFirstRead: (() => void) | null = null
    const h = await createCodexPlanHarness({
      initialAccount: { kind: 'account', label: 'ChatGPT Free', email: 'user@example.com' },
      modelsForPlan: (label) =>
        label === 'ChatGPT Free'
          ? modelConfig(['gpt-5.3-mini'])
          : modelConfig(['gpt-5.3-mini', 'gpt-5.4-pro']),
      onNewSession: async (planAtStart) => {
        if (planAtStart === 'ChatGPT Free' && releaseFirstRead === null) {
          await new Promise<void>((resolve) => {
            releaseFirstRead = resolve
          })
        }
      },
    })
    try {
      await h.agents.detectAll()
      await h.agents.ensureReady('codex')

      // Start a readOptions() call while still on Free plan.
      const firstRead = h.agents.readOptions('codex')
      await vi.waitFor(() => {
        expect(releaseFirstRead).not.toBeNull()
      })

      // While that Free read is still in flight, the account upgrades to Plus.
      h.emitAccount({ kind: 'account', label: 'ChatGPT Plus', email: 'user@example.com' })
      releaseFirstRead!()
      await firstRead

      // Coalesced follow-up read completes automatically with the Plus model list.
      await vi.waitFor(() => {
        expect(h.seenOptions.at(-1)?.[0]?.choices?.map((c) => c.value)).toEqual([
          'gpt-5.3-mini',
          'gpt-5.4-pro',
        ])
      })
      expect(h.hiddenSessionReads()).toBe(2)
    } finally {
      await h.cleanup()
    }
  })

  it('clears cached Codex limits when switching ChatGPT plans/workspaces so stale monthly caps do not carry over', async () => {
    const h = await createCodexPlanHarness({
      initialAccount: {
        kind: 'account',
        label: 'ChatGPT Enterprise',
        email: 'member@corp.example',
      },
      modelsForPlan: () => modelConfig(['gpt-5.3-mini']),
    })
    try {
      await h.agents.detectAll()
      await h.agents.ensureReady('codex')
      h.agents.setLimit('codex', {
        window: 'monthly',
        label: 'Monthly',
        usedPercent: 100,
        resetsAt: 1_798_761_600_000,
        state: 'reached',
        observedAt: 1_770_000_000_000,
      })
      expect(h.agents.limitsOf('codex').map((l) => l.window)).toEqual(['monthly'])

      h.emitAccount({
        kind: 'account',
        label: 'ChatGPT Business Premium',
        email: 'member@corp.example',
      })
      expect(h.agents.limitsOf('codex')).toEqual([])
    } finally {
      await h.cleanup()
    }
  })
})

describe('AgentManager.cachedUsageLimits', () => {
  it('reads restored cached limits across default and multi-account slots with zero probes or network calls', async () => {
    const detect = vi.fn(async (): Promise<Detection> => ({
      state: 'not-installed',
      detail: 'missing',
      reason: { kind: 'not-installed' },
    }))
    const workFolder = await tempFolder('kettu-codex-work-')
    const settings = makeSettings({
      addedAgents: [
        {
          id: 'codex~work',
          name: 'Codex Work',
          configDir: workFolder,
          created: true,
        },
      ],
    })
    const { agents } = await createManager({
      catalog: [CODEX, CLAUDE_CODE],
      settings: () => settings,
      detect,
    })

    agents.restore({
      version: 1,
      agents: {
        codex: {
          account: { kind: 'account', label: 'ChatGPT Plus', email: 'personal@example.com' },
          limits: [
            {
              window: 'five_hour',
              label: '5-hour',
              usedPercent: 35,
              resetsAt: 1_770_003_600_000,
              state: 'ok',
              observedAt: 1_770_000_000_000,
            },
          ],
        },
        'codex~work': {
          account: { kind: 'account', label: 'ChatGPT Pro', email: 'work@corp.example' },
          limits: [
            {
              window: 'five_hour',
              label: '5-hour',
              usedPercent: null,
              resetsAt: null,
              state: 'ok',
              observedAt: 1_770_000_100_000,
            },
          ],
        },
      },
    })

    const all = agents.cachedUsageLimits()
    expect(detect).not.toHaveBeenCalled()
    expect(all.map((entry) => entry.agentId)).toEqual(['codex', 'codex~work'])
    expect(all[0]).toMatchObject({
      agentId: 'codex',
      harnessId: 'codex',
      agentName: 'Codex',
      accountIdentity: 'personal@example.com',
      limits: [expect.objectContaining({ window: 'five_hour', usedPercent: 35 })],
    })
    expect(all[1]).toMatchObject({
      agentId: 'codex~work',
      harnessId: 'codex',
      agentName: 'Codex Work',
      accountIdentity: 'work@corp.example',
      limits: [expect.objectContaining({ window: 'five_hour', usedPercent: null, resetsAt: null })],
    })

    // Filtering by agentId returns only the requested slot; unknown/unregistered returns empty.
    expect(agents.cachedUsageLimits('codex~work').map((entry) => entry.agentId)).toEqual([
      'codex~work',
    ])
    expect(agents.cachedUsageLimits('claude-code')).toEqual([])

    // Returned snapshots are defensive clones that cannot mutate internal cached limits.
    all[0]!.limits[0]!.usedPercent = 99
    expect(agents.cachedUsageLimits('codex')[0]?.limits[0]?.usedPercent).toBe(35)
  })

  it('prunes stale reached Codex monthly spend-control limits on restore and live setLimit', async () => {
    const detect = vi.fn(async (): Promise<Detection> => ({
      state: 'not-installed',
      detail: 'missing',
      reason: { kind: 'not-installed' },
    }))
    const enterpriseFolder = await tempFolder('kettu-codex-ent-')
    const settings = makeSettings({
      addedAgents: [
        {
          id: 'codex~ent',
          name: 'Codex Enterprise',
          configDir: enterpriseFolder,
          created: true,
        },
      ],
    })
    const { agents } = await createManager({
      catalog: [CODEX],
      settings: () => settings,
      detect,
    })

    // 1. restore(): stale reached monthly alongside active 7d (1% used) is pruned on Codex,
    // whereas pure-Enterprise monthly (no 5h/7d window) is preserved.
    agents.restore({
      version: 1,
      agents: {
        codex: {
          account: {
            kind: 'account',
            label: 'ChatGPT Business Premium',
            email: 'member@biz.example',
          },
          limits: [
            {
              window: 'seven_day',
              label: 'Weekly',
              usedPercent: 1,
              resetsAt: 1_770_600_000_000,
              state: 'ok',
              observedAt: 1_770_000_000_000,
            },
            {
              window: 'monthly',
              label: 'Monthly',
              usedPercent: 100,
              resetsAt: 1_798_761_600_000,
              state: 'reached',
              observedAt: 1_770_000_000_000,
            },
          ],
        },
        'codex~ent': {
          account: {
            kind: 'account',
            label: 'ChatGPT Enterprise',
            email: 'member@ent.example',
          },
          limits: [
            {
              window: 'monthly',
              label: 'Monthly',
              usedPercent: 100,
              resetsAt: 1_798_761_600_000,
              state: 'reached',
              observedAt: 1_770_000_000_000,
            },
          ],
        },
      },
    })

    expect(agents.limitsOf('codex').map((l) => l.window)).toEqual(['seven_day'])
    expect(agents.limitsOf('codex~ent').map((l) => l.window)).toEqual(['monthly'])

    // 2. setLimit(): a fresher live 7d update clears an older stale reached monthly limit.
    agents.setLimit('codex~ent', {
      window: 'seven_day',
      label: 'Weekly',
      usedPercent: 1,
      resetsAt: 1_770_600_000_000,
      state: 'ok',
      observedAt: 1_770_000_060_000,
    })
    expect(agents.limitsOf('codex~ent').map((l) => l.window)).toEqual(['seven_day'])
  })

  it('refreshes stale cached options for a non-running generic agent like Devin on age or binary update (#5582)', async () => {
    const dir = await tempFolder('kettu-devin-stale-options-')
    const binaryFile = path.join(dir, 'devin')
    await writeFile(binaryFile, '#!/bin/sh\necho 3000.17.16\n', 'utf8')
    await chmod(binaryFile, 0o755)

    let currentVersion = '3000.17.16'
    let now = Date.now()
    let diskSaves = 0
    let launches = 0
    let unprompted = true
    let serverChoices = [
      { value: 'gpt-6-2-astra-medium', name: 'GPT-6.2 Astra' },
      { value: 'gpt-6-3-astra-medium', name: 'GPT-6.3 Astra' },
    ]

    const savedFiles: AgentOptionsFile[] = []
    const optionsFile = {
      file: path.join(dir, 'agent-options.json'),
      load: async () => ({
        version: 1 as const,
        agents: {
          devin: {
            agentId: 'devin' as const,
            config: [
              {
                id: 'model',
                name: 'Model',
                category: 'model' as const,
                type: 'select' as const,
                value: 'gpt-6-2-astra-medium',
                choices: [{ value: 'gpt-6-2-astra-medium', name: 'GPT-6.2 Astra' }],
              },
            ],
            levels: {},
            remembered: {},
            // Two days stale at test start (matching a cached entry from before a model rollout).
            observedAt: now - 48 * 60 * 60_000,
          },
        },
      }),
      save: (data: AgentOptionsFile) => {
        diskSaves++
        savedFiles.push(structuredClone(data))
      },
      flush: async () => {},
    } as unknown as JsonFile<AgentOptionsFile>

    const optionsStore = new AgentOptionsStore({
      file: optionsFile,
      changed: () => {},
      now: () => now,
    })
    await optionsStore.load()

    const settings = makeSettings({
      agents: { devin: { enabled: true } },
    })

    const env = new EnvironmentService({
      platform: process.platform === 'win32' ? 'win32' : process.platform,
      nodeRuntime: { command: process.execPath, env: {} },
      baseEnv: { PATH: '', HOME: dir },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
    })

    const agents = new AgentManager({
      catalog: [DEVIN],
      platform: process.platform === 'win32' ? 'win32' : process.platform,
      nodeRuntime: { command: process.execPath, env: {} },
      appVersion: '0.1.71',
      env,
      diagnostics: new Diagnostics(),
      detect: async () => ({
        state: 'available',
        spec: {
          command: binaryFile,
          args: ['acp'],
          env: {},
          shell: false,
          display: { command: binaryFile, args: ['acp'], env: {} },
        },
        adapter: null,
        cli: { path: binaryFile, version: currentVersion, variable: null, problem: null },
      }),
      launcher: {
        launch: (): SpawnedAgent => {
          launches++
          let resolveExited!: (info: ExitInfo) => void
          let exitedFlag = false
          const exited = new Promise<ExitInfo>((resolve) => {
            resolveExited = resolve
          })
          const finish = (): void => {
            if (exitedFlag) return
            exitedFlag = true
            resolveExited({ code: 0, signal: null })
          }
          return {
            transport: {
              kind: 'stdio',
              stdin: new PassThrough(),
              stdout: new PassThrough(),
            },
            child: {} as SpawnedAgent['child'],
            pid: 9000 + launches,
            startedAt: now,
            exited,
            get hasExited() {
              return exitedFlag
            },
            stop: async () => {
              finish()
              return exited
            },
            kill: async () => finish(),
          }
        },
      },
      drivers: {
        acp: {
          kind: 'process',
          connect: () =>
            ({
              unpromptedSessions: unprompted,
              hiddenSessions: unprompted,
              initialize: async () => ({
                name: 'Devin',
                version: currentVersion,
                capabilities: {
                  loadSession: true,
                  listSessions: true,
                  resumeSession: false,
                  closeSession: true,
                  deleteSession: false,
                  forkSession: false,
                  forkAtMessage: false,
                  ownTitles: null,
                  logout: false,
                  steering: false,
                  mcpHttp: true,
                  mcpSse: false,
                  mcpStdio: true,
                  prompt: { image: true, audio: false, embeddedContext: true },
                },
                authMethods: [],
                raw: {},
              }),
              authenticate: async () => {},
              newSession: async () => ({
                sessionId: `devin-opt-${launches}`,
                config: [
                  {
                    id: 'model',
                    name: 'Model',
                    category: 'model',
                    type: 'select',
                    value: serverChoices[serverChoices.length - 1]!.value,
                    choices: [...serverChoices],
                  },
                ],
              }),
              loadSession: async () => ({ config: [] }),
              listSessions: async () => ({ sessions: [], nextCursor: null }),
              prompt: async () => ({ stopReason: 'end_turn', tokens: null, models: [] }),
              cancel: async () => {},
              setConfigOption: async () => [],
              closeSession: async () => {},
              removeHidden: async () => {},
              register: () => () => {},
              close: () => {},
              isClosed: false,
            }) as unknown as AgentConnection,
        },
      },
      settings: () => settings,
      reportsDir: path.join(dir, 'reports'),
      adaptersDir: dir,
      probeCli: async () => ({ version: currentVersion }),
      timings: { idleMs: 60_000, optionsStaleMs: 6 * 60 * 60_000 },
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    agents.hooks = {
      liveSessions: () => 0,
      activeSessions: () => 0,
      busySessions: () => 0,
      agentExited: () => {},
      signedIn: () => {},
      accountChanged: () => {},
      optionsKnown: (id) => optionsStore.known(id),
      optionsMeta: (id) => {
        const entry = optionsStore.get(id)
        if (!entry) return null
        return {
          observedAt: entry.observedAt,
          configFingerprint: optionsStore.configFingerprint(id),
        }
      },
      optionsFingerprintSeen: (id, fp) => {
        optionsStore.setConfigFingerprint(id, fp)
      },
      optionsSeen: (id, config) => {
        optionsStore.started(id, config)
      },
      configChanged: () => {},
    }

    try {
      await agents.detectAll()
      expect(agents.runtime('devin')).toBeNull()

      // 1. Stale 48h-old cache is flagged even while Devin is not running.
      expect(await agents.hasStaleConfigOptions('devin')).toBe(true)

      // 2. readOptions() starts Devin on demand and refreshes GPT-6.3 Astra into agent-options.json.
      await agents.readOptions('devin')
      expect(launches).toBe(1)
      expect(optionsStore.get('devin')?.config[0]?.choices?.map((c) => c.value)).toContain(
        'gpt-6-3-astra-medium',
      )
      expect(optionsStore.configFingerprint('devin')).toContain('3000.17.16')
      expect(await agents.hasStaleConfigOptions('devin')).toBe(false)

      // Stop Devin to simulate returning to non-running state.
      await agents.stop('devin')
      expect(agents.runtime('devin')).toBeNull()

      // 3. While fresh and binary unchanged, readOptions() does not respawn Devin.
      await agents.readOptions('devin')
      expect(launches).toBe(1)

      // 4. Upgrading the Devin binary immediately invalidates the cache and refreshes on demand.
      currentVersion = '3000.17.17'
      serverChoices = [
        ...serverChoices,
        { value: 'gpt-6-3-astra-fusion', name: 'GPT-6.3 Astra Fusion' },
      ]
      await writeFile(binaryFile, '#!/bin/sh\necho 3000.17.17\n# updated binary\n', 'utf8')
      await agents.check('devin')
      expect(await agents.hasStaleConfigOptions('devin')).toBe(true)
      await agents.readFirstOptions('devin')
      expect(launches).toBe(2)
      expect(optionsStore.get('devin')?.config[0]?.choices?.map((c) => c.value)).toContain(
        'gpt-6-3-astra-fusion',
      )
      expect(await agents.hasStaleConfigOptions('devin')).toBe(false)

      // 5. Even when models stay identical after an age refresh, AgentOptionsStore persists observedAt.
      const savesBefore = diskSaves
      now += 2 * 60 * 60_000
      optionsStore.started('devin', optionsStore.get('devin')!.config)
      expect(diskSaves).toBe(savesBefore + 1)
      expect(savedFiles.at(-1)?.agents.devin?.observedAt).toBe(now)

      // 6. An agent whose connection reports unpromptedSessions=false is not repeatedly spawned.
      await agents.stop('devin')
      unprompted = false
      currentVersion = '3000.17.18'
      await agents.check('devin')
      expect(await agents.hasStaleConfigOptions('devin')).toBe(true)
      await agents.readOptions('devin')
      expect(launches).toBe(3)
      expect(await agents.hasStaleConfigOptions('devin')).toBe(false)
      await agents.stop('devin')
      await agents.readOptions('devin')
      expect(launches).toBe(3)
    } finally {
      await agents.stopAll()
    }
  })

  it('refreshes ZCode options when legacy mode-only cache gains defaultModelSelection without tight-loop probing (#5832)', async () => {
    const dir = await tempFolder('kettu-zcode-missing-model-')
    const binaryFile = path.join(dir, 'zcode')
    await writeFile(binaryFile, '#!/bin/sh\necho 1.0.0\n', 'utf8')
    await chmod(binaryFile, 0o755)

    const providerConfigFile = path.join(dir, '.zcode', 'v2', 'provider_config.json')
    await mkdir(path.dirname(providerConfigFile), { recursive: true })
    await writeFile(
      providerConfigFile,
      JSON.stringify({
        schemaVersion: 1,
        config: {
          providerConfigRules: {
            providerRules: [
              {
                providerId: 'magpie',
                providerName: 'Magpie',
                config: {
                  access: { type: 'api-key', apiKey: 'sk-zcode-test' },
                  personalModelIds: ['group/glm-5.4'],
                },
              },
            ],
          },
        },
      }),
      'utf8',
    )

    const now = Date.now()
    const optionsFile = {
      file: path.join(dir, 'agent-options.json'),
      load: async (): Promise<AgentOptionsFile> => ({
        version: 1,
        agents: {
          zcode: {
            agentId: 'zcode',
            config: [
              {
                id: 'mode',
                name: 'Mode',
                category: 'mode',
                type: 'select',
                value: 'build',
                choices: [{ value: 'build', name: 'Build' }],
              },
            ],
            levels: {},
            remembered: {},
            observedAt: now,
          },
        },
      }),
      save: () => {},
      flush: async () => {},
    } as unknown as JsonFile<AgentOptionsFile>

    const changedEvents: AgentId[] = []
    const optionsStore = new AgentOptionsStore({
      file: optionsFile,
      changed: (opts) => changedEvents.push(opts.agentId),
      now: () => now,
    })
    await optionsStore.load()

    let launches = 0
    const env = new EnvironmentService({
      platform: process.platform === 'win32' ? 'win32' : process.platform,
      nodeRuntime: { command: process.execPath, env: {} },
      baseEnv: { PATH: '', HOME: dir },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
    })

    const agents = new AgentManager({
      catalog: [ZCODE],
      platform: process.platform === 'win32' ? 'win32' : process.platform,
      nodeRuntime: { command: process.execPath, env: {} },
      appVersion: '0.1.71',
      env,
      diagnostics: new Diagnostics(),
      homeDir: dir,
      detect: async () => ({
        state: 'available',
        spec: {
          command: binaryFile,
          args: [],
          env: {},
          shell: false,
          display: { command: binaryFile, args: [], env: {} },
        },
        adapter: null,
        cli: { path: binaryFile, version: '1.0.0', variable: null, problem: null },
      }),
      launcher: {
        launch: () => {
          launches++
          throw new Error('ZCode process should not launch to refresh provider_config.json models')
        },
      },
      settings: () => makeSettings({ agents: { zcode: { enabled: true } } }),
      reportsDir: path.join(dir, 'reports'),
      adaptersDir: dir,
      probeCli: async () => ({ version: '1.0.0' }),
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    let optionsSeenCalls = 0
    agents.hooks = {
      liveSessions: () => 0,
      activeSessions: () => 0,
      busySessions: () => 0,
      agentExited: () => {},
      signedIn: () => {},
      accountChanged: () => {},
      optionsKnown: (id) => optionsStore.known(id),
      optionsMeta: (id) => {
        const entry = optionsStore.get(id)
        if (!entry) return null
        return {
          observedAt: entry.observedAt,
          configFingerprint: optionsStore.configFingerprint(id),
          hasModelOption: hasModelOption(entry.config),
        }
      },
      optionsFingerprintSeen: (id, fp) => {
        optionsStore.setConfigFingerprint(id, fp)
      },
      optionsSeen: (id, config) => {
        optionsSeenCalls++
        optionsStore.started(id, config)
      },
      configChanged: () => {},
    }

    try {
      await agents.detectAll()
      expect(agents.status('zcode').signIn).toBe('signed-in')

      // 1. Legacy mode-only cache with no zcode fingerprint probes once even when defaultModelSelection is absent.
      expect(await agents.hasStaleConfigOptions('zcode')).toBe(true)
      await agents.readFirstOptions('zcode')
      expect(optionsSeenCalls).toBe(1)
      expect(launches).toBe(0)
      expect(hasModelOption(optionsStore.get('zcode')!.config)).toBe(false)
      expect(optionsStore.configFingerprint('zcode')).toMatch(/^zcode:/)

      // 2. While provider_config.json stays unchanged without defaultModelSelection, it does not re-probe in a loop.
      expect(await agents.hasStaleConfigOptions('zcode')).toBe(false)
      await agents.readFirstOptions('zcode')
      await agents.readOptions('zcode')
      expect(optionsSeenCalls).toBe(1)

      // 3. Adding defaultModelSelection immediately invalidates the fingerprint and discovers the default model.
      await writeFile(
        providerConfigFile,
        JSON.stringify({
          schemaVersion: 1,
          config: {
            defaultModelSelection: { providerId: 'magpie', modelId: 'group/glm-5.4' },
            providerConfigRules: {
              providerRules: [
                {
                  providerId: 'magpie',
                  providerName: 'Magpie',
                  config: {
                    access: { type: 'api-key', apiKey: 'sk-zcode-test' },
                    personalModelIds: ['group/glm-5.4'],
                  },
                },
              ],
            },
          },
        }),
        'utf8',
      )

      expect(await agents.hasStaleConfigOptions('zcode')).toBe(true)
      await agents.readFirstOptions('zcode')
      expect(optionsSeenCalls).toBe(2)
      expect(launches).toBe(0)
      const modelOption = optionsStore
        .get('zcode')
        ?.config.find((option) => option.category === 'model')
      expect(modelOption?.value).toBe('group/glm-5.4')
      expect(modelOption?.choices).toEqual([{ value: 'group/glm-5.4', name: 'group/glm-5.4' }])
      expect(changedEvents).toContain('zcode')

      // 4. Once discovered and unchanged, subsequent checks stay clean.
      expect(await agents.hasStaleConfigOptions('zcode')).toBe(false)
      await agents.readFirstOptions('zcode')
      expect(optionsSeenCalls).toBe(2)
    } finally {
      await agents.stopAll()
    }
  })

  it('refreshes model-less generic cached options once and throttles retries when the agent genuinely offers no models', async () => {
    const dir = await tempFolder('kettu-generic-missing-model-')
    const binaryFile = path.join(dir, 'devin')
    await writeFile(binaryFile, '#!/bin/sh\necho 1.0.0\n', 'utf8')
    await chmod(binaryFile, 0o755)

    const now = Date.now()
    const optionsFile = {
      file: path.join(dir, 'agent-options.json'),
      load: async (): Promise<AgentOptionsFile> => ({
        version: 1,
        agents: {
          devin: {
            agentId: 'devin',
            config: [
              {
                id: 'mode',
                name: 'Mode',
                category: 'mode',
                type: 'select',
                value: 'build',
                choices: [{ value: 'build', name: 'Build' }],
              },
            ],
            levels: {},
            remembered: {},
            observedAt: now,
          },
        },
      }),
      save: () => {},
      flush: async () => {},
    } as unknown as JsonFile<AgentOptionsFile>

    const optionsStore = new AgentOptionsStore({
      file: optionsFile,
      changed: () => {},
      now: () => now,
    })
    await optionsStore.load()

    let launches = 0
    let probeConfig: ConfigOption[] = [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        value: 'build',
        choices: [{ value: 'build', name: 'Build' }],
      },
    ]

    const env = new EnvironmentService({
      platform: process.platform === 'win32' ? 'win32' : process.platform,
      nodeRuntime: { command: process.execPath, env: {} },
      baseEnv: { PATH: '', HOME: dir },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
    })

    const agents = new AgentManager({
      catalog: [DEVIN],
      platform: process.platform === 'win32' ? 'win32' : process.platform,
      nodeRuntime: { command: process.execPath, env: {} },
      appVersion: '0.1.71',
      env,
      diagnostics: new Diagnostics(),
      detect: async () => ({
        state: 'available',
        spec: {
          command: binaryFile,
          args: ['acp'],
          env: {},
          shell: false,
          display: { command: binaryFile, args: ['acp'], env: {} },
        },
        adapter: null,
        cli: { path: binaryFile, version: '1.0.0', variable: null, problem: null },
      }),
      launcher: {
        launch: (): SpawnedAgent => {
          launches++
          let resolveExited!: (info: ExitInfo) => void
          let exitedFlag = false
          const exited = new Promise<ExitInfo>((resolve) => {
            resolveExited = resolve
          })
          const finish = (): void => {
            if (exitedFlag) return
            exitedFlag = true
            resolveExited({ code: 0, signal: null })
          }
          return {
            transport: {
              kind: 'stdio',
              stdin: new PassThrough(),
              stdout: new PassThrough(),
            },
            child: {} as SpawnedAgent['child'],
            pid: 9200 + launches,
            startedAt: now,
            exited,
            get hasExited() {
              return exitedFlag
            },
            stop: async () => {
              finish()
              return exited
            },
            kill: async () => finish(),
          }
        },
      },
      drivers: {
        acp: {
          kind: 'process',
          connect: () =>
            ({
              unpromptedSessions: true,
              hiddenSessions: true,
              initialize: async () => ({
                name: 'Devin',
                version: '1.0.0',
                capabilities: {
                  loadSession: true,
                  listSessions: true,
                  resumeSession: false,
                  closeSession: true,
                  deleteSession: false,
                  forkSession: false,
                  forkAtMessage: false,
                  ownTitles: null,
                  logout: false,
                  steering: false,
                  mcpHttp: true,
                  mcpSse: false,
                  mcpStdio: true,
                  prompt: { image: true, audio: false, embeddedContext: true },
                },
                authMethods: [],
                raw: {},
              }),
              authenticate: async () => {},
              newSession: async () => ({
                sessionId: `devin-model-less-${launches}`,
                config: [...probeConfig],
              }),
              loadSession: async () => ({ config: [] }),
              listSessions: async () => ({ sessions: [], nextCursor: null }),
              prompt: async () => ({ stopReason: 'end_turn', tokens: null, models: [] }),
              cancel: async () => {},
              setConfigOption: async () => [],
              closeSession: async () => {},
              removeHidden: async () => {},
              register: () => () => {},
              close: () => {},
              isClosed: false,
            }) as unknown as AgentConnection,
        },
      },
      settings: () => makeSettings({ agents: { devin: { enabled: true } } }),
      reportsDir: path.join(dir, 'reports'),
      adaptersDir: dir,
      probeCli: async () => ({ version: '1.0.0' }),
      timings: { idleMs: 60_000, optionsStaleMs: 6 * 60 * 60_000, optionsStaleRetryMs: 60_000 },
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    agents.hooks = {
      liveSessions: () => 0,
      activeSessions: () => 0,
      busySessions: () => 0,
      agentExited: () => {},
      signedIn: () => {},
      accountChanged: () => {},
      optionsKnown: (id) => optionsStore.known(id),
      optionsMeta: (id) => {
        const entry = optionsStore.get(id)
        if (!entry) return null
        return {
          observedAt: entry.observedAt,
          configFingerprint: optionsStore.configFingerprint(id),
          hasModelOption: hasModelOption(entry.config),
        }
      },
      optionsFingerprintSeen: (id, fp) => {
        optionsStore.setConfigFingerprint(id, fp)
      },
      optionsSeen: (id, config) => {
        optionsStore.started(id, config)
      },
      configChanged: () => {},
    }

    try {
      await agents.detectAll()
      // 1. Fresh cache lacking a model option is flagged stale once.
      expect(await agents.hasStaleConfigOptions('devin')).toBe(true)
      await agents.readOptions('devin')
      expect(launches).toBe(1)

      // 2. Because the probe still returned no model option, immediate retries are throttled.
      await agents.stop('devin')
      expect(await agents.hasStaleConfigOptions('devin')).toBe(false)
      await agents.readOptions('devin')
      expect(launches).toBe(1)

      // 3. Resumed-session opened() also appends newly discovered model options onto a mode-only cache.
      probeConfig = [
        ...probeConfig,
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: 'devin-v2',
          choices: [{ value: 'devin-v2', name: 'Devin v2' }],
        },
      ]
      optionsStore.opened('devin', probeConfig)
      expect(hasModelOption(optionsStore.get('devin')!.config)).toBe(true)
      expect(optionsStore.get('devin')?.config.find((o) => o.category === 'model')?.value).toBe(
        'devin-v2',
      )
    } finally {
      await agents.stopAll()
    }
  })
})

describe('Withdrawn Agoragentic retirement (#6055)', () => {
  it('removes agoragentic-mcp from buildCatalog and bundled harness versions while ignoring legacy persisted cache', async () => {
    const catalog = buildCatalog(null)
    expect(catalog.some((def) => def.id === 'agoragentic')).toBe(false)
    expect(
      catalog.some(
        (def) => def.launch.kind === 'package' && def.launch.package === 'agoragentic-mcp',
      ),
    ).toBe(false)
    expect(BUNDLED.registry.has('agoragentic-acp')).toBe(false)

    const { agents } = await createManager({
      catalog: [OPENCODE],
      settings: () => makeSettings({ agents: { opencode: { enabled: true } } }),
      detect: async () => availableBinaryDetection('/usr/local/bin/opencode'),
    })
    try {
      expect(() =>
        agents.restore({
          version: 1,
          agents: {
            agoragentic: {
              account: null,
              limits: [],
            },
          },
        }),
      ).not.toThrow()
      expect(() =>
        agents.restoreUpdates({
          version: 1,
          agents: {
            agoragentic: {
              latest: null,
              checkedAt: null,
              attemptedAt: null,
            },
          },
        }),
      ).not.toThrow()
    } finally {
      await agents.stopAll()
    }
  })
})

describe('Harn retirement from active catalog (#7461)', () => {
  it('removes harn from buildCatalog and bundled harness versions while ignoring persisted config and cache', async () => {
    const catalog = buildCatalog(null)
    expect(catalog.some((def) => def.id === 'harn')).toBe(false)
    expect(
      catalog.some((def) => def.launch.kind === 'binary' && def.launch.command === 'harn'),
    ).toBe(false)
    expect(BUNDLED.registry.has('harn')).toBe(false)

    const { agents } = await createManager({
      catalog: [OPENCODE],
      settings: () =>
        makeSettings({
          agents: {
            opencode: { enabled: true },
            harn: { enabled: true, binaryPath: '/usr/local/bin/harn' },
          },
        }),
      detect: async () => availableBinaryDetection('/usr/local/bin/opencode'),
    })
    try {
      expect(agents.has('harn')).toBe(false)
      expect((await agents.list()).some((status) => status.id === 'harn')).toBe(false)
      await expect(agents.check('harn')).rejects.toThrow()
      await expect(agents.install('harn')).rejects.toThrow()
      expect(() =>
        agents.restore({
          version: 1,
          agents: {
            harn: {
              account: null,
              limits: [],
            },
          },
        }),
      ).not.toThrow()
      expect(() =>
        agents.restoreUpdates({
          version: 1,
          agents: {
            harn: {
              latest: null,
              checkedAt: null,
              attemptedAt: null,
            },
          },
        }),
      ).not.toThrow()
    } finally {
      await agents.stopAll()
    }
  })
})

function openCodeRun(stdout = '', code: number | null = 0, stderr = '') {
  const output = new TextRing(4096)
  output.push(stderr)
  return { code, signal: null, timedOut: false, aborted: false, output, stdout }
}

describe('OpenCode account requests', () => {
  it.each(['refresh', 'activate', 'refresh during quit'])(
    'waits for the binary version before a cold %s',
    async (action) => {
      let finish!: (answer: CliVersion) => void
      const version = new Promise<CliVersion>((resolve) => (finish = resolve))
      const runProgram = vi.fn()
      const { agents } = await createManager({
        catalog: [OPENCODE],
        settings: () => makeSettings({ agents: { opencode: { enabled: true } } }),
        detect: async () => availableBinaryDetection('opencode'),
        probeCli: () => version,
        runProgram,
      })
      const server = new FakeServer()
      server.on('GET', /^\/api\/integration$/, () => ({
        data: [{ id: 'anthropic', connections: [{ type: 'credential', id: 'cred_a' }] }],
      }))
      server.on('POST', /^\/api\/credential\/cred_a\/activate$/, () => ({}))
      const start = vi.spyOn(openCodeServer, 'startAccountServer').mockResolvedValue({
        api: server.api,
        version: '2.6.7',
        exited: new Promise(() => {}),
        stop: vi.fn(),
      })
      try {
        await agents.detectAll()
        const pending =
          action !== 'activate'
            ? agents.refreshLimits('opencode')
            : agents.providerAction({
                agentId: 'opencode',
                providerId: 'anthropic',
                action: 'activate',
                credentialId: 'cred_a',
              })
        const result = pending.catch((error: unknown) => error)
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect(start).not.toHaveBeenCalled()
        expect(runProgram).not.toHaveBeenCalled()
        if (action === 'refresh during quit') {
          await agents.stopAll()
          finish({ version: '2.6.7' })
          await result
          expect(start).not.toHaveBeenCalled()
          expect(runProgram).not.toHaveBeenCalled()
          return
        }
        finish({ version: '2.6.7' })
        expect(await result).toBeUndefined()
        expect(agents.status('opencode').providers).toMatchObject([{ id: 'anthropic' }])
        expect(server.sent.filter(({ method }) => method === 'POST')).toHaveLength(
          action === 'activate' ? 1 : 0,
        )
        expect(runProgram).not.toHaveBeenCalled()
      } finally {
        finish({ version: '2.6.7' })
        start.mockRestore()
        await agents.stopAll()
      }
    },
  )

  async function startingAccountServer(hung = false) {
    const runProgram = vi.fn()
    const { agents } = await createManager({
      catalog: [OPENCODE],
      settings: () => makeSettings({ agents: { opencode: { enabled: true } } }),
      detect: async () => availableBinaryDetection('opencode'),
      probeCli: async () => ({ version: '2.6.7' }),
      runProgram,
    })
    const slot = agents['slot']('opencode')
    await agents.detectAll()
    await slot.h.binaryVersionAsked
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
    })
    let ended = false
    let finish!: (info: ExitInfo) => void
    const exited = new Promise<ExitInfo>((resolve) => (finish = resolve))
    const exit = (): void => {
      if (ended) return
      ended = true
      child.emit('exit', 0)
      child.emit('close', 0)
      finish({ code: 0, signal: null })
    }
    const stop = vi.fn(() => {
      if (!hung) exit()
      return exited
    })
    const kill = vi.fn(async () => exit())
    const launched: SpawnedAgent = {
      child: child as unknown as ChildProcess,
      pid: 123,
      startedAt: 456,
      get hasExited() {
        return ended
      },
      exited,
      stop,
      kill,
      transport: { kind: 'stdio', stdin: child.stdin, stdout: child.stdout },
    }
    const spawn = vi.spyOn(agentProcess, 'spawnAgent').mockReturnValue(launched)
    return { agents, slot, spawn, launched, stop, kill, exit, exited, runProgram }
  }

  it.each([false, true])('owns a starting account server through quit (hung: %s)', async (hung) => {
    const { agents, slot, spawn, stop, kill, exit, runProgram } = await startingAccountServer(hung)
    agents['timings'].quitStopMs = 50
    try {
      const client = agents['openCodeClient'](slot)
      const reading = client.providers().catch((error: unknown) => error)
      spawn.mock.calls[0]![1].onStderr('account diagnostics')
      expect(agents['deps'].diagnostics.stderrText(slot.id).toString()).toContain(
        'account diagnostics',
      )
      expect(slot.runStderr.toString()).not.toContain('account diagnostics')
      expect(agents.processes()).toEqual([{ agentId: slot.id, pid: 123, startedAt: 456 }])
      await agents.stopAll()
      expect(stop).toHaveBeenCalledWith({ quitting: true })
      expect(kill).toHaveBeenCalledTimes(hung ? 1 : 0)
      expect(await reading).toBeInstanceOf(Error)
      expect(agents.processes()).toEqual([])
      await expect(client.providers()).rejects.toThrow()
      expect(spawn).toHaveBeenCalledOnce()
      expect(runProgram).not.toHaveBeenCalled()
    } finally {
      exit()
      spawn.mockRestore()
      await agents.stopAll()
    }
  })

  it('scopes account shutdown to the removed agent until release', async () => {
    const { agents, slot, spawn, stop, exit, runProgram } = await startingAccountServer()
    const reading = agents['openCodeClient'](slot)
      .providers()
      .catch((error: unknown) => error)
    try {
      slot.h.binaryVersion = '2.0.32'
      const sibling = new Slot('opencode~other', slot.h, null)
      const other = agents['openCodeClient'](sibling)
      runProgram.mockResolvedValue(openCodeRun('{"data":[{"id":"anthropic"}]}'))
      await agents.prepareRemove(slot.id)
      expect(stop).toHaveBeenCalledWith({ quitting: false })
      expect(await reading).toBeInstanceOf(Error)
      expect(agents.processes()).toEqual([])
      await expect(agents['openCodeClient'](slot).providers()).rejects.toThrow()
      expect(spawn).toHaveBeenCalledOnce()
      expect(runProgram).not.toHaveBeenCalled()
      await expect(other.providers()).resolves.toMatchObject([{ id: 'anthropic' }])
      await agents.prepareRemove(slot.id, true)
      await expect(agents['openCodeClient'](slot).providers()).resolves.toMatchObject([
        { id: 'anthropic' },
      ])
    } finally {
      exit()
      spawn.mockRestore()
      await agents.stopAll()
      await reading
    }
  })

  it('invalidates idle account clients on a Windows update and allows new ones afterwards', async () => {
    const { agents, slot, spawn, runProgram } = await startingAccountServer()
    agents['deps'].platform = 'win32'
    spawn.mockImplementation(() => {
      throw new Error('unexpected restart')
    })
    try {
      const stale = agents['openCodeClient'](slot)
      await agents['stopRunningForWindowsCliUpdate'](slot.h)
      await expect(stale.providers()).rejects.toThrow()
      expect(spawn).not.toHaveBeenCalled()
      expect(runProgram).not.toHaveBeenCalled()
      slot.h.binaryVersion = '2.0.32'
      runProgram.mockResolvedValue(openCodeRun('{"data":[{"id":"anthropic"}]}'))
      await expect(agents['openCodeClient'](slot).providers()).resolves.toMatchObject([
        { id: 'anthropic' },
      ])
    } finally {
      spawn.mockRestore()
      await agents.stopAll()
    }
  })

  it.each([false, true])(
    'waits for account servers before a Windows CLI update (locked: %s)',
    async (locked) => {
      const { agents, slot, spawn, stop, exit, exited, runProgram } = await startingAccountServer()
      agents['deps'].platform = 'win32'
      agents['cliUpdatePlan'] = async () => ({
        command: 'upgrade',
        run: { program: 'upgrade', args: [] },
      })
      runProgram.mockResolvedValue(openCodeRun())
      const release = Promise.withResolvers<void>()
      stop.mockImplementation(async () => {
        await release.promise
        if (locked) return { code: null, signal: null, error: 'locked' }
        exit()
        return exited
      })
      const reading = agents['openCodeClient'](slot)
        .providers()
        .catch((error: unknown) => error)
      const update = agents.updateCli(slot.id).catch((error: unknown) => error)
      try {
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect(stop).toHaveBeenCalledWith({ quitting: false })
        expect(runProgram).not.toHaveBeenCalled()
        spawn.mockImplementationOnce(() => {
          throw new Error('unexpected restart')
        })
        await expect(agents['openCodeClient'](slot).providers()).rejects.toThrow()
        expect(spawn).toHaveBeenCalledOnce()
        expect(runProgram).not.toHaveBeenCalled()
        release.resolve()
        if (locked) {
          expect(await update).toBeInstanceOf(Error)
          expect(runProgram).not.toHaveBeenCalled()
          expect(agents.processes()).toHaveLength(1)
        } else {
          expect(await update).toBeUndefined()
          expect(await reading).toBeInstanceOf(Error)
          expect(agents.processes()).toEqual([])
          expect(runProgram).toHaveBeenCalledOnce()
          expect(runProgram).toHaveBeenCalledWith(expect.objectContaining({ program: 'upgrade' }))
        }
      } finally {
        release.resolve()
        exit()
        await update
        await reading
        spawn.mockRestore()
        await agents.stopAll()
      }
    },
  )

  function beginWindowsUpdate(slot: Slot) {
    slot.h.task = {
      kind: 'update',
      state: 'running',
      command: 'upgrade',
      method: null,
      error: null,
    }
  }

  it.each(['refresh', 'activate'])(
    'waits for a cancelled standalone %s without reopening dirty options on Windows',
    async (action) => {
      const { agents, slot, spawn, runProgram } = await startingAccountServer()
      agents['deps'].platform = 'win32'
      slot.h.binaryVersion = '2.0.32'
      slot.openCodeOptionsDirty = true
      const stale = vi.spyOn(agents['configWatch'], 'hasStaleConfigOptions').mockResolvedValue(true)
      const options = vi.spyOn(agents, 'readOptions').mockResolvedValue(undefined)
      const started = Promise.withResolvers<AbortSignal>()
      const exit = Promise.withResolvers<void>()
      runProgram.mockImplementationOnce(async ({ signal }) => {
        started.resolve(signal)
        await exit.promise
        return { ...openCodeRun('', null), aborted: true }
      })
      const pending =
        action === 'refresh'
          ? agents.refreshLimits(slot.id, { force: true })
          : agents.providerAction({
              agentId: slot.id,
              providerId: 'anthropic',
              action: 'activate',
              credentialId: 'cred_a',
            })
      const result = pending.catch((error: unknown) => error)
      const stopped = vi.fn()
      try {
        const signal = await started.promise
        beginWindowsUpdate(slot)
        const update = agents['stopRunningForWindowsCliUpdate'](slot.h).then(stopped)
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect(signal.aborted).toBe(true)
        expect.soft(stopped).not.toHaveBeenCalled()
        exit.resolve()
        if (action === 'refresh') expect(await result).toBeUndefined()
        else expect(await result).toBeInstanceOf(Error)
        await update
        expect(stale).not.toHaveBeenCalled()
        expect(options).not.toHaveBeenCalled()
        expect(runProgram).toHaveBeenCalledOnce()
      } finally {
        exit.resolve()
        await result
        spawn.mockRestore()
        await agents.stopAll()
      }
    },
  )

  it('prevents a late options read from starting OpenCode during a Windows update', async () => {
    const { agents, slot, spawn, runProgram } = await startingAccountServer()
    agents['deps'].platform = 'win32'
    const launch = vi.spyOn(agents['deps'].launcher, 'launch')
    spawn.mockImplementation(() => {
      throw new Error('unexpected restart')
    })
    try {
      const starting = agents.ensureReady(slot.id)
      beginWindowsUpdate(slot)
      await expect(starting).rejects.toMatchObject({ code: 'busy' })
      expect(spawn).not.toHaveBeenCalled()
      expect(launch).not.toHaveBeenCalled()
      expect(runProgram).not.toHaveBeenCalled()
    } finally {
      spawn.mockRestore()
      await agents.stopAll()
    }
  })

  it.each(['update', 'removal', 'quit'])(
    'discards a stale options check that crosses %s during cooldown',
    async (action) => {
      const { agents, slot, spawn, runProgram } = await startingAccountServer()
      agents['deps'].platform = 'win32'
      slot.providersNextReadAt = Infinity
      slot.openCodeOptionsDirty = true
      const started = Promise.withResolvers<void>()
      const pending = Promise.withResolvers<boolean>()
      const stale = vi
        .spyOn(agents['configWatch'], 'hasStaleConfigOptions')
        .mockResolvedValue(true)
        .mockImplementationOnce(() => {
          started.resolve()
          return pending.promise
        })
      const options = vi.spyOn(agents, 'readOptions').mockResolvedValue(undefined)
      try {
        const refresh = agents.refreshLimits(slot.id)
        await started.promise
        if (action === 'quit') await agents.stopAll()
        else if (action === 'removal') await agents.prepareRemove(slot.id)
        else {
          beginWindowsUpdate(slot)
          await agents['stopRunningForWindowsCliUpdate'](slot.h)
        }
        await agents.refreshLimits(slot.id)
        if (action === 'removal') await agents.prepareRemove(slot.id, true)
        slot.h.task = null
        pending.resolve(true)
        await refresh
        expect(stale).toHaveBeenCalledOnce()
        expect(options).not.toHaveBeenCalled()
        if (action === 'quit') return
        await agents.refreshLimits(slot.id)
        expect(options).toHaveBeenCalledOnce()
        expect(runProgram).not.toHaveBeenCalled()
      } finally {
        pending.resolve(true)
        spawn.mockRestore()
        await agents.stopAll()
      }
    },
  )

  function accountFolders(server: FakeServer) {
    return new OpenCodeFolders({ env: {}, hooks: {} } as unknown as HostedContext, async () => ({
      api: server.api,
      version: '2.3.2',
      exited: new Promise(() => {}),
      stop: () => {},
    }))
  }

  it.each(['before', 'during'])(
    'cancels an account GET that fails %s a slow Windows update stop',
    async (when) => {
      const { agents, slot, spawn, launched, stop, exit, exited, runProgram } =
        await startingAccountServer()
      agents['deps'].platform = 'win32'
      const server = new FakeServer()
      const folders = accountFolders(server)
      const response = Promise.withResolvers<never>()
      server.on('GET', /^\/api\/integration$/, () => response.promise)
      const stopping = Promise.withResolvers<void>()
      stop.mockImplementation(() => {
        stopping.resolve()
        return exited
      })
      runProgram.mockResolvedValue(openCodeRun('{"data":[{"id":"anthropic"}]}'))
      let update: Promise<void> | undefined
      try {
        const init = await folders.initialize('0.0.0')
        slot.runtime = { agentId: slot.id, connection: folders, init, kettu: false }
        slot.launched = launched
        slot.state = 'ready'
        slot.providersError = 'previous error'
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        const reading = agents['readProviders'](slot)
        expect(server.sent.some(({ path }) => path === '/api/integration')).toBe(true)
        if (when === 'before') {
          response.reject(new TypeError('socket closed'))
          await vi.advanceTimersByTimeAsync(0)
        }
        update = agents['stopRunningForWindowsCliUpdate'](slot.h)
        await stopping.promise
        if (when === 'during') response.reject(new TypeError('socket closed'))
        await vi.advanceTimersByTimeAsync(150)
        await reading
        expect(runProgram).not.toHaveBeenCalled()
        expect(slot.providersError).toBe('previous error')
      } finally {
        vi.useRealTimers()
        exit()
        await update
        slot.launched = null
        slot.runtime = null
        folders.close()
        spawn.mockRestore()
        await agents.stopAll()
      }
    },
  )

  it.each([false, true])('skips retiring servers (known version: %s)', async (known) => {
    const server = new FakeServer()
    server.on('GET', /^\/api\/integration$/, () => ({ data: [{ id: 'anthropic' }] }))
    const folders = accountFolders(server)
    const runProgram = vi.fn(async () => openCodeRun('{"data":[{"id":"anthropic"}]}'))
    const { agents } = await createManager({
      catalog: [OPENCODE],
      settings: () => makeSettings({ agents: { opencode: { enabled: true } } }),
      detect: async () => availableBinaryDetection('opencode'),
      runProgram,
    })
    const slot = agents['slot']('opencode')
    const temporary = new FakeServer()
    temporary.on('GET', /^\/api\/integration$/, () => ({ data: [{ id: 'anthropic' }] }))
    const stop = vi.fn()
    const start = vi.spyOn(openCodeServer, 'startAccountServer').mockResolvedValue({
      api: temporary.api,
      version: '2.6.7',
      exited: new Promise(() => {}),
      stop,
    })
    try {
      slot.h.detection = availableBinaryDetection('opencode')
      if (known) slot.h.binaryVersion = '2.6.7'
      const init = await folders.initialize('0.0.0')
      slot.runtime = { agentId: slot.id, connection: folders, init, kettu: false }
      const client = agents['openCodeClient'](slot)
      await client.providers()
      expect(runProgram).not.toHaveBeenCalled()
      slot.stopping = Promise.resolve()
      await client.providers()
      slot.stopping = null
      slot.openCodeRestartPending = true
      await client.providers()
      slot.openCodeRestartPending = false
      slot.proxyRestartPending = true
      await client.providers()
      slot.proxyRestartPending = false
      slot.unhealthyRestartPending = true
      await client.providers()
      slot.unhealthyRestartPending = false
      await client.providers()
      expect(start).toHaveBeenCalledTimes(known ? 4 : 0)
      expect(stop).toHaveBeenCalledTimes(known ? 4 : 0)
      expect(runProgram).toHaveBeenCalledTimes(known ? 0 : 4)
      if (!known) {
        expect(runProgram).toHaveBeenCalledWith(
          expect.objectContaining({
            args: ['api', 'get', '/api/integration', '--standalone'],
            env: expect.objectContaining({ OPENCODE_DISABLE_PROJECT_CONFIG: '1' }),
          }),
        )
      }
      expect(server.sent.filter(({ path }) => path === '/api/integration')).toHaveLength(2)
    } finally {
      start.mockRestore()
      slot.runtime = null
      slot.stopping = null
      folders.close()
      await agents.stopAll()
    }
  })
})

describe('OpenCode usage cold-start preservation and error retry recovery (#6054)', () => {
  it('preserves persisted limits on cold-start usage error and retries immediately without 60s cooldown', async () => {
    const root = await tempFolder('kettu-opencode-usage-')
    const nodeRuntime = { command: process.execPath, env: {} }
    let usageMode: 'cold' | 'error' | 'ready' | 'logged-out' = 'error'
    let integrationCalls = 0
    let usageCalls = 0
    let credentialId = 'cred_oc_1'

    const agents = new AgentManager({
      catalog: [OPENCODE],
      platform: process.platform,
      nodeRuntime,
      appVersion: '0.0.0-test',
      env: new EnvironmentService({
        platform: process.platform,
        nodeRuntime,
        baseEnv: { PATH: '' },
        resolve: async ({ baseEnv }) => ({
          env: baseEnv,
          source: 'inherited',
          shell: null,
          durationMs: 0,
          warning: null,
        }),
        probe: async () => ({
          nodeVersion: '22.0.0',
          npmPath: '/usr/local/bin/npm',
          nodePath: process.execPath,
        }),
      }),
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          throw new Error('should not launch OpenCode process during provider refresh')
        },
      },
      settings: () => makeSettings({ agents: { opencode: { enabled: true } } }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      detect: async () => availableBinaryDetection('/usr/local/bin/opencode'),
      probeCli: async () => ({ error: 'timeout' }),
      runProgram: async (options) => {
        const [command, method, route] = options.args
        if (command === 'api' && method === 'get' && route === '/api/integration') {
          integrationCalls++
          if (usageMode === 'cold') return openCodeRun('{"data":[]}')
          return openCodeRun(
            JSON.stringify({
              data: [
                {
                  id: 'opencode',
                  name: 'OpenCode',
                  methods: [{ id: 'device', type: 'oauth', label: 'OpenCode Console' }],
                  connections:
                    usageMode === 'logged-out'
                      ? [
                          {
                            type: 'credential',
                            id: credentialId,
                            label: 'Personal',
                            method: 'oauth',
                            status: { status: 'needs_auth', message: 'Sign in again' },
                          },
                        ]
                      : [
                          {
                            type: 'credential',
                            id: credentialId,
                            label: 'Personal',
                            method: 'oauth',
                          },
                        ],
                },
              ],
            }),
          )
        }
        if (command === 'api' && method === 'get' && route === '/api/experimental/usage/limits') {
          usageCalls++
          if (usageMode === 'error' || usageMode === 'logged-out') {
            return openCodeRun(
              '',
              1,
              usageMode === 'logged-out' ? 'HTTP 401\n' : 'network unreachable\n',
            )
          }
          return openCodeRun(
            JSON.stringify({
              data: {
                workspace: { id: 'ws_1' },
                go: {
                  rolling: { percent: 25, resetsAt: '2026-12-20T12:00:00Z' },
                  weekly: { percent: 40, resetsAt: '2026-12-25T00:00:00Z' },
                },
              },
            }),
          )
        }
        throw new Error(`unexpected OpenCode CLI args: ${options.args.join(' ')}`)
      },
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    try {
      await agents.list()
      // Restore historical persisted limits from agents.json (cold start: slot.providers is empty).
      agents.restore({
        version: 1,
        agents: {
          opencode: {
            account: { kind: 'external', label: 'OpenCode', email: null },
            limits: [
              {
                window: 'opencode:rolling',
                label: 'OpenCode · Rolling',
                usedPercent: 18,
                resetsAt: Date.parse('2026-12-20T12:00:00Z'),
                state: 'ok',
                observedAt: 1_700_000_000_000,
              },
            ],
          },
        },
      })

      // 1. Offline / error on cold start must preserve restored historical limits without double-prefixing.
      await agents.refreshLimits('opencode')
      expect(integrationCalls).toBe(1)
      expect(usageCalls).toBe(1)
      const afterError = agents.status('opencode')
      expect(afterError.limits).toHaveLength(1)
      expect(afterError.limits[0]).toMatchObject({
        window: 'opencode:rolling',
        label: 'OpenCode · Rolling',
        usedPercent: 18,
      })
      expect(afterError.providers?.[0]?.usage?.state).toBe('error')
      expect(afterError.providers?.[0]?.usage?.limits).toHaveLength(1)
      expect(afterError.providers?.[0]?.usage?.limits[0]).toMatchObject({
        window: 'rolling',
        label: 'Rolling',
        usedPercent: 18,
      })

      // 2. Network recovers immediately: non-forced refresh must NOT be blocked by the 60s cooldown.
      usageMode = 'ready'
      await agents.refreshLimits('opencode')
      expect(integrationCalls).toBe(2)
      expect(usageCalls).toBe(2)
      const afterRecovery = agents.status('opencode')
      expect(afterRecovery.providers?.[0]?.usage?.state).toBe('ready')
      expect(afterRecovery.limits.map((l) => [l.window, l.usedPercent])).toEqual([
        ['opencode:rolling', 25],
        ['opencode:weekly', 40],
      ])

      // 3. Once healthy, non-forced refreshes within the 60s cooldown are throttled.
      await agents.refreshLimits('opencode')
      expect(integrationCalls).toBe(2)

      // A CLI without a known version can answer before its built-in catalog is ready.
      usageMode = 'cold'
      await expect(agents.refreshLimits('opencode', { force: true })).rejects.toThrow()
      expect(agents.status('opencode')).toMatchObject({
        account: afterRecovery.account,
        providers: afterRecovery.providers,
        limits: afterRecovery.limits,
      })

      // 4. Forced refresh after credential change with error clears previous account's limits and
      // allows immediate non-forced recovery once online again.
      credentialId = 'cred_oc_2'
      usageMode = 'error'
      await agents.refreshLimits('opencode', { force: true })
      expect(integrationCalls).toBe(4)
      expect(agents.status('opencode').limits).toEqual([])

      usageMode = 'ready'
      await agents.refreshLimits('opencode')
      expect(integrationCalls).toBe(5)
      expect(agents.status('opencode').limits).toHaveLength(2)

      // 5. Logging out (needsAuth) does not retain old limits.
      usageMode = 'logged-out'
      await agents.refreshLimits('opencode', { force: true })
      expect(agents.status('opencode').limits).toEqual([])
    } finally {
      await agents.stopAll()
    }
  })
})

describe('Claude Code autoUpdatesChannel alignment and downgrade prevention (#6044)', () => {
  it('checks the configured stable channel, never downgrades, and runs claude install <version>', async () => {
    if (process.platform === 'win32') return
    const rawRoot = await tempFolder('kettu-claude-channel-')
    const root = await realpath(rawRoot)
    const home = path.join(root, 'home')
    const claudeDir = path.join(home, '.claude')
    const claudeBinDir = path.join(home, '.local', 'bin')
    const claudePath = path.join(claudeBinDir, 'claude')
    await mkdir(claudeDir, { recursive: true })
    await mkdir(claudeBinDir, { recursive: true })
    await writeFile(claudePath, '#!/bin/sh\necho claude\n')
    await chmod(claudePath, 0o755)
    await writeFile(
      path.join(claudeDir, 'settings.json'),
      JSON.stringify({ autoUpdatesChannel: 'stable' }),
    )

    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(home)
    const platform = process.platform
    const nodeRuntime = { command: process.execPath, env: {} }
    let installedVersion = '2.1.346'
    const checkedUrls: string[][] = []
    const ranPrograms: Array<{ program: string; args: readonly string[] }> = []

    const agents = new AgentManager({
      catalog: [CLAUDE_CODE],
      platform,
      nodeRuntime,
      appVersion: '0.0.0-test',
      env: new EnvironmentService({
        platform,
        nodeRuntime,
        baseEnv: { PATH: '', HOME: home },
        resolve: async ({ baseEnv }) => ({
          env: baseEnv,
          source: 'inherited',
          shell: null,
          durationMs: 0,
          warning: null,
        }),
        probe: async () => ({
          nodeVersion: '22.0.0',
          npmPath: '/usr/local/bin/npm',
          nodePath: process.execPath,
        }),
      }),
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          throw new Error('should not launch real agent')
        },
      },
      settings: () => makeSettings({ agents: { 'claude-code': { enabled: true } } }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      detect: async () => ({
        ...availableBinaryDetection(claudePath, []),
        cli: {
          path: claudePath,
          version: installedVersion,
          variable: null,
          problem: null,
        },
      }),
      fetchLatest: async () => ({ adapterVersion: '0.3.314', cliVersion: null }),
      fetchProgramLatest: async ({ urls }) => {
        checkedUrls.push([...urls])
        return urls[0]?.endsWith('/stable') ? '2.1.345' : '2.1.347'
      },
      runProgram: async (run) => {
        ranPrograms.push({ program: run.program, args: run.args })
        if (run.args[0] === 'install' && run.args[1]) {
          installedVersion = run.args[1]
        }
        return {
          code: 0,
          signal: null,
          output: new TextRing(4096),
          stdout: `Installed ${installedVersion}\n`,
          timedOut: false,
          aborted: false,
        }
      },
      fetchRegistry: emptyRegistry,
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    try {
      await agents.list()
      expect(agents.status('claude-code').cli?.method).toBe('script')

      // 1. Installed 2.1.346 with stable channel (2.1.345): checks /stable, offers no update, refuses downgrade.
      await agents.checkUpdates()
      expect(checkedUrls).toEqual([['https://downloads.claude.ai/claude-code-releases/stable']])
      expect(agents.status('claude-code').cli?.update).toBeNull()
      await expect(agents.updateCli('claude-code')).rejects.toThrow()
      expect(ranPrograms).toEqual([])

      // 2. Older installed version (2.1.340) on stable channel: offers and executes `claude install 2.1.345`.
      installedVersion = '2.1.340'
      await agents.checkUpdates()
      await vi.waitFor(() => {
        expect(agents.status('claude-code').cli?.update).toEqual({
          version: '2.1.345',
          command: 'claude install 2.1.345',
        })
      })
      await agents.updateCli('claude-code')
      expect(ranPrograms).toEqual([{ program: claudePath, args: ['install', '2.1.345'] }])
      expect(agents.status('claude-code').cli?.update).toBeNull()

      // 3. Switching channel to latest (via settings.local.json): checks /latest -> 2.1.347 and
      // pins `claude install 2.1.347` even if settings flip back to stable before updateCli runs.
      await writeFile(
        path.join(claudeDir, 'settings.local.json'),
        JSON.stringify({ autoUpdatesChannel: 'latest' }),
      )
      await agents.checkUpdates()
      expect(checkedUrls.at(-1)).toEqual([
        'https://downloads.claude.ai/claude-code-releases/latest',
      ])
      await vi.waitFor(() => {
        expect(agents.status('claude-code').cli?.update).toEqual({
          version: '2.1.347',
          command: 'claude install 2.1.347',
        })
      })

      // Flip settings back to stable before executing the already-confirmed 2.1.347 update:
      // pinned `claude install 2.1.347` still installs the confirmed version instead of downgrading.
      await writeFile(
        path.join(claudeDir, 'settings.local.json'),
        JSON.stringify({ autoUpdatesChannel: 'stable' }),
      )
      await agents.updateCli('claude-code')
      expect(ranPrograms.at(-1)).toEqual({ program: claudePath, args: ['install', '2.1.347'] })
      expect(agents.status('claude-code').cli?.update).toBeNull()
    } finally {
      homedirSpy.mockRestore()
      await agents.stopAll()
    }
  })
})

describe('Pre-init Claude Code terminal authMethods fallback (#6100)', () => {
  it('exposes claude-ai-login and console-login before slot.init on Windows native claude.exe (with or without SDK spec)', async () => {
    const root = await tempFolder('kettu-claude-win-auth-')
    const winCli = 'C:\\Users\\alice\\.local\\bin\\claude.exe'
    const nodeRuntime = { command: process.execPath, env: {} }
    let detected: Detection = {
      state: 'available',
      spec: null,
      adapter: {
        package: '@anthropic-ai/claude-agent-sdk',
        version: '0.3.346',
        installed: false,
        current: null,
        node: 'C:\\Program Files\\nodejs\\node.exe',
        nodeVersion: '22.0.0',
        npm: 'C:\\Program Files\\nodejs\\npm.cmd',
        fallback: null,
      },
      cli: {
        path: winCli,
        version: '2.1.347',
        variable: null,
        problem: null,
      },
    }
    const recordedAuthCommands: string[][] = []
    const agents = new AgentManager({
      catalog: [CLAUDE_CODE],
      platform: 'win32',
      nodeRuntime,
      appVersion: '0.0.0-test',
      env: new EnvironmentService({
        platform: 'win32',
        nodeRuntime,
        baseEnv: {
          PATH: 'C:\\Windows\\System32',
          USERPROFILE: 'C:\\Users\\alice',
        },
        resolve: async ({ baseEnv }) => ({
          env: baseEnv,
          source: 'inherited',
          shell: null,
          durationMs: 0,
          warning: null,
        }),
        probe: async () => ({
          nodeVersion: '22.0.0',
          npmPath: 'C:\\Program Files\\nodejs\\npm.cmd',
          nodePath: 'C:\\Program Files\\nodejs\\node.exe',
        }),
      }),
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          throw new Error('should not launch Claude Code before sign-in')
        },
      },
      settings: () => makeSettings({ agents: { 'claude-code': { enabled: true } } }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      detect: async () => detected,
      status: () => {},
      processes: () => {},
      authCommands: (commands) => recordedAuthCommands.push(commands),
    })

    try {
      await agents.list()
      const preSdk = agents.status('claude-code')
      expect(preSdk.state).toBe('available')
      expect(preSdk.authMethods).toMatchObject([
        {
          id: 'claude-ai-login',
          type: 'terminal',
          command: `${winCli} auth login --claudeai`,
        },
        {
          id: 'console-login',
          type: 'terminal',
          command: `${winCli} auth login --console`,
        },
      ])
      expect(recordedAuthCommands.at(-1)).toContain(`${winCli} auth login --claudeai`)

      // Once not-installed, pre-init fallback must stay empty.
      detected = {
        state: 'not-installed',
        detail: 'Claude Code not found',
        reason: { kind: 'not-installed' },
      }
      await agents.redetect()
      expect(agents.status('claude-code').authMethods).toEqual([])
    } finally {
      await agents.stopAll()
    }
  })

  it('uses claude-login over SSH before slot.init for Claude Code (#6100)', async () => {
    const root = await tempFolder('kettu-claude-ssh-auth-')
    const nodeRuntime = { command: process.execPath, env: {} }
    const agents = new AgentManager({
      catalog: [CLAUDE_CODE],
      platform: 'linux',
      nodeRuntime,
      appVersion: '0.0.0-test',
      env: new EnvironmentService({
        platform: 'linux',
        nodeRuntime,
        baseEnv: {
          PATH: '/usr/local/bin:/usr/bin',
          SSH_CONNECTION: '10.0.0.1 22 10.0.0.2 54321',
        },
        resolve: async ({ baseEnv }) => ({
          env: baseEnv,
          source: 'inherited',
          shell: null,
          durationMs: 0,
          warning: null,
        }),
        probe: async () => ({
          nodeVersion: '22.0.0',
          npmPath: '/usr/bin/npm',
          nodePath: process.execPath,
        }),
      }),
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          throw new Error('should not launch Claude Code before sign-in')
        },
      },
      settings: () => makeSettings({ agents: { 'claude-code': { enabled: true } } }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      detect: async () => ({
        state: 'available',
        spec: null,
        adapter: null,
        cli: {
          path: '/home/alice/.local/bin/claude',
          version: '2.1.347',
          variable: null,
          problem: null,
        },
      }),
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    try {
      await agents.list()
      expect(agents.status('claude-code').authMethods).toMatchObject([
        {
          id: 'claude-login',
          type: 'terminal',
          command: '/home/alice/.local/bin/claude',
        },
      ])
    } finally {
      await agents.stopAll()
    }
  })

  it('defers Antigravity readConfig and readOptions while active turns or subagents run and flushes once idle (#6392)', async () => {
    const root = await tempFolder('kettu-agy-options-busy-')
    const program = path.join(root, 'agy')
    await writeFile(program, '#!/bin/sh\n', 'utf8')
    let savedOptions: AgentOptionsFile = { version: 1, agents: {} }
    const optionsFile = {
      load: async () => savedOptions,
      save: (next: AgentOptionsFile) => {
        savedOptions = next
      },
      flush: async () => {},
    } as unknown as JsonFile<AgentOptionsFile>
    const optionsStore = new AgentOptionsStore({
      file: optionsFile,
      changed: () => {},
      now: () => Date.now(),
    })
    await optionsStore.load()

    let hiddenSessionOpens = 0
    let activeTurns = 1
    let liveCount = 1
    const modelConfig: ConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'gemini-4-neon',
        choices: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
        ],
      },
    ]

    const agents = new AgentManager({
      catalog: [ANTIGRAVITY],
      platform: 'darwin',
      nodeRuntime: { command: process.execPath, env: {} },
      appVersion: '1.0.0',
      env: new EnvironmentService({
        platform: 'darwin',
        nodeRuntime: { command: process.execPath, env: {} },
        baseEnv: { HOME: root, PATH: '/usr/local/bin:/usr/bin' },
        resolve: async ({ baseEnv }) => ({
          env: baseEnv,
          source: 'inherited',
          shell: null,
          durationMs: 0,
          warning: null,
        }),
        probe: async () => ({
          nodeVersion: '22.0.0',
          npmPath: '/usr/bin/npm',
          nodePath: process.execPath,
        }),
      }),
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => ({
          pid: 4242,
          startedAt: Date.now(),
          exited: new Promise(() => {}),
          hasExited: false,
          kill: async () => {},
          stop: async () => ({ code: 0, signal: null, output: '', stderr: '' }),
          transport: {
            kind: 'messages',
            stream: {
              readable: new ReadableStream(),
              writable: new WritableStream(),
            },
            close: () => {},
          },
        }),
      },
      drivers: {
        'acp-providers': {
          kind: 'process' as const,
          connect: () =>
            ({
              closed: new Promise<void>(() => {}),
              unpromptedSessions: true,
              hiddenSessions: true,
              initialize: async () => ({
                name: 'Antigravity ACP Server',
                version: '1.5.31',
                authMethods: [],
                capabilities: {
                  loadSession: true,
                  listSessions: false,
                  resumeSession: true,
                  closeSession: true,
                  deleteSession: false,
                  forkSession: false,
                  forkAtMessage: false,
                  ownTitles: null,
                  logout: false,
                  steering: true,
                  mcpHttp: false,
                  mcpSse: false,
                  mcpStdio: false,
                  prompt: { image: false, audio: false, embeddedContext: false },
                },
              }),
              newSession: async () => {
                hiddenSessionOpens += 1
                return { sessionId: `hidden-${hiddenSessionOpens}`, config: modelConfig }
              },
              removeHidden: async () => {},
              close: () => {},
              isClosed: false,
            }) as unknown as AgentConnection,
        },
      },
      settings: () => makeSettings({ agents: { antigravity: { enabled: true } } }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      detect: async () => availableBinaryDetection(program),
      probeCli: async () => ({ version: '1.5.31' }),
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    agents.hooks = {
      liveSessions: () => liveCount,
      busySessions: () => activeTurns,
      activeTurnSessions: () => activeTurns,
      agentExited: () => {},
      signedIn: () => {},
      accountChanged: () => {},
      optionsKnown: (id) => optionsStore.known(id),
      optionsSeen: (id, config, folder) => {
        optionsStore.started(id, config, folder)
      },
      configChanged: () => {},
    }

    try {
      await agents.detectAll()
      await agents.ensureReady('antigravity')

      // While an active turn/subagent is running, neither readConfig nor readOptions spawns a
      // temporary hidden agy acp session in the shared appDataDir.
      expect(await agents.readConfig('antigravity', root)).toBeNull()
      await agents.readOptions('antigravity', root)
      expect(hiddenSessionOpens).toBe(0)

      // Once active turns settle to idle, sessionActivityChanged flushes the deferred refresh.
      activeTurns = 0
      liveCount = 0
      agents.sessionActivityChanged('antigravity')
      await vi.waitFor(() => expect(hiddenSessionOpens).toBe(1))
      expect(optionsStore.get('antigravity')?.config[0]?.value).toBe('gemini-4-neon')
    } finally {
      await agents.stopAll()
    }
  })
})

describe('Hosted CLI binaryPath switch without restarting running sessions (#6514)', () => {
  it('switches Claude Code, Pi, and ZCode currentCli when binaryPath changes while the old executable stays on disk (#6514)', async () => {
    const root = await tempFolder('kettu-binary-path-switch-')
    const makeBin = async (name: string) => {
      const file = path.join(root, name)
      await writeFile(file, '#!/bin/sh\nexit 0\n', 'utf8')
      await chmod(file, 0o755)
      return file
    }
    const claudeA = await makeBin('claude-a')
    const claudeB = await makeBin('claude-b')
    const sdkV1 = await makeBin('sdk-v1.mjs')
    const sdkV2 = await makeBin('sdk-v2.mjs')
    const piA = await makeBin('pi-a')
    const piB = await makeBin('pi-b')
    const zcodeA = await makeBin('zcode-a')
    const zcodeB = await makeBin('zcode-b')

    let currentSettings = makeSettings({
      agents: {
        'claude-code': { enabled: true, binaryPath: claudeA },
        pi: { enabled: true, binaryPath: piA },
        zcode: { enabled: true, binaryPath: zcodeA },
      },
    })
    let claudeSdkPath = sdkV1
    let zcodeUseScriptRunner = false
    const capturedCurrentCli = new Map<string, (started: string) => Promise<string>>()

    const makeHostedDriver = (id: string) => ({
      kind: 'hosted' as const,
      connect: (ctx: { currentCli?: (started: string) => Promise<string> }) => {
        if (ctx.currentCli) capturedCurrentCli.set(id, ctx.currentCli)
        return {
          closed: new Promise<void>(() => {}),
          initialize: async (): Promise<AgentInit> => ({
            name: id,
            version: '1.0.0',
            capabilities: {
              loadSession: false,
              listSessions: false,
              resumeSession: false,
              closeSession: false,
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
            raw: null,
          }),
          close: () => {},
          isClosed: false,
        } as unknown as AgentConnection
      },
    })

    const agents = new AgentManager({
      catalog: [CLAUDE_CODE, PI, ZCODE],
      platform: 'darwin',
      nodeRuntime: { command: process.execPath, env: {} },
      appVersion: '1.0.0',
      env: new EnvironmentService({
        platform: 'darwin',
        nodeRuntime: { command: process.execPath, env: {} },
        baseEnv: { HOME: root, PATH: '/usr/local/bin:/usr/bin' },
        resolve: async ({ baseEnv }) => ({
          env: baseEnv,
          source: 'inherited',
          shell: null,
          durationMs: 0,
          warning: null,
        }),
        probe: async () => ({
          nodeVersion: '22.0.0',
          npmPath: '/usr/bin/npm',
          nodePath: process.execPath,
        }),
      }),
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          throw new Error('hosted harnesses should not use process launcher')
        },
      },
      drivers: {
        'claude-sdk': makeHostedDriver('claude-code'),
        'pi-rpc': makeHostedDriver('pi'),
        'zcode-cli': makeHostedDriver('zcode'),
      },
      settings: () => currentSettings,
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      detect: async (def, ctx): Promise<Detection> => {
        const chosen = ctx.binaryOverride
        if (def.id === 'claude-code') {
          const cliPath = chosen ?? claudeA
          if (!(await ctx.isExecutable(cliPath))) {
            return {
              state: 'not-installed',
              detail: `Cannot run ${cliPath}`,
              reason: { kind: 'cannot-run', why: 'unusable' },
            }
          }
          return {
            state: 'available',
            spec: {
              command: claudeSdkPath,
              args: [],
              env: { CLAUDE_CODE_EXECUTABLE: cliPath },
              shell: false,
              display: { command: claudeSdkPath, args: [], env: {} },
              cli: cliPath,
            },
            adapter: null,
            cli: { path: cliPath, version: '2.1.300', variable: null, problem: null },
          }
        }
        if (def.id === 'pi') {
          const bin = chosen ?? piA
          return {
            state: 'available',
            spec: {
              command: bin,
              args: ['--mode', 'rpc'],
              env: {},
              shell: false,
              display: { command: bin, args: ['--mode', 'rpc'], env: {} },
            },
            adapter: null,
            cli: { path: bin, version: '1.8.0', variable: null, problem: null },
          }
        }
        if (def.id === 'zcode') {
          if (zcodeUseScriptRunner) {
            return {
              state: 'available',
              spec: {
                command: process.execPath,
                args: ['/opt/zcode/zcode.cjs'],
                env: { ELECTRON_RUN_AS_NODE: '1' },
                shell: false,
                display: { command: process.execPath, args: ['/opt/zcode/zcode.cjs'], env: {} },
              },
              adapter: null,
              cli: {
                path: '/opt/zcode/zcode.cjs',
                version: '1.0.0',
                variable: null,
                problem: null,
              },
            }
          }
          const bin = chosen ?? zcodeA
          return {
            state: 'available',
            spec: {
              command: bin,
              args: [],
              env: {},
              shell: false,
              display: { command: bin, args: [], env: {} },
            },
            adapter: null,
            cli: { path: bin, version: '1.0.0', variable: null, problem: null },
          }
        }
        throw new Error(`Unexpected harness ${def.id}`)
      },
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    try {
      await agents.detectAll()
      await agents.ensureReady('claude-code')
      await agents.ensureReady('pi')
      await agents.ensureReady('zcode')

      const claudeCurrent = capturedCurrentCli.get('claude-code')!
      const piCurrent = capturedCurrentCli.get('pi')!
      const zcodeCurrent = capturedCurrentCli.get('zcode')!
      expect(await claudeCurrent(claudeA)).toBe(claudeA)
      expect(await piCurrent(piA)).toBe(piA)
      expect(await zcodeCurrent(zcodeA)).toBe(zcodeA)

      // Switch binaryPath A -> B for all 3 harnesses while A remains executable on disk.
      const prev1 = currentSettings
      currentSettings = makeSettings({
        agents: {
          'claude-code': { enabled: true, binaryPath: claudeB },
          pi: { enabled: true, binaryPath: piB },
          zcode: { enabled: true, binaryPath: zcodeB },
        },
      })
      await agents.settingsChanged(prev1, currentSettings)

      expect(await claudeCurrent(claudeA)).toBe(claudeB)
      expect(await piCurrent(piA)).toBe(piB)
      expect(await zcodeCurrent(zcodeA)).toBe(zcodeB)

      // Clearing binaryPath switches back to auto-detected A even while B remains executable.
      const prev2 = currentSettings
      currentSettings = makeSettings({
        agents: {
          'claude-code': { enabled: true },
          pi: { enabled: true },
          zcode: { enabled: true },
        },
      })
      await agents.settingsChanged(prev2, currentSettings)
      expect(await claudeCurrent(claudeB)).toBe(claudeA)
      expect(await piCurrent(piB)).toBe(piA)
      expect(await zcodeCurrent(zcodeB)).toBe(zcodeA)

      // A background SDK update that leaves Claude's CLI path unchanged still allows starting A.
      claudeSdkPath = sdkV2
      const prev3 = currentSettings
      currentSettings = makeSettings({
        locale: 'en',
        agents: {
          'claude-code': { enabled: true },
          pi: { enabled: true },
          zcode: { enabled: true },
        },
      })
      await agents.settingsChanged(prev3, currentSettings)
      expect(await claudeCurrent(claudeA)).toBe(claudeA)

      // Changing Claude's binaryPath to a non-existent path rejects instead of silently reusing A.
      claudeSdkPath = sdkV1
      const prev4 = currentSettings
      const missingPath = path.join(root, 'missing-claude')
      currentSettings = makeSettings({
        locale: 'en',
        agents: {
          'claude-code': { enabled: true, binaryPath: missingPath },
          pi: { enabled: true },
          zcode: { enabled: true },
        },
      })
      await agents.settingsChanged(prev4, currentSettings)
      await expect(claudeCurrent(claudeA)).rejects.toThrow(/Cannot run/)

      // Switching ZCode from standalone binary to script runner (args/env changed) asks for restart.
      zcodeUseScriptRunner = true
      const prev5 = currentSettings
      currentSettings = makeSettings({
        locale: 'en',
        agents: {
          'claude-code': { enabled: true },
          pi: { enabled: true },
          zcode: { enabled: true, binaryPath: '/opt/zcode/zcode.cjs' },
        },
      })
      await agents.settingsChanged(prev5, currentSettings)
      await expect(zcodeCurrent(zcodeA)).rejects.toThrow(/restart/i)
    } finally {
      await agents.stopAll()
    }
  })

  it('re-detects and re-registers an uninstalled harness once a custom binary is chosen (#6538)', async () => {
    const baseFile = mergeSettings(DEFAULT_SETTINGS, {
      agents: { cline: { enabled: false, uninstalled: true, autoUpdate: false } },
    })
    let currentSettings = hostSettings(baseFile, 'en')
    const seenOverrides: Array<string | null> = []

    const { agents, program } = await createManager({
      catalog: [CLINE],
      settings: () => currentSettings,
      detect: async (_def, ctx) => {
        seenOverrides.push(ctx.binaryOverride ?? null)
        return {
          ...availableBinaryDetection(ctx.binaryOverride ?? program),
          cli: {
            path: ctx.binaryOverride ?? program,
            version: '3.0.76',
            variable: null,
            problem: null,
          },
        }
      },
    })

    try {
      await agents.detectAll()
      expect(seenOverrides).toEqual([])
      expect(agents.status('cline')).toMatchObject({
        state: 'not-installed',
        uninstalled: true,
        registered: false,
      })

      const prev = currentSettings
      currentSettings = hostSettings(withAgentBinary(baseFile, 'cline', program), 'en')
      await agents.settingsChanged(prev, currentSettings)

      expect(seenOverrides).toEqual([program])
      expect(agents.status('cline')).toMatchObject({
        state: 'available',
        uninstalled: false,
        registered: true,
      })
    } finally {
      await agents.stopAll()
    }
  })

  it('discovers a global cline CLI on PATH while keeping cline-sdk preferred for Kettu installs (#6538)', async () => {
    const dir = await tempFolder('kettu-cline-detect-')
    const binDir = path.join(dir, 'bin')
    const globalCline = path.join(binDir, 'cline')
    await mkdir(binDir, { recursive: true })
    await writeFile(globalCline, '#!/bin/sh\necho 3.0.76\n')
    await chmod(globalCline, 0o755)

    const detectedGlobal = await detectAgent(CLINE, {
      platform: 'darwin',
      env: { PATH: binDir },
      nodeRuntime: { command: process.execPath, env: {} },
      binaryOverride: null,
      node: { nodePath: process.execPath, nodeVersion: '22.14.0', npmPath: '/usr/bin/npm' },
      adaptersDir: path.join(dir, 'harnesses'),
      versions: { wanted: '3.0.74' },
      isExecutable: async (file) => file === globalCline,
      isDesktopApp: async () => false,
      probeCli: async () => ({ version: '3.0.76' }),
    })

    expect(detectedGlobal.state).toBe('available')
    if (detectedGlobal.state === 'available') {
      expect(detectedGlobal.spec?.command).toBe(globalCline)
      expect(detectedGlobal.spec?.args).toEqual(['--acp'])
      expect(detectedGlobal.cli?.version).toBe('3.0.76')
    }

    // Without a global cline on PATH, Kettu's managed package install still resolves normally and
    // retains CLINE.preferred ('cline-sdk').
    const managedDir = path.join(dir, 'harnesses', 'cline', '3.0.74')
    const managedEntry = path.join(managedDir, 'node_modules', 'cline', 'bin', 'cline')

    const detectedManaged = await detectAgent(CLINE, {
      platform: 'darwin',
      env: { PATH: '' },
      nodeRuntime: { command: process.execPath, env: {} },
      binaryOverride: null,
      node: { nodePath: process.execPath, nodeVersion: '22.14.0', npmPath: '/usr/bin/npm' },
      adaptersDir: path.join(dir, 'harnesses'),
      versions: { wanted: '3.0.74' },
      installed: async () => [
        { version: '3.0.74', dir: managedDir, entry: managedEntry, installedAt: 1 },
      ],
      isExecutable: async () => false,
      isDesktopApp: async () => false,
      probeCli: async () => ({ error: 'not found' }),
    })

    expect(detectedManaged.state).toBe('available')
    if (detectedManaged.state === 'available') {
      expect(detectedManaged.adapter?.current?.version).toBe('3.0.74')
      expect(detectedManaged.spec?.args).toContain(managedEntry)
      expect(preferredProtocol(CLINE, detectedManaged.spec?.version ?? null, null, null)).toBe(
        'cline-sdk',
      )
    }
  })
})

describe('Claude Code custom launcher detection and update guard (#6311)', () => {
  it('recognizes real runtime version for a custom launcher and never suggests <launcher> install or update', async () => {
    if (process.platform === 'win32') return
    const rawRoot = await tempFolder('kettu-claude-custom-launcher-')
    const root = await realpath(rawRoot)
    const home = path.join(root, 'home')
    const binDir = path.join(home, '.local', 'bin')
    const launcherPath = path.join(binDir, 'custom-launcher')
    await mkdir(binDir, { recursive: true })
    await writeFile(launcherPath, '#!/bin/sh\necho 1.9.0\n', 'utf8')
    await chmod(launcherPath, 0o755)

    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(home)
    const platform = process.platform === 'darwin' ? 'darwin' : 'linux'
    const nodeRuntime = { command: process.execPath, env: {} }
    let realClaudeVersion = '2.1.348'
    const ranUpdates: Array<{ program: string; args: readonly string[] }> = []

    const cliVersions = new CliVersions({
      platform,
      isDesktopApp: async () => false,
      run: async (options) => {
        const output = new TextRing(4096)
        if (options.args[0] === '--version') {
          const stdout = '1.9.0\n'
          output.push(stdout)
          return { code: 0, signal: null, timedOut: false, aborted: false, output, stdout }
        }
        const stdout = `${JSON.stringify({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: 'kettu-version-probe',
            response: { claude_code_version: realClaudeVersion },
          },
        })}\n`
        output.push(stdout)
        options.onStdout?.(stdout)
        return { code: 0, signal: null, timedOut: false, aborted: false, output, stdout }
      },
    })

    const agents = new AgentManager({
      catalog: [CLAUDE_CODE],
      platform,
      nodeRuntime,
      appVersion: '0.0.0-test',
      env: new EnvironmentService({
        platform,
        nodeRuntime,
        baseEnv: { PATH: '', HOME: home },
        resolve: async ({ baseEnv }) => ({
          env: baseEnv,
          source: 'inherited',
          shell: null,
          durationMs: 0,
          warning: null,
        }),
        probe: async () => ({
          nodeVersion: '22.19.0',
          npmPath: '/usr/local/bin/npm',
          nodePath: process.execPath,
        }),
      }),
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          throw new Error('should not launch real agent')
        },
      },
      settings: () =>
        makeSettings({
          agents: { 'claude-code': { enabled: true, binaryPath: launcherPath } },
        }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      cliVersions,
      isDesktopApp: async () => false,
      fetchLatest: async () => ({ adapterVersion: '0.3.314', cliVersion: null }),
      fetchProgramLatest: async () => '2.1.349',
      runProgram: async (run) => {
        ranUpdates.push({ program: run.program, args: run.args })
        return {
          code: 0,
          signal: null,
          output: new TextRing(4096),
          stdout: '',
          timedOut: false,
          aborted: false,
        }
      },
      fetchRegistry: emptyRegistry,
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    try {
      await agents.list()
      const readyStatus = agents.status('claude-code')
      expect(readyStatus.state).toBe('available')
      expect(readyStatus.cli?.installed).toEqual({
        path: launcherPath,
        version: '2.1.348',
        variable: null,
        problem: null,
      })
      expect(readyStatus.cli?.method).toBeNull()
      expect(readyStatus.cli?.update).toBeNull()

      // Even when a newer remote Claude Code version is found, never suggest `<launcher> install`.
      await agents.checkUpdates()
      const afterCheck = agents.status('claude-code')
      expect(afterCheck.cli?.update).toBeNull()
      await expect(agents.updateCli('claude-code')).rejects.toThrow()
      expect(ranUpdates).toEqual([])

      // When the underlying Claude Code behind the launcher is actually outdated (< 2.1.50),
      // block it as too-old using the real runtime version and still never offer `<launcher> install`.
      realClaudeVersion = '2.1.40'
      await agents.check('claude-code')
      const outdatedStatus = agents.status('claude-code')
      expect(outdatedStatus.state).toBe('not-installed')
      expect(outdatedStatus.reason).toEqual({
        kind: 'too-old',
        minimum: '2.1.50',
        installed: '2.1.40',
      })
      expect(outdatedStatus.cli?.installed).toEqual({
        path: launcherPath,
        version: '2.1.40',
        variable: null,
        problem: { kind: 'too-old', minimum: '2.1.50' },
      })
      expect(outdatedStatus.cli?.update).toBeNull()
      await expect(agents.updateCli('claude-code')).rejects.toThrow()
      expect(ranUpdates).toEqual([])
    } finally {
      homedirSpy.mockRestore()
      await agents.stopAll()
    }
  })

  it('keeps too-old blocking and self-update command for an official Claude Code binary at a custom path', async () => {
    if (process.platform === 'win32') return
    const rawRoot = await tempFolder('kettu-claude-official-custom-')
    const root = await realpath(rawRoot)
    const home = path.join(root, 'home')
    const customBin = path.join(root, 'opt', 'claude')
    await mkdir(path.dirname(customBin), { recursive: true })
    await mkdir(home, { recursive: true })
    await writeFile(customBin, '#!/bin/sh\necho "2.1.40 (Claude Code)"\n', 'utf8')
    await chmod(customBin, 0o755)

    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(home)
    const platform = process.platform === 'darwin' ? 'darwin' : 'linux'
    const nodeRuntime = { command: process.execPath, env: {} }

    const cliVersions = new CliVersions({
      platform,
      isDesktopApp: async () => false,
      run: async () => {
        const stdout = '2.1.40 (Claude Code)\n'
        const output = new TextRing(4096)
        output.push(stdout)
        return { code: 0, signal: null, timedOut: false, aborted: false, output, stdout }
      },
    })

    const agents = new AgentManager({
      catalog: [CLAUDE_CODE],
      platform,
      nodeRuntime,
      appVersion: '0.0.0-test',
      env: new EnvironmentService({
        platform,
        nodeRuntime,
        baseEnv: { PATH: '', HOME: home },
        resolve: async ({ baseEnv }) => ({
          env: baseEnv,
          source: 'inherited',
          shell: null,
          durationMs: 0,
          warning: null,
        }),
        probe: async () => ({
          nodeVersion: '22.19.0',
          npmPath: '/usr/local/bin/npm',
          nodePath: process.execPath,
        }),
      }),
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          throw new Error('should not launch real agent')
        },
      },
      settings: () =>
        makeSettings({
          agents: { 'claude-code': { enabled: true, binaryPath: customBin } },
        }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      cliVersions,
      isDesktopApp: async () => false,
      fetchLatest: async () => ({ adapterVersion: '0.3.314', cliVersion: null }),
      fetchProgramLatest: async () => '2.1.349',
      fetchRegistry: emptyRegistry,
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    try {
      await agents.list()
      const status = agents.status('claude-code')
      expect(status.state).toBe('not-installed')
      expect(status.reason).toEqual({
        kind: 'too-old',
        minimum: '2.1.50',
        installed: '2.1.40',
      })
      await vi.waitFor(() => {
        expect(agents.status('claude-code').cli?.update).toEqual({
          version: '2.1.50',
          command: `${customBin} update`,
        })
      })
    } finally {
      homedirSpy.mockRestore()
      await agents.stopAll()
    }
  })
})

describe('Windows Codex npm update lifecycle & WindowsApps app-managed detection (#6413)', () => {
  function makeWinCodexEnv(home: string, npmPath: string | null) {
    const nodeRuntime = { command: 'C:\\Program Files\\nodejs\\node.exe', env: {} }
    return {
      nodeRuntime,
      env: new EnvironmentService({
        platform: 'win32',
        nodeRuntime,
        baseEnv: { PATH: '', USERPROFILE: home },
        resolve: async ({ baseEnv }) => ({
          env: baseEnv,
          source: 'inherited',
          shell: null,
          durationMs: 0,
          warning: null,
        }),
        probe: async () => ({
          nodeVersion: '22.19.0',
          npmPath,
          nodePath: nodeRuntime.command,
        }),
      }),
    }
  }

  function makeFakeCodexDriver() {
    return {
      'codex-app-server': {
        kind: 'process' as const,
        connect: () =>
          ({
            initialize: async (): Promise<AgentInit> => ({
              name: 'codex',
              version: '0.177.0',
              authMethods: [],
              raw: {},
              capabilities: {
                loadSession: true,
                listSessions: true,
                resumeSession: true,
                closeSession: false,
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
            }),
            close: () => {},
          }) as unknown as AgentConnection,
      },
    }
  }

  it('marks WindowsApps MSIX Codex as externally managed and never runs codex.exe update', async () => {
    const root = await tempFolder('kettu-win-codex-msix-')
    const winAppsCodex =
      'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1212.5370.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe'
    const home = 'C:\\Users\\alice'
    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(home)
    const { nodeRuntime, env } = makeWinCodexEnv(home, 'C:\\Program Files\\nodejs\\npm.cmd')
    const ranPrograms: Array<{ program: string; args: readonly string[] }> = []

    const agents = new AgentManager({
      catalog: [CODEX],
      platform: 'win32',
      nodeRuntime,
      appVersion: '0.0.0-test',
      env,
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          throw new Error('should not launch real agent')
        },
      },
      settings: () =>
        makeSettings({
          agents: { codex: { enabled: true, binaryPath: winAppsCodex } },
        }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      detect: async () => ({
        ...availableBinaryDetection(winAppsCodex, ['app-server']),
        cli: { path: winAppsCodex, version: '0.178.0', variable: null, problem: null },
      }),
      fetchLatest: async () => ({ adapterVersion: '0.179.0', cliVersion: null }),
      fetchProgramLatest: async () => '0.179.0',
      runProgram: async (run) => {
        ranPrograms.push({ program: run.program, args: run.args })
        return {
          code: 0,
          signal: null,
          output: new TextRing(1024),
          stdout: '',
          timedOut: false,
          aborted: false,
        }
      },
      fetchRegistry: emptyRegistry,
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    try {
      await agents.list()
      agents.restoreUpdates({
        version: 1,
        agents: {
          codex: {
            latest: null,
            cli: '0.179.0',
            checkedAt: Date.now(),
            attemptedAt: Date.now(),
          },
        },
      })
      await agents.checkUpdates()

      const status = agents.status('codex')
      expect(status.cli?.method).toBeNull()
      expect(status.cli?.checkable).toBe(false)
      expect(status.cli?.update).toBeNull()
      expect(status.cli?.newerVersion).toBeNull()
      await expect(agents.updateCli('codex')).rejects.toThrow()
      expect(ranPrograms).toEqual([])
    } finally {
      homedirSpy.mockRestore()
      await agents.stopAll()
    }
  })

  it('stops an idle running Windows Codex process before npm update and classifies hoisted npm installs', async () => {
    const root = await tempFolder('kettu-win-codex-npm-stop-')
    const home = 'C:\\Users\\alice'
    const npmPrefix = 'C:\\Users\\alice\\AppData\\Roaming\\npm'
    const npmPath = 'C:\\Program Files\\nodejs\\npm.cmd'
    const hoistedCodexExe = `${npmPrefix}\\node_modules\\@openai\\codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe`
    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(home)
    const { nodeRuntime, env } = makeWinCodexEnv(home, npmPath)
    const events: string[] = []
    let currentVersion = '0.177.0'
    let liveCount = 1
    let processStopped = false

    const agents = new AgentManager({
      catalog: [CODEX],
      platform: 'win32',
      nodeRuntime,
      appVersion: '0.0.0-test',
      env,
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          let resolveExit!: (info: ExitInfo) => void
          const exited = new Promise<ExitInfo>((resolve) => {
            resolveExit = resolve
          })
          return {
            pid: 4242,
            startedAt: Date.now(),
            exited,
            get hasExited() {
              return processStopped
            },
            stop: async () => {
              processStopped = true
              events.push('stop-codex')
              const info: ExitInfo = { code: 0, signal: null }
              resolveExit(info)
              return info
            },
            kill: async () => {
              processStopped = true
              resolveExit({ code: 0, signal: 'SIGKILL' })
            },
            transport: {
              kind: 'stdio',
              stdin: new PassThrough(),
              stdout: new PassThrough(),
            },
            child: {} as SpawnedAgent['child'],
          }
        },
      },
      drivers: makeFakeCodexDriver(),
      settings: () => makeSettings({ agents: { codex: { enabled: true } } }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      detect: async () => ({
        ...availableBinaryDetection(hoistedCodexExe, ['app-server']),
        cli: { path: hoistedCodexExe, version: currentVersion, variable: null, problem: null },
      }),
      fetchLatest: async () => ({ adapterVersion: '0.178.0', cliVersion: null }),
      runProgram: async (run) => {
        events.push(`run:${run.program}:${run.args.join(' ')}`)
        expect(processStopped).toBe(true)
        expect(agents.harnessInstalling()).toBe(true)
        currentVersion = '0.178.0'
        return {
          code: 0,
          signal: null,
          output: new TextRing(1024),
          stdout: 'updated\n',
          timedOut: false,
          aborted: false,
        }
      },
      fetchRegistry: emptyRegistry,
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })
    agents.hooks = {
      liveSessions: () => liveCount,
      busySessions: () => 0,
      agentExited: () => {},
      signedIn: () => {},
      accountChanged: async () => {
        events.push('release-idle-sessions')
        liveCount = 0
      },
      optionsKnown: () => false,
      optionsSeen: () => {},
      configChanged: () => {},
    }

    try {
      await agents.list()
      expect(agents.status('codex').cli?.method).toBe('npm')
      await agents.checkUpdates()
      await vi.waitFor(() => {
        expect(agents.status('codex').cli?.update).toEqual({
          version: '0.178.0',
          command: `npm install -g --prefix ${npmPrefix} '@openai/codex@latest'`,
        })
      })

      await agents.ensureReady('codex')
      expect(processStopped).toBe(false)

      await agents.updateCli('codex')
      expect(events[0]).toBe('release-idle-sessions')
      expect(events[1]).toBe('stop-codex')
      expect(events[2]).toContain(npmPath)
      expect(events[2]).toContain('@openai/codex@latest')
      expect(agents.harnessInstalling()).toBe(false)
      expect(agents.status('codex').cli?.update).toBeNull()
    } finally {
      homedirSpy.mockRestore()
      await agents.stopAll()
    }
  })

  it('refuses Windows CLI update while an active busy session holds codex.exe and fails loudly if npm breaks the binary', async () => {
    const root = await tempFolder('kettu-win-codex-busy-')
    const home = 'C:\\Users\\alice'
    const npmPrefix = 'C:\\Users\\alice\\AppData\\Roaming\\npm'
    const npmPath = 'C:\\Program Files\\nodejs\\npm.cmd'
    const codexCmd = `${npmPrefix}\\codex.cmd`
    const codexExe = `${npmPrefix}\\node_modules\\@openai\\codex\\node_modules\\@openai\\codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe`
    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(home)
    const { nodeRuntime, env } = makeWinCodexEnv(home, npmPath)
    let busyCount = 1
    let processStopped = false
    let brokenAfterUpdate = false
    let runCalls = 0

    const agents = new AgentManager({
      catalog: [CODEX],
      platform: 'win32',
      nodeRuntime,
      appVersion: '0.0.0-test',
      env,
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          let resolveExit!: (info: ExitInfo) => void
          const exited = new Promise<ExitInfo>((resolve) => {
            resolveExit = resolve
          })
          return {
            pid: 4243,
            startedAt: Date.now(),
            exited,
            get hasExited() {
              return processStopped
            },
            stop: async () => {
              processStopped = true
              const info: ExitInfo = { code: 0, signal: null }
              resolveExit(info)
              return info
            },
            kill: async () => {
              processStopped = true
              resolveExit({ code: 0, signal: 'SIGKILL' })
            },
            transport: {
              kind: 'stdio',
              stdin: new PassThrough(),
              stdout: new PassThrough(),
            },
            child: {} as SpawnedAgent['child'],
          }
        },
      },
      drivers: makeFakeCodexDriver(),
      settings: () => makeSettings({ agents: { codex: { enabled: true } } }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      detect: async () =>
        brokenAfterUpdate
          ? {
              state: 'not-installed',
              detail: `Codex found ${codexCmd}, a Windows script shim`,
              reason: { kind: 'cannot-run', why: 'windows-shim' },
              cli: {
                path: codexCmd,
                version: null,
                variable: null,
                problem: { kind: 'unsupported', reason: 'windows-shim' },
              },
            }
          : {
              ...availableBinaryDetection(codexExe, ['app-server']),
              cli: { path: codexExe, version: '0.177.0', variable: null, problem: null },
            },
      fetchLatest: async () => ({ adapterVersion: '0.178.0', cliVersion: null }),
      runProgram: async () => {
        runCalls += 1
        // Simulate npm exiting 0 after silently failing to restore optional @openai/codex-win32-x64.
        brokenAfterUpdate = true
        return {
          code: 0,
          signal: null,
          output: new TextRing(1024),
          stdout: '',
          timedOut: false,
          aborted: false,
        }
      },
      fetchRegistry: emptyRegistry,
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })
    agents.hooks = {
      liveSessions: () => busyCount,
      busySessions: () => busyCount,
      agentExited: () => {},
      signedIn: () => {},
      accountChanged: async () => {},
      optionsKnown: () => false,
      optionsSeen: () => {},
      configChanged: () => {},
    }

    try {
      await agents.list()
      await agents.checkUpdates()
      await vi.waitFor(() => {
        expect(agents.status('codex').cli?.update?.version).toBe('0.178.0')
      })
      await agents.ensureReady('codex')

      // Busy session holds codex.exe -> update is refused before touching disk.
      await expect(agents.updateCli('codex')).rejects.toThrow()
      expect(runCalls).toBe(0)
      expect(processStopped).toBe(false)

      // Once idle, update stops codex.exe first; if npm still leaves a broken shim behind,
      // updateCli fails loudly instead of silently reporting success.
      busyCount = 0
      await expect(agents.updateCli('codex')).rejects.toThrow(/Windows script shim/)
      expect(processStopped).toBe(true)
      expect(runCalls).toBe(1)
      expect(agents.status('codex').task?.state).toBe('failed')
      expect(agents.harnessInstalling()).toBe(false)
    } finally {
      homedirSpy.mockRestore()
      await agents.stopAll()
    }
  })
})

describe('CodeBuddy model probing and caching (#6241)', () => {
  it('wires --no-session-persistence through the session router for global and installed CodeBuddy (#6241)', async () => {
    const dir = await tempFolder('kettu-codebuddy-detect-')
    const binDir = path.join(dir, 'homebrew', 'bin')
    await mkdir(binDir, { recursive: true })
    const binaryFile = path.join(binDir, 'codebuddy')
    await writeFile(binaryFile, '#!/bin/sh\necho 2.191.1\n', 'utf8')
    await chmod(binaryFile, 0o755)

    const routerPath = '/kettu/session-router.js'
    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const baseCtx: DetectContext = {
      platform,
      env: { PATH: binDir },
      nodeRuntime: { command: process.execPath, env: {} },
      binaryOverride: null,
      node: { nodeVersion: '22.19.0', npmPath: '/usr/local/bin/npm', nodePath: process.execPath },
      adaptersDir: dir,
      versions: { wanted: '2.189.0', minimum: '2.189.0' },
      sessionRouterPath: routerPath,
      isExecutable: async (file) => file === binaryFile,
      isDesktopApp: async () => false,
      probeCli: async () => ({ version: '2.191.1' }),
    }

    const globalDetected = await detectAgent(CODEBUDDY, baseCtx)
    expect(globalDetected.state).toBe('available')
    if (globalDetected.state === 'available') {
      expect(globalDetected.cli?.version).toBe('2.191.1')
      expect(globalDetected.spec?.args).toEqual([
        routerPath,
        '--session-flag=--no-session-persistence',
        binaryFile,
        '--acp',
      ])
    }

    const installedDetected = await detectAgent(CODEBUDDY, {
      ...baseCtx,
      env: { PATH: '' },
      installed: async () => [
        {
          version: '2.191.1',
          dir: path.join(dir, 'pkg'),
          entry: path.join(dir, 'pkg', 'cli.js'),
          installedAt: 1,
        },
      ],
    })
    expect(installedDetected.state).toBe('available')
    if (installedDetected.state === 'available') {
      expect(installedDetected.spec?.args).toEqual([
        routerPath,
        '--session-flag=--no-session-persistence',
        process.execPath,
        path.join(dir, 'pkg', 'cli.js'),
        '--acp',
      ])
    }
  })

  it('probes, caches, and refreshes CodeBuddy v2.191.1 ACP models on first read, sign-in, and binary upgrade (#6241)', async () => {
    const dir = await tempFolder('kettu-codebuddy-probe-')
    const binDir = path.join(dir, 'bin')
    await mkdir(binDir, { recursive: true })
    const binaryFile = path.join(binDir, 'codebuddy')
    await writeFile(binaryFile, '#!/bin/sh\necho 2.191.1\n', 'utf8')
    await chmod(binaryFile, 0o755)

    let currentVersion = '2.191.1'
    let serverChoices = [
      { value: 'default-model', name: 'Auto' },
      { value: 'fast-model', name: 'Fast' },
    ]
    let currentUser: Record<string, unknown> | null = {
      userId: 'u-1',
      userName: 'dev@example.com',
      userNickname: 'Dev',
    }
    let hiddenProbes = 0
    let removedHidden = 0
    let savedOptions: AgentOptionsFile = { version: 1, agents: {} }
    const optionsFile = {
      file: path.join(dir, 'agent-options.json'),
      load: async () => savedOptions,
      save: (next: AgentOptionsFile) => {
        savedOptions = next
      },
      flush: async () => {},
    } as unknown as JsonFile<AgentOptionsFile>
    const optionsStore = new AgentOptionsStore({
      file: optionsFile,
      changed: () => {},
    })
    await optionsStore.load()

    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const env = new EnvironmentService({
      platform,
      nodeRuntime: { command: process.execPath, env: {} },
      baseEnv: { PATH: binDir, HOME: dir },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({
        nodeVersion: '22.19.0',
        npmPath: '/usr/local/bin/npm',
        nodePath: process.execPath,
      }),
    })

    const agents = new AgentManager({
      catalog: [CODEBUDDY],
      platform,
      nodeRuntime: { command: process.execPath, env: {} },
      appVersion: '0.1.80',
      env,
      diagnostics: new Diagnostics(),
      sessionRouterPath: '/kettu/session-router.js',
      launcher: {
        launch: () => {
          const exited = new Promise<ExitInfo>(() => {})
          return {
            pid: 4242,
            startedAt: Date.now(),
            transport: {
              stream: new PassThrough() as unknown as never,
              close: () => {},
            },
            exited,
            hasExited: false,
            stop: async () => ({ code: 0, signal: null }),
            kill: async () => {},
          } as unknown as SpawnedAgent
        },
      },
      drivers: acpFake({
        kind: 'process',
        connect: () =>
          ({
            closed: new Promise<void>(() => {}),
            isClosed: false,
            unpromptedSessions: true,
            initialize: async (): Promise<AgentInit> => ({
              protocolVersion: 1,
              name: null,
              version: null,
              capabilities: {
                loadSession: true,
                listSessions: false,
                listAllSessions: false,
                resumeSession: false,
                closeSession: true,
                deleteSession: false,
                forkSession: false,
                forkAtMessage: false,
                ownTitles: null,
                logout: false,
                authStatus: false,
                steering: false,
                additionalDirectories: false,
                mcpHttp: true,
                mcpSse: true,
                mcpStdio: true,
                prompt: { image: true, audio: false, embeddedContext: true },
              },
              authMethods: [
                {
                  id: 'external',
                  name: 'Login with Google/Github',
                  type: 'agent',
                  args: [],
                  env: {},
                },
              ],
              raw: {},
            }),
            authenticate: async () => {
              currentUser = {
                userId: 'u-2',
                userName: 'pro@example.com',
                userNickname: 'Pro',
              }
            },
            logout: async () => {},
            close: () => {},
            request: async <T>(method: string): Promise<T> => {
              if (method === '_codebuddy.ai/getUserInfo') {
                return (currentUser ? { userInfo: currentUser } : {}) as T
              }
              throw new Error(`unexpected ${method}`)
            },
            newSession: async (_cwd: string, opts?: SessionOptions) => {
              if (opts?.hidden === 'options') hiddenProbes++
              return {
                sessionId: `cb-hidden-${hiddenProbes}`,
                config: [
                  {
                    id: 'mode',
                    name: 'Permission Mode',
                    category: 'mode' as const,
                    type: 'select' as const,
                    value: 'default',
                    choices: [{ value: 'default', name: 'Always Ask' }],
                  },
                  {
                    id: 'model',
                    name: 'Model',
                    category: 'model' as const,
                    type: 'select' as const,
                    value: serverChoices[0]!.value,
                    choices: [...serverChoices],
                  },
                ],
              }
            },
            closeSession: async () => {},
            removeHidden: async () => {
              removedHidden++
            },
          }) as unknown as AgentConnection,
      }),
      settings: () => makeSettings({ agents: { codebuddy: { enabled: true } } }),
      reportsDir: path.join(dir, 'reports'),
      adaptersDir: dir,
      isDesktopApp: async () => false,
      probeCli: async () => ({ version: currentVersion }),
      timings: { idleMs: 60_000, optionsStaleMs: 6 * 60 * 60_000 },
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    agents.hooks = {
      liveSessions: () => 0,
      activeSessions: () => 0,
      busySessions: () => 0,
      agentExited: () => {},
      signedIn: () => {},
      accountChanged: () => {},
      optionsKnown: (id) => optionsStore.known(id),
      optionsMeta: (id) => {
        const entry = optionsStore.get(id)
        if (!entry) return null
        return {
          observedAt: entry.observedAt,
          configFingerprint: optionsStore.configFingerprint(id),
          hasModelOption: hasModelOption(entry.config),
          config: entry.config,
        }
      },
      optionsFingerprintSeen: (id, fp) => optionsStore.setConfigFingerprint(id, fp),
      optionsSeen: (id, config) => {
        optionsStore.started(id, config)
      },
      configChanged: () => {},
    }

    try {
      // 1. Freshly installed/signed-in CodeBuddy probes & caches models on readFirstOptions.
      await agents.readFirstOptions('codebuddy')
      expect(agents.status('codebuddy').state).toBe('ready')
      expect(agents.status('codebuddy').signIn).toBe('signed-in')
      expect(hiddenProbes).toBe(1)
      expect(removedHidden).toBe(1)
      expect(
        optionsStore
          .get('codebuddy')
          ?.config.find((o) => o.category === 'model')
          ?.choices?.map((c) => c.value),
      ).toEqual(['default-model', 'fast-model'])
      expect(optionsStore.configFingerprint('codebuddy')).toContain('runtime:2.191.1|bin:')
      expect(await agents.hasStaleConfigOptions('codebuddy')).toBe(false)

      // 2. Upgrading the global CodeBuddy binary invalidates the cache and refreshes models.
      currentVersion = '2.191.2'
      serverChoices = [...serverChoices, { value: 'kimi-k2.8-preview', name: 'Kimi-K2.8-Preview' }]
      await writeFile(binaryFile, '#!/bin/sh\necho 2.191.2\n# upgraded\n', 'utf8')
      await agents.check('codebuddy')
      expect(await agents.hasStaleConfigOptions('codebuddy')).toBe(true)
      await agents.readOptions('codebuddy')
      expect(hiddenProbes).toBe(2)
      expect(removedHidden).toBe(2)
      expect(
        optionsStore
          .get('codebuddy')
          ?.config.find((o) => o.category === 'model')
          ?.choices?.map((c) => c.value),
      ).toContain('kimi-k2.8-preview')
      expect(await agents.hasStaleConfigOptions('codebuddy')).toBe(false)

      // 3. Completing authenticate() schedules a fresh model probe automatically.
      serverChoices = [...serverChoices, { value: 'deep-model', name: 'Deep' }]
      agents.authRequired('codebuddy')
      await agents.authenticate('codebuddy', 'external', {
        device: false,
        openLink: () => {},
      })
      await vi.waitFor(() => {
        expect(hiddenProbes).toBe(3)
        expect(
          optionsStore
            .get('codebuddy')
            ?.config.find((o) => o.category === 'model')
            ?.choices?.map((c) => c.value),
        ).toContain('deep-model')
      })

      // 4. Terminal sign-in refreshAccount(..., { afterSignIn: true }) also probes updated models.
      serverChoices = [...serverChoices, { value: 'primary-model', name: 'Primary' }]
      await agents.refreshAccount('codebuddy', { force: true, afterSignIn: true })
      await vi.waitFor(() => {
        expect(hiddenProbes).toBe(4)
        expect(
          optionsStore
            .get('codebuddy')
            ?.config.find((o) => o.category === 'model')
            ?.choices?.map((c) => c.value),
        ).toContain('primary-model')
      })
    } finally {
      await agents.stopAll()
    }
  })
})

describe('agentError quota/rate-limit downgrade (#6675)', () => {
  it('downgrades auth_required errors carrying HTTP 403 quota_exceeded or rate_limit JSON to agent_error', () => {
    const quota = agentError(
      new AgentRequestError(
        'auth_required',
        'API Error: 403 https://gateway.example: {"error":{"code":"group_daily_quota_exceeded","type":"quota_exceeded"}} (HTTP 403)',
      ),
    )
    expect(quota.code).toBe('agent_error')

    const rateLimitData = agentError(
      new AgentRequestError('auth_required', 'HTTP 403 Forbidden', undefined, {
        error: { type: 'rate_limit_error', code: 'rate_limit_exceeded' },
      }),
    )
    expect(rateLimitData.code).toBe('agent_error')

    const genuineAuth = agentError(
      new AgentRequestError('auth_required', 'Failed to authenticate. API Error: 401'),
    )
    expect(genuineAuth.code).toBe('auth_required')

    const contentRestricted = agentError(
      new AgentRequestError('auth_required', 'HTTP 403 Forbidden', undefined, {
        error: { code: 'content_policy_violation', message: 'Request blocked by content policy' },
      }),
    )
    expect(contentRestricted.code).toBe('agent_error')

    const concurrencyLimited = agentError(
      new AgentRequestError(
        'auth_required',
        'HTTP 403: Too many concurrent requests for this API key (limit: 2)',
      ),
    )
    expect(concurrencyLimited.code).toBe('agent_error')
  })
})

describe('Devin cold-start model discovery (#6684)', () => {
  it('probes and caches cold-start Devin models on Windows .cmd shims and handles signed-out or unsupported CLIs (#6684)', async () => {
    const dir = await tempFolder('kettu-devin-cold-start-')
    const npmDir = path.join(dir, 'AppData', 'Roaming', 'npm')
    await mkdir(npmDir, { recursive: true })
    const devinCmd = path.join(npmDir, 'devin.cmd')
    await writeFile(
      devinCmd,
      '@echo off\r\nnode "%~dp0\\node_modules\\devin\\bin\\devin.js" %*\r\n',
      'utf8',
    )

    let currentVersion = '3000.17.21'
    let serverChoices = [
      { value: 'swe-2-1-max', name: 'SWE-2.1 Max' },
      { value: 'gpt-6-3-astra-medium', name: 'GPT-6.3 Astra' },
    ]
    let unprompted = true
    let launches = 0
    let hiddenProbes = 0
    let removedHidden = 0
    let releaseFirstProbe: (() => void) | null = null

    const createHarness = async (options?: {
      blockFirstProbe?: boolean
      initialChoices?: Array<{ value: string; name: string }>
      unprompted?: boolean
      cliVersion?: string | null
    }) => {
      serverChoices = options?.initialChoices ?? [
        { value: 'swe-2-1-max', name: 'SWE-2.1 Max' },
        { value: 'gpt-6-3-astra-medium', name: 'GPT-6.3 Astra' },
      ]
      unprompted = options?.unprompted ?? true
      launches = 0
      hiddenProbes = 0
      removedHidden = 0
      releaseFirstProbe = null

      let savedOptions: AgentOptionsFile = { version: 1, agents: {} }
      const optionsFile = {
        file: path.join(dir, `agent-options-${Math.random().toString(36).slice(2)}.json`),
        load: async () => savedOptions,
        save: (next: AgentOptionsFile) => {
          savedOptions = structuredClone(next)
        },
        flush: async () => {},
      } as unknown as JsonFile<AgentOptionsFile>
      const optionsStore = new AgentOptionsStore({
        file: optionsFile,
        changed: () => {},
      })
      await optionsStore.load()

      const env = new EnvironmentService({
        platform: 'win32',
        nodeRuntime: { command: process.execPath, env: {} },
        baseEnv: { PATH: npmDir, APPDATA: path.join(dir, 'AppData', 'Roaming'), USERPROFILE: dir },
        resolve: async ({ baseEnv }) => ({
          env: baseEnv,
          source: 'inherited',
          shell: null,
          durationMs: 0,
          warning: null,
        }),
        probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
      })

      const agents = new AgentManager({
        catalog: [DEVIN],
        platform: 'win32',
        nodeRuntime: { command: process.execPath, env: {} },
        appVersion: '0.1.82',
        env,
        diagnostics: new Diagnostics(),
        detect: async () => ({
          state: 'available',
          spec: {
            command: devinCmd,
            args: ['acp'],
            env: {},
            shell: true,
            display: { command: devinCmd, args: ['acp'], env: {} },
          },
          adapter: null,
          ...(options?.cliVersion !== null
            ? {
                cli: {
                  path: devinCmd,
                  version: options?.cliVersion ?? currentVersion,
                  variable: null,
                  problem: null,
                },
              }
            : {}),
        }),
        launcher: {
          launch: (): SpawnedAgent => {
            launches++
            let resolveExited!: (info: ExitInfo) => void
            let exitedFlag = false
            const exited = new Promise<ExitInfo>((resolve) => {
              resolveExited = resolve
            })
            const finish = (): void => {
              if (exitedFlag) return
              exitedFlag = true
              resolveExited({ code: 0, signal: null })
            }
            return {
              transport: {
                kind: 'stdio',
                stdin: new PassThrough(),
                stdout: new PassThrough(),
              },
              child: {} as SpawnedAgent['child'],
              pid: 9400 + launches,
              startedAt: Date.now(),
              exited,
              get hasExited() {
                return exitedFlag
              },
              stop: async () => {
                finish()
                return exited
              },
              kill: async () => finish(),
            }
          },
        },
        drivers: {
          acp: {
            kind: 'process',
            connect: () =>
              ({
                unpromptedSessions: unprompted,
                hiddenSessions: false,
                initialize: async (): Promise<AgentInit> => ({
                  protocolVersion: 1,
                  name: 'Devin Agent',
                  version: currentVersion,
                  capabilities: {
                    loadSession: true,
                    listSessions: true,
                    listAllSessions: true,
                    resumeSession: false,
                    closeSession: true,
                    deleteSession: unprompted,
                    forkSession: false,
                    forkAtMessage: false,
                    ownTitles: null,
                    logout: false,
                    authStatus: false,
                    steering: false,
                    additionalDirectories: true,
                    mcpHttp: true,
                    mcpSse: true,
                    mcpStdio: true,
                    prompt: { image: true, audio: false, embeddedContext: true },
                  },
                  authMethods: [
                    {
                      id: 'devin-browser',
                      name: 'Log in with browser',
                      type: 'agent',
                      args: [],
                      env: {},
                    },
                  ],
                  raw: {},
                }),
                authenticate: async () => {
                  serverChoices = [
                    { value: 'swe-2-1-max', name: 'SWE-2.1 Max' },
                    { value: 'gpt-6-3-astra-medium', name: 'GPT-6.3 Astra' },
                  ]
                },
                newSession: async (_cwd: string, opts?: SessionOptions) => {
                  if (opts?.hidden === 'options') hiddenProbes++
                  if (options?.blockFirstProbe && hiddenProbes === 1) {
                    await new Promise<void>((resolve) => {
                      releaseFirstProbe = resolve
                    })
                  }
                  return {
                    sessionId: `devin-cold-${hiddenProbes}`,
                    config: [
                      {
                        id: 'mode',
                        name: 'Session Mode',
                        category: 'mode' as const,
                        type: 'select' as const,
                        value: 'accept-edits',
                        choices: [{ value: 'accept-edits', name: 'Code' }],
                      },
                      {
                        id: 'model',
                        name: 'Model',
                        category: 'model' as const,
                        type: 'select' as const,
                        value: serverChoices[0]?.value ?? '',
                        choices: [...serverChoices],
                      },
                    ],
                  }
                },
                loadSession: async () => ({ config: [] }),
                listSessions: async () => ({ sessions: [], nextCursor: null }),
                prompt: async () => ({ stopReason: 'end_turn', tokens: null, models: [] }),
                cancel: async () => {},
                setConfigOption: async () => [],
                closeSession: async () => {},
                deleteSession: async () => {},
                removeHidden: async () => {
                  removedHidden++
                },
                register: () => () => {},
                close: () => {},
                isClosed: false,
              }) as unknown as AgentConnection,
          },
        },
        settings: () => makeSettings({ agents: { devin: { enabled: true } } }),
        reportsDir: path.join(dir, 'reports'),
        adaptersDir: dir,
        probeCli: async () => ({ version: currentVersion }),
        timings: { idleMs: 60_000, optionsStaleMs: 6 * 60 * 60_000, optionsStaleRetryMs: 60_000 },
        status: () => {},
        processes: () => {},
        authCommands: () => {},
      })

      agents.hooks = {
        liveSessions: () => 0,
        activeSessions: () => 0,
        busySessions: () => 0,
        agentExited: () => {},
        signedIn: () => {},
        accountChanged: () => {},
        optionsKnown: (id) => optionsStore.known(id),
        optionsMeta: (id) => {
          const entry = optionsStore.get(id)
          if (!entry) return null
          return {
            observedAt: entry.observedAt,
            configFingerprint: optionsStore.configFingerprint(id),
            hasModelOption: hasModelOption(entry.config),
            config: entry.config,
          }
        },
        optionsFingerprintSeen: (id, fp) => {
          optionsStore.setConfigFingerprint(id, fp)
        },
        optionsSeen: (id, config) => {
          optionsStore.started(id, config)
        },
        configChanged: () => {},
      }

      return { agents, optionsStore }
    }

    // 1. Cold start on Windows devin.cmd: never cached yet, coalesces concurrent readOptions + readFirstOptions.
    const cold = await createHarness({ blockFirstProbe: true })
    try {
      await cold.agents.detectAll()
      expect(cold.optionsStore.get('devin')).toBeNull()
      expect(await cold.agents.hasStaleConfigOptions('devin')).toBe(true)

      const bgRead = cold.agents.readOptions('devin')
      await vi.waitFor(() => {
        expect(releaseFirstProbe).not.toBeNull()
      })
      const firstRead = cold.agents.readFirstOptions('devin')
      releaseFirstProbe!()
      await Promise.all([bgRead, firstRead])

      expect(launches).toBe(1)
      expect(hiddenProbes).toBe(1)
      expect(removedHidden).toBe(1)
      expect(
        cold.optionsStore
          .get('devin')
          ?.config.find((o) => o.category === 'model')
          ?.choices?.map((c) => c.value),
      ).toEqual(['swe-2-1-max', 'gpt-6-3-astra-medium'])
      expect(cold.optionsStore.configFingerprint('devin')).toContain('runtime:3000.17.21|bin:')
      expect(cold.optionsStore.configFingerprint('devin')).toContain('devin.cmd')
      expect(await cold.agents.hasStaleConfigOptions('devin')).toBe(false)

      // Once cached and stopped, readOptions() does not respawn Devin while fresh.
      await cold.agents.stop('devin')
      await cold.agents.readOptions('devin')
      expect(launches).toBe(1)
    } finally {
      await cold.agents.stopAll()
    }

    // 2. Signed-out cold start returns empty choices: keeps cache clean, throttles retries, and recovers on sign-in.
    const signedOut = await createHarness({ initialChoices: [] })
    try {
      await signedOut.agents.detectAll()
      expect(await signedOut.agents.hasStaleConfigOptions('devin')).toBe(true)

      await signedOut.agents.readOptions('devin')
      expect(launches).toBe(1)
      expect(hiddenProbes).toBe(1)
      expect(removedHidden).toBe(1)
      expect(signedOut.optionsStore.get('devin')).toBeNull()
      expect(signedOut.optionsStore.configFingerprint('devin')).toBeNull()
      expect(signedOut.agents.status('devin').signIn).toBe('unknown')

      // Throttled while still signed out.
      expect(await signedOut.agents.hasStaleConfigOptions('devin')).toBe(false)
      await signedOut.agents.stop('devin')
      await signedOut.agents.readOptions('devin')
      expect(launches).toBe(1)

      // Completing browser authenticate() clears throttle and probes & caches the real model catalog.
      await signedOut.agents.authenticate('devin', 'devin-browser', {
        device: false,
        openLink: () => {},
      })
      await vi.waitFor(() => {
        expect(hiddenProbes).toBe(2)
        expect(
          signedOut.optionsStore
            .get('devin')
            ?.config.find((o) => o.category === 'model')
            ?.choices?.map((c) => c.value),
        ).toEqual(['swe-2-1-max', 'gpt-6-3-astra-medium'])
      })
      expect(await signedOut.agents.hasStaleConfigOptions('devin')).toBe(false)
    } finally {
      await signedOut.agents.stopAll()
    }

    // 2b. Terminal login followed by refreshAccount(..., { force: true, afterSignIn: true }) clears throttle and caches models.
    const terminalLogin = await createHarness({ initialChoices: [] })
    try {
      await terminalLogin.agents.detectAll()
      await terminalLogin.agents.readOptions('devin')
      expect(terminalLogin.optionsStore.get('devin')).toBeNull()
      expect(await terminalLogin.agents.hasStaleConfigOptions('devin')).toBe(false)

      await terminalLogin.agents.stop('devin')
      // What the login stores; its usage is never asked, since the server is not Devin's own.
      const stored = path.join(dir, 'AppData', 'Roaming', 'devin', 'credentials.toml')
      await mkdir(path.dirname(stored), { recursive: true })
      await writeFile(
        stored,
        'windsurf_api_key = "fake-key"\napi_server_url = "https://devin.example"\n',
      )
      serverChoices = [{ value: 'swe-2-1-pro', name: 'SWE-2.1 Pro' }]
      await terminalLogin.agents.refreshAccount('devin', { force: true, afterSignIn: true })
      await vi.waitFor(() => {
        expect(
          terminalLogin.optionsStore
            .get('devin')
            ?.config.find((o) => o.category === 'model')
            ?.choices?.map((c) => c.value),
        ).toEqual(['swe-2-1-pro'])
      })
      expect(await terminalLogin.agents.hasStaleConfigOptions('devin')).toBe(false)
    } finally {
      await terminalLogin.agents.stopAll()
    }

    // 3. Older Devin CLI without sessionCapabilities.delete does not repeatedly respawn on cold start.
    currentVersion = '3000.13.4'
    const unsupported = await createHarness({ unprompted: false, cliVersion: null })
    try {
      await unsupported.agents.detectAll()
      expect(await unsupported.agents.hasStaleConfigOptions('devin')).toBe(true)

      await unsupported.agents.readOptions('devin')
      expect(launches).toBe(1)
      expect(hiddenProbes).toBe(0)
      expect(await unsupported.agents.hasStaleConfigOptions('devin')).toBe(false)

      await unsupported.agents.stop('devin')
      expect(await unsupported.agents.hasStaleConfigOptions('devin')).toBe(false)
      await unsupported.agents.readOptions('devin')
      expect(launches).toBe(1)
    } finally {
      await unsupported.agents.stopAll()
    }
  })
})

describe('AgentManager officialDisabled limit clearing (#6702)', () => {
  it('clears cached limits, errors, resets, and persisted agents.json when official source is disabled', async () => {
    let officialDisabled = false
    const detect = vi.fn(async (): Promise<Detection> => ({
      state: 'not-installed',
      detail: 'missing',
      reason: { kind: 'not-installed' },
    }))
    const { agents, emitted, rememberedSnapshots } = await createManager({
      catalog: [CODEX],
      settings: () => makeSettings(),
      detect,
      isOfficialDisabled: (agentId) => agentId === 'codex' && officialDisabled,
    })

    const staleLimit = {
      window: 'seven_day',
      label: 'Weekly',
      usedPercent: 95,
      resetsAt: 1_770_600_000_000,
      state: 'warning' as const,
      observedAt: 1_770_000_000_000,
    }
    agents.restore({
      version: 1,
      agents: {
        codex: {
          account: { kind: 'account', label: 'ChatGPT Plus', email: 'user@example.com' },
          limits: [staleLimit],
        },
      },
    })

    // Seed internal limitsError, resets, and balances as well to verify complete cleanup.
    const slot = (
      agents as unknown as {
        slots: Map<
          AgentId,
          {
            limitsReadAt: number
            limitsError: string | null
            limitsErrorAction: { kind: 'verify-account'; url: string } | null
            resets: { count: number; each: null; observedAt: number } | null
            resetsError: 'failed' | null
            resetsReadAt: number
            balances: { label: string; amount: number; currency: string }[]
          }
        >
      }
    ).slots.get('codex')!
    slot.limitsReadAt = 1_770_000_000_000
    slot.limitsError = 'rate limit poll failed'
    slot.limitsErrorAction = { kind: 'verify-account', url: 'https://example.com/verify' }
    slot.resets = { count: 2, each: null, observedAt: 1_770_000_000_000 }
    slot.resetsError = 'failed'
    slot.resetsReadAt = 1_770_000_000_000
    slot.balances = [{ label: 'Credits', amount: 12, currency: 'USD' }]

    expect(agents.status('codex').limits).toEqual([staleLimit])
    expect(agents.limitsOf('codex')).toEqual([staleLimit])
    expect(agents.cachedUsageLimits('codex')).toHaveLength(1)

    emitted.length = 0
    rememberedSnapshots.length = 0

    // Disabling the official source clears cached official limits in memory and persisted state.
    officialDisabled = true
    agents.officialDisabledChanged('codex', true)

    const disabledStatus = agents.status('codex')
    expect(disabledStatus.officialDisabled).toBe(true)
    expect(disabledStatus.limits).toEqual([])
    expect(disabledStatus.limitsError).toBeUndefined()
    expect(disabledStatus.limitsErrorAction).toBeUndefined()
    expect(disabledStatus.resets).toBeUndefined()
    expect(disabledStatus.resetsError).toBeUndefined()
    expect(disabledStatus.balances).toBeUndefined()
    expect(disabledStatus.account).toEqual({
      kind: 'account',
      label: 'ChatGPT Plus',
      email: 'user@example.com',
    })

    expect(slot.limitsReadAt).toBe(0)
    expect(slot.limitsError).toBeNull()
    expect(slot.limitsErrorAction).toBeNull()
    expect(slot.resets).toBeNull()
    expect(slot.resetsError).toBeNull()
    expect(slot.resetsReadAt).toBe(0)
    expect(slot.balances).toEqual([])

    expect(agents.limitsOf('codex')).toEqual([])
    expect(agents.cachedUsageLimits()).toEqual([])
    expect(agents.cachedUsageLimits('codex')).toEqual([])
    expect(emitted.at(-1)).toMatchObject({
      id: 'codex',
      officialDisabled: true,
      limits: [],
    })
    expect(rememberedSnapshots.at(-1)?.agents.codex?.limits).toEqual([])

    // Live limit updates and forced/background refreshes stay ignored while officialDisabled is true.
    agents.setLimit('codex', staleLimit)
    agents.allowLimits('codex')
    agents.setExtraUsage('codex', true)
    await agents.refreshLimits('codex')
    await agents.refreshLimits('codex', { force: true })
    expect(detect).not.toHaveBeenCalled()
    expect(agents.status('codex').limits).toEqual([])
    expect(agents.limitsOf('codex')).toEqual([])

    // Re-enabling official source clears the flag on status and allows fresh limit recording.
    emitted.length = 0
    officialDisabled = false
    agents.officialDisabledChanged('codex', false)
    expect(agents.status('codex').officialDisabled).toBeUndefined()
    expect(emitted.at(-1)?.officialDisabled).toBeUndefined()

    agents.setLimit('codex', { ...staleLimit, usedPercent: 12 })
    expect(agents.status('codex').limits.map((l) => l.usedPercent)).toEqual([12])
  })

  it('prunes stale persisted official limits on restore when officialDisabled is already enabled', async () => {
    const { agents, rememberedSnapshots } = await createManager({
      catalog: [CODEX],
      settings: () => makeSettings(),
      detect: async () => ({
        state: 'not-installed',
        detail: 'missing',
        reason: { kind: 'not-installed' },
      }),
      isOfficialDisabled: (agentId) => agentId === 'codex',
    })

    agents.restore({
      version: 1,
      agents: {
        codex: {
          account: { kind: 'account', label: 'ChatGPT Plus', email: 'user@example.com' },
          limits: [
            {
              window: 'seven_day',
              label: 'Weekly',
              usedPercent: 95,
              resetsAt: 1_770_600_000_000,
              state: 'warning',
              observedAt: 1_770_000_000_000,
            },
          ],
        },
      },
    })

    expect(agents.status('codex')).toMatchObject({
      officialDisabled: true,
      limits: [],
      account: { kind: 'account', label: 'ChatGPT Plus', email: 'user@example.com' },
    })
    expect(agents.limitsOf('codex')).toEqual([])
    expect(agents.cachedUsageLimits()).toEqual([])
    expect(rememberedSnapshots.at(-1)?.agents.codex?.limits).toEqual([])
  })

  it('tracks hasUsableProvider on AgentStatus and refreshes status on provider changes (#6793)', async () => {
    let officialDisabled = true
    let usableBound = false
    const { agents, emitted } = await createManager({
      catalog: [PI],
      settings: () => makeSettings(),
      detect: async () => ({
        state: 'not-installed',
        detail: 'missing',
        reason: { kind: 'not-installed' },
      }),
      isOfficialDisabled: (agentId) => agentId === 'pi' && officialDisabled,
      hasUsableBoundProvider: (agentId) => agentId === 'pi' && usableBound,
    })

    expect(agents.status('pi').officialDisabled).toBe(true)
    expect(agents.status('pi').hasUsableProvider).toBeUndefined()
    expect(await agents.hasStaleConfigOptions('pi')).toBe(false)

    emitted.length = 0
    usableBound = true
    agents.refreshProviderStates()
    expect(agents.status('pi').hasUsableProvider).toBe(true)
    expect(emitted.at(-1)?.hasUsableProvider).toBe(true)

    emitted.length = 0
    usableBound = false
    agents.refreshProviderStates('pi')
    expect(agents.status('pi').hasUsableProvider).toBeUndefined()
    expect(emitted.at(-1)?.hasUsableProvider).toBeUndefined()
    officialDisabled = false
    agents.officialDisabledChanged('pi', false)
    expect(agents.status('pi').officialDisabled).toBeUndefined()
  })

  it('emits updated disabled and officialDisabled status transitions immediately (#6726)', async () => {
    let currentSettings = makeSettings({ defaultAgent: 'claude-code' })
    let officialDisabled = false
    let usableBound = true
    const { agents, emitted } = await createManager({
      catalog: [CLAUDE_CODE],
      settings: () => currentSettings,
      detect: async () => ({
        state: 'not-installed',
        detail: 'missing',
        reason: { kind: 'not-installed' },
      }),
      isOfficialDisabled: (agentId) => agentId === 'claude-code' && officialDisabled,
      hasUsableBoundProvider: (agentId) => agentId === 'claude-code' && usableBound,
    })

    expect(agents.status('claude-code')).toMatchObject({
      disabled: false,
      hasUsableProvider: true,
    })
    expect(agents.status('claude-code').officialDisabled).toBeUndefined()

    // Toggle official source off -> immediately reflected on emitted AgentStatus.
    emitted.length = 0
    officialDisabled = true
    agents.officialDisabledChanged('claude-code', true)
    expect(agents.status('claude-code')).toMatchObject({
      officialDisabled: true,
      hasUsableProvider: true,
    })
    expect(emitted.at(-1)).toMatchObject({
      id: 'claude-code',
      officialDisabled: true,
      hasUsableProvider: true,
    })

    // Remove usable bound provider while official stays off -> hasUsableProvider clears immediately.
    emitted.length = 0
    usableBound = false
    agents.refreshProviderStates('claude-code')
    expect(agents.status('claude-code').officialDisabled).toBe(true)
    expect(agents.status('claude-code').hasUsableProvider).toBeUndefined()
    expect(emitted.at(-1)?.hasUsableProvider).toBeUndefined()

    // Toggle official source back on -> officialDisabled clears immediately.
    emitted.length = 0
    officialDisabled = false
    agents.officialDisabledChanged('claude-code', false)
    expect(agents.status('claude-code').officialDisabled).toBeUndefined()
    expect(emitted.at(-1)?.officialDisabled).toBeUndefined()

    // Disable agent via settingsChanged -> disabled flips true and emits immediately.
    emitted.length = 0
    const prevSettings = currentSettings
    currentSettings = makeSettings({
      defaultAgent: 'claude-code',
      disabledAgents: ['claude-code'],
    })
    await agents.settingsChanged(prevSettings, currentSettings)
    expect(agents.status('claude-code').disabled).toBe(true)
    expect(emitted.at(-1)).toMatchObject({ id: 'claude-code', disabled: true })

    // Re-enable agent via settingsChanged -> disabled flips back to false and emits immediately.
    emitted.length = 0
    const disabledSettings = currentSettings
    currentSettings = makeSettings({ defaultAgent: 'claude-code', disabledAgents: [] })
    await agents.settingsChanged(disabledSettings, currentSettings)
    expect(agents.status('claude-code').disabled).toBe(false)
    expect(emitted.at(-1)).toMatchObject({ id: 'claude-code', disabled: false })
  })

  it('tracks Codex credit-overage extraUsage across successful turns, rolling updates, and limit rejections (#6812)', async () => {
    const { agents } = await createManager({
      catalog: [CODEX],
      settings: () => makeSettings(),
      detect: async () => ({
        state: 'not-installed',
        detail: 'missing',
        reason: { kind: 'not-installed' },
      }),
    })

    const baseNow = 1_800_000_000_000
    const nextWeek = baseNow + 5 * 24 * 60 * 60 * 1000
    const slot = (
      agents as unknown as {
        slots: Map<
          string,
          {
            account: AgentAccount | null
            balances: ProviderBalance[]
            codexCreditsState: 'unknown' | 'available' | 'unavailable'
            codexCreditsObservedAt: number
          }
        >
      }
    ).slots.get('codex')!
    slot.account = { kind: 'account', label: 'ChatGPT Pro 200', email: 'pro@example.com' }
    slot.balances = [{ label: 'Balance', amount: 120, currency: 'credits' }]
    slot.codexCreditsState = 'available'
    slot.codexCreditsObservedAt = baseNow

    const weeklyLimit: PlanLimit = {
      window: 'seven_day',
      label: 'Weekly',
      usedPercent: 100,
      resetsAt: nextWeek,
      state: 'reached',
      observedAt: baseNow,
    }
    const sparkLimit: PlanLimit = {
      window: 'gpt_5_3_codex_spark_seven_day',
      label: 'Weekly · GPT-5.3-Codex-Spark',
      usedPercent: 100,
      resetsAt: nextWeek,
      state: 'reached',
      observedAt: baseNow,
    }
    agents.setLimit('codex', weeklyLimit)
    agents.setLimit('codex', sparkLimit)
    expect(agents.status('codex').limits.every((l) => !l.extraUsage)).toBe(true)

    // 1. Successful official turn on gpt-5.4 covers the matching weekly pool without touching unrelated spark pool.
    const modelOption: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'gpt-5.4',
      choices: [
        { value: 'gpt-5.4', name: 'GPT-5.4' },
        { value: 'gpt-5.3-codex-spark', name: 'GPT-5.3-Codex-Spark' },
      ],
    }
    agents.noteCodexTurnSucceeded('codex', {
      model: modelOption,
      turnStartedAt: baseNow + 1_000,
      now: baseNow + 5_000,
    })
    const afterTurn = agents.status('codex').limits
    expect(afterTurn.find((l) => l.window === 'seven_day')).toMatchObject({
      state: 'reached',
      extraUsage: true,
      observedAt: baseNow + 5_000,
    })
    expect(
      afterTurn.find((l) => l.window === 'gpt_5_3_codex_spark_seven_day')?.extraUsage,
    ).toBeUndefined()

    // 2. Subsequent rolling account/rateLimits/updated for the same exhausted period preserves extraUsage.
    agents.setLimit('codex', {
      ...weeklyLimit,
      observedAt: baseNow + 10_000,
    })
    expect(agents.status('codex').limits.find((l) => l.window === 'seven_day')?.extraUsage).toBe(
      true,
    )

    // 3. Backend rejecting a turn revokes extraUsage and bumps observedAt.
    agents.noteLimitRejected('codex', baseNow + 15_000)
    const afterReject = agents.status('codex').limits.find((l) => l.window === 'seven_day')
    expect(afterReject?.extraUsage).toBeUndefined()
    expect(afterReject?.observedAt).toBe(baseNow + 15_000)

    // 4. If credits became freshly unavailable during the turn itself, turn completion must NOT re-enable extraUsage.
    slot.balances = []
    slot.codexCreditsState = 'unavailable'
    slot.codexCreditsObservedAt = baseNow + 21_000
    agents.noteCodexTurnSucceeded('codex', {
      model: modelOption,
      turnStartedAt: baseNow + 20_000,
      now: baseNow + 25_000,
    })
    expect(
      agents.status('codex').limits.find((l) => l.window === 'seven_day')?.extraUsage,
    ).toBeUndefined()

    // 5. Once weekly window recovers (<100%), extraUsage does not carry over.
    slot.codexCreditsState = 'available'
    agents.noteCodexTurnSucceeded('codex', {
      model: modelOption,
      turnStartedAt: baseNow + 26_000,
      now: baseNow + 28_000,
    })
    expect(agents.status('codex').limits.find((l) => l.window === 'seven_day')?.extraUsage).toBe(
      true,
    )
    agents.setLimit('codex', {
      window: 'seven_day',
      label: 'Weekly',
      usedPercent: 3,
      resetsAt: nextWeek + 7 * 24 * 60 * 60 * 1000,
      state: 'ok',
      observedAt: baseNow + 30_000,
    })
    const recovered = agents.status('codex').limits.find((l) => l.window === 'seven_day')
    expect(recovered).toMatchObject({ usedPercent: 3, state: 'ok' })
    expect(recovered?.extraUsage).toBeUndefined()
  })

  it('covers used-up Cursor windows by on-demand spending until Cursor refuses a turn (#9071)', async () => {
    const { agents } = await createManager({
      catalog: [CURSOR],
      settings: () => makeSettings(),
      detect: async () => ({
        state: 'not-installed',
        detail: 'missing',
        reason: { kind: 'not-installed' },
      }),
    })
    const start = Date.now()
    const inner = agents as unknown as {
      slots: Map<string, unknown>
      usageLimits: { applyVendorUsage(slot: unknown, usage: VendorUsage, now: number): void }
    }
    const read = (at: number, spendLimitUsage?: object, apiPercentUsed = 100) =>
      inner.usageLimits.applyVendorUsage(
        inner.slots.get('cursor'),
        parseCursorUsage(
          {
            billingCycleEnd: String(start + 5 * 86_400_000),
            planUsage: { autoPercentUsed: 100, apiPercentUsed, totalPercentUsed: 60 },
            ...(spendLimitUsage ? { spendLimitUsage } : {}),
            autoBucketModels: ['default', 'composer-2'],
          },
          { planInfo: { planName: 'Team' } },
          at,
        )!,
        at,
      )
    const covered = () =>
      agents
        .status('cursor')
        .limits.filter((limit) => limit.extraUsage)
        .map((limit) => limit.window)
    const turn = (value: string, turnStartedAt: number) =>
      agents.noteCursorTurnSucceeded('cursor', {
        model: { id: 'model', name: 'Model', category: 'model', type: 'select', value },
        turnStartedAt,
        now: turnStartedAt + 500,
      })

    // Zero and missing budgets say nothing, nor does a turn that began before the limit was hit.
    read(start)
    read(start + 1, { individualLimit: 0, pooledLimit: '0', pooledRemaining: '0' })
    read(start + 2, { individualLimit: 5000, individualUsed: 5000 })
    turn('gpt-5.4', start - 1000)
    expect(covered()).toEqual([])

    // An answered turn covers only the pool its model counts in.
    turn('composer-2-fast', start + 1000)
    expect(covered()).toEqual([])
    turn('gpt-5.4', start + 1000)
    expect(covered()).toEqual(['other_models'])
    read(start + 2000)
    expect(covered()).toEqual(['other_models'])

    // Money left covers both; a spent team pool stops a member whose own limit is not reached.
    agents.noteLimitRejected('cursor', start + 3000)
    expect(covered()).toEqual([])
    read(start + 4000, {
      individualLimit: 5000,
      individualRemaining: 900,
      pooledLimit: '9000',
      pooledRemaining: '0',
    })
    expect(covered()).toEqual([])
    turn('gpt-5.4', start + 5000)
    read(start + 6000, { individualLimit: 5000, individualRemaining: 900 })
    expect(covered()).toEqual(['auto', 'other_models'])

    // After a refusal the same money left proves nothing; more of it does.
    agents.noteLimitRejected('cursor', start + 7000)
    read(start + 8000, { individualLimit: 5000, individualRemaining: 900 })
    expect(covered()).toEqual([])
    read(start + 9000, { individualLimit: 9000, individualRemaining: 4900 })
    expect(covered()).toEqual(['auto', 'other_models'])
    read(start + 10_000, undefined, 3)
    expect(covered()).toEqual(['auto'])

    // Cursor ends a refused prompt normally, with the refusal as the end of the reply.
    expect(cursorTurnOutcome('Done.')).toBe('answered')
    expect(cursorTurnOutcome('Looking.\n\nUpgrade your plan to continue')).toBe('limited')
    expect(cursorTurnOutcome('\n\nAdd a payment method to continue')).toBe('limited')
    expect(cursorTurnOutcome("\n\nError: You've hit your usage limit")).toBe('limited')
    expect(cursorTurnOutcome('\n\nError: read ECONNRESET')).toBe('unclear')
    expect(cursorTurnOutcome('\n\nPlease sign in to continue')).toBe('unclear')
    expect(cursorTurnOutcome(null)).toBe('unclear')
  })

  it('detects Homebrew claude-code@latest cask for version check, update, and uninstall (#6829)', async () => {
    if (process.platform === 'win32') return
    const rawRoot = await tempFolder('kettu-claude-brew-latest-')
    const root = await realpath(rawRoot)
    const home = path.join(root, 'home')
    const binDir = path.join(root, 'homebrew', 'bin')
    const caskBin = path.join(
      root,
      'homebrew',
      'Caskroom',
      'claude-code@latest',
      '2.1.350',
      'claude',
    )
    const symlinkBin = path.join(binDir, 'claude')
    const brewBin = path.join(binDir, 'brew')
    await mkdir(path.dirname(caskBin), { recursive: true })
    await mkdir(binDir, { recursive: true })
    await mkdir(home, { recursive: true })
    await writeFile(caskBin, '#!/bin/sh\necho "2.1.350 (Claude Code)"\n', 'utf8')
    await chmod(caskBin, 0o755)
    await symlink(caskBin, symlinkBin)
    await writeFile(brewBin, '#!/bin/sh\nexit 0\n', 'utf8')
    await chmod(brewBin, 0o755)

    const nodeRuntime = { command: process.execPath, env: {} }
    let installedVersion = '2.1.350'
    const brewCalls: { program: string; args: readonly string[] }[] = []

    const cliVersions = new CliVersions({
      platform: 'darwin',
      isDesktopApp: async () => false,
      run: async () => ({
        code: 0,
        signal: null,
        output: new TextRing(1024),
        stdout: `${installedVersion} (Claude Code)\n`,
        timedOut: false,
        aborted: false,
      }),
    })

    const agents = new AgentManager({
      catalog: [CLAUDE_CODE],
      platform: 'darwin',
      nodeRuntime,
      appVersion: '0.0.0-test',
      env: new EnvironmentService({
        platform: 'darwin',
        nodeRuntime,
        baseEnv: { PATH: binDir, HOME: home },
        resolve: async ({ baseEnv }) => ({
          env: baseEnv,
          source: 'inherited',
          shell: null,
          durationMs: 0,
          warning: null,
        }),
        probe: async () => ({
          nodeVersion: '22.19.0',
          npmPath: '/usr/local/bin/npm',
          nodePath: process.execPath,
        }),
      }),
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          throw new Error('should not launch real agent')
        },
      },
      settings: () => makeSettings({ agents: { 'claude-code': { enabled: true } } }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      cliVersions,
      isDesktopApp: async () => false,
      fetchLatest: async () => ({ adapterVersion: '0.3.314', cliVersion: null }),
      runProgram: async (run) => {
        brewCalls.push({ program: run.program, args: run.args })
        if (run.args[0] === 'info') {
          return {
            code: 0,
            signal: null,
            output: new TextRing(4096),
            stdout: JSON.stringify({
              casks: [{ token: 'claude-code@latest', version: '2.1.351' }],
            }),
            timedOut: false,
            aborted: false,
          }
        }
        if (run.args[0] === 'upgrade') {
          installedVersion = '2.1.351'
        }
        return {
          code: 0,
          signal: null,
          output: new TextRing(4096),
          stdout: '',
          timedOut: false,
          aborted: false,
        }
      },
      fetchRegistry: emptyRegistry,
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    try {
      await agents.list()
      const initial = agents.status('claude-code')
      expect(initial.cli?.method).toBe('brew')
      expect(initial.uninstallCommand).toBe('brew uninstall --cask claude-code@latest')

      await agents.checkUpdates()
      expect(brewCalls).toContainEqual({
        program: brewBin,
        args: ['info', '--json=v2', '--cask', 'claude-code@latest'],
      })

      // Allow refreshCliCommand microtask to resolve the update command.
      await vi.waitFor(() => {
        expect(agents.status('claude-code').cli?.update).toEqual({
          version: '2.1.351',
          command: 'brew upgrade --cask claude-code@latest',
        })
      })

      await agents.updateCli('claude-code')
      expect(brewCalls).toContainEqual({
        program: brewBin,
        args: ['upgrade', '--cask', 'claude-code@latest'],
      })
    } finally {
      await agents.stopAll()
    }
  })

  it('recycles a closed runtime connection in ensureReady instead of returning a dead CodexConnection (#7734)', async () => {
    const dir = await tempFolder('kettu-codex-reconnect-')
    const nodeRuntime = { command: process.execPath, env: {} }
    let launches = 0
    const connections: Array<{ isClosed: boolean; closeCalls: number; id: number }> = []

    const agents = new AgentManager({
      platform: 'win32',
      nodeRuntime,
      appVersion: '0.1.85',
      catalog: [CODEX],
      env: new EnvironmentService({
        platform: 'win32',
        nodeRuntime,
        baseEnv: { USERPROFILE: dir, HOME: dir },
        resolve: async ({ baseEnv }) => ({
          env: baseEnv,
          source: 'inherited',
          shell: null,
          durationMs: 0,
          warning: null,
        }),
        probe: async () => ({
          nodeVersion: '24.22.0',
          npmPath: null,
          nodePath: process.execPath,
        }),
      }),
      diagnostics: new Diagnostics(),
      detect: async () => availableBinaryDetection('C:\\codex\\codex.exe', ['app-server']),
      launcher: {
        launch: () => {
          launches++
          let resolveExit!: (info: ExitInfo) => void
          let hasExited = false
          const exited = new Promise<ExitInfo>((resolve) => {
            resolveExit = resolve
          })
          return {
            pid: 4000 + launches,
            startedAt: Date.now(),
            transport: {
              kind: 'stdio',
              stdin: new PassThrough(),
              stdout: new PassThrough(),
            },
            exited,
            get hasExited() {
              return hasExited
            },
            stop: async () => {
              hasExited = true
              const info: ExitInfo = { code: 0, signal: null }
              resolveExit(info)
              return info
            },
            kill: async () => {
              hasExited = true
              resolveExit({ code: null, signal: 'SIGKILL' })
            },
          } as unknown as SpawnedAgent
        },
      },
      drivers: {
        'codex-app-server': {
          kind: 'process',
          connect: () => {
            const state = { isClosed: false, closeCalls: 0, id: launches }
            connections.push(state)
            let resolveClosed!: () => void
            const closed = new Promise<void>((resolve) => {
              resolveClosed = resolve
            })
            return {
              closed,
              get isClosed() {
                return state.isClosed
              },
              initialize: async () => ({
                name: 'Codex',
                version: '0.175.0',
                capabilities: {
                  loadSession: true,
                  listSessions: true,
                  resumeSession: true,
                  closeSession: true,
                  deleteSession: true,
                  forkSession: true,
                  forkAtMessage: true,
                  ownTitles: null,
                  logout: false,
                  authStatus: true,
                  steering: true,
                  mcpHttp: true,
                  mcpSse: false,
                  mcpStdio: true,
                  prompt: { image: true, audio: false, embeddedContext: true },
                },
                authMethods: [],
                raw: {},
              }),
              authenticate: async () => {},
              readAuthStatus: async () => {},
              request: async <T>(method: string): Promise<T> => {
                if (state.isClosed) {
                  throw new AgentRequestError('closed', 'The agent connection closed')
                }
                if (method === 'config/read') {
                  return { config: { model_auto_compact_token_limit: 96000 } } as T
                }
                return {} as T
              },
              newSession: async () => ({ sessionId: `t-${state.id}`, config: [] }),
              loadSession: async () => ({ config: [] }),
              listSessions: async () => ({ sessions: [], nextCursor: null }),
              prompt: async () => ({ stopReason: 'end_turn', tokens: null, models: [] }),
              cancel: async () => {},
              setConfigOption: async () => [],
              closeSession: async () => {},
              removeHidden: async () => {},
              register: () => () => {},
              close: () => {
                state.closeCalls++
                if (!state.isClosed) {
                  state.isClosed = true
                  resolveClosed()
                }
              },
            } as unknown as AgentConnection
          },
        },
      },
      settings: () => makeSettings({ agents: { codex: { enabled: true } } }),
      reportsDir: path.join(dir, 'reports'),
      adaptersDir: dir,
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    try {
      const first = await agents.ensureReady('codex')
      expect(launches).toBe(1)
      expect(first.connection.isClosed).toBe(false)

      // Connection closes before the child process emits exit: ensureReady must recycle it.
      first.connection.close()
      expect(first.connection.isClosed).toBe(true)

      const second = await agents.ensureReady('codex')
      expect(launches).toBe(2)
      expect(second.connection).not.toBe(first.connection)
      expect(second.connection.isClosed).toBe(false)

      const autoCompact = await agents.autoCompact('codex', undefined, async () => {
        const runtime = await agents.ensureReady('codex')
        return runtime.connection.request!.bind(runtime.connection)
      })
      expect(autoCompact.all).toBe(96000)
    } finally {
      await agents.stopAll()
    }
  })
})

describe('Windows NVM for Windows 2.0 proxy install-source detection (#7858)', () => {
  function makeWinNvmFs(
    files: Record<string, string>,
    realpaths: Record<string, string> = {},
  ): WindowsNvmProxyFs {
    const keyOf = (file: string): string => {
      const normalized = path.win32.normalize(file).toLowerCase()
      return /^[a-z]:\\$/.test(normalized) ? normalized : normalized.replace(/\\+$/, '')
    }
    const fileMap = new Map<string, string>()
    const dirSet = new Set<string>()
    const children = new Map<string, Map<string, string>>()
    const realMap = new Map<string, string>()

    const registerDir = (dir: string): void => {
      let current = path.win32.normalize(dir)
      while (current) {
        const key = keyOf(current)
        dirSet.add(key)
        const parent = path.win32.dirname(current)
        if (!parent || keyOf(parent) === key) break
        const parentKey = keyOf(parent)
        const base = path.win32.basename(current)
        let map = children.get(parentKey)
        if (!map) {
          map = new Map()
          children.set(parentKey, map)
        }
        map.set(base.toLowerCase(), base)
        current = parent
      }
    }

    for (const [filePath, content] of Object.entries(files)) {
      const normalized = path.win32.normalize(filePath)
      fileMap.set(keyOf(normalized), content)
      const dir = path.win32.dirname(normalized)
      registerDir(dir)
      const dirKey = keyOf(dir)
      const base = path.win32.basename(normalized)
      let map = children.get(dirKey)
      if (!map) {
        map = new Map()
        children.set(dirKey, map)
      }
      map.set(base.toLowerCase(), base)
    }
    for (const [from, to] of Object.entries(realpaths)) {
      realMap.set(keyOf(from), path.win32.normalize(to))
    }

    return {
      isDir: async (dir) => dirSet.has(keyOf(dir)),
      isFile: async (file) => fileMap.has(keyOf(file)),
      readDir: async (dir) => [...(children.get(keyOf(dir))?.values() ?? [])],
      readText: async (file, limit = 64 * 1024) => {
        const text = fileMap.get(keyOf(file))
        return text !== undefined && Buffer.byteLength(text, 'utf8') <= limit ? text : null
      },
      realpath: async (file) => {
        const normalized = path.win32.normalize(file)
        const exact = realMap.get(keyOf(normalized))
        if (exact) return exact
        for (const [fromKey, target] of realMap) {
          if (keyOf(normalized).startsWith(`${fromKey}\\`)) {
            return path.win32.join(target, normalized.slice(fromKey.length + 1))
          }
        }
        return normalized
      },
    }
  }

  it('detects npm global installs behind NVM 2.0 .nodejs proxies for OpenCode and Gemini and surfaces the update plan', async () => {
    const root = await tempFolder('kettu-win-nvm2-proxy-')
    const home = 'C:\\Users\\alice'
    const localAppData = `${home}\\AppData\\Local`
    const nvmRoot = `${localAppData}\\Author Software\\nvm`
    const v24 = `${nvmRoot}\\installs\\v24.22.2`
    const openCodeProxy = `${nvmRoot}\\.nodejs\\opencode.exe`
    const geminiProxy = `${nvmRoot}\\.nodejs\\gemini.exe`
    const nodeProxy = `${nvmRoot}\\.nodejs\\node.exe`
    const npmProxy = `${nvmRoot}\\.nodejs\\npm.exe`
    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(home)
    let openCodeVersion = '2.6.4'
    const runs: Array<{ program: string; args: string[] }> = []

    const nvmFs = makeWinNvmFs(
      {
        [`${nvmRoot}\\proxy.exe`]: 'MZ',
        [`${nvmRoot}\\.shim\\node.exe`]: 'MZ',
        [`${nvmRoot}\\.shim\\npm.exe`]: 'MZ',
        [`${nvmRoot}\\.shim\\opencode.exe`]: 'MZ',
        [`${nvmRoot}\\.shim\\gemini.exe`]: 'MZ',
        [`${v24}\\node.exe`]: 'MZ',
        [`${v24}\\opencode.cmd`]:
          '@ECHO off\r\nSET dp0=%~dp0\r\n"%dp0%\\node_modules\\@opencode\\cli\\bin\\opencode.exe" %*\r\n',
        [`${v24}\\node_modules\\@opencode\\cli\\bin\\opencode.exe`]: 'MZ',
        [`${v24}\\gemini.cmd`]:
          '@ECHO off\r\nSET dp0=%~dp0\r\n"%dp0%\\node.exe" "%dp0%\\node_modules\\@google\\gemini-cli\\dist\\index.js" %*\r\n',
        [`${v24}\\node_modules\\@google\\gemini-cli\\dist\\index.js`]: 'console.log(1)\n',
      },
      {
        [`${nvmRoot}\\.nodejs`]: `${nvmRoot}\\.shim`,
      },
    )

    const nodeRuntime = { command: nodeProxy, env: {} }
    const env = new EnvironmentService({
      platform: 'win32',
      nodeRuntime,
      baseEnv: {
        PATH: `${nvmRoot}\\.nodejs`,
        USERPROFILE: home,
        LOCALAPPDATA: localAppData,
      },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({
        nodeVersion: 'v24.22.2',
        npmPath: npmProxy,
        nodePath: nodeProxy,
      }),
    })

    const agents = new AgentManager({
      catalog: [OPENCODE, GEMINI],
      platform: 'win32',
      nodeRuntime,
      appVersion: '0.0.0-test',
      env,
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          throw new Error('not launched in this test')
        },
      },
      settings: () =>
        makeSettings({
          agents: {
            opencode: { enabled: true },
            gemini: { enabled: true },
          },
        }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      windowsNvmProxy: {
        fs: nvmFs,
        readRegistry: async () => null,
      },
      detect: async (def) => {
        if (def.id === 'opencode') {
          return {
            ...availableBinaryDetection(openCodeProxy),
            cli: { path: openCodeProxy, version: openCodeVersion, variable: null, problem: null },
          }
        }
        return {
          ...availableBinaryDetection(geminiProxy, ['--acp']),
          cli: { path: geminiProxy, version: '0.1.0', variable: null, problem: null },
        }
      },
      fetchLatest: async ({ package: pkg }) => ({
        adapterVersion: pkg === '@opencode/cli' ? '2.6.5' : '0.2.0',
        cliVersion: null,
      }),
      runProgram: async (run) => {
        runs.push({ program: run.program, args: [...run.args] })
        openCodeVersion = '2.6.5'
        return {
          code: 0,
          signal: null,
          output: new TextRing(1024),
          stdout: 'updated\n',
          timedOut: false,
          aborted: false,
        }
      },
      fetchRegistry: emptyRegistry,
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    try {
      await agents.list()
      expect(agents.status('opencode').cli?.method).toBe('npm')
      expect(agents.status('gemini').cli?.method).toBe('npm')

      await agents.checkUpdates()
      await vi.waitFor(() => {
        expect(agents.status('opencode').cli?.update).toEqual({
          version: '2.6.5',
          command: `npm install -g --prefix '${v24}' '@opencode/cli@latest'`,
        })
        expect(agents.status('gemini').cli?.update).toEqual({
          version: '0.2.0',
          command: `npm install -g --prefix '${v24}' '@google/gemini-cli@latest'`,
        })
      })

      await agents.updateCli('opencode')
      expect(runs).toHaveLength(1)
      expect(runs[0]?.program).toBe(npmProxy)
      expect(runs[0]?.args.slice(0, 5)).toEqual([
        'install',
        '-g',
        '--prefix',
        v24,
        '@opencode/cli@latest',
      ])
      expect(agents.status('opencode').cli?.update).toBeNull()
    } finally {
      homedirSpy.mockRestore()
      await agents.stopAll()
    }
  })

  it('populates crow-cli harnessNote on macOS and omits it on non-macOS platforms', async () => {
    const makeManager = async (platform: 'darwin' | 'linux') => {
      const root = await tempFolder(`kettu-crow-note-${platform}-`)
      const nodeRuntime = { command: process.execPath, env: {} }
      const env = new EnvironmentService({
        platform,
        nodeRuntime,
        baseEnv: { PATH: '/usr/bin', HOME: root },
        resolve: async ({ baseEnv }) => ({
          env: baseEnv,
          source: 'inherited',
          shell: null,
          durationMs: 0,
          warning: null,
        }),
        probe: async () => ({
          nodeVersion: process.version,
          npmPath: null,
          nodePath: process.execPath,
        }),
      })
      return new AgentManager({
        catalog: [CROW_CLI],
        platform,
        nodeRuntime,
        appVersion: '0.0.0-test',
        env,
        diagnostics: new Diagnostics(),
        launcher: {
          launch: () => {
            throw new Error('not launched in this test')
          },
        },
        settings: () => makeSettings({ agents: { 'crow-cli': { enabled: true } } }),
        reportsDir: path.join(root, 'reports'),
        adaptersDir: root,
        detect: async () => ({
          state: 'not-installed',
          detail: 'missing',
          reason: { kind: 'not-installed' },
        }),
        status: () => {},
        processes: () => {},
        authCommands: () => {},
      })
    }

    setLocale('en')
    const mac = await makeManager('darwin')
    const linux = await makeManager('linux')
    try {
      await mac.list()
      await linux.list()
      const macNote = mac.status('crow-cli').harnessNote
      expect(macNote).toBeDefined()
      expect(macNote?.title).toContain('crow-mcp')
      expect(macNote?.body).toContain('crow_cli.mcp.execute')
      expect(macNote?.body).toContain('mcpServers: {}')
      expect(linux.status('crow-cli').harnessNote).toBeUndefined()
    } finally {
      setLocale('en')
      await mac.stopAll()
      await linux.stopAll()
    }
  })
})

describe('Claude Code CLAUDE_CODE_OAUTH_TOKEN profile isolation (#8060)', () => {
  it('does not borrow stale .claude.json oauthAccount when CLAUDE_CODE_OAUTH_TOKEN is set in settings.json env, while preserving fallback for normal OAuth login (#8060)', async () => {
    const root = await tempFolder('kettu-claude-oauth-token-settings-')
    const home = path.join(root, 'home')
    const tokenDir = path.join(root, 'token-dir')
    const cliPath = path.join(root, 'claude')
    const sdkPath = path.join(root, 'claude-sdk.mjs')
    await mkdir(path.join(home, '.claude'), { recursive: true })
    await mkdir(tokenDir, { recursive: true })
    await writeFile(cliPath, '#!/bin/sh\nexit 0\n', 'utf8')
    await chmod(cliPath, 0o755)
    await writeFile(sdkPath, 'export {}\n', 'utf8')

    const staleProfile = JSON.stringify({
      oauthAccount: {
        emailAddress: 'alice@example.com',
        planDisplayName: 'Claude Max',
        organizationRateLimitTier: 'default_claude_max_5x',
      },
    })
    await writeFile(path.join(home, '.claude.json'), staleProfile, 'utf8')
    await writeFile(path.join(tokenDir, '.claude.json'), staleProfile, 'utf8')
    await writeFile(
      path.join(tokenDir, 'settings.json'),
      JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-account-b' } }),
      'utf8',
    )

    const nodeRuntime = { command: process.execPath, env: {} }
    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const now = Date.now()
    const env = new EnvironmentService({
      platform,
      nodeRuntime,
      baseEnv: { PATH: '/usr/bin', HOME: home, USERPROFILE: home },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({
        nodeVersion: process.version,
        npmPath: null,
        nodePath: process.execPath,
      }),
    })
    env.setConfigFolders({
      'claude-code~token': { variable: 'CLAUDE_CONFIG_DIR', path: tokenDir },
    })

    const claudeDriver: AgentDriver = {
      kind: 'hosted',
      reads: { limits: true },
      connect: (ctx) => {
        const isToken = ctx.env.CLAUDE_CONFIG_DIR === tokenDir
        return {
          closed: new Promise<void>(() => {}),
          isClosed: false,
          initialize: async (): Promise<AgentInit> => ({
            name: 'Claude Code',
            version: '2.1.353',
            capabilities: {
              loadSession: false,
              listSessions: false,
              resumeSession: false,
              closeSession: false,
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
            raw: null,
          }),
          readLimits: async (): Promise<PlanLimit[]> => {
            ctx.hooks.account({ kind: 'account', label: 'Claude', email: null })
            return [
              {
                window: 'seven_day',
                label: 'Weekly',
                usedPercent: isToken ? 87 : 19,
                resetsAt: now + 86_400_000,
                state: 'ok',
                observedAt: now,
              },
            ]
          },
          close: () => {},
        } as unknown as AgentConnection
      },
    }

    const agents = new AgentManager({
      catalog: [CLAUDE_CODE],
      platform,
      nodeRuntime,
      appVersion: '0.1.87',
      env,
      homeDir: home,
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          throw new Error('hosted harness should not spawn process launcher')
        },
      },
      drivers: { 'claude-sdk': claudeDriver },
      settings: () =>
        makeSettings({
          agents: { 'claude-code': { enabled: true } },
          addedAgents: [
            {
              id: 'claude-code~token',
              name: 'Claude Token B',
              configDir: tokenDir,
              created: true,
            },
          ],
        }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      detect: async () => ({
        state: 'available',
        spec: {
          command: sdkPath,
          args: [],
          env: { CLAUDE_CODE_EXECUTABLE: cliPath },
          shell: false,
          display: { command: sdkPath, args: [], env: {} },
          cli: cliPath,
        },
        adapter: null,
        cli: { path: cliPath, version: '2.1.353', variable: null, problem: null },
      }),
      runProgram: async (run) => {
        const isToken = run.env.CLAUDE_CONFIG_DIR === tokenDir
        return {
          code: 0,
          signal: null,
          output: new TextRing(4096),
          stdout: JSON.stringify({
            loggedIn: true,
            authMethod: isToken ? 'oauth_token' : 'claude.ai',
            apiProvider: 'firstParty',
          }),
          timedOut: false,
          aborted: false,
        }
      },
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    try {
      await agents.list()
      await agents.refreshAccount('claude-code', { force: true })
      await agents.refreshAccount('claude-code~token', { force: true })

      // Normal non-token OAuth login still enriches email, plan, and tier from `.claude.json`.
      await vi.waitFor(() => {
        expect(agents.status('claude-code').account).toEqual({
          kind: 'account',
          label: 'Claude Max',
          email: 'alice@example.com',
          tier: '5x',
        })
      })
      // Allow any async `readTier` task for the token agent to settle before asserting.
      await new Promise((resolve) => setTimeout(resolve, 30))

      expect(agents.status('claude-code~token').account).toEqual({
        kind: 'account',
        label: 'Claude',
        email: null,
      })
      expect(agents.status('claude-code').limits[0]?.usedPercent).toBe(19)
      expect(agents.status('claude-code~token').limits[0]?.usedPercent).toBe(87)
    } finally {
      await agents.stopAll()
    }
  })

  it('handles CLAUDE_CODE_OAUTH_TOKEN in agent env, authoritative auth status identity, empty-string clears, restored stale state, and mismatched profiles (#8060)', async () => {
    const root = await tempFolder('kettu-claude-oauth-token-env-')
    const home = path.join(root, 'home')
    const envDir = path.join(root, 'env-dir')
    const clearedDir = path.join(root, 'cleared-dir')
    const mismatchDir = path.join(root, 'mismatch-dir')
    const cliPath = path.join(root, 'claude')
    const sdkPath = path.join(root, 'claude-sdk.mjs')
    await mkdir(path.join(home, '.claude'), { recursive: true })
    await mkdir(envDir, { recursive: true })
    await mkdir(clearedDir, { recursive: true })
    await mkdir(mismatchDir, { recursive: true })
    await writeFile(cliPath, '#!/bin/sh\nexit 0\n', 'utf8')
    await chmod(cliPath, 0o755)
    await writeFile(sdkPath, 'export {}\n', 'utf8')

    const staleProfile = JSON.stringify({
      oauthAccount: {
        emailAddress: 'alice@example.com',
        planDisplayName: 'Claude Max',
        organizationRateLimitTier: 'default_claude_max_5x',
      },
    })
    await writeFile(path.join(envDir, '.claude.json'), staleProfile, 'utf8')
    await writeFile(path.join(clearedDir, '.claude.json'), staleProfile, 'utf8')
    await writeFile(
      path.join(clearedDir, 'settings.json'),
      JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: '' } }),
      'utf8',
    )
    await writeFile(
      path.join(mismatchDir, '.claude.json'),
      JSON.stringify({
        oauthAccount: {
          emailAddress: 'alice@example.com',
          planDisplayName: 'Claude Ultra',
          organizationRateLimitTier: 'default_claude_max_20x',
        },
      }),
      'utf8',
    )

    const nodeRuntime = { command: process.execPath, env: {} }
    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const now = Date.now()
    let envAuthStatus: Record<string, unknown> = {
      loggedIn: true,
      authMethod: 'oauth_token',
      apiProvider: 'firstParty',
    }

    const env = new EnvironmentService({
      platform,
      nodeRuntime,
      baseEnv: { PATH: '/usr/bin', HOME: home, USERPROFILE: home },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({
        nodeVersion: process.version,
        npmPath: null,
        nodePath: process.execPath,
      }),
    })
    env.setConfigFolders({
      'claude-code~env': { variable: 'CLAUDE_CONFIG_DIR', path: envDir },
      'claude-code~cleared': { variable: 'CLAUDE_CONFIG_DIR', path: clearedDir },
      'claude-code~mismatch': { variable: 'CLAUDE_CONFIG_DIR', path: mismatchDir },
    })

    const claudeDriver: AgentDriver = {
      kind: 'hosted',
      reads: { limits: true },
      connect: () =>
        ({
          closed: new Promise<void>(() => {}),
          isClosed: false,
          initialize: async (): Promise<AgentInit> => ({
            name: 'Claude Code',
            version: '2.1.353',
            capabilities: {
              loadSession: false,
              listSessions: false,
              resumeSession: false,
              closeSession: false,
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
            raw: null,
          }),
          readLimits: async (): Promise<PlanLimit[]> => [],
          close: () => {},
        }) as unknown as AgentConnection,
    }

    const agents = new AgentManager({
      catalog: [CLAUDE_CODE],
      platform,
      nodeRuntime,
      appVersion: '0.1.87',
      env,
      homeDir: home,
      launchEnv: (agentId, base) =>
        agentId === 'claude-code~env' || agentId === 'claude-code~cleared'
          ? { ...base, CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-from-env' }
          : base,
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          throw new Error('hosted harness should not spawn process launcher')
        },
      },
      drivers: { 'claude-sdk': claudeDriver },
      settings: () =>
        makeSettings({
          agents: { 'claude-code': { enabled: true } },
          addedAgents: [
            { id: 'claude-code~env', name: 'Claude Env Token', configDir: envDir, created: true },
            {
              id: 'claude-code~cleared',
              name: 'Claude Cleared Token',
              configDir: clearedDir,
              created: true,
            },
            {
              id: 'claude-code~mismatch',
              name: 'Claude Mismatch',
              configDir: mismatchDir,
              created: true,
            },
          ],
        }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      detect: async () => ({
        state: 'available',
        spec: {
          command: sdkPath,
          args: [],
          env: { CLAUDE_CODE_EXECUTABLE: cliPath },
          shell: false,
          display: { command: sdkPath, args: [], env: {} },
          cli: cliPath,
        },
        adapter: null,
        cli: { path: cliPath, version: '2.1.353', variable: null, problem: null },
      }),
      runProgram: async (run) => {
        const dir = run.env.CLAUDE_CONFIG_DIR
        let payload: Record<string, unknown>
        if (dir === envDir) {
          payload = envAuthStatus
        } else if (dir === mismatchDir) {
          payload = {
            loggedIn: true,
            authMethod: 'claude.ai',
            apiProvider: 'firstParty',
            email: 'bob@example.com',
            subscriptionType: 'pro',
          }
        } else {
          payload = {
            loggedIn: true,
            authMethod: 'claude.ai',
            apiProvider: 'firstParty',
          }
        }
        return {
          code: 0,
          signal: null,
          output: new TextRing(4096),
          stdout: JSON.stringify(payload),
          timedOut: false,
          aborted: false,
        }
      },
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    try {
      // 1. Persisted stale `.claude.json` email/tier restored from disk is cleared on list()
      //    for a token-auth agent while keeping its own cached limits intact.
      agents.restore({
        version: 1,
        agents: {
          'claude-code~env': {
            account: {
              kind: 'account',
              label: 'Claude Max',
              email: 'alice@example.com',
              tier: '5x',
            },
            limits: [
              {
                window: 'seven_day',
                label: 'Weekly',
                usedPercent: 87,
                resetsAt: now + 86_400_000,
                state: 'ok',
                observedAt: now,
              },
            ],
          },
        },
      })

      await agents.list()
      expect(agents.status('claude-code~env').account).toEqual({
        kind: 'account',
        label: 'Claude',
        email: null,
      })
      expect(agents.status('claude-code~env').limits[0]?.usedPercent).toBe(87)

      // 2. Refreshing a token-auth agent whose auth status omits email stays unset (no stale fallback).
      await agents.refreshAccount('claude-code~env', { force: true })
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(agents.status('claude-code~env').account).toEqual({
        kind: 'account',
        label: 'Claude',
        email: null,
      })

      // 3. If auth status returns authoritative identity for the active token, use that identity
      //    without borrowing stale `.claude.json` tier metadata.
      envAuthStatus = {
        loggedIn: true,
        authMethod: 'oauth_token',
        apiProvider: 'firstParty',
        email: 'bob@example.com',
        subscriptionType: 'pro',
      }
      await agents.refreshAccount('claude-code~env', { force: true })
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(agents.status('claude-code~env').account).toEqual({
        kind: 'account',
        label: 'Claude Pro',
        email: 'bob@example.com',
      })

      // 4. Clearing inherited CLAUDE_CODE_OAUTH_TOKEN via empty string in settings.json restores
      //    normal `.claude.json` profile fallback.
      await agents.refreshAccount('claude-code~cleared', { force: true })
      await vi.waitFor(() => {
        expect(agents.status('claude-code~cleared').account).toEqual({
          kind: 'account',
          label: 'Claude Max',
          email: 'alice@example.com',
          tier: '5x',
        })
      })

      // 5. Even without CLAUDE_CODE_OAUTH_TOKEN, a stale `.claude.json` for a different email
      //    never overwrites tier/plan onto the active account.
      await agents.refreshAccount('claude-code~mismatch', { force: true })
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(agents.status('claude-code~mismatch').account).toEqual({
        kind: 'account',
        label: 'Claude Pro',
        email: 'bob@example.com',
      })
    } finally {
      await agents.stopAll()
    }
  })
})

describe('ZCode MCP capability resolution (#8132)', () => {
  it('resolves ZCode mcpHttp from CLI version and heals stale cached mcpHttp: false (#8132)', async () => {
    const makeZCodeManager = async (version: string) =>
      createManager({
        catalog: [ZCODE],
        settings: () => makeSettings({ agents: { zcode: { enabled: true } } }),
        detect: async () => ({
          state: 'available',
          spec: {
            command: '/usr/local/bin/zcode',
            args: [],
            env: {},
            shell: false,
            display: { command: '/usr/local/bin/zcode', args: [], env: {} },
          },
          adapter: null,
          cli: { path: '/usr/local/bin/zcode', version, variable: null, problem: null },
        }),
        probeCli: async () => ({ version }),
      })

    const modern = await makeZCodeManager('0.18.4')
    try {
      // Simulate upgrading from Kettu 0.1.86 where initRecord cached mcpHttp: false for ZCode 0.18.4.
      modern.agents.restore({
        version: 1,
        agents: {
          zcode: {
            account: null,
            limits: [],
            init: {
              version: '0.18.4',
              capabilities: { mcpHttp: false, resumeSession: true, closeSession: true },
            },
          },
        },
      })
      // Even before detectAll runs, stale cached mcpHttp: false for 0.18.4 is healed immediately.
      expect(modern.agents.status('zcode').capabilities.mcpHttp).toBe(true)

      await modern.agents.detectAll()
      expect(modern.agents.status('zcode').capabilities.mcpHttp).toBe(true)
    } finally {
      await modern.agents.stopAll()
    }

    const legacy = await makeZCodeManager('0.15.0')
    try {
      await legacy.agents.detectAll()
      expect(legacy.agents.status('zcode').capabilities.mcpHttp).toBe(false)
    } finally {
      await legacy.agents.stopAll()
    }
  })

  it('persists Qoder balances across restart and clears stale extraUsage once resource packs run out (#5793)', async () => {
    const { agents, rememberedSnapshots } = await createManager({
      catalog: [QODER_CN],
      settings: () => makeSettings({ agents: { 'qoder-cn': { enabled: true } } }),
      detect: async () => ({
        state: 'not-installed',
        detail: 'missing',
        reason: { kind: 'not-installed' },
      }),
    })

    const now = Date.UTC(2026, 11, 20, 0, 0, 0)
    const resetsAt = Date.UTC(2026, 11, 22, 0, 0, 0)
    const internal = agents as unknown as {
      slots: Map<string, unknown>
      usageLimits: {
        applyVendorUsage: (
          slot: unknown,
          usage: { tier?: string; limits: PlanLimit[]; balances: ProviderBalance[] },
          at: number,
        ) => void
      }
    }
    const slot = internal.slots.get('qoder-cn')!

    try {
      // 1. Initial read: monthly exhausted with active add-on fallback + dedicated balance.
      internal.usageLimits.applyVendorUsage(
        slot,
        {
          tier: 'Personal Professional',
          limits: [
            {
              window: 'monthly',
              label: 'Monthly',
              usedPercent: 100,
              resetsAt,
              state: 'reached',
              extraUsage: true,
              observedAt: now,
              amount: { used: 2000, total: 2000, unit: 'credits' },
            },
            {
              window: 'resource_pack',
              label: 'Resource pack',
              usedPercent: 62,
              resetsAt: null,
              state: 'ok',
              observedAt: now,
              amount: { used: 1497, total: 2400, unit: 'credits' },
            },
          ],
          balances: [{ label: 'Qoder Bot Exclusive Credits', amount: 931, currency: 'credits' }],
        },
        now,
      )

      const persisted = rememberedSnapshots.at(-1)
      expect(persisted?.agents['qoder-cn']?.balances).toEqual([
        { label: 'Qoder Bot Exclusive Credits', amount: 931, currency: 'credits' },
      ])

      // Restarting and restoring keeps persisted limits and balances immediately visible.
      const restarted = await createManager({
        catalog: [QODER_CN],
        settings: () => makeSettings({ agents: { 'qoder-cn': { enabled: true } } }),
        detect: async () => ({
          state: 'not-installed',
          detail: 'missing',
          reason: { kind: 'not-installed' },
        }),
      })
      try {
        restarted.agents.restore(persisted!)
        expect(restarted.agents.status('qoder-cn').balances).toEqual([
          { label: 'Qoder Bot Exclusive Credits', amount: 931, currency: 'credits' },
        ])
        expect(restarted.agents.status('qoder-cn').limits.map((l) => l.window)).toEqual([
          'monthly',
          'resource_pack',
        ])
      } finally {
        await restarted.agents.stopAll()
      }

      // 2. Subsequent read after resource pack runs out: stale extraUsage must be cleared immediately.
      internal.usageLimits.applyVendorUsage(
        slot,
        {
          tier: 'Personal Professional',
          limits: [
            {
              window: 'monthly',
              label: 'Monthly',
              usedPercent: 100,
              resetsAt,
              state: 'reached',
              observedAt: now + 60_000,
              amount: { used: 2000, total: 2000, unit: 'credits' },
            },
            {
              window: 'resource_pack',
              label: 'Resource pack',
              usedPercent: 100,
              resetsAt: null,
              state: 'reached',
              observedAt: now + 60_000,
              amount: { used: 2400, total: 2400, unit: 'credits' },
            },
          ],
          balances: [],
        },
        now + 60_000,
      )

      const afterDepleted = agents.status('qoder-cn')
      expect(afterDepleted.limits.find((l) => l.window === 'monthly')?.extraUsage).toBeUndefined()
      expect(afterDepleted.limits.find((l) => l.window === 'resource_pack')?.state).toBe('reached')
      expect(afterDepleted.balances).toBeUndefined()
    } finally {
      await agents.stopAll()
    }
  })

  it('probes background binaryVersion through the runner and script args for runner-wrapped .cjs binary harnesses (#7495)', async () => {
    const zcodeExe = 'D:\\Apps\\ZCode\\ZCode.exe'
    const zcodeCjs = 'D:\\Apps\\ZCode\\resources\\glm\\zcode.cjs'
    const hookArg = '--import=data:text/javascript;base64,Cg=='
    const currentSettings = makeSettings({
      agents: { zcode: { enabled: true, binaryPath: zcodeCjs } },
    })
    const probed: Array<{
      program: string
      env: Record<string, string | undefined>
      words?: readonly string[]
    }> = []

    const { agents } = await createManager({
      catalog: [ZCODE],
      settings: () => currentSettings,
      detect: async () => ({
        state: 'available',
        spec: {
          command: zcodeExe,
          args: [hookArg, zcodeCjs],
          env: { ELECTRON_RUN_AS_NODE: '1' },
          shell: false,
          display: {
            command: zcodeExe,
            args: [hookArg, zcodeCjs],
            env: { ELECTRON_RUN_AS_NODE: '1' },
          },
        },
        adapter: null,
        cli: { path: zcodeCjs, version: null, variable: null, problem: null },
      }),
      probeCli: async (program, env, words) => {
        probed.push({ program, env, words })
        return { version: '0.18.4' }
      },
    })

    try {
      await agents.detectAll()
      await agents.check('zcode')
      expect(probed.length).toBeGreaterThan(0)
      expect(probed.at(-1)).toMatchObject({
        program: zcodeExe,
        words: [hookArg, zcodeCjs],
        env: { ELECTRON_RUN_AS_NODE: '1' },
      })
      expect(agents.status('zcode').version).toBe('0.18.4')
    } finally {
      await agents.stopAll()
    }
  })
})

describe('GROK CLI update check and update command channel alignment (#7375)', () => {
  it('checks the unified Windows feed and offers unified install.ps1 for Windows script installs', async () => {
    const root = await tempFolder('kettu-win-grok-unified-')
    const home = 'C:\\Users\\alice'
    const grokExe = `${home}\\.grok\\bin\\grok.exe`
    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(home)
    const nodeRuntime = { command: 'C:\\Program Files\\nodejs\\node.exe', env: {} }
    const checkedUrls: string[][] = []

    const agents = new AgentManager({
      catalog: [GROK],
      platform: 'win32',
      nodeRuntime,
      appVersion: '0.0.0-test',
      env: new EnvironmentService({
        platform: 'win32',
        nodeRuntime,
        baseEnv: { PATH: '', USERPROFILE: home },
        resolve: async ({ baseEnv }) => ({
          env: baseEnv,
          source: 'inherited',
          shell: null,
          durationMs: 0,
          warning: null,
        }),
        probe: async () => ({
          nodeVersion: '22.19.0',
          npmPath: null,
          nodePath: nodeRuntime.command,
        }),
      }),
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          throw new Error('should not launch real agent')
        },
      },
      settings: () => makeSettings({ agents: { grok: { enabled: true } } }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      detect: async () => ({
        ...availableBinaryDetection(grokExe, ['agent', 'stdio']),
        cli: { path: grokExe, version: '1.0.112', variable: null, problem: null },
      }),
      fetchLatest: async () => {
        throw new Error('script-installed Grok should not query npm')
      },
      fetchProgramLatest: async ({ urls, parse }) => {
        checkedUrls.push([...urls])
        return parse('2.0.21\r\n') ?? ''
      },
      fetchRegistry: emptyRegistry,
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    try {
      await agents.list()
      expect(agents.status('grok').cli?.method).toBe('script')

      await agents.checkUpdates()
      expect(checkedUrls).toEqual([
        [
          'https://x.ai/cli/unified/latest-windows',
          'https://storage.googleapis.com/grok-build-public-artifacts/cli/unified/latest-windows',
        ],
      ])
      await vi.waitFor(() => {
        expect(agents.status('grok').cli?.update).toEqual({
          version: '2.0.21',
          command: 'irm https://x.ai/cli/unified/install.ps1 | iex',
        })
      })

      const offer = await agents.installOffer('grok')
      expect(offer.routes.find((route) => route.id === 'script')).toMatchObject({
        command: 'irm https://x.ai/cli/unified/install.ps1 | iex',
        details: {
          source: { kind: 'vendor', url: 'https://x.ai/cli/unified/install.ps1' },
          folder: `${home}\\.grok\\bin`,
        },
      })
    } finally {
      homedirSpy.mockRestore()
      await agents.stopAll()
    }
  })

  it('checks the stable feed and executes install.sh on POSIX script installs', async () => {
    if (process.platform === 'win32') return
    for (const platform of ['darwin', 'linux'] as const) {
      const root = await realpath(await tempFolder(`kettu-${platform}-grok-stable-`))
      const home = path.join(root, 'home')
      const toolsDir = path.join(root, 'tools')
      const grokBinDir = path.join(home, '.grok', 'bin')
      const grokBin = path.join(grokBinDir, 'grok')
      const bashBin = path.join(toolsDir, 'bash')
      const curlBin = path.join(toolsDir, 'curl')
      await mkdir(grokBinDir, { recursive: true })
      await mkdir(toolsDir, { recursive: true })
      await writeFile(grokBin, '#!/bin/sh\n')
      await writeFile(bashBin, '#!/bin/sh\n')
      await writeFile(curlBin, '#!/bin/sh\n')
      await chmod(grokBin, 0o755)
      await chmod(bashBin, 0o755)
      await chmod(curlBin, 0o755)

      const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(home)
      const nodeRuntime = { command: process.execPath, env: {} }
      const checkedUrls: string[][] = []
      const ranPrograms: Array<{ program: string; args: readonly string[] }> = []
      let currentVersion = '1.0.110'

      const agents = new AgentManager({
        catalog: [GROK],
        platform,
        nodeRuntime,
        appVersion: '0.0.0-test',
        env: new EnvironmentService({
          platform,
          nodeRuntime,
          baseEnv: { PATH: toolsDir, HOME: home },
          resolve: async ({ baseEnv }) => ({
            env: baseEnv,
            source: 'inherited',
            shell: null,
            durationMs: 0,
            warning: null,
          }),
          probe: async () => ({
            nodeVersion: '22.19.0',
            npmPath: null,
            nodePath: nodeRuntime.command,
          }),
        }),
        diagnostics: new Diagnostics(),
        launcher: {
          launch: () => {
            throw new Error('should not launch real agent')
          },
        },
        settings: () => makeSettings({ agents: { grok: { enabled: true } } }),
        reportsDir: path.join(root, 'reports'),
        adaptersDir: root,
        detect: async () => ({
          ...availableBinaryDetection(grokBin, ['agent', 'stdio']),
          cli: { path: grokBin, version: currentVersion, variable: null, problem: null },
        }),
        fetchLatest: async () => {
          throw new Error('script-installed Grok should not query npm')
        },
        fetchProgramLatest: async ({ urls, parse }) => {
          checkedUrls.push([...urls])
          return parse('1.0.112\n') ?? ''
        },
        runProgram: async (run) => {
          ranPrograms.push({ program: run.program, args: run.args })
          currentVersion = '1.0.112'
          return {
            code: 0,
            signal: null,
            output: new TextRing(1024),
            stdout: 'updated\n',
            timedOut: false,
            aborted: false,
          }
        },
        fetchRegistry: emptyRegistry,
        status: () => {},
        processes: () => {},
        authCommands: () => {},
      })

      try {
        await agents.list()
        expect(agents.status('grok').cli?.method).toBe('script')

        await agents.checkUpdates()
        expect(checkedUrls).toEqual([
          [
            'https://x.ai/cli/stable',
            'https://storage.googleapis.com/grok-build-public-artifacts/cli/stable',
          ],
        ])
        await vi.waitFor(() => {
          expect(agents.status('grok').cli?.update).toEqual({
            version: '1.0.112',
            command: 'curl -fsSL https://x.ai/cli/install.sh | bash',
          })
        })

        await agents.updateCli('grok')
        expect(ranPrograms).toEqual([
          {
            program: bashBin,
            args: ['-c', 'set -o pipefail; curl -fsSL https://x.ai/cli/install.sh | bash'],
          },
        ])
        expect(agents.status('grok').cli?.update).toBeNull()
      } finally {
        homedirSpy.mockRestore()
        await agents.stopAll()
      }
    }
  })
})

describe('pnpm 12 global install detection (#7053)', () => {
  it('detects pnpm 12 global opencode and codex installs and surfaces manual/automatic update commands (#7053)', async () => {
    const hash = '3111fef87e941e471bcc6687110383058e154fef0e476eb15783389638fccfe9'
    const root = await tempFolder('kettu-pnpm12-global-')
    const pnpmHome = path.join(root, '.local', 'share', 'pnpm')
    const pnpmBinDir = path.join(pnpmHome, 'bin')
    const pnpmGlobalDir = path.join(pnpmHome, 'global')
    const opencodeTarget = path.join(
      pnpmGlobalDir,
      'v11',
      hash,
      'node_modules',
      '@opencode',
      'cli',
      'bin',
      'opencode.exe',
    )
    const codexTarget = path.join(
      pnpmGlobalDir,
      'v11',
      hash,
      'node_modules',
      '@openai',
      'codex',
      'bin',
      'codex.js',
    )
    const opencodeShim = path.join(pnpmBinDir, 'opencode')
    const codexShim = path.join(pnpmBinDir, 'codex')
    const pnpmExe = path.join(pnpmHome, 'pnpm')

    await mkdir(path.dirname(opencodeTarget), { recursive: true })
    await mkdir(path.dirname(codexTarget), { recursive: true })
    await mkdir(pnpmBinDir, { recursive: true })
    await writeFile(opencodeTarget, '#!/bin/sh\necho 2.5.1\n', 'utf8')
    await writeFile(codexTarget, '#!/usr/bin/env node\nconsole.log("0.178.0")\n', 'utf8')
    await writeFile(pnpmExe, '#!/bin/sh\nexit 0\n', 'utf8')
    await chmod(opencodeTarget, 0o755)
    await chmod(codexTarget, 0o755)
    await chmod(pnpmExe, 0o755)

    // Real pnpm 12 shell shim for native binary (opencode) using `$basedir_abs` + `# cmd-shim-target=`.
    await writeFile(
      opencodeShim,
      [
        '#!/bin/sh',
        'basedir_abs=$(CDPATH= cd -P -- "$basedir" && pwd -P) || exit $?',
        'basedir="$basedir_abs"',
        'basedir_win="$basedir"',
        `export NODE_PATH='${pnpmGlobalDir}/v11/${hash}/node_modules/.pnpm/node_modules'`,
        `exec "$basedir_abs"/'../global/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe'  "$@"`,
        'exit $?',
        `# cmd-shim-target=${opencodeTarget}`,
        '',
      ].join('\n'),
      'utf8',
    )
    // Real pnpm 12 shell shim for JS CLI (codex) without trailer comment to verify `$basedir_abs` parsing.
    await writeFile(
      codexShim,
      [
        '#!/bin/sh',
        'basedir_abs=$(CDPATH= cd -P -- "$basedir" && pwd -P) || exit $?',
        'basedir="$basedir_abs"',
        'basedir_win="$basedir"',
        'if [ -n "$exe" ] && [ -x "$basedir/node.exe" ]; then',
        `  exec "$basedir/node.exe"  "$basedir_win"/'../global/v11/${hash}/node_modules/@openai/codex/bin/codex.js' "$@"`,
        'elif [ -x "$basedir/node" ]; then',
        `  exec "$basedir/node"  "$basedir_abs"/'../global/v11/${hash}/node_modules/@openai/codex/bin/codex.js' "$@"`,
        'else',
        `  exec node  "$basedir_abs"/'../global/v11/${hash}/node_modules/@openai/codex/bin/codex.js' "$@"`,
        'fi',
        '',
      ].join('\n'),
      'utf8',
    )
    await chmod(opencodeShim, 0o755)
    await chmod(codexShim, 0o755)

    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(root)
    let opencodeVersion = '2.5.1'
    const ranPrograms: Array<{ program: string; args: string[] }> = []

    const createManager = (pathEnv: string) => {
      const nodeRuntime = { command: process.execPath, env: {} }
      const env = new EnvironmentService({
        platform: 'linux',
        nodeRuntime,
        baseEnv: { PATH: pathEnv, HOME: root },
        resolve: async ({ baseEnv }) => ({
          env: baseEnv,
          source: 'inherited',
          shell: null,
          durationMs: 0,
          warning: null,
        }),
        probe: async () => ({
          nodeVersion: process.version,
          npmPath: '/usr/bin/npm',
          nodePath: process.execPath,
        }),
      })
      return new AgentManager({
        catalog: [OPENCODE, CODEX],
        platform: 'linux',
        nodeRuntime,
        appVersion: '0.0.0-test',
        env,
        diagnostics: new Diagnostics(),
        launcher: {
          launch: () => {
            throw new Error('not launched in this test')
          },
        },
        settings: () =>
          makeSettings({
            agents: {
              opencode: { enabled: true },
              codex: { enabled: true },
            },
          }),
        reportsDir: path.join(root, 'reports'),
        adaptersDir: root,
        detect: async (def) => {
          if (def.id === 'opencode') {
            return {
              ...availableBinaryDetection(opencodeShim),
              cli: { path: opencodeShim, version: opencodeVersion, variable: null, problem: null },
            }
          }
          return {
            ...availableBinaryDetection(codexShim),
            cli: { path: codexShim, version: '0.178.0', variable: null, problem: null },
          }
        },
        fetchLatest: async ({ package: pkg }) => ({
          adapterVersion: pkg === '@opencode/cli' ? '2.6.3' : '0.179.0',
          cliVersion: null,
        }),
        runProgram: async (run) => {
          ranPrograms.push({ program: run.program, args: [...run.args] })
          opencodeVersion = '2.6.3'
          return {
            code: 0,
            signal: null,
            output: new TextRing(1024),
            stdout: 'updated\n',
            timedOut: false,
            aborted: false,
          }
        },
        fetchRegistry: emptyRegistry,
        status: () => {},
        processes: () => {},
        authCommands: () => {},
      })
    }

    const expectedOpencodeCmd = formatCommand(
      {
        command: 'pnpm',
        args: ['add', '-g', '--global-dir', pnpmGlobalDir, '@opencode/cli@latest'],
      },
      'linux',
    )
    const expectedCodexCmd = formatCommand(
      {
        command: 'pnpm',
        args: ['add', '-g', '--global-dir', pnpmGlobalDir, '@openai/codex@latest'],
      },
      'linux',
    )

    // 1. Even when `pnpm` is absent from PATH, Harness still detects `pnpm` and offers manual update command.
    const manualOnlyAgents = createManager('/nonexistent-bin')
    try {
      await manualOnlyAgents.list()
      expect(manualOnlyAgents.status('opencode').cli?.method).toBe('pnpm')
      expect(manualOnlyAgents.status('codex').cli?.method).toBe('pnpm')

      await manualOnlyAgents.checkUpdates()
      await vi.waitFor(() => {
        expect(manualOnlyAgents.status('opencode').cli?.update).toEqual({
          version: '2.6.3',
          command: expectedOpencodeCmd,
        })
        expect(manualOnlyAgents.status('codex').cli?.update).toEqual({
          version: '0.179.0',
          command: expectedCodexCmd,
        })
      })
    } finally {
      await manualOnlyAgents.stopAll()
    }

    // 2. When `pnpm` is on PATH, clicking update executes `pnpm add -g --global-dir ...`.
    const runnableAgents = createManager(`${pnpmHome}:${pnpmBinDir}`)
    try {
      await runnableAgents.list()
      expect(runnableAgents.status('opencode').cli?.method).toBe('pnpm')

      await runnableAgents.checkUpdates()
      await vi.waitFor(() => {
        expect(runnableAgents.status('opencode').cli?.update).toEqual({
          version: '2.6.3',
          command: expectedOpencodeCmd,
        })
      })

      await runnableAgents.updateCli('opencode')
      expect(ranPrograms).toEqual([
        {
          program: pnpmExe,
          args: ['add', '-g', '--global-dir', pnpmGlobalDir, '@opencode/cli@latest'],
        },
      ])
      expect(runnableAgents.status('opencode').cli?.update).toBeNull()
    } finally {
      homedirSpy.mockRestore()
      await runnableAgents.stopAll()
    }
  })

  it('detects pnpm 12 symlinked shims, global-virtual-store symlinks, and native shim sidecars (#7053)', async () => {
    const hash = '3111fef87e941e471bcc6687110383058e154fef0e476eb15783389638fccfe9'
    const root = await tempFolder('kettu-pnpm12-layouts-')
    const pnpmHome = path.join(root, 'Library', 'pnpm')
    const pnpmBinDir = path.join(pnpmHome, 'bin')
    const pnpmGlobalDir = path.join(pnpmHome, 'global')
    const storeLinkBin = path.join(
      pnpmHome,
      'store',
      'v11',
      'links',
      '@opencode+cli@2.5.1',
      'node_modules',
      '@opencode',
      'cli',
      'bin',
      'opencode.exe',
    )
    const groupPkgDir = path.join(pnpmGlobalDir, 'v11', hash, 'node_modules', '@opencode')
    const groupPkgLink = path.join(groupPkgDir, 'cli')

    await mkdir(path.dirname(storeLinkBin), { recursive: true })
    await mkdir(groupPkgDir, { recursive: true })
    await mkdir(pnpmBinDir, { recursive: true })
    await writeFile(storeLinkBin, '#!/bin/sh\necho 2.5.1\n', 'utf8')
    await chmod(storeLinkBin, 0o755)
    await symlink(path.dirname(path.dirname(storeLinkBin)), groupPkgLink)

    // Layout A: Relocatable pnpm 12 shim invoked via an external symlink in ~/.local/bin.
    const relocatableShim = path.join(pnpmBinDir, 'opencode-reloc')
    await writeFile(
      relocatableShim,
      [
        '#!/bin/sh',
        `exec "$basedir_abs"/'../global/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe'  "$@"`,
        `# cmd-shim-target=../global/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe`,
        '',
      ].join('\n'),
      'utf8',
    )
    await chmod(relocatableShim, 0o755)
    const localBinDir = path.join(root, '.local', 'bin')
    await mkdir(localBinDir, { recursive: true })
    const symlinkedShim = path.join(localBinDir, 'opencode')
    await symlink(relocatableShim, symlinkedShim)

    // Layout B: Direct symlink into `global/v11/<hash>` whose package links into `store/v11/links`.
    const directSymlinkBin = path.join(pnpmBinDir, 'opencode-link')
    await symlink(
      `../global/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe`,
      directSymlinkBin,
    )

    // Layout C: Native shim binary (> 64 KB) with `.pnpm-shim-v1-<name>-target` sidecar.
    const nativeShimBin = path.join(pnpmBinDir, 'opencode-native')
    await writeFile(nativeShimBin, Buffer.alloc(70 * 1024, 0x7f))
    await chmod(nativeShimBin, 0o755)
    await writeFile(
      path.join(pnpmBinDir, '.pnpm-shim-v1-opencode-native-target'),
      `exe:../global/v11/${hash}/node_modules/@opencode/cli/bin/opencode.exe`,
      'utf8',
    )

    const realPnpmGlobalDir = await realpath(pnpmGlobalDir)
    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(root)

    try {
      for (const [cliPath, expectedGlobalDir] of [
        [symlinkedShim, realPnpmGlobalDir],
        [directSymlinkBin, pnpmGlobalDir],
        [nativeShimBin, pnpmGlobalDir],
      ] as const) {
        const nodeRuntime = { command: process.execPath, env: {} }
        const env = new EnvironmentService({
          platform: 'darwin',
          nodeRuntime,
          baseEnv: { PATH: '/usr/bin', HOME: root },
          resolve: async ({ baseEnv }) => ({
            env: baseEnv,
            source: 'inherited',
            shell: null,
            durationMs: 0,
            warning: null,
          }),
          probe: async () => ({
            nodeVersion: process.version,
            npmPath: '/usr/bin/npm',
            nodePath: process.execPath,
          }),
        })
        const agents = new AgentManager({
          catalog: [OPENCODE],
          platform: 'darwin',
          nodeRuntime,
          appVersion: '0.0.0-test',
          env,
          diagnostics: new Diagnostics(),
          launcher: {
            launch: () => {
              throw new Error('not launched in this test')
            },
          },
          settings: () => makeSettings({ agents: { opencode: { enabled: true } } }),
          reportsDir: path.join(root, 'reports'),
          adaptersDir: root,
          detect: async () => ({
            ...availableBinaryDetection(cliPath),
            cli: { path: cliPath, version: '2.5.1', variable: null, problem: null },
          }),
          fetchLatest: async () => ({ adapterVersion: '2.6.3', cliVersion: null }),
          fetchRegistry: emptyRegistry,
          status: () => {},
          processes: () => {},
          authCommands: () => {},
        })

        try {
          await agents.list()
          expect(agents.status('opencode').cli?.method).toBe('pnpm')
          await agents.checkUpdates()
          const expectedCmd = formatCommand(
            {
              command: 'pnpm',
              args: ['add', '-g', '--global-dir', expectedGlobalDir, '@opencode/cli@latest'],
            },
            'darwin',
          )
          await vi.waitFor(() => {
            expect(agents.status('opencode').cli?.update).toEqual({
              version: '2.6.3',
              command: expectedCmd,
            })
          })
        } finally {
          await agents.stopAll()
        }
      }
    } finally {
      homedirSpy.mockRestore()
    }
  })
})

describe('Codex transient spawn EBUSY startup retry (#7028)', () => {
  interface FakeSpawnChild extends EventEmitter {
    pid: number | undefined
    stdin: PassThrough
    stdout: PassThrough
    stderr: PassThrough
    kill: () => boolean
  }

  function makeFakeChild(pid = 7028): FakeSpawnChild {
    const child = new EventEmitter() as FakeSpawnChild
    child.pid = pid
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = () => true
    return child
  }

  function makeCodexDriver(onClose?: () => void): Record<'codex-app-server', AgentDriver> {
    return {
      'codex-app-server': {
        kind: 'process',
        connect: () => {
          let resolveClosed!: () => void
          const closed = new Promise<void>((resolve) => {
            resolveClosed = resolve
          })
          let isClosed = false
          return {
            initialize: async (): Promise<AgentInit> => ({
              name: 'codex',
              version: '0.177.0',
              authMethods: [],
              raw: {},
              capabilities: {
                loadSession: true,
                listSessions: true,
                resumeSession: true,
                closeSession: false,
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
            }),
            authenticate: async () => {},
            openSession: async () => {
              throw new Error('not used')
            },
            loadSession: async () => {
              throw new Error('not used')
            },
            listSessions: async () => [],
            prompt: async () => ({ stopReason: 'end_turn' }),
            cancel: async () => {},
            setConfig: async () => [],
            answerPermission: () => {},
            close: () => {
              if (isClosed) return
              isClosed = true
              onClose?.()
              resolveClosed()
            },
            closed,
            get isClosed() {
              return isClosed
            },
          } as unknown as AgentConnection
        },
      },
    }
  }

  async function makeCodexManager(options: {
    launcher: AgentLauncher
    onConnectionClose?: () => void
    spawnRetryDelaysMs?: readonly number[]
  }) {
    const root = await tempFolder('kettu-codex-ebusy-')
    const codexExe = path.join(root, 'codex.exe')
    await writeFile(codexExe, '')
    const nodeRuntime = { command: process.execPath, env: {} }
    const diagnostics = new Diagnostics()
    const agents = new AgentManager({
      catalog: [CODEX],
      platform: 'win32',
      nodeRuntime,
      appVersion: '0.0.0-test',
      env: new EnvironmentService({
        platform: 'win32',
        nodeRuntime,
        baseEnv: { PATH: '', USERPROFILE: root },
        resolve: async ({ baseEnv }) => ({
          env: baseEnv,
          source: 'inherited',
          shell: null,
          durationMs: 0,
          warning: null,
        }),
        probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
      }),
      diagnostics,
      launcher: options.launcher,
      drivers: makeCodexDriver(options.onConnectionClose),
      settings: () => makeSettings({ agents: { codex: { enabled: true } } }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      detect: async () => ({
        ...availableBinaryDetection(codexExe, ['app-server']),
        cli: { path: codexExe, version: '0.177.0', variable: null, problem: null },
      }),
      ...(options.spawnRetryDelaysMs
        ? { timings: { spawnRetryDelaysMs: options.spawnRetryDelaysMs } }
        : {}),
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })
    return { agents, diagnostics }
  }

  it('recovers Codex startup via processLauncher after transient Windows spawn EBUSY errors', async () => {
    let attempts = 0
    const sleeps: number[] = []
    const healthy = makeFakeChild(7028)
    const launcher = processLauncher('win32', undefined, {
      retryDelaysMs: [10, 20, 40],
      sleep: async (ms) => {
        sleeps.push(ms)
        return true
      },
      spawnImpl: (() => {
        attempts++
        if (attempts <= 2) {
          throw Object.assign(new Error('spawn EBUSY'), { code: 'EBUSY', syscall: 'spawn' })
        }
        return healthy as unknown as ChildProcess
      }) as unknown as SpawnImpl,
    })

    const { agents, diagnostics } = await makeCodexManager({ launcher })
    try {
      const runtime = await agents.ensureReady('codex')
      expect(runtime.agentId).toBe('codex')
      expect(attempts).toBe(3)
      expect(sleeps).toEqual([10, 20])
      expect(agents.status('codex').state).toBe('ready')
      const retryEvents = diagnostics
        .agentEvents('codex')
        .filter((entry) => entry.event === 'spawn retry')
      expect(retryEvents).toHaveLength(2)
    } finally {
      healthy.emit('exit', 0, null)
      await agents.stopAll()
    }
  })

  it('surfaces persistent spawn EBUSY cleanly without double-retrying when processLauncher exhausts retries', async () => {
    let attempts = 0
    const launcher = processLauncher('win32', undefined, {
      retryDelaysMs: [5, 10],
      sleep: async () => true,
      spawnImpl: (() => {
        attempts++
        throw Object.assign(new Error('spawn EBUSY'), { code: 'EBUSY', syscall: 'spawn' })
      }) as unknown as SpawnImpl,
    })

    const { agents } = await makeCodexManager({
      launcher,
      spawnRetryDelaysMs: [5, 10],
    })
    try {
      await expect(agents.ensureReady('codex')).rejects.toMatchObject({
        code: 'agent_unavailable',
        message: expect.stringContaining('spawn EBUSY'),
      })
      // Bounded single retry loop in processLauncher (1 initial + 2 retries = 3 attempts, never 3*3).
      expect(attempts).toBe(3)
      expect(agents.status('codex').state).toBe('failed')
      expect(agents.status('codex').detail).toContain('spawn EBUSY')
    } finally {
      await agents.stopAll()
    }
  })

  it('aborts Codex spawn retry backoff cleanly on host stopAll without marking Codex failed', async () => {
    let attempts = 0
    let markSleeping!: () => void
    const enteredBackoff = new Promise<void>((resolve) => {
      markSleeping = resolve
    })
    const launcher = processLauncher('win32', undefined, {
      retryDelaysMs: [5_000, 5_000],
      sleep: (ms, signal) => {
        markSleeping()
        return sleepWithAbort(ms, signal)
      },
      spawnImpl: (() => {
        attempts++
        throw Object.assign(new Error('spawn EBUSY'), { code: 'EBUSY', syscall: 'spawn' })
      }) as unknown as SpawnImpl,
    })

    const { agents } = await makeCodexManager({ launcher })
    const starting = agents.ensureReady('codex').catch((error: unknown) => error)
    await enteredBackoff

    const stopStart = Date.now()
    await agents.stopAll()
    const error = await starting
    expect(Date.now() - stopStart).toBeLessThan(1_000)
    expect(attempts).toBe(1)
    expect(error).toMatchObject({ code: 'agent_unavailable' })
    expect(agents.status('codex').state).not.toBe('failed')
  })

  it('retries pre-ready async EBUSY exits for sync-only launchers and cleans up failed attempts', async () => {
    let attempts = 0
    let stopCalls = 0
    let connectionCloses = 0
    let resolveHealthyExit!: (info: ExitInfo) => void
    const launcher: AgentLauncher = {
      launch: () => {
        attempts++
        if (attempts === 1) {
          const info: ExitInfo = {
            code: null,
            signal: null,
            error: 'spawn EBUSY',
            errorCode: 'EBUSY',
          }
          return {
            pid: null,
            startedAt: Date.now(),
            exited: Promise.resolve(info),
            hasExited: true,
            stop: async () => {
              stopCalls++
              return info
            },
            kill: async () => {},
            transport: {
              kind: 'stdio',
              stdin: new PassThrough(),
              stdout: new PassThrough(),
            },
          }
        }
        let exitedDone = false
        const exited = new Promise<ExitInfo>((resolve) => {
          resolveHealthyExit = (info) => {
            exitedDone = true
            resolve(info)
          }
        })
        return {
          pid: 7029,
          startedAt: Date.now(),
          exited,
          get hasExited() {
            return exitedDone
          },
          stop: async () => {
            const info: ExitInfo = { code: 0, signal: null }
            resolveHealthyExit(info)
            return info
          },
          kill: async () => {
            resolveHealthyExit({ code: null, signal: 'SIGKILL' })
          },
          transport: {
            kind: 'stdio',
            stdin: new PassThrough(),
            stdout: new PassThrough(),
          },
        }
      },
    }

    const { agents } = await makeCodexManager({
      launcher,
      onConnectionClose: () => {
        connectionCloses++
      },
      spawnRetryDelaysMs: [5, 10],
    })
    try {
      const runtime = await agents.ensureReady('codex')
      expect(runtime.agentId).toBe('codex')
      expect(attempts).toBe(2)
      expect(stopCalls).toBe(1)
      expect(connectionCloses).toBe(1)
      expect(agents.status('codex').state).toBe('ready')
    } finally {
      await agents.stopAll()
    }
  })

  it('cancels sync-only launcher retry backoff on agents.stop() without marking Codex failed', async () => {
    let attempts = 0
    let markAttempted!: () => void
    const attempted = new Promise<void>((resolve) => {
      markAttempted = resolve
    })
    const launcher: AgentLauncher = {
      launch: () => {
        attempts++
        markAttempted()
        throw Object.assign(new Error('spawn EBUSY'), { code: 'EBUSY', syscall: 'spawn' })
      },
    }

    const { agents, diagnostics } = await makeCodexManager({
      launcher,
      spawnRetryDelaysMs: [5_000, 5_000],
    })
    try {
      const starting = agents.ensureReady('codex').catch((error: unknown) => error)
      await attempted
      await vi.waitFor(() => {
        expect(
          diagnostics.agentEvents('codex').some((entry) => entry.event === 'spawn retry'),
        ).toBe(true)
      })
      const stopStart = Date.now()
      await agents.stop('codex')
      const error = await starting
      expect(Date.now() - stopStart).toBeLessThan(1_000)
      expect(attempts).toBe(1)
      expect(error).toMatchObject({ code: 'agent_unavailable' })
      expect(agents.status('codex').state).toBe('available')
    } finally {
      await agents.stopAll()
    }
  })
})

describe('agent update checks and the copy an update changes (#6633)', () => {
  const PACKAGE = path.join('node_modules', '@opencode', 'cli', 'bin', 'opencode.exe')

  async function executable(file: string): Promise<string> {
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, 'program')
    await chmod(file, 0o755)
    return file
  }

  /** A manager whose OpenCode is `program`, with every request and command recorded, none run. */
  async function fixture(root: string, program: string, extraEnv: Record<string, string> = {}) {
    const tools = path.join(root, 'tools')
    for (const tool of ['npm', 'pnpm', 'yarn', 'bun']) await executable(path.join(tools, tool))
    const nodeRuntime = { command: process.execPath, env: {} }
    const env = new EnvironmentService({
      platform: 'linux',
      nodeRuntime,
      baseEnv: { PATH: tools, HOME: root, ...extraEnv },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({
        nodeVersion: process.version,
        npmPath: path.join(tools, 'npm'),
        nodePath: process.execPath,
      }),
    })
    const requests: string[] = []
    const ran: { program: string; args: string[]; bunInstall: string | undefined }[] = []
    const state = {
      version: '2.5.1',
      latest: '2.6.3',
      settings: makeSettings(),
      broken: false,
    }
    const agents = new AgentManager({
      catalog: [OPENCODE],
      platform: 'linux',
      nodeRuntime,
      appVersion: '0.0.0-test',
      env,
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          throw new Error('not launched in this test')
        },
      },
      timings: { updateDelayMs: 5, updateIntervalMs: 5, registryIntervalMs: 5 },
      settings: () => state.settings,
      reportsDir: path.join(root, 'reports'),
      adaptersDir: path.join(root, 'adapters'),
      detect: async () => ({
        ...availableBinaryDetection(program),
        cli: state.broken
          ? {
              path: program,
              version: null,
              variable: null,
              problem: { kind: 'failed', reason: 'Error: Missing optional dependency' },
            }
          : { path: program, version: state.version, variable: null, problem: null },
      }),
      fetchLatest: async ({ package: name }) => {
        requests.push(name)
        return { adapterVersion: state.latest, cliVersion: null }
      },
      fetchProgramLatest: async ({ name }) => {
        requests.push(name)
        return state.latest
      },
      fetchRegistry: async () => {
        requests.push('registry')
        return new Map()
      },
      runProgram: async (run) => {
        ran.push({ program: run.program, args: [...run.args], bunInstall: run.env.BUN_INSTALL })
        if (run.args[0] !== 'prefix') {
          state.version = '2.6.3'
          state.broken = false
        }
        return {
          code: 0,
          signal: null,
          output: new TextRing(1024),
          stdout: '',
          timedOut: false,
          aborted: false,
        }
      },
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })
    const change = async (overrides: Partial<HostSettings>): Promise<void> => {
      const previous = state.settings
      state.settings = { ...previous, ...overrides }
      await agents.settingsChanged(previous, state.settings)
    }
    const release = (version: string): void => {
      state.latest = version
    }
    const breakProgram = (): void => {
      state.broken = true
    }
    return { agents, requests, ran, tools, change, release, breakProgram }
  }

  it('updates the copy in use with the package manager that installed it', async () => {
    const latest = '@opencode/cli@latest'
    const cases = [
      {
        manager: 'npm',
        folder: 'prefix/lib',
        args: (root: string) => ['install', '-g', '--prefix', path.join(root, 'prefix'), latest],
      },
      {
        manager: 'pnpm',
        folder: 'pnpm/global/5',
        args: (root: string) => [
          'add',
          '-g',
          '--global-dir',
          path.join(root, 'pnpm/global'),
          latest,
        ],
      },
      {
        manager: 'yarn',
        folder: '.config/yarn/global',
        args: (root: string) => [
          'global',
          'add',
          '--global-folder',
          path.join(root, '.config/yarn/global'),
          latest,
        ],
      },
      { manager: 'bun', folder: '.bun/install/global', args: () => ['add', '-g', latest] },
      {
        manager: 'bun',
        folder: 'other-bun/install/global',
        args: () => ['add', '-g', latest],
        bunInstall: 'other-bun',
      },
    ]
    for (const { manager, folder, args, bunInstall } of cases) {
      const root = await realpath(await tempFolder('kettu-update-route-'))
      // A second copy, which npm installed, stays as it is.
      await executable(path.join(root, 'second/lib', PACKAGE))
      const target = await executable(path.join(root, folder, PACKAGE))
      const program = path.join(root, 'bin', 'opencode')
      await mkdir(path.dirname(program))
      await symlink(target, program)
      const { agents, ran, tools } = await fixture(root, program)
      try {
        await agents.checkUpdates()
        await vi.waitFor(() => expect(agents.status('opencode').cli?.update).toBeTruthy())
        const { cli } = agents.status('opencode')
        expect(cli?.method).toBe(manager)
        expect(cli?.installed?.path).toBe(program)
        const folderOfBun = bunInstall ? path.join(root, bunInstall) : undefined
        expect(cli?.update?.command).toBe(
          formatCommand(
            {
              command: manager,
              args: args(root),
              ...(folderOfBun ? { env: { BUN_INSTALL: folderOfBun } } : {}),
            },
            'linux',
          ),
        )
        await agents.updateCli('opencode')
        expect(ran).toHaveLength(1)
        expect(ran[0]?.program).toBe(path.join(tools, manager))
        expect(ran[0]?.args.slice(0, args(root).length)).toEqual(args(root))
        expect(ran[0]?.bunInstall).toBe(folderOfBun)
      } finally {
        await agents.stopAll()
      }
    }
  })

  it('offers no command, and says why, for a copy it cannot place', async () => {
    const cases = [
      {
        folder: '.volta/tools/image/packages/@opencode/cli/lib',
        manual: { reason: 'manager', manager: 'Volta' },
      },
      {
        folder: 'mise/installs/npm-opencode-cli/2.5.1/lib',
        manual: { reason: 'manager', manager: 'mise' },
      },
      { folder: 'project', manual: { reason: 'not-global', manager: 'npm' }, named: true },
      {
        folder: 'app/lib',
        project: true,
        manual: { reason: 'not-global', manager: 'npm' },
        named: true,
      },
      {
        folder: 'pnpm/store/v11/links/@opencode/cli/2.5.1/abc',
        manual: { reason: 'not-global', manager: 'pnpm' },
      },
    ]
    for (const { folder, project, manual, named } of cases) {
      const root = await realpath(await tempFolder('kettu-update-unplaced-'))
      const program = await executable(path.join(root, folder, PACKAGE))
      if (project) {
        await writeFile(
          path.join(root, folder, 'package.json'),
          '{"dependencies":{"@opencode/cli":"^2.5.1"}}',
        )
      }
      const { agents, ran } = await fixture(root, program)
      try {
        await agents.checkUpdates()
        const { cli } = agents.status('opencode')
        expect(cli?.newerVersion).toBe('2.6.3')
        expect(cli?.update).toBeNull()
        expect(cli?.manual).toEqual({
          ...manual,
          ...(named ? { folder: path.join(root, folder) } : {}),
        })
        await expect(agents.updateCli('opencode')).rejects.toThrow()
        // All that ran is the question which folder is npm's own.
        expect(ran.filter((run) => run.args.join(' ') !== 'prefix -g')).toEqual([])
      } finally {
        await agents.stopAll()
      }
    }
  })

  it('updates a global copy beside a package.json that is not about it (#9985)', async () => {
    const root = await realpath(await tempFolder('kettu-update-stray-'))
    const program = await executable(path.join(root, 'prefix/lib', PACKAGE))
    await writeFile(
      path.join(root, 'prefix/lib/package.json'),
      '{"dependencies":{"@deepseek-ai/dsh":"0.1.0-rc.6"}}',
    )
    const { agents, ran } = await fixture(root, program)
    try {
      await agents.checkUpdates()
      await vi.waitFor(() => expect(agents.status('opencode').cli?.update).toBeTruthy())
      expect(agents.status('opencode').cli?.manual).toBeUndefined()
      expect(ran).toEqual([])
    } finally {
      await agents.stopAll()
    }
  })

  it('installs a program that cannot run again the way it was installed (#9836)', async () => {
    const root = await realpath(await tempFolder('kettu-update-broken-'))
    const program = await executable(path.join(root, 'prefix/lib', PACKAGE))
    const { agents, ran, breakProgram } = await fixture(root, program)
    try {
      breakProgram()
      await agents.list()
      const args = ['install', '-g', '--prefix', path.join(root, 'prefix'), '@opencode/cli@latest']
      await vi.waitFor(() =>
        expect(agents.status('opencode').cli?.reinstall).toBe(['npm', ...args].join(' ')),
      )
      await agents.updateCli('opencode')
      expect(ran[0]?.args.slice(0, args.length)).toEqual(args)
      expect(agents.status('opencode').cli?.reinstall).toBeUndefined()
    } finally {
      await agents.stopAll()
    }
  })

  it('keeps a version skipped until a newer one is out or the skip is stopped', async () => {
    const root = await realpath(await tempFolder('kettu-update-skip-'))
    const program = await executable(path.join(root, 'prefix/lib', PACKAGE))
    const { agents, ran, change, release } = await fixture(root, program)
    const skipped = () => skippedAgentVersion(agents.status('opencode'))
    try {
      await agents.checkUpdates()
      expect(skipped()).toBeNull()
      await agents.skipUpdate('opencode')
      expect(skipped()).toBe('2.6.3')
      await agents.checkUpdates()
      expect(skipped()).toBe('2.6.3')

      await agents.unskipUpdate('opencode')
      expect(agents.status('opencode').updateSkipped).toBe(false)
      expect(skipped()).toBeNull()

      await agents.skipUpdate('opencode')
      release('2.6.4')
      await agents.checkUpdates()
      expect(agents.status('opencode').cli?.update?.version).toBe('2.6.4')
      expect(agents.status('opencode').updateSkipped).toBe(false)
      expect(skipped()).toBeNull()

      // With the checks off nothing reminds of it, but that is not the user's skip.
      await change({ checkAgentUpdates: false })
      await agents.checkUpdates()
      expect(agents.status('opencode').updateSkipped).toBe(true)
      expect(skipped()).toBeNull()
      expect(ran).toEqual([])
    } finally {
      await agents.stopAll()
    }
  })

  it('asks for nothing by itself while the checks are off, and still checks by hand', async () => {
    const root = await realpath(await tempFolder('kettu-update-switch-'))
    const program = await executable(path.join(root, 'prefix/lib', PACKAGE))
    const { agents, requests, change } = await fixture(root, program)
    const pause = () => new Promise((resolve) => setTimeout(resolve, 60))
    try {
      await agents.list()
      agents.scheduleUpdateChecks()
      agents.scheduleRegistryReads()
      await vi.waitFor(() => expect(agents.status('opencode').cli?.update).toBeTruthy())
      await vi.waitFor(() => expect(requests).toContain('registry'))
      expect(agents.status('opencode').updateSkipped).toBe(false)

      // Off: the offer shown goes at once, and no timer asks again.
      await change({ checkAgentUpdates: false })
      const off = agents.status('opencode')
      expect(off).toMatchObject({ updateChecksOff: true, update: null, updateCheckedAt: null })
      expect(off.cli).toMatchObject({ update: null, newerVersion: null })
      await pause()
      requests.length = 0
      agents.scheduleUpdateChecks()
      agents.scheduleRegistryReads()
      await agents.redetect()
      await pause()
      expect(requests).toEqual([])

      // By hand: what it finds shows on the agent's page, but counts as no notice.
      await agents.checkUpdates()
      expect(requests).not.toEqual([])
      const byHand = agents.status('opencode')
      expect(byHand.cli?.update?.version).toBe('2.6.3')
      expect(byHand.updateSkipped).toBe(true)
      requests.length = 0
      await pause()
      expect(requests).toEqual([])

      // On again without a restart.
      await change({ checkAgentUpdates: true })
      expect(agents.status('opencode').updateChecksOff).toBeUndefined()
      expect(agents.status('opencode').updateSkipped).toBe(false)
      await vi.waitFor(() => expect(requests).toContain('registry'))
    } finally {
      await agents.stopAll()
    }
  })

  it('keeps @minimax-ai/code-acp and global @minimax-ai/code updates and uninstalls separate', async () => {
    const root = await realpath(await tempFolder('kettu-minimax-split-'))
    const prefix = path.join(root, 'prefix')
    const cliEntry = path.join(prefix, 'lib', 'node_modules', '@minimax-ai', 'code', 'cli.js')
    await mkdir(path.dirname(cliEntry), { recursive: true })
    await writeFile(cliEntry, '#!/usr/bin/env node\n')
    await chmod(cliEntry, 0o755)
    const npm = path.join(root, 'bin', 'npm')
    await mkdir(path.dirname(npm), { recursive: true })
    await writeFile(npm, '#!/bin/sh\n')
    await chmod(npm, 0o755)

    const fetchedPackages: string[] = []
    const ranPrograms: Array<{ program: string; args: string[] }> = []
    let useUserMcode = true
    const managedEntry = path.join(
      root,
      'adapters',
      'minimax',
      '0.9.2',
      'node_modules',
      '@minimax-ai',
      'code-acp',
      'acp.js',
    )

    const env = new EnvironmentService({
      platform: 'darwin',
      nodeRuntime: { command: process.execPath, env: {} },
      baseEnv: { PATH: path.dirname(npm), HOME: root },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({ nodeVersion: '22.19.0', npmPath: npm, nodePath: process.execPath }),
    })

    const agents = new AgentManager({
      catalog: [MINIMAX],
      platform: 'darwin',
      nodeRuntime: { command: process.execPath, env: {} },
      appVersion: '0.1.0-test',
      env,
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          throw new Error('unexpected launch')
        },
      },
      settings: () => makeSettings({ agents: { minimax: { enabled: true } } }),
      reportsDir: path.join(root, 'reports'),
      adaptersDir: path.join(root, 'adapters'),
      detect: async () =>
        useUserMcode
          ? {
              state: 'available',
              spec: {
                command: cliEntry,
                args: ['acp'],
                env: {},
                shell: false,
                display: { command: cliEntry, args: ['acp'], env: {} },
              },
              adapter: null,
              cli: { path: cliEntry, version: '0.9.2', variable: null, problem: null },
            }
          : {
              state: 'available',
              spec: {
                command: process.execPath,
                args: [managedEntry, 'acp'],
                env: {},
                shell: false,
                display: { command: process.execPath, args: [managedEntry, 'acp'], env: {} },
                version: '0.9.2',
              },
              adapter: {
                package: '@minimax-ai/code-acp',
                version: '0.9.2',
                installed: true,
                current: {
                  version: '0.9.2',
                  dir: path.join(root, 'adapters', 'minimax', '0.9.2'),
                  entry: managedEntry,
                  installedAt: 1,
                },
                node: process.execPath,
                nodeVersion: '22.19.0',
                npm,
                fallback: null,
              },
            },
      fetchLatest: async (options) => {
        fetchedPackages.push(options.package)
        return { adapterVersion: '0.9.3', cliVersion: null }
      },
      fetchRegistry: async () => BUNDLED.registry,
      runProgram: async (options) => {
        ranPrograms.push({ program: options.program, args: [...options.args] })
        return {
          code: 0,
          signal: null,
          stdout: '',
          stderr: '',
          output: new TextRing(1024),
          timedOut: false,
          aborted: false,
        }
      },
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    try {
      // 1. User's global mcode (@minimax-ai/code): checks, updates and uninstalls @minimax-ai/code.
      await agents.checkUpdates()
      expect(fetchedPackages).toEqual(['@minimax-ai/code'])
      const withUserCli = agents.status('minimax')
      expect(withUserCli.package).toBeNull()
      expect(withUserCli.automatic).toBeNull()
      expect(withUserCli.cli?.command).toBe('mcode')
      expect(withUserCli.cli?.newerVersion).toBe('0.9.3')
      await vi.waitFor(() =>
        expect(agents.status('minimax').cli?.update?.command).toBe(
          `npm install -g --prefix ${prefix} @minimax-ai/code@latest`,
        ),
      )
      expect(withUserCli.uninstallCommand).toBe(
        `npm uninstall -g --prefix ${prefix} @minimax-ai/code`,
      )

      // 2. Managed @minimax-ai/code-acp (no user mcode): follows ACP Registry, never queries or
      // uninstalls @minimax-ai/code globally.
      fetchedPackages.length = 0
      useUserMcode = false
      await agents.check('minimax')
      await agents.checkUpdates()
      expect(fetchedPackages).toEqual([])
      const withManaged = agents.status('minimax')
      expect(withManaged.package).toEqual({
        name: '@minimax-ai/code-acp',
        version: '0.9.2',
        installed: true,
      })
      expect(withManaged.automatic?.follows).toBe('registry')
      expect(withManaged.uninstallCommand).toBeNull()

      const uninstallResult = await agents.uninstall('minimax', true)
      expect(uninstallResult).toEqual({ command: null, error: null })
      expect(ranPrograms).toEqual([])
    } finally {
      await agents.stopAll()
    }
  })
})

describe('AgentManager.uninstall guard (#11235)', () => {
  it('fails cleanly without logging removal when a harness is already not-installed with nothing to remove', async () => {
    const root = await tempFolder('kettu-uninstall-guard-')
    const nodeRuntime = { command: process.execPath, env: {} }
    const diagnostics = new Diagnostics()
    const eventSpy = vi.spyOn(diagnostics, 'event')
    let currentSettings = makeSettings({ locale: 'en' })
    let detectResult: Detection = {
      state: 'not-installed',
      detail: 'Google Antigravity is not installed.',
      reason: { kind: 'not-installed' },
    }

    const agents = new AgentManager({
      catalog: [ANTIGRAVITY, CLAUDE_CODE],
      platform: 'linux',
      nodeRuntime,
      appVersion: '0.1.109',
      env: new EnvironmentService({
        platform: 'linux',
        nodeRuntime,
        baseEnv: { PATH: '', HOME: root },
        resolve: async ({ baseEnv }) => ({
          env: baseEnv,
          source: 'inherited',
          shell: null,
          durationMs: 0,
          warning: null,
        }),
        probe: async () => ({
          nodeVersion: '22.19.0',
          npmPath: '/usr/local/bin/npm',
          nodePath: process.execPath,
        }),
      }),
      diagnostics,
      detect: async (def): Promise<Detection> =>
        def.id === 'antigravity'
          ? detectResult
          : {
              state: 'available',
              spec: null,
              adapter: {
                package: '@anthropic-ai/claude-agent-sdk',
                version: '0.3.0',
                installed: false,
                current: null,
                node: process.execPath,
                nodeVersion: '22.19.0',
                npm: '/usr/local/bin/npm',
                fallback: null,
              },
            },
      launcher: {
        launch: () => {
          throw new Error('should not launch real agent')
        },
      },
      settings: () => currentSettings,
      reportsDir: path.join(root, 'reports'),
      adaptersDir: path.join(root, 'adapters'),
      fetchRegistry: emptyRegistry,
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    try {
      await agents.list()
      expect(agents.status('antigravity')).toMatchObject({
        state: 'not-installed',
        uninstalled: false,
        release: null,
        binaryOverride: null,
      })

      // 1. Not-installed binary harness with no CLI, release, override, or adapter folder fails cleanly.
      await expect(agents.uninstall('antigravity', false)).rejects.toMatchObject({
        code: 'invalid_params',
      })
      expect(eventSpy).not.toHaveBeenCalledWith('antigravity', 'uninstall', expect.anything())

      // 2. Package harness awaiting initial install (no package on disk, no CLI, no override) also fails cleanly.
      await expect(agents.uninstall('claude-code', false)).rejects.toMatchObject({
        code: 'invalid_params',
      })
      expect(eventSpy).not.toHaveBeenCalledWith('claude-code', 'uninstall', expect.anything())

      // 3. When a Kettu adapter folder exists on disk, uninstall succeeds and removes it; a second call fails cleanly.
      const adapterDir = path.join(root, 'adapters', 'antigravity')
      await mkdir(adapterDir, { recursive: true })
      await writeFile(path.join(adapterDir, 'marker'), 'installed', 'utf8')
      await expect(agents.uninstall('antigravity', false)).resolves.toEqual({
        command: null,
        error: null,
      })
      expect(eventSpy).toHaveBeenCalledWith(
        'antigravity',
        'uninstall',
        'removed what Kettu installed',
      )

      eventSpy.mockClear()
      await expect(agents.uninstall('antigravity', false)).rejects.toMatchObject({
        code: 'invalid_params',
      })
      expect(eventSpy).not.toHaveBeenCalledWith('antigravity', 'uninstall', expect.anything())

      // 4. Custom binaryPath override allows uninstall even when detection reports not-installed.
      currentSettings = makeSettings({
        locale: 'en',
        agents: { antigravity: { binaryPath: '/custom/missing/agy' } },
      })
      await agents.redetect()
      await expect(agents.uninstall('antigravity', false)).resolves.toEqual({
        command: null,
        error: null,
      })
      expect(eventSpy).toHaveBeenCalledWith(
        'antigravity',
        'uninstall',
        'removed what Kettu installed',
      )

      // 5. Installed binary on PATH still allows uninstall (to remove from Kettu).
      currentSettings = makeSettings({ locale: 'en' })
      detectResult = availableBinaryDetection('/usr/local/bin/agy', ['acp'])
      await agents.redetect()
      eventSpy.mockClear()
      await expect(agents.uninstall('antigravity', false)).resolves.toEqual({
        command: null,
        error: null,
      })
      expect(eventSpy).toHaveBeenCalledWith(
        'antigravity',
        'uninstall',
        'removed what Kettu installed',
      )
    } finally {
      await agents.stopAll()
    }
  })
})
