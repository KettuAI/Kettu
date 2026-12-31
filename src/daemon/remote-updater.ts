// Remote self-updater for a service-managed Kettu daemon installed via install.sh.
// Implements HostAdmin's AdminUpdates contract so paired desktop and mobile clients can check,
// verify, stage the package with proxy & slow-source fallback, schedule around busy turns,
// and trigger signed daemon upgrades remotely without stalling in `restarting`.

import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  access,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { BusySession, BusyTerminal } from '@shared/host-control'
import { targetVersionOf } from '@shared/fleet-updates'
import type { Platform } from '@shared/platform'
import type { HostUpdatesUnavailableReason } from '@shared/remote/host-admin'
import type { ProxySettings } from '@shared/settings'
import {
  skipTarget,
  isUpdateSkipped,
  restartWaitsFor,
  summarizeBusyTerminalDetails,
  updateConfirmationChoices,
  type UpdateBusySummary,
  type UpdateChannel,
  type UpdateConfirmationAction,
  type UpdateInitiator,
  type UpdateOutcome,
  type UpdateOutcomeCode,
  type UpdatePhase,
  type UpdateStatus,
} from '@shared/updates'
import type { RunningWork } from '@shared/ipc'
import { quotePosix } from '../agent-host/quote'
import { applyProxy } from '../agent-host/shell-env'
import type { AdminUpdates } from '../main/host-admin'
import { createLogger } from '../main/log'
import type { SettingsSection } from '../main/settings-schema'
import { parseServiceCgroup } from './cgroup-processes'
import {
  downloadVerifiedPackage,
  STAGE_DIR_PREFIX,
  type DownloadedPackage,
  type DownloadPackageOptions,
} from './package-download'
import { SYSTEMD_UNIT } from './service'
import type { SignedRelease } from './signed-release'
import {
  checksumForFile,
  CHECKSUMS_ENV,
  daemonPackageFile,
  daemonUserAgent,
  installedVersions,
  isNewer,
  latestRelease,
  latestVersion,
  PACKAGE_FILE_ENV,
  RELEASES,
  RELEASES_ENV,
  resolveReleaseSources,
  type GitHubBetaCache,
  type ReleaseSourceOptions,
} from './update'

const log = createLogger('daemon-updater')

const BUSY_TIMEOUT_MS = 2_000
/** Upper bound when escalating busy-probe timeout across consecutive incomplete probes. */
const BUSY_MAX_TIMEOUT_MS = 10_000
const IDLE_POLL_MS = 2_000
/** Upper bound on continuous incomplete busy probes during wait-for-idle before exiting wait cleanly. */
const DEFAULT_WAIT_BUSY_STALL_MS = 3 * 60 * 1000
const WAIT_BUSY_STALL_MIN_POLLS = 5
const INSTALL_FLUSH_MS = 150
/** Maximum time a pending confirmation stays locked to one initiator before returning to `ready`. */
const DEFAULT_CONFIRMATION_TIMEOUT_MS = 10 * 60 * 1000
/** Grace window after the initiating device disconnects before clearing `awaiting_confirmation`. */
const DEFAULT_INITIATOR_OFFLINE_GRACE_MS = 60_000
/** Set by tools/daemon/Dockerfile: only Kettu's own image is updated by replacing the image. */
export const DOCKER_IMAGE_ENV = 'KETTU_DOCKER_IMAGE'
/**
 * 重启阶段超时兜底时长：略短于桌面端 90s `FLEET_RESTART_TIMEOUT_MS`，
 * 确保远端安装脚本异常卡死时由守护进程主动收敛到可重试的 `failed` 状态，避免状态机死锁。
 */
const DEFAULT_RESTART_TIMEOUT_MS = 75_000
/** 安装脚本以 0 退出但旧守护进程仍未被停掉时的额外宽限时间。 */
const POST_EXIT_RESTART_GRACE_MS = 5_000
/** 过期临时更新目录（`kettu-daemon-stage-*` / `kettu-daemon-update-*` / `versions/.install.*`）清理门槛。 */
const STALE_TEMP_MAX_AGE_MS = 60 * 60 * 1000
/** 安装日志文件名（保存在守护进程日志目录下，保留最近一次更新输出便于排查）。 */
export const DAEMON_UPDATE_LOG_FILE = 'daemon-update.log'
/** 远程更新临时工作目录前缀（与 `cgroup-processes.ts` 过滤规则保持一致）。 */
export const UPDATE_WORK_DIR_PREFIX = 'kettu-daemon-update-'
/** 进度节流最小间隔（毫秒），防止高频推送撑爆 IPC/Relay。 */
const PROGRESS_EMIT_INTERVAL_MS = 250
/** 探测 `systemd-run --user` 可用性的超时时间。 */
const SYSTEMD_RUN_PROBE_TIMEOUT_MS = 3_000
/** 失败汇报中保留的安装日志尾部上限（字节）。 */
const MAX_LOG_TAIL_BYTES = 4_096

const PROXY_ENV_KEYS = [
  'HTTP_PROXY',
  'http_proxy',
  'HTTPS_PROXY',
  'https_proxy',
  'ALL_PROXY',
  'all_proxy',
  'NO_PROXY',
  'no_proxy',
] as const

const MANAGED_UNSET_KEYS = [
  ...PROXY_ENV_KEYS,
  RELEASES_ENV,
  CHECKSUMS_ENV,
  PACKAGE_FILE_ENV,
] as const

const VALID_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const DEFAULT_PROXY_SETTINGS: ProxySettings = { mode: 'environment' }

export interface DaemonBusyWork {
  sessions: BusySession[]
  terminals: BusyTerminal[]
  harnessInstalling?: boolean
  /** Linux systemd 服务以 KillMode=mixed 运行时为 true，重启会终止 cgroup 内全部残留进程。 */
  systemdCgroupKill?: boolean
  /** agent-host 活跃会话探测是否完整确认；缺省视为 true（兼容旧调用方与单测）。 */
  sessionsCovered?: boolean
  /** terminal-host 活跃终端探测是否完整确认；缺省视为 true（兼容旧调用方与单测）。 */
  terminalsCovered?: boolean
}

export interface InstallExitResult {
  code: number | null
  signal: NodeJS.Signals | null
  /** 若进程拉起阶段触发底层 spawn 错误，记录其描述。 */
  spawnError?: string
  /** 安装脚本输出尾部摘要。 */
  logTail?: string
  /** 安装日志文件路径（持久保留时返回）。 */
  logFile?: string
}

export interface InstallExecutionHandle {
  /** 安装脚本退出时 resolve，用于实时捕获失败退出码与日志，打破 restarting 死锁。 */
  exited?: Promise<InstallExitResult>
  /** 安装日志文件路径。 */
  logFile?: string
}

export interface SpawnInstallOptions {
  /** Node 端已完整下载并校验通过的本地安装包路径，移交至更新工作目录后注入 KETTU_PACKAGE_FILE。 */
  packageFile?: string
  /** 守护进程持久日志目录；提供时保留 `daemon-update.log`，否则使用临时日志并在读取后清理。 */
  logDir?: string | null
  /** 临时工作目录父路径，默认 `os.tmpdir()`。 */
  tmpDir?: string
  /** 目标版本号（写入日志头部用于排障）。 */
  version?: string
  /** 目标平台覆盖，默认 `process.platform`。 */
  platform?: NodeJS.Platform
  /** 是否运行在服务模式下（Linux `kettu.service` 下尝试通过 `systemd-run --user` 脱离 cgroup）。 */
  service?: boolean
  /** 是否尝试在 Linux `kettu.service` cgroup 内通过 `systemd-run --user` 启动，默认 true。 */
  detachCgroup?: boolean
}

export interface DaemonInstallEnvInput {
  baseEnv: NodeJS.ProcessEnv
  proxy: ProxySettings
  platform: NodeJS.Platform
  checksums: string
  sources: readonly string[]
  packageFile?: string
  /** Active self-hosted relay URL(s) to automatically add to NO_PROXY when a proxy is active. */
  ownRelayUrl?: string | null
  ownRelayUrls?: readonly string[]
}

export interface DaemonInstallEnvResult {
  /** 供 `install.sh` 使用的完整环境变量（已由 `applyProxy` 应用/覆盖代理并清理失效旧代理）。 */
  fullEnv: NodeJS.ProcessEnv
  /** 显式注入的更新与代理环境变量集合（传递给 `runInstall` 钩子）。 */
  overrides: Record<string, string>
}

export interface DaemonUpdaterDeps {
  version: string
  bundleDir: string
  /** True when the daemon runs under launchd/systemd so install.sh restarts the service cleanly. */
  service: boolean
  /** True when running from Kettu's own Docker image, which is updated by replacing the image. */
  container?: boolean
  env: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  arch?: string
  /** 读取当前代理配置（settings.json 中的 proxy），用于注入 install.sh 环境。 */
  proxy?: () => ProxySettings
  /** Reads active self-hosted relay URL(s) to merge into install.sh NO_PROXY. */
  ownRelayUrl?: () => string | readonly string[] | null
  /** Returns whether cloud/download mirror services are enabled and whether GitHub-only is chosen. */
  releaseOptions: () => ReleaseSourceOptions
  fetch: typeof fetch
  keys?: readonly string[]
  busyWork: (timeoutMs: number) => Promise<DaemonBusyWork>
  /** Optional live check for whether a remote confirmation initiator is still connected. */
  isInitiatorOnline?: (deviceId: string) => boolean
  /** 守护进程持久日志目录；用于留存最近一次远程更新安装日志。 */
  logDir?: string | null
  /** 暂存与更新临时目录根路径，默认 `os.tmpdir()`。 */
  tmpDir?: string
  /** Optional user-private directory for resumable `.part` downloads. */
  resumeDir?: string
  /** `restarting` 状态超时兜底时长（毫秒），超时后退出 restarting 进入可重试的 failed 状态。 */
  restartTimeoutMs?: number
  /** Poll interval while `awaiting_confirmation` to refresh busy state and expiry. */
  confirmationPollMs?: number
  /** Hard TTL after which an unanswered `awaiting_confirmation` returns to `ready`. */
  confirmationTimeoutMs?: number
  /** Grace period before an offline initiator's `awaiting_confirmation` returns to `ready`. */
  initiatorOfflineGraceMs?: number
  /** Base timeout in ms for busy-work probes (escalates on consecutive incomplete probes). */
  busyTimeoutMs?: number
  /** Max continuous duration of incomplete busy probes during `waiting_for_idle` before stopping wait. */
  waitBusyStallMs?: number
  /** 安装包分阶段下载参数覆盖（如超时与慢源阈值，便于单测加速）。 */
  downloadOptions?: Partial<
    Pick<
      DownloadPackageOptions,
      | 'connectTimeoutMs'
      | 'stallTimeoutMs'
      | 'slowSourceWindowMs'
      | 'minBytesPerSecond'
      | 'maxBytes'
    >
  >
  /**
   * Launches the verified install script detached from the daemon process so the service restart
   * triggered by install.sh never terminates the installer mid-flight.
   */
  runInstall?: (
    script: string,
    args: string[],
    env: Record<string, string>,
  ) => Promise<InstallExecutionHandle | void>
  onChanged: (status: UpdateStatus) => void
  /** The version skipped before this start, and how to keep the next one across restarts. */
  skipped?: string | null
  saveSkipped?: (version: string | null) => void
  now?: () => number
  idlePollMs?: number
  installFlushMs?: number
}

interface StagedRelease {
  version: string
  release: SignedRelease
  /** 验签阶段命中的源 URL，作为包下载首选源。 */
  source: string
  /** 已完整下载并校验通过的本地暂存安装包；移交给安装进程后置空避免 stop() 误删。 */
  staged: DownloadedPackage | null
}

function toSharedPlatform(platform: NodeJS.Platform): Platform {
  if (platform === 'darwin' || platform === 'win32') return platform
  return 'linux'
}

/**
 * 组合 `install.sh` 所需的环境变量：
 * - 通过 `applyProxy` 注入 `settings.json` 自定义代理（含 HTTP/HTTPS/ALL_PROXY 与回环 NO_PROXY）并清理过期旧代理；
 * - 注入已验签的 `KETTU_CHECKSUMS`、本地预下载包 `KETTU_PACKAGE_FILE`；
 * - 当下载源受限于单一源（如用户选择 GitHub-only、`cloud.enabled=false` 或 `KETTU_RELEASES_URL`）时显式透传 `KETTU_RELEASES_URL` 兜底。
 */
export function buildDaemonInstallEnv(input: DaemonInstallEnvInput): DaemonInstallEnvResult {
  const ownUrls = [...(input.ownRelayUrl ? [input.ownRelayUrl] : []), ...(input.ownRelayUrls ?? [])]
  const effective = applyProxy(
    input.baseEnv,
    input.proxy,
    toSharedPlatform(input.platform),
    ownUrls.length > 0 ? { ownRelayUrl: ownUrls[0], ownRelayUrls: ownUrls } : undefined,
  )
  const fullEnv: NodeJS.ProcessEnv = { ...effective }
  const overrides: Record<string, string> = {}

  for (const key of PROXY_ENV_KEYS) {
    const value = effective[key]
    if (typeof value === 'string' && value.trim() !== '') {
      overrides[key] = value
    }
  }

  overrides[CHECKSUMS_ENV] = input.checksums
  fullEnv[CHECKSUMS_ENV] = input.checksums

  if (input.packageFile) {
    overrides[PACKAGE_FILE_ENV] = input.packageFile
    fullEnv[PACKAGE_FILE_ENV] = input.packageFile
  } else {
    delete fullEnv[PACKAGE_FILE_ENV]
  }

  if (input.sources.length === 1 && input.sources[0]) {
    overrides[RELEASES_ENV] = input.sources[0]
    fullEnv[RELEASES_ENV] = input.sources[0]
  } else {
    delete fullEnv[RELEASES_ENV]
  }

  return { fullEnv, overrides }
}

/** 补齐 Linux `systemd --user` / `systemd-run --user` 所需的用户态 D-Bus 环境变量。 */
async function resolveSystemdUserEnv(baseEnv: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = { ...baseEnv }
  let runtimeDir = env.XDG_RUNTIME_DIR?.trim() || ''
  const uid = typeof process.getuid === 'function' ? process.getuid() : null
  if (!runtimeDir && uid !== null && uid >= 0) {
    const candidate = path.posix.join('/run/user', String(uid))
    const ok = await stat(candidate)
      .then((info) => info.isDirectory())
      .catch(() => false)
    if (ok) {
      runtimeDir = candidate
      env.XDG_RUNTIME_DIR = runtimeDir
    }
  }
  if (!env.DBUS_SESSION_BUS_ADDRESS?.trim() && runtimeDir) {
    const busSocket = path.posix.join(runtimeDir, 'bus')
    const ok = await stat(busSocket)
      .then((info) => info.isSocket())
      .catch(() => false)
    if (ok) {
      env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${busSocket}`
    }
  }
  return env
}

/** 判断当前进程是否位于 Linux `kettu.service` 的 systemd cgroup 中。 */
async function isCurrentProcessInServiceCgroup(): Promise<boolean> {
  try {
    const content = await readFile('/proc/self/cgroup', 'utf8')
    return parseServiceCgroup(content, SYSTEMD_UNIT) !== null
  } catch {
    return false
  }
}

/** 轻量探测 `systemd-run --user --wait --collect` 是否在当前主机可用。 */
function probeSystemdRunUser(env: NodeJS.ProcessEnv): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      'systemd-run',
      ['--user', '--wait', '--collect', '--quiet', '--', '/bin/true'],
      { env, timeout: SYSTEMD_RUN_PROBE_TIMEOUT_MS },
      (error) => resolve(!error),
    )
  })
}

/** 将暂存包移入安装工作目录（优先同分区原子 rename，跨设备自动降级为 copy + unlink）；若文件已消失返回 null 走远端兜底。 */
async function moveFileIntoDirectory(sourcePath: string, destDir: string): Promise<string | null> {
  const targetPath = path.join(destDir, path.basename(sourcePath))
  try {
    await rename(sourcePath, targetPath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return null
    if (code !== 'EXDEV') throw error
    await copyFile(sourcePath, targetPath)
    await rm(sourcePath, { force: true }).catch(() => {})
  }
  const sourceDir = path.dirname(sourcePath)
  if (path.basename(sourceDir).startsWith(STAGE_DIR_PREFIX)) {
    await rm(sourceDir, { recursive: true, force: true }).catch(() => {})
  }
  return targetPath
}

/** 读取安装日志文件尾部用于日志记录与失败摘要。 */
async function readLogTail(logFile: string | undefined): Promise<string> {
  if (!logFile) return ''
  try {
    const raw = await readFile(logFile, 'utf8')
    const trimmed = raw.trim()
    if (!trimmed) return ''
    const tail = trimmed.length > MAX_LOG_TAIL_BYTES ? trimmed.slice(-MAX_LOG_TAIL_BYTES) : trimmed
    const lines = tail
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    return lines.slice(-8).join('\n')
  } catch {
    return ''
  }
}

function summarizeLogTail(logTail: string): string {
  const lines = logTail
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (lines.length === 0) return ''
  // 跳过我们自己写入的起始标记行，优先提取 install.sh 最后一条可读报错。
  const meaningful = lines.filter((line) => !line.startsWith('--- kettu daemon update'))
  return meaningful.at(-1) ?? lines.at(-1) ?? ''
}

/** 构造独立包装脚本 `run.sh`：先精确同步环境变量、注册退出清理 trap、再执行 install.sh 并落盘日志。 */
function buildInstallWrapperScript(dir: string, logFile: string, env: NodeJS.ProcessEnv): string {
  const lines = [
    '#!/bin/sh',
    `dir=${quotePosix(dir)}`,
    `log_file=${quotePosix(logFile)}`,
    'cleanup() { rm -rf "$dir"; }',
    'trap cleanup EXIT',
    `unset ${MANAGED_UNSET_KEYS.join(' ')}`,
  ]
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string') continue
    if (!VALID_ENV_KEY_RE.test(key) || value.includes('\0')) continue
    lines.push(`export ${key}=${quotePosix(value)}`)
  }
  lines.push('/bin/sh "$dir/install.sh" "$@" >>"$log_file" 2>&1', 'status=$?', 'exit "$status"', '')
  return lines.join('\n')
}

/**
 * 清理超过一定时长（默认 1 小时）的过期更新临时残留目录与临时日志：
 * - `tmpDir` 下的 `kettu-daemon-stage-*`、`kettu-daemon-update-*`（含残留临时 `.log`）；
 * - `versionsDir` 下的 `.install.*`（如曾因异常中断遗留的解压临时目录）。
 */
export async function cleanupStaleUpdateTempArtifacts(options: {
  tmpDir?: string
  versionsDir?: string | null
  maxAgeMs?: number
  now?: () => number
}): Promise<number> {
  const tmpDir = options.tmpDir ?? os.tmpdir()
  const maxAgeMs = options.maxAgeMs ?? STALE_TEMP_MAX_AGE_MS
  const cutoff = (options.now ?? (() => Date.now()))() - maxAgeMs
  let removed = 0

  const pruneDir = async (dir: string, matcher: (name: string) => boolean): Promise<void> => {
    let entries: string[]
    try {
      entries = await readdir(dir)
    } catch {
      return
    }
    await Promise.all(
      entries.filter(matcher).map(async (name) => {
        const fullPath = path.join(dir, name)
        try {
          const info = await stat(fullPath)
          if (info.mtimeMs <= cutoff) {
            await rm(fullPath, { recursive: true, force: true })
            removed++
          }
        } catch {
          // 忽略并发消失或权限受限条目。
        }
      }),
    )
  }

  await pruneDir(
    tmpDir,
    (name) => name.startsWith(STAGE_DIR_PREFIX) || name.startsWith(UPDATE_WORK_DIR_PREFIX),
  )
  if (options.versionsDir) {
    await pruneDir(options.versionsDir, (name) => name.startsWith('.install.'))
  }
  return removed
}

/**
 * Spawns the verified install script in its own detached session (or transient systemd user unit
 * when running inside Linux `kettu.service` cgroup), retains its install log, watches its exit
 * status while the daemon remains alive, and cleans up its temporary folder on exit.
 */
export async function spawnDetachedInstallScript(
  script: string,
  args: string[],
  env: Record<string, string>,
  baseEnv: NodeJS.ProcessEnv = process.env,
  options: SpawnInstallOptions = {},
): Promise<InstallExecutionHandle> {
  const tmpDir = options.tmpDir ?? os.tmpdir()
  const dir = await mkdtemp(path.join(tmpDir, UPDATE_WORK_DIR_PREFIX))
  let tempLogFile: string | null = null

  try {
    const installFile = path.join(dir, 'install.sh')
    await writeFile(installFile, script, { mode: 0o700 })

    const mergedEnv: NodeJS.ProcessEnv = { ...baseEnv, ...env }
    if (options.packageFile) {
      const movedPackage = await moveFileIntoDirectory(options.packageFile, dir)
      if (movedPackage) {
        mergedEnv[PACKAGE_FILE_ENV] = movedPackage
      } else {
        delete mergedEnv[PACKAGE_FILE_ENV]
      }
    }

    let logFile: string
    const persistentLogDir = options.logDir?.trim() || null
    if (persistentLogDir) {
      try {
        await mkdir(persistentLogDir, { recursive: true, mode: 0o700 })
        logFile = path.join(persistentLogDir, DAEMON_UPDATE_LOG_FILE)
      } catch {
        tempLogFile = path.join(tmpDir, `${path.basename(dir)}.log`)
        logFile = tempLogFile
      }
    } else {
      tempLogFile = path.join(tmpDir, `${path.basename(dir)}.log`)
      logFile = tempLogFile
    }

    const header = `--- kettu daemon update ${options.version ?? ''} started at ${new Date().toISOString()} ---\n`
    await writeFile(logFile, header, { mode: 0o600 }).catch(() => {})

    const platform = options.platform ?? process.platform
    const effectiveEnv = platform === 'linux' ? await resolveSystemdUserEnv(mergedEnv) : mergedEnv

    const runFile = path.join(dir, 'run.sh')
    await writeFile(runFile, buildInstallWrapperScript(dir, logFile, effectiveEnv), {
      mode: 0o700,
    })

    const shouldTrySystemdRun =
      platform === 'linux' &&
      options.service === true &&
      options.detachCgroup !== false &&
      (await isCurrentProcessInServiceCgroup()) &&
      (await probeSystemdRunUser(effectiveEnv))

    const unitSuffix = randomUUID().slice(0, 8)
    const child = shouldTrySystemdRun
      ? spawn(
          'systemd-run',
          [
            '--user',
            '--wait',
            '--collect',
            '--quiet',
            `--unit=kettu-daemon-update-${unitSuffix}`,
            '--',
            '/bin/sh',
            runFile,
            ...args,
          ],
          {
            detached: true,
            stdio: 'ignore',
            env: effectiveEnv,
          },
        )
      : spawn('/bin/sh', [runFile, ...args], {
          detached: true,
          stdio: 'ignore',
          env: effectiveEnv,
        })

    const exited = new Promise<InstallExitResult>((resolve) => {
      let settled = false
      const finish = (
        code: number | null,
        signal: NodeJS.Signals | null,
        spawnError?: string,
      ): void => {
        if (settled) return
        settled = true
        void readLogTail(logFile).then(async (logTail) => {
          if (tempLogFile) {
            await rm(tempLogFile, { force: true }).catch(() => {})
          }
          resolve({
            code,
            signal,
            ...(spawnError ? { spawnError } : {}),
            ...(logTail ? { logTail } : {}),
            ...(persistentLogDir ? { logFile } : {}),
          })
        })
      }
      child.once('error', (error) => finish(null, null, error.message))
      child.once('exit', (code, signal) => finish(code, signal))
    })

    child.unref()
    return {
      exited,
      ...(persistentLogDir ? { logFile } : {}),
    }
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
    if (tempLogFile) {
      await rm(tempLogFile, { force: true }).catch(() => {})
    }
    throw error
  }
}

function isBusyWorkComplete(work: DaemonBusyWork): boolean {
  return work.sessionsCovered !== false && work.terminalsCovered !== false
}

function summarizeBusy(work: DaemonBusyWork): UpdateBusySummary {
  const waitableSessions = work.sessions.filter(restartWaitsFor).length
  const backgroundTerminals = work.terminals.filter((terminal) => terminal.background).length
  const terminalDetails = summarizeBusyTerminalDetails(work.terminals)
  const probeIncomplete = !isBusyWorkComplete(work)
  return {
    sessions: work.sessions.length,
    waitableSessions,
    ...(work.harnessInstalling ? { harnessInstalling: true } : {}),
    terminals: work.terminals.length,
    ...(backgroundTerminals > 0 ? { backgroundTerminals } : {}),
    ...(terminalDetails.length > 0 ? { terminalDetails } : {}),
    ...(work.systemdCgroupKill ? { systemdCgroupKill: true } : {}),
    ...(probeIncomplete ? { probeIncomplete: true } : {}),
    unsavedFiles: 0,
  }
}

function hasBusyWork(summary: UpdateBusySummary): boolean {
  return summary.sessions > 0 || summary.terminals > 0 || summary.harnessInstalling === true
}

function requiresConfirmation(summary: UpdateBusySummary): boolean {
  return hasBusyWork(summary) || summary.probeIncomplete === true
}

function hasWaitableWork(summary: UpdateBusySummary): boolean {
  const foregroundTerminals = Math.max(0, summary.terminals - (summary.backgroundTerminals ?? 0))
  return Boolean(summary.waitableSessions || foregroundTerminals || summary.harnessInstalling)
}

/**
 * Whether the daemon runs from Kettu's own Docker image. Being in some container is not enough: an
 * install.sh install in a development container updates itself as on any other machine.
 */
export function runsFromDockerImage(env: NodeJS.ProcessEnv): boolean {
  return env[DOCKER_IMAGE_ENV] === '1'
}

function sameBusySummary(a: UpdateBusySummary, b: UpdateBusySummary): boolean {
  if (
    a.sessions !== b.sessions ||
    a.waitableSessions !== b.waitableSessions ||
    (a.harnessInstalling === true) !== (b.harnessInstalling === true) ||
    a.terminals !== b.terminals ||
    (a.backgroundTerminals ?? 0) !== (b.backgroundTerminals ?? 0) ||
    (a.systemdCgroupKill === true) !== (b.systemdCgroupKill === true) ||
    (a.probeIncomplete === true) !== (b.probeIncomplete === true) ||
    a.unsavedFiles !== b.unsavedFiles
  ) {
    return false
  }
  const aDetails = a.terminalDetails ?? []
  const bDetails = b.terminalDetails ?? []
  if (aDetails.length !== bDetails.length) return false
  for (let i = 0; i < aDetails.length; i++) {
    const left = aDetails[i]!
    const right = bDetails[i]!
    if (
      left.title !== right.title ||
      left.projectPath !== right.projectPath ||
      left.pid !== right.pid ||
      Boolean(left.background) !== Boolean(right.background)
    ) {
      return false
    }
  }
  return true
}

function sameChoices(
  a: readonly UpdateConfirmationAction[],
  b: readonly UpdateConfirmationAction[],
): boolean {
  return a.length === b.length && a.every((choice, index) => choice === b[index])
}

function orderPackageSources(preferredSource: string, allowedSources: readonly string[]): string[] {
  const ordered = [preferredSource, ...allowedSources]
  const unique: string[] = []
  const seen = new Set<string>()
  for (const source of ordered) {
    if (!source || seen.has(source)) continue
    seen.add(source)
    unique.push(source)
  }
  return unique
}

export class DaemonUpdater implements AdminUpdates {
  readonly supported: boolean
  readonly unavailableReason: HostUpdatesUnavailableReason | null

  private readonly versionsDir: string | null
  private status: UpdateStatus
  private verified: StagedRelease | null = null
  private checkInFlight: Promise<UpdateStatus> | null = null
  private activeCheck: AbortController | null = null
  private downloadToken = 0
  private activeDownload: AbortController | null = null
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private idleConfirmStreak = 0
  private idleChecking = false
  private waitUnknownStreak = 0
  private waitUnknownSince: number | null = null
  private confirmationTimer: ReturnType<typeof setInterval> | null = null
  private confirmationRefreshInFlight: Promise<UpdateStatus> | null = null
  private confirmationRefreshQueued = false
  private confirmationUnknownStreak = 0
  private initiatorOfflineSince: number | null = null
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  private activeInstallLogFile: string | undefined = undefined
  private readonly githubBetaCache: GitHubBetaCache = { etag: null, version: null }
  private lastChannel: UpdateChannel
  private stagedChannel: UpdateChannel | null = null
  private channelGeneration = 0
  private activeCheckGeneration: number | null = null
  private stopped = false

  constructor(private readonly deps: DaemonUpdaterDeps) {
    this.versionsDir = installedVersions(deps.bundleDir)
    const installed = this.versionsDir !== null
    const container = deps.container === true
    this.supported = !container && installed && deps.service
    if (this.supported) {
      this.unavailableReason = null
    } else if (container) {
      this.unavailableReason = 'container'
    } else if (installed) {
      this.unavailableReason = 'foreground'
    } else {
      const parentDir = path.basename(path.dirname(deps.bundleDir))
      const isDevBuild = deps.version === '0.0.0' || parentDir === 'out' || parentDir === 'dist'
      this.unavailableReason = isDevBuild ? 'development' : 'package_manager'
    }
    this.lastChannel = this.channel()
    const skipped = skipTarget(deps.skipped, deps.version)
    this.status = this.supported
      ? {
          state: { kind: 'idle', checkedAt: null },
          mode: 'install',
          readOnly: false,
          current: deps.version,
          updatedFrom: null,
          dismissed: null,
          skipped,
          restartWhenIdle: null,
          channel: this.lastChannel,
          phase: 'idle',
          requestId: null,
          initiator: null,
          confirmation: null,
          hostConfirmation: null,
          outcome: null,
          progress: null,
        }
      : {
          state: {
            kind: 'off',
            reason: this.unavailableReason === 'development' ? 'development' : 'unsupported',
          },
          mode: 'install',
          readOnly: false,
          current: deps.version,
          updatedFrom: null,
          dismissed: null,
          skipped,
          restartWhenIdle: null,
          channel: this.lastChannel,
          phase: 'off',
          requestId: null,
          initiator: null,
          confirmation: null,
          hostConfirmation: null,
          outcome: null,
          progress: null,
        }
    if (this.supported) {
      // 启动时异步清理历史崩溃遗留的过期临时目录，不影响启动路径。
      void cleanupStaleUpdateTempArtifacts({
        tmpDir: deps.tmpDir,
        versionsDir: this.versionsDir,
        now: deps.now,
      }).catch(() => {})
    }
  }

  getStatus(): UpdateStatus {
    return structuredClone({ ...this.status, channel: this.channel() })
  }

  /** 读取当前守护进程上受重启/更新影响的活跃会话、终端与 cgroup 后台进程摘要。 */
  async runningWork(): Promise<RunningWork> {
    try {
      const work = await this.deps.busyWork(this.busyQueryTimeoutMs(0))
      return {
        sessions: work.sessions,
        terminals: work.terminals,
        harnessInstalling: work.harnessInstalling,
        ...(work.systemdCgroupKill ? { systemdCgroupKill: true } : {}),
      }
    } catch {
      return { sessions: [], terminals: [] }
    }
  }

  /**
   * Synchronizes update channel changes from daemon settings: broadcasts the updated status to
   * connected clients, aborts any superseded check/download and checks immediately on
   * `stable -> beta`, and discards pending beta or superseded in-flight state on `beta -> stable`.
   */
  settingsChanged(changed: ReadonlySet<SettingsSection>): void {
    if (this.stopped || !changed.has('updates')) return
    const nextChannel = this.channel()
    const prevChannel = this.lastChannel
    if (nextChannel === prevChannel) return
    this.lastChannel = nextChannel
    this.channelGeneration++
    if (!this.supported) return
    // Opting into beta checks immediately after aborting any superseded stable check/download;
    // returning to stable never downgrades, but discards any pending beta update or superseded
    // in-flight check/download so a channel switch never strands the updater in a busy phase.
    if (prevChannel === 'stable' && nextChannel === 'beta') {
      if (this.hasSupersededInFlightCheckOrDownload()) {
        const gen = this.channelGeneration
        this.resetPreInstallState()
        if (!this.stopped && this.channelGeneration === gen && this.channel() === 'beta') {
          void this.check().catch(() => {})
        }
        return
      }
      if (!this.isBusyPhase(this.status.phase)) {
        this.status = {
          ...this.status,
          requestId: null,
          initiator: null,
        }
        void this.check().catch(() => {})
        return
      }
    } else if (prevChannel === 'beta' && nextChannel === 'stable') {
      if (this.hasDiscardableBetaState()) {
        this.resetPendingBetaUpdate()
        return
      }
    }
    this.setStatus({ ...this.status })
  }

  /**
   * Whether an active check or download is in flight whose completion will be ignored after
   * `channelGeneration` advances (excludes post-download confirmation/wait/restart phases).
   */
  private hasSupersededInFlightCheckOrDownload(): boolean {
    const { phase } = this.status
    if (
      phase === 'restarting' ||
      phase === 'awaiting_confirmation' ||
      phase === 'waiting_for_idle'
    ) {
      return false
    }
    return (
      this.checkInFlight !== null ||
      this.activeDownload !== null ||
      phase === 'checking' ||
      phase === 'accepted' ||
      phase === 'downloading'
    )
  }

  /** Whether switching `beta -> stable` has an uninstalled beta update or superseded in-flight work to discard. */
  private hasDiscardableBetaState(): boolean {
    if (this.status.phase === 'restarting') return false
    if (this.hasSupersededInFlightCheckOrDownload()) return true
    const { kind } = this.status.state
    if (kind === 'off' || kind === 'idle') return false
    if (this.stagedChannel === 'stable') return false
    return kind === 'available' || kind === 'downloading' || kind === 'ready' || kind === 'error'
  }

  /**
   * Synchronously aborts any in-flight check or download, cancels confirmation/idle watches,
   * discards staged artifacts, and resets status to a clean idle snapshot without broadcasting.
   */
  private resetPreInstallState(): void {
    this.downloadToken++
    this.clearIdleWatch()
    this.clearConfirmationWatch()
    this.discardVerified()
    this.stagedChannel = null
    this.status = {
      ...this.status,
      channel: this.channel(),
      state: { kind: 'idle', checkedAt: null },
      phase: 'idle',
      requestId: null,
      initiator: null,
      confirmation: null,
      hostConfirmation: null,
      restartWhenIdle: null,
      outcome: null,
      progress: null,
    }
    this.abortActiveCheck()
    this.abortActiveDownload()
  }

  /** Synchronously cancels and clears any pre-install beta update when switching back to stable. */
  private resetPendingBetaUpdate(): void {
    this.resetPreInstallState()
    this.setStatus({ ...this.status })
  }

  /** Called when agent-host reports a change in active session counts. */
  notifyBusyChanged(): void {
    if (this.stopped || this.status.phase !== 'awaiting_confirmation') return
    void this.refreshConfirmation()
  }

  /** Called when connected remote devices change so an offline initiator starts its grace timer. */
  notifyRemoteChanged(): void {
    if (this.stopped || this.status.phase !== 'awaiting_confirmation') return
    this.checkConfirmationExpiry()
  }

  /**
   * Re-evaluates a pending `awaiting_confirmation` against live busy work, hard TTL expiration,
   * and initiator connectivity. Clears the confirmation back to `ready` once idle or expired, or
   * updates `confirmation.busy` / `choices` in place when busy counts change.
   */
  async refreshConfirmation(): Promise<UpdateStatus> {
    if (
      this.stopped ||
      this.status.phase !== 'awaiting_confirmation' ||
      !this.status.confirmation
    ) {
      return this.getStatus()
    }
    if (this.confirmationRefreshInFlight) {
      this.confirmationRefreshQueued = true
      return this.confirmationRefreshInFlight
    }
    const run = this.performConfirmationRefresh().finally(() => {
      if (this.confirmationRefreshInFlight === run) {
        this.confirmationRefreshInFlight = null
      }
      if (
        this.confirmationRefreshQueued &&
        !this.stopped &&
        this.status.phase === 'awaiting_confirmation'
      ) {
        this.confirmationRefreshQueued = false
        void this.refreshConfirmation()
      } else {
        this.confirmationRefreshQueued = false
      }
    })
    this.confirmationRefreshInFlight = run
    return run
  }

  async check(): Promise<UpdateStatus> {
    if (!this.supported) return this.getStatus()
    if (this.checkInFlight && this.activeCheckGeneration === this.channelGeneration) {
      return this.checkInFlight
    }
    if (this.status.phase === 'awaiting_confirmation') {
      await this.refreshConfirmation()
    }
    if (this.stopped) return this.getStatus()
    if (this.checkInFlight && this.activeCheckGeneration === this.channelGeneration) {
      return this.checkInFlight
    }
    if (this.isBusyPhase(this.status.phase)) return this.getStatus()

    this.abortActiveCheck()
    const controller = new AbortController()
    const checkGen = this.channelGeneration
    const checkChannel = this.channel()
    this.activeCheck = controller
    this.activeCheckGeneration = checkGen

    this.setStatus({
      ...this.status,
      state: { kind: 'checking', manual: true },
      phase: 'checking',
      outcome: null,
      progress: null,
    })

    const run = this.performCheck(checkGen, checkChannel, controller.signal).finally(() => {
      if (this.activeCheck === controller) {
        this.activeCheck = null
      }
      if (this.checkInFlight === run) {
        this.checkInFlight = null
        this.activeCheckGeneration = null
      }
    })
    this.checkInFlight = run
    return run
  }

  startRemoteDownload(initiator: UpdateInitiator): UpdateStatus {
    if (!this.supported) return this.getStatus()
    if (this.status.phase === 'awaiting_confirmation') {
      if (!this.checkConfirmationExpiry()) {
        void this.refreshConfirmation()
        return this.getStatus()
      }
    }
    if (
      this.status.phase === 'downloading' ||
      this.status.phase === 'accepted' ||
      this.status.phase === 'restarting' ||
      this.status.phase === 'awaiting_confirmation' ||
      this.status.phase === 'waiting_for_idle'
    ) {
      return this.getStatus()
    }
    this.endSkip(targetVersionOf(this.status) ?? this.verified?.version)
    const verified = this.verified
    if (this.status.phase === 'ready' && verified && verified.staged) {
      const requestId = randomUUID()
      const token = ++this.downloadToken
      this.abortActiveCheck()
      this.abortActiveDownload()
      this.clearIdleWatch()
      this.clearConfirmationWatch()
      this.clearRestartWatch()
      this.setStatus({
        ...this.status,
        state: { kind: 'ready', version: verified.version },
        phase: 'accepted',
        requestId,
        initiator,
        confirmation: null,
        hostConfirmation: null,
        outcome: null,
        restartWhenIdle: null,
        progress: null,
      })
      void this.reuseStagedOrRedownload(token, requestId, initiator, verified)
      return this.getStatus()
    }
    const targetVersion =
      this.status.state.kind === 'available' || this.status.state.kind === 'ready'
        ? this.status.state.version
        : (this.verified?.version ?? null)

    const requestId = randomUUID()
    const token = ++this.downloadToken
    this.abortActiveCheck()
    this.abortActiveDownload()
    this.clearIdleWatch()
    this.clearConfirmationWatch()
    this.clearRestartWatch()

    this.setStatus({
      ...this.status,
      state: targetVersion
        ? { kind: 'downloading', version: targetVersion, percent: 0, manual: true }
        : { kind: 'checking', manual: true },
      phase: 'accepted',
      requestId,
      initiator,
      confirmation: null,
      hostConfirmation: null,
      outcome: null,
      restartWhenIdle: null,
      progress: targetVersion ? 0 : null,
    })

    void this.runDownloadAndProceed(token, requestId, initiator)
    return this.getStatus()
  }

  async download(initiator?: UpdateInitiator): Promise<void> {
    if (!this.supported) return
    if (this.status.phase === 'awaiting_confirmation') {
      await this.refreshConfirmation()
    }
    const who: UpdateInitiator = initiator ?? { kind: 'local', deviceId: null, deviceName: null }
    this.startRemoteDownload(who)
  }

  restart(initiator?: UpdateInitiator): UpdateStatus {
    if (!this.supported) return this.getStatus()
    if (this.status.phase === 'awaiting_confirmation') {
      if (!this.checkConfirmationExpiry()) {
        void this.refreshConfirmation()
        return this.getStatus()
      }
    }
    if (
      this.status.phase === 'restarting' ||
      this.status.phase === 'downloading' ||
      this.status.phase === 'accepted' ||
      this.status.phase === 'awaiting_confirmation'
    ) {
      return this.getStatus()
    }
    const who: UpdateInitiator = initiator ?? { kind: 'local', deviceId: null, deviceName: null }
    if (
      this.status.phase === 'waiting_for_idle' &&
      this.status.initiator?.kind === 'remote' &&
      who.kind === 'remote' &&
      who.deviceId !== this.status.initiator.deviceId
    ) {
      return this.getStatus()
    }

    const verified = this.verified
    if (!verified || !verified.staged) {
      return this.startRemoteDownload(who)
    }
    this.endSkip(verified.version)

    const requestId = randomUUID()
    const token = ++this.downloadToken
    this.abortActiveCheck()
    this.abortActiveDownload()
    this.clearIdleWatch()
    this.clearConfirmationWatch()
    this.clearRestartWatch()
    this.setStatus({
      ...this.status,
      state: { kind: 'ready', version: verified.version },
      phase: 'accepted',
      requestId,
      initiator: who,
      confirmation: null,
      restartWhenIdle: null,
      outcome: null,
      progress: null,
    })
    void this.reuseStagedOrRedownload(token, requestId, who, verified)
    return this.getStatus()
  }

  confirm(
    requestId: string,
    action: UpdateConfirmationAction,
    initiator: UpdateInitiator,
  ): UpdateStatus {
    if (this.stopped) return this.getStatus()
    const confirmation = this.status.confirmation
    if (!confirmation || confirmation.requestId !== requestId) {
      log.warn(
        `Ignoring stale daemon update confirmation (requestId=${requestId}, action=${action}, active=${confirmation?.requestId ?? 'none'})`,
      )
      return this.getStatus()
    }
    if (!confirmation.choices.includes(action)) {
      log.warn(
        `Ignoring disallowed daemon update confirmation action=${action} (requestId=${requestId}, allowed=${confirmation.choices.join(',')})`,
      )
      return this.getStatus()
    }
    const verified = this.verified
    if (!verified || !verified.staged) {
      log.warn(
        `Cannot apply daemon update confirmation (requestId=${requestId}, action=${action}): verified staged package is no longer available`,
      )
      return this.fail(
        'install_failed',
        'Verified release package is no longer available',
        requestId,
        'system',
      )
    }

    const actor = initiator.deviceId ?? initiator.kind
    log.info(
      `Applying daemon update confirmation (version=${verified.version}, requestId=${requestId}, action=${action}, initiator=${actor})`,
    )

    if (action === 'cancel') {
      this.downloadToken++
      this.clearIdleWatch()
      this.clearConfirmationWatch()
      return this.cancelWithOutcome(
        'user_cancelled',
        requestId,
        initiator.kind === 'remote' ? 'remote' : 'local',
      )
    }

    if (action === 'now') {
      const token = ++this.downloadToken
      this.clearIdleWatch()
      this.clearConfirmationWatch()
      this.launchInstall(token, requestId, initiator, verified)
      return this.getStatus()
    }

    // Wait for running sessions and busy terminals to settle before restarting the daemon service.
    const token = ++this.downloadToken
    this.clearIdleWatch()
    this.clearConfirmationWatch()
    this.idleConfirmStreak = 0
    this.setStatus({
      ...this.status,
      state: { kind: 'ready', version: verified.version },
      phase: 'waiting_for_idle',
      requestId,
      initiator,
      confirmation: null,
      restartWhenIdle: {
        sessions: confirmation.busy.waitableSessions,
        ...(confirmation.busy.harnessInstalling ? { harnessInstalling: true } : {}),
        ...(confirmation.busy.terminals > 0 ? { terminals: confirmation.busy.terminals } : {}),
      },
      outcome: null,
      progress: null,
    })
    this.startIdleWatch(token, requestId, initiator, verified)
    return this.getStatus()
  }

  cancel(by: 'local' | 'remote' = 'remote'): UpdateStatus {
    if (!this.supported) return this.getStatus()
    if (this.status.phase === 'restarting') return this.getStatus()
    this.downloadToken++
    this.abortActiveCheck()
    this.abortActiveDownload()
    this.clearIdleWatch()
    this.clearConfirmationWatch()
    return this.cancelWithOutcome('user_cancelled', this.status.requestId ?? null, by)
  }

  revokeRemoteDevice(deviceId: string): void {
    const owner = this.status.confirmation?.initiator ?? this.status.initiator
    if (owner?.kind !== 'remote' || owner.deviceId !== deviceId) return
    if (
      this.status.phase === 'awaiting_confirmation' ||
      this.status.phase === 'waiting_for_idle' ||
      this.status.phase === 'downloading' ||
      this.status.phase === 'accepted'
    ) {
      this.downloadToken++
      this.abortActiveDownload()
      this.clearIdleWatch()
      this.clearConfirmationWatch()
      this.cancelWithOutcome('permission_revoked', this.status.requestId ?? null, 'system')
    }
  }

  dismiss(): void {
    const version =
      this.status.state.kind === 'available' || this.status.state.kind === 'ready'
        ? this.status.state.version
        : null
    if (!version) return
    this.setStatus({ ...this.status, dismissed: version })
  }

  /** Skips a version on this computer, or with null stops skipping; it installs nothing itself. */
  skip(version: string | null): UpdateStatus {
    this.keepSkipped(version)
    this.setStatus({ ...this.status })
    return this.getStatus()
  }

  private keepSkipped(version: string | null): void {
    if (this.status.skipped === version) return
    this.status = { ...this.status, skipped: version }
    this.deps.saveSkipped?.(version)
  }

  /** Update or Restart on a skipped version ends the skip, as the user chose it after all. */
  private endSkip(version: string | null | undefined): void {
    if (isUpdateSkipped(this.status, version)) this.keepSkipped(null)
  }

  stop(): void {
    this.stopped = true
    this.downloadToken++
    this.abortActiveCheck()
    this.abortActiveDownload()
    this.clearIdleWatch()
    this.clearConfirmationWatch()
    this.clearRestartWatch()
    // 若暂存包尚未移交给正在运行的 install.sh，则随停止一并清理，避免遗留暂存目录。
    this.discardVerified()
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now()
  }

  private platform(): NodeJS.Platform {
    return this.deps.platform ?? process.platform
  }

  private arch(): string {
    return this.deps.arch ?? process.arch
  }

  private proxySettings(): ProxySettings {
    return this.deps.proxy ? this.deps.proxy() : DEFAULT_PROXY_SETTINGS
  }

  private sources(): string[] {
    return resolveReleaseSources(this.deps.env[RELEASES_ENV], this.deps.releaseOptions())
  }

  private channel(): UpdateChannel {
    return this.deps.releaseOptions().channel === 'beta' ? 'beta' : 'stable'
  }

  private userAgent(): string {
    return daemonUserAgent(this.deps.version, this.platform(), this.arch())
  }

  private isBusyPhase(phase: UpdatePhase | undefined): boolean {
    return (
      phase === 'accepted' ||
      phase === 'downloading' ||
      phase === 'awaiting_confirmation' ||
      phase === 'waiting_for_idle' ||
      phase === 'restarting'
    )
  }

  private setStatus(next: UpdateStatus): void {
    const withChannel: UpdateStatus = { ...next, channel: this.channel() }
    this.status = withChannel
    if (!this.stopped) this.deps.onChanged(structuredClone(withChannel))
  }

  private abortActiveCheck(): void {
    const active = this.activeCheck
    this.activeCheck = null
    this.checkInFlight = null
    this.activeCheckGeneration = null
    if (!active) return
    active.abort(new Error('Update check cancelled'))
  }

  private abortActiveDownload(): void {
    const active = this.activeDownload
    if (!active) return
    this.activeDownload = null
    active.abort(new Error('Update download cancelled'))
  }

  private discardStaged(entry: StagedRelease | null): void {
    const staged = entry?.staged
    if (!staged) return
    entry.staged = null
    void rm(staged.stageDir, { recursive: true, force: true }).catch(() => {})
  }

  private discardVerified(): void {
    const prev = this.verified
    this.verified = null
    this.discardStaged(prev)
  }

  private async hasStagedFileOnDisk(entry: StagedRelease | null): Promise<boolean> {
    if (!entry?.staged) return false
    try {
      await access(entry.staged.filePath)
      return true
    } catch {
      return false
    }
  }

  private async performCheck(
    checkGen: number,
    checkChannel: UpdateChannel,
    signal: AbortSignal,
  ): Promise<UpdateStatus> {
    const releases = this.sources()
    const ua = this.userAgent()
    let lastError: unknown = null
    let notNewer: string | null = null
    let foundVersion: string | null = null

    for (const source of releases) {
      if (this.stopped || checkGen !== this.channelGeneration || signal.aborted) {
        return this.getStatus()
      }
      try {
        const version = await latestVersion({
          releases: source,
          channel: checkChannel,
          githubBetaCache: this.githubBetaCache,
          userAgent: ua,
          fetch: this.deps.fetch,
          signal,
        })
        if (!isNewer(version, this.deps.version)) {
          if (!notNewer || isNewer(version, notNewer)) notNewer = version
          continue
        }
        foundVersion = version
        break
      } catch (error) {
        if (this.stopped || checkGen !== this.channelGeneration || signal.aborted) {
          return this.getStatus()
        }
        lastError = error
      }
    }
    if (foundVersion === null && notNewer !== null) {
      foundVersion = notNewer
    }

    if (this.stopped || checkGen !== this.channelGeneration || signal.aborted) {
      return this.getStatus()
    }

    if (foundVersion === null) {
      const message = lastError instanceof Error ? lastError.message : 'Could not check for updates'
      const githubUnreachable = releases.length === 1 && releases[0] === RELEASES
      this.setStatus({
        ...this.status,
        state: {
          kind: 'error',
          message,
          manual: true,
          ...(githubUnreachable ? { githubUnreachable: true } : {}),
        },
        phase: 'failed',
        outcome: this.outcome('failed', 'check_failed', message, null, 'system'),
        progress: null,
      })
      return this.getStatus()
    }

    if (isNewer(foundVersion, this.deps.version)) {
      const hasStaged =
        this.verified &&
        this.verified.version === foundVersion &&
        (await this.hasStagedFileOnDisk(this.verified))
      if (this.stopped || checkGen !== this.channelGeneration || signal.aborted) {
        return this.getStatus()
      }
      this.stagedChannel = checkChannel
      if (hasStaged) {
        this.setStatus({
          ...this.status,
          state: { kind: 'ready', version: foundVersion },
          phase: 'ready',
          outcome: null,
          progress: null,
        })
      } else {
        this.discardVerified()
        this.setStatus({
          ...this.status,
          state: { kind: 'available', version: foundVersion, mode: 'install' },
          phase: 'available',
          outcome: null,
          progress: null,
        })
      }
      return this.getStatus()
    }

    this.discardVerified()
    this.stagedChannel = null
    const checkedAt = this.now()
    this.setStatus({
      ...this.status,
      state: { kind: 'idle', checkedAt },
      phase: 'idle',
      outcome: null,
      progress: null,
    })
    return this.getStatus()
  }

  private async reuseStagedOrRedownload(
    token: number,
    requestId: string,
    initiator: UpdateInitiator,
    verified: StagedRelease,
  ): Promise<void> {
    if (await this.hasStagedFileOnDisk(verified)) {
      if (this.stopped || token !== this.downloadToken) return
      await this.evaluateBusyAndInstall(token, requestId, initiator, verified)
      return
    }
    if (this.stopped || token !== this.downloadToken) return
    // 暂存包已被外部清理器移除时自动回落为完整重新下载与校验。
    if (this.verified === verified) this.discardVerified()
    this.setStatus({
      ...this.status,
      state: { kind: 'downloading', version: verified.version, percent: 0, manual: true },
      phase: 'downloading',
      requestId,
      initiator,
      progress: 0,
    })
    await this.runDownloadAndProceed(token, requestId, initiator)
  }

  private async runDownloadAndProceed(
    token: number,
    requestId: string,
    initiator: UpdateInitiator,
  ): Promise<void> {
    const controller = new AbortController()
    this.activeDownload = controller
    const signal = controller.signal
    const downloadGen = this.channelGeneration
    const downloadChannel = this.channel()

    try {
      const sources = this.sources()
      const ua = this.userAgent()
      const result = await latestRelease({
        version: this.deps.version,
        releases: sources,
        channel: downloadChannel,
        githubBetaCache: this.githubBetaCache,
        userAgent: ua,
        fetch: this.deps.fetch,
        keys: this.deps.keys,
        signal,
        write: (text) => log.info(text.trim()),
      })
      if (
        this.stopped ||
        token !== this.downloadToken ||
        downloadGen !== this.channelGeneration ||
        signal.aborted
      ) {
        return
      }
      if (!result.release || !result.source) {
        this.discardVerified()
        this.stagedChannel = null
        this.setStatus({
          ...this.status,
          state: { kind: 'idle', checkedAt: this.now() },
          phase: 'idle',
          requestId,
          initiator,
          confirmation: null,
          restartWhenIdle: null,
          outcome: null,
          progress: null,
        })
        return
      }

      const fileName = daemonPackageFile(this.platform(), this.arch())
      const expectedSha256 = checksumForFile(result.release.checksums, fileName)
      if (!expectedSha256) {
        throw new Error(`Signed checksums for ${result.version} list no ${fileName}`)
      }

      // 阶段 1 完成（验签脚本与校验和），进入阶段 2：在 Node 端复用 proxiedFetch 流式下载安装包。
      let lastReportedPercent = 5
      let lastReportedAt = this.now()
      this.stagedChannel = downloadChannel
      this.setStatus({
        ...this.status,
        state: { kind: 'downloading', version: result.version, percent: 5, manual: true },
        phase: 'downloading',
        requestId,
        initiator,
        progress: 5,
      })

      const packageSources = orderPackageSources(result.source, sources)
      const downloaded = await downloadVerifiedPackage({
        version: result.version,
        fileName,
        expectedSha256,
        sources: packageSources,
        userAgent: ua,
        fetch: this.deps.fetch,
        tmpDir: this.deps.tmpDir,
        ...(this.deps.resumeDir ? { resumeDir: this.deps.resumeDir } : {}),
        signal,
        now: this.deps.now,
        ...this.deps.downloadOptions,
        onLog: (message) => log.warn(message),
        onProgress: ({ percent }) => {
          if (
            this.stopped ||
            token !== this.downloadToken ||
            downloadGen !== this.channelGeneration ||
            signal.aborted
          ) {
            return
          }
          const mapped = Math.max(5, Math.min(99, 5 + Math.floor((percent * 94) / 100)))
          const currentTime = this.now()
          if (
            mapped === lastReportedPercent ||
            (mapped < 99 && currentTime - lastReportedAt < PROGRESS_EMIT_INTERVAL_MS)
          ) {
            return
          }
          lastReportedPercent = mapped
          lastReportedAt = currentTime
          this.setStatus({
            ...this.status,
            state: {
              kind: 'downloading',
              version: result.version,
              percent: mapped,
              manual: true,
            },
            phase: 'downloading',
            requestId,
            initiator,
            progress: mapped,
          })
        },
      })

      if (
        this.stopped ||
        token !== this.downloadToken ||
        downloadGen !== this.channelGeneration ||
        signal.aborted
      ) {
        await rm(downloaded.stageDir, { recursive: true, force: true }).catch(() => {})
        return
      }

      const verified: StagedRelease = {
        version: result.version,
        release: result.release,
        source: downloaded.source,
        staged: downloaded,
      }
      this.discardVerified()
      this.verified = verified
      this.stagedChannel = downloadChannel
      this.setStatus({
        ...this.status,
        state: { kind: 'downloading', version: verified.version, percent: 100, manual: true },
        phase: 'downloading',
        requestId,
        initiator,
        progress: 100,
      })
      if (this.activeDownload === controller) {
        this.activeDownload = null
      }
      await this.evaluateBusyAndInstall(token, requestId, initiator, verified)
    } catch (error) {
      if (
        this.stopped ||
        token !== this.downloadToken ||
        downloadGen !== this.channelGeneration ||
        signal.aborted
      ) {
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      log.warn(`Daemon update download failed: ${message}`)
      this.fail('download_failed', message, requestId, 'system')
    } finally {
      if (this.activeDownload === controller) {
        this.activeDownload = null
      }
    }
  }

  private busyQueryTimeoutMs(unknownStreak: number): number {
    const base = this.deps.busyTimeoutMs ?? BUSY_TIMEOUT_MS
    if (unknownStreak <= 0) return base
    const max = Math.max(base, Math.min(BUSY_MAX_TIMEOUT_MS, base * 5))
    return Math.min(max, base * 2 ** Math.min(unknownStreak, 3))
  }

  private async probeBusyWork(timeoutMs: number): Promise<DaemonBusyWork> {
    try {
      return await this.deps.busyWork(timeoutMs)
    } catch (error) {
      log.warn(
        `Daemon busy work probe failed: ${error instanceof Error ? error.message : String(error)}`,
      )
      return {
        sessions: [],
        terminals: [],
        sessionsCovered: false,
        terminalsCovered: false,
      }
    }
  }

  private enterAwaitingConfirmation(
    requestId: string,
    initiator: UpdateInitiator,
    verified: StagedRelease,
    busy: UpdateBusySummary,
  ): void {
    const choices = updateConfirmationChoices(busy)
    log.info(
      `Daemon update to ${verified.version} awaiting confirmation (requestId=${requestId}, initiator=${initiator.deviceId ?? initiator.kind}, sessions=${busy.sessions}, terminals=${busy.terminals}, background=${busy.backgroundTerminals ?? 0}, harnessInstalling=${Boolean(busy.harnessInstalling)}, probeIncomplete=${Boolean(busy.probeIncomplete)})`,
    )
    this.setStatus({
      ...this.status,
      state: { kind: 'ready', version: verified.version },
      phase: 'awaiting_confirmation',
      requestId,
      initiator,
      confirmation: {
        requestId,
        version: verified.version,
        initiator,
        busy,
        choices,
        requestedAt: this.now(),
      },
      restartWhenIdle: null,
      outcome: null,
      progress: null,
    })
    this.startConfirmationWatch(busy.probeIncomplete ? 1 : 0)
  }

  private async evaluateBusyAndInstall(
    token: number,
    requestId: string,
    initiator: UpdateInitiator,
    verified: StagedRelease,
  ): Promise<void> {
    const work = await this.probeBusyWork(this.busyQueryTimeoutMs(0))
    if (this.stopped || token !== this.downloadToken) return

    const busy = summarizeBusy(work)
    if (requiresConfirmation(busy)) {
      this.enterAwaitingConfirmation(requestId, initiator, verified, busy)
      return
    }

    this.launchInstall(token, requestId, initiator, verified)
  }

  private async performConfirmationRefresh(): Promise<UpdateStatus> {
    if (
      this.stopped ||
      this.status.phase !== 'awaiting_confirmation' ||
      !this.status.confirmation
    ) {
      return this.getStatus()
    }
    if (this.checkConfirmationExpiry()) {
      return this.getStatus()
    }
    const confirmation = this.status.confirmation
    const token = this.downloadToken
    const work = await this.probeBusyWork(this.busyQueryTimeoutMs(this.confirmationUnknownStreak))
    if (
      this.stopped ||
      token !== this.downloadToken ||
      this.status.phase !== 'awaiting_confirmation' ||
      this.status.confirmation?.requestId !== confirmation.requestId
    ) {
      return this.getStatus()
    }
    if (this.checkConfirmationExpiry()) {
      return this.getStatus()
    }
    if (!isBusyWorkComplete(work)) {
      this.confirmationUnknownStreak++
      // Incomplete / timed-out probes must never clear awaiting_confirmation or drop observed busy counts.
      return this.getStatus()
    }
    this.confirmationUnknownStreak = 0
    const busy = summarizeBusy(work)
    if (!requiresConfirmation(busy)) {
      log.info(
        `Clearing pending daemon update confirmation (version=${confirmation.version}, requestId=${confirmation.requestId}): host is now idle`,
      )
      this.clearConfirmationToReady()
      return this.getStatus()
    }
    const choices = updateConfirmationChoices(busy)
    if (!sameBusySummary(confirmation.busy, busy) || !sameChoices(confirmation.choices, choices)) {
      this.setStatus({
        ...this.status,
        confirmation: {
          ...confirmation,
          busy,
          choices,
        },
      })
    }
    return this.getStatus()
  }

  private checkConfirmationExpiry(): boolean {
    const confirmation = this.status.confirmation
    if (this.stopped || this.status.phase !== 'awaiting_confirmation' || !confirmation) {
      return false
    }
    const now = this.now()
    const timeoutMs = this.deps.confirmationTimeoutMs ?? DEFAULT_CONFIRMATION_TIMEOUT_MS
    if (now - confirmation.requestedAt >= timeoutMs) {
      log.info(
        `Expiring stale daemon update confirmation (version=${confirmation.version}, requestId=${confirmation.requestId}) after ${Math.round((now - confirmation.requestedAt) / 1000)}s`,
      )
      this.clearConfirmationToReady()
      return true
    }
    if (
      confirmation.initiator.kind === 'remote' &&
      confirmation.initiator.deviceId &&
      this.deps.isInitiatorOnline
    ) {
      const online = this.deps.isInitiatorOnline(confirmation.initiator.deviceId)
      if (!online) {
        if (this.initiatorOfflineSince === null) {
          this.initiatorOfflineSince = now
        }
        const graceMs = this.deps.initiatorOfflineGraceMs ?? DEFAULT_INITIATOR_OFFLINE_GRACE_MS
        if (now - this.initiatorOfflineSince >= graceMs) {
          log.info(
            `Clearing daemon update confirmation (version=${confirmation.version}, requestId=${confirmation.requestId}): initiator ${confirmation.initiator.deviceId} went offline`,
          )
          this.clearConfirmationToReady()
          return true
        }
      } else {
        this.initiatorOfflineSince = null
      }
    }
    return false
  }

  private clearConfirmationToReady(): void {
    const fallbackVersion = this.status.confirmation?.version ?? null
    this.clearConfirmationWatch()
    if (this.verified && this.verified.staged) {
      this.setStatus({
        ...this.status,
        state: { kind: 'ready', version: this.verified.version },
        phase: 'ready',
        requestId: null,
        initiator: null,
        confirmation: null,
        hostConfirmation: null,
        restartWhenIdle: null,
        outcome: null,
        progress: null,
      })
      return
    }
    if (fallbackVersion) {
      this.setStatus({
        ...this.status,
        state: { kind: 'available', version: fallbackVersion, mode: 'install' },
        phase: 'available',
        requestId: null,
        initiator: null,
        confirmation: null,
        hostConfirmation: null,
        restartWhenIdle: null,
        outcome: null,
        progress: null,
      })
      return
    }
    this.setStatus({
      ...this.status,
      state: { kind: 'idle', checkedAt: null },
      phase: 'idle',
      requestId: null,
      initiator: null,
      confirmation: null,
      hostConfirmation: null,
      restartWhenIdle: null,
      outcome: null,
      progress: null,
    })
  }

  private startConfirmationWatch(initialUnknownStreak = 0): void {
    this.clearConfirmationWatch()
    this.confirmationUnknownStreak = initialUnknownStreak
    const confirmation = this.status.confirmation
    if (
      confirmation?.initiator.kind === 'remote' &&
      confirmation.initiator.deviceId &&
      this.deps.isInitiatorOnline &&
      !this.deps.isInitiatorOnline(confirmation.initiator.deviceId)
    ) {
      this.initiatorOfflineSince = this.now()
    }
    const pollMs = this.deps.confirmationPollMs ?? this.deps.idlePollMs ?? IDLE_POLL_MS
    this.confirmationTimer = setInterval(() => void this.refreshConfirmation(), pollMs)
    this.confirmationTimer.unref?.()
  }

  private clearConfirmationWatch(): void {
    if (this.confirmationTimer) {
      clearInterval(this.confirmationTimer)
      this.confirmationTimer = null
    }
    this.initiatorOfflineSince = null
    this.confirmationRefreshQueued = false
    this.confirmationUnknownStreak = 0
  }

  private startIdleWatch(
    token: number,
    requestId: string,
    initiator: UpdateInitiator,
    verified: StagedRelease,
  ): void {
    const pollMs = this.deps.idlePollMs ?? IDLE_POLL_MS
    const scheduleNext = (): void => {
      if (
        this.stopped ||
        token !== this.downloadToken ||
        this.status.phase !== 'waiting_for_idle'
      ) {
        return
      }
      this.idleTimer = setTimeout(() => void poll(), pollMs)
      this.idleTimer.unref?.()
    }
    const poll = async (): Promise<void> => {
      this.idleTimer = null
      if (this.stopped || token !== this.downloadToken || this.idleChecking) return
      this.idleChecking = true
      try {
        const work = await this.probeBusyWork(this.busyQueryTimeoutMs(this.waitUnknownStreak))
        if (this.stopped || token !== this.downloadToken) return
        const busy = summarizeBusy(work)
        if (!isBusyWorkComplete(work)) {
          this.idleConfirmStreak = 0
          this.waitUnknownStreak++
          const now = this.now()
          if (this.waitUnknownSince === null) this.waitUnknownSince = now
          const stallMs = this.deps.waitBusyStallMs ?? DEFAULT_WAIT_BUSY_STALL_MS
          if (
            this.waitUnknownStreak >= WAIT_BUSY_STALL_MIN_POLLS &&
            now - this.waitUnknownSince >= stallMs
          ) {
            log.warn(
              `Daemon busy status probes remained incomplete for ${Math.round((now - this.waitUnknownSince) / 1000)}s while waiting for idle; stopping wait without restarting`,
            )
            this.clearIdleWatch()
            this.setStatus({
              ...this.status,
              state: { kind: 'ready', version: verified.version },
              phase: 'ready',
              requestId,
              initiator,
              confirmation: null,
              restartWhenIdle: null,
              outcome: this.outcome(
                'failed',
                'restart_failed',
                'Busy status query timed out repeatedly while waiting for idle',
                requestId,
                'system',
              ),
              progress: null,
            })
            return
          }
          const prev = this.status.restartWhenIdle
          const displaySessions =
            work.sessionsCovered === false ? (prev?.sessions ?? 0) : busy.waitableSessions
          const displayTerminals =
            work.terminalsCovered === false ? (prev?.terminals ?? 0) : busy.terminals
          const nextWait = {
            sessions: displaySessions,
            ...(busy.harnessInstalling ||
            (work.sessionsCovered === false && prev?.harnessInstalling)
              ? { harnessInstalling: true }
              : {}),
            ...(displayTerminals > 0 ? { terminals: displayTerminals } : {}),
          }
          if (
            prev?.sessions !== nextWait.sessions ||
            prev?.terminals !== nextWait.terminals ||
            prev?.harnessInstalling !== nextWait.harnessInstalling
          ) {
            this.setStatus({
              ...this.status,
              restartWhenIdle: nextWait,
            })
          }
          log.warn('Daemon busy probe incomplete while waiting for idle; continuing to wait')
          scheduleNext()
          return
        }

        this.waitUnknownStreak = 0
        this.waitUnknownSince = null

        if (!hasWaitableWork(busy)) {
          if ((busy.backgroundTerminals ?? 0) > 0) {
            // A detached/background terminal process appeared while waiting; ask before killing it.
            this.clearIdleWatch()
            this.enterAwaitingConfirmation(randomUUID(), initiator, verified, busy)
            return
          }
          this.idleConfirmStreak++
          if (this.idleConfirmStreak >= 2) {
            this.clearIdleWatch()
            this.launchInstall(token, requestId, initiator, verified)
            return
          }
        } else {
          this.idleConfirmStreak = 0
        }
        const nextWait = {
          sessions: busy.waitableSessions,
          ...(busy.harnessInstalling ? { harnessInstalling: true } : {}),
          ...(busy.terminals > 0 ? { terminals: busy.terminals } : {}),
        }
        const prev = this.status.restartWhenIdle
        if (
          prev?.sessions !== nextWait.sessions ||
          prev?.terminals !== nextWait.terminals ||
          prev?.harnessInstalling !== nextWait.harnessInstalling
        ) {
          this.setStatus({
            ...this.status,
            restartWhenIdle: nextWait,
          })
        }
        scheduleNext()
      } finally {
        this.idleChecking = false
      }
    }

    scheduleNext()
  }

  private clearIdleWatch(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    this.idleConfirmStreak = 0
    this.idleChecking = false
    this.waitUnknownStreak = 0
    this.waitUnknownSince = null
  }

  private armRestartWatch(
    token: number,
    requestId: string,
    version: string,
    timeoutMs: number,
    reason?: string,
  ): void {
    this.clearRestartWatch()
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (this.stopped || token !== this.downloadToken || this.status.phase !== 'restarting') {
        return
      }
      const logFile = this.activeInstallLogFile
      void readLogTail(logFile).then((logTail) => {
        if (this.stopped || token !== this.downloadToken || this.status.phase !== 'restarting') {
          return
        }
        const detail = summarizeLogTail(logTail)
        const base =
          reason ?? `Daemon did not restart into ${version} within ${Math.ceil(timeoutMs / 1000)}s`
        const message = detail ? `${base}: ${detail}` : base
        log.warn(
          `Daemon update restart timed out (${version})${logFile ? `, see ${logFile}` : ''}: ${message}`,
        )
        if (this.verified?.staged === null) {
          this.verified = null
        }
        this.fail('restart_failed', message, requestId, 'system')
      })
    }, timeoutMs)
    this.restartTimer.unref?.()
  }

  private clearRestartWatch(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
  }

  private launchInstall(
    token: number,
    requestId: string,
    initiator: UpdateInitiator,
    verified: StagedRelease,
  ): void {
    const restartTimeoutMs = this.deps.restartTimeoutMs ?? DEFAULT_RESTART_TIMEOUT_MS
    this.clearConfirmationWatch()
    this.activeInstallLogFile = undefined

    this.setStatus({
      ...this.status,
      state: { kind: 'ready', version: verified.version },
      phase: 'restarting',
      requestId,
      initiator,
      confirmation: null,
      restartWhenIdle: null,
      outcome: null,
      progress: null,
    })

    this.armRestartWatch(token, requestId, verified.version, restartTimeoutMs)

    const flushMs = this.deps.installFlushMs ?? INSTALL_FLUSH_MS
    const run = async (): Promise<void> => {
      if (flushMs > 0) await new Promise((resolve) => setTimeout(resolve, flushMs))
      if (this.stopped || token !== this.downloadToken) return
      const handedStageDir = this.deps.runInstall ? null : (verified.staged?.stageDir ?? null)
      try {
        const packageFile = verified.staged?.filePath
        const ownRelayInput = this.deps.ownRelayUrl?.() ?? null
        const ownRelayUrls = Array.isArray(ownRelayInput)
          ? ownRelayInput
          : typeof ownRelayInput === 'string' && ownRelayInput
            ? [ownRelayInput]
            : []
        const { fullEnv, overrides } = buildDaemonInstallEnv({
          baseEnv: this.deps.env,
          proxy: this.proxySettings(),
          platform: this.platform(),
          checksums: verified.release.checksums,
          sources: this.sources(),
          packageFile,
          ownRelayUrl: ownRelayUrls[0] ?? null,
          ...(ownRelayUrls.length > 0 ? { ownRelayUrls } : {}),
        })

        let handle: InstallExecutionHandle | void
        if (this.deps.runInstall) {
          handle = await this.deps.runInstall(
            verified.release.script,
            ['--version', verified.version],
            overrides,
          )
        } else {
          // 移交暂存包所有权给 detached 安装脚本，避免旧守护进程收到 SIGTERM 停机时误删正在解压的包。
          verified.staged = null
          handle = await spawnDetachedInstallScript(
            verified.release.script,
            ['--version', verified.version],
            overrides,
            fullEnv,
            {
              packageFile,
              logDir: this.deps.logDir,
              tmpDir: this.deps.tmpDir,
              version: verified.version,
              platform: this.platform(),
              service: this.deps.service,
            },
          )
        }

        if (handle?.logFile) {
          this.activeInstallLogFile = handle.logFile
        }

        if (handle?.exited) {
          void handle.exited.then((exit) => {
            if (
              this.stopped ||
              token !== this.downloadToken ||
              this.status.phase !== 'restarting'
            ) {
              return
            }
            if (exit.spawnError || exit.code !== 0 || exit.signal !== null) {
              this.clearRestartWatch()
              if (this.verified?.staged === null) {
                this.verified = null
              }
              const summary = exit.logTail ? summarizeLogTail(exit.logTail) : ''
              const exitDesc = exit.spawnError
                ? `Failed to start install script: ${exit.spawnError}`
                : exit.signal
                  ? `Install script terminated by signal ${exit.signal}`
                  : `Install script exited with code ${exit.code ?? 1}`
              const message = summary ? `${exitDesc}: ${summary}` : exitDesc
              log.error(
                `Daemon install script failed (${verified.version})${exit.logFile ? `, see ${exit.logFile}` : ''}: ${message}`,
              )
              this.fail('install_failed', message, requestId, 'system')
              return
            }

            // 安装脚本返回 0 但当前旧守护进程尚未被停掉：收紧重启宽限期，避免永久卡在 restarting。
            const graceMs = Math.min(restartTimeoutMs, POST_EXIT_RESTART_GRACE_MS)
            log.warn(
              `Install script for ${verified.version} exited 0 while previous daemon is still running; waiting ${graceMs}ms before failing`,
            )
            this.armRestartWatch(
              token,
              requestId,
              verified.version,
              graceMs,
              `Install script finished, but daemon did not restart into ${verified.version}`,
            )
          })
        }
      } catch (error) {
        if (handedStageDir) {
          await rm(handedStageDir, { recursive: true, force: true }).catch(() => {})
        }
        if (this.stopped || token !== this.downloadToken) return
        this.clearRestartWatch()
        if (this.verified?.staged === null) {
          this.verified = null
        }
        const message = error instanceof Error ? error.message : String(error)
        log.error(`Failed to launch daemon install script: ${message}`)
        this.fail('install_failed', message, requestId, 'system')
      }
    }
    void run()
  }

  private cancelWithOutcome(
    code: UpdateOutcomeCode,
    requestId: string | null,
    by: 'local' | 'remote' | 'system',
  ): UpdateStatus {
    this.clearConfirmationWatch()
    const baseState: UpdateStatus['state'] =
      this.verified && this.verified.staged
        ? { kind: 'ready', version: this.verified.version }
        : this.status.state.kind === 'downloading'
          ? { kind: 'available', version: this.status.state.version, mode: 'install' }
          : this.status.state.kind === 'checking'
            ? { kind: 'idle', checkedAt: null }
            : this.status.state
    this.setStatus({
      ...this.status,
      state: baseState,
      phase: 'cancelled',
      requestId,
      confirmation: null,
      restartWhenIdle: null,
      outcome: this.outcome('cancelled', code, undefined, requestId, by),
      progress: null,
    })
    return this.getStatus()
  }

  private fail(
    code: UpdateOutcomeCode,
    message: string,
    requestId: string | null,
    by: 'local' | 'remote' | 'system',
  ): UpdateStatus {
    this.clearConfirmationWatch()
    this.setStatus({
      ...this.status,
      state: { kind: 'error', message, manual: true },
      phase: 'failed',
      requestId,
      confirmation: null,
      restartWhenIdle: null,
      outcome: this.outcome('failed', code, message, requestId, by),
      progress: null,
    })
    return this.getStatus()
  }

  private outcome(
    kind: UpdateOutcome['kind'],
    code: UpdateOutcomeCode,
    message: string | undefined,
    requestId: string | null,
    by: 'local' | 'remote' | 'host' | 'system',
  ): UpdateOutcome {
    return {
      kind,
      code,
      ...(message ? { message } : {}),
      requestId,
      by,
      at: this.now(),
    }
  }
}
