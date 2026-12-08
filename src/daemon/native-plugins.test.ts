// 无头守护进程 Tier 3 原生插件运行时单元测试：
// 覆盖桌面专属插件（如 Dynamic Island）自动过滤、Ed25519 签名混合清单加载、
// 无头插件完整生命周期（安装/列举/启停/重启/回滚/卸载）、3 次/分钟崩溃自动熔断，
// 以及声明 streamBus / remote.stream 时仅通过初始 stdio 握手帧下发本地套接字与 32 字节一次性令牌。

import { createHash, generateKeyPairSync } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DYNAMIC_ISLAND_PLUGIN_ID,
  NATIVE_PLUGIN_HANDSHAKE_TYPE,
  type NativePluginHandshakeFrame,
  type NativePluginManifestEntry,
} from '@shared/native-plugins'
import { PLUGIN_STREAM_BUS_PROTOCOL_VERSION } from '@shared/plugin-stream-bus'
import {
  createDynamicIslandManifestEntry,
  type ManagedNativeProcess,
} from '../main/native-plugins/host'
import {
  exportRawEd25519PublicKey,
  pluginRootDir,
  signReleaseManifest,
  type NativePluginFetchResponse,
} from '../main/native-plugins/manifest'
import { createDaemonNativePlugins, DAEMON_NATIVE_PLUGINS_DIR } from './native-plugins'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'kettu-daemon-native-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function sha256Hex(buf: Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex')
}

function makeResponse(bytes: Uint8Array | string, status = 200): NativePluginFetchResponse {
  const buf = typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : Buffer.from(bytes)
  return {
    ok: status >= 200 && status < 300,
    status,
    arrayBuffer: async () =>
      buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer,
    text: async () => buf.toString('utf8'),
    body: null,
  }
}

class FakeManagedProcess implements ManagedNativeProcess {
  readonly written: string[] = []
  killed = false
  private exit: ((code: number | null, signal: string | null) => void) | null = null

  constructor(
    readonly binaryPath: string,
    readonly env: NodeJS.ProcessEnv,
  ) {}

  write(line: string): void {
    this.written.push(line)
    if (line.includes('"type":"quit"')) {
      queueMicrotask(() => this.emitExit(0, null))
    }
  }
  onStdout(): void {}
  onStderr(): void {}
  onExit(listener: (code: number | null, signal: string | null) => void): void {
    this.exit = listener
  }
  kill(signal: NodeJS.Signals = 'SIGKILL'): void {
    if (this.killed) return
    this.killed = true
    this.emitExit(null, signal)
  }
  crash(code = 1): void {
    this.emitExit(code, null)
  }
  private emitExit(code: number | null, signal: string | null): void {
    const fn = this.exit
    this.exit = null
    fn?.(code, signal)
  }
}

function makeHeadlessEntry(
  bytes: Uint8Array,
  overrides: Partial<NativePluginManifestEntry> = {},
): NativePluginManifestEntry {
  return {
    id: 'sh.kettu.headless-sync-agent',
    name: 'Headless Sync Helper',
    version: '1.0.0',
    publisher: '@kettu-labs',
    official: true,
    runtimeTier: 3,
    category: 'automation',
    headless: true,
    streamBus: true,
    permissions: ['remote.stream', 'remote.hosts'],
    platforms: ['linux', 'darwin', 'win32'],
    binaryName: 'kettu-sync-helper',
    sizeBytes: bytes.byteLength,
    sha256: sha256Hex(bytes),
    urls: {
      github: 'https://github.com/KettuAI/Kettu/releases/download/v1.0.0/kettu-sync-helper',
    },
    minProtocolVersion: 1,
    maxProtocolVersion: 1,
    ...overrides,
  }
}

describe('守护进程无头模式过滤桌面专属插件', () => {
  it('即使在 darwin 上也会自动过滤 Dynamic Island 与未标记 headless 的桌面插件', async () => {
    const dataPath = await makeTempDir()
    const desktopBytes = Buffer.from('#!/bin/sh\necho desktop-only\n', 'utf8')
    const headlessBytes = Buffer.from('#!/bin/sh\necho headless\n', 'utf8')

    const desktopImplicit: NativePluginManifestEntry = {
      id: 'com.example.gui-overlay',
      name: 'GUI Overlay',
      version: '1.0.0',
      publisher: '@community',
      official: false,
      runtimeTier: 3,
      category: 'desktop',
      platforms: ['darwin', 'linux'],
      binaryName: 'gui-overlay',
      sizeBytes: desktopBytes.byteLength,
      sha256: sha256Hex(desktopBytes),
      urls: { github: 'https://github.com/example/gui/releases/download/v1.0.0/gui-overlay' },
      minProtocolVersion: 1,
      maxProtocolVersion: 1,
    }
    const islandEntry = createDynamicIslandManifestEntry('0.1.59')
    const headlessEntry = makeHeadlessEntry(headlessBytes)

    // 验证签名清单中同时包含桌面专属与无头插件时，无头宿主验签后只暴露 headless: true 条目
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const rawPub = exportRawEd25519PublicKey(publicKey)
    const signedManifest = signReleaseManifest(
      {
        kettuVersion: '0.1.59',
        releasedAt: '2026-12-08T00:00:00Z',
        plugins: [
          { ...islandEntry, sha256: sha256Hex(desktopBytes), sizeBytes: desktopBytes.byteLength },
          desktopImplicit,
          headlessEntry,
        ],
      },
      privateKey,
    )

    for (const platform of ['darwin', 'linux'] as const) {
      const daemonPlugins = createDaemonNativePlugins({
        dataPath: join(dataPath, platform),
        version: '0.1.59',
        platform,
        arch: 'arm64',
        keys: [rawPub],
        route: () => ({ downloadSource: 'github', cloudEnabled: true }),
        fetcher: async (url) => {
          if (url.endsWith('native-plugins-manifest.json')) {
            return makeResponse(JSON.stringify(signedManifest))
          }
          return makeResponse(headlessBytes)
        },
        spawnProcess: (bin, env) => new FakeManagedProcess(bin, env),
      })

      await daemonPlugins.init()
      // 默认初始化不含 Dynamic Island
      expect(daemonPlugins.list()).toEqual([])
      expect(daemonPlugins.get(DYNAMIC_ISLAND_PLUGIN_ID)).toBeNull()

      await daemonPlugins.refreshManifest()
      expect(daemonPlugins.list().map((p) => p.id)).toEqual([headlessEntry.id])
      expect(daemonPlugins.get(DYNAMIC_ISLAND_PLUGIN_ID)).toBeNull()
      expect(daemonPlugins.get(desktopImplicit.id)).toBeNull()

      await expect(daemonPlugins.install(DYNAMIC_ISLAND_PLUGIN_ID)).rejects.toThrow(/无头守护进程/)
      await expect(daemonPlugins.install(desktopImplicit.id)).rejects.toThrow(/无头守护进程/)

      await daemonPlugins.dispose()
    }
  })
})

describe('无头原生插件生命周期、3 次/分钟熔断与 stdio 握手令牌安全', () => {
  it('支持 Linux 守护进程上的 install/list/disable/enable/restart/uninstall 完整闭环', async () => {
    const dataPath = await makeTempDir()
    const bytes = Buffer.from('#!/bin/sh\necho daemon-plugin\n', 'utf8')
    const entry = makeHeadlessEntry(bytes, { streamBus: false, permissions: ['remote.hosts'] })
    const spawned: FakeManagedProcess[] = []

    const daemonPlugins = createDaemonNativePlugins({
      dataPath,
      version: '0.1.59',
      platform: 'linux',
      arch: 'x64',
      route: () => ({ downloadSource: 'github', cloudEnabled: true }),
      initialCatalog: [entry],
      fetcher: async () => makeResponse(bytes),
      spawnProcess: (bin, env) => {
        const proc = new FakeManagedProcess(bin, env)
        spawned.push(proc)
        return proc
      },
    })

    await daemonPlugins.init()
    expect(daemonPlugins.list()).toHaveLength(1)
    expect(daemonPlugins.isInstalled(entry.id)).toBe(false)

    // 1. 安装并自动启动
    const installed = await daemonPlugins.install(entry.id)
    expect(installed.installState).toBe('installed')
    expect(installed.enabled).toBe(true)
    expect(installed.runState).toEqual({ state: 'running' })
    expect(daemonPlugins.isInstalled(entry.id)).toBe(true)
    expect(daemonPlugins.isEnabled(entry.id)).toBe(true)
    expect(daemonPlugins.hasPermission(entry.id, 'remote.hosts')).toBe(true)
    expect(daemonPlugins.hasPermission(entry.id, 'remote.stream')).toBe(false)
    expect(spawned).toHaveLength(1)

    // 2. 停用 -> 发送 quit 并停止
    const disabled = await daemonPlugins.setEnabled(entry.id, false)
    expect(disabled.enabled).toBe(false)
    expect(disabled.runState).toEqual({ state: 'off' })
    expect(spawned[0]!.written.some((line) => line.includes('"type":"quit"'))).toBe(true)

    // 3. 重新启用
    const enabled = await daemonPlugins.setEnabled(entry.id, true)
    expect(enabled.enabled).toBe(true)
    expect(enabled.runState).toEqual({ state: 'running' })
    expect(spawned).toHaveLength(2)

    // 4. 手动重启
    const restarted = await daemonPlugins.restart(entry.id)
    expect(restarted.runState).toEqual({ state: 'running' })
    expect(spawned).toHaveLength(3)

    // 5. 彻底卸载并清空受管磁盘目录
    const uninstalled = await daemonPlugins.uninstall(entry.id)
    expect(uninstalled.installState).toBe('not-installed')
    expect(uninstalled.enabled).toBe(false)
    expect(uninstalled.installedPath).toBeNull()
    expect(existsSync(pluginRootDir(join(dataPath, DAEMON_NATIVE_PLUGINS_DIR), entry.id))).toBe(
      false,
    )

    await daemonPlugins.dispose()
  })

  it('1 分钟内连续崩溃 3 次触发自动熔断停用，手动重启后清除计数并恢复运行', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(2_000_000)

    const dataPath = await makeTempDir()
    const bytes = Buffer.from('#!/bin/sh\nexit 1\n', 'utf8')
    const entry = makeHeadlessEntry(bytes, { streamBus: false, permissions: [] })
    const spawned: FakeManagedProcess[] = []

    const daemonPlugins = createDaemonNativePlugins({
      dataPath,
      version: '0.1.59',
      platform: 'linux',
      arch: 'arm64',
      route: () => ({ downloadSource: 'github', cloudEnabled: true }),
      initialCatalog: [entry],
      fetcher: async () => makeResponse(bytes),
      spawnProcess: (bin, env) => {
        const proc = new FakeManagedProcess(bin, env)
        spawned.push(proc)
        return proc
      },
      now: () => Date.now(),
      guardRestartDelayMs: 500,
    })

    await daemonPlugins.init()
    await daemonPlugins.install(entry.id)
    expect(spawned).toHaveLength(1)

    // 第 1 次崩溃 -> 自动拉起
    spawned.at(-1)!.crash(1)
    await vi.advanceTimersByTimeAsync(500)
    expect(spawned).toHaveLength(2)

    // 第 2 次崩溃 -> 自动拉起
    await vi.advanceTimersByTimeAsync(2_000)
    spawned.at(-1)!.crash(1)
    await vi.advanceTimersByTimeAsync(500)
    expect(spawned).toHaveLength(3)

    // 第 3 次崩溃（60s 滑动窗口内）-> 熔断自动停用，不再重拉
    await vi.advanceTimersByTimeAsync(2_000)
    spawned.at(-1)!.crash(137)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(spawned).toHaveLength(3)

    const record = daemonPlugins.get(entry.id)!
    expect(record.enabled).toBe(false)
    expect(record.runState).toMatchObject({ state: 'failed', reason: 'crashed' })

    // 手动重启后恢复
    const resumed = await daemonPlugins.restart(entry.id)
    expect(resumed.enabled).toBe(true)
    expect(resumed.runState).toEqual({ state: 'running' })
    expect(spawned).toHaveLength(4)

    await daemonPlugins.dispose()
  })

  it('声明 remote.stream 时仅通过初始 stdio 握手帧下发本地套接字与 32 字节一次性令牌，且退出时自动清理', async () => {
    const dataPath = await makeTempDir()
    const bytes = Buffer.from('#!/bin/sh\necho stream-worker\n', 'utf8')
    const entry = makeHeadlessEntry(bytes, {
      streamBus: true,
      permissions: ['remote.stream'],
    })

    const spawned: FakeManagedProcess[] = []
    const provisioned: { socketPath: string; tokenHex: string; disposed: boolean }[] = []

    const daemonPlugins = createDaemonNativePlugins({
      dataPath,
      version: '0.1.59',
      platform: 'linux',
      arch: 'x64',
      route: () => ({ downloadSource: 'github', cloudEnabled: true }),
      initialCatalog: [entry],
      fetcher: async () => makeResponse(bytes),
      provisionDataSocket: ({ socketPath, token }) => {
        const record = {
          socketPath,
          tokenHex: Buffer.from(token).toString('hex'),
          disposed: false,
        }
        provisioned.push(record)
        return {
          socketPath,
          token,
          dispose: () => {
            record.disposed = true
          },
        }
      },
      spawnProcess: (bin, env) => {
        const proc = new FakeManagedProcess(bin, env)
        spawned.push(proc)
        return proc
      },
    })

    await daemonPlugins.init()
    await daemonPlugins.install(entry.id)

    expect(provisioned).toHaveLength(1)
    expect(spawned).toHaveLength(1)
    const firstLease = provisioned[0]!
    const firstProc = spawned[0]!

    // 1. 环境变量绝不携带 socket 路径或 32 字节会话令牌
    const serializedEnv = JSON.stringify(firstProc.env)
    expect(serializedEnv).not.toContain(firstLease.socketPath)
    expect(serializedEnv).not.toContain(firstLease.tokenHex)

    // 2. 首条 stdio 帧必须是 kettu.handshake，包含合法 socket 路径与 64 位小写 hex 令牌
    expect(firstProc.written.length).toBeGreaterThanOrEqual(1)
    const handshake = JSON.parse(firstProc.written[0]!) as NativePluginHandshakeFrame
    expect(handshake).toEqual({
      type: NATIVE_PLUGIN_HANDSHAKE_TYPE,
      protocolVersion: 1,
      pluginId: entry.id,
      streamBus: {
        socketPath: firstLease.socketPath,
        tokenHex: firstLease.tokenHex,
        protocolVersion: PLUGIN_STREAM_BUS_PROTOCOL_VERSION,
      },
    })
    expect(handshake.streamBus!.tokenHex).toMatch(/^[0-9a-f]{64}$/)
    expect(handshake.streamBus!.socketPath.endsWith('.sock')).toBe(true)

    // 3. 重启后旧租约被回收，并签发全新的随机一次性令牌与套接字路径
    await daemonPlugins.restart(entry.id)
    expect(firstLease.disposed).toBe(true)
    expect(provisioned).toHaveLength(2)
    expect(provisioned[1]!.tokenHex).not.toBe(firstLease.tokenHex)
    expect(provisioned[1]!.socketPath).not.toBe(firstLease.socketPath)

    // 4. 卸载后新租约也被彻底回收
    await daemonPlugins.uninstall(entry.id)
    expect(provisioned[1]!.disposed).toBe(true)
    await daemonPlugins.dispose()
  })

  it('Windows 平台上为 streamBus 原生插件分配命名管道 \\\\.\\pipe\\kettu-np-<random>', async () => {
    const dataPath = await makeTempDir()
    const bytes = Buffer.from('MZ-fake-pe', 'utf8')
    const entry = makeHeadlessEntry(bytes, {
      binaryName: 'kettu-sync-helper.exe',
      platforms: ['win32'],
      permissions: ['remote.stream'],
    })

    const spawned: FakeManagedProcess[] = []
    const daemonPlugins = createDaemonNativePlugins({
      dataPath,
      version: '0.1.59',
      platform: 'win32',
      arch: 'x64',
      route: () => ({ downloadSource: 'github', cloudEnabled: true }),
      initialCatalog: [entry],
      fetcher: async () => makeResponse(bytes),
      spawnProcess: (bin, env) => {
        const proc = new FakeManagedProcess(bin, env)
        spawned.push(proc)
        return proc
      },
    })

    await daemonPlugins.init()
    await daemonPlugins.install(entry.id)

    expect(spawned).toHaveLength(1)
    const handshake = JSON.parse(spawned[0]!.written[0]!) as NativePluginHandshakeFrame
    expect(handshake.streamBus?.socketPath).toMatch(/^\\\\\.\\pipe\\kettu-np-[0-9a-f]{24}$/)
    expect(handshake.streamBus?.tokenHex).toMatch(/^[0-9a-f]{64}$/)
    await daemonPlugins.dispose()
  })
})
