// ZCode 宿主托管 OAuth 登录、登出与错误识别测试。

import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import type { HostedSpawn, HostedSpawnOptions } from '../driver'
import {
  extractAuthorizeUrl,
  formatZCodeError,
  isZCodeAuthError,
  parseZCodeLoginJson,
  runZCodeLogout,
  runZCodeOAuthLogin,
} from './auth'
import {
  ZCODE_CREDENTIAL_KEYS,
  readZCodeAccountCache,
  zcodeAccountCacheFile,
  zcodeCredentialsFile,
  zcodeManagedSecretFile,
} from './credentials'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-zcode-auth-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

function createMockChild(
  behavior: (streams: {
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
  let closed = false
  const close = (code: number | null): void => {
    if (closed) return
    closed = true
    stdout.end()
    stderr.end()
    proc.emit('close', code, null)
  }
  signal?.addEventListener('abort', () => close(null), { once: true })
  queueMicrotask(() => behavior({ stdout, stderr, close }))
  return proc
}

describe('ZCode 登录解析与错误识别', () => {
  it('提取授权链接并解析 zcode login --json 输出', () => {
    expect(
      extractAuthorizeUrl(
        'Open this URL to sign in:\nhttps://chat.z.ai/oauth/authorize?flow_id=abc123\n',
      ),
    ).toBe('https://chat.z.ai/oauth/authorize?flow_id=abc123')

    const parsed = parseZCodeLoginJson(
      JSON.stringify({
        status: 'ready',
        provider: 'bigmodel',
        user: { user_id: 'u_99', email: 'dev@zhipu.cn', name: 'Dev' },
        model: 'GLM-5.4',
      }),
      'zai',
    )
    expect(parsed).toEqual({
      provider: 'bigmodel',
      user: { userId: 'u_99', email: 'dev@zhipu.cn', name: 'Dev' },
      model: 'GLM-5.4',
    })
  })

  it('精准识别未登录、过期、未选模型与安全存储不可用错误', () => {
    expect(isZCodeAuthError('Error: HTTP 401 unauthorized')).toBe(true)
    expect(isZCodeAuthError('No provider configured. Run `zcode login` first.')).toBe(true)
    expect(isZCodeAuthError('CREDENTIAL_SECURE_STORAGE_UNAVAILABLE')).toBe(true)
    expect(
      isZCodeAuthError(
        'Error: System credential storage is unavailable. Unlock the OS credential store and restart to retry; headless servers require Secret Service, ZCODE_CREDENTIAL_SECRET, or a readable ZCODE_CREDENTIAL_SECRET_FILE of 32–4096 bytes.',
      ),
    ).toBe(true)
    expect(
      isZCodeAuthError('Error: Select a model before sending a message (traceId: trace-abc123)'),
    ).toBe(true)
    expect(isZCodeAuthError('SyntaxError: unexpected token')).toBe(false)
    expect(formatZCodeError('CREDENTIAL_SECURE_STORAGE_UNAVAILABLE')).toContain(
      'CREDENTIAL_SECURE_STORAGE_UNAVAILABLE',
    )
    expect(
      formatZCodeError(
        'Error: System credential storage is unavailable. Unlock the OS credential store and restart to retry.',
      ),
    ).toContain('CREDENTIAL_SECURE_STORAGE_UNAVAILABLE')
    expect(
      formatZCodeError('Error: Select a model before sending a message (traceId: trace-abc123)'),
    ).toMatch(/default model|默认模型/i)
    expect(formatZCodeError('Model is not configured')).toMatch(/default model|默认模型/i)
  })
})

describe('ZCode 托管 OAuth 登录与登出流程', () => {
  it('透传代理、预建隔离密钥、回传浏览器链接并写入账号缓存，登出时清理缓存', async () => {
    const root = await makeTempDir()
    const home = path.join(root, 'home')
    const isolated = path.join(root, 'isolated')
    const kettuDir = path.join(root, 'kettu-ext')
    await mkdir(home, { recursive: true })
    await mkdir(isolated, { recursive: true })

    const credsFile = zcodeCredentialsFile({ ZCODE_DATA_BASE_DIR: isolated }, home, 'darwin')
    const cacheFile = zcodeAccountCacheFile(kettuDir, credsFile, 'darwin')
    const openedUrls: string[] = []
    const spawnCalls: HostedSpawnOptions[] = []

    const loginSpawn: HostedSpawn = (opts) => {
      spawnCalls.push(opts)
      return createMockChild(({ stdout, stderr, close }) => {
        stderr.write(
          'Open this URL to sign in:\nhttps://zcode.z.ai/oauth/cli/authorize?flow=test-1\n',
        )
        void mkdir(path.dirname(credsFile), { recursive: true })
          .then(() =>
            writeFile(
              credsFile,
              JSON.stringify({
                [ZCODE_CREDENTIAL_KEYS.zaiAccessToken]: 'enc:v2:env:fp:iv.tag.ct',
                [ZCODE_CREDENTIAL_KEYS.sessionRevision]: 'enc:v2:env:fp:rev.tag.ct',
              }),
              'utf8',
            ),
          )
          .then(() => {
            stdout.write(
              JSON.stringify({
                status: 'ready',
                provider: 'zai',
                user: { user_id: 'uid_42', email: 'alice@z.ai', name: 'Alice' },
                model: 'GLM-5.4',
                credentialsPath: credsFile,
              }),
            )
            close(0)
          })
      }, opts.signal)
    }

    const abort = new AbortController()
    const outcome = await runZCodeOAuthLogin({
      command: '/usr/local/bin/zcode',
      baseArgs: [],
      provider: 'zai',
      env: {
        ZCODE_DATA_BASE_DIR: isolated,
        HTTPS_PROXY: 'http://127.0.0.1:7890',
      },
      platform: 'darwin',
      home,
      cacheFile,
      spawn: loginSpawn,
      client: {
        openLink: (url) => openedUrls.push(url),
        signal: abort.signal,
      },
    })

    expect(spawnCalls).toHaveLength(1)
    expect(spawnCalls[0]!.args).toEqual(['login', 'zai', '--json', '--no-browser'])
    expect(spawnCalls[0]!.env.ZCODE_HTTP_PROXY).toBe('http://127.0.0.1:7890')
    expect(spawnCalls[0]!.env.ZCODE_NO_PROXY).toContain('localhost')
    expect(openedUrls).toEqual(['https://zcode.z.ai/oauth/cli/authorize?flow=test-1'])
    expect(outcome.account).toEqual({
      kind: 'account',
      label: 'Z.AI Coding Plan',
      email: 'alice@z.ai',
    })

    // 隔离目录应已创建受管私有密钥文件。
    expect((await stat(zcodeManagedSecretFile(credsFile, 'darwin'))).isFile()).toBe(true)

    const cached = await readZCodeAccountCache(cacheFile)
    expect(cached?.email).toBe('alice@z.ai')
    expect(cached?.provider).toBe('zai')
    expect(cached?.sessionRevisionHash).toBeTruthy()

    // 执行登出并确认清理缓存。
    const logoutSpawn: HostedSpawn = (opts) => {
      spawnCalls.push(opts)
      return createMockChild(({ stdout, close }) => {
        stdout.write(JSON.stringify({ status: 'logged_out', provider: 'zai' }))
        close(0)
      }, opts.signal)
    }
    await runZCodeLogout({
      command: '/usr/local/bin/zcode',
      baseArgs: [],
      env: { ZCODE_DATA_BASE_DIR: isolated },
      platform: 'darwin',
      home,
      cacheFile,
      spawn: logoutSpawn,
    })
    expect(spawnCalls[1]!.args).toEqual(['logout', '--json'])
    expect(await readZCodeAccountCache(cacheFile)).toBeNull()
  })
})
