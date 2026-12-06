// 客户端原生插件宿主（host.ts）与 Dynamic Island 试点联动单元测试：
// 覆盖按 OS 过滤、安装/启停/重启/回滚、最小净化环境变量、受限 stdio JSON 帧校验、
// 1 分钟内连续崩溃 3 次自动停用、彻底卸载零磁盘残留、老用户平滑迁移与卸载后系统通知自动兜底。

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DYNAMIC_ISLAND_PLUGIN_ID,
  type NativePluginManifestEntry,
} from '@shared/native-plugins'
import { IslandBridge, type HelperProcess } from '../island/bridge'
import { ISLAND_PROTOCOL, type MainToIsland } from '../island/protocol'
import {
  ClientNativePluginHost,
  NativeProcessGuard,
  parseNativeStdioFrame,
  sanitizedNativeEnv,
  type ManagedNativeProcess,
} from './host'
import { nativePluginEnabledArg, nativePluginIdArg } from './ipc'
import { pluginRootDir, type NativePluginFetchResponse } from './manifest'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'kettu-native-host-'))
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

function makeBinaryResponse(bytes: Uint8Array): NativePluginFetchResponse {
  return {
    ok: true,
    status: 200,
    arrayBuffer: async () =>
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
    text: async () => Buffer.from(bytes).toString('utf8'),
    body: null,
  }
}

/** 模拟受管子进程，用于验证守护逻辑与崩溃熔断，无需起真实操作系统进程。 */
class FakeManagedProcess implements ManagedNativeProcess {
  readonly written: string[] = []
  killed = false
  private stdout: ((chunk: Uint8Array) => void) | null = null
  private stderr: ((text: string) => void) | null = null
  private exit: ((code: number | null, signal: string | null) => void) | null = null

  write(line: string): void {
    this.written.push(line)
    // 收到 quit 优雅退出帧时模拟正常退出
    if (line.includes('"type":"quit"')) {
      queueMicrotask(() => this.emitExit(0, null))
    }
  }
  onStdout(listener: (chunk: Uint8Array) => void): void {
    this.stdout = listener
  }
  onStderr(listener: (text: string) => void): void {
    this.stderr = listener
  }
  onExit(listener: (code: number | null, signal: string | null) => void): void {
    this.exit = listener
  }
  kill(signal: NodeJS.Signals = 'SIGKILL'): void {
    if (this.killed) return
    this.killed = true
    this.emitExit(null, signal)
  }
  pushStdout(text: string): void {
    this.stdout?.(Buffer.from(text, 'utf8'))
  }
  pushStderr(text: string): void {
    this.stderr?.(text)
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

/** 模拟 IslandBridge 使用的 HelperProcess。 */
class FakeIslandHelper implements HelperProcess {
  readonly sent: MainToIsland[] = []
  killed = false
  private out: ((chunk: Uint8Array) => void) | null = null
  private exit: ((code: number | null, signal: string | null) => void) | null = null

  write(line: string): void {
    const msg = JSON.parse(line) as MainToIsland
    this.sent.push(msg)
    if (msg.type === 'quit') {
      queueMicrotask(() => this.emitExit(0, null))
    }
  }
  unread(): number {
    return 0
  }
  onStdout(listener: (chunk: Uint8Array) => void): void {
    this.out = listener
  }
  onStderr(): void {}
  onExit(listener: (code: number | null, signal: string | null) => void): void {
    this.exit = listener
  }
  kill(): void {
    if (this.killed) return
    this.killed = true
    this.emitExit(null, 'SIGKILL')
  }
  sayReady(): void {
    this.out?.(
      Buffer.from(
        `${JSON.stringify({ type: 'ready', protocol: ISLAND_PROTOCOL, version: '0.1.51' })}\n`,
        'utf8',
      ),
    )
  }
  private emitExit(code: number | null, signal: string | null): void {
    const fn = this.exit
    this.exit = null
    fn?.(code, signal)
  }
}

describe('按操作系统过滤与最小净化环境变量', () => {
  it('Dynamic Island 仅在 darwin 显示，Windows 和 Linux 下自动过滤且拒绝安装', async () => {
    const baseDir = await makeTempDir()
    const makeHost = (platform: NodeJS.Platform) =>
      new ClientNativePluginHost({
        baseDir,
        appVersion: '0.1.51',
        platform,
        route: () => ({ downloadSource: 'github', cloudEnabled: true }),
      })

    const macHost = makeHost('darwin')
    expect(macHost.list().map((p) => p.id)).toEqual([DYNAMIC_ISLAND_PLUGIN_ID])

    for (const os of ['win32', 'linux'] as const) {
      const host = makeHost(os)
      expect(host.list()).toEqual([])
      expect(host.get(DYNAMIC_ISLAND_PLUGIN_ID)).toBeNull()
      await expect(host.install(DYNAMIC_ISLAND_PLUGIN_ID)).rejects.toThrow()
    }
  })

  it('sanitizedNativeEnv 严格剥离用户与 Agent 密钥变量', () => {
    const clean = sanitizedNativeEnv({
      platform: 'darwin',
      sourceEnv: {
        HOME: '/Users/tester',
        TMPDIR: '/tmp',
        PATH: '/custom/unsafe/bin',
        ANTHROPIC_API_KEY: 'sk-ant-secret',
        OPENAI_API_KEY: 'sk-openai-secret',
        GITHUB_TOKEN: 'ghp_secret',
        KETTU_ISLAND_DEBUG: '1',
      },
    })

    expect(clean).toEqual({
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: '/Users/tester',
      TMPDIR: '/tmp',
    })
    expect(clean.ANTHROPIC_API_KEY).toBeUndefined()
    expect(clean.OPENAI_API_KEY).toBeUndefined()
    expect(clean.GITHUB_TOKEN).toBeUndefined()
    expect(clean.KETTU_ISLAND_DEBUG).toBeUndefined()
  })

  it('parseNativeStdioFrame 拦截非法 JSON、超长行与非白名单消息类型', () => {
    const allow = new Set(['ready', 'answer'])
    expect(parseNativeStdioFrame('{"type":"ready","protocol":4}', allow)).toMatchObject({
      ok: true,
      message: { type: 'ready' },
    })
    expect(parseNativeStdioFrame('not json', allow)).toMatchObject({ ok: false })
    expect(parseNativeStdioFrame('[]', allow)).toMatchObject({ ok: false })
    expect(parseNativeStdioFrame('{"type":"exec_shell"}', allow)).toMatchObject({ ok: false })
  })

  it('IPC 参数校验严格拦截路径穿越 ID 与非布尔开关', () => {
    expect(nativePluginIdArg('sh.kettu.dynamic-island')).toBe('sh.kettu.dynamic-island')
    for (const bad of ['', '../etc', 'a/b', 'UPPER', 123, null]) {
      expect(() => nativePluginIdArg(bad)).toThrow()
    }
    expect(nativePluginEnabledArg(true)).toBe(true)
    expect(nativePluginEnabledArg(false)).toBe(false)
    for (const bad of ['true', 1, null, undefined]) {
      expect(() => nativePluginEnabledArg(bad)).toThrow()
    }
  })
})

describe('通用子进程守卫：1 分钟内连续崩溃 3 次自动停用', () => {
  it('1 分钟内崩溃 3 次自动熔断停用并持久化故障，手动重启后恢复', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)

    const baseDir = await makeTempDir()
    const bytes = Buffer.from('#!/bin/sh\nexit 0\n', 'utf8')
    const customEntry: NativePluginManifestEntry = {
      id: 'com.community.hud-widget',
      name: 'HUD Widget',
      version: '1.0.0',
      publisher: '@community',
      official: false,
      runtimeTier: 3,
      category: 'desktop',
      platforms: ['darwin'],
      binaryName: 'hud-widget',
      sizeBytes: bytes.byteLength,
      sha256: sha256Hex(bytes),
      urls: {
        github: 'https://github.com/example/hud/releases/download/v1.0.0/hud-widget',
      },
      minProtocolVersion: 1,
      maxProtocolVersion: 1,
    }

    const spawned: FakeManagedProcess[] = []
    const host = new ClientNativePluginHost({
      baseDir,
      appVersion: '0.1.51',
      platform: 'darwin',
      route: () => ({ downloadSource: 'github', cloudEnabled: true }),
      initialCatalog: [customEntry],
      fetcher: async () => makeBinaryResponse(bytes),
      spawnProcess: () => {
        const proc = new FakeManagedProcess()
        spawned.push(proc)
        return proc
      },
      now: () => Date.now(),
      guardRestartDelayMs: 1_000,
    })

    await host.init()
    const installed = await host.install(customEntry.id)
    expect(installed.installState).toBe('installed')
    expect(installed.enabled).toBe(true)
    expect(installed.runState).toEqual({ state: 'running' })
    expect(spawned).toHaveLength(1)

    // 第 1 次崩溃 -> 1 秒后自动拉起
    spawned.at(-1)!.crash(1)
    expect(host.get(customEntry.id)?.runState).toEqual({ state: 'off' })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(spawned).toHaveLength(2)
    expect(host.get(customEntry.id)?.runState).toEqual({ state: 'running' })

    // 第 2 次崩溃 -> 1 秒后自动拉起
    await vi.advanceTimersByTimeAsync(5_000)
    spawned.at(-1)!.crash(2)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(spawned).toHaveLength(3)

    // 第 3 次崩溃（在 60 秒窗口内）-> 立即熔断自动停用，不再自动重拉
    await vi.advanceTimersByTimeAsync(5_000)
    spawned.at(-1)!.crash(137)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(spawned).toHaveLength(3)

    const failedRecord = host.get(customEntry.id)!
    expect(failedRecord.runState.state).toBe('failed')
    if (failedRecord.runState.state === 'failed') {
      expect(failedRecord.runState.reason).toBe('crashed')
    }
    expect(failedRecord.enabled).toBe(false)

    // 手动重启后清除熔断计数并恢复运行
    const restarted = await host.restart(customEntry.id)
    expect(restarted.enabled).toBe(true)
    expect(restarted.runState).toEqual({ state: 'running' })
    expect(spawned).toHaveLength(4)

    await host.dispose()
  })

  it('连续收到 5 条非法 stdio 行帧会主动重启隔离故障子进程', async () => {
    const procs: FakeManagedProcess[] = []
    const guard = new NativeProcessGuard({
      id: 'com.test.frame-guard',
      platform: 'darwin',
      allowedMessageTypes: new Set(['ping']),
      spawnProcess: () => {
        const proc = new FakeManagedProcess()
        procs.push(proc)
        return proc
      },
      restartDelayMs: 50,
    })

    await guard.start('/fake/bin')
    expect(procs).toHaveLength(1)
    for (let i = 0; i < 5; i++) {
      procs[0]!.pushStdout('{"type":"forbidden"}\n')
    }
    expect(procs[0]!.killed).toBe(true)
    await guard.stop()
  })
})

describe('Dynamic Island 首个试点：迁移、卸载删二进制与自动恢复系统通知兜底', () => {
  it('老用户升级无感迁移、卸载后彻底删二进制且自动恢复系统通知兜底、重装立即可用', async () => {
    const baseDir = await makeTempDir()
    const bundledDir = await makeTempDir()
    const bundledBinary = join(bundledDir, 'kettu-island')
    const bundledBytes = Buffer.from('#!/bin/sh\necho kettu-island\n', 'utf8')
    await writeFile(bundledBinary, bundledBytes)
    if (process.platform !== 'win32') await chmod(bundledBinary, 0o755)

    // 模拟设置中的 notifications.island 开关
    let settingsIslandEnabled = true
    const helpers: FakeIslandHelper[] = []

    const host = new ClientNativePluginHost({
      baseDir,
      appVersion: '0.1.51',
      platform: 'darwin',
      route: () => ({ downloadSource: 'github', cloudEnabled: true }),
      bundledSource: (id) => (id === DYNAMIC_ISLAND_PLUGIN_ID ? bundledBinary : null),
      legacyDynamicIslandEnabled: () => settingsIslandEnabled,
      // 模拟离线环境：不联网，依赖本地受信任随包二进制迁移与重装
      fetcher: async () => {
        throw new Error('offline')
      },
    })

    const bridge = new IslandBridge({
      enabled: () =>
        host.isEnabled(DYNAMIC_ISLAND_PLUGIN_ID) && settingsIslandEnabled,
      allowed: () => true,
      windowFocused: () => false,
      colorMode: () => 'dark',
      version: '0.1.51',
      locale: () => 'zh-CN',
      strings: () => ({ 'status.running': '运行中' }),
      spawn: async () => {
        // 严格从 ClientNativePluginHost 受管目录解析二进制，已卸载返回 null
        const managedPath = host.getInstalledBinaryPath(DYNAMIC_ISLAND_PLUGIN_ID)
        if (!managedPath) return null
        const helper = new FakeIslandHelper()
        helpers.push(helper)
        return helper
      },
      connectLocal: () => ({
        request: async () => [] as never,
        close: () => {},
      }),
      callRemote: async () => [],
      openRemotes: () => [],
      open: () => {},
      updateStatus: () => null,
      noticeAction: () => {},
      status: () => host.notifyDriverStateChanged(DYNAMIC_ISLAND_PLUGIN_ID),
      log: { info: () => {}, warn: () => {}, error: () => {} },
    })

    host.registerDriver({
      id: DYNAMIC_ISLAND_PLUGIN_ID,
      getRunState: () => bridge.state(),
      sync: ({ installed, enabled }) => {
        settingsIslandEnabled = installed && enabled
        bridge.settingsChanged()
      },
      restart: async ({ installed, enabled }) => {
        if (!installed) return
        settingsIslandEnabled = enabled
        await bridge.stopAndWait()
        bridge.settingsChanged()
      },
      stop: async () => {
        await bridge.stopAndWait()
      },
    })

    // 1. 初始化：老用户开启了旧版设置且存在随包 helper -> 平滑迁移到受管目录
    await host.init()
    const migrated = host.get(DYNAMIC_ISLAND_PLUGIN_ID)!
    expect(migrated.installState).toBe('installed')
    expect(migrated.enabled).toBe(true)
    expect(migrated.installedPath).toContain(join(baseDir, DYNAMIC_ISLAND_PLUGIN_ID, '0.1.51'))
    expect(existsSync(migrated.installedPath!)).toBe(true)

    // 2. 首窗展示后启动灵动岛并握手就绪 -> 此时灵动岛接管提醒（不再发重复系统通知）
    bridge.firstWindowShown()
    await Promise.resolve()
    await Promise.resolve()
    expect(helpers).toHaveLength(1)
    helpers[0]!.sayReady()
    await Promise.resolve()

    const sampleAttention = {
      kind: 'turn-ended' as const,
      sessionId: 's1',
      title: 'Done',
      body: 'Finished',
    }
    expect(bridge.showing()).toBe(true)
    expect(bridge.shows(sampleAttention)).toBe(true)
    expect(host.get(DYNAMIC_ISLAND_PLUGIN_ID)?.runState).toEqual({ state: 'running' })

    // 3. 用户点击 Uninstall -> 停止岛进程、彻底删除受管目录二进制、自动恢复系统通知兜底
    const afterUninstall = await host.uninstall(DYNAMIC_ISLAND_PLUGIN_ID)
    expect(afterUninstall.installState).toBe('not-installed')
    expect(afterUninstall.enabled).toBe(false)
    expect(afterUninstall.installedPath).toBeNull()
    expect(afterUninstall.runState).toEqual({ state: 'off' })
    expect(settingsIslandEnabled).toBe(false)
    expect(host.getInstalledBinaryPath(DYNAMIC_ISLAND_PLUGIN_ID)).toBeNull()
    expect(existsSync(pluginRootDir(baseDir, DYNAMIC_ISLAND_PLUGIN_ID))).toBe(false)

    // 关键断言：卸载后 island.showing() 为 false，系统通知兜底立即恢复！
    expect(bridge.showing()).toBe(false)
    expect(bridge.shows(sampleAttention)).toBe(false)
    expect(helpers[0]!.sent.some((m) => m.type === 'quit')).toBe(true)

    // 4. 模拟应用重启：即使随包 helper 仍在磁盘且旧开关曾为真，由于用户已主动卸载，绝不偷偷重装回来
    const restartedHost = new ClientNativePluginHost({
      baseDir,
      appVersion: '0.1.51',
      platform: 'darwin',
      route: () => ({ downloadSource: 'github', cloudEnabled: true }),
      bundledSource: (id) => (id === DYNAMIC_ISLAND_PLUGIN_ID ? bundledBinary : null),
      legacyDynamicIslandEnabled: () => true,
    })
    await restartedHost.init()
    expect(restartedHost.isInstalled(DYNAMIC_ISLAND_PLUGIN_ID)).toBe(false)
    expect(restartedHost.getInstalledBinaryPath(DYNAMIC_ISLAND_PLUGIN_ID)).toBeNull()

    // 5. 用户再次点击 Install -> 重新装入受管目录并立即可用
    const reinstalled = await host.install(DYNAMIC_ISLAND_PLUGIN_ID)
    expect(reinstalled.installState).toBe('installed')
    expect(reinstalled.enabled).toBe(true)
    expect(existsSync(reinstalled.installedPath!)).toBe(true)
    expect(settingsIslandEnabled).toBe(true)

    await Promise.resolve()
    await Promise.resolve()
    expect(helpers).toHaveLength(2)
    helpers[1]!.sayReady()
    await Promise.resolve()
    expect(bridge.showing()).toBe(true)
    expect(bridge.shows(sampleAttention)).toBe(true)

    bridge.quit()
    await host.dispose()
  })
})
