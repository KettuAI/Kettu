// 客户端原生插件（Tier 3）通用生命周期宿主（ClientNativePluginHost）：
// 负责按 OS 过滤原生插件目录、持久化受管状态（registry.json）、统一装卸启停与回滚、
// 最小净化环境变量与受限 stdio JSON 行帧子进程守护（1 分钟内崩溃 3 次自动停用），
// 以及 Dynamic Island 首个试点插件的目录注册与老用户平滑迁移。

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { constants as fsConstants, existsSync } from 'node:fs'
import { access, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  compareNativePluginVersions,
  DYNAMIC_ISLAND_PLUGIN_ID,
  isNativePluginCompatible,
  isNativePluginId,
  NATIVE_PLUGIN_HANDSHAKE_TYPE,
  nativePluginPlatformLabel,
  nativePluginUsesStreamBus,
  REMOTE_DESKTOP_PLUGIN_ID,
  type NativePluginFailureReason,
  type NativePluginHandshakeFrame,
  type NativePluginId,
  type NativePluginInstallProgress,
  type NativePluginInstallState,
  type NativePluginManifestEntry,
  type NativePluginPermissionInfo,
  type NativePluginRecord,
  type NativePluginRunState,
  type NativePluginSettingDescriptor,
  type NativePluginsSnapshot,
  type NativePluginWhereDescriptor,
  type SignedNativePluginChannelManifest,
  type SignedReleaseManifest,
} from '@shared/native-plugins'
import {
  PLUGIN_STREAM_BUS_PROTOCOL_VERSION,
  PLUGIN_STREAM_TOKEN_BYTES,
} from '@shared/plugin-stream-bus'
import type { PluginRecallList } from '@shared/plugin-recalls'
import { REMOTE_DESKTOP_IPC_PROTOCOL_VERSION } from '@shared/remote-desktop'
import { ISLAND_PROTOCOL, MAX_LINE_BYTES } from '../island/protocol'
import { readJsonFile, quarantineFile, writeFileAtomic } from '../json-file'
import type { Logger } from '../log'
import { DOWNLOADS_URL } from '../update-sources'
import { materializeRemoteDesktopHelperApp } from './helper-app'
import {
  canReadFile,
  fetchSignedChannelManifest,
  fetchSignedReleaseManifest,
  hashFileSha256,
  installNativePluginBinary,
  NativePluginError,
  pluginBinaryPath,
  pluginRootDir,
  recoverVersions,
  PLUGINS_GITHUB_RELEASES_URL,
  rollbackNativePluginVersion,
  selectCompatibleChannelRelease,
  type DownloadRouteOptions,
  type NativePluginFetcher,
} from './manifest'
import {
  nativeRecallFields,
  NativeRecalls,
  stopInTime,
  type NativeRecallFields,
  type NativeRecallPatch,
} from './recalls'

/** 受管持久化清单文件名。 */
const REGISTRY_FILE = 'registry.json'

/** 1 分钟滑动窗口内连续崩溃达到该次数后自动停用，不影响 Kettu 主体。 */
export const NATIVE_PLUGIN_MAX_CRASHES = 3
export const NATIVE_PLUGIN_CRASH_WINDOW_MS = 60_000
export const NATIVE_PLUGIN_RESTART_DELAY_MS = 1_000
export const NATIVE_PLUGIN_QUIT_WAIT_MS = 1_000
export const NATIVE_PLUGIN_MAX_BAD_LINES = 5

/** 官方 Dynamic Island 原生二进制默认预估体积（实际安装后会更新为磁盘精确大小）。 */
const DEFAULT_ISLAND_SIZE_BYTES = 1_363_149
/** Estimated size for the Remote Desktop helper binary prior to download. */
const DEFAULT_REMOTE_DESKTOP_SIZE_BYTES = 2_400_000
/** Development environment override pointing to a local Remote Desktop helper binary. */
export const REMOTE_DESKTOP_BIN_ENV = 'KETTU_REMOTE_DESKTOP_BIN'

/** 受管子进程的最小抽象接口，便于通用守护和单测替换。 */
export interface ManagedNativeProcess {
  write(line: string): void
  onStdout(listener: (chunk: Uint8Array) => void): void
  onStderr(listener: (text: string) => void): void
  onExit(listener: (code: number | null, signal: string | null) => void): void
  kill(signal?: NodeJS.Signals): void
}

export type NativeProcessSpawner = (
  binaryPath: string,
  env: NodeJS.ProcessEnv,
) => Promise<ManagedNativeProcess> | ManagedNativeProcess

export interface NativePluginLogger {
  info(message: string, ...args: unknown[]): void
  warn(message: string, ...args: unknown[]): void
  error(message: string, ...args: unknown[]): void
}

const SILENT_LOGGER: NativePluginLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

/**
 * 构造原生插件子进程的最小净化环境变量。
 * 绝不透传用户的 shell 环境变量、Agent 密钥、API Token 或云端凭据。
 */
export function sanitizedNativeEnv(
  options: {
    platform?: NodeJS.Platform
    sourceEnv?: NodeJS.ProcessEnv
    allowDebugEnvKeys?: readonly string[]
  } = {},
): NodeJS.ProcessEnv {
  const platform = options.platform ?? process.platform
  const source = options.sourceEnv ?? process.env
  const env: NodeJS.ProcessEnv =
    platform === 'win32'
      ? {
          PATH: source.SystemRoot
            ? `${source.SystemRoot}\\System32;${source.SystemRoot}`
            : 'C:\\Windows\\System32;C:\\Windows',
        }
      : { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }

  if (platform === 'win32') {
    for (const key of ['SystemRoot', 'COMSPEC', 'USERPROFILE', 'TEMP', 'TMP'] as const) {
      if (source[key]) env[key] = source[key]
    }
  } else {
    for (const key of ['HOME', 'TMPDIR'] as const) {
      if (source[key]) env[key] = source[key]
    }
  }

  for (const key of options.allowDebugEnvKeys ?? []) {
    if (source[key]) env[key] = source[key]
  }
  return env
}

/** 通过 `node:child_process` 启动受管原生子进程，使用受限管道和净化后的环境变量。 */
export function spawnManagedNativeProcess(
  binaryPath: string,
  env: NodeJS.ProcessEnv,
  args: readonly string[] = [],
): ManagedNativeProcess {
  const child = spawn(binaryPath, [...args], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env,
  })
  const exits: ((code: number | null, signal: string | null) => void)[] = []
  let exited = false
  let exitCode: number | null = null
  let exitSignal: string | null = null
  const emitExit = (code: number | null, signal: string | null): void => {
    if (exited) return
    exited = true
    exitCode = code
    exitSignal = signal
    for (const listener of exits.splice(0)) listener(code, signal)
  }
  child.on('exit', (code, signal) => emitExit(code, signal))
  child.on('error', () => emitExit(null, 'error'))
  child.stdin.on('error', () => undefined)
  child.stderr.setEncoding('utf8')
  return {
    write: (line) => {
      if (!exited && !child.stdin.destroyed) child.stdin.write(line)
    },
    onStdout: (listener) => {
      child.stdout.on('data', (chunk: Buffer) => listener(chunk))
    },
    onStderr: (listener) => {
      child.stderr.on('data', (text: string) => listener(text))
    },
    onExit: (listener) => {
      if (exited) {
        queueMicrotask(() => listener(exitCode, exitSignal))
        return
      }
      exits.push(listener)
    },
    kill: (signal = 'SIGKILL') => {
      if (!exited) child.kill(signal)
    },
  }
}

/** 校验来自原生子进程的一条受限 stdio JSON 行帧。 */
export function parseNativeStdioFrame(
  line: string,
  allowedTypes?: ReadonlySet<string>,
): { ok: true; message: { type: string; [key: string]: unknown } } | { ok: false; reason: string } {
  if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
    return { ok: false, reason: 'JSON 行帧超过 1 MiB 长度限制' }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return { ok: false, reason: '不是合法的 JSON 行帧' }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: 'JSON 行帧根节点必须是对象' }
  }
  const type = (parsed as Record<string, unknown>).type
  if (typeof type !== 'string' || type.trim() === '' || type.length > 64) {
    return { ok: false, reason: 'JSON 行帧缺少合法的 type 字段' }
  }
  if (allowedTypes && !allowedTypes.has(type)) {
    return { ok: false, reason: `拒绝未在白名单中的消息类型: ${type}` }
  }
  return { ok: true, message: parsed as { type: string; [key: string]: unknown } }
}

/** 通用受限 stdio JSON 行帧读取器，按字节上限防护超长行攻击。 */
class NativeLineBuffer {
  private readonly chunks: Buffer[] = []
  private bytes = 0
  private discarding = false

  constructor(
    private readonly onLine: (line: string) => void,
    private readonly onBadLine: (reason: string) => void,
  ) {}

  push(chunk: Uint8Array): void {
    const buf = Buffer.from(chunk)
    let start = 0
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] !== 0x0a) continue
      const part = buf.subarray(start, i)
      start = i + 1
      if (this.discarding) {
        this.discarding = false
        continue
      }
      if (this.bytes + part.length > MAX_LINE_BYTES) {
        this.chunks.length = 0
        this.bytes = 0
        this.onBadLine('JSON 行帧超过 1 MiB 长度限制')
        continue
      }
      const full =
        this.chunks.length === 0
          ? part
          : Buffer.concat([...this.chunks, part], this.bytes + part.length)
      this.chunks.length = 0
      this.bytes = 0
      const line = full.toString('utf8').replace(/\r$/, '')
      if (line.length > 0) this.onLine(line)
    }
    if (start >= buf.length) return
    const tail = buf.subarray(start)
    if (this.discarding) return
    if (this.bytes + tail.length > MAX_LINE_BYTES) {
      this.chunks.length = 0
      this.bytes = 0
      this.discarding = true
      this.onBadLine('JSON 行帧超过 1 MiB 长度限制')
      return
    }
    this.chunks.push(tail)
    this.bytes += tail.length
  }
}

/** POSIX Unix Domain Socket 的安全路径字节上限（macOS sun_path 104 字节，含结尾 NUL）。 */
const MAX_UNIX_SOCKET_PATH_BYTES = 100

/** 单次受管原生插件进程启动时分配的本地数据面套接字租约。 */
export interface NativePluginDataSocketLease {
  /** POSIX 为 0600 权限 Unix Domain Socket 路径，Windows 为命名管道 `\\.\pipe\kettu-np-<random>`。 */
  socketPath: string
  /** 32 字节一次性会话认证令牌（仅通过初始 stdio 握手帧下发，绝不经由环境变量或命令行参数传递）。 */
  token: Uint8Array
  /** 进程退出、崩溃、重启或停止时调用，关闭监听并清理本地 socket 文件。 */
  dispose(): Promise<void> | void
}

/** 受管原生插件声明流总线能力时，为每次进程启动准备本地数据套接字的钩子。 */
export type NativePluginDataSocketProvisioner = (context: {
  pluginId: NativePluginId
  entry: NativePluginManifestEntry
  socketPath: string
  token: Uint8Array
}) => Promise<NativePluginDataSocketLease | null> | NativePluginDataSocketLease | null

/** 单次子进程启动前的准备结果：包含初始 stdio 握手帧与进程退出时的资源回收回调。 */
export interface NativePluginLaunchPrep {
  handshake?: NativePluginHandshakeFrame | Record<string, unknown>
  cleanup?: () => Promise<void> | void
}

/** 为受管原生插件分配每次启动独立的本地数据套接字路径（POSIX Unix Socket / Windows Named Pipe）。 */
export function allocateNativePluginDataSocketPath(
  options: { platform?: NodeJS.Platform; socketDir?: string } = {},
): string {
  const platform = options.platform ?? process.platform
  const suffix = randomBytes(12).toString('hex')
  if (platform === 'win32') {
    return `\\\\.\\pipe\\kettu-np-${suffix}`
  }
  const fileName = `knp-${suffix.slice(0, 16)}.sock`
  if (options.socketDir) {
    const candidate = join(options.socketDir, fileName)
    if (Buffer.byteLength(candidate, 'utf8') <= MAX_UNIX_SOCKET_PATH_BYTES) {
      return candidate
    }
  }
  const fallback = join(tmpdir(), fileName)
  if (Buffer.byteLength(fallback, 'utf8') <= MAX_UNIX_SOCKET_PATH_BYTES) {
    return fallback
  }
  return join('/tmp', fileName)
}

/** 生成 32 字节高熵一次性会话认证令牌。 */
export function generateNativePluginSessionToken(): Buffer {
  return randomBytes(PLUGIN_STREAM_TOKEN_BYTES)
}

export interface NativeProcessGuardOptions {
  id: NativePluginId
  platform?: NodeJS.Platform
  spawnProcess?: NativeProcessSpawner
  /** 允许原生子进程发送的 JSON 消息 type 白名单；省略则校验非空字符串 type。 */
  allowedMessageTypes?: ReadonlySet<string>
  /** 每次启动子进程前准备本地数据套接字与初始 stdio 握手帧（退出/重启自动回收）。 */
  prepareLaunch?: () => Promise<NativePluginLaunchPrep | null> | NativePluginLaunchPrep | null
  onMessage?: (message: { type: string; [key: string]: unknown }) => void
  onStateChange?: (state: NativePluginRunState) => void
  /** 1 分钟内连续崩溃 3 次触发自动停用时的回调。 */
  onAutoDisabled?: (reason: NativePluginFailureReason, detail: string) => void
  log?: NativePluginLogger
  now?: () => number
  restartDelayMs?: number
  quitWaitMs?: number
}

export interface NativeProcessStartOptions {
  throwOnLaunchError?: boolean
}

type LaunchOutcome = { ok: true } | { ok: false; error: unknown }

interface PendingLaunch {
  gen: number
  binaryPath: string
  promise: Promise<LaunchOutcome>
}

/**
 * 通用客户端原生插件子进程守护：
 * - 注入最小净化环境变量，严禁泄露用户/Agent 凭据；
 * - 校验受限 stdio JSON 行帧（单行 ≤ 1 MiB + 白名单校验）；
 * - 1 分钟内连续崩溃 3 次自动熔断停用并写明故障原因，绝不拖垮 Kettu 主体；
 * - 停止时先发优雅退出信号，超时后再强制结束进程。
 */
export class NativeProcessGuard {
  private state: NativePluginRunState = { state: 'off' }
  private proc: ManagedNativeProcess | null = null
  private procCleanup: (() => Promise<void> | void) | null = null
  private stopping: Promise<void> | null = null
  private stoppingProc: ManagedNativeProcess | null = null
  private stoppingCleanup: (() => Promise<void> | void) | null = null
  private stoppingResolve: (() => void) | null = null
  private launching: PendingLaunch | null = null
  private launchGen = 0
  private binaryPath: string | null = null
  private wanted = false
  private crashes: number[] = []
  private badLines = 0
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  private quitTimer: ReturnType<typeof setTimeout> | null = null

  private readonly log: NativePluginLogger
  private readonly spawnProcess: NativeProcessSpawner
  private readonly now: () => number
  private readonly restartDelayMs: number
  private readonly quitWaitMs: number

  constructor(private readonly options: NativeProcessGuardOptions) {
    this.log = options.log ?? SILENT_LOGGER
    this.spawnProcess = options.spawnProcess ?? spawnManagedNativeProcess
    this.now = options.now ?? (() => Date.now())
    this.restartDelayMs = options.restartDelayMs ?? NATIVE_PLUGIN_RESTART_DELAY_MS
    this.quitWaitMs = options.quitWaitMs ?? NATIVE_PLUGIN_QUIT_WAIT_MS
  }

  getState(): NativePluginRunState {
    return this.state
  }

  /** 启动并托管指定路径的受管原生二进制。 */
  async start(binaryPath: string, options?: NativeProcessStartOptions): Promise<void> {
    this.wanted = true
    this.clearRestartTimer()

    if (
      this.proc &&
      this.binaryPath === binaryPath &&
      (this.state.state === 'starting' || this.state.state === 'running')
    ) {
      return
    }

    if (this.launching && this.launching.binaryPath === binaryPath) {
      const outcome = await this.launching.promise
      if (!outcome.ok && options?.throwOnLaunchError) throw outcome.error
      return
    }

    this.binaryPath = binaryPath
    if (this.proc) {
      this.beginStoppingCurrentProc()
    }

    const pending = this.beginLaunch(binaryPath)
    const outcome = await pending.promise
    if (!outcome.ok && options?.throwOnLaunchError) throw outcome.error
  }

  /** 清除崩溃计数并重新拉起子进程。 */
  async restart(binaryPath: string): Promise<void> {
    this.crashes = []
    const stopGen = await this.stopInternal()
    if (stopGen !== this.launchGen) return
    await this.start(binaryPath, { throwOnLaunchError: true })
  }

  /** 向受管子进程发送一条受限 JSON 行消息。 */
  send(message: Record<string, unknown>): boolean {
    if (!this.proc || this.state.state !== 'running') return false
    const line = `${JSON.stringify(message)}\n`
    if (Buffer.byteLength(line, 'utf8') - 1 > MAX_LINE_BYTES) return false
    try {
      this.proc.write(line)
      return true
    } catch {
      return false
    }
  }

  /** 优雅停止子进程（先发 quit 帧，等待最多 1 秒，超时强杀），返回退出完成 Promise。 */
  async stop(): Promise<void> {
    await this.stopInternal()
  }

  private async stopInternal(): Promise<number> {
    this.wanted = false
    const gen = ++this.launchGen
    this.launching = null
    this.clearRestartTimer()
    if (this.state.state !== 'failed') {
      this.setState({ state: 'off' })
    }
    if (this.proc) {
      this.beginStoppingCurrentProc()
    }
    if (this.stopping) {
      await this.stopping
    }
    return gen
  }

  private beginStoppingCurrentProc(): void {
    const proc = this.proc
    const cleanup = this.procCleanup
    this.proc = null
    this.procCleanup = null
    if (!proc) {
      void this.runCleanup(cleanup)
      return
    }

    let resolveStop!: () => void
    const stopPromise = new Promise<void>((resolve) => {
      resolveStop = resolve
    })
    this.stopping = stopPromise
    this.stoppingProc = proc
    this.stoppingCleanup = cleanup
    this.stoppingResolve = () => {
      if (this.stopping === stopPromise) this.stopping = null
      resolveStop()
    }

    try {
      proc.write(`${JSON.stringify({ type: 'quit' })}\n`)
    } catch {
      // Stdin is already closed; the fallback timer below will force kill.
    }

    if (this.stoppingProc === proc) {
      this.quitTimer = setTimeout(() => {
        this.quitTimer = null
        if (this.stoppingProc === proc) {
          proc.kill('SIGKILL')
          this.finishStopping(proc)
        }
      }, this.quitWaitMs)
    }
  }

  private beginLaunch(binaryPath: string): PendingLaunch {
    const gen = ++this.launchGen
    let resolveLaunch!: (outcome: LaunchOutcome) => void
    const promise = new Promise<LaunchOutcome>((resolve) => {
      resolveLaunch = resolve
    })
    const pending: PendingLaunch = { gen, binaryPath, promise }
    this.launching = pending
    void this.launch(binaryPath, gen).then(resolveLaunch)
    return pending
  }

  private isCurrentLaunch(gen: number): boolean {
    return this.wanted && gen === this.launchGen
  }

  private async launch(binaryPath: string, gen: number): Promise<LaunchOutcome> {
    this.setState({ state: 'starting' })
    let prep: NativePluginLaunchPrep | null = null
    let proc: ManagedNativeProcess
    try {
      if (this.stopping) {
        await this.stopping
      }
      if (!this.isCurrentLaunch(gen)) {
        return { ok: true }
      }
      try {
        if (this.options.prepareLaunch) {
          prep = await this.options.prepareLaunch()
        }
        if (!this.isCurrentLaunch(gen)) {
          await this.runCleanup(prep?.cleanup ?? null)
          return { ok: true }
        }
        const env = sanitizedNativeEnv({ platform: this.options.platform })
        proc = await this.spawnProcess(binaryPath, env)
      } catch (error) {
        await this.runCleanup(prep?.cleanup ?? null)
        if (!this.isCurrentLaunch(gen)) {
          return { ok: true }
        }
        const detail = error instanceof Error ? error.message : String(error)
        this.log.error(`原生插件 ${this.options.id} 启动失败: ${detail}`)
        this.recordCrash(detail)
        return { ok: false, error }
      }
      if (!this.isCurrentLaunch(gen)) {
        try {
          proc.kill('SIGKILL')
        } catch {
          // Ignore kill failures for superseded processes; still clean up launch resources.
        }
        await this.runCleanup(prep?.cleanup ?? null)
        return { ok: true }
      }
      this.proc = proc
      this.procCleanup = prep?.cleanup ?? null
      this.badLines = 0
      const reader = new NativeLineBuffer(
        (line) => this.handleLine(proc, line),
        (reason) => this.handleBadLine(proc, reason),
      )
      proc.onStdout((chunk) => reader.push(chunk))
      proc.onStderr((text) => {
        for (const line of text.split('\n')) {
          if (line.trim()) this.log.info(`[native:${this.options.id}] ${line}`)
        }
      })
      proc.onExit((code, signal) => this.handleExit(proc, code, signal))
      this.setState({ state: 'running' })
      if (prep?.handshake) {
        // 仅通过初始 stdio JSON 握手帧下发协议与本地套接字会话令牌，严禁暴露给 env/argv。
        const sent = this.send(prep.handshake as Record<string, unknown>)
        if (!sent) {
          this.log.warn(`原生插件 ${this.options.id} 初始握手帧写入失败`)
        }
      }
      return { ok: true }
    } finally {
      if (this.launching?.gen === gen) {
        this.launching = null
      }
    }
  }

  private handleLine(proc: ManagedNativeProcess, line: string): void {
    if (this.proc !== proc) return
    const parsed = parseNativeStdioFrame(line, this.options.allowedMessageTypes)
    if (!parsed.ok) {
      this.handleBadLine(proc, parsed.reason)
      return
    }
    this.badLines = 0
    this.options.onMessage?.(parsed.message)
  }

  private handleBadLine(proc: ManagedNativeProcess, reason: string): void {
    if (this.proc !== proc) return
    this.log.warn(`丢弃原生插件 ${this.options.id} 的非法 stdio 消息: ${reason}`)
    if (++this.badLines < NATIVE_PLUGIN_MAX_BAD_LINES) return
    this.log.warn(`原生插件 ${this.options.id} 连续发送非法消息，准备重启`)
    proc.kill('SIGKILL')
  }

  private handleExit(proc: ManagedNativeProcess, code: number | null, signal: string | null): void {
    if (this.stoppingProc === proc) {
      this.finishStopping(proc)
      return
    }
    if (this.proc !== proc) return
    this.proc = null
    const cleanup = this.procCleanup
    this.procCleanup = null
    void this.runCleanup(cleanup)
    const detail = signal ? `收到信号 ${signal}` : `退出码 ${code ?? 'unknown'}`
    this.log.warn(`原生插件 ${this.options.id} 异常退出 (${detail})`)
    this.recordCrash(detail)
  }

  private recordCrash(detail: string): void {
    const now = this.now()
    this.crashes = [...this.crashes.filter((at) => now - at < NATIVE_PLUGIN_CRASH_WINDOW_MS), now]
    if (this.crashes.length >= NATIVE_PLUGIN_MAX_CRASHES) {
      const summary = `1 分钟内连续崩溃 ${NATIVE_PLUGIN_MAX_CRASHES} 次已自动停用（${detail}）`
      this.log.error(`原生插件 ${this.options.id}: ${summary}`)
      this.wanted = false
      this.clearRestartTimer()
      this.setState({ state: 'failed', reason: 'crashed', detail: summary })
      this.options.onAutoDisabled?.('crashed', summary)
      return
    }
    this.setState({ state: 'off' })
    if (!this.wanted || !this.binaryPath) return
    const target = this.binaryPath
    const scheduledGen = this.launchGen
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (!this.wanted || scheduledGen !== this.launchGen) return
      if (this.proc || this.launching) return
      void this.beginLaunch(target).promise
    }, this.restartDelayMs)
  }

  private finishStopping(proc: ManagedNativeProcess): void {
    if (this.stoppingProc !== proc) return
    this.stoppingProc = null
    const cleanup = this.stoppingCleanup
    this.stoppingCleanup = null
    if (this.quitTimer) {
      clearTimeout(this.quitTimer)
      this.quitTimer = null
    }
    const resolve = this.stoppingResolve
    this.stoppingResolve = null
    void this.runCleanup(cleanup).finally(() => {
      resolve?.()
    })
  }

  private async runCleanup(cleanup: (() => Promise<void> | void) | null): Promise<void> {
    if (!cleanup) return
    try {
      await cleanup()
    } catch (error) {
      this.log.warn(
        `回收原生插件 ${this.options.id} 启动资源失败: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  private clearRestartTimer(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
  }

  private setState(next: NativePluginRunState): void {
    this.state = next
    this.options.onStateChange?.(next)
  }
}

/** 专用原生插件驱动接口（例如 Dynamic Island 桥接 IslandBridge）。 */
export interface NativePluginDriver {
  id: NativePluginId
  getRunState(): NativePluginRunState
  getRunDetail?(): string | null
  onRunStateChange?(listener: (state: NativePluginRunState) => void): () => void
  sync(context: {
    installed: boolean
    enabled: boolean
    binaryPath: string | null
  }): Promise<void> | void
  restart(context: {
    installed: boolean
    enabled: boolean
    binaryPath: string | null
  }): Promise<void> | void
  stop(): Promise<void> | void
  /** Optional hook run when the plugin is uninstalled, after files are removed. */
  onUninstall?(): Promise<void> | void
  /** Ends a program of the plugin that turning it off leaves to its owner, once it is recalled. */
  recalled?(): Promise<void> | void
  getPermissions?(record: {
    installed: boolean
    sha256Verified: boolean
    entry: NativePluginManifestEntry
  }): NativePluginPermissionInfo
  getWhere?(record: {
    installed: boolean
    enabled: boolean
    runState: NativePluginRunState
  }): NativePluginWhereDescriptor[]
  getSettings?(): NativePluginSettingDescriptor[]
  /** Optional active live session count and label (e.g. Remote Desktop viewers) to guard updates. */
  getActiveSession?(): { count: number; label?: string | null }
  /** Optional listener notified when active session count changes so deferred updates can run once idle. */
  onActiveSessionsChanged?(listener: (count: number) => void): () => void
}

/** 持久化在 `<userData>/native-plugins/registry.json` 中的单条本地安装状态。 */
interface StoredNativePluginEntry extends NativeRecallFields {
  installed: boolean
  enabled: boolean
  version: string | null
  binaryName: string | null
  sha256: string | null
  sizeBytes: number | null
  previousVersion: string | null
  previousBinaryName: string | null
  previousSha256: string | null
  previousSizeBytes: number | null
  installedAt: number | null
  updatedAt: number | null
  /** 标记老版本升级时自动迁移安装，避免重复迁移。 */
  migratedLegacy?: boolean
  /** 标记用户主动卸载过，防止重启时被老版本迁移逻辑重新自动装回。 */
  uninstalledByUser?: boolean
  /** True when the current version was restored by rollback rather than updated forward. */
  rolledBack?: boolean
}

interface NativePluginRegistryFile {
  version: 1
  plugins: Record<string, StoredNativePluginEntry>
}

function emptyStoredEntry(): StoredNativePluginEntry {
  return {
    installed: false,
    enabled: false,
    version: null,
    binaryName: null,
    sha256: null,
    sizeBytes: null,
    previousVersion: null,
    previousBinaryName: null,
    previousSha256: null,
    previousSizeBytes: null,
    installedAt: null,
    updatedAt: null,
  }
}

/** Default version for the independent Remote Desktop plugin channel. */
export const DEFAULT_REMOTE_DESKTOP_VERSION = '1.0.0'

/** Resolves the optional local dev override binary path from `KETTU_REMOTE_DESKTOP_BIN`. */
export function resolveRemoteDesktopDevBinary(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env[REMOTE_DESKTOP_BIN_ENV]?.trim()
  if (!raw) return null
  return existsSync(raw) ? raw : null
}

/** Built-in catalog entry for the official Tier 3 Remote Desktop native plugin. */
export function createRemoteDesktopManifestEntry(
  pluginVersion: string = DEFAULT_REMOTE_DESKTOP_VERSION,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): NativePluginManifestEntry {
  const version =
    pluginVersion && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/.test(pluginVersion)
      ? pluginVersion
      : DEFAULT_REMOTE_DESKTOP_VERSION
  const isWin = platform === 'win32'
  const binaryName = isWin ? 'kettu-remote-desktop.exe' : 'kettu-remote-desktop'
  const assetName = isWin
    ? `kettu-remote-desktop-win32-${arch === 'arm64' ? 'arm64' : 'x64'}.exe`
    : 'kettu-remote-desktop-darwin-universal'
  return {
    id: REMOTE_DESKTOP_PLUGIN_ID,
    name: 'Remote Desktop',
    version,
    publisher: '@kettu-labs',
    official: true,
    runtimeTier: 3,
    category: 'desktop',
    headless: false,
    streamBus: true,
    permissions: ['remote.hosts', 'remote.stream', 'desktop.control'],
    platforms: ['darwin', 'win32'],
    arches: ['arm64', 'x64'],
    binaryName,
    sizeBytes: DEFAULT_REMOTE_DESKTOP_SIZE_BYTES,
    // Placeholder digest for local dev / offline bundled testing; release channels replace it with signed SHA-256.
    sha256: '0'.repeat(64),
    urls: {
      mirror: `${DOWNLOADS_URL}/native-plugins/${encodeURIComponent(REMOTE_DESKTOP_PLUGIN_ID)}/v${encodeURIComponent(version)}/${encodeURIComponent(assetName)}`,
      github: `${PLUGINS_GITHUB_RELEASES_URL}/download/remote-desktop-v${encodeURIComponent(version)}/${encodeURIComponent(assetName)}`,
    },
    minProtocolVersion: REMOTE_DESKTOP_IPC_PROTOCOL_VERSION,
    maxProtocolVersion: REMOTE_DESKTOP_IPC_PROTOCOL_VERSION,
    signingIdentity: 'KettuAI · Team 5PY8L3B2PV',
    license: 'AGPL-3.0',
    notarized: true,
    locales: {
      en: {
        title: 'Remote Desktop',
        summary:
          'Stream this computer’s screen and control mouse and keyboard from your paired Kettu desktop, web, or mobile devices over end-to-end encryption.',
        description:
          'Hardware-accelerated native screen capture and input helper for macOS and Windows. Runs on demand only while you explicitly enable local remote desktop access, shows a non-dismissible top-of-screen indicator during every session, and disconnects instantly with a global emergency shortcut.',
      },
      'zh-CN': {
        title: '远程桌面',
        summary:
          '通过端到端加密通道，从你已配对的桌面、网页或移动设备实时查看并操控此电脑的桌面画面。',
        description:
          '面向 macOS 与 Windows 的硬件加速原生屏幕采集与键鼠控制辅助程序。仅在你本机明确开启并授权后按需启动，连接期间屏幕顶部始终显示不可隐藏的状态条，并支持全局快捷键一键断开。',
      },
    },
  }
}

/** Default permissions & security metadata for Remote Desktop. */
function remoteDesktopPermissions(
  entry: NativePluginManifestEntry,
  sha256Verified: boolean,
  platform: NodeJS.Platform,
): NativePluginPermissionInfo {
  const tccPermissions = platform === 'darwin' ? ['Screen Recording', 'Accessibility'] : []
  return {
    transport: 'stdio-json',
    tccPermissions,
    notarized: entry.notarized ?? true,
    sha256Verified,
    signingIdentity: entry.signingIdentity ?? 'KettuAI · Team 5PY8L3B2PV',
    summary:
      'Streams your displays and injects mouse and keyboard input only when explicitly enabled on this computer. Isolated in its own helper bundle with an always-visible top indicator.',
    locales: {
      en: {
        title: 'Screen capture & input control · Local opt-in required',
        description:
          'Captures displays and injects mouse and keyboard input only while enabled locally on this computer and authorized in system settings. Paired devices cannot turn it on remotely.',
      },
      'zh-CN': {
        title: '屏幕采集与键鼠控制 · 仅限本机手动开启',
        description:
          '仅在你本机明确开启并授予系统权限后才采集屏幕与注入键鼠输入；远端已配对设备无法代为开启。',
      },
    },
  }
}

/** Default "Where it shows up" rows for Remote Desktop. */
function remoteDesktopWhere(
  installed: boolean,
  enabled: boolean,
  runState: NativePluginRunState,
): NativePluginWhereDescriptor[] {
  const active = installed && enabled && runState.state === 'running'
  return [
    {
      id: 'sidebar-host-menu',
      icon: 'laptop',
      title: 'Host menu & Remote access',
      titles: {
        en: 'Host menu & Remote access',
        'zh-CN': '侧边栏主机菜单与远程访问',
      },
      description:
        'Adds an "Open Remote Desktop" action on this host for your paired desktop, web, and mobile devices.',
      descriptions: {
        en: 'Adds an "Open Remote Desktop" action on this host for your paired desktop, web, and mobile devices.',
        'zh-CN': '在已配对桌面、网页与移动设备的主机菜单和设置页中展示“打开远程桌面”入口。',
      },
      badge: installed && enabled ? 'active' : 'off',
    },
    {
      id: 'top-indicator',
      icon: 'bell',
      title: 'Top-of-screen indicator',
      titles: {
        en: 'Top-of-screen indicator',
        'zh-CN': '屏幕顶部常驻状态条',
      },
      description:
        'Always visible while any paired device is viewing or controlling this screen, with one-click Read-only and Disconnect.',
      descriptions: {
        en: 'Always visible while any paired device is viewing or controlling this screen, with one-click Read-only and Disconnect.',
        'zh-CN':
          '只要有设备正在查看或控制此屏幕，顶部便始终显示不可隐藏的状态条，可一键切换只读或断开。',
      },
      badge: active ? 'active' : 'automatic',
    },
  ]
}

/** Dynamic Island 独立发版通道的首个默认版本号（不再绑定 Kettu 主版本号）。 */
export const DEFAULT_DYNAMIC_ISLAND_VERSION = '1.0.0'

/** 生成首个官方 Tier 3 插件：Dynamic Island（macOS 灵动岛）的默认内置目录条目。 */
export function createDynamicIslandManifestEntry(
  pluginVersion: string = DEFAULT_DYNAMIC_ISLAND_VERSION,
): NativePluginManifestEntry {
  const version =
    pluginVersion && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/.test(pluginVersion)
      ? pluginVersion
      : DEFAULT_DYNAMIC_ISLAND_VERSION
  const assetName = 'kettu-island-darwin-universal'
  return {
    id: DYNAMIC_ISLAND_PLUGIN_ID,
    name: 'Dynamic Island',
    version,
    publisher: '@kettu-labs',
    official: true,
    runtimeTier: 3,
    category: 'desktop',
    headless: false,
    platforms: ['darwin'],
    arches: ['arm64', 'x64'],
    binaryName: 'kettu-island',
    sizeBytes: DEFAULT_ISLAND_SIZE_BYTES,
    // 占位零哈希仅用于开发/离线本地随包模式；线上安装与更新会由独立频道签名清单覆盖真实 SHA-256。
    sha256: '0'.repeat(64),
    urls: {
      mirror: `${DOWNLOADS_URL}/native-plugins/${encodeURIComponent(DYNAMIC_ISLAND_PLUGIN_ID)}/v${encodeURIComponent(version)}/${encodeURIComponent(assetName)}`,
      github: `${PLUGINS_GITHUB_RELEASES_URL}/download/dynamic-island-v${encodeURIComponent(version)}/${encodeURIComponent(assetName)}`,
    },
    minProtocolVersion: ISLAND_PROTOCOL,
    maxProtocolVersion: ISLAND_PROTOCOL,
    signingIdentity: 'KettuAI · Team 5PY8L3B2PV',
    license: 'AGPL-3.0',
    notarized: true,
    locales: {
      en: {
        title: 'Dynamic Island',
        summary:
          'Shows live turn progress, stuck alerts, quota warnings, and interactive approval cards right in the macOS notch or pill cutout.',
        description:
          'Native Swift HUD anchored to the macOS notch, MacBook Pro floating pill cutout, or menu bar center. Displays running turns, stuck alerts, plan limits, updates, and lets you answer permission approvals without switching windows.',
      },
      'zh-CN': {
        title: '灵动岛',
        summary:
          '在 macOS 刘海屏、药丸屏或菜单栏顶部实时展示会话进度、卡住提醒、套餐额度与交互式审批卡。',
        description:
          '基于原生 Swift 编写的 macOS 顶部刘海与药丸屏扩展。无需切换窗口即可实时查看会话状态、处理授权审批、接收更新与套餐额度提醒；卸载后自动彻底清理二进制并恢复系统通知。',
      },
    },
  }
}

/** 构造 Dynamic Island 默认的权限与安全说明。 */
function dynamicIslandPermissions(
  entry: NativePluginManifestEntry,
  sha256Verified: boolean,
): NativePluginPermissionInfo {
  return {
    transport: 'stdio-json',
    tccPermissions: [],
    notarized: entry.notarized ?? true,
    sha256Verified,
    signingIdentity: entry.signingIdentity ?? 'KettuAI · Team 5PY8L3B2PV',
    summary:
      'Receives session status and approval options only. Does not access your files, keys, or screen.',
    locales: {
      en: {
        title: 'Session summaries only · No system permissions required',
        description:
          'Receives session status and approval options only. Does not access your files, keys, or screen.',
      },
      'zh-CN': {
        title: '仅读取会话摘要 · 无需系统敏感权限',
        description: '只接收会话状态与审批选项，不读取你的本地文件、密钥或屏幕内容。',
      },
    },
  }
}

/** 构造 Dynamic Island 默认的“出现在哪”位置行。 */
function dynamicIslandWhere(
  installed: boolean,
  enabled: boolean,
  runState: NativePluginRunState,
): NativePluginWhereDescriptor[] {
  const active = installed && enabled && runState.state === 'running'
  return [
    {
      id: 'notch',
      icon: 'laptop',
      title: 'macOS Notch / Menu bar center',
      titles: {
        en: 'macOS Notch / Menu bar center',
        'zh-CN': 'macOS 刘海 / 菜单栏正中',
      },
      description: 'Collapses completely into the notch when no session needs you.',
      descriptions: {
        en: 'Collapses completely into the notch when no session needs you.',
        'zh-CN': '没有需要你处理的会话时自动缩回刘海，不遮挡菜单栏。',
      },
      badge: active ? 'active' : 'off',
    },
    {
      id: 'floating',
      icon: 'bell',
      title: 'Menu bar & floating alerts',
      titles: {
        en: 'Menu bar & floating alerts',
        'zh-CN': '菜单栏与外接屏悬浮提醒',
      },
      description: 'Falls back cleanly to menu bar center on external monitors without a notch.',
      descriptions: {
        en: 'Falls back cleanly to menu bar center on external monitors without a notch.',
        'zh-CN': '在无刘海屏幕或外接显示器上自动优雅回退至菜单栏顶部正中。',
      },
      badge: 'automatic',
    },
  ]
}

export interface ClientNativePluginHostDeps {
  /** 受管二进制与 registry.json 的根目录（通常为 `<userData>/native-plugins`）。 */
  baseDir: string
  appVersion: string
  platform?: NodeJS.Platform
  arch?: string
  /** 为 true 时进入无头守护进程模式：仅允许 `headless: true` 的原生插件，自动屏蔽桌面专属插件。 */
  headlessOnly?: boolean
  /** Tier 3 本地流总线 Unix Domain Socket 存放目录（默认 `<baseDir>/.sockets`）。 */
  socketDir?: string
  /** 当受管原生插件声明流总线能力或 `remote.stream` 权限时分配并绑定本地数据套接字。 */
  provisionDataSocket?: NativePluginDataSocketProvisioner
  route: () => DownloadRouteOptions
  /** 用于校验签名清单与条目的 Ed25519 公钥列表；默认使用 Kettu 发布公钥。 */
  keys?: readonly string[]
  fetcher?: NativePluginFetcher
  /** 返回指定原生插件在应用包/开发输出中的随包二进制路径（可选）。 */
  bundledSource?: (id: NativePluginId) => string | null
  /** 读取老版设置中是否开启了灵动岛，用于升级后无感迁移。 */
  legacyDynamicIslandEnabled?: () => boolean
  /** 初始预置目录条目（省略时默认包含官方 Dynamic Island）。 */
  initialCatalog?: readonly NativePluginManifestEntry[]
  /** 通过独立频道清单（schema v2）发版与检更新的插件 ID 列表（默认包含 Dynamic Island）。 */
  channelPluginIds?: readonly NativePluginId[]
  /** 返回宿主对指定原生插件支持的本地 IPC 协议版本（默认 Dynamic Island 为 ISLAND_PROTOCOL）。 */
  hostProtocolVersion?: (id: NativePluginId) => number | null
  /** The latest recalls of malicious plugins, or the last ones after a moment. */
  recalls?: () => Promise<PluginRecallList | null>
  /** The list this computer kept, which is read before the first component starts. */
  keptRecalls?: () => Promise<PluginRecallList | null>
  /** 仅用于无自定义 driver 的通用原生插件子进程启动器（默认使用 child_process.spawn）。 */
  spawnProcess?: NativeProcessSpawner
  log?: NativePluginLogger | Logger
  now?: () => number
  onChanged?: (snapshot: NativePluginsSnapshot) => void
  /** 通用子进程守护崩溃重拉间隔（毫秒），便于测试加速。 */
  guardRestartDelayMs?: number
  /** 通用子进程优雅退出超时（毫秒）。 */
  guardQuitWaitMs?: number
}

const PLACEHOLDER_SHA256 = '0'.repeat(64)

interface InflightPluginOperation {
  gen: number
  controller: AbortController
  promise: Promise<NativePluginRecord>
}

function createOperationAbortedError(id: NativePluginId, detail = '已取消'): Error {
  const error = new Error(`原生插件 ${id} 操作已取消（${detail}）`)
  error.name = 'AbortError'
  return error
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

/** 客户端原生插件（Tier 3）生命周期管理器。 */
export class ClientNativePluginHost {
  private readonly platform: NodeJS.Platform
  private readonly arch: string
  private readonly headlessOnly: boolean
  private readonly log: NativePluginLogger
  private readonly now: () => number
  private readonly registryPath: string

  private readonly catalog = new Map<NativePluginId, NativePluginManifestEntry>()
  /** 标记来自已验签远端清单的条目，区分开发期占位条目。 */
  private readonly signedEntries = new Set<NativePluginId>()
  private readonly stored = new Map<NativePluginId, StoredNativePluginEntry>()
  private readonly drivers = new Map<NativePluginId, NativePluginDriver>()
  private readonly driverUnsubs = new Map<NativePluginId, () => void>()
  private readonly driverSessionUnsubs = new Map<NativePluginId, () => void>()
  private readonly guards = new Map<NativePluginId, NativeProcessGuard>()
  private readonly installStates = new Map<NativePluginId, NativePluginInstallState>()
  private readonly installProgress = new Map<NativePluginId, NativePluginInstallProgress>()
  private readonly installErrors = new Map<NativePluginId, string>()
  private readonly updateErrors = new Map<NativePluginId, string>()
  private readonly inflightInstalls = new Map<NativePluginId, InflightPluginOperation>()
  private readonly inflightUninstalls = new Map<NativePluginId, Promise<NativePluginRecord>>()
  /** 单插件单调递增操作世代号，用于隔离被卸载/替换的过期 install/update/rollback。 */
  private readonly opGenerations = new Map<NativePluginId, number>()
  /** 单插件本地磁盘提交与卸载删除互斥链，不阻塞网络下载，仅串行化本地目录切换与清理。 */
  private readonly fsLocks = new Map<NativePluginId, Promise<void>>()
  private readonly checkingUpdates = new Set<NativePluginId>()
  private readonly deferredUpdates = new Set<NativePluginId>()
  private readonly lastCheckedAtMap = new Map<NativePluginId, number>()
  private readonly channelPluginIds: ReadonlySet<NativePluginId>
  private readonly listeners = new Set<(snapshot: NativePluginsSnapshot) => void>()
  /** 串行化 registry.json 的原子写入，防止并发操作竞争同一个 .tmp 临时文件。 */
  private saveQueue: Promise<void> = Promise.resolve()
  private readonly recalls: NativeRecalls

  constructor(private readonly deps: ClientNativePluginHostDeps) {
    this.platform = deps.platform ?? process.platform
    this.arch = deps.arch ?? process.arch
    this.headlessOnly = deps.headlessOnly === true
    this.log = deps.log ?? SILENT_LOGGER
    this.now = deps.now ?? (() => Date.now())
    this.registryPath = join(deps.baseDir, REGISTRY_FILE)
    this.recalls = new NativeRecalls((level, text) => this.log[level](text), deps.recalls)
    this.channelPluginIds = new Set(
      deps.channelPluginIds ??
        (this.headlessOnly ? [] : [DYNAMIC_ISLAND_PLUGIN_ID, REMOTE_DESKTOP_PLUGIN_ID]),
    )

    const defaults =
      deps.initialCatalog ??
      (this.headlessOnly
        ? []
        : [
            createDynamicIslandManifestEntry(DEFAULT_DYNAMIC_ISLAND_VERSION),
            createRemoteDesktopManifestEntry(
              DEFAULT_REMOTE_DESKTOP_VERSION,
              this.platform,
              this.arch,
            ),
          ])
    for (const entry of defaults) {
      this.catalog.set(entry.id, entry)
    }
    if (deps.onChanged) {
      this.listeners.add(deps.onChanged)
    }
  }

  /** 订阅插件列表、安装进度或运行态变更。 */
  onChanged(listener: (snapshot: NativePluginsSnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 注册或更新一条目录项（如来自已验签清单的条目）。 */
  registerEntry(entry: NativePluginManifestEntry, options?: { signed?: boolean }): void {
    this.catalog.set(entry.id, entry)
    if (options?.signed) this.signedEntries.add(entry.id)
    this.emitChanged()
  }

  /** 批量应用经 Ed25519 验签通过的发版清单。 */
  applySignedManifest(manifest: SignedReleaseManifest): void {
    const byId = new Map<NativePluginId, NativePluginManifestEntry>()
    for (const entry of manifest.plugins) {
      const picked = byId.get(entry.id)
      if (!picked || (!this.isEntryCompatible(picked) && this.isEntryCompatible(entry))) {
        byId.set(entry.id, entry)
      }
    }
    for (const entry of byId.values()) {
      this.catalog.set(entry.id, entry)
      this.signedEntries.add(entry.id)
    }
    this.emitChanged()
  }

  /** 应用经 Ed25519 验签通过的独立原生插件频道清单（schema v2），筛选当前协议兼容的最高版本。 */
  applySignedChannelManifest(
    manifest: SignedNativePluginChannelManifest,
  ): NativePluginManifestEntry | null {
    const selected = selectCompatibleChannelRelease(manifest, {
      platform: this.platform,
      arch: this.arch,
      headlessOnly: this.headlessOnly,
      hostProtocolVersion: this.hostProtocolVersionOf(manifest.pluginId),
      appVersion: this.deps.appVersion,
    })
    if (!selected) return null
    this.catalog.set(selected.id, selected)
    this.signedEntries.add(selected.id)
    this.emitChanged()
    return selected
  }

  /** 从远端双线路拉取并验签独立频道清单或传统发版清单。 */
  async refreshManifest(signal?: AbortSignal): Promise<SignedReleaseManifest> {
    const { manifest } = await fetchSignedReleaseManifest({
      kettuVersion: this.deps.appVersion,
      route: this.deps.route(),
      keys: this.deps.keys,
      platform: this.platform,
      arch: this.arch,
      fetcher: this.deps.fetcher,
      signal,
    })
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : Object.assign(new Error('原生插件清单拉取已取消'), { name: 'AbortError' })
    }
    this.applySignedManifest(manifest)
    return manifest
  }

  /**
   * 独立检查指定原生插件（或全部支持独立频道的兼容插件）的远端更新。
   * 仅拉取独立频道清单并按宿主协议兼容范围匹配，不依赖 Kettu 主版本号升级。
   */
  async checkForUpdates(id?: NativePluginId, signal?: AbortSignal): Promise<NativePluginRecord[]> {
    const targets: NativePluginId[] = id
      ? [id]
      : [...this.channelPluginIds].filter((pluginId) => {
          const entry = this.catalog.get(pluginId)
          return entry ? this.isEntryCompatible(entry) : false
        })

    for (const targetId of targets) {
      this.checkingUpdates.add(targetId)
    }
    if (targets.length > 0) this.emitChanged()

    let untrustedError: NativePluginError | null = null
    try {
      for (const targetId of targets) {
        if (signal?.aborted) {
          throw this.abortErrorForOperation(targetId, signal)
        }
        try {
          const prevLatest = this.signedEntries.has(targetId)
            ? (this.catalog.get(targetId)?.version ?? null)
            : null
          if (this.channelPluginIds.has(targetId)) {
            const { manifest } = await fetchSignedChannelManifest({
              pluginId: targetId,
              appVersion: this.deps.appVersion,
              route: this.deps.route(),
              keys: this.deps.keys,
              platform: this.platform,
              arch: this.arch,
              fetcher: this.deps.fetcher,
              signal,
            })
            if (signal?.aborted) {
              throw this.abortErrorForOperation(targetId, signal)
            }
            this.applySignedChannelManifest(manifest)
            this.lastCheckedAtMap.set(targetId, this.now())
          } else {
            await this.refreshManifest(signal)
            if (signal?.aborted) {
              throw this.abortErrorForOperation(targetId, signal)
            }
            this.lastCheckedAtMap.set(targetId, this.now())
          }
          const nextEntry = this.catalog.get(targetId)
          const nextLatest =
            nextEntry && this.signedEntries.has(targetId) ? nextEntry.version : null
          const installedVersion = this.isInstalledOnDisk(targetId)
            ? (this.stored.get(targetId)?.version ?? null)
            : null
          const stillHasUpdate = Boolean(
            installedVersion &&
            nextLatest &&
            compareNativePluginVersions(nextLatest, installedVersion) > 0,
          )
          if (!stillHasUpdate || nextLatest !== prevLatest) {
            this.updateErrors.delete(targetId)
          }
        } catch (error) {
          if (signal?.aborted) {
            throw isAbortError(error) ? error : this.abortErrorForOperation(targetId, signal)
          }
          if (error instanceof NativePluginError && error.code === 'untrusted') {
            untrustedError = error
            if (id) throw error
          }
          this.log.warn(
            `检查原生插件更新失败 (${targetId}): ${error instanceof Error ? error.message : String(error)}`,
          )
          if (id) throw error
        } finally {
          this.checkingUpdates.delete(targetId)
          this.emitChanged()
        }
      }
    } finally {
      for (const targetId of targets) {
        this.checkingUpdates.delete(targetId)
      }
      this.emitChanged()
    }
    if (untrustedError) throw untrustedError
    return this.list()
  }

  /**
   * 原地热升级已安装的原生插件到独立频道的最新兼容版本：
   * 下载验签 -> 原子落盘 -> 优雅停止旧进程 -> 切换注册表（保留上一版本） -> 重启新进程；
   * 若新进程启动阶段失败，自动回滚到上一可用版本。
   */
  async update(
    id: NativePluginId,
    onProgress?: (progress: NativePluginInstallProgress) => void,
  ): Promise<NativePluginRecord> {
    if (!isNativePluginId(id)) {
      throw new NativePluginError('invalid', `非法的原生插件 ID: ${id}`)
    }
    return this.startInflightOperation(id, (gen, signal) =>
      this.runUpdate(id, gen, signal, onProgress),
    )
  }

  /**
   * Queues or cancels a deferred update for a native plugin while active sessions are running.
   * When queued and no active session remains, triggers the update immediately.
   */
  deferUpdate(id: NativePluginId, defer = true): NativePluginRecord {
    const entry = this.requireCompatibleEntry(id)
    if (!defer || this.inflightUninstalls.has(id)) {
      this.deferredUpdates.delete(id)
      this.emitChanged()
      return this.buildRecord(entry)
    }
    const record = this.buildRecord(entry)
    if (!record.updateAvailable) {
      this.deferredUpdates.delete(id)
      this.emitChanged()
      return record
    }
    const activeCount = this.drivers.get(id)?.getActiveSession?.().count ?? 0
    if (activeCount <= 0) {
      this.deferredUpdates.delete(id)
      void this.update(id).catch((error: unknown) => {
        if (isAbortError(error)) return
        this.log.warn(
          `原生插件延迟更新立即执行失败 (${id}): ${error instanceof Error ? error.message : String(error)}`,
        )
      })
      return this.buildRecord(entry)
    }
    this.deferredUpdates.add(id)
    this.emitChanged()
    return this.buildRecord(entry)
  }

  private hostProtocolVersionOf(id: NativePluginId): number | null {
    if (this.deps.hostProtocolVersion) return this.deps.hostProtocolVersion(id)
    if (id === DYNAMIC_ISLAND_PLUGIN_ID) return ISLAND_PROTOCOL
    if (id === REMOTE_DESKTOP_PLUGIN_ID) return REMOTE_DESKTOP_IPC_PROTOCOL_VERSION
    return null
  }

  /** 注册专用原生插件驱动（例如 Dynamic Island 桥接 IslandBridge）。 */
  registerDriver(driver: NativePluginDriver): void {
    this.driverUnsubs.get(driver.id)?.()
    this.driverSessionUnsubs.get(driver.id)?.()
    this.driverSessionUnsubs.delete(driver.id)
    this.drivers.set(driver.id, driver)
    if (driver.onRunStateChange) {
      const unsub = driver.onRunStateChange(() => {
        this.emitChanged()
      })
      this.driverUnsubs.set(driver.id, unsub)
    }
    if (driver.onActiveSessionsChanged) {
      const unsub = driver.onActiveSessionsChanged((count) => {
        this.emitChanged()
        if (
          count === 0 &&
          this.deferredUpdates.has(driver.id) &&
          !this.inflightInstalls.has(driver.id) &&
          !this.inflightUninstalls.has(driver.id)
        ) {
          this.deferredUpdates.delete(driver.id)
          const current = this.get(driver.id)
          if (current?.updateAvailable) {
            void this.update(driver.id).catch((error: unknown) => {
              if (isAbortError(error)) return
              this.log.warn(
                `原生插件在会话断开后自动更新失败 (${driver.id}): ${error instanceof Error ? error.message : String(error)}`,
              )
            })
          } else {
            this.emitChanged()
          }
        }
      })
      this.driverSessionUnsubs.set(driver.id, unsub)
    }
    this.emitChanged()
  }

  /** 外部通知某个驱动运行状态变化（如 IslandBridge 状态更新）。 */
  notifyDriverStateChanged(id?: NativePluginId): void {
    if (id && !this.catalog.has(id)) return
    this.emitChanged()
  }

  /** 初始化：加载持久化注册表、探测受管磁盘二进制，执行老用户灵动岛迁移与随包受管插件自动同步。 */
  async init(): Promise<void> {
    const kept = await this.deps.keptRecalls?.()
    if (kept) this.recalls.take(kept)
    await this.loadRegistry().then(() => recoverVersions(this.deps.baseDir, this.stored))
    if (!this.headlessOnly) {
      await this.migrateLegacyDynamicIsland()
    }
    await this.syncBundledInstalledPlugins()
    await this.settleRecalls()
    // 初始化时按已安装且启用的状态同步驱动或通用进程守护。
    for (const entry of this.catalog.values()) {
      if (!this.isEntryCompatible(entry)) continue
      const state = this.stored.get(entry.id)
      if (!state) continue
      const binaryPath = this.getInstalledBinaryPath(entry.id)
      const driver = this.drivers.get(entry.id)
      const enabled = this.isEnabled(entry.id)
      if (driver) {
        await driver.sync({ installed: binaryPath !== null, enabled, binaryPath })
      } else if (enabled && binaryPath) {
        await this.ensureGuard(entry.id).start(binaryPath)
      }
    }
    this.emitChanged()
  }

  /** 返回当前操作系统、CPU 架构与运行模式兼容的所有 Tier 3 原生插件聚合记录。 */
  list(): NativePluginRecord[] {
    const out: NativePluginRecord[] = []
    for (const entry of this.catalog.values()) {
      if (!this.isEntryCompatible(entry)) continue
      out.push(this.buildRecord(entry))
    }
    return out
  }

  /** 按 ID 查询单个原生插件记录（不兼容当前平台/无头模式或不存在时返回 null）。 */
  get(id: NativePluginId): NativePluginRecord | null {
    const entry = this.catalog.get(id)
    if (!entry || !this.isEntryCompatible(entry)) return null
    return this.buildRecord(entry)
  }

  /** 判断指定原生插件是否已在受管目录内完成安装且符合当前运行模式约束。 */
  isInstalled(id: NativePluginId): boolean {
    const entry = this.catalog.get(id)
    if (!entry || !this.isEntryCompatible(entry)) return false
    return this.getInstalledBinaryPath(id) !== null
  }

  /** 判断指定原生插件是否已安装、已启用且符合当前运行模式约束。 */
  isEnabled(id: NativePluginId): boolean {
    const entry = this.catalog.get(id)
    if (!entry || !this.isEntryCompatible(entry)) return false
    const state = this.stored.get(id)
    if (!state?.installed || !state.enabled || this.recalls.stops(id, state)) return false
    return this.getInstalledBinaryPath(id) !== null
  }

  /** 判断指定已启用原生插件是否在已验签/注册条目中声明了目标权限。 */
  hasPermission(id: NativePluginId, permission: string): boolean {
    if (!this.isEnabled(id)) return false
    const entry = this.catalog.get(id)
    return Boolean(entry?.permissions?.includes(permission))
  }

  /**
   * 返回受管目录内已安装二进制的绝对路径；
   * 若插件未安装、已被用户卸载或磁盘文件缺失，严格返回 `null`。
   */
  getInstalledBinaryPath(id: NativePluginId): string | null {
    const state = this.stored.get(id)
    if (!state?.installed || !state.version || !state.binaryName) return null
    try {
      const candidate = pluginBinaryPath(this.deps.baseDir, id, state.version, state.binaryName)
      return existsSync(candidate) ? candidate : null
    } catch {
      return null
    }
  }

  /**
   * 安装（或重新安装）指定的客户端原生插件。
   * A recalled one is refused unless `acceptRecall` is the recall the user said yes to.
   */
  async install(
    id: NativePluginId,
    onProgress?: (progress: NativePluginInstallProgress) => void,
    acceptRecall?: string,
  ): Promise<NativePluginRecord> {
    if (!isNativePluginId(id)) {
      throw new NativePluginError('invalid', `非法的原生插件 ID: ${id}`)
    }
    return this.startInflightOperation(id, (gen, signal) =>
      this.runInstall(id, gen, signal, onProgress, acceptRecall),
    )
  }

  /** Stops every component the recalls name, and turns on again those they no longer name. */
  async applyRecalls(list: PluginRecallList): Promise<void> {
    this.recalls.take(list)
    await this.settleRecalls()
  }

  private async settleRecalls(): Promise<void> {
    // Side by side, so that one that fails or takes long holds up no other.
    await Promise.all([...this.stored.keys()].map((id) => this.settleRecall(id)))
  }

  /** Takes the component's lock, so it is never called from inside it. */
  private async settleRecall(id: NativePluginId, started = false): Promise<void> {
    const entry = (): StoredNativePluginEntry | null => {
      const state = this.stored.get(id)
      return state?.installed && !this.inflightUninstalls.has(id) ? state : null
    }
    const steps = {
      locked: <T>(settle: () => Promise<T>) => this.withPluginFsLock(id, settle),
      entry,
      save: (patch: NativeRecallPatch) => this.saveRegistry(entry(), patch),
      stop: () => this.stopRecalled(id),
      start: () => this.run(id),
    }
    if (await this.recalls.apply(id, steps, started)) this.emitChanged()
  }

  private async stopRecalled(id: NativePluginId): Promise<void> {
    const driver = this.drivers.get(id)
    if (!driver) return stopInTime(() => this.guards.get(id)?.stop())
    try {
      const binaryPath = this.getInstalledBinaryPath(id)
      await stopInTime(() => driver.sync({ installed: true, enabled: false, binaryPath }))
    } catch (error) {
      this.log.warn(`Could not turn off the recalled native plugin ${id}, ending it`, error)
      await stopInTime(() => driver.stop())
    } finally {
      await stopInTime(() => driver.recalled?.())
    }
  }

  /**
   * 彻底卸载原生插件：
   * 1. 递增操作世代号、清空延迟更新队列并中止该插件在途的 install / update；
   * 2. 先向子进程发送优雅退出信号并等待彻底退出；
   * 3. 递归删除 `<baseDir>/<id>` 下的全部版本二进制与缓存；
   * 4. 清理本地已安装状态并标记 `uninstalledByUser: true`；
   * 5. 通知驱动同步（例如让 Dynamic Island 停用并自动恢复系统通知兜底）。
   */
  async uninstall(id: NativePluginId): Promise<NativePluginRecord> {
    const entry = this.requireCompatibleEntry(id)

    this.nextOperationGeneration(id)
    this.cancelInflightInstall(id, '插件已卸载')
    this.deferredUpdates.delete(id)

    const existingUninstall = this.inflightUninstalls.get(id)
    if (existingUninstall) {
      return existingUninstall
    }

    const task = this.runUninstall(id, entry).finally(() => {
      if (this.inflightUninstalls.get(id) === task) {
        this.inflightUninstalls.delete(id)
      }
    })
    this.inflightUninstalls.set(id, task)
    return task
  }

  private async runUninstall(
    id: NativePluginId,
    entry: NativePluginManifestEntry,
  ): Promise<NativePluginRecord> {
    this.installStates.set(id, 'not-installed')
    this.installProgress.delete(id)
    this.installErrors.delete(id)
    this.updateErrors.delete(id)
    this.deferredUpdates.delete(id)

    // 先停止驱动或通用子进程，确保卸载时不会残留孤儿进程或文件句柄。
    const driver = this.drivers.get(id)
    if (driver) await stopInTime(() => driver.stop())
    const guard = this.guards.get(id)
    if (guard) {
      await stopInTime(() => guard.stop())
      if (this.guards.get(id) === guard) {
        this.guards.delete(id)
      }
    }

    // 递归清理受管目录中该插件的全部版本二进制与缓存，并与磁盘提交阶段串行化防止过期写入复活。
    await this.withPluginFsLock(id, async () => {
      await rm(pluginRootDir(this.deps.baseDir, id), { recursive: true, force: true })

      const prev = this.stored.get(id) ?? emptyStoredEntry()
      const next: StoredNativePluginEntry = {
        ...emptyStoredEntry(),
        migratedLegacy: prev.migratedLegacy,
        uninstalledByUser: true,
        updatedAt: this.now(),
      }
      this.stored.set(id, next)
      this.installStates.set(id, 'not-installed')
      this.installProgress.delete(id)
      this.installErrors.delete(id)
      this.updateErrors.delete(id)
      this.deferredUpdates.delete(id)
      await this.saveRegistry()
    })

    if (driver) {
      await driver.onUninstall?.()
      await driver.sync({ installed: false, enabled: false, binaryPath: null })
    }
    this.emitChanged()
    return this.buildRecord(entry)
  }

  /**
   * 启用或关闭已安装的客户端原生插件。
   * A recalled one is turned on only with `acceptRecall`, the recall the user said yes to.
   */
  async setEnabled(
    id: NativePluginId,
    enabled: boolean,
    acceptRecall?: string,
  ): Promise<NativePluginRecord> {
    const entry = this.requireCompatibleEntry(id)
    if (enabled && this.stored.get(id)?.installed) await this.recalls.fresh()
    await this.withPluginFsLock(id, async () => {
      const state = this.stored.get(id)
      const agreed = enabled && state?.installed ? this.recalls.agree(id, state, acceptRecall) : {}
      if (enabled && !this.getInstalledBinaryPath(id)) {
        throw new NativePluginError('not_found', `原生插件 ${id} 尚未安装，无法启用`)
      }
      if (state) await this.saveRegistry(state, { ...agreed, enabled })
    })
    if (this.getInstalledBinaryPath(id)) await this.run(id)
    this.emitChanged()
    return this.buildRecord(entry)
  }

  /** Starts or stops the program as its entry says by now. */
  private async run(id: NativePluginId): Promise<void> {
    const binaryPath = this.getInstalledBinaryPath(id)
    const enabled = this.isEnabled(id) && !this.inflightUninstalls.has(id)
    const driver = this.drivers.get(id)
    if (driver) await driver.sync({ installed: binaryPath !== null, enabled, binaryPath })
    else if (enabled && binaryPath) await this.ensureGuard(id).start(binaryPath)
    else await this.guards.get(id)?.stop()
    if (enabled) await this.settleRecall(id, true)
    else this.recalls.stopped(id)
  }

  /** 手动重启已安装的客户端原生插件（清除崩溃熔断状态并重新拉起）。 */
  async restart(id: NativePluginId): Promise<NativePluginRecord> {
    const entry = this.requireCompatibleEntry(id)
    if (this.stored.get(id)?.installed) await this.recalls.fresh()
    const binaryPath = await this.withPluginFsLock(id, async () => {
      const state = this.stored.get(id)
      const installed = this.getInstalledBinaryPath(id)
      if (!state?.installed || !installed) {
        throw new NativePluginError('not_found', `原生插件 ${id} 尚未安装，无法重启`)
      }
      const agreed = this.recalls.agree(id, state)
      if (!state.enabled) await this.saveRegistry(state, { ...agreed, enabled: true })
      return installed
    })

    if (this.isEnabled(id) && !this.inflightUninstalls.has(id)) {
      const driver = this.drivers.get(id)
      if (driver) await driver.restart({ installed: true, enabled: true, binaryPath })
      else await this.ensureGuard(id).restart(binaryPath)
    }
    await this.settleRecall(id, true)
    this.emitChanged()
    return this.buildRecord(entry)
  }

  /** 回滚到上一个保留的可用版本并重新拉起。 */
  async rollback(id: NativePluginId): Promise<NativePluginRecord> {
    const entry = this.requireCompatibleEntry(id)
    const startGen = this.currentOperationGeneration(id)
    const state = this.stored.get(id)
    if (!state?.installed || !state.previousVersion || !state.previousBinaryName) {
      throw new NativePluginError('not_found', `原生插件 ${id} 没有可回滚的历史版本`)
    }
    const before = { version: state.previousVersion, sha256: state.previousSha256 }
    await this.recalls.refuse(id, before, state.recallsAccepted)

    const driver = this.drivers.get(id)
    if (driver) await driver.stop()
    const guard = this.guards.get(id)
    if (guard) await guard.stop()

    if (!this.isOperationCurrent(id, startGen)) {
      throw createOperationAbortedError(id, '插件已卸载')
    }

    const rolled = await rollbackNativePluginVersion({
      baseDir: this.deps.baseDir,
      pluginId: id,
      previousVersion: state.previousVersion,
      binaryName: state.previousBinaryName,
      expectedSha256: state.previousSha256,
      expectedSizeBytes: state.previousSizeBytes,
    })

    let shouldRestart = false
    await this.withPluginFsLock(id, async () => {
      if (!this.isOperationCurrent(id, startGen)) {
        throw createOperationAbortedError(id, '插件已卸载')
      }
      const current = this.stored.get(id)
      if (!current?.installed || !current.previousVersion || !current.previousBinaryName) {
        throw createOperationAbortedError(id, '插件已卸载')
      }
      const oldCurrentVersion = current.version
      const oldCurrentBinary = current.binaryName
      const oldCurrentSha = current.sha256
      const oldCurrentSize = current.sizeBytes

      current.version = rolled.version
      current.binaryName = current.previousBinaryName
      current.sha256 = rolled.sha256
      current.sizeBytes = rolled.sizeBytes
      current.previousVersion = oldCurrentVersion
      current.previousBinaryName = oldCurrentBinary
      current.previousSha256 = oldCurrentSha
      current.previousSizeBytes = oldCurrentSize
      current.updatedAt = this.now()
      current.rolledBack = true
      this.installStates.set(id, 'installed')
      this.installProgress.delete(id)
      this.installErrors.delete(id)
      this.updateErrors.delete(id)
      this.deferredUpdates.delete(id)
      shouldRestart = current.enabled
      await this.saveRegistry()
    })

    if (!this.isOperationCurrent(id, startGen)) {
      throw createOperationAbortedError(id, '插件已卸载')
    }

    if (shouldRestart && this.isEnabled(id)) {
      if (driver) {
        await driver.restart({ installed: true, enabled: true, binaryPath: rolled.binaryPath })
      } else {
        await this.ensureGuard(id).restart(rolled.binaryPath)
      }
      if (!this.isOperationCurrent(id, startGen)) {
        await this.cleanupSupersededActivation(id, driver)
        throw createOperationAbortedError(id, '插件已卸载')
      }
    }
    // The version before may be one the recall does not name.
    await this.settleRecall(id, shouldRestart)
    this.emitChanged()
    return this.buildRecord(entry)
  }

  /** 退出应用时有序停止所有由通用守护管理的子进程。 */
  async dispose(): Promise<void> {
    for (const id of [...this.inflightInstalls.keys()]) {
      this.nextOperationGeneration(id)
      this.cancelInflightInstall(id, '宿主已释放')
    }
    this.deferredUpdates.clear()
    for (const unsub of this.driverUnsubs.values()) unsub()
    this.driverUnsubs.clear()
    for (const unsub of this.driverSessionUnsubs.values()) unsub()
    this.driverSessionUnsubs.clear()
    await Promise.all([...this.guards.values()].map((guard) => guard.stop()))
    this.guards.clear()
  }

  /** 生成推送快照。 */
  snapshot(progress: NativePluginInstallProgress | null = null): NativePluginsSnapshot {
    return {
      plugins: this.list(),
      progress,
    }
  }

  private currentOperationGeneration(id: NativePluginId): number {
    return this.opGenerations.get(id) ?? 0
  }

  private nextOperationGeneration(id: NativePluginId): number {
    const next = this.currentOperationGeneration(id) + 1
    this.opGenerations.set(id, next)
    return next
  }

  private isOperationCurrent(id: NativePluginId, gen: number, signal?: AbortSignal): boolean {
    if (signal?.aborted) return false
    return this.currentOperationGeneration(id) === gen
  }

  private abortErrorForOperation(id: NativePluginId, signal?: AbortSignal): Error {
    const reason = signal?.reason
    if (reason instanceof Error) return reason
    return createOperationAbortedError(id)
  }

  private assertOperationCurrent(id: NativePluginId, gen: number, signal: AbortSignal): void {
    if (!this.isOperationCurrent(id, gen, signal)) {
      throw this.abortErrorForOperation(id, signal)
    }
  }

  private startInflightOperation(
    id: NativePluginId,
    run: (gen: number, signal: AbortSignal) => Promise<NativePluginRecord>,
  ): Promise<NativePluginRecord> {
    const existing = this.inflightInstalls.get(id)
    if (existing) return existing.promise

    const gen = this.nextOperationGeneration(id)
    const controller = new AbortController()
    const task = run(gen, controller.signal).finally(() => {
      if (this.inflightInstalls.get(id)?.gen === gen) {
        this.inflightInstalls.delete(id)
      }
    })
    this.inflightInstalls.set(id, { gen, controller, promise: task })
    return task
  }

  private cancelInflightInstall(id: NativePluginId, reason: string): void {
    const inflight = this.inflightInstalls.get(id)
    if (!inflight) return
    this.inflightInstalls.delete(id)
    if (!inflight.controller.signal.aborted) {
      inflight.controller.abort(createOperationAbortedError(id, reason))
    }
  }

  private withPluginFsLock<T>(id: NativePluginId, fn: () => Promise<T>): Promise<T> {
    const previous = this.fsLocks.get(id) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(
      () => gate,
      () => gate,
    )
    this.fsLocks.set(id, tail)
    const run = async (): Promise<T> => {
      await previous.catch(() => {})
      try {
        return await fn()
      } finally {
        release()
        if (this.fsLocks.get(id) === tail) {
          this.fsLocks.delete(id)
        }
      }
    }
    return run()
  }

  private async cleanupSupersededActivation(
    id: NativePluginId,
    driver: NativePluginDriver | undefined,
  ): Promise<void> {
    const pendingUninstall = this.inflightUninstalls.get(id)
    if (pendingUninstall) {
      await pendingUninstall.catch(() => {})
    }
    if (this.stored.get(id)?.installed || this.inflightInstalls.has(id)) return
    if (driver) {
      await driver.stop()
      await driver.sync({ installed: false, enabled: false, binaryPath: null })
    }
    const guard = this.guards.get(id)
    if (guard) {
      await guard.stop()
      if (this.guards.get(id) === guard) {
        this.guards.delete(id)
      }
    }
  }

  private async runInstall(
    id: NativePluginId,
    gen: number,
    signal: AbortSignal,
    onProgress?: (progress: NativePluginInstallProgress) => void,
    acceptRecall?: string,
  ): Promise<NativePluginRecord> {
    let entry = this.requireCompatibleEntry(id)
    const pendingUninstall = this.inflightUninstalls.get(id)
    if (pendingUninstall) {
      await pendingUninstall.catch(() => {})
    }
    this.assertOperationCurrent(id, gen, signal)

    const prev = this.stored.get(id)
    const accepted = [...(prev?.recallsAccepted ?? []), ...(acceptRecall ? [acceptRecall] : [])]

    this.installStates.set(id, 'downloading')
    this.installErrors.delete(id)
    this.updateErrors.delete(id)
    const initialProgress: NativePluginInstallProgress = {
      id,
      stage: 'downloading',
      receivedBytes: 0,
      totalBytes: entry.sizeBytes,
      percent: 0,
    }
    this.installProgress.set(id, initialProgress)
    onProgress?.(initialProgress)
    this.emitChanged(initialProgress)

    // 如果当前条目仍是未签名的内置占位条目，优先拉取独立频道清单（对独立频道插件），否则拉取传统发版清单。
    let manifestError: unknown = null
    if (!this.signedEntries.has(id) && entry.sha256 === PLACEHOLDER_SHA256) {
      try {
        if (this.channelPluginIds.has(id)) {
          const { manifest } = await fetchSignedChannelManifest({
            pluginId: id,
            appVersion: this.deps.appVersion,
            route: this.deps.route(),
            keys: this.deps.keys,
            platform: this.platform,
            arch: this.arch,
            fetcher: this.deps.fetcher,
            signal,
          })
          this.assertOperationCurrent(id, gen, signal)
          this.applySignedChannelManifest(manifest)
        } else {
          await this.refreshManifest(signal)
          this.assertOperationCurrent(id, gen, signal)
        }
        entry = this.requireCompatibleEntry(id)
      } catch (error) {
        if (!this.isOperationCurrent(id, gen, signal)) {
          throw isAbortError(error) ? error : this.abortErrorForOperation(id, signal)
        }
        // 如果连网拉清单时遇到签名篡改（untrusted），必须严格拒绝，禁止降级到本地随包掩盖风险！
        if (error instanceof NativePluginError && error.code === 'untrusted') {
          this.markInstallError(id, error.message)
          throw error
        }
        manifestError = error
        // 独立频道拉取失败时，若为老版本过渡期，再尝试回退一次传统发版清单；均失败后由下方检查本地随包。
        if (this.channelPluginIds.has(id)) {
          try {
            await this.refreshManifest(signal)
            this.assertOperationCurrent(id, gen, signal)
            entry = this.requireCompatibleEntry(id)
            manifestError = null
          } catch (legacyError) {
            if (!this.isOperationCurrent(id, gen, signal)) {
              throw isAbortError(legacyError)
                ? legacyError
                : this.abortErrorForOperation(id, signal)
            }
            if (legacyError instanceof NativePluginError && legacyError.code === 'untrusted') {
              this.markInstallError(id, legacyError.message)
              throw legacyError
            }
          }
        }
        if (manifestError) {
          this.log.info(
            `未获取到远端原生插件清单，尝试使用本地随包来源 (${id}): ${manifestError instanceof Error ? manifestError.message : String(manifestError)}`,
          )
        }
      }
    }

    this.assertOperationCurrent(id, gen, signal)

    const bundledSourcePath =
      this.deps.bundledSource?.(id) ??
      (id === REMOTE_DESKTOP_PLUGIN_ID ? resolveRemoteDesktopDevBinary() : null)
    const isPlaceholderDigest = !this.signedEntries.has(id) && entry.sha256 === PLACEHOLDER_SHA256
    const hasReadableBundled = Boolean(bundledSourcePath && (await canReadFile(bundledSourcePath)))
    this.assertOperationCurrent(id, gen, signal)
    // Without a signed digest a download could only fail its check, so it is not made at all.
    if (isPlaceholderDigest && !hasReadableBundled) {
      const error =
        manifestError instanceof NativePluginError
          ? manifestError
          : new NativePluginError(
              'not_found',
              `No signed download of ${id} for this version`,
              manifestError ?? undefined,
            )
      this.markInstallError(id, error.message)
      throw error
    }

    try {
      await this.recalls.refuse(id, entry, accepted)
      this.assertOperationCurrent(id, gen, signal)
      const installed = await installNativePluginBinary(entry, {
        baseDir: this.deps.baseDir,
        route: this.deps.route(),
        appVersion: this.deps.appVersion,
        platform: this.platform,
        arch: this.arch,
        keys: this.deps.keys,
        keepPreviousVersion:
          prev?.installed && prev.version && prev.version !== entry.version ? prev.version : null,
        bundledSourcePath,
        trustBundledDigest: isPlaceholderDigest,
        preferBundled: isPlaceholderDigest,
        fetcher: this.deps.fetcher,
        signal,
        withCommitLock: (commit) =>
          this.withPluginFsLock(id, async () => {
            this.assertOperationCurrent(id, gen, signal)
            return commit()
          }),
        onProgress: (progress) => {
          if (!this.isOperationCurrent(id, gen, signal)) return
          this.installStates.set(id, progress.stage)
          this.installProgress.set(id, progress)
          onProgress?.(progress)
          this.emitChanged(progress)
        },
      })

      await this.withPluginFsLock(id, async () => {
        this.assertOperationCurrent(id, gen, signal)
        const now = this.now()
        const hasPrev = Boolean(
          prev?.installed && prev.version && prev.version !== installed.version,
        )
        const next: StoredNativePluginEntry = {
          installed: true,
          enabled: true,
          version: installed.version,
          binaryName: entry.binaryName,
          sha256: installed.sha256,
          sizeBytes: installed.sizeBytes,
          previousVersion: hasPrev ? (prev?.version ?? null) : (prev?.previousVersion ?? null),
          previousBinaryName: hasPrev
            ? (prev?.binaryName ?? null)
            : (prev?.previousBinaryName ?? null),
          previousSha256: hasPrev ? (prev?.sha256 ?? null) : (prev?.previousSha256 ?? null),
          previousSizeBytes: hasPrev
            ? (prev?.sizeBytes ?? null)
            : (prev?.previousSizeBytes ?? null),
          installedAt: prev?.installedAt ?? now,
          updatedAt: now,
          migratedLegacy: prev?.migratedLegacy,
          uninstalledByUser: false,
          rolledBack: false,
          ...(accepted.length > 0 ? { recallsAccepted: [...new Set(accepted)] } : {}),
        }
        this.stored.set(id, next)
        this.installStates.set(id, 'installed')
        this.installProgress.delete(id)
        this.installErrors.delete(id)
        this.updateErrors.delete(id)
        await this.saveRegistry()
      })

      this.assertOperationCurrent(id, gen, signal)

      // A recall may have come during the download.
      const driver = this.drivers.get(id)
      if (this.isEnabled(id)) {
        const { binaryPath } = installed
        if (driver) await driver.sync({ installed: true, enabled: true, binaryPath })
        else await this.ensureGuard(id).start(binaryPath)
      }

      if (!this.isOperationCurrent(id, gen, signal)) {
        await this.cleanupSupersededActivation(id, driver)
        throw this.abortErrorForOperation(id, signal)
      }
      await this.settleRecall(id, true)

      this.emitChanged()
      return this.buildRecord(entry)
    } catch (error) {
      if (!this.isOperationCurrent(id, gen, signal)) {
        throw isAbortError(error) ? error : this.abortErrorForOperation(id, signal)
      }
      const message = error instanceof Error ? error.message : String(error)
      this.markInstallError(id, message)
      throw error
    }
  }

  private async runUpdate(
    id: NativePluginId,
    gen: number,
    signal: AbortSignal,
    onProgress?: (progress: NativePluginInstallProgress) => void,
  ): Promise<NativePluginRecord> {
    let entry = this.requireCompatibleEntry(id)
    const pendingUninstall = this.inflightUninstalls.get(id)
    if (pendingUninstall) {
      await pendingUninstall.catch(() => {})
    }
    this.assertOperationCurrent(id, gen, signal)

    const prev = this.stored.get(id)
    if (!prev?.installed || !prev.version) {
      return this.runInstall(id, gen, signal, onProgress)
    }

    try {
      // 若尚未获取签名频道清单，先拉取最新频道清单以拿到真实摘要与新版本号。
      if (!this.signedEntries.has(id) || entry.sha256 === PLACEHOLDER_SHA256) {
        await this.checkForUpdates(id, signal)
        this.assertOperationCurrent(id, gen, signal)
        entry = this.requireCompatibleEntry(id)
      }

      if (compareNativePluginVersions(entry.version, prev.version) <= 0) {
        this.deferredUpdates.delete(id)
        this.installErrors.delete(id)
        this.updateErrors.delete(id)
        if (this.installStates.get(id) === 'error') {
          this.installStates.delete(id)
        }
        this.emitChanged()
        return this.buildRecord(entry)
      }

      this.deferredUpdates.delete(id)
      await this.recalls.refuse(id, entry, prev.recallsAccepted)
      this.assertOperationCurrent(id, gen, signal)
      this.installStates.set(id, 'downloading')
      this.installErrors.delete(id)
      this.updateErrors.delete(id)
      const initialProgress: NativePluginInstallProgress = {
        id,
        stage: 'downloading',
        receivedBytes: 0,
        totalBytes: entry.sizeBytes,
        percent: 0,
      }
      this.installProgress.set(id, initialProgress)
      onProgress?.(initialProgress)
      this.emitChanged(initialProgress)

      const installed = await installNativePluginBinary(entry, {
        baseDir: this.deps.baseDir,
        route: this.deps.route(),
        appVersion: this.deps.appVersion,
        platform: this.platform,
        arch: this.arch,
        keys: this.deps.keys,
        keepPreviousVersion: prev.version,
        bundledSourcePath: null,
        trustBundledDigest: false,
        preferBundled: false,
        fetcher: this.deps.fetcher,
        signal,
        withCommitLock: (commit) =>
          this.withPluginFsLock(id, async () => {
            this.assertOperationCurrent(id, gen, signal)
            return commit()
          }),
        onProgress: (progress) => {
          if (!this.isOperationCurrent(id, gen, signal)) return
          this.installStates.set(id, progress.stage)
          this.installProgress.set(id, progress)
          onProgress?.(progress)
          this.emitChanged(progress)
        },
      })

      this.assertOperationCurrent(id, gen, signal)

      const driver = this.drivers.get(id)
      const guard = this.guards.get(id)
      if (driver) await driver.stop()
      else if (guard) await guard.stop()

      let nextEnabled = prev.enabled
      await this.withPluginFsLock(id, async () => {
        this.assertOperationCurrent(id, gen, signal)
        const now = this.now()
        const next: StoredNativePluginEntry = {
          ...nativeRecallFields(prev),
          installed: true,
          enabled: prev.enabled,
          version: installed.version,
          binaryName: entry.binaryName,
          sha256: installed.sha256,
          sizeBytes: installed.sizeBytes,
          previousVersion: prev.version,
          previousBinaryName: prev.binaryName,
          previousSha256: prev.sha256,
          previousSizeBytes: prev.sizeBytes,
          installedAt: prev.installedAt ?? now,
          updatedAt: now,
          migratedLegacy: prev.migratedLegacy,
          uninstalledByUser: false,
          rolledBack: false,
        }
        nextEnabled = next.enabled
        this.stored.set(id, next)
        this.installStates.set(id, 'installed')
        this.installProgress.delete(id)
        this.installErrors.delete(id)
        this.updateErrors.delete(id)
        await this.saveRegistry()
      })

      this.assertOperationCurrent(id, gen, signal)

      if (nextEnabled && this.isEnabled(id)) {
        try {
          if (driver) {
            await driver.restart({
              installed: true,
              enabled: true,
              binaryPath: installed.binaryPath,
            })
          } else {
            await this.ensureGuard(id).restart(installed.binaryPath)
          }
        } catch (startError) {
          if (!this.isOperationCurrent(id, gen, signal)) {
            throw this.abortErrorForOperation(id, signal)
          }
          this.log.error(
            `原生插件 ${id} 升级到 ${installed.version} 后启动失败，自动回滚到 ${prev.version}: ${startError instanceof Error ? startError.message : String(startError)}`,
          )
          await this.rollback(id)
          throw startError
        }
        if (!this.isOperationCurrent(id, gen, signal)) {
          await this.cleanupSupersededActivation(id, driver)
          throw this.abortErrorForOperation(id, signal)
        }
      }
      // A version the recall does not name lets go of a component the one before kept off.
      await this.settleRecall(id, nextEnabled)

      this.emitChanged()
      return this.buildRecord(entry)
    } catch (error) {
      if (!this.isOperationCurrent(id, gen, signal)) {
        throw isAbortError(error) ? error : this.abortErrorForOperation(id, signal)
      }
      const message = error instanceof Error ? error.message : String(error)
      this.markUpdateError(id, message)
      throw error
    }
  }

  /**
   * 首次升级老用户无感迁移：
   * 若在 macOS 上、旧版设置开启了灵动岛、本机存在随包 `kettu-island` 且用户未主动卸载过，
   * 自动将随包二进制复制装入受管目录并标记已安装，老用户升级后零感知继续可用。
   */
  private async migrateLegacyDynamicIsland(): Promise<void> {
    if (this.platform !== 'darwin') return
    const entry = this.catalog.get(DYNAMIC_ISLAND_PLUGIN_ID)
    if (!entry) return
    const current = this.stored.get(DYNAMIC_ISLAND_PLUGIN_ID)
    if (current?.uninstalledByUser || current?.installed) return
    if (!this.deps.legacyDynamicIslandEnabled?.()) return

    const bundled = this.deps.bundledSource?.(DYNAMIC_ISLAND_PLUGIN_ID) ?? null
    if (!bundled) return
    try {
      await access(bundled, fsConstants.R_OK)
      const info = await stat(bundled)
      if (!info.isFile() || info.size <= 0) return
    } catch {
      return
    }

    try {
      const installed = await installNativePluginBinary(entry, {
        baseDir: this.deps.baseDir,
        route: this.deps.route(),
        appVersion: this.deps.appVersion,
        platform: this.platform,
        arch: this.arch,
        bundledSourcePath: bundled,
        trustBundledDigest: !this.signedEntries.has(DYNAMIC_ISLAND_PLUGIN_ID),
        preferBundled: true,
      })
      const now = this.now()
      this.stored.set(DYNAMIC_ISLAND_PLUGIN_ID, {
        ...emptyStoredEntry(),
        installed: true,
        enabled: true,
        version: installed.version,
        binaryName: entry.binaryName,
        sha256: installed.sha256,
        sizeBytes: installed.sizeBytes,
        installedAt: now,
        updatedAt: now,
        migratedLegacy: true,
        uninstalledByUser: false,
      })
      await this.saveRegistry()
      this.log.info('已平滑迁移老用户的灵动岛至客户端原生插件受管目录')
    } catch (error) {
      this.log.warn(
        `迁移老用户灵动岛失败: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  /**
   * 随 App 升级自动同步已安装的随包原生插件（如 `sh.kettu.dynamic-island`）：
   * - 严格尊重 `uninstalledByUser` 与未安装状态，绝不偷偷重装；
   * - 尊重显式回滚（`state.previousVersion === entry.version` 时不再覆盖回滚目标）；
   * - 当应用版本变更、受管二进制缺失或同版本随包二进制摘要变化时，通过原子暂存/切换更新受管目录，
   *   保留 `previousVersion` 用于回滚，并原子写入 `registry.json`；
   * - 同步失败时保持现有版本完好，回退启动旧版受管二进制。
   */
  private async syncBundledInstalledPlugins(): Promise<void> {
    for (const entry of this.catalog.values()) {
      if (!this.isEntryCompatible(entry)) continue
      const state = this.stored.get(entry.id)
      if (!state?.installed || state.uninstalledByUser) continue

      const bundled = this.deps.bundledSource?.(entry.id) ?? null
      if (!bundled) continue
      try {
        await access(bundled, fsConstants.R_OK)
        const info = await stat(bundled)
        if (!info.isFile() || info.size <= 0) continue
      } catch {
        continue
      }

      const versionChanged = state.version !== entry.version
      if (
        versionChanged &&
        state.version &&
        compareNativePluginVersions(state.version, entry.version) > 0
      ) {
        // 已独立升级到高于随包版本的插件绝不降级覆盖。
        continue
      }
      if (versionChanged && state.previousVersion === entry.version) {
        // 用户已显式从此版本回滚至旧版，保持回滚选择直到下次版本推进。
        continue
      }

      const currentBinaryPath = this.getInstalledBinaryPath(entry.id)
      if (!versionChanged && currentBinaryPath && state.binaryName === entry.binaryName) {
        try {
          const bundledHash = await hashFileSha256(bundled)
          if (state.sha256 && state.sha256.toLowerCase() === bundledHash.sha256.toLowerCase()) {
            continue
          }
        } catch {
          continue
        }
      }

      const trustBundledDigest =
        !this.signedEntries.has(entry.id) && entry.sha256 === PLACEHOLDER_SHA256
      const keepPreviousVersion =
        versionChanged && state.version ? state.version : state.previousVersion
      try {
        const installed = await installNativePluginBinary(entry, {
          baseDir: this.deps.baseDir,
          route: this.deps.route(),
          appVersion: this.deps.appVersion,
          platform: this.platform,
          arch: this.arch,
          keys: this.deps.keys,
          keepPreviousVersion,
          bundledSourcePath: bundled,
          trustBundledDigest,
          preferBundled: true,
          // 启动阶段随包同步仅允许本地随包来源，禁止因异常意外回退至网络下载阻塞启动。
          fetcher: async () => {
            throw new NativePluginError('network', 'bundled sync is offline-only')
          },
        })
        const now = this.now()
        const preservePrev = Boolean(versionChanged && state.version)
        const next: StoredNativePluginEntry = {
          ...state,
          installed: true,
          enabled: state.enabled,
          version: installed.version,
          binaryName: entry.binaryName,
          sha256: installed.sha256,
          sizeBytes: installed.sizeBytes,
          previousVersion: preservePrev ? state.version : state.previousVersion,
          previousBinaryName: preservePrev ? state.binaryName : state.previousBinaryName,
          previousSha256: preservePrev ? state.sha256 : state.previousSha256,
          previousSizeBytes: preservePrev ? state.sizeBytes : state.previousSizeBytes,
          installedAt: state.installedAt ?? now,
          updatedAt: now,
          uninstalledByUser: false,
          rolledBack: false,
        }
        this.stored.set(entry.id, next)
        this.installStates.set(entry.id, 'installed')
        this.installErrors.delete(entry.id)
        this.updateErrors.delete(entry.id)
        await this.saveRegistry()
        this.log.info(
          `已随应用版本同步受管原生插件 ${entry.id}: ${state.version ?? 'unknown'} -> ${installed.version}`,
        )
      } catch (error) {
        this.log.warn(
          `随应用版本同步原生插件 ${entry.id} 失败，继续保留现有版本 (${state.version ?? 'unknown'}): ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
  }

  private ensureGuard(id: NativePluginId): NativeProcessGuard {
    let guard = this.guards.get(id)
    if (!guard) {
      const baseSpawn = this.deps.spawnProcess ?? spawnManagedNativeProcess
      const spawnForPlugin: NativeProcessSpawner =
        id === REMOTE_DESKTOP_PLUGIN_ID && this.platform === 'darwin'
          ? async (binaryPath, env) => {
              const version = this.stored.get(id)?.version ?? this.catalog.get(id)?.version
              const helper = await materializeRemoteDesktopHelperApp(binaryPath, {
                version,
                platform: this.platform,
              })
              return baseSpawn(helper.executablePath, env)
            }
          : baseSpawn
      guard = new NativeProcessGuard({
        id,
        platform: this.platform,
        spawnProcess: spawnForPlugin,
        prepareLaunch: () => this.prepareGuardLaunch(id),
        log: this.log,
        now: this.now,
        restartDelayMs: this.deps.guardRestartDelayMs,
        quitWaitMs: this.deps.guardQuitWaitMs,
        onStateChange: () => {
          this.emitChanged()
        },
        onAutoDisabled: () => {
          // 1 分钟内连续崩溃 3 次时同步落盘自动停用标记，避免重启后无限崩溃循环。
          const state = this.stored.get(id)
          if (state && state.enabled) {
            state.enabled = false
            state.updatedAt = this.now()
            void this.saveRegistry()
          }
          this.emitChanged()
        },
      })
      this.guards.set(id, guard)
    }
    return guard
  }

  /**
   * 为声明流总线能力或 `remote.stream` 权限的受管原生插件准备单次启动租约：
   * 分配独立 0600 Unix Socket / Windows Named Pipe 路径与随机 32 字节一次性令牌，
   * 并仅通过初始 stdio JSON 握手帧下发，绝不写入子进程环境变量或命令行参数。
   */
  private async prepareGuardLaunch(id: NativePluginId): Promise<NativePluginLaunchPrep | null> {
    const entry = this.catalog.get(id)
    if (!entry || !nativePluginUsesStreamBus(entry)) return null

    const socketPath = allocateNativePluginDataSocketPath({
      platform: this.platform,
      socketDir: this.deps.socketDir ?? join(this.deps.baseDir, '.sockets'),
    })
    const token = generateNativePluginSessionToken()

    let lease: NativePluginDataSocketLease | null
    if (this.deps.provisionDataSocket) {
      lease = await this.deps.provisionDataSocket({
        pluginId: entry.id,
        entry,
        socketPath,
        token,
      })
    } else {
      lease = {
        socketPath,
        token,
        dispose: () => {},
      }
    }

    const handshake: NativePluginHandshakeFrame = {
      type: NATIVE_PLUGIN_HANDSHAKE_TYPE,
      protocolVersion: entry.maxProtocolVersion,
      pluginId: entry.id,
      ...(lease
        ? {
            streamBus: {
              socketPath: lease.socketPath,
              tokenHex: Buffer.from(lease.token).toString('hex'),
              protocolVersion: PLUGIN_STREAM_BUS_PROTOCOL_VERSION,
            },
          }
        : {}),
    }

    return {
      handshake,
      cleanup: lease ? () => lease.dispose() : undefined,
    }
  }

  private isEntryCompatible(entry: NativePluginManifestEntry): boolean {
    return isNativePluginCompatible(entry, this.platform, this.arch, {
      headlessOnly: this.headlessOnly,
    })
  }

  private isInstalledOnDisk(id: NativePluginId): boolean {
    const state = this.stored.get(id)
    return Boolean(state?.installed && this.getInstalledBinaryPath(id))
  }

  private markInstallError(id: NativePluginId, message: string): void {
    this.installProgress.delete(id)
    this.updateErrors.delete(id)
    // Preserve installed state when a valid binary already exists on disk.
    if (this.isInstalledOnDisk(id)) {
      this.installStates.delete(id)
    } else {
      this.installStates.set(id, 'error')
    }
    this.installErrors.set(id, message)
    this.emitChanged()
  }

  private markUpdateError(id: NativePluginId, message: string): void {
    this.installProgress.delete(id)
    if (this.isInstalledOnDisk(id)) {
      this.installStates.delete(id)
      this.installErrors.delete(id)
      this.updateErrors.set(id, message)
    } else {
      this.installStates.set(id, 'error')
      this.updateErrors.delete(id)
      this.installErrors.set(id, message)
    }
    this.emitChanged()
  }

  private requireCompatibleEntry(id: NativePluginId): NativePluginManifestEntry {
    const entry = this.catalog.get(id)
    if (!entry) {
      throw new NativePluginError('not_found', `未找到客户端原生插件: ${id}`)
    }
    if (this.headlessOnly && entry.headless !== true) {
      throw new NativePluginError(
        'invalid',
        `原生插件 ${id} 仅支持桌面界面，无法在无头守护进程模式下运行`,
      )
    }
    if (!this.isEntryCompatible(entry)) {
      throw new NativePluginError('invalid', `原生插件 ${id} 不支持当前系统平台 ${this.platform}`)
    }
    return entry
  }

  private buildRecord(entry: NativePluginManifestEntry): NativePluginRecord {
    const state = this.stored.get(entry.id)
    const installedPath = this.getInstalledBinaryPath(entry.id)
    const isInstalledOnDisk = Boolean(state?.installed && installedPath)
    const enabled = this.isEnabled(entry.id)
    const transient = this.installStates.get(entry.id)

    let installState: NativePluginInstallState
    if (transient === 'downloading' || transient === 'verifying') {
      installState = transient
    } else if (isInstalledOnDisk) {
      installState = 'installed'
    } else if (transient === 'error') {
      installState = 'error'
    } else {
      installState = 'not-installed'
    }

    const driver = this.drivers.get(entry.id)
    const guard = this.guards.get(entry.id)
    const runState: NativePluginRunState = !isInstalledOnDisk
      ? { state: 'off' }
      : driver
        ? driver.getRunState()
        : (guard?.getState() ?? { state: 'off' })

    const runDetail =
      driver?.getRunDetail?.() ?? (runState.state === 'failed' ? (runState.detail ?? null) : null)

    const sha256Verified = Boolean(isInstalledOnDisk && state?.sha256)
    const permissions = driver?.getPermissions
      ? driver.getPermissions({ installed: isInstalledOnDisk, sha256Verified, entry })
      : entry.id === DYNAMIC_ISLAND_PLUGIN_ID
        ? dynamicIslandPermissions(entry, sha256Verified)
        : entry.id === REMOTE_DESKTOP_PLUGIN_ID
          ? remoteDesktopPermissions(entry, sha256Verified, this.platform)
          : {
              transport: 'stdio-json' as const,
              tccPermissions: [],
              notarized: Boolean(entry.notarized),
              sha256Verified,
              signingIdentity: entry.signingIdentity ?? null,
              summary: 'Runs locally with restricted access.',
            }

    const where = driver?.getWhere
      ? driver.getWhere({
          installed: isInstalledOnDisk,
          enabled,
          runState,
        })
      : entry.id === DYNAMIC_ISLAND_PLUGIN_ID
        ? dynamicIslandWhere(isInstalledOnDisk, enabled, runState)
        : entry.id === REMOTE_DESKTOP_PLUGIN_ID
          ? remoteDesktopWhere(isInstalledOnDisk, enabled, runState)
          : []

    const installedVersion = isInstalledOnDisk ? (state?.version ?? null) : null
    const latestVersion = this.signedEntries.has(entry.id) ? entry.version : null
    const updateAvailable = Boolean(
      installedVersion &&
      latestVersion &&
      compareNativePluginVersions(latestVersion, installedVersion) > 0,
    )

    const activeSession = isInstalledOnDisk ? driver?.getActiveSession?.() : undefined
    const activeSessionCount = activeSession?.count ?? 0
    const activeSessionLabel = activeSessionCount > 0 ? (activeSession?.label ?? null) : null

    return {
      id: entry.id,
      manifest: entry,
      compatible: this.isEntryCompatible(entry),
      platformLabel: nativePluginPlatformLabel(entry.platforms),
      installState,
      installProgress: this.installProgress.get(entry.id) ?? null,
      installError: this.installErrors.get(entry.id) ?? null,
      installedVersion,
      previousVersion: isInstalledOnDisk ? (state?.previousVersion ?? null) : null,
      updatedAt: isInstalledOnDisk ? (state?.updatedAt ?? null) : null,
      rolledBack: isInstalledOnDisk ? Boolean(state?.rolledBack) : false,
      latestVersion,
      updateAvailable,
      updateNotes: updateAvailable ? (entry.releaseNotes ?? null) : null,
      checkingUpdate: this.checkingUpdates.has(entry.id),
      updateDeferred: updateAvailable && this.deferredUpdates.has(entry.id),
      updateError: isInstalledOnDisk ? (this.updateErrors.get(entry.id) ?? null) : null,
      activeSessionCount,
      activeSessionLabel,
      lastCheckedAt: this.lastCheckedAtMap.get(entry.id) ?? null,
      installedPath,
      diskBytes: isInstalledOnDisk ? (state?.sizeBytes ?? null) : null,
      enabled,
      runState,
      runDetail,
      permissions,
      where,
      settings: driver?.getSettings?.() ?? [],
      recall: this.recalls.view(
        entry.id,
        isInstalledOnDisk && state ? state : entry,
        isInstalledOnDisk && state ? state : {},
      ),
    }
  }

  private async loadRegistry(): Promise<void> {
    const read = await readJsonFile(this.registryPath)
    if (read.kind === 'missing') return
    if (read.kind === 'unreadable') {
      this.log.warn(`无法读取原生插件注册表 ${this.registryPath}: ${read.reason}`)
      await quarantineFile(this.registryPath, this.now()).catch(() => {})
      return
    }
    const raw = read.value
    if (
      typeof raw !== 'object' ||
      raw === null ||
      Array.isArray(raw) ||
      (raw as { version?: unknown }).version !== 1 ||
      typeof (raw as { plugins?: unknown }).plugins !== 'object' ||
      (raw as { plugins?: unknown }).plugins === null
    ) {
      this.log.warn(`原生插件注册表结构不合法，已隔离重置: ${this.registryPath}`)
      await quarantineFile(this.registryPath, this.now()).catch(() => {})
      return
    }
    const plugins = (raw as NativePluginRegistryFile).plugins
    for (const [id, item] of Object.entries(plugins)) {
      if (!isNativePluginId(id) || typeof item !== 'object' || item === null) continue
      this.stored.set(id, {
        ...emptyStoredEntry(),
        installed: Boolean(item.installed),
        enabled: Boolean(item.enabled),
        version: typeof item.version === 'string' ? item.version : null,
        binaryName: typeof item.binaryName === 'string' ? item.binaryName : null,
        sha256: typeof item.sha256 === 'string' ? item.sha256 : null,
        sizeBytes: typeof item.sizeBytes === 'number' ? item.sizeBytes : null,
        previousVersion: typeof item.previousVersion === 'string' ? item.previousVersion : null,
        previousBinaryName:
          typeof item.previousBinaryName === 'string' ? item.previousBinaryName : null,
        previousSha256: typeof item.previousSha256 === 'string' ? item.previousSha256 : null,
        previousSizeBytes:
          typeof item.previousSizeBytes === 'number' ? item.previousSizeBytes : null,
        installedAt: typeof item.installedAt === 'number' ? item.installedAt : null,
        updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : null,
        migratedLegacy: Boolean(item.migratedLegacy),
        uninstalledByUser: Boolean(item.uninstalledByUser),
        rolledBack: Boolean(item.rolledBack),
        ...nativeRecallFields(item),
      })
    }
  }

  /** Saves the registry, with `patch` on `state`, which has it only once the file does. */
  private saveRegistry(
    state?: StoredNativePluginEntry | null,
    patch: NativeRecallPatch = {},
  ): Promise<void> {
    const run = async (): Promise<void> => {
      const change = 'enabled' in patch ? { ...patch, updatedAt: this.now() } : patch
      const entries = [...this.stored].map(([id, item]) => [
        id,
        item === state ? { ...item, ...change } : item,
      ])
      const file = { version: 1, plugins: Object.fromEntries(entries) }
      await writeFileAtomic(this.registryPath, `${JSON.stringify(file, null, 2)}\n`, 0o600)
      if (state) Object.assign(state, change)
    }
    const next = this.saveQueue.then(run, run)
    this.saveQueue = next.catch(() => {})
    return next
  }

  private emitChanged(progress: NativePluginInstallProgress | null = null): void {
    const snap = this.snapshot(progress)
    for (const listener of this.listeners) {
      try {
        listener(snap)
      } catch (error) {
        this.log.warn(
          `广播原生插件变更监听失败: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
  }
}

/** 桌面端与无头守护进程共享的无 GUI Tier 3 原生插件运行时核心（别名导出）。 */
export const NativePluginRuntime = ClientNativePluginHost
export type NativePluginRuntime = ClientNativePluginHost
export type NativePluginRuntimeDeps = ClientNativePluginHostDeps
