// ZCodeConnection 协议连接生命周期、托管 OAuth、多轮 --resume、图片附件与未登录错误映射测试。

import { execFile, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentAccount } from '@shared/agent-host'
import { applyPatches, threadFromSnapshot, type ThreadState } from '@shared/thread'
import { ZCODE } from '../agents/zcode'
import {
  AgentRequestError,
  type ConnectionHooks,
  type McpServer,
  type PermissionAnswer,
  type PermissionRequest,
  type SessionTarget,
} from '../connection'
import type { HostedSpawn, HostedSpawnOptions } from '../driver'
import { newTurnScope, type MapperContext } from '../session-updates'
import { ZCODE_OAUTH_ZAI } from './auth'
import { ZCodeConnection } from './connection'
import {
  ZCODE_BUILTIN_PROVIDER_CONFIG_VAR,
  ZCODE_CREDENTIAL_KEYS,
  ZCODE_DATA_BASE_DIR_VAR,
  ZCODE_PERSONAL_PROVIDER_CONFIG_VAR,
  zcodeCredentialsFile,
} from './credentials'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-zcode-conn-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

function mockChild(
  run: (io: {
    stdout: PassThrough
    stderr: PassThrough
    close: (code: number | null) => void
  }) => void,
  signal?: AbortSignal,
): ChildProcess {
  const proc = new EventEmitter() as ChildProcess
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  Object.assign(proc, { stdin, stdout, stderr })
  let done = false
  const close = (code: number | null): void => {
    if (done) return
    done = true
    stdout.end()
    stderr.end()
    proc.emit('close', code, null)
  }
  signal?.addEventListener('abort', () => close(null), { once: true })
  queueMicrotask(() => run({ stdout, stderr, close }))
  return proc
}

function createTarget(): { target: SessionTarget; thread: () => ThreadState } {
  let state = threadFromSnapshot({
    session: {
      id: 'sess-1',
      agentId: 'zcode',
      projectPath: '/repo',
      acpSessionId: null,
      status: 'ready',
      title: null,
      config: [],
      commands: [],
      usage: null,
      error: null,
      turnStartedAt: null,
      turnStartUsed: null,
      createdAt: 0,
      updatedAt: 0,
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
  const scope = newTurnScope()
  let seq = 0
  const target: SessionTarget = {
    context: (): MapperContext => ({
      thread: state,
      replaying: false,
      cancelling: false,
      scope,
      now: Date.now(),
      nextId: () => `e:${++seq}`,
      sessionIdFor: () => null,
    }),
    apply: (out) => {
      state = applyPatches(state, out.patches)
    },
    requestPermission: async () => 'cancelled',
    send: () => {},
    startMode: () => null,
  }
  return { target, thread: () => state }
}

describe('ZCodeConnection', () => {
  it('支持零启动认证探测、托管 OAuth、多轮 --resume、模式切换、图片附件与未登录错误映射', async () => {
    const root = await makeTempDir()
    const home = path.join(root, 'home')
    const isolated = path.join(root, 'isolated')
    const kettuDir = path.join(root, 'kettu-ext')
    await mkdir(home, { recursive: true })
    await mkdir(isolated, { recursive: true })

    const credsFile = zcodeCredentialsFile({ ZCODE_DATA_BASE_DIR: isolated }, home, 'darwin')
    const accounts: AgentAccount[] = []
    const authStates: string[] = []
    const hooks: ConnectionHooks = {
      traffic: () => {},
      account: (acc) => accounts.push(acc),
      authState: (state) => authStates.push(state),
      ignored: () => {},
      log: () => {},
    }

    const calls: HostedSpawnOptions[] = []
    let seenAttachPath: string | null = null
    let failNextAuth = false

    const spawn: HostedSpawn = (opts) => {
      calls.push(opts)
      if (opts.args[0] === 'login') {
        return mockChild(({ stdout, stderr, close }) => {
          stderr.write('Open this URL to sign in:\nhttps://zcode.z.ai/oauth/authorize?f=1\n')
          void mkdir(path.dirname(credsFile), { recursive: true })
            .then(() =>
              writeFile(
                credsFile,
                JSON.stringify({
                  [ZCODE_CREDENTIAL_KEYS.zaiAccessToken]: 'enc:v2:env:fp:iv.tag.ct',
                  [ZCODE_CREDENTIAL_KEYS.sessionRevision]: 'enc:v2:env:fp:r1.tag.ct',
                }),
                'utf8',
              ),
            )
            .then(() => {
              stdout.write(
                JSON.stringify({
                  status: 'ready',
                  provider: 'zai',
                  user: { user_id: 'u1', email: 'bob@z.ai', name: 'Bob' },
                  model: 'GLM-5.4',
                }),
              )
              close(0)
            })
        }, opts.signal)
      }
      if (opts.args[0] === 'logout') {
        return mockChild(({ stdout, close }) => {
          void writeFile(credsFile, '{}', 'utf8').then(() => {
            stdout.write(JSON.stringify({ status: 'logged_out' }))
            close(0)
          })
        }, opts.signal)
      }
      const attachIdx = opts.args.indexOf('--attach')
      if (attachIdx >= 0) seenAttachPath = opts.args[attachIdx + 1] ?? null
      return mockChild(({ stdout, stderr, close }) => {
        if (failNextAuth) {
          stderr.write('Error: HTTP 401 unauthorized - token expired\n')
          close(1)
          return
        }
        stdout.write(
          `${JSON.stringify({ type: 'model.streaming', payload: { kind: 'text_delta', delta: 'Done!' } })}\n`,
        )
        stdout.write(
          `${JSON.stringify({
            type: 'result',
            sessionId: 'remote-session-123',
            response: 'Done!',
            usage: { inputTokens: 10, outputTokens: 5 },
            projection: { contextUsed: 15, contextWindow: 128_000 },
          })}\n`,
        )
        close(0)
      }, opts.signal)
    }

    const conn = new ZCodeConnection({
      def: ZCODE,
      hooks,
      spec: {
        command: '/usr/local/bin/zcode',
        args: [],
        env: {},
        shell: false,
        display: { command: '/usr/local/bin/zcode', args: [], env: {} },
      },
      env: { ZCODE_DATA_BASE_DIR: isolated, HTTPS_PROXY: 'http://127.0.0.1:7890' },
      home,
      platform: 'darwin',
      kettuDir,
      cliVersion: '4.0.0',
      spawn,
    })

    const init = await conn.initialize()
    expect(init.capabilities.logout).toBe(true)
    expect(init.capabilities.authStatus).toBe(true)
    expect(authStates.at(-1)).toBe('unauthenticated')

    // 托管 OAuth 登录。
    const opened: string[] = []
    await conn.authenticate(ZCODE_OAUTH_ZAI, {
      openLink: (url) => opened.push(url),
      signal: new AbortController().signal,
    })
    expect(opened).toEqual(['https://zcode.z.ai/oauth/authorize?f=1'])
    expect(accounts.at(-1)).toEqual({
      kind: 'account',
      label: 'Z.AI Coding Plan',
      email: 'bob@z.ai',
    })
    expect(authStates.at(-1)).toBe('authenticated')

    // 首轮会话与图片附件。
    const openedSession = await conn.newSession('/repo')
    const { target, thread } = createTarget()
    conn.register(openedSession.sessionId, target)
    const turn1 = await conn.prompt(openedSession.sessionId, [
      { type: 'text', text: 'Check this screenshot' },
      { type: 'image', mimeType: 'image/png', data: Buffer.from('png').toString('base64') },
    ])
    expect(turn1.stopReason).toBe('end_turn')
    expect(thread().order).toHaveLength(1)
    expect(seenAttachPath).toBeTruthy()
    // 回合结束后临时图片文件应被清理。
    expect(await stat(seenAttachPath!).catch(() => null)).toBeNull()

    // 切换模式并发起次轮，自动附带 --resume remote-session-123 与 --mode plan。
    await conn.setConfigOption(openedSession.sessionId, 'mode', 'plan')
    await conn.prompt(openedSession.sessionId, [{ type: 'text', text: 'Follow up' }])
    const secondPromptCall = calls.at(-1)!
    expect(secondPromptCall.args).toContain('--resume')
    expect(secondPromptCall.args).toContain('remote-session-123')
    expect(secondPromptCall.args).toContain('--mode')
    expect(secondPromptCall.args).toContain('plan')
    expect(secondPromptCall.env.ZCODE_HTTP_PROXY).toBe('http://127.0.0.1:7890')

    // 未登录 / 401 错误精准映射为 auth_required。
    failNextAuth = true
    await expect(
      conn.prompt(openedSession.sessionId, [{ type: 'text', text: 'Retry' }]),
    ).rejects.toMatchObject({ kind: 'auth_required' } satisfies Partial<AgentRequestError>)
    expect(authStates.at(-1)).toBe('unauthenticated')

    // 登出清理缓存。
    await conn.logout()
    expect(accounts.at(-1)).toEqual({ kind: 'none', label: '', email: null })
    conn.close()
  })

  it('启动 ZCode Desktop 自带 CLI 时合并 spec.env（ELECTRON_RUN_AS_NODE 与 provider config）并按隔离目录动态切换个人配置', async () => {
    const root = await makeTempDir()
    const home = path.join(root, 'home')
    const isolated = path.join(root, 'isolated')
    await mkdir(home, { recursive: true })
    await mkdir(isolated, { recursive: true })

    const calls: HostedSpawnOptions[] = []
    const spawn: HostedSpawn = (opts) => {
      calls.push(opts)
      return mockChild(({ stdout, close }) => {
        stdout.write(`${JSON.stringify({ type: 'result', sessionId: 'desk-1', response: 'ok' })}\n`)
        close(0)
      }, opts.signal)
    }

    const builtinConfig = '/opt/ZCode/resources/config/provider/zcode-builtin.json'
    const defaultPersonalConfig = path.join(home, '.zcode', 'v2', 'provider_config.json')
    const bundledSpec = {
      command: '/opt/ZCode/zcode',
      args: ['/opt/ZCode/resources/glm/zcode.cjs'],
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        NODE_NO_WARNINGS: '1',
        [ZCODE_BUILTIN_PROVIDER_CONFIG_VAR]: builtinConfig,
        [ZCODE_PERSONAL_PROVIDER_CONFIG_VAR]: defaultPersonalConfig,
      },
      shell: false,
      display: {
        command: '/opt/ZCode/zcode',
        args: ['/opt/ZCode/resources/glm/zcode.cjs'],
        env: {
          ELECTRON_RUN_AS_NODE: '1',
          [ZCODE_BUILTIN_PROVIDER_CONFIG_VAR]: builtinConfig,
          [ZCODE_PERSONAL_PROVIDER_CONFIG_VAR]: defaultPersonalConfig,
        },
      },
    }
    const hooks: ConnectionHooks = {
      traffic: () => {},
      account: () => {},
      authState: () => {},
      ignored: () => {},
      log: () => {},
    }

    // 1. 默认实例：透传 ELECTRON_RUN_AS_NODE=1 与默认内置/个人 provider config。
    const defaultConn = new ZCodeConnection({
      def: ZCODE,
      hooks,
      spec: bundledSpec,
      env: { HOME: home },
      home,
      platform: 'linux',
      spawn,
    })
    await defaultConn.initialize()
    const s1 = await defaultConn.newSession('/repo')
    await defaultConn.prompt(s1.sessionId, [{ type: 'text', text: 'hi' }])
    expect(calls[0]?.command).toBe('/opt/ZCode/zcode')
    expect(calls[0]?.args.slice(0, 3)).toEqual([
      '/opt/ZCode/resources/glm/zcode.cjs',
      '--prompt',
      'hi',
    ])
    expect(calls[0]?.env).toMatchObject({
      ELECTRON_RUN_AS_NODE: '1',
      NODE_NO_WARNINGS: '1',
      [ZCODE_BUILTIN_PROVIDER_CONFIG_VAR]: builtinConfig,
      [ZCODE_PERSONAL_PROVIDER_CONFIG_VAR]: defaultPersonalConfig,
    })
    defaultConn.close()

    // 2. 隔离多账号实例：保留 ELECTRON_RUN_AS_NODE 与内置配置，但个人 provider config 自动切向隔离目录。
    const isolatedConn = new ZCodeConnection({
      def: ZCODE,
      hooks,
      spec: bundledSpec,
      env: { HOME: home, ZCODE_DATA_BASE_DIR: isolated, ELECTRON_RUN_AS_NODE: '' },
      home,
      platform: 'linux',
      spawn,
    })
    await isolatedConn.initialize()
    const s2 = await isolatedConn.newSession('/repo')
    await isolatedConn.prompt(s2.sessionId, [{ type: 'text', text: 'isolated' }])
    expect(calls[1]?.env).toMatchObject({
      ELECTRON_RUN_AS_NODE: '1',
      [ZCODE_BUILTIN_PROVIDER_CONFIG_VAR]: builtinConfig,
      [ZCODE_PERSONAL_PROVIDER_CONFIG_VAR]: path.join(
        isolated,
        '.zcode',
        'v2',
        'provider_config.json',
      ),
    })
    isolatedConn.close()
  })

  it('将未选模型与系统凭据存储不可用错误映射为 auth_required 并输出可执行引导', async () => {
    const root = await makeTempDir()
    const home = path.join(root, 'home')
    await mkdir(home, { recursive: true })

    const authStates: string[] = []
    const hooks: ConnectionHooks = {
      traffic: () => {},
      account: () => {},
      authState: (state) => authStates.push(state),
      ignored: () => {},
      log: () => {},
    }

    let mode: 'select-model-turn-failed' | 'credential-storage-stderr' | 'select-model-stdout' =
      'select-model-turn-failed'
    const spawn: HostedSpawn = (opts) =>
      mockChild(({ stdout, stderr, close }) => {
        if (mode === 'select-model-turn-failed') {
          stdout.write(
            `${JSON.stringify({
              type: 'turn.failed',
              payload: {
                error: 'Select a model before sending a message (traceId: tr-001)',
              },
            })}\n`,
          )
          close(1)
          return
        }
        if (mode === 'credential-storage-stderr') {
          stderr.write(
            'Error: System credential storage is unavailable. Unlock the OS credential store and restart to retry; headless servers require Secret Service, ZCODE_CREDENTIAL_SECRET, or a readable ZCODE_CREDENTIAL_SECRET_FILE of 32–4096 bytes.\n',
          )
          close(1)
          return
        }
        stdout.write('Error: Select a model before sending a message (traceId: tr-002)\n')
        close(1)
      }, opts.signal)

    const conn = new ZCodeConnection({
      def: ZCODE,
      hooks,
      spec: {
        command: '/usr/local/bin/zcode',
        args: [],
        env: {},
        shell: false,
        display: { command: '/usr/local/bin/zcode', args: [], env: {} },
      },
      env: { HOME: home },
      home,
      platform: 'darwin',
      cliVersion: '4.0.0',
      spawn,
    })

    await conn.initialize()
    const session = await conn.newSession('/repo')
    const { target } = createTarget()
    conn.register(session.sessionId, target)

    // 1. turn.failed with plain string error "Select a model before sending a message"
    await expect(
      conn.prompt(session.sessionId, [{ type: 'text', text: 'hello' }]),
    ).rejects.toMatchObject({
      kind: 'auth_required',
      message: expect.stringMatching(/default model|默认模型/i),
    })
    expect(authStates.at(-1)).toBe('unauthenticated')

    // 2. stderr "System credential storage is unavailable"
    mode = 'credential-storage-stderr'
    await expect(
      conn.prompt(session.sessionId, [{ type: 'text', text: 'hello again' }]),
    ).rejects.toMatchObject({
      kind: 'auth_required',
      message: expect.stringContaining('CREDENTIAL_SECURE_STORAGE_UNAVAILABLE'),
    })
    expect(authStates.at(-1)).toBe('unauthenticated')

    // 3. Non-JSON stdout error on non-zero exit is captured instead of silently succeeding
    mode = 'select-model-stdout'
    await expect(
      conn.prompt(session.sessionId, [{ type: 'text', text: 'hello third' }]),
    ).rejects.toMatchObject({
      kind: 'auth_required',
      message: expect.stringMatching(/default model|默认模型/i),
    })

    conn.close()
  })

  it('cancels prompt before spawning during materializePrompt and resolveProgram (#7114)', async () => {
    const root = await makeTempDir()
    const home = path.join(root, 'home')
    await mkdir(home, { recursive: true })

    const hooks: ConnectionHooks = {
      traffic: () => {},
      account: () => {},
      authState: () => {},
      ignored: () => {},
      log: () => {},
    }

    let spawnCount = 0
    const spawn: HostedSpawn = (opts) => {
      spawnCount++
      return mockChild(({ stdout, close }) => {
        stdout.write(`${JSON.stringify({ type: 'result', sessionId: 'z-ok', response: 'ok' })}\n`)
        close(0)
      }, opts.signal)
    }

    let blockCli = false
    let releaseCli = (): void => {}
    let cliEntered = (): void => {}
    let waitForCli = new Promise<void>((resolve) => {
      cliEntered = resolve
    })

    const conn = new ZCodeConnection({
      def: ZCODE,
      hooks,
      spec: {
        command: '/usr/local/bin/zcode',
        args: [],
        env: {},
        shell: false,
        display: { command: '/usr/local/bin/zcode', args: [], env: {} },
      },
      env: { HOME: home },
      home,
      platform: 'darwin',
      cliVersion: '4.0.0',
      currentCli: async (started) => {
        if (!blockCli) return started
        cliEntered()
        await new Promise<void>((resolve) => {
          releaseCli = resolve
        })
        return started
      },
      spawn,
    })

    await conn.initialize()
    const opened = await conn.newSession('/repo')

    // 1. Stop right after prompt() starts (while materializePrompt writes the image attachment).
    const turn1 = conn.prompt(opened.sessionId, [
      { type: 'text', text: 'Inspect attachment' },
      { type: 'image', mimeType: 'image/png', data: Buffer.from('png-data').toString('base64') },
    ])
    await conn.cancel(opened.sessionId)
    expect(await turn1).toEqual({ stopReason: 'cancelled', tokens: null, models: [] })
    expect(spawnCount).toBe(0)

    // 2. Stop while awaiting resolveProgram() resolves immediately without spawning the CLI.
    blockCli = true
    const turn2 = conn.prompt(opened.sessionId, [
      { type: 'text', text: 'Cancel in resolveProgram' },
    ])
    await waitForCli
    await conn.cancel(opened.sessionId)
    expect(await turn2).toEqual({ stopReason: 'cancelled', tokens: null, models: [] })
    expect(spawnCount).toBe(0)
    releaseCli()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(spawnCount).toBe(0)

    // 3. After cancellation, the session accepts a subsequent turn normally.
    blockCli = false
    const turn3 = await conn.prompt(opened.sessionId, [{ type: 'text', text: 'Run after cancel' }])
    expect(turn3.stopReason).toBe('end_turn')
    expect(spawnCount).toBe(1)

    // 4. Closing the connection while awaiting resolveProgram() rejects with closed and never spawns.
    blockCli = true
    waitForCli = new Promise<void>((resolve) => {
      cliEntered = resolve
    })
    const turn4 = conn.prompt(opened.sessionId, [{ type: 'text', text: 'Closed while preparing' }])
    await waitForCli
    conn.close()
    await expect(turn4).rejects.toMatchObject({ kind: 'closed' })
    releaseCli()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(spawnCount).toBe(1)
  })

  it('persists remoteSessionId across closeSession reconnect, idle close, and restart (#7599)', async () => {
    const root = await makeTempDir()
    const home = path.join(root, 'home')
    const isolated = path.join(root, 'isolated')
    const kettuDir = path.join(root, 'kettu-ext')
    await mkdir(home, { recursive: true })
    await mkdir(isolated, { recursive: true })

    const hooks: ConnectionHooks = {
      traffic: () => {},
      account: () => {},
      authState: () => {},
      ignored: () => {},
      log: () => {},
    }
    const spec = {
      command: '/usr/local/bin/zcode',
      args: [],
      env: {},
      shell: false,
      display: { command: '/usr/local/bin/zcode', args: [], env: {} },
    }

    const calls: HostedSpawnOptions[] = []
    let nextRemoteId = 'remote-turn-1'
    const spawn: HostedSpawn = (opts) => {
      calls.push(opts)
      const remoteId = nextRemoteId
      return mockChild(({ stdout, close }) => {
        if (opts.args.includes('--json')) {
          stdout.write(JSON.stringify({ sessionId: remoteId, response: 'collected' }))
          close(0)
          return
        }
        stdout.write(`${JSON.stringify({ type: 'result', sessionId: remoteId, response: 'ok' })}\n`)
        close(0)
      }, opts.signal)
    }

    const makeConn = (extraEnv: Record<string, string> = {}, withKettuDir = true) =>
      new ZCodeConnection({
        def: ZCODE,
        hooks,
        spec,
        env: { HOME: home, ...extraEnv },
        home,
        platform: 'darwin',
        ...(withKettuDir ? { kettuDir } : {}),
        cliVersion: '4.0.0',
        spawn,
      })

    // 1. Reconnect via closeSession() + resumeSession() on the same connection preserves --resume.
    const conn1 = makeConn()
    await conn1.initialize()
    const opened = await conn1.newSession('/repo')
    const { target } = createTarget()
    conn1.register(opened.sessionId, target)
    await conn1.prompt(opened.sessionId, [{ type: 'text', text: 'first turn' }])
    expect(calls[0]?.args).not.toContain('--resume')

    await conn1.closeSession(opened.sessionId)
    await conn1.resumeSession(opened.sessionId, '/repo')
    conn1.register(opened.sessionId, target)
    nextRemoteId = 'remote-turn-2'
    await conn1.prompt(opened.sessionId, [{ type: 'text', text: 'after closeSession' }])
    const reconnectResumeIdx = calls[1]!.args.indexOf('--resume')
    expect(reconnectResumeIdx).toBeGreaterThanOrEqual(0)
    expect(calls[1]!.args[reconnectResumeIdx + 1]).toBe('remote-turn-1')

    // 2. Idle release / app restart (conn.close() + brand new ZCodeConnection) restores updated remoteSessionId.
    conn1.close()
    const conn2 = makeConn()
    // Even without calling initialize() first, resumeSession() lazily loads the persisted map.
    await conn2.resumeSession(opened.sessionId, '/repo')
    await conn2.prompt(opened.sessionId, [{ type: 'text', text: 'after restart' }])
    const restartResumeIdx = calls[2]!.args.indexOf('--resume')
    expect(restartResumeIdx).toBeGreaterThanOrEqual(0)
    expect(calls[2]!.args[restartResumeIdx + 1]).toBe('remote-turn-2')

    // 3. Unprompted synthetic session stays unbegun (no --resume) after close + restart.
    const unprompted = await conn2.newSession('/repo')
    await conn2.closeSession(unprompted.sessionId)
    conn2.close()

    const conn3 = makeConn()
    await conn3.initialize()
    await conn3.resumeSession(unprompted.sessionId, '/repo')
    nextRemoteId = 'remote-from-collect'
    expect(await conn3.collect(unprompted.sessionId, 'collect first turn')).toEqual(['collected'])
    expect(calls[3]?.args).not.toContain('--resume')

    // 4. remoteSessionId learned by collect() also persists across restart.
    conn3.close()
    const conn4 = makeConn()
    await conn4.initialize()
    await conn4.resumeSession(unprompted.sessionId, '/repo')
    await conn4.prompt(unprompted.sessionId, [{ type: 'text', text: 'after collect restart' }])
    const collectRestartIdx = calls[4]!.args.indexOf('--resume')
    expect(collectRestartIdx).toBeGreaterThanOrEqual(0)
    expect(calls[4]!.args[collectRestartIdx + 1]).toBe('remote-from-collect')

    // 5. Isolated ZCODE_DATA_BASE_DIR instance sharing kettuDir does not read or overwrite default mappings.
    const isolatedConn = makeConn({ ZCODE_DATA_BASE_DIR: isolated })
    await isolatedConn.initialize()
    await isolatedConn.resumeSession(opened.sessionId, '/repo')
    nextRemoteId = 'isolated-remote-1'
    await isolatedConn.prompt(opened.sessionId, [{ type: 'text', text: 'isolated instance' }])
    expect(calls[5]?.args).not.toContain('--resume')
    isolatedConn.close()

    // Default instance mapping remains intact after isolated instance wrote its own map.
    await conn4.closeSession(opened.sessionId)
    await conn4.resumeSession(opened.sessionId, '/repo')
    await conn4.prompt(opened.sessionId, [{ type: 'text', text: 'default still intact' }])
    const defaultIntactIdx = calls[6]!.args.indexOf('--resume')
    expect(defaultIntactIdx).toBeGreaterThanOrEqual(0)
    expect(calls[6]!.args[defaultIntactIdx + 1]).toBe('remote-turn-2')

    // 6. Hidden sessions are never persisted to disk, and deleteSession clears persisted mappings.
    const hidden = await conn4.newSession('/repo', { hidden: 'titles' })
    nextRemoteId = 'hidden-remote-1'
    await conn4.prompt(hidden.sessionId, [{ type: 'text', text: 'hidden turn' }])
    await conn4.deleteSession(opened.sessionId)
    conn4.close()

    const conn5 = makeConn()
    await conn5.initialize()
    await conn5.resumeSession(hidden.sessionId, '/repo')
    await conn5.prompt(hidden.sessionId, [{ type: 'text', text: 'hidden after restart' }])
    expect(calls[8]?.args).not.toContain('--resume')

    await conn5.resumeSession(opened.sessionId, '/repo')
    await conn5.prompt(opened.sessionId, [{ type: 'text', text: 'deleted after restart' }])
    expect(calls[9]?.args).not.toContain('--resume')
    conn5.close()

    // 7. Even without kettuDir, closeSession + resumeSession on the same connection keeps remoteSessionId in memory.
    const memoryOnlyConn = makeConn({}, false)
    await memoryOnlyConn.initialize()
    const memSession = await memoryOnlyConn.newSession('/repo')
    nextRemoteId = 'mem-remote-1'
    await memoryOnlyConn.prompt(memSession.sessionId, [{ type: 'text', text: 'mem turn 1' }])
    await memoryOnlyConn.closeSession(memSession.sessionId)
    await memoryOnlyConn.resumeSession(memSession.sessionId, '/repo')
    await memoryOnlyConn.prompt(memSession.sessionId, [{ type: 'text', text: 'mem turn 2' }])
    const memResumeIdx = calls[11]!.args.indexOf('--resume')
    expect(memResumeIdx).toBeGreaterThanOrEqual(0)
    expect(calls[11]!.args[memResumeIdx + 1]).toBe('mem-remote-1')
    memoryOnlyConn.close()
  })

  it('does not resurrect a deleted session mapping when an aborted turn flushes a result line', async () => {
    const root = await makeTempDir()
    const home = path.join(root, 'home')
    const kettuDir = path.join(root, 'kettu-ext')
    await mkdir(home, { recursive: true })

    const hooks: ConnectionHooks = {
      traffic: () => {},
      account: () => {},
      authState: () => {},
      ignored: () => {},
      log: () => {},
    }
    const spec = {
      command: '/usr/local/bin/zcode',
      args: [],
      env: {},
      shell: false,
      display: { command: '/usr/local/bin/zcode', args: [], env: {} },
    }

    let spawnedReady!: () => void
    const spawned = new Promise<void>((resolve) => {
      spawnedReady = resolve
    })
    const calls: HostedSpawnOptions[] = []
    const spawn: HostedSpawn = (opts) => {
      calls.push(opts)
      if (calls.length === 1) {
        const proc = new EventEmitter() as ChildProcess
        const stdin = new PassThrough()
        const stdout = new PassThrough()
        const stderr = new PassThrough()
        Object.assign(proc, { stdin, stdout, stderr })
        opts.signal?.addEventListener(
          'abort',
          () => {
            stdout.write(
              `${JSON.stringify({ type: 'result', sessionId: 'zombie-remote', response: 'aborted' })}\n`,
            )
            stdout.end()
            stderr.end()
            proc.emit('close', null, null)
          },
          { once: true },
        )
        queueMicrotask(() => spawnedReady())
        return proc
      }
      return mockChild(({ stdout, close }) => {
        stdout.write(
          `${JSON.stringify({ type: 'result', sessionId: 'fresh-remote', response: 'ok' })}\n`,
        )
        close(0)
      }, opts.signal)
    }

    const conn1 = new ZCodeConnection({
      def: ZCODE,
      hooks,
      spec,
      env: { HOME: home },
      home,
      platform: 'darwin',
      kettuDir,
      spawn,
    })
    await conn1.initialize()
    const opened = await conn1.newSession('/repo')
    const turn = conn1.prompt(opened.sessionId, [{ type: 'text', text: 'in flight' }])
    await spawned
    await conn1.deleteSession(opened.sessionId)
    expect(await turn).toEqual({ stopReason: 'cancelled', tokens: null, models: [] })
    conn1.close()

    const conn2 = new ZCodeConnection({
      def: ZCODE,
      hooks,
      spec,
      env: { HOME: home },
      home,
      platform: 'darwin',
      kettuDir,
      spawn,
    })
    await conn2.initialize()
    await conn2.resumeSession(opened.sessionId, '/repo')
    await conn2.prompt(opened.sessionId, [{ type: 'text', text: 'after delete' }])
    expect(calls[1]?.args).not.toContain('--resume')
    conn2.close()
  })

  it('gates MCP capabilities by ZCode CLI version (0.16.9+ enabled, older disabled)', async () => {
    const root = await makeTempDir()
    const home = path.join(root, 'home')
    await mkdir(home, { recursive: true })
    const hooks: ConnectionHooks = {
      traffic: () => {},
      account: () => {},
      authState: () => {},
      ignored: () => {},
      log: () => {},
    }
    const spec = {
      command: '/usr/local/bin/zcode',
      args: [],
      env: {},
      shell: false,
      display: { command: '/usr/local/bin/zcode', args: [], env: {} },
    }
    const noopSpawn: HostedSpawn = () => mockChild(({ close }) => close(0))

    const modern = new ZCodeConnection({
      def: ZCODE,
      hooks,
      spec,
      env: { HOME: home },
      home,
      platform: 'darwin',
      cliVersion: '0.18.4',
      spawn: noopSpawn,
    })
    const modernInit = await modern.initialize()
    expect(modernInit.capabilities).toMatchObject({
      mcpHttp: true,
      mcpSse: true,
      mcpStdio: true,
    })
    modern.close()

    const legacy = new ZCodeConnection({
      def: ZCODE,
      hooks,
      spec,
      env: { HOME: home },
      home,
      platform: 'darwin',
      cliVersion: '0.15.0',
      spawn: noopSpawn,
    })
    const legacyInit = await legacy.initialize()
    expect(legacyInit.capabilities).toMatchObject({
      mcpHttp: false,
      mcpSse: false,
      mcpStdio: false,
    })
    legacy.close()
  })

  it('injects HTTP MCP Bearer config into an isolated session dir, refreshes on resume, redacts secrets, and cleans up on close', async () => {
    const root = await makeTempDir()
    const home = path.join(root, 'home')
    const kettuDir = path.join(root, 'kettu-ext')
    await mkdir(path.join(home, '.zcode', 'cli'), { recursive: true })
    const globalConfigFile = path.join(home, '.zcode', 'cli', 'config.json')
    const globalConfigRaw = `${JSON.stringify({ ui: { locale: 'en-US' } }, null, 2)}\n`
    await writeFile(globalConfigFile, globalConfigRaw, 'utf8')

    const hooks: ConnectionHooks = {
      traffic: () => {},
      account: () => {},
      authState: () => {},
      ignored: () => {},
      log: () => {},
    }
    const spec = {
      command: '/usr/local/bin/zcode',
      args: [],
      env: {},
      shell: false,
      display: { command: '/usr/local/bin/zcode', args: [], env: {} },
    }

    const token1 = 'kettu-secret-bearer-token-111111'
    const token2 = 'kettu-secret-bearer-token-222222'
    const calls: HostedSpawnOptions[] = []
    const seenConfigs: Record<string, unknown>[] = []
    let failWithToken = false

    const spawn: HostedSpawn = (opts) => {
      calls.push(opts)
      const sessionHome = opts.env.HOME!
      return mockChild(({ stdout, stderr, close }) => {
        void (async () => {
          const cfgText = await readFile(
            path.join(sessionHome, '.zcode', 'cli', 'config.json'),
            'utf8',
          )
          seenConfigs.push(JSON.parse(cfgText) as Record<string, unknown>)
          if (failWithToken) {
            stderr.write(`MCP request failed with Authorization: Bearer ${token2}\n`)
            close(1)
            return
          }
          stdout.write(
            `${JSON.stringify({ type: 'result', sessionId: 'z-mcp-1', response: 'ok' })}\n`,
          )
          close(0)
        })()
      }, opts.signal)
    }

    const conn = new ZCodeConnection({
      def: ZCODE,
      hooks,
      spec,
      env: { HOME: home },
      home,
      platform: 'darwin',
      kettuDir,
      cliVersion: '0.18.4',
      spawn,
    })
    await conn.initialize()

    const kettuMcp = (token: string): McpServer => ({
      type: 'http',
      name: 'kettu',
      url: 'http://127.0.0.1:45123/mcp',
      headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
      autoAllow: ['read_kettu_guide', 'list_targets'],
      secret: true,
    })

    const opened = await conn.newSession('/repo', { mcpServers: [kettuMcp(token1)] })
    const { target } = createTarget()
    conn.register(opened.sessionId, target)
    await conn.prompt(opened.sessionId, [{ type: 'text', text: 'List targets' }])

    // 1. Runs in build mode (never forces yolo), pins ZCODE_DATA_BASE_DIR, and isolates HOME.
    const firstCall = calls[0]!
    expect(firstCall.args).toContain('--mode')
    expect(firstCall.args[firstCall.args.indexOf('--mode') + 1]).toBe('build')
    expect(firstCall.env.HOME).not.toBe(home)
    expect(firstCall.env[ZCODE_DATA_BASE_DIR_VAR]).toBe(home)
    expect(JSON.stringify(firstCall.args)).not.toContain(token1)
    expect(Object.values(firstCall.env).join('\n')).not.toContain(token1)

    // 2. Isolated config.json has Bearer auth, autoAllow, real storage paths, and global file is untouched.
    const isolatedHome = firstCall.env.HOME!
    const cfg1 = seenConfigs[0] as {
      features: { mcp: boolean }
      mcp: { servers: { kettu: { type: string; url: string; headers: Record<string, string> } } }
      permission: { allowedTools: string[] }
      storage: { dir: string; sessionDbPath: string }
    }
    expect(cfg1.features.mcp).toBe(true)
    expect(cfg1.mcp.servers.kettu).toEqual({
      type: 'http',
      url: 'http://127.0.0.1:45123/mcp',
      headers: { Authorization: `Bearer ${token1}` },
      enabled: true,
    })
    expect(cfg1.permission.allowedTools).toEqual([
      'mcp__kettu__read_kettu_guide',
      'mcp__kettu__list_targets',
    ])
    expect(cfg1.storage.sessionDbPath).toBe(path.join(home, '.zcode', 'cli', 'db', 'db.sqlite'))
    expect(await readFile(globalConfigFile, 'utf8')).toBe(globalConfigRaw)

    // 3. Reattaching with a rotated Bearer token refreshes the isolated config and redacts errors.
    await conn.resumeSession(opened.sessionId, '/repo', { mcpServers: [kettuMcp(token2)] })
    failWithToken = true
    await expect(
      conn.prompt(opened.sessionId, [{ type: 'text', text: 'Trigger error' }]),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof AgentRequestError && !err.message.includes(token2),
    )
    const cfg2 = seenConfigs[1] as {
      mcp: { servers: { kettu: { headers: Record<string, string> } } }
    }
    expect(cfg2.mcp.servers.kettu.headers.Authorization).toBe(`Bearer ${token2}`)

    // 4. Closing the session deletes the isolated config directory completely.
    await conn.closeSession(opened.sessionId)
    expect(await stat(isolatedHome).catch(() => null)).toBeNull()
    conn.close()
  })

  it('bridges PreToolUse approvals in build mode through target.requestPermission without forcing yolo', async () => {
    const root = await makeTempDir()
    const home = path.join(root, 'home')
    const kettuDir = path.join(root, 'kettu-ext')
    await mkdir(home, { recursive: true })

    const hooks: ConnectionHooks = {
      traffic: () => {},
      account: () => {},
      authState: () => {},
      ignored: () => {},
      log: () => {},
    }
    const spec = {
      command: '/usr/local/bin/zcode',
      args: [],
      env: {},
      shell: false,
      display: { command: '/usr/local/bin/zcode', args: [], env: {} },
    }

    const hookDecisions: unknown[] = []
    let isolatedHomeDir = ''

    const spawn: HostedSpawn = (opts) => {
      isolatedHomeDir = opts.env.HOME!
      return mockChild(({ stdout, close }) => {
        void (async () => {
          const cfg = JSON.parse(
            await readFile(path.join(isolatedHomeDir, '.zcode', 'cli', 'config.json'), 'utf8'),
          ) as {
            hooks: {
              enabled: boolean
              events: { PreToolUse: { hooks: { command: string; args?: string[] }[] }[] }
            }
          }
          expect(cfg.hooks.enabled).toBe(true)
          const hook = cfg.hooks.events.PreToolUse[0]!.hooks[0]!

          const invokeHook = (payload: unknown): Promise<unknown> =>
            new Promise((resolve, reject) => {
              const proc = execFile(hook.command, hook.args ?? [], (error, out, err) => {
                if (error) {
                  reject(new Error(err || error.message))
                  return
                }
                resolve(JSON.parse(out))
              })
              proc.stdin?.end(JSON.stringify(payload))
            })

          // Single-use approval succeeds first time, then second call prompts again and denies.
          hookDecisions.push(
            await invokeHook({
              hookEventName: 'PreToolUse',
              mode: 'build',
              toolName: 'mcp__kettu__start_session',
              toolCallId: 'tool-1',
              toolInput: { prompt: 'Run task' },
              riskLevel: 'medium',
              sideEffectScope: 'network',
            }),
          )
          hookDecisions.push(
            await invokeHook({
              hookEventName: 'PreToolUse',
              mode: 'build',
              toolName: 'mcp__kettu__start_session',
              toolCallId: 'tool-2',
              toolInput: { prompt: 'Run task again' },
              riskLevel: 'medium',
              sideEffectScope: 'network',
            }),
          )
          stdout.write(
            `${JSON.stringify({ type: 'result', sessionId: 'z-perm-1', response: 'done' })}\n`,
          )
          close(0)
        })()
      }, opts.signal)
    }

    const conn = new ZCodeConnection({
      def: ZCODE,
      hooks,
      spec,
      env: { HOME: home },
      home,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      kettuDir,
      cliVersion: '0.18.4',
      nodeRuntime: { command: process.execPath, env: {} },
      spawn,
    })
    await conn.initialize()

    const opened = await conn.newSession('/repo', {
      mcpServers: [
        {
          type: 'http',
          name: 'kettu',
          url: 'http://127.0.0.1:45123/mcp',
          headers: [{ name: 'Authorization', value: 'Bearer bridge-secret-token' }],
          autoAllow: ['list_targets'],
          secret: true,
        },
      ],
    })

    const prompted: PermissionRequest[] = []
    const answers: PermissionAnswer[] = [{ optionId: 'allow' }, { optionId: 'reject', note: 'No' }]
    const { target } = createTarget()
    target.requestPermission = async (req) => {
      prompted.push(req)
      return answers.shift() ?? 'cancelled'
    }
    conn.register(opened.sessionId, target)

    const result = await conn.prompt(opened.sessionId, [{ type: 'text', text: 'Start work' }])
    expect(result.stopReason).toBe('end_turn')
    expect(prompted).toHaveLength(2)
    expect(prompted[0]?.mcpTool).toEqual({
      server: 'kettu',
      tool: 'start_session',
      rawInput: { prompt: 'Run task' },
    })
    expect(hookDecisions[0]).toMatchObject({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' },
    })
    expect(hookDecisions[1]).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'No',
      },
    })

    await conn.closeSession(opened.sessionId)
    expect(await stat(isolatedHomeDir).catch(() => null)).toBeNull()
    conn.close()
  })

  it('enforces stepAllowedPaths across yolo/edit PreToolUse bridge hooks and clamps legacy CLI modes (#8166, #8168)', async () => {
    const root = await makeTempDir()
    const home = path.join(root, 'home')
    const kettuDir = path.join(root, 'kettu-ext')
    const repo = path.join(root, 'repo')
    await mkdir(home, { recursive: true })
    await mkdir(path.join(repo, 'docs'), { recursive: true })
    await mkdir(path.join(repo, 'src'), { recursive: true })
    await writeFile(path.join(repo, 'docs', 'readme.md'), '# docs\n')
    await writeFile(path.join(repo, 'src', 'outside.ts'), 'export const x = 1\n')

    const hooks: ConnectionHooks = {
      traffic: () => {},
      account: () => {},
      authState: () => {},
      ignored: () => {},
      log: () => {},
    }
    const spec = {
      command: '/usr/local/bin/zcode',
      args: [],
      env: {},
      shell: false,
      display: { command: '/usr/local/bin/zcode', args: [], env: {} },
    }

    const hookDecisions: unknown[] = []
    const spawnCalls: HostedSpawnOptions[] = []
    const spawn: HostedSpawn = (opts) => {
      spawnCalls.push(opts)
      const modeArg = opts.args[opts.args.indexOf('--mode') + 1] ?? 'build'
      const sessionHome = opts.env.HOME!
      return mockChild(({ stdout, close }) => {
        void (async () => {
          const cfgPath = path.join(sessionHome, '.zcode', 'cli', 'config.json')
          const cfgText = await readFile(cfgPath, 'utf8').catch(() => null)
          if (cfgText) {
            const cfg = JSON.parse(cfgText) as {
              hooks?: {
                events?: { PreToolUse?: { hooks: { command: string; args?: string[] }[] }[] }
              }
            }
            const hook = cfg.hooks?.events?.PreToolUse?.[0]?.hooks[0]
            if (hook) {
              const invokeHook = (payload: unknown): Promise<unknown> =>
                new Promise((resolve, reject) => {
                  const proc = execFile(hook.command, hook.args ?? [], (error, out, err) => {
                    if (error) {
                      reject(new Error(err || error.message))
                      return
                    }
                    resolve(JSON.parse(out))
                  })
                  proc.stdin?.end(JSON.stringify(payload))
                })
              hookDecisions.push(
                await invokeHook({
                  hookEventName: 'PreToolUse',
                  mode: modeArg,
                  toolName: 'Edit',
                  toolCallId: `in-${modeArg}`,
                  toolInput: { file_path: 'docs/readme.md' },
                  riskLevel: 'medium',
                  sideEffectScope: 'workspace',
                }),
              )
              hookDecisions.push(
                await invokeHook({
                  hookEventName: 'PreToolUse',
                  mode: modeArg,
                  toolName: 'Edit',
                  toolCallId: `out-${modeArg}`,
                  toolInput: { file_path: 'src/outside.ts' },
                  riskLevel: 'medium',
                  sideEffectScope: 'workspace',
                }),
              )
            }
          }
          stdout.write(
            `${JSON.stringify({ type: 'result', sessionId: 'z-step-1', response: 'done' })}\n`,
          )
          close(0)
        })()
      }, opts.signal)
    }

    // 1. Modern ZCode CLI with PreToolUse bridge keeps yolo/edit modes and gates out-of-scope edits.
    const conn = new ZCodeConnection({
      def: ZCODE,
      hooks,
      spec,
      env: { HOME: home },
      home,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      kettuDir,
      cliVersion: '0.18.4',
      nodeRuntime: { command: process.execPath, env: {} },
      spawn,
    })
    await conn.initialize()
    const opened = await conn.newSession(repo, {
      fullAccess: true,
      stepAllowedPaths: ['docs/'],
    })
    const prompted: PermissionRequest[] = []
    const answers: PermissionAnswer[] = [
      { optionId: 'reject', note: 'Denied' },
      { optionId: 'allow' },
    ]
    const { target } = createTarget()
    target.requestPermission = async (req) => {
      prompted.push(req)
      return answers.shift() ?? 'cancelled'
    }
    conn.register(opened.sessionId, target)

    // Turn 1 in yolo mode: in-scope Edit passes natively ({}), out-of-scope Edit prompts and denies.
    await conn.prompt(opened.sessionId, [{ type: 'text', text: 'Work in yolo' }])
    expect(spawnCalls[0]!.args[spawnCalls[0]!.args.indexOf('--mode') + 1]).toBe('yolo')
    expect(hookDecisions[0]).toEqual({})
    expect(hookDecisions[1]).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'Denied',
      },
    })
    expect(prompted).toHaveLength(1)

    // Turn 2 after switching to edit mode: in-scope passes ({}), out-of-scope prompts and allows once.
    await conn.setConfigOption(opened.sessionId, 'mode', 'edit')
    await conn.prompt(opened.sessionId, [{ type: 'text', text: 'Work in edit' }])
    expect(spawnCalls[1]!.args[spawnCalls[1]!.args.indexOf('--mode') + 1]).toBe('edit')
    expect(hookDecisions[2]).toEqual({})
    expect(hookDecisions[3]).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        permissionDecisionReason: 'Allowed once by user',
      },
    })
    expect(prompted).toHaveLength(2)
    await conn.closeSession(opened.sessionId)
    conn.close()

    // 2. Legacy ZCode CLI without PreToolUse hook clamps yolo/edit to build when stepAllowedPaths is set.
    const legacy = new ZCodeConnection({
      def: ZCODE,
      hooks,
      spec,
      env: { HOME: home },
      home,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      kettuDir,
      cliVersion: '0.15.0',
      spawn,
    })
    await legacy.initialize()
    const legacyOpened = await legacy.newSession(repo, {
      fullAccess: true,
      stepAllowedPaths: ['docs/'],
    })
    await legacy.prompt(legacyOpened.sessionId, [{ type: 'text', text: 'Legacy turn' }])
    expect(spawnCalls[2]!.args[spawnCalls[2]!.args.indexOf('--mode') + 1]).toBe('build')
    legacy.close()
  })
})
