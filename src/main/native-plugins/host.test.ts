// 客户端原生插件宿主（host.ts）与 Dynamic Island 试点联动单元测试：
// 覆盖按 OS 过滤、安装/启停/重启/回滚、最小净化环境变量、受限 stdio JSON 帧校验、
// 1 分钟内连续崩溃 3 次自动停用、彻底卸载零磁盘残留、老用户平滑迁移与卸载后系统通知自动兜底。

import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DYNAMIC_ISLAND_PLUGIN_ID,
  REMOTE_DESKTOP_PLUGIN_ID,
  type NativePluginManifestEntry,
} from '@shared/native-plugins'
import type { PluginRecallList } from '@shared/plugin-recalls'
import { IslandBridge, type HelperProcess } from '../island/bridge'
import { ISLAND_PROTOCOL, type MainToIsland } from '../island/protocol'
import { updateFileMessage } from '../update-sources'
import {
  ClientNativePluginHost,
  createDynamicIslandManifestEntry,
  createRemoteDesktopManifestEntry,
  NativeProcessGuard,
  parseNativeStdioFrame,
  sanitizedNativeEnv,
  spawnManagedNativeProcess,
  type ManagedNativeProcess,
} from './host'
import { nativePluginEnabledArg, nativePluginIdArg } from './ipc'
import {
  channelManifestSigningBytes,
  pluginRootDir,
  type NativePluginFetchResponse,
} from './manifest'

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
    expect(macHost.list().map((p) => p.id)).toEqual([
      DYNAMIC_ISLAND_PLUGIN_ID,
      REMOTE_DESKTOP_PLUGIN_ID,
    ])

    const winHost = makeHost('win32')
    expect(winHost.list().map((p) => p.id)).toEqual([REMOTE_DESKTOP_PLUGIN_ID])
    expect(winHost.get(DYNAMIC_ISLAND_PLUGIN_ID)).toBeNull()
    await expect(winHost.install(DYNAMIC_ISLAND_PLUGIN_ID)).rejects.toThrow()

    const linuxHost = makeHost('linux')
    expect(linuxHost.list()).toEqual([])
    expect(linuxHost.get(DYNAMIC_ISLAND_PLUGIN_ID)).toBeNull()
    expect(linuxHost.get(REMOTE_DESKTOP_PLUGIN_ID)).toBeNull()
    await expect(linuxHost.install(DYNAMIC_ISLAND_PLUGIN_ID)).rejects.toThrow()
    await expect(linuxHost.install(REMOTE_DESKTOP_PLUGIN_ID)).rejects.toThrow()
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
      initialCatalog: [createDynamicIslandManifestEntry('0.1.51')],
      bundledSource: (id) => (id === DYNAMIC_ISLAND_PLUGIN_ID ? bundledBinary : null),
      legacyDynamicIslandEnabled: () => settingsIslandEnabled,
      // 模拟离线环境：不联网，依赖本地受信任随包二进制迁移与重装
      fetcher: async () => {
        throw new Error('offline')
      },
    })

    const bridge = new IslandBridge({
      enabled: () => host.isEnabled(DYNAMIC_ISLAND_PLUGIN_ID) && settingsIslandEnabled,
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

describe('随 App 升级自动同步受管原生插件 (#5151)', () => {
  it('App 升级时自动同步新版随包二进制、保留 previousVersion 支持回滚并尊重显式回滚与卸载', async () => {
    const baseDir = await makeTempDir()
    const bundledDir = await makeTempDir()
    const bundledBinary = join(bundledDir, 'kettu-island')

    const v53Bytes = Buffer.from('#!/bin/sh\necho kettu-island-0.1.53\n', 'utf8')
    const v63Bytes = Buffer.from('#!/bin/sh\necho kettu-island-0.1.63-IslandPanelLayout\n', 'utf8')
    const v63RebuiltBytes = Buffer.from(
      '#!/bin/sh\necho kettu-island-0.1.63-rebuilt-digest\n',
      'utf8',
    )
    const v64Bytes = Buffer.from('#!/bin/sh\necho kettu-island-0.1.64\n', 'utf8')

    await writeFile(bundledBinary, v53Bytes)
    if (process.platform !== 'win32') await chmod(bundledBinary, 0o755)

    let currentTime = 1_000
    const syncedPaths: Array<{ installed: boolean; enabled: boolean; binaryPath: string | null }> =
      []
    const makeHost = (appVersion: string) => {
      const host = new ClientNativePluginHost({
        baseDir,
        appVersion,
        platform: 'darwin',
        route: () => ({ downloadSource: 'github', cloudEnabled: true }),
        initialCatalog: [createDynamicIslandManifestEntry(appVersion)],
        bundledSource: (id) => (id === DYNAMIC_ISLAND_PLUGIN_ID ? bundledBinary : null),
        legacyDynamicIslandEnabled: () => true,
        now: () => currentTime,
      })
      host.registerDriver({
        id: DYNAMIC_ISLAND_PLUGIN_ID,
        getRunState: () => ({ state: 'running' }),
        sync: (state) => {
          syncedPaths.push(state)
        },
        restart: () => {},
        stop: () => {},
      })
      return host
    }

    // 1. 0.1.53 首次迁移安装
    const host53 = makeHost('0.1.53')
    await host53.init()
    const rec53 = host53.get(DYNAMIC_ISLAND_PLUGIN_ID)!
    expect(rec53.installedVersion).toBe('0.1.53')
    expect(rec53.previousVersion).toBeNull()
    expect(syncedPaths.at(-1)?.binaryPath).toContain(join('sh.kettu.dynamic-island', '0.1.53'))

    // 2. App 升级至 0.1.63：自动同步新版随包二进制、保留 0.1.53 为 previousVersion 并拉起 0.1.63
    await writeFile(bundledBinary, v63Bytes)
    currentTime = 2_000
    const host63 = makeHost('0.1.63')
    await host63.init()
    const rec63 = host63.get(DYNAMIC_ISLAND_PLUGIN_ID)!
    expect(rec63.installedVersion).toBe('0.1.63')
    expect(rec63.previousVersion).toBe('0.1.53')
    expect(rec63.enabled).toBe(true)
    expect(rec63.installedPath).toContain(join('sh.kettu.dynamic-island', '0.1.63'))
    expect(syncedPaths.at(-1)).toEqual({
      installed: true,
      enabled: true,
      binaryPath: rec63.installedPath,
    })
    expect(await readFile(rec63.installedPath!)).toEqual(v63Bytes)

    // 3. 同一版本 0.1.63 且摘要未变时重启：幂等跳过（不重刷 registry.json）
    currentTime = 3_000
    const host63Again = makeHost('0.1.63')
    await host63Again.init()
    const regRaw = JSON.parse(await readFile(join(baseDir, 'registry.json'), 'utf8')) as {
      plugins: Record<string, { updatedAt: number; version: string }>
    }
    expect(regRaw.plugins[DYNAMIC_ISLAND_PLUGIN_ID]?.updatedAt).toBe(2_000)

    // 4. 同版本 0.1.63 但随包二进制内容/摘要变化（如开发重建）：自动刷新受管二进制
    await writeFile(bundledBinary, v63RebuiltBytes)
    currentTime = 4_000
    const host63Rebuilt = makeHost('0.1.63')
    await host63Rebuilt.init()
    const rec63Rebuilt = host63Rebuilt.get(DYNAMIC_ISLAND_PLUGIN_ID)!
    expect(rec63Rebuilt.installedVersion).toBe('0.1.63')
    expect(rec63Rebuilt.previousVersion).toBe('0.1.53')
    expect(await readFile(rec63Rebuilt.installedPath!)).toEqual(v63RebuiltBytes)

    // 5. 用户回滚到 0.1.53 -> 再次重启 0.1.63 不覆盖用户回滚；直到升级至 0.1.64 才同步新版
    const rolled = await host63Rebuilt.rollback(DYNAMIC_ISLAND_PLUGIN_ID)
    expect(rolled.installedVersion).toBe('0.1.53')
    expect(rolled.previousVersion).toBe('0.1.63')

    const host63AfterRollback = makeHost('0.1.63')
    await host63AfterRollback.init()
    expect(host63AfterRollback.get(DYNAMIC_ISLAND_PLUGIN_ID)?.installedVersion).toBe('0.1.53')

    await writeFile(bundledBinary, v64Bytes)
    currentTime = 5_000
    const host64 = makeHost('0.1.64')
    await host64.init()
    const rec64 = host64.get(DYNAMIC_ISLAND_PLUGIN_ID)!
    expect(rec64.installedVersion).toBe('0.1.64')
    expect(rec64.previousVersion).toBe('0.1.53')
    expect(await readFile(rec64.installedPath!)).toEqual(v64Bytes)

    // 6. 已安装但被用户关闭（enabled: false）时升级：同步新版二进制但保持禁用状态
    await host64.setEnabled(DYNAMIC_ISLAND_PLUGIN_ID, false)
    const v65Bytes = Buffer.from('#!/bin/sh\necho kettu-island-0.1.65\n', 'utf8')
    await writeFile(bundledBinary, v65Bytes)
    currentTime = 6_000
    const host65 = makeHost('0.1.65')
    await host65.init()
    const rec65 = host65.get(DYNAMIC_ISLAND_PLUGIN_ID)!
    expect(rec65.installedVersion).toBe('0.1.65')
    expect(rec65.enabled).toBe(false)
    expect(syncedPaths.at(-1)?.enabled).toBe(false)

    // 7. 用户卸载后升级至 0.1.66：严格尊重 uninstalledByUser，绝不重新安装
    await host65.uninstall(DYNAMIC_ISLAND_PLUGIN_ID)
    const v66Bytes = Buffer.from('#!/bin/sh\necho kettu-island-0.1.66\n', 'utf8')
    await writeFile(bundledBinary, v66Bytes)
    const host66 = makeHost('0.1.66')
    await host66.init()
    expect(host66.isInstalled(DYNAMIC_ISLAND_PLUGIN_ID)).toBe(false)
    expect(host66.getInstalledBinaryPath(DYNAMIC_ISLAND_PLUGIN_ID)).toBeNull()
  })

  it('随包同步校验失败时安全回退保留旧版受管二进制，不破坏现有安装', async () => {
    const baseDir = await makeTempDir()
    const bundledDir = await makeTempDir()
    const bundledBinary = join(bundledDir, 'kettu-island')
    const v53Bytes = Buffer.from('#!/bin/sh\necho old-0.1.53\n', 'utf8')
    await writeFile(bundledBinary, v53Bytes)
    if (process.platform !== 'win32') await chmod(bundledBinary, 0o755)

    const host53 = new ClientNativePluginHost({
      baseDir,
      appVersion: '0.1.53',
      platform: 'darwin',
      route: () => ({ downloadSource: 'github', cloudEnabled: true }),
      initialCatalog: [createDynamicIslandManifestEntry('0.1.53')],
      bundledSource: (id) => (id === DYNAMIC_ISLAND_PLUGIN_ID ? bundledBinary : null),
      legacyDynamicIslandEnabled: () => true,
    })
    await host53.init()
    expect(host53.get(DYNAMIC_ISLAND_PLUGIN_ID)?.installedVersion).toBe('0.1.53')

    // 模拟 0.1.63 随包二进制与已验签摘要不匹配 -> 同步拒绝并安全保留 0.1.53
    const badBytes = Buffer.from('#!/bin/sh\necho tampered\n', 'utf8')
    await writeFile(bundledBinary, badBytes)
    const host63 = new ClientNativePluginHost({
      baseDir,
      appVersion: '0.1.63',
      platform: 'darwin',
      route: () => ({ downloadSource: 'github', cloudEnabled: true }),
      initialCatalog: [createDynamicIslandManifestEntry('0.1.63')],
      bundledSource: (id) => (id === DYNAMIC_ISLAND_PLUGIN_ID ? bundledBinary : null),
    })
    const existingEntry = host63.get(DYNAMIC_ISLAND_PLUGIN_ID)!.manifest
    host63.registerEntry(
      { ...existingEntry, sha256: 'f'.repeat(64), sizeBytes: badBytes.byteLength },
      { signed: true },
    )
    await host63.init()

    const after = host63.get(DYNAMIC_ISLAND_PLUGIN_ID)!
    expect(after.installedVersion).toBe('0.1.53')
    expect(await readFile(after.installedPath!)).toEqual(v53Bytes)
  })

  it('独立频道检更新、原地热升级、失败自动回滚，且随包同步绝不降级已独立升级版本', async () => {
    const baseDir = await makeTempDir()
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const rawPubKey = Buffer.from(
      (publicKey.export({ format: 'jwk' }) as { x: string }).x,
      'base64url',
    ).toString('base64')

    const v100Bytes = Buffer.from('#!/bin/sh\necho island-1.0.0\n', 'utf8')
    const v110Bytes = Buffer.from('#!/bin/sh\necho island-1.1.0\n', 'utf8')
    const v120Bytes = Buffer.from('#!/bin/sh\necho island-1.2.0\n', 'utf8')

    const makeChannel = (version: string, bytes: Buffer) => {
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      const binSig = cryptoSign(
        null,
        updateFileMessage('kettu-island', bytes),
        privateKey,
      ).toString('base64')
      const entry = {
        ...createDynamicIslandManifestEntry(version),
        sizeBytes: bytes.byteLength,
        sha256,
        signature: binSig,
        releaseNotes: { en: `Release ${version}`, 'zh-CN': `发布 ${version}` },
      }
      const unsigned = {
        schemaVersion: 2 as const,
        pluginId: DYNAMIC_ISLAND_PLUGIN_ID,
        releasedAt: '2026-12-13T00:00:00Z',
        releases: [entry],
      }
      const sig = cryptoSign(null, channelManifestSigningBytes(unsigned), privateKey).toString(
        'base64url',
      )
      return { ...unsigned, signature: sig }
    }

    let currentChannel = makeChannel('1.0.0', v100Bytes)
    const binByVersion: Record<string, Buffer> = {
      '1.0.0': v100Bytes,
      '1.1.0': v110Bytes,
      '1.2.0': v120Bytes,
    }

    const fetcher = async (url: string): Promise<NativePluginFetchResponse> => {
      if (url.endsWith('/manifest.json')) {
        const text = JSON.stringify(currentChannel)
        return {
          ok: true,
          status: 200,
          headers: { get: () => String(Buffer.byteLength(text)) },
          arrayBuffer: async () => Uint8Array.from(Buffer.from(text)).buffer,
          text: async () => text,
          body: null,
        }
      }
      const match = /v(\d+\.\d+\.\d+)\/kettu-island-darwin-universal$/.exec(url)
      const bytes = match ? binByVersion[match[1]!] : undefined
      if (!bytes) {
        return {
          ok: false,
          status: 404,
          headers: { get: () => null },
          arrayBuffer: async () => new ArrayBuffer(0),
          text: async () => '',
          body: null,
        }
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => String(bytes.byteLength) },
        arrayBuffer: async () => Uint8Array.from(bytes).buffer,
        text: async () => bytes.toString('utf8'),
        body: null,
      }
    }

    let failRestart = false
    const restartedVersions: string[] = []
    const host = new ClientNativePluginHost({
      baseDir,
      appVersion: '0.1.64',
      platform: 'darwin',
      route: () => ({ downloadSource: 'github', cloudEnabled: true }),
      keys: [rawPubKey],
      fetcher,
    })
    host.registerDriver({
      id: DYNAMIC_ISLAND_PLUGIN_ID,
      getRunState: () => ({ state: 'running' }),
      sync: () => {},
      restart: ({ binaryPath }) => {
        if (failRestart) throw new Error('simulated crash on launch')
        if (binaryPath) restartedVersions.push(binaryPath)
      },
      stop: () => {},
    })

    await host.init()
    const installed = await host.install(DYNAMIC_ISLAND_PLUGIN_ID)
    expect(installed.installedVersion).toBe('1.0.0')
    expect(installed.updateAvailable).toBe(false)

    // 远端发布独立版本 1.1.0（Kettu 主版本仍停留在 0.1.64）
    currentChannel = makeChannel('1.1.0', v110Bytes)
    await host.checkForUpdates(DYNAMIC_ISLAND_PLUGIN_ID)
    const beforeUpdate = host.get(DYNAMIC_ISLAND_PLUGIN_ID)!
    expect(beforeUpdate.installedVersion).toBe('1.0.0')
    expect(beforeUpdate.latestVersion).toBe('1.1.0')
    expect(beforeUpdate.updateAvailable).toBe(true)

    // 原地热升级到 1.1.0，并保留 1.0.0 作为 previousVersion
    const updated = await host.update(DYNAMIC_ISLAND_PLUGIN_ID)
    expect(updated.installedVersion).toBe('1.1.0')
    expect(updated.previousVersion).toBe('1.0.0')
    expect(updated.updateAvailable).toBe(false)
    expect(restartedVersions.at(-1)).toContain(join('sh.kettu.dynamic-island', '1.1.0'))

    // 升级 1.2.0 时若启动失败，必须自动回滚回 1.1.0
    currentChannel = makeChannel('1.2.0', v120Bytes)
    await host.checkForUpdates(DYNAMIC_ISLAND_PLUGIN_ID)
    failRestart = true
    await expect(host.update(DYNAMIC_ISLAND_PLUGIN_ID)).rejects.toThrow('simulated crash')
    failRestart = false
    const afterFailedUpdate = host.get(DYNAMIC_ISLAND_PLUGIN_ID)!
    expect(afterFailedUpdate.installedVersion).toBe('1.1.0')
    expect(afterFailedUpdate.installState).toBe('installed')
    expect(afterFailedUpdate.installError).toBeNull()
    expect(afterFailedUpdate.updateError).toContain('simulated crash')

    // 重启 Kettu 时即使本地存在更老的随包二进制（1.0.0），绝不降级覆盖已独立升级的 1.1.0
    const bundledOld = join(await makeTempDir(), 'kettu-island')
    await writeFile(bundledOld, v100Bytes)
    const reopened = new ClientNativePluginHost({
      baseDir,
      appVersion: '0.1.64',
      platform: 'darwin',
      route: () => ({ downloadSource: 'github', cloudEnabled: true }),
      bundledSource: (id) => (id === DYNAMIC_ISLAND_PLUGIN_ID ? bundledOld : null),
    })
    await reopened.init()
    expect(reopened.get(DYNAMIC_ISLAND_PLUGIN_ID)?.installedVersion).toBe('1.1.0')
  })

  it('accepts signed sh.kettu.remote-desktop channel manifest with IPC protocolVersion 4 and fires late onExit listeners immediately', async () => {
    const baseDir = await makeTempDir()
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const rawPubKey = Buffer.from(
      (publicKey.export({ format: 'jwk' }) as { x: string }).x,
      'base64url',
    ).toString('base64')

    const rdEntry = createRemoteDesktopManifestEntry('1.0.0', 'darwin', 'arm64')
    expect(rdEntry.minProtocolVersion).toBe(4)
    expect(rdEntry.maxProtocolVersion).toBe(4)

    const bytes = Buffer.from('#!/bin/sh\nexit 0\n', 'utf8')
    const binSig = cryptoSign(
      null,
      updateFileMessage('kettu-remote-desktop', bytes),
      privateKey,
    ).toString('base64')
    const unsigned = {
      schemaVersion: 2 as const,
      pluginId: REMOTE_DESKTOP_PLUGIN_ID,
      releasedAt: '2026-12-14T00:00:00Z',
      releases: [
        {
          ...rdEntry,
          version: '1.1.0',
          sizeBytes: bytes.byteLength,
          sha256: createHash('sha256').update(bytes).digest('hex'),
          signature: binSig,
        },
      ],
    }
    const channelManifest = {
      ...unsigned,
      signature: cryptoSign(null, channelManifestSigningBytes(unsigned), privateKey).toString(
        'base64url',
      ),
    }

    const host = new ClientNativePluginHost({
      baseDir,
      appVersion: '0.1.64',
      platform: 'darwin',
      arch: 'arm64',
      route: () => ({ downloadSource: 'github', cloudEnabled: true }),
      keys: [rawPubKey],
      fetcher: async (url) => {
        if (url.endsWith('/manifest.json')) {
          const text = JSON.stringify(channelManifest)
          return {
            ok: true,
            status: 200,
            headers: { get: () => String(Buffer.byteLength(text)) },
            arrayBuffer: async () => Uint8Array.from(Buffer.from(text)).buffer,
            text: async () => text,
            body: null,
          }
        }
        return makeBinaryResponse(bytes)
      },
    })

    await host.init()
    await host.checkForUpdates(REMOTE_DESKTOP_PLUGIN_ID)
    const record = host.get(REMOTE_DESKTOP_PLUGIN_ID)!
    expect(record.latestVersion).toBe('1.1.0')
    expect(record.manifest.minProtocolVersion).toBe(4)
    expect(record.manifest.maxProtocolVersion).toBe(4)

    // Verify spawnManagedNativeProcess invokes late onExit listeners immediately after exit.
    if (process.platform !== 'win32') {
      const proc = spawnManagedNativeProcess(
        '/bin/sh',
        sanitizedNativeEnv({ platform: 'darwin' }),
        ['-c', 'exit 0'],
      )
      const firstExit = await new Promise<{ code: number | null; signal: string | null }>(
        (resolve) => {
          proc.onExit((code, signal) => resolve({ code, signal }))
        },
      )
      expect(firstExit).toEqual({ code: 0, signal: null })

      const lateExit = await new Promise<{ code: number | null; signal: string | null }>(
        (resolve) => {
          proc.onExit((code, signal) => resolve({ code, signal }))
        },
      )
      expect(lateExit).toEqual({ code: 0, signal: null })
    }
  })

  it('defers native plugin updates during active sessions and auto-updates once sessions disconnect', async () => {
    const baseDir = await makeTempDir()
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const rawPubKey = Buffer.from(
      (publicKey.export({ format: 'jwk' }) as { x: string }).x,
      'base64url',
    ).toString('base64')

    const v1Bytes = Buffer.from('#!/bin/sh\necho v1\n', 'utf8')
    const v2Bytes = Buffer.from('#!/bin/sh\necho v2\n', 'utf8')
    const bundledV1 = join(baseDir, 'bundled-rd-v1')
    await writeFile(bundledV1, v1Bytes, { mode: 0o755 })

    const rdEntry = createRemoteDesktopManifestEntry('1.0.0', 'darwin', 'arm64')
    const binSig = cryptoSign(
      null,
      updateFileMessage('kettu-remote-desktop', v2Bytes),
      privateKey,
    ).toString('base64')
    const unsigned = {
      schemaVersion: 2 as const,
      pluginId: REMOTE_DESKTOP_PLUGIN_ID,
      releasedAt: '2026-12-15T00:00:00Z',
      releases: [
        {
          ...rdEntry,
          version: '1.1.0',
          sizeBytes: v2Bytes.byteLength,
          sha256: createHash('sha256').update(v2Bytes).digest('hex'),
          signature: binSig,
        },
      ],
    }
    const channelManifest = {
      ...unsigned,
      signature: cryptoSign(null, channelManifestSigningBytes(unsigned), privateKey).toString(
        'base64url',
      ),
    }

    let nowMs = 1_700_000_000_000
    let activeSessions = 1
    const sessionListeners = new Set<(count: number) => void>()

    let serveV2Manifest = false
    const host = new ClientNativePluginHost({
      baseDir,
      appVersion: '0.1.76',
      platform: 'darwin',
      arch: 'arm64',
      route: () => ({ downloadSource: 'github', cloudEnabled: true }),
      keys: [rawPubKey],
      bundledSource: (id) => (id === REMOTE_DESKTOP_PLUGIN_ID ? bundledV1 : null),
      now: () => nowMs,
      fetcher: async (url) => {
        if (url.endsWith('/manifest.json')) {
          if (!serveV2Manifest) {
            return {
              ok: false,
              status: 404,
              headers: { get: () => null },
              arrayBuffer: async () => new ArrayBuffer(0),
              text: async () => '',
              body: null,
            }
          }
          const text = JSON.stringify(channelManifest)
          return {
            ok: true,
            status: 200,
            headers: { get: () => String(Buffer.byteLength(text)) },
            arrayBuffer: async () => Uint8Array.from(Buffer.from(text)).buffer,
            text: async () => text,
            body: null,
          }
        }
        return makeBinaryResponse(v2Bytes)
      },
    })

    host.registerDriver({
      id: REMOTE_DESKTOP_PLUGIN_ID,
      getRunState: () => ({ state: 'running' }),
      sync: () => {},
      restart: () => {},
      stop: () => {},
      getActiveSession: () => ({
        count: activeSessions,
        label: activeSessions > 0 ? 'iPad Pro' : null,
      }),
      onActiveSessionsChanged: (listener) => {
        sessionListeners.add(listener)
        return () => sessionListeners.delete(listener)
      },
    })

    await host.init()
    await host.install(REMOTE_DESKTOP_PLUGIN_ID)
    expect(host.get(REMOTE_DESKTOP_PLUGIN_ID)?.installedVersion).toBe('1.0.0')

    serveV2Manifest = true
    nowMs += 5_000
    await host.checkForUpdates(REMOTE_DESKTOP_PLUGIN_ID)
    const found = host.get(REMOTE_DESKTOP_PLUGIN_ID)!
    expect(found.updateAvailable).toBe(true)
    expect(found.latestVersion).toBe('1.1.0')
    expect(found.lastCheckedAt).toBe(nowMs)
    expect(found.activeSessionCount).toBe(1)
    expect(found.activeSessionLabel).toBe('iPad Pro')

    const deferred = host.deferUpdate(REMOTE_DESKTOP_PLUGIN_ID, true)
    expect(deferred.updateDeferred).toBe(true)
    expect(deferred.installedVersion).toBe('1.0.0')

    const cancelled = host.deferUpdate(REMOTE_DESKTOP_PLUGIN_ID, false)
    expect(cancelled.updateDeferred).toBe(false)

    host.deferUpdate(REMOTE_DESKTOP_PLUGIN_ID, true)
    activeSessions = 0
    for (const cb of sessionListeners) cb(0)

    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 10_000
      const poll = () => {
        const cur = host.get(REMOTE_DESKTOP_PLUGIN_ID)
        if (cur?.installedVersion === '1.1.0' && !cur.updateDeferred) {
          resolve()
          return
        }
        if (Date.now() > deadline) {
          reject(new Error(`Timed out waiting for deferred update; got ${cur?.installedVersion}`))
          return
        }
        setTimeout(poll, 20)
      }
      poll()
    })

    const finished = host.get(REMOTE_DESKTOP_PLUGIN_ID)!
    expect(finished.installedVersion).toBe('1.1.0')
    expect(finished.previousVersion).toBe('1.0.0')
    expect(finished.updateAvailable).toBe(false)
    expect(finished.updateDeferred).toBe(false)
    await host.dispose()
  })
})

function deferred<T = void>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

class ControlledExitProcess extends FakeManagedProcess {
  quitReceived = false

  override write(line: string): void {
    this.written.push(line)
    if (line.includes('"type":"quit"')) {
      this.quitReceived = true
    }
  }

  finishGracefulExit(code = 0): void {
    this.crash(code)
  }
}

describe('NativeProcessGuard lifecycle races and update rollback', () => {
  it('deduplicates overlapping start() calls for the same binary without leaking processes or cleanup', async () => {
    const prepGate = deferred<void>()
    let prepCalls = 0
    let spawnCalls = 0
    let cleanupCalls = 0
    const procs: FakeManagedProcess[] = []

    const guard = new NativeProcessGuard({
      id: 'com.test.overlap-start',
      platform: 'darwin',
      prepareLaunch: async () => {
        prepCalls += 1
        await prepGate.promise
        return {
          cleanup: () => {
            cleanupCalls += 1
          },
        }
      },
      spawnProcess: () => {
        spawnCalls += 1
        const proc = new FakeManagedProcess()
        procs.push(proc)
        return proc
      },
    })

    const p1 = guard.start('/fake/v1')
    const p2 = guard.start('/fake/v1')
    expect(prepCalls).toBe(1)

    prepGate.resolve()
    await Promise.all([p1, p2])

    expect(prepCalls).toBe(1)
    expect(spawnCalls).toBe(1)
    expect(procs).toHaveLength(1)
    expect(guard.getState()).toEqual({ state: 'running' })
    expect(cleanupCalls).toBe(0)

    await guard.stop()
    expect(cleanupCalls).toBe(1)
  })

  it('supersedes an in-flight start() when start() is called with a different binaryPath', async () => {
    const firstSpawnGate = deferred<FakeManagedProcess>()
    const spawnedPaths: string[] = []
    let cleanup1Calls = 0
    let cleanup2Calls = 0
    let prepIndex = 0
    let secondProc: FakeManagedProcess | null = null

    const guard = new NativeProcessGuard({
      id: 'com.test.supersede-path',
      platform: 'darwin',
      prepareLaunch: () => {
        const idx = ++prepIndex
        return {
          cleanup: () => {
            if (idx === 1) cleanup1Calls += 1
            else cleanup2Calls += 1
          },
        }
      },
      spawnProcess: (binaryPath) => {
        spawnedPaths.push(binaryPath)
        if (binaryPath === '/fake/v1') return firstSpawnGate.promise
        secondProc = new FakeManagedProcess()
        return secondProc
      },
    })

    const p1 = guard.start('/fake/v1')
    await Promise.resolve()
    await guard.start('/fake/v2')

    expect(guard.getState()).toEqual({ state: 'running' })
    expect(secondProc).not.toBeNull()

    const staleProc = new FakeManagedProcess()
    firstSpawnGate.resolve(staleProc)
    await p1

    expect(spawnedPaths).toEqual(['/fake/v1', '/fake/v2'])
    expect(staleProc.killed).toBe(true)
    expect(cleanup1Calls).toBe(1)
    expect(secondProc!.killed).toBe(false)
    expect(cleanup2Calls).toBe(0)
    expect(guard.send({ type: 'ping' })).toBe(true)
    expect(secondProc!.written).toHaveLength(1)
    expect(staleProc.written).toHaveLength(0)

    await guard.stop()
    expect(cleanup2Calls).toBe(1)
  })

  it('guards against ABA start()->stop()->start() races and ignores stale launch failures', async () => {
    vi.useFakeTimers()
    const staleSpawnGate = deferred<FakeManagedProcess>()
    let cleanup1Calls = 0
    let cleanup2Calls = 0
    let prepCalls = 0
    let secondProc: FakeManagedProcess | null = null

    const guard = new NativeProcessGuard({
      id: 'com.test.aba-resolve',
      platform: 'darwin',
      prepareLaunch: () => {
        const idx = ++prepCalls
        return {
          cleanup: () => {
            if (idx === 1) cleanup1Calls += 1
            else cleanup2Calls += 1
          },
        }
      },
      spawnProcess: () => {
        if (prepCalls === 1) return staleSpawnGate.promise
        secondProc = new FakeManagedProcess()
        return secondProc
      },
    })

    const p1 = guard.start('/fake/v1')
    await Promise.resolve()
    await guard.stop()
    await guard.start('/fake/v1')

    expect(guard.getState()).toEqual({ state: 'running' })
    const staleProc = new FakeManagedProcess()
    staleSpawnGate.resolve(staleProc)
    await p1

    expect(staleProc.killed).toBe(true)
    expect(cleanup1Calls).toBe(1)
    expect(secondProc!.killed).toBe(false)
    expect(cleanup2Calls).toBe(0)
    expect(guard.getState()).toEqual({ state: 'running' })
    expect(guard.send({ type: 'ping' })).toBe(true)
    expect(secondProc!.written).toHaveLength(1)

    await guard.stop()
    expect(cleanup2Calls).toBe(1)

    // Verify a stale launch rejection after stop() cleans up without recording a crash or retry timer.
    const staleRejectGate = deferred<FakeManagedProcess>()
    let staleCleanupCalls = 0
    let staleSpawnCalls = 0
    let autoDisabled = false
    const guard2 = new NativeProcessGuard({
      id: 'com.test.aba-reject',
      platform: 'darwin',
      restartDelayMs: 50,
      prepareLaunch: () => ({
        cleanup: () => {
          staleCleanupCalls += 1
        },
      }),
      spawnProcess: () => {
        staleSpawnCalls += 1
        return staleRejectGate.promise
      },
      onAutoDisabled: () => {
        autoDisabled = true
      },
    })

    const pReject = guard2.start('/fake/v1')
    await Promise.resolve()
    await guard2.stop()
    staleRejectGate.reject(new Error('late spawn error'))
    await pReject

    await vi.advanceTimersByTimeAsync(500)
    expect(staleCleanupCalls).toBe(1)
    expect(staleSpawnCalls).toBe(1)
    expect(autoDisabled).toBe(false)
    expect(guard2.getState()).toEqual({ state: 'off' })
  })

  it('waits for an in-flight stop() and its cleanup across concurrent stop() calls', async () => {
    const proc = new ControlledExitProcess()
    const cleanupGate = deferred<void>()
    let cleanupFinished = false

    const guard = new NativeProcessGuard({
      id: 'com.test.concurrent-stop',
      platform: 'darwin',
      quitWaitMs: 5_000,
      prepareLaunch: () => ({
        cleanup: async () => {
          await cleanupGate.promise
          cleanupFinished = true
        },
      }),
      spawnProcess: () => proc,
    })

    await guard.start('/fake/v1')

    let stop1Done = false
    let stop2Done = false
    const s1 = guard.stop().then(() => {
      stop1Done = true
    })
    const s2 = guard.stop().then(() => {
      stop2Done = true
    })

    await Promise.resolve()
    expect(proc.quitReceived).toBe(true)
    expect(stop1Done).toBe(false)
    expect(stop2Done).toBe(false)

    proc.finishGracefulExit(0)
    await Promise.resolve()
    expect(stop1Done).toBe(false)
    expect(stop2Done).toBe(false)

    cleanupGate.resolve()
    await Promise.all([s1, s2])
    expect(cleanupFinished).toBe(true)
    expect(stop1Done).toBe(true)
    expect(stop2Done).toBe(true)
  })

  it('deduplicates start() overlapping with a scheduled crash restartTimer launch', async () => {
    vi.useFakeTimers()
    const retryPrepGate = deferred<void>()
    let prepCalls = 0
    const procs: FakeManagedProcess[] = []

    const guard = new NativeProcessGuard({
      id: 'com.test.timer-overlap',
      platform: 'darwin',
      restartDelayMs: 100,
      prepareLaunch: async () => {
        prepCalls += 1
        if (prepCalls === 2) {
          await retryPrepGate.promise
        }
        return {}
      },
      spawnProcess: () => {
        const proc = new FakeManagedProcess()
        procs.push(proc)
        return proc
      },
    })

    await guard.start('/fake/v1')
    expect(procs).toHaveLength(1)

    procs[0]!.crash(1)
    await vi.advanceTimersByTimeAsync(100)
    expect(prepCalls).toBe(2)

    const overlapStart = guard.start('/fake/v1')
    expect(prepCalls).toBe(2)

    retryPrepGate.resolve()
    await overlapStart

    expect(procs).toHaveLength(2)
    expect(guard.getState()).toEqual({ state: 'running' })
    await guard.stop()
  })

  it('rethrows prepareLaunch errors from restart()', async () => {
    const guard = new NativeProcessGuard({
      id: 'com.test.restart-prep-error',
      platform: 'darwin',
      prepareLaunch: async () => {
        throw new Error('socket bind failed')
      },
      spawnProcess: () => new FakeManagedProcess(),
    })

    await expect(guard.restart('/fake/v1')).rejects.toThrow('socket bind failed')
    await guard.stop()
  })

  it('rolls back a guard-managed plugin automatically when runUpdate() fails to start the new version', async () => {
    const baseDir = await makeTempDir()
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const rawPubKey = Buffer.from(
      (publicKey.export({ format: 'jwk' }) as { x: string }).x,
      'base64url',
    ).toString('base64')

    const pluginId = 'com.community.guard-rollback'
    const v100Bytes = Buffer.from('#!/bin/sh\necho guard-1.0.0\n', 'utf8')
    const v110Bytes = Buffer.from('#!/bin/sh\necho guard-1.1.0\n', 'utf8')

    const makeChannelEntry = (version: string, bytes: Buffer): NativePluginManifestEntry => {
      const binSig = cryptoSign(
        null,
        updateFileMessage('guard-plugin', bytes),
        privateKey,
      ).toString('base64')
      return {
        id: pluginId,
        name: 'Guard Rollback Plugin',
        version,
        publisher: '@community',
        official: false,
        runtimeTier: 3,
        category: 'desktop',
        platforms: ['darwin'],
        arches: ['arm64', 'x64'],
        binaryName: 'guard-plugin',
        sizeBytes: bytes.byteLength,
        sha256: sha256Hex(bytes),
        signature: binSig,
        urls: {
          github: `https://github.com/KettuAI/plugins/releases/download/v${version}/guard-plugin`,
        },
        minProtocolVersion: 1,
        maxProtocolVersion: 1,
      }
    }

    const makeChannel = (version: string, bytes: Buffer) => {
      const unsigned = {
        schemaVersion: 2 as const,
        pluginId,
        releasedAt: '2026-12-18T00:00:00Z',
        releases: [makeChannelEntry(version, bytes)],
      }
      const sig = cryptoSign(null, channelManifestSigningBytes(unsigned), privateKey).toString(
        'base64url',
      )
      return { ...unsigned, signature: sig }
    }

    let currentChannel = makeChannel('1.0.0', v100Bytes)
    const binByVersion: Record<string, Buffer> = {
      '1.0.0': v100Bytes,
      '1.1.0': v110Bytes,
    }
    const spawnedPaths: string[] = []

    const host = new ClientNativePluginHost({
      baseDir,
      appVersion: '0.1.82',
      platform: 'darwin',
      arch: 'arm64',
      route: () => ({ downloadSource: 'github', cloudEnabled: true }),
      keys: [rawPubKey],
      initialCatalog: [makeChannelEntry('1.0.0', v100Bytes)],
      channelPluginIds: [pluginId],
      hostProtocolVersion: () => 1,
      guardRestartDelayMs: 1_000,
      fetcher: async (url) => {
        if (url.endsWith('/manifest.json')) {
          const text = JSON.stringify(currentChannel)
          return {
            ok: true,
            status: 200,
            headers: { get: () => String(Buffer.byteLength(text)) },
            arrayBuffer: async () => Uint8Array.from(Buffer.from(text)).buffer,
            text: async () => text,
            body: null,
          }
        }
        const match = /\/v(\d+\.\d+\.\d+)\/guard-plugin$/.exec(url)
        const bytes = match ? binByVersion[match[1]!] : undefined
        if (!bytes) {
          return {
            ok: false,
            status: 404,
            headers: { get: () => null },
            arrayBuffer: async () => new ArrayBuffer(0),
            text: async () => '',
            body: null,
          }
        }
        return makeBinaryResponse(bytes)
      },
      spawnProcess: (binaryPath) => {
        spawnedPaths.push(binaryPath)
        if (binaryPath.includes(`${join(pluginId, '1.1.0')}`)) {
          throw new Error('v1.1.0 spawn failure')
        }
        return new FakeManagedProcess()
      },
    })

    await host.init()
    const installed = await host.install(pluginId)
    expect(installed.installedVersion).toBe('1.0.0')
    expect(installed.runState).toEqual({ state: 'running' })

    currentChannel = makeChannel('1.1.0', v110Bytes)
    await host.checkForUpdates(pluginId)
    expect(host.get(pluginId)?.updateAvailable).toBe(true)

    await expect(host.update(pluginId)).rejects.toThrow('v1.1.0 spawn failure')

    const afterRollback = host.get(pluginId)!
    expect(afterRollback.installState).toBe('installed')
    expect(afterRollback.installError).toBeNull()
    expect(afterRollback.updateError).toContain('v1.1.0 spawn failure')
    expect(afterRollback.installProgress).toBeNull()
    expect(afterRollback.installedVersion).toBe('1.0.0')
    expect(afterRollback.previousVersion).toBe('1.1.0')
    expect(afterRollback.runState).toEqual({ state: 'running' })
    expect(spawnedPaths.map((p) => (p.includes('1.1.0') ? '1.1.0' : '1.0.0'))).toEqual([
      '1.0.0',
      '1.1.0',
      '1.0.0',
    ])

    const persisted = JSON.parse(await readFile(join(baseDir, 'registry.json'), 'utf8')) as {
      plugins: Record<string, { version: string; previousVersion: string }>
    }
    expect(persisted.plugins[pluginId]?.version).toBe('1.0.0')
    expect(persisted.plugins[pluginId]?.previousVersion).toBe('1.1.0')

    await host.dispose()
  })
})

describe('uninstall 取消与隔离在途 install/update (#7590)', () => {
  it('卸载期间存在在途 install（忽略 signal 的慢下载与流式下载）时立即取消、不落盘且不自启动', async () => {
    const baseDir = await makeTempDir()
    const bytes = Buffer.from('#!/bin/sh\necho plugin-v1\n', 'utf8')
    const pluginId = 'com.community.slow-install'
    const entry: NativePluginManifestEntry = {
      id: pluginId,
      name: 'Slow Install Plugin',
      version: '1.0.0',
      publisher: '@community',
      official: false,
      runtimeTier: 3,
      category: 'desktop',
      platforms: ['darwin'],
      binaryName: 'slow-plugin',
      sizeBytes: bytes.byteLength,
      sha256: sha256Hex(bytes),
      urls: {
        github: 'https://github.com/example/slow/releases/download/v1.0.0/slow-plugin',
      },
      minProtocolVersion: 1,
      maxProtocolVersion: 1,
    }

    const fetchStarted = deferred<void>()
    const fetchGate = deferred<NativePluginFetchResponse>()
    let observedSignal: AbortSignal | undefined
    let spawnCount = 0

    const host = new ClientNativePluginHost({
      baseDir,
      appVersion: '0.1.85',
      platform: 'darwin',
      route: () => ({ downloadSource: 'github', cloudEnabled: true }),
      initialCatalog: [entry],
      fetcher: async (_url, init) => {
        observedSignal = init?.signal
        fetchStarted.resolve()
        // Intentionally ignore init.signal to verify generation/signal isolation even with slow fetchers.
        return fetchGate.promise
      },
      spawnProcess: () => {
        spawnCount += 1
        return new FakeManagedProcess()
      },
    })

    await host.init()
    const installTask = host.install(pluginId)
    const installRejected = expect(installTask).rejects.toMatchObject({ name: 'AbortError' })
    await fetchStarted.promise
    expect(observedSignal).toBeDefined()
    expect(observedSignal!.aborted).toBe(false)

    const uninstalled = await host.uninstall(pluginId)
    expect(observedSignal!.aborted).toBe(true)
    expect(uninstalled.installState).toBe('not-installed')
    expect(uninstalled.installError).toBeNull()
    expect(uninstalled.installProgress).toBeNull()
    expect(uninstalled.enabled).toBe(false)
    expect(uninstalled.installedPath).toBeNull()

    await installRejected

    // Late fetch completion after uninstall must never resurrect files, registry state, or spawn process.
    fetchGate.resolve(makeBinaryResponse(bytes))
    await new Promise((resolve) => setTimeout(resolve, 20))

    const after = host.get(pluginId)!
    expect(after.installState).toBe('not-installed')
    expect(after.installError).toBeNull()
    expect(after.installProgress).toBeNull()
    expect(after.enabled).toBe(false)
    expect(after.installedPath).toBeNull()
    expect(after.runState).toEqual({ state: 'off' })
    expect(existsSync(pluginRootDir(baseDir, pluginId))).toBe(false)
    expect(await readdir(join(baseDir, '.tmp')).catch(() => [])).toEqual([])
    expect(spawnCount).toBe(0)

    const persisted = JSON.parse(await readFile(join(baseDir, 'registry.json'), 'utf8')) as {
      plugins: Record<string, { installed: boolean; enabled: boolean; uninstalledByUser?: boolean }>
    }
    expect(persisted.plugins[pluginId]).toMatchObject({
      installed: false,
      enabled: false,
      uninstalledByUser: true,
    })

    // Also verify mid-stream chunked download abort cleans up reader & .tmp without resurrection.
    const firstChunkDelivered = deferred<void>()
    let readerCancelled = false
    const streamHostBaseDir = await makeTempDir()
    const streamHost = new ClientNativePluginHost({
      baseDir: streamHostBaseDir,
      appVersion: '0.1.85',
      platform: 'darwin',
      route: () => ({ downloadSource: 'github', cloudEnabled: true }),
      initialCatalog: [entry],
      fetcher: async () => {
        let pulls = 0
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => new ArrayBuffer(0),
          text: async () => '',
          body: new ReadableStream<Uint8Array>({
            pull(controller) {
              pulls += 1
              if (pulls === 1) {
                controller.enqueue(bytes.subarray(0, 6))
                return
              }
              firstChunkDelivered.resolve()
              return new Promise<void>(() => {})
            },
            cancel() {
              readerCancelled = true
            },
          }),
        }
      },
      spawnProcess: () => {
        spawnCount += 1
        return new FakeManagedProcess()
      },
    })

    await streamHost.init()
    const streamInstallTask = streamHost.install(pluginId)
    const streamInstallRejected = expect(streamInstallTask).rejects.toMatchObject({
      name: 'AbortError',
    })
    await firstChunkDelivered.promise
    await streamHost.uninstall(pluginId)
    await streamInstallRejected

    expect(readerCancelled).toBe(true)
    expect(streamHost.get(pluginId)?.installState).toBe('not-installed')
    expect(streamHost.get(pluginId)?.installError).toBeNull()
    expect(existsSync(pluginRootDir(streamHostBaseDir, pluginId))).toBe(false)
    expect(await readdir(join(streamHostBaseDir, '.tmp')).catch(() => [])).toEqual([])
    expect(spawnCount).toBe(0)

    await host.dispose()
    await streamHost.dispose()
  })

  it('在途 install 拉取远端清单期间卸载时，不降级安装本地随包也不置为 error', async () => {
    const baseDir = await makeTempDir()
    const bundledDir = await makeTempDir()
    const bundledBin = join(bundledDir, 'kettu-island')
    await writeFile(bundledBin, Buffer.from('#!/bin/sh\necho bundled\n', 'utf8'), { mode: 0o755 })

    const manifestStarted = deferred<void>()
    const manifestGate = deferred<NativePluginFetchResponse>()
    const syncCalls: Array<{ installed: boolean; enabled: boolean; binaryPath: string | null }> = []

    const host = new ClientNativePluginHost({
      baseDir,
      appVersion: '0.1.85',
      platform: 'darwin',
      route: () => ({ downloadSource: 'github', cloudEnabled: true }),
      bundledSource: (id) => (id === DYNAMIC_ISLAND_PLUGIN_ID ? bundledBin : null),
      fetcher: async () => {
        manifestStarted.resolve()
        return manifestGate.promise
      },
    })
    host.registerDriver({
      id: DYNAMIC_ISLAND_PLUGIN_ID,
      getRunState: () => ({ state: 'off' }),
      sync: (ctx) => {
        syncCalls.push(ctx)
      },
      restart: () => {},
      stop: () => {},
    })

    await host.init()
    const installTask = host.install(DYNAMIC_ISLAND_PLUGIN_ID)
    const installRejected = expect(installTask).rejects.toMatchObject({ name: 'AbortError' })
    await manifestStarted.promise

    await host.uninstall(DYNAMIC_ISLAND_PLUGIN_ID)
    await installRejected

    manifestGate.reject(new Error('late network error'))
    await new Promise((resolve) => setTimeout(resolve, 20))

    const rec = host.get(DYNAMIC_ISLAND_PLUGIN_ID)!
    expect(rec.installState).toBe('not-installed')
    expect(rec.installError).toBeNull()
    expect(rec.installedPath).toBeNull()
    expect(existsSync(pluginRootDir(baseDir, DYNAMIC_ISLAND_PLUGIN_ID))).toBe(false)
    expect(syncCalls.some((call) => call.installed)).toBe(false)

    await host.dispose()
  })

  it('卸载期间存在在途热更新 update（下载中、driver.stop 边界、driver.restart 边界）时彻底中止且不复活', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const rawPubKey = Buffer.from(
      (publicKey.export({ format: 'jwk' }) as { x: string }).x,
      'base64url',
    ).toString('base64')

    const v1Bytes = Buffer.from('#!/bin/sh\necho rd-1.0.0\n', 'utf8')
    const v2Bytes = Buffer.from('#!/bin/sh\necho rd-1.1.0\n', 'utf8')

    const makeChannel = (version: string, bytes: Buffer) => {
      const baseEntry = createRemoteDesktopManifestEntry(version, 'darwin', 'arm64')
      const binSig = cryptoSign(
        null,
        updateFileMessage(baseEntry.binaryName, bytes),
        privateKey,
      ).toString('base64')
      const unsigned = {
        schemaVersion: 2 as const,
        pluginId: REMOTE_DESKTOP_PLUGIN_ID,
        releasedAt: '2026-12-19T00:00:00Z',
        releases: [
          {
            ...baseEntry,
            sizeBytes: bytes.byteLength,
            sha256: sha256Hex(bytes),
            signature: binSig,
          },
        ],
      }
      return {
        ...unsigned,
        signature: cryptoSign(null, channelManifestSigningBytes(unsigned), privateKey).toString(
          'base64url',
        ),
      }
    }

    const v1Channel = makeChannel('1.0.0', v1Bytes)
    const v2Channel = makeChannel('1.1.0', v2Bytes)

    // Subcase A: uninstall while update() is downloading v1.1.0.
    {
      const baseDir = await makeTempDir()
      let currentChannel = v1Channel
      const v2FetchStarted = deferred<void>()
      const v2FetchGate = deferred<NativePluginFetchResponse>()
      let v2Signal: AbortSignal | undefined
      const restartedPaths: string[] = []

      const host = new ClientNativePluginHost({
        baseDir,
        appVersion: '0.1.85',
        platform: 'darwin',
        arch: 'arm64',
        route: () => ({ downloadSource: 'github', cloudEnabled: true }),
        keys: [rawPubKey],
        fetcher: async (url, init) => {
          if (url.endsWith('/manifest.json')) {
            const text = JSON.stringify(currentChannel)
            return {
              ok: true,
              status: 200,
              arrayBuffer: async () => Uint8Array.from(Buffer.from(text)).buffer,
              text: async () => text,
              body: null,
            }
          }
          if (url.includes('remote-desktop-v1.1.0')) {
            v2Signal = init?.signal
            v2FetchStarted.resolve()
            return v2FetchGate.promise
          }
          return makeBinaryResponse(v1Bytes)
        },
      })
      host.registerDriver({
        id: REMOTE_DESKTOP_PLUGIN_ID,
        getRunState: () => ({ state: 'running' }),
        sync: () => {},
        restart: ({ binaryPath }) => {
          if (binaryPath) restartedPaths.push(binaryPath)
        },
        stop: () => {},
      })

      await host.init()
      await host.install(REMOTE_DESKTOP_PLUGIN_ID)
      currentChannel = v2Channel
      await host.checkForUpdates(REMOTE_DESKTOP_PLUGIN_ID)

      const updateTask = host.update(REMOTE_DESKTOP_PLUGIN_ID)
      const updateRejected = expect(updateTask).rejects.toMatchObject({ name: 'AbortError' })
      await v2FetchStarted.promise
      await host.uninstall(REMOTE_DESKTOP_PLUGIN_ID)

      expect(v2Signal?.aborted).toBe(true)
      await updateRejected

      v2FetchGate.resolve(makeBinaryResponse(v2Bytes))
      await new Promise((resolve) => setTimeout(resolve, 20))

      expect(host.get(REMOTE_DESKTOP_PLUGIN_ID)?.installState).toBe('not-installed')
      expect(host.get(REMOTE_DESKTOP_PLUGIN_ID)?.installError).toBeNull()
      expect(host.get(REMOTE_DESKTOP_PLUGIN_ID)?.updateError).toBeNull()
      expect(host.get(REMOTE_DESKTOP_PLUGIN_ID)?.installedVersion).toBeNull()
      expect(existsSync(pluginRootDir(baseDir, REMOTE_DESKTOP_PLUGIN_ID))).toBe(false)
      expect(restartedPaths).toEqual([])
      const persisted = JSON.parse(await readFile(join(baseDir, 'registry.json'), 'utf8')) as {
        plugins: Record<
          string,
          { installed: boolean; enabled: boolean; uninstalledByUser?: boolean }
        >
      }
      expect(persisted.plugins[REMOTE_DESKTOP_PLUGIN_ID]).toMatchObject({
        installed: false,
        enabled: false,
        uninstalledByUser: true,
      })
      await host.dispose()
    }

    // Subcase B: uninstall while runUpdate is paused at driver.stop() after binary already committed.
    {
      const baseDir = await makeTempDir()
      let currentChannel = v1Channel
      const stopEntered = deferred<void>()
      const releaseUpdateStop = deferred<void>()
      let stopCalls = 0
      const restartedPaths: string[] = []

      const host = new ClientNativePluginHost({
        baseDir,
        appVersion: '0.1.85',
        platform: 'darwin',
        arch: 'arm64',
        route: () => ({ downloadSource: 'github', cloudEnabled: true }),
        keys: [rawPubKey],
        fetcher: async (url) => {
          if (url.endsWith('/manifest.json')) {
            const text = JSON.stringify(currentChannel)
            return {
              ok: true,
              status: 200,
              arrayBuffer: async () => Uint8Array.from(Buffer.from(text)).buffer,
              text: async () => text,
              body: null,
            }
          }
          return makeBinaryResponse(url.includes('remote-desktop-v1.1.0') ? v2Bytes : v1Bytes)
        },
      })
      host.registerDriver({
        id: REMOTE_DESKTOP_PLUGIN_ID,
        getRunState: () => ({ state: 'running' }),
        sync: () => {},
        restart: ({ binaryPath }) => {
          if (binaryPath) restartedPaths.push(binaryPath)
        },
        stop: async () => {
          stopCalls += 1
          if (stopCalls === 1) {
            stopEntered.resolve()
            await releaseUpdateStop.promise
          }
        },
      })

      await host.init()
      await host.install(REMOTE_DESKTOP_PLUGIN_ID)
      currentChannel = v2Channel
      await host.checkForUpdates(REMOTE_DESKTOP_PLUGIN_ID)

      const updateTask = host.update(REMOTE_DESKTOP_PLUGIN_ID)
      const updateRejected = expect(updateTask).rejects.toMatchObject({ name: 'AbortError' })
      await stopEntered.promise

      await host.uninstall(REMOTE_DESKTOP_PLUGIN_ID)
      releaseUpdateStop.resolve()
      await updateRejected

      expect(host.get(REMOTE_DESKTOP_PLUGIN_ID)?.installState).toBe('not-installed')
      expect(host.get(REMOTE_DESKTOP_PLUGIN_ID)?.installError).toBeNull()
      expect(host.get(REMOTE_DESKTOP_PLUGIN_ID)?.updateError).toBeNull()
      expect(existsSync(pluginRootDir(baseDir, REMOTE_DESKTOP_PLUGIN_ID))).toBe(false)
      expect(restartedPaths).toEqual([])
      const persisted = JSON.parse(await readFile(join(baseDir, 'registry.json'), 'utf8')) as {
        plugins: Record<
          string,
          { installed: boolean; enabled: boolean; uninstalledByUser?: boolean }
        >
      }
      expect(persisted.plugins[REMOTE_DESKTOP_PLUGIN_ID]).toMatchObject({
        installed: false,
        enabled: false,
        uninstalledByUser: true,
      })
      await host.dispose()
    }

    // Subcase C: uninstall while runUpdate is inside driver.restart() which then fails -> must NOT rollback or mark error.
    {
      const baseDir = await makeTempDir()
      let currentChannel = v1Channel
      const restartEntered = deferred<void>()
      const restartGate = deferred<void>()
      let restartAttempts = 0

      const host = new ClientNativePluginHost({
        baseDir,
        appVersion: '0.1.85',
        platform: 'darwin',
        arch: 'arm64',
        route: () => ({ downloadSource: 'github', cloudEnabled: true }),
        keys: [rawPubKey],
        fetcher: async (url) => {
          if (url.endsWith('/manifest.json')) {
            const text = JSON.stringify(currentChannel)
            return {
              ok: true,
              status: 200,
              arrayBuffer: async () => Uint8Array.from(Buffer.from(text)).buffer,
              text: async () => text,
              body: null,
            }
          }
          return makeBinaryResponse(url.includes('remote-desktop-v1.1.0') ? v2Bytes : v1Bytes)
        },
      })
      host.registerDriver({
        id: REMOTE_DESKTOP_PLUGIN_ID,
        getRunState: () => ({ state: 'running' }),
        sync: () => {},
        restart: async () => {
          restartAttempts += 1
          restartEntered.resolve()
          await restartGate.promise
        },
        stop: () => {},
      })

      await host.init()
      await host.install(REMOTE_DESKTOP_PLUGIN_ID)
      currentChannel = v2Channel
      await host.checkForUpdates(REMOTE_DESKTOP_PLUGIN_ID)

      const updateTask = host.update(REMOTE_DESKTOP_PLUGIN_ID)
      const updateRejected = expect(updateTask).rejects.toMatchObject({ name: 'AbortError' })
      await restartEntered.promise

      await host.uninstall(REMOTE_DESKTOP_PLUGIN_ID)
      restartGate.reject(new Error('ENOENT: binary removed during restart'))
      await updateRejected

      expect(restartAttempts).toBe(1)
      expect(host.get(REMOTE_DESKTOP_PLUGIN_ID)?.installState).toBe('not-installed')
      expect(host.get(REMOTE_DESKTOP_PLUGIN_ID)?.installError).toBeNull()
      expect(host.get(REMOTE_DESKTOP_PLUGIN_ID)?.updateError).toBeNull()
      expect(existsSync(pluginRootDir(baseDir, REMOTE_DESKTOP_PLUGIN_ID))).toBe(false)
      await host.dispose()
    }
  })

  it('已排队的延迟更新在卸载触发 driver.stop 断开会话时不会被反向触发复活', async () => {
    const baseDir = await makeTempDir()
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const rawPubKey = Buffer.from(
      (publicKey.export({ format: 'jwk' }) as { x: string }).x,
      'base64url',
    ).toString('base64')

    const v1Bytes = Buffer.from('#!/bin/sh\necho rd-v1\n', 'utf8')
    const v2Bytes = Buffer.from('#!/bin/sh\necho rd-v2\n', 'utf8')
    const bundledV1 = join(baseDir, 'bundled-rd-v1')
    await writeFile(bundledV1, v1Bytes, { mode: 0o755 })

    const rdEntry = createRemoteDesktopManifestEntry('1.0.0', 'darwin', 'arm64')
    const binSig = cryptoSign(
      null,
      updateFileMessage(rdEntry.binaryName, v2Bytes),
      privateKey,
    ).toString('base64')
    const unsigned = {
      schemaVersion: 2 as const,
      pluginId: REMOTE_DESKTOP_PLUGIN_ID,
      releasedAt: '2026-12-19T00:00:00Z',
      releases: [
        {
          ...rdEntry,
          version: '1.1.0',
          sizeBytes: v2Bytes.byteLength,
          sha256: sha256Hex(v2Bytes),
          signature: binSig,
        },
      ],
    }
    const channelManifest = {
      ...unsigned,
      signature: cryptoSign(null, channelManifestSigningBytes(unsigned), privateKey).toString(
        'base64url',
      ),
    }

    let serveV2 = false
    let v2BinaryRequested = false
    let activeSessions = 1
    const sessionListeners = new Set<(count: number) => void>()

    const host = new ClientNativePluginHost({
      baseDir,
      appVersion: '0.1.85',
      platform: 'darwin',
      arch: 'arm64',
      route: () => ({ downloadSource: 'github', cloudEnabled: true }),
      keys: [rawPubKey],
      bundledSource: (id) => (id === REMOTE_DESKTOP_PLUGIN_ID ? bundledV1 : null),
      fetcher: async (url) => {
        if (url.endsWith('/manifest.json')) {
          if (!serveV2) {
            return {
              ok: false,
              status: 404,
              arrayBuffer: async () => new ArrayBuffer(0),
              text: async () => '',
              body: null,
            }
          }
          const text = JSON.stringify(channelManifest)
          return {
            ok: true,
            status: 200,
            arrayBuffer: async () => Uint8Array.from(Buffer.from(text)).buffer,
            text: async () => text,
            body: null,
          }
        }
        if (url.includes('remote-desktop-v1.1.0')) {
          v2BinaryRequested = true
          return makeBinaryResponse(v2Bytes)
        }
        return {
          ok: false,
          status: 404,
          arrayBuffer: async () => new ArrayBuffer(0),
          text: async () => '',
          body: null,
        }
      },
    })

    host.registerDriver({
      id: REMOTE_DESKTOP_PLUGIN_ID,
      getRunState: () => ({ state: 'running' }),
      sync: () => {},
      restart: () => {},
      stop: () => {
        if (activeSessions > 0) {
          activeSessions = 0
          for (const listener of sessionListeners) listener(0)
        }
      },
      getActiveSession: () => ({ count: activeSessions, label: activeSessions > 0 ? 'Mac' : null }),
      onActiveSessionsChanged: (listener) => {
        sessionListeners.add(listener)
        return () => sessionListeners.delete(listener)
      },
    })

    await host.init()
    await host.install(REMOTE_DESKTOP_PLUGIN_ID)
    serveV2 = true
    await host.checkForUpdates(REMOTE_DESKTOP_PLUGIN_ID)
    expect(host.deferUpdate(REMOTE_DESKTOP_PLUGIN_ID, true).updateDeferred).toBe(true)

    await host.uninstall(REMOTE_DESKTOP_PLUGIN_ID)
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(v2BinaryRequested).toBe(false)
    expect(host.get(REMOTE_DESKTOP_PLUGIN_ID)?.installState).toBe('not-installed')
    expect(host.get(REMOTE_DESKTOP_PLUGIN_ID)?.updateDeferred).toBe(false)
    expect(existsSync(pluginRootDir(baseDir, REMOTE_DESKTOP_PLUGIN_ID))).toBe(false)
    await host.dispose()
  })

  it('ABA 竞态（install #1 -> uninstall #2 -> install #3）中过期 install #1 晚到结算不会破坏新安装，且并发卸载后重装有序衔接', async () => {
    const baseDir = await makeTempDir()
    const bytes = Buffer.from('#!/bin/sh\necho aba-plugin\n', 'utf8')
    const pluginId = 'com.community.aba-plugin'
    const entry: NativePluginManifestEntry = {
      id: pluginId,
      name: 'ABA Plugin',
      version: '1.0.0',
      publisher: '@community',
      official: false,
      runtimeTier: 3,
      category: 'desktop',
      platforms: ['darwin'],
      binaryName: 'aba-plugin',
      sizeBytes: bytes.byteLength,
      sha256: sha256Hex(bytes),
      urls: {
        github: 'https://github.com/example/aba/releases/download/v1.0.0/aba-plugin',
      },
      minProtocolVersion: 1,
      maxProtocolVersion: 1,
    }

    const firstFetchStarted = deferred<void>()
    const firstFetchGate = deferred<NativePluginFetchResponse>()
    let fetchAttempt = 0
    const spawned: FakeManagedProcess[] = []

    const host = new ClientNativePluginHost({
      baseDir,
      appVersion: '0.1.85',
      platform: 'darwin',
      route: () => ({ downloadSource: 'github', cloudEnabled: true }),
      initialCatalog: [entry],
      fetcher: async () => {
        fetchAttempt += 1
        if (fetchAttempt === 1) {
          firstFetchStarted.resolve()
          return firstFetchGate.promise
        }
        return makeBinaryResponse(bytes)
      },
      spawnProcess: () => {
        const proc = new FakeManagedProcess()
        spawned.push(proc)
        return proc
      },
    })

    await host.init()

    // 1. Start install #1 (slow), uninstall #2, then immediately install #3.
    const install1 = host.install(pluginId)
    const install1Rejected = expect(install1).rejects.toMatchObject({ name: 'AbortError' })
    await firstFetchStarted.promise
    await host.uninstall(pluginId)
    const installed3 = await host.install(pluginId)

    expect(installed3.installState).toBe('installed')
    expect(installed3.enabled).toBe(true)
    expect(installed3.runState).toEqual({ state: 'running' })
    expect(spawned).toHaveLength(1)

    // Late resolution of install #1 must be cleanly isolated and leave install #3 untouched.
    firstFetchGate.resolve(makeBinaryResponse(bytes))
    await install1Rejected
    await new Promise((resolve) => setTimeout(resolve, 20))

    const current = host.get(pluginId)!
    expect(current.installState).toBe('installed')
    expect(current.enabled).toBe(true)
    expect(current.runState).toEqual({ state: 'running' })
    expect(current.installedPath).not.toBeNull()
    expect(existsSync(current.installedPath!)).toBe(true)
    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.killed).toBe(false)

    // 2. Concurrent slow uninstall followed immediately by reinstall waits for uninstall before installing.
    const events: string[] = []
    const slowStopGate = deferred<void>()
    const driverBaseDir = await makeTempDir()
    const driverHost = new ClientNativePluginHost({
      baseDir: driverBaseDir,
      appVersion: '0.1.85',
      platform: 'darwin',
      route: () => ({ downloadSource: 'github', cloudEnabled: true }),
      initialCatalog: [entry],
      fetcher: async () => makeBinaryResponse(bytes),
    })
    driverHost.registerDriver({
      id: pluginId,
      getRunState: () => ({ state: 'running' }),
      sync: ({ installed }) => {
        events.push(`sync:${installed}`)
      },
      restart: () => {
        events.push('restart')
      },
      stop: async () => {
        events.push('stop:start')
        await slowStopGate.promise
        events.push('stop:end')
      },
      onUninstall: () => {
        events.push('onUninstall')
      },
    })

    await driverHost.init()
    await driverHost.install(pluginId)
    events.length = 0

    const slowUninstall = driverHost.uninstall(pluginId)
    const immediateReinstall = driverHost.install(pluginId)
    slowStopGate.resolve()

    await slowUninstall
    const reinstalled = await immediateReinstall

    expect(reinstalled.installState).toBe('installed')
    expect(reinstalled.enabled).toBe(true)
    expect(existsSync(reinstalled.installedPath!)).toBe(true)
    expect(events).toEqual(['stop:start', 'stop:end', 'onUninstall', 'sync:false', 'sync:true'])

    await host.dispose()
    await driverHost.dispose()
  })
})

describe('update failure and rollback keep installed state (#7589)', () => {
  function createSignedRemoteDesktopChannelFixture() {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const rawPubKey = Buffer.from(
      (publicKey.export({ format: 'jwk' }) as { x: string }).x,
      'base64url',
    ).toString('base64')

    const makeChannel = (version: string, bytes: Buffer) => {
      const baseEntry = createRemoteDesktopManifestEntry(version, 'darwin', 'arm64')
      const binSig = cryptoSign(
        null,
        updateFileMessage(baseEntry.binaryName, bytes),
        privateKey,
      ).toString('base64')
      const unsigned = {
        schemaVersion: 2 as const,
        pluginId: REMOTE_DESKTOP_PLUGIN_ID,
        releasedAt: '2026-12-19T00:00:00Z',
        releases: [
          {
            ...baseEntry,
            sizeBytes: bytes.byteLength,
            sha256: sha256Hex(bytes),
            signature: binSig,
          },
        ],
      }
      return {
        ...unsigned,
        signature: cryptoSign(null, channelManifestSigningBytes(unsigned), privateKey).toString(
          'base64url',
        ),
      }
    }

    return { rawPubKey, makeChannel }
  }

  function makeJsonResponse(payload: unknown): NativePluginFetchResponse {
    const text = JSON.stringify(payload)
    return {
      ok: true,
      status: 200,
      headers: { get: () => String(Buffer.byteLength(text)) },
      arrayBuffer: async () => Uint8Array.from(Buffer.from(text)).buffer,
      text: async () => text,
      body: null,
    }
  }

  it('stops a recalled plugin at once, keeps it installed, and turns it on only with a yes', async () => {
    const baseDir = await makeTempDir()
    const { rawPubKey, makeChannel } = createSignedRemoteDesktopChannelFixture()
    const bytes = Buffer.from('#!/bin/sh\necho rd-1.0.0\n', 'utf8')
    let running = false
    let list: PluginRecallList = { version: 1, updatedAt: 0, recalls: [] }
    const create = () => {
      const host = new ClientNativePluginHost({
        baseDir,
        appVersion: '0.1.85',
        platform: 'darwin',
        arch: 'arm64',
        route: () => ({ downloadSource: 'github', cloudEnabled: true }),
        keys: [rawPubKey],
        recalls: async () => list,
        fetcher: async (url) =>
          url.endsWith('/manifest.json')
            ? makeJsonResponse(makeChannel('1.0.0', bytes))
            : makeBinaryResponse(bytes),
      })
      host.registerDriver({
        id: REMOTE_DESKTOP_PLUGIN_ID,
        getRunState: () => (running ? { state: 'running' } : { state: 'off' }),
        sync: ({ installed, enabled }) => {
          running = installed && enabled
        },
        restart: () => {},
        stop: () => {
          running = false
        },
      })
      return host
    }
    const reason = { en: 'It was not from us.', 'zh-CN': '它不是我们发布的。' }
    const named: PluginRecallList = {
      ...list,
      recalls: [{ id: 'r-1', fingerprints: [sha256Hex(bytes)], reason, recalledAt: 1 }],
    }

    const host = create()
    await host.init()
    await host.install(REMOTE_DESKTOP_PLUGIN_ID)
    expect(running).toBe(true)
    list = named
    await host.applyRecalls(list)
    expect(running).toBe(false)
    expect(host.isEnabled(REMOTE_DESKTOP_PLUGIN_ID)).toBe(false)
    expect(host.get(REMOTE_DESKTOP_PLUGIN_ID)).toMatchObject({
      installState: 'installed',
      recall: { id: 'r-1', reason, stopped: true },
    })
    await expect(host.setEnabled(REMOTE_DESKTOP_PLUGIN_ID, true)).rejects.toThrow(reason.en)
    await expect(host.restart(REMOTE_DESKTOP_PLUGIN_ID)).rejects.toThrow(reason.en)
    expect(running).toBe(false)

    // Withdrawn after a restart of the app, it is on again.
    const later = create()
    await later.init()
    expect(running).toBe(false)
    list = { ...named, recalls: [] }
    await later.applyRecalls(list)
    expect(running).toBe(true)

    list = named
    await later.applyRecalls(list)
    await later.setEnabled(REMOTE_DESKTOP_PLUGIN_ID, true, 'r-1')
    await later.applyRecalls(list)
    expect(running).toBe(true)
    expect(later.get(REMOTE_DESKTOP_PLUGIN_ID)).toMatchObject({ recall: { stopped: false } })

    await later.uninstall(REMOTE_DESKTOP_PLUGIN_ID)
    await expect(later.install(REMOTE_DESKTOP_PLUGIN_ID)).rejects.toThrow(reason.en)
    expect(running).toBe(false)
    await later.install(REMOTE_DESKTOP_PLUGIN_ID, undefined, 'r-1')
    expect(running).toBe(true)
  })

  it('keeps installed state, records updateError, and preserves remote desktop availability and management actions after download or verification failure', async () => {
    const baseDir = await makeTempDir()
    const { rawPubKey, makeChannel } = createSignedRemoteDesktopChannelFixture()
    const v100Bytes = Buffer.from('#!/bin/sh\necho rd-1.0.0\n', 'utf8')
    const v110Bytes = Buffer.from('#!/bin/sh\necho rd-1.1.0\n', 'utf8')
    const v120Bytes = Buffer.from('#!/bin/sh\necho rd-1.2.0\n', 'utf8')

    let currentChannel = makeChannel('1.0.0', v100Bytes)
    let v110Mode: 'ok' | 'network' | 'corrupt' = 'network'
    let running = true
    const syncCalls: Array<{ installed: boolean; enabled: boolean; binaryPath: string | null }> = []
    let restartCount = 0

    const host = new ClientNativePluginHost({
      baseDir,
      appVersion: '0.1.85',
      platform: 'darwin',
      arch: 'arm64',
      route: () => ({ downloadSource: 'github', cloudEnabled: true }),
      keys: [rawPubKey],
      fetcher: async (url) => {
        if (url.endsWith('/manifest.json')) {
          return makeJsonResponse(currentChannel)
        }
        if (url.includes('remote-desktop-v1.1.0')) {
          if (v110Mode === 'network') {
            throw new Error('ECONNRESET: update download timed out')
          }
          if (v110Mode === 'corrupt') {
            return makeBinaryResponse(Buffer.from('corrupted-payload-bytes', 'utf8'))
          }
          return makeBinaryResponse(v110Bytes)
        }
        if (url.includes('remote-desktop-v1.2.0')) {
          return makeBinaryResponse(v120Bytes)
        }
        return makeBinaryResponse(v100Bytes)
      },
    })

    host.registerDriver({
      id: REMOTE_DESKTOP_PLUGIN_ID,
      getRunState: () => (running ? { state: 'running' } : { state: 'off' }),
      sync: (ctx) => {
        syncCalls.push(ctx)
        running = ctx.installed && ctx.enabled
      },
      restart: ({ installed, enabled }) => {
        restartCount += 1
        running = installed && enabled
      },
      stop: () => {
        running = false
      },
    })

    // Mirrors main/index.ts RemoteDesktopHostServiceDeps.getInstalledBinary.
    const getInstalledBinary = () => {
      const record = host.get(REMOTE_DESKTOP_PLUGIN_ID)
      const binaryPath = host.getInstalledBinaryPath(REMOTE_DESKTOP_PLUGIN_ID)
      return {
        installed: Boolean(record?.installState === 'installed' && binaryPath),
        enabled: host.isEnabled(REMOTE_DESKTOP_PLUGIN_ID),
        binaryPath,
        version: record?.installedVersion ?? undefined,
      }
    }

    await host.init()
    await host.install(REMOTE_DESKTOP_PLUGIN_ID)
    expect(getInstalledBinary()).toMatchObject({
      installed: true,
      enabled: true,
      version: '1.0.0',
    })

    // 1. Download failure on v1.1.0 must keep installState='installed' and surface updateError.
    currentChannel = makeChannel('1.1.0', v110Bytes)
    await host.checkForUpdates(REMOTE_DESKTOP_PLUGIN_ID)
    await expect(host.update(REMOTE_DESKTOP_PLUGIN_ID)).rejects.toThrow('ECONNRESET')

    const afterNetworkFail = host.get(REMOTE_DESKTOP_PLUGIN_ID)!
    expect(afterNetworkFail.installState).toBe('installed')
    expect(afterNetworkFail.installedVersion).toBe('1.0.0')
    expect(afterNetworkFail.installedPath).not.toBeNull()
    expect(existsSync(afterNetworkFail.installedPath!)).toBe(true)
    expect(afterNetworkFail.enabled).toBe(true)
    expect(afterNetworkFail.runState).toEqual({ state: 'running' })
    expect(afterNetworkFail.updateAvailable).toBe(true)
    expect(afterNetworkFail.installProgress).toBeNull()
    expect(afterNetworkFail.installError).toBeNull()
    expect(afterNetworkFail.updateError).toContain('ECONNRESET')
    expect(getInstalledBinary()).toMatchObject({
      installed: true,
      enabled: true,
      version: '1.0.0',
    })

    // 2. Verification failure (corrupt SHA-256) also keeps installState='installed'.
    v110Mode = 'corrupt'
    await expect(host.update(REMOTE_DESKTOP_PLUGIN_ID)).rejects.toThrow()

    const afterCorruptFail = host.get(REMOTE_DESKTOP_PLUGIN_ID)!
    expect(afterCorruptFail.installState).toBe('installed')
    expect(afterCorruptFail.installedVersion).toBe('1.0.0')
    expect(afterCorruptFail.installError).toBeNull()
    expect(afterCorruptFail.updateError).toBeTruthy()
    expect(afterCorruptFail.updateAvailable).toBe(true)
    expect(getInstalledBinary().installed).toBe(true)

    // 3. Installed management actions (disable/enable/restart) stay functional.
    const disabled = await host.setEnabled(REMOTE_DESKTOP_PLUGIN_ID, false)
    expect(disabled.installState).toBe('installed')
    expect(disabled.enabled).toBe(false)
    const reenabled = await host.setEnabled(REMOTE_DESKTOP_PLUGIN_ID, true)
    expect(reenabled.installState).toBe('installed')
    expect(reenabled.enabled).toBe(true)
    const restarted = await host.restart(REMOTE_DESKTOP_PLUGIN_ID)
    expect(restarted.installState).toBe('installed')
    expect(restarted.runState).toEqual({ state: 'running' })
    expect(restartCount).toBe(1)
    expect(syncCalls.at(-1)?.enabled).toBe(true)

    // 4. Discovering a newer release (1.2.0) clears stale 1.1.0 updateError.
    currentChannel = makeChannel('1.2.0', v120Bytes)
    await host.checkForUpdates(REMOTE_DESKTOP_PLUGIN_ID)
    expect(host.get(REMOTE_DESKTOP_PLUGIN_ID)?.updateError).toBeNull()
    expect(host.get(REMOTE_DESKTOP_PLUGIN_ID)?.installState).toBe('installed')

    // 5. Retrying update succeeds and keeps updateError cleared.
    const updated = await host.update(REMOTE_DESKTOP_PLUGIN_ID)
    expect(updated.installState).toBe('installed')
    expect(updated.installedVersion).toBe('1.2.0')
    expect(updated.previousVersion).toBe('1.0.0')
    expect(updated.updateAvailable).toBe(false)
    expect(updated.updateError).toBeNull()
    expect(updated.installError).toBeNull()
    expect(getInstalledBinary()).toMatchObject({
      installed: true,
      enabled: true,
      version: '1.2.0',
    })

    await host.dispose()
  })

  it('keeps installed state after new-version launch failure triggers automatic rollback and clears updateError on manual rollback or retry', async () => {
    const baseDir = await makeTempDir()
    const { rawPubKey, makeChannel } = createSignedRemoteDesktopChannelFixture()
    const v100Bytes = Buffer.from('#!/bin/sh\necho rd-1.0.0\n', 'utf8')
    const v110Bytes = Buffer.from('#!/bin/sh\necho rd-1.1.0\n', 'utf8')

    let currentChannel = makeChannel('1.0.0', v100Bytes)
    let failV110Launch = true
    let running = true
    const restartedVersions: string[] = []

    const host = new ClientNativePluginHost({
      baseDir,
      appVersion: '0.1.85',
      platform: 'darwin',
      arch: 'arm64',
      route: () => ({ downloadSource: 'github', cloudEnabled: true }),
      keys: [rawPubKey],
      fetcher: async (url) => {
        if (url.endsWith('/manifest.json')) return makeJsonResponse(currentChannel)
        if (url.includes('remote-desktop-v1.2.0')) {
          throw new Error('v1.2.0 download failed')
        }
        return makeBinaryResponse(url.includes('remote-desktop-v1.1.0') ? v110Bytes : v100Bytes)
      },
    })

    host.registerDriver({
      id: REMOTE_DESKTOP_PLUGIN_ID,
      getRunState: () => (running ? { state: 'running' } : { state: 'off' }),
      sync: ({ installed, enabled }) => {
        running = installed && enabled
      },
      restart: ({ binaryPath }) => {
        if (failV110Launch && binaryPath?.includes(join(REMOTE_DESKTOP_PLUGIN_ID, '1.1.0'))) {
          running = false
          throw new Error('v1.1.0 helper crashed on startup')
        }
        running = true
        if (binaryPath) restartedVersions.push(binaryPath)
      },
      stop: () => {
        running = false
      },
    })

    await host.init()
    await host.install(REMOTE_DESKTOP_PLUGIN_ID)

    currentChannel = makeChannel('1.1.0', v110Bytes)
    await host.checkForUpdates(REMOTE_DESKTOP_PLUGIN_ID)
    await expect(host.update(REMOTE_DESKTOP_PLUGIN_ID)).rejects.toThrow(
      'v1.1.0 helper crashed on startup',
    )

    const afterRollback = host.get(REMOTE_DESKTOP_PLUGIN_ID)!
    expect(afterRollback.installState).toBe('installed')
    expect(afterRollback.installedVersion).toBe('1.0.0')
    expect(afterRollback.previousVersion).toBe('1.1.0')
    expect(afterRollback.enabled).toBe(true)
    expect(afterRollback.runState).toEqual({ state: 'running' })
    expect(afterRollback.updateAvailable).toBe(true)
    expect(afterRollback.installProgress).toBeNull()
    expect(afterRollback.installError).toBeNull()
    expect(afterRollback.updateError).toBe('v1.1.0 helper crashed on startup')
    expect(restartedVersions.at(-1)).toContain(join(REMOTE_DESKTOP_PLUGIN_ID, '1.0.0'))

    // Remote Desktop getInstalledBinary check stays healthy after auto-rollback.
    const binaryPath = host.getInstalledBinaryPath(REMOTE_DESKTOP_PLUGIN_ID)
    expect(Boolean(afterRollback.installState === 'installed' && binaryPath)).toBe(true)

    // Retry succeeds once v1.1.0 starts cleanly and clears updateError.
    failV110Launch = false
    const retried = await host.update(REMOTE_DESKTOP_PLUGIN_ID)
    expect(retried.installState).toBe('installed')
    expect(retried.installedVersion).toBe('1.1.0')
    expect(retried.previousVersion).toBe('1.0.0')
    expect(retried.updateError).toBeNull()
    expect(retried.installError).toBeNull()

    // Trigger a failed update on v1.2.0 and verify manual rollback clears updateError.
    const v120Bytes = Buffer.from('#!/bin/sh\necho rd-1.2.0\n', 'utf8')
    currentChannel = makeChannel('1.2.0', v120Bytes)
    await host.checkForUpdates(REMOTE_DESKTOP_PLUGIN_ID)
    await expect(host.update(REMOTE_DESKTOP_PLUGIN_ID)).rejects.toThrow('v1.2.0 download failed')
    expect(host.get(REMOTE_DESKTOP_PLUGIN_ID)?.installState).toBe('installed')
    expect(host.get(REMOTE_DESKTOP_PLUGIN_ID)?.updateError).toContain('v1.2.0 download failed')

    const rolled = await host.rollback(REMOTE_DESKTOP_PLUGIN_ID)
    expect(rolled.installState).toBe('installed')
    expect(rolled.installedVersion).toBe('1.0.0')
    expect(rolled.updateError).toBeNull()
    expect(rolled.installError).toBeNull()

    await host.dispose()
  })

  it('keeps installed state and records updateError when a deferred auto-update fails after sessions end', async () => {
    const baseDir = await makeTempDir()
    const { rawPubKey, makeChannel } = createSignedRemoteDesktopChannelFixture()
    const v100Bytes = Buffer.from('#!/bin/sh\necho rd-1.0.0\n', 'utf8')
    const v110Bytes = Buffer.from('#!/bin/sh\necho rd-1.1.0\n', 'utf8')

    let currentChannel = makeChannel('1.0.0', v100Bytes)
    let activeSessions = 1
    const sessionListeners = new Set<(count: number) => void>()

    const host = new ClientNativePluginHost({
      baseDir,
      appVersion: '0.1.85',
      platform: 'darwin',
      arch: 'arm64',
      route: () => ({ downloadSource: 'github', cloudEnabled: true }),
      keys: [rawPubKey],
      fetcher: async (url) => {
        if (url.endsWith('/manifest.json')) return makeJsonResponse(currentChannel)
        if (url.includes('remote-desktop-v1.1.0')) {
          throw new Error('offline during deferred update')
        }
        return makeBinaryResponse(v100Bytes)
      },
    })

    host.registerDriver({
      id: REMOTE_DESKTOP_PLUGIN_ID,
      getRunState: () => ({ state: 'running' }),
      sync: () => {},
      restart: () => {},
      stop: () => {},
      getActiveSession: () => ({
        count: activeSessions,
        label: activeSessions > 0 ? 'iPhone' : null,
      }),
      onActiveSessionsChanged: (listener) => {
        sessionListeners.add(listener)
        return () => sessionListeners.delete(listener)
      },
    })

    await host.init()
    await host.install(REMOTE_DESKTOP_PLUGIN_ID)
    currentChannel = makeChannel('1.1.0', v110Bytes)
    await host.checkForUpdates(REMOTE_DESKTOP_PLUGIN_ID)
    expect(host.deferUpdate(REMOTE_DESKTOP_PLUGIN_ID, true).updateDeferred).toBe(true)

    activeSessions = 0
    for (const listener of sessionListeners) listener(0)

    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 10_000
      const poll = () => {
        const cur = host.get(REMOTE_DESKTOP_PLUGIN_ID)
        if (cur?.updateError && cur.installState === 'installed') {
          resolve()
          return
        }
        if (Date.now() > deadline) {
          reject(
            new Error(
              `Timed out waiting for deferred update failure; got state=${cur?.installState} error=${cur?.updateError}`,
            ),
          )
          return
        }
        setTimeout(poll, 20)
      }
      poll()
    })

    const afterDeferredFail = host.get(REMOTE_DESKTOP_PLUGIN_ID)!
    expect(afterDeferredFail.installState).toBe('installed')
    expect(afterDeferredFail.installedVersion).toBe('1.0.0')
    expect(afterDeferredFail.updateDeferred).toBe(false)
    expect(afterDeferredFail.updateAvailable).toBe(true)
    expect(afterDeferredFail.installProgress).toBeNull()
    expect(afterDeferredFail.installError).toBeNull()
    expect(afterDeferredFail.updateError).toContain('offline during deferred update')
    expect(host.getInstalledBinaryPath(REMOTE_DESKTOP_PLUGIN_ID)).not.toBeNull()

    await host.dispose()
  })

  it('distinguishes failed reinstall on installed plugin from fresh install failure, and isolates uninstall during auto-rollback', async () => {
    const baseDir = await makeTempDir()
    const { rawPubKey, makeChannel } = createSignedRemoteDesktopChannelFixture()
    const v100Bytes = Buffer.from('#!/bin/sh\necho rd-1.0.0\n', 'utf8')
    const v110Bytes = Buffer.from('#!/bin/sh\necho rd-1.1.0\n', 'utf8')

    // 1. Fresh install failure on not-installed plugin still sets installState='error'.
    const freshBaseDir = await makeTempDir()
    const freshHost = new ClientNativePluginHost({
      baseDir: freshBaseDir,
      appVersion: '0.1.85',
      platform: 'darwin',
      arch: 'arm64',
      route: () => ({ downloadSource: 'github', cloudEnabled: true }),
      keys: [rawPubKey],
      fetcher: async () => {
        throw new Error('fresh install network down')
      },
    })
    await freshHost.init()
    await expect(freshHost.install(REMOTE_DESKTOP_PLUGIN_ID)).rejects.toThrow()
    const freshRecord = freshHost.get(REMOTE_DESKTOP_PLUGIN_ID)!
    expect(freshRecord.installState).toBe('error')
    expect(freshRecord.installError).toBeTruthy()
    expect(freshRecord.updateError).toBeNull()
    await freshHost.dispose()

    // 2. Failed reinstall (install() on already-installed plugin) keeps installState='installed'.
    let currentChannel = makeChannel('1.0.0', v100Bytes)
    let failDownload = false
    const rollbackStopEntered = deferred<void>()
    const releaseRollbackStop = deferred<void>()
    let failV110Restart = false
    let stopCount = 0

    const host = new ClientNativePluginHost({
      baseDir,
      appVersion: '0.1.85',
      platform: 'darwin',
      arch: 'arm64',
      route: () => ({ downloadSource: 'github', cloudEnabled: true }),
      keys: [rawPubKey],
      fetcher: async (url) => {
        if (url.endsWith('/manifest.json')) return makeJsonResponse(currentChannel)
        if (failDownload) throw new Error('reinstall download failure')
        return makeBinaryResponse(url.includes('remote-desktop-v1.1.0') ? v110Bytes : v100Bytes)
      },
    })
    host.registerDriver({
      id: REMOTE_DESKTOP_PLUGIN_ID,
      getRunState: () => ({ state: 'running' }),
      sync: () => {},
      restart: ({ binaryPath }) => {
        if (failV110Restart && binaryPath?.includes(join(REMOTE_DESKTOP_PLUGIN_ID, '1.1.0'))) {
          throw new Error('v1.1.0 restart error')
        }
      },
      stop: async () => {
        stopCount += 1
        // stop #1 is runUpdate stopping v1.0.0; stop #2 is rollback() stopping before restoring v1.0.0.
        if (failV110Restart && stopCount === 2) {
          rollbackStopEntered.resolve()
          await releaseRollbackStop.promise
        }
      },
    })

    await host.init()
    await host.install(REMOTE_DESKTOP_PLUGIN_ID)

    failDownload = true
    await expect(host.install(REMOTE_DESKTOP_PLUGIN_ID)).rejects.toThrow(
      'reinstall download failure',
    )
    const afterReinstallFail = host.get(REMOTE_DESKTOP_PLUGIN_ID)!
    expect(afterReinstallFail.installState).toBe('installed')
    expect(afterReinstallFail.installError).toContain('reinstall download failure')
    expect(afterReinstallFail.updateError).toBeNull()

    // 3. Uninstall racing while runUpdate() is inside auto-rollback aborts cleanly without setting updateError (#7590 + #7589).
    failDownload = false
    currentChannel = makeChannel('1.1.0', v110Bytes)
    await host.checkForUpdates(REMOTE_DESKTOP_PLUGIN_ID)
    failV110Restart = true
    stopCount = 0

    const updateTask = host.update(REMOTE_DESKTOP_PLUGIN_ID)
    const updateRejected = expect(updateTask).rejects.toMatchObject({ name: 'AbortError' })
    await rollbackStopEntered.promise

    const uninstalled = await host.uninstall(REMOTE_DESKTOP_PLUGIN_ID)
    releaseRollbackStop.resolve()
    await updateRejected

    expect(uninstalled.installState).toBe('not-installed')
    expect(uninstalled.installError).toBeNull()
    expect(uninstalled.updateError).toBeNull()
    const finalRec = host.get(REMOTE_DESKTOP_PLUGIN_ID)!
    expect(finalRec.installState).toBe('not-installed')
    expect(finalRec.installError).toBeNull()
    expect(finalRec.updateError).toBeNull()
    expect(existsSync(pluginRootDir(baseDir, REMOTE_DESKTOP_PLUGIN_ID))).toBe(false)

    await host.dispose()
  })
})
