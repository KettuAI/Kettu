// 回归测试：验证会话在 auth_required（如 401 凭据失效）或 failed 停滞态时，
// 仍允许通过 sessions.switchAgent / sessions.retry / sessions.setProvider 切换到其他智能体或服务商恢复会话，
// 同时禁止不切换目标的直接发送以及运行中切换。

import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentProvidersConfig } from '@shared/agent-providers'
import type { ModelProvider } from '@shared/providers'
import type { AgentId, ConfigOption, StopReason } from '@shared/thread'
import { agentOptionsFile, AgentOptionsStore } from '../agent-options'
import type { AgentManager } from '../agents'
import { configBackupsLedgerFile, SealedConfigBackups } from '../config-backup'
import {
  AgentRequestError,
  type AgentConnection,
  type PromptBlock,
  type PromptResult,
  type SessionTarget,
} from '../connection'
import { Diagnostics } from '../diagnostics'
import { HostError } from '../errors'
import type { Projects } from '../projects'
import { AgentProviderManager } from '../providers/manager'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from './deps'
import { returnedFile, sessionsFile } from '../storage'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const tempDirs: string[] = []
const managers: SessionManager[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const mgr of managers.splice(0)) {
    mgr.shutdown()
    await mgr.flush()
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function makeProvider(id: string, name: string): ModelProvider {
  return {
    id,
    name,
    icon: id,
    kind: 'custom',
    presetId: null,
    followPresetUpdates: false,
    endpoints: { anthropic: `https://${id}.example.com/anthropic` },
    authKind: 'bearer',
    headers: {},
    isLocal: false,
    key: { set: true, last4: '1234' },
    currency: null,
    balanceSpec: null,
    balance: null,
    budget: null,
    models: [
      {
        id: 'claude-opus-5-5',
        name: 'Claude Opus 5.5',
        contextWindow: 200_000,
        price: null,
        enabled: true,
        source: 'custom',
      },
    ],
    status: { state: 'connected', checkedAt: 1, latencyMs: 10, error: null },
    createdAt: 1,
    updatedAt: 1,
  }
}

async function createStoppedSwitchHarness(options?: {
  onNewSession?: (agentId: AgentId) => Promise<void> | void
  onResumeSession?: (agentId: AgentId, acpSessionId: string) => Promise<void> | void
  onPrompt?: (
    agentId: AgentId,
    acpId: string,
    text: string,
    target: SessionTarget | undefined,
  ) => Promise<PromptResult>
}) {
  const dir = await makeTempDir('kettu-switch-stopped-')
  const repoDir = path.join(dir, 'repo')
  await mkdir(repoDir, { recursive: true })

  const providers = [makeProvider('provider-a', 'Provider A')]
  const providerMap = new Map(providers.map((p) => [p.id, p]))
  const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = {
    'claude-code': {
      bindings: [{ providerId: 'provider-a', mainModel: 'claude-opus-5-5' }],
    },
  }
  const key = randomBytes(32)
  const agentProviders = new AgentProviderManager({
    agents: {
      harnessOf: (id) => (id === 'claude-code' ? 'claude-code' : null),
      nameOf: (id) => (id === 'claude-code' ? 'Claude Code' : 'Google Antigravity'),
      envOf: () => ({}),
      configDirOf: () => null,
      listAgentIds: () => ['antigravity', 'claude-code'],
    },
    persistence: {
      read: (id) => persisted[id] ?? { bindings: [] },
      write: async (id, cfg) => {
        persisted[id] = cfg
      },
      readAll: () => ({ ...persisted }),
    },
    platform: 'darwin',
    home: dir,
    port: {
      listProviders: async () => providers,
      getProvider: async (id) => providerMap.get(id) ?? null,
      listPresets: async () => [],
      readProviderKey: async () => 'sk-test-key',
      importProvider: async () => providers[0]!,
    },
    backups: new SealedConfigBackups({
      folder: path.join(dir, 'backups'),
      ledger: configBackupsLedgerFile(path.join(dir, 'backups.json'), () => {}),
      log: () => {},
      key: () => key,
    }),
  })

  let acpSeq = 0
  let msgSeq = 0
  const targets = new Map<string, SessionTarget>()
  const promptCalls: { agentId: AgentId; acpId: string; text: string }[] = []

  const emitReply = (target: SessionTarget | undefined, markdown: string) => {
    target?.apply({
      patches: [
        {
          op: 'entry.add',
          entry: {
            kind: 'agent',
            id: `m:reply-${++msgSeq}`,
            markdown,
            attachments: [],
            streaming: false,
          },
        },
      ],
      effects: [],
    })
  }

  const makeConfig = (modelValue: string): ConfigOption[] => [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: modelValue,
      choices: [{ value: modelValue, name: modelValue }],
    },
  ]

  const runtimeFor = (agentId: AgentId) => {
    const modelValue = agentId === 'claude-code' ? 'claude-opus-5-5' : 'gemini-4-neon'
    const connection: Partial<AgentConnection> = {
      isClosed: false,
      newSession: async () => {
        await options?.onNewSession?.(agentId)
        return { sessionId: `acp-${agentId}-${++acpSeq}`, config: makeConfig(modelValue) }
      },
      resumeSession: async (acpSessionId) => {
        await options?.onResumeSession?.(agentId, acpSessionId)
        return {
          sessionId: acpSessionId,
          config: makeConfig(modelValue),
        }
      },
      setConfigOption: async () => makeConfig(modelValue),
      prompt: async (acpId, blocks: readonly PromptBlock[]) => {
        const text = blocks
          .flatMap((b) => (b.type === 'text' ? [b.text] : []))
          .join('\n')
          .trim()
        promptCalls.push({ agentId, acpId, text })
        if (options?.onPrompt) {
          return options.onPrompt(agentId, acpId, text, targets.get(acpId))
        }
        emitReply(targets.get(acpId), `Reply from ${agentId}`)
        return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
      },
      cancel: async () => {},
      register: (acpId, target) => {
        targets.set(acpId, target)
      },
      unregister: (acpId) => {
        targets.delete(acpId)
      },
      reopen: () => {},
      closeSession: async () => {},
    }
    return {
      init: { capabilities: { resumeSession: true, closeSession: true } },
      connection,
    }
  }

  const runtimes = new Map<AgentId, ReturnType<typeof runtimeFor>>([
    ['antigravity', runtimeFor('antigravity')],
    ['claude-code', runtimeFor('claude-code')],
  ])

  const optionsStore = new AgentOptionsStore({
    file: agentOptionsFile(dir, () => {}),
    changed: () => {},
  })
  await optionsStore.load()
  optionsStore.started('antigravity', makeConfig('gemini-4-neon'))
  optionsStore.started('claude-code', makeConfig('claude-opus-5-5'))

  const makeManager = () => {
    const mgr = new SessionManager({
      platform: 'darwin',
      agents: {
        has: (id: AgentId) => runtimes.has(id),
        name: (id: AgentId) => (id === 'claude-code' ? 'Claude Code' : 'Google Antigravity'),
        isDisabled: () => false,
        assertEnabled: () => {},
        runningConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_agentId: string, config: unknown[]) => config,
        status: () => ({
          capabilities: { steering: false },
          signIn: 'signed-in',
        }),
        whileOpening: (_agentId: string, start: Promise<unknown>) => start,
        runtime: (id: AgentId) => runtimes.get(id),
        ensureReady: async (id: AgentId) => runtimes.get(id)!,
        authRequired: vi.fn(),
        signedIn: vi.fn(),
      } as unknown as AgentManager,
      agentProviders,
      options: optionsStore,
      projects: {
        list: () => [],
        find: () => null,
        resolveDirectory: async (folder: string) => folder,
        add: async () => {},
      } as unknown as Projects,
      scratch: { contains: () => false, create: async () => dir } as unknown as ScratchFolders,
      file: sessionsFile(dir, () => {}),
      returned: returnedFile(dir, () => {}),
      portOpen: () => true,
      threads: null,
      reportsDir: path.join(dir, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events: new Proxy({}, { get: () => () => {} }) as SessionEvents,
      settings: () => ({ startModes: {} }) as never,
    })
    managers.push(mgr)
    return mgr
  }

  const sessions = makeManager()

  return { sessions, makeManager, repoDir, promptCalls, emitReply }
}

describe('stopped-state agent & provider switching (auth_required / failed)', () => {
  it('allows sessions.switchAgent to hand over from auth_required (401) to another agent, while rejecting same-agent sends', async () => {
    let agyTurns = 0
    const { sessions, repoDir, promptCalls, emitReply } = await createStoppedSwitchHarness({
      onPrompt: async (agentId, _acpId, _text, target) => {
        if (agentId === 'antigravity') {
          agyTurns += 1
          if (agyTurns === 2) {
            throw new AgentRequestError('auth_required', 'HTTP 401 unauthorized')
          }
        }
        emitReply(target, `Reply from ${agentId}`)
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })
    await sessions.load()

    const created = await sessions.create(
      {
        agentId: 'antigravity',
        projectPath: repoDir,
        prompt: [{ type: 'text', text: 'First turn context' }],
      },
      'win-1',
    )
    const sid = created.id
    await vi.waitFor(() => {
      expect(sessions.summary(sid).status).toBe('ready')
    })

    await sessions.prompt(sid, [{ type: 'text', text: 'continue' }], 'win-1')
    await vi.waitFor(() => {
      expect(sessions.summary(sid).status).toBe('auth_required')
    })

    // 停留在同一失效智能体且未切换服务商时，仍必须拒绝发送。
    await expect(
      sessions.switchAgent({
        sessionId: sid,
        agentId: 'antigravity',
        content: [{ type: 'text', text: 'should stay blocked' }],
      }),
    ).rejects.toThrow(HostError)
    expect(sessions.summary(sid).status).toBe('auth_required')

    // 切换到其他智能体并发送新消息时，应顺利交接上下文并退出 auth_required。
    await sessions.switchAgent({
      sessionId: sid,
      agentId: 'claude-code',
      content: [{ type: 'text', text: 'Please finish this' }],
    })
    await vi.waitFor(() => {
      expect(sessions.summary(sid).agentId).toBe('claude-code')
      expect(sessions.summary(sid).status).toBe('ready')
    })

    const handoffCall = promptCalls.find((call) => call.agentId === 'claude-code')
    expect(handoffCall).toBeDefined()
    expect(handoffCall!.text).toContain('First turn context')
    expect(handoffCall!.text).toContain('Please finish this')

    const snap = await sessions.open(sid)
    expect(snap.session.error).toBeNull()
    expect(snap.entries.some((e) => e.kind === 'takeover' && e.agentId === 'claude-code')).toBe(
      true,
    )
  })

  it('allows sessions.retry with switchAgent to recover directly from auth_required (401) without duplicating the failed prompt', async () => {
    let agyTurns = 0
    const { sessions, repoDir, promptCalls, emitReply } = await createStoppedSwitchHarness({
      onPrompt: async (agentId, _acpId, _text, target) => {
        if (agentId === 'antigravity') {
          agyTurns += 1
          if (agyTurns === 2) {
            throw new AgentRequestError('auth_required', 'HTTP 401 unauthorized')
          }
        }
        emitReply(target, `Reply from ${agentId}`)
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })
    await sessions.load()

    const created = await sessions.create(
      {
        agentId: 'antigravity',
        projectPath: repoDir,
        prompt: [{ type: 'text', text: 'Initial task' }],
      },
      'win-1',
    )
    const sid = created.id
    await vi.waitFor(() => {
      expect(sessions.summary(sid).status).toBe('ready')
    })

    await sessions.prompt(sid, [{ type: 'text', text: 'continue' }], 'win-1')
    await vi.waitFor(() => {
      expect(sessions.summary(sid).status).toBe('auth_required')
    })

    await sessions.retry(sid, 'win-1', { agentId: 'claude-code' })
    await vi.waitFor(() => {
      expect(sessions.summary(sid).agentId).toBe('claude-code')
      expect(sessions.summary(sid).status).toBe('ready')
    })

    const retryCall = promptCalls.find((call) => call.agentId === 'claude-code')
    expect(retryCall).toBeDefined()
    expect(retryCall!.text).toContain('Initial task')
    expect(retryCall!.text.match(/\bcontinue\b/g)?.length).toBe(1)
  })

  it('allows sessions.switchAgent to hand over from failed status, while still blocking while running', async () => {
    const runningGate = deferred<PromptResult>()
    let failResume = false
    const { sessions, makeManager, repoDir, emitReply } = await createStoppedSwitchHarness({
      onResumeSession: (agentId) => {
        if (agentId === 'antigravity' && failResume) {
          throw new AgentRequestError('agent_error', 'harness process crashed on resume')
        }
      },
      onPrompt: async (agentId, _acpId, _text, target) => {
        if (agentId === 'claude-code') {
          const result = await runningGate.promise
          emitReply(target, 'Finished after gate')
          return result
        }
        emitReply(target, `Reply from ${agentId}`)
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })
    await sessions.load()

    const created = await sessions.create(
      {
        agentId: 'antigravity',
        projectPath: repoDir,
        prompt: [{ type: 'text', text: 'First turn before crash' }],
      },
      'win-1',
    )
    const sid = created.id
    await vi.waitFor(() => {
      expect(sessions.summary(sid).status).toBe('ready')
    })

    // 模拟宿主重启后重新打开会话时 resumeSession 失败 -> 进入 failed 状态
    sessions.shutdown()
    await sessions.flush()
    const reloaded = makeManager()
    await reloaded.load()
    failResume = true
    await reloaded.open(sid)
    expect(reloaded.summary(sid).status).toBe('failed')

    // 同一失败智能体仍拒绝直接 switchAgent
    await expect(
      reloaded.switchAgent({
        sessionId: sid,
        agentId: 'antigravity',
        content: [{ type: 'text', text: 'same broken agent' }],
      }),
    ).rejects.toThrow(HostError)

    // 切换到可用智能体时成功交接并进入 running
    await reloaded.switchAgent({
      sessionId: sid,
      agentId: 'claude-code',
      content: [{ type: 'text', text: 'Take over from failed session' }],
    })
    await vi.waitFor(() => {
      expect(reloaded.summary(sid).agentId).toBe('claude-code')
      expect(reloaded.summary(sid).status).toBe('running')
    })

    // 运行中切换仍必须被拒绝
    failResume = false
    await expect(
      reloaded.switchAgent({
        sessionId: sid,
        agentId: 'antigravity',
        content: [{ type: 'text', text: 'cannot switch mid-turn' }],
      }),
    ).rejects.toThrow(HostError)

    runningGate.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
    await vi.waitFor(() => {
      expect(reloaded.summary(sid).status).toBe('ready')
    })
    const snap = await reloaded.open(sid)
    expect(snap.session.error).toBeNull()
  })

  it('allows sessions.setProvider to recover an empty auth_required session when switching to a third-party provider', async () => {
    let failOfficialAuth = true
    const { sessions, repoDir } = await createStoppedSwitchHarness({
      onNewSession: (agentId) => {
        if (agentId === 'claude-code' && failOfficialAuth) {
          throw new AgentRequestError('auth_required', 'HTTP 401 unauthorized')
        }
      },
    })
    await sessions.load()

    const created = await sessions.create(
      {
        agentId: 'claude-code',
        projectPath: repoDir,
      },
      'win-1',
    )
    const sid = created.id
    await vi.waitFor(() => {
      expect(sessions.summary(sid).status).toBe('auth_required')
    })

    // 未更换服务商（仍保持官方 null）时仍报错拒绝
    await expect(sessions.setProvider(sid, null, false)).rejects.toThrow(HostError)

    // 切换到已绑定的第三方模型服务商时恢复为 closed 并清错
    failOfficialAuth = false
    const res = await sessions.setProvider(
      sid,
      { providerId: 'provider-a', protocol: 'anthropic', model: 'claude-opus-5-5' },
      false,
    )
    expect(res.applied).toBe('in-place')
    expect(res.provider?.providerId).toBe('provider-a')
    expect(sessions.summary(sid).status).toBe('closed')
    const snap = await sessions.open(sid)
    expect(snap.session.error).toBeNull()
  })

  it('recovers a failed custom-provider session on same-provider model switch without wedging in busy/session held (#13484)', async () => {
    let failResume = false
    const { sessions, makeManager, repoDir, emitReply } = await createStoppedSwitchHarness({
      onResumeSession: () => {
        if (failResume) {
          throw new AgentRequestError(
            'agent_error',
            'The harness did not take the model custom_provider:kettu/MiniMax-M3.',
          )
        }
      },
      onPrompt: async (_agentId, _acpId, _text, target) => {
        emitReply(target, 'ok')
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })
    await sessions.load()

    const created = await sessions.create(
      {
        agentId: 'claude-code',
        projectPath: repoDir,
        provider: { providerId: 'provider-a', protocol: 'anthropic', model: 'MiniMax-M3' },
        prompt: [{ type: 'text', text: 'First turn' }],
      },
      'win-1',
    )
    const sid = created.id
    await vi.waitFor(() => {
      expect(sessions.summary(sid).status).toBe('ready')
    })

    // Simulate reload where custom provider attach fails -> session enters `failed`.
    sessions.shutdown()
    await sessions.flush()
    const reloaded = makeManager()
    await reloaded.load()
    failResume = true
    await reloaded.open(sid)
    expect(reloaded.summary(sid).status).toBe('failed')

    // Switching models on the same provider clears `failed` and transitions cleanly to `closed`.
    failResume = false
    const switched = await reloaded.setProvider(
      sid,
      { providerId: 'provider-a', protocol: 'anthropic', model: 'MiniMax-M2.5' },
      false,
    )
    expect(switched.applied).toBe('in-place')
    expect(switched.provider?.model).toBe('MiniMax-M2.5')
    expect(reloaded.summary(sid).status).toBe('closed')
    const snap = await reloaded.open(sid)
    expect(snap.session.error).toBeNull()
    await reloaded.prompt(sid, [{ type: 'text', text: 'Next turn after switch' }], 'win-1')
    await vi.waitFor(() => {
      expect(reloaded.summary(sid).status).toBe('ready')
    })
  })
})
