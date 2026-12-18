// ZCodeConnection 协议连接生命周期、托管 OAuth、多轮 --resume、图片附件与未登录错误映射测试。

import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentAccount } from '@shared/agent-host'
import { applyPatches, threadFromSnapshot, type ThreadState } from '@shared/thread'
import { ZCODE } from '../agents/zcode'
import { AgentRequestError, type ConnectionHooks, type SessionTarget } from '../connection'
import type { HostedSpawn, HostedSpawnOptions } from '../driver'
import { newTurnScope, type MapperContext } from '../session-updates'
import { ZCODE_OAUTH_ZAI } from './auth'
import { ZCodeConnection } from './connection'
import {
  ZCODE_BUILTIN_PROVIDER_CONFIG_VAR,
  ZCODE_CREDENTIAL_KEYS,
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
})
