// What the host is started with, and where it keeps the harnesses.

import os from 'node:os'
import path from 'node:path'
import { cp, mkdir, rename, rm, stat } from 'node:fs/promises'
import type { PluginRemoteAnswer, PluginRemoteCall } from '@shared/plugin-remote'
import type { HostBridgeAnswer, HostBridgeCall } from '@shared/host-dispatch'
import type { HostToMain, NodeRuntime } from '@shared/host-control'
import type { Platform } from '@shared/platform'
import type { HostSettings } from '@shared/settings'
import { HARNESSES_FOLDER, KETTU_HOME_FOLDER } from '@shared/storage'
import type { AgentLauncher, AgentManagerDeps, AgentTimings } from '../agent-manager/deps'
import type { CoreProgram } from '../core/program'
import type { Env } from '../find-command'
import type { GitServiceApi, GitServiceDeps } from '../git/api'
import type { ProcessControl } from '../process-tree'
import type { OutsideReader } from '../outside-sessions'
import type { CacheTtlReader } from '../prompt-cache'
import type { SystemProxyResolver } from '../proxy-resolve'
import type { SystemBypassReader } from '../system-proxy-env'
import type { RoutineTimings } from '../routines/manager'
import type { RoutineClock } from '../routines/scheduler'
import type { SessionTimings } from '../sessions/deps'
import type { EnvironmentServiceDeps } from '../shell-env'
import type { SpawnBridgeHelper } from '../bridge'
import type { ThreadWorkerFactory } from '../threads/store'
import type { UsageTimings } from '../usage/manager'
import type { LogReader } from '../usage/model'
import type { UsageWorkerFactory } from '../usage/store'
import type { AgentHost } from '../host'
import type { StartupHooks } from './startup'

export interface HostOptions {
  userDataPath: string
  appVersion: string
  platform: Platform
  nodeRuntime: NodeRuntime
  fakeAgentPath: string | null
  /** Programs and a server in place of the services external Bots are at, only for development. */
  fakeExternal?: { mused?: string; codex?: string; server?: string }
  /** The session router's bundle, which a per-session agent's process runs under. */
  sessionRouterPath?: string | null
  /** The bundle of the process that runs Cline's SDK; without it Cline runs over ACP. */
  clineHostPath?: string | null
  /**
   * The MCP bridge, which stdio-only agents reach the library's servers by; without it they get
   * commands.
   */
  mcpBridgePath?: string | null
  /** The macOS addon that tells whether the system suspended the desktop app's main process. */
  processControlPath?: string | null
  /**
   * The installed protocol converter's binary, downloaded first when missing; without it main or
   * the daemon is asked through host:protocol-bridge.
   */
  ensureProtocolBridge?: (onProgress: (percent: number) => void) => Promise<string>
  /** Optional protocol conversion sidecar spawner override for tests. */
  spawnProtocolBridge?: SpawnBridgeHelper
  /**
   * What the daemon's own entries in agents' files run, its `kettu` command; the desktop app's
   * run the bridge itself.
   */
  mcpCommandPath?: string | null
  /** The AppImage the desktop app runs from; null elsewhere. */
  appImagePath?: string | null
  settings: HostSettings
  baseEnv: Env
  send(message: HostToMain): void
  /** Ends this process once `shutdown` settled; the parent starts another after `host:renewing`. */
  exit?(): void
  /** The git service, or how to make one with the host's log; without it every `git.*` fails. */
  git?: GitServiceApi | ((deps: GitServiceDeps) => GitServiceApi) | null
  launcher?: AgentLauncher
  resolveEnv?: EnvironmentServiceDeps['resolve']
  probeNode?: EnvironmentServiceDeps['probe']
  detect?: AgentManagerDeps['detect']
  /** Each agent's protocol over the catalog's, as a test runs the fake ACP agent under its id. */
  protocols?: AgentManagerDeps['protocols']
  /** Drivers over the built-in ones, as a test's own. */
  drivers?: AgentManagerDeps['drivers']
  agentTimings?: Partial<AgentTimings>
  sessionTimings?: Partial<SessionTimings>
  /** How long a minute of a run's time limit lasts, shortened by tests. */
  routineTimings?: Partial<RoutineTimings>
  /** The scheduler's clock and timer; the system's by default, or a test's. */
  routineClock?: RoutineClock
  /** How long after an agent's traffic its process tree is listed again. */
  treeNoteMs?: number
  /** How long a reached limit notice waits for a failed turn to merge with it. */
  limitMergeMs?: number
  /** Lists and stops the agents' process trees; the system's tools by default. */
  processControl?: ProcessControl
  mirrorTraffic?: boolean
  /** Starts the worker that owns the thread database; without it no thread is stored. */
  threadWorker?: ThreadWorkerFactory
  /** Starts the worker that owns the usage database; without it no usage is kept. */
  usageWorker?: UsageWorkerFactory
  /** `kettu-core`, which lists and watches projects' files; this process does without it. */
  core?: CoreProgram
  /** 可选跨机调度桥覆盖（测试可直接直连另一台 TestHost，无需经过 Electron 主进程）。 */
  hostBridge?: (call: HostBridgeCall) => Promise<HostBridgeAnswer>
  /** 可选插件远程数据原语调用覆盖（便于单元测试直连模拟端，无需经主进程转发）。 */
  pluginRemote?: (pluginId: string, call: PluginRemoteCall) => Promise<PluginRemoteAnswer>
  usageTimings?: Partial<UsageTimings>
  /** The agents' log readers, for the manager; the worker has its own. */
  usageReaders?: readonly LogReader[]
  /** Where the agents' logs are looked for; the user's home by default. */
  homeDir?: string
  /** Optional override for `KettuAI/migrate` download base URL (for tests / offline mirrors). */
  migratorReleaseBaseUrl?: string
  /** The keys a `kettu-migrate.mjs` release may be signed with (for tests). */
  migratorKeys?: readonly string[]
  /** Optional injectable fetch for `MigratorRunner` (for deterministic tests). */
  migratorFetch?: typeof globalThis.fetch
  /** Where harness packages are installed; `~/.kettu/harnesses` by default, which apps share. */
  harnessesDir?: string
  /** Reads a session's prompt cache lifetime; Claude Code's transcripts by default. */
  cacheTtl?: CacheTtlReader
  /** Reads Claude Code sessions run outside Kettu; tests pass their own. */
  outside?: OutsideReader
  /** The desktop app's computer use; the daemon has none. */
  computer?: ComputerHostOptions | null
  /** 可选：测试或宿主注入的本地文件管理器定位回调；默认经 `host:reveal-path` 发往主进程。 */
  revealPath?: (targetPath: string, isDirectory: boolean) => Promise<boolean>
  /** Optional: opens an http(s) URL in the host browser; defaults to sending `host:open-browser`. */
  openBrowser?: (url: string) => Promise<boolean>
  /** Optional: brings the desktop window to the foreground; defaults to sending `host:focus-window`. */
  focusWindow?: () => void
  /** What the host's requests to Kettu's download service say they are: the app or the daemon. */
  userAgent?: string
  /** Initial active Kettu account id for artifact ownership and isolation; null when signed out. */
  accountId?: string | null
  /** Whether the parent process answers `host:resolve-proxy` for OS system proxy lookups. */
  canResolveSystemProxy?: boolean
  /** Optional injected OS system proxy resolver (primarily for tests); defaults to `host:resolve-proxy`. */
  resolveSystemProxy?: SystemProxyResolver
  /** What the system's proxy goes around; read from the system when it is asked through the parent. */
  systemProxyBypass?: SystemBypassReader
  /** Optional override for detecting whether the OS system proxy is PAC-based (for tests). */
  systemProxyIsPac?: () => Promise<boolean>
  /** 当前宿主主进程是否自带内置浏览器（桌面端为 true，无头 daemon 为 false）。 */
  hasMainBrowser?: boolean
  /** True when hosted by the Electron desktop app; false/absent under the headless daemon. */
  isDesktopApp?: boolean
  /** Whether a consumer reads `host:live-activity` snapshots; defaults to true when omitted. */
  liveActivityEnabled?: boolean
  /** Starts with the running workflow tasks paused, after starts that failed with them. */
  holdTasks?: boolean
  /** The user restarted the host before this one, which did not answer any more. */
  replacesSilent?: boolean
  /** Invoked as soon as the host instance is constructed, so IPC replies never deadlock startup. */
  onCreated?: (host: AgentHost) => void
  /** Optional startup timings and cleanup overrides for deterministic tests. */
  startup?: StartupHooks
}

/** What the desktop app gives the host for computer use. */
export interface ComputerHostOptions {
  /** The `cua-driver` program in the app's resources, which may be missing in a checkout. */
  driverPath: string
  /** Kettu's own process and app ids, which computer use never touches. */
  selfPid: number
  selfIds: string[]
}

/** Whether a path is a directory, without raising when it is not there. */
async function isDirectory(folder: string): Promise<boolean> {
  return (await stat(folder).catch(() => null))?.isDirectory() ?? false
}

/**
 * Kettu used to install harness packages beside its own data, where uninstalling the app could
 * take them along. Moves that folder to the user's home once; a folder on another volume is
 * copied instead.
 */
export async function moveHarnessInstalls(
  legacy: string,
  target: string,
  log: (message: string) => void,
): Promise<void> {
  if (!(await isDirectory(legacy)) || (await isDirectory(target))) return
  await mkdir(path.dirname(target), { recursive: true })
  try {
    await rename(legacy, target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') {
      log(`Could not move ${legacy} to ${target}: ${(error as Error).message}`)
      return
    }
    try {
      await cp(legacy, target, { recursive: true })
      await rm(legacy, { recursive: true, force: true })
    } catch (copyError) {
      log(`Could not move ${legacy} to ${target}: ${(copyError as Error).message}`)
    }
  }
}

export function harnessesFolder(options: HostOptions): string {
  return (
    options.harnessesDir ??
    path.join(options.homeDir ?? os.homedir(), KETTU_HOME_FOLDER, HARNESSES_FOLDER)
  )
}
